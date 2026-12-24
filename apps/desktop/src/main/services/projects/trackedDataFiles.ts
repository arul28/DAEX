/**
 * Which of DAEX's own files a project's repository tracks: the root
 * `.gitignore` and everything under `.daex/` and `.ade/`.
 *
 * Opening a project must not change a file the repository tracks. Such a
 * change shows in the person's git status with no reason, counts as unsaved
 * work (a cloud computer's backup, its delete), and a commit-all puts it in
 * the team's history. So every write or delete DAEX does on its own asks here
 * first (`repositoryTracks`), and leaves a tracked file as the repository has
 * it. A change the person asks for (an icon, the CTO's name) is not asked.
 * One exception: a `.gitignore` in the data folder that would show the
 * person's keys to git (`gitWouldShowSecrets`) is replaced.
 *
 * The answer is kept until the repository's index changes. A project's open
 * reads it off the main thread first (`primeTrackedDataFiles`), so the
 * synchronous callers find it ready. A failed read is kept for a minute, so a
 * git that hangs holds the main thread once and not at every question.
 */
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ADE_DIR_NAMES } from "../../../shared/adeDirNames";
import { buildAdeGitignore } from "../../../shared/adeLayout";
import { foldsCase } from "../../../shared/pathCase";
import { captureProblem } from "../../../shared/sentry/capture";
import { knownGitExecutable, resolveGitExecutable, runGit } from "../git/git";
import { GIT_CONFIG_OVERRIDE_ARGS, GIT_ENGLISH_MESSAGES_ENV, GIT_NO_PROMPT_ENV, GIT_PROJECT_ENV, GIT_READ_ENV } from "../git/gitReadEnv";
import { pathKey } from "../shared/pathCompare";
import { getErrorMessage, isEnoentError } from "../shared/utils";
import { resolveGitMetadataDirectory } from "./worktreeParent";

const LIST_ARGS = [
  "-c", "core.quotepath=off",
  "ls-files", "-z", "--",
  ".gitignore",
  ...ADE_DIR_NAMES.map((name) => `:(icase)${name}`),
];
const LIST_TIMEOUT_MS = 5_000;
const LIST_MAX_BYTES = 16 * 1024 * 1024;

const NONE: ReadonlySet<string> = new Set();
/** With no data folder on disk, the root `.gitignore` is the one file DAEX could change. Not listed, it counts as tracked. */
const NO_FOLDER: ReadonlySet<string> = new Set([".gitignore"]);
const FAILED_READ_KEPT_MS = 60_000;
type KnownFiles = {
  index: string;
  /** Null when git could not say. */
  files: ReadonlySet<string> | null;
  at: number;
  /** What `gitWouldShowSecrets` heard from git, and what it heard it for. */
  shows?: { rules: string; answer: boolean };
};
const known = new Map<string, KnownFiles>();

/** The kept answer for this index; none when a failed read is older than a minute. */
function knownFiles(projectRoot: string, index: string): KnownFiles | null {
  const kept = known.get(pathKey(projectRoot));
  return kept?.index === index && (kept.files || Date.now() - kept.at < FAILED_READ_KEPT_MS) ? kept : null;
}

/** One git command on this thread, with the git program, options and env of the git runner (`runGit`). */
function runGitNow(cwd: string, args: readonly string[], input?: string): SpawnSyncReturns<string> {
  return spawnSync(knownGitExecutable(), [...GIT_CONFIG_OVERRIDE_ARGS, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...GIT_PROJECT_ENV, ...GIT_READ_ENV, ...GIT_NO_PROMPT_ENV, ...GIT_ENGLISH_MESSAGES_ENV },
    input: input ?? "",
    maxBuffer: LIST_MAX_BYTES,
    timeout: LIST_TIMEOUT_MS,
    windowsHide: true,
  });
}

/** The index file's identity; null when there is no repository or no index yet, so nothing is tracked. */
function indexIdentity(projectRoot: string): string | null {
  const gitDir = resolveGitMetadataDirectory(projectRoot);
  if (!gitDir) return null;
  try {
    const stat = fs.statSync(path.join(gitDir, "index"));
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch (error) {
    // An index that can't be read is not an empty one: git is asked, and its failure means unknown.
    return isEnoentError(error) ? null : "unreadable";
  }
}

/** A Mac or Windows disk opens a file under another spelling too, so that one counts there. */
const comparable = (file: string): string => (foldsCase(process.platform) ? file.toLowerCase() : file);

const parseList = (stdout: string): ReadonlySet<string> =>
  new Set(stdout.split("\0").filter(Boolean).map(comparable));

/** DAEX then leaves every file there alone, so nobody would notice. The answer is kept a minute, and one fingerprint is one budget. */
function reportUnreadable(step: "list" | "check_ignore", projectRoot: string, reason: string): void {
  captureProblem("git could not say what a project's repository tracks", {
    level: "warning",
    handled: true,
    fingerprint: ["tracked_data_files", step],
    tags: { step },
    extra: { projectRoot, reason },
  });
}

/**
 * Whether neither data folder is on disk, so DAEX has no file there to change.
 * A sparse checkout can track such files and leave them off the disk.
 */
function hasNoDataFolder(projectRoot: string): boolean {
  const gitDir = resolveGitMetadataDirectory(projectRoot);
  return ![
    ...ADE_DIR_NAMES.map((name) => path.join(projectRoot, name)),
    ...(gitDir ? [path.join(gitDir, "info", "sparse-checkout")] : []),
  ].some((file) => fs.existsSync(file));
}

/** Reads the answer off the main thread, so the synchronous callers of this open start no process. */
export async function primeTrackedDataFiles(projectRoot: string): Promise<void> {
  const index = indexIdentity(projectRoot);
  if (index === null) return;
  // The synchronous questions start the git program this finds (`knownGitExecutable`).
  await resolveGitExecutable();
  const kept = knownFiles(projectRoot, index);
  if (kept && kept.files !== NO_FOLDER) return;
  if (hasNoDataFolder(projectRoot)) {
    known.set(pathKey(projectRoot), { index, files: NO_FOLDER, at: Date.now() });
    return;
  }
  const listed = await runGit(LIST_ARGS, {
    cwd: projectRoot,
    env: { ...GIT_PROJECT_ENV, ...GIT_READ_ENV },
    maxOutputBytes: LIST_MAX_BYTES,
    timeoutMs: LIST_TIMEOUT_MS,
  }).catch((error: unknown) => ({ exitCode: -1, stdout: "", stderr: getErrorMessage(error), timedOut: false, stdoutTruncated: false }));
  const complete = listed.exitCode === 0 && !listed.timedOut && !listed.stdoutTruncated;
  if (!complete) reportUnreadable("list", projectRoot, listed.timedOut ? "timed out" : listed.stdoutTruncated ? "too long" : listed.stderr.trim());
  known.set(pathKey(projectRoot), { index, files: complete ? parseList(listed.stdout) : null, at: Date.now() });
}

/** The tracked files, relative to the project; null when git could not say. */
function trackedDataFiles(projectRoot: string): ReadonlySet<string> | null {
  const index = indexIdentity(projectRoot);
  if (index === null) return NONE;
  const kept = knownFiles(projectRoot, index);
  if (kept) return kept.files;
  const listed = runGitNow(projectRoot, LIST_ARGS);
  const files = listed.error || listed.status !== 0 ? null : parseList(listed.stdout);
  if (!files) reportUnreadable("list", projectRoot, listed.error?.message ?? listed.stderr.trim());
  known.set(pathKey(projectRoot), { index, files, at: Date.now() });
  return files;
}

/**
 * Whether the repository tracks `target`, anything inside it when it is a
 * folder, or a link or a submodule above it: what is behind one is not DAEX's
 * to change. True also when git could not say: the file is then left alone.
 */
export function repositoryTracks(projectRoot: string, target: string): boolean {
  const files = trackedDataFiles(projectRoot);
  if (files === null) return true;
  if (files.size === 0) return false;
  const relative = comparable(path.relative(projectRoot, target).replace(/\\/g, "/"));
  const parts = relative.split("/");
  if (parts.some((_part, depth) => files.has(parts.slice(0, depth + 1).join("/")))) return true;
  const inside = `${relative}/`;
  for (const file of files) if (file.startsWith(inside)) return true;
  return false;
}

/** False when git could not say which files the repository tracks, so `repositoryTracks` answers true for all of them. */
export const knowsTrackedFiles = (projectRoot: string): boolean => trackedDataFiles(projectRoot) !== null;

/**
 * Whether git would show `target` when DAEX writes it: the repository tracks
 * it, or the data folder's own `.gitignore` takes it back in by name (older
 * builds wrote `!cto/` with `!cto/identity.yaml` there; the first alone shows
 * nothing, as the `*` above it still matches the files inside).
 */
export function gitWouldShow(projectRoot: string, target: string): boolean {
  if (repositoryTracks(projectRoot, target)) return true;
  const [folder, ...inside] = path.relative(projectRoot, target).split(path.sep);
  try {
    const rule = `!${inside.join("/")}`;
    return fs.readFileSync(path.join(projectRoot, folder!, ".gitignore"), "utf8").split(/\r?\n/).some((line) => line.trim() === rule);
  } catch {
    return false;
  }
}

/** Rules an older build wrote in the data folder's `.gitignore`; they show none of these. */
const RETIRED_SHOW_RULES = ["!ade.yaml", "!cto/", "!cto/identity.yaml"];
/** Every rule a build of DAEX wrote in the data folder's `.gitignore`. */
const DAEX_RULES: ReadonlySet<string> = new Set([...buildAdeGitignore().split("\n"), ...RETIRED_SHOW_RULES]);
/** What a commit of everything must never carry. */
const NEVER_IN_GIT = [
  "secrets/key.json",
  "secrets/api-keys.v1.bin",
  "secrets/api-keys.json",
  "secrets/linear-token.v1.bin",
  "secrets/linear-oauth-client.v1.bin",
  "secrets/linear-credential-provenance.v1.bin",
  "secrets/lane-template-secrets.json",
  "local.secret.yaml",
  "local.yaml",
  "ade.db",
];

/**
 * Whether a data folder's `.gitignore` with this text hides all of DAEX's
 * state, also state a later build adds: `*` hides everything, and nothing is
 * taken back in but what DAEX's own rules share. No other ignore file can win
 * over it: git gives the deepest one the last word.
 */
export function hidesAllState(ignoreText: string): boolean {
  const lines = ignoreText.split(/\r?\n/).map((line) => line.trimEnd());
  return lines.includes("*") && lines.every((line) => !line.startsWith("!") || DAEX_RULES.has(line));
}

/**
 * Whether the repository's own ignore rules let git see the person's keys and
 * DAEX's database in `adeDir`, so a commit of everything would carry them.
 * `excluded`: DAEX's rules are in the repository's exclude file. Only a `!` rule
 * can win over those, so git is asked only when there is one no build of DAEX
 * wrote. Without them git is always asked. True also when git could not say:
 * the keys come first.
 */
export function gitWouldShowSecrets(projectRoot: string, adeDir: string, excluded: boolean): boolean {
  if (!resolveGitMetadataDirectory(projectRoot)) return true;
  const texts = [projectRoot, adeDir].map((dir) => {
    try {
      return fs.readFileSync(path.join(dir, ".gitignore"), "utf8");
    } catch {
      return "";
    }
  });
  if (excluded && !texts.some((text) => text.split(/\r?\n/).some((line) => line.startsWith("!") && !DAEX_RULES.has(line.trim())))) return false;
  const tracked = trackedDataFiles(projectRoot);
  if (!tracked) return true;
  const index = indexIdentity(projectRoot);
  const kept = index === null ? null : knownFiles(projectRoot, index);
  const rules = [excluded, ...texts].join("\0");
  if (kept?.shows?.rules === rules) return kept.shows.answer;
  // An ignore rule does nothing for a file the repository tracks.
  const asked = NEVER_IN_GIT.filter((file) => !tracked.has(comparable(`${path.basename(adeDir)}/${file}`)));
  let heard: SpawnSyncReturns<string>;
  try {
    // From inside the folder: git answers nothing behind a link or a submodule from the project's root.
    heard = runGitNow(fs.realpathSync(adeDir), ["check-ignore", "--no-index", "-z", "--stdin"], asked.map((file) => `${file}\0`).join(""));
  } catch (error) {
    reportUnreadable("check_ignore", projectRoot, getErrorMessage(error));
    return true;
  }
  // A link to a folder that is in no repository: nothing behind it can be committed, until someone makes one there.
  if (heard.status === 128 && /not a git repository/i.test(heard.stderr)) return false;
  // 0: some are ignored, 1: none is.
  if (heard.error || (heard.status !== 0 && heard.status !== 1)) {
    reportUnreadable("check_ignore", projectRoot, heard.error?.message ?? heard.stderr.trim());
    return true;
  }
  const answer = heard.stdout.split("\0").filter(Boolean).length < asked.length;
  if (kept) kept.shows = { rules, answer };
  return answer;
}

/**
 * Deletes the folder `dir`, except the files the repository tracks in it.
 * Throws, with nothing deleted, when git could not say which those are.
 */
export async function removeUntrackedData(projectRoot: string, dir: string): Promise<void> {
  await primeTrackedDataFiles(projectRoot);
  if (trackedDataFiles(projectRoot) === null) throw new Error("git could not list the files the repository tracks");
  const remove = async (target: string): Promise<void> => {
    if (!repositoryTracks(projectRoot, target)) {
      await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      return;
    }
    // Never through a link: what it points at is not in this folder.
    const stat = await fs.promises.lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!stat?.isDirectory()) return;
    for (const name of await fs.promises.readdir(target)) await remove(path.join(target, name));
  };
  await remove(dir);
}
