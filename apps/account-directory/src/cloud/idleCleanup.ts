import { BRAND } from "../../../desktop/src/shared/brand";
import { captureCloudWork, workPlatform, workRefusal, captureCloudAction, captureCloudIdleCleanup, cloudDiskBucket, type CloudIdleCleanupEvent, type CloudWaitUntil } from "./analytics";
import {
  CLOUD_IDLE_BIG_DISK_OVER_GB,
  CLOUD_IDLE_CLEANUP_DAYS,
  CLOUD_IDLE_DISK_DAYS,
  CLOUD_IDLE_OUTSIDE_LANE_SENTENCE,
  CLOUD_IGNORED_FILES_MAX_PATHS,
  CLOUD_PR_WAKE_MAX_AGE_MS,
  cloudIdleCleanupDays,
  idleCleanupSaveSentence,
  idleCleanupWhen,
  idleHeldKindOf,
  CLOUD_SAVE_CHATS_LEFT_SENTENCE,
  CLOUD_SAVE_FILES_LEFT_SENTENCE,
  idleHeldReasonNow,
  idleHeldWords,
  idleSoonerSentence,
  ignoredFilesSentence,
  type CloudIdleCleanupEntry,
  type CloudIgnoredFiles,
} from "./contract";
import { OPEN_CLOUD_SETTINGS_URL, OPEN_WEB_APP_URL, openScoutUrl, sendCloudEmail, type CloudEmail } from "./email";
import { nonCriticalEmailHold } from "./resendBudget";
import type { EmailRow } from "../emailFrame";
import { computerJobBusy, computersInJobs, deleteClaimCutoff, isDeleting, notDeletingSql, notInJobSql, notUpdatingSql, unclaimComputerDelete } from "./jobs";
import { isCloudBlocked, notBlockedSql } from "./blocks";
import { borrowerPhrase, borrowingChatTitle } from "./runnerComputers";
import { cloudSizeFor, isRestingStatus, tierOf } from "./plans";
import { deleteThroughGate } from "./deleteGate";
import { BACKUP_NEVER_SAVED_CODE, BACKUP_STATE_CODES, lastSave, type SaveRefusal } from "./deleteSave";
import { IGNORED_FILES_COPIED_SQL } from "./laneBackups";
import { MAC_START_CLAIM_MS, MAC_START_HELD } from "./macProvider";
import { CloudProviderError, type CloudProvider } from "./provider";
import {
  groupByUser,
  hydrateUpstreamCredits,
  isCompAccount,
  isOutOfHoursFor,
  isPendingId,
  liveUsedMilli,
  logCloud,
  planIdOf,
  readSetting,
  reportCloudFailure,
  withBotLink,
  withBotLinks,
  writeSetting,
  type AccountRow,
  type CloudEnv,
  type ComputerRow,
} from "./store";
import { lastUseSql, paidIdleSql, timerIdleSql, usedStatement, withTimerIdle } from "./timerIdle";
import { isUpdateOrRollbackInFlight } from "./updates";

/**
 * Idle cleanup (the owner's rules for Cloud 7; it replaces the 30-day delete).
 *
 * A computer nobody used is deleted, its lane kept:
 * - Free: warned at 2 days idle (email and in-app, "deleted in 1 day"), one
 *   more email about 6 hours before, deleted at 3 days.
 * - Paid (Plus, Pro and up; a `past_due` paid plan too): warned at 7 days
 *   ("deleted in 3 days"), then one email a day, deleted at 10 days.
 * - A disk over 20 GB costs as much asleep as awake, so its computer goes
 *   sooner (`cloudIdleCleanupDays`: the shorter of the plan's days and the
 *   disk's, so Free never gets more than its 3). Over 20 GB (24 to 40): 4
 *   days, warned at 2, then once a day. Over 40 GB (44 and up): 2 days on any
 *   plan, warned at 1, one more email 6 hours before.
 *
 * Idle counts from the computer's last real use: when it last went to sleep
 * after being awake (`last_awake_at`; a free wake, such as an automatic
 * update or this save, isn't use), the person's "Keep it" (`idle_kept_at`,
 * no wake), or hours coming back after the account ran out. Any of those
 * restarts the clock and voids the warning. An account out of hours is never
 * swept, a computer that is awake is never idle, and neither is one with a
 * pull request the server watches for it (`cloud_pr_wakes`, up to a month
 * after its last rest) or, on a paid plan, a timed wake-up booked
 * (`cloud_wakes`: a chat's scheduled wake-up or an automation's schedule, up
 * to 32 days ahead); that wake counts as use.
 *
 * On Free a timer is not use: a booked one holds nothing, and a computer that
 * only timers woke keeps the idle clock it had before them, until a person
 * uses it (`timerIdle.ts`). A schedule alone can't keep a computer for good.
 *
 * A deadline once announced never moves earlier: on a plan change during a
 * warning, the delete time is the later of the one announced and the new
 * plan's (an upgrade moves it later and warns again at the new plan's warning
 * time; a downgrade keeps the announced one). The first warning always gives
 * the rule's full lead (`IdleRule.leadMs`), even if it goes out late: a
 * computer already past a rule's days when the rule arrives (a shorter one
 * shipped, a downgrade) is warned first and deleted a full lead later.
 *
 * On Paid plans, the computer is deleted without a wake and only when it
 * rested with every lane's work saved (`deleteSave.ts`, `laneBackups.ts`):
 * a Paid computer whose lanes are not all saved is kept with backoff (1, 2, 4
 * ... days, at most 14). On the Free plan, once the 3-day (2-day for >40 GB)
 * in-app warning deadline elapses, DAEX deletes the computer even if its
 * resting save was incomplete (`free_idle_expired` in `deleteGate.ts`).
 *
 * The in-app warning (`idle_warned_at` / `idle_deletes_at`, always giving at
 * least `IdleRule.leadMs`) is authoritative on Desktop, Web, and iOS. Warning
 * emails via Resend are strictly best-effort reminders sent before
 * `idle_deletes_at` and never delay deletion when Resend quota is exhausted.
 *
 * A computer with a saved rule or a chat waiting on an event (`cloud_event_wakes`:
 * Linear, GitHub, a webhook) keeps its plan's days whatever its disk: it
 * can rest for days between events, and its delete would end the automation.
 *
 * A person who starts, runs a command on, or signs in on the
 * computer while its save runs marks real use (`recordIdleUse`), and the
 * delete is called off. Just before the provider delete the run claims it in
 * one conditional write (`claimDelete`): a Keep it, start, command or sign-in
 * after that is refused with a plain sentence, never answered and ignored.
 */

const MINUTE = 60_000;
/** "Nov 16", in UTC, as the other cloud emails say dates. */
const formatCloudDate = (ms: number): string => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

type IdleRule = {
  plan: "free" | "paid";
  days: number;
  /** Deleted this long after the last use. */
  afterMs: number;
  /** The first warning goes out this long before the delete, and never gives less. */
  leadMs: number;
  /** The last email goes out this long before the delete. */
  lastEmailMs: number;
  /** The delete waits at least this long after the last email went out (a late email is never followed at once by the delete). */
  afterLastEmailMs: number;
  /** One email a day between the warning and the last one. */
  daily: boolean;
  /** The disk, when it is over 20 GB, and the plan's days for a smaller one, when this disk makes it go sooner. */
  bigDiskGb: number | null;
  usualDays: number | null;
};

/** The emails before a delete, by how many days the computer may go unused: the longest `minDays` that fits. */
const EMAIL_TIMES = [
  { minDays: 10, leadMs: 3 * DAY, lastEmailMs: DAY, afterLastEmailMs: 20 * HOUR },
  { minDays: 4, leadMs: 2 * DAY, lastEmailMs: DAY, afterLastEmailMs: 20 * HOUR },
  { minDays: 0, leadMs: DAY, lastEmailMs: 6 * HOUR, afterLastEmailMs: 5 * HOUR },
] as const;

function idleRuleFor(plan: "free" | "paid", diskGb: number, keepsPlanDays = false): IdleRule {
  const usual = CLOUD_IDLE_CLEANUP_DAYS[plan];
  const days = keepsPlanDays ? usual : cloudIdleCleanupDays(plan, diskGb);
  const { leadMs, lastEmailMs, afterLastEmailMs } = EMAIL_TIMES.find((times) => days >= times.minDays)!;
  return {
    plan, days, afterMs: days * DAY, leadMs, lastEmailMs, afterLastEmailMs, daily: plan === "paid",
    bigDiskGb: diskGb > CLOUD_IDLE_BIG_DISK_OVER_GB ? diskGb : null, usualDays: days < usual ? usual : null,
  };
}

/** A tick a little early still counts for an email due now. */
const EMAIL_SLACK_MS = 30 * MINUTE;
/** A computer kept because its save failed is tried again after this long, doubled after each failed try, at most `HELD_RETRY_MAX_MS`. */
const HELD_RETRY_MS = DAY;
const HELD_RETRY_MAX_MS = 14 * DAY;
/** A run that failed after the save (a refused delete) is tried again after this long, doubled each time, at most `FAILED_RETRY_MAX_MS`. */
const FAILED_RETRY_MS = HOUR;
const FAILED_RETRY_MAX_MS = DAY;
/** A warning email that didn't go out is tried again after this long, doubled each time, at most `EMAIL_RETRY_MAX_MS`. */
const EMAIL_RETRY_MS = 5 * MINUTE;
const EMAIL_RETRY_MAX_MS = 6 * HOUR;
/** A run that died left its claim; it stops counting after this long. */
const CLAIM_STALE_MS = 20 * MINUTE;
/** No run holds the delete (one older than `CLAIM_STALE_MS` died): binds the stale cutoff. */
const NOT_DELETING_SQL = notDeletingSql("cloud_computers");
/** Save-and-delete runs one tick starts (each can take minutes on the computer). */
const SAVES_PER_TICK = 3;
/**
 * Warning emails one tick sends (the first and the later ones). Each calls Clerk
 * and Resend, so a rule that makes many computers due at once, or an outage that
 * ends, sends them over a few minutes. Nobody loses time: each deadline counts from its own warning.
 */
const WARNINGS_PER_TICK = 10;
/** The youngest idle a computer can have and still need a warning (the biggest disks'). */
const MIN_IDLE_TO_WARN_MS = Math.min(...(["free", "paid"] as const).flatMap((plan) =>
  [0, ...CLOUD_IDLE_DISK_DAYS.map((step) => step.overGb + 1)].map((diskGb) => idleRuleFor(plan, diskGb)))
  .map((rule) => rule.afterMs - rule.leadMs));

type IdleColumns = Pick<ComputerRow,
  | "last_awake_at" | "created_at" | "awake_since" | "status" | "instance_id" | "multiplier_milli" | "disk_gb" | "disk_confirmed_gb" | "event_wakes"
  | "backup_rest_at" | "backup_report_state"
  | "idle_warned_at" | "idle_deletes_at" | "idle_emailed_at" | "idle_email_try" | "idle_kept_at" | "idle_held_at" | "idle_held_reason" | "idle_held_count"
  | "idle_failed_at" | "idle_failed_count" | "timer_idle_since">;

/** The wait after the `count`th failure in a row: `base`, doubled each time, at most `max`. */
const backoffMs = (base: number, max: number, count: number): number => Math.min(max, base * 2 ** Math.min(20, Math.max(0, count - 1)));

/** The disk it really has: a grow the provider hasn't confirmed yet doesn't count. */
const heldDiskGb = (computer: Pick<ComputerRow, "disk_gb" | "disk_confirmed_gb">): number => computer.disk_confirmed_gb ?? computer.disk_gb;

/** Free rules for the free plan; a paid or gifted plan (a past-due paid plan too) keeps the paid rules. `paidIdleSql` says the same in SQL. */
const idlePlanOf = (account: Pick<AccountRow, "plan" | "comp_plan">): IdleRule["plan"] => account.plan === "paid" || isCompAccount(account) ? "paid" : "free";

/** The plan's rule for this disk. */
function idleRuleOf(account: Pick<AccountRow, "plan" | "comp_plan">, computer: Pick<ComputerRow, "disk_gb" | "disk_confirmed_gb" | "event_wakes">): IdleRule {
  return idleRuleFor(idlePlanOf(account), heldDiskGb(computer), computer.event_wakes === true);
}

/** Marks the computers whose warning email was tried and isn't out yet. */
async function withEmailTries(env: CloudEnv, computers: ComputerRow[]): Promise<void> {
  const warned = computers.filter((computer) => computer.idle_warned_at != null);
  if (warned.length === 0) return;
  const rows = (await env.DB.prepare("select instance_id, tried_at, tries from cloud_idle_email_tries where instance_id in (select value from json_each(?))")
    .bind(JSON.stringify(warned.map((computer) => computer.instance_id))).all<{ instance_id: string; tried_at: number; tries: number }>()).results ?? [];
  const byId = new Map(rows.map((row) => [row.instance_id, row]));
  for (const computer of warned) computer.idle_email_try = byId.get(computer.instance_id) ?? null;
}

/**
 * SQL: whether an event may still wake the computer `instanceCol` names: a
 * topic of a saved rule, or one only chats wait on (`{"waits": …}`,
 * `eventWakes.ts`) while one of those waits runs. A topic's row stays after its waits end.
 */
const eventWakeSql = (instanceCol: string, now: number): string => `exists (select 1 from cloud_event_wakes ew where ew.instance_id = ${instanceCol}
  and (coalesce(ew.filter_json, '') not like '{%' or exists (
    select 1 from json_each(ew.filter_json, '$.waits') w where unixepoch(json_extract(w.value, '$.waitUntil')) > ${Math.trunc(now / 1000)})))`;

/** Marks the computers an event may still wake (`event_wakes`). Read only for big disks, whose days it changes. */
export async function withEventWakes(env: Pick<CloudEnv, "DB">, computers: ComputerRow[], now: number): Promise<ComputerRow[]> {
  const big = computers.filter((computer) => heldDiskGb(computer) > CLOUD_IDLE_BIG_DISK_OVER_GB);
  if (big.length === 0) return computers;
  const rows = await env.DB.prepare(`select value as instance_id from json_each(?) ids where ${eventWakeSql("ids.value", now)}`)
    .bind(JSON.stringify(big.map((computer) => computer.instance_id))).all<{ instance_id: string }>();
  const listening = new Set((rows.results ?? []).map((row) => row.instance_id));
  for (const computer of big) computer.event_wakes = listening.has(computer.instance_id);
  return computers;
}

/** When the idle clock started: the last real use (`lastUseSql` in SQL; on Free, before the timers that woke it since), a "Keep it", or hours coming back. */
function idleSinceOf(computer: IdleColumns, account: Pick<AccountRow, "plan" | "comp_plan" | "hours_restored_at">): number {
  const beforeTimers = idlePlanOf(account) === "free" ? computer.timer_idle_since : null;
  return Math.max(beforeTimers ?? computer.last_awake_at ?? computer.created_at, account.hours_restored_at ?? 0, computer.idle_kept_at ?? 0);
}

/** Whether a timer woke the computer or is booked to, and isn't use on the account's plan. Without this, "hasn't been used" reads as wrong. */
const timersDontCount = (computer: Pick<ComputerRow, "timer_idle_since" | "timer_booked">, rule: IdleRule): boolean =>
  rule.plan === "free" && (computer.timer_idle_since != null || computer.timer_booked === true);

export type IdleState = {
  since: number;
  rule: IdleRule;
  deletesAt: number;
  /** A warning for this idle stretch is out, and its delete time is the one in force. */
  announced: boolean;
  needsWarning: boolean;
  /** A warning email is due: a follow-up, or one that didn't go out and may be tried again. */
  needsEmail: boolean;
  deleteReady: boolean;
  /** The save-and-delete should run now: its time came, or a kept computer's retry did. */
  saveDue: boolean;
  /** The save failed and the computer was kept; tried again at `retryAt` (the `count`th failure in a row). */
  held: { at: number; reason: string; retryAt: number; count: number } | null;
};

/**
 * Where a computer stands in the idle cleanup, or null when it isn't idle:
 * awake or on its way there, a booked wake that counts as use (`scheduled`), or the
 * account is out of hours for it (nobody loses a computer just for running
 * out; a Small computer never uses hours, so it keeps its idle clock).
 */
export function idleStateOf(computer: IdleColumns, account: AccountRow, liveUsed: number, now: number, scheduled = false): IdleState | null {
  if (scheduled || isPendingId(computer.instance_id) || computer.awake_since != null || !isRestingStatus(computer.status) || isOutOfHoursFor(account, liveUsed, computer.multiplier_milli)) return null;
  const rule = idleRuleOf(account, computer);
  const since = idleSinceOf(computer, account);
  const ruleDue = since + rule.afterMs;
  const isFree = rule.plan === "free";
  const warned = computer.idle_warned_at != null && computer.idle_warned_at >= since && computer.idle_deletes_at != null;
  const announcedAt = warned ? computer.idle_deletes_at! : 0;
  const deletesAt = Math.max(ruleDue, announcedAt);
  const heldValid = computer.idle_held_at != null && computer.idle_held_at >= since;
  const heldCount = Math.max(1, computer.idle_held_count ?? 1);
  const held = heldValid
    ? { at: computer.idle_held_at!, reason: computer.idle_held_reason ?? "DAEX couldn't save its work.", retryAt: computer.idle_held_at! + backoffMs(HELD_RETRY_MS, HELD_RETRY_MAX_MS, heldCount), count: heldCount }
    : null;
  // A Free computer previously held under the old "kept until saved" guarantee gets one fresh warning lead under the
  // new hard-delete policy before deletion: treating it as unannounced lets `warn()` clear `idle_held_at` and set a
  // fresh 24-hour `idle_deletes_at`.
  const legacyFreeHold = isFree && held != null;
  const announced = !legacyFreeHold && warned && announcedAt >= ruleDue;
  // A run that failed after the save waits before the next one.
  const failedUntil = computer.idle_failed_at != null && computer.idle_failed_at >= since
    ? computer.idle_failed_at + backoffMs(FAILED_RETRY_MS, FAILED_RETRY_MAX_MS, Math.max(1, computer.idle_failed_count ?? 1))
    : 0;
  // The last warning email that went out; null until the first one did.
  const emailed = warned ? computer.idle_emailed_at ?? null : null;
  const lastTry = warned ? computer.idle_email_try ?? null : null;
  const emailRetryAt = lastTry ? lastTry.tried_at + backoffMs(EMAIL_RETRY_MS, EMAIL_RETRY_MAX_MS, lastTry.tries) : 0;
  // On Free, an earlier hold never postpones the 3-day (or 2-day >40 GB) deadline; on Paid, held retries keep their backoff.
  const effectiveHeld = isFree ? null : held;
  const targetDeletesAt = Math.max(deletesAt, effectiveHeld?.retryAt ?? 0);
  const lastEmailDue = targetDeletesAt - rule.lastEmailMs;
  // A Paid held computer whose lanes aren't saved cannot be deleted yet: never send false delete warnings while unsaved.
  const unsaved = effectiveHeld != null && (computer.backup_rest_at == null || computer.backup_report_state !== "current"
    || effectiveHeld.reason === CLOUD_SAVE_FILES_LEFT_SENTENCE || effectiveHeld.reason === CLOUD_SAVE_CHATS_LEFT_SENTENCE);
  const needsWarning = !unsaved && !announced && now >= targetDeletesAt - rule.leadMs;
  // Email is best-effort only: retry while before the deadline, never after it and never blocking deletion.
  const needsEmail = !unsaved && announced && now < targetDeletesAt && now >= emailRetryAt && (!effectiveHeld || now >= effectiveHeld.retryAt - rule.leadMs)
    && (emailed == null || (emailed < lastEmailDue - EMAIL_SLACK_MS && now >= nextEmailAt(lastEmailDue, emailed, rule.daily)));
  const deleteReady = !effectiveHeld && announced && now >= deletesAt && now >= failedUntil;
  // A Paid held retry waits for its backoff and announced deadline; email delivery is never required to delete.
  const saveDue = deleteReady || (effectiveHeld != null && (unsaved || announced) && now >= effectiveHeld.retryAt && now >= failedUntil && now >= deletesAt);
  return { since, rule, deletesAt: Math.max(deletesAt, effectiveHeld?.retryAt ?? 0, failedUntil), announced, needsWarning, needsEmail, deleteReady, saveDue, held: effectiveHeld };
}

/**
 * The next follow-up after an email sent at `emailed`. Free has one, at
 * `lastEmailDue` (6 hours before). Paid (`daily`) has one a day: the first of
 * `lastEmailDue`, `lastEmailDue - 1 day`, `- 2 days` ... after `emailed` (a
 * slot within `EMAIL_SLACK_MS` of it counts as sent), so 2 days and 1 day
 * before. Anchored on the delete time, so a late tick never pulls the next
 * one earlier.
 */
function nextEmailAt(lastEmailDue: number, emailed: number, daily: boolean): number {
  if (!daily) return lastEmailDue;
  const slotsBack = Math.ceil((lastEmailDue - emailed - EMAIL_SLACK_MS) / DAY) - 1;
  return lastEmailDue - Math.max(0, slotsBack) * DAY;
}

/**
 * The account read's warnings: each computer warned about or kept after a failed save, soonest first. Rows read through
 * `withBotLinks` and `withTimerIdle`. A borrowed one is named by its chat, as its emails name it.
 */
export async function idleCleanupEntries(env: CloudEnv, account: AccountRow, computers: ComputerRow[], liveUsed: number, now: number): Promise<CloudIdleCleanupEntry[]> {
  const due = computers.flatMap((computer) => {
    const state = idleStateOf(computer, account, liveUsed, now);
    return state && (state.announced || state.held) ? [{ computer, state }] : [];
  });
  await Promise.all(due.map(({ computer }) => withBorrowerTitle(env, computer)));
  return due
    .map(({ computer, state }): CloudIdleCleanupEntry => ({
      instanceId: computer.instance_id,
      name: computer.name,
      deletesAt: state.deletesAt,
      laneName: computer.lane_name ?? null,
      branch: computer.lane_branch ?? null,
      warnedAt: computer.idle_warned_at ?? null,
      idleDays: state.rule.days,
      ...(state.rule.bigDiskGb != null ? { bigDiskGb: state.rule.bigDiskGb } : {}),
      ...(state.rule.usualDays != null ? { usualDays: state.rule.usualDays } : {}),
      ...(timersDontCount(computer, state.rule) ? { timersDontCount: true } : {}),
      ...(computer.bot_launched ? { scout: { name: botNameOf(computer) } } : {}),
      ...(computer.runner_chat_id ? { borrowed: `the ${borrowedLabel(computer)}` } : {}),
      ignoredFiles: ignoredFilesOf(computer),
      ...(state.rule.plan === "free" ? { deleteEvenIfUnsaved: true as const } : {}),
      held: state.held ? { at: state.held.at, reason: idleHeldReasonNow(state.held.reason), retryAt: state.deletesAt, kind: idleHeldKindOf(state.held.reason) } : null,
    }))
    .sort((a, b) => a.deletesAt - b.deletesAt);
}

/* ---- Ignored files, as the computer reports them at its idle step ---- */

const MAX_PATH_CHARS = 200;
const MAX_COUNT = 1_000_000;
/** A report from the future (a skewed clock) is pinned to now. */
const FUTURE_SLACK_MS = 5 * MINUTE;

const countOf = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_COUNT ? value : null;

/** The computer's report, checked; null when it can't be read. Paths past the cap are counted in `more`. */
export function parseIgnoredFiles(raw: unknown, now: number): CloudIgnoredFiles | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const checkedAt = typeof record.checkedAt === "number" && Number.isFinite(record.checkedAt) && record.checkedAt > 0
    ? Math.min(Math.round(record.checkedAt), now + FUTURE_SLACK_MS) : null;
  const more = countOf(record.more);
  const rebuildable = countOf(record.rebuildable ?? 0);
  if (checkedAt == null || more == null || rebuildable == null || !Array.isArray(record.paths)) return null;
  if (record.incomplete != null && typeof record.incomplete !== "boolean") return null;
  const paths = record.paths
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim().slice(0, MAX_PATH_CHARS))
    .filter(Boolean);
  if (paths.length !== record.paths.length) return null;
  const kept = paths.slice(0, CLOUD_IGNORED_FILES_MAX_PATHS);
  return { checkedAt, paths: kept, more: more + (paths.length - kept.length), rebuildable, ...(record.incomplete === true ? { incomplete: true } : {}), ...(record.copied === true ? { copied: true } : {}) };
}

/** The saved report, or null before the first one (or a row the code can't read). */
export function ignoredFilesOf(computer: Pick<ComputerRow, "ignored_files_json">): CloudIgnoredFiles | null {
  if (!computer.ignored_files_json) return null;
  try {
    return parseIgnoredFiles(JSON.parse(computer.ignored_files_json), Number.MAX_SAFE_INTEGER);
  } catch {
    return null;
  }
}

/**
 * Saves a report; an older one (a report retried late) never replaces a newer one. A file's name can say a secret, so only
 * the count of them is stored, also from a computer that still sends names, and the server's own record says `copied`.
 */
export function ignoredFilesStatement(env: CloudEnv, instanceId: string, ignored: CloudIgnoredFiles): D1PreparedStatement {
  return env.DB.prepare(`
    update cloud_computers set ignored_files_json = json_set(?, '$.copied', ${IGNORED_FILES_COPIED_SQL})
    where instance_id = ? and (ignored_files_json is null or coalesce(json_extract(ignored_files_json, '$.checkedAt'), 0) <= ?)
  `).bind(JSON.stringify({ ...ignored, paths: [], more: ignored.more + ignored.paths.length }), instanceId, ignored.checkedAt);
}

/** The Worker before migration 0163 can write names until the last of its requests ends, some minutes after a deploy. */
const SCRUB_AFTER_MS = 30 * MINUTE;
const SCRUB_KEY = "ignored_names_scrub";

/**
 * From the minute cron: the file names that the Worker before migration 0163 wrote after it ran go too, once, as that
 * migration did it. One keyed read a tick from then on. A row with no name in it keeps what it says.
 */
export async function scrubIgnoredNames(env: CloudEnv, now: number): Promise<number> {
  const seen = await readSetting(env, SCRUB_KEY);
  if (seen === "done") return 0;
  if (seen == null) {
    await writeSetting(env, SCRUB_KEY, String(now), now);
    return 0;
  }
  if (now - Number(seen) < SCRUB_AFTER_MS) return 0;
  const scrubbed = await env.DB.prepare(`
    update cloud_computers set ignored_files_json = json_remove(
      json_set(ignored_files_json,
        '$.more', coalesce(json_extract(ignored_files_json, '$.more'), 0) + json_array_length(ignored_files_json, '$.paths'),
        '$.paths', json('[]')),
      '$.copied')
    where ignored_files_json is not null and case when json_valid(ignored_files_json) then json_array_length(ignored_files_json, '$.paths') > 0 else 0 end
  `).run();
  await writeSetting(env, SCRUB_KEY, "done", now);
  const count = scrubbed.meta?.changes ?? 0;
  logCloud("cloud.ignored_names_scrubbed", { count });
  return count;
}

/* ---- Steps ---- */

function logStep(env: CloudEnv, computer: Pick<ComputerRow, "instance_id" | "user_id">, step: CloudIdleCleanupEvent["step"], detail: string | null, now: number): Promise<unknown> {
  return env.DB.prepare("insert into cloud_idle_cleanup_log (instance_id, user_id, step, detail, created_at) values (?, ?, ?, ?, ?)")
    .bind(computer.instance_id, computer.user_id, step, detail, now).run()
    .catch((error: unknown) => reportCloudFailure("cloud.idle_cleanup_log_failed", { message: error instanceof Error ? error.message : "unknown" }));
}

/** The scout a bot's computer is home to: the computer is named "<bot name> · DAEX Scouts" (`launches.ts`). Null for one nobody named. */
const botNameOf = (computer: Pick<ComputerRow, "name">): string | null => {
  const name = computer.name?.split(" · ")[0]?.trim();
  return name && name !== BRAND.BOT_NOUN ? name : null;
};

/** "DAEX Cloud Mac used by "Fix the login"": a borrowed computer, by the chat that borrowed it. */
const borrowedLabel = (computer: Partial<Pick<ComputerRow, "runner_chat_title" | "runner_lane_id" | "runner_project_origin" | "type">>): string =>
  computer.runner_lane_id
    ? `${BRAND.CLOUD_NAME} ${computer.type === "mac" ? "Mac" : "computer"} shared by a lane`
    : `${BRAND.CLOUD_NAME} ${computer.type === "mac" ? "Mac" : "computer"} used by ${borrowerPhrase(computer.runner_chat_title, computer.runner_project_origin)}`;

/** Before an email names a borrowed computer: the title of its chat, on the row. */
async function withBorrowerTitle(env: CloudEnv, computer: ComputerRow): Promise<void> {
  if (!computer.runner_lane_id && computer.runner_chat_id && computer.runner_chat_title === undefined) {
    computer.runner_chat_title = await borrowingChatTitle(env, computer.user_id, computer.runner_chat_id);
  }
}

const labelOf = (computer: Pick<ComputerRow, "lane_name" | "name"> & Partial<Pick<ComputerRow, "bot_id" | "runner_chat_id" | "runner_chat_title" | "runner_lane_id" | "runner_project_origin" | "type">>): string => {
  if (computer.bot_id) {
    const botName = botNameOf(computer);
    return `The ${BRAND.CLOUD_NAME} computer for your ${BRAND.BOT_NOUN}${botName ? ` ${botName}` : ""}`;
  }
  if (computer.runner_chat_id) {
    return `The ${borrowedLabel(computer)}`;
  }
  return computer.lane_name ? `The computer for ${computer.lane_name}` : computer.name ? `${computer.name}` : "A DAEX Cloud computer";
};

const daysText = (ms: number): string => {
  const days = Math.max(1, Math.floor(ms / DAY));
  return `${days} ${days === 1 ? "day" : "days"}`;
};

type IdleEmailDraft = Pick<CloudEmail, "subject" | "text" | "badge" | "preheader" | "rows" | "callout" | "action" | "secondary" | "note">;

/** The warning email (the first and each follow-up): when, what is saved, which ignored files go, how to keep it. */
export function idleWarningEmail(computer: ComputerRow, state: Pick<IdleState, "since" | "deletesAt" | "rule">, now: number): IdleEmailDraft {
  const label = labelOf(computer);
  const sooner = idleSoonerSentence(state.rule);
  const timers = timersDontCount(computer, state.rule);
  const unusedFor = daysText(now - state.since);
  const deleteDate = `${formatCloudDate(state.deletesAt)} (UTC)`;
  const baseRows: EmailRow[] = [
    { title: "Unused for", detail: unusedFor },
    { title: "Scheduled deletion", detail: deleteDate },
    ...(state.rule.bigDiskGb != null ? [{ title: "Disk size", detail: `${state.rule.bigDiskGb} GB` }] : []),
  ];
  const badge = { label: "IDLE CLEANUP", tone: "amber" as const };
  if (computer.bot_id) {
    // A bot's computer holds no lane: its memory, skills and routines are in the account, and a message brings it back.
    return {
      subject: `${label} will be ${idleCleanupWhen(state.deletesAt, now)}`,
      preheader: `Unused for ${unusedFor} — scheduled for deletion on ${deleteDate}.`,
      badge,
      rows: baseRows,
      text: [
        ...(sooner ? [sooner] : []),
        `Its memory, skills and routines stay safe in your ${BRAND.NAME} account.`,
        ...(timers ? ["On the Free plan, routines that run on a schedule don't count as using it."] : []),
        `To keep this computer, open Settings › ${BRAND.CLOUD_NAME} and choose Keep it, or send your ${BRAND.BOT_NOUN} a message.`,
      ].join("\n"),
      action: { label: `Open ${BRAND.BOT_NOUN} in ${BRAND.NAME}`, url: openScoutUrl(computer.bot_id) },
      secondary: { label: `Open ${BRAND.CLOUD_NAME} settings`, url: OPEN_CLOUD_SETTINGS_URL },
    };
  }
  if (computer.runner_chat_id) {
    return {
      subject: `${label} will be ${idleCleanupWhen(state.deletesAt, now)}`,
      preheader: `Unused for ${unusedFor} — scheduled for deletion on ${deleteDate}.`,
      badge,
      rows: baseRows,
      text: [
        ...(sooner ? [sooner] : []),
        computer.runner_lane_id ? "Files that have not synced back to the lane will be lost. Check the shared workspace before deletion." : "Your chat and its code stay untouched.",
        `To keep this computer, choose Keep it in the chat header or Settings › ${BRAND.CLOUD_NAME}.`,
      ].join("\n"),
      action: { label: `Open ${BRAND.CLOUD_NAME} settings`, url: OPEN_CLOUD_SETTINGS_URL },
      secondary: { label: `Open ${BRAND.NAME} in browser`, url: OPEN_WEB_APP_URL },
    };
  }
  const detailRows: EmailRow[] = [
    ...(computer.lane_name ? [{ title: "Lane", detail: computer.lane_name }] : []),
    ...baseRows,
  ];
  return {
    subject: `${label} will be ${idleCleanupWhen(state.deletesAt, now)}`,
    preheader: `Unused for ${unusedFor} — open DAEX to keep it before ${deleteDate}.`,
    badge,
    rows: detailRows,
    text: [
      ...(sooner ? [sooner] : []),
      ...(state.rule.plan === "free"
        ? [`DAEX saves unpushed work at rest when it can (never committing or pushing for you), and on the Free plan deletes the computer on ${deleteDate} even if a save couldn't finish.`]
        : [idleCleanupSaveSentence(computer.lane_branch)]),
      ...(state.rule.bigDiskGb != null ? [CLOUD_IDLE_OUTSIDE_LANE_SENTENCE] : []),
      ignoredFilesSentence(ignoredFilesOf(computer)),
      ...(timers ? ["On the Free plan, messages and automations that run on a schedule don't count as using it."] : []),
      "To keep this computer, open Settings › DAEX Cloud and choose Keep it, or send a message in the lane.",
    ].join("\n"),
    action: { label: "Open DAEX Cloud settings", url: OPEN_CLOUD_SETTINGS_URL },
    secondary: { label: "Open DAEX in browser", url: OPEN_WEB_APP_URL },
  };
}

/**
 * The email when the save didn't go through and the computer was kept: the
 * notice's words (`idleHeldWords`). "Delete anyway" and "Keep it" are in ADE,
 * never a link here: a link that deletes work is too easy to press.
 */
export function idleHeldEmail(computer: ComputerRow, reason: string, retryAt: number, now: number, rule: Pick<IdleRule, "days" | "usualDays">): IdleEmailDraft {
  const words = idleHeldWords({
    laneName: computer.lane_name,
    name: computer.name,
    ...(computer.runner_chat_id ? { borrowed: `the ${borrowedLabel(computer)}` } : {}),
    branch: computer.lane_branch,
    idleDays: rule.days,
    ...(rule.usualDays != null ? { usualDays: rule.usualDays } : {}),
    ignoredFiles: ignoredFilesOf(computer),
    deletesAt: retryAt,
    held: { at: now, reason, retryAt, kind: idleHeldKindOf(reason) },
  }, now);
  return {
    subject: words.title.replace(/\.$/, ""),
    preheader: words.action,
    badge: { label: "ACTION NEEDED", tone: "amber" },
    text: [
      words.action,
      `To delete it anyway or keep it, open ${BRAND.NAME} on your computer: Settings › ${BRAND.CLOUD_NAME}.`,
    ].join("\n"),
    callout: { title: "Why it was kept", items: words.why, tone: "amber" },
    action: { label: `Open ${BRAND.CLOUD_NAME} settings`, url: OPEN_CLOUD_SETTINGS_URL },
  };
}

function idleDeletedEmail(
  computer: ComputerRow,
  branch: string | null,
  laneKept: boolean,
  idleMs: number,
  saveStatus: "verified" | "backup_unverified" | "incomplete" = "verified",
): IdleEmailDraft {
  const label = labelOf(computer);
  const unusedFor = daysText(idleMs);
  const badge = { label: "IDLE CLEANUP", tone: "neutral" as const };
  if (computer.bot_id) {
    return {
      subject: `${label} was deleted after ${unusedFor} unused`,
      preheader: `Memory, skills, and routines are still saved in your ${BRAND.NAME} account.`,
      badge,
      rows: [
        { title: "Unused for", detail: unusedFor },
        { title: "Saved in account", detail: "Memory, skills & routines" },
      ],
      text: [
        `${BRAND.CLOUD_NAME} deleted ${label.charAt(0).toLowerCase()}${label.slice(1)} after ${unusedFor} without use.`,
        `Its memory, skills and routines stay in your ${BRAND.NAME} account. Your next message to it makes it a new computer.`,
      ].join("\n"),
      action: { label: `Open ${BRAND.BOT_NOUN} in ${BRAND.NAME}`, url: openScoutUrl(computer.bot_id) },
    };
  }
  if (computer.runner_chat_id) {
    return {
      subject: `${label} was deleted after ${unusedFor} unused`,
      preheader: "Your chat stays untouched — run with --machine cloud anytime for a fresh runner.",
      badge,
      rows: [{ title: "Unused for", detail: unusedFor }],
      text: [
        `${BRAND.CLOUD_NAME} deleted ${label.charAt(0).toLowerCase()}${label.slice(1)} after ${unusedFor} without use.`,
        computer.runner_lane_id
          ? "Your lane keeps the files it received. Run a tool with --machine cloud to start a new shared runner."
          : "Your chat and its code stay untouched. Run a tool with --machine cloud again whenever you need a fresh runner.",
      ].join("\n"),
      action: { label: `Open ${BRAND.NAME}`, url: OPEN_WEB_APP_URL },
    };
  }
  const commonRows: EmailRow[] = [
    ...(computer.lane_name ? [{ title: "Lane", detail: computer.lane_name }] : []),
    ...(branch ? [{ title: "Branch", detail: branch }] : []),
    { title: "Unused for", detail: unusedFor },
    {
      title: "Work backup",
      detail: saveStatus === "verified" ? "Saved (lane & chats kept)" : saveStatus === "backup_unverified" ? "Last saved backup kept" : "Save incomplete — earlier backups kept",
    },
  ];
  if (saveStatus === "backup_unverified") {
    return {
      subject: `${label} was deleted after ${unusedFor} unused`,
      preheader: "Deleted after sitting unused on Free — last saved backup was kept.",
      badge,
      rows: commonRows,
      text: [
        `DAEX Cloud deleted ${label.charAt(0).toLowerCase()}${label.slice(1)} after ${unusedFor} without use on the Free plan. DAEX kept the lane's last saved backup (nothing was pushed), though it couldn't verify every change after the last sleep.${branch ? ` The lane uses branch ${branch}.` : ""}`,
        laneKept ? "The lane stays, and your next message makes a new computer from the branch with that saved backup." : "",
      ].filter(Boolean).join("\n"),
      action: { label: "Open DAEX", url: OPEN_WEB_APP_URL },
      secondary: { label: "Manage DAEX Cloud settings", url: OPEN_CLOUD_SETTINGS_URL },
    };
  }
  if (saveStatus === "incomplete") {
    return {
      subject: `${label} was deleted after ${unusedFor} unused`,
      preheader: "Deleted after sitting unused on Free — earlier lane backups remain available.",
      badge,
      rows: commonRows,
      text: [
        `DAEX Cloud deleted ${label.charAt(0).toLowerCase()}${label.slice(1)} after ${unusedFor} without use on the Free plan. DAEX couldn't confirm a complete save before deletion, so recent unpushed changes or chats on that computer may not have been kept; any earlier saved lane backups stay available in DAEX.${branch ? ` The lane uses branch ${branch}.` : ""}`,
        laneKept ? "The lane stays, and your next message makes a fresh computer from the branch." : "",
      ].filter(Boolean).join("\n"),
      action: { label: "Open DAEX", url: OPEN_WEB_APP_URL },
      secondary: { label: "Manage DAEX Cloud settings", url: OPEN_CLOUD_SETTINGS_URL },
    };
  }
  return {
    subject: `${label} was deleted after ${unusedFor} unused`,
    preheader: "DAEX saved its work first — your lane and chats are still waiting.",
    badge,
    rows: commonRows,
    text: [
      `DAEX Cloud deleted ${label.charAt(0).toLowerCase()}${label.slice(1)} after ${unusedFor} without use. DAEX saved its work first (nothing was pushed).${branch ? ` The lane uses branch ${branch}.` : ""} A new computer for the lane gets that work back, and you can download it in DAEX.`,
      laneKept ? "The lane and its chats stay. Your next message to the lane makes a new computer from the branch." : "",
    ].filter(Boolean).join("\n"),
    action: { label: "Open DAEX", url: OPEN_WEB_APP_URL },
    secondary: { label: "Manage DAEX Cloud settings", url: OPEN_CLOUD_SETTINGS_URL },
  };
}

/**
 * Sends one of the cleanup's emails. A failure is reported (Sentry, the log,
 * PostHog). Only a warning is tried again (`emailWarning`).
 */
async function sendStepEmail(
  env: CloudEnv,
  waitUntil: CloudWaitUntil,
  account: Pick<AccountRow, "user_id" | "plan" | "stripe_status" | "paid_plan" | "comp_plan">,
  computer: ComputerRow,
  kind: "warning" | "follow_up" | "held" | "deleted",
  email: IdleEmailDraft,
  now: number,
  idempotencyKey?: string,
  idleRetry = false,
): Promise<"sent" | "skipped" | "failed"> {
  // Never hammer Resend with idle-cleanup retries while a daily/monthly quota is spent or reserved for owner alerts.
  const hold = await nonCriticalEmailHold(env, `idle_${kind}`, now);
  if (hold) {
    logCloud("cloud.idle_cleanup_email_held", { instanceId: computer.instance_id, emailKind: kind, ...hold });
    return "failed";
  }
  const failure = { event: "cloud.idle_cleanup_email_failed", meta: { instanceId: computer.instance_id, emailKind: kind } };
  const result = await sendCloudEmail(env, { userId: computer.user_id, ...email, kind: `idle_${kind}`, failure, ...(idempotencyKey ? { idempotencyKey, idleRetry } : {}) }).catch((error: unknown) => {
    logCloud("cloud.idle_cleanup_email_threw", { instanceId: computer.instance_id, message: error instanceof Error ? error.message : "unknown" });
    return "failed" as const;
  });
  if (result === "failed") {
    await logStep(env, computer, "failed", `email_${kind}`, now);
    captureCloudIdleCleanup(env, waitUntil, account.user_id, { step: "failed", plan: planIdOf(account), ...(isCompAccount(account) ? { comp: true } : {}), reason: "email_failed" }, computer.instance_id, now);
  }
  return result;
}

/**
 * SQL: whether the computer row `alias` has a wake booked that is use to
 * come, so the idle cleanup leaves the computer alone: a timed one
 * (`cloud_wakes`) on a paid plan only (`timerIdle.ts`), or a pull request the
 * server watches (`cloud_pr_wakes`, sent again within
 * `CLOUD_PR_WAKE_MAX_AGE_MS`, as `prWakes.ts` drops an older one).
 * The cutoff is a whole number from `now`, written into the SQL so the
 * callers' binds stay as they are.
 */
const bookedWakeSql = (userCol: string, instanceCol: string, now: number): string => `(exists (select 1 from cloud_wakes tw where tw.user_id = ${userCol} and tw.instance_id = ${instanceCol} and ${paidIdleSql("tw.user_id")})
  or exists (select 1 from cloud_pr_wakes pw where pw.user_id = ${userCol} and pw.instance_id = ${instanceCol} and pw.pr_state = 'open'
    and pw.updated_at >= ${Math.trunc(now - CLOUD_PR_WAKE_MAX_AGE_MS)}))`;
const bookedWakeOf = (alias: string, now: number): string => bookedWakeSql(`${alias}.user_id`, `${alias}.instance_id`, now);

/**
 * The claim's guard: the row and the account still as the tick read them
 * (not used, kept, given hours back, or booked a wake since), so a
 * person who came back between the read and the claim gets no email and no
 * deadline.
 */
function stillIdleGuard(computer: ComputerRow, account: AccountRow, now: number): { sql: string; binds: unknown[] } {
  return {
    sql: `awake_since is null and last_awake_at is ? and idle_kept_at is ? and ${timerIdleSql("cloud_computers")} is ?
      and not ${bookedWakeOf("cloud_computers", now)}
      and coalesce((select hours_restored_at from cloud_accounts a where a.user_id = cloud_computers.user_id), 0) = ?`,
    binds: [computer.last_awake_at ?? null, computer.idle_kept_at ?? null, computer.timer_idle_since ?? null, account.hours_restored_at ?? 0],
  };
}

/** The first warning, claimed with the row as it was read so overlapping ticks send it once. Whether this call claimed it. */
async function warn(env: CloudEnv, waitUntil: CloudWaitUntil, account: AccountRow, computer: ComputerRow, state: IdleState, now: number): Promise<boolean> {
  // The full lead, even when this tick is late: the person always has the rule's warning time.
  const deletesAt = Math.max(state.deletesAt, now + state.rule.leadMs);
  const guard = stillIdleGuard(computer, account, now);
  const [claimed] = await env.DB.batch([
    env.DB.prepare(`
      update cloud_computers set idle_warned_at = ?, idle_deletes_at = ?, idle_emailed_at = null, idle_held_at = null, idle_held_reason = null,
        idle_held_count = null, idle_failed_at = null, idle_failed_count = null
      where instance_id = ? and deleted_at is null and idle_warned_at is ? and idle_deletes_at is ? and ${guard.sql}
    `).bind(now, deletesAt, computer.instance_id, computer.idle_warned_at ?? null, computer.idle_deletes_at ?? null, ...guard.binds),
    // The email's first try; it replaces what an earlier idle stretch left.
    env.DB.prepare(`
      insert into cloud_idle_email_tries (instance_id, user_id, tried_at, tries)
      select instance_id, user_id, ?1, 1 from cloud_computers where instance_id = ?2 and idle_warned_at = ?1 and idle_emailed_at is null
      on conflict (instance_id) do update set tried_at = excluded.tried_at, tries = 1
    `).bind(now, computer.instance_id),
  ]);
  if ((claimed?.meta?.changes ?? 0) !== 1) return false;
  computer.idle_warned_at = now;
  computer.idle_deletes_at = deletesAt;
  computer.idle_emailed_at = null;
  logCloud("cloud.idle_cleanup_warned", { instanceId: computer.instance_id, deletesAt });
  await logStep(env, computer, "warned", state.rule.plan, now);
  captureCloudIdleCleanup(env, waitUntil, account.user_id, { step: "warned", plan: planIdOf(account), ...(isCompAccount(account) ? { comp: true } : {}), disk: cloudDiskBucket(computer.disk_gb) }, computer.instance_id, now);
  // The warning shows in ADE from here, whatever the email does.
  await sendWarning(env, waitUntil, account, computer, { ...state, deletesAt }, now);
  return true;
}

/** This tick holds the claim on the computer's warning email: binds the tick's time. */
const EMAIL_CLAIMED_SQL = "exists (select 1 from cloud_idle_email_tries t where t.instance_id = cloud_computers.instance_id and t.tried_at = ?)";

/**
 * A best-effort follow-up or retry of a warning email before `state.deletesAt`.
 * Email delivery never shifts `idle_deletes_at` and never delays deletion: the
 * in-app warning (`idle_warned_at` / `idle_deletes_at`) is always authoritative.
 */
async function emailAgain(env: CloudEnv, waitUntil: CloudWaitUntil, account: AccountRow, computer: ComputerRow, state: IdleState, now: number): Promise<boolean> {
  if (now >= state.deletesAt) return false;
  const guard = stillIdleGuard(computer, account, now);
  const claimed = await env.DB.prepare(`
    insert into cloud_idle_email_tries (instance_id, user_id, tried_at, tries)
    select instance_id, user_id, ?, 1 from cloud_computers
    where instance_id = ? and deleted_at is null and idle_emailed_at is ? and idle_warned_at is ? and ${guard.sql}
    on conflict (instance_id) do update set tried_at = excluded.tried_at, tries = tries + 1 where tried_at is ?
  `).bind(now, computer.instance_id, computer.idle_emailed_at ?? null, computer.idle_warned_at ?? null, ...guard.binds, computer.idle_email_try?.tried_at ?? null).run();
  if ((claimed?.meta?.changes ?? 0) !== 1) return false;
  if (!await sendWarning(env, waitUntil, account, computer, state, now)) return true;
  await logStep(env, computer, "emailed", null, now);
  captureCloudIdleCleanup(env, waitUntil, account.user_id, { step: "emailed", plan: planIdOf(account), ...(isCompAccount(account) ? { comp: true } : {}) }, computer.instance_id, now);
  return true;
}

/**
 * Sends the best-effort warning email this tick claimed, and records `idle_emailed_at`
 * when delivered (or when the account has no email address). One idempotency key per
 * email keeps retries from duplicating deliveries; failures never postpone deletion.
 */
async function sendWarning(env: CloudEnv, waitUntil: CloudWaitUntil, account: AccountRow, computer: ComputerRow, state: IdleState, now: number): Promise<boolean> {
  const first = computer.idle_emailed_at == null;
  await withBorrowerTitle(env, computer);
  const key = `idle-${computer.instance_id}-${computer.idle_warned_at}-${computer.idle_emailed_at ?? 0}`;
  // A new warning replaces any attempt from a previous idle period.
  const retry = !state.needsWarning && computer.idle_email_try != null;
  const result = await sendStepEmail(env, waitUntil, account, computer, first ? "warning" : "follow_up", idleWarningEmail(computer, state, now), now, key, retry);
  if (result === "failed") return false;
  await env.DB.batch([
    env.DB.prepare(`update cloud_computers set idle_emailed_at = ? where instance_id = ? and idle_warned_at is ? and ${EMAIL_CLAIMED_SQL}`)
      .bind(now, computer.instance_id, computer.idle_warned_at ?? null, now),
    env.DB.prepare("delete from cloud_idle_email_tries where instance_id = ? and tried_at = ?").bind(computer.instance_id, now),
  ]);
  return true;
}

/**
 * "Keep it": the idle clock restarts now, with no wake and no hours. Clears
 * the warning and a kept-after-a-failed-save state; a save already running
 * sees it before its delete and stops.
 */
export async function keepIdleComputer(env: CloudEnv, waitUntil: CloudWaitUntil, account: AccountRow, computer: ComputerRow, now: number): Promise<boolean> {
  const warned = computer.idle_warned_at != null || computer.idle_held_at != null;
  // A run that already claimed the delete wins: Keep it is refused, never answered and then ignored.
  const kept = await env.DB.prepare(`
    update cloud_computers set idle_kept_at = ?, idle_warned_at = null, idle_deletes_at = null, idle_emailed_at = null, idle_held_at = null, idle_held_reason = null,
      idle_held_count = null, idle_failed_at = null, idle_failed_count = null
    where instance_id = ? and deleted_at is null and ${NOT_DELETING_SQL}
  `).bind(now, computer.instance_id, now - CLAIM_STALE_MS).run();
  if ((kept.meta?.changes ?? 0) !== 1) {
    logCloud("cloud.idle_cleanup_keep_too_late", { instanceId: computer.instance_id });
    return false;
  }
  logCloud("cloud.idle_cleanup_kept", { instanceId: computer.instance_id, how: "button", warned });
  await logStep(env, computer, "kept", "button", now);
  captureCloudIdleCleanup(env, waitUntil, account.user_id, { step: "kept", plan: planIdOf(account), ...(isCompAccount(account) ? { comp: true } : {}), how: "button" }, computer.instance_id, now);
  return true;
}

/**
 * Real use while a save-and-delete runs (`idle_claimed_at`): the person
 * started the computer, ran a command on it, or signed in on it. This moves
 * `last_awake_at`, which calls the delete off (`cameBack`); a start also
 * clears the backups it rested with (`backup_rest_at`), so the delete claim
 * fails too. Outside a run it only ends a clock kept from before a timer's
 * wake (`timerIdle.ts`; `person: false` for a report that no person is behind):
 * the status change of a wake already counts. Called before the person's
 * request runs. `deleting`: the run already claimed the delete, so the
 * request must not go on. `unrecorded`: the write failed while a run holds
 * the computer, so the run can't see this use; the request must not go on
 * either. `unmarked`: it failed with no run, so a kept clock may still count
 * from before this use; a person's request goes on, their computer's report
 * of the use is sent again (`handleComputerUse`).
 */
export async function recordIdleUse(env: CloudEnv, computer: Pick<ComputerRow, "instance_id" | "idle_claimed_at">, now: number, person = true): Promise<"ok" | "deleting" | "unrecorded" | "unmarked"> {
  const instanceId = computer.instance_id;
  try {
    const [marked, checked] = await env.DB.batch([
      env.DB.prepare(`update cloud_computers set last_awake_at = ? where instance_id = ? and deleted_at is null and idle_claimed_at is not null and ${NOT_DELETING_SQL}`)
        .bind(now, instanceId, now - CLAIM_STALE_MS),
      env.DB.prepare("select idle_deleting_at, mac_delete_after_save_at from cloud_computers where instance_id = ? and deleted_at is null")
        .bind(instanceId),
      ...(person ? [usedStatement(env, instanceId)] : []),
    ]);
    if ((marked?.meta?.changes ?? 0) > 0) {
      logCloud("cloud.idle_cleanup_used_during_save", { instanceId });
      return "ok";
    }
    return isDeleting(checked?.results?.[0] as Pick<ComputerRow, "idle_deleting_at" | "mac_delete_after_save_at"> | undefined, now) ? "deleting" : "ok";
  } catch (error) {
    reportCloudFailure("cloud.idle_cleanup_use_mark_failed", { instanceId, message: error instanceof Error ? error.message : "unknown" });
    // Whether a run holds the computer: read again, or the request's own read when that fails too.
    const claimedAt = await env.DB.prepare("select idle_claimed_at from cloud_computers where instance_id = ?").bind(instanceId)
      .first<Pick<ComputerRow, "idle_claimed_at">>()
      .then((row) => row?.idle_claimed_at ?? null, () => computer.idle_claimed_at ?? null);
    if (claimedAt != null && claimedAt >= now - CLAIM_STALE_MS) return "unrecorded";
    return person ? "unmarked" : "ok";
  }
}

/**
 * A warning or a kept state the person moved past (they used the computer,
 * hours came back, or it booked a wake that counts as use) is cleared, and counted as
 * kept. Free wakes don't move `last_awake_at`, so a save in flight never
 * clears its own warning.
 */
async function clearMovedPast(env: CloudEnv, waitUntil: CloudWaitUntil, now: number): Promise<void> {
  const rows = (await env.DB.prepare(`
    select c.instance_id, c.user_id, c.idle_warned_at, c.idle_held_at, a.plan, a.stripe_status, a.paid_plan, a.comp_plan,
      case when ${lastUseSql("c")} > coalesce(c.idle_warned_at, c.idle_held_at) then 'used'
        when coalesce(a.hours_restored_at, 0) > coalesce(c.idle_warned_at, c.idle_held_at) then 'hours_back'
        else 'scheduled' end as how
    from cloud_computers c join cloud_accounts a on a.user_id = c.user_id
    where c.deleted_at is null and (c.idle_warned_at is not null or c.idle_held_at is not null)
      and (c.idle_claimed_at is null or c.idle_claimed_at < ?)
      and (${lastUseSql("c")} > coalesce(c.idle_warned_at, c.idle_held_at)
        or coalesce(a.hours_restored_at, 0) > coalesce(c.idle_warned_at, c.idle_held_at)
        or ${bookedWakeOf("c", now)})
  `).bind(now - CLAIM_STALE_MS).all<{ instance_id: string; user_id: string; idle_warned_at: number | null; idle_held_at: number | null; plan: "free" | "paid"; stripe_status: string | null; paid_plan: AccountRow["paid_plan"]; comp_plan: string | null; how: "used" | "hours_back" | "scheduled" }>()).results ?? [];
  for (const row of rows) {
    // Still moved past at the write: a list sent meanwhile that drops its last pull request (`PUT []`) keeps the warning.
    const cleared = await env.DB.prepare(`
      update cloud_computers set idle_warned_at = null, idle_deletes_at = null, idle_emailed_at = null, idle_held_at = null, idle_held_reason = null,
        idle_held_count = null, idle_failed_at = null, idle_failed_count = null
      where instance_id = ? and deleted_at is null and idle_warned_at is ? and idle_held_at is ?
        and (${lastUseSql("cloud_computers")} > coalesce(idle_warned_at, idle_held_at)
          or coalesce((select hours_restored_at from cloud_accounts a where a.user_id = cloud_computers.user_id), 0) > coalesce(idle_warned_at, idle_held_at)
          or ${bookedWakeOf("cloud_computers", now)})
    `).bind(row.instance_id, row.idle_warned_at, row.idle_held_at).run();
    if ((cleared.meta?.changes ?? 0) !== 1) continue;
    logCloud("cloud.idle_cleanup_kept", { instanceId: row.instance_id, how: row.how });
    await logStep(env, row, "kept", row.how, now);
    captureCloudIdleCleanup(env, waitUntil, row.user_id, { step: "kept", plan: planIdOf(row), ...(isCompAccount(row) ? { comp: true } : {}), how: row.how }, row.instance_id, now);
  }
}

/**
 * From the minute cron: clears warnings the person moved past, sends the
 * warnings and follow-ups due, and starts up to `SAVES_PER_TICK` saves of
 * computers whose time came (a slot counts only once its claim is taken and
 * the save is still due). With no idle computer, two indexed reads.
 */
export async function runIdleCleanup(env: CloudEnv, provider: CloudProvider, now = Date.now(), waitUntil?: CloudWaitUntil): Promise<void> {
  await clearMovedPast(env, waitUntil, now);
  // A computer with a wake booked that counts as use is in use until it fires. One with a delete on its way may be
  // gone already, only its row still open: it gets no warning and no second delete.
  const candidates = ((await env.DB.prepare(`
    select * from cloud_computers c
    where c.deleted_at is null and c.awake_since is null and ${lastUseSql("c")} <= ?
      and not ${bookedWakeOf("c", now)} and ${notDeletingSql("c")}
  `).bind(now - MIN_IDLE_TO_WARN_MS, deleteClaimCutoff(now)).all<ComputerRow>()).results ?? []).filter((computer) => !isPendingId(computer.instance_id));
  if (candidates.length === 0) return;
  // A scout's computer is named as one in its emails (`labelOf`), and one only timers woke has its clock from before them.
  await Promise.all([withBotLinks(env, candidates), withEventWakes(env, candidates, now), withEmailTries(env, candidates), withTimerIdle(env, candidates)]);
  const byUser = groupByUser(candidates);
  const userIds = JSON.stringify([...byUser.keys()]);
  const [accounts, owned] = await Promise.all([
    // An account the owner blocked is left as it is: a save would wake its stopped computers.
    env.DB.prepare(`select * from cloud_accounts where deleted_at is null and user_id in (select value from json_each(?)) and ${notBlockedSql("cloud_accounts.user_id")}`)
      .bind(userIds).all<AccountRow>(),
    env.DB.prepare("select * from cloud_computers where deleted_at is null and user_id in (select value from json_each(?))").bind(userIds).all<ComputerRow>(),
  ]);
  const accountRows = accounts.results ?? [];
  const ownedRows = owned.results ?? [];
  await Promise.all([
    hydrateUpstreamCredits(env, accountRows),
    withBotLinks(env, ownedRows),
  ]);
  const ownedBy = groupByUser(ownedRows);
  // A server move waiting on its old computer (`timing: "idle"`) hasn't made the new one yet, so no row says `moving_from`.
  const inJobs = await computersInJobs(env);
  let budget = SAVES_PER_TICK;
  let warnings = WARNINGS_PER_TICK;
  const runs: Promise<void>[] = [];
  // Process Paid accounts ahead of Free so Paid warnings always get first priority on Resend's daily quota.
  const orderedAccounts = [...accountRows].sort((a, b) => Number(idlePlanOf(a) === "free") - Number(idlePlanOf(b) === "free"));
  for (const account of orderedAccounts) {
    try {
      const all = ownedBy.get(account.user_id) ?? [];
      const liveUsed = liveUsedMilli(account, all, now);
      const movingSources = movingSourcesOf(all);
      for (const computer of byUser.get(account.user_id) ?? []) {
        // A move or an update in flight changes which computer holds the lane: wait it out (both ends of a move).
        if (inMoveOrUpdate(computer, movingSources) || inJobs.has(computer.instance_id)) continue;
        const state = idleStateOf(computer, account, liveUsed, now);
        if (!state) continue;
        if (state.needsWarning || state.needsEmail) {
          const send = state.needsWarning ? warn : emailAgain;
          if (warnings > 0 && await send(env, waitUntil, account, computer, state, now)) warnings -= 1;
        }
        else if (state.saveDue && budget > 0) {
          const fresh = await claimSave(env, computer.instance_id, now);
          if (!fresh) continue;
          budget -= 1;
          runs.push(saveAndDelete(env, provider, waitUntil, fresh, now));
        }
      }
    } catch (error) {
      reportCloudFailure("cloud.idle_cleanup_account_failed", { userId: account.user_id, message: error instanceof Error ? error.message : "unknown" });
    }
  }
  await Promise.all(runs);
}

type Fresh = { computer: ComputerRow; account: AccountRow; state: IdleState };

/** The computers a move is copying from (another row's `moving_from`), as `planCleanup.ts` `pickable` reads them. */
const movingSourcesOf = (computers: Pick<ComputerRow, "moving_from">[]): Set<string> =>
  new Set(computers.map((computer) => computer.moving_from).filter((id): id is string => id != null));

/** A move's new computer, its source, or a computer mid-update or mid-rollback: the cleanup leaves it alone. */
const inMoveOrUpdate = (computer: ComputerRow, movingSources: Set<string>): boolean =>
  computer.moving_from != null || movingSources.has(computer.instance_id) || isUpdateOrRollbackInFlight(computer);

/**
 * Whether the computer has a wake booked that counts as use: on a paid plan a timed wake-up (a chat's scheduled
 * wake-up, an automation's schedule), on any an open pull request the server watches
 * for it (`prWakes.ts`, dropped after a month without a rest that sends it again).
 */
async function hasBookedWake(env: CloudEnv, computer: Pick<ComputerRow, "instance_id" | "user_id">, now: number): Promise<boolean> {
  const row = await env.DB.prepare(`select 1 as n where ${bookedWakeSql("?1", "?2", now)}`)
    .bind(computer.user_id, computer.instance_id).first<{ n: number }>();
  return row != null;
}

/** The computer and its account read again, when its save is still due: the tick's read can be a minute old. */
async function freshDue(env: CloudEnv, instanceId: string, now: number): Promise<Fresh | null> {
  const computer = await withBotLink(env, await env.DB.prepare("select * from cloud_computers where instance_id = ? and deleted_at is null").bind(instanceId).first<ComputerRow>());
  if (!computer || await isCloudBlocked(env, computer.user_id)) return null;
  await withTimerIdle(env, [computer]);
  const [account, owned, scheduled] = await Promise.all([
    env.DB.prepare("select * from cloud_accounts where user_id = ? and deleted_at is null").bind(computer.user_id).first<AccountRow>(),
    env.DB.prepare("select * from cloud_computers where user_id = ? and deleted_at is null").bind(computer.user_id).all<ComputerRow>(),
    hasBookedWake(env, computer, now),
  ]);
  if (!account) return null;
  const ownedRows = owned.results ?? [];
  await Promise.all([
    hydrateUpstreamCredits(env, [account]),
    withBotLinks(env, ownedRows),
    withEventWakes(env, [computer], now),
  ]);
  // A move, a copy, a free or a resize may have begun since the tick read them.
  if (isDeleting(computer, now)) return null;
  if (computer.disk_reserved_at != null || inMoveOrUpdate(computer, movingSourcesOf(ownedRows)) || await computerJobBusy(env, instanceId)) return null;
  const state = idleStateOf(computer, account, liveUsedMilli(account, ownedRows, now), now, scheduled);
  if (!state?.saveDue) return null;
  return { computer, account, state };
}

const unclaimSave = (env: CloudEnv, instanceId: string, now: number): Promise<unknown> =>
  env.DB.prepare("update cloud_computers set idle_claimed_at = null where instance_id = ? and idle_claimed_at = ?").bind(instanceId, now).run()
    .catch((error: unknown) => reportCloudFailure("cloud.idle_cleanup_unclaim_failed", { instanceId, message: error instanceof Error ? error.message : "unknown" }));

/** The save-and-delete's claim, so overlapping ticks run it once, and the row read again; null (claim given back) when it isn't due after all. */
async function claimSave(env: CloudEnv, instanceId: string, now: number): Promise<Fresh | null> {
  const claimed = await env.DB.prepare(`
    update cloud_computers set idle_claimed_at = ?
    where instance_id = ? and deleted_at is null and (idle_claimed_at is null or idle_claimed_at < ?) and ${NOT_DELETING_SQL}
  `).bind(now, instanceId, now - CLAIM_STALE_MS, deleteClaimCutoff(now)).run();
  if ((claimed.meta?.changes ?? 0) !== 1) return null;
  try {
    // Never woken for nothing.
    const fresh = await freshDue(env, instanceId, now);
    if (fresh) return fresh;
  } catch (error) {
    reportCloudFailure("cloud.idle_cleanup_fresh_read_failed", { instanceId, message: error instanceof Error ? error.message : "unknown" });
  }
  await unclaimSave(env, instanceId, now);
  return null;
}

type CameBack = "used" | "kept" | "hours_back" | "scheduled" | "deleted";

/**
 * Whether the person came back while the run read the computer, and how:
 * used it (a start, command or sign-in moves `last_awake_at`), pressed Keep
 * it, got hours back, booked a timed wake-up, or deleted it.
 */
async function cameBack(env: CloudEnv, fresh: Fresh, now: number): Promise<CameBack | null> {
  const [row, account, scheduled] = await Promise.all([
    env.DB.prepare(`select last_awake_at, last_active_at, idle_claimed_at, idle_kept_at, deleted_at, ${timerIdleSql("cloud_computers")} as timer_idle_since from cloud_computers where instance_id = ?`).bind(fresh.computer.instance_id)
      .first<Pick<ComputerRow, "last_awake_at" | "last_active_at" | "idle_claimed_at" | "idle_kept_at" | "deleted_at" | "timer_idle_since">>(),
    env.DB.prepare("select hours_restored_at, deleted_at from cloud_accounts where user_id = ?").bind(fresh.account.user_id)
      .first<Pick<AccountRow, "hours_restored_at" | "deleted_at">>(),
    hasBookedWake(env, fresh.computer, now),
  ]);
  if (!row || row.deleted_at != null || !account || account.deleted_at != null) return "deleted";
  if ((row.last_awake_at ?? null) !== (fresh.computer.last_awake_at ?? null) || (row.timer_idle_since ?? null) !== (fresh.computer.timer_idle_since ?? null)) return "used";
  // The computer's own report of work (`POST .../use`, its idle step) after the save started is use too.
  if (row.last_active_at != null && row.idle_claimed_at != null && row.last_active_at > row.idle_claimed_at) return "used";
  if ((row.idle_kept_at ?? null) !== (fresh.computer.idle_kept_at ?? null)) return "kept";
  if ((account.hours_restored_at ?? null) !== (fresh.account.hours_restored_at ?? null)) return "hours_back";
  if (scheduled) return "scheduled";
  return null;
}

/**
 * The run's claim to delete: one write that holds only while the row and the
 * account still read as this run read them (not used, kept, given hours back,
 * or booked a timed wake since), no move, resize, update or other job works on it,
 * and the run still holds the save. The same
 * facts `cameBack` reads, closed in one statement so nothing slips between.
 * One due sooner for its disk also has no event that can wake it, which would
 * give it back its plan's days.
 */
async function claimDelete(env: CloudEnv, fresh: Fresh, now: number, freeHardDelete = false): Promise<boolean> {
  const { computer, account, state } = fresh;
  if (!state.announced || computer.idle_warned_at == null || computer.idle_deletes_at == null || now < computer.idle_deletes_at) return false;
  if (freeHardDelete) {
    if (state.rule.plan !== "free" || account.plan !== "free" || isCompAccount(account)) return false;
  } else if (computer.backup_rest_at == null || computer.backup_report_state !== "current") {
    return false;
  }
  const backupClause = freeHardDelete ? "" : "and backup_rest_at = ? and backup_report_state = 'current'";
  const backupBinds = freeHardDelete ? [] : [computer.backup_rest_at];
  const planClause = freeHardDelete ? "and a.plan = 'free' and a.comp_plan is null" : "and a.plan = ? and a.comp_plan is ?";
  const planBinds = freeHardDelete ? [] : [account.plan, account.comp_plan ?? null];
  const claimed = await env.DB.prepare(`
    update cloud_computers set idle_deleting_at = ?
    where instance_id = ? and deleted_at is null and idle_claimed_at = ? and disk_reserved_at is null and ${NOT_DELETING_SQL} and ${notUpdatingSql("cloud_computers")} and ${notInJobSql("cloud_computers")}
      and (coalesce(provider, '') <> 'nomac' or ((mac_start_token is null or (mac_start_token <> ? and cast(mac_start_token as integer) > 0 and cast(mac_start_token as integer) <= ?)) and mac_session_id is null and coalesce(mac_state, 'stopped') = 'stopped'))
      and last_awake_at is ? and idle_kept_at is ? and ${timerIdleSql("cloud_computers")} is ?
      and (last_active_at is null or last_active_at <= idle_claimed_at)
      ${backupClause}
      and idle_warned_at is not null and idle_deletes_at is not null and idle_deletes_at <= ?
      and not ${bookedWakeOf("cloud_computers", now)}${state.rule.usualDays != null ? ` and not ${eventWakeSql("cloud_computers.instance_id", now)}` : ""}
      and exists (select 1 from cloud_accounts a where a.user_id = cloud_computers.user_id and a.deleted_at is null and a.hours_restored_at is ? ${planClause})
  `).bind(
    now, computer.instance_id, now, now - CLAIM_STALE_MS,
    MAC_START_HELD, now - MAC_START_CLAIM_MS,
    computer.last_awake_at ?? null, computer.idle_kept_at ?? null, computer.timer_idle_since ?? null,
    ...backupBinds,
    now,
    account.hours_restored_at ?? null,
    ...planBinds,
  ).run();
  return (claimed.meta?.changes ?? 0) === 1;
}

/**
 * A run that failed outside the save (a refused delete, a throw): marked, so
 * the next tick doesn't redo the whole save at once. Tried again after
 * 1, 2, 4 ... hours (at most a day).
 */
async function markFailed(env: CloudEnv, waitUntil: CloudWaitUntil, fresh: Fresh, code: "delete_failed" | "run_failed", now: number): Promise<void> {
  const { computer, account, state } = fresh;
  try {
    await env.DB.prepare(`
      update cloud_computers set idle_failed_at = ?,
        idle_failed_count = case when idle_failed_at is not null and idle_failed_at >= ? then coalesce(idle_failed_count, 0) + 1 else 1 end
      where instance_id = ? and deleted_at is null
    `).bind(now, state.since, computer.instance_id).run();
  } catch (error) {
    reportCloudFailure("cloud.idle_cleanup_mark_failed_failed", { instanceId: computer.instance_id, message: error instanceof Error ? error.message : "unknown" });
  }
  await logStep(env, computer, "failed", code, now);
  captureCloudIdleCleanup(env, waitUntil, account.user_id, { step: "failed", plan: planIdOf(account), ...(isCompAccount(account) ? { comp: true } : {}), reason: code }, computer.instance_id, now);
}

/** One computer, already claimed: deleted with its lane kept when it rests with every lane saved; on Paid kept with the reason when unsaved, on Free deleted once its 3-day (2-day >40 GB) deadline elapses. Never woken. */
async function saveAndDelete(env: CloudEnv, provider: CloudProvider, waitUntil: CloudWaitUntil, fresh: Fresh, now: number): Promise<void> {
  const { computer, account } = fresh;
  let deleted = false;
  try {
    const comp = isCompAccount(account);
    const plan = planIdOf(account);
    // Only for the words to the person, and the gate reads it again: it rests (`stateOf`), and never wakes for a save.
    const work = await lastSave(env, computer.instance_id, { chats: true, restingOnly: true, idleCheckAt: now });
    const freeHardDelete = !work.ok && fresh.state.rule.plan === "free";
    if (!work.ok && !freeHardDelete) {
      captureCloudWork(env, computer, "free", "held", workRefusal(work.code), now);
      await hold(env, waitUntil, fresh, work, now);
      return;
    }
    if (work.ok) {
      await logStep(env, computer, "saved", null, now);
      captureCloudIdleCleanup(env, waitUntil, account.user_id, { step: "saved", plan, ...(comp ? { comp: true } : {}) }, computer.instance_id, now);
    } else {
      logCloud("cloud.idle_cleanup_free_hard_delete", { instanceId: computer.instance_id, saveRefusal: work.code });
    }
    const back = await cameBack(env, fresh, now);
    if (back) {
      logCloud("cloud.idle_cleanup_came_back", { instanceId: computer.instance_id, how: back });
      return;
    }
    // The delete is claimed in one write, only while nobody came back and the in-app warning deadline stands:
    // a Keep it or a use after this is refused, one before it calls the delete off.
    if (!(await claimDelete(env, fresh, now, freeHardDelete))) {
      logCloud("cloud.idle_cleanup_came_back", { instanceId: computer.instance_id, how: "at_delete" });
      return;
    }
    let gone: Awaited<ReturnType<typeof deleteThroughGate>>;
    try {
      const isFreePlan = fresh.state.rule.plan === "free";
      gone = await deleteThroughGate(
        env,
        provider,
        computer,
        { who: "system", reason: "idle_cleanup", powerReason: `idle_cleanup_day_${fresh.state.rule.days}` },
        {
          ask: work.ok
            ? { at: now, heldByCaller: true, save: "rest", restedAt: work.restedAt, ...(isFreePlan ? { freeIdleExpired: true } : {}) }
            : { at: now, heldByCaller: true, save: "none", freeIdleExpired: true },
          keepLane: { reason: "idle_cleanup" },
        },
      );
      if (!gone.ok) {
        logCloud("cloud.idle_cleanup_came_back", { instanceId: computer.instance_id, how: gone.code });
        return;
      }
    } catch (error) {
      // Its work is saved (or Free deadline reached); the delete is tried again after a wait, never every minute.
      reportCloudFailure("cloud.idle_cleanup_delete_failed", { instanceId: computer.instance_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
      await markFailed(env, waitUntil, fresh, "delete_failed", now);
      return;
    }
    deleted = true;
    if (gone.proof === "gone") {
      // Deleted before: nobody hears that this cleanup did it.
      logCloud("cloud.idle_cleanup_already_gone", { instanceId: computer.instance_id });
      return;
    }
    const { lane, laneKept } = gone;
    const fellBackToFreeProof = gone.proof === "free_idle_expired";
    const emailSaveStatus: "verified" | "backup_unverified" | "incomplete" = !fellBackToFreeProof
      ? "verified"
      : work.ok
        ? "backup_unverified"
        : "incomplete";
    const stepDetail = !work.ok
      ? "free_unsaved"
      : fellBackToFreeProof
        ? "free_unverified"
        : laneKept
          ? "lane_kept"
          : null;
    logCloud("cloud.idle_cleanup_deleted", { instanceId: computer.instance_id, keptLane: laneKept, ...(fellBackToFreeProof ? { freeHardDelete: true, saveRefusal: work.ok ? "rested_save_unverified" : work.code } : {}) });
    await logStep(env, computer, "deleted", stepDetail, now);
    captureCloudIdleCleanup(env, waitUntil, account.user_id, {
      step: "deleted",
      plan,
      ...(comp ? { comp: true } : {}),
      disk: cloudDiskBucket(computer.disk_gb),
      ...(!work.ok ? { reason: "free_hard_delete_after_save_failed" } : {}),
    }, computer.instance_id, now);
    const size = cloudSizeFor(computer.type, computer.cpu, computer.memory_gb);
    captureCloudAction(env, waitUntil, account.user_id, { action: "delete", plan, ...(comp ? { comp: true } : {}), origin: "system", tier: tierOf(size) }, computer.instance_id, now);
    await withBorrowerTitle(env, computer);
    await sendStepEmail(env, waitUntil, account, computer, "deleted", idleDeletedEmail(computer, lane.branch, laneKept, now - fresh.state.since, emailSaveStatus), now);
  } catch (error) {
    reportCloudFailure("cloud.idle_cleanup_run_failed", { instanceId: computer.instance_id, message: error instanceof Error ? error.message : "unknown" });
    if (!deleted) {
      await unclaimComputerDelete(env, computer.instance_id, now);
      await markFailed(env, waitUntil, fresh, "run_failed", now);
    }
  } finally {
    await unclaimSave(env, computer.instance_id, now);
  }
}

/**
 * A lane's work isn't saved: the computer stays as it is (never woken), and
 * the person is told why and what to do. Each read in a row that finds it not
 * saved doubles the wait before the next (1, 2, 4 ... days, at most 14). The email goes on the first failure
 * only; a retry that fails again just updates the reason and the next try.
 */
async function hold(env: CloudEnv, waitUntil: CloudWaitUntil, fresh: Fresh, { reason, code, diagnostic }: SaveRefusal, now: number): Promise<void> {
  const { computer, account, state } = fresh;
  const first = state.held == null;
  const count = (state.held?.count ?? 0) + 1;
  await env.DB.prepare(`
    update cloud_computers set idle_held_at = ?, idle_held_reason = ?, idle_held_count = ?, idle_failed_at = null, idle_failed_count = null
    where instance_id = ? and deleted_at is null
  `).bind(now, reason.slice(0, 300), count, computer.instance_id).run();
  const retryAt = now + backoffMs(HELD_RETRY_MS, HELD_RETRY_MAX_MS, count);
  // A lane's computer that never reported a save rested before its ADE saved lane
  // work: nothing failed, the owner's daily report counts it, and it waits for
  // its next rest without an email. A borrowed one has no lane whose next message
  // wakes it, and a sleep the server made (no check-in, no sign-in) leaves no
  // report either: its person is told once, or it holds a place for good.
  // Nor did it when an older DAEX saved it, which never says that it has the files git ignores.
  const untold = (code === BACKUP_NEVER_SAVED_CODE || reason === CLOUD_SAVE_FILES_LEFT_SENTENCE) && !computer.runner_chat_id;
  if (BACKUP_STATE_CODES.has(code)) {
    // Expected backup-state hold (`backup_not_current` / `backup_never_saved`): the guard
    // held deletion safely; keep the structured log and drop the noisy Sentry alert.
    logCloud("cloud.idle_cleanup_held", {
      instanceId: computer.instance_id, code, first, count, platform: workPlatform(computer), phase: first ? "initial" : "retry", ...diagnostic,
    });
  } else {
    // Operational failure before delete: worth a Sentry alert.
    reportCloudFailure("cloud.idle_cleanup_save_failed", { instanceId: computer.instance_id, code, first, count });
  }
  await logStep(env, computer, "push_refused", code, now);
  captureCloudIdleCleanup(env, waitUntil, account.user_id, { step: "push_refused", plan: planIdOf(account), ...(isCompAccount(account) ? { comp: true } : {}), reason: code }, computer.instance_id, now);
  if (!first || untold) return;
  await withBorrowerTitle(env, computer);
  await sendStepEmail(env, waitUntil, account, computer, "held", idleHeldEmail(computer, reason, retryAt, now, state.rule), now);
}

export type IdleCleanupDayReport = {
  line: string;
  heldBacklog: number;
  heldDiskGb: number;
};

/** The owner's daily report data: what the idle cleanup did on `day`, and how many computers (and non-Mac GB) it keeps now because their save failed. */
export async function readIdleCleanupDayReport(env: CloudEnv, day: string): Promise<IdleCleanupDayReport> {
  const start = Date.parse(`${day}T00:00:00Z`);
  const [steps, held] = await Promise.all([
    env.DB.prepare("select step, count(*) as n from cloud_idle_cleanup_log where created_at >= ? and created_at < ? group by step")
      .bind(start, start + DAY).all<{ step: string; n: number }>(),
    env.DB.prepare(`
      select count(*) as n,
        coalesce(sum(case when type <> 'mac' then coalesce(disk_confirmed_gb, disk_gb) else 0 end), 0) as disk_gb
      from cloud_computers where deleted_at is null and idle_held_at is not null
    `).first<{ n: number; disk_gb: number }>(),
  ]);
  const count = new Map((steps.results ?? []).map((row) => [row.step, row.n]));
  const n = (step: string) => count.get(step) ?? 0;
  const heldBacklog = Number(held?.n ?? 0) || 0;
  const heldDiskGb = Number(held?.disk_gb ?? 0) || 0;
  return {
    line: `Idle cleanup: ${n("warned")} warned, ${n("emailed")} follow-up emails, ${n("saved")} saved, ${n("deleted")} deleted, ${n("push_refused")} not deleted because the save failed (${heldBacklog} kept now), ${n("kept")} kept by their owner, ${n("failed")} DAEX failures (an email or a delete; retried later).`,
    heldBacklog,
    heldDiskGb,
  };
}

/** The owner's daily report line: what the idle cleanup did on `day`, and how many computers it keeps now because their save failed. */
export async function idleCleanupReportLine(env: CloudEnv, day: string): Promise<string> {
  return (await readIdleCleanupDayReport(env, day)).line;
}
