import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { terminateProcessTree } from "../shared/processExecution";
import {
  commandReferencesFolder,
  isDaexHostProcessCommand,
  listSystemProcesses,
  parseLsofCwdOutput,
  parseWindowsCimProcessRows,
  reapLaneFolderProcesses,
  selectLaneFolderProcesses,
  type SystemProcessInfo,
} from "./laneFolderProcessReaper";
import {
  extractWorktreeRootFromCommand,
  extractWorktreeRootFromPath,
  selectBrainOrphanCandidates,
  sweepBrainOrphanProcesses,
} from "./brainOrphanSweeper";
import { runAdeCliAutoInstall } from "../cli/adeCliAutoInstall";
import { processIsAlive } from "../shared/processOrphans";

/**
 * Real OS process-tree and orphan-sweeper contract tests (macOS, Linux, Windows).
 *
 * Every process spawned here is tracked and force-killed in `afterEach` so a
 * test failure can never leak a process onto the host machine.
 */

const spawnedPids = new Set<number>();
const tempDirs: string[] = [];

function killPidOrGroupSync(pid: number): void {
  if (!Number.isInteger(pid) || pid < 2) return;
  if (process.platform !== "win32") {
    try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
  }
  try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 8_000): Promise<boolean> {
  try {
    await vi.waitFor(() => {
      if (!predicate()) throw new Error("condition not met yet");
    }, { timeout: timeoutMs, interval: 40 });
    return true;
  } catch {
    return predicate();
  }
}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * Spawns a real 3-level process tree (leader -> child -> grandchild) that
 * writes all 3 PIDs to `pidsFile` and waits until terminated.
 */
async function spawnThreeLevelTree(options: {
  cwd: string;
  extraArgs?: string[];
  pidsFile: string;
}): Promise<{ leader: ChildProcess; pids: [number, number, number] }> {
  const script = `
    const { spawn } = require("node:child_process");
    const fs = require("node:fs");
    const pidsFile = process.argv[1];
    const childCode = \`
      const { spawn } = require("node:child_process");
      const fs = require("node:fs");
      const pidsFile = process.argv[1];
      const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore", windowsHide: true });
      fs.writeFileSync(pidsFile, JSON.stringify([process.ppid, process.pid, grand.pid]), "utf8");
      setInterval(() => {}, 60000);
    \`;
    spawn(process.execPath, ["-e", childCode, pidsFile], { stdio: "ignore", windowsHide: true });
    setInterval(() => {}, 60000);
  `;
  const leader = spawn(
    process.execPath,
    ["-e", script, options.pidsFile, ...(options.extraArgs ?? [])],
    {
      cwd: options.cwd,
      stdio: "ignore",
      detached: process.platform !== "win32",
      windowsHide: true,
    },
  );
  if (leader.pid) spawnedPids.add(leader.pid);

  const ready = await waitUntil(() => fs.existsSync(options.pidsFile));
  if (!ready) throw new Error("Three-level test process tree did not report its PIDs in time.");
  const raw = JSON.parse(fs.readFileSync(options.pidsFile, "utf8")) as [number, number, number];
  for (const pid of raw) spawnedPids.add(pid);
  return { leader, pids: raw };
}

afterEach(() => {
  for (const pid of [...spawnedPids]) {
    killPidOrGroupSync(pid);
    spawnedPids.delete(pid);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("process leak ownership, lane reaper, and orphan sweeper", () => {
  it("terminateProcessTree stops a real 3-level process tree (leader + child + grandchild)", async () => {
    const dir = makeTempDir("ade-proc-tree-");
    const pidsFile = path.join(dir, "pids.json");
    const { leader, pids } = await spawnThreeLevelTree({ cwd: dir, pidsFile });

    expect(pids.every((pid) => processIsAlive(pid))).toBe(true);

    terminateProcessTree(leader, "SIGKILL");

    const allGone = await waitUntil(() => pids.every((pid) => !processIsAlive(pid)));
    expect(allGone).toBe(true);
  });

  it("reapLaneFolderProcesses stops processes inside a deleted lane folder while leaving live lanes untouched", async () => {
    const root = makeTempDir("ade-lane-reap-");
    const deletingLane = path.join(root, ".ade", "worktrees", ".old-lane.ade-deleting-1234abcd");
    const liveLane = path.join(root, ".ade", "worktrees", "live-lane-aabbccdd");
    fs.mkdirSync(deletingLane, { recursive: true });
    fs.mkdirSync(liveLane, { recursive: true });

    const deletingChild = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 60000)", "--", `--lane-marker=${deletingLane}`],
      { cwd: deletingLane, stdio: "ignore", detached: process.platform !== "win32", windowsHide: true },
    );
    const liveChild = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 60000)", "--", `--lane-marker=${liveLane}`],
      { cwd: liveLane, stdio: "ignore", detached: process.platform !== "win32", windowsHide: true },
    );
    expect(deletingChild.pid).toBeTruthy();
    expect(liveChild.pid).toBeTruthy();
    spawnedPids.add(deletingChild.pid!);
    spawnedPids.add(liveChild.pid!);
    expect(await waitUntil(() => processIsAlive(deletingChild.pid!) && processIsAlive(liveChild.pid!))).toBe(true);

    // Dry-run against the REAL OS process table finds only the target lane process.
    const dryRun = await reapLaneFolderProcesses(deletingLane, { dryRun: true });
    expect(dryRun.matched.map((m) => m.pid)).toContain(deletingChild.pid);
    expect(dryRun.matched.map((m) => m.pid)).not.toContain(liveChild.pid);
    expect(dryRun.matched.map((m) => m.pid)).not.toContain(process.pid);
    expect(dryRun.stoppedPids).toEqual([]);
    expect(processIsAlive(deletingChild.pid!)).toBe(true);

    // Live reap stops only the deleting-lane process; the live-lane process keeps running.
    const result = await reapLaneFolderProcesses(deletingLane);
    expect(result.stoppedPids).toContain(deletingChild.pid);
    const deletingDead = await waitUntil(() => !processIsAlive(deletingChild.pid!));
    expect(deletingDead).toBe(true);
    expect(processIsAlive(liveChild.pid!)).toBe(true);
  });

  it("sweepBrainOrphanProcesses detects real dead-owner ade-agent-tmp orphans in dry-run and reaps only orphans", async () => {
    const root = makeTempDir("ade-orphan-sweep-");
    const liveLane = path.join(root, ".ade", "worktrees", "live-lane-11223344");
    fs.mkdirSync(liveLane, { recursive: true });
    // Pick a high PID that is not alive on this host.
    const deadOwnerPid = 2_147_000_000;
    expect(processIsAlive(deadOwnerPid)).toBe(false);

    // Avoid nesting inside `os.tmpdir()` when the test runner itself runs under
    // a live agent's `TMPDIR=.../ade-agent-tmp/<live-pid>-...`.
    const fakeChromeBase = process.platform === "win32" ? "C:\\Temp" : "/tmp";
    const fakeChromeProfile = path.join(fakeChromeBase, "ade-agent-tmp", `${deadOwnerPid}-antigravity-a1b2c3d4`, "ade-film-chrome-test");
    const orphanChrome = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 60000)", "--", `--user-data-dir=${fakeChromeProfile}`],
      { cwd: process.cwd(), stdio: "ignore", detached: process.platform !== "win32", windowsHide: true },
    );
    const liveLaneProc = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 60000)"],
      { cwd: liveLane, stdio: "ignore", detached: process.platform !== "win32", windowsHide: true },
    );
    spawnedPids.add(orphanChrome.pid!);
    spawnedPids.add(liveLaneProc.pid!);
    expect(await waitUntil(() => processIsAlive(orphanChrome.pid!) && processIsAlive(liveLaneProc.pid!))).toBe(true);

    // Restrict the process list to our two spawned test processes + self so live
    // tests never touch unrelated processes on a shared developer machine.
    const testPidSet = new Set([process.pid, orphanChrome.pid!, liveLaneProc.pid!]);
    const listTestProcesses = async (): Promise<SystemProcessInfo[]> => {
      const all = await listSystemProcesses();
      return all.filter((row) => testPidSet.has(row.pid));
    };

    const dry = await sweepBrainOrphanProcesses({
      dryRun: true,
      listProcesses: listTestProcesses,
      sweepScratchDirs: async () => 0,
    });
    expect(dry.candidates.map((c) => ({ pid: c.pid, reason: c.reason }))).toEqual([
      { pid: orphanChrome.pid, reason: "dead_agent_tmp" },
    ]);
    expect(processIsAlive(orphanChrome.pid!)).toBe(true);
    expect(processIsAlive(liveLaneProc.pid!)).toBe(true);

    const live = await sweepBrainOrphanProcesses({
      dryRun: false,
      listProcesses: listTestProcesses,
      sweepScratchDirs: async () => 0,
    });
    expect(live.stoppedPids).toEqual([orphanChrome.pid]);
    const orphanDead = await waitUntil(() => !processIsAlive(orphanChrome.pid!));
    expect(orphanDead).toBe(true);
    expect(processIsAlive(liveLaneProc.pid!)).toBe(true);
  });

  it("selectBrainOrphanCandidates classifies deleted lanes, stale test supervisors, idb_companion, and Windows orphans safely", () => {
    const rows: SystemProcessInfo[] = [
      // Self + parent (must never be touched)
      { pid: 500, ppid: 400, pgid: 500, cwd: "/repo", command: "node brain" },
      { pid: 400, ppid: 1, pgid: 400, cwd: "/", command: "/Applications/ADE.app/Contents/MacOS/ADE" },
      // Reparented vite inside .ade-deleting-* trash
      { pid: 1001, ppid: 1, pgid: 1001, cwd: "/repo/.ade/worktrees/.old-lane.ade-deleting-d49c3bff/apps/desktop", command: "node vite --port 5173" },
      // Reparented agent-browser inside deleted lane folder (folder no longer exists)
      { pid: 1002, ppid: 1, pgid: 1002, cwd: "/repo/.ade/worktrees/deleted-lane-99887766", command: "agent-browser daemon" },
      // Reparented vite inside LIVE lane folder (must NOT be touched!)
      { pid: 1003, ppid: 1, pgid: 1003, cwd: "/repo/.ade/worktrees/live-lane-11223344/apps/desktop", command: "node vite --port 5175" },
      // Stale brain-supervisor.sh in ade-test-home-* with no live test runner
      { pid: 1004, ppid: 1, pgid: 1004, cwd: "/tmp", command: "/bin/sh /tmp/ade-test-home-aY9PKF/runtime/brain-supervisor.sh" },
      // Orphaned macOS idb_companion for shut-down simulator
      { pid: 1005, ppid: 1, pgid: 1005, cwd: "/tmp/exists", command: "idb_companion --udid 11111111-2222-3333-4444-555555555555" },
      // Active macOS idb_companion for booted simulator (must NOT be touched)
      { pid: 1006, ppid: 1, pgid: 1006, cwd: "/tmp/exists", command: "idb_companion --udid AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE" },
      // Live ADE owner ade-agent-tmp (must NOT be touched)
      { pid: 1007, ppid: 1, pgid: 1007, cwd: "/tmp", command: "Chrome --user-data-dir=/tmp/ade-agent-tmp/400-antigravity-a1b2c3d4/chrome" },
      // Dead ADE owner ade-agent-tmp (MUST be touched)
      { pid: 1008, ppid: 1009, pgid: 1009, cwd: "/tmp", command: "Chrome --user-data-dir=/tmp/ade-agent-tmp/99999-antigravity-a1b2c3d4/chrome" },
      // Interactive shell command inspecting a dead ade-agent-tmp path (must NOT be touched)
      { pid: 1010, ppid: 400, pgid: 1010, cwd: "/repo", command: "ls -la /tmp/ade-agent-tmp/99999-antigravity-a1b2c3d4" },
    ];

    const existingPaths = new Set([
      "/repo/.ade/worktrees",
      "/repo/.ade/worktrees/live-lane-11223344",
      "/tmp",
      "/tmp/ade-test-home-aY9PKF",
      "/tmp/exists",
    ]);
    const candidates = selectBrainOrphanCandidates(rows, {
      platform: "darwin",
      selfPid: 500,
      isAlive: (pid) => pid === 400 || pid === 500,
      pathExists: (p) => existingPaths.has(p),
      bootedSimulatorUdids: new Set(["AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"]),
    });

    expect(candidates.map((c) => [c.pid, c.reason])).toEqual([
      [1001, "deleted_lane_worktree"],
      [1002, "deleted_lane_worktree"],
      [1004, "stale_test_home"],
      [1005, "orphaned_idb_companion"],
      [1008, "dead_agent_tmp"],
    ]);

    // Parsers for macOS lsof and Windows CIM rows work cleanly.
    const lsofMap = parseLsofCwdOutput("p1001\nfcwd\nn/repo/.ade/worktrees/.old.ade-deleting-12345678\np1002\nfcwd\nn/tmp\n");
    expect(lsofMap.get(1001)).toBe("/repo/.ade/worktrees/.old.ade-deleting-12345678");
    expect(lsofMap.get(1002)).toBe("/tmp");

    const winRows = parseWindowsCimProcessRows(
      '4242\t9999\tC:\\Program Files\\nodejs\\node.exe\t"C:\\Program Files\\nodejs\\node.exe" C:\\repo\\.ade\\worktrees\\.old.ade-deleting-12345678\\server.js\r\n',
    );
    expect(selectLaneFolderProcesses(winRows, "C:\\repo\\.ade\\worktrees\\.old.ade-deleting-12345678", { platform: "win32", selfPid: 100 }).map((m) => m.pid)).toEqual([4242]);
    // Quoted executable + unquoted worktree path on Windows must parse cleanly without leading space/quote corruption.
    expect(extractWorktreeRootFromCommand(
      '"C:\\Program Files\\nodejs\\node.exe" C:\\repo\\.ade\\worktrees\\live-lane-11223344\\server.js',
      "win32",
    )).toEqual({
      root: "C:/repo/.ade/worktrees/live-lane-11223344",
      entryName: "live-lane-11223344",
      isDeletingTrash: false,
    });
    expect(extractWorktreeRootFromCommand("C:\\repo\\.ade\\worktrees\\.old.ade-deleting-12345678\\apps", "win32")).toEqual({
      root: "C:/repo/.ade/worktrees/.old.ade-deleting-12345678",
      entryName: ".old.ade-deleting-12345678",
      isDeletingTrash: true,
    });
    // Full cwd paths containing spaces must keep their full prefix so live lanes are never marked deleted.
    expect(extractWorktreeRootFromPath("/Users/a/My Project/.ade/worktrees/live-lane-11223344/apps", "darwin")).toEqual({
      root: "/Users/a/My Project/.ade/worktrees/live-lane-11223344",
      entryName: "live-lane-11223344",
      isDeletingTrash: false,
    });
    // Linux deleted subdirectory (`dist (deleted)`) inside a LIVE worktree must NOT trigger deletion reaping.
    const linuxLiveSubdir = selectBrainOrphanCandidates(
      [{ pid: 2001, ppid: 1, pgid: 2001, cwd: "/repo/.ade/worktrees/live-lane-11223344/dist (deleted)", command: "node vite" }],
      {
        platform: "linux",
        selfPid: 500,
        isAlive: () => false,
        pathExists: (p) => p === "/repo/.ade/worktrees/live-lane-11223344",
      },
    );
    expect(linuxLiveSubdir).toEqual([]);
    // Quoted path containing a space inside the folder name must NOT match a shorter prefix folder.
    expect(commandReferencesFolder('node "C:\\work\\lane notes\\server.js"', "C:\\work\\lane", "win32")).toBe(false);
    expect(commandReferencesFolder('node "C:\\work\\lane\\server.js"', "C:\\work\\lane", "win32")).toBe(true);
    // Unquoted worktree name with a space fails closed on flattened ps output, while exact argv parses it cleanly.
    expect(extractWorktreeRootFromCommand("node /repo/.ade/worktrees/lane notes/app.js", "darwin")).toBeNull();
    expect(extractWorktreeRootFromCommand("node /repo/.ade/worktrees/lane notes/app.js", "linux", ["node", "/repo/.ade/worktrees/lane notes/app.js"])).toEqual({
      root: "/repo/.ade/worktrees/lane notes",
      entryName: "lane notes",
      isDeletingTrash: false,
    });
    // Live Chrome whose own `--user-data-dir` is healthy must NOT be reaped just because a URL/arg mentions a dead `ade-agent-tmp`.
    const liveChromeWithDeadUrl = selectBrainOrphanCandidates(
      [{
        pid: 2002,
        ppid: 100,
        pgid: 2002,
        cwd: "/Users/me",
        command: "Google Chrome --user-data-dir=/Users/me/ChromeProfile https://example.com/?p=/tmp/ade-agent-tmp/99999-antigravity-abcd",
      }],
      {
        platform: "darwin",
        selfPid: 500,
        isAlive: (pid) => pid === 100,
        pathExists: () => true,
      },
    );
    expect(liveChromeWithDeadUrl).toEqual([]);
    // DAEX host protection covers Windows desktop binaries and bundled brain serve processes.
    expect(isDaexHostProcessCommand('"C:\\Program Files\\DAEX\\DAEX.exe" --type=renderer')).toBe(true);
    expect(isDaexHostProcessCommand('"C:\\Program Files\\nodejs\\node.exe" "C:\\app\\ade-cli\\dist\\cli.cjs" "serve"')).toBe(true);
  });

  it("runAdeCliAutoInstall refuses to clobber global ~/.local/bin/daex from a scratch smoke-test .app or custom ADE_HOME", async () => {
    let installCalled = false;
    const fakeLogger = { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} } as never;
    const outcomeScratch = await runAdeCliAutoInstall({
      adeCli: {
        getStatus: async () => ({
          command: "ade",
          terminalInstalled: false,
          terminalCommandPath: null,
          installAvailable: true,
          installTargetPath: "/Users/test/.local/bin/ade",
          bundledBinDir: "/Volumes/Dev/scratch/beta9-smoke/app/ADE.app/Contents/Resources/ade-cli/bin",
        } as never),
        installForUser: async () => {
          installCalled = true;
          return { ok: true, message: "installed", status: {} as never };
        },
      },
      logger: fakeLogger,
      readState: () => ({} as never),
      writeState: () => {},
      appVersion: "1.2.147",
      platform: "darwin",
      env: {},
    });
    expect(outcomeScratch).toBe("disabled");
    expect(installCalled).toBe(false);

    // Scratch `.app` on a machine that already has a settled `adeCliAutoInstall`
    // marker must still skip `ensureDaexAlias` without mutating state or shims.
    let stateWritten = false;
    const outcomeScratchSettled = await runAdeCliAutoInstall({
      adeCli: {
        getStatus: async () => ({
          command: "ade",
          aliasCommand: "daex",
          terminalInstalled: true,
          terminalCommandPath: "/Users/test/.local/bin/ade",
          installAvailable: true,
          installTargetPath: "/Users/test/.local/bin/ade",
          aliasInstallTargetPath: "/Users/test/.local/bin/daex",
          bundledBinDir: "/Volumes/Dev/scratch/beta9-smoke/app/ADE.app/Contents/Resources/ade-cli/bin",
        } as never),
        installForUser: async () => {
          installCalled = true;
          return { ok: true, message: "installed", status: {} as never };
        },
      },
      logger: fakeLogger,
      readState: () => ({ adeCliAutoInstall: { completedAt: "2026-12-01T00:00:00.000Z", outcome: "installed", command: "ade" } } as never),
      writeState: () => {
        stateWritten = true;
      },
      appVersion: "1.2.147",
      platform: "darwin",
      env: {},
    });
    expect(outcomeScratchSettled).toBe("disabled");
    expect(installCalled).toBe(false);
    expect(stateWritten).toBe(false);

    const outcomeCustomHome = await runAdeCliAutoInstall({
      adeCli: {
        getStatus: async () => ({
          command: "ade",
          terminalInstalled: false,
          terminalCommandPath: null,
          installAvailable: true,
          installTargetPath: "/Users/test/.local/bin/ade",
          bundledBinDir: "/Applications/ADE.app/Contents/Resources/ade-cli/bin",
        } as never),
        installForUser: async () => {
          installCalled = true;
          return { ok: true, message: "installed", status: {} as never };
        },
      },
      logger: fakeLogger,
      readState: () => ({} as never),
      writeState: () => {},
      appVersion: "1.2.147",
      env: { ADE_HOME: "/tmp/ade-smoke-home" },
    });
    expect(outcomeCustomHome).toBe("disabled");
    expect(installCalled).toBe(false);

    // Default Alpha home (`~/.daex-alpha`) with `ADE_PACKAGE_CHANNEL=alpha` is NOT treated as isolated.
    const alphaHome = path.join(os.homedir(), ".daex-alpha");
    const outcomeAlphaDefault = await runAdeCliAutoInstall({
      adeCli: {
        getStatus: async () => ({
          command: "ade-alpha",
          terminalInstalled: true,
          terminalCommandPath: "/Users/test/.local/bin/ade-alpha",
          installAvailable: true,
          installTargetPath: "/Users/test/.local/bin/ade-alpha",
          bundledBinDir: "/Applications/ADE Alpha.app/Contents/Resources/ade-cli/bin",
        } as never),
        installForUser: async () => ({ ok: true, message: "installed", status: {} as never }),
      },
      logger: fakeLogger,
      readState: () => ({} as never),
      writeState: () => {},
      appVersion: "1.2.147",
      platform: "darwin",
      env: { ADE_HOME: alphaHome, ADE_PACKAGE_CHANNEL: "alpha" },
    });
    expect(outcomeAlphaDefault).toBe("already-available");
  });
});
