/**
 * The lifecycle email campaigns. Adding one is adding an entry here: its id,
 * category (what "Stop these" stops), how it starts (the owner's list, every
 * Clerk account or the campaign's own cohort from the owner's route, or the
 * minute cron with its own eligibility SQL), what it re-checks at send time
 * and its copy. The engine (`engine.ts`) does everything they share: the
 * on/off switch (every campaign starts off), suppression (deleted, internal,
 * opted out, the category opted out), the frequency cap, the holdout, the send
 * log, Resend and the PostHog event.
 *
 * Eligibility reads the account server's own tables, never PostHog: sign-ups
 * (`welcome_emails.signed_up_at`, one row per account since 2026-11-22),
 * computers (`machines`, whose `last_seen_at` moves with every 30 s heartbeat
 * while DAEX runs, so it says "DAEX was running", not "the person used it"),
 * DAEX Cloud computers and their metered days, saved chat copies of DAEX
 * Cloud chats (`cloud_chat_copies`), the lane index (`account_lane_index`),
 * projects (`account_projects`) and all the work it knows of (`accountWorkSql`,
 * with each computer's "an agent ran here", `machines.chat_started`).
 * The exceptions: `winback`'s recipient list, imported once from PostHog by
 * the owner (`scripts/cloud-owner.mjs winback`), and `launch_live`, which
 * pages through every Clerk account (`scripts/cloud-owner.mjs launch-live`).
 * `no_github_unlocked` pages through its own cohort
 * (`scripts/cloud-owner.mjs no-github-unlocked`).
 *
 * Not campaigns, on purpose:
 * - `idle_cloud_computer_cleanup_notice`: `cloud/idleCleanup.ts` already emails
 *   the warning, follow-up, held and deleted notices (`idle_*`). No duplicate.
 * - Per-event emails (an agent finished while away, a first chat failed): in-app
 *   and push notices cover them; the owner decided against email for them.
 */

import { SITE_URL, type EmailRow } from "../emailFrame";
import { uuidFromSeed } from "../sinkUtils";
import type { LifecycleCategory } from "./categories";
import type { LifecycleEmailContent, LifecycleLetterContent } from "./render";

export const LIFECYCLE_CAMPAIGN_IDS = [
  "winback",
  // Before the other day-1 nudges: a tick runs them in this order, and the first one sent holds the rest back.
  "no_github_day1",
  "no_computer_day1",
  "no_chat_day1",
  "no_computer_day3",
  "weekly_digest",
  "first_success_next_step",
  "winback_whats_new",
  "launch_live",
  "no_github_unlocked",
] as const;
export type LifecycleCampaignId = (typeof LIFECYCLE_CAMPAIGN_IDS)[number];

const DAY_MS = 24 * 60 * 60_000;
const SUPPORT_FROM = "DAEX Support <support@daex.dev>";
const WEB_APP = "https://app.ade-app.dev/";

/** Links carry `utm_source=email&utm_medium=lifecycle&utm_campaign=<campaign>`. */
export function campaignUrl(base: string, utmCampaign: string): string {
  return `${base}${base.includes("?") ? "&" : "?"}utm_source=email&utm_medium=lifecycle&utm_campaign=${utmCampaign}`;
}

/** One account a cron campaign found eligible, and which occurrence it is. */
export type LifecycleCandidate = { userId: string; occurrence: string };

/** What a campaign's send-time step sees. */
export type LifecycleSendContext = {
  db: D1Database;
  userId: string;
  occurrence: string;
  /** Clerk's first name, cut to one word, or null. */
  firstName: string | null;
  /** Clerk has a verified GitHub sign-in on the account now (the stored hold may be older than that). */
  githubLinked: boolean;
  now: number;
  /** The owner's kill switch: nobody can make a cloud computer now. */
  createsPaused: boolean;
  /** `launch_live`: the owner's Product Hunt link for this run (`phLinkOf`), or null (a dry run without one). */
  phLink: string | null;
};

/** The campaign's own copy (the engine adds the footer's link and the logo's link). */
export type CampaignContent = Omit<LifecycleEmailContent, "unsubscribeUrl" | "homeUrl"> | Omit<LifecycleLetterContent, "unsubscribeUrl" | "homeUrl">;

/** `skip` settles the account's occurrence; `wait` writes nothing, so a later run finds the account again. */
export type PreparedSend = { kind: "send"; content: CampaignContent } | { kind: "skip"; reason: string } | { kind: "wait"; reason: string };

export type LifecycleCampaign = {
  id: LifecycleCampaignId;
  category: LifecycleCategory;
  /**
   * `owner_list`: only `POST /cloud/owner/lifecycle` with a list of accounts.
   * `owner_all`: only that route, over every Clerk account, a page a request
   * (the recipients are worked out at send time, never stored).
   * `owner_cohort`: only that route, over the campaign's own `cohort`, a page a request.
   * `cron`: the minute cron finds them.
   */
  trigger: "owner_list" | "owner_all" | "owner_cohort" | "cron";
  /** `false`: no holdout, every eligible account gets the email (a one-time announcement). Default: the ~10% holdout. */
  holdout?: false;
  /** A real send refuses to start without the owner's Product Hunt link (`phLinkOf`). */
  needsPhLink?: true;
  utmCampaign: string;
  from: string;
  /** Resend's idempotency key for one account's occurrence. */
  idempotencyKey: (userId: string, occurrence: string) => Promise<string>;
  /** Cron campaigns: whether the tick at `scheduledMs` (UTC) runs this campaign. */
  runsAt?: (scheduledMs: number) => boolean;
  /** How long a failed or capped try waits before the next (default `RETRY_AFTER_MS`); shorter for a campaign whose window is shorter than a day. */
  retryAfterMs?: number;
  /** How long after a failed or dead try the next may still start (default: no limit). */
  retryForMs?: number;
  /** Cron campaigns: up to `limit` accounts due now that have no settled row for that occurrence (`openRowSql`). */
  candidates?: (db: D1Database, now: number, limit: number) => Promise<LifecycleCandidate[]>;
  /** `owner_cohort` campaigns: up to `limit` account ids past `after` ("" for the first page), in id order. */
  cohort?: (db: D1Database, after: string, limit: number) => Promise<string[]>;
  /** The copy with no account, for the owner's dry run, when `prepare` needs a real one. */
  preview?: () => CampaignContent;
  /** At send time, after suppression: re-checks what the account server knows and builds the copy, or skips. */
  prepare: (context: LifecycleSendContext) => Promise<PreparedSend>;
};

/**
 * SQL: `alias.user_id` has no row of this campaign's occurrence that settles
 * it. A failed try or a cap skip a day old (the campaign's `retryAfterMs`)
 * may run again, as may a claim 10 minutes old, a send that died: 3 tries at
 * most, since a dead one may have reached the inbox. Binds: campaign id, then
 * `openRowBinds(now, retryAfterMs)`. The engine's claim takes over exactly
 * these rows.
 */
export function openRowSql(alias: string, occurrenceSql: string): string {
  return `not exists (select 1 from lifecycle_email_log l where l.user_id = ${alias}.user_id and l.campaign_id = ? and l.occurrence = ${occurrenceSql}
    and not (((l.outcome in ('failed', 'sending') and l.attempts < 3) or l.outcome = 'skipped_cap')
      and l.claimed_at < case when l.outcome <> 'sending' then ? else ? end))`;
}
export const RETRY_AFTER_MS = DAY_MS;
export const CLAIM_TIMEOUT_MS = 10 * 60_000;
/**
 * The owner can run a campaign again days later. A try whose answer was lost
 * may have reached the inbox, and Resend drops a repeat of it for 24 hours
 * only: 3 tries, each at most 12 hours after the last, stay within them.
 */
const OWNER_RETRY_FOR_MS = 12 * 60 * 60_000;
export const retryAfterOf = (campaign: Pick<LifecycleCampaign, "retryAfterMs">): number => campaign.retryAfterMs ?? RETRY_AFTER_MS;
export const openRowBinds = (now: number, retryAfterMs = RETRY_AFTER_MS): [number, number] => [now - retryAfterMs, now - CLAIM_TIMEOUT_MS];

const idempotencyFor = (prefix: string, campaign: LifecycleCampaignId) => async (userId: string, occurrence: string) =>
  `${prefix}/${await uuidFromSeed(`ade-lifecycle-email-v1:${campaign}:${userId}:${occurrence}`)}`;

const utcHour = (ms: number): number => new Date(ms).getUTCHours();
const dayLabel = (ms: number): string => new Date(ms).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" }).replace(" ", "\u00A0");

/**
 * The Free plan's cloud computer, said truthfully (Pricing v3, `plans.ts`,
 * `freePlanGithub.ts`): it runs on the plan's monthly credits, or on ads where
 * DAEX shows them. These letters can also go out while admission is closed.
 */
const FREE_PLAN_NOTE = "On the Free plan it runs on your monthly credits, or with ads in the countries where DAEX shows them.";

// ---------------------------------------------------------------------------
// winback: one email, to the owner's list of accounts that went quiet.

/** Real use on DAEX Cloud since the list was made: a chat with activity or a new cloud computer in the last 16 days. */
async function usedDaexCloudRecently(db: D1Database, userId: string, now: number): Promise<boolean> {
  const since = now - 16 * DAY_MS;
  const row = await db.prepare(`
    select 1 as found from cloud_chat_copies where user_id = ? and last_activity_at >= ?
    union all select 1 from cloud_computers where user_id = ? and created_at >= ?
    limit 1
  `).bind(userId, since, userId, since).first<{ found: number }>();
  return Boolean(row);
}

const WINBACK_UTM = "winback_2026_12";

/**
 * What a Free account gets on DAEX Cloud, said truthfully (Pricing v3,
 * `plans.ts`): a Small Linux computer costs no credits while it shows
 * sponsored cards (`GRAVITY_COUNTRIES`: US, Canada, UK, Australia); the
 * DAEX Cloud iPhone (`CLOUD_PHONE_ACCESS` all) and the cloud Mac
 * (`mac_computers` all) run by the minute on the monthly credits. Free keeps
 * at most 2 cloud computers (`computerLimit`). Recheck this copy when any of
 * those change.
 */
const WINBACK_OFFER: EmailRow[] = [
  { title: "Linux computers", detail: "Unlimited, with sponsored cards" },
  { title: "iPhone Simulator", detail: "Free minutes every month" },
  { title: "Macs with Xcode", detail: "By the minute, on free credits" },
];
const WINBACK_OFFER_NOTE = "The Free plan includes up to 2 cloud computers. Sponsored cards run in the US, Canada, the UK and Australia. Elsewhere Linux uses monthly credits.";

const winback: LifecycleCampaign = {
  id: "winback",
  category: "winback",
  trigger: "owner_list",
  utmCampaign: WINBACK_UTM,
  from: SUPPORT_FROM,
  // One per account, ever: `winback-2026-12/<uuid from the user id>`.
  idempotencyKey: async (userId) => `winback-2026-12/${await uuidFromSeed(`ade-winback-email-v1:${userId}`)}`,
  async prepare({ db, userId, firstName, now }) {
    if (await usedDaexCloudRecently(db, userId, now)) return { kind: "skip", reason: "active_recently" };
    return {
      kind: "send",
      content: {
        subject: "Your free cloud computer is ready",
        heading: [firstName ? `${firstName}, your free` : "Your free", "cloud computer is ready"],
        line: "Close your laptop. Your agent keeps working.",
        art: "linux",
        primary: { label: "Start an agent", url: campaignUrl(WEB_APP, WINBACK_UTM) },
        rows: WINBACK_OFFER,
        note: WINBACK_OFFER_NOTE,
        footer: "You have a DAEX account and haven’t used DAEX in a few weeks. This is a one-time email.",
      },
    };
  },
};

// ---------------------------------------------------------------------------
// The day-1 stall-point nudges: 18 to 36 hours after sign-up, for the three
// places a new account stops. A person who sends a first prompt in the first
// day mostly comes back; one who doesn't mostly never does, so day 3 is late.
//
// - `no_github_day1`: DAEX Cloud holds its free credits because no GitHub
//   account is connected (`free_github_hold` 'no_github'). Nobody who pays,
//   connected GitHub since, or already did any work gets it.
// - `no_computer_day1`: nothing set up: no computer of its own (`machines`,
//   `forgotten_machines`, removed ones in `revoked_machines`), no DAEX Cloud
//   computer (any row, deleted too) and
//   no project (`account_projects`, removed too).
// - `no_chat_day1`: set up (a computer, a DAEX Cloud computer or a project)
//   but no work anywhere (`accountWorkSql`). Chats on a person's own computer
//   never reach the server, so each computer says on its heartbeat whether an
//   agent has run on it (`machines.chat_started`, the brain's
//   `chatStartedMarker.ts`). A computer that says nothing (a build from before
//   it could, or a removed one) keeps the account out: the server cannot tell
//   an active person there from an idle one, and an active person must never
//   get this email.
//
// One account can match two of these at once. It never gets two: one that went,
// or may have gone, rules the others out (`otherDay1Sql`). `no_github_day1`
// runs first; an account held out of it can still get another one.
//
// With the welcome email: it is due a day after sign-up. These start at 18
// hours, so when one goes first, its claim holds the welcome email back (the
// shared cap: one tip email in 3 days); a held-out account (no email, a
// `held_out` row the cap doesn't count) still gets the welcome email, so the
// holdout compares this nudge with the welcome email. An account the welcome
// email already reached is never a candidate. `no_computer_day3` waits out
// the same cap (day 4 or later) and its 7-day edge.

const HOUR_MS = 60 * 60_000;
const DAY1_FROM_MS = 18 * HOUR_MS;
const DAY1_UNTIL_MS = 36 * HOUR_MS;
/** A failed or capped try runs again inside the 18-hour window (a day later it has closed). */
const DAY1_RETRY_AFTER_MS = 2 * HOUR_MS;

/** SQL: the account `alias.user_id` has a computer of its own, a DAEX Cloud computer, or a project. */
const anySetupSql = (alias: string): string => `(
  exists (select 1 from machines m where m.user_id = ${alias}.user_id)
  or exists (select 1 from forgotten_machines f where f.user_id = ${alias}.user_id)
  or exists (select 1 from revoked_machines r where r.user_id = ${alias}.user_id)
  or exists (select 1 from cloud_computers c where c.user_id = ${alias}.user_id)
  or exists (select 1 from account_projects p where p.user_id = ${alias}.user_id))`;

/**
 * SQL: the account `alias.user_id` has a computer of its own whose activity
 * the server cannot read: a machine that is no DAEX Cloud computer of the
 * account's (a DAEX Cloud computer's brain signs in as a machine with the
 * computer's key) and has never said whether an agent ran on it (an older
 * build), or one forgotten or removed from the account ("Remove" deletes the
 * row and leaves a revocation): its row, and its answer, are gone.
 */
const unknownComputerSql = (alias: string): string => `(
  exists (select 1 from machines m where m.user_id = ${alias}.user_id and m.chat_started is null
    and not exists (select 1 from cloud_computers c where c.user_id = m.user_id and lower(c.machine_key) = lower(m.machine_key)))
  or exists (select 1 from forgotten_machines f where f.user_id = ${alias}.user_id)
  or exists (select 1 from revoked_machines r where r.user_id = ${alias}.user_id
    and not exists (select 1 from cloud_computers c where c.user_id = r.user_id and lower(c.machine_key) = lower(r.machine_key))))`;

/**
 * SQL: any work the server sees for the account `alias.user_id`: a DAEX Cloud
 * chat (a saved copy, or a message queued for one), a CLI or shell session
 * there, a chat launch, a DAEX Free Models chat, a pay-per-use turn from any
 * computer, a lane beyond a project's primary one, an automation, or any of
 * the account's own day counts since sign-up (`cloud_sponsored_days`, never
 * pruned: ad and card requests, DAEX Free Models calls, and every refused
 * call, `freeModelsRefusalKind`, which the person tried even when nothing
 * else was written). Errs toward "active": any one of them and the account
 * gets no "send a first prompt" email.
 */
const serverWorkSql = (alias: string): string => `(
  exists (select 1 from cloud_chat_copies w1 where w1.user_id = ${alias}.user_id)
  or exists (select 1 from cloud_chat_messages w2 where w2.user_id = ${alias}.user_id)
  or exists (select 1 from cloud_session_copies w3 where w3.user_id = ${alias}.user_id)
  or exists (select 1 from cloud_launches w4 where w4.user_id = ${alias}.user_id and w4.kind = 'chat')
  or exists (select 1 from cloud_free_model_chats w5 where w5.user_id = ${alias}.user_id)
  or exists (select 1 from cloud_sponsored_days w6 where w6.user_id = ${alias}.user_id and w6.day in (${signupDaysSql(alias)}))
  or exists (select 1 from account_spend_turns w7 where w7.user_id = ${alias}.user_id)
  or exists (select 1 from account_lane_index w8 where w8.user_id = ${alias}.user_id and w8.is_primary = 0)
  or exists (select 1 from cloud_automations w9 where w9.user_id = ${alias}.user_id))`;

/**
 * SQL: any work at all for the account `alias.user_id`: the work the server
 * sees (`serverWorkSql`), or a computer of the account's (its own or a DAEX
 * Cloud one) saying an agent has run on it. Also the welcome email's
 * "already active" check (`welcomeEmail.ts`).
 */
export const accountWorkSql = (alias: string): string => `(
  ${serverWorkSql(alias)}
  or exists (select 1 from machines wm where wm.user_id = ${alias}.user_id and wm.chat_started = 1))`;

/**
 * SQL: the UTC days (`YYYY-MM-DD`, as `cloud_sponsored_days.day`) from the
 * sign-up of `alias` to 2 days later, which hold the 36-hour window: exact
 * lookups on that table's `(day, user_id, kind)` key, never a scan.
 */
const signupDaysSql = (alias: string): string => [0, 1, 2]
  .map((offset) => `date(${alias}.signed_up_at / 1000, 'unixepoch', '+${offset} days')`).join(", ");

/** SQL: the welcome email reached the account `alias.user_id`. */
const welcomedSql = (alias: string): string =>
  `exists (select 1 from welcome_emails we where we.user_id = ${alias}.user_id and we.outcome = 'sent')`;

const DAY1_CAMPAIGN_IDS = ["no_github_day1", "no_computer_day1", "no_chat_day1"] as const satisfies readonly LifecycleCampaignId[];
type Day1CampaignId = (typeof DAY1_CAMPAIGN_IDS)[number];

/**
 * SQL: another day-1 nudge went, or may have gone, to the account
 * `alias.user_id`. A `failed` one counts: Resend can take an email and its
 * answer still time out, and the shared cap counts only `sending` and `sent`.
 */
const otherDay1Sql = (alias: string, campaignId: Day1CampaignId): string => `exists (
  select 1 from lifecycle_email_log l where l.user_id = ${alias}.user_id and l.outcome in ('sending', 'sent', 'failed')
    and l.campaign_id in (${DAY1_CAMPAIGN_IDS.filter((id) => id !== campaignId).map((id) => `'${id}'`).join(", ")}))`;

/** What the day-1 nudges re-check at send time, in one read. */
type Day1State = { signed_up_at: number; has_setup: number; unknown_computer: number; has_own_computer: number; has_work: number; welcomed: number; missing_github: number; other_day1: number };

/** SQL: the account `alias.user_id` signed in on a computer of its own (not a DAEX Cloud computer's brain). */
const ownComputerSql = (alias: string): string => `exists (select 1 from machines m where m.user_id = ${alias}.user_id
    and not exists (select 1 from cloud_computers c where c.user_id = m.user_id and lower(c.machine_key) = lower(m.machine_key)))`;

async function day1State(db: D1Database, campaignId: Day1CampaignId, userId: string): Promise<Day1State | null> {
  return db.prepare(`
    select w.signed_up_at, ${anySetupSql("w")} as has_setup, ${unknownComputerSql("w")} as unknown_computer,
      ${ownComputerSql("w")} as has_own_computer, ${accountWorkSql("w")} as has_work, ${welcomedSql("w")} as welcomed,
      ${missingGithubSql("w")} as missing_github, ${otherDay1Sql("w", campaignId)} as other_day1
    from welcome_emails w where w.user_id = ?
  `).bind(userId).first<Day1State>();
}

/** The cron's read for a day-1 nudge: accounts 18 to 36 hours old that neither the welcome email nor another day-1 nudge reached, plus `where`. */
async function day1Candidates(db: D1Database, campaignId: Day1CampaignId, where: string, now: number, limit: number): Promise<LifecycleCandidate[]> {
  const { results } = await db.prepare(`
    select w.user_id from welcome_emails w
    where w.signed_up_at <= ? and w.signed_up_at > ?
      and not ${welcomedSql("w")}
      and not ${otherDay1Sql("w", campaignId)}
      and ${where}
      and ${openRowSql("w", "''")}
    order by w.signed_up_at limit ?
  `).bind(now - DAY1_FROM_MS, now - DAY1_UNTIL_MS, campaignId, ...openRowBinds(now, DAY1_RETRY_AFTER_MS), limit).all<{ user_id: string }>();
  return results.map((row) => ({ userId: row.user_id, occurrence: "" }));
}

const greeting = (firstName: string | null, unnamed = "Hi,"): string => (firstName ? `Hi ${firstName},` : unnamed);
const FOUNDER_SIGNATURE = ["Arul", "Founder, DAEX"];

const NO_GITHUB_DAY1_UTM = "no_github_day1";
/** Opens Settings, DAEX Cloud in the web app (kept through a sign-in), where Connect GitHub is one click. */
const CONNECT_GITHUB_URL = campaignUrl(`${WEB_APP}?cloudPlan=free`, NO_GITHUB_DAY1_UTM);

/**
 * SQL: DAEX Cloud holds the free credits of the account `alias.user_id` only
 * because no GitHub account is connected. Not a paid plan, a deleted or
 * blocked account, a free plan refused for its computer (GitHub doesn't lift
 * that), or a GitHub connection newer than the stored hold.
 */
const missingGithubSql = (alias: string): string => `(
  exists (select 1 from cloud_accounts a where a.user_id = ${alias}.user_id and a.free_github_hold = 'no_github'
    and a.plan <> 'paid' and coalesce(a.comp_plan, '') not in ('plus', 'pro', 'max') and a.free_refused_at is null and a.deleted_at is null)
  and not exists (select 1 from cloud_blocks b where b.user_id = ${alias}.user_id)
  and not exists (select 1 from github_app_grants g where g.user_id = ${alias}.user_id and g.state = 'active')
  and not exists (select 1 from cloud_free_github_claims gc where gc.user_id = ${alias}.user_id))`;

/** The owner's switch lets a Free account start without GitHub. The unverified-spend backstop can close it again. */
const githubGateOpen = async (db: D1Database): Promise<boolean> =>
  Boolean(await db.prepare("select 1 from cloud_settings where key = 'free_github_gate' and value = 'open'").first());

/** The day-1 letter for an account whose free DAEX Cloud credits wait for a GitHub account. */
export function noGithubDay1Letter(firstName: string | null, signedUpAtMs: number): Omit<LifecycleLetterContent, "unsubscribeUrl" | "homeUrl"> {
  return {
    kind: "letter",
    subject: "Connect GitHub to unlock your free DAEX Cloud credits",
    preheader: "One step left before your free cloud computer.",
    paragraphs: [
      greeting(firstName),
      "Your account comes with free DAEX Cloud credits every month. They start once you connect a GitHub account that is at least 30 days old.",
    ],
    action: { label: "Connect GitHub", url: CONNECT_GITHUB_URL },
    closing: ["Stuck? Just reply to this email."],
    signature: FOUNDER_SIGNATURE,
    footer: `You signed up for DAEX on ${dayLabel(signedUpAtMs)}. This is a one-time email.`,
  };
}

const noGithubDay1: LifecycleCampaign = {
  id: "no_github_day1",
  category: "onboarding",
  trigger: "cron",
  utmCampaign: NO_GITHUB_DAY1_UTM,
  from: SUPPORT_FROM,
  idempotencyKey: idempotencyFor("lifecycle-no-github-day1", "no_github_day1"),
  runsAt: () => true,
  retryAfterMs: DAY1_RETRY_AFTER_MS,
  candidates: (db, now, limit) =>
    day1Candidates(db, "no_github_day1", `${missingGithubSql("w")} and not ${unknownComputerSql("w")} and not ${accountWorkSql("w")}`, now, limit),
  async prepare({ db, userId, firstName, githubLinked }) {
    if (await githubGateOpen(db)) return { kind: "skip", reason: "github_settled" };
    const state = await day1State(db, "no_github_day1", userId);
    if (!state) return { kind: "skip", reason: "no_signup_row" };
    if (state.welcomed) return { kind: "skip", reason: "welcomed" };
    if (state.other_day1) return { kind: "skip", reason: "other_day1" };
    if (githubLinked || !state.missing_github) return { kind: "skip", reason: "github_settled" };
    if (state.unknown_computer) return { kind: "skip", reason: "computer_unknown" };
    if (state.has_work) return { kind: "skip", reason: "has_work" };
    return { kind: "send", content: noGithubDay1Letter(firstName, state.signed_up_at) };
  },
};

const NO_COMPUTER_DAY1_UTM = "no_computer_day1";

/** The day-1 letter for an account that set nothing up. */
export function noComputerDay1Letter(firstName: string | null, signedUpAtMs: number): Omit<LifecycleLetterContent, "unsubscribeUrl" | "homeUrl"> {
  return {
    kind: "letter",
    subject: "Try DAEX without installing anything",
    preheader: "A free cloud computer in your browser.",
    paragraphs: [
      greeting(firstName),
      "Saw you signed up for DAEX yesterday. You can try it on a free cloud computer, right in your browser.",
    ],
    action: { label: "Start in your browser", url: campaignUrl(WEB_APP, NO_COMPUTER_DAY1_UTM) },
    secondary: { label: "Or download the desktop app", url: campaignUrl(`${SITE_URL}/`, NO_COMPUTER_DAY1_UTM) },
    closing: ["Stuck? Just reply to this email."],
    signature: FOUNDER_SIGNATURE,
    footer: `You signed up for DAEX on ${dayLabel(signedUpAtMs)}. This is a one-time email.`,
  };
}

const noComputerDay1: LifecycleCampaign = {
  id: "no_computer_day1",
  category: "onboarding",
  trigger: "cron",
  utmCampaign: NO_COMPUTER_DAY1_UTM,
  from: SUPPORT_FROM,
  idempotencyKey: idempotencyFor("lifecycle-no-computer-day1", "no_computer_day1"),
  runsAt: () => true,
  retryAfterMs: DAY1_RETRY_AFTER_MS,
  candidates: (db, now, limit) => day1Candidates(db, "no_computer_day1", `not ${anySetupSql("w")} and not ${accountWorkSql("w")}`, now, limit),
  async prepare({ db, userId, firstName }) {
    const state = await day1State(db, "no_computer_day1", userId);
    if (!state) return { kind: "skip", reason: "no_signup_row" };
    if (state.welcomed) return { kind: "skip", reason: "welcomed" };
    if (state.other_day1) return { kind: "skip", reason: "other_day1" };
    if (state.has_setup) return { kind: "skip", reason: "has_setup" };
    if (state.has_work) return { kind: "skip", reason: "has_work" };
    return { kind: "send", content: noComputerDay1Letter(firstName, state.signed_up_at) };
  },
};

const NO_CHAT_DAY1_UTM = "no_chat_day1";

/**
 * The day-1 letter for an account set up (a computer, DAEX Cloud or the web) that hasn't sent a prompt.
 * One signed in on a computer of its own gets the desktop letter (no web link); the rest get the browser one.
 */
export function noChatDay1Letter(firstName: string | null, signedUpAtMs: number, hasOwnComputer = false): Omit<LifecycleLetterContent, "unsubscribeUrl" | "homeUrl"> {
  return {
    kind: "letter",
    subject: "Did you get a chance to try DAEX?",
    preheader: "Pick a repo and ask an agent something small.",
    paragraphs: [
      greeting(firstName),
      `Saw you set up DAEX yesterday. Open it${hasOwnComputer ? "" : " in your browser"}, pick a repo and ask an agent to explain or fix something small.`,
    ],
    action: hasOwnComputer ? undefined : { label: "Open DAEX", url: campaignUrl(WEB_APP, NO_CHAT_DAY1_UTM) },
    closing: [
      "No API key? DAEX Free Models cost nothing in the US, Canada, the UK and Australia once you turn them on.",
      "If something broke, reply here. I read every reply.",
    ],
    signature: FOUNDER_SIGNATURE,
    footer: `You signed up for DAEX on ${dayLabel(signedUpAtMs)}. This is a one-time email.`,
  };
}

const noChatDay1: LifecycleCampaign = {
  id: "no_chat_day1",
  category: "onboarding",
  trigger: "cron",
  utmCampaign: NO_CHAT_DAY1_UTM,
  from: SUPPORT_FROM,
  idempotencyKey: idempotencyFor("lifecycle-no-chat-day1", "no_chat_day1"),
  runsAt: () => true,
  retryAfterMs: DAY1_RETRY_AFTER_MS,
  candidates: (db, now, limit) =>
    day1Candidates(db, "no_chat_day1", `${anySetupSql("w")} and not ${unknownComputerSql("w")} and not ${accountWorkSql("w")}`, now, limit),
  async prepare({ db, userId, firstName }) {
    const state = await day1State(db, "no_chat_day1", userId);
    if (!state) return { kind: "skip", reason: "no_signup_row" };
    if (state.welcomed) return { kind: "skip", reason: "welcomed" };
    if (state.other_day1) return { kind: "skip", reason: "other_day1" };
    if (!state.has_setup) return { kind: "skip", reason: "no_setup" };
    if (state.unknown_computer) return { kind: "skip", reason: "computer_unknown" };
    if (state.has_work) return { kind: "skip", reason: "has_work" };
    return { kind: "send", content: noChatDay1Letter(firstName, state.signed_up_at, Boolean(state.has_own_computer)) };
  },
};

// ---------------------------------------------------------------------------
// no_computer_day3: signed up 3 to 7 days ago, no computer of its own or on
// DAEX Cloud. The welcome email's `start` form went out on day 2, so the
// frequency cap (3 days) holds this one back until day 4 or later; the 7-day
// edge keeps a campaign turned on late from reaching old accounts.

const NO_COMPUTER_UTM = "no_computer_day3";

const noComputerDay3: LifecycleCampaign = {
  id: "no_computer_day3",
  category: "onboarding",
  trigger: "cron",
  utmCampaign: NO_COMPUTER_UTM,
  from: SUPPORT_FROM,
  idempotencyKey: idempotencyFor("lifecycle-no-computer-day3", "no_computer_day3"),
  runsAt: () => true,
  async candidates(db, now, limit) {
    const { results } = await db.prepare(`
      select w.user_id from welcome_emails w
      where w.signed_up_at <= ? and w.signed_up_at > ?
        and not exists (select 1 from machines m where m.user_id = w.user_id)
        and not exists (select 1 from forgotten_machines f where f.user_id = w.user_id)
        and not exists (select 1 from cloud_computers c where c.user_id = w.user_id)
        and ${openRowSql("w", "''")}
      order by w.signed_up_at limit ?
    `).bind(now - 3 * DAY_MS, now - 7 * DAY_MS, "no_computer_day3", ...openRowBinds(now), limit).all<{ user_id: string }>();
    return results.map((row) => ({ userId: row.user_id, occurrence: "" }));
  },
  async prepare({ db, userId, firstName }) {
    const row = await db.prepare(`
      select w.signed_up_at,
        exists (select 1 from machines where user_id = w.user_id)
          or exists (select 1 from forgotten_machines where user_id = w.user_id)
          or exists (select 1 from cloud_computers where user_id = w.user_id) as has_computer
      from welcome_emails w where w.user_id = ?
    `).bind(userId).first<{ signed_up_at: number; has_computer: number }>();
    if (!row) return { kind: "skip", reason: "no_signup_row" };
    if (row.has_computer) return { kind: "skip", reason: "has_computer" };
    return {
      kind: "send",
      content: {
        subject: "Start your free cloud computer",
        heading: [firstName ? `${firstName}, start your` : "Start your", "free cloud computer"],
        line: "Open DAEX in your browser. Nothing to install.",
        art: "linux",
        primary: { label: "Start a cloud computer", url: campaignUrl(WEB_APP, NO_COMPUTER_UTM) },
        note: FREE_PLAN_NOTE,
        footer: `You signed up for DAEX on ${dayLabel(row.signed_up_at)}. This is a one-time email.`,
      },
    };
  },
};

// ---------------------------------------------------------------------------
// weekly_digest: Mondays (15:00 to 20:59 UTC, so every batch drains), the week
// before, for accounts that used DAEX Cloud that week: metered computer time
// or a chat with activity. A machine's heartbeat alone does not count (a
// background brain sends one). Gap: turns, agent work and pull requests made
// on a person's own computer never reach the account server (PostHog only),
// so the digest shows what the server has: DAEX Cloud hours, DAEX Cloud chats
// with activity, and lanes with a pull request.

const DIGEST_UTM = "weekly_digest";
/** A failed try runs again within the same Monday's window (a day later, the week has moved on). */
const DIGEST_RETRY_AFTER_MS = 60 * 60_000;

/** Monday 00:00 UTC of the week before `now`, and its ISO-week key (`2026-W48`). */
export function previousWeek(now: number): { startMs: number; endMs: number; key: string } {
  const today = new Date(now);
  const sinceMonday = (today.getUTCDay() + 6) % 7;
  const thisMonday = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - sinceMonday);
  const startMs = thisMonday - 7 * DAY_MS;
  // ISO week number: the week's Thursday decides the year.
  const thursday = new Date(startMs + 3 * DAY_MS);
  const yearStart = Date.UTC(thursday.getUTCFullYear(), 0, 1);
  const week = Math.floor((thursday.getTime() - yearStart) / (7 * DAY_MS)) + 1;
  return { startMs, endMs: thisMonday, key: `${thursday.getUTCFullYear()}-W${String(week).padStart(2, "0")}` };
}

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const weeklyDigest: LifecycleCampaign = {
  id: "weekly_digest",
  category: "activity",
  trigger: "cron",
  utmCampaign: DIGEST_UTM,
  from: SUPPORT_FROM,
  idempotencyKey: idempotencyFor("lifecycle-weekly-digest", "weekly_digest"),
  runsAt: (ms) => new Date(ms).getUTCDay() === 1 && utcHour(ms) >= 15 && utcHour(ms) <= 20,
  retryAfterMs: DIGEST_RETRY_AFTER_MS,
  async candidates(db, now, limit) {
    const week = previousWeek(now);
    const { results } = await db.prepare(`
      select a.user_id from (
        select user_id from cloud_computer_days where day >= ? and day < ? and metered_ms > 0
        union select user_id from cloud_chat_copies where last_activity_at >= ? and last_activity_at < ?
      ) a
      -- Usage kept after an account was deleted is re-keyed deleted:<hash>: never a recipient.
      where a.user_id not like 'deleted:%' and ${openRowSql("a", "?")}
      limit ?
    `).bind(utcDay(week.startMs), utcDay(week.endMs), week.startMs, week.endMs, "weekly_digest", week.key, ...openRowBinds(now, DIGEST_RETRY_AFTER_MS), limit)
      .all<{ user_id: string }>();
    return results.map((row) => ({ userId: row.user_id, occurrence: week.key }));
  },
  async prepare({ db, userId, now }) {
    const week = previousWeek(now);
    const row = await db.prepare(`
      select
        (select coalesce(sum(metered_ms), 0) from cloud_computer_days where user_id = ? and day >= ? and day < ?) as metered_ms,
        (select count(*) from cloud_chat_copies where user_id = ? and last_activity_at >= ? and last_activity_at < ?) as chats,
        (select count(*) from account_lane_index where user_id = ? and pr_number is not null) as pr_lanes
    `).bind(userId, utcDay(week.startMs), utcDay(week.endMs), userId, week.startMs, week.endMs, userId)
      .first<{ metered_ms: number; chats: number; pr_lanes: number }>();
    const hours = Math.round(((row?.metered_ms ?? 0) / 3_600_000) * 10) / 10;
    if (!row || (hours === 0 && row.chats === 0)) return { kind: "skip", reason: "no_activity" };
    const facts: EmailRow[] = [
      { title: "Cloud computer hours", detail: hours.toLocaleString("en-US") },
      { title: "Cloud chats", detail: String(row.chats) },
      { title: "Lanes with a pull request", detail: String(row.pr_lanes) },
    ].filter((fact) => fact.detail !== "0");
    return {
      kind: "send",
      content: {
        subject: "Your week on DAEX Cloud",
        heading: ["Your week", "on DAEX Cloud"],
        line: `${dayLabel(week.startMs)} to ${dayLabel(week.endMs - DAY_MS)}`,
        rows: facts,
        primary: { label: "Open DAEX", url: campaignUrl(WEB_APP, DIGEST_UTM) },
        footer: "A weekly summary, sent only for weeks you use DAEX Cloud.",
      },
    };
  },
};

// ---------------------------------------------------------------------------
// first_success_next_step: once, for an account that signed up in the last 14
// days and has a DAEX Cloud chat with a reply in it. Gap: the server never
// learns that a turn finished. The nearest signal it has is a saved copy of a
// DAEX Cloud chat with at least two parts (`cloud_chat_copies.last_seq >= 2`:
// a message and something after it). Chats on a person's own computer never
// reach the server, so a desktop-only account is never found here; a
// brain-to-server "first turn finished" signal would close that.

const FIRST_SUCCESS_UTM = "first_success_next_step";

const firstSuccessNextStep: LifecycleCampaign = {
  id: "first_success_next_step",
  category: "onboarding",
  trigger: "cron",
  utmCampaign: FIRST_SUCCESS_UTM,
  from: SUPPORT_FROM,
  idempotencyKey: idempotencyFor("lifecycle-first-success", "first_success_next_step"),
  runsAt: () => true,
  async candidates(db, now, limit) {
    const { results } = await db.prepare(`
      select w.user_id from welcome_emails w
      where w.signed_up_at > ?
        and exists (select 1 from cloud_chat_copies c where c.user_id = w.user_id and c.last_seq >= 2)
        and ${openRowSql("w", "''")}
      order by w.signed_up_at limit ?
    `).bind(now - 14 * DAY_MS, "first_success_next_step", ...openRowBinds(now), limit).all<{ user_id: string }>();
    return results.map((row) => ({ userId: row.user_id, occurrence: "" }));
  },
  async prepare({ firstName }) {
    return {
      kind: "send",
      content: {
        subject: "Two things to try next in DAEX",
        preheader: "Run two agents at once, and check in from your phone.",
        heading: [firstName ? `Nice first chat, ${firstName}` : "Nice first chat", "Two things to try next"],
        art: "phone",
        primary: { label: "Open DAEX", url: campaignUrl(WEB_APP, FIRST_SUCCESS_UTM) },
        rows: [
          { title: "Run two agents at once", detail: "Each in its own lane" },
          { title: "Check in from your phone", detail: "Cloud chats keep running" },
        ],
        footer: "You started your first DAEX Cloud chat recently. This is a one-time tip.",
      },
    };
  },
};

// ---------------------------------------------------------------------------
// winback_whats_new: the automatic win-back. An account whose last sign of
// DAEX (a computer's heartbeat or a DAEX Cloud chat's activity) is 14 to 16 or
// 30 to 32 days old gets one email per quiet stretch: the stretch is named by
// the day of that last sign, so the 30-day window only reaches an account
// the 14-day one missed (the campaign was off, or the cap held it). It lists
// what shipped since that day (`WHATS_NEW`); with nothing new it skips. Not
// within 30 days of the owner's `winback`. Gap: a heartbeat means DAEX was
// running, not that the person used it; PostHog's app use is the better
// signal and is not on the server. Runs once a day (16:00 to 18:59 UTC).

/**
 * What shipped, in words a returning person reads: the owner adds a line when
 * something worth coming back for ships. Only what is live for everyone.
 * `day` is the day it became live for everyone. The email keeps the first 3
 * lines in list order that are newer than the reader's last visit. So the
 * highlights come first (the cloud Mac and the DAEX Cloud iPhone, owner,
 * 2026-12-01), and the other lines follow, newest first. The two highlights
 * must stay true with `WINBACK_OFFER`.
 */
export const WHATS_NEW: ReadonlyArray<EmailRow & { day: string }> = [
  { day: "2026-11-29", title: "Cloud Macs with Xcode", detail: "By the minute, on monthly credits" },
  { day: "2026-11-26", title: "DAEX Cloud iPhone", detail: "A simulator, on monthly credits" },
  { day: "2027-01-01", title: "Live Copilot & Qwen4 models", detail: "Pick from live GitHub Copilot and Qwen4 catalogs" },
  { day: "2026-12-23", title: "No GitHub needed on Free", detail: "Start a free DAEX Cloud computer in one click" },
  { day: "2026-12-20", title: "DAEX Voice", detail: "Talk directly to your agents and Scouts" },
  { day: "2026-11-30", title: "Computer size", detail: "Your last pick is the default" },
  { day: "2026-11-29", title: "Project menu", detail: "Rename a project or move its folder" },
  { day: "2026-11-29", title: "DAEX Free Models", detail: "Free with ads in the US, Canada, UK and Australia" },
  { day: "2026-11-28", title: "Newer models", detail: "Chats suggest them when they ship" },
  { day: "2026-11-28", title: "Cleaner proof", detail: "Agents close popups first" },
];

const WHATS_NEW_UTM = "winback_whats_new";

const winbackWhatsNew: LifecycleCampaign = {
  id: "winback_whats_new",
  category: "winback",
  trigger: "cron",
  utmCampaign: WHATS_NEW_UTM,
  from: SUPPORT_FROM,
  idempotencyKey: idempotencyFor("lifecycle-winback-whats-new", "winback_whats_new"),
  runsAt: (ms) => utcHour(ms) >= 16 && utcHour(ms) <= 18,
  async candidates(db, now, limit) {
    const { results } = await db.prepare(`
      select q.user_id, q.stretch from (
        select user_id, strftime('%Y-%m-%d', max(last_at) / 1000, 'unixepoch') as stretch, max(last_at) as last_at from (
          select user_id, max(last_seen_at) as last_at from machines group by user_id
          union all select user_id, max(last_activity_at) from cloud_chat_copies group by user_id
        ) group by user_id
      ) q
      where ((q.last_at between ? and ?) or (q.last_at between ? and ?))
        and not exists (select 1 from lifecycle_email_log r where r.user_id = q.user_id and r.campaign_id = 'winback' and r.outcome = 'sent' and r.sent_at > ?)
        and ${openRowSql("q", "q.stretch")}
      limit ?
    `).bind(now - 16 * DAY_MS, now - 14 * DAY_MS, now - 32 * DAY_MS, now - 30 * DAY_MS, now - 30 * DAY_MS, "winback_whats_new", ...openRowBinds(now), limit)
      .all<{ user_id: string; stretch: string }>();
    return results.map((row) => ({ userId: row.user_id, occurrence: row.stretch }));
  },
  async prepare({ occurrence }) {
    // `occurrence` is the day of the last sign of DAEX: list what shipped after it.
    const news = WHATS_NEW.filter((entry) => entry.day > occurrence).slice(0, 3).map(({ title, detail }) => ({ title, detail }));
    if (!news.length) return { kind: "skip", reason: "no_news" };
    return {
      kind: "send",
      content: {
        subject: "What’s new in DAEX since your last visit",
        preheader: news.map((entry) => entry.title).join(", "),
        heading: ["New in DAEX", "since your last visit"],
        art: "mac",
        primary: { label: "Open DAEX", url: campaignUrl(WEB_APP, WHATS_NEW_UTM) },
        rows: news,
        footer: "You have a DAEX account and haven’t used DAEX in a while. You get this at most once each time you’re away.",
      },
    };
  },
};

// ---------------------------------------------------------------------------
// launch_live: the one-time "DAEX is now fully public" letter, Monday
// 2026-12-07, from the owner's route over every Clerk account (owner,
// 2026-12-06). No holdout. Beyond the engine's guards (internal, opted out of
// all tips or product news, the cap) it skips: anyone in the 2026-12-04
// win-back (sent or held out), anyone who got a lifecycle email in the last 7
// days, and anyone who got the welcome email in the last 7 days or still has
// it coming. The Product Hunt link is the owner's at send time (`phLink`):
// the copy carries `[PH_LINK]` until then, and a real send refuses without it.

export const PH_LINK_PLACEHOLDER = "[PH_LINK]";
const LAUNCH_UTM = "launch_live";
const LAUNCH_SITE_URL = `${SITE_URL}?utm_source=email&utm_campaign=${LAUNCH_UTM}`;
const RECENT_EMAIL_MS = 7 * DAY_MS;

/**
 * The owner's Product Hunt link, or null: an https link on producthunt.com,
 * never the placeholder. A typo'd or pasted-wrong link is refused, not sent
 * to every account.
 */
export function phLinkOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const link = value.trim();
  if (!link || link.length > 500 || /\s|\[|\]|PH_LINK/i.test(link)) return null;
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  if (url.hostname !== "producthunt.com" && !url.hostname.endsWith(".producthunt.com")) return null;
  return link;
}

/** The letter, word for word as the owner wrote it. */
export function launchLiveLetter(phLink: string | null): Omit<LifecycleLetterContent, "unsubscribeUrl" | "homeUrl"> {
  return {
    kind: "letter",
    subject: "DAEX is now fully public at daex.dev",
    preheader: "We're live on Product Hunt today.",
    paragraphs: [
      "Hi,",
      `DAEX is now fully public at daex.dev, and we're live on Product Hunt today:\n${phLink ?? PH_LINK_PLACEHOLDER}`,
      "If you've been using the app, it's the same product, now at daex.dev.",
      "Every account gets unlimited free Small cloud computers for coding agents. DAEX runs Claude Code, Codex and 11 more coding agents, with your own plans or free models. Close your laptop and follow along on your iPhone. Cloud Macs and iPhone simulators are there too, along with Scouts, and it works on desktop, web and iPhone.",
      `If you have a few minutes, try it and tell me what you think:\n${LAUNCH_SITE_URL}`,
      "It's free and open source:\nhttps://github.com/arul28/DAEX",
      "Thanks for being here.",
    ],
    signature: ["Arul", "Founder, DAEX"],
    footer: "You have a DAEX account. This is a one-time email about DAEX's public launch.",
  };
}

const launchLive: LifecycleCampaign = {
  id: "launch_live",
  category: "product_news",
  trigger: "owner_all",
  holdout: false,
  needsPhLink: true,
  utmCampaign: LAUNCH_UTM,
  from: SUPPORT_FROM,
  // One per account, ever.
  idempotencyKey: idempotencyFor("lifecycle-launch-live-2026-12", "launch_live"),
  // A failed or capped try can run again the same morning (a re-run of the owner's command).
  retryAfterMs: 10 * 60_000,
  retryForMs: OWNER_RETRY_FOR_MS,
  async prepare({ db, userId, now, phLink }) {
    const row = await db.prepare(`
      select
        (select outcome from lifecycle_email_log where user_id = ?1 and campaign_id = 'winback' and outcome in ('sending', 'sent', 'held_out') limit 1) as winback,
        exists (select 1 from lifecycle_email_log where user_id = ?1 and campaign_id <> 'launch_live'
          and outcome in ('sending', 'sent') and claimed_at > ?2) as recent_lifecycle,
        exists (select 1 from welcome_emails where user_id = ?1 and outcome = 'sent' and finished_at > ?2) as recent_welcome,
        exists (select 1 from welcome_emails where user_id = ?1 and finished_at is null) as welcome_pending
    `).bind(userId, now - RECENT_EMAIL_MS).first<{ winback: string | null; recent_lifecycle: number; recent_welcome: number; welcome_pending: number }>();
    if (row?.winback === "held_out") return { kind: "skip", reason: "winback_held_out" };
    if (row?.winback) return { kind: "skip", reason: "winback_recipient" };
    if (row?.recent_lifecycle) return { kind: "skip", reason: "recent_lifecycle_email" };
    if (row?.recent_welcome) return { kind: "skip", reason: "recent_welcome_email" };
    if (row?.welcome_pending) return { kind: "skip", reason: "welcome_pending" };
    return { kind: "send", content: launchLiveLetter(phLink) };
  },
};

// ---------------------------------------------------------------------------
// no_github_unlocked: the one-time "you don't need GitHub anymore" letter
// (owner, 2026-12-25), from the owner's route, to the accounts the old rule
// stopped. The hold (`free_github_hold` 'no_github') is written when a person
// reads their DAEX Cloud account and lifted by their first read after
// `free_github_gate` opened, so one that is still there is a person who met
// the GitHub wall and never came back. No holdout. While the gate is closed or
// new computers are paused the letter would be untrue: it waits, and settles
// nobody.

const NO_GITHUB_UNLOCKED_UTM = "no_github_unlocked";
/** #3653 merged: DAEX Cloud works without GitHub from here on. */
const GITHUB_UNLOCKED_AT_MS = Date.UTC(2026, 11, 23, 3, 52, 21);

/**
 * SQL: the DAEX Cloud account `acct` met the GitHub wall before it went away
 * and shows no sign of DAEX since: still held, no DAEX Cloud computer ever
 * (any row, deleted too; a cloud chat needs one), and no computer of its own
 * online since the unlock. Not named `a`, which `missingGithubSql` uses inside.
 */
const STOPPED_BY_GITHUB_SQL = `(${missingGithubSql("acct")}
  and acct.created_at < ${GITHUB_UNLOCKED_AT_MS}
  and not exists (select 1 from cloud_computers c where c.user_id = acct.user_id)
  and not exists (select 1 from machines m where m.user_id = acct.user_id and m.last_seen_at >= ${GITHUB_UNLOCKED_AT_MS}))`;

/** The letter, word for word as the owner approved it. */
export function noGithubUnlockedLetter(firstName: string | null): Omit<LifecycleLetterContent, "unsubscribeUrl" | "homeUrl"> {
  return {
    kind: "letter",
    subject: "No GitHub needed for DAEX Cloud",
    preheader: "Start a free cloud computer in one click.",
    paragraphs: [
      greeting(firstName, "Hi there,"),
      "You don't need to connect GitHub anymore to use DAEX Cloud. Open it in your browser and start a free cloud computer in one click.",
    ],
    action: { label: "Open DAEX", url: campaignUrl(WEB_APP, NO_GITHUB_UNLOCKED_UTM) },
    closing: ["Stuck? Just reply here."],
    signature: FOUNDER_SIGNATURE,
    footer: "You have a DAEX account. This is a one-time email.",
  };
}

const noGithubUnlocked: LifecycleCampaign = {
  id: "no_github_unlocked",
  category: "winback",
  trigger: "owner_cohort",
  holdout: false,
  utmCampaign: NO_GITHUB_UNLOCKED_UTM,
  from: SUPPORT_FROM,
  // One per account, ever.
  idempotencyKey: idempotencyFor("lifecycle-no-github-unlocked", "no_github_unlocked"),
  // As `launch_live`: the owner runs the command again for a failed or capped try.
  retryAfterMs: 10 * 60_000,
  retryForMs: OWNER_RETRY_FOR_MS,
  async cohort(db, after, limit) {
    const { results } = await db.prepare(`
      select acct.user_id from cloud_accounts acct
      where acct.user_id > ? and ${STOPPED_BY_GITHUB_SQL}
      order by acct.user_id limit ?
    `).bind(after, limit).all<{ user_id: string }>();
    return results.map((row) => row.user_id);
  },
  preview: () => noGithubUnlockedLetter(null),
  async prepare({ db, userId, firstName, githubLinked, createsPaused }) {
    if (createsPaused) return { kind: "wait", reason: "creates_paused" };
    if (!(await githubGateOpen(db))) return { kind: "wait", reason: "github_gate_closed" };
    // This letter is for people who never connected GitHub.
    if (githubLinked) return { kind: "skip", reason: "github_linked" };
    const stopped = await db.prepare(`select 1 from cloud_accounts acct where acct.user_id = ? and ${STOPPED_BY_GITHUB_SQL}`).bind(userId).first();
    return stopped ? { kind: "send", content: noGithubUnlockedLetter(firstName) } : { kind: "skip", reason: "came_back" };
  },
};

export const LIFECYCLE_CAMPAIGNS: Readonly<Record<LifecycleCampaignId, LifecycleCampaign>> = {
  winback,
  no_github_day1: noGithubDay1,
  no_computer_day1: noComputerDay1,
  no_chat_day1: noChatDay1,
  no_computer_day3: noComputerDay3,
  weekly_digest: weeklyDigest,
  first_success_next_step: firstSuccessNextStep,
  winback_whats_new: winbackWhatsNew,
  launch_live: launchLive,
  no_github_unlocked: noGithubUnlocked,
};

export function lifecycleCampaignOf(value: unknown): LifecycleCampaign | null {
  return typeof value === "string" && (LIFECYCLE_CAMPAIGN_IDS as readonly string[]).includes(value)
    ? LIFECYCLE_CAMPAIGNS[value as LifecycleCampaignId]
    : null;
}
