import { isSubagentStandbyProgress } from "../../../shared/chatSubagents";
import type { AgentChatProviderRetry } from "../../../shared/types";
import { CODEX_COMPACTION_STALL_MS } from "./codexAppServerFeatures";

/**
 * The one "agent has gone quiet" watchdog every chat provider shares.
 *
 * It watches a running turn and says when the agent has produced nothing for
 * too long: no first event after the turn started, or no activity for a long
 * stretch mid-turn. It then calls `onQuiet` — in the chat service that posts
 * the "<Provider> hasn't answered in N minutes — Restart / Keep waiting" card —
 * and `onQuietResolved` once that silence is over (the agent did something, or
 * the turn ended). A deadline the machine slept through starts the wait again
 * instead. The watchdog itself never resends, never restarts, and never starts
 * a provider's queue: every way out is the user's.
 *
 * Fed by the chat's own event stream (`observe` from `emitChatEvent`), so a
 * provider gets it by emitting the events every provider already emits:
 * `status: started` arms it, agent output counts as activity (`AGENT_ACTIVITY`;
 * not ADE's own `activity` placeholder, notices or diagnostics), `done` or a
 * terminal `status` ends it. A provider with a better signal than its emitted
 * events (Codex's raw app-server notifications) can also call `activity`.
 *
 * A compaction counts as activity: while one is open the turn is waiting on
 * it, so the quiet budget is the compaction's (`compactionMs`) rather than the
 * mid-turn one, and its end starts a fresh mid-turn budget.
 *
 * One `setTimeout` per watched chat, re-armed on activity at most once a
 * second (a streamed reply emits hundreds of deltas a second and must not
 * churn timers). No polling.
 */

export type QuietPhase = "first_event" | "mid_turn" | "compaction";

export type QuietThresholds = {
  /** Turn started, nothing from the agent yet. */
  firstEventMs: number;
  /** The agent did something, then went silent. */
  midTurnMs: number;
  /** A compaction is open and silent. */
  compactionMs: number;
};

/**
 * Every provider's budget unless it has a genuine reason for its own.
 *
 * Mid-turn: agents give up on a silent model stream after 5 minutes and try
 * again within seconds by themselves (agy 1.5.32 logs it; Codex has the same
 * default). A card at 5 minutes came up just as that retry worked: of 24 in one
 * chat, 15 were gone within 35 seconds. One minute more lets the retry answer
 * first, so a card means that it did not.
 */
export const DEFAULT_QUIET_THRESHOLDS: QuietThresholds = {
  firstEventMs: 120_000,
  midTurnMs: 6 * 60_000,
  compactionMs: 10 * 60_000,
};

/**
 * Per-provider differences, only where genuinely needed:
 * - Codex fails a compaction that has been silent for 3 minutes (its
 *   app-server can drop the compaction's end).
 * - Cursor's SDK either streams within 90 s or has wedged its thread.
 * - Antigravity says nothing until its first model answer, so its first event
 *   is under the same 5 minute stream limit as the rest of the turn.
 */
export const PROVIDER_QUIET_THRESHOLDS: Readonly<Record<string, Partial<QuietThresholds>>> = {
  codex: { compactionMs: CODEX_COMPACTION_STALL_MS },
  cursor: { firstEventMs: 90_000 },
  antigravity: { firstEventMs: 6 * 60_000 },
};

export function quietThresholdsFor(provider: string | null | undefined): QuietThresholds {
  const key = (provider ?? "").trim().toLowerCase();
  return { ...DEFAULT_QUIET_THRESHOLDS, ...(PROVIDER_QUIET_THRESHOLDS[key] ?? {}) };
}

export type QuietWatch = {
  sessionId: string;
  provider: string;
  turnId: string;
  phase: QuietPhase;
  /** When the turn started (or the watch was armed). */
  startedAt: number;
  /** Start of the current wait: the last activity, arm, Keep waiting, or a wake. */
  waitingSince: number;
  /** Start of the silence itself: a person's Keep waiting starts a new wait, not a new silence. */
  silentSince: number;
  /** True once the agent produced anything this turn. */
  sawActivity: boolean;
  /** Open compactions (item ids, or "compaction" when the provider names none). */
  openCompactions: Set<string>;
};

export type QuietInfo = Readonly<Omit<QuietWatch, "openCompactions">> & {
  silentMs: number;
  thresholdMs: number;
};

/**
 * The event shape the watchdog reads (a subset of `AgentChatEvent`, kept loose
 * so this module does not depend on the full event union).
 */
export type QuietObservedEvent = { type: string; [key: string]: unknown };

/**
 * Events that are the agent working: its output, its tools and subagents, a
 * provider retry, and the user answering it (the turn is the agent's again).
 * An allowlist, because ADE emits plenty of its own events mid-turn (turn
 * diagnostics, session metadata, notices, usage readings) and none of those
 * may hold the watchdog off. Turn boundaries and compactions are handled
 * separately.
 */
const AGENT_ACTIVITY: ReadonlySet<string> = new Set([
  "text",
  "reasoning",
  "tool_call",
  "tool_result",
  "tool_use_summary",
  "file_change",
  "command",
  "command_lifecycle",
  "plan",
  "todo_update",
  "approval_request",
  "structured_question",
  "pending_input_resolved",
  "subagent_started",
  "step_boundary",
  "web_search",
  "sources",
  "completion_report",
  "codex_image_generation",
  "codex_image_view",
  "generated_media",
  "cloud_status",
  "cloud_artifact",
  "api_retry",
]);

/** The agent (or one of its helpers) at work, as opposed to DAEX's own rows. */
export function isAgentActivityEvent(event: QuietObservedEvent): boolean {
  // ADE posts `activity: thinking/working` itself the moment a turn starts,
  // so it is not the agent answering. A provider retry or reconnect is.
  return AGENT_ACTIVITY.has(event.type)
    || (event.type === "activity" && event.providerRetry === true)
    || helperWordOf(event) !== null;
}

/**
 * What an event says of a helper or a background command: it works, or it
 * ended. Null for one that parked, for an end DAEX's own sweep wrote, and for
 * the canonical mirrors (`subagent.progress`), whose original says it already.
 */
function helperWordOf(event: QuietObservedEvent): "helper" | "helper_ended" | null {
  if (event.stopSource === "system" || event.stopSource === "foreign-brain") return null;
  if (event.type === "subagent_progress") return isSubagentStandbyProgress(event as Record<string, unknown>) ? null : "helper";
  if (event.type === "subagent_result") return "helper_ended";
  // Only its end: a monitor that keeps reporting must not hide an agent that hangs.
  if (event.type === "scheduled_work_update" && event.kind === "background_task") {
    return event.status === "running" || event.status === "scheduled" ? null : "helper_ended";
  }
  return null;
}

const COMPACTION_EVENTS: ReadonlySet<string> = new Set(["context_compact", "codex_context_compaction"]);

/**
 * A timer this late was not running: the machine slept. The same bar as the
 * brain's suspend gap detector (`SUSPEND_GAP_THRESHOLD_MS`), which this app
 * cannot import.
 */
const SUSPENDED_LATENESS_MS = 60_000;

/** How a silence `onQuiet` reported ended: the agent did something, a helper works, a helper's work ended, or the turn is over. */
export type QuietResolution = "activity" | "helper" | "helper_ended" | "ended";

/** What an agent's own records say about a silence DAEX was told nothing about. */
export type QuietEvidence = {
  /** The newest thing a helper did since the silence began (ms). Null when none did. */
  helperActiveAt: number | null;
  /** That helper has stopped or stands by since. */
  helperStopped?: boolean;
  /** The agent is retrying its model request. Null without a record of one: nothing is guessed. */
  retry: AgentChatProviderRetry | null;
};

export type ChatQuietWatchdog = ReturnType<typeof createChatQuietWatchdog>;

export function createChatQuietWatchdog(options: {
  /** The watch went quiet past its budget. The watch is disarmed first; call `keepWaiting` to watch again. */
  onQuiet: (info: QuietInfo) => void;
  /**
   * The silence `onQuiet` reported for this turn is over.
   */
  onQuietResolved?: (sessionId: string, turnId: string, how: QuietResolution) => void;
  /** A deadline the machine slept through: the wait started again instead of `onQuiet`. */
  onSleptThrough?: (sessionId: string, turnId: string, lateMs: number) => void;
  thresholdsFor?: (provider: string) => QuietThresholds;
  now?: () => number;
  /** Re-arming on activity is throttled to this (ms). */
  rearmGranularityMs?: number;
}) {
  const now = options.now ?? (() => Date.now());
  const thresholdsFor = options.thresholdsFor ?? quietThresholdsFor;
  const granularity = options.rearmGranularityMs ?? 1_000;
  /** `quiet`: `onQuiet` fired and nothing from the agent has landed since. */
  type Watch = QuietWatch & { timer: ReturnType<typeof setTimeout> | null; dueAt: number; quiet: boolean };
  const watches = new Map<string, Watch>();

  const thresholdOf = (watch: QuietWatch): number => {
    const thresholds = thresholdsFor(watch.provider);
    if (watch.openCompactions.size > 0) return thresholds.compactionMs;
    return watch.sawActivity ? thresholds.midTurnMs : thresholds.firstEventMs;
  };

  const phaseOf = (watch: QuietWatch): QuietPhase =>
    watch.openCompactions.size > 0 ? "compaction" : watch.sawActivity ? "mid_turn" : "first_event";

  const schedule = (sessionId: string): void => {
    const watch = watches.get(sessionId);
    if (!watch) return;
    watch.phase = phaseOf(watch);
    const dueAt = watch.waitingSince + thresholdOf(watch);
    // A timer due at (about) the same moment is already right.
    if (watch.timer && Math.abs(watch.dueAt - dueAt) < granularity) return;
    if (watch.timer) clearTimeout(watch.timer);
    watch.dueAt = dueAt;
    const timer = setTimeout(() => fire(sessionId, timer), Math.max(1, dueAt - now()));
    (timer as { unref?: () => void }).unref?.();
    watch.timer = timer;
  };

  const fire = (sessionId: string, timer: ReturnType<typeof setTimeout>): void => {
    const watch = watches.get(sessionId);
    if (!watch || watch.timer !== timer) return;
    watch.timer = null;
    const at = now();
    const thresholdMs = thresholdOf(watch);
    // The clock was set back since: the wait starts over on the new time.
    if (at < watch.waitingSince) watch.waitingSince = watch.silentSince = at;
    // Activity moved the deadline after this timer was set (throttled re-arm).
    if (at < watch.waitingSince + thresholdMs - granularity) {
      schedule(sessionId);
      return;
    }
    // The machine slept through the deadline, so the silence was the
    // machine's, not the agent's: watch again from the wake.
    if (at - watch.dueAt > SUSPENDED_LATENESS_MS) {
      const lateMs = at - watch.dueAt;
      watch.waitingSince = at;
      watch.silentSince = at;
      schedule(sessionId);
      options.onSleptThrough?.(sessionId, watch.turnId, lateMs);
      return;
    }
    watch.quiet = true;
    options.onQuiet(snapshotOf(watch, at));
  };

  const snapshotOf = (watch: Watch, at: number): QuietInfo => {
    const { openCompactions: _open, timer: _timer, dueAt: _due, quiet: _quiet, ...rest } = watch;
    return { ...rest, phase: phaseOf(watch), silentMs: at - watch.silentSince, thresholdMs: thresholdOf(watch) };
  };

  /** Something happened at `at`: the wait starts there, and a silence `onQuiet` reported is over. */
  const restartWait = (watch: Watch, at: number, by: Exclude<QuietResolution, "ended">): void => {
    watch.waitingSince = at;
    watch.silentSince = at;
    if (!watch.quiet) return;
    watch.quiet = false;
    options.onQuietResolved?.(watch.sessionId, watch.turnId, by);
  };

  /** Activity of the watched turn's own agent. */
  const touch = (watch: Watch): void => {
    watch.sawActivity = true;
    restartWait(watch, now(), "activity");
  };

  const arm = (args: { sessionId: string; provider: string; turnId: string; startedAt?: number }): void => {
    const existing = watches.get(args.sessionId);
    if (existing?.turnId === args.turnId) return;
    if (existing?.timer) clearTimeout(existing.timer);
    // A new turn means the old one is over, and so is any silence it reported.
    if (existing?.quiet) options.onQuietResolved?.(existing.sessionId, existing.turnId, "ended");
    const at = args.startedAt ?? now();
    watches.set(args.sessionId, {
      sessionId: args.sessionId,
      provider: args.provider,
      turnId: args.turnId,
      phase: "first_event",
      startedAt: at,
      waitingSince: at,
      silentSince: at,
      sawActivity: false,
      openCompactions: new Set(),
      timer: null,
      dueAt: 0,
      quiet: false,
    });
    schedule(args.sessionId);
  };

  /** The watched turn did something. A foreign turn id is ignored. */
  const activity = (sessionId: string, turnId?: string | null): void => {
    const watch = watches.get(sessionId);
    if (!watch || (turnId && turnId !== watch.turnId)) return;
    touch(watch);
    schedule(sessionId);
  };

  /**
   * A helper of this chat did something at `at`: a subagent of an earlier turn,
   * a chat this one started, or work only the provider's own log shows. The
   * chat is not quiet, though its main agent has still not answered.
   */
  const helperActivity = (sessionId: string, at?: number, by: "helper" | "helper_ended" = "helper"): void => {
    const watch = watches.get(sessionId);
    if (!watch || (at !== undefined && at <= watch.silentSince)) return;
    restartWait(watch, Math.min(at ?? now(), now()), by);
    schedule(sessionId);
  };

  const compaction = (sessionId: string, state: "open" | "closed", itemId?: string | null, turnId?: string | null): void => {
    const watch = watches.get(sessionId);
    if (!watch || (turnId && turnId !== watch.turnId)) return;
    const key = itemId?.trim() || "compaction";
    if (state === "open") watch.openCompactions.add(key);
    else if (itemId?.trim()) watch.openCompactions.delete(key);
    else watch.openCompactions.clear();
    touch(watch);
    schedule(sessionId);
  };

  /** Stop watching; the watch removed, or null. With a turn id, only that turn's watch. */
  const remove = (sessionId: string, turnId?: string | null): Watch | null => {
    const watch = watches.get(sessionId);
    if (!watch || (turnId && turnId !== watch.turnId)) return null;
    if (watch.timer) clearTimeout(watch.timer);
    watches.delete(sessionId);
    return watch;
  };

  /** The turn ended (or is no longer watched). With a turn id, only that turn's watch. */
  const clear = (sessionId: string, turnId?: string | null): void => {
    remove(sessionId, turnId);
  };

  /**
   * "Keep waiting": watch the same turn again from now, same phase. The silence
   * goes on, so a next card tells its whole length.
   */
  const keepWaiting = (sessionId: string, turnId: string): boolean => {
    const watch = watches.get(sessionId);
    if (!watch || watch.turnId !== turnId) return false;
    watch.waitingSince = now();
    watch.quiet = false;
    if (watch.timer) clearTimeout(watch.timer);
    watch.timer = null;
    schedule(sessionId);
    return true;
  };

  /** Something accounts for the silence so far (an open command, a pending approval), so it was none. */
  const silenceExplained = (sessionId: string, turnId: string): void => {
    if (keepWaiting(sessionId, turnId)) watches.get(sessionId)!.silentSince = now();
  };

  /** The turn ended: a silence still on record is over. With a turn id, only that turn's watch. */
  const end = (sessionId: string, turnId?: string | null): void => {
    const watch = remove(sessionId, turnId);
    if (watch?.quiet) options.onQuietResolved?.(sessionId, watch.turnId, "ended");
  };

  /** Feed one chat event. Returns nothing; the watchdog decides from the event alone. */
  const observe = (sessionId: string, provider: string, event: QuietObservedEvent): void => {
    const turnId = typeof event.turnId === "string" && event.turnId.length ? event.turnId : null;
    if (event.type === "status") {
      if (event.turnStatus === "started") {
        if (turnId) arm({ sessionId, provider, turnId });
      } else {
        end(sessionId, turnId);
      }
      return;
    }
    if (event.type === "done") {
      end(sessionId, turnId);
      return;
    }
    if (COMPACTION_EVENTS.has(event.type)) {
      const state = event.state;
      const itemId = typeof event.compactionId === "string"
        ? event.compactionId
        : typeof event.itemId === "string" ? event.itemId : null;
      if (state === "started") compaction(sessionId, "open", itemId, turnId);
      else if (state === "completed" || state === "failed" || state === undefined) compaction(sessionId, "closed", itemId, turnId);
      else activity(sessionId, turnId);
      return;
    }
    if (!isAgentActivityEvent(event)) return;
    const watch = watches.get(sessionId);
    const thisTurn = !turnId || watch?.turnId === turnId;
    // A helper's word, or a helper started by an earlier turn: the main agent has still not answered.
    const word = helperWordOf(event) ?? (thisTurn || event.type !== "subagent_started" ? null : "helper");
    if (!word) {
      activity(sessionId, turnId);
      return;
    }
    if (watch && thisTurn) watch.sawActivity = true;
    helperActivity(sessionId, undefined, word);
  };

  return {
    arm,
    activity,
    helperActivity,
    compaction,
    clear,
    end,
    keepWaiting,
    silenceExplained,
    observe,
    get: (sessionId: string): QuietInfo | null => {
      const watch = watches.get(sessionId);
      return watch ? snapshotOf(watch, now()) : null;
    },
    dispose: (): void => {
      for (const watch of watches.values()) if (watch.timer) clearTimeout(watch.timer);
      watches.clear();
    },
  };
}

/** "2 minutes" for the card: whole minutes, never under one. */
export function formatQuietMinutes(silentMs: number): string {
  const minutes = Math.max(1, Math.round(silentMs / 60_000));
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}
