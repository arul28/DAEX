import fs from "node:fs";

/**
 * Copies a folder's index, for reading its files without touching what is
 * staged. The copy keeps the index's time, to the second: git compares a
 * file's content only when the file is as new as the index, so a newer copy
 * hides an edit made in the same second as the `git add`, with the same length.
 */
export function copyGitIndex(from: string, to: string): void {
  const { atime, mtimeMs } = fs.statSync(from);
  fs.copyFileSync(from, to);
  fs.utimesSync(to, atime, Math.floor(mtimeMs / 1000));
}
