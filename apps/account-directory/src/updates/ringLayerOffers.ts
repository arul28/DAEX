/**
 * Fast signed-layer offers on ring pins: the owner's set/clear, and the
 * release pipeline's automatic sync of a ring marked for them. Pins
 * themselves (manifests, promotion, resolution) live in `rolloutRings.ts`.
 */

import { compareUpdateVersions } from "../../../desktop/src/shared/updateVersions";
import { validatePinEntries, type PinPlatformInput } from "./rolloutRings";
import {
  DEFAULT_APP_ID,
  RingValidationError,
  normalizeAppId,
  normalizeLayerOffer,
  normalizePlatform,
  normalizeRingName,
  normalizeTrack,
  normalizeVersion,
  ringTakesLayerOffers,
  STABLE_DEFAULT_LAYER_OFFER_REFUSAL,
  type LayerOffer,
  type UpdateTrack,
  type UpdatesTelemetryHooks,
} from "./types";

type RingPinKey = { appId: string; track: UpdateTrack; ringName: string; platform: string };

/**
 * Replaces the offer of one pin marked auto, unless it already holds an offer
 * of the same or a newer release (a late job of an older release changes
 * nothing). The auto condition lives in the UPDATE: an owner who clears the
 * mark between a read and this write wins. `auto` (1/0) also sets or clears
 * the mark; `pinsAt` commits the offer only if those pins of the ring now hold
 * that version, so an offer never lands beside pins its job did not move.
 */
function autoOfferStatement(
  db: D1Database,
  key: RingPinKey,
  offer: LayerOffer,
  options: { auto?: 0 | 1 | null; pinsAt?: { platforms: readonly string[]; version: string } } = {},
): D1PreparedStatement {
  const pinsAt = options.pinsAt && options.pinsAt.platforms.length > 0 ? options.pinsAt : null;
  const pinsGuard = pinsAt
    ? ` and not exists (
        select 1 from update_rings pin
         where pin.app_id = update_rings.app_id and pin.track = update_rings.track
           and pin.ring_name = update_rings.ring_name
           and pin.platform in (${pinsAt.platforms.map(() => "?").join(", ")})
           and pin.target_version <> ?
      )`
    : "";
  return db.prepare(`
    update update_rings
       set layer_offer_json = ?, auto_layer_offer = coalesce(?, auto_layer_offer)
     where app_id = ? and track = ? and ring_name = ? and platform = ?
       and auto_layer_offer = 1 and coalesce(json_extract(layer_offer_json, '$.seq'), 0) < ?${pinsGuard}
  `).bind(
    JSON.stringify(offer),
    options.auto ?? null,
    key.appId,
    key.track,
    key.ringName,
    key.platform,
    offer.seq,
    ...(pinsAt ? [...pinsAt.platforms, pinsAt.version] : []),
  );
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
 * sets or clears that mark. Refuses `default` on `stable` (beta's default
 * ring takes offers). A layer offer rides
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
  if (!ringTakesLayerOffers(track, ringName)) throw new RingValidationError(STABLE_DEFAULT_LAYER_OFFER_REFUSAL);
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
  // The kept mark lives in the UPDATE itself. An automatic offer goes through
  // `autoOfferStatement` (auto condition and seq guard in the UPDATE).
  const auto = args.auto === undefined ? null : (args.auto ? 1 : 0);
  const results = await db.batch(selected.map((row) => (args.onlyIfAuto && offer
    ? autoOfferStatement(db, { appId, track, ringName, platform: row.platform }, offer, { auto })
    : db.prepare(`
        update update_rings
           set layer_offer_json = ?, auto_layer_offer = coalesce(?, auto_layer_offer)
         where app_id = ? and track = ? and ring_name = ? and platform = ?
      `).bind(offerJson, auto, appId, track, ringName, row.platform))));
  return {
    changed: selected
      .filter((_row, index) => (results[index]?.meta?.changes ?? 0) > 0)
      .map((row) => ({ appId, track, ringName, platform: row.platform, version: offer?.version ?? null })),
  };
}

/** One control event per changed ring pin: an offer set (keyed by its version) or cleared. */
export function emitLayerOfferChanges(
  options: UpdatesTelemetryHooks | undefined,
  action: "layer_offer_set" | "layer_offer_cleared",
  key: { appId: string; track: UpdateTrack; ringName: string },
  changed: readonly LayerOfferChange[],
  now: number,
): void {
  const { appId, track, ringName } = key;
  for (const change of changed) {
    options?.onControlEvent?.(
      null,
      { action, track, ring: ringName, platform: change.platform },
      action === "layer_offer_set"
        ? `${appId}:${track}:${ringName}:${change.platform}:${change.version ?? ""}`
        : `${appId}:${track}:${ringName}:${change.platform}`,
      now,
    );
  }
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
 * - Refuses `default` on `stable`; a ring with no pin marked `auto_layer_offer` is left
 *   exactly as it is.
 * - Moves only pins that already exist. A darwin or win32 pin moves only when
 *   it is marked auto itself; a `*` or Linux pin (no layers) moves with the
 *   ring's mark.
 * - Never moves a pin backwards: a pin moves only from an older version, and
 *   only if it still holds the version read (a late job of an older release
 *   changes nothing). The layer offer keeps its own seq guard, skips a pin
 *   already on a newer build, and commits only once every pin this job meant
 *   to move holds the release, so it never lands beside a pin another job
 *   left on a different build. A job that keeps losing that race (3 reads)
 *   stops; the next release moves the ring.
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
  if (!ringTakesLayerOffers(track, ringName)) throw new RingValidationError(STABLE_DEFAULT_LAYER_OFFER_REFUSAL);
  const targetVersion = normalizeVersion(args.targetVersion);
  if (!targetVersion) throw new RingValidationError(`Invalid version: ${args.targetVersion}`);
  if (!args.platforms.length) throw new RingValidationError("At least one platform entry is required");
  const now = args.now ?? Date.now();
  const offer = normalizeLayerOffer(args.offer, now);
  if (offer.version !== targetVersion) {
    throw new RingValidationError(`layerOffer version (${offer.version}) does not match targetVersion (${targetVersion}).`);
  }
  const entries = new Map(validatePinEntries(targetVersion, args.platforms).map((entry) => [entry.platform, entry]));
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
    if (!rows.some((row) => row.auto_layer_offer === 1)) break;
    // A pin marked auto that already holds a newer build (an owner's manual
    // pin) keeps its offer: an older release's layer never lands beside it.
    const autoRows = rows.filter((row) => row.auto_layer_offer === 1
      && compareUpdateVersions(row.target_version, targetVersion) <= 0);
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
    const pinsAt = { platforms: behind.map((row) => row.platform), version: targetVersion };
    const offerStatements = autoRows.map((row) => autoOfferStatement(db, { appId, track, ringName, platform: row.platform }, offer, { pinsAt }));
    if (pinStatements.length + offerStatements.length === 0) break;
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
