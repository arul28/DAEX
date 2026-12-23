import { performance, type EventLoopUtilization } from "node:perf_hooks";

/**
 * The minute after a machine wakes, and the catch-up work that waits it out.
 *
 * A wake starts a rush on the brain's one main thread: the links from before
 * the sleep die and every window and phone reconnects (each asks again for its
 * chats, lanes and status), the GitHub events that queued drain, PR watches
 * re-read, the default branch pulls, and a full garbage collection follows the
 * allocation. On a DAEX Cloud computer the memory also comes back slowly for
 * about a minute, so every first touch is slow. Measured on a 4-core cloud
 * computer (2026-12-11): the main thread was busy 90-99% for 60 s after a
 * wake, with nine blocks over a second (the longest 6.5 s), and a person's
 * own click waited behind all of it.
 *
 * Catch-up work nobody is waiting on calls {@link afterWakeSettles} first.
 * Outside a wake it resolves at once. After a wake it waits until the wake has
 * lasted {@link WAKE_SETTLE_MIN_MS} and the main thread is calm (busy less
 * than {@link CALM_LOOP_SHARE} of the last tick), then lets the waiting jobs
 * go one per calm tick, so the queue never becomes a second rush. Past
 * {@link WAKE_SETTLE_MAX_MS} the rest go one per tick, calm or not: nothing
 * waits longer than that after the last wake, plus its place in the queue.
 * What a person asks for never waits here.
 *
 * A wake is seen two ways: {@link noteMachineWake}, which the brain calls on
 * its power monitor's resume (`sharedMachinePowerMonitor.ts`, within a second
 * on a DAEX Cloud computer) and on the DAEX Cloud keep-awake's wake sign; and
 * here at a call, when the wall clock moved a minute more than the monotonic
 * clock since the last look (the monotonic clock stops while a DAEX Cloud
 * computer is frozen), so a job that runs in the same turn as the thaw waits
 * even before any timer has fired. Every time is on the monotonic clock: a
 * wake steps the wall clock.
 */

export const WAKE_SETTLE_MIN_MS = 15_000;
export const WAKE_SETTLE_MAX_MS = 90_000;
export const WAKE_SETTLE_TICK_MS = 1_000;
/** Wall time past monotonic time since the last look that reads as a sleep. */
export const WAKE_CLOCK_JUMP_MS = 60_000;

/**
 * How long the machine slept between two ticks of a timer, by the wall clock:
 * 0 unless the second came more than {@link WAKE_CLOCK_JUMP_MS} late. Whoever
 * counts silence in wall time takes it off, since nothing could report then.
 */
export function sleptBetweenTicks(lastTickAt: number, now: number, intervalMs: number): number {
  const late = now - lastTickAt - intervalMs;
  return late >= WAKE_CLOCK_JUMP_MS ? late : 0;
}
/**
 * A main thread busy less than this share of a window is calm: catch-up work
 * and the brain's full idle collection (`brainIdleMemory.ts`) wait for it.
 */
export const CALM_LOOP_SHARE = 0.5;

/** Where a busy-share window starts: pass it to {@link loopBusyShareSince} later. */
export function loopMark(): EventLoopUtilization {
  return performance.eventLoopUtilization();
}

/**
 * The main thread's busy share (0 to 1) since `mark` ({@link loopMark}). A window shorter than `minWindowMs`
 * of real time is too little to judge, and reads as calm (0).
 */
export function loopBusyShareSince(mark: EventLoopUtilization, minWindowMs = 0): number {
  const window = performance.eventLoopUtilization(mark);
  return window.idle + window.active >= minWindowMs ? window.utilization : 0;
}

type WakeSettleLogger = { info(event: string, meta?: Record<string, unknown>): void };

export type WakeSettleDeps = {
  monotonicNow?: () => number;
  wallNow?: () => number;
  /**
   * The main thread's busy share (0 to 1) since the last call. The first call
   * of a wake only starts the window and its answer is not read.
   */
  loopBusyShare?: () => number;
  setTimer?: (handler: () => void, delayMs: number) => unknown;
};

export type WakeSettle = {
  /** A sign of a wake. Signs of the same wake (within the limit) count once. */
  noteWake(source: string): void;
  /** Resolves when `job` may run: at once outside a wake. Never rejects. */
  afterSettles(job: string): Promise<void>;
  setLogger(logger: WakeSettleLogger | null): void;
};

function tickLoopBusyShare(): () => number {
  let mark = loopMark();
  return () => {
    const share = loopBusyShareSince(mark);
    mark = loopMark();
    return share;
  };
}

export function createWakeSettle(deps: WakeSettleDeps = {}): WakeSettle {
  const monotonicNow = deps.monotonicNow ?? (() => performance.now());
  const wallNow = deps.wallNow ?? Date.now;
  const loopBusyShare = deps.loopBusyShare ?? tickLoopBusyShare();
  const setTimer = deps.setTimer ?? ((handler: () => void, delayMs: number) => {
    const handle = setTimeout(handler, delayMs);
    // Never hold a process open for a wake that no job waits on.
    handle.unref?.();
    return handle;
  });

  let logger: WakeSettleLogger | null = null;
  const log = (event: string, meta: Record<string, unknown>): void => {
    try {
      logger?.info(event, meta);
    } catch {
      // Nowhere left to say it; a logger's failure must never hold catch-up work.
    }
  };
  let anchor = { wall: wallNow(), mono: monotonicNow() };
  /**
   * When the last wake was first seen, on both clocks. A later sign is the same
   * wake while it comes within the limit with no sleep since (the wall clock
   * did not run ahead of the monotonic one, which stands still while asleep).
   */
  let lastWake: { wall: number; mono: number } | null = null;
  let wake: {
    source: string;
    startedAt: number;
    held: Map<string, number>;
    longestWaitMs: number;
  } | null = null;
  const queue: Array<{ job: string; queuedAt: number; release: () => void }> = [];
  let ticking = false;

  const end = (reason: "calm" | "limit"): void => {
    const current = wake;
    if (!current) return;
    wake = null;
    log("power.wake_settle_ended", {
      source: current.source,
      reason,
      settledAfterMs: Math.round(monotonicNow() - current.startedAt),
      held: Object.fromEntries(current.held),
      longestWaitMs: Math.round(current.longestWaitMs),
    });
  };

  const releaseNext = (): void => {
    const next = queue.shift();
    if (!next) return;
    if (wake) wake.longestWaitMs = Math.max(wake.longestWaitMs, monotonicNow() - next.queuedAt);
    next.release();
  };

  const tick = (): void => {
    ticking = false;
    if (!wake) return;
    const elapsed = monotonicNow() - wake.startedAt;
    const calm = loopBusyShare() < CALM_LOOP_SHARE;
    const overLimit = elapsed >= WAKE_SETTLE_MAX_MS;
    if (elapsed >= WAKE_SETTLE_MIN_MS && (calm || overLimit)) {
      if (queue.length === 0) {
        end(calm ? "calm" : "limit");
        return;
      }
      releaseNext();
    }
    ticking = true;
    setTimer(tick, WAKE_SETTLE_TICK_MS);
  };

  const noteWake = (source: string): void => {
    const now = monotonicNow();
    const wall = wallNow();
    anchor = { wall, mono: now };
    // Slept since the last wake: the wall clock ran ahead of the monotonic one.
    const slept = !lastWake || (wall - lastWake.wall) - (now - lastWake.mono) >= WAKE_CLOCK_JUMP_MS;
    if (lastWake && !slept && now - lastWake.mono < WAKE_SETTLE_MAX_MS) return;
    lastWake = { wall, mono: now };
    let event: "power.wake_settle_started" | "power.wake_settle_restarted" | null = null;
    if (!wake) {
      wake = { source, startedAt: now, held: new Map(), longestWaitMs: 0 };
      event = "power.wake_settle_started";
    } else if (slept) {
      // A new sleep while the last wake was still settling: its rush starts now.
      wake.startedAt = now;
      event = "power.wake_settle_restarted";
    }
    // The first share read starts the window it measures.
    loopBusyShare();
    if (!ticking) {
      ticking = true;
      setTimer(tick, WAKE_SETTLE_TICK_MS);
    }
    if (event) log(event, { source });
  };

  /** A wake nobody announced yet: the wall clock ran on while the monotonic clock stood. */
  const checkClock = (): void => {
    const wall = wallNow();
    const mono = monotonicNow();
    const jumpedMs = (wall - anchor.wall) - (mono - anchor.mono);
    anchor = { wall, mono };
    if (jumpedMs >= WAKE_CLOCK_JUMP_MS) noteWake("clock");
  };

  return {
    noteWake,
    afterSettles(job: string): Promise<void> {
      checkClock();
      if (!wake) return Promise.resolve();
      wake.held.set(job, (wake.held.get(job) ?? 0) + 1);
      return new Promise<void>((resolve) => {
        queue.push({ job, queuedAt: monotonicNow(), release: resolve });
      });
    },
    setLogger(next: WakeSettleLogger | null): void {
      logger = next;
    },
  };
}

const shared = createWakeSettle();

/** A sign that this machine just woke (see {@link WakeSettle.noteWake}). */
export function noteMachineWake(source: string): void {
  shared.noteWake(source);
}

/** Resolves when catch-up work `job` may run: at once outside a wake. */
export function afterWakeSettles(job: string): Promise<void> {
  return shared.afterSettles(job);
}

/** Where the start and end of each wake's settle are logged. */
export function setWakeSettleLogger(logger: WakeSettleLogger | null): void {
  shared.setLogger(logger);
}
