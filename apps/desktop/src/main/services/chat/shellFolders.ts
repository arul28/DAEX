/**
 * Where the folders and paths of a shell command are on disk. The text of a
 * command does not show a link, or a `cd` that failed.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Far more than a person's or an agent's read needs, and little enough that a look at each one takes no time. */
const MAX_LOOKS = 2_000;

/** The files that `rg` reads for its rules without a word about them in the command. */
const IGNORE_FILES = [".ignore", ".rgignore", ".gitignore"];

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

/**
 * What git says about a checkout. Windows looks for a program in the folder of
 * the call before `PATH`, so git starts in DAEX's own folder: a `git.exe` in
 * the project must not run.
 */
function askGit(top: string, args: string[]): { status: number | null; items: string[] } {
  const { status, stdout } = spawnSync("git", ["-C", top, "-c", "core.fsmonitor=false", ...args], {
    cwd: path.dirname(process.execPath), encoding: "utf8", timeout: 3_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
  });
  return { status, items: (stdout ?? "").split("\0").filter(Boolean) };
}

/** The linked ignore files that git tracks below the top of a checkout, or null when git fails. */
function findTrackedIgnoreLinks(top: string): string[] | null {
  // Git before 2.36 cannot list the files of submodules here.
  for (const options of [["--recurse-submodules"], []]) {
    const { status, items } = askGit(top, ["ls-files", "-s", "-z", ...options, "--", ...IGNORE_FILES.map((name) => `:(glob,icase)**/${name}`)]);
    // `120000 <hash> <stage>\t<path>` is a link.
    if (status === 0) return items.filter((entry) => entry.startsWith("120000 ")).map((entry) => path.join(top, entry.slice(entry.indexOf("\t") + 1)));
  }
  return null;
}

/** The files that `git blame` opens for its setting, and the name that most projects give such a file, or null when git fails. */
function findSkippedRevisionFiles(top: string): string[] | null {
  const { status, items } = askGit(top, ["config", "-z", "--type=path", "--get-all", "blame.ignoreRevsFile"]);
  // 1 says that nobody made the setting.
  return status === 0 || status === 1 ? [".git-blame-ignore-revs", ...items].map((file) => path.resolve(top, file)) : null;
}

/** Looks at the disk for one command: each place once, and no more places than `MAX_LOOKS`. */
export class ShellFolders {
  private looks = 0;
  private readonly found = new Map<string, string[]>();
  private readonly names = new Map<string, string[]>();
  private readonly repositories = new Map<string, Repository>();
  private readonly ignoreLinks = new Map<string, string[]>();
  private readonly gitAnswers = new Map<string, string[] | null>();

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

  /**
   * Whether `cd` finds this folder here, as its text says and also when it
   * follows each link. The `/.` needs a folder that the shell may enter.
   */
  isFolder(folder: string, place: string): boolean {
    const name = spellings(place.replace(/^~(?=[\\/]|$)/, () => os.homedir()))[0]!;
    return [path.resolve(folder, name), path.isAbsolute(name) ? name : `${folder}/${name}`].every((found) => this.look(() => {
      try {
        return fs.statSync(`${found}/.`).isDirectory();
      } catch {
        return false;
      }
    }));
  }

  /** Every folder the next command can be in: a `cd` that fails leaves it in the one before, and a bare one goes home. */
  afterCd(folders: string[], place = "~"): string[] | null {
    const next = this.from(folders, place);
    return next && [...new Set([...folders, ...next])];
  }

  /**
   * Whether a name on disk starts with this text, in any letter case. zsh on
   * macOS joins a letter and its accent first. True when the folder cannot be read.
   */
  hasName(folder: string, start: string): boolean {
    const cut = start.lastIndexOf("/") + 1;
    return this.realPlaces(folder, start.slice(0, cut)).some((place) => {
      let names = this.names.get(place);
      if (!names) {
        try {
          names = this.look(() => fs.readdirSync(place)).flatMap((name) => [name, name.normalize("NFC")]).map((name) => name.toLowerCase());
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
   * The ignore files that `rg` opens for a search from this folder, when they
   * are links: in the folder and each one above it, and the ones that git tracks
   * in the checkout. `rg` prints each line of them that is no pattern. Null when
   * git gives no answer.
   */
  linkedIgnoreFiles(folder: string): string[] | null {
    const above = this.ignoreLinksFrom(folder);
    const { top } = this.repository(folder);
    if (!top) return above;
    const tracked = this.askOnce("ignore files", top, findTrackedIgnoreLinks);
    return tracked && [...above, ...tracked];
  }

  /**
   * The files of revisions that `git blame` leaves out in this checkout. It
   * prints the first line of them that names no revision. Null when git gives no
   * answer.
   */
  skippedRevisionFiles(top: string): string[] | null {
    return this.askOnce("skipped revisions", top, findSkippedRevisionFiles);
  }

  /** Git's answer about a checkout: one start of git for each question. */
  private askOnce(question: string, top: string, find: (top: string) => string[] | null): string[] | null {
    const key = `${question}\0${top}`;
    const known = this.gitAnswers.get(key);
    if (known !== undefined) return known;
    const answer = this.look(() => find(top));
    this.gitAnswers.set(key, answer);
    return answer;
  }

  private ignoreLinksFrom(folder: string): string[] {
    const known = this.ignoreLinks.get(folder);
    if (known) return known;
    const above = path.dirname(folder);
    const links = IGNORE_FILES.map((name) => path.join(folder, name)).filter((file) => this.look(() => {
      try {
        return fs.lstatSync(file).isSymbolicLink();
      } catch {
        return false;
      }
    }));
    if (above !== folder) links.push(...this.ignoreLinksFrom(above));
    this.ignoreLinks.set(folder, links);
    return links;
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
