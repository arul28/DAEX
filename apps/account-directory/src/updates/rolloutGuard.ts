/**
 * App-agnostic auto-brake (circuit breaker) and staged auto-promotion
 * (`founder -> friends -> default`) over update health check-ins.
 *
 * Safe by default: with no `update_rollout_policies` row both are observe-only.
 * The brake then reports `would_trip` and promotion `ready_to_promote`;
 * nothing is revoked or moved until the owner turns a switch on.
 *
 * The brake revokes the failing version on the failing platform only
 * (`revoked_releases`), with a deterministic reason, and writes a ledger row
 * (`update_auto_brakes`) so a revocation the owner removed is not written
 * again unless a new machine fails. Promotion goes through `promoteRing`,
 * which never carries a layer offer to the target ring.
 */

import { compareUpdateVersions } from "../../../desktop/src/shared/updateVersions";
import { findRevocation, getActiveHalt, listRevokedReleases, revokeRelease } from "./killSwitch";
import {
  failingOf,
  getRolloutPolicy,
  listActiveRolloutPolicies,
  listVersionsWithRecentFailures,
  pruneHealthReports,
  readVersionHealthRows,
  summarizeVersionHealth,
  type HealthCounts,
  type RolloutPolicy,
  type VersionHealthSummary,
} from "./healthReports";
import { listUpdateRings, promoteRing, type RingSummary } from "./rolloutRings";
import {
  DEFAULT_RING_NAME,
  type RevokedRelease,
  type UpdateTrack,
  type UpdatesTelemetryHooks,
} from "./types";

export const FOUNDER_RING = "founder";
export const FRIENDS_RING = "friends";

/** The brake sweep reads versions with a failure reported in this window. */
const BRAKE_SWEEP_WINDOW_MS = 7 * 24 * 60 * 60_000;

function logLine(event: string, meta: Record<string, unknown>): void {
  console.log(JSON.stringify({ svc: "updates", kind: event, ...meta }));
}

// ---------------------------------------------------------------------------
// Auto-brake
// ---------------------------------------------------------------------------

export type BrakeStatus =
  /** Below the thresholds. */
  | "ok"
  /** Over the thresholds, observe-only (or dry run): nothing written. */
  | "would_trip"
  /** Over the thresholds and revoked just now. */
  | "tripped"
  /** Revoked earlier by the brake and still revoked. */
  | "braked"
  /** Over the thresholds but already revoked by the owner. */
  | "already_revoked"
  /** The owner removed the brake's revocation and no new machine has failed since. */
  | "held_by_owner";

export type PlatformBrakeEvaluation = {
  version: string;
  platform: string;
  status: BrakeStatus;
  failing: number;
  machines: number;
  founderFailing: number;
  reason: string | null;
};

export function autoBrakeReason(failing: number, machines: number, platform: string): string {
  return `auto_brake:${failing}/${machines}_failed_on_${platform}`;
}

/** Whether `counts` (one version, one platform, every ring) trips the brake. */
export function brakeTrips(policy: RolloutPolicy, counts: HealthCounts, founderFailing: number): boolean {
  if (policy.brakeFounderSingleFailure && founderFailing > 0) return true;
  const failing = failingOf(counts);
  return failing >= policy.brakeMinFailures && counts.machines > 0 && failing / counts.machines >= policy.brakeFailureRate;
}

type LedgerRow = { platform: string; failed_count: number };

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
  const summary = args.summary ?? summarizeVersionHealth(version, await readVersionHealthRows(db, { appId, track, version }));
  const platforms = Object.keys(summary.byPlatform).filter((platform) => !args.platform || platform === args.platform).sort();
  if (platforms.length === 0) return [];
  const [revokedList, ledgerRows] = await Promise.all([
    listRevokedReleases(db, appId),
    db.prepare("select platform, failed_count from update_auto_brakes where app_id = ? and track = ? and version = ?")
      .bind(appId, track, version).all<LedgerRow>().then((rows) => rows.results ?? []),
  ]);
  const ledger = new Map(ledgerRows.map((row) => [row.platform, Number(row.failed_count)]));
  const apply = args.apply && policy.autoBrakeEnabled;

  const evaluations: PlatformBrakeEvaluation[] = [];
  for (const platform of platforms) {
    const counts = summary.byPlatform[platform]!;
    const failing = failingOf(counts);
    const founder = summary.byPlatformRing[platform]?.[FOUNDER_RING];
    const founderFailing = founder ? failingOf(founder) : 0;
    const base = { version, platform, failing, machines: counts.machines, founderFailing };
    const revocation = findRevocation(revokedList, version, platform);
    const braked = ledger.get(platform);
    if (braked !== undefined && revocation) {
      evaluations.push({ ...base, status: "braked", reason: revocation.reason });
      continue;
    }
    if (!brakeTrips(policy, counts, founderFailing)) {
      evaluations.push({ ...base, status: "ok", reason: null });
      continue;
    }
    if (revocation) {
      evaluations.push({ ...base, status: "already_revoked", reason: revocation.reason });
      continue;
    }
    if (braked !== undefined && failing <= braked) {
      evaluations.push({ ...base, status: "held_by_owner", reason: null });
      continue;
    }
    const reason = autoBrakeReason(failing, counts.machines, platform);
    if (!apply) {
      evaluations.push({ ...base, status: "would_trip", reason });
      continue;
    }
    // The ledger write decides: of two failing check-ins racing, only the one
    // that moved the ledger revokes and reports.
    const claimed = await db.prepare(`
      insert into update_auto_brakes (app_id, track, version, platform, failed_count, total_count, reason, braked_at)
      values (?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(app_id, track, version, platform) do update set
        failed_count = excluded.failed_count,
        total_count = excluded.total_count,
        reason = excluded.reason,
        braked_at = excluded.braked_at
       where excluded.failed_count > update_auto_brakes.failed_count
    `).bind(appId, track, version, platform, failing, counts.machines, reason, now).run();
    if ((claimed.meta?.changes ?? 0) === 0) {
      evaluations.push({ ...base, status: "braked", reason });
      continue;
    }
    await revokeRelease(db, { appId, version, platform, reason, now });
    // A Sentry warning through the host (which logs it too); a plain log line without one.
    const meta = { appId, track, version, platform, failing, machines: counts.machines, founderFailing };
    if (args.hooks?.onFailure) args.hooks.onFailure("updates.auto_brake_triggered", meta);
    else logLine("updates.auto_brake_triggered", meta);
    args.hooks?.onControlEvent?.(
      null,
      { action: "auto_brake_triggered", track, platform, reason: "auto_brake" },
      `${appId}:${track}:${version}:${platform}:${failing}`,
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
  healthy: number;
  failing: number;
  minHealthy: number;
  soakedMs: number | null;
  minSoakMs: number;
};

export const PROMOTION_STAGES: readonly { fromRing: string; toRing: string }[] = [
  { fromRing: FOUNDER_RING, toRing: FRIENDS_RING },
  { fromRing: FRIENDS_RING, toRing: DEFAULT_RING_NAME },
];

function stageThresholds(policy: RolloutPolicy, fromRing: string): { minHealthy: number; minSoakMs: number } {
  return fromRing === FOUNDER_RING
    ? { minHealthy: policy.founderMinHealthy, minSoakMs: policy.founderMinSoakMs }
    : { minHealthy: policy.friendsMinHealthy, minSoakMs: policy.friendsMinSoakMs };
}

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
    stage: { fromRing: string; toRing: string };
    policy: RolloutPolicy;
    revokedList: readonly RevokedRelease[];
    apply: boolean;
    now: number;
    hooks?: UpdatesTelemetryHooks;
  },
): Promise<PromotionStageEvaluation> {
  const { appId, track, policy, now } = args;
  const { fromRing, toRing } = args.stage;
  const { minHealthy, minSoakMs } = stageThresholds(policy, fromRing);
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
    failing: 0,
    minHealthy,
    soakedMs: null,
    minSoakMs,
  };
  if (source.length === 0) {
    result.blockers.push("source_unpinned");
    return result;
  }
  const sourceVersions = new Set(source.map((row) => row.targetVersion));
  const sourceVersion = source[0]!.targetVersion;
  result.sourceVersion = sourceVersion;
  if (sourceVersions.size > 1) result.blockers.push("mixed_versions");
  // An empty `default` ring follows the upstream feed; pinning it would move
  // every signed-out and unassigned client off that feed. The owner does that.
  if (targetVersion === null) {
    if (toRing === DEFAULT_RING_NAME) result.blockers.push("default_unpinned");
  } else if (compareUpdateVersions(sourceVersion, targetVersion) <= 0) {
    result.blockers.push("not_newer");
  }

  const [sourceHalt, targetHalt, braked, rows] = await Promise.all([
    getActiveHalt(db, { appId, track, ringName: fromRing }),
    getActiveHalt(db, { appId, track, ringName: toRing }),
    db.prepare("select 1 as found from update_auto_brakes where app_id = ? and track = ? and version = ? limit 1")
      .bind(appId, track, sourceVersion).first<{ found: number }>(),
    readVersionHealthRows(db, { appId, track, version: sourceVersion }),
  ]);
  if (sourceHalt || targetHalt) result.blockers.push("halted");
  const revoked = source.some((row) => findRevocation(args.revokedList, row.targetVersion, row.platform, {
    matchAnyPlatform: row.platform === "*",
  }));
  if (revoked) result.blockers.push("revoked");
  if (braked) result.blockers.push("auto_braked");

  const summary = summarizeVersionHealth(sourceVersion, rows);
  result.healthy = summary.byRing[fromRing]?.healthy ?? 0;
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
  const promoted = await promoteRing(db, { appId, track, fromRing, toRing, now });
  if (!promoted.ok) {
    result.blockers.push("promote_refused");
    return result;
  }
  result.status = "promoted";
  logLine("updates.auto_promoted", { appId, track, fromRing, toRing, version: promoted.targetVersion, healthy: result.healthy });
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
    const summary = summarizeVersionHealth(version, await readVersionHealthRows(db, { appId, track, version }));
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
