import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { DAEX_LOCAL_SAVE_REF_PREFIX, DAEX_SAVE_REF_PREFIX } from "../../../shared/codeHost";
import { isCodedError } from "../../../shared/codedError";
import { MAX_ARTIFACT_FILE_BYTES, checkGitHistory, containsSecretContentAsync, forEachGitObject, isIgnoredAutoSavePath, isSecretFileName } from "./gitHistorySafety";
import { isNonFastForward, isOnBranch } from "./branchSafety";
import { runGit, type GitRunResult } from "./git";
import { GIT_ENGLISH_MESSAGES_ENV } from "./gitReadEnv";
import { isGitAuthFailure, privateSaveDestination, runGitWithGithubAuthFallback, withRepositoryBarrier } from "./gitTransportAuth";
import { reportDesktopFailure } from "../../sentry/desktopFailure";
import { isExpectedOutcome } from "../../../shared/sentry/expectedFailure";
import type { AutoSaveStageCause, AutoSaveStageOp } from "../../../shared/sentry/isolatedFailures";
import type { Logger } from "../logging/logger";
import type { FeatureAnalytics } from "../analytics/featureProductAnalytics";
import type { ProductAnalyticsSurface } from "../../../shared/types/productAnalytics";

/**
 * Hidden per-turn auto-save service for DAEX-hosted projects
 * (`refs/daex/save/<laneId>/<machineKey>`).
 *
 * Design invariants:
 * - Runs ONLY when `origin` is a DAEX-hosted remote (`codeHost.kind === "daex"`).
 *   NEVER pushes hidden save refs to GitHub.
 * - Uses a private temporary `GIT_INDEX_FILE` so the user's real `.git/index`
 *   and working tree files are never mutated.
 * - Skips files >= 31 MiB (safety margin under Artifacts' 32 MiB file limit)
 *   and skips secret files / files containing known secret tokens without
 *   blocking the rest of the save.
 * - Short-circuits with zero network calls when `(treeSha, headSha)` matches
 *   the last saved snapshot.
 * - Pushes lane branches fast-forward only (NEVER `--force` on a branch).
 */

export const DAEX_AUTO_SAVE_INTERVAL_MS = 10 * 60_000;

type SyncStep = "list_remote" | "invalid_ref" | "fetch" | "compare" | "join" | "record" | "history" | "push";

export type DaexAutoSaveResult =
  | { status: "failed"; reason: "local_ref_failed"; error: string }
  | { status: "skipped"; reason: "not_daex" | "missing_worktree" }
  | {
      status: "noop";
      treeSha: string;
      headSha: string | null;
      commitSha: string;
      skippedLargeFiles: string[];
      skippedSecretFiles: string[];
    }
  | {
      status: "saved";
      treeSha: string;
      headSha: string | null;
      commitSha: string;
      saveRef: string;
      branchPushed: boolean;
      branchDiverged: boolean;
      skippedLargeFiles: string[];
      skippedSecretFiles: string[];
    }
  | {
      status: "saved_local";
      reason?: "secret_in_history" | "sync_failed";
      syncStep?: SyncStep;
      treeSha: string;
      headSha: string | null;
      commitSha: string;
      localRef: string;
      error: string;
      skippedLargeFiles: string[];
      skippedSecretFiles: string[];
    };

const autoSaveStageDiagnostics = new WeakMap<Error, { op: AutoSaveStageOp; cause: AutoSaveStageCause }>();

function classifyAutoSaveStageFailure(result: Pick<GitRunResult, "timedOut" | "stderr" | "stdout">): AutoSaveStageCause {
  if (result.timedOut) return "timeout";
  // Normalize CRLF so line-anchored checks work identically on Windows and POSIX,
  // and use horizontal whitespace (`[ \t]`) so `/m` never backtracks across newlines.
  const text = `${result.stderr}\n${result.stdout}`.replaceAll("\r\n", "\n");
  if (/^(?:git working directory not found:|fatal:[ \t]+unable to read current working directory:)/im.test(text)) return "worktree_missing";
  // Match Git's line-structured diagnostics before OS errno suffixes so a filename
  // containing words like "permission denied" or "ENOSPC" cannot hijack the cause.
  if (/^(?:fatal|error):[ \t]+(?:LF|CRLF) would be replaced by (?:CRLF|LF)\b/im.test(text)) return "line_ending";
  if (/^(?:fatal|error):[ \t]+unable to create ['"][^\r\n]+?\.lock['"]:[ \t]*file exists\b|^[ \t]*another git process seems to be running\b/im.test(text)) return "index_lock";
  if (/^(?:fatal|error):[ \t]+(?:(?:read from |cannot (?:fork to run|feed the input to) )?external filter [^\r\n]+|[^ \t\r\n][^\r\n]*:[ \t]+clean filter '[^'\r\n]+' failed[ \t]*$)/im.test(text)) return "filter_failed";
  if (/^(?:fatal|error):[ \t]+invalid path\b/im.test(text)) return "invalid_path";
  if (/^fatal:[ \t]+pathspec [^\r\n]+ did not match any files\b/im.test(text)) return "missing_path";
  if (/:[ \t]*(?:no space left on device|disk quota exceeded|ENOSPC)\.?[ \t]*$|^ENOSPC:/im.test(text)) return "disk_full";
  if (/:[ \t]*(?:permission denied|operation not permitted|access is denied|device or resource busy|text file busy|EACCES|EPERM)\.?[ \t]*$|^(?:EACCES|EPERM):|^(?:fatal|error):[ \t]+insufficient permission for adding an object to repository database\b/im.test(text)) return "permission";
  if (/:[ \t]*(?:file ?name too long|ENAMETOOLONG)\.?[ \t]*$|^ENAMETOOLONG:/im.test(text)) return "invalid_path";
  if (/:[ \t]*(?:no such file or directory|does not exist)\.?[ \t]*$/im.test(text)) return "missing_path";
  if (/:[ \t]*unsupported file type\.?[ \t]*$|^(?:fatal|error):[ \t]+(?:unsupported file type\b|unable to index file\b|[^ \t\r\n][^\r\n]* (?:is beyond a symbolic link|cannot be added)\b)/im.test(text)) return "unindexable_file";
  return "other";
}

/** Called only after coalesced saves have drained and the drive watcher has declined a retry. */
export function reportTerminalAutoSave(reason: string, result: DaexAutoSaveResult | null, error?: unknown): void {
  const trigger = reason.startsWith("periodic_10m") ? "periodic_10m" : reason.startsWith("turn_error") ? "turn_error" : "turn_end";
  const retry = reason.endsWith("_after_wait") ? "after_wait" : "initial";
  if (result?.status === "saved_local" && result.syncStep) {
    reportDesktopFailure("auto_save_sync", result.syncStep, undefined, { outcome: "saved_local", trigger, retry });
  } else if (result?.status === "failed") {
    reportDesktopFailure("auto_save", "local_ref", undefined, { reason: "exit", trigger, retry });
  } else if (!result) {
    const message = error instanceof Error ? error.message : "";
    if (message.startsWith("This lane has too many changed files")) return;
    const step = message.startsWith("Cannot read the current checkout") ? "checkout"
      : message.startsWith("read-tree failed") ? "index"
      : message.startsWith("git status failed") ? "status"
      : message.startsWith("Failed to stage the snapshot") ? "stage"
      : message.startsWith("Cannot inspect the snapshot") ? "inspect"
      : message.startsWith("write-tree failed") ? "write_tree"
      : message.startsWith("commit-tree failed") ? "commit" : "snapshot";
    const stageDiag = step === "stage" && error instanceof Error ? autoSaveStageDiagnostics.get(error) : undefined;
    reportDesktopFailure("auto_save", step, error, {
      trigger,
      retry,
      ...(stageDiag ? { stage_op: stageDiag.op, stage_cause: stageDiag.cause } : {}),
    });
  }
}

type LastSavedSnapshot = {
  headOversized: boolean;
  treeSha: string;
  headSha: string | null;
  commitSha: string;
};

type StatusEntry = {
  code: string;
  path: string;
};

export function parsePorcelainZ(stdout: string): StatusEntry[] {
  const entries: StatusEntry[] = [];
  const parts = stdout.split("\0");
  for (let i = 0; i < parts.length; i += 1) {
    const token = parts[i];
    if (!token || token.length < 4) continue;
    const code = token.slice(0, 2);
    const filePath = token.slice(3);
    if (!filePath) continue;
    // Renames/copies emit an extra NUL-terminated original path entry.
    if (code[0] === "R" || code[0] === "C" || code[1] === "R" || code[1] === "C") {
      i += 1;
    }
    entries.push({ code, path: filePath });
  }
  return entries;
}

/** Lists of every path or object in a large repository. */
const MAX_LIST_BYTES = 128 * 1024 * 1024;

/** Null when Git could not answer: that is not the same as a file over the limit. */
async function headRangeHasOversizedBlob(
  cwd: string,
  headSha: string,
  lastSavedHeadSha: string | null,
): Promise<boolean | null> {
  const range = lastSavedHeadSha && lastSavedHeadSha !== headSha
    ? `${lastSavedHeadSha}..${headSha}`
    : headSha;
  const revList = await runGit(["rev-list", "--objects", "--no-object-names", range], {
    cwd, timeoutMs: 60_000, maxOutputBytes: MAX_LIST_BYTES,
  });
  if (revList.exitCode !== 0 || revList.stdoutTruncated) return null;
  if (!revList.stdout.trim()) return false;

  const batch = await runGit(
    ["cat-file", "--batch-check=%(objecttype) %(objectsize)"],
    { cwd, timeoutMs: 60_000, stdin: revList.stdout, maxOutputBytes: MAX_LIST_BYTES },
  );
  if (batch.exitCode !== 0 || batch.stdoutTruncated) return null;

  for (const line of batch.stdout.split(/\r?\n/)) {
    const [type, sizeText] = line.trim().split(" ");
    if (type !== "blob") continue;
    const size = Number.parseInt(sizeText ?? "", 10);
    if (Number.isFinite(size) && size >= MAX_ARTIFACT_FILE_BYTES) return true;
  }
  return false;
}

function skippedCountBucket(count: number): "0" | "1" | "2_5" | "6_plus" {
  if (count <= 0) return "0";
  if (count === 1) return "1";
  return count <= 5 ? "2_5" : "6_plus";
}

function classifyAutoSaveCapReason(errorText: string): "push_too_large" | "file_too_large" | "storage_quota" | null {
  const lower = errorText.toLowerCase();
  if (lower.includes("413") || lower.includes("64 mib") || lower.includes("push too large") || lower.includes("exceeds 64")) {
    return "push_too_large";
  }
  if (lower.includes("32 mb") || lower.includes("32 mib") || lower.includes("file too large") || lower.includes("blob")) {
    return "file_too_large";
  }
  if (lower.includes("quota") || lower.includes("storage limit") || lower.includes("hosted_storage_quota_exceeded")) {
    return "storage_quota";
  }
  return null;
}

const AUTO_SAVE_ANALYTICS_INTERVAL_MS = 60 * 60_000;

export function createDaexAutoSaveService(deps: {
  logger?: Pick<Logger, "info" | "warn" | "debug">;
  analytics?: FeatureAnalytics | null;
  analyticsSurface?: ProductAnalyticsSurface;
  onSkippedFilesNote?: (args: {
    kind: "files" | "branch";
    laneId: string;
    skippedLargeFiles: string[];
    skippedSecretFiles: string[];
    note: string;
  }) => void;
} = {}) {
  const analyticsSurface: ProductAnalyticsSurface = deps.analyticsSurface ?? "api";
  const lastSavedByKey = new Map<string, LastSavedSnapshot>();
  const inFlightByKey = new Map<string, Promise<DaexAutoSaveResult>>();
  const trailingSaveNeeded = new Set<string>();
  const periodicTimers = new Map<string, ReturnType<typeof setInterval>>();

  const formatSkipNote = (skippedLargeFiles: string[], skippedSecretFiles: string[]): string | null => {
    const parts: string[] = [];
    if (skippedLargeFiles.length > 0) {
      const first = skippedLargeFiles[0]!;
      const extra = skippedLargeFiles.length > 1 ? ` (+${skippedLargeFiles.length - 1} more)` : "";
      parts.push(`Not saved: ${first}${extra} exceeds the autosave size limit.`);
    }
    if (skippedSecretFiles.length > 0) {
      const first = skippedSecretFiles[0]!;
      const extra = skippedSecretFiles.length > 1 ? ` (+${skippedSecretFiles.length - 1} more)` : "";
      parts.push(`Kept ${first}${extra} off cloud sync - add it to DAEX Secrets to share across computers.`);
    }
    return parts.length > 0 ? parts.join(" ") : null;
  };

  const runSave = async (args: {
    worktreePath: string;
    laneId: string;
    machineKey: string;
    branchName?: string | null;
    defaultBranch?: string | null;
    reason?: string;
  }): Promise<DaexAutoSaveResult> => {
    if (!args.worktreePath || !fs.existsSync(args.worktreePath)) {
      return { status: "skipped", reason: "missing_worktree" };
    }

    const originUrl = await privateSaveDestination(args.worktreePath);
    if (!originUrl) {
      return { status: "skipped", reason: "not_daex" };
    }

    const stateKey = JSON.stringify([args.laneId, args.machineKey, originUrl]);
    const lastSaved = lastSavedByKey.get(stateKey) ?? null;

    const headRes = await runGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
      cwd: args.worktreePath,
      timeoutMs: 5_000,
    });
    if (headRes.exitCode !== 0 && headRes.exitCode !== 1) throw new Error("Cannot read the current checkout for autosave.");
    const headSha = headRes.exitCode === 0 && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(headRes.stdout.trim())
      ? headRes.stdout.trim()
      : null;

    const tempIndex = path.join(
      os.tmpdir(),
      `daex-autosave-idx-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
    );
    const indexEnv: NodeJS.ProcessEnv = { GIT_INDEX_FILE: tempIndex };
    const skippedLargeFiles: string[] = [];
    const skippedSecretFiles: string[] = [];

    try {
      if (headSha) {
        const readTree = await runGit(["read-tree", headSha], {
          cwd: args.worktreePath,
          timeoutMs: 30_000,
          env: indexEnv,
        });
        if (readTree.exitCode !== 0) {
          throw new Error(`read-tree failed: ${readTree.stderr.trim()}`);
        }
      }

      const statusRes = await runGit(
        ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"],
        { cwd: args.worktreePath, timeoutMs: 60_000, maxOutputBytes: 32 * 1024 * 1024 },
      );
      if (statusRes.stdoutTruncated) {
        throw new Error("This lane has too many changed files to save. Add generated folders to .gitignore.");
      }
      if (statusRes.exitCode !== 0) {
        throw new Error(`git status failed: ${statusRes.stderr.trim() || `exit ${statusRes.exitCode}`}`);
      }

      const entries = parsePorcelainZ(statusRes.stdout);
      const toRemove: string[] = [];
      const toAdd: string[] = [];

      for (const entry of entries) {
        if (isIgnoredAutoSavePath(entry.path)) continue;
        const absPath = path.join(args.worktreePath, entry.path);
        // In a conflict, `UD` says the other side deleted the file. It can still be on disk with the person's text.
        const isDeleted = (entry.code[1] === "D" && entry.code !== "UD")
          || (entry.code[0] === "D" && !fs.existsSync(absPath));
        if (isDeleted) {
          toRemove.push(entry.path);
          continue;
        }
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(absPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          toRemove.push(entry.path);
          continue;
        }
        if (stat.isDirectory()) continue;

        if (stat.isFile() && stat.size >= MAX_ARTIFACT_FILE_BYTES) {
          skippedLargeFiles.push(entry.path);
          continue;
        }

        if (isSecretFileName(entry.path)) {
          // Not staged: the snapshot keeps the version HEAD has, or none. A
          // removal here would read as "the person deleted it" on restore.
          skippedSecretFiles.push(entry.path);
          continue;
        }
        toAdd.push(entry.path);
      }

      const oversizedCheck = headSha
        ? lastSaved?.headSha === headSha ? lastSaved.headOversized
          : await headRangeHasOversizedBlob(args.worktreePath, headSha, lastSaved?.headOversized ? null : lastSaved?.headSha ?? null)
        : false;
      // A failed check drops nothing: the save keeps HEAD, and the host refuses a file it can't take.
      if (oversizedCheck === null) deps.logger?.warn("daex_auto_save.size_check_failed", { laneId: args.laneId });
      const headOversized = oversizedCheck === true;
      if (headOversized && headSha) {
        const tree = await runGit(["ls-tree", "-r", "-l", "-z", headSha], {
          cwd: args.worktreePath, timeoutMs: 60_000, maxOutputBytes: MAX_LIST_BYTES,
        });
        if (tree.exitCode !== 0 || tree.stdoutTruncated) throw new Error("Cannot check the size of tracked files.");
        const replaced = new Set([...toAdd, ...toRemove, ...skippedLargeFiles]);
        const removed = new Set(toRemove);
        for (const entry of tree.stdout.split("\0")) {
          const tab = entry.indexOf("\t");
          if (tab < 0) continue;
          const [, type, , size] = entry.slice(0, tab).split(/\s+/);
          if (type !== "blob" || Number(size) < MAX_ARTIFACT_FILE_BYTES) continue;
          const file = entry.slice(tab + 1);
          if (removed.has(file)) continue;
          toRemove.push(file);
          if (!replaced.has(file)) skippedLargeFiles.push(file);
        }
      }
      const stageEnv = { ...GIT_ENGLISH_MESSAGES_ENV, ...indexEnv };
      const stage = async (op: AutoSaveStageOp, command: string[], paths: string[]) => {
        if (!paths.length) return;
        const result = await runGit(command, {
          cwd: args.worktreePath, timeoutMs: 60_000, env: stageEnv, stdin: paths.join("\0") + "\0",
        });
        if (result.exitCode !== 0) {
          const error = new Error(`Failed to stage the snapshot: ${result.stderr.trim()}`);
          autoSaveStageDiagnostics.set(error, { op, cause: classifyAutoSaveStageFailure(result) });
          throw error;
        }
      };
      await stage("remove", ["update-index", "--force-remove", "-z", "--stdin"], toRemove);
      await stage("add", ["--literal-pathspecs", "add", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"], toAdd);

      // Inspect the actual staged blobs, including clean filters and tracked edits.
      if (toAdd.length > 0) {
        const staged = await runGit(["ls-files", "--stage", "-z"], {
          cwd: args.worktreePath, env: indexEnv, timeoutMs: 60_000, maxOutputBytes: MAX_LIST_BYTES,
        });
        if (staged.exitCode !== 0 || staged.stdoutTruncated) throw new Error("Cannot inspect the snapshot for secrets.");
        const added = new Set(toAdd);
        const filesByOid = new Map<string, string[]>();
        for (const entry of staged.stdout.split("\0")) {
          const tab = entry.indexOf("\t");
          const file = entry.slice(tab + 1);
          // Removed from the set, so what is left is what Git did not stage.
          if (tab < 0 || !added.delete(file)) continue;
          const [mode, oid] = entry.slice(0, tab).split(" ");
          if (mode === "160000" || !oid) continue;
          filesByOid.set(oid, [...(filesByOid.get(oid) ?? []), file]);
        }
        if (added.size > 0) throw new Error("Cannot inspect the snapshot for secrets.");
        const excluded = new Set<string>();
        await forEachGitObject(args.worktreePath, [...filesByOid.keys()], async (oid, content) => {
          if (content !== "too_large" && !await containsSecretContentAsync(content)) return;
          for (const file of filesByOid.get(oid) ?? []) {
            (content === "too_large" ? skippedLargeFiles : skippedSecretFiles).push(file);
            excluded.add(file);
          }
        });
        if (excluded.size > 0) {
          await stage("exclude", ["update-index", "--force-remove", "-z", "--stdin"], [...excluded]);
          // Back to the version HEAD has, as for a secret file name above.
          if (headSha) {
            const head = await runGit(["ls-tree", "-r", "-z", "--full-tree", headSha], {
              cwd: args.worktreePath, timeoutMs: 60_000, maxOutputBytes: MAX_LIST_BYTES,
            });
            if (head.exitCode !== 0 || head.stdoutTruncated) throw new Error("Cannot read the last commit of this lane.");
            const removed = new Set(toRemove);
            await stage("restore", ["update-index", "-z", "--index-info"], head.stdout.split("\0").filter((entry) => {
              const file = entry.slice(entry.indexOf("\t") + 1);
              return excluded.has(file) && !removed.has(file);
            }));
          }
        }
      }

      const writeTreeRes = await runGit(["write-tree"], {
        cwd: args.worktreePath,
        timeoutMs: 30_000,
        env: indexEnv,
      });
      if (writeTreeRes.exitCode !== 0 || !writeTreeRes.stdout.trim()) {
        throw new Error(`write-tree failed: ${writeTreeRes.stderr.trim()}`);
      }
      const treeSha = writeTreeRes.stdout.trim();

      const skipNote = formatSkipNote(skippedLargeFiles, skippedSecretFiles);
      if (skipNote) {
        const skipOutcome = skippedLargeFiles.length > 0 && skippedSecretFiles.length > 0
          ? "large_and_secret"
          : skippedLargeFiles.length > 0
            ? "large_file"
            : "secret_file";
        // Privacy invariant: NEVER emit skipped file names or paths to analytics.
        deps.analytics?.captureInternal({
          event: "ade_feature_used",
          surface: analyticsSurface,
          dedupeKey: `artifacts:auto_save_skipped_file:${args.laneId}:${skipOutcome}`,
          minimumIntervalMs: AUTO_SAVE_ANALYTICS_INTERVAL_MS,
          properties: {
            feature: "artifacts",
            action: "auto_save_skipped_file",
            outcome: skipOutcome,
            mode: "automatic",
            count_bucket: skippedCountBucket(skippedLargeFiles.length + skippedSecretFiles.length),
          },
        });
        deps.onSkippedFilesNote?.({
          laneId: args.laneId,
          skippedLargeFiles,
          skippedSecretFiles,
          kind: "files", note: skipNote,
        });
      }

      // No-op short-circuit: zero network / Artifacts ops when nothing changed.
      if (lastSaved && lastSaved.treeSha === treeSha && lastSaved.headSha === headSha) {
        return {
          status: "noop",
          treeSha,
          headSha,
          commitSha: lastSaved.commitSha,
          skippedLargeFiles,
          skippedSecretFiles,
        };
      }

      const localRef = DAEX_LOCAL_SAVE_REF_PREFIX + args.laneId;
      const previous = await runGit(["rev-parse", "--verify", "--quiet", localRef], { cwd: args.worktreePath });
      if (previous.exitCode !== 0 && previous.exitCode !== 1) throw new Error("Cannot read the previous private save.");
      const previousSha = previous.exitCode === 0 ? previous.stdout.trim() : null;
      // The chain of saves, and HEAD itself: a commit that a later reset drops
      // must stay reachable from the save. A HEAD the host refuses stays out.
      let headParent = headOversized ? null : headSha;
      if (headParent && previousSha) {
        const included = await runGit(["--no-replace-objects", "merge-base", "--is-ancestor", headParent, previousSha], {
          cwd: args.worktreePath, timeoutMs: 30_000,
        });
        if (included.exitCode === 0) headParent = null;
      }

      const commitArgs = [
        "commit-tree",
        treeSha,
        ...[previousSha, headParent].flatMap((parent) => (parent ? ["-p", parent] : [])),
        "-m",
        "daex:auto-save",
      ];
      const identity = {
        GIT_AUTHOR_NAME: "DAEX",
        GIT_AUTHOR_EMAIL: "noreply@ade-app.dev",
        GIT_COMMITTER_NAME: "DAEX",
        GIT_COMMITTER_EMAIL: "noreply@ade-app.dev",
      };
      const commitRes = await runGit(commitArgs, { cwd: args.worktreePath, timeoutMs: 20_000, env: identity });
      if (commitRes.exitCode !== 0 || !commitRes.stdout.trim()) {
        throw new Error(`commit-tree failed: ${commitRes.stderr.trim()}`);
      }
      let snapshotCommitSha = commitRes.stdout.trim();

      const machineKey = args.machineKey.trim().replace(/^\.+|\.+$/g, "").replace(/(?:\.lock)+$/i, "")
        .replace(/\.{2,}/g, ".").replace(/[^A-Za-z0-9_-]/g, "-") || "machine";
      const saveRef = `${DAEX_SAVE_REF_PREFIX}${args.laneId}/${machineKey}`;
      const update = await runGit(["update-ref", localRef, snapshotCommitSha, previousSha ?? ""], {
        cwd: args.worktreePath, timeoutMs: 10_000,
      });
      if (update.exitCode !== 0) {
        return { status: "failed", reason: "local_ref_failed", error: "Could not record the private save locally. Check Git ref permissions and retry." };
      }
      lastSavedByKey.delete(stateKey);
      const pushArgs = ["-c", "http.followRedirects=false", "push", "--no-verify", "--no-follow-tags", "--recurse-submodules=no"];
      const localOnly = (secret: boolean, syncStep?: SyncStep): DaexAutoSaveResult => {
        const reason = secret ? "secret_in_history" : "sync_failed";
        const error = secret
          ? "Saved locally only. Git history may contain a secret. Review it before syncing."
          : "Saved locally only. DAEX could not sync the recovery copy. Check your connection and sign-in.";
        deps.logger?.warn("daex_auto_save.saved_local", { laneId: args.laneId, reason });
        return { status: "saved_local", reason, treeSha, headSha, commitSha: snapshotCommitSha,
          localRef, error, skippedLargeFiles, skippedSecretFiles, ...(syncStep ? { syncStep } : {}) };
      };
      const cwd = args.worktreePath;
      const remote = (command: string[]) => runGitWithGithubAuthFallback(
        ["-c", "http.followRedirects=false", ...command], { cwd, timeoutMs: 60_000 });
      let pushRes;
      // A changed destination, cancellation, sign-in, offline or policy refusal is
      // still a local save. Only unexpected failures carry a reporting step.
      let step: SyncStep = "list_remote";
      const syncFailure = (result: { stderr: string; stdout: string; cancelled?: boolean; timedOut?: boolean }) => {
        const text = result.stderr + "\n" + result.stdout;
        const expected = result.cancelled || result.timedOut || isGitAuthFailure(text)
          || /offline|could not resolve host|failed to connect|network is unreachable|connection timed out/i.test(text);
        return localOnly(false, expected ? undefined : step);
      };
      try {
        if (originUrl !== await privateSaveDestination(cwd)) return localOnly(false);
        const listing = await remote(["ls-remote", "--refs", originUrl, saveRef]);
        if (listing.exitCode || listing.stdoutTruncated) return syncFailure(listing);
        const tip = listing.stdout.trim().split("\t")[0] ?? "";
        if (listing.stdout.trim() && (!/^[a-f0-9]{40}$/.test(tip) || listing.stdout.trim() !== tip + "\t" + saveRef)) {
          return localOnly(false, "invalid_ref");
        }
        if (tip) {
          step = "fetch";
          const fetched = await remote(["fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", originUrl, saveRef]);
          if (fetched.exitCode) return syncFailure(fetched);
          step = "compare";
          const included = await runGit(["--no-replace-objects", "merge-base", "--is-ancestor", tip, snapshotCommitSha], { cwd });
          if (included.exitCode === 1) {
            // Preserve both histories even after loss of the local recovery ref.
            step = "join";
            const joined = await runGit(["commit-tree", treeSha, "-p", snapshotCommitSha, "-p", tip, "-m", "daex:auto-save"], {
              cwd, env: identity,
            });
            if (joined.exitCode || !joined.stdout.trim()) return syncFailure(joined);
            step = "record";
            const recorded = await runGit(["update-ref", localRef, joined.stdout.trim(), snapshotCommitSha], { cwd });
            if (recorded.exitCode) return syncFailure(recorded);
            snapshotCommitSha = joined.stdout.trim();
          } else if (included.exitCode !== 0) return syncFailure(included);
        }
        // Include unsent snapshots (and HEAD when it is actually pushed), even those whose files have since been deleted.
        step = "history";
        await checkGitHistory(cwd, "autosave", [snapshotCommitSha, ...(headSha && !headOversized ? [headSha] : []), ...(tip ? ["^" + tip] : [])]);
        if (originUrl !== await privateSaveDestination(cwd)) return localOnly(false);
        step = "push";
        pushRes = await runGitWithGithubAuthFallback(
          [...pushArgs, "--force-with-lease=" + saveRef + ":" + tip, originUrl, snapshotCommitSha + ":" + saveRef],
          { cwd, timeoutMs: 120_000 },
        );
      } catch (error) {
        if (isCodedError(error, "secret_detected_public_publish")) return localOnly(true);
        if (isExpectedOutcome(error) || (error instanceof Error && ["AbortError", "CanceledError", "CancellationError"].includes(error.name))) return localOnly(false);
        return syncFailure({ stderr: error instanceof Error ? error.message : "", stdout: "" });
      }

      if (pushRes.exitCode !== 0) {
        const capReason = classifyAutoSaveCapReason(`${pushRes.stderr}\n${pushRes.stdout}`);
        if (capReason) {
          deps.analytics?.captureInternal({
            event: "ade_feature_used",
            surface: analyticsSurface,
            dedupeKey: `artifacts:auto_save_cap_hit:${args.laneId}:${capReason}`,
            minimumIntervalMs: AUTO_SAVE_ANALYTICS_INTERVAL_MS,
            properties: {
              feature: "artifacts",
              action: "auto_save_cap_hit",
              outcome: "failed",
              mode: "automatic",
              reason: capReason,
            },
          });
        }
        return capReason ? localOnly(false) : syncFailure(pushRes);
      }

      lastSavedByKey.set(stateKey, { treeSha, headSha, headOversized, commitSha: snapshotCommitSha });

      // Separately attempt a fast-forward-only push of real commits on a non-main lane branch.
      let branchPushed = false;
      let branchDiverged = false;
      const cleanBranch = args.branchName?.trim().replace(/^refs\/heads\//, "") ?? "";
      const cleanDefault = (args.defaultBranch?.trim() || "main").replace(/^refs\/heads\//, "");
      if (headSha && cleanBranch && cleanBranch !== cleanDefault && !headOversized
        && originUrl === await privateSaveDestination(cwd) && await isOnBranch(cwd, cleanBranch)) {
        const branchPush = await runGitWithGithubAuthFallback(
          [...pushArgs, originUrl, `${headSha}:refs/heads/${cleanBranch}`],
          { cwd: args.worktreePath, timeoutMs: 60_000 },
        ).catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
        if (branchPush.exitCode === 0) {
          branchPushed = true;
        } else if (isNonFastForward(`${branchPush.stderr}\n${branchPush.stdout}`)) {
          branchDiverged = true;
        } else {
          deps.logger?.warn("daex_auto_save.branch_push_failed", { laneId: args.laneId });
        }
      } else if (headSha && cleanBranch && cleanBranch !== cleanDefault && !headOversized) {
        deps.logger?.warn("daex_auto_save.checkout_changed", { laneId: args.laneId });
        deps.onSkippedFilesNote?.({ laneId: args.laneId, skippedLargeFiles, skippedSecretFiles,
          kind: "branch", note: "Recovery copy saved. The lane checkout changed, so its branch was not pushed." });
      }

      deps.logger?.debug?.("daex_auto_save.completed", {
        laneId: args.laneId,
        reason: args.reason ?? "turn_end",
        branchPushed,
        branchDiverged,
        skippedLargeCount: skippedLargeFiles.length,
        skippedSecretCount: skippedSecretFiles.length,
      });

      return {
        status: "saved",
        treeSha,
        headSha,
        commitSha: snapshotCommitSha,
        saveRef,
        branchPushed,
        branchDiverged,
        skippedLargeFiles,
        skippedSecretFiles,
      };
    } finally {
      try {
        fs.rmSync(tempIndex, { force: true });
      } catch {
        deps.logger?.warn("daex_auto_save.index_cleanup_failed", { laneId: args.laneId });
      }
    }
  };

  const saveLaneSnapshot = async (args: {
    worktreePath: string;
    laneId: string;
    machineKey: string;
    branchName?: string | null;
    defaultBranch?: string | null;
    reason?: string;
  }): Promise<DaexAutoSaveResult> => {
    const key = `${args.laneId}:${args.machineKey}`;
    const existing = inFlightByKey.get(key);
    if (existing) {
      trailingSaveNeeded.add(key);
      return await existing;
    }
    const promise = withRepositoryBarrier(args.worktreePath, async () => {
      for (;;) {
        try {
          const result = await runSave(args);
          if (!trailingSaveNeeded.delete(key)) return result;
          if (result.status === "failed") deps.logger?.warn("daex_auto_save.retry_after_failure", { laneId: args.laneId, reason: result.reason });
        } catch (error) {
          if (!trailingSaveNeeded.delete(key)) throw error;
          deps.logger?.warn("daex_auto_save.retry_after_failure", { laneId: args.laneId });
        }
      }
    }).finally(() => {
      if (inFlightByKey.get(key) === promise) inFlightByKey.delete(key);
    });
    inFlightByKey.set(key, promise);
    return await promise;
  };

  const startPeriodicAutoSave = (
    laneKey: string,
    runTick: () => Promise<void> | void,
    intervalMs: number = DAEX_AUTO_SAVE_INTERVAL_MS,
  ): void => {
    if (periodicTimers.has(laneKey)) return;
    const timer = setInterval(() => {
      void Promise.resolve().then(runTick).catch(() => deps.logger?.warn("daex_auto_save.tick_failed", {}));
    }, intervalMs);
    timer.unref?.();
    periodicTimers.set(laneKey, timer);
  };

  const stopPeriodicAutoSave = (laneKey: string): void => {
    const timer = periodicTimers.get(laneKey);
    if (!timer) return;
    clearInterval(timer);
    periodicTimers.delete(laneKey);
  };

  const stopAllPeriodicAutoSaves = (): void => {
    for (const timer of periodicTimers.values()) clearInterval(timer);
    periodicTimers.clear();
  };

  return {
    saveLaneSnapshot,
    startPeriodicAutoSave,
    stopPeriodicAutoSave,
    stopAllPeriodicAutoSaves,
  };
}

export type DaexAutoSaveService = ReturnType<typeof createDaexAutoSaveService>;
