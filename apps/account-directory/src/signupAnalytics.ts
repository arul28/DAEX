/**
 * `POST /webhooks/clerk` — Clerk's `user.created` and `user.deleted` webhooks,
 * turned into one `ade_signed_up` / `ade_account_deleted` PostHog event per
 * account.
 *
 * Sign-up happens on Clerk's own pages, so no ADE app sees it; this is the one
 * place that sees every sign-up exactly once. The event goes out under the same
 * distinct id every ADE client identifies with (`ade_user_` + a hash of the
 * Clerk user id, `identifyAccount` in productAnalyticsService.ts and
 * ProductAnalytics.swift), so it lands on the person those clients build.
 *
 * Clerk delivers through Svix: the request is signed with
 * `CLERK_WEBHOOK_SIGNING_SECRET`. The event uuid is derived from the Clerk
 * user id (`signupEventUuid`, `accountDeletedEventUuid`), so a retried
 * delivery and `scripts/analytics/reconcile-signups.mjs`, which backfills
 * sign-ups the webhook missed, all produce the same uuid for one account and
 * PostHog keeps one copy. `email.created` goes to `newDeviceEmail.ts` (Clerk's
 * "new device" email, which ADE sends itself). `session.revoked` and
 * `session.removed` end device OAuth grants linked to that Clerk session
 * (`machineGrants.ts`). Every other Clerk event type is acknowledged and
 * ignored.
 *
 * Test and internal accounts carry `ade_internal: true` in their Clerk
 * private or public metadata; the sign-up then carries `is_internal: true`
 * (event property and person property) so dashboards can leave them out.
 *
 * `signup_surface`, `signup_source` and `signup_entry` come from the client's suggestion in
 * Clerk's `unsafe_metadata` and pass only as values of closed lists
 * (`signupOrigin`); everything else is `unknown`. `signup_campaign` and
 * `first_utm_source` / `first_utm_medium` / `first_utm_campaign` come from the
 * same metadata (`daex_signup_campaign`, `daex_signup_utm_*`) and pass only as
 * slugs (`SIGNUP_CAMPAIGN_SLUG`); anything else is left out.
 *
 * `CLERK_WEBHOOK_SIGNING_SECRET` must be set, and `POSTHOG_PROJECT_TOKEN` for
 * sign-ups. Without them the route answers 503 and Clerk keeps retrying for a
 * while; a `user.deleted` still deletes the account's ADE Cloud data with no token.
 */

import { signOutRelayMachine, type RelayAccountPurgeEnv } from "./activityRelay";
import { alertSignupBurst, holdSuspiciousEmailAliasAccount, recordCanonicalGmailSignup, recordSignupIp, signupClientIp, signupUserAgent, suspiciousUnverifiedEmailAliasReason } from "./cloud/abuseSignals";
import { cancelAccountSubscription } from "./cloud/billing";
import { emailDomainOf, forgetNotBlocked, isCloudBlocked, isDomainBlocked, readBlockedEmailDomains } from "./cloud/blocks";
import { ipPrefix48HashOf, ipPrefixHashOf } from "./cloud/unverifiedBackstop";
import { eraseAccountData, recordAccountErasure } from "./accountErasure";
import type { GithubAppEnv } from "./githubApp/grants";
import { revokeSessionGrants, type MachineGrantRevokeEnv } from "./machineGrants";
import { logCloud, reportCloudFailure, type CloudEnv } from "./cloud/store";
import { deletedAccountKey, deletionRecorded } from "./cloud/deletedAccount";
import { hasInternalFlag, lookupClerkUser } from "./cloud/email";
import { accountDistinctId, uuidFromSeed } from "./sinkUtils";
import { verifyWebhookSignature } from "./webhookSignature";
import { handleClerkEmailCreated } from "./newDeviceEmail";
import { scheduleWelcomeEmail } from "./welcomeEmail";
import { captureCloudSafety, type CloudWaitUntil } from "./cloud/analytics";
import { queueGravityConversion, recordGravityOrganicSignup, recordGravitySignupAttribution, reportWaitingFirstAgentRuns, type GravityAdvertiserEnv } from "./cloud/gravityAdvertiser";
import { redeemCodeAtSignUp } from "./cloud/promoCodes";
import { parseClerkUserData } from "./laneShares/clerkAccount";
import { upsertClerkAccountCache } from "./laneShares/shareRows";

/** `RelayAccountPurgeEnv`: a `user.deleted` also removes the account's vault and settings on the push relay. */
export type SignupAnalyticsEnv = RelayAccountPurgeEnv & Partial<Omit<GithubAppEnv, "DB">> & Partial<Omit<MachineGrantRevokeEnv, "DB">> & {
  CLERK_WEBHOOK_SIGNING_SECRET?: string;
  POSTHOG_PROJECT_TOKEN?: string;
  POSTHOG_HOST?: string;
  /** For `user.deleted`: the account's ADE Cloud computers, plan and saved chats go with it, its lane shares close, and its project list goes. */
  DB?: D1Database;
  CLOUD_CHATS?: R2Bucket;
  AGENT37_API_KEY?: string;
  STRIPE_SECRET_KEY?: string;
  /** The plan prices: a deleted account's plan subscriptions are known by them (`cancelAccountSubscription`). */
  STRIPE_PLAN_PRICE_ID?: string;
  STRIPE_PRO_PRICE_ID?: string;
  STRIPE_MAX_PRICE_ID?: string;
  /** Keys the hashed sign-up address (`cloud/abuseSignals.ts`). */
  CLOUD_CHAT_MASTER_KEY?: string;
  /** The owner's sign-up burst alert (`cloud/abuseSignals.ts` `alertSignupBurst`). */
  RESEND_API_KEY?: string;
  CLOUD_ALERT_EMAIL?: string;
  BILLING_RETURN_ORIGIN?: string;
  /** A sign-up a Gravity ad brought is reported to Gravity (`cloud/gravityAdvertiser.ts`). */
  GRAVITY_ADVERTISER_API_KEY?: string;
  GRAVITY_ADVERTISER?: string;
  GRAVITY_ADVERTISER_TEST_CODE?: string;
  WEB_CLIENT_ORIGIN?: string;
};

const ROUTE = "/webhooks/clerk";
/** Room for `email.created`, which carries a whole rendered email. */
const MAX_BODY_BYTES = 512 * 1024;
const SIGNUP_METHODS = new Set(["google", "github", "apple", "microsoft", "gitlab", "discord", "linear"]);
/**
 * Where the sign-up happened, as the client suggests it in Clerk's
 * `unsafe_metadata.daex_signup_surface` (desktop and CLI sign-ups run on the
 * web client's `/sign-in` page with `?surface=`, the web client's own page says
 * `web_client`, the iPhone app `ios`). The person can write that metadata, so
 * only these values pass; anything else is `unknown`.
 */
export const SIGNUP_SURFACES = new Set(["desktop", "ios", "web_client", "site", "cli", "unknown"]);
/**
 * The first-touch source the web client carries from the marketing site
 * (`unsafe_metadata.daex_signup_source`, a slug the site derives from the
 * visitor's first referrer or utm_source). Same rule: these slugs or `unknown`.
 */
export const SIGNUP_SOURCES = new Set([
  "google", "bing", "chatgpt", "perplexity", "claude", "producthunt", "github", "x", "reddit", "hn",
  "youtube", "linkedin", "direct", "other", "unknown",
]);
/**
 * The marketing-site button that opened the web app the sign-up happened in
 * (`unsafe_metadata.daex_signup_entry`, from `?daex_entry=` on the site's link):
 * `site_cloud_cta` is the home page's "Get a free cloud computer" button.
 */
export const SIGNUP_ENTRIES = new Set(["site_cloud_cta", "unknown"]);
/**
 * An ad campaign's slug (`unsafe_metadata.daex_signup_campaign`, from the
 * landing's `?daex_src=` or `utm_campaign`, e.g. `free-machines-ad`) and the
 * first touch's utm values (`daex_signup_utm_*`). Not a closed list, so only a
 * lowercase slug passes: `[a-z0-9]` words joined by single hyphens, at most 64.
 */
export const SIGNUP_CAMPAIGN_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SIGNUP_CAMPAIGN_MAX = 64;
const SIGNUP_ANON_ID = /^[A-Za-z0-9_-]{16,128}$/;

/** Random anonymous PostHog distinct id suggested at sign-up for pre-sign-up stitching; rejects account ids and PII. */
export function signupAnonId(data: ClerkUserData | undefined): string | null {
  const metadata = signupMetadata(data);
  const raw = metadata.daex_signup_anon_id;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!SIGNUP_ANON_ID.test(trimmed) || trimmed.startsWith("ade_user_")) return null;
  return trimmed;
}

/** `value` when it is a campaign slug (case aside), else null. */
export function signupCampaignSlug(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const slug = value.trim().toLowerCase();
  return slug.length <= SIGNUP_CAMPAIGN_MAX && SIGNUP_CAMPAIGN_SLUG.test(slug) ? slug : null;
}

export function isSignupAnalyticsRequest(url: URL): boolean {
  return url.pathname === ROUTE;
}

/**
 * The `ade_signed_up` uuid for one account. The webhook, its retries and the
 * reconcile backfill (`scripts/analytics/reconcile-signups.mjs`, which copies
 * this) all derive the same one, so PostHog keeps one sign-up per account.
 * PostHog deduplicates on uuid, distinct id, event and the event's day, so
 * the timestamp must also stay Clerk's `created_at` everywhere.
 */
export function signupEventUuid(userId: string): Promise<string> {
  return uuidFromSeed(`ade-signed-up-v1:${userId}`);
}

/** The `ade_account_deleted` uuid for one account, same idea as `signupEventUuid`. */
export function accountDeletedEventUuid(userId: string): Promise<string> {
  return uuidFromSeed(`ade-account-deleted-v1:${userId}`);
}

type ClerkUserData = {
  id?: unknown;
  user_id?: unknown;
  revoked_session_id?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  deleted?: unknown;
  email_addresses?: Array<{ email_address?: unknown }>;
  external_accounts?: Array<{ provider?: unknown }>;
  password_enabled?: unknown;
  private_metadata?: unknown;
  public_metadata?: unknown;
  unsafe_metadata?: unknown;
};

type ClerkUserEvent = {
  type?: unknown;
  /** When Clerk created the event (ms); the same on every retry. */
  timestamp?: unknown;
  data?: ClerkUserData;
};

/** The sign-up's `unsafe_metadata`: the client's suggestions, each checked where it is read. */
function signupMetadata(data: ClerkUserData | undefined): Record<string, unknown> {
  return typeof data?.unsafe_metadata === "object" && data.unsafe_metadata !== null ? data.unsafe_metadata as Record<string, unknown> : {};
}

/** Server-set `daex_signup_method` in Clerk private/public metadata (never `unsafe_metadata`), for Backend API sign-ups. */
function trustedSignupMethod(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== "object") return null;
  const raw = (metadata as Record<string, unknown>).daex_signup_method;
  if (typeof raw !== "string") return null;
  const name = raw.trim().toLowerCase();
  return SIGNUP_METHODS.has(name) ? name : null;
}

/** `google`, `github`, … for an OAuth or server-marked 1-step sign-up; `email` otherwise. Never the address. */
export function signupMethod(data: ClerkUserData | undefined): string {
  const provider = data?.external_accounts?.[0]?.provider;
  if (typeof provider === "string") {
    const name = provider.replace(/^oauth_/, "").toLowerCase();
    return SIGNUP_METHODS.has(name) ? name : "other_oauth";
  }
  return trustedSignupMethod(data?.private_metadata) ?? trustedSignupMethod(data?.public_metadata) ?? "email";
}

/**
 * `signup_surface`, `signup_source` and `signup_entry` from the sign-up's `unsafe_metadata`.
 * The client only suggests them: a value outside the closed lists, free text
 * included, never reaches PostHog and reads as `unknown`.
 */
export function signupOrigin(data: ClerkUserData | undefined): {
  surface: string;
  source: string;
  entry: string;
  /** `signup_campaign` and `first_utm_*`, only those that are slugs. */
  attribution: Record<string, string>;
} {
  const metadata = signupMetadata(data);
  const pick = (value: unknown, allowed: ReadonlySet<string>): string =>
    typeof value === "string" && allowed.has(value) ? value : "unknown";
  return {
    surface: pick(metadata.daex_signup_surface, SIGNUP_SURFACES),
    source: pick(metadata.daex_signup_source, SIGNUP_SOURCES),
    entry: pick(metadata.daex_signup_entry, SIGNUP_ENTRIES),
    attribution: signupAttribution(metadata),
  };
}

/**
 * A sign-up that a Gravity ad brought (the web app passed the ad click as
 * `unsafe_metadata.daex_gr`): the click is kept and the sign-up reported to
 * Gravity (`cloud/gravityAdvertiser.ts`). Else one the web app marked for
 * Gravity (`daex_gm: "1"`: the US or Canada, analytics on, no GPC) is reported
 * without a click. Every other sign-up, and an internal one: nothing. A failed
 * write throws, so the webhook asks Clerk to deliver again; a redelivery keeps
 * the first click and saves the same event (`queueGravityConversion`).
 */
async function reportGravitySignup(
  env: GravityAdvertiserEnv,
  waitUntil: CloudWaitUntil,
  userId: string,
  data: ClerkUserData | undefined,
  signupIp: string | null,
  signupUa: string | null,
  createdAtMs: number,
): Promise<void> {
  const metadata = typeof data?.unsafe_metadata === "object" && data.unsafe_metadata !== null
    ? data.unsafe_metadata as Record<string, unknown>
    : {};
  const measure = metadata.daex_gm === "1";
  if (metadata.daex_gr === undefined && !measure) return;
  if (hasInternalFlag(data)) return;
  const kept = metadata.daex_gr !== undefined
    && await recordGravitySignupAttribution(env, { userId, encoded: metadata.daex_gr, signupIp, signupUserAgent: signupUa, signedUpAtMs: createdAtMs }) !== null;
  if (!kept) {
    if (!measure) return;
    await recordGravityOrganicSignup(env, { userId, signupIp, signupUserAgent: signupUa, signedUpAtMs: createdAtMs });
  }
  await queueGravityConversion(env, waitUntil, { userId, eventName: "CompleteRegistration", eventKey: "signup", eventTimeMs: createdAtMs });
  // An agent that already ran before this sign-up was recorded.
  await reportWaitingFirstAgentRuns(env, waitUntil, userId);
}

function signupAttribution(metadata: Record<string, unknown>): Record<string, string> {
  const attribution: Record<string, string> = {};
  const fields: Array<[string, unknown]> = [
    ["signup_campaign", metadata.daex_signup_campaign],
    ["first_utm_source", metadata.daex_signup_utm_source],
    ["first_utm_medium", metadata.daex_signup_utm_medium],
    ["first_utm_campaign", metadata.daex_signup_utm_campaign],
  ];
  for (const [key, value] of fields) {
    const slug = signupCampaignSlug(value);
    if (slug) attribution[key] = slug;
  }
  return attribution;
}

/** The body as text, or null past `MAX_BODY_BYTES`; stops reading once it is over. */
async function readBoundedBody(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** The list of deletions surely knows a deleted account for this long: it goes after the last repeat, at 24 h (`accountErasure.ts`). */
const DELETIONS_KNOWN_MS = 23 * 3_600_000;

/**
 * Whether the account of a `user.created` or `user.updated` is deleted, so nothing may be written under its ID: Clerk
 * delivers a refused event again for days, and no repeat of the deletion would clean what a late one writes. An event is
 * never later than its account's deletion, so a recent one needs only the list. For an older one Clerk is asked.
 * Throws when Clerk can't answer (or no key is set to ask with), so that it delivers again.
 */
async function accountIsGone(env: SignupAnalyticsEnv & { DB: D1Database }, userId: string, eventAt: number): Promise<boolean> {
  if (await deletionRecorded(env, userId)) return true;
  // Birth-blocked spam accounts fast-erased on `user.deleted` are re-keyed under `deleted:<hash>`
  // in `cloud_blocks` without scheduling 24h `account_erasures` cron repeats.
  try {
    const fastErased = await env.DB.prepare(
      "select 1 as one from cloud_blocks where user_id = ? and reason like 'blocked_email_domain:%' limit 1",
    ).bind(await deletedAccountKey(userId)).first<{ one: number }>();
    if (fastErased?.one === 1) return true;
  } catch (error) {
    const msg = error instanceof Error ? error.message : "unknown";
    if (!/no such table/i.test(msg)) throw error;
  }
  if (Date.now() - eventAt <= DELETIONS_KNOWN_MS) return false;
  const { kind } = await lookupClerkUser(env, userId);
  if (kind !== "found" && kind !== "missing") throw new Error(`Clerk lookup: ${kind}`);
  return kind === "missing";
}

/** A late event whose account couldn't be checked, reported: Clerk delivers it again. */
function accountCheckFailed(error: unknown): Response {
  reportCloudFailure("signup.account_check_failed", { message: error instanceof Error ? error.message : "unknown" }, "signup");
  return json(502, { error: "account_check_failed" });
}

export async function handleSignupAnalyticsRequest(
  request: Request,
  env: SignupAnalyticsEnv,
  waitUntil?: CloudWaitUntil,
): Promise<Response> {
  if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
  const secret = env.CLERK_WEBHOOK_SIGNING_SECRET?.trim();
  const token = env.POSTHOG_PROJECT_TOKEN?.trim();
  const analyticsToken = token && /^phc_[A-Za-z0-9_-]{8,}$/.test(token) ? token : null;
  // Without analytics a deleted account must still lose its ADE Cloud data.
  if (!secret || (!analyticsToken && !env.DB)) return json(503, { error: "not_configured" });

  const id = request.headers.get("svix-id") ?? "";
  const timestamp = request.headers.get("svix-timestamp") ?? "";
  const signatureHeader = request.headers.get("svix-signature") ?? "";
  if (!id || !timestamp || !signatureHeader) return json(400, { error: "missing_signature" });
  const body = await readBoundedBody(request);
  if (body === null) return json(413, { error: "too_large" });
  const verified = await verifyWebhookSignature({
    secret,
    id,
    timestamp,
    body,
    signatureHeader,
    nowSeconds: Math.floor(Date.now() / 1000),
  });
  if (verified === "secret_unreadable") reportCloudFailure("signup_webhook_secret_unreadable", {}, "signup");
  // Clerk delivers a refused event again for about a day, then drops it; with ADE sending the new-device email
  // (`newDeviceEmail.ts`), a signing secret out of step would lose that notice, so a refusal is reported.
  if (verified === "invalid") reportCloudFailure("clerk_webhook_bad_signature", {}, "signup");
  if (verified !== "valid") return json(401, { error: "bad_signature" });

  let payload: ClerkUserEvent;
  try {
    payload = JSON.parse(body) as ClerkUserEvent;
  } catch {
    return json(400, { error: "bad_json" });
  }
  // Clerk's "new device" email, which ADE sends itself (`newDeviceEmail.ts`); every other email is ignored there.
  if (payload.type === "email.created") {
    const eventAt = typeof payload.timestamp === "number" && Number.isFinite(payload.timestamp) ? payload.timestamp : Date.now();
    return handleClerkEmailCreated(env, (payload.data ?? {}) as Parameters<typeof handleClerkEmailCreated>[1], eventAt);
  }
  if (payload.type === "session.revoked" || payload.type === "session.removed") {
    const sessionUserId = typeof payload.data?.user_id === "string" ? payload.data.user_id.trim() : "";
    const rawSessionId = typeof payload.data?.revoked_session_id === "string" && payload.data.revoked_session_id.trim()
      ? payload.data.revoked_session_id.trim()
      : typeof payload.data?.id === "string"
        ? payload.data.id.trim()
        : "";
    if (!sessionUserId || sessionUserId.length > 512 || !rawSessionId || rawSessionId.length > 512) {
      return json(400, { error: "bad_session" });
    }
    if (!env.DB) return json(200, { ignored: true });
    try {
      const relayConfigured = Boolean(env.ACTIVITY_RELAY && env.DIRECTORY_AUTH_SECRET?.trim() && env.PUSH_RELAY_URL?.trim());
      const result = await revokeSessionGrants({
        DB: env.DB,
        CLERK_OAUTH_CLIENT_ID: env.CLERK_OAUTH_CLIENT_ID,
        MACHINE_GRANT_SEAL_KEY: env.MACHINE_GRANT_SEAL_KEY,
        CLERK_SECRET_KEY: env.CLERK_SECRET_KEY,
        CLERK_OAUTH_APPLICATION_ID: env.CLERK_OAUTH_APPLICATION_ID,
      }, {
        userId: sessionUserId,
        sessionId: rawSessionId,
        nowMs: Date.now(),
        syncRelaySignOut: relayConfigured
          ? async (entry) => {
            const relay = await signOutRelayMachine(env, entry.userId, entry.machineKey, {
              upsert: true,
              revokedAtMs: entry.revokedAtMs,
            });
            if (!relay.ok) {
              reportCloudFailure("directory.session_revoke_relay_failed", { userId: entry.userId, message: relay.reason }, "directory");
            }
            return relay.ok;
          }
          : undefined,
      });
      if (result.needsRetry) {
        return json(502, { error: "session_revoke_retry_required" });
      }
      return json(200, {
        sessionRevoked: true,
        grantsRevoked: result.revoked,
        grantsPending: result.pending,
        machinesSignedOut: result.signedOutMachineKeys.length,
      });
    } catch (error) {
      reportCloudFailure("directory.session_revoke_failed", {
        userId: sessionUserId,
        message: error instanceof Error ? error.message : "unknown",
      }, "directory");
      return json(502, { error: "session_revoke_failed" });
    }
  }
  if (payload.type === "user.updated") {
    const updatedUserId = typeof payload.data?.id === "string" ? payload.data.id.trim() : "";
    if (!updatedUserId || updatedUserId.length > 512) return json(400, { error: "bad_user" });
    if (env.DB) {
      const account = parseClerkUserData(payload.data);
      const eventAt = typeof payload.timestamp === "number" && Number.isFinite(payload.timestamp) ? payload.timestamp
        : typeof payload.data?.updated_at === "number" ? payload.data.updated_at : Date.now();
      let updatedGone = false;
      try {
        updatedGone = await accountIsGone({ ...env, DB: env.DB }, updatedUserId, eventAt);
      } catch (error) {
        return accountCheckFailed(error);
      }
      if (Array.isArray(payload.data?.email_addresses)) {
        try {
          const { domains } = await readBlockedEmailDomains({ DB: env.DB });
          const matched = payload.data.email_addresses
            .map((entry) => (typeof entry?.email_address === "string" ? entry.email_address.trim().toLowerCase() : ""))
            .find((email) => isDomainBlocked(emailDomainOf(email), domains));
          if (matched) {
            const domain = emailDomainOf(matched);
            const listedAs = updatedGone ? await deletedAccountKey(updatedUserId) : updatedUserId;
            const now = Date.now();
            if (!updatedGone) {
              const acct = await env.DB.prepare(
                "select user_id, stripe_subscription_id, stripe_customer_id from cloud_accounts where user_id = ?",
              ).bind(updatedUserId).first<{ user_id: string; stripe_subscription_id: string | null; stripe_customer_id: string | null }>();
              if (acct && (acct.stripe_subscription_id || acct.stripe_customer_id)) {
                await cancelAccountSubscription({ ...env, DB: env.DB } as CloudEnv, acct, now, "blocked_account");
              }
            }
            // Leave `email_hash` and `ip_prefix_hash` null on `user.updated`: domain blocks are
            // enforced locally without Clerk API calls, `user.updated` may carry a Clerk Dashboard
            // admin's IP rather than the end user's, and the distinct `blocked_email_domain_update:`
            // prefix ensures later deletions of older accounts always run full GDPR erasure.
            await env.DB.prepare(`
              insert into cloud_blocks (user_id, reason, email_hash, ip_prefix_hash, created_at)
              select ?1, ?2, null, null, ?3
              where not exists (select 1 from cloud_blocks where user_id = ?1)
            `).bind(listedAs, `blocked_email_domain_update:${domain}`, now).run();
            forgetNotBlocked(updatedUserId);
            logCloud("cloud.blocked_email_domain_update", { userId: updatedUserId, domain });
            captureCloudSafety(env, waitUntil, updatedUserId, "blocked_email_domain", "update", now, { operation: "signup" });
          }
        } catch (error) {
          reportCloudFailure("cloud.blocked_email_domain_write_failed", { userId: updatedUserId, message: error instanceof Error ? error.message : "unknown" }, "signup");
          return json(502, { error: "blocked_domain_write_failed" });
        }
      }
      if (updatedGone) return json(200, { ignored: true });
      if (account) {
        try {
          await upsertClerkAccountCache(env.DB, updatedUserId, account, eventAt, { throwOnError: true });
        } catch (error) {
          reportCloudFailure("directory.clerk_cache_update_failed", {
            userId: updatedUserId,
            message: error instanceof Error ? error.message : "unknown",
          }, "directory");
          return json(502, { error: "clerk_cache_update_failed" });
        }
      }
    }
    return json(200, { updated: true });
  }
  if (payload.type !== "user.created" && payload.type !== "user.deleted") return json(200, { ignored: true });
  const userId = typeof payload.data?.id === "string" ? payload.data.id.trim() : "";
  if (!userId || userId.length > 512) return json(400, { error: "bad_user" });

  let deletedBlockedAtBirth = false;
  if (payload.type === "user.deleted" && env.DB) {
    // Fast-path lightweight erasure for fresh `blocked_email_domain:*` spam accounts that never
    // created a `cloud_accounts` row, so a spam wave auto-deleted from Clerk cannot flood
    // `account_erasures` cron repeats or push legitimate GDPR erasures out of the relay list.
    try {
      const goneKey = await deletedAccountKey(userId);
      const fastCutoff = Date.now() - 15 * 60_000;
      const birthBlocked = await env.DB.prepare(`
        select 1 as one
        from cloud_blocks
        where user_id in (?1, ?2) and reason like 'blocked_email_domain:%' and created_at >= ?3
          and not exists (select 1 from cloud_accounts where user_id = ?1)
          and not exists (select 1 from machines where user_id = ?1)
          and not exists (select 1 from account_projects where user_id = ?1)
          and not exists (select 1 from lane_shares where giver_user_id = ?1 or receiver_user_id = ?1)
          and not exists (select 1 from github_app_grants where user_id = ?1)
          and not exists (select 1 from daex_hosted_repos where user_id = ?1)
        limit 1
      `).bind(userId, goneKey, fastCutoff).first<{ one: number }>();
      if (birthBlocked?.one === 1) {
        await env.DB.batch([
          env.DB.prepare("update cloud_blocks set user_id = ? where user_id = ?").bind(goneKey, userId),
          env.DB.prepare("update or replace cloud_signup_ips set user_id = ? where user_id = ?").bind(goneKey, userId),
          env.DB.prepare("update or ignore cloud_signup_email_hashes set user_id = ? where user_id = ?").bind(goneKey, userId),
          env.DB.prepare("delete from cloud_signup_email_hashes where user_id = ?").bind(userId),
          env.DB.prepare("delete from cloud_signup_burst_holds where user_id = ?").bind(userId),
          env.DB.prepare("delete from welcome_emails where user_id = ?").bind(userId),
          env.DB.prepare("delete from lane_share_clerk_cache where user_id = ?").bind(userId),
        ]);
        forgetNotBlocked(userId);
        deletedBlockedAtBirth = true;
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : "unknown";
      if (!/no such table/i.test(msg)) {
        reportCloudFailure("account.blocked_spam_fast_erasure_failed", { userId, message: msg });
      }
    }
    if (!deletedBlockedAtBirth) {
      // Before the capture, so a failure here asks Clerk to deliver again. The
      // record first: the minute cron runs the deletion again until no token
      // from before it works (`accountErasure.ts`), even if every delivery fails.
      const erasureEnv = { ...env, DB: env.DB };
      try {
        await recordAccountErasure(env.DB, userId, Date.now());
      } catch (error) {
        reportCloudFailure("account.erasure_record_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
        return json(502, { error: "erasure_record_failed" });
      }
      const failure = await eraseAccountData(erasureEnv, userId);
      if (failure) return json(502, { error: failure.error });
    }
  }
  let gone = false;
  let blockedDomain: string | null = null;
  if (payload.type === "user.created" && env.DB) {
    const sentAt = typeof payload.timestamp === "number" && Number.isFinite(payload.timestamp) ? payload.timestamp : null;
    const createdAtMs = typeof payload.data?.created_at === "number" ? payload.data.created_at : sentAt ?? Date.now();
    const eventAt = sentAt ?? createdAtMs;
    try {
      gone = await accountIsGone({ ...env, DB: env.DB }, userId, eventAt);
    } catch (error) {
      return accountCheckFailed(error);
    }
    const madeHere = trustedSignupMethod(payload.data?.private_metadata) !== null;
    const rawSignupIp = madeHere ? null : signupClientIp(payload);
    const signedUpAs = gone ? await deletedAccountKey(userId) : userId;
    // Auto-block sign-ups from blocked email domains (e.g. reseller/bot farms) at birth: writes a
    // `cloud_blocks` row for the account + its signup IP prefix (blocking provider-switching from
    // the same host), best-effort deletes the spam user from Clerk, and skips welcome emails,
    // promo redemption, Gravity conversion reporting, and PostHog `ade_signed_up` pollution.
    if (Array.isArray(payload.data?.email_addresses)) {
      try {
        const { domains } = await readBlockedEmailDomains({ DB: env.DB });
        const matched = payload.data.email_addresses
          .map((entry) => (typeof entry?.email_address === "string" ? entry.email_address.trim().toLowerCase() : ""))
          .find((email) => isDomainBlocked(emailDomainOf(email), domains));
        if (matched) {
          blockedDomain = emailDomainOf(matched);
          const now = Date.now();
          const signupIpPrefix = await ipPrefixHashOf(env, rawSignupIp);
          const signupIpPrefix48 = await ipPrefix48HashOf(env, rawSignupIp);
          // Leave `email_hash` null so automatic domain blocks never force per-request Clerk
          // lookups in `identityBlocked`; record `ip_prefix_hash` (and a companion IPv6 `/48`
          // row for budget VPS rotation) so unverified accounts switching to Gmail/Outlook from
          // the same host are soft-held in `unverifiedBackstop.ts` for 7 days without hard-blocking
          // paid or verified users sharing a NAT/VPN IP.
          await env.DB.batch([
            env.DB.prepare(`
              insert into cloud_blocks (user_id, reason, email_hash, ip_prefix_hash, created_at)
              select ?1, ?2, null, ?3, ?4
              where not exists (select 1 from cloud_blocks where user_id = ?1 and reason like 'blocked_email_domain:%')
            `).bind(signedUpAs, `blocked_email_domain:${blockedDomain}`, signupIpPrefix, now),
            ...(signupIpPrefix ? [env.DB.prepare(`
              update cloud_blocks set ip_prefix_hash = coalesce(ip_prefix_hash, ?1)
              where user_id = ?2 and reason like 'blocked_email_domain:%' and ip_prefix_hash is null
            `).bind(signupIpPrefix, signedUpAs)] : []),
            ...(signupIpPrefix48 && signupIpPrefix48 !== signupIpPrefix ? [env.DB.prepare(`
              insert into cloud_blocks (user_id, reason, email_hash, ip_prefix_hash, created_at)
              select ?1, ?2, null, ?3, ?4
              where not exists (select 1 from cloud_blocks where user_id = ?1 and reason like 'blocked_email_domain_v6_48:%')
            `).bind(signedUpAs, `blocked_email_domain_v6_48:${blockedDomain}`, signupIpPrefix48, now)] : []),
          ]);
          forgetNotBlocked(userId);
          logCloud("cloud.blocked_email_domain_signup", { userId, domain: blockedDomain, ipBlocked: Boolean(signupIpPrefix) });
          captureCloudSafety(env, waitUntil, userId, "blocked_email_domain", "signup", now, { operation: "signup" });
        }
      } catch (error) {
        reportCloudFailure("cloud.blocked_email_domain_write_failed", { userId, message: error instanceof Error ? error.message : "unknown" }, "signup");
        return json(502, { error: "blocked_domain_write_failed" });
      }
    }
    if (!blockedDomain && Array.isArray(payload.data?.email_addresses)) {
      const emails = payload.data.email_addresses
        .map((entry) => (typeof entry?.email_address === "string" ? entry.email_address.trim() : ""))
        .filter(Boolean);
      // Record keyed canonical Gmail hash across ALL signup methods (including delayed webhooks
      // arriving after deletion, under `signedUpAs` = `deleted:<hash>`) so any 2nd account sharing
      // the same Gmail inbox automatically receives a soft GitHub-verification hold.
      if (emails.length > 0) {
        await recordCanonicalGmailSignup({ ...env, DB: env.DB }, signedUpAs, emails, createdAtMs, Date.now(), waitUntil);
      }
      if (!gone && !madeHere && signupMethod(payload.data) === "email") {
        // Soft GitHub-verification hold for non-OAuth disposable-Gmail / `+`-alias sign-ups
        // (Emailnator `googlemail.com`, 3+ dot Gmail, bulk `+` aliases). Legitimate users can still
        // unlock cleanly by connecting a 30+ day GitHub account or a card.
        const aliasReason = emails
          .map((email) => suspiciousUnverifiedEmailAliasReason(email))
          .find((reason): reason is NonNullable<typeof reason> => reason !== null);
        if (aliasReason) {
          await holdSuspiciousEmailAliasAccount({ ...env, DB: env.DB }, userId, aliasReason, Date.now(), waitUntil);
        }
      }
    }
    if (!gone && !blockedDomain) {
      const account = parseClerkUserData(payload.data);
      if (account) await upsertClerkAccountCache(env.DB, userId, account, eventAt);
      // The day-2 getting-started email (`welcomeEmail.ts`). Nothing else makes
      // its row, so a failed write asks Clerk to deliver again; every step of a
      // `user.created` is safe to repeat (the row and the address keep the first).
      try {
        await scheduleWelcomeEmail(env.DB, { userId, signedUpAtMs: createdAtMs, internal: hasInternalFlag(payload.data) });
      } catch (error) {
        reportCloudFailure("welcome_email.schedule_failed", { message: error instanceof Error ? error.message : "unknown" }, "signup");
        return json(502, { error: "welcome_email_schedule_failed" });
      }
    }
    // The sign-up's address, hashed, for the daily report's burst alarm (`cloud/abuseSignals.ts`), a deleted account's
    // under its own hash. Never fails the webhook.
    // One-step sign-in made this account from here (Clerk's Backend API), so the request Clerk saw was this
    // Worker's own: its address and user agent are not the person's. That sign-in records the person's own
    // address itself (`githubApp/accountAuthRoutes.ts`): recorded here, every such account would share one.
    const ipHash = madeHere ? null : await recordSignupIp({ DB: env.DB, CLOUD_CHAT_MASTER_KEY: env.CLOUD_CHAT_MASTER_KEY }, signedUpAs, rawSignupIp, createdAtMs);
    // Always evaluate burst holds and deduplicated hourly owner alerts against the recorded signup time.
    // Skip inserting a `blockedDomain` user itself into `cloud_signup_burst_holds` (it is already blocked
    // and about to be purged from Clerk) while still holding other unverified accounts on the same IP.
    if (ipHash) await alertSignupBurst({ ...env, DB: env.DB }, signedUpAs, ipHash, Date.now(), createdAtMs, { skipSelfHold: Boolean(blockedDomain) });
    // Best-effort purge of a blocked-domain spam user from Clerk after `cloud_signup_ips` is recorded
    // so spam signups do not inflate Clerk user counts (Clerk's native Blocklist requires a higher plan).
    // Never fail the webhook on Clerk API errors: the D1 block is already committed above.
    const clerkSecret = env.CLERK_SECRET_KEY?.trim();
    if (blockedDomain && !gone && clerkSecret) {
      let delRes: Response | null = null;
      try {
        delRes = await fetch(`https://api.clerk.com/v1/users/${encodeURIComponent(userId)}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${clerkSecret}` },
          signal: AbortSignal.timeout(5_000),
        });
        if (!delRes.ok && delRes.status !== 404) {
          logCloud("cloud.blocked_email_domain_clerk_delete_failed", { userId, domain: blockedDomain, status: delRes.status });
        }
      } catch (error) {
        logCloud("cloud.blocked_email_domain_clerk_delete_failed", {
          userId,
          domain: blockedDomain,
          message: error instanceof Error ? error.message : "unknown",
        });
      } finally {
        await delRes?.body?.cancel().catch(() => {});
      }
    }
    // The promo code an ad's link carried through this sign-up (`cloud/promoCodes.ts`). A refusal is an answer; only a
    // failed write asks Clerk to deliver again, after which every step above repeats safely.
    const signupCode = signupMetadata(payload.data).daex_signup_code;
    if (signupCode !== undefined && !gone && !blockedDomain) {
      try {
        await redeemCodeAtSignUp({ ...env, DB: env.DB } as CloudEnv, userId, signupCode, {
          now: Date.now(),
          waitUntil,
          ...(typeof payload.data?.created_at === "number" ? { signedUpAt: payload.data.created_at } : {}),
        });
      } catch (error) {
        reportCloudFailure("cloud.promo.sign_up_failed", { userId, message: error instanceof Error ? error.message : "unknown" }, "signup");
        return json(502, { error: "promo_code_failed" });
      }
    }
    // After the promo step. A failed write asks Clerk to deliver again, like the steps above; the outbox key keeps
    // the report to one.
    if (!gone && !blockedDomain) {
      try {
        await reportGravitySignup({ ...env, DB: env.DB }, waitUntil, userId, payload.data, rawSignupIp, madeHere ? null : signupUserAgent(payload), createdAtMs);
      } catch (error) {
        reportCloudFailure("cloud.gravity_advertiser.signup_failed", { message: error instanceof Error ? error.message : "unknown" }, "signup");
        return json(502, { error: "gravity_report_failed" });
      }
    }
  }
  // Keep blocked-domain spam signups and deletions of blocked accounts out of PostHog product funnels.
  if (payload.type === "user.created" && blockedDomain) return json(200, { blocked: true });
  if (!analyticsToken) return payload.type === "user.deleted" ? json(200, { deleted: true }) : json(503, { error: "not_configured" });
  if (payload.type === "user.deleted") {
    if (deletedBlockedAtBirth) return json(200, { deleted: true, blocked: true });
    if (env.DB) {
      try {
        if (await isCloudBlocked({ DB: env.DB }, userId)) return json(200, { deleted: true, blocked: true });
      } catch (error) {
        const msg = error instanceof Error ? error.message : "unknown";
        if (!/no such table/i.test(msg)) {
          reportCloudFailure("signup.deleted_block_check_failed", { userId, message: msg });
        }
      }
    }
  }

  const distinctId = await accountDistinctId(userId);
  let capture: Record<string, unknown>;
  if (payload.type === "user.created") {
    const createdAtMs = typeof payload.data?.created_at === "number" ? payload.data.created_at : null;
    const signedUpAt = createdAtMs ? new Date(createdAtMs).toISOString() : null;
    const isInternal = hasInternalFlag(payload.data);
    const origin = signupOrigin(payload.data);
    capture = {
      api_key: analyticsToken,
      distinct_id: distinctId,
      event: "ade_signed_up",
      uuid: await signupEventUuid(userId),
      ...(signedUpAt ? { timestamp: signedUpAt } : {}),
      properties: {
        signup_method: signupMethod(payload.data),
        signup_surface: origin.surface,
        signup_source: origin.source,
        signup_entry: origin.entry,
        ...origin.attribution,
        client: "account",
        interactive: true,
        is_internal: isInternal,
        $set: { is_internal: isInternal },
        $set_once: {
          // A deleted account's sign-up still counts, as its deletion does, but doesn't name it.
          ...(gone ? {} : { clerk_user_id: userId }),
          signed_up_at: signedUpAt,
          signup_surface: origin.surface,
          signup_source: origin.source,
          signup_entry: origin.entry,
          ...origin.attribution,
        },
        $geoip_disable: true,
      },
    };
  } else {
    // Clerk's deleted payload is `{ id, object, deleted: true }`: no metadata
    // and no created_at. The event's own timestamp is the same on a retry, so
    // the retry lands on the same day and PostHog still keeps one.
    const eventMs = typeof payload.timestamp === "number" ? payload.timestamp : null;
    capture = {
      api_key: analyticsToken,
      distinct_id: distinctId,
      event: "ade_account_deleted",
      uuid: await accountDeletedEventUuid(userId),
      ...(eventMs ? { timestamp: new Date(eventMs).toISOString() } : {}),
      properties: {
        client: "account",
        interactive: true,
        $geoip_disable: true,
      },
    };
  }
  const host = (env.POSTHOG_HOST?.trim() || "https://us.i.posthog.com").replace(/\/+$/, "");
  const response = await fetch(`${host}/i/v0/e/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(capture),
  });
  // A failed capture asks Clerk to deliver again; the uuid keeps it one event.
  if (!response.ok) return json(502, { error: "capture_failed" });
  // Over its quota PostHog answers 200 and drops the event; Clerk retries for
  // about three days, which usually outlasts it.
  const result = (await response.json().catch(() => null)) as { quota_limited?: unknown } | null;
  if (Array.isArray(result?.quota_limited) && result.quota_limited.length > 0) {
    return json(503, { error: "capture_quota_limited" });
  }
  if (payload.type === "user.created") {
    const anonId = signupAnonId(payload.data);
    if (anonId) {
      const createdAtMs = typeof payload.data?.created_at === "number" ? payload.data.created_at : null;
      const signedUpAt = createdAtMs ? new Date(createdAtMs).toISOString() : null;
      // Best-effort PostHog alias from pre-sign-up marketing/web anonymous id to the new account.
      await fetch(`${host}/i/v0/e/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_key: analyticsToken,
          distinct_id: distinctId,
          event: "$identify",
          uuid: await uuidFromSeed(`ade-signup-identify-v1:${userId}:${anonId}`),
          ...(signedUpAt ? { timestamp: signedUpAt } : {}),
          properties: {
            $anon_distinct_id: anonId,
            client: "account",
            interactive: false,
            is_internal: hasInternalFlag(payload.data),
            $geoip_disable: true,
          },
        }),
      }).catch(() => undefined);
    }
  }
  return json(200, { captured: true });
}
