import { GIT_ORIGIN } from "../artifacts/contract";
import { hostedRepoGuard } from "./repositoryAddresses";
import { sha256Hex } from "../../../worker-common/src/crypto";
import type { CloudWaitUntil } from "./analytics";
import {
  CLOUD_PATHS,
  CLOUD_SNAPSHOT_DEPS_FEATURE,
  SNAPSHOT_REFRESH_COMMIT_DRIFT,
  type CloudRepoSnapshot,
  type CloudRepoSnapshotDeleteResult,
  type CloudRepoSnapshotList,
  type CloudRepoSnapshotRefreshResult,
  type CloudRepoSnapshotStatus,
  type CloudUpdateChannel,
} from "./contract";
import { launchOriginOf, badRequest, fail, json, readJson, shortString, UNREADABLE_REQUEST_MESSAGE } from "./http";
import {
  JOB_RECORD_TTL_MS,
  requestJobCancel,
  runJob,
  type CloudJobDeps,
} from "./jobs";
import { isMacRow } from "./macProvider";
import { CloudProviderError, type CloudProvider } from "./provider";
import {
  REPO_SNAPSHOT_JOB_KIND,
  SNAPSHOT_SAVING_MAX_MS,
  deleteTemporaryFork,
  executeRepoSnapshotForkNow,
  type SnapshotJobParams,
} from "./repoSnapshotJob";
import {
  CLOUD_ENV_METADATA,
  REPO_SNAPSHOTS_SETTING_KEY,
  cloudEnvironmentOf,
  isRepoSnapshotsEnvEnabled,
  isRepoSnapshotsSettingEnabled,
  logCloud,
  namesFeature,
  ownedComputer,
  readForTick,
  readSetting,
  reportCloudFailure,
  takeRequest,
  type CloudEnv,
} from "./store";
import { channelTemplate, isSnapshotBaseCurrent, parseAdeTemplateBuild, readUpdateTargets } from "./updates";
import { verifyMayRefreshSnapshot } from "../../../desktop/src/shared/verify/verifyPolicy";
import type { VerifySnapshotPiggyback, VerifySnapshotRefreshPolicy } from "../../../desktop/src/shared/verify/verifyTypes";

export { REPO_SNAPSHOT_JOB_KIND } from "./repoSnapshotJob";

/** Minimum interval between client-forced refreshes (`lockfileChanged` / `commitsBehind`) on an already-ready snapshot. */
const SNAPSHOT_FORCE_REFRESH_MIN_INTERVAL_MS = 10 * 60_000;

/**
 * Per-repo warm snapshots on Agent 37, strictly scoped to each DAEX account.
 *
 * Security & correctness invariants:
 * - Agent 37 uses one shared workspace across all DAEX accounts. Clients NEVER
 *   supply a snapshot or template name on create/launch.
 * - `resolveLaunchSnapshot` ALWAYS scopes by authenticated `user_id` AND
 *   `(repo_key, setup_fingerprint, instance_type[, region])` and verifies
 *   `disk_gb <= maxDiskGb`.
 * - A snapshot is used only while it holds the channel's current DAEX
 *   (`isSnapshotBaseCurrent`). Otherwise the launch starts cold on the current
 *   image, and the snapshot is remade from that computer once it is set up.
 * - Snapshot names (`ade-rs-<hex>`) are opaque server-generated IDs that are
 *   never returned to clients.
 * - Delete paths (`DELETE /cloud/snapshots/:id`, `deleteAccountRepoSnapshots`)
 *   cancel active builds and only delete D1 rows after both temporary fork and
 *   Agent 37 template deletions succeed.
 */

/** Maximum active snapshots retained per account; oldest unused are evicted LRU. */
export const SNAPSHOT_MAX_PER_ACCOUNT = 10;
/** Maximum concurrent in-flight snapshot builds per account (protects workspace fork budget). */
export const SNAPSHOT_MAX_CONCURRENT_BUILDS = 2;
/** Unused snapshots older than this are deleted automatically by the cleanup sweep. */
export const SNAPSHOT_STALE_DAYS = 14;
export const SNAPSHOT_STALE_MS = SNAPSHOT_STALE_DAYS * 24 * 60 * 60_000;
/** Minimum interval between background refreshes of the same ready snapshot. */
export const SNAPSHOT_REFRESH_MIN_INTERVAL_MS = 60 * 60_000;

const ORPHAN_FORK_MAX_AGE_MS = 15 * 60_000;
const STUCK_BUILDING_MAX_AGE_MS = 20 * 60_000;
const SWEEP_BATCH_LIMIT = 20;
const ORPHAN_SCAN_FAILED = "cloud.repo_snapshot_provider_orphan_scan_failed";
const SNAPSHOT_ID_PATTERN = /^[a-f0-9-]{8,64}$/i;

export type RepoSnapshotRow = {
  id: string;
  user_id: string;
  repo_key: string;
  setup_fingerprint: string;
  instance_type: string;
  region: string;
  channel: string;
  snapshot_name: string;
  revision: number;
  base_template_version: string;
  snapshot_id: string | null;
  commit_sha: string | null;
  lockfile_fingerprint: string | null;
  disk_gb: number;
  size_bytes: number | null;
  status: CloudRepoSnapshotStatus;
  fork_instance_id: string | null;
  build_job_id: string | null;
  error: string | null;
  last_used_at: number;
  created_at: number;
  updated_at: number;
};

export type ResolvedLaunchSnapshot = {
  id: string;
  snapshotName: string;
  baseTemplateVersion: string;
  commitSha: string | null;
  lockfileFingerprint: string | null;
  diskGb: number;
  sizeBytes: number | null;
  region: string;
  revision: number;
};

/**
 * Whether per-repo snapshots are enabled in this Worker's config/settings.
 * Fails closed on D1 setting read error so an operator's `off` switch is respected.
 */
export async function repoSnapshotsEnabled(env: CloudEnv): Promise<boolean> {
  if (!isRepoSnapshotsEnvEnabled(env)) return false;
  try {
    const setting = await readSetting(env, REPO_SNAPSHOTS_SETTING_KEY);
    return isRepoSnapshotsSettingEnabled(setting);
  } catch (error) {
    logCloud("cloud.repo_snapshots_setting_read_failed", {
      error: error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160),
    });
    return false;
  }
}

/**
 * Generates an opaque, valid Agent 37 workspace template name (`ade-rs-<24 hex>`).
 * Strictly server-generated; never contains user IDs or repository names.
 */
export async function generateOpaqueSnapshotName(
  env: Pick<CloudEnv, "CLOUD_ENVIRONMENT">,
  userId: string,
  repoKey: string,
  setupFingerprint: string,
  instanceType: "default" | "vm",
  region: string,
  channel: CloudUpdateChannel = "stable",
): Promise<string> {
  const nonce = crypto.randomUUID();
  const digest = await sha256Hex(`ade-repo-snap:v1:${cloudEnvironmentOf(env)}:${userId}:${repoKey}:${setupFingerprint}:${instanceType}:${region}:${channel}:${nonce}`);
  return `ade-rs-${digest.slice(0, 24)}`;
}

/** Public account-scoped view of a snapshot row (never exposes `snapshot_name`). */
export function snapshotSummaryOf(row: RepoSnapshotRow): CloudRepoSnapshot {
  return {
    id: row.id,
    repoOrigin: row.repo_key,
    setupKey: row.setup_fingerprint,
    instanceType: row.instance_type === "vm" ? "vm" : "default",
    region: row.region,
    revision: row.revision,
    baseTemplateVersion: row.base_template_version,
    channel: row.channel === "beta" ? "beta" : "stable",
    commitSha: row.commit_sha,
    diskGb: row.disk_gb,
    sizeBytes: row.size_bytes,
    status: row.status,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Server-side snapshot resolution for `POST /cloud/launches`.
 * Strictly scoped to authenticated `userId` — Account B can NEVER resolve
 * Account A's snapshot, and no client input can ever select a template name.
 */
export async function resolveLaunchSnapshot(
  env: CloudEnv,
  args: {
    userId: string;
    repoOrigin: string;
    setupKey: string;
    instanceType: "default" | "vm";
    channel: CloudUpdateChannel;
    activeTemplateVersion: string | null;
    maxDiskGb: number;
    region?: string | null;
    enabled?: boolean;
  },
): Promise<ResolvedLaunchSnapshot | null> {
  if (!args.activeTemplateVersion) return null;
  if (!(args.enabled ?? await repoSnapshotsEnabled(env))) return null;
  const repoKey = launchOriginOf(args.repoOrigin);
  if (!repoKey) return null;
  const guard = hostedRepoGuard(env, args.userId, repoKey);
  const setupFingerprint = args.setupKey.trim().slice(0, 120);
  const regionFilter = args.region?.trim() || null;

  const rows = (await env.DB.prepare(`
    select * from cloud_repo_snapshots
    where user_id = ? and repo_key = ? and setup_fingerprint = ? and instance_type = ?
      and (? is null or region = ?)
      and status in ('ready', 'saving') and ${guard.sql}
    order by case when status = 'ready' then 0 else 1 end, last_used_at desc
    limit 5
  `).bind(args.userId, repoKey, setupFingerprint, args.instanceType, regionFilter, regionFilter, ...guard.binds).all<RepoSnapshotRow>()).results ?? [];

  for (const row of rows) {
    if (row.channel !== args.channel) continue;
    if (row.disk_gb > args.maxDiskGb) continue;
    if (!isSnapshotBaseCurrent(row.base_template_version, args.activeTemplateVersion)) continue;
    return {
      id: row.id,
      snapshotName: row.snapshot_name,
      baseTemplateVersion: row.base_template_version,
      commitSha: row.commit_sha,
      lockfileFingerprint: row.lockfile_fingerprint,
      diskGb: row.disk_gb,
      sizeBytes: row.size_bytes,
      region: row.region,
      revision: row.revision,
    };
  }
  return null;
}

/** Marks a snapshot missing on provider fallback (e.g. deleted externally) so next cold launch rebuilds it. */
export async function markSnapshotMissing(env: CloudEnv, userId: string, snapshotId: string, now: number): Promise<void> {
  await env.DB.prepare(`
    update cloud_repo_snapshots set status = 'failed', error = 'Snapshot template missing on provider.', updated_at = ?
    where id = ? and user_id = ? and status in ('ready', 'saving')
  `).bind(now, snapshotId, userId).run();
}

/**
 * Safely deletes a snapshot's active job (if any), temporary fork (if any),
 * Agent 37 template, and D1 row. The D1 row is ONLY deleted once both fork
 * and template are confirmed gone on Agent 37 — otherwise it remains marked
 * `deleting` so `sweepRepoSnapshots` or account-deletion retry finishes it.
 */
async function deleteSnapshotTemplateAndRow(
  env: Pick<CloudEnv, "DB">,
  provider: Pick<CloudProvider, "deleteInstance" | "deleteTemplate"> | null,
  row: Pick<RepoSnapshotRow, "id" | "user_id" | "snapshot_name" | "fork_instance_id" | "build_job_id">,
  now: number,
  logEvent: string,
): Promise<{ deleted: boolean; error?: unknown }> {
  await env.DB.prepare("update cloud_repo_snapshots set status = 'deleting', updated_at = ? where id = ? and user_id = ?")
    .bind(now, row.id, row.user_id).run();
  if (row.build_job_id) {
    await requestJobCancel(env as CloudEnv, row.build_job_id, now).catch((error) => {
      logCloud("cloud.repo_snapshot_job_cancel_failed", {
        snapshotId: row.id,
        jobId: row.build_job_id,
        error: error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160),
      });
    });
    // If a worker currently holds an active lease on this job, keep the `deleting` row until the
    // lease finishes so an in-flight `snapshotInstance` cannot publish after row removal and orphan
    // a template on Agent 37 (stepSnapshot's post-publish check + sweepRepoSnapshots finish cleanup).
    const activeJob = await env.DB.prepare(
      "select state, step from cloud_jobs where job_id = ? and state not in ('done', 'failed', 'cancelled') and lease_until is not null and lease_until > ?",
    ).bind(row.build_job_id, now).first<{ state: string; step: string }>();
    if (activeJob) {
      return { deleted: false, error: new Error(`build_in_progress:${activeJob.step}`) };
    }
  }
  if (!provider) return { deleted: false, error: new Error("no_provider_key") };

  if (row.fork_instance_id) {
    const forkDeleted = await deleteTemporaryFork(provider, row.fork_instance_id, { snapshotId: row.id, reason: logEvent });
    if (!forkDeleted) {
      return { deleted: false, error: new Error(`fork_delete_failed:${row.fork_instance_id}`) };
    }
    await env.DB.prepare("update cloud_repo_snapshots set fork_instance_id = null, updated_at = ? where id = ? and user_id = ?")
      .bind(now, row.id, row.user_id).run();
  }

  try {
    await provider.deleteTemplate(row.snapshot_name);
    await env.DB.prepare("delete from cloud_repo_snapshots where id = ? and user_id = ? and status = 'deleting'")
      .bind(row.id, row.user_id).run();
    return { deleted: true };
  } catch (error) {
    logCloud(logEvent, {
      snapshotId: row.id,
      userId: row.user_id,
      error: error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160),
    });
    return { deleted: false, error };
  }
}

/**
 * Enforces the per-account snapshot cap (`SNAPSHOT_MAX_PER_ACCOUNT`) by evicting
 * the oldest unused snapshot(s) LRU.
 */
async function evictExcessAccountSnapshots(
  env: CloudEnv,
  provider: Pick<CloudProvider, "deleteInstance" | "deleteTemplate"> | null,
  userId: string,
  keepId: string,
  now: number,
): Promise<void> {
  const rows = (await env.DB.prepare(`
    select id, user_id, snapshot_name, fork_instance_id, build_job_id from cloud_repo_snapshots
    where user_id = ? and id <> ? and status <> 'deleting'
    order by last_used_at asc, created_at asc
  `).bind(userId, keepId).all<Pick<RepoSnapshotRow, "id" | "user_id" | "snapshot_name" | "fork_instance_id" | "build_job_id">>()).results ?? [];
  const excess = rows.length + 1 - SNAPSHOT_MAX_PER_ACCOUNT;
  if (excess <= 0) return;
  for (const row of rows.slice(0, excess)) {
    await deleteSnapshotTemplateAndRow(env, provider, row, now, "cloud.repo_snapshot_evict_delete_failed");
  }
}

export type EnqueueSnapshotDeps = {
  provider?: Pick<CloudProvider, "deleteInstance" | "deleteTemplate"> | null;
  jobDeps?: CloudJobDeps;
  waitUntil?: CloudWaitUntil;
  /**
   * When true (Verify clean-`main` piggyback), runs the `fork` step synchronously BEFORE
   * returning so the CoW disk fork completes strictly before untrusted PR code touches disk.
   */
  eagerFork?: boolean;
};

/**
 * Enqueues a background `repo_snapshot` job in `cloud_jobs` to fork the user's
 * live computer, scrub it under `brain.snapshot-hold`, verify the 12 s clean-room
 * gate, save the Agent 37 snapshot, and delete the temporary fork.
 *
 * Idempotent: returns `{ queued: false }` if a build is already in flight, the
 * account hit its concurrent build cap, snapshots are disabled, or a recent ready
 * snapshot on the same image exists without `forceRefresh`.
 */
export async function enqueueRepoSnapshotBuild(
  env: CloudEnv,
  args: {
    userId: string;
    sourceInstanceId: string;
    repoOrigin: string;
    setupKey?: string;
    instanceType: "default" | "vm";
    region?: string | null;
    channel: CloudUpdateChannel;
    baseTemplateVersion: string;
    diskGb: number;
    now: number;
    forceRefresh?: boolean;
    /** Optional floor between ready refreshes even when `forceRefresh` is set (used by the client HTTP route). */
    forceRefreshMinIntervalMs?: number;
    /** True when the source computer advertises `snapshot_deps` and can read verified `.git/daex-snapshot-deps` inventories. */
    verifiedDeps?: boolean;
  },
  deps?: EnqueueSnapshotDeps,
): Promise<CloudRepoSnapshotRefreshResult> {
  if (!await repoSnapshotsEnabled(env)) return { queued: false, reason: "disabled" };
  const repoKey = launchOriginOf(args.repoOrigin);
  if (!repoKey) return { queued: false, reason: "invalid_repo" };
  if (!parseAdeTemplateBuild(args.baseTemplateVersion)) return { queued: false, reason: "unsupported_base_template" };

  const setupFingerprint = (args.setupKey ?? "").trim().slice(0, 120);
  const requestedRegion = (args.region ?? "").trim();
  const { userId, sourceInstanceId, instanceType, channel, baseTemplateVersion, now } = args;
  const diskGb = Math.max(4, Math.round(args.diskGb));

  // Enforce per-account concurrent in-flight build cap so refreshes cannot spawn unbounded forks.
  const activeCountRow = await env.DB.prepare(`
    select count(*) as cnt from cloud_repo_snapshots
    where user_id = ? and (build_job_id is not null or status in ('building', 'saving'))
  `).bind(userId).first<{ cnt: number }>();
  if ((activeCountRow?.cnt ?? 0) >= SNAPSHOT_MAX_CONCURRENT_BUILDS) {
    return { queued: false, reason: "too_many_in_flight" };
  }

  // When region isn't known up front (e.g. launch completion / brain refresh), match any existing row
  // for this (user, repo, setup, instance_type, channel) so we refresh rev N -> rev N+1 without
  // overwriting another channel's warm snapshot.
  const existing = requestedRegion
    ? await env.DB.prepare(`
        select * from cloud_repo_snapshots
        where user_id = ? and repo_key = ? and setup_fingerprint = ? and instance_type = ? and region = ? and channel = ?
          and status <> 'deleting'
        limit 1
      `).bind(userId, repoKey, setupFingerprint, instanceType, requestedRegion, channel).first<RepoSnapshotRow>()
    : await env.DB.prepare(`
        select * from cloud_repo_snapshots
        where user_id = ? and repo_key = ? and setup_fingerprint = ? and instance_type = ? and channel = ?
          and status <> 'deleting'
        order by case when status = 'ready' then 0 else 1 end, last_used_at desc
        limit 1
      `).bind(userId, repoKey, setupFingerprint, instanceType, channel).first<RepoSnapshotRow>();

  if (existing) {
    if (existing.build_job_id || existing.status === "building" || existing.status === "saving") {
      return { queued: false, snapshotId: existing.id, reason: "already_in_flight" };
    }
    const minIntervalMs = args.forceRefresh ? (args.forceRefreshMinIntervalMs ?? 0) : SNAPSHOT_REFRESH_MIN_INTERVAL_MS;
    if (
      existing.status === "ready"
      && minIntervalMs > 0
      && existing.base_template_version === baseTemplateVersion
      && now - existing.updated_at < minIntervalMs
    ) {
      return { queued: false, snapshotId: existing.id, reason: "recently_built" };
    }
  }

  const effectiveRegion = existing?.region || requestedRegion;
  const jobId = crypto.randomUUID();
  let snapshotId: string;
  let snapshotName: string;
  const hadPriorReady = existing?.status === "ready";
  const guard = hostedRepoGuard(env, userId, repoKey);

  if (existing) {
    snapshotId = existing.id;
    snapshotName = existing.snapshot_name;
    // A refresh preserves the last ready revision. A concurrent publish or eviction wins the claim,
    // and the concurrent-build cap is enforced atomically inside the same statement.
    const claim = await env.DB.prepare(`
      update cloud_repo_snapshots
      set build_job_id = ?, error = null, last_used_at = ?, updated_at = ?
          ${hadPriorReady ? "" : ", status = 'building', base_template_version = ?, channel = ?, disk_gb = ?"}
      where id = ? and user_id = ? and status = ? and build_job_id is null
        and (select count(*) from cloud_repo_snapshots where user_id = ? and (build_job_id is not null or status in ('building', 'saving'))) < ?
        and ${guard.sql}
    `).bind(jobId, now, now, ...(hadPriorReady ? [] : [baseTemplateVersion, channel, diskGb]),
      snapshotId, userId, existing.status, userId, SNAPSHOT_MAX_CONCURRENT_BUILDS, ...guard.binds).run();
    if (!claim.meta.changes) return { queued: false, reason: "claim_lost" };
  } else {
    snapshotId = crypto.randomUUID();
    snapshotName = await generateOpaqueSnapshotName(env, userId, repoKey, setupFingerprint, instanceType, effectiveRegion, channel);
    try {
      const inserted = await env.DB.prepare(`
        insert into cloud_repo_snapshots (
          id, user_id, repo_key, setup_fingerprint, instance_type, region, channel,
          snapshot_name, revision, base_template_version, disk_gb, status, build_job_id,
          last_used_at, created_at, updated_at
        ) select ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'building', ?, ?, ?, ?
          where (select count(*) from cloud_repo_snapshots where user_id = ? and (build_job_id is not null or status in ('building', 'saving'))) < ?
            and ${guard.sql}
      `).bind(
        snapshotId,
        userId,
        repoKey,
        setupFingerprint,
        instanceType,
        effectiveRegion,
        channel,
        snapshotName,
        baseTemplateVersion,
        diskGb,
        jobId,
        now,
        now,
        now,
        userId,
        SNAPSHOT_MAX_CONCURRENT_BUILDS,
        ...guard.binds,
      ).run();
      if (!inserted.meta.changes) {
        const activeNow = await env.DB.prepare(
          "select count(*) as n from cloud_repo_snapshots where user_id = ? and (build_job_id is not null or status in ('building', 'saving'))",
        ).bind(userId).first<{ n: number }>();
        return { queued: false, reason: (activeNow?.n ?? 0) >= SNAPSHOT_MAX_CONCURRENT_BUILDS ? "too_many_in_flight" : "invalid_repo" };
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!/unique|constraint/i.test(msg)) {
        reportCloudFailure("cloud.repo_snapshot_insert_failed", {
          userId,
          repoKey,
          code: "insert_failed",
          message: msg.slice(0, 160),
        });
      }
      return { queued: false, reason: "concurrent_insert" };
    }
    await evictExcessAccountSnapshots(env, deps?.provider ?? null, userId, snapshotId, now);
  }

  const params: SnapshotJobParams = {
    snapshotId,
    snapshotName,
    sourceInstanceId,
    repoKey,
    setupFingerprint,
    instanceType,
    region: effectiveRegion,
    channel,
    baseTemplateVersion,
    diskGb,
    hadPriorReady,
    priorRevision: existing?.revision ?? 0,
    verifiedDeps: args.verifiedDeps === true,
  };

  await env.DB.prepare(`
    insert into cloud_jobs (
      job_id, kind, user_id, source_instance_id, source_name, params_json,
      state, step, message, next_at, step_started_at, created_at, updated_at, expires_at
    ) values (?, ?, ?, null, ?, ?, 'running', 'fork', ?, ?, ?, ?, ?, ?)
  `).bind(
    jobId,
    REPO_SNAPSHOT_JOB_KIND,
    userId,
    repoKey,
    JSON.stringify(params),
    `Saving warm snapshot for ${repoKey.replace(/^github\.com\//, "")}…`,
    now,
    now,
    now,
    now,
    now + JOB_RECORD_TTL_MS,
  ).run();

  logCloud("cloud.repo_snapshot_queued", { userId, snapshotId, jobId, sourceInstanceId, instanceType, hadPriorReady });
  if (deps?.eagerFork && deps.jobDeps?.provider) {
    const forkOutcome = await executeRepoSnapshotForkNow(env, jobId, deps.jobDeps);
    if (!forkOutcome.forked) {
      // Schedule undo/cleanup in background if the eager fork failed or became busy.
      if (deps.waitUntil) {
        deps.waitUntil(runJob(env, jobId, deps.jobDeps, { fromRequest: true }).catch((error: unknown) => {
          reportCloudFailure("cloud.repo_snapshot_eager_undo_nudge_failed", {
            snapshotId,
            jobId,
            message: error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160),
          });
        }));
      }
      return { queued: false, snapshotId, reason: forkOutcome.reason };
    }
  }
  if (deps?.jobDeps?.provider && deps.waitUntil) {
    deps.waitUntil(runJob(env, jobId, deps.jobDeps, { fromRequest: true }).catch((error) => {
      logCloud("cloud.repo_snapshot_nudge_failed", {
        snapshotId,
        jobId,
        error: error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160),
      });
    }));
  }
  return { queued: true, snapshotId, jobId };
}

/**
 * Shared helper for triggering a snapshot build/refresh from an owned Linux cloud
 * computer (used by both launch completion in `routes.ts` and `POST /cloud/snapshots/refresh`).
 */
export async function enqueueRepoSnapshotForComputer(
  env: CloudEnv,
  args: {
    userId: string;
    instanceId: string;
    repoOrigin: string;
    setupKey?: string;
    now: number;
    forceRefresh?: boolean;
    forceRefreshMinIntervalMs?: number;
  },
  deps?: EnqueueSnapshotDeps,
): Promise<CloudRepoSnapshotRefreshResult> {
  const computer = await ownedComputer(env, args.userId, args.instanceId);
  if (!computer) return { queued: false, reason: "computer_not_found" };
  if (isMacRow(computer)) return { queued: false, reason: "mac_unsupported" };
  // Never allow a computer that has run a Verify review (or a Verify runner instance) to populate the shared snapshot via the generic refresh route.
  if (computer.machine_key) {
    const reviewed = await env.DB.prepare(
      "select 1 as found from cloud_verify_runs where user_id = ? and lower(machine_key) = lower(?) limit 1",
    ).bind(args.userId, computer.machine_key).first<{ found: number }>();
    if (reviewed) return { queued: false, reason: "verify_untrusted_code_seen" };
  }
  const verifyRunner = await env.DB.prepare(
    "select untrusted_code_seen from cloud_verify_runners where instance_id = ? limit 1",
  ).bind(args.instanceId).first<{ untrusted_code_seen: number }>();
  if (verifyRunner) return { queued: false, reason: "verify_runner_must_use_verify_path" };
  // A pre-publish checkout cannot populate a warm image for the new remote (or vice versa).
  const source = launchOriginOf(computer.lane_project_origin);
  const target = launchOriginOf(args.repoOrigin);
  if (source !== target && (GIT_ORIGIN.test(source ?? "") || GIT_ORIGIN.test(target ?? ""))) {
    return { queued: false, reason: "invalid_repo" };
  }
  const targets = await readUpdateTargets(env);
  const channel: CloudUpdateChannel = computer.channel === "beta" ? "beta" : "stable";
  const baseTemplateVersion = computer.template_version;
  if (!baseTemplateVersion) return { queued: false, reason: "no_template_version" };
  // Its row already names the image it is moving to, so a copy taken now could hold the old DAEX under the new name.
  if (computer.update_state === "updating") return { queued: false, reason: "computer_updating" };
  // A computer behind its channel would publish a snapshot no launch uses (and replace a good one).
  if (!isSnapshotBaseCurrent(baseTemplateVersion, channelTemplate(targets, channel))) {
    return { queued: false, reason: "outdated_base_template" };
  }
  return await enqueueRepoSnapshotBuild(
    env,
    {
      userId: args.userId,
      sourceInstanceId: computer.instance_id,
      repoOrigin: args.repoOrigin,
      setupKey: args.setupKey,
      instanceType: computer.type === "vm" ? "vm" : "default",
      channel,
      baseTemplateVersion,
      diskGb: computer.disk_gb,
      now: args.now,
      forceRefresh: args.forceRefresh,
      forceRefreshMinIntervalMs: args.forceRefreshMinIntervalMs,
      verifiedDeps: namesFeature(computer.ade_features, CLOUD_SNAPSHOT_DEPS_FEATURE),
    },
    deps,
  );
}

/**
 * DAEX Verify's way to refresh the shared snapshot: it starts computers of the repository anyway, so
 * the one that finds clean main changed pays for the next ones. Every later computer of the account
 * starts from that disk, so a pull request's code must never be on it (`verifyMayRefreshSnapshot`).
 * A computer that took a review — or a disposable Verify runner whose `untrusted_code_seen` latch
 * has flipped to 1 — is refused by the server's own record, whatever it says about itself.
 */
export async function refreshSnapshotFromVerify(
  env: CloudEnv,
  { userId, repo, at, policy, lastRefreshAt, now }: { userId: string; repo: string; at: VerifySnapshotPiggyback; policy: VerifySnapshotRefreshPolicy; lastRefreshAt: number | null; now: number },
  deps?: EnqueueSnapshotDeps,
): Promise<CloudRepoSnapshotRefreshResult> {
  // Path 1: Disposable zero-token Cloud Verify runner (`cloud_verify_runners`).
  const runner = await env.DB.prepare(`
    select vr.instance_id, vr.user_id, vr.repo_key, vr.instance_type, vr.base_template_version,
           vr.channel, vr.disk_gb, vr.state, vr.untrusted_code_seen, vr.destroyed_at,
           r.base_ref as run_base_ref,
           r.is_fork as run_is_fork,
           rp.default_branch as repo_default_branch
    from cloud_verify_runners vr
    left join cloud_verify_runs r on r.run_id = vr.run_id
    left join cloud_verify_repos rp on rp.user_id = vr.user_id and rp.repo_key = vr.repo_key
    where vr.instance_id = ? and vr.user_id = ?
    limit 1
  `).bind(at.instanceId, userId).first<{
    instance_id: string;
    user_id: string;
    repo_key: string;
    instance_type: string;
    base_template_version: string | null;
    channel: string;
    disk_gb: number;
    state: string;
    untrusted_code_seen: number;
    destroyed_at: number | null;
    run_base_ref: string | null;
    run_is_fork: number | null;
    repo_default_branch: string | null;
  }>();
  if (runner) {
    if (runner.repo_key !== repo.toLowerCase()) return { queued: false, reason: "invalid_repo" };
    if (runner.instance_type === "mac") return { queued: false, reason: "mac_unsupported" };
    if (runner.destroyed_at != null || runner.state === "destroyed" || runner.state === "destroying") {
      return { queued: false, reason: "computer_not_found" };
    }
    if (runner.run_is_fork !== 0) {
      return { queued: false, reason: "fork_not_eligible" };
    }
    const authoritativeDefault = runner.repo_default_branch?.trim() || null;
    if (!authoritativeDefault || runner.run_base_ref !== authoritativeDefault || at.branch !== authoritativeDefault) {
      return { queued: false, reason: "not_default_branch" };
    }
    const decision = verifyMayRefreshSnapshot(
      policy,
      {
        ...at,
        branch: runner.run_base_ref,
        defaultBranch: authoritativeDefault,
        untrustedCodeSeen: at.untrustedCodeSeen || runner.untrusted_code_seen === 1,
      },
      { commitDrift: SNAPSHOT_REFRESH_COMMIT_DRIFT, lastRefreshAt, now },
    );
    if (!decision.run) return { queued: false, reason: decision.reason };
    const targets = await readUpdateTargets(env);
    const channel: CloudUpdateChannel = runner.channel === "beta" ? "beta" : "stable";
    if (!runner.base_template_version) return { queued: false, reason: "no_template_version" };
    if (!isSnapshotBaseCurrent(runner.base_template_version, channelTemplate(targets, channel))) {
      return { queued: false, reason: "outdated_base_template" };
    }
    if (!await takeRequest(env, userId, "repo_snapshot_refresh", now)) return { queued: false, reason: "rate_limited" };
    return await enqueueRepoSnapshotBuild(
      env,
      {
        userId,
        sourceInstanceId: runner.instance_id,
        repoOrigin: `github.com/${repo.toLowerCase()}`,
        setupKey: at.setupKey ?? "",
        instanceType: runner.instance_type === "vm" ? "vm" : "default",
        channel,
        baseTemplateVersion: runner.base_template_version,
        diskGb: runner.disk_gb,
        now,
        forceRefresh: true,
        forceRefreshMinIntervalMs: SNAPSHOT_FORCE_REFRESH_MIN_INTERVAL_MS,
        // Use root lockfile hash (matching Verify's clean-main lockfile fingerprint check) so
        // fresh snapshots never falsely report drift on the next PR.
        verifiedDeps: false,
      },
      deps,
    );
  }

  // Path 2: Legacy owned computer check (preserved for non-runner compatibility).
  const computer = await ownedComputer(env, userId, at.instanceId);
  if (!computer) return { queued: false, reason: "computer_not_found" };
  const reviewed = computer.machine_key && await env.DB.prepare("select 1 as found from cloud_verify_runs where user_id = ? and lower(machine_key) = lower(?) limit 1").bind(userId, computer.machine_key).first<{ found: number }>();
  const decision = verifyMayRefreshSnapshot(policy, { ...at, untrustedCodeSeen: at.untrustedCodeSeen || Boolean(reviewed) }, { commitDrift: SNAPSHOT_REFRESH_COMMIT_DRIFT, lastRefreshAt, now });
  if (!decision.run) return { queued: false, reason: decision.reason };
  if (!await takeRequest(env, userId, "repo_snapshot_refresh", now)) return { queued: false, reason: "rate_limited" };
  return await enqueueRepoSnapshotForComputer(
    env,
    { userId, instanceId: at.instanceId, repoOrigin: `github.com/${repo.toLowerCase()}`, setupKey: at.setupKey ?? "", now, forceRefresh: true, forceRefreshMinIntervalMs: SNAPSHOT_FORCE_REFRESH_MIN_INTERVAL_MS },
    deps,
  );
}

/* ---- Cron Hygiene & Account Deletion Cleanup ---- */

/**
 * Periodic maintenance sweep (called by minute cron):
 * 1. Deletes orphaned temporary forks tracked in D1 AND any leaked provider forks
 *    tagged `ade_snapshot_fork === "1"` older than `ORPHAN_FORK_MAX_AGE_MS`.
 * 2. Recovers snapshots stuck in `building` without an active job.
 * 3. Reconciles `saving` snapshots whose job finished/disappeared.
 * 4. Prunes stale snapshots unused for >14 days AND finishes `deleting` rows.
 */
export async function sweepRepoSnapshots(
  env: CloudEnv,
  provider: Pick<CloudProvider, "listInstances" | "deleteInstance" | "getTemplate" | "deleteTemplate">,
  now: number,
): Promise<{ forksDeleted: number; staleDeleted: number; reconciled: number }> {
  let forksDeleted = 0;
  let staleDeleted = 0;
  let reconciled = 0;

  // 1a. Orphaned temporary forks tracked in D1 whose job ended or disappeared.
  const orphanForks = (await env.DB.prepare(`
    select s.id, s.user_id, s.fork_instance_id
    from cloud_repo_snapshots s
    where s.fork_instance_id is not null and s.updated_at < ?
      and not exists (
        select 1 from cloud_jobs j
        where j.job_id = s.build_job_id and (j.state not in ('done', 'failed', 'cancelled') or j.step = 'undo')
      )
    limit ?
  `).bind(now - ORPHAN_FORK_MAX_AGE_MS, SWEEP_BATCH_LIMIT).all<{ id: string; user_id: string; fork_instance_id: string }>()).results ?? [];
  for (const row of orphanForks) {
    if (await deleteTemporaryFork(provider, row.fork_instance_id, { snapshotId: row.id, reason: "orphan_sweep" })) {
      await env.DB.prepare("update cloud_repo_snapshots set fork_instance_id = null, updated_at = ? where id = ? and user_id = ?")
        .bind(now, row.id, row.user_id).run();
      forksDeleted += 1;
    }
  }

  // 1b. Provider-side scan for leaked temporary forks (e.g. if a Worker died mid-forkInstance before persisting fork_instance_id).
  try {
    const deployEnv = cloudEnvironmentOf(env);
    const activeRows = (await env.DB.prepare(`
      select id, fork_instance_id from cloud_repo_snapshots
      where build_job_id is not null or status in ('building', 'saving')
    `).all<{ id: string; fork_instance_id: string | null }>()).results ?? [];
    const activeSnapshotIds = new Set(activeRows.map((r) => r.id));
    const activeForkIds = new Set(activeRows.map((r) => r.fork_instance_id).filter((id): id is string => Boolean(id)));
    // None when the provider could not be read: the next tick scans again.
    const instances = await readForTick(env, ORPHAN_SCAN_FAILED, now, () => provider.listInstances());
    for (const inst of instances ?? []) {
      if (inst.metadata.ade_snapshot_fork !== "1") continue;
      if ((inst.metadata[CLOUD_ENV_METADATA] ?? "production") !== deployEnv) continue;
      if (inst.status === "deleting" || inst.status === "deleted") continue;
      const createdMs = inst.created ? inst.created * 1000 : 0;
      if (createdMs && now - createdMs < ORPHAN_FORK_MAX_AGE_MS) continue;
      const snapId = inst.metadata.ade_snapshot_id ?? "";
      if (activeForkIds.has(inst.id) || (snapId && activeSnapshotIds.has(snapId))) continue;
      if (await deleteTemporaryFork(provider, inst.id, { snapshotId: snapId || "unknown", reason: "provider_orphan_sweep" })) {
        forksDeleted += 1;
      }
    }
  } catch (error) {
    reportCloudFailure(ORPHAN_SCAN_FAILED, { code: "scan_failed", message: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
  }

  // 2. Stuck `building` rows (or stale `build_job_id` on `ready`/`failed` rows) whose job ended/expired.
  // Never touch `saving` rows here — step 3 reconciles them against Agent 37's template status.
  const stuckBuilding = (await env.DB.prepare(`
    select id, user_id, revision, status from cloud_repo_snapshots s
    where (s.status = 'building' or (s.status in ('ready', 'failed') and s.build_job_id is not null)) and s.updated_at < ?
      and not exists (
        select 1 from cloud_jobs j
        where j.job_id = s.build_job_id and (j.state not in ('done', 'failed', 'cancelled') or j.step = 'undo')
      )
    limit ?
  `).bind(now - STUCK_BUILDING_MAX_AGE_MS, SWEEP_BATCH_LIMIT).all<{ id: string; user_id: string; revision: number; status: string }>()).results ?? [];
  for (const row of stuckBuilding) {
    const nextStatus = row.status === "ready" ? "ready" : "failed";
    await env.DB.prepare(`
      update cloud_repo_snapshots
      set status = ?, build_job_id = null, error = case when ? = 'building' then 'Snapshot build timed out.' else error end, updated_at = ?
      where id = ? and user_id = ? and status <> 'deleting'
    `).bind(nextStatus, row.status, now, row.id, row.user_id).run();
    reconciled += 1;
  }

  // 3. `saving` snapshots whose poll job finished or vanished: check provider template status directly.
  const savingRows = (await env.DB.prepare(`
    select id, user_id, snapshot_name, updated_at from cloud_repo_snapshots s
    where s.status = 'saving' and s.updated_at < ?
      and not exists (
        select 1 from cloud_jobs j
        where j.job_id = s.build_job_id and (j.state not in ('done', 'failed', 'cancelled') or j.step = 'undo')
      )
    limit ?
  `).bind(now - 60_000, SWEEP_BATCH_LIMIT).all<{ id: string; user_id: string; snapshot_name: string; updated_at: number }>()).results ?? [];
  for (const row of savingRows) {
    try {
      const tpl = await provider.getTemplate(row.snapshot_name);
      if (tpl?.status === "ready") {
        await env.DB.prepare(`
          update cloud_repo_snapshots
          set status = 'ready', revision = coalesce(?, revision), snapshot_id = coalesce(?, snapshot_id),
              size_bytes = coalesce(?, size_bytes), build_job_id = null, updated_at = ?
          where id = ? and user_id = ? and status = 'saving'
        `).bind(tpl.revision, tpl.snapshotId, tpl.sizeBytes, now, row.id, row.user_id).run();
        reconciled += 1;
      } else if (!tpl || tpl.status === "failed" || tpl.status === "error" || now - row.updated_at > SNAPSHOT_SAVING_MAX_MS) {
        await env.DB.prepare("update cloud_repo_snapshots set status = 'failed', build_job_id = null, error = 'Snapshot failed to finalize.', updated_at = ? where id = ? and user_id = ? and status = 'saving'")
          .bind(now, row.id, row.user_id).run();
        reconciled += 1;
      }
    } catch (error) {
      reportCloudFailure("cloud.repo_snapshot_reconcile_failed", {
        snapshotId: row.id,
        code: error instanceof CloudProviderError ? error.code : "reconcile_failed",
        message: error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160),
      });
    }
  }

  // 4. Stale (>14 days unused) and pending `deleting` snapshots: remove template on Agent 37, then delete D1 row.
  const staleCutoff = now - SNAPSHOT_STALE_MS;
  const toDelete = (await env.DB.prepare(`
    select id, user_id, snapshot_name, fork_instance_id, build_job_id from cloud_repo_snapshots
    where status = 'deleting' or (status in ('ready', 'failed') and last_used_at < ?)
    limit ?
  `).bind(staleCutoff, SWEEP_BATCH_LIMIT).all<Pick<RepoSnapshotRow, "id" | "user_id" | "snapshot_name" | "fork_instance_id" | "build_job_id">>()).results ?? [];
  for (const row of toDelete) {
    const res = await deleteSnapshotTemplateAndRow(env, provider, row, now, "cloud.repo_snapshot_sweep_delete_failed");
    if (res.deleted) staleDeleted += 1;
  }

  return { forksDeleted, staleDeleted, reconciled };
}

/**
 * Deletes every per-repo snapshot template, lingering fork, and D1 row owned by
 * a deleted account (`accountDeletion.ts`).
 * Throws if `rows.length > 0 && !provider` or if any Agent 37 deletion fails,
 * leaving only the failed D1 row(s) marked `deleting` so Clerk's retry finishes them.
 */
export async function deleteAccountRepoSnapshots(
  env: Pick<CloudEnv, "DB">,
  provider: Pick<CloudProvider, "deleteInstance" | "deleteTemplate"> | null,
  userId: string,
  now = Date.now(),
): Promise<number> {
  const rows = (await env.DB.prepare(
    "select id, user_id, snapshot_name, fork_instance_id, build_job_id from cloud_repo_snapshots where user_id = ?",
  ).bind(userId).all<Pick<RepoSnapshotRow, "id" | "user_id" | "snapshot_name" | "fork_instance_id" | "build_job_id">>()).results ?? [];
  if (!rows.length) return 0;
  if (!provider) throw new Error("no_provider_key");

  let deletedCount = 0;
  let firstError: unknown = null;
  for (const row of rows) {
    const res = await deleteSnapshotTemplateAndRow(env, provider, row, now, "cloud.repo_snapshot_account_delete_failed");
    if (res.deleted) deletedCount += 1;
    else if (!firstError) firstError = res.error ?? new Error("snapshot_delete_failed");
  }
  if (firstError) throw firstError;
  return deletedCount;
}

/* ---- HTTP Route Handler (`/cloud/snapshots*`) ---- */

/**
 * Handles account-scoped snapshot routes:
 * - `GET /cloud/snapshots` — list this account's snapshots (never exposes template names).
 * - `POST /cloud/snapshots/refresh` — request async refresh from a live owned cloud computer after delta drift.
 * - `DELETE /cloud/snapshots/:id` — delete one snapshot owned by this account (safe while children run).
 */
export async function routeRepoSnapshots(
  request: Request,
  env: CloudEnv,
  userId: string,
  path: string,
  deps: {
    provider: Pick<CloudProvider, "deleteInstance" | "deleteTemplate"> | null;
    now: number;
    jobDeps?: CloudJobDeps;
    waitUntil?: CloudWaitUntil;
  },
): Promise<Response | null> {
  if (path !== CLOUD_PATHS.snapshots && !path.startsWith(`${CLOUD_PATHS.snapshots}/`)) return null;

  if (path === CLOUD_PATHS.snapshots && request.method === "GET") {
    const rows = (await env.DB.prepare(`
      select * from cloud_repo_snapshots
      where user_id = ? and status <> 'deleting'
      order by last_used_at desc, created_at desc
      limit 50
    `).bind(userId).all<RepoSnapshotRow>()).results ?? [];
    return json({ snapshots: rows.map(snapshotSummaryOf) } satisfies CloudRepoSnapshotList);
  }

  if (path === `${CLOUD_PATHS.snapshots}/refresh` && request.method === "POST") {
    const body = await readJson(request);
    if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
    const instanceId = shortString(body.instanceId, 80);
    const repoOrigin = launchOriginOf(body.repoOrigin);
    if (!instanceId || !repoOrigin) return badRequest("instanceId and a valid DAEX or GitHub repoOrigin are required.");
    const setupKey = shortString(body.setupKey, 120) ?? "";
    const commitsBehind = typeof body.commitsBehind === "number" && Number.isFinite(body.commitsBehind) ? body.commitsBehind : 0;
    const lockfileChanged = body.lockfileChanged === true;
    const forceRefresh = lockfileChanged || commitsBehind >= SNAPSHOT_REFRESH_COMMIT_DRIFT;
    if (!(await takeRequest(env, userId, "repo_snapshot_refresh", deps.now))) {
      return fail("rate_limited", "Too many snapshot refreshes today. Try again tomorrow.", 429);
    }
    const result = await enqueueRepoSnapshotForComputer(
      env,
      {
        userId,
        instanceId,
        repoOrigin,
        setupKey,
        now: deps.now,
        forceRefresh,
        forceRefreshMinIntervalMs: SNAPSHOT_FORCE_REFRESH_MIN_INTERVAL_MS,
      },
      { provider: deps.provider, jobDeps: deps.jobDeps, waitUntil: deps.waitUntil },
    );
    if (result.reason === "computer_not_found") {
      return fail("not_found", "That cloud computer was not found on this account.", 404);
    }
    return json(result satisfies CloudRepoSnapshotRefreshResult, result.queued ? 202 : 200);
  }

  const deleteMatch = /^\/cloud\/snapshots\/([^/]+)$/.exec(path);
  if (deleteMatch && request.method === "DELETE") {
    const snapshotId = decodeURIComponent(deleteMatch[1]!);
    if (!SNAPSHOT_ID_PATTERN.test(snapshotId)) return badRequest("Invalid snapshot id.");
    const row = await env.DB.prepare(
      "select id, user_id, snapshot_name, fork_instance_id, build_job_id from cloud_repo_snapshots where id = ? and user_id = ?",
    ).bind(snapshotId, userId).first<Pick<RepoSnapshotRow, "id" | "user_id" | "snapshot_name" | "fork_instance_id" | "build_job_id">>();
    if (!row) return fail("not_found", "Snapshot not found.", 404);

    // Marks deleting + cancels active job; deletes D1 row only once provider fork & template are confirmed gone.
    // Any transient provider failure leaves `status = 'deleting'` for `sweepRepoSnapshots` to finish cleanly.
    await deleteSnapshotTemplateAndRow(env, deps.provider, row, deps.now, "cloud.repo_snapshot_user_delete_failed");
    return json({ deleted: true, id: snapshotId } satisfies CloudRepoSnapshotDeleteResult);
  }

  return fail("method_not_allowed", "Method not allowed.", 405);
}
