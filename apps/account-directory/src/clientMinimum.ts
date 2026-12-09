import { compareUpdateVersions } from "../../desktop/src/shared/updateVersions";
import { authenticate, type CallerTokenEnv } from "./callerToken";
import { fail } from "./cloud/http";
import {
  CLIENT_MINIMUM_LINKS,
  CLIENT_MINIMUM_PATH,
  type ClientMinimumResponse,
} from "./clientMinimumContract";
import { findRevocation } from "./updates/killSwitch";
import { getAccountRing, resolveRingEntry } from "./updates/rolloutRings";
import { ALL_PLATFORMS, DEFAULT_APP_ID, DEFAULT_RING_NAME, normalizePlatform, type UpdateTrack } from "./updates/types";

/**
 * `GET /client/minimum` (`clientMinimumContract.ts`).
 *
 * Public and read-only: the values are not secret, and a client that cannot
 * sign in (signed out, an expired token) must still learn that it has to
 * update. One D1 row (`client_minimums`, id 1) that only the owner's script
 * writes.
 *
 * Ring-aware: when called with an account bearer (or against a pinned/halted
 * `default` ring), clamps `desktop.stable` / `desktop.beta` so "Update
 * required" never demands a build higher than what the caller's rollout ring
 * is allowed to install, and never forces updates into a halted or revoked
 * release. Authenticated responses ALWAYS return `Cache-Control: private,
 * no-store` and `Vary: Authorization` and never mutate the shared cache.
 */

export type ClientMinimumEnv = { DB?: D1Database } & Partial<CallerTokenEnv>;

const CACHE_MS = 60_000;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

let cached: { at: number; value: ClientMinimumResponse } | null = null;

function emptyMinimum(): ClientMinimumResponse {
  return {
    desktop: { stable: null, beta: null },
    ios: { appStore: null, testFlight: null, betaApp: null },
    links: { ...CLIENT_MINIMUM_LINKS },
    updatedAt: null,
  };
}

function cloneMinimum(value: ClientMinimumResponse): ClientMinimumResponse {
  return {
    desktop: { stable: value.desktop.stable, beta: value.desktop.beta },
    ios: {
      appStore: value.ios.appStore ? { version: value.ios.appStore.version } : null,
      testFlight: value.ios.testFlight ? { build: value.ios.testFlight.build } : null,
      betaApp: value.ios.betaApp ? { build: value.ios.betaApp.build } : null,
    },
    links: { ...value.links },
    updatedAt: value.updatedAt,
  };
}

function version(value: unknown): string | null {
  return typeof value === "string" && VERSION.test(value.trim()) ? value.trim() : null;
}

function build(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The stored body, checked field by field: anything malformed reads as no minimum. */
export function parseClientMinimum(body: unknown, updatedAt: string | null): ClientMinimumResponse {
  const root = record(body);
  const desktop = record(root.desktop);
  const ios = record(root.ios);
  const appStore = version(record(ios.appStore).version);
  const testFlight = build(record(ios.testFlight).build);
  const betaApp = build(record(ios.betaApp).build);
  return {
    desktop: { stable: version(desktop.stable), beta: version(desktop.beta) },
    ios: {
      appStore: appStore ? { version: appStore } : null,
      testFlight: testFlight ? { build: testFlight } : null,
      betaApp: betaApp ? { build: betaApp } : null,
    },
    links: { ...CLIENT_MINIMUM_LINKS },
    updatedAt,
  };
}

async function readRawMinimum(env: ClientMinimumEnv, now: number, bypassCache: boolean): Promise<ClientMinimumResponse> {
  if (!bypassCache && cached && now - cached.at < CACHE_MS) return cloneMinimum(cached.value);
  if (!env.DB) return cloneMinimum(cached?.value ?? emptyMinimum());
  try {
    const row = await env.DB.prepare("select body, updated_at from client_minimums where id = 1")
      .first<{ body: string; updated_at: string | null }>();
    let body: unknown = null;
    try {
      body = row?.body ? JSON.parse(row.body) : null;
    } catch {
      body = null;
    }
    const value = parseClientMinimum(body, row?.updated_at ?? null);
    if (!bypassCache) cached = { at: now, value };
    return cloneMinimum(value);
  } catch (error) {
    console.warn("client_minimum.read_failed", error instanceof Error ? error.message : String(error));
    return cloneMinimum(cached?.value ?? emptyMinimum());
  }
}

async function clampTrackMinimumForRing(
  db: D1Database,
  track: UpdateTrack,
  minimum: string | null,
  ringName: string,
  platform: string,
): Promise<string | null> {
  if (!minimum) return null;
  try {
    const resolution = await resolveRingEntry(db, {
      appId: DEFAULT_APP_ID,
      track,
      ringName,
      platform,
    });
    if (resolution.kind === "halted" || resolution.kind === "revoked") return null;
    if (resolution.kind === "ring") {
      return compareUpdateVersions(minimum, resolution.row.target_version) > 0
        ? resolution.row.target_version
        : minimum;
    }
    if (findRevocation(resolution.revokedList, minimum, platform)) return null;
    return minimum;
  } catch (error) {
    console.warn("client_minimum.ring_clamp_failed", error instanceof Error ? error.message : String(error));
    return minimum;
  }
}

export function isClientMinimumRequest(url: URL): boolean {
  return url.pathname.replace(/\/+$/, "") === CLIENT_MINIMUM_PATH;
}

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-max-age": "600",
};

export async function handleClientMinimumRequest(request: Request, env: ClientMinimumEnv, now = Date.now()): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (request.method !== "GET" && request.method !== "HEAD") {
    return fail("bad_request", "That method isn't allowed here.", 405);
  }

  const hasAuthHeader = Boolean(request.headers.get("authorization"));
  let ringName = DEFAULT_RING_NAME;
  if (
    hasAuthHeader
    && env.DB
    && env.CLERK_JWKS_URL
    && env.CLERK_ISSUER
    && env.CLERK_OAUTH_CLIENT_ID
  ) {
    // Expired or invalid tokens still fall back to `default` ring so a client
    // that cannot sign in still learns whether it must update.
    const caller = await authenticate(request, env as CallerTokenEnv);
    if (caller.ok) {
      ringName = await getAccountRing(env.DB, caller.userId, DEFAULT_APP_ID);
    }
  }

  // Authenticated requests never touch the shared module-level isolate cache.
  const value = await readRawMinimum(env, now, hasAuthHeader);
  if (env.DB && (value.desktop.stable || value.desktop.beta)) {
    const url = new URL(request.url);
    const platform = normalizePlatform(url.searchParams.get("platform"), ALL_PLATFORMS) ?? ALL_PLATFORMS;
    const [stableMin, betaMin] = await Promise.all([
      clampTrackMinimumForRing(env.DB, "stable", value.desktop.stable, ringName, platform),
      clampTrackMinimumForRing(env.DB, "beta", value.desktop.beta, ringName, platform),
    ]);
    value.desktop.stable = stableMin;
    value.desktop.beta = betaMin;
  }

  return new Response(request.method === "HEAD" ? null : JSON.stringify(value), {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      "content-type": "application/json; charset=utf-8",
      "cache-control": hasAuthHeader ? "private, no-store" : "public, max-age=60",
      vary: "Authorization",
    },
  });
}
