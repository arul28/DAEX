import {
  BETA_FEED_MANIFEST_URL,
  LATEST_STABLE_MANIFEST_URL,
  parseReleaseManifest,
  updateTrackOfVersion,
  type UpdateTrack,
} from "./updateTrack";
import { LATEST_RELEASES_PATH, type LatestReleasesResponse } from "../../../account-directory/src/latestReleasesContract";
import {
  buildTrafficCopHeaders,
  normalizeTrafficCopBaseUrl,
  type TrafficCopAuthContext,
} from "./trafficCopClient";
import type { AutoUpdateLatestByTrack } from "./types/core";

/**
 * The newest published build of BOTH tracks, whichever one this computer
 * follows. electron-updater only reads this computer's own feed, so a Beta
 * computer never learns the newest Stable build (and the reverse); another
 * machine on the other track would then have no build to be offered.
 *
 * Each track's `release-manifest.json` is one small JSON read from GitHub's
 * release downloads (no API rate limit). Read beside the ordinary update check
 * (startup, every 30 minutes, "Check for updates"), never on its own timer.
 * A failed or unreadable answer keeps the last version that track had, so an
 * offline check never takes a known build away and never invents one.
 *
 * Shared: the desktop reads both tracks itself, and the account directory
 * reads them once for the phone and ADE Web (`GET /releases/latest`).
 */
export type LatestByTrackReader = {
  /** The last known value; null for a track never read successfully. */
  current(): AutoUpdateLatestByTrack;
  /**
   * Reads both tracks unless a read finished within `minIntervalMs`. Resolves
   * the (possibly unchanged) value; never rejects.
   */
  refresh(): Promise<AutoUpdateLatestByTrack>;
};

const TRACK_MANIFEST_URLS: Record<UpdateTrack, string> = {
  stable: LATEST_STABLE_MANIFEST_URL,
  beta: BETA_FEED_MANIFEST_URL,
};

export type LatestByTrackReadArgs = {
  /** Resolves the parsed JSON, `null` for a 404, and throws on other failures. */
  fetchJson: (url: string) => Promise<unknown | null>;
  /**
   * Stable's newest version from somewhere else, for a Stable release that
   * predates `release-manifest.json` (the manifest answers 404).
   */
  fetchStableFallback?: () => Promise<string | null>;
  logger?: { warn(event: string, data: Record<string, unknown>): void };
};

/**
 * One read of both tracks, with no state: null for a track with no answer.
 * Never rejects. The caller merges with what it keeps, after the await. A
 * Cloudflare Worker calls this per request and keeps only the settled result
 * (a Worker must never hand one request a Promise another request started).
 */
export async function readLatestByTrack(args: LatestByTrackReadArgs): Promise<AutoUpdateLatestByTrack> {
  async function readTrack(track: UpdateTrack): Promise<string | null> {
    try {
      const raw = await args.fetchJson(TRACK_MANIFEST_URLS[track]);
      if (raw === null) {
        return track === "stable" && args.fetchStableFallback
          ? validVersionOn(track, await args.fetchStableFallback())
          : null;
      }
      return validVersionOn(track, parseReleaseManifest(raw)?.version ?? null);
    } catch (error) {
      args.logger?.warn("autoUpdate.latest_by_track_read_failed", {
        track,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }
  const [stable, beta] = await Promise.all([readTrack("stable"), readTrack("beta")]);
  return { stable, beta };
}

/**
 * A long-lived process's reader (the desktop main process): coalesces
 * overlapping refreshes into one read. Not for a Cloudflare Worker, where a
 * shared in-flight Promise crosses requests; use `readLatestByTrack` there.
 */
export function createLatestByTrackReader(args: LatestByTrackReadArgs & {
  /** A "Check for updates" pressed again right away reuses the last read. */
  minIntervalMs?: number;
  nowMs?: () => number;
}): LatestByTrackReader {
  const minIntervalMs = args.minIntervalMs ?? 60_000;
  const nowMs = args.nowMs ?? (() => Date.now());
  let latest: AutoUpdateLatestByTrack = { stable: null, beta: null };
  let lastReadAtMs: number | null = null;
  let inFlight: Promise<AutoUpdateLatestByTrack> | null = null;

  async function readBoth(): Promise<AutoUpdateLatestByTrack> {
    const answered = await readLatestByTrack(args);
    // An answer replaces the old value; no answer keeps it.
    latest = { stable: answered.stable ?? latest.stable, beta: answered.beta ?? latest.beta };
    lastReadAtMs = nowMs();
    return latest;
  }

  return {
    current: () => latest,
    refresh() {
      if (inFlight) return inFlight;
      if (lastReadAtMs != null && nowMs() - lastReadAtMs < minIntervalMs) return Promise.resolve(latest);
      inFlight = readBoth().finally(() => {
        inFlight = null;
      });
      return inFlight;
    },
  };
}

/** The version, only when it really is a build of `track`; a feed that disagrees is not trusted. */
export function validVersionOn(track: UpdateTrack, version: string | null | undefined): string | null {
  const trimmed = version?.trim().replace(/^v/i, "") ?? "";
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(trimmed)) return null;
  return updateTrackOfVersion(trimmed) === track ? trimmed : null;
}

/**
 * Parses `GET /releases/latest` payload (shared by Desktop and Web).
 * When a track is explicitly marked `blocked: { stable|beta: true }` (revoked
 * or halted by Traffic Cop), clears that track to `null` instead of retaining
 * a stale cached version.
 */
export function parseLatestReleasesPayload(
  body: unknown,
  previous?: AutoUpdateLatestByTrack | null,
): LatestReleasesResponse | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const blockedRaw = record.blocked && typeof record.blocked === "object" && !Array.isArray(record.blocked)
    ? (record.blocked as Record<string, unknown>)
    : null;
  const stableBlocked = blockedRaw?.stable === true;
  const betaBlocked = blockedRaw?.beta === true;
  const read = (raw: unknown) => (typeof raw === "string" ? raw : null);
  return {
    stable: stableBlocked ? null : (validVersionOn("stable", read(record.stable)) ?? previous?.stable ?? null),
    beta: betaBlocked ? null : (validVersionOn("beta", read(record.beta)) ?? previous?.beta ?? null),
    ...(stableBlocked || betaBlocked ? { blocked: { stable: stableBlocked, beta: betaBlocked } } : {}),
  };
}

/**
 * Ring-aware `LatestByTrackReader` for Desktop's "Update other machines" list.
 *
 * Queries `GET /releases/latest` WITHOUT `?platform=` so the server resolves
 * conservatively across all platforms (`matchAnyPlatformRevocation = true`,
 * `lowest_version`), ensuring a Mac never offers a Windows-revoked build to
 * a remote Windows machine. Enforces explicit `410`/`503` kill-switch responses
 * without falling back to GitHub, coalesces concurrent refreshes, and enforces
 * `minIntervalMs` throttling identically to `createLatestByTrackReader`.
 */
export function createRingAwareLatestByTrackReader(args: {
  directoryBaseUrl: () => string | null | undefined;
  getAuthContext: () => Promise<TrafficCopAuthContext | null>;
  fetchJson: (url: string) => Promise<unknown | null>;
  fetchStableFallback?: () => Promise<string | null>;
  fetchImpl?: typeof fetch;
  logger?: { warn(event: string, data: Record<string, unknown>): void };
  minIntervalMs?: number;
  nowMs?: () => number;
}): LatestByTrackReader {
  const minIntervalMs = args.minIntervalMs ?? 60_000;
  const nowMs = args.nowMs ?? (() => Date.now());
  const githubFallback = createLatestByTrackReader({
    fetchJson: args.fetchJson,
    fetchStableFallback: args.fetchStableFallback,
    logger: args.logger,
    minIntervalMs: 0,
    nowMs,
  });
  let latest: AutoUpdateLatestByTrack = { stable: null, beta: null };
  let lastReadAtMs: number | null = null;
  let inFlight: Promise<AutoUpdateLatestByTrack> | null = null;

  async function doRefresh(): Promise<AutoUpdateLatestByTrack> {
    const base = normalizeTrafficCopBaseUrl(args.directoryBaseUrl());
    const auth = base ? await args.getAuthContext().catch(() => null) : null;
    if (base && auth?.accessToken) {
      try {
        const response = await (args.fetchImpl ?? fetch)(`${base}${LATEST_RELEASES_PATH}`, {
          method: "GET",
          headers: buildTrafficCopHeaders(auth, { accept: "application/json" }),
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
        });
        if (response.status === 410 || response.headers.get("x-daex-update-revoked") === "1") {
          await response.body?.cancel().catch(() => undefined);
          latest = { stable: null, beta: null };
          lastReadAtMs = nowMs();
          return { ...latest };
        }
        if (response.status === 503 && response.headers.get("x-daex-update-halted") === "1") {
          await response.body?.cancel().catch(() => undefined);
          latest = { stable: null, beta: null };
          lastReadAtMs = nowMs();
          return { ...latest };
        }
        if (response.ok) {
          const parsed = parseLatestReleasesPayload(await response.json().catch(() => null), latest);
          if (parsed) {
            latest = { stable: parsed.stable, beta: parsed.beta };
            lastReadAtMs = nowMs();
            return { ...latest };
          }
          args.logger?.warn("autoUpdate.latest_releases_traffic_cop_unreadable", { status: response.status });
        } else {
          await response.body?.cancel().catch(() => undefined);
          args.logger?.warn("autoUpdate.latest_releases_traffic_cop_http_error", { status: response.status });
        }
      } catch (error) {
        args.logger?.warn("autoUpdate.latest_releases_traffic_cop_fallback", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    latest = await githubFallback.refresh();
    lastReadAtMs = nowMs();
    return { ...latest };
  }

  return {
    current: () => ({ ...latest }),
    refresh() {
      if (inFlight) return inFlight;
      if (lastReadAtMs != null && nowMs() - lastReadAtMs < minIntervalMs) {
        return Promise.resolve({ ...latest });
      }
      inFlight = doRefresh().finally(() => {
        inFlight = null;
      });
      return inFlight;
    },
  };
}
