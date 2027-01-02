/**
 * Resend delivery webhook (`POST /webhooks/resend`) and privacy-safe email
 * suppression list (`email_suppressions`, migration 0179).
 *
 * Resend signs webhook deliveries with Standard Webhooks (Svix): HMAC-SHA256
 * over `{svix-id}.{svix-timestamp}.{body}` keyed with `RESEND_WEBHOOK_SIGNING_SECRET`,
 * verified by the shared `verifyWebhookSignature` helper.
 *
 * Events handled:
 * - `email.failed`: delivery failed asynchronously after Resend accepted the
 *   API call. Reported to Sentry (`resend.email_delivery_failed`) so silent
 *   drops are never invisible.
 * - `email.complained`: recipient marked mail as spam. Recorded in
 *   `email_suppressions` (keyed HMAC hash, never raw email) and reported to
 *   Sentry so marketing/lifecycle emails stop immediately.
 * - `email.bounced`: permanent bounces (or bounces without a transient type)
 *   are recorded in `email_suppressions` so DAEX stops hammering dead mailboxes
 *   and protects `daex.dev` sender reputation. Transient soft bounces are
 *   logged without suppressing.
 */

import { workerKeyedHash } from "./cloud/freePlan";
import { isProduction, logCloud, reportCloudFailure, warnCloud } from "./cloud/store";
import { verifyWebhookSignature } from "./webhookSignature";

export const RESEND_WEBHOOK_PATH = "/webhooks/resend";
const MAX_BODY_BYTES = 256 * 1024;
const MAX_RECIPIENTS_PER_EVENT = 50;
const SUPPRESSION_KEY_LABEL = "ade-email-suppression-v1";

export type ResendWebhookEnv = {
  DB?: D1Database;
  SENTRY_ENVIRONMENT?: string;
  RESEND_WEBHOOK_SIGNING_SECRET?: string;
  CLOUD_CHAT_MASTER_KEY?: string;
};

export type EmailSuppression = {
  reason: "bounced" | "complained";
  bounceType: string | null;
  /** True whenever this address permanently bounced, even if a spam complaint also arrived. */
  hardBounced: boolean;
  count: number;
};

export function isResendWebhookRequest(url: URL): boolean {
  return url.pathname.replace(/\/+$/, "") === RESEND_WEBHOOK_PATH;
}

function normalizeAddress(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  const angle = /<([^<>]+)>/.exec(trimmed);
  const address = (angle ? angle[1]! : trimmed).trim();
  if (!address || !address.includes("@") || address.length > 320) return null;
  return address;
}

/** Scrubs email addresses from webhook messages before logging or reporting to Sentry. */
function scrubMessage(value: unknown, max = 300): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 1_000).replace(/[^\s<>"'`@]+@[^\s<>"'`@]+/g, "<address>").slice(0, max);
}

const SAFE_TAG_RE = /^[a-z0-9_.-]{1,48}$/i;

function safeKindTag(data: Record<string, unknown>): string | undefined {
  const tags = data.tags;
  if (Array.isArray(tags)) {
    for (const entry of tags) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      if (record.name === "kind" && typeof record.value === "string" && SAFE_TAG_RE.test(record.value)) {
        return record.value;
      }
    }
  } else if (tags && typeof tags === "object") {
    const kind = (tags as Record<string, unknown>).kind;
    if (typeof kind === "string" && SAFE_TAG_RE.test(kind)) return kind;
  }
  return undefined;
}

async function emailHash(env: Pick<ResendWebhookEnv, "CLOUD_CHAT_MASTER_KEY" | "SENTRY_ENVIRONMENT">, address: string): Promise<string | null> {
  if (isProduction(env) && !env.CLOUD_CHAT_MASTER_KEY?.trim()) {
    warnCloud("resend_webhook.missing_master_key", {});
    return null;
  }
  const normalized = normalizeAddress(address);
  if (!normalized) return null;
  return workerKeyedHash(env, SUPPRESSION_KEY_LABEL, normalized);
}

/** Records a permanent bounce or spam complaint for `address` (stored only as a keyed HMAC hash). */
export async function recordEmailSuppression(
  env: Pick<ResendWebhookEnv, "DB" | "CLOUD_CHAT_MASTER_KEY" | "SENTRY_ENVIRONMENT">,
  address: string,
  entry: { reason: "bounced" | "complained"; bounceType?: string | null; emailId?: string | null; now?: number },
): Promise<boolean> {
  if (!env.DB) return false;
  const hash = await emailHash(env, address);
  if (!hash) return false;
  const now = entry.now ?? Date.now();
  const bounceType = entry.reason === "bounced" ? (entry.bounceType?.trim() || "Permanent") : (entry.bounceType ?? null);
  await env.DB.prepare(`
    insert into email_suppressions (email_hash, reason, bounce_type, last_email_id, count, created_at, updated_at)
    values (?1, ?2, ?3, ?4, 1, ?5, ?5)
    on conflict(email_hash) do update set
      reason = case when email_suppressions.reason = 'complained' or excluded.reason = 'complained' then 'complained' else excluded.reason end,
      bounce_type = coalesce(excluded.bounce_type, email_suppressions.bounce_type),
      last_email_id = coalesce(excluded.last_email_id, email_suppressions.last_email_id),
      count = email_suppressions.count + 1,
      updated_at = excluded.updated_at
  `).bind(hash, entry.reason, bounceType, entry.emailId ?? null, now).run();
  return true;
}

/** Returns the active suppression for `address`, or null if none (or if DB is unavailable). Never throws. */
export async function readEmailSuppression(
  env: Pick<ResendWebhookEnv, "DB" | "CLOUD_CHAT_MASTER_KEY" | "SENTRY_ENVIRONMENT">,
  address: string,
): Promise<EmailSuppression | null> {
  if (!env.DB) return null;
  try {
    const hash = await emailHash(env, address);
    if (!hash) return null;
    const row = await env.DB.prepare(
      "select reason, bounce_type, count from email_suppressions where email_hash = ?",
    ).bind(hash).first<{ reason: string; bounce_type: string | null; count: number }>();
    if (!row || (row.reason !== "bounced" && row.reason !== "complained")) return null;
    const bounceType = row.bounce_type ?? null;
    return {
      reason: row.reason,
      bounceType,
      hardBounced: row.reason === "bounced" || Boolean(bounceType),
      count: Number(row.count ?? 1),
    };
  } catch (error) {
    warnCloud("resend_webhook.suppression_read_failed", { message: error instanceof Error ? error.message : "unknown" });
    return null;
  }
}

function recipientsOf(data: Record<string, unknown>): string[] {
  const raw = data.to;
  if (typeof raw === "string") return [raw];
  if (Array.isArray(raw)) return raw.filter((item): item is string => typeof item === "string").slice(0, MAX_RECIPIENTS_PER_EVENT);
  return [];
}

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

export async function handleResendWebhookRequest(request: Request, env: ResendWebhookEnv): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const secret = env.RESEND_WEBHOOK_SIGNING_SECRET?.trim();
  if (!secret) return json(503, { error: "not_configured" });

  const id = request.headers.get("svix-id")?.trim() ?? "";
  const timestamp = request.headers.get("svix-timestamp")?.trim() ?? "";
  const signatureHeader = request.headers.get("svix-signature")?.trim() ?? "";
  if (!id || !timestamp || !signatureHeader) return json(400, { error: "missing_signature" });

  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) return json(413, { error: "payload_too_large" });
  const body = await request.text();
  if (new TextEncoder().encode(body).byteLength > MAX_BODY_BYTES) return json(413, { error: "payload_too_large" });

  const check = await verifyWebhookSignature({
    secret,
    id,
    timestamp,
    body,
    signatureHeader,
    nowSeconds: Math.floor(Date.now() / 1000),
  });
  if (check === "secret_unreadable") {
    reportCloudFailure("resend_webhook.secret_unreadable", {}, "cloud");
    return json(503, { error: "secret_unreadable" });
  }
  if (check !== "valid") {
    warnCloud("resend_webhook.invalid_signature", {});
    return json(401, { error: "invalid_signature" });
  }

  let payload: { type?: unknown; data?: unknown };
  try {
    payload = JSON.parse(body) as { type?: unknown; data?: unknown };
  } catch {
    return json(400, { error: "invalid_json" });
  }

  const type = typeof payload.type === "string" ? payload.type : "";
  const data = payload.data && typeof payload.data === "object" && !Array.isArray(payload.data)
    ? payload.data as Record<string, unknown>
    : {};
  const emailId = typeof data.email_id === "string" ? data.email_id.slice(0, 128) : null;
  const kind = safeKindTag(data);
  const recipients = recipientsOf(data);
  const now = Date.now();

  if (type === "email.failed") {
    const failedObj = data.failed && typeof data.failed === "object" ? data.failed as Record<string, unknown> : null;
    const reason = scrubMessage(failedObj?.reason ?? data.reason ?? data.message);
    logCloud("resend.email_delivery_failed", { emailId, ...(kind ? { emailKind: kind } : {}), ...(reason ? { reason } : {}) });
    reportCloudFailure("resend.email_delivery_failed", { ...(kind ? { emailKind: kind } : {}) }, "cloud", {
      emailId,
      ...(reason ? { reason } : {}),
      recipients: recipients.length,
    });
    return json(200, { ok: true, handled: "failed" });
  }

  if (type === "email.complained") {
    let suppressed = 0;
    for (const address of recipients) {
      if (await recordEmailSuppression(env, address, { reason: "complained", emailId, now })) suppressed += 1;
    }
    logCloud("resend.email_complained", { emailId, ...(kind ? { emailKind: kind } : {}), suppressed });
    reportCloudFailure("resend.email_complained", { ...(kind ? { emailKind: kind } : {}) }, "cloud", { emailId, suppressed });
    return json(200, { ok: true, handled: "complained", suppressed });
  }

  if (type === "email.bounced") {
    const bounce = data.bounce && typeof data.bounce === "object" ? data.bounce as Record<string, unknown> : null;
    const bounceType = typeof bounce?.type === "string" ? bounce.type.trim().slice(0, 32) : null;
    const isTransient = bounceType != null && bounceType.toLowerCase() === "transient";
    if (isTransient) {
      logCloud("resend.email_soft_bounced", { emailId, ...(kind ? { emailKind: kind } : {}), bounceType });
      return json(200, { ok: true, handled: "soft_bounce", suppressed: 0 });
    }
    let suppressed = 0;
    for (const address of recipients) {
      if (await recordEmailSuppression(env, address, { reason: "bounced", bounceType, emailId, now })) suppressed += 1;
    }
    const bounceSubType = typeof bounce?.subType === "string" ? bounce.subType.trim().slice(0, 48) : undefined;
    logCloud("resend.email_bounced", { emailId, ...(kind ? { emailKind: kind } : {}), bounceType, ...(bounceSubType ? { bounceSubType } : {}), suppressed });
    return json(200, { ok: true, handled: "bounced", suppressed });
  }

  return json(200, { ok: true, ignored: true });
}
