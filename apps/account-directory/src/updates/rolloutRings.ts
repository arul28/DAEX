/**
 * App-agnostic staged rollout ring store, canonical account track store, and
 * per-account target resolution engine.
 *
 * All per-account queries read directly from D1 without isolate-level caching
 * so ring assignments, promotions, track switches, and kill switches take
 * effect immediately and never bleed across accounts.
 *
 * Carries zero DAEX-specific tables (`machines` fallback is injected by the
 * host via `fallbackTrack`).
 */

import { compareUpdateVersions } from "../../../desktop/src/shared/updateVersions";
import { findRevocation, getActiveHalt, listRevokedReleases } from "./killSwitch";
import {
  ALL_PLATFORMS,
  DEFAULT_APP_ID,
  DEFAULT_RING_NAME,
  MAX_MANIFEST_BYTES,
  MAX_NOTE_CHARS,
  RingValidationError,
  absolutizeElectronBuilderYml,
  boundedText,
  extractVersionFromJson,
  extractVersionFromYml,
  normalizeAppId,
  normalizeLayerOffer,
  normalizePlatform,
  normalizeRingName,
  normalizeTrack,
  normalizeVersion,
  type AccountRingAssignment,
  type LayerOffer,
  type AccountTrackRecord,
  type EffectiveAccountTrack,
  type PinnedTagRecord,
  type PinnedTagsSummary,
  type RevokedRelease,
  type RolloutHalt,
  type UpdateRingRow,
  type UpdateTrack,
} from "./types";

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
  hasLayerOffer: boolean;
  layerOfferVersion: string | null;
  autoLayerOffer: boolean;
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
    /** True when a platform-neutral `lowest_version` lookup saw only platform-specific pins (no `*` row), so unpinned platforms still fall through to upstream. */
    partialCoverage?: boolean;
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
  if (!ringName) throw new RingValidationError(`Invalid ring name: ${args.ringName}`);
  const userId = args.userId.trim();
  if (!userId) throw new RingValidationError("userId is required");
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
): Promise<AccountRingAssignment[]> {
  const normalizedApp = normalizeAppId(appId) ?? DEFAULT_APP_ID;
  const rows = await db.prepare(`
    select app_id, user_id, ring_name, assigned_at, note
      from account_update_rings
     where app_id = ?
     order by ring_name asc, assigned_at desc, user_id asc
  `).bind(normalizedApp).all<{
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
  if (!normalized) throw new RingValidationError(`Invalid update track: ${String(track)}`);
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
 * 2. If absent and the host supplied `fallbackTrack` (e.g., DAEX's 30-day
 *    machine heartbeat fallback), calls it so legacy Beta accounts stay on
 *    Beta seamlessly during migration.
 * 3. Defaults to `'stable'` otherwise.
 */
export async function resolveEffectiveAccountTrack(
  db: D1Database,
  userId: string,
  options: { fallbackTrack?: () => Promise<UpdateTrack | null> } = {},
): Promise<EffectiveAccountTrack> {
  const explicit = await getAccountUpdateTrack(db, userId);
  if (explicit) {
    return { track: explicit.track, source: "account", updatedAt: explicit.updatedAt };
  }
  const fallback = options.fallbackTrack ? await options.fallbackTrack() : null;
  if (fallback === "beta") {
    return { track: "beta", source: "heartbeat_fallback", updatedAt: null };
  }
  return { track: "stable", source: "default", updatedAt: null };
}

function serializeManifestJson(value: string | Record<string, unknown> | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const text = typeof value === "string" ? value.trim() : JSON.stringify(value);
  if (!text) return null;
  if (text.length > MAX_MANIFEST_BYTES) throw new RingValidationError("manifest_json exceeds size limit");
  try {
    JSON.parse(text);
  } catch {
    throw new RingValidationError("manifest_json is not valid JSON");
  }
  return text;
}

function validateManifestYml(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (!value.trim()) return null;
  if (value.length > MAX_MANIFEST_BYTES) throw new RingValidationError("manifest_yml exceeds size limit");
  return value;
}

type ValidPinEntry = { platform: string; manifestYml: string | null; manifestJson: string | null };

/**
 * Normalizes and checks each platform's manifests for a pin of
 * `targetVersion`: a known platform, at least one manifest, both naming the
 * pinned version, and YAML installer URLs that are absolute.
 */
function validatePinEntries(targetVersion: string, platforms: readonly PinPlatformInput[]): ValidPinEntry[] {
  return platforms.map((entry) => {
    const platform = normalizePlatform(entry.platform, ALL_PLATFORMS);
    if (!platform) throw new RingValidationError(`Invalid platform: ${entry.platform}`);
    const manifestYml = validateManifestYml(entry.manifestYml);
    const manifestJson = serializeManifestJson(entry.manifestJson);
    if (manifestYml === null && manifestJson === null) {
      throw new RingValidationError(`Platform '${platform}' must include manifestYml or manifestJson.`);
    }
    if (manifestYml !== null) {
      const ymlVersion = extractVersionFromYml(manifestYml);
      if (ymlVersion && ymlVersion !== targetVersion) {
        throw new RingValidationError(
          `manifestYml version (${ymlVersion}) does not match targetVersion (${targetVersion}) for platform '${platform}'.`,
        );
      }
      const urlCheck = absolutizeElectronBuilderYml(manifestYml, null);
      if (!urlCheck.ok) {
        throw new RingValidationError(
          `manifestYml for platform '${platform}' must use absolute installer URLs: ${urlCheck.reason}`,
        );
      }
    }
    if (manifestJson !== null) {
      const jsonVersion = extractVersionFromJson(manifestJson);
      if (jsonVersion && jsonVersion !== targetVersion) {
        throw new RingValidationError(
          `manifestJson version (${jsonVersion}) does not match targetVersion (${targetVersion}) for platform '${platform}'.`,
        );
      }
    }
    return { platform, manifestYml, manifestJson };
  });
}

function upsertRingStatement(
  db: D1Database,
  row: {
    appId: string;
    track: UpdateTrack;
    ringName: string;
    platform: string;
    targetVersion: string;
    manifestYml: string | null;
    manifestJson: string | null;
    /** Replaces the pin's layer offer: a re-pin or a promotion never carries an older offer along. */
    layerOffer: LayerOffer | null;
    now: number;
  },
): { statement: D1PreparedStatement; summary: RingSummary } {
  const statement = db.prepare(`
    insert into update_rings (app_id, track, ring_name, platform, target_version, manifest_yml, manifest_json, layer_offer_json, updated_at)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict(app_id, track, ring_name, platform) do update set
      target_version = excluded.target_version,
      manifest_yml = excluded.manifest_yml,
      manifest_json = excluded.manifest_json,
      layer_offer_json = excluded.layer_offer_json,
      updated_at = excluded.updated_at
  `).bind(
    row.appId,
    row.track,
    row.ringName,
    row.platform,
    row.targetVersion,
    row.manifestYml,
    row.manifestJson,
    row.layerOffer ? JSON.stringify(row.layerOffer) : null,
    row.now,
  );
  return {
    statement,
    summary: {
      appId: row.appId,
      track: row.track,
      ringName: row.ringName,
      platform: row.platform,
      targetVersion: row.targetVersion,
      hasManifestYml: row.manifestYml !== null,
      hasManifestJson: row.manifestJson !== null,
      hasLayerOffer: row.layerOffer !== null,
      layerOfferVersion: row.layerOffer?.version ?? null,
      autoLayerOffer: false,
      updatedAt: row.now,
    },
  };
}

export async function pinRingReleaseBatch(
  db: D1Database,
  args: {
    appId?: string;
    track: UpdateTrack;
    ringName: string;
    targetVersion: string;
    platforms: readonly PinPlatformInput[];
    /** Optional layer offer for every pinned platform (refused on `default`). */
    layerOffer?: unknown;
    now?: number;
  },
): Promise<RingSummary[]> {
  const appId = normalizeAppId(args.appId) ?? DEFAULT_APP_ID;
  const track = normalizeTrack(args.track);
  if (!track) throw new RingValidationError(`Invalid track: ${String(args.track)}`);
  const ringName = normalizeRingName(args.ringName);
  if (!ringName) throw new RingValidationError(`Invalid ring name: ${args.ringName}`);
  const targetVersion = normalizeVersion(args.targetVersion);
  if (!targetVersion) throw new RingValidationError(`Invalid version: ${args.targetVersion}`);
  if (!args.platforms.length) throw new RingValidationError("At least one platform entry is required");
  const now = args.now ?? Date.now();
  let layerOffer: LayerOffer | null = null;
  if (args.layerOffer !== undefined && args.layerOffer !== null) {
    if (ringName === DEFAULT_RING_NAME) throw new RingValidationError("Layer offers are ring-only; the default ring never gets one.");
    layerOffer = normalizeLayerOffer(args.layerOffer, now);
  }

  const statements: D1PreparedStatement[] = [];
  const summaries: RingSummary[] = [];
  for (const { platform, manifestYml, manifestJson } of validatePinEntries(targetVersion, args.platforms)) {
    const built = upsertRingStatement(db, {
      appId,
      track,
      ringName,
      platform,
      targetVersion,
      manifestYml,
      manifestJson,
      layerOffer,
      now,
    });
    statements.push(built.statement);
    summaries.push(built.summary);
  }
  await db.batch(statements);
  return withStoredAutoMarks(db, summaries);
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
  if (!track) throw new RingValidationError(`Invalid track: ${String(args.track)}`);
  const ringName = normalizeRingName(args.ringName);
  if (!ringName) throw new RingValidationError(`Invalid ring name: ${args.ringName}`);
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
  if (!track) throw new RingValidationError(`Invalid track: ${String(args.track)}`);
  const fromRing = normalizeRingName(args.fromRing);
  const toRing = normalizeRingName(args.toRing);
  if (!fromRing || !toRing) throw new RingValidationError("Valid fromRing and toRing are required");
  if (fromRing === toRing) throw new RingValidationError("fromRing and toRing must differ");
  const now = args.now ?? Date.now();

  let filterSet: Set<string> | null = null;
  if (args.platforms !== undefined) {
    filterSet = new Set();
    for (const rawPlatform of args.platforms) {
      const normalized = normalizePlatform(rawPlatform, "");
      if (!normalized) throw new RingValidationError(`Invalid platform: ${rawPlatform}`);
      filterSet.add(normalized);
    }
    if (filterSet.size === 0) throw new RingValidationError("platforms filter cannot be empty");
  }

  const sourceRows = (await db.prepare(`
    select app_id, track, ring_name, platform, target_version, manifest_yml, manifest_json, layer_offer_json, auto_layer_offer, updated_at
      from update_rings
     where app_id = ? and track = ? and ring_name = ?
     order by platform asc
  `).bind(appId, track, fromRing).all<UpdateRingRow>()).results ?? [];

  const selected = filterSet ? sourceRows.filter((row) => filterSet.has(row.platform)) : sourceRows;
  const [firstSelected] = selected;
  if (!firstSelected) {
    return {
      ok: false,
      code: "source_ring_empty",
      message: `No pinned releases found for (${appId}, ${track}, ${fromRing}).`,
    };
  }

  const revokedList = await listRevokedReleases(db, appId);
  for (const row of selected) {
    const rev = findRevocation(revokedList, row.target_version, row.platform, {
      matchAnyPlatform: row.platform === ALL_PLATFORMS,
    });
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
    const built = upsertRingStatement(db, {
      appId,
      track,
      ringName: toRing,
      platform: row.platform,
      targetVersion: row.target_version,
      manifestYml: row.manifest_yml,
      manifestJson: row.manifest_json,
      layerOffer: null,
      now,
    });
    statements.push(built.statement);
    promoted.push(built.summary);
  }
  await db.batch(statements);
  return { ok: true, promoted: await withStoredAutoMarks(db, promoted), targetVersion: firstSelected.target_version };
}

export async function listUpdateRings(
  db: D1Database,
  appId = DEFAULT_APP_ID,
): Promise<RingSummary[]> {
  const normalizedApp = normalizeAppId(appId) ?? DEFAULT_APP_ID;
  const rows = await db.prepare(`
    select app_id, track, ring_name, platform, target_version,
           (manifest_yml is not null) as has_yml,
           (manifest_json is not null) as has_json,
           layer_offer_json,
           auto_layer_offer,
           updated_at
      from update_rings
     where app_id = ?
     order by track asc, ring_name asc, platform asc
  `).bind(normalizedApp).all<{
    app_id: string;
    track: UpdateTrack;
    ring_name: string;
    platform: string;
    target_version: string;
    has_yml: number;
    has_json: number;
    layer_offer_json: string | null;
    auto_layer_offer: number | null;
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
    hasLayerOffer: row.layer_offer_json != null,
    layerOfferVersion: storedOfferVersion(row.layer_offer_json),
    autoLayerOffer: row.auto_layer_offer === 1,
    updatedAt: row.updated_at,
  }));
}

function storedOfferVersion(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { version?: unknown };
    return normalizeVersion(parsed.version);
  } catch {
    return null;
  }
}

/** Pure helper deriving deduplicated pinned versions and `v<version>` tags from ring rows. */
export function summarizePinnedVersions(
  rows: readonly (Pick<RingSummary, "targetVersion"> & { layerOfferVersion?: string | null })[],
): { versions: string[]; tags: string[] } {
  const versionSet = new Set<string>();
  for (const row of rows) {
    versionSet.add(normalizeVersion(row.targetVersion) ?? row.targetVersion);
    // A release whose signed layers a ring is offered must stay downloadable too.
    if (row.layerOfferVersion) versionSet.add(row.layerOfferVersion);
  }
  const versions = [...versionSet].sort();
  return { versions, tags: versions.map((v) => `v${v}`) };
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
        select app_id, track, ring_name, platform, target_version, layer_offer_json, updated_at
          from update_rings
         order by app_id asc, track asc, ring_name asc, platform asc
      `)
    : db.prepare(`
        select app_id, track, ring_name, platform, target_version, layer_offer_json, updated_at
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
    layer_offer_json: string | null;
    updated_at: number;
  }>()).results ?? [];

  const pins: PinnedTagRecord[] = rows.map((row) => {
    const version = normalizeVersion(row.target_version) ?? row.target_version;
    return {
      appId: row.app_id,
      track: row.track,
      ringName: row.ring_name,
      platform: row.platform,
      targetVersion: version,
      tag: `v${version}`,
      layerOfferVersion: storedOfferVersion(row.layer_offer_json),
      updatedAt: row.updated_at,
    };
  });
  const { versions, tags } = summarizePinnedVersions(pins);
  return { appId: normalizedApp, versions, tags, pins };
}

export type LayerOfferChange = {
  appId: string;
  track: UpdateTrack;
  ringName: string;
  platform: string;
  version: string | null;
};

/**
 * Sets (or with `offer: null` clears) the layer offer of existing ring pins:
 * one platform, or every platform of the ring when `platform` is omitted.
 * `onlyIfAuto` limits the change to pins marked `auto_layer_offer`; `auto`
 * sets or clears that mark. Refuses the `default` ring. A layer offer rides
 * on a pin, so a ring with no pin for the platform is an error (except for
 * `onlyIfAuto`, which then changes nothing).
 */
export async function setRingLayerOffer(
  db: D1Database,
  args: {
    appId?: string;
    track: UpdateTrack;
    ringName: string;
    platform?: string | null;
    offer: unknown;
    auto?: boolean;
    onlyIfAuto?: boolean;
    now?: number;
  },
): Promise<{ changed: LayerOfferChange[] }> {
  const appId = normalizeAppId(args.appId) ?? DEFAULT_APP_ID;
  const track = normalizeTrack(args.track);
  if (!track) throw new RingValidationError(`Invalid track: ${String(args.track)}`);
  const ringName = normalizeRingName(args.ringName);
  if (!ringName) throw new RingValidationError(`Invalid ring name: ${args.ringName}`);
  if (ringName === DEFAULT_RING_NAME) throw new RingValidationError("Layer offers are ring-only; the default ring never gets one.");
  const hasPlatform = args.platform !== undefined && args.platform !== null && args.platform !== "";
  const platform = hasPlatform ? normalizePlatform(args.platform) : null;
  if (hasPlatform && !platform) throw new RingValidationError(`Invalid platform: ${String(args.platform)}`);
  const now = args.now ?? Date.now();
  const offer = args.offer === null ? null : normalizeLayerOffer(args.offer, now);

  const query = platform
    ? db.prepare(`
        select platform, auto_layer_offer from update_rings
         where app_id = ? and track = ? and ring_name = ? and platform = ?
      `).bind(appId, track, ringName, platform)
    : db.prepare(`
        select platform, auto_layer_offer from update_rings
         where app_id = ? and track = ? and ring_name = ?
         order by platform asc
      `).bind(appId, track, ringName);
  const rows = (await query.all<{ platform: string; auto_layer_offer: number | null }>()).results ?? [];
  if (rows.length === 0 && !args.onlyIfAuto) {
    throw new RingValidationError(
      `No release is pinned for (${appId}, ${track}, ${ringName}${platform ? `, ${platform}` : ""}); pin one first.`,
    );
  }
  const selected = args.onlyIfAuto ? rows.filter((row) => row.auto_layer_offer === 1) : rows;
  if (selected.length === 0) return { changed: [] };
  const offerJson = offer ? JSON.stringify(offer) : null;
  // The auto condition and the kept mark live in the UPDATE itself: an owner
  // who clears the mark between the read above and this write wins.
  // An automatic offer also never replaces a newer one: a late job of an older
  // release finds a higher stored seq and changes nothing.
  const auto = args.auto === undefined ? null : (args.auto ? 1 : 0);
  const autoGuard = args.onlyIfAuto && offer
    ? " and auto_layer_offer = 1 and coalesce(json_extract(layer_offer_json, '$.seq'), 0) < ?"
    : "";
  const results = await db.batch(selected.map((row) => db.prepare(`
    update update_rings
       set layer_offer_json = ?, auto_layer_offer = coalesce(?, auto_layer_offer)
     where app_id = ? and track = ? and ring_name = ? and platform = ?${autoGuard}
  `).bind(offerJson, auto, appId, track, ringName, row.platform, ...(autoGuard ? [offer!.seq] : []))));
  return {
    changed: selected
      .filter((_row, index) => (results[index]?.meta?.changes ?? 0) > 0)
      .map((row) => ({ appId, track, ringName, platform: row.platform, version: offer?.version ?? null })),
  };
}

/** Platforms whose pins carry fast signed layers; their pins follow the release only when marked auto. */
const LAYER_OFFER_PLATFORMS: ReadonlySet<string> = new Set(["darwin", "win32"]);
const AUTO_RING_SYNC_ATTEMPTS = 3;

export type AutoRingSyncResult = {
  /** Pins whose full-update manifests moved to `targetVersion`. */
  pinned: Array<{ appId: string; track: UpdateTrack; ringName: string; platform: string; fromVersion: string; version: string }>;
  /** Pins whose automatic layer offer moved to the release's offer. */
  changed: LayerOfferChange[];
};

/**
 * What the release pipeline runs for each new build: moves a ring that the
 * owner marked for automatic layer offers to the release, in one batch, so a
 * machine that has to take the full update (its shell no longer matches the
 * layer) gets the same release, not the build the ring was pinned to first.
 *
 * - Refuses `default`; a ring with no pin marked `auto_layer_offer` is left
 *   exactly as it is.
 * - Moves only pins that already exist. A darwin or win32 pin moves only when
 *   it is marked auto itself; a `*` or Linux pin (no layers) moves with the
 *   ring's mark.
 * - Never moves a pin backwards: a pin moves only from an older version, and
 *   only if it still holds the version read (a late job of an older release
 *   changes nothing). The layer offer keeps its own seq guard.
 * - Keeps every pin's `auto_layer_offer` mark; the offer of a pin not marked
 *   auto is left alone.
 */
export async function syncAutoRingRelease(
  db: D1Database,
  args: {
    appId?: string;
    track: UpdateTrack;
    ringName: string;
    targetVersion: string;
    platforms: readonly PinPlatformInput[];
    offer: unknown;
    now?: number;
  },
): Promise<AutoRingSyncResult> {
  const appId = normalizeAppId(args.appId) ?? DEFAULT_APP_ID;
  const track = normalizeTrack(args.track);
  if (!track) throw new RingValidationError(`Invalid track: ${String(args.track)}`);
  const ringName = normalizeRingName(args.ringName);
  if (!ringName) throw new RingValidationError(`Invalid ring name: ${args.ringName}`);
  if (ringName === DEFAULT_RING_NAME) throw new RingValidationError("Automatic ring sync is ring-only; the default ring never moves on its own.");
  const targetVersion = normalizeVersion(args.targetVersion);
  if (!targetVersion) throw new RingValidationError(`Invalid version: ${args.targetVersion}`);
  if (!args.platforms.length) throw new RingValidationError("At least one platform entry is required");
  const now = args.now ?? Date.now();
  const offer = normalizeLayerOffer(args.offer, now);
  if (offer.version !== targetVersion) {
    throw new RingValidationError(`layerOffer version (${offer.version}) does not match targetVersion (${targetVersion}).`);
  }
  const entries = new Map(validatePinEntries(targetVersion, args.platforms).map((entry) => [entry.platform, entry]));
  const offerJson = JSON.stringify(offer);
  const ringIsAuto = `exists (
    select 1 from update_rings marked
     where marked.app_id = update_rings.app_id and marked.track = update_rings.track
       and marked.ring_name = update_rings.ring_name and marked.auto_layer_offer = 1
  )`;

  const pinned: AutoRingSyncResult["pinned"] = [];
  const changed = new Map<string, LayerOfferChange>();
  for (let attempt = 0; attempt < AUTO_RING_SYNC_ATTEMPTS; attempt += 1) {
    const rows = (await db.prepare(`
      select platform, target_version, auto_layer_offer from update_rings
       where app_id = ? and track = ? and ring_name = ?
       order by platform asc
    `).bind(appId, track, ringName).all<{ platform: string; target_version: string; auto_layer_offer: number | null }>()).results ?? [];
    const autoRows = rows.filter((row) => row.auto_layer_offer === 1);
    if (autoRows.length === 0) break;
    const behind = rows.filter((row) => {
      if (!entries.has(row.platform)) return false;
      if (LAYER_OFFER_PLATFORMS.has(row.platform) && row.auto_layer_offer !== 1) return false;
      return compareUpdateVersions(targetVersion, row.target_version) > 0;
    });
    const pinStatements = behind.map((row) => {
      const entry = entries.get(row.platform)!;
      const ownMark = LAYER_OFFER_PLATFORMS.has(row.platform) ? " and auto_layer_offer = 1" : "";
      return db.prepare(`
        update update_rings
           set target_version = ?, manifest_yml = ?, manifest_json = ?, updated_at = ?
         where app_id = ? and track = ? and ring_name = ? and platform = ?
           and target_version = ?${ownMark} and ${ringIsAuto}
      `).bind(targetVersion, entry.manifestYml, entry.manifestJson, now, appId, track, ringName, row.platform, row.target_version);
    });
    const offerStatements = autoRows.map((row) => db.prepare(`
      update update_rings
         set layer_offer_json = ?
       where app_id = ? and track = ? and ring_name = ? and platform = ?
         and auto_layer_offer = 1 and coalesce(json_extract(layer_offer_json, '$.seq'), 0) < ?
    `).bind(offerJson, appId, track, ringName, row.platform, offer.seq));
    const results = await db.batch([...pinStatements, ...offerStatements]);
    let lostRace = false;
    behind.forEach((row, index) => {
      if ((results[index]?.meta?.changes ?? 0) > 0) {
        pinned.push({ appId, track, ringName, platform: row.platform, fromVersion: row.target_version, version: targetVersion });
      } else {
        lostRace = true;
      }
    });
    autoRows.forEach((row, index) => {
      if ((results[pinStatements.length + index]?.meta?.changes ?? 0) > 0) {
        changed.set(row.platform, { appId, track, ringName, platform: row.platform, version: offer.version });
      }
    });
    // A pin that changed under this job is read again: a newer release that
    // got there first now holds it and is left alone; an older one is passed.
    if (!lostRace) break;
  }
  return { pinned, changed: [...changed.values()] };
}

/** Fills `autoLayerOffer` from the stored marks: an upsert keeps an existing pin's mark. */
async function withStoredAutoMarks(db: D1Database, summaries: RingSummary[]): Promise<RingSummary[]> {
  const [first] = summaries;
  if (!first) return summaries;
  const rows = (await db.prepare(`
    select platform, auto_layer_offer from update_rings
     where app_id = ? and track = ? and ring_name = ?
  `).bind(first.appId, first.track, first.ringName).all<{ platform: string; auto_layer_offer: number | null }>()).results ?? [];
  const marks = new Map(rows.map((row) => [row.platform, row.auto_layer_offer === 1]));
  return summaries.map((summary) => ({ ...summary, autoLayerOffer: marks.get(summary.platform) ?? false }));
}

export type NeutralPlatformStrategy = "wildcard_only" | "lowest_version";

async function readAllRingRows(
  db: D1Database,
  appId: string,
  track: UpdateTrack,
  ringName: string,
): Promise<UpdateRingRow[]> {
  return (await db.prepare(`
    select app_id, track, ring_name, platform, target_version, manifest_yml, manifest_json, layer_offer_json, auto_layer_offer, updated_at
      from update_rings
     where app_id = ? and track = ? and ring_name = ?
  `).bind(appId, track, ringName).all<UpdateRingRow>()).results ?? [];
}

function lowestVersionRow(rows: readonly UpdateRingRow[]): UpdateRingRow | null {
  if (rows.length === 0) return null;
  let lowest = rows[0]!;
  for (let i = 1; i < rows.length; i += 1) {
    const candidate = rows[i]!;
    if (compareUpdateVersions(candidate.target_version, lowest.target_version) < 0) {
      lowest = candidate;
    }
  }
  return lowest;
}

async function readRingRow(
  db: D1Database,
  appId: string,
  track: UpdateTrack,
  ringName: string,
  platform: string,
): Promise<UpdateRingRow | null> {
  if (platform !== ALL_PLATFORMS) {
    // Prefer an exact platform pin, then fall back to a wildcard `*` pin inside
    // the SAME ring before ever falling through to `'default'` or upstream.
    const rows = (await db.prepare(`
      select app_id, track, ring_name, platform, target_version, manifest_yml, manifest_json, layer_offer_json, auto_layer_offer, updated_at
        from update_rings
       where app_id = ? and track = ? and ring_name = ? and platform in (?, '*')
       order by case when platform = ? then 0 else 1 end asc
       limit 1
    `).bind(appId, track, ringName, platform, platform).all<UpdateRingRow>()).results ?? [];
    return rows[0] ?? null;
  }
  // Platform-neutral wildcard-only lookup (`*` / `release-manifest.json` / `beta.json`):
  // match ONLY an explicit wildcard `*` row so a single-platform pin is never
  // advertised as a cross-platform manifest body to other OSes.
  const rows = (await db.prepare(`
    select app_id, track, ring_name, platform, target_version, manifest_yml, manifest_json, layer_offer_json, auto_layer_offer, updated_at
      from update_rings
     where app_id = ? and track = ? and ring_name = ? and platform = '*'
     limit 1
  `).bind(appId, track, ringName).all<UpdateRingRow>()).results ?? [];
  return rows[0] ?? null;
}

type RingLookupState =
  | { kind: "halted"; requestedRing: string; resolvedRing: string; halt: RolloutHalt }
  | { kind: "row"; requestedRing: string; resolvedRing: string; row: UpdateRingRow; checkRows?: UpdateRingRow[]; partialCoverage?: boolean }
  | { kind: "fallback_upstream"; requestedRing: string; resolvedRing: string };

async function lookupRingState(
  db: D1Database,
  args: {
    appId: string;
    track: UpdateTrack;
    requestedRing: string;
    platform: string;
    neutralStrategy: NeutralPlatformStrategy;
  },
): Promise<RingLookupState> {
  const { appId, track, requestedRing, platform, neutralStrategy } = args;
  const directHalt = await getActiveHalt(db, { appId, track, ringName: requestedRing });
  if (directHalt) {
    return { kind: "halted", requestedRing, resolvedRing: requestedRing, halt: directHalt };
  }

  if (platform === ALL_PLATFORMS && neutralStrategy === "lowest_version") {
    // Conservative platform-neutral resolution for `/releases/latest` and
    // `/client/minimum` without `?platform=`: consider every pinned platform
    // row in `requestedRing`, plus `default` whenever `requestedRing` has no
    // wildcard `*` pin covering unpinned platforms, and return the lowest
    // version so no OS is ever offered or forced past what its ring can install.
    const requestedRows = await readAllRingRows(db, appId, track, requestedRing);
    const requestedHasWildcard = requestedRows.some((r) => r.platform === ALL_PLATFORMS);
    const effectiveRows = [...requestedRows];
    let resolvedRing = requestedRows.length > 0 ? requestedRing : DEFAULT_RING_NAME;
    let hasFullCoverage = requestedHasWildcard;

    if (!requestedHasWildcard && requestedRing !== DEFAULT_RING_NAME) {
      const defaultHalt = await getActiveHalt(db, { appId, track, ringName: DEFAULT_RING_NAME });
      if (defaultHalt) {
        return { kind: "halted", requestedRing, resolvedRing: DEFAULT_RING_NAME, halt: defaultHalt };
      }
      const defaultRows = await readAllRingRows(db, appId, track, DEFAULT_RING_NAME);
      if (defaultRows.some((r) => r.platform === ALL_PLATFORMS)) hasFullCoverage = true;
      // Add default-ring rows for any platform not already pinned in requestedRing.
      const coveredPlatforms = new Set(requestedRows.map((r) => r.platform));
      for (const row of defaultRows) {
        if (!coveredPlatforms.has(row.platform)) effectiveRows.push(row);
      }
    }

    const lowest = lowestVersionRow(effectiveRows);
    if (!lowest) {
      return { kind: "fallback_upstream", requestedRing, resolvedRing: DEFAULT_RING_NAME };
    }
    resolvedRing = lowest.ring_name;
    return {
      kind: "row",
      requestedRing,
      resolvedRing,
      row: lowest,
      checkRows: effectiveRows,
      partialCoverage: !hasFullCoverage,
    };
  }

  let resolvedRing = requestedRing;
  let row = await readRingRow(db, appId, track, requestedRing, platform);
  if (!row && requestedRing !== DEFAULT_RING_NAME) {
    resolvedRing = DEFAULT_RING_NAME;
    const defaultHalt = await getActiveHalt(db, { appId, track, ringName: DEFAULT_RING_NAME });
    if (defaultHalt) {
      return { kind: "halted", requestedRing, resolvedRing: DEFAULT_RING_NAME, halt: defaultHalt };
    }
    row = await readRingRow(db, appId, track, DEFAULT_RING_NAME, platform);
  }

  if (!row) {
    return { kind: "fallback_upstream", requestedRing, resolvedRing: DEFAULT_RING_NAME };
  }
  return { kind: "row", requestedRing, resolvedRing, row };
}

function finalizeRingLookup(
  lookup: RingLookupState,
  revokedList: RevokedRelease[],
  platform: string,
  matchAnyPlatformRevocation?: boolean,
): RingResolution {
  if (lookup.kind === "halted") {
    return { ...lookup, revokedList };
  }
  if (lookup.kind === "fallback_upstream") {
    return { ...lookup, revokedList };
  }
  const rowsToCheck = lookup.checkRows ?? [lookup.row];
  for (const candidate of rowsToCheck) {
    const isWildcardRow = candidate.platform === ALL_PLATFORMS;
    const checkPlatform = isWildcardRow ? platform : candidate.platform;
    const revocation = findRevocation(revokedList, candidate.target_version, checkPlatform, {
      matchAnyPlatform: isWildcardRow && (Boolean(matchAnyPlatformRevocation) || platform === ALL_PLATFORMS),
    });
    if (revocation) {
      return {
        kind: "revoked",
        requestedRing: lookup.requestedRing,
        resolvedRing: candidate.ring_name,
        row: candidate,
        revocation,
        revokedList,
      };
    }
  }
  return {
    kind: "ring",
    requestedRing: lookup.requestedRing,
    resolvedRing: lookup.resolvedRing,
    row: lookup.row,
    ...(lookup.partialCoverage ? { partialCoverage: true } : {}),
    revokedList,
  };
}

/**
 * Resolves the effective release row, halt state, and revocation state for
 * `(appId, track, ringName, platform)`.
 *
 * Reads the ring pin BEFORE reading `revoked_releases` so a revocation written
 * mid-request is never missed by an earlier revocation snapshot.
 */
export async function resolveRingEntry(
  db: D1Database,
  args: {
    appId?: string;
    track: UpdateTrack;
    ringName: string;
    platform?: string;
    matchAnyPlatformRevocation?: boolean;
    neutralStrategy?: NeutralPlatformStrategy;
  },
): Promise<RingResolution> {
  const appId = normalizeAppId(args.appId) ?? DEFAULT_APP_ID;
  const platform = normalizePlatform(args.platform, ALL_PLATFORMS) ?? ALL_PLATFORMS;
  const requestedRing = normalizeRingName(args.ringName) ?? DEFAULT_RING_NAME;
  const neutralStrategy = args.neutralStrategy ?? "wildcard_only";

  const lookup = await lookupRingState(db, {
    appId,
    track: args.track,
    requestedRing,
    platform,
    neutralStrategy,
  });
  const revokedList = await listRevokedReleases(db, appId, platform);
  return finalizeRingLookup(lookup, revokedList, platform, args.matchAnyPlatformRevocation);
}

/**
 * Resolves both `stable` and `beta` tracks in parallel, reading ring pins
 * before a single shared `revoked_releases` query so revocations committed
 * mid-request are always observed.
 */
export async function resolveRingTracks(
  db: D1Database,
  args: {
    appId?: string;
    ringName: string;
    platform?: string;
    matchAnyPlatformRevocation?: boolean;
    neutralStrategy?: NeutralPlatformStrategy;
  },
): Promise<{
  stable: RingResolution;
  beta: RingResolution;
  revokedList: RevokedRelease[];
}> {
  const appId = normalizeAppId(args.appId) ?? DEFAULT_APP_ID;
  const platform = normalizePlatform(args.platform, ALL_PLATFORMS) ?? ALL_PLATFORMS;
  const requestedRing = normalizeRingName(args.ringName) ?? DEFAULT_RING_NAME;
  const neutralStrategy = args.neutralStrategy ?? "wildcard_only";

  const [stableLookup, betaLookup] = await Promise.all([
    lookupRingState(db, { appId, track: "stable", requestedRing, platform, neutralStrategy }),
    lookupRingState(db, { appId, track: "beta", requestedRing, platform, neutralStrategy }),
  ]);
  const revokedList = await listRevokedReleases(db, appId, platform);
  return {
    stable: finalizeRingLookup(stableLookup, revokedList, platform, args.matchAnyPlatformRevocation),
    beta: finalizeRingLookup(betaLookup, revokedList, platform, args.matchAnyPlatformRevocation),
    revokedList,
  };
}

/** Purges an erased user's update ring assignment and track row (`accountErasure.ts`). */
export async function deleteAccountUpdateState(db: D1Database, userId: string): Promise<void> {
  await db.batch([
    db.prepare("delete from account_update_rings where user_id = ?").bind(userId),
    db.prepare("delete from account_update_tracks where user_id = ?").bind(userId),
  ]);
}
