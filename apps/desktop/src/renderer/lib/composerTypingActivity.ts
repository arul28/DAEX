/**
 * Lightweight, shell-safe tracker for live keystrokes in any chat composer
 * (early or real) plus a helper to schedule non-critical post-paint decoration
 * and hydration work without colliding with cold-boot focus frames or active
 * typing.
 *
 * Kept dependency-free so both the boot shell (`earlyComposer`, `App`) and
 * lazy Work/Chat surfaces (`WorkToolPickerBackdrop`, `ActivityModule`,
 * `AgentChatComposer`, `AgentChatPane`) can read it without pulling chat code
 * into the shell bundle.
 */

let lastTypingActivityAtMs = -Infinity;

export function noteComposerTypingActivity(): void {
  lastTypingActivityAtMs = performance.now();
}

export function lastComposerTypingAtMs(): number {
  return lastTypingActivityAtMs;
}

export function isComposerTypingRecently(windowMs = 160): boolean {
  return performance.now() - lastTypingActivityAtMs < windowMs;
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

  const idleWin = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number;
    cancelIdleCallback?: (handle: number) => void;
  };

  let cancelled = false;
  let timerId: number | null = null;
  let idleId: number | null = null;

  const clearHandles = () => {
    if (timerId != null) {
      window.clearTimeout(timerId);
      timerId = null;
    }
    if (idleId != null) {
      idleWin.cancelIdleCallback?.(idleId);
      idleId = null;
    }
  };

  const tryRun = () => {
    if (cancelled) return;
    const now = performance.now();
    const typingAge = now - lastTypingActivityAtMs;
    const elapsed = now - startedAt;
    if (typingAge < typingQuietMs && elapsed < maxWaitMs) {
      const waitMs = Math.max(40, Math.min(Math.ceil(typingQuietMs - typingAge), maxWaitMs - elapsed));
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
    if (typeof idleWin.requestIdleCallback === "function") {
      idleId = idleWin.requestIdleCallback(() => {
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
