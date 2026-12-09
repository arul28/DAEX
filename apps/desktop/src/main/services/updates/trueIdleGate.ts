/**
 * App-agnostic, pluggable idle & safety gate for automatic updates.
 *
 * Designed with zero application or Electron imports so it can be reused across
 * desktop apps or extracted into a standalone updater SDK. Callers inject:
 * - OS input idle / user-activity probes
 * - Suspend/resume lifecycle hooks (`powerMonitor` on Electron)
 * - Named `IdleBlocker` probes for app-specific busy/unsaved-work conditions
 *
 * Key invariants:
 * 1. Continuous awake idle: `idleThresholdMs` counts only unbroken awake quiet
 *    time. Any suspend, resume, or detected sleep gap resets the timer so waking
 *    a laptop never triggers an install seconds after opening the lid.
 * 2. Always-on machines (e.g. 24/7 Mac Studios): works via genuine quiet gaps
 *    while awake without ever waiting for lid close or app quit.
 * 3. Fail-closed blockers: a blocker that throws or rejects blocks the gate
 *    rather than reading as idle.
 */

export type IdleBlockerResult = {
  blocked: boolean;
  reason?: string;
};

export type IdleBlocker = {
  /** Stable identifier reported in `blockedBy` for diagnostics/telemetry. */
  id: string;
  /**
   * Checks whether this blocker prevents auto-apply right now.
   * Throwing or rejecting fails closed (`blocked: true, reason: "check_failed"`).
   */
  check: () => IdleBlockerResult | Promise<IdleBlockerResult>;
};

export type PowerSuspendResumeSource = {
  /** Subscribe to system suspend/sleep; returns an unsubscribe function. */
  onSuspend: (listener: () => void) => () => void;
  /** Subscribe to system resume/wake; returns an unsubscribe function. */
  onResume: (listener: () => void) => () => void;
};

export type TrueIdleEvaluation = {
  /** True only when awake, clear of OS input & all blockers, and idle for >= `idleThresholdMs`. */
  ready: boolean;
  /** True when currently clear of OS input & all blockers (even before `idleThresholdMs` elapses). */
  idleNow: boolean;
  /** Unbroken awake idle duration in ms (`0` when blocked or right after wake/reset). */
  continuousIdleMs: number;
  /** First blocker id (or `"suspended"` / `"os_input_active"`) when not `idleNow`, else `null`. */
  blockedBy: string | null;
  /** Optional detail string from the active blocker. */
  reason?: string;
  /** Set when a blocker threw or rejected during evaluation. */
  error?: unknown;
  /** True when this evaluation reset idle tracking due to an unexpected wall-clock sleep gap. */
  sleepGapDetected?: boolean;
};

export type TrueIdleGateOptions = {
  /** Continuous awake quiet duration required before `ready` becomes true. */
  idleThresholdMs: number;
  /**
   * Explicit OS user-activity probe (`true` = active at keyboard/mouse, `false` = idle/locked,
   * `null` = unknown/unavailable, e.g. Wayland). Checked before `osIdleSecondsProvider`.
   */
  osUserActiveProvider?: () => boolean | null;
  /**
   * OS keyboard/mouse idle time in seconds (e.g. `powerMonitor.getSystemIdleTime()`).
   * Return `null` when unavailable/unreliable; non-null values below `minOsIdleSeconds` block.
   */
  osIdleSecondsProvider?: () => number | null;
  /**
   * Minimum OS idle seconds required before counting the human as idle.
   * Defaults to `Math.max(1, Math.ceil(idleThresholdMs / 1_000))`.
   */
  minOsIdleSeconds?: number;
  /** Optional suspend/resume event source; both suspend and resume reset the idle timer. */
  suspendResumeSource?: PowerSuspendResumeSource | null;
  /**
   * Defense-in-depth sleep-gap guard: if wall-clock time between two consecutive
   * `evaluate()` calls exceeds `maxTickGapMs`, treat the jump as an unobserved
   * sleep/freeze and restart the idle window from `now`. Omit or pass `null` to disable.
   */
  maxTickGapMs?: number | null;
  /** Pluggable named blockers checked in priority order. */
  blockers?: readonly IdleBlocker[];
  /** Invoked when a suspend or resume event resets the gate (e.g. to cancel a countdown). */
  onSuspendOrResume?: (event: "suspend" | "resume") => void;
  /** Clock function (injectable for deterministic tests). Defaults to `Date.now`. */
  nowMs?: () => number;
};

export type TrueIdleGate = {
  evaluate: () => Promise<TrueIdleEvaluation>;
  /** Clears accumulated idle time (e.g. when a countdown is cancelled or a download supersedes). */
  reset: () => void;
  /** Adds a pluggable blocker at the end of the priority list (replaces same `id`). */
  addBlocker: (blocker: IdleBlocker) => void;
  /** Removes a blocker by `id`. */
  removeBlocker: (id: string) => void;
  /** Returns whether the system is currently marked suspended. */
  isSuspended: () => boolean;
  /** Unsubscribes suspend/resume listeners and resets state. */
  dispose: () => void;
};

export const OS_INPUT_ACTIVE_BLOCKER_ID = "os_input_active";
export const SUSPENDED_BLOCKER_ID = "suspended";

const DEFAULT_OVERDUE_SCHEDULE_IGNORE_MS = 10 * 60_000;

/**
 * Reusable blocker for recent remote human interaction (e.g. phone or web client
 * commands/typing). An open, idle background socket with no recent interaction
 * (`null` or older than `windowMs`) does NOT block, so always-on machines can
 * still update during quiet gaps.
 */
export function createRecentInteractionBlocker(options: {
  id?: string;
  windowMs: number;
  getLastInteractionAtMs: () => number | null | Promise<number | null>;
  nowMs?: () => number;
}): IdleBlocker {
  const id = options.id ?? "recent_remote_interaction";
  const windowMs = Math.max(0, options.windowMs);
  const nowMs = options.nowMs ?? Date.now;
  return {
    id,
    async check(): Promise<IdleBlockerResult> {
      if (windowMs <= 0) return { blocked: false };
      const lastAt = await options.getLastInteractionAtMs();
      if (typeof lastAt !== "number" || !Number.isFinite(lastAt) || lastAt <= 0) {
        return { blocked: false };
      }
      const ageMs = nowMs() - lastAt;
      if (ageMs < windowMs) {
        return { blocked: true, reason: "recent_remote_interaction" };
      }
      return { blocked: false };
    },
  };
}

/**
 * Reusable blocker for imminent scheduled jobs (automations, cron routines,
 * scheduled wake-ups) due to fire within `leadWindowMs`. Stale/stuck timers
 * older than `overdueIgnoreMs` do not block forever.
 */
export function createUpcomingScheduleBlocker(options: {
  id?: string;
  leadWindowMs: number;
  overdueIgnoreMs?: number;
  getNextScheduledAtMs: () => number | null | Promise<number | null>;
  nowMs?: () => number;
}): IdleBlocker {
  const id = options.id ?? "imminent_scheduled_work";
  const leadWindowMs = Math.max(0, options.leadWindowMs);
  const overdueIgnoreMs = Math.max(0, options.overdueIgnoreMs ?? DEFAULT_OVERDUE_SCHEDULE_IGNORE_MS);
  const nowMs = options.nowMs ?? Date.now;
  return {
    id,
    async check(): Promise<IdleBlockerResult> {
      if (leadWindowMs <= 0) return { blocked: false };
      const nextAt = await options.getNextScheduledAtMs();
      if (typeof nextAt !== "number" || !Number.isFinite(nextAt) || nextAt <= 0) {
        return { blocked: false };
      }
      const now = nowMs();
      if (nextAt >= now - overdueIgnoreMs && nextAt <= now + leadWindowMs) {
        return { blocked: true, reason: "scheduled_work_imminent" };
      }
      return { blocked: false };
    },
  };
}

export function createTrueIdleGate(options: TrueIdleGateOptions): TrueIdleGate {
  const idleThresholdMs = Math.max(0, options.idleThresholdMs);
  const minOsIdleSeconds = options.minOsIdleSeconds ?? Math.max(1, Math.ceil(idleThresholdMs / 1_000));
  const maxTickGapMs = typeof options.maxTickGapMs === "number" && Number.isFinite(options.maxTickGapMs) && options.maxTickGapMs > 0
    ? options.maxTickGapMs
    : null;
  const nowMs = options.nowMs ?? Date.now;

  const blockers: IdleBlocker[] = [...(options.blockers ?? [])];
  let suspended = false;
  let idleSinceMs: number | null = null;
  let lastEvaluatedAtMs: number | null = null;
  // Incremented on reset/suspend/resume so an in-flight async evaluation that
  // started before a power event can never write a stale idle timestamp.
  let epoch = 0;
  let disposed = false;

  const resetInternal = (): void => {
    epoch += 1;
    idleSinceMs = null;
    lastEvaluatedAtMs = null;
  };

  const unsubscribers: Array<() => void> = [];
  if (options.suspendResumeSource) {
    unsubscribers.push(
      options.suspendResumeSource.onSuspend(() => {
        if (disposed) return;
        suspended = true;
        resetInternal();
        options.onSuspendOrResume?.("suspend");
      }),
    );
    unsubscribers.push(
      options.suspendResumeSource.onResume(() => {
        if (disposed) return;
        suspended = false;
        resetInternal();
        options.onSuspendOrResume?.("resume");
      }),
    );
  }

  const checkOsInput = (): { blocked: boolean; reason?: string; error?: unknown } => {
    if (options.osUserActiveProvider) {
      try {
        const active = options.osUserActiveProvider();
        if (active === true) {
          return { blocked: true, reason: "user_active" };
        }
        if (active === false) {
          return { blocked: false };
        }
      } catch (error) {
        return { blocked: true, reason: "os_probe_failed", error };
      }
    }
    if (options.osIdleSecondsProvider) {
      try {
        const idleSeconds = options.osIdleSecondsProvider();
        if (typeof idleSeconds === "number" && Number.isFinite(idleSeconds) && idleSeconds >= 0) {
          if (idleSeconds < minOsIdleSeconds) {
            return { blocked: true, reason: "os_idle_below_threshold" };
          }
        }
      } catch (error) {
        return { blocked: true, reason: "os_probe_failed", error };
      }
    }
    return { blocked: false };
  };

  return {
    async evaluate(): Promise<TrueIdleEvaluation> {
      if (suspended) {
        resetInternal();
        return {
          ready: false,
          idleNow: false,
          continuousIdleMs: 0,
          blockedBy: SUSPENDED_BLOCKER_ID,
          reason: "system_suspended",
        };
      }

      const evalEpoch = epoch;
      const startedAt = nowMs();
      const sleepGapDetected =
        maxTickGapMs != null
        && lastEvaluatedAtMs != null
        && startedAt - lastEvaluatedAtMs > maxTickGapMs;

      if (sleepGapDetected) {
        idleSinceMs = null;
      }

      const osCheck = checkOsInput();
      if (osCheck.blocked) {
        if (epoch === evalEpoch) {
          idleSinceMs = null;
          lastEvaluatedAtMs = startedAt;
        }
        return {
          ready: false,
          idleNow: false,
          continuousIdleMs: 0,
          blockedBy: OS_INPUT_ACTIVE_BLOCKER_ID,
          reason: osCheck.reason,
          ...(osCheck.error !== undefined ? { error: osCheck.error } : {}),
          ...(sleepGapDetected ? { sleepGapDetected: true } : {}),
        };
      }

      const snapshotBlockers = [...blockers];
      for (const blocker of snapshotBlockers) {
        try {
          const result = await blocker.check();
          if (epoch !== evalEpoch || suspended) {
            return {
              ready: false,
              idleNow: false,
              continuousIdleMs: 0,
              blockedBy: suspended ? SUSPENDED_BLOCKER_ID : "gate_reset",
              reason: suspended ? "system_suspended" : "reset_during_evaluation",
            };
          }
          if (result.blocked) {
            idleSinceMs = null;
            lastEvaluatedAtMs = nowMs();
            return {
              ready: false,
              idleNow: false,
              continuousIdleMs: 0,
              blockedBy: blocker.id,
              ...(result.reason ? { reason: result.reason } : {}),
              ...(sleepGapDetected ? { sleepGapDetected: true } : {}),
            };
          }
        } catch (error) {
          if (epoch === evalEpoch) {
            idleSinceMs = null;
            lastEvaluatedAtMs = nowMs();
          }
          return {
            ready: false,
            idleNow: false,
            continuousIdleMs: 0,
            blockedBy: blocker.id,
            reason: "check_failed",
            error,
            ...(sleepGapDetected ? { sleepGapDetected: true } : {}),
          };
        }
      }

      const completedAt = nowMs();
      if (epoch !== evalEpoch || suspended) {
        return {
          ready: false,
          idleNow: false,
          continuousIdleMs: 0,
          blockedBy: suspended ? SUSPENDED_BLOCKER_ID : "gate_reset",
          reason: suspended ? "system_suspended" : "reset_during_evaluation",
        };
      }

      // Guard against a wall-clock jump that occurred while an async blocker was awaited.
      const asyncSleepGap =
        maxTickGapMs != null
        && completedAt - startedAt > maxTickGapMs;
      if (asyncSleepGap) {
        idleSinceMs = completedAt;
        lastEvaluatedAtMs = completedAt;
        return {
          ready: false,
          idleNow: true,
          continuousIdleMs: 0,
          blockedBy: null,
          sleepGapDetected: true,
        };
      }

      if (idleSinceMs == null || completedAt < idleSinceMs) {
        idleSinceMs = completedAt;
      }
      lastEvaluatedAtMs = completedAt;
      const continuousIdleMs = Math.max(0, completedAt - idleSinceMs);
      return {
        ready: continuousIdleMs >= idleThresholdMs,
        idleNow: true,
        continuousIdleMs,
        blockedBy: null,
        ...(sleepGapDetected ? { sleepGapDetected: true } : {}),
      };
    },

    reset(): void {
      resetInternal();
    },

    addBlocker(blocker: IdleBlocker): void {
      const existingIndex = blockers.findIndex((entry) => entry.id === blocker.id);
      if (existingIndex >= 0) blockers[existingIndex] = blocker;
      else blockers.push(blocker);
    },

    removeBlocker(id: string): void {
      const index = blockers.findIndex((entry) => entry.id === id);
      if (index >= 0) blockers.splice(index, 1);
    },

    isSuspended(): boolean {
      return suspended;
    },

    dispose(): void {
      disposed = true;
      resetInternal();
      for (const unsubscribe of unsubscribers.splice(0)) {
        try {
          unsubscribe();
        } catch {
          // Best-effort cleanup.
        }
      }
    },
  };
}
