/**
 * Keeps a frame ring warm on a CPU budget.
 *
 * The sampler runs only while something wants the ring (a watch, a settle
 * wait, a recent observe or action) and sleeps otherwise. Its cadence follows
 * what each sample cost: an idle DXGI or ScreenCaptureKit answer costs nearly
 * nothing and can come often; a PrintWindow composite of a shared desktop is
 * spaced out so the driver stays under its duty cycle. One sample is in
 * flight at a time, and failures back off.
 */

import type { CuaFrameSample } from "../../../../shared/types/cuaFrameRing";
import type { FrameRing } from "./frameRing";

export type FrameRingSamplerOptions = {
  /** Cadence while something waits on the ring or the screen just moved. Default 100 ms. */
  activeIntervalMs?: number;
  /** Cadence while warm and still. Default 500 ms. */
  idleIntervalMs?: number;
  /** Share of wall time sampling may use while idle. Default 1%. */
  idleDutyCycle?: number;
  /** Share of wall time sampling may use while active. Default 5%. */
  activeDutyCycle?: number;
  /** How long a `touch` keeps the ring warm. Default 30 s. */
  warmMs?: number;
  /** Longest failure backoff. Default 10 s. */
  maxBackoffMs?: number;
};

export type FrameRingSamplerDeps = {
  ring: FrameRing;
  /**
   * One sample from the driver. Null means there is nothing to sample now (no
   * helper running): the sampler pauses until the next `touch`, `demand` or
   * `kick`, and keeps every demand it holds.
   */
  sample: () => Promise<CuaFrameSample | null>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  /** A failed sample, for the caller's counters. Never a screen detail. */
  onError?: (error: unknown, consecutive: number) => void;
  options?: FrameRingSamplerOptions;
};

export type FrameRingSampler = {
  /** Keeps the sampler running until the returned release is called. */
  demand(): () => void;
  /** Keeps the ring warm for `warmMs` (an observe, an action). */
  touch(): void;
  /** Samples now, unless one is already in flight. */
  kick(): void;
  readonly running: boolean;
  stop(): void;
};

const RECENT_MOTION_MS = 1_000;

export function createFrameRingSampler(deps: FrameRingSamplerDeps): FrameRingSampler {
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => {
    const timer = setTimeout(fn, ms);
    // A warm ring must never keep the process alive on its own.
    (timer as { unref?: () => void }).unref?.();
    return timer;
  });
  const clearTimer = deps.clearTimer ?? ((timer: ReturnType<typeof setTimeout>) => clearTimeout(timer));
  const options = deps.options ?? {};
  const activeIntervalMs = Math.max(16, options.activeIntervalMs ?? 100);
  const idleIntervalMs = Math.max(activeIntervalMs, options.idleIntervalMs ?? 500);
  const idleDuty = Math.min(1, Math.max(0.001, options.idleDutyCycle ?? 0.01));
  const activeDuty = Math.min(1, Math.max(idleDuty, options.activeDutyCycle ?? 0.05));
  const warmMs = Math.max(0, options.warmMs ?? 30_000);
  const maxBackoffMs = Math.max(idleIntervalMs, options.maxBackoffMs ?? 10_000);

  let demands = 0;
  let warmUntil = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timerDueAt = Infinity;
  let lastEndAt = -Infinity;
  let inFlight = false;
  let stopped = false;
  let paused = false;
  let failures = 0;
  let lastChangeAt = -Infinity;
  let lastCostMs = 0;

  const wanted = () => !stopped && !paused && (demands > 0 || deps.ring.hasWaiters || now() < warmUntil);

  const nextDelay = (): number => {
    if (failures > 0) return Math.min(maxBackoffMs, idleIntervalMs * 2 ** Math.min(6, failures - 1));
    const active = deps.ring.hasWaiters || now() - lastChangeAt < RECENT_MOTION_MS;
    const base = active ? activeIntervalMs : idleIntervalMs;
    const duty = active ? activeDuty : idleDuty;
    // A sample that took `cost` ms is followed by at least cost / duty of rest.
    return Math.max(base, Math.ceil(lastCostMs / duty) - lastCostMs);
  };

  const schedule = (delay: number) => {
    if (timer || inFlight || !wanted()) return;
    timerDueAt = now() + delay;
    timer = setTimer(() => {
      timer = null;
      void run();
    }, delay);
  };

  /**
   * Starts a stopped sampler now; brings a pending idle sample forward to the
   * cadence the ring wants now (a settle just began), never past the duty cycle.
   */
  const wake = () => {
    if (!timer) {
      schedule(0);
      return;
    }
    const due = lastEndAt + nextDelay();
    if (due >= timerDueAt) return;
    clearTimer(timer);
    timer = null;
    schedule(Math.max(0, due - now()));
  };

  /** `force`: one sample even when nothing demands the ring (a kick). */
  const run = async (force = false) => {
    if (inFlight || stopped || (!force && !wanted())) return;
    paused = false;
    inFlight = true;
    const started = now();
    try {
      const sample = await deps.sample();
      if (!sample) paused = true;
      else {
        lastCostMs = typeof sample.costMs === "number" && Number.isFinite(sample.costMs)
          ? Math.max(0, sample.costMs)
          : Math.max(0, now() - started);
        if (!stopped && deps.ring.ingest(sample)) lastChangeAt = now();
        failures = 0;
      }
    } catch (error) {
      failures += 1;
      deps.onError?.(error, failures);
    } finally {
      inFlight = false;
      lastEndAt = now();
    }
    schedule(nextDelay());
  };

  return {
    demand() {
      demands += 1;
      paused = false;
      schedule(0);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        demands = Math.max(0, demands - 1);
      };
    },
    touch() {
      warmUntil = Math.max(warmUntil, now() + warmMs);
      paused = false;
      wake();
    },
    kick() {
      if (timer) {
        clearTimer(timer);
        timer = null;
      }
      void run(true);
    },
    get running() { return timer !== null || inFlight; },
    stop() {
      stopped = true;
      if (timer) clearTimer(timer);
      timer = null;
    },
  };
}
