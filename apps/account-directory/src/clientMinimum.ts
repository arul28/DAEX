import { compareUpdateVersions } from "../../desktop/src/shared/updateVersions";
import { authenticate, type CallerTokenEnv } from "./callerToken";
import { fail } from "./cloud/http";
import { reportCloudFailure } from "./cloud/store";
import {
  CLIENT_MINIMUM_LINKS,
  CLIENT_MINIMUM_PATH,
  type ClientMinimumResponse,
} from "./clientMinimumContract";
import { refuseSignedOutMachine } from "./machineGrants";
import { findRevocation } from "./updates/killSwitch";
import { getAccountRing, resolveRingTracks, type RingResolution } from "./updates/rolloutRings";
import { ALL_PLATFORMS, DEFAULT_APP_ID, DEFAULT_RING_NAME, normalizePlatform } from "./updates/types";

/**
 * `GET /client/minimum` (`clientMinimumContract.ts`).
 *
 * Public and read-only: a client that cannot sign in (signed out, an expired
 * token, or a removed machine) must still learn whether it has to update.
 *
 * Ring-aware: when called with a valid, non-signed-out account bearer, clamps
 * `desktop.stable` / `desktop.beta` against that account's rollout ring so
 * "Update required" never demands a version higher than the ring's target and
 * never forces updates into a halted or revoked release. Every response uses
 * `no-store` (`private, no-store` when authenticated) + `Vary: Authorization`
 * so instant kill switches take effect immediately with zero cross-ring bleed.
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
    } catch (error) {
      reportCloudFailure("client_minimum.parse_failed", {
        message: error instanceof Error ? error.name : "invalid_json",
      }, "updates");
      body = null;
    }
    const value = parseClientMinimum(body, row?.updated_at ?? null);
    if (!bypassCache) cached = { at: now, value };
    return cloneMinimum(value);
  } catch (error) {
    reportCloudFailure("client_minimum.read_failed", {
      message: error instanceof Error ? error.message : String(error),
    }, "updates");
    return cloneMinimum(cached?.value ?? emptyMinimum());
  }
}

function clampMinimumWithResolution(
  minimum: string | null,
  resolution: RingResolution,
  platform: string,
  matchAnyPlatform: boolean,
): string | null {
  if (!minimum) return null;
  if (resolution.kind === "halted" || resolution.kind === "revoked") return null;
  if (resolution.kind === "ring") {
    return compareUpdateVersions(minimum, resolution.row.target_version) > 0
      ? resolution.row.target_version
      : minimum;
  }
  return findRevocation(resolution.revokedList, minimum, platform, { matchAnyPlatform }) ? null : minimum;
}

export function isClientMinimumRequest(url: URL): boolean {
  return url.pathname.replace(/\/+$/, "") === CLIENT_MINIMUM_PATH;
}

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, x-ade-machine-key",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-max-age": "600",
};

export async function handleClientMinimumRequest(request: Request, env: ClientMinimumEnv, now = Date.now()): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (request.method !== "GET" && request.method !== "HEAD") {
    return fail("bad_request", "That method isn't allowed here.", 405);
  }

  const hasAuthHeader = Boolean(request.headers.get("authorization"));
  let authenticated = false;
  let ringName = DEFAULT_RING_NAME;
  let ringReadFailed = false;
  if (
    hasAuthHeader
    && env.DB
    && env.CLERK_JWKS_URL
    && env.CLERK_ISSUER
    && env.CLERK_OAUTH_CLIENT_ID
  ) {
    // Expired/invalid tokens and signed-out machines fall back to `default` ring:
    // they must still learn whether the public gate requires an update, without
    // disclosing a private account rollout ring.
    const caller = await authenticate(request, {
      CLERK_JWKS_URL: env.CLERK_JWKS_URL,
      CLERK_ISSUER: env.CLERK_ISSUER,
      CLERK_OAUTH_CLIENT_ID: env.CLERK_OAUTH_CLIENT_ID,
    });
    if (caller.ok) {
      try {
        const signedOut = await refuseSignedOutMachine(request, caller.userId, { DB: env.DB });
        if (!signedOut) {
          authenticated = true;
          ringName = await getAccountRing(env.DB, caller.userId, DEFAULT_APP_ID);
        }
      } catch (error) {
        authenticated = true;
        ringReadFailed = true;
        reportCloudFailure("client_minimum.ring_read_failed", {
          message: error instanceof Error ? error.message : String(error),
        }, "updates");
      }
    }
  }

  // Only verified authenticated callers bypass the shared isolate cache so
  // unauthenticated requests with bogus Authorization headers cannot force
  // repeated D1 reads.
  const value = await readRawMinimum(env, now, authenticated);
  if (ringReadFailed) {
    // Do not treat a failed ring lookup as a confirmed `default` assignment:
    // fail open so a private-ring user pinned below default is never blocked.
    value.desktop.stable = null;
    value.desktop.beta = null;
  } else if (env.DB && (value.desktop.stable || value.desktop.beta)) {
    const url = new URL(request.url);
    const rawPlatform = url.searchParams.get("platform");
    const platform = normalizePlatform(rawPlatform, ALL_PLATFORMS) ?? ALL_PLATFORMS;
    const matchAnyPlatformRevocation = !rawPlatform || platform === ALL_PLATFORMS;
    try {
      const { stable, beta } = await resolveRingTracks(env.DB, {
        appId: DEFAULT_APP_ID,
        ringName,
        platform,
        matchAnyPlatformRevocation,
        neutralStrategy: platform === ALL_PLATFORMS ? "lowest_version" : "wildcard_only",
      });
      value.desktop.stable = clampMinimumWithResolution(value.desktop.stable, stable, platform, matchAnyPlatformRevocation);
      value.desktop.beta = clampMinimumWithResolution(value.desktop.beta, beta, platform, matchAnyPlatformRevocation);
    } catch (error) {
      reportCloudFailure("client_minimum.ring_clamp_failed", {
        message: error instanceof Error ? error.message : String(error),
      }, "updates");
      // Fail open when ring resolution fails: never publish an unclamped global
      // minimum that could block a client behind a version its ring cannot install.
      value.desktop.stable = null;
      value.desktop.beta = null;
    }
  }

  return new Response(request.method === "HEAD" ? null : JSON.stringify(value), {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      "content-type": "application/json; charset=utf-8",
      "cache-control": authenticated ? "private, no-store" : "no-store",
      vary: "Authorization",
    },
  });
}
