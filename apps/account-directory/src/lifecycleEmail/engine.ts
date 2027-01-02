/**
 * The lifecycle email engine: what every campaign in `campaigns.ts` shares.
 *
 * For each account a campaign names (the cron's eligibility query, or the
 * owner's list), at send time and in this order:
 *
 * 1. Suppression: a deleted account (`account_erasures`, or Clerk's 404) gets
 *    nothing and no row; an account that stopped all tips (`email_opt_outs`)
 *    or this category (`email_category_opt_outs`), an internal account (Clerk
 *    `ade_internal`, which DAEX's App Review demo account must carry: the
 *    server cannot see `review_context`) or one with no address is logged as
 *    skipped. A settled row for this occurrence means already done.
 * 2. The campaign's own re-check and copy (`prepare`).
 * 3. The holdout: a fixed ~10% of accounts per campaign (a hash of campaign and
 *    account) get no email and a `held_out` row, so PostHog can compare who
 *    came back (`ade_lifecycle_email_sent`, `variant` sent or held_out). A
 *    campaign with `holdout: false` (the one-time letters) has none.
 * 4. The claim, which is also the frequency cap: one statement inserts the
 *    row only while the account had no lifecycle or welcome email in 3 days
 *    and fewer than 2 in 7 days, so two campaigns or two ticks never both send.
 * 5. Resend, with the campaign's idempotency key, the category's unsubscribe
 *    link and the one-click `List-Unsubscribe` headers; then the row is `sent`.
 *
 * Every campaign is off until the owner turns it on (`lifecycle_email_switches`,
 * `POST /cloud/owner/lifecycle`); `LIFECYCLE_EMAILS=0` (a Worker var) stops
 * every send. Campaign emails can wait, so they give way to the emails that
 * can't: once the day's emails reach the soft cap, or Resend's quota is used
 * up, no more go out until midnight UTC (`cloud/resendBudget.ts`), from the
 * cron or the owner's route, and the wait costs no try. The cron (minute 7 of every ten) runs the enabled `cron`
 * campaigns; `owner_list` campaigns (the win-back), `owner_all` campaigns
 * (the launch letter, every Clerk account a page at a time) and `owner_cohort`
 * campaigns (their own SQL, a page at a time) run only from the owner's route,
 * as a dry run unless the request says `confirm: true`.
 *
 * Log lines name the campaign and the outcome, never the address, the name or
 * the account id.
 */

import { sendAnalyticsEvent } from "../cloud/analytics";
import { CLERK_USERS_URL, isExampleAddress, lookupClerkUser, postToResend, REQUEST_TIMEOUT_MS, type ResendAnswer, type ResendRefusal } from "../cloud/email";
import { lowPriorityHold, type LowPriorityHold } from "../cloud/resendBudget";
import { readEmailSuppression } from "../resendWebhook";
import { SITE_URL } from "../emailFrame";
import { logCloud, reportCloudFailure, warnCloud } from "../cloud/store";
import { accountDistinctId, uuidFromSeed } from "../sinkUtils";
import { constantTimeEqual, sha256Hex } from "../../../worker-common/src/crypto";
import { publicOrigin, retryableResendStatus, UNSUBSCRIBE_PATH, unsubscribeUrl, type WelcomeEmailEnv } from "../welcomeEmail";
import {
  campaignUrl,
  CLAIM_TIMEOUT_MS,
  LIFECYCLE_CAMPAIGN_IDS,
  LIFECYCLE_CAMPAIGNS,
  lifecycleCampaignOf,
  phLinkOf,
  retryAfterOf,
  type LifecycleCampaign,
  type LifecycleCandidate,
  type PreparedSend,
} from "./campaigns";
import { renderLifecycleEmail } from "./render";
import { EMAIL_CAP_LONG_MAX, EMAIL_CAP_LONG_MS, EMAIL_CAP_SHORT_MS } from "./categories";

export type LifecycleEmailEnv = WelcomeEmailEnv & {
  /** `0` stops every lifecycle send (the owner's switches stay as they are). */
  LIFECYCLE_EMAILS?: string;
  CLOUD_OWNER_TOKEN?: string;
  /** `1` pauses new cloud computers (`cloud/blocks.ts`). */
  CLOUD_CREATES_PAUSED?: string;
};

const createsPaused = (env: LifecycleEmailEnv): boolean => env.CLOUD_CREATES_PAUSED?.trim() === "1";

/** The share of each campaign's eligible accounts held out. */
export const HOLDOUT_SHARE = 0.1;
const CAP_SHORT_MS = EMAIL_CAP_SHORT_MS;
const CAP_LONG_MS = EMAIL_CAP_LONG_MS;
const CAP_LONG_MAX = EMAIL_CAP_LONG_MAX;
const RUN_MINUTE = 7;
const CRON_BATCH = 20;
const CRON_TICK_MAX = 40;
const OWNER_MAX_USERS = 50;
/** Spacing between outbound Resend requests: under Resend's default 2 requests a second. */
const RESEND_SEND_GAP_MS = 550;
/** Bounded backoff when Resend answers 429 on a single send retry. */
const RESEND_RATE_LIMIT_MAX_RETRY_MS = 2_000;
export const OWNER_LIFECYCLE_PATH = "/cloud/owner/lifecycle";

export type RecipientResult = {
  userId: string;
  result: "sent" | "held_out" | "would_send" | "would_hold_out" | "skipped" | "failed" | "retry_later";
  reason?: string;
};

/** No campaign email goes out until the next UTC day: nothing was written for this account, and the pass ends. */
type Held = { result: "held"; hold: LowPriorityHold };

type Sender = { resendKey: string; origin: string };

/** The sender, or why no lifecycle email can go out (the same keys as the welcome email, its own off switch). */
function readSender(env: LifecycleEmailEnv): { kind: "ready"; sender: Sender } | { kind: "blocked"; reason: string } {
  if (env.LIFECYCLE_EMAILS?.trim() === "0") return { kind: "blocked", reason: "turned_off" };
  const resendKey = env.RESEND_API_KEY?.trim();
  if (!resendKey) return { kind: "blocked", reason: "no_resend_key" };
  if (!env.CLERK_SECRET_KEY?.trim()) return { kind: "blocked", reason: "no_clerk_key" };
  // Without it the unsubscribe link would be keyed with the public development constant.
  if (!env.CLOUD_CHAT_MASTER_KEY?.trim()) return { kind: "blocked", reason: "no_signing_key" };
  const origin = publicOrigin(env);
  if (!origin) return { kind: "blocked", reason: "no_public_origin" };
  return { kind: "ready", sender: { resendKey, origin } };
}

/** Whether this account is in the campaign's holdout: fixed per campaign and account. */
export async function isHeldOut(campaignId: string, userId: string): Promise<boolean> {
  const hex = await sha256Hex(`ade-lifecycle-holdout-v1:${campaignId}:${userId}`);
  return parseInt(hex.slice(0, 8), 16) / 0x1_0000_0000 < HOLDOUT_SHARE;
}

async function readSwitches(db: D1Database): Promise<Set<string>> {
  const { results } = await db.prepare("select campaign_id from lifecycle_email_switches where enabled = 1").all<{ campaign_id: string }>();
  return new Set(results.map((row) => row.campaign_id));
}

/** SQL over the existing row in an upsert: a row a new try may take over (the cron's `openRowSql`, same rule; `retryForMs` is for the owner's campaigns only). Binds ?8 to ?10. */
// A cap wait is not a send attempt: only failed and dead sends count toward the 3 tries.
const OPEN_ROW_UPDATE = `((lifecycle_email_log.outcome in ('failed', 'sending') and lifecycle_email_log.attempts < 3) or lifecycle_email_log.outcome = 'skipped_cap')
  and lifecycle_email_log.claimed_at < case when lifecycle_email_log.outcome <> 'sending' then ?8 else ?9 end
  and (lifecycle_email_log.outcome = 'skipped_cap' or lifecycle_email_log.claimed_at > ?10)`;
/** A failed or dead try from before this is not tried again. */
const oldestRetry = (campaign: LifecycleCampaign, now: number): number => (campaign.retryForMs ? now - campaign.retryForMs : 0);

/** SQL: emails (lifecycle claims and sends, the welcome email sent or being sent) to account ?1 since ?N, other than this campaign occurrence (?2, ?3). */
const sentSince = (param: string) => `(
  (select count(*) from lifecycle_email_log c where c.user_id = ?1 and c.outcome in ('sending', 'sent') and c.claimed_at > ${param}
    and not (c.campaign_id = ?2 and c.occurrence = ?3))
  + (select count(*) from welcome_emails w where w.user_id = ?1
    and ((w.outcome = 'sent' and w.finished_at > ${param}) or (w.finished_at is null and w.claimed_at > ${param}))))`;
const CAP_OK = `${sentSince("?6")} = 0 and ${sentSince("?7")} < ${CAP_LONG_MAX}`;

type Binds = [string, string, string, string, number, number, number, number, number, number];
const binds = (campaign: LifecycleCampaign, candidate: LifecycleCandidate, outcome: string, now: number): Binds => [
  candidate.userId, campaign.id, candidate.occurrence, outcome, now, now - CAP_SHORT_MS, now - CAP_LONG_MS, now - retryAfterOf(campaign), now - CLAIM_TIMEOUT_MS,
  oldestRetry(campaign, now),
];

/**
 * The claim and the cap in one statement: the row is written (or a failed,
 * capped or dead try taken over) only while the cap allows. A held-out
 * account passes the same cap, so both groups are alike. Whether it wrote.
 */
async function claim(db: D1Database, campaign: LifecycleCampaign, candidate: LifecycleCandidate, outcome: "sending" | "held_out", now: number): Promise<boolean> {
  const result = await db.prepare(`
    insert into lifecycle_email_log (user_id, campaign_id, occurrence, outcome, claimed_at, attempts)
    select ?1, ?2, ?3, ?4, ?5, 1 where ${CAP_OK}
    on conflict(user_id, campaign_id, occurrence) do update set
      outcome = excluded.outcome, claimed_at = excluded.claimed_at, sent_at = null, attempts = lifecycle_email_log.attempts + 1
    where ${OPEN_ROW_UPDATE}
  `).bind(...binds(campaign, candidate, outcome, now)).run();
  return (result.meta?.changes ?? 0) === 1;
}

/**
 * A skip that settles the occurrence (or, for `skipped_cap`, holds it for the
 * campaign's retry wait). Never overwrites a settled row, and with a
 * `retryForMs` (?10) a cap never overwrites a try: its time says until when
 * the next may start.
 */
async function recordSkip(db: D1Database, campaign: LifecycleCampaign, candidate: LifecycleCandidate, reason: string, now: number): Promise<void> {
  await db.prepare(`
    insert into lifecycle_email_log (user_id, campaign_id, occurrence, outcome, claimed_at, attempts)
    select ?1, ?2, ?3, ?4, ?5, case when ?4 = 'skipped_cap' then 0 else 1 end where ?6 = ?6 and ?7 = ?7
    on conflict(user_id, campaign_id, occurrence) do update set
      outcome = excluded.outcome, claimed_at = excluded.claimed_at,
      attempts = lifecycle_email_log.attempts + case when excluded.outcome = 'skipped_cap' then 0 else 1 end
    where ${OPEN_ROW_UPDATE}
      and not (excluded.outcome = 'skipped_cap' and lifecycle_email_log.attempts > 0 and ?10 > 0)
  `).bind(...binds(campaign, candidate, `skipped_${reason}`, now)).run();
}

async function finishRow(db: D1Database, campaign: LifecycleCampaign, candidate: LifecycleCandidate, outcome: "sent" | "failed", now: number): Promise<void> {
  await db.prepare(`
    update lifecycle_email_log set outcome = ?, sent_at = ?
    where user_id = ? and campaign_id = ? and occurrence = ? and outcome = 'sending'
  `).bind(outcome, outcome === "sent" ? now : null, candidate.userId, campaign.id, candidate.occurrence).run();
}

type LogRow = { outcome: string; claimed_at: number; attempts: number };

const readRow = (db: D1Database, campaign: LifecycleCampaign, candidate: LifecycleCandidate): Promise<LogRow | null> => db.prepare(`
  select outcome, claimed_at, attempts from lifecycle_email_log where user_id = ? and campaign_id = ? and occurrence = ?
`).bind(candidate.userId, campaign.id, candidate.occurrence).first<LogRow>();

/** Undoes a claim whose email Resend's used-up quota refused: the row is as it was `before` (or gone), so no try is spent. */
async function undoClaim(db: D1Database, campaign: LifecycleCampaign, candidate: LifecycleCandidate, claimedAt: number, before: LogRow | null): Promise<void> {
  const claimed = "where user_id = ? and campaign_id = ? and occurrence = ? and outcome = 'sending' and claimed_at = ?";
  const row = [candidate.userId, campaign.id, candidate.occurrence, claimedAt];
  await (before
    ? db.prepare(`update lifecycle_email_log set outcome = ?, claimed_at = ?, attempts = ? ${claimed}`).bind(before.outcome, before.claimed_at, before.attempts, ...row)
    : db.prepare(`delete from lifecycle_email_log ${claimed}`).bind(...row)).run();
}

/** The row's outcome when it settles this occurrence (anything but a try that may run again); `gave_up`: tried, and never again. */
function settledOutcome(row: LogRow | null, campaign: LifecycleCampaign, now: number): string | null {
  if (!row) return null;
  const dead = row.outcome === "sending" && row.claimed_at < now - CLAIM_TIMEOUT_MS;
  if ((row.outcome === "failed" || dead) && (row.attempts >= 3 || row.claimed_at <= oldestRetry(campaign, now))) return "gave_up";
  const retryable = dead || ((row.outcome === "failed" || row.outcome === "skipped_cap") && row.claimed_at < now - retryAfterOf(campaign));
  return retryable ? null : row.outcome;
}

/** The dry run's read of the cap. */
async function capAllows(db: D1Database, campaign: LifecycleCampaign, candidate: LifecycleCandidate, now: number): Promise<boolean> {
  const row = await db.prepare(`select case when ${CAP_OK} then 1 else 0 end as ok where ?4 = ?4 and ?5 = ?5 and ?8 = ?8 and ?9 = ?9 and ?10 = ?10`)
    .bind(...binds(campaign, candidate, "sending", now)).first<{ ok: number }>();
  return row?.ok === 1;
}

/** `ade_lifecycle_email_sent` on the account's distinct id, for the sent and the held-out group. Best effort. */
async function captureOutcome(env: LifecycleEmailEnv, campaign: LifecycleCampaign, candidate: LifecycleCandidate, variant: "sent" | "held_out"): Promise<void> {
  try {
    await sendAnalyticsEvent(env, {
      event: "ade_lifecycle_email_sent",
      distinct_id: await accountDistinctId(candidate.userId),
      uuid: await uuidFromSeed(`ade-lifecycle-email-sent-v1:${campaign.id}:${candidate.userId}:${candidate.occurrence}:${variant}`),
      timestamp: new Date().toISOString(),
      properties: {
        campaign_id: campaign.id,
        category: campaign.category,
        variant,
        client: "account",
        interactive: false,
        $geoip_disable: true,
      },
    });
  } catch {
    warnCloud("lifecycle_email.capture_failed", { campaign: campaign.id, variant });
  }
}

type SendPacer = { wait(): Promise<void>; noteSend(): void };

function createSendPacer(): SendPacer {
  let lastSendAt = 0;
  return {
    async wait(): Promise<void> {
      const wait = lastSendAt > 0 ? lastSendAt + RESEND_SEND_GAP_MS - Date.now() : 0;
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    },
    noteSend(): void {
      lastSendAt = Date.now();
    },
  };
}

/**
 * One account through every guard, then the email (or, in a dry run, what
 * would happen: no write, no email, no event). `sender` is null in a dry run
 * whose Worker can't send yet. `held`: the day has no room for campaign
 * emails, so the caller ends its pass here.
 */
export async function processRecipient(
  env: LifecycleEmailEnv,
  db: D1Database,
  campaign: LifecycleCampaign,
  candidate: LifecycleCandidate,
  options: { dryRun: boolean; sender: Sender | null; now: number; phLink?: string | null; pacer?: SendPacer },
): Promise<RecipientResult | Held> {
  const { dryRun, now } = options;
  const userId = candidate.userId;
  const skip = async (reason: string, write = true): Promise<RecipientResult> => {
    if (write && !dryRun) await recordSkip(db, campaign, candidate, reason, now);
    return { userId, result: "skipped", reason };
  };

  // Deleted in the last day (Clerk may still answer for a moment): no row is ever written back.
  const erased = await db.prepare("select 1 as found from account_erasures where user_id = ?").bind(userId).first<{ found: number }>();
  if (erased) return skip("deleted", false);
  const before = await readRow(db, campaign, candidate);
  const settled = settledOutcome(before, campaign, now);
  if (settled) return { userId, result: "skipped", reason: `already_${settled}` };
  const hold = dryRun ? null : await lowPriorityHold(db, now, env);
  if (hold) return { result: "held", hold };
  const optOut = await db.prepare(`
    select (select 1 from email_opt_outs where user_id = ?) as all_tips,
      (select 1 from email_category_opt_outs where user_id = ? and category = ?) as category
  `).bind(userId, userId, campaign.category).first<{ all_tips: number | null; category: number | null }>();
  if (optOut?.all_tips) return skip("opted_out");
  if (optOut?.category) return skip("category_opted_out");

  let lookup: Awaited<ReturnType<typeof lookupClerkUser>>;
  try {
    lookup = await lookupClerkUser(env, userId);
  } catch {
    return { userId, result: "retry_later", reason: "clerk_unreachable" };
  }
  // Only Clerk's 404 means the account is gone.
  if (lookup.kind === "missing") return skip("deleted", false);
  if (lookup.kind !== "found") return { userId, result: "retry_later", reason: `clerk_${lookup.kind}` };
  const { user } = lookup;
  if (user.internal) return skip("internal");
  // An example.com address is a test account's: Resend refuses it.
  if (!user.email || isExampleAddress(user.email)) return skip("no_address");
  // Permanently bounced or complained addresses stay suppressed for lifecycle mail.
  if (await readEmailSuppression(env, user.email)) return skip("suppressed");

  const phLink = options.phLink ?? null;
  const prepared = await campaign.prepare({
    db, userId, occurrence: candidate.occurrence, firstName: user.firstName?.trim() || null, githubLinked: user.githubAccount != null, now, phLink,
    createsPaused: createsPaused(env),
  });
  if (prepared.kind === "skip") return skip(prepared.reason);
  if (prepared.kind === "wait") return { userId, result: "retry_later", reason: prepared.reason };
  const heldOut = campaign.holdout !== false && await isHeldOut(campaign.id, userId);

  if (dryRun) {
    if (!(await capAllows(db, campaign, candidate, now))) return { userId, result: "skipped", reason: "frequency_cap" };
    return { userId, result: heldOut ? "would_hold_out" : "would_send" };
  }
  const sender = options.sender;
  if (!sender) return { userId, result: "retry_later", reason: "sender_not_ready" };
  // The route refuses first; this keeps "[PH_LINK]" out of every inbox whoever calls.
  if (campaign.needsPhLink && !phLinkOf(phLink)) return { userId, result: "retry_later", reason: "no_ph_link" };

  if (!(await claim(db, campaign, candidate, heldOut ? "held_out" : "sending", now))) {
    const raced = settledOutcome(await readRow(db, campaign, candidate), campaign, now);
    if (raced) return { userId, result: "skipped", reason: `already_${raced}` };
    await recordSkip(db, campaign, candidate, "cap", now);
    return { userId, result: "skipped", reason: "frequency_cap" };
  }
  if (heldOut) {
    logCloud("lifecycle_email.held_out", { campaign: campaign.id });
    await captureOutcome(env, campaign, candidate, "held_out");
    return { userId, result: "held_out" };
  }

  const unsubscribe = await unsubscribeUrl(env, sender.origin, userId, campaign.category);
  const email = renderLifecycleEmail({
    ...prepared.content,
    unsubscribeUrl: unsubscribe,
    homeUrl: campaignUrl(`${SITE_URL}/`, campaign.utmCampaign),
  });
  const failed = async (code: string, refusal?: ResendRefusal): Promise<RecipientResult> => {
    reportCloudFailure("lifecycle_email.failed", { campaign: campaign.id, code }, "lifecycle_email", refusal);
    await finishRow(db, campaign, candidate, "failed", Date.now());
    return { userId, result: "failed", reason: code };
  };
  const idempotencyKey = await campaign.idempotencyKey(userId, candidate.occurrence);
  const payload = {
    from: campaign.from,
    to: [user.email],
    subject: email.subject,
    text: email.text,
    html: email.html,
    headers: {
      "List-Unsubscribe": `<${unsubscribe}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
    tags: [{ name: "kind", value: campaign.id }, { name: "category", value: campaign.category }],
  };
  const sendOnce = () => postToResend(env, sender.resendKey, "lifecycle", payload, idempotencyKey);
  let answer: ResendAnswer;
  try {
    await options.pacer?.wait();
    answer = await sendOnce();
    options.pacer?.noteSend();
    // One short retry on a transient 429 rate-limit response under the same idempotency key.
    if (!answer.ok && answer.status === 429 && !answer.quotaSpent) {
      const delayMs = Math.min(answer.retryAfterMs ?? 1_000, RESEND_RATE_LIMIT_MAX_RETRY_MS);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      answer = await sendOnce();
      options.pacer?.noteSend();
    }
  } catch {
    options.pacer?.noteSend();
    return failed("resend_unreachable");
  }
  // 409: an earlier try under the same idempotency key reached Resend; that email is the one that went.
  if (!answer.ok && answer.status !== 409) {
    const { status, refusal } = answer;
    warnCloud("lifecycle_email.refused", { campaign: campaign.id, status, retryable: retryableResendStatus(status), ...refusal });
    if (answer.quotaSpent) {
      await undoClaim(db, campaign, candidate, now, before);
      return { result: "held", hold: { reason: "daily_quota_spent" } };
    }
    return failed(`resend_${status}`, refusal);
  }
  await finishRow(db, campaign, candidate, "sent", Date.now());
  logCloud("lifecycle_email.sent", { campaign: campaign.id });
  await captureOutcome(env, campaign, candidate, "sent");
  return { userId, result: "sent" };
}

/**
 * The cron's step: minute 7 of every ten. One read of the switches; nothing
 * more while no `cron` campaign is on or due this hour.
 */
export async function runLifecycleEmails(env: LifecycleEmailEnv, scheduledMs: number): Promise<void> {
  if (!env.DB) return;
  if (new Date(scheduledMs).getUTCMinutes() % 10 !== RUN_MINUTE) return;
  const enabled = await readSwitches(env.DB);
  const due = LIFECYCLE_CAMPAIGN_IDS.map((id) => LIFECYCLE_CAMPAIGNS[id])
    .filter((campaign) => campaign.trigger === "cron" && enabled.has(campaign.id) && campaign.candidates && campaign.runsAt?.(scheduledMs));
  if (!due.length) return;
  const settings = readSender(env);
  if (settings.kind === "blocked") {
    warnCloud("lifecycle_email.waiting", { reason: settings.reason, campaigns: due.length });
    return;
  }
  let budget = CRON_TICK_MAX;
  // Space outbound Resend sends under Resend's 2 req/sec default limit so
  // cron batches (e.g., Monday `weekly_digest`) don't fail with 429s.
  const pacer = createSendPacer();
  for (const campaign of due) {
    if (budget <= 0) break;
    const now = Date.now();
    const candidates = await campaign.candidates!(env.DB, now, Math.min(CRON_BATCH, budget));
    for (const candidate of candidates) {
      budget -= 1;
      const outcome = await processRecipient(env, env.DB, campaign, candidate, { dryRun: false, sender: settings.sender, now: Date.now(), pacer });
      if (outcome.result === "held") {
        warnCloud("lifecycle_email.waiting", { ...outcome.hold, campaign: campaign.id });
        return;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// The owner's route

export const isOwnerLifecycleRequest = (url: URL): boolean => url.pathname.replace(/\/+$/, "") === OWNER_LIFECYCLE_PATH;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const refuse = (code: string, message: string, status: number): Response => json({ ok: false, error: { code, message } }, status);

/** The bearer against `CLOUD_OWNER_TOKEN`, hashed first so the compare leaks no length (`cloud/safety.ts`'s rule). */
async function ownerTokenMatches(env: LifecycleEmailEnv, request: Request): Promise<boolean | null> {
  const expected = env.CLOUD_OWNER_TOKEN?.trim();
  if (!expected) return null;
  const header = request.headers.get("authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!given) return false;
  const [left, right] = await Promise.all([sha256Hex(given), sha256Hex(expected)]);
  return constantTimeEqual(left, right);
}

const USER_ID = /^user_[A-Za-z0-9]{1,64}$/;
/** Clerk accounts an `owner_all` request reads (one Clerk list call, then one lookup per account, as `owner_list`). */
const OWNER_ALL_PAGE = OWNER_MAX_USERS;

/**
 * One page of every Clerk account's id, oldest first, so an account that
 * signs up mid-run lands on a later page instead of shifting this one.
 * Null when Clerk can't be read.
 */
async function listClerkUserIds(env: LifecycleEmailEnv, offset: number, limit: number): Promise<string[] | null> {
  const secretKey = env.CLERK_SECRET_KEY?.trim();
  if (!secretKey) return null;
  try {
    const query = new URLSearchParams({ limit: String(limit), offset: String(offset), order_by: "+created_at" });
    const response = await fetch(`${CLERK_USERS_URL}?${query.toString()}`, {
      headers: { authorization: `Bearer ${secretKey}`, accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      warnCloud("lifecycle_email.clerk_list_failed", { status: response.status });
      return null;
    }
    const users = await response.json() as unknown;
    if (!Array.isArray(users)) {
      warnCloud("lifecycle_email.clerk_list_failed", { status: "not_a_list" });
      return null;
    }
    return users.flatMap((user) => {
      const id = (user as { id?: unknown } | null)?.id;
      return typeof id === "string" && USER_ID.test(id) ? [id] : [];
    });
  } catch {
    warnCloud("lifecycle_email.clerk_list_failed", { status: "unreachable" });
    return null;
  }
}

function holdWords(hold: LowPriorityHold, campaign: LifecycleCampaign): string {
  if (hold.reason === "monthly_quota_spent") return "Resend's monthly email quota is used up. Send again next month or enable overages in Resend billing.";
  if (hold.reason === "monthly_soft_cap") {
    return `This month's emails reached the soft cap of ${hold.cap} (${hold.used} sent), keeping headroom for owner alerts, security, billing, and credits emails.`;
  }
  const later = "Send again after midnight UTC: nobody gets it twice.";
  if (hold.reason === "daily_quota_spent") return `Resend's email quota is used up. ${later}`;
  return [
    `Today's emails reached the soft cap of ${hold.cap} (${hold.used} sent), so the rest stay for security, credits, billing and deletion emails. \`set resend_daily_soft_cap\` changes it.`,
    later,
    campaign.retryForMs ? `Don't wait with one that failed: it can be tried again for ${campaign.retryForMs / 3_600_000} hours only.` : "",
  ].filter(Boolean).join(" ");
}

async function ownerLog(db: D1Database, action: string, detail: unknown): Promise<void> {
  await db.prepare("insert into cloud_owner_log (at, action, user_id, detail) values (?, ?, null, ?)")
    .bind(Date.now(), action, JSON.stringify(detail)).run();
}

/**
 * `POST /cloud/owner/lifecycle`, owner token only (`scripts/cloud-owner.mjs`):
 * - `{ action: "status" }`: every campaign, on or off, and its rows by outcome.
 * - `{ action: "set", campaign, enabled }`: turns a campaign on or off.
 * - `{ action: "send", campaign, userIds, confirm? }`: an `owner_list`
 *   campaign for up to 50 accounts. A dry run unless `confirm` is `true`: it
 *   reads, writes nothing and answers what each account would get. A real
 *   send needs the campaign on.
 * - `{ action: "send", campaign, offset?, phLink?, confirm? }`: an
 *   `owner_all` campaign for the next 50 Clerk accounts from `offset`; the
 *   answer's `nextOffset` is the next page (null at the end). Same dry run
 *   rule; a real send of a `needsPhLink` campaign also needs `phLink`. The
 *   first page's answer carries a `preview` of the email. The answer lists
 *   account ids only, never an address.
 * - `{ action: "send", campaign, after?, confirm? }`: an `owner_cohort`
 *   campaign for the next 50 accounts of its cohort past the id `after`; the
 *   answer's `nextAfter` is the next page (null at the end). Otherwise as above.
 *
 * A real send with no room left in the day's emails is refused
 * (`emails_paused`). One that runs out of room on the way answers what it did
 * and why it stopped (`paused`), and names the same page as the next; a list's
 * accounts it didn't reach are `retry_later` with that reason.
 */
export async function handleOwnerLifecycleRequest(request: Request, env: LifecycleEmailEnv): Promise<Response> {
  if (request.method !== "POST") return refuse("not_found", "No such route.", 404);
  const allowed = await ownerTokenMatches(env, request);
  if (allowed == null) return refuse("unavailable", "The owner routes aren't set up.", 503);
  if (!allowed) {
    logCloud("lifecycle_email.owner_route_refused");
    return refuse("unauthorized", "That owner token isn't valid.", 401);
  }
  if (!env.DB) return refuse("unavailable", "The database isn't set up.", 503);
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return refuse("bad_request", "That request could not be read.", 400);
  const db = env.DB;

  if (body.action === "status") {
    const enabled = await readSwitches(db);
    const { results } = await db.prepare("select campaign_id, outcome, count(*) as rows from lifecycle_email_log group by campaign_id, outcome")
      .all<{ campaign_id: string; outcome: string; rows: number }>();
    const sender = readSender(env);
    return json({
      ok: true,
      sender: sender.kind === "ready" ? "ready" : sender.reason,
      campaigns: LIFECYCLE_CAMPAIGN_IDS.map((id) => ({
        id,
        category: LIFECYCLE_CAMPAIGNS[id].category,
        trigger: LIFECYCLE_CAMPAIGNS[id].trigger,
        enabled: enabled.has(id),
        rows: Object.fromEntries(results.filter((row) => row.campaign_id === id).map((row) => [row.outcome, row.rows])),
      })),
    });
  }

  const campaign = lifecycleCampaignOf(body.campaign);
  if (!campaign) return refuse("bad_request", `Name a campaign: ${LIFECYCLE_CAMPAIGN_IDS.join(", ")}.`, 400);

  if (body.action === "set") {
    if (typeof body.enabled !== "boolean") return refuse("bad_request", "enabled is true or false.", 400);
    await db.prepare(`
      insert into lifecycle_email_switches (campaign_id, enabled, updated_at) values (?, ?, ?)
      on conflict(campaign_id) do update set enabled = excluded.enabled, updated_at = excluded.updated_at
    `).bind(campaign.id, body.enabled ? 1 : 0, Date.now()).run();
    await ownerLog(db, "lifecycle_switch", { campaign: campaign.id, enabled: body.enabled });
    return json({ ok: true, campaign: campaign.id, enabled: body.enabled });
  }

  if (body.action !== "send") return refuse("bad_request", "action is status, set or send.", 400);
  if (campaign.trigger === "cron") return refuse("bad_request", "That campaign runs from the cron, not from a list.", 400);
  const dryRun = body.confirm !== true;
  const phLink = body.phLink === undefined ? null : phLinkOf(body.phLink);
  if (body.phLink !== undefined && !phLink) return refuse("bad_request", "phLink is the Product Hunt https link (https://www.producthunt.com/...), not the [PH_LINK] placeholder.", 400);
  if (!dryRun && campaign.needsPhLink && !phLink) return refuse("needs_ph_link", `${campaign.id} needs phLink, the Product Hunt link, to send.`, 400);
  const offset = body.offset === undefined ? 0 : typeof body.offset === "number" ? body.offset : Number.NaN;
  if (campaign.trigger === "owner_all" && !(Number.isInteger(offset) && offset >= 0)) return refuse("bad_request", "offset is a whole number, 0 or more.", 400);
  const after = body.after === undefined ? "" : body.after;
  if (campaign.trigger === "owner_cohort" && !(typeof after === "string" && (after === "" || USER_ID.test(after)))) return refuse("bad_request", "after is a Clerk user id (user_...).", 400);
  const enabled = (await readSwitches(db)).has(campaign.id);
  const settings = readSender(env);
  if (!dryRun) {
    if (!enabled) return refuse("campaign_off", `${campaign.id} is off. Turn it on first (lifecycle-set ${campaign.id} on).`, 409);
    if (settings.kind === "blocked") return refuse("unavailable", `No email can go out yet: ${settings.reason}.`, 503);
    const hold = await lowPriorityHold(db, Date.now(), env);
    if (hold) return refuse("emails_paused", holdWords(hold, campaign), 503);
  }
  let ids: string[];
  /** Where the next page starts, for a campaign that pages. */
  let next: { nextOffset: number | null } | { nextAfter: string | null } | null = null;
  if (campaign.trigger === "owner_cohort") {
    ids = await campaign.cohort!(db, after as string, OWNER_MAX_USERS);
    next = { nextAfter: ids.length === OWNER_MAX_USERS ? ids.at(-1)! : null };
  } else if (campaign.trigger === "owner_all") {
    const page = await listClerkUserIds(env, offset, OWNER_ALL_PAGE);
    if (!page) return refuse("unavailable", "Clerk's account list couldn't be read. Try again.", 503);
    ids = [...new Set(page)];
    next = { nextOffset: page.length === OWNER_ALL_PAGE ? offset + OWNER_ALL_PAGE : null };
  } else {
    const listed = Array.isArray(body.userIds) ? [...new Set(body.userIds)] : [];
    if (!listed.length || listed.length > OWNER_MAX_USERS) return refuse("bad_request", `userIds is a list of 1 to ${OWNER_MAX_USERS} Clerk user ids.`, 400);
    if (!listed.every((id): id is string => typeof id === "string" && USER_ID.test(id))) return refuse("bad_request", "Every userId is a Clerk user id (user_...).", 400);
    ids = listed;
  }
  const sender = settings.kind === "ready" ? settings.sender : null;
  const recipients: RecipientResult[] = [];
  let paused: string | null = null;
  const pacer = dryRun ? undefined : createSendPacer();
  for (const [index, userId] of ids.entries()) {
    const outcome = await processRecipient(env, db, campaign, { userId, occurrence: "" }, { dryRun, sender, now: Date.now(), phLink, pacer });
    if (outcome.result === "held") {
      const { reason } = outcome.hold;
      paused = reason;
      if (next) next = campaign.trigger === "owner_all" ? { nextOffset: offset } : { nextAfter: after as string };
      // A list has no next page to ask for: the accounts it didn't reach are named instead.
      else recipients.push(...ids.slice(index).map((left): RecipientResult => ({ userId: left, result: "retry_later", reason })));
      break;
    }
    recipients.push(outcome);
  }
  const summary: Record<string, number> = {};
  for (const recipient of recipients) {
    const key = recipient.reason ? `${recipient.result}:${recipient.reason}` : recipient.result;
    summary[key] = (summary[key] ?? 0) + 1;
  }
  if (!dryRun) await ownerLog(db, "lifecycle_send", { campaign: campaign.id, summary, ...(paused ? { paused } : {}), ...(campaign.trigger === "owner_all" ? { offset } : {}), ...(campaign.trigger === "owner_cohort" ? { after } : {}) });
  const answer = { ok: true, campaign: campaign.id, dryRun, enabled, sender: settings.kind === "ready" ? "ready" : settings.reason, summary, recipients, ...(paused ? { paused } : {}) };
  if (!next) return json(answer);
  return json({
    ...answer,
    from: campaign.from,
    holdout: campaign.holdout !== false,
    listed: recipients.length,
    ...next,
    ...(offset === 0 && after === "" ? { preview: await previewOf(env, campaign, phLink) } : {}),
  });
}

/**
 * The email as an account would get it, with the unsubscribe link's shape in
 * place of one account's signed link. Nothing is sent or written.
 */
async function previewOf(env: LifecycleEmailEnv, campaign: LifecycleCampaign, phLink: string | null): Promise<{ subject: string; text: string; html: string } | null> {
  if (!env.DB) return null;
  const prepared: PreparedSend = campaign.preview ? { kind: "send", content: campaign.preview() } : await campaign.prepare({ db: env.DB, userId: "user_preview", occurrence: "", firstName: null, githubLinked: false, now: Date.now(), createsPaused: createsPaused(env), phLink });
  if (prepared.kind !== "send") return null;
  const origin = publicOrigin(env) ?? "https://<public origin>";
  const email = renderLifecycleEmail({
    ...prepared.content,
    unsubscribeUrl: `${origin}${UNSUBSCRIBE_PATH}?u=<account id>&t=<signature>&c=${campaign.category}`,
    homeUrl: campaignUrl(`${SITE_URL}/`, campaign.utmCampaign),
  });
  return { subject: email.subject, text: email.text, html: email.html };
}
