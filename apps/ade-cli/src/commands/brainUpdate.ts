import { execFile, spawn, spawnSync, type SpawnOptions } from "node:child_process";
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_ADE_RELEASE_REPO,
  RELEASE_CHECKSUMS_ASSET,
  RELEASE_DOWNLOAD_TIMEOUT_MS,
  detectRuntimeTargetResult,
  downloadReleaseAsset,
  fetchReleaseManifestJson,
  pickRuntimeReleaseAssetNames,
  readSha256SumsFile,
  releaseAssetUrl,
  runtimeBinaryAssetName,
  runtimeNativeArchiveAssetName,
  sha256File,
} from "../lib/releaseAssets";
import { resolveTrustedWindowsTool } from "../lib/trustedWindowsTools";
import {
  BETA_FEED_MANIFEST_URL,
  LATEST_STABLE_MANIFEST_URL,
  RELEASE_MANIFEST_ASSET,
  normalizeUpdateTrack,
  parseReleaseManifest,
  shippedVersionOrNull,
  updateTrackLabel,
  updateTrackOfVersion,
  type ReleaseManifest,
  type UpdateTrack,
} from "../../../desktop/src/shared/updateTrack";
import {
  fetchTrafficCopFeedManifestJson,
  fetchTrafficCopPolicy,
  findRevokedReleaseInPolicy,
  normalizeTrafficCopBaseUrl,
  resolveTrackManifestWithTrafficCopFallback,
  setTrafficCopAccountTrack,
  trafficCopPlatformSlug,
  type TrafficCopAuthContext,
  type TrafficCopUpdatePolicy,
} from "../../../desktop/src/shared/trafficCopClient";
import { readLocalAccountMachineKey } from "../services/account/accountMachineSignOut";
import { resolveSharedTrafficCopContext } from "../services/account/sharedAccountAuthService";
import { compareUpdateVersions } from "../../../desktop/src/shared/updateVersions";
import { DB_COMPAT_LEVEL, LEGACY_DB_COMPAT_LEVEL } from "../../../desktop/src/shared/releaseCompat";
import { resolveAdeLayout } from "../../../desktop/src/shared/adeLayout";
import { pathComparisonKey } from "../../../desktop/src/main/services/shared/pathCompare";
import { writeFileAtomicAsync } from "../../../desktop/src/main/services/state/durableFile";
import { readDbCompatRecord, type DbCompatRecord } from "../../../desktop/src/main/services/state/dbCompatRecord";
import { captureError } from "../../../desktop/src/shared/sentry/capture";
import { readLastFailure, lastFailurePathForMachine } from "../../../desktop/src/main/services/runtime/lastFailureStore";
import {
  readSavedUpdateTrack,
  resolveSelectedUpdateTrack,
  settlePendingTrackSwitch,
  writeSavedUpdateTrack,
} from "../services/runtime/updateTrackStore";
import {
  assertUpdatePolicyReadable,
  findCrossTrackRollback,
  findDeniedUpdateVersion,
  formatSkippedVersionRefusal,
  normalizePolicyVersion,
  readUpdatePolicy,
  recordRecentlyInstalledUpdate,
  recordSkippedUpdateVersion,
} from "../services/runtime/updatePolicyStore";
import { ensureDaexCommandBesideBinary, keepDaexLinkOnlyIfItAnswers } from "../services/runtime/daexCommand";
import { applyWindowsDesktopUpdate } from "./windowsDesktopRescue";
import { readDesktopAppUpdateStatus, type DesktopAppUpdateStatusRead } from "../services/runtime/desktopAppUpdateBridge";
import {
  resolveBotsStateRoot,
  resolveMachineAdeLayout,
  resolvePersonalChatsStateRoot,
  resolveReachableMachineDesktopBridgeSocketPath,
  resolveReachableMachineRuntimeSocketPath,
} from "../services/projects/machineLayout";
import { ProjectRegistry } from "../services/projects/projectRegistry";
import { JsonRpcClient } from "../lib/jsonRpcClient";
import { clearBrainStopIntent, noteBrainStopIntent } from "../../../desktop/src/main/services/runtime/liveTurnProjects";
import { BRAND } from "../../../desktop/src/shared/brand";
import {
  announceUpdateTransitionToLocalBrain,
  type UpdateTransitionAnnouncement,
} from "../services/runtime/localBrainUpdateAnnouncement";
import { stripCliNamePrefix } from "../../../desktop/src/shared/cliCommandNames";

type BrainUpdateExecFile = (
  file: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeout?: number },
) => Promise<{ stdout: string | Buffer; stderr: string | Buffer }>;

const execFileAsync = promisify(execFile) as BrainUpdateExecFile;

const DEFAULT_RELEASE_REPO = DEFAULT_ADE_RELEASE_REPO;
const CHECKSUMS_ASSET = RELEASE_CHECKSUMS_ASSET;
const UPDATE_STATUS_FILE = "update-status.json";
const ROLLBACK_DIR_NAME = "rollback";
const ROLLBACK_MANIFEST_FILE = "rollback.json";
const UPDATE_USER_AGENT = `${BRAND.NAME} brain updater`;
/** How long an install waits for the brain to tell everyone it is updating. */
const UPDATE_ANNOUNCE_BUDGET_MS = 1_500;
/** How long post-restart health verification waits for the new brain to answer cleanly. */
const DEFAULT_HEALTH_VERIFY_TIMEOUT_MS = 30_000;
const DEFAULT_HEALTH_VERIFY_POLL_MS = 500;
const HEALTH_PROBE_CALL_TIMEOUT_MS = 3_000;

export class BrainUpdateUsageError extends Error {}

export type BrainHealthCheckResult =
  | { ok: true; version: string | null; detail: string }
  | { ok: false; reason: "timeout" | "version_mismatch" | "startup_failure" | "unhealthy"; detail: string };

export type BrainHealthProbeClient = Pick<JsonRpcClient, "request" | "close">;

export type VerifyPostRestartBrainHealthArgs = {
  expectedVersion: string;
  adeHome: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  socketPath?: string;
  restartStartedAt: number;
  timeoutMs?: number;
  pollIntervalMs?: number;
  connect?: (socketPath: string) => Promise<BrainHealthProbeClient>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export type BrainHealthVerifier = (
  args: Pick<VerifyPostRestartBrainHealthArgs, "expectedVersion" | "adeHome" | "env" | "platform" | "restartStartedAt">,
) => Promise<BrainHealthCheckResult>;

export type BrainUpdateState =
  | "idle"
  | "staging"
  | "staged"
  | "applying"
  | "restarting"
  | "succeeded"
  | "failed";

export type BrainUpdateStatus = {
  state: BrainUpdateState;
  updatedAt: string;
  message: string;
  version: string | null;
  currentVersion?: string | null;
  target: string | null;
  binaryPath: string | null;
  runtimePath: string | null;
  pid?: number;
  error?: string;
};

type BrainUpdateManifest = {
  version: string;
  previousVersion?: string | null;
  repo: string;
  target: string;
  adeHome: string;
  binaryPath: string;
  runtimeTargetDir: string;
  stagedRuntimeRoot: string;
  stagedBinaryPath: string;
  nativeArchivePath: string;
  restartService: boolean;
  force?: boolean;
  /** True when staged by an automatic closed-app quiet update. */
  automatic?: boolean;
  createdAt: string;
};

type BrainRollbackRecord = {
  previousVersion: string | null;
  replacedByVersion: string;
  target: string;
  adeHome: string;
  binaryPath: string;
  runtimeTargetDir: string;
  backupBinaryPath: string | null;
  backupRuntimeDir: string | null;
  recordedAt: string;
};

type BrainUpdateOptions = {
  action: "run" | "status" | "check" | "apply-staged" | "go-back" | "track";
  repo: string;
  version: string;
  installDir: string | null;
  dryRun: boolean;
  foreground: boolean;
  restartService: boolean;
  force: boolean;
  manifestPath: string | null;
  trackTarget: UpdateTrack | null;
};

export type BrainUpdateDeps = {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  execPath?: string;
  currentVersion?: string;
  now?: () => Date;
  tmpDir?: () => Promise<string>;
  downloadFile?: (url: string, outPath: string) => Promise<void>;
  execFile?: BrainUpdateExecFile;
  spawnDetached?: (command: string, args: string[], options: SpawnOptions) => void;
  runCommand?: typeof runCommand;
  /** Where macOS looks for the installed ADE app. */
  applicationsDirs?: readonly string[];
  /** Reads the Beta feed's `beta.json` (null for a 404). Injected in tests. */
  fetchBetaManifest?: () => Promise<unknown | null>;
  /** Reads the newest Stable release's `release-manifest.json` (null for a 404). Injected in tests. */
  fetchStableManifest?: () => Promise<unknown | null>;
  /** Reads a specific release's `release-manifest.json` (null for a 404). Injected in tests. */
  fetchReleaseManifest?: (url: string) => Promise<unknown | null>;
  /** Optional Traffic Cop base URL override (tests/CLI). */
  trafficCopBaseUrl?: string | null;
  /** Optional Traffic Cop auth context override (tests/CLI). */
  getTrafficCopAuth?: () => Promise<TrafficCopAuthContext | null>;
  /** Injectable Traffic Cop manifest/policy/track helpers (for tests). */
  fetchTrafficCopManifest?: typeof fetchTrafficCopFeedManifestJson;
  fetchTrafficCopPolicy?: typeof fetchTrafficCopPolicy;
  setTrafficCopTrack?: typeof setTrafficCopAccountTrack;
  /**
   * Optional post-download gate (used by closed-app quiet auto-updates).
   * Called after assets are downloaded, verified, and staged — right before
   * stopping the Brain service. Returning `{ allowed: false }` aborts cleanly
   * without interrupting active work.
   */
  canApplyStaged?: () => Promise<{ allowed: boolean; reason?: string }>;
  /** Marks the staged update as automatic (closed-app quiet update) for quiet What's New. */
  automatic?: boolean;
  /** Lists local database files for `dbCompat` downgrade safety checks. Injected in tests. */
  listDatabasePaths?: () => Array<{ label: string; dbPath: string }>;
  /** Verifies post-restart brain health on the expected version. Injected in tests. */
  verifyHealth?: BrainHealthVerifier;
  /** What the open app says about its updater (`none` with no app). Injected in tests. */
  readDesktopAppUpdateStatus?: () => Promise<DesktopAppUpdateStatusRead>;
  /**
   * Tells the local brain an install is about to stop it, or that one was
   * called off (`announceUpdateTransitionToLocalBrain`). Injected in tests.
   */
  announceUpdateTransition?: (
    socketPath: string,
    announcement: UpdateTransitionAnnouncement,
  ) => Promise<unknown>;
};

/**
 * Verifies that the restarted brain actually comes up on `expectedVersion`,
 * answers `ade/initialize` and `ping`, responds on `projects.list` when
 * supported (confirming its database/registry layer opened cleanly), and has
 * not recorded a post-restart startup or DB open failure.
 */
export async function verifyPostRestartBrainHealth(
  args: VerifyPostRestartBrainHealthArgs,
): Promise<BrainHealthCheckResult> {
  const expected = normalizePolicyVersion(args.expectedVersion);
  const timeoutMs = Math.max(100, args.timeoutMs ?? DEFAULT_HEALTH_VERIFY_TIMEOUT_MS);
  const pollIntervalMs = Math.max(10, args.pollIntervalMs ?? DEFAULT_HEALTH_VERIFY_POLL_MS);
  const now = args.now ?? (() => Date.now());
  // Keep the retry timer referenced: inside a detached `--apply-staged` helper,
  // an unref'd timer can let Node exit cleanly before retrying or rolling back.
  const sleep = args.sleep ?? ((ms: number) => new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  }));
  const connect = args.connect ?? JsonRpcClient.connect;
  const platform = args.platform ?? process.platform;
  const targetEnv: NodeJS.ProcessEnv = { ...(args.env ?? process.env), ADE_HOME: args.adeHome };
  const deadline = now() + timeoutMs;

  const checkStartupFailure = (): BrainHealthCheckResult | null => {
    const failure = readLastFailure({ kind: "machine", env: targetEnv });
    if (!failure) return null;
    if (failure.component !== "brain_startup" && failure.component !== "project_db_open") return null;
    const failureAtMs = Date.parse(failure.at);
    if (!Number.isFinite(failureAtMs) || failureAtMs < args.restartStartedAt) return null;
    return {
      ok: false,
      reason: "startup_failure",
      detail: `Brain recorded a ${failure.component} failure (${failure.code}): ${failure.message}`,
    };
  };

  let lastReason: "timeout" | "version_mismatch" | "unhealthy" = "timeout";
  let lastDetail = `Timed out waiting for ${BRAND.NAME} brain ${expected ?? args.expectedVersion} to become healthy.`;

  for (;;) {
    const startupFailure = checkStartupFailure();
    if (startupFailure) return startupFailure;

    const remainingMs = Math.max(1, deadline - now());
    const callTimeoutMs = Math.min(HEALTH_PROBE_CALL_TIMEOUT_MS, remainingMs);
    const socketPath = args.socketPath ?? resolveReachableMachineRuntimeSocketPath(targetEnv, platform);
    let client: BrainHealthProbeClient | null = null;
    let connectTimedOut = false;
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const connectPromise = connect(socketPath).then((connected) => {
        if (connectTimedOut) {
          try {
            connected.close();
          } catch {
            // Already closed.
          }
          throw new Error("Timed out connecting to background service.");
        }
        return connected;
      });
      // Prevent unhandledRejection if connect settles after timeoutPromise wins the race.
      void connectPromise.catch(() => undefined);
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        connectTimer = setTimeout(() => {
          connectTimedOut = true;
          reject(new Error("Timed out connecting to background service."));
        }, callTimeoutMs);
      });
      client = await Promise.race([connectPromise, timeoutPromise]);
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      const initResult = await client.request<Record<string, unknown>>(
        "ade/initialize",
        {
          protocolVersion: "2025-06-18",
          clientInfo: { name: "daex-brain-update-health", version: "1" },
          identity: { callerId: "daex-brain-update-health", role: "cto" },
        },
        { timeoutMs: callTimeoutMs },
      );
      const runtimeInfo = isRecord(initResult) && isRecord(initResult.runtimeInfo)
        ? initResult.runtimeInfo
        : null;
      const capabilities = isRecord(initResult) && isRecord(initResult.capabilities)
        ? initResult.capabilities
        : null;
      const actualVersion = typeof runtimeInfo?.version === "string"
        ? normalizePolicyVersion(runtimeInfo.version)
        : null;
      if (expected && (!actualVersion || compareUpdateVersions(actualVersion, expected) !== 0)) {
        lastReason = "version_mismatch";
        lastDetail = `Background service answered on ${actualVersion ?? "an unknown version"}, expected ${expected}.`;
      } else {
        await client.request("ping", {}, { timeoutMs: callTimeoutMs });
        if (capabilities?.projects === true) {
          await client.request("projects.list", {}, { timeoutMs: callTimeoutMs });
        }
        const postProbeFailure = checkStartupFailure();
        if (postProbeFailure) return postProbeFailure;
        return {
          ok: true,
          version: actualVersion,
          detail: `Background service is healthy on ${actualVersion ?? expected ?? "the updated build"}.`,
        };
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      lastReason = lastReason === "version_mismatch" ? "version_mismatch" : "timeout";
      lastDetail = `Background service did not pass health check: ${errorMessage}`;
    } finally {
      if (connectTimer) clearTimeout(connectTimer);
      try {
        client?.close();
      } catch {
        // Already closed.
      }
    }

    if (now() >= deadline) {
      const finalStartupFailure = checkStartupFailure();
      if (finalStartupFailure) return finalStartupFailure;
      return { ok: false, reason: lastReason, detail: lastDetail };
    }
    await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - now())));
  }
}

function uniqueDatabaseCandidates(
  entries: Array<{ label: string; dbPath: string }>,
): Array<{ label: string; dbPath: string }> {
  const seen = new Set<string>();
  const result: Array<{ label: string; dbPath: string }> = [];
  for (const entry of entries) {
    const key = pathComparisonKey(entry.dbPath);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(entry);
  }
  return result;
}

/**
 * Every database on this machine that a brain downgrade could open:
 * - the machine database (`~/.ade/ade.db`),
 * - personal chats (`~/.ade/personal-chats/state`),
 * - scouts/bots (`~/.ade/bots/state`, checking `.daex/ade.db`, `.ade/ade.db`,
 *   and direct `ade.db`), and
 * - every registered project's database.
 */
export function listLocalDatabasesForCompatCheck(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Array<{ label: string; dbPath: string }> {
  const layout = resolveMachineAdeLayout(env, platform);
  const personalRoot = resolvePersonalChatsStateRoot(layout);
  const botsRoot = resolveBotsStateRoot(layout);
  const candidates: Array<{ label: string; dbPath: string }> = [
    { label: `this computer's ${BRAND.NAME} data`, dbPath: path.join(layout.adeDir, "ade.db") },
    { label: "your personal chats", dbPath: resolveAdeLayout(personalRoot).dbPath },
    { label: "your personal chats", dbPath: path.join(personalRoot, ".daex", "ade.db") },
    { label: "your personal chats", dbPath: path.join(personalRoot, ".ade", "ade.db") },
    { label: `${BRAND.BOTS_NAME} state`, dbPath: resolveAdeLayout(botsRoot).dbPath },
    { label: `${BRAND.BOTS_NAME} state`, dbPath: path.join(botsRoot, ".daex", "ade.db") },
    { label: `${BRAND.BOTS_NAME} state`, dbPath: path.join(botsRoot, ".ade", "ade.db") },
    { label: `${BRAND.BOTS_NAME} state`, dbPath: path.join(botsRoot, "ade.db") },
  ];
  for (const project of new ProjectRegistry(layout).list()) {
    const label = project.displayName || path.basename(project.rootPath);
    candidates.push(
      { label, dbPath: resolveAdeLayout(project.rootPath).dbPath },
      { label, dbPath: path.join(project.rootPath, ".daex", "ade.db") },
      { label, dbPath: path.join(project.rootPath, ".ade", "ade.db") },
    );
  }
  return uniqueDatabaseCandidates(candidates);
}

function readLocalDbCompatInfo(dbPath: string): { level: number | "unreadable"; record: DbCompatRecord | null } {
  const record = readDbCompatRecord(dbPath);
  if (record === "unreadable") return { level: "unreadable", record: null };
  if (record !== null) return { level: record.level, record };
  if (!fs.existsSync(dbPath)) return { level: 0, record: null };
  return { level: LEGACY_DB_COMPAT_LEVEL, record: null };
}

function isBetaVersionTag(version: string): boolean {
  return updateTrackOfVersion(version) === "beta" || /-beta\./i.test(version);
}

/**
 * Guards headless/CLI downgrades and cross-track installs against database
 * schema incompatibilities (`dbCompat` in `release-manifest.json` vs every
 * local `<db>.compat.json`, including `~/.ade/bots/state`, plus
 * `update-policy.json`'s `minCompatLevel`).
 *
 * A 404 on a `-beta.` release manifest is NEVER treated as safe level 1.
 */
async function assertTargetDbCompatSafe(args: {
  targetVersion: string;
  currentVersion: string | null;
  repo: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  crossedTrack: boolean;
  preloadedManifest?: ReleaseManifest | null;
  deps: BrainUpdateDeps;
}): Promise<void> {
  const normalizedTarget = normalizePolicyVersion(args.targetVersion);
  if (!normalizedTarget) {
    if (args.crossedTrack) {
      throw new Error(
        `Could not determine the target release version for this track switch, so ${BRAND.NAME} cannot verify database compatibility.`,
      );
    }
    return;
  }

  const shippedCurrent = shippedVersionOrNull(args.currentVersion);
  const isDowngrade = Boolean(shippedCurrent && compareUpdateVersions(normalizedTarget, shippedCurrent) < 0);
  const policy = assertUpdatePolicyReadable(args.env);
  const policyElevated = (policy.minCompatLevel ?? 0) > LEGACY_DB_COMPAT_LEVEL;
  const policyNewerLkg = Boolean(
    policy.lastKnownGoodVersion && compareUpdateVersions(normalizedTarget, policy.lastKnownGoodVersion) < 0,
  );

  let databases: Array<{ label: string; dbPath: string }>;
  try {
    databases = (args.deps.listDatabasePaths ?? (() => listLocalDatabasesForCompatCheck(args.env, args.platform)))();
  } catch (error) {
    if (isDowngrade || args.crossedTrack || policyElevated || policyNewerLkg) {
      throw new Error(
        `${BRAND.NAME} could not inspect local databases before installing ${normalizedTarget} (${error instanceof Error ? error.message : String(error)}). Refusing unsafe downgrade.`,
      );
    }
    return;
  }

  const dbLevels = databases.map((db) => ({ ...db, ...readLocalDbCompatInfo(db.dbPath) }));
  const hasUnreadableDb = dbLevels.some((db) => db.level === "unreadable");
  const hasElevatedDb = dbLevels.some((db) => typeof db.level === "number" && db.level > LEGACY_DB_COMPAT_LEVEL);
  const hasNewerOpenedDb = dbLevels.some((db) =>
    Boolean(db.record?.lastOpenedVersion && compareUpdateVersions(normalizedTarget, db.record.lastOpenedVersion) < 0),
  );

  const needsCompatCheck = isDowngrade
    || args.crossedTrack
    || hasUnreadableDb
    || hasElevatedDb
    || hasNewerOpenedDb
    || policyElevated
    || policyNewerLkg;
  if (!needsCompatCheck) return;

  for (const db of dbLevels) {
    if (db.level === "unreadable") {
      throw new Error(
        `${BRAND.NAME} could not read the database compatibility record for ${db.label}, so it refuses to install ${normalizedTarget}.`,
      );
    }
  }

  let manifest: ReleaseManifest | null = null;
  if (
    args.preloadedManifest
    && compareUpdateVersions(args.preloadedManifest.version, normalizedTarget) === 0
  ) {
    manifest = args.preloadedManifest;
  } else {
    const manifestUrl = brainUpdateAssetUrl(args.repo, normalizedTarget, RELEASE_MANIFEST_ASSET);
    const fetcher = args.deps.fetchReleaseManifest ?? fetchReleaseManifestJson;
    let raw: unknown | null;
    try {
      raw = await fetcher(manifestUrl);
    } catch (error) {
      throw new Error(
        `Could not read ${RELEASE_MANIFEST_ASSET} for ${normalizedTarget} (${error instanceof Error ? error.message : String(error)}), so ${BRAND.NAME} cannot verify database compatibility for this downgrade.`,
      );
    }
    if (raw === null) {
      if (isBetaVersionTag(normalizedTarget)) {
        throw new Error(
          `Release manifest for Beta build ${normalizedTarget} was not found (404). ${BRAND.NAME} never treats a missing Beta manifest as dbCompat level ${LEGACY_DB_COMPAT_LEVEL}, so this downgrade was refused.`,
        );
      }
      manifest = null;
    } else {
      manifest = parseReleaseManifest(raw);
      if (!manifest) {
        throw new Error(
          `Release manifest for ${normalizedTarget} could not be parsed, so ${BRAND.NAME} cannot verify database compatibility for this downgrade.`,
        );
      }
      if (compareUpdateVersions(manifest.version, normalizedTarget) !== 0) {
        throw new Error(
          `Release manifest for ${normalizedTarget} declares version ${manifest.version}, so ${BRAND.NAME} cannot verify database compatibility for this downgrade.`,
        );
      }
    }
  }

  const targetDbCompat = manifest ? manifest.dbCompat : LEGACY_DB_COMPAT_LEVEL;
  if (targetDbCompat == null) {
    throw new Error(
      `Release manifest for ${normalizedTarget} does not declare dbCompat, so ${BRAND.NAME} cannot verify database compatibility for this downgrade.`,
    );
  }

  if ((isDowngrade || args.crossedTrack) && targetDbCompat < DB_COMPAT_LEVEL) {
    throw new Error(
      `Refusing to install ${BRAND.NAME} ${normalizedTarget} (dbCompat ${targetDbCompat}): this build requires dbCompat ${DB_COMPAT_LEVEL}.`,
    );
  }
  if (policy.minCompatLevel != null && policy.minCompatLevel > targetDbCompat) {
    throw new Error(
      `Refusing to install ${BRAND.NAME} ${normalizedTarget} (dbCompat ${targetDbCompat}): this machine's update policy requires dbCompat ${policy.minCompatLevel}.`,
    );
  }
  for (const db of dbLevels) {
    if (typeof db.level === "number" && db.level > targetDbCompat) {
      throw new Error(
        `Refusing to downgrade to ${BRAND.NAME} ${normalizedTarget} (dbCompat ${targetDbCompat}): ${db.label} requires dbCompat ${db.level}.`,
      );
    }
  }
}

/**
 * "latest" on the Beta track is the build the Beta feed names. It never falls
 * back to the stable release: a machine that chose Beta must not be moved to
 * Stable because a feed read failed, and the reverse holds too. A pinned
 * `--version` is used as given.
 *
 * When a machine rolled back across tracks (e.g. Go Back from Beta to Stable
 * while `update-track.json` still named Beta), this reconciles onto the
 * running build's track instead of wedging in "switch didn't finish". When
 * `update-track.json` was intentionally updated to the other track, this
 * resolves that track's target and marks `crossedTrack: true` so the `dbCompat`
 * guard validates every local database before installing.
 */
async function resolveCliTrafficCopContext(
  deps: BrainUpdateDeps,
  env: NodeJS.ProcessEnv,
): Promise<{ baseUrl: string | null; auth: TrafficCopAuthContext | null }> {
  const isTest = Boolean(env.VITEST || env.NODE_ENV === "test");
  if (deps.trafficCopBaseUrl === undefined && !deps.getTrafficCopAuth) {
    if (isTest) return { baseUrl: null, auth: null };
    return await resolveSharedTrafficCopContext({
      env,
      secretsDir: resolveMachineAdeLayout(env).secretsDir,
      readMachineKey: (dir) => readLocalAccountMachineKey(dir),
    });
  }
  let baseUrl: string | null = deps.trafficCopBaseUrl !== undefined
    ? normalizeTrafficCopBaseUrl(deps.trafficCopBaseUrl)
    : null;
  if (deps.trafficCopBaseUrl === undefined && !isTest) {
    const shared = await resolveSharedTrafficCopContext({
      env,
      secretsDir: resolveMachineAdeLayout(env).secretsDir,
      readMachineKey: (dir) => readLocalAccountMachineKey(dir),
    });
    baseUrl = shared.baseUrl;
  }
  const auth = deps.getTrafficCopAuth ? await deps.getTrafficCopAuth().catch(() => null) : null;
  return { baseUrl, auth };
}

async function resolveRequestedBrainVersion(
  options: BrainUpdateOptions,
  deps: BrainUpdateDeps,
  env: NodeJS.ProcessEnv,
): Promise<{ version: string; track: UpdateTrack; crossedTrack: boolean; manifest: ReleaseManifest | null }> {
  const platform = deps.platform ?? process.platform;
  if (deps.currentVersion) {
    try {
      settlePendingTrackSwitch(deps.currentVersion, readBrainUpdateStatus(env), env);
    } catch (error) {
      // Best effort: unreadable status/track must not block a manual update.
      captureError(error, {
        handled: true,
        level: "warning",
        fingerprint: ["updater", "settle_pending_track_switch_failed"],
        tags: { surface: "updater" },
      });
    }
  }

  let track = resolveSelectedUpdateTrack(deps.currentVersion ?? null, env);
  const runningTrack = deps.currentVersion ? updateTrackOfVersion(deps.currentVersion) : track;

  if (options.version !== "latest" || options.repo !== DEFAULT_RELEASE_REPO) {
    const normalizedPin = normalizePolicyVersion(options.version);
    const crossedTrack = Boolean(
      deps.currentVersion && normalizedPin && updateTrackOfVersion(normalizedPin) !== runningTrack,
    );
    return { version: options.version, track, crossedTrack, manifest: null };
  }

  let crossedTrack = false;
  if (runningTrack !== track) {
    const savedTrackRecord = readSavedUpdateTrack(env);
    const crossTrackRollback = findCrossTrackRollback({
      runningTrack,
      savedTrack: track,
      trackUpdatedAt: savedTrackRecord?.updatedAt ?? null,
      env,
      platform,
    });
    if (crossTrackRollback) {
      track = runningTrack;
      if (!options.dryRun) {
        try {
          writeSavedUpdateTrack(runningTrack, env, deps.now);
        } catch (error) {
          // Best effort: proceed on the running track even if track file write fails.
          captureError(error, {
            handled: true,
            level: "warning",
            fingerprint: ["updater", "reconcile_track_write_failed"],
            tags: { surface: "updater" },
          });
        }
      }
    } else {
      crossedTrack = true;
    }
  }

  // Consult Traffic Cop first when configured (and no unit-test manifest stub overrides it).
  // Explicit 410 (revoked) / 503 (halted) stop immediately and NEVER fall back to GitHub;
  // ordinary Traffic Cop outages fall back seamlessly to direct GitHub feeds.
  const useCustomManifestOverride = track === "beta"
    ? Boolean(deps.fetchBetaManifest)
    : Boolean(deps.fetchStableManifest);
  const platformSlug = trafficCopPlatformSlug(platform, deps.arch ?? os.arch());
  let policy: TrafficCopUpdatePolicy | null = null;
  if (!useCustomManifestOverride) {
    const tc = await resolveCliTrafficCopContext(deps, env);
    if (tc.baseUrl) {
      if (tc.auth?.accessToken) {
        try {
          policy = await (deps.fetchTrafficCopPolicy ?? fetchTrafficCopPolicy)({
            baseUrl: tc.baseUrl,
            accessToken: tc.auth.accessToken,
            machineKey: tc.auth.machineKey,
            platform: platformSlug,
          });
        } catch (error) {
          captureError(error, {
            handled: true,
            level: "warning",
            fingerprint: ["updater", "cli_traffic_cop_policy_fallback"],
            tags: { surface: "updater", track },
          });
        }
        if (policy) {
          if (policy.trackSource === "account" && policy.track !== track) {
            track = policy.track;
            crossedTrack = track !== runningTrack;
          }
          const trackHalt = policy.halts[track];
          if (trackHalt?.halted) {
            throw new Error(
              `${updateTrackLabel(track)} updates are temporarily paused${trackHalt.reason ? ` (${trackHalt.reason})` : ""}. Try again shortly.`,
            );
          }
        }
      }
      const fetchGithub = (url: string) =>
        track === "beta"
          ? (deps.fetchBetaManifest ?? (() => fetchReleaseManifestJson(url)))()
          : (deps.fetchStableManifest ?? (() => fetchReleaseManifestJson(url)))();
      let resolved: Awaited<ReturnType<typeof resolveTrackManifestWithTrafficCopFallback>> | null = null;
      try {
        resolved = await resolveTrackManifestWithTrafficCopFallback({
          track,
          trafficCopBaseUrl: tc.baseUrl,
          trafficCopAuth: tc.auth,
          fetchTrafficCopManifest: deps.fetchTrafficCopManifest ?? fetchTrafficCopFeedManifestJson,
          fetchGithubManifest: fetchGithub,
          onTrafficCopFallback: (error) => {
            captureError(error, {
              handled: true,
              level: "warning",
              fingerprint: ["updater", "cli_traffic_cop_fallback"],
              tags: { surface: "updater", track },
            });
          },
        });
      } catch (error) {
        if (track === "beta") {
          throw new Error(
            `Could not read the Beta feed (${error instanceof Error ? error.message : String(error)}). This machine follows Beta, so nothing was changed. Try again later.`,
          );
        }
        if (crossedTrack) {
          throw error instanceof Error
            ? error
            : new Error(
              `Could not read the newest ${updateTrackLabel(track)} release manifest (${String(error)}), so ${BRAND.NAME} cannot verify database compatibility for this track switch.`,
            );
        }
      }
      if (resolved) {
        if (resolved.kind === "revoked") {
          throw new Error(
            `${BRAND.NAME} ${resolved.version ?? updateTrackLabel(track)} has been paused by the server${resolved.reason ? ` (${resolved.reason})` : ""}. Try again after a newer release.`,
          );
        }
        if (resolved.kind === "halted") {
          throw new Error(
            `${updateTrackLabel(track)} updates are temporarily paused${resolved.reason ? ` (${resolved.reason})` : ""}. Try again shortly.`,
          );
        }
        if (resolved.kind === "ok") {
          const revoked = policy
            ? findRevokedReleaseInPolicy(policy.revokedVersions, resolved.manifest.version, platformSlug)
            : null;
          if (revoked) {
            throw new Error(
              `${BRAND.NAME} ${revoked.version} has been paused by the server${revoked.reason ? ` (${revoked.reason})` : ""}. Try again after a newer release.`,
            );
          }
          return { version: resolved.manifest.tag, track, crossedTrack, manifest: resolved.manifest };
        }
        if (resolved.kind === "not_found") {
          if (track === "beta") {
            throw new Error("There is no Beta build right now. This machine follows Beta, so nothing was changed.");
          }
          if (crossedTrack) {
            throw new Error(
              `Could not read the newest ${updateTrackLabel(track)} release manifest, so ${BRAND.NAME} cannot verify database compatibility for this track switch.`,
            );
          }
          return { version: options.version, track, crossedTrack, manifest: null };
        }
        if (resolved.kind === "unreadable") {
          if (track === "beta") {
            throw new Error("The Beta feed has no usable build right now. This machine follows Beta, so nothing was changed.");
          }
          if (crossedTrack) {
            throw new Error(
              `Could not read the newest ${updateTrackLabel(track)} release manifest, so ${BRAND.NAME} cannot verify database compatibility for this track switch.`,
            );
          }
          return { version: options.version, track, crossedTrack, manifest: null };
        }
      }
    }
  }

  if (track !== "beta") {
    // The real tag, so a check can say "already current" instead of offering
    // "latest" as an update (`daex update` would then reinstall and restart).
    // An unreadable manifest keeps "latest" on same-track updates; a cross-track
    // move requires a readable manifest so `dbCompat` can be verified.
    try {
      const raw = await (deps.fetchStableManifest ?? (() => fetchReleaseManifestJson(LATEST_STABLE_MANIFEST_URL)))();
      const manifest = raw === null ? null : parseReleaseManifest(raw);
      if (manifest?.track === "stable") {
        return { version: manifest.tag, track, crossedTrack, manifest };
      }
      if (crossedTrack) {
        throw new Error(
          `Could not read the newest ${updateTrackLabel(track)} release manifest, so ${BRAND.NAME} cannot verify database compatibility for this track switch.`,
        );
      }
    } catch (error) {
      if (crossedTrack) {
        throw error instanceof Error
          ? error
          : new Error(
            `Could not read the newest ${updateTrackLabel(track)} release manifest (${String(error)}), so ${BRAND.NAME} cannot verify database compatibility for this track switch.`,
          );
      }
      // Offline or GitHub down on same-track update: the download below reports it.
    }
    return { version: options.version, track, crossedTrack, manifest: null };
  }
  let raw: unknown | null;
  try {
    raw = await (deps.fetchBetaManifest ?? (() => fetchReleaseManifestJson(BETA_FEED_MANIFEST_URL)))();
  } catch (error) {
    throw new Error(
      `Could not read the Beta feed (${error instanceof Error ? error.message : String(error)}). This machine follows Beta, so nothing was changed. Try again later.`,
    );
  }
  if (raw === null) {
    throw new Error("There is no Beta build right now. This machine follows Beta, so nothing was changed.");
  }
  const manifest = parseReleaseManifest(raw);
  if (!manifest || manifest.track !== "beta") {
    throw new Error("The Beta feed has no usable build right now. This machine follows Beta, so nothing was changed.");
  }
  return { version: manifest.tag, track, crossedTrack, manifest };
}

function nowIso(deps: BrainUpdateDeps): string {
  return (deps.now?.() ?? new Date()).toISOString();
}

/** The published target list and its normalization live in `lib/releaseAssets.ts`. */
export function detectRuntimeTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = os.arch(),
): string {
  const detected = detectRuntimeTargetResult(platform, arch);
  if (detected.ok) return detected.target;
  if (detected.reason === "unsupported-target") {
    throw new BrainUpdateUsageError(`Unsupported ${BRAND.NAME} runtime target: ${detected.target}.`);
  }
  throw new BrainUpdateUsageError(
    `${BRAND.NAME} brain update is supported on macOS/Linux arm64/x64 and Windows x64 runtimes; got ${platform}/${arch}.`,
  );
}

export function brainUpdateAssetUrl(repo: string, version: string, assetName: string): string {
  const trimmedRepo = repo.trim();
  const trimmedVersion = version.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(trimmedRepo)) {
    throw new BrainUpdateUsageError(`${BRAND.NAME} brain update --repo must be in owner/repo form.`);
  }
  if (trimmedVersion && trimmedVersion !== "latest" && !/^v?[A-Za-z0-9_.-]+$/.test(trimmedVersion)) {
    throw new BrainUpdateUsageError(`${BRAND.NAME} brain update --version must be a release tag such as v1.2.13.`);
  }
  return releaseAssetUrl(trimmedRepo, trimmedVersion, assetName);
}

function readValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (!value || value.startsWith("-")) {
    throw new BrainUpdateUsageError(`${BRAND.NAME} brain update ${flag} requires a value.`);
  }
  return value;
}

function parseBrainUpdateArgs(rest: string[], env: NodeJS.ProcessEnv): BrainUpdateOptions {
  const args = [...rest];
  if (args[0] === "update") args.shift();
  let action = "run" as BrainUpdateOptions["action"];
  let repo = env.ADE_RELEASE_REPO?.trim() || DEFAULT_RELEASE_REPO;
  let version = env.ADE_VERSION?.trim() || "latest";
  let installDir: string | null = null;
  let dryRun = false;
  let foreground = false;
  let restartService = true;
  let force = false;
  let manifestPath: string | null = null;
  let trackTarget: UpdateTrack | null = null;
  // One action per call. The last one once won: `check track beta` switched the
  // account's track, and `track --go-back` went back a version.
  const setAction = (next: BrainUpdateOptions["action"]): void => {
    if (action !== "run" && action !== next) {
      throw new BrainUpdateUsageError(`${BRAND.NAME} update takes one of ${action} and ${next}, not both.`);
    }
    action = next;
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg) continue;
    if (arg === "status") {
      setAction("status");
      continue;
    }
    if (arg === "check") {
      setAction("check");
      dryRun = true;
      continue;
    }
    if (arg === "track") {
      setAction("track");
      const next = args[i + 1];
      if (next && !next.startsWith("-")) {
        const normalized = normalizeUpdateTrack(next);
        if (!normalized) {
          throw new BrainUpdateUsageError(`${BRAND.NAME} update track expects 'stable' or 'beta'; got '${next}'.`);
        }
        trackTarget = normalized;
        i += 1;
      }
      continue;
    }
    if (arg === "--repo") {
      repo = readValue(args, i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--repo=")) {
      repo = arg.slice("--repo=".length);
      continue;
    }
    if (arg === "--version") {
      version = readValue(args, i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--version=")) {
      version = arg.slice("--version=".length);
      continue;
    }
    if (arg === "--install-dir") {
      installDir = readValue(args, i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--install-dir=")) {
      installDir = arg.slice("--install-dir=".length);
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--foreground") {
      foreground = true;
      continue;
    }
    if (arg === "--no-restart") {
      restartService = false;
      continue;
    }
    if (arg === "--force") {
      force = true;
      continue;
    }
    if (arg === "--go-back") {
      setAction("go-back");
      continue;
    }
    if (arg === "--apply-staged") {
      setAction("apply-staged");
      manifestPath = readValue(args, i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--apply-staged=")) {
      setAction("apply-staged");
      manifestPath = arg.slice("--apply-staged=".length);
      continue;
    }
    throw new BrainUpdateUsageError(`Unknown ${BRAND.NAME} brain update option: ${arg}`);
  }

  // Neither action reads these: `track beta --dry-run` switched the track for real.
  const trackFlag = action === "track" ? args.find((arg) => arg.startsWith("-")) : undefined;
  if (trackFlag) throw new BrainUpdateUsageError(`${BRAND.NAME} update track does not take ${trackFlag}.`);
  if (action === "apply-staged" && dryRun) throw new BrainUpdateUsageError("--apply-staged does not take --dry-run.");

  return {
    action,
    repo,
    version,
    installDir,
    dryRun,
    foreground,
    restartService,
    force,
    manifestPath,
    trackTarget,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function readManifest(manifestPath: string): BrainUpdateManifest {
  const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as unknown;
  if (!isRecord(parsed)) {
    throw new BrainUpdateUsageError(`Invalid ${BRAND.NAME} brain update manifest.`);
  }
  const manifest = parsed as Record<string, unknown>;
  const stringField = (key: keyof BrainUpdateManifest): string => {
    const value = manifest[key];
    if (typeof value !== "string" || !value) {
      throw new BrainUpdateUsageError(`Invalid ${BRAND.NAME} brain update manifest: missing ${key}.`);
    }
    return value;
  };
  return {
    // A manifest written from `--version` output may carry the command name
    // (`ade 1.2.3`, or `daex 1.2.3` from a build that printed it).
    version: stripCliNamePrefix(stringField("version")),
    previousVersion: typeof manifest.previousVersion === "string" && manifest.previousVersion.trim()
      ? stripCliNamePrefix(manifest.previousVersion.trim())
      : null,
    repo: stringField("repo"),
    target: stringField("target"),
    adeHome: stringField("adeHome"),
    binaryPath: stringField("binaryPath"),
    runtimeTargetDir: stringField("runtimeTargetDir"),
    stagedRuntimeRoot: stringField("stagedRuntimeRoot"),
    stagedBinaryPath: stringField("stagedBinaryPath"),
    nativeArchivePath: stringField("nativeArchivePath"),
    restartService: manifest.restartService !== false,
    force: manifest.force === true,
    createdAt: stringField("createdAt"),
  };
}

function rollbackDirPath(runtimeDir: string): string {
  return path.join(runtimeDir, ROLLBACK_DIR_NAME);
}

function rollbackManifestPath(runtimeDir: string): string {
  return path.join(rollbackDirPath(runtimeDir), ROLLBACK_MANIFEST_FILE);
}

async function retainPreviousGoodPayload(args: {
  runtimeDir: string;
  manifest: BrainUpdateManifest;
  binaryBackupPath: string;
  binaryBackedUp: boolean;
  nativeBackupPath: string | null;
  recordedAt: string;
}): Promise<BrainRollbackRecord | null> {
  if (!args.binaryBackedUp && !args.nativeBackupPath) return null;
  const finalDir = rollbackDirPath(args.runtimeDir);
  const stagingDir = path.join(args.runtimeDir, `.${ROLLBACK_DIR_NAME}.staging-${process.pid}`);
  const previousDir = path.join(args.runtimeDir, `.${ROLLBACK_DIR_NAME}.previous-${process.pid}`);
  await fsp.rm(stagingDir, { recursive: true, force: true });
  await fsp.rm(previousDir, { recursive: true, force: true });
  await fsp.mkdir(stagingDir, { recursive: true });
  try {
    let backupBinaryName: string | null = null;
    let backupRuntimeName: string | null = null;
    if (args.binaryBackedUp && await pathExists(args.binaryBackupPath)) {
      backupBinaryName = path.basename(args.manifest.binaryPath);
      await fsp.copyFile(args.binaryBackupPath, path.join(stagingDir, backupBinaryName));
    }
    if (args.nativeBackupPath && await pathExists(args.nativeBackupPath)) {
      backupRuntimeName = path.basename(args.manifest.runtimeTargetDir);
      await fsp.cp(args.nativeBackupPath, path.join(stagingDir, backupRuntimeName), { recursive: true });
    }
    if (!backupBinaryName && !backupRuntimeName) {
      await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      return null;
    }
    const record: BrainRollbackRecord = {
      previousVersion: args.manifest.previousVersion ?? null,
      replacedByVersion: args.manifest.version,
      target: args.manifest.target,
      adeHome: args.manifest.adeHome,
      binaryPath: args.manifest.binaryPath,
      runtimeTargetDir: args.manifest.runtimeTargetDir,
      backupBinaryPath: backupBinaryName ? path.join(finalDir, backupBinaryName) : null,
      backupRuntimeDir: backupRuntimeName ? path.join(finalDir, backupRuntimeName) : null,
      recordedAt: args.recordedAt,
    };
    await writeFileAtomicAsync(
      path.join(stagingDir, ROLLBACK_MANIFEST_FILE),
      `${JSON.stringify(record, null, 2)}\n`,
      { fsync: true },
    );

    // Swap staged directory into place only after every file + rollback.json is complete,
    // preserving the existing rollback folder if the swap fails.
    let displacedExisting = false;
    if (await pathExists(finalDir)) {
      await fsp.rename(finalDir, previousDir);
      displacedExisting = true;
    }
    try {
      await fsp.rename(stagingDir, finalDir);
    } catch (swapError) {
      if (displacedExisting) {
        await fsp.rename(previousDir, finalDir).catch(() => undefined);
      }
      throw swapError;
    }
    if (displacedExisting) {
      await fsp.rm(previousDir, { recursive: true, force: true }).catch(() => undefined);
    }
    return record;
  } catch (error) {
    await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

function readRetainedRollbackRecord(runtimeDir: string): BrainRollbackRecord | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(rollbackManifestPath(runtimeDir), "utf8")) as unknown;
    if (!isRecord(parsed)) return null;
    if (
      typeof parsed.replacedByVersion !== "string"
      || typeof parsed.target !== "string"
      || typeof parsed.adeHome !== "string"
      || typeof parsed.binaryPath !== "string"
      || typeof parsed.runtimeTargetDir !== "string"
    ) {
      return null;
    }
    return {
      previousVersion: typeof parsed.previousVersion === "string" && parsed.previousVersion.trim()
        ? parsed.previousVersion.trim()
        : null,
      replacedByVersion: parsed.replacedByVersion.trim(),
      target: parsed.target,
      adeHome: parsed.adeHome,
      binaryPath: parsed.binaryPath,
      runtimeTargetDir: parsed.runtimeTargetDir,
      backupBinaryPath: typeof parsed.backupBinaryPath === "string" ? parsed.backupBinaryPath : null,
      backupRuntimeDir: typeof parsed.backupRuntimeDir === "string" ? parsed.backupRuntimeDir : null,
      recordedAt: typeof parsed.recordedAt === "string" ? parsed.recordedAt : new Date(0).toISOString(),
    };
  } catch {
    return null;
  }
}

function updateStatusPath(runtimeDir: string): string {
  return path.join(runtimeDir, UPDATE_STATUS_FILE);
}

async function writeBrainUpdateStatus(
  runtimeDir: string,
  status: BrainUpdateStatus,
): Promise<void> {
  await fsp.mkdir(runtimeDir, { recursive: true });
  const target = updateStatusPath(runtimeDir);
  const tmp = `${target}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, `${JSON.stringify(status, null, 2)}\n`, "utf8");
  await fsp.rename(tmp, target);
}

export function readBrainUpdateStatus(env: NodeJS.ProcessEnv = process.env): BrainUpdateStatus {
  const layout = resolveMachineAdeLayout(env);
  const statusPath = updateStatusPath(layout.runtimeDir);
  try {
    const parsed = JSON.parse(fs.readFileSync(statusPath, "utf8")) as unknown;
    if (isRecord(parsed) && typeof parsed.state === "string") {
      return parsed as BrainUpdateStatus;
    }
  } catch {}
  return {
    state: "idle",
    updatedAt: new Date(0).toISOString(),
    message: `No ${BRAND.NAME} brain update has run on this machine.`,
    version: null,
    target: null,
    binaryPath: null,
    runtimePath: null,
  };
}

async function defaultUpdateStagingDir(runtimeDir: string): Promise<string> {
  const updatesDir = path.join(runtimeDir, "updates");
  await fsp.mkdir(updatesDir, { recursive: true });
  return await fsp.mkdtemp(path.join(updatesDir, "update-"));
}

async function defaultDownloadFile(url: string, outPath: string): Promise<void> {
  await downloadReleaseAsset(url, outPath, {
    userAgent: UPDATE_USER_AGENT,
    timeoutMs: RELEASE_DOWNLOAD_TIMEOUT_MS,
  });
}

const MAX_ASYNC_COMMAND_CAPTURE_BYTES = 256 * 1024;

async function runCommandAsync(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string; timeout?: number } = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return await new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;

    const finish = (status: number | null, fallbackError?: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderrText = Buffer.concat(stderrChunks).toString("utf8");
      const stderr = stderrText && fallbackError
        ? `${stderrText}\n${fallbackError}`
        : stderrText || fallbackError || "";
      resolve({ status, stdout, stderr });
    };

    const timer = options.timeout && options.timeout > 0
      ? setTimeout(() => {
          timedOut = true;
          try { child.kill(); } catch { /* ignore */ }
          finish(null, `Command timed out after ${options.timeout}ms.`);
        }, options.timeout)
      : null;
    timer?.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_ASYNC_COMMAND_CAPTURE_BYTES) return;
      const keep = chunk.subarray(0, MAX_ASYNC_COMMAND_CAPTURE_BYTES - stdoutBytes);
      stdoutChunks.push(keep);
      stdoutBytes += keep.length;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_ASYNC_COMMAND_CAPTURE_BYTES) return;
      const keep = chunk.subarray(0, MAX_ASYNC_COMMAND_CAPTURE_BYTES - stderrBytes);
      stderrChunks.push(keep);
      stderrBytes += keep.length;
    });
    child.once("error", (error) => {
      finish(null, error instanceof Error ? error.message : String(error));
    });
    child.once("close", (code, signal) => {
      if (timedOut) return;
      finish(code, code === null && signal ? `Command terminated by signal ${signal}.` : undefined);
    });
  });
}

function runCommand(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string; timeout?: number } = {},
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    windowsHide: true,
    ...(options.timeout ? { timeout: options.timeout } : {}),
  });
  return {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
  };
}

export type BrainServiceRestartResult = ReturnType<typeof runCommand>;

export function requestBrainServiceRestart(
  args: {
    command: string;
    commandArgs: string[];
    env?: NodeJS.ProcessEnv;
  },
  run: typeof runCommand = runCommand,
): BrainServiceRestartResult {
  return run(
    args.command,
    [...args.commandArgs, "--install-service"],
    {
      env: {
        ...(args.env ?? process.env),
        // This child replaces the service on purpose (an update or a requested
        // restart), so the "do not manage a login service" hint that a
        // supervisor or channel passes down does not apply to it.
        ADE_DISABLE_RUNTIME_SERVICE_INSTALL: "0",
        ADE_ALLOW_RUNTIME_SERVICE_SELF_MUTATION: "1",
        ADE_FORCE_RUNTIME_SERVICE_RESTART: "1",
      },
    },
  );
}

/**
 * What a `serve --install-service` that failed says. It prints its result as
 * JSON, so the status shows the message, not the raw object.
 */
function serviceCommandFailure(result: BrainServiceRestartResult, fallback: string): string {
  // The JSON result names the failure; stderr can hold only a notice (the proxy line).
  try {
    const parsed: unknown = JSON.parse(result.stdout);
    const message = parsed && typeof parsed === "object" ? (parsed as { message?: unknown }).message : null;
    if (typeof message === "string" && message.trim()) return message.trim();
  } catch {
    // Not JSON: stderr or the output is the message.
  }
  return result.stderr || result.stdout || fallback;
}

export function requestBrainServiceStop(
  args: {
    command: string;
    commandArgs: string[];
    env?: NodeJS.ProcessEnv;
  },
  run: typeof runCommand = runCommand,
): BrainServiceRestartResult {
  return run(
    args.command,
    [...args.commandArgs, "--uninstall-service"],
    {
      env: {
        ...(args.env ?? process.env),
        // An explicit stop for an update: see `requestBrainServiceRestart`.
        ADE_DISABLE_RUNTIME_SERVICE_INSTALL: "0",
        ADE_ALLOW_RUNTIME_SERVICE_SELF_MUTATION: "1",
      },
    },
  );
}

export function requestBrainServiceStatus(
  args: {
    command: string;
    commandArgs: string[];
    env?: NodeJS.ProcessEnv;
  },
  run: typeof runCommand = runCommand,
): BrainServiceRestartResult & { installed: boolean | null } {
  const result = run(
    args.command,
    [...args.commandArgs, "--service-status", "--json"],
    { env: args.env ?? process.env },
  );
  let installed: boolean | null = null;
  if (result.status === 0) {
    try {
      const parsed = JSON.parse(result.stdout) as { installed?: unknown };
      installed = typeof parsed.installed === "boolean" ? parsed.installed : null;
    } catch {
      installed = null;
    }
  }
  return { ...result, installed };
}

function installedRuntimeBinaryName(target: string): string {
  return target.startsWith("win32-") ? "ade.exe" : "ade";
}

function runtimeNodeModulesPath(runtimeRoot: string): string {
  return path.join(runtimeRoot, "node_modules");
}

function runtimeSidecarEnv(
  baseEnv: NodeJS.ProcessEnv,
  runtimeRoot: string,
): NodeJS.ProcessEnv {
  const nodePath = runtimeNodeModulesPath(runtimeRoot);
  return {
    ...baseEnv,
    ADE_RUNTIME_ROOT: runtimeRoot,
    ADE_RUNTIME_NODE_MODULES: nodePath,
    NODE_PATH: baseEnv.NODE_PATH ? `${nodePath}${path.delimiter}${baseEnv.NODE_PATH}` : nodePath,
  };
}

async function verifySha256(filePath: string, expectedHex: string, label: string): Promise<void> {
  const actual = await sha256File(filePath);
  if (actual !== expectedHex.toLowerCase()) {
    throw new Error(`${BRAND.NAME} brain update checksum mismatch for ${label}: expected ${expectedHex}, got ${actual}.`);
  }
}

async function verifyDownloadedAssetChecksums(args: {
  checksumPath: string;
  binaryName: string;
  binaryPath: string;
  nativeArchiveName: string;
  nativeArchivePath: string;
}): Promise<void> {
  const sums = readSha256SumsFile(args.checksumPath);
  const binarySum = sums.get(args.binaryName);
  const nativeArchiveSum = sums.get(args.nativeArchiveName);
  if (!binarySum) {
    throw new Error(`${BRAND.NAME} brain update checksum file is missing ${args.binaryName}.`);
  }
  if (!nativeArchiveSum) {
    throw new Error(`${BRAND.NAME} brain update checksum file is missing ${args.nativeArchiveName}.`);
  }
  await verifySha256(args.binaryPath, binarySum, args.binaryName);
  await verifySha256(args.nativeArchivePath, nativeArchiveSum, args.nativeArchiveName);
}

async function extractArchiveToDirectory(
  archivePath: string,
  targetDir: string,
  deps: BrainUpdateDeps,
): Promise<void> {
  await fsp.mkdir(targetDir, { recursive: true });
  // A bare "tar" on Windows resolves through PATH, which a caller controls; pin
  // it to System32's bsdtar so the extraction path cannot be shimmed.
  const platform = deps.platform ?? process.platform;
  const tarCommand = platform === "win32" ? resolveTrustedWindowsTool("tar") : "tar";
  // On Linux, -o keeps the installer's ownership. Restoring the build machine's
  // UID/GID fails when tar runs as root without permission to chown.
  const flags = platform === "linux" ? "-xozf" : "-xzf";
  const result = deps.runCommand
    ? deps.runCommand(tarCommand, [flags, archivePath, "-C", targetDir])
    : await runCommandAsync(tarCommand, [flags, archivePath, "-C", targetDir]);
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout || `Failed to extract ${BRAND.NAME} native runtime dependencies.`);
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fsp.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function isNodeErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

async function promoteStagedNativeRuntime(manifest: BrainUpdateManifest): Promise<string | null> {
  if (!(await pathExists(path.join(manifest.stagedRuntimeRoot, "node_modules")))) {
    throw new Error(`Staged ${BRAND.NAME} native runtime dependencies are missing node_modules.`);
  }

  const parent = path.dirname(manifest.runtimeTargetDir);
  const backupPath = path.join(parent, `.${path.basename(manifest.runtimeTargetDir)}.previous-${process.pid}`);
  await fsp.mkdir(parent, { recursive: true });
  await fsp.rm(backupPath, { recursive: true, force: true });

  let hasBackup = false;
  try {
    await fsp.rename(manifest.runtimeTargetDir, backupPath);
    hasBackup = true;
  } catch (error) {
    if (!isNodeErrnoException(error) || error.code !== "ENOENT") {
      throw error;
    }
  }

  try {
    await fsp.rename(manifest.stagedRuntimeRoot, manifest.runtimeTargetDir);
    return hasBackup ? backupPath : null;
  } catch (error) {
    if (hasBackup) {
      try {
        await fsp.rename(backupPath, manifest.runtimeTargetDir);
      } catch (restoreError) {
        throw new Error(
          `${BRAND.NAME} native runtime promotion failed (${error instanceof Error ? error.message : String(error)}); `
          + `restoring the previous runtime also failed: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}. `
          + `Recovery files remain at ${backupPath}.`,
          { cause: error },
        );
      }
    }
    throw error;
  }
}

async function rollbackPromotedNativeRuntime(
  manifest: BrainUpdateManifest,
  backupPath: string | null,
): Promise<void> {
  await fsp.rm(manifest.runtimeTargetDir, { recursive: true, force: true });
  if (backupPath) {
    await fsp.rename(backupPath, manifest.runtimeTargetDir);
  }
}

const WINDOWS_DEFERRED_STAGING_CLEANUP = [
  "$ErrorActionPreference='SilentlyContinue';",
  "$target=$env:ADE_BRAIN_UPDATE_CLEANUP_DIR;",
  "$parentPid=[int]$env:ADE_BRAIN_UPDATE_CLEANUP_PARENT_PID;",
  "Wait-Process -Id $parentPid -ErrorAction SilentlyContinue;",
  "for ($attempt=0; $attempt -lt 20; $attempt++) {",
  "  Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction SilentlyContinue;",
  "  if (-not (Test-Path -LiteralPath $target)) { exit 0 }",
  "  Start-Sleep -Milliseconds 500;",
  "}",
  "exit 1;",
].join(" ");

function isPathInside(parentPath: string, candidatePath: string): boolean {
  const relative = path.relative(path.resolve(parentPath), path.resolve(candidatePath));
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

async function cleanupAppliedUpdateStaging(
  stagingDir: string,
  deps: BrainUpdateDeps,
): Promise<void> {
  const platform = deps.platform ?? process.platform;
  const execPath = deps.execPath ?? process.execPath;
  if (platform === "win32" && isPathInside(stagingDir, execPath)) {
    (deps.spawnDetached ?? spawnDetached)(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WINDOWS_DEFERRED_STAGING_CLEANUP],
      {
        env: {
          ...(deps.env ?? process.env),
          ADE_BRAIN_UPDATE_CLEANUP_DIR: stagingDir,
          ADE_BRAIN_UPDATE_CLEANUP_PARENT_PID: String(process.pid),
        },
      },
    );
    return;
  }
  await fsp.rm(stagingDir, { recursive: true, force: true });
}

async function applyStagedBrainUpdate(
  manifestPath: string,
  deps: BrainUpdateDeps,
): Promise<Record<string, unknown>> {
  const manifest = readManifest(manifestPath);
  if (manifest.target === "win32-x64" && !manifest.restartService) {
    throw new BrainUpdateUsageError(
      `${BRAND.NAME} brain update --no-restart is not supported on Windows because replacing the running executable requires re-registering its per-user startup service.`,
    );
  }
  const stagingDir = path.dirname(manifestPath);
  const runtimeDir = path.dirname(manifest.runtimeTargetDir);
  const statusBase = {
    version: manifest.version,
    target: manifest.target,
    binaryPath: manifest.binaryPath,
    runtimePath: manifest.runtimeTargetDir,
    pid: process.pid,
  };
  const result = (
    ok: boolean,
    applied: boolean,
    restarted: boolean,
    message: string,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    ok,
    action: "update",
    applied,
    restarted,
    ...extra,
    version: manifest.version,
    target: manifest.target,
    binaryPath: manifest.binaryPath,
    runtimePath: manifest.runtimeTargetDir,
    message,
  });
  const writeStatus = (state: BrainUpdateState, message: string, error?: string) =>
    writeBrainUpdateStatus(runtimeDir, {
      ...statusBase,
      state,
      updatedAt: nowIso(deps),
      message,
      error,
    });
  const cleanupStagingDir = () => cleanupAppliedUpdateStaging(stagingDir, deps);
  const cleanupStagingAfterSuccess = async (successMessage: string): Promise<string> => {
    try {
      await cleanupStagingDir();
      return successMessage;
    } catch (error) {
      const cleanupError = error instanceof Error ? error.message : String(error);
      const warningMessage = `${successMessage} Staging cleanup could not complete: ${cleanupError}. Remove ${stagingDir} manually.`;
      await writeStatus("succeeded", warningMessage).catch(() => undefined);
      return warningMessage;
    }
  };
  const platform = deps.platform ?? process.platform;
  const baseEnv = deps.env ?? process.env;
  const policyEnv: NodeJS.ProcessEnv = { ...baseEnv, ADE_HOME: manifest.adeHome };
  if (!manifest.force) {
    const denied = findDeniedUpdateVersion(manifest.version, policyEnv, platform);
    if (denied) {
      const refusal = formatSkippedVersionRefusal(manifest.version, denied);
      await writeStatus("failed", refusal, refusal);
      return result(false, false, false, refusal, { skipped: true });
    }
  }
  let windowsServiceStopped = false;
  let windowsServiceWasInstalled = false;
  const serviceEnv = () => ({
    ...runtimeSidecarEnv(baseEnv, manifest.runtimeTargetDir),
    ADE_HOME: manifest.adeHome,
  });
  /**
   * Each stop of the brain below is this update, which the person (or their
   * remote request) accepted: the brain keeps its work for the next start,
   * and the continue cap starts again (`recordPlannedBrainStop`).
   */
  const updatedBrainIntentTarget = {
    runtimeDir: path.dirname(lastFailurePathForMachine({ ADE_HOME: manifest.adeHome })),
    socketPath: resolveMachineAdeLayout({ ...baseEnv, ADE_HOME: manifest.adeHome }, platform).socketPath,
  };
  const noteAcceptedUpdateStop = () => noteBrainStopIntent("accepted_update", updatedBrainIntentTarget);
  /** The stop did not happen: a later plain restart must not start the cap again. */
  const clearAcceptedUpdateStop = () => clearBrainStopIntent(updatedBrainIntentTarget);
  /**
   * Every device and the account directory hear "updating" from the brain
   * before it stops, instead of a plain disconnect. Bounded and best effort:
   * with no brain listening (a standalone or offline update) it just returns.
   */
  const announceUpdateTransition = deps.announceUpdateTransition ?? announceUpdateTransitionToLocalBrain;
  const announceInstall = async (): Promise<void> => {
    await announceUpdateTransition(updatedBrainIntentTarget.socketPath, {
      kind: "installing",
      targetVersion: manifest.version,
      budgetMs: UPDATE_ANNOUNCE_BUDGET_MS,
    }).catch(() => undefined);
  };
  /** The stop did not happen: the brain is still here, so it is not updating. */
  const announceInstallCalledOff = async (): Promise<void> => {
    await announceUpdateTransition(updatedBrainIntentTarget.socketPath, {
      kind: "cleared",
      budgetMs: UPDATE_ANNOUNCE_BUDGET_MS,
    }).catch(() => undefined);
  };
  const restartRolledBackWindowsService = (): string | null => {
    if (!windowsServiceStopped || !windowsServiceWasInstalled || platform !== "win32") return null;
    const rollbackRestart = requestBrainServiceRestart(
      {
        command: manifest.binaryPath,
        commandArgs: ["serve"],
        env: serviceEnv(),
      },
      deps.runCommand ?? runCommand,
    );
    if (rollbackRestart.status === 0) return null;
    return serviceCommandFailure(rollbackRestart, `${BRAND.NAME} brain service rollback restart failed.`);
  };

  // The staged binary is this release's code, already checked against the
  // release checksums and run once for `--version`. Service changes made before
  // the swap go through it rather than the runtime on disk, which may be a
  // build whose service checks are broken.
  const stagedServiceCommand = {
    command: manifest.stagedBinaryPath,
    commandArgs: ["serve"],
    env: { ...runtimeSidecarEnv(baseEnv, manifest.stagedRuntimeRoot), ADE_HOME: manifest.adeHome },
  };

  // Why the desktop app was left alone, carried into every status this update
  // writes so a runtime-only update says so.
  let desktopAppSkipped: string | null = null;
  const withAppNote = (message: string) =>
    desktopAppSkipped ? `${message} The ${BRAND.NAME} app was left alone because ${desktopAppSkipped}.` : message;
  // macOS: the app updated (or already matched) and its runtime now runs the
  // service. The standalone `ade` is still brought to the same version, as a
  // command only: the service stays on the app.
  let macAppOutcome: string | null = null;
  try {
    if (platform === "darwin") {
      // Loaded here: the brain imports this module at startup for its restart
      // helper, and the app half is only needed by an update.
      const { applyMacDesktopUpdate, defaultApplicationsDirs } = await import("./macDesktopUpdate");
      const mac = await applyMacDesktopUpdate({
        targetVersion: manifest.version,
        repo: manifest.repo,
        arch: manifest.target.split("-")[1] ?? os.arch(),
        stagingDir,
        env: baseEnv,
        restartService: manifest.restartService,
        applicationsDirs: deps.applicationsDirs ?? defaultApplicationsDirs(),
        run: deps.runCommand ?? runCommand,
        downloadFile: deps.downloadFile ?? defaultDownloadFile,
        requestAppUpdate: async (targetVersion) => {
          const { requestDesktopAppUpdate } = await import("../services/runtime/desktopAppUpdateBridge");
          return await requestDesktopAppUpdate({
            socketPath: baseEnv.ADE_DESKTOP_BRIDGE_SOCKET_PATH?.trim()
              || resolveReachableMachineDesktopBridgeSocketPath({ ...baseEnv, ADE_HOME: manifest.adeHome }, platform),
            targetVersion,
          });
        },
        stopService: async () => {
          await announceInstall();
          noteAcceptedUpdateStop();
          const stop = requestBrainServiceStop(stagedServiceCommand, deps.runCommand ?? runCommand);
          if (stop.status !== 0) {
            clearAcceptedUpdateStop();
            await announceInstallCalledOff();
          }
          return { ok: stop.status === 0, message: stop.stderr || stop.stdout || `exit ${stop.status}` };
        },
        writeStatus,
        force: manifest.force,
        automatic: manifest.automatic === true,
        verifyHealth: deps.verifyHealth,
      });
      if ("runtimeOnly" in mac) {
        desktopAppSkipped = mac.runtimeOnly;
      } else {
        const { ok, applied, message } = mac.finished;
        // Nothing to bring along: a failed app update changed nothing, and
        // without a standalone `ade` there is no command to update.
        if (!ok || !(await pathExists(manifest.binaryPath))) {
          return result(ok, applied, applied, ok ? await cleanupStagingAfterSuccess(message) : message, applied ? { desktopAppUpdated: true } : {});
        }
        macAppOutcome = message;
      }
    }
    if (platform === "win32") {
      const windows = await applyWindowsDesktopUpdate({
        targetVersion: manifest.version,
        repo: manifest.repo,
        stagingDir,
        env: baseEnv,
        downloadFile: deps.downloadFile ?? defaultDownloadFile,
        stopService: async () => {
          await announceInstall();
          noteAcceptedUpdateStop();
          const stop = requestBrainServiceStop(stagedServiceCommand, deps.runCommand ?? runCommand);
          if (stop.status !== 0) {
            clearAcceptedUpdateStop();
            await announceInstallCalledOff();
          }
          return { ok: stop.status === 0, message: stop.stderr || stop.stdout || `exit ${stop.status}` };
        },
        writeStatus,
        force: manifest.force,
        automatic: manifest.automatic === true,
        verifyHealth: deps.verifyHealth,
      });
      if ("runtimeOnly" in windows) {
        desktopAppSkipped = windows.runtimeOnly;
      } else {
        const { ok, applied, message } = windows.finished;
        return result(ok, applied, applied, ok ? await cleanupStagingAfterSuccess(message) : message, applied ? { desktopAppUpdated: true } : {});
      }
    }
    await writeStatus("applying", withAppNote(`Applying staged ${BRAND.NAME} brain runtime update.`));
    if (platform === "win32" && await pathExists(manifest.binaryPath)) {
      const statusResult = requestBrainServiceStatus(stagedServiceCommand, deps.runCommand ?? runCommand);
      if (statusResult.status !== 0 || statusResult.installed === null) {
        throw new Error(
          statusResult.stderr || statusResult.stdout || `${BRAND.NAME} brain service state could not be read before replacing the Windows runtime.`,
        );
      }
      windowsServiceWasInstalled = statusResult.installed;
      await announceInstall();
      noteAcceptedUpdateStop();
      const stopResult = requestBrainServiceStop(stagedServiceCommand, deps.runCommand ?? runCommand);
      if (stopResult.status !== 0) {
        clearAcceptedUpdateStop();
        await announceInstallCalledOff();
        throw new Error(
          stopResult.stderr || stopResult.stdout || `${BRAND.NAME} brain service could not be stopped before replacing the Windows runtime.`,
        );
      }
      windowsServiceStopped = true;
    }
    await fsp.mkdir(path.dirname(manifest.binaryPath), { recursive: true });
    await fsp.mkdir(path.dirname(manifest.runtimeTargetDir), { recursive: true });
    const replacementPath = path.join(
      path.dirname(manifest.binaryPath),
      `.${path.basename(manifest.binaryPath)}.updating-${process.pid}`,
    );
    const binaryBackupPath = path.join(
      path.dirname(manifest.binaryPath),
      `.${path.basename(manifest.binaryPath)}.previous-${process.pid}`,
    );
    let nativeBackupPath: string | null = null;
    let nativePromoted = false;
    let binaryBackedUp = false;
    let binaryPromoted = false;
    const rollbackPromotedAssets = async () => {
      const rollbackErrors: string[] = [];
      const attempt = async (label: string, action: () => Promise<void>) => {
        try {
          await action();
        } catch (error) {
          rollbackErrors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
        }
      };
      await attempt("staged binary cleanup", () => fsp.rm(replacementPath, { force: true }));
      if (binaryPromoted) {
        await attempt("new binary removal", () => fsp.rm(manifest.binaryPath, { force: true }));
      }
      if (binaryBackedUp) {
        await attempt("previous binary restoration", () => fsp.rename(binaryBackupPath, manifest.binaryPath));
      }
      if (nativePromoted) {
        await attempt(
          "previous native runtime restoration",
          () => rollbackPromotedNativeRuntime(manifest, nativeBackupPath),
        );
      }
      if (rollbackErrors.length > 0) {
        throw new Error(rollbackErrors.join("; "));
      }
    };
    const discardPromotedBackups = async () => {
      await fsp.rm(binaryBackupPath, { force: true }).catch(() => undefined);
      if (nativeBackupPath) {
        await fsp.rm(nativeBackupPath, { recursive: true, force: true }).catch(() => undefined);
      }
    };
    await fsp.copyFile(manifest.stagedBinaryPath, replacementPath);
    await fsp.chmod(replacementPath, 0o755);
    try {
      nativeBackupPath = await promoteStagedNativeRuntime(manifest);
      nativePromoted = true;
      await fsp.rm(binaryBackupPath, { force: true });
      try {
        await fsp.rename(manifest.binaryPath, binaryBackupPath);
        binaryBackedUp = true;
      } catch (error) {
        if (!isNodeErrnoException(error) || error.code !== "ENOENT") {
          throw error;
        }
      }
      await fsp.rename(replacementPath, manifest.binaryPath);
      binaryPromoted = true;
    } catch (error) {
      try {
        await rollbackPromotedAssets();
      } catch (rollbackError) {
        throw new Error(
          `${BRAND.NAME} runtime asset promotion failed (${error instanceof Error ? error.message : String(error)}); `
          + `rollback also failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}. `
          + `Recovery files were retained beside ${manifest.binaryPath} and ${manifest.runtimeTargetDir}.`,
          { cause: error },
        );
      }
      throw error;
    }
    // `daex` beside the standalone `ade`, for installs made before the
    // rename (install.sh and install.ps1 write it now). Best effort, never throws.
    const daexAlias = ensureDaexCommandBesideBinary(manifest.binaryPath);
    if (daexAlias.error) {
      process.stderr.write(`DAEX: cli.daex_alias_failed ${JSON.stringify({ binaryPath: manifest.binaryPath, error: daexAlias.error })}\n`);
    }
    // An update to a release from before the DAEX names (`--version 1.2.137`)
    // would leave a `daex` link that answers "Unknown command": remove it.
    try {
      if (!keepDaexLinkOnlyIfItAnswers(manifest.binaryPath, runtimeSidecarEnv(process.env, manifest.runtimeTargetDir))) {
        process.stderr.write(`DAEX: cli.daex_alias_unsupported ${JSON.stringify({ binaryPath: manifest.binaryPath, version: manifest.version })}\n`);
      }
    } catch (error) {
      process.stderr.write(`DAEX: cli.daex_alias_check_failed ${JSON.stringify({ binaryPath: manifest.binaryPath, error: error instanceof Error ? error.message : String(error) })}\n`);
    }

    if (macAppOutcome != null) {
      const successMessage = `${macAppOutcome} The standalone runtime at ${manifest.binaryPath} is on ${manifest.version} too.`;
      await writeStatus("succeeded", successMessage);
      await discardPromotedBackups();
      const message = await cleanupStagingAfterSuccess(successMessage);
      return result(true, true, manifest.restartService, message, { desktopAppUpdated: true });
    }

    if (!manifest.restartService) {
      const successMessage = withAppNote(`${BRAND.NAME} brain runtime updated. Service restart was skipped.`);
      await writeStatus("succeeded", successMessage);
      await discardPromotedBackups();
      const message = await cleanupStagingAfterSuccess(successMessage);
      return result(true, true, false, message);
    }

    await writeStatus("restarting", `Restarting ${BRAND.NAME} brain service with the updated runtime.`);
    const env = serviceEnv();
    await announceInstall();
    noteAcceptedUpdateStop();
    const restartStartedAt = (deps.now?.() ?? new Date()).getTime();
    const restart = requestBrainServiceRestart(
      {
        command: manifest.binaryPath,
        commandArgs: ["serve"],
        env,
      },
      deps.runCommand ?? runCommand,
    );
    if (restart.status !== 0) {
      clearAcceptedUpdateStop();
      // Whichever brain answers now (the old one, or the rolled-back service
      // below) is not updating.
      await announceInstallCalledOff();
      const message = serviceCommandFailure(restart, `${BRAND.NAME} brain service restart failed.`);
      let rollbackMessage = "Update was rolled back.";
      try {
        await rollbackPromotedAssets();
      } catch (error) {
        rollbackMessage = `Rollback failed: ${error instanceof Error ? error.message : String(error)}`;
      }
      const rollbackRestartError = restartRolledBackWindowsService();
      const failureMessage = withAppNote(`${message} ${rollbackMessage}${
        rollbackRestartError ? ` Previous Windows service restart also failed: ${rollbackRestartError}` : ""
      }`);
      await writeStatus("failed", failureMessage, failureMessage);
      return result(false, false, false, failureMessage);
    }

    // Keep previous binary + native runtime backups intact until the restarted
    // brain proves it answers on `manifest.version` cleanly.
    // Intermediate progress writes are best-effort so a disk hiccup never skips
    // verification or rollback; verifier rejections route through the same rollback path.
    await writeStatus("restarting", `Verifying ${BRAND.NAME} ${manifest.version} brain service health.`).catch(() => undefined);
    const verifyHealth = deps.verifyHealth ?? verifyPostRestartBrainHealth;
    let health: BrainHealthCheckResult;
    try {
      health = await verifyHealth({
        expectedVersion: manifest.version,
        adeHome: manifest.adeHome,
        env: baseEnv,
        platform,
        restartStartedAt,
      });
    } catch (error) {
      health = {
        ok: false,
        reason: "timeout",
        detail: `health verification threw (${error instanceof Error ? error.message : String(error)})`,
      };
    }
    if (!health.ok) {
      clearAcceptedUpdateStop();
      await announceInstallCalledOff();
      // Stop the newly started unhealthy service BEFORE restoring files so
      // Windows releases its lock on `ade.exe` and POSIX does not leave the
      // broken brain holding the socket.
      const stopBroken = requestBrainServiceStop(
        {
          command: manifest.binaryPath,
          commandArgs: ["serve"],
          env: serviceEnv(),
        },
        deps.runCommand ?? runCommand,
      );
      if (stopBroken.status !== 0) {
        requestBrainServiceStop(stagedServiceCommand, deps.runCommand ?? runCommand);
      }
      let rollbackMessage = "Update was rolled back.";
      let assetsRestored = false;
      try {
        await rollbackPromotedAssets();
        assetsRestored = true;
      } catch (error) {
        rollbackMessage = `Rollback failed: ${error instanceof Error ? error.message : String(error)}`;
      }
      let rollbackRestartError: string | null = null;
      if (assetsRestored) {
        if (platform === "win32") {
          rollbackRestartError = restartRolledBackWindowsService();
        } else if (binaryBackedUp || nativeBackupPath) {
          const rollbackRestart = requestBrainServiceRestart(
            {
              command: manifest.binaryPath,
              commandArgs: ["serve"],
              env: serviceEnv(),
            },
            deps.runCommand ?? runCommand,
          );
          if (rollbackRestart.status !== 0) {
            rollbackRestartError = serviceCommandFailure(
              rollbackRestart,
              `${BRAND.NAME} brain service rollback restart failed.`,
            );
          }
        }
        // If this was a cross-track attempt whose new brain settled
        // `update-track.json` while `restarting` before failing health,
        // revert the saved track back to the restored build's track without
        // clobbering any newer deliberate user choice.
        if (manifest.previousVersion) {
          const previousTrack = updateTrackOfVersion(manifest.previousVersion);
          const failedTrack = updateTrackOfVersion(manifest.version);
          if (previousTrack !== failedTrack) {
            const savedTrack = readSavedUpdateTrack(policyEnv);
            const failedAtMs = (deps.now?.() ?? new Date()).getTime();
            const savedAtMs = savedTrack?.updatedAt ? Date.parse(savedTrack.updatedAt) : Number.NaN;
            if (
              savedTrack
              && savedTrack.track === failedTrack
              && (!Number.isFinite(savedAtMs) || savedAtMs <= failedAtMs)
            ) {
              try {
                writeSavedUpdateTrack(previousTrack, policyEnv, deps.now);
              } catch {
                // Best effort; the skip record also reconciles cross-track on next check.
              }
            }
          }
        }
      }
      try {
        recordSkippedUpdateVersion({
          version: manifest.version,
          reason: "health_check_failed",
          toVersion: manifest.previousVersion ?? null,
          env: policyEnv,
          now: deps.now,
        });
      } catch (error) {
        captureError(error, {
          handled: true,
          level: "warning",
          fingerprint: ["updater", "brain_update", "record_skipped_failed"],
          tags: { surface: "updater", platform },
        });
      }
      const failureMessage = withAppNote(
        `${BRAND.NAME} ${manifest.version} failed post-restart health verification (${health.detail}). ${rollbackMessage}${
          rollbackRestartError ? ` Previous service restart also failed: ${rollbackRestartError}` : ""
        }`,
      );
      await writeStatus("failed", failureMessage, failureMessage);
      return result(false, false, false, failureMessage, {
        rolledBack: assetsRestored,
        healthCheckFailed: true,
      });
    }

    const verifiedAt = nowIso(deps);
    // Retain the previous known-good payload in `<runtimeDir>/rollback/` for
    // `daex brain update --go-back`. Only discard transient `.previous-<pid>`
    // backups once retention succeeds; on failure keep them and report paths.
    let retentionWarning: string | null = null;
    try {
      const retained = await retainPreviousGoodPayload({
        runtimeDir,
        manifest,
        binaryBackupPath,
        binaryBackedUp,
        nativeBackupPath,
        recordedAt: verifiedAt,
      });
      if (!retained) {
        await fsp.rm(rollbackDirPath(runtimeDir), { recursive: true, force: true }).catch(() => undefined);
      }
      await discardPromotedBackups();
    } catch (error) {
      // Invalidate any older rollback snapshot so `--go-back` cannot later
      // restore an unrelated build after this update already succeeded.
      await fsp.rm(rollbackDirPath(runtimeDir), { recursive: true, force: true }).catch(() => undefined);
      captureError(error, {
        handled: true,
        level: "warning",
        fingerprint: ["updater", "brain_update", "retain_rollback_failed"],
        tags: { surface: "updater", platform },
      });
      const retainedPaths = [
        ...(binaryBackedUp ? [binaryBackupPath] : []),
        ...(nativeBackupPath ? [nativeBackupPath] : []),
      ];
      retentionWarning = `Could not save the rollback snapshot (${error instanceof Error ? error.message : String(error)}); previous files were kept at ${retainedPaths.join(", ")}.`;
    }

    try {
      recordRecentlyInstalledUpdate({
        update: {
          version: manifest.version,
          fromVersion: manifest.previousVersion ?? null,
          installedAt: verifiedAt,
          source: "brain_update",
          verified: true,
          verifiedAt,
          ...(manifest.automatic ? { automatic: true } : {}),
        },
        minCompatLevel: DB_COMPAT_LEVEL,
        env: policyEnv,
        platform,
        now: deps.now,
        syncDesktopState: false,
        repo: manifest.repo,
      });
    } catch (error) {
      captureError(error, {
        handled: true,
        level: "warning",
        fingerprint: ["updater", "brain_update", "record_installed_failed"],
        tags: { surface: "updater", platform },
      });
    }

    const successMessage = withAppNote(
      `${BRAND.NAME} brain updated and verified healthy on ${manifest.version}.${retentionWarning ? ` ${retentionWarning}` : ""}`,
    );
    await writeStatus("succeeded", successMessage);
    const message = await cleanupStagingAfterSuccess(successMessage);
    return result(true, true, true, message);
  } catch (error) {
    const failure = error instanceof Error ? error.message : String(error);
    // The app half already landed: say so, so the failed command is not read
    // as an app and brain left apart.
    const baseMessage = macAppOutcome
      ? `${macAppOutcome} Bringing the standalone daex at ${manifest.binaryPath} along failed: ${failure}`
      : failure;
    const rollbackRestartError = restartRolledBackWindowsService();
    const message = withAppNote(rollbackRestartError
      ? `${baseMessage} Previous Windows service restart also failed: ${rollbackRestartError}`
      : baseMessage);
    await writeStatus("failed", message, message).catch(() => undefined);
    return result(false, false, false, message);
  }
}

async function describeMacDesktopAppForPlan(
  env: NodeJS.ProcessEnv,
  deps: BrainUpdateDeps,
): Promise<{ state: "none" | "channel" | "unreadable" | "found"; path: string | null; version: string | null; note: string }> {
  const { defaultApplicationsDirs, findMacDesktopApp } = await import("./macDesktopUpdate");
  const lookup = findMacDesktopApp({
    env,
    applicationsDirs: deps.applicationsDirs ?? defaultApplicationsDirs(),
  });
  switch (lookup.state) {
    case "found":
      return {
        state: "found",
        path: lookup.app.appPath,
        version: lookup.app.version,
        note: `The ${BRAND.NAME} app at ${lookup.app.appPath} (${lookup.app.version}) is updated to the same version, and the background service runs its runtime.`,
      };
    case "channel":
      return { state: "channel", path: null, version: null, note: `${lookup.appName} has no update feed and is left alone.` };
    case "unreadable":
      return { state: "unreadable", path: lookup.appPath, version: null, note: `The version of ${lookup.appPath} can't be read, so the update would change nothing.` };
    default:
      return { state: "none", path: null, version: null, note: `No ${BRAND.NAME} app is installed; only the brain is updated.` };
  }
}

function spawnDetached(command: string, args: string[], options: SpawnOptions): void {
  const child = spawn(command, args, {
    ...options,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
}

async function runBrainUpdateGoBack(
  options: BrainUpdateOptions,
  deps: BrainUpdateDeps,
  env: NodeJS.ProcessEnv,
): Promise<Record<string, unknown>> {
  const platform = deps.platform ?? process.platform;
  const layout = resolveMachineAdeLayout(env, platform);
  const target = detectRuntimeTarget(platform, deps.arch ?? os.arch());
  if (target === "win32-x64" && !options.restartService) {
    throw new BrainUpdateUsageError(
      `${BRAND.NAME} brain update --no-restart is not supported on Windows because replacing the running executable requires re-registering its per-user startup service.`,
    );
  }
  const rollback = readRetainedRollbackRecord(layout.runtimeDir);
  if (!rollback) {
    throw new Error(
      `No previous known-good ${BRAND.NAME} runtime backup is available on this machine. Pass --version <tag> to install a specific release.`,
    );
  }
  const hasBinaryBackup = Boolean(rollback.backupBinaryPath && await pathExists(rollback.backupBinaryPath));
  const hasRuntimeBackup = Boolean(rollback.backupRuntimeDir && await pathExists(rollback.backupRuntimeDir));
  if (!hasBinaryBackup && !hasRuntimeBackup) {
    throw new Error(
      `The retained ${BRAND.NAME} rollback backup is missing its files. Pass --version <tag> to install a specific release.`,
    );
  }
  if (deps.currentVersion) {
    const versionCmp = compareUpdateVersions(deps.currentVersion, rollback.replacedByVersion);
    const matchesRunningBuild = versionCmp !== null
      ? versionCmp === 0
      : normalizePolicyVersion(deps.currentVersion) === normalizePolicyVersion(rollback.replacedByVersion);
    if (!matchesRunningBuild) {
      throw new Error(
        `The retained ${BRAND.NAME} rollback backup is for ${rollback.replacedByVersion}, not the currently running ${deps.currentVersion}. Pass --version <tag> to install a specific release.`,
      );
    }
  }
  const policyEnv: NodeJS.ProcessEnv = { ...env, ADE_HOME: rollback.adeHome };
  const targetVersion = rollback.previousVersion;
  if (targetVersion) {
    const runningVersion = deps.currentVersion ?? rollback.replacedByVersion;
    const crossedTrack = updateTrackOfVersion(targetVersion) !== updateTrackOfVersion(runningVersion);
    await assertTargetDbCompatSafe({
      targetVersion,
      currentVersion: runningVersion,
      repo: options.repo,
      env: policyEnv,
      platform,
      crossedTrack,
      deps,
    });
  }

  if (options.dryRun) {
    return {
      ok: true,
      action: "go-back",
      dryRun: true,
      version: targetVersion,
      wentBackFrom: rollback.replacedByVersion,
      target: rollback.target,
      binaryPath: rollback.binaryPath,
      runtimePath: rollback.runtimeTargetDir,
      restartService: options.restartService,
      message: `${BRAND.NAME} brain rollback check passed. Ready to roll back from ${rollback.replacedByVersion} to ${targetVersion ?? "previous runtime"}.`,
    };
  }

  const runtimeDir = path.dirname(rollback.runtimeTargetDir);
  const writeStatus = (state: BrainUpdateState, message: string, error?: string) =>
    writeBrainUpdateStatus(runtimeDir, {
      state,
      updatedAt: nowIso(deps),
      message,
      version: targetVersion,
      currentVersion: deps.currentVersion ?? rollback.replacedByVersion,
      target: rollback.target,
      binaryPath: rollback.binaryPath,
      runtimePath: rollback.runtimeTargetDir,
      pid: process.pid,
      error,
    });

  await writeStatus(
    "applying",
    `Rolling back ${BRAND.NAME} brain runtime${targetVersion ? ` to ${targetVersion}` : ""}.`,
  );

  const intentTarget = {
    runtimeDir: path.dirname(lastFailurePathForMachine({ ADE_HOME: rollback.adeHome })),
    socketPath: resolveMachineAdeLayout(policyEnv, platform).socketPath,
  };
  const announceUpdateTransition = deps.announceUpdateTransition ?? announceUpdateTransitionToLocalBrain;
  const serviceEnv = () => ({
    ...runtimeSidecarEnv(env, rollback.runtimeTargetDir),
    ADE_HOME: rollback.adeHome,
  });

  // Stage copies from `<runtimeDir>/rollback/` first so the retained backup
  // stays intact until the rollback completely succeeds and passes health.
  const stagedBinaryCopy = path.join(
    path.dirname(rollback.binaryPath),
    `.${path.basename(rollback.binaryPath)}.goback-staged-${process.pid}`,
  );
  const stagedRuntimeCopy = path.join(
    path.dirname(rollback.runtimeTargetDir),
    `.${path.basename(rollback.runtimeTargetDir)}.goback-staged-${process.pid}`,
  );
  const cleanupStagedCopies = async () => {
    await fsp.rm(stagedBinaryCopy, { force: true }).catch(() => undefined);
    await fsp.rm(stagedRuntimeCopy, { recursive: true, force: true }).catch(() => undefined);
  };
  try {
    await cleanupStagedCopies();
    if (hasBinaryBackup && rollback.backupBinaryPath) {
      await fsp.mkdir(path.dirname(stagedBinaryCopy), { recursive: true });
      await fsp.copyFile(rollback.backupBinaryPath, stagedBinaryCopy);
      await fsp.chmod(stagedBinaryCopy, 0o755).catch(() => undefined);
    }
    if (hasRuntimeBackup && rollback.backupRuntimeDir) {
      await fsp.mkdir(path.dirname(stagedRuntimeCopy), { recursive: true });
      await fsp.cp(rollback.backupRuntimeDir, stagedRuntimeCopy, { recursive: true });
    }
  } catch (error) {
    await cleanupStagedCopies();
    const message = `Preparing ${BRAND.NAME} rollback copy failed: ${error instanceof Error ? error.message : String(error)}`;
    await writeStatus("failed", message, message);
    return { ok: false, action: "go-back", applied: false, restarted: false, version: targetVersion, message };
  }

  let windowsServiceWasInstalled = false;
  let windowsServiceStopped = false;
  if (platform === "win32" && await pathExists(rollback.binaryPath)) {
    const statusResult = requestBrainServiceStatus(
      { command: rollback.binaryPath, commandArgs: ["serve"], env: serviceEnv() },
      deps.runCommand ?? runCommand,
    );
    if (statusResult.status !== 0 || statusResult.installed === null) {
      await cleanupStagedCopies();
      const errorMessage = statusResult.stderr || statusResult.stdout
        || `${BRAND.NAME} brain service state could not be read before rolling back the Windows runtime.`;
      await writeStatus("failed", errorMessage, errorMessage);
      return { ok: false, action: "go-back", applied: false, restarted: false, version: targetVersion, message: errorMessage };
    }
    windowsServiceWasInstalled = statusResult.installed;
    await announceUpdateTransition(intentTarget.socketPath, {
      kind: "installing",
      targetVersion: targetVersion ?? null,
      budgetMs: UPDATE_ANNOUNCE_BUDGET_MS,
    }).catch(() => undefined);
    noteBrainStopIntent("accepted_update", intentTarget);
    const stopResult = requestBrainServiceStop(
      { command: rollback.binaryPath, commandArgs: ["serve"], env: serviceEnv() },
      deps.runCommand ?? runCommand,
    );
    if (stopResult.status !== 0) {
      await cleanupStagedCopies();
      clearBrainStopIntent(intentTarget);
      await announceUpdateTransition(intentTarget.socketPath, {
        kind: "cleared",
        budgetMs: UPDATE_ANNOUNCE_BUDGET_MS,
      }).catch(() => undefined);
      let recoveryNote = "";
      if (windowsServiceWasInstalled) {
        // Reconcile Windows service state: if uninstall removed the registration
        // before failing on launcher cleanup, restore the original registration.
        // If it remained installed (stop refused untouched), leave it alone.
        const postStopStatus = requestBrainServiceStatus(
          { command: rollback.binaryPath, commandArgs: ["serve"], env: serviceEnv() },
          deps.runCommand ?? runCommand,
        );
        if (postStopStatus.status === 0 && postStopStatus.installed === false) {
          const restored = requestBrainServiceRestart(
            { command: rollback.binaryPath, commandArgs: ["serve"], env: serviceEnv() },
            deps.runCommand ?? runCommand,
          );
          recoveryNote = restored.status === 0
            ? " Restored original Windows service registration."
            : ` Restoring original Windows service registration also failed (${serviceCommandFailure(restored, `exit ${restored.status}`)}).`;
        }
      }
      const baseError = stopResult.stderr || stopResult.stdout || `${BRAND.NAME} brain service could not be stopped for rollback.`;
      const errorMessage = `${baseError}${recoveryNote}`;
      await writeStatus("failed", errorMessage, errorMessage).catch(() => undefined);
      return { ok: false, action: "go-back", applied: false, restarted: false, version: targetVersion, message: errorMessage };
    }
    windowsServiceStopped = true;
  }

  const tempBinaryBackup = path.join(
    path.dirname(rollback.binaryPath),
    `.${path.basename(rollback.binaryPath)}.goback-prev-${process.pid}`,
  );
  const tempRuntimeBackup = path.join(
    path.dirname(rollback.runtimeTargetDir),
    `.${path.basename(rollback.runtimeTargetDir)}.goback-prev-${process.pid}`,
  );
  let movedCurrentBinary = false;
  let movedCurrentRuntime = false;
  let promotedBinary = false;
  let promotedRuntime = false;

  const undoGoBack = async (args: { stopNewService?: boolean; restartRestoredService?: boolean } = {}): Promise<string | null> => {
    const errors: string[] = [];
    if (args.stopNewService) {
      requestBrainServiceStop(
        { command: rollback.binaryPath, commandArgs: ["serve"], env: serviceEnv() },
        deps.runCommand ?? runCommand,
      );
    }
    // Never delete live paths unless their replacement backup exists; move aside first.
    if (movedCurrentBinary && await pathExists(tempBinaryBackup)) {
      const displaced = `${rollback.binaryPath}.goback-failed-${process.pid}`;
      try {
        if (promotedBinary && await pathExists(rollback.binaryPath)) {
          await fsp.rename(rollback.binaryPath, displaced);
        }
        await fsp.rename(tempBinaryBackup, rollback.binaryPath);
        await fsp.rm(displaced, { force: true }).catch(() => undefined);
      } catch (error) {
        errors.push(`restoring previous binary failed (${error instanceof Error ? error.message : String(error)})`);
      }
    } else if (promotedBinary) {
      await fsp.rm(rollback.binaryPath, { force: true }).catch(() => undefined);
    }
    if (movedCurrentRuntime && await pathExists(tempRuntimeBackup)) {
      const displaced = `${rollback.runtimeTargetDir}.goback-failed-${process.pid}`;
      try {
        if (promotedRuntime && await pathExists(rollback.runtimeTargetDir)) {
          await fsp.rename(rollback.runtimeTargetDir, displaced);
        }
        await fsp.rename(tempRuntimeBackup, rollback.runtimeTargetDir);
        await fsp.rm(displaced, { recursive: true, force: true }).catch(() => undefined);
      } catch (error) {
        errors.push(`restoring previous native runtime failed (${error instanceof Error ? error.message : String(error)})`);
      }
    } else if (promotedRuntime) {
      await fsp.rm(rollback.runtimeTargetDir, { recursive: true, force: true }).catch(() => undefined);
    }
    await cleanupStagedCopies();

    const shouldRestartRestored = platform === "win32"
      ? windowsServiceStopped && windowsServiceWasInstalled
      : args.restartRestoredService === true;
    if (shouldRestartRestored && errors.length === 0) {
      const restoredRestart = requestBrainServiceRestart(
        { command: rollback.binaryPath, commandArgs: ["serve"], env: serviceEnv() },
        deps.runCommand ?? runCommand,
      );
      if (restoredRestart.status !== 0) {
        errors.push(
          `restarting restored service failed (${serviceCommandFailure(restoredRestart, `exit ${restoredRestart.status}`)})`,
        );
      }
    }
    return errors.length > 0 ? errors.join("; ") : null;
  };

  try {
    if (hasRuntimeBackup) {
      if (await pathExists(rollback.runtimeTargetDir)) {
        await fsp.rm(tempRuntimeBackup, { recursive: true, force: true });
        await fsp.rename(rollback.runtimeTargetDir, tempRuntimeBackup);
        movedCurrentRuntime = true;
      }
      await fsp.rename(stagedRuntimeCopy, rollback.runtimeTargetDir);
      promotedRuntime = true;
    }
    if (hasBinaryBackup) {
      if (await pathExists(rollback.binaryPath)) {
        await fsp.rm(tempBinaryBackup, { force: true });
        await fsp.rename(rollback.binaryPath, tempBinaryBackup);
        movedCurrentBinary = true;
      }
      await fsp.rename(stagedBinaryCopy, rollback.binaryPath);
      promotedBinary = true;
      await fsp.chmod(rollback.binaryPath, 0o755).catch(() => undefined);
    }
  } catch (error) {
    if (windowsServiceStopped) {
      clearBrainStopIntent(intentTarget);
      await announceUpdateTransition(intentTarget.socketPath, {
        kind: "cleared",
        budgetMs: UPDATE_ANNOUNCE_BUDGET_MS,
      }).catch(() => undefined);
    }
    const undoError = await undoGoBack({ restartRestoredService: false });
    const message = `Rolling back ${BRAND.NAME} runtime failed: ${error instanceof Error ? error.message : String(error)}${
      undoError ? ` Undo also failed: ${undoError}` : ""
    }`;
    await writeStatus("failed", message, message);
    return { ok: false, action: "go-back", applied: false, restarted: false, version: targetVersion, message };
  }

  if (options.restartService) {
    await writeStatus("restarting", `Restarting ${BRAND.NAME} brain service on previous runtime.`).catch(() => undefined);
    await announceUpdateTransition(intentTarget.socketPath, {
      kind: "installing",
      targetVersion: targetVersion ?? null,
      budgetMs: UPDATE_ANNOUNCE_BUDGET_MS,
    }).catch(() => undefined);
    noteBrainStopIntent("accepted_update", intentTarget);
    const restartStartedAt = (deps.now?.() ?? new Date()).getTime();
    const restart = requestBrainServiceRestart(
      { command: rollback.binaryPath, commandArgs: ["serve"], env: serviceEnv() },
      deps.runCommand ?? runCommand,
    );
    if (restart.status !== 0) {
      clearBrainStopIntent(intentTarget);
      await announceUpdateTransition(intentTarget.socketPath, {
        kind: "cleared",
        budgetMs: UPDATE_ANNOUNCE_BUDGET_MS,
      }).catch(() => undefined);
      const undoError = await undoGoBack({ restartRestoredService: true });
      const baseError = serviceCommandFailure(restart, `${BRAND.NAME} brain service restart failed during --go-back.`);
      const message = `${baseError} Restored previous runtime.${undoError ? ` Undo warnings: ${undoError}` : ""}`;
      await writeStatus("failed", message, message).catch(() => undefined);
      return { ok: false, action: "go-back", applied: false, restarted: false, rolledBack: !undoError, version: targetVersion, message };
    }
    if (targetVersion) {
      const verifyHealth = deps.verifyHealth ?? verifyPostRestartBrainHealth;
      let health: BrainHealthCheckResult;
      try {
        health = await verifyHealth({
          expectedVersion: targetVersion,
          adeHome: rollback.adeHome,
          env,
          platform,
          restartStartedAt,
        });
      } catch (error) {
        health = {
          ok: false,
          reason: "timeout",
          detail: `health verification threw (${error instanceof Error ? error.message : String(error)})`,
        };
      }
      if (!health.ok) {
        clearBrainStopIntent(intentTarget);
        await announceUpdateTransition(intentTarget.socketPath, {
          kind: "cleared",
          budgetMs: UPDATE_ANNOUNCE_BUDGET_MS,
        }).catch(() => undefined);
        const undoError = await undoGoBack({ stopNewService: true, restartRestoredService: true });
        const message = `${BRAND.NAME} rollback to ${targetVersion} failed post-restart health verification (${health.detail}). ${
          undoError
            ? `Restoring the previous runtime was incomplete: ${undoError}`
            : `Restored ${rollback.replacedByVersion} and kept the rollback backup intact.`
        }`;
        await writeStatus("failed", message, message);
        return {
          ok: false,
          action: "go-back",
          applied: false,
          restarted: false,
          rolledBack: !undoError,
          healthCheckFailed: true,
          version: targetVersion,
          message,
        };
      }
    }
  }

  await cleanupStagedCopies();
  await fsp.rm(tempBinaryBackup, { force: true }).catch(() => undefined);
  await fsp.rm(tempRuntimeBackup, { recursive: true, force: true }).catch(() => undefined);
  await fsp.rm(rollbackDirPath(layout.runtimeDir), { recursive: true, force: true }).catch(() => undefined);

  const recordedAt = nowIso(deps);
  try {
    recordSkippedUpdateVersion({
      version: rollback.replacedByVersion,
      reason: "went_back",
      toVersion: targetVersion,
      env: policyEnv,
      now: deps.now,
    });
    if (targetVersion) {
      recordRecentlyInstalledUpdate({
        update: {
          version: targetVersion,
          fromVersion: rollback.replacedByVersion,
          installedAt: recordedAt,
          source: "brain_update",
          verified: options.restartService,
          ...(options.restartService ? { verifiedAt: recordedAt } : {}),
        },
        env: policyEnv,
        platform,
        now: deps.now,
        syncDesktopState: false,
        repo: options.repo,
      });
      const targetTrack = updateTrackOfVersion(targetVersion);
      if (resolveSelectedUpdateTrack(targetVersion, policyEnv) !== targetTrack) {
        writeSavedUpdateTrack(targetTrack, policyEnv, deps.now);
      }
    }
  } catch (error) {
    captureError(error, {
      handled: true,
      level: "warning",
      fingerprint: ["updater", "go_back", "record_policy_failed"],
      tags: { surface: "updater", platform },
    });
  }

  const message = `Rolled back ${BRAND.NAME} brain from ${rollback.replacedByVersion} to ${targetVersion ?? "previous runtime"}.`;
  await writeStatus("succeeded", message);
  return {
    ok: true,
    action: "go-back",
    applied: true,
    restarted: options.restartService,
    version: targetVersion,
    wentBackFrom: rollback.replacedByVersion,
    binaryPath: rollback.binaryPath,
    runtimePath: rollback.runtimeTargetDir,
    message,
  };
}

export async function runBrainUpdateCommand(
  rest: string[],
  deps: BrainUpdateDeps = {},
): Promise<Record<string, unknown>> {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const options = parseBrainUpdateArgs(rest, env);
  if (options.action === "status") {
    // The open app's updater too (downloading, ready, an install that did not
    // land): on a machine with the app, that is where an update lives.
    const app = await (deps.readDesktopAppUpdateStatus
      ?? (() => readDesktopAppUpdateStatus({
        // The dev launcher points its app at its own bridge (as the install path honors).
        socketPath: env.ADE_DESKTOP_BRIDGE_SOCKET_PATH?.trim() || resolveReachableMachineDesktopBridgeSocketPath(env, platform),
      })))();
    return {
      ok: true,
      action: "update-status",
      version: deps.currentVersion ?? null,
      track: resolveSelectedUpdateTrack(deps.currentVersion ?? null, env),
      status: readBrainUpdateStatus(env),
      policy: readUpdatePolicy(env),
      desktopAppState: app.state,
      ...(app.state === "ok" ? { desktopApp: app.snapshot } : {}),
    };
  }
  if (options.action === "apply-staged") {
    if (!options.manifestPath) {
      throw new BrainUpdateUsageError(`${BRAND.NAME} brain update --apply-staged requires a manifest path.`);
    }
    return applyStagedBrainUpdate(options.manifestPath, deps);
  }
  if (options.action === "go-back") {
    return await runBrainUpdateGoBack(options, deps, env);
  }
  if (options.action === "track") {
    const runningTrack = updateTrackOfVersion(deps.currentVersion ?? null);
    const localTrack = resolveSelectedUpdateTrack(deps.currentVersion ?? null, env);
    const tc = await resolveCliTrafficCopContext(deps, env);
    if (!options.trackTarget) {
      let accountTrack: UpdateTrack | null = null;
      let accountTrackSource: TrafficCopUpdatePolicy["trackSource"] | null = null;
      let ring: string | null = null;
      let halted = false;
      let accountTrackError: string | null = null;
      if (tc.baseUrl && tc.auth?.accessToken) {
        try {
          const policy = await (deps.fetchTrafficCopPolicy ?? fetchTrafficCopPolicy)({
            baseUrl: tc.baseUrl,
            accessToken: tc.auth.accessToken,
            machineKey: tc.auth.machineKey,
            platform: trafficCopPlatformSlug(platform, deps.arch ?? os.arch()),
          });
          // Only an explicit account choice governs every computer; a default
          // or heartbeat-fallback track is the server's suggestion and clients
          // keep their own saved choice (`syncAccountTrackPolicy`, brain updater).
          accountTrackSource = policy.trackSource;
          accountTrack = policy.trackSource === "account" ? policy.track : null;
          ring = policy.ring;
          // The policy's own `halted` follows its active track; a machine with
          // no account choice answers for the track it saved and follows.
          halted = policy.halts[accountTrack ?? localTrack]?.halted ?? policy.halted;
        } catch (error) {
          // The read still answers with this computer's saved choice; the line
          // says why the account's choice is missing instead of reading "local"
          // as "signed out".
          accountTrackError = error instanceof Error ? error.message : String(error);
          captureError(error, {
            handled: true,
            level: "warning",
            fingerprint: ["updater", "cli_track_policy_read_failed"],
            tags: { surface: "updater" },
          });
        }
      }
      return {
        ok: true,
        action: "update-track",
        runningTrack,
        localTrack,
        accountTrack,
        ...(accountTrackSource ? { accountTrackSource } : {}),
        ...(accountTrackError ? { accountTrackError } : {}),
        ring,
        halted,
        scope: accountTrack ? "account" : "local",
      };
    }
    const target = options.trackTarget;
    let accountUpdated = false;
    if (tc.baseUrl && tc.auth?.accessToken) {
      await (deps.setTrafficCopTrack ?? setTrafficCopAccountTrack)({
        baseUrl: tc.baseUrl,
        accessToken: tc.auth.accessToken,
        machineKey: tc.auth.machineKey,
        track: target,
      });
      accountUpdated = true;
    }
    let compatHold: string | null = null;
    if (target !== runningTrack) {
      try {
        const { checkTrackSwitch } = await import("../../../desktop/src/main/services/updates/trackSwitchGuard");
        const check = await checkTrackSwitch({
          target,
          runningVersion: deps.currentVersion ?? "0.0.0",
          deps: {
            listDatabasePaths: deps.listDatabasePaths,
            ...(tc.baseUrl ? { trafficCopBaseUrl: tc.baseUrl, trafficCopAuth: tc.auth } : {}),
          },
        });
        if (!check.allowed) {
          if (!accountUpdated) {
            throw new Error(check.reason);
          }
          compatHold = check.reason;
        }
      } catch (error) {
        if (!accountUpdated) throw error;
        compatHold = error instanceof Error ? error.message : String(error);
      }
    }
    if (!compatHold) {
      writeSavedUpdateTrack(target, env, deps.now);
    }
    return {
      ok: true,
      action: "update-track",
      track: target,
      runningTrack,
      localTrack: compatHold ? localTrack : target,
      accountTrack: accountUpdated ? target : null,
      scope: accountUpdated ? "account" : "local",
      ...(compatHold ? { compatHold } : {}),
      message: compatHold
        ? `Account track set to ${updateTrackLabel(target)}. This machine stays safely on ${updateTrackLabel(runningTrack)} until ${updateTrackLabel(target)} catches up: ${compatHold}`
        : accountUpdated
          ? `Account update track set to ${updateTrackLabel(target)} for every signed-in computer and ${BRAND.CLOUD_NAME}. Each computer picks up the choice on its next update check and installs under its own update settings; run \`${BRAND.CLI} update\` here to install it on this computer now.`
          : `This computer's update track set to ${updateTrackLabel(target)}. Run \`${BRAND.CLI} update\` to install it here.`,
    };
  }

  const resolvedVersion = await resolveRequestedBrainVersion(options, deps, env);
  options.version = resolvedVersion.version;

  if (!options.force) {
    const denied = findDeniedUpdateVersion(options.version, env, platform);
    if (denied) {
      throw new Error(formatSkippedVersionRefusal(options.version, denied));
    }
  }

  await assertTargetDbCompatSafe({
    targetVersion: options.version,
    currentVersion: deps.currentVersion ?? null,
    repo: options.repo,
    env,
    platform,
    crossedTrack: resolvedVersion.crossedTrack,
    preloadedManifest: resolvedVersion.manifest,
    deps,
  });

  const layout = resolveMachineAdeLayout(env, platform);
  const target = detectRuntimeTarget(platform, deps.arch ?? os.arch());
  if (target === "win32-x64" && !options.restartService) {
    throw new BrainUpdateUsageError(
      `${BRAND.NAME} brain update --no-restart is not supported on Windows because replacing the running executable requires re-registering its per-user startup service.`,
    );
  }
  // The DAEX names. A release published before them carries only the ADE
  // names; the download below reads which from the release's SHA256SUMS.
  const binaryUrl = brainUpdateAssetUrl(options.repo, options.version, runtimeBinaryAssetName(target));
  const nativeArchiveUrl = brainUpdateAssetUrl(options.repo, options.version, runtimeNativeArchiveAssetName(target));
  const checksumUrl = brainUpdateAssetUrl(options.repo, options.version, CHECKSUMS_ASSET);
  const installDir = path.resolve(options.installDir ?? layout.binDir);
  const binaryPath = path.join(installDir, installedRuntimeBinaryName(target));
  const runtimeTargetDir = path.join(layout.runtimeDir, target);
  const currentVersion = deps.currentVersion ?? null;
  // On a Mac with the ADE app, the app moves with the brain (see
  // macDesktopUpdate.ts); the plan names it so a check says so up front.
  const desktopApp = target.startsWith("darwin-") ? await describeMacDesktopAppForPlan(env, deps) : null;
  const summary = {
    ok: true,
    action: options.action === "check" ? "update-check" : "update",
    dryRun: options.dryRun,
    repo: options.repo,
    requestedVersion: options.version,
    track: resolvedVersion.track,
    currentVersion,
    target,
    binaryUrl,
    nativeArchiveUrl,
    checksumUrl,
    binaryPath,
    runtimePath: runtimeTargetDir,
    restartService: options.restartService,
    ...(desktopApp ? { desktopApp } : {}),
  };

  if (options.dryRun) {
    return {
      ...summary,
      message: `${BRAND.NAME} brain update check passed. Runtime assets are available at the listed release URLs.${desktopApp?.note ? ` ${desktopApp.note}` : ""}`,
    };
  }

  await writeBrainUpdateStatus(layout.runtimeDir, {
    state: "staging",
    updatedAt: nowIso(deps),
    message: `Downloading ${BRAND.NAME} brain runtime update.`,
    version: options.version,
    currentVersion,
    target,
    binaryPath,
    runtimePath: runtimeTargetDir,
    pid: process.pid,
  });

  try {
    const tmpDir = await (deps.tmpDir ?? (() => defaultUpdateStagingDir(layout.runtimeDir)))();
    const stagedBinaryPath = path.join(tmpDir, installedRuntimeBinaryName(target));
    const checksumPath = path.join(tmpDir, CHECKSUMS_ASSET);
    const stagedRuntimeRoot = path.join(tmpDir, "runtime", target);
    const download = deps.downloadFile ?? defaultDownloadFile;
    // The checksums first: they name the assets this release published
    // (`daex-<target>`, or `ade-<target>` for a release before the DAEX names).
    await download(checksumUrl, checksumPath);
    const assetNames = pickRuntimeReleaseAssetNames(readSha256SumsFile(checksumPath), target);
    const nativeArchivePath = path.join(tmpDir, assetNames.nativeArchive);
    await download(brainUpdateAssetUrl(options.repo, options.version, assetNames.binary), stagedBinaryPath);
    await download(brainUpdateAssetUrl(options.repo, options.version, assetNames.nativeArchive), nativeArchivePath);
    await verifyDownloadedAssetChecksums({
      checksumPath,
      binaryName: assetNames.binary,
      binaryPath: stagedBinaryPath,
      nativeArchiveName: assetNames.nativeArchive,
      nativeArchivePath,
    });
    await fsp.chmod(stagedBinaryPath, 0o755);
    await extractArchiveToDirectory(nativeArchivePath, stagedRuntimeRoot, deps);
    const exec = deps.execFile ?? execFileAsync;
    const versionResult = await exec(stagedBinaryPath, ["--version"], {
      env: {
        ...runtimeSidecarEnv(env, stagedRuntimeRoot),
        ...(platform === "linux" ? { ADE_VERIFY_RUNTIME_DEPS: "1" } : {}),
        ADE_CLI_VERSION: "",
      },
      timeout: 30_000,
    });
    const stagedVersion = stripCliNamePrefix(String(versionResult.stdout ?? "").trim()) || options.version;
    // Re-check policy deny-list & dbCompat once the concrete staged version is
    // known (covers the `"latest"` fallback when the manifest could not be read).
    if (!options.force) {
      const denied = findDeniedUpdateVersion(stagedVersion, env, platform);
      if (denied) {
        throw new Error(formatSkippedVersionRefusal(stagedVersion, denied));
      }
    }
    let destinationPreviousVersion = currentVersion;
    if (options.installDir && !deps.execFile && await pathExists(binaryPath)) {
      try {
        const destVersionResult = await execFileAsync(binaryPath, ["--version"], {
          env: {
            ...runtimeSidecarEnv(env, runtimeTargetDir),
            ADE_CLI_VERSION: "",
          },
          timeout: 10_000,
        });
        const detected = stripCliNamePrefix(String(destVersionResult.stdout ?? "").trim());
        if (detected) destinationPreviousVersion = detected;
      } catch {
        // Fall back to the running CLI version if the destination binary cannot be probed.
      }
    }
    const stagedDiffersFromRequested = options.version === "latest"
      || compareUpdateVersions(stagedVersion, options.version) !== 0;
    if (stagedDiffersFromRequested || destinationPreviousVersion !== currentVersion) {
      await assertTargetDbCompatSafe({
        targetVersion: stagedVersion,
        currentVersion: destinationPreviousVersion,
        repo: options.repo,
        env,
        platform,
        crossedTrack: resolvedVersion.crossedTrack,
        deps,
      });
    }
    const manifest: BrainUpdateManifest = {
      version: stagedVersion,
      previousVersion: destinationPreviousVersion,
      repo: options.repo,
      target,
      adeHome: layout.adeDir,
      binaryPath,
      runtimeTargetDir,
      stagedRuntimeRoot,
      stagedBinaryPath,
      nativeArchivePath,
      restartService: options.restartService,
      force: options.force,
      ...(deps.automatic === true || Boolean(deps.canApplyStaged) ? { automatic: true } : {}),
      createdAt: nowIso(deps),
    };
    const manifestPath = path.join(tmpDir, "manifest.json");
    await fsp.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    if (deps.canApplyStaged) {
      const verdict = await deps.canApplyStaged();
      if (!verdict.allowed) {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
        return {
          ...summary,
          dryRun: false,
          stagedVersion,
          detached: false,
          deferred: true,
          reason: verdict.reason ?? "deferred_before_apply",
          message: `${BRAND.NAME} brain update deferred because activity started while downloading.`,
        };
      }
    }
    await writeBrainUpdateStatus(layout.runtimeDir, {
      state: "staged",
      updatedAt: nowIso(deps),
      message: `${BRAND.NAME} brain update staged. Applying in a detached helper.`,
      version: stagedVersion,
      currentVersion,
      target,
      binaryPath,
      runtimePath: runtimeTargetDir,
      pid: process.pid,
    });

    if (options.foreground) {
      return await applyStagedBrainUpdate(manifestPath, deps);
    }

    const helperEnv = {
      ...runtimeSidecarEnv(env, stagedRuntimeRoot),
      ADE_HOME: layout.adeDir,
      ADE_ALLOW_RUNTIME_SERVICE_SELF_MUTATION: "1",
      ADE_BRAIN_UPDATE_APPLY: "1",
    };
    (deps.spawnDetached ?? spawnDetached)(
      stagedBinaryPath,
      ["brain", "update", "--apply-staged", manifestPath],
      { env: helperEnv },
    );
    return {
      ...summary,
      dryRun: false,
      stagedVersion,
      detached: true,
      statusPath: updateStatusPath(layout.runtimeDir),
      message:
        `${BRAND.NAME} brain update staged. The current connection may disconnect while the helper restarts the brain service.`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await writeBrainUpdateStatus(layout.runtimeDir, {
      state: "failed",
      updatedAt: nowIso(deps),
      message,
      version: options.version,
      currentVersion,
      target,
      binaryPath,
      runtimePath: runtimeTargetDir,
      pid: process.pid,
      error: message,
    }).catch(() => undefined);
    throw error;
  }
}
