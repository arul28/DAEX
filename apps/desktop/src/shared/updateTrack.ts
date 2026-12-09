// ---------------------------------------------------------------------------
// Update tracks: Stable and Beta. See docs/plans/beta-track.md.
//
// A track is not a separate install. Both tracks are the same app (same app
// id, same ~/.ade, same brain, same CLI); they differ only in which builds a
// machine takes. The track of a build is read from its version alone, so main,
// renderer, the brain, the CLI and the phone always agree on it.
// ---------------------------------------------------------------------------

import { compareUpdateVersions } from "./updateVersions";

export type UpdateTrack = "stable" | "beta";

/**
 * The fixed Beta feed: a GitHub prerelease whose `latest-mac.yml`,
 * `latest.yml` and `beta.json` always describe the current beta, with file
 * URLs that point at the versioned beta release. CI replaces them only after
 * that release is fully published.
 *
 * electron-updater's GitHub provider is not used for Beta on purpose: for a
 * `-beta.` build it takes the newest release of any kind, stable included.
 */
export const BETA_FEED_TAG = "beta-feed";
export const BETA_FEED_BASE_URL = `https://github.com/arul28/DAEX/releases/download/${BETA_FEED_TAG}/`;
export const BETA_FEED_MANIFEST_URL = `${BETA_FEED_BASE_URL}beta.json`;

/** Every release carries one: `release-manifest.json`. */
export const RELEASE_MANIFEST_ASSET = "release-manifest.json";

/**
 * The version in `apps/desktop/package.json` that every unreleased build (dev
 * apps, dev brains, tests) reports. Release builds stamp the tag over it, so a
 * shipped build never carries it. It looks like a beta, so it is named here:
 * a dev build is never on the Beta track.
 */
export const DEV_PLACEHOLDER_VERSION = "1.0.0-beta.1";

/**
 * Beta when the version's prerelease starts with `beta` (`1.2.128-beta.3`,
 * and the one-off test builds `1.2.128-beta.0.preview.7`); Stable otherwise.
 * A `v` prefix and build metadata are ignored.
 */
export function updateTrackOfVersion(version: string | null | undefined): UpdateTrack {
  const trimmed = (version ?? "").trim().replace(/^v/i, "").split("+")[0] ?? "";
  if (trimmed === DEV_PLACEHOLDER_VERSION) return "stable";
  const dash = trimmed.indexOf("-");
  if (dash < 0) return "stable";
  const firstIdentifier = trimmed.slice(dash + 1).split(".")[0]?.toLowerCase() ?? "";
  return firstIdentifier === "beta" ? "beta" : "stable";
}

/** Hands the running build's track to the preload, like the package channel. */
export const UPDATE_TRACK_ARGV_PREFIX = "--ade-update-track=";

/** The running build's track in the renderer/preload. Missing means Stable. */
export function resolveUpdateTrackFromArgv(argv: readonly string[] | undefined): UpdateTrack {
  for (const arg of argv ?? []) {
    if (typeof arg === "string" && arg.startsWith(UPDATE_TRACK_ARGV_PREFIX)) {
      return normalizeUpdateTrack(arg.slice(UPDATE_TRACK_ARGV_PREFIX.length)) ?? "stable";
    }
  }
  return "stable";
}

/** Hands the running build's version to the preload, so first paint can read it without IPC. */
export const APP_VERSION_ARGV_PREFIX = "--ade-app-version=";

/** The running build's version in the renderer/preload, or null when main did not pass one. */
export function resolveAppVersionFromArgv(argv: readonly string[] | undefined): string | null {
  for (const arg of argv ?? []) {
    if (typeof arg === "string" && arg.startsWith(APP_VERSION_ARGV_PREFIX)) {
      return arg.slice(APP_VERSION_ARGV_PREFIX.length).trim() || null;
    }
  }
  return null;
}

/**
 * A released version, or null for a dev or test build (the package.json
 * placeholder, `0.0.0`, or nothing). Only released builds keep database
 * copies and compatibility records.
 */
export function shippedVersionOrNull(version: string | null | undefined): string | null {
  const trimmed = version?.trim() || "";
  if (!trimmed || trimmed === "0.0.0" || trimmed === DEV_PLACEHOLDER_VERSION) return null;
  return trimmed;
}

export function normalizeUpdateTrack(value: unknown): UpdateTrack | null {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  return normalized === "stable" || normalized === "beta" ? normalized : null;
}

/** "Stable" or "Beta": the only two words the UI uses for tracks. */
export function updateTrackLabel(track: UpdateTrack): string {
  return track === "beta" ? "Beta" : "Stable";
}

/**
 * Whether a machine on `selectedTrack`, running `currentVersion`, may be
 * offered `offeredVersion` by an ordinary update check.
 *
 * An ordinary check only ever moves forward inside the selected track. A
 * build from the other track, or an older one, is reached only through the
 * guarded track switch, which checks the databases first (T3 #2049, #26288).
 */
export function isOrdinaryUpdateOffer(args: {
  selectedTrack: UpdateTrack;
  currentVersion: string;
  offeredVersion: string;
}): boolean {
  if (updateTrackOfVersion(args.offeredVersion) !== args.selectedTrack) return false;
  if (updateTrackOfVersion(args.currentVersion) !== args.selectedTrack) return false;
  return compareUpdateVersions(args.offeredVersion, args.currentVersion) > 0;
}

/**
 * The parts of `release-manifest.json` a client reads. Unknown fields are
 * ignored, so the manifest can grow.
 */
export type ReleaseManifest = {
  version: string;
  tag: string;
  track: UpdateTrack;
  commit: string | null;
  publishedAt: string | null;
  /** `DB_COMPAT_LEVEL` of that build; null when the manifest does not say. */
  dbCompat: number | null;
  syncProtocol: { version: number; minSupported: number } | null;
};

function finiteInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

/** Null when the value is not a usable manifest. */
export function parseReleaseManifest(value: unknown): ReleaseManifest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const version = typeof record.version === "string" ? record.version.trim().replace(/^v/i, "") : "";
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) return null;
  const tag = typeof record.tag === "string" && record.tag.trim() ? record.tag.trim() : `v${version}`;
  const sync = record.syncProtocol && typeof record.syncProtocol === "object"
    ? record.syncProtocol as Record<string, unknown>
    : null;
  const syncVersion = finiteInteger(sync?.version);
  const syncMin = finiteInteger(sync?.minSupported);
  return {
    version,
    tag,
    // The version decides; a manifest that disagrees with its own version is
    // not trusted on this point.
    track: updateTrackOfVersion(version),
    commit: typeof record.commit === "string" && /^[0-9a-f]{40}$/i.test(record.commit) ? record.commit.toLowerCase() : null,
    publishedAt: typeof record.publishedAt === "string" ? record.publishedAt : null,
    dbCompat: finiteInteger(record.dbCompat),
    syncProtocol: syncVersion != null && syncMin != null ? { version: syncVersion, minSupported: syncMin } : null,
  };
}

/**
 * Whether a 404 on `release-manifest.json` for `version` may safely be treated
 * as a pre-manifest Stable release at `LEGACY_DB_COMPAT_LEVEL` (1).
 *
 * Every Beta release since the Beta track launched publishes `release-manifest.json`;
 * a 404 for a `-beta.` version means that prerelease was pruned or never published,
 * so its compat level is unknown and its installer assets are unavailable.
 */
export function isLegacyPreManifestRelease(version: string | null | undefined): boolean {
  return updateTrackOfVersion(version) === "stable";
}

/**
 * One version denied by `~/.ade/update-policy.json` (shared across Desktop,
 * Brain, and CLI). Versions are stored as bare semver strings without leading `v`.
 */
export type SkippedVersionEntry = {
  version: string;
  reason: string;
  recordedAt: string;
  toVersion?: string;
};

/** Optional recent-install record shared with Brain/CLI in `~/.ade/update-policy.json`. */
export type UpdatePolicyRecentInstall = {
  version: string;
  fromVersion?: string | null;
  installedAt?: string;
  source?: string;
  verified?: boolean;
  verifiedAt?: string | null;
};

/**
 * Machine-level update policy stored in `~/.ade/update-policy.json` (with
 * `.lkg` backup), alongside `update-track.json` and kept in sync with
 * `ade-state.json`'s `wentBackFrom` for backwards compatibility with older builds.
 */
export type UpdatePolicyRecord = {
  schema: 1;
  skippedVersions: SkippedVersionEntry[];
  lastKnownGoodVersion?: string;
  minCompatLevel?: number;
  recentlyInstalledUpdate?: UpdatePolicyRecentInstall;
  updatedAt?: string;
};

function bareSemverOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().replace(/^v/i, "");
  return normalized || null;
}

function parseRecentInstall(value: unknown): UpdatePolicyRecentInstall | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const version = bareSemverOrNull(record.version);
  if (!version) return undefined;
  const fromVersion = record.fromVersion === null ? null : bareSemverOrNull(record.fromVersion) ?? undefined;
  const installedAt = typeof record.installedAt === "string" && record.installedAt.trim()
    ? record.installedAt.trim()
    : undefined;
  const source = typeof record.source === "string" && record.source.trim()
    ? record.source.trim()
    : undefined;
  const verified = typeof record.verified === "boolean" ? record.verified : undefined;
  const verifiedAt = record.verifiedAt === null
    ? null
    : typeof record.verifiedAt === "string" && record.verifiedAt.trim()
      ? record.verifiedAt.trim()
      : undefined;
  return {
    version,
    ...(fromVersion !== undefined ? { fromVersion } : {}),
    ...(installedAt !== undefined ? { installedAt } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(verified !== undefined ? { verified } : {}),
    ...(verifiedAt !== undefined ? { verifiedAt } : {}),
  };
}

/**
 * Parses an untrusted JSON value into a normalized `UpdatePolicyRecord`.
 * Tolerates `v`-prefixed versions and plain string entries in `skippedVersions`.
 */
export function parseUpdatePolicy(value: unknown): UpdatePolicyRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { schema: 1, skippedVersions: [] };
  }
  const record = value as Record<string, unknown>;
  const rawSkipped = Array.isArray(record.skippedVersions) ? record.skippedVersions : [];
  const skippedVersions: SkippedVersionEntry[] = [];
  for (const item of rawSkipped) {
    if (typeof item === "string") {
      const version = bareSemverOrNull(item);
      if (version && !skippedVersions.some((existing) => compareUpdateVersions(existing.version, version) === 0)) {
        skippedVersions.push({ version, reason: "went_back", recordedAt: "" });
      }
      continue;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    const version = bareSemverOrNull(entry.version);
    if (!version) continue;
    const reason = typeof entry.reason === "string" && entry.reason.trim() ? entry.reason.trim() : "went_back";
    const recordedAt = typeof entry.recordedAt === "string" && entry.recordedAt.trim()
      ? entry.recordedAt.trim()
      : "";
    const toVersion = bareSemverOrNull(entry.toVersion) ?? undefined;
    if (!skippedVersions.some((existing) => compareUpdateVersions(existing.version, version) === 0)) {
      skippedVersions.push({
        version,
        reason,
        recordedAt,
        ...(toVersion ? { toVersion } : {}),
      });
    }
  }
  const lastKnownGoodVersion = bareSemverOrNull(record.lastKnownGoodVersion) ?? undefined;
  const minCompatLevel = finiteInteger(record.minCompatLevel) ?? undefined;
  const recentlyInstalledUpdate = parseRecentInstall(record.recentlyInstalledUpdate);
  const updatedAt = typeof record.updatedAt === "string" && record.updatedAt.trim()
    ? record.updatedAt.trim()
    : undefined;
  return {
    schema: 1,
    skippedVersions,
    ...(lastKnownGoodVersion ? { lastKnownGoodVersion } : {}),
    ...(minCompatLevel != null && minCompatLevel >= 1 ? { minCompatLevel } : {}),
    ...(recentlyInstalledUpdate ? { recentlyInstalledUpdate } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

/** Whether `version` is present in `policy.skippedVersions`. */
export function isVersionSkippedInPolicy(
  policy: Pick<UpdatePolicyRecord, "skippedVersions"> | null | undefined,
  version: string | null | undefined,
): boolean {
  const candidate = version?.trim() || "";
  if (!candidate || !policy?.skippedVersions?.length) return false;
  return policy.skippedVersions.some((entry) => compareUpdateVersions(entry.version, candidate) === 0);
}

/** Returns a new policy with `entry.version` added or updated in `skippedVersions`. */
export function upsertSkippedVersionInPolicy(
  policy: UpdatePolicyRecord,
  entry: SkippedVersionEntry,
  options: {
    lastKnownGoodVersion?: string | null;
    minCompatLevel?: number | null;
    updatedAt?: string;
  } = {},
): UpdatePolicyRecord {
  const normalizedVersion = bareSemverOrNull(entry.version) ?? entry.version.trim();
  const normalizedToVersion = bareSemverOrNull(entry.toVersion) ?? undefined;
  const filtered = policy.skippedVersions.filter(
    (existing) => compareUpdateVersions(existing.version, normalizedVersion) !== 0,
  );
  const nextEntry: SkippedVersionEntry = {
    version: normalizedVersion,
    reason: entry.reason.trim() || "went_back",
    recordedAt: entry.recordedAt,
    ...(normalizedToVersion ? { toVersion: normalizedToVersion } : {}),
  };
  const lastKnownGoodVersion = options.lastKnownGoodVersion !== undefined
    ? (bareSemverOrNull(options.lastKnownGoodVersion) ?? undefined)
    : policy.lastKnownGoodVersion;
  const minCompatLevel = options.minCompatLevel !== undefined
    ? (options.minCompatLevel != null && Number.isInteger(options.minCompatLevel) && options.minCompatLevel >= 1
      ? options.minCompatLevel
      : undefined)
    : policy.minCompatLevel;
  const updatedAt = options.updatedAt ?? entry.recordedAt;
  return {
    schema: 1,
    skippedVersions: [...filtered, nextEntry],
    ...(lastKnownGoodVersion ? { lastKnownGoodVersion } : {}),
    ...(minCompatLevel != null ? { minCompatLevel } : {}),
    ...(policy.recentlyInstalledUpdate ? { recentlyInstalledUpdate: policy.recentlyInstalledUpdate } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

export const LATEST_STABLE_MANIFEST_URL =
  `https://github.com/arul28/DAEX/releases/latest/download/${RELEASE_MANIFEST_ASSET}`;
