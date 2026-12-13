import { createNudgeSchedule, type NudgeCounts, type NudgeShowing } from "./nudgePill";

/**
 * State and rules for the desktop "Star ADE on GitHub" sidebar pill. The
 * show / snooze / final-dismissal schedule is the one every sidebar nudge
 * shares (`nudgePill.ts`); a known star hides it for good.
 *
 * The prefs live in the account-synced user-preferences blob, so a snooze or a
 * known star follows the user to every machine. Every field only moves one way
 * (flags turn on, counters and timestamps grow), which is what lets
 * `mergeStarPillPrefs` combine two machines' copies without losing either's
 * progress.
 */

export const ADE_GITHUB_REPO_URL = "https://github.com/arul28/DAEX";

/** Completed agent turns required before the first showing. */
export const STAR_PILL_FIRST_AFTER_TURNS = 5;

/** Distinct calendar days with a completed agent turn required before the first showing. */
export const STAR_PILL_MIN_ACTIVE_DAYS = 2;

/** Suppress the star prompt for 24 hours after any user-facing error or failed turn. */
export const STAR_PILL_ERROR_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/** After the first dismissal the pill returns once this many completed turns later. */
export const STAR_PILL_SNOOZE_MESSAGES = 20;

/** The second dismissal is final. */
export const STAR_PILL_MAX_DISMISSALS = 2;

/** The GitHub star check runs at most this often. */
export const STAR_PILL_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * The star pill's schedule: first after 5 completed turns (and 2 active days,
 * with no recent errors), back 20 completed turns after the first dismissal,
 * gone after the second.
 */
export const STAR_PILL_SCHEDULE = createNudgeSchedule({
  snoozeMessages: STAR_PILL_SNOOZE_MESSAGES,
  maxDismissals: STAR_PILL_MAX_DISMISSALS,
  firstAfterMessages: STAR_PILL_FIRST_AFTER_TURNS,
});

const ERROR_COOLDOWN_STORAGE_KEY = "ade.starPill.lastErrorAt.v1";
let recentErrorAtMs: number | null = null;
let recentErrorLoaded = false;
const recentErrorListeners = new Set<() => void>();

function readRecentErrorAt(): number | null {
  if (recentErrorLoaded) return recentErrorAtMs;
  recentErrorLoaded = true;
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(ERROR_COOLDOWN_STORAGE_KEY);
    const parsed = raw ? Number(raw) : Number.NaN;
    recentErrorAtMs = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
  } catch {
    recentErrorAtMs = null;
  }
  return recentErrorAtMs;
}

/**
 * Records a user-facing error (RPC timeout, failed chat turn, error toast) so
 * the star prompt stays suppressed during `STAR_PILL_ERROR_COOLDOWN_MS`.
 * Local-only (not account-synced) with zero circular imports.
 */
export function recordStarPillRecentError(now = Date.now()): void {
  const stamp = Math.floor(now);
  if (!Number.isFinite(stamp) || stamp <= 0) return;
  const previous = readRecentErrorAt();
  if (previous != null && stamp <= previous) return;
  recentErrorAtMs = stamp;
  recentErrorLoaded = true;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(ERROR_COOLDOWN_STORAGE_KEY, String(stamp));
    } catch {
      // Storage disabled; in-memory cooldown still applies for this session.
    }
  }
  for (const listener of recentErrorListeners) listener();
}

export function subscribeStarPillRecentError(listener: () => void): () => void {
  recentErrorListeners.add(listener);
  return () => {
    recentErrorListeners.delete(listener);
  };
}

export function getStarPillRecentErrorAt(): number | null {
  return readRecentErrorAt();
}

export function resetStarPillRecentErrorForTests(): void {
  recentErrorAtMs = null;
  recentErrorLoaded = false;
  recentErrorListeners.clear();
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(ERROR_COOLDOWN_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}

export function starPillUtcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/**
 * The shared counters (`NudgeCounts`: completed turns while they can matter, so
 * not a usage total; dismissals; showings reported as `star_prompt_shown`,
 * once per account rather than per mount; the snooze), plus the star and
 * distinct active-day guard so the prompt never shows in a first session.
 */
export type StarPillPrefs = NudgeCounts & {
  /** The user is known to have starred the repo. The pill never returns. */
  starred: boolean;
  /** Epoch ms of the last GitHub star check; null before the first. */
  lastCheckedAt: number | null;
  /** Distinct UTC calendar days on which an agent turn completed (capped at `STAR_PILL_MIN_ACTIVE_DAYS`). */
  activeDays: number;
  /** Latest UTC day (`YYYY-MM-DD`) counted toward `activeDays`. */
  lastActiveDay: string | null;
};

export const DEFAULT_STAR_PILL_PREFS: StarPillPrefs = {
  messagesSent: 0,
  dismissCount: 0,
  shownReported: 0,
  snoozedUntilMessageCount: null,
  starred: false,
  lastCheckedAt: null,
  activeDays: 0,
  lastActiveDay: null,
};

function nonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

const UTC_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function validUtcDay(value: unknown): string | null {
  return typeof value === "string" && UTC_DAY_RE.test(value) ? value : null;
}

export function normalizeStarPillPrefs(value: unknown): StarPillPrefs {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ...DEFAULT_STAR_PILL_PREFS };
  const raw = value as Record<string, unknown>;
  // Copies written before the message-based snooze carry `hasSentMessage` and
  // a chat-count snooze. Read them as one sent message and one dismissal, so an
  // older machine's copy can neither re-show a dismissed pill early nor hide it.
  const messagesSent = Math.max(nonNegativeInt(raw.messagesSent) ?? 0, raw.hasSentMessage === true ? 1 : 0);
  const legacyDismissed = nonNegativeInt(raw.snoozedUntilThreadCount) != null;
  const dismissCount = Math.min(
    STAR_PILL_MAX_DISMISSALS,
    Math.max(nonNegativeInt(raw.dismissCount) ?? 0, legacyDismissed ? 1 : 0),
  );
  const snoozedUntilMessageCount = nonNegativeInt(raw.snoozedUntilMessageCount)
    ?? (legacyDismissed ? messagesSent + STAR_PILL_SNOOZE_MESSAGES : null);
  const lastActiveDay = validUtcDay(raw.lastActiveDay);
  const rawActiveDays = nonNegativeInt(raw.activeDays) ?? 0;
  const activeDays = Math.min(
    STAR_PILL_MIN_ACTIVE_DAYS,
    Math.max(rawActiveDays, lastActiveDay ? 1 : 0),
  );
  return {
    messagesSent,
    dismissCount,
    shownReported: Math.min(STAR_PILL_MAX_DISMISSALS, nonNegativeInt(raw.shownReported) ?? 0),
    snoozedUntilMessageCount,
    starred: raw.starred === true,
    lastCheckedAt: nonNegativeInt(raw.lastCheckedAt),
    activeDays,
    lastActiveDay,
  };
}

function maxNullable(left: number | null, right: number | null): number | null {
  if (left == null) return right;
  if (right == null) return left;
  return Math.max(left, right);
}

function maxDay(left: string | null, right: string | null): string | null {
  if (left == null) return right;
  if (right == null) return left;
  return left >= right ? left : right;
}

/**
 * Combine a remote copy with the local one. The account store is
 * last-writer-wins per key, so without this a machine that only bumped its
 * message counter would erase another machine's star or dismissal.
 */
export function mergeStarPillPrefs(local: StarPillPrefs, remote: unknown): StarPillPrefs {
  const incoming = normalizeStarPillPrefs(remote);
  let activeDays = Math.max(local.activeDays, incoming.activeDays);
  if (
    local.lastActiveDay
    && incoming.lastActiveDay
    && local.lastActiveDay !== incoming.lastActiveDay
    && activeDays < STAR_PILL_MIN_ACTIVE_DAYS
  ) {
    activeDays = Math.min(STAR_PILL_MIN_ACTIVE_DAYS, activeDays + 1);
  }
  return {
    messagesSent: Math.max(local.messagesSent, incoming.messagesSent),
    dismissCount: Math.max(local.dismissCount, incoming.dismissCount),
    shownReported: Math.max(local.shownReported, incoming.shownReported),
    snoozedUntilMessageCount: maxNullable(local.snoozedUntilMessageCount, incoming.snoozedUntilMessageCount),
    starred: local.starred || incoming.starred,
    lastCheckedAt: maxNullable(local.lastCheckedAt, incoming.lastCheckedAt),
    activeDays,
    lastActiveDay: maxDay(local.lastActiveDay, incoming.lastActiveDay),
  };
}

export function isStarPillInErrorCooldown(lastErrorAt: number | null, now = Date.now()): boolean {
  if (lastErrorAt == null) return false;
  const elapsed = now - lastErrorAt;
  return elapsed >= 0 && elapsed < STAR_PILL_ERROR_COOLDOWN_MS;
}

export function isStarPillVisible(
  prefs: StarPillPrefs,
  now = Date.now(),
  lastErrorAt: number | null = readRecentErrorAt(),
): boolean {
  if (prefs.starred) return false;
  if (prefs.activeDays < STAR_PILL_MIN_ACTIVE_DAYS) return false;
  if (isStarPillInErrorCooldown(lastErrorAt, now)) return false;
  return STAR_PILL_SCHEDULE.visible(prefs);
}

/**
 * Whether another completed agent turn can still change the pill. Past that
 * point the counters stay put, so ordinary chatting does not rewrite the
 * account-synced prefs on every turn.
 */
export function starPillCountsMessages(prefs: StarPillPrefs, now = Date.now()): boolean {
  if (prefs.starred) return false;
  if (STAR_PILL_SCHEDULE.countsMessages(prefs)) return true;
  if (prefs.dismissCount >= STAR_PILL_MAX_DISMISSALS) return false;
  return prefs.activeDays < STAR_PILL_MIN_ACTIVE_DAYS && prefs.lastActiveDay !== starPillUtcDay(now);
}

/** Advances the star pill's turn and distinct active-day counters after a successful turn. */
export function starPillRecordTurnCompleted(prefs: StarPillPrefs, now = Date.now()): StarPillPrefs {
  if (!starPillCountsMessages(prefs, now)) return prefs;
  const next = STAR_PILL_SCHEDULE.messageSent(prefs);
  const today = starPillUtcDay(now);
  if (next.activeDays < STAR_PILL_MIN_ACTIVE_DAYS && next.lastActiveDay !== today) {
    return {
      ...next,
      activeDays: Math.min(STAR_PILL_MIN_ACTIVE_DAYS, next.activeDays + 1),
      lastActiveDay: today,
    };
  }
  return next;
}

/** Which showing of the pill this is, for analytics. */
export function starPillShowing(prefs: StarPillPrefs): NudgeShowing {
  return STAR_PILL_SCHEDULE.showing(prefs);
}

export function isStarCheckDue(prefs: StarPillPrefs, now: number): boolean {
  if (prefs.lastCheckedAt == null) return true;
  const elapsed = now - prefs.lastCheckedAt;
  // A stamp from the future (another machine's skewed clock) must not park
  // the check indefinitely.
  return elapsed < 0 || elapsed >= STAR_PILL_CHECK_INTERVAL_MS;
}
