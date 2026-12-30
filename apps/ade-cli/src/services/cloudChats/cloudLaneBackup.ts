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
 * - **A stash** (`git stash`) is a commit no branch has, so it is one more entry,
 *   `branch:stash-<hash>`, and comes back in the list of stashes (an older DAEX
 *   makes a branch of it). One that can't be stored is left out with a log line:
 *   it never keeps the computer.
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
 *   working tree) uploads nothing. The lanes are saved before the branches no
 *   lane names. A lane with nothing off GitHub deletes its backup.
 * - **The only copy:** before an upload replaces a backup, what only that
 *   backup holds of a local branch (a commit, or a file with the same content)
 *   is stored as an entry of its own, `branch:kept-<hash>`, so no later save
 *   has to succeed for it. It goes when another backup or GitHub has it. In a
 *   round that didn't save everything, a delete asks the same question first.
 * - **Restore:** when a lane starts on a computer (`restoreLaneBackupIfNeeded`,
 *   from the lane launch), the newest backup of that lane from a retired
 *   machine is applied when the lane lacks it, and never over newer local
 *   work: a dirty lane, a lane past the backup, or a branch that went another
 *   way is left as it is, and the backup stays for the person. The branches
 *   no lane named are made again from the same old computer's backups
 *   (`restoreUnownedBranches`); a branch that exists is never touched.
 *
 * Changes to files the repository tracks under `.ade/` and `.daex/`, and new
 * shared files there, are the person's work and go in like any other; only
 * DAEX's live state (`isVolatileAdeRuntimePath`) stays out. Ignored files
 * (`.env` when it is ignored, a small local database) stay out of the bundle
 * and get an entry of their own (`cloudIgnoredCopy.ts`); build folders stay out.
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
  CLOUD_KEPT_LANE_MACHINE_KEY_METADATA,
  CLOUD_LANE_METADATA,
  IGNORED_FILES_ID_PREFIX,
  type CloudRestoreResult,
  type CloudBackupFailurePhase,
  type CloudBackupLaneReport,
  type CloudBackupSaveSummary,
  type CloudInstance,
  type CloudLaneBackup,
  type CloudLaneBackupFacts,
  type CloudLaneMovedRequest,
} from "../../../../account-directory/src/cloud/contract";
import { CloudApiError, type CloudApiClient } from "../../../../desktop/src/shared/cloudApiClient";
import { FIRST_COMMIT } from "../../../../account-directory/src/artifacts/contract";
import { hasNoCommitYet, startBranchAtFirstCommit, writeFirstCommit } from "../../../../desktop/src/main/services/git/firstCommit";
import { runGit } from "../../../../desktop/src/main/services/git/git";
import { hasLocalBranch } from "../../../../desktop/src/main/services/git/branchSafety";
import { commitsNotOnGithub } from "../../../../desktop/src/main/services/git/savedOnGithub";
import { STAGED_VERSION_ID_PREFIX, UNOWNED_BRANCH_ID_PREFIX, isUnreadableName, readUnownedBranches, stagedVersionId, unownedBranchId, type UnownedBranch } from "../../../../desktop/src/main/services/git/unownedBranches";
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
  UnportableWorkError,
  stagedBranchName,
} from "../../../../desktop/src/main/services/chat/handoffGitBundle";
import { readGitOriginUrl } from "../../../../desktop/src/main/services/projects/recentProjectSummary";
import { accountRepoScopeKey } from "../../../../desktop/src/shared/accountSettingsScope";
import { normalizeGitRemoteIdentity } from "../../../../desktop/src/shared/crossMachineHandoff";
import { CLOUD_MACHINE_KEY_METADATA } from "../../../../desktop/src/shared/cloudMachineOfInstance";
import { pathEntryExists } from "../../../../desktop/src/main/services/shared/utils";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { resolveProjectAdeDir } from "../../../../desktop/src/shared/adeDirNames";
import { holdRestoredFiles } from "../../../../desktop/src/main/services/git/setupFiles";
import { provedRepositoryKeysHere } from "../projects/accountProjectAliases";
import { adeDatabaseFingerprint } from "../projects/projectRoots";
import { IgnoredFilesDontFit, ignoredCopyId, mainFolderIgnoredCopyId, packIgnoredFiles, restoreIgnoredFiles } from "./cloudIgnoredCopy";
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

/**
 * Commits of a local branch that only a copy had which a save then replaced: an entry of their own, named by the
 * commit, so nothing ever replaces it. It goes once GitHub or another entry has them.
 */
const KEPT_COMMITS_ID_PREFIX = `${UNOWNED_BRANCH_ID_PREFIX}kept-`;
/** A stash, named by its commit. */
const STASH_ID_PREFIX = `${UNOWNED_BRANCH_ID_PREFIX}stash-`;
const STASH_TITLE = "Stash: ";
/** An entry of its own for work that no lane's backup carries. It comes back as a branch. */
const isBranchCopy = (laneId: string): boolean => laneId.startsWith(UNOWNED_BRANCH_ID_PREFIX) || laneId.startsWith(STAGED_VERSION_ID_PREFIX);
/** Any entry that is not a lane's own backup: with a lane's ignored files too. */
const isExtraCopy = (laneId: string): boolean => isBranchCopy(laneId) || laneId.startsWith(IGNORED_FILES_ID_PREFIX);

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
  unowned?: UnownedBranch;
  /** A stash's commit, saved as `branch`. No such branch is here. */
  stash?: string;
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

type BackupRefusalReason = IgnoredFilesDontFit["reason"]
  | "untracked_precheck" | "packed_payload" | "staged_limit" | "staged_blocked"
  | "two_branches" | "branch_unchecked" | "ancestor_mismatch" | "ignored_branch" | "checkout_changed"
  | "branch_base_unverified" | "branch_dirty" | "branch_staged" | "branch_set_aside"
  | "branch_identity" | "branch_project_identity" | "branch_ancestry_unknown"
  | "work_unread" | "ownership_unverified"
  | "unportable_change" | "submodule" | "not_worktree" | "no_commit" | "set_aside" | "folder_gone_snapshot"
  | "github_unreachable" | "interrupted";

export class LaneBackupRefused extends Error {
  constructor(
    message: string,
    readonly state: "failed" | "too_large",
    readonly phase?: CloudBackupFailurePhase,
    readonly reason?: BackupRefusalReason,
    readonly remoteHeads?: GithubBase["remoteHeads"],
    readonly rootPatch?: boolean,
  ) {
    super(message);
    this.name = "LaneBackupRefused";
  }
}

class BackupGitError extends Error {
  constructor(message: string, readonly reason: "git_failed" | "git_timeout" | "git_truncated") { super(message); }
}

type UploadHistory = { remoteHeads?: GithubBase["remoteHeads"]; rootPatch?: boolean };

// Logs never take a reason from Git output, a server message or an open-ended API code.
function backupFailure(error: unknown, history?: UploadHistory) {
  if (error instanceof BackupGitError) return { reason: error.reason };
  if (error instanceof LaneBackupRefused) {
    const { reason, remoteHeads, rootPatch } = error;
    return { reason: reason ?? "refused", ...(remoteHeads ? { remoteHeads } : {}), ...(rootPatch != null ? { rootPatch } : {}) };
  }
  if (error instanceof CloudApiError) {
    if (error.status === 413) {
      const reason = error.code === "backup_account_full" ? "server_account_cap"
        : error.code === "backup_too_large" ? "server_payload_cap" : "http_413";
      return history?.remoteHeads ? { reason, remoteHeads: history.remoteHeads, rootPatch: history.rootPatch } : { reason };
    }
    return { reason: error.status >= 500 ? "server_error" : error.status >= 400 ? "request_refused" : "api_error" };
  }
  return { reason: "unknown" };
}

/** Not `trim()`: a branch or a folder name can end in a no-break space. */
const withoutLineEnd = (text: string): string => text.replace(/[\r\n]+$/, "");

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv, maxOutputBytes?: number, stdin?: string): Promise<string> {
  const result = await runGit(args, { cwd, timeoutMs: GIT_TIMEOUT_MS, env: { ...READ_ENV, ...(env ?? {}) }, ...(maxOutputBytes ? { maxOutputBytes } : {}), ...(stdin != null ? { stdin } : {}) });
  if (result.exitCode !== 0 || result.timedOut) {
    throw new BackupGitError((result.stderr || result.stdout || `git ${args[0]} failed`).trim().slice(0, 300), result.timedOut ? "git_timeout" : "git_failed");
  }
  // An answer that was cut off is "can't tell", never "nothing".
  if (result.stdoutTruncated) throw new BackupGitError(`git ${args[0]} listed more than ${BRAND.NAME} can read.`, "git_truncated");
  return withoutLineEnd(result.stdout);
}

/** Use the full ref. Git's short name can change when a tag shares the branch name. */
async function checkedOutBranch(cwd: string): Promise<string | null> {
  const ref = await runGit(["symbolic-ref", "--quiet", "HEAD"], { cwd, timeoutMs: 15_000, env: READ_ENV });
  return ref.exitCode === 0 && !ref.timedOut && !ref.stdoutTruncated && ref.stdout.startsWith("refs/heads/")
    ? withoutLineEnd(ref.stdout).slice("refs/heads/".length) || null : null;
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
export type GithubBase = {
  shas: string[]; key: string; verified: boolean;
  /** Diagnostic only. A successful listing does not mean this clone holds the advertised commits. */
  remoteHeads?: "unverified" | "empty" | "unavailable" | "partial" | "complete";
};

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
  let headsChecked = verified && !listed.stdoutTruncated;
  if (unique.length) {
    // Held means here already: on a partial clone a missing head is not downloaded to answer.
    const checked = await runGit(["cat-file", "--batch-check"], { cwd, timeoutMs: 30_000, env: { ...READ_ENV, ...GIT_NO_LAZY_FETCH_ENV }, stdin: `${unique.join("\n")}\n` });
    headsChecked &&= checked.exitCode === 0 && !checked.timedOut && !checked.stdoutTruncated;
    held = checked.stdout.split("\n").map((line) => line.split(" ")).filter((parts) => parts[1] === "commit" && SHA.test(parts[0] ?? "")).map((parts) => parts[0]!);
  }
  const remoteHeads = !headsChecked ? "unverified" : !unique.length ? "empty" : !held.length ? "unavailable"
    : held.length < unique.length ? "partial" : "complete";
  return { shas: held, key: createHash("sha256").update(held.join("\n")).digest("hex"), verified, remoteHeads };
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
  if (changed) throw new LaneBackupRefused(CLOUD_BACKUP_SUBMODULE_SENTENCE, "failed", undefined, "submodule");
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
      throw new LaneBackupRefused(CLOUD_BACKUP_TOO_LARGE_SENTENCE, "too_large", undefined, "untracked_precheck");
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
  if (!lane.isProjectFolder && await git(lane.worktreePath, ["rev-parse", "--show-prefix"])) throw new LaneBackupRefused(FOLDER_NOT_A_WORKTREE_SENTENCE, "failed", undefined, "not_worktree");
  const cwd = await git(lane.worktreePath, ["rev-parse", "--show-toplevel"]);
  // A main folder with no commit yet is read as if it were on the first one, which every computer can make. Its branch stays as it is.
  const tip = (await resolveCommit(cwd, "HEAD"))
    ?? (lane.isProjectFolder && await hasNoCommitYet(cwd) && await writeFirstCommit(cwd) ? FIRST_COMMIT.oid : null);
  if (!tip) throw new LaneBackupRefused(CLOUD_BACKUP_NO_COMMIT_SENTENCE, "failed", undefined, "no_commit");
  const [branch, tipTree, ahead] = await Promise.all([
    checkedOutBranch(cwd),
    git(cwd, ["rev-parse", `${tip}^{tree}`]),
    countNotOnGithub(cwd, tip, githubBase),
    precheckBackupUntrackedSize(cwd),
  ]);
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

/** The contents of the files `to` has otherwise than `from`, or that `from` lacks. */
async function contentsChanged(cwd: string, from: string, to: string): Promise<Set<string>> {
  const fields = (await git(cwd, ["diff", "--raw", "--no-abbrev", "--no-renames", "--no-ext-diff", "--diff-filter=d", "-z", from, to], GIT_NO_LAZY_FETCH_ENV, 64 * 1024 * 1024)).split("\0");
  const blobs = new Set<string>();
  for (let index = 0; index + 1 < fields.length; index += 2) blobs.add(fields[index]!.split(" ")[3]!);
  return blobs;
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

/** The repository's stashes, the newest first, each with git's own words for it. */
export async function readStashes(cwd: string): Promise<Array<{ tip: string; words: string }>> {
  const listed = (await git(cwd, ["stash", "list", "--format=%H %gs"], GIT_NO_LAZY_FETCH_ENV)).split("\n")
    .map((line) => ({ tip: line.split(" ", 1)[0]!, words: line.slice(line.indexOf(" ") + 1) })).filter(({ tip }) => SHA.test(tip));
  return [...new Map(listed.map((stash) => [stash.tip, stash])).values()];
}

/** A stash is a merge of the commit it was made on, its staged version and its untracked files. Only the first is a commit of the person's. */
async function readStashWork(cwd: string, branch: string, tip: string, base: GithubBase): Promise<LaneWorkRead> {
  const [read, parents] = await Promise.all([readCommitWork(cwd, branch, tip, base), git(cwd, ["rev-parse", `${tip}^@`])]);
  return { ...read, clean: false, ahead: Math.max(0, read.ahead - parents.split("\n").length) };
}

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
async function readLane(lane: BackupLane, base: GithubBase): Promise<{ read: LaneWorkRead | null; folder?: LaneWorkRead | null; staged: string | null; leftOut: LaneBackupRefused | null; ancestorCheckout?: boolean }> {
  if (lane.stagedCommit && lane.branch) return { read: await readCommitWork(lane.worktreePath, lane.branch, lane.stagedCommit, base), staged: null, leftOut: null };
  if (lane.stash && lane.branch) return { read: await readStashWork(lane.worktreePath, lane.branch, lane.stash, base), staged: null, leftOut: null };
  // By the commit the list of branches found: the name can be one git can't be asked for.
  if (lane.unowned) return { read: await readCommitWork(lane.worktreePath, lane.unowned.name, lane.unowned.tip, base), staged: null, leftOut: null };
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
    // A squash-merged branch that GitHub deleted: its pull request still has the commits.
    const left = await commitsNotOnGithub({ cwd, ref: branch.tip, baseBranch: null, pullRequests: [], timeoutMs: GIT_TIMEOUT_MS });
    if (left.unchecked || left.count > 0) {
      // "clean" includes being on GitHub. An unpushed checkout can still be an
      // earlier commit of the recorded branch. Restore that branch only when
      // its history carries the checkout and there is no separate file state.
      // The ignored-files pass below must also agree before cleanup is safe.
      const project = accountRepoScopeKey(lane.projectKey);
      // Record only the first failed check. The server still gets the same refusal.
      let reason: BackupRefusalReason;
      if (left.unchecked) reason = "branch_unchecked";
      else if (!base.verified) reason = "branch_base_unverified";
      else if (!folder || folder.workingTree !== folder.tipTree) reason = "branch_dirty";
      else if (staged) reason = "branch_staged";
      else if (setAside.length) reason = "branch_set_aside";
      // The server clips both restore keys at 300 characters.
      else if (!branch.branch || branch.branch.length > 300 || isUnreadableName(branch.branch)
        || branch.branch !== branchNameFromLaneRef(lane.branch)) reason = "branch_identity";
      else if (!project || !lane.projectKey || lane.projectKey.length > 300
        || project !== accountRepoScopeKey(readGitOriginUrl(cwd))) reason = "branch_project_identity";
      else {
        const ancestor = await isAncestor(cwd, folder.tip, branch.tip);
        if (ancestor === true) return { read: branch, folder, staged, leftOut: null, ancestorCheckout: true };
        reason = ancestor === null ? "branch_ancestry_unknown" : "two_branches";
      }
      return { read, folder, staged, leftOut: new LaneBackupRefused(WORK_ON_TWO_BRANCHES_SENTENCE, "failed", "branch_diverged", reason, base.remoteHeads) };
    }
  }
  for (const save of setAside) {
    const files = save.uncommitted && (await savedFilesOf(cwd, save)) !== read?.workingTree;
    const otherStaged = stagedOf(save) ?? staged;
    if (files || otherStaged !== staged || (save.baseCommit && !(await carries(save.baseCommit)))) return { read, folder, staged, leftOut: new LaneBackupRefused(FILES_SET_ASIDE_SENTENCE, "failed", "read", "set_aside") };
  }
  return { read, folder, staged, leftOut: null };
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
    // A stash is a merge, and git lists no files for one: they are what it changes in the commit it was made on.
    // Its staged version and its untracked files are commits with `.gitattributes` of their own.
    if (lane.stash) for (const part of [tip, ...(await git(cwd, ["rev-parse", `${tip}^@`])).split("\n")]) await refuseUnportablePaths(cwd, part, null, read.base.shas);
    files = (await (lane.stash ? refuseUnportablePaths(cwd, `${tip}^1`, tip, read.base.shas) : refuseUnportablePaths(cwd, tip, snapshot, read.base.shas))).length;
  } catch (error) {
    if (!(error instanceof UnportableWorkError)) throw error;
    throw new LaneBackupRefused(`${error.message} ${CLOUD_BACKUP_UNTIL_THEN_SUFFIX}`, "failed", undefined, "unportable_change");
  }
  const head = snapshot ?? tip;
  // The commits only this lane has, and the GitHub commits they build on (the bundle's prerequisites).
  const listed = (await git(cwd, ["rev-list", "--topo-order", "--reverse", "--boundary", "--stdin"], undefined, 64 * 1024 * 1024, revsNotOnGithub(head, read.base))).split("\n").filter(Boolean);
  const unpushed = listed.filter((line) => !line.startsWith("-"));
  const prerequisites = listed.filter((line) => line.startsWith("-")).map((line) => line.slice(1));
  // The patch starts at the last commit GitHub has: the parent of the oldest commit only this lane has.
  // A stash's untracked files are a commit with no parent, so there only the line of commits it was made on counts.
  const oldest = lane.stash
    ? (await git(cwd, ["rev-list", "--first-parent", "--reverse", "--stdin"], undefined, 64 * 1024 * 1024, revsNotOnGithub(head, read.base))).split("\n", 1)[0]
    : unpushed[0];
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
    if (bundleBytes + patchBytes > CLOUD_BACKUP_MAX_BYTES) {
      throw new LaneBackupRefused(CLOUD_BACKUP_TOO_LARGE_SENTENCE, "too_large", undefined, "packed_payload", read.base.remoteHeads, baseSha === EMPTY_TREE_SHA);
    }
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
const FOLDER_GONE_FILES_SAVED_SENTENCE = `This lane's folder is gone, and its saved copy holds files that were never committed. Push the lane's branch to keep both. ${CLOUD_BACKUP_UNTIL_THEN_SUFFIX}`;

/** Between the two tries of a call that failed for the moment. */
const RETRY_PAUSE_MS = 2_000;

/** An older server lists at most this many of a computer's backups, the newest first. */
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
  /**
   * Every lane's work is saved: `tell` says that the chats and the sessions are too, and the caller calls it last, only
   * when they are. Only then does the server let the computer of an archived lane go once it rests with this save.
   */
  onSaved?: (tell: () => Promise<void>) => void;
  /** Recheck these unverified CLI ids at the final report, including retries after Undo. */
  confirmedCliDeletes?: (ids: string[]) => string[];
  retryPauseMs?: number;
};

type LaneList = {
  complete: boolean;
  lanes: BackupLane[];
  missing?: string[];
  /** Each project's main folder and the stored ref of every lane it has: its other local branches are saved too. */
  projects?: Array<{ rootPath: string; projectKey: string | null; laneRefs: Array<string | null> }>;
  /** When the last of the computer's lanes was archived, in ms; null while one is in use. Left out when that is not known for sure. */
  archivedAt?: number | null;
  /** The lanes that aren't archived, but for the main folders. Left out with `archivedAt`. */
  lanesInUse?: string[];
};

/**
 * One backup round over every lane, then every branch no lane names, then the
 * report. An entry the round could not finish counts as not saved, so the
 * report is current only when every one is clean or saved.
 */
export async function runLaneBackups(deps: LaneBackupRunDeps): Promise<CloudBackupSaveSummary> {
  const { api, instanceId, machineKey, logger } = deps;
  const reportId = randomUUID().replace(/-/g, "");
  const summary: CloudBackupSaveSummary = { reportId: null, state: "failed", saved: 0, unchanged: 0, clean: 0, failed: 0, ignoredFilesLeft: true };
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
    [listed, held] = await Promise.all([deps.lanes(), twice(() => api.laneBackups(null, machineKey, true))]);
  } catch (error) {
    logger.warn("cloud.lane_backup_read_failed", backupFailure(error));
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
    const all = (await twice(() => api.laneBackups(laneId, null, laneId.startsWith(IGNORED_FILES_ID_PREFIX)))).filter((entry) => entry.laneId === laneId);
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
  let interrupted = false;
  let readFailed = !listed.complete;
  const commonDirs = new Map<string, Promise<string>>();
  const commonDirOf = (folder: string): Promise<string> => {
    let common = commonDirs.get(folder);
    if (!common) {
      common = git(folder, ["rev-parse", "--git-common-dir"]).then(async (dir) => {
        const found = path.resolve(folder, dir);
        // The real path: a project reached through a link (a cloud Mac's `~/Projects`) is one repository, not two.
        return await fs.promises.realpath(found).catch(() => found);
      });
      commonDirs.set(folder, common);
    }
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
  let branches: BackupLane[] = [];
  /** Local branches with nothing on them that is only here, by repository; none for one that couldn't be read. */
  const settled = new Map<string, (name: string) => boolean>();
  let branchesRead: Promise<void> | null = null;
  /** The branches no lane names, once a round and not before something needs them: with many old ones it takes a while. */
  const readBranches = (): Promise<void> => branchesRead ??= (async () => {
    // Of every project: two of them can be one repository, and what is only here on a lane of either one stays at risk.
    const laneBranches = (listed.projects ?? []).flatMap(({ laneRefs }) => laneRefs.flatMap((ref) => localBranchNamesOfLaneRef(ref)));
    for (const project of listed.projects ?? []) {
      try {
        if (!deps.mayGoOn()) {
          interrupted = true;
          complete = false;
          logger.warn("cloud.lane_backup_branches_unread", { reason: "interrupted" });
          continue;
        }
        const base = await baseOf(project.rootPath);
        // GitHub didn't answer: nothing can say what a branch holds. The lanes say why, and every copy of a local branch stays.
        if (!base.verified) throw new LaneBackupRefused(CLOUD_BACKUP_GITHUB_UNREACHABLE_SENTENCE, "failed", undefined, "github_unreachable");
        const found = await readUnownedBranches({ cwd: project.rootPath, laneRefs: project.laneRefs, onGithub: base.shas });
        const atRisk = new Set([...found.map(({ name }) => name), ...laneBranches]);
        settled.set(await commonDirOf(project.rootPath), (name) => !atRisk.has(name));
        // The oldest stash first: they come back in the order they were saved in.
        const stashes = (await readStashes(project.rootPath)).reverse().map(({ tip, words }): BackupLane => (
          { laneId: `${STASH_ID_PREFIX}${refKey(`${path.resolve(project.rootPath)}\0${tip}`)}`, laneName: `${STASH_TITLE}${words}`, worktreePath: project.rootPath, folderGone: true, branch: `stash-${tip.slice(0, 8)}`, projectKey: project.projectKey, stash: tip }
        ));
        branches = [...branches, ...stashes, ...found.map((unowned): BackupLane => (
          { laneId: unownedBranchId(project.rootPath, unowned.name, unowned.tip), laneName: unowned.name, worktreePath: project.rootPath, folderGone: true, branch: `refs/heads/${unowned.name}`, projectKey: project.projectKey, unowned }
        ))];
      } catch (error) {
        complete = false;
        readFailed = true;
        logger.warn("cloud.lane_backup_branches_unread", backupFailure(error));
      }
    }
  })();
  const folders = listed.projects?.map((project) => project.rootPath) ?? listed.lanes.map((lane) => lane.worktreePath);
  /** Entries with an upload or a delete that got no answer: the server may have done it, so nothing may count on their copies. */
  const unsure = new Set<string>();
  /** `own` and `restoredHere` stay what the server holds: every upload and delete of the round goes through these two. */
  const upload = async (laneId: string, fingerprint: string, pack: LaneBackupPack): Promise<void> => {
    unsure.add(laneId);
    const stored = await twice(() => uploadLaneBackup(api, { machineKey, instanceId, laneId, fingerprint, pack }));
    unsure.delete(laneId);
    own.set(laneId, stored);
    restoredHere.delete(laneId);
  };
  const drop = async (laneId: string): Promise<void> => {
    unsure.add(laneId);
    await twice(() => api.deleteLaneBackup(machineKey, laneId, instanceId));
    unsure.delete(laneId);
    own.delete(laneId);
    restoredHere.delete(laneId);
  };
  type OnlyCopy = { folder: string; tip: string; branch: string };
  /**
   * What would go for good with this computer's copies of `laneId`, each as the
   * commit to keep and a local branch that has work of it. That is a commit of
   * the branch, or a file the branch has with the same content (an edit that was
   * saved uncommitted and is committed there now), when GitHub lacks it and
   * neither `saving` (what replaces the copies) nor another stored copy holds
   * it. Throws when git can't say.
   */
  const onlyCopiesOf = async (laneId: string, saving?: { folder: string; tip: string }): Promise<OnlyCopy[]> => {
    await readAllOf(laneId);
    const backup = own.get(laneId);
    const copies = [...(backup ? [backup] : []), ...(restoredHere.get(laneId) ?? [])];
    const others = [...own.values()].filter((copy) => copy.laneId !== laneId && !unsure.has(copy.laneId));
    const only: OnlyCopy[] = [];
    const seen = new Set<string>();
    for (const folder of copies.length ? [...folders, ...(saving ? [saving.folder] : [])] : []) {
      // Another project's folder that git can't read keeps the round incomplete already; it does not stop this save.
      const common = folder === saving?.folder ? await commonDirOf(folder) : await commonDirOf(folder).catch(() => null);
      if (!common || seen.has(common)) continue;
      seen.add(common);
      const cwd = await git(folder, ["rev-parse", "--show-toplevel"]);
      // A commit the server has can be gone from this clone (`git gc`), and git answers no question that names it.
      const named = [...new Set([...copies, ...others].flatMap((copy) => [copy.headSha, copy.baseSha, ...(copy.snapshotSha ? [copy.snapshotSha] : [])]))];
      const types = (await git(cwd, ["cat-file", "--batch-check=%(objecttype)"], GIT_NO_LAZY_FETCH_ENV, undefined, `${named.join("\n")}\n`)).split("\n");
      const here = new Set(named.filter((_, index) => types[index] === "commit"));
      const risky = copies.filter((copy) => here.has(copy.headSha));
      if (risky.length === 0) continue;
      const base = await baseOf(cwd);
      if (!base.verified) throw new LaneBackupRefused(CLOUD_BACKUP_GITHUB_UNREACHABLE_SENTENCE, "failed", undefined, "github_unreachable");
      const list = async (args: string[], shas: readonly string[], without: readonly string[]): Promise<string[]> => (shas.length === 0 ? [] : (await git(
        cwd, ["rev-list", ...args, "--stdin"], GIT_NO_LAZY_FETCH_ENV, 64 * 1024 * 1024,
        `${[...shas, ...without.map((sha) => `^${sha}`)].join("\n")}\n`,
      )).split("\n").filter(Boolean));
      // A copy that starts at a commit GitHub dropped can't be used by another computer, so it counts for nothing.
      const dropped = new Set(await list([], others.map((copy) => copy.baseSha).filter((sha) => here.has(sha)), base.shas));
      const elsewhere = [
        ...base.shas,
        ...others.filter((copy) => here.has(copy.headSha) && (copy.baseSha === EMPTY_TREE_SHA || (here.has(copy.baseSha) && !dropped.has(copy.baseSha)))).map((copy) => copy.headSha),
        ...(saving && await commonDirOf(saving.folder) === common ? [saving.tip] : []),
      ];
      const local = (await git(cwd, ["for-each-ref", "--format=%(objectname) %(refname:lstrip=2)", "refs/heads"], GIT_NO_LAZY_FETCH_ENV)).split("\n").filter(Boolean)
        .map((line) => ({ sha: line.slice(0, line.indexOf(" ")), name: line.slice(line.indexOf(" ") + 1) }));
      /** The first local branch with work that is only here for which `has` holds. All at once first: most often none has. */
      const branchWith = async (has: (shas: string[]) => Promise<boolean>): Promise<string | null> => {
        if (!(await has(local.map(({ sha }) => sha)))) return null;
        await readBranches();
        for (const { sha, name } of local) if (settled.get(common)?.(name) !== true && await has([sha])) return name;
        return null;
      };
      for (const copy of risky) {
        const commits = new Set((await list([], [copy.headSha], elsewhere)).filter((sha) => sha !== FIRST_COMMIT.oid));
        const byCommit = commits.size ? await branchWith(async (shas) => (await list([], shas, elsewhere)).some((sha) => commits.has(sha))) : null;
        const end = copy.snapshotSha && here.has(copy.snapshotSha) ? copy.snapshotSha : copy.headSha;
        const contents = copy.baseSha === EMPTY_TREE_SHA || here.has(copy.baseSha) ? await contentsChanged(cwd, copy.baseSha, end) : new Set<string>();
        // Not asked by path: the branch can have the content under another name.
        const byContent = contents.size ? await branchWith(async (shas) => (await list(["--objects"], shas, elsewhere)).some((line) => contents.has(line.split(" ", 1)[0]!))) : null;
        const branch = byContent ?? byCommit;
        if (branch) only.push({ folder, tip: byContent ? end : copy.headSha, branch });
      }
    }
    return only;
  };
  /** Stores what only a copy about to be replaced has, before that copy goes: no later save of this round has to succeed for it. */
  const keepCommits = async ({ folder, tip, branch }: OnlyCopy, projectKey: string | null, history: UploadHistory): Promise<void> => {
    const base = await baseOf(folder);
    const lane: BackupLane = {
      laneId: `${KEPT_COMMITS_ID_PREFIX}${refKey(`${await commonDirOf(folder)}\0${tip}`)}`, laneName: branch, worktreePath: folder, folderGone: true, branch: `${branch}-kept`,
      projectKey: listed.projects?.find((project) => project.rootPath === folder)?.projectKey ?? projectKey,
    };
    const stored = await ownOf(lane.laneId);
    if (stored && await startsOnGithub(folder, stored, base)) return;
    const read = await readCommitWork(folder, `${branch}-kept`, tip, base);
    const pack = await packLaneBackup(lane, read);
    history.remoteHeads = base.remoteHeads;
    history.rootPatch = pack.facts.baseSha === EMPTY_TREE_SHA;
    await upload(lane.laneId, read.fingerprint, pack);
    // A later retained copy may fail before it even reaches its upload.
    delete history.remoteHeads;
    delete history.rootPatch;
  };
  const fail = (lane: BackupLane, report: CloudBackupLaneReport, error: unknown, phase: CloudBackupFailurePhase, history?: UploadHistory): void => {
    if (lane.stash && (error instanceof LaneBackupRefused || (error instanceof CloudApiError && error.code === "backup_too_large"))) {
      // Another try changes nothing, and such a stash alone never keeps a computer. A full account can get space.
      reports.splice(reports.indexOf(report), 1);
      logger.warn("cloud.stash_not_saved", { phase, ...backupFailure(error, history) });
      return;
    }
    if (error instanceof LaneBackupRefused) {
      report.state = error.state;
      report.reason = error.message;
    } else {
      const capped = capRefusal(error);
      report.state = capped ?? "failed";
      report.reason = capped && error instanceof Error ? error.message : `${BRAND.NAME} couldn't save this lane's work: ${errorText(error).replace(/[.\s]+$/, "")}.`.slice(0, 300);
    }
    if (report.state === "failed") {
      report.failurePhase = error instanceof LaneBackupRefused && error.phase ? error.phase : phase;
      if (report.failurePhase === "read") readFailed = true;
    }
    summary.failed += 1;
    const operation = phase === "ignored" ? "ignored" : phase === "unknown" ? "keep_commits"
      : lane.stagedCommit ? "staged" : lane.stash ? "stash" : lane.unowned ? "branch" : "lane";
    const details = backupFailure(error, history);
    // The staged copy has its own warning. The parent did not hit the limit itself.
    const logPhase = details.reason === "staged_limit" ? "staged" : report.failurePhase ?? phase;
    logger.warn("cloud.lane_backup_failed", { operation, state: report.state, phase: logPhase, ...details });
  };
  /** Clean lanes with backups to delete, at the end of the round. */
  const leaving: Array<{ lane: BackupLane; report: CloudBackupLaneReport; saving: { folder: string; tip: string } }> = [];
  const reportOf = (lane: BackupLane): CloudBackupLaneReport => ({ laneId: lane.laneId, laneName: lane.laneName, state: "failed" });
  type Entry = { lane: BackupLane; report: CloudBackupLaneReport };
  /** Lanes read in this round that have no staged version of their own any more. */
  const noStaged = new Set<string>();
  // Restore checks ignored files against the branch selected for the lane's
  // work. A clean checkout may have been passed over even when fully pushed.
  const workBranches = new Map<BackupLane, { branch: string | null; checkout: string | null; tip: string }>();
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
      await saveEntry({ lane: entry, report });
    }
    return report.state !== "failed" && report.state !== "too_large";
  };
  /** Saves one entry. `later` takes one that would replace the only copy of commits, since an entry after it may save them; without it, those commits are kept first. */
  const saveEntry = async (entry: Entry, later?: Entry[]): Promise<void> => {
    const { lane, report } = entry;
    workBranches.delete(lane);
    if (!deps.mayGoOn()) {
      report.reason = CLOUD_BACKUP_SAVE_STOPPED_SENTENCE;
      report.failurePhase = "interrupted";
      interrupted = true;
      complete = false;
      return;
    }
    let phase: CloudBackupFailurePhase = "read";
    const history: UploadHistory = {};
    try {
      const backup = await ownOf(lane.laneId);
      if (lane.unowned && backup && backup.headSha === lane.unowned.tip && lane.unowned.ahead <= backup.commits && !lane.unowned.offGithub(backup.baseSha)) {
        report.state = "unchanged";
        report.fingerprint = backup.fingerprint;
        summary.unchanged += 1;
        return;
      }
      const base = await baseOf(lane.worktreePath);
      const { read, folder, staged, leftOut: otherWork, ancestorCheckout } = await readLane(lane, base);
      if (read && folder) workBranches.set(lane, { branch: read.branch, checkout: folder.branch, tip: folder.tip });
      if (!staged && !lane.folderGone) noStaged.add(stagedVersionId(lane.laneId));
      const stagedSaved = !staged || (base.verified && await saveStaged(lane, read?.branch ?? localBranchNamesOfLaneRef(lane.branch)[0] ?? null, staged));
      const counted = (state: "saved" | "unchanged" | "clean", fingerprint?: string): void => {
        // The rest of the lane's work is only here: what could be saved is, and the lane still isn't.
        if (otherWork) throw otherWork;
        if (!stagedSaved) {
          const stagedReport = stagedReports.get(stagedVersionId(lane.laneId));
          // A cap on the staged version alone is the same cap on this lane.
          if (base.verified && stagedReport?.state === "too_large") {
            throw new LaneBackupRefused(CLOUD_BACKUP_STAGED_ONLY_SENTENCE, "too_large", undefined, "staged_limit");
          }
          // Only a stop at the staged entry's guard can interrupt the parent.
          // A failed upload followed by a stop is still an upload failure.
          const stagedPhase = stagedReport?.failurePhase;
          const blocked = stagedPhase === "interrupted" && deps.mayGoOn() ? "unknown" : stagedPhase;
          throw new LaneBackupRefused(CLOUD_BACKUP_STAGED_ONLY_SENTENCE, "failed", blocked ?? "unknown", "staged_blocked");
        }
        report.state = state;
        if (fingerprint) report.fingerprint = fingerprint;
        summary[state] += 1;
      };
      // The backup of a lane whose folder is gone, with no files of it set aside here, may be the only copy of them.
      const onlyBranchLeft = lane.folderGone === true && (!read || read.workingTree === read.tipTree);
      // It stays while the branch has nothing it lacks. Commits GitHub dropped since are something it lacks.
      if (onlyBranchLeft && backup && (!read || read.clean || (read.tip === backup.headSha && read.ahead <= backup.commits && await startsOnGithub(read.cwd, backup, base)))) {
        counted("unchanged", backup.fingerprint);
        return;
      }
      if (!read) {
        counted("clean");
        return;
      }
      // GitHub didn't answer: nothing here can say what it holds, so every backup stays and the lane is not saved.
      if (!base.verified) throw new LaneBackupRefused(CLOUD_BACKUP_GITHUB_UNREACHABLE_SENTENCE, "failed", undefined, "github_unreachable");
      if (backup?.fingerprint === read.fingerprint) {
        // The fingerprint does not include the repository identity used at restore.
        if (ancestorCheckout && (backup.projectKey !== lane.projectKey || backup.branchRef !== read.branch || backup.headSha !== read.tip || backup.snapshotSha)) {
          throw new LaneBackupRefused(WORK_ON_TWO_BRANCHES_SENTENCE, "failed", "branch_diverged", "ancestor_mismatch");
        }
        counted("unchanged", backup.fingerprint);
        return;
      }
      // A save of the branch alone would replace the only copy of files that were never committed.
      if (onlyBranchLeft && backup?.snapshotSha) throw new LaneBackupRefused(FOLDER_GONE_FILES_SAVED_SENTENCE, "failed", undefined, "folder_gone_snapshot");
      if (read.clean) {
        // All on GitHub: its backup, and any backup of the lane it restored, go at the end of the round. One that stays
        // could bring back edits the person undid, so only one that holds the only copy of commits may.
        counted("clean");
        if (!lane.folderGone && (backup || restoredHere.has(lane.laneId))) leaving.push({ lane, report, saving: { folder: read.cwd, tip: read.tip } });
        return;
      }
      // The server lets go of the copies this one replaces. What only they hold is stored first.
      const only = await onlyCopiesOf(lane.laneId, { folder: read.cwd, tip: read.tip });
      if (only.length && later) {
        later.push(entry);
        return;
      }
      phase = "pack";
      const pack = await packLaneBackup(lane, read);
      phase = "unknown";
      for (const kept of only) await keepCommits(kept, lane.projectKey, history);
      phase = "upload";
      history.remoteHeads = read.base.remoteHeads;
      history.rootPatch = pack.facts.baseSha === EMPTY_TREE_SHA;
      await upload(lane.laneId, read.fingerprint, pack);
      counted("saved", read.fingerprint);
    } catch (error) {
      fail(lane, report, error, phase, history);
    }
  };
  const saveAll = async (lanes: readonly BackupLane[]): Promise<Entry[]> => {
    const entries = lanes.map((lane): Entry => ({ lane, report: reportOf(lane) }));
    reports.push(...entries.map(({ report }) => report));
    const later: Entry[] = [];
    for (const entry of entries) await saveEntry(entry, later);
    for (const entry of later) await saveEntry(entry);
    return entries;
  };
  const ignoredIdOf = (lane: BackupLane): string => (lane.isProjectFolder ? mainFolderIgnoredCopyId(lane.projectKey, lane.worktreePath) : ignoredCopyId(lane.laneId));
  /** The lane's files that git ignores, as an entry of their own. A lane with none has no line in the report. */
  let ignoredLeft = !listed.complete;
  const saveIgnored = async ({ lane, report: workReport }: Entry): Promise<void> => {
    const laneId = ignoredIdOf(lane);
    const report: CloudBackupLaneReport = { laneId, laneName: lane.laneName, state: "failed" };
    try {
      if (!deps.mayGoOn()) {
        interrupted = true;
        complete = false;
        throw new LaneBackupRefused(CLOUD_BACKUP_SAVE_STOPPED_SENTENCE, "failed", "interrupted", "interrupted");
      }
      // Which lane it is, for a delete that finds nothing else saved of it. The project's main folder is none.
      const branchRef = lane.isProjectFolder ? null : await checkedOutBranch(lane.worktreePath);
      const ignoredOf = lane.isProjectFolder ? undefined : { laneId: lane.laneId, laneName: lane.laneName, branchRef };
      const pack = await packIgnoredFiles(lane.isProjectFolder ? await git(lane.worktreePath, ["rev-parse", "--show-toplevel"]) : lane.worktreePath, [lane.projectKey, ignoredOf]);
      if (ignoredOf) await readAllOf(laneId);
      const stored = await ownOf(laneId);
      const switchBranch = (reason: "checkout_changed" | "ignored_branch" = "ignored_branch") =>
        new LaneBackupRefused(`Switch this lane to its branch to save the files Git ignores. ${CLOUD_BACKUP_UNTIL_THEN_SUFFIX}`, "failed", undefined, reason);
      // Check even the first copy. The checkout may have changed since the
      // work pass, or while reading the pack and the server's earlier copies.
      const selected = workBranches.get(lane);
      if (ignoredOf && selected) {
        // Switching to a different .gitignore can make the pack empty while
        // leaving an untracked file that the earlier work pass did not see.
        const [after, tip] = await Promise.all([checkedOutBranch(lane.worktreePath), resolveCommit(lane.worktreePath, "HEAD")]);
        if (selected.checkout !== branchRef || branchRef !== after || selected.tip !== tip) throw switchBranch("checkout_changed");
      }
      if (ignoredOf && (pack || stored || restoredHere.has(laneId))) {
        // A failed work read cannot establish ownership, even on the correct
        // branch. A cap or stop can also leave no selection without a read error.
        if (!selected) {
          throw new LaneBackupRefused(
            `${BRAND.NAME} couldn't verify the lane's branch. Resolve the lane's save problem, then retry to back up ignored files.`,
            "failed", workReport.failurePhase === "read" ? "read" : "ignored",
            workReport.failurePhase === "read" ? "work_unread" : "ownership_unverified",
          );
        }
        if (branchRef && selected.branch !== branchRef) {
          throw new LaneBackupRefused(WORK_ON_TWO_BRANCHES_SENTENCE, "failed", "branch_diverged", "ignored_branch");
        }
        // With both tips pushed there may be no work row. Restore still uses
        // the recorded lane branch. A rename removes that ref altogether.
        if (branchRef && lane.branch) {
          const recorded = localBranchNamesOfLaneRef(lane.branch);
          if (!recorded.includes(branchRef)) {
            for (const name of recorded) if (await hasLocalBranch(lane.worktreePath, name)) throw switchBranch();
          }
        }
      }
      // A commit or delete also removes copies restored here. An empty list
      // on another checkout does not prove those files were deleted there.
      if (ignoredOf && (stored || restoredHere.has(laneId))) {
        const copies = [...(stored ? [stored] : []), ...(restoredHere.get(laneId) ?? [])];
        let owner = branchRef;
        if (!owner && !pack && lane.branch) {
          // Detached at the recorded branch's exact tip still sees that checkout.
          const name = branchNameFromLaneRef(lane.branch);
          const head = await resolveCommit(lane.worktreePath, "HEAD");
          if (head && head === await resolveCommit(lane.worktreePath, `refs/heads/${name}`)) owner = name;
        }
        if (!owner) throw switchBranch();
        for (const copy of copies) {
          const previous = copy.ignoredOf?.branchRef;
          // A fresh upload can refresh a renamed repository or branch, or a
          // legacy copy with no owner. Absence alone never proves a rename.
          if (!pack) {
            if (copy.projectKey !== lane.projectKey || copy.ignoredOf?.laneId !== lane.laneId || previous !== owner) throw switchBranch();
          } else if (previous && previous !== owner && await hasLocalBranch(lane.worktreePath, previous)) {
            throw switchBranch();
          }
        }
      }
      if (!pack) {
        if (stored || restoredHere.has(laneId)) await drop(laneId);
        return;
      }
      // Without a branch the restore would refuse these files. Keep the computer and any earlier copy.
      if (ignoredOf && !ignoredOf.branchRef) throw switchBranch();
      report.fingerprint = pack.fingerprint;
      if (stored?.fingerprint === pack.fingerprint) {
        report.state = "unchanged";
      } else {
        const work = own.get(lane.laneId);
        // The cap of a lane counts both of its entries.
        if (pack.bundle.byteLength + (work ? work.bundleBytes + work.patchBytes : 0) > CLOUD_BACKUP_MAX_BYTES) throw new IgnoredFilesDontFit("ignored_combined");
        // No commit and no count: an older DAEX reads this entry as one with no work, and git is never asked about it.
        const facts: CloudLaneBackupFacts = { branchRef: null, laneName: null, projectKey: lane.projectKey, headSha: EMPTY_TREE_SHA, snapshotSha: null, baseSha: EMPTY_TREE_SHA, commits: 0, files: 0, ...(ignoredOf ? { ignoredOf } : {}) };
        await upload(laneId, pack.fingerprint, { bundle: pack.bundle, patch: Buffer.alloc(0), facts });
        report.state = "saved";
      }
      reports.push(report);
    } catch (error) {
      ignoredLeft = true;
      reports.push(report);
      fail(lane, report, error instanceof IgnoredFilesDontFit ? new LaneBackupRefused(error.message, "too_large", undefined, error.reason) : error, "ignored");
    }
  };
  // The lanes first: the time can end during a long list of old branches, and today's work is in the lanes.
  const workEntries = await saveAll(listed.lanes);
  for (const entry of workEntries) if (!entry.lane.folderGone) await saveIgnored(entry);
  summary.ignoredFilesLeft = ignoredLeft;
  await readBranches();
  await saveAll(branches);
  // A lane with neither a folder nor a known branch is saved only by the backup it has; without one, the report isn't current.
  for (const laneId of listed.missing ?? []) {
    let failurePhase: CloudBackupFailurePhase = "missing_folder";
    const backup = await ownOf(laneId).catch((error: unknown) => {
      failurePhase = "read";
      readFailed = true;
      logger.warn("cloud.lane_backup_read_failed", backupFailure(error));
      return undefined;
    });
    reports.push(backup
      ? { laneId, state: "unchanged", fingerprint: backup.fingerprint }
      : { laneId, state: "failed", reason: CLOUD_BACKUP_MISSING_FOLDER_SENTENCE, failurePhase });
    if (backup) summary.unchanged += 1;
    else summary.failed += 1;
  }
  // In a round that read everything and saved all it found, each local commit is on GitHub or in a backup of this
  // round. After any other round, a backup can be the only copy, so git is asked, and "can't tell" keeps it.
  const allSaved = complete && summary.failed === 0;
  const mayGo = async (laneId: string, saving?: { folder: string; tip: string }): Promise<boolean> =>
    allSaved || await onlyCopiesOf(laneId, saving).then((only) => only.length === 0, (error: unknown) => {
      logger.warn("cloud.lane_backup_copy_check_failed", backupFailure(error));
      return false;
    });
  for (const { lane, report, saving } of leaving) {
    if (!(await mayGo(lane.laneId, saving))) continue;
    try {
      await drop(lane.laneId);
    } catch (error) {
      summary.clean -= 1;
      fail(lane, report, error, "cleanup");
    }
  }
  // A lane gone from a complete list was deleted on the computer: its backup goes too.
  // A lane ADE still has with its folder missing is not deleted: its backup may be the only copy.
  // A branch that is no longer listed was deleted or is on GitHub now: so do the copies this computer restored it from.
  const prune = async (laneId: string): Promise<void> => {
    await drop(laneId).catch((error: unknown) => {
      logger.warn("cloud.lane_backup_prune_failed", backupFailure(error));
    });
  };
  if (!allSaved) {
    // Commits kept for a branch that has them in its own copy now, and a staged version that is no more.
    for (const laneId of [...own.keys()]) {
      if ((laneId.startsWith(KEPT_COMMITS_ID_PREFIX) || noStaged.has(laneId)) && await mayGo(laneId)) await prune(laneId);
    }
  } else {
    const lanesHere = [...listed.lanes, ...branches].map((lane) => lane.laneId).concat(listed.missing ?? []);
    // A lane's staged version stays too, until the lane was read without one.
    const here = new Set([...lanesHere, ...lanesHere.map(stagedVersionId).filter((id) => !noStaged.has(id)), ...lanesHere.map(ignoredCopyId), ...listed.lanes.map(ignoredIdOf)]);
    for (const laneId of new Set([...own.keys(), ...[...restoredHere.keys()].filter(isExtraCopy)])) {
      // With a lane's folder gone, its project's may be too, and then nobody could list the branches.
      if (here.has(laneId) || (isExtraCopy(laneId) && listed.missing?.length)) continue;
      await prune(laneId);
    }
  }
  // The server refuses a longer list whole. A branch the server has a copy of needs no line in it, then a clean lane.
  const isSaved = (report: CloudBackupLaneReport): boolean => report.state === "saved" || report.state === "unchanged";
  let named = reports;
  if (named.length > CLOUD_BACKUP_MAX_REPORT_LANES) named = named.filter((report) => !isExtraCopy(report.laneId) || !isSaved(report));
  if (named.length > CLOUD_BACKUP_MAX_REPORT_LANES) named = named.filter((report) => report.state !== "clean");
  const lanes = named.length <= CLOUD_BACKUP_MAX_REPORT_LANES ? named : [
    { laneId: "too-many", state: "failed" as const, reason: `This computer has ${named.length} lanes and branches with work to name, and ${BRAND.NAME} can name ${CLOUD_BACKUP_MAX_REPORT_LANES}. Push or delete the ones you don't need.` },
    ...named.slice(0, CLOUD_BACKUP_MAX_REPORT_LANES - 1),
  ];
  const told = {
    instanceId, reportId, complete: complete && lanes === named, lanes, ignoredSaved: !ignoredLeft,
    ...(interrupted && !readFailed && lanes === named ? { interrupted: true } : {}),
    ...(listed.archivedAt !== undefined ? { archivedAt: listed.archivedAt } : {}),
    ...(listed.lanesInUse ? { lanesInUse: listed.lanesInUse } : {}),
  };
  try {
    const answer = await twice(() => api.reportLaneBackups(told));
    if (answer) {
      summary.reportId = reportId;
      summary.state = answer.state;
      if (answer.state === "current") {
        deps.onSaved?.(async () => {
          await twice(() => {
            const deletedCodexCliIds = answer.unverifiedCodexCliIds?.length
              ? deps.confirmedCliDeletes?.(answer.unverifiedCodexCliIds) : undefined;
            return api.reportLaneBackups({ ...told, allSaved: true, ...(deletedCodexCliIds?.length ? { deletedCodexCliIds } : {}) });
          });
        });
      }
    }
  } catch (error) {
    logger.warn("cloud.lane_backup_report_failed", backupFailure(error));
  }
  const { state, saved, unchanged, clean, failed, ignoredFilesLeft } = summary;
  logger.info("cloud.lane_backups", { state, saved, unchanged, clean, failed, ignoredFilesLeft, lanes: reports.length, complete });
  return summary;
}

export type LaneRestoreOutcome =
  | "none"
  | "applied"
  | "already_here"
  | "kept_newer_local_work"
  | "kept_branch_differs"
  | "failed";

/** A live fork can have backups of secondary lanes. Marking one restored would let our next save prune it. */
function retiredSources(computers: CloudInstance[], destination: string) {
  const liveKeys = new Set([destination.toLowerCase()]);
  const liveIds = new Set<string>();
  for (const computer of computers) {
    liveIds.add(computer.id);
    const key = computer.metadata[CLOUD_MACHINE_KEY_METADATA]?.trim();
    if (key) liveKeys.add(key.toLowerCase());
  }
  const retiredKey = (key: string | null | undefined): key is string => !!key && !liveKeys.has(key.toLowerCase());
  const retiredCopy = (copy: CloudLaneBackup) => retiredKey(copy.machineKey) && (!copy.instanceId || !liveIds.has(copy.instanceId));
  return { retiredKey, retiredCopy };
}

/** A lane id, branch and Git base can all be shared by a fork. Check the checkout before ranking. */
async function newestRetiredLaneCopy(
  { api, machineKey, laneId, projectRoot, worktreePath }: {
    api: CloudApiClient; machineKey: string; laneId: string; projectRoot: string; worktreePath?: string;
  },
  branch: string,
): Promise<{ backup?: CloudLaneBackup; hasUnmatched: boolean }> {
  const candidates = (await api.laneBackups(laneId)).filter((entry) => entry.laneId === laneId && entry.machineKey !== machineKey);
  if (!candidates.length) return { hasUnmatched: false };
  // An unreadable computer list fails the restore just like an unreadable backup list.
  const { retiredCopy } = retiredSources(await api.listComputers(), machineKey);
  const retired = candidates.filter(retiredCopy);
  if (!retired.length) return { hasUnmatched: false };
  const own = accountRepoScopeKey(readGitOriginUrl(projectRoot));
  const keys = new Set(own ? provedRepositoryKeysHere(own) : []);
  const matches = (origin: string | null) => {
    const key = accountRepoScopeKey(origin);
    return key !== null && keys.has(key);
  };
  // A local move must retain unmatched work. Missing identities never prove a match, even two missing ones.
  if (!branch || !own || (worktreePath && !matches(readGitOriginUrl(worktreePath)))) return { hasUnmatched: true };
  const matching = retired.filter((entry) => entry.branchRef === branch && matches(entry.projectKey));
  const backup = matching.sort((a, b) => b.savedAt - a.savedAt)[0];
  // Keep all backups on a partial match, including when talking to an older Worker.
  return { backup, hasUnmatched: matching.length !== retired.length };
}

type LaneRestoreArgs = {
  api: CloudApiClient;
  /** The cloud computer that restores; null for a local move, which sends its receipt only after the chats arrive. */
  instanceId: string | null;
  machineKey: string;
  laneId: string;
  worktreePath: string;
  projectRoot: string;
  logger: Logger;
};

/** Diagnostics must never delay startup, consume a saved copy or fail a restore on an older server. */
export function reportCloudRestore(api: CloudApiClient, instanceId: string | null, result: CloudRestoreResult): void {
  if (instanceId) void Promise.resolve().then(() => api.reportCloudRestore(instanceId, result)).catch(() => undefined);
}

/**
 * When a lane starts on this computer: the newest backup of the same lane
 * from a retired machine, applied when the lane lacks its work. Never over
 * newer local work: uncommitted changes the backup doesn't hold, commits past
 * the backup, or a branch that went another way leave the lane as it is (the
 * backup stays). A backup the lane holds now is marked restored, so it goes
 * once the lane's work is on GitHub or a newer backup replaces it.
 */
export async function restoreLaneBackupIfNeeded(args: LaneRestoreArgs): Promise<LaneRestoreOutcome> {
  let problem: CloudRestoreResult | undefined;
  try {
    const { outcome } = await restoreLaneBackupWithRetention(args, reason => { problem = reason; });
    if (outcome !== "none") reportCloudRestore(args.api, args.instanceId, problem ?? (outcome === "failed" ? "git_failed" : outcome));
    return problem === "tree_mismatch" ? "failed" : outcome;
  } catch (error) {
    reportCloudRestore(args.api, args.instanceId, "git_failed");
    throw error;
  }
}

/** A local move may acknowledge only the version verified in the destination checkout. */
export async function restoreLaneBackupWithRetention(args: LaneRestoreArgs, onProblem?: (reason: "tree_mismatch" | "mark_failed") => void): Promise<{ outcome: LaneRestoreOutcome } & Omit<CloudLaneMovedRequest, "toMachineKey">> {
  const { api, laneId, logger } = args;
  const cwd = args.worktreePath;
  const branch = await checkedOutBranch(cwd) ?? "";
  const { backup, hasUnmatched } = await newestRetiredLaneCopy(args, branch);
  if (!backup) {
    if (!hasUnmatched) return { outcome: "none", keepBackups: false };
    logger.info("cloud.lane_restore_skipped", { laneId, why: "project_or_branch" });
    return { outcome: "kept_branch_differs", keepBackups: true };
  }
  const verified = !args.instanceId && !hasUnmatched
    ? { verifiedGit: { machineKey: backup.machineKey, fingerprint: backup.fingerprint } } : {};
  const tip = backup.headSha;
  const snapshot = backup.snapshotSha;
  const head = snapshot ?? tip;
  const markRestored = async () => {
    if (!args.instanceId) return;
    await api.markLaneBackupRestored(backup.machineKey, laneId, args.instanceId, backup.fingerprint).catch((error: unknown) => {
      onProblem?.("mark_failed");
      logger.warn("cloud.lane_restore_mark_failed", { laneId, error: errorText(error) });
    });
  };
  // Every part, checked against the size the server committed.
  const content = await readBackupBundleParts(api, backup.machineKey, laneId, backup.bundleParts);
  if (content.byteLength !== backup.bundleBytes) throw new Error("This lane's saved work arrived damaged.");
  // Saved from a project that started with no commit, for a copy that has none yet.
  const current = (await resolveCommit(cwd, "HEAD")) ?? (await hasNoCommitYet(cwd) ? await startBranchAtFirstCommit(cwd, branch) : null);
  if (!current) return { outcome: "failed", keepBackups: true };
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
        return { outcome: "already_here", keepBackups: hasUnmatched, ...verified };
      }
      if (current === tip) {
        const worktreeTree = await readHandoffWorkingTreeSha({ worktreePath: cwd });
        if (worktreeTree === await git(cwd, ["rev-parse", `${snapshot}^{tree}`])) {
          await markRestored();
          return { outcome: "already_here", keepBackups: hasUnmatched, ...verified };
        }
        if (dirty) return { outcome: "kept_newer_local_work", keepBackups: true };
      } else {
        // The lane went on past the backup's commits: its own work is newer.
        return { outcome: "kept_newer_local_work", keepBackups: true };
      }
    } else if ((await isAncestor(cwd, current, tip)) !== true) {
      logger.info("cloud.lane_restore_skipped", { laneId, why: "diverged" });
      return { outcome: "kept_branch_differs", keepBackups: true };
    } else if (dirty) {
      return { outcome: "kept_newer_local_work", keepBackups: true };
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
    const arrived = (await resolveCommit(cwd, "HEAD")) === tip
      && (snapshot === null || (await readHandoffWorkingTreeSha({ worktreePath: cwd })) === await git(cwd, ["rev-parse", `${snapshot}^{tree}`]));
    if (arrived) await markRestored();
    else {
      onProblem?.("tree_mismatch");
      logger.warn("cloud.lane_restore_incomplete", { laneId });
    }
    logger.info("cloud.lane_restored", { laneId, commits: backup.commits, files: backup.files, arrived });
    return { outcome: "applied", keepBackups: hasUnmatched || !arrived, ...(arrived && verified) };
  } finally {
    await runGit(["update-ref", "-d", tempRef], { cwd, timeoutMs: 15_000 });
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

type LaneListRuntime = {
  projectRoot: string;
  laneService: { list: (args: { includeArchived: boolean; includeStatus: boolean }) => Promise<Array<{ id: string; name: string; worktreePath: string; branchRef: string; laneType?: string; archivedAt?: string | null }>> };
};

/** `archivedAt`: null for a lane in use; left out for the main folder, which has no archive. A list from before it was kept says nothing. */
type CachedLane = { laneId: string; laneName: string | null; worktreePath: string; branch: string | null; archivedAt?: string | null; primary?: boolean };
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
      deps.logger.warn("cloud.lane_backup_cache_write_failed", backupFailure(error));
    }
  };
  return async () => {
    const cache = readCache();
    const next: LaneCache = { v: 2, projects: {} };
    const lanes: BackupLane[] = [];
    const missing: string[] = [];
    const listedProjects: NonNullable<LaneList["projects"]> = [];
    let complete = true;
    const archivedAt: number[] = [];
    const lanesInUse: string[] = [];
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
            .map((lane) => ({ laneId: lane.id, laneName: lane.name ?? null, worktreePath: lane.worktreePath, branch: lane.branchRef || null, ...(lane.laneType === "primary" ? { primary: true } : { archivedAt: lane.archivedAt ?? null }) }));
        }
        next.projects[project.projectId] = { stamp, lanes: rows };
        const key = runtime ? deps.projectKey(runtime.projectRoot) : null;
        // The branches themselves are read from git in each round, never kept in the file.
        if (fs.existsSync(project.rootPath)) listedProjects.push({ rootPath: project.rootPath, projectKey: key ?? deps.projectKey(project.rootPath), laneRefs: rows.map((row) => row.branch) });
        for (const row of rows) {
          if (!row.primary) {
            const at = row.archivedAt ? Date.parse(row.archivedAt) : Number.NaN;
            if (Number.isFinite(at)) archivedAt.push(at);
            else lanesInUse.push(row.laneId);
          }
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
        deps.logger.warn("cloud.lane_backup_project_unreadable", backupFailure(error));
      }
    }
    writeCache(next);
    return { complete, lanes, missing, projects: listedProjects,
      ...(complete ? { archivedAt: !lanesInUse.length && archivedAt.length ? Math.max(...archivedAt) : null, lanesInUse } : {}),
    };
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
  const remote = await runGitWithGithubAuthFallback(["ls-remote", "--heads", "origin", `refs/heads/${branch}`], { cwd, timeoutMs: 30_000, env: READ_ENV });
  if (remote.exitCode === 0 && remote.stdout.trim()) return { created: false };
  const { backup } = await newestRetiredLaneCopy(args, branch);
  const local = await resolveCommit(cwd, `refs/heads/${branch}`);
  if (!backup) {
    // No backup and not on GitHub: the lane had nothing GitHub lacked when its
    // computer went (a lane with no commits of its own is never pushed, and a
    // merged branch GitHub deleted counts as saved). It starts again at the
    // repository's default branch, where that work is, instead of failing.
    // A retry finds the branch it made there, so it is still not published.
    // A remote that gave no answer is no "not on GitHub": the person tries again.
    if (remote.exitCode !== 0) return { created: false };
    let base = await resolveCommit(cwd, "refs/remotes/origin/HEAD");
    if (!base) {
      // Nothing is online yet (a protected branch refused DAEX's empty first commit): the lane starts empty again.
      const heads = await runGitWithGithubAuthFallback(["ls-remote", "--heads", "origin"], { cwd, timeoutMs: 30_000, env: READ_ENV });
      if (heads.exitCode !== 0 || heads.stdout.trim() || !await writeFirstCommit(cwd)) return { created: false };
      base = FIRST_COMMIT.oid;
    }
    if (local && local !== base) return { created: false };
    if (!local) await git(cwd, ["update-ref", `refs/heads/${branch}`, base, ""]);
    if (base === FIRST_COMMIT.oid) return { created: true, branch };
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

/** Whether a local branch has this commit. False when the commit is not here. */
async function isOnLocalBranch(cwd: string, commit: string): Promise<boolean> {
  const read = await runGit(["for-each-ref", "--count=1", "--format=%(refname)", `--contains=${commit}`, "refs/heads"], { cwd, timeoutMs: 30_000, env: { ...READ_ENV, ...GIT_NO_LAZY_FETCH_ENV } });
  return read.exitCode === 0 && Boolean(read.stdout.trim());
}

/** Makes the local branch `branch`, which is not here, at the backup's commits (null: puts them in the list of stashes). Never moves one that appeared meanwhile. */
async function makeBranchFromBackup(args: { api: CloudApiClient; cwd: string; backup: CloudLaneBackup; branch: string | null }): Promise<void> {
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
    if (args.branch) await git(cwd, ["update-ref", `refs/heads/${args.branch}`, backup.headSha, ""]);
    else await git(cwd, ["stash", "store", "--quiet", "-m", (backup.laneName ?? "").replace(STASH_TITLE, "") || "stash", backup.headSha]);
  } finally {
    await runGit(["update-ref", "-d", tempRef], { cwd, timeoutMs: 15_000 });
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/** What of a lane's saved work didn't come back here. Its copies stay stored. */
export type SavedWorkLeft = {
  /** Files that git ignores which are not here: another file is in the way, or this computer couldn't write them. */
  files: number;
  /** A saved copy that couldn't be read or put back: trying again can help. */
  failed: boolean;
};

/** A saved copy's bytes, asked for again after a dropped connection. */
async function readPartsPatiently(api: CloudApiClient, backup: CloudLaneBackup): Promise<Buffer> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await readBackupBundleParts(api, backup.machineKey, backup.laneId, backup.bundleParts);
    } catch (error) {
      if (tries === 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, tries * 500));
    }
  }
}

/**
 * The files that git ignored in the lane, and in the main folder of its old
 * computer, put back. The main folder's go to the main folder of a cloud
 * computer; on the person's own machine that folder is theirs, so they go to
 * the lane, where the lane's own file wins. Local moves leave both copies
 * for /moved, after all chats arrive. Only the server knows whether another
 * lane still needs the main folder's files.
 */
async function restoreIgnoredOf(
  args: Parameters<typeof restoreUnownedBranches>[0],
  source: { key: string; project?: string; branch?: string },
  retiredCopy: (entry: CloudLaneBackup) => boolean,
): Promise<SavedWorkLeft & { restored?: boolean }> {
  const { api, laneId, logger } = args;
  const result: SavedWorkLeft & { restored?: boolean } = { files: 0, failed: false };
  try {
    // Absence on this machine is an answer. A copy made on an earlier one may have been removed since.
    const project = normalizeGitRemoteIdentity(readGitOriginUrl(args.projectRoot));
    const expectedProject = normalizeGitRemoteIdentity(source.project) ?? project;
    const mainId = mainFolderIgnoredCopyId(expectedProject, args.projectRoot);
    const held = (await api.laneBackups(null, source.key, true)).filter((entry) =>
      entry.machineKey === source.key && entry.restoredByMachineKey !== args.machineKey && entry.laneId.startsWith(IGNORED_FILES_ID_PREFIX));
    const ofLane = held.find((entry) => entry.laneId === ignoredCopyId(laneId));
    const ofMain = held.find((entry) => entry.laneId === mainId);
    const uncertain = { files: 0, failed: true };
    // A main-folder copy has no lane owner. A path-only key can't identify a project on another computer.
    if (held.some((entry) => !entry.ignoredOf && (!expectedProject || (!ofMain && !entry.projectKey)
      || (entry.projectKey === expectedProject && entry.laneId !== mainId)))) return uncertain;
    if (!ofLane && !ofMain) return result;
    // A live source may only be identifiable by instance id. Neither copy may be installed or marked then.
    if ((ofLane && !retiredCopy(ofLane)) || (ofMain && !retiredCopy(ofMain))) return uncertain;

    // Check both before writing either: on a local move they share the destination. A missing worktree's
    // Git commands can answer for its parent, so require the worktree itself to be a checkout root.
    if (!project || project !== expectedProject || normalizeGitRemoteIdentity(readGitOriginUrl(args.worktreePath)) !== project
      || await git(args.worktreePath, ["rev-parse", "--show-prefix"])) return uncertain;
    if (ofMain && (ofMain.projectKey !== project || ofMain.ignoredOf)) return uncertain;
    const head = await git(args.worktreePath, ["symbolic-ref", "--quiet", "HEAD"]);
    if (source.branch && !localBranchNamesOfLaneRef(source.branch).some((name) => head === `refs/heads/${name}`)) return uncertain;
    if (ofLane && (ofLane.projectKey !== project || ofLane.ignoredOf?.laneId !== laneId
      || !ofLane.ignoredOf.branchRef || head !== `refs/heads/${ofLane.ignoredOf.branchRef}`)) return uncertain;
    for (const [backup, folder] of [[ofLane, args.worktreePath], [ofMain, args.instanceId ? args.projectRoot : args.worktreePath]] as const) {
      if (!backup) continue;
      const cwd = await git(folder, ["rev-parse", "--show-toplevel"]);
      const put = await restoreIgnoredFiles(cwd, await readPartsPatiently(api, backup));
      // On the person's own machine no setup follows.
      if (backup === ofLane && args.instanceId) holdRestoredFiles(cwd, put.atSetupStart);
      const left = put.failed + put.left;
      logger.info("cloud.ignored_files_restored", { laneId, files: put.files, left });
      result.files += left;
      if (put.files > 0) result.restored = true;
      if (put.failed > 0) result.failed = true;
      if (left > 0 || !args.instanceId) continue;
      await api.markLaneBackupRestored(backup.machineKey, backup.laneId, args.instanceId, backup.fingerprint);
    }
  } catch (error) {
    logger.warn("cloud.ignored_files_restore_failed", { laneId, error: errorText(error).slice(0, 200) });
    result.failed = true;
  }
  return result;
}

/**
 * With a lane that comes back on another computer: the branches no lane named
 * on its old computer and the staged versions of its lanes, made here again from that computer's backups of the
 * same project. A branch that exists here is never touched. The backup goes
 * as a lane's does: a cloud computer marks it restored, and its next save
 * deletes it once its own copy is stored or the commits are on GitHub; the
 * person's own machine, which saves no copies, deletes it when the branch is
 * here. Never throws: a backup that could not be used stays, and the answer
 * says that something is not back.
 */
export async function restoreUnownedBranches(args: {
  api: CloudApiClient;
  /** The cloud computer that restores; null on the person's own machine. */
  instanceId: string | null;
  machineKey: string;
  laneId: string;
  /** A local move reads these from the kept record. A cloud launch uses its own instance's metadata. */
  formerMachineKey?: string | null;
  keptBranch?: string;
  keptProject?: string | null;
  /** The lane's folder here: its files that git ignores go there. */
  worktreePath: string;
  projectRoot: string;
  logger: Logger;
}): Promise<SavedWorkLeft> {
  const { api, laneId, projectRoot: cwd, logger } = args;
  let restoredExtra = false;
  let branchHeld = false;
  let branchFailed = false;
  const result: SavedWorkLeft = { files: 0, failed: false };
  try {
    // A lane with nothing off GitHub has no backup that names its old computer; this computer's own record does when the
    // lane was kept without one, and its saved chats and CLIs do, each once no computer has that key.
    const stagedId = stagedVersionId(laneId);
    const projectKey = normalizeGitRemoteIdentity(readGitOriginUrl(cwd));
    const [laneCopies, stagedCopies, chats, clis, computers] = await Promise.all([
      api.laneBackups(laneId),
      api.laneBackups(stagedId),
      api.savedChats({ laneId, notMachineKey: args.machineKey, limit: 100 }),
      api.savedSessions({ laneId, notMachineKey: args.machineKey }),
      api.listComputers(),
    ]);
    // A failed list goes to the outer catch before any import, mark or forget.
    const { retiredKey, retiredCopy } = retiredSources(computers, args.machineKey);
    // Git branches and stashes can come from several old machines. Only the kept lane can authorize
    // putting ignored files back. Neither a timestamp nor a saved chat establishes that ownership.
    const destinations = computers.filter((computer) => computer.id === args.instanceId);
    const destination = destinations.length === 1 ? destinations[0]?.metadata : undefined;
    const metadata = destination?.[CLOUD_LANE_METADATA.laneId] === laneId ? destination : undefined;
    const sourceKey = args.instanceId ? metadata?.[CLOUD_KEPT_LANE_MACHINE_KEY_METADATA] : args.formerMachineKey;
    const destinationKey = metadata?.[CLOUD_MACHINE_KEY_METADATA];
    if (retiredKey(sourceKey) && (!destinationKey || destinationKey.toLowerCase() === args.machineKey.toLowerCase())) {
      const ignored = await restoreIgnoredOf(args, {
        key: sourceKey,
        project: metadata?.[CLOUD_LANE_METADATA.projectOrigin] ?? args.keptProject ?? undefined,
        branch: metadata?.[CLOUD_LANE_METADATA.branch] ?? args.keptBranch,
      }, retiredCopy);
      if (ignored.failed || ignored.files || ignored.restored) {
        reportCloudRestore(api, args.instanceId, ignored.failed ? "files_failed" : ignored.files ? "files_left" : "files_applied");
      }
      result.files += ignored.files;
      result.failed ||= ignored.failed;
    } else if (sourceKey) {
      reportCloudRestore(api, args.instanceId, "files_failed");
      result.failed = true;
    } else {
      // With no former key, warn about possible work left behind, never take it. Live machines keep their own copies.
      const leftBehind = async (id: string): Promise<boolean> => {
        const copies = await api.laneBackups(id, null, true).catch(() => null);
        return !copies || copies.some((copy) => copy.laneId === id && retiredCopy(copy));
      };
      result.failed = await leftBehind(ignoredCopyId(laneId))
        || (!args.instanceId && await leftBehind(mainFolderIgnoredCopyId(projectKey, cwd)));
      if (result.failed) reportCloudRestore(api, args.instanceId, "files_failed");
    }
    // Only Git copies can identify an earlier Git source. Its project never substitutes for the checkout's.
    const former = [...laneCopies, ...stagedCopies]
      .filter((entry) => (entry.laneId === laneId || entry.laneId === stagedId)
        && retiredCopy(entry) && (!entry.projectKey || entry.projectKey === projectKey))
      .sort((a, b) => b.savedAt - a.savedAt)[0];
    const oldKeys = new Set([
      args.formerMachineKey,
      former?.machineKey,
      ...[...chats.chats, ...(clis?.sessions ?? [])].filter((row) => row.laneId === laneId).map((row) => row.machineKey),
      metadata?.[CLOUD_KEPT_LANE_MACHINE_KEY_METADATA],
    ].filter(retiredKey));
    for (const oldKey of oldKeys) {
      // The lane's own staged version is known by its id, also when its save couldn't read the project's address. That
      // of another lane waits for that lane: a computer that took it would let go of the copy the lane still needs.
      const isKept = (entry: CloudLaneBackup): boolean => entry.laneId.startsWith(KEPT_COMMITS_ID_PREFIX);
      const isStash = (entry: CloudLaneBackup): boolean => entry.laneId.startsWith(STASH_ID_PREFIX);
      // A match through restoredByMachineKey can still belong to a live computer. Check the actual owner too.
      const copies = (await api.laneBackups(null, oldKey)).filter((entry) => retiredCopy(entry)
        && (entry.machineKey === oldKey || entry.restoredByMachineKey === oldKey)
        && (entry.laneId === stagedId
          ? !entry.projectKey || entry.projectKey === projectKey
          : entry.laneId.startsWith(UNOWNED_BRANCH_ID_PREFIX) && !!projectKey && entry.projectKey === projectKey))
        // Kept commits last: the branch that has them may be back by then. Stashes in their old order.
        .sort((a, b) => Number(isKept(a)) - Number(isKept(b)) || Number(isStash(a)) - Number(isStash(b)) || (isStash(a) ? a.savedAt - b.savedAt : 0));
      const settle = async (backup: CloudLaneBackup): Promise<void> => {
        if (args.instanceId) await api.markLaneBackupRestored(backup.machineKey, backup.laneId, args.instanceId, backup.fingerprint);
        else await api.forgetLaneBackup(backup.machineKey, backup.laneId);
        restoredExtra = true;
        logger.info("cloud.branch_restored", { laneId: backup.laneId, commits: backup.commits });
      };
      for (const backup of copies) {
        try {
          if (!backup.branchRef) continue;
          if (isStash(backup)) {
            // This computer brought it back before: when it is gone now, the person took it out of the list.
            if (backup.restoredByMachineKey === args.machineKey) continue;
            if (!(await readStashes(cwd)).some(({ tip }) => tip === backup.headSha)) await makeBranchFromBackup({ api, cwd, backup, branch: null });
            await settle(backup);
            continue;
          }
          const isPerson = !isKept(backup) && backup.laneId !== stagedId;
          let branch: string | null = null;
          let isHere = isKept(backup) && await isOnLocalBranch(cwd, backup.headSha);
          // A name DAEX gave, or one it couldn't read, gets a number while a branch with other commits has it. A person's own branch keeps its name or stays stored.
          for (let count = 1; !isHere && !branch && count <= (isPerson && !isUnreadableName(backup.branchRef) ? 1 : 50); count += 1) {
            const name = count === 1 ? backup.branchRef : `${backup.branchRef}-${count}`;
            const local = await resolveCommit(cwd, `refs/heads/${name}`);
            if (!local && await hasLocalBranch(cwd, name)) throw new Error(`${BRAND.NAME} couldn't read the branch ${name}.`);
            if (!local) branch = name;
            else isHere = local === backup.headSha || (await isAncestor(cwd, backup.headSha, local)) === true;
          }
          if (!isHere && !branch) {
            branchHeld = true;
            logger.info("cloud.branch_restore_skipped", { laneId: backup.laneId, why: "branch_differs" });
            continue;
          }
          if (branch) await makeBranchFromBackup({ api, cwd, backup, branch });
          await settle(backup);
        } catch (error) {
          logger.warn("cloud.branch_restore_failed", { laneId: backup.laneId, error: errorText(error).slice(0, 200) });
          branchFailed = true;
        }
      }
    }
  } catch (error) {
    logger.warn("cloud.branch_restore_failed", { laneId, error: errorText(error).slice(0, 200) });
    branchFailed = true;
  }
  result.failed ||= branchFailed;
  if (branchFailed || branchHeld || restoredExtra) {
    reportCloudRestore(api, args.instanceId, branchFailed ? "extra_work_failed" : branchHeld ? "kept_extra_branch" : "extras_applied");
  }
  return result;
}

/** What didn't come back, for the person: counts only, never a file's name. Null with everything here. */
export function savedWorkLeftSentence(left: SavedWorkLeft): string | null {
  if (left.files > 0) {
    return left.files === 1
      ? "One file that Git ignores (such as .env) didn't come back: another file is in its place, or this computer couldn't write it."
      : `${left.files} files that Git ignores (such as .env) didn't come back: other files are in their place, or this computer couldn't write them.`;
  }
  return left.failed ? `${BRAND.NAME} couldn't bring back all of this lane's saved work.` : null;
}
