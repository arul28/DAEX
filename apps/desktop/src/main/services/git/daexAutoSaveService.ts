import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { DAEX_LOCAL_SAVE_REF_PREFIX, DAEX_SAVE_REF_PREFIX, isDaexHostedRemote } from "../../../shared/codeHost";
import { containsSecretToken } from "../../../shared/secretTokenShapes";
import { runGit } from "./git";
import { runGitWithGithubAuthFallback } from "./gitTransportAuth";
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

export const MAX_ARTIFACT_FILE_BYTES = 31 * 1024 * 1024;
const SECRET_SCAN_MAX_BYTES = 256 * 1024;
export const DAEX_AUTO_SAVE_INTERVAL_MS = 10 * 60_000;

export const SECRET_FILE_NAME_PATTERN =
  /^(?:.*\/)?(?:\.env(?:\.[^/]+)?|id_(?:rsa|ed25519|ecdsa|dsa)|.*\.(?:pem|key|p12|pfx|p8|jks|keystore)|credentials\.json|service[-_]account[^/]*\.json|\.npmrc|\.pypirc|\.netrc)$/i;

const SAFE_ENV_EXAMPLE_PATTERN = /(?:^|\/)\.env\.(?:example|sample|template)$/i;

export function isIgnoredAutoSavePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  return normalized === ".ade"
    || normalized.startsWith(".ade/")
    || normalized === ".daex"
    || normalized.startsWith(".daex/");
}

export function isSecretFileName(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  if (SAFE_ENV_EXAMPLE_PATTERN.test(normalized)) return false;
  return SECRET_FILE_NAME_PATTERN.test(normalized);
}

export type DaexAutoSaveResult =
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
      treeSha: string;
      headSha: string | null;
      commitSha: string;
      localRef: string;
      error: string;
      skippedLargeFiles: string[];
      skippedSecretFiles: string[];
    };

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

function parsePorcelainZ(stdout: string): StatusEntry[] {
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

function fileContainsSecretToken(absPath: string, size: number): boolean {
  if (size <= 0 || size > SECRET_SCAN_MAX_BYTES) return false;
  try {
    const buf = fs.readFileSync(absPath);
    if (buf.includes(0)) return false; // Binary file.
    return containsSecretToken(buf.toString("utf8"));
  } catch {
    return false;
  }
}

async function headRangeHasOversizedBlob(
  cwd: string,
  headSha: string,
  lastSavedHeadSha: string | null,
): Promise<boolean> {
  const range = lastSavedHeadSha && lastSavedHeadSha !== headSha
    ? `${lastSavedHeadSha}..${headSha}`
    : headSha;
  const revList = await runGit(["rev-list", "--objects", "--no-object-names", range], { cwd, timeoutMs: 30_000 });
  if (revList.exitCode !== 0 || revList.stdoutTruncated) return true;
  if (!revList.stdout.trim()) return false;

  const oids = revList.stdout
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/)[0] ?? "")
    .filter((oid) => /^[0-9a-f]{40}$/i.test(oid));
  if (oids.length === 0) return false;

  const batch = await runGit(
    ["cat-file", "--batch-check=%(objecttype) %(objectsize)"],
    { cwd, timeoutMs: 30_000, stdin: `${oids.join("\n")}\n` },
  );
  if (batch.exitCode !== 0 || batch.stdoutTruncated) return true;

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
    laneId: string;
    skippedLargeFiles: string[];
    skippedSecretFiles: string[];
    note: string;
  }) => void;
} = {}) {
  const analyticsSurface: ProductAnalyticsSurface = deps.analyticsSurface ?? "api";
  const lastSavedByKey = new Map<string, LastSavedSnapshot>();
  const inFlightByKey = new Map<string, Promise<DaexAutoSaveResult>>();
  const periodicTimers = new Map<string, ReturnType<typeof setInterval>>();

  const formatSkipNote = (skippedLargeFiles: string[], skippedSecretFiles: string[]): string | null => {
    const parts: string[] = [];
    if (skippedLargeFiles.length > 0) {
      const first = skippedLargeFiles[0]!;
      const extra = skippedLargeFiles.length > 1 ? ` (+${skippedLargeFiles.length - 1} more)` : "";
      const hhmm = new Date().toTimeString().slice(0, 5);
      parts.push(`Not saved since ${hhmm}: ${first}${extra} is over 32 MB.`);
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

    const originRes = await runGit(["remote", "get-url", "origin"], {
      cwd: args.worktreePath,
      timeoutMs: 5_000,
    }).catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
    const originUrl = originRes.exitCode === 0 ? originRes.stdout.trim() : "";
    if (!isDaexHostedRemote(originUrl)) {
      return { status: "skipped", reason: "not_daex" };
    }

    const stateKey = `${args.laneId}:${args.machineKey}`;
    const lastSaved = lastSavedByKey.get(stateKey) ?? null;

    const headRes = await runGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
      cwd: args.worktreePath,
      timeoutMs: 5_000,
    }).catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
    const headSha = headRes.exitCode === 0 && /^[0-9a-f]{40}$/i.test(headRes.stdout.trim())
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
        { cwd: args.worktreePath, timeoutMs: 30_000 },
      );
      if (statusRes.exitCode !== 0 || statusRes.stdoutTruncated) {
        throw new Error(`git status failed: ${statusRes.stderr.trim()}`);
      }

      const entries = parsePorcelainZ(statusRes.stdout);
      const toRemove: string[] = [];
      const toAdd: string[] = [];

      for (const entry of entries) {
        if (isIgnoredAutoSavePath(entry.path)) continue;
        const absPath = path.join(args.worktreePath, entry.path);
        const isDeleted = entry.code[1] === "D" || (entry.code[0] === "D" && !fs.existsSync(absPath));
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

        const isUntrackedOrNew = entry.code === "??" || entry.code[0] === "A";
        if (isUntrackedOrNew && stat.isFile()) {
          if (isSecretFileName(entry.path) || fileContainsSecretToken(absPath, stat.size)) {
            skippedSecretFiles.push(entry.path);
            continue;
          }
        }
        toAdd.push(entry.path);
      }

      const headOversized = headSha
        ? lastSaved?.headSha === headSha ? lastSaved.headOversized
          : await headRangeHasOversizedBlob(args.worktreePath, headSha, lastSaved?.headOversized ? null : lastSaved?.headSha ?? null)
        : false;
      if (headOversized && headSha) {
        const tree = await runGit(["ls-tree", "-r", "-l", "-z", headSha], {
          cwd: args.worktreePath, timeoutMs: 60_000, maxOutputBytes: 64 * 1024 * 1024,
        });
        if (tree.exitCode !== 0 || tree.stdoutTruncated) throw new Error("Cannot check the size of tracked files.");
        const replaced = new Set([...toAdd, ...toRemove, ...skippedLargeFiles]);
        for (const entry of tree.stdout.split("\0")) {
          const tab = entry.indexOf("\t");
          if (tab < 0) continue;
          const [, type, , size] = entry.slice(0, tab).split(/\s+/);
          if (type !== "blob" || Number(size) < MAX_ARTIFACT_FILE_BYTES) continue;
          const file = entry.slice(tab + 1);
          if (toRemove.includes(file)) continue;
          toRemove.push(file);
          if (!replaced.has(file)) skippedLargeFiles.push(file);
        }
      }
      const stage = async (command: string[], paths: string[]) => {
        if (!paths.length) return;
        const result = await runGit(command, {
          cwd: args.worktreePath, timeoutMs: 60_000, env: indexEnv, stdin: paths.join("\0") + "\0",
        });
        if (result.exitCode !== 0) throw new Error(`Failed to stage the snapshot: ${result.stderr.trim()}`);
      };
      await stage(["update-index", "--force-remove", "-z", "--stdin"], toRemove);
      await stage(["--literal-pathspecs", "add", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"], toAdd);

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
          note: skipNote,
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

      const parentSha = headOversized ? (lastSaved?.commitSha ?? null) : headSha;

      const commitArgs = [
        "commit-tree",
        treeSha,
        ...(parentSha ? ["-p", parentSha] : []),
        "-m",
        "daex:auto-save",
      ];
      const commitRes = await runGit(commitArgs, {
        cwd: args.worktreePath,
        timeoutMs: 20_000,
        env: {
          GIT_AUTHOR_NAME: "DAEX",
          GIT_AUTHOR_EMAIL: "noreply@ade-app.dev",
          GIT_COMMITTER_NAME: "DAEX",
          GIT_COMMITTER_EMAIL: "noreply@ade-app.dev",
        },
      });
      if (commitRes.exitCode !== 0 || !commitRes.stdout.trim()) {
        throw new Error(`commit-tree failed: ${commitRes.stderr.trim()}`);
      }
      const snapshotCommitSha = commitRes.stdout.trim();

      const machineKey = args.machineKey.trim().replace(/^\.+|\.+$/g, "").replace(/(?:\.lock)+$/i, "")
        .replace(/\.{2,}/g, ".").replace(/[^A-Za-z0-9_-]/g, "-") || "machine";
      const saveRef = `${DAEX_SAVE_REF_PREFIX}${args.laneId}/${machineKey}`;
      const pushRes = await runGitWithGithubAuthFallback(
        ["push", "--force", "--no-verify", "origin", `${snapshotCommitSha}:${saveRef}`],
        { cwd: args.worktreePath, timeoutMs: 120_000 },
      );

      if (pushRes.exitCode !== 0) {
        const localRef = `${DAEX_LOCAL_SAVE_REF_PREFIX}${args.laneId}`;
        await runGit(["update-ref", localRef, snapshotCommitSha], {
          cwd: args.worktreePath,
          timeoutMs: 10_000,
        }).catch(() => undefined);
        const error = pushRes.stderr.trim() || `exit ${pushRes.exitCode}`;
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
        deps.logger?.warn("daex_auto_save.push_failed_saved_local", {
          laneId: args.laneId,
          reason: args.reason ?? "turn_end",
          error: error.slice(0, 200),
        });
        return {
          status: "saved_local",
          treeSha,
          headSha,
          commitSha: snapshotCommitSha,
          localRef,
          error,
          skippedLargeFiles,
          skippedSecretFiles,
        };
      }

      lastSavedByKey.set(stateKey, { treeSha, headSha, headOversized, commitSha: snapshotCommitSha });

      // Separately attempt a fast-forward-only push of real commits on a non-main lane branch.
      let branchPushed = false;
      let branchDiverged = false;
      const cleanBranch = args.branchName?.trim().replace(/^refs\/heads\//, "") ?? "";
      const cleanDefault = (args.defaultBranch?.trim() || "main").replace(/^refs\/heads\//, "");
      if (headSha && cleanBranch && cleanBranch !== cleanDefault && !headOversized) {
        const branchPush = await runGitWithGithubAuthFallback(
          ["push", "--no-verify", "origin", `${headSha}:refs/heads/${cleanBranch}`],
          { cwd: args.worktreePath, timeoutMs: 60_000 },
        ).catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
        if (branchPush.exitCode === 0) {
          branchPushed = true;
        } else if (/non-fast-forward|fetch first|rejected/i.test(`${branchPush.stderr}\n${branchPush.stdout}`)) {
          branchDiverged = true;
        }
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
        // best-effort temp index cleanup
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
    if (existing) return await existing;
    const promise = runSave(args).finally(() => {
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
      void Promise.resolve(runTick()).catch(() => undefined);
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

  const lastSavedCommitFor = (laneId: string, machineKey: string): string | null =>
    lastSavedByKey.get(`${laneId}:${machineKey}`)?.commitSha ?? null;

  return {
    saveLaneSnapshot,
    startPeriodicAutoSave,
    stopPeriodicAutoSave,
    stopAllPeriodicAutoSaves,
    lastSavedCommitFor,
  };
}

export type DaexAutoSaveService = ReturnType<typeof createDaexAutoSaveService>;
