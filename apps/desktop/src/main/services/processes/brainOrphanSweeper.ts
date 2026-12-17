import fs from "node:fs";
import path from "node:path";
import type { Logger } from "../logging/logger";
import { ADE_DIR_NAMES } from "../../../shared/adeDirNames";
import { foldsCase } from "../../../shared/pathCase";
import { DELETING_TRASH_NAME } from "../shared/deletingTrash";
import { execFileAuto } from "../shared/offThreadSpawn";
import { pathsEqual, stripExtendedLengthPrefix } from "../shared/pathCompare";
import { processIsAlive } from "../shared/processOrphans";
import { sweepStaleAcpScratchDirs } from "../chat/acpHost/acpScratchDirs";
import {
  buildProtectedPidSet,
  isDaexHostProcessCommand,
  listSystemProcesses,
  queryOwnedWindowsProcess,
  terminateMatchedProcesses,
  type SystemProcessInfo,
} from "./laneFolderProcessReaper";

/**
 * Safe, cross-platform orphan process sweeper for the DAEX brain and desktop.
 *
 * Only terminates processes with unambiguous proof of abandonment:
 *   1. `dead_agent_tmp`: `ade-agent-tmp/<ownerPid>-<provider>-<hex>` whose owning
 *      ADE/DAEX PID is dead (e.g., headless Chrome or orphaned ACP helpers).
 *   2. `deleted_lane_worktree`: reparented to init/systemd (or dead parent on
 *      Windows) with cwd/command inside a `.ade-deleting-<hex>` folder or a
 *      lane worktree folder that no longer exists on disk.
 *   3. `stale_test_home`: reparented/dead-parent process referencing
 *      `ade-test-home-*` (e.g., leaked `brain-supervisor.sh`) when its temp
 *      folder is gone or no test runner is alive.
 *   4. `orphaned_codex_exec`: reparented `codex exec` inside a worktree.
 *   5. `orphaned_idb_companion`: macOS `idb_companion` reparented to init whose
 *      cwd no longer exists or whose target simulator UDID is shut down.
 *
 * Live lanes, live chats, self/ancestors, and DAEX host processes are NEVER touched.
 */

export type BrainOrphanReason =
  | "dead_agent_tmp"
  | "deleted_lane_worktree"
  | "stale_test_home"
  | "orphaned_codex_exec"
  | "orphaned_idb_companion";

export type BrainOrphanCandidate = {
  pid: number;
  ppid: number;
  pgid: number;
  cwd: string | null;
  command: string;
  reason: BrainOrphanReason;
  detail: string;
};

export type BrainOrphanSweepResult = {
  dryRun: boolean;
  candidates: BrainOrphanCandidate[];
  stoppedPids: number[];
  failedPids: number[];
  skippedPids: number[];
  staleScratchDirsRemoved: number;
};

export type BrainOrphanSweepDeps = {
  platform?: NodeJS.Platform;
  selfPid?: number;
  currentUid?: number | null;
  dryRun?: boolean;
  graceMs?: number;
  logger?: Pick<Logger, "info" | "warn">;
  listProcesses?: () => Promise<SystemProcessInfo[]>;
  isAlive?: (pid: number) => boolean;
  pathExists?: (targetPath: string) => boolean;
  readBootedSimulatorUdids?: () => Promise<ReadonlySet<string> | null>;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  killTree?: (pid: number) => boolean | Promise<boolean>;
  waitMs?: (ms: number) => Promise<void>;
  sweepScratchDirs?: () => Promise<number>;
};

export type WorktreeRootMatch = {
  root: string;
  entryName: string;
  isDeletingTrash: boolean;
};

const DEFAULT_SWEEP_GRACE_MS = 600;
const AGENT_TMP_OWNER_RE = /(?:^|[/\\])ade-agent-tmp[/\\](\d+)-[a-z0-9]+-[0-9a-f]+(?:[/\\]|$|\s|["'])/i;
const AGENT_TMP_RUNTIME_FLAG_EQ_RE = /^(?:--(?:user-data-dir|data-dir|profile-directory|disk-cache-dir|homedir)|(?:TMPDIR|TEMP|TMP|HOME|USERPROFILE))=(.+)$/i;
const AGENT_TMP_RUNTIME_FLAG_NAME_RE = /^--(?:user-data-dir|data-dir|profile-directory|disk-cache-dir|homedir)$/i;
const LIVE_TEST_RUNNER_RE = /(?:^|[/\\\s"'])(?:vitest|jest|mocha|playwright)(?:\.m?js|\.cjs|\.cmd|\.exe)?(?:\s|$|["'])/i;
const IDB_COMPANION_RE = /(?:^|[/\\\s"'])idb_companion(?:\s|$|["'])/;
const IDB_UDID_RE = /--udid(?:=|\s+)([0-9A-Fa-f-]{8,})/;
const CODEX_EXEC_RE = /(?:node_modules[/\\]\.bin[/\\]codex\s+exec\b|[/\\]codex(?:\.exe)?(?:\s+|[/\\]codex\s+)exec\b)/i;
const TEST_HOME_SEGMENT_RE = /\/(ade-test-home-[A-Za-z0-9_-]+)(?:\/|$)/i;

function isLinuxUserSubreaperCommand(command: string): boolean {
  return /(?:^|\/)systemd\s+--user\b/.test(command);
}

function isAbsoluteForPlatform(targetPath: string, platform: NodeJS.Platform): boolean {
  if (!targetPath) return false;
  if (platform === "win32") {
    return /^[A-Za-z]:\//.test(targetPath) || /^\/\/[^/]+\/[^/]+/.test(targetPath);
  }
  return targetPath.startsWith("/");
}

function parentDirForPlatform(targetPath: string, platform: NodeJS.Platform): string {
  return platform === "win32"
    ? path.win32.dirname(targetPath).replace(/\\/g, "/")
    : path.posix.dirname(targetPath);
}

/**
 * Splits a command line into segments while keeping balanced `"..."` and `'...'`
 * strings intact so a closing quote on an earlier argument (e.g.
 * `"C:\Program Files\nodejs\node.exe"`) never bleeds into a later path argument.
 */
function splitCommandSegments(command: string): Array<{ text: string; quoted: boolean }> {
  const segments: Array<{ text: string; quoted: boolean }> = [];
  let i = 0;
  while (i < command.length) {
    while (i < command.length && /\s/.test(command[i]!)) i += 1;
    if (i >= command.length) break;
    let buf = "";
    let hasQuoted = false;
    while (i < command.length && !/\s/.test(command[i]!)) {
      const ch = command[i]!;
      if (ch === "\"" || ch === "'") {
        hasQuoted = true;
        const quote = ch;
        i += 1;
        while (i < command.length && command[i] !== quote) {
          buf += command[i]!;
          i += 1;
        }
        if (i < command.length && command[i] === quote) i += 1;
      } else {
        buf += ch;
        i += 1;
      }
    }
    if (buf) segments.push({ text: buf, quoted: hasQuoted });
  }
  return segments;
}

function stripFlagPrefix(token: string): string {
  // Handle `--flag=/path/...` or `ENV_VAR=/path/...` while leaving Windows
  // paths or plain arguments untouched.
  const eq = token.indexOf("=");
  if (eq > 0 && /^[A-Za-z0-9_.-]+$/.test(token.slice(0, eq))) {
    return token.slice(eq + 1);
  }
  return token;
}

function findMarkerIndex(normalized: string, marker: string, platform: NodeJS.Platform): number {
  if (foldsCase(platform)) {
    return normalized.toLowerCase().indexOf(marker.toLowerCase());
  }
  return normalized.indexOf(marker);
}

/**
 * Extracts a lane worktree root from a full filesystem path (`cwd`).
 * Preserves spaces anywhere in the path and folds marker case on macOS/Windows.
 */
export function extractWorktreeRootFromPath(
  fullPath: string,
  platform: NodeJS.Platform = process.platform,
): WorktreeRootMatch | null {
  if (!fullPath) return null;
  const normalized = stripExtendedLengthPrefix(fullPath, platform)
    .replace(/\\/g, "/")
    .replace(/\s+\(deleted\)$/, "");
  for (const dirName of ADE_DIR_NAMES) {
    const marker = `/${dirName}/worktrees/`;
    const idx = findMarkerIndex(normalized, marker, platform);
    if (idx < 0) continue;
    const afterMarker = normalized.slice(idx + marker.length);
    const entryMatch = /^([^/]+)/.exec(afterMarker);
    if (!entryMatch) continue;
    const entryName = entryMatch[1]!;
    const matchedMarker = normalized.slice(idx, idx + marker.length);
    return {
      root: `${normalized.slice(0, idx)}${matchedMarker}${entryName}`,
      entryName,
      isDeletingTrash: DELETING_TRASH_NAME.test(entryName),
    };
  }
  return null;
}

function matchAgentTmpRuntimeFlag(command: string, argv?: readonly string[]): number | null {
  const tokens = argv && argv.length > 0 ? argv : splitCommandSegments(command).map((s) => s.text);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    const eqMatch = AGENT_TMP_RUNTIME_FLAG_EQ_RE.exec(token);
    if (eqMatch) {
      const ownerMatch = AGENT_TMP_OWNER_RE.exec(eqMatch[1]!);
      if (ownerMatch) {
        const ownerPid = Number.parseInt(ownerMatch[1]!, 10);
        if (Number.isInteger(ownerPid)) return ownerPid;
      }
      continue;
    }
    if (AGENT_TMP_RUNTIME_FLAG_NAME_RE.test(token) && i + 1 < tokens.length) {
      const ownerMatch = AGENT_TMP_OWNER_RE.exec(tokens[i + 1]!);
      if (ownerMatch) {
        const ownerPid = Number.parseInt(ownerMatch[1]!, 10);
        if (Number.isInteger(ownerPid)) return ownerPid;
      }
    }
  }
  return null;
}

/**
 * Extracts a lane worktree root from a process command line.
 * Prefers exact OS `argv` tokens when available (Linux `/proc/<pid>/cmdline`),
 * then handles quoted Windows/POSIX paths, `--flag=path` tokens, and unquoted
 * paths containing spaces before `/.ade/worktrees/` while failing closed if an
 * unquoted worktree entry name itself appears split by whitespace.
 */
export function extractWorktreeRootFromCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
  argv?: readonly string[],
): WorktreeRootMatch | null {
  if (argv && argv.length > 0) {
    for (const arg of argv) {
      const candidate = stripFlagPrefix(arg);
      const match = extractWorktreeRootFromPath(candidate, platform);
      if (match && isAbsoluteForPlatform(match.root, platform)) {
        return match;
      }
    }
    return null;
  }
  if (!command) return null;
  // 1. Parse balanced tokens first (covers quoted paths with spaces and clean
  // unquoted tokens like `"C:\Program Files\nodejs\node.exe" C:\repo\.ade\worktrees\foo\app.js`).
  const segments = splitCommandSegments(command);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const candidate = stripFlagPrefix(seg.text);
    const match = extractWorktreeRootFromPath(candidate, platform);
    if (match && isAbsoluteForPlatform(match.root, platform)) {
      // Fail closed if an unquoted segment ended right at `entryName` (no
      // trailing `/`) and the next token looks like a path continuation, e.g.
      // `node /repo/.ade/worktrees/lane notes/app.js` flattened by `ps`.
      const normalizedCandidate = stripExtendedLengthPrefix(candidate, platform).replace(/\\/g, "/");
      const nextSeg = segments[i + 1]?.text ?? "";
      const ambiguousUnquotedSplit = !seg.quoted
        && !match.isDeletingTrash
        && pathsEqual(normalizedCandidate, match.root, platform)
        && nextSeg.length > 0
        && !nextSeg.startsWith("-")
        && nextSeg.includes("/");
      if (ambiguousUnquotedSplit) continue;
      return match;
    }
  }
  // 2. Fallback for unquoted paths containing spaces (e.g. `node /Users/Alice Smith/repo/.ade/worktrees/lane/app.js`).
  // Walk back from the marker to the nearest root anchor (`C:/` or `/`) preceded
  // by start-of-string or a token delimiter.
  const normalized = command.replace(/\\\\\?\\/g, "").replace(/\\/g, "/");
  for (const dirName of ADE_DIR_NAMES) {
    const marker = `/${dirName}/worktrees/`;
    const idx = findMarkerIndex(normalized, marker, platform);
    if (idx < 0) continue;
    const before = normalized.slice(0, idx);
    // Find the last absolute path anchor before the marker, skipping any
    // quoted prefix that already closed.
    const lastClosedQuote = Math.max(before.lastIndexOf("\""), before.lastIndexOf("'"));
    const searchStart = lastClosedQuote >= 0 ? lastClosedQuote + 1 : 0;
    const tail = before.slice(searchStart);
    const anchorMatch = platform === "win32"
      ? /(?:^|[\s=,:;])([A-Za-z]:\/[^"'<>|]*)$/.exec(tail)
      : /(?:^|[\s=,:;])(\/[^"']*)$/.exec(tail);
    if (!anchorMatch) continue;
    const prefix = anchorMatch[1]!.trimStart();
    const afterMarker = normalized.slice(idx + marker.length);
    const entryMatch = /^([^/\s"'=,:;]+)/.exec(afterMarker);
    if (!entryMatch) continue;
    const entryName = entryMatch[1]!;
    const isDeletingTrash = DELETING_TRASH_NAME.test(entryName);
    const charAfterEntry = afterMarker[entryName.length] ?? "";
    if (!isDeletingTrash && /\s/.test(charAfterEntry)) {
      const rest = afterMarker.slice(entryName.length).trimStart();
      if (rest.length > 0 && !rest.startsWith("-") && /^[^\s"']*\//.test(rest)) {
        continue;
      }
    }
    const matchedMarker = normalized.slice(idx, idx + marker.length);
    const root = `${prefix}${matchedMarker}${entryName}`;
    return {
      root,
      entryName,
      isDeletingTrash,
    };
  }
  return null;
}

function extractTestHomePathFromPath(fullPath: string, platform: NodeJS.Platform): string | null {
  if (!fullPath) return null;
  const normalized = stripExtendedLengthPrefix(fullPath, platform)
    .replace(/\\/g, "/")
    .replace(/\s+\(deleted\)$/, "");
  const match = TEST_HOME_SEGMENT_RE.exec(normalized);
  if (!match) return null;
  return normalized.slice(0, match.index + 1 + match[1]!.length);
}

function extractTestHomePathFromCommand(command: string, platform: NodeJS.Platform): string | null {
  if (!command) return null;
  for (const seg of splitCommandSegments(command)) {
    const candidate = stripFlagPrefix(seg.text);
    const extracted = extractTestHomePathFromPath(candidate, platform);
    if (extracted && isAbsoluteForPlatform(extracted, platform)) {
      return extracted;
    }
  }
  const normalized = command.replace(/\\\\\?\\/g, "").replace(/\\/g, "/");
  const match = TEST_HOME_SEGMENT_RE.exec(normalized);
  if (!match) return null;
  const before = normalized.slice(0, match.index);
  const lastClosedQuote = Math.max(before.lastIndexOf("\""), before.lastIndexOf("'"));
  const tail = before.slice(lastClosedQuote >= 0 ? lastClosedQuote + 1 : 0);
  const anchorMatch = platform === "win32"
    ? /(?:^|[\s=,:;])([A-Za-z]:\/[^"'<>|]*)$/.exec(tail)
    : /(?:^|[\s=,:;])(\/[^"']*)$/.exec(tail);
  if (!anchorMatch) return null;
  return `${anchorMatch[1]!.trimStart()}/${match[1]!}`;
}

function isParentOrphaned(
  row: Pick<SystemProcessInfo, "ppid">,
  platform: NodeJS.Platform,
  subreaperPids: ReadonlySet<number>,
  alivePids: ReadonlySet<number>,
  isAlive: (pid: number) => boolean,
): boolean {
  if (platform === "win32") {
    return row.ppid > 0 && !alivePids.has(row.ppid) && !isAlive(row.ppid);
  }
  return subreaperPids.has(row.ppid);
}

/**
 * True when `row` itself is orphaned (reparented to init/systemd or dead parent
 * on Windows), OR descends through a chain of non-host ancestors that share the
 * same `ade-agent-tmp/<ownerPid>` marker up to an orphaned root (e.g. a
 * headless Chrome renderer/GPU helper whose orphaned Chrome parent has ppid 1).
 * Never climbs through a live desktop app or shell (`Terminal.app`, `ADE.app`)
 * whose own ppid happens to be `launchd` (1) on macOS.
 */
function isOrphanedAgentTmpTree(
  row: SystemProcessInfo,
  ownerPid: number,
  rowsByPid: ReadonlyMap<number, SystemProcessInfo>,
  platform: NodeJS.Platform,
  subreaperPids: ReadonlySet<number>,
  alivePids: ReadonlySet<number>,
  isAlive: (pid: number) => boolean,
): boolean {
  if (isParentOrphaned(row, platform, subreaperPids, alivePids, isAlive)) return true;
  let cursor = rowsByPid.get(row.ppid);
  const seen = new Set<number>([row.pid]);
  for (let hop = 0; hop < 16 && cursor; hop += 1) {
    if (seen.has(cursor.pid)) return false;
    seen.add(cursor.pid);
    if (isDaexHostProcessCommand(cursor.command)) return false;
    const ancestorBlob = cursor.cwd ? `${cursor.command} ${cursor.cwd}` : cursor.command;
    const ancestorMatch = AGENT_TMP_OWNER_RE.exec(ancestorBlob);
    if (!ancestorMatch || Number.parseInt(ancestorMatch[1]!, 10) !== ownerPid) {
      return false;
    }
    if (isParentOrphaned(cursor, platform, subreaperPids, alivePids, isAlive)) return true;
    cursor = rowsByPid.get(cursor.ppid);
  }
  return false;
}

/**
 * Pure selector for orphaned DAEX-related processes. Safe to run in tests and
 * dry-run diagnostics without touching the host OS.
 */
export function selectBrainOrphanCandidates(
  rows: readonly SystemProcessInfo[],
  options: {
    platform: NodeJS.Platform;
    selfPid: number;
    currentUid?: number | null;
    isAlive: (pid: number) => boolean;
    pathExists: (targetPath: string) => boolean;
    bootedSimulatorUdids?: ReadonlySet<string> | null;
  },
): BrainOrphanCandidate[] {
  const { platform, selfPid, isAlive, pathExists } = options;
  const currentUid = options.currentUid ?? null;
  const protectedPids = buildProtectedPidSet(rows, selfPid);
  const alivePids = new Set<number>(rows.map((r) => r.pid));
  const rowsByPid = new Map<number, SystemProcessInfo>();
  for (const row of rows) rowsByPid.set(row.pid, row);

  const subreaperPids = new Set<number>([1]);
  if (platform === "linux") {
    for (const row of rows) {
      if (currentUid !== null && row.uid !== undefined && row.uid !== currentUid) continue;
      if (isLinuxUserSubreaperCommand(row.command)) subreaperPids.add(row.pid);
    }
  }

  // Include ancestor test runners (do not exclude `protectedPids`) so running
  // the sweeper inside a live test suite never reaps sibling test processes.
  const anyLiveTestRunner = rows.some((row) =>
    row.pid !== selfPid && LIVE_TEST_RUNNER_RE.test(row.command),
  );

  const candidates: BrainOrphanCandidate[] = [];
  for (const row of rows) {
    if (row.pid <= 1 || protectedPids.has(row.pid)) continue;
    if (currentUid !== null && row.uid !== undefined && row.uid !== currentUid) continue;
    if (isDaexHostProcessCommand(row.command)) continue;

    const cleanCwd = row.cwd ? row.cwd.replace(/\s+\(deleted\)$/, "") : null;
    const parentOrphaned = isParentOrphaned(row, platform, subreaperPids, alivePids, isAlive);

    // 1. Dead-owner `ade-agent-tmp/<ownerPid>-<provider>-<hex>`.
    // Require either cwd inside the dead scratch dir, a browser/runtime profile
    // flag (`--user-data-dir=...`, `TMPDIR=...`), or an orphaned ancestor so an
    // interactive shell command inspecting a dead temp dir (`ls`, `rg`, `tail`)
    // is never terminated.
    const cwdTmpMatch = cleanCwd ? AGENT_TMP_OWNER_RE.exec(cleanCwd) : null;
    const runtimeFlagOwnerPid = matchAgentTmpRuntimeFlag(row.command, row.argv);
    const cmdTmpMatch = AGENT_TMP_OWNER_RE.exec(row.command);
    const ownerPid = cwdTmpMatch
      ? Number.parseInt(cwdTmpMatch[1]!, 10)
      : (runtimeFlagOwnerPid ?? (cmdTmpMatch ? Number.parseInt(cmdTmpMatch[1]!, 10) : null));
    if (ownerPid !== null) {
      const qualified = Boolean(
        cwdTmpMatch
        || runtimeFlagOwnerPid !== null
        || (Number.isInteger(ownerPid) && isOrphanedAgentTmpTree(row, ownerPid, rowsByPid, platform, subreaperPids, alivePids, isAlive)),
      );
      if (qualified && Number.isInteger(ownerPid) && ownerPid > 1 && ownerPid !== selfPid && !isAlive(ownerPid)) {
        candidates.push({
          pid: row.pid,
          ppid: row.ppid,
          pgid: row.pgid,
          cwd: row.cwd,
          command: row.command,
          reason: "dead_agent_tmp",
          detail: `ade-agent-tmp owner PID ${ownerPid} is dead`,
        });
        continue;
      }
    }

    if (!parentOrphaned) continue;

    // 2. Reparented / dead-parent process inside a `.ade-deleting-*` or deleted lane worktree.
    const cwdWorktree = cleanCwd ? extractWorktreeRootFromPath(cleanCwd, platform) : null;
    const cmdWorktree = extractWorktreeRootFromCommand(row.command, platform, row.argv);
    const worktree = cwdWorktree ?? cmdWorktree;
    if (worktree) {
      if (worktree.isDeletingTrash) {
        candidates.push({
          pid: row.pid,
          ppid: row.ppid,
          pgid: row.pgid,
          cwd: row.cwd,
          command: row.command,
          reason: "deleted_lane_worktree",
          detail: `running inside deleting lane trash ${worktree.entryName}`,
        });
        continue;
      }
      const deletedCwdFlag = Boolean(row.cwd && /\(deleted\)$/.test(row.cwd));
      const rootDeletedOnCwd = deletedCwdFlag && cleanCwd != null && pathsEqual(cleanCwd, worktree.root, platform);
      // For command-line matches, fail closed: only treat `!pathExists(root)` as
      // proof of deletion when the extracted root is absolute AND its parent
      // `<repo>/.ade/worktrees` directory still exists (proving we parsed the
      // path cleanly and only the lane entry itself was removed).
      const fromCommand = cwdWorktree === null;
      const commandRootTrustworthy = !fromCommand || (
        isAbsoluteForPlatform(worktree.root, platform)
        && pathExists(parentDirForPlatform(worktree.root, platform))
      );
      if (rootDeletedOnCwd || (commandRootTrustworthy && !pathExists(worktree.root))) {
        candidates.push({
          pid: row.pid,
          ppid: row.ppid,
          pgid: row.pgid,
          cwd: row.cwd,
          command: row.command,
          reason: "deleted_lane_worktree",
          detail: `lane worktree ${worktree.root} no longer exists`,
        });
        continue;
      }
    }

    // 3. Stale `ade-test-home-*` process (e.g., leaked `brain-supervisor.sh`).
    const cwdTestHome = cleanCwd ? extractTestHomePathFromPath(cleanCwd, platform) : null;
    const cmdTestHome = extractTestHomePathFromCommand(row.command, platform);
    const testHomePath = cwdTestHome ?? cmdTestHome;
    if (testHomePath) {
      const fromCommand = cwdTestHome === null;
      const testHomeParentTrustworthy = !fromCommand || (
        isAbsoluteForPlatform(testHomePath, platform)
        && pathExists(parentDirForPlatform(testHomePath, platform))
      );
      const testHomeGone = testHomeParentTrustworthy && !pathExists(testHomePath);
      if (testHomeGone || !anyLiveTestRunner) {
        candidates.push({
          pid: row.pid,
          ppid: row.ppid,
          pgid: row.pgid,
          cwd: row.cwd,
          command: row.command,
          reason: "stale_test_home",
          detail: testHomeGone
            ? `test home ${testHomePath} no longer exists`
            : `test home ${testHomePath} has no live test runner`,
        });
        continue;
      }
    }

    // 4. Orphaned `codex exec` in a worktree (existing reaper contract).
    if (worktree && CODEX_EXEC_RE.test(row.command)) {
      candidates.push({
        pid: row.pid,
        ppid: row.ppid,
        pgid: row.pgid,
        cwd: row.cwd,
        command: row.command,
        reason: "orphaned_codex_exec",
        detail: `reparented codex exec in ${worktree.entryName}`,
      });
      continue;
    }

    // 5. macOS orphaned `idb_companion` reparented to init whose cwd is gone or simulator is shut down.
    if (platform === "darwin" && IDB_COMPANION_RE.test(row.command)) {
      const cwdGone = Boolean(cleanCwd && !pathExists(cleanCwd));
      const udidMatch = IDB_UDID_RE.exec(row.command);
      const udid = udidMatch?.[1] ?? null;
      const simNotBooted = Boolean(
        udid
        && options.bootedSimulatorUdids
        && !options.bootedSimulatorUdids.has(udid.toUpperCase())
        && !options.bootedSimulatorUdids.has(udid),
      );
      if (cwdGone || simNotBooted) {
        candidates.push({
          pid: row.pid,
          ppid: row.ppid,
          pgid: row.pgid,
          cwd: row.cwd,
          command: row.command,
          reason: "orphaned_idb_companion",
          detail: simNotBooted
            ? `idb_companion for non-booted simulator ${udid}`
            : `idb_companion cwd ${cleanCwd} no longer exists`,
        });
      }
    }
  }

  return candidates;
}

async function defaultReadBootedSimulatorUdids(platform: NodeJS.Platform): Promise<ReadonlySet<string> | null> {
  if (platform !== "darwin") return null;
  const result = await execFileAuto("xcrun", ["simctl", "list", "devices", "booted", "--json"], {
    timeoutMs: 5_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error || result.timedOut || result.exitCode !== 0) return null;
  try {
    const parsed = JSON.parse(result.stdout) as { devices?: Record<string, Array<{ udid?: string; state?: string }>> };
    const udids = new Set<string>();
    for (const list of Object.values(parsed.devices ?? {})) {
      for (const dev of list ?? []) {
        if (dev.state === "Booted" && typeof dev.udid === "string" && dev.udid) {
          udids.add(dev.udid);
          udids.add(dev.udid.toUpperCase());
        }
      }
    }
    return udids;
  } catch {
    return null;
  }
}

/**
 * Runs one orphan sweep pass across the host process table.
 * With `dryRun: true`, reports every matched candidate and reason without
 * sending any signals or removing any files.
 */
export async function sweepBrainOrphanProcesses(
  deps: BrainOrphanSweepDeps = {},
): Promise<BrainOrphanSweepResult> {
  const platform = deps.platform ?? process.platform;
  const selfPid = deps.selfPid ?? process.pid;
  const currentUid = deps.currentUid !== undefined
    ? deps.currentUid
    : (typeof process.getuid === "function" ? process.getuid() : null);
  const dryRun = deps.dryRun === true;
  const graceMs = deps.graceMs ?? DEFAULT_SWEEP_GRACE_MS;
  const isAlive = deps.isAlive ?? processIsAlive;
  const pathExists = deps.pathExists ?? fs.existsSync;

  const usesDefaultListing = deps.listProcesses == null;
  const listProcesses = deps.listProcesses ?? (() => listSystemProcesses(platform, currentUid));
  let rows: SystemProcessInfo[];
  try {
    rows = await listProcesses();
  } catch (error) {
    deps.logger?.warn("brain_orphan_sweeper.scan_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { dryRun, candidates: [], stoppedPids: [], failedPids: [], skippedPids: [], staleScratchDirsRemoved: 0 };
  }

  const needsSimUdids = platform === "darwin" && rows.some((row) => IDB_COMPANION_RE.test(row.command));
  const bootedSimulatorUdids = needsSimUdids
    ? await (deps.readBootedSimulatorUdids ?? (() => defaultReadBootedSimulatorUdids(platform)))().catch((error) => {
        deps.logger?.warn("brain_orphan_sweeper.simctl_read_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      })
    : null;

  const candidates = selectBrainOrphanCandidates(rows, {
    platform,
    selfPid,
    currentUid,
    isAlive,
    pathExists,
    bootedSimulatorUdids,
  });

  if (dryRun) {
    deps.logger?.info("brain_orphan_sweeper.dry_run", {
      candidateCount: candidates.length,
      candidates: candidates.map((c) => ({ pid: c.pid, ppid: c.ppid, reason: c.reason, detail: c.detail })),
    });
    return { dryRun: true, candidates, stoppedPids: [], failedPids: [], skippedPids: [], staleScratchDirsRemoved: 0 };
  }

  const { stoppedPids, failedPids, skippedPids } = await terminateMatchedProcesses({
    targets: candidates,
    rows,
    platform,
    selfPid,
    graceMs,
    isAlive: deps.isAlive,
    waitMs: deps.waitMs,
    kill: deps.kill,
    killTree: deps.killTree,
    logger: deps.logger,
    logPrefix: "brain_orphan_sweeper",
    confirm: async (target) => {
      if (platform === "win32" && usesDefaultListing) {
        const owned = await queryOwnedWindowsProcess(target.pid, platform);
        if (!owned || owned.command !== target.command) return false;
        const freshRows = rows.map((row) => (row.pid === target.pid ? owned : row));
        const freshCandidates = selectBrainOrphanCandidates(freshRows, {
          platform,
          selfPid,
          currentUid,
          isAlive,
          pathExists,
          bootedSimulatorUdids,
        });
        return freshCandidates.some((c) => c.pid === target.pid && c.command === target.command && c.reason === target.reason);
      }
      const freshRows = await listProcesses();
      const freshCandidates = selectBrainOrphanCandidates(freshRows, {
        platform,
        selfPid,
        currentUid,
        isAlive,
        pathExists,
        bootedSimulatorUdids,
      });
      return freshCandidates.some((c) => c.pid === target.pid && c.command === target.command && c.reason === target.reason);
    },
    onOutcome: (target, outcome) => {
      if (outcome === "exited") {
        deps.logger?.info("brain_orphan_sweeper.process_stopped", {
          pid: target.pid,
          ppid: target.ppid,
          pgid: target.pgid,
          reason: target.reason,
          detail: target.detail,
          command: target.command.slice(0, 240),
        });
      } else if (outcome === "survived") {
        deps.logger?.warn("brain_orphan_sweeper.process_survived", {
          pid: target.pid,
          ppid: target.ppid,
          reason: target.reason,
          detail: target.detail,
        });
      }
    },
  });

  let staleScratchDirsRemoved = 0;
  try {
    staleScratchDirsRemoved = await (deps.sweepScratchDirs ?? sweepStaleAcpScratchDirs)();
  } catch (error) {
    deps.logger?.warn("brain_orphan_sweeper.scratch_sweep_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  if (candidates.length > 0 || staleScratchDirsRemoved > 0) {
    deps.logger?.info("brain_orphan_sweeper.completed", {
      candidateCount: candidates.length,
      stoppedPids,
      failedPids,
      skippedPids,
      staleScratchDirsRemoved,
    });
  }

  return { dryRun: false, candidates, stoppedPids, failedPids, skippedPids, staleScratchDirsRemoved };
}

/**
 * Starts a low-overhead periodic orphan sweep (startup + every `intervalMs`,
 * unref'd so it never keeps the process alive). Returns a stop callback.
 */
export function startPeriodicBrainOrphanSweeper(args: {
  logger?: Pick<Logger, "info" | "warn">;
  initialDelayMs?: number;
  intervalMs?: number;
  sweep?: () => Promise<BrainOrphanSweepResult>;
}): () => void {
  const initialDelayMs = args.initialDelayMs ?? 15_000;
  const intervalMs = args.intervalMs ?? 15 * 60_000;
  const runSweep = args.sweep ?? (() => sweepBrainOrphanProcesses({ logger: args.logger }));
  let stopped = false;
  let inFlight = false;
  let intervalTimer: NodeJS.Timeout | null = null;

  const tick = () => {
    if (stopped || inFlight) return;
    inFlight = true;
    void runSweep()
      .catch((error) => {
        args.logger?.warn("brain_orphan_sweeper.tick_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        inFlight = false;
      });
  };

  const initialTimer = setTimeout(() => {
    tick();
    if (stopped) return;
    intervalTimer = setInterval(tick, intervalMs);
    intervalTimer.unref?.();
  }, initialDelayMs);
  initialTimer.unref?.();

  return () => {
    stopped = true;
    clearTimeout(initialTimer);
    if (intervalTimer) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
  };
}
