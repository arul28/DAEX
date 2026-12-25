/**
 * Where the folders and paths of a shell command are on disk. The text of a
 * command does not show a link, or a `cd` that failed.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Where a place is on disk, links and `..` followed as the system does, or null when nothing is there. */
export function realPlace(folder: string, place: string): string | null {
  try {
    return fs.realpathSync.native(path.isAbsolute(place) ? place : `${folder}${path.sep}${place}`);
  } catch {
    return null;
  }
}

/**
 * The folders a place can be, seen from each of `folders`: as its text says,
 * where a link before a `..` leads, and below the home folder for a `~`, which
 * may be quoted. Null when a shell gives the place another meaning (`~+`,
 * `~name`, `C:name`, a mount of Git Bash) or there are too many to follow.
 */
export function foldersFrom(folders: string[], place: string): string[] | null {
  if (/^(~|[A-Za-z]:)[^\\/]/.test(place) || folders.length > 16) return null;
  let name = place;
  if (path.sep === "\\" && place.startsWith("/")) {
    const drive = /^\/([a-z])(\/.*)?$/i.exec(place);
    if (!drive) return null;
    name = `${drive[1]}:${drive[2] ?? "/"}`;
  }
  const named = folders.map((folder) => path.resolve(folder, name));
  if (name.includes("..")) named.push(...folders.map((folder) => realPlace(folder, name)).filter((real) => real !== null));
  if (name.startsWith("~")) named.push(path.join(os.homedir(), name.slice(1)));
  return [...new Set(named)];
}

/** Every folder the next command can be in: a `cd` that fails leaves it in the one before, and a bare one goes home. */
export function foldersAfterCd(folders: string[], place = "~"): string[] | null {
  const next = foldersFrom(folders, place);
  return next && [...folders, ...next];
}

/**
 * Whether git, started in this folder, takes an ordinary folder of the project
 * for its repository. A project can hold `HEAD`, `objects/` and `refs/` with a
 * `config` that names a program, and even `git status` runs that program. Git
 * looks in the folder and each one above it, for a `.git` first.
 */
export function insideEmbeddedRepository(folder: string): boolean {
  try {
    let place = fs.realpathSync(folder);
    for (;;) {
      const has = (...names: string[]): fs.Stats | undefined => fs.lstatSync(path.join(place, ...names), { throwIfNoEntry: false });
      if (has(".git")?.isFile() || has(".git", "HEAD")) return false;
      const head = has("HEAD");
      if (head && !head.isDirectory() && (has("objects") || has("commondir"))) return true;
      const above = path.dirname(place);
      if (above === place) return false;
      place = above;
    }
  } catch (error) {
    // Nothing runs in a folder that is not there.
    return !["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
  }
}
