import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathKey } from "../../../../desktop/src/main/services/shared/pathCompare";

const WINDOWS_TRANSIENT_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const SYNC_WINDOWS_RENAME_RETRY_WAITS_MS = [0, 0, 1, 2, 4, 8, 16];
const ASYNC_WINDOWS_RENAME_RETRY_WAITS_MS = [5, 15, 35, 75, 150];

const pendingWritesByPath = new Map<string, Promise<void>>();

function isWindowsTransientRenameError(error: unknown): boolean {
  if (process.platform !== "win32") return false;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && WINDOWS_TRANSIENT_RENAME_CODES.has(code);
}

function renameSyncRetryingOnWindows(tempPath: string, target: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      // libuv implements `fs.rename` on Windows with `MoveFileExW(MOVEFILE_REPLACE_EXISTING)`,
      // which replaces an existing target atomically without creating a missing-file window.
      fs.renameSync(tempPath, target);
      return;
    } catch (error) {
      if (!isWindowsTransientRenameError(error) || attempt >= SYNC_WINDOWS_RENAME_RETRY_WAITS_MS.length) {
        throw error;
      }
      const waitMs = SYNC_WINDOWS_RENAME_RETRY_WAITS_MS[attempt]!;
      if (waitMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
    }
  }
}

async function renameAsyncRetryingOnWindows(
  tempPath: string,
  target: string,
  shouldCommit?: () => boolean,
): Promise<boolean> {
  for (let attempt = 0; ; attempt += 1) {
    if (shouldCommit && !shouldCommit()) return false;
    try {
      await fs.promises.rename(tempPath, target);
      return true;
    } catch (error) {
      if (!isWindowsTransientRenameError(error) || attempt >= ASYNC_WINDOWS_RENAME_RETRY_WAITS_MS.length) {
        throw error;
      }
      const waitMs = ASYNC_WINDOWS_RENAME_RETRY_WAITS_MS[attempt]!;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, waitMs);
        timer.unref?.();
      });
    }
  }
}

/**
 * Atomic JSON write: temp file in the same directory, then rename.
 *
 * A reader that catches a torn file would see a parse failure and -- because an
 * unreadable record is indistinguishable from an absent one -- could not tell
 * "wedged" from "not running", so the write must be all-or-none. Shared by the
 * brain heartbeat and the watchdog's wedge breadcrumb, which have the exact same
 * requirement.
 *
 * `tempSuffix` only has to make concurrent writers pick different temp names.
 * Throws on failure and leaves no temp file behind; callers that would rather
 * swallow a failure wrap the call.
 */
export function writeJsonAtomic(target: string, value: unknown, tempSuffix: string): void {
  const tempPath = `${target}.${tempSuffix}.tmp`;
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(value)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSyncRetryingOnWindows(tempPath, target);
  } catch (error) {
    try { fs.unlinkSync(tempPath); } catch { /* best effort */ }
    throw error;
  }
}

/**
 * Non-blocking counterpart to {@link writeJsonAtomic}, serialized per target
 * path so overlapping async writes (such as periodic brain heartbeats) never
 * race or reorder, and retrying Windows `EPERM`/`EACCES`/`EBUSY` off the event
 * loop.
 *
 * `shouldCommit`: checked before writing and before renaming so a shutdown
 * cleanup cannot be undone by an in-flight write.
 */
export function writeJsonAtomicAsync(
  target: string,
  value: unknown,
  tempSuffix: string,
  options?: { shouldCommit?: () => boolean },
): Promise<void> {
  const queueKey = pathKey(path.resolve(target));
  const previous = pendingWritesByPath.get(queueKey) ?? Promise.resolve();
  const payload = `${JSON.stringify(value)}\n`;

  const run = async (): Promise<void> => {
    if (options?.shouldCommit && !options.shouldCommit()) return;
    const tempPath = `${target}.${tempSuffix}.${randomUUID().slice(0, 8)}.tmp`;
    await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    try {
      await fs.promises.writeFile(tempPath, payload, {
        encoding: "utf8",
        mode: 0o600,
      });
      const committed = await renameAsyncRetryingOnWindows(tempPath, target, options?.shouldCommit);
      if (!committed) {
        await fs.promises.unlink(tempPath).catch(() => {});
      }
    } catch (error) {
      await fs.promises.unlink(tempPath).catch(() => {});
      throw error;
    }
  };

  const task = previous.catch(() => {}).then(run);
  const tail = task.catch(() => {});
  pendingWritesByPath.set(queueKey, tail);
  void tail.finally(() => {
    if (pendingWritesByPath.get(queueKey) === tail) {
      pendingWritesByPath.delete(queueKey);
    }
  });
  return task;
}
