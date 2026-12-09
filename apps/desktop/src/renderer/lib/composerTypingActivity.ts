/**
 * Lightweight, shell-safe tracker for live keystrokes in any chat composer
 * (early or real) plus a helper to schedule non-critical post-paint decoration
 * and hydration work without colliding with cold-boot focus frames or active
 * typing.
 *
 * Kept dependency-free (no React) so both the boot shell (`earlyComposer`,
 * `App`) and lazy Work/Chat surfaces (`WorkToolPickerBackdrop`,
 * `ActivityModule`, `AgentChatComposer`, `AgentChatPane`) can read it without
 * pulling chat code into the shell bundle.
 */

let lastTypingActivityAtMs = -Infinity;
const typingListeners = new Set<() => void>();

export function noteComposerTypingActivity(): void {
  lastTypingActivityAtMs = performance.now();
  for (const listener of typingListeners) {
    listener();
  }
}

/**
 * Subscribes to keystroke notifications from any chat composer without causing
 * React renders inside the composer itself.
 */
export function subscribeComposerTypingActivity(listener: () => void): () => void {
  typingListeners.add(listener);
  return () => {
    typingListeners.delete(listener);
  };
}

/**
 * Milliseconds remaining until `quietMs` has elapsed since the latest composer
 * keystroke, or `0` when idle (or if a test fake clock stepped backward).
 */
export function composerTypingQuietRemainingMs(quietMs: number, nowMs = performance.now()): number {
  const ageMs = nowMs - lastTypingActivityAtMs;
  if (ageMs < 0 || ageMs >= quietMs) return 0;
  return quietMs - ageMs;
}

export type ScheduleAfterIdleOptions = {
  /** Minimum delay (ms) after mount before running, letting initial paint/focus settle. */
  minDelayMs?: number;
  /** Maximum additional wait (ms) for `requestIdleCallback`. */
  idleTimeoutMs?: number;
  /** Defer again if the user typed within this many ms. */
  typingQuietMs?: number;
  /** Hard cap (ms) so continuous non-stop typing never starves deferred UI forever. */
  maxWaitMs?: number;
};

/**
 * Runs `task` after the browser has painted, waited `minDelayMs`, reached an
 * idle slice, and seen no composer keystroke for `typingQuietMs` (bounded by
 * `maxWaitMs`). Returns a cancellation function.
 */
export function scheduleAfterIdleAndTyping(
  task: () => void,
  options: ScheduleAfterIdleOptions = {},
): () => void {
  if (typeof window === "undefined") return () => {};
  const minDelayMs = options.minDelayMs ?? 350;
  const idleTimeoutMs = options.idleTimeoutMs ?? 500;
  const typingQuietMs = options.typingQuietMs ?? 160;
  const maxWaitMs = options.maxWaitMs ?? 2_500;
  const startedAt = performance.now();

  let cancelled = false;
  let timerId: number | null = null;
  let idleId: number | null = null;

  const clearHandles = () => {
    if (timerId != null) {
      window.clearTimeout(timerId);
      timerId = null;
    }
    if (idleId != null) {
      window.cancelIdleCallback?.(idleId);
      idleId = null;
    }
  };

  const tryRun = () => {
    if (cancelled) return;
    const now = performance.now();
    const quietRemaining = composerTypingQuietRemainingMs(typingQuietMs, now);
    const elapsed = now - startedAt;
    if (quietRemaining > 0 && elapsed < maxWaitMs) {
      const waitMs = Math.max(40, Math.min(Math.ceil(quietRemaining), maxWaitMs - elapsed));
      timerId = window.setTimeout(() => {
        timerId = null;
        scheduleIdle();
      }, waitMs);
      return;
    }
    task();
  };

  const scheduleIdle = () => {
    if (cancelled) return;
    if (typeof window.requestIdleCallback === "function") {
      idleId = window.requestIdleCallback(() => {
        idleId = null;
        tryRun();
      }, { timeout: idleTimeoutMs });
      return;
    }
    timerId = window.setTimeout(() => {
      timerId = null;
      tryRun();
    }, 0);
  };

  if (minDelayMs > 0) {
    timerId = window.setTimeout(() => {
      timerId = null;
      scheduleIdle();
    }, minDelayMs);
  } else {
    scheduleIdle();
  }

  return () => {
    cancelled = true;
    clearHandles();
  };
}
