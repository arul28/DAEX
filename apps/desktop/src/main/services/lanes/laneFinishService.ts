import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { resolveProjectAdeDir } from "../../../shared/adeDirNames";
import { captureError } from "../../../shared/sentry/capture";
import { BRAND } from "../../../shared/brand";
import { codedError } from "../../../shared/codedError";
import { containsSecretContent, forEachGitObject, isIgnoredAutoSavePath, isSecretFileName } from "../git/gitHistorySafety";
import { runGit, runGitMergeTree } from "../git/git";
import { isNonFastForward, isOnBranch } from "../git/branchSafety";
import { renameRetryingOnWindowsAsync } from "../state/durableFile";
import { checkIgnoredCollisions, dirtyFilesFromStatus, tryFastForwardPrimary, updateLocalDefaultBranchRef } from "./primaryCheckoutSync";
import { runGitWithGithubAuthFallback } from "../git/gitTransportAuth";
import type { LaneFinishResult, LaneUndoFinishResult } from "../../../shared/types/lanes";
export type { LaneFinishResult, LaneUndoFinishResult } from "../../../shared/types/lanes";
import { withProjectMutationLock } from "../git/projectMutationLock";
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

export type OffWorktreeMergeCommitResult =
  | { ok: true; commitSha: string; treeOid: string }
  | { ok: false; fatal: boolean; conflictingFiles: string[]; stderr: string };

function finishRecordsPath(projectRoot: string): string {
  return path.join(resolveProjectAdeDir(projectRoot), "cache", FINISH_RECORDS_FILE);
}

type PendingAdvance = {
  kind: "pendingFinish" | "pendingUndo";
  oldMainSha: string;
  newCommitSha: string;
  targetBranch: string;
  previous: LaneFinishRecord | null;
  record: LaneFinishRecord;
  skippedSecretFiles?: string[];
};
type FinishJournal = Record<string, LaneFinishRecord | PendingAdvance>;

function readAllFinishRecords(projectRoot: string): FinishJournal {
  try {
    const raw = fs.readFileSync(finishRecordsPath(projectRoot), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid lane journal.");
    return parsed as FinishJournal;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Cannot read the lane finish journal.");
    return {};
  }
}

async function writeAllFinishRecords(projectRoot: string, records: FinishJournal): Promise<void> {
  const filePath = finishRecordsPath(projectRoot);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(records, null, 2)}\n`, "utf8");
  try {
    await renameRetryingOnWindowsAsync(temp, filePath);
  } finally {
    await fs.promises.rm(temp, { force: true });
  }
}

export function readLaneFinishRecord(projectRoot: string, laneId: string): LaneFinishRecord | null {
  const entry = readAllFinishRecords(projectRoot)[laneId];
  return entry && "kind" in entry ? entry.previous : entry ?? null;
}

/** True when a lane's last non-GitHub merge was undone (or has an unconfirmed undo in flight), so auto-archive must NOT treat it as merged. */
export function isLaneFinishUndone(projectRoot: string, laneId: string): boolean {
  const entry = readAllFinishRecords(projectRoot)[laneId];
  if (!entry) return false;
  if ("kind" in entry) return entry.kind === "pendingUndo" || Boolean(entry.previous && entry.previous.undoneAt != null);
  return entry.undoneAt != null;
}

async function resolveCommitIdentityEnv(cwd: string): Promise<NodeJS.ProcessEnv> {
  const [nameRes, emailRes] = await Promise.all([
    runGit(["config", "--get", "user.name"], { cwd, timeoutMs: 5_000 }),
    runGit(["config", "--get", "user.email"], { cwd, timeoutMs: 5_000 }),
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
    let command = ["merge", "--no-overwrite-ignore", "--no-ff", "--no-commit", args.branchB];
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
      return { ok: false, fatal: !conflictingFiles.length, conflictingFiles, stderr: merge.stderr };
    }
    const tree = await runGit(["write-tree"], temp);
    if (tree.exitCode !== 0) throw new Error("Could not write the merged tree.");
    return commitMergedTree(args, tree.stdout.trim());
  } finally {
    const removed = await runGit(["worktree", "remove", "--force", dir], opts).catch(() => null);
    if (removed?.exitCode !== 0) captureError(new Error("Temporary merge worktree removal failed"));
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {
      captureError(new Error("Temporary merge directory cleanup failed"));
    });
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
    };
  }
  if (!result.treeOid || result.exitCode !== 0 || result.conflicts.length > 0) {
    return {
      ok: false,
      fatal: result.exitCode !== 1 && !result.treeOid,
      conflictingFiles: result.conflicts.map((conflict) => conflict.path),
      stderr: result.stderr.trim(),
    };
  }

  return commitMergedTree(args, result.treeOid);
}

async function commitMergedTree(args: MergeArgs, treeOid: string): Promise<OffWorktreeMergeCommitResult> {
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
    };
  }
  return {
    ok: true,
    commitSha: commitRes.stdout.trim(),
    treeOid,
  };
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
  notifyLaneMerged?: (args: {
    laneId: string;
    laneName: string;
    branch: string;
    mergeCommitSha: string;
  }) => Promise<void> | void;
};

export function createLaneFinishService(deps: LaneFinishServiceDeps) {
  const { projectRoot, logger } = deps;

  type Lane = NonNullable<Awaited<ReturnType<LaneFinishServiceDeps["getLane"]>>>;

  const requireLane = async (lane: Lane) => {
    if (deps.isLaneTurnInProgress?.(lane.id)) {
      throw codedError("Wait for the active agent turn in this lane to finish.", "lane_turn_in_progress");
    }
    if (!await isOnBranch(lane.worktreePath, lane.branchRef)) {
      throw codedError("Switch back to the recorded lane branch before continuing.", "lane_branch_changed");
    }
  };

  const saveRecord = async (id: string, entry: FinishJournal[string] | null) => {
    const records = readAllFinishRecords(projectRoot);
    if (entry) records[id] = entry;
    else delete records[id];
    await writeAllFinishRecords(projectRoot, records);
  };

  const reconcile = async (lane: Lane, remote: boolean) => {
    const pending = readAllFinishRecords(projectRoot)[lane.id];
    if (!pending || !("kind" in pending)) return null;
    if (!remote) throw new Error("Restore origin before retrying the pending lane change.");
    const ref = await fetchTarget(lane.worktreePath, pending.targetBranch, remote);
    const included = await runGit(["--no-replace-objects", "merge-base", "--is-ancestor", pending.newCommitSha, ref],
      { cwd: lane.worktreePath, timeoutMs: 30_000 });
    if (included.exitCode === 0) {
      await saveRecord(lane.id, pending.record);
      return pending;
    }
    if (included.exitCode !== 1) throw new Error("Cannot verify the pending lane merge. Retry after fetching.");
    await saveRecord(lane.id, pending.previous);
    return null;
  };

  const advanceTarget = async (lane: Lane, remote: boolean, oldMainSha: string, record: LaneFinishRecord,
    skippedSecretFiles?: string[]) => {
    const { targetBranch } = record;
    const newCommitSha = record.undoCommitSha ?? record.mergeCommitSha;
    await checkIgnoredCollisions(projectRoot, targetBranch, newCommitSha);
    await requireLane(lane);
    if (!remote) {
      const local = await updateLocalDefaultBranchRef(projectRoot, targetBranch, newCommitSha, oldMainSha);
      if (!local.updated) return null;
      await saveRecord(lane.id, record);
      return { primaryUpdated: local.primaryUpdated, primaryNeedsUpdate: local.primaryNeedsUpdate };
    }
    await saveRecord(lane.id, {
      kind: record.undoCommitSha ? "pendingUndo" : "pendingFinish",
      targetBranch, oldMainSha, newCommitSha, record, previous: readLaneFinishRecord(projectRoot, lane.id),
      ...(skippedSecretFiles?.length ? { skippedSecretFiles } : {}),
    });
    const result = await runGitWithGithubAuthFallback(["push", "--no-follow-tags", "origin", newCommitSha + ":refs/heads/" + targetBranch],
      { cwd: lane.worktreePath, timeoutMs: 60_000 }).catch(() => {
        logger?.warn("lane_finish.push_ack_missing", { laneId: lane.id });
        return null;
      });
    if (result?.exitCode === 0) {
      await saveRecord(lane.id, record);
    } else if (!await reconcile(lane, remote)) {
      const output = result ? result.stderr + "\n" + result.stdout : "";
      if (result && /\[remote rejected\]/i.test(output)) {
        throw new Error(`The remote refused to update '${targetBranch}'. Check branch protection or server hooks on origin.`);
      }
      if (result && isNonFastForward(output)) return null;
      throw new Error("Could not push the lane change. Check your connection and sign-in.");
    }
    // Record the remote result before attempting any fallible worktree changes.
    return tryFastForwardPrimary(projectRoot, targetBranch, newCommitSha);
  };

  const commitDirtyLaneFiles = async (lane: Lane, files: string[], message: string): Promise<{ skippedSecretFiles: string[] }> => {
    const cwd = lane.worktreePath;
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
      await forEachGitObject(cwd, [...blobs], (_oid, content) => {
        if (content !== "too_large" && !containsSecretContent(content.toString("utf8"))) return;
        throw codedError("Cannot safely commit these files. Check staged and unstaged changes for secret tokens.", "uncommitted_secret_files");
      }, { maxObjectBytes: 100 * 1024 * 1024 });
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
      await requireLane(lane);
      await checked(["update-ref", "refs/heads/" + lane.branchRef!.replace(/^refs\/heads\//, ""), commit, head]);
      await requireLane(lane);
      // Refresh only committed paths, leaving excluded staged changes intact.
      await checked(["--literal-pathspecs", "reset", "--quiet", commit, ...pathspec], undefined, stdin);
    } finally {
      await fs.promises.rm(index, { force: true });
    }
    return { skippedSecretFiles: files.filter((file) => !isIgnoredAutoSavePath(file) && isSecretFileName(file)) };
  };

  const finishLane = async (args: {
    laneId: string;
    commitMessage?: string;
    autoCommit?: boolean;
  }): Promise<LaneFinishResult> => {
    if (deps.isLaneTurnInProgress?.(args.laneId)) {
      throw codedError("Wait for the active agent turn in this lane to finish before merging.", "lane_turn_in_progress");
    }

    const lane = await deps.getLane(args.laneId);
    if (!lane) throw codedError(`Lane not found: ${args.laneId}`, "lane_not_found");
    if (lane.laneType === "primary") {
      throw codedError("Main checkout is already the primary branch and cannot be merged into itself.", "cannot_finish_primary_lane");
    }

    return await withProjectMutationLock(projectRoot, async () => {
      await requireLane(lane);
      const remoteExists = await hasOriginRemote(lane.worktreePath);
      const recovered = await reconcile(lane, remoteExists);
      if (recovered?.kind === "pendingFinish") {
        const { targetBranch, mergeCommitSha, parentMainSha, laneSha } = recovered.record;
        const primary = await tryFastForwardPrimary(projectRoot, targetBranch, mergeCommitSha);
        await Promise.resolve(deps.notifyLaneMerged?.({
          laneId: lane.id,
          laneName: lane.name,
          branch: (lane.branchRef ?? "").replace(/^refs\/heads\//, "") || lane.name,
          mergeCommitSha,
        })).catch(() => logger?.warn("lane_finish.notify_failed", { laneId: lane.id }));
        return { status: "merged", laneId: lane.id, targetBranch, mergeCommitSha, parentMainSha, laneSha,
          skippedSecretFiles: recovered.skippedSecretFiles, ...primary };
      }
      const statusRes = await runGit(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], {
        cwd: lane.worktreePath,
        timeoutMs: 15_000,
      });
      if (statusRes.exitCode !== 0 || statusRes.stdoutTruncated) {
        throw new Error(`Unable to inspect lane working tree: ${statusRes.stderr.trim()}`);
      }
      const dirtyFiles = dirtyFilesFromStatus(statusRes.stdout);
      let skippedSecretFiles: string[] = [];
      if (dirtyFiles.length > 0) {
        const msg = args.commitMessage?.trim();
        if (msg || args.autoCommit) {
          // Combining both versions would discard a partially staged edit.
          const partial = statusRes.stdout.split("\0").some((entry) =>
            /^[^ ?][^ ?] /.test(entry) && !isSecretFileName(entry.slice(3)) && !isIgnoredAutoSavePath(entry.slice(3)));
          if (partial) throw codedError("Review partially staged changes before merging this lane.", "partially_staged");
          ({ skippedSecretFiles } = await commitDirtyLaneFiles(lane, dirtyFiles, msg || `Save ${lane.name}`));
        } else {
          return { status: "uncommitted_changes", laneId: lane.id, files: dirtyFiles };
        }
      }

      const defaultBranch = (deps.getDefaultBranch(lane.id) || "main").trim().replace(/^refs\/heads\//, "");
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

        await requireLane(lane);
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
            message: `Re-apply lane ${lane.name} after undo\n\nDAEX-Reapply-Undo: ${undoSha}\nDAEX-Lane-Id: ${lane.id}\nDAEX-Merge-Of-Lane: ${lane.id}`,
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
          const mergeMsg = `Merge lane ${lane.name} into ${defaultBranch}\n\nDAEX-Lane-Id: ${lane.id}\nDAEX-Merge-Of-Lane: ${lane.id}`;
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

        const primary = await advanceTarget(lane, remoteExists, targetSha, {
          laneId: lane.id,
          targetBranch: defaultBranch,
          mergeCommitSha: finalCommitSha,
          parentMainSha: targetSha,
          ...(needsUndoReversal ? { preReapplyMainSha: targetSha } : {}),
          laneSha,
          finishedAt: Date.now(),
          undoneAt: null,
          undoCommitSha: null,
        }, skippedSecretFiles);
        if (!primary) continue;
        await Promise.resolve(deps.notifyLaneMerged?.({
          laneId: lane.id,
          laneName: lane.name,
          branch: (lane.branchRef ?? "").replace(/^refs\/heads\//, "") || lane.name,
          mergeCommitSha: finalCommitSha,
        })).catch(() => logger?.warn("lane_finish.notify_failed", { laneId: lane.id }));

        return {
          status: "merged",
          laneId: lane.id,
          targetBranch: defaultBranch,
          mergeCommitSha: finalCommitSha,
          parentMainSha: targetSha,
          laneSha,
          ...primary,
          ...(skippedSecretFiles.length ? { skippedSecretFiles } : {}),
        };
      }

      throw codedError("Main moved concurrently 3 times while merging. Retry merging this lane.", "merge_race_exhausted");
    });
  };

  const undoLaneFinish = async (args: {
    laneId: string;
    mergeCommitSha?: string;
  }): Promise<LaneUndoFinishResult> => {
    const lane = await deps.getLane(args.laneId);
    if (!lane) throw codedError(`Lane not found: ${args.laneId}`, "lane_not_found");

    return await withProjectMutationLock(projectRoot, async () => {
      await requireLane(lane);
      const remoteExists = await hasOriginRemote(lane.worktreePath);
      const recovered = await reconcile(lane, remoteExists);
      const existing = readLaneFinishRecord(projectRoot, lane.id);
      const requested = args.mergeCommitSha?.trim() || existing?.mergeCommitSha;
      const invalid = () => codedError("Choose the current merge of this lane on the target branch.", "invalid_undo_commit");
      if (lane.laneType === "primary" || (existing && existing.laneId !== lane.id)) throw invalid();
      if (!requested) throw codedError("No recorded merge commit found for this lane to undo.", "no_merge_to_undo");
      if (!/^[0-9a-f]{7,40}$/i.test(requested)) throw invalid();
      const defaultBranch = (existing?.targetBranch || deps.getDefaultBranch(lane.id) || "main").trim().replace(/^refs\/heads\//, "");
      const opts = { cwd: lane.worktreePath, timeoutMs: 30_000 };
      const ancestor = async (sha: string, target: string) =>
        (await runGit(["--no-replace-objects", "merge-base", "--is-ancestor", sha, target], opts)).exitCode === 0;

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
        const resolved = await runGit(["--no-replace-objects", "show", "-s", "--format=%H%n%P%n%(trailers:only)", requested + "^{commit}"], opts);
        const [targetMergeSha, parentLine, ...trailers] = resolved.stdout.split(/\r?\n/);
        if (resolved.exitCode || resolved.stdoutTruncated || !targetMergeSha || !/^[a-f0-9]{40}$/.test(targetMergeSha)
          || !parentLine || (existing && existing.mergeCommitSha !== targetMergeSha)
          || !await ancestor(targetMergeSha, currentMainSha)) throw invalid();
        const parents = parentLine.split(" ");
        if (!existing) {
          const markers = trailers.filter((line) => /^DAEX-(Merge-Of-Lane|Lane-Id):/.test(line));
          if (markers.some((line) => line.split(": ")[1] !== lane.id)) throw invalid();
          if (!markers.includes("DAEX-Merge-Of-Lane: " + lane.id)) throw invalid();
        }
        if (existing?.undoneAt != null && existing.undoCommitSha) {
          if (!await ancestor(existing.undoCommitSha, currentMainSha)) throw invalid();
          return { status: "undone", laneId: lane.id, targetBranch: defaultBranch, mergeCommitSha: targetMergeSha,
            undoCommitSha: existing.undoCommitSha,
            ...(recovered?.kind === "pendingUndo" ? await tryFastForwardPrimary(projectRoot, defaultBranch, existing.undoCommitSha)
              : { primaryUpdated: false, primaryNeedsUpdate: false }) };
        }
        const preReapplyMainSha = existing?.preReapplyMainSha;
        const parent1Sha = preReapplyMainSha ?? parents[0]!;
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
          const mainTree = await runGit(["rev-parse", "--verify", `${currentMainSha}^{tree}`], { cwd: lane.worktreePath, timeoutMs: 5_000 });
          if (mainTree.exitCode !== 0) throw new Error(`Could not read the files of '${defaultBranch}'.`);
          if (mainTree.stdout.trim() === mergeTreeRes.treeOid) {
            throw codedError(`'${defaultBranch}' no longer has this lane's changes, so there is nothing to undo.`, "nothing_to_undo");
          }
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
        const primary = await advanceTarget(lane, remoteExists, currentMainSha, {
          laneId: lane.id,
          targetBranch: defaultBranch,
          mergeCommitSha: targetMergeSha,
          preReapplyMainSha,
          parentMainSha: existing?.parentMainSha ?? parent1Sha,
          laneSha: existing?.laneSha ?? "",
          finishedAt: existing?.finishedAt ?? Date.now(),
          undoneAt: Date.now(),
          undoCommitSha,
        });
        if (!primary) continue;

        return {
          status: "undone",
          laneId: lane.id,
          targetBranch: defaultBranch,
          mergeCommitSha: targetMergeSha,
          undoCommitSha,
          ...primary,
        };
      }

      throw codedError("Main moved concurrently 3 times while undoing. Retry undoing this merge.", "undo_race_exhausted");
    });
  };

  return {
    finishLane,
    undoLaneFinish,
  };
}

export type LaneFinishService = ReturnType<typeof createLaneFinishService>;
