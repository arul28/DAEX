import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Logger } from "../logging/logger";
import { execFileAuto } from "../shared/offThreadSpawn";
import { isPathInside, pathComparisonKey, pathsEqual, stripExtendedLengthPrefix } from "../shared/pathCompare";
import { killWindowsProcessTreeAsync, signalProcessGroup, windowsPowerShellCommand } from "../shared/processExecution";
import { processIsAlive, terminateOrphanProcess } from "../shared/processOrphans";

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
  argv?: string[];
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
const WINDOWS_PROCESS_LIST_TIMEOUT_MS = 30_000;
const LINUX_PROC_SCAN_CONCURRENCY = 32;

function resolveForPlatform(targetPath: string, platform: NodeJS.Platform): string {
  const cleaned = stripExtendedLengthPrefix(targetPath, platform);
  return platform === "win32" ? path.win32.resolve(cleaned) : path.resolve(cleaned);
}

function isUnsafeFolderTarget(folderPath: string, platform: NodeJS.Platform = process.platform): boolean {
  const trimmed = folderPath.trim();
  if (!trimmed) return true;
  const resolved = resolveForPlatform(trimmed, platform);
  const parent = platform === "win32" ? path.win32.dirname(resolved) : path.dirname(resolved);
  if (pathsEqual(parent, resolved, platform)) return true; // filesystem root
  if (platform !== "win32" && (pathsEqual(resolved, "/tmp", platform) || pathsEqual(resolved, "/private/tmp", platform))) {
    return true;
  }
  if (platform === process.platform) {
    const protectedDirs = new Set<string>([os.homedir(), os.tmpdir()]);
    for (const base of [...protectedDirs]) {
      try {
        protectedDirs.add(fs.realpathSync(base));
      } catch {
        // ignore unresolvable home/tmp realpath
      }
    }
    for (const dir of protectedDirs) {
      if (pathsEqual(resolved, dir, platform)) return true;
    }
  }
  return false;
}

/**
 * True when `command` looks like a live DAEX/ADE desktop app or brain daemon
 * that must never be terminated by a lane-folder sweep.
 */
export function isDaexHostProcessCommand(command: string): boolean {
  const normalized = command.replace(/\\/g, "/");
  // macOS desktop `.app` bundle
  if (/\/(?:ADE|DAEX)(?: Beta| Alpha)?\.app\/Contents\/MacOS\/(?:ADE|DAEX)(?: Beta| Alpha)?\b/.test(normalized)) {
    return true;
  }
  // Windows desktop executable
  if (/(?:^|[\s"'/])(?:ADE|DAEX)(?: Beta| Alpha)?\.exe(?:["'\s]|$)/i.test(normalized)) {
    return true;
  }
  // Linux AppImage mount or binary
  if (/\.mount_(?:ADE|DAEX)[A-Za-z0-9._-]*\//i.test(normalized)) {
    return true;
  }
  if (/(?:^|[\s"'/])(?:ADE|DAEX)(?:-[A-Za-z0-9._-]+)?\.AppImage(?:["'\s]|$)/i.test(normalized)) {
    return true;
  }
  // DAEX/ADE brain `serve` daemon (SEA binary, wrapper shim, or built/dev CLI entry)
  if (/(?:^|[\s"'/])(?:ade|daex)(?:\.exe|\.cmd)?["']?\s+["']?serve["']?(?:\s|$)/i.test(normalized)) {
    return true;
  }
  if (/(?:^|[\s"'/])ade-cli\/(?:dist\/cli\.(?:cjs|mjs|js)|src\/cli\.ts|bin\/(?:ade|daex)(?:\.cmd)?)["']?\s+["']?serve["']?(?:\s|$)/i.test(normalized)) {
    return true;
  }
  return false;
}

/**
 * Computes balanced `"..."` and `'...'` span ranges `[start, end]` in `text` so
 * `commandReferencesFolder` knows whether a match lies inside a quoted path
 * token (where whitespace is part of the filename, not an argument boundary).
 */
function findBalancedQuoteSpans(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\"" || ch === "'") {
      const close = text.indexOf(ch, i + 1);
      if (close > i) {
        spans.push({ start: i, end: close });
        i = close + 1;
        continue;
      }
    }
    i += 1;
  }
  return spans;
}

function stripSimpleFlagPrefix(token: string): string {
  const eq = token.indexOf("=");
  if (eq > 0 && /^[A-Za-z0-9_.-]+$/.test(token.slice(0, eq))) {
    return token.slice(eq + 1);
  }
  return token;
}

function looksLikeSinglePathToken(token: string, platform: NodeJS.Platform): boolean {
  if (!token || /[;&|]/.test(token)) return false;
  const cleaned = stripExtendedLengthPrefix(token, platform);
  if (platform === "win32") {
    return /^[A-Za-z]:[/\\]/.test(cleaned) || /^\\\\[^\\]+\\[^\\]+/.test(cleaned);
  }
  return cleaned.startsWith("/");
}

/**
 * Checks whether a process command line or executable path references
 * `folderPath` with a clean path boundary so `/wt/foo` never matches `/wt/foo-bar`
 * and `"C:\work\lane notes\server.js"` never matches `C:\work\lane`.
 */
export function commandReferencesFolder(
  command: string,
  folderPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!command || !folderPath) return false;
  const normFolder = resolveForPlatform(folderPath, platform).replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normFolder) return false;
  const normCommand = command.replace(/\\\\\?\\/g, "").replace(/\\/g, "/");
  const hay = pathComparisonKey(normCommand, platform);
  const needle = pathComparisonKey(normFolder, platform);
  const quoteSpans = findBalancedQuoteSpans(hay);

  let index = hay.indexOf(needle);
  while (index >= 0) {
    const end = index + needle.length;
    const before = index === 0 ? "" : hay[index - 1]!;
    const after = hay[end] ?? "";
    const enclosingQuote = quoteSpans.find((span) => span.start < index && end <= span.end);
    if (enclosingQuote) {
      const boundaryBefore = index === enclosingQuote.start + 1 || /[=:;,([]/.test(before);
      const boundaryAfter = end === enclosingQuote.end || after === "/";
      if (boundaryBefore && boundaryAfter) return true;
    } else {
      const boundaryBefore = before === "" || /[\s"'=:;,([]/.test(before);
      const boundaryAfter = after === "" || after === "/" || /[\s"'=:;,)\]]/.test(after);
      if (boundaryBefore && boundaryAfter) return true;
    }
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

async function runProcessQuery(
  command: string,
  args: readonly string[],
  options: { timeoutMs?: number; allowNonZeroStdout?: boolean } = {},
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? PROCESS_LIST_TIMEOUT_MS;
  const result = await execFileAuto(command, args, {
    timeoutMs,
    maxBuffer: 50 * 1024 * 1024,
  });
  if (result.timedOut) {
    throw result.error ?? new Error(`${command} timed out after ${timeoutMs} ms`);
  }
  if (result.error) {
    throw result.error;
  }
  if (result.exitCode !== 0) {
    if (options.allowNonZeroStdout && result.stdout) return result.stdout;
    throw new Error(`${command} exited with code ${result.exitCode ?? "null"}`);
  }
  return result.stdout;
}

/**
 * Verifies on Windows that `pid` is owned by the current Windows user SID and
 * returns its live process record, or `null` if it exited or belongs to another
 * account. Runs one single-PID CIM call rather than invoking `GetOwner` across
 * every OS process during the initial scan.
 */
export async function queryOwnedWindowsProcess(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): Promise<SystemProcessInfo | null> {
  if (platform !== "win32" || !Number.isInteger(pid) || pid <= 0) return null;
  const script = `$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; `
    + `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue; `
    + `if ($p) { `
    + `$o = Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid -ErrorAction SilentlyContinue; `
    + `if ($o -and $o.Sid -eq $me) { `
    + `$exe = ($p.ExecutablePath -replace '[\\r\\n\\t]+', ' '); `
    + `$cmd = ($p.CommandLine -replace '[\\r\\n\\t]+', ' '); `
    + `"$($p.ProcessId)\`t$($p.ParentProcessId)\`t$exe\`t$cmd" `
    + `} }`;
  const stdout = await runProcessQuery(
    windowsPowerShellCommand(platform),
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { timeoutMs: PROCESS_LIST_TIMEOUT_MS },
  );
  return parseWindowsCimProcessRows(stdout).find((row) => row.pid === pid) ?? null;
}

async function listLinuxProcProcesses(currentUid: number | null): Promise<SystemProcessInfo[]> {
  let entries: string[];
  try {
    entries = await fs.promises.readdir("/proc");
  } catch {
    return [];
  }
  const pids: number[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number.parseInt(entry, 10);
    if (Number.isInteger(pid) && pid > 1) pids.push(pid);
  }
  const out: SystemProcessInfo[] = [];
  let cursor = 0;
  const workerCount = Math.min(LINUX_PROC_SCAN_CONCURRENCY, pids.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    for (;;) {
      const idx = cursor++;
      if (idx >= pids.length) return;
      const pid = pids[idx]!;
      const procDir = `/proc/${pid}`;
      try {
        if (currentUid !== null) {
          const stat = await fs.promises.stat(procDir);
          if (stat.uid !== currentUid) continue;
        }
        const [statText, cmdBuf, cwd] = await Promise.all([
          fs.promises.readFile(`${procDir}/stat`, "utf8").catch(() => ""),
          fs.promises.readFile(`${procDir}/cmdline`).catch(() => null),
          fs.promises.readlink(`${procDir}/cwd`).catch(() => null),
        ]);
        if (!statText) continue;
        // `/proc/<pid>/stat` wraps comm in parentheses (which can contain spaces
        // or parens), so parse after the LAST `)`.
        const rparen = statText.lastIndexOf(")");
        if (rparen < 0) continue;
        const fields = statText.slice(rparen + 2).trim().split(/\s+/);
        // fields[0]=state, fields[1]=ppid, fields[2]=pgrp
        const ppid = Number.parseInt(fields[1] ?? "", 10);
        const pgid = Number.parseInt(fields[2] ?? "", 10);
        if (!Number.isInteger(ppid) || !Number.isInteger(pgid)) continue;
        const argv = cmdBuf
          ? cmdBuf.toString("utf8").split("\0").filter((token) => token.length > 0)
          : [];
        const command = argv.join(" ").trim();
        out.push({
          pid,
          ppid,
          pgid,
          ...(currentUid !== null ? { uid: currentUid } : {}),
          cwd,
          command,
          ...(argv.length > 0 ? { argv } : {}),
        });
      } catch {
        // Process exited while scanning.
      }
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
    // Query only lightweight CIM properties without per-process `GetOwner` RPCs
    // (which exceed 10 s on busy hosts). Candidate ownership is verified by
    // `queryOwnedWindowsProcess` before any signal is sent.
    const script = "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,ExecutablePath,CommandLine -ErrorAction Stop"
      + " | Where-Object { $_.CommandLine -or $_.ExecutablePath }"
      + " | ForEach-Object { $exe = ($_.ExecutablePath -replace '[\\r\\n\\t]+', ' '); $cmd = ($_.CommandLine -replace '[\\r\\n\\t]+', ' '); \"$($_.ProcessId)`t$($_.ParentProcessId)`t$exe`t$cmd\" }";
    const stdout = await runProcessQuery(
      windowsPowerShellCommand(platform),
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { timeoutMs: WINDOWS_PROCESS_LIST_TIMEOUT_MS },
    );
    return parseWindowsCimProcessRows(stdout);
  }
  if (platform === "linux") {
    const procRows = await listLinuxProcProcesses(currentUid);
    if (procRows.length > 0) return procRows;
    const psOut = await runProcessQuery("ps", ["-eww", "-o", "uid=,pid=,ppid=,pgid=,args="]);
    return parsePosixPsRows(psOut)
      .filter((row) => currentUid === null || row.uid === currentUid)
      .map((row) => ({ ...row, cwd: null }));
  }
  // macOS: run `ps` and `lsof -F pfn -d cwd` in parallel. `lsof` commonly
  // exits 1 on permission warnings while still printing valid cwd records.
  const [psOut, lsofOut] = await Promise.all([
    runProcessQuery("ps", ["-axww", "-o", "uid=,pid=,ppid=,pgid=,command="]),
    runProcessQuery("lsof", ["-F", "pfn", "-d", "cwd"], { allowNonZeroStdout: true }).catch(() => ""),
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
      if (!isUnsafeFolderTarget(real, platform) && !targetFolders.some((dir) => pathsEqual(dir, real, platform))) {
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
    if (cleanCwd && targetFolders.some((dir) => isPathInside(cleanCwd, dir, platform))) {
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
    const matchesByCommand = (() => {
      if (row.executablePath && targetFolders.some((dir) => isPathInside(row.executablePath!, dir, platform))) {
        return true;
      }
      if (row.argv && row.argv.length > 0) {
        return row.argv.some((arg) => {
          const val = stripSimpleFlagPrefix(arg);
          if (looksLikeSinglePathToken(val, platform)) {
            return targetFolders.some((dir) => isPathInside(val, dir, platform));
          }
          return targetFolders.some((dir) => commandReferencesFolder(arg, dir, platform));
        });
      }
      return targetFolders.some((dir) => commandReferencesFolder(row.command, dir, platform));
    })();
    if (matchesByCommand) {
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

export type TerminableProcessTarget = {
  pid: number;
  ppid: number;
  pgid: number;
  command: string;
};

/**
 * Shared termination engine for both the lane-folder reaper and the brain
 * orphan sweeper. Orders group leaders first, protects any process group shared
 * with self/ancestors/DAEX host processes, re-confirms every PID before each
 * kill pass (defeating PID reuse), and uses targeted single-PID Windows SID
 * verification when running against the live OS.
 */
export async function terminateMatchedProcesses<T extends TerminableProcessTarget>(args: {
  targets: readonly T[];
  rows: readonly SystemProcessInfo[];
  platform: NodeJS.Platform;
  selfPid: number;
  graceMs: number;
  isAlive?: (pid: number) => boolean;
  waitMs?: (ms: number) => Promise<void>;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  killTree?: (pid: number) => boolean | Promise<boolean>;
  confirm: (target: T) => Promise<boolean>;
  logger?: Pick<Logger, "info" | "warn">;
  logPrefix: string;
  onOutcome?: (target: T, outcome: "exited" | "skipped" | "survived") => void;
}): Promise<{ stoppedPids: number[]; failedPids: number[]; skippedPids: number[] }> {
  const { targets, rows, platform, selfPid, graceMs } = args;
  if (targets.length === 0) {
    return { stoppedPids: [], failedPids: [], skippedPids: [] };
  }

  const protectedPids = buildProtectedPidSet(rows, selfPid);
  // Track which process groups contain any protected/host process so we never
  // send a group signal `-pgid` to a shared group.
  const unsafeGroups = new Set<number>();
  for (const row of rows) {
    if (row.pgid > 1 && (protectedPids.has(row.pid) || isDaexHostProcessCommand(row.command))) {
      unsafeGroups.add(row.pgid);
    }
  }

  const isAlive = args.isAlive ?? processIsAlive;
  const usesRealOsAlive = args.isAlive == null || args.isAlive === processIsAlive;
  const isProcessGroupAlive = (pgid: number): boolean => {
    if (pgid <= 1) return false;
    try {
      signalProcessGroup(pgid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === "EPERM";
    }
  };
  const waitMs = args.waitMs ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const kill = args.kill ?? killQuietly;
  const killTree = args.killTree ?? ((pid: number) => killWindowsProcessTreeAsync(pid));

  const stoppedPids: number[] = [];
  const failedPids: number[] = [];
  const skippedPids: number[] = [];

  // Terminate group leaders first so group kills take their children together.
  const ordered = [...targets].sort((a, b) => {
    const aLeader = a.pgid > 1 && a.pgid === a.pid ? 0 : 1;
    const bLeader = b.pgid > 1 && b.pgid === b.pid ? 0 : 1;
    return aLeader - bLeader;
  });

  for (const target of ordered) {
    const useGroup = platform !== "win32"
      && target.pgid > 1
      && target.pgid === target.pid
      && !unsafeGroups.has(target.pgid);
    const targetOrGroupAlive = (pid: number): boolean =>
      isAlive(pid) || (useGroup && usesRealOsAlive && isProcessGroupAlive(target.pgid));

    if (!targetOrGroupAlive(target.pid)) {
      stoppedPids.push(target.pid);
      args.onOutcome?.(target, "exited");
      continue;
    }

    let termConfirmed = false;
    const confirmSafe = async (): Promise<boolean> => {
      try {
        const ok = await args.confirm(target);
        if (ok) {
          termConfirmed = true;
          return true;
        }
        // On POSIX, if the group leader already exited on SIGTERM while a
        // descendant in its process group survived, the PGID remains pinned by
        // that descendant (cannot be recycled while alive) so SIGKILL escalation
        // against `-pgid` is still safe.
        if (termConfirmed && useGroup && usesRealOsAlive && !isAlive(target.pid) && isProcessGroupAlive(target.pgid)) {
          return true;
        }
        return false;
      } catch (error) {
        args.logger?.warn(`${args.logPrefix}.confirm_failed`, {
          pid: target.pid,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    };

    const outcome = await terminateOrphanProcess(target.pid, {
      platform,
      graceMs,
      isAlive: targetOrGroupAlive,
      waitMs,
      confirm: confirmSafe,
      kill: (pid, signal) => {
        if (useGroup) {
          try {
            signalProcessGroup(target.pgid, signal, kill);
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
    args.onOutcome?.(target, outcome);
  }

  return { stoppedPids, failedPids, skippedPids };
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

  const usesDefaultListing = deps.listProcesses == null;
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

  const matched = selectLaneFolderProcesses(rows, folderPath, { platform, selfPid, currentUid });
  if (dryRun || matched.length === 0) {
    return { folderPath, dryRun, matched, stoppedPids: [], failedPids: [], skippedPids: [] };
  }

  const { stoppedPids, failedPids, skippedPids } = await terminateMatchedProcesses({
    targets: matched,
    rows,
    platform,
    selfPid,
    graceMs,
    isAlive: deps.isAlive,
    waitMs: deps.waitMs,
    kill: deps.kill,
    killTree: deps.killTree,
    logger: deps.logger,
    logPrefix: "lane.folder_process_reap",
    confirm: async (target) => {
      if (platform === "win32" && usesDefaultListing) {
        const owned = await queryOwnedWindowsProcess(target.pid, platform);
        if (!owned || owned.command !== target.command) return false;
        return selectLaneFolderProcesses([owned], folderPath, { platform, selfPid, currentUid })
          .some((row) => row.pid === target.pid && row.command === target.command);
      }
      const freshRows = await listProcesses();
      const freshMatches = selectLaneFolderProcesses(freshRows, folderPath, { platform, selfPid, currentUid });
      return freshMatches.some((row) => row.pid === target.pid && row.command === target.command);
    },
  });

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
