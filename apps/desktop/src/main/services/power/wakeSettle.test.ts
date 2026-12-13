import { describe, expect, it } from "vitest";
import {
  createWakeSettle,
  WAKE_CLOCK_JUMP_MS,
  WAKE_SETTLE_MAX_MS,
  WAKE_SETTLE_MIN_MS,
  WAKE_SETTLE_TICK_MS,
} from "./wakeSettle";

/**
 * Catch-up work held after a wake must never be held for good, must go one
 * job at a time (or the queue becomes a second rush), and must not wait at
 * all outside a wake.
 */
function harness(options: { busy?: () => number } = {}) {
  let mono = 0;
  let wall = 1_000_000;
  let pending: { at: number; run: () => void } | null = null;
  const settle = createWakeSettle({
    monotonicNow: () => mono,
    wallNow: () => wall,
    loopBusyShare: options.busy ?? (() => 0),
    setTimer: (run, delayMs) => {
      pending = { at: mono + delayMs, run };
      return pending;
    },
    clearTimer: () => {
      pending = null;
    },
  });
  const advance = async (ms: number): Promise<void> => {
    const until = mono + ms;
    while (pending && pending.at <= until) {
      const next: { at: number; run: () => void } = pending;
      pending = null;
      wall += next.at - mono;
      mono = next.at;
      next.run();
      await Promise.resolve();
    }
    wall += until - mono;
    mono = until;
    await Promise.resolve();
  };
  /** A sleep: the wall clock runs on while the monotonic clock stands. */
  const sleep = (ms: number) => {
    wall += ms;
  };
  return { settle, advance, sleep };
}

function track(promise: Promise<void>): { done: () => boolean } {
  let done = false;
  void promise.then(() => {
    done = true;
  });
  return { done: () => done };
}

describe("wakeSettle", () => {
  it("never holds work outside a wake", async () => {
    const { settle } = harness();
    const job = track(settle.afterSettles("pr_watch"));
    await Promise.resolve();
    expect(job.done()).toBe(true);
    expect(settle.settling()).toBe(false);
  });

  it("sees a wake at the first call after the clock jump, and lets held jobs go one per calm tick", async () => {
    const { settle, advance, sleep } = harness();
    sleep(WAKE_CLOCK_JUMP_MS * 10);
    const first = track(settle.afterSettles("github_relay"));
    const second = track(settle.afterSettles("pr_watch"));
    expect(settle.settling()).toBe(true);

    await advance(WAKE_SETTLE_MIN_MS - WAKE_SETTLE_TICK_MS);
    expect(first.done()).toBe(false);

    await advance(WAKE_SETTLE_TICK_MS);
    expect(first.done()).toBe(true);
    expect(second.done()).toBe(false);

    await advance(WAKE_SETTLE_TICK_MS);
    expect(second.done()).toBe(true);
    await advance(WAKE_SETTLE_TICK_MS);
    expect(settle.settling()).toBe(false);
  });

  it("lets every held job go past the limit even when the main thread never calms", async () => {
    const { settle, advance } = harness({ busy: () => 1 });
    settle.noteWake("heartbeat");
    const jobs = [track(settle.afterSettles("a")), track(settle.afterSettles("b"))];

    await advance(WAKE_SETTLE_MAX_MS - WAKE_SETTLE_TICK_MS);
    expect(jobs.some((job) => job.done())).toBe(false);

    await advance(WAKE_SETTLE_TICK_MS * 3);
    expect(jobs.every((job) => job.done())).toBe(true);
    expect(settle.settling()).toBe(false);
  });

  it("counts later signs of the same wake once", async () => {
    const { settle, advance } = harness();
    settle.noteWake("heartbeat");
    await advance(WAKE_SETTLE_MIN_MS + WAKE_SETTLE_TICK_MS);
    expect(settle.settling()).toBe(false);

    // The keep-awake's sign of the same wake, a minute in: no second window.
    await advance(30_000);
    settle.noteWake("cloud_keep_awake");
    const job = track(settle.afterSettles("default_branch_pull"));
    await Promise.resolve();
    expect(job.done()).toBe(true);
  });
});
