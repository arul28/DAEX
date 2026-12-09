/**
 * App-agnostic staged rollout ring store, canonical account track store, and
 * per-account target resolution engine.
 *
 * All per-account queries read directly from D1 without isolate-level caching
 * so ring assignments, promotions, track switches, and kill switches take
 * effect immediately and never bleed across accounts.
 */

import { findRevocation, getActiveHalt, listRevokedReleases } from "./killSwitch";
import {
  ALL_PLATFORMS,
  DEFAULT_APP_ID,
  DEFAULT_RING_NAME,
  MAX_MANIFEST_BYTES,
  MAX_NOTE_CHARS,
  boundedText,
  normalizeAppId,
  normalizePlatform,
  normalizeRingName,
  normalizeTrack,
  normalizeVersion,
  type AccountRingAssignment,
  type AccountTrackRecord,
  type EffectiveAccountTrack,
  type PinnedTagRecord,
  type PinnedTagsSummary,
  type RevokedRelease,
  type RolloutHalt,
  type UpdateRingRow,
  type UpdateTrack,
} from "./types";

/**
 * Fallback window for legacy accounts that have never written a row in
 * `account_update_tracks` yet: matches `TRACK_SEEN_MS` in `cloud/updates.ts`.
 */
export const LEGACY_HEARTBEAT_TRACK_WINDOW_MS = 30 * 24 * 60 * 60_000;

export type PinPlatformInput = {
  platform: string;
  manifestYml?: string | null;
  manifestJson?: string | Record<string, unknown> | null;
};

export type RingSummary = {
  appId: string;
  track: UpdateTrack;
  ringName: string;
  platform: string;
  targetVersion: string;
  hasManifestYml: boolean;
  hasManifestJson: boolean;
  updatedAt: number;
};

export type RingResolution =
  | {
    kind: "halted";
    requestedRing: string;
    resolvedRing: string;
    halt: RolloutHalt;
    revokedList: RevokedRelease[];
  }
  | {
    kind: "revoked";
    requestedRing: string;
    resolvedRing: string;
    row: UpdateRingRow;
    revocation: RevokedRelease;
    revokedList: RevokedRelease[];
  }
  | {
    kind: "ring";
    requestedRing: string;
    resolvedRing: string;
    row: UpdateRingRow;
    revokedList: RevokedRelease[];
  }
  | {
    kind: "fallback_upstream";
    requestedRing: string;
    resolvedRing: string;
    revokedList: RevokedRelease[];
  };

export async function getAccountRing(
  db: D1Database,
  userId: string,
  appId = DEFAULT_APP_ID,
): Promise<string> {
  const normalizedApp = normalizeAppId(appId) ?? DEFAULT_APP_ID;
  const row = await db.prepare(
    "select ring_name from account_update_rings where app_id = ? and user_id = ?",
  ).bind(normalizedApp, userId).first<{ ring_name: string }>();
  return row?.ring_name ? (normalizeRingName(row.ring_name) ?? DEFAULT_RING_NAME) : DEFAULT_RING_NAME;
}

export async function assignAccountToRing(
  db: D1Database,
  args: {
    appId?: string;
    userId: string;
    ringName: string;
    note?: string | null;
    now?: number;
  },
): Promise<AccountRingAssignment> {
  const appId = normalizeAppId(args.appId) ?? DEFAULT_APP_ID;
  const ringName = normalizeRingName(args.ringName);
  if (!ringName) throw new Error(`Invalid ring name: ${args.ringName}`);
  const userId = args.userId.trim();
  if (!userId) throw new Error("userId is required");
  const note = boundedText(args.note, MAX_NOTE_CHARS);
  const now = args.now ?? Date.now();
  await db.prepare(`
    insert into account_update_rings (app_id, user_id, ring_name, assigned_at, note)
    values (?, ?, ?, ?, ?)
    on conflict(app_id, user_id) do update set
      ring_name = excluded.ring_name,
      assigned_at = excluded.assigned_at,
      note = excluded.note
  `).bind(appId, userId, ringName, now, note).run();
  return { appId, userId, ringName, assignedAt: now, note };
}

export async function removeAccountFromRing(
  db: D1Database,
  args: { appId?: string; userId: string },
): Promise<{ removed: number }> {
  const appId = normalizeAppId(args.appId) ?? DEFAULT_APP_ID;
  const result = await db.prepare(
    "delete from account_update_rings where app_id = ? and user_id = ?",
  ).bind(appId, args.userId.trim()).run();
  return { removed: result.meta?.changes ?? 0 };
}

export async function listAccountRingAssignments(
  db: D1Database,
  appId = DEFAULT_APP_ID,
  ringName?: string,
): Promise<AccountRingAssignment[]> {
  const normalizedApp = normalizeAppId(appId) ?? DEFAULT_APP_ID;
  const normalizedRing = ringName ? normalizeRingName(ringName) : null;
  const query = normalizedRing
    ? db.prepare(`
        select app_id, user_id, ring_name, assigned_at, note
          from account_update_rings
         where app_id = ? and ring_name = ?
         order by assigned_at desc, user_id asc
      `).bind(normalizedApp, normalizedRing)
    : db.prepare(`
        select app_id, user_id, ring_name, assigned_at, note
          from account_update_rings
         where app_id = ?
         order by ring_name asc, assigned_at desc, user_id asc
      `).bind(normalizedApp);
  const rows = await query.all<{
    app_id: string;
    user_id: string;
    ring_name: string;
    assigned_at: number;
    note: string | null;
  }>();
  return (rows.results ?? []).map((row) => ({
    appId: row.app_id,
    userId: row.user_id,
    ringName: row.ring_name,
    assignedAt: row.assigned_at,
    note: row.note ?? null,
  }));
}

export async function getAccountUpdateTrack(
  db: D1Database,
  userId: string,
): Promise<AccountTrackRecord | null> {
  const row = await db.prepare(
    "select user_id, track, updated_at from account_update_tracks where user_id = ?",
  ).bind(userId).first<{ user_id: string; track: string; updated_at: number }>();
  const track = normalizeTrack(row?.track);
  if (!row || !track) return null;
  return { userId: row.user_id, track, updatedAt: row.updated_at };
}

export async function setAccountUpdateTrack(
  db: D1Database,
  userId: string,
  track: UpdateTrack,
  now = Date.now(),
): Promise<AccountTrackRecord> {
  const normalized = normalizeTrack(track);
  if (!normalized) throw new Error(`Invalid update track: ${String(track)}`);
  await db.prepare(`
    insert into account_update_tracks (user_id, track, updated_at)
    values (?, ?, ?)
    on conflict(user_id) do update set
      track = excluded.track,
      updated_at = excluded.updated_at
  `).bind(userId, normalized, now).run();
  return { userId, track: normalized, updatedAt: now };
}

/**
 * Resolves the canonical account-wide update track (`'stable' | 'beta'`).
 *
 * 1. Reads `account_update_tracks` first (authoritative once ever written).
 * 2. Falls back to the 30-day `machines.update_track = 'beta'` heartbeat check
 *    so existing Beta accounts stay on Beta seamlessly during migration.
 * 3. Defaults to `'stable'` otherwise.
 */
export async function resolveEffectiveAccountTrack(
  db: D1Database,
  userId: string,
  now = Date.now(),
): Promise<EffectiveAccountTrack> {
  const explicit = await getAccountUpdateTrack(db, userId);
  if (explicit) {
    return { track: explicit.track, source: "account", updatedAt: explicit.updatedAt };
  }
  const legacyBeta = await db.prepare(
    "select 1 as found from machines where user_id = ? and update_track = 'beta' and last_seen_at >= ? limit 1",
  ).bind(userId, now - LEGACY_HEARTBEAT_TRACK_WINDOW_MS).first<{ found: number }>();
  if (legacyBeta != null) {
    return { track: "beta", source: "heartbeat_fallback", updatedAt: null };
  }
  return { track: "stable", source: "default", updatedAt: null };
}

function serializeManifestJson(value: string | Record<string, unknown> | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const text = typeof value === "string" ? value.trim() : JSON.stringify(value);
  if (!text) return null;
  if (text.length > MAX_MANIFEST_BYTES) throw new Error("manifest_json exceeds size limit");
  // Validate JSON syntax before storing so malformed manifests never enter D1.
  JSON.parse(text);
  return text;
}

function validateManifestYml(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (!value.trim()) return null;
  if (value.length > MAX_MANIFEST_BYTES) throw new Error("manifest_yml exceeds size limit");
  return value;
}

export async function pinRingReleaseBatch(
  db: D1Database,
  args: {
    appId?: string;
    track: UpdateTrack;
    ringName: string;
    targetVersion: string;
    platforms: readonly PinPlatformInput[];
    now?: number;
  },
): Promise<RingSummary[]> {
  const appId = normalizeAppId(args.appId) ?? DEFAULT_APP_ID;
  const track = normalizeTrack(args.track);
  if (!track) throw new Error(`Invalid track: ${String(args.track)}`);
  const ringName = normalizeRingName(args.ringName);
  if (!ringName) throw new Error(`Invalid ring name: ${args.ringName}`);
  const targetVersion = normalizeVersion(args.targetVersion);
  if (!targetVersion) throw new Error(`Invalid version: ${args.targetVersion}`);
  if (!args.platforms.length) throw new Error("At least one platform entry is required");
  const now = args.now ?? Date.now();

  const statements: D1PreparedStatement[] = [];
  const summaries: RingSummary[] = [];
  for (const entry of args.platforms) {
    const platform = normalizePlatform(entry.platform, ALL_PLATFORMS);
    if (!platform) throw new Error(`Invalid platform: ${entry.platform}`);
    const manifestYml = validateManifestYml(entry.manifestYml);
    const manifestJson = serializeManifestJson(entry.manifestJson);
    statements.push(db.prepare(`
      insert into update_rings (app_id, track, ring_name, platform, target_version, manifest_yml, manifest_json, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(app_id, track, ring_name, platform) do update set
        target_version = excluded.target_version,
        manifest_yml = excluded.manifest_yml,
        manifest_json = excluded.manifest_json,
        updated_at = excluded.updated_at
    `).bind(appId, track, ringName, platform, targetVersion, manifestYml, manifestJson, now));
    summaries.push({
      appId,
      track,
      ringName,
      platform,
      targetVersion,
      hasManifestYml: manifestYml !== null,
      hasManifestJson: manifestJson !== null,
      updatedAt: now,
    });
  }
  await db.batch(statements);
  return summaries;
}

export async function unpinRingRelease(
  db: D1Database,
  args: {
    appId?: string;
    track: UpdateTrack;
    ringName: string;
    platform?: string | null;
  },
): Promise<{ removed: number }> {
  const appId = normalizeAppId(args.appId) ?? DEFAULT_APP_ID;
  const track = normalizeTrack(args.track);
  if (!track) throw new Error(`Invalid track: ${String(args.track)}`);
  const ringName = normalizeRingName(args.ringName);
  if (!ringName) throw new Error(`Invalid ring name: ${args.ringName}`);
  const platform = args.platform ? normalizePlatform(args.platform) : null;
  const result = platform
    ? await db.prepare(
        "delete from update_rings where app_id = ? and track = ? and ring_name = ? and platform = ?",
      ).bind(appId, track, ringName, platform).run()
    : await db.prepare(
        "delete from update_rings where app_id = ? and track = ? and ring_name = ?",
      ).bind(appId, track, ringName).run();
  return { removed: result.meta?.changes ?? 0 };
}

export type PromoteRingResult =
  | { ok: true; promoted: RingSummary[]; targetVersion: string }
  | { ok: false; code: "source_ring_empty" | "release_revoked"; message: string; version?: string; reason?: string | null };

/**
 * Atomically promotes every pinned platform manifest from `fromRing` to
 * `toRing` in a single D1 batch. Refuses to promote a version that is
 * currently revoked on any of the promoted platforms.
 */
export async function promoteRing(
  db: D1Database,
  args: {
    appId?: string;
    track: UpdateTrack;
    fromRing: string;
    toRing: string;
    platforms?: readonly string[];
    now?: number;
  },
): Promise<PromoteRingResult> {
  const appId = normalizeAppId(args.appId) ?? DEFAULT_APP_ID;
  const track = normalizeTrack(args.track);
  if (!track) throw new Error(`Invalid track: ${String(args.track)}`);
  const fromRing = normalizeRingName(args.fromRing);
  const toRing = normalizeRingName(args.toRing);
  if (!fromRing || !toRing) throw new Error("Valid fromRing and toRing are required");
  if (fromRing === toRing) throw new Error("fromRing and toRing must differ");
  const now = args.now ?? Date.now();

  const sourceRows = (await db.prepare(`
    select app_id, track, ring_name, platform, target_version, manifest_yml, manifest_json, updated_at
      from update_rings
     where app_id = ? and track = ? and ring_name = ?
     order by platform asc
  `).bind(appId, track, fromRing).all<UpdateRingRow>()).results ?? [];

  const filterSet = args.platforms?.length
    ? new Set(args.platforms.map((p) => normalizePlatform(p)).filter((p): p is string => p !== null))
    : null;
  const selected = filterSet ? sourceRows.filter((row) => filterSet.has(row.platform)) : sourceRows;
  if (selected.length === 0) {
    return {
      ok: false,
      code: "source_ring_empty",
      message: `No pinned releases found for (${appId}, ${track}, ${fromRing}).`,
    };
  }

  const revokedList = await listRevokedReleases(db, appId);
  for (const row of selected) {
    const rev = findRevocation(revokedList, row.target_version, row.platform);
    if (rev) {
      return {
        ok: false,
        code: "release_revoked",
        version: row.target_version,
        reason: rev.reason,
        message: `Refusing to promote revoked version ${row.target_version} (${rev.platform}): ${rev.reason ?? "revoked"}`,
      };
    }
  }

  const statements: D1PreparedStatement[] = [];
  const promoted: RingSummary[] = [];
  for (const row of selected) {
    statements.push(db.prepare(`
      insert into update_rings (app_id, track, ring_name, platform, target_version, manifest_yml, manifest_json, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(app_id, track, ring_name, platform) do update set
        target_version = excluded.target_version,
        manifest_yml = excluded.manifest_yml,
        manifest_json = excluded.manifest_json,
        updated_at = excluded.updated_at
    `).bind(appId, track, toRing, row.platform, row.target_version, row.manifest_yml, row.manifest_json, now));
    promoted.push({
      appId,
      track,
      ringName: toRing,
      platform: row.platform,
      targetVersion: row.target_version,
      hasManifestYml: row.manifest_yml !== null,
      hasManifestJson: row.manifest_json !== null,
      updatedAt: now,
    });
  }
  await db.batch(statements);
  return { ok: true, promoted, targetVersion: selected[0]!.target_version };
}

export async function listUpdateRings(
  db: D1Database,
  appId = DEFAULT_APP_ID,
  filters: { track?: UpdateTrack; ringName?: string } = {},
): Promise<RingSummary[]> {
  const normalizedApp = normalizeAppId(appId) ?? DEFAULT_APP_ID;
  const clauses = ["app_id = ?"];
  const params: unknown[] = [normalizedApp];
  if (filters.track) {
    clauses.push("track = ?");
    params.push(filters.track);
  }
  if (filters.ringName) {
    const normalizedRing = normalizeRingName(filters.ringName);
    if (normalizedRing) {
      clauses.push("ring_name = ?");
      params.push(normalizedRing);
    }
  }
  const rows = await db.prepare(`
    select app_id, track, ring_name, platform, target_version,
           (manifest_yml is not null) as has_yml,
           (manifest_json is not null) as has_json,
           updated_at
      from update_rings
     where ${clauses.join(" and ")}
     order by track asc, ring_name asc, platform asc
  `).bind(...params).all<{
    app_id: string;
    track: UpdateTrack;
    ring_name: string;
    platform: string;
    target_version: string;
    has_yml: number;
    has_json: number;
    updated_at: number;
  }>();
  return (rows.results ?? []).map((row) => ({
    appId: row.app_id,
    track: row.track,
    ringName: row.ring_name,
    platform: row.platform,
    targetVersion: row.target_version,
    hasManifestYml: Boolean(row.has_yml),
    hasManifestJson: Boolean(row.has_json),
    updatedAt: row.updated_at,
  }));
}

/**
 * Returns every release version and `v<version>` tag currently pinned in
 * `update_rings`, so CI pruning (`prune.mjs`) never deletes a release an
 * active rollout ring still depends on.
 */
export async function listPinnedTags(
  db: D1Database,
  appId = DEFAULT_APP_ID,
): Promise<PinnedTagsSummary> {
  const normalizedApp = appId === "*" ? "*" : (normalizeAppId(appId) ?? DEFAULT_APP_ID);
  const query = normalizedApp === "*"
    ? db.prepare(`
        select app_id, track, ring_name, platform, target_version, updated_at
          from update_rings
         order by app_id asc, track asc, ring_name asc, platform asc
      `)
    : db.prepare(`
        select app_id, track, ring_name, platform, target_version, updated_at
          from update_rings
         where app_id = ?
         order by track asc, ring_name asc, platform asc
      `).bind(normalizedApp);
  const rows = (await query.all<{
    app_id: string;
    track: UpdateTrack;
    ring_name: string;
    platform: string;
    target_version: string;
    updated_at: number;
  }>()).results ?? [];

  const pins: PinnedTagRecord[] = [];
  const versionSet = new Set<string>();
  for (const row of rows) {
    const version = normalizeVersion(row.target_version) ?? row.target_version;
    versionSet.add(version);
    pins.push({
      appId: row.app_id,
      track: row.track,
      ringName: row.ring_name,
      platform: row.platform,
      targetVersion: version,
      tag: `v${version}`,
      updatedAt: row.updated_at,
    });
  }
  const versions = [...versionSet].sort();
  return {
    appId: normalizedApp,
    versions,
    tags: versions.map((v) => `v${v}`),
    pins,
  };
}

async function readRingRow(
  db: D1Database,
  appId: string,
  track: UpdateTrack,
  ringName: string,
  platform: string,
): Promise<UpdateRingRow | null> {
  if (platform !== ALL_PLATFORMS) {
    const exact = await db.prepare(`
      select app_id, track, ring_name, platform, target_version, manifest_yml, manifest_json, updated_at
        from update_rings
       where app_id = ? and track = ? and ring_name = ? and platform = ?
    `).bind(appId, track, ringName, platform).first<UpdateRingRow>();
    if (exact) return exact;
    return null;
  }
  // Platform-neutral lookup (`*` / `release-manifest.json` / `beta.json` / `/releases/latest`):
  // prefer the canonical `*` row, else fall back to any platform row in this ring (preferring one with manifest_json).
  const rows = (await db.prepare(`
    select app_id, track, ring_name, platform, target_version, manifest_yml, manifest_json, updated_at
      from update_rings
     where app_id = ? and track = ? and ring_name = ?
     order by
       case when platform = '*' then 0 else 1 end asc,
       case when manifest_json is not null then 0 else 1 end asc,
       updated_at desc
     limit 1
  `).bind(appId, track, ringName).all<UpdateRingRow>()).results ?? [];
  return rows[0] ?? null;
}

/**
 * Resolves the effective release row, halt state, and revocation state for
 * `(appId, track, ringName, platform)`.
 *
 * - Halts on `ringName` (or `*`) block immediately before any fallback.
 * - If `ringName !== 'default'` has no pinned row, falls back to `'default'`
 *   (and checks `'default'`'s halt before serving `'default'`'s row).
 * - Revoked versions are never returned as servable; they return `kind: 'revoked'`.
 * - If no D1 row exists in either `ringName` or `'default'`, returns
 *   `kind: 'fallback_upstream'` alongside `revokedList` so the caller can check
 *   the upstream fallback version against `revokedList` too.
 */
export async function resolveRingEntry(
  db: D1Database,
  args: {
    appId?: string;
    track: UpdateTrack;
    ringName: string;
    platform?: string;
  },
): Promise<RingResolution> {
  const appId = normalizeAppId(args.appId) ?? DEFAULT_APP_ID;
  const platform = normalizePlatform(args.platform, ALL_PLATFORMS) ?? ALL_PLATFORMS;
  const requestedRing = normalizeRingName(args.ringName) ?? DEFAULT_RING_NAME;

  const [directHalt, revokedList] = await Promise.all([
    getActiveHalt(db, { appId, track: args.track, ringName: requestedRing }),
    listRevokedReleases(db, appId, platform),
  ]);
  if (directHalt) {
    return { kind: "halted", requestedRing, resolvedRing: requestedRing, halt: directHalt, revokedList };
  }

  let resolvedRing = requestedRing;
  let row = await readRingRow(db, appId, args.track, requestedRing, platform);
  if (!row && requestedRing !== DEFAULT_RING_NAME) {
    resolvedRing = DEFAULT_RING_NAME;
    const defaultHalt = await getActiveHalt(db, { appId, track: args.track, ringName: DEFAULT_RING_NAME });
    if (defaultHalt) {
      return { kind: "halted", requestedRing, resolvedRing: DEFAULT_RING_NAME, halt: defaultHalt, revokedList };
    }
    row = await readRingRow(db, appId, args.track, DEFAULT_RING_NAME, platform);
  }

  if (!row) {
    return { kind: "fallback_upstream", requestedRing, resolvedRing: DEFAULT_RING_NAME, revokedList };
  }

  const revocation = findRevocation(revokedList, row.target_version, platform);
  if (revocation) {
    return { kind: "revoked", requestedRing, resolvedRing, row, revocation, revokedList };
  }

  return { kind: "ring", requestedRing, resolvedRing, row, revokedList };
}

/** Purges an erased user's update ring assignment and track row (`accountErasure.ts`). */
export async function deleteAccountUpdateState(db: D1Database, userId: string): Promise<void> {
  await db.batch([
    db.prepare("delete from account_update_rings where user_id = ?").bind(userId),
    db.prepare("delete from account_update_tracks where user_id = ?").bind(userId),
  ]);
}
