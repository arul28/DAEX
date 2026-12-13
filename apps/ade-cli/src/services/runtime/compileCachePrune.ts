import fs from "node:fs";
import * as nodeModule from "node:module";
import path from "node:path";
import { pathsEqual } from "../../../../desktop/src/main/services/shared/pathCompare";
import { captureError } from "../../../../desktop/src/shared/sentry/capture";

// Node names each compile-cache directory after the build that wrote it, for example
// `v24.15.0-arm64-e27d4a24-501`. An app update brings a new build, so the directories of
// the builds it replaced stay on disk. Only directories that match this are ever removed.
const CACHE_TAG_PATTERN = /^v\d+\.\d+\.\d+-/;
const PRUNE_DELAY_MS = 10_000;
// Both stale sibling build directories and stale files inside the active compile-cache
// directory age out after 14 days.
export const COMPILE_CACHE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const STALE_AFTER_MS = COMPILE_CACHE_MAX_AGE_MS;
// Hard size ceiling for the active compile-cache directory (shared by Electron's
// compile-cache and Brain's node-compile cache): oldest-mtime entries are evicted first.
export const ACTIVE_COMPILE_CACHE_MAX_BYTES = 128 * 1024 * 1024;
// The most recently written other builds are kept whatever their age. Two builds that take
// turns (a brain and a CLI on different Node versions) therefore keep their caches.
const KEEP_RECENT_BUILDS = 2;
const MAX_ACTIVE_SCAN_DEPTH = 4;
const STAT_BATCH_SIZE = 32;
// On Windows, another process holding an open handle on a compile-cache file causes
// EBUSY/EPERM/EACCES; concurrent deletes cause ENOENT. None of those are defects.
const TOLERABLE_FS_ERROR_CODES = new Set(["ENOENT", "EBUSY", "EPERM", "EACCES", "ENOTDIR"]);

export type ActiveCompileCachePruneOptions = {
  maxAgeMs?: number;
  maxBytes?: number;
  nowMs?: number;
};

export type ActiveCompileCachePruneResult = {
  removedFiles: number;
  removedByAge: number;
  removedBySize: number;
  reclaimedBytes: number;
  remainingBytes: number;
};

function fsErrorCode(error: unknown): string {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.trim()) return code.trim().toUpperCase();
  }
  return "UNKNOWN";
}

function isTolerableFsError(error: unknown): boolean {
  return TOLERABLE_FS_ERROR_CODES.has(fsErrorCode(error));
}

function reportUnexpectedCompileCacheError(
  error: unknown,
  stage: string,
  seenKeys?: Set<string>,
): void {
  const code = fsErrorCode(error);
  const key = `${stage}:${code}`;
  if (seenKeys) {
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
  }
  // Construct a scrubbed Error without raw filesystem paths so user profile
  // directories never reach Sentry.
  const scrubbed = new Error(`compile_cache.${stage} failed (${code})`);
  if (error instanceof Error && error.stack) scrubbed.stack = error.stack;
  captureError(scrubbed, {
    tags: { area: "compile_cache", stage, error_code: code },
    fingerprint: ["compile_cache", stage, code],
    level: "warning",
    handled: true,
  });
}

/** The directory Node writes this process's compile cache to, or undefined when the cache is off. */
export function activeCompileCacheDir(): string | undefined {
  // @types/node 20 predates getCompileCacheDir (Node 22.1+ has it), so it is read untyped.
  const getDir: (() => string | undefined) | undefined = Reflect.get(nodeModule, "getCompileCacheDir");
  return typeof getDir === "function" ? getDir() : undefined;
}

/**
 * Writes the compile cache this process has gathered so far. Node writes it on
 * its own only when the process exits normally. A brain that is killed after
 * an update (the watchdog, a crash, launchd) never wrote it, so each restart
 * compiled cli.cjs from source again (about 207 ms against 27 ms warm). The
 * brain calls this once it is listening, when the start-up code is compiled.
 * A start that found its cache has nothing new to write. In a probe with a
 * 9 MB module, a cold flush wrote 2.5 MB in about 1 ms and a warm one took
 * 0 ms. Never throws: the cache is only a
 * speed-up. False when the cache is off or this Node has no flush.
 */
export function flushActiveCompileCache(): boolean {
  // @types/node 20 predates flushCompileCache (Node 22.10+ has it), so it is read untyped.
  const flush: (() => void) | undefined = Reflect.get(nodeModule, "flushCompileCache");
  if (typeof flush !== "function" || !activeCompileCacheDir()) return false;
  try {
    flush.call(nodeModule);
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes the cache directories of other Node builds that sit next to `activeDir` under the
 * same root. A build is removed only when it is stale (nothing written in it for 14 days) and is
 * not one of the two most recently written other builds, so a build that another process is
 * still writing to is kept. Files, symlinks, and directories that are not named like a cache tag
 * are left alone, and so is `activeDir`. A directory that cannot be removed (on Windows a file in
 * it stays locked while another process reads it) is skipped and tried again on the next launch.
 * Never throws: the cache is only a speed-up. Returns the names it removed.
 */
export async function pruneStaleCompileCacheTags(activeDir: string): Promise<string[]> {
  const removed: string[] = [];
  const seenErrors = new Set<string>();
  const resolved = path.resolve(activeDir);
  const current = path.basename(resolved);
  // If the active directory is not a cache tag, the layout is not one this knows, and its
  // parent may hold unrelated files. Do nothing then.
  if (!CACHE_TAG_PATTERN.test(current)) return removed;
  const root = path.dirname(resolved);
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch (error) {
    if (!isTolerableFsError(error)) {
      reportUnexpectedCompileCacheError(error, "scan_root", seenErrors);
    }
    return removed;
  }
  const siblings: { name: string; lastWrite: number }[] = [];
  for (const entry of entries) {
    if (entry.name === current || !entry.isDirectory() || !CACHE_TAG_PATTERN.test(entry.name)) continue;
    const lastWrite = await lastWriteMs(path.join(root, entry.name));
    // A build whose time cannot be read is left alone rather than guessed at.
    if (lastWrite !== undefined) siblings.push({ name: entry.name, lastWrite });
  }
  siblings.sort((a, b) => b.lastWrite - a.lastWrite);
  const staleBefore = Date.now() - STALE_AFTER_MS;
  for (const [index, sibling] of siblings.entries()) {
    if (index < KEEP_RECENT_BUILDS || sibling.lastWrite > staleBefore) continue;
    try {
      await fs.promises.rm(path.join(root, sibling.name), { recursive: true, force: true });
      removed.push(sibling.name);
    } catch (error) {
      if (!isTolerableFsError(error)) {
        reportUnexpectedCompileCacheError(error, "prune_stale_tag", seenErrors);
      }
      // Locked or in use. The next launch tries again.
    }
  }
  return removed;
}

type ActiveCacheFile = {
  filePath: string;
  size: number;
  mtimeMs: number;
};

async function collectActiveCacheFiles(
  rootDir: string,
  seenErrors: Set<string>,
): Promise<ActiveCacheFile[]> {
  const files: ActiveCacheFile[] = [];
  const queue: { dir: string; depth: number }[] = [{ dir: rootDir, depth: 0 }];

  while (queue.length > 0) {
    const next = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(next.dir, { withFileTypes: true });
    } catch (error) {
      if (!isTolerableFsError(error)) {
        reportUnexpectedCompileCacheError(error, "active_scan", seenErrors);
      }
      continue;
    }

    const fileCandidates: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const entryPath = path.join(next.dir, entry.name);
      if (entry.isDirectory()) {
        if (next.depth < MAX_ACTIVE_SCAN_DEPTH) {
          queue.push({ dir: entryPath, depth: next.depth + 1 });
        }
        continue;
      }
      if (entry.isFile()) {
        fileCandidates.push(entryPath);
      }
    }

    // Stat in bounded batches so caches with thousands of files never spike open descriptors.
    for (let offset = 0; offset < fileCandidates.length; offset += STAT_BATCH_SIZE) {
      const batch = fileCandidates.slice(offset, offset + STAT_BATCH_SIZE);
      const batchStats = await Promise.all(
        batch.map(async (filePath): Promise<ActiveCacheFile | null> => {
          try {
            const stat = await fs.promises.lstat(filePath);
            if (!stat.isFile() || stat.isSymbolicLink()) return null;
            return { filePath, size: stat.size, mtimeMs: stat.mtimeMs };
          } catch (error) {
            if (!isTolerableFsError(error)) {
              reportUnexpectedCompileCacheError(error, "active_stat", seenErrors);
            }
            return null;
          }
        }),
      );
      for (const item of batchStats) {
        if (item) files.push(item);
      }
    }
  }

  return files;
}

/**
 * Prunes entries *inside* the active Node/Electron compile-cache directory so it cannot grow
 * without bound across app updates and long-lived sessions:
 * 1. Removes files older than `maxAgeMs` (default 14 days, by `mtimeMs`).
 * 2. Evicts oldest-`mtimeMs` files first until total size is at or below `maxBytes` (default 128 MiB).
 *
 * Symlinks and directories that do not match Node's cache-tag layout are never touched.
 * Windows file-lock errors (`EBUSY`/`EPERM`/`EACCES`) and concurrent deletions (`ENOENT`)
 * are skipped cleanly; unexpected errors are captured to Sentry without paths. Never throws.
 */
export async function pruneActiveCompileCache(
  activeDir: string,
  options: ActiveCompileCachePruneOptions = {},
): Promise<ActiveCompileCachePruneResult> {
  const empty: ActiveCompileCachePruneResult = {
    removedFiles: 0,
    removedByAge: 0,
    removedBySize: 0,
    reclaimedBytes: 0,
    remainingBytes: 0,
  };
  const resolved = path.resolve(activeDir);
  if (!CACHE_TAG_PATTERN.test(path.basename(resolved))) return empty;
  try {
    const rootStat = await fs.promises.lstat(resolved);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return empty;
  } catch (error) {
    if (!isTolerableFsError(error)) {
      reportUnexpectedCompileCacheError(error, "active_root_stat");
    }
    return empty;
  }

  const maxAgeMs = typeof options.maxAgeMs === "number" && Number.isFinite(options.maxAgeMs) && options.maxAgeMs >= 0
    ? options.maxAgeMs
    : COMPILE_CACHE_MAX_AGE_MS;
  const maxBytes = typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes >= 0
    ? options.maxBytes
    : ACTIVE_COMPILE_CACHE_MAX_BYTES;
  const nowMs = typeof options.nowMs === "number" && Number.isFinite(options.nowMs)
    ? options.nowMs
    : Date.now();
  const staleBefore = nowMs - maxAgeMs;
  const seenErrors = new Set<string>();

  const files = await collectActiveCacheFiles(resolved, seenErrors);
  if (files.length === 0) return empty;

  const survivors: ActiveCacheFile[] = [];
  let remainingBytes = 0;
  let removedFiles = 0;
  let removedByAge = 0;
  let removedBySize = 0;
  let reclaimedBytes = 0;

  const tryUnlink = async (file: ActiveCacheFile, stage: "unlink_age" | "unlink_size"): Promise<"removed" | "gone" | "kept"> => {
    try {
      await fs.promises.unlink(file.filePath);
      return "removed";
    } catch (error) {
      const code = fsErrorCode(error);
      if (code === "ENOENT") return "gone";
      if (!isTolerableFsError(error)) {
        reportUnexpectedCompileCacheError(error, stage, seenErrors);
      }
      return "kept";
    }
  };

  // Pass 1: age eviction (> maxAgeMs old by mtimeMs).
  for (const file of files) {
    if (file.mtimeMs < staleBefore) {
      const outcome = await tryUnlink(file, "unlink_age");
      if (outcome === "removed") {
        removedFiles += 1;
        removedByAge += 1;
        reclaimedBytes += file.size;
      } else if (outcome === "kept") {
        // Locked on disk; still occupies space, but do not retry in pass 2.
        remainingBytes += file.size;
      }
      continue;
    }
    survivors.push(file);
    remainingBytes += file.size;
  }

  // Pass 2: LRU size cap (evict oldest mtimeMs first until remainingBytes <= maxBytes).
  if (remainingBytes > maxBytes && survivors.length > 0) {
    survivors.sort((a, b) => (a.mtimeMs - b.mtimeMs) || (a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0));
    for (const file of survivors) {
      if (remainingBytes <= maxBytes) break;
      const outcome = await tryUnlink(file, "unlink_size");
      if (outcome === "removed") {
        removedFiles += 1;
        removedBySize += 1;
        reclaimedBytes += file.size;
        remainingBytes -= file.size;
      } else if (outcome === "gone") {
        remainingBytes -= file.size;
      }
    }
  }

  return {
    removedFiles,
    removedByAge,
    removedBySize,
    reclaimedBytes,
    remainingBytes: Math.max(0, remainingBytes),
  };
}

/**
 * The newest modification time of a build's directory and of the files directly in it, or
 * undefined when either cannot be read. Node writes each entry to a temporary file and renames it
 * into place, so an entry's own time is when it was last written. The directory's time moves too
 * on most file systems, but this does not depend on that. A build that only reads its cache keeps
 * its old time, and the keep-recent rule in `pruneStaleCompileCacheTags` covers that.
 */
async function lastWriteMs(dir: string): Promise<number | undefined> {
  try {
    const names = await fs.promises.readdir(dir);
    const stats = await Promise.all(
      [dir, ...names.map((name) => path.join(dir, name))].map((target) => fs.promises.lstat(target)),
    );
    return stats.reduce((newest, stat) => Math.max(newest, stat.mtimeMs), 0);
  } catch {
    return undefined;
  }
}

/**
 * Runs both stale sibling-tag pruning and active compile-cache pruning a few seconds after
 * startup, so its I/O does not compete with the first window or the brain's own startup.
 * The timer is unref'd and never keeps a process alive. With `expectedRoot`, nothing is pruned
 * unless the active cache lives in that root, which keeps an explicit NODE_COMPILE_CACHE or
 * ADE_COMPILE_CACHE_DIR out of reach.
 */
export function scheduleStaleCompileCachePrune(
  activeDir: string | undefined,
  options: {
    expectedRoot?: string;
    delayMs?: number;
    active?: ActiveCompileCachePruneOptions;
    onPruned?: (removed: string[]) => void;
    onActivePruned?: (result: ActiveCompileCachePruneResult) => void;
  } = {},
): void {
  if (!activeDir) return;
  if (
    options.expectedRoot
    && !pathsEqual(path.resolve(path.dirname(activeDir)), path.resolve(options.expectedRoot))
  ) {
    return;
  }
  const timer = setTimeout(() => {
    void (async () => {
      try {
        const removed = await pruneStaleCompileCacheTags(activeDir);
        if (removed.length > 0) options.onPruned?.(removed);
        const activeResult = await pruneActiveCompileCache(activeDir, options.active);
        if (activeResult.removedFiles > 0) options.onActivePruned?.(activeResult);
      } catch (error) {
        reportUnexpectedCompileCacheError(error, "scheduled_prune");
      }
    })();
  }, options.delayMs ?? PRUNE_DELAY_MS);
  timer.unref();
}
