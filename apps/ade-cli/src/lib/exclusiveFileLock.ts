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

// A contended `open(..., "wx")` reports EEXIST -- on Windows too.
//
// This branch used to also treat EPERM/EACCES as contention, on the theory that
// Windows leaves a delete-pending name behind after the holder's unlink. That
// is FALSE for these locks: libuv opens with FILE_SHARE_DELETE, so unlink-while-
// open succeeds immediately and the next `open(..., "wx")` succeeds too. A
// 10-process contention run on Windows 11 26200 produced ONLY EEXIST, zero
// mutual-exclusion violations, and no leaked lock file.
//
// Keeping EPERM/EACCES in here had a real cost: a GENUINE permission denial on
// the lock directory (ACLs, EDR, a redirected profile) was retried as if it were
// contention, so every caller burned the full wait and then reported a timeout
// instead of the permission error the user could act on. EBUSY stays: it is what
// a sharing-mode conflict from an antivirus scanner holding the file surfaces as,
// and that one genuinely does resolve on its own.
export function isExclusiveFileLockContention(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "EEXIST") return true;
  if (process.platform !== "win32") return false;
  return code === "EBUSY";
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
  options: ExclusiveFileLockOptions & LockFileOptions,
): LockFileClaim | null {
  const attempt = tryClaimLockFile(lockPath, isExclusiveFileLockContention, options);
  if (!("heldError" in attempt)) return attempt;
  if (Date.now() < deadline) return null;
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
  const deadline = Date.now() + options.waitMs;
  let claim = tryClaimExclusiveFileLock(lockPath, deadline, options);
  while (claim == null) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    claim = tryClaimExclusiveFileLock(lockPath, deadline, options);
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
  const deadline = Date.now() + options.waitMs;
  let claim = tryClaimExclusiveFileLock(lockPath, deadline, { ...options, heldBriefly: true });
  while (claim == null) {
    Atomics.wait(syncSleepCell, 0, 0, SYNC_RETRY_MS);
    claim = tryClaimExclusiveFileLock(lockPath, deadline, { ...options, heldBriefly: true });
  }
  try {
    return task();
  } finally {
    releaseLockFile(claim);
  }
}
