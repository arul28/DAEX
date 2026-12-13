/**
 * App-agnostic auto-brake (circuit breaker) and staged auto-promotion over
 * update health check-ins.
 *
 * Safe by default: with no `update_rollout_policies` row both are observe-only.
 * The brake then reports `would_trip` and promotion `ready_to_promote`;
 * nothing is revoked or moved until the owner turns a switch on.
 *
 * The brake counts distinct accounts (one account cannot trip it by
 * registering machines), acts only on a version pinned on that track, and
 * revokes it on the failing platform only (`revoked_releases`) with a
 * deterministic reason. Its ledger (`update_auto_brakes`) is written in the
 * same batch, so a revocation the owner removed is not written again unless
 * a new account fails. Promotion goes through `promoteRing`, which never
 * carries a layer offer to the target ring.
 */

import { compareUpdateVersions } from "../../../desktop/src/shared/updateVersions";
import { findRevocation, getActiveHalt, listRevokedReleases } from "./killSwitch";
import {
  failingOf,
  getRolloutPolicy,
  listActiveRolloutPolicies,
  listVersionsWithRecentFailures,
  pruneHealthReports,
  readVersionHealth,
  type AccountCounts,
  type HealthCounts,
  type RolloutPolicy,
  type VersionHealthSummary,
} from "./healthReports";
import { listUpdateRings, promoteRing, type RingSummary } from "./rolloutRings";
import {
  DEFAULT_APP_ID,
  DEFAULT_RING_NAME,
  type RevokedRelease,
  type UpdateTrack,
  type UpdatesTelemetryHooks,
} from "./types";

export const FOUNDER_RING = "founder";
export const FRIENDS_RING = "friends";

/** The brake sweep reads versions with a failure reported in this window. */
const BRAKE_SWEEP_WINDOW_MS = 7 * 24 * 60 * 60_000;

/** An auto-brake is a warning: Sentry through the host, a console line without one. */
function warnEvent(hooks: UpdatesTelemetryHooks | undefined, event: string, meta: Record<string, unknown>): void {
  if (hooks?.onFailure) hooks.onFailure(event, meta);
  else console.warn(event, JSON.stringify(meta));
}

// ---------------------------------------------------------------------------
// Auto-brake ledger (`update_auto_brakes`)
// ---------------------------------------------------------------------------

export type AutoBrakeRecord = {
  appId: string;
  track: UpdateTrack;
  version: string;
  platform: string;
  failedCount: number;
  totalCount: number;
  reason: string;
  brakedAt: number;
  /** Whether a revocation still covers it (false: the owner unrevoked it). */
  stillRevoked: boolean;
};

/** Ledger counts (failing accounts when written) per platform for one version. */
async function readBrakeLedger(db: D1Database, appId: string, track: UpdateTrack, version: string): Promise<Map<string, number>> {
  const rows = (await db.prepare("select platform, failed_count from update_auto_brakes where app_id = ? and track = ? and version = ?")
    .bind(appId, track, version).all<{ platform: string; failed_count: number }>()).results ?? [];
  return new Map(rows.map((row) => [row.platform, Number(row.failed_count)]));
}

async function versionWasBraked(db: D1Database, appId: string, track: UpdateTrack, version: string): Promise<boolean> {
  const row = await db.prepare("select 1 as found from update_auto_brakes where app_id = ? and track = ? and version = ? limit 1")
    .bind(appId, track, version).first<{ found: number }>();
  return row != null;
}

type LedgerEntry = { appId: string; track: UpdateTrack; version: string; platform: string; failing: number; total: number; reason: string; now: number };

/** Upserts the ledger only when `failing` grew: of two racing callers, one changes it. */
function ledgerClaimStatement(db: D1Database, entry: LedgerEntry): D1PreparedStatement {
  return db.prepare(`
    insert into update_auto_brakes (app_id, track, version, platform, failed_count, total_count, reason, braked_at)
    values (?, ?, ?, ?, ?, ?, ?, ?)
    on conflict(app_id, track, version, platform) do update set
      failed_count = excluded.failed_count,
      total_count = excluded.total_count,
      reason = excluded.reason,
      braked_at = excluded.braked_at
     where excluded.failed_count > update_auto_brakes.failed_count
  `).bind(entry.appId, entry.track, entry.version, entry.platform, entry.failing, entry.total, entry.reason, entry.now);
}

/**
 * Claims the ledger and writes the revocation in one batch (one transaction
 * on D1): a revocation is never missing behind a claimed ledger row. Returns
 * whether this call moved the ledger (the one that reports).
 */
async function claimAndRevoke(db: D1Database, entry: LedgerEntry): Promise<boolean> {
  const [claimed] = await db.batch([
    ledgerClaimStatement(db, entry),
    db.prepare(`
      insert into revoked_releases (app_id, version, platform, reason, revoked_at)
      select ?, ?, ?, ?, ?
       where exists (
         select 1 from update_auto_brakes
          where app_id = ? and track = ? and version = ? and platform = ? and failed_count = ? and braked_at = ?
       )
      on conflict(app_id, version, platform) do update set
        reason = excluded.reason,
        revoked_at = excluded.revoked_at
    `).bind(
      entry.appId, entry.version, entry.platform, entry.reason, entry.now,
      entry.appId, entry.track, entry.version, entry.platform, entry.failing, entry.now,
    ),
  ]);
  return (claimed?.meta?.changes ?? 0) > 0;
}

/** The auto-brake ledger, newest first (owner `status`). */
export async function listAutoBrakes(db: D1Database, appId = DEFAULT_APP_ID, limit = 20): Promise<AutoBrakeRecord[]> {
  const rows = (await db.prepare(`
    select b.app_id, b.track, b.version, b.platform, b.failed_count, b.total_count, b.reason, b.braked_at,
           exists (
             select 1 from revoked_releases r
              where r.app_id = b.app_id and r.version = b.version and r.platform in (b.platform, '*')
           ) as still_revoked
      from update_auto_brakes b
     where b.app_id = ?
     order by b.braked_at desc
     limit ?
  `).bind(appId, limit).all<{
    app_id: string;
    track: UpdateTrack;
    version: string;
    platform: string;
    failed_count: number;
    total_count: number;
    reason: string;
    braked_at: number;
    still_revoked: number;
  }>()).results ?? [];
  return rows.map((row) => ({
    appId: row.app_id,
    track: row.track,
    version: row.version,
    platform: row.platform,
    failedCount: Number(row.failed_count),
    totalCount: Number(row.total_count),
    reason: row.reason,
    brakedAt: row.braked_at,
    stillRevoked: Number(row.still_revoked) === 1,
  }));
}

// ---------------------------------------------------------------------------
// Auto-brake
// ---------------------------------------------------------------------------

export type BrakeStatus =
  /** Below the thresholds. */
  | "ok"
  /** Over the thresholds, observe-only (or dry run): nothing written. */
  | "would_trip"
  /** Over the thresholds, but the version is not pinned on the track: never revoked automatically. */
  | "unpinned"
  /** Over the thresholds and revoked just now. */
  | "tripped"
  /** Recorded in the ledger and still revoked. */
  | "braked"
  /** Over the thresholds but already revoked by the owner. */
  | "already_revoked"
  /** The owner removed the revocation and no new account has failed since. */
  | "held_by_owner";

export type PlatformBrakeEvaluation = {
  version: string;
  platform: string;
  status: BrakeStatus;
  /** Failing and reporting machines (for the owner's view). */
  failing: number;
  machines: number;
  /** Failing and reporting accounts (what the thresholds read). */
  failingAccounts: number;
  accounts: number;
  founderFailing: number;
  reason: string | null;
};

export function autoBrakeReason(failingAccounts: number, accounts: number, platform: string): string {
  return `auto_brake:${failingAccounts}/${accounts}_failed_on_${platform}`;
}

/**
 * Whether one version on one platform trips the brake: enough failing
 * accounts, at the failure rate, or (when set) any failing founder machine.
 * The founder ring is owner-assigned, so its machines are trusted.
 */
export function brakeTrips(policy: RolloutPolicy, accounts: AccountCounts, founderFailing: number): boolean {
  if (policy.brakeFounderSingleFailure && founderFailing > 0) return true;
  return accounts.failingAccounts >= policy.brakeMinFailures
    && accounts.accounts > 0
    && accounts.failingAccounts / accounts.accounts >= policy.brakeFailureRate;
}

/** The pure decision; `"trip"` means revoke now. */
export function classifyBrake(args: {
  trips: boolean;
  revocation: RevokedRelease | null;
  ledgerCount: number | undefined;
  failingAccounts: number;
  pinned: boolean;
  apply: boolean;
}): BrakeStatus | "trip" {
  const { trips, revocation, ledgerCount } = args;
  if (ledgerCount !== undefined && revocation) return "braked";
  if (!trips) return "ok";
  if (revocation) return "already_revoked";
  if (ledgerCount !== undefined && args.failingAccounts <= ledgerCount) return "held_by_owner";
  if (!args.pinned) return "unpinned";
  return args.apply ? "trip" : "would_trip";
}

/**
 * Evaluates the brake for one version, per platform. Writes only when
 * `apply` is true AND the policy has the brake on.
 */
export async function evaluateAutoBrake(
  db: D1Database,
  args: {
    appId: string;
    track: UpdateTrack;
    version: string;
    /** Only this platform (the failing check-in's). Absent: every reported platform. */
    platform?: string;
    apply: boolean;
    now: number;
    policy?: RolloutPolicy;
    summary?: VersionHealthSummary;
    hooks?: UpdatesTelemetryHooks;
  },
): Promise<PlatformBrakeEvaluation[]> {
  const { appId, track, version, now } = args;
  const policy = args.policy ?? await getRolloutPolicy(db, appId, track);
  const summary = args.summary ?? await readVersionHealth(db, { appId, track, version });
  const platforms = Object.keys(summary.byPlatform).filter((platform) => !args.platform || platform === args.platform).sort();
  if (platforms.length === 0) return [];
  const [revokedList, ledger, pinnedRow] = await Promise.all([
    listRevokedReleases(db, appId),
    readBrakeLedger(db, appId, track, version),
    db.prepare("select 1 as found from update_rings where app_id = ? and track = ? and target_version = ? limit 1")
      .bind(appId, track, version).first<{ found: number }>(),
  ]);
  const apply = args.apply && policy.autoBrakeEnabled;

  const evaluations: PlatformBrakeEvaluation[] = [];
  for (const platform of platforms) {
    const counts: HealthCounts = summary.byPlatform[platform]!;
    const accounts = summary.accountsByPlatform[platform] ?? { accounts: 0, failingAccounts: 0 };
    const founder = summary.byPlatformRing[platform]?.[FOUNDER_RING];
    const founderFailing = founder ? failingOf(founder) : 0;
    const revocation = findRevocation(revokedList, version, platform);
    const trips = brakeTrips(policy, accounts, founderFailing);
    const reason = autoBrakeReason(accounts.failingAccounts, accounts.accounts, platform);
    const decision = classifyBrake({
      trips,
      revocation,
      ledgerCount: ledger.get(platform),
      failingAccounts: accounts.failingAccounts,
      pinned: pinnedRow != null,
      apply,
    });
    const base = {
      version,
      platform,
      failing: failingOf(counts),
      machines: counts.machines,
      failingAccounts: accounts.failingAccounts,
      accounts: accounts.accounts,
      founderFailing,
    };
    const entry: LedgerEntry = { appId, track, version, platform, failing: accounts.failingAccounts, total: accounts.accounts, reason, now };
    if (decision === "already_revoked" && apply) {
      // The owner's own revocation: record it, so lifting it later holds until a new account fails.
      await ledgerClaimStatement(db, entry).run();
    }
    if (decision !== "trip") {
      evaluations.push({ ...base, status: decision, reason: decision === "ok" ? null : (revocation?.reason ?? reason) });
      continue;
    }
    if (!(await claimAndRevoke(db, entry))) {
      evaluations.push({ ...base, status: "braked", reason });
      continue;
    }
    warnEvent(args.hooks, "updates.auto_brake_triggered", { appId, track, ...base });
    args.hooks?.onControlEvent?.(
      null,
      { action: "auto_brake_triggered", track, platform, reason: "auto_brake" },
      `${appId}:${track}:${version}:${platform}:${accounts.failingAccounts}`,
      now,
    );
    evaluations.push({ ...base, status: "tripped", reason });
  }
  return evaluations;
}

// ---------------------------------------------------------------------------
// Staged auto-promotion
// ---------------------------------------------------------------------------

export type PromotionBlocker =
  | "source_unpinned"
  | "mixed_versions"
  | "default_unpinned"
  | "not_newer"
  | "halted"
  | "revoked"
  | "auto_braked"
  | "failures_reported"
  | "not_enough_healthy"
  | "soaking"
  | "promote_refused";

export type PromotionStageEvaluation = {
  fromRing: string;
  toRing: string;
  sourceVersion: string | null;
  targetVersion: string | null;
  status: "ready_to_promote" | "promoted" | "blocked";
  blockers: PromotionBlocker[];
  /** Healthy machines in the source ring, all platforms (what `minHealthy` reads). */
  healthy: number;
  /** The same per platform, so a platform nobody tested is visible. */
  healthyByPlatform: Record<string, number>;
  failing: number;
  minHealthy: number;
  soakedMs: number | null;
  minSoakMs: number;
};

type PromotionStage = {
  fromRing: string;
  toRing: string;
  thresholds: (policy: RolloutPolicy) => { minHealthy: number; minSoakMs: number };
};

/** DAEX's ring chain and the policy thresholds each stage reads. */
export const PROMOTION_STAGES: readonly PromotionStage[] = [
  {
    fromRing: FOUNDER_RING,
    toRing: FRIENDS_RING,
    thresholds: (policy) => ({ minHealthy: policy.founderMinHealthy, minSoakMs: policy.founderMinSoakMs }),
  },
  {
    fromRing: FRIENDS_RING,
    toRing: DEFAULT_RING_NAME,
    thresholds: (policy) => ({ minHealthy: policy.friendsMinHealthy, minSoakMs: policy.friendsMinSoakMs }),
  },
];

function highestVersion(rows: readonly RingSummary[]): string | null {
  let best: string | null = null;
  for (const row of rows) {
    if (best === null || compareUpdateVersions(row.targetVersion, best) > 0) best = row.targetVersion;
  }
  return best;
}

async function evaluateStage(
  db: D1Database,
  args: {
    appId: string;
    track: UpdateTrack;
    stage: PromotionStage;
    policy: RolloutPolicy;
    revokedList: readonly RevokedRelease[];
    apply: boolean;
    now: number;
    hooks?: UpdatesTelemetryHooks;
  },
): Promise<PromotionStageEvaluation> {
  const { appId, track, policy, now } = args;
  const { fromRing, toRing } = args.stage;
  const { minHealthy, minSoakMs } = args.stage.thresholds(policy);
  const rings = (await listUpdateRings(db, appId)).filter((row) => row.track === track);
  const source = rings.filter((row) => row.ringName === fromRing);
  const target = rings.filter((row) => row.ringName === toRing);
  const targetVersion = highestVersion(target);
  const result: PromotionStageEvaluation = {
    fromRing,
    toRing,
    sourceVersion: null,
    targetVersion,
    status: "blocked",
    blockers: [],
    healthy: 0,
    healthyByPlatform: {},
    failing: 0,
    minHealthy,
    soakedMs: null,
    minSoakMs,
  };
  if (source.length === 0) {
    result.blockers.push("source_unpinned");
    return result;
  }
  const sourceVersion = source[0]!.targetVersion;
  result.sourceVersion = sourceVersion;
  if (new Set(source.map((row) => row.targetVersion)).size > 1) result.blockers.push("mixed_versions");
  // An empty `default` ring follows the upstream feed; pinning it would move
  // every signed-out and unassigned client off that feed. The owner does that.
  if (targetVersion === null) {
    if (toRing === DEFAULT_RING_NAME) result.blockers.push("default_unpinned");
  } else if (compareUpdateVersions(sourceVersion, targetVersion) <= 0) {
    result.blockers.push("not_newer");
  }

  const [sourceHalt, targetHalt, braked, summary] = await Promise.all([
    getActiveHalt(db, { appId, track, ringName: fromRing }),
    getActiveHalt(db, { appId, track, ringName: toRing }),
    versionWasBraked(db, appId, track, sourceVersion),
    readVersionHealth(db, { appId, track, version: sourceVersion }),
  ]);
  if (sourceHalt || targetHalt) result.blockers.push("halted");
  const revoked = source.some((row) => findRevocation(args.revokedList, row.targetVersion, row.platform, {
    matchAnyPlatform: row.platform === "*",
  }));
  if (revoked) result.blockers.push("revoked");
  if (braked) result.blockers.push("auto_braked");

  result.healthy = summary.byRing[fromRing]?.healthy ?? 0;
  for (const [platform, byRing] of Object.entries(summary.byPlatformRing)) {
    const healthy = byRing[fromRing]?.healthy ?? 0;
    if (healthy > 0) result.healthyByPlatform[platform] = healthy;
  }
  // Any failing machine, in any ring, on any platform, stops the version.
  result.failing = failingOf(summary.total);
  if (result.failing > 0) result.blockers.push("failures_reported");
  if (result.healthy < minHealthy) result.blockers.push("not_enough_healthy");
  const pinnedAt = Math.max(...source.map((row) => row.updatedAt));
  result.soakedMs = Math.max(0, now - pinnedAt);
  if (result.soakedMs < minSoakMs) result.blockers.push("soaking");

  if (result.blockers.length > 0) return result;
  if (!args.apply || !policy.autoPromoteEnabled) {
    result.status = "ready_to_promote";
    return result;
  }
  // A pin or halt written since the checks above stops the copy.
  const promoted = await promoteRing(db, { appId, track, fromRing, toRing, now, expectedVersion: sourceVersion, refuseIfHalted: true });
  if (!promoted.ok) {
    result.blockers.push("promote_refused");
    return result;
  }
  result.status = "promoted";
  console.log("updates.auto_promoted", JSON.stringify({ appId, track, fromRing, toRing, version: promoted.targetVersion, healthy: result.healthy }));
  args.hooks?.onControlEvent?.(
    null,
    { action: "auto_promoted", track, ring: toRing },
    `${appId}:${track}:${fromRing}->${toRing}:${promoted.targetVersion}`,
    now,
  );
  return result;
}

/** Evaluates `founder -> friends` then `friends -> default`, reading fresh pins for each. */
export async function evaluateAutoPromotion(
  db: D1Database,
  args: { appId: string; track: UpdateTrack; apply: boolean; now: number; policy?: RolloutPolicy; hooks?: UpdatesTelemetryHooks },
): Promise<PromotionStageEvaluation[]> {
  const policy = args.policy ?? await getRolloutPolicy(db, args.appId, args.track);
  const revokedList = await listRevokedReleases(db, args.appId);
  const results: PromotionStageEvaluation[] = [];
  for (const stage of PROMOTION_STAGES) {
    // A version promoted by the first stage starts its soak in the second, so
    // one pass never carries a release from founder to default.
    results.push(await evaluateStage(db, { ...args, stage, policy, revokedList }));
  }
  return results;
}

export type RolloutEvaluation = {
  appId: string;
  track: UpdateTrack;
  dryRun: boolean;
  policy: RolloutPolicy;
  brakes: PlatformBrakeEvaluation[];
  promotions: PromotionStageEvaluation[];
};

/**
 * One pass: the brake over versions with recent failures, then promotion.
 * `dryRun` writes nothing; otherwise each part writes only when its switch is on.
 */
export async function evaluateRollouts(
  db: D1Database,
  args: { appId: string; track: UpdateTrack; dryRun: boolean; now: number; hooks?: UpdatesTelemetryHooks },
): Promise<RolloutEvaluation> {
  const { appId, track, now } = args;
  const apply = !args.dryRun;
  const policy = await getRolloutPolicy(db, appId, track);
  const versions = await listVersionsWithRecentFailures(db, { appId, track, since: now - BRAKE_SWEEP_WINDOW_MS });
  const brakes: PlatformBrakeEvaluation[] = [];
  for (const version of versions) {
    brakes.push(...await evaluateAutoBrake(db, { appId, track, version, apply, now, policy, hooks: args.hooks }));
  }
  const promotions = await evaluateAutoPromotion(db, { appId, track, apply, now, policy, hooks: args.hooks });
  return { appId, track, dryRun: args.dryRun, policy, brakes, promotions };
}

export type VersionHealthReport = VersionHealthSummary & { brakes: PlatformBrakeEvaluation[] };

/**
 * Owner health view: per version (the one asked for, or every version pinned
 * on the track), unique-machine counts, top failure reasons and brake status,
 * plus a dry-run promotion readout. Writes nothing.
 */
export async function buildHealthReport(
  db: D1Database,
  args: { appId: string; track: UpdateTrack; version: string | null; now: number },
): Promise<{ appId: string; track: UpdateTrack; policy: RolloutPolicy; versions: VersionHealthReport[]; promotions: PromotionStageEvaluation[] }> {
  const { appId, track, now } = args;
  const policy = await getRolloutPolicy(db, appId, track);
  let versions: string[];
  if (args.version) {
    versions = [args.version];
  } else {
    const pinned = new Set((await listUpdateRings(db, appId)).filter((row) => row.track === track).map((row) => row.targetVersion));
    versions = [...pinned].sort((left, right) => compareUpdateVersions(right, left));
  }
  const reports: VersionHealthReport[] = [];
  for (const version of versions) {
    const summary = await readVersionHealth(db, { appId, track, version });
    const brakes = await evaluateAutoBrake(db, { appId, track, version, apply: false, now, policy, summary });
    reports.push({ ...summary, brakes });
  }
  const promotions = await evaluateAutoPromotion(db, { appId, track, apply: false, now, policy });
  return { appId, track, policy, versions: reports, promotions };
}

/**
 * Minute-cron hook. Minute 3 of every ten: one evaluation pass per
 * `(app, track)` with a switch on (one indexed read when none is). Minute 23
 * of each hour: prunes up to 500 check-ins past the 30-day retention.
 */
export async function runUpdateRolloutCron(
  db: D1Database,
  scheduledTime: number,
  hooks?: UpdatesTelemetryHooks,
): Promise<{ evaluated: number; pruned: number }> {
  const minute = new Date(scheduledTime).getUTCMinutes();
  let evaluated = 0;
  let pruned = 0;
  if (minute % 10 === 3) {
    for (const policy of await listActiveRolloutPolicies(db)) {
      await evaluateRollouts(db, { appId: policy.appId, track: policy.track, dryRun: false, now: scheduledTime, hooks });
      evaluated += 1;
    }
  }
  if (minute === 23) pruned = await pruneHealthReports(db, scheduledTime);
  return { evaluated, pruned };
}
