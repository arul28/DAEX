import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Logger } from "../logging/logger";
import { refreshNewWorktreeIndexSoon, resolveGitCommit, runGit } from "../git/git";
import { nonAsarFs } from "../shared/nonAsarFs";
import { execFileOffThread } from "../shared/offThreadSpawn";
import { isPathInside, pathsEqual } from "../shared/pathCompare";
import { writeFileAtomic } from "../state/durableFile";
import type { EffectiveProjectConfig, LaneHotSparesConfig } from "../../../shared/types/config";
import {
  buildDepTreeManifest,
  computeLockfileHashes,
  normalizeDepRootRelPath,
  scanDepTreeSafety,
  verifyDepTreeManifest,
  type DepTreeManifest,
} from "./depTreeManifest";
import { patchGitIndexStats } from "./gitIndexStatPatcher";
import {
  checkHotSpareEligibility,
  isHotSpareEnvDisabled,
  type HotSpareEligibilityResult,
} from "./hotSpareEligibility";
import { findOwnWorktreeRecord, removeLaneTrashInBackground } from "./laneFolderRemoval";

/**
 * Hot-spare local lane pool, atomic multi-process claimer, and integrity-gated
 * background lane recycler.
 *
 * Parked spares live strictly under `<worktreesDir>/.spare-pool/slots/<slotId>`
 * with detached HEAD and a `<commonGitDir>/worktrees/<adminId>/locked` file so
 * `git worktree prune` never drops them and `laneService` never adopts them.
 */

export const HOT_SPARE_POOL_DIR_NAME = ".spare-pool";

export const DEFAULT_HOT_SPARE_TARGET_COUNT = 1;
export const DEFAULT_HOT_SPARE_MAX_IDLE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const DEFAULT_HOT_SPARE_MIN_FREE_DISK_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB
const STALE_CLAIM_LOCK_MS = 5 * 60 * 1000;
const MAINTENANCE_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
const WINDOWS_RENAME_INITIAL_DELAY_MS = 25;
const WINDOWS_RENAME_MAX_DELAY_MS = 500;
const WINDOWS_RENAME_MAX_TOTAL_MS = 2_000;
const SPARE_LOCK_REASON = "DAEX hot spare pool\n";
const SPARE_RECYCLE_LOCK_REASON = "DAEX hot spare pool (recycling)\n";

export type HotSpareClaimStep =
  | "validate_target"
  | "move_folder"
  | "rewire_git_admin"
  | "advance_branch"
  | "post_advance_refresh";

export type SpareSlotMeta = {
  version: 1;
  slotId: string;
  state: "warming" | "ready" | "recycling";
  baseSha: string;
  createdAt: string;
  lastUsedAt: string;
  gitWorktreeId: string;
  depRoots: string[];
  lockfileHashes: Record<string, string>;
  depManifestFile?: string;
};

export type LaneSpareProvenance = {
  version: 1;
  laneId: string;
  worktreePath: string;
  claimedFromSpare: boolean;
  claimedAt: string;
  depRoots: string[];
  lockfileHashes: Record<string, string>;
  depManifestFile?: string;
};

type ClaimLockPayload = {
  pid: number;
  claimedAt: string;
  laneId: string;
  targetWorktreePath: string;
};

export type ClaimSpareArgs = {
  laneId: string;
  branchRef: string;
  startPoint: string;
  targetWorktreePath: string;
  branchPreexisted: boolean;
  signal?: AbortSignal;
  /** Test-only fault-injection hook invoked before each claim step. */
  onClaimStep?: (step: HotSpareClaimStep) => void | Promise<void>;
};

export type ClaimSpareResult =
  | {
      hit: true;
      slotId: string;
      claimMs: number;
      advanceMs: number;
      totalMs: number;
      baseSha: string;
      targetSha: string;
      depRoots: string[];
      lockfileHashes: Record<string, string>;
    }
  | {
      hit: false;
      fallbackReason: string;
    };

export type WarmSpareOptions = {
  /** Explicit commit SHA to warm at (defaults to origin/<defaultBaseRef>, <defaultBaseRef>, or HEAD). */
  baseSha?: string;
  /** Optional source root + relative dep roots to safety-scan and CoW-clone into the spare. */
  depSourceRoot?: string;
  depRootsToClone?: string[];
  /**
   * Optional POSIX CoW clone source: clones `cloneFromWorktree.root` + patches
   * `.git/index` in strict mode before falling back to `git worktree add`.
   */
  cloneFromWorktree?: {
    root: string;
    indexPath: string;
    baseSha: string;
  };
  /** Override wait before post-warm index refresh (set 0 in unit tests). */
  racyWaitMs?: number;
};

export type WarmSpareResult =
  | {
      warmed: true;
      slotId: string;
      baseSha: string;
      durationMs: number;
      method: "worktree-add" | "cow-clone-patched";
      depRoots: string[];
    }
  | {
      warmed: false;
      reason: string;
    };

export type RecycleLaneArgs = {
  laneId: string;
  trashPath: string;
  /** Fallback off-process remover invoked whenever recycling is skipped or rejected. */
  fallbackRemove: (trashPath: string) => void;
  /** Override wait before post-recycle index refresh (set 0 in unit tests). */
  racyWaitMs?: number;
};

export type RecycleLaneResult =
  | {
      recycled: true;
      slotId: string;
      baseSha: string;
      durationMs: number;
      depRoots: string[];
    }
  | {
      recycled: false;
      reason: string;
    };

export type HotSparePoolConfig = {
  enabled?: boolean;
  targetCount?: number;
  maxIdleMs?: number;
  minFreeDiskBytes?: number;
};

export type HotSparePoolStatus = {
  enabled: boolean;
  eligible: boolean;
  ineligibleReason: string | null;
  targetCount: number;
  readyCount: number;
  warming: boolean;
  recycling: boolean;
  freeDiskBytes: number | null;
  minFreeDiskBytes: number;
  slots: Array<{
    slotId: string;
    state: SpareSlotMeta["state"];
    baseSha: string;
    createdAt: string;
    lastUsedAt: string;
    depRoots: string[];
  }>;
};

export type CreateLaneHotSparePoolDeps = {
  projectRoot: string;
  worktreesDir: string;
  defaultBaseRef: string;
  logger: Logger;
  /** Dynamic config provider (reads local.yaml / settings when available). */
  getConfig?: () => HotSparePoolConfig | undefined;
  /** Optional provider for dependency roots configured via copy-paths in default template/config. */
  getConfiguredDepRoots?: () => string[];
  /** Optional lookup of currently active lane IDs for pruning stale lane-manifests. */
  listActiveLaneIds?: () => Set<string>;
  /** Override platform checks for unit tests. */
  platform?: NodeJS.Platform;
  /** Override rename implementation for unit tests (e.g. simulating Windows EPERM). */
  renameSyncFn?: (src: string, dst: string) => void;
  /** Override async sleep for unit tests (avoids wall-clock sleeps in tests). */
  sleepFn?: (ms: number) => Promise<void>;
  /** Override free disk check for unit tests. */
  getFreeDiskBytesFn?: (dirPath: string) => Promise<number | null>;
  /** Override racy-index wait in ms (default: wait past checkout second). */
  defaultRacyWaitMs?: number | "auto";
};

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function gitPathSlash(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

function safeRealpathSync(filePath: string): string {
  try {
    return fs.realpathSync.native(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

/**
 * True if `candidatePath` is `.spare-pool` itself or any path nested inside it
 * under either the raw or canonical spelling of `worktreesDir`.
 */
export function isPathInsideHotSparePool(
  candidatePath: string,
  worktreesDir: string,
  canonicalWorktreesDir?: string,
): boolean {
  const normCandidate = path.resolve(candidatePath);
  const canonCandidate = safeRealpathSync(normCandidate);
  const poolRoots = Array.from(
    new Set(
      [
        path.join(path.resolve(worktreesDir), HOT_SPARE_POOL_DIR_NAME),
        canonicalWorktreesDir
          ? path.join(path.resolve(canonicalWorktreesDir), HOT_SPARE_POOL_DIR_NAME)
          : path.join(safeRealpathSync(worktreesDir), HOT_SPARE_POOL_DIR_NAME),
      ].map((p) => path.resolve(p)),
    ),
  );

  for (const poolRoot of poolRoots) {
    if (
      pathsEqual(normCandidate, poolRoot) ||
      pathsEqual(canonCandidate, poolRoot) ||
      isPathInside(normCandidate, poolRoot) ||
      isPathInside(canonCandidate, poolRoot)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Windows-Hidden-file-safe `.git` pointer writer.
 *
 * Git for Windows sets the Hidden attribute on worktree `.git` files
 * (`core.hideDotFiles = dotGitOnly`), causing `fs.writeFileSync` (O_CREAT|O_TRUNC)
 * to fail with EPERM. Opening with `'r+'`, calling `ftruncateSync(fd, 0)`, and
 * writing at offset 0 succeeds cleanly on Hidden files across all platforms.
 */
export function writeDotGitFileSafe(dotGitPath: string, content: string): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(dotGitPath, "r+");
    fs.ftruncateSync(fd, 0);
    const bytes = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < bytes.length) {
      offset += fs.writeSync(fd, bytes, offset, bytes.length - offset, offset);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      fs.writeFileSync(dotGitPath, content, "utf8");
      return;
    }
    throw error;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

function isRetryableWindowsRenameError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

/**
 * Rename `src` to `dst` using atomic `fs.renameSync` (NEVER PowerShell
 * `Move-Item`). On Windows, retries transient `EPERM`/`EBUSY`/`EACCES` with
 * exponential backoff (25 ms -> 500 ms, capped at 2 s total).
 */
export async function renameWithWindowsRetry(
  src: string,
  dst: string,
  options: {
    platform?: NodeJS.Platform;
    maxTotalMs?: number;
    initialDelayMs?: number;
    maxDelayMs?: number;
    renameSyncFn?: (s: string, d: string) => void;
    sleepFn?: (ms: number) => Promise<void>;
  } = {},
): Promise<void> {
  const isWin = (options.platform ?? process.platform) === "win32";
  const renameFn = options.renameSyncFn ?? fs.renameSync;
  const sleepFn = options.sleepFn ?? defaultSleep;
  const maxTotalMs = options.maxTotalMs ?? WINDOWS_RENAME_MAX_TOTAL_MS;
  const maxDelayMs = options.maxDelayMs ?? WINDOWS_RENAME_MAX_DELAY_MS;
  let delayMs = options.initialDelayMs ?? WINDOWS_RENAME_INITIAL_DELAY_MS;
  let elapsedMs = 0;

  for (;;) {
    try {
      renameFn(src, dst);
      return;
    } catch (error) {
      if (!isWin || !isRetryableWindowsRenameError(error)) {
        throw error;
      }
      if (elapsedMs >= maxTotalMs) {
        throw error;
      }
      const waitMs = Math.min(delayMs, maxTotalMs - elapsedMs);
      await sleepFn(waitMs);
      elapsedMs += waitMs;
      delayMs = Math.min(delayMs * 2, maxDelayMs);
    }
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

function acquireExclusiveLockFile(
  lockPath: string,
  payload: Record<string, unknown>,
  platform: NodeJS.Platform = process.platform,
): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(lockPath, "wx");
    fs.writeSync(fd, JSON.stringify(payload));
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    // On Windows, a concurrent `open(lockPath, "wx")` against a delete-pending
    // lock name can report EBUSY/EPERM/EACCES instead of EEXIST.
    if (code === "EEXIST" || (platform === "win32" && (code === "EBUSY" || code === "EPERM" || code === "EACCES"))) {
      return false;
    }
    throw error;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function isLockFileStale(lockPath: string, maxAgeMs: number): boolean {
  try {
    const stat = fs.statSync(lockPath);
    if (Date.now() - stat.mtimeMs > maxAgeMs) return true;
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as { pid?: unknown; claimedAt?: unknown };
    if (typeof parsed.pid === "number" && !isPidAlive(parsed.pid)) {
      return true;
    }
    if (typeof parsed.claimedAt === "string") {
      const ts = Date.parse(parsed.claimedAt);
      if (Number.isFinite(ts) && Date.now() - ts > maxAgeMs) return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function defaultGetFreeDiskBytes(dirPath: string): Promise<number | null> {
  try {
    let probeDir = dirPath;
    while (!fs.existsSync(probeDir)) {
      const parent = path.dirname(probeDir);
      if (parent === probeDir) break;
      probeDir = parent;
    }
    const stat = await fs.promises.statfs(probeDir);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return null;
  }
}

async function stopWorktreeFsmonitorBestEffort(worktreePath: string, platform: NodeJS.Platform): Promise<void> {
  if (platform !== "win32") return;
  if (!fs.existsSync(worktreePath)) return;
  try {
    await runGit(["-c", "core.fsmonitor=false", "fsmonitor--daemon", "stop"], {
      cwd: worktreePath,
      timeoutMs: 3_000,
    });
  } catch {
    // Best-effort: daemon may not be running.
  }
}

function readJsonFileSafe<T>(filePath: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

function isAlreadyExistsBranchError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /branch named ['"].+['"] already exists/i.test(msg);
}

function lockfileHashesMatch(
  expected: Record<string, string>,
  actual: Record<string, string>,
): boolean {
  const expectedKeys = Object.keys(expected);
  const actualKeys = Object.keys(actual);
  if (expectedKeys.length === 0 || expectedKeys.length !== actualKeys.length) return false;
  for (const key of expectedKeys) {
    if (expected[key] !== actual[key]) return false;
  }
  return true;
}

async function cloneEntryPreservingSymlinks(srcPath: string, dstPath: string): Promise<void> {
  const stat = await nonAsarFs.promises.lstat(srcPath);
  if (stat.isSymbolicLink()) {
    const linkTarget = await nonAsarFs.promises.readlink(srcPath);
    await nonAsarFs.promises.symlink(linkTarget, dstPath);
    return;
  }
  if (stat.isDirectory()) {
    await nonAsarFs.promises.mkdir(dstPath, { recursive: true });
    for (const entry of await nonAsarFs.promises.readdir(srcPath)) {
      await cloneEntryPreservingSymlinks(path.join(srcPath, entry), path.join(dstPath, entry));
    }
    return;
  }
  await nonAsarFs.promises.copyFile(srcPath, dstPath, fs.constants.COPYFILE_FICLONE);
  if (process.platform !== "win32") {
    await nonAsarFs.promises.chmod(dstPath, stat.mode & 0o777);
  }
}

async function cloneWorktreeTreeCow(srcRoot: string, dstRoot: string, platform: NodeJS.Platform): Promise<void> {
  await nonAsarFs.promises.mkdir(dstRoot, { recursive: true });
  const entries = await nonAsarFs.promises.readdir(srcRoot);
  for (const entry of entries) {
    if (entry === ".git" || entry === ".ade") continue;
    const srcEntry = path.join(srcRoot, entry);
    const dstEntry = path.join(dstRoot, entry);
    if (platform === "darwin") {
      const res = await execFileOffThread("/bin/cp", ["-cRp", srcEntry, dstEntry], {
        timeoutMs: 120_000,
      });
      if (res.exitCode === 0) continue;
    }
    await cloneEntryPreservingSymlinks(srcEntry, dstEntry);
  }
  // Copy ONLY git-tracked files under `.ade/` (e.g. `.ade/.gitignore`,
  // `.ade/config.yaml`) so tracked files stay clean while local runtime state
  // (`.ade/worktrees/`, `.ade/ade.db`, `.ade/local.yaml`) is never cloned.
  if (fs.existsSync(path.join(srcRoot, ".ade"))) {
    const trackedAde = await runGit(["ls-files", "-z", "--", ".ade"], {
      cwd: srcRoot,
      timeoutMs: 10_000,
    });
    if (trackedAde.exitCode === 0) {
      for (const rel of trackedAde.stdout.split("\0")) {
        if (!rel) continue;
        const srcFile = path.join(srcRoot, ...rel.split("/"));
        const dstFile = path.join(dstRoot, ...rel.split("/"));
        await nonAsarFs.promises.mkdir(path.dirname(dstFile), { recursive: true });
        await cloneEntryPreservingSymlinks(srcFile, dstFile);
      }
    }
  }
}

export function createLaneHotSparePool(deps: CreateLaneHotSparePoolDeps) {
  const {
    projectRoot,
    worktreesDir,
    defaultBaseRef,
    logger,
    getConfig,
    getConfiguredDepRoots,
    listActiveLaneIds,
    platform = process.platform,
    renameSyncFn = fs.renameSync,
    sleepFn = defaultSleep,
    getFreeDiskBytesFn = defaultGetFreeDiskBytes,
    defaultRacyWaitMs = "auto",
  } = deps;

  const poolRoot = path.join(path.resolve(worktreesDir), HOT_SPARE_POOL_DIR_NAME);
  const slotsDir = path.join(poolRoot, "slots");
  const manifestsDir = path.join(poolRoot, "manifests");
  const laneManifestsDir = path.join(poolRoot, "lane-manifests");
  const quarantineDir = path.join(poolRoot, "quarantine");
  const recycleIndexDir = path.join(poolRoot, "recycle-index");
  const warmLockPath = path.join(poolRoot, "warm.lock");

  let warmingInFlight: Promise<WarmSpareResult> | null = null;
  let recyclingCount = 0;
  let stopped = false;
  let maintenanceTimer: NodeJS.Timeout | null = null;

  const effectiveConfig = (): Required<HotSparePoolConfig> => {
    const cfg = getConfig?.();
    const envDisabled = isHotSpareEnvDisabled();
    const enabled = !envDisabled && cfg?.enabled !== false;
    const rawTarget = cfg?.targetCount ?? DEFAULT_HOT_SPARE_TARGET_COUNT;
    const targetCount = enabled ? Math.max(0, Math.min(4, Math.floor(rawTarget))) : 0;
    const maxIdleMs = Math.max(60_000, cfg?.maxIdleMs ?? DEFAULT_HOT_SPARE_MAX_IDLE_MS);
    const minFreeDiskBytes = Math.max(0, cfg?.minFreeDiskBytes ?? DEFAULT_HOT_SPARE_MIN_FREE_DISK_BYTES);
    return { enabled: enabled && targetCount > 0, targetCount, maxIdleMs, minFreeDiskBytes };
  };

  const ensurePoolDirs = (): void => {
    fs.mkdirSync(slotsDir, { recursive: true });
    fs.mkdirSync(manifestsDir, { recursive: true });
    fs.mkdirSync(laneManifestsDir, { recursive: true });
    fs.mkdirSync(quarantineDir, { recursive: true });
    fs.mkdirSync(recycleIndexDir, { recursive: true });
  };

  const slotDirPath = (slotId: string) => path.join(slotsDir, slotId);
  const slotMetaPath = (slotId: string) => path.join(slotsDir, `${slotId}.meta.json`);
  const slotClaimLockPath = (slotId: string) => path.join(slotsDir, `${slotId}.claim.lock`);
  const slotManifestPath = (slotId: string) => path.join(manifestsDir, `${slotId}.dep-manifest.json`);
  const laneMetaPath = (laneId: string) => path.join(laneManifestsDir, `${laneId}.meta.json`);
  const laneManifestPath = (laneId: string) => path.join(laneManifestsDir, `${laneId}.dep-manifest.json`);
  const recycleIndexPath = (laneId: string) => path.join(recycleIndexDir, `${laneId}.index`);

  const quarantineAndRemoveInBackground = (dirToRemove: string, label: string): void => {
    if (!fs.existsSync(dirToRemove)) return;
    try {
      fs.mkdirSync(quarantineDir, { recursive: true });
      const target = path.join(
        quarantineDir,
        `${label}-${randomBytes(4).toString("hex")}`,
      );
      renameSyncFn(dirToRemove, target);
      removeLaneTrashInBackground(target, logger);
    } catch {
      removeLaneTrashInBackground(dirToRemove, logger);
    }
  };

  const removeGitAdminDirSafe = (commonGitDir: string, adminId: string): void => {
    if (!adminId || adminId.includes("/") || adminId.includes("\\") || adminId === "." || adminId === "..") {
      return;
    }
    const adminDir = path.join(commonGitDir, "worktrees", adminId);
    try {
      fs.rmSync(adminDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  };

  const listSlotMetas = (): SpareSlotMeta[] => {
    if (!fs.existsSync(slotsDir)) return [];
    let names: string[];
    try {
      names = fs.readdirSync(slotsDir);
    } catch {
      return [];
    }
    const metas: SpareSlotMeta[] = [];
    for (const name of names) {
      if (!name.endsWith(".meta.json")) continue;
      const meta = readJsonFileSafe<SpareSlotMeta>(path.join(slotsDir, name));
      if (meta && meta.version === 1 && typeof meta.slotId === "string") {
        metas.push(meta);
      }
    }
    return metas;
  };

  const waitPastRacySecond = async (overrideMs?: number): Promise<void> => {
    const mode = overrideMs ?? defaultRacyWaitMs;
    if (mode === 0) return;
    const waitMs = typeof mode === "number" ? mode : 1_000 - (Date.now() % 1_000) + 50;
    if (waitMs > 0) await sleepFn(waitMs);
  };

  const resolveDefaultBaseSha = async (): Promise<string | null> => {
    const candidates = [
      `refs/remotes/origin/${defaultBaseRef}`,
      `refs/heads/${defaultBaseRef}`,
      defaultBaseRef,
      "HEAD",
    ];
    for (const ref of candidates) {
      const sha = await resolveGitCommit(ref, projectRoot);
      if (sha) return sha;
    }
    return null;
  };

  const primeWorktreeIndex = async (wtPath: string, racyWaitMs?: number): Promise<void> => {
    await waitPastRacySecond(racyWaitMs);
    await runGit(["-c", "core.fsmonitor=false", "update-index", "-q", "--really-refresh"], {
      cwd: wtPath,
      timeoutMs: 60_000,
    });
    if (platform === "win32") {
      const configured = await runGit(["config", "--type=bool", "--get", "core.untrackedCache"], {
        cwd: wtPath,
        timeoutMs: 10_000,
      });
      if (!(configured.exitCode === 0 && configured.stdout.trim() === "false")) {
        const enabled = await runGit(["-c", "core.fsmonitor=false", "update-index", "--untracked-cache"], {
          cwd: wtPath,
          timeoutMs: 30_000,
        });
        if (enabled.exitCode === 0) {
          await runGit(["-c", "core.fsmonitor=false", "status", "--porcelain", "--untracked-files=normal"], {
            cwd: wtPath,
            timeoutMs: 60_000,
            env: { GIT_OPTIONAL_LOCKS: "1" },
          });
        }
      }
    }
  };

  const cloneSafeDepsIntoSlot = async (
    slotDir: string,
    sourceRoot: string,
    rawDepRoots: string[],
  ): Promise<{ depRoots: string[]; manifest: DepTreeManifest | null }> => {
    const clonedRoots: string[] = [];
    for (const raw of rawDepRoots) {
      const rel = normalizeDepRootRelPath(raw);
      if (!rel) continue;
      const srcPath = path.join(sourceRoot, ...rel.split("/"));
      if (!fs.existsSync(srcPath)) continue;
      const safety = await scanDepTreeSafety(srcPath, sourceRoot);
      if (!safety.safe) {
        logger.info("lane.hot_spare.dep_clone_skipped_unsafe", {
          depRoot: rel,
          reason: safety.reason,
          detail: safety.detail,
        });
        continue;
      }
      const dstPath = path.join(slotDir, ...rel.split("/"));
      await nonAsarFs.promises.mkdir(path.dirname(dstPath), { recursive: true });
      if (platform === "darwin") {
        const res = await execFileOffThread("/bin/cp", ["-cRp", srcPath, dstPath], {
          timeoutMs: 300_000,
        });
        if (res.exitCode !== 0) {
          await cloneEntryPreservingSymlinks(srcPath, dstPath);
        }
      } else {
        await cloneEntryPreservingSymlinks(srcPath, dstPath);
      }
      clonedRoots.push(rel);
    }
    if (clonedRoots.length === 0) {
      return { depRoots: [], manifest: null };
    }
    const manifest = await buildDepTreeManifest(slotDir, clonedRoots);
    return { depRoots: manifest.roots, manifest };
  };

  /**
   * Warm a new hot spare in `.ade/worktrees/.spare-pool/slots/<slotId>`.
   * Always safe to call in the background; serialized via in-process promise
   * and cross-process `warm.lock`.
   */
  const warmSpare = async (options: WarmSpareOptions = {}): Promise<WarmSpareResult> => {
    if (stopped) return { warmed: false, reason: "stopped" };
    if (warmingInFlight) return warmingInFlight;

    const run = (async (): Promise<WarmSpareResult> => {
      const t0 = performance.now();
      const cfg = effectiveConfig();
      if (!cfg.enabled) return { warmed: false, reason: "disabled" };

      const eligibility = await checkHotSpareEligibility(projectRoot, { enabled: cfg.enabled });
      if (!eligibility.eligible) {
        logger.info("lane.hot_spare.warm_skipped_ineligible", {
          spare_fallback_reason: eligibility.reason,
          detail: eligibility.detail,
        });
        return { warmed: false, reason: eligibility.reason };
      }

      const readySlots = listSlotMetas().filter((m) => m.state === "ready");
      if (readySlots.length >= cfg.targetCount) {
        return { warmed: false, reason: "pool-full" };
      }

      const freeBytes = await getFreeDiskBytesFn(worktreesDir);
      if (freeBytes !== null && freeBytes < cfg.minFreeDiskBytes) {
        logger.info("lane.hot_spare.warm_skipped_low_disk", {
          freeDiskBytes: freeBytes,
          minFreeDiskBytes: cfg.minFreeDiskBytes,
        });
        return { warmed: false, reason: "low-disk" };
      }

      const baseSha = options.baseSha ?? (await resolveDefaultBaseSha());
      if (!baseSha) return { warmed: false, reason: "no-base-sha" };

      ensurePoolDirs();
      if (fs.existsSync(warmLockPath) && isLockFileStale(warmLockPath, STALE_CLAIM_LOCK_MS)) {
        fs.rmSync(warmLockPath, { force: true });
      }
      if (!acquireExclusiveLockFile(warmLockPath, { pid: process.pid, startedAt: new Date().toISOString() }, platform)) {
        return { warmed: false, reason: "warm-in-progress" };
      }

      const slotId = `spare-${randomBytes(4).toString("hex")}`;
      const dir = slotDirPath(slotId);
      const metaFile = slotMetaPath(slotId);
      let adminId: string | null = null;

      try {
        let method: "worktree-add" | "cow-clone-patched" = "worktree-add";

        if (options.cloneFromWorktree && platform !== "win32") {
          // Optional APFS/CoW worktree clone + strict `.git/index` stat patcher.
          const cloneSrc = options.cloneFromWorktree;
          let clonedOk = false;
          try {
            const adminCandidate = `ade-${slotId}`;
            const adminDir = path.join(eligibility.commonGitDir, "worktrees", adminCandidate);
            await cloneWorktreeTreeCow(cloneSrc.root, dir, platform);
            fs.mkdirSync(adminDir, { recursive: true });
            adminId = adminCandidate;
            const canonDir = safeRealpathSync(dir);
            const canonAdmin = safeRealpathSync(adminDir);
            fs.writeFileSync(path.join(adminDir, "commondir"), "../..\n", "utf8");
            fs.writeFileSync(path.join(adminDir, "gitdir"), `${gitPathSlash(path.join(canonDir, ".git"))}\n`, "utf8");
            fs.writeFileSync(path.join(adminDir, "HEAD"), `${cloneSrc.baseSha}\n`, "utf8");
            fs.writeFileSync(path.join(adminDir, "locked"), SPARE_LOCK_REASON, "utf8");
            writeDotGitFileSafe(path.join(dir, ".git"), `gitdir: ${gitPathSlash(canonAdmin)}\n`);

            const patchResult = patchGitIndexStats({
              sourceIndexPath: cloneSrc.indexPath,
              targetIndexPath: path.join(adminDir, "index"),
              targetWorktreeRoot: dir,
              strictBaseRoot: cloneSrc.root,
            });
            if (patchResult.ok) {
              clonedOk = true;
              method = "cow-clone-patched";
            } else {
              logger.info("lane.hot_spare.cow_clone_rejected_strict", {
                reason: patchResult.reason,
                detail: patchResult.detail,
                entryPath: patchResult.entryPath,
              });
            }
          } catch (cloneErr) {
            logger.info("lane.hot_spare.cow_clone_failed_fallback", {
              error: cloneErr instanceof Error ? cloneErr.message : String(cloneErr),
            });
          }

          if (!clonedOk) {
            if (adminId) {
              removeGitAdminDirSafe(eligibility.commonGitDir, adminId);
              adminId = null;
            }
            quarantineAndRemoveInBackground(dir, slotId);
          }
        }

        if (method === "worktree-add") {
          const addRes = await runGit(
            ["-c", "checkout.workers=0", "-c", "core.fsmonitor=false", "worktree", "add", "--detach", dir, baseSha],
            { cwd: projectRoot, timeoutMs: 15 * 60 * 1000 },
          );
          if (addRes.exitCode !== 0) {
            throw new Error(`git worktree add --detach failed: ${(addRes.stderr || addRes.stdout).trim()}`);
          }
          const ownRecord = findOwnWorktreeRecord(dir, projectRoot);
          if (!ownRecord) {
            throw new Error("Could not locate git admin record for freshly warmed spare.");
          }
          adminId = path.basename(ownRecord);
          fs.writeFileSync(path.join(ownRecord, "locked"), SPARE_LOCK_REASON, "utf8");
          await primeWorktreeIndex(dir, options.racyWaitMs);
        }

        const depSourceRoot = options.depSourceRoot ?? projectRoot;
        const depRootsToClone = options.depRootsToClone ?? getConfiguredDepRoots?.() ?? [];
        const { depRoots, manifest } = await cloneSafeDepsIntoSlot(dir, depSourceRoot, depRootsToClone);
        let depManifestFile: string | undefined;
        let lockfileHashes: Record<string, string> = {};
        if (manifest) {
          depManifestFile = `${slotId}.dep-manifest.json`;
          writeFileAtomic(slotManifestPath(slotId), JSON.stringify(manifest));
          lockfileHashes = manifest.lockfileHashes;
        }

        const nowIso = new Date().toISOString();
        const meta: SpareSlotMeta = {
          version: 1,
          slotId,
          state: "ready",
          baseSha,
          createdAt: nowIso,
          lastUsedAt: nowIso,
          gitWorktreeId: adminId!,
          depRoots,
          lockfileHashes,
          ...(depManifestFile ? { depManifestFile } : {}),
        };
        writeFileAtomic(metaFile, JSON.stringify(meta, null, 2));

        const durationMs = Math.round((performance.now() - t0) * 100) / 100;
        logger.info("lane.hot_spare.warmed", {
          slotId,
          baseSha,
          method,
          durationMs,
          depRootsCount: depRoots.length,
        });
        return { warmed: true, slotId, baseSha, durationMs, method, depRoots };
      } catch (error) {
        if (adminId) removeGitAdminDirSafe(eligibility.commonGitDir, adminId);
        quarantineAndRemoveInBackground(dir, slotId);
        fs.rmSync(metaFile, { force: true });
        fs.rmSync(slotManifestPath(slotId), { force: true });
        logger.warn("lane.hot_spare.warm_failed", {
          slotId,
          error: error instanceof Error ? error.message : String(error),
        });
        return { warmed: false, reason: error instanceof Error ? error.message : String(error) };
      } finally {
        fs.rmSync(warmLockPath, { force: true });
      }
    })().finally(() => {
      warmingInFlight = null;
    });

    warmingInFlight = run;
    return run;
  };

  const ensureWarmSpareInBackground = (options?: WarmSpareOptions): void => {
    if (stopped) return;
    const cfg = effectiveConfig();
    if (!cfg.enabled) return;
    void warmSpare(options).catch((error) => {
      logger.warn("lane.hot_spare.background_warm_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };

  /**
   * Atomically claim a ready spare, move & rewire it to `targetWorktreePath`,
   * advance to `startPoint` on new branch `branchRef`, and refresh racy index.
   *
   * On any failure at any step, performs full atomic rollback (removing any
   * staged admin dir, quarantining broken slot, removing newly created branch)
   * and returns `{ hit: false, fallbackReason }` so the caller transparently
   * falls back to stock `git worktree add`.
   */
  const claimSpare = async (args: ClaimSpareArgs): Promise<ClaimSpareResult> => {
    const totalT0 = performance.now();
    const cfg = effectiveConfig();
    if (!cfg.enabled) {
      return { hit: false, fallbackReason: "disabled" };
    }

    const readyMetas = listSlotMetas().filter((m) => m.state === "ready");
    if (readyMetas.length === 0) {
      logger.info("lane.hot_spare.claim_miss", {
        spare_pool_hit: false,
        spare_fallback_reason: "pool-empty",
      });
      return { hit: false, fallbackReason: "pool-empty" };
    }

    const eligibility = await checkHotSpareEligibility(projectRoot, { enabled: cfg.enabled });
    if (!eligibility.eligible) {
      logger.info("lane.hot_spare.claim_fallback", {
        spare_pool_hit: false,
        spare_fallback_reason: eligibility.reason,
        detail: eligibility.detail,
      });
      return { hit: false, fallbackReason: eligibility.reason };
    }

    const targetSha = await resolveGitCommit(args.startPoint, projectRoot);
    if (!targetSha) {
      logger.info("lane.hot_spare.claim_fallback", {
        spare_pool_hit: false,
        spare_fallback_reason: "unresolved-start-point",
      });
      return { hit: false, fallbackReason: "unresolved-start-point" };
    }

    // Prefer a spare already sitting at targetSha, then newest.
    readyMetas.sort((a, b) => {
      const aExact = a.baseSha === targetSha ? 1 : 0;
      const bExact = b.baseSha === targetSha ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;
      return b.lastUsedAt.localeCompare(a.lastUsedAt);
    });

    let lastFailureReason = "all-slots-contended";

    for (const candidate of readyMetas) {
      const { slotId } = candidate;
      const lockPath = slotClaimLockPath(slotId);
      const claimPayload: ClaimLockPayload = {
        pid: process.pid,
        claimedAt: new Date().toISOString(),
        laneId: args.laneId,
        targetWorktreePath: args.targetWorktreePath,
      };
      if (!acquireExclusiveLockFile(lockPath, claimPayload, platform)) {
        // Another concurrent process/caller atomically claimed this slot.
        continue;
      }

      const dir = slotDirPath(slotId);
      const metaFile = slotMetaPath(slotId);
      const freshMeta = readJsonFileSafe<SpareSlotMeta>(metaFile);
      const oldAdminDir = freshMeta
        ? path.join(eligibility.commonGitDir, "worktrees", freshMeta.gitWorktreeId)
        : null;

      if (!freshMeta || freshMeta.state !== "ready" || !fs.existsSync(dir) || !oldAdminDir || !fs.existsSync(oldAdminDir)) {
        // Stale or half-removed slot: clean up and try next slot.
        if (freshMeta) removeGitAdminDirSafe(eligibility.commonGitDir, freshMeta.gitWorktreeId);
        quarantineAndRemoveInBackground(dir, slotId);
        fs.rmSync(metaFile, { force: true });
        fs.rmSync(lockPath, { force: true });
        lastFailureReason = "slot-corrupted";
        continue;
      }

      let movedFolder = false;
      let movedAdmin = false;
      let newAdminId: string | null = null;
      let newAdminDir: string | null = null;

      try {
        const claimT0 = performance.now();

        // Step A: validate target
        await args.onClaimStep?.("validate_target");
        if (args.signal?.aborted) {
          throw new Error("Lane creation aborted.");
        }
        if (fs.existsSync(args.targetWorktreePath)) {
          throw new Error(`Target worktree path already exists: ${args.targetWorktreePath}`);
        }
        fs.mkdirSync(path.dirname(args.targetWorktreePath), { recursive: true });

        // Step B: stop any fsmonitor daemon on Windows before moving
        await stopWorktreeFsmonitorBestEffort(dir, platform);

        // Step C: atomic folder move (NEVER PowerShell Move-Item)
        await args.onClaimStep?.("move_folder");
        await renameWithWindowsRetry(dir, args.targetWorktreePath, {
          platform,
          renameSyncFn,
          sleepFn,
        });
        movedFolder = true;

        // Step D: rewire `.git/worktrees/<newAdminId>` and `<target>/.git`
        await args.onClaimStep?.("rewire_git_admin");
        const canonicalTarget = safeRealpathSync(args.targetWorktreePath);
        const canonicalCommonGitDir = safeRealpathSync(eligibility.commonGitDir);
        const worktreesAdminRoot = path.join(canonicalCommonGitDir, "worktrees");

        const baseAdminName = path.basename(canonicalTarget);
        let chosenAdminName = baseAdminName;
        if (fs.existsSync(path.join(worktreesAdminRoot, chosenAdminName))) {
          chosenAdminName = `${baseAdminName}-${randomBytes(3).toString("hex")}`;
        }
        newAdminId = chosenAdminName;
        newAdminDir = path.join(worktreesAdminRoot, newAdminId);

        await renameWithWindowsRetry(oldAdminDir, newAdminDir, {
          platform,
          renameSyncFn,
          sleepFn,
        });
        movedAdmin = true;

        // Unlock the worktree now that it belongs to a live lane.
        fs.rmSync(path.join(newAdminDir, "locked"), { force: true });

        const canonicalNewAdmin = safeRealpathSync(newAdminDir);
        const targetDotGitPath = path.join(canonicalTarget, ".git");
        fs.writeFileSync(
          path.join(canonicalNewAdmin, "gitdir"),
          `${gitPathSlash(targetDotGitPath)}\n`,
          "utf8",
        );
        writeDotGitFileSafe(targetDotGitPath, `gitdir: ${gitPathSlash(canonicalNewAdmin)}\n`);

        const verifiedRecord = findOwnWorktreeRecord(canonicalTarget, projectRoot);
        if (!verifiedRecord || !pathsEqual(safeRealpathSync(verifiedRecord), canonicalNewAdmin)) {
          throw new Error("Rewired worktree admin record verification failed.");
        }

        const claimMs = Math.round((performance.now() - claimT0) * 100) / 100;

        // Step E: create branch and advance to targetSha
        await args.onClaimStep?.("advance_branch");
        if (args.signal?.aborted) {
          throw new Error("Lane creation aborted.");
        }
        const advanceT0 = performance.now();
        const checkoutRes = await runGit(
          [
            "-c",
            "checkout.workers=0",
            "-c",
            "core.fsmonitor=false",
            "checkout",
            "-b",
            args.branchRef,
            targetSha,
          ],
          {
            cwd: canonicalTarget,
            timeoutMs: 15 * 60 * 1000,
            ...(args.signal ? { signal: args.signal } : {}),
          },
        );
        if (checkoutRes.exitCode !== 0) {
          const errText = (checkoutRes.stderr || checkoutRes.stdout).trim();
          throw new Error(`git checkout -b ${args.branchRef} failed: ${errText}`);
        }
        const advanceMs = Math.round((performance.now() - advanceT0) * 100) / 100;

        // Step F: post-advance racy-index refresh
        await args.onClaimStep?.("post_advance_refresh");
        if (freshMeta.baseSha !== targetSha) {
          await runGit(["-c", "core.fsmonitor=false", "update-index", "-q", "--refresh"], {
            cwd: canonicalTarget,
            timeoutMs: 60_000,
          });
          refreshNewWorktreeIndexSoon(canonicalTarget);
        } else {
          // If the spare was warmed within the same second, schedule a refresh.
          const warmedAgeMs = Date.now() - Date.parse(freshMeta.lastUsedAt);
          if (!Number.isFinite(warmedAgeMs) || warmedAgeMs < 1_200) {
            refreshNewWorktreeIndexSoon(canonicalTarget);
          }
        }

        // Step G: transfer dep manifest & record lane spare provenance
        ensurePoolDirs();
        let laneManifestFileName: string | undefined;
        if (freshMeta.depManifestFile) {
          const srcManifest = path.join(manifestsDir, freshMeta.depManifestFile);
          if (fs.existsSync(srcManifest)) {
            laneManifestFileName = `${args.laneId}.dep-manifest.json`;
            try {
              renameSyncFn(srcManifest, laneManifestPath(args.laneId));
            } catch {
              fs.copyFileSync(srcManifest, laneManifestPath(args.laneId));
              fs.rmSync(srcManifest, { force: true });
            }
          }
        }

        const provenance: LaneSpareProvenance = {
          version: 1,
          laneId: args.laneId,
          worktreePath: canonicalTarget,
          claimedFromSpare: true,
          claimedAt: new Date().toISOString(),
          depRoots: freshMeta.depRoots,
          lockfileHashes: freshMeta.lockfileHashes,
          ...(laneManifestFileName ? { depManifestFile: laneManifestFileName } : {}),
        };
        writeFileAtomic(laneMetaPath(args.laneId), JSON.stringify(provenance, null, 2));

        // Clean up consumed slot metadata & lock.
        fs.rmSync(metaFile, { force: true });
        fs.rmSync(lockPath, { force: true });

        const totalMs = Math.round((performance.now() - totalT0) * 100) / 100;
        logger.info("lane.hot_spare.claimed", {
          laneId: args.laneId,
          slotId,
          spare_pool_hit: true,
          spare_claim_ms: claimMs,
          spare_advance_ms: advanceMs,
          totalMs,
          sameSha: freshMeta.baseSha === targetSha,
          depRootsCount: freshMeta.depRoots.length,
        });

        return {
          hit: true,
          slotId,
          claimMs,
          advanceMs,
          totalMs,
          baseSha: freshMeta.baseSha,
          targetSha,
          depRoots: freshMeta.depRoots,
          lockfileHashes: freshMeta.lockfileHashes,
        };
      } catch (error) {
        // FULL ATOMIC ROLLBACK: zero orphan worktree entries, zero shared admin dirs.
        if (movedAdmin && newAdminId) {
          removeGitAdminDirSafe(eligibility.commonGitDir, newAdminId);
        }
        removeGitAdminDirSafe(eligibility.commonGitDir, freshMeta.gitWorktreeId);

        if (movedFolder && fs.existsSync(args.targetWorktreePath)) {
          quarantineAndRemoveInBackground(args.targetWorktreePath, `${slotId}-target`);
        }
        if (fs.existsSync(dir)) {
          quarantineAndRemoveInBackground(dir, `${slotId}-slot`);
        }

        if (!args.branchPreexisted) {
          await runGit(["branch", "-D", args.branchRef], {
            cwd: projectRoot,
            timeoutMs: 10_000,
          }).catch(() => {});
        }

        fs.rmSync(metaFile, { force: true });
        fs.rmSync(slotManifestPath(slotId), { force: true });
        fs.rmSync(lockPath, { force: true });

        if (args.signal?.aborted) {
          throw error;
        }
        if (isAlreadyExistsBranchError(error)) {
          throw error;
        }

        lastFailureReason = error instanceof Error ? error.message : String(error);
        logger.warn("lane.hot_spare.claim_rollback", {
          laneId: args.laneId,
          slotId,
          spare_pool_hit: false,
          spare_fallback_reason: "claim-rollback",
          error: lastFailureReason,
        });
      }
    }

    logger.info("lane.hot_spare.claim_fallback", {
      laneId: args.laneId,
      spare_pool_hit: false,
      spare_fallback_reason: lastFailureReason,
    });
    return { hit: false, fallbackReason: lastFailureReason };
  };

  /**
   * Read the spare provenance for a lane (if it was claimed from a spare or
   * had a verified dependency manifest recorded).
   */
  const getLaneProvenance = (laneId: string): LaneSpareProvenance | null => {
    const meta = readJsonFileSafe<LaneSpareProvenance>(laneMetaPath(laneId));
    if (!meta || meta.version !== 1 || meta.laneId !== laneId) return null;
    return meta;
  };

  /**
   * Check whether a `copy-paths` destination (e.g. `node_modules`) inside a
   * freshly claimed spare lane is already present AND matches the target
   * commit's lockfile hashes, so `laneEnvironmentService` can skip a redundant
   * full clone/copy.
   */
  const canReuseClaimedDepRoot = async (
    laneId: string,
    worktreePath: string,
    depRelPath: string,
  ): Promise<boolean> => {
    const norm = normalizeDepRootRelPath(depRelPath);
    if (!norm) return false;
    const provenance = getLaneProvenance(laneId);
    if (!provenance || !provenance.claimedFromSpare) return false;
    if (!provenance.depRoots.includes(norm)) return false;

    const fullDepPath = path.join(worktreePath, ...norm.split("/"));
    try {
      const stat = await nonAsarFs.promises.lstat(fullDepPath);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    } catch {
      return false;
    }

    const currentHashes = await computeLockfileHashes(worktreePath, [norm]);
    // Check lockfiles relevant to this dep root (its parent dir and repo root).
    const relevantExpected: Record<string, string> = {};
    for (const key of Object.keys(currentHashes)) {
      if (key in provenance.lockfileHashes) {
        relevantExpected[key] = provenance.lockfileHashes[key]!;
      }
    }
    if (Object.keys(currentHashes).length === 0) return false;
    return lockfileHashesMatch(relevantExpected, currentHashes);
  };

  /**
   * Record a verified dependency manifest for a lane after setup completes
   * (e.g., when a cold-created lane populated `node_modules` cleanly) so that
   * it becomes eligible for integrity-verified recycling when later deleted.
   */
  const recordLaneDepManifest = async (
    laneId: string,
    worktreePath: string,
    depRoots: string[],
  ): Promise<void> => {
    const validRoots = depRoots
      .map(normalizeDepRootRelPath)
      .filter((r): r is string => Boolean(r))
      .filter((r) => {
        const p = path.join(worktreePath, ...r.split("/"));
        try {
          const st = fs.lstatSync(p);
          return !st.isSymbolicLink() && st.isDirectory();
        } catch {
          return false;
        }
      });
    if (validRoots.length === 0) return;

    ensurePoolDirs();
    const manifest = await buildDepTreeManifest(worktreePath, validRoots);
    const manifestFile = `${laneId}.dep-manifest.json`;
    writeFileAtomic(laneManifestPath(laneId), JSON.stringify(manifest));

    const existing = getLaneProvenance(laneId);
    const provenance: LaneSpareProvenance = {
      version: 1,
      laneId,
      worktreePath: safeRealpathSync(worktreePath),
      claimedFromSpare: existing?.claimedFromSpare ?? false,
      claimedAt: existing?.claimedAt ?? new Date().toISOString(),
      depRoots: manifest.roots,
      lockfileHashes: manifest.lockfileHashes,
      depManifestFile: manifestFile,
    };
    writeFileAtomic(laneMetaPath(laneId), JSON.stringify(provenance, null, 2));
  };

  /**
   * Fast (~1 ms) snapshot of a deleting lane's `.git/index` before its old
   * worktree record is removed so background recycling's `git reset --hard`
   * only touches changed files instead of rewriting the whole tree.
   */
  const captureIndexForRecycle = (laneId: string, adminDir: string | null): void => {
    if (!adminDir) return;
    const cfg = effectiveConfig();
    if (!cfg.enabled) return;
    const readyCount = listSlotMetas().filter((m) => m.state === "ready").length;
    if (readyCount + recyclingCount >= cfg.targetCount) return;
    if (!getLaneProvenance(laneId)) return;

    const srcIndex = path.join(adminDir, "index");
    if (!fs.existsSync(srcIndex)) return;
    try {
      ensurePoolDirs();
      fs.copyFileSync(srcIndex, recycleIndexPath(laneId));
    } catch {
      // Best-effort acceleration only; recycle works fine without it.
    }
  };

  const cleanupLaneRecycleArtifacts = (laneId: string): void => {
    fs.rmSync(laneMetaPath(laneId), { force: true });
    fs.rmSync(laneManifestPath(laneId), { force: true });
    fs.rmSync(recycleIndexPath(laneId), { force: true });
  };

  /**
   * Attempt to safely recycle a renamed-aside deleted lane back into
   * `.ade/worktrees/.spare-pool/`. If ANY condition or 100% integrity proof
   * fails, immediately aborts and hands `trashPath` to `fallbackRemove`.
   */
  const recycleOrRemoveTrash = async (args: RecycleLaneArgs): Promise<RecycleLaneResult> => {
    const t0 = performance.now();
    const { laneId, trashPath, fallbackRemove } = args;
    const reject = (reason: string, extra: Record<string, unknown> = {}): RecycleLaneResult => {
      cleanupLaneRecycleArtifacts(laneId);
      if (fs.existsSync(trashPath)) {
        fallbackRemove(trashPath);
      }
      logger.info("lane.hot_spare.recycle_rejected", {
        laneId,
        spare_recycle_hit: false,
        spare_recycle_reject_reason: reason,
        ...extra,
      });
      return { recycled: false, reason };
    };

    if (stopped) return reject("stopped");
    const cfg = effectiveConfig();
    if (!cfg.enabled) return reject("disabled");

    const readyCount = listSlotMetas().filter((m) => m.state === "ready").length;
    if (readyCount + recyclingCount >= cfg.targetCount) {
      return reject("pool-full");
    }

    const freeBytes = await getFreeDiskBytesFn(worktreesDir);
    if (freeBytes !== null && freeBytes < cfg.minFreeDiskBytes) {
      return reject("low-disk", { freeDiskBytes: freeBytes });
    }

    const provenance = getLaneProvenance(laneId);
    if (!provenance) {
      return reject("no-provenance");
    }

    const eligibility = await checkHotSpareEligibility(projectRoot, { enabled: cfg.enabled });
    if (!eligibility.eligible) {
      return reject(`ineligible:${eligibility.reason}`);
    }

    recyclingCount += 1;
    const newSlotId = `spare-${randomBytes(4).toString("hex")}`;
    const newSlotDir = slotDirPath(newSlotId);
    const newAdminId = `ade-${newSlotId}`;
    const newAdminDir = path.join(eligibility.commonGitDir, "worktrees", newAdminId);
    let movedToSlot = false;
    let createdAdmin = false;

    try {
      // Stop any fsmonitor daemon before verifying or moving.
      await stopWorktreeFsmonitorBestEffort(trashPath, platform);

      // 100% recursive integrity verification for every preserved dependency root.
      let verifiedManifest: DepTreeManifest | null = null;
      let verifiedDepRoots: string[] = [];
      if (provenance.depRoots.length > 0) {
        if (!provenance.depManifestFile) {
          return reject("missing-dep-manifest");
        }
        const manifestFilePath = path.join(laneManifestsDir, provenance.depManifestFile);
        const manifest = readJsonFileSafe<DepTreeManifest>(manifestFilePath);
        if (!manifest) {
          return reject("unreadable-dep-manifest");
        }
        const verify = await verifyDepTreeManifest(trashPath, manifest);
        if (!verify.ok) {
          return reject(`dep-integrity:${verify.reason}`, {
            offendingPath: verify.path,
            detail: verify.detail,
            verifyMs: verify.durationMs,
          });
        }
        verifiedManifest = manifest;
        verifiedDepRoots = manifest.roots;
      }

      const baseSha = await resolveDefaultBaseSha();
      if (!baseSha) {
        return reject("no-base-sha");
      }

      ensurePoolDirs();

      // Move trash folder into `.spare-pool/slots/<newSlotId>`.
      try {
        await renameWithWindowsRetry(trashPath, newSlotDir, {
          platform,
          renameSyncFn,
          sleepFn,
        });
        movedToSlot = true;
      } catch (renameErr) {
        return reject("rename-in-use", {
          error: renameErr instanceof Error ? renameErr.message : String(renameErr),
        });
      }

      // Re-attach as a locked detached worktree.
      fs.mkdirSync(newAdminDir, { recursive: true });
      createdAdmin = true;
      const canonSlot = safeRealpathSync(newSlotDir);
      const canonAdmin = safeRealpathSync(newAdminDir);
      fs.writeFileSync(path.join(newAdminDir, "commondir"), "../..\n", "utf8");
      fs.writeFileSync(
        path.join(newAdminDir, "gitdir"),
        `${gitPathSlash(path.join(canonSlot, ".git"))}\n`,
        "utf8",
      );
      fs.writeFileSync(path.join(newAdminDir, "HEAD"), `${baseSha}\n`, "utf8");
      fs.writeFileSync(path.join(newAdminDir, "locked"), SPARE_RECYCLE_LOCK_REASON, "utf8");

      const capturedIndex = recycleIndexPath(laneId);
      if (fs.existsSync(capturedIndex)) {
        try {
          fs.copyFileSync(capturedIndex, path.join(newAdminDir, "index"));
        } catch {
          // Non-fatal: `git reset --hard` rebuilds the index.
        }
      }

      writeDotGitFileSafe(path.join(canonSlot, ".git"), `gitdir: ${gitPathSlash(canonAdmin)}\n`);

      // Reset tracked files to baseSha.
      const resetRes = await runGit(
        ["-c", "checkout.workers=0", "-c", "core.fsmonitor=false", "reset", "--hard", baseSha],
        { cwd: canonSlot, timeoutMs: 10 * 60 * 1000 },
      );
      if (resetRes.exitCode !== 0) {
        throw new Error(`git reset --hard failed: ${(resetRes.stderr || resetRes.stdout).trim()}`);
      }

      // Clean ALL untracked & ignored files, excluding ONLY manifest-verified dep roots
      // (anchored with leading `/` so unverified nested dirs are never preserved).
      const cleanArgs = ["-c", "core.fsmonitor=false", "clean", "-ffdx"];
      for (const depRoot of verifiedDepRoots) {
        cleanArgs.push("-e", `/${depRoot}`);
      }
      const cleanRes = await runGit(cleanArgs, { cwd: canonSlot, timeoutMs: 10 * 60 * 1000 });
      if (cleanRes.exitCode !== 0) {
        throw new Error(`git clean -ffdx failed: ${(cleanRes.stderr || cleanRes.stdout).trim()}`);
      }

      // Refresh index so future `git status` is instant.
      await primeWorktreeIndex(canonSlot, args.racyWaitMs);

      // Verify working tree is 100% clean.
      const statusRes = await runGit(
        ["-c", "core.fsmonitor=false", "status", "--porcelain", "--untracked-files=all"],
        { cwd: canonSlot, timeoutMs: 60_000 },
      );
      if (statusRes.exitCode !== 0 || statusRes.stdout.trim().length > 0) {
        throw new Error(`Recycled worktree not clean after reset+clean: ${statusRes.stdout.trim().slice(0, 200)}`);
      }

      // Confirm every preserved dep root survived clean and lockfile hashes are refreshed.
      let newManifestFile: string | undefined;
      let lockfileHashes: Record<string, string> = {};
      if (verifiedManifest && verifiedDepRoots.length > 0) {
        for (const depRoot of verifiedDepRoots) {
          const full = path.join(canonSlot, ...depRoot.split("/"));
          if (!fs.existsSync(full)) {
            throw new Error(`Preserved dep root missing after git clean: ${depRoot}`);
          }
        }
        lockfileHashes = await computeLockfileHashes(canonSlot, verifiedDepRoots);
        const updatedManifest: DepTreeManifest = {
          ...verifiedManifest,
          lockfileHashes,
        };
        newManifestFile = `${newSlotId}.dep-manifest.json`;
        writeFileAtomic(slotManifestPath(newSlotId), JSON.stringify(updatedManifest));
      }

      fs.writeFileSync(path.join(newAdminDir, "locked"), SPARE_LOCK_REASON, "utf8");

      const nowIso = new Date().toISOString();
      const meta: SpareSlotMeta = {
        version: 1,
        slotId: newSlotId,
        state: "ready",
        baseSha,
        createdAt: nowIso,
        lastUsedAt: nowIso,
        gitWorktreeId: newAdminId,
        depRoots: verifiedDepRoots,
        lockfileHashes,
        ...(newManifestFile ? { depManifestFile: newManifestFile } : {}),
      };
      writeFileAtomic(slotMetaPath(newSlotId), JSON.stringify(meta, null, 2));
      cleanupLaneRecycleArtifacts(laneId);

      const durationMs = Math.round((performance.now() - t0) * 100) / 100;
      logger.info("lane.hot_spare.recycled", {
        laneId,
        slotId: newSlotId,
        baseSha,
        spare_recycle_hit: true,
        durationMs,
        depRootsCount: verifiedDepRoots.length,
      });
      return { recycled: true, slotId: newSlotId, baseSha, durationMs, depRoots: verifiedDepRoots };
    } catch (error) {
      if (createdAdmin) removeGitAdminDirSafe(eligibility.commonGitDir, newAdminId);
      if (movedToSlot && fs.existsSync(newSlotDir)) {
        quarantineAndRemoveInBackground(newSlotDir, `${newSlotId}-recycle-fail`);
      } else if (fs.existsSync(trashPath)) {
        fallbackRemove(trashPath);
      }
      fs.rmSync(slotMetaPath(newSlotId), { force: true });
      fs.rmSync(slotManifestPath(newSlotId), { force: true });
      cleanupLaneRecycleArtifacts(laneId);
      const reason = error instanceof Error ? error.message : String(error);
      logger.info("lane.hot_spare.recycle_rejected", {
        laneId,
        spare_recycle_hit: false,
        spare_recycle_reject_reason: "recycle-error",
        error: reason,
      });
      return { recycled: false, reason };
    } finally {
      recyclingCount = Math.max(0, recyclingCount - 1);
    }
  };

  /**
   * Startup recovery sweep & maintenance:
   * - Cleans stale `.claim.lock` and `warm.lock` files from crashed processes.
   * - Removes orphaned/half-moved slots and orphaned `<commonGitDir>/worktrees/ade-spare-*` records.
   * - Sweeps `.spare-pool/quarantine/`.
   * - Evicts idle spares older than `maxIdleMs`, spares when disk is below
   *   `minFreeDiskBytes`, or excess spares beyond `targetCount`.
   * - Prunes stale lane-manifests for deleted lanes.
   */
  const recoverAndMaintain = async (): Promise<{
    cleanedLocks: number;
    cleanedOrphanSlots: number;
    cleanedOrphanAdminDirs: number;
    evictedSpares: number;
  }> => {
    const result = {
      cleanedLocks: 0,
      cleanedOrphanSlots: 0,
      cleanedOrphanAdminDirs: 0,
      evictedSpares: 0,
    };

    if (!fs.existsSync(poolRoot)) return result;

    // Resolve commonGitDir even if repo is currently ineligible (e.g. disabled) so
    // we can always clean up orphaned admin dirs cleanly.
    let commonGitDir: string | null = null;
    try {
      const probe = await runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], {
        cwd: projectRoot,
        timeoutMs: 8_000,
      });
      if (probe.exitCode === 0) {
        const trimmed = probe.stdout.trim();
        if (trimmed) commonGitDir = path.resolve(trimmed);
      }
    } catch {
      commonGitDir = null;
    }

    // 1. Clean stale warm.lock.
    if (fs.existsSync(warmLockPath) && isLockFileStale(warmLockPath, STALE_CLAIM_LOCK_MS)) {
      fs.rmSync(warmLockPath, { force: true });
      result.cleanedLocks += 1;
    }

    // 2. Clean stale claim locks and inspect slot entries.
    const validAdminIds = new Set<string>();
    const readySlots: SpareSlotMeta[] = [];

    if (fs.existsSync(slotsDir)) {
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(slotsDir, { withFileTypes: true });
      } catch {
        entries = [];
      }

      // First pass: clean stale `.claim.lock` files.
      const activeLockedSlotIds = new Set<string>();
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith(".claim.lock")) {
          const lockPath = path.join(slotsDir, entry.name);
          if (isLockFileStale(lockPath, STALE_CLAIM_LOCK_MS)) {
            fs.rmSync(lockPath, { force: true });
            result.cleanedLocks += 1;
          } else {
            activeLockedSlotIds.add(entry.name.slice(0, -".claim.lock".length));
          }
        }
      }

      // Second pass: validate `.meta.json` entries.
      const knownSlotDirs = new Set<string>();
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".meta.json")) continue;
        const slotId = entry.name.slice(0, -".meta.json".length);
        if (activeLockedSlotIds.has(slotId)) {
          knownSlotDirs.add(slotId);
          continue;
        }
        const metaPath = path.join(slotsDir, entry.name);
        const meta = readJsonFileSafe<SpareSlotMeta>(metaPath);
        const dir = slotDirPath(slotId);
        const adminExists = Boolean(
          meta && commonGitDir && fs.existsSync(path.join(commonGitDir, "worktrees", meta.gitWorktreeId)),
        );
        if (!meta || meta.state !== "ready" || !fs.existsSync(dir) || (commonGitDir && !adminExists)) {
          if (meta && commonGitDir) removeGitAdminDirSafe(commonGitDir, meta.gitWorktreeId);
          quarantineAndRemoveInBackground(dir, `${slotId}-orphan`);
          fs.rmSync(metaPath, { force: true });
          fs.rmSync(slotManifestPath(slotId), { force: true });
          result.cleanedOrphanSlots += 1;
          continue;
        }
        knownSlotDirs.add(slotId);
        validAdminIds.add(meta.gitWorktreeId);
        readySlots.push(meta);
      }

      // Third pass: orphan directories under `slots/` with no `.meta.json`.
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (knownSlotDirs.has(entry.name) || activeLockedSlotIds.has(entry.name)) continue;
        const orphanDir = path.join(slotsDir, entry.name);
        if (commonGitDir) {
          const ownRecord = findOwnWorktreeRecord(orphanDir, projectRoot);
          if (ownRecord) fs.rmSync(ownRecord, { recursive: true, force: true });
        }
        quarantineAndRemoveInBackground(orphanDir, `${entry.name}-orphan-dir`);
        result.cleanedOrphanSlots += 1;
      }
    }

    // 3. Clean orphaned `<commonGitDir>/worktrees/*` admin dirs whose gitdir points inside `.spare-pool/`.
    if (commonGitDir) {
      const wtAdminRoot = path.join(commonGitDir, "worktrees");
      if (fs.existsSync(wtAdminRoot)) {
        try {
          for (const entry of fs.readdirSync(wtAdminRoot, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            if (validAdminIds.has(entry.name)) continue;
            const adminDir = path.join(wtAdminRoot, entry.name);
            const gitdirFile = path.join(adminDir, "gitdir");
            try {
              const recorded = fs.readFileSync(gitdirFile, "utf8").trim();
              const recordedFolder = path.dirname(path.resolve(adminDir, recorded));
              if (!isPathInsideHotSparePool(recordedFolder, worktreesDir)) continue;
              // Never delete an admin dir whose slot still has an active claim lock.
              const maybeSlotId = path.basename(recordedFolder);
              if (fs.existsSync(slotClaimLockPath(maybeSlotId))) continue;
              fs.rmSync(adminDir, { recursive: true, force: true });
              result.cleanedOrphanAdminDirs += 1;
            } catch {
              // Ignore unreadable or non-spare worktree records.
            }
          }
        } catch {
          // Ignore readdir failure.
        }
      }
    }

    // 4. Evict idle, low-disk, or excess spares.
    const cfg = effectiveConfig();
    const freeBytes = await getFreeDiskBytesFn(worktreesDir);
    const lowDisk = freeBytes !== null && freeBytes < cfg.minFreeDiskBytes;
    const nowMs = Date.now();

    // Sort oldest first so we evict stalest spares first.
    readySlots.sort((a, b) => a.lastUsedAt.localeCompare(b.lastUsedAt));
    let remainingReady = readySlots.length;

    for (const slot of readySlots) {
      const lastMs = Date.parse(slot.lastUsedAt);
      const isIdleExpired = Number.isFinite(lastMs) && nowMs - lastMs > cfg.maxIdleMs;
      const isExcess = !cfg.enabled || remainingReady > cfg.targetCount;
      if (!isIdleExpired && !lowDisk && !isExcess) continue;

      const lockPath = slotClaimLockPath(slot.slotId);
      if (!acquireExclusiveLockFile(lockPath, { pid: process.pid, claimedAt: new Date().toISOString(), laneId: "evict", targetWorktreePath: "" }, platform)) {
        continue;
      }
      try {
        if (commonGitDir) removeGitAdminDirSafe(commonGitDir, slot.gitWorktreeId);
        quarantineAndRemoveInBackground(slotDirPath(slot.slotId), `${slot.slotId}-evict`);
        fs.rmSync(slotMetaPath(slot.slotId), { force: true });
        fs.rmSync(slotManifestPath(slot.slotId), { force: true });
        remainingReady -= 1;
        result.evictedSpares += 1;
        logger.info("lane.hot_spare.evicted", {
          slotId: slot.slotId,
          reason: !cfg.enabled ? "disabled" : lowDisk ? "low-disk" : isIdleExpired ? "idle-expired" : "excess",
        });
      } finally {
        fs.rmSync(lockPath, { force: true });
      }
    }

    // 5. Sweep quarantine directory.
    if (fs.existsSync(quarantineDir)) {
      try {
        for (const entry of fs.readdirSync(quarantineDir, { withFileTypes: true })) {
          removeLaneTrashInBackground(path.join(quarantineDir, entry.name), logger);
        }
      } catch {
        // Ignore sweep error.
      }
    }

    // 6. Prune stale lane-manifests for lanes no longer in DB.
    if (listActiveLaneIds && fs.existsSync(laneManifestsDir)) {
      try {
        const activeIds = listActiveLaneIds();
        for (const name of fs.readdirSync(laneManifestsDir)) {
          const laneId = name.endsWith(".meta.json")
            ? name.slice(0, -".meta.json".length)
            : name.endsWith(".dep-manifest.json")
              ? name.slice(0, -".dep-manifest.json".length)
              : null;
          if (laneId && !activeIds.has(laneId)) {
            fs.rmSync(path.join(laneManifestsDir, name), { force: true });
          }
        }
      } catch {
        // Best-effort cleanup.
      }
    }

    return result;
  };

  const getStatus = async (): Promise<HotSparePoolStatus> => {
    const cfg = effectiveConfig();
    const eligibility: HotSpareEligibilityResult = await checkHotSpareEligibility(projectRoot, {
      enabled: cfg.enabled,
    });
    const slots = listSlotMetas();
    const freeDiskBytes = await getFreeDiskBytesFn(worktreesDir);
    return {
      enabled: cfg.enabled,
      eligible: eligibility.eligible,
      ineligibleReason: eligibility.eligible ? null : eligibility.reason,
      targetCount: cfg.targetCount,
      readyCount: slots.filter((s) => s.state === "ready").length,
      warming: warmingInFlight !== null,
      recycling: recyclingCount > 0,
      freeDiskBytes,
      minFreeDiskBytes: cfg.minFreeDiskBytes,
      slots: slots.map((s) => ({
        slotId: s.slotId,
        state: s.state,
        baseSha: s.baseSha,
        createdAt: s.createdAt,
        lastUsedAt: s.lastUsedAt,
        depRoots: s.depRoots,
      })),
    };
  };

  const start = (): void => {
    stopped = false;
    void recoverAndMaintain().catch((error) => {
      logger.warn("lane.hot_spare.startup_recovery_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    if (!maintenanceTimer) {
      maintenanceTimer = setInterval(() => {
        void recoverAndMaintain().catch((error) => {
          logger.warn("lane.hot_spare.maintenance_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }, MAINTENANCE_INTERVAL_MS);
      maintenanceTimer.unref?.();
    }
  };

  const stop = (): void => {
    stopped = true;
    if (maintenanceTimer) {
      clearInterval(maintenanceTimer);
      maintenanceTimer = null;
    }
  };

  return {
    poolRoot,
    slotsDir,
    warmSpare,
    ensureWarmSpareInBackground,
    claimSpare,
    getLaneProvenance,
    canReuseClaimedDepRoot,
    recordLaneDepManifest,
    captureIndexForRecycle,
    recycleOrRemoveTrash,
    recoverAndMaintain,
    getStatus,
    start,
    stop,
  };
}

export type LaneHotSparePool = ReturnType<typeof createLaneHotSparePool>;

/** Map project `laneHotSpares` local config into pool runtime options. */
export function hotSpareConfigFromProjectConfig(
  cfg: LaneHotSparesConfig | undefined,
): HotSparePoolConfig | undefined {
  if (!cfg) return undefined;
  return {
    ...(cfg.enabled !== undefined ? { enabled: cfg.enabled } : {}),
    ...(cfg.targetCount !== undefined ? { targetCount: cfg.targetCount } : {}),
    ...(cfg.maxIdleDays !== undefined ? { maxIdleMs: cfg.maxIdleDays * 24 * 60 * 60 * 1000 } : {}),
    ...(cfg.minFreeDiskGb !== undefined
      ? { minFreeDiskBytes: cfg.minFreeDiskGb * 1024 * 1024 * 1024 }
      : {}),
  };
}

/**
 * Extract `node_modules` copy-path targets from the effective project config
 * (and its default lane template, if set) so newly warmed spares can pre-clone
 * verified dependency directories.
 */
export function configuredDepRootsFromProjectConfig(
  effective: EffectiveProjectConfig | undefined,
): string[] {
  if (!effective) return [];
  const roots = new Set<string>();
  const collect = (copyPaths: Array<{ source: string; dest?: string }> | undefined) => {
    if (!copyPaths) return;
    for (const entry of copyPaths) {
      const target = normalizeDepRootRelPath(entry.dest ?? entry.source);
      if (target && path.posix.basename(target) === "node_modules") {
        roots.add(target);
      }
    }
  };
  collect(effective.laneEnvInit?.copyPaths);
  if (effective.defaultLaneTemplate && effective.laneTemplates) {
    const def = effective.laneTemplates.find((t) => t.id === effective.defaultLaneTemplate);
    collect(def?.copyPaths);
  }
  return Array.from(roots).sort();
}
