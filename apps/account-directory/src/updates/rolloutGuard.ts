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
 * a new account fails. Promotion goes through `promoteRing`, which carries
 * a layer offer only onto target pins marked `auto_layer_offer`.
 */

import { compareUpdateVersions } from "../../../desktop/src/shared/updateVersions";
import { findRevocation, getActiveHalt, listRevokedReleases, revokeReleaseStatement } from "./killSwitch";
import {
  failingOf,
  getRolloutPolicy,
  listActiveRolloutPolicies,
  pruneHealthReports,
  readVersionHealth,
  type AccountCounts,
  type HealthCounts,
  type RolloutPolicy,
  type VersionHealthSummary,
} from "./healthReports";
import { emitLayerOfferChanges } from "./ringLayerOffers";
import { listUpdateRings, promoteRing, type RingSummary } from "./rolloutRings";
import {
  ALL_PLATFORMS,
  DEFAULT_APP_ID,
  DEFAULT_RING_NAME,
  type RevokedRelease,
  type UpdateTrack,
  type UpdatesTelemetryHooks,
} from "./types";

export const FOUNDER_RING = "founder";
export const FRIENDS_RING = "friends";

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
    revokeReleaseStatement(db, entry, {
      sql: `exists (
        select 1 from update_auto_brakes
         where app_id = ? and track = ? and version = ? and platform = ? and failed_count = ? and braked_at = ?
      )`,
      params: [entry.appId, entry.track, entry.version, entry.platform, entry.failing, entry.now],
    }),
  ]);
  return (claimed?.meta?.changes ?? 0) > 0;
}

/**
 * While a version stays revoked, raises the ledger to the current count
 * (keeping its reason), so lifting the revocation holds until a NEW account
 * fails rather than counting failures that arrived while it was revoked.
 */
async function syncLedgerCount(db: D1Database, entry: LedgerEntry): Promise<void> {
  // Only while still revoked: a count raised after the owner lifted it would swallow a new failure.
  await db.prepare(`
    update update_auto_brakes set failed_count = ?, total_count = ?
     where app_id = ? and track = ? and version = ? and platform = ? and failed_count < ?
       and exists (
         select 1 from revoked_releases r
          where r.app_id = update_auto_brakes.app_id and r.version = update_auto_brakes.version
            and r.platform in (update_auto_brakes.platform, '*')
       )
  `).bind(entry.failing, entry.total, entry.appId, entry.track, entry.version, entry.platform, entry.failing).run();
}

/** Reason prefixes: a revocation the brake made, and an owner's own revocation it only recorded. */
const AUTO_BRAKE_PREFIX = "auto_brake:";
const OWNER_REVOKED_PREFIX = "owner_revoked:";

/** Revocations the brake made, newest first (owner `status`); owner revocations it only recorded are left out. */
export async function listAutoBrakes(db: D1Database, appId = DEFAULT_APP_ID, limit = 20): Promise<AutoBrakeRecord[]> {
  const rows = (await db.prepare(`
    select b.app_id, b.track, b.version, b.platform, b.failed_count, b.total_count, b.reason, b.braked_at,
           exists (
             select 1 from revoked_releases r
              where r.app_id = b.app_id and r.version = b.version and r.platform in (b.platform, '*')
           ) as still_revoked
      from update_auto_brakes b
     where b.app_id = ? and b.reason like ?
     order by b.braked_at desc
     limit ?
  `).bind(appId, `${AUTO_BRAKE_PREFIX}%`, limit).all<{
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
  return `${AUTO_BRAKE_PREFIX}${failingAccounts}/${accounts}_failed_on_${platform}`;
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

/**
 * The pure decision: the status to report, and the write to make (only ever
 * non-`none` when `apply`).
 * - `trip`: claim the ledger and revoke.
 * - `record`: the owner already revoked it; record that in the ledger.
 * - `sync`: still revoked; raise the ledger to the current count.
 */
export function classifyBrake(args: {
  trips: boolean;
  revocation: RevokedRelease | null;
  ledgerCount: number | undefined;
  failingAccounts: number;
  pinned: boolean;
  apply: boolean;
}): { status: BrakeStatus; write: "none" | "trip" | "record" | "sync" } {
  const { trips, revocation, ledgerCount, apply } = args;
  if (ledgerCount !== undefined && revocation) {
    return { status: "braked", write: apply && args.failingAccounts > ledgerCount ? "sync" : "none" };
  }
  if (!trips) return { status: "ok", write: "none" };
  if (revocation) return { status: "already_revoked", write: apply ? "record" : "none" };
  if (ledgerCount !== undefined && args.failingAccounts <= ledgerCount) return { status: "held_by_owner", write: "none" };
  if (!args.pinned) return { status: "unpinned", write: "none" };
  return apply ? { status: "tripped", write: "trip" } : { status: "would_trip", write: "none" };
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
    /** Versions pinned on the track (`pinnedVersions`), when the caller already read them. */
    pinned?: readonly string[];
    hooks?: UpdatesTelemetryHooks;
  },
): Promise<PlatformBrakeEvaluation[]> {
  const { appId, track, version, now } = args;
  const policy = args.policy ?? await getRolloutPolicy(db, appId, track);
  const summary = args.summary ?? await readVersionHealth(db, { appId, track, version });
  const platforms = Object.keys(summary.byPlatform).filter((platform) => !args.platform || platform === args.platform).sort();
  if (platforms.length === 0) return [];
  const [revokedList, ledger, pinned] = await Promise.all([
    listRevokedReleases(db, appId),
    readBrakeLedger(db, appId, track, version),
    args.pinned ?? pinnedVersions(db, appId, track),
  ]);
  const apply = args.apply && policy.autoBrakeEnabled;

  const evaluations: PlatformBrakeEvaluation[] = [];
  for (const platform of platforms) {
    const counts: HealthCounts = summary.byPlatform[platform]!;
    const accounts = summary.accountsByPlatform[platform] ?? { accounts: 0, failingAccounts: 0 };
    const layerAccounts = summary.layerAccountsByPlatform[platform] ?? { accounts: 0, failingAccounts: 0 };
    const founder = summary.byPlatformRing[platform]?.[FOUNDER_RING];
    const founderFailing = founder ? failingOf(founder) : 0;
    const revocation = findRevocation(revokedList, version, platform);
    // Fast-layer check-ins alone also trip it, so healthy full updates of the
    // same release never mask a layer-only failure at a partial rollout. The
    // ledger keeps counting every failing account (it only ever grows).
    const allTrips = brakeTrips(policy, accounts, founderFailing);
    const layerTrips = !allTrips && brakeTrips(policy, layerAccounts, 0);
    const trips = allTrips || layerTrips;
    const shown = layerTrips ? layerAccounts : accounts;
    const reason = autoBrakeReason(shown.failingAccounts, shown.accounts, platform);
    const { status, write } = classifyBrake({
      trips,
      revocation,
      ledgerCount: ledger.get(platform),
      failingAccounts: accounts.failingAccounts,
      pinned: pinned.includes(version),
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
    if (write === "record") await ledgerClaimStatement(db, { ...entry, reason: `${OWNER_REVOKED_PREFIX}${reason}` }).run();
    if (write === "sync") await syncLedgerCount(db, entry);
    if (write !== "trip") {
      evaluations.push({ ...base, status, reason: status === "ok" ? null : (revocation?.reason ?? reason) });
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
  | "platform_mismatch"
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
  const allSource = rings.filter((row) => row.ringName === fromRing);
  const target = rings.filter((row) => row.ringName === toRing);
  const targetPlatforms = new Set(target.map((row) => row.platform));
  // `default` keeps the platforms it pins: a platform it leaves to the
  // upstream feed is not moved off it by a promotion. A `*` pin covers all.
  const keepsAll = toRing !== DEFAULT_RING_NAME || targetPlatforms.has(ALL_PLATFORMS);
  const source = keepsAll ? allSource : allSource.filter((row) => targetPlatforms.has(row.platform));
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
  if (allSource.length === 0) {
    result.blockers.push("source_unpinned");
    return result;
  }
  if (source.length === 0) {
    // `default` pins nothing, or only platforms the source does not pin (e.g. the source pins only `*`).
    result.blockers.push(target.length === 0 ? "default_unpinned" : "platform_mismatch");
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
  // A ring left half on the old version would block its own next stage
  // (`mixed_versions`): the source must pin every platform the target pins.
  const sourcePlatforms = new Set(source.map((row) => row.platform));
  if (toRing !== DEFAULT_RING_NAME && target.some((row) => !sourcePlatforms.has(row.platform))) {
    result.blockers.push("platform_mismatch");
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
  // `promoteRing` re-reads the pins and halts just before its write: a pin or
  // halt written since the checks above stops the copy (a halt landing in
  // the last moment still blocks serving).
  const promoted = await promoteRing(db, {
    appId,
    track,
    fromRing,
    toRing,
    platforms: [...sourcePlatforms],
    now,
    expectedVersion: sourceVersion,
    refuseIfHalted: true,
  });
  if (!promoted.ok) {
    result.blockers.push("promote_refused");
    return result;
  }
  result.status = "promoted";
  console.log("updates.auto_promoted", JSON.stringify({
    appId,
    track,
    fromRing,
    toRing,
    version: promoted.targetVersion,
    healthy: result.healthy,
    // Pins that took the source's fast-layer offer (target pins marked auto).
    layerOffers: promoted.promoted.filter((pin) => pin.hasLayerOffer).length,
  }));
  args.hooks?.onControlEvent?.(
    null,
    { action: "auto_promoted", track, ring: toRing },
    `${appId}:${track}:${fromRing}->${toRing}:${promoted.targetVersion}`,
    now,
  );
  // Like a manual promotion: each pin that took the source's fast-layer offer.
  emitLayerOfferChanges(
    args.hooks,
    "layer_offer_set",
    { appId, track, ringName: toRing },
    promoted.promoted
      .filter((pin) => pin.hasLayerOffer)
      .map((pin) => ({ appId, track, ringName: toRing, platform: pin.platform, version: pin.layerOfferVersion })),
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

/** Every full-update and layer-offer version pinned on the track, newest first. */
async function pinnedVersions(db: D1Database, appId: string, track: UpdateTrack): Promise<string[]> {
  const pinned = new Set<string>();
  for (const row of await listUpdateRings(db, appId)) {
    if (row.track !== track) continue;
    pinned.add(row.targetVersion);
    if (row.layerOfferVersion) pinned.add(row.layerOfferVersion);
  }
  return [...pinned].sort((left, right) => compareUpdateVersions(right, left));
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
 * One pass: the brake over every version pinned on the track (the only ones
 * it may revoke), then promotion.
 * `dryRun` writes nothing; otherwise each part writes only when its switch is on.
 */
export async function evaluateRollouts(
  db: D1Database,
  args: { appId: string; track: UpdateTrack; dryRun: boolean; now: number; hooks?: UpdatesTelemetryHooks },
): Promise<RolloutEvaluation> {
  const { appId, track, now } = args;
  const apply = !args.dryRun;
  const policy = await getRolloutPolicy(db, appId, track);
  const pinned = await pinnedVersions(db, appId, track);
  const brakes: PlatformBrakeEvaluation[] = [];
  for (const version of pinned) {
    brakes.push(...await evaluateAutoBrake(db, { appId, track, version, apply, now, policy, pinned, hooks: args.hooks }));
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
  const pinned = await pinnedVersions(db, appId, track);
  const versions = args.version ? [args.version] : pinned;
  const reports: VersionHealthReport[] = [];
  for (const version of versions) {
    const summary = await readVersionHealth(db, { appId, track, version });
    const brakes = await evaluateAutoBrake(db, { appId, track, version, apply: false, now, policy, summary, pinned });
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
