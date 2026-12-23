import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Low-level, Windows-lock-resilient synchronous file I/O primitives shared by
 * `layerStore`, `layerVerifier`, `zstdPatch`, `layerApplier`, and `lockFile`.
 *
 * Pure Node built-ins only (`node:crypto`, `node:fs`, `node:path`).
 */

const WINDOWS_TRANSIENT_LOCK_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
// Bounded backoff for Windows Defender / indexer / concurrent reader handles
// during staging extraction, read-side verification, atomic promote, cleanup,
// and GC. Zero delay on the uncontended fast path; ~560 ms worst-case total.
const WINDOWS_LOCK_RETRY_WAITS_MS = [0, 2, 5, 10, 20, 40, 80, 150, 250] as const;
const FSYNC_UNSUPPORTED_CODES = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EROFS", "EBADF", "EPERM", "EISDIR"]);
const SYNC_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

/** Lets a flush that the file system does not support pass, and throws a real failure (EIO, ENOSPC). */
export function throwUnlessFsyncUnsupported(error: unknown): void {
  if (!FSYNC_UNSUPPORTED_CODES.has(errorCodeOf(error))) throw error;
}

export function syncSleepMs(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SYNC_SLEEP_BUFFER, 0, 0, ms);
}

export function errorCodeOf(error: unknown): string {
  if (!error || typeof error !== "object") return "";
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code.toUpperCase() : "";
}

export function isWindowsTransientLockError(
  error: unknown,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "win32" && WINDOWS_TRANSIENT_LOCK_CODES.has(errorCodeOf(error));
}

export type WindowsLockRetryOptions = {
  platform?: NodeJS.Platform;
  waitsMs?: readonly number[];
  jitterFraction?: number;
  random?: () => number;
  sleep?: (ms: number) => void;
  onRetry?: (info: { attempt: number; code: string; waitMs: number }) => void;
};

/**
 * Retries transient Windows file-lock errors (`EBUSY`, `EPERM`, `EACCES`)
 * with bounded backoff + jitter so Windows Defender scans or brief concurrent
 * readers never abort staging, verification, atomic promote, cleanup, or GC.
 */
export function retryWindowsSyncLock<T>(operation: () => T, options: WindowsLockRetryOptions = {}): T {
  const platform = options.platform ?? process.platform;
  const waits = options.waitsMs ?? WINDOWS_LOCK_RETRY_WAITS_MS;
  const jitterFraction = options.jitterFraction ?? 0.25;
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? syncSleepMs;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return operation();
    } catch (error) {
      const baseWaitMs = waits[attempt];
      if (!isWindowsTransientLockError(error, platform) || baseWaitMs === undefined) {
        throw error;
      }
      const code = errorCodeOf(error);
      const jitterSpan = baseWaitMs > 0 && jitterFraction > 0
        ? Math.round(baseWaitMs * jitterFraction * (random() * 2 - 1))
        : 0;
      const waitMs = Math.max(0, baseWaitMs + jitterSpan);
      options.onRetry?.({ attempt: attempt + 1, code, waitMs });
      if (waitMs > 0) {
        sleep(waitMs);
      }
    }
  }
}

export function writeFileFsyncSync(
  filePath: string,
  data: Buffer | string,
  mode = 0o600,
  options: { fsync?: boolean } = {},
): void {
  const shouldFsync = options.fsync !== false;
  retryWindowsSyncLock(() => fs.mkdirSync(path.dirname(filePath), { recursive: true }));
  let fd: number | null = null;
  try {
    fd = retryWindowsSyncLock(() => fs.openSync(filePath, "wx", mode));
    if (typeof data === "string") {
      fs.writeFileSync(fd, data, "utf8");
    } else {
      fs.writeFileSync(fd, data);
    }
    if (shouldFsync) {
      try {
        fs.fsyncSync(fd);
      } catch (error) {
        throwUnlessFsyncUnsupported(error);
      }
    }
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error on cleanup.
      }
    }
  }
}

export function writeFileAtomicDurableSync(filePath: string, data: Buffer | string, mode = 0o600): void {
  const dir = path.dirname(filePath);
  retryWindowsSyncLock(() => fs.mkdirSync(dir, { recursive: true }));
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
  );
  let renamed = false;
  try {
    writeFileFsyncSync(tempPath, data, mode);
    retryWindowsSyncLock(() => fs.renameSync(tempPath, filePath));
    renamed = true;
    if (process.platform !== "win32") {
      let dirFd: number | null = null;
      try {
        dirFd = fs.openSync(dir, "r");
        fs.fsyncSync(dirFd);
      } catch (error) {
        if (!FSYNC_UNSUPPORTED_CODES.has(errorCodeOf(error))) {
          throw new Error(
            `Atomic replacement succeeded for ${path.basename(filePath)}, but parent directory fsync failed (uncertain durability): ${errorCodeOf(error) || "IO_ERROR"}`,
            { cause: error },
          );
        }
      } finally {
        if (dirFd !== null) {
          try {
            fs.closeSync(dirFd);
          } catch {
            // Best-effort close.
          }
        }
      }
    }
  } catch (error) {
    if (!renamed) {
      try {
        retryWindowsSyncLock(() => fs.unlinkSync(tempPath));
      } catch {
        // Preserve original error.
      }
    }
    throw error;
  }
}
