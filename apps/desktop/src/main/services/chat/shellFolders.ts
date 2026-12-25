/**
 * Where the folders and paths of a shell command are on disk. The text of a
 * command does not show a link, or a `cd` that failed.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** The names a shell can mean: `/c/x` in Git Bash on Windows is `c:/x`, and `a\b` in PowerShell is `a/b` elsewhere too. */
function spellings(place: string): string[] {
  if (path.sep === "\\") return [place.replace(/^\/([a-z])(?=\/|$)/i, "$1:/")];
  return place.includes("\\") ? [place, place.replace(/\\/g, "/")] : [place];
}

/**
 * Where a place can be on disk. After a link, a `..` goes up from where the
 * link leads for a POSIX program (Git Bash's on Windows too), and only shortens
 * the text for PowerShell, `cd` and Windows itself. Empty when nothing is there.
 */
export function realPlaces(folder: string, place: string): string[] {
  const found = new Set<string>();
  const add = (find: () => string): void => {
    try {
      found.add(find());
    } catch {
      // Nothing is there.
    }
  };
  for (const name of spellings(place)) {
    add(() => fs.realpathSync.native(path.resolve(folder, name)));
    if (!name.includes("..")) continue;
    const { root } = path.parse(name);
    const parts = name.slice(root.length).split(path.sep === "\\" ? /[\\/]+/ : /\/+/);
    add(() => parts.reduce((real, part) => fs.realpathSync.native(path.join(real, part)), fs.realpathSync.native(path.resolve(folder, root))));
  }
  return [...found];
}

/**
 * The folders a place can be, seen from each of `folders`: as its text says,
 * where a link before a `..` leads, and below the home folder for a `~`, which
 * may be quoted. Null when a shell gives the place another meaning (`~+`,
 * `~name`, `C:name`, a mount of Git Bash) or there are too many to follow.
 */
export function foldersFrom(folders: string[], place: string): string[] | null {
  if (/^(~|[A-Za-z]:)[^\\/]/.test(place) || folders.length > 16) return null;
  const names = spellings(place);
  if (path.sep === "\\" && names[0]!.startsWith("/")) return null;
  const named = names.flatMap((name) => folders.map((folder) => path.resolve(folder, name)));
  if (place.includes("..")) named.push(...folders.flatMap((folder) => realPlaces(folder, place)));
  if (place.startsWith("~")) named.push(...names.map((name) => path.join(os.homedir(), name.slice(1))));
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
