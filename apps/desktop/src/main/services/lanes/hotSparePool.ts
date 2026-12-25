import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isAtOwnPlace } from "../../../shared/adeDirNames";
import type { Logger } from "../logging/logger";
import { refreshNewWorktreeIndexSoon, resolveGitCommit, runGit } from "../git/git";
import { GIT_ENGLISH_MESSAGES_ENV } from "../git/gitReadEnv";
import { deletingTrashName } from "../shared/deletingTrash";
import { nonAsarFs } from "../shared/nonAsarFs";
import { execFileOffThread } from "../shared/offThreadSpawn";
import { isPathInside, pathsEqual } from "../shared/pathCompare";
import { writeFileAtomic } from "../state/durableFile";
import { expectedErrorKind } from "../../../shared/expectedError";
import { forwardSignalToSentry } from "../../../shared/sentry/logBridge";
import type { EffectiveProjectConfig, LaneHotSparesConfig } from "../../../shared/types/config";
import {
  buildDepTreeManifest,
  computeLockfileHashes,
  lockfileHashesOf,
  mergeDepTreeManifests,
  normalizeDepRootRelPath,
  pickDepTreeRoots,
  scanDepTreeSafety,
  verifyDepTreeManifest,
  type DepTreeManifest,
  type DepTreeManifestEntry,
} from "./depTreeManifest";
import { patchGitIndexStats } from "./gitIndexStatPatcher";
import {
  checkHotSpareEligibility,
  isHotSpareEnvDisabled,
  type HotSpareEligibilityResult,
} from "./hotSpareEligibility";
import {
  classifyPureLockfileNodeInstallCommand,
  cloneEntryPreservingSymlinks,
  cloneWorktreeTreeCow,
  defaultGetFreeDiskBytes,
  defaultSleep,
  gitPathSlash,
  type HeldLock,
  hasInstallLifecycleScripts,
  holdLockFile,
  HOT_SPARE_POOL_DIR_NAME,
  installedDepRoot,
  isAlreadyExistsBranchError,
  isExistingPoolInPlace,
  isHotSparePoolInPlace,
  isPathInsideHotSparePool,
  isPoolDirInPlace,
  laneIdOfManifest,
  lstatSafe,
  lockfileHashesMatch,
  lockfilesDifferOnlyInLineEndings,
  MANIFEST_WRITING_SUFFIX,
  manifestWritersInUse,
  NODE_MODULES_CACHE_NAMES,
  npmInstallTime,
  npmSettingsChangeInstall,
  quarantineAndRemoveDir,
  readJsonFileSafe,
  readSpareSlotMeta,
  readVerifiedInstalls,
  removeFileWithRetry,
  removeGitAdminDirSafe,
  removeStaleLockFile,
  renameWithWindowsRetry,
  safeRealpathSync,
  stopWorktreeFsmonitorBestEffort,
  writeDotGitFileSafe,
} from "./hotSpareFs";
import {
  runHotSpareRecoveryAndMaintenance,
  type HotSpareMaintenanceResult,
} from "./hotSpareMaintenance";
import { findOwnWorktreeRecord, removeLaneTrashInBackground } from "./laneFolderRemoval";

export {
  gitPathSlash,
  HOT_SPARE_POOL_DIR_NAME,
  isPathInsideHotSparePool,
  renameWithWindowsRetry,
  writeDotGitFileSafe,
};
export type { HotSpareMaintenanceResult };

/**
 * Hot-spare local lane pool, atomic multi-process claimer, and integrity-gated
 * background lane recycler.
 *
 * Parked spares live strictly under `<worktreesDir>/.spare-pool/slots/<slotId>`
 * with detached HEAD and a `<commonGitDir>/worktrees/<adminId>/locked` file so
 * `git worktree prune` never drops them and `laneService` never adopts them.
 */

export const DEFAULT_HOT_SPARE_TARGET_COUNT = 1;
export const DEFAULT_HOT_SPARE_MAX_IDLE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const DEFAULT_HOT_SPARE_MIN_FREE_DISK_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB
const MAINTENANCE_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
const DEFAULT_INITIAL_WARM_DELAY_MS = 5_000;
const FRESH_CLAIM_HANDOFF_TTL_MS = 60_000;
const SPARE_LOCK_REASON = "DAEX hot spare pool\n";
const SPARE_RECYCLE_LOCK_REASON = "DAEX hot spare pool (recycling)\n";
const EXPECTED_HOT_SPARE_OS_CODES = new Set(["EPERM", "EBUSY", "EACCES", "ENOSPC"]);
const SILENT_RECYCLE_SKIP_REASONS = new Set(["stopped", "disabled", "pool-full"]);
const NO_SPACE_ERROR_RE = /\b(?:no space left on device|disk full|not enough space|enospc)\b/i;
const PERMISSION_OR_BUSY_ERROR_RE = /\b(?:permission denied|access is denied|operation not permitted|device or resource busy|resource temporarily unavailable|being used by another process|eperm|ebusy|eacces)\b/i;
const BRANCH_NOT_FOUND_ERROR_RE = /\bbranch\s+['"`]?[^'"`\n]+['"`]?\s+not found\b/i;

/** Whether `error` says that nothing is at the path. Any other one leaves that open. */
function isMissingError(error: unknown): boolean {
  const code = errnoCodeOf(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

/** The JSON in `file`: undefined when there is no such file, null when it isn't JSON. Throws when it can't be read. */
function readJsonFile<T>(file: string): T | null | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (isMissingError(error)) return undefined;
    throw error;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/** The type of each field of a manifest entry, by its kind: see `DepTreeManifestEntry`. */
const MANIFEST_ENTRY_FIELDS = new Map<unknown, readonly string[]>([
  ["d", ["string", "string", "number"]],
  ["f", ["string", "string", "string", "string", "string", "number", "string"]],
  ["l", ["string", "string", "string", "string", "string", "number", "string"]],
]);

function isManifestEntry(entry: unknown): entry is DepTreeManifestEntry {
  if (!Array.isArray(entry)) return false;
  const fields = MANIFEST_ENTRY_FIELDS.get(entry[0]);
  return fields !== undefined && entry.length === fields.length && fields.every((type, i) => typeof entry[i] === type);
}

/** Whether `file` is a plain path at or below one of `roots`. A name may have a backslash in it, except on Windows. */
function isPathInRoots(file: string, roots: readonly string[]): boolean {
  const hasOddPart = /(?:^|\/)\.{0,2}(?:\/|$)/.test(file) || (path.sep === "\\" && file.includes("\\"));
  return !hasOddPart && roots.some((root) => file === root || file.startsWith(`${root}/`));
}

/** Whether a saved manifest has the form that `buildDepTreeManifest` gives it, down to each entry. */
function isDepTreeManifest(value: unknown): value is DepTreeManifest {
  const manifest = value as Partial<Record<keyof DepTreeManifest, unknown>> | null;
  if (manifest?.version !== 1 || !isListOf(manifest.roots, isDepRootPath)) return false;
  const { roots, entries } = manifest;
  return isHashes(manifest.lockfileHashes) && isListOf(entries, isManifestEntry) && entries.every((entry) => isPathInRoots(entry[1], roots));
}

function isListOf<T>(value: unknown, isItem: (item: unknown) => item is T): value is T[] {
  return Array.isArray(value) && value.every(isItem);
}

/** Whether `value` has the form that `computeLockfileHashes` gives it. */
function isHashes(value: unknown): value is Record<string, string> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every(isString);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

/** The pool moves the folders of unused copies: each must be a path below the lane. */
function isDepRootPath(root: unknown): root is string {
  return isString(root) && normalizeDepRootRelPath(root) === root;
}

function isVerifiedInstall(value: unknown): value is SpareVerifiedInstall {
  const entry = value as Partial<Record<keyof SpareVerifiedInstall, unknown>> | null;
  return isDepRootPath(entry?.path) && entry?.manager === "npm" && typeof entry.ignoreScripts === "boolean";
}

/** The pool reads the manifest that a record names from its own folder: never one from elsewhere. */
function isPlainFileName(value: unknown): value is string {
  return isString(value) && value !== "" && value !== "." && value !== ".." && !/[\\/:\0]/.test(value);
}

/** Whether `root` is one of `roots`. Two spellings of one folder can differ in case, except on Linux. */
function hasDepRoot(roots: readonly string[], root: string): boolean {
  return roots.some((other) => pathsEqual(other, root));
}

/** Whether a lane's record has the form that the pool gives it. It leaves out a field that has no value. */
function isLaneProvenance(value: unknown, laneId: string): value is LaneSpareProvenance {
  const meta = value as Partial<Record<keyof LaneSpareProvenance, unknown>> | null;
  return meta?.version === 1 && meta.laneId === laneId && isString(meta.worktreePath) && meta.worktreePath !== ""
    && (meta.claimedFromSpare === undefined || typeof meta.claimedFromSpare === "boolean")
    && (meta.claimedAt === undefined || (isString(meta.claimedAt) && Number.isFinite(Date.parse(meta.claimedAt))))
    && isListOf(meta.depRoots, isDepRootPath)
    && (meta.unusedInstalls === undefined || isListOf(meta.unusedInstalls, isDepRootPath))
    && (meta.verifiedInstalls === undefined || isListOf(meta.verifiedInstalls, isVerifiedInstall))
    && (meta.depManifestFile === undefined || isPlainFileName(meta.depManifestFile))
    && isHashes(meta.lockfileHashes);
}

function errnoCodeOf(error: unknown): string | null {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? code : null;
}

function errorMessageOf(error: unknown): string {
  if (typeof error === "string") return error;
  return error instanceof Error ? error.message : String(error ?? "");
}

function isExpectedHotSpareOsError(error: unknown): boolean {
  if (expectedErrorKind(error)) return true;
  const code = errnoCodeOf(error);
  if (code !== null && EXPECTED_HOT_SPARE_OS_CODES.has(code)) return true;
  const msg = errorMessageOf(error);
  return NO_SPACE_ERROR_RE.test(msg) || PERMISSION_OR_BUSY_ERROR_RE.test(msg);
}

function claimRollbackSignalReason(error: unknown): string {
  const code = errnoCodeOf(error);
  const msg = errorMessageOf(error);
  if (code === "ENOSPC" || NO_SPACE_ERROR_RE.test(msg)) return "low-disk";
  if (code === "EPERM" || code === "EBUSY" || code === "EACCES" || PERMISSION_OR_BUSY_ERROR_RE.test(msg)) {
    return "rename-in-use";
  }
  if (error instanceof Error && error.message.startsWith("Target worktree path already exists:")) {
    return "target-exists";
  }
  return "claim-rollback";
}

export type HotSpareClaimStep =
  | "validate_target"
  | "move_folder"
  | "rewire_git_admin"
  | "advance_branch"
  | "post_advance_refresh";

/**
 * A `node_modules` in a spare that was proven to be what `npm ci` installs, so
 * it may stand in for that. Any other copy only stands in for a copy. Without
 * `ignoreScripts`, it also has nothing an install script would still have to make.
 */
export type SpareVerifiedInstall = { path: string; manager: "npm"; ignoreScripts: boolean };

export type SpareSlotMeta = {
  version: 1;
  slotId: string;
  state: "warming" | "ready" | "recycling";
  baseSha: string;
  createdAt: string;
  lastUsedAt: string;
  gitWorktreeId: string;
  depRoots: string[];
  /** Those of `depRoots` that may stand in for an install. */
  verifiedInstalls?: SpareVerifiedInstall[];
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
  /** Those of `depRoots` that may stand in for an install. */
  verifiedInstalls?: SpareVerifiedInstall[];
  /**
   * Copies made for an install that no setup step has used yet. An install that
   * runs takes them away. One that could not be taken away stays here, and is no
   * longer in `depRoots`, so nothing uses it.
   */
  unusedInstalls?: string[];
  lockfileHashes: Record<string, string>;
  depManifestFile?: string;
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

/**
 * A dependency folder to copy into a spare: a path for one the person's setup
 * copies from the main checkout anyway, or one that stands in for an npm
 * install, copied only when the main checkout's folder is exactly that install.
 */
export type SpareDepRoot = string | { path: string; npmInstall: { ignoreScripts: boolean } };

/** The setup step that asks for a copy: one that would copy the folder itself, or an npm install. */
export type DepRootConsumer = "copy-paths" | { npmInstall: { ignoreScripts: boolean } };

export type WarmSpareOptions = {
  /** Explicit commit SHA to warm at (defaults to origin/<defaultBaseRef>, <defaultBaseRef>, or HEAD). */
  baseSha?: string;
  /** Optional source root + relative dep roots to safety-scan and CoW-clone into the spare. */
  depSourceRoot?: string;
  depRootsToClone?: SpareDepRoot[];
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
  fallbackRemove: (trashPath: string, options?: { expectedRealPath?: string }) => void;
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
  /** Optional provider for the dependency roots the default template/config copies or installs. */
  getConfiguredDepRoots?: () => SpareDepRoot[];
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
  /** Delay after `start()` recovery before warming an empty pool (default: 5s). */
  initialWarmDelayMs?: number;
};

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
    initialWarmDelayMs = DEFAULT_INITIAL_WARM_DELAY_MS,
  } = deps;

  const poolRoot = path.join(path.resolve(worktreesDir), HOT_SPARE_POOL_DIR_NAME);
  const slotsDir = path.join(poolRoot, "slots");
  const manifestsDir = path.join(poolRoot, "manifests");
  const laneManifestsDir = path.join(poolRoot, "lane-manifests");
  const quarantineDir = path.join(poolRoot, "quarantine");
  const recycleIndexDir = path.join(poolRoot, "recycle-index");
  const warmLockPath = path.join(poolRoot, "warm.lock");

  let warmingInFlight: Promise<WarmSpareResult> | null = null;
  let fillInFlight: Promise<void> | null = null;
  let recyclingCount = 0;
  let stopped = false;
  /** Ends a dependency copy when the pool stops. */
  let copyAbort = new AbortController();
  let initialWarmTimer: NodeJS.Timeout | null = null;
  let maintenanceTimer: NodeJS.Timeout | null = null;
  const freshClaimDepHandoffs = new Map<
    string,
    { depRoots: Set<string>; usedKeys: Set<string>; claimedAtMs: number }
  >();

  const effectiveConfig = (): Required<HotSparePoolConfig> => {
    const cfg = getConfig?.();
    const envDisabled = isHotSpareEnvDisabled();
    const enabled = !envDisabled && cfg?.enabled !== false && isHotSparePoolInPlace(projectRoot, poolRoot);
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

  const quarantineAndRemoveInBackground = (
    dirToRemove: string,
    label: string,
    guards: { isSourceInPlace?: () => boolean; isQuarantineInPlace?: () => boolean; noInPlaceFallback?: boolean } = {
      isSourceInPlace: () => isAtOwnPlace(projectRoot, dirToRemove),
      isQuarantineInPlace: () => isPoolDirInPlace(projectRoot, quarantineDir),
    },
  ): boolean => quarantineAndRemoveDir(dirToRemove, quarantineDir, label, renameSyncFn, logger, guards);

  /**
   * Move a dependency folder of a worktree, given by its real path, out of the
   * way, so an install can start without it. False when it is still there: it is
   * held open, or a link leads to it and it belongs to another folder.
   */
  const moveDepRootAside = async (worktreePath: string, depRoot: string, label: string): Promise<boolean> => {
    const folder = path.join(worktreePath, ...depRoot.split("/"));
    const trashName = `${label}-${randomBytes(4).toString("hex")}`;
    const trash = path.join(quarantineDir, trashName);
    let expectedTrashRealPath: string;
    try {
      const st = lstatSafe(folder);
      if (!st) return true;
      if (st === "error" || st.isSymbolicLink()) return false;
      if (!isAtOwnPlace(safeRealpathSync(projectRoot), folder)) return false;
      if (!isPoolDirInPlace(projectRoot, quarantineDir)) return false;
      fs.mkdirSync(quarantineDir, { recursive: true });
      if (!isPoolDirInPlace(projectRoot, quarantineDir)) return false;
      expectedTrashRealPath = path.join(fs.realpathSync.native(quarantineDir), trashName);
      await renameWithWindowsRetry(folder, trash, {
        platform,
        renameSyncFn: (src, dst) => {
          if (!isAtOwnPlace(safeRealpathSync(projectRoot), src) || !isPoolDirInPlace(projectRoot, quarantineDir)) {
            throw Object.assign(new Error("Pool folder is no longer at its own place."), { code: "ECHANGED" });
          }
          renameSyncFn(src, dst);
        },
        sleepFn,
      });
    } catch (error) {
      logger.warn("lane.hot_spare.dep_root_move_failed", { depRoot, error: errorMessageOf(error) });
      return false;
    }
    if (isPoolDirInPlace(projectRoot, quarantineDir)) {
      removeLaneTrashInBackground(trash, logger, { expectedRealPath: expectedTrashRealPath });
    }
    return true;
  };

  const listSlotMetas = (): SpareSlotMeta[] => {
    if (!fs.existsSync(slotsDir) || !isAtOwnPlace(projectRoot, slotsDir)) return [];
    let names: string[];
    try {
      names = fs.readdirSync(slotsDir);
    } catch {
      return [];
    }
    const metas: SpareSlotMeta[] = [];
    for (const name of names) {
      if (!name.endsWith(".meta.json")) continue;
      const meta = readSpareSlotMeta(slotsDir, name.slice(0, -".meta.json".length));
      if (meta) metas.push(meta);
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

  const primeWorktreeIndex = async (wtPath: string, racyWaitMs?: number, poolPath: string = wtPath): Promise<void> => {
    await waitPastRacySecond(racyWaitMs);
    if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, poolPath)) {
      throw new Error("The hot spare pool is no longer at its own place.");
    }
    await runGit(["-c", "core.fsmonitor=false", "update-index", "-q", "--really-refresh"], {
      cwd: wtPath,
      timeoutMs: 60_000,
    });
    if (platform === "win32") {
      if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, poolPath)) {
        throw new Error("The hot spare pool is no longer at its own place.");
      }
      const configured = await runGit(["config", "--type=bool", "--get", "core.untrackedCache"], {
        cwd: wtPath,
        timeoutMs: 10_000,
      });
      if (!(configured.exitCode === 0 && configured.stdout.trim() === "false")) {
        if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, poolPath)) {
          throw new Error("The hot spare pool is no longer at its own place.");
        }
        const enabled = await runGit(["-c", "core.fsmonitor=false", "update-index", "--untracked-cache"], {
          cwd: wtPath,
          timeoutMs: 30_000,
        });
        if (enabled.exitCode === 0) {
          if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, poolPath)) {
            throw new Error("The hot spare pool is no longer at its own place.");
          }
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
    rawDepRoots: SpareDepRoot[],
    signal: AbortSignal,
  ): Promise<{ depRoots: string[]; verifiedInstalls: SpareVerifiedInstall[]; manifest: DepTreeManifest | null }> => {
    const clonedRoots: string[] = [];
    const verifiedInstalls: SpareVerifiedInstall[] = [];
    const isThere = (entry: string): boolean => fs.lstatSync(entry, { throwIfNoEntry: false }) !== undefined;
    /** Only what is really in the slot: a tracked link can lead to another checkout. */
    const removeFromSlot = async (entry: string): Promise<void> => {
      if (isAtOwnPlace(projectRoot, entry)) await nonAsarFs.promises.rm(entry, { recursive: true, force: true });
    };
    const ensureSlotWritable = (dstPath: string, depRoot: string): "ok" | "skip" => {
      if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, slotDir)) {
        throw new Error("The hot spare pool is no longer at its own place.");
      }
      // A tracked folder is the commit's own: never copied over, and never
      // removed with a copy that failed.
      if (isThere(dstPath)) return "skip";
      let dstParent = path.dirname(dstPath);
      while (!isThere(dstParent)) dstParent = path.dirname(dstParent);
      if (!isAtOwnPlace(projectRoot, dstParent)) {
        logger.info("lane.hot_spare.dep_clone_skipped_linked_folder", { depRoot });
        return "skip";
      }
      return "ok";
    };
    for (const root of rawDepRoots) {
      signal.throwIfAborted();
      const rel = normalizeDepRootRelPath(typeof root === "string" ? root : root.path);
      if (!rel) continue;
      const srcPath = path.join(sourceRoot, ...rel.split("/"));
      const dstPath = path.join(slotDir, ...rel.split("/"));
      if (!fs.existsSync(srcPath)) continue;
      if (ensureSlotWritable(dstPath, rel) !== "ok") continue;

      const npmInstall = typeof root === "string" ? null : root.npmInstall;
      if (npmInstall) {
        // The lane would run its install all the same.
        const installDir = path.dirname(dstPath);
        if (!npmInstall.ignoreScripts && hasInstallLifecycleScripts(installDir)) continue;
        if (npmSettingsChangeInstall(installDir, slotDir, process.env)) continue;
      }

      // Only clone dependencies when the source checkout's lockfiles match the
      // spare slot's checked-out commit, so mismatched packages are never
      // stamped with the destination commit's lockfile hashes.
      const [sourceLockHashes, slotLockHashes] = await Promise.all([
        computeLockfileHashes(sourceRoot, [rel]),
        computeLockfileHashes(slotDir, [rel]),
      ]);
      const slotLockfiles = Object.keys(slotLockHashes);
      const sameLockfiles = slotLockfiles.length > 0 && (
        lockfileHashesMatch(sourceLockHashes, slotLockHashes) ||
        lockfilesDifferOnlyInLineEndings(
          { root: sourceRoot, relPaths: Object.keys(sourceLockHashes) },
          { root: slotDir, relPaths: slotLockfiles },
        )
      );
      if (!sameLockfiles) {
        logger.info("lane.hot_spare.dep_clone_skipped_lockfile_mismatch", {
          depRoot: rel,
        });
        continue;
      }

      const installedAt = npmInstall ? await npmInstallTime(path.dirname(srcPath), npmInstall) : null;
      if (npmInstall && installedAt === null) {
        logger.info("lane.hot_spare.dep_clone_skipped_not_the_install", { depRoot: rel });
        continue;
      }

      const safety = await scanDepTreeSafety(srcPath, sourceRoot);
      if (!safety.safe) {
        logger.info("lane.hot_spare.dep_clone_skipped_unsafe", {
          depRoot: rel,
          reason: safety.reason,
          detail: safety.detail,
        });
        continue;
      }
      // Re-verify after multi-second async lockfile/npm/safety scans before creating dirs or copying.
      if (ensureSlotWritable(dstPath, rel) !== "ok") continue;
      await nonAsarFs.promises.mkdir(path.dirname(dstPath), { recursive: true });
      if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, path.dirname(dstPath))) {
        throw new Error("The hot spare pool is no longer at its own place.");
      }
      if (isThere(dstPath)) continue;
      try {
        // An npm install in the lane would not bring the main checkout's caches.
        const leaveOut = npmInstall ? NODE_MODULES_CACHE_NAMES : undefined;
        let cloned = false;
        if (platform === "darwin") {
          const res = await execFileOffThread("/bin/cp", ["-cRp", srcPath, dstPath], {
            timeoutMs: 300_000,
            signal,
          });
          signal.throwIfAborted();
          cloned = res.exitCode === 0;
          const unwanted = cloned ? [...(leaveOut ?? [])].map((name) => path.join(dstPath, name)) : [dstPath];
          for (const extra of unwanted) await removeFromSlot(extra);
        }
        if (!cloned) {
          if (
            !isExistingPoolInPlace(projectRoot, poolRoot) ||
            !isAtOwnPlace(projectRoot, path.dirname(dstPath)) ||
            isThere(dstPath)
          ) {
            throw new Error("The hot spare pool is no longer at its own place.");
          }
          await cloneEntryPreservingSymlinks(srcPath, dstPath, {
            signal,
            leaveOut,
            stillInPlace: () => isExistingPoolInPlace(projectRoot, poolRoot) && isAtOwnPlace(projectRoot, path.dirname(dstPath)),
          });
        }
        if (npmInstall && (await npmInstallTime(path.dirname(srcPath), npmInstall)) !== installedAt) {
          throw new Error("The main checkout's packages changed during the copy.");
        }
      } catch (error) {
        // The spare is still a fast worktree without the packages, but never one with half of them.
        if (isAtOwnPlace(projectRoot, dstPath)) quarantineAndRemoveInBackground(dstPath, "partial-dep");
        if (
          signal.aborted ||
          !isExistingPoolInPlace(projectRoot, poolRoot) ||
          !isAtOwnPlace(projectRoot, slotDir) ||
          isThere(dstPath) ||
          !isThere(path.join(slotDir, ".git"))
        ) {
          throw error;
        }
        logger.warn("lane.hot_spare.dep_clone_dropped", { depRoot: rel, error: errorMessageOf(error) });
        continue;
      }
      clonedRoots.push(rel);
      if (npmInstall) verifiedInstalls.push({ path: rel, manager: "npm", ignoreScripts: npmInstall.ignoreScripts });
    }
    if (clonedRoots.length === 0) {
      return { depRoots: [], verifiedInstalls: [], manifest: null };
    }
    const manifest = await buildDepTreeManifest(slotDir, clonedRoots);
    return { depRoots: manifest.roots, verifiedInstalls, manifest };
  };

  /** A slot may be given out only by the worker that still has its lock, and while its folder is at its own place. */
  const assertPublishable = (dir: string, locks: HeldLock[]): void => {
    if (!locks.every((lock) => lock.isOurs())) throw new Error("Another worker took over the hot spare's lock.");
    if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, dir)) {
      throw new Error("The hot spare pool is no longer at its own place.");
    }
    if (!fs.existsSync(path.join(dir, ".git"))) throw new Error("The hot spare's folder is gone.");
  };

  /** Warm a new hot spare in `.ade/worktrees/.spare-pool/slots/<slotId>`. */
  const warmSpare = async (options: WarmSpareOptions = {}): Promise<WarmSpareResult> => {
    if (stopped) return { warmed: false, reason: "stopped" };
    if (warmingInFlight) return warmingInFlight;

    const run = (async (): Promise<WarmSpareResult> => {
      const t0 = performance.now();
      const cfg = effectiveConfig();
      if (!cfg.enabled) return { warmed: false, reason: "disabled" };

      const eligibility = await checkHotSpareEligibility(projectRoot, { enabled: cfg.enabled });
      if (!isHotSparePoolInPlace(projectRoot, poolRoot)) return { warmed: false, reason: "disabled" };
      if (!eligibility.eligible) {
        logger.info("lane.hot_spare.warm_skipped_ineligible", {
          spare_fallback_reason: eligibility.reason,
          detail: eligibility.detail,
        });
        forwardSignalToSentry(
          "lane.hot_spare.warm_skipped_ineligible",
          { reason: eligibility.reason, platform },
          eligibility.reason,
          "info",
        );
        return { warmed: false, reason: eligibility.reason };
      }

      const readySlots = listSlotMetas().filter((m) => m.state === "ready");
      if (readySlots.length >= cfg.targetCount) {
        return { warmed: false, reason: "pool-full" };
      }

      const freeBytes = await getFreeDiskBytesFn(worktreesDir);
      if (!isHotSparePoolInPlace(projectRoot, poolRoot)) return { warmed: false, reason: "disabled" };
      if (freeBytes !== null && freeBytes < cfg.minFreeDiskBytes) {
        logger.info("lane.hot_spare.warm_skipped_low_disk", {
          freeDiskBytes: freeBytes,
          minFreeDiskBytes: cfg.minFreeDiskBytes,
        });
        return { warmed: false, reason: "low-disk" };
      }

      const baseSha = options.baseSha ?? (await resolveDefaultBaseSha());
      if (!baseSha) return { warmed: false, reason: "no-base-sha" };
      if (!isHotSparePoolInPlace(projectRoot, poolRoot)) return { warmed: false, reason: "disabled" };

      ensurePoolDirs();
      if (!isExistingPoolInPlace(projectRoot, poolRoot)) return { warmed: false, reason: "disabled" };
      removeStaleLockFile(warmLockPath, () => isExistingPoolInPlace(projectRoot, poolRoot));
      /** Ends the warm when the pool stops, or when another worker takes one of its locks over. */
      const lockLost = new AbortController();
      const signal = AbortSignal.any([copyAbort.signal, lockLost.signal]);
      const onLockLost = (): void => lockLost.abort(new Error("Another worker took over the hot spare's lock."));
      const warmLock = holdLockFile(warmLockPath, {}, platform, onLockLost, () => isExistingPoolInPlace(projectRoot, poolRoot));
      if (!warmLock) return { warmed: false, reason: "warm-in-progress" };

      const slotId = `spare-${randomBytes(4).toString("hex")}`;
      const dir = slotDirPath(slotId);
      const metaFile = slotMetaPath(slotId);
      let adminId: string | null = null;
      let slotLock: HeldLock | null = null;

      try {
        if (!isExistingPoolInPlace(projectRoot, poolRoot)) {
          return { warmed: false, reason: "disabled" };
        }
        // Hold the slot lock through publication so maintenance never treats
        // this in-progress warm folder or its git admin record as an orphan.
        slotLock = holdLockFile(
          slotClaimLockPath(slotId),
          { laneId: "warm", targetWorktreePath: dir },
          platform,
          onLockLost,
          () => isAtOwnPlace(projectRoot, slotsDir),
        );
        if (!slotLock) {
          return { warmed: false, reason: "slot-lock-contended" };
        }

        let method: "worktree-add" | "cow-clone-patched" = "worktree-add";

        if (options.cloneFromWorktree && options.cloneFromWorktree.baseSha === baseSha && platform !== "win32") {
          const cloneSrc = options.cloneFromWorktree;
          let clonedOk = false;
          try {
            // Verify source checkout has no untracked/dirty files before CoW cloning
            // so untracked workspace files never leak into a spare.
            const cleanProbe = await runGit(
              ["-c", "core.fsmonitor=false", "status", "--porcelain", "--untracked-files=normal"],
              { cwd: cloneSrc.root, timeoutMs: 15_000 },
            );
            if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, slotsDir)) {
              throw new Error("The hot spare pool is no longer at its own place.");
            }
            if (cleanProbe.exitCode === 0 && cleanProbe.stdout.trim().length === 0) {
              const adminCandidate = `ade-${slotId}`;
              const adminDir = path.join(eligibility.commonGitDir, "worktrees", adminCandidate);
              await cloneWorktreeTreeCow(cloneSrc.root, dir, platform, () => {
                if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, slotsDir)) return false;
                const dirStat = lstatSafe(dir);
                return !dirStat || (dirStat !== "error" && !dirStat.isSymbolicLink() && isAtOwnPlace(projectRoot, dir));
              });
              if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, dir)) {
                throw new Error("The hot spare pool is no longer at its own place.");
              }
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
                forwardSignalToSentry(
                  "lane.hot_spare.cow_clone_rejected_strict",
                  { reason: patchResult.reason, platform },
                  patchResult.reason,
                );
              }
            }
          } catch (cloneErr) {
            const dirStat = lstatSafe(dir);
            if (
              !isExistingPoolInPlace(projectRoot, poolRoot) ||
              !isAtOwnPlace(projectRoot, slotsDir) ||
              (dirStat && dirStat !== "error" && dirStat.isSymbolicLink())
            ) {
              throw cloneErr;
            }
            const reason = errnoCodeOf(cloneErr) ?? "clone_failed";
            logger.info("lane.hot_spare.cow_clone_failed_fallback", {
              reason,
              error: cloneErr instanceof Error ? cloneErr.message : String(cloneErr),
            });
            forwardSignalToSentry(
              "lane.hot_spare.cow_clone_failed_fallback",
              { reason, platform },
              reason,
            );
          }

          if (!clonedOk) {
            if (adminId) {
              removeGitAdminDirSafe(eligibility.commonGitDir, adminId);
              adminId = null;
            }
            quarantineAndRemoveInBackground(dir, slotId, {
              isSourceInPlace: () => isAtOwnPlace(projectRoot, dir),
              isQuarantineInPlace: () => isPoolDirInPlace(projectRoot, quarantineDir),
              noInPlaceFallback: true,
            });
          }
        }

        if (method === "worktree-add") {
          if (
            !isExistingPoolInPlace(projectRoot, poolRoot) ||
            !isAtOwnPlace(projectRoot, slotsDir) ||
            lstatSafe(dir) !== undefined
          ) {
            throw new Error("The hot spare pool is no longer at its own place.");
          }
          const addRes = await runGit(
            ["-c", "checkout.workers=0", "-c", "core.fsmonitor=false", "worktree", "add", "--detach", dir, baseSha],
            { cwd: projectRoot, timeoutMs: 15 * 60 * 1000 },
          );
          if (addRes.exitCode !== 0) {
            throw new Error(`git worktree add --detach failed: ${(addRes.stderr || addRes.stdout).trim()}`);
          }
          if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, dir)) {
            throw new Error("The hot spare pool is no longer at its own place.");
          }
          const ownRecord = findOwnWorktreeRecord(dir, projectRoot);
          if (!ownRecord) {
            throw new Error("Could not locate git admin record for freshly warmed spare.");
          }
          adminId = path.basename(ownRecord);
          fs.writeFileSync(path.join(ownRecord, "locked"), SPARE_LOCK_REASON, "utf8");
          await primeWorktreeIndex(dir, options.racyWaitMs);
        }

        if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, dir)) {
          throw new Error("The hot spare pool is no longer at its own place.");
        }
        const depSourceRoot = options.depSourceRoot ?? projectRoot;
        const depRootsToClone = options.depRootsToClone ?? getConfiguredDepRoots?.() ?? [];
        const { depRoots, verifiedInstalls, manifest } = await cloneSafeDepsIntoSlot(dir, depSourceRoot, depRootsToClone, signal);
        if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, dir)) {
          throw new Error("The hot spare pool is no longer at its own place.");
        }
        let depManifestFile: string | undefined;
        let lockfileHashes: Record<string, string> = {};
        if (manifest) {
          if (!isAtOwnPlace(projectRoot, manifestsDir)) {
            throw new Error("The hot spare pool is no longer at its own place.");
          }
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
          verifiedInstalls,
          lockfileHashes,
          ...(depManifestFile ? { depManifestFile } : {}),
        };
        signal.throwIfAborted();
        assertPublishable(dir, [warmLock, slotLock]);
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
        if (isAtOwnPlace(projectRoot, slotsDir)) fs.rmSync(metaFile, { force: true });
        if (isAtOwnPlace(projectRoot, manifestsDir)) fs.rmSync(slotManifestPath(slotId), { force: true });
        logger.warn("lane.hot_spare.warm_failed", {
          slotId,
          error: error instanceof Error ? error.message : String(error),
        });
        return { warmed: false, reason: error instanceof Error ? error.message : String(error) };
      } finally {
        slotLock?.release();
        warmLock.release();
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
    if (fillInFlight) return;
    fillInFlight = (async () => {
      while (!stopped) {
        const currentCfg = effectiveConfig();
        if (!currentCfg.enabled) break;
        const readyCount = listSlotMetas().filter((m) => m.state === "ready").length;
        if (readyCount >= currentCfg.targetCount) break;
        const res = await warmSpare(options);
        if (!res.warmed) break;
      }
    })()
      .catch((error) => {
        logger.warn("lane.hot_spare.background_warm_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        fillInFlight = null;
      });
  };

  /**
   * Atomically claim a ready spare, move & rewire it to `targetWorktreePath`,
   * advance to `startPoint` on new branch `branchRef`, and refresh racy index.
   * Any failure rolls back atomically so the caller falls back cleanly.
   */
  const claimSpare = async (args: ClaimSpareArgs): Promise<ClaimSpareResult> => {
    const totalT0 = performance.now();
    const cfg = effectiveConfig();
    if (!cfg.enabled) return { hit: false, fallbackReason: "disabled" };

    const readyMetas = listSlotMetas().filter((m) => m.state === "ready");
    if (readyMetas.length === 0) {
      logger.info("lane.hot_spare.claim_miss", {
        spare_pool_hit: false,
        spare_fallback_reason: "pool-empty",
      });
      return { hit: false, fallbackReason: "pool-empty" };
    }

    const eligibility = await checkHotSpareEligibility(projectRoot, { enabled: cfg.enabled });
    if (!isExistingPoolInPlace(projectRoot, poolRoot)) return { hit: false, fallbackReason: "disabled" };
    if (!eligibility.eligible) {
      logger.info("lane.hot_spare.claim_fallback", {
        spare_pool_hit: false,
        spare_fallback_reason: eligibility.reason,
        detail: eligibility.detail,
      });
      forwardSignalToSentry(
        "lane.hot_spare.claim_fallback",
        { reason: eligibility.reason, platform },
        eligibility.reason,
      );
      return { hit: false, fallbackReason: eligibility.reason };
    }

    const targetSha = await resolveGitCommit(args.startPoint, projectRoot);
    if (!isExistingPoolInPlace(projectRoot, poolRoot)) return { hit: false, fallbackReason: "disabled" };
    if (!targetSha) {
      logger.info("lane.hot_spare.claim_fallback", {
        spare_pool_hit: false,
        spare_fallback_reason: "unresolved-start-point",
      });
      forwardSignalToSentry(
        "lane.hot_spare.claim_fallback",
        { reason: "unresolved-start-point", platform },
        "unresolved-start-point",
      );
      return { hit: false, fallbackReason: "unresolved-start-point" };
    }

    readyMetas.sort((a, b) => {
      const aExact = a.baseSha === targetSha ? 1 : 0;
      const bExact = b.baseSha === targetSha ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;
      return b.lastUsedAt.localeCompare(a.lastUsedAt);
    });

    let lastFailureReason = "all-slots-contended";
    let lastSignalReason = "all-slots-contended";

    /** Whatever goes wrong here, the claim goes on: the next recovery removes what is left. */
    const cleanUp = (slotId: string, remove: () => void): void => {
      try {
        remove();
      } catch (error) {
        logger.warn("lane.hot_spare.claim_cleanup_failed", { slotId, error: errorMessageOf(error) });
      }
    };

    /** Claim the slot that `lock` is for. Null when that didn't work and the next one may. */
    const claimSlot = async (slotId: string, lock: HeldLock): Promise<ClaimSpareResult | null> => {
      if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, slotsDir)) {
        lastFailureReason = "disabled";
        lastSignalReason = "disabled";
        return null;
      }
      const dir = slotDirPath(slotId);
      const metaFile = slotMetaPath(slotId);
      const freshMeta = readSpareSlotMeta(slotsDir, slotId);
      const oldAdminDir = freshMeta
        ? path.join(eligibility.commonGitDir, "worktrees", freshMeta.gitWorktreeId)
        : null;
      const dirStat = lstatSafe(dir);
      if (dirStat === "error" || (dirStat && !dirStat.isSymbolicLink() && !isAtOwnPlace(projectRoot, dir))) {
        lastFailureReason = "disabled";
        lastSignalReason = "disabled";
        return null;
      }
      if (dirStat?.isSymbolicLink()) {
        cleanUp(slotId, () => {
          if (!isAtOwnPlace(projectRoot, slotsDir)) return;
          fs.unlinkSync(dir);
          if (freshMeta) removeGitAdminDirSafe(eligibility.commonGitDir, freshMeta.gitWorktreeId);
          if (isAtOwnPlace(projectRoot, slotsDir)) fs.rmSync(metaFile, { force: true });
          if (isAtOwnPlace(projectRoot, manifestsDir)) fs.rmSync(slotManifestPath(slotId), { force: true });
        });
        lastFailureReason = "slot-corrupted";
        lastSignalReason = "slot-corrupted";
        return null;
      }

      if (!freshMeta || freshMeta.state !== "ready" || !dirStat || !dirStat.isDirectory() || !oldAdminDir || !fs.existsSync(oldAdminDir)) {
        cleanUp(slotId, () => {
          if (!isAtOwnPlace(projectRoot, slotsDir)) return;
          if (freshMeta) removeGitAdminDirSafe(eligibility.commonGitDir, freshMeta.gitWorktreeId);
          if (dirStat && isAtOwnPlace(projectRoot, dir)) quarantineAndRemoveInBackground(dir, slotId);
          if (isAtOwnPlace(projectRoot, slotsDir)) fs.rmSync(metaFile, { force: true });
          if (isAtOwnPlace(projectRoot, manifestsDir)) fs.rmSync(slotManifestPath(slotId), { force: true });
        });
        lastFailureReason = "slot-corrupted";
        lastSignalReason = "slot-corrupted";
        return null;
      }

      let movedFolder = false;
      let movedTargetRealPath: string | undefined;
      let movedAdmin = false;
      let branchCreatedByThisClaim = false;
      let newAdminId: string | null = null;
      let newAdminDir: string | null = null;

      try {
        const claimT0 = performance.now();

        await args.onClaimStep?.("validate_target");
        if (args.signal?.aborted) throw new Error("Lane creation aborted.");
        if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, dir)) {
          throw new Error("Hot spare pool is no longer at its own place.");
        }
        if (fs.existsSync(args.targetWorktreePath)) {
          throw new Error(`Target worktree path already exists: ${args.targetWorktreePath}`);
        }
        fs.mkdirSync(path.dirname(args.targetWorktreePath), { recursive: true });

        await stopWorktreeFsmonitorBestEffort(dir, platform);

        await args.onClaimStep?.("move_folder");
        if (!lock.isOurs()) throw new Error("Another worker took over the hot spare's lock.");
        if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, dir)) {
          throw new Error("Hot spare pool is no longer at its own place.");
        }
        await renameWithWindowsRetry(dir, args.targetWorktreePath, {
          platform,
          renameSyncFn: (src, dst) => {
            const st = lstatSafe(src);
            if (!st || st === "error" || st.isSymbolicLink() || !isAtOwnPlace(projectRoot, src)) {
              throw Object.assign(new Error("Hot spare folder is no longer at its own place."), { code: "ECHANGED" });
            }
            renameSyncFn(src, dst);
          },
          sleepFn,
        });
        movedFolder = true;
        movedTargetRealPath = safeRealpathSync(args.targetWorktreePath);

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

        await args.onClaimStep?.("advance_branch");
        if (args.signal?.aborted) throw new Error("Lane creation aborted.");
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
            env: GIT_ENGLISH_MESSAGES_ENV,
            ...(args.signal ? { signal: args.signal } : {}),
          },
        );
        if (checkoutRes.exitCode !== 0) {
          const errText = (checkoutRes.stderr || checkoutRes.stdout).trim();
          throw new Error(`git checkout -b ${args.branchRef} failed: ${errText}`);
        }
        branchCreatedByThisClaim = true;
        const advanceMs = Math.round((performance.now() - advanceT0) * 100) / 100;

        await args.onClaimStep?.("post_advance_refresh");
        if (freshMeta.baseSha !== targetSha) {
          await runGit(["-c", "core.fsmonitor=false", "update-index", "-q", "--refresh"], {
            cwd: canonicalTarget,
            timeoutMs: 60_000,
          });
          refreshNewWorktreeIndexSoon(canonicalTarget);
        } else {
          const warmedAgeMs = Date.now() - Date.parse(freshMeta.lastUsedAt);
          if (!Number.isFinite(warmedAgeMs) || warmedAgeMs < 1_200) {
            refreshNewWorktreeIndexSoon(canonicalTarget);
          }
        }

        // If the target commit changed lockfiles relative to the spare's cached
        // dep dirs, move stale dep dirs aside (~1 ms) so setup starts clean and
        // never merges new packages on top of stale ones.
        if (isHotSparePoolInPlace(projectRoot, poolRoot)) ensurePoolDirs();
        let activeDepRoots = freshMeta.depRoots;
        let activeVerifiedInstalls = freshMeta.verifiedInstalls ?? [];
        let activeLockfileHashes = freshMeta.lockfileHashes;
        let laneManifestFileName: string | undefined;

        if (freshMeta.depRoots.length > 0 && freshMeta.baseSha !== targetSha) {
          const currentHashes = await computeLockfileHashes(canonicalTarget, freshMeta.depRoots);
          if (!lockfileHashesMatch(freshMeta.lockfileHashes, currentHashes)) {
            for (const staleDep of freshMeta.depRoots) {
              // Never deleted in place: the lane's install may already be filling the folder.
              if (!(await moveDepRootAside(canonicalTarget, staleDep, `${slotId}-stale-dep`))) {
                throw Object.assign(new Error("The spare's old packages could not be moved out of the way."), { code: "EBUSY" });
              }
            }
            if (freshMeta.depManifestFile && isAtOwnPlace(projectRoot, manifestsDir)) {
              fs.rmSync(path.join(manifestsDir, freshMeta.depManifestFile), { force: true });
            }
            activeDepRoots = [];
            activeVerifiedInstalls = [];
            activeLockfileHashes = {};
          }
        }

        if (activeDepRoots.length > 0) {
          if (
            !freshMeta.depManifestFile ||
            !isExistingPoolInPlace(projectRoot, poolRoot) ||
            !isPoolDirInPlace(projectRoot, manifestsDir) ||
            !isPoolDirInPlace(projectRoot, laneManifestsDir)
          ) {
            throw new Error("The hot spare pool's dependency manifest is missing or out of place.");
          }
          const srcManifest = path.join(manifestsDir, freshMeta.depManifestFile);
          if (!fs.existsSync(srcManifest)) {
            throw new Error("The hot spare slot's dependency manifest is missing.");
          }
          laneManifestFileName = `${args.laneId}.dep-manifest.json`;
          try {
            renameSyncFn(srcManifest, laneManifestPath(args.laneId));
          } catch {
            if (
              !isExistingPoolInPlace(projectRoot, poolRoot) ||
              !isPoolDirInPlace(projectRoot, manifestsDir) ||
              !isPoolDirInPlace(projectRoot, laneManifestsDir)
            ) {
              throw new Error("The hot spare pool is no longer at its own place.");
            }
            fs.copyFileSync(srcManifest, laneManifestPath(args.laneId));
            if (isAtOwnPlace(projectRoot, manifestsDir)) fs.rmSync(srcManifest, { force: true });
          }
          try {
            // For maintenance it is as new as the lane. A rename doesn't say so on every disk, such as exFAT.
            const now = new Date();
            if (isPoolDirInPlace(projectRoot, laneManifestsDir)) fs.utimesSync(laneManifestPath(args.laneId), now, now);
          } catch {
            // Its `ctime` says so on the others.
          }
        }

        const provenance: LaneSpareProvenance = {
          version: 1,
          laneId: args.laneId,
          worktreePath: canonicalTarget,
          claimedFromSpare: true,
          claimedAt: new Date().toISOString(),
          depRoots: activeDepRoots,
          verifiedInstalls: activeVerifiedInstalls,
          unusedInstalls: activeVerifiedInstalls.map((entry) => entry.path),
          lockfileHashes: activeLockfileHashes,
          ...(laneManifestFileName ? { depManifestFile: laneManifestFileName } : {}),
        };
        const savedProvenance = saveLaneProvenance(provenance);
        if (!savedProvenance && (activeDepRoots.length > 0 || activeVerifiedInstalls.length > 0)) {
          throw new Error("Could not persist hot spare package provenance for claimed lane.");
        }

        if (activeDepRoots.length > 0) {
          freshClaimDepHandoffs.set(args.laneId, {
            depRoots: new Set(activeDepRoots),
            usedKeys: new Set(),
            claimedAtMs: Date.now(),
          });
        }

        if (isAtOwnPlace(projectRoot, slotsDir)) fs.rmSync(metaFile, { force: true });

        const totalMs = Math.round((performance.now() - totalT0) * 100) / 100;
        logger.info("lane.hot_spare.claimed", {
          laneId: args.laneId,
          slotId,
          spare_pool_hit: true,
          spare_claim_ms: claimMs,
          spare_advance_ms: advanceMs,
          totalMs,
          sameSha: freshMeta.baseSha === targetSha,
          depRootsCount: activeDepRoots.length,
        });

        return {
          hit: true,
          slotId,
          claimMs,
          advanceMs,
          totalMs,
          baseSha: freshMeta.baseSha,
          targetSha,
          depRoots: activeDepRoots,
          lockfileHashes: activeLockfileHashes,
        };
      } catch (error) {
        // Without the lock, a slot this claim never moved is another worker's to clean up.
        const ownsSlot = movedFolder || lock.isOurs();
        cleanUp(slotId, () => {
          if (movedAdmin && newAdminId) removeGitAdminDirSafe(eligibility.commonGitDir, newAdminId);
          if (ownsSlot) removeGitAdminDirSafe(eligibility.commonGitDir, freshMeta.gitWorktreeId);
        });
        // The lane gets an ordinary worktree now, which has nothing from this spare.
        cleanUp(slotId, () => cleanupLaneRecycleArtifacts(args.laneId));

        let occupiedTargetError: Error | null = null;
        const inspectMovedTarget = (): "ours" | "absent" | "other" | "unknown" => {
          const st = lstatSafe(args.targetWorktreePath);
          if (st === undefined) return "absent";
          if (st === "error") return "unknown";
          if (st.isSymbolicLink()) return "other";
          try {
            const live = fs.realpathSync.native(args.targetWorktreePath);
            return !movedTargetRealPath || pathsEqual(live, movedTargetRealPath) ? "ours" : "other";
          } catch (inspectErr) {
            return (inspectErr as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? "absent" : "unknown";
          }
        };
        if (movedFolder) {
          let renameCleanupErr: unknown = null;
          try {
            const quarantined =
              isPoolDirInPlace(projectRoot, quarantineDir) &&
              quarantineAndRemoveInBackground(args.targetWorktreePath, `${slotId}-target`, {
                isSourceInPlace: () => inspectMovedTarget() === "ours",
                isQuarantineInPlace: () => isPoolDirInPlace(projectRoot, quarantineDir),
                noInPlaceFallback: true,
              });
            if (!quarantined && inspectMovedTarget() === "ours") {
              // Synchronously vacate `args.targetWorktreePath` into a sibling `.ade-deleting-*`
              // path before returning so the next slot or fallback `git worktree add` never
              // collides with an occupied path or a racing background delete on the target path.
              const siblingTrash = path.join(
                path.dirname(args.targetWorktreePath),
                deletingTrashName(path.basename(args.targetWorktreePath)),
              );
              let movedToSibling = false;
              let siblingRealPath: string | undefined;
              try {
                if (args.signal?.aborted) {
                  if (inspectMovedTarget() !== "ours") {
                    throw Object.assign(new Error("Claim rollback target changed before rename."), { code: "ECHANGED" });
                  }
                  renameSyncFn(args.targetWorktreePath, siblingTrash);
                } else {
                  await renameWithWindowsRetry(args.targetWorktreePath, siblingTrash, {
                    platform,
                    renameSyncFn: (src, dst) => {
                      if (inspectMovedTarget() !== "ours") {
                        throw Object.assign(new Error("Claim rollback target changed before rename."), { code: "ECHANGED" });
                      }
                      renameSyncFn(src, dst);
                    },
                    sleepFn,
                  });
                }
                movedToSibling = true;
                siblingRealPath = safeRealpathSync(siblingTrash);
              } catch (err) {
                movedToSibling = false;
                renameCleanupErr = err;
              }
              if (movedToSibling) {
                removeLaneTrashInBackground(
                  siblingTrash,
                  logger,
                  siblingRealPath ? { expectedRealPath: siblingRealPath } : undefined,
                );
              } else if (args.signal?.aborted && inspectMovedTarget() === "ours") {
                // Cancelled create: never stall the worktree mutex waiting on a busy folder.
                removeLaneTrashInBackground(
                  args.targetWorktreePath,
                  logger,
                  movedTargetRealPath ? { expectedRealPath: movedTargetRealPath } : undefined,
                );
              }
            }
          } catch (cleanupErr) {
            renameCleanupErr = cleanupErr;
          }
          if (renameCleanupErr) {
            logger.warn("lane.hot_spare.claim_rollback_cleanup_failed", {
              slotId,
              error: renameCleanupErr instanceof Error ? renameCleanupErr.message : String(renameCleanupErr),
            });
          }
          if (!args.signal?.aborted) {
            const postState = inspectMovedTarget();
            // When both renames fail (e.g. a busy handle holds the folder open) or target
            // inspection is inconclusive, do NOT run an in-process recursive `rm` under the
            // worktree mutex and do NOT return a normal claim miss: propagate `occupiedTargetError`
            // so the slot loop stops (preserving other spares) and `laneService` handles cleanup
            // off-process outside `claimSpare`.
            if (postState === "ours" || postState === "unknown") {
              const detail = renameCleanupErr
                ? renameCleanupErr instanceof Error
                  ? renameCleanupErr.message
                  : String(renameCleanupErr)
                : "";
              occupiedTargetError = new Error(
                `Could not vacate rolled-back lane folder ${args.targetWorktreePath}${detail ? `: ${detail}` : "."}`,
                { cause: error },
              );
            }
          }
        }
        if (ownsSlot) {
          cleanUp(slotId, () => quarantineAndRemoveInBackground(dir, `${slotId}-slot`));
        }

        if (branchCreatedByThisClaim && !args.branchPreexisted) {
          await runGit(["branch", "-D", args.branchRef], {
            cwd: projectRoot,
            timeoutMs: 10_000,
          })
            .then((res) => {
              if (res.exitCode !== 0) {
                const detail = (res.stderr || res.stdout).trim().slice(0, 200);
                const meta = {
                  branchRef: args.branchRef,
                  exitCode: res.exitCode,
                  error: detail,
                };
                if (BRANCH_NOT_FOUND_ERROR_RE.test(detail) || isExpectedHotSpareOsError(detail)) {
                  logger.warn("lane.hot_spare.rollback_branch_delete_failed", meta);
                } else {
                  logger.error("lane.hot_spare.rollback_branch_delete_failed", meta);
                }
              }
            })
            .catch((branchErr) => {
              const meta = {
                branchRef: args.branchRef,
                error: branchErr instanceof Error ? branchErr.message : String(branchErr),
              };
              if (isExpectedHotSpareOsError(branchErr)) {
                logger.warn("lane.hot_spare.rollback_branch_delete_failed", meta);
              } else {
                logger.error("lane.hot_spare.rollback_branch_delete_failed", meta);
              }
            });
        }

        if (ownsSlot) {
          cleanUp(slotId, () => {
            if (isAtOwnPlace(projectRoot, slotsDir)) fs.rmSync(metaFile, { force: true });
          });
          cleanUp(slotId, () => {
            if (isAtOwnPlace(projectRoot, manifestsDir)) fs.rmSync(slotManifestPath(slotId), { force: true });
          });
        }

        if (args.signal?.aborted) throw error;

        lastFailureReason = error instanceof Error ? error.message : String(error);
        lastSignalReason = claimRollbackSignalReason(error);
        const rollbackMeta = {
          laneId: args.laneId,
          slotId,
          spare_pool_hit: false,
          spare_fallback_reason: lastSignalReason,
          error: lastFailureReason,
        };
        if (isExpectedHotSpareOsError(error)) {
          logger.warn("lane.hot_spare.claim_rollback", rollbackMeta);
        } else {
          logger.error("lane.hot_spare.claim_rollback", rollbackMeta);
        }
        if (isAlreadyExistsBranchError(error)) {
          // Keep throwing the branch-conflict error so `laneService` recognizes it as a
          // conflict and never deletes the other process's existing branch. Because
          // `laneService` skips failure cleanup on conflicts, schedule pinned off-process
          // background removal for our moved spare folder if both renames failed.
          if (movedFolder && inspectMovedTarget() === "ours") {
            removeLaneTrashInBackground(
              args.targetWorktreePath,
              logger,
              movedTargetRealPath ? { expectedRealPath: movedTargetRealPath } : undefined,
            );
          }
          throw error;
        }
        if (occupiedTargetError) throw occupiedTargetError;
        return null;
      }
    };

    for (const { slotId } of readyMetas) {
      if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, slotsDir)) {
        lastFailureReason = "disabled";
        lastSignalReason = "disabled";
        break;
      }
      if (lstatSafe(args.targetWorktreePath) !== undefined) {
        lastFailureReason = `Target worktree path already exists: ${args.targetWorktreePath}`;
        lastSignalReason = "target-exists";
        break;
      }
      const lock = holdLockFile(
        slotClaimLockPath(slotId),
        { laneId: args.laneId, targetWorktreePath: args.targetWorktreePath },
        platform,
        undefined,
        () => isAtOwnPlace(projectRoot, slotsDir),
      );
      if (!lock) continue;
      try {
        const claimed = await claimSlot(slotId, lock);
        if (claimed) return claimed;
      } finally {
        lock.release();
      }
    }

    logger.info("lane.hot_spare.claim_fallback", {
      laneId: args.laneId,
      spare_pool_hit: false,
      spare_fallback_reason: lastFailureReason,
    });
    forwardSignalToSentry(
      "lane.hot_spare.claim_fallback",
      { reason: lastSignalReason, platform },
      lastSignalReason,
    );
    return { hit: false, fallbackReason: lastFailureReason };
  };

  /** The lane's record, or null when it has none that can be used: then nothing from a spare is. */
  const getLaneProvenance = (laneId: string): LaneSpareProvenance | null => {
    const meta = readJsonFileSafe<unknown>(laneMetaPath(laneId));
    return isLaneProvenance(meta, laneId) ? { ...meta, unusedInstalls: meta.unusedInstalls ?? [] } : null;
  };

  /**
   * The same before an install or a change to the record, null only when the lane has no record. Throws when
   * the record can't say which copies are there: the install must not run on top of one.
   */
  const readProvenanceForCleanup = (laneId: string): LaneSpareProvenance | null => {
    const file = laneMetaPath(laneId);
    let meta: unknown = null;
    try {
      meta = readJsonFile(file);
    } catch {
      // A program holds it.
    }
    if (meta === undefined) return null;
    if (isLaneProvenance(meta, laneId)) return meta;
    throw new Error(`DAEX can't read its record of the packages in this lane: ${file}. Close any program that has this file open, or delete the file, then run the lane's setup again.`);
  };

  const saveLaneProvenance = (provenance: LaneSpareProvenance): boolean => {
    if (!isPoolDirInPlace(projectRoot, laneManifestsDir)) {
      return false;
    }
    writeFileAtomic(laneMetaPath(provenance.laneId), JSON.stringify(provenance, null, 2));
    return true;
  };

  /** "unreadable" when the manifest is damaged, or a program holds it. */
  const readSavedManifest = (provenance: LaneSpareProvenance): DepTreeManifest | "missing" | "unreadable" => {
    if (!provenance.depManifestFile) return "missing";
    let saved: unknown;
    try {
      saved = readJsonFile(path.join(laneManifestsDir, provenance.depManifestFile));
    } catch {
      return "unreadable";
    }
    if (saved === undefined) return "missing";
    return isDepTreeManifest(saved) ? saved : "unreadable";
  };

  /**
   * Whether `norm` in the lane is still as the saved manifest says. "unreadable"
   * when that can't be told, as when a program holds the folder or the manifest,
   * or when the manifest is gone or doesn't have `norm`. With `lockfileHashes`, the
   * manifest must also be of the packages for those lockfiles.
   */
  const compareWithSavedManifest = async (
    worktreePath: string,
    provenance: LaneSpareProvenance,
    norm: string,
    lockfileHashes?: Record<string, string>,
  ): Promise<"same" | "changed" | "unreadable"> => {
    const savedManifest = readSavedManifest(provenance);
    if (typeof savedManifest === "string") return "unreadable";
    const picked = pickDepTreeRoots(savedManifest, [norm]);
    if (picked.roots.length === 0) return "unreadable";
    if (lockfileHashes && !lockfileHashesMatch(lockfileHashes, picked.lockfileHashes)) return "changed";
    const verified = await verifyDepTreeManifest(worktreePath, picked);
    if (verified.ok) return "same";
    return verified.reason === "root-missing" || verified.reason === "walk-error" ? "unreadable" : "changed";
  };

  /**
   * Whether `depRelPath` in the lane is still the spare's copy, so `consumer`
   * has nothing to do. An npm install needs a copy proven to be such an install.
   */
  const canReuseClaimedDepRoot = async (
    laneId: string,
    worktreePath: string,
    depRelPath: string,
    consumer: DepRootConsumer = "copy-paths",
  ): Promise<boolean> => {
    const asked = normalizeDepRootRelPath(depRelPath);
    if (!asked) return false;
    // As the record spells it, and so also its lockfiles and the manifest.
    const norm = getLaneProvenance(laneId)?.depRoots.find((root) => pathsEqual(root, asked));
    if (!norm) return false;

    const fullDepPath = path.join(worktreePath, ...norm.split("/"));
    try {
      const stat = await nonAsarFs.promises.lstat(fullDepPath);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    } catch {
      return false;
    }

    const currentHashes = await computeLockfileHashes(worktreePath, [norm]);
    // Read only here: nothing waits from now until the manifest that it names is read. A new record
    // in between would take that one away.
    const provenance = getLaneProvenance(laneId);
    if (!provenance?.claimedFromSpare || !provenance.depRoots.includes(norm)) return false;
    if (consumer !== "copy-paths") {
      const verified = readVerifiedInstalls(provenance.verifiedInstalls, provenance.depRoots).find((entry) => entry.path === norm);
      if (!verified || (verified.ignoreScripts && !consumer.npmInstall.ignoreScripts)) return false;
    }
    // Also one that is gone since: then the install would not be the same either.
    const relevantExpected = lockfileHashesOf(provenance.lockfileHashes, norm);
    if (!lockfileHashesMatch(relevantExpected, currentHashes)) return false;

    /** From now on the copy is the lane's own: no later install takes it away. */
    const markUsed = (): boolean => {
      const now = getLaneProvenance(laneId);
      if (now?.unusedInstalls && hasDepRoot(now.unusedInstalls, norm)) {
        return saveLaneProvenance({ ...now, unusedInstalls: now.unusedInstalls.filter((root) => !pathsEqual(root, norm)) });
      }
      return true;
    };

    // Fast one-time handoff immediately after claimSpare (during the lane's
    // initial setup before any user/agent code has run: `endFreshHandoff`
    // tells when a setup command starts). Any subsequent rerun
    // of initEnv verifies the full saved dependency manifest so deleted or
    // corrupted packages inside `node_modules` are never silently skipped.
    const handoff = freshClaimDepHandoffs.get(laneId);
    const consumeKey = `${consumer === "copy-paths" ? consumer : "install"}:${norm}`;
    if (
      handoff &&
      handoff.depRoots.has(norm) &&
      !handoff.usedKeys.has(consumeKey) &&
      Date.now() - handoff.claimedAtMs <= FRESH_CLAIM_HANDOFF_TTL_MS
    ) {
      if (!markUsed()) return false;
      handoff.usedKeys.add(consumeKey);
      return true;
    }

    return (await compareWithSavedManifest(worktreePath, provenance, norm, relevantExpected)) === "same" && markUsed();
  };

  /**
   * A command of the lane's setup starts, and it may change anything. From now on
   * a copy is only used when every file in it is still as it was copied.
   */
  const endFreshHandoff = (laneId: string): void => {
    freshClaimDepHandoffs.delete(laneId);
  };

  /**
   * Move an unused copy out of the way, if the folder at `root` still is that
   * copy. One that someone replaced, or changed since, is theirs and stays.
   * "stuck" when it is still there, or when that can't be told.
   */
  const clearUnusedCopy = async (
    provenance: LaneSpareProvenance,
    root: string,
    isFresh: boolean,
  ): Promise<"cleared" | "not-the-copy" | "stuck"> => {
    const { worktreePath } = provenance;
    const folder = path.join(worktreePath, ...root.split("/"));
    try {
      // The lane's path is a real one: with another real path, a link leads somewhere else.
      if (!pathsEqual(fs.realpathSync.native(folder), folder)) return "not-the-copy";
    } catch (error) {
      return isMissingError(error) ? "not-the-copy" : "stuck";
    }
    if (!isFresh) {
      const state = await compareWithSavedManifest(worktreePath, provenance, root);
      if (state !== "same") return state === "changed" ? "not-the-copy" : "stuck";
    }
    return (await moveDepRootAside(worktreePath, root, "declined-dep")) ? "cleared" : "stuck";
  };

  const takeUnusedCopiesAway = async (laneId: string, worktreePath: string, goes: (depRoot: string) => boolean): Promise<void> => {
    // Right after the claim nobody has worked in the lane. That holds for this try only: whatever
    // fails from here on, someone may replace the packages before the next one.
    const handoff = freshClaimDepHandoffs.get(laneId);
    freshClaimDepHandoffs.delete(laneId);
    const isNewLane = handoff !== undefined && Date.now() - handoff.claimedAtMs <= FRESH_CLAIM_HANDOFF_TTL_MS;

    const provenance = readProvenanceForCleanup(laneId);
    const going = provenance?.unusedInstalls?.filter(goes) ?? [];
    if (!provenance || going.length === 0) {
      if (handoff) freshClaimDepHandoffs.set(laneId, handoff);
      return;
    }
    // Another folder can be at the lane's path now. When that can't be told, this throws.
    if (!pathsEqual(fs.realpathSync.native(worktreePath), provenance.worktreePath)) return;

    // First, so whatever happens to the folder, no step is skipped for it.
    const isStaying = (root: string): boolean => !hasDepRoot(going, root);
    if (!saveLaneProvenance({
      ...provenance,
      depRoots: provenance.depRoots.filter(isStaying),
      verifiedInstalls: provenance.verifiedInstalls?.filter((entry) => isStaying(entry.path)),
    })) {
      throw new Error(`DAEX can't update its record of the packages in this lane: ${laneMetaPath(laneId)}. Check the lane's pool folder and run the lane's setup again.`);
    }

    const outcomes: Record<string, "cleared" | "not-the-copy" | "stuck"> = {};
    for (const root of going) outcomes[root] = await clearUnusedCopy(provenance, root, isNewLane && handoff.depRoots.has(root));
    const stuck = going.filter((root) => outcomes[root] === "stuck");
    const now = getLaneProvenance(laneId);
    const updatedUnused = !now || saveLaneProvenance({ ...now, unusedInstalls: now.unusedInstalls?.filter((root) => isStaying(root) || stuck.includes(root)) });
    logger.info("lane.hot_spare.dep_copy_declined", { laneId, outcomes });
    if (stuck.length > 0) {
      throw new Error(`The packages in ${stuck.join(", ")} could not be cleared for a fresh install. Another program may have them open: close it, or delete the folder, then run the lane's setup again.`);
    }
    if (!updatedUnused) {
      throw new Error(`DAEX can't update its record of the packages in this lane: ${laneMetaPath(laneId)}. Check the lane's pool folder and run the lane's setup again.`);
    }
  };

  /**
   * One at a time in each lane: a second one must not move the folder that an install after the
   * first one is filling, nor change the lane's record while another one works from it.
   */
  const laneTurns = new Map<string, Promise<void>>();
  const inLaneTurn = (laneId: string, work: () => Promise<void>): Promise<void> => {
    const run = (laneTurns.get(laneId) ?? Promise.resolve()).then(work);
    const ended = run.catch(() => {}).then(() => {
      if (laneTurns.get(laneId) === ended) laneTurns.delete(laneId);
    });
    laneTurns.set(laneId, ended);
    return run;
  };
  const takeAwayInTurn = (...args: Parameters<typeof takeUnusedCopiesAway>): Promise<void> =>
    inLaneTurn(args[0], () => takeUnusedCopiesAway(...args));

  /**
   * Before an install that the spare's copies can't stand in for: take away the
   * one in `depRoot`, or all of them when the install may fill any folder. So it
   * starts from no packages, as in a lane without a spare. `npm install` would
   * build on them instead, and run no install script of a package that is already
   * there. Only copies made for an install, not yet used in this lane and not
   * changed by anyone, go. Throws when one can't be moved: the install must not run on top of it.
   */
  const dropUnusedInstallCopies = (laneId: string, worktreePath: string, depRoot?: string): Promise<void> =>
    takeAwayInTurn(laneId, worktreePath, (root) => depRoot === undefined || pathsEqual(root, depRoot));

  /**
   * At the start of a lane's setup: take away the copies for installs that this
   * setup doesn't have. A spare is made for the default template, and another one
   * may install in its setup script, on top of what is there. Throws like
   * `dropUnusedInstallCopies`.
   */
  const keepOnlyAskedInstallCopies = (laneId: string, worktreePath: string, asked: readonly SpareDepRoot[]): Promise<void> => {
    const keep = asked.map((root) => (typeof root === "string" ? root : root.path));
    // Setup ran before, and whatever stopped it, someone may have worked in the lane since.
    const handoff = freshClaimDepHandoffs.get(laneId);
    if (handoff?.usedKeys.has("setup")) endFreshHandoff(laneId);
    handoff?.usedKeys.add("setup");
    return takeAwayInTurn(laneId, worktreePath, (root) => !hasDepRoot(keep, root));
  };

  /**
   * Add folders that the lane's setup copied itself to its record. What the record
   * says about the spare's other copies stays: they may still stand in for an
   * install, or have to go before one.
   */
  const recordLaneDepManifest = (laneId: string, worktreePath: string, depRoots: string[]): Promise<void> =>
    inLaneTurn(laneId, () => recordCopiedDepRoots(laneId, worktreePath, depRoots));

  const recordCopiedDepRoots = async (laneId: string, worktreePath: string, depRoots: string[]): Promise<void> => {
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
    // Nor through a link: what is written there is never removed again.
    if (validRoots.length === 0 || !isHotSparePoolInPlace(projectRoot, poolRoot)) return;

    ensurePoolDirs();
    const before = readProvenanceForCleanup(laneId);
    const copied = await buildDepTreeManifest(worktreePath, validRoots, before?.depRoots);
    // Again: a link can have taken its place meanwhile.
    if (!isHotSparePoolInPlace(projectRoot, poolRoot)) return;
    const isCopiedOver = (root: string): boolean =>
      copied.roots.some((other) => isPathInside(root, other) || isPathInside(other, root));
    const hashesNow = (root: string): Record<string, string> => lockfileHashesOf(copied.lockfileHashes, root);

    // Nothing waits from here on, so the record can't change before it is saved.
    const existing = readProvenanceForCleanup(laneId);
    // The lane was deleted meanwhile.
    if (before && !existing) return;
    const unusedInstalls = existing?.unusedInstalls?.filter((root) => !isCopiedOver(root)) ?? [];
    const saved = existing ? readSavedManifest(existing) : "missing";
    if (saved === "unreadable" && (unusedInstalls.length > 0 || existing?.depRoots.some((root) => !isCopiedOver(root)))) {
      // Without it nobody could tell any more whether these are still the spare's copies. It may only be held for a
      // moment, so the record keeps what it says of them.
      throw new Error("The lane's manifest of its packages can't be read.");
    }
    // The record has one hash for a lockfile. So another copy only stays in use when the record and the manifest
    // both have it for the lockfiles that are there now: else the new hash would say that of packages for the old
    // one.
    const keptDepRoots = existing && typeof saved !== "string"
      ? existing.depRoots.filter((root) => !isCopiedOver(root) && hasDepRoot(saved.roots, root)
        && [existing, saved].every(({ lockfileHashes }) => lockfileHashesMatch(lockfileHashesOf(lockfileHashes, root), hashesNow(root))))
      : [];
    // Without a lockfile nothing says what a copy holds, and a spare would only have it by another one's lockfile.
    const recorded = pickDepTreeRoots(copied, copied.roots.filter((root) => Object.keys(hashesNow(root)).length > 0));
    const depRootsNow = [...keptDepRoots, ...recorded.roots].sort();
    const manifest: DepTreeManifest = {
      ...(typeof saved === "string" ? recorded : mergeDepTreeManifests(pickDepTreeRoots(saved, [...keptDepRoots, ...unusedInstalls]), recorded)),
      lockfileHashes: Object.assign({}, ...depRootsNow.map(hashesNow)),
    };
    // A new file, so the record always names the manifest it was written with, also after a crash between the two.
    // Until the record names it, the marker keeps other processes' maintenance from removing it.
    const manifestFile = `${laneId}.${randomBytes(4).toString("hex")}.dep-manifest.json`;
    const manifestPath = path.join(laneManifestsDir, manifestFile);
    const markerPath = `${manifestPath}${MANIFEST_WRITING_SUFFIX}`;

    const provenance: LaneSpareProvenance = {
      version: 1,
      laneId,
      worktreePath: safeRealpathSync(worktreePath),
      claimedFromSpare: existing?.claimedFromSpare ?? false,
      claimedAt: existing?.claimedAt ?? new Date().toISOString(),
      depRoots: depRootsNow,
      verifiedInstalls: existing?.verifiedInstalls?.filter((entry) => hasDepRoot(keptDepRoots, entry.path)),
      unusedInstalls,
      lockfileHashes: manifest.lockfileHashes,
      depManifestFile: manifestFile,
    };
    let isSaved = false;
    const token = randomUUID();
    manifestWritersInUse.add(token);
    try {
      if (!isPoolDirInPlace(projectRoot, laneManifestsDir)) return;
      writeFileAtomic(markerPath, JSON.stringify({ pid: process.pid, token }));
      writeFileAtomic(manifestPath, JSON.stringify(manifest));
      isSaved = saveLaneProvenance(provenance);
    } finally {
      // From here on maintenance may remove the marker, should a program hold it now.
      manifestWritersInUse.delete(token);
      if (!isSaved) removeLaneFile(laneId, manifestPath);
      removeLaneFile(laneId, markerPath);
    }
    if (!isSaved) return;
    // Only the one this record took the place of. Any other can be the one that another process's record names by
    // now; what a crash left, maintenance removes.
    const old = existing?.depManifestFile;
    if (old && old !== manifestFile && laneIdOfManifest(old) === laneId) removeLaneFile(laneId, path.join(laneManifestsDir, old));
  };

  /**
   * Never throws: a file that a program holds is left for maintenance, and nothing after it is held up. Nor does it
   * remove one through a link that took the place of a pool folder: a lane's files also go when the pool is off for that.
   */
  const removeLaneFile = (laneId: string, file: string): void => {
    try {
      removeFileWithRetry(file, () => isAtOwnPlace(projectRoot, path.dirname(file)));
    } catch (error) {
      logger.warn("lane.hot_spare.lane_file_cleanup_failed", { laneId, file: path.basename(file), error: errorMessageOf(error) });
    }
  };

  /** Remove all the lane's manifests and their markers, also those a crash left. */
  const removeLaneManifests = (laneId: string): void => {
    if (!isAtOwnPlace(projectRoot, laneManifestsDir)) return;
    let names: string[] = [];
    try {
      names = fs.readdirSync(laneManifestsDir);
    } catch {
      // No lane had one yet.
    }
    for (const name of names) if (laneIdOfManifest(name) === laneId) removeLaneFile(laneId, path.join(laneManifestsDir, name));
  };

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
      if (!isHotSparePoolInPlace(projectRoot, poolRoot)) return;
      ensurePoolDirs();
      if (!isAtOwnPlace(projectRoot, recycleIndexDir)) return;
      fs.copyFileSync(srcIndex, recycleIndexPath(laneId));
    } catch {
      // Best-effort acceleration only; recycle works fine without it.
    }
  };

  const cleanupLaneRecycleArtifacts = (laneId: string): void => {
    freshClaimDepHandoffs.delete(laneId);
    removeLaneFile(laneId, laneMetaPath(laneId));
    removeLaneManifests(laneId);
    removeLaneFile(laneId, recycleIndexPath(laneId));
  };

  /**
   * Attempt to safely recycle a renamed-aside deleted lane back into
   * `.ade/worktrees/.spare-pool/`. Fails closed on ANY integrity mismatch or
   * git error and delegates to `fallbackRemove`.
   */
  const recycleOrRemoveTrash = async (args: RecycleLaneArgs): Promise<RecycleLaneResult> => {
    const t0 = performance.now();
    const { laneId, trashPath, fallbackRemove } = args;
    let movedToSlot = false;
    let newSlotId = "";
    let newSlotDir = "";
    let slotExpectedRealPath: string | undefined;
    let slotLock: HeldLock | null = null;
    let trashExpectedRealPath: string | undefined;
    {
      const st = lstatSafe(trashPath);
      if (st && st !== "error" && st.isSymbolicLink()) {
        // Never move a symlink/junction into `slots/` (it would leak as a linked slot) and never
        // recursively delete its target. Unlink only the link itself and reject cleanly.
        try {
          fs.unlinkSync(trashPath);
        } catch {
          // Best-effort unlink of the link itself.
        }
        cleanupLaneRecycleArtifacts(laneId);
        logger.info("lane.hot_spare.recycle_rejected", {
          laneId,
          spare_recycle_hit: false,
          spare_recycle_reject_reason: "linked-trash",
        });
        return { recycled: false, reason: "linked-trash" };
      }
      if (st && st !== "error") {
        try {
          trashExpectedRealPath = fs.realpathSync.native(trashPath);
        } catch {
          trashExpectedRealPath = undefined;
        }
      }
    }

    const handoffSlotToFallbackRemove = (): void => {
      if (movedToSlot) {
        const st = lstatSafe(newSlotDir);
        if (!st || st === "error" || st.isSymbolicLink() || !isAtOwnPlace(projectRoot, newSlotDir)) return;
        let liveRealPath: string;
        try {
          liveRealPath = fs.realpathSync.native(newSlotDir);
        } catch {
          return;
        }
        if (slotExpectedRealPath && liveRealPath !== slotExpectedRealPath) return;
        if (isPoolDirInPlace(projectRoot, quarantineDir)) {
          try {
            fs.mkdirSync(quarantineDir, { recursive: true });
            if (isPoolDirInPlace(projectRoot, quarantineDir)) {
              const quarantineRealPath = fs.realpathSync.native(quarantineDir);
              const targetName = `${newSlotId}-recycle-reject-${randomBytes(4).toString("hex")}`;
              const quarantined = path.join(quarantineDir, targetName);
              const expectedTargetRealPath = path.join(quarantineRealPath, targetName);
              renameSyncFn(newSlotDir, quarantined);
              if (isPoolDirInPlace(projectRoot, quarantineDir)) {
                fallbackRemove(quarantined, { expectedRealPath: expectedTargetRealPath });
              }
              return;
            }
          } catch {
            // Fall through to in-place fallbackRemove on `newSlotDir` below if still at its own place.
          }
        }
        const retryStat = lstatSafe(newSlotDir);
        if (!retryStat || retryStat === "error" || retryStat.isSymbolicLink() || !isAtOwnPlace(projectRoot, newSlotDir)) return;
        try {
          if (fs.realpathSync.native(newSlotDir) !== liveRealPath) return;
        } catch {
          return;
        }
        fallbackRemove(newSlotDir, { expectedRealPath: liveRealPath });
        return;
      }
      const trashStat = lstatSafe(trashPath);
      if (!trashStat || trashStat === "error" || trashStat.isSymbolicLink()) return;
      if (trashExpectedRealPath) {
        try {
          if (fs.realpathSync.native(trashPath) !== trashExpectedRealPath) return;
        } catch {
          return;
        }
      }
      fallbackRemove(trashPath, trashExpectedRealPath ? { expectedRealPath: trashExpectedRealPath } : undefined);
    };

    const reject = (reason: string, extra: Record<string, unknown> = {}): RecycleLaneResult => {
      cleanupLaneRecycleArtifacts(laneId);
      handoffSlotToFallbackRemove();
      logger.info("lane.hot_spare.recycle_rejected", {
        laneId,
        spare_recycle_hit: false,
        spare_recycle_reject_reason: reason,
        ...extra,
      });
      if (!SILENT_RECYCLE_SKIP_REASONS.has(reason)) {
        forwardSignalToSentry(
          "lane.hot_spare.recycle_rejected",
          { reason, platform },
          reason,
        );
      }
      return { recycled: false, reason };
    };

    if (stopped) return reject("stopped");
    const cfg = effectiveConfig();
    if (!cfg.enabled) return reject("disabled");

    const readyCount = listSlotMetas().filter((m) => m.state === "ready").length;
    if (readyCount + recyclingCount >= cfg.targetCount) return reject("pool-full");

    const claimed = getLaneProvenance(laneId);
    if (!claimed) return reject("no-provenance");

    recyclingCount += 1;
    newSlotId = `spare-${randomBytes(4).toString("hex")}`;
    newSlotDir = slotDirPath(newSlotId);
    const newAdminId = `ade-${newSlotId}`;
    let commonGitDir: string | null = null;
    let createdAdmin = false;

    try {
      if (!isHotSparePoolInPlace(projectRoot, poolRoot)) return reject("disabled");
      ensurePoolDirs();
      if (!isExistingPoolInPlace(projectRoot, poolRoot)) return reject("disabled");
      // Hold the slot lock through publication AND move the renamed-aside
      // folder out of `.ade-deleting-*` BEFORE any slow async check so neither
      // `sweepLaneDeletingTrash` nor `runHotSpareRecoveryAndMaintenance` can
      // race recycling.
      slotLock = holdLockFile(
        slotClaimLockPath(newSlotId),
        { laneId: `recycle:${laneId}`, targetWorktreePath: newSlotDir },
        platform,
        undefined,
        () => isAtOwnPlace(projectRoot, slotsDir),
      );
      if (!slotLock) {
        return reject("slot-lock-contended");
      }

      try {
        await stopWorktreeFsmonitorBestEffort(trashPath, platform);
        if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, slotsDir)) {
          return reject("disabled");
        }
        await renameWithWindowsRetry(trashPath, newSlotDir, {
          platform,
          renameSyncFn: (src, dst) => {
            if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, slotsDir)) {
              throw Object.assign(new Error("Hot spare pool is no longer at its own place."), { code: "ECHANGED" });
            }
            const srcStat = lstatSafe(src);
            if (!srcStat || srcStat === "error" || srcStat.isSymbolicLink()) {
              throw Object.assign(new Error("Recycle trash source changed before rename."), { code: "ELINKEDTRASH" });
            }
            if (trashExpectedRealPath && fs.realpathSync.native(src) !== trashExpectedRealPath) {
              throw Object.assign(new Error("Recycle trash source changed before rename."), { code: "ELINKEDTRASH" });
            }
            renameSyncFn(src, dst);
          },
          sleepFn,
        });
        movedToSlot = true;
        slotExpectedRealPath = safeRealpathSync(newSlotDir);
      } catch (renameErr) {
        const code = (renameErr as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ECHANGED") return reject("disabled");
        if (code === "ELINKEDTRASH") return reject("linked-trash");
        return reject("rename-in-use", {
          error: renameErr instanceof Error ? renameErr.message : String(renameErr),
        });
      }

      const freeBytes = await getFreeDiskBytesFn(worktreesDir);
      if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, newSlotDir)) {
        return reject("disabled");
      }
      if (freeBytes !== null && freeBytes < cfg.minFreeDiskBytes) {
        return reject("low-disk", { freeDiskBytes: freeBytes });
      }

      const eligibility = await checkHotSpareEligibility(projectRoot, { enabled: cfg.enabled });
      if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, newSlotDir)) {
        return reject("disabled");
      }
      if (!eligibility.eligible) return reject(`ineligible:${eligibility.reason}`);
      commonGitDir = eligibility.commonGitDir;

      let verifiedManifest: DepTreeManifest | null = null;
      let verifiedDepRoots: string[] = [];
      // Read again: a new record since then took the old one's manifest away.
      const provenance = getLaneProvenance(laneId) ?? claimed;
      if (provenance.depRoots.length > 0) {
        if (!provenance.depManifestFile) return reject("missing-dep-manifest");
        if (!isAtOwnPlace(projectRoot, laneManifestsDir)) return reject("disabled");
        const manifestFilePath = path.join(laneManifestsDir, provenance.depManifestFile);
        const saved = readJsonFileSafe<unknown>(manifestFilePath);
        if (!isDepTreeManifest(saved)) return reject("unreadable-dep-manifest");
        // What the lane doesn't use, or what was made for other lockfiles than the record says, goes with the
        // lane's other files.
        const manifest = pickDepTreeRoots(saved, provenance.depRoots.filter((root) =>
          lockfileHashesMatch(lockfileHashesOf(provenance.lockfileHashes, root), lockfileHashesOf(saved.lockfileHashes, root))));
        const verify = await verifyDepTreeManifest(newSlotDir, manifest);
        if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, newSlotDir)) {
          return reject("disabled");
        }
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
      if (!baseSha) return reject("no-base-sha");
      if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, newSlotDir)) {
        return reject("disabled");
      }

      const newAdminDir = path.join(commonGitDir, "worktrees", newAdminId);
      fs.mkdirSync(newAdminDir, { recursive: true });
      createdAdmin = true;
      const canonSlot = safeRealpathSync(newSlotDir);
      const canonAdmin = safeRealpathSync(newAdminDir);
      fs.writeFileSync(path.join(newAdminDir, "commondir"), "../..\n", "utf8");
      fs.writeFileSync(path.join(newAdminDir, "gitdir"), `${gitPathSlash(path.join(canonSlot, ".git"))}\n`, "utf8");
      fs.writeFileSync(path.join(newAdminDir, "HEAD"), `${baseSha}\n`, "utf8");
      fs.writeFileSync(path.join(newAdminDir, "locked"), SPARE_RECYCLE_LOCK_REASON, "utf8");

      const capturedIndex = recycleIndexPath(laneId);
      if (isAtOwnPlace(projectRoot, recycleIndexDir) && fs.existsSync(capturedIndex)) {
        try {
          fs.copyFileSync(capturedIndex, path.join(newAdminDir, "index"));
        } catch {
          // Non-fatal: `git reset --hard` rebuilds the index.
        }
      }

      writeDotGitFileSafe(path.join(canonSlot, ".git"), `gitdir: ${gitPathSlash(canonAdmin)}\n`);

      const resetRes = await runGit(
        ["-c", "checkout.workers=0", "-c", "core.fsmonitor=false", "reset", "--hard", baseSha],
        { cwd: canonSlot, timeoutMs: 10 * 60 * 1000 },
      );
      if (resetRes.exitCode !== 0) {
        throw new Error(`git reset --hard failed: ${(resetRes.stderr || resetRes.stdout).trim()}`);
      }
      if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, newSlotDir)) {
        throw new Error("The hot spare pool is no longer at its own place.");
      }

      // Compare the lane's verified dependency lockfile hashes against the
      // recycled `baseSha`'s lockfiles BEFORE `git clean -ffdx`. If lockfiles
      // changed, do NOT keep old packages under new hashes — let `git clean`
      // remove the stale dep dirs cleanly.
      if (verifiedManifest && verifiedDepRoots.length > 0) {
        const baseLockHashes = await computeLockfileHashes(canonSlot, verifiedDepRoots);
        if (!lockfileHashesMatch(verifiedManifest.lockfileHashes, baseLockHashes)) {
          logger.info("lane.hot_spare.recycle_dropped_stale_deps", {
            laneId,
            slotId: newSlotId,
            depRoots: verifiedDepRoots,
          });
          verifiedManifest = null;
          verifiedDepRoots = [];
        }
      }

      if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, newSlotDir)) {
        throw new Error("The hot spare pool is no longer at its own place.");
      }
      const cleanArgs = ["-c", "core.fsmonitor=false", "clean", "-ffdx"];
      for (const depRoot of verifiedDepRoots) cleanArgs.push("-e", `/${depRoot}`);
      const cleanRes = await runGit(cleanArgs, { cwd: canonSlot, timeoutMs: 10 * 60 * 1000 });
      if (cleanRes.exitCode !== 0) {
        throw new Error(`git clean -ffdx failed: ${(cleanRes.stderr || cleanRes.stdout).trim()}`);
      }

      await primeWorktreeIndex(canonSlot, args.racyWaitMs, newSlotDir);

      const statusRes = await runGit(
        ["-c", "core.fsmonitor=false", "status", "--porcelain", "--untracked-files=all"],
        { cwd: canonSlot, timeoutMs: 60_000 },
      );
      if (statusRes.exitCode !== 0 || statusRes.stdout.trim().length > 0) {
        throw new Error(`Recycled worktree not clean after reset+clean: ${statusRes.stdout.trim().slice(0, 200)}`);
      }
      if (!isExistingPoolInPlace(projectRoot, poolRoot) || !isAtOwnPlace(projectRoot, newSlotDir)) {
        throw new Error("The hot spare pool is no longer at its own place.");
      }

      let newManifestFile: string | undefined;
      let lockfileHashes: Record<string, string> = {};
      if (verifiedManifest && verifiedDepRoots.length > 0) {
        for (const depRoot of verifiedDepRoots) {
          if (!fs.existsSync(path.join(canonSlot, ...depRoot.split("/")))) {
            throw new Error(`Preserved dep root missing after git clean: ${depRoot}`);
          }
        }
        if (!isAtOwnPlace(projectRoot, manifestsDir)) {
          throw new Error("The hot spare pool is no longer at its own place.");
        }
        // Preserve the original verified manifest & lockfileHashes verbatim
        // (already proven equal to `baseSha`'s lockfiles above).
        lockfileHashes = verifiedManifest.lockfileHashes;
        newManifestFile = `${newSlotId}.dep-manifest.json`;
        writeFileAtomic(slotManifestPath(newSlotId), JSON.stringify(verifiedManifest));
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
        verifiedInstalls: readVerifiedInstalls(provenance.verifiedInstalls, verifiedDepRoots),
        lockfileHashes,
        ...(newManifestFile ? { depManifestFile: newManifestFile } : {}),
      };
      assertPublishable(newSlotDir, [slotLock]);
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
      if (createdAdmin && commonGitDir) removeGitAdminDirSafe(commonGitDir, newAdminId);
      handoffSlotToFallbackRemove();
      if (isAtOwnPlace(projectRoot, slotsDir)) fs.rmSync(slotMetaPath(newSlotId), { force: true });
      if (isAtOwnPlace(projectRoot, manifestsDir)) fs.rmSync(slotManifestPath(newSlotId), { force: true });
      cleanupLaneRecycleArtifacts(laneId);
      const reason = error instanceof Error ? error.message : String(error);
      logger.info("lane.hot_spare.recycle_rejected", {
        laneId,
        spare_recycle_hit: false,
        spare_recycle_reject_reason: "recycle-error",
        error: reason,
      });
      forwardSignalToSentry(
        "lane.hot_spare.recycle_rejected",
        { reason: "recycle-error", platform },
        "recycle-error",
      );
      return { recycled: false, reason };
    } finally {
      slotLock?.release();
      recyclingCount = Math.max(0, recyclingCount - 1);
    }
  };

  const recoverAndMaintain = (): Promise<HotSpareMaintenanceResult> =>
    runHotSpareRecoveryAndMaintenance({
      projectRoot,
      worktreesDir,
      poolRoot,
      slotsDir,
      manifestsDir,
      laneManifestsDir,
      recycleIndexDir,
      quarantineDir,
      warmLockPath,
      config: effectiveConfig(),
      platform,
      renameSyncFn,
      getFreeDiskBytesFn,
      listActiveLaneIds,
      getLaneProvenance,
      logger,
    });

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
    if (copyAbort.signal.aborted) copyAbort = new AbortController();
    void recoverAndMaintain()
      .then(() => {
        if (stopped) return;
        const cfg = effectiveConfig();
        if (!cfg.enabled) return;
        if (initialWarmDelayMs <= 0) {
          ensureWarmSpareInBackground();
          return;
        }
        if (initialWarmTimer) clearTimeout(initialWarmTimer);
        initialWarmTimer = setTimeout(() => {
          initialWarmTimer = null;
          if (!stopped) ensureWarmSpareInBackground();
        }, initialWarmDelayMs);
        initialWarmTimer.unref?.();
      })
      .catch((error) => {
        const meta = {
          error: error instanceof Error ? error.message : String(error),
        };
        if (isExpectedHotSpareOsError(error)) {
          logger.warn("lane.hot_spare.startup_recovery_failed", meta);
        } else {
          logger.error("lane.hot_spare.startup_recovery_failed", meta);
        }
      });
    if (!maintenanceTimer) {
      maintenanceTimer = setInterval(() => {
        void recoverAndMaintain()
          .then(() => {
            if (!stopped) ensureWarmSpareInBackground();
          })
          .catch((error) => {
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
    copyAbort.abort(new Error("The hot spare pool stopped."));
    if (initialWarmTimer) {
      clearTimeout(initialWarmTimer);
      initialWarmTimer = null;
    }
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
    dropUnusedInstallCopies,
    endFreshHandoff,
    keepOnlyAskedInstallCopies,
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
 * The `node_modules` folders a new lane gets from the effective project config
 * and its default lane template, so a newly warmed spare can already hold them:
 * the ones it copies from the main checkout, and the ones a plain npm install
 * fills. Any other install (another tool, a prefix, a setup script line) runs in
 * the lane whatever is there, so a copy for it would only be deleted again.
 */
export function configuredDepRootsFromProjectConfig(
  effective: Partial<Pick<EffectiveProjectConfig, "laneEnvInit" | "laneTemplates" | "defaultLaneTemplate">> | undefined,
): SpareDepRoot[] {
  if (!effective) return [];
  const template = effective.defaultLaneTemplate
    ? effective.laneTemplates?.find((t) => t.id === effective.defaultLaneTemplate)
    : undefined;
  const roots = new Map<string, SpareDepRoot>();
  for (const config of [effective.laneEnvInit, template]) {
    for (const dep of config?.dependencies ?? []) {
      // An old template can hold any form here.
      if (!Array.isArray(dep?.command) || !dep.command.every((part) => typeof part === "string")) continue;
      if (dep.cwd != null && typeof dep.cwd !== "string") continue;
      const install = classifyPureLockfileNodeInstallCommand(dep.command);
      const target = install.manager === "npm" ? installedDepRoot(dep.cwd) : null;
      if (!target) continue;
      // One copy for both installs: it must do for the one that runs scripts.
      const other = roots.get(target);
      const ignoreScripts = install.ignoreScripts && (!other || typeof other === "string" || other.npmInstall.ignoreScripts);
      roots.set(target, { path: target, npmInstall: { ignoreScripts } });
    }
  }
  for (const config of [effective.laneEnvInit, template]) {
    for (const entry of config?.copyPaths ?? []) {
      if (typeof entry?.source !== "string" || (entry.dest != null && typeof entry.dest !== "string")) continue;
      const target = normalizeDepRootRelPath(entry.dest ?? entry.source);
      if (!target || path.posix.basename(target) !== "node_modules" || roots.has(target)) continue;
      // The pool copies a folder to the same place. One that goes elsewhere, the lane copies itself.
      if (normalizeDepRootRelPath(entry.source) === target) roots.set(target, target);
    }
  }
  return [...roots.keys()].sort().map((key) => roots.get(key)!);
}
