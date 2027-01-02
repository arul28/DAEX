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
  INSTALL_TIMINGS,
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
  parseStoredLayerOffer,
  type AccountInstallTimingRecord,
  type AccountRingAssignment,
  type LayerOffer,
  type AccountTrackRecord,
  type EffectiveAccountTrack,
  type InstallTiming,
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

export function normalizeInstallTiming(value: unknown): InstallTiming | null {
  return (INSTALL_TIMINGS as readonly unknown[]).includes(value) ? value as InstallTiming : null;
}

export async function getAccountInstallTiming(
  db: D1Database,
  userId: string,
): Promise<AccountInstallTimingRecord | null> {
  const row = await db.prepare(
    "select install_timing, updated_at from account_update_install_timing where user_id = ?",
  ).bind(userId).first<{ install_timing: string; updated_at: number }>();
  const installTiming = normalizeInstallTiming(row?.install_timing);
  return row && installTiming ? { userId, installTiming, updatedAt: row.updated_at } : null;
}

export async function setAccountInstallTiming(
  db: D1Database,
  userId: string,
  installTiming: InstallTiming,
  now = Date.now(),
): Promise<AccountInstallTimingRecord> {
  await db.prepare(`
    insert into account_update_install_timing (user_id, install_timing, updated_at)
    values (?, ?, ?)
    on conflict(user_id) do update set
      install_timing = excluded.install_timing,
      updated_at = excluded.updated_at
  `).bind(userId, installTiming, now).run();
  return { userId, installTiming, updatedAt: now };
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
  return implicitAccountTrack(fallback);
}

function implicitAccountTrack(fallback: UpdateTrack | null): EffectiveAccountTrack {
  return fallback === "beta"
    ? { track: "beta", source: "heartbeat_fallback", updatedAt: null }
    : { track: "stable", source: "default", updatedAt: null };
}

/** Resolve a tick's accounts together, asking the host only about missing preferences. */
export async function resolveEffectiveAccountTracks(
  db: D1Database,
  userIds: readonly string[],
  fallbackTracks: (missing: readonly string[]) => Promise<ReadonlyMap<string, UpdateTrack>>,
): Promise<Map<string, EffectiveAccountTrack>> {
  const tracks = new Map<string, EffectiveAccountTrack>();
  const unique = [...new Set(userIds)];
  // Bound both the JSON parameter and the number of rows returned by each read.
  const batchSize = 100;
  for (let start = 0; start < unique.length; start += batchSize) {
    const batch = unique.slice(start, start + batchSize);
    const rows = await db.prepare(`
      select user_id, track, updated_at from account_update_tracks
      where user_id in (select value from json_each(?))
    `).bind(JSON.stringify(batch)).all<{ user_id: string; track: string; updated_at: number }>();
    for (const row of rows.results ?? []) {
      const track = normalizeTrack(row.track);
      if (track) tracks.set(row.user_id, { track, source: "account", updatedAt: row.updated_at });
    }
    const missing = batch.filter((id) => !tracks.has(id));
    if (missing.length === 0) continue;
    const fallback = await fallbackTracks(missing);
    for (const id of missing) tracks.set(id, implicitAccountTrack(fallback.get(id) ?? null));
  }
  return tracks;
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
export function validatePinEntries(targetVersion: string, platforms: readonly PinPlatformInput[]): ValidPinEntry[] {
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

/**
 * Writes one ring pin. `carry: "always"` replaces the pin's layer offer with
 * `offer` (a re-pin never keeps an older one); `"if_marked"` (a promotion)
 * writes it only onto a pin already marked `auto_layer_offer` — checked in the
 * write itself, so an owner who clears the mark mid-promotion wins — and
 * clears it elsewhere. `markAuto` marks the pin; otherwise an existing pin
 * keeps its mark and a new one starts unmarked. `ifTargetAt` (an automatic
 * promotion) updates an existing pin only if it still holds that version
 * (`null`: there was no pin), so a pin another job moved meanwhile keeps it.
 */
function ringPinStatement(
  db: D1Database,
  pin: {
    appId: string;
    track: UpdateTrack;
    ringName: string;
    platform: string;
    targetVersion: string;
    manifestYml: string | null;
    manifestJson: string | null;
    offer: LayerOffer | null;
    carry: "always" | "if_marked";
    markAuto: boolean;
    ifTargetAt?: string | null;
    now: number;
  },
): D1PreparedStatement {
  const guarded = pin.ifTargetAt !== undefined;
  const offerJson = pin.offer ? JSON.stringify(pin.offer) : null;
  const always = pin.carry === "always" ? 1 : 0;
  const mark = pin.markAuto ? 1 : null;
  return db.prepare(`
    insert into update_rings (app_id, track, ring_name, platform, target_version, manifest_yml, manifest_json, layer_offer_json, auto_layer_offer, updated_at)
    values (?, ?, ?, ?, ?, ?, ?, case when ? = 1 then ? else null end, coalesce(?, 0), ?)
    on conflict(app_id, track, ring_name, platform) do update set
      target_version = excluded.target_version,
      manifest_yml = excluded.manifest_yml,
      manifest_json = excluded.manifest_json,
      layer_offer_json = case when ? = 1 or update_rings.auto_layer_offer = 1 then ? else null end,
      auto_layer_offer = coalesce(?, update_rings.auto_layer_offer),
      updated_at = excluded.updated_at${guarded ? "\n    where update_rings.target_version = ?" : ""}
  `).bind(
    pin.appId, pin.track, pin.ringName, pin.platform, pin.targetVersion, pin.manifestYml, pin.manifestJson,
    always, offerJson, mark, pin.now,
    always, offerJson, mark,
    // A pin that did not exist at the read never matches (a concurrent insert wins).
    ...(guarded ? [pin.ifTargetAt ?? null] : []),
  );
}

export async function pinRingReleaseBatch(
  db: D1Database,
  args: {
    appId?: string;
    track: UpdateTrack;
    ringName: string;
    targetVersion: string;
    platforms: readonly PinPlatformInput[];
    /** Optional layer offer for every pinned platform. */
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
    layerOffer = normalizeLayerOffer(args.layerOffer, now);
  }

  const entries = validatePinEntries(targetVersion, args.platforms);
  await db.batch(entries.map(({ platform, manifestYml, manifestJson }) => ringPinStatement(db, {
    appId, track, ringName, platform, targetVersion, manifestYml, manifestJson,
    offer: layerOffer, carry: "always", markAuto: false, now,
  })));
  return readBackPins(db, { appId, track, ringName }, entries.map((entry) => entry.platform));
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
  | {
    ok: false;
    code: "source_ring_empty" | "release_revoked" | "source_changed" | "target_changed" | "rollout_halted";
    message: string;
    version?: string;
    reason?: string | null;
  };

/**
 * Atomically promotes every pinned platform manifest from `fromRing` to
 * `toRing` in a single D1 batch. Refuses to promote a version that is
 * currently revoked on any of the promoted platforms. `expectedVersion`
 * refuses when a source pin no longer names that version or a target pin is
 * already at it or newer, and `refuseIfHalted` when either ring is halted
 * (an automatic promotion's checks ran on an earlier read).
 *
 * Layer offers: a target pin marked `auto_layer_offer` (or every promoted pin
 * with `includeLayerOffers`) takes the source pin's valid layer offer; any
 * other target pin gets none. The mark is checked inside the write, so an
 * owner who clears it mid-promotion wins, and the target keeps its mark
 * (`autoLayerOffer: true` sets it on pins that took an offer). Stable's
 * `default` never gets an offer or a mark; asking for one there is refused
 * (beta's `default` takes them like any ring).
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
    expectedVersion?: string;
    refuseIfHalted?: boolean;
    /** Carry the source pins' layer offers even onto target pins not marked auto. */
    includeLayerOffers?: boolean;
    /** Also mark the target pins that took an offer `auto_layer_offer` (needs `includeLayerOffers`). */
    autoLayerOffer?: boolean;
  },
): Promise<PromoteRingResult> {
  const appId = normalizeAppId(args.appId) ?? DEFAULT_APP_ID;
  const track = normalizeTrack(args.track);
  if (!track) throw new RingValidationError(`Invalid track: ${String(args.track)}`);
  const fromRing = normalizeRingName(args.fromRing);
  const toRing = normalizeRingName(args.toRing);
  if (!fromRing || !toRing) throw new RingValidationError("Valid fromRing and toRing are required");
  if (fromRing === toRing) throw new RingValidationError("fromRing and toRing must differ");
  if (args.autoLayerOffer && !args.includeLayerOffers) {
    throw new RingValidationError("autoLayerOffer needs includeLayerOffers.");
  }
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

  if (args.expectedVersion !== undefined && selected.some((row) => row.target_version !== args.expectedVersion)) {
    return {
      ok: false,
      code: "source_changed",
      message: `(${appId}, ${track}, ${fromRing}) no longer pins ${args.expectedVersion}.`,
    };
  }
  // An automatic promotion writes each target pin only if it still holds the
  // version read here: a pin the release pipeline moved meanwhile never goes back.
  let targetAtRead: Map<string, string> | null = null;
  if (args.expectedVersion !== undefined) {
    const expected = args.expectedVersion;
    const targetRows = await readAllRingRows(db, appId, track, toRing);
    targetAtRead = new Map(targetRows.map((row) => [row.platform, row.target_version]));
    const promotedPlatforms = new Set(selected.map((row) => row.platform));
    if (targetRows.some((row) => promotedPlatforms.has(row.platform) && compareUpdateVersions(row.target_version, expected) >= 0)) {
      return { ok: false, code: "target_changed", message: `(${appId}, ${track}, ${toRing}) is already at ${expected} or newer.` };
    }
  }
  if (args.refuseIfHalted) {
    const [fromHalt, toHalt] = await Promise.all([
      getActiveHalt(db, { appId, track, ringName: fromRing }),
      getActiveHalt(db, { appId, track, ringName: toRing }),
    ]);
    const halt = fromHalt ?? toHalt;
    if (halt) {
      return { ok: false, code: "rollout_halted", reason: halt.reason, message: `Rollouts are halted for (${appId}, ${track}, ${halt.ringName}).` };
    }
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

  await db.batch(selected.map((row) => {
    const offer = parseStoredLayerOffer(row.layer_offer_json, () => {
      console.warn("updates.promote_unreadable_layer_offer", JSON.stringify({ track, fromRing, toRing, platform: row.platform }));
    });
    return ringPinStatement(db, {
      appId, track, ringName: toRing, platform: row.platform, targetVersion: row.target_version,
      manifestYml: row.manifest_yml, manifestJson: row.manifest_json,
      offer, carry: args.includeLayerOffers ? "always" : "if_marked",
      markAuto: Boolean(args.autoLayerOffer) && offer !== null,
      ...(targetAtRead ? { ifTargetAt: targetAtRead.get(row.platform) ?? null } : {}),
      now,
    });
  }));
  return {
    ok: true,
    promoted: await readBackPins(db, { appId, track, ringName: toRing }, selected.map((row) => row.platform)),
    targetVersion: firstSelected.target_version,
  };
}

/** The columns a `RingSummary` reads, and its row shape (`ringSummaryFromRow`). */
const RING_SUMMARY_COLUMNS = `app_id, track, ring_name, platform, target_version,
  (manifest_yml is not null) as has_yml, (manifest_json is not null) as has_json,
  layer_offer_json, auto_layer_offer, updated_at`;

type RingSummaryRow = {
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
};

function ringSummaryFromRow(row: RingSummaryRow): RingSummary {
  return {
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
  };
}

/** The pins just written, as stored (marks and promoted offers come from the row), in `platforms` order. */
async function readBackPins(
  db: D1Database,
  key: { appId: string; track: UpdateTrack; ringName: string },
  platforms: readonly string[],
): Promise<RingSummary[]> {
  const rows = (await db.prepare(`
    select ${RING_SUMMARY_COLUMNS} from update_rings where app_id = ? and track = ? and ring_name = ?
  `).bind(key.appId, key.track, key.ringName).all<RingSummaryRow>()).results ?? [];
  const byPlatform = new Map(rows.map((row) => [row.platform, ringSummaryFromRow(row)]));
  return platforms.flatMap((platform) => byPlatform.get(platform) ?? []);
}

export async function listUpdateRings(
  db: D1Database,
  appId = DEFAULT_APP_ID,
): Promise<RingSummary[]> {
  const normalizedApp = normalizeAppId(appId) ?? DEFAULT_APP_ID;
  const rows = await db.prepare(`
    select ${RING_SUMMARY_COLUMNS}
      from update_rings
     where app_id = ?
     order by track asc, ring_name asc, platform asc
  `).bind(normalizedApp).all<RingSummaryRow>();
  return (rows.results ?? []).map(ringSummaryFromRow);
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

/** Purges an erased user's update ring assignment, track and install timing (`accountErasure.ts`). */
export async function deleteAccountUpdateState(db: D1Database, userId: string): Promise<void> {
  await db.batch([
    db.prepare("delete from account_update_rings where user_id = ?").bind(userId),
    db.prepare("delete from account_update_tracks where user_id = ?").bind(userId),
    db.prepare("delete from account_update_install_timing where user_id = ?").bind(userId),
  ]);
}
