import fs from "node:fs";
import path from "node:path";
import { runGit } from "./git";
import { withoutSetupFiles } from "./setupFiles";
import { isWithinDir } from "../shared/utils";
import { adeScaffoldFileContents, withoutAdeRootIgnoreRules } from "../../../shared/adeLayout";
import { markExpected } from "../../../shared/expectedError";
import { BRAND } from "../../../shared/brand";
import { ADE_DIR_NAME_PATTERN, ADE_DIR_NAMES, LEGACY_ADE_DIR_NAME, lstatOrNull } from "../../../shared/adeDirNames";

/** The reason describeUnsavedWorktreeWork gives for an uncommitted or untracked file. */
export const UNCOMMITTED_CHANGES_REASON = "Lane has uncommitted changes.";

/**
 * Why removing the worktree would lose work, as a sentence for the user, or
 * null when nothing would be lost. Work is an uncommitted or untracked file, a
 * changed submodule, or a submodule commit that no remote-tracking branch has.
 * `--ignore-submodules=none` keeps a user's `diff.ignoreSubmodules` from hiding
 * a changed submodule. Git keeps a worktree's submodule repositories inside the
 * worktree's own git dir, so removing the worktree removes their commits too.
 */
export async function describeUnsavedWorktreeWork(worktreePath: string, timeoutMs = 8_000): Promise<string | null> {
  if (await countUnsavedFiles(worktreePath, timeoutMs) > 0) return UNCOMMITTED_CHANGES_REASON;
  return await describeUnsavedSubmoduleWork(worktreePath, timeoutMs);
}

/** Maximum changed file paths returned by preflight risk checks for "View files". */
const MAX_REPORTED_CHANGED_FILES = 50;

function decodeGitCQuotedPath(raw: string): string {
  if (!(raw.startsWith("\"") && raw.endsWith("\"") && raw.length >= 2)) return raw;
  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch !== "\\" || i + 1 >= inner.length) {
      for (const b of Buffer.from(ch, "utf8")) bytes.push(b);
      continue;
    }
    const next = inner[i + 1]!;
    if (/^[0-7]{3}/.test(inner.slice(i + 1, i + 4))) {
      bytes.push(Number.parseInt(inner.slice(i + 1, i + 4), 8));
      i += 3;
      continue;
    }
    i += 1;
    switch (next) {
      case "a": bytes.push(0x07); break;
      case "b": bytes.push(0x08); break;
      case "f": bytes.push(0x0c); break;
      case "n": bytes.push(0x0a); break;
      case "r": bytes.push(0x0d); break;
      case "t": bytes.push(0x09); break;
      case "v": bytes.push(0x0b); break;
      case "\\": bytes.push(0x5c); break;
      case "\"": bytes.push(0x22); break;
      default:
        for (const b of Buffer.from(next, "utf8")) bytes.push(b);
        break;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function parsePorcelainV1Path(line: string): string {
  const status = line.slice(0, 2);
  let raw = line.slice(3).trim();
  if (status.includes("R") || status.includes("C")) {
    const arrow = raw.lastIndexOf(" -> ");
    if (arrow >= 0) raw = raw.slice(arrow + 4);
  }
  return decodeGitCQuotedPath(raw);
}

/**
 * Parses `git status --porcelain=v1 -z` output into synthetic porcelain v1 lines
 * plus exact unquoted destination paths (for renames/copies `-z` emits
 * `XY dest\0orig\0`, so `orig` is skipped and `dest` is preserved verbatim).
 */
function parsePorcelainV1ZRecords(stdout: string): Array<{ line: string; filePath: string }> {
  if (!stdout) return [];
  const tokens = stdout.split("\0");
  const records: Array<{ line: string; filePath: string }> = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.length < 4) continue;
    const status = token.slice(0, 2);
    const filePath = token.slice(3);
    records.push({ line: `${status} ${filePath}`, filePath });
    if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
      // Skip the original path token that follows a rename/copy entry in -z mode.
      i += 1;
    }
  }
  return records;
}

/**
 * How many files of the checkout are not in a commit, plus up to 50 of their
 * relative paths: what `git status` lists, without what DAEX or the lane's
 * setup wrote. A new folder counts as one. Throws when git can't say.
 */
export async function listUnsavedFiles(worktreePath: string, timeoutMs = 8_000): Promise<{ count: number; paths: string[] }> {
  const result = await runGit(["status", "--porcelain=v1", "-z", "--ignore-submodules=none"], { cwd: worktreePath, timeoutMs });
  if (result.exitCode !== 0) {
    // Git's own reason (a timeout, a missing folder, an index lock), so the
    // user and a report can tell why; the first line is enough.
    const reason = result.timedOut
      ? `git status did not finish within ${Math.round(timeoutMs / 1000)} seconds`
      : result.stderr.trim().split(/\r?\n/, 1)[0]?.slice(0, 300) || `git status exited with ${result.exitCode}`;
    const refusal = new Error(`${BRAND.NAME} could not verify whether the lane has uncommitted files (${reason}).`);
    // A checkout too slow for git status to answer in time (a huge repo, a
    // busy disk): the delete is refused and the person retries
    // (ADE-DESKTOP-C7). Git failing outright stays a report.
    throw result.timedOut ? markExpected(refusal, "environment") : refusal;
  }
  const records = parsePorcelainV1ZRecords(result.stdout);
  if (records.length === 0) return { count: 0, paths: [] };
  // ADE's own `.ade/` scaffold, as ADE wrote it, is no one's work: a cloud
  // computer's main checkout of a repository that never committed it would
  // otherwise always read as unsaved, and its lane could never be freed.
  // So is what the setup of a new lane left behind.
  const lines = records.map((record) => record.line);
  const leftLines = await withoutSetupFiles(worktreePath, lines);
  if (leftLines.length === 0) return { count: 0, paths: [] };
  const leftLineSet = new Set(leftLines);
  const leftRecords = records.filter((record) => leftLineSet.has(record.line));
  const outside = await filterChangedRecordsOutsideAdeScaffold(worktreePath, leftRecords, timeoutMs);
  if (outside == null) {
    return { count: leftRecords.length, paths: leftRecords.slice(0, MAX_REPORTED_CHANGED_FILES).map((r) => r.filePath) };
  }
  return outside;
}

/**
 * How many files of the checkout are not in a commit: what `git status`
 * lists, without what DAEX or the lane's setup wrote. A new folder counts as
 * one. Throws when git can't say.
 */
export async function countUnsavedFiles(worktreePath: string, timeoutMs = 8_000): Promise<number> {
  return (await listUnsavedFiles(worktreePath, timeoutMs)).count;
}

function nonEmptyLines(raw: string): string[] {
  return raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
}

/** A `git status --porcelain=v1` line for an untracked path under `.daex/` or `.ade/` (DAEX-TRACKED-ADE). */
const UNTRACKED_ADE_LINE = new RegExp(String.raw`^\?\? "?${ADE_DIR_NAME_PATTERN}/`);
/** DAEX-WINDOW: the `.ade` link itself, which macOS and Linux list as one untracked file. */
const UNTRACKED_LEGACY_LINK_LINE = /^\?\? "?\.ade"?$/;

/** DAEX-WINDOW: whether `<checkout>/.ade` is a link (the one the move leaves), not a folder. */
function legacyFolderIsLink(checkoutPath: string): boolean {
  return Boolean(lstatOrNull(path.join(checkoutPath, LEGACY_ADE_DIR_NAME))?.isSymbolicLink());
}

/** Whether a file is exactly what DAEX writes under its data folder (path and content). */
export async function isAdeScaffoldFile(checkoutPath: string, relativeToCheckout: string): Promise<boolean> {
  const underAde = relativeToCheckout.replace(new RegExp(String.raw`^${ADE_DIR_NAME_PATTERN}/`), "");
  const expected = adeScaffoldFileContents().get(underAde);
  if (expected === undefined) return false;
  try {
    const actual = await fs.promises.readFile(path.join(checkoutPath, ...relativeToCheckout.split("/")), "utf8");
    return actual.replace(/\r\n/g, "\n") === expected;
  } catch {
    return false;
  }
}

/** A tracked file older builds deleted when they opened a project: the retired `ade.yaml` and `README.txt`, Finder's file, and a deleted CTO's folder. */
const OLD_BUILD_DELETE_LINE = new RegExp(String.raw`^ D "?(${ADE_DIR_NAME_PATTERN})/(?:ade\.yaml|README\.txt|\.DS_Store|(cto)/.+?)"?$`);
/** The tracked `.gitignore` older builds rewrote at that same open. */
const OLD_BUILD_REWRITE_LINE = new RegExp(String.raw`^ M (${ADE_DIR_NAME_PATTERN}/\.gitignore)$`);
/** The root `.gitignore`, which they took the data folder's rules out of. */
const ROOT_GITIGNORE_LINE = " M .gitignore";

/**
 * Whether a status line is a change an older build made to a tracked file
 * just by opening the project. Nothing is lost with it: the last commit has
 * the deleted file, and the new text is DAEX's own. A staged change is the
 * person's, and so are any other text, any change in a checkout DAEX has not
 * opened as a project (it keeps no database there), and a delete that left
 * part of the CTO's folder in place (DAEX took all of it).
 */
async function isOldBuildOpenChange(checkoutPath: string, line: string, folderGone: (folder: string) => Promise<boolean>): Promise<boolean> {
  if (!ADE_DIR_NAMES.some((name) => fs.existsSync(path.join(checkoutPath, name, "ade.db")))) return false;
  if (line === ROOT_GITIGNORE_LINE) {
    const [committed, onDisk] = await Promise.all([
      runGit(["show", "HEAD:.gitignore"], { cwd: checkoutPath, timeoutMs: 8_000 }),
      fs.promises.readFile(path.join(checkoutPath, ".gitignore"), "utf8").catch(() => null),
    ]);
    return committed.exitCode === 0 && onDisk?.replace(/\r\n/g, "\n") === withoutAdeRootIgnoreRules(committed.stdout);
  }
  const rewritten = OLD_BUILD_REWRITE_LINE.exec(line)?.[1];
  if (rewritten) return await isAdeScaffoldFile(checkoutPath, rewritten);
  const [, folder, cto] = OLD_BUILD_DELETE_LINE.exec(line) ?? [];
  if (!folder) return false;
  return cto ? await folderGone(`${folder}/${cto}`) : true;
}

/** Whether every file the repository tracks in `folder` is gone from disk. */
async function trackedFolderGone(checkoutPath: string, folder: string): Promise<boolean> {
  const tracked = await runGit(["ls-files", "-z", "--", folder], { cwd: checkoutPath, timeoutMs: 8_000 });
  return tracked.exitCode === 0 && tracked.stdout.split("\0").every((file) => !file || !fs.existsSync(path.join(checkoutPath, file)));
}

/**
 * The changed files of a checkout, from `git status --porcelain=v1`, leaving
 * out the files DAEX itself writes under its data folder when it opens a
 * project, what older builds changed there (`isOldBuildOpenChange`), and the
 * `.ade` link the folder move leaves.
 * Status collapses an untracked folder into one line (`?? .ade/`), so the
 * untracked files under `.ade/` are listed again one by one, and each counts
 * unless it is exactly a file of ADE's scaffold. Any other tracked change counts.
 * Null when git fails.
 */
async function filterChangedRecordsOutsideAdeScaffold(
  checkoutPath: string,
  records: ReadonlyArray<{ line: string; filePath: string }>,
  timeoutMs: number,
): Promise<{ count: number; paths: string[] } | null> {
  const linkIsOurs = legacyFolderIsLink(checkoutPath);
  const listed = records.filter(({ line }) => !(linkIsOurs && UNTRACKED_LEGACY_LINK_LINE.test(line)));
  // One look per folder, however many of its files are gone.
  const looks = new Map<string, Promise<boolean>>();
  const folderGone = (folder: string): Promise<boolean> => {
    const look = looks.get(folder) ?? trackedFolderGone(checkoutPath, folder);
    looks.set(folder, look);
    return look;
  };
  const oldBuild = await Promise.all(listed.map(({ line }) => isOldBuildOpenChange(checkoutPath, line, folderGone)));
  const kept = listed.filter((_, index) => !oldBuild[index]);
  const others = kept.filter(({ line }) => !UNTRACKED_ADE_LINE.test(line));
  if (others.length === kept.length) {
    return {
      count: kept.length,
      paths: others.slice(0, MAX_REPORTED_CHANGED_FILES).map((r) => r.filePath),
    };
  }
  const untracked = await runGit(["ls-files", "-z", "--others", "--exclude-standard", "--", ...ADE_DIR_NAMES], { cwd: checkoutPath, timeoutMs });
  if (untracked.exitCode !== 0) return null;
  const files = untracked.stdout
    .split("\0")
    .filter((file) => file.length > 0 && !(linkIsOurs && file === LEGACY_ADE_DIR_NAME));
  const scaffold = await Promise.all(files.map((file) => isAdeScaffoldFile(checkoutPath, file)));
  const nonScaffoldFiles = files.filter((_, index) => !scaffold[index]);
  return {
    count: others.length + nonScaffoldFiles.length,
    paths: [
      ...others.map((r) => r.filePath),
      ...nonScaffoldFiles,
    ].slice(0, MAX_REPORTED_CHANGED_FILES),
  };
}

export async function listChangedFilesOutsideAdeScaffold(
  checkoutPath: string,
  statusStdout: string,
  timeoutMs: number,
): Promise<{ count: number; paths: string[] } | null> {
  const records = nonEmptyLines(statusStdout).map((line) => ({ line, filePath: parsePorcelainV1Path(line) }));
  return await filterChangedRecordsOutsideAdeScaffold(checkoutPath, records, timeoutMs);
}

export async function countChangedFilesOutsideAdeScaffold(checkoutPath: string, statusStdout: string, timeoutMs: number): Promise<number | null> {
  return (await listChangedFilesOutsideAdeScaffold(checkoutPath, statusStdout, timeoutMs))?.count ?? null;
}

/** True when removing the worktree would lose work; see describeUnsavedWorktreeWork. */
export async function readWorktreeDirty(worktreePath: string, timeoutMs = 8_000): Promise<boolean> {
  return (await readWorktreeWork(worktreePath, timeoutMs)).dirty;
}

/** The same with how many files that is; 0 when it is work inside a submodule. */
export async function readWorktreeWork(worktreePath: string, timeoutMs = 8_000): Promise<{ dirty: boolean; files: number }> {
  const files = await countUnsavedFiles(worktreePath, timeoutMs);
  return { files, dirty: files > 0 || (await describeUnsavedSubmoduleWork(worktreePath, timeoutMs)) !== null };
}

/** Detailed worktree risk for delete preflight: file count, capped file list, and nested-repo blocker. */
export async function readWorktreeWorkDetails(
  worktreePath: string,
  timeoutMs = 8_000,
): Promise<{ dirty: boolean; files: number; changedFiles: string[]; nestedRepoWarning: string | null }> {
  const { count, paths } = await listUnsavedFiles(worktreePath, timeoutMs);
  const submoduleWarning = count > 0 ? null : await describeUnsavedSubmoduleWork(worktreePath, timeoutMs);
  const dirty = count > 0 || submoduleWarning !== null;
  const nestedRepoWarning = dirty ? await describeWorkInOtherRepos(worktreePath, timeoutMs) : null;
  return {
    dirty,
    files: count,
    changedFiles: paths,
    nestedRepoWarning,
  };
}

const SUBMODULE_INSPECT_MAX_DEPTH = 4;

/**
 * "any-doubt" counts what ADE cannot prove safe (a plain delete stops and
 * asks); "found" counts only work that is really there, for a discard that
 * has no copy to fall back on and no one left to ask.
 */
type RepoWorkMode = "any-doubt" | "found";

function realPathOrNull(target: string): string | null {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return null;
  }
}

/** Reflog actions that create a commit, as opposed to moving to a fetched one. */
const COMMIT_MADE_HERE = /^(commit|merge|cherry-pick|revert|am|rebase)\b/;
const REFLOG_SCAN_LIMIT = "2000";

/** True when HEAD's reflog shows a commit no remote has was created in this repository. */
async function headHoldsCommitsMadeHere(repoPath: string, timeoutMs: number): Promise<boolean> {
  const notOnRemote = await runGit(["rev-list", "-n", REFLOG_SCAN_LIMIT, "HEAD", "--not", "--remotes"], { cwd: repoPath, timeoutMs });
  const commits = new Set(notOnRemote.stdout.split(/\r?\n/).filter(Boolean));
  if (notOnRemote.exitCode !== 0 || commits.size === 0) return false;
  const reflog = await runGit(["reflog", "show", "-n", REFLOG_SCAN_LIMIT, "--format=%H %gs", "HEAD"], { cwd: repoPath, timeoutMs });
  return reflog.stdout.split(/\r?\n/).some((line) => {
    const space = line.indexOf(" ");
    return space > 0 && commits.has(line.slice(0, space)) && COMMIT_MADE_HERE.test(line.slice(space + 1));
  });
}

/**
 * What only `repoPath`, a git repository inside the lane, holds: uncommitted
 * changes or commits no remote-tracking branch has. `label` names it in the
 * sentence ("submodule vendor/x"). Null when nothing would be lost.
 */
async function describeRepoWork(
  repoPath: string,
  label: string,
  timeoutMs: number,
  depth: number,
  mode: RepoWorkMode,
  pinnedCommit: string | null,
): Promise<string | null> {
  const name = label.charAt(0).toUpperCase() + label.slice(1);
  const atDepthLimit = depth + 1 >= SUBMODULE_INSPECT_MAX_DEPTH;
  if (atDepthLimit && mode !== "found") return `${name} is nested too deep for ${BRAND.NAME} to check.`;
  const couldNotCheck = (stderr: string, exitCode: number | null) =>
    mode === "found" ? null : `${BRAND.NAME} could not check ${label}: ${stderr.trim() || `git exited ${exitCode}`}`;
  // Each repository answers for itself; a nested one is checked below.
  const dirty = await runGit(["status", "--porcelain=v1", "--ignore-submodules=all"], { cwd: repoPath, timeoutMs });
  if (dirty.exitCode !== 0) return couldNotCheck(dirty.stderr, dirty.exitCode);
  if (dirty.stdout.trim().length > 0) return `${name} has uncommitted changes.`;
  const remotes = await runGit(["remote"], { cwd: repoPath, timeoutMs });
  if (remotes.exitCode !== 0) return couldNotCheck(remotes.stderr, remotes.exitCode);
  if (!remotes.stdout.trim()) return `${name} has no remote, so its commits may exist only in this lane.`;
  // Only a remote-tracking ref proves a commit is saved. A tag cannot: it may
  // never have been pushed, and it lives in this worktree's own submodule
  // repository, which the removal deletes.
  // A checkout of the commit the parent pins, fetched by tag or shallowly,
  // has no remote-tracking ref for it and still holds nothing of its own.
  // Only `found` may lean on that, and only for commits not made here.
  const head = mode === "found" && pinnedCommit
    ? (await runGit(["rev-parse", "HEAD"], { cwd: repoPath, timeoutMs })).stdout.trim()
    : null;
  const headIsPinned = head !== null && head === pinnedCommit;
  const unpushed = await runGit(
    ["rev-list", "-n", "1", ...(headIsPinned ? [] : ["HEAD"]), "--branches", "--not", "--remotes"],
    { cwd: repoPath, timeoutMs },
  );
  if (unpushed.exitCode !== 0) return couldNotCheck(unpushed.stderr, unpushed.exitCode);
  if (unpushed.stdout.trim().length > 0) return `${name} has commits that no remote has.`;
  if (headIsPinned && await headHoldsCommitsMadeHere(repoPath, timeoutMs)) return `${name} has commits that no remote has.`;
  return atDepthLimit ? null : describeUnsavedSubmoduleWork(repoPath, timeoutMs, depth + 1, mode);
}

/**
 * Why a git repository in the lane that is not a registered submodule (a
 * clone sitting in the folder) holds work removing the worktree would lose.
 */
export async function describeUnsavedNestedRepoWork(repoPath: string, relPath: string, timeoutMs = 8_000): Promise<string | null> {
  return describeRepoWork(repoPath, `git repository ${relPath}`, timeoutMs, 0, "found", null);
}

/**
 * Work in the other git repositories inside a lane (its submodules and any
 * untracked clones), found for certain. ADE's saved copy of a lane holds the
 * parent repository only, so a discard stops for this. A status that fails
 * here finds nothing; the save that follows reads it again and stops.
 */
export async function describeWorkInOtherRepos(worktreePath: string, timeoutMs = 8_000): Promise<string | null> {
  const submoduleWork = await describeUnsavedSubmoduleWork(worktreePath, timeoutMs, 0, "found");
  if (submoduleWork) return submoduleWork;
  const status = await runGit(["status", "--porcelain=v1", "-z", "--ignore-submodules=all"], { cwd: worktreePath, timeoutMs });
  if (status.exitCode !== 0) return null;
  for (const entry of status.stdout.split("\0")) {
    if (!entry.startsWith("?? ") || !entry.endsWith("/")) continue;
    const relPath = entry.slice(3, -1);
    const repoPath = path.join(worktreePath, relPath);
    if (!fs.existsSync(path.join(repoPath, ".git"))) continue;
    const work = await describeUnsavedNestedRepoWork(repoPath, relPath, timeoutMs);
    if (work) return work;
  }
  return null;
}

/**
 * Why a submodule under `repoPath` holds work that removing the worktree would
 * lose, or null. A submodule ADE cannot inspect counts as holding work, so the
 * delete stops and says which one; a force delete still removes it unless
 * `mode` is "found" and the work is there for certain.
 */
/**
 * Enumerate gitlink paths (mode `160000`) recorded in the index via
 * `git ls-files -z --stage`. Catches unregistered/uninitialized gitlinks that
 * are absent from `.gitmodules`, whose directories `git status` ignores and
 * `git worktree remove` would otherwise wipe silently.
 */
async function listGitlinkPaths(repoPath: string, timeoutMs: number): Promise<string[]> {
  const staged = await runGit(["ls-files", "-z", "--stage"], { cwd: repoPath, timeoutMs });
  if (staged.exitCode !== 0 || !staged.stdout) return [];
  const paths: string[] = [];
  for (const record of staged.stdout.split("\0")) {
    if (!record.startsWith("160000 ")) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const relPath = record.slice(tab + 1).trim();
    if (relPath) paths.push(relPath);
  }
  return paths;
}

export async function describeUnsavedSubmoduleWork(
  repoPath: string,
  timeoutMs = 8_000,
  depth = 0,
  mode: RepoWorkMode = "any-doubt",
): Promise<string | null> {
  const registeredSubmodulePaths = new Set<string>();
  const candidateRelPaths = new Set<string>();
  if (fs.existsSync(path.join(repoPath, ".gitmodules"))) {
    const listed = await runGit(
      ["config", "-z", "--file", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"],
      { cwd: repoPath, timeoutMs },
    );
    // Exit 1 means no submodule path is configured.
    if (listed.exitCode !== 0 && listed.exitCode !== 1) {
      return mode === "found" ? null : `${BRAND.NAME} could not read the submodule list in ${repoPath}: ${listed.stderr.trim() || `git exited ${listed.exitCode}`}`;
    }
    if (listed.exitCode === 0) {
      for (const record of listed.stdout.split("\0")) {
        const newline = record.indexOf("\n");
        const relPath = newline >= 0 ? record.slice(newline + 1) : "";
        if (relPath) {
          registeredSubmodulePaths.add(relPath);
          candidateRelPaths.add(relPath);
        }
      }
    }
  }
  for (const gitlinkPath of await listGitlinkPaths(repoPath, timeoutMs)) {
    candidateRelPaths.add(gitlinkPath);
  }
  if (candidateRelPaths.size === 0) return null;

  const realRepoPath = realPathOrNull(repoPath) ?? repoPath;
  for (const relPath of candidateRelPaths) {
    const isRegisteredSubmodule = registeredSubmodulePaths.has(relPath);
    const repoLabel = isRegisteredSubmodule ? `submodule ${relPath}` : `git repository ${relPath}`;
    const submodulePath = path.resolve(repoPath, relPath);
    // `path = .` names the lane itself, and a path outside it is not a
    // submodule of this lane.
    if (submodulePath === repoPath || !isWithinDir(repoPath, submodulePath)) continue;
    // Git skips a path that is not a folder; it is not a submodule checkout.
    let stats: fs.Stats | undefined;
    try {
      stats = fs.statSync(submodulePath, { throwIfNoEntry: false });
    } catch (error) {
      if (mode === "found") continue;
      return `${BRAND.NAME} could not check submodule ${relPath}: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (!stats?.isDirectory()) continue;
    const realSubmodulePath = realPathOrNull(submodulePath);
    if (!realSubmodulePath || realSubmodulePath === realRepoPath || !isWithinDir(realRepoPath, realSubmodulePath)) {
      if (mode === "found") continue;
      return `Submodule ${relPath} points outside the lane, so ${BRAND.NAME} cannot check it.`;
    }
    if (!fs.existsSync(path.join(submodulePath, ".git"))) {
      // Git skips the folder of an uninitialized submodule in its own checks,
      // and `worktree remove` deletes whatever is in it. An empty one holds
      // nothing; check the next submodule.
      let entries: string[];
      try {
        entries = fs.readdirSync(submodulePath);
      } catch (error) {
        if (mode === "found") continue;
        return `${BRAND.NAME} could not check submodule folder ${relPath}: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (entries.length > 0) return `Submodule folder ${relPath} holds files that are not in any repository.`;
      continue;
    }
    const pinned = mode === "found"
      ? (await runGit(["rev-parse", "--verify", "--quiet", `HEAD:${relPath}`], { cwd: repoPath, timeoutMs })).stdout.trim() || null
      : null;
    const work = await describeRepoWork(submodulePath, repoLabel, timeoutMs, depth, mode, pinned);
    if (work) return work;
  }
  return null;
}
