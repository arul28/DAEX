import { describe, expect, it } from "vitest";
import { restartWindowsBrainServiceImmediateAsync } from "./windowsFastRestart";
import type { WindowsServicePidRecord } from "./installWindows";

function samplePidRecord(overrides: Partial<WindowsServicePidRecord> = {}): WindowsServicePidRecord {
  return {
    supervisorPid: 1001,
    runtimePid: 2001,
    runtimeStartedAtMs: 1_000,
    restartCount: 0,
    lastExitCode: null,
    lastExitAt: null,
    nextRestartAt: null,
    lastLaunchError: null,
    sessionBound: false,
    ...overrides,
  };
}

describe("restartWindowsBrainServiceImmediateAsync (Windows fast-layer Brain swap)", () => {
  it("stops the supervised Brain cooperatively, waits for exit, and verifies the replacement Brain answers runtime/info", async () => {
    const pidsAlive = new Set<number>([1001, 2001]);
    const shutdownCalls: number[] = [];
    let probeCount = 0;

    const result = await restartWindowsBrainServiceImmediateAsync({
      socketPath: "\\\\.\\pipe\\ade-runtime-test",
      currentPid: 9999,
      readPidRecord: () => samplePidRecord(),
      isPidAlive: (pid) => pidsAlive.has(pid),
      verifySupervisor: async (pid) => pid === 1001,
      requestShutdown: async ({ pid }) => {
        shutdownCalls.push(pid);
        pidsAlive.delete(pid);
        return { requested: true };
      },
      probeRuntimeInfo: async () => {
        probeCount += 1;
        if (probeCount === 1) return { ok: false, reason: "starting" };
        if (probeCount === 2) return { ok: true, pid: 2001, version: "1.2.144", buildHash: "old" };
        return { ok: true, pid: 2002, version: "1.2.145-beta.2", buildHash: "1002145002-abcdef123456" };
      },
      sleep: async () => {},
      pollIntervalMs: 10,
      stopWaitMs: 500,
      bootWaitMs: 500,
    });

    expect(shutdownCalls).toEqual([2001]);
    expect(result).toEqual({
      ok: true,
      domain: "windows-supervisor",
      error: null,
      newPid: 2002,
      buildHash: "1002145002-abcdef123456",
    });
  });

  it("supports closed-app Brain self-restart under a verified supervisor and refuses when supervisor PID is recycled or missing", async () => {
    const notedStops: string[] = [];
    const shutdownCalls: number[] = [];
    const selfOk = await restartWindowsBrainServiceImmediateAsync({
      socketPath: "\\\\.\\pipe\\ade-runtime-test",
      currentPid: 2001,
      readPidRecord: () => samplePidRecord(),
      isPidAlive: (pid) => pid === 1001 || pid === 2001,
      verifySupervisor: async (pid) => pid === 1001,
      noteStopIntent: () => notedStops.push("accepted_update"),
      requestShutdown: async ({ pid }) => {
        shutdownCalls.push(pid);
        return { requested: true };
      },
      sleep: async () => {},
    });
    expect(selfOk).toEqual({ ok: true, domain: "windows-supervisor", error: null });
    expect(notedStops).toEqual(["accepted_update"]);
    expect(shutdownCalls).toEqual([2001]);

    // Failed self-shutdown must clear the recorded stop intent so a later crash
    // is not misclassified as an accepted update.
    let clearedCount = 0;
    const selfFailed = await restartWindowsBrainServiceImmediateAsync({
      socketPath: "\\\\.\\pipe\\ade-runtime-test",
      currentPid: 2001,
      readPidRecord: () => samplePidRecord(),
      isPidAlive: (pid) => pid === 1001 || pid === 2001,
      verifySupervisor: async (pid) => pid === 1001,
      noteStopIntent: () => notedStops.push("accepted_update_failed"),
      clearStopIntent: () => { clearedCount += 1; },
      requestShutdown: async () => ({ requested: false, reason: "pipe_busy" }),
      sleep: async () => {},
    });
    expect(selfFailed).toEqual({
      ok: false,
      domain: "windows-supervisor",
      error: "windows_brain_self_shutdown_failed: pipe_busy",
    });
    expect(clearedCount).toBe(1);

    // Recycled supervisor PID: alive() says true, but identity check rejects it —
    // must NOT shut down the Brain without a real supervisor to respawn it.
    const recycledSupervisor = await restartWindowsBrainServiceImmediateAsync({
      socketPath: "\\\\.\\pipe\\ade-runtime-test",
      currentPid: 2001,
      readPidRecord: () => samplePidRecord(),
      isPidAlive: () => true,
      verifySupervisor: async () => false,
      requestShutdown: async () => {
        throw new Error("should not request shutdown when supervisor identity is unverified");
      },
      sleep: async () => {},
    });
    expect(recycledSupervisor).toEqual({
      ok: false,
      domain: "windows-supervisor",
      error: "windows_supervisor_not_running",
    });

    const unsupervised = await restartWindowsBrainServiceImmediateAsync({
      socketPath: "\\\\.\\pipe\\ade-runtime-test",
      currentPid: 2001,
      readPidRecord: () => null,
      isPidAlive: () => false,
      sleep: async () => {},
    });
    expect(unsupervised).toEqual({
      ok: false,
      domain: "windows-supervisor",
      error: "windows_supervisor_not_running",
    });
  });

  it("escalates only when parentPid AND channel Brain command line match, recording stop in isolated runtimeDir", async () => {
    const pidsAlive = new Set<number>([1001, 2001]);
    const marked: Array<{ pid: number; runtimeDir: string }> = [];
    let clock = 0;

    // 1. Mismatched command line (recycled PID under same parent) must NOT be killed.
    const refused = await restartWindowsBrainServiceImmediateAsync({
      env: { ADE_HOME: "C:\\Users\\alice\\.ade-isolated" },
      launcherPath: "C:\\Users\\alice\\.ade-isolated\\service\\ade-runtime.ps1",
      socketPath: "\\\\.\\pipe\\ade-runtime-test",
      currentPid: 9999,
      readPidRecord: () => samplePidRecord(),
      isPidAlive: (pid) => pidsAlive.has(pid),
      verifySupervisor: async () => true,
      requestShutdown: async () => ({ requested: false, reason: "wedged" }),
      readProcessFacts: async (pid) => ({
        state: "found",
        facts: {
          pid,
          parentPid: 1001,
          startTime: "2026-01-01T00:00:00Z",
          executablePath: "C:\\Windows\\System32\\notepad.exe",
          commandLine: "notepad.exe notes.txt",
        },
      }),
      killVerifiedProcess: async () => {
        throw new Error("must not kill unrelated process");
      },
      sleep: async () => { clock += 50; },
      nowMs: () => clock,
      stopWaitMs: 100,
      forceWaitMs: 100,
    });
    expect(refused).toEqual({ ok: false, domain: "windows-supervisor", error: "windows_brain_stop_failed" });

    // 2. Verified Brain command line + supervisor parentPid gets killed and replacement answers healthy.
    clock = 0;
    const escalated = await restartWindowsBrainServiceImmediateAsync({
      env: { ADE_HOME: "C:\\Users\\alice\\.ade-isolated" },
      launcherPath: "C:\\Users\\alice\\.ade-isolated\\service\\ade-runtime.ps1",
      socketPath: "\\\\.\\pipe\\ade-runtime-test",
      currentPid: 9999,
      readPidRecord: () => samplePidRecord(),
      isPidAlive: (pid) => pidsAlive.has(pid),
      verifySupervisor: async () => true,
      requestShutdown: async () => ({ requested: false, reason: "wedged" }),
      readProcessFacts: async (pid) => ({
        state: "found",
        facts: {
          pid,
          parentPid: 1001,
          startTime: "2026-01-01T00:00:00Z",
          executablePath: "C:\\Users\\alice\\AppData\\Local\\Programs\\ADE\\ADE.exe",
          commandLine: "\"C:\\Users\\alice\\AppData\\Local\\Programs\\ADE\\ADE.exe\" \"C:\\Users\\alice\\AppData\\Local\\Programs\\ADE\\resources\\ade-cli\\cli.cjs\" serve --socket \"\\\\.\\pipe\\ade-runtime-test\"",
        },
      }),
      killVerifiedProcess: async (facts) => {
        pidsAlive.delete(facts.pid);
        return "killed";
      },
      markStoppedBy: (pid, runtimeDir) => marked.push({ pid, runtimeDir }),
      probeRuntimeInfo: async () => ({ ok: true, pid: 2003, version: "1.2.145-beta.2", buildHash: "1002145002-123456" }),
      sleep: async () => { clock += 50; },
      nowMs: () => clock,
      stopWaitMs: 100,
      forceWaitMs: 100,
      bootWaitMs: 500,
    });
    expect(escalated).toEqual({
      ok: true,
      domain: "windows-supervisor",
      error: null,
      newPid: 2003,
      buildHash: "1002145002-123456",
    });
    expect(marked).toEqual([
      { pid: 2001, runtimeDir: expect.stringMatching(/ade-isolated[\\/]+runtime/i) },
    ]);
  });
});
