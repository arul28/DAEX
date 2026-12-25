/**
 * App-agnostic update health check-in store and rollout policy store.
 *
 * One row per machine per `(app, track, version, platform)`: a machine that
 * crash-loops counts once. A failure sticks over a later `healthy` (which
 * only marks the row `recovered`), so a retry never hides a bad release.
 * `machine_hash` and `account_hash` are made on the server from the
 * authenticated account and machine key; nothing raw is stored.
 */

import {
  UPDATE_FAILURE_REASONS,
  UPDATE_HEALTH_OUTCOMES,
  UPDATE_KINDS,
  type UpdateFailureReason,
  type UpdateHealthOutcome,
  type UpdateKind,
} from "../../../desktop/src/shared/updateHealth";
import { updateTrackOfVersion } from "../../../desktop/src/shared/updateTrack";
import { compareUpdateVersions } from "../../../desktop/src/shared/updateVersions";
import { sha256Hex } from "../../../worker-common/src/crypto";
import {
  DEFAULT_APP_ID,
  RingValidationError,
  normalizeAppId,
  normalizePlatform,
  normalizeTrack,
  normalizeVersion,
  type UpdateTrack,
} from "./types";

export type { UpdateFailureReason, UpdateHealthOutcome, UpdateKind };

/** Concrete platforms a check-in may name (`*` is never a machine's platform). */
const REPORT_PLATFORMS = new Set(["darwin", "win32", "linux-x64", "linux-arm64"]);

/** Reports older than this are pruned by the cron. */
export const UPDATE_HEALTH_RETENTION_MS = 30 * 24 * 60 * 60_000;
const PRUNE_BATCH = 500;

/** Rows one account may create or touch per hour; more answers 429. */
export const UPDATE_HEALTH_ACCOUNT_ROWS_PER_HOUR = 50;

export type UpdateHealthReportInput = {
  appId: string;
  track: UpdateTrack;
  version: string;
  platform: string;
  updateKind: UpdateKind;
  outcome: UpdateHealthOutcome;
  failureReason: UpdateFailureReason | null;
  shellVersion: string | null;
};

function pick<T extends string>(values: readonly T[], raw: unknown): T | null {
  return typeof raw === "string" ? (values.find((value) => value === raw.trim().toLowerCase()) ?? null) : null;
}

/**
 * Validates a client check-in body. Throws `RingValidationError` on a bad
 * field, including a track the version does not belong to (a revocation has
 * no track, so a Beta check-in must never name a Stable version).
 */
export function parseHealthReportBody(body: Record<string, unknown>): UpdateHealthReportInput {
  const appId = normalizeAppId(body.appId);
  if (!appId) throw new RingValidationError("Invalid appId.");
  const track = normalizeTrack(body.track);
  if (!track) throw new RingValidationError("track must be 'stable' or 'beta'.");
  const version = normalizeVersion(body.version);
  if (!version) throw new RingValidationError("Invalid version.");
  if (updateTrackOfVersion(version) !== track) throw new RingValidationError("version is not on that track.");
  const platform = normalizePlatform(body.platform, "");
  if (!platform || !REPORT_PLATFORMS.has(platform)) throw new RingValidationError("Invalid platform.");
  const updateKind = body.updateKind === undefined || body.updateKind === null ? "full" : pick(UPDATE_KINDS, body.updateKind);
  if (!updateKind) throw new RingValidationError(`updateKind must be one of ${UPDATE_KINDS.join(", ")}.`);
  const outcome = pick(UPDATE_HEALTH_OUTCOMES, body.outcome);
  if (!outcome) throw new RingValidationError(`outcome must be one of ${UPDATE_HEALTH_OUTCOMES.join(", ")}.`);
  const failureReason = outcome === "healthy"
    ? null
    : (pick(UPDATE_FAILURE_REASONS, body.failureReason) ?? "other");
  const shellVersion = body.shellVersion === undefined || body.shellVersion === null ? null : normalizeVersion(body.shellVersion);
  return { appId, track, version, platform, updateKind, outcome, failureReason, shellVersion };
}

export async function machineHashFor(appId: string, userId: string, machineKey: string): Promise<string> {
  return sha256Hex(`ade.update-health.v1:${appId}:${userId}:${machineKey}`);
}

export async function accountHashFor(appId: string, userId: string): Promise<string> {
  return sha256Hex(`ade.update-health-account.v1:${appId}:${userId}`);
}

/** Whether the account touched `UPDATE_HEALTH_ACCOUNT_ROWS_PER_HOUR` rows in the last hour. */
export async function accountOverReportLimit(db: D1Database, appId: string, accountHash: string, now: number): Promise<boolean> {
  const row = await db.prepare(`
    select count(*) as n from update_health_reports
     where app_id = ? and account_hash = ? and updated_at >= ?
  `).bind(appId, accountHash, now - 60 * 60_000).first<{ n: number }>();
  return Number(row?.n ?? 0) >= UPDATE_HEALTH_ACCOUNT_ROWS_PER_HOUR;
}

/**
 * Whether `ringName` serves or served `version` on `platform`, resolved like
 * `/updates/feed`: the ring's exact-platform pin, else its `*` pin, else the
 * same in `default`. Served: the pin's full-update version or layer offer is
 * `version`, or the pin is past it while some ring of the track still pins
 * it (rings only move forward, so a late crash report from a ring that has
 * since moved on still counts; a ring behind it never saw it).
 * `"upstream"` when neither ring pins the platform (the upstream feed serves
 * it; the caller compares with that feed's version).
 */
export async function versionServedToRing(
  db: D1Database,
  args: { appId: string; track: UpdateTrack; ringName: string; platform: string; version: string },
): Promise<boolean | "upstream"> {
  const [rows, stillPinned] = await Promise.all([
    db.prepare(`
      select ring_name, platform, target_version, json_extract(layer_offer_json, '$.version') as offer_version
        from update_rings
       where app_id = ? and track = ? and ring_name in (?, 'default') and platform in (?, '*')
    `).bind(args.appId, args.track, args.ringName, args.platform)
      .all<{ ring_name: string; platform: string; target_version: string; offer_version: string | null }>()
      .then((result) => result.results ?? []),
    db.prepare(`
      select 1 as found from update_rings
       where app_id = ? and track = ? and (target_version = ? or json_extract(layer_offer_json, '$.version') = ?)
       limit 1
    `).bind(args.appId, args.track, args.version, args.version).first<{ found: number }>(),
  ]);
  const pick = (ring: string) => {
    const own = rows.filter((row) => row.ring_name === ring);
    return own.find((row) => row.platform === args.platform) ?? own[0] ?? null;
  };
  const pin = pick(args.ringName) ?? pick("default");
  if (!pin) return "upstream";
  if (pin.target_version === args.version || pin.offer_version === args.version) return true;
  return stillPinned != null && compareUpdateVersions(pin.target_version, args.version) > 0;
}

/**
 * Upserts one machine's check-in. A failure replaces a healthy row; a healthy
 * check-in after a failure keeps the failure and sets `recovered = 1`.
 * `newlyFailing`: this check-in turned the machine failing. `newFailure`: it
 * did so in the audience (the only case that can change the auto-brake's counts).
 */
export async function recordHealthReport(
  db: D1Database,
  args: UpdateHealthReportInput & { machineHash: string; accountHash: string; ringName: string; inAudience: boolean; now: number },
): Promise<{ outcome: UpdateHealthOutcome; newlyFailing: boolean; newFailure: boolean }> {
  const previous = await db.prepare(`
    select outcome from update_health_reports
     where app_id = ? and track = ? and version = ? and platform = ? and machine_hash = ?
  `).bind(args.appId, args.track, args.version, args.platform, args.machineHash)
    .first<{ outcome: UpdateHealthOutcome }>();
  await db.prepare(`
    insert into update_health_reports
      (app_id, track, version, platform, machine_hash, account_hash, ring_name, in_audience, update_kind, shell_version, outcome, failure_reason, recovered, reported_at, updated_at)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    on conflict(app_id, track, version, platform, machine_hash) do update set
      recovered = case
        when update_health_reports.outcome != 'healthy' and excluded.outcome = 'healthy' then 1
        when excluded.outcome != 'healthy' then 0
        else update_health_reports.recovered end,
      failure_reason = case
        when update_health_reports.outcome != 'healthy' and excluded.outcome = 'healthy' then update_health_reports.failure_reason
        else excluded.failure_reason end,
      outcome = case
        when update_health_reports.outcome != 'healthy' and excluded.outcome = 'healthy' then update_health_reports.outcome
        else excluded.outcome end,
      ring_name = excluded.ring_name,
      in_audience = max(update_health_reports.in_audience, excluded.in_audience),
      -- The kind stays with the kept failure, so a layer failure a full update
      -- later recovered still counts as a layer failure for the brake.
      update_kind = case
        when update_health_reports.outcome != 'healthy' and excluded.outcome = 'healthy' then update_health_reports.update_kind
        else excluded.update_kind end,
      shell_version = excluded.shell_version,
      updated_at = excluded.updated_at
  `).bind(
    args.appId,
    args.track,
    args.version,
    args.platform,
    args.machineHash,
    args.accountHash,
    args.ringName,
    args.inAudience ? 1 : 0,
    args.updateKind,
    args.shellVersion,
    args.outcome,
    args.failureReason,
    args.now,
    args.now,
  ).run();
  const wasFailing = previous != null && previous.outcome !== "healthy";
  const newlyFailing = args.outcome !== "healthy" && !wasFailing;
  return {
    outcome: wasFailing && args.outcome === "healthy" ? previous.outcome : args.outcome,
    newlyFailing,
    newFailure: args.inAudience && newlyFailing,
  };
}

export type HealthCounts = {
  healthy: number;
  rolledBack: number;
  failed: number;
  /** Unique machines that reported at all. */
  machines: number;
};

/** Distinct accounts on one platform; an account with any failing machine is failing. */
export type AccountCounts = { accounts: number; failingAccounts: number };

type VersionHealthRow = {
  ring_name: string;
  platform: string;
  outcome: UpdateHealthOutcome;
  failure_reason: string | null;
  machines: number;
};

type AccountRow = { platform: string; accounts: number; failing_accounts: number; layer_accounts: number; layer_failing_accounts: number };

export type VersionHealthSummary = {
  version: string;
  total: HealthCounts;
  byRing: Record<string, HealthCounts>;
  byPlatform: Record<string, HealthCounts>;
  /** Per platform, per ring: what the brake and promotion checks read. */
  byPlatformRing: Record<string, Record<string, HealthCounts>>;
  /** Per platform, distinct accounts: what the auto-brake thresholds read. */
  accountsByPlatform: Record<string, AccountCounts>;
  /**
   * The same, over fast-layer check-ins only (`update_kind` not `full`): at a
   * partial layer rollout, healthy full updates of the same version must not
   * dilute a layer-only failure rate.
   */
  layerAccountsByPlatform: Record<string, AccountCounts>;
  /** Machines that reported a version their ring never offered them; counted nowhere else. */
  outsideAudience: number;
  topFailureReasons: { reason: string; machines: number }[];
};

function emptyCounts(): HealthCounts {
  return { healthy: 0, rolledBack: 0, failed: 0, machines: 0 };
}

function addToCounts(counts: HealthCounts, outcome: UpdateHealthOutcome, machines: number): void {
  counts.machines += machines;
  if (outcome === "healthy") counts.healthy += machines;
  else if (outcome === "rolled_back") counts.rolledBack += machines;
  else counts.failed += machines;
}

/** Failed plus rolled back: every machine the version did not work on. */
export function failingOf(counts: HealthCounts): number {
  return counts.failed + counts.rolledBack;
}

/**
 * Unique-machine and distinct-account counts for one version, from machines
 * the version was served to (two grouped reads, plus the outside count).
 */
export async function readVersionHealth(
  db: D1Database,
  args: { appId: string; track: UpdateTrack; version: string },
): Promise<VersionHealthSummary> {
  const { appId, track, version } = args;
  const [rows, accountRows, outside] = await Promise.all([
    db.prepare(`
      select ring_name, platform, outcome, failure_reason, count(*) as machines
        from update_health_reports
       where app_id = ? and track = ? and version = ? and in_audience = 1
       group by ring_name, platform, outcome, failure_reason
    `).bind(appId, track, version).all<VersionHealthRow>().then((result) => result.results ?? []),
    db.prepare(`
      select platform, count(*) as accounts, sum(failing) as failing_accounts,
             sum(layer) as layer_accounts, sum(layer_failing) as layer_failing_accounts from (
        select platform, account_hash, max(outcome != 'healthy') as failing,
               max(update_kind != 'full') as layer, max(update_kind != 'full' and outcome != 'healthy') as layer_failing
          from update_health_reports
         where app_id = ? and track = ? and version = ? and in_audience = 1
         group by platform, account_hash
      ) group by platform
    `).bind(appId, track, version).all<AccountRow>().then((result) => result.results ?? []),
    db.prepare(`
      select count(*) as n from update_health_reports
       where app_id = ? and track = ? and version = ? and in_audience = 0
    `).bind(appId, track, version).first<{ n: number }>(),
  ]);
  const total = emptyCounts();
  const byRing: Record<string, HealthCounts> = {};
  const byPlatform: Record<string, HealthCounts> = {};
  const byPlatformRing: Record<string, Record<string, HealthCounts>> = {};
  const reasons = new Map<string, number>();
  for (const row of rows) {
    const machines = Number(row.machines) || 0;
    addToCounts(total, row.outcome, machines);
    addToCounts((byRing[row.ring_name] ??= emptyCounts()), row.outcome, machines);
    addToCounts((byPlatform[row.platform] ??= emptyCounts()), row.outcome, machines);
    addToCounts(((byPlatformRing[row.platform] ??= {})[row.ring_name] ??= emptyCounts()), row.outcome, machines);
    if (row.outcome !== "healthy" && row.failure_reason) {
      reasons.set(row.failure_reason, (reasons.get(row.failure_reason) ?? 0) + machines);
    }
  }
  const accountsByPlatform: Record<string, AccountCounts> = {};
  const layerAccountsByPlatform: Record<string, AccountCounts> = {};
  for (const row of accountRows) {
    accountsByPlatform[row.platform] = { accounts: Number(row.accounts) || 0, failingAccounts: Number(row.failing_accounts) || 0 };
    layerAccountsByPlatform[row.platform] = {
      accounts: Number(row.layer_accounts) || 0,
      failingAccounts: Number(row.layer_failing_accounts) || 0,
    };
  }
  const topFailureReasons = [...reasons.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, 5)
    .map(([reason, machines]) => ({ reason, machines }));
  return { version, total, byRing, byPlatform, byPlatformRing, accountsByPlatform, layerAccountsByPlatform, outsideAudience: Number(outside?.n ?? 0), topFailureReasons };
}

/**
 * Deletes up to `PRUNE_BATCH` reports not touched for
 * `UPDATE_HEALTH_RETENTION_MS`, and auto-brake ledger rows as old whose
 * check-ins are all gone.
 */
export async function pruneHealthReports(db: D1Database, now: number): Promise<number> {
  const cutoff = now - UPDATE_HEALTH_RETENTION_MS;
  const [reports] = await db.batch([
    db.prepare(`
      delete from update_health_reports
       where rowid in (select rowid from update_health_reports where updated_at < ? limit ${PRUNE_BATCH})
    `).bind(cutoff),
    // A ledger row goes once the check-ins it counted are gone, never before.
    db.prepare(`
      delete from update_auto_brakes
       where rowid in (
         select b.rowid from update_auto_brakes b
          where b.braked_at < ?
            and not exists (
              select 1 from update_health_reports h
               where h.app_id = b.app_id and h.track = b.track and h.version = b.version and h.platform = b.platform
            )
          limit ${PRUNE_BATCH}
       )
    `).bind(cutoff),
  ]);
  return reports?.meta?.changes ?? 0;
}

// ---------------------------------------------------------------------------
// Rollout policy (`update_rollout_policies`)
// ---------------------------------------------------------------------------

export type RolloutPolicy = {
  appId: string;
  track: UpdateTrack;
  /** False: observe-only. The brake reports `would_trip` and revokes nothing. */
  autoBrakeEnabled: boolean;
  /** False: observe-only. Promotion reports `ready_to_promote` and moves nothing. */
  autoPromoteEnabled: boolean;
  brakeMinFailures: number;
  brakeFailureRate: number;
  brakeFounderSingleFailure: boolean;
  founderMinHealthy: number;
  founderMinSoakMs: number;
  friendsMinHealthy: number;
  friendsMinSoakMs: number;
  /**
   * Share (0..100) of signed-in accounts the `default` ring's fast-layer
   * offer is served to (stable per-account bucket). Defaults: 100 on beta, 0 on stable.
   */
  layerRolloutPercent: number;
  /** Null when no row is stored (the defaults apply). */
  updatedAt: number | null;
};

export const ROLLOUT_POLICY_DEFAULTS = {
  autoBrakeEnabled: false,
  autoPromoteEnabled: false,
  brakeMinFailures: 2,
  brakeFailureRate: 0.1,
  brakeFounderSingleFailure: false,
  founderMinHealthy: 2,
  founderMinSoakMs: 2 * 60 * 60_000,
  friendsMinHealthy: 5,
  friendsMinSoakMs: 6 * 60 * 60_000,
} as const;

/** `layer_rollout_percent` when unset: beta's default ring keeps fast layers, stable's starts with none. */
export function defaultLayerRolloutPercent(track: UpdateTrack): number {
  return track === "beta" ? 100 : 0;
}

function effectiveLayerRolloutPercent(raw: number | null | undefined, track: UpdateTrack): number {
  return raw == null ? defaultLayerRolloutPercent(track) : Number(raw);
}

function policyDefaults(appId: string, track: UpdateTrack): RolloutPolicy {
  return { appId, track, ...ROLLOUT_POLICY_DEFAULTS, layerRolloutPercent: defaultLayerRolloutPercent(track), updatedAt: null };
}

type PolicyRow = {
  app_id: string;
  track: UpdateTrack;
  auto_brake_enabled: number;
  auto_promote_enabled: number;
  brake_min_failures: number;
  brake_failure_rate: number;
  brake_founder_single_failure: number;
  founder_min_healthy: number;
  founder_min_soak_ms: number;
  friends_min_healthy: number;
  friends_min_soak_ms: number;
  layer_rollout_percent: number | null;
  updated_at: number;
};

const POLICY_COLUMNS = `app_id, track, auto_brake_enabled, auto_promote_enabled, brake_min_failures, brake_failure_rate,
  brake_founder_single_failure, founder_min_healthy, founder_min_soak_ms, friends_min_healthy, friends_min_soak_ms, layer_rollout_percent, updated_at`;

function mapPolicyRow(row: PolicyRow): RolloutPolicy {
  return {
    appId: row.app_id,
    track: row.track,
    autoBrakeEnabled: Number(row.auto_brake_enabled) === 1,
    autoPromoteEnabled: Number(row.auto_promote_enabled) === 1,
    brakeMinFailures: Number(row.brake_min_failures),
    brakeFailureRate: Number(row.brake_failure_rate),
    brakeFounderSingleFailure: Number(row.brake_founder_single_failure) === 1,
    founderMinHealthy: Number(row.founder_min_healthy),
    founderMinSoakMs: Number(row.founder_min_soak_ms),
    friendsMinHealthy: Number(row.friends_min_healthy),
    friendsMinSoakMs: Number(row.friends_min_soak_ms),
    layerRolloutPercent: effectiveLayerRolloutPercent(row.layer_rollout_percent, row.track),
    updatedAt: row.updated_at,
  };
}

export async function getRolloutPolicy(db: D1Database, appId: string, track: UpdateTrack): Promise<RolloutPolicy> {
  const row = await db.prepare(`select ${POLICY_COLUMNS} from update_rollout_policies where app_id = ? and track = ?`)
    .bind(appId, track).first<PolicyRow>();
  return row ? mapPolicyRow(row) : policyDefaults(appId, track);
}

/** The track's effective `layerRolloutPercent` alone (one column read, on the manifest path). */
export async function getLayerRolloutPercent(db: D1Database, appId: string, track: UpdateTrack): Promise<number> {
  const row = await db.prepare("select layer_rollout_percent from update_rollout_policies where app_id = ? and track = ?")
    .bind(appId, track).first<{ layer_rollout_percent: number | null }>();
  return effectiveLayerRolloutPercent(row?.layer_rollout_percent, track);
}

export async function listRolloutPolicies(db: D1Database, appId = DEFAULT_APP_ID): Promise<RolloutPolicy[]> {
  const stored = new Map(
    ((await db.prepare(`select ${POLICY_COLUMNS} from update_rollout_policies where app_id = ?`)
      .bind(appId).all<PolicyRow>()).results ?? []).map((row) => [row.track, mapPolicyRow(row)]),
  );
  return (["beta", "stable"] as const).map((track) => stored.get(track) ?? policyDefaults(appId, track));
}

/** `(appId, track)` pairs with either switch on: the cron's only work list. */
export async function listActiveRolloutPolicies(db: D1Database): Promise<RolloutPolicy[]> {
  return ((await db.prepare(
    `select ${POLICY_COLUMNS} from update_rollout_policies where auto_brake_enabled = 1 or auto_promote_enabled = 1 limit 50`,
  ).all<PolicyRow>()).results ?? []).map(mapPolicyRow);
}

export type RolloutPolicyPatch = Partial<Omit<RolloutPolicy, "appId" | "track" | "updatedAt">>;

const MAX_SOAK_MS = 30 * 24 * 60 * 60_000;

function boundedInt(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RingValidationError(`${field} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

/** Validates an owner policy patch. Unknown keys are ignored; bad values throw. */
export function parseRolloutPolicyPatch(body: Record<string, unknown>): RolloutPolicyPatch {
  const patch: RolloutPolicyPatch = {};
  for (const key of ["autoBrakeEnabled", "autoPromoteEnabled", "brakeFounderSingleFailure"] as const) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== "boolean") throw new RingValidationError(`${key} must be true or false.`);
    patch[key] = body[key] as boolean;
  }
  if (body.brakeMinFailures !== undefined) patch.brakeMinFailures = boundedInt(body.brakeMinFailures, "brakeMinFailures", 1, 10_000);
  if (body.brakeFailureRate !== undefined) {
    const rate = body.brakeFailureRate;
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0 || rate > 1) {
      throw new RingValidationError("brakeFailureRate must be above 0 and at most 1.");
    }
    patch.brakeFailureRate = rate;
  }
  if (body.founderMinHealthy !== undefined) patch.founderMinHealthy = boundedInt(body.founderMinHealthy, "founderMinHealthy", 1, 10_000);
  if (body.friendsMinHealthy !== undefined) patch.friendsMinHealthy = boundedInt(body.friendsMinHealthy, "friendsMinHealthy", 1, 10_000);
  if (body.founderMinSoakMs !== undefined) patch.founderMinSoakMs = boundedInt(body.founderMinSoakMs, "founderMinSoakMs", 0, MAX_SOAK_MS);
  if (body.friendsMinSoakMs !== undefined) patch.friendsMinSoakMs = boundedInt(body.friendsMinSoakMs, "friendsMinSoakMs", 0, MAX_SOAK_MS);
  if (body.layerRolloutPercent !== undefined) patch.layerRolloutPercent = boundedInt(body.layerRolloutPercent, "layerRolloutPercent", 0, 100);
  return patch;
}

export async function setRolloutPolicy(
  db: D1Database,
  args: { appId: string; track: UpdateTrack; patch: RolloutPolicyPatch; now: number },
): Promise<RolloutPolicy> {
  const next = { ...(await getRolloutPolicy(db, args.appId, args.track)), ...args.patch, updatedAt: args.now };
  await db.prepare(`
    insert into update_rollout_policies (${POLICY_COLUMNS})
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict(app_id, track) do update set
      auto_brake_enabled = excluded.auto_brake_enabled,
      auto_promote_enabled = excluded.auto_promote_enabled,
      brake_min_failures = excluded.brake_min_failures,
      brake_failure_rate = excluded.brake_failure_rate,
      brake_founder_single_failure = excluded.brake_founder_single_failure,
      founder_min_healthy = excluded.founder_min_healthy,
      founder_min_soak_ms = excluded.founder_min_soak_ms,
      friends_min_healthy = excluded.friends_min_healthy,
      friends_min_soak_ms = excluded.friends_min_soak_ms,
      layer_rollout_percent = coalesce(excluded.layer_rollout_percent, update_rollout_policies.layer_rollout_percent),
      updated_at = excluded.updated_at
  `).bind(
    args.appId,
    args.track,
    next.autoBrakeEnabled ? 1 : 0,
    next.autoPromoteEnabled ? 1 : 0,
    next.brakeMinFailures,
    next.brakeFailureRate,
    next.brakeFounderSingleFailure ? 1 : 0,
    next.founderMinHealthy,
    next.founderMinSoakMs,
    next.friendsMinHealthy,
    next.friendsMinSoakMs,
    // Stored only when set: NULL keeps following the track default.
    args.patch.layerRolloutPercent ?? null,
    args.now,
  ).run();
  return next;
}
