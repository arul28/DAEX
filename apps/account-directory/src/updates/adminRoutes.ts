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
} from "./types";

export type UpdatesAdminEnv = {
  DB: D1Database;
  CLOUD_OWNER_TOKEN?: string;
};

export type UpdatesAdminOptions = {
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
  resolveEmailUserIds?: (email: string) => Promise<string[] | null>,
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
  if (!resolveEmailUserIds) {
    return { ok: false, response: fail("unavailable", "Email lookup isn't configured on this server. Pass userId instead.", 503) };
  }
  let found: string[] | null = null;
  try {
    found = await resolveEmailUserIds(typedEmail);
  } catch (error) {
    console.warn("updates.email_lookup_failed", error instanceof Error ? error.message : String(error));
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
    const resolved = await resolveAdminUserIds(body, options.resolveEmailUserIds);
    if (!resolved.ok) return resolved.response;
    const note = boundedText(body.note, MAX_NOTE_CHARS);
    const assigned = [];
    for (const userId of resolved.userIds) {
      assigned.push(await assignAccountToRing(env.DB, { appId, userId, ringName, note, now }));
    }
    return json({ ok: true, assigned });
  },

  "remove-account": async ({ env, appId, body, options }) => {
    const resolved = await resolveAdminUserIds(body, options.resolveEmailUserIds);
    if (!resolved.ok) return resolved.response;
    let removed = 0;
    for (const userId of resolved.userIds) {
      removed += (await removeAccountFromRing(env.DB, { appId, userId })).removed;
    }
    return json({ ok: true, userIds: resolved.userIds, removed });
  },

  "pin-release": async ({ env, appId, body, now }) => {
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
      now,
    });
    return json({ ok: true, pinned });
  },

  "unpin-release": async ({ env, appId, body }) => {
    const track = normalizeTrack(body.track);
    if (!track) return fail("bad_request", "track must be 'stable' or 'beta'.", 400);
    const ringName = normalizeRingName(body.ringName);
    if (!ringName) return fail("bad_request", "Invalid ringName.", 400);
    const hasPlatform = body.platform !== undefined && body.platform !== null && body.platform !== "";
    const platform = hasPlatform ? normalizePlatform(body.platform) : null;
    if (hasPlatform && !platform) return fail("bad_request", "Invalid platform.", 400);
    const { removed } = await unpinRingRelease(env.DB, { appId, track, ringName, platform });
    return json({ ok: true, removed });
  },

  "promote-ring": async ({ env, appId, body, now }) => {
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
    const result = await promoteRing(env.DB, { appId, track, fromRing, toRing, platforms, now });
    if (!result.ok) {
      return fail(result.code, result.message, result.code === "source_ring_empty" ? 404 : 409);
    }
    return json({ ok: true, targetVersion: result.targetVersion, promoted: result.promoted });
  },

  revoke: async ({ env, appId, body, now }) => {
    const version = normalizeVersion(body.version);
    if (!version) return fail("bad_request", "Invalid version.", 400);
    const platform = normalizePlatform(body.platform, ALL_PLATFORMS);
    if (!platform) return fail("bad_request", "Invalid platform.", 400);
    const reason = boundedText(body.reason, MAX_REASON_CHARS);
    const revoked = await revokeRelease(env.DB, { appId, version, platform, reason, now });
    return json({ ok: true, revoked });
  },

  unrevoke: async ({ env, appId, body }) => {
    const version = normalizeVersion(body.version);
    if (!version) return fail("bad_request", "Invalid version.", 400);
    const platform = normalizePlatform(body.platform, ALL_PLATFORMS);
    if (!platform) return fail("bad_request", "Invalid platform.", 400);
    const { removed } = await unrevokeRelease(env.DB, { appId, version, platform });
    return json({ ok: true, removed });
  },

  halt: async ({ env, appId, body, now }) => {
    const track = normalizeHaltTrackScope(body.track, ALL_TRACKS);
    if (!track) return fail("bad_request", "track must be 'stable', 'beta', or '*'.", 400);
    const ringName = normalizeHaltRingScope(body.ringName, ALL_RINGS);
    if (!ringName) return fail("bad_request", "Invalid ringName.", 400);
    const reason = boundedText(body.reason, MAX_REASON_CHARS);
    const halt = await setRolloutHalt(env.DB, { appId, track, ringName, halted: true, reason, now });
    return json({ ok: true, halt });
  },

  resume: async ({ env, appId, body, now }) => {
    const track = normalizeHaltTrackScope(body.track, ALL_TRACKS);
    if (!track) return fail("bad_request", "track must be 'stable', 'beta', or '*'.", 400);
    const ringName = normalizeHaltRingScope(body.ringName, ALL_RINGS);
    if (!ringName) return fail("bad_request", "Invalid ringName.", 400);
    const halt = await setRolloutHalt(env.DB, { appId, track, ringName, halted: false, reason: null, now });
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

  if (action === "status") {
    if (request.method !== "GET") return fail("bad_request", "That method isn't allowed here.", 405);
    const appId = normalizeAppId(url.searchParams.get("appId"));
    if (!appId) return fail("bad_request", "Invalid appId.", 400);
    const [rings, assignments, halts, revokedReleases] = await Promise.all([
      listUpdateRings(env.DB, appId),
      listAccountRingAssignments(env.DB, appId),
      listRolloutHalts(env.DB, appId),
      listRevokedReleases(env.DB, appId),
    ]);
    const pinned = summarizePinnedVersions(rings);
    return json({
      ok: true,
      appId,
      rings,
      assignments,
      halts,
      revokedReleases,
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
