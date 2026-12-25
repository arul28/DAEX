/**
 * Where the folders and paths of a shell command are on disk. The text of a
 * command does not show a link, or a `cd` that failed.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Far more than a person's or an agent's read needs, and little enough that a look at each one takes no time. */
const MAX_LOOKS = 2_000;

/** One command names more places than DAEX looks at, so it is not judged. */
export class TooManyPlacesError extends Error {}

/**
 * The names a shell can mean. In Git Bash on Windows `/c/x` is `c:/x`, and
 * Windows drops the dots and spaces that end a name (`secrets.` is `secrets`).
 * Elsewhere PowerShell takes `a\b` for `a/b`. A `~/x` is below the home folder,
 * or has that name when it is quoted.
 */
function spellings(place: string): string[] {
  const names = [place];
  if (/^~([\\/]|$)/.test(place)) names.push(path.join(os.homedir(), place.slice(1)));
  if (path.sep === "/") return place.includes("\\") ? names.flatMap((name) => [name, name.replace(/\\/g, "/")]) : names;
  return names.flatMap((name) => {
    const native = name.replace(/^\/([a-z])(?=\/|$)/i, "$1:/");
    const parts = native.split(/([\\/]+)/).map((part) => (/^\.{1,2}$/.test(part) ? part : part.replace(/(?<![. ])[. ]+$/, "")));
    return [...new Set([native, parts.join("")])];
  });
}

/** The repository that git finds from a folder: the top of a checkout, or an ordinary folder that it takes for one. */
type Repository = { top?: string; embedded?: boolean };

/** Looks at the disk for one command: each place once, and no more places than `MAX_LOOKS`. */
export class ShellFolders {
  private looks = 0;
  private readonly found = new Map<string, string[]>();
  private readonly names = new Map<string, string[]>();
  private readonly repositories = new Map<string, Repository>();

  private look<T>(find: () => T): T {
    this.looks += 1;
    if (this.looks > MAX_LOOKS) throw new TooManyPlacesError();
    return find();
  }

  /**
   * Where a place can be on disk. After a link, a `..` goes up from where the
   * link leads for a POSIX program (Git Bash's on Windows too), and only shortens
   * the text for PowerShell, `cd` and Windows itself. Empty when nothing is there.
   */
  realPlaces(folder: string, place: string): string[] {
    const key = `${folder}\0${place}`;
    const known = this.found.get(key);
    if (known) return known;
    const real = (name: string): string => this.look(() => fs.realpathSync.native(name));
    const found = new Set<string>();
    const add = (find: () => string): void => {
      try {
        found.add(find());
      } catch (error) {
        if (error instanceof TooManyPlacesError) throw error;
        // Nothing is there.
      }
    };
    for (const name of spellings(place)) {
      add(() => real(path.resolve(folder, name)));
      if (!name.includes("..")) continue;
      const { root } = path.parse(name);
      const parts = name.slice(root.length).split(path.sep === "\\" ? /[\\/]+/ : /\/+/);
      add(() => parts.reduce((from, part) => real(path.join(from, part)), real(path.resolve(folder, root))));
    }
    const places = [...found];
    this.found.set(key, places);
    return places;
  }

  /**
   * The folders a place can be, seen from each of `folders`: as its text says,
   * and where a link before a `..` leads. Null when a shell gives the place
   * another meaning (`~+`, `~name`, `C:name`, a mount of Git Bash) or there are
   * too many to follow.
   */
  from(folders: string[], place: string): string[] | null {
    if (/^(~[^\\/]|[A-Za-z]:([^\\/]|$))/.test(place) || folders.length > 16) return null;
    const names = spellings(place);
    if (path.sep === "\\" && names[0]!.startsWith("/")) return null;
    const named = names.flatMap((name) => folders.map((folder) => path.resolve(folder, name)));
    if (place.includes("..")) named.push(...folders.flatMap((folder) => this.realPlaces(folder, place)));
    return [...new Set(named)];
  }

  /** Every folder the next command can be in: a `cd` that fails leaves it in the one before, and a bare one goes home. */
  afterCd(folders: string[], place = "~"): string[] | null {
    const next = this.from(folders, place);
    return next && [...new Set([...folders, ...next])];
  }

  /** Whether a name on disk starts with this text, in any letter case. True when the folder cannot be read. */
  hasName(folder: string, start: string): boolean {
    const cut = start.lastIndexOf("/") + 1;
    return this.realPlaces(folder, start.slice(0, cut)).some((place) => {
      let names = this.names.get(place);
      if (!names) {
        try {
          names = this.look(() => fs.readdirSync(place)).map((name) => name.toLowerCase());
        } catch (error) {
          if (error instanceof TooManyPlacesError) throw error;
          return (error as NodeJS.ErrnoException).code !== "ENOTDIR";
        }
        this.names.set(place, names);
      }
      return names.some((name) => name.startsWith(start.slice(cut).toLowerCase()));
    });
  }

  /**
   * The repository of git, started in this folder. Git looks in the folder and
   * each one above it, for a `.git` first. An ordinary folder of the project can
   * hold `HEAD`, `objects/` and `refs/` with a `config` that names a program, and
   * even `git status` runs that program.
   */
  repository(folder: string): Repository {
    const known = this.repositories.get(folder);
    if (known) return known;
    const found = this.findRepository(folder);
    this.repositories.set(folder, found);
    return found;
  }

  private findRepository(folder: string): Repository {
    try {
      let place = this.look(() => fs.realpathSync(folder));
      for (;;) {
        const has = (...names: string[]): fs.Stats | undefined => this.look(() => fs.lstatSync(path.join(place, ...names), { throwIfNoEntry: false }));
        if (has(".git")?.isFile() || has(".git", "HEAD")) return { top: place };
        const head = has("HEAD");
        if (head && !head.isDirectory() && (has("objects") || has("commondir"))) return { embedded: true };
        const above = path.dirname(place);
        if (above === place) return {};
        place = above;
      }
    } catch (error) {
      if (error instanceof TooManyPlacesError) throw error;
      // Nothing runs in a folder that is not there.
      return { embedded: !["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "") };
    }
  }
}
