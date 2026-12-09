import { fetchAdeLatestRelease } from "../../desktop/src/main/services/github/adeReleaseFeed";
import { createLatestByTrackReader } from "../../desktop/src/shared/latestByTrack";
import { authenticate, type CallerTokenEnv } from "./callerToken";
import { fail, json } from "./cloud/http";
import { LATEST_RELEASES_PATH, type LatestReleasesResponse } from "./latestReleasesContract";
import { refuseSignedOutMachine } from "./machineGrants";
import { matchTrustedWebClientOrigin, type WebClientOriginEnv } from "./trustedOrigin";
import { findRevocation } from "./updates/killSwitch";
import { getAccountRing, resolveRingEntry } from "./updates/rolloutRings";
import { ALL_PLATFORMS, DEFAULT_APP_ID, normalizePlatform } from "./updates/types";

/**
 * `GET /releases/latest` (`latestReleasesContract.ts`).
 *
 * "Update & restart" for another machine needs the newest build on that
 * machine's own track. A desktop reads both tracks' release manifests itself;
 * the phone and ADE Web ask here, so every client gets the desktop's answer
 * and a browser never reads GitHub's release downloads, which send no CORS
 * headers.
 *
 * Ring-aware: resolves the signed-in account's rollout ring (`update_rings`,
 * `rollout_halts`, `revoked_releases`) directly from D1 so remote "Update &
 * restart" never offers a version the account's ring is not allowed to install.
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
  // Bounded like the manifests: a hung fallback must not hold every later
  // request on this isolate's one in-flight read.
  fetchStableFallback: async () => (await fetchAdeLatestRelease({
    fetchImpl: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }),
  }))?.version ?? null,
  logger: { warn: (event, data) => console.warn(event, JSON.stringify(data)) },
  minIntervalMs: READ_INTERVAL_MS,
});

export function isLatestReleasesRequest(url: URL): boolean {
  return url.pathname.replace(/\/+$/, "") === LATEST_RELEASES_PATH;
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

export async function handleLatestReleasesRequest(
  request: Request,
  env: LatestReleasesEnv,
  options: LatestReleasesOptions = {},
): Promise<Response> {
  const requestOrigin = request.headers.get("origin");
  const corsOrigin = matchTrustedWebClientOrigin(requestOrigin, env);

  const finalize = (response: Response): Response => {
    const headers = new Headers(response.headers);
    headers.set("cache-control", "private, no-store");
    appendVary(headers, "Authorization");
    if (corsOrigin) {
      headers.set("access-control-allow-origin", corsOrigin);
      appendVary(headers, "Origin");
    }
    return new Response(response.body, { status: response.status, headers });
  };

  if (request.method === "OPTIONS") {
    if (!corsOrigin) return fail("origin_not_allowed", "This origin can't read DAEX releases.", 403);
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": corsOrigin,
        "access-control-allow-headers": "authorization",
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
    const latest: LatestReleasesResponse = await readFallback();
    return finalize(json(latest));
  }

  const url = new URL(request.url);
  const platform = normalizePlatform(url.searchParams.get("platform"), ALL_PLATFORMS) ?? ALL_PLATFORMS;
  const ringName = await getAccountRing(env.DB, caller.userId, DEFAULT_APP_ID);
  const [stableResolution, betaResolution] = await Promise.all([
    resolveRingEntry(env.DB, { appId: DEFAULT_APP_ID, track: "stable", ringName, platform }),
    resolveRingEntry(env.DB, { appId: DEFAULT_APP_ID, track: "beta", ringName, platform }),
  ]);

  let githubFallback: LatestReleasesResponse | null = null;
  if (stableResolution.kind === "fallback_upstream" || betaResolution.kind === "fallback_upstream") {
    githubFallback = await readFallback();
  }

  const pickTrack = (
    resolution: typeof stableResolution,
    fallbackVersion: string | null,
  ): string | null => {
    if (resolution.kind === "halted" || resolution.kind === "revoked") return null;
    if (resolution.kind === "ring") return resolution.row.target_version;
    if (!fallbackVersion) return null;
    return findRevocation(resolution.revokedList, fallbackVersion, platform) ? null : fallbackVersion;
  };

  const latest: LatestReleasesResponse = {
    stable: pickTrack(stableResolution, githubFallback?.stable ?? null),
    beta: pickTrack(betaResolution, githubFallback?.beta ?? null),
  };
  return finalize(json(latest));
}
