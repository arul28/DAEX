import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveMachineAdeDir } from "../projects/machineLayout";

type CachedFileHash = {
  stamp: string;
  hash: string;
};

const MAX_CACHED_FILE_HASHES = 32;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
const GLOBAL_HASH_CACHE_KEY = Symbol.for("daex.runtimeBuildHashCache");

/**
 * Shared across bundles loaded in the same process (e.g. packaged `cli.cjs`
 * boot stub and `cli-impl.cjs`) so a single CLI invocation never hashes the
 * 18 MB bundle twice.
 */
function getFileHashCache(): Map<string, CachedFileHash> {
  const g = globalThis as Record<symbol, Map<string, CachedFileHash> | undefined>;
  let map = g[GLOBAL_HASH_CACHE_KEY];
  if (!map) {
    map = new Map<string, CachedFileHash>();
    g[GLOBAL_HASH_CACHE_KEY] = map;
  }
  return map;
}

const fileHashCache = getFileHashCache();

function fileStamp(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function canUseDiskHashCache(stat: fs.BigIntStats): boolean {
  // Require non-zero size and timestamps; skip disk caching when a virtual FS reports both dev=0 and ino=0.
  return stat.size > 0n && stat.mtimeNs > 0n && (stat.dev !== 0n || stat.ino !== 0n);
}

function diskHashCachePath(): string | null {
  try {
    return path.join(resolveMachineAdeDir(process.env), "cache", "runtime-build-hash.json");
  } catch {
    return null;
  }
}

function cacheKeyForPath(resolvedPath: string): string {
  return process.platform === "win32" ? resolvedPath.toLowerCase() : resolvedPath;
}

function sameFileIdentity(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  if (a.ino !== b.ino || a.size !== b.size || a.mtimeNs !== b.mtimeNs || a.ctimeNs !== b.ctimeNs) {
    return false;
  }
  // On Windows Node 22.13 stat.dev may be 0 while fstat.dev is the volume serial; compare dev when both non-zero.
  if (a.dev !== 0n && b.dev !== 0n && a.dev !== b.dev) return false;
  return true;
}

function readDiskHashCache(resolvedPath: string, stamp: string): string | null {
  const cacheFile = diskHashCachePath();
  if (!cacheFile) return null;
  try {
    const raw = fs.readFileSync(cacheFile, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const key = cacheKeyForPath(resolvedPath);
    const entry = (parsed[key] ?? parsed[resolvedPath]) as { stamp?: unknown; hash?: unknown } | undefined;
    if (
      entry
      && typeof entry.stamp === "string"
      && entry.stamp === stamp
      && typeof entry.hash === "string"
      && HEX_SHA256_RE.test(entry.hash)
    ) {
      return entry.hash;
    }
  } catch {
    // Missing, unreadable, or corrupt cache file — fall through to streaming hash.
  }
  return null;
}

function writeDiskHashCache(resolvedPath: string, entry: CachedFileHash): void {
  const cacheFile = diskHashCachePath();
  if (!cacheFile) return;
  try {
    let existing: Record<string, CachedFileHash> = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          const rec = v as { stamp?: unknown; hash?: unknown } | null;
          if (rec && typeof rec.stamp === "string" && typeof rec.hash === "string" && HEX_SHA256_RE.test(rec.hash)) {
            existing[k] = { stamp: rec.stamp, hash: rec.hash };
          }
        }
      }
    } catch {
      existing = {};
    }
    const key = cacheKeyForPath(resolvedPath);
    delete existing[key];
    existing[key] = entry;
    const keys = Object.keys(existing);
    if (keys.length > MAX_CACHED_FILE_HASHES) {
      const trimmed: Record<string, CachedFileHash> = {};
      for (const key of keys.slice(-MAX_CACHED_FILE_HASHES)) {
        trimmed[key] = existing[key]!;
      }
      existing = trimmed;
    }
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    const tmp = `${cacheFile}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(existing), { encoding: "utf8", mode: 0o600 });
    try {
      fs.renameSync(tmp, cacheFile);
    } catch {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore cleanup errors on contended Windows/read-only filesystems
      }
    }
  } catch {
    // Best-effort cache write; never fail build-identity checks.
  }
}

function rememberFileHash(resolvedPath: string, entry: CachedFileHash, persistToDisk = false): void {
  fileHashCache.delete(resolvedPath);
  fileHashCache.set(resolvedPath, entry);
  while (fileHashCache.size > MAX_CACHED_FILE_HASHES) {
    const oldest = fileHashCache.keys().next().value;
    if (oldest === undefined) break;
    fileHashCache.delete(oldest);
  }
  if (persistToDisk) {
    writeDiskHashCache(resolvedPath, entry);
  }
}

/**
 * Streaming SHA-256 of a runtime binary/bundle, memoized by its bigint stat
 * stamp (`dev:ino:size:mtimeNs:ctimeNs`) in memory (shared across bundles in
 * the same process) and on disk under `<adeHome>/cache/runtime-build-hash.json`.
 *
 * Avoids both the 18 MB single-Buffer allocation of `readFileSync(cli.cjs)`
 * and repeated full-file hashes across short CLI invocations.
 */
/**
 * Packaged installs ship a permanent `Resources/ade-cli/cli.cjs` boot stub
 * beside `cli-impl.cjs`. Both the stub (in-process `ADE_RUNTIME_BUILD_HASH`)
 * and Desktop/CLI freshness checks must hash `cli-impl.cjs` when present so
 * the CLI never treats its own healthy Brain as stale.
 */
export function resolveRuntimeBuildIdentityTarget(filePath: string): string {
  const resolved = path.resolve(filePath);
  if (path.basename(resolved).toLowerCase() === "cli.cjs") {
    const implCandidate = path.join(path.dirname(resolved), "cli-impl.cjs");
    try {
      if (fs.statSync(implCandidate).isFile()) {
        return implCandidate;
      }
    } catch {
      // Fall back to the original path when no sibling `cli-impl.cjs` exists.
    }
  }
  return resolved;
}

export function computeRuntimeBuildHash(filePath: string): string | null {
  const resolved = resolveRuntimeBuildIdentityTarget(filePath);
  let fd: number | null = null;
  try {
    const stat = fs.statSync(resolved, { bigint: true });
    if (!stat.isFile()) return null;
    const stamp = fileStamp(stat);
    const cached = fileHashCache.get(resolved);
    if (cached && cached.stamp === stamp) return cached.hash;
    const allowDisk = canUseDiskHashCache(stat);
    if (allowDisk) {
      const diskHash = readDiskHashCache(resolved, stamp);
      if (diskHash) {
        rememberFileHash(resolved, { stamp, hash: diskHash }, false);
        return diskHash;
      }
    }

    fd = fs.openSync(resolved, "r");
    const fdStatBefore = fs.fstatSync(fd, { bigint: true });
    if (!fdStatBefore.isFile()) return null;
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
    }
    const digest = hash.digest("hex");
    const fdStatAfter = fs.fstatSync(fd, { bigint: true });
    const pathStatAfter = fs.statSync(resolved, { bigint: true });
    // Persist ONLY when the opened handle was stable throughout hashing and still matches `resolved`.
    if (sameFileIdentity(fdStatBefore, fdStatAfter) && sameFileIdentity(fdStatAfter, pathStatAfter)) {
      const verifiedStamp = fileStamp(pathStatAfter);
      rememberFileHash(resolved, { stamp: verifiedStamp, hash: digest }, canUseDiskHashCache(pathStatAfter));
    }
    return digest;
  } catch {
    fileHashCache.delete(resolved);
    return null;
  } finally {
    if (fd != null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

export async function computeRuntimeBuildHashAsync(
  filePath: string,
): Promise<string | null> {
  const resolved = resolveRuntimeBuildIdentityTarget(filePath);
  let handle: fs.promises.FileHandle | null = null;
  try {
    const stat = await fs.promises.stat(resolved, { bigint: true });
    if (!stat.isFile()) return null;
    const stamp = fileStamp(stat);
    const cached = fileHashCache.get(resolved);
    if (cached && cached.stamp === stamp) return cached.hash;
    const allowDisk = canUseDiskHashCache(stat);
    if (allowDisk) {
      const diskHash = readDiskHashCache(resolved, stamp);
      if (diskHash) {
        rememberFileHash(resolved, { stamp, hash: diskHash }, false);
        return diskHash;
      }
    }

    handle = await fs.promises.open(resolved, "r");
    const fdStatBefore = await handle.stat({ bigint: true });
    if (!fdStatBefore.isFile()) return null;
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
    }
    const digest = hash.digest("hex");
    const fdStatAfter = await handle.stat({ bigint: true });
    const pathStatAfter = await fs.promises.stat(resolved, { bigint: true });
    if (sameFileIdentity(fdStatBefore, fdStatAfter) && sameFileIdentity(fdStatAfter, pathStatAfter)) {
      const verifiedStamp = fileStamp(pathStatAfter);
      rememberFileHash(resolved, { stamp: verifiedStamp, hash: digest }, canUseDiskHashCache(pathStatAfter));
    }
    return digest;
  } catch {
    fileHashCache.delete(resolved);
    return null;
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // ignore close errors
      }
    }
  }
}

/**
 * A cheap build identity: the version, and the bundle's size and time so two
 * builds of one version still differ. A stat, not a hash of the bundle;
 * the restart-loop report compares it at every brain start.
 */
export function computeRuntimeBuildStamp(filePath: string, version: string): string {
  try {
    const stat = fs.statSync(resolveRuntimeBuildIdentityTarget(filePath));
    return `${version}+${stat.size}-${Math.round(stat.mtimeMs)}`;
  } catch {
    return version;
  }
}
