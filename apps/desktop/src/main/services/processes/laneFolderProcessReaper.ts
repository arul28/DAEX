import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Logger } from "../logging/logger";
import { execFileOffThread, offThreadSpawnEnabled } from "../shared/offThreadSpawn";
import { isPathInside } from "../shared/pathCompare";
import { killWindowsProcessTreeAsync, windowsPowerShellCommand } from "../shared/processExecution";
import { processIsAlive, terminateOrphanProcess } from "../shared/processOrphans";
import { signalProcessGroup } from "../shared/childProcessTree";

/**
 * Cross-platform process-tree reaper for a lane folder that is being deleted,
 * archived/reclaimed, or swept from `.ade-deleting-*` trash.
 *
 * Agents and terminals routinely spawn background servers (`vite`, `tsup`,
 * `agent-browser`, Playwright/Chrome, test loops) whose working directory or
 * arguments live inside a lane worktree. When the lane is deleted or archived,
 * any process that escaped cooperative service teardown would otherwise survive
 * reparented to PID 1 (macOS/Linux) or hold file handles open (Windows).
 */

export type SystemProcessInfo = {
  pid: number;
  ppid: number;
  pgid: number;
  uid?: number;
  cwd: string | null;
  command: string;
  executablePath?: string | null;
};

export type LaneFolderProcessMatch = {
  pid: number;
  ppid: number;
  pgid: number;
  cwd: string | null;
  command: string;
  matchedBy: "cwd" | "command";
};

export type LaneFolderReapResult = {
  folderPath: string;
  dryRun: boolean;
  matched: LaneFolderProcessMatch[];
  stoppedPids: number[];
  failedPids: number[];
  skippedPids: number[];
};

export type LaneFolderReaperDeps = {
  platform?: NodeJS.Platform;
  selfPid?: number;
  currentUid?: number | null;
  graceMs?: number;
  dryRun?: boolean;
  logger?: Pick<Logger, "info" | "warn">;
  listProcesses?: () => Promise<SystemProcessInfo[]>;
  isAlive?: (pid: number) => boolean;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  killTree?: (pid: number) => boolean | Promise<boolean>;
  waitMs?: (ms: number) => Promise<void>;
};

const DEFAULT_REAP_GRACE_MS = 600;
const PROCESS_LIST_TIMEOUT_MS = 10_000;

function resolveForPlatform(targetPath: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? path.win32.resolve(targetPath) : path.resolve(targetPath);
}

function isUnsafeFolderTarget(folderPath: string, platform: NodeJS.Platform = process.platform): boolean {
  const trimmed = folderPath.trim();
  if (!trimmed) return true;
  const resolved = resolveForPlatform(trimmed, platform);
  const parent = platform === "win32" ? path.win32.dirname(resolved) : path.dirname(resolved);
  if (parent === resolved) return true; // filesystem root
  if (platform === process.platform) {
    const home = path.resolve(os.homedir());
    const tmp = path.resolve(os.tmpdir());
    if (resolved === home || resolved === tmp) return true;
  }
  return false;
}

/**
 * True when `command` looks like a live DAEX/ADE desktop app or brain daemon
 * that must never be terminated by a lane-folder sweep.
 */
export function isDaexHostProcessCommand(command: string): boolean {
  const normalized = command.replace(/\\/g, "/");
  if (/\/(?:ADE|DAEX)(?: Beta| Alpha)?\.app\/Contents\/MacOS\/(?:ADE|DAEX)(?: Beta| Alpha)?\b/.test(normalized)) {
    return true;
  }
  if (/(?:^|[\s"/])(?:ade|daex)(?:\.exe)?["']?\s+serve\b/i.test(normalized)) {
    return true;
  }
  return false;
}

/**
 * Checks whether a process command line or executable path references
 * `folderPath` with a clean path boundary so `/wt/foo` never matches `/wt/foo-bar`.
 */
export function commandReferencesFolder(
  command: string,
  folderPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!command || !folderPath) return false;
  const normFolder = resolveForPlatform(folderPath, platform).replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normFolder) return false;
  const normCommand = command.replace(/\\/g, "/");
  const hay = platform === "win32" ? normCommand.toLowerCase() : normCommand;
  const needle = platform === "win32" ? normFolder.toLowerCase() : normFolder;

  let index = hay.indexOf(needle);
  while (index >= 0) {
    const before = index === 0 ? "" : hay[index - 1]!;
    const after = hay[index + needle.length] ?? "";
    const boundaryBefore = before === "" || /[\s"'=:;,([]/.test(before);
    const boundaryAfter = after === "" || after === "/" || /[\s"'=:;,)\]]/.test(after);
    if (boundaryBefore && boundaryAfter) return true;
    index = hay.indexOf(needle, index + 1);
  }
  return false;
}

/**
 * Parses `lsof -F pfn -d cwd` output into a `pid -> cwd` map.
 * Using `-d cwd` reads only each process's current directory descriptor without
 * walking any directory tree on disk.
 */
export function parseLsofCwdOutput(stdout: string): Map<number, string> {
  const cwds = new Map<number, string>();
  let currentPid: number | null = null;
  let inCwd = false;
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const tag = rawLine[0];
    const value = rawLine.slice(1);
    if (tag === "p") {
      const pid = Number.parseInt(value, 10);
      currentPid = Number.isInteger(pid) && pid > 0 ? pid : null;
      inCwd = false;
    } else if (tag === "f") {
      inCwd = value === "cwd";
    } else if (tag === "n" && inCwd && currentPid !== null && value) {
      cwds.set(currentPid, value);
    }
  }
  return cwds;
}

/**
 * Parses `ps -axww -o uid=,pid=,ppid=,pgid=,command=` (macOS) or
 * `ps -eww -o uid=,pid=,ppid=,pgid=,args=` (Linux) rows.
 */
export function parsePosixPsRows(stdout: string): Array<{ uid: number; pid: number; ppid: number; pgid: number; command: string }> {
  const rows: Array<{ uid: number; pid: number; ppid: number; pgid: number; command: string }> = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    const uid = Number.parseInt(match[1]!, 10);
    const pid = Number.parseInt(match[2]!, 10);
    const ppid = Number.parseInt(match[3]!, 10);
    const pgid = Number.parseInt(match[4]!, 10);
    const command = match[5] ?? "";
    if (!Number.isFinite(uid) || !Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(pgid)) continue;
    rows.push({ uid, pid, ppid, pgid, command });
  }
  return rows;
}

/** Parses `<pid>\t<ppid>\t<executablePath>\t<commandLine>` rows from Windows CIM. */
export function parseWindowsCimProcessRows(stdout: string): SystemProcessInfo[] {
  const rows: SystemProcessInfo[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 4) continue;
    const pid = Number.parseInt(parts[0]!.trim(), 10);
    const ppid = Number.parseInt(parts[1]!.trim(), 10);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0) continue;
    const executablePath = parts[2]!.trim() || null;
    const command = parts.slice(3).join("\t");
    rows.push({ pid, ppid, pgid: 0, cwd: null, command, executablePath });
  }
  return rows;
}

function execFileStdout(
  command: string,
  args: string[],
  options: { timeoutMs?: number; allowNonZeroStdout?: boolean } = {},
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? PROCESS_LIST_TIMEOUT_MS;
  const allowNonZeroStdout = options.allowNonZeroStdout === true;
  if (offThreadSpawnEnabled()) {
    return execFileOffThread(command, args, { timeoutMs, maxBuffer: 50 * 1024 * 1024 })
      .then((result) => {
        if (result.timedOut || result.exitCode === null) return "";
        if (!result.error && result.exitCode === 0) return result.stdout;
        return allowNonZeroStdout && result.stdout ? result.stdout : "";
      });
  }
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { encoding: "utf8", windowsHide: true, timeout: timeoutMs, maxBuffer: 50 * 1024 * 1024 },
      (error, stdout) => {
        if (!error) return resolve(String(stdout ?? ""));
        const err = error as NodeJS.ErrnoException & { killed?: boolean; signal?: NodeJS.Signals | null };
        if (err.killed || err.signal) return resolve("");
        resolve(allowNonZeroStdout && stdout ? String(stdout) : "");
      },
    );
  });
}

async function listLinuxProcProcesses(currentUid: number | null): Promise<SystemProcessInfo[]> {
  let entries: string[];
  try {
    entries = await fs.promises.readdir("/proc");
  } catch {
    return [];
  }
  const out: SystemProcessInfo[] = [];
  await Promise.all(entries.map(async (entry) => {
    if (!/^\d+$/.test(entry)) return;
    const pid = Number.parseInt(entry, 10);
    if (!Number.isInteger(pid) || pid <= 1) return;
    const procDir = `/proc/${pid}`;
    try {
      if (currentUid !== null) {
        const stat = await fs.promises.stat(procDir);
        if (stat.uid !== currentUid) return;
      }
      const [statText, cmdBuf, cwd] = await Promise.all([
        fs.promises.readFile(`${procDir}/stat`, "utf8").catch(() => ""),
        fs.promises.readFile(`${procDir}/cmdline`).catch(() => null),
        fs.promises.readlink(`${procDir}/cwd`).catch(() => null),
      ]);
      if (!statText) return;
      // `/proc/<pid>/stat` wraps comm in parentheses (which can contain spaces
      // or parens), so parse after the LAST `)`.
      const rparen = statText.lastIndexOf(")");
      if (rparen < 0) return;
      const fields = statText.slice(rparen + 2).trim().split(/\s+/);
      // fields[0]=state, fields[1]=ppid, fields[2]=pgrp
      const ppid = Number.parseInt(fields[1] ?? "", 10);
      const pgid = Number.parseInt(fields[2] ?? "", 10);
      if (!Number.isInteger(ppid) || !Number.isInteger(pgid)) return;
      const command = cmdBuf
        ? cmdBuf.toString("utf8").replace(/\0+/g, " ").trim()
        : "";
      out.push({
        pid,
        ppid,
        pgid,
        ...(currentUid !== null ? { uid: currentUid } : {}),
        cwd,
        command,
      });
    } catch {
      // Process exited while scanning.
    }
  }));
  return out;
}

/**
 * Lists live user processes with `cwd` (macOS/Linux) and `command` (all OSes).
 * Shared by both the lane-folder reaper and the brain orphan sweeper.
 */
export async function listSystemProcesses(
  platform: NodeJS.Platform = process.platform,
  currentUid: number | null = typeof process.getuid === "function" ? process.getuid() : null,
): Promise<SystemProcessInfo[]> {
  if (platform === "win32") {
    const script = "$me = $env:USERNAME; Get-CimInstance Win32_Process -ErrorAction SilentlyContinue"
      + " | Where-Object { $o = Invoke-CimMethod -InputObject $_ -MethodName GetOwner -ErrorAction SilentlyContinue; $o -and $o.User -ieq $me }"
      + " | ForEach-Object { \"$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.ExecutablePath)`t$($_.CommandLine)\" }";
    const stdout = await execFileStdout(
      windowsPowerShellCommand(platform),
      ["-NoProfile", "-NonInteractive", "-Command", script],
    );
    return parseWindowsCimProcessRows(stdout);
  }
  if (platform === "linux") {
    const procRows = await listLinuxProcProcesses(currentUid);
    if (procRows.length > 0) return procRows;
    const psOut = await execFileStdout("ps", ["-eww", "-o", "uid=,pid=,ppid=,pgid=,args="]);
    return parsePosixPsRows(psOut)
      .filter((row) => currentUid === null || row.uid === currentUid)
      .map((row) => ({ ...row, cwd: null }));
  }
  // macOS: run `ps` and `lsof -F pfn -d cwd` in parallel. `lsof` commonly
  // exits 1 on permission warnings while still printing valid cwd records.
  const [psOut, lsofOut] = await Promise.all([
    execFileStdout("ps", ["-axww", "-o", "uid=,pid=,ppid=,pgid=,command="]),
    execFileStdout("lsof", ["-F", "pfn", "-d", "cwd"], { allowNonZeroStdout: true }),
  ]);
  const cwds = parseLsofCwdOutput(lsofOut);
  return parsePosixPsRows(psOut)
    .filter((row) => currentUid === null || row.uid === currentUid)
    .map((row) => ({
      ...row,
      cwd: cwds.get(row.pid) ?? null,
    }));
}

/** Computes the set of PIDs that must never be signaled: self and every ancestor up to PID 1. */
export function buildProtectedPidSet(
  rows: readonly Pick<SystemProcessInfo, "pid" | "ppid">[],
  selfPid: number,
): Set<number> {
  const ppidByPid = new Map<number, number>();
  for (const row of rows) ppidByPid.set(row.pid, row.ppid);
  const protectedPids = new Set<number>([0, 1, selfPid]);
  let cursor = selfPid;
  for (let hop = 0; hop < 64; hop += 1) {
    const parent = ppidByPid.get(cursor);
    if (parent == null || parent <= 1 || protectedPids.has(parent)) break;
    protectedPids.add(parent);
    cursor = parent;
  }
  return protectedPids;
}

/**
 * Pure selector: picks processes whose `cwd`, `executablePath`, or `command`
 * lives inside `folderPath`, excluding self, ancestors, and DAEX host processes.
 */
export function selectLaneFolderProcesses(
  rows: readonly SystemProcessInfo[],
  folderPath: string,
  options: {
    platform?: NodeJS.Platform;
    selfPid?: number;
    currentUid?: number | null;
    extraExcludePids?: ReadonlySet<number>;
  } = {},
): LaneFolderProcessMatch[] {
  const platform = options.platform ?? process.platform;
  if (isUnsafeFolderTarget(folderPath, platform)) return [];
  const selfPid = options.selfPid ?? process.pid;
  const currentUid = options.currentUid ?? null;
  const protectedPids = buildProtectedPidSet(rows, selfPid);
  if (options.extraExcludePids) {
    for (const pid of options.extraExcludePids) protectedPids.add(pid);
  }

  const targetFolders = [resolveForPlatform(folderPath, platform)];
  if (platform === process.platform) {
    try {
      const stat = fs.lstatSync(folderPath);
      if (stat.isSymbolicLink()) return [];
      const real = fs.realpathSync(folderPath);
      if (!isUnsafeFolderTarget(real, platform) && !targetFolders.includes(real)) {
        targetFolders.push(real);
      }
    } catch {
      // Folder may already be renamed/deleted; lexical path still matches.
    }
  }

  const matches: LaneFolderProcessMatch[] = [];
  for (const row of rows) {
    if (row.pid <= 1 || protectedPids.has(row.pid)) continue;
    if (currentUid !== null && row.uid !== undefined && row.uid !== currentUid) continue;
    if (isDaexHostProcessCommand(row.command)) continue;

    // On Linux, a deleted cwd appears in `/proc/<pid>/cwd` with a trailing ` (deleted)`.
    const cleanCwd = row.cwd ? row.cwd.replace(/\s+\(deleted\)$/, "") : null;
    if (cleanCwd && targetFolders.some((dir) => isPathInside(cleanCwd, dir))) {
      matches.push({
        pid: row.pid,
        ppid: row.ppid,
        pgid: row.pgid,
        cwd: row.cwd,
        command: row.command,
        matchedBy: "cwd",
      });
      continue;
    }
    const refText = row.executablePath ? `${row.executablePath} ${row.command}` : row.command;
    if (targetFolders.some((dir) => commandReferencesFolder(refText, dir, platform))) {
      matches.push({
        pid: row.pid,
        ppid: row.ppid,
        pgid: row.pgid,
        cwd: row.cwd,
        command: row.command,
        matchedBy: "command",
      });
    }
  }
  return matches;
}

function killQuietly(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Already exited or not permitted.
  }
}

/**
 * Finds and terminates every process running inside `folderPath` (on macOS,
 * Linux, and Windows). Safe against self/ancestors/DAEX host processes and
 * against PID reuse. Supports `dryRun: true` for inspection and tests.
 */
export async function reapLaneFolderProcesses(
  folderPath: string,
  deps: LaneFolderReaperDeps = {},
): Promise<LaneFolderReapResult> {
  const platform = deps.platform ?? process.platform;
  const selfPid = deps.selfPid ?? process.pid;
  const currentUid = deps.currentUid !== undefined
    ? deps.currentUid
    : (typeof process.getuid === "function" ? process.getuid() : null);
  const dryRun = deps.dryRun === true;
  const graceMs = deps.graceMs ?? DEFAULT_REAP_GRACE_MS;

  if (isUnsafeFolderTarget(folderPath, platform)) {
    return { folderPath, dryRun, matched: [], stoppedPids: [], failedPids: [], skippedPids: [] };
  }

  const listProcesses = deps.listProcesses ?? (() => listSystemProcesses(platform, currentUid));
  let rows: SystemProcessInfo[];
  try {
    rows = await listProcesses();
  } catch (error) {
    deps.logger?.warn("lane.folder_process_scan_failed", {
      folderPath,
      error: error instanceof Error ? error.message : String(error),
    });
    return { folderPath, dryRun, matched: [], stoppedPids: [], failedPids: [], skippedPids: [] };
  }

  const protectedPids = buildProtectedPidSet(rows, selfPid);
  const matched = selectLaneFolderProcesses(rows, folderPath, { platform, selfPid, currentUid });
  if (dryRun || matched.length === 0) {
    return { folderPath, dryRun, matched, stoppedPids: [], failedPids: [], skippedPids: [] };
  }

  // Track which process groups contain any protected/host process so we never
  // send a group signal `-pgid` to a shared group.
  const unsafeGroups = new Set<number>();
  for (const row of rows) {
    if (row.pgid > 1 && (protectedPids.has(row.pid) || isDaexHostProcessCommand(row.command))) {
      unsafeGroups.add(row.pgid);
    }
  }

  const isAlive = deps.isAlive ?? processIsAlive;
  const waitMs = deps.waitMs ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const kill = deps.kill ?? killQuietly;
  const killTree = deps.killTree ?? ((pid: number) => killWindowsProcessTreeAsync(pid));

  const stoppedPids: number[] = [];
  const failedPids: number[] = [];
  const skippedPids: number[] = [];
  const signaledGroups = new Set<number>();

  // Terminate group leaders first so group kills take their children together.
  const ordered = [...matched].sort((a, b) => {
    const aLeader = a.pgid > 1 && a.pgid === a.pid ? 0 : 1;
    const bLeader = b.pgid > 1 && b.pgid === b.pid ? 0 : 1;
    return aLeader - bLeader;
  });

  for (const target of ordered) {
    if (!isAlive(target.pid)) {
      stoppedPids.push(target.pid);
      continue;
    }
    const useGroup = platform !== "win32"
      && target.pgid > 1
      && target.pgid === target.pid
      && !unsafeGroups.has(target.pgid);
    if (platform !== "win32" && target.pgid > 1 && signaledGroups.has(target.pgid) && !isAlive(target.pid)) {
      stoppedPids.push(target.pid);
      continue;
    }
    const confirmStillMatches = async (): Promise<boolean> => {
      try {
        const freshRows = await listProcesses();
        const freshMatches = selectLaneFolderProcesses(freshRows, folderPath, { platform, selfPid, currentUid });
        return freshMatches.some((row) => row.pid === target.pid && row.command === target.command);
      } catch {
        return false;
      }
    };
    const outcome = await terminateOrphanProcess(target.pid, {
      platform,
      graceMs,
      isAlive,
      waitMs,
      confirm: confirmStillMatches,
      kill: (pid, signal) => {
        if (useGroup) {
          try {
            signalProcessGroup(target.pgid, signal, (p, s) => kill(p, s as NodeJS.Signals));
            signaledGroups.add(target.pgid);
            return;
          } catch {
            // Fall back to direct pid signal.
          }
        }
        kill(pid, signal);
      },
      killTree,
    });
    if (outcome === "exited") {
      stoppedPids.push(target.pid);
    } else if (outcome === "skipped") {
      skippedPids.push(target.pid);
    } else {
      failedPids.push(target.pid);
    }
  }

  if (stoppedPids.length > 0 || failedPids.length > 0) {
    deps.logger?.info("lane.folder_processes_reaped", {
      folderPath,
      matchedCount: matched.length,
      stoppedPids,
      failedPids,
      skippedPids,
    });
  }

  return { folderPath, dryRun, matched, stoppedPids, failedPids, skippedPids };
}
