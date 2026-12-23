import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { processWide } from "../shared/processWide";

/**
 * How long to wait for another writer before giving up. `sleepSync` blocks
 * the thread outright (the Electron main process, the brain's event loop), so
 * this is capped well below anything a user would perceive as a hang. Without
 * `strict`, losing the race just means a concurrent writer's change can be
 * overwritten; with it, the caller is told and tries again on a later write.
 */
const LOCK_WAIT_MS = 200;
const LOCK_RETRY_MS = 20;
/**
 * A lock is taken over sooner only when its holder is shown dead (on this
 * host, its pid gone). Past this age it is taken over whoever held it: a
 * holder on another host or a file that does not say (an older build's, one
 * caught before its holder wrote it), or a reused pid that looks alive. A
 * holder keeps it for one read-merge-write, so a live one is never this slow.
 */
const LOCK_CEILING_MS = 60_000;

type LoggerLike = {
  warn: (message: string, fields?: Record<string, unknown>) => void;
};

export type SyncFileLockOptions = {
  logger?: LoggerLike | null;
  /** Logged with `{ path }` when the lock could not be taken in time. */
  event?: string;
  /**
   * Run `fn` only while holding the lock: when it could not be taken (timed
   * out, or the lock file could not be made), `fn` does not run and
   * `SyncFileLockError` is thrown instead. For a save that would otherwise
   * erase another writer's record; the caller reports it failed.
   */
  strict?: boolean;
};

/** Thrown by a `strict` `withSyncFileLock` that could not take the lock; `fn` did not run. */
export class SyncFileLockError extends Error {
  constructor(
    readonly lockPath: string,
    /** `timeout`: another holder kept it past the wait; `unavailable`: the lock file could not be made. */
    readonly reason: "timeout" | "unavailable",
  ) {
    super(reason === "timeout" ? `Timed out waiting for the lock ${lockPath}` : `Could not create the lock ${lockPath}`);
    this.name = "SyncFileLockError";
  }
}

/** What a lock file says about its holder. An older build wrote the bare nonce. */
type LockOwner = { nonce: string; pid: number | null; host: string | null };

/** The locks this process holds now. (Unlike `lockFile.ts`, this lock also names its host.) */
const heldNonces = processWide("syncFileLock.held", () => new Set<string>());

function readLockOwner(raw: string): LockOwner | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && typeof (parsed as { nonce?: unknown }).nonce === "string") {
      const { nonce, pid, host } = parsed as { nonce: string; pid?: unknown; host?: unknown };
      return {
        nonce,
        pid: typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 ? pid : null,
        host: typeof host === "string" ? host : null,
      };
    }
  } catch {
    // Not JSON: an older build's bare nonce, or not written yet.
  }
  const nonce = raw.trim();
  return nonce && !nonce.startsWith("{") ? { nonce, pid: null, host: null } : null;
}

/** Alive unless the OS says there is no such process (EPERM: alive, just not ours to signal). */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code !== "ESRCH";
  }
}

/** The lock file's content and age; null when it could not be read (gone, or Windows delete-pending). */
function snapshotLock(lockPath: string): { raw: string; mtimeMs: number } | null {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    return { raw, mtimeMs: fs.statSync(lockPath).mtimeMs };
  } catch {
    return null;
  }
}

function isStale(snapshot: { raw: string; mtimeMs: number }, host: string): boolean {
  if (Date.now() - snapshot.mtimeMs > LOCK_CEILING_MS) return true;
  const owner = readLockOwner(snapshot.raw);
  if (owner?.pid == null || owner.host !== host) return false;
  // This process knows its own locks. Any other under its id is from an
  // earlier process that had the same id.
  return owner.pid === process.pid ? !heldNonces.has(owner.nonce) : !processAlive(owner.pid);
}

function sleepSync(ms: number): void {
  // Callers are synchronous all the way up, so the wait has to block rather than yield.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The lock's descriptor, or why it could not be taken. */
function acquire(lockPath: string, nonce: string, options: SyncFileLockOptions): number | SyncFileLockError["reason"] {
  const deadline = Date.now() + LOCK_WAIT_MS;
  const host = os.hostname();
  for (;;) {
    let fd: number | null = null;
    try {
      fd = fs.openSync(lockPath, "wx");
      fs.writeFileSync(fd, JSON.stringify({ nonce, pid: process.pid, host }));
      heldNonces.add(nonce);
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
        return "unavailable";
      }
      // Windows answers EPERM/EBUSY, or EACCES, while a stale file is
      // delete-pending. Elsewhere EACCES is only ever an unwritable folder.
      const contended = code === "EEXIST" || code === "EPERM" || code === "EBUSY"
        || (code === "EACCES" && process.platform === "win32");
      if (!contended) return "unavailable";
      // Only a lock seen to be stale is removed. One that could not be read is
      // gone already (its holder just released) or a new holder's: retried.
      const seen = snapshotLock(lockPath);
      if (seen && isStale(seen, host)) {
        // Read again first: another waiter may have taken this same dead lock
        // over and made its own since, which must not be deleted. A window of
        // microseconds remains between this read and the unlink; the stores
        // tolerate it, since every write merges the file in first, so a record
        // a lost race drops is written back on its owner's next write.
        const again = snapshotLock(lockPath);
        if (again && again.raw === seen.raw && again.mtimeMs === seen.mtimeMs) {
          try {
            fs.unlinkSync(lockPath);
            continue;
          } catch {
            // Another process got there first, or (Windows) its owner still holds it open; the retry sorts it out.
          }
        }
      }
      if (Date.now() >= deadline) {
        options.logger?.warn(options.event ?? "sync_file_lock.timeout", { path: lockPath });
        return "timeout";
      }
      sleepSync(LOCK_RETRY_MS);
    }
  }
}

function release(fd: number, lockPath: string, nonce: string): void {
  heldNonces.delete(nonce);
  try {
    fs.closeSync(fd);
  } catch {
    // best effort close
  }
  try {
    // A stale-lock takeover may have replaced it: never delete a later holder's file.
    if (readLockOwner(fs.readFileSync(lockPath, "utf8"))?.nonce === nonce) fs.unlinkSync(lockPath);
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
 * already succeeded. With `strict`, it does not run, and `SyncFileLockError`
 * is thrown.
 */
export function withSyncFileLock<T>(lockPath: string, fn: () => T, options: SyncFileLockOptions = {}): T {
  const nonce = crypto.randomUUID();
  const taken = acquire(lockPath, nonce, options);
  if (typeof taken !== "number" && options.strict) throw new SyncFileLockError(lockPath, taken);
  const fd = typeof taken === "number" ? taken : null;
  try {
    return fn();
  } finally {
    if (fd !== null) release(fd, lockPath, nonce);
  }
}
