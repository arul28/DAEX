import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { isLowCpuOsPreemption, summarizeBrainStallProfile } from "./brainStallProfiler";
import {
  BRAIN_LOOP_WATCHDOG_BREADCRUMB_FILE,
  BRAIN_LOOP_WATCHDOG_LAST_WEDGE_FILE,
  BRAIN_LOOP_WATCHDOG_LAST_REPORT_FILE,
  BRAIN_LOOP_WATCHDOG_REPORT_FILE,
  buildBrainLoopWatchdogWorkerSource,
  evaluateBrainLoopWatchdog,
  readBrainLoopWatchdogLastWedge,
  recoverBrainLoopWatchdogBreadcrumb,
  classifyBrainLoopLag,
  brainLoopWorkerPausedMs,
  DEFAULT_BRAIN_RSS_RESTART_BYTES,
  initialBrainMemoryPressureState,
  resolveBrainLoopWatchdogThresholdMs,
  resolveBrainRssRestartBytes,
  trackBrainMemoryPressure,
  startBrainLoopWatchdog,
} from "./brainLoopWatchdog";
import {
  BRAIN_LOOP_FREEZE_LIMITS,
  BRAIN_LOOP_POST_WAKE_GRACE_MS,
  brainLoopFreezeCause as brainLoopFreezeCauseSource,
} from "./brainLoopWatchdogWorker";

/**
 * A function as the watchdog worker runs it: recompiled from its source text
 * with nothing of this module in scope. A minified bundle renames module
 * constants, so a body that names one throws in the worker and kills it.
 */
function asInWorker<T extends (...args: never[]) => unknown>(fn: T): T {
  return new Function(`return (${fn.toString()});`)() as T;
}
const brainLoopFreezeCause = asInWorker(brainLoopFreezeCauseSource);
const evaluateInWorker = asInWorker(evaluateBrainLoopWatchdog);

describe("brainLoopWatchdog", () => {

  it("builds a valid worker program from the tested watchdog evaluator", () => {
    expect(() => new Function(buildBrainLoopWatchdogWorkerSource())).not.toThrow();
  });

  // A restart cannot give a paged-out brain its memory back or make a drive
  // answer, and it ends every terminal and agent session the brain holds.
  it.each([
    { name: "a busy loop of its own", major: 3, minor: 900, cpuMs: 30_000, fsMs: null, cause: "self" },
    { name: "a busy loop that allocates as it spins", major: 3, minor: 120_000, cpuMs: 29_000, fsMs: null, cause: "self" },
    { name: "memory read back from swap", major: 400, minor: 2_000, cpuMs: 3_000, fsMs: null, cause: "memory" },
    { name: "compressed memory being unpacked", major: 0, minor: 120_000, cpuMs: 8_000, fsMs: null, cause: "memory" },
    { name: "Windows, where every fault reads as major", major: null, minor: null, cpuMs: 1_000, fsMs: null, cause: "self" },
    { name: "a file call the drive never answers", major: 0, minor: 500, cpuMs: 100, fsMs: 25_000, cause: "drive" },
    { name: "a file call still inside a healthy disk's time", major: 0, minor: 500, cpuMs: 100, fsMs: 2_000, cause: "self" },
  ])("blames $name on the right party", ({ major, minor, cpuMs, fsMs, cause }) => {
    expect(brainLoopFreezeCause({
      majorFaults: major,
      minorFaults: minor,
      cpuMs,
      windowMs: 30_000,
      syncFsCallBlockedMs: fsMs,
    }, BRAIN_LOOP_FREEZE_LIMITS)).toBe(cause);
  });

  it("detects a main-thread heartbeat gap while the worker check cadence stays healthy", () => {
    expect(evaluateInWorker({
      nowWallMs: 20_000,
      nowMonotonicMs: 20_000,
      lastHeartbeatWallMs: 4_000,
      lastHeartbeatMonotonicMs: 4_000,
      previousCheckWallMs: 19_000,
      previousCheckMonotonicMs: 19_000,
      thresholdMs: 15_000,
      checkIntervalMs: 1_000,
    })).toEqual({
      blocked: true,
      blockedMs: 16_000,
      slept: false,
      sleepGapMs: 0,
    });
  });

  it("skips a suspend/resume gap when worker wall and monotonic clocks jump together", () => {
    expect(evaluateInWorker({
      nowWallMs: 120_000,
      nowMonotonicMs: 120_000,
      lastHeartbeatWallMs: 1_000,
      lastHeartbeatMonotonicMs: 1_000,
      previousCheckWallMs: 2_000,
      previousCheckMonotonicMs: 2_000,
      thresholdMs: 15_000,
      checkIntervalMs: 1_000,
    })).toEqual({
      blocked: false,
      blockedMs: 119_000,
      slept: true,
      // Reported to the main thread, which cannot measure its own absence.
      sleepGapMs: 118_000,
    });
  });

  it("uses both clocks so a wall-clock adjustment alone cannot trigger a kill", () => {
    expect(evaluateInWorker({
      nowWallMs: 80_000,
      nowMonotonicMs: 5_000,
      lastHeartbeatWallMs: 1_000,
      lastHeartbeatMonotonicMs: 4_000,
      previousCheckWallMs: 79_000,
      previousCheckMonotonicMs: 4_000,
      thresholdMs: 15_000,
      checkIntervalMs: 1_000,
    })).toMatchObject({
      blocked: false,
      blockedMs: 1_000,
      slept: false,
    });
  });

  it("treats a Linux suspend/resume (wall clock jumped while monotonic paused) as sleep", () => {
    expect(evaluateInWorker({
      nowWallMs: 3_666_000,
      nowMonotonicMs: 8_215,
      lastHeartbeatWallMs: 1_000,
      lastHeartbeatMonotonicMs: 1_000,
      previousCheckWallMs: 2_000,
      previousCheckMonotonicMs: 2_000,
      thresholdMs: 30_000,
      checkIntervalMs: 5_000,
    })).toEqual({
      blocked: false,
      blockedMs: 7_215,
      slept: true,
      sleepGapMs: 3_664_000,
    });
  });

  it("credits accumulated off-CPU worker pauses during VM thaw without masking real wedges", () => {
    // 31 s since last heartbeat, 25 s of which the worker thread itself was off the CPU.
    expect(evaluateInWorker({
      nowWallMs: 35_000,
      nowMonotonicMs: 35_000,
      lastHeartbeatWallMs: 4_000,
      lastHeartbeatMonotonicMs: 4_000,
      previousCheckWallMs: 34_000,
      previousCheckMonotonicMs: 34_000,
      thresholdMs: 30_000,
      checkIntervalMs: 1_000,
      workerPausedSinceHeartbeatMs: 25_000,
    })).toEqual({
      blocked: false,
      blockedMs: 6_000,
      slept: false,
      sleepGapMs: 0,
    });
    // Still kills once 30 s of running time elapse after those pauses.
    expect(evaluateInWorker({
      nowWallMs: 60_000,
      nowMonotonicMs: 60_000,
      lastHeartbeatWallMs: 4_000,
      lastHeartbeatMonotonicMs: 4_000,
      previousCheckWallMs: 59_000,
      previousCheckMonotonicMs: 59_000,
      thresholdMs: 30_000,
      checkIntervalMs: 1_000,
      workerPausedSinceHeartbeatMs: 25_000,
    })).toEqual({
      blocked: true,
      blockedMs: 31_000,
      slept: false,
      sleepGapMs: 0,
    });
  });

  // The verdict for a lag, from what the main thread observed plus how long the
  // worker thread was also late inside that lag.
  it.each([
    {
      name: "a 17-minute suspension",
      // The 2026-08-20 report: 17-minute heartbeat lags with `lastCommand: "idle"`,
      // 2-5 seconds of CPU across the whole gap, and an event-loop histogram that
      // sometimes read zero. Every one of those was logged as a near miss. The
      // worker was late for almost all of the gap, so this is a suspension.
      input: {
        heartbeatLagMs: 1_048_563,
        eventLoopDelayMaxMs: 0,
        cpuDeltaMs: 4_000,
        majorPageFaultsDelta: 0,
        workerPausedMs: 1_048_000,
      },
      expected: { verdict: "suspended", suspensionShaped: true, observedLagMs: 1_048_563 },
    },
    {
      name: "the same lag with the worker still ticking",
      // Identical numbers, but the worker kept ticking through the gap. The main
      // thread was blocked in a syscall, not suspended, and nothing else can tell
      // a suspended process from that, so it stays a stall.
      input: {
        heartbeatLagMs: 1_048_563,
        eventLoopDelayMaxMs: 0,
        cpuDeltaMs: 4_000,
        majorPageFaultsDelta: 0,
        workerPausedMs: 0,
      },
      expected: { verdict: "stall", suspensionShaped: true, observedLagMs: 1_048_563 },
    },
    {
      name: "a busy loop",
      // The gap and the CPU it burned are the same length. CPU rules out a
      // suspension even though the worker reports a pause across the whole gap.
      input: {
        heartbeatLagMs: 600_000,
        eventLoopDelayMaxMs: 599_000,
        cpuDeltaMs: 598_000,
        majorPageFaultsDelta: 0,
        workerPausedMs: 600_000,
      },
      expected: { verdict: "stall", suspensionShaped: false, observedLagMs: 600_000 },
    },
    {
      name: "a short DarkWake sleep",
      // A 4 s lag the worker was late for almost all of is a suspension. The old
      // "never excuses a short stutter" expectation ruled this out by requiring a
      // 60 s gap; that change is intentional.
      input: {
        heartbeatLagMs: 3_800,
        eventLoopDelayMaxMs: 4_000,
        cpuDeltaMs: 5,
        majorPageFaultsDelta: 0,
        workerPausedMs: 3_200,
      },
      expected: { verdict: "suspended", suspensionShaped: true, observedLagMs: 4_000 },
    },
    {
      name: "the worst-case timer phase",
      // The worker's lateness began a heartbeat into a 2 s pause, the most the
      // timer phase can hide. Up to a heartbeat may go unexplained, so this is
      // still a suspension.
      input: {
        heartbeatLagMs: 2_000,
        eventLoopDelayMaxMs: 2_000,
        cpuDeltaMs: 10,
        majorPageFaultsDelta: 0,
        workerPausedMs: 1_000,
      },
      expected: { verdict: "suspended", suspensionShaped: true, observedLagMs: 2_000 },
    },
    {
      name: "an idle 2 s block with a 0.5 s worker hiccup",
      // The main thread blocked on its own. The worker had one short scheduling
      // hiccup inside the block, which must not turn the block into a suspension.
      input: {
        heartbeatLagMs: 2_000,
        eventLoopDelayMaxMs: 0,
        cpuDeltaMs: 10,
        majorPageFaultsDelta: 0,
        workerPausedMs: 500,
      },
      expected: { verdict: "stall", suspensionShaped: true, observedLagMs: 2_000 },
    },
    {
      name: "an idle 4 s block with a 1.5 s worker hiccup",
      // Same shape at a longer length: the worker was late for well under the
      // part of the block it would need to explain.
      input: {
        heartbeatLagMs: 4_000,
        eventLoopDelayMaxMs: 0,
        cpuDeltaMs: 10,
        majorPageFaultsDelta: 0,
        workerPausedMs: 1_500,
      },
      expected: { verdict: "stall", suspensionShaped: true, observedLagMs: 4_000 },
    },
    {
      name: "memory pressure with paging",
      // The process is swapping its own memory back in. That is a real stall even
      // though the worker was starved too, so the lag is not suspension-shaped.
      input: {
        heartbeatLagMs: 4_000,
        eventLoopDelayMaxMs: 0,
        cpuDeltaMs: 10,
        majorPageFaultsDelta: 50,
        workerPausedMs: 4_000,
      },
      expected: { verdict: "stall", suspensionShaped: false, observedLagMs: 4_000 },
    },
    {
      name: "the same lag on Windows, where faults are not counted",
      // The page-fault count is not meaningful on Windows, so the paging check is
      // skipped and the worker's lateness decides.
      input: {
        heartbeatLagMs: 4_000,
        eventLoopDelayMaxMs: 0,
        cpuDeltaMs: 10,
        majorPageFaultsDelta: null,
        workerPausedMs: 4_000,
      },
      expected: { verdict: "suspended", suspensionShaped: true, observedLagMs: 4_000 },
    },
    {
      name: "a long sleep that pages memory back in",
      // Lags of a minute or more skip the paging check, because a machine waking
      // from a long sleep may page memory back in.
      input: {
        heartbeatLagMs: 120_000,
        eventLoopDelayMaxMs: 0,
        cpuDeltaMs: 1_000,
        majorPageFaultsDelta: 500,
        workerPausedMs: 119_500,
      },
      expected: { verdict: "suspended", suspensionShaped: true, observedLagMs: 120_000 },
    },
    {
      name: "a sleep during 5 s calm cadence",
      // Under calm 5 s checks the worker's timer phase can hide up to one 5 s
      // interval of a real suspend before reporting lateness.
      input: {
        heartbeatLagMs: 12_000,
        eventLoopDelayMaxMs: 0,
        cpuDeltaMs: 10,
        majorPageFaultsDelta: 0,
        workerPausedMs: 8_000,
        heartbeatIntervalMs: 5_000,
      },
      expected: { verdict: "suspended", suspensionShaped: true, observedLagMs: 12_000 },
    },
    {
      name: "a 3 s freeze during 5 s calm cadence with zero worker pause",
      // Even when lagMs <= heartbeatIntervalMs, zero worker pause proves the
      // process stayed on the CPU and only the main thread stalled.
      input: {
        heartbeatLagMs: 3_000,
        eventLoopDelayMaxMs: 0,
        cpuDeltaMs: 10,
        majorPageFaultsDelta: 0,
        workerPausedMs: 0,
        heartbeatIntervalMs: 5_000,
      },
      expected: { verdict: "stall", suspensionShaped: true, observedLagMs: 3_000 },
    },
    {
      name: "an ordinary heartbeat",
      // Below the near-miss threshold: nothing to report and no suspension shape.
      input: {
        heartbeatLagMs: 12,
        eventLoopDelayMaxMs: 30,
        cpuDeltaMs: 1,
        majorPageFaultsDelta: 0,
        workerPausedMs: 0,
      },
      expected: { verdict: "normal", suspensionShaped: false, observedLagMs: 30 },
    },
  ])("tells a suspended process from a stalled one: $name", ({ input, expected }) => {
    expect(classifyBrainLoopLag(input)).toEqual(expected);
  });

  it.each([
    {
      name: "a pause fully inside the lag",
      lagMs: 10_000,
      pauses: [{ pausedMs: 4_000, resumedAtMonotonicMs: 98_000 }],
      expectedMs: 4_000,
    },
    {
      name: "a pause that began before the lag and ended inside it",
      lagMs: 5_000,
      pauses: [{ pausedMs: 8_000, resumedAtMonotonicMs: 99_000 }],
      expectedMs: 4_000,
    },
    {
      name: "a pause that ended before the lag began",
      lagMs: 5_000,
      pauses: [{ pausedMs: 2_000, resumedAtMonotonicMs: 90_000 }],
      expectedMs: 0,
    },
    {
      name: "two separate pauses",
      lagMs: 10_000,
      pauses: [
        { pausedMs: 2_000, resumedAtMonotonicMs: 93_000 },
        { pausedMs: 3_000, resumedAtMonotonicMs: 99_500 },
      ],
      expectedMs: 5_000,
    },
    {
      name: "a pause longer than the lag",
      lagMs: 2_000,
      pauses: [{ pausedMs: 50_000, resumedAtMonotonicMs: 100_000 }],
      expectedMs: 2_000,
    },
    {
      name: "a zero-length lag",
      lagMs: 0,
      pauses: [{ pausedMs: 2_000, resumedAtMonotonicMs: 100_000 }],
      expectedMs: 0,
    },
  ])(
    "measures how much of a lag the worker was also late for: $name",
    ({ lagMs, pauses, expectedMs }) => {
      const pausedMs = brainLoopWorkerPausedMs({ lagMs, lagEndMonotonicMs: 100_000, pauses });
      expect(pausedMs).toBe(expectedMs);
    },
  );

  it("only reports pressure after a full run of samples over the threshold", () => {
    const threshold = 1_000;
    let state = initialBrainMemoryPressureState();
    const feed = (rssBytes: number, nowMonotonicMs: number) => {
      const outcome = trackBrainMemoryPressure({
        state,
        rssBytes,
        thresholdBytes: threshold,
        nowMonotonicMs,
      });
      state = outcome.state;
      return outcome;
    };

    expect(feed(2_000, 0).triggered).toBe(false);
    expect(feed(2_000, 300_000).triggered).toBe(false);
    const third = feed(2_000, 600_000);
    expect(third.triggered).toBe(true);
    expect(third.sustainedMs).toBe(600_000);
    // Not on every sample after that: a leak that keeps growing must not
    // restart in a loop.
    for (let sample = 4; sample <= 14; sample += 1) {
      expect(feed(2_000, sample * 300_000).triggered, `sample ${sample}`).toBe(false);
    }
    // But it does ask again on the slow cadence. The host may have deferred or
    // failed the restart, and the memory it was asked about is still held.
    expect(feed(2_000, 15 * 300_000).triggered).toBe(true);
    expect(feed(2_000, 16 * 300_000).triggered).toBe(false);
  });

  it("forgets a run the moment memory comes back down", () => {
    const threshold = 1_000;
    let state = initialBrainMemoryPressureState();
    for (const rssBytes of [2_000, 2_000]) {
      state = trackBrainMemoryPressure({
        state,
        rssBytes,
        thresholdBytes: threshold,
        nowMonotonicMs: 0,
      }).state;
    }
    state = trackBrainMemoryPressure({
      state,
      rssBytes: 500,
      thresholdBytes: threshold,
      nowMonotonicMs: 300_000,
    }).state;
    expect(state).toEqual(initialBrainMemoryPressureState());
  });

  it("reports nothing when the mitigation is turned off", () => {
    expect(trackBrainMemoryPressure({
      state: initialBrainMemoryPressureState(),
      rssBytes: 8_000_000_000,
      thresholdBytes: null,
      nowMonotonicMs: 0,
      requiredSamples: 1,
    }).triggered).toBe(false);
  });

  it("reads the restart threshold without letting a typo arm a restart loop", () => {
    expect(resolveBrainRssRestartBytes(undefined)).toBe(DEFAULT_BRAIN_RSS_RESTART_BYTES);
    expect(resolveBrainRssRestartBytes("nonsense")).toBe(DEFAULT_BRAIN_RSS_RESTART_BYTES);
    expect(resolveBrainRssRestartBytes("0")).toBeNull();
    expect(resolveBrainRssRestartBytes("off")).toBeNull();
    // A zero in any unit is the same explicit "off" as the word: only an
    // unparseable value earns the default back.
    expect(resolveBrainRssRestartBytes("0kb")).toBeNull();
    expect(resolveBrainRssRestartBytes("0 mb")).toBeNull();
    expect(resolveBrainRssRestartBytes("2000000000")).toBe(2_000_000_000);
    // A threshold an idle brain is already over would restart it forever.
    expect(resolveBrainRssRestartBytes("1000")).toBe(268_435_456);
    // A unit suffix is read, not truncated. `parseInt` read "1gb" as 1, which
    // the floor above then turned into 256 MB -- the restart chain the floor
    // exists to prevent.
    expect(resolveBrainRssRestartBytes("1gb")).toBe(1_073_741_824);
    expect(resolveBrainRssRestartBytes("2 GB")).toBe(2_147_483_648);
    expect(resolveBrainRssRestartBytes("1500mb")).toBe(1_572_864_000);
    // Anything the whole value does not explain falls back to the default.
    expect(resolveBrainRssRestartBytes("1.5e9")).toBe(DEFAULT_BRAIN_RSS_RESTART_BYTES);
    expect(resolveBrainRssRestartBytes("2000000000 bytes")).toBe(DEFAULT_BRAIN_RSS_RESTART_BYTES);
  });

  it("allows Windows background work more time before declaring the brain wedged", () => {
    expect(resolveBrainLoopWatchdogThresholdMs(undefined, "win32")).toBe(60_000);
    expect(resolveBrainLoopWatchdogThresholdMs(undefined, "darwin")).toBe(30_000);
    expect(resolveBrainLoopWatchdogThresholdMs("45000", "win32")).toBe(45_000);
  });

  it("renames a crash breadcrumb to last-wedge and emits the recovery warning", () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-loop-watchdog-"));
    const breadcrumb = {
      lastCommand: "ai.getStatus",
      blockedMs: 16_250,
      ts: "2026-07-23T12:00:00.000Z",
    };
    fs.writeFileSync(
      path.join(runtimeDir, BRAIN_LOOP_WATCHDOG_BREADCRUMB_FILE),
      JSON.stringify(breadcrumb),
      "utf8",
    );
    const warn = vi.fn();
    try {
      expect(recoverBrainLoopWatchdogBreadcrumb({ runtimeDir, warn })).toEqual(breadcrumb);
      expect(warn).toHaveBeenCalledWith("brain.recovered_from_wedge", breadcrumb);
      expect(fs.existsSync(path.join(runtimeDir, BRAIN_LOOP_WATCHDOG_BREADCRUMB_FILE))).toBe(false);
      expect(JSON.parse(
        fs.readFileSync(path.join(runtimeDir, BRAIN_LOOP_WATCHDOG_LAST_WEDGE_FILE), "utf8"),
      )).toEqual(breadcrumb);
      expect(readBrainLoopWatchdogLastWedge(runtimeDir)).toEqual(breadcrumb);
    } finally {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  // A brain starting beside one that is waiting out a machine-caused freeze
  // (two brains on one home) must not count that live wait as a crash.
  it.each([
    ["leaves a fresh breadcrumb whose writer is still running", () => process.ppid, 0, false],
    ["recovers a fresh breadcrumb whose writer has exited", () => spawnSync(process.execPath, ["-e", ""]).pid, 0, true],
    ["recovers a live pid's breadcrumb once it is too old to be that writer's", () => process.ppid, 10 * 60_000, true],
  ])("%s", (_name, writerPid, ageMs, recovers) => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-loop-watchdog-writer-"));
    const breadcrumb = {
      pid: writerPid(),
      lastCommand: "projects.open",
      blockedMs: 45_000,
      ts: new Date(Date.now() - ageMs).toISOString(),
      freezeCause: "memory",
    };
    const breadcrumbPath = path.join(runtimeDir, BRAIN_LOOP_WATCHDOG_BREADCRUMB_FILE);
    fs.writeFileSync(breadcrumbPath, JSON.stringify(breadcrumb), "utf8");
    try {
      const recovered = recoverBrainLoopWatchdogBreadcrumb({ runtimeDir, warn: vi.fn() });
      expect(recovered?.freezeCause ?? null).toBe(recovers ? "memory" : null);
      expect(recovered?.pid ?? null).toBe(recovers ? breadcrumb.pid : null);
      expect(fs.existsSync(breadcrumbPath)).toBe(!recovers);
      expect(readBrainLoopWatchdogLastWedge(runtimeDir)?.lastCommand ?? null).toBe(recovers ? "projects.open" : null);
    } finally {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("preserves watchdog diagnostics and recovers the matching Node report", () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-loop-watchdog-report-"));
    const breadcrumb = {
      lastCommand: "idle",
      blockedMs: 31_250,
      ts: "2026-08-01T04:11:00.000Z",
      thresholdMs: 30_000,
      diagnostics: {
        capturedAt: "2026-08-01T04:10:29.000Z",
        heartbeatLagMs: 12,
        eventLoopDelay: { maxMs: 24, meanMs: 20, p99Ms: 23 },
        memory: {
          rss: 1_000,
          heapTotal: 900,
          heapUsed: 800,
          external: 100,
          arrayBuffers: 50,
        },
        resources: {
          userCpuMicros: 10,
          systemCpuMicros: 20,
          maxRssKb: 30,
          minorPageFaults: 40,
          majorPageFaults: 50,
          fsReads: 60,
          fsWrites: 70,
          voluntaryContextSwitches: 80,
          involuntaryContextSwitches: 90,
        },
      },
      diagnosticReportPath: path.join(runtimeDir, BRAIN_LOOP_WATCHDOG_REPORT_FILE),
    };
    fs.writeFileSync(
      path.join(runtimeDir, BRAIN_LOOP_WATCHDOG_BREADCRUMB_FILE),
      JSON.stringify(breadcrumb),
      "utf8",
    );
    fs.writeFileSync(
      path.join(runtimeDir, BRAIN_LOOP_WATCHDOG_REPORT_FILE),
      "diagnostic report",
      "utf8",
    );
    try {
      const recovered = recoverBrainLoopWatchdogBreadcrumb({ runtimeDir, warn: vi.fn() });
      expect(recovered).toEqual({
        ...breadcrumb,
        diagnosticReportPath: path.join(runtimeDir, BRAIN_LOOP_WATCHDOG_LAST_REPORT_FILE),
      });
      expect(fs.existsSync(path.join(runtimeDir, BRAIN_LOOP_WATCHDOG_REPORT_FILE))).toBe(false);
      expect(fs.readFileSync(
        path.join(runtimeDir, BRAIN_LOOP_WATCHDOG_LAST_REPORT_FILE),
        "utf8",
      )).toBe("diagnostic report");
      expect(readBrainLoopWatchdogLastWedge(runtimeDir)).toEqual(recovered);
    } finally {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("reports a recovered breadcrumb once before a disabled watchdog returns", () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-loop-watchdog-capture-"));
    const breadcrumb = {
      lastCommand: "chat.send",
      blockedMs: 18_000,
      ts: "2026-07-23T12:00:00.000Z",
    };
    fs.writeFileSync(
      path.join(runtimeDir, BRAIN_LOOP_WATCHDOG_BREADCRUMB_FILE),
      JSON.stringify(breadcrumb),
      "utf8",
    );
    const onRecovered = vi.fn();
    try {
      const stop = startBrainLoopWatchdog({
        runtimeDir,
        env: { ADE_DISABLE_LOOP_WATCHDOG: "1" },
        warn: vi.fn(),
        onRecovered,
      });
      stop();
      expect(onRecovered).toHaveBeenCalledTimes(1);
      expect(onRecovered).toHaveBeenCalledWith(breadcrumb);
    } finally {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("grants full post-wake thaw grace after sleep even across early heartbeats, and kills once expired", () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-loop-watchdog-grace-"));
    try {
      const runHarness = () => {
        let nowMs = 1_000_000;
        let cpuMicros = 0;
        let onMessage: ((message: unknown) => void) | null = null;
        let onTick: (() => void) | null = null;
        const kills: string[] = [];
        const FakeDate = class extends Date {
          constructor(...args: unknown[]) {
            if (args.length === 0) super(nowMs);
            else super(...(args as [number]));
          }
          static override now() {
            return nowMs;
          }
        };
        const fakeProcess = {
          pid: process.pid,
          platform: "linux",
          hrtime: { bigint: () => BigInt(nowMs) * 1_000_000n },
          resourceUsage: () => ({
            majorPageFault: 0,
            minorPageFault: 0,
            userCPUTime: cpuMicros,
            systemCPUTime: 0,
          }),
          kill: (_pid: number, signal: string) => { kills.push(signal); },
        };
        const fakeRequire = (specifier: string) => {
          if (specifier === "node:fs") return { ...fs, writeSync: () => 0 };
          if (specifier === "node:path") return path;
          if (specifier === "node:worker_threads") {
            return {
              parentPort: {
                on: (event: string, listener: (message: unknown) => void) => {
                  if (event === "message") onMessage = listener;
                },
                postMessage: () => {},
              },
              workerData: {
                runtimeDir,
                breadcrumbFile: BRAIN_LOOP_WATCHDOG_BREADCRUMB_FILE,
                heartbeatFile: "brain-heartbeat.json",
                heartbeatRefreshMs: 15_000,
                thresholdMs: 30_000,
                checkIntervalMs: 1_000,
                nearMissMs: 2_000,
                reportEnabled: false,
                reportPath: path.join(runtimeDir, BRAIN_LOOP_WATCHDOG_REPORT_FILE),
                reportSignal: "SIGUSR2",
                reportGraceMs: 0,
                sampleEnabled: false,
                samplePath: path.join(runtimeDir, "sample.txt"),
                sampleSeconds: 1,
                sampleTimeoutMs: 1_000,
              },
            };
          }
          throw new Error(`unexpected require: ${specifier}`);
        };
        const run = new Function(
          "require", "process", "Date", "setInterval", "clearInterval", "setTimeout",
          buildBrainLoopWatchdogWorkerSource(),
        );
        run(
          fakeRequire,
          fakeProcess,
          FakeDate,
          (fn: () => void) => { onTick = fn; return 1; },
          () => {},
          (fn: () => void) => { fn(); return 1; },
        );
        return {
          advance: (ms: number, addedCpuMs = 0) => {
            nowMs += ms;
            cpuMicros += addedCpuMs * 1_000;
            onTick?.();
          },
          heartbeat: (sentAtMonotonicMs?: number) => onMessage?.({
            type: "heartbeat",
            lastCommand: "account.machine_publish",
            ...(typeof sentAtMonotonicMs === "number" ? { sentAtMonotonicMs } : { sentAtMonotonicMs: nowMs }),
          }),
          now: () => nowMs,
          kills,
        };
      };

      // Case 1: sleep arms full 90s thaw grace; a post-wake heartbeat that lands
      // right before post-wake onWoke/reconnect/GC work does NOT strip the grace,
      // and a real self-freeze after the 90s grace window still kills.
      const recovered = runHarness();
      const preSleepSentAt = recovered.now();
      recovered.heartbeat(preSleepSentAt);
      recovered.advance(60_000, 50_000); // VM sleeps 60s (arms 90s grace, resets CPU baseline)
      recovered.heartbeat(); // early post-wake heartbeat before thaw burst
      for (let i = 0; i < 35; i += 1) recovered.advance(1_000, 1_000); // 35s post-wake thaw stall (still inside 90s)
      expect(recovered.kills).toEqual([]);
      // Advance past the 90s thaw window with healthy beats, then wedge.
      for (let i = 0; i < 60; i += 1) {
        recovered.advance(1_000, 100);
        recovered.heartbeat();
      }
      for (let i = 0; i < 31; i += 1) recovered.advance(1_000, 1_000); // real self-freeze after thaw window
      expect(recovered.kills).toContain("SIGKILL");

      // Case 2: stuck brain that never beats past the 90s grace window is killed.
      const stuck = runHarness();
      stuck.heartbeat();
      stuck.advance(60_000); // VM sleeps 60s -> arms 90s grace
      for (let i = 0; i < Math.floor(BRAIN_LOOP_POST_WAKE_GRACE_MS / 1_000) - 1; i += 1) {
        stuck.advance(1_000, 1_000);
      }
      expect(stuck.kills).toEqual([]);
      stuck.advance(2_000, 2_000); // past 90s grace with no heartbeat
      expect(stuck.kills).toContain("SIGKILL");
    } finally {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("attributes Node ESM/CJS module-loader stalls to module-load with a bounded, privacy-safe fingerprint", () => {
    const buildProfile = (frames: Array<{ functionName: string; url: string }>) => {
      const ordered = [...frames].reverse();
      const nodes: Array<{ id: number; callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number }; children?: number[] }> = [
        { id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: 0, columnNumber: 0 }, children: [2] },
      ];
      ordered.forEach((frame, index) => {
        const id = index + 2;
        const isLeaf = index === ordered.length - 1;
        nodes.push({
          id,
          callFrame: { functionName: frame.functionName, url: frame.url, lineNumber: 1, columnNumber: 1 },
          ...(isLeaf ? {} : { children: [id + 1] }),
        });
      });
      const leafId = nodes.length;
      return {
        nodes,
        samples: Array.from({ length: 500 }, () => leafId),
        timeDeltas: Array.from({ length: 500 }, () => 5_000),
      };
    };

    const esm = summarizeBrainStallProfile(buildProfile([
      { functionName: "internalModuleStat", url: "node:internal/fs/utils" },
      { functionName: "defaultResolve", url: "node:internal/modules/esm/resolve" },
      { functionName: "finalizeResolution", url: "node:internal/modules/esm/resolve" },
      { functionName: "loadJose", url: "file:///Users/secret/app/dist/lazy-chunk.cjs" },
    ]));
    expect(esm?.cause).toBe("module-load");
    expect(esm?.fingerprint).toEqual(["brain-stall", "module-load", "loadJose"]);
    expect(esm?.fingerprint.join("|")).not.toContain("/Users/secret");

    const pkg = summarizeBrainStallProfile(buildProfile([
      { functionName: "Module._load", url: "node:internal/modules/cjs/loader" },
      { functionName: "init", url: "file:///Users/secret/node_modules/@modelcontextprotocol/sdk/dist/index.js" },
      { functionName: "connectMcp", url: "file:///Users/secret/app/dist/bootstrap.cjs" },
    ]));
    expect(pkg?.cause).toBe("module-load");
    expect(pkg?.fingerprint).toEqual(["brain-stall", "module-load", "@modelcontextprotocol/sdk"]);
  });

  it("filters >1 s JS-leaf OS/VM pauses across multiple runs without masking real JS or native stalls", () => {
    const baseNodes = [
      { id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: 0, columnNumber: 0 }, children: [2, 3, 4, 5, 6, 7] },
      { id: 2, callFrame: { functionName: "(idle)", url: "", lineNumber: 0, columnNumber: 0 } },
      { id: 3, callFrame: { functionName: "innocentA", url: "file:///app/dist/cli.cjs", lineNumber: 10, columnNumber: 1 } },
      { id: 4, callFrame: { functionName: "innocentB", url: "file:///app/dist/cli.cjs", lineNumber: 20, columnNumber: 1 } },
      { id: 5, callFrame: { functionName: "realSpinLoop", url: "file:///app/dist/cli.cjs", lineNumber: 30, columnNumber: 1 } },
      { id: 6, callFrame: { functionName: "readFileSync", url: "node:fs", lineNumber: 40, columnNumber: 1 } },
      { id: 7, callFrame: { functionName: "(program)", url: "", lineNumber: 0, columnNumber: 0 } },
    ];

    // Two >1 s VM pauses on different JS frames (neither alone is >90% of total) -> os-pause.
    const multiPause = summarizeBrainStallProfile({
      nodes: baseNodes,
      samples: [2, 3, 3, 2, 4, 4, 2],
      timeDeltas: [2_000, 2_000, 3_000_000, 2_000, 2_000, 3_500_000, 2_000],
    });
    expect(multiPause?.cause).toBe("os-pause");
    expect(multiPause?.fingerprint).toEqual(["brain-stall", "os-pause"]);
    expect(multiPause?.culprit).toBeNull();
    expect(multiPause?.osPauseMs).toBe(6_500);

    // One 4 s VM pause on innocentA + a real 2.5 s tight JS loop in realSpinLoop -> blames realSpinLoop with active durations.
    const mixedSamples = [2, 3, 3, 2, ...Array.from({ length: 1_251 }, () => 5), 2];
    const mixedDeltas = [2_000, 2_000, 4_000_000, 2_000, ...Array.from({ length: 1_251 }, () => 2_000), 2_000];
    const mixed = summarizeBrainStallProfile({
      nodes: baseNodes,
      samples: mixedSamples,
      timeDeltas: mixedDeltas,
    });
    expect(mixed?.cause).toBe("ade-code");
    expect(mixed?.anchor).toBe("realSpinLoop");
    expect(mixed?.fingerprint).toEqual(["brain-stall", "ade-code", "realSpinLoop"]);
    expect(mixed?.longestRunMs).toBe(2_500);
    expect(mixed?.runs).toBe(1);
    expect(mixed?.singleGap).toBe(false);
    expect(mixed?.osPauseMs).toBe(4_000);

    // A 4 s pure OS-pause run must NOT mask a separate 1.5 s real JS stall (which is below the 2 s near-miss bar).
    const pausePlusSubNearMiss = summarizeBrainStallProfile({
      nodes: baseNodes,
      samples: [2, 3, 3, 2, ...Array.from({ length: 751 }, () => 5), 2],
      timeDeltas: [2_000, 2_000, 4_000_000, 2_000, ...Array.from({ length: 751 }, () => 2_000), 2_000],
    });
    expect(pausePlusSubNearMiss?.cause).toBe("ade-code");
    expect(pausePlusSubNearMiss?.anchor).toBe("realSpinLoop");
    expect(pausePlusSubNearMiss?.longestRunMs).toBe(1_500);
    expect(pausePlusSubNearMiss?.runs).toBe(1);
    expect(pausePlusSubNearMiss?.singleGap).toBe(false);

    // An OS pause inside the same run as a 2.5 s JS stall must not mark the JS stall as singleGap,
    // and a huge trailing idle exit delta must never leak into the preceding busy run.
    const sameRunPauseAndIdleExit = summarizeBrainStallProfile({
      nodes: baseNodes,
      samples: [2, 3, 3, ...Array.from({ length: 1_251 }, () => 5), 2],
      timeDeltas: [2_000, 2_000, 4_000_000, ...Array.from({ length: 1_251 }, () => 2_000), 5_000_000],
    });
    expect(sameRunPauseAndIdleExit?.cause).toBe("ade-code");
    expect(sameRunPauseAndIdleExit?.anchor).toBe("realSpinLoop");
    expect(sameRunPauseAndIdleExit?.singleGap).toBe(false);
    expect(sameRunPauseAndIdleExit?.longestRunMs).toBe(2_502);
    expect(sameRunPauseAndIdleExit?.osPauseMs).toBe(4_000);

    // A single 3 s blocking node:fs readFileSync sample is NOT an OS pause -> stays file-system and marks singleGap.
    const nativeBlock = summarizeBrainStallProfile({
      nodes: baseNodes,
      samples: [2, 6, 6, 2],
      timeDeltas: [2_000, 2_000, 3_000_000, 2_000],
    });
    expect(nativeBlock?.cause).toBe("file-system");
    expect(nativeBlock?.singleGap).toBe(true);
    expect(nativeBlock?.fingerprint).toEqual(["brain-stall", "file-system"]);

    // A 3 s (program) gap plus 10 ms of JS must classify as unknown instead of blaming the tiny helper.
    const programGap = summarizeBrainStallProfile({
      nodes: baseNodes,
      samples: [2, 7, 7, 3, 3, 3, 3, 3, 2],
      timeDeltas: [2_000, 2_000, 3_000_000, 2_000, 2_000, 2_000, 2_000, 2_000, 2_000],
    });
    expect(programGap?.cause).toBe("unknown");
    expect(programGap?.culprit).toBeNull();

    // A real 1.99 s JS stall with 20 ms of (program) keeps its JS culprit instead of collapsing to unknown.
    const jsPlusProgram = summarizeBrainStallProfile({
      nodes: baseNodes,
      samples: [2, ...Array.from({ length: 995 }, () => 5), ...Array.from({ length: 10 }, () => 7), 2],
      timeDeltas: [2_000, ...Array.from({ length: 995 }, () => 2_000), ...Array.from({ length: 10 }, () => 2_000), 2_000],
    });
    expect(jsPlusProgram?.cause).toBe("ade-code");
    expect(jsPlusProgram?.anchor).toBe("realSpinLoop");

    // A 1.5 s OS pause plus a separate 3 s (program) freeze keeps the 3 s non-pause longestRunMs.
    const pausePlusProgram = summarizeBrainStallProfile({
      nodes: baseNodes,
      samples: [2, 3, 3, 2, 7, 7, 2],
      timeDeltas: [2_000, 2_000, 1_500_000, 2_000, 2_000, 3_000_000, 2_000],
    });
    expect(pausePlusProgram?.cause).toBe("unknown");
    expect(pausePlusProgram?.longestRunMs).toBeGreaterThanOrEqual(3_000);

    // Repeated short-slice Atomics.wait(..., 25) lock contention attributed to a JS caller
    // has low CPU but no >= 500 ms preemption gap, so it stays reportable (never os-pause).
    const lockWait = summarizeBrainStallProfile({
      nodes: baseNodes,
      samples: [2, ...Array.from({ length: 131 }, () => 5), 2],
      timeDeltas: [2_000, ...Array.from({ length: 131 }, () => 25_000), 2_000],
    });
    expect(lockWait?.cause).toBe("ade-code");
    expect(isLowCpuOsPreemption(lockWait!, { cpuMs: 69 })).toBe(false);

    // Multi-slice 600 ms OS preemption gaps on a JS leaf with <50% CPU classify as os-pause.
    const osPreempted = summarizeBrainStallProfile({
      nodes: baseNodes,
      samples: [2, ...Array.from({ length: 7 }, () => 3), 2],
      timeDeltas: [2_000, ...Array.from({ length: 7 }, () => 600_000), 2_000],
    });
    expect(osPreempted?.cause).toBe("ade-code");
    expect(isLowCpuOsPreemption(osPreempted!, { cpuMs: 500 })).toBe(true);
  });

  it("classifies sampled GC share of the longest blamed run using unrounded microseconds and omits it on non-GC stalls", () => {
    const nodes = [
      { id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: 0, columnNumber: 0 }, children: [2, 3, 4] },
      { id: 2, callFrame: { functionName: "(idle)", url: "", lineNumber: 0, columnNumber: 0 } },
      { id: 3, callFrame: { functionName: "(garbage collector)", url: "", lineNumber: 0, columnNumber: 0 } },
      { id: 4, callFrame: { functionName: "workLoop", url: "file:///app/dist/cli.cjs", lineNumber: 12, columnNumber: 1 } },
    ];
    // Helper: each run is [id, durationUs] pairs terminated by a trailing (idle) sample with idleExitUs.
    const makeRuns = (runSpecs: Array<{ slices: Array<[number, number]>; idleExitUs?: number }>) => {
      const samples: number[] = [2];
      const timeDeltas: number[] = [2_000];
      for (const spec of runSpecs) {
        // First sample enters the run; each slice owns the delta to the next sample.
        let first = true;
        for (const [id, us] of spec.slices) {
          if (first) {
            samples.push(id);
            timeDeltas.push(2_000);
            first = false;
          } else {
            samples.push(id);
            timeDeltas.push(0);
          }
          samples.push(id);
          timeDeltas.push(us);
        }
        samples.push(2);
        timeDeltas.push(spec.idleExitUs ?? 2_000);
      }
      return { nodes, samples, timeDeltas };
    };

    // 1. GC concentrated in two shorter runs (2.5 s each) while the longest run (4 s) has zero GC -> none.
    const gcInShorterRuns = summarizeBrainStallProfile(makeRuns([
      { slices: [[3, 2_500_000]] },
      { slices: [[3, 2_500_000]] },
      { slices: [[4, 800_000], [4, 800_000], [4, 800_000], [4, 800_000], [4, 800_000]] },
    ]));
    expect(gcInShorterRuns?.cause).toBe("garbage-collection");
    expect(gcInShorterRuns?.fingerprint).toEqual(["brain-stall", "garbage-collection"]);
    expect(gcInShorterRuns?.longestRunGcShare).toBe("none");

    // 2. Exact 50% boundary (1,500,000 us GC + 1,500,000 us JS = 3,000,000 us) -> up_to_half.
    const exactHalf = summarizeBrainStallProfile(makeRuns([
      { slices: [[3, 2_100_000]] },
      { slices: [[3, 1_500_000], [4, 750_000], [4, 750_000]] },
    ]));
    expect(exactHalf?.cause).toBe("garbage-collection");
    expect(exactHalf?.longestRunGcShare).toBe("up_to_half");

    // 3. One microsecond over 50% (1,500,001 us GC + 1,499,999 us JS = 3,000,000 us) -> over_half.
    const justOverHalf = summarizeBrainStallProfile(makeRuns([
      { slices: [[3, 1_500_001], [4, 750_000], [4, 749_999]] },
    ]));
    expect(justOverHalf?.cause).toBe("garbage-collection");
    expect(justOverHalf?.longestRunGcShare).toBe("over_half");

    // 4. Tie between two equally long runs in the SAME category -> keeps that category.
    const sameCategoryTie = summarizeBrainStallProfile(makeRuns([
      { slices: [[3, 2_000_000], [4, 500_000], [4, 500_000]] },
      { slices: [[3, 2_500_000], [4, 500_000]] },
    ]));
    expect(sameCategoryTie?.cause).toBe("garbage-collection");
    expect(sameCategoryTie?.longestRunGcShare).toBe("over_half");

    // 5. Tie between equally long runs in DIFFERENT categories -> mixed_tie.
    const mixedTie = summarizeBrainStallProfile(makeRuns([
      { slices: [[3, 2_500_000], [4, 500_000]] },
      { slices: [[3, 1_000_000], [4, 500_000], [4, 500_000], [4, 500_000], [4, 500_000]] },
    ]));
    expect(mixedTie?.cause).toBe("garbage-collection");
    expect(mixedTie?.longestRunGcShare).toBe("mixed_tie");

    // 6. Excluded >1 s JS OS pause in the longest run + huge trailing idle exit delta after GC.
    const pauseAndIdleExit = summarizeBrainStallProfile(makeRuns([
      // 4 s JS OS pause excluded -> non-pause run is 1.5 s GC + 1.0 s JS = 2.5 s -> over_half.
      // 5 s idle exit delta after GC must never be counted.
      { slices: [[4, 4_000_000], [4, 500_000], [4, 500_000], [3, 1_500_000]], idleExitUs: 5_000_000 },
    ]));
    expect(pauseAndIdleExit?.cause).toBe("garbage-collection");
    expect(pauseAndIdleExit?.longestRunGcShare).toBe("over_half");
    expect(pauseAndIdleExit?.longestRunMs).toBe(2_500);

    // 7. Trailing idle exit delta on a 50/50 run must not push GC over 50%.
    const idleExitAfterHalf = summarizeBrainStallProfile(makeRuns([
      { slices: [[3, 2_100_000]] },
      { slices: [[4, 750_000], [4, 750_000], [3, 1_500_000]], idleExitUs: 6_000_000 },
    ]));
    expect(idleExitAfterHalf?.cause).toBe("garbage-collection");
    expect(idleExitAfterHalf?.longestRunGcShare).toBe("up_to_half");

    // 8. Non-GC stall omits longestRunGcShare (null).
    const nonGc = summarizeBrainStallProfile(makeRuns([
      { slices: [[4, 800_000], [4, 800_000], [4, 800_000], [3, 600_000]] },
    ]));
    expect(nonGc?.cause).toBe("ade-code");
    expect(nonGc?.longestRunGcShare).toBeNull();
  });
});
