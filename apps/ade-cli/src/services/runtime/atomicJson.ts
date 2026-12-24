import fs from "node:fs";
import path from "node:path";
import { pathKey } from "../../../../desktop/src/main/services/shared/pathCompare";
import { writeFileAtomic, writeFileAtomicAsync } from "../../../../desktop/src/main/services/state/durableFile";

const pendingWritesByPath = new Map<string, Promise<void>>();

/**
 * Atomic JSON write: temp file in the same directory, then rename.
 *
 * A reader that catches a torn file would see a parse failure and -- because an
 * unreadable record is indistinguishable from an absent one -- could not tell
 * "wedged" from "not running", so the write must be all-or-none (`renameOnly`).
 * Delegates temp-file creation, `0o600` permissions, Windows transient rename
 * retries, and cleanup to the canonical `durableFile.ts` writer.
 */
export function writeJsonAtomic(target: string, value: unknown, _tempSuffix?: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  writeFileAtomic(target, `${JSON.stringify(value)}\n`, { mode: 0o600, renameOnly: true });
}

/**
 * Non-blocking counterpart to {@link writeJsonAtomic}, serialized per target
 * path so overlapping async writes (such as periodic brain heartbeats) never
 * race or reorder, and retrying Windows `EPERM`/`EACCES`/`EBUSY` off the event
 * loop via `writeFileAtomicAsync`.
 *
 * `shouldCommit`: checked before writing and before renaming so a shutdown
 * cleanup cannot be undone by an in-flight write.
 */
export function writeJsonAtomicAsync(
  target: string,
  value: unknown,
  _tempSuffix?: string,
  options?: { shouldCommit?: () => boolean },
): Promise<void> {
  const queueKey = pathKey(path.resolve(target));
  const previous = pendingWritesByPath.get(queueKey) ?? Promise.resolve();
  const payload = `${JSON.stringify(value)}\n`;

  const run = async (): Promise<void> => {
    if (options?.shouldCommit && !options.shouldCommit()) return;
    await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await writeFileAtomicAsync(target, payload, {
      mode: 0o600,
      renameOnly: true,
      shouldCommit: options?.shouldCommit,
    });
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
