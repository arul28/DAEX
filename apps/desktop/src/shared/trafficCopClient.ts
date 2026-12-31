import { ACCOUNT_MACHINE_KEY_HEADER } from "./accountDirectory";
import {
  BETA_FEED_MANIFEST_URL,
  LATEST_STABLE_MANIFEST_URL,
  normalizeUpdateTrack,
  parseReleaseManifest,
  type ReleaseManifest,
  type UpdateTrack,
} from "./updateTrack";
import type { UpdateInstallTiming } from "./types/core";
import type { UpdateFailureReason, UpdateHealthOutcome, UpdateKind } from "./updateHealth";
import { normalizeUpdateInstallTiming } from "./updateInstallTiming";
import { compareUpdateVersions } from "./updateVersions";

/**
 * Shared HTTP client for the account-directory Traffic Cop (`/updates/*`).
 *
 * Pure and dependency-injected (no Electron, no Node fs): usable from Desktop
 * main, Brain, CLI, and Web. Every call is bounded with a timeout and never
 * leaks credentials to non-directory origins.
 */

export const TRAFFIC_COP_APP_ID = "daex";
export const TRAFFIC_COP_TIMEOUT_MS = 10_000;

export type TrafficCopPlatform = "darwin" | "win32" | "linux-x64" | "linux-arm64";

export type TrafficCopRevokedRelease = {
  appId: string;
  version: string;
  platform: string;
  reason: string | null;
  revokedAt: number;
};

export type TrafficCopTrackTarget = {
  version: string | null;
  ring: string;
  source: "ring" | "github" | "none";
  halted: boolean;
  haltReason: string | null;
  revoked: boolean;
  revokedReason: string | null;
};

export type TrafficCopUpdatePolicy = {
  appId: string;
  userId: string;
  track: UpdateTrack;
  trackSource: "account" | "heartbeat_fallback" | "default";
  trackUpdatedAt: number | null;
  /** Null: the account has none yet, or the server is older. Each computer then keeps its own. */
  installTiming: UpdateInstallTiming | null;
  ring: string;
  halted: boolean;
  haltReason: string | null;
  halts: Record<UpdateTrack, { halted: boolean; reason: string | null }>;
  revokedVersions: TrafficCopRevokedRelease[];
  effectiveTargets: Record<UpdateTrack, TrafficCopTrackTarget>;
};

export type TrafficCopAuthContext = {
  accessToken?: string | null;
  machineKey?: string | null;
};

export type TrafficCopFeedSignal =
  | { kind: "revoked"; version: string | null; reason: string | null }
  | { kind: "halted"; reason: string | null }
  | null;

export function trafficCopPlatformSlug(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): TrafficCopPlatform {
  if (platform === "darwin") return "darwin";
  if (platform === "win32") return "win32";
  return arch === "arm64" ? "linux-arm64" : "linux-x64";
}

export function normalizeTrafficCopBaseUrl(baseUrl: string | null | undefined): string | null {
  const trimmed = baseUrl?.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/**
 * Base URL passed to electron-updater's generic provider for a given track.
 * electron-updater requests `${url}/latest-mac.yml`, `${url}/latest.yml`, etc.
 */
export function trafficCopFeedBaseUrl(
  directoryBaseUrl: string | null | undefined,
  track: UpdateTrack,
): string | null {
  const base = normalizeTrafficCopBaseUrl(directoryBaseUrl);
  if (!base) return null;
  return `${base}/updates/feed/${track}`;
}

export function buildTrafficCopHeaders(
  auth?: TrafficCopAuthContext | null,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  const token = auth?.accessToken?.trim();
  if (token) headers.authorization = `Bearer ${token}`;
  const machineKey = auth?.machineKey?.trim();
  if (machineKey) headers[ACCOUNT_MACHINE_KEY_HEADER] = machineKey;
  return headers;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseTrackTarget(raw: unknown): TrafficCopTrackTarget {
  const rec = asRecord(raw);
  const source = rec?.source === "ring" || rec?.source === "github" ? rec.source : "none";
  return {
    version: stringOrNull(rec?.version),
    ring: stringOrNull(rec?.ring) ?? "default",
    source,
    halted: rec?.halted === true,
    haltReason: stringOrNull(rec?.haltReason),
    revoked: rec?.revoked === true,
    revokedReason: stringOrNull(rec?.revokedReason),
  };
}

export function parseTrafficCopPolicy(raw: unknown): TrafficCopUpdatePolicy | null {
  const root = asRecord(raw);
  if (!root) return null;
  const track = normalizeUpdateTrack(root.track);
  if (!track) return null;
  const trackSource = root.trackSource === "account"
    || root.trackSource === "heartbeat_fallback"
    || root.trackSource === "default"
    ? root.trackSource
    : "default";
  const haltsRec = asRecord(root.halts);
  const stableHalt = asRecord(haltsRec?.stable);
  const betaHalt = asRecord(haltsRec?.beta);
  const targetsRec = asRecord(root.effectiveTargets);
  const revokedList: TrafficCopRevokedRelease[] = [];
  if (Array.isArray(root.revokedVersions)) {
    for (const entry of root.revokedVersions) {
      const rec = asRecord(entry);
      const version = stringOrNull(rec?.version);
      if (!version) continue;
      revokedList.push({
        appId: stringOrNull(rec?.appId) ?? TRAFFIC_COP_APP_ID,
        version,
        platform: stringOrNull(rec?.platform) ?? "*",
        reason: stringOrNull(rec?.reason),
        revokedAt: numberOrNull(rec?.revokedAt) ?? 0,
      });
    }
  }
  return {
    appId: stringOrNull(root.appId) ?? TRAFFIC_COP_APP_ID,
    userId: stringOrNull(root.userId) ?? "",
    track,
    trackSource,
    trackUpdatedAt: numberOrNull(root.trackUpdatedAt),
    installTiming: normalizeUpdateInstallTiming(root.installTiming),
    ring: stringOrNull(root.ring) ?? "default",
    halted: root.halted === true,
    haltReason: stringOrNull(root.haltReason),
    halts: {
      stable: {
        halted: stableHalt?.halted === true,
        reason: stringOrNull(stableHalt?.reason),
      },
      beta: {
        halted: betaHalt?.halted === true,
        reason: stringOrNull(betaHalt?.reason),
      },
    },
    revokedVersions: revokedList,
    effectiveTargets: {
      stable: parseTrackTarget(targetsRec?.stable),
      beta: parseTrackTarget(targetsRec?.beta),
    },
  };
}

export function revokedVersionsForPlatform(
  revokedVersions: readonly TrafficCopRevokedRelease[],
  platform: TrafficCopPlatform,
): string[] {
  return revokedVersions
    .filter((entry) => entry.platform === "*" || entry.platform === platform)
    .map((entry) => entry.version);
}

export function findRevokedReleaseInPolicy(
  revokedVersions: readonly TrafficCopRevokedRelease[],
  version: string | null | undefined,
  platform: TrafficCopPlatform | "*" = "*",
): TrafficCopRevokedRelease | null {
  const trimmed = version?.trim();
  if (!trimmed) return null;
  for (const entry of revokedVersions) {
    if (compareUpdateVersions(entry.version, trimmed) !== 0) continue;
    if (platform === "*" || entry.platform === "*" || entry.platform === platform) {
      return entry;
    }
  }
  return null;
}

/**
 * Classifies an error thrown by `electron-updater` (HttpError) or `fetch`
 * against `/updates/feed/:track/:filename` into an explicit Traffic Cop
 * kill-switch signal (`revoked` on HTTP 410, `halted` on HTTP 503 with
 * `rollout_halted` / `x-daex-update-halted`), or `null` for ordinary errors.
 */
export function classifyTrafficCopFeedError(error: unknown): TrafficCopFeedSignal {
  if (!error) return null;
  const obj = typeof error === "object" ? (error as Record<string, unknown>) : null;
  const statusCode = typeof obj?.statusCode === "number"
    ? obj.statusCode
    : typeof obj?.status === "number"
      ? obj.status
      : null;
  const message = error instanceof Error ? error.message : String(error);
  const rawDescription = typeof obj?.description === "string" ? obj.description : "";
  const combined = `${message}\n${rawDescription}`;

  let parsedBody: Record<string, unknown> | null = null;
  const jsonStart = combined.indexOf("{");
  const jsonEnd = combined.lastIndexOf("}");
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      parsedBody = asRecord(JSON.parse(combined.slice(jsonStart, jsonEnd + 1)));
    } catch {
      parsedBody = null;
    }
  }
  const code = stringOrNull(parsedBody?.code);
  const reason = stringOrNull(parsedBody?.reason);
  const version = stringOrNull(parsedBody?.version);

  const headersObj = asRecord(obj?.headers) ?? asRecord(asRecord(obj?.response)?.headers);
  const headerRevoked = headersObj?.["x-daex-update-revoked"] === "1";
  const headerHalted = headersObj?.["x-daex-update-halted"] === "1";

  if (
    statusCode === 410
    || headerRevoked
    || code === "release_revoked"
    || (/\b410\b/.test(message) && /release_revoked|revoked|gone/i.test(combined))
  ) {
    return { kind: "revoked", version, reason };
  }
  if (
    headerHalted
    || code === "rollout_halted"
    || (statusCode === 503 && /rollout_halted|x-daex-update-halted/i.test(combined))
  ) {
    return { kind: "halted", reason };
  }
  return null;
}

export async function fetchTrafficCopPolicy(args: {
  baseUrl: string;
  accessToken: string;
  machineKey?: string | null;
  platform?: TrafficCopPlatform;
  appId?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<TrafficCopUpdatePolicy> {
  const base = normalizeTrafficCopBaseUrl(args.baseUrl);
  if (!base) throw new Error("traffic_cop_no_base_url");
  const platform = args.platform ?? trafficCopPlatformSlug();
  const appId = args.appId?.trim() || TRAFFIC_COP_APP_ID;
  const url = `${base}/updates/policy?appId=${encodeURIComponent(appId)}&platform=${encodeURIComponent(platform)}`;
  const response = await (args.fetchImpl ?? fetch)(url, {
    method: "GET",
    headers: buildTrafficCopHeaders(
      { accessToken: args.accessToken, machineKey: args.machineKey },
      { accept: "application/json" },
    ),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(args.timeoutMs ?? TRAFFIC_COP_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw Object.assign(new Error(`traffic_cop_policy_http_${response.status}`), {
      status: response.status,
    });
  }
  const parsed = parseTrafficCopPolicy(await response.json());
  if (!parsed) throw new Error("traffic_cop_policy_invalid");
  return parsed;
}

type AccountWriteArgs = {
  baseUrl: string;
  accessToken: string;
  machineKey?: string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

/** A refused write throws an Error with the answer's `status`. */
async function putAccountChoice(
  args: AccountWriteArgs,
  route: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  const base = normalizeTrafficCopBaseUrl(args.baseUrl);
  if (!base) throw new Error("traffic_cop_no_base_url");
  const response = await (args.fetchImpl ?? fetch)(`${base}/updates/${route}`, {
    method: "PUT",
    headers: buildTrafficCopHeaders(
      { accessToken: args.accessToken, machineKey: args.machineKey },
      { accept: "application/json", "content-type": "application/json" },
    ),
    body: JSON.stringify(body),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(args.timeoutMs ?? TRAFFIC_COP_TIMEOUT_MS),
  });
  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    let code: string | null = null;
    try {
      const errBody = asRecord(await response.json());
      const nested = asRecord(errBody?.error);
      const msg = stringOrNull(nested?.message) ?? stringOrNull(errBody?.message) ?? stringOrNull(errBody?.error);
      code = stringOrNull(nested?.code) ?? stringOrNull(errBody?.code) ?? stringOrNull(errBody?.error);
      if (msg) detail = msg;
    } catch {
      // Non-JSON error response.
    }
    throw Object.assign(new Error(detail), { status: response.status, ...(code ? { code } : {}) });
  }
  return asRecord(await response.json());
}

export async function setTrafficCopAccountTrack(
  args: AccountWriteArgs & { track: UpdateTrack },
): Promise<{ ok: true; track: UpdateTrack; updatedAt: number }> {
  const body = await putAccountChoice(args, "track", { track: args.track });
  return {
    ok: true,
    track: normalizeUpdateTrack(body?.track) ?? args.track,
    updatedAt: numberOrNull(body?.updatedAt) ?? Date.now(),
  };
}

/** False when the server is too old to keep an install timing: the choice is then this computer's own. */
export async function setTrafficCopInstallTiming(
  args: AccountWriteArgs & { installTiming: UpdateInstallTiming },
): Promise<boolean> {
  try {
    await putAccountChoice(args, "install-timing", { installTiming: args.installTiming });
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 404) return false;
    throw error;
  }
}

export type TrafficCopUpdateHealthReport = {
  version: string;
  track: UpdateTrack;
  outcome: UpdateHealthOutcome;
  updateKind?: UpdateKind;
  failureReason?: UpdateFailureReason | null;
  shellVersion?: string | null;
};

/**
 * `POST /updates/health`: this machine's check-in on the update it runs.
 * Needs the account token and the machine key (the server derives the
 * machine hash and ring itself). Resolves with the HTTP status; throws only
 * on a network error or timeout.
 */
export async function reportTrafficCopUpdateHealth(args: {
  baseUrl: string;
  accessToken: string;
  machineKey: string;
  report: TrafficCopUpdateHealthReport;
  platform?: TrafficCopPlatform;
  appId?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<{ ok: boolean; status: number; code?: string }> {
  const base = normalizeTrafficCopBaseUrl(args.baseUrl);
  if (!base) throw new Error("traffic_cop_no_base_url");
  const response = await (args.fetchImpl ?? fetch)(`${base}/updates/health`, {
    method: "POST",
    headers: buildTrafficCopHeaders(
      { accessToken: args.accessToken, machineKey: args.machineKey },
      { accept: "application/json", "content-type": "application/json" },
    ),
    body: JSON.stringify({
      appId: args.appId?.trim() || TRAFFIC_COP_APP_ID,
      platform: args.platform ?? trafficCopPlatformSlug(),
      ...args.report,
    }),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(args.timeoutMs ?? TRAFFIC_COP_TIMEOUT_MS),
  });
  let code: string | null = null;
  if (!response.ok) {
    try {
      const errBody = asRecord(await response.json());
      const nested = asRecord(errBody?.error);
      code = stringOrNull(nested?.code) ?? stringOrNull(errBody?.code) ?? stringOrNull(errBody?.error);
    } catch {
      // Non-JSON error response.
    }
  } else {
    await response.body?.cancel().catch(() => undefined);
  }
  return { ok: response.ok, status: response.status, ...(code ? { code } : {}) };
}

export type TrafficCopManifestFetchResult =
  | { kind: "ok"; body: unknown; version: string | null; ring: string | null; source: string | null }
  | { kind: "revoked"; version: string | null; reason: string | null }
  | { kind: "halted"; reason: string | null }
  | { kind: "not_found" };

export async function fetchTrafficCopFeedManifestJson(args: {
  baseUrl: string;
  track: UpdateTrack;
  auth?: TrafficCopAuthContext | null;
  appId?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<TrafficCopManifestFetchResult> {
  const base = normalizeTrafficCopBaseUrl(args.baseUrl);
  if (!base) throw new Error("traffic_cop_no_base_url");
  const filename = args.track === "beta" ? "beta.json" : "release-manifest.json";
  const appId = args.appId?.trim() || TRAFFIC_COP_APP_ID;
  const url = `${base}/updates/feed/${args.track}/${filename}?appId=${encodeURIComponent(appId)}`;
  const response = await (args.fetchImpl ?? fetch)(url, {
    method: "GET",
    headers: buildTrafficCopHeaders(args.auth, { accept: "application/json" }),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(args.timeoutMs ?? TRAFFIC_COP_TIMEOUT_MS),
  });
  if (response.status === 410 || response.headers.get("x-daex-update-revoked") === "1") {
    const body = asRecord(await response.json().catch(() => null));
    return {
      kind: "revoked",
      version: stringOrNull(body?.version) ?? stringOrNull(response.headers.get("x-daex-update-version")),
      reason: stringOrNull(body?.reason),
    };
  }
  if (response.status === 503 && response.headers.get("x-daex-update-halted") === "1") {
    const body = asRecord(await response.json().catch(() => null));
    return {
      kind: "halted",
      reason: stringOrNull(body?.reason),
    };
  }
  if (response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
    return { kind: "not_found" };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw Object.assign(new Error(`traffic_cop_feed_http_${response.status}`), {
      status: response.status,
    });
  }
  return {
    kind: "ok",
    body: await response.json(),
    version: stringOrNull(response.headers.get("x-daex-update-version")),
    ring: stringOrNull(response.headers.get("x-daex-update-resolved-ring")),
    source: stringOrNull(response.headers.get("x-daex-update-source")),
  };
}

export type TrackManifestResolution =
  | { kind: "ok"; manifest: ReleaseManifest; raw: unknown; source: "traffic_cop" | "github" }
  | { kind: "revoked"; version: string | null; reason: string | null }
  | { kind: "halted"; reason: string | null }
  | { kind: "not_found"; source: "traffic_cop" | "github" }
  | { kind: "unreadable"; raw: unknown; source: "github" };

/**
 * Resolves a track's release manifest from Traffic Cop first, falling back to
 * direct GitHub only when Traffic Cop is unavailable, returns a non-manifest
 * response, or returns `404` on `stable` (where a pre-manifest release or empty
 * Traffic Cop stable cache still needs GitHub).
 *
 * Explicit server kill switches (`410` revoked / `503` halted) ALWAYS stop
 * immediately and NEVER fall back to GitHub. A `404` on `beta` is also final
 * ("no Beta build right now").
 */
export async function resolveTrackManifestWithTrafficCopFallback(args: {
  track: UpdateTrack;
  trafficCopBaseUrl?: string | null;
  trafficCopAuth?: TrafficCopAuthContext | null;
  fetchTrafficCopManifest?: typeof fetchTrafficCopFeedManifestJson;
  fetchGithubManifest: (url: string) => Promise<unknown | null>;
  onTrafficCopFallback?: (error: unknown) => void;
}): Promise<TrackManifestResolution> {
  const baseUrl = normalizeTrafficCopBaseUrl(args.trafficCopBaseUrl);
  if (baseUrl) {
    try {
      const feed = await (args.fetchTrafficCopManifest ?? fetchTrafficCopFeedManifestJson)({
        baseUrl,
        track: args.track,
        auth: args.trafficCopAuth,
      });
      if (feed.kind === "revoked") return feed;
      if (feed.kind === "halted") return feed;
      if (feed.kind === "not_found") {
        // Beta 404 means "no Beta build right now"; Stable 404 falls back to GitHub
        // so we never falsely treat a missing Traffic Cop stable manifest as legacy compat.
        if (args.track === "beta") return { kind: "not_found", source: "traffic_cop" };
      } else {
        const parsed = parseReleaseManifest(feed.body);
        if (parsed && parsed.track === args.track) {
          return { kind: "ok", manifest: parsed, raw: feed.body, source: "traffic_cop" };
        }
        // Unreadable or mismatched Traffic Cop manifest body: fall back cleanly to GitHub.
        args.onTrafficCopFallback?.(new Error(`traffic_cop_manifest_invalid_${args.track}`));
      }
    } catch (error) {
      args.onTrafficCopFallback?.(error);
    }
  }

  const githubUrl = args.track === "beta" ? BETA_FEED_MANIFEST_URL : LATEST_STABLE_MANIFEST_URL;
  const raw = await args.fetchGithubManifest(githubUrl);
  if (raw === null) return { kind: "not_found", source: "github" };
  const parsed = parseReleaseManifest(raw);
  if (!parsed || parsed.track !== args.track) {
    return { kind: "unreadable", raw, source: "github" };
  }
  return { kind: "ok", manifest: parsed, raw, source: "github" };
}

export type TrafficCopLayerOfferFetchResult =
  /** `layerOffer` is UNSIGNED and unparsed; the layer applier parses and verifies it. */
  | { kind: "ok"; layerOffer: unknown; version: string | null }
  /** 410: the running version or layer was revoked. */
  | { kind: "revoked"; version: string | null; layerId: string | null; reason: string | null }
  /** 503 + `x-daex-update-halted`: rollout halted (optionally naming the running layer). */
  | { kind: "halted"; version: string | null; layerId: string | null; reason: string | null }
  /** 404: no manifest endpoint or nothing offered; treat as "no layer offer". */
  | { kind: "not_found" };

/**
 * Asks Traffic Cop (`GET /updates/manifest`) what this machine should run next,
 * including an optional fast-layer `layerOffer`. The running effective version
 * and active desktop `layerId` are sent so the server can answer `410` when the
 * layer this machine runs was revoked. Bounded by a timeout; account
 * credentials only ever go to the directory origin.
 */
export async function fetchTrafficCopLayerOffer(args: {
  baseUrl: string;
  track: UpdateTrack;
  auth?: TrafficCopAuthContext | null;
  currentVersion: string;
  shellVersion: string;
  layerId?: string | null;
  platform?: TrafficCopPlatform;
  appId?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<TrafficCopLayerOfferFetchResult> {
  const base = normalizeTrafficCopBaseUrl(args.baseUrl);
  if (!base) throw new Error("traffic_cop_no_base_url");
  const params = new URLSearchParams({
    appId: args.appId?.trim() || TRAFFIC_COP_APP_ID,
    platform: args.platform ?? trafficCopPlatformSlug(),
    track: args.track,
    currentVersion: args.currentVersion,
    shellVersion: args.shellVersion,
  });
  if (args.layerId?.trim()) params.set("layerId", args.layerId.trim());
  const response = await (args.fetchImpl ?? fetch)(`${base}/updates/manifest?${params.toString()}`, {
    method: "GET",
    headers: buildTrafficCopHeaders(args.auth, { accept: "application/json" }),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(args.timeoutMs ?? TRAFFIC_COP_TIMEOUT_MS),
  });
  if (response.status === 410 || response.headers.get("x-daex-update-revoked") === "1") {
    const body = asRecord(await response.json().catch(() => null));
    return {
      kind: "revoked",
      version: stringOrNull(body?.version) ?? stringOrNull(response.headers.get("x-daex-update-version")),
      layerId: stringOrNull(body?.layerId),
      reason: stringOrNull(body?.reason),
    };
  }
  if (response.status === 503 && response.headers.get("x-daex-update-halted") === "1") {
    const body = asRecord(await response.json().catch(() => null));
    return {
      kind: "halted",
      version: stringOrNull(body?.version),
      layerId: stringOrNull(body?.layerId),
      reason: stringOrNull(body?.reason),
    };
  }
  if (response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
    return { kind: "not_found" };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw Object.assign(new Error(`traffic_cop_manifest_http_${response.status}`), { status: response.status });
  }
  const body = asRecord(await response.json().catch(() => null));
  return {
    kind: "ok",
    layerOffer: body?.layerOffer ?? null,
    version: stringOrNull(body?.version),
  };
}
