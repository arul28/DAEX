/**
 * Instant kill switch and release revocation store (app-agnostic).
 *
 * Reads directly from D1 with zero isolate caching so halting a rollout or
 * revoking a broken version takes effect immediately on the next client poll.
 */

import {
  ALL_PLATFORMS,
  ALL_RINGS,
  ALL_TRACKS,
  DEFAULT_APP_ID,
  MAX_REASON_CHARS,
  RingValidationError,
  boundedText,
  normalizeAppId,
  normalizeHaltRingScope,
  normalizeHaltTrackScope,
  normalizePlatform,
  normalizeVersion,
  type HaltTrackScope,
  type RevokedRelease,
  type RolloutHalt,
  type UpdateTrack,
} from "./types";

type RevokedRow = {
  app_id: string;
  version: string;
  platform: string;
  reason: string | null;
  revoked_at: number;
};

type HaltRow = {
  app_id: string;
  track: HaltTrackScope;
  ring_name: string;
  halted: number;
  reason: string | null;
  updated_at: number;
};

function mapRevokedRow(row: RevokedRow): RevokedRelease {
  return {
    appId: row.app_id,
    version: row.version,
    platform: row.platform,
    reason: row.reason ?? null,
    revokedAt: row.revoked_at,
  };
}

function mapHaltRow(row: HaltRow): RolloutHalt {
  return {
    appId: row.app_id,
    track: row.track,
    ringName: row.ring_name,
    halted: Number(row.halted) === 1,
    reason: row.reason ?? null,
    updatedAt: row.updated_at,
  };
}

export async function revokeRelease(
  db: D1Database,
  args: {
    appId?: string;
    version: string;
    platform?: string;
    reason?: string | null;
    now?: number;
  },
): Promise<RevokedRelease> {
  const appId = normalizeAppId(args.appId) ?? DEFAULT_APP_ID;
  const version = normalizeVersion(args.version);
  if (!version) throw new RingValidationError(`Invalid version: ${args.version}`);
  const platform = normalizePlatform(args.platform, ALL_PLATFORMS);
  if (!platform) throw new RingValidationError(`Invalid platform: ${args.platform}`);
  const reason = boundedText(args.reason, MAX_REASON_CHARS);
  const now = args.now ?? Date.now();
  await revokeReleaseStatement(db, { appId, version, platform, reason, now }).run();
  return { appId, version, platform, reason, revokedAt: now };
}

/**
 * The revocation upsert for already-normalized values. `guard` (an SQL
 * condition and its parameters) writes it only when the condition holds, so a
 * caller can put it in one batch with the write it depends on.
 */
export function revokeReleaseStatement(
  db: D1Database,
  row: { appId: string; version: string; platform: string; reason: string | null; now: number },
  guard?: { sql: string; params: readonly unknown[] },
): D1PreparedStatement {
  const values = guard ? `select ?, ?, ?, ?, ? where ${guard.sql}` : "values (?, ?, ?, ?, ?)";
  return db.prepare(`
    insert into revoked_releases (app_id, version, platform, reason, revoked_at)
    ${values}
    on conflict(app_id, version, platform) do update set
      reason = excluded.reason,
      revoked_at = excluded.revoked_at
  `).bind(row.appId, row.version, row.platform, row.reason, row.now, ...(guard?.params ?? []));
}

export async function unrevokeRelease(
  db: D1Database,
  args: {
    appId?: string;
    version: string;
    platform?: string;
  },
): Promise<{ removed: number }> {
  const appId = normalizeAppId(args.appId) ?? DEFAULT_APP_ID;
  const version = normalizeVersion(args.version);
  if (!version) throw new RingValidationError(`Invalid version: ${args.version}`);
  const platform = normalizePlatform(args.platform, ALL_PLATFORMS);
  if (!platform) throw new RingValidationError(`Invalid platform: ${args.platform}`);
  const result = await db.prepare(
    "delete from revoked_releases where app_id = ? and version = ? and platform = ?",
  ).bind(appId, version, platform).run();
  return { removed: result.meta?.changes ?? 0 };
}

export async function listRevokedReleases(
  db: D1Database,
  appId = DEFAULT_APP_ID,
  platform?: string,
): Promise<RevokedRelease[]> {
  const normalizedApp = normalizeAppId(appId) ?? DEFAULT_APP_ID;
  const normalizedPlatform = platform ? normalizePlatform(platform, ALL_PLATFORMS) : null;
  if (normalizedPlatform && normalizedPlatform !== ALL_PLATFORMS) {
    const rows = await db.prepare(`
      select app_id, version, platform, reason, revoked_at
        from revoked_releases
       where app_id = ? and platform in ('*', ?)
       order by revoked_at desc, version asc
    `).bind(normalizedApp, normalizedPlatform).all<RevokedRow>();
    return (rows.results ?? []).map(mapRevokedRow);
  }
  const rows = await db.prepare(`
    select app_id, version, platform, reason, revoked_at
      from revoked_releases
     where app_id = ?
     order by revoked_at desc, version asc
  `).bind(normalizedApp).all<RevokedRow>();
  return (rows.results ?? []).map(mapRevokedRow);
}

/**
 * Finds an active revocation matching `version` for `platform`.
 *
 * - A `platform = '*'` revocation matches every platform (including `'*'` queries).
 * - A platform-specific revocation (e.g. `'win32'`) matches that platform.
 * - When `matchAnyPlatform` is true (conservative mode for callers that did not
 *   pass a concrete platform, such as legacy `/releases/latest` or `/client/minimum`
 *   reads), ANY platform's revocation matches so no OS is forced into a build
 *   revoked for that OS.
 */
export function findRevocation(
  revokedList: readonly RevokedRelease[],
  version: string | null | undefined,
  platform = ALL_PLATFORMS,
  options: { matchAnyPlatform?: boolean } = {},
): RevokedRelease | null {
  const normalizedVersion = normalizeVersion(version);
  if (!normalizedVersion) return null;
  const normalizedPlatform = normalizePlatform(platform, ALL_PLATFORMS) ?? ALL_PLATFORMS;
  let fallbackMatch: RevokedRelease | null = null;
  for (const entry of revokedList) {
    if (entry.version !== normalizedVersion) continue;
    if (normalizedPlatform !== ALL_PLATFORMS && entry.platform === normalizedPlatform) return entry;
    if (entry.platform === ALL_PLATFORMS) fallbackMatch = entry;
    else if (options.matchAnyPlatform && !fallbackMatch) fallbackMatch = entry;
  }
  return fallbackMatch;
}

export async function setRolloutHalt(
  db: D1Database,
  args: {
    appId?: string;
    track?: HaltTrackScope;
    ringName?: string;
    halted: boolean;
    reason?: string | null;
    now?: number;
  },
): Promise<RolloutHalt> {
  const appId = normalizeAppId(args.appId) ?? DEFAULT_APP_ID;
  const track = normalizeHaltTrackScope(args.track, ALL_TRACKS);
  if (!track) throw new RingValidationError(`Invalid track scope: ${String(args.track)}`);
  const ringName = normalizeHaltRingScope(args.ringName, ALL_RINGS);
  if (!ringName) throw new RingValidationError(`Invalid ring scope: ${String(args.ringName)}`);
  const halted = args.halted === true;
  const reason = halted ? boundedText(args.reason, MAX_REASON_CHARS) : null;
  const now = args.now ?? Date.now();
  await db.prepare(`
    insert into rollout_halts (app_id, track, ring_name, halted, reason, updated_at)
    values (?, ?, ?, ?, ?, ?)
    on conflict(app_id, track, ring_name) do update set
      halted = excluded.halted,
      reason = excluded.reason,
      updated_at = excluded.updated_at
  `).bind(appId, track, ringName, halted ? 1 : 0, reason, now).run();
  return { appId, track, ringName, halted, reason, updatedAt: now };
}

/**
 * Returns the most specific active halt covering `(appId, track, ringName)`,
 * or null if rollouts are open. Specificity order:
 *   1. (track, ringName)
 *   2. (track, '*')
 *   3. ('*', ringName)
 *   4. ('*', '*')
 */
export async function getActiveHalt(
  db: D1Database,
  args: { appId?: string; track: UpdateTrack; ringName: string },
): Promise<RolloutHalt | null> {
  const appId = normalizeAppId(args.appId) ?? DEFAULT_APP_ID;
  const rows = await db.prepare(`
    select app_id, track, ring_name, halted, reason, updated_at
      from rollout_halts
     where app_id = ?
       and halted = 1
       and track in (?, '*')
       and ring_name in (?, '*')
  `).bind(appId, args.track, args.ringName).all<HaltRow>();
  const matches = rows.results ?? [];
  const specificity = (row: HaltRow): number => {
    const exactTrack = row.track === args.track ? 2 : 0;
    const exactRing = row.ring_name === args.ringName ? 1 : 0;
    return exactTrack + exactRing;
  };
  matches.sort((left, right) => specificity(right) - specificity(left) || right.updated_at - left.updated_at);
  const [best] = matches;
  return best ? mapHaltRow(best) : null;
}

export async function listRolloutHalts(
  db: D1Database,
  appId = DEFAULT_APP_ID,
): Promise<RolloutHalt[]> {
  const normalizedApp = normalizeAppId(appId) ?? DEFAULT_APP_ID;
  const rows = await db.prepare(`
    select app_id, track, ring_name, halted, reason, updated_at
      from rollout_halts
     where app_id = ?
     order by updated_at desc, track asc, ring_name asc
  `).bind(normalizedApp).all<HaltRow>();
  return (rows.results ?? []).map(mapHaltRow);
}
