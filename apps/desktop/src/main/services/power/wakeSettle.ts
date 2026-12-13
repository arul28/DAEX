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
 * than {@link WAKE_SETTLE_CALM_SHARE} of the last tick), then lets the waiting
 * jobs go one per calm tick, so the queue never becomes a second rush. Past
 * {@link WAKE_SETTLE_MAX_MS} the rest go one per tick, calm or not: nothing
 * waits longer than that plus its place in the queue. What a person asks for
 * never waits here.
 *
 * A wake is seen three ways: the brain heartbeat's suspend gap
 * (`brainHeartbeat.ts`, within one 15 s beat), the DAEX Cloud keep-awake's
 * wake sign, and here at a call, when the wall clock moved a minute more than
 * the monotonic clock since the last look (the monotonic clock stops while a
 * DAEX Cloud computer is frozen), so the first job after a wake waits even
 * before the heartbeat has beaten. Every time is on the monotonic clock: a
 * wake steps the wall clock.
 */

export const WAKE_SETTLE_MIN_MS = 15_000;
export const WAKE_SETTLE_MAX_MS = 90_000;
export const WAKE_SETTLE_TICK_MS = 1_000;
export const WAKE_SETTLE_CALM_SHARE = 0.5;
/** Wall time past monotonic time since the last look that reads as a sleep. */
export const WAKE_CLOCK_JUMP_MS = 60_000;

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
  clearTimer?: (handle: unknown) => void;
};

export type WakeSettle = {
  /** A sign of a wake. Signs of the same wake (within the limit) count once. */
  noteWake(source: string): void;
  /** True while a wake has not settled or its held jobs have not all gone. */
  settling(): boolean;
  /** Resolves when `job` may run: at once outside a wake. Never rejects. */
  afterSettles(job: string): Promise<void>;
  setLogger(logger: WakeSettleLogger | null): void;
  /** Lets every held job go and stops the tick (tests, shutdown). */
  dispose(): void;
};

function defaultLoopBusyShare(): () => number {
  let last: EventLoopUtilization | null = null;
  return () => {
    const now = performance.eventLoopUtilization();
    const share = last ? performance.eventLoopUtilization(now, last).utilization : 0;
    last = now;
    return share;
  };
}

export function createWakeSettle(deps: WakeSettleDeps = {}): WakeSettle {
  const monotonicNow = deps.monotonicNow ?? (() => performance.now());
  const wallNow = deps.wallNow ?? Date.now;
  const loopBusyShare = deps.loopBusyShare ?? defaultLoopBusyShare();
  const setTimer = deps.setTimer ?? ((handler: () => void, delayMs: number) => {
    const handle = setTimeout(handler, delayMs);
    // Never hold a process open for a wake that no job waits on.
    handle.unref?.();
    return handle;
  });
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  let logger: WakeSettleLogger | null = null;
  let anchor = { wall: wallNow(), mono: monotonicNow() };
  /** When the last wake was first seen; its later signs within the limit are the same wake. */
  let lastWakeAt: number | null = null;
  let wake: {
    source: string;
    startedAt: number;
    held: Map<string, number>;
    longestWaitMs: number;
  } | null = null;
  const queue: Array<{ job: string; queuedAt: number; release: () => void }> = [];
  let timer: unknown = null;

  const end = (reason: "calm" | "limit"): void => {
    const current = wake;
    if (!current) return;
    wake = null;
    logger?.info("power.wake_settle_ended", {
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
    timer = null;
    if (!wake) return;
    const elapsed = monotonicNow() - wake.startedAt;
    const calm = loopBusyShare() < WAKE_SETTLE_CALM_SHARE;
    const overLimit = elapsed >= WAKE_SETTLE_MAX_MS;
    if (elapsed >= WAKE_SETTLE_MIN_MS && (calm || overLimit)) {
      if (queue.length === 0) {
        end(calm ? "calm" : "limit");
        return;
      }
      releaseNext();
    }
    timer = setTimer(tick, WAKE_SETTLE_TICK_MS);
  };

  const noteWake = (source: string): void => {
    const now = monotonicNow();
    anchor = { wall: wallNow(), mono: now };
    if (lastWakeAt !== null && now - lastWakeAt < WAKE_SETTLE_MAX_MS) return;
    lastWakeAt = now;
    if (!wake) {
      wake = { source, startedAt: now, held: new Map(), longestWaitMs: 0 };
      logger?.info("power.wake_settle_started", { source });
    }
    // The first share read starts the window it measures.
    loopBusyShare();
    if (timer === null) timer = setTimer(tick, WAKE_SETTLE_TICK_MS);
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
    settling(): boolean {
      checkClock();
      return wake !== null || queue.length > 0;
    },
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
    dispose(): void {
      if (timer !== null) clearTimer(timer);
      timer = null;
      while (queue.length > 0) queue.shift()!.release();
      wake = null;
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

export function machineWakeSettling(): boolean {
  return shared.settling();
}

/** Where the start and end of each wake's settle are logged. */
export function setWakeSettleLogger(logger: WakeSettleLogger | null): void {
  shared.setLogger(logger);
}
