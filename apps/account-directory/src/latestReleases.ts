import { fetchAdeLatestRelease } from "../../desktop/src/main/services/github/adeReleaseFeed";
import { createLatestByTrackReader } from "../../desktop/src/shared/latestByTrack";
import { compareUpdateVersions } from "../../desktop/src/shared/updateVersions";
import { authenticate, type CallerTokenEnv } from "./callerToken";
import { fail, json, withNoStoreCorsHeaders } from "./cloud/http";
import { LATEST_RELEASES_PATH, type LatestReleasesResponse } from "./latestReleasesContract";
import { refuseSignedOutMachine } from "./machineGrants";
import { matchTrustedWebClientOrigin, type WebClientOriginEnv } from "./trustedOrigin";
import { findRevocation } from "./updates/killSwitch";
import { getAccountRing, resolveRingTracks } from "./updates/rolloutRings";
import { ALL_PLATFORMS, DEFAULT_APP_ID, normalizePlatform } from "./updates/types";

/**
 * `GET /releases/latest` (`latestReleasesContract.ts`).
 *
 * "Update & restart" for another machine needs the newest build on that
 * machine's own track. Ring-aware: resolves the signed-in account's rollout
 * ring (`update_rings`, `rollout_halts`, `revoked_releases`) directly from D1
 * so remote "Update & restart" never offers a version the account's ring is
 * not allowed to install.
 *
 * Caching invariant:
 *   - The module-level `reader` ONLY caches the public GitHub fallback when a
 *     track has no D1 ring pin.
 *   - Per-account / ring-resolved responses NEVER touch `reader` and ALWAYS
 *     return `Cache-Control: private, no-store` + `Vary: Authorization`.
 */

export type LatestReleasesEnv = CallerTokenEnv & WebClientOriginEnv & { DB?: D1Database };

export type LatestReleasesOptions = {
  /** Optional override for the public GitHub fallback reader (used in tests). */
  readGithubFallback?: () => Promise<LatestReleasesResponse>;
};

const READ_INTERVAL_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 8_000;

/** The parsed JSON, `null` for a 404 (a release older than its manifest); throws on other failures. */
async function fetchManifestJson(url: string): Promise<unknown | null> {
  const response = await fetch(url, {
    headers: { accept: "application/json" },
    redirect: "follow",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.json();
}

const reader = createLatestByTrackReader({
  fetchJson: fetchManifestJson,
  fetchStableFallback: async () => (await fetchAdeLatestRelease({
    fetchImpl: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }),
  }))?.version ?? null,
  logger: { warn: (event, data) => console.warn(event, JSON.stringify(data)) },
  minIntervalMs: READ_INTERVAL_MS,
});

/** The newest public build of each track, from the same 10-minute cached GitHub read (`daexUpdatesHost.ts`). */
export function readPublicLatestReleases(): Promise<LatestReleasesResponse> {
  return reader.refresh();
}

export function isLatestReleasesRequest(url: URL): boolean {
  return url.pathname.replace(/\/+$/, "") === LATEST_RELEASES_PATH;
}

export async function handleLatestReleasesRequest(
  request: Request,
  env: LatestReleasesEnv,
  options: LatestReleasesOptions = {},
): Promise<Response> {
  const requestOrigin = request.headers.get("origin");
  const corsOrigin = matchTrustedWebClientOrigin(requestOrigin, env);
  const finalize = (response: Response) => withNoStoreCorsHeaders(response, true, corsOrigin);

  if (request.method === "OPTIONS") {
    if (!corsOrigin) return fail("origin_not_allowed", "This origin can't read DAEX releases.", 403);
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": corsOrigin,
        "access-control-allow-headers": "authorization, x-ade-machine-key",
        "access-control-allow-methods": "GET, OPTIONS",
        "access-control-max-age": "600",
        vary: "Origin",
      },
    });
  }
  if (requestOrigin && !corsOrigin) return fail("origin_not_allowed", "This origin can't read DAEX releases.", 403);
  if (request.method !== "GET") return finalize(fail("bad_request", "That method isn't allowed here.", 405));

  const caller = await authenticate(request, env);
  if (!caller.ok) {
    return finalize(
      caller.reason === "authentication unavailable"
        ? fail("unavailable", "DAEX can't check your sign-in right now. Try again soon.", 503)
        : fail("unauthorized", "Sign in to DAEX to read releases.", 401),
    );
  }
  const signedOut = env.DB ? await refuseSignedOutMachine(request, caller.userId, { DB: env.DB }) : null;
  if (signedOut) return finalize(signedOut);

  const readFallback = options.readGithubFallback ?? (() => reader.refresh());
  if (!env.DB) {
    return finalize(json(await readFallback()));
  }

  const url = new URL(request.url);
  const rawPlatform = url.searchParams.get("platform");
  const platform = normalizePlatform(rawPlatform, ALL_PLATFORMS) ?? ALL_PLATFORMS;
  const matchAnyPlatformRevocation = !rawPlatform || platform === ALL_PLATFORMS;
  const ringName = await getAccountRing(env.DB, caller.userId, DEFAULT_APP_ID);
  const { stable: stableResolution, beta: betaResolution } = await resolveRingTracks(env.DB, {
    appId: DEFAULT_APP_ID,
    ringName,
    platform,
    matchAnyPlatformRevocation,
    neutralStrategy: matchAnyPlatformRevocation ? "lowest_version" : "wildcard_only",
  });

  const needsFallback = (r: typeof stableResolution): boolean =>
    r.kind === "fallback_upstream" || (r.kind === "ring" && Boolean(r.partialCoverage));
  const githubFallback = needsFallback(stableResolution) || needsFallback(betaResolution)
    ? await readFallback()
    : null;

  const resolveTrack = (
    resolution: typeof stableResolution,
    fallbackVersion: string | null,
  ): { version: string | null; blocked: boolean } => {
    if (resolution.kind === "halted" || resolution.kind === "revoked") {
      return { version: null, blocked: true };
    }
    if (resolution.kind === "ring") {
      const pinnedVersion = resolution.row.target_version;
      // When a platform-neutral lookup only has platform-specific pins (no `*`
      // row covering every OS), clamp conservatively with the upstream GitHub
      // version so neither the pinned OS nor unpinned OSes are offered a
      // version higher than their ring can install.
      if (resolution.partialCoverage) {
        if (!fallbackVersion) return { version: null, blocked: false };
        if (findRevocation(resolution.revokedList, fallbackVersion, platform, {
          matchAnyPlatform: matchAnyPlatformRevocation,
        })) {
          return { version: null, blocked: true };
        }
        return {
          version: compareUpdateVersions(fallbackVersion, pinnedVersion) < 0 ? fallbackVersion : pinnedVersion,
          blocked: false,
        };
      }
      return { version: pinnedVersion, blocked: false };
    }
    if (!fallbackVersion) return { version: null, blocked: false };
    if (findRevocation(resolution.revokedList, fallbackVersion, platform, {
      matchAnyPlatform: matchAnyPlatformRevocation,
    })) {
      return { version: null, blocked: true };
    }
    return { version: fallbackVersion, blocked: false };
  };

  const stableResult = resolveTrack(stableResolution, githubFallback?.stable ?? null);
  const betaResult = resolveTrack(betaResolution, githubFallback?.beta ?? null);
  const latest: LatestReleasesResponse = {
    stable: stableResult.version,
    beta: betaResult.version,
    ...(stableResult.blocked || betaResult.blocked
      ? { blocked: { stable: stableResult.blocked, beta: betaResult.blocked } }
      : {}),
  };
  return finalize(json(latest));
}
