import { describe, expect, it, vi } from "vitest";
import { createBrainFreshnessMonitor } from "./brainFreshnessMonitor";

describe("createBrainFreshnessMonitor", () => {
  it("defers restart while work is active even past maxIdleWaitMs and restarts once idle", async () => {
    let nowMs = 0;
    let fileVersion = 1;
    let idle = false;
    let idlePolls = 0;
    const warn = vi.fn();
    const restart = vi.fn(async () => {});

    const monitor = createBrainFreshnessMonitor({
      filePath: "/fake/brain.cjs",
      runningHash: "hash-v1",
      isIdle: async () => {
        idlePolls += 1;
        // Stay busy past two 30-minute windows, then go idle.
        if (idlePolls >= 5) idle = true;
        return idle;
      },
      restart,
      logger: { warn },
      stat: async () => ({ mtimeMs: fileVersion * 1_000, size: 100 + fileVersion }),
      computeHash: async () => `hash-v${fileVersion}`,
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
      },
      settleMs: 10,
      idlePollMs: 10 * 60_000,
      maxIdleWaitMs: 30 * 60_000,
    });

    // Baseline stat
    await monitor.probeNow();
    expect(restart).not.toHaveBeenCalled();

    // New build lands on disk
    fileVersion = 2;
    await monitor.probeNow();

    expect(warn).toHaveBeenCalledWith("brain.freshness_mismatch", {
      runningHash: "hash-v1",
      diskHash: "hash-v2",
    });
    expect(warn).toHaveBeenCalledWith(
      "brain.freshness_restart_deferred",
      expect.objectContaining({ runningHash: "hash-v1", diskHash: "hash-v2" }),
    );
    expect(warn).not.toHaveBeenCalledWith("brain.freshness_restart_forced", expect.anything());
    expect(restart).toHaveBeenCalledTimes(1);
    monitor.stop();
  });

  it("skips restart if disk hash returns to runningHash before brain becomes idle", async () => {
    let nowMs = 0;
    let fileVersion = 1;
    let polls = 0;
    const restart = vi.fn(async () => {});

    const monitor = createBrainFreshnessMonitor({
      filePath: "/fake/brain.cjs",
      runningHash: "hash-v1",
      isIdle: async () => {
        polls += 1;
        if (polls === 1) return false;
        // Rollback restored v1 while busy
        fileVersion = 1;
        return true;
      },
      restart,
      logger: { warn: vi.fn() },
      stat: async () => ({ mtimeMs: fileVersion * 1_000, size: 100 + fileVersion }),
      computeHash: async () => `hash-v${fileVersion}`,
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
      },
      settleMs: 10,
      idlePollMs: 5_000,
      maxIdleWaitMs: 30 * 60_000,
    });

    await monitor.probeNow();
    fileVersion = 2;
    await monitor.probeNow();

    expect(restart).not.toHaveBeenCalled();
    monitor.stop();
  });

  it("aborts restart if the binary becomes unreadable before idle completes", async () => {
    let nowMs = 0;
    let fileVersion = 1;
    let unreadable = false;
    let polls = 0;
    const warn = vi.fn();
    const restart = vi.fn(async () => {});

    const monitor = createBrainFreshnessMonitor({
      filePath: "/fake/brain.cjs",
      runningHash: "hash-v1",
      isIdle: async () => {
        polls += 1;
        if (polls === 1) return false;
        unreadable = true;
        return true;
      },
      restart,
      logger: { warn },
      stat: async () => ({ mtimeMs: fileVersion * 1_000, size: 100 + fileVersion }),
      computeHash: async () => (unreadable ? null : `hash-v${fileVersion}`),
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
      },
      settleMs: 10,
      idlePollMs: 5_000,
      maxIdleWaitMs: 30 * 60_000,
    });

    await monitor.probeNow();
    fileVersion = 2;
    await monitor.probeNow();

    expect(restart).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      "brain.freshness_rehash_unreadable",
      expect.objectContaining({ runningHash: "hash-v1", diskHash: "hash-v2" }),
    );
    monitor.stop();
  });
});
