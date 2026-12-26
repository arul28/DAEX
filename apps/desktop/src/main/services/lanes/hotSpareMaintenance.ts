import fs from "node:fs";
import path from "node:path";
import { isAtOwnPlace } from "../../../shared/adeDirNames";
import type { Logger } from "../logging/logger";
import { runGit } from "../git/git";
import { cleanupAbandonedTempFiles } from "../state/durableFile";
import {
  holdLockFile,
  isExistingPoolInPlace,
  isPathInsideHotSparePool,
  isPoolDirInPlace,
  isSpareSlotId,
  laneIdOfManifest,
  lstatSafe,
  MANIFEST_WRITING_SUFFIX,
  manifestWriter,
  quarantineAndRemoveDir,
  readSpareSlotMeta,
  removeGitAdminDirSafe,
  removeStaleLockFile,
  STALE_CLAIM_LOCK_MS,
} from "./hotSpareFs";
import { findOwnWorktreeRecord, removeLaneTrashInBackground } from "./laneFolderRemoval";
import type { HotSparePoolConfig, LaneSpareProvenance, SpareSlotMeta } from "./hotSparePool";

/**
 * Startup recovery sweep and periodic maintenance for the hot-spare pool:
 * - Cleans stale `.claim.lock` and `warm.lock` files from crashed processes.
 * - Removes orphaned/half-moved slots and orphaned `<commonGitDir>/worktrees/*` records
 *   whose `gitdir` points into `.spare-pool/`.
 * - Sweeps `.spare-pool/quarantine/`.
 * - Evicts idle spares older than `maxIdleMs`, spares when free disk drops below
 *   `minFreeDiskBytes`, or excess spares beyond `targetCount`.
 * - Prunes stale lane-manifests for deleted lanes, and those a crash left for the others.
 */

export type HotSpareMaintenanceResult = {
  cleanedLocks: number;
  cleanedOrphanSlots: number;
  cleanedOrphanAdminDirs: number;
  evictedSpares: number;
};

export async function runHotSpareRecoveryAndMaintenance(args: {
  projectRoot: string;
  worktreesDir: string;
  poolRoot: string;
  slotsDir: string;
  manifestsDir: string;
  laneManifestsDir: string;
  recycleIndexDir: string;
  quarantineDir: string;
  warmLockPath: string;
  config: Required<HotSparePoolConfig>;
  platform: NodeJS.Platform;
  renameSyncFn: (src: string, dst: string) => void;
  getFreeDiskBytesFn: (dirPath: string) => Promise<number | null>;
  listActiveLaneIds?: () => Set<string>;
  /** The lane's record, or null when there is none that can be used. */
  getLaneProvenance: (laneId: string) => LaneSpareProvenance | null;
  logger: Logger;
}): Promise<HotSpareMaintenanceResult> {
  const {
    projectRoot,
    worktreesDir,
    poolRoot,
    slotsDir,
    manifestsDir,
    laneManifestsDir,
    recycleIndexDir,
    quarantineDir,
    warmLockPath,
    config,
    platform,
    renameSyncFn,
    getFreeDiskBytesFn,
    listActiveLaneIds,
    getLaneProvenance,
    logger,
  } = args;

  const result: HotSpareMaintenanceResult = {
    cleanedLocks: 0,
    cleanedOrphanSlots: 0,
    cleanedOrphanAdminDirs: 0,
    evictedSpares: 0,
  };

  const isPoolInPlace = (): boolean => isExistingPoolInPlace(projectRoot, poolRoot);
  const isPoolChildInPlace = (dir: string): boolean => isPoolDirInPlace(projectRoot, dir);

  if (!isPoolInPlace()) return result;

  const slotDirPath = (slotId: string) => path.join(slotsDir, slotId);
  const slotMetaPath = (slotId: string) => path.join(slotsDir, `${slotId}.meta.json`);
  const slotClaimLockPath = (slotId: string) => path.join(slotsDir, `${slotId}.claim.lock`);
  const slotManifestPath = (slotId: string) => path.join(manifestsDir, `${slotId}.dep-manifest.json`);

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

  // Re-check after `await runGit` (up to 8 s): a link can have taken the pool's place meanwhile.
  if (!isPoolInPlace()) return result;

  // 1. Clean stale warm.lock.
  if (removeStaleLockFile(warmLockPath, () => isPoolInPlace())) result.cleanedLocks += 1;

  // 2. Clean stale claim locks and inspect slot entries.
  const validAdminIds = new Set<string>();
  const readySlots: SpareSlotMeta[] = [];

  if (fs.existsSync(slotsDir) && isAtOwnPlace(projectRoot, slotsDir)) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(slotsDir, { withFileTypes: true });
    } catch {
      entries = [];
    }

    const activeLockedSlotIds = new Set<string>();
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".claim.lock")) {
        if (!isAtOwnPlace(projectRoot, slotsDir)) break;
        if (removeStaleLockFile(path.join(slotsDir, entry.name), () => isAtOwnPlace(projectRoot, slotsDir))) {
          result.cleanedLocks += 1;
        } else {
          activeLockedSlotIds.add(entry.name.slice(0, -".claim.lock".length));
        }
      }
    }

    const knownSlotDirs = new Set<string>();
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".meta.json")) continue;
      if (!isAtOwnPlace(projectRoot, slotsDir)) break;
      const slotId = entry.name.slice(0, -".meta.json".length);
      if (activeLockedSlotIds.has(slotId) || fs.existsSync(slotClaimLockPath(slotId))) {
        knownSlotDirs.add(slotId);
        const lockedMeta = readSpareSlotMeta(slotsDir, slotId);
        if (lockedMeta) validAdminIds.add(lockedMeta.gitWorktreeId);
        continue;
      }
      const metaPath = path.join(slotsDir, entry.name);
      if (!isSpareSlotId(slotId)) {
        if (!isAtOwnPlace(projectRoot, slotsDir)) break;
        fs.rmSync(metaPath, { force: true });
        continue;
      }
      const meta = readSpareSlotMeta(slotsDir, slotId);
      const dir = slotDirPath(slotId);
      const dirStat = lstatSafe(dir);
      if (dirStat === "error") {
        knownSlotDirs.add(slotId);
        if (meta) validAdminIds.add(meta.gitWorktreeId);
        continue;
      }
      if (dirStat?.isSymbolicLink()) {
        // A symlink/junction inside a real `slotsDir`: unlink only the link itself (never its target;
        // `unlinkSync` works on both Node and Electron 44.10.1 Windows junctions where `rmSync` throws EISDIR)
        // and drop the broken slot metadata so it cannot occupy a pool slot or get claimed.
        if (!isAtOwnPlace(projectRoot, slotsDir)) break;
        if (fs.existsSync(slotClaimLockPath(slotId))) {
          knownSlotDirs.add(slotId);
          if (meta) validAdminIds.add(meta.gitWorktreeId);
          continue;
        }
        try {
          fs.unlinkSync(dir);
        } catch {
          knownSlotDirs.add(slotId);
          continue;
        }
        if (meta && commonGitDir) removeGitAdminDirSafe(commonGitDir, meta.gitWorktreeId);
        if (isAtOwnPlace(projectRoot, slotsDir)) fs.rmSync(metaPath, { force: true });
        if (isAtOwnPlace(projectRoot, manifestsDir)) fs.rmSync(slotManifestPath(slotId), { force: true });
        result.cleanedOrphanSlots += 1;
        continue;
      }
      if (dirStat && !isAtOwnPlace(projectRoot, dir)) break;
      const adminExists = Boolean(
        meta && commonGitDir && fs.existsSync(path.join(commonGitDir, "worktrees", meta.gitWorktreeId)),
      );
      if (!meta || meta.state !== "ready" || !dirStat || (commonGitDir && !adminExists)) {
        if (!isAtOwnPlace(projectRoot, slotsDir)) break;
        // Re-check `.claim.lock` live right before cleanup: another process may have started
        // claiming this slot (and moved `slots/<slotId>` away) after Step 2a's `readdirSync`.
        if (fs.existsSync(slotClaimLockPath(slotId))) {
          knownSlotDirs.add(slotId);
          if (meta) validAdminIds.add(meta.gitWorktreeId);
          continue;
        }
        if (dirStat && !isPoolChildInPlace(quarantineDir)) break;
        if (meta && commonGitDir) removeGitAdminDirSafe(commonGitDir, meta.gitWorktreeId);
        if (dirStat) {
          if (!isAtOwnPlace(projectRoot, dir) || !isPoolChildInPlace(quarantineDir)) break;
          const removed = quarantineAndRemoveDir(dir, quarantineDir, `${slotId}-orphan`, renameSyncFn, logger, {
            isSourceInPlace: () => isAtOwnPlace(projectRoot, dir),
            isQuarantineInPlace: () => isPoolChildInPlace(quarantineDir),
          });
          if (!removed) break;
        }
        if (isAtOwnPlace(projectRoot, slotsDir)) fs.rmSync(metaPath, { force: true });
        if (isAtOwnPlace(projectRoot, manifestsDir)) fs.rmSync(slotManifestPath(slotId), { force: true });
        result.cleanedOrphanSlots += 1;
        continue;
      }
      knownSlotDirs.add(slotId);
      validAdminIds.add(meta.gitWorktreeId);
      readySlots.push(meta);
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (knownSlotDirs.has(entry.name) || activeLockedSlotIds.has(entry.name)) continue;
      if (!isAtOwnPlace(projectRoot, slotsDir) || !isPoolChildInPlace(quarantineDir)) break;
      // Re-check live on disk right before removal so a worker (warm/recycle)
      // that acquired its slot lock or published meta.json after `readdirSync`
      // is never treated as an orphan.
      if (fs.existsSync(slotClaimLockPath(entry.name)) || fs.existsSync(slotMetaPath(entry.name))) continue;
      const orphanDir = path.join(slotsDir, entry.name);
      const orphanStat = lstatSafe(orphanDir);
      if (!orphanStat || orphanStat === "error" || orphanStat.isSymbolicLink() || !isAtOwnPlace(projectRoot, orphanDir)) continue;
      if (commonGitDir) {
        const ownRecord = findOwnWorktreeRecord(orphanDir, projectRoot);
        if (ownRecord) fs.rmSync(ownRecord, { recursive: true, force: true });
      }
      if (!isAtOwnPlace(projectRoot, orphanDir) || !isPoolChildInPlace(quarantineDir)) break;
      const removed = quarantineAndRemoveDir(orphanDir, quarantineDir, `${entry.name}-orphan-dir`, renameSyncFn, logger, {
        isSourceInPlace: () => isAtOwnPlace(projectRoot, orphanDir),
        isQuarantineInPlace: () => isPoolChildInPlace(quarantineDir),
      });
      if (!removed) break;
      result.cleanedOrphanSlots += 1;
    }
  }

  // 3. Clean orphaned `<commonGitDir>/worktrees/*` admin dirs pointing into `.spare-pool/`.
  if (commonGitDir && isPoolChildInPlace(slotsDir)) {
    const wtAdminRoot = path.join(commonGitDir, "worktrees");
    if (fs.existsSync(wtAdminRoot)) {
      try {
        for (const entry of fs.readdirSync(wtAdminRoot, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          if (validAdminIds.has(entry.name)) continue;
          if (!isPoolChildInPlace(slotsDir)) break;
          const adminDir = path.join(wtAdminRoot, entry.name);
          const gitdirFile = path.join(adminDir, "gitdir");
          try {
            const recorded = fs.readFileSync(gitdirFile, "utf8").trim();
            const recordedFolder = path.dirname(path.resolve(adminDir, recorded));
            if (!isPathInsideHotSparePool(recordedFolder, worktreesDir)) continue;
            const maybeSlotId = path.basename(recordedFolder);
            if (!isPoolChildInPlace(slotsDir)) break;
            if (fs.existsSync(slotClaimLockPath(maybeSlotId)) || fs.existsSync(slotMetaPath(maybeSlotId))) continue;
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
  const freeBytes = await getFreeDiskBytesFn(worktreesDir);
  // Re-check after `await getFreeDiskBytesFn`: a link can have taken a pool folder's place meanwhile.
  if (!isPoolInPlace()) return result;
  const lowDisk = freeBytes !== null && freeBytes < config.minFreeDiskBytes;
  const nowMs = Date.now();

  // Refresh live ready slots after `await getFreeDiskBytesFn` so a spare claimed (or being
  // claimed right now under `.claim.lock`) does not inflate `remainingReady` and trigger
  // excess eviction of a surviving ready spare.
  const isLiveUncontendedReadySlot = (slotId: string, expectedGitWorktreeId?: string): boolean => {
    if (fs.existsSync(slotClaimLockPath(slotId))) return false;
    const dirStat = lstatSafe(slotDirPath(slotId));
    if (!dirStat || dirStat === "error" || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
    const current = readSpareSlotMeta(slotsDir, slotId);
    if (!current || current.state !== "ready") return false;
    if (expectedGitWorktreeId !== undefined && current.gitWorktreeId !== expectedGitWorktreeId) return false;
    return true;
  };
  const countOtherLiveReadySlots = (excludeSlotId: string): number => {
    if (!isAtOwnPlace(projectRoot, slotsDir)) return 0;
    let count = 0;
    try {
      for (const entry of fs.readdirSync(slotsDir)) {
        if (!entry.endsWith(".meta.json")) continue;
        const otherId = entry.slice(0, -".meta.json".length);
        if (!otherId || otherId === excludeSlotId) continue;
        if (isLiveUncontendedReadySlot(otherId)) count += 1;
      }
    } catch {
      return 0;
    }
    return count;
  };
  const liveReadySlots = readySlots.filter((slot) => isLiveUncontendedReadySlot(slot.slotId, slot.gitWorktreeId));
  liveReadySlots.sort((a, b) => a.lastUsedAt.localeCompare(b.lastUsedAt));
  let remainingReady = liveReadySlots.length;

  for (const slot of liveReadySlots) {
    const lastMs = Date.parse(slot.lastUsedAt);
    const isIdleExpired = Number.isFinite(lastMs) && nowMs - lastMs > config.maxIdleMs;
    const isExcess = !config.enabled || remainingReady > config.targetCount;
    if (!isIdleExpired && !lowDisk && !isExcess) continue;
    if (!isPoolInPlace()) break;

    const lock = holdLockFile(
      slotClaimLockPath(slot.slotId),
      { laneId: "evict" },
      platform,
      undefined,
      () => isAtOwnPlace(projectRoot, slotsDir),
    );
    if (!lock) {
      if (!isAtOwnPlace(projectRoot, slotsDir)) break;
      // Another worker acquired `<slotId>.claim.lock` (or completed a claim) between the
      // refresh above and lock acquisition, so this slot is no longer available as a ready spare.
      if (
        fs.existsSync(slotClaimLockPath(slot.slotId)) ||
        readSpareSlotMeta(slotsDir, slot.slotId)?.state !== "ready"
      ) {
        remainingReady -= 1;
      }
      continue;
    }
    try {
      if (!isAtOwnPlace(projectRoot, slotsDir)) break;
      // Re-read metadata under the eviction lock: a concurrent claim may have consumed or
      // replaced this slot between the refresh above and lock acquisition.
      const currentMeta = readSpareSlotMeta(slotsDir, slot.slotId);
      if (!currentMeta || currentMeta.state !== "ready") {
        remainingReady -= 1;
        continue;
      }
      if (currentMeta.gitWorktreeId !== slot.gitWorktreeId) continue;
      const dir = slotDirPath(slot.slotId);
      const dirStat = lstatSafe(dir);
      if (dirStat === "error") continue;
      if (dirStat?.isSymbolicLink()) {
        if (!isAtOwnPlace(projectRoot, slotsDir)) break;
        try {
          fs.unlinkSync(dir);
        } catch {
          continue;
        }
        if (commonGitDir) removeGitAdminDirSafe(commonGitDir, slot.gitWorktreeId);
        if (isAtOwnPlace(projectRoot, slotsDir)) fs.rmSync(slotMetaPath(slot.slotId), { force: true });
        if (isAtOwnPlace(projectRoot, manifestsDir)) fs.rmSync(slotManifestPath(slot.slotId), { force: true });
        remainingReady -= 1;
        result.evictedSpares += 1;
        continue;
      }
      // Maintenance evicts oldest-first while `claimSpare` prefers newest-first. Before
      // committing an excess-only eviction, recount other live uncontended ready spares under
      // the lock so a concurrent claim on a newer spare cannot drop the pool below `targetCount`.
      if (config.enabled && !isIdleExpired && !lowDisk) {
        const otherReady = countOtherLiveReadySlots(slot.slotId);
        if (otherReady < config.targetCount) {
          remainingReady = otherReady + 1;
          continue;
        }
      }
      if (dirStat && !isAtOwnPlace(projectRoot, dir)) break;
      if (dirStat && !isPoolChildInPlace(quarantineDir)) break;
      if (commonGitDir) removeGitAdminDirSafe(commonGitDir, slot.gitWorktreeId);
      if (dirStat) {
        if (!isAtOwnPlace(projectRoot, dir) || !isPoolChildInPlace(quarantineDir)) break;
        const removed = quarantineAndRemoveDir(dir, quarantineDir, `${slot.slotId}-evict`, renameSyncFn, logger, {
          isSourceInPlace: () => isAtOwnPlace(projectRoot, dir),
          isQuarantineInPlace: () => isPoolChildInPlace(quarantineDir),
        });
        if (!removed) break;
      }
      if (isAtOwnPlace(projectRoot, slotsDir)) fs.rmSync(slotMetaPath(slot.slotId), { force: true });
      if (isAtOwnPlace(projectRoot, manifestsDir)) fs.rmSync(slotManifestPath(slot.slotId), { force: true });
      remainingReady -= 1;
      result.evictedSpares += 1;
      logger.info("lane.hot_spare.evicted", {
        slotId: slot.slotId,
        reason: !config.enabled ? "disabled" : lowDisk ? "low-disk" : isIdleExpired ? "idle-expired" : "excess",
      });
    } finally {
      lock.release();
    }
  }

  // 5. Sweep quarantine directory.
  if (fs.existsSync(quarantineDir) && isAtOwnPlace(projectRoot, quarantineDir)) {
    try {
      for (const entry of fs.readdirSync(quarantineDir, { withFileTypes: true })) {
        if (!isAtOwnPlace(projectRoot, quarantineDir)) break;
        const entryPath = path.join(quarantineDir, entry.name);
        const entryStat = lstatSafe(entryPath);
        if (!entryStat || entryStat === "error" || entryStat.isSymbolicLink() || !isAtOwnPlace(projectRoot, entryPath)) continue;
        let expectedRealPath: string;
        try {
          expectedRealPath = fs.realpathSync.native(entryPath);
        } catch {
          continue;
        }
        if (!isAtOwnPlace(projectRoot, entryPath)) break;
        removeLaneTrashInBackground(entryPath, logger, { expectedRealPath });
      }
    } catch {
      // Ignore sweep error.
    }
  }

  // 6. Prune stale lane-manifests: those of lanes no longer in DB, and old ones that their lane's record doesn't name.
  const isLeftBehind = (laneId: string, name: string): boolean => {
    if (laneIdOfManifest(name) === null) return false;
    const file = path.join(laneManifestsDir, name);
    if (name.endsWith(MANIFEST_WRITING_SUFFIX)) return manifestWriter(file.slice(0, -MANIFEST_WRITING_SUFFIX.length)) === "gone";
    if (Date.now() - fs.statSync(file).mtimeMs <= STALE_CLAIM_LOCK_MS || manifestWriter(file) === "alive") return false;
    // Read only after the marker: its writer removes that once the record names the manifest.
    // Without a record nothing says which one is in use.
    const provenance = getLaneProvenance(laneId);
    return provenance !== null && provenance.depManifestFile !== name;
  };
  /**
   * The lanes that a worker, also one of another process, has a slot's lock for. One gives a spare to a new lane,
   * which is not in the database yet. Another makes a spare of a deleted lane, and still needs its files: it has the
   * lock from before the lane leaves the database until it has removed them. The "warm" and "evict" of other locks
   * are no lane's id. Throws when a lock can't be read.
   */
  const lanesInUse = (): Set<string> => {
    const slotsStat = lstatSafe(slotsDir);
    if (!slotsStat) {
      if (!isPoolChildInPlace(slotsDir)) throw new Error("slotsDir is not at its own place");
      return new Set();
    }
    if (slotsStat === "error" || !slotsStat.isDirectory() || slotsStat.isSymbolicLink() || !isAtOwnPlace(projectRoot, slotsDir)) {
      throw new Error("slotsDir is not at its own place");
    }
    const locks = fs.readdirSync(slotsDir).filter((name) => name.endsWith(".claim.lock"));
    const inUse = new Set(locks.flatMap((name) => {
      try {
        const { laneId } = JSON.parse(fs.readFileSync(path.join(slotsDir, name), "utf8")) as { laneId?: unknown };
        return typeof laneId === "string" && laneId ? [laneId.replace(/^recycle:/, "")] : [];
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" && isAtOwnPlace(projectRoot, slotsDir)) return [];
        throw error;
      }
    }));
    if (!isAtOwnPlace(projectRoot, slotsDir)) throw new Error("slotsDir is not at its own place");
    return inUse;
  };
  /**
   * Whether the file can be of a new lane that got its spare, but is not in the database yet. A manifest that came
   * with the spare can be as old as that one: only its `ctime` says then when it was renamed. The age is that at
   * `sweepStartMs`, before the lanes were read: this process can be paused for long after that.
   */
  const isJustMade = (file: string, sweepStartMs: number): boolean => {
    const { mtimeMs, ctimeMs } = fs.statSync(file);
    return sweepStartMs - Math.max(mtimeMs, ctimeMs) <= STALE_CLAIM_LOCK_MS;
  };
  // Each folder is looked at again before its files go: since the check at the start, a link can have taken its place.
  for (const dir of [slotsDir, manifestsDir, laneManifestsDir]) {
    if (isAtOwnPlace(projectRoot, dir)) cleanupAbandonedTempFiles(dir, { stillInPlace: () => isAtOwnPlace(projectRoot, dir) });
  }
  const laneOfRecord = (name: string): string | null => /^(.+)\.meta\.json$/.exec(name)?.[1] ?? laneIdOfManifest(name);
  const laneOfIndex = (name: string): string | null => /^(.+)\.index$/.exec(name)?.[1] ?? null;
  for (const [dir, laneOf] of [[laneManifestsDir, laneOfRecord], [recycleIndexDir, laneOfIndex]] as const) {
    if (!listActiveLaneIds || !isAtOwnPlace(projectRoot, dir)) continue;
    try {
      // The files first, then the lanes: so a lane made meanwhile either has no file here, or is among the lanes.
      const sweepStartMs = Date.now();
      const names = fs.readdirSync(dir);
      const activeIds = listActiveLaneIds();
      // Only after the lanes: a deleted one that is no longer among them has its lock already.
      const inUse = lanesInUse();
      for (const name of names) {
        const laneId = laneOf(name);
        if (!laneId || inUse.has(laneId)) continue;
        const file = path.join(dir, name);
        try {
          // The lanes are read again right before a file goes: its lane can be among them by now.
          const goes = activeIds.has(laneId)
            ? dir === laneManifestsDir && isLeftBehind(laneId, name)
            : !isJustMade(file, sweepStartMs) && !listActiveLaneIds().has(laneId);
          if (!goes) continue;
          // And its folder: a link can have taken its place while the lanes were read.
          if (!isAtOwnPlace(projectRoot, dir)) break;
          fs.rmSync(file, { force: true });
        } catch {
          // A program holds it: the next maintenance tries again.
        }
      }
    } catch {
      // Best-effort cleanup.
    }
  }

  return result;
}
