import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { BRAND } from "../../../../desktop/src/shared/brand";
import { updateTrackOfVersion, type UpdateTrack } from "../../../../desktop/src/shared/updateTrack";
import { DEFAULT_AUTO_UPDATE_PREFERENCES } from "../../../../desktop/src/shared/types/core";
import { compareUpdateVersions } from "../../../../desktop/src/shared/updateVersions";
import {
  readJsonWithRecovery,
  readValidJson,
  writeFileAtomic,
} from "../../../../desktop/src/main/services/state/durableFile";
import { captureError } from "../../../../desktop/src/shared/sentry/capture";
import { DEFAULT_ADE_RELEASE_REPO, releaseTagForVersion } from "../../lib/releaseAssets";
import { isMachineAdeHome, resolveMachineAdeDir } from "../projects/machineLayout";
import { isAdeCloudComputer } from "../../../../desktop/src/main/services/adeCloud/cloudComputerRules";
import { isGateExemptVersion } from "../../../../desktop/src/shared/clientUpdateGate";
import { normalizeAppPackageChannel } from "../../../../desktop/src/shared/packageChannel";

/**
 * Machine-level update policy stored at `<ADE_HOME>/update-policy.json`
 * (typically `~/.ade/update-policy.json` or `~/.daex/update-policy.json`).
 *
 * Shared by the desktop app, the brain, `daex brain update`, closed-app macOS
 * updates, and Windows desktop rescue so every updater on the machine honors:
 * - versions rolled back from (`skippedVersions`, compatible with desktop's
 *   `wentBackFrom`),
 * - the most recent verified healthy version (`lastKnownGoodVersion`),
 * - the highest database compatibility level recorded (`minCompatLevel`), and
 * - the most recent machine-level update (`recentlyInstalledUpdate`).
 *
 * Writes are atomic with `.lkg` recovery (`writeJsonWithPrevious` /
 * `readJsonWithRecovery`), so a crash or power loss mid-write cannot wipe the
 * deny-list.
 */
export const UPDATE_POLICY_FILE = "update-policy.json";
export const UPDATE_POLICY_SCHEMA_VERSION = 1;

export type SkippedUpdateVersionEntry = {
  /** Normalized version without a leading `v`, e.g. `"1.2.128-beta.3"`. */
  version: string;
  /** Why this build is denied (e.g. `"went_back"`, `"health_check_failed"`, `"manual"`). */
  reason: string;
  /** ISO-8601 timestamp when the skip was recorded. */
  recordedAt: string;
  /** Version the machine rolled back to, when applicable. */
  toVersion?: string | null;
};

export type RecentlyInstalledMachineUpdate = {
  /** Installed version without a leading `v`. */
  version: string;
  /** Version replaced by this install, when known. */
  fromVersion: string | null;
  /** ISO-8601 timestamp when the install completed. */
  installedAt: string;
  /** Which updater applied the build. */
  source: "brain_update" | "mac_closed_app" | "windows_rescue" | "desktop_app" | string;
  /** True once post-install health/service verification succeeded. */
  verified: boolean;
  /** ISO-8601 timestamp when verification succeeded. */
  verifiedAt?: string | null;
  /** True when applied automatically (closed-app quiet Brain update). */
  automatic?: boolean;
};

export type UpdatePolicy = {
  schema: 1;
  /** Versions this machine must not install unless `--force` is passed. */
  skippedVersions: SkippedUpdateVersionEntry[];
  /** Most recent version verified healthy on this machine. */
  lastKnownGoodVersion?: string | null;
  /** Highest known DB compatibility level required on this machine. */
  minCompatLevel?: number | null;
  /** Most recent machine-level update applied (including closed-app updates). */
  recentlyInstalledUpdate?: RecentlyInstalledMachineUpdate | null;
  /** ISO-8601 timestamp of the last write. */
  updatedAt: string;
};

export type UpdatePolicyReadResult = {
  policy: UpdatePolicy;
  source: "primary" | "previous" | "missing" | "unrecoverable";
};

export type DeniedUpdateVersionMatch = {
  entry: SkippedUpdateVersionEntry;
  source: "update-policy" | "desktop-state";
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

/** Strips whitespace and a leading `v`/`V`. Returns null for empty or `"latest"`. */
export function normalizePolicyVersion(version: string | null | undefined): string | null {
  const trimmed = (version ?? "").trim().replace(/^v/i, "");
  if (!trimmed || trimmed.toLowerCase() === "latest") return null;
  return trimmed;
}

export function updatePolicyFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveMachineAdeDir(env), UPDATE_POLICY_FILE);
}

function defaultUpdatePolicy(): UpdatePolicy {
  return {
    schema: UPDATE_POLICY_SCHEMA_VERSION,
    skippedVersions: [],
    lastKnownGoodVersion: null,
    minCompatLevel: null,
    recentlyInstalledUpdate: null,
    updatedAt: new Date(0).toISOString(),
  };
}

function normalizeSkippedEntry(
  raw: unknown,
  fallbackRecordedAt: string,
): SkippedUpdateVersionEntry | null {
  if (typeof raw === "string") {
    const version = normalizePolicyVersion(raw);
    if (!version) return null;
    return { version, reason: "skipped", recordedAt: fallbackRecordedAt };
  }
  if (!isRecord(raw)) return null;
  const version = normalizePolicyVersion(typeof raw.version === "string" ? raw.version : null);
  if (!version) return null;
  const reason = typeof raw.reason === "string" && raw.reason.trim() ? raw.reason.trim() : "skipped";
  const recordedAt = typeof raw.recordedAt === "string" && raw.recordedAt.trim()
    ? raw.recordedAt.trim()
    : fallbackRecordedAt;
  const toVersion = normalizePolicyVersion(typeof raw.toVersion === "string" ? raw.toVersion : null);
  return {
    version,
    reason,
    recordedAt,
    ...(toVersion ? { toVersion } : {}),
  };
}

function normalizeRecentlyInstalled(raw: unknown): RecentlyInstalledMachineUpdate | null {
  if (!isRecord(raw)) return null;
  const version = normalizePolicyVersion(typeof raw.version === "string" ? raw.version : null);
  if (!version) return null;
  const fromVersion = normalizePolicyVersion(typeof raw.fromVersion === "string" ? raw.fromVersion : null);
  const installedAt = typeof raw.installedAt === "string" && raw.installedAt.trim()
    ? raw.installedAt.trim()
    : new Date(0).toISOString();
  const source = typeof raw.source === "string" && raw.source.trim() ? raw.source.trim() : "unknown";
  const verified = raw.verified === true;
  const verifiedAt = typeof raw.verifiedAt === "string" && raw.verifiedAt.trim()
    ? raw.verifiedAt.trim()
    : null;
  return {
    version,
    fromVersion,
    installedAt,
    source,
    verified,
    ...(verifiedAt ? { verifiedAt } : {}),
    ...(raw.automatic === true ? { automatic: true } : {}),
  };
}

function deduplicateSkippedEntries(entries: readonly SkippedUpdateVersionEntry[]): SkippedUpdateVersionEntry[] {
  const deduped: SkippedUpdateVersionEntry[] = [];
  for (const entry of entries) {
    const existingIndex = deduped.findIndex((item) => compareUpdateVersions(item.version, entry.version) === 0);
    if (existingIndex >= 0) {
      deduped[existingIndex] = entry;
    } else {
      deduped.push(entry);
    }
  }
  return deduped;
}

function isValidRawUpdatePolicy(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  if (value.schema !== undefined && value.schema !== UPDATE_POLICY_SCHEMA_VERSION) return false;
  if (value.skippedVersions !== undefined && !Array.isArray(value.skippedVersions)) return false;
  if (
    value.minCompatLevel !== undefined
    && value.minCompatLevel !== null
    && (typeof value.minCompatLevel !== "number" || !Number.isInteger(value.minCompatLevel) || value.minCompatLevel < 1)
  ) {
    return false;
  }
  return true;
}

function normalizeRawPolicy(raw: Record<string, unknown>): UpdatePolicy {
  const updatedAt = typeof raw.updatedAt === "string" && raw.updatedAt.trim()
    ? raw.updatedAt.trim()
    : new Date(0).toISOString();
  const skippedRaw = Array.isArray(raw.skippedVersions) ? raw.skippedVersions : [];
  const skippedVersions = deduplicateSkippedEntries(
    skippedRaw
      .map((entry) => normalizeSkippedEntry(entry, updatedAt))
      .filter((entry): entry is SkippedUpdateVersionEntry => entry !== null),
  );
  const lastKnownGoodVersion = normalizePolicyVersion(
    typeof raw.lastKnownGoodVersion === "string" ? raw.lastKnownGoodVersion : null,
  );
  const minCompatLevel = typeof raw.minCompatLevel === "number"
    && Number.isInteger(raw.minCompatLevel)
    && raw.minCompatLevel >= 1
    ? raw.minCompatLevel
    : null;
  const recentlyInstalledUpdate = normalizeRecentlyInstalled(raw.recentlyInstalledUpdate);
  return {
    schema: UPDATE_POLICY_SCHEMA_VERSION,
    skippedVersions,
    lastKnownGoodVersion,
    minCompatLevel,
    recentlyInstalledUpdate,
    updatedAt,
  };
}

const POLICY_LOCK_STALE_MS = 15_000;
const POLICY_LOCK_TIMEOUT_MS = 2_000;
const POLICY_LOCK_POLL_MS = 15;
const POLICY_LOCK_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export class UpdatePolicyUnrecoverableError extends Error {
  readonly filePath: string;
  constructor(filePath: string) {
    super(
      `Both ${filePath} and ${filePath}.lkg are unreadable or corrupt, so ${BRAND.NAME} cannot verify this machine's update skip list or compatibility floor. Repair or remove those files to continue.`,
    );
    this.name = "UpdatePolicyUnrecoverableError";
    this.filePath = filePath;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function isLockStale(lockPath: string): { stale: boolean; missing: boolean } {
  try {
    const stat = fs.statSync(lockPath);
    const ageMs = Date.now() - stat.mtimeMs;
    let ownerDead = false;
    try {
      const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: unknown };
      if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid !== process.pid) {
        ownerDead = !isProcessAlive(parsed.pid);
      }
    } catch {
      // Lock file may be mid-write or corrupt; fall back to mtime age.
    }
    return { stale: ageMs >= POLICY_LOCK_STALE_MS || ownerDead, missing: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { stale: false, missing: true };
    }
    return { stale: false, missing: false };
  }
}

/**
 * Reclaims an abandoned lock without deleting a fresh replacement lock created
 * by another writer: reclamation itself is serialized by `<lockPath>.reclaim`,
 * and `lockPath` is re-verified as stale after acquiring `.reclaim`.
 */
function tryBreakStalePolicyLock(lockPath: string): boolean {
  const initial = isLockStale(lockPath);
  if (initial.missing) return true;
  if (!initial.stale) return false;

  const reclaimPath = `${lockPath}.reclaim`;
  let reclaimFd: number | null = null;
  try {
    reclaimFd = fs.openSync(reclaimPath, "wx", 0o600);
    fs.closeSync(reclaimFd);
    reclaimFd = null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
      try {
        const stat = fs.statSync(reclaimPath);
        if (Date.now() - stat.mtimeMs >= POLICY_LOCK_STALE_MS) {
          fs.unlinkSync(reclaimPath);
        }
      } catch {
        // Reclaimer already finished.
      }
    }
    return false;
  }

  try {
    const recheck = isLockStale(lockPath);
    if (recheck.missing) return true;
    if (!recheck.stale) return false;
    try {
      fs.unlinkSync(lockPath);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === "ENOENT";
    }
  } finally {
    try {
      fs.unlinkSync(reclaimPath);
    } catch {
      // Best-effort cleanup.
    }
  }
}

/**
 * Serializes cross-process read-modify-write operations on `<ADE_HOME>/update-policy.json`
 * so concurrent updaters never drop skipped versions or lower `minCompatLevel`.
 */
function withUpdatePolicyLock<T>(env: NodeJS.ProcessEnv | undefined, fn: () => T): T {
  const filePath = updatePolicyFilePath(env);
  const lockPath = `${filePath}.lock`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + POLICY_LOCK_TIMEOUT_MS;
  const token = `${process.pid}-${crypto.randomUUID()}`;
  let acquired = false;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }), "utf8");
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      if (tryBreakStalePolicyLock(lockPath)) continue;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for machine update policy lock (${lockPath}).`);
      }
      Atomics.wait(POLICY_LOCK_WAIT_BUFFER, 0, 0, POLICY_LOCK_POLL_MS);
    }
  }
  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { token?: unknown };
        if (parsed.token === token) {
          fs.unlinkSync(lockPath);
        }
      } catch {
        // Lock was already released or replaced.
      }
    }
  }
}

/**
 * Reads `<ADE_HOME>/update-policy.json`, falling back automatically to its
 * `.lkg` backup if the primary file is corrupt or torn.
 */
export function readUpdatePolicyWithSource(
  env: NodeJS.ProcessEnv = process.env,
): UpdatePolicyReadResult {
  const filePath = updatePolicyFilePath(env);
  const result = readJsonWithRecovery(filePath, isValidRawUpdatePolicy);
  if (result.value !== null) {
    return { policy: normalizeRawPolicy(result.value), source: result.source };
  }
  return { policy: defaultUpdatePolicy(), source: result.source };
}

/**
 * Reads `<ADE_HOME>/update-policy.json` for safety guards. Allows first-run
 * `missing`, recovers from valid `.lkg`, and throws `UpdatePolicyUnrecoverableError`
 * when both primary and `.lkg` are corrupt instead of treating them as empty.
 */
export function assertUpdatePolicyReadable(
  env: NodeJS.ProcessEnv = process.env,
): UpdatePolicy {
  const result = readUpdatePolicyWithSource(env);
  if (result.source === "unrecoverable") {
    throw new UpdatePolicyUnrecoverableError(updatePolicyFilePath(env));
  }
  return result.policy;
}

export function readUpdatePolicy(env: NodeJS.ProcessEnv = process.env): UpdatePolicy {
  return readUpdatePolicyWithSource(env).policy;
}

function writeUpdatePolicyUnlocked(
  policy: Omit<UpdatePolicy, "schema" | "updatedAt"> & { updatedAt?: string },
  env: NodeJS.ProcessEnv = process.env,
  now: () => Date = () => new Date(),
  options: { allowOverwriteCorrupt?: boolean } = {},
): UpdatePolicy {
  const filePath = updatePolicyFilePath(env);
  const existingState = readUpdatePolicyWithSource(env);
  if (existingState.source === "unrecoverable" && !options.allowOverwriteCorrupt) {
    throw new UpdatePolicyUnrecoverableError(filePath);
  }
  const updatedAt = policy.updatedAt?.trim() || now().toISOString();
  const normalized = normalizeRawPolicy({
    schema: UPDATE_POLICY_SCHEMA_VERSION,
    skippedVersions: policy.skippedVersions,
    lastKnownGoodVersion: policy.lastKnownGoodVersion ?? null,
    minCompatLevel: policy.minCompatLevel ?? null,
    recentlyInstalledUpdate: policy.recentlyInstalledUpdate ?? null,
    updatedAt,
  });
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  // Only rotate the existing primary into `.lkg` when it is valid JSON matching
  // the schema — repairing a corrupt primary must preserve the valid `.lkg`.
  // Publish `.lkg` via atomic rename so concurrent readers never see a partial backup.
  const existingValidPrimary = fs.existsSync(filePath)
    ? readValidJson(filePath, isValidRawUpdatePolicy)
    : null;
  if (existingValidPrimary !== null) {
    try {
      writeFileAtomic(`${filePath}.lkg`, `${JSON.stringify(existingValidPrimary, null, 2)}\n`, { fsync: true });
    } catch {
      // The primary atomic write can still succeed when the backup write fails.
    }
  }
  writeFileAtomic(filePath, `${JSON.stringify(normalized, null, 2)}\n`, { fsync: true });
  return normalized;
}

/**
 * Atomically writes `<ADE_HOME>/update-policy.json`, keeping the previous valid
 * copy at `<ADE_HOME>/update-policy.json.lkg`. Refuses to overwrite an
 * unrecoverable policy unless `allowOverwriteCorrupt: true` is passed.
 */
export function writeUpdatePolicy(
  policy: Omit<UpdatePolicy, "schema" | "updatedAt"> & { updatedAt?: string },
  env: NodeJS.ProcessEnv = process.env,
  now: () => Date = () => new Date(),
  options: { allowOverwriteCorrupt?: boolean } = {},
): UpdatePolicy {
  return withUpdatePolicyLock(env, () => writeUpdatePolicyUnlocked(policy, env, now, options));
}

export function recordSkippedUpdateVersion(args: {
  version: string;
  reason: string;
  toVersion?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  now?: () => Date;
  /**
   * When true (closed-app desktop updates), also mirrors `wentBackFrom` and
   * pauses `autoUpdatePreferences.automaticInstall` in desktop `ade-state.json`
   * so older desktop builds do not auto-reinstall the failed build on reopen.
   */
  syncDesktopState?: boolean;
}): UpdatePolicy {
  const normalizedVersion = normalizePolicyVersion(args.version);
  if (!normalizedVersion) {
    return readUpdatePolicy(args.env);
  }
  const now = args.now ?? (() => new Date());
  const timestamp = now().toISOString();
  const toVersion = normalizePolicyVersion(args.toVersion);
  const nextEntry: SkippedUpdateVersionEntry = {
    version: normalizedVersion,
    reason: args.reason.trim() || "skipped",
    recordedAt: timestamp,
    ...(toVersion ? { toVersion } : {}),
  };
  const saved = withUpdatePolicyLock(args.env, () => {
    const current = assertUpdatePolicyReadable(args.env);
    const skippedVersions = deduplicateSkippedEntries([...current.skippedVersions, nextEntry]);
    return writeUpdatePolicyUnlocked(
      {
        ...current,
        skippedVersions,
        updatedAt: timestamp,
      },
      args.env,
      now,
    );
  });
  if (args.syncDesktopState === true) {
    syncSkippedVersionToDesktopState({
      entry: nextEntry,
      env: args.env,
      platform: args.platform,
    });
  }
  return saved;
}

export function clearSkippedUpdateVersion(
  version: string,
  env: NodeJS.ProcessEnv = process.env,
  now: () => Date = () => new Date(),
  options: { syncDesktopState?: boolean; platform?: NodeJS.Platform } = {},
): UpdatePolicy {
  const normalizedVersion = normalizePolicyVersion(version);
  if (!normalizedVersion) return readUpdatePolicy(env);
  const saved = withUpdatePolicyLock(env, () => {
    const current = assertUpdatePolicyReadable(env);
    const skippedVersions = current.skippedVersions.filter(
      (entry) => compareUpdateVersions(entry.version, normalizedVersion) !== 0,
    );
    return writeUpdatePolicyUnlocked(
      {
        ...current,
        skippedVersions,
        updatedAt: now().toISOString(),
      },
      env,
      now,
    );
  });
  if (options.syncDesktopState === true) {
    clearMatchingDesktopWentBackFrom({
      version: normalizedVersion,
      env,
      platform: options.platform,
    });
  }
  return saved;
}

export function recordLastKnownGoodVersion(args: {
  version: string;
  minCompatLevel?: number | null;
  recentlyInstalledUpdate?: RecentlyInstalledMachineUpdate | null;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}): UpdatePolicy {
  const normalizedVersion = normalizePolicyVersion(args.version);
  if (!normalizedVersion) return readUpdatePolicy(args.env);
  const now = args.now ?? (() => new Date());
  return withUpdatePolicyLock(args.env, () => {
    const current = assertUpdatePolicyReadable(args.env);
    const nextCompat = typeof args.minCompatLevel === "number"
      && Number.isInteger(args.minCompatLevel)
      && args.minCompatLevel >= 1
      ? Math.max(current.minCompatLevel ?? 0, args.minCompatLevel)
      : current.minCompatLevel ?? null;
    return writeUpdatePolicyUnlocked(
      {
        ...current,
        lastKnownGoodVersion: normalizedVersion,
        minCompatLevel: nextCompat,
        recentlyInstalledUpdate: args.recentlyInstalledUpdate !== undefined
          ? args.recentlyInstalledUpdate
          : current.recentlyInstalledUpdate ?? null,
        updatedAt: now().toISOString(),
      },
      args.env,
      now,
    );
  });
}

/** Builds and machines the closed-app Brain may install updates on (never DAEX Cloud, dev or a disabled apply). */
export function isBrainQuietAutoUpdateEligible(
  currentVersion: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!currentVersion.trim() || isGateExemptVersion(currentVersion)) return false;
  if (isAdeCloudComputer(env)) return false;
  if (normalizeAppPackageChannel(env.ADE_PACKAGE_CHANNEL) !== "stable") return false;
  if (env.ADE_DISABLE_AUTO_UPDATE_APPLY === "1") return false;
  return true;
}

/**
 * True on the real machine home when no desktop app data folder exists (a
 * headless box that never installed the desktop): there is no `ade-state.json`
 * to read, so the machine has the product defaults. False for an isolated or
 * test home, which never acts for the machine.
 */
export function isMachineHomeWithoutDesktopState(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (env.ADE_DESKTOP_USER_DATA_PATH?.trim()) return false;
  if (env.VITEST || env.NODE_ENV === "test") return false;
  if (!isMachineAdeHome(resolveMachineAdeDir(env))) return false;
  // Only a folder confirmed absent: one that cannot be checked (permissions,
  // a disk error) may hold a saved opt-out, so it is not "no desktop".
  return desktopUserDataCandidates(env, platform).every((dir) => {
    try {
      fs.statSync(dir);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === "ENOENT";
    }
  });
}

/**
 * Resolves the desktop app's `ade-state.json` path only when safe to touch:
 * - explicitly named via `ADE_DESKTOP_USER_DATA_PATH`, or
 * - on the real default machine home (never for isolated test `ADE_HOME`s or
 *   Vitest runs without an explicit override).
 */
export function resolveDesktopGlobalStatePath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const explicitDir = env.ADE_DESKTOP_USER_DATA_PATH?.trim();
  if (explicitDir) {
    return path.join(explicitDir, "ade-state.json");
  }
  if (env.VITEST || env.NODE_ENV === "test") return null;
  const adeDir = resolveMachineAdeDir(env);
  if (!isMachineAdeHome(adeDir)) return null;
  for (const dir of desktopUserDataCandidates(env, platform)) {
    try {
      if (fs.statSync(dir).isDirectory()) return path.join(dir, "ade-state.json");
    } catch {
      // Not there (or not readable: `isMachineHomeWithoutDesktopState` tells the two apart).
    }
  }
  return null;
}

/** Where the desktop app keeps its data on this platform, in lookup order. */
function desktopUserDataCandidates(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const home = os.homedir();
  if (platform === "darwin") return [path.join(home, "Library", "Application Support", "ADE")];
  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || path.join(home, "AppData", "Roaming");
    return [path.join(appData, "ADE")];
  }
  const configHome = env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config");
  return [path.join(configHome, "ADE"), path.join(configHome, "ade-desktop")];
}

function readLegacyDesktopWentBackFrom(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): SkippedUpdateVersionEntry | null {
  const statePath = resolveDesktopGlobalStatePath(env, platform);
  if (!statePath) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8")) as unknown;
    if (!isRecord(parsed) || !isRecord(parsed.wentBackFrom)) return null;
    const wentBack = parsed.wentBackFrom;
    const version = normalizePolicyVersion(typeof wentBack.version === "string" ? wentBack.version : null);
    if (!version) return null;
    const toVersion = normalizePolicyVersion(typeof wentBack.toVersion === "string" ? wentBack.toVersion : null);
    const recordedAt = typeof wentBack.at === "string" && wentBack.at.trim()
      ? wentBack.at.trim()
      : new Date(0).toISOString();
    return {
      version,
      reason: "went_back",
      recordedAt,
      ...(toVersion ? { toVersion } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Best-effort mirror of a skipped/failed build into desktop `ade-state.json`'s
 * `wentBackFrom` and `autoUpdatePreferences.automaticInstall = false`, matching
 * `desktopStartupRecovery.ts` so even an older desktop build does not silently
 * reinstall a build that failed closed-app health verification.
 */
function syncSkippedVersionToDesktopState(args: {
  entry: SkippedUpdateVersionEntry;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): void {
  const statePath = resolveDesktopGlobalStatePath(args.env, args.platform);
  if (!statePath) return;
  let state: Record<string, unknown>;
  try {
    const raw = fs.readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return;
    state = parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return;
    state = {};
  }
  const existingPrefs = isRecord(state.autoUpdatePreferences) ? state.autoUpdatePreferences : {};
  const wasAutomaticInstallOn = typeof existingPrefs.automaticInstall === "boolean"
    ? existingPrefs.automaticInstall
    : DEFAULT_AUTO_UPDATE_PREFERENCES.automaticInstall;
  const previouslyPaused = isRecord(state.wentBackFrom) && state.wentBackFrom.pausedAutomaticInstall === true;
  const onlyWhenIdle = typeof existingPrefs.onlyWhenIdle === "boolean" ? existingPrefs.onlyWhenIdle : true;
  const nextState: Record<string, unknown> = {
    ...state,
    autoUpdatePreferences: {
      automaticInstall: false,
      onlyWhenIdle,
    },
    wentBackFrom: {
      version: args.entry.version,
      toVersion: args.entry.toVersion ?? args.entry.version,
      at: args.entry.recordedAt,
      pausedAutomaticInstall: wasAutomaticInstallOn || previouslyPaused,
    },
  };
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
    writeFileAtomic(statePath, `${JSON.stringify(nextState, null, 2)}\n`, { fsync: true });
  } catch (error) {
    captureError(error, {
      handled: true,
      level: "warning",
      fingerprint: ["updater", "desktop_state_went_back_mirror_failed"],
      tags: { surface: "updater" },
    });
  }
}

function clearMatchingDesktopWentBackFrom(args: {
  version: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): void {
  const statePath = resolveDesktopGlobalStatePath(args.env, args.platform);
  if (!statePath) return;
  let state: Record<string, unknown>;
  let wentBack: Record<string, unknown>;
  try {
    const raw = fs.readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed) || !isRecord(parsed.wentBackFrom)) return;
    state = parsed;
    wentBack = parsed.wentBackFrom;
  } catch {
    return;
  }
  const wentBackVersion = typeof wentBack.version === "string"
    ? normalizePolicyVersion(wentBack.version)
    : null;
  if (!wentBackVersion || compareUpdateVersions(wentBackVersion, args.version) !== 0) {
    return;
  }
  const nextState: Record<string, unknown> = { ...state };
  delete nextState.wentBackFrom;
  if (wentBack.pausedAutomaticInstall === true) {
    const existingPrefs = isRecord(state.autoUpdatePreferences) ? state.autoUpdatePreferences : {};
    const onlyWhenIdle = typeof existingPrefs.onlyWhenIdle === "boolean" ? existingPrefs.onlyWhenIdle : true;
    nextState.autoUpdatePreferences = {
      ...existingPrefs,
      automaticInstall: true,
      onlyWhenIdle,
    };
  }
  try {
    writeFileAtomic(statePath, `${JSON.stringify(nextState, null, 2)}\n`, { fsync: true });
  } catch (error) {
    captureError(error, {
      handled: true,
      level: "warning",
      fingerprint: ["updater", "desktop_state_went_back_clear_failed"],
      tags: { surface: "updater" },
    });
  }
}

/**
 * Best-effort mirror of `recentlyInstalledUpdate` into desktop's `ade-state.json`
 * so opening the app after a closed-app Mac or Windows update gives desktop's
 * startup recovery and post-update transaction the exact `fromVersion` and
 * verification state. Never throws on missing/corrupt desktop state.
 */
function syncRecentlyInstalledToDesktopState(args: {
  update: RecentlyInstalledMachineUpdate;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  repo?: string;
}): void {
  const statePath = resolveDesktopGlobalStatePath(args.env, args.platform);
  if (!statePath) return;
  let state: Record<string, unknown>;
  try {
    const raw = fs.readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return;
    state = parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      // Corrupt or unreadable state file: never overwrite it.
      return;
    }
    state = {};
  }
  const repo = args.repo?.trim() || DEFAULT_ADE_RELEASE_REPO;
  const tag = releaseTagForVersion(args.update.version);
  const desktopRecord: Record<string, unknown> = {
    version: args.update.version,
    installedAt: args.update.installedAt,
    ...(args.update.fromVersion ? { fromVersion: args.update.fromVersion } : {}),
    ...(args.update.automatic ? { automatic: true } : {}),
    releaseNotesUrl: null,
    githubReleaseUrl: `https://github.com/${repo}/releases/tag/${tag}`,
    ...(args.update.verified && args.update.verifiedAt ? { serviceUpdatedAt: args.update.verifiedAt } : {}),
  };
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
    writeFileAtomic(statePath, `${JSON.stringify({ ...state, recentlyInstalledUpdate: desktopRecord }, null, 2)}\n`, {
      fsync: true,
    });
  } catch (error) {
    // Best effort: the machine-level update-policy.json already holds the record.
    captureError(error, {
      handled: true,
      level: "warning",
      fingerprint: ["updater", "desktop_state_mirror_failed"],
      tags: { surface: "updater" },
    });
  }
}

export function recordRecentlyInstalledUpdate(args: {
  update: RecentlyInstalledMachineUpdate;
  minCompatLevel?: number | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  now?: () => Date;
  syncDesktopState?: boolean;
  repo?: string;
}): UpdatePolicy {
  const now = args.now ?? (() => new Date());
  const normalized = normalizeRecentlyInstalled(args.update);
  if (!normalized) return readUpdatePolicy(args.env);
  const saved = withUpdatePolicyLock(args.env, () => {
    const current = assertUpdatePolicyReadable(args.env);
    const nextCompat = typeof args.minCompatLevel === "number"
      && Number.isInteger(args.minCompatLevel)
      && args.minCompatLevel >= 1
      ? Math.max(current.minCompatLevel ?? 0, args.minCompatLevel)
      : current.minCompatLevel ?? null;
    return writeUpdatePolicyUnlocked(
      {
        ...current,
        lastKnownGoodVersion: normalized.verified
          ? normalized.version
          : current.lastKnownGoodVersion ?? null,
        minCompatLevel: nextCompat,
        recentlyInstalledUpdate: normalized,
        updatedAt: now().toISOString(),
      },
      args.env,
      now,
    );
  });
  if (args.syncDesktopState !== false) {
    syncRecentlyInstalledToDesktopState({
      update: normalized,
      env: args.env,
      platform: args.platform,
      repo: args.repo,
    });
  }
  return saved;
}

/**
 * Checks whether `targetVersion` is on this machine's skip/rollback deny-list
 * (`update-policy.json`, plus legacy desktop `ade-state.json` `wentBackFrom`).
 * Compares versions semantically with `compareUpdateVersions`.
 *
 * Fails closed (`UpdatePolicyUnrecoverableError`) if both `update-policy.json`
 * and its `.lkg` backup are corrupt/unreadable.
 */
export function findDeniedUpdateVersion(
  targetVersion: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): DeniedUpdateVersionMatch | null {
  const normalized = normalizePolicyVersion(targetVersion);
  if (!normalized) return null;
  const policy = assertUpdatePolicyReadable(env);
  const match = policy.skippedVersions.find(
    (entry) => compareUpdateVersions(entry.version, normalized) === 0,
  );
  if (match) {
    return { entry: match, source: "update-policy" };
  }
  const legacy = readLegacyDesktopWentBackFrom(env, platform);
  if (legacy && compareUpdateVersions(legacy.version, normalized) === 0) {
    return { entry: legacy, source: "desktop-state" };
  }
  return null;
}

const ROLLBACK_REASONS = new Set(["went_back", "health_check_failed"]);

/**
 * Checks whether this machine recorded a rollback away from `savedTrack` back
 * onto `runningTrack` (e.g. Go Back from Beta to Stable left `update-track.json`
 * on Beta). Used so `daex brain update` reconciles cleanly instead of wedging
 * in "switch didn't finish".
 *
 * When `trackUpdatedAt` is known, only rollbacks recorded at or after
 * `trackUpdatedAt` count as making the saved track stale — an older rollback
 * never cancels a newer deliberate track choice.
 */
export function findCrossTrackRollback(args: {
  runningTrack: UpdateTrack;
  savedTrack: UpdateTrack;
  trackUpdatedAt?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): DeniedUpdateVersionMatch | null {
  if (args.runningTrack === args.savedTrack) return null;
  const trackUpdatedAtMs = args.trackUpdatedAt ? Date.parse(args.trackUpdatedAt) : Number.NaN;
  const matchesRollback = (entry: SkippedUpdateVersionEntry): boolean => {
    if (!ROLLBACK_REASONS.has(entry.reason)) return false;
    if (updateTrackOfVersion(entry.version) !== args.savedTrack) return false;
    if (entry.toVersion && updateTrackOfVersion(entry.toVersion) !== args.runningTrack) return false;
    if (Number.isFinite(trackUpdatedAtMs)) {
      const recordedAtMs = Date.parse(entry.recordedAt);
      if (!Number.isFinite(recordedAtMs) || recordedAtMs < trackUpdatedAtMs) return false;
    }
    return true;
  };
  const policy = readUpdatePolicy(args.env);
  for (let index = policy.skippedVersions.length - 1; index >= 0; index -= 1) {
    const entry = policy.skippedVersions[index]!;
    if (matchesRollback(entry)) {
      return { entry, source: "update-policy" };
    }
  }
  const legacy = readLegacyDesktopWentBackFrom(args.env, args.platform);
  if (legacy && matchesRollback(legacy)) {
    return { entry: legacy, source: "desktop-state" };
  }
  return null;
}

export function formatSkippedVersionRefusal(
  targetVersion: string,
  match: DeniedUpdateVersionMatch,
): string {
  const version = normalizePolicyVersion(targetVersion) ?? targetVersion.trim();
  const reasonLabel = match.entry.reason === "went_back"
    ? "this machine rolled back from it"
    : match.entry.reason === "health_check_failed"
      ? "it failed post-update health verification on this machine"
      : `it is on this machine's skip list (${match.entry.reason})`;
  return `Refusing to install ${BRAND.NAME} ${version} because ${reasonLabel}. Wait for a newer release, or pass --force to install it anyway.`;
}
