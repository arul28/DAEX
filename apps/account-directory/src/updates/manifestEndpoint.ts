/**
 * Authenticated Traffic Cop HTTP routes (`/updates/*`).
 *
 * Caching invariant (CRITICAL):
 *   - Every authenticated response sets `Cache-Control: private, no-store`
 *     and `Vary: Authorization` (preserving `Origin` when CORS applies).
 *   - Per-account and ring-resolved responses NEVER touch any module-level
 *     isolate cache.
 *   - Unauthenticated / signed-out responses serve `ring_name = 'default'`
 *     (falling back cleanly to GitHub when no D1 row exists) with
 *     `Cache-Control: no-store` and `Vary: Authorization` so instant kill
 *     switches take effect immediately and signed-out clients never break.
 */

import { authenticate, readBearerToken, type CallerTokenEnv } from "../callerToken";
import { fail, json, readJson } from "../cloud/http";
import { clerkUserIdsFor } from "../cloud/phoneBeta";
import { constantTimeEqual } from "../githubApp/seal";
import { refuseSignedOutMachine } from "../machineGrants";
import { sha256Hex } from "../sinkUtils";
import { matchTrustedWebClientOrigin, type WebClientOriginEnv } from "../trustedOrigin";
import {
  findRevocation,
  listRevokedReleases,
  listRolloutHalts,
  revokeRelease,
  setRolloutHalt,
  unrevokeRelease,
} from "./killSwitch";
import {
  assignAccountToRing,
  getAccountRing,
  listAccountRingAssignments,
  listPinnedTags,
  listUpdateRings,
  pinRingReleaseBatch,
  promoteRing,
  removeAccountFromRing,
  resolveEffectiveAccountTrack,
  resolveRingEntry,
  setAccountUpdateTrack,
  unpinRingRelease,
  type PinPlatformInput,
  type RingResolution,
} from "./rolloutRings";
import {
  ALL_PLATFORMS,
  ALL_RINGS,
  ALL_TRACKS,
  DEFAULT_APP_ID,
  DEFAULT_RING_NAME,
  boundedText,
  extractVersionFromJson,
  extractVersionFromYml,
  feedFileSpecFor,
  normalizeAppId,
  normalizeHaltRingScope,
  normalizeHaltTrackScope,
  normalizePlatform,
  normalizeRingName,
  normalizeTrack,
  normalizeVersion,
  safeParseJson,
  type EffectiveTrackTarget,
  type UpdateManifestResponse,
  type UpdatePolicyResponse,
  type UpdateTrack,
} from "./types";

export const UPDATES_PATH_PREFIX = "/updates";

export type UpdatesEnv = CallerTokenEnv & WebClientOriginEnv & {
  DB: D1Database;
  CLOUD_OWNER_TOKEN?: string;
  CLERK_SECRET_KEY?: string;
};

export type UpstreamFetchResult = {
  status: number;
  body: string;
  contentType?: string;
};

export type UpdatesRequestOptions = {
  now?: number;
  /**
   * Optional upstream fetcher (used for GitHub fallback when a ring has no
   * pinned D1 row). Injected in tests so unit tests never touch the network.
   */
  fetchUpstream?: (url: string) => Promise<UpstreamFetchResult | null>;
};

const UPSTREAM_TIMEOUT_MS = 8_000;
const GITHUB_RELEASES_BASE = "https://github.com/arul28/DAEX/releases";

function upstreamFeedUrl(appId: string, track: UpdateTrack, filename: string): string | null {
  if (appId !== DEFAULT_APP_ID) return null;
  if (track === "beta") return `${GITHUB_RELEASES_BASE}/download/beta-feed/${filename}`;
  return `${GITHUB_RELEASES_BASE}/latest/download/${filename}`;
}

function platformDefaultFilename(track: UpdateTrack, platform: string): string {
  switch (platform) {
    case "darwin":
      return "latest-mac.yml";
    case "win32":
      return "latest.yml";
    case "linux-x64":
      return "latest-linux.yml";
    case "linux-arm64":
      return "latest-linux-arm64.yml";
    default:
      return track === "beta" ? "beta.json" : "release-manifest.json";
  }
}

async function defaultFetchUpstream(url: string): Promise<UpstreamFetchResult | null> {
  try {
    const response = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    const body = await response.text();
    return {
      status: response.status,
      body,
      contentType: response.headers.get("content-type") ?? undefined,
    };
  } catch {
    return null;
  }
}

function appendVary(headers: Headers, token: string): void {
  const existing = headers.get("vary");
  if (!existing) {
    headers.set("vary", token);
    return;
  }
  const parts = existing.split(",").map((part) => part.trim()).filter(Boolean);
  if (!parts.some((part) => part.toLowerCase() === token.toLowerCase())) {
    parts.push(token);
    headers.set("vary", parts.join(", "));
  }
}

function applyNoStoreHeaders(response: Response, authenticated: boolean, corsOrigin: string | null): Response {
  const headers = new Headers(response.headers);
  headers.set("cache-control", authenticated ? "private, no-store" : "no-store");
  appendVary(headers, "Authorization");
  if (corsOrigin) {
    headers.set("access-control-allow-origin", corsOrigin);
    appendVary(headers, "Origin");
  }
  return new Response(response.body, { status: response.status, headers });
}

async function ownerTokenMatches(env: Pick<UpdatesEnv, "CLOUD_OWNER_TOKEN">, request: Request): Promise<boolean | null> {
  const expected = env.CLOUD_OWNER_TOKEN?.trim();
  if (!expected) return null;
  const given = readBearerToken(request);
  if (!given) return false;
  const [left, right] = await Promise.all([sha256Hex(given), sha256Hex(expected)]);
  return constantTimeEqual(left, right);
}

export function isUpdatesRequest(url: URL): boolean {
  const pathname = url.pathname.replace(/\/+$/, "");
  return pathname === UPDATES_PATH_PREFIX || pathname.startsWith(`${UPDATES_PATH_PREFIX}/`);
}

type OptionalAuthResult =
  | { ok: true; authenticated: true; userId: string }
  | { ok: true; authenticated: false; userId: null }
  | { ok: false; response: Response };

async function authenticateOptional(request: Request, env: UpdatesEnv): Promise<OptionalAuthResult> {
  if (!request.headers.get("authorization")) {
    return { ok: true, authenticated: false, userId: null };
  }
  const caller = await authenticate(request, env);
  if (!caller.ok) {
    return {
      ok: false,
      response: caller.reason === "authentication unavailable"
        ? fail("unavailable", "DAEX can't check your sign-in right now. Try again soon.", 503)
        : fail("unauthorized", "Sign in to DAEX to read account updates.", 401),
    };
  }
  const signedOut = await refuseSignedOutMachine(request, caller.userId, { DB: env.DB });
  if (signedOut) return { ok: false, response: signedOut };
  return { ok: true, authenticated: true, userId: caller.userId };
}

async function authenticateRequired(request: Request, env: UpdatesEnv): Promise<{ ok: true; userId: string } | { ok: false; response: Response }> {
  const caller = await authenticate(request, env);
  if (!caller.ok) {
    return {
      ok: false,
      response: caller.reason === "authentication unavailable"
        ? fail("unavailable", "DAEX can't check your sign-in right now. Try again soon.", 503)
        : fail("unauthorized", "Sign in to DAEX to manage update settings.", 401),
    };
  }
  const signedOut = await refuseSignedOutMachine(request, caller.userId, { DB: env.DB });
  if (signedOut) return { ok: false, response: signedOut };
  return { ok: true, userId: caller.userId };
}

async function resolveAdminUserIds(
  env: UpdatesEnv,
  body: Record<string, unknown>,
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
  const found = await clerkUserIdsFor(env, typedEmail);
  if (found == null) {
    return { ok: false, response: fail("unavailable", "Clerk could not be asked for that email. Try again, or pass userId.", 503) };
  }
  if (!found.length) {
    return { ok: false, response: fail("not_found", "No verified DAEX account has that email.", 404) };
  }
  return { ok: true, userIds: found };
}

async function handleFeedRequest(
  request: Request,
  url: URL,
  env: UpdatesEnv,
  track: UpdateTrack,
  filename: string,
  corsOrigin: string | null,
  options: UpdatesRequestOptions,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return applyNoStoreHeaders(fail("bad_request", "That method isn't allowed here.", 405), false, corsOrigin);
  }
  const spec = feedFileSpecFor(filename);
  if (!spec) {
    return applyNoStoreHeaders(fail("not_found", "Unknown update feed file.", 404), false, corsOrigin);
  }
  const appId = normalizeAppId(url.searchParams.get("appId"));
  if (!appId) {
    return applyNoStoreHeaders(fail("bad_request", "Invalid appId.", 400), false, corsOrigin);
  }

  const auth = await authenticateOptional(request, env);
  if (!auth.ok) return applyNoStoreHeaders(auth.response, true, corsOrigin);

  const ringName = auth.authenticated
    ? await getAccountRing(env.DB, auth.userId, appId)
    : DEFAULT_RING_NAME;

  const resolution = await resolveRingEntry(env.DB, {
    appId,
    track,
    ringName,
    platform: spec.platform,
  });

  if (resolution.kind === "halted") {
    const response = new Response(JSON.stringify({
      ok: false,
      code: "rollout_halted",
      appId,
      track,
      ring: resolution.resolvedRing,
      reason: resolution.halt.reason,
    }), {
      status: 503,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-daex-update-halted": "1",
        "x-daex-update-ring": ringName,
        "x-daex-update-resolved-ring": resolution.resolvedRing,
        "x-daex-update-track": track,
      },
    });
    return applyNoStoreHeaders(response, auth.authenticated, corsOrigin);
  }

  if (resolution.kind === "revoked") {
    const response = new Response(JSON.stringify({
      ok: false,
      code: "release_revoked",
      appId,
      track,
      ring: resolution.resolvedRing,
      version: resolution.row.target_version,
      reason: resolution.revocation.reason,
    }), {
      status: 410,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-daex-update-revoked": "1",
        "x-daex-update-ring": ringName,
        "x-daex-update-resolved-ring": resolution.resolvedRing,
        "x-daex-update-track": track,
        "x-daex-update-version": resolution.row.target_version,
      },
    });
    return applyNoStoreHeaders(response, auth.authenticated, corsOrigin);
  }

  if (resolution.kind === "ring") {
    let bodyText: string | null = null;
    if (spec.format === "yml") {
      bodyText = resolution.row.manifest_yml;
    } else {
      bodyText = resolution.row.manifest_json
        ?? JSON.stringify({
          version: resolution.row.target_version,
          tag: `v${resolution.row.target_version}`,
          track,
        });
    }
    if (bodyText === null) {
      return applyNoStoreHeaders(
        fail("manifest_not_available", `Pinned release ${resolution.row.target_version} has no ${filename} body.`, 404),
        auth.authenticated,
        corsOrigin,
      );
    }
    const response = new Response(request.method === "HEAD" ? null : bodyText, {
      status: 200,
      headers: {
        "content-type": spec.contentType,
        "x-daex-update-ring": ringName,
        "x-daex-update-resolved-ring": resolution.resolvedRing,
        "x-daex-update-track": track,
        "x-daex-update-source": "ring",
        "x-daex-update-version": resolution.row.target_version,
      },
    });
    return applyNoStoreHeaders(response, auth.authenticated, corsOrigin);
  }

  // Fallback to GitHub public release feed when `default` ring has no pinned D1 row yet.
  const upstreamUrl = upstreamFeedUrl(appId, track, filename);
  if (!upstreamUrl) {
    return applyNoStoreHeaders(fail("not_found", "No release pinned for this app.", 404), auth.authenticated, corsOrigin);
  }
  const fetchUpstream = options.fetchUpstream ?? defaultFetchUpstream;
  const upstream = await fetchUpstream(upstreamUrl);
  if (!upstream) {
    return applyNoStoreHeaders(fail("upstream_unavailable", "Release feed is temporarily unavailable.", 502), auth.authenticated, corsOrigin);
  }
  if (upstream.status === 404) {
    return applyNoStoreHeaders(fail("not_found", "Release manifest not found.", 404), auth.authenticated, corsOrigin);
  }
  if (upstream.status < 200 || upstream.status >= 300) {
    return applyNoStoreHeaders(fail("upstream_unavailable", `Release feed answered HTTP ${upstream.status}.`, 502), auth.authenticated, corsOrigin);
  }

  const upstreamVersion = spec.format === "yml"
    ? extractVersionFromYml(upstream.body)
    : extractVersionFromJson(upstream.body);
  const upstreamRevocation = findRevocation(resolution.revokedList, upstreamVersion, spec.platform);
  if (upstreamRevocation) {
    const response = new Response(JSON.stringify({
      ok: false,
      code: "release_revoked",
      appId,
      track,
      ring: DEFAULT_RING_NAME,
      version: upstreamRevocation.version,
      reason: upstreamRevocation.reason,
    }), {
      status: 410,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-daex-update-revoked": "1",
        "x-daex-update-ring": ringName,
        "x-daex-update-resolved-ring": DEFAULT_RING_NAME,
        "x-daex-update-track": track,
        "x-daex-update-source": "github",
        "x-daex-update-version": upstreamRevocation.version,
      },
    });
    return applyNoStoreHeaders(response, auth.authenticated, corsOrigin);
  }

  const response = new Response(request.method === "HEAD" ? null : upstream.body, {
    status: 200,
    headers: {
      "content-type": spec.contentType,
      "x-daex-update-ring": ringName,
      "x-daex-update-resolved-ring": DEFAULT_RING_NAME,
      "x-daex-update-track": track,
      "x-daex-update-source": "github",
      ...(upstreamVersion ? { "x-daex-update-version": upstreamVersion } : {}),
    },
  });
  return applyNoStoreHeaders(response, auth.authenticated, corsOrigin);
}

async function handleManifestRequest(
  request: Request,
  url: URL,
  env: UpdatesEnv,
  corsOrigin: string | null,
  options: UpdatesRequestOptions,
): Promise<Response> {
  if (request.method !== "GET") {
    return applyNoStoreHeaders(fail("bad_request", "That method isn't allowed here.", 405), false, corsOrigin);
  }
  const appId = normalizeAppId(url.searchParams.get("appId"));
  if (!appId) return applyNoStoreHeaders(fail("bad_request", "Invalid appId.", 400), false, corsOrigin);
  const platform = normalizePlatform(url.searchParams.get("platform"), ALL_PLATFORMS);
  if (!platform) return applyNoStoreHeaders(fail("bad_request", "Invalid platform.", 400), false, corsOrigin);
  const trackParam = url.searchParams.get("track");
  const explicitTrack = trackParam != null && trackParam !== "" ? normalizeTrack(trackParam) : null;
  if (trackParam != null && trackParam !== "" && !explicitTrack) {
    return applyNoStoreHeaders(fail("bad_request", "track must be 'stable' or 'beta'.", 400), false, corsOrigin);
  }

  const auth = await authenticateOptional(request, env);
  if (!auth.ok) return applyNoStoreHeaders(auth.response, true, corsOrigin);

  const now = options.now ?? Date.now();
  const accountTrackInfo = auth.authenticated
    ? await resolveEffectiveAccountTrack(env.DB, auth.userId, now)
    : null;
  const track: UpdateTrack = explicitTrack ?? accountTrackInfo?.track ?? "stable";
  const ringName = auth.authenticated
    ? await getAccountRing(env.DB, auth.userId, appId)
    : DEFAULT_RING_NAME;

  const resolution = await resolveRingEntry(env.DB, { appId, track, ringName, platform });

  if (resolution.kind === "halted") {
    const body: UpdateManifestResponse = {
      appId,
      authenticated: auth.authenticated,
      track,
      accountTrack: accountTrackInfo?.track ?? null,
      ring: ringName,
      resolvedRing: resolution.resolvedRing,
      platform,
      source: "none",
      halted: true,
      haltReason: resolution.halt.reason,
      revoked: false,
      revokedReason: null,
      revokedVersions: resolution.revokedList,
      targetVersion: null,
      manifestYml: null,
      manifestJson: null,
      updatedAt: resolution.halt.updatedAt,
    };
    return applyNoStoreHeaders(json(body), auth.authenticated, corsOrigin);
  }

  if (resolution.kind === "revoked") {
    const body: UpdateManifestResponse = {
      appId,
      authenticated: auth.authenticated,
      track,
      accountTrack: accountTrackInfo?.track ?? null,
      ring: ringName,
      resolvedRing: resolution.resolvedRing,
      platform,
      source: "ring",
      halted: false,
      haltReason: null,
      revoked: true,
      revokedReason: resolution.revocation.reason,
      revokedVersions: resolution.revokedList,
      targetVersion: null,
      manifestYml: null,
      manifestJson: null,
      updatedAt: resolution.row.updated_at,
    };
    return applyNoStoreHeaders(json(body), auth.authenticated, corsOrigin);
  }

  if (resolution.kind === "ring") {
    const body: UpdateManifestResponse = {
      appId,
      authenticated: auth.authenticated,
      track,
      accountTrack: accountTrackInfo?.track ?? null,
      ring: ringName,
      resolvedRing: resolution.resolvedRing,
      platform,
      source: "ring",
      halted: false,
      haltReason: null,
      revoked: false,
      revokedReason: null,
      revokedVersions: resolution.revokedList,
      targetVersion: resolution.row.target_version,
      manifestYml: resolution.row.manifest_yml,
      manifestJson: safeParseJson(resolution.row.manifest_json),
      updatedAt: resolution.row.updated_at,
    };
    return applyNoStoreHeaders(json(body), auth.authenticated, corsOrigin);
  }

  // Fallback to GitHub release feed when no ring row is pinned yet.
  const filename = platformDefaultFilename(track, platform);
  const upstreamUrl = upstreamFeedUrl(appId, track, filename);
  const fetchUpstream = options.fetchUpstream ?? defaultFetchUpstream;
  const upstream = upstreamUrl ? await fetchUpstream(upstreamUrl) : null;
  if (!upstream || upstream.status < 200 || upstream.status >= 300) {
    const body: UpdateManifestResponse = {
      appId,
      authenticated: auth.authenticated,
      track,
      accountTrack: accountTrackInfo?.track ?? null,
      ring: ringName,
      resolvedRing: DEFAULT_RING_NAME,
      platform,
      source: "none",
      halted: false,
      haltReason: null,
      revoked: false,
      revokedReason: null,
      revokedVersions: resolution.revokedList,
      targetVersion: null,
      manifestYml: null,
      manifestJson: null,
      updatedAt: null,
    };
    return applyNoStoreHeaders(json(body), auth.authenticated, corsOrigin);
  }

  const isYml = filename.endsWith(".yml");
  const parsedJson = isYml ? null : safeParseJson(upstream.body);
  const upstreamVersion = isYml ? extractVersionFromYml(upstream.body) : extractVersionFromJson(parsedJson);
  const upstreamRevocation = findRevocation(resolution.revokedList, upstreamVersion, platform);
  if (upstreamRevocation) {
    const body: UpdateManifestResponse = {
      appId,
      authenticated: auth.authenticated,
      track,
      accountTrack: accountTrackInfo?.track ?? null,
      ring: ringName,
      resolvedRing: DEFAULT_RING_NAME,
      platform,
      source: "github",
      halted: false,
      haltReason: null,
      revoked: true,
      revokedReason: upstreamRevocation.reason,
      revokedVersions: resolution.revokedList,
      targetVersion: null,
      manifestYml: null,
      manifestJson: null,
      updatedAt: null,
    };
    return applyNoStoreHeaders(json(body), auth.authenticated, corsOrigin);
  }

  const body: UpdateManifestResponse = {
    appId,
    authenticated: auth.authenticated,
    track,
    accountTrack: accountTrackInfo?.track ?? null,
    ring: ringName,
    resolvedRing: DEFAULT_RING_NAME,
    platform,
    source: "github",
    halted: false,
    haltReason: null,
    revoked: false,
    revokedReason: null,
    revokedVersions: resolution.revokedList,
    targetVersion: upstreamVersion,
    manifestYml: isYml ? upstream.body : null,
    manifestJson: parsedJson,
    updatedAt: null,
  };
  return applyNoStoreHeaders(json(body), auth.authenticated, corsOrigin);
}

function summarizeTrackTarget(resolution: RingResolution): EffectiveTrackTarget {
  if (resolution.kind === "halted") {
    return {
      version: null,
      ring: resolution.resolvedRing,
      source: "none",
      halted: true,
      haltReason: resolution.halt.reason,
      revoked: false,
      revokedReason: null,
    };
  }
  if (resolution.kind === "revoked") {
    return {
      version: null,
      ring: resolution.resolvedRing,
      source: "ring",
      halted: false,
      haltReason: null,
      revoked: true,
      revokedReason: resolution.revocation.reason,
    };
  }
  if (resolution.kind === "ring") {
    return {
      version: resolution.row.target_version,
      ring: resolution.resolvedRing,
      source: "ring",
      halted: false,
      haltReason: null,
      revoked: false,
      revokedReason: null,
    };
  }
  return {
    version: null,
    ring: DEFAULT_RING_NAME,
    source: "none",
    halted: false,
    haltReason: null,
    revoked: false,
    revokedReason: null,
  };
}

async function handlePolicyRequest(
  request: Request,
  url: URL,
  env: UpdatesEnv,
  corsOrigin: string | null,
  options: UpdatesRequestOptions,
): Promise<Response> {
  if (request.method !== "GET") {
    return applyNoStoreHeaders(fail("bad_request", "That method isn't allowed here.", 405), true, corsOrigin);
  }
  const appId = normalizeAppId(url.searchParams.get("appId"));
  if (!appId) return applyNoStoreHeaders(fail("bad_request", "Invalid appId.", 400), true, corsOrigin);
  const platform = normalizePlatform(url.searchParams.get("platform"), ALL_PLATFORMS);
  if (!platform) return applyNoStoreHeaders(fail("bad_request", "Invalid platform.", 400), true, corsOrigin);

  const auth = await authenticateRequired(request, env);
  if (!auth.ok) return applyNoStoreHeaders(auth.response, true, corsOrigin);

  const now = options.now ?? Date.now();
  const [accountTrack, ringName, revokedVersions] = await Promise.all([
    resolveEffectiveAccountTrack(env.DB, auth.userId, now),
    getAccountRing(env.DB, auth.userId, appId),
    listRevokedReleases(env.DB, appId, platform),
  ]);
  const [stableResolution, betaResolution] = await Promise.all([
    resolveRingEntry(env.DB, { appId, track: "stable", ringName, platform }),
    resolveRingEntry(env.DB, { appId, track: "beta", ringName, platform }),
  ]);

  const stableTarget = summarizeTrackTarget(stableResolution);
  const betaTarget = summarizeTrackTarget(betaResolution);
  const activeTarget = accountTrack.track === "beta" ? betaTarget : stableTarget;

  const response: UpdatePolicyResponse = {
    appId,
    userId: auth.userId,
    track: accountTrack.track,
    trackSource: accountTrack.source,
    trackUpdatedAt: accountTrack.updatedAt,
    ring: ringName,
    halted: activeTarget.halted,
    haltReason: activeTarget.haltReason,
    halts: {
      stable: { halted: stableTarget.halted, reason: stableTarget.haltReason },
      beta: { halted: betaTarget.halted, reason: betaTarget.haltReason },
    },
    revokedVersions,
    effectiveTargets: {
      stable: stableTarget,
      beta: betaTarget,
    },
  };
  return applyNoStoreHeaders(json(response), true, corsOrigin);
}

async function handleSetTrackRequest(
  request: Request,
  env: UpdatesEnv,
  corsOrigin: string | null,
  options: UpdatesRequestOptions,
): Promise<Response> {
  if (request.method !== "PUT") {
    return applyNoStoreHeaders(fail("bad_request", "That method isn't allowed here.", 405), true, corsOrigin);
  }
  const auth = await authenticateRequired(request, env);
  if (!auth.ok) return applyNoStoreHeaders(auth.response, true, corsOrigin);
  const body = await readJson(request);
  const track = normalizeTrack(body?.track);
  if (!track) {
    return applyNoStoreHeaders(fail("bad_request", "track must be 'stable' or 'beta'.", 400), true, corsOrigin);
  }
  const now = options.now ?? Date.now();
  const saved = await setAccountUpdateTrack(env.DB, auth.userId, track, now);
  return applyNoStoreHeaders(json({ ok: true, track: saved.track, updatedAt: saved.updatedAt }), true, corsOrigin);
}

async function handleAdminRequest(
  request: Request,
  url: URL,
  env: UpdatesEnv,
  action: string,
  options: UpdatesRequestOptions,
): Promise<Response> {
  const allowed = await ownerTokenMatches(env, request);
  if (allowed == null) {
    return applyNoStoreHeaders(fail("unavailable", "The update admin routes aren't set up.", 503), true, null);
  }
  if (!allowed) {
    return applyNoStoreHeaders(fail("unauthorized", "That owner token isn't valid.", 401), true, null);
  }

  const now = options.now ?? Date.now();

  if (action === "pinned-tags") {
    if (request.method !== "GET") {
      return applyNoStoreHeaders(fail("bad_request", "That method isn't allowed here.", 405), true, null);
    }
    const rawApp = url.searchParams.get("appId");
    const appId = rawApp === "*" ? "*" : normalizeAppId(rawApp);
    if (!appId) return applyNoStoreHeaders(fail("bad_request", "Invalid appId.", 400), true, null);
    const summary = await listPinnedTags(env.DB, appId);
    return applyNoStoreHeaders(json({ ok: true, ...summary }), true, null);
  }

  if (action === "status") {
    if (request.method !== "GET") {
      return applyNoStoreHeaders(fail("bad_request", "That method isn't allowed here.", 405), true, null);
    }
    const appId = normalizeAppId(url.searchParams.get("appId"));
    if (!appId) return applyNoStoreHeaders(fail("bad_request", "Invalid appId.", 400), true, null);
    const [rings, assignments, halts, revokedReleases, pinned] = await Promise.all([
      listUpdateRings(env.DB, appId),
      listAccountRingAssignments(env.DB, appId),
      listRolloutHalts(env.DB, appId),
      listRevokedReleases(env.DB, appId),
      listPinnedTags(env.DB, appId),
    ]);
    return applyNoStoreHeaders(json({
      ok: true,
      appId,
      rings,
      assignments,
      halts,
      revokedReleases,
      pinnedTags: pinned.tags,
      pinnedVersions: pinned.versions,
    }), true, null);
  }

  if (request.method !== "POST") {
    return applyNoStoreHeaders(fail("bad_request", "That method isn't allowed here.", 405), true, null);
  }
  const body = await readJson(request);
  if (!body) return applyNoStoreHeaders(fail("bad_request", "That request could not be read.", 400), true, null);
  const appId = normalizeAppId(body.appId);
  if (!appId) return applyNoStoreHeaders(fail("bad_request", "Invalid appId.", 400), true, null);

  if (action === "assign-account") {
    const ringName = normalizeRingName(body.ringName);
    if (!ringName) return applyNoStoreHeaders(fail("bad_request", "Invalid ringName.", 400), true, null);
    const resolved = await resolveAdminUserIds(env, body);
    if (!resolved.ok) return applyNoStoreHeaders(resolved.response, true, null);
    const note = boundedText(body.note, 500);
    const assigned = [];
    for (const userId of resolved.userIds) {
      assigned.push(await assignAccountToRing(env.DB, { appId, userId, ringName, note, now }));
    }
    return applyNoStoreHeaders(json({ ok: true, assigned }), true, null);
  }

  if (action === "remove-account") {
    const resolved = await resolveAdminUserIds(env, body);
    if (!resolved.ok) return applyNoStoreHeaders(resolved.response, true, null);
    let removed = 0;
    for (const userId of resolved.userIds) {
      removed += (await removeAccountFromRing(env.DB, { appId, userId })).removed;
    }
    return applyNoStoreHeaders(json({ ok: true, userIds: resolved.userIds, removed }), true, null);
  }

  if (action === "pin-release") {
    const track = normalizeTrack(body.track);
    if (!track) return applyNoStoreHeaders(fail("bad_request", "track must be 'stable' or 'beta'.", 400), true, null);
    const ringName = normalizeRingName(body.ringName);
    if (!ringName) return applyNoStoreHeaders(fail("bad_request", "Invalid ringName.", 400), true, null);
    const targetVersion = normalizeVersion(body.targetVersion);
    if (!targetVersion) return applyNoStoreHeaders(fail("bad_request", "Invalid targetVersion.", 400), true, null);

    let platforms: PinPlatformInput[];
    if (Array.isArray(body.platforms) && body.platforms.length > 0) {
      platforms = [];
      for (const entry of body.platforms) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          return applyNoStoreHeaders(fail("bad_request", "Each platforms entry must be an object.", 400), true, null);
        }
        const record = entry as Record<string, unknown>;
        const platform = normalizePlatform(record.platform, ALL_PLATFORMS);
        if (!platform) return applyNoStoreHeaders(fail("bad_request", "Invalid platform in platforms array.", 400), true, null);
        platforms.push({
          platform,
          manifestYml: typeof record.manifestYml === "string" ? record.manifestYml : null,
          manifestJson: typeof record.manifestJson === "string" || (record.manifestJson && typeof record.manifestJson === "object" && !Array.isArray(record.manifestJson))
            ? (record.manifestJson as string | Record<string, unknown>)
            : null,
        });
      }
    } else {
      const platform = normalizePlatform(body.platform, ALL_PLATFORMS);
      if (!platform) return applyNoStoreHeaders(fail("bad_request", "Invalid platform.", 400), true, null);
      platforms = [{
        platform,
        manifestYml: typeof body.manifestYml === "string" ? body.manifestYml : null,
        manifestJson: typeof body.manifestJson === "string" || (body.manifestJson && typeof body.manifestJson === "object" && !Array.isArray(body.manifestJson))
          ? (body.manifestJson as string | Record<string, unknown>)
          : null,
      }];
    }

    try {
      const pinned = await pinRingReleaseBatch(env.DB, {
        appId,
        track,
        ringName,
        targetVersion,
        platforms,
        now,
      });
      return applyNoStoreHeaders(json({ ok: true, pinned }), true, null);
    } catch (error) {
      return applyNoStoreHeaders(
        fail("bad_request", error instanceof Error ? error.message : "Invalid pin-release payload.", 400),
        true,
        null,
      );
    }
  }

  if (action === "unpin-release") {
    const track = normalizeTrack(body.track);
    if (!track) return applyNoStoreHeaders(fail("bad_request", "track must be 'stable' or 'beta'.", 400), true, null);
    const ringName = normalizeRingName(body.ringName);
    if (!ringName) return applyNoStoreHeaders(fail("bad_request", "Invalid ringName.", 400), true, null);
    const platform = body.platform === undefined || body.platform === null || body.platform === ""
      ? null
      : normalizePlatform(body.platform);
    if (body.platform !== undefined && body.platform !== null && body.platform !== "" && !platform) {
      return applyNoStoreHeaders(fail("bad_request", "Invalid platform.", 400), true, null);
    }
    const { removed } = await unpinRingRelease(env.DB, { appId, track, ringName, platform });
    return applyNoStoreHeaders(json({ ok: true, removed }), true, null);
  }

  if (action === "promote-ring") {
    const track = normalizeTrack(body.track);
    if (!track) return applyNoStoreHeaders(fail("bad_request", "track must be 'stable' or 'beta'.", 400), true, null);
    const fromRing = normalizeRingName(body.fromRing);
    const toRing = normalizeRingName(body.toRing);
    if (!fromRing || !toRing || fromRing === toRing) {
      return applyNoStoreHeaders(fail("bad_request", "fromRing and toRing must be distinct valid ring names.", 400), true, null);
    }
    const platforms = Array.isArray(body.platforms)
      ? body.platforms.filter((value): value is string => typeof value === "string")
      : undefined;
    const result = await promoteRing(env.DB, { appId, track, fromRing, toRing, platforms, now });
    if (!result.ok) {
      const status = result.code === "source_ring_empty" ? 404 : 409;
      return applyNoStoreHeaders(fail(result.code, result.message, status), true, null);
    }
    return applyNoStoreHeaders(json({ ok: true, targetVersion: result.targetVersion, promoted: result.promoted }), true, null);
  }

  if (action === "revoke") {
    const version = normalizeVersion(body.version);
    if (!version) return applyNoStoreHeaders(fail("bad_request", "Invalid version.", 400), true, null);
    const platform = normalizePlatform(body.platform, ALL_PLATFORMS);
    if (!platform) return applyNoStoreHeaders(fail("bad_request", "Invalid platform.", 400), true, null);
    const reason = boundedText(body.reason, 500);
    const revoked = await revokeRelease(env.DB, { appId, version, platform, reason, now });
    return applyNoStoreHeaders(json({ ok: true, revoked }), true, null);
  }

  if (action === "unrevoke") {
    const version = normalizeVersion(body.version);
    if (!version) return applyNoStoreHeaders(fail("bad_request", "Invalid version.", 400), true, null);
    const platform = normalizePlatform(body.platform, ALL_PLATFORMS);
    if (!platform) return applyNoStoreHeaders(fail("bad_request", "Invalid platform.", 400), true, null);
    const { removed } = await unrevokeRelease(env.DB, { appId, version, platform });
    return applyNoStoreHeaders(json({ ok: true, removed }), true, null);
  }

  if (action === "halt" || action === "resume") {
    const track = normalizeHaltTrackScope(body.track, ALL_TRACKS);
    if (!track) return applyNoStoreHeaders(fail("bad_request", "track must be 'stable', 'beta', or '*'.", 400), true, null);
    const ringName = normalizeHaltRingScope(body.ringName, ALL_RINGS);
    if (!ringName) return applyNoStoreHeaders(fail("bad_request", "Invalid ringName.", 400), true, null);
    const reason = action === "halt" ? boundedText(body.reason, 500) : null;
    const state = await setRolloutHalt(env.DB, {
      appId,
      track,
      ringName,
      halted: action === "halt",
      reason,
      now,
    });
    return applyNoStoreHeaders(json({ ok: true, halt: state }), true, null);
  }

  return applyNoStoreHeaders(fail("not_found", "Unknown update admin route.", 404), true, null);
}

export async function handleUpdatesRequest(
  request: Request,
  env: UpdatesEnv,
  options: UpdatesRequestOptions = {},
): Promise<Response> {
  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] !== "updates") {
    return fail("not_found", "Unknown update route.", 404);
  }

  // Admin routes: no CORS, CLOUD_OWNER_TOKEN only.
  if (parts[1] === "admin" && parts.length === 3) {
    return handleAdminRequest(request, url, env, parts[2]!, options);
  }

  const requestOrigin = request.headers.get("origin");
  const corsOrigin = matchTrustedWebClientOrigin(requestOrigin, env);
  if (request.method === "OPTIONS") {
    if (!corsOrigin) return fail("origin_not_allowed", "This origin can't access DAEX updates.", 403);
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": corsOrigin,
        "access-control-allow-headers": "authorization, content-type",
        "access-control-allow-methods": "GET, HEAD, PUT, OPTIONS",
        "access-control-max-age": "600",
        vary: "Origin",
      },
    });
  }
  if (requestOrigin && !corsOrigin) {
    return fail("origin_not_allowed", "This origin can't access DAEX updates.", 403);
  }

  if (parts.length === 2 && parts[1] === "manifest") {
    return handleManifestRequest(request, url, env, corsOrigin, options);
  }
  if (parts.length === 2 && parts[1] === "policy") {
    return handlePolicyRequest(request, url, env, corsOrigin, options);
  }
  if (parts.length === 2 && parts[1] === "track") {
    return handleSetTrackRequest(request, env, corsOrigin, options);
  }
  if (parts.length === 4 && parts[1] === "feed") {
    const track = normalizeTrack(parts[2]);
    if (!track) {
      return applyNoStoreHeaders(fail("not_found", "Unknown update track.", 404), false, corsOrigin);
    }
    return handleFeedRequest(request, url, env, track, parts[3]!, corsOrigin, options);
  }

  return applyNoStoreHeaders(fail("not_found", "Unknown update route.", 404), false, corsOrigin);
}
