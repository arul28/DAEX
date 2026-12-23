import fs from "node:fs";
import path from "node:path";
import { ADE_DIR_NAMES, currentProjectAdeDir, isAdeDirName, isRealDirectory, resolveProjectAdeDir } from "../../../shared/adeDirNames";
import { BRAND } from "../../../shared/brand";
import { codedError, PROJECT_PRIVATE_FILES_CODE } from "../../../shared/codedError";
import { AdeExpectedError, markExpected } from "../../../shared/expectedError";
import { resolveGitMetadataDirectory } from "../projects/worktreeParent";
import { watchFileSet, type FileSetWatcher } from "../shared/fileSetWatcher";
import { isRecord } from "../shared/utils";
import { writeFileAtomic } from "../state/durableFile";
import { answerLater, answerNow, type Answer, type Asking } from "./gitAsk";

/**
 * Keeps what a repository brings apart from what DAEX keeps for one person.
 *
 * A project's data folder lies inside the checkout, so a repository can carry
 * files for it. A few it shares on purpose (`skills/`, `templates/`, ...).
 * Everything else in there is private to a computer, and DAEX acts on it:
 * settings, sign-ins, chats, the database. So one rule covers all of it, with
 * no list of private files to keep up to date: a project whose repository
 * names a private file does not open, and one that is open is closed.
 *
 * What a person already had is not refused:
 * - A project used on this computer before this check existed keeps the names
 *   its repository has at the first check. The list of projects says so, as
 *   the repository can put files in the folder and take them away again.
 * - Later, a name is the person's when its file was on disk before git put
 *   anything new there: they added their own file to the repository.
 *
 * What the check knows about a project is kept in the data folder itself
 * (`secrets/data-folder-check.json`), so it follows the folder wherever it is
 * moved, copied or restored to.
 *
 * `local.yaml` does not stop a project: see `localSettingsFile.ts`.
 */

/** What the last check that found nothing wrong knew. */
type Known = {
  /** Any file on disk since before this moment was looked at. In the clock of the disk, not of the computer. */
  checkedAt: number;
  /** Git's index at that check, and what a pull or a merge writes before it touches a file. */
  index: string;
  pulls: string;
  /** The project's database at that check, by `identityOf`. */
  database: string;
  /** Private names the repository has that are the person's own. `@` at the end: a link. */
  accepted: string[];
  /** Files DAEX leaves to the repository (`RESPECTED`). */
  repository: string[];
};

/** The checkout a project is in. `root`: the project's own folder, not the top of the checkout. `prefix`: from the top to it, `a/b/`, and `depth` its number of folders. */
type Checkout = { root: string; gitDir: string; depth: number; prefix: string };
/** What git's index names. */
type Tracked = { gitName: string; submodule: boolean };
/** `name`: from the data folder, empty for the folder itself. `at`: from the project's folder. `gitName`: from the checkout's. */
type Named = Tracked & { name: string; at: string };
type Shape = "file" | "link" | null;

type Outcome =
  | { kind: "ok"; known: Known; keepSettings: boolean }
  | { kind: "refused"; error: Error }
  /** Git is at work in the project, so what it names now is about to change. */
  | { kind: "busy" }
  /** Git gave no answer; its own words when it gave an error. */
  | { kind: "unanswered"; reason: string | null };

export const CHECK_FILE = "secrets/data-folder-check.json";
const DATABASE = "ade.db";
export const LOCAL_SETTINGS_FILE = "local.yaml";
export const SETTINGS_COPY = "secrets/local.yaml";
const MOVED_MARKER = "moved-to.json";

/** For the repository's own files, links too. */
const SHARED_FOLDERS = new Set(["skills", "templates", "workflows"]);
/** Shared as well, but DAEX writes these, so a link would send its writes elsewhere. */
const SHARED_FILES = new Set([".gitignore", "ade.yaml"]);
const SHARED_ICONS = "project-icons";
/** Not private, and not used when the repository has them: what the person has elsewhere counts. */
const RESPECTED = new Set([LOCAL_SETTINGS_FILE, "cto/identity.yaml"]);
/**
 * DAEX acts on nothing it finds by these names (at most it keeps files with
 * random names there), and must not start to: early versions left them to be
 * committed, or a team has its own there (scripts, docs, notes).
 */
const UNUSED_FOLDERS = new Set(["agents", "attachments", "context", "docs", "history", "memory", "paths", "profiles", "reflections", "scripts"]);
const UNUSED_FILES = /^(?:[^/]+\.(?:md|txt)|(?:db|kv|state)\.sqlite|embeddings\.db|ade\.db\.pre-crsqlite-w1\.bak|cto\/openclaw-[^/]*\.json)$/;
const LITTER = new Set([".gitkeep", ".keep", ".gitattributes", ".ds_store", "thumbs.db", "desktop.ini"]);

/** A git that was killed leaves its lock behind for good. */
const LOCK_MAX_AGE_MS = 10 * 60_000;
const LOCK_WAIT_MS = 5_000;
const WATCH_MS = 5_000;
const SAVE_EVERY_MS = 10 * 60_000;
const ASK_AGAIN_MS = 60_000;
/** File times can be this coarse (FAT keeps every second one). */
const CLOCK_GRAIN_MS = 2_000;

/** Some disks treat all of these as one name; an older Mac disk also skips invisible letters. */
const fold = (value: string): string => value.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "").toLowerCase();

const lstatLater = (target: string): Promise<fs.BigIntStats | null> => fs.promises.lstat(target, { bigint: true }).catch(() => null);

function lstatOrNull(target: string): fs.BigIntStats | null {
  try {
    return fs.lstatSync(target, { bigint: true });
  } catch {
    return null;
  }
}

function realPath(target: string): string | null {
  try {
    return fs.realpathSync.native(target);
  } catch {
    // Not there, or a disk that can't name it (some RAM disks on Windows).
    return null;
  }
}

const changedAt = (stat: fs.BigIntStats): number => Number(stat.mtimeMs > stat.ctimeMs ? stat.mtimeMs : stat.ctimeMs);
const NOT_THERE = "-";
const stampOf = (stat: fs.BigIntStats | null): string =>
  stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") : NOT_THERE;
/** Tells a file from one put in its place. Not by the inode alone: the next new file gets a deleted one's. */
const identityOf = (stat: fs.BigIntStats | null): string => (stat ? `${stat.ino}:${stat.birthtimeNs}` : NOT_THERE);

/** The checkout the project is in, from the file system alone; null without one. */
export function findCheckout(projectRoot: string): Checkout | null {
  const root = realPath(projectRoot) ?? path.resolve(projectRoot);
  const device = lstatOrNull(root)?.dev;
  if (device === undefined) return null;
  for (let current = root; ;) {
    const gitDir = resolveGitMetadataDirectory(current);
    // Like git: a `.git` without a HEAD is not a repository.
    if (gitDir && lstatOrNull(path.join(gitDir, "HEAD"))) {
      const below = path.relative(current, root).split(path.sep).filter(Boolean);
      return { root, gitDir, depth: below.length, prefix: below.map((part) => `${part}/`).join("") };
    }
    const parent = path.dirname(current);
    // Git does not look past a mount point either.
    if (parent === current || lstatOrNull(parent)?.dev !== device) return null;
    current = parent;
  }
}

/** Git writes these before it changes files: a merge and a rebase `ORIG_HEAD`, a pull both. */
const PULLS = ["FETCH_HEAD", "ORIG_HEAD"];
const pullStart = (pulls: string): string | undefined => pulls.split("|")[1];
/** Git makes a lock before it writes the first file and lets go after the last. The second is DAEX's own lean clone. */
const LOCKS = ["index.lock", "index.daex-lean"];

/** What git is at, from the stats of its index, `PULLS` and `LOCKS`. */
function gitStateOf([index, ...others]: ReadonlyArray<fs.BigIntStats | null>): { index: string; pulls: string; locked: boolean; working: boolean } {
  const locks = others.slice(PULLS.length).flatMap((lock) => lock ?? []);
  return {
    index: stampOf(index ?? null),
    pulls: others.slice(0, PULLS.length).map(stampOf).join("|"),
    locked: locks.length > 0,
    working: locks.some((lock) => Math.abs(Date.now() - Number(lock.mtimeMs)) < LOCK_MAX_AGE_MS),
  };
}

const stateFiles = (gitDir: string): string[] => ["index", ...PULLS, ...LOCKS].map((name) => path.join(gitDir, name));

/** Where git is asked to look: both folder names, however the disk may spell them. */
function pathspecsFor({ root, prefix }: Checkout, folder: string): string[] {
  const names = new Set(ADE_DIR_NAMES);
  // A person's own link can lead to a folder elsewhere in the same checkout.
  const real = path.relative(root, realPath(folder) ?? folder).split(path.sep).join("/");
  if (real && !real.startsWith("..") && !path.isAbsolute(real)) names.add(real);
  const specs = [...names].map((name) => `:(top,icase,literal)${prefix}${name}`);
  const escaped = prefix.replace(/[*?[\]\\]/g, "\\$&");
  // Windows also reaches a folder by its short name (`DAEX~1`), and an older
  // Mac disk drops invisible letters from a name.
  if (process.platform === "win32") specs.push(`:(top,icase)${escaped}*~*`);
  if (process.platform === "darwin") specs.push(`:(top,icase,glob)${escaped}*.*a*e*`, `:(top,icase,glob)${escaped}*.*a*e*/**`);
  return specs;
}

/** Turns git's name for a file into its place in the data folder; null for a file elsewhere. */
function placeIn(checkout: Checkout, folder: string): (tracked: Tracked) => Named | null {
  const real = realPath(folder);
  const depths = new Set([1, real ? path.relative(checkout.root, real).split(path.sep).length : 1]);
  const isFolder = new Map<string, boolean>();
  const leadsHere = (at: string): boolean => {
    let answer = isFolder.get(at);
    if (answer === undefined) {
      // Before there is a folder it can get either name.
      answer = at === path.basename(folder) || (real === null ? isAdeDirName(at) : realPath(path.join(checkout.root, at)) === real);
      isFolder.set(at, answer);
    }
    return answer;
  };
  return (tracked) => {
    const parts = tracked.gitName.split("/").slice(checkout.depth);
    const at = parts.join("/");
    for (const depth of depths) {
      if (parts.length >= depth && leadsHere(parts.slice(0, depth).join("/"))) return { ...tracked, name: parts.slice(depth).join("/"), at };
    }
    // Read from either folder name.
    if (parts.length === 2 && isAdeDirName(parts[0]!) && fold(parts[1]!) === MOVED_MARKER) return { ...tracked, name: MOVED_MARKER, at };
    return null;
  };
}

/** What is on disk in this place. A submodule sends DAEX elsewhere like a link does, and git fills it in later without a word in the index. */
function shapeOf(root: string, { at, submodule }: Named): Shape {
  if (submodule) return "link";
  const target = path.join(root, at);
  const stat = lstatOrNull(target);
  if (!stat) return null;
  if (stat.isSymbolicLink()) return "link";
  if (stat.isDirectory()) return lstatOrNull(path.join(target, ".git")) ? "link" : null;
  return "file";
}

/** `.ade` is a link to `.daex` in most projects, and some commit it. A new clone has only the link. */
function leadsToItsSibling(link: string): boolean {
  try {
    const target = path.resolve(path.dirname(link), fs.readlinkSync(link));
    return path.dirname(target) === path.dirname(link)
      && ADE_DIR_NAMES.includes(path.basename(target))
      && target !== link
      && (isRealDirectory(target) || !lstatOrNull(target));
  } catch {
    return false;
  }
}

function isPrivate({ name, at }: Named, shape: Shape, root: string): boolean {
  if (name === "") return shape !== null && !leadsToItsSibling(path.join(root, at));
  const folded = fold(name);
  const [first, ...inner] = folded.split("/");
  if (SHARED_FOLDERS.has(first!)) return false;
  if (shape === "link") return true;
  return !(
    first === SHARED_ICONS
    || SHARED_FILES.has(folded)
    || (inner.length > 0 && UNUSED_FOLDERS.has(first!))
    || UNUSED_FILES.test(folded)
    || isLitter(folded.split("/"))
  );
}

/** In a folder by the name of a file (`ade.db/.gitkeep`) it is there to stand in that file's place. */
function isLitter(parts: readonly string[]): boolean {
  return LITTER.has(parts[parts.length - 1]!) && !parts.slice(0, -1).some((part) => part.includes("."));
}

/** The check's own memory, or a folder on the way to it: what it says is worth nothing when the repository has it. */
const holdsMemory = (name: string): boolean => name === "" || `${CHECK_FILE}/`.startsWith(`${fold(name)}/`) || fold(name).startsWith(`${CHECK_FILE}/`);

/** By data folder: what this process knows. The file has it for the next process, and for the other ones. */
const inUse = new Map<string, Known>();
const savedAt = new Map<string, number>();
/** By project: known before there was a data folder to keep it in. */
const beforeFolder = new Map<string, Known>();
/** By data folder: a refusal holds until git's index is another one, so whoever asks again does not start git. */
const refusals = new Map<string, { index: string; pulls: string; allIsHere: boolean; error: Error }>();
/** By data folder: how far its disk's clock is behind this computer's, which a network drive or a VM that slept can be. */
const clockBehind = new Map<string, number>();

function readSaved(folder: string): Known | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(folder, CHECK_FILE), "utf8")) as unknown;
    if (!isRecord(raw) || typeof raw.checkedAt !== "number") return null;
    const text = (value: unknown): string => (typeof value === "string" ? value : "");
    const names = (value: unknown): string[] => (Array.isArray(value) ? value.filter((name): name is string => typeof name === "string") : []);
    return {
      checkedAt: raw.checkedAt,
      index: text(raw.index),
      pulls: text(raw.pulls),
      database: text(raw.database),
      accepted: names(raw.accepted),
      repository: names(raw.repository),
    };
  } catch {
    return null;
  }
}

const databaseIn = (folder: string): string => identityOf(lstatOrNull(path.join(folder, DATABASE)));

/** The file, or what this process found out since. Without the file only for the database this process knows: a folder can be made anew. */
function readKnown(folder: string): Known | null {
  const saved = readSaved(folder);
  const live = inUse.get(folder);
  if (!live) return saved;
  if (saved) return live.checkedAt > saved.checkedAt ? live : saved;
  return live.database !== NOT_THERE && live.database === databaseIn(folder) ? live : null;
}

/** The moment to compare file times with, for a look that began at `at`. */
const momentOf = (folder: string, at: number): number => at - CLOCK_GRAIN_MS - (clockBehind.get(folder) ?? 0);

/** Never throws: a project on a full or read-only disk is checked anew at each open. */
function saveKnown(folder: string, known: Known): void {
  const file = path.join(folder, CHECK_FILE);
  inUse.set(folder, known);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const write = (): void => writeFileAtomic(file, JSON.stringify(known), { mode: 0o600 });
    write();
    savedAt.set(folder, Date.now());
    const counted = clockBehind.get(folder) ?? 0;
    const behind = Date.now() - fs.statSync(file).mtimeMs;
    if (behind > counted + CLOCK_GRAIN_MS) {
      clockBehind.set(folder, behind);
      known.checkedAt -= behind - counted;
      write();
    }
  } catch {
    // Without the file the next open asks git again.
  }
}

/** Saves what changed, and otherwise only now and then: the moment alone is not worth a write at each look. */
function keepUp(folder: string, known: Known): void {
  const last = inUse.get(folder);
  const same = last !== undefined && JSON.stringify({ ...last, checkedAt: 0 }) === JSON.stringify({ ...known, checkedAt: 0 });
  if (same && Date.now() - (savedAt.get(folder) ?? 0) < SAVE_EVERY_MS) inUse.set(folder, known);
  else saveKnown(folder, known);
}

const listed = (answer: NonNullable<Answer>): string[] => answer.stdout.split("\0").filter(Boolean);

/**
 * Files that a pull, a merge or a rebase was about to write. It can stop
 * halfway, on its own or because the repository has something this disk or git
 * can't handle, and then git's index does not name what it left on disk.
 */
function* pulledFiles(checkout: Checkout, specs: readonly string[]): Asking<string[]> {
  const names = new Set<string>();
  for (const commit of ["FETCH_HEAD", "@{upstream}", "origin/HEAD"]) {
    // From the last commit both have, so a pull that finished names nothing,
    // nor does one whose files the person took out of git since. Two histories
    // can have no such commit.
    for (const range of [[`HEAD...${commit}`], ["HEAD", commit]]) {
      const answer = yield { cwd: checkout.root, args: ["diff", "--name-only", "-z", "--no-renames", "--diff-filter=AMT", ...range, "--", ...specs] };
      if (answer?.status !== 0) continue;
      for (const name of listed(answer)) names.add(name);
      break;
    }
  }
  return [...names];
}

/** All that git's index names here. Without an index a checkout stopped halfway: then what it was writing. */
function* namesInGit(checkout: Checkout, specs: readonly string[], hasIndex: boolean): Asking<Tracked[] | { failed: Answer }> {
  const ask = (more: string) => ({ cwd: checkout.root, args: ["ls-files", "-z", "--full-name", more, "--", ...specs] });
  if (hasIndex) {
    const answer = yield ask("--stage");
    // `<mode> <id> <stage>`, a tab, the name.
    return answer?.status === 0
      ? listed(answer).map((line) => ({ gitName: line.slice(line.indexOf("\t") + 1), submodule: line.startsWith("160000 ") }))
      : { failed: answer };
  }
  for (const commit of ["HEAD", "FETCH_HEAD"]) {
    const found = yield { cwd: checkout.root, args: ["rev-parse", "-q", "--verify", commit] };
    if (found?.status === 1) continue;
    const answer = found?.status === 0 ? yield ask(`--with-tree=${commit}`) : found;
    return answer?.status === 0 ? listed(answer).map((gitName) => ({ gitName, submodule: false })) : { failed: answer };
  }
  return [];
}

/**
 * Whether the project's database is the one this computer opened for it
 * before, and whether a DAEX that has this check did: by the list of projects,
 * not by anything in the folder.
 */
export type UsedHere = (projectRoot: string) => "before-check" | "checked" | null;
const notKnown: UsedHere = () => null;

/** One look at the whole data folder. `thorough`: git was at work since the last look, so nothing is taken from that one. */
function* check(projectRoot: string, usedHere: UsedHere, thorough = false): Asking<Outcome> {
  const now = Date.now();
  const folder = currentProjectAdeDir(projectRoot);
  const before = readKnown(folder) ?? beforeFolder.get(projectRoot) ?? null;
  const known: Known = {
    checkedAt: momentOf(folder, now),
    index: "",
    pulls: "",
    database: databaseIn(folder),
    accepted: before?.accepted ?? [],
    repository: before?.repository ?? [],
  };
  const checkout = findCheckout(projectRoot);
  if (!checkout) return { kind: "ok", known, keepSettings: false };

  const git = gitStateOf(stateFiles(checkout.gitDir).map(lstatOrNull));
  // An old lock is most likely one that was left behind, but nothing says so.
  if (git.locked) known.checkedAt = before?.checkedAt ?? 0;
  known.index = git.index;
  known.pulls = git.pulls;
  const hasIndex = git.index !== NOT_THERE;
  if (!thorough && hasIndex && before?.index === git.index && before.pulls === git.pulls) {
    return git.working ? { kind: "busy" } : { kind: "ok", known, keepSettings: false };
  }
  /** There was no check yet: all that is here is the person's. */
  const allIsHere = !before && usedHere(projectRoot) === "before-check";
  const last = refusals.get(folder);
  if (last && last.index === git.index && last.pulls === git.pulls && (last.allIsHere || !allIsHere)) return { kind: "refused", error: last.error };

  const { root } = checkout;
  const specs = pathspecsFor(checkout, folder);
  const tracked = yield* namesInGit(checkout, specs, hasIndex);
  if ("failed" in tracked) {
    const { failed } = tracked;
    return { kind: "unanswered", reason: failed ? failed.stderr.trim() || `git failed (${failed.status})` : null };
  }
  const place = placeIn(checkout, folder);
  const named = tracked.flatMap((entry) => place(entry) ?? []);
  const inIndex = new Set(named.map(({ at }) => at));
  // A fetch alone writes no files, and what git at work does is seen by its lock.
  const mayHavePulled = !before || thorough || pullStart(before.pulls) !== pullStart(git.pulls);
  const pulled = (mayHavePulled ? yield* pulledFiles(checkout, specs) : []).flatMap((gitName) => {
    const found = place({ gitName, submodule: false });
    return found && !inIndex.has(found.at) ? [found] : [];
  });

  const accepted = new Set(known.accepted);
  const repository = new Set(known.repository);
  /** The file DAEX reads by this name. On a disk that keeps them apart, `Local.yaml` is another file, and no one's to act on. */
  const isTheOne = ({ name, at }: Named): boolean => {
    const stat = lstatOrNull(path.join(root, at));
    return stat !== null && identityOf(stat) === identityOf(lstatOrNull(path.join(folder, fold(name))));
  };
  const wasHere = (entry: Named): boolean => {
    const stat = lstatOrNull(path.join(root, entry.at));
    if (!stat || !before) return stat !== null && allIsHere;
    // DAEX writes to an open database all the time.
    return changedAt(stat) <= before.checkedAt || (before.database === known.database && fold(entry.name) === DATABASE && isTheOne(entry));
  };

  let keepSettings = false;
  const refused: string[] = [];
  for (const entry of named) {
    const { name, at } = entry;
    const shape = shapeOf(root, entry);
    if (!isPrivate(entry, shape, root)) continue;
    if (RESPECTED.has(fold(name)) && shape !== "link") {
      if (!isTheOne(entry) || repository.has(fold(name)) || accepted.has(name)) continue;
      const isSettings = fold(name) === LOCAL_SETTINGS_FILE;
      if (!isSettings && wasHere(entry)) {
        accepted.add(name);
        continue;
      }
      keepSettings ||= isSettings && wasHere(entry);
      repository.add(fold(name));
      continue;
    }
    // Refused without its file on disk too: git can put that back at any time.
    const key = shape === "link" ? `${name}@` : name;
    if (!holdsMemory(name) && (accepted.has(key) || (shape ? wasHere(entry) : allIsHere))) accepted.add(key);
    else refused.push(at);
  }
  if (refused.length > 0) {
    const error = repositoryFilesRefused(folder, refused);
    if (hasIndex) refusals.set(folder, { index: git.index, pulls: git.pulls, allIsHere, error });
    return { kind: "refused", error };
  }
  refusals.delete(folder);

  // Not by its text: the repository says how git writes it to disk.
  const left = pulled.filter((entry) => {
    const shape = shapeOf(root, entry);
    if (shape === null || !isPrivate(entry, shape, root) || (!holdsMemory(entry.name) && wasHere(entry))) return false;
    if (shape === "link" || !RESPECTED.has(fold(entry.name))) return true;
    if (isTheOne(entry)) repository.add(fold(entry.name));
    return false;
  });
  if (left.length > 0) return { kind: "refused", error: stoppedPullRefused(left.map(({ at }) => at)) };
  // The repository gave the name up and its file is gone: the next one there is the person's.
  for (const name of repository) {
    if (!lstatOrNull(path.join(folder, name)) && ![...named, ...pulled].some((entry) => fold(entry.name) === name)) repository.delete(name);
  }
  if (git.working) return { kind: "busy" };
  return { kind: "ok", known: { ...known, accepted: [...accepted].sort(), repository: [...repository].sort() }, keepSettings };
}

/** Never as git has it: the name is the repository's, and people read and copy this text. */
const shown = (name: string): string => name.replace(/[^\p{L}\p{N}\p{P}\p{S} ]/gu, "?").slice(0, 200);
const andMore = (names: readonly string[]): string => `${shown(names[0]!)}${names.length > 1 ? ` and ${names.length - 1} more` : ""}`;

const refusal = (message: string): Error => markExpected(codedError(message, PROJECT_PRIVATE_FILES_CODE), "user");

function repositoryFilesRefused(folder: string, names: readonly string[]): Error {
  // The files and folders right in the data folder. An odd name could be a
  // command of its own in a shell: then it is the whole folder.
  const tops = [...new Set(names.map((name) => name.split("/").slice(0, 2).join("/")))];
  const areNamed = tops.every((top) => /^[\w.][\w./-]*$/.test(top));
  const paths = areNamed ? tops.join(" ") : path.basename(folder);
  const shared = areNamed ? "" : `Put back what your team shares in there, such as ${path.basename(folder)}/skills. `;
  return refusal(
    `This project's repository has files in it that ${BRAND.NAME} keeps private on each computer: ${andMore(names)}. `
      + `They can hold someone else's settings, sign-ins and commands, so ${BRAND.NAME} does not open the project. `
      + `If they are not yours, delete them with "git rm -r ${paths}" in the project's folder. `
      + `If they are yours, take them out of the repository and keep them here with "git rm -r --cached ${paths}". `
      + `${shared}Then commit, and open the project again. `
      + "If you use the project on other computers, run the second command there before you pull: the pull deletes the files.",
  );
}

const stoppedPullRefused = (names: readonly string[]): Error => refusal(
  `A git pull that did not finish left files from the repository where ${BRAND.NAME} keeps its private ones: ${andMore(names)}. `
    + `They can hold settings, sign-ins and commands from someone else, so ${BRAND.NAME} does not open the project. `
    + "Delete these files, or finish the pull, then open the project again.",
);

export const gitStillWorking = (): Error => new AdeExpectedError("Git is still working in this project. Try again in a moment.", "environment");

const gitCannotSay = (reason: string | null): Error => new AdeExpectedError(
  `${BRAND.NAME} can't tell which files in this project came with its repository, because git did not answer${reason ? `: ${reason}` : "."}`,
  "environment",
);

/** Throws when the project does not open. */
function settle(projectRoot: string, usedHere: UsedHere, outcome: Outcome): void {
  if (outcome.kind === "refused") throw outcome.error;
  const folder = currentProjectAdeDir(projectRoot);
  if (outcome.kind === "ok") {
    if (outcome.keepSettings) keepPersonsSettings(folder);
    if (lstatOrNull(folder)) keepUp(folder, outcome.known);
    else beforeFolder.set(projectRoot, outcome.known);
    return;
  }
  // No answer does not lock a person out of what this computer already used.
  if (usedHere(projectRoot)) return;
  throw outcome.kind === "busy" ? gitStillWorking() : gitCannotSay(outcome.reason);
}

/** For a `local.yaml` of the person's that is in the repository from now on: their settings go on in their own copy. */
export function keepPersonsSettings(folder: string, text?: string): void {
  const copy = path.join(folder, SETTINGS_COPY);
  if (lstatOrNull(copy)) return;
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.writeFileSync(copy, text ?? fs.readFileSync(path.join(folder, LOCAL_SETTINGS_FILE)), { mode: 0o600, flag: "wx" });
  noteWritten(copy);
}

/**
 * Before DAEX makes, moves, reads or writes anything in a project's data
 * folder: throws when the repository has private files in it.
 */
export async function assertDataFolderIsOwn(projectRoot: string, usedHere: UsedHere = notKnown): Promise<void> {
  const until = Date.now() + LOCK_WAIT_MS;
  let outcome = await answerLater(check(projectRoot, usedHere));
  while (outcome.kind === "busy" && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    outcome = await answerLater(check(projectRoot, usedHere));
  }
  settle(projectRoot, usedHere, outcome);
}

/** The same with the thread waiting, for a caller that can't. */
export function assertDataFolderIsOwnNow(projectRoot: string, usedHere: UsedHere = notKnown): void {
  let outcome = answerNow(check(projectRoot, usedHere));
  // Each `daex` command asks this, and an open project is looked after anyway.
  for (let tries = 0; outcome.kind === "busy" && tries < 5 && !usedHere(projectRoot); tries += 1) {
    // Most locks are gone at once: an editor looking at the status.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    outcome = answerNow(check(projectRoot, usedHere));
  }
  settle(projectRoot, usedHere, outcome);
}

/** For a reader of a project that is not open, which skips it when it is refused. */
export async function isDataFolderOwn(projectRoot: string, usedHere: UsedHere): Promise<boolean> {
  return isSettled(projectRoot, usedHere, await answerLater(check(projectRoot, usedHere)));
}

export function isDataFolderOwnNow(projectRoot: string, usedHere: UsedHere): boolean {
  return isSettled(projectRoot, usedHere, answerNow(check(projectRoot, usedHere)));
}

function isSettled(projectRoot: string, usedHere: UsedHere, outcome: Outcome): boolean {
  try {
    settle(projectRoot, usedHere, outcome);
    return true;
  } catch {
    return false;
  }
}

/** What the check found out before the project had a data folder is saved in it now. */
export function saveDataFolderCheck(projectRoot: string): void {
  const known = beforeFolder.get(projectRoot);
  const folder = currentProjectAdeDir(projectRoot);
  if (!known || !lstatOrNull(folder)) return;
  beforeFolder.delete(projectRoot);
  if (!readKnown(folder)) saveKnown(folder, known);
}

function knownOf(folder: string): Known | null {
  const known = inUse.get(folder) ?? readKnown(folder);
  if (known) inUse.set(folder, known);
  return known;
}

/** Whether this file in the data folder is the repository's own, which DAEX leaves to it. */
export const isRepositorysFile = (folder: string, name: string): boolean => knownOf(folder)?.repository.includes(name) ?? false;

/** By file: what this process wrote there last. That is the person's, so git is not asked. */
const written = new Map<string, string>();
export const noteWritten = (file: string): void => void written.set(file, stampOf(lstatOrNull(file)));

/** Whether this file came since the last look, by another hand than this process: git may be putting it there. */
export function isNewSinceLook(folder: string, name: string): boolean {
  const known = knownOf(folder);
  const file = path.join(folder, name);
  const stat = lstatOrNull(file);
  return known !== null && stat !== null && changedAt(stat) > known.checkedAt && stampOf(stat) !== written.get(file);
}

/**
 * Whose the project's `local.yaml` is. `busy`: git may be putting it or the
 * person's own copy there at this moment, or put them there with files that
 * are refused.
 */
export function ownerOfSettings(folder: string): "person" | "repository" | "busy" {
  if (isNewSinceLook(folder, LOCAL_SETTINGS_FILE) || isNewSinceLook(folder, SETTINGS_COPY)) {
    const outcome = answerNow(check(path.dirname(folder), notKnown));
    if (outcome.kind === "ok") {
      // By the folder that was asked about: this process can still know it by its old name.
      if (outcome.keepSettings) keepPersonsSettings(folder);
      keepUp(folder, outcome.known);
    } else if (outcome.kind !== "unanswered") {
      return "busy";
    }
  }
  return isRepositorysFile(folder, LOCAL_SETTINGS_FILE) ? "repository" : "person";
}

/** Whether git names this file, or can't say. For a lane's own checkout, which has no check of its own. */
export function mayBeInRepository(folder: string, name: string): boolean {
  const checkout = findCheckout(path.dirname(folder));
  if (!checkout) return false;
  const asking = function* (): Asking<boolean> {
    // By the index alone.
    const tracked = yield* namesInGit(checkout, pathspecsFor(checkout, folder), true);
    if ("failed" in tracked) return true;
    const place = placeIn(checkout, folder);
    return tracked.some((entry) => {
      const found = place(entry);
      return found !== null && (found.name === "" || fold(found.name) === name);
    });
  };
  return answerNow(asking());
}

/** Whether "commit all" would take private files along: a `.gitignore` of the repository's wins over a person's own rules. */
function* showsPrivateFiles(projectRoot: string): Asking<boolean> {
  const checkout = findCheckout(projectRoot);
  if (!checkout) return false;
  const folder = currentProjectAdeDir(projectRoot);
  const answer = yield {
    cwd: checkout.root,
    args: ["ls-files", "-z", "--full-name", "--others", "--exclude-standard", "--", `:(literal)${path.basename(folder)}`],
  };
  if (answer?.status !== 0) return false;
  const place = placeIn(checkout, folder);
  return listed(answer).some((gitName) => {
    const found = place({ gitName, submodule: false });
    return found !== null && isPrivate(found, shapeOf(checkout.root, found), checkout.root);
  });
}

/**
 * Looks after an open project: a pull or a checkout can bring private files
 * at any time. `onRefused` gets the reason the project has to close.
 * `keepOutOfGit`: git would take private files into a commit of everything,
 * or the project is in another repository than before. The returned function
 * stops it, and saves how far it looked.
 */
export function watchDataFolder(
  projectRoot: string,
  { onRefused, keepOutOfGit }: { onRefused: (error: Error) => void; keepOutOfGit: () => void },
): () => void {
  const folder = resolveProjectAdeDir(projectRoot);
  const ownGit = path.join(projectRoot, ".git");
  let gitDir = findCheckout(projectRoot)?.gitDir ?? null;
  const repositoryOf = (own: fs.BigIntStats | null, dir: fs.BigIntStats | null): string => `${identityOf(own)} ${identityOf(dir)}`;
  let repository = repositoryOf(lstatOrNull(ownGit), gitDir ? lstatOrNull(gitDir) : null);
  let stopped = false;
  let looking = false;
  let lookAgain = false;
  let gitWasBusy = false;
  let askAgainAt = 0;
  /** What git ignores can have changed. */
  let mayShow = true;
  let watcher: FileSetWatcher | null = null;

  /** Whether nothing is new since the last look, which then counts as made at `at`. */
  const isQuiet = (at: number, stats: ReadonlyArray<fs.BigIntStats | null>): boolean => {
    const known = inUse.get(folder);
    const git = gitDir ? gitStateOf(stats) : null;
    if (git?.locked) gitWasBusy = true;
    if (git?.working) return true;
    if (gitWasBusy || !known || (git && (git.index !== known.index || git.pulls !== known.pulls))) return false;
    keepUp(folder, { ...known, checkedAt: momentOf(folder, at), database: databaseIn(folder) });
    return true;
  };

  const look = async (): Promise<void> => {
    if (stopped) return;
    if (looking) {
      lookAgain = true;
      return;
    }
    looking = true;
    try {
      const at = Date.now();
      // Git can be set up, or started over, in a project that is open.
      const [own, dir] = await Promise.all([lstatLater(ownGit), gitDir ? lstatLater(gitDir) : null]);
      const now = repositoryOf(own, dir);
      if (now !== repository) {
        gitDir = findCheckout(projectRoot)?.gitDir ?? null;
        // Not yet a repository when git is still making it.
        if (gitDir || !own) repository = repositoryOf(own, gitDir ? lstatOrNull(gitDir) : null);
        if (gitDir) keepOutOfGit();
      }
      const stats = gitDir ? await Promise.all(stateFiles(gitDir).map(lstatLater)) : [];
      if (stopped) return;
      if (!isQuiet(at, stats)) {
        if (at < askAgainAt) return;
        const outcome = await answerLater(check(projectRoot, notKnown, gitWasBusy));
        if (stopped || outcome.kind === "busy") return;
        if (outcome.kind === "refused") {
          stop();
          onRefused(outcome.error);
          return;
        }
        if (outcome.kind === "ok") settle(projectRoot, notKnown, outcome);
        // Not at every look when git gives no answer, or for a lock that stays.
        if (outcome.kind === "unanswered" || (gitDir && gitStateOf(stats).locked)) askAgainAt = at + ASK_AGAIN_MS;
        else gitWasBusy = false;
        mayShow = true;
      }
      if (!mayShow || gitWasBusy) return;
      mayShow = false;
      if (await answerLater(showsPrivateFiles(projectRoot)) && !stopped) keepOutOfGit();
    } catch {
      // The disk did not answer: the next look tries again.
    } finally {
      looking = false;
      if (lookAgain) {
        lookAgain = false;
        void look();
      }
    }
  };

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    watcher?.close();
  };

  saveDataFolderCheck(projectRoot);
  const timer = setInterval(() => void look(), WATCH_MS);
  timer.unref?.();
  if (gitDir) {
    void watchFileSet(["index", "FETCH_HEAD"].map((name) => path.join(gitDir!, name)), () => void look()).then((made) => {
      if (stopped) made.close();
      else watcher = made;
    }, () => undefined);
  }
  return () => {
    if (stopped) return;
    stop();
    isQuiet(Date.now(), gitDir ? stateFiles(gitDir).map(lstatOrNull) : []);
    const known = inUse.get(folder);
    if (known && lstatOrNull(folder)) saveKnown(folder, known);
  };
}
