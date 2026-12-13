/**
 * App-agnostic owner admin routes (`/updates/admin/*`).
 *
 * Authentication: `Authorization: Bearer <CLOUD_OWNER_TOKEN>` compared in
 * constant time after SHA-256 hashing. Fails closed (503) when unset and
 * rejects every other bearer (including normal user JWTs) with 401. No CORS.
 */

import { readBearerToken } from "../callerToken";
import { fail, json, readJson, withNoStoreCorsHeaders } from "../cloud/http";
import { constantTimeEqual } from "../githubApp/seal";
import { sha256Hex } from "../sinkUtils";
import {
  listRevokedReleases,
  listRolloutHalts,
  revokeRelease,
  setRolloutHalt,
  unrevokeRelease,
} from "./killSwitch";
import {
  assignAccountToRing,
  listAccountRingAssignments,
  listPinnedTags,
  listUpdateRings,
  pinRingReleaseBatch,
  promoteRing,
  removeAccountFromRing,
  summarizePinnedVersions,
  unpinRingRelease,
  type PinPlatformInput,
} from "./rolloutRings";
import { setRingLayerOffer, syncAutoRingRelease, type LayerOfferChange } from "./ringLayerOffers";
import {
  getRolloutPolicy,
  listRolloutPolicies,
  parseRolloutPolicyPatch,
  setRolloutPolicy,
} from "./healthReports";
import { buildHealthReport, evaluateRollouts, listAutoBrakes } from "./rolloutGuard";
import {
  ALL_PLATFORMS,
  ALL_RINGS,
  ALL_TRACKS,
  MAX_NOTE_CHARS,
  MAX_REASON_CHARS,
  RingValidationError,
  boundedText,
  isPlainRecord,
  normalizeAppId,
  normalizeHaltRingScope,
  normalizeHaltTrackScope,
  normalizePlatform,
  normalizeRingName,
  normalizeTrack,
  normalizeVersion,
  type UpdateTrack,
  type UpdatesTelemetryHooks,
} from "./types";

export type UpdatesAdminEnv = {
  DB: D1Database;
  CLOUD_OWNER_TOKEN?: string;
};

export type UpdatesAdminOptions = UpdatesTelemetryHooks & {
  now?: number;
  /** Optional host callback to resolve a verified email address to account user IDs. */
  resolveEmailUserIds?: (email: string) => Promise<string[] | null>;
};

async function ownerTokenMatches(env: Pick<UpdatesAdminEnv, "CLOUD_OWNER_TOKEN">, request: Request): Promise<boolean | null> {
  const expected = env.CLOUD_OWNER_TOKEN?.trim();
  if (!expected) return null;
  const given = readBearerToken(request);
  if (!given) return false;
  const [left, right] = await Promise.all([sha256Hex(given), sha256Hex(expected)]);
  return constantTimeEqual(left, right);
}

async function resolveAdminUserIds(
  body: Record<string, unknown>,
  options: UpdatesAdminOptions,
): Promise<{ ok: true; userIds: string[] } | { ok: false; response: Response }> {
  const typedUserId = typeof body.userId === "string" ? body.userId.trim() : "";
  const typedEmail = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!typedUserId && !typedEmail) {
    return { ok: false, response: fail("bad_request", "Pass either userId or email.", 400) };
  }
  if (typedUserId) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(typedUserId)) {
      return { ok: false, response: fail("bad_request", "That userId isn't valid.", 400) };
    }
    return { ok: true, userIds: [typedUserId] };
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(typedEmail)) {
    return { ok: false, response: fail("bad_request", "That email isn't valid.", 400) };
  }
  if (!options.resolveEmailUserIds) {
    return { ok: false, response: fail("unavailable", "Email lookup isn't configured on this server. Pass userId instead.", 503) };
  }
  let found: string[] | null = null;
  try {
    found = await options.resolveEmailUserIds(typedEmail);
  } catch (error) {
    options.onFailure?.("updates.email_lookup_failed", {
      code: error instanceof Error ? error.name : "lookup_error",
    });
    found = null;
  }
  if (found == null) {
    return { ok: false, response: fail("unavailable", "Account directory could not look up that email. Try again, or pass userId.", 503) };
  }
  if (!found.length) {
    return { ok: false, response: fail("not_found", "No verified account has that email.", 404) };
  }
  return { ok: true, userIds: found };
}

function parsePinPlatformInput(entry: unknown): PinPlatformInput {
  if (!isPlainRecord(entry)) {
    throw new RingValidationError("Each platforms entry must be an object.");
  }
  const platform = normalizePlatform(entry.platform, ALL_PLATFORMS);
  if (!platform) throw new RingValidationError("Invalid platform.");
  if (entry.manifestYml !== undefined && entry.manifestYml !== null && typeof entry.manifestYml !== "string") {
    throw new RingValidationError("manifestYml must be a string or null.");
  }
  if (
    entry.manifestJson !== undefined
    && entry.manifestJson !== null
    && typeof entry.manifestJson !== "string"
    && !isPlainRecord(entry.manifestJson)
  ) {
    throw new RingValidationError("manifestJson must be a JSON string, object, or null.");
  }
  return {
    platform,
    manifestYml: entry.manifestYml ?? null,
    manifestJson: entry.manifestJson ?? null,
  };
}

/** An omitted platform means every pin of the ring; any other non-string is refused, never widened. */
function layerOfferPlatformValid(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

/** One control event per changed ring pin: an offer set (keyed by its version) or cleared. */
function emitLayerOfferChanges(
  options: UpdatesAdminOptions,
  action: "layer_offer_set" | "layer_offer_cleared",
  key: { appId: string; track: UpdateTrack; ringName: string },
  changed: readonly LayerOfferChange[],
  now: number,
): void {
  const { appId, track, ringName } = key;
  for (const change of changed) {
    options.onControlEvent?.(
      null,
      { action, track, ring: ringName, platform: change.platform },
      action === "layer_offer_set"
        ? `${appId}:${track}:${ringName}:${change.platform}:${change.version ?? ""}`
        : `${appId}:${track}:${ringName}:${change.platform}`,
      now,
    );
  }
}

type PostAdminContext = {
  env: UpdatesAdminEnv;
  appId: string;
  body: Record<string, unknown>;
  now: number;
  options: UpdatesAdminOptions;
};

const POST_ADMIN_HANDLERS: Readonly<Record<string, (ctx: PostAdminContext) => Promise<Response>>> = {
  "assign-account": async ({ env, appId, body, now, options }) => {
    const ringName = normalizeRingName(body.ringName);
    if (!ringName) return fail("bad_request", "Invalid ringName.", 400);
    const resolved = await resolveAdminUserIds(body, options);
    if (!resolved.ok) return resolved.response;
    const note = boundedText(body.note, MAX_NOTE_CHARS);
    const assigned = [];
    for (const userId of resolved.userIds) {
      assigned.push(await assignAccountToRing(env.DB, { appId, userId, ringName, note, now }));
      options.onControlEvent?.(userId, { action: "ring_assigned", ring: ringName }, `${appId}:${ringName}`, now);
    }
    return json({ ok: true, assigned });
  },

  "remove-account": async ({ env, appId, body, now, options }) => {
    const resolved = await resolveAdminUserIds(body, options);
    if (!resolved.ok) return resolved.response;
    let removed = 0;
    for (const userId of resolved.userIds) {
      const count = (await removeAccountFromRing(env.DB, { appId, userId })).removed;
      removed += count;
      if (count > 0) options.onControlEvent?.(userId, { action: "ring_removed" }, appId, now);
    }
    return json({ ok: true, userIds: resolved.userIds, removed });
  },

  "pin-release": async ({ env, appId, body, now, options }) => {
    const track = normalizeTrack(body.track);
    if (!track) return fail("bad_request", "track must be 'stable' or 'beta'.", 400);
    const ringName = normalizeRingName(body.ringName);
    if (!ringName) return fail("bad_request", "Invalid ringName.", 400);
    const targetVersion = normalizeVersion(body.targetVersion);
    if (!targetVersion) return fail("bad_request", "Invalid targetVersion.", 400);

    let rawEntries: unknown[];
    if (body.platforms !== undefined) {
      if (!Array.isArray(body.platforms) || body.platforms.length === 0) {
        return fail("bad_request", "platforms must be a non-empty array when provided.", 400);
      }
      rawEntries = body.platforms;
    } else {
      rawEntries = [body];
    }

    const platforms = rawEntries.map(parsePinPlatformInput);
    const pinned = await pinRingReleaseBatch(env.DB, {
      appId,
      track,
      ringName,
      targetVersion,
      platforms,
      layerOffer: body.layerOffer,
      now,
    });
    options.onControlEvent?.(null, { action: "release_pinned", track, ring: ringName }, `${appId}:${track}:${ringName}:${targetVersion}`, now);
    const offered = pinned.find((row) => row.hasLayerOffer);
    if (offered) {
      options.onControlEvent?.(null, { action: "layer_offer_set", track, ring: ringName }, `${appId}:${track}:${ringName}:${offered.layerOfferVersion ?? ""}`, now);
    }
    return json({ ok: true, pinned });
  },

  "unpin-release": async ({ env, appId, body, now, options }) => {
    const track = normalizeTrack(body.track);
    if (!track) return fail("bad_request", "track must be 'stable' or 'beta'.", 400);
    const ringName = normalizeRingName(body.ringName);
    if (!ringName) return fail("bad_request", "Invalid ringName.", 400);
    const hasPlatform = body.platform !== undefined && body.platform !== null && body.platform !== "";
    const platform = hasPlatform ? normalizePlatform(body.platform) : null;
    if (hasPlatform && !platform) return fail("bad_request", "Invalid platform.", 400);
    const { removed } = await unpinRingRelease(env.DB, { appId, track, ringName, platform });
    if (removed > 0) {
      options.onControlEvent?.(null, { action: "release_unpinned", track, ring: ringName, platform: platform ?? ALL_PLATFORMS }, `${appId}:${track}:${ringName}:${platform ?? ALL_PLATFORMS}`, now);
    }
    return json({ ok: true, removed });
  },

  "promote-ring": async ({ env, appId, body, now, options }) => {
    const track = normalizeTrack(body.track);
    if (!track) return fail("bad_request", "track must be 'stable' or 'beta'.", 400);
    const fromRing = normalizeRingName(body.fromRing);
    const toRing = normalizeRingName(body.toRing);
    if (!fromRing || !toRing || fromRing === toRing) {
      return fail("bad_request", "fromRing and toRing must be distinct valid ring names.", 400);
    }
    let platforms: string[] | undefined;
    if (body.platforms !== undefined) {
      if (!Array.isArray(body.platforms) || body.platforms.length === 0 || !body.platforms.every((v) => typeof v === "string")) {
        return fail("bad_request", "platforms must be a non-empty array of platform names.", 400);
      }
      platforms = body.platforms;
    }
    if (body.includeLayerOffers !== undefined && typeof body.includeLayerOffers !== "boolean") {
      return fail("bad_request", "includeLayerOffers must be a boolean.", 400);
    }
    if (body.autoLayerOffer !== undefined && typeof body.autoLayerOffer !== "boolean") {
      return fail("bad_request", "autoLayerOffer must be a boolean.", 400);
    }
    const result = await promoteRing(env.DB, {
      appId,
      track,
      fromRing,
      toRing,
      platforms,
      now,
      includeLayerOffers: body.includeLayerOffers === true,
      autoLayerOffer: body.autoLayerOffer === true,
    });
    if (!result.ok) {
      return fail(result.code, result.message, result.code === "source_ring_empty" ? 404 : 409);
    }
    options.onControlEvent?.(null, { action: "ring_promoted", track, ring: toRing }, `${appId}:${track}:${fromRing}->${toRing}:${result.targetVersion}`, now);
    const carried = result.promoted
      .filter((pin) => pin.hasLayerOffer)
      .map((pin) => ({ appId, track, ringName: toRing, platform: pin.platform, version: pin.layerOfferVersion }));
    emitLayerOfferChanges(options, "layer_offer_set", { appId, track, ringName: toRing }, carried, now);
    return json({ ok: true, targetVersion: result.targetVersion, promoted: result.promoted });
  },

  "set-layer-offer": async ({ env, appId, body, now, options }) => {
    const track = normalizeTrack(body.track);
    if (!track) return fail("bad_request", "track must be 'stable' or 'beta'.", 400);
    const ringName = normalizeRingName(body.ringName);
    if (!ringName) return fail("bad_request", "Invalid ringName.", 400);
    if (body.layerOffer === undefined || body.layerOffer === null) return fail("bad_request", "layerOffer is required.", 400);
    if (body.auto !== undefined && typeof body.auto !== "boolean") return fail("bad_request", "auto must be a boolean.", 400);
    if (!layerOfferPlatformValid(body.platform)) return fail("bad_request", "platform must be a string when provided.", 400);
    const { changed } = await setRingLayerOffer(env.DB, {
      appId,
      track,
      ringName,
      platform: (body.platform as string | undefined) ?? null,
      offer: body.layerOffer,
      auto: body.auto as boolean | undefined,
      onlyIfAuto: body.onlyIfAuto === true,
      now,
    });
    emitLayerOfferChanges(options, "layer_offer_set", { appId, track, ringName }, changed, now);
    return json({ ok: true, changed });
  },

  // The release pipeline: moves a ring marked for automatic layer offers to
  // the new release (its full-update pins and its offer together). Never
  // `default`, never a ring with no pin marked auto, never backwards.
  "sync-auto-ring": async ({ env, appId, body, now, options }) => {
    const track = normalizeTrack(body.track);
    if (!track) return fail("bad_request", "track must be 'stable' or 'beta'.", 400);
    const ringName = normalizeRingName(body.ringName);
    if (!ringName) return fail("bad_request", "Invalid ringName.", 400);
    const targetVersion = normalizeVersion(body.targetVersion);
    if (!targetVersion) return fail("bad_request", "Invalid targetVersion.", 400);
    if (body.layerOffer === undefined || body.layerOffer === null) return fail("bad_request", "layerOffer is required.", 400);
    if (!Array.isArray(body.platforms) || body.platforms.length === 0) {
      return fail("bad_request", "platforms must be a non-empty array.", 400);
    }
    const { pinned, changed } = await syncAutoRingRelease(env.DB, {
      appId,
      track,
      ringName,
      targetVersion,
      platforms: body.platforms.map(parsePinPlatformInput),
      offer: body.layerOffer,
      now,
    });
    if (pinned.length > 0) {
      options.onControlEvent?.(null, { action: "release_pinned", track, ring: ringName }, `${appId}:${track}:${ringName}:${targetVersion}`, now);
    }
    emitLayerOfferChanges(options, "layer_offer_set", { appId, track, ringName }, changed, now);
    return json({ ok: true, pinned, changed });
  },

  "clear-layer-offer": async ({ env, appId, body, now, options }) => {
    const track = normalizeTrack(body.track);
    if (!track) return fail("bad_request", "track must be 'stable' or 'beta'.", 400);
    const ringName = normalizeRingName(body.ringName);
    if (!ringName) return fail("bad_request", "Invalid ringName.", 400);
    if (body.auto !== undefined && typeof body.auto !== "boolean") return fail("bad_request", "auto must be a boolean.", 400);
    if (!layerOfferPlatformValid(body.platform)) return fail("bad_request", "platform must be a string when provided.", 400);
    const { changed } = await setRingLayerOffer(env.DB, {
      appId,
      track,
      ringName,
      platform: (body.platform as string | undefined) ?? null,
      offer: null,
      auto: body.auto as boolean | undefined,
      now,
    });
    emitLayerOfferChanges(options, "layer_offer_cleared", { appId, track, ringName }, changed, now);
    return json({ ok: true, changed });
  },

  revoke: async ({ env, appId, body, now, options }) => {
    const version = normalizeVersion(body.version);
    if (!version) return fail("bad_request", "Invalid version.", 400);
    const platform = normalizePlatform(body.platform, ALL_PLATFORMS);
    if (!platform) return fail("bad_request", "Invalid platform.", 400);
    const reason = boundedText(body.reason, MAX_REASON_CHARS);
    const revoked = await revokeRelease(env.DB, { appId, version, platform, reason, now });
    options.onControlEvent?.(null, { action: "release_revoked", platform }, `${appId}:${version}:${platform}`, now);
    return json({ ok: true, revoked });
  },

  unrevoke: async ({ env, appId, body, now, options }) => {
    const version = normalizeVersion(body.version);
    if (!version) return fail("bad_request", "Invalid version.", 400);
    const platform = normalizePlatform(body.platform, ALL_PLATFORMS);
    if (!platform) return fail("bad_request", "Invalid platform.", 400);
    const { removed } = await unrevokeRelease(env.DB, { appId, version, platform });
    if (removed > 0) {
      options.onControlEvent?.(null, { action: "release_unrevoked", platform }, `${appId}:${version}:${platform}`, now);
    }
    return json({ ok: true, removed });
  },

  halt: async ({ env, appId, body, now, options }) => {
    const track = normalizeHaltTrackScope(body.track, ALL_TRACKS);
    if (!track) return fail("bad_request", "track must be 'stable', 'beta', or '*'.", 400);
    const ringName = normalizeHaltRingScope(body.ringName, ALL_RINGS);
    if (!ringName) return fail("bad_request", "Invalid ringName.", 400);
    const reason = boundedText(body.reason, MAX_REASON_CHARS);
    const halt = await setRolloutHalt(env.DB, { appId, track, ringName, halted: true, reason, now });
    options.onControlEvent?.(null, { action: "rollout_halted", track, ring: ringName }, `${appId}:${track}:${ringName}`, now);
    return json({ ok: true, halt });
  },

  // Owner switches and thresholds for auto-brake and auto-promotion. Both
  // start off (observe-only) until set here.
  policy: async ({ env, appId, body, now }) => {
    const track = normalizeTrack(body.track);
    if (!track) return fail("bad_request", "track must be 'stable' or 'beta'.", 400);
    const patch = parseRolloutPolicyPatch(body);
    const policy = await setRolloutPolicy(env.DB, { appId, track, patch, now });
    return json({ ok: true, policy });
  },

  // One evaluation pass now. Dry run unless `dryRun: false`; even then each
  // part acts only when its policy switch is on.
  "evaluate-rollouts": async ({ env, appId, body, now, options }) => {
    const track = normalizeTrack(body.track);
    if (!track) return fail("bad_request", "track must be 'stable' or 'beta'.", 400);
    if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") return fail("bad_request", "dryRun must be a boolean.", 400);
    const evaluation = await evaluateRollouts(env.DB, { appId, track, dryRun: body.dryRun !== false, now, hooks: options });
    return json({ ok: true, ...evaluation });
  },

  resume: async ({ env, appId, body, now, options }) => {
    const track = normalizeHaltTrackScope(body.track, ALL_TRACKS);
    if (!track) return fail("bad_request", "track must be 'stable', 'beta', or '*'.", 400);
    const ringName = normalizeHaltRingScope(body.ringName, ALL_RINGS);
    if (!ringName) return fail("bad_request", "Invalid ringName.", 400);
    const halt = await setRolloutHalt(env.DB, { appId, track, ringName, halted: false, reason: null, now });
    options.onControlEvent?.(null, { action: "rollout_resumed", track, ring: ringName }, `${appId}:${track}:${ringName}`, now);
    return json({ ok: true, halt });
  },
};

async function dispatchAdmin(
  request: Request,
  url: URL,
  env: UpdatesAdminEnv,
  action: string,
  options: UpdatesAdminOptions,
): Promise<Response> {
  const allowed = await ownerTokenMatches(env, request);
  if (allowed == null) return fail("unavailable", "The update admin routes aren't set up.", 503);
  if (!allowed) return fail("unauthorized", "That owner token isn't valid.", 401);

  if (action === "pinned-tags") {
    if (request.method !== "GET") return fail("bad_request", "That method isn't allowed here.", 405);
    const rawApp = url.searchParams.get("appId");
    const appId = rawApp === "*" ? "*" : normalizeAppId(rawApp);
    if (!appId) return fail("bad_request", "Invalid appId.", 400);
    const summary = await listPinnedTags(env.DB, appId);
    return json({ ok: true, ...summary });
  }

  if (action === "health") {
    if (request.method !== "GET") return fail("bad_request", "That method isn't allowed here.", 405);
    const appId = normalizeAppId(url.searchParams.get("appId"));
    if (!appId) return fail("bad_request", "Invalid appId.", 400);
    const track = normalizeTrack(url.searchParams.get("track") ?? "beta");
    if (!track) return fail("bad_request", "track must be 'stable' or 'beta'.", 400);
    const rawVersion = url.searchParams.get("version");
    const version = rawVersion ? normalizeVersion(rawVersion) : null;
    if (rawVersion && !version) return fail("bad_request", "Invalid version.", 400);
    const report = await buildHealthReport(env.DB, { appId, track, version, now: options.now ?? Date.now() });
    return json({ ok: true, ...report });
  }

  if (action === "policy" && request.method === "GET") {
    const appId = normalizeAppId(url.searchParams.get("appId"));
    if (!appId) return fail("bad_request", "Invalid appId.", 400);
    const rawTrack = url.searchParams.get("track");
    if (rawTrack) {
      const track = normalizeTrack(rawTrack);
      if (!track) return fail("bad_request", "track must be 'stable' or 'beta'.", 400);
      return json({ ok: true, policy: await getRolloutPolicy(env.DB, appId, track) });
    }
    return json({ ok: true, policies: await listRolloutPolicies(env.DB, appId) });
  }

  if (action === "status") {
    if (request.method !== "GET") return fail("bad_request", "That method isn't allowed here.", 405);
    const appId = normalizeAppId(url.searchParams.get("appId"));
    if (!appId) return fail("bad_request", "Invalid appId.", 400);
    const [rings, assignments, halts, revokedReleases, rolloutPolicies, autoBrakes] = await Promise.all([
      listUpdateRings(env.DB, appId),
      listAccountRingAssignments(env.DB, appId),
      listRolloutHalts(env.DB, appId),
      listRevokedReleases(env.DB, appId),
      listRolloutPolicies(env.DB, appId),
      listAutoBrakes(env.DB, appId),
    ]);
    const pinned = summarizePinnedVersions(rings);
    return json({
      ok: true,
      appId,
      rings,
      assignments,
      halts,
      revokedReleases,
      rolloutPolicies,
      autoBrakes,
      pinnedTags: pinned.tags,
      pinnedVersions: pinned.versions,
    });
  }

  const handler = Object.hasOwn(POST_ADMIN_HANDLERS, action) ? POST_ADMIN_HANDLERS[action] : undefined;
  if (!handler) return fail("not_found", "Unknown update admin route.", 404);
  if (request.method !== "POST") return fail("bad_request", "That method isn't allowed here.", 405);

  const body = await readJson(request);
  if (!body) return fail("bad_request", "That request could not be read.", 400);
  const appId = normalizeAppId(body.appId);
  if (!appId) return fail("bad_request", "Invalid appId.", 400);

  try {
    return await handler({ env, appId, body, now: options.now ?? Date.now(), options });
  } catch (error) {
    if (error instanceof RingValidationError) {
      return fail("bad_request", error.message, 400);
    }
    throw error;
  }
}

export async function handleUpdatesAdminRequest(
  request: Request,
  url: URL,
  env: UpdatesAdminEnv,
  action: string,
  options: UpdatesAdminOptions = {},
): Promise<Response> {
  const response = await dispatchAdmin(request, url, env, action, options);
  return withNoStoreCorsHeaders(response, true, null);
}
