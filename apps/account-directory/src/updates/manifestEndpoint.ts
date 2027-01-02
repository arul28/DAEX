/**
 * Authenticated Traffic Cop HTTP routes (`/updates/*`).
 *
 * Caching invariant (CRITICAL):
 *   - Every authenticated response sets `Cache-Control: private, no-store`
 *     and `Vary: Authorization` (preserving `Origin` when CORS applies).
 *   - Per-account and ring-resolved responses NEVER touch any module-level
 *     isolate cache. The only shared cache is `upstreamFeedCache.ts`: the
 *     host's PUBLIC upstream files by URL, settled data only. Revocations,
 *     halts and the account's ring are checked against its body on every read.
 *   - Unauthenticated / signed-out responses serve `ring_name = 'default'`
 *     (falling back cleanly to the host's upstream release feed when no D1 row
 *     exists) with `Cache-Control: no-store` and `Vary: Authorization` so
 *     instant kill switches take effect immediately and signed-out clients
 *     never break.
 */

import { authenticate, type CallerTokenEnv } from "../callerToken";
import { fail, json, readJson, withNoStoreCorsHeaders } from "../cloud/http";
import { refuseSignedOutMachine, requestMachineKey } from "../machineGrants";
import { quotaAddress } from "../sinkUtils";
import { matchTrustedWebClientOrigin, type WebClientOriginEnv } from "../trustedOrigin";
import { handleUpdatesAdminRequest, type UpdatesAdminOptions } from "./adminRoutes";
import {
  accountHashFor,
  accountOverReportLimit,
  getLayerRolloutPercent,
  machineHashFor,
  parseHealthReportBody,
  recordHealthReport,
  versionServedToRing,
  type UpdateHealthReportInput,
} from "./healthReports";
import { findRevocation } from "./killSwitch";
import { evaluateAutoBrake } from "./rolloutGuard";
import {
  getAccountInstallTiming,
  getAccountRing,
  normalizeInstallTiming,
  resolveEffectiveAccountTrack,
  resolveRingEntry,
  resolveRingTracks,
  setAccountInstallTiming,
  setAccountUpdateTrack,
  type RingResolution,
} from "./rolloutRings";
import {
  ALL_PLATFORMS,
  DEFAULT_RING_NAME,
  INSTALL_TIMINGS,
  absolutizeElectronBuilderYml,
  defaultFeedFileSpecFor,
  extractVersionFromJson,
  extractVersionFromYml,
  feedFileSpecFor,
  normalizeAppId,
  normalizePlatform,
  normalizeTrack,
  normalizeVersion,
  parseStoredLayerOffer,
  RingValidationError,
  safeParseJson,
  type EffectiveTrackTarget,
  type LayerOffer,
  type UpdateManifestResponse,
  type UpdatePolicyResponse,
  type UpdateTrack,
} from "./types";
import {
  fetchUpstreamOnce,
  reportUpdatesFailure,
  sharedUpstreamFeedCache,
  upstreamAnswer,
  type UpstreamFeedCache,
  type UpstreamFeedRead,
  type UpstreamFetchResult,
} from "./upstreamFeedCache";

export const UPDATES_PATH_PREFIX = "/updates";

const UPDATES_PUBLIC_RATE_WINDOW_MS = 60_000;
const UPDATES_PUBLIC_RATE_LIMIT_PER_MIN = 600;
const MAX_TRACKED_UPDATES_IPS = 4_096;
const updatesPublicRateByIp = new Map<string, { windowStart: number; count: number }>();

/** Test hook: clear in-isolate `/updates` public feed/manifest IP rate limits. */
export function resetUpdatesPublicRateLimitsForTests(): void {
  updatesPublicRateByIp.clear();
}

function admitUpdatesPublicByIp(request: Request, now: number): boolean {
  const rawIp = request.headers.get("cf-connecting-ip")?.trim();
  if (!rawIp) return true;
  const ip = quotaAddress(rawIp);
  let entry = updatesPublicRateByIp.get(ip);
  if (!entry || now < entry.windowStart || now - entry.windowStart >= UPDATES_PUBLIC_RATE_WINDOW_MS) {
    if (entry) updatesPublicRateByIp.delete(ip);
    if (updatesPublicRateByIp.size >= MAX_TRACKED_UPDATES_IPS) {
      for (const [k, existing] of updatesPublicRateByIp) {
        if (now < existing.windowStart || now - existing.windowStart >= UPDATES_PUBLIC_RATE_WINDOW_MS) {
          updatesPublicRateByIp.delete(k);
        }
      }
      if (updatesPublicRateByIp.size >= MAX_TRACKED_UPDATES_IPS) {
        const oldest = updatesPublicRateByIp.keys().next();
        if (!oldest.done) updatesPublicRateByIp.delete(oldest.value);
      }
    }
    entry = { windowStart: now, count: 0 };
    updatesPublicRateByIp.set(ip, entry);
  }
  if (entry.count >= UPDATES_PUBLIC_RATE_LIMIT_PER_MIN) return false;
  entry.count += 1;
  return true;
}

export type UpdatesEnv = CallerTokenEnv & WebClientOriginEnv & {
  DB: D1Database;
  CLOUD_OWNER_TOKEN?: string;
  CLERK_SECRET_KEY?: string;
};


export type UpdatesRequestOptions = UpdatesAdminOptions & {
  /** Optional upstream fetcher (injected in tests so unit tests never touch the network). */
  fetchUpstream?: (url: string) => Promise<UpstreamFetchResult | null>;
  /**
   * The public upstream cache. Defaults to the isolate's shared one when the
   * fetcher is the default; an injected `fetchUpstream` reads uncached unless
   * a cache is passed too.
   */
  upstreamCache?: UpstreamFeedCache;
  /** Host callback resolving the upstream fallback URL for `(appId, track, filename)`. */
  resolveUpstreamUrl?: (appId: string, track: UpdateTrack, filename: string) => string | null;
  /** Host callback resolving the versioned release download base URL (for absolutizing relative `.yml` asset refs). */
  resolveUpstreamReleaseBaseUrl?: (appId: string, version: string) => string | null;
  /** Host callback resolving a legacy account's fallback track when `account_update_tracks` has no row. */
  resolveFallbackTrack?: (userId: string, now: number) => Promise<UpdateTrack | null>;
  /**
   * Host check that `machineKey` is one of the account's own registered
   * machines, so a health check-in cannot invent machines to inflate failure
   * counts. Absent: any machine key of an authenticated account is accepted.
   */
  verifyMachine?: (userId: string, machineKey: string) => Promise<boolean>;
  /**
   * Host callback naming the version the upstream feed serves on `track`, for
   * a check-in from a machine its ring and `default` leave to that feed.
   * Absent or null: such check-ins do not count toward shared decisions.
   */
  resolveUpstreamVersion?: (appId: string, track: UpdateTrack) => Promise<string | null>;
  /**
   * Optional host check refusing account-scoped update writes (`PUT /updates/track`,
   * `PUT /updates/install-timing`, `POST /updates/health`) for blocked accounts so
   * blocked accounts cannot write D1 state or feed auto-brake decisions.
   */
  isAccountBlocked?: (userId: string, request?: Request) => Promise<boolean>;
  /**
   * Optional host per-account write rate limiter for Traffic Cop account writes
   * (`settings` for track/install-timing, `health` for health check-ins).
   */
  admitAccountWrite?: (userId: string, kind: "settings" | "health", now: number) => Promise<boolean>;
  /**
   * A machine newly reporting a failed or rolled-back update, with the ring it
   * is in: closed fields only, never a machine, an account or a path. The DAEX
   * host makes it a Sentry warning so a friend's broken update shows at once.
   */
  onUpdateFailureReported?: (report: UpdateFailureReport) => void;
};

/** What `onUpdateFailureReported` gets: the check-in's closed fields and the ring. */
export type UpdateFailureReport = Omit<UpdateHealthReportInput, "appId"> & { ringName: string; inAudience: boolean };

/**
 * Reads the host's public upstream file through the public cache
 * (`upstreamFeedCache.ts`). The kept copy is public data only: callers check
 * revocations, halts and the account's ring on every read.
 */
function readUpstream(url: string, db: D1Database, options: UpdatesRequestOptions): Promise<UpstreamFeedRead | null> {
  const fetchUpstream = options.fetchUpstream ?? fetchUpstreamOnce;
  const cache = options.upstreamCache ?? (options.fetchUpstream ? null : sharedUpstreamFeedCache);
  if (cache) return cache.read(url, fetchUpstream, options.onFailure, db);
  return fetchUpstream(url).then((answer) => (answer ? upstreamAnswer(answer) : null));
}

/**
 * A status no kept copy covers goes to the host's failure report. A 429 this
 * colo already reported in the last hour is only a log line: GitHub is busy,
 * the caller is told when to come back, and one report says so.
 */
function reportUpstreamStatus(
  options: UpdatesRequestOptions,
  event: string,
  upstream: Extract<UpstreamFeedRead, { kind: "answer" }>,
  meta: { appId: string; track: UpdateTrack; filename: string },
): void {
  reportUpdatesFailure(upstream.rateLimitReported ? undefined : options.onFailure, event, { ...meta, code: `http_${upstream.status}` });
}

/** A rate-limited (or resting) feed with no kept copy: busy, with when to come back. */
function upstreamBusy(retryAfterS: number | undefined): Response {
  const busy = fail("upstream_busy", "The release feed is busy right now. Try again in a few minutes.", 503);
  busy.headers.set("retry-after", String(retryAfterS ?? 60));
  return busy;
}

export function isUpdatesRequest(url: URL): boolean {
  const pathname = url.pathname.replace(/\/+$/, "");
  return pathname === UPDATES_PATH_PREFIX || pathname.startsWith(`${UPDATES_PATH_PREFIX}/`);
}

type RequiredAuthResult = { ok: true; userId: string } | { ok: false; response: Response };
type OptionalAuthResult =
  | { ok: true; authenticated: true; userId: string }
  | { ok: true; authenticated: false; userId: null }
  | { ok: false; response: Response };

async function authenticateRequired(request: Request, env: UpdatesEnv): Promise<RequiredAuthResult> {
  const caller = await authenticate(request, env);
  if (!caller.ok) {
    return {
      ok: false,
      response: caller.reason === "authentication unavailable"
        ? fail("unavailable", "Updates can't check your sign-in right now. Try again soon.", 503)
        : fail("unauthorized", "Sign in to manage update settings.", 401),
    };
  }
  const signedOut = await refuseSignedOutMachine(request, caller.userId, { DB: env.DB });
  if (signedOut) return { ok: false, response: signedOut };
  return { ok: true, userId: caller.userId };
}

async function authenticateOptional(request: Request, env: UpdatesEnv): Promise<OptionalAuthResult> {
  if (!request.headers.get("authorization")) {
    return { ok: true, authenticated: false, userId: null };
  }
  const required = await authenticateRequired(request, env);
  if (!required.ok) return required;
  return { ok: true, authenticated: true, userId: required.userId };
}

/**
 * The answering ring pin's layer offer: an account's own named-ring pin, or
 * the `default` pin (an unassigned account, or a named ring that falls back
 * to `default` for this platform). The upstream feed never has one. Halts and
 * revocations already ended resolution before `kind: "ring"`; a revocation of
 * the offered layer version itself suppresses the offer too. A `default` pin's
 * offer is further gated per account by `servedLayerOffer`.
 */
function ringLayerOffer(
  resolution: RingResolution,
  platform: string,
  onFailure?: UpdatesRequestOptions["onFailure"],
): LayerOffer | null {
  if (resolution.kind !== "ring") return null;
  const { row } = resolution;
  const answeredByOwnOrDefaultPin = row.ring_name === resolution.requestedRing || row.ring_name === DEFAULT_RING_NAME;
  if (resolution.resolvedRing !== row.ring_name || !answeredByOwnOrDefaultPin) return null;
  const offer = parseStoredLayerOffer(row.layer_offer_json, () => {
    const payload = { ring: row.ring_name, track: row.track, platform: row.platform };
    reportUpdatesFailure(onFailure, "updates.layer_offer_invalid", payload);
  });
  if (!offer) return null;
  const revoked = findRevocation(resolution.revokedList, offer.version, platform, {
    matchAnyPlatform: platform === ALL_PLATFORMS,
  });
  return revoked ? null : offer;
}

/**
 * Stable bucket 0..99 for one account's place in a track's fast-layer
 * rollout: the first 4 bytes (big-endian) of SHA-256 over
 * `<appId>:<track>:layer-rollout:<userId>`, mod 100. An account is in the
 * rollout when `bucket < percent`, so raising the percentage only adds accounts.
 */
async function layerRolloutBucket(appId: string, track: UpdateTrack, userId: string): Promise<number> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${appId}:${track}:layer-rollout:${userId}`));
  return new DataView(digest).getUint32(0, false) % 100;
}

/**
 * The layer offer this caller is served: none when signed out; an account's
 * own named-ring pin's offer as is; a `default` pin's offer (direct or by
 * fallback) only when the account's bucket is under the track's
 * `layerRolloutPercent` (default 100 on beta, 0 on stable).
 */
async function servedLayerOffer(
  db: D1Database,
  resolution: RingResolution,
  args: { appId: string; platform: string; userId: string | null; onFailure?: UpdatesRequestOptions["onFailure"] },
): Promise<LayerOffer | null> {
  if (!args.userId) return null;
  const offer = ringLayerOffer(resolution, args.platform, args.onFailure);
  if (!offer || resolution.kind !== "ring" || resolution.row.ring_name !== DEFAULT_RING_NAME) return offer;
  const { track } = resolution.row;
  const percent = await getLayerRolloutPercent(db, args.appId, track);
  if (percent <= 0) return null;
  if (percent >= 100) return offer;
  return (await layerRolloutBucket(args.appId, track, args.userId)) < percent ? offer : null;
}

function feedBaseHeaders(args: {
  ringName: string;
  resolvedRing: string;
  track: UpdateTrack;
  source?: "ring" | "github";
  version?: string | null;
  extra?: Record<string, string>;
}): Record<string, string> {
  return {
    "x-daex-update-ring": args.ringName,
    "x-daex-update-resolved-ring": args.resolvedRing,
    "x-daex-update-track": args.track,
    ...(args.source ? { "x-daex-update-source": args.source } : {}),
    ...(args.version ? { "x-daex-update-version": args.version } : {}),
    ...(args.extra ?? {}),
  };
}

function feedRevokedResponse(args: {
  appId: string;
  track: UpdateTrack;
  ringName: string;
  resolvedRing: string;
  source?: "ring" | "github";
  version: string;
  reason: string | null;
}): Response {
  return new Response(JSON.stringify({
    ok: false,
    code: "release_revoked",
    appId: args.appId,
    track: args.track,
    ring: args.resolvedRing,
    version: args.version,
    reason: args.reason,
  }), {
    status: 410,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...feedBaseHeaders({
        ringName: args.ringName,
        resolvedRing: args.resolvedRing,
        track: args.track,
        source: args.source,
        version: args.version,
        extra: { "x-daex-update-revoked": "1" },
      }),
    },
  });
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
    return withNoStoreCorsHeaders(fail("bad_request", "That method isn't allowed here.", 405), false, corsOrigin);
  }
  if (!admitUpdatesPublicByIp(request, options.now ?? Date.now())) {
    const limited = fail("rate_limited", "Too many update checks. Try again shortly.", 429);
    limited.headers.set("retry-after", "60");
    return withNoStoreCorsHeaders(limited, false, corsOrigin);
  }
  const spec = feedFileSpecFor(filename);
  if (!spec) {
    return withNoStoreCorsHeaders(fail("not_found", "Unknown update feed file.", 404), false, corsOrigin);
  }
  const appId = normalizeAppId(url.searchParams.get("appId"));
  if (!appId) {
    return withNoStoreCorsHeaders(fail("bad_request", "Invalid appId.", 400), false, corsOrigin);
  }

  const auth = await authenticateOptional(request, env);
  if (!auth.ok) return withNoStoreCorsHeaders(auth.response, true, corsOrigin);

  const ringName = auth.authenticated
    ? await getAccountRing(env.DB, auth.userId, appId)
    : DEFAULT_RING_NAME;

  const matchAnyPlatformRevocation = spec.platform === ALL_PLATFORMS;
  const resolution = await resolveRingEntry(env.DB, {
    appId,
    track,
    ringName,
    platform: spec.platform,
    matchAnyPlatformRevocation,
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
        ...feedBaseHeaders({
          ringName,
          resolvedRing: resolution.resolvedRing,
          track,
          extra: { "x-daex-update-halted": "1" },
        }),
      },
    });
    return withNoStoreCorsHeaders(response, auth.authenticated, corsOrigin);
  }

  if (resolution.kind === "revoked") {
    return withNoStoreCorsHeaders(feedRevokedResponse({
      appId,
      track,
      ringName,
      resolvedRing: resolution.resolvedRing,
      version: resolution.row.target_version,
      reason: resolution.revocation.reason,
    }), auth.authenticated, corsOrigin);
  }

  if (resolution.kind === "ring") {
    const bodyText = spec.format === "yml"
      ? resolution.row.manifest_yml
      : (resolution.row.manifest_json
        ?? JSON.stringify({
          version: resolution.row.target_version,
          tag: `v${resolution.row.target_version}`,
          track,
        }));
    if (bodyText === null) {
      return withNoStoreCorsHeaders(
        fail("manifest_not_available", `Pinned release ${resolution.row.target_version} has no ${filename} body.`, 404),
        auth.authenticated,
        corsOrigin,
      );
    }
    const response = new Response(request.method === "HEAD" ? null : bodyText, {
      status: 200,
      headers: {
        "content-type": spec.contentType,
        ...feedBaseHeaders({
          ringName,
          resolvedRing: resolution.resolvedRing,
          track,
          source: "ring",
          version: resolution.row.target_version,
        }),
      },
    });
    return withNoStoreCorsHeaders(response, auth.authenticated, corsOrigin);
  }

  // Fallback to the host's public release feed when `default` ring has no pinned D1 row yet.
  const upstreamUrl = options.resolveUpstreamUrl?.(appId, track, filename) ?? null;
  if (!upstreamUrl) {
    return withNoStoreCorsHeaders(fail("not_found", "No release pinned for this app.", 404), auth.authenticated, corsOrigin);
  }
  const upstream = await readUpstream(upstreamUrl, env.DB, options);
  if (!upstream) {
    return withNoStoreCorsHeaders(fail("upstream_unavailable", "Release feed is temporarily unavailable.", 502), auth.authenticated, corsOrigin);
  }
  // Resting after a failure a moment ago (already reported): upstream was not asked.
  if (upstream.kind === "resting") {
    return withNoStoreCorsHeaders(
      upstream.rateLimited
        ? upstreamBusy(upstream.retryAfterS)
        : fail("upstream_unavailable", "Release feed is temporarily unavailable.", 502),
      auth.authenticated,
      corsOrigin,
    );
  }
  if (upstream.status === 404) {
    return withNoStoreCorsHeaders(fail("not_found", "Release manifest not found.", 404), auth.authenticated, corsOrigin);
  }
  if (upstream.status < 200 || upstream.status >= 300) {
    reportUpstreamStatus(options, "updates.upstream_feed_status", upstream, { appId, track, filename });
    // A rate limit is busy, never a gateway error; anything else is a real upstream fault.
    return withNoStoreCorsHeaders(
      upstream.status === 429
        ? upstreamBusy(upstream.retryAfterS)
        : fail("upstream_unavailable", `Release feed answered HTTP ${upstream.status}.`, 502),
      auth.authenticated,
      corsOrigin,
    );
  }

  const upstreamVersion = spec.format === "yml"
    ? extractVersionFromYml(upstream.body)
    : extractVersionFromJson(upstream.body);
  const upstreamRevocation = findRevocation(resolution.revokedList, upstreamVersion, spec.platform, {
    matchAnyPlatform: matchAnyPlatformRevocation,
  });
  if (upstreamRevocation) {
    return withNoStoreCorsHeaders(feedRevokedResponse({
      appId,
      track,
      ringName,
      resolvedRing: DEFAULT_RING_NAME,
      source: "github",
      version: upstreamRevocation.version,
      reason: upstreamRevocation.reason,
    }), auth.authenticated, corsOrigin);
  }

  let responseBody = upstream.body;
  if (spec.format === "yml") {
    const releaseBaseUrl = upstreamVersion
      ? (options.resolveUpstreamReleaseBaseUrl?.(appId, upstreamVersion) ?? null)
      : null;
    const rewritten = absolutizeElectronBuilderYml(upstream.body, releaseBaseUrl);
    if (!rewritten.ok) {
      const payload = { appId, track, filename, reason: rewritten.reason };
      reportUpdatesFailure(options.onFailure, "updates.upstream_yml_absolutize_failed", payload);
      return withNoStoreCorsHeaders(fail("upstream_unavailable", "Upstream update manifest could not be rewritten safely.", 502), auth.authenticated, corsOrigin);
    }
    responseBody = rewritten.yml;
  }

  const response = new Response(request.method === "HEAD" ? null : responseBody, {
    status: 200,
    headers: {
      "content-type": spec.contentType,
      ...feedBaseHeaders({
        ringName,
        resolvedRing: DEFAULT_RING_NAME,
        track,
        source: "github",
        version: upstreamVersion,
      }),
    },
  });
  return withNoStoreCorsHeaders(response, auth.authenticated, corsOrigin);
}

async function handleManifestRequest(
  request: Request,
  url: URL,
  env: UpdatesEnv,
  corsOrigin: string | null,
  options: UpdatesRequestOptions,
): Promise<Response> {
  if (request.method !== "GET") {
    return withNoStoreCorsHeaders(fail("bad_request", "That method isn't allowed here.", 405), false, corsOrigin);
  }
  const now = options.now ?? Date.now();
  if (!admitUpdatesPublicByIp(request, now)) {
    const limited = fail("rate_limited", "Too many update checks. Try again shortly.", 429);
    limited.headers.set("retry-after", "60");
    return withNoStoreCorsHeaders(limited, false, corsOrigin);
  }
  const appId = normalizeAppId(url.searchParams.get("appId"));
  if (!appId) return withNoStoreCorsHeaders(fail("bad_request", "Invalid appId.", 400), false, corsOrigin);
  const platform = normalizePlatform(url.searchParams.get("platform"), ALL_PLATFORMS);
  if (!platform) return withNoStoreCorsHeaders(fail("bad_request", "Invalid platform.", 400), false, corsOrigin);
  const trackParam = url.searchParams.get("track");
  const explicitTrack = trackParam != null && trackParam !== "" ? normalizeTrack(trackParam) : null;
  if (trackParam != null && trackParam !== "" && !explicitTrack) {
    return withNoStoreCorsHeaders(fail("bad_request", "track must be 'stable' or 'beta'.", 400), false, corsOrigin);
  }

  const auth = await authenticateOptional(request, env);
  if (!auth.ok) return withNoStoreCorsHeaders(auth.response, true, corsOrigin);

  const accountTrackInfo = auth.authenticated
    ? await resolveEffectiveAccountTrack(env.DB, auth.userId, {
      fallbackTrack: options.resolveFallbackTrack ? () => options.resolveFallbackTrack!(auth.userId, now) : undefined,
    })
    : null;
  const track: UpdateTrack = explicitTrack ?? accountTrackInfo?.track ?? "stable";
  const ringName = auth.authenticated
    ? await getAccountRing(env.DB, auth.userId, appId)
    : DEFAULT_RING_NAME;

  const matchAnyPlatformRevocation = platform === ALL_PLATFORMS;
  const resolution = await resolveRingEntry(env.DB, {
    appId,
    track,
    ringName,
    platform,
    matchAnyPlatformRevocation,
  });

  // The fast-layer client sends what it runs (`currentVersion`, `layerId`).
  // It reads a halt as 503 + x-daex-update-halted and a revocation of the
  // version it runs as 410 + x-daex-update-revoked; both end with no offer.
  const currentVersion = normalizeVersion(url.searchParams.get("currentVersion"));
  if (currentVersion) {
    const rawLayerId = url.searchParams.get("layerId")?.trim() ?? "";
    const runningLayerId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(rawLayerId) ? rawLayerId : null;
    if (resolution.kind === "halted") {
      return withNoStoreCorsHeaders(new Response(JSON.stringify({
        ok: false,
        code: "rollout_halted",
        appId,
        track,
        ring: resolution.resolvedRing,
        version: null,
        layerId: null,
        reason: resolution.halt.reason,
      }), {
        status: 503,
        headers: {
          "content-type": "application/json; charset=utf-8",
          ...feedBaseHeaders({ ringName, resolvedRing: resolution.resolvedRing, track, extra: { "x-daex-update-halted": "1" } }),
        },
      }), auth.authenticated, corsOrigin);
    }
    const running = findRevocation(resolution.revokedList, currentVersion, platform, {
      matchAnyPlatform: platform === ALL_PLATFORMS,
    });
    if (running) {
      return withNoStoreCorsHeaders(new Response(JSON.stringify({
        ok: false,
        code: "release_revoked",
        appId,
        track,
        version: currentVersion,
        layerId: runningLayerId,
        reason: running.reason,
      }), {
        status: 410,
        headers: {
          "content-type": "application/json; charset=utf-8",
          ...feedBaseHeaders({
            ringName,
            resolvedRing: resolution.kind === "fallback_upstream" ? DEFAULT_RING_NAME : resolution.resolvedRing,
            track,
            version: currentVersion,
            extra: { "x-daex-update-revoked": "1" },
          }),
        },
      }), auth.authenticated, corsOrigin);
    }
  }

  const buildManifest = (overrides: Partial<UpdateManifestResponse>): Response =>
    withNoStoreCorsHeaders(json({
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
      layerOffer: null,
      ...overrides,
    } satisfies UpdateManifestResponse), auth.authenticated, corsOrigin);

  if (resolution.kind === "halted") {
    return buildManifest({
      resolvedRing: resolution.resolvedRing,
      halted: true,
      haltReason: resolution.halt.reason,
      updatedAt: resolution.halt.updatedAt,
    });
  }

  if (resolution.kind === "revoked") {
    return buildManifest({
      resolvedRing: resolution.resolvedRing,
      source: "ring",
      revoked: true,
      revokedReason: resolution.revocation.reason,
      updatedAt: resolution.row.updated_at,
    });
  }

  if (resolution.kind === "ring") {
    return buildManifest({
      resolvedRing: resolution.resolvedRing,
      source: "ring",
      targetVersion: resolution.row.target_version,
      manifestYml: resolution.row.manifest_yml,
      manifestJson: safeParseJson(resolution.row.manifest_json),
      updatedAt: resolution.row.updated_at,
      layerOffer: await servedLayerOffer(env.DB, resolution, {
        appId, platform, userId: auth.authenticated ? auth.userId : null, onFailure: options.onFailure,
      }),
    });
  }

  const spec = defaultFeedFileSpecFor(track, platform);
  const upstreamUrl = options.resolveUpstreamUrl?.(appId, track, spec.filename) ?? null;
  const upstream = upstreamUrl ? await readUpstream(upstreamUrl, env.DB, options) : null;
  if (!upstream || upstream.kind === "resting" || upstream.status < 200 || upstream.status >= 300) {
    if (upstream?.kind === "answer" && upstream.status !== 404) {
      reportUpstreamStatus(options, "updates.upstream_manifest_status", upstream, { appId, track, filename: spec.filename });
    }
    return buildManifest({});
  }

  const isYml = spec.format === "yml";
  const parsedJson = isYml ? null : safeParseJson(upstream.body);
  const upstreamVersion = isYml ? extractVersionFromYml(upstream.body) : extractVersionFromJson(parsedJson);
  const upstreamRevocation = findRevocation(resolution.revokedList, upstreamVersion, platform, {
    matchAnyPlatform: matchAnyPlatformRevocation,
  });
  if (upstreamRevocation) {
    return buildManifest({
      source: "github",
      revoked: true,
      revokedReason: upstreamRevocation.reason,
    });
  }

  let manifestYml: string | null = null;
  if (isYml) {
    const releaseBaseUrl = upstreamVersion
      ? (options.resolveUpstreamReleaseBaseUrl?.(appId, upstreamVersion) ?? null)
      : null;
    const rewritten = absolutizeElectronBuilderYml(upstream.body, releaseBaseUrl);
    if (!rewritten.ok) {
      const payload = { appId, track, filename: spec.filename, reason: rewritten.reason };
      reportUpdatesFailure(options.onFailure, "updates.upstream_yml_absolutize_failed", payload);
      return buildManifest({});
    }
    manifestYml = rewritten.yml;
  }

  return buildManifest({
    source: "github",
    targetVersion: upstreamVersion,
    manifestYml,
    manifestJson: parsedJson,
  });
}

function summarizeTrackTarget(resolution: RingResolution, layerOffer: LayerOffer | null): EffectiveTrackTarget {
  if (resolution.kind === "halted") {
    return {
      version: null,
      ring: resolution.resolvedRing,
      source: "none",
      halted: true,
      haltReason: resolution.halt.reason,
      revoked: false,
      revokedReason: null,
      layerOffer: null,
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
      layerOffer: null,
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
      layerOffer,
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
    layerOffer: null,
  };
}

async function handlePolicyRequest(
  request: Request,
  url: URL,
  env: UpdatesEnv,
  corsOrigin: string | null,
  options: UpdatesRequestOptions,
): Promise<Response> {
  const inner = async (): Promise<Response> => {
    if (request.method !== "GET") return fail("bad_request", "That method isn't allowed here.", 405);
    const appId = normalizeAppId(url.searchParams.get("appId"));
    if (!appId) return fail("bad_request", "Invalid appId.", 400);
    const platform = normalizePlatform(url.searchParams.get("platform"), ALL_PLATFORMS);
    if (!platform) return fail("bad_request", "Invalid platform.", 400);

    const auth = await authenticateRequired(request, env);
    if (!auth.ok) return auth.response;

    const now = options.now ?? Date.now();
    const [accountTrack, installTiming, ringName] = await Promise.all([
      resolveEffectiveAccountTrack(env.DB, auth.userId, {
        fallbackTrack: options.resolveFallbackTrack ? () => options.resolveFallbackTrack!(auth.userId, now) : undefined,
      }),
      getAccountInstallTiming(env.DB, auth.userId),
      getAccountRing(env.DB, auth.userId, appId),
    ]);
    const { stable: stableResolution, beta: betaResolution, revokedList } = await resolveRingTracks(env.DB, {
      appId,
      ringName,
      platform,
      matchAnyPlatformRevocation: platform === ALL_PLATFORMS,
    });

    const offerArgs = { appId, platform, userId: auth.userId, onFailure: options.onFailure };
    const [stableOffer, betaOffer] = await Promise.all([
      servedLayerOffer(env.DB, stableResolution, offerArgs),
      servedLayerOffer(env.DB, betaResolution, offerArgs),
    ]);
    const stableTarget = summarizeTrackTarget(stableResolution, stableOffer);
    const betaTarget = summarizeTrackTarget(betaResolution, betaOffer);
    const activeTarget = accountTrack.track === "beta" ? betaTarget : stableTarget;

    const response: UpdatePolicyResponse = {
      appId,
      userId: auth.userId,
      track: accountTrack.track,
      trackSource: accountTrack.source,
      trackUpdatedAt: accountTrack.updatedAt,
      installTiming: installTiming?.installTiming ?? null,
      installTimingUpdatedAt: installTiming?.updatedAt ?? null,
      ring: ringName,
      halted: activeTarget.halted,
      haltReason: activeTarget.haltReason,
      halts: {
        stable: { halted: stableTarget.halted, reason: stableTarget.haltReason },
        beta: { halted: betaTarget.halted, reason: betaTarget.haltReason },
      },
      revokedVersions: revokedList,
      effectiveTargets: {
        stable: stableTarget,
        beta: betaTarget,
      },
    };
    return json(response);
  };
  return withNoStoreCorsHeaders(await inner(), true, corsOrigin);
}

async function checkAccountBlocked(
  options: UpdatesRequestOptions,
  userId: string,
  request: Request,
  message: string,
): Promise<Response | null> {
  if (!options.isAccountBlocked) return null;
  try {
    if (await options.isAccountBlocked(userId, request)) {
      return fail("account_blocked", message, 403);
    }
    return null;
  } catch (error) {
    options.onFailure?.("updates.block_lookup_unavailable", { code: error instanceof Error ? error.name : "block_error" });
    return fail("unavailable", "DAEX can't check your account right now. Try again soon.", 503);
  }
}

async function handleSetTrackRequest(
  request: Request,
  env: UpdatesEnv,
  corsOrigin: string | null,
  options: UpdatesRequestOptions,
): Promise<Response> {
  const inner = async (): Promise<Response> => {
    if (request.method !== "PUT") return fail("bad_request", "That method isn't allowed here.", 405);
    const auth = await authenticateRequired(request, env);
    if (!auth.ok) return auth.response;
    const now = options.now ?? Date.now();
    const blocked = await checkAccountBlocked(options, auth.userId, request, "This account cannot change update settings.");
    if (blocked) return blocked;
    if (options.admitAccountWrite && !await options.admitAccountWrite(auth.userId, "settings", now)) {
      return fail("rate_limited", "Too many update setting requests. Try again soon.", 429);
    }
    const body = await readJson(request);
    const track = normalizeTrack(body?.track);
    if (!track) return fail("bad_request", "track must be 'stable' or 'beta'.", 400);
    const saved = await setAccountUpdateTrack(env.DB, auth.userId, track, now);
    options.onControlEvent?.(auth.userId, { action: "track_changed", track: saved.track }, saved.track, now);
    return json({ ok: true, track: saved.track, updatedAt: saved.updatedAt });
  };
  return withNoStoreCorsHeaders(await inner(), true, corsOrigin);
}

async function handleSetInstallTimingRequest(
  request: Request,
  env: UpdatesEnv,
  corsOrigin: string | null,
  options: UpdatesRequestOptions,
): Promise<Response> {
  const inner = async (): Promise<Response> => {
    if (request.method !== "PUT") return fail("bad_request", "That method isn't allowed here.", 405);
    const auth = await authenticateRequired(request, env);
    if (!auth.ok) return auth.response;
    const now = options.now ?? Date.now();
    const blocked = await checkAccountBlocked(options, auth.userId, request, "This account cannot change update settings.");
    if (blocked) return blocked;
    if (options.admitAccountWrite && !await options.admitAccountWrite(auth.userId, "settings", now)) {
      return fail("rate_limited", "Too many update setting requests. Try again soon.", 429);
    }
    const installTiming = normalizeInstallTiming((await readJson(request))?.installTiming);
    if (!installTiming) return fail("bad_request", `installTiming must be one of: ${INSTALL_TIMINGS.join(", ")}.`, 400);
    const saved = await setAccountInstallTiming(env.DB, auth.userId, installTiming, now);
    return json({ ok: true, installTiming: saved.installTiming, updatedAt: saved.updatedAt });
  };
  return withNoStoreCorsHeaders(await inner(), true, corsOrigin);
}

/**
 * `POST /updates/health`: one machine's check-in on the update it runs.
 * Same sign-in as `/updates/policy`, plus the machine key header; the server
 * makes the machine hash and reads the ring itself. A failing check-in runs
 * the auto-brake for its version and platform at once.
 */
async function handleHealthReportRequest(
  request: Request,
  env: UpdatesEnv,
  corsOrigin: string | null,
  options: UpdatesRequestOptions,
): Promise<Response> {
  const inner = async (): Promise<Response> => {
    if (request.method !== "POST") return fail("bad_request", "That method isn't allowed here.", 405);
    const auth = await authenticateRequired(request, env);
    if (!auth.ok) return auth.response;
    const now = options.now ?? Date.now();
    const blocked = await checkAccountBlocked(options, auth.userId, request, "This account cannot report update health.");
    if (blocked) return blocked;
    if (options.admitAccountWrite && !await options.admitAccountWrite(auth.userId, "health", now)) {
      return fail("rate_limited", "Too many health check-ins from this account. Try again later.", 429);
    }
    const machineKey = requestMachineKey(request);
    if (!machineKey) return fail("machine_key_required", "Health check-ins need this computer's machine key.", 400);
    const body = await readJson(request);
    if (!body) return fail("bad_request", "That request could not be read.", 400);
    let input: UpdateHealthReportInput;
    try {
      input = parseHealthReportBody(body);
    } catch (error) {
      if (error instanceof RingValidationError) return fail("bad_request", error.message, 400);
      throw error;
    }
    if (options.verifyMachine && !(await options.verifyMachine(auth.userId, machineKey))) {
      // A client sending a key the directory does not know (the wrong key file)
      // is silent everywhere else; this is the one place that can see it.
      options.onFailure?.("updates.health_unknown_machine", { code: "unknown_machine", platform: input.platform, track: input.track });
      return fail("unknown_machine", "This computer isn't registered to your account yet.", 403);
    }
    const [machineHash, accountHash, ringName] = await Promise.all([
      machineHashFor(input.appId, auth.userId, machineKey),
      accountHashFor(input.appId, auth.userId),
      getAccountRing(env.DB, auth.userId, input.appId),
    ]);
    if (await accountOverReportLimit(env.DB, input.appId, accountHash, now)) {
      return fail("rate_limited", "Too many health check-ins from this account. Try again later.", 429);
    }
    const served = await versionServedToRing(env.DB, { ...input, ringName });
    const inAudience = served === "upstream"
      ? (await options.resolveUpstreamVersion?.(input.appId, input.track)) === input.version
      : served;
    const stored = await recordHealthReport(env.DB, { ...input, machineHash, accountHash, ringName, inAudience, now });
    // Every machine newly turning failing is reported (in the audience or not);
    // only one in the audience can move the brake's counts.
    if (stored.newlyFailing) {
      try {
        const { appId: _appId, ...fields } = input;
        options.onUpdateFailureReported?.({ ...fields, ringName, inAudience });
      } catch (error) {
        // Reporting never costs the check-in or the brake.
        console.warn("updates.failure_report_hook_failed", error instanceof Error ? error.name : "error");
      }
    }
    if (stored.newFailure) {
      try {
        await evaluateAutoBrake(env.DB, {
          appId: input.appId,
          track: input.track,
          version: input.version,
          platform: input.platform,
          apply: true,
          now,
          hooks: options,
        });
      } catch (error) {
        // The check-in is stored; the cron's sweep retries the brake.
        options.onFailure?.("updates.auto_brake_failed", {
          code: error instanceof Error ? error.name : "brake_error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return json({ ok: true, outcome: stored.outcome });
  };
  return withNoStoreCorsHeaders(await inner(), true, corsOrigin);
}

export async function handleUpdatesRequest(
  request: Request,
  env: UpdatesEnv,
  options: UpdatesRequestOptions = {},
): Promise<Response> {
  const url = new URL(request.url);
  const [root, section, third, fourth] = url.pathname.split("/").filter(Boolean);
  if (root !== "updates") {
    return fail("not_found", "Unknown update route.", 404);
  }

  // Admin routes: no CORS, CLOUD_OWNER_TOKEN only.
  if (section === "admin" && third && fourth === undefined) {
    return handleUpdatesAdminRequest(request, url, env, third, options);
  }

  const requestOrigin = request.headers.get("origin");
  const corsOrigin = matchTrustedWebClientOrigin(requestOrigin, env);
  if (request.method === "OPTIONS") {
    if (!corsOrigin) return fail("origin_not_allowed", "This origin can't access updates.", 403);
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": corsOrigin,
        "access-control-allow-headers": "authorization, content-type, x-ade-machine-key",
        "access-control-allow-methods": "GET, HEAD, PUT, POST, OPTIONS",
        "access-control-max-age": "600",
        vary: "Origin",
      },
    });
  }
  if (requestOrigin && !corsOrigin) {
    return fail("origin_not_allowed", "This origin can't access updates.", 403);
  }

  if (section === "manifest" && third === undefined) {
    return handleManifestRequest(request, url, env, corsOrigin, options);
  }
  if (section === "policy" && third === undefined) {
    return handlePolicyRequest(request, url, env, corsOrigin, options);
  }
  if (section === "track" && third === undefined) {
    return handleSetTrackRequest(request, env, corsOrigin, options);
  }
  if (section === "install-timing" && third === undefined) {
    return handleSetInstallTimingRequest(request, env, corsOrigin, options);
  }
  if (section === "health" && third === undefined) {
    return handleHealthReportRequest(request, env, corsOrigin, options);
  }
  if (section === "feed" && third && fourth) {
    const track = normalizeTrack(third);
    if (!track) {
      return withNoStoreCorsHeaders(fail("not_found", "Unknown update track.", 404), false, corsOrigin);
    }
    return handleFeedRequest(request, url, env, track, fourth, corsOrigin, options);
  }

  return withNoStoreCorsHeaders(fail("not_found", "Unknown update route.", 404), false, corsOrigin);
}
