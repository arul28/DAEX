import { deletedAccountKey, DELETION_RECORDED_SQL } from "./deletedAccount";
import { CLOUD_DELETED_ACCOUNT_PREFIX, type CloudSustainedCpuReport } from "./contract";
import { workerKeyedHash } from "./freePlan";
import { captureCloudSafety, type CloudWaitUntil } from "./analytics";
import { alertedSince, canonicalGmailOf, sendOwnerAlert, type OwnerAlertEnv } from "./blocks";
import { normalizeIpPrefixString } from "./unverifiedBackstop";
import { logCloud, reportCloudFailure, type CloudDb, type CloudEnv, type ComputerRow } from "./store";

/**
 * Two abuse signals for the owner's daily report (`costReport.ts`). No
 * PostHog alert: those slots are full.
 *
 * Mining-like use. The computer's brain is the only place that sees both its
 * CPU and whether a chat turn or an agent is working, so it decides: its
 * keep-awake check (once a minute) measures CPU over all cores from the OS
 * counters, and once it has stayed at or above its threshold for two hours
 * with no chat turn, agent CLI, setup, clone, move or copy running, it sends
 * `POST /cloud/instances/:id/cpu-report` (again every six hours while it
 * lasts). Limits: the computer reports on itself, so a brain someone changed
 * can stay quiet, and a long build or test run in a terminal can look the
 * same. The line is for a person to look at; nothing acts on it.
 *
 * Sign-up bursts. Clerk's `user.created` webhook carries the sign-up's
 * client IP (`event_attributes.http_request.client_ip`), unless a DAEX Worker
 * made the account: then the sign-in route records the person's own
 * (`githubApp/accountAuthRoutes.ts`). Only an HMAC of it
 * under a key derived from `CLOUD_CHAT_MASTER_KEY` is stored (the way
 * `freePlan.ts` keys a computer id), one row per account, and rows go after
 * {@link SIGNUP_IP_KEEP_DAYS} days. The report counts sign-ups per hashed
 * address in any 60-minute window of its day, and each new sign-up checks
 * its own address's last hour so the owner hears of a burst at once
 * ({@link alertSignupBurst}).
 */

/** Sign-ups from one IP address within an hour at which the daily report raises an alarm. */
export const SIGNUP_BURST_PER_IP_HOUR = 5;
const SIGNUP_BURST_WINDOW_MS = 60 * 60_000;
/** Rapid sign-ups from one IP/prefix within 15 minutes that immediately auto-hold unverified accounts until GitHub is connected. */
export const SIGNUP_BURST_HOLD_COUNT = 3;
const SIGNUP_BURST_HOLD_WINDOW_MS = 15 * 60_000;
/** Slow-drip sign-ups from one IP/prefix within 24 hours that also auto-hold unverified accounts until GitHub is connected. */
export const SIGNUP_BURST_DAY_HOLD_COUNT = 6;
/** Hashed sign-up addresses are kept this long: enough for the daily report and a week of looking back. */
export const SIGNUP_IP_KEEP_DAYS = 7;
const SIGNUP_IP_KEY_LABEL = "ade-cloud-signup-ip-hmac-v1";
const SIGNUP_GMAIL_KEY_LABEL = "ade-cloud-signup-gmail-v1";
/** Alias/burst-held peers from one IP within 24h that automatically taint companion unverified sign-ups from that same IP. */
const SIGNUP_HELD_PEER_TAINT_COUNT = 2;
/** The longest a computer can claim to have run hot (a report is about one stretch since its last boot). */
const CPU_REPORT_MAX_MINUTES = 31 * 24 * 60;
const DAY_MS = 24 * 60 * 60_000;

/* ---- Sustained CPU ---- */

/** The computer's report, or null when it isn't one. `since` may not be in the future. */
export function parseSustainedCpuReport(body: Record<string, unknown> | null, now: number): CloudSustainedCpuReport | null {
  if (!body) return null;
  const { since, minutes, cpuPercent } = body;
  if (typeof since !== "number" || !Number.isFinite(since) || since <= 0 || since > now + 60_000) return null;
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes < 0 || minutes > CPU_REPORT_MAX_MINUTES) return null;
  if (typeof cpuPercent !== "number" || !Number.isFinite(cpuPercent) || cpuPercent < 0 || cpuPercent > 100) return null;
  return { since: Math.round(since), minutes: Math.round(minutes), cpuPercent: Math.round(cpuPercent) };
}

export async function recordSustainedCpu(env: CloudEnv, computer: ComputerRow, report: CloudSustainedCpuReport, now: number): Promise<void> {
  // One row per computer and UTC day: the day's longest stretch stays, and the next day starts its own row.
  await env.DB.prepare(`
    insert into cloud_cpu_reports (instance_id, user_id, day, since, cpu_percent, minutes, reported_at) values (?, ?, ?, ?, ?, ?, ?)
    on conflict (instance_id, day) do update set
      since = case when excluded.minutes >= minutes then excluded.since else since end,
      cpu_percent = case when excluded.minutes >= minutes then excluded.cpu_percent else cpu_percent end,
      minutes = max(minutes, excluded.minutes),
      reported_at = excluded.reported_at
  `).bind(computer.instance_id, computer.user_id, new Date(now).toISOString().slice(0, 10), report.since, report.cpuPercent, report.minutes, now).run();
  logCloud("cloud.cpu_sustained_reported", { userId: computer.user_id, instanceId: computer.instance_id, minutes: report.minutes, cpuPercent: report.cpuPercent });
}

type CpuRow = { instance_id: string; user_id: string; plan: string | null; comp_plan: string | null; since: number; cpu_percent: number; minutes: number };

const hoursText = (minutes: number): string => `${Math.round((minutes / 60) * 10) / 10} hours`;
const utcTime = (at: number): string => new Date(at).toISOString().slice(11, 16);

/** The report's lines for computers that reported hours near full CPU with no chat turn during `day`. */
export async function sustainedCpuAlarms(env: CloudEnv, day: string): Promise<string[]> {
  const rows = await env.DB.prepare(`
    select r.instance_id, r.user_id, a.plan, a.comp_plan, r.since, r.cpu_percent, r.minutes
    from cloud_cpu_reports r left join cloud_accounts a on a.user_id = r.user_id
    where r.day = ?
    order by r.minutes desc
  `).bind(day).all<CpuRow>();
  return (rows.results ?? []).map((row) =>
    `Computer ${row.instance_id} of account ${row.user_id} (${row.comp_plan ? `${row.comp_plan} (gifted)` : row.plan ?? "free"}) ran at ${row.cpu_percent}% CPU or more for ${hoursText(row.minutes)} from ${utcTime(row.since)} UTC with no chat turn or agent working. That looks like mining.`);
}

/* ---- Sign-up bursts ---- */

/** The sign-up's client IP from Clerk's webhook, or null when Clerk didn't send one. */
export function signupClientIp(payload: unknown): string | null {
  const attributes = (payload as { event_attributes?: { http_request?: { client_ip?: unknown } } } | null)?.event_attributes;
  const ip = attributes?.http_request?.client_ip;
  return typeof ip === "string" && ip.trim() && ip.length <= 64 ? ip.trim().toLowerCase() : null;
}

/** The sign-up's browser user agent as Clerk saw it (`event_attributes.http_request.user_agent`), or null. */
export function signupUserAgent(payload: unknown): string | null {
  const attributes = (payload as { event_attributes?: { http_request?: { user_agent?: unknown } } } | null)?.event_attributes;
  const ua = attributes?.http_request?.user_agent;
  return typeof ua === "string" && ua.trim() ? ua.trim().slice(0, 512) : null;
}

let noKeyLogged = false;

/**
 * Stores the sign-up's hashed address, once per account (never without
 * `CLOUD_CHAT_MASTER_KEY`), and answers the hash, or null when none was
 * stored. An account deleted by then is stored under its hash, as the deletion
 * leaves it, so a webhook Clerk sends again neither names nor counts it twice.
 * One more than a day late isn't stored: the list of deletions may not know its
 * account any more, and the burst alert is long past. Never throws: a failure
 * is reported and the webhook goes on.
 */
export async function recordSignupIp(env: Pick<CloudEnv, "DB" | "CLOUD_CHAT_MASTER_KEY">, userId: string, ip: string | null, signedUpAt: number): Promise<string | null> {
  if (!ip) {
    logCloud("cloud.signup_ip_missing", { userId });
    return null;
  }
  if (Date.now() - signedUpAt > DAY_MS) return null;
  // Without the secret the hash would be keyed with a public constant, which anyone could reverse over IPv4.
  if (!env.CLOUD_CHAT_MASTER_KEY?.trim()) {
    if (!noKeyLogged) {
      noKeyLogged = true;
      logCloud("cloud.signup_ip_not_recorded", { note: "CLOUD_CHAT_MASTER_KEY unset: sign-up addresses are not stored" });
    }
    return null;
  }
  try {
    // Keep bare IPv4 identical to pre-deploy hashes so bursts straddling deploy stay linked,
    // while normalizing IPv6 to its `/64` prefix so rotating the low 64 bits cannot dodge detection.
    const prefix = normalizeIpPrefixString(ip);
    const normalized = prefix ? (prefix.startsWith("v4:") ? prefix.slice(3) : prefix) : ip;
    const hash = await workerKeyedHash(env, SIGNUP_IP_KEY_LABEL, normalized);
    await env.DB.prepare(`
      insert into cloud_signup_ips (user_id, ip_hash, signed_up_at)
      select case when ${DELETION_RECORDED_SQL} then ?2 else ?1 end, ?3, ?4
      where not exists (select 1 from cloud_signup_ips where user_id in (?1, ?2))
      on conflict (user_id) do nothing
    `).bind(userId, await deletedAccountKey(userId), hash, signedUpAt).run();
    return hash;
  } catch (error) {
    reportCloudFailure("cloud.signup_ip_record_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
    return null;
  }
}

/**
 * True when another account that signed up from `ipHash` in the last `SIGNUP_IP_KEEP_DAYS` is
 * currently blocked, or when at least {@link SIGNUP_HELD_PEER_TAINT_COUNT} accounts from `ipHash`
 * in the last 24h were already flagged in `cloud_signup_burst_holds` (e.g. Emailnator alias holds
 * interleaved with 1-dot Gmail sign-ups on the same IP).
 */
async function hasBlockedSignupFromIp(env: CloudDb, ipHash: string, anchorAt: number): Promise<boolean> {
  const cutoff = anchorAt - SIGNUP_IP_KEEP_DAYS * DAY_MS;
  const dayCutoff = anchorAt - DAY_MS;
  const dayCeiling = anchorAt + DAY_MS;
  const [blockedRes, heldRes] = await env.DB.batch([
    env.DB.prepare(`
      select 1 as one
      from cloud_signup_ips s
      join cloud_blocks b on b.user_id = s.user_id
      where s.ip_hash = ?1 and s.signed_up_at >= ?2 and b.created_at >= ?2
      limit 1
    `).bind(ipHash, cutoff),
    env.DB.prepare(`
      select count(distinct s.user_id) as n
      from cloud_signup_ips s
      join cloud_signup_burst_holds h on h.user_id = s.user_id
      where s.ip_hash = ?1 and s.signed_up_at >= ?2 and s.signed_up_at <= ?3
        and h.reason <> 'ip_peer'
    `).bind(ipHash, dayCutoff, dayCeiling),
  ]);
  const blocked = (blockedRes?.results?.[0] as { one?: number } | undefined)?.one === 1;
  const heldPeers = Number((heldRes?.results?.[0] as { n?: number } | undefined)?.n ?? 0);
  return blocked || heldPeers >= SIGNUP_HELD_PEER_TAINT_COUNT;
}

/**
 * True when this account was flagged as part of a same-IP/prefix sign-up burst (`>= 3` in 15 min,
 * `>= 5` in 60 min, or `>= 6` in 24 h) or signed up from an IP/prefix with a recently blocked
 * account: checks the durable `cloud_signup_burst_holds` table (survives 7-day `cloud_signup_ips`
 * pruning) and falls back to the exact same sliding-window rules over `cloud_signup_ips` so middle
 * accounts of a burst are never missed.
 */
export async function isSignupBurstAccount(env: CloudDb, userId: string): Promise<boolean> {
  const held = await env.DB.prepare("select 1 as one from cloud_signup_burst_holds where user_id = ?")
    .bind(userId).first<{ one: number }>();
  if (held?.one === 1) return true;
  const mine = await env.DB.prepare("select ip_hash, signed_up_at from cloud_signup_ips where user_id = ?")
    .bind(userId).first<{ ip_hash: string; signed_up_at: number }>();
  if (!mine) return false;
  if (await hasBlockedSignupFromIp(env, mine.ip_hash, mine.signed_up_at)) return true;
  const rows = await env.DB.prepare(
    "select user_id, signed_up_at from cloud_signup_ips where ip_hash = ? and signed_up_at >= ? and signed_up_at <= ? order by signed_up_at",
  ).bind(mine.ip_hash, mine.signed_up_at - DAY_MS, mine.signed_up_at + DAY_MS).all<{ user_id: string; signed_up_at: number }>();
  const list = rows.results ?? [];
  return qualifyingBurstMembers(list, mine.signed_up_at, SIGNUP_BURST_HOLD_WINDOW_MS, SIGNUP_BURST_HOLD_COUNT).length > 0
    || qualifyingBurstMembers(list, mine.signed_up_at, SIGNUP_BURST_WINDOW_MS, SIGNUP_BURST_PER_IP_HOUR).length > 0
    || qualifyingBurstMembers(list, mine.signed_up_at, DAY_MS, SIGNUP_BURST_DAY_HOLD_COUNT).length > 0;
}

type BurstHoldReason = "burst" | "alias" | "gmail_dup" | "ip_peer";

/**
 * Durably flags all live accounts in `accounts` in `cloud_signup_burst_holds` and strips unverified
 * admission (`free_github_hold = 'no_github'`, `included_milli = 0`) from every unverified Free
 * account among them (preserving existing `github_used`/`github_too_new`/`github_checking` holds,
 * GitHub-claimed, card-unlocked, exempt, comp, and paid accounts).
 */
async function holdBurstUnverifiedAccounts(
  env: CloudDb,
  accounts: readonly string[],
  now: number,
  options: { emitSafety?: boolean; reason?: BurstHoldReason } = {},
): Promise<{ inserted: number; held: number }> {
  const liveIds = [...new Set(accounts.filter((id) => !id.startsWith(CLOUD_DELETED_ACCOUNT_PREFIX)))];
  if (liveIds.length === 0) return { inserted: 0, held: 0 };
  const idsJson = JSON.stringify(liveIds);
  const reason: BurstHoldReason = options.reason ?? "burst";
  const [insertedRes, updated] = await env.DB.batch([
    env.DB.prepare(`
      insert into cloud_signup_burst_holds (user_id, held_at, reason)
      select value, ?1, ?3 from json_each(?2) where true
      on conflict (user_id) do update set reason = excluded.reason
      where cloud_signup_burst_holds.reason = 'ip_peer' and excluded.reason <> 'ip_peer'
    `).bind(now, idsJson, reason),
    env.DB.prepare(`
      update cloud_accounts
      set unverified_admitted_at = null,
          free_github_hold = 'no_github',
          included_milli = 0,
          updated_at = ?1
      where user_id in (select value from json_each(?2))
        and plan = 'free'
        and comp_plan is null
        and free_github_exempt = 0
        and free_card_unlocked_at is null
        and stripe_subscription_id is null
        and (free_github_hold is null or (free_github_hold = 'no_github' and (unverified_admitted_at is not null or included_milli > 0)))
        and not exists (select 1 from cloud_free_github_claims c where c.user_id = cloud_accounts.user_id)
      returning user_id
    `).bind(now, idsJson),
  ]);
  const inserted = insertedRes?.meta?.changes ?? 0;
  const heldIds = ((updated?.results ?? []) as Array<{ user_id: string }>).map((row) => row.user_id);
  const held = heldIds.length;
  if (held > 0) {
    logCloud("cloud.signup_burst_held", { accounts: liveIds.length, held });
    if (options.emitSafety !== false) {
      for (const id of heldIds) {
        captureCloudSafety(env as OwnerAlertEnv, undefined, id, "burst_hold", "signup_burst", now, { operation: "signup" });
      }
    }
  }
  return { inserted, held };
}

/**
 * Finds the union of accounts belonging to any qualifying sliding window (`>= count` sign-ups
 * within `windowMs`) that spans `anchorAt`, so delayed or out-of-order webhooks still catch every
 * member (including middle accounts) of the burst.
 */
function qualifyingBurstMembers(
  rows: ReadonlyArray<{ user_id: string; signed_up_at: number }>,
  anchorAt: number,
  windowMs: number,
  threshold: number,
): string[] {
  const members = new Set<string>();
  let end = 0;
  for (let start = 0; start < rows.length; start += 1) {
    const startAt = rows[start]!.signed_up_at;
    if (startAt > anchorAt) break;
    if (end < start) end = start;
    while (end + 1 < rows.length && rows[end + 1]!.signed_up_at - startAt <= windowMs) end += 1;
    const endAt = rows[end]!.signed_up_at;
    if (endAt < anchorAt) continue;
    if (end - start + 1 >= threshold) {
      for (let i = start; i <= end; i += 1) members.add(rows[i]!.user_id);
    }
  }
  return [...members];
}

/**
 * Flags email-alias shapes heavily abused by automated disposable-Gmail / bulk-alias sign-up farms
 * (`googlemail.com`, `+tag` subaddressing, and 3+ dots in a Gmail local part). Only used on
 * password/OTP sign-ups with no OAuth provider to apply a soft GitHub-verification hold (never a
 * ban), so legitimate users with such addresses still unlock cleanly by connecting GitHub or a card.
 */
export function suspiciousUnverifiedEmailAliasReason(email: string): "googlemail" | "plus_alias" | "gmail_multi_dot" | null {
  const lower = email.trim().toLowerCase();
  const at = lower.lastIndexOf("@");
  if (at <= 0 || at >= lower.length - 1) return null;
  const local = lower.slice(0, at);
  const domain = lower.slice(at + 1);
  if (domain === "googlemail.com") return "googlemail";
  if (local.includes("+")) return "plus_alias";
  if (domain === "gmail.com" && (local.match(/\./g)?.length ?? 0) >= 3) return "gmail_multi_dot";
  return null;
}

/**
 * Durably holds one unverified Free account (same soft GitHub-verification hold as burst sign-ups)
 * so disposable-alias bot sign-ups cannot draw unverified Free Models or free credits without
 * connecting a 30+ day GitHub account or a card. Never affects paid, comp, or verified accounts.
 */
export async function holdSuspiciousEmailAliasAccount(
  env: OwnerAlertEnv,
  userId: string,
  reason: "googlemail" | "plus_alias" | "gmail_multi_dot",
  now: number,
  waitUntil?: CloudWaitUntil,
): Promise<void> {
  try {
    const { inserted } = await holdBurstUnverifiedAccounts(env, [userId], now, { emitSafety: false, reason: "alias" });
    if (inserted > 0) {
      logCloud("cloud.suspicious_email_alias_held", { userId, reason });
      captureCloudSafety(env, waitUntil, userId, "burst_hold", `email_alias:${reason}`, now, { operation: "signup" });
    }
  } catch (error) {
    reportCloudFailure("cloud.suspicious_email_alias_hold_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
  }
}

/**
 * Records keyed HMAC hashes of canonical Gmail/Googlemail addresses at sign-up (zero raw PII).
 * Because Google ignores local-part dots and `+tag` subaddresses and aliases `googlemail.com` to
 * `gmail.com`, two distinct accounts matching the same canonical Gmail hash belong to the same
 * inbox (e.g. Emailnator dot-rotated accounts or delete-and-recreate cycling). When 2+ distinct
 * accounts (including deleted accounts re-keyed under `deleted:`) share one canonical Gmail hash,
 * every unverified Free account among them receives a soft GitHub-verification hold (never a ban;
 * paid, comp, GitHub-claimed, and card-unlocked accounts are untouched). Never throws.
 */
export async function recordCanonicalGmailSignup(
  env: OwnerAlertEnv & Pick<CloudEnv, "CLOUD_CHAT_MASTER_KEY">,
  userId: string,
  emails: readonly string[],
  signedUpAt: number,
  now: number,
  waitUntil?: CloudWaitUntil,
): Promise<boolean> {
  if (!env.CLOUD_CHAT_MASTER_KEY?.trim()) return false;
  const canonicals = [...new Set(emails.map(canonicalGmailOf).filter((email): email is string => email !== null))];
  if (canonicals.length === 0) return false;
  try {
    const hashes = await Promise.all(canonicals.map((canonical) => workerKeyedHash(env, SIGNUP_GMAIL_KEY_LABEL, canonical)));
    const alreadyDeleted = userId.startsWith(CLOUD_DELETED_ACCOUNT_PREFIX);
    const gone = alreadyDeleted ? userId : await deletedAccountKey(userId);
    let collided = false;
    const matchedLiveUsers = new Set<string>();
    for (const hash of hashes) {
      const [, peers] = await env.DB.batch([
        alreadyDeleted
          ? env.DB.prepare("insert or ignore into cloud_signup_email_hashes (email_hash, user_id, signed_up_at) values (?, ?, ?)")
              .bind(hash, gone, signedUpAt)
          : env.DB.prepare(`
              insert or ignore into cloud_signup_email_hashes (email_hash, user_id, signed_up_at)
              select ?3, case when ${DELETION_RECORDED_SQL} then ?2 else ?1 end, ?4
              where not exists (select 1 from cloud_signup_email_hashes where email_hash = ?3 and user_id in (?1, ?2))
            `).bind(userId, gone, hash, signedUpAt),
        env.DB.prepare("select user_id from cloud_signup_email_hashes where email_hash = ? order by signed_up_at desc limit 25").bind(hash),
      ]);
      const rows = (peers?.results ?? []) as Array<{ user_id: string }>;
      if (rows.length >= 2) {
        collided = true;
        if (!alreadyDeleted) matchedLiveUsers.add(userId);
        for (const row of rows) matchedLiveUsers.add(row.user_id);
      }
    }
    if (!collided) return false;
    const { inserted } = await holdBurstUnverifiedAccounts(env, [...matchedLiveUsers], now, { emitSafety: false, reason: "gmail_dup" });
    if (inserted > 0) {
      logCloud("cloud.duplicate_canonical_gmail_held", { userId, matches: matchedLiveUsers.size });
      captureCloudSafety(env, waitUntil, userId, "burst_hold", "duplicate_canonical_gmail", now, { operation: "signup" });
    }
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown";
    if (!/no such table/i.test(message)) {
      reportCloudFailure("cloud.canonical_gmail_signup_failed", { userId, message });
    }
    return false;
  }
}

/**
 * The owner's sign-up burst alert + automatic unverified hold (README, "ADE Cloud safety"): when
 * sign-ups from this hashed IP/prefix reach {@link SIGNUP_BURST_HOLD_COUNT} (3) in 15 minutes,
 * {@link SIGNUP_BURST_PER_IP_HOUR} (5) in 60 minutes, or {@link SIGNUP_BURST_DAY_HOLD_COUNT} (6)
 * in 24 hours around `signedUpAt`, all unverified Free accounts in every qualifying window are
 * durably held off DAEX Free Models and free credits until they verify a 30+ day GitHub account
 * (or add a card for Free Models / young GitHub). At {@link SIGNUP_BURST_PER_IP_HOUR} in 60 minutes,
 * one owner alert email goes out per hour. Never throws.
 */
export async function alertSignupBurst(
  env: OwnerAlertEnv,
  userId: string,
  ipHash: string,
  now: number,
  signedUpAt: number = now,
  options: { skipSelfHold?: boolean } = {},
): Promise<void> {
  try {
    const rows = await env.DB.prepare(
      "select user_id, signed_up_at from cloud_signup_ips where ip_hash = ? and signed_up_at >= ? and signed_up_at <= ? order by signed_up_at",
    ).bind(ipHash, signedUpAt - DAY_MS, signedUpAt + DAY_MS).all<{ user_id: string; signed_up_at: number }>();
    const list = rows.results ?? [];
    const rapidAccounts = qualifyingBurstMembers(list, signedUpAt, SIGNUP_BURST_HOLD_WINDOW_MS, SIGNUP_BURST_HOLD_COUNT);
    const hourAccounts = qualifyingBurstMembers(list, signedUpAt, SIGNUP_BURST_WINDOW_MS, SIGNUP_BURST_PER_IP_HOUR);
    const dayAccounts = qualifyingBurstMembers(list, signedUpAt, DAY_MS, SIGNUP_BURST_DAY_HOLD_COUNT);
    const windowAccounts = [...new Set([...rapidAccounts, ...hourAccounts, ...dayAccounts])]
      .filter((id) => !options.skipSelfHold || id !== userId);
    const blockedPeer = await hasBlockedSignupFromIp(env, ipHash, signedUpAt);
    const peerOnlySelf = blockedPeer && !options.skipSelfHold && !windowAccounts.includes(userId);
    if (windowAccounts.length === 0 && !peerOnlySelf) return;
    if (windowAccounts.length > 0) await holdBurstUnverifiedAccounts(env, windowAccounts, now, { reason: "burst" });
    if (peerOnlySelf) await holdBurstUnverifiedAccounts(env, [userId], now, { reason: "ip_peer" });
    if (hourAccounts.length < SIGNUP_BURST_PER_IP_HOUR) return;
    const prefix = `signup_burst:${ipHash}:`;
    if (await alertedSince(env, prefix, now - SIGNUP_BURST_WINDOW_MS)) return;
    await sendOwnerAlert(env, {
      key: `${prefix}${Math.floor(now / SIGNUP_BURST_WINDOW_MS)}`,
      kind: "signup_burst",
      userId,
      subject: `DAEX: ${hourAccounts.length} sign-ups from one address in an hour`,
      reason: `${hourAccounts.length} accounts signed up from one IP address in the last hour (alarm at ${SIGNUP_BURST_PER_IP_HOUR}). Unverified Free accounts in this burst were automatically locked out of DAEX Free Models and free credits until they connect a 30-day GitHub account (or add a card for Free Models / open admission). The facts below are about the newest; block any of them with the same command and its id.${hourAccounts.some((id) => id.startsWith(CLOUD_DELETED_ACCOUNT_PREFIX)) ? ` An id that starts with "${CLOUD_DELETED_ACCOUNT_PREFIX}" is an account deleted since: blocking it covers the GitHub account and cards it used.` : ""}`,
      counts: { "Sign-ups in the last hour from this address": hourAccounts.length },
      more: hourAccounts.slice(-20),
      step: "signup_burst",
      abuse: true,
    }, now);
  } catch (error) {
    reportCloudFailure("cloud.signup_burst_alert_failed", { message: error instanceof Error ? error.message : "unknown" });
  }
}

/** Deletes hashed sign-up addresses older than {@link SIGNUP_IP_KEEP_DAYS} days, the ones in a burst alert's key too, and CPU reports. */
export async function pruneSignupIps(env: CloudDb, now: number): Promise<void> {
  const before = now - SIGNUP_IP_KEEP_DAYS * DAY_MS;
  await env.DB.batch([
    env.DB.prepare("delete from cloud_signup_ips where signed_up_at < ?").bind(before),
    env.DB.prepare("delete from cloud_owner_alerts where kind = 'signup_burst' and created_at < ?").bind(before),
    env.DB.prepare("delete from cloud_cpu_reports where day < ?").bind(new Date(before).toISOString().slice(0, 10)),
  ]);
}

/**
 * The report's lines for addresses with at least {@link SIGNUP_BURST_PER_IP_HOUR}
 * sign-ups inside one 60-minute window that starts during `day`, one line per
 * address (its busiest window).
 */
export async function signupBurstAlarms(env: CloudEnv, day: string): Promise<string[]> {
  const dayStart = Date.parse(`${day}T00:00:00Z`);
  const rows = await env.DB.prepare(`
    select user_id, ip_hash, signed_up_at from cloud_signup_ips
    where signed_up_at >= ? and signed_up_at < ? order by ip_hash, signed_up_at
  `).bind(dayStart, dayStart + DAY_MS + SIGNUP_BURST_WINDOW_MS).all<{ user_id: string; ip_hash: string; signed_up_at: number }>();
  const byAddress = new Map<string, Array<{ user_id: string; signed_up_at: number }>>();
  for (const row of rows.results ?? []) {
    const list = byAddress.get(row.ip_hash) ?? [];
    list.push(row);
    byAddress.set(row.ip_hash, list);
  }
  const lines: string[] = [];
  for (const signups of byAddress.values()) {
    let best: { from: number; count: number; end: number } | null = null;
    let end = 0;
    for (let start = 0; start < signups.length; start += 1) {
      const from = signups[start]!.signed_up_at;
      if (from >= dayStart + DAY_MS) break;
      if (end < start) end = start;
      while (end + 1 < signups.length && signups[end + 1]!.signed_up_at < from + SIGNUP_BURST_WINDOW_MS) end += 1;
      const count = end - start + 1;
      if (count >= SIGNUP_BURST_PER_IP_HOUR && (!best || count > best.count)) best = { from: start, count, end };
    }
    if (!best) continue;
    const accounts = signups.slice(best.from, best.end + 1).map((signup) => signup.user_id);
    const shown = accounts.slice(0, 10).join(", ");
    lines.push(`${best.count} sign-ups from one IP address within an hour from ${utcTime(signups[best.from]!.signed_up_at)} UTC: ${shown}${accounts.length > 10 ? `, and ${accounts.length - 10} more` : ""}.`);
  }
  return lines;
}
