/**
 * Where the folders and paths of a shell command are on disk. The text of a
 * command does not show a link, or a `cd` that failed.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ADE_ALPHA_HOME_NAME, ADE_DIR_NAME, LEGACY_ADE_ALPHA_HOME_NAME, LEGACY_ADE_DIR_NAME } from "../../../shared/adeDirNames";
import { readGitPathSettings, type GitPathSettings } from "../git/gitPathSettings";
import { readGitIndexLinks } from "../git/gitIndexLinks";
import { isPathInside } from "../shared/pathCompare";
import { ignorePatternMayMatch, readShownPatterns, ugrepPatternMayMatch } from "./ignorePatterns";

/** Far more than a person's or an agent's read needs, and little enough that a look at each one takes no time. */
const MAX_LOOKS = 2_000;

/** The names of DAEX's data folder. */
export const DATA_FOLDER_NAMES = [ADE_DIR_NAME, LEGACY_ADE_DIR_NAME, ADE_ALPHA_HOME_NAME, LEGACY_ADE_ALPHA_HOME_NAME] as const;

/** The files that `rg` reads for its rules without a word about them in the command. */
const IGNORE_FILES = [".ignore", ".rgignore", ".gitignore"];

/** The endings that Windows adds to a program's name when it looks for the file. */
const programEndings = (): string[] => (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC").toLowerCase().split(";");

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
  private readonly programs = new Map<string, boolean>();
  private readonly repositories = new Map<string, Repository>();
  private readonly ignoreLinks = new Map<string, string[]>();
  private readonly trackedLinks = new Map<string, string[] | null>();
  private readonly gitSettings = new Map<string, GitPathSettings>();
  private readonly shownPatterns = new Map<string, string[] | null>();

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
  hasName(folder: string, start: string, mayEnd: (rest: string) => boolean = () => true): boolean {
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
      const text = start.slice(cut).toLowerCase();
      return names.some((name) => name.startsWith(text) && mayEnd(name.slice(text.length)));
    });
  }

  /**
   * Whether `cmd.exe` takes a program from this folder for this name: it looks
   * here before `PATH`. It can take a quoted line for one name (`git status.cmd`),
   * and `$DAEX_CLI_BIN_DIR/daex` for a folder with that name. Git Bash writes a
   * space or a tab in a name as a letter from U+F000 on.
   */
  hasProgram(folder: string, name: string): boolean {
    const key = `${folder}\0${name}`;
    let found = this.programs.get(key);
    if (found === undefined) {
      const endings = programEndings();
      const [top = ""] = name.split(/[\\/]/);
      found = this.hasName(folder, top, (rest) => top !== name || (rest ? /^[\s\uf000-\uf0ff]/.test(rest) || endings.includes(rest) : name.includes(".")));
      this.programs.set(key, found);
    }
    return found;
  }

  /**
   * The ignore files that `rg` opens for a search from this folder, when they
   * are links: in the folder and each one above it, and the ones that git tracks
   * in the checkout. `rg` prints each line of them that is no pattern. Null when
   * the index of git cannot be read.
   */
  linkedIgnoreFiles(folder: string): string[] | null {
    const above = this.ignoreLinksFrom(folder);
    const { top } = this.repository(folder);
    const tracked = top ? this.linksTrackedIn(top) : [];
    return tracked && [...above, ...tracked.filter((link) => IGNORE_FILES.includes(path.basename(link).toLowerCase()))];
  }

  /**
   * The files that `git blame` can open for the setting `blame.ignoreRevsFile`:
   * the ones that it names in the config files, and, because an agent's shell can
   * have other settings, the usual name and every link that git tracks. Git
   * prints the first line of the file that names no revision. Null when the index
   * cannot be read.
   */
  revisionFilesOf(top: string): string[] | null {
    const tracked = this.linksTrackedIn(top);
    return tracked && [path.join(top, ".git-blame-ignore-revs"), ...this.settingsOf(top).ignoredRevisions, ...tracked];
  }

  /**
   * Whether git runs a file of the checkout when a read such as `git status`
   * writes the index: `core.hooksPath` can name a folder of the project, or of
   * the checkout that a lane comes from. Git runs only the exact name, so the
   * `post-index-change.sample` of a new repository does not count. Git for
   * Windows also takes `.exe`, whatever `PATHEXT` says. The disk is asked too:
   * macOS can take another spelling for the same name.
   */
  hasIndexHook(top: string): boolean {
    const isHook = (rest: string): boolean => rest === "" || (process.platform === "win32" && [".exe", ...programEndings()].includes(rest));
    return this.settingsOf(top).hooks.some((folder) => this.hasName(folder, "post-index-change", isHook) || this.realPlaces(folder, "post-index-change").length > 0);
  }

  private settingsOf(top: string): GitPathSettings {
    let settings = this.gitSettings.get(top);
    if (!settings) this.gitSettings.set(top, settings = this.look(() => readGitPathSettings(top)));
    return settings;
  }

  /**
   * Whether an ignore file makes `rg` or `ugrep` enter a data folder in a search
   * from this folder. `known` are the chat's folders and the other searched ones,
   * for a search that starts above them. A data folder in another folder below the
   * searched one is not seen. `ugrep` reads only `.gitignore`, and none above the
   * searched folder.
   */
  ignoreFilesShowData(searched: string, known: string[], byUgrep: boolean): boolean {
    const holders = new Set([searched]);
    for (const folder of known) {
      for (let place = folder; place !== searched && isPathInside(place, searched); place = path.dirname(place)) holders.add(place);
    }
    const shows = (file: string, place: string): boolean => {
      let patterns = this.shownPatterns.get(file);
      if (patterns === undefined) this.shownPatterns.set(file, patterns = this.look(() => readShownPatterns(file)));
      return patterns?.some((pattern) => (byUgrep ? ugrepPatternMayMatch(pattern, path.posix.basename(place)) : ignorePatternMayMatch(pattern, place))) ?? true;
    };
    return [...holders].some((holder) => DATA_FOLDER_NAMES.some((name) => {
      if (this.realPlaces(holder, name).length === 0) return false;
      const { top } = this.repository(holder);
      const excludes = top && !byUgrep ? this.settingsOf(top).excludes : [];
      for (let folder = holder; ; folder = path.dirname(folder)) {
        const place = path.relative(folder, path.join(holder, name)).replace(/\\/g, "/");
        if ([...(byUgrep ? [".gitignore"] : IGNORE_FILES).map((file) => path.join(folder, file)), ...excludes].some((file) => shows(file, place))) return true;
        if (folder === path.dirname(folder) || (byUgrep && folder === searched)) return false;
      }
    }));
  }

  /** Every link that git tracks in a checkout and in its submodules, or null when an index cannot be read. */
  private linksTrackedIn(top: string): string[] | null {
    const known = this.trackedLinks.get(top);
    if (known !== undefined) return known;
    this.trackedLinks.set(top, []);
    const index = this.look(() => readGitIndexLinks(top));
    let links = index && index.links.map((link) => path.join(top, link));
    for (const submodule of index?.submodules ?? []) {
      // Git finds the outer checkout from the empty folder of a submodule that nobody fetched.
      const inner = this.repository(path.join(top, submodule)).top;
      const more = inner ? this.linksTrackedIn(inner) : [];
      links = links && more && [...links, ...more];
    }
    this.trackedLinks.set(top, links);
    return links;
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
