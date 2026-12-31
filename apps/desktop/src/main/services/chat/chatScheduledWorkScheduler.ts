import { nextCronFireAt as nextChatScheduledCronFireAt } from "../../../shared/chatScheduledWork";
import { isKnownTimeZone } from "../../../shared/timeZones";
import {
  AUTO_RESUME_SCHEDULED_WORK_SOURCE,
  UPDATE_RESUME_SCHEDULED_WORK_SOURCE,
} from "../../../shared/chatAutoResume";
import { BRAND } from "../../../shared/brand";
import { normalizeWakePurpose } from "../../../shared/leadOperationalState";
import { MADE_ELSEWHERE_OUTCOME_SUMMARY, type TimersStartedHere } from "./timersStartedHere";
import { readRecord } from "../../../shared/guards";

export { nextChatScheduledCronFireAt };

/**
 * Durable scheduled-work delivery for chat sessions.
 *
 * ADE state wins, SDK view is advisory: the mirrored ADE record is the source
 * of truth for delivery. Claude's in-process scheduler is only a latency
 * optimization, and its CronList view may drift after restarts or busy ticks.
 */

export type ChatScheduledWorkKind = "wakeup" | "cron" | "loop";

/**
 * Provenance tag for rows ADE created on the user's behalf. Untagged rows are
 * user- or agent-created and must never be swept by ADE's own housekeeping.
 */
export type ChatScheduledWorkSource =
  | typeof AUTO_RESUME_SCHEDULED_WORK_SOURCE
  | typeof UPDATE_RESUME_SCHEDULED_WORK_SOURCE;

const ADE_ARMED_CHAT_SCHEDULED_WORK_SOURCES: readonly ChatScheduledWorkSource[] = [
  AUTO_RESUME_SCHEDULED_WORK_SOURCE,
  UPDATE_RESUME_SCHEDULED_WORK_SOURCE,
];

/** Narrows an untrusted `source` to an ADE-owned tag, or drops it. */
function asAdeArmedChatScheduledWorkSource(
  value: unknown,
): ChatScheduledWorkSource | null {
  return typeof value === "string"
    && (ADE_ARMED_CHAT_SCHEDULED_WORK_SOURCES as readonly string[]).includes(value)
    ? value as ChatScheduledWorkSource
    : null;
}

/**
 * Why the scheduler paused a row on its own. `wake_chain`: the chat is a scout
 * whose unattended wake chain is paused; the row waits, with no timer, until
 * the person writes there.
 */
export type ChatScheduledWorkAutoPauseReason = "quota" | "unattended_cap" | "wake_chain";

/**
 * Runs in a row with nobody answering, per chat. Durable, so a brain restart
 * does not hand a forgotten loop a fresh budget. Only a person (a reply, Run
 * now, un-pausing a row) clears it.
 */
export type ChatScheduledWorkUnattendedLedger = {
  /** Unattended scheduled fires in the current streak. */
  fires: number;
  /** Of those, how many came back to back, each within `RAPID_UNATTENDED_FIRE_GAP_MS`. */
  rapidFires: number;
  lastFiredAt: number | null;
  /** Usage-limit auto-resumes armed since the person last spoke (the coordinator's counter). */
  autoResumes: number;
  /** Back-to-back auto-resume arms that hit a usage limit without a completed resumed turn. */
  autoResumeFailures?: number;
};

/**
 * A streak of unattended fires pauses the next one past these emergency fuses.
 * A gap of `UNATTENDED_STREAK_RESET_GAP_MS` between fires starts a new streak.
 * A recurring cron whose runs are at least `RAPID_UNATTENDED_FIRE_GAP_MS`
 * apart (5-minute, hourly, daily) is the person's own cadence: it never counts
 * toward `MAX_UNATTENDED_SCHEDULED_FIRES`, so it runs unobstructed. The rapid
 * cap still applies to any fire that comes less than 5 minutes after the last
 * one, and one-shot and self-rescheduling wakes (`wakeup`, `loop`) keep the
 * general cap, so a truly forgotten loop eventually pauses.
 */
export const MAX_UNATTENDED_SCHEDULED_FIRES = 120;
export const MAX_RAPID_UNATTENDED_SCHEDULED_FIRES = 30;
export const RAPID_UNATTENDED_FIRE_GAP_MS = 5 * 60_000;
export const UNATTENDED_STREAK_RESET_GAP_MS = 6 * 60 * 60_000;
/**
 * A cron whose chat refused this many runs in a row pauses. Nothing reached
 * the agent in any of them, so no turn can stop the cron, and a steady cron
 * is outside the caps above: it would try for good, and keep a cloud computer
 * awake for it. An hour of a 5-minute cron, twelve days of a daily one.
 */
export const MAX_REFUSED_CRON_RUNS = 12;
// Zen's free pool can recover on its own. After three empty, rate-limited
// turns, leave a gap between attempts without stopping a recurring job.
const ZEN_LIMIT_THRESHOLD = 3;
const ZEN_RETRY_GAP_MS = 30 * 60_000;
const ZEN_LIMIT_SUMMARY =
  "OpenCode Zen rate-limited this routine several times. It will skip some runs and retry automatically. To try sooner, switch models and choose Run now.";
export const UNATTENDED_CAP_OUTCOME_SUMMARY =
  "Paused after consecutive unattended runs; resume or reply to continue";
export const WAKE_CHAIN_HOLD_OUTCOME_SUMMARY =
  `Waiting: this ${BRAND.BOT_NOUN} paused its automatic wakes; reply in the chat to continue`;

const refusedRunsOutcomeSummary = (runs: number, last: string | undefined): string =>
  `Paused: the last ${runs} runs could not start. Resume it, or reply here, to continue.${last ? ` ${last}` : ""}`;

const EMPTY_UNATTENDED_LEDGER: ChatScheduledWorkUnattendedLedger = {
  fires: 0,
  rapidFires: 0,
  lastFiredAt: null,
  autoResumes: 0,
  autoResumeFailures: 0,
};

function ledgerAutoResumeFailures(ledger: ChatScheduledWorkUnattendedLedger | undefined): number {
  const value = ledger?.autoResumeFailures;
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;
}

/**
 * The ledger after one more unattended fire at `at`. `steadyCron`: the fire
 * is a recurring cron at least `RAPID_UNATTENDED_FIRE_GAP_MS` apart
 * (`isSteadyRecurringCron`), which counts only toward the rapid cap.
 */
export function nextUnattendedFireLedger(
  previous: ChatScheduledWorkUnattendedLedger | undefined,
  at: number,
  options: { steadyCron?: boolean } = {},
): ChatScheduledWorkUnattendedLedger {
  const base = previous ?? EMPTY_UNATTENDED_LEDGER;
  const counted = options.steadyCron ? 0 : 1;
  const gap = base.lastFiredAt == null ? Number.POSITIVE_INFINITY : at - base.lastFiredAt;
  if (gap >= UNATTENDED_STREAK_RESET_GAP_MS) return { ...base, fires: counted, rapidFires: 1, lastFiredAt: at };
  return {
    ...base,
    fires: base.fires + counted,
    rapidFires: gap < RAPID_UNATTENDED_FIRE_GAP_MS ? base.rapidFires + 1 : 1,
    lastFiredAt: at,
  };
}

const steadyCronMemo = new Map<string, boolean>();
/** Upcoming runs sampled to judge a cron's spacing. */
const STEADY_CRON_SAMPLES = 24;

/**
 * True for a recurring cron whose next runs are all at least
 * `RAPID_UNATTENDED_FIRE_GAP_MS` apart: a schedule the person set, outside
 * the general unattended cap. One-shot and `loop` wakes are never steady.
 */
export function isSteadyRecurringCron(
  schedule: Pick<ChatScheduledWorkRecord, "kind" | "cron" | "timeZone">,
  fromMs: number = Date.now(),
): boolean {
  if (schedule.kind !== "cron" || !schedule.cron?.trim()) return false;
  const memoKey = `${schedule.cron.trim()}\n${schedule.timeZone ?? ""}`;
  const memo = steadyCronMemo.get(memoKey);
  if (memo !== undefined) return memo;
  let steady = true;
  let previous: number | null = null;
  let cursor = fromMs;
  for (let index = 0; index < STEADY_CRON_SAMPLES; index += 1) {
    const next = nextChatScheduledCronFireAt(schedule.cron, cursor, schedule.timeZone) ?? null;
    if (next == null || next <= cursor) {
      steady = index > 1;
      break;
    }
    if (previous != null && next - previous < RAPID_UNATTENDED_FIRE_GAP_MS) {
      steady = false;
      break;
    }
    previous = next;
    cursor = next;
  }
  if (steadyCronMemo.size > 256) steadyCronMemo.clear();
  steadyCronMemo.set(memoKey, steady);
  return steady;
}

/** Whether that ledger is past a cap, so the fire it describes must not happen. */
export function unattendedFireLedgerOverCap(ledger: ChatScheduledWorkUnattendedLedger): boolean {
  return ledger.fires > MAX_UNATTENDED_SCHEDULED_FIRES
    || ledger.rapidFires > MAX_RAPID_UNATTENDED_SCHEDULED_FIRES;
}

export type ChatScheduledWorkStatus =
  | "scheduled"
  | "paused"
  | "fired"
  | "done"
  | "cancelled";

export type ChatScheduledWorkRecord = {
  id: string;
  sessionId: string;
  kind: ChatScheduledWorkKind;
  prompt: string;
  reason?: string;
  cron?: string;
  /**
   * IANA zone the cron is read in (the person's, for a CTO routine), so a
   * routine keeps its hour on a brain in another zone, such as a UTC cloud
   * computer. Absent means the brain machine's local time.
   */
  timeZone?: string;
  fireAt?: number;
  expiresAt?: number;
  createdAt: number;
  terminalAt?: number;
  status: ChatScheduledWorkStatus;
  pausedFlag: boolean;
  lastFiredAt?: number;
  /** The last cron fire was an extra Run now, even if its turn settles after a restart. */
  lastFireManual?: true;
  lateFlag: boolean;
  activeTurnId?: string;
  outcomeSummary?: string;
  durable?: boolean;
  provider?: "claude";
  providerSessionId?: string;
  providerScheduleId?: string;
  /** Set only on rows ADE created itself (see `ChatScheduledWorkSource`). */
  source?: ChatScheduledWorkSource;
  /**
   * On a restart-resume row: how many automatic resumes in a row this chat
   * has had without finishing a turn or hearing from the user. ADE stops
   * resuming at a cap, so a chat that crashes ADE cannot loop (T3 #18461).
   */
  restartResumeStreak?: number;
  /**
   * Why the scheduler paused this row on its own, rather than a person: the
   * quota hook said a fire would spend quota the user needs, or the chat hit
   * the cap on runs with nobody answering. A person replying to the chat
   * (`noteHumanActivity`) lifts these pauses; a person's own pause never is.
   */
  autoPauseReason?: ChatScheduledWorkAutoPauseReason;
  /** When it was last paused or resumed. Of two brains on one project, the newer one's choice stays. */
  pauseChangedAt?: number;
  /** When it was last set. Of two brains on one project, a cancel before that is not this row's. */
  armedAt?: number;
  /**
   * A shell command run in the project folder before each fire of a cron.
   * The fire goes ahead only when its output differs from the last run's, or
   * the first time it fails (see `decideScheduledWorkCheck`).
   */
  check?: string;
  /** sha256 of the check's last passing output. */
  checkHash?: string;
  /** The last check failed, and the fire it woke has been sent. */
  checkFailing?: boolean;
  lastCheckedAt?: number;
  /** Checks that saw nothing new, so no turn ran (0 tokens), since the row was made. */
  quietChecks?: number;
  /** Runs of a cron in a row that its chat refused before a turn (`MAX_REFUSED_CRON_RUNS`). */
  refusedRuns?: number;
  /** Consecutive scheduled turns that exhausted Zen's free models without output. */
  zenLimitedRuns?: number;
  /** Another brain can already have armed the next tick before this turn finishes. */
  zenLimitChangedAt?: number;
  /** Made on another computer: it waits here for Resume (`startedHere`). Only on the copies handed out, never stored. */
  madeElsewhere?: true;
};

/** One run of a row's check. */
export type ChatScheduledWorkCheckRun = {
  ok: boolean;
  /** sha256 of the output; set when `ok`. */
  outputHash?: string;
  /** The end of the output (or why it failed), for the wake message. */
  detail: string;
  exitCode?: number | null;
};

/** What a check run means for the fire it gates. */
export type ChatScheduledWorkCheckDecision = {
  wake: boolean;
  /** Why it wakes; absent when it does not. */
  because?: "changed" | "failed";
  checkHash?: string;
  checkFailing: boolean;
};

type ChatScheduledWorkCheckState = Pick<ChatScheduledWorkRecord, "checkHash" | "checkFailing" | "lastCheckedAt" | "quietChecks">;

function snapshotCheckState(record: ChatScheduledWorkRecord): ChatScheduledWorkCheckState {
  return { checkHash: record.checkHash, checkFailing: record.checkFailing, lastCheckedAt: record.lastCheckedAt, quietChecks: record.quietChecks };
}

function setCheckState(record: ChatScheduledWorkRecord, state: ChatScheduledWorkCheckState): void {
  if (state.checkHash) record.checkHash = state.checkHash;
  else delete record.checkHash;
  if (state.checkFailing) record.checkFailing = true;
  else delete record.checkFailing;
  if (state.lastCheckedAt != null) record.lastCheckedAt = state.lastCheckedAt;
  else delete record.lastCheckedAt;
  if (state.quietChecks) record.quietChecks = state.quietChecks;
  else delete record.quietChecks;
}

/**
 * Wake only on news. A passing check wakes when its output hash differs from
 * the stored one. A failing check wakes once, then stays quiet until it passes
 * again. The stored hash survives the failure, so a pass that brings back the
 * output from before it is not news either. A row never checked before takes
 * its first pass as the baseline.
 */
export function decideScheduledWorkCheck(
  previous: Pick<ChatScheduledWorkRecord, "checkHash" | "checkFailing" | "lastCheckedAt">,
  run: Pick<ChatScheduledWorkCheckRun, "ok" | "outputHash">,
): ChatScheduledWorkCheckDecision {
  // Never checked (a restored routine): a pass is only the baseline.
  if (run.ok && run.outputHash && previous.lastCheckedAt == null && !previous.checkHash && !previous.checkFailing) {
    return { wake: false, checkHash: run.outputHash, checkFailing: false };
  }
  if (!run.ok || !run.outputHash) {
    const wake = previous.checkFailing !== true;
    return {
      wake,
      ...(wake ? { because: "failed" as const } : {}),
      ...(previous.checkHash ? { checkHash: previous.checkHash } : {}),
      checkFailing: true,
    };
  }
  const changed = run.outputHash !== previous.checkHash;
  return {
    wake: changed,
    ...(changed ? { because: "changed" as const } : {}),
    checkHash: run.outputHash,
    checkFailing: false,
  };
}

/** Handed to `fire` when a check let the fire through. */
export type ChatScheduledWorkCheckWake = {
  because: "changed" | "failed";
  detail: string;
  exitCode?: number | null;
};

export type ChatScheduledWorkState = {
  version: 1;
  schedules: ChatScheduledWorkRecord[];
  pausedSessionIds: string[];
  /** When each chat's schedules were last paused or resumed together (see `pauseChangedAt`); omitted when empty. */
  sessionPauseChanges?: Record<string, number>;
  /** Per-chat unattended-run ledger; omitted when empty. */
  unattended?: Record<string, ChatScheduledWorkUnattendedLedger>;
};

export type ChatScheduledWorkUpsert = Omit<
  ChatScheduledWorkRecord,
  "createdAt" | "status" | "pausedFlag" | "lateFlag"
> & Partial<Pick<
  ChatScheduledWorkRecord,
  "createdAt" | "status" | "pausedFlag" | "lateFlag"
>>;

export type ChatScheduledWorkTimerApi = {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
};

type MaybePromise<T> = T | Promise<T>;

export type ChatScheduledWorkSchedulerOptions = {
  loadState(): MaybePromise<unknown>;
  saveState(state: ChatScheduledWorkState): MaybePromise<void>;
  now?: () => number;
  timers?: ChatScheduledWorkTimerApi;
  isGlobalPaused(): boolean;
  sessionState(sessionId: string): "active" | "ended" | "archived" | "missing";
  /**
   * True holds a fire until the chat's next safe turn boundary. A reason holds
   * it the same way and is what Run now answers instead of "busy".
   */
  shouldDefer?(schedule: ChatScheduledWorkRecord): boolean | { reason: string };
  /**
   * Claims one occurrence (`id` + `fireAt`) across processes. Every brain that
   * opens the project loads the same rows and arms its own timer, and
   * `inFlight` only guards this process, so without a shared claim each brain
   * delivered the same wake. Returns false when another process holds it.
   */
  claimFire?(schedule: ChatScheduledWorkRecord): boolean;
  /**
   * Which rows were set or resumed on this computer; the others wait here for
   * Resume. Absent for chats of no project: nothing brings those along.
   */
  startedHere?: TimersStartedHere;
  /** Gives up a claim whose delivery is being retried at a later boundary. */
  releaseFire?(schedule: ChatScheduledWorkRecord): void;
  /**
   * Whether this one-shot's wake message reached the chat's transcript. After a
   * restart a fired one-shot with no turn is handed back only on a definite
   * "no"; leave this unset, or throw, and it is treated as delivered.
   */
  wakeMessageRecorded?(schedule: ChatScheduledWorkRecord): MaybePromise<boolean>;
  /**
   * `complete` settles the occurrence now; `outcomeSummary` says how (a wake
   * the chat refused before any turn started has no turn to settle it later).
   * `refused`: that wake reached nobody, and a retry would meet the same answer.
   */
  fire(
    schedule: ChatScheduledWorkRecord,
    /**
     * `manual`: someone pressed Run now; the schedule itself is unchanged.
     * `byPerson`: that someone was the person (not an agent on its own chat).
     */
    context: {
      late: boolean;
      manual?: boolean;
      byPerson?: boolean;
      /** The check that let this fire through, and what it saw. */
      check?: ChatScheduledWorkCheckWake;
    },
  ): Promise<void | { complete: true; refused?: true; outcomeSummary?: string } | { retry: true; holdUntilPerson?: true }>;
  /**
   * Runs a cron's `check`. Absent: rows fire as if they had none. A throw
   * counts as a failed check.
   */
  runCheck?(schedule: ChatScheduledWorkRecord): Promise<ChatScheduledWorkCheckRun>;
  onTransition?: (
    schedule: ChatScheduledWorkRecord,
    status: ChatScheduledWorkStatus,
  ) => MaybePromise<void>;
  /** A delivery that never returned stopped holding its chat's other wakes. */
  onDeliveryHung?(sessionId: string, heldMs: number): void;
  onRoutineDelayed?(sessionId: string, message: string): void;
  /**
   * Called when a provider-owned native cron (e.g. Claude in-process cron) hits
   * the unattended cap or weekly-quota brake so the host can ask the provider
   * to cancel its schedule (CronDelete) instead of letting it keep firing.
   */
  onNativeCronAutoPaused?(schedule: ChatScheduledWorkRecord): MaybePromise<void>;
  /** Called when a background durability persist fails outside an awaited caller. */
  onPersistError?(context: string, error: unknown, sessionId?: string): void;
};

export type ChatScheduledWorkCheck = (current: Readonly<ChatScheduledWorkRecord>) => void;

export type ChatScheduledWorkScheduler = {
  start(): Promise<void>;
  dispose(): void;
  /** `fromSnapshot`: the provider only lists the row again, so one that waits for Resume goes on waiting. */
  upsert(schedule: ChatScheduledWorkUpsert, options?: { fromSnapshot?: boolean; fromCliMove?: boolean }): Promise<ChatScheduledWorkRecord>;
  /** `check` throws to refuse; it sees the row in the same step as the cancel. */
  cancel(scheduleId: string, check?: ChatScheduledWorkCheck): Promise<ChatScheduledWorkRecord | null>;
  /**
   * Settles a one-shot the provider already delivered on its own (it left the
   * provider's inventory after its fire time) as `done`, not `cancelled`.
   */
  markFired(scheduleId: string): Promise<ChatScheduledWorkRecord | null>;
  /**
   * Clears provider-native schedule identifiers on an auto-paused routine once
   * the provider confirms teardown (e.g. Claude `CronDelete`), preserving the
   * paused ADE row so a person or reply can resume it later.
   */
  markNativeProviderStopped(scheduleId: string): Promise<ChatScheduledWorkRecord | null>;
  /** `resumeHere`: someone resumed this very row, so it also runs when it was made on another computer. */
  setSchedulePaused(scheduleId: string, paused: boolean, options?: { resumeHere?: boolean; check?: ChatScheduledWorkCheck }): Promise<ChatScheduledWorkRecord | null>;
  /**
   * Deliver one row now, out of turn, through `fire`. A cron keeps its next
   * occurrence; a one-shot is spent the way a timer fire spends it. Refused
   * (with the reason) while the chat is busy, ended, or the row is running.
   */
  /** `byPerson`: the person asked (their unattended streak starts over), not an agent. */
  runNow(scheduleId: string, options?: { byPerson?: boolean }): Promise<{ fired: boolean; reason?: string }>;
  setSessionPaused(sessionId: string, paused: boolean): Promise<void>;
  refreshGlobalPause(): Promise<void>;
  /**
   * Arms every waiting row again from the wall clock. A timer counts the
   * monotonic clock, which stops while a Linux machine is frozen (an ADE
   * Cloud computer asleep), so after a thaw each would fire late by the
   * time frozen. Rows in any other state keep their timers.
   */
  rearmAfterFreeze(): void;
  list(sessionId?: string): ChatScheduledWorkRecord[];
  isSessionPaused(sessionId: string): boolean;
  /** Rows of this chat that were made on another computer and wait here for Resume. */
  waitingForResume(sessionId: string): ChatScheduledWorkRecord[];
  /** Those of `waitingForResume` that the chat's agent was not told of yet. They count as told from now on. */
  takeUntoldWaiting(sessionId: string): ChatScheduledWorkRecord[];
  /**
   * `globallyPaused` is the caller's read of the global pause, for a caller that
   * reads many sessions in one pass; it defaults to asking `isGlobalPaused` now.
   */
  /**
   * Earliest fire time of a pending row. `skip` leaves rows out, for a caller
   * that shows the time to the user and must not count ADE's own resumes.
   */
  nextWakeAt(
    sessionId: string,
    globallyPaused?: boolean,
    skip?: (schedule: ChatScheduledWorkRecord) => boolean,
  ): number | null;
  /** Earliest fire time and its human-readable reason/purpose, when known. */
  nextWakeInfo?(
    sessionId: string,
    globallyPaused?: boolean,
    skip?: (schedule: ChatScheduledWorkRecord) => boolean,
  ): { wakeAt: number; purpose: string | null } | null;
  /** `nextWakeAt` of every session that has one, in one pass over the schedules. */
  nextWakeTimes(globallyPaused?: boolean, skip?: (schedule: ChatScheduledWorkRecord) => boolean): Map<string, number>;
  claimNativeFire(sessionId: string, turnId: string, scheduleId?: string): ChatScheduledWorkRecord | null;
  /**
   * A person wrote in this chat. Clears its unattended-run ledger (scheduled
   * fires and auto-resumes alike) and lifts the pauses the scheduler applied
   * on its own (`autoPauseReason`). ADE-armed rows keep their own lifecycle.
   */
  noteHumanActivity(sessionId: string): Promise<void>;
  /** Auto-resumes armed since the person last spoke, or null before the durable state loaded. */
  unattendedAutoResumes(sessionId: string): number | null;
  /** Consecutive failed auto-resume arms since the last completed resume or human reply, or null before load. */
  unattendedAutoResumeFailures(sessionId: string): number | null;
  /** Stores the coordinator's counts. Ignored before the durable state loaded. */
  setUnattendedAutoResumes(sessionId: string, count: number, consecutiveFailures?: number): void;
  recordTurnStarted(scheduleId: string, turnId: string): Promise<void>;
  recordTurnFinished(
    turnId: string,
    outcomeSummary?: string,
    result?: { completed: boolean; zenLimit?: { resetAt: number | null } },
  ): Promise<void>;
};

const MAX_TIMER_DELAY_MS = 2_147_483_647;
const TIMER_LATE_TOLERANCE_MS = 1_000;
const NATIVE_FIRE_GRACE_MS = 90_000;
const BUSY_DEFER_RETRY_MS = 20_000;
const CHAT_BUSY_REASON = "The chat is busy. Try again when its turn finishes.";
/** A delivery that has not returned by then no longer holds its chat's other wakes. */
const DELIVERY_HUNG_MS = 60_000;
const TERMINAL_HISTORY_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
/** Of each kind: finished and cancelled. */
const MAX_TERMINAL_HISTORY_RECORDS = 200;
const LEGACY_PROVISIONAL_CRON_PREFIX = "cron-tool:";

function nativeFireGraceMs(schedule: ChatScheduledWorkRecord): number {
  return schedule.provider === "claude" ? NATIVE_FIRE_GRACE_MS : 0;
}

const defaultTimers: ChatScheduledWorkTimerApi = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function readTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function normalizeSchedule(value: unknown): ChatScheduledWorkRecord | null {
  const record = readRecord(value);
  if (!record) return null;
  if (typeof record.id !== "string" || !record.id) return null;
  if (typeof record.sessionId !== "string" || !record.sessionId) return null;
  if (record.kind !== "wakeup" && record.kind !== "cron" && record.kind !== "loop") return null;
  if (typeof record.prompt !== "string") return null;
  // Only an ADE-owned tag survives the round trip. An unknown tag on disk would
  // otherwise re-enter as a row ADE believes it owns.
  const adeArmedSource = asAdeArmedChatScheduledWorkSource(record.source);

  const statuses: ChatScheduledWorkStatus[] = [
    "scheduled",
    "paused",
    "fired",
    "done",
    "cancelled",
  ];
  const status = statuses.includes(record.status as ChatScheduledWorkStatus)
    ? record.status as ChatScheduledWorkStatus
    : "scheduled";

  return {
    id: record.id,
    sessionId: record.sessionId,
    kind: record.kind,
    prompt: record.prompt,
    ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
    ...(typeof record.cron === "string" ? { cron: record.cron } : {}),
    ...(isKnownTimeZone(record.timeZone) ? { timeZone: record.timeZone } : {}),
    ...(readTimestamp(record.fireAt) != null ? { fireAt: readTimestamp(record.fireAt) } : {}),
    ...(readTimestamp(record.expiresAt) != null ? { expiresAt: readTimestamp(record.expiresAt) } : {}),
    createdAt: readTimestamp(record.createdAt) ?? 0,
    ...(readTimestamp(record.terminalAt) != null ? { terminalAt: readTimestamp(record.terminalAt) } : {}),
    status,
    pausedFlag: record.pausedFlag === true,
    ...(readTimestamp(record.lastFiredAt) != null
      ? { lastFiredAt: readTimestamp(record.lastFiredAt) }
      : {}),
    ...(record.lastFireManual === true ? { lastFireManual: true } : {}),
    lateFlag: record.lateFlag === true,
    ...(typeof record.activeTurnId === "string" && record.activeTurnId
      ? { activeTurnId: record.activeTurnId }
      : {}),
    ...(typeof record.outcomeSummary === "string"
      ? { outcomeSummary: record.outcomeSummary }
      : {}),
    ...(typeof record.durable === "boolean" ? { durable: record.durable } : {}),
    ...(record.provider === "claude" ? { provider: "claude" as const } : {}),
    ...(typeof record.providerSessionId === "string" && record.providerSessionId.trim()
      ? { providerSessionId: record.providerSessionId.trim() }
      : {}),
    ...(typeof record.providerScheduleId === "string"
      ? { providerScheduleId: record.providerScheduleId }
      : {}),
    ...(adeArmedSource ? { source: adeArmedSource } : {}),
    ...(typeof record.restartResumeStreak === "number" && Number.isInteger(record.restartResumeStreak)
      && record.restartResumeStreak >= 0
      ? { restartResumeStreak: record.restartResumeStreak }
      : {}),
    ...(record.autoPauseReason === "quota" || record.autoPauseReason === "unattended_cap" || record.autoPauseReason === "wake_chain"
      ? { autoPauseReason: record.autoPauseReason }
      : {}),
    ...(readTimestamp(record.pauseChangedAt) != null
      ? { pauseChangedAt: readTimestamp(record.pauseChangedAt) }
      : {}),
    ...(readTimestamp(record.armedAt) != null ? { armedAt: readTimestamp(record.armedAt) } : {}),
    ...(typeof record.check === "string" && record.check.trim() ? { check: record.check } : {}),
    ...(typeof record.checkHash === "string" && record.checkHash ? { checkHash: record.checkHash } : {}),
    ...(record.checkFailing === true ? { checkFailing: true } : {}),
    ...(readTimestamp(record.lastCheckedAt) != null ? { lastCheckedAt: readTimestamp(record.lastCheckedAt) } : {}),
    ...(typeof record.quietChecks === "number" && Number.isInteger(record.quietChecks) && record.quietChecks > 0
      ? { quietChecks: record.quietChecks }
      : {}),
    ...(typeof record.refusedRuns === "number" && Number.isInteger(record.refusedRuns) && record.refusedRuns > 0
      ? { refusedRuns: record.refusedRuns }
      : {}),
    ...(typeof record.zenLimitedRuns === "number" && Number.isInteger(record.zenLimitedRuns) && record.zenLimitedRuns > 0
      ? { zenLimitedRuns: record.zenLimitedRuns }
      : {}),
    ...(readTimestamp(record.zenLimitChangedAt) != null ? { zenLimitChangedAt: readTimestamp(record.zenLimitChangedAt) } : {}),
  };
}

/** A fired one-shot that has not started a turn by then never will. */
const UNSTARTED_FIRE_SETTLE_MS = 60_000;

function normalizeState(value: unknown): ChatScheduledWorkState {
  const record = readRecord(value);
  const schedules = Array.isArray(record?.schedules)
    ? record.schedules.map(normalizeSchedule).filter((item): item is ChatScheduledWorkRecord => item != null)
    : [];
  const pausedSessionIds = Array.isArray(record?.pausedSessionIds)
    ? record.pausedSessionIds.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
  const sessionPauseChanges: Record<string, number> = {};
  for (const [sessionId, raw] of Object.entries(readRecord(record?.sessionPauseChanges) ?? {})) {
    const at = readTimestamp(raw);
    if (sessionId && at != null) sessionPauseChanges[sessionId] = at;
  }
  const unattended: Record<string, ChatScheduledWorkUnattendedLedger> = {};
  const rawUnattended = readRecord(record?.unattended);
  const count = (value: unknown): number =>
    typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;
  for (const [sessionId, raw] of Object.entries(rawUnattended ?? {})) {
    const entry = readRecord(raw);
    if (!sessionId || !entry) continue;
    const autoResumeFailures = count(entry.autoResumeFailures);
    const ledger: ChatScheduledWorkUnattendedLedger = {
      fires: count(entry.fires),
      rapidFires: count(entry.rapidFires),
      lastFiredAt: readTimestamp(entry.lastFiredAt) ?? null,
      autoResumes: count(entry.autoResumes),
      ...(autoResumeFailures > 0 ? { autoResumeFailures } : {}),
    };
    if (ledger.fires > 0 || ledger.autoResumes > 0 || autoResumeFailures > 0) unattended[sessionId] = ledger;
  }
  return {
    version: 1,
    schedules,
    pausedSessionIds: [...new Set(pausedSessionIds)],
    ...(Object.keys(sessionPauseChanges).length > 0 ? { sessionPauseChanges } : {}),
    ...(Object.keys(unattended).length > 0 ? { unattended } : {}),
  };
}

function nextCronOccurrence(schedule: ChatScheduledWorkRecord, after: number): number | undefined {
  return schedule.cron ? nextChatScheduledCronFireAt(schedule.cron, after, schedule.timeZone) ?? undefined : undefined;
}

function isDeferred(answer: boolean | { reason: string } | undefined): boolean {
  return answer === true || (typeof answer === "object" && answer !== null);
}

export function createChatScheduledWorkScheduler(
  options: ChatScheduledWorkSchedulerOptions,
): ChatScheduledWorkScheduler {
  const now = options.now ?? Date.now;
  const timers = options.timers ?? defaultTimers;
  const schedules = new Map<string, ChatScheduledWorkRecord>();
  const pausedSessionIds = new Set<string>();
  const sessionPauseChanges = new Map<string, number>();
  /** Rows made on another computer. In memory only: the same project can be open there, and it runs there. */
  const waitingIds = new Set<string>();
  const unattendedLedgers = new Map<string, ChatScheduledWorkUnattendedLedger>();
  const timerHandles = new Map<string, unknown>();
  // A chat taking a scheduled wake, by when it started. Once the send returns,
  // shouldDefer sees the accepted turn, so the hold ends with the delivery; one
  // that never returns lets go after a ceiling instead of silencing the chat.
  const deliveringSessions = new Map<string, { startedAt: number }>();
  const deliveryHeld = (sessionId: string): boolean => {
    const delivery = deliveringSessions.get(sessionId);
    if (!delivery) return false;
    const heldMs = now() - delivery.startedAt;
    if (heldMs < DELIVERY_HUNG_MS) return true;
    deliveringSessions.delete(sessionId);
    options.onDeliveryHung?.(sessionId, heldMs);
    return false;
  };
  const inFlight = new Set<string>();
  let started = false;
  let disposed = false;
  let startPromise: Promise<void> | null = null;
  let persistenceTail = Promise.resolve();
  /** Each row's pause when it was last loaded or saved, so a save knows which ones changed here. */
  const savedPauses = new Map<string, string>();
  const pauseOf = (schedule: ChatScheduledWorkRecord): string =>
    `${schedule.pausedFlag}:${schedule.autoPauseReason ?? ""}`;

  const cloneSchedule = (schedule: ChatScheduledWorkRecord): ChatScheduledWorkRecord => (
    waitingIds.has(schedule.id) && !isTerminal(schedule)
      ? { ...schedule, madeElsewhere: true, outcomeSummary: MADE_ELSEWHERE_OUTCOME_SUMMARY }
      : { ...schedule }
  );

  // Reading the global pause rebuilds project config. Never reuse it across the async shared-state load.
  const globalPauseForPass = () => {
    let paused: boolean | undefined;
    return () => (paused ??= options.isGlobalPaused());
  };

  /** As stored: without the wait for Resume, which is this computer's own. */
  const storedSchedules = (): ChatScheduledWorkRecord[] => {
    const globalPause = globalPauseForPass();
    return [...schedules.values()]
      .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id))
      .map((schedule) => (
        schedule.status === "paused" && waitingIds.has(schedule.id) && !isPausedForEveryone(schedule, globalPause)
          ? { ...schedule, status: "scheduled" }
          : { ...schedule }
      ));
  };

  const storedSessionPauses = (): Pick<ChatScheduledWorkState, "pausedSessionIds" | "sessionPauseChanges"> => ({
    pausedSessionIds: [...pausedSessionIds].sort(),
    ...(sessionPauseChanges.size > 0 ? { sessionPauseChanges: Object.fromEntries(sessionPauseChanges) } : {}),
  });

  const stateSnapshot = (): ChatScheduledWorkState => ({
    version: 1,
    schedules: storedSchedules(),
    ...storedSessionPauses(),
    ...(unattendedLedgers.size > 0
      ? {
        unattended: Object.fromEntries([...unattendedLedgers.entries()]
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([sessionId, ledger]) => [sessionId, { ...ledger }])),
      }
      : {}),
  });

  const stampPause = (schedule: ChatScheduledWorkRecord): void => {
    // Later than the change it replaces, also when the clock went back.
    schedule.pauseChangedAt = Math.max(now(), (schedule.pauseChangedAt ?? 0) + 1);
    savedPauses.set(schedule.id, pauseOf(schedule));
  };

  const stampPauseChanges = (): void => {
    for (const schedule of schedules.values()) {
      if (pauseOf(schedule) !== (savedPauses.get(schedule.id) ?? "false:")) stampPause(schedule);
    }
  };

  /** Takes the pause or the resume another brain saved, when it is newer than this row's. */
  const takeNewerPause = (
    schedule: ChatScheduledWorkRecord,
    shared: ChatScheduledWorkRecord,
  ): boolean => {
    if ((shared.pauseChangedAt ?? 0) <= (schedule.pauseChangedAt ?? 0)) return false;
    schedule.pauseChangedAt = shared.pauseChangedAt;
    schedule.pausedFlag = shared.pausedFlag;
    if (shared.autoPauseReason) schedule.autoPauseReason = shared.autoPauseReason;
    else delete schedule.autoPauseReason;
    if (shared.refusedRuns) schedule.refusedRuns = shared.refusedRuns;
    else delete schedule.refusedRuns;
    if (shared.outcomeSummary) schedule.outcomeSummary = shared.outcomeSummary;
    else delete schedule.outcomeSummary;
    // A resume skips the occurrences it missed. A run under way keeps the one it claimed and moves on by itself.
    if (shared.fireAt != null && shared.fireAt > (schedule.fireAt ?? 0) && !inFlight.has(schedule.id)) {
      schedule.fireAt = shared.fireAt;
    }
    return true;
  };

  // A limit can move the next run later, and recovery can move it earlier.
  // Neither is a pause decision, so keep the person's pause independent.
  const takeNewerZenLimit = (row: ChatScheduledWorkRecord, shared: ChatScheduledWorkRecord): boolean => {
    if ((shared.zenLimitChangedAt ?? 0) <= (row.zenLimitChangedAt ?? 0)
      || (shared.armedAt ?? 0) < (row.armedAt ?? 0)) return false;
    const delayed = Math.max(row.zenLimitedRuns ?? 0, shared.zenLimitedRuns ?? 0) >= ZEN_LIMIT_THRESHOLD;
    row.zenLimitChangedAt = shared.zenLimitChangedAt;
    row.zenLimitedRuns = shared.zenLimitedRuns;
    if (!delayed || row.status === "fired" || shared.fireAt == null) return false;
    row.fireAt = shared.fireAt;
    row.outcomeSummary = shared.outcomeSummary;
    return true;
  };

  /**
   * Another brain finished or cancelled the row after it was last set here. A run under way here settles its
   * own finish: a brain that starts meanwhile reads that run as over (`reconcileSchedule`).
   */
  const endedElsewhere = (schedule: ChatScheduledWorkRecord, shared: ChatScheduledWorkRecord): boolean =>
    isTerminal(shared)
    && !isTerminal(schedule)
    && (shared.status === "cancelled" || schedule.status !== "fired")
    && (shared.terminalAt ?? 0) >= (schedule.armedAt ?? schedule.createdAt);

  /** Takes over what another brain paused, resumed, finished or cancelled since this one last looked. */
  const adoptSharedChanges = (shared: ChatScheduledWorkState): void => {
    const changedSessions = new Set<string>();
    for (const [sessionId, changedAt] of Object.entries(shared.sessionPauseChanges ?? {})) {
      if (changedAt <= (sessionPauseChanges.get(sessionId) ?? 0)) continue;
      sessionPauseChanges.set(sessionId, changedAt);
      if (shared.pausedSessionIds.includes(sessionId)) pausedSessionIds.add(sessionId);
      else pausedSessionIds.delete(sessionId);
      changedSessions.add(sessionId);
    }
    const sharedRows = new Map(shared.schedules.map((row) => [row.id, row]));
    for (const schedule of schedules.values()) {
      if (isTerminal(schedule)) continue;
      const row = sharedRows.get(schedule.id);
      if (row && endedElsewhere(schedule, row)) {
        clearTimer(schedule.id);
        schedule.status = row.status;
        schedule.terminalAt = row.terminalAt;
        if (row.lastFiredAt != null) schedule.lastFiredAt = row.lastFiredAt;
        if (row.outcomeSummary) schedule.outcomeSummary = row.outcomeSummary;
        void emitTransition(schedule, schedule.status);
        continue;
      }
      const taken = row != null && takeNewerPause(schedule, row);
      if (taken) savedPauses.set(schedule.id, pauseOf(schedule));
      const moved = row != null && takeNewerZenLimit(schedule, row);
      if (!taken && !moved && !changedSessions.has(schedule.sessionId)) continue;
      if (schedule.status !== "scheduled" && schedule.status !== "paused") continue;
      const status = isEffectivelyPaused(schedule) ? "paused" : "scheduled";
      const changed = status !== schedule.status;
      schedule.status = status;
      arm(schedule);
      if (changed) void emitTransition(schedule, status);
    }
  };

  /**
   * What this brain stores when the shared state holds something newer: its
   * own rows with the newer pause, resume or end of another brain, and that
   * brain's rows this one does not know (an ended one too, so a third brain
   * still learns of it) or finished before they were set again.
   */
  const withSharedChanges = (
    snapshot: ChatScheduledWorkState,
    shared: ChatScheduledWorkState,
  ): ChatScheduledWorkState => {
    const rows = new Map(snapshot.schedules.map((row) => [row.id, row]));
    for (const sharedRow of shared.schedules) {
      const row = rows.get(sharedRow.id);
      if (!row) {
        if (!sharedRow.id.startsWith(LEGACY_PROVISIONAL_CRON_PREFIX)) rows.set(sharedRow.id, sharedRow);
      } else if (isTerminal(row)) {
        if (!isTerminal(sharedRow) && (sharedRow.armedAt ?? 0) > (row.terminalAt ?? Infinity)) rows.set(row.id, sharedRow);
      } else if (endedElsewhere(row, sharedRow)) {
        rows.set(row.id, sharedRow);
      } else {
        takeNewerPause(row, sharedRow);
        takeNewerZenLimit(row, sharedRow);
      }
    }
    const globalPause = globalPauseForPass();
    for (const row of rows.values()) {
      if (row.status === "scheduled" || row.status === "paused") {
        row.status = isPausedForEveryone(row, globalPause) ? "paused" : "scheduled";
      }
    }
    for (const old of oldTerminalRows(rows.values())) rows.delete(old.id);
    return { ...snapshot, ...storedSessionPauses(), schedules: [...rows.values()] };
  };

  /** Every save writes all rows, so with several brains on one project it first takes over what another one changed. */
  const save = async (snapshot: ChatScheduledWorkState): Promise<void> => {
    let next = snapshot;
    if (options.claimFire) {
      try {
        const shared = normalizeState(await options.loadState());
        adoptSharedChanges(shared);
        next = withSharedChanges(snapshot, shared);
      } catch {
        // Unreadable shared state: this brain's own copy is the best there is.
      }
    }
    await options.saveState(next);
  };

  const persist = async (): Promise<void> => {
    stampPauseChanges();
    const snapshot = stateSnapshot();
    const write = persistenceTail.then(() => save(snapshot));
    persistenceTail = write.then(() => undefined, () => undefined);
    await write;
  };

  const emitTransition = async (
    schedule: ChatScheduledWorkRecord,
    status: ChatScheduledWorkStatus,
  ): Promise<void> => {
    if (!options.onTransition) return;
    try {
      await options.onTransition(cloneSchedule(schedule), status);
    } catch {
      // UI/event-feed failures must not compromise the durable scheduler state.
    }
  };

  const clearTimer = (scheduleId: string): void => {
    const handle = timerHandles.get(scheduleId);
    if (handle == null) return;
    timerHandles.delete(scheduleId);
    timers.clearTimeout(handle);
  };

  const readGlobalPause = () => options.isGlobalPaused();
  const isPausedForEveryone = (schedule: ChatScheduledWorkRecord, globalPause = readGlobalPause): boolean => (
    schedule.pausedFlag || pausedSessionIds.has(schedule.sessionId) || globalPause()
  );

  const isEffectivelyPaused = (schedule: ChatScheduledWorkRecord): boolean => (
    waitingIds.has(schedule.id) || isPausedForEveryone(schedule)
  );

  /** This row runs here from now on, also after a restart. */
  const startHere = (schedule: ChatScheduledWorkRecord): void => {
    options.startedHere?.note(schedule);
    if (!waitingIds.delete(schedule.id)) return;
    // It picks up at its next occurrence, not with a run for the time it waited.
    if (schedule.kind === "cron" && (schedule.fireAt == null || schedule.fireAt <= now())) {
      schedule.fireAt = nextCronOccurrence(schedule, now());
    }
  };

  const waitingForResume = (sessionId: string): ChatScheduledWorkRecord[] =>
    [...waitingIds].flatMap((id) => {
      const schedule = schedules.get(id);
      return schedule && schedule.sessionId === sessionId && !isTerminal(schedule) ? [cloneSchedule(schedule)] : [];
    });

  const isTerminal = (schedule: ChatScheduledWorkRecord): boolean =>
    schedule.status === "done" || schedule.status === "cancelled";

  const isExpired = (schedule: ChatScheduledWorkRecord, at = now()): boolean =>
    schedule.expiresAt != null && schedule.expiresAt <= at;

  /** When a pending row fires; null for one that waits for nothing. */
  const wakeTimeOf = (schedule: ChatScheduledWorkRecord, skip?: (schedule: ChatScheduledWorkRecord) => boolean): number | null =>
    schedule.status !== "scheduled" || schedule.pausedFlag || isExpired(schedule)
      || schedule.fireAt == null || !Number.isFinite(schedule.fireAt) || skip?.(schedule)
      ? null
      : schedule.fireAt;

  const markTerminal = (
    schedule: ChatScheduledWorkRecord,
    status: Extract<ChatScheduledWorkStatus, "done" | "cancelled">,
  ): void => {
    schedule.status = status;
    // Never before the arm that it ends: a merge keeps the later of the two.
    schedule.terminalAt = Math.max(now(), schedule.armedAt ?? 0);
  };

  const quarantineInactiveProviderSchedule = (
    schedule: ChatScheduledWorkRecord,
  ): boolean => {
    if (schedule.provider !== "claude" || schedule.durable !== true || isTerminal(schedule)) return false;
    schedule.pausedFlag = true;
    schedule.status = "paused";
    delete schedule.activeTurnId;
    delete schedule.terminalAt;
    clearTimer(schedule.id);
    return true;
  };

  /** The ended rows past the history's age or count. */
  const oldTerminalRows = (rows: Iterable<ChatScheduledWorkRecord>): ChatScheduledWorkRecord[] => {
    const cutoff = now() - TERMINAL_HISTORY_RETENTION_MS;
    // Counted apart: another brain that still holds a cancelled row live learns of the cancel only from here
    // (`endedElsewhere`), so a busy project's many finished wakes must not push it out.
    const kept = { done: 0, cancelled: 0 };
    return [...rows]
      .filter(isTerminal)
      .sort((left, right) =>
        (right.terminalAt ?? right.createdAt) - (left.terminalAt ?? left.createdAt)
        || right.id.localeCompare(left.id))
      .filter((schedule) => (schedule.terminalAt ?? schedule.createdAt) < cutoff
        || (kept[schedule.status as keyof typeof kept] += 1) > MAX_TERMINAL_HISTORY_RECORDS);
  };

  const pruneTerminalHistory = (): boolean => {
    const old = oldTerminalRows(schedules.values());
    for (const schedule of old) {
      clearTimer(schedule.id);
      schedules.delete(schedule.id);
      savedPauses.delete(schedule.id);
    }
    return old.length > 0;
  };

  const expire = async (schedule: ChatScheduledWorkRecord): Promise<void> => {
    markTerminal(schedule, "cancelled");
    clearTimer(schedule.id);
    pruneTerminalHistory();
    await persist();
    await emitTransition(schedule, "cancelled");
  };

  /**
   * A row upserted while its old copy was being delivered inherits `fired` with
   * nobody left to settle it. Put it back to waiting; `moveDue` spends an
   * occurrence the old delivery used, otherwise its deadline stays.
   */
  const settleReplacement = async (current: ChatScheduledWorkRecord, moveDue: boolean): Promise<void> => {
    // Its upsert could not arm it while the old copy was in flight; arm it now.
    if (current.status !== "fired") {
      arm(current);
      return;
    }
    current.status = isEffectivelyPaused(current) ? "paused" : "scheduled";
    if (moveDue && current.kind === "cron" && current.fireAt != null && current.fireAt <= now()) {
      current.fireAt = nextCronOccurrence(current, now());
    }
    await persist();
    await emitTransition(current, current.status);
    arm(current);
  };

  /** ADE's own rows (auto-resume, update resume) have their own caps. */
  const countsTowardUnattendedCap = (schedule: ChatScheduledWorkRecord): boolean => schedule.source == null;
  /** The chat's ledger after this schedule fires at `at` (a steady cron counts only toward the rapid cap). */
  const ledgerAfterFire = (schedule: ChatScheduledWorkRecord, at: number): ChatScheduledWorkUnattendedLedger =>
    nextUnattendedFireLedger(unattendedLedgers.get(schedule.sessionId), at, { steadyCron: isSteadyRecurringCron(schedule, at) });

  const setLedger = (sessionId: string, ledger: ChatScheduledWorkUnattendedLedger | undefined): void => {
    const failures = ledgerAutoResumeFailures(ledger);
    if (!ledger || (ledger.fires <= 0 && ledger.autoResumes <= 0 && failures <= 0)) {
      unattendedLedgers.delete(sessionId);
    } else {
      unattendedLedgers.set(sessionId, {
        fires: ledger.fires,
        rapidFires: ledger.rapidFires,
        lastFiredAt: ledger.lastFiredAt,
        autoResumes: ledger.autoResumes,
        ...(failures > 0 ? { autoResumeFailures: failures } : {}),
      });
    }
  };

  /** Adopts a newer shared unattended ledger persisted by another brain for `sessionId`. */
  const adoptSharedUnattendedLedger = (
    sessionId: string,
    loaded: ReturnType<typeof normalizeState>,
  ): void => {
    const remote = loaded.unattended?.[sessionId];
    if (!remote) return;
    const local = unattendedLedgers.get(sessionId);
    const remoteFailures = ledgerAutoResumeFailures(remote);
    const localFailures = ledgerAutoResumeFailures(local);
    const localAutoResumes = local?.autoResumes ?? 0;
    const mergedAutoResumes = Math.max(remote.autoResumes, localAutoResumes);
    const mergedFailures = remote.autoResumes > localAutoResumes
      ? remoteFailures
      : remote.autoResumes === localAutoResumes
        ? Math.max(remoteFailures, localFailures)
        : localFailures;
    const remoteNewer = !local
      || (remote.lastFiredAt ?? -1) > (local.lastFiredAt ?? -1)
      || (
        remote.lastFiredAt === local.lastFiredAt
        && (remote.fires > local.fires || remote.rapidFires > local.rapidFires)
      );
    if (remoteNewer) {
      setLedger(sessionId, {
        ...remote,
        autoResumes: mergedAutoResumes,
        autoResumeFailures: mergedFailures,
      });
    } else if (local && (mergedAutoResumes !== local.autoResumes || mergedFailures !== localFailures)) {
      setLedger(sessionId, {
        ...local,
        autoResumes: mergedAutoResumes,
        autoResumeFailures: mergedFailures,
      });
    }
  };

  /** Records one unattended fire; returns the ledger it replaced, for an undo. */
  const recordUnattendedFire = (
    schedule: ChatScheduledWorkRecord,
    at: number,
  ): { counted: boolean; previous: ChatScheduledWorkUnattendedLedger | undefined } => {
    const previous = unattendedLedgers.get(schedule.sessionId);
    if (!countsTowardUnattendedCap(schedule)) return { counted: false, previous };
    setLedger(schedule.sessionId, ledgerAfterFire(schedule, at));
    return { counted: true, previous };
  };

  /** Reset a chat's unattended fire streak while keeping its auto-resume counts intact. */
  const clearUnattendedFires = (sessionId: string): void => {
    const ledger = unattendedLedgers.get(sessionId);
    if (!ledger) return;
    setLedger(sessionId, {
      ...EMPTY_UNATTENDED_LEDGER,
      autoResumes: ledger.autoResumes,
      autoResumeFailures: ledgerAutoResumeFailures(ledger),
    });
  };

  const undoUnattendedFire = (
    schedule: ChatScheduledWorkRecord,
    recorded: { counted: boolean; previous: ChatScheduledWorkUnattendedLedger | undefined } | null,
  ): void => {
    if (!recorded?.counted) return;
    const current = unattendedLedgers.get(schedule.sessionId);
    // A person may have cleared the ledger meanwhile; that outranks the undo.
    if (!current) return;
    if (recorded.previous) {
      setLedger(schedule.sessionId, {
        ...recorded.previous,
        autoResumes: current.autoResumes,
        autoResumeFailures: ledgerAutoResumeFailures(current),
      });
    } else {
      clearUnattendedFires(schedule.sessionId);
    }
  };

  /**
   * Holds a fire the scheduler decided on its own. A one-shot pauses until a
   * person answers; a cron skips this occurrence and keeps its cadence for a
   * quota hold, but pauses at the unattended cap.
   */
  const holdUnattendedFire = async (
    schedule: ChatScheduledWorkRecord,
    reason: ChatScheduledWorkAutoPauseReason,
    outcomeSummary: string,
  ): Promise<void> => {
    clearTimer(schedule.id);
    schedule.outcomeSummary = outcomeSummary;
    if (reason === "quota" && schedule.kind === "cron") {
      schedule.fireAt = nextCronOccurrence(schedule, now());
      await persist();
      await emitTransition(schedule, schedule.status);
      if (schedules.get(schedule.id) === schedule) arm(schedule);
      return;
    }
    schedule.pausedFlag = true;
    schedule.autoPauseReason = reason;
    schedule.status = "paused";
    await persist();
    await emitTransition(schedule, "paused");
  };

  /** True when the fire was held (and the row already settled for it). */
  const holdForQuotaOrCap = async (schedule: ChatScheduledWorkRecord): Promise<boolean> => {
    if (
      countsTowardUnattendedCap(schedule)
      && unattendedFireLedgerOverCap(ledgerAfterFire(schedule, now()))
    ) {
      await holdUnattendedFire(schedule, "unattended_cap", UNATTENDED_CAP_OUTCOME_SUMMARY);
      return true;
    }
    return false;
  };

  const processDue = async (scheduleId: string, overdueWhenArmed: boolean): Promise<void> => {
    if (disposed || inFlight.has(scheduleId)) return;
    const schedule = schedules.get(scheduleId);
    if (!schedule || (schedule.status !== "scheduled" && schedule.status !== "paused")) return;

    const currentTime = now();
    if (isExpired(schedule, currentTime)) {
      await expire(schedule);
      return;
    }
    if (schedule.fireAt == null || schedule.fireAt > currentTime) {
      arm(schedule);
      return;
    }

    if (options.sessionState(schedule.sessionId) !== "active") {
      if (!quarantineInactiveProviderSchedule(schedule)) {
        markTerminal(schedule, "cancelled");
        pruneTerminalHistory();
      }
      clearTimer(schedule.id);
      await persist();
      await emitTransition(schedule, schedule.status);
      return;
    }

    if (isEffectivelyPaused(schedule)) {
      if (schedule.status !== "paused") {
        schedule.status = "paused";
        await persist();
        await emitTransition(schedule, "paused");
      }
      return;
    }

    // Busy targets stay claimable until their next safe turn boundary. This
    // check must happen before the durable row transitions to `fired`: Claude's
    // native turn can otherwise arrive in the small persistence window and
    // miss claimNativeFire, leaving both native and ADE delivery active.
    if (isDeferred(options.shouldDefer?.(cloneSchedule(schedule)))) {
      armBusyDeferRetry(schedule);
      return;
    }

    // Quota and the unattended cap are asked before the check: holding the
    // fire costs nothing, and it must never fall into the 20 s busy retry.
    if (await holdForQuotaOrCap(schedule)) return;
    if (disposed || schedules.get(scheduleId) !== schedule || schedule.status !== "scheduled") return;

    // The check runs before the claim: a brain that dies mid-check (up to a
    // minute) then leaves no claim behind for the others to wait on. Brains
    // sharing a project may each run it; the claim still picks one verdict.
    let checkRun: ChatScheduledWorkCheckRun | null = null;
    if (schedule.kind === "cron" && schedule.check && options.runCheck) {
      inFlight.add(scheduleId);
      try {
        checkRun = await options.runCheck(cloneSchedule(schedule));
      } catch (error) {
        checkRun = { ok: false, detail: error instanceof Error ? error.message : String(error) };
      } finally {
        inFlight.delete(scheduleId);
      }
      // A cancel, a pause or a replacement can land while the check runs; it wins.
      if (disposed || schedules.get(scheduleId) !== schedule || schedule.status !== "scheduled") return;
      // So can the chat ending: rerun from the top, which settles an ended chat's row.
      if (options.sessionState(schedule.sessionId) !== "active") {
        await processDue(scheduleId, overdueWhenArmed);
        return;
      }
      // A long check can run past the routine's expiry.
      if (isExpired(schedule)) {
        await expire(schedule);
        return;
      }
      // The chat can get busy during a long check.
      if (isDeferred(options.shouldDefer?.(cloneSchedule(schedule)))) {
        armBusyDeferRetry(schedule);
        return;
      }
    }

    // One delivery per chat at a time. Two wakes due on the same tick both
    // pass shouldDefer before either turn starts, and the second then fails as
    // "Turn already active" after its occurrence (and its check's news) was
    // spent. The later one waits and is deferred by the busy turn instead.
    if (deliveryHeld(schedule.sessionId)) {
      armBusyDeferRetry(schedule);
      return;
    }
    const claimedFireAt = schedule.fireAt;
    if (options.claimFire && !options.claimFire(cloneSchedule(schedule))) {
      await followClaimOwner(schedule);
      return;
    }

    // Taken only once a wake is decided (below); a quiet check holds nothing.
    let delivery: { startedAt: number } | null = null;
    try {
      inFlight.add(scheduleId);
      let checkWake: ChatScheduledWorkCheckWake | undefined;
      // An undelivered wake must stay news for the next attempt, so its check state is put back.
      const previousCheck = snapshotCheckState(schedule);
      if (checkRun) {
        const run = checkRun;
        const decision = decideScheduledWorkCheck(schedule, run);
        // A check that wakes is stamped with the fire's own time, so a reader can
        // tell it from a later quiet one.
        setCheckState(schedule, {
          checkHash: decision.checkHash,
          checkFailing: decision.checkFailing,
          lastCheckedAt: decision.wake ? currentTime : now(),
          quietChecks: (schedule.quietChecks ?? 0) + (decision.wake ? 0 : 1),
        });
        if (!decision.wake) {
          // Nothing new: the occurrence is spent without a turn. Its claim
          // stays, so another brain follows the moved fireAt instead.
          const previousFireAt = schedule.fireAt;
          schedule.fireAt = nextCronOccurrence(schedule, now());
          inFlight.delete(scheduleId);
          try {
            await persist();
          } catch (error) {
            // Unsaved: give up the claim (keyed by the old occurrence), put the
            // occurrence and its check state back and try again soon, like an
            // undelivered wake. A replacement row armed its own timer.
            options.releaseFire?.({ ...cloneSchedule(schedule), fireAt: previousFireAt });
            if (schedules.get(scheduleId) === schedule) {
              schedule.fireAt = previousFireAt;
              setCheckState(schedule, previousCheck);
              armBusyDeferRetry(schedule);
            }
            throw error;
          }
          await emitTransition(schedule, schedule.status);
          // A replacement row armed its own timer; re-arm only the stored row.
          if (schedules.get(scheduleId) === schedule) arm(schedule);
          return;
        }
        checkWake = {
          because: decision.because ?? "changed",
          detail: run.detail,
          ...(run.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
        };
      }
      // In multi-brain setups, another brain can have paused or cancelled this
      // row since this one last looked. The shared unattended ledger is synced
      // too, before the final rapid-cap check, so a surviving brain taking over
      // a chat sees fires another brain already delivered.
      if (options.claimFire) {
        try {
          const shared = normalizeState(await options.loadState());
          if (countsTowardUnattendedCap(schedule)) adoptSharedUnattendedLedger(schedule.sessionId, shared);
          adoptSharedChanges(shared);
        } catch {
          // Best-effort refresh; fall back to local ledger if shared state cannot be read.
        }
        if (disposed || schedules.get(scheduleId) !== schedule || schedule.status !== "scheduled" || schedule.fireAt !== claimedFireAt) {
          setCheckState(schedule, previousCheck);
          options.releaseFire?.({ ...cloneSchedule(schedule), fireAt: claimedFireAt });
          inFlight.delete(scheduleId);
          if (schedules.get(scheduleId) === schedule && schedule.fireAt !== claimedFireAt) arm(schedule);
          return;
        }
        // Another routine for this chat may have taken the delivery slot or
        // started a turn while `loadState()` awaited; re-check before taking it.
        if (deliveryHeld(schedule.sessionId) || isDeferred(options.shouldDefer?.(cloneSchedule(schedule)))) {
          setCheckState(schedule, previousCheck);
          options.releaseFire?.(cloneSchedule(schedule));
          inFlight.delete(scheduleId);
          armBusyDeferRetry(schedule);
          return;
        }
      }
      // Re-evaluate the unattended runaway cap right before committing the wake
      // (synchronously after `runCheck` and delivery guards) so concurrent due
      // routines cannot slip past the cap.
      if (
        countsTowardUnattendedCap(schedule)
        && unattendedFireLedgerOverCap(ledgerAfterFire(schedule, now()))
      ) {
        setCheckState(schedule, previousCheck);
        options.releaseFire?.(cloneSchedule(schedule));
        inFlight.delete(scheduleId);
        await holdUnattendedFire(schedule, "unattended_cap", UNATTENDED_CAP_OUTCOME_SUMMARY);
        return;
      }
      // No await since deliveryHeld() above, so no other wake took the chat meanwhile.
      delivery = { startedAt: now() };
      deliveringSessions.set(schedule.sessionId, delivery);
      const lateThresholdMs = nativeFireGraceMs(schedule) + TIMER_LATE_TOLERANCE_MS;
      const late = overdueWhenArmed || currentTime - schedule.fireAt > lateThresholdMs;
      const previousLastFiredAt = schedule.lastFiredAt;
      const previousManual = schedule.lastFireManual;
      const previousLateFlag = schedule.lateFlag;
      schedule.status = "fired";
      delete schedule.lastFireManual;
      schedule.lastFiredAt = currentTime;
      schedule.lateFlag = late;
      const unattendedRecord = recordUnattendedFire(schedule, currentTime);
      // A replacement copied this attempt's fields; when nothing reached the
      // chat, the check's news and the last-fired time go back on it too.
      const undoUndeliveredOn = (replacement: ChatScheduledWorkRecord): void => {
        if (replacement.check === schedule.check && replacement.checkHash === schedule.checkHash) {
          setCheckState(replacement, previousCheck);
        }
        if (replacement.lastFiredAt === currentTime) {
          if (previousLastFiredAt == null) delete replacement.lastFiredAt;
          else replacement.lastFiredAt = previousLastFiredAt;
          replacement.lastFireManual = previousManual;
        }
      };
      try {
        await persist();
      } catch (error) {
        // Nothing was delivered: give the occurrence back so a later attempt,
        // here or in another brain, can claim it.
        schedule.status = "scheduled";
        if (previousLastFiredAt == null) delete schedule.lastFiredAt;
        else schedule.lastFiredAt = previousLastFiredAt;
        schedule.lastFireManual = previousManual;
        schedule.lateFlag = previousLateFlag;
        setCheckState(schedule, previousCheck);
        undoUnattendedFire(schedule, unattendedRecord);
        inFlight.delete(scheduleId);
        options.releaseFire?.(cloneSchedule(schedule));
        armBusyDeferRetry(schedule);
        throw error;
      }
      // A cancel of another brain is taken over by that save: this row then did not fire.
      if ((schedule.status as ChatScheduledWorkStatus) === "fired") await emitTransition(schedule, "fired");

      // A cancel (a user message, a superseding schedule) can land inside those
      // awaits. The row is the durable record of intent; once it is cancelled,
      // delivery must not happen. Re-read it rather than trust the pre-await
      // snapshot, and release the in-flight claim before returning so this id can
      // arm again later.
      const afterPersist = schedules.get(scheduleId);
      if (afterPersist !== schedule) {
        // Replaced: nothing went out, so the occurrence goes back and the new row runs on its own terms.
        undoUnattendedFire(schedule, unattendedRecord);
        inFlight.delete(scheduleId);
        options.releaseFire?.(cloneSchedule(schedule));
        if (afterPersist) {
          if (afterPersist.status === "fired") undoUndeliveredOn(afterPersist);
          await settleReplacement(afterPersist, false);
        }
        return;
      }
      if (afterPersist.status !== "fired") {
        undoUnattendedFire(schedule, unattendedRecord);
        inFlight.delete(scheduleId);
        return;
      }

      let complete = false;
      let refused = false;
      let retry = false;
      let holdUntilPerson = false;
      let outcomeSummary: string | undefined;
      try {
        const result = await options.fire(cloneSchedule(schedule), { late, ...(checkWake ? { check: checkWake } : {}) });
        refused = result != null && "refused" in result && result.refused === true;
        complete = result != null && "complete" in result && result.complete === true;
        retry = result != null && "retry" in result && result.retry === true;
        holdUntilPerson = retry && result != null && "holdUntilPerson" in result && result.holdUntilPerson === true;
        if (result != null && "outcomeSummary" in result && result.outcomeSummary) {
          outcomeSummary = result.outcomeSummary;
        }
      } catch {
        // A delivery may have reached the session before its caller failed. Keep
        // one-shots fired and advance crons so a retry cannot double-deliver.
      } finally {
        inFlight.delete(scheduleId);
      }

      const current = schedules.get(scheduleId);
      if (!current || current.status === "cancelled" || current.status === "done") return;
      // Replaced mid-delivery: the old result settles only the old occurrence's
      // claim. A delivered one-shot settles below as usual, so it never sends twice.
      if (current !== schedule && (retry || current.kind === "cron")) {
        if (retry) {
          undoUnattendedFire(schedule, unattendedRecord);
          options.releaseFire?.(cloneSchedule(schedule));
          if (current.status === "fired") undoUndeliveredOn(current);
        }
        await settleReplacement(current, !retry);
        return;
      }
      if (retry) {
        undoUnattendedFire(schedule, unattendedRecord);
        options.releaseFire?.(cloneSchedule(current));
        current.status = isEffectivelyPaused(current) ? "paused" : "scheduled";
        if (previousLastFiredAt == null) delete current.lastFiredAt;
        else current.lastFiredAt = previousLastFiredAt;
        current.lastFireManual = previousManual;
        current.lateFlag = previousLateFlag;
        setCheckState(current, previousCheck);
        delete current.activeTurnId;
        if (holdUntilPerson) {
          // No busy retry: the row waits paused until the person writes there.
          current.pausedFlag = true;
          current.autoPauseReason = "wake_chain";
          current.status = "paused";
          current.outcomeSummary = WAKE_CHAIN_HOLD_OUTCOME_SUMMARY;
        }
        try {
          await persist();
        } catch (error) {
          // The wake was refused, so it is safe to try again; without this the row has no timer.
          if (current.status === "scheduled") armBusyDeferRetry(current);
          throw error;
        }
        await emitTransition(current, current.status);
        if (current.status === "scheduled") armBusyDeferRetry(current);
        return;
      }
      if (outcomeSummary) current.outcomeSummary = outcomeSummary;
      if (current.kind !== "cron") {
        if (!complete) return;
        markTerminal(current, "done");
        pruneTerminalHistory();
        await persist();
        await emitTransition(current, "done");
        return;
      }

      // A fast turn can settle and move the next run before fire() returns.
      if (current.fireAt == null || current.fireAt <= now()) current.fireAt = nextCronOccurrence(current, now());
      const refusedRuns = refused ? (current.refusedRuns ?? 0) + 1 : 0;
      // A refusal before the turn starts says nothing about Zen availability.
      if (refusedRuns >= MAX_REFUSED_CRON_RUNS) {
        // Counted anew once a person resumes it or writes in the chat.
        delete current.refusedRuns;
        await holdUnattendedFire(current, "unattended_cap", refusedRunsOutcomeSummary(refusedRuns, outcomeSummary));
        return;
      }
      if (refusedRuns > 0) current.refusedRuns = refusedRuns;
      else delete current.refusedRuns;
      current.status = isEffectivelyPaused(current) ? "paused" : "scheduled";
      await persist();
      await emitTransition(current, current.status);
      arm(current);
    } finally {
      if (delivery && deliveringSessions.get(schedule.sessionId) === delivery) {
        deliveringSessions.delete(schedule.sessionId);
      }
    }
  };

  /**
   * Another brain claimed this occurrence. Its delivery may still be retried
   * or never start, so settle nothing on its behalf: adopt the outcome it
   * persisted (started, finished, or a cron moved to its next occurrence) and
   * check again later until there is one.
   */
  const followClaimOwner = async (schedule: ChatScheduledWorkRecord): Promise<void> => {
    clearTimer(schedule.id);
    let persisted: ChatScheduledWorkRecord | undefined;
    try {
      const loaded = normalizeState(await options.loadState());
      adoptSharedUnattendedLedger(schedule.sessionId, loaded);
      persisted = loaded.schedules.find((candidate) => candidate.id === schedule.id);
    } catch {
      // Unreadable shared state: look again at the next check.
    }
    // A cron stays armed here for its later occurrences, so wait for the owner
    // to move it on; a one-shot the owner started is settled by the owner. An
    // older fireAt is a stale write, not the owner's outcome.
    const ownerMoved = persisted != null && (
      isTerminal(persisted)
      || (persisted.status !== "fired" && persisted.fireAt != null && schedule.fireAt != null && persisted.fireAt > schedule.fireAt)
      || (persisted.status === "fired" && schedule.kind !== "cron")
    );
    if (!ownerMoved || !persisted || schedules.get(schedule.id) !== schedule) {
      armBusyDeferRetry(schedule);
      return;
    }
    schedule.status = persisted.status;
    schedule.fireAt = persisted.fireAt;
    schedule.lastFiredAt = persisted.lastFiredAt;
    schedule.lastFireManual = persisted.lastFireManual;
    schedule.lateFlag = persisted.lateFlag;
    schedule.terminalAt = persisted.terminalAt;
    // The owner ran the check too; keep its verdict so this brain doesn't report the same news again.
    setCheckState(schedule, snapshotCheckState(persisted));
    // Its refused runs count here too.
    if (persisted.refusedRuns) schedule.refusedRuns = persisted.refusedRuns;
    else delete schedule.refusedRuns;
    takeNewerZenLimit(schedule, persisted);
    // An owner that knows no pause times (an older version) had its status taken over above.
    if (persisted.pauseChangedAt != null && persisted.pauseChangedAt !== schedule.pauseChangedAt) {
      if (takeNewerPause(schedule, persisted)) savedPauses.set(schedule.id, pauseOf(schedule));
      if (schedule.status === "scheduled" || schedule.status === "paused") {
        schedule.status = isEffectivelyPaused(schedule) ? "paused" : "scheduled";
      }
    }
    if (isTerminal(schedule)) pruneTerminalHistory();
    else if (schedule.status === "scheduled") arm(schedule);
    await emitTransition(schedule, schedule.status);
  };

  const armBusyDeferRetry = (schedule: ChatScheduledWorkRecord): void => {
    clearTimer(schedule.id);
    if (disposed || inFlight.has(schedule.id) || schedule.status !== "scheduled") return;
    const retryAt = now() + BUSY_DEFER_RETRY_MS;
    const nextAt = schedule.expiresAt == null
      ? retryAt
      : Math.min(retryAt, schedule.expiresAt);
    const handle = timers.setTimeout(() => {
      timerHandles.delete(schedule.id);
      void processDue(schedule.id, false).catch(() => undefined);
    }, Math.max(0, nextAt - now()));
    timerHandles.set(schedule.id, handle);
  };

  const arm = (schedule: ChatScheduledWorkRecord): void => {
    clearTimer(schedule.id);
    if (disposed || inFlight.has(schedule.id) || schedule.status !== "scheduled") return;
    // Claude normally fires at fireAt (plus provider jitter). ADE waits through
    // this grace window so claimNativeFire can claim the row first; this timer
    // remains the backstop for busy, skipped, or dead provider processes.
    const providerAdjustedFireAt = schedule.fireAt == null
      ? undefined
      : schedule.fireAt + nativeFireGraceMs(schedule);
    const nextAt = schedule.expiresAt == null
      ? providerAdjustedFireAt
      : providerAdjustedFireAt == null
        ? schedule.expiresAt
        : Math.min(providerAdjustedFireAt, schedule.expiresAt);
    if (nextAt == null || !Number.isFinite(nextAt)) return;

    const currentTime = now();
    const overdueWhenArmed = providerAdjustedFireAt != null && providerAdjustedFireAt < currentTime;
    const delay = Math.min(MAX_TIMER_DELAY_MS, Math.max(0, nextAt - currentTime));
    const handle = timers.setTimeout(() => {
      timerHandles.delete(schedule.id);
      void processDue(schedule.id, overdueWhenArmed).catch(() => undefined);
    }, delay);
    timerHandles.set(schedule.id, handle);
  };

  /**
   * After a restart: whether a one-shot that was claimed never reached its
   * chat. A turn starts within moments of the fire, so one claimed just now may
   * still be another brain's delivery in progress; it is looked at again once
   * that window has passed. A delivery that may have happened is never redone.
   */
  const unstartedFireToGiveBack = async (
    schedule: ChatScheduledWorkRecord,
  ): Promise<"give_back" | "keep" | "wait"> => {
    if (schedule.activeTurnId || !options.wakeMessageRecorded) return "keep";
    const remainingMs = (schedule.lastFiredAt ?? 0) + UNSTARTED_FIRE_SETTLE_MS - now();
    if (remainingMs > 0) {
      clearTimer(schedule.id);
      timerHandles.set(schedule.id, timers.setTimeout(() => {
        timerHandles.delete(schedule.id);
        void reconcileSchedule(schedule).catch(() => undefined);
      }, remainingMs));
      return "wait";
    }
    try {
      const recorded = await options.wakeMessageRecorded(cloneSchedule(schedule));
      // A cancel or a starting turn can land during the read; it decides then.
      if (schedules.get(schedule.id) !== schedule || schedule.status !== "fired" || schedule.activeTurnId) return "wait";
      return recorded ? "keep" : "give_back";
    } catch {
      return schedules.get(schedule.id) !== schedule || schedule.status !== "fired" || schedule.activeTurnId ? "wait" : "keep";
    }
  };

  const reconcileSchedule = async (schedule: ChatScheduledWorkRecord): Promise<void> => {
    if (schedule.status === "done" || schedule.status === "cancelled") return;
    if (isExpired(schedule)) {
      markTerminal(schedule, "cancelled");
      pruneTerminalHistory();
      await persist();
      await emitTransition(schedule, "cancelled");
      return;
    }
    if (options.sessionState(schedule.sessionId) !== "active") {
      if (!quarantineInactiveProviderSchedule(schedule)) {
        markTerminal(schedule, "cancelled");
        pruneTerminalHistory();
      }
      await persist();
      await emitTransition(schedule, schedule.status);
      return;
    }

    if (schedule.status === "fired") {
      if (schedule.kind === "cron") {
        // An interrupted Run now did not consume the next automatic tick.
        if (!schedule.lastFireManual || schedule.fireAt == null || schedule.fireAt <= now()) {
          schedule.fireAt = nextCronOccurrence(schedule, Math.max(now(), schedule.lastFiredAt ?? 0));
        }
        schedule.status = isEffectivelyPaused(schedule) ? "paused" : "scheduled";
      } else {
        // A persisted fired one-shot was already claimed before the previous
        // process exited. Hand back one whose turn never started; complete the
        // rest without delivery so restore preserves at-most-once semantics.
        const giveBack = await unstartedFireToGiveBack(schedule);
        if (giveBack === "wait") return;
        if (giveBack === "give_back") {
          options.releaseFire?.(cloneSchedule(schedule));
          schedule.status = isEffectivelyPaused(schedule) ? "paused" : "scheduled";
          delete schedule.lastFiredAt;
          delete schedule.activeTurnId;
          await persist();
          await emitTransition(schedule, schedule.status);
          arm(schedule);
          return;
        }
        markTerminal(schedule, "done");
        pruneTerminalHistory();
      }
      delete schedule.activeTurnId;
      await persist();
      await emitTransition(schedule, schedule.status);
    } else if (schedule.status === "scheduled" || schedule.status === "paused") {
      if (schedule.kind === "cron" && schedule.fireAt == null && schedule.cron) {
        schedule.fireAt = nextChatScheduledCronFireAt(schedule.cron, now(), schedule.timeZone) ?? undefined;
      }
      const nextStatus = isEffectivelyPaused(schedule) ? "paused" : "scheduled";
      if (nextStatus !== schedule.status) {
        schedule.status = nextStatus;
        // The wait for Resume is not stored, so it needs no write (`storedSchedules`).
        if (nextStatus === "scheduled" || isPausedForEveryone(schedule)) await persist();
        await emitTransition(schedule, nextStatus);
      }
    }
    arm(schedule);
  };

  const start = async (): Promise<void> => {
    if (started) return;
    if (startPromise) return startPromise;
    if (disposed) throw new Error("Chat scheduled work scheduler has been disposed");

    startPromise = (async () => {
      const state = normalizeState(await options.loadState());
      schedules.clear();
      pausedSessionIds.clear();
      sessionPauseChanges.clear();
      savedPauses.clear();
      let migrated = false;
      for (const schedule of state.schedules) {
        savedPauses.set(schedule.id, pauseOf(schedule));
        // Pre-1.2.27 builds persisted cron-tool placeholders before Claude
        // returned its canonical id. They are never provider jobs and cannot
        // be deleted through CronDelete, so they must never be restored.
        if (schedule.id.startsWith(LEGACY_PROVISIONAL_CRON_PREFIX)) {
          migrated = true;
          continue;
        }
        // Every pre-1.2.27 active row came from Claude scheduled tools but was
        // persisted without provider metadata. Quarantine it instead of
        // deleting or firing it: Claude remains the execution owner, while
        // Settings can cancel it and an authoritative provider snapshot can
        // retire it. `wakeup:<session>` is ADE's local alias, not a provider id.
        if (
          typeof schedule.durable !== "boolean"
          && schedule.status !== "done"
          && schedule.status !== "cancelled"
        ) {
          schedule.pausedFlag = true;
          schedule.status = "paused";
          schedule.durable = true;
          schedule.provider = "claude";
          if (!schedule.id.startsWith("wakeup:")) {
            schedule.providerScheduleId = schedule.id;
          }
          migrated = true;
        }
        schedules.set(schedule.id, schedule);
      }
      for (const sessionId of state.pausedSessionIds) pausedSessionIds.add(sessionId);
      for (const [sessionId, changedAt] of Object.entries(state.sessionPauseChanges ?? {})) {
        if (options.sessionState(sessionId) !== "missing") sessionPauseChanges.set(sessionId, changedAt);
      }
      unattendedLedgers.clear();
      for (const [sessionId, ledger] of Object.entries(state.unattended ?? {})) {
        // A ledger for a chat that is over is pure retention.
        if (options.sessionState(sessionId) !== "active") {
          migrated = true;
          continue;
        }
        unattendedLedgers.set(sessionId, ledger);
      }
      migrated = pruneTerminalHistory() || migrated;
      waitingIds.clear();
      const pending = [...schedules.values()].filter((schedule) => !isTerminal(schedule));
      for (const schedule of options.startedHere?.withoutNote(pending) ?? []) waitingIds.add(schedule.id);
      started = true;
      for (const schedule of schedules.values()) await reconcileSchedule(schedule);
      if (migrated) await persist();
    })();
    return startPromise;
  };

  const updatePauseStatuses = async (sessionId?: string): Promise<void> => {
    const transitions: ChatScheduledWorkRecord[] = [];
    for (const schedule of schedules.values()) {
      if (sessionId != null && schedule.sessionId !== sessionId) continue;
      if (schedule.status !== "scheduled" && schedule.status !== "paused") continue;
      const nextStatus = isEffectivelyPaused(schedule) ? "paused" : "scheduled";
      if (nextStatus === schedule.status) continue;
      schedule.status = nextStatus;
      transitions.push(schedule);
    }
    await persist();
    for (const schedule of transitions) await emitTransition(schedule, schedule.status);
    for (const schedule of schedules.values()) {
      if (sessionId == null || schedule.sessionId === sessionId) arm(schedule);
    }
  };

  const clearZenLimits = (schedule: ChatScheduledWorkRecord): void => {
    if (!schedule.zenLimitedRuns) return;
    const delayed = schedule.zenLimitedRuns >= ZEN_LIMIT_THRESHOLD;
    schedule.zenLimitChangedAt = Math.max(now(), (schedule.zenLimitChangedAt ?? 0) + 1);
    delete schedule.zenLimitedRuns;
    if (!delayed) return;
    if (schedule.outcomeSummary === ZEN_LIMIT_SUMMARY) delete schedule.outcomeSummary;
    // A reply or a successful Run now can end the wait early.
    const next = nextCronOccurrence(schedule, now());
    if (next != null && schedule.fireAt != null && next < schedule.fireAt) schedule.fireAt = next;
  };

  /** True if a repeated limit moved the timer. Keep the original cron and
   * time zone, including the last chance before a long gap or expiry. */
  const recordZenLimit = (schedule: ChatScheduledWorkRecord, resetAt: number | null): boolean => {
    if (schedule.lastFireManual || isTerminal(schedule) || isEffectivelyPaused(schedule)) return false;
    schedule.zenLimitChangedAt = Math.max(now(), (schedule.zenLimitChangedAt ?? 0) + 1);
    const runs = (schedule.zenLimitedRuns ?? 0) + 1;
    if (runs < ZEN_LIMIT_THRESHOLD) {
      schedule.zenLimitedRuns = runs;
      return false;
    }
    const at = now();
    const hasReset = resetAt != null && resetAt > at;
    const retryAt = hasReset ? resetAt : Math.floor(at / 60_000) * 60_000 + ZEN_RETRY_GAP_MS;
    const next = nextCronOccurrence(schedule, at);
    if (next == null || next >= retryAt || isExpired(schedule, next)) return false;
    let retry = nextCronOccurrence(schedule, retryAt - 1);
    if (retry == null || isExpired(schedule, retry) || (!hasReset && retry - next > ZEN_RETRY_GAP_MS)) {
      // Preserve one last real tick before expiry or a long gap. Search by
      // time so a distant reset doesn't require enumerating every minute.
      let end = Math.min(retryAt, schedule.expiresAt ?? retryAt);
      retry = next;
      while (end - retry > 60_000) {
        const middle = retry + Math.floor((end - retry) / 2);
        const tick = nextCronOccurrence(schedule, middle - 1);
        if (tick != null && tick >= middle && tick < end) retry = tick;
        else end = middle;
      }
      if (retry === next) return false;
    }
    schedule.zenLimitedRuns = runs;
    schedule.fireAt = retry;
    schedule.outcomeSummary = ZEN_LIMIT_SUMMARY;
    return true;
  };

  return {
    start,

    dispose(): void {
      disposed = true;
      for (const scheduleId of [...timerHandles.keys()]) clearTimer(scheduleId);
    },

    async upsert(input, upsertOptions): Promise<ChatScheduledWorkRecord> {
      await start();
      const previous = schedules.get(input.id);
      // A CLI destination id is stable across retries, but changes on each
      // move. Keep a retry's local decisions, including a cancel or a fire.
      if (upsertOptions?.fromCliMove && previous?.sessionId === input.sessionId) return cloneSchedule(previous);
      // Returning to this computer replaces the old move's cancelled copy.
      // Only its terminal timestamp matters for ordering across brains.
      const existing = upsertOptions?.fromCliMove && previous?.status === "cancelled" ? undefined : previous;
      const schedule: ChatScheduledWorkRecord = {
        ...existing,
        ...input,
        createdAt: input.createdAt ?? existing?.createdAt ?? now(),
        status: input.status ?? existing?.status ?? "scheduled",
        pausedFlag: input.pausedFlag ?? existing?.pausedFlag ?? false,
        lateFlag: input.lateFlag ?? existing?.lateFlag ?? false,
        // A provider's list only names the row again: that sets nothing, and undoes no cancel.
        armedAt: upsertOptions?.fromSnapshot && existing && !isTerminal(existing) ? existing.armedAt : Math.max(now(), (previous?.terminalAt ?? 0) + 1),
      };
      delete schedule.madeElsewhere;
      if (!isTerminal(schedule) && !(upsertOptions?.fromSnapshot && waitingIds.has(schedule.id))) startHere(schedule);
      // Re-registered unpaused: the scheduler's own pause no longer describes it.
      if (!schedule.pausedFlag) delete schedule.autoPauseReason;
      if (schedule.kind === "cron" && schedule.fireAt == null && schedule.cron) {
        schedule.fireAt = nextChatScheduledCronFireAt(schedule.cron, now(), schedule.timeZone) ?? undefined;
      }
      if (schedule.status === "scheduled" || schedule.status === "paused") {
        schedule.status = isEffectivelyPaused(schedule) ? "paused" : "scheduled";
      }
      if (options.sessionState(schedule.sessionId) !== "active") {
        if (!quarantineInactiveProviderSchedule(schedule)) {
          markTerminal(schedule, "cancelled");
          pruneTerminalHistory();
        }
      } else if (!isTerminal(schedule)) {
        delete schedule.terminalAt;
      } else if (schedule.terminalAt == null) {
        schedule.terminalAt = Math.max(now(), schedule.armedAt ?? 0);
      }
      schedules.set(schedule.id, schedule);
      try {
        await persist();
      } catch (error) {
        // A retry looks up the same durable id. Never let a failed insert
        // look like an already armed routine, or undo a newer upsert.
        if (!existing && schedules.get(schedule.id) === schedule) {
          if (previous) schedules.set(schedule.id, previous);
          else schedules.delete(schedule.id);
        }
        throw error;
      }
      await emitTransition(schedule, schedule.status);
      arm(schedule);
      return cloneSchedule(schedule);
    },

    async cancel(scheduleId, check): Promise<ChatScheduledWorkRecord | null> {
      await start();
      const schedule = schedules.get(scheduleId);
      if (!schedule) return null;
      check?.(schedule);
      clearTimer(scheduleId);
      if (schedule.status !== "cancelled") {
        markTerminal(schedule, "cancelled");
        pruneTerminalHistory();
        await persist();
        await emitTransition(schedule, "cancelled");
      }
      return cloneSchedule(schedule);
    },

    async markFired(scheduleId): Promise<ChatScheduledWorkRecord | null> {
      await start();
      const schedule = schedules.get(scheduleId);
      if (!schedule) return null;
      // A fire ADE already claimed for a running turn settles when that turn
      // finishes (`recordTurnFinished`), which also records its outcome.
      if (
        schedule.kind === "cron"
        || isTerminal(schedule)
        || inFlight.has(scheduleId)
        || (schedule.status === "fired" && schedule.activeTurnId)
      ) {
        return cloneSchedule(schedule);
      }
      clearTimer(scheduleId);
      if (schedule.lastFiredAt == null) schedule.lastFiredAt = schedule.fireAt ?? now();
      delete schedule.activeTurnId;
      markTerminal(schedule, "done");
      pruneTerminalHistory();
      await persist();
      await emitTransition(schedule, "done");
      return cloneSchedule(schedule);
    },

    async setSchedulePaused(scheduleId, paused, pauseOptions): Promise<ChatScheduledWorkRecord | null> {
      await start();
      const schedule = schedules.get(scheduleId);
      if (!schedule || isTerminal(schedule)) return schedule ? cloneSchedule(schedule) : null;
      pauseOptions?.check?.(schedule);
      const previousStatus = schedule.status;
      schedule.pausedFlag = paused;
      // A person decided: their pause is not one a reply lifts, and their
      // resume starts the chat's unattended streak over.
      delete schedule.autoPauseReason;
      // Also when nothing changes here: another brain can hold the opposite.
      stampPause(schedule);
      if (!paused) clearUnattendedFires(schedule.sessionId);
      if (!paused) clearZenLimits(schedule);
      if (!paused && pauseOptions?.resumeHere) startHere(schedule);
      if (schedule.status === "scheduled" || schedule.status === "paused") {
        schedule.status = isEffectivelyPaused(schedule) ? "paused" : "scheduled";
      }
      await persist();
      if (schedule.status !== previousStatus) await emitTransition(schedule, schedule.status);
      arm(schedule);
      return cloneSchedule(schedule);
    },

    async runNow(scheduleId, runOptions): Promise<{ fired: boolean; reason?: string }> {
      const byPerson = runOptions?.byPerson === true;
      await start();
      // Another brain can have finished or cancelled it since this one last looked (as before a timer's own fire).
      if (options.claimFire) {
        try {
          adoptSharedChanges(normalizeState(await options.loadState()));
        } catch {
          // Unreadable shared state: this brain's own copy is the best there is.
        }
      }
      const schedule = schedules.get(scheduleId);
      if (!schedule) return { fired: false, reason: "That scheduled item no longer exists." };
      if (isTerminal(schedule)) return { fired: false, reason: "That scheduled item has already finished." };
      if (waitingIds.has(scheduleId) && !byPerson) return { fired: false, reason: MADE_ELSEWHERE_OUTCOME_SUMMARY };
      if (inFlight.has(scheduleId) || schedule.status === "fired") {
        return { fired: false, reason: "It is running right now." };
      }
      if (options.sessionState(schedule.sessionId) !== "active") {
        return { fired: false, reason: "Its chat has ended." };
      }
      const deferred = options.shouldDefer?.(cloneSchedule(schedule));
      if (isDeferred(deferred)) {
        return { fired: false, reason: typeof deferred === "object" ? deferred.reason : CHAT_BUSY_REASON };
      }
      // Another wake is being sent to this chat right now.
      if (deliveryHeld(schedule.sessionId)) return { fired: false, reason: CHAT_BUSY_REASON };
      // The same shared claim a timer fire takes, on the occurrence this run
      // stands in for: another brain's timer (or its own Run now) for it then
      // loses the claim instead of delivering a second time.
      const claimed = cloneSchedule(schedule);
      if (options.claimFire && !options.claimFire(claimed)) {
        return { fired: false, reason: `Another ${BRAND.NAME} is running it right now.` };
      }
      inFlight.add(scheduleId);
      clearTimer(scheduleId);
      // No await since deliveryHeld() above; released once the send returns.
      const delivery = { startedAt: now() };
      deliveringSessions.set(schedule.sessionId, delivery);
      const releaseDelivery = (): void => {
        if (deliveringSessions.get(schedule.sessionId) === delivery) deliveringSessions.delete(schedule.sessionId);
      };
      const previousLastFiredAt = schedule.lastFiredAt;
      const previousManual = schedule.lastFireManual;
      const previousFireAt = schedule.fireAt;
      // A cron's occurrence stays where it was unless it came due meanwhile;
      // its claim goes back then, or the real fire would find it taken.
      const releaseUnusedClaim = (current: ChatScheduledWorkRecord | undefined): void => {
        // An immediate success can end a Zen delay before Run now returns.
        // Its earlier next tick did not consume the original, later one.
        if (!current || current.fireAt === previousFireAt || (previousFireAt != null && previousFireAt > now())) {
          options.releaseFire?.(claimed);
        }
      };
      schedule.status = "fired";
      if (schedule.kind === "cron") schedule.lastFireManual = true;
      schedule.lastFiredAt = now();
      // A person pressed Run now: the chat's unattended streak starts over.
      // An agent's Run now is unattended work like any other.
      if (byPerson) clearUnattendedFires(schedule.sessionId);
      // Outside the delivery's try: a failed save delivered nothing, so the row
      // goes back exactly as it was and the claim is released.
      try {
        await persist();
      } catch (error) {
        schedule.status = isEffectivelyPaused(schedule) ? "paused" : "scheduled";
        if (previousLastFiredAt == null) delete schedule.lastFiredAt;
        else schedule.lastFiredAt = previousLastFiredAt;
        schedule.lastFireManual = previousManual;
        inFlight.delete(scheduleId);
        releaseDelivery();
        options.releaseFire?.(claimed);
        arm(schedule);
        return {
          fired: false,
          reason: `${BRAND.NAME} could not save the run, so nothing was sent. ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      // That save took over another brain's cancel or finish of it.
      if (isTerminal(schedule)) {
        inFlight.delete(scheduleId);
        releaseDelivery();
        options.releaseFire?.(claimed);
        return { fired: false, reason: "That scheduled item has already finished." };
      }
      let complete = false;
      let refused = false;
      let retry = false;
      let holdUntilPerson = false;
      let outcomeSummary: string | undefined;
      try {
        await emitTransition(schedule, "fired");
        const result = await options.fire(cloneSchedule(schedule), { late: false, manual: true, byPerson });
        refused = result != null && "refused" in result && result.refused === true;
        complete = result != null && "complete" in result && result.complete === true;
        retry = result != null && "retry" in result && result.retry === true;
        holdUntilPerson = retry && result != null && "holdUntilPerson" in result && result.holdUntilPerson === true;
        if (result != null && "outcomeSummary" in result && result.outcomeSummary) outcomeSummary = result.outcomeSummary;
      } catch {
        // A delivery may have reached the chat before its caller failed; the
        // row settles the same way a timer fire's would.
      } finally {
        inFlight.delete(scheduleId);
        releaseDelivery();
      }
      const current = schedules.get(scheduleId);
      if (!current || current.status === "cancelled" || current.status === "done") return { fired: !retry };
      if (outcomeSummary) current.outcomeSummary = outcomeSummary;
      if (retry) {
        options.releaseFire?.(claimed);
        // It can be paused or resumed during the attempt.
        current.status = isEffectivelyPaused(current) ? "paused" : "scheduled";
        if (previousLastFiredAt == null) delete current.lastFiredAt;
        else current.lastFiredAt = previousLastFiredAt;
        current.lastFireManual = previousManual;
        delete current.activeTurnId;
        await persist();
        await emitTransition(current, current.status);
        arm(current);
        return {
          fired: false,
          reason: holdUntilPerson
            ? `This ${BRAND.BOT_NOUN} paused its automatic wakes; it runs again after the person replies in its chat.`
            : "The chat could not take it now. Try again in a moment.",
        };
      }
      if (current.kind === "cron") {
        // The run was extra: the schedule's next occurrence stays where it was,
        // unless it came due during the manual run, which stands in for it.
        if (current.fireAt != null && current.fireAt <= now()) current.fireAt = nextCronOccurrence(current, now());
        // It reached the agent, so the refused runs before it are no streak any more.
        if (!refused) delete current.refusedRuns;
        releaseUnusedClaim(current);
        current.status = isEffectivelyPaused(current) ? "paused" : "scheduled";
        await persist();
        await emitTransition(current, current.status);
        arm(current);
        return { fired: true };
      }
      // A one-shot run now was its one run. Like a timer fire, it keeps its
      // claim until its turn settles: another brain that still has the row as
      // scheduled must not deliver it a second time.
      if (complete) {
        markTerminal(current, "done");
        pruneTerminalHistory();
        await persist();
        await emitTransition(current, "done");
      }
      return { fired: true };
    },

    async setSessionPaused(sessionId, paused): Promise<void> {
      await start();
      sessionPauseChanges.set(sessionId, Math.max(now(), (sessionPauseChanges.get(sessionId) ?? 0) + 1));
      if (paused) pausedSessionIds.add(sessionId);
      else {
        pausedSessionIds.delete(sessionId);
        for (const { id } of waitingForResume(sessionId)) startHere(schedules.get(id)!);
      }
      await updatePauseStatuses(sessionId);
    },


    async refreshGlobalPause(): Promise<void> {
      await start();
      await updatePauseStatuses();
    },

    rearmAfterFreeze(): void {
      // Only waiting rows: a fired row's settle timer or a running one's state stays as it is.
      for (const schedule of schedules.values()) {
        if (schedule.status === "scheduled") arm(schedule);
      }
    },

    list(sessionId): ChatScheduledWorkRecord[] {
      return [...schedules.values()]
        .filter((schedule) => sessionId == null || schedule.sessionId === sessionId)
        .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id))
        .map(cloneSchedule);
    },

    isSessionPaused(sessionId): boolean {
      return pausedSessionIds.has(sessionId);
    },

    waitingForResume,

    takeUntoldWaiting(sessionId): ChatScheduledWorkRecord[] {
      return options.startedHere?.tell(waitingForResume(sessionId)) ?? [];
    },

    nextWakeAt(sessionId, globallyPaused = options.isGlobalPaused(), skip): number | null {
      if (globallyPaused || pausedSessionIds.has(sessionId)) return null;
      let next: number | null = null;
      for (const schedule of schedules.values()) {
        const wakeAt = schedule.sessionId === sessionId ? wakeTimeOf(schedule, skip) : null;
        if (wakeAt != null) next = next == null ? wakeAt : Math.min(next, wakeAt);
      }
      return next;
    },

    nextWakeInfo(sessionId, globallyPaused = options.isGlobalPaused(), skip): { wakeAt: number; purpose: string | null } | null {
      if (globallyPaused || pausedSessionIds.has(sessionId)) return null;
      let best: { wakeAt: number; purpose: string | null } | null = null;
      for (const schedule of schedules.values()) {
        if (schedule.sessionId !== sessionId) continue;
        const wakeAt = wakeTimeOf(schedule, skip);
        if (wakeAt == null) continue;
        if (!best || wakeAt < best.wakeAt) {
          const rawPrompt = schedule.prompt?.trim();
          const promptFallback = rawPrompt && !rawPrompt.startsWith("/") ? normalizeWakePurpose(rawPrompt) : null;
          const purpose = normalizeWakePurpose(schedule.reason) ?? promptFallback;
          best = { wakeAt, purpose };
        }
      }
      return best;
    },

    nextWakeTimes(globallyPaused = options.isGlobalPaused(), skip): Map<string, number> {
      const times = new Map<string, number>();
      if (globallyPaused) return times;
      for (const schedule of schedules.values()) {
        const wakeAt = pausedSessionIds.has(schedule.sessionId) ? null : wakeTimeOf(schedule, skip);
        if (wakeAt != null) times.set(schedule.sessionId, Math.min(times.get(schedule.sessionId) ?? wakeAt, wakeAt));
      }
      return times;
    },

    claimNativeFire(sessionId, turnId, scheduleId): ChatScheduledWorkRecord | null {
      if (disposed || options.isGlobalPaused() || pausedSessionIds.has(sessionId)) return null;
      const currentTime = now();
      // If a provider-owned native cron fires again after DAEX already
      // auto-paused it (e.g. an earlier CronDelete raced or failed), request
      // provider cancellation again instead of letting it run untracked.
      if (scheduleId != null) {
        const alreadyAutoPaused = [...schedules.values()].find((candidate) =>
          candidate.sessionId === sessionId
          && (candidate.id === scheduleId || candidate.providerScheduleId === scheduleId)
          && candidate.provider === "claude"
          && candidate.kind === "cron"
          && Boolean(candidate.autoPauseReason)
          && candidate.pausedFlag);
        if (alreadyAutoPaused) {
          void Promise.resolve(options.onNativeCronAutoPaused?.(cloneSchedule(alreadyAutoPaused))).catch((error) => {
            options.onPersistError?.("claimNativeFire.cleanupPaused", error, sessionId);
          });
          return null;
        }
      }
      const schedule = [...schedules.values()]
        .filter((candidate) =>
          candidate.sessionId === sessionId
          && (scheduleId == null || candidate.id === scheduleId || candidate.providerScheduleId === scheduleId)
          && (scheduleId != null || (candidate.kind === "cron" && candidate.providerScheduleId != null))
          && candidate.provider === "claude"
          && candidate.status === "scheduled"
          && !candidate.pausedFlag
          && !isExpired(candidate, currentTime)
          && candidate.fireAt != null
          && candidate.fireAt <= currentTime + TIMER_LATE_TOLERANCE_MS)
        .sort((left, right) => (left.fireAt ?? 0) - (right.fireAt ?? 0))[0];
      if (!schedule || options.sessionState(sessionId) !== "active") return null;

      clearTimer(schedule.id);
      inFlight.add(schedule.id);
      schedule.status = "fired";
      delete schedule.lastFireManual;
      schedule.lastFiredAt = currentTime;
      schedule.lateFlag = currentTime - (schedule.fireAt ?? currentTime) > TIMER_LATE_TOLERANCE_MS;
      schedule.activeTurnId = turnId;
      delete schedule.refusedRuns;
      // The provider already started this turn, so it counts; a cron past the
      // unattended runaway cap stops here and asks the provider to cancel its
      // native schedule so it cannot keep firing behind a paused row.
      recordUnattendedFire(schedule, currentTime);
      const capReached = countsTowardUnattendedCap(schedule)
        && unattendedFireLedgerOverCap(ledgerAfterFire(schedule, currentTime));
      const claimed = cloneSchedule(schedule);
      void (async () => {
        let shouldCancelNative = false;
        try {
          await persist();
          await emitTransition(schedule, "fired");
          if (schedule.kind === "cron" && schedule.status === "fired") {
            // Only clear the turn we claimed — a newer fire's recordTurnStarted
            // may already own activeTurnId, and its outcome summary must land.
            if (schedule.activeTurnId === turnId) delete schedule.activeTurnId;
            schedule.fireAt = nextCronOccurrence(schedule, currentTime);
            if (capReached) {
              schedule.pausedFlag = true;
              schedule.autoPauseReason = "unattended_cap";
              schedule.outcomeSummary = UNATTENDED_CAP_OUTCOME_SUMMARY;
              shouldCancelNative = true;
            }
            schedule.status = isEffectivelyPaused(schedule) ? "paused" : "scheduled";
            await persist();
            await emitTransition(schedule, schedule.status);
            inFlight.delete(schedule.id);
            arm(schedule);
            if (shouldCancelNative) {
              await options.onNativeCronAutoPaused?.(cloneSchedule(schedule));
            }
          }
        } catch (error) {
          options.onPersistError?.("claimNativeFire", error, sessionId);
        } finally {
          inFlight.delete(schedule.id);
        }
      })();
      return claimed;
    },

    async markNativeProviderStopped(scheduleId): Promise<ChatScheduledWorkRecord | null> {
      await start();
      const schedule = schedules.get(scheduleId);
      if (!schedule || isTerminal(schedule)) return null;
      if (!schedule.providerScheduleId && !schedule.providerSessionId) return cloneSchedule(schedule);
      delete schedule.providerScheduleId;
      delete schedule.providerSessionId;
      await persist();
      await emitTransition(schedule, schedule.status);
      return cloneSchedule(schedule);
    },

    async noteHumanActivity(sessionId): Promise<void> {
      await start();
      const hadLedger = unattendedLedgers.delete(sessionId);
      const lifted: ChatScheduledWorkRecord[] = [];
      for (const schedule of schedules.values()) {
        if (schedule.sessionId !== sessionId || isTerminal(schedule)) continue;
        if (schedule.zenLimitedRuns) {
          clearZenLimits(schedule);
          if (!schedule.autoPauseReason) lifted.push(schedule);
        }
        if (!schedule.autoPauseReason) continue;
        if (!countsTowardUnattendedCap(schedule) && schedule.autoPauseReason !== "wake_chain") continue;
        delete schedule.autoPauseReason;
        schedule.pausedFlag = false;
        // A held cron picks up at its next occurrence, not with a catch-up
        // fire stacked on the person's own turn.
        if (schedule.kind === "cron" && (schedule.fireAt == null || schedule.fireAt <= now())) {
          schedule.fireAt = nextCronOccurrence(schedule, now());
        }
        if (schedule.status === "scheduled" || schedule.status === "paused") {
          schedule.status = isEffectivelyPaused(schedule) ? "paused" : "scheduled";
        }
        lifted.push(schedule);
      }
      if (!hadLedger && lifted.length === 0) return;
      await persist();
      for (const schedule of lifted) {
        await emitTransition(schedule, schedule.status);
        arm(schedule);
      }
    },

    unattendedAutoResumes(sessionId): number | null {
      if (!started) return null;
      return unattendedLedgers.get(sessionId)?.autoResumes ?? 0;
    },

    unattendedAutoResumeFailures(sessionId): number | null {
      if (!started) return null;
      return ledgerAutoResumeFailures(unattendedLedgers.get(sessionId));
    },

    setUnattendedAutoResumes(sessionId, count, consecutiveFailures): void {
      if (!started || disposed) return;
      const next = Number.isInteger(count) && count > 0 ? count : 0;
      const current = unattendedLedgers.get(sessionId);
      const currentFailures = ledgerAutoResumeFailures(current);
      const nextFailures = consecutiveFailures === undefined
        ? (next === 0 ? 0 : currentFailures)
        : (Number.isInteger(consecutiveFailures) && consecutiveFailures > 0 ? consecutiveFailures : 0);
      if ((current?.autoResumes ?? 0) === next && currentFailures === nextFailures) return;
      setLedger(sessionId, {
        ...(current ?? EMPTY_UNATTENDED_LEDGER),
        autoResumes: next,
        autoResumeFailures: nextFailures,
      });
      void persist().catch((error) => {
        options.onPersistError?.("setUnattendedAutoResumes", error, sessionId);
      });
    },

    async recordTurnStarted(scheduleId, turnId): Promise<void> {
      await start();
      const schedule = schedules.get(scheduleId);
      if (!schedule || schedule.status === "done" || schedule.status === "cancelled") return;
      schedule.activeTurnId = turnId;
      await persist();
    },

    async recordTurnFinished(turnId, outcomeSummary, result): Promise<void> {
      const zenLimit = result?.zenLimit;
      await start();
      const finished: ChatScheduledWorkRecord[] = [];
      const rescheduled: ChatScheduledWorkRecord[] = [];
      let changed = false;
      for (const schedule of schedules.values()) {
        if (schedule.activeTurnId !== turnId) continue;
        delete schedule.activeTurnId;
        // Automatic runs break the streak on a different outcome. An extra
        // manual run only proves recovery when the turn actually completed.
        const resetStreak = !schedule.lastFireManual || result?.completed;
        if (schedule.kind === "cron" && !zenLimit && schedule.zenLimitedRuns && resetStreak) {
          clearZenLimits(schedule);
          rescheduled.push(schedule);
        }
        if (outcomeSummary != null) schedule.outcomeSummary = outcomeSummary;
        if (schedule.kind === "cron" && zenLimit && recordZenLimit(schedule, zenLimit.resetAt)) {
          rescheduled.push(schedule);
        }
        if (schedule.kind !== "cron" && schedule.status === "fired") {
          markTerminal(schedule, "done");
          finished.push(schedule);
        }
        changed = true;
      }
      if (!changed) return;
      for (const schedule of rescheduled) arm(schedule);
      pruneTerminalHistory();
      await persist();
      for (const schedule of rescheduled) {
        if (schedules.get(schedule.id) !== schedule || isTerminal(schedule)) continue;
        await emitTransition(schedule, schedule.status);
        if (schedule.zenLimitedRuns === ZEN_LIMIT_THRESHOLD && !isEffectivelyPaused(schedule)) {
          options.onRoutineDelayed?.(schedule.sessionId, ZEN_LIMIT_SUMMARY);
        }
      }
      for (const schedule of finished) await emitTransition(schedule, "done");
    },
  };
}
