/**
 * Lane backups at rest (contract: "Lane backups at rest";
 * `apps/account-directory/src/cloud/laneBackups.ts`). Before an ADE Cloud
 * computer rests, it saves each lane's work that is not on GitHub yet, so a
 * cleanup can delete the computer later with no wake and a new computer (or
 * the person) gets the work back:
 *
 * - **What:** commits on the lane that no `origin` branch has, and a
 *   snapshot commit of the uncommitted work: staged, unstaged and untracked
 *   files that git does not ignore. The snapshot is built in a private copy
 *   of the index (`readHandoffWorkingTreeSha`), so the person's staging, the
 *   branch and every ref stay as they are. Nothing is pushed. The lane's own
 *   branch counts too when the folder left it, and so do the files that
 *   Archive & Reclaim set aside when it removed the folder.
 * - **Branches no lane names** (`unownedBranches.ts`): a local branch with
 *   commits that nothing else keeps (`git switch -c x`, a commit, and back) is
 *   one more entry, through the path of a lane whose folder is gone. Its id is
 *   `branch:<hash>` and its name is the branch.
 * - **A staged version** that was edited further (`readStagedVersionCommit`):
 *   neither the last commit nor the files hold it, so it is one more entry,
 *   `staged:<hash>`: one commit on the lane's last commit, which comes back as
 *   the branch `<lane's branch>-staged`. The lane is saved only when it is.
 * - **Form:** one `git bundle` of those commits (the exact restore: commits,
 *   file modes, deletions and symlinks as git stores them), and one
 *   `git diff --binary` patch from the last commit on GitHub to the snapshot
 *   (to download on the web and the phone). A bundle is the simplest correct
 *   form: git checks its objects and its prerequisites, and the cross-machine
 *   handoff already applies one safely (`applyHandoffGitBundle`).
 * - **When:** in every rest save (`cloudRestSave.ts`): the idle step, in
 *   `prepare-stop` (so also the 0-hours stop) and in `save-for-rest`. A lane
 *   whose work is the same as its last backup (`fingerprint`: HEAD and the
 *   working tree) uploads nothing. A lane with nothing off GitHub deletes its
 *   backup, but only in a round that read and saved everything. A save never
 *   replaces a backup whose commits are still on a local branch when neither
 *   GitHub nor another backup has them.
 * - **Restore:** when a lane starts on a computer (`restoreLaneBackupIfNeeded`,
 *   from the lane launch), the newest backup of that lane from another
 *   machine is applied when the lane lacks it, and never over newer local
 *   work: a dirty lane, a lane past the backup, or a branch that went another
 *   way is left as it is, and the backup stays for the person. The branches
 *   no lane named are made again from the same old computer's backups
 *   (`restoreUnownedBranches`); a branch that exists is never touched.
 *
 * Changes to files the repository tracks under `.ade/` and `.daex/`, and new
 * shared files there, are the person's work and go in like any other; only
 * DAEX's live state (`isVolatileAdeRuntimePath`) stays out. Ignored files
 * (`.env` when it is ignored, build folders, local databases) stay out, as a
 * push leaves them out; `cloudIgnoredFiles.ts` warns about the precious ones.
 * Untracked files that git does not ignore are the person's work, so they go
 * in, sealed with the account's key on the server. Git LFS files and submodule
 * changes can't travel in a bundle: such a lane fails its backup, so the
 * computer is kept.
 */

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { runWithConcurrency } from "../../../../desktop/src/shared/concurrency";
import path from "node:path";
import {
  CLOUD_BACKUP_GITHUB_UNREACHABLE_SENTENCE,
  CLOUD_BACKUP_MAX_BYTES,
  CLOUD_BACKUP_MAX_REPORT_LANES,
  CLOUD_BACKUP_MISSING_FOLDER_SENTENCE,
  CLOUD_BACKUP_NO_COMMIT_SENTENCE,
  CLOUD_BACKUP_SAVE_STOPPED_SENTENCE,
  CLOUD_BACKUP_STAGED_ONLY_SENTENCE,
  CLOUD_BACKUP_SUBMODULE_SENTENCE,
  CLOUD_BACKUP_TOO_LARGE_SENTENCE,
  CLOUD_BACKUP_UNTIL_THEN_SUFFIX,
  type CloudBackupLaneReport,
  type CloudBackupSaveSummary,
  type CloudLaneBackup,
  type CloudLaneBackupFacts,
} from "../../../../account-directory/src/cloud/contract";
import { CloudApiError, type CloudApiClient } from "../../../../desktop/src/shared/cloudApiClient";
import { FIRST_COMMIT } from "../../../../account-directory/src/artifacts/contract";
import { hasNoCommitYet, startBranchAtFirstCommit, writeFirstCommit } from "../../../../desktop/src/main/services/git/firstCommit";
import { runGit } from "../../../../desktop/src/main/services/git/git";
import { changesAlreadyIn, hasLocalBranch } from "../../../../desktop/src/main/services/git/branchSafety";
import { STAGED_VERSION_ID_PREFIX, UNOWNED_BRANCH_ID_PREFIX, readUnownedBranches, stagedVersionId, unownedBranchId, type UnownedBranch } from "../../../../desktop/src/main/services/git/unownedBranches";
import { listFreedLaneSaves } from "../../../../desktop/src/main/services/lanes/deletedLaneSnapshots";
import { GIT_NO_LAZY_FETCH_ENV } from "../../../../desktop/src/main/services/git/gitReadEnv";
import { runGitWithGithubAuthFallback } from "../../../../desktop/src/main/services/git/gitTransportAuth";
import {
  HANDOFF_GIT_BUNDLE_TOO_LARGE_MESSAGE,
  applyHandoffGitBundle,
  ensureBundleBase,
  precheckUntrackedSize,
  readHandoffWorkingTreeSha,
  readSavedTreeSha,
  readStagedVersionCommit,
  refuseUnportablePaths,
  stagedBranchName,
} from "../../../../desktop/src/main/services/chat/handoffGitBundle";
import { readGitOriginUrl } from "../../../../desktop/src/main/services/projects/recentProjectSummary";
import { normalizeGitRemoteIdentity } from "../../../../desktop/src/shared/crossMachineHandoff";
import { CLOUD_MACHINE_KEY_METADATA } from "../../../../desktop/src/shared/cloudMachineOfInstance";
import { pathEntryExists } from "../../../../desktop/src/main/services/shared/utils";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { resolveProjectAdeDir } from "../../../../desktop/src/shared/adeDirNames";
import { adeDatabaseFingerprint } from "../projects/projectRoots";
import type { DeletedLaneSnapshot } from "../../../../desktop/src/shared/types/lanes";
import { branchNameFromLaneRef, localBranchNamesOfLaneRef } from "../../../../desktop/src/shared/laneBaseResolution";

type Logger = {
  info: (event: string, meta?: Record<string, unknown>) => void;
  warn: (event: string, meta?: Record<string, unknown>) => void;
};

const GIT_TIMEOUT_MS = 120_000;
const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const SHA = /^[0-9a-f]{40,64}$/;
const SNAPSHOT_MESSAGE = `${BRAND.NAME} backup of uncommitted work (never pushed)`;
const SNAPSHOT_IDENTITY: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: BRAND.NAME,
  GIT_AUTHOR_EMAIL: "backup@ade.invalid",
  GIT_COMMITTER_NAME: BRAND.NAME,
  GIT_COMMITTER_EMAIL: "backup@ade.invalid",
};
/** A read takes no index lock, so it never blocks an agent's own git. */
const READ_ENV: NodeJS.ProcessEnv = { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };

/** An entry of its own for work that no lane's backup carries. It comes back as a branch. */
const isBranchCopy = (laneId: string): boolean => laneId.startsWith(UNOWNED_BRANCH_ID_PREFIX) || laneId.startsWith(STAGED_VERSION_ID_PREFIX);

/** One lane the save backs up. */
export type BackupLane = {
  laneId: string;
  laneName: string | null;
  /** The lane's folder; with `folderGone`, the project's main folder. */
  worktreePath: string;
  /** The lane's folder is gone (Archive & Reclaim keeps the branch): the commits on `branch` and the files the reclaim set aside are all that is left to save. */
  folderGone?: boolean;
  /** The lane's own branch (its stored ref). Its folder may be on another one, or on none. */
  branch?: string | null;
  /** The folder is the project's own, which may sit below the top of its repository. */
  isProjectFolder?: boolean;
  /** The repository (`github.com/acme/web`), for the person's download. */
  projectKey: string | null;
  /** A branch no lane names, as just read: with a saved copy of the same commits, nothing more is read. */
  unowned?: Pick<UnownedBranch, "tip" | "ahead" | "offGithub">;
  /** A lane's staged version (`readStagedVersionCommit`), saved as this commit on `branch`. No such branch is here. */
  stagedCommit?: string;
};

/** What the save read of a lane: its fingerprint, and whether anything of it is off GitHub. */
export type LaneWorkRead = {
  fingerprint: string;
  clean: boolean;
  cwd: string;
  tip: string;
  workingTree: string;
  tipTree: string;
  branch: string | null;
  ahead: number;
  base: GithubBase;
  /** The folder's staged version, when neither its last commit nor its files hold it. */
  staged?: string | null;
};

export class LaneBackupRefused extends Error {
  constructor(message: string, readonly state: "failed" | "too_large") {
    super(message);
    this.name = "LaneBackupRefused";
  }
}

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv, maxOutputBytes?: number, stdin?: string): Promise<string> {
  const result = await runGit(args, { cwd, timeoutMs: GIT_TIMEOUT_MS, env: { ...READ_ENV, ...(env ?? {}) }, ...(maxOutputBytes ? { maxOutputBytes } : {}), ...(stdin != null ? { stdin } : {}) });
  if (result.exitCode !== 0 || result.timedOut) throw new Error((result.stderr || result.stdout || `git ${args[0]} failed`).trim().slice(0, 300));
  return result.stdout.trim();
}

async function resolveCommit(cwd: string, ref: string): Promise<string | null> {
  const result = await runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd, timeoutMs: 15_000, env: READ_ENV });
  const sha = result.exitCode === 0 ? result.stdout.trim() : "";
  return SHA.test(sha) ? sha : null;
}

/** True, false, or null when git can't say (an object is missing). */
async function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean | null> {
  const result = await runGit(["merge-base", "--is-ancestor", ancestor, descendant], { cwd, timeoutMs: 30_000, env: READ_ENV });
  return result.exitCode === 0 ? true : result.exitCode === 1 ? false : null;
}

/** A ref name from any id: lane ids may hold characters a ref can't. */
const refKey = (id: string): string => createHash("sha256").update(id, "utf8").digest("hex").slice(0, 32);

/**
 * What GitHub has now, as the base the backup leaves out: the commits its
 * branch heads point at (`ls-remote`), those this clone holds. Local
 * `origin/*` refs are not trusted: a branch deleted on GitHub (a squash
 * merge) leaves its ref here, and a backup built on it could not be restored.
 * When GitHub can't be reached, only its default branch counts and the base
 * is not `verified`: a save then keeps every backup and reports its lanes as
 * not saved, so no cleanup deletes the computer on a guess. `key` goes into
 * the fingerprint, so a change on GitHub makes the next save upload.
 */
export type GithubBase = { shas: string[]; key: string; verified: boolean };

export async function readGithubBase(cwd: string): Promise<GithubBase> {
  const listed = await runGitWithGithubAuthFallback(["ls-remote", "--heads", "origin"], { cwd, timeoutMs: 30_000, env: READ_ENV });
  let candidates: string[];
  const verified = listed.exitCode === 0 && !listed.timedOut;
  if (verified) {
    candidates = listed.stdout.split(/\r?\n/).map((line) => line.split(/\s+/)[0] ?? "").filter((sha) => SHA.test(sha));
  } else {
    const fallback = (await resolveCommit(cwd, "refs/remotes/origin/HEAD"))
      ?? (await resolveCommit(cwd, "refs/remotes/origin/main"))
      ?? (await resolveCommit(cwd, "refs/remotes/origin/master"));
    candidates = fallback ? [fallback] : [];
  }
  const unique = [...new Set(candidates)].sort();
  let held: string[] = [];
  if (unique.length) {
    // Held means here already: on a partial clone a missing head is not downloaded to answer.
    const checked = await runGit(["cat-file", "--batch-check"], { cwd, timeoutMs: 30_000, env: { ...READ_ENV, ...GIT_NO_LAZY_FETCH_ENV }, stdin: `${unique.join("\n")}\n` });
    held = checked.stdout.split("\n").map((line) => line.split(" ")).filter((parts) => parts[1] === "commit" && SHA.test(parts[0] ?? "")).map((parts) => parts[0]!);
  }
  return { shas: held, key: createHash("sha256").update(held.join("\n")).digest("hex"), verified };
}

/**
 * The backup saves the lane's files as they are. Changes inside a submodule
 * are not in them (the lane's tree records only the submodule's commit), so
 * the lane is refused (and its computer kept) rather than counted as saved.
 */
async function refuseSubmoduleWork(cwd: string): Promise<void> {
  if (!fs.existsSync(path.join(cwd, ".gitmodules"))) return;
  const status = await git(cwd, ["status", "--porcelain=v2", "--ignore-submodules=none"]);
  // Porcelain v2: `1|2|u <XY> <sub> ...`, where `<sub>` is `S<c><m><u>` for a submodule.
  const changed = status.split("\n").some((line) => {
    const sub = /^[12u] \S+ (S\S{3}) /.exec(line)?.[1];
    return sub != null && sub !== "S...";
  });
  if (changed) throw new LaneBackupRefused(CLOUD_BACKUP_SUBMODULE_SENTENCE, "failed");
}

/** `head` and the exclusions, for `rev-list --stdin`. */
const revsNotOnGithub = (head: string, base: GithubBase): string => `${[head, ...base.shas.map((sha) => `^${sha}`)].join("\n")}\n`;

async function countNotOnGithub(cwd: string, tip: string, base: GithubBase): Promise<number> {
  // The first commit DAEX makes in an empty project holds no work. The pack still carries it.
  if (tip === FIRST_COMMIT.oid) return 0;
  const ahead = Number.parseInt(await git(cwd, ["rev-list", "--count", "--stdin"], undefined, undefined, revsNotOnGithub(tip, base)), 10);
  if (!Number.isSafeInteger(ahead) || ahead < 0) throw new Error(`${BRAND.NAME} couldn't count this lane's commits.`);
  return ahead;
}

/** The bundle of a backup starts at a commit GitHub had. Without it there, no other computer can use the bundle. */
const startsOnGithub = async (cwd: string, backup: CloudLaneBackup, base: GithubBase): Promise<boolean> =>
  backup.baseSha === EMPTY_TREE_SHA || (await countNotOnGithub(cwd, backup.baseSha, base)) === 0;

async function precheckBackupUntrackedSize(cwd: string): Promise<void> {
  try {
    await precheckUntrackedSize(cwd);
  } catch (error) {
    if (error instanceof Error && error.message === HANDOFF_GIT_BUNDLE_TOO_LARGE_MESSAGE) {
      throw new LaneBackupRefused(CLOUD_BACKUP_TOO_LARGE_SENTENCE, "too_large");
    }
    throw error;
  }
}

/**
 * The lane's state for the backup: HEAD, the tree its working tree would
 * commit as (ignored files out), and the commits GitHub has in no branch
 * (`base`, from `readGithubBase`). `clean` when nothing of it is off GitHub.
 * Throws when git can't read it, or `LaneBackupRefused` (`too_large`) before
 * hashing when untracked files already exceed the precheck ceiling.
 */
async function readFolderWork(lane: BackupLane, githubBase: GithubBase): Promise<LaneWorkRead> {
  // A lane folder that lost its link to git sits inside the main checkout, and git would answer for that one.
  if (!lane.isProjectFolder && await git(lane.worktreePath, ["rev-parse", "--show-prefix"])) throw new LaneBackupRefused(FOLDER_NOT_A_WORKTREE_SENTENCE, "failed");
  const cwd = await git(lane.worktreePath, ["rev-parse", "--show-toplevel"]);
  // A main folder with no commit yet is read as if it were on the first one, which every computer can make. Its branch stays as it is.
  const tip = (await resolveCommit(cwd, "HEAD"))
    ?? (lane.isProjectFolder && await hasNoCommitYet(cwd) && await writeFirstCommit(cwd) ? FIRST_COMMIT.oid : null);
  if (!tip) throw new LaneBackupRefused(CLOUD_BACKUP_NO_COMMIT_SENTENCE, "failed");
  const [branchRead, tipTree, ahead] = await Promise.all([
    runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd, timeoutMs: 15_000, env: READ_ENV }),
    git(cwd, ["rev-parse", `${tip}^{tree}`]),
    countNotOnGithub(cwd, tip, githubBase),
    precheckBackupUntrackedSize(cwd),
  ]);
  const branch = branchRead.exitCode === 0 ? branchRead.stdout.trim() || null : null;
  const workingTree = await readHandoffWorkingTreeSha({ worktreePath: cwd, head: tip });
  await refuseSubmoduleWork(cwd);
  const staged = await readStagedVersionCommit({ worktreePath: cwd, head: tip });
  return { fingerprint: fingerprintOf(tip, workingTree, branch, githubBase), clean: ahead === 0 && workingTree === tipTree, cwd, tip, workingTree, tipTree, branch, ahead, base: githubBase, staged };
}

const fingerprintOf = (tip: string, workingTree: string, branch: string | null, base: GithubBase): string =>
  createHash("sha256").update(`ade.lane-backup.v2\0${tip}\0${workingTree}\0${branch ?? ""}\0${base.key}`).digest("hex");

/**
 * The same for a lane whose folder is gone: its branch's commits, read from
 * the project's main folder. Null when the branch is gone too: the computer
 * holds nothing of the lane then (`readUnsavedWork` counts it the same way).
 */
async function readBranchWork(cwd: string, laneRef: string, base: GithubBase): Promise<LaneWorkRead | null> {
  let branch = "";
  let tip: string | null = null;
  for (const name of localBranchNamesOfLaneRef(laneRef)) {
    tip = await resolveCommit(cwd, `refs/heads/${name}`);
    branch = name;
    if (tip) break;
    if (await hasLocalBranch(cwd, name)) throw new Error(`${BRAND.NAME} couldn't read this lane's branch.`);
  }
  return tip ? await readCommitWork(cwd, branch, tip, base) : null;
}

/** The commits up to `tip`, with no files on them. */
async function readCommitWork(cwd: string, branch: string, tip: string, base: GithubBase): Promise<LaneWorkRead> {
  const [tipTree, ahead] = await Promise.all([
    git(cwd, ["rev-parse", `${tip}^{tree}`]),
    countNotOnGithub(cwd, tip, base),
  ]);
  return { fingerprint: fingerprintOf(tip, tipTree, branch, base), clean: ahead === 0, cwd, tip, workingTree: tipTree, tipTree, branch, ahead, base };
}

const savedFilesOf = (cwd: string, save: DeletedLaneSnapshot): Promise<string> =>
  save.baseCommit ? readSavedTreeSha({ repoPath: cwd, commit: save.commit, base: save.baseCommit }) : git(cwd, ["rev-parse", `${save.commit}^{tree}`]);

/** The same for the files a reclaim set aside in git (`saveDeletedLaneSnapshot`, kind "freed") before it removed the folder. */
async function readSetAsideWork(cwd: string, save: DeletedLaneSnapshot & { baseCommit: string }, branch: string | null, base: GithubBase): Promise<LaneWorkRead> {
  const tip = save.baseCommit;
  const [workingTree, tipTree, ahead] = await Promise.all([
    savedFilesOf(cwd, save),
    git(cwd, ["rev-parse", `${tip}^{tree}`]),
    countNotOnGithub(cwd, tip, base),
  ]);
  return { fingerprint: fingerprintOf(tip, workingTree, branch, base), clean: ahead === 0 && workingTree === tipTree, cwd, tip, workingTree, tipTree, branch, ahead, base };
}

/**
 * All the computer holds of a lane: `read`, the work one backup can carry
 * (null when nothing is left here), `staged`, the staged version that gets a
 * backup of its own, and `leftOut`, why that is not everything.
 * A lane can hold work in three places: its folder, its own branch when the
 * folder is on something else, and the files a reclaim set aside. A backup
 * carries one line of commits with one set of files on it, so work in a
 * second place keeps the lane from counting as saved.
 */
async function readLane(lane: BackupLane, base: GithubBase): Promise<{ read: LaneWorkRead | null; staged: string | null; leftOut: string | null }> {
  if (lane.stagedCommit && lane.branch) return { read: await readCommitWork(lane.worktreePath, lane.branch, lane.stagedCommit, base), staged: null, leftOut: null };
  const folder = lane.folderGone ? null : await readFolderWork(lane, base);
  const cwd = folder?.cwd ?? lane.worktreePath;
  const onOwnBranch = folder?.branch != null && localBranchNamesOfLaneRef(lane.branch).includes(folder.branch);
  const branch = lane.branch && !onOwnBranch ? await readBranchWork(cwd, lane.branch, base) : null;
  const setAside = await listFreedLaneSaves(cwd, lane.laneId);
  let read = folder && !(folder.clean && branch && !branch.clean) ? folder : branch;
  const newest = setAside[0];
  const stagedOf = (save: DeletedLaneSnapshot): string | null => save.extraTips.find((tip) => tip.label === "staged")?.commit ?? null;
  const staged = lane.folderGone ? (newest ? stagedOf(newest) : null) : folder?.staged ?? null;
  if (lane.folderGone && newest?.baseCommit && (!branch || branch.tip === newest.baseCommit)) {
    read = await readSetAsideWork(cwd, { ...newest, baseCommit: newest.baseCommit }, branch?.branch ?? newest.branchName, base);
  }
  const carries = async (commit: string): Promise<boolean> =>
    (read != null && (await isAncestor(cwd, commit, read.tip)) === true) || (await countNotOnGithub(cwd, commit, base)) === 0;
  if (branch && read !== branch && !(await carries(branch.tip))) {
    const defaultHead = await resolveCommit(cwd, "refs/remotes/origin/HEAD");
    // A squash-merged branch that GitHub deleted: its changes are in the default branch GitHub has now.
    const merged = defaultHead != null && (await countNotOnGithub(cwd, defaultHead, base)) === 0 && (await changesAlreadyIn(cwd, defaultHead, branch.tip, GIT_TIMEOUT_MS));
    if (!merged) return { read, staged, leftOut: WORK_ON_TWO_BRANCHES_SENTENCE };
  }
  for (const save of setAside) {
    const files = save.uncommitted && (await savedFilesOf(cwd, save)) !== read?.workingTree;
    const otherStaged = stagedOf(save) ?? staged;
    if (files || otherStaged !== staged || (save.baseCommit && !(await carries(save.baseCommit)))) return { read, staged, leftOut: FILES_SET_ASIDE_SENTENCE };
  }
  return { read, staged, leftOut: null };
}

export type LaneBackupPack = { bundle: Buffer; patch: Buffer; facts: CloudLaneBackupFacts };

/**
 * The lane's backup: the bundle and the patch. Throws `LaneBackupRefused`
 * when it can't be saved (too large, an LFS file, a submodule change).
 * Every temporary ref and file is gone when it returns.
 */
export async function packLaneBackup(lane: BackupLane, read: LaneWorkRead): Promise<LaneBackupPack> {
  const { cwd, tip } = read;
  const snapshot = read.workingTree === read.tipTree
    ? null
    : await git(cwd, ["commit-tree", read.workingTree, "-p", tip, "-m", SNAPSHOT_MESSAGE], SNAPSHOT_IDENTITY);
  let files = 0;
  try {
    files = (await refuseUnportablePaths(cwd, tip, snapshot, read.base.shas)).length;
  } catch (error) {
    throw new LaneBackupRefused(`${error instanceof Error ? error.message : String(error)} ${CLOUD_BACKUP_UNTIL_THEN_SUFFIX}`, "failed");
  }
  const head = snapshot ?? tip;
  // The commits only this lane has, and the GitHub commits they build on (the bundle's prerequisites).
  const listed = (await git(cwd, ["rev-list", "--topo-order", "--reverse", "--boundary", "--stdin"], undefined, 64 * 1024 * 1024, revsNotOnGithub(head, read.base))).split("\n").filter(Boolean);
  const unpushed = listed.filter((line) => !line.startsWith("-"));
  const prerequisites = listed.filter((line) => line.startsWith("-")).map((line) => line.slice(1));
  // The patch starts at the last commit GitHub has: the parent of the oldest commit only this lane has.
  const oldest = unpushed[0];
  if (!oldest) throw new Error(`${BRAND.NAME} found nothing to save after all.`);
  const baseSha = (await resolveCommit(cwd, `${oldest}^`)) ?? EMPTY_TREE_SHA;
  const ref = `refs/ade-backup/${refKey(lane.laneId)}/head`;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-backup-"));
  try {
    await git(cwd, ["update-ref", ref, head]);
    const bundlePath = path.join(tempDir, "lane.bundle");
    const patchPath = path.join(tempDir, "lane.patch");
    // Leaving out what the prerequisites reach is leaving out all GitHub has: every path from the lane's work into it passes one of them.
    // Both `bundle create` and `diff --binary` are read-only against the same committed ref and base, so run them concurrently.
    // Settle both before `finally` deletes the temp ref and directory so a failure in one never races the other's cleanup.
    const settled = await Promise.allSettled([
      git(cwd, ["bundle", "create", "--quiet", bundlePath, ref, ...(prerequisites.length ? ["--not", ...prerequisites] : [])]),
      // To a file: a text file that isn't UTF-8 must keep its bytes.
      git(cwd, ["-c", "core.quotePath=false", "diff", "--binary", "--full-index", "--no-color", "--no-ext-diff", `--output=${patchPath}`, baseSha, head]),
    ]);
    const failed = settled.find((item): item is PromiseRejectedResult => item.status === "rejected");
    if (failed) throw failed.reason;
    const bundleBytes = fs.statSync(bundlePath).size;
    const patchBytes = fs.existsSync(patchPath) ? fs.statSync(patchPath).size : 0;
    if (bundleBytes + patchBytes > CLOUD_BACKUP_MAX_BYTES) throw new LaneBackupRefused(CLOUD_BACKUP_TOO_LARGE_SENTENCE, "too_large");
    return {
      bundle: fs.readFileSync(bundlePath),
      patch: patchBytes ? fs.readFileSync(patchPath) : Buffer.alloc(0),
      facts: {
        branchRef: read.branch,
        laneName: lane.laneName,
        projectKey: lane.projectKey,
        headSha: tip,
        snapshotSha: snapshot,
        baseSha,
        commits: read.ahead,
        files,
      },
    };
  } finally {
    await runGit(["update-ref", "-d", ref], { cwd, timeoutMs: 15_000 });
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function partsOf(bytes: Buffer, partBytes: number): Buffer[] {
  const parts: Buffer[] = [];
  for (let start = 0; start < bytes.byteLength; start += partBytes) parts.push(bytes.subarray(start, Math.min(bytes.byteLength, start + partBytes)));
  return parts;
}

const BACKUP_PART_CONCURRENCY = 4;

/** Downloads numbered backup bundle parts with bounded concurrency, preserving part order. */
async function readBackupBundleParts(
  api: Pick<CloudApiClient, "readLaneBackupPart">,
  machineKey: string,
  laneId: string,
  bundleParts: number,
): Promise<Buffer> {
  if (bundleParts <= 0) return Buffer.alloc(0);
  const partNums = Array.from({ length: bundleParts }, (_, i) => i + 1);
  const chunks = new Array<Buffer>(bundleParts);
  await runWithConcurrency(partNums, BACKUP_PART_CONCURRENCY, async (part, index) => {
    chunks[index] = Buffer.from(await api.readLaneBackupPart(machineKey, laneId, "bundle", part));
  });
  return Buffer.concat(chunks);
}

/** Uploads one lane's backup; the server replaces the old one only at the commit. */
export async function uploadLaneBackup(api: CloudApiClient, args: { machineKey: string; instanceId: string; laneId: string; fingerprint: string; pack: LaneBackupPack }): Promise<CloudLaneBackup> {
  const { machineKey, instanceId, laneId, pack } = args;
  const started = await api.startLaneBackup(machineKey, laneId, {
    instanceId,
    fingerprint: args.fingerprint,
    bundleBytes: pack.bundle.byteLength,
    patchBytes: pack.patch.byteLength,
    facts: pack.facts,
  });
  const bundleParts = partsOf(pack.bundle, started.partBytes);
  const patchParts = partsOf(pack.patch, started.partBytes);
  const tasks: Array<{ kind: "bundle" | "patch"; part: number; bytes: Buffer }> = [
    ...bundleParts.map((bytes, index) => ({ kind: "bundle" as const, part: index + 1, bytes })),
    ...patchParts.map((bytes, index) => ({ kind: "patch" as const, part: index + 1, bytes })),
  ];
  await runWithConcurrency(tasks, BACKUP_PART_CONCURRENCY, async (task) => {
    await api.putLaneBackupPart(machineKey, laneId, started.uploadId, task.kind, task.part, instanceId, task.bytes);
  });
  return await api.commitLaneBackup(machineKey, laneId, started.uploadId, { instanceId, bundleParts: bundleParts.length, patchParts: patchParts.length });
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A server refusal at the caps, as the lane's state; null for any other error. */
function capRefusal(error: unknown): CloudBackupLaneReport["state"] | null {
  return error instanceof CloudApiError && error.status === 413 ? "too_large" : null;
}

const FOLDER_NOT_A_WORKTREE_SENTENCE = `This lane's folder is no longer a Git checkout of its own. Copy what you need out of it, then delete the lane. ${CLOUD_BACKUP_UNTIL_THEN_SUFFIX}`;
const WORK_ON_TWO_BRANCHES_SENTENCE = `This lane's folder is not on the lane's branch, and both have work that isn't on GitHub. Push the branch, or switch the folder back to it. ${CLOUD_BACKUP_UNTIL_THEN_SUFFIX}`;
const FILES_SET_ASIDE_SENTENCE = `${BRAND.NAME} set files of this lane aside when it freed the lane's space. Restore or remove them in Recently deleted. ${CLOUD_BACKUP_UNTIL_THEN_SUFFIX}`;
const ONLY_COPY_SENTENCE = `The saved copy of this lane is the only one of commits on another branch here, so ${BRAND.NAME} kept it and didn't replace it. It saves both at a later rest.`;
const FOLDER_GONE_FILES_SAVED_SENTENCE = `This lane's folder is gone, and its saved copy holds files that were never committed. Push the lane's branch to keep both. ${CLOUD_BACKUP_UNTIL_THEN_SUFFIX}`;

/** Between the two tries of a call that failed for the moment. */
const RETRY_PAUSE_MS = 2_000;

/** The server lists at most this many of a computer's backups, the newest first. */
const LISTED_BACKUPS_MAX = 200;

/** A refusal that a second try would only repeat. */
const isFinal = (error: unknown): boolean =>
  error instanceof LaneBackupRefused
  || (error instanceof CloudApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429);

export type LaneBackupRunDeps = {
  api: CloudApiClient;
  instanceId: string;
  machineKey: string;
  logger: Logger;
  /**
   * Every lane on the computer; `complete` false when a project couldn't be read.
   * `missing`: lanes with no folder on disk and no branch known; their backups stay.
   */
  lanes: () => Promise<LaneList>;
  /** False once the time is up or someone used the computer: the rest waits for the next save. */
  mayGoOn: () => boolean;
  retryPauseMs?: number;
};

type LaneList = {
  complete: boolean;
  lanes: BackupLane[];
  missing?: string[];
  /** Each project's main folder and the stored ref of every lane it has: its other local branches are saved too. */
  projects?: Array<{ rootPath: string; projectKey: string | null; laneRefs: Array<string | null> }>;
};

/**
 * One backup round over every branch no lane names and every lane, then the
 * report. An entry the round could not finish counts as not saved, so the
 * report is current only when every one is clean or saved.
 */
export async function runLaneBackups(deps: LaneBackupRunDeps): Promise<CloudBackupSaveSummary> {
  const { api, instanceId, machineKey, logger } = deps;
  const reportId = randomUUID().replace(/-/g, "");
  const summary: CloudBackupSaveSummary = { reportId: null, state: "failed", saved: 0, unchanged: 0, clean: 0, failed: 0 };
  const pause = () => new Promise<void>((resolve) => setTimeout(resolve, deps.retryPauseMs ?? RETRY_PAUSE_MS));
  // A computer that rests is not woken to save again: a network that drops for a moment must not leave its lanes unsaved for days.
  const twice = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      if (isFinal(error) || !deps.mayGoOn()) throw error;
      await pause();
      return await call();
    }
  };
  let listed: LaneList;
  let held: CloudLaneBackup[];
  try {
    // This computer's backups and the ones it restored: the prune and the "unchanged" check need all of them.
    [listed, held] = await Promise.all([deps.lanes(), twice(() => api.laneBackups(null, machineKey))]);
  } catch (error) {
    logger.warn("cloud.lane_backup_read_failed", { error: errorText(error) });
    return summary;
  }
  const own = new Map<string, CloudLaneBackup>();
  /** The backups of other computers that this one restored, by lane. */
  const restoredHere = new Map<string, CloudLaneBackup[]>();
  const note = (entry: CloudLaneBackup): void => {
    if (entry.machineKey === machineKey) own.set(entry.laneId, entry);
    else if (entry.restoredByMachineKey === machineKey) restoredHere.set(entry.laneId, [...(restoredHere.get(entry.laneId) ?? []), entry]);
  };
  held.forEach(note);
  const asked = new Set<string>();
  /** A full list may have left out some of what the server holds of a lane, so the lane is asked for on its own, once. */
  const readAllOf = async (laneId: string): Promise<void> => {
    if (held.length < LISTED_BACKUPS_MAX || asked.has(laneId)) return;
    const all = (await twice(() => api.laneBackups(laneId))).filter((entry) => entry.laneId === laneId);
    asked.add(laneId);
    own.delete(laneId);
    restoredHere.delete(laneId);
    all.forEach(note);
  };
  const ownOf = async (laneId: string): Promise<CloudLaneBackup | undefined> => {
    if (!own.has(laneId)) await readAllOf(laneId);
    return own.get(laneId);
  };
  const reports: CloudBackupLaneReport[] = [];
  let complete = listed.complete;
  const commonDirs = new Map<string, Promise<string>>();
  const commonDirOf = (folder: string): Promise<string> => {
    let common = commonDirs.get(folder);
    if (!common) commonDirs.set(folder, common = git(folder, ["rev-parse", "--git-common-dir"]).then((dir) => path.resolve(folder, dir)));
    return common;
  };
  // One look at GitHub per repository: lanes that are worktrees of one clone share it.
  const bases = new Map<string, Promise<GithubBase>>();
  const baseOf = async (worktreePath: string): Promise<GithubBase> => {
    const common = await commonDirOf(worktreePath);
    let base = bases.get(common);
    if (!base) {
      base = readGithubBase(worktreePath).then(async (read) => {
        if (read.verified || !deps.mayGoOn()) return read;
        await pause();
        return await readGithubBase(worktreePath);
      });
      bases.set(common, base);
    }
    return await base;
  };
  // The branches no lane names come first: a lane that left one may hold its only copy.
  const branches: BackupLane[] = [];
  /** Local branches with nothing on them that is only here, by repository; none for one that couldn't be read. */
  const settled = new Map<string, (name: string) => boolean>();
  for (const project of listed.projects ?? []) {
    try {
      const base = await baseOf(project.rootPath);
      // GitHub didn't answer: nothing can say what a branch holds. The lanes say why, and every copy of a local branch stays.
      if (!base.verified) throw new Error(CLOUD_BACKUP_GITHUB_UNREACHABLE_SENTENCE);
      const found = await readUnownedBranches({ cwd: project.rootPath, laneRefs: project.laneRefs, onGithub: base.shas });
      const atRisk = new Set([...found.map(({ name }) => name), ...project.laneRefs.flatMap((ref) => localBranchNamesOfLaneRef(ref))]);
      settled.set(await commonDirOf(project.rootPath), (name) => !atRisk.has(name));
      for (const { name, ...unowned } of found) {
        branches.push({ laneId: unownedBranchId(project.rootPath, name), laneName: name, worktreePath: project.rootPath, folderGone: true, branch: `refs/heads/${name}`, projectKey: project.projectKey, unowned });
      }
    } catch (error) {
      complete = false;
      logger.warn("cloud.lane_backup_branches_unread", { error: errorText(error).slice(0, 200) });
    }
  }
  /** The commits the server has from this round's entries, by repository. */
  const savedTips = new Map<string, string[]>();
  const noteSaved = async (folder: string, tip: string): Promise<void> => {
    const common = await commonDirOf(folder);
    savedTips.set(common, [...(savedTips.get(common) ?? []), tip]);
  };
  const folders = listed.projects?.map((project) => project.rootPath) ?? listed.lanes.map((lane) => lane.worktreePath);
  /**
   * Whether a save of `lane` at `tip` would replace the only copy of commits
   * that a local branch still has: GitHub lacks them, and neither this save
   * nor an entry saved in this round holds them. True when git can't say.
   */
  const replacesOnlyCopy = async (lane: BackupLane, tip: string): Promise<boolean> => {
    await readAllOf(lane.laneId);
    const backup = own.get(lane.laneId);
    const copies = [...(backup ? [backup] : []), ...(restoredHere.get(lane.laneId) ?? [])];
    if (copies.length === 0) return false;
    try {
      const seen = new Set<string>();
      for (const cwd of [...folders, lane.worktreePath]) {
        // Another project's folder that git can't read keeps the round incomplete already; it does not stop this save.
        const common = cwd === lane.worktreePath ? await commonDirOf(cwd) : await commonDirOf(cwd).catch(() => null);
        if (!common || seen.has(common)) continue;
        seen.add(common);
        const types = (await git(cwd, ["cat-file", "--batch-check=%(objecttype)"], GIT_NO_LAZY_FETCH_ENV, undefined, `${copies.map((copy) => copy.headSha).join("\n")}\n`)).split("\n");
        const heads = copies.filter((_, index) => types[index] === "commit").map((copy) => copy.headSha);
        if (heads.length === 0) continue;
        const base = await baseOf(cwd);
        if (!base.verified) return true;
        const kept = [...base.shas, ...(savedTips.get(common) ?? []), ...(await commonDirOf(lane.worktreePath) === common ? [tip] : [])].map((sha) => `^${sha}`);
        const only = async (tips: string[]): Promise<string[]> =>
          tips.length ? (await git(cwd, ["rev-list", "--stdin"], undefined, 64 * 1024 * 1024, `${[...tips, ...kept].join("\n")}\n`)).split("\n").filter((sha) => sha && sha !== FIRST_COMMIT.oid) : [];
        const lost = new Set(await only(heads));
        if (lost.size === 0) continue;
        const local = (await git(cwd, ["for-each-ref", "--format=%(objectname) %(refname:lstrip=2)", "refs/heads"], GIT_NO_LAZY_FETCH_ENV)).split("\n").filter(Boolean);
        const atRisk = local.filter((line) => settled.get(common)?.(line.slice(line.indexOf(" ") + 1)) !== true).map((line) => line.slice(0, line.indexOf(" ")));
        if ((await only(atRisk)).some((sha) => lost.has(sha))) return true;
      }
      return false;
    } catch (error) {
      logger.warn("cloud.lane_backup_copy_check_failed", { laneId: lane.laneId, error: errorText(error).slice(0, 200) });
      return true;
    }
  };
  const fail = (lane: BackupLane, report: CloudBackupLaneReport, error: unknown): void => {
    if (error instanceof LaneBackupRefused) {
      report.state = error.state;
      report.reason = error.message;
    } else {
      const capped = capRefusal(error);
      report.state = capped ?? "failed";
      report.reason = capped && error instanceof Error ? error.message : `${BRAND.NAME} couldn't save this lane's work: ${errorText(error).replace(/[.\s]+$/, "")}.`.slice(0, 300);
    }
    summary.failed += 1;
    logger.warn("cloud.lane_backup_failed", { laneId: lane.laneId, state: report.state, error: errorText(error).slice(0, 200) });
  };
  /** Clean lanes with backups to delete, once everything of this round is saved. */
  const leaving: Array<{ lane: BackupLane; report: CloudBackupLaneReport }> = [];
  const reportOf = (lane: BackupLane): CloudBackupLaneReport => ({ laneId: lane.laneId, laneName: lane.laneName, state: "failed" });
  type QueueEntry = { lane: BackupLane; report: CloudBackupLaneReport; again?: true };
  const queue: QueueEntry[] = [...branches, ...listed.lanes].map((lane) => ({ lane, report: reportOf(lane) }));
  // The lanes' own lines first: the reasons a person sees are the first few.
  reports.push(...queue.slice(branches.length).map(({ report }) => report), ...queue.slice(0, branches.length).map(({ report }) => report));
  /** Lanes read in this round that have no staged version of their own any more. */
  const noStaged = new Set<string>();
  const stagedReports = new Map<string, CloudBackupLaneReport>();
  /** Saves a lane's staged version as an entry of its own, once a round. False when it couldn't. */
  const saveStaged = async (lane: BackupLane, branch: string | null, commit: string): Promise<boolean> => {
    const laneId = stagedVersionId(lane.laneId);
    let report = stagedReports.get(laneId);
    if (!report) {
      const entry: BackupLane = {
        laneId, laneName: `${lane.laneName ?? "Lane"} (staged version)`, worktreePath: lane.worktreePath, folderGone: true, branch: stagedBranchName(branch),
        projectKey: lane.projectKey, stagedCommit: commit,
      };
      report = reportOf(entry);
      stagedReports.set(laneId, report);
      reports.push(report);
      await saveEntry({ lane: entry, report, again: true });
    }
    return report.state !== "failed" && report.state !== "too_large";
  };
  const saveEntry = async (entry: QueueEntry): Promise<void> => {
    const { lane, report } = entry;
    if (!deps.mayGoOn()) {
      report.reason = CLOUD_BACKUP_SAVE_STOPPED_SENTENCE;
      complete = false;
      return;
    }
    try {
      const backup = await ownOf(lane.laneId);
      if (lane.unowned && backup && backup.headSha === lane.unowned.tip && lane.unowned.ahead <= backup.commits && !lane.unowned.offGithub(backup.baseSha)) {
        await noteSaved(lane.worktreePath, backup.headSha);
        report.state = "unchanged";
        report.fingerprint = backup.fingerprint;
        summary.unchanged += 1;
        return;
      }
      const base = await baseOf(lane.worktreePath);
      const { read, staged, leftOut: otherWork } = await readLane(lane, base);
      if (!staged && !lane.folderGone) noStaged.add(stagedVersionId(lane.laneId));
      const stagedSaved = !staged || (base.verified && await saveStaged(lane, read?.branch ?? localBranchNamesOfLaneRef(lane.branch)[0] ?? null, staged));
      const leftOut = stagedSaved ? otherWork : otherWork ?? CLOUD_BACKUP_STAGED_ONLY_SENTENCE;
      const counted = (state: "saved" | "unchanged" | "clean", fingerprint?: string): void => {
        // The rest of the lane's work is only here: what could be saved is, and the lane still isn't.
        if (leftOut) throw new LaneBackupRefused(leftOut, "failed");
        report.state = state;
        if (fingerprint) report.fingerprint = fingerprint;
        summary[state] += 1;
      };
      // The backup of a lane whose folder is gone, with no files of it set aside here, may be the only copy of them.
      const onlyBranchLeft = lane.folderGone === true && (!read || read.workingTree === read.tipTree);
      // It stays while the branch has nothing it lacks. Commits GitHub dropped since are something it lacks.
      if (onlyBranchLeft && backup && (!read || read.clean || (read.tip === backup.headSha && read.ahead <= backup.commits && await startsOnGithub(read.cwd, backup, base)))) {
        if (read) await noteSaved(lane.worktreePath, backup.headSha);
        counted("unchanged", backup.fingerprint);
        return;
      }
      if (!read) {
        counted("clean");
        return;
      }
      // GitHub didn't answer: nothing here can say what it holds, so every backup stays and the lane is not saved.
      if (!base.verified) throw new LaneBackupRefused(CLOUD_BACKUP_GITHUB_UNREACHABLE_SENTENCE, "failed");
      if (backup?.fingerprint === read.fingerprint) {
        await noteSaved(lane.worktreePath, backup.headSha);
        counted("unchanged", backup.fingerprint);
        return;
      }
      // A save of the branch alone would replace the only copy of files that were never committed.
      if (onlyBranchLeft && backup?.snapshotSha) throw new LaneBackupRefused(FOLDER_GONE_FILES_SAVED_SENTENCE, "failed");
      if (read.clean) {
        // All on GitHub: its backup, and any backup of the lane it restored, go at the end of a round that saved
        // everything. After any other round they stay, and a restore can bring back edits the person undid:
        // that is better than the loss of an only copy.
        counted("clean");
        if (!lane.folderGone && (backup || restoredHere.has(lane.laneId))) leaving.push({ lane, report });
        return;
      }
      // The server lets go of the copies this one replaces. Two branches that swapped names would wait for each other
      // for good: at its second try a branch goes on. Its old commits are still here, and their own entry follows,
      // unless something couldn't be saved in this round: then that entry may be the one.
      if (!(entry.again && lane.unowned && summary.failed === 0) && await replacesOnlyCopy(lane, read.tip)) {
        if (entry.again) throw new LaneBackupRefused(leftOut ?? ONLY_COPY_SENTENCE, "failed");
        // A lane further on may save those commits: once more after the others.
        queue.push({ ...entry, again: true });
        return;
      }
      const pack = await packLaneBackup(lane, read);
      await twice(() => uploadLaneBackup(api, { machineKey, instanceId, laneId: lane.laneId, fingerprint: read.fingerprint, pack }));
      await noteSaved(lane.worktreePath, read.tip);
      counted("saved", read.fingerprint);
    } catch (error) {
      fail(lane, report, error);
    }
  };
  for (const entry of queue) await saveEntry(entry);
  // A lane with neither a folder nor a known branch is saved only by the backup it has; without one, the report isn't current.
  for (const laneId of listed.missing ?? []) {
    const backup = await ownOf(laneId).catch((error: unknown) => {
      logger.warn("cloud.lane_backup_read_failed", { laneId, error: errorText(error) });
      return undefined;
    });
    reports.push(backup
      ? { laneId, state: "unchanged", fingerprint: backup.fingerprint }
      : { laneId, state: "failed", reason: CLOUD_BACKUP_MISSING_FOLDER_SENTENCE });
    if (backup) summary.unchanged += 1;
    else summary.failed += 1;
  }
  // Backups go only in a round that read everything and saved all it found: each local commit is then on GitHub
  // or in a backup of this round. In any other round, one of these may be the only copy.
  const allSaved = complete && summary.failed === 0;
  for (const { lane, report } of allSaved ? leaving : []) {
    try {
      await twice(() => api.deleteLaneBackup(machineKey, lane.laneId, instanceId));
    } catch (error) {
      summary.clean -= 1;
      fail(lane, report, error);
    }
  }
  // A lane gone from a complete list was deleted on the computer: its backup goes too.
  // A lane ADE still has with its folder missing is not deleted: its backup may be the only copy.
  // A branch that is no longer listed was deleted or is on GitHub now: so do the copies this computer restored it from.
  if (allSaved) {
    const lanesHere = [...queue.map(({ lane }) => lane.laneId), ...(listed.missing ?? [])];
    // A lane's staged version stays too, until the lane was read without one.
    const here = new Set([...lanesHere, ...lanesHere.map(stagedVersionId).filter((id) => !noStaged.has(id))]);
    for (const laneId of new Set([...own.keys(), ...[...restoredHere.keys()].filter(isBranchCopy)])) {
      // With a lane's folder gone, its project's may be too, and then nobody could list the branches.
      if (here.has(laneId) || (isBranchCopy(laneId) && listed.missing?.length)) continue;
      await twice(() => api.deleteLaneBackup(machineKey, laneId, instanceId)).catch((error: unknown) => {
        logger.warn("cloud.lane_backup_prune_failed", { laneId, error: errorText(error) });
      });
    }
  }
  // The server refuses a longer list whole. A branch the server has a copy of needs no line in it, then a clean lane.
  const isSaved = (report: CloudBackupLaneReport): boolean => report.state === "saved" || report.state === "unchanged";
  let named = reports;
  if (named.length > CLOUD_BACKUP_MAX_REPORT_LANES) named = named.filter((report) => !isBranchCopy(report.laneId) || !isSaved(report));
  if (named.length > CLOUD_BACKUP_MAX_REPORT_LANES) named = named.filter((report) => report.state !== "clean");
  const lanes = named.length <= CLOUD_BACKUP_MAX_REPORT_LANES ? named : [
    { laneId: "too-many", state: "failed" as const, reason: `This computer has ${named.length} lanes and branches with work to name, and ${BRAND.NAME} can name ${CLOUD_BACKUP_MAX_REPORT_LANES}. Push or delete the ones you don't need.` },
    ...named.slice(0, CLOUD_BACKUP_MAX_REPORT_LANES - 1),
  ];
  try {
    const answer = await twice(() => api.reportLaneBackups({ instanceId, reportId, complete: complete && lanes === named, lanes }));
    if (answer) {
      summary.reportId = reportId;
      summary.state = answer.state;
    }
  } catch (error) {
    logger.warn("cloud.lane_backup_report_failed", { error: errorText(error) });
  }
  logger.info("cloud.lane_backups", { ...summary, lanes: reports.length, complete });
  return summary;
}

export type LaneRestoreOutcome =
  | "none"
  | "applied"
  | "already_here"
  | "kept_newer_local_work"
  | "kept_branch_differs"
  | "failed";

/**
 * When a lane starts on this computer: the newest backup of the same lane
 * from another machine, applied when the lane lacks its work. Never over
 * newer local work: uncommitted changes the backup doesn't hold, commits past
 * the backup, or a branch that went another way leave the lane as it is (the
 * backup stays). A backup the lane holds now is marked restored, so it goes
 * once the lane's work is on GitHub or a newer backup replaces it.
 */
export async function restoreLaneBackupIfNeeded(args: {
  api: CloudApiClient;
  /** The cloud computer that restores; null on the person's own machine, which marks nothing (the move's forget clears the backup). */
  instanceId: string | null;
  machineKey: string;
  laneId: string;
  worktreePath: string;
  projectRoot: string;
  logger: Logger;
}): Promise<LaneRestoreOutcome> {
  const { api, laneId, logger } = args;
  const backups = (await api.laneBackups(laneId)).filter((entry) => entry.laneId === laneId && entry.machineKey !== args.machineKey);
  const backup = backups.sort((a, b) => b.savedAt - a.savedAt)[0];
  if (!backup) return "none";
  const tip = backup.headSha;
  const snapshot = backup.snapshotSha;
  const head = snapshot ?? tip;
  const markRestored = async () => {
    if (!args.instanceId) return;
    await api.markLaneBackupRestored(backup.machineKey, laneId, args.instanceId, backup.fingerprint).catch((error: unknown) => {
      logger.warn("cloud.lane_restore_mark_failed", { laneId, error: errorText(error) });
    });
  };
  const cwd = args.worktreePath;
  const branchRead = await runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd, timeoutMs: 15_000, env: READ_ENV });
  const branch = branchRead.exitCode === 0 ? branchRead.stdout.trim() : "";
  if (!backup.branchRef || branch !== backup.branchRef) {
    logger.info("cloud.lane_restore_skipped", { laneId, why: "branch" });
    return "kept_branch_differs";
  }
  // Every part, checked against the size the server committed.
  const content = await readBackupBundleParts(api, backup.machineKey, laneId, backup.bundleParts);
  if (content.byteLength !== backup.bundleBytes) throw new Error("This lane's saved work arrived damaged.");
  // Saved from a project that started with no commit, for a copy that has none yet.
  const current = (await resolveCommit(cwd, "HEAD")) ?? (await hasNoCommitYet(cwd) ? await startBranchAtFirstCommit(cwd, branch) : null);
  if (!current) return "failed";
  const dirty = Boolean(await git(cwd, ["status", "--porcelain=v1"]));
  // The objects first, so the checks below can read them (`applyHandoffGitBundle` fetches again from the same file).
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-restore-"));
  const tempRef = `refs/ade-restore/${refKey(laneId)}/head`;
  try {
    const bundlePath = path.join(tempDir, "lane.bundle");
    fs.writeFileSync(bundlePath, content);
    if (!(await ensureBundleBase({ cwd, bundlePath, content }))) {
      throw new Error("This computer can't get the commits the lane's saved work builds on from GitHub.");
    }
    const heads = (await git(cwd, ["bundle", "list-heads", bundlePath])).split("\n").map((line) => line.trim().split(/\s+/)).filter((parts) => parts.length === 2);
    if (heads.length !== 1 || heads[0]![0] !== head) throw new Error("This lane's saved work doesn't match its record.");
    await git(cwd, ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", bundlePath, `+${heads[0]![1]}:${tempRef}`]);
    const tipInLane = current === tip || (await isAncestor(cwd, tip, current)) === true;
    if (tipInLane) {
      if (snapshot === null) {
        await markRestored();
        return "already_here";
      }
      if (current === tip) {
        const worktreeTree = await readHandoffWorkingTreeSha({ worktreePath: cwd });
        if (worktreeTree === await git(cwd, ["rev-parse", `${snapshot}^{tree}`])) {
          await markRestored();
          return "already_here";
        }
        if (dirty) return "kept_newer_local_work";
      } else {
        // The lane went on past the backup's commits: its own work is newer.
        return "kept_newer_local_work";
      }
    } else if ((await isAncestor(cwd, current, tip)) !== true) {
      logger.info("cloud.lane_restore_skipped", { laneId, why: "diverged" });
      return "kept_branch_differs";
    } else if (dirty) {
      return "kept_newer_local_work";
    }
    await applyHandoffGitBundle({
      projectRoot: args.projectRoot,
      handoffId: `lane-backup-${laneId}`,
      branchRef: branch,
      bundle: {
        contentBase64: content.toString("base64"),
        bytes: content.byteLength,
        branchHeadSha: tip,
        snapshotSha: snapshot,
        unpushedCommitCount: backup.commits,
        changedFileCount: backup.files,
      },
      target: { kind: "existing_worktree", worktreePath: cwd },
    });
    // A backup marked restored goes once the lane reads clean, so only one that is all here is marked.
    const arrived = snapshot === null || (await readHandoffWorkingTreeSha({ worktreePath: cwd })) === await git(cwd, ["rev-parse", `${snapshot}^{tree}`]);
    if (arrived) await markRestored();
    else logger.warn("cloud.lane_restore_incomplete", { laneId });
    logger.info("cloud.lane_restored", { laneId, commits: backup.commits, files: backup.files, arrived });
    return "applied";
  } finally {
    await runGit(["update-ref", "-d", tempRef], { cwd, timeoutMs: 15_000 });
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

type LaneListRuntime = {
  projectRoot: string;
  laneService: { list: (args: { includeArchived: boolean; includeStatus: boolean }) => Promise<Array<{ id: string; name: string; worktreePath: string; branchRef: string }>> };
};

type CachedLane = { laneId: string; laneName: string | null; worktreePath: string; branch: string | null };
/** `stamp`: the project's database as it was before the read; null when it was still being written. */
type LaneCache = { v: 2; projects: Record<string, { stamp: string | null; lanes: CachedLane[] }> };

/** A folder that can't be read counts as there: its lane then fails, and is not taken for its branch alone. */
function surelyGone(folder: string): boolean {
  try {
    return !pathEntryExists(folder);
  } catch {
    return false;
  }
}

/**
 * The lanes of every project on the computer, for the backup. A project
 * whose runtime is open is read from it, and the list is kept in a file; a
 * project not open since the brain started is read from that file while its
 * database is as it was then, and opened when it changed (a lane made after
 * the last save, then a new brain) or when the file doesn't know it. A
 * project that can't be read makes the list incomplete, so the report is not
 * current. A lane whose folder is gone is listed by its branch.
 */
export function createBackupLaneLister(deps: {
  cachePath: string;
  projects: () => Array<{ projectId: string; rootPath: string; booted: () => Promise<LaneListRuntime | null>; open: () => Promise<LaneListRuntime> }>;
  projectKey: (projectRoot: string) => string | null;
  logger: Logger;
}): () => Promise<LaneList> {
  const readCache = (): LaneCache => {
    try {
      const parsed = JSON.parse(fs.readFileSync(deps.cachePath, "utf8")) as Partial<LaneCache>;
      if (parsed?.v === 2 && parsed.projects && typeof parsed.projects === "object") return { v: 2, projects: parsed.projects };
    } catch {
      // Missing or unreadable: every project is opened once.
    }
    return { v: 2, projects: {} };
  };
  const writeCache = (cache: LaneCache): void => {
    try {
      fs.mkdirSync(path.dirname(deps.cachePath), { recursive: true });
      const temp = `${deps.cachePath}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(cache), { mode: 0o600 });
      fs.renameSync(temp, deps.cachePath);
    } catch (error) {
      deps.logger.warn("cloud.lane_backup_cache_write_failed", { error: errorText(error) });
    }
  };
  return async () => {
    const cache = readCache();
    const next: LaneCache = { v: 2, projects: {} };
    const lanes: BackupLane[] = [];
    const missing: string[] = [];
    const listedProjects: NonNullable<LaneList["projects"]> = [];
    let complete = true;
    for (const project of deps.projects()) {
      try {
        let runtime = await project.booted();
        const cached = cache.projects[project.projectId];
        const database = adeDatabaseFingerprint(path.join(resolveProjectAdeDir(project.rootPath), "ade.db"));
        const stamp = database?.settled ? database.fingerprint : null;
        let rows: CachedLane[];
        if (!runtime && cached?.lanes && stamp && cached.stamp === stamp) {
          rows = cached.lanes;
        } else {
          runtime ??= await project.open();
          rows = (await runtime.laneService.list({ includeArchived: true, includeStatus: false }))
            .map((lane) => ({ laneId: lane.id, laneName: lane.name ?? null, worktreePath: lane.worktreePath, branch: lane.branchRef || null }));
        }
        next.projects[project.projectId] = { stamp, lanes: rows };
        const key = runtime ? deps.projectKey(runtime.projectRoot) : null;
        // The branches themselves are read from git in each round, never kept in the file.
        if (fs.existsSync(project.rootPath)) listedProjects.push({ rootPath: project.rootPath, projectKey: key ?? deps.projectKey(project.rootPath), laneRefs: rows.map((row) => row.branch) });
        for (const row of rows) {
          if (!row.worktreePath || surelyGone(row.worktreePath)) {
            if (row.branch && fs.existsSync(project.rootPath)) {
              lanes.push({ laneId: row.laneId, laneName: row.laneName, worktreePath: project.rootPath, folderGone: true, branch: row.branch, projectKey: key ?? deps.projectKey(project.rootPath) });
            } else {
              missing.push(row.laneId);
            }
            continue;
          }
          lanes.push({
            laneId: row.laneId,
            laneName: row.laneName,
            worktreePath: row.worktreePath,
            branch: row.branch,
            isProjectFolder: path.resolve(row.worktreePath) === path.resolve(project.rootPath),
            projectKey: key ?? deps.projectKey(row.worktreePath),
          });
        }
      } catch (error) {
        complete = false;
        if (cache.projects[project.projectId]) next.projects[project.projectId] = cache.projects[project.projectId]!;
        deps.logger.warn("cloud.lane_backup_project_unreadable", { projectId: project.projectId, error: errorText(error) });
      }
    }
    writeCache(next);
    return { complete, lanes, missing, projects: listedProjects };
  };
}

/**
 * Before an existing-branch lane is made on a new computer: a branch the
 * person never pushed is not on GitHub, so it is made here at the commit of
 * the lane's newest backup (only its commits; the uncommitted work comes with
 * `restoreLaneBackupIfNeeded`). Nothing changes when the branch is on
 * `origin` already, or when no backup names it. `created` is true also for a
 * branch here that an earlier attempt made from that backup (a retry), so the
 * caller never publishes it: the caller must not publish a branch made here.
 */
export async function prepareLaneBranchFromBackup(args: {
  api: CloudApiClient;
  machineKey: string;
  laneId: string;
  branchRef: string;
  projectRoot: string;
  logger: Logger;
}): Promise<{ created: boolean; branch?: string; note?: string }> {
  const branch = branchNameFromLaneRef(args.branchRef);
  const cwd = args.projectRoot;
  if (await resolveCommit(cwd, `refs/remotes/origin/${branch}`)) return { created: false };
  // The launch fetched origin already; one more look at GitHub itself, so a branch pushed meanwhile wins.
  const remote = await runGitWithGithubAuthFallback(["ls-remote", "--heads", "origin", branch], { cwd, timeoutMs: 30_000, env: READ_ENV });
  if (remote.exitCode === 0 && remote.stdout.trim()) return { created: false };
  const backup = (await args.api.laneBackups(args.laneId))
    .filter((entry) => entry.laneId === args.laneId && entry.machineKey !== args.machineKey && entry.branchRef === branch)
    .sort((a, b) => b.savedAt - a.savedAt)[0];
  const local = await resolveCommit(cwd, `refs/heads/${branch}`);
  if (!backup) {
    // No backup and not on GitHub: the lane had nothing GitHub lacked when its
    // computer went (a lane with no commits of its own is never pushed, and a
    // merged branch GitHub deleted counts as saved). It starts again at the
    // repository's default branch, where that work is, instead of failing.
    // A retry finds the branch it made there, so it is still not published.
    const base = await resolveCommit(cwd, "refs/remotes/origin/HEAD");
    if (!base || (local && local !== base)) return { created: false };
    if (!local) await git(cwd, ["update-ref", `refs/heads/${branch}`, base, ""]);
    const defaultName = (await runGit(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { cwd, timeoutMs: 15_000, env: READ_ENV }))
      .stdout.trim().replace(/^origin\//, "") || "the default branch";
    args.logger.info("cloud.lane_branch_from_default", { laneId: args.laneId });
    return { created: true, branch, note: `${branch} wasn't on GitHub, so ${BRAND.NAME} started it again from ${defaultName}.` };
  }
  // A retry: an earlier attempt made the branch from this backup, so it is still not published.
  if (local) return local === backup.headSha ? { created: true, branch } : { created: false };
  await makeBranchFromBackup({ api: args.api, cwd, backup, branch });
  args.logger.info("cloud.lane_branch_from_backup", { laneId: args.laneId, commits: backup.commits });
  return { created: true, branch };
}

/** Makes the local branch `branch`, which is not here, at the backup's commits. Never moves one that appeared meanwhile. */
async function makeBranchFromBackup(args: { api: CloudApiClient; cwd: string; backup: CloudLaneBackup; branch: string }): Promise<void> {
  const { cwd, backup } = args;
  const content = await readBackupBundleParts(args.api, backup.machineKey, backup.laneId, backup.bundleParts);
  if (content.byteLength !== backup.bundleBytes) throw new Error("This lane's saved work arrived damaged.");
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-restore-"));
  const tempRef = `refs/ade-restore/${refKey(backup.laneId)}/branch`;
  try {
    const bundlePath = path.join(tempDir, "lane.bundle");
    fs.writeFileSync(bundlePath, content);
    if (!(await ensureBundleBase({ cwd, bundlePath, content }))) {
      throw new Error("This computer can't get the commits the lane's saved work builds on from GitHub.");
    }
    const heads = (await git(cwd, ["bundle", "list-heads", bundlePath])).split("\n").map((line) => line.trim().split(/\s+/)).filter((parts) => parts.length === 2);
    if (heads.length !== 1 || heads[0]![0] !== (backup.snapshotSha ?? backup.headSha)) throw new Error("This lane's saved work doesn't match its record.");
    await git(cwd, ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", bundlePath, `+${heads[0]![1]}:${tempRef}`]);
    // Create only: an empty old value never moves a branch that appeared meanwhile.
    await git(cwd, ["update-ref", `refs/heads/${args.branch}`, backup.headSha, ""]);
  } finally {
    await runGit(["update-ref", "-d", tempRef], { cwd, timeoutMs: 15_000 });
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * With a lane that comes back on another computer: the branches no lane named
 * on its old computer and the staged versions of its lanes, made here again from that computer's backups of the
 * same project. A branch that exists here is never touched. The backup goes
 * as a lane's does: a cloud computer marks it restored, and its next save
 * deletes it once its own copy is stored or the commits are on GitHub; the
 * person's own machine, which saves no copies, deletes it when the branch is
 * here. Never throws: a backup that could not be used stays.
 */
export async function restoreUnownedBranches(args: {
  api: CloudApiClient;
  /** The cloud computer that restores; null on the person's own machine. */
  instanceId: string | null;
  machineKey: string;
  laneId: string;
  /** The lane's old computer, when the caller knows it. */
  formerMachineKey?: string | null;
  projectRoot: string;
  logger: Logger;
}): Promise<void> {
  const { api, laneId, projectRoot: cwd, logger } = args;
  try {
    // A lane with nothing off GitHub has no backup that names its old computer; its saved chats and CLIs do, once no computer has their key.
    const [laneCopies, stagedCopies, sessionKeys] = await Promise.all([
      api.laneBackups(laneId),
      api.laneBackups(stagedVersionId(laneId)),
      Promise.all([api.savedChats({ laneId, notMachineKey: args.machineKey, limit: 100 }), api.savedSessions({ laneId, notMachineKey: args.machineKey }), api.listComputers()]).then(([chats, clis, computers]) => {
        const live = new Set(computers.map((computer) => computer.metadata[CLOUD_MACHINE_KEY_METADATA]?.trim().toLowerCase()));
        return [...chats.chats, ...(clis?.sessions ?? [])].filter((row) => row.laneId === laneId && !live.has(row.machineKey.toLowerCase())).map((row) => row.machineKey);
      }).catch((error: unknown): string[] => {
        logger.warn("cloud.branch_restore_computers_unread", { laneId, error: errorText(error).slice(0, 200) });
        return [];
      }),
    ]);
    const former = [...laneCopies, ...stagedCopies].filter((entry) => (entry.laneId === laneId || entry.laneId === stagedVersionId(laneId)) && entry.machineKey !== args.machineKey).sort((a, b) => b.savedAt - a.savedAt)[0];
    const oldKeys = new Set([
      args.formerMachineKey,
      former?.machineKey,
      ...sessionKeys,
    ].filter((key): key is string => Boolean(key) && key !== args.machineKey));
    const projectKeys = new Set([normalizeGitRemoteIdentity(readGitOriginUrl(cwd)) || null, former?.projectKey ?? null].filter(Boolean));
    for (const oldKey of oldKeys) {
      // The lane's own staged version is known by its id, also when its save couldn't read the project's address.
      const copies = (await api.laneBackups(null, oldKey)).filter((entry) => entry.machineKey === oldKey && isBranchCopy(entry.laneId)
        && (projectKeys.has(entry.projectKey) || entry.laneId === stagedVersionId(laneId)));
      for (const backup of copies) {
        try {
          const branch = backup.branchRef;
          if (!branch) continue;
          const local = await resolveCommit(cwd, `refs/heads/${branch}`);
          if (!local && await hasLocalBranch(cwd, branch)) throw new Error(`${BRAND.NAME} couldn't read the branch ${branch}.`);
          if (local && local !== backup.headSha && (await isAncestor(cwd, backup.headSha, local)) !== true) {
            logger.info("cloud.branch_restore_skipped", { laneId: backup.laneId, why: "branch_differs" });
            continue;
          }
          if (!local) await makeBranchFromBackup({ api, cwd, backup, branch });
          if (args.instanceId) await api.markLaneBackupRestored(oldKey, backup.laneId, args.instanceId, backup.fingerprint);
          else await api.forgetLaneBackup(oldKey, backup.laneId);
          logger.info("cloud.branch_restored", { laneId: backup.laneId, commits: backup.commits });
        } catch (error) {
          logger.warn("cloud.branch_restore_failed", { laneId: backup.laneId, error: errorText(error).slice(0, 200) });
        }
      }
    }
  } catch (error) {
    logger.warn("cloud.branch_restore_failed", { laneId, error: errorText(error).slice(0, 200) });
  }
}
