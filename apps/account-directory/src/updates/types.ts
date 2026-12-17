/**
 * App-agnostic Traffic Cop types, normalizers, feed filename mappings, and
 * electron-builder YAML URL absolutizer.
 *
 * Intentionally carries zero DAEX-only business logic (`cr-sqlite`, Scouts,
 * Cloud, iOS, What's New) so this module can be extracted cleanly into a
 * standalone Electron/desktop updater control plane (`app_id` defaults to
 * `'daex'`).
 */

export const DEFAULT_APP_ID = "daex";
export const DEFAULT_RING_NAME = "default";
export const ALL_PLATFORMS = "*";
export const ALL_TRACKS = "*";
export const ALL_RINGS = "*";

export type UpdateTrack = "stable" | "beta";
export type HaltTrackScope = UpdateTrack | "*";
export type CanonicalPlatform = "darwin" | "win32" | "linux-x64" | "linux-arm64" | "*";

/**
 * Whether a ring's pins may carry fast signed-layer offers (and so follow the
 * release pipeline's automatic sync). Every named ring may; `default` only on
 * `beta`: Stable's default ring stays on full updates until Stable graduates.
 */
export function ringTakesLayerOffers(track: string, ringName: string): boolean {
  return ringName !== DEFAULT_RING_NAME || track === "beta";
}

export const STABLE_DEFAULT_LAYER_OFFER_REFUSAL =
  "Fast layers (layer offers and automatic ring sync) are not enabled for the stable default ring yet; only beta's default ring and named rings take them.";

export type FeedFileSpec = {
  filename: string;
  platform: CanonicalPlatform;
  format: "yml" | "json";
  contentType: string;
};

/**
 * electron-updater & release-manifest feed filenames supported by
 * `GET /updates/feed/:track/:filename`.
 */
export const FEED_FILE_SPECS: ReadonlyMap<string, FeedFileSpec> = new Map<string, FeedFileSpec>([
  ["latest-mac.yml", { filename: "latest-mac.yml", platform: "darwin", format: "yml", contentType: "text/yaml; charset=utf-8" }],
  ["latest.yml", { filename: "latest.yml", platform: "win32", format: "yml", contentType: "text/yaml; charset=utf-8" }],
  ["latest-linux.yml", { filename: "latest-linux.yml", platform: "linux-x64", format: "yml", contentType: "text/yaml; charset=utf-8" }],
  ["latest-linux-arm64.yml", { filename: "latest-linux-arm64.yml", platform: "linux-arm64", format: "yml", contentType: "text/yaml; charset=utf-8" }],
  ["release-manifest.json", { filename: "release-manifest.json", platform: "*", format: "json", contentType: "application/json; charset=utf-8" }],
  ["beta.json", { filename: "beta.json", platform: "*", format: "json", contentType: "application/json; charset=utf-8" }],
]);

const PLATFORM_TO_FEED_SPEC: ReadonlyMap<string, FeedFileSpec> = new Map(
  [...FEED_FILE_SPECS.values()]
    .filter((spec) => spec.platform !== "*")
    .map((spec) => [spec.platform, spec]),
);

export type UpdateRingRow = {
  app_id: string;
  track: UpdateTrack;
  ring_name: string;
  platform: string;
  target_version: string;
  manifest_yml: string | null;
  manifest_json: string | null;
  /** Unsigned layer offer envelope (JSON of `LayerOffer`); null when none. */
  layer_offer_json?: string | null;
  /** 1 when the release pipeline may replace this pin's layer offer. */
  auto_layer_offer?: number | null;
  updated_at: number;
};

export type AccountRingAssignment = {
  appId: string;
  userId: string;
  ringName: string;
  assignedAt: number;
  note: string | null;
};

export type AccountTrackRecord = {
  userId: string;
  track: UpdateTrack;
  updatedAt: number;
};

export type EffectiveAccountTrack = {
  track: UpdateTrack;
  source: "account" | "heartbeat_fallback" | "default";
  updatedAt: number | null;
};

export type RevokedRelease = {
  appId: string;
  version: string;
  platform: string;
  reason: string | null;
  revokedAt: number;
};

export type RolloutHalt = {
  appId: string;
  track: HaltTrackScope;
  ringName: string;
  halted: boolean;
  reason: string | null;
  updatedAt: number;
};

export type PinnedTagRecord = {
  appId: string;
  track: UpdateTrack;
  ringName: string;
  platform: string;
  targetVersion: string;
  tag: string;
  /** Version of the signed layer release this pin offers, when any. */
  layerOfferVersion: string | null;
  updatedAt: number;
};

export type PinnedTagsSummary = {
  appId: string;
  versions: string[];
  tags: string[];
  pins: PinnedTagRecord[];
};

/**
 * Unsigned delivery envelope for a signed JS layer release. Traffic Cop only
 * says where the signed `layer-release.json` (+ `.sig`) is; clients always
 * verify the Ed25519 signature and `shellCompat` locally before using it.
 */
export type LayerOffer = {
  releaseUrl: string;
  signatureUrl: string;
  version: string;
  tag: string;
  seq: number;
  shellCompat: Record<string, unknown>;
  kind: LayerOfferKind;
  /** Optional hint for the client UI: the desktop layer id the release carries. */
  layerId?: string;
  /** Optional hint for the client UI: bytes a full download takes. */
  downloadBytes?: number;
  updatedAt: number;
};

export const LAYER_OFFER_KINDS = ["renderer_only", "brain_only", "desktop_and_brain"] as const;
export type LayerOfferKind = (typeof LAYER_OFFER_KINDS)[number];
export const MAX_LAYER_OFFER_BYTES = 16 * 1024;

export type EffectiveTrackTarget = {
  version: string | null;
  ring: string;
  source: "ring" | "github" | "none";
  halted: boolean;
  haltReason: string | null;
  revoked: boolean;
  revokedReason: string | null;
  /** Ring-only signed layer offer; always null for `default`, halts and revocations. */
  layerOffer: LayerOffer | null;
};

export type UpdatePolicyResponse = {
  appId: string;
  userId: string;
  track: UpdateTrack;
  trackSource: EffectiveAccountTrack["source"];
  trackUpdatedAt: number | null;
  ring: string;
  /** Whether the account's active track+ring is currently halted. */
  halted: boolean;
  haltReason: string | null;
  halts: Record<UpdateTrack, { halted: boolean; reason: string | null }>;
  revokedVersions: RevokedRelease[];
  effectiveTargets: Record<UpdateTrack, EffectiveTrackTarget>;
};

export type UpdateManifestResponse = {
  appId: string;
  authenticated: boolean;
  track: UpdateTrack;
  accountTrack: UpdateTrack | null;
  ring: string;
  resolvedRing: string;
  platform: string;
  source: "ring" | "github" | "none";
  halted: boolean;
  haltReason: string | null;
  revoked: boolean;
  revokedReason: string | null;
  revokedVersions: RevokedRelease[];
  targetVersion: string | null;
  manifestYml: string | null;
  manifestJson: unknown;
  updatedAt: number | null;
  /** Ring-only signed layer offer; always null for `default`, signed-out, fallback, halts and revocations. */
  layerOffer: LayerOffer | null;
};

export class RingValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RingValidationError";
  }
}

const SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const RING_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export const MAX_REASON_CHARS = 500;
export const MAX_NOTE_CHARS = 500;
export const MAX_MANIFEST_BYTES = 256 * 1024;

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function normalizeAppId(value: unknown, fallback = DEFAULT_APP_ID): string | null {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return SLUG_PATTERN.test(trimmed) ? trimmed : null;
}

export function normalizeTrack(value: unknown): UpdateTrack | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed === "stable" || trimmed === "beta" ? trimmed : null;
}

export function normalizeHaltTrackScope(value: unknown, fallback: HaltTrackScope = ALL_TRACKS): HaltTrackScope | null {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "*" || trimmed === "all") return "*";
  return trimmed === "stable" || trimmed === "beta" ? trimmed : null;
}

export function normalizeRingName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return RING_PATTERN.test(trimmed) ? trimmed : null;
}

export function normalizeHaltRingScope(value: unknown, fallback = ALL_RINGS): string | null {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "*" || trimmed === "all") return "*";
  return RING_PATTERN.test(trimmed) ? trimmed : null;
}

const PLATFORM_ALIASES: ReadonlyMap<string, string> = new Map([
  ["*", "*"],
  ["all", "*"],
  ["darwin", "darwin"],
  ["mac", "darwin"],
  ["macos", "darwin"],
  ["osx", "darwin"],
  ["darwin-arm64", "darwin"],
  ["darwin-x64", "darwin"],
  ["win32", "win32"],
  ["win", "win32"],
  ["windows", "win32"],
  ["win32-x64", "win32"],
  ["linux", "linux-x64"],
  ["linux-x64", "linux-x64"],
  ["linux-arm64", "linux-arm64"],
]);

export function normalizePlatform(value: unknown, fallback = ALL_PLATFORMS): string | null {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  const aliased = PLATFORM_ALIASES.get(trimmed);
  if (aliased !== undefined) return aliased;
  return SLUG_PATTERN.test(trimmed) ? trimmed : null;
}

export function normalizeVersion(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/^v/i, "");
  return VERSION_PATTERN.test(trimmed) ? trimmed : null;
}

export function boundedText(value: unknown, maxChars: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > maxChars ? trimmed.slice(0, maxChars) : trimmed;
}

export function extractVersionFromYml(yml: string): string | null {
  const match = /^\s*version\s*:\s*['"]?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)['"]?\s*$/m.exec(yml);
  return match?.[1] ? normalizeVersion(match[1]) : null;
}

export function extractVersionFromJson(raw: unknown): string | null {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isPlainRecord(parsed)) return null;
  return normalizeVersion(parsed.version);
}

export function safeParseJson(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function httpsUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" && !url.username && !url.password ? url.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Validates an admin-supplied layer offer (without `updatedAt`) and returns the
 * envelope to store. Throws `RingValidationError` on any invalid field.
 */
export function normalizeLayerOffer(raw: unknown, now: number): LayerOffer {
  if (!isPlainRecord(raw)) throw new RingValidationError("layerOffer must be an object.");
  const releaseUrl = httpsUrl(raw.releaseUrl);
  const signatureUrl = httpsUrl(raw.signatureUrl);
  if (!releaseUrl || !signatureUrl) throw new RingValidationError("layerOffer releaseUrl and signatureUrl must be https URLs.");
  const version = normalizeVersion(raw.version);
  if (!version) throw new RingValidationError("layerOffer version is not a valid version.");
  const tag = typeof raw.tag === "string" ? raw.tag.trim() : "";
  if (tag !== `v${version}`) throw new RingValidationError("layerOffer tag must be v<version>.");
  if (typeof raw.seq !== "number" || !Number.isSafeInteger(raw.seq) || raw.seq < 1) {
    throw new RingValidationError("layerOffer seq must be a positive integer.");
  }
  if (!isPlainRecord(raw.shellCompat)) throw new RingValidationError("layerOffer shellCompat must be an object.");
  const kind = LAYER_OFFER_KINDS.find((value) => value === raw.kind);
  if (!kind) throw new RingValidationError(`layerOffer kind must be one of ${LAYER_OFFER_KINDS.join(", ")}.`);
  let layerId: string | undefined;
  if (raw.layerId !== undefined && raw.layerId !== null) {
    if (typeof raw.layerId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(raw.layerId)) {
      throw new RingValidationError("layerOffer layerId is not a valid layer id.");
    }
    layerId = raw.layerId;
  }
  let downloadBytes: number | undefined;
  if (raw.downloadBytes !== undefined && raw.downloadBytes !== null) {
    if (typeof raw.downloadBytes !== "number" || !Number.isSafeInteger(raw.downloadBytes) || raw.downloadBytes < 0) {
      throw new RingValidationError("layerOffer downloadBytes must be a non-negative integer.");
    }
    downloadBytes = raw.downloadBytes;
  }
  const offer: LayerOffer = {
    releaseUrl,
    signatureUrl,
    version,
    tag,
    seq: raw.seq,
    shellCompat: raw.shellCompat,
    kind,
    ...(layerId ? { layerId } : {}),
    ...(downloadBytes !== undefined ? { downloadBytes } : {}),
    updatedAt: now,
  };
  if (new TextEncoder().encode(JSON.stringify(offer)).byteLength > MAX_LAYER_OFFER_BYTES) {
    throw new RingValidationError("layerOffer exceeds size limit.");
  }
  return offer;
}

/** The stored offer, or null when absent or unreadable (`onInvalid` reports the latter). */
export function parseStoredLayerOffer(raw: string | null | undefined, onInvalid?: () => void): LayerOffer | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed) || typeof parsed.updatedAt !== "number") throw new Error("invalid");
    return normalizeLayerOffer(parsed, parsed.updatedAt);
  } catch {
    onInvalid?.();
    return null;
  }
}

export function feedFileSpecFor(filename: string): FeedFileSpec | null {
  return FEED_FILE_SPECS.get(filename) ?? null;
}

export function defaultFeedFileSpecFor(track: UpdateTrack, platform: string): FeedFileSpec {
  const matched = PLATFORM_TO_FEED_SPEC.get(platform);
  if (matched) return matched;
  return FEED_FILE_SPECS.get(track === "beta" ? "beta.json" : "release-manifest.json")!;
}

export type UpdateControlTelemetryAction =
  | "track_changed"
  | "ring_assigned"
  | "ring_removed"
  | "release_pinned"
  | "release_unpinned"
  | "ring_promoted"
  | "release_revoked"
  | "release_unrevoked"
  | "rollout_halted"
  | "rollout_resumed"
  | "layer_offer_set"
  | "layer_offer_cleared"
  | "auto_brake_triggered"
  | "auto_promoted";

export type UpdateControlTelemetryEvent = {
  action: UpdateControlTelemetryAction;
  track?: UpdateTrack | "*";
  ring?: string;
  platform?: string;
  reason?: string;
};

export type UpdatesTelemetryHooks = {
  /** Host hook for unexpected failures / degraded fallbacks (e.g. Sentry warning). */
  onFailure?: (event: string, meta?: Record<string, unknown>) => void;
  /** Host hook for closed, PII-free product analytics events (e.g. PostHog). */
  onControlEvent?: (userId: string | null, event: UpdateControlTelemetryEvent, key: string, now: number) => void;
};

/**
 * Rewrites relative `url:` and `path:` asset entries inside an electron-builder
 * YAML manifest (`latest-mac.yml`, `latest.yml`, `latest-linux*.yml`) to
 * absolute URLs under `releaseBaseUrl` (e.g. `https://github.com/.../download/v1.2.150/`).
 *
 * Inline YAML comments (` # ...`) outside quotes are preserved intact instead
 * of being percent-encoded into the asset filename. Passing `releaseBaseUrl = null`
 * acts as a strict validator requiring every `url:`/`path:` entry to already be
 * an absolute `http(s)://` URL.
 */
export function absolutizeElectronBuilderYml(
  yml: string,
  releaseBaseUrl: string | null,
): { ok: true; yml: string } | { ok: false; reason: string } {
  const normalizedBase = releaseBaseUrl ? (releaseBaseUrl.endsWith("/") ? releaseBaseUrl : `${releaseBaseUrl}/`) : null;
  const lines = yml.split(/\r?\n/);
  const out: string[] = [];
  const linePattern = /^(\s*(?:-\s*)?(?:url|path)\s*:\s*)(?:'([^'\r\n]*)'|"([^"\r\n]*)"|([^\r\n#]*?))(\s*(?:#.*)?)$/;

  for (const line of lines) {
    const match = linePattern.exec(line);
    if (!match) {
      out.push(line);
      continue;
    }
    const prefix = match[1] ?? "";
    const quote = match[2] !== undefined ? "'" : match[3] !== undefined ? '"' : "";
    const rawValue = (match[2] ?? match[3] ?? match[4] ?? "").trim();
    const suffix = match[5] ?? "";
    if (!rawValue || /^https?:\/\//i.test(rawValue)) {
      out.push(line);
      continue;
    }
    if (rawValue.includes("/") || rawValue.includes("\\") || rawValue === "." || rawValue === "..") {
      return { ok: false, reason: `Invalid relative asset reference in YAML: ${rawValue}` };
    }
    if (!normalizedBase) {
      return { ok: false, reason: "Relative asset reference in YAML cannot be absolutized without a release base URL." };
    }
    out.push(`${prefix}${quote}${normalizedBase}${encodeURIComponent(rawValue)}${quote}${suffix}`);
  }
  return { ok: true, yml: out.join("\n") };
}
