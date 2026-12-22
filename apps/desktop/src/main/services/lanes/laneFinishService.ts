import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { containsSecretToken } from "../../../shared/secretTokenShapes";
import { BRAND } from "../../../shared/brand";
import { codedError } from "../../../shared/codedError";
import { isIgnoredAutoSavePath, isSecretFileName } from "../git/daexAutoSaveService";
import { runGit, runGitMergeTree } from "../git/git";
import { runGitWithGithubAuthFallback } from "../git/gitTransportAuth";
import { pathKey } from "../shared/pathCompare";
import type { Logger } from "../logging/logger";

/**
 * Safe off-worktree Merge-to-main (`finishLane`) and non-destructive Undo
 * (`undoLaneFinish`) for non-GitHub projects (and DAEX-hosted / local projects).
 *
 * Design invariants:
 * - NEVER force-push `main` (`git push --force` / `git reset --hard` forbidden).
 * - NEVER leave the primary worktree dirty or half-merged.
 * - Every merge is computed off-worktree via `runGitMergeTree` + `git commit-tree`.
 * - NEVER writes fake rows into `pull_requests`.
 */

const MAX_MERGE_PUSH_ATTEMPTS = 3;
const FINISH_RECORDS_FILE = "lane-finishes.json";

export type LaneFinishRecord = {
  laneId: string;
  targetBranch: string;
  mergeCommitSha: string;
  parentMainSha: string;
  preReapplyMainSha?: string;
  laneSha: string;
  finishedAt: number;
  undoneAt: number | null;
  undoCommitSha: string | null;
};

export type LaneFinishResult =
  | {
      status: "merged";
      laneId: string;
      targetBranch: string;
      mergeCommitSha: string;
      parentMainSha: string;
      laneSha: string;
      primaryUpdated: boolean;
      primaryNeedsUpdate: boolean;
    }
  | {
      status: "already_merged";
      laneId: string;
      targetBranch: string;
      mergeCommitSha: string;
    }
  | {
      status: "conflict";
      laneId: string;
      targetBranch: string;
      conflictingFiles: string[];
    }
  | {
      status: "uncommitted_changes";
      laneId: string;
      files: string[];
    };

export type LaneUndoFinishResult =
  | {
      status: "undone";
      laneId: string;
      targetBranch: string;
      mergeCommitSha: string;
      undoCommitSha: string;
      primaryUpdated: boolean;
      primaryNeedsUpdate: boolean;
    }
  | {
      status: "conflict";
      laneId: string;
      targetBranch: string;
      mergeCommitSha: string;
      conflictingFiles: string[];
    };

export type OffWorktreeMergeCommitResult =
  | { ok: true; commitSha: string; treeOid: string; usedWriteTree: boolean }
  | { ok: false; fatal: boolean; conflictingFiles: string[]; stderr: string; usedWriteTree: boolean };

/** Per-project exclusive lock shared between `laneFinishService` and `publishCurrentProject`. */
const projectMutationLocks = new Map<string, Promise<unknown>>();

export async function withProjectMutationLock<T>(projectRoot: string, fn: () => Promise<T>): Promise<T> {
  const key = pathKey(path.resolve(projectRoot));
  const previous = projectMutationLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => gate, () => gate);
  projectMutationLocks.set(key, tail);
  await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (projectMutationLocks.get(key) === tail) projectMutationLocks.delete(key);
  }
}

function finishRecordsPath(projectRoot: string): string {
  return path.join(projectRoot, ".ade", "cache", FINISH_RECORDS_FILE);
}

function readAllFinishRecords(projectRoot: string): Record<string, LaneFinishRecord> {
  try {
    const raw = fs.readFileSync(finishRecordsPath(projectRoot), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, LaneFinishRecord>;
  } catch {
    return {};
  }
}

async function writeAllFinishRecords(projectRoot: string, records: Record<string, LaneFinishRecord>): Promise<void> {
  const filePath = finishRecordsPath(projectRoot);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(records, null, 2)}\n`, "utf8");
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.promises.rename(temp, filePath);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== "win32" || attempt >= 4 || !["EPERM", "EBUSY", "EACCES"].includes(code ?? "")) throw error;
        await new Promise((resolve) => setTimeout(resolve, 60 * 2 ** attempt));
      }
    }
  } finally {
    await fs.promises.rm(temp, { force: true }).catch(() => undefined);
  }
}

export function readLaneFinishRecord(projectRoot: string, laneId: string): LaneFinishRecord | null {
  return readAllFinishRecords(projectRoot)[laneId] ?? null;
}

/** True when a lane's last non-GitHub merge was undone, so auto-archive must NOT treat it as merged. */
export function isLaneFinishUndone(projectRoot: string, laneId: string): boolean {
  const record = readLaneFinishRecord(projectRoot, laneId);
  return Boolean(record && record.undoneAt != null);
}

async function resolveCommitIdentityEnv(cwd: string): Promise<NodeJS.ProcessEnv> {
  const [nameRes, emailRes] = await Promise.all([
    runGit(["config", "--get", "user.name"], { cwd, timeoutMs: 5_000 }).catch(() => ({ exitCode: 1, stdout: "" })),
    runGit(["config", "--get", "user.email"], { cwd, timeoutMs: 5_000 }).catch(() => ({ exitCode: 1, stdout: "" })),
  ]);
  const env: NodeJS.ProcessEnv = {};
  if (nameRes.exitCode !== 0 || !nameRes.stdout.trim()) {
    env.GIT_AUTHOR_NAME = BRAND.NAME;
    env.GIT_COMMITTER_NAME = BRAND.NAME;
  }
  if (emailRes.exitCode !== 0 || !emailRes.stdout.trim()) {
    env.GIT_AUTHOR_EMAIL = "noreply@ade-app.dev";
    env.GIT_COMMITTER_EMAIL = "noreply@ade-app.dev";
  }
  return env;
}

/**
 * Off-worktree `git merge-tree --write-tree` + `git commit-tree` helper.
 * Never mutates any checked-out working tree or index.
 */
type MergeArgs = {
  cwd: string;
  mergeBase: string;
  branchA: string;
  branchB: string;
  parents: readonly string[];
  message: string;
  exactMergeBase?: boolean;
};

// Older Git has no writable merge-tree (or no explicit merge base). Use a
// detached checkout and commit the resulting tree with the same real parents.
async function detachedMergeTree(args: MergeArgs): Promise<OffWorktreeMergeCommitResult> {
  const dir = path.join(os.tmpdir(), `daex-merge-${crypto.randomUUID()}`);
  const opts = { cwd: args.cwd, timeoutMs: 60_000 };
  const added = await runGit(["worktree", "add", "--detach", dir, args.branchA], opts);
  if (added.exitCode !== 0) throw new Error("Could not create a temporary merge worktree.");
  try {
    const temp = { ...opts, cwd: dir, env: await resolveCommitIdentityEnv(dir) };
    let command = ["merge", "--no-ff", "--no-commit", args.branchB];
    if (args.exactMergeBase) {
      // Apply exactly base..B to A. This also undoes a re-apply plus merge
      // as one change, even when main has received more commits since.
      const delta = await runGit(["commit-tree", `${args.branchB}^{tree}`, "-p", args.mergeBase, "-m", args.message], temp);
      if (delta.exitCode !== 0) throw new Error("Could not prepare the merge changes.");
      command = ["cherry-pick", "--no-commit", delta.stdout.trim()];
    }
    const merge = await runGit(command, temp);
    if (merge.exitCode !== 0) {
      const conflicts = await runGit(["diff", "--name-only", "--diff-filter=U", "-z"], temp);
      const conflictingFiles = conflicts.stdout.split("\0").filter(Boolean);
      return { ok: false, fatal: !conflictingFiles.length, conflictingFiles, stderr: merge.stderr, usedWriteTree: false };
    }
    const tree = await runGit(["write-tree"], temp);
    if (tree.exitCode !== 0) throw new Error("Could not write the merged tree.");
    return commitMergedTree(args, tree.stdout.trim(), false);
  } finally {
    await runGit(["worktree", "remove", "--force", dir], opts).catch(() => undefined);
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function mergeTreeCommit(args: MergeArgs): Promise<OffWorktreeMergeCommitResult> {
  const result = await runGitMergeTree({
    cwd: args.cwd,
    mergeBase: args.mergeBase,
    branchA: args.branchA,
    branchB: args.branchB,
    exactMergeBase: args.exactMergeBase,
  });
  if (!result.usedWriteTree) return detachedMergeTree(args);
  if (result.exitCode === 128) {
    return {
      ok: false,
      fatal: true,
      conflictingFiles: [],
      stderr: result.stderr.trim() || "git merge-tree failed",
      usedWriteTree: result.usedWriteTree,
    };
  }
  if (!result.treeOid || result.exitCode !== 0 || result.conflicts.length > 0) {
    return {
      ok: false,
      fatal: result.exitCode !== 1 && !result.treeOid,
      conflictingFiles: result.conflicts.map((conflict) => conflict.path),
      stderr: result.stderr.trim(),
      usedWriteTree: result.usedWriteTree,
    };
  }

  return commitMergedTree(args, result.treeOid, true);
}

async function commitMergedTree(args: MergeArgs, treeOid: string, usedWriteTree: boolean): Promise<OffWorktreeMergeCommitResult> {
  const identityEnv = await resolveCommitIdentityEnv(args.cwd);
  const parentArgs = args.parents.flatMap((sha) => ["-p", sha]);
  const commitRes = await runGit(["commit-tree", treeOid, ...parentArgs, "-m", args.message], {
    cwd: args.cwd,
    timeoutMs: 20_000,
    env: identityEnv,
  });
  if (commitRes.exitCode !== 0 || !commitRes.stdout.trim()) {
    return {
      ok: false,
      fatal: true,
      conflictingFiles: [],
      stderr: commitRes.stderr.trim() || "git commit-tree failed",
      usedWriteTree,
    };
  }
  return {
    ok: true,
    commitSha: commitRes.stdout.trim(),
    treeOid,
    usedWriteTree,
  };
}

function parseDirtyFiles(porcelainZ: string): string[] {
  const files: string[] = [];
  const parts = porcelainZ.split("\0");
  for (let i = 0; i < parts.length; i += 1) {
    const token = parts[i];
    if (!token || token.length < 4) continue;
    const code = token.slice(0, 2);
    const file = token.slice(3);
    if (code[0] === "R" || code[0] === "C") i += 1;
    if (file && !isIgnoredAutoSavePath(file)) files.push(file);
  }
  return files;
}

async function hasOriginRemote(cwd: string): Promise<boolean> {
  const res = await runGit(["remote"], { cwd, timeoutMs: 5_000 });
  if (res.exitCode !== 0 || res.stdoutTruncated) throw new Error("Cannot inspect the Git remotes.");
  return res.stdout.split(/\r?\n/).includes("origin");
}

async function fetchTarget(cwd: string, branch: string, remote: boolean) {
  const source = `refs/heads/${branch}`;
  if (!remote) return source;
  const target = `refs/remotes/origin/${branch}`;
  const result = await runGitWithGithubAuthFallback(["fetch", "--no-tags", "origin", `+${source}:${target}`],
    { cwd, timeoutMs: 60_000 });
  if (result.exitCode !== 0) throw new Error(`Cannot fetch '${branch}' from origin. Check your connection and sign-in.`);
  return target;
}

async function isPrimaryOnBranch(projectRoot: string, branch: string): Promise<boolean> {
  const head = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: projectRoot, timeoutMs: 5_000 })
    .catch(() => ({ exitCode: 1, stdout: "" }));
  return head.exitCode === 0 && head.stdout.trim() === branch;
}

async function isWorktreeClean(cwd: string): Promise<boolean> {
  const status = await runGit(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd, timeoutMs: 15_000 })
    .catch(() => ({ exitCode: 1, stdout: "" }));
  if (status.exitCode !== 0) return false;
  return parseDirtyFiles(status.stdout).length === 0;
}

async function tryFastForwardPrimary(
  projectRoot: string,
  defaultBranch: string,
  commitSha: string,
): Promise<{ primaryUpdated: boolean; primaryNeedsUpdate: boolean }> {
  const onBranch = await isPrimaryOnBranch(projectRoot, defaultBranch);
  if (!onBranch) {
    return { primaryUpdated: false, primaryNeedsUpdate: false };
  }
  const clean = await isWorktreeClean(projectRoot);
  if (!clean) {
    return { primaryUpdated: false, primaryNeedsUpdate: true };
  }
  const ff = await runGit(["merge", "--ff-only", commitSha], { cwd: projectRoot, timeoutMs: 30_000 })
    .catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
  return ff.exitCode === 0
    ? { primaryUpdated: true, primaryNeedsUpdate: false }
    : { primaryUpdated: false, primaryNeedsUpdate: true };
}

async function updateLocalDefaultBranchRef(
  projectRoot: string,
  defaultBranch: string,
  newSha: string,
  expectedOldSha: string,
): Promise<{ updated: boolean; primaryUpdated: boolean; primaryNeedsUpdate: boolean }> {
  const onBranch = await isPrimaryOnBranch(projectRoot, defaultBranch);
  if (onBranch) {
    const clean = await isWorktreeClean(projectRoot);
    if (!clean) {
      throw codedError(
        `Main checkout has uncommitted changes on '${defaultBranch}'. Commit or stash them before merging.`,
        "primary_dirty",
      );
    }
    const ff = await runGit(["merge", "--ff-only", newSha], { cwd: projectRoot, timeoutMs: 30_000 });
    if (ff.exitCode !== 0) {
      return { updated: false, primaryUpdated: false, primaryNeedsUpdate: false };
    }
    return { updated: true, primaryUpdated: true, primaryNeedsUpdate: false };
  }
  const worktrees = await runGit(["worktree", "list", "--porcelain"], { cwd: projectRoot, timeoutMs: 10_000 });
  if (worktrees.exitCode !== 0 || worktrees.stdoutTruncated) throw new Error("Cannot verify the checked-out branches.");
  if (worktrees.stdout.split(/\r?\n/).includes(`branch refs/heads/${defaultBranch}`)) {
    throw codedError(`'${defaultBranch}' is checked out in another worktree. Switch that checkout before merging.`, "branch_checked_out");
  }
  const upd = await runGit(
    ["update-ref", `refs/heads/${defaultBranch}`, newSha, expectedOldSha],
    { cwd: projectRoot, timeoutMs: 10_000 },
  );
  return { updated: upd.exitCode === 0, primaryUpdated: false, primaryNeedsUpdate: false };
}

export type LaneFinishServiceDeps = {
  projectRoot: string;
  logger?: Pick<Logger, "info" | "warn">;
  getLane: (laneId: string) => Promise<{
    id: string;
    name: string;
    laneType: "primary" | "worktree" | "attached";
    worktreePath: string;
    branchRef: string | null;
  } | null> | {
    id: string;
    name: string;
    laneType: "primary" | "worktree" | "attached";
    worktreePath: string;
    branchRef: string | null;
  } | null;
  getDefaultBranch: (laneId: string) => string;
  isLaneTurnInProgress?: (laneId: string) => boolean;
  settleLaneChats?: (laneId: string) => Promise<void> | void;
  notifyLaneMerged?: (args: {
    laneId: string;
    laneName: string;
    branch: string;
    mergeCommitSha: string;
  }) => Promise<void> | void;
  onPrimaryNeedsUpdate?: (args: { targetBranch: string; mergeCommitSha: string }) => void;
};

export function createLaneFinishService(deps: LaneFinishServiceDeps) {
  const { projectRoot, logger } = deps;

  const commitDirtyLaneFiles = async (cwd: string, files: string[], message: string): Promise<void> => {
    const approved = new Set(files.filter((file) => !isIgnoredAutoSavePath(file) && !isSecretFileName(file)));
    if (!approved.size) throw codedError("Only ignored or secret files are modified in this lane.", "uncommitted_secret_files");
    const opts = { cwd, timeoutMs: 30_000, maxOutputBytes: 64 * 1024 * 1024 };
    const checked = async (args: string[], env?: NodeJS.ProcessEnv, stdin?: string) => {
      const result = await runGit(args, { ...opts, env, stdin });
      if (result.exitCode !== 0 || result.stdoutTruncated) throw new Error(`Could not safely run git ${args[0]} for the lane commit.`);
      return result.stdout;
    };
    const head = (await checked(["rev-parse", "--verify", "HEAD"])).trim();
    const scan = async (env?: NodeJS.ProcessEnv) => {
      const changes = await checked(["diff", "--cached", "--no-renames", "--raw", "--no-abbrev", "-z", head, "--"], env);
      const parts = changes.split("\0");
      const blobs = new Set<string>();
      for (let i = 0; i < parts.length - 1; i += 2) {
        const file = parts[i + 1];
        const [, mode, , sha, status] = parts[i]!.split(" ");
        if (!file || !status || !sha || status === "U") throw new Error("Cannot inspect unmerged lane changes.");
        if (!approved.has(file)) {
          if (env) throw new Error("The lane commit includes an unreviewed path.");
          continue;
        }
        if (status !== "D" && mode !== "160000") blobs.add(sha);
      }
      if (!blobs.size) return;
      const contents = await checked(["cat-file", "--batch"], env, [...blobs].join("\n") + "\n");
      if (/^[0-9a-f]{40,64} missing$/m.test(contents) || containsSecretToken(contents)) {
        throw codedError("Cannot safely commit these files. Check staged and unstaged changes for secret tokens.", "uncommitted_secret_files");
      }
    };

    // Check the original staged content, then the exact blobs Git would
    // commit after clean filters. Never commit the caller's existing index.
    await scan();
    const index = path.join(os.tmpdir(), `daex-finish-${crypto.randomUUID()}`);
    const env = { GIT_INDEX_FILE: index, ...await resolveCommitIdentityEnv(cwd) };
    const stdin = [...approved].join("\0") + "\0";
    const pathspec = ["--pathspec-from-file=-", "--pathspec-file-nul"];
    try {
      await checked(["read-tree", head], env);
      await checked(["--literal-pathspecs", "add", "--all", ...pathspec], env, stdin);
      await scan(env);
      const tree = (await checked(["write-tree"], env)).trim();
      const commit = (await checked(["commit-tree", tree, "-p", head, "-m", message], env)).trim();
      await checked(["update-ref", "HEAD", commit, head]);
      // Refresh only committed paths, leaving excluded staged changes intact.
      await checked(["--literal-pathspecs", "reset", "--quiet", commit, ...pathspec], undefined, stdin);
    } finally {
      await fs.promises.rm(index, { force: true });
    }
  };

  const finishLane = async (args: {
    laneId: string;
    commitMessage?: string;
    autoCommit?: boolean;
    isGuest?: boolean;
  }): Promise<LaneFinishResult> => {
    if (args.isGuest) {
      throw codedError("Only the project owner can merge a lane into main.", "only_owner_can_merge");
    }
    if (deps.isLaneTurnInProgress?.(args.laneId)) {
      throw codedError("Wait for the active agent turn in this lane to finish before merging.", "lane_turn_in_progress");
    }

    const lane = await deps.getLane(args.laneId);
    if (!lane) throw codedError(`Lane not found: ${args.laneId}`, "lane_not_found");
    if (lane.laneType === "primary") {
      throw codedError("Main checkout is already the primary branch and cannot be merged into itself.", "cannot_finish_primary_lane");
    }

    return await withProjectMutationLock(projectRoot, async () => {
      const statusRes = await runGit(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], {
        cwd: lane.worktreePath,
        timeoutMs: 15_000,
      });
      if (statusRes.exitCode !== 0 || statusRes.stdoutTruncated) {
        throw new Error(`Unable to inspect lane working tree: ${statusRes.stderr.trim()}`);
      }
      const dirtyFiles = parseDirtyFiles(statusRes.stdout);
      if (dirtyFiles.length > 0) {
        const msg = args.commitMessage?.trim();
        if (msg || args.autoCommit) {
          // Combining both versions would discard a partially staged edit.
          const partial = statusRes.stdout.split("\0").some((entry) =>
            /^[^ ?][^ ?] /.test(entry) && !isSecretFileName(entry.slice(3)) && !isIgnoredAutoSavePath(entry.slice(3)));
          if (partial) throw codedError("Review partially staged changes before merging this lane.", "partially_staged");
          await commitDirtyLaneFiles(lane.worktreePath, dirtyFiles, msg || `Save ${lane.name}`);
        } else {
          return { status: "uncommitted_changes", laneId: lane.id, files: dirtyFiles };
        }
      }

      const defaultBranch = (deps.getDefaultBranch(lane.id) || "main").trim().replace(/^refs\/heads\//, "");
      const remoteExists = await hasOriginRemote(lane.worktreePath);
      const laneHeadRes = await runGit(["rev-parse", "--verify", "HEAD^{commit}"], {
        cwd: lane.worktreePath,
        timeoutMs: 10_000,
      });
      if (laneHeadRes.exitCode !== 0 || !laneHeadRes.stdout.trim()) {
        throw codedError("This lane has no commits to merge yet.", "no_commits");
      }
      const laneSha = laneHeadRes.stdout.trim();
      const previousRecord = readLaneFinishRecord(projectRoot, lane.id);
      const needsUndoReversal = Boolean(previousRecord && previousRecord.undoneAt != null && previousRecord.undoCommitSha);

      for (let attempt = 1; attempt <= MAX_MERGE_PUSH_ATTEMPTS; attempt += 1) {
        const targetRef = await fetchTarget(lane.worktreePath, defaultBranch, remoteExists);
        const targetShaRes = await runGit(["rev-parse", "--verify", `${targetRef}^{commit}`], {
          cwd: lane.worktreePath,
          timeoutMs: 5_000,
        });
        if (targetShaRes.exitCode !== 0 || !targetShaRes.stdout.trim()) {
          throw codedError(`Target branch '${defaultBranch}' does not exist yet.`, "target_branch_missing");
        }
        const targetSha = targetShaRes.stdout.trim();

        let effectiveBaseTargetSha = targetSha;
        let parentsForFinalMerge: string[] = [targetSha, laneSha];

        // Re-merge after Undo: reverse the DAEX Undo commit first so Git does not
        // falsely say "already up to date" and drop the lane's original changes.
        if (needsUndoReversal && previousRecord?.undoCommitSha) {
          const undoSha = previousRecord.undoCommitSha;
          const undoParentRes = await runGit(["rev-parse", "--verify", `${undoSha}^1`], {
            cwd: lane.worktreePath,
            timeoutMs: 5_000,
          });
          if (undoParentRes.exitCode !== 0 || !undoParentRes.stdout.trim()) throw new Error("Cannot locate the previous undo commit.");
          const reversed = await mergeTreeCommit({
            cwd: lane.worktreePath,
            mergeBase: undoSha,
            branchA: targetSha,
            branchB: undoParentRes.stdout.trim(),
            parents: [targetSha],
            message: `Re-apply lane ${lane.name} after undo\n\nDAEX-Reapply-Undo: ${undoSha}\nDAEX-Lane-Id: ${lane.id}`,
            exactMergeBase: true,
          });
          if (!reversed.ok) {
            if (!reversed.fatal && reversed.conflictingFiles.length > 0) {
              return {
                status: "conflict",
                laneId: lane.id,
                targetBranch: defaultBranch,
                conflictingFiles: reversed.conflictingFiles,
              };
            }
            throw new Error(`Could not reverse previous undo commit: ${reversed.stderr}`);
          }
          effectiveBaseTargetSha = reversed.commitSha;
          parentsForFinalMerge = [effectiveBaseTargetSha, laneSha];
        }

        const mergeBaseRes = await runGit(["merge-base", effectiveBaseTargetSha, laneSha], {
          cwd: lane.worktreePath,
          timeoutMs: 10_000,
        });
        const mergeBase = mergeBaseRes.exitCode === 0 ? mergeBaseRes.stdout.trim() : "";

        let finalCommitSha: string;
        if (!needsUndoReversal && mergeBase === laneSha) {
          return {
            status: "already_merged",
            laneId: lane.id,
            targetBranch: defaultBranch,
            mergeCommitSha: targetSha,
          };
        }

        if (needsUndoReversal && mergeBase === laneSha) {
          // No new commits after the undo; the reversed-undo commit IS the restored state.
          finalCommitSha = effectiveBaseTargetSha;
        } else {
          const mergeMsg = `Merge lane ${lane.name} into ${defaultBranch}\n\nDAEX-Lane-Id: ${lane.id}`;
          const merged = await mergeTreeCommit({
            cwd: lane.worktreePath,
            mergeBase: mergeBase || effectiveBaseTargetSha,
            branchA: effectiveBaseTargetSha,
            branchB: laneSha,
            parents: parentsForFinalMerge,
            message: mergeMsg,
          });
          if (!merged.ok) {
            if (!merged.fatal && merged.conflictingFiles.length > 0) {
              return {
                status: "conflict",
                laneId: lane.id,
                targetBranch: defaultBranch,
                conflictingFiles: merged.conflictingFiles,
              };
            }
            throw new Error(`Off-worktree merge failed: ${merged.stderr || "merge-tree error"}`);
          }
          finalCommitSha = merged.commitSha;
        }

        let primaryUpdated = false;
        let primaryNeedsUpdate = false;
        if (remoteExists) {
          // Push WITHOUT `--force` so concurrent merges never overwrite main.
          const pushRes = await runGitWithGithubAuthFallback(
            ["push", "origin", `${finalCommitSha}:refs/heads/${defaultBranch}`],
            { cwd: lane.worktreePath, timeoutMs: 60_000 },
          );
          if (pushRes.exitCode !== 0) {
            const output = `${pushRes.stderr}\n${pushRes.stdout}`;
            if (/non-fast-forward|fetch first|rejected/i.test(output) && attempt < MAX_MERGE_PUSH_ATTEMPTS) {
              logger?.info("lane_finish.retry_after_non_ff", { laneId: lane.id, attempt });
              continue;
            }
            throw new Error(`Failed to push merged '${defaultBranch}': ${pushRes.stderr.trim() || `exit ${pushRes.exitCode}`}`);
          }
          const primaryState = await tryFastForwardPrimary(projectRoot, defaultBranch, finalCommitSha);
          primaryUpdated = primaryState.primaryUpdated;
          primaryNeedsUpdate = primaryState.primaryNeedsUpdate;
        } else {
          const localRes = await updateLocalDefaultBranchRef(projectRoot, defaultBranch, finalCommitSha, targetSha);
          if (!localRes.updated) {
            if (attempt < MAX_MERGE_PUSH_ATTEMPTS) continue;
            throw new Error(`Failed to advance local branch '${defaultBranch}' atomically.`);
          }
          primaryUpdated = localRes.primaryUpdated;
          primaryNeedsUpdate = localRes.primaryNeedsUpdate;
        }

        if (primaryNeedsUpdate) {
          deps.onPrimaryNeedsUpdate?.({ targetBranch: defaultBranch, mergeCommitSha: finalCommitSha });
        }

        const records = readAllFinishRecords(projectRoot);
        records[lane.id] = {
          laneId: lane.id,
          targetBranch: defaultBranch,
          mergeCommitSha: finalCommitSha,
          parentMainSha: targetSha,
          ...(needsUndoReversal ? { preReapplyMainSha: targetSha } : {}),
          laneSha,
          finishedAt: Date.now(),
          undoneAt: null,
          undoCommitSha: null,
        };
        await writeAllFinishRecords(projectRoot, records);

        await Promise.resolve(deps.settleLaneChats?.(lane.id)).catch(() => undefined);
        await Promise.resolve(deps.notifyLaneMerged?.({
          laneId: lane.id,
          laneName: lane.name,
          branch: (lane.branchRef ?? "").replace(/^refs\/heads\//, "") || lane.name,
          mergeCommitSha: finalCommitSha,
        })).catch(() => undefined);

        return {
          status: "merged",
          laneId: lane.id,
          targetBranch: defaultBranch,
          mergeCommitSha: finalCommitSha,
          parentMainSha: targetSha,
          laneSha,
          primaryUpdated,
          primaryNeedsUpdate,
        };
      }

      throw codedError("Main moved concurrently 3 times while merging. Retry merging this lane.", "merge_race_exhausted");
    });
  };

  const undoLaneFinish = async (args: {
    laneId: string;
    mergeCommitSha?: string;
    isGuest?: boolean;
  }): Promise<LaneUndoFinishResult> => {
    if (args.isGuest) {
      throw codedError("Only the project owner can undo a merge on main.", "only_owner_can_merge");
    }
    const lane = await deps.getLane(args.laneId);
    if (!lane) throw codedError(`Lane not found: ${args.laneId}`, "lane_not_found");

    return await withProjectMutationLock(projectRoot, async () => {
      const existing = readLaneFinishRecord(projectRoot, lane.id);
      const targetMergeSha = args.mergeCommitSha?.trim() || existing?.mergeCommitSha || "";
      if (!targetMergeSha || !/^[0-9a-f]{7,40}$/i.test(targetMergeSha)) {
        throw codedError("No recorded merge commit found for this lane to undo.", "no_merge_to_undo");
      }

      const defaultBranch = (existing?.targetBranch || deps.getDefaultBranch(lane.id) || "main")
        .trim()
        .replace(/^refs\/heads\//, "");
      const remoteExists = await hasOriginRemote(lane.worktreePath);

      const parent1Res = await runGit(["rev-parse", "--verify", `${targetMergeSha}^1`], {
        cwd: lane.worktreePath,
        timeoutMs: 5_000,
      });
      if (parent1Res.exitCode !== 0 || !parent1Res.stdout.trim()) {
        throw new Error(`Could not resolve first parent of merge commit ${targetMergeSha}.`);
      }
      const preReapplyMainSha = existing?.mergeCommitSha.startsWith(targetMergeSha.toLowerCase()) ? existing.preReapplyMainSha : undefined;
      const parent1Sha = preReapplyMainSha ?? parent1Res.stdout.trim();

      for (let attempt = 1; attempt <= MAX_MERGE_PUSH_ATTEMPTS; attempt += 1) {
        const targetRef = await fetchTarget(lane.worktreePath, defaultBranch, remoteExists);
        const currentMainRes = await runGit(["rev-parse", "--verify", `${targetRef}^{commit}`], {
          cwd: lane.worktreePath,
          timeoutMs: 5_000,
        });
        if (currentMainRes.exitCode !== 0 || !currentMainRes.stdout.trim()) {
          throw new Error(`Could not resolve current tip of '${defaultBranch}'.`);
        }
        const currentMainSha = currentMainRes.stdout.trim();
        const undoMessage = `Undo: Merge lane ${lane.name}\n\nDAEX-Undo-Merge: ${targetMergeSha}\nDAEX-Undo-Of-Lane: ${lane.id}`;

        let undoCommitSha: string | null = null;
        const mergeTreeRes = await mergeTreeCommit({
          cwd: lane.worktreePath,
          mergeBase: targetMergeSha,
          branchA: currentMainSha,
          branchB: parent1Sha,
          parents: [currentMainSha],
          message: undoMessage,
          exactMergeBase: true,
        });

        if (mergeTreeRes.ok) {
          undoCommitSha = mergeTreeRes.commitSha;
        } else if (!mergeTreeRes.fatal && mergeTreeRes.conflictingFiles.length > 0) {
          return {
            status: "conflict",
            laneId: lane.id,
            targetBranch: defaultBranch,
            mergeCommitSha: targetMergeSha,
            conflictingFiles: mergeTreeRes.conflictingFiles,
          };
        } else {
          throw new Error(`Could not compute undo commit: ${mergeTreeRes.stderr}`);
        }

        if (!undoCommitSha) throw new Error("Failed to create undo commit.");

        let primaryUpdated = false;
        let primaryNeedsUpdate = false;
        if (remoteExists) {
          const pushRes = await runGitWithGithubAuthFallback(
            ["push", "origin", `${undoCommitSha}:refs/heads/${defaultBranch}`],
            { cwd: lane.worktreePath, timeoutMs: 60_000 },
          );
          if (pushRes.exitCode !== 0) {
            const output = `${pushRes.stderr}\n${pushRes.stdout}`;
            if (/non-fast-forward|fetch first|rejected/i.test(output) && attempt < MAX_MERGE_PUSH_ATTEMPTS) {
              continue;
            }
            throw new Error(`Failed to push undo commit to '${defaultBranch}': ${pushRes.stderr.trim() || `exit ${pushRes.exitCode}`}`);
          }
          const primaryState = await tryFastForwardPrimary(projectRoot, defaultBranch, undoCommitSha);
          primaryUpdated = primaryState.primaryUpdated;
          primaryNeedsUpdate = primaryState.primaryNeedsUpdate;
        } else {
          const localRes = await updateLocalDefaultBranchRef(projectRoot, defaultBranch, undoCommitSha, currentMainSha);
          if (!localRes.updated) {
            if (attempt < MAX_MERGE_PUSH_ATTEMPTS) continue;
            throw new Error(`Failed to advance local branch '${defaultBranch}' for undo.`);
          }
          primaryUpdated = localRes.primaryUpdated;
          primaryNeedsUpdate = localRes.primaryNeedsUpdate;
        }

        if (primaryNeedsUpdate) {
          deps.onPrimaryNeedsUpdate?.({ targetBranch: defaultBranch, mergeCommitSha: undoCommitSha });
        }

        const records = readAllFinishRecords(projectRoot);
        records[lane.id] = {
          laneId: lane.id,
          targetBranch: defaultBranch,
          mergeCommitSha: targetMergeSha,
          preReapplyMainSha,
          parentMainSha: existing?.parentMainSha ?? parent1Sha,
          laneSha: existing?.laneSha ?? "",
          finishedAt: existing?.finishedAt ?? Date.now(),
          undoneAt: Date.now(),
          undoCommitSha,
        };
        await writeAllFinishRecords(projectRoot, records);

        return {
          status: "undone",
          laneId: lane.id,
          targetBranch: defaultBranch,
          mergeCommitSha: targetMergeSha,
          undoCommitSha,
          primaryUpdated,
          primaryNeedsUpdate,
        };
      }

      throw codedError("Main moved concurrently 3 times while undoing. Retry undoing this merge.", "undo_race_exhausted");
    });
  };

  return {
    finishLane,
    undoLaneFinish,
    readFinishRecord: (laneId: string) => readLaneFinishRecord(projectRoot, laneId),
    isFinishUndone: (laneId: string) => isLaneFinishUndone(projectRoot, laneId),
  };
}

export type LaneFinishService = ReturnType<typeof createLaneFinishService>;
