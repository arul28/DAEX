import fs from "node:fs";
import path from "node:path";
import {
  releaseLockFile,
  tryClaimLockFile,
  type LockFileClaim,
  type LockFileOptions,
} from "../../../desktop/src/main/services/shared/lockFile";

/**
 * Cross-process mutual exclusion over one lock file.
 *
 * The claim is one atomic `open(path, "wx")`, so two processes cannot both hold
 * it, and the check and the claim are the same step. A lock whose owner is gone
 * is removed, so a crashed or killed holder cannot wedge the machine; see
 * `lockFile.ts` for how a later process with the same id is told apart. Callers
 * choose the lock path, how long to wait, and how they name the lock in the
 * error they get on a timeout.
 */

/** The lock was still held by another owner when the wait budget ran out. */
export class ExclusiveFileLockTimeoutError extends Error {}

/**
 * A lock file that was just deleted while another process still has it open (a
 * waiter that reads its owner, a virus scanner) keeps its name on Windows until
 * the last one closes it. That takes a moment, and `open` is refused meanwhile.
 */
const BEING_DELETED_MS = 1_000;

/**
 * Says for one caller's wait which `open` errors mean "held, try again".
 * EEXIST does, on Windows too, and there also EBUSY: a scanner has the file to
 * itself. EPERM and EACCES on Windows are either a lock that is being deleted,
 * or a real denial on the folder (ACLs, EDR, a redirected profile). Only time
 * tells, so they count for a moment. Then the caller gets that error, which a
 * person can act on, and not a timeout after the full wait.
 */
function lockContention(): (error: unknown) => boolean {
  let deniedSinceMs: number | null = null;
  return (error) => {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const isWindows = process.platform === "win32";
    if (isWindows && (code === "EPERM" || code === "EACCES")) {
      deniedSinceMs ??= performance.now();
      return performance.now() - deniedSinceMs < BEING_DELETED_MS;
    }
    deniedSinceMs = null;
    return code === "EEXIST" || (isWindows && code === "EBUSY");
  };
}

type ExclusiveFileLockOptions = {
  waitMs: number;
  label: string;
};

/**
 * One attempt to take the lock: null when the caller should wait and try
 * again. Throws the timeout error once the deadline has passed, and any error
 * that is not contention.
 */
function tryClaimExclusiveFileLock(
  lockPath: string,
  deadline: number,
  isContention: (error: unknown) => boolean,
  options: ExclusiveFileLockOptions & LockFileOptions,
): LockFileClaim | null {
  const attempt = tryClaimLockFile(lockPath, isContention, options);
  if (!("heldError" in attempt)) return attempt;
  if (performance.now() < deadline) return null;
  throw new ExclusiveFileLockTimeoutError(
    `Timed out waiting for ${options.label} at ${lockPath}.`,
    { cause: attempt.heldError },
  );
}

/**
 * Runs `task` while holding the lock at `lockPath`. A current holder is waited
 * for for up to `waitMs`; past that this throws ExclusiveFileLockTimeoutError
 * and `task` never runs. `label` names the lock in that error's message.
 */
export async function withExclusiveFileLock<T>(
  lockPath: string,
  task: () => Promise<T>,
  options: ExclusiveFileLockOptions,
): Promise<T> {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = performance.now() + options.waitMs;
  const isContention = lockContention();
  let claim = tryClaimExclusiveFileLock(lockPath, deadline, isContention, options);
  while (claim == null) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    claim = tryClaimExclusiveFileLock(lockPath, deadline, isContention, options);
  }
  try {
    return await task();
  } finally {
    releaseLockFile(claim);
  }
}

const SYNC_RETRY_MS = 15;
const syncSleepCell = new Int32Array(new SharedArrayBuffer(4));

/**
 * `withExclusiveFileLock` for synchronous callers. The wait blocks the
 * thread, so keep `waitMs` short and the task small: a read and a write of
 * one file, never a child process or a network call.
 */
export function withExclusiveFileLockSync<T>(
  lockPath: string,
  task: () => T,
  options: ExclusiveFileLockOptions,
): T {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = performance.now() + options.waitMs;
  const isContention = lockContention();
  let claim = tryClaimExclusiveFileLock(lockPath, deadline, isContention, { ...options, heldBriefly: true });
  while (claim == null) {
    Atomics.wait(syncSleepCell, 0, 0, SYNC_RETRY_MS);
    claim = tryClaimExclusiveFileLock(lockPath, deadline, isContention, { ...options, heldBriefly: true });
  }
  try {
    return task();
  } finally {
    releaseLockFile(claim);
  }
}
