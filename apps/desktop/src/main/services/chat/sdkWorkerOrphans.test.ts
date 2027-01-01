import { afterEach, describe, expect, it, vi } from "vitest";
import type * as ProcessExecution from "../shared/processExecution";

const taskkillMocks = vi.hoisted(() => ({
  sync: vi.fn(() => true),
  async: vi.fn(async () => true),
}));

vi.mock("../shared/processExecution", async (importActual) => ({
  ...(await importActual<typeof ProcessExecution>()),
  killWindowsProcessTree: taskkillMocks.sync,
  killWindowsProcessTreeAsync: taskkillMocks.async,
}));

import {
  isLegacySdkWorkerCommand,
  recoverSdkWorkerOrphans,
  resetSdkWorkerOrphanSweepForTests,
  selectOrphanedSdkWorkers,
} from "./sdkWorkerOrphans";
import { parseProcessRows } from "../shared/processOrphans";

const WORKER = "/Applications/ADE.app/Contents/Resources/ade-cli/copilotSdkWorker.cjs";
const noWait = async () => {};

afterEach(() => {
  resetSdkWorkerOrphanSweepForTests();
  taskkillMocks.sync.mockClear();
  taskkillMocks.async.mockClear();
});

describe("isLegacySdkWorkerCommand", () => {
  it("accepts the executables old builds forked the worker with", () => {
    expect(isLegacySdkWorkerCommand(`/Applications/ADE.app/Contents/MacOS/ADE ${WORKER}`)).toBe(true);
    expect(isLegacySdkWorkerCommand(
      "/Applications/ADE Beta.app/Contents/MacOS/ADE Beta /Applications/ADE Beta.app/Contents/Resources/ade-cli/droidSdkWorker.cjs",
    )).toBe(true);
    expect(isLegacySdkWorkerCommand(
      "/Users/me/Applications/ADE Alpha.app/Contents/MacOS/ADE Alpha /Users/me/Applications/ADE Alpha.app/Contents/Resources/app.asar.unpacked/dist/main/piSdkWorker.cjs",
    )).toBe(true);
    // A dev brain, and the npm CLI under a version manager.
    expect(isLegacySdkWorkerCommand("node /Users/me/src/ADE/apps/ade-cli/dist/copilotSdkWorker.cjs")).toBe(true);
    expect(isLegacySdkWorkerCommand(
      "/Users/me/.nvm/versions/node/v24.24.0/bin/node /Users/me/.nvm/versions/node/v24.24.0/lib/node_modules/ade-cli/dist/droidSdkWorker.cjs",
    )).toBe(true);
    // Electron as node, from the dev desktop build.
    expect(isLegacySdkWorkerCommand(
      "/Users/me/src/ADE/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron /Users/me/src/ADE/apps/desktop/dist/main/piSdkWorker.cjs",
    )).toBe(true);
    expect(isLegacySdkWorkerCommand("/usr/bin/node /opt/ade/copilotSdkWorker.cjs\n")).toBe(true);
  });

  it("rejects other programs that only name the worker script", () => {
    expect(isLegacySdkWorkerCommand(`tail -f ${WORKER}`)).toBe(false);
    expect(isLegacySdkWorkerCommand("/usr/bin/tail -f /x/copilotSdkWorker.cjs")).toBe(false);
    expect(isLegacySdkWorkerCommand(`vim ${WORKER}`)).toBe(false);
    expect(isLegacySdkWorkerCommand(`cat ${WORKER}`)).toBe(false);
    // A folder named ADE is not the app binary.
    expect(isLegacySdkWorkerCommand("/Users/me/ADE/bin/watch /Users/me/ADE/copilotSdkWorker.cjs")).toBe(false);
    expect(isLegacySdkWorkerCommand("/Users/me/ADE /Users/me/ADE/copilotSdkWorker.cjs")).toBe(false);
    // The app binary running a script outside its own bundle.
    expect(isLegacySdkWorkerCommand(
      "/Applications/ADE.app/Contents/MacOS/ADE /tmp/copilotSdkWorker.cjs",
    )).toBe(false);
    // node with flags, or with more arguments after the script.
    expect(isLegacySdkWorkerCommand("node --inspect /x/copilotSdkWorker.cjs")).toBe(false);
    expect(isLegacySdkWorkerCommand("node /x/copilotSdkWorker.cjs --watch")).toBe(false);
    expect(isLegacySdkWorkerCommand("node /x/copilotSdkWorker.cjs.bak")).toBe(false);
  });
});

describe("selectOrphanedSdkWorkers", () => {
  it("selects only supported SDK workers whose owner is dead", () => {
    const alive = new Set([100, 200]);
    const rows = [
      { pid: 11, ppid: 100, command: `node ${WORKER} --ade-owner-pid=100` },
      { pid: 12, ppid: 1, command: `node ${WORKER} --ade-owner-pid=300` },
      { pid: 13, ppid: 200, command: "node /opt/ade/droidSdkWorker.cjs --ade-owner-pid=200" },
      { pid: 14, ppid: 1, command: "node /opt/ade/piSdkWorker.cjs --ade-owner-pid=500" },
      { pid: 15, ppid: 1, command: "node /usr/local/bin/some-other-worker.cjs --ade-owner-pid=300" },
      // The standalone runtime runs workers through its own hidden commands.
      { pid: 16, ppid: 1, command: "/home/u/.ade/bin/ade __ade-copilot-sdk-worker --ade-owner-pid=300" },
      { pid: 17, ppid: 200, command: "/home/u/.ade/bin/ade __ade-droid-sdk-worker --ade-owner-pid=200" },
      { pid: 18, ppid: 1, command: "/home/u/.ade/bin/ade __ade-pi-sdk-worker --ade-owner-pid=301" },
    ];

    const selected = selectOrphanedSdkWorkers(rows, {
      selfPid: 500,
      platform: "darwin",
      isAlive: (pid) => alive.has(pid),
    });

    expect(selected).toEqual([
      { pid: 12, ppid: 1, ownerPid: 300 },
      { pid: 16, ppid: 1, ownerPid: 300 },
      { pid: 18, ppid: 1, ownerPid: 301 },
    ]);
  });

  it("treats an unmarked worker as orphaned only when POSIX reparented it to init", () => {
    const rows = [
      { pid: 21, ppid: 1, command: `node ${WORKER}` },
      { pid: 22, ppid: 200, command: `node ${WORKER}` },
      { pid: 23, ppid: 1, command: `tail -f ${WORKER}` },
    ];

    expect(selectOrphanedSdkWorkers(rows, { selfPid: 500, platform: "linux", isAlive: () => true })).toEqual([
      { pid: 21, ppid: 1, ownerPid: null },
    ]);
    // Windows recycles pids and never reparents to 1, so unmarked workers are skipped.
    expect(selectOrphanedSdkWorkers(rows, { selfPid: 500, platform: "win32", isAlive: () => false })).toEqual([]);
  });

  it("reads POSIX ps rows and the tab-separated Windows query", () => {
    expect(parseProcessRows("  42     1 /usr/bin/node /opt/ade/droidSdkWorker.cjs --ade-owner-pid=9\n")).toEqual([
      { pid: 42, ppid: 1, command: "/usr/bin/node /opt/ade/droidSdkWorker.cjs --ade-owner-pid=9" },
    ]);
    expect(parseProcessRows("42\t9\t\"C:\\ADE\\ADE.exe\" \"C:\\ADE\\piSdkWorker.cjs\" --ade-owner-pid=9\r\n")).toEqual([
      { pid: 42, ppid: 9, command: "\"C:\\ADE\\ADE.exe\" \"C:\\ADE\\piSdkWorker.cjs\" --ade-owner-pid=9" },
    ]);
  });
});

describe("recoverSdkWorkerOrphans", () => {
  it("uses a forced tree kill on Windows and never a POSIX signal", async () => {
    const running = new Set([31]);
    const killTree = vi.fn((pid: number) => {
      running.delete(pid);
      return true;
    });
    const kill = vi.fn();

    const result = await recoverSdkWorkerOrphans({
      deps: {
        platform: "win32",
        selfPid: 1,
        listProcesses: async () => (
          running.has(31)
            ? [{ pid: 31, ppid: 30, command: `"C:\\ADE\\ADE.exe" "C:\\ADE\\copilotSdkWorker.cjs" --ade-owner-pid=30` }]
            : []
        ),
        isAlive: (pid) => running.has(pid),
        kill,
        killTree,
        waitMs: noWait,
      },
    });

    expect(killTree).toHaveBeenCalledWith(31);
    expect(kill).not.toHaveBeenCalled();
    expect(result).toEqual({ recoveredPids: [31], failedPids: [], skippedPids: [] });
  });

  it("kills with the async taskkill on Windows, so the startup sweep never blocks", async () => {
    await recoverSdkWorkerOrphans({
      deps: {
        platform: "win32",
        selfPid: 1,
        listProcesses: async () => [
          { pid: 33, ppid: 30, command: `"C:\\ADE\\ADE.exe" "C:\\ADE\\droidSdkWorker.cjs" --ade-owner-pid=30` },
        ],
        isAlive: () => false,
        waitMs: noWait,
      },
    });

    expect(taskkillMocks.async).toHaveBeenCalledWith(33);
    expect(taskkillMocks.sync).not.toHaveBeenCalled();
  });

  it("escalates SIGTERM to SIGKILL for an orphan that ignores SIGTERM", async () => {
    const running = new Set([51]);
    const kill = vi.fn((pid: number, signal: NodeJS.Signals) => {
      if (signal === "SIGKILL") running.delete(pid);
    });
    const listProcesses = vi.fn(async () => (
      running.has(51) ? [{ pid: 51, ppid: 1, command: `node ${WORKER} --ade-owner-pid=50` }] : []
    ));

    const result = await recoverSdkWorkerOrphans({
      deps: {
        platform: "darwin",
        selfPid: 1,
        listProcesses,
        isAlive: (pid) => running.has(pid),
        kill,
        waitMs: noWait,
      },
    });

    expect(kill.mock.calls).toEqual([[51, "SIGTERM"], [51, "SIGKILL"]]);
    expect(result).toEqual({ recoveredPids: [51], failedPids: [], skippedPids: [] });
  });

  it("avoids killing a PID after it belongs to another process", async () => {
    let listed = 0;
    const kill = vi.fn();
    const result = await recoverSdkWorkerOrphans({
      deps: {
        platform: "linux",
        selfPid: 1,
        listProcesses: async () => (
          listed++ < 2 ? [{ pid: 61, ppid: 1, command: `node ${WORKER} --ade-owner-pid=60` }] : []
        ),
        isAlive: (pid) => pid === 61,
        kill,
        waitMs: noWait,
      },
    });

    expect(kill.mock.calls).toEqual([[61, "SIGTERM"]]);
    expect(result).toEqual({ recoveredPids: [], failedPids: [], skippedPids: [61] });
  });

  it("re-lists before the first kill of every later orphan", async () => {
    const running = new Set([71, 72]);
    let reused = false;
    const killTree = vi.fn((pid: number) => {
      running.delete(pid);
      if (pid === 71) reused = true;
      return true;
    });
    const listProcesses = vi.fn(async () => [
      ...(running.has(71) ? [{ pid: 71, ppid: 70, command: `"C:\\ADE\\ADE.exe" "C:\\ADE\\piSdkWorker.cjs" --ade-owner-pid=70` }] : []),
      reused
        ? { pid: 72, ppid: 4, command: "\"C:\\Windows\\explorer.exe\"" }
        : { pid: 72, ppid: 70, command: `"C:\\ADE\\ADE.exe" "C:\\ADE\\copilotSdkWorker.cjs" --ade-owner-pid=70` },
    ]);

    const result = await recoverSdkWorkerOrphans({
      deps: {
        platform: "win32",
        selfPid: 1,
        listProcesses,
        isAlive: (pid) => pid === 72 || running.has(pid),
        killTree,
        waitMs: noWait,
      },
    });

    expect(killTree.mock.calls).toEqual([[71]]);
    expect(listProcesses).toHaveBeenCalledTimes(3);
    expect(result).toEqual({ recoveredPids: [71], failedPids: [], skippedPids: [72] });
  });

  it("rechecks before the very first kill, so a pid freed after listing is never signalled", async () => {
    let listed = 0;
    const kill = vi.fn();
    const result = await recoverSdkWorkerOrphans({
      deps: {
        platform: "linux",
        selfPid: 1,
        listProcesses: async () => (
          listed++ === 0 ? [{ pid: 81, ppid: 1, command: `node ${WORKER} --ade-owner-pid=80` }] : []
        ),
        isAlive: (pid) => pid === 81,
        kill,
        waitMs: noWait,
      },
    });

    expect(kill).not.toHaveBeenCalled();
    expect(listed).toBe(2);
    expect(result).toEqual({ recoveredPids: [], failedPids: [], skippedPids: [81] });
  });

  it("runs once per process until a test resets it", async () => {
    const listProcesses = vi.fn(async () => []);
    const deps = { platform: "linux" as const, selfPid: 1, listProcesses, waitMs: noWait };

    await recoverSdkWorkerOrphans({ deps });
    await recoverSdkWorkerOrphans({ deps });
    expect(listProcesses).toHaveBeenCalledTimes(1);

    resetSdkWorkerOrphanSweepForTests();
    await recoverSdkWorkerOrphans({ deps });
    expect(listProcesses).toHaveBeenCalledTimes(2);
  });
});
