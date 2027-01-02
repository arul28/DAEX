import { ACCOUNT_BLOCKED_MESSAGE, isCloudBlocked } from "./blocks";
import type { CloudUpdateChannel } from "./contract";
import {
  END_STEP,
  UNDO_STEP,
  registerJobKind,
  type CloudJobDeps,
  type JobContext,
  type JobRow,
  type StepResult,
} from "./jobs";
import { CloudProviderError, isTransientProviderError, type CloudProvider } from "./provider";
import { launchOriginOf } from "./http";
import { buildSnapshotScrubScript, parseSnapshotScrubResult } from "./repoSnapshotScrub";
import { channelTemplate, isSnapshotBaseCurrent, readUpdateTargets } from "./updates";
import {
  CLOUD_ENV_METADATA,
  cloudEnvironmentOf,
  logCloud,
  reportCloudFailure,
  type CloudEnv,
} from "./store";

/**
 * Background `cloud_jobs` state machine for Agent 37 per-repo snapshots.
 *
 * Step flow: `fork` → `wait_fork` → `scrub` → `snapshot` (deletes fork immediately
 * in `finally`) → `poll` (waits for Agent 37 template `status === "ready"`).
 *
 * Guarantees:
 * - Temporary forks are NEVER inserted into `cloud_computers`, NEVER billed to user
 *   credits, and ALWAYS deleted in `finally`, `undo`, and `sweepRepoSnapshots`.
 * - A failed clean-room gate aborts immediately, deletes the fork, and NEVER calls
 *   `/snapshot`.
 * - A transient `/snapshot` error (busy, unreachable, timeout, 5xx) keeps the scrubbed
 *   fork and retries for `SNAPSHOT_CREATE_RETRY_MAX_MS`; each run first reads the
 *   template and adopts a revision newer than the one there before this build's first
 *   call (an errored call that published anyway), so a build never publishes twice. A cancel between retries comes only from a snapshot
 *   delete, which marks the row `deleting` and removes the template by name.
 * - Refreshing an existing `ready` snapshot keeps `status = 'ready'` and its live
 *   `base_template_version`/`channel`/`disk_gb` untouched until `/snapshot` actually
 *   publishes rev N+1, so concurrent launches stay warm and failed refreshes leave
 *   rev N intact.
 */

export const REPO_SNAPSHOT_JOB_KIND = "repo_snapshot";

/** Maximum time to poll Agent 37 while a snapshot template stays `saving`. */
export const SNAPSHOT_SAVING_MAX_MS = 15 * 60_000;

const FORK_READY_POLL_MS = 5_000;
const FORK_READY_MAX_MS = 5 * 60_000;
const SCRUB_EXEC_TIMEOUT_MS = 180_000;
const SNAPSHOT_POLL_DELAY_MS = 15_000;
const SNAPSHOT_POLL_RETRY_MS = 20_000;
/**
 * How long `stepSnapshot` keeps the scrubbed fork alive and retries `/snapshot` after a
 * transient provider error (e.g. Agent 37's "busy changing state"), measured from step start.
 */
const SNAPSHOT_CREATE_RETRY_MAX_MS = 3 * 60_000;
const SNAPSHOT_CREATE_RETRY_DELAY_MS = 15_000;

export type SnapshotJobParams = {
  snapshotId: string;
  snapshotName: string;
  sourceInstanceId: string;
  repoKey: string;
  setupFingerprint: string;
  instanceType: "default" | "vm";
  region: string;
  channel: CloudUpdateChannel;
  baseTemplateVersion: string;
  diskGb: number;
  hadPriorReady: boolean;
  priorRevision: number;
  verifiedDeps?: boolean;
};

type SnapshotJobFacts = {
  forkId?: string;
  forkRegion?: string;
  forkDiskGb?: number;
  commitSha?: string | null;
  lockfileFingerprint?: string | null;
  branch?: string | null;
  leanPrimary?: boolean;
  revision?: number;
  snapshotCreatedAt?: number;
  publishedNewRevision?: boolean;
  /**
   * The template as Agent 37 had it before this build's first `/snapshot` call, saved before
   * that call. Its presence means a call was tried: a retry adopts only a newer revision, never
   * one an earlier (failed) build left under the same name.
   */
  snapshotBaseline?: { existed: boolean; revision: number | null; updated?: number | null };
};

function paramsOf(job: JobRow): SnapshotJobParams | null {
  try {
    const raw = JSON.parse(job.params_json ?? "{}") as Partial<SnapshotJobParams>;
    if (
      typeof raw.snapshotId !== "string" || !raw.snapshotId.trim()
      || typeof raw.snapshotName !== "string" || !raw.snapshotName.trim()
      || typeof raw.sourceInstanceId !== "string" || !raw.sourceInstanceId.trim()
    ) {
      return null;
    }
    return {
      snapshotId: raw.snapshotId.trim(),
      snapshotName: raw.snapshotName.trim(),
      sourceInstanceId: raw.sourceInstanceId.trim(),
      repoKey: typeof raw.repoKey === "string" ? raw.repoKey : "",
      setupFingerprint: typeof raw.setupFingerprint === "string" ? raw.setupFingerprint : "",
      instanceType: raw.instanceType === "vm" ? "vm" : "default",
      region: typeof raw.region === "string" ? raw.region : "",
      channel: raw.channel === "beta" ? "beta" : "stable",
      baseTemplateVersion: typeof raw.baseTemplateVersion === "string" ? raw.baseTemplateVersion : "",
      diskGb: typeof raw.diskGb === "number" && Number.isFinite(raw.diskGb) && raw.diskGb > 0 ? Math.round(raw.diskGb) : 4,
      hadPriorReady: raw.hadPriorReady === true,
      priorRevision: typeof raw.priorRevision === "number" && Number.isFinite(raw.priorRevision) && raw.priorRevision >= 0 ? Math.round(raw.priorRevision) : 0,
      verifiedDeps: raw.verifiedDeps === true,
    };
  } catch {
    return null;
  }
}

function factsOf(job: JobRow): SnapshotJobFacts {
  try {
    return JSON.parse(job.facts_json ?? "{}") as SnapshotJobFacts;
  } catch {
    return {};
  }
}

function withFacts(job: JobRow, patch: Partial<SnapshotJobFacts>): string {
  return JSON.stringify({ ...factsOf(job), ...patch });
}

function providerErrorCode(error: unknown, fallback: string): string {
  return error instanceof CloudProviderError ? error.code : fallback;
}

function failSnapshotStep(snapshotId: string, step: string, code: string, error: string): StepResult {
  reportCloudFailure("cloud.repo_snapshot_step_failed", {
    snapshotId,
    step,
    code,
    message: error.slice(0, 200),
  });
  return { kind: "fail", error, code, reported: true };
}

/**
 * Deletes an ephemeral provider instance (temporary snapshot fork or disposable Verify box)
 * on Agent 37. Treats `not_found` (404) as already deleted.
 *
 * Defense-in-depth: when `env` is supplied, refuses to delete any instance that has an active
 * persistent row in `cloud_computers` (those must ALWAYS pass `deleteThroughGate`).
 */
export async function deleteEphemeralInstance(
  provider: Pick<CloudProvider, "deleteInstance">,
  instanceId: string,
  meta: { kind: "snapshot_fork" | "verify_runner"; ownerId: string; reason: string },
  env?: Pick<CloudEnv, "DB">,
): Promise<boolean> {
  if (env) {
    const persistent = await env.DB.prepare(
      "select 1 as found from cloud_computers where instance_id = ? and deleted_at is null limit 1",
    ).bind(instanceId).first<{ found: number }>();
    if (persistent) {
      reportCloudFailure("cloud.ephemeral_delete_refused_persistent_computer", {
        kind: meta.kind,
        instanceId,
        reason: meta.reason,
      });
      return false;
    }
  }
  try {
    await provider.deleteInstance(instanceId);
    return true;
  } catch (error) {
    if (error instanceof CloudProviderError && (error.code === "not_found" || error.status === 404)) return true;
    const event = meta.kind === "verify_runner" ? "cloud.verify_runner_delete_failed" : "cloud.repo_snapshot_fork_delete_failed";
    reportCloudFailure(event, {
      ...(meta.kind === "verify_runner" ? { runId: meta.ownerId, instanceId } : { snapshotId: meta.ownerId, forkId: instanceId }),
      reason: meta.reason,
      code: providerErrorCode(error, "delete_failed"),
      message: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
    });
    return false;
  }
}

/** Deletes a temporary snapshot fork on Agent 37. Treats `not_found` as already deleted. */
export async function deleteTemporaryFork(
  provider: Pick<CloudProvider, "deleteInstance">,
  forkId: string,
  meta: { snapshotId: string; reason: string },
): Promise<boolean> {
  return await deleteEphemeralInstance(provider, forkId, { kind: "snapshot_fork", ownerId: meta.snapshotId, reason: meta.reason });
}

/** Finds all non-deleted temporary forks tagged for `snapshotId` in this deployment environment. */
async function findTaggedSnapshotForks(
  env: CloudEnv,
  provider: Pick<CloudProvider, "listInstances">,
  snapshotId: string,
): Promise<Awaited<ReturnType<CloudProvider["listInstances"]>>> {
  const deployEnv = cloudEnvironmentOf(env);
  const existing = await provider.listInstances();
  return existing.filter((inst) =>
    inst.metadata.ade_snapshot_fork === "1"
    && inst.metadata.ade_snapshot_id === snapshotId
    && (inst.metadata[CLOUD_ENV_METADATA] ?? "production") === deployEnv
    && inst.status !== "deleting" && inst.status !== "deleted",
  );
}

/**
 * Deletes every temporary fork associated with `snapshotId` (both an explicit
 * `knownForkId` and any provider-side fork tagged `ade_snapshot_id === snapshotId`).
 * When `jobId` is supplied, skips forks tagged for a different build job so a late
 * undo or retry can never delete a replacement build's fork.
 * Returns false if scanning or any deletion fails so callers can retry cleanup.
 */
async function deleteAllSnapshotForks(
  env: CloudEnv,
  provider: Pick<CloudProvider, "listInstances" | "deleteInstance">,
  snapshotId: string,
  reason: string,
  knownForkId?: string | null,
  jobId?: string | null,
): Promise<boolean> {
  const forkIds = new Set<string>();
  if (knownForkId) forkIds.add(knownForkId);
  let scanOk = true;
  try {
    const tagged = await findTaggedSnapshotForks(env, provider, snapshotId);
    for (const inst of tagged) {
      if (jobId && inst.metadata.ade_snapshot_job_id && inst.metadata.ade_snapshot_job_id !== jobId) continue;
      forkIds.add(inst.id);
    }
  } catch (error) {
    scanOk = false;
    reportCloudFailure("cloud.repo_snapshot_fork_cleanup_scan_failed", {
      snapshotId,
      reason,
      code: providerErrorCode(error, "scan_failed"),
      message: error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160),
    });
  }
  let allDeleted = scanOk;
  for (const forkId of forkIds) {
    const deleted = await deleteTemporaryFork(provider, forkId, { snapshotId, reason });
    if (!deleted) allDeleted = false;
  }
  return allDeleted;
}

async function stepFork(env: CloudEnv, job: JobRow, ctx: JobContext, params: SnapshotJobParams): Promise<StepResult> {
  const existingForkId = factsOf(job).forkId;
  if (existingForkId) {
    return { kind: "next", step: "wait_fork", patch: { message: "Waiting for temporary fork to start…" } };
  }

  const row = await env.DB.prepare("select status, build_job_id from cloud_repo_snapshots where id = ? and user_id = ?")
    .bind(params.snapshotId, job.user_id).first<{ status: string; build_job_id: string | null }>();
  if (!row || row.status === "deleting" || (row.build_job_id && row.build_job_id !== job.job_id)) {
    if (!row || row.status === "deleting") {
      const cleaned = await deleteAllSnapshotForks(env, ctx.provider, params.snapshotId, "aborted_deleted_before_fork");
      if (!cleaned) {
        if (ctx.now - (job.step_started_at ?? job.created_at) > FORK_READY_MAX_MS) {
          return failSnapshotStep(params.snapshotId, "fork", "fork_cleanup_failed", "Failed to delete temporary fork for deleted snapshot.");
        }
        return { kind: "wait", delayMs: 15_000 };
      }
    }
    return { kind: "end", patch: { state: "done", message: "Snapshot build superseded or deleted." } };
  }

  // Always check for an existing fork tagged for this snapshot before calling forkInstance.
  // A previous wait retry (which does NOT increment job.attempts) or Worker isolate death
  // mid-forkInstance can leave a live fork on Agent 37; adopting it makes stepFork idempotent.
  const deployEnv = cloudEnvironmentOf(env);
  let fork = null as Awaited<ReturnType<CloudProvider["forkInstance"]>> | null;
  try {
    const matches = await findTaggedSnapshotForks(env, ctx.provider, params.snapshotId);
    const currentBuildMatches = matches.filter((inst) => inst.metadata.ade_snapshot_job_id === job.job_id);
    const staleMatches = matches.filter((inst) => inst.metadata.ade_snapshot_job_id !== job.job_id);
    fork = currentBuildMatches.find((inst) => inst.status === "running")
      ?? currentBuildMatches.find((inst) => inst.status !== "error" && inst.status !== "failed")
      ?? currentBuildMatches[0]
      ?? null;
    if (fork) {
      logCloud("cloud.repo_snapshot_fork_adopted", {
        snapshotId: params.snapshotId,
        forkId: fork.id,
        status: fork.status,
        duplicates: Math.max(0, currentBuildMatches.length - 1),
        staleForks: staleMatches.length,
      });
    }
    let allExtrasDeleted = true;
    for (const stale of staleMatches) {
      const deleted = await deleteTemporaryFork(ctx.provider, stale.id, {
        snapshotId: params.snapshotId,
        reason: "stale_fork_cleanup",
      });
      if (!deleted) allExtrasDeleted = false;
    }
    if (fork) {
      for (const extra of currentBuildMatches) {
        if (extra.id !== fork.id) {
          const deleted = await deleteTemporaryFork(ctx.provider, extra.id, {
            snapshotId: params.snapshotId,
            reason: "duplicate_fork_cleanup",
          });
          if (!deleted) allExtrasDeleted = false;
        }
      }
    }
    if (!allExtrasDeleted) {
      if (ctx.now - (job.step_started_at ?? job.created_at) > FORK_READY_MAX_MS) {
        return failSnapshotStep(params.snapshotId, "fork", "duplicate_fork_delete_failed", "Failed to delete stale or duplicate temporary snapshot forks.");
      }
      return { kind: "wait", delayMs: 15_000 };
    }
  } catch (error) {
    logCloud("cloud.repo_snapshot_fork_adopt_scan_failed", {
      snapshotId: params.snapshotId,
      error: error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160),
    });
    if (ctx.now - (job.step_started_at ?? job.created_at) > FORK_READY_MAX_MS) {
      await deleteAllSnapshotForks(env, ctx.provider, params.snapshotId, "fork_timeout", null, job.job_id);
      return failSnapshotStep(params.snapshotId, "fork", "fork_timeout", "Timed out creating temporary fork for snapshot.");
    }
    return { kind: "wait", delayMs: 15_000 };
  }

  // Security gate (B1): if the source instance is a disposable Verify runner, verify
  // unconditionally BEFORE adopting or forking that untrusted PR code has NEVER touched disk
  // and the runner is still live. Prevents any delayed/retried fork from poisoning the shared snapshot.
  const verifyRunnerSource = await env.DB.prepare(
    "select untrusted_code_seen, state, destroyed_at from cloud_verify_runners where instance_id = ? limit 1",
  ).bind(params.sourceInstanceId).first<{ untrusted_code_seen: number; state: string; destroyed_at: number | null }>();
  if (
    verifyRunnerSource
    && (
      verifyRunnerSource.untrusted_code_seen !== 0
      || verifyRunnerSource.destroyed_at != null
      || verifyRunnerSource.state === "destroying"
      || verifyRunnerSource.state === "destroyed"
    )
  ) {
    return { kind: "fail", error: "Verify sandbox is no longer eligible for a clean-main snapshot fork.", code: "verify_untrusted_code_seen", refused: true };
  }

  if (!fork) {
    if (await isCloudBlocked(env, job.user_id)) {
      return { kind: "fail", error: ACCOUNT_BLOCKED_MESSAGE, code: "account_blocked", refused: true };
    }
    const forkName = `snap-${params.snapshotId.slice(0, 8)}`;
    try {
      fork = await ctx.provider.forkInstance(params.sourceInstanceId, {
        name: forkName,
        metadata: {
          ade_snapshot_fork: "1",
          ade_snapshot_id: params.snapshotId,
          ade_snapshot_job_id: job.job_id,
          [CLOUD_ENV_METADATA]: deployEnv,
        },
      });
    } catch (error) {
      if (error instanceof CloudProviderError && (error.code === "not_found" || error.code === "invalid_request")) {
        if (error.code === "not_found") {
          const [sourceRow, verifyRunnerRow] = await Promise.all([
            env.DB.prepare("select deleted_at from cloud_computers where instance_id = ? and user_id = ?")
              .bind(params.sourceInstanceId, job.user_id).first<{ deleted_at: number | null }>(),
            env.DB.prepare("select destroyed_at from cloud_verify_runners where instance_id = ? and user_id = ?")
              .bind(params.sourceInstanceId, job.user_id).first<{ destroyed_at: number | null }>(),
          ]);
          const computerGone = !sourceRow || sourceRow.deleted_at != null;
          const runnerGone = !verifyRunnerRow || verifyRunnerRow.destroyed_at != null;
          if (computerGone && runnerGone) {
            return { kind: "fail", error: "Source computer was deleted before snapshot fork.", code: "source_deleted", refused: true };
          }
        }
        await deleteAllSnapshotForks(env, ctx.provider, params.snapshotId, "fork_failed", null, job.job_id);
        return failSnapshotStep(params.snapshotId, "fork", error.code, `Source computer unavailable for snapshot fork (${error.code}).`);
      }
      if (ctx.now - (job.step_started_at ?? job.created_at) > FORK_READY_MAX_MS) {
        await deleteAllSnapshotForks(env, ctx.provider, params.snapshotId, "fork_timeout", null, job.job_id);
        return failSnapshotStep(params.snapshotId, "fork", "fork_timeout", "Timed out creating temporary fork for snapshot.");
      }
      return { kind: "wait", delayMs: 15_000 };
    }
  }

  const forkRegion = fork.region?.trim() || params.region || "";
  const forkDiskGb = Math.max(params.diskGb, Math.round(fork.resources?.disk ?? params.diskGb));
  await env.DB.prepare("update cloud_repo_snapshots set fork_instance_id = ?, updated_at = ? where id = ? and user_id = ?")
    .bind(fork.id, ctx.now, params.snapshotId, job.user_id).run();
  logCloud("cloud.repo_snapshot_forked", {
    snapshotId: params.snapshotId,
    sourceInstanceId: params.sourceInstanceId,
    forkId: fork.id,
    region: forkRegion,
    diskGb: forkDiskGb,
  });

  const nextFacts = withFacts(job, { forkId: fork.id, forkRegion, forkDiskGb });
  if (fork.status === "running") {
    return { kind: "next", step: "scrub", patch: { message: "Scrubbing temporary fork for clean-room snapshot…", facts_json: nextFacts } };
  }
  return { kind: "next", step: "wait_fork", patch: { message: "Waiting for temporary fork to boot…", facts_json: nextFacts }, delayMs: FORK_READY_POLL_MS };
}

async function stepWaitFork(job: JobRow, ctx: JobContext, params: SnapshotJobParams): Promise<StepResult> {
  const forkId = factsOf(job).forkId;
  if (!forkId) return failSnapshotStep(params.snapshotId, "wait_fork", "missing_fork", "Temporary fork ID missing.");
  if (ctx.now - (job.step_started_at ?? job.created_at) > FORK_READY_MAX_MS) {
    return failSnapshotStep(params.snapshotId, "wait_fork", "fork_timeout", "Temporary snapshot fork did not become running in time.");
  }
  try {
    const inst = await ctx.provider.getInstance(forkId);
    if (inst.status === "running") {
      const forkRegion = inst.region?.trim() || factsOf(job).forkRegion || params.region || "";
      const forkDiskGb = Math.max(params.diskGb, Math.round(inst.resources?.disk ?? params.diskGb));
      return {
        kind: "next",
        step: "scrub",
        patch: {
          message: "Scrubbing temporary fork for clean-room snapshot…",
          facts_json: withFacts(job, { forkRegion, forkDiskGb }),
        },
      };
    }
    if (inst.status === "error" || inst.status === "failed" || inst.status === "deleted") {
      return failSnapshotStep(params.snapshotId, "wait_fork", "fork_failed", `Temporary fork entered ${inst.status}.`);
    }
    return { kind: "wait", delayMs: FORK_READY_POLL_MS };
  } catch (error) {
    if (error instanceof CloudProviderError && error.code === "not_found") {
      return failSnapshotStep(params.snapshotId, "wait_fork", "fork_missing", "Temporary snapshot fork disappeared.");
    }
    return { kind: "wait", delayMs: FORK_READY_POLL_MS };
  }
}

async function stepScrub(job: JobRow, ctx: JobContext, params: SnapshotJobParams): Promise<StepResult> {
  const forkId = factsOf(job).forkId;
  if (!forkId) return failSnapshotStep(params.snapshotId, "scrub", "missing_fork", "Temporary fork ID missing before scrub.");

  const origin = launchOriginOf(params.repoKey);
  if (!origin) return failSnapshotStep(params.snapshotId, "scrub", "invalid_origin", "Missing snapshot repository identity.");
  const script = buildSnapshotScrubScript({
    expectedOrigin: "https://" + origin + ".git",
    verifiedDeps: params.verifiedDeps === true,
  });
  let execResult;
  try {
    execResult = await ctx.provider.exec(forkId, script, SCRUB_EXEC_TIMEOUT_MS);
  } catch (error) {
    if (error instanceof CloudProviderError && error.code === "not_found") {
      return failSnapshotStep(params.snapshotId, "scrub", "fork_missing", "Temporary snapshot fork vanished during scrub.");
    }
    return failSnapshotStep(
      params.snapshotId,
      "scrub",
      "scrub_exec_failed",
      `Scrub execution failed: ${error instanceof Error ? error.message.slice(0, 180) : "unknown"}`,
    );
  }

  const parsed = parseSnapshotScrubResult(execResult);
  if (!parsed.gateOk) {
    const code = parsed.failureCode;
    const reason = parsed.gateReason ?? code;
    reportCloudFailure(
      "cloud.repo_snapshot_scrub_gate_failed",
      {
        snapshotId: params.snapshotId,
        forkId,
        code,
        reason,
        exitCode: execResult.exitCode,
      },
      "cloud",
      parsed.gateCategories.length > 0 ? { gateCategories: parsed.gateCategories } : undefined,
    );
    return { kind: "fail", error: parsed.reason, code, reported: true };
  }

  logCloud("cloud.repo_snapshot_scrub_ok", {
    snapshotId: params.snapshotId,
    forkId,
    commitSha: parsed.commitSha,
    leanPrimary: parsed.leanPrimary,
  });

  return {
    kind: "next",
    step: "snapshot",
    patch: {
      message: "Saving clean-room snapshot template…",
      facts_json: withFacts(job, {
        commitSha: parsed.commitSha,
        lockfileFingerprint: parsed.lockfileFingerprint,
        branch: parsed.branch,
        leanPrimary: parsed.leanPrimary,
      }),
    },
  };
}

/** Whether `tpl` holds a revision published after `baseline` was read (by revision, else by update time). */
function templateNewerThan(
  tpl: NonNullable<Awaited<ReturnType<CloudProvider["getTemplate"]>>>,
  baseline: NonNullable<SnapshotJobFacts["snapshotBaseline"]>,
): boolean {
  if (!baseline.existed) return true;
  if (tpl.revision != null && baseline.revision != null) return tpl.revision > baseline.revision;
  return tpl.updated != null && baseline.updated != null && tpl.updated > baseline.updated;
}

async function stepSnapshot(env: CloudEnv, job: JobRow, ctx: JobContext, params: SnapshotJobParams): Promise<StepResult> {
  const facts = factsOf(job);
  const forkId = facts.forkId;
  if (!forkId) return failSnapshotStep(params.snapshotId, "snapshot", "missing_fork", "Temporary fork ID missing before snapshot.");
  const elapsedMs = ctx.now - (job.step_started_at ?? job.created_at);

  const current = await env.DB.prepare("select status, revision, build_job_id from cloud_repo_snapshots where id = ? and user_id = ?")
    .bind(params.snapshotId, job.user_id).first<{ status: string; revision: number; build_job_id: string | null }>();

  const cleanupFork = async (reason: string): Promise<boolean> => {
    const deleted = await deleteTemporaryFork(ctx.provider, forkId, { snapshotId: params.snapshotId, reason });
    if (deleted) {
      await env.DB.prepare("update cloud_repo_snapshots set fork_instance_id = null, updated_at = ? where id = ? and user_id = ? and fork_instance_id = ?")
        .bind(ctx.now, params.snapshotId, job.user_id, forkId).run();
    }
    return deleted;
  };

  if (!current || current.status === "deleting" || current.build_job_id !== job.job_id) {
    const cleaned = !current || current.status === "deleting"
      ? await deleteAllSnapshotForks(env, ctx.provider, params.snapshotId, "aborted_deleted", forkId)
      : await cleanupFork("aborted_deleted");
    if (!cleaned) {
      if (elapsedMs > FORK_READY_MAX_MS) {
        return failSnapshotStep(params.snapshotId, "snapshot", "fork_cleanup_failed", "Failed to delete temporary fork for deleted snapshot.");
      }
      return { kind: "wait", delayMs: 15_000 };
    }
    if (!current || current.status === "deleting") {
      await env.DB.prepare("update cloud_repo_snapshots set fork_instance_id = null, updated_at = ? where id = ? and user_id = ? and fork_instance_id = ?")
        .bind(ctx.now, params.snapshotId, job.user_id, forkId).run();
    }
    return { kind: "end", patch: { state: "done", message: "Snapshot was deleted before publish; temporary fork cleaned up." } };
  }

  // Idempotent retry: if a previous attempt already published and saved the new revision before dying,
  // clean up any remaining fork and resume polling without calling snapshotInstance on a deleted fork.
  if (current.revision > params.priorRevision && (current.status === "saving" || current.status === "ready")) {
    await cleanupFork("snapshot_retry_resumed");
    if (current.status === "ready") {
      return { kind: "end", patch: { state: "done", message: "Warm repo snapshot ready." } };
    }
    return {
      kind: "next",
      step: "poll",
      patch: {
        message: "Finalizing warm repo snapshot…",
        facts_json: withFacts(job, { revision: current.revision, snapshotCreatedAt: facts.snapshotCreatedAt ?? ctx.now, publishedNewRevision: true }),
      },
      delayMs: SNAPSHOT_POLL_DELAY_MS,
    };
  }

  const retryBudgetLeft = elapsedMs <= SNAPSHOT_CREATE_RETRY_MAX_MS;
  const failCreate = async (code: string, error: unknown): Promise<StepResult> => {
    await cleanupFork("snapshot_failed");
    const message = typeof error === "string" ? error : error instanceof Error ? error.message.slice(0, 200) : "Snapshot API call failed.";
    reportCloudFailure("cloud.repo_snapshot_create_failed", { snapshotId: params.snapshotId, code, message });
    return { kind: "fail", error: message, code: "snapshot_create_failed", reported: true };
  };
  const retryWait = (error: unknown, phase: "create" | "lookup"): StepResult => {
    logCloud("cloud.repo_snapshot_create_retry", { snapshotId: params.snapshotId, forkId, phase, code: providerErrorCode(error, "unknown"), elapsedMs });
    return { kind: "wait", delayMs: SNAPSHOT_CREATE_RETRY_DELAY_MS };
  };

  // Each run reads the template first: the baseline before the first call, or an earlier
  // errored call's (or a dead isolate's) publish, which is adopted instead of publishing twice.
  let existing: Awaited<ReturnType<CloudProvider["getTemplate"]>>;
  try {
    existing = await ctx.provider.getTemplate(params.snapshotName);
  } catch (error) {
    if (isTransientProviderError(error) && retryBudgetLeft) return retryWait(error, "lookup");
    return await failCreate(providerErrorCode(error, "snapshot_lookup_failed"), error);
  }

  let created: Awaited<ReturnType<CloudProvider["snapshotInstance"]>> | null = null;
  const baseline = facts.snapshotBaseline;
  if (baseline && existing && templateNewerThan(existing, baseline)) {
    if (existing.status === "failed" || existing.status === "error") {
      // As in `stepPoll`: the newer revision is what the name now serves, so undo must not keep rev N `ready`.
      await ctx.save({ facts_json: withFacts(job, { publishedNewRevision: true }) });
      await cleanupFork("snapshot_failed");
      return failSnapshotStep(params.snapshotId, "snapshot", "snapshot_provider_failed", "Agent 37 reported snapshot build failed.");
    }
    logCloud("cloud.repo_snapshot_create_adopted", {
      snapshotId: params.snapshotId,
      forkId,
      revision: existing.revision,
      status: existing.status,
    });
    created = existing;
  } else {
    // About to POST `/snapshot` (first call or a retry): only within the budget, and only while
    // its base is still the channel's image: a release since this build was queued makes it a snapshot
    // no launch uses. Failing before anything is published keeps a refresh's prior ready revision (undo).
    if (!retryBudgetLeft) {
      return await failCreate("snapshot_create_retry_exhausted", "DAEX Cloud stayed busy and could not save the snapshot in time.");
    }
    if (!isSnapshotBaseCurrent(params.baseTemplateVersion, channelTemplate(await readUpdateTargets(env), params.channel))) {
      await cleanupFork("base_outdated");
      return { kind: "fail", error: "A newer DAEX came out while this snapshot was being made.", code: "base_outdated", refused: true };
    }
    if (!baseline) {
      // Saved before the first call (outside any try: a lost lease throws to the runner, never fails the build).
      await ctx.save({
        facts_json: withFacts(job, {
          snapshotBaseline: { existed: existing != null, revision: existing?.revision ?? null, updated: existing?.updated ?? null },
        }),
      });
    }
  }

  if (!created) {
    try {
      created = await ctx.provider.snapshotInstance(forkId, {
        name: params.snapshotName,
        description: `DAEX warm repo snapshot (${params.baseTemplateVersion})`,
      });
    } catch (error) {
      // Keep the scrubbed fork: the next run first checks whether this call published anyway,
      // then retries while the budget lasts.
      if (isTransientProviderError(error)) return retryWait(error, "create");
      return await failCreate(providerErrorCode(error, "snapshot_create_failed"), error);
    }
  }

  const nextRegion = facts.forkRegion || params.region || "";
  const nextDiskGb = facts.forkDiskGb ?? params.diskGb;
  const nextRevision = created.revision ?? Math.max(1, params.priorRevision + 1);
  const nextStatus = created.status === "ready" ? "ready" : "saving";

  // Check ownership in the write itself: deletion can race even a post-publish read.
  const saved = await env.DB.prepare(`
    update cloud_repo_snapshots
    set status = ?,
        revision = ?,
        base_template_version = ?,
        channel = ?,
        snapshot_id = coalesce(?, snapshot_id),
        commit_sha = coalesce(?, commit_sha),
        lockfile_fingerprint = coalesce(?, lockfile_fingerprint),
        disk_gb = ?,
        size_bytes = coalesce(?, size_bytes),
        region = case
          when ? <> '' and region = '' and not exists (
            select 1 from cloud_repo_snapshots o
            where o.user_id = cloud_repo_snapshots.user_id
              and o.repo_key = cloud_repo_snapshots.repo_key
              and o.setup_fingerprint = cloud_repo_snapshots.setup_fingerprint
              and o.instance_type = cloud_repo_snapshots.instance_type
              and o.region = ?
              and o.channel = cloud_repo_snapshots.channel
              and o.id <> cloud_repo_snapshots.id
          ) then ?
          else region
        end,
        build_job_id = case when ? = 'ready' then null else build_job_id end,
        error = null,
        updated_at = ?
    where id = ? and user_id = ? and status <> 'deleting' and build_job_id = ?
  `).bind(
    nextStatus,
    nextRevision,
    params.baseTemplateVersion,
    params.channel,
    created.snapshotId,
    facts.commitSha ?? null,
    facts.lockfileFingerprint ?? null,
    nextDiskGb,
    created.sizeBytes,
    nextRegion,
    nextRegion,
    nextRegion,
    nextStatus,
    ctx.now,
    params.snapshotId,
    job.user_id,
    job.job_id,
  ).run();
  if ((saved.meta?.changes ?? 0) === 0) {
    await ctx.provider.deleteTemplate(params.snapshotName).catch((error) => {
      reportCloudFailure("cloud.repo_snapshot_raced_delete_failed", {
        snapshotId: params.snapshotId,
        code: providerErrorCode(error, "delete_failed"),
        message: error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160),
      });
    });
    await cleanupFork("aborted_deleted_after_publish");
    return { kind: "end", patch: { state: "done", message: "Snapshot was deleted during publish." } };
  }

  // Lab 1 proved deleting the temporary fork 0.3s after snapshot 201 succeeds cleanly.
  const forkDeleted = await cleanupFork("snapshot_created");

  logCloud("cloud.repo_snapshot_created", {
    snapshotId: params.snapshotId,
    status: nextStatus,
    revision: nextRevision,
    forkDeleted,
  });

  if (nextStatus === "ready") {
    return { kind: "end", patch: { state: "done", message: "Warm repo snapshot ready." } };
  }
  return {
    kind: "next",
    step: "poll",
    patch: {
      message: "Finalizing warm repo snapshot…",
      facts_json: withFacts(job, { revision: nextRevision, snapshotCreatedAt: ctx.now, publishedNewRevision: true }),
    },
    delayMs: SNAPSHOT_POLL_DELAY_MS,
  };
}

/** Whether this build's snapshot was deleted, with its account too, or is another build's by now. */
async function isSnapshotTakenAway(env: CloudEnv, job: JobRow, params: SnapshotJobParams): Promise<boolean> {
  const row = await env.DB.prepare("select status, build_job_id from cloud_repo_snapshots where id = ? and user_id = ?")
    .bind(params.snapshotId, job.user_id).first<{ status: string; build_job_id: string | null }>();
  return !row || row.status === "deleting" || row.build_job_id !== job.job_id;
}

async function stepPoll(env: CloudEnv, job: JobRow, ctx: JobContext, params: SnapshotJobParams): Promise<StepResult> {
  const facts = factsOf(job);
  const started = facts.snapshotCreatedAt ?? job.step_started_at ?? job.created_at;
  if (ctx.now - started > SNAPSHOT_SAVING_MAX_MS) {
    return failSnapshotStep(params.snapshotId, "poll", "snapshot_timeout", "Timed out waiting for snapshot template to finish saving.");
  }

  let tpl;
  try {
    tpl = await ctx.provider.getTemplate(params.snapshotName);
  } catch {
    return { kind: "wait", delayMs: SNAPSHOT_POLL_RETRY_MS };
  }
  if (!tpl) {
    // Its template goes with a deleted snapshot or account: no failure.
    if (await isSnapshotTakenAway(env, job, params)) return { kind: "end", patch: { state: "done", message: "Snapshot build superseded or deleted." } };
    return failSnapshotStep(params.snapshotId, "poll", "snapshot_missing", "Snapshot template disappeared while saving.");
  }
  if (tpl.status === "ready") {
    const saved = await env.DB.prepare(`
      update cloud_repo_snapshots
      set status = 'ready',
          revision = coalesce(?, revision),
          snapshot_id = coalesce(?, snapshot_id),
          size_bytes = coalesce(?, size_bytes),
          build_job_id = null,
          error = null,
          updated_at = ?
      where id = ? and user_id = ? and status = 'saving' and build_job_id = ?
    `).bind(tpl.revision, tpl.snapshotId, tpl.sizeBytes, ctx.now, params.snapshotId, job.user_id, job.job_id).run();
    if (!saved.meta.changes) return { kind: "end", patch: { state: "done", message: "Snapshot build superseded or deleted." } };
    logCloud("cloud.repo_snapshot_ready", {
      snapshotId: params.snapshotId,
      revision: tpl.revision,
      sizeBytes: tpl.sizeBytes,
    });
    return { kind: "end", patch: { state: "done", message: "Warm repo snapshot ready." } };
  }
  if (tpl.status === "failed" || tpl.status === "error") {
    return failSnapshotStep(params.snapshotId, "poll", "snapshot_provider_failed", "Agent 37 reported snapshot build failed.");
  }
  return { kind: "wait", delayMs: SNAPSHOT_POLL_DELAY_MS };
}

async function runRepoSnapshotStep(env: CloudEnv, job: JobRow, ctx: JobContext): Promise<StepResult> {
  const params = paramsOf(job);
  if (!params) {
    return failSnapshotStep(job.job_id, job.step, "bad_params", "Snapshot job parameters are unreadable.");
  }
  if (job.step === "wait_fork" || job.step === "scrub") {
    if (await isSnapshotTakenAway(env, job, params)) {
      const forkId = factsOf(job).forkId;
      if (forkId && !await deleteTemporaryFork(ctx.provider, forkId, { snapshotId: params.snapshotId, reason: "aborted_before_scrub" })) {
        if (ctx.now - (job.step_started_at ?? job.created_at) > FORK_READY_MAX_MS) {
          return failSnapshotStep(params.snapshotId, job.step, "fork_cleanup_failed", "Failed to delete temporary fork.");
        }
        return { kind: "wait", delayMs: 15_000 };
      }
      await env.DB.prepare("update cloud_repo_snapshots set fork_instance_id = null where id = ? and user_id = ? and fork_instance_id = ?")
        .bind(params.snapshotId, job.user_id, forkId ?? null).run();
      return { kind: "end", patch: { state: "done", message: "Snapshot build superseded or deleted." } };
    }
  }
  switch (job.step) {
    case "fork": return await stepFork(env, job, ctx, params);
    case "wait_fork": return await stepWaitFork(job, ctx, params);
    case "scrub": return await stepScrub(job, ctx, params);
    case "snapshot": return await stepSnapshot(env, job, ctx, params);
    case "poll": return await stepPoll(env, job, ctx, params);
    default: return failSnapshotStep(params.snapshotId, job.step, "unknown_step", `Unknown snapshot job step "${job.step}".`);
  }
}

async function undoRepoSnapshot(env: CloudEnv, job: JobRow, ctx: JobContext, why: "failed" | "cancelled"): Promise<boolean> {
  const params = paramsOf(job);
  if (!params) return true;
  const facts = factsOf(job);
  const row = await env.DB.prepare("select fork_instance_id, status, build_job_id from cloud_repo_snapshots where id = ? and user_id = ?")
    .bind(params.snapshotId, job.user_id).first<{ fork_instance_id: string | null; status: string; build_job_id: string | null }>();

  const ownsRow = Boolean(row && (!row.build_job_id || row.build_job_id === job.job_id));
  const forkId = facts.forkId ?? (ownsRow ? row?.fork_instance_id : null) ?? null;
  // Only preserve `ready` when the failure happened BEFORE stepSnapshot published a new revision.
  // Once a refresh has overwritten the row with `status = 'saving'` (rev N+1), mark it `failed`
  // immediately (before waiting for fork cleanup retries) so `resolveLaunchSnapshot` cannot hand
  // out an unfinished revision while provider cleanup is still retrying.
  const preservePriorReady = Boolean(ownsRow && row && params.hadPriorReady && !facts.publishedNewRevision && row.status === "ready");
  const errorMessage = (job.error ?? "Snapshot build failed.").slice(0, 240);
  if (ownsRow && row && row.status !== "deleting" && !preservePriorReady && row.status !== "failed") {
    await env.DB.prepare(`
      update cloud_repo_snapshots
      set status = 'failed', error = ?, updated_at = ?
      where id = ? and user_id = ? and status <> 'deleting' and (build_job_id = ? or build_job_id is null)
    `).bind(errorMessage, ctx.now, params.snapshotId, job.user_id, job.job_id).run();
  }

  const allDeleted = await deleteAllSnapshotForks(env, ctx.provider, params.snapshotId, `undo_${why}`, forkId, job.job_id);
  if (!allDeleted) return false;

  if (ownsRow && row && row.status !== "deleting") {
    if (preservePriorReady) {
      await env.DB.prepare(`
        update cloud_repo_snapshots
        set status = 'ready', fork_instance_id = null, build_job_id = null, updated_at = ?
        where id = ? and user_id = ? and status <> 'deleting' and (build_job_id = ? or build_job_id is null)
      `).bind(ctx.now, params.snapshotId, job.user_id, job.job_id).run();
    } else {
      await env.DB.prepare(`
        update cloud_repo_snapshots
        set status = 'failed', fork_instance_id = null, build_job_id = null, error = ?, updated_at = ?
        where id = ? and user_id = ? and status <> 'deleting' and (build_job_id = ? or build_job_id is null)
      `).bind(errorMessage, ctx.now, params.snapshotId, job.user_id, job.job_id).run();
    }
  }
  return true;
}

/**
 * Executes ONLY the `fork` step of a `repo_snapshot` job synchronously under its job lease,
 * advancing it to `wait_fork` / `scrub` before returning. Used by Verify's clean-`main`
 * piggyback path so the CoW disk fork on Agent 37 completes strictly BEFORE untrusted PR code
 * ever touches disk (and survives destroying the disposable Verify box after the run ends).
 */
export async function executeRepoSnapshotForkNow(
  env: CloudEnv,
  jobId: string,
  deps: CloudJobDeps,
): Promise<{ forked: true } | { forked: false; reason: string }> {
  if (!deps.provider) return { forked: false, reason: "no_provider" };
  const clock = deps.clock ?? (() => Date.now());
  const now = clock();
  const leaseId = crypto.randomUUID();
  const claimed = await env.DB.prepare(`
    update cloud_jobs set lease_id = ?, lease_until = ?
    where job_id = ? and kind = ? and step = 'fork' and state = 'running' and (lease_until is null or lease_until <= ?)
  `).bind(leaseId, now + 90_000, jobId, REPO_SNAPSHOT_JOB_KIND, now).run();
  if ((claimed.meta?.changes ?? 0) !== 1) {
    // Another worker may have already claimed `step='fork'` (or moved past it).
    // Check current step so Verify NEVER races an active `forkInstance` into PR checkout!
    const current = await env.DB.prepare("select state, step from cloud_jobs where job_id = ?")
      .bind(jobId).first<{ state: string; step: string }>();
    if (current && current.state === "running" && current.step !== "fork" && current.step !== UNDO_STEP) {
      return { forked: true };
    }
    if (current && current.step === "fork" && current.state === "running") {
      // Request cancel on the other worker's in-flight fork and signal caller to wait before PR checkout.
      await env.DB.prepare("update cloud_jobs set cancel_requested_at = coalesce(cancel_requested_at, ?1), updated_at = ?1 where job_id = ?2 and step = 'fork'")
        .bind(now, jobId).run();
      return { forked: false, reason: "fork_in_flight" };
    }
    return { forked: false, reason: "claim_lost" };
  }

  try {
    const job = await env.DB.prepare("select * from cloud_jobs where job_id = ? and lease_id = ?")
      .bind(jobId, leaseId).first<JobRow>();
    if (!job) return { forked: false, reason: "claim_lost" };
    const params = paramsOf(job);
    if (!params) return { forked: false, reason: "bad_params" };
    const ctx: JobContext = {
      provider: deps.provider,
      deps,
      now: clock(),
      save: async (patch) => {
        const sets: string[] = [];
        const binds: Array<string | number | null> = [];
        for (const [k, v] of Object.entries(patch)) {
          if (k === "facts_json" || k === "message" || k === "state" || k === "error") {
            sets.push(`${k} = ?`);
            binds.push((v as string | number | null | undefined) ?? null);
          }
        }
        if (!sets.length) return;
        sets.push("updated_at = ?");
        binds.push(clock());
        await env.DB.prepare(`update cloud_jobs set ${sets.join(", ")} where job_id = ? and lease_id = ?`)
          .bind(...binds, jobId, leaseId).run();
      },
    };
    const result = await stepFork(env, job, ctx, params);
    const after = clock();
    if (result.kind === "next") {
      await env.DB.prepare(`
        update cloud_jobs
        set step = ?, message = coalesce(?, message), facts_json = coalesce(?, facts_json),
            step_started_at = ?, next_at = ?, attempts = 0, lease_id = null, lease_until = null, updated_at = ?
        where job_id = ? and lease_id = ?
      `).bind(result.step, result.patch?.message ?? null, result.patch?.facts_json ?? null, after, after + (result.delayMs ?? 0), after, jobId, leaseId).run();
      return { forked: true };
    }
    if (result.kind === "wait") {
      // NEVER leave an eager-fork job sitting at `step = 'fork'` for later cron retries:
      // the Verify caller moves on to untrusted PR checkout, so a delayed fork would risk
      // forking a dirty sandbox. Cancel immediately into `undo` cleanup.
      await env.DB.prepare(`
        update cloud_jobs set state = 'cancelled', step = ?, error = 'Eager snapshot fork busy; skipped before untrusted PR checkout.', next_at = ?, attempts = 0, lease_id = null, lease_until = null, updated_at = ?
        where job_id = ? and lease_id = ?
      `).bind(UNDO_STEP, after, after, jobId, leaseId).run();
      return { forked: false, reason: "fork_busy" };
    }
    if (result.kind === "end") {
      await env.DB.prepare(`
        update cloud_jobs set state = 'done', step = ?, message = coalesce(?, message), lease_id = null, lease_until = null, updated_at = ?
        where job_id = ? and lease_id = ?
      `).bind(END_STEP, result.patch?.message ?? null, after, jobId, leaseId).run();
      return { forked: false, reason: "superseded" };
    }
    await env.DB.prepare(`
      update cloud_jobs set state = 'failed', step = ?, error = ?, message = ?, next_at = ?, attempts = 0, lease_id = null, lease_until = null, updated_at = ?
      where job_id = ? and lease_id = ?
    `).bind(UNDO_STEP, result.error, result.error, after, after, jobId, leaseId).run();
    return { forked: false, reason: result.code ?? "fork_failed" };
  } catch (error) {
    const msg = error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160);
    await env.DB.prepare(`
      update cloud_jobs set state = 'cancelled', step = ?, error = ?, next_at = ?, attempts = 0, lease_id = null, lease_until = null, updated_at = ?
      where job_id = ? and lease_id = ?
    `).bind(UNDO_STEP, `Eager snapshot fork threw: ${msg}`, clock(), clock(), jobId, leaseId).run().catch((cleanupError: unknown) => {
      reportCloudFailure("cloud.repo_snapshot_eager_fork_cancel_failed", {
        jobId,
        message: cleanupError instanceof Error ? cleanupError.message.slice(0, 160) : "unknown",
      });
    });
    reportCloudFailure("cloud.repo_snapshot_eager_fork_threw", { jobId, message: msg });
    return { forked: false, reason: "fork_exception" };
  }
}

registerJobKind(REPO_SNAPSHOT_JOB_KIND, {
  run: runRepoSnapshotStep,
  failed: (_job, error) => ({ state: "failed", message: error, error }),
  undo: undoRepoSnapshot,
  cancellable: (step) => step !== "poll",
  cancelled: () => ({ state: "cancelled", message: "Snapshot build cancelled." }),
});
