/**
 * This Worker's email through Resend, as a branded page with a plain-text copy:
 * ADE Cloud notices and lane share invites. With no `RESEND_API_KEY`, logs a
 * line and carries on. A failed send never fails the work that asked for it.
 */

import { emailDeliveryFailed, type DeliveryFailure } from "../operationalFailures";
import {
  callout,
  COLORS,
  escapeHtml,
  FONT,
  paragraph,
  renderEmailPage,
  rows,
  smallPrint,
  type EmailAction,
  type EmailBadge,
  type EmailRow,
} from "../emailFrame";
import { readEmailSuppression } from "../resendWebhook";
import { isQuotaError, nonCriticalEmailHold, noteQuotaSpent, noteResendSent, releaseMonthlyAlertClaim, type BudgetDb } from "./resendBudget";
import { reportCloudFailure } from "./store";

const RESEND_URL = "https://api.resend.com/emails";
export const CLERK_USERS_URL = "https://api.clerk.com/v1/users";
export const FROM_ADDRESS = "DAEX <notifications@daex.dev>";
export const REQUEST_TIMEOUT_MS = 10_000;

/** Canonical universal links used in transactional email CTA buttons (open Desktop, iOS, or Web). */
export const OPEN_CLOUD_SETTINGS_URL = "https://ade-app.dev/open?type=settings&id=ade-cloud";
export const OPEN_MACHINES_SETTINGS_URL = "https://ade-app.dev/open?type=settings&id=machines";
export const OPEN_WEB_APP_URL = "https://app.ade-app.dev/";
export const SUPPORT_EMAIL = "support@daex.dev";
export const SUPPORT_MAILTO = `mailto:${SUPPORT_EMAIL}`;
export const openScoutUrl = (botId: string): string => `https://ade-app.dev/open?type=bot&id=${encodeURIComponent(botId)}`;

export type CloudEmailEnv = BudgetDb & {
  /** Where the day's/month's emails are counted (`resendBudget.ts`). */
  DB?: D1Database;
  RESEND_API_KEY?: string;
  CLERK_SECRET_KEY?: string;
  CLOUD_ALERT_EMAIL?: string;
  CLOUD_CHAT_MASTER_KEY?: string;
};

/**
 * `kind` names the email in log lines (`idle_warning`, `hours_low`); the
 * subject never reaches a log line, since it can hold a lane or computer name.
 * `idempotencyKey`: the same for every try at one email, so Resend sends it once
 * (it keeps a key for a day).
 * `failure`: what Sentry hears when the email failed. A used-up Resend quota
 * is not that: every sender shares its one report a day (`resendBudget.ts`).
 */
export type CloudEmail = {
  subject: string;
  text: string;
  kind?: string;
  idempotencyKey?: string;
  idleRetry?: boolean;
  failure?: { event: string; meta?: Record<string, unknown> };
  /** Optional structured layout pieces so emails stay scannable instead of a slab of text. */
  badge?: EmailBadge;
  preheader?: string;
  rows?: readonly EmailRow[];
  callout?: { title?: string; items: readonly string[]; tone?: "neutral" | "amber" };
  action?: EmailAction;
  secondary?: EmailAction;
  note?: string;
  footer?: string;
  /** Compact 14px typography for multi-line operational owner reports so they scan cleanly. */
  compactText?: boolean;
} & (
  /** `percentUsed` draws the hours meter. */
  | { userId: string; percentUsed?: number }
  | { owner: true; retryOnFailure?: true }
);

function hoursMeter(percentUsed: number): string {
  const percent = Math.min(100, Math.max(0, Math.round(percentUsed)));
  const color = percent >= 100 ? "#ef4444" : percent >= 95 ? "#f59e0b" : COLORS.violet;
  // A zero-width cell makes some clients drop the row, so an empty side is left out.
  const left = percent > 0 ? `<td width="${percent}%" height="8" bgcolor="${color}" style="background:${color};font-size:0;line-height:0;">&nbsp;</td>` : "";
  const right = percent < 100 ? `<td class="track" height="8" bgcolor="${COLORS.hairline}" style="background:${COLORS.hairline};font-size:0;line-height:0;">&nbsp;</td>` : "";
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 8px;border-radius:4px;overflow:hidden;"><tr>${left}${right}</tr></table>
<p class="muted" style="margin:0 0 20px;font:13px/18px ${FONT};color:${COLORS.muted};">${percent}% of this period's credits used</p>`;
}

const CLOUD_FOOTER = "DAEX Cloud account notice, sent automatically. Need help? Write to support@daex.dev.";
const OWNER_FOOTER = "DAEX Cloud owner alert, sent automatically from ade-account-directory.";

type RenderedEmail = {
  subject: string;
  text: string;
  percentUsed?: number;
  badge?: EmailBadge;
  preheader?: string;
  rows?: readonly EmailRow[];
  callout?: { title?: string; items: readonly string[]; tone?: "neutral" | "amber" };
  /** One button under the text. The URL must be one this Worker built. */
  action?: EmailAction;
  secondary?: EmailAction;
  note?: string;
  footer?: string;
  compactText?: boolean;
};

/**
 * Turns plain text lines into clean paragraphs and grouped bullet callouts so
 * notices with `- item` lists render nicely instead of walls of text.
 */
function renderTextBlocks(text: string, compact = false): string {
  const rawLines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  const blocks: string[] = [];
  let bullets: string[] = [];
  const flushBullets = () => {
    if (!bullets.length) return;
    blocks.push(callout({ items: bullets }));
    bullets = [];
  };
  for (const line of rawLines) {
    if (line.startsWith("- ")) {
      bullets.push(line.slice(2).trim());
      continue;
    }
    flushBullets();
    blocks.push(compact
      ? `<p class="body-text" style="margin:0 0 10px;font:14px/21px ${FONT};color:${COLORS.body};">${escapeHtml(line)}</p>`
      : paragraph(escapeHtml(line)));
  }
  flushBullets();
  return blocks.join("\n");
}

function renderCloudEmail(email: RenderedEmail): string {
  const firstLine = email.text.split("\n").map((line) => line.trim()).find(Boolean);
  return renderEmailPage({
    subject: email.subject,
    preheader: email.preheader ?? firstLine ?? email.subject,
    badge: email.badge,
    heading: email.subject,
    action: email.action,
    secondary: email.secondary,
    body: [
      email.percentUsed != null ? hoursMeter(email.percentUsed) : "",
      email.rows?.length ? rows(email.rows) : "",
      email.callout && email.compactText ? callout(email.callout) : "",
      renderTextBlocks(email.text, email.compactText),
      email.callout && !email.compactText ? callout(email.callout) : "",
      email.note ? smallPrint(email.note) : "",
    ].filter(Boolean).join("\n"),
    footer: email.footer ?? CLOUD_FOOTER,
  });
}

/**
 * Builds the plain-text copy with any summary rows (unless `compactText` already
 * carries the full operational report), callout items, and action URLs that are
 * not already present in `email.text`.
 */
function plainTextWithActions(email: Pick<RenderedEmail, "text" | "rows" | "callout" | "action" | "secondary" | "compactText">): string {
  const sections: string[] = [];
  if (!email.compactText && email.rows?.length) {
    const missingRows = email.rows.filter((row) => row.detail.trim() && !email.text.includes(row.detail.trim()));
    if (missingRows.length) {
      sections.push(missingRows.map((row) => `${row.title}: ${row.detail}`).join("\n"));
    }
  }
  sections.push(email.text);
  if (email.callout?.items.length) {
    const missing = email.callout.items.filter((item) => item.trim() && !email.text.includes(item.trim()));
    if (missing.length) {
      const header = email.callout.title ? `${email.callout.title}:\n` : "";
      sections.push(`${header}${missing.map((item) => `- ${item.trim()}`).join("\n")}`);
    }
  }
  const extra: string[] = [];
  if (email.action && !email.text.includes(email.action.url)) {
    extra.push(`${email.action.label}: ${email.action.url}`);
  }
  if (email.secondary && !email.text.includes(email.secondary.url)) {
    extra.push(`${email.secondary.label}: ${email.secondary.url}`);
  }
  if (extra.length) sections.push(extra.join("\n"));
  return sections.join("\n\n");
}

/**
 * An address at a name RFC 2606 keeps for examples (`example.com`, `.net`,
 * `.org`, or a subdomain of one). Resend refuses these with a 422, and no
 * person reads them: they are test and smoke accounts. Every send skips them.
 */
export function isExampleAddress(address: string): boolean {
  const domain = address.slice(address.lastIndexOf("@") + 1).trim().toLowerCase().replace(/\.+$/, "");
  return /(?:^|\.)example\.(?:com|net|org)$/.test(domain);
}

/** Resend's refusal for a log line: its error name and message, cut short, with any address replaced. */
export type ResendRefusal = { resendError: string | null; resendMessage: string | null };

/**
 * Reads the body of a refused Resend send. The message can name the address
 * it refused, so every address in it becomes `<address>`. Never throws: an
 * unreadable body gives nulls.
 */
async function readResendRefusal(response: Response): Promise<ResendRefusal> {
  const body = await response.json().catch(() => null) as { name?: unknown; message?: unknown } | null;
  const clean = (value: unknown, max: number): string | null =>
    typeof value === "string" && value.trim() ? value.trim().slice(0, 1_000).replace(/[^\s<>"'`@]+@[^\s<>"'`@]+/g, "<address>").slice(0, max) : null;
  return { resendError: clean(body?.name, 48), resendMessage: clean(body?.message, 300) };
}

/** Resend's answer to one email. `retryAfterMs`: the wait it asked for, when it did. `quotaSpent`: nothing more goes out today. */
export type ResendAnswer =
  | { ok: true; status: number }
  | { ok: false; status: number; refusal: ResendRefusal; quotaSpent: boolean; retryAfterMs: number | null };

/**
 * Hands one email to Resend: every email this Worker sends goes through here,
 * so the day's/month's count and a used-up quota are known to all (`resendBudget.ts`).
 * Throws when Resend can't be reached.
 */
export async function postToResend(
  env: Pick<CloudEmailEnv, "DB" | "RESEND_MONTHLY_QUOTA" | "RESEND_API_KEY" | "CLOUD_ALERT_EMAIL">,
  resendKey: string,
  sender: string,
  email: Record<string, unknown>,
  idempotencyKey?: string,
): Promise<ResendAnswer> {
  const askedAt = Date.now();
  const payload = email.tags ? email : { ...email, tags: [{ name: "kind", value: sender.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48) || "other" }] };
  const response = await fetch(RESEND_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${resendKey}`,
      "content-type": "application/json",
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.ok) {
    const crossed = await noteResendSent(env, response.headers, askedAt);
    // Notify the owner once at 80% / 95% of Pro's monthly allowance. Uses `fetch` directly so it never recurses
    // through `postToResend`; releases the claim on failure/unconfigured address so a later send can retry.
    if (crossed) {
      const alertTo = env.CLOUD_ALERT_EMAIL?.trim();
      if (!alertTo) {
        await releaseMonthlyAlertClaim(env, crossed.month, crossed.threshold);
      } else {
        const subject = `DAEX Resend usage reached ${crossed.threshold}% of monthly quota`;
        const text = `DAEX has sent ${crossed.used.toLocaleString("en-US")} of ${crossed.cap.toLocaleString("en-US")} emails in ${crossed.month} (UTC).\nWelcome and lifecycle campaigns pause automatically at 90%, and the final 2% (up to 1,000 emails) is reserved for owner alerts, security notices, billing, and credits emails.`;
        try {
          const alertResponse = await fetch(RESEND_URL, {
            method: "POST",
            headers: {
              authorization: `Bearer ${resendKey}`,
              "content-type": "application/json",
              "idempotency-key": `resend-monthly-${crossed.month}-${crossed.threshold}`,
            },
            body: JSON.stringify({
              from: FROM_ADDRESS,
              to: [alertTo],
              subject,
              text,
              html: renderCloudEmail({
                subject,
                text,
                badge: { label: "RESEND QUOTA", tone: crossed.threshold >= 95 ? "red" : "amber" },
                rows: [
                  { title: "Month (UTC)", detail: crossed.month },
                  { title: "Sent", detail: crossed.used.toLocaleString("en-US") },
                  { title: "Monthly allowance", detail: crossed.cap.toLocaleString("en-US") },
                ],
                action: { label: "Open Resend billing", url: "https://resend.com/settings/billing" },
                footer: OWNER_FOOTER,
              }),
              tags: [{ name: "kind", value: "owner" }],
            }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          });
          if (!alertResponse.ok) {
            await releaseMonthlyAlertClaim(env, crossed.month, crossed.threshold);
            reportCloudFailure("cloud.email_monthly_alert_failed", { threshold: String(crossed.threshold), status: alertResponse.status });
          }
        } catch (error) {
          await releaseMonthlyAlertClaim(env, crossed.month, crossed.threshold);
          reportCloudFailure("cloud.email_monthly_alert_failed", {
            threshold: String(crossed.threshold),
            message: error instanceof Error ? error.message : "unknown",
          });
        }
      }
    }
    return { ok: true, status: response.status };
  }
  const refusal = await readResendRefusal(response);
  const quotaSpent = isQuotaError(refusal.resendError);
  if (quotaSpent) await noteQuotaSpent(env, refusal, askedAt, sender);
  const retryAfter = Number(response.headers.get("retry-after"));
  return { ok: false, status: response.status, refusal, quotaSpent, retryAfterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter * 1_000) : null };
}

function logEmail(event: string, meta: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), svc: "ade-account-directory", kind: event, ...meta }));
}

/**
 * An email that was not sent because something isn't set up: a warning, so
 * a missing production secret shows in the Worker's logs, not just a line.
 */
function warnEmailSkipped(meta: { target: string; email: string; reason: "no_resend_key" | "no_clerk_key" | "no_recipient" | "no_alert_address" }): void {
  console.warn(JSON.stringify({ ts: new Date().toISOString(), svc: "ade-account-directory", kind: "cloud.email_skipped", level: "warn", ...meta }));
}

const CLERK_GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const CLERK_POSITIVE_INT = /^[1-9]\d{0,15}$/;

/** A verified GitHub external account on a Clerk user. Never holds an OAuth token. */
export type ClerkGithubAccount = {
  id: number;
  login: string | null;
};

/** What ADE reads about an account from Clerk's Backend API. The email is never logged. */
export type ClerkUserFacts = {
  email: string | null;
  /** Every verified address on the account, the primary one included. */
  emails: string[];
  createdAt: number | null;
  firstName: string | null;
  /** ADE's own account (`hasInternalFlag`). */
  internal: boolean;
  /** First verified `oauth_github` external account with a numeric GitHub user id, if any. */
  githubAccount: ClerkGithubAccount | null;
};

function parseVerifiedClerkGithubAccount(externalAccounts: unknown): ClerkGithubAccount | null {
  if (!Array.isArray(externalAccounts)) return null;
  for (const raw of externalAccounts) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    if (entry.provider !== "oauth_github") continue;
    if ((entry.verification as { status?: unknown } | null | undefined)?.status !== "verified") continue;
    const rawId = entry.provider_user_id;
    let id = NaN;
    if (typeof rawId === "number") {
      id = rawId;
    } else if (typeof rawId === "string" && CLERK_POSITIVE_INT.test(rawId.trim())) {
      id = Number(rawId.trim());
    }
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    const rawLogin = typeof entry.username === "string" ? entry.username.trim() : "";
    const login = CLERK_GITHUB_LOGIN.test(rawLogin) ? rawLogin : null;
    return { id, login };
  }
  return null;
}

/**
 * Whether a Clerk account is ADE's own (tests, smoke users, the team):
 * `ade_internal: true` in its private or public metadata. The one rule for
 * the sign-up webhook and for every email that leaves such accounts out.
 */
export function hasInternalFlag(account: { private_metadata?: unknown; public_metadata?: unknown } | undefined): boolean {
  const flagged = (metadata: unknown): boolean =>
    typeof metadata === "object" && metadata !== null && (metadata as Record<string, unknown>).ade_internal === true;
  return flagged(account?.private_metadata) || flagged(account?.public_metadata);
}

/** The account's Clerk user, or null without a Clerk key or when Clerk refuses. Throws when Clerk can't be reached. */
export async function readClerkUser(env: Pick<CloudEmailEnv, "CLERK_SECRET_KEY">, userId: string): Promise<ClerkUserFacts | null> {
  const lookup = await lookupClerkUser(env, userId);
  return lookup.kind === "found" ? lookup.user : null;
}

/** A Clerk lookup's answer: the user, a gone account (404), or a Clerk that refused or failed, or no key. */
export type ClerkUserLookup =
  | { kind: "found"; user: ClerkUserFacts }
  | { kind: "missing" }
  | { kind: "unavailable" }
  | { kind: "not_configured" };

/**
 * `readClerkUser` that tells a gone account (`missing`, Clerk's 404) from a
 * Clerk that refused or failed (`unavailable`: a 5xx, a rate limit, a bad
 * key), and `not_configured` without a key. Throws when Clerk can't be reached.
 */
export async function lookupClerkUser(env: Pick<CloudEmailEnv, "CLERK_SECRET_KEY">, userId: string): Promise<ClerkUserLookup> {
  const secretKey = env.CLERK_SECRET_KEY?.trim();
  if (!secretKey) return { kind: "not_configured" };
  const response = await fetch(`${CLERK_USERS_URL}/${encodeURIComponent(userId)}`, {
    headers: { authorization: `Bearer ${secretKey}`, accept: "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.status === 404) return { kind: "missing" };
  if (!response.ok) return { kind: "unavailable" };
  const user = await response.json() as {
    id?: unknown;
    primary_email_address_id?: unknown;
    email_addresses?: unknown;
    external_accounts?: unknown;
    created_at?: unknown;
    first_name?: unknown;
    private_metadata?: unknown;
    public_metadata?: unknown;
  };
  if (user.id !== undefined && user.id !== userId) return { kind: "unavailable" };
  const addresses = Array.isArray(user.email_addresses) ? user.email_addresses as Array<Record<string, unknown>> : [];
  const primary = addresses.find((address) => address.id === user.primary_email_address_id) ?? addresses[0];
  return {
    kind: "found",
    user: {
      email: typeof primary?.email_address === "string" ? primary.email_address : null,
      // Verified only: an address someone added but never proved is not theirs.
      emails: addresses.flatMap((address) => (typeof address.email_address === "string"
        && (address.verification as { status?: unknown } | null | undefined)?.status === "verified" ? [address.email_address] : [])),
      createdAt: typeof user.created_at === "number" ? user.created_at : null,
      firstName: typeof user.first_name === "string" ? user.first_name.trim().split(/\s+/)[0]?.slice(0, 40) || null : null,
      internal: hasInternalFlag(user),
      githubAccount: parseVerifiedClerkGithubAccount(user.external_accounts),
    },
  };
}

/** The account's primary address from Clerk, or null. Never logged. */
export async function accountEmail(env: CloudEmailEnv, userId: string): Promise<string | null> {
  return (await readClerkUser(env, userId))?.email ?? null;
}

/** `skipped`: no sender is set up or the account has no address, so trying again won't help. `failed`: refused or not reached, Clerk's lookup of the address too. */
export type CloudEmailResult = "sent" | "skipped" | "failed";

function deliveryCode(status: number): DeliveryFailure {
  if (status === 401 || status === 403) return "auth_refused";
  if (status === 429) return "rate_limited";
  return status >= 500 ? "provider" : "refused";
}

export async function sendCloudEmail(env: CloudEmailEnv, email: CloudEmail): Promise<CloudEmailResult> {
  const target = "owner" in email ? "owner" : "account";
  const sender = target === "owner" ? "owner" : email.kind ?? "cloud_notice";
  const meta = { target, email: email.kind ?? "cloud_notice" };
  const failed = (code: DeliveryFailure): "failed" => {
    if (email.failure) {
      try {
        reportCloudFailure(email.failure.event, { component: target, code, reason: code === "address_unavailable" ? "clerk_lookup" : "resend_send", ...email.failure.meta });
      } catch {
        // Keep the caller's original retry decision if telemetry fails.
      }
    }
    // Keyed notices have a backstop. Some owner alerts also release their claim for another attempt.
    else emailDeliveryFailed(target, code, Boolean(email.idempotencyKey || ("owner" in email && email.retryOnFailure)));
    return "failed";
  };
  const resendKey = env.RESEND_API_KEY?.trim();
  // Only these fixed cleanup kinds may label Sentry Logs. The general email field stays private.
  const cleanup = email.kind === "idle_warning" || email.kind === "idle_follow_up" || email.kind === "idle_held" || email.kind === "idle_deleted";
  if (cleanup) Object.assign(meta, { emailKind: email.kind, retry: email.idleRetry === true });
  if (!resendKey) {
    warnEmailSkipped({ ...meta, reason: "no_resend_key" });
    return "skipped";
  }
  if (target === "account" && !env.CLERK_SECRET_KEY?.trim()) {
    warnEmailSkipped({ ...meta, reason: "no_clerk_key" });
    return "skipped";
  }
  // Reserve final Pro monthly headroom exclusively for owner, security, billing, and credits emails.
  if (target === "account") {
    const hold = await nonCriticalEmailHold(env, sender, Date.now());
    if (hold && (hold.reason === "owner_headroom_reserved" || hold.reason === "monthly_quota_spent")) {
      logEmail("cloud.email_held", { ...meta, ...hold });
      return "failed";
    }
  }
  let lookingUp = target === "account";
  try {
    let to: string | null;
    if ("owner" in email) to = env.CLOUD_ALERT_EMAIL?.trim() || null;
    else {
      const lookup = await lookupClerkUser(env, email.userId);
      if (lookup.kind === "unavailable") {
        // Clerk refused or failed: the account may well have an address, so this is worth another try.
        logEmail("cloud.email_failed", { ...meta, reason: "address_unavailable" });
        return failed("address_unavailable");
      }
      to = lookup.kind === "found" ? lookup.user.email : null;
    }
    if (!to) {
      warnEmailSkipped({ ...meta, reason: target === "owner" ? "no_alert_address" : "no_recipient" });
      return "skipped";
    }
    if (isExampleAddress(to)) {
      logEmail("cloud.email_skipped", { ...meta, reason: "example_address" });
      return "skipped";
    }
    // Skip non-critical idle notices to permanently hard-bounced addresses to protect domain reputation.
    if (cleanup) {
      const suppressed = await readEmailSuppression(env, to);
      if (suppressed?.hardBounced) {
        logEmail("cloud.email_skipped", { ...meta, reason: "suppressed_bounced" });
        return "skipped";
      }
    }
    lookingUp = false;
    const renderInput: RenderedEmail = {
      subject: email.subject,
      text: email.text,
      ...("percentUsed" in email && email.percentUsed != null ? { percentUsed: email.percentUsed } : {}),
      badge: email.badge ?? (target === "owner" ? { label: "OWNER ALERT", tone: "amber" } : undefined),
      preheader: email.preheader,
      rows: email.rows,
      callout: email.callout,
      action: email.action,
      secondary: email.secondary,
      note: email.note,
      footer: email.footer ?? (target === "owner" ? OWNER_FOOTER : CLOUD_FOOTER),
      compactText: email.compactText,
    };
    const answer = await postToResend(
      env,
      resendKey,
      sender,
      { from: FROM_ADDRESS, to: [to], subject: email.subject, text: plainTextWithActions(renderInput), html: renderCloudEmail(renderInput) },
      email.idempotencyKey,
    );
    // A pending request or changed payload cannot satisfy the warning required before deletion.
    // Keep the same key and let the existing cleanup claim back off. Other notices keep their 409 handling.
    if (!answer.ok && answer.status === 409 && email.idempotencyKey && target === "account"
      && (email.kind === "idle_warning" || email.kind === "idle_follow_up")) {
      const reason = answer.refusal.resendError === "concurrent_idempotent_requests" ? "pending"
        : answer.refusal.resendError === "invalid_idempotent_request" ? "payload_changed" : "unknown";
      logEmail("cloud.email_refused", { ...meta, status: answer.status, outcome: "keyed_conflict", reason });
      return "failed";
    }
    if (!answer.ok && !(email.idempotencyKey && answer.status === 409)) {
      if (cleanup) Object.assign(meta, { outcome: answer.quotaSpent ? "quota" : "refused" });
      logEmail("cloud.email_refused", { ...meta, status: answer.status, ...answer.refusal });
      return answer.quotaSpent ? "failed" : failed(deliveryCode(answer.status));
    }
    logEmail("cloud.email_sent", { ...meta, status: answer.status, ...(cleanup ? { outcome: answer.ok ? "accepted" : "keyed_conflict" } : {}) });
    return "sent";
  } catch {
    logEmail("cloud.email_failed", meta);
    return failed(lookingUp ? "address_unavailable" : "unreachable");
  }
}

export type LaneShareInviteEmail = {
  /** The invited address, already normalized. */
  to: string;
  /**
   * Who shares: the giver's Clerk name, or null. Text the giver chose, so it
   * is cleaned here (`inviteSenderName`) before it goes in the email.
   */
  giverLabel: string | null;
  /** ADE's own invite link. The only link in the email. */
  link: string;
  /** Stable per-delivery idempotency key so retries never send duplicate emails. */
  idempotencyKey?: string;
};

const INVITE_SENDER_FALLBACK = "A DAEX user";
const MAX_INVITE_SENDER_NAME = 60;

/**
 * The giver's name as the invite email shows it. A name is the giver's own
 * text and the email goes to an address the giver typed, so nothing in it may
 * read as a link or an address a mail client would turn into one: words that
 * look like a URL or a host name are dropped, and so are `@`, control and
 * format characters, and markup characters. What is left is cut to 60
 * characters; nothing left is "A DAEX user".
 */
export function inviteSenderName(label: string | null | undefined): string {
  return personName(label) ?? INVITE_SENDER_FALLBACK;
}

/**
 * A person's Clerk name cleaned by the rule above, or null when nothing is
 * left. Also the receiver's name in the host read (`receiverName`), which a
 * host shows as the author of the guest's messages.
 */
export function personName(label: string | null | undefined): string | null {
  if (!label) return null;
  // Markup characters go first, so `PayPal[.]com` is a host name when the
  // host check reads it. The check runs again until nothing changes.
  let name = label.normalize("NFKC");
  for (;;) {
    const next = cleanNameWords(name).slice(0, MAX_INVITE_SENDER_NAME).trim();
    if (next === name) break;
    name = next;
  }
  return name || null;
}

function cleanNameWords(text: string): string {
  return text
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}]/gu, " ")
    .split(/\s+/)
    .map((word) => word.replace(/[@<>"'`{}[\]|=&]/g, ""))
    .filter((word) =>
      word
      && !/[:/\\]/.test(word)
      && !/^www\b/i.test(word)
      // A dot between two letters or digits: a host name (`evil.com`, `a.b.c`).
      && !/[\p{L}\p{N}][.\u3002\uFF0E\uFF61][\p{L}\p{N}]/u.test(word))
    .join(" ");
}

export type DirectEmailOutcome = "sent" | "not_configured" | "failed";
export type LaneShareInviteEmailOutcome = DirectEmailOutcome | "refused";

/**
 * A lane share invite to the address the giver typed, distinguishing non-retryable
 * quota/validation refusals (`"refused"`) from transient delivery failures (`"failed"`).
 */
export async function deliverLaneShareInviteEmail(env: CloudEmailEnv, invite: LaneShareInviteEmail): Promise<LaneShareInviteEmailOutcome> {
  const resendKey = env.RESEND_API_KEY?.trim();
  if (!resendKey) {
    logEmail("lane_share.email_skipped", { reason: "not_configured" });
    return "not_configured";
  }
  const hold = await nonCriticalEmailHold(env, "invite", Date.now());
  if (hold && (hold.reason === "owner_headroom_reserved" || hold.reason === "monthly_quota_spent")) {
    logEmail("lane_share.email_held", hold);
    return "refused";
  }
  const who = inviteSenderName(invite.giverLabel);
  const subject = `${who} shared a lane with you in DAEX`;
  const text = [
    `${who} invited you to collaborate on a lane in DAEX.`,
    "Sign in to DAEX with this email address to accept (this invite expires in 24 hours). If you didn't expect this, you can safely ignore it.",
    `Open the invite: ${invite.link}`,
  ].join("\n");
  try {
    const answer = await postToResend(env, resendKey, "invite", {
      from: FROM_ADDRESS,
      to: [invite.to],
      subject,
      text,
      html: renderCloudEmail({
        subject,
        preheader: `${who} invited you to a lane in DAEX.`,
        badge: { label: "LANE INVITE", tone: "violet" },
        rows: [
          { title: "Shared by", detail: who },
          { title: "Expires", detail: "24 hours" },
        ],
        text: text.split("\n").slice(0, -1).join("\n"),
        action: { label: "Open the invite", url: invite.link },
        footer: "DAEX lane share invite, sent because a DAEX user entered this address.",
      }),
    }, invite.idempotencyKey);
    if (!answer.ok) {
      if (invite.idempotencyKey && answer.status === 409 && answer.refusal.resendError !== "concurrent_idempotent_requests") {
        logEmail("lane_share.email_sent", { status: answer.status, outcome: "keyed_conflict" });
        return "sent";
      }
      logEmail("lane_share.email_refused", { status: answer.status, ...answer.refusal });
      // The giver types the address. A recipient validation refusal or spent daily quota is not an outage.
      if (answer.quotaSpent || answer.status === 400 || answer.status === 422) return "refused";
      emailDeliveryFailed("invite", deliveryCode(answer.status), false);
      return "failed";
    }
    logEmail("lane_share.email_sent", { status: answer.status });
    return "sent";
  } catch {
    logEmail("lane_share.email_failed", {});
    emailDeliveryFailed("invite", "unreachable", false);
    return "failed";
  }
}

/**
 * A lane share invite to the address the giver typed. Returns what happened,
 * so the invite can say whether the email went out; it never throws. The log
 * line carries the kind, the status and Resend's refusal (`readResendRefusal`):
 * no address, no names, no subject.
 */
export async function sendLaneShareInviteEmail(env: CloudEmailEnv, invite: LaneShareInviteEmail): Promise<DirectEmailOutcome> {
  const outcome = await deliverLaneShareInviteEmail(env, invite);
  return outcome === "refused" ? "failed" : outcome;
}
