import crypto from "node:crypto";
import fs from "node:fs";

/**
 * How long to wait for another writer before giving up and running anyway.
 * `sleepSync` blocks the thread outright (the Electron main process, the
 * brain's event loop), so this is capped well below anything a user would
 * perceive as a hang: losing the race just means a concurrent writer's change
 * can be overwritten, which every caller tolerates.
 */
const LOCK_WAIT_MS = 200;
const LOCK_RETRY_MS = 20;
/** A lock older than this belonged to a process that died holding it. */
const LOCK_STALE_MS = 5_000;

type LoggerLike = {
  warn: (message: string, fields?: Record<string, unknown>) => void;
};

export type SyncFileLockOptions = {
  logger?: LoggerLike | null;
  /** Logged with `{ path }` when the lock could not be taken in time. */
  event?: string;
};

function sleepSync(ms: number): void {
  // Callers are synchronous all the way up, so the wait has to block rather than yield.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Null when the lock could not be taken; the caller runs anyway. */
function acquire(lockPath: string, nonce: string, options: SyncFileLockOptions): number | null {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    let fd: number | null = null;
    try {
      fd = fs.openSync(lockPath, "wx");
      fs.writeFileSync(fd, nonce);
      return fd;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (fd !== null) {
        // Created but not marked as ours: give it back rather than hold a file the release cannot recognise.
        try {
          fs.closeSync(fd);
          fs.unlinkSync(lockPath);
        } catch {
          // best effort
        }
        return null;
      }
      // Windows answers EPERM/EBUSY while a stale file is being removed.
      if (code !== "EEXIST" && code !== "EPERM" && code !== "EBUSY") return null;
      const heldSince = (() => {
        try {
          return fs.statSync(lockPath).mtimeMs;
        } catch {
          return null;
        }
      })();
      // Only a lock seen to be stale is removed. One that could not be read is
      // gone already (its holder just released) or a new holder's: retried.
      if (heldSince != null && Date.now() - heldSince > LOCK_STALE_MS) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Another process got there first, or (Windows) its owner still holds it open; the retry sorts it out.
        }
      }
      if (Date.now() >= deadline) {
        options.logger?.warn(options.event ?? "sync_file_lock.timeout", { path: lockPath });
        return null;
      }
      sleepSync(LOCK_RETRY_MS);
    }
  }
}

function release(fd: number, lockPath: string, nonce: string): void {
  try {
    fs.closeSync(fd);
  } catch {
    // best effort close
  }
  try {
    // A stale-lock takeover may have replaced it: never delete a later holder's file.
    if (fs.readFileSync(lockPath, "utf8") === nonce) fs.unlinkSync(lockPath);
  } catch {
    // Gone already: a stale-lock takeover removed it.
  }
}

/**
 * Run `fn` holding an exclusive claim on `lockPath`, for the span of one
 * read-modify-write of a file several processes share (the desktop app and
 * the brains on one ADE home). The atomic rename alone does not stop the later
 * writer from overwriting what the earlier one added between its own read and
 * write. An exclusive create (`wx`) is the one primitive that behaves the same
 * on macOS, Linux and Windows.
 *
 * When the lock cannot be taken in time (a live holder that never lets go, an
 * unwritable or missing folder: the caller creates it, with its own mode),
 * `fn` runs anyway: losing a race is a better outcome than failing work that
 * already succeeded.
 */
export function withSyncFileLock<T>(lockPath: string, fn: () => T, options: SyncFileLockOptions = {}): T {
  const nonce = crypto.randomUUID();
  const fd = acquire(lockPath, nonce, options);
  try {
    return fn();
  } finally {
    if (fd !== null) release(fd, lockPath, nonce);
  }
}
