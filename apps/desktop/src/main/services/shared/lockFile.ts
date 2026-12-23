import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import {
  readLinuxBootId,
  readLinuxProcessStat,
  readProcessStartTimeMs,
  readProcessStartTimesMs,
} from "../processes/processStartTime";
import { errorCodeOf, isWindowsTransientLockError, retryWindowsSyncLock } from "./layers/layerFileIo";
import { processWide } from "./processWide";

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
  /** See {@link processStartId}. Absent in older builds' locks and where the OS could not tell yet. */
  startId: string | null;
  createdAtMs: number;
};

export type LockFileClaim = { lockPath: string; fd: number; id: string };

export type LockFileOptions = {
  /**
   * The lock is held for one quick write, never for work that takes seconds.
   * So one that is a minute old, and that names no exact process, was left
   * behind.
   *
   * On Linux its process id is written as text. An older build trusts a
   * numeric id for as long as any process has it, but gives a lock without one
   * up after 10 to 30 seconds. A cloud computer repeats its ids, so when an
   * update is rolled back there, a lock this build left behind would otherwise
   * stop the older one for good.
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
 * A holder that needed this long to write its record gives the lock up: a
 * computer that slept, or a paused process, leaves an empty lock, and another
 * process may be removing it right now. Well under the time above, so a holder
 * that goes on is one that nobody saw as abandoned.
 */
const CLAIM_LIMIT_MS = 5_000;
/**
 * A lock this young is a normal wait, whoever wrote it: do not spend a `ps` on
 * it, and do not take it from a holder this process cannot see (another
 * container, or a worker thread, which has the same process id).
 */
const YOUNG_LOCK_MS = 1_000;
/** See {@link LockFileOptions.heldBriefly}. */
const BRIEF_LOCK_STALE_MS = 60_000;
/** After a sleep a live holder's lock looks old, so this process first watches it for a moment. */
const BRIEF_LOCK_WATCH_MS = 2_000;
/** The same for longer work. Every caller waits for at least 10 seconds. */
const INEXACT_LOCK_WATCH_MS = 5_000;
/** No work under a lock takes this long. A lock this old that names no exact process is held only when its process is clearly the older one. */
const INEXACT_LOCK_STALE_MS = 10 * 60_000;
/** `ps` and the Linux boot time round to a second. */
const START_ROUNDING_MS = 1_000;
const LOCK_START_TOLERANCE_MS = 2 * START_ROUNDING_MS;
/** A record of longer work: a clock that was corrected must not end that work. */
const RECORD_START_TOLERANCE_MS = 60_000;
/** The OS counts from the launch, Node from when it is loaded, which a busy computer delays. */
const OWN_START_TOLERANCE_MS = 10_000;
/** A waiter polls every few ms; the start of a process is asked for once in this long. */
const START_ID_CACHE_MS = 5_000;
/** Only a waiter that was killed leaves a guard, so this many never come together. */
const MAX_TAKEOVER_GENERATIONS = 64;
/** libuv on Windows: open with no sharing at all (`UV_FS_O_EXLOCK`). Node passes it on but does not name it. */
const WINDOWS_OPEN_EXCLUSIVE = 0x1000_0000;
/** What a holder writes into a lock file that it could not remove. An older build gives it up by its age. */
const RELEASED = JSON.stringify({ released: true });

const heldLockIds = processWide("lockFile.held", () => new Set<string>());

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
 * A Linux process's start on the wall clock, for a record that holds no start
 * id. Null unless the same sum gives this process's own start right: it does
 * not after the clock was set, after a virtual machine was paused, or in a
 * container that hides the host's uptime.
 */
function readLinuxStartedAtMs(pid: number): number | null {
  const bootedAtMs = Date.now() - os.uptime() * 1000;
  // Linux reports process times in 100 ticks a second on every build DAEX runs on.
  const startedAtMs = (of: number): number => bootedAtMs + Number(readLinuxProcessStat(of)?.startTicks ?? Number.NaN) * 10;
  if (!(Math.abs(startedAtMs(process.pid) - performance.timeOrigin) < OWN_START_TOLERANCE_MS)) return null;
  const read = startedAtMs(pid);
  return Number.isFinite(read) ? read : null;
}

type ProcessStart = { startId: string | null; startedAtMs: number | null };

function readProcessStart(pid: number): ProcessStart {
  const startId = processStartId(pid);
  const startedAtMs = process.platform === "linux"
    ? readLinuxStartedAtMs(pid)
    : startId == null ? null : Number(startId.slice(MAC_START_PREFIX.length));
  return { startId, startedAtMs };
}

let lastStartRead: (ProcessStart & { pid: number; readAt: number }) | null = null;
let ownStartId: string | null | undefined;
let readingOwnStart = false;

/** {@link processStartId} of this process, read once. On macOS the first call runs `ps`. */
export function ownProcessStartId(): string | null {
  return ownStartId === undefined ? (ownStartId = processStartId(process.pid)) : ownStartId;
}

/**
 * The same without a wait, for a lock that is taken often and held briefly. On
 * macOS it is null until a `ps` in the background has answered, and a short
 * command never starts one: its lock then goes by its age.
 */
function ownProcessStartIdIfKnown(): string | null {
  if (process.platform !== "darwin" || ownStartId !== undefined) return ownProcessStartId();
  if (!readingOwnStart && process.uptime() > UNREADABLE_LOCK_STALE_MS / 1000) {
    readingOwnStart = true;
    void readProcessStartTimesMs([process.pid]).then((times) => {
      const startedAtMs = times.get(process.pid);
      if (startedAtMs != null) ownStartId = `${MAC_START_PREFIX}${startedAtMs}`;
      readingOwnStart = false;
    }, () => undefined);
  }
  return null;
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

type RecordWriter = { pid: number; startId?: string | null; createdAtMs: number };

/**
 * What the OS says about the process that wrote a record with its pid:
 *
 * - `gone`: it ended, or a later process has the pid now.
 * - `running`: it is that same process, or (a record with no start id) one
 *   that was there before the record.
 * - `unknown`: the pid runs, and the OS does not say since when.
 *
 * A caller that can meet its own pid answers that case itself, because only
 * it knows what it holds.
 */
export function writerProcessState(
  writer: RecordWriter,
  toleranceMs = RECORD_START_TOLERANCE_MS,
): "gone" | "running" | "unknown" {
  if (!pidRuns(writer.pid)) return "gone";
  const judge = (now: ProcessStart): "gone" | "running" | "unknown" => {
    if (writer.startId != null) {
      return now.startId == null ? "unknown" : now.startId === writer.startId ? "running" : "gone";
    }
    if (now.startedAtMs == null || !Number.isFinite(writer.createdAtMs)) return "unknown";
    // It started before it wrote the record.
    return now.startedAtMs - writer.createdAtMs > toleranceMs ? "gone" : "running";
  };
  const at = performance.now();
  if (lastStartRead?.pid === writer.pid && at - lastStartRead.readAt < START_ID_CACHE_MS) {
    const known = judge(lastStartRead);
    // The pid may have a new owner since that read, so "gone" is asked again.
    if (known !== "gone") return known;
  }
  lastStartRead = { ...readProcessStart(writer.pid), pid: writer.pid, readAt: at };
  return judge(lastStartRead);
}

/** Whether that process is gone for certain. Nothing is taken from one that may live. */
export function writerProcessIsGone(writer: RecordWriter): boolean {
  return writerProcessState(writer) === "gone";
}

const firstSeenOldMs = new Map<string, number>();

/** How long ago this process first saw this same lock when it was already old. */
function watchedForMs(owner: LockFileOwner): number {
  const lock = `${owner.id}:${owner.pid}:${owner.createdAtMs}`;
  const now = performance.now();
  const firstSeenMs = firstSeenOldMs.get(lock);
  if (firstSeenMs !== undefined) return now - firstSeenMs;
  if (firstSeenOldMs.size >= 100) firstSeenOldMs.clear();
  firstSeenOldMs.set(lock, now);
  return 0;
}

/** Whether the owner of a lock is gone. */
export function lockOwnerIsGone(owner: LockFileOwner, options: LockFileOptions = {}): boolean {
  if (owner.id != null && heldLockIds.has(owner.id)) return false;
  // Negative after the clock was set back: then it is not young.
  const ageMs = Date.now() - owner.createdAtMs;
  if (ageMs >= 0 && ageMs < YOUNG_LOCK_MS) return false;
  // This process knows its own locks. Anything else under its id is from an earlier process.
  if (owner.pid === process.pid) return true;
  if (owner.startId == null && ageMs >= 0 && ageMs < UNREADABLE_LOCK_STALE_MS) return !pidRuns(owner.pid);
  const state = writerProcessState(owner, LOCK_START_TOLERANCE_MS);
  if (state === "gone") return true;
  // An exact match is a live holder, whatever the age.
  if (owner.startId != null && state === "running") return false;
  if (options.heldBriefly) return Math.abs(ageMs) > BRIEF_LOCK_STALE_MS && watchedForMs(owner) > BRIEF_LOCK_WATCH_MS;
  if (!(Math.abs(ageMs) > INEXACT_LOCK_STALE_MS && watchedForMs(owner) > INEXACT_LOCK_WATCH_MS)) return false;
  // An exact name, and no start to compare it with. A live holder can be this old after a sleep, and `ps`
  // fails on a busy computer or in a sandbox. So it counts only while this process can read a start: its own.
  if (owner.startId != null) return processStartId(process.pid) != null && processStartId(owner.pid) !== owner.startId;
  // The tolerance also covers a later process that started right after the lock was made. `ps` drops the
  // part of a second, so a start inside the second before the lock can be a later one too.
  return writerProcessState(owner, -START_ROUNDING_MS) !== "running";
}

/** The owner in a lock file's text, or null when it names no process. Reads older builds' formats too. */
function parseLockFile(raw: string, fallbackCreatedAtMs = Number.NaN): LockFileOwner | "released" | null {
  let record: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    // Some older locks hold the bare process id.
    record = typeof parsed === "number" ? { pid: parsed } : (parsed ?? {}) as Record<string, unknown>;
  } catch {
    record = { pid: Number.parseInt(raw, 10) };
  }
  if (record.released === true) return "released";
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

function isAbandoned(lockPath: string, seen: SeenLock, options: LockFileOptions): boolean {
  if (process.platform === "win32" && isOpenOnWindows(lockPath)) return false;
  const owner = parseLockFile(seen.raw, seen.mtimeMs);
  if (owner === "released") return true;
  // Also old when its time is in the future: the clock was set back since.
  if (owner === null) return Math.abs(Date.now() - seen.mtimeMs) > UNREADABLE_LOCK_STALE_MS;
  // On Windows nobody has it open here. This build never closes a lock it
  // holds. Some older ones did, and wrote no id into it.
  return (process.platform === "win32" && owner.id != null) || lockOwnerIsGone(owner, options);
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
      if (retried || !removeAbandonedLock(lockPath, options)) return { heldError: error };
    }
  }
}

/**
 * Creates the lock file, or throws what `open` threw: EEXIST (on Windows also
 * EPERM, EACCES or EBUSY) while another process has it.
 */
function claimLockFile(lockPath: string, options: LockFileOptions): LockFileClaim {
  const startId = options.heldBriefly ? ownProcessStartIdIfKnown() : ownProcessStartId();
  const id = `${process.pid}:${crypto.randomUUID()}`;
  const startedAtMs = Date.now();
  const isLate = (): boolean => Math.abs(Date.now() - startedAtMs) > CLAIM_LIMIT_MS;
  const fd = fs.openSync(lockPath, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify({
      id,
      pid: options.heldBriefly && process.platform === "linux" ? String(process.pid) : process.pid,
      ...(startId ? { startId } : {}),
      createdAt: new Date().toISOString(),
    }));
    if (isLate()) throw Object.assign(new Error(`EEXIST: ${lockPath} was given up after a pause`), { code: "EEXIST" });
  } catch (error) {
    // Late, the name may be another process's lock by now.
    giveUpLockFile(lockPath, fd, !isLate());
    throw error;
  }
  heldLockIds.add(id);
  return { lockPath, fd, id };
}

/** Removes this process's lock when `isOurs`, or else marks it released through the open file, which is always its own. */
function giveUpLockFile(lockPath: string, fd: number, isOurs: boolean): void {
  try {
    let removed = false;
    if (isOurs) {
      try {
        retryWindowsSyncLock(() => fs.unlinkSync(lockPath));
        removed = true;
      } catch (error) {
        removed = errorCodeOf(error) === "ENOENT";
      }
    }
    if (!removed) {
      fs.ftruncateSync(fd, 0);
      fs.writeSync(fd, RELEASED, 0);
    }
  } catch {
    // It stays with this process's id on it, which no longer counts once the process ends.
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
  }
}

/** Whether the name still leads to this open file. Needs no second open file: a process can run out of them. */
function isStillNamed(lockPath: string, fd: number): boolean {
  try {
    const named = fs.statSync(lockPath);
    const open = fs.fstatSync(fd);
    // Windows can give one volume two numbers here, one for a name and one for an open file.
    return named.ino === open.ino && (process.platform === "win32" || named.dev === open.dev);
  } catch {
    return false;
  }
}

/**
 * Removes the lock, and only this claim's lock. The file stays open until its
 * name is gone, so no other process sees it as abandoned in between.
 */
export function releaseLockFile(claim: LockFileClaim): void {
  giveUpLockFile(claim.lockPath, claim.fd, isStillNamed(claim.lockPath, claim.fd));
  heldLockIds.delete(claim.id);
}

/**
 * Removes a lock whose owner is gone. True when there is no lock now. Throws
 * when the disk or the system refuses (a full disk), which is no contention.
 *
 * Two waiters can see the same abandoned lock, and the slower one must not
 * remove the lock the faster one made since. So one waiter at a time removes
 * it: the one that makes the guard file for exactly this lock, which then
 * reads the lock again. A guard is never removed while the lock it is for is
 * still there; when its maker died, the next waiter makes the next guard.
 */
function removeAbandonedLock(lockPath: string, options: LockFileOptions): boolean {
  const seen = readLock(lockPath);
  if (seen === null) return true;
  if (seen === "unknown" || !isAbandoned(lockPath, seen, options)) return false;

  const digest = crypto.createHash("sha256").update(`${seen.ino}:${seen.mtimeMs}:${seen.raw}`).digest("hex").slice(0, 12);
  const deadGuards: string[] = [];
  for (let generation = 0; generation < MAX_TAKEOVER_GENERATIONS; generation += 1) {
    const guardPath = `${lockPath}.takeover-${digest}-${generation}`;
    let guard: LockFileClaim;
    try {
      guard = claimLockFile(guardPath, { heldBriefly: true });
    } catch (error) {
      if (errorCodeOf(error) !== "EEXIST" && !isWindowsTransientLockError(error)) throw error;
      const other = readLock(guardPath);
      if (other === null || other === "unknown" || !isAbandoned(guardPath, other, { heldBriefly: true })) return false;
      deadGuards.push(guardPath);
      continue;
    }
    let isFree = false;
    let seenIsGone = false;
    try {
      const now = readLock(lockPath);
      if (now === null) {
        isFree = true;
      } else if (now !== "unknown") {
        if (now.raw === seen.raw && now.ino === seen.ino && now.mtimeMs === seen.mtimeMs) {
          retryWindowsSyncLock(() => fs.unlinkSync(lockPath));
          isFree = true;
        }
        seenIsGone = true;
      }
    } catch (error) {
      isFree = errorCodeOf(error) === "ENOENT";
    } finally {
      releaseLockFile(guard);
    }
    if (isFree || seenIsGone) {
      for (const dead of deadGuards) {
        try { fs.unlinkSync(dead); } catch { /* another waiter removed it */ }
      }
    }
    return isFree;
  }
  return false;
}
