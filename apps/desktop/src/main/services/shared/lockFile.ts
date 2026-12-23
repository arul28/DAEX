import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { readLinuxBootId, readLinuxProcessStat, readProcessStartTimeMs } from "../processes/processStartTime";
import { errorCodeOf, retryWindowsSyncLock } from "./layers/layerFileIo";

/**
 * Lock files whose owner can be told apart from a later process with the same
 * process id.
 *
 * A process id alone does not say who wrote a lock. The OS reuses ids, and a
 * cloud computer starts the same processes in the same order, so a brain that
 * was killed comes back under the SAME id: its own old lock then read as held
 * by a live process, forever. A lock therefore also records a random id and
 * the start of its owner, and it counts as held only while that exact process
 * runs.
 *
 * The holder keeps the lock file open until it removes it, and holds it from
 * the main thread only (the list of held locks is per thread).
 */
export type LockFileOwner = {
  /** Unique per claim. Older builds wrote none, or their own format. */
  id: string | null;
  pid: number;
  /** See {@link processStartId}. Absent in older builds' locks and where the OS cannot tell. */
  startId: string | null;
  createdAtMs: number;
};

export type LockFileClaim = { lockPath: string; fd: number; id: string };

export type LockFileOptions = {
  /**
   * The lock is held for one quick write, never for work that takes seconds.
   * Its process id is then written as text. An older build trusts a numeric id
   * for as long as any process has it, but gives a lock without one up after
   * 10 to 30 seconds: so when an update is rolled back, a lock this build left
   * behind cannot stop the older one for good.
   */
  heldBriefly?: boolean;
};

/**
 * An empty or unreadable lock says nothing about its owner. A holder writes
 * its record right after it creates the file, so one this old was left by a
 * process that died in between.
 */
const UNREADABLE_LOCK_STALE_MS = 10_000;
/**
 * A lock this young from another running process is a normal wait: do not
 * spend a `ps` on it.
 */
const YOUNG_LOCK_MS = 1_000;
/** `ps` and the Linux boot time round to a second. */
const START_TIME_TOLERANCE_MS = 2_000;
/** The OS counts from the launch, Node from when it is loaded, which a busy computer delays. */
const OWN_START_TOLERANCE_MS = 10_000;
/** A waiter polls every few ms; the start of a process is asked for once in this long. */
const START_ID_CACHE_MS = 5_000;
const MAX_TAKEOVER_GENERATIONS = 8;
/** libuv on Windows: open with no sharing at all (`UV_FS_O_EXLOCK`). Node passes it on but does not name it. */
const WINDOWS_OPEN_EXCLUSIVE = 0x1000_0000;

/** On `globalThis`: two bundles in one process must see each other's locks. */
const HELD_LOCKS_KEY = Symbol.for("daex.lockFile.held");
function heldLockIds(): Set<string> {
  const scope = globalThis as { [HELD_LOCKS_KEY]?: Set<string> };
  return (scope[HELD_LOCKS_KEY] ??= new Set<string>());
}

/**
 * Names one run of a process: equal for two readers of the same live process,
 * and different for a later process with the same id. It does not move when
 * the wall clock does (a computer that sleeps for hours, a time sync), which
 * a start time compared with `createdAt` would.
 *
 * - Linux: boot id plus start tick. Both survive a resume from memory, and a
 *   cold boot or a copied disk has a new boot id.
 * - macOS: the start time the kernel recorded, which it never adjusts.
 * - Windows: null. The open file handle tells there ({@link isOpenOnWindows}).
 */
export function processStartId(pid: number): string | null {
  if (process.platform === "win32") return null;
  if (process.platform === "linux") {
    const boot = readLinuxBootId();
    const stat = boot ? readLinuxProcessStat(pid) : null;
    return stat ? `${boot}:${stat.startTicks}` : null;
  }
  const startedAtMs = readProcessStartTimeMs(pid);
  return startedAtMs == null ? null : `${MAC_START_PREFIX}${startedAtMs}`;
}

const MAC_START_PREFIX = "start:";

/**
 * A Linux process's start on the wall clock, for an older build's lock, which
 * holds no start id. Null unless the same sum gives this process's own start
 * right: it does not after the clock was set, after a virtual machine was
 * paused, or in a container that hides the host's uptime.
 */
function readLinuxStartedAtMs(pid: number): number | null {
  const bootedAtMs = Date.now() - os.uptime() * 1000;
  // Linux reports process times in 100 ticks a second on every build DAEX runs on.
  const startedAtMs = (of: number): number => bootedAtMs + Number(readLinuxProcessStat(of)?.startTicks ?? Number.NaN) * 10;
  if (!(Math.abs(startedAtMs(process.pid) - performance.timeOrigin) < OWN_START_TOLERANCE_MS)) return null;
  const read = startedAtMs(pid);
  return Number.isFinite(read) ? read : null;
}

let lastStartRead: { pid: number; startId: string | null; startedAtMs: number | null; readAt: number } | null = null;

function readProcessStart(pid: number): { startId: string | null; startedAtMs: number | null } {
  const now = performance.now();
  if (lastStartRead?.pid === pid && now - lastStartRead.readAt < START_ID_CACHE_MS) return lastStartRead;
  const startId = processStartId(pid);
  lastStartRead = {
    pid,
    startId,
    startedAtMs: process.platform === "linux"
      ? readLinuxStartedAtMs(pid)
      : startId == null ? null : Number(startId.slice(MAC_START_PREFIX.length)),
    readAt: now,
  };
  return lastStartRead;
}

let ownStartId: string | null | undefined;

/** {@link processStartId} of this process, read once. */
export function ownProcessStartId(): string | null {
  return ownStartId === undefined ? (ownStartId = processStartId(process.pid)) : ownStartId;
}

/** False only when the OS says there is no such process, or it is a killed one nobody has collected yet. */
function pidRuns(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return errorCodeOf(error) !== "ESRCH";
  }
  if (process.platform !== "linux") return true;
  const state = readLinuxProcessStat(pid)?.state;
  return state !== "Z" && state !== "X";
}

/**
 * Whether the process that wrote this record is gone. When the OS cannot
 * tell, the answer is no: a lock is never taken from a process that may live.
 */
export function lockOwnerIsGone(owner: LockFileOwner): boolean {
  // This process knows its own locks. Anything else under its id is from an
  // earlier process, or from a release that could not remove the file.
  if (owner.pid === process.pid) return owner.id == null || !heldLockIds().has(owner.id);
  if (!pidRuns(owner.pid)) return true;
  const ageMs = Date.now() - owner.createdAtMs;
  if (ageMs >= 0 && ageMs < YOUNG_LOCK_MS) return false;
  const running = readProcessStart(owner.pid);
  if (owner.startId != null) return running.startId != null && running.startId !== owner.startId;
  // An older build's lock: its owner started before it wrote the lock.
  if (!Number.isFinite(owner.createdAtMs)) return false;
  if (running.startedAtMs != null) return running.startedAtMs - owner.createdAtMs > START_TIME_TOLERANCE_MS;
  return false;
}

/** The owner in a lock file's text, or null when it names no process. Reads older builds' formats too. */
export function parseLockFileOwner(raw: string, fallbackCreatedAtMs = Number.NaN): LockFileOwner | null {
  let record: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    // Some older locks hold the bare process id.
    record = typeof parsed === "number" ? { pid: parsed } : (parsed ?? {}) as Record<string, unknown>;
  } catch {
    record = { pid: Number.parseInt(raw, 10) };
  }
  const pid = Number(record.pid);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const createdAtMs = typeof record.createdAt === "string" ? Date.parse(record.createdAt) : Number(record.createdAt ?? Number.NaN);
  return {
    id: typeof record.id === "string" && record.id ? record.id : null,
    pid,
    startId: typeof record.startId === "string" && record.startId ? record.startId : null,
    createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : fallbackCreatedAtMs,
  };
}

/**
 * Windows has no process start time to read cheaply, but its kernel closes a
 * dead process's files. A holder keeps its lock open, so a lock that opens
 * with no sharing has no holder. Any refusal reads as held: a virus scanner
 * that has the file open for a moment only makes the caller look again.
 */
function isOpenOnWindows(lockPath: string): boolean {
  try {
    fs.closeSync(fs.openSync(lockPath, fs.constants.O_RDONLY | WINDOWS_OPEN_EXCLUSIVE));
    return false;
  } catch (error) {
    return errorCodeOf(error) !== "ENOENT";
  }
}

type SeenLock = { raw: string; mtimeMs: number; ino: number };

/** The lock as it is now; null when there is none, "unknown" when it cannot be read. */
function readLock(lockPath: string): SeenLock | null | "unknown" {
  try {
    const stat = fs.statSync(lockPath);
    return { raw: fs.readFileSync(lockPath, "utf8"), mtimeMs: stat.mtimeMs, ino: stat.ino };
  } catch (error) {
    return errorCodeOf(error) === "ENOENT" ? null : "unknown";
  }
}

function isAbandoned(lockPath: string, seen: SeenLock): boolean {
  const owner = parseLockFileOwner(seen.raw, seen.mtimeMs);
  // Also old when its time is in the future: the clock was set back since.
  const isOld = Math.abs(Date.now() - seen.mtimeMs) > UNREADABLE_LOCK_STALE_MS;
  if (process.platform === "win32") {
    if (isOpenOnWindows(lockPath)) return false;
    // Some older builds closed the file while they held the lock.
    return owner?.id != null || isOld || (owner != null && lockOwnerIsGone(owner));
  }
  return owner ? lockOwnerIsGone(owner) : isOld;
}

/**
 * One attempt to take the lock, after removing one that was left behind: the
 * claim, or the contention error when a live process has it. `isContention`
 * says which `open` errors mean that; any other error is thrown.
 */
export function tryClaimLockFile(
  lockPath: string,
  isContention: (error: unknown) => boolean,
  options: LockFileOptions = {},
): LockFileClaim | { heldError: unknown } {
  for (let retried = false; ; retried = true) {
    try {
      return claimLockFile(lockPath, options);
    } catch (error) {
      if (!isContention(error)) throw error;
      // At most one more try, so a lock that cannot be made (a folder Windows
      // refuses) still ends in the caller's wait and its deadline.
      if (retried || !removeAbandonedLock(lockPath)) return { heldError: error };
    }
  }
}

/**
 * Creates the lock file, or throws what `open` threw: EEXIST (on Windows also
 * EPERM, EACCES or EBUSY) while another process has it.
 */
function claimLockFile(lockPath: string, options: LockFileOptions): LockFileClaim {
  const startId = ownProcessStartId();
  const id = `${process.pid}:${crypto.randomUUID()}`;
  const fd = fs.openSync(lockPath, "wx", 0o600);
  let mine = true;
  try {
    fs.writeFileSync(fd, JSON.stringify({
      id,
      pid: options.heldBriefly ? String(process.pid) : process.pid,
      ...(startId ? { startId } : {}),
      createdAt: new Date().toISOString(),
    }));
    // A computer that slept between the two calls above leaves an empty lock
    // that looks old, so another process may have taken it over meanwhile.
    // (On Windows the open file already stops that.)
    if (process.platform !== "win32") {
      mine = lockIdAt(lockPath) === id;
      if (!mine) throw Object.assign(new Error(`EEXIST: ${lockPath} was taken over`), { code: "EEXIST" });
    }
  } catch (error) {
    try { fs.closeSync(fd); } catch { /* the first error is the one to report */ }
    if (mine) try { fs.unlinkSync(lockPath); } catch { /* the first error is the one to report */ }
    throw error;
  }
  heldLockIds().add(id);
  return { lockPath, fd, id };
}

function lockIdAt(lockPath: string): string | null {
  const seen = readLock(lockPath);
  return seen && seen !== "unknown" ? parseLockFileOwner(seen.raw)?.id ?? null : null;
}

/**
 * Removes the lock, and only this claim's lock. The file stays open until its
 * name is gone, so no other process sees it as abandoned in between. A remove
 * that fails leaves a lock the next claim clears.
 */
export function releaseLockFile(claim: LockFileClaim): void {
  try {
    if (process.platform === "win32" || lockIdAt(claim.lockPath) === claim.id) {
      retryWindowsSyncLock(() => fs.unlinkSync(claim.lockPath));
    }
  } catch {
    // See above.
  } finally {
    try { fs.closeSync(claim.fd); } catch { /* already closed */ }
    heldLockIds().delete(claim.id);
  }
}

/** Whether this process holds the lock now. A synchronous wait for it could never end. */
export function isLockHeldByThisProcess(lockPath: string): boolean {
  const id = lockIdAt(lockPath);
  return id != null && heldLockIds().has(id);
}

/**
 * Removes a lock whose owner is gone. True when there is no lock now.
 *
 * Two waiters can see the same abandoned lock, and the slower one must not
 * remove the lock the faster one made since. So one waiter at a time removes
 * it: the one that makes the guard file for exactly this lock, which then
 * reads the lock again. A guard is never removed while the lock it is for is
 * still there; when its maker died, the next waiter makes the next guard.
 */
function removeAbandonedLock(lockPath: string): boolean {
  const seen = readLock(lockPath);
  if (seen === null) return true;
  if (seen === "unknown" || !isAbandoned(lockPath, seen)) return false;

  const digest = crypto.createHash("sha256").update(`${seen.ino}:${seen.mtimeMs}:${seen.raw}`).digest("hex").slice(0, 12);
  const deadGuards: string[] = [];
  for (let generation = 0; generation < MAX_TAKEOVER_GENERATIONS; generation += 1) {
    const guardPath = `${lockPath}.takeover-${digest}-${generation}`;
    let guard: LockFileClaim;
    try {
      guard = claimLockFile(guardPath, { heldBriefly: true });
    } catch {
      const other = readLock(guardPath);
      if (other === null || other === "unknown" || !isAbandoned(guardPath, other)) return false;
      deadGuards.push(guardPath);
      continue;
    }
    let removed = false;
    try {
      const now = readLock(lockPath);
      if (now === null) {
        removed = true;
      } else if (now !== "unknown" && now.raw === seen.raw && now.ino === seen.ino && now.mtimeMs === seen.mtimeMs) {
        retryWindowsSyncLock(() => fs.unlinkSync(lockPath));
        removed = true;
      }
    } catch (error) {
      removed = errorCodeOf(error) === "ENOENT";
    } finally {
      releaseLockFile(guard);
    }
    if (removed) {
      for (const dead of deadGuards) {
        try { fs.unlinkSync(dead); } catch { /* another waiter removed it */ }
      }
    }
    return removed;
  }
  return false;
}
