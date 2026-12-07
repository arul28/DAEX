import { sha256Hex } from "../sinkUtils";
import type { CloudWaitUntil } from "./analytics";
import {
  CLOUD_PATHS,
  type CloudLaunchSnapshotInfo,
  type CloudRepoSnapshot,
  type CloudRepoSnapshotList,
  type CloudRepoSnapshotStatus,
  type CloudUpdateChannel,
} from "./contract";
import { badRequest, fail, json, readJson, shortString, UNREADABLE_REQUEST_MESSAGE } from "./http";
import {
  JOB_RECORD_TTL_MS,
  registerJobKind,
  runJob,
  type CloudJobDeps,
  type JobContext,
  type JobRow,
  type StepResult,
} from "./jobs";
import { isMacRow } from "./macProvider";
import { CloudProviderError, type CloudProvider } from "./provider";
import { buildSnapshotScrubScript, parseSnapshotScrubResult } from "./repoSnapshotScrub";
import {
  CLOUD_ENV_METADATA,
  cloudEnvironmentOf,
  logCloud,
  ownedComputer,
  readSetting,
  reportCloudFailure,
  type CloudEnv,
} from "./store";

/**
 * Per-repo warm snapshots on Agent 37, strictly scoped to each DAEX account.
 *
 * Security invariants:
 * - Agent 37 runs a single workspace shared by all DAEX accounts. Clients NEVER
 *   supply a snapshot/template name on create or launch.
 * - `resolveLaunchSnapshot` ALWAYS scopes by authenticated `user_id` AND
 *   `(repo_key, setup_fingerprint, instance_type[, region])` and verifies
 *   `disk_gb <= maxDiskGb` and `base_template_version` compatibility.
 * - Snapshot names (`ade-rs-<hex>`) are opaque server-generated IDs that are
 *   never returned to clients.
 * - Snapshots are built ONLY from a temporary fork of the user's computer,
 *   scrubbed via `buildSnapshotScrubScript` + mandatory 12 s clean-room gate.
 *   A failed gate aborts immediately, deletes the fork, and NEVER calls `/snapshot`.
 * - Temporary forks are NEVER inserted into `cloud_computers`, NEVER count
 *   against the user's computer limit or credits, and are ALWAYS deleted in
 *   `finally`, job `undo`, and the periodic orphan-fork sweep.
 */

export const REPO_SNAPSHOT_JOB_KIND = "repo_snapshot";

/** Maximum active snapshots retained per account; oldest unused are evicted LRU. */
export const SNAPSHOT_MAX_PER_ACCOUNT = 10;
/** Unused snapshots older than this are deleted automatically by the cleanup sweep. */
export const SNAPSHOT_STALE_DAYS = 14;
export const SNAPSHOT_STALE_MS = SNAPSHOT_STALE_DAYS * 24 * 60 * 60_000;
/** Maximum `ade@N` build drift still allowed to boot from a warm snapshot before falling back. */
export const SNAPSHOT_MAX_TEMPLATE_DRIFT = 10;
/** Minimum `ade@N` build that supports server launches (matches `updates.ts`). */
const SNAPSHOT_MIN_TEMPLATE_BUILD = 53;
/** Minimum interval between background refreshes of the same ready snapshot. */
export const SNAPSHOT_REFRESH_MIN_INTERVAL_MS = 60 * 60_000;
/** Commit drift threshold triggering an async refresh after delta catch-up. */
export const SNAPSHOT_REFRESH_COMMIT_DRIFT = 20;

const FORK_READY_POLL_MS = 5_000;
const FORK_READY_MAX_MS = 5 * 60_000;
const SCRUB_EXEC_TIMEOUT_MS = 180_000;
const SNAPSHOT_POLL_DELAY_MS = 15_000;
const SNAPSHOT_POLL_RETRY_MS = 20_000;
const SNAPSHOT_SAVING_MAX_MS = 15 * 60_000;
const ORPHAN_FORK_MAX_AGE_MS = 15 * 60_000;
const STUCK_BUILDING_MAX_AGE_MS = 20 * 60_000;
const SWEEP_BATCH_LIMIT = 20;
const SNAPSHOT_ID_PATTERN = /^[a-f0-9-]{8,64}$/i;

export type RepoSnapshotRow = {
  id: string;
  user_id: string;
  repo_key: string;
  setup_fingerprint: string;
  instance_type: "default" | "vm";
  region: string;
  snapshot_name: string;
  snapshot_id: string | null;
  revision: number;
  base_template_version: string;
  channel: string;
  commit_sha: string | null;
  lockfile_fingerprint: string | null;
  disk_gb: number;
  size_bytes: number | null;
  status: CloudRepoSnapshotStatus;
  source_instance_id: string | null;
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
  diskGb: number;
  region: string | null;
  commitSha: string | null;
  lockfileFingerprint: string | null;
  status: "ready" | "saving";
  /** True when the snapshot's base template is behind the channel's active template and should refresh. */
  needsRefresh: boolean;
};

type SnapshotJobParams = {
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
};

type SnapshotJobFacts = {
  forkId?: string | null;
  commitSha?: string | null;
  lockfileFingerprint?: string | null;
  region?: string | null;
  diskGb?: number | null;
  snapshotCreatedAt?: number | null;
};

/** Parses the numeric build from `ade@N`; null for anything else. */
export function parseAdeTemplateBuild(template: string | null | undefined): number | null {
  const match = template ? /^ade@(\d+)$/.exec(template.trim()) : null;
  return match ? Number(match[1]) : null;
}

/**
 * Whether a snapshot built from `snapshotBase` is compatible with the channel's
 * `activeTemplate` (exact match, or within `SNAPSHOT_MAX_TEMPLATE_DRIFT` older builds
 * and still above the server-launch floor). Never boots a snapshot from a newer build.
 */
export function isSnapshotTemplateCompatible(
  snapshotBase: string | null | undefined,
  activeTemplate: string | null | undefined,
): boolean {
  if (!snapshotBase || !activeTemplate) return false;
  if (snapshotBase.trim() === activeTemplate.trim()) return true;
  const snapBuild = parseAdeTemplateBuild(snapshotBase);
  const activeBuild = parseAdeTemplateBuild(activeTemplate);
  if (snapBuild == null || activeBuild == null) return false;
  return snapBuild >= SNAPSHOT_MIN_TEMPLATE_BUILD
    && snapBuild <= activeBuild
    && activeBuild - snapBuild <= SNAPSHOT_MAX_TEMPLATE_DRIFT;
}

/** Normalizes a repository origin key (`github.com/owner/repo`, lowercase). */
export function normalizeRepoKey(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim().replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  const match = /^(?:(?:https?|ssh|git):\/\/(?:[^@/]+@)?|git@)?github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/i.exec(text);
  return match ? `github.com/${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}` : null;
}

/** Whether per-repo snapshots are enabled in this Worker's config/settings. */
export async function repoSnapshotsEnabled(env: CloudEnv): Promise<boolean> {
  if (env.CLOUD_REPO_SNAPSHOTS_DISABLED?.trim() === "1") return false;
  const setting = await readSetting(env, "repo_snapshots").catch(() => null);
  return setting?.trim().toLowerCase() !== "off";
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
): Promise<string> {
  const nonce = crypto.randomUUID();
  const digest = await sha256Hex(`ade-repo-snap:v1:${cloudEnvironmentOf(env)}:${userId}:${repoKey}:${setupFingerprint}:${instanceType}:${region}:${nonce}`);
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
    now: number;
  },
): Promise<ResolvedLaunchSnapshot | null> {
  if (!args.activeTemplateVersion) return null;
  if (!await repoSnapshotsEnabled(env)) return null;
  const repoKey = normalizeRepoKey(args.repoOrigin);
  if (!repoKey) return null;
  const setupFingerprint = args.setupKey.trim().slice(0, 120);
  const regionFilter = args.region?.trim() || null;

  const rows = regionFilter
    ? (await env.DB.prepare(`
        select * from cloud_repo_snapshots
        where user_id = ? and repo_key = ? and setup_fingerprint = ? and instance_type = ? and region = ?
          and status in ('ready', 'saving')
        order by case when status = 'ready' then 0 else 1 end, last_used_at desc
        limit 5
      `).bind(args.userId, repoKey, setupFingerprint, args.instanceType, regionFilter).all<RepoSnapshotRow>()).results ?? []
    : (await env.DB.prepare(`
        select * from cloud_repo_snapshots
        where user_id = ? and repo_key = ? and setup_fingerprint = ? and instance_type = ?
          and status in ('ready', 'saving')
        order by case when status = 'ready' then 0 else 1 end, last_used_at desc
        limit 5
      `).bind(args.userId, repoKey, setupFingerprint, args.instanceType).all<RepoSnapshotRow>()).results ?? [];

  for (const row of rows) {
    // Defense in depth: re-assert ownership in application logic too.
    if (row.user_id !== args.userId) continue;
    if (row.channel !== args.channel) continue;
    // Shape lock: child disk must be >= snapshot.disk_gb and <= chosen size's diskMaxGb.
    if (row.disk_gb > args.maxDiskGb) continue;
    if (!isSnapshotTemplateCompatible(row.base_template_version, args.activeTemplateVersion)) continue;
    if (row.status !== "ready" && row.status !== "saving") continue;
    return {
      id: row.id,
      snapshotName: row.snapshot_name,
      baseTemplateVersion: row.base_template_version,
      diskGb: row.disk_gb,
      region: row.region || null,
      commitSha: row.commit_sha,
      lockfileFingerprint: row.lockfile_fingerprint,
      status: row.status,
      needsRefresh: row.base_template_version !== args.activeTemplateVersion,
    };
  }
  return null;
}

/**
 * Computes the `CloudLaunchSnapshotInfo` recorded on a new launch.
 * Cold eligible launches set `used: false, eligible: true, buildQueued: true`
 * so the UI shows the first-launch free-snapshot notice; warm launches set
 * `used: true, eligible: true, buildQueued: false` so the notice is never shown.
 */
export async function launchSnapshotInfoFor(
  env: CloudEnv,
  args: {
    os: "linux" | "mac";
    kind: string;
    resolved: ResolvedLaunchSnapshot | null;
  },
): Promise<CloudLaunchSnapshotInfo | null> {
  if (args.os === "mac" || (args.kind !== "chat" && args.kind !== "lane")) return null;
  if (!await repoSnapshotsEnabled(env)) return null;
  if (args.resolved) {
    return { used: true, eligible: true, buildQueued: false };
  }
  return { used: false, eligible: true, buildQueued: true };
}

/** Statement bumping `last_used_at` in `createComputer`'s adoption batch. */
export function touchSnapshotUsedStatement(env: Pick<CloudEnv, "DB">, snapshotId: string, now: number): D1PreparedStatement {
  return env.DB.prepare("update cloud_repo_snapshots set last_used_at = ?, updated_at = ? where id = ?")
    .bind(now, now, snapshotId);
}

/** Marks a snapshot unusable after Agent 37 reports it missing (`not_found`), so future launches rebuild cleanly. */
export async function markSnapshotMissing(env: CloudEnv, snapshotId: string, now: number): Promise<void> {
  await env.DB.prepare(`
    update cloud_repo_snapshots set status = 'failed', error = 'Snapshot template missing on provider.', updated_at = ?
    where id = ? and status in ('ready', 'saving')
  `).bind(now, snapshotId).run();
}

/**
 * Enforces the per-account snapshot cap (`SNAPSHOT_MAX_PER_ACCOUNT`) by marking
 * the oldest unused snapshot(s) `deleting` (best-effort immediate provider delete;
 * any transient failure is finished by `sweepRepoSnapshots`).
 */
async function evictExcessAccountSnapshots(
  env: CloudEnv,
  provider: Pick<CloudProvider, "deleteTemplate"> | null,
  userId: string,
  keepId: string,
  now: number,
): Promise<void> {
  const rows = (await env.DB.prepare(`
    select id, snapshot_name from cloud_repo_snapshots
    where user_id = ? and id <> ? and status <> 'deleting'
    order by last_used_at asc, created_at asc
  `).bind(userId, keepId).all<{ id: string; snapshot_name: string }>()).results ?? [];
  const excess = rows.length + 1 - SNAPSHOT_MAX_PER_ACCOUNT;
  if (excess <= 0) return;
  for (const row of rows.slice(0, excess)) {
    await env.DB.prepare("update cloud_repo_snapshots set status = 'deleting', updated_at = ? where id = ? and user_id = ?")
      .bind(now, row.id, userId).run();
    if (provider) {
      try {
        await provider.deleteTemplate(row.snapshot_name);
        await env.DB.prepare("delete from cloud_repo_snapshots where id = ? and user_id = ? and status = 'deleting'")
          .bind(row.id, userId).run();
      } catch (error) {
        logCloud("cloud.repo_snapshot_evict_deferred", {
          snapshotId: row.id,
          code: error instanceof CloudProviderError ? error.code : "unknown",
        });
      }
    }
  }
}

/**
 * Queues an asynchronous background snapshot build (or refresh) for a warm Linux
 * computer after its repo clone + dependency setup completed.
 *
 * Debounced to at most 1 in-flight build per `(user_id, repo_key, setup_fingerprint,
 * instance_type, region)` and respects `SNAPSHOT_REFRESH_MIN_INTERVAL_MS` for refreshes.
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
  },
  deps?: { provider: CloudProvider | null; jobDeps?: CloudJobDeps; waitUntil?: CloudWaitUntil },
): Promise<{ queued: boolean; snapshotId?: string; jobId?: string; reason?: string }> {
  if (!await repoSnapshotsEnabled(env)) return { queued: false, reason: "disabled" };
  const repoKey = normalizeRepoKey(args.repoOrigin);
  if (!repoKey) return { queued: false, reason: "invalid_repo" };
  const setupFingerprint = (args.setupKey ?? "").trim().slice(0, 120);
  const region = (args.region ?? "").trim();
  const { userId, sourceInstanceId, instanceType, channel, baseTemplateVersion, diskGb, now } = args;

  const existing = await env.DB.prepare(`
    select * from cloud_repo_snapshots
    where user_id = ? and repo_key = ? and setup_fingerprint = ? and instance_type = ? and region = ?
  `).bind(userId, repoKey, setupFingerprint, instanceType, region).first<RepoSnapshotRow>();

  if (existing) {
    if (existing.status === "building" || existing.status === "deleting") {
      return { queued: false, snapshotId: existing.id, reason: "already_in_flight" };
    }
    if (
      existing.status === "ready"
      && !args.forceRefresh
      && existing.base_template_version === baseTemplateVersion
      && now - existing.updated_at < SNAPSHOT_REFRESH_MIN_INTERVAL_MS
    ) {
      return { queued: false, snapshotId: existing.id, reason: "cooldown" };
    }
  }

  const snapshotId = existing?.id ?? crypto.randomUUID();
  const snapshotName = existing?.snapshot_name ?? await generateOpaqueSnapshotName(env, userId, repoKey, setupFingerprint, instanceType, region);
  const hadPriorReady = existing?.status === "ready" && (existing.revision ?? 0) > 0;
  const jobId = crypto.randomUUID();

  if (existing) {
    const claimed = await env.DB.prepare(`
      update cloud_repo_snapshots
      set status = 'building', source_instance_id = ?, build_job_id = ?, base_template_version = ?, channel = ?, disk_gb = ?, error = null, updated_at = ?
      where id = ? and user_id = ? and status not in ('building', 'deleting')
    `).bind(sourceInstanceId, jobId, baseTemplateVersion, channel, diskGb, now, snapshotId, userId).run();
    if ((claimed.meta?.changes ?? 0) !== 1) {
      return { queued: false, snapshotId, reason: "already_in_flight" };
    }
  } else {
    await evictExcessAccountSnapshots(env, deps?.provider ?? null, userId, snapshotId, now);
    const inserted = await env.DB.prepare(`
      insert into cloud_repo_snapshots (
        id, user_id, repo_key, setup_fingerprint, instance_type, region, snapshot_name,
        revision, base_template_version, channel, disk_gb, status,
        source_instance_id, build_job_id, last_used_at, created_at, updated_at
      ) values (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 'building', ?, ?, ?, ?, ?)
      on conflict (user_id, repo_key, setup_fingerprint, instance_type, region) do nothing
    `).bind(
      snapshotId, userId, repoKey, setupFingerprint, instanceType, region, snapshotName,
      baseTemplateVersion, channel, diskGb, sourceInstanceId, jobId, now, now, now,
    ).run();
    if ((inserted.meta?.changes ?? 0) !== 1) {
      return { queued: false, reason: "already_in_flight" };
    }
  }

  const params: SnapshotJobParams = {
    snapshotId,
    snapshotName,
    sourceInstanceId,
    repoKey,
    setupFingerprint,
    instanceType,
    region,
    channel,
    baseTemplateVersion,
    diskGb,
    hadPriorReady,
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
  if (deps?.jobDeps?.provider && deps.waitUntil) {
    deps.waitUntil(runJob(env, jobId, deps.jobDeps, { fromRequest: true }).catch(() => undefined));
  }
  return { queued: true, snapshotId, jobId };
}

/* ---- Background Job Steps (`cloud_jobs`, kind = "repo_snapshot") ---- */

function paramsOf(job: JobRow): SnapshotJobParams {
  try {
    return JSON.parse(job.params_json ?? "{}") as SnapshotJobParams;
  } catch {
    return {
      snapshotId: "",
      snapshotName: "",
      sourceInstanceId: "",
      repoKey: "",
      setupFingerprint: "",
      instanceType: "default",
      region: "",
      channel: "stable",
      baseTemplateVersion: "",
      diskGb: 4,
      hadPriorReady: false,
    };
  }
}

function factsOf(job: JobRow): SnapshotJobFacts {
  try {
    return (job.facts_json ? JSON.parse(job.facts_json) : {}) as SnapshotJobFacts;
  } catch {
    return {};
  }
}

const withFacts = (job: JobRow, patch: Partial<SnapshotJobFacts>): string => JSON.stringify({ ...factsOf(job), ...patch });

/** Deletes a temporary fork instance, treating 404 as already deleted. True once confirmed gone. */
async function deleteTemporaryFork(provider: Pick<CloudProvider, "deleteInstance">, forkId: string): Promise<boolean> {
  try {
    await provider.deleteInstance(forkId);
    return true;
  } catch (error) {
    if (error instanceof CloudProviderError && error.status === 404) return true;
    logCloud("cloud.repo_snapshot_fork_delete_failed", {
      forkId,
      code: error instanceof CloudProviderError ? error.code : "unknown",
    });
    return false;
  }
}

async function stepFork(env: CloudEnv, job: JobRow, ctx: JobContext, params: SnapshotJobParams): Promise<StepResult> {
  const existingFork = factsOf(job).forkId ?? job.target_instance_id;
  if (existingFork) {
    return { kind: "next", step: "wait_fork" };
  }
  const source = await ownedComputer(env, job.user_id, params.sourceInstanceId);
  if (!source || isMacRow(source)) {
    return { kind: "fail", error: "Source computer is no longer available for snapshotting.", refused: true, code: "source_gone" };
  }
  const sourceInstance = await ctx.provider.getInstance(source.instance_id);
  if (!["running", "sleeping", "stopped"].includes(sourceInstance.status)) {
    return { kind: "fail", error: `Source computer is ${sourceInstance.status} and cannot be forked.`, refused: true, code: "source_state" };
  }
  const region = sourceInstance.region?.trim() || params.region;
  const diskGb = Math.max(4, sourceInstance.resources?.disk ?? source.disk_gb ?? params.diskGb);

  // Fork directly at the provider — NOT inserted into `cloud_computers`, so it
  // never counts against the user's computer limit or bills their credits.
  const fork = await ctx.provider.forkInstance(source.instance_id, {
    name: `snap-${params.snapshotId.slice(0, 8)}`,
    metadata: {
      [CLOUD_ENV_METADATA]: cloudEnvironmentOf(env),
      created_by: "ade",
      ade_snapshot_fork: "1",
      ade_snapshot_id: params.snapshotId,
    },
  });

  const facts = withFacts(job, { forkId: fork.id, region, diskGb });
  // Persist fork_instance_id immediately so even an abrupt crash guarantees cleanup.
  await env.DB.prepare(`
    update cloud_repo_snapshots set fork_instance_id = ?, disk_gb = ?, updated_at = ?
    where id = ? and user_id = ?
  `).bind(fork.id, diskGb, ctx.now, params.snapshotId, job.user_id).run();
  await ctx.save({ target_instance_id: fork.id, facts_json: facts });

  logCloud("cloud.repo_snapshot_forked", { snapshotId: params.snapshotId, sourceInstanceId: source.instance_id, forkId: fork.id, region, diskGb });
  if (fork.status === "running") {
    return { kind: "next", step: "scrub", patch: { target_instance_id: fork.id, facts_json: facts } };
  }
  return { kind: "next", step: "wait_fork", delayMs: FORK_READY_POLL_MS, patch: { target_instance_id: fork.id, facts_json: facts } };
}

async function stepWaitFork(job: JobRow, ctx: JobContext): Promise<StepResult> {
  const forkId = factsOf(job).forkId ?? job.target_instance_id;
  if (!forkId) return { kind: "fail", error: "Temporary snapshot fork was lost.", code: "fork_missing" };
  let instance;
  try {
    instance = await ctx.provider.getInstance(forkId);
  } catch (error) {
    if (error instanceof CloudProviderError && error.status === 404) {
      return { kind: "fail", error: "Temporary snapshot fork disappeared.", code: "fork_gone" };
    }
    throw error;
  }
  if (instance.status === "running") {
    const facts = withFacts(job, {
      region: instance.region?.trim() || factsOf(job).region || "",
      diskGb: instance.resources?.disk ?? factsOf(job).diskGb ?? null,
    });
    return { kind: "next", step: "scrub", patch: { facts_json: facts } };
  }
  if (instance.status === "failed") {
    return { kind: "fail", error: "Temporary snapshot fork failed to boot.", code: "fork_failed" };
  }
  if (ctx.now - (job.step_started_at ?? job.created_at) > FORK_READY_MAX_MS) {
    return { kind: "fail", error: "Temporary snapshot fork did not boot in time.", code: "fork_timeout" };
  }
  return { kind: "wait", delayMs: FORK_READY_POLL_MS };
}

async function stepScrub(job: JobRow, ctx: JobContext, params: SnapshotJobParams): Promise<StepResult> {
  const forkId = factsOf(job).forkId ?? job.target_instance_id;
  if (!forkId) return { kind: "fail", error: "Temporary snapshot fork was lost.", code: "fork_missing" };
  const script = buildSnapshotScrubScript();
  const execResult = await ctx.provider.exec(forkId, script, SCRUB_EXEC_TIMEOUT_MS);
  const parsed = parseSnapshotScrubResult(execResult);
  if (!parsed.gateOk) {
    logCloud("cloud.repo_snapshot_scrub_gate_failed", {
      snapshotId: params.snapshotId,
      forkId,
      exitCode: execResult.exitCode,
      reason: parsed.reason,
    });
    // CRITICAL SECURITY INVARIANT: gate failure aborts immediately -> undo deletes fork, NEVER calls /snapshot.
    return {
      kind: "fail",
      error: parsed.reason ?? "Clean-room verification gate failed.",
      code: execResult.exitCode === 4 ? "image_predates_snapshot_hold" : "scrub_gate_failed",
    };
  }
  const facts = withFacts(job, {
    commitSha: parsed.commitSha,
    lockfileFingerprint: parsed.lockfileFingerprint,
  });
  logCloud("cloud.repo_snapshot_scrub_ok", {
    snapshotId: params.snapshotId,
    forkId,
    commitSha: parsed.commitSha,
    leanPrimary: parsed.leanPrimary,
  });
  return { kind: "next", step: "snapshot", patch: { facts_json: facts } };
}

async function stepSnapshot(env: CloudEnv, job: JobRow, ctx: JobContext, params: SnapshotJobParams): Promise<StepResult> {
  const facts = factsOf(job);
  const forkId = facts.forkId ?? job.target_instance_id;
  if (!forkId) return { kind: "fail", error: "Temporary snapshot fork was lost.", code: "fork_missing" };

  let snap;
  let forkDeleted = false;
  try {
    snap = await ctx.provider.snapshotInstance(forkId, {
      name: params.snapshotName,
      description: `DAEX per-repo warm snapshot (${params.baseTemplateVersion})`,
    });
  } finally {
    // Guaranteed cleanup in `finally` on both success and failure (Lab 1 verified
    // deleting the fork immediately after 201 still lets the snapshot reach `ready`).
    forkDeleted = await deleteTemporaryFork(ctx.provider, forkId);
  }

  const nextStatus: CloudRepoSnapshotStatus = snap.status === "ready" ? "ready" : "saving";
  const diskGb = facts.diskGb ?? params.diskGb;
  const resolvedRegion = (facts.region ?? params.region) || "";
  // Only update region if no conflicting row exists under the new region key.
  await env.DB.prepare(`
    update cloud_repo_snapshots
    set status = ?,
        revision = coalesce(?, revision + 1),
        snapshot_id = coalesce(?, snapshot_id),
        size_bytes = coalesce(?, size_bytes),
        commit_sha = ?,
        lockfile_fingerprint = ?,
        disk_gb = ?,
        fork_instance_id = ?,
        build_job_id = ?,
        error = null,
        updated_at = ?
    where id = ? and user_id = ?
  `).bind(
    nextStatus,
    snap.revision,
    snap.snapshotId,
    snap.sizeBytes,
    facts.commitSha ?? null,
    facts.lockfileFingerprint ?? null,
    diskGb,
    forkDeleted ? null : forkId,
    nextStatus === "ready" && forkDeleted ? null : job.job_id,
    ctx.now,
    params.snapshotId,
    job.user_id,
  ).run();

  if (resolvedRegion && resolvedRegion !== params.region) {
    await env.DB.prepare(`
      update cloud_repo_snapshots set region = ?
      where id = ? and user_id = ?
        and not exists (
          select 1 from cloud_repo_snapshots
          where user_id = ? and repo_key = ? and setup_fingerprint = ? and instance_type = ? and region = ? and id <> ?
        )
    `).bind(
      resolvedRegion, params.snapshotId, job.user_id,
      job.user_id, params.repoKey, params.setupFingerprint, params.instanceType, resolvedRegion, params.snapshotId,
    ).run();
  }

  logCloud("cloud.repo_snapshot_created", {
    snapshotId: params.snapshotId,
    status: nextStatus,
    revision: snap.revision,
    forkDeleted,
  });

  const nextFacts = withFacts(job, {
    forkId: forkDeleted ? null : forkId,
    snapshotCreatedAt: ctx.now,
  });

  if (nextStatus === "ready" && forkDeleted) {
    return { kind: "end", patch: { state: "done", target_instance_id: null, facts_json: nextFacts, message: "Warm snapshot ready." } };
  }
  return {
    kind: "next",
    step: "poll",
    delayMs: SNAPSHOT_POLL_DELAY_MS,
    patch: { target_instance_id: forkDeleted ? null : forkId, facts_json: nextFacts },
  };
}

async function stepPoll(env: CloudEnv, job: JobRow, ctx: JobContext, params: SnapshotJobParams): Promise<StepResult> {
  const facts = factsOf(job);
  let remainingFork = facts.forkId ?? job.target_instance_id;
  if (remainingFork) {
    const deleted = await deleteTemporaryFork(ctx.provider, remainingFork);
    if (deleted) {
      remainingFork = null;
      await env.DB.prepare("update cloud_repo_snapshots set fork_instance_id = null, updated_at = ? where id = ? and user_id = ?")
        .bind(ctx.now, params.snapshotId, job.user_id).run();
    }
  }

  const template = await ctx.provider.getTemplate(params.snapshotName);
  if (!template) {
    return { kind: "fail", error: "Snapshot template disappeared while saving.", code: "snapshot_missing" };
  }
  if (template.status === "ready") {
    await env.DB.prepare(`
      update cloud_repo_snapshots
      set status = 'ready',
          revision = coalesce(?, revision),
          snapshot_id = coalesce(?, snapshot_id),
          size_bytes = coalesce(?, size_bytes),
          fork_instance_id = ?,
          build_job_id = null,
          error = null,
          updated_at = ?
      where id = ? and user_id = ?
    `).bind(
      template.revision,
      template.snapshotId,
      template.sizeBytes,
      remainingFork,
      ctx.now,
      params.snapshotId,
      job.user_id,
    ).run();
    logCloud("cloud.repo_snapshot_ready", {
      snapshotId: params.snapshotId,
      revision: template.revision,
      sizeBytes: template.sizeBytes,
    });
    if (remainingFork) {
      return { kind: "wait", delayMs: SNAPSHOT_POLL_RETRY_MS, patch: { target_instance_id: remainingFork } };
    }
    return { kind: "end", patch: { state: "done", target_instance_id: null, message: "Warm snapshot ready." } };
  }
  if (template.status === "failed") {
    return { kind: "fail", error: "Snapshot saving failed on provider.", code: "snapshot_failed" };
  }
  const since = facts.snapshotCreatedAt ?? job.step_started_at ?? job.created_at;
  if (ctx.now - since > SNAPSHOT_SAVING_MAX_MS) {
    return { kind: "fail", error: "Snapshot did not reach ready in time.", code: "snapshot_timeout" };
  }
  return {
    kind: "wait",
    delayMs: SNAPSHOT_POLL_RETRY_MS,
    patch: { target_instance_id: remainingFork, facts_json: withFacts(job, { forkId: remainingFork }) },
  };
}

async function runRepoSnapshotStep(env: CloudEnv, job: JobRow, ctx: JobContext): Promise<StepResult> {
  const params = paramsOf(job);
  switch (job.step) {
    case "fork":
      return await stepFork(env, job, ctx, params);
    case "wait_fork":
      return await stepWaitFork(job, ctx);
    case "scrub":
      return await stepScrub(job, ctx, params);
    case "snapshot":
      return await stepSnapshot(env, job, ctx, params);
    case "poll":
      return await stepPoll(env, job, ctx, params);
    default:
      return { kind: "fail", error: `Unknown snapshot step: ${job.step}` };
  }
}

async function undoRepoSnapshot(env: CloudEnv, job: JobRow, ctx: JobContext, why: "failed" | "cancelled"): Promise<boolean> {
  const params = paramsOf(job);
  const forkId = factsOf(job).forkId ?? job.target_instance_id;
  if (forkId) {
    const deleted = await deleteTemporaryFork(ctx.provider, forkId);
    if (!deleted) return false;
  }
  const restoreReady = params.hadPriorReady;
  await env.DB.prepare(`
    update cloud_repo_snapshots
    set status = ?,
        fork_instance_id = null,
        build_job_id = null,
        error = ?,
        updated_at = ?
    where id = ? and user_id = ? and status in ('building', 'saving')
  `).bind(
    restoreReady ? "ready" : "failed",
    restoreReady ? null : (job.error ?? (why === "cancelled" ? "Snapshot build cancelled." : "Snapshot build failed.")),
    ctx.now,
    params.snapshotId,
    job.user_id,
  ).run();
  return true;
}

registerJobKind(REPO_SNAPSHOT_JOB_KIND, {
  run: runRepoSnapshotStep,
  failed: (_job, error) => ({ state: "failed", error, message: "Warm snapshot build failed." }),
  undo: undoRepoSnapshot,
  cancellable: (step) => step === "fork" || step === "wait_fork" || step === "scrub",
  cancelled: () => ({ state: "cancelled", message: "Warm snapshot build cancelled." }),
});

/* ---- Periodic Hygiene & Account Deletion ---- */

/**
 * Minute/periodic cleanup for per-repo snapshots:
 * 1. Deletes any orphaned temporary forks (e.g. Worker died mid-step).
 * 2. Reconciles stuck `building` / `saving` rows without an active job.
 * 3. Deletes snapshots unused for > `SNAPSHOT_STALE_DAYS` (14 days) and `deleting` rows.
 */
export async function sweepRepoSnapshots(
  env: CloudEnv,
  provider: Pick<CloudProvider, "deleteInstance" | "getTemplate" | "deleteTemplate">,
  now: number,
): Promise<{ forksDeleted: number; staleDeleted: number; reconciled: number }> {
  let forksDeleted = 0;
  let staleDeleted = 0;
  let reconciled = 0;

  // 1. Orphaned temporary forks whose job ended or disappeared.
  const orphanForks = (await env.DB.prepare(`
    select s.id, s.user_id, s.fork_instance_id
    from cloud_repo_snapshots s
    where s.fork_instance_id is not null and s.updated_at < ?
      and not exists (
        select 1 from cloud_jobs j
        where j.job_id = s.build_job_id and j.state not in ('done', 'failed', 'cancelled')
      )
    limit ?
  `).bind(now - ORPHAN_FORK_MAX_AGE_MS, SWEEP_BATCH_LIMIT).all<{ id: string; user_id: string; fork_instance_id: string }>()).results ?? [];

  for (const row of orphanForks) {
    if (await deleteTemporaryFork(provider, row.fork_instance_id)) {
      await env.DB.prepare("update cloud_repo_snapshots set fork_instance_id = null, updated_at = ? where id = ?")
        .bind(now, row.id).run();
      forksDeleted += 1;
    }
  }

  // 2. Stuck `building` rows with no active job -> restore prior ready or mark failed.
  const stuckBuilding = (await env.DB.prepare(`
    select s.id, s.revision from cloud_repo_snapshots s
    where s.status = 'building' and s.updated_at < ? and s.fork_instance_id is null
      and not exists (
        select 1 from cloud_jobs j
        where j.job_id = s.build_job_id and j.state not in ('done', 'failed', 'cancelled')
      )
    limit ?
  `).bind(now - STUCK_BUILDING_MAX_AGE_MS, SWEEP_BATCH_LIMIT).all<{ id: string; revision: number }>()).results ?? [];

  for (const row of stuckBuilding) {
    await env.DB.prepare("update cloud_repo_snapshots set status = ?, build_job_id = null, updated_at = ? where id = ? and status = 'building'")
      .bind(row.revision > 0 ? "ready" : "failed", now, row.id).run();
    reconciled += 1;
  }

  // 3. Reconcile `saving` rows whose job ended before reaching `ready`.
  const savingRows = (await env.DB.prepare(`
    select s.id, s.snapshot_name, s.updated_at from cloud_repo_snapshots s
    where s.status = 'saving'
      and not exists (
        select 1 from cloud_jobs j
        where j.job_id = s.build_job_id and j.state not in ('done', 'failed', 'cancelled')
      )
    limit ?
  `).bind(SWEEP_BATCH_LIMIT).all<{ id: string; snapshot_name: string; updated_at: number }>()).results ?? [];

  for (const row of savingRows) {
    try {
      const tmpl = await provider.getTemplate(row.snapshot_name);
      if (tmpl?.status === "ready") {
        await env.DB.prepare(`
          update cloud_repo_snapshots
          set status = 'ready', revision = coalesce(?, revision), snapshot_id = coalesce(?, snapshot_id),
              size_bytes = coalesce(?, size_bytes), build_job_id = null, updated_at = ?
          where id = ?
        `).bind(tmpl.revision, tmpl.snapshotId, tmpl.sizeBytes, now, row.id).run();
        reconciled += 1;
      } else if (!tmpl || tmpl.status === "failed" || now - row.updated_at > SNAPSHOT_SAVING_MAX_MS) {
        await env.DB.prepare("update cloud_repo_snapshots set status = 'failed', build_job_id = null, updated_at = ? where id = ?")
          .bind(now, row.id).run();
        reconciled += 1;
      }
    } catch (error) {
      reportCloudFailure("cloud.repo_snapshot_reconcile_failed", {
        snapshotId: row.id,
        code: error instanceof CloudProviderError ? error.code : "unknown",
      });
    }
  }

  // 4. Delete stale snapshots unused for > SNAPSHOT_STALE_DAYS, plus explicit `deleting` rows.
  const toDelete = (await env.DB.prepare(`
    select id, user_id, snapshot_name, fork_instance_id, status
    from cloud_repo_snapshots
    where status = 'deleting'
       or (status in ('ready', 'failed') and last_used_at < ?)
    order by last_used_at asc
    limit ?
  `).bind(now - SNAPSHOT_STALE_MS, SWEEP_BATCH_LIMIT).all<{
    id: string;
    user_id: string;
    snapshot_name: string;
    fork_instance_id: string | null;
    status: string;
  }>()).results ?? [];

  for (const row of toDelete) {
    try {
      if (row.fork_instance_id) {
        const gone = await deleteTemporaryFork(provider, row.fork_instance_id);
        if (!gone) continue;
      }
      await provider.deleteTemplate(row.snapshot_name);
      await env.DB.prepare("delete from cloud_repo_snapshots where id = ? and user_id = ?").bind(row.id, row.user_id).run();
      staleDeleted += 1;
    } catch (error) {
      logCloud("cloud.repo_snapshot_prune_failed", {
        snapshotId: row.id,
        code: error instanceof CloudProviderError ? error.code : "unknown",
      });
    }
  }

  return { forksDeleted, staleDeleted, reconciled };
}

/** Deletes all per-repo snapshots (templates, forks, and D1 rows) owned by a deleted account. */
export async function deleteAccountRepoSnapshots(
  env: Pick<CloudEnv, "DB">,
  provider: Pick<CloudProvider, "deleteInstance" | "deleteTemplate"> | null,
  userId: string,
): Promise<void> {
  const rows = (await env.DB.prepare("select id, snapshot_name, fork_instance_id from cloud_repo_snapshots where user_id = ?")
    .bind(userId).all<{ id: string; snapshot_name: string; fork_instance_id: string | null }>()).results ?? [];
  if (provider) {
    for (const row of rows) {
      if (row.fork_instance_id) {
        await deleteTemporaryFork(provider, row.fork_instance_id);
      }
      await provider.deleteTemplate(row.snapshot_name).catch((error: unknown) => {
        logCloud("cloud.repo_snapshot_account_delete_failed", {
          userId,
          snapshotId: row.id,
          code: error instanceof CloudProviderError ? error.code : "unknown",
        });
      });
    }
  }
  await env.DB.prepare("delete from cloud_repo_snapshots where user_id = ?").bind(userId).run();
}

/* ---- Account-Scoped HTTP Routes (`/cloud/snapshots`) ---- */

export async function routeRepoSnapshots(
  request: Request,
  path: string,
  env: CloudEnv,
  userId: string,
  deps: {
    provider: CloudProvider | null;
    now: number;
    waitUntil?: CloudWaitUntil;
    jobDeps?: CloudJobDeps;
    activeTemplateFor: (channel: CloudUpdateChannel) => Promise<string | null>;
  },
): Promise<Response> {
  // GET /cloud/snapshots
  if (path === CLOUD_PATHS.snapshots) {
    if (request.method !== "GET") return fail("not_found", "DAEX Cloud has no such endpoint.", 404);
    const rows = (await env.DB.prepare(`
      select * from cloud_repo_snapshots
      where user_id = ? and status <> 'deleting'
      order by last_used_at desc, updated_at desc
      limit 50
    `).bind(userId).all<RepoSnapshotRow>()).results ?? [];
    return json({ snapshots: rows.map(snapshotSummaryOf) } satisfies CloudRepoSnapshotList);
  }

  // POST /cloud/snapshots/refresh (called by a cloud computer's brain after delta catch-up)
  if (path === `${CLOUD_PATHS.snapshots}/refresh` && request.method === "POST") {
    const body = await readJson(request);
    if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
    const instanceId = shortString(body.instanceId, 60);
    const repoKey = normalizeRepoKey(typeof body.repoOrigin === "string" ? body.repoOrigin : null);
    if (!instanceId || !repoKey) return badRequest("A snapshot refresh needs the computer id and GitHub repository.");
    const computer = await ownedComputer(env, userId, instanceId);
    if (!computer || isMacRow(computer)) return fail("not_found", "DAEX Cloud has no such computer.", 404);

    const commitsBehind = typeof body.commitsBehind === "number" && Number.isFinite(body.commitsBehind) ? body.commitsBehind : 0;
    const lockfileChanged = body.lockfileChanged === true;
    const channel: CloudUpdateChannel = computer.channel === "beta" ? "beta" : "stable";
    const activeTemplate = await deps.activeTemplateFor(channel);
    const templateDrifted = Boolean(activeTemplate && computer.template_version && computer.template_version !== activeTemplate);

    if (!lockfileChanged && commitsBehind < SNAPSHOT_REFRESH_COMMIT_DRIFT && !templateDrifted) {
      return json({ queued: false, reason: "fresh" });
    }
    const baseTemplateVersion = computer.template_version || activeTemplate;
    if (!baseTemplateVersion) return json({ queued: false, reason: "no_template" });

    const setupKey = shortString(body.setupKey, 120) ?? "";
    const instanceType: "default" | "vm" = computer.type === "vm" ? "vm" : "default";
    const result = await enqueueRepoSnapshotBuild(
      env,
      {
        userId,
        sourceInstanceId: computer.instance_id,
        repoOrigin: repoKey,
        setupKey,
        instanceType,
        channel,
        baseTemplateVersion,
        diskGb: computer.disk_gb,
        now: deps.now,
        forceRefresh: lockfileChanged || templateDrifted,
      },
      { provider: deps.provider, jobDeps: deps.jobDeps, waitUntil: deps.waitUntil },
    );
    return json(result, result.queued ? 202 : 200);
  }

  // DELETE /cloud/snapshots/:id
  const prefix = `${CLOUD_PATHS.snapshots}/`;
  if (path.startsWith(prefix) && request.method === "DELETE") {
    const id = decodeURIComponent(path.slice(prefix.length));
    if (!SNAPSHOT_ID_PATTERN.test(id)) return fail("not_found", "DAEX Cloud has no such snapshot.", 404);
    const row = await env.DB.prepare("select * from cloud_repo_snapshots where id = ? and user_id = ?")
      .bind(id, userId).first<RepoSnapshotRow>();
    if (!row) return fail("not_found", "DAEX Cloud has no such snapshot.", 404);
    await env.DB.prepare("update cloud_repo_snapshots set status = 'deleting', updated_at = ? where id = ? and user_id = ?")
      .bind(deps.now, row.id, userId).run();
    if (deps.provider) {
      if (row.fork_instance_id) {
        await deleteTemporaryFork(deps.provider, row.fork_instance_id);
      }
      try {
        await deps.provider.deleteTemplate(row.snapshot_name);
        await env.DB.prepare("delete from cloud_repo_snapshots where id = ? and user_id = ?")
          .bind(row.id, userId).run();
      } catch (error) {
        logCloud("cloud.repo_snapshot_delete_deferred", {
          snapshotId: row.id,
          code: error instanceof CloudProviderError ? error.code : "unknown",
        });
      }
    } else {
      await env.DB.prepare("delete from cloud_repo_snapshots where id = ? and user_id = ?")
        .bind(row.id, userId).run();
    }
    return json({ deleted: true, id: row.id });
  }

  return fail("not_found", "DAEX Cloud has no such snapshot endpoint.", 404);
}
