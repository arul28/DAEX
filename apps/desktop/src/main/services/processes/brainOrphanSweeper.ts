import { execFile } from "node:child_process";
import fs from "node:fs";
import type { Logger } from "../logging/logger";
import { ADE_DIR_NAMES } from "../../../shared/adeDirNames";
import { DELETING_TRASH_NAME } from "../shared/deletingTrash";
import { signalProcessGroup } from "../shared/childProcessTree";
import { killWindowsProcessTreeAsync } from "../shared/processExecution";
import { processIsAlive, terminateOrphanProcess } from "../shared/processOrphans";
import { sweepStaleAcpScratchDirs } from "../chat/acpHost/acpScratchDirs";
import {
  buildProtectedPidSet,
  isDaexHostProcessCommand,
  listSystemProcesses,
  type SystemProcessInfo,
} from "./laneFolderProcessReaper";

/**
 * Safe, cross-platform orphan process sweeper for the DAEX brain and desktop.
 *
 * Only terminates processes with unambiguous proof of abandonment:
 *   1. `dead_agent_tmp`: `ade-agent-tmp/<ownerPid>-<provider>-<hex>` whose owning
 *      ADE/DAEX PID is dead (e.g., headless Chrome or ACP helper processes).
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

const DEFAULT_SWEEP_GRACE_MS = 600;
const AGENT_TMP_OWNER_RE = /(?:^|[/\\])ade-agent-tmp[/\\](\d+)-[a-z0-9]+-[0-9a-f]+(?:[/\\]|$|\s|["'])/i;
const TEST_HOME_RE = /((?:[A-Za-z]:)?[^\s"'=]*[/\\]ade-test-home-[A-Za-z0-9_-]+)/;
const LIVE_TEST_RUNNER_RE = /(?:^|[/\\\s"'])(?:vitest|jest|mocha|playwright)(?:\.m?js|\.cjs|\.cmd|\.exe)?(?:\s|$|["'])/i;
const IDB_COMPANION_RE = /(?:^|[/\\\s"'])idb_companion(?:\s|$|["'])/;
const IDB_UDID_RE = /--udid(?:=|\s+)([0-9A-Fa-f-]{8,})/;
const CODEX_EXEC_RE = /(?:node_modules[/\\]\.bin[/\\]codex\s+exec\b|[/\\]codex(?:\.exe)?(?:\s+|[/\\]codex\s+)exec\b)/i;

function isLinuxUserSubreaperCommand(command: string): boolean {
  return /(?:^|\/)systemd\s+--user\b/.test(command);
}

/**
 * Extracts a lane worktree root path from a cwd or command string if it points
 * into `<root>/.ade/worktrees/<entry>` or `<root>/.daex/worktrees/<entry>`.
 */
export function extractWorktreeRoot(
  text: string,
  options: { isFullPath?: boolean } = {},
): { root: string; entryName: string; isDeletingTrash: boolean } | null {
  if (!text) return null;
  const normalized = text.replace(/\\/g, "/").replace(/\s+\(deleted\)$/, "");
  for (const dirName of ADE_DIR_NAMES) {
    const marker = `/${dirName}/worktrees/`;
    const idx = normalized.indexOf(marker);
    if (idx < 0) continue;
    let start = 0;
    if (!options.isFullPath) {
      // Walk back to the start of the path token (quote, `=`, `,`, etc.).
      // Prefer a leading slash/drive-root after delimiter while keeping paths
      // with spaces intact when quoted.
      start = idx;
      const before = normalized.slice(0, idx);
      const lastQuote = Math.max(before.lastIndexOf("\""), before.lastIndexOf("'"));
      if (lastQuote >= 0 && lastQuote < idx) {
        start = lastQuote + 1;
      } else {
        while (start > 0 && !/[\s"'=,:]/.test(normalized[start - 1]!)) {
          start -= 1;
        }
        // Preserve Windows drive letter `C:/...`
        if (start >= 2 && normalized[start - 1] === ":" && /[A-Za-z]/.test(normalized[start - 2] ?? "")) {
          start -= 2;
        }
      }
    }
    const afterMarker = normalized.slice(idx + marker.length);
    const entryMatch = options.isFullPath
      ? /^([^/]+)/.exec(afterMarker)
      : /^([^/\s"'=,:;]+)/.exec(afterMarker);
    if (!entryMatch) continue;
    const entryName = entryMatch[1]!;
    const root = `${normalized.slice(start, idx)}${marker}${entryName}`;
    return {
      root,
      entryName,
      isDeletingTrash: DELETING_TRASH_NAME.test(entryName),
    };
  }
  return null;
}

function isParentOrphaned(
  row: SystemProcessInfo,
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

  const subreaperPids = new Set<number>([1]);
  if (platform === "linux") {
    for (const row of rows) {
      if (currentUid !== null && row.uid !== undefined && row.uid !== currentUid) continue;
      if (isLinuxUserSubreaperCommand(row.command)) subreaperPids.add(row.pid);
    }
  }

  const anyLiveTestRunner = rows.some((row) =>
    row.pid !== selfPid
    && !protectedPids.has(row.pid)
    && LIVE_TEST_RUNNER_RE.test(row.command),
  );

  const candidates: BrainOrphanCandidate[] = [];
  for (const row of rows) {
    if (row.pid <= 1 || protectedPids.has(row.pid)) continue;
    if (currentUid !== null && row.uid !== undefined && row.uid !== currentUid) continue;
    if (isDaexHostProcessCommand(row.command)) continue;

    const cleanCwd = row.cwd ? row.cwd.replace(/\s+\(deleted\)$/, "") : null;
    const searchBlob = cleanCwd ? `${row.command} ${cleanCwd}` : row.command;

    // 1. Dead-owner `ade-agent-tmp/<ownerPid>-<provider>-<hex>` (unambiguous on all OSes).
    const tmpMatch = AGENT_TMP_OWNER_RE.exec(searchBlob);
    if (tmpMatch) {
      const ownerPid = Number.parseInt(tmpMatch[1]!, 10);
      if (Number.isInteger(ownerPid) && ownerPid > 1 && ownerPid !== selfPid && !isAlive(ownerPid)) {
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

    const parentOrphaned = isParentOrphaned(row, platform, subreaperPids, alivePids, isAlive);
    if (!parentOrphaned) continue;

    // 2. Reparented / dead-parent process inside a `.ade-deleting-*` or deleted lane worktree.
    const cwdWorktree = cleanCwd ? extractWorktreeRoot(cleanCwd, { isFullPath: true }) : null;
    const cmdWorktree = extractWorktreeRoot(row.command);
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
      if (deletedCwdFlag || !pathExists(worktree.root)) {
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
    const cwdTestHomeMatch = cleanCwd ? /^(.*[/\\]ade-test-home-[A-Za-z0-9_-]+)(?:[/\\]|$)/.exec(cleanCwd) : null;
    const testHomeMatch = cwdTestHomeMatch ?? TEST_HOME_RE.exec(row.command);
    if (testHomeMatch) {
      const testHomePath = testHomeMatch[1]!;
      const testHomeGone = !pathExists(testHomePath);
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
  return await new Promise((resolve) => {
    execFile(
      "xcrun",
      ["simctl", "list", "devices", "booted", "--json"],
      { encoding: "utf8", timeout: 5_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as { devices?: Record<string, Array<{ udid?: string; state?: string }>> };
          const udids = new Set<string>();
          for (const list of Object.values(parsed.devices ?? {})) {
            for (const dev of list ?? []) {
              if (dev.state === "Booted" && typeof dev.udid === "string" && dev.udid) {
                udids.add(dev.udid);
                udids.add(dev.udid.toUpperCase());
              }
            }
          }
          resolve(udids);
        } catch {
          resolve(null);
        }
      },
    );
  });
}

function killQuietly(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Already exited or not permitted.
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
    ? await (deps.readBootedSimulatorUdids ?? (() => defaultReadBootedSimulatorUdids(platform)))().catch(() => null)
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

  const protectedPids = buildProtectedPidSet(rows, selfPid);
  const unsafeGroups = new Set<number>();
  for (const row of rows) {
    if (row.pgid > 1 && (protectedPids.has(row.pid) || isDaexHostProcessCommand(row.command))) {
      unsafeGroups.add(row.pgid);
    }
  }

  const waitMs = deps.waitMs ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const kill = deps.kill ?? killQuietly;
  const killTree = deps.killTree ?? ((pid: number) => killWindowsProcessTreeAsync(pid));

  const stoppedPids: number[] = [];
  const failedPids: number[] = [];
  const skippedPids: number[] = [];
  const signaledGroups = new Set<number>();

  const ordered = [...candidates].sort((a, b) => {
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
    const confirmStillOrphan = async (): Promise<boolean> => {
      try {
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
      } catch {
        return false;
      }
    };
    const outcome = await terminateOrphanProcess(target.pid, {
      platform,
      graceMs,
      isAlive,
      waitMs,
      confirm: confirmStillOrphan,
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
      deps.logger?.info("brain_orphan_sweeper.process_stopped", {
        pid: target.pid,
        ppid: target.ppid,
        pgid: target.pgid,
        reason: target.reason,
        detail: target.detail,
        command: target.command.slice(0, 240),
      });
    } else if (outcome === "skipped") {
      skippedPids.push(target.pid);
    } else {
      failedPids.push(target.pid);
      deps.logger?.warn("brain_orphan_sweeper.process_survived", {
        pid: target.pid,
        ppid: target.ppid,
        reason: target.reason,
        detail: target.detail,
      });
    }
  }

  let staleScratchDirsRemoved = 0;
  try {
    staleScratchDirsRemoved = await (deps.sweepScratchDirs ?? sweepStaleAcpScratchDirs)();
  } catch {
    // Best-effort cleanup of stale scratch dirs after reaping their processes.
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
