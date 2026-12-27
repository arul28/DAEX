import os from "node:os";

import { readDesktopUpdateInstallMode } from "../../../../desktop/src/main/services/native/desktopUpdateInstallMode";
import { checkTrackSwitch } from "../../../../desktop/src/main/services/updates/trackSwitchGuard";
import {
  classifyRemoteUpdateTransportFailure,
  describeFetchTransportFailure,
} from "../../../../desktop/src/shared/fetchTransportFailure";
import { DB_COMPAT_LEVEL } from "../../../../desktop/src/shared/releaseCompat";
import { captureError, sendSentryLog } from "../../../../desktop/src/shared/sentry/capture";
import { scrubFreeTextThenCut } from "../../../../desktop/src/shared/sentry/scrub";
import {
  fetchTrafficCopFeedManifestJson,
  fetchTrafficCopPolicy,
  findRevokedReleaseInPolicy,
  normalizeTrafficCopBaseUrl,
  resolveTrackManifestWithTrafficCopFallback,
  revokedVersionsForPlatform,
  trafficCopPlatformSlug,
  type TrafficCopAuthContext,
  type TrafficCopUpdatePolicy,
} from "../../../../desktop/src/shared/trafficCopClient";
import type { ProductAnalyticsCapture } from "../../../../desktop/src/shared/types/productAnalytics";
import {
  updateTrackOfVersion,
  type ReleaseManifest,
  type UpdateTrack,
} from "../../../../desktop/src/shared/updateTrack";
import { compareUpdateVersions } from "../../../../desktop/src/shared/updateVersions";
import { fileStampAsync, readTextIfExists } from "../../lib/fileStampedMemo";
import { fetchReleaseManifestJson, ReleaseAssetDownloadError } from "../../lib/releaseAssets";
import { resolveReachableMachineDesktopBridgeSocketPath } from "../projects/machineLayout";
import { readDesktopAppUpdateStatus } from "./desktopAppUpdateBridge";
import {
  findDeniedUpdateVersion,
  isBrainQuietAutoUpdateEligible,
  isMachineHomeWithoutDesktopState,
  resolveDesktopGlobalStatePath,
} from "./updatePolicyStore";

export { isBrainQuietAutoUpdateEligible };
import { DEFAULT_AUTO_UPDATE_PREFERENCES } from "../../../../desktop/src/shared/types/core";
import { readGlobalStateForUpdate, writeGlobalStateStrict } from "../../../../desktop/src/main/services/state/globalState";
import { reconcileAutoUpdatePreferences } from "../../../../desktop/src/main/services/updates/autoUpdateDefaultOn";
import { readSavedUpdateTrack, resolveSelectedUpdateTrack, writeSavedUpdateTrack } from "./updateTrackStore";
import {
  activateStagedFastLayer,
  captureLayerFailure,
  checkAndStageFastLayer,
  type FastLayerCheckOutcome,
} from "../../../../desktop/src/main/services/updates/fastLayerUpdate";
import { resolveActiveBrainLayer } from "../../../../desktop/src/main/services/shared/layers/activeLayers";
import { createLayerStore, resolveLayersRootDir } from "../../../../desktop/src/main/services/shared/layers/layerStore";
import { brainBootLayerRuntime } from "../../../../desktop/src/main/services/shared/layers/layerRuntimeConfig";
import {
  isFastLayerSupportedPlatform,
  type StagedLayerRelease,
} from "../../../../desktop/src/main/services/shared/layers/layerApplier";
import { brainOwnedAppSettings } from "../../../../desktop/src/main/services/settings/brainOwnedAppSettings";
import { resolveMachineAdeDir, resolveMachineAdeLayout } from "../projects/machineLayout";
import { readUpdatePolicy } from "./updatePolicyStore";

/**
 * Always-on closed-app quiet auto-updater for the background Brain (e.g. a Mac
 * Studio driven remotely while the Desktop window is closed, or a headless box
 * with automatic installs enabled).
 *
 * Safety invariants:
 * - Never runs on DAEX Cloud computers (Cloud manages its own image updates),
 *   dev/Alpha builds, Linux manual `.deb` installs, or when
 *   `ADE_DISABLE_AUTO_UPDATE_APPLY=1`.
 * - Never runs (and never touches `update-track.json` or polls `/updates/policy`)
 *   while the local Desktop app is open: Desktop's `autoUpdateService` owns
 *   updates and policy sync whenever a window is open, so two updaters never race.
 * - Only installs when `autoUpdatePreferences.automaticInstall === true`.
 * - Respects Traffic Cop `GET /updates/policy` (canonical account track, ring,
 *   `halted`, `revokedVersions`) and `~/.ade/update-policy.json` `skippedVersions`.
 * - Never prematurely persists a cross-track switch to `update-track.json` when
 *   the install is skipped; only writes when matching `runningTrack` or when
 *   actually applying the quiet cross-track update.
 * - NEVER silently installs a `DB_COMPAT_LEVEL` change (Owner Decision #3).
 * - Requires genuine quietness across two consecutive observations AND
 *   re-verifies quietness inside `runBrainUpdateCommand` right before stopping
 *   the Brain service after downloads complete.
 * - Strictly ONE Brain at a time: delegates to `runBrainUpdateCommand` which
 *   performs atomic swap + clean stop before starting the single replacement brain.
 * - macOS & Windows fast layers (Chapter 3 Waves 3-4): when Traffic Cop offers
 *   a compatible signed `layerOffer`, the Desktop and Brain layers are
 *   downloaded, verified and staged into `LayerStore` first (no `.app` swap /
 *   no NSIS installer). Once quiet, both are activated: Desktop boots its layer
 *   the next time it opens, and the Brain restarts itself onto its layer
 *   (`launchctl kickstart -k` on macOS, supervised cooperative shutdown on
 *   Windows). No compatible offer falls back to the full closed-app update.
 */

export const DEFAULT_BRAIN_AUTO_UPDATE_INITIAL_DELAY_MS = 5 * 60_000;
export const DEFAULT_BRAIN_AUTO_UPDATE_INTERVAL_MS = 30 * 60_000;
export const DEFAULT_BRAIN_QUIET_GRACE_MS = 2 * 60_000;
export const DEFAULT_BRAIN_REMOTE_INTERACTION_WINDOW_MS = 5 * 60_000;
export const DEFAULT_BRAIN_SCHEDULED_WORK_LEAD_MS = 5 * 60_000;
const QUIET_UPDATE_ANALYTICS_DEDUPE_MS = 4 * 60 * 60_000;

// Only fixed labels may enter the fingerprint. Tar stderr can include paths and numeric IDs.
function quietUpdateFailureCause(error: unknown, message: string): "tar_ownership" | "download" | "unknown" {
  if (error instanceof ReleaseAssetDownloadError) return "download";
  if (/^tar: .*: Cannot change ownership to uid \d+, gid \d+:/m.test(message)) return "tar_ownership";
  return "unknown";
}

export type BrainQuietActivityProbe = {
  idle: boolean;
  lastRemoteInteractionAtMs?: number | null;
  nextScheduledWakeAtMs?: number | null;
};

export type BrainQuietAutoUpdateOutcome =
  | { status: "skipped"; reason: string }
  | { status: "waiting_quiet"; version: string }
  | { status: "staged"; version: string }
  | { status: "applied"; version: string }
  | { status: "failed"; version: string | null; reason: string };

export type BrainQuietAutoUpdaterDeps = {
  currentVersion: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  nowMs?: () => number;
  initialDelayMs?: number;
  intervalMs?: number;
  quietGraceMs?: number;
  remoteInteractionWindowMs?: number;
  scheduledWorkLeadMs?: number;
  /** True when the machine allows automatic installation. */
  readAutomaticInstallEnabled?: () => Promise<boolean> | boolean;
  /** Checks whether this machine's desktop install is manual-only (e.g. Linux `.deb`). */
  readUpdateInstallMode?: () => { updateInstallMode?: "automatic" | "manual_download" };
  /** True when the local Desktop app bridge is currently open/attached. */
  isDesktopAppOpen?: () => Promise<boolean>;
  /** Probes whether this brain has zero active work, remote interactions, or imminent wakes. */
  readActivity: () => Promise<BrainQuietActivityProbe>;
  /** Traffic Cop base URL (account directory origin). */
  trafficCopBaseUrl?: () => string | null | undefined;
  /** Signed-in account credentials for Traffic Cop requests. */
  getTrafficCopAuth?: () => Promise<TrafficCopAuthContext | null>;
  fetchTrafficCopPolicyImpl?: typeof fetchTrafficCopPolicy;
  fetchTrafficCopManifestImpl?: typeof fetchTrafficCopFeedManifestJson;
  fetchGithubManifestImpl?: (url: string) => Promise<unknown | null>;
  /** Checks whether switching tracks is DB-compat safe on this machine. */
  checkTrackSwitchImpl?: typeof checkTrackSwitch;
  /** Applies the verified target tag through the single-brain staged updater. */
  applyUpdate?: (
    targetTag: string,
    options?: { canApplyStaged?: () => Promise<{ allowed: boolean; reason?: string }> },
  ) => Promise<{ ok: boolean; detached?: boolean; deferred?: boolean; reason?: string; message?: string }>;
  /** Reads persisted update status on startup so detached helper completion reports accurately. */
  readUpdateStatus?: () => { state?: string; version?: string | null; error?: string | null } | null;
  logger?: {
    info: (event: string, data?: Record<string, unknown>) => void;
    warn: (event: string, data?: Record<string, unknown>) => void;
  };
  captureAnalytics?: (input: ProductAnalyticsCapture) => void;
  /**
   * Fast signed-layer path (macOS & Windows). Absent: built from the Brain
   * stub's layer runtime on darwin/win32, disabled elsewhere. `null` disables it.
   */
  fastLayer?: BrainFastLayerDeps | null;
};

export type BrainFastLayerDeps = {
  checkAndStage: (ctx: {
    auth: TrafficCopAuthContext | null;
    baseUrl: string | null;
    track: UpdateTrack;
    revokedVersions: string[];
  }) => Promise<FastLayerCheckOutcome>;
  /** Activates staged layers (Brain before Desktop); never restarts anything. */
  activate: (staged: StagedLayerRelease) => { ok: true } | { ok: false; reason: string };
  /** Restarts this Brain onto its active layer (`launchctl kickstart -k` on macOS, supervised swap on Windows). */
  restartBrain: () => Promise<{ ok: boolean; error?: string | null }>;
};

/** Default darwin/win32 fast-layer deps, built from the layer runtime the Brain stub resolved. */
function createDefaultBrainFastLayerDeps(args: {
  currentVersion: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  captureAnalytics?: (input: ProductAnalyticsCapture) => void;
  logger?: BrainQuietAutoUpdaterDeps["logger"];
}): BrainFastLayerDeps | null {
  if (!isFastLayerSupportedPlatform(args.platform)) return null;
  const layerRuntime = brainBootLayerRuntime();
  if (!layerRuntime?.builtinShellCompat) return null;
  const layersRootDir = resolveLayersRootDir(resolveMachineAdeDir(args.env));
  const shellVersion = (globalThis as { __daexBrainBoot?: { shellVersion?: string } }).__daexBrainBoot?.shellVersion
    ?? layerRuntime.runtimeEnv.shellVersion;
  return {
    checkAndStage: async ({ auth, baseUrl, track, revokedVersions }) => {
      let skippedVersions: string[] = [];
      try {
        skippedVersions = readUpdatePolicy(args.env).skippedVersions.map((entry) => entry.version);
      } catch (error) {
        // Never stage past a deny-list this Brain cannot read.
        args.logger?.warn("brainQuietAutoUpdate.fast_layer_policy_unreadable", {
          error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
        });
        return { kind: "unavailable", reason: "policy_unreadable" };
      }
      const desktopLayer = createLayerStore({ layersRootDir, component: "desktop" }).readState().current;
      const brainLayer = resolveActiveBrainLayer({ layersRootDir, keySet: layerRuntime.keySet, runtimeEnv: layerRuntime.runtimeEnv });
      return await checkAndStageFastLayer({
        surface: "cli",
        platform: args.platform,
        trafficCopBaseUrl: baseUrl,
        auth,
        track,
        effectiveVersion: args.currentVersion,
        shellVersion,
        activeLayerIds: { desktop: desktopLayer, brain: brainLayer?.layerId ?? null },
        layersRootDir,
        layerRuntime,
        revokedVersions,
        skippedVersions,
        captureAnalytics: args.captureAnalytics,
        logger: args.logger,
      });
    },
    activate: (staged) => activateStagedFastLayer({
      surface: "cli",
      platform: args.platform,
      staged,
      layersRootDir,
      layerRuntime,
      mode: "automatic",
      captureAnalytics: args.captureAnalytics,
    }),
    restartBrain: async () => {
      const { kickstartRuntimeServiceImmediateAsync } = await import("../../serviceManager");
      return await kickstartRuntimeServiceImmediateAsync();
    },
  };
}

export type BrainQuietAutoUpdater = {
  start: () => void;
  stop: () => void;
  checkNow: () => Promise<BrainQuietAutoUpdateOutcome>;
};

const automaticInstallStampCache = new Map<string, { stamp: string; enabled: boolean; paused: boolean }>();

/**
 * Machine choice first, then the stat-stamped legacy preference in
 * desktop `ade-state.json`. Never blocks the Brain event loop with sync I/O
 * and avoids re-parsing JSON when the file's inode/mtime/size has not changed.
 *
 * A machine with no desktop data at all (a headless box) or no file yet has
 * the product default, on (`DEFAULT_AUTO_UPDATE_PREFERENCES`); the quiet,
 * halt, revocation and database checks still guard every install. A file that
 * cannot be read or parsed stays off, and a saved `false` is the person's.
 */
export async function readDesktopAutomaticInstallEnabled(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  let machineChoice: boolean | undefined;
  try {
    const machine = brainOwnedAppSettings(resolveMachineAdeLayout(env, platform).adeDir);
    machineChoice = (await machine.readUpdatesPreferences()).automaticInstall;
    if (machineChoice === false) return false;
  } catch {
    // Do not include the parser's excerpt of a private download path in diagnostics.
    sendSentryLog("warn", "auto_update.machine_settings_unreadable", { area: "auto_update" });
    return false;
  }
  const statePath = resolveDesktopGlobalStatePath(env, platform);
  if (!statePath) {
    return machineChoice ?? (isMachineHomeWithoutDesktopState(env, platform) && DEFAULT_AUTO_UPDATE_PREFERENCES.automaticInstall);
  }
  // A rollback pause is a safety gate, independent of the saved preference.
  try {
    const stamp = await fileStampAsync(statePath);
    const cached = automaticInstallStampCache.get(statePath);
    if (cached && cached.stamp === stamp) return !cached.paused && (machineChoice ?? cached.enabled);
    const raw = stamp === "missing" ? null : await readTextIfExists(statePath);
    if (raw === null) {
      automaticInstallStampCache.delete(statePath);
      return machineChoice ?? DEFAULT_AUTO_UPDATE_PREFERENCES.automaticInstall;
    }
    const parsed = JSON.parse(raw) as { autoUpdatePreferences?: { automaticInstall?: unknown }; wentBackFrom?: { pausedAutomaticInstall?: unknown } };
    const paused = parsed?.wentBackFrom?.pausedAutomaticInstall === true;
    const saved = parsed?.autoUpdatePreferences?.automaticInstall;
    const enabled = typeof saved === "boolean" ? saved : DEFAULT_AUTO_UPDATE_PREFERENCES.automaticInstall;
    automaticInstallStampCache.set(statePath, { stamp, enabled, paused });
    return !paused && (machineChoice ?? enabled);
  } catch {
    return false;
  }
}

/**
 * The desktop's launch steps for the automatic-install preference
 * (`reconcileAutoUpdatePreferences`), for a machine whose desktop does not run:
 * one that saved the legacy `automaticInstall: false` kept it forever. A strict
 * read-modify-write: an unreadable or corrupt file is never rewritten. Sync file
 * calls on one small file (the caller gates it). False when it should be tried
 * again (a locked or unreadable file).
 */
export function reconcileHeadlessAutoUpdatePreferences(args: {
  currentVersion: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  logger?: BrainQuietAutoUpdaterDeps["logger"];
}): boolean {
  const statePath = resolveDesktopGlobalStatePath(args.env ?? process.env, args.platform ?? process.platform);
  if (!statePath) return true;
  try {
    const live = readGlobalStateForUpdate(statePath);
    const result = reconcileAutoUpdatePreferences(live, args.currentVersion);
    if (result.state === live) return true;
    writeGlobalStateStrict(statePath, result.state);
    if (result.wentBackCleared) {
      args.logger?.info("brainQuietAutoUpdate.went_back_cleared", { ...result.wentBackCleared, currentVersion: args.currentVersion });
    }
    if (result.defaultOnMigrated) {
      args.logger?.info("brainQuietAutoUpdate.default_on_migrated", { ...result.defaultOnMigrated });
    }
    return true;
  } catch (error) {
    args.logger?.warn("brainQuietAutoUpdate.default_on_migration_failed", {
      error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
    });
    return false;
  }
}


export function createBrainQuietAutoUpdater(deps: BrainQuietAutoUpdaterDeps): BrainQuietAutoUpdater {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? os.arch();
  const nowMs = deps.nowMs ?? (() => Date.now());
  const initialDelayMs = deps.initialDelayMs ?? DEFAULT_BRAIN_AUTO_UPDATE_INITIAL_DELAY_MS;
  const intervalMs = deps.intervalMs ?? DEFAULT_BRAIN_AUTO_UPDATE_INTERVAL_MS;
  const quietGraceMs = deps.quietGraceMs ?? DEFAULT_BRAIN_QUIET_GRACE_MS;
  const remoteInteractionWindowMs = deps.remoteInteractionWindowMs ?? DEFAULT_BRAIN_REMOTE_INTERACTION_WINDOW_MS;
  const scheduledWorkLeadMs = deps.scheduledWorkLeadMs ?? DEFAULT_BRAIN_SCHEDULED_WORK_LEAD_MS;
  const platformSlug = trafficCopPlatformSlug(platform, arch);

  let stopped = false;
  let inFlight: Promise<BrainQuietAutoUpdateOutcome> | null = null;
  let initialTimer: ReturnType<typeof setTimeout> | null = null;
  let periodicTimer: ReturnType<typeof setInterval> | null = null;
  let quietRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let quietFirstSeen: { version: string; atMs: number } | null = null;
  let preferencesReconciled = false;
  let reportedStartupStatus = false;

  const emitAnalytics = (
    outcome: "completed" | "failed" | "skipped_compat" | "skipped_halted" | "skipped_revoked",
    dedupeSuffix?: string,
  ): void => {
    deps.captureAnalytics?.({
      event: "ade_feature_used",
      surface: "cli",
      properties: {
        feature: "updates",
        action: "brain_quiet_auto_update",
        outcome,
        mode: "automatic",
      },
      dedupeKey: dedupeSuffix
        ? `updates:brain_quiet_auto_update:${outcome}:${dedupeSuffix}`
        : `updates:brain_quiet_auto_update:${outcome}`,
      minimumIntervalMs: QUIET_UPDATE_ANALYTICS_DEDUPE_MS,
    });
  };

  const clearQuietRetryTimer = (): void => {
    if (!quietRetryTimer) return;
    clearTimeout(quietRetryTimer);
    quietRetryTimer = null;
  };

  const isDesktopOpen = async (): Promise<boolean> => {
    if (deps.isDesktopAppOpen) return await deps.isDesktopAppOpen();
    try {
      const socketPath = env.ADE_DESKTOP_BRIDGE_SOCKET_PATH?.trim()
        || resolveReachableMachineDesktopBridgeSocketPath(env, platform);
      const status = await readDesktopAppUpdateStatus({ socketPath });
      return status.state === "ok" || status.state === "unavailable";
    } catch {
      return false;
    }
  };

  const isMachineQuietNow = async (): Promise<{ quiet: boolean; reason?: string }> => {
    try {
      const activity = await deps.readActivity();
      if (!activity.idle) return { quiet: false, reason: "runtime_busy" };
      const now = nowMs();
      if (
        typeof activity.lastRemoteInteractionAtMs === "number"
        && Number.isFinite(activity.lastRemoteInteractionAtMs)
        && now - activity.lastRemoteInteractionAtMs < remoteInteractionWindowMs
      ) {
        return { quiet: false, reason: "recent_remote_interaction" };
      }
      if (
        typeof activity.nextScheduledWakeAtMs === "number"
        && Number.isFinite(activity.nextScheduledWakeAtMs)
        && activity.nextScheduledWakeAtMs - now < scheduledWorkLeadMs
      ) {
        return { quiet: false, reason: "scheduled_work_imminent" };
      }
      return { quiet: true };
    } catch (error) {
      deps.logger?.warn("brainQuietAutoUpdate.activity_probe_failed", {
        error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
      });
      return { quiet: false, reason: "activity_probe_failed" };
    }
  };

  const reconcileDetachedStatusOnce = async (): Promise<void> => {
    if (reportedStartupStatus) return;
    reportedStartupStatus = true;
    try {
      const status = deps.readUpdateStatus
        ? deps.readUpdateStatus()
        : (await import("../../commands/brainUpdate")).readBrainUpdateStatus(env);
      if (!status || !status.version) return;
      if (status.state === "completed" && compareUpdateVersions(status.version, deps.currentVersion) === 0) {
        emitAnalytics("completed", deps.currentVersion);
      }
    } catch {
      // Best-effort status read.
    }
  };

  const fetchPolicyAndEffectiveTrack = async (): Promise<{
    policy: TrafficCopUpdatePolicy | null;
    auth: TrafficCopAuthContext | null;
    baseUrl: string | null;
    effectiveTrack: UpdateTrack;
    crossTrackPendingPersist: boolean;
  }> => {
    const runningTrack = updateTrackOfVersion(deps.currentVersion);
    const localSelected = resolveSelectedUpdateTrack(deps.currentVersion, env);
    let baseUrl: string | null = null;
    try {
      baseUrl = normalizeTrafficCopBaseUrl(deps.trafficCopBaseUrl?.());
    } catch {
      baseUrl = null;
    }
    let auth: TrafficCopAuthContext | null = null;
    if (deps.getTrafficCopAuth) {
      auth = await deps.getTrafficCopAuth().catch(() => null);
    }
    if (!baseUrl || !auth?.accessToken) {
      return { policy: null, auth, baseUrl, effectiveTrack: localSelected, crossTrackPendingPersist: false };
    }
    try {
      const policy = await (deps.fetchTrafficCopPolicyImpl ?? fetchTrafficCopPolicy)({
        baseUrl,
        accessToken: auth.accessToken,
        machineKey: auth.machineKey,
        platform: platformSlug,
      });
      if (policy.installTiming) {
        // Saved, so this computer keeps the account's choice offline and its app starts with it.
        // The go-back pause is another record and still holds.
        try {
          brainOwnedAppSettings(resolveMachineAdeLayout(env, platform).adeDir).setInstallTiming(policy.installTiming);
        } catch (error) {
          deps.logger?.warn("brainQuietAutoUpdate.install_timing_save_failed", {
            error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
          });
        }
      }
      if (policy.trackSource !== "account") {
        return { policy, auth, baseUrl, effectiveTrack: localSelected, crossTrackPendingPersist: false };
      }
      const saved = readSavedUpdateTrack(env);
      if (policy.track === runningTrack) {
        // Safe to clear any stale saved cross-track choice when account returns to runningTrack.
        if (saved?.track !== policy.track || saved?.pendingSwitchFrom != null) {
          writeSavedUpdateTrack(policy.track, env);
        }
        return { policy, auth, baseUrl, effectiveTrack: policy.track, crossTrackPendingPersist: false };
      }
      // Cross-track switch: keep in memory until we verify compat & actually apply
      // so we never leave an unlanded cross-track choice in `update-track.json`.
      const check = await (deps.checkTrackSwitchImpl ?? checkTrackSwitch)({
        target: policy.track,
        runningVersion: deps.currentVersion,
        deps: { trafficCopBaseUrl: baseUrl, trafficCopAuth: auth },
        logger: deps.logger,
      });
      if (!check.allowed) {
        deps.logger?.info("brainQuietAutoUpdate.account_track_compat_hold", {
          target: policy.track,
          runningTrack,
          reason: scrubFreeTextThenCut(check.reason, 200),
        });
        return { policy, auth, baseUrl, effectiveTrack: runningTrack, crossTrackPendingPersist: false };
      }
      return { policy, auth, baseUrl, effectiveTrack: policy.track, crossTrackPendingPersist: true };
    } catch (error) {
      deps.logger?.warn("brainQuietAutoUpdate.policy_fetch_failed", {
        error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
      });
      const transportKind = classifyRemoteUpdateTransportFailure(error, baseUrl);
      if (transportKind) {
        sendSentryLog("warn", "auto_update.remote_transport_failure", {
          area: "auto_update",
          step: "brain_quiet_policy_fetch",
          kind: transportKind,
          code: describeFetchTransportFailure(error) ?? transportKind,
        });
      } else {
        captureError(error, {
          handled: true,
          level: "warning",
          tags: { area: "auto_update", step: "brain_quiet_policy_fetch" },
          fingerprint: ["auto_update", "brain_quiet_policy_fetch_failed"],
        });
      }
      return { policy: null, auth, baseUrl, effectiveTrack: localSelected, crossTrackPendingPersist: false };
    }
  };

  const resolveCandidateManifest = async (args: {
    track: UpdateTrack;
    baseUrl: string | null;
    auth: TrafficCopAuthContext | null;
  }): Promise<
    | { kind: "ok"; manifest: ReleaseManifest }
    | { kind: "blocked"; reason: "halted" | "revoked" }
    | { kind: "none" }
  > => {
    try {
      const resolved = await resolveTrackManifestWithTrafficCopFallback({
        track: args.track,
        trafficCopBaseUrl: args.baseUrl,
        trafficCopAuth: args.auth,
        fetchTrafficCopManifest: deps.fetchTrafficCopManifestImpl ?? fetchTrafficCopFeedManifestJson,
        fetchGithubManifest: deps.fetchGithubManifestImpl ?? fetchReleaseManifestJson,
        onTrafficCopFallback: (error) => {
          deps.logger?.warn("brainQuietAutoUpdate.traffic_cop_fallback", {
            track: args.track,
            error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
          });
          const transportKind = classifyRemoteUpdateTransportFailure(error, args.baseUrl);
          if (transportKind) {
            sendSentryLog("warn", "auto_update.remote_transport_failure", {
              area: "auto_update",
              step: "brain_quiet_traffic_cop_fallback",
              kind: transportKind,
              code: describeFetchTransportFailure(error) ?? transportKind,
            });
          } else {
            captureError(error, {
              handled: true,
              level: "warning",
              tags: { area: "auto_update", step: "brain_quiet_traffic_cop_fallback" },
              fingerprint: ["auto_update", "brain_quiet_traffic_cop_fallback"],
            });
          }
        },
      });
      if (resolved.kind === "halted") return { kind: "blocked", reason: "halted" };
      if (resolved.kind === "revoked") return { kind: "blocked", reason: "revoked" };
      if (resolved.kind === "ok") return { kind: "ok", manifest: resolved.manifest };
      return { kind: "none" };
    } catch {
      return { kind: "none" };
    }
  };

  /**
   * Requires genuine quietness across two consecutive observations separated
   * by `quietGraceMs`. Null means "quiet long enough: go ahead".
   */
  const gateOnQuiet = async (version: string): Promise<BrainQuietAutoUpdateOutcome | null> => {
    const quietCheck = await isMachineQuietNow();
    if (!quietCheck.quiet) {
      quietFirstSeen = null;
      return { status: "skipped", reason: quietCheck.reason ?? "busy" };
    }
    const now = nowMs();
    if (!quietFirstSeen || compareUpdateVersions(quietFirstSeen.version, version) !== 0) {
      quietFirstSeen = { version, atMs: now };
      if (!stopped && quietGraceMs > 0) {
        clearQuietRetryTimer();
        quietRetryTimer = setTimeout(() => {
          quietRetryTimer = null;
          if (!stopped) void checkNow();
        }, quietGraceMs + 1_000);
        quietRetryTimer.unref?.();
      }
      return { status: "waiting_quiet", version };
    }
    if (now - quietFirstSeen.atMs < quietGraceMs) {
      return { status: "waiting_quiet", version };
    }
    return null;
  };

  const fastLayer = deps.fastLayer === undefined
    ? createDefaultBrainFastLayerDeps({ currentVersion: deps.currentVersion, env, platform, captureAnalytics: deps.captureAnalytics, logger: deps.logger })
    : deps.fastLayer;

  /**
   * Fast-layer path. Returns an outcome when it handled this check, or null to
   * continue with the full closed-app update.
   */
  const tryFastLayer = async (args: {
    auth: TrafficCopAuthContext | null;
    baseUrl: string | null;
    track: UpdateTrack;
    policy: TrafficCopUpdatePolicy | null;
  }): Promise<BrainQuietAutoUpdateOutcome | null> => {
    if (!fastLayer || !isFastLayerSupportedPlatform(platform)) return null;
    let outcome: FastLayerCheckOutcome;
    try {
      outcome = await fastLayer.checkAndStage({
        auth: args.auth,
        baseUrl: args.baseUrl,
        track: args.track,
        revokedVersions: revokedVersionsForPlatform(args.policy?.revokedVersions ?? [], platformSlug),
      });
    } catch (error) {
      deps.logger?.warn("brainQuietAutoUpdate.fast_layer_check_failed", {
        error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
      });
      return null;
    }
    if (outcome.kind === "running_layer_reverted") {
      // The quarantined layer stops at the next start; restart now only when quiet.
      if (!outcome.components.includes("brain")) return { status: "skipped", reason: "layer_reverted" };
      const quiet = await isMachineQuietNow();
      if (!quiet.quiet || stopped || await isDesktopOpen()) return { status: "skipped", reason: "layer_reverted" };
      deps.logger?.warn("brainQuietAutoUpdate.layer_reverted_restart", { reason: outcome.reason });
      await fastLayer.restartBrain();
      return { status: "skipped", reason: "layer_reverted" };
    }
    if (outcome.kind !== "staged") return null;
    const staged = outcome.staged;
    const quietGate = await gateOnQuiet(staged.version);
    if (quietGate) return quietGate.status === "waiting_quiet" ? { status: "waiting_quiet", version: staged.version } : quietGate;
    if (stopped) return { status: "skipped", reason: "stopped" };
    if (await isDesktopOpen()) {
      quietFirstSeen = null;
      return { status: "skipped", reason: "desktop_app_opened" };
    }
    const activated = fastLayer.activate(staged);
    quietFirstSeen = null;
    if (!activated.ok) {
      deps.logger?.warn("brainQuietAutoUpdate.fast_layer_activate_failed", { version: staged.version, reason: activated.reason });
      // Activation never half-applies; the full closed-app update takes over.
      return null;
    }
    deps.logger?.info("brainQuietAutoUpdate.fast_layer_applied", {
      version: staged.version,
      kind: staged.kind,
      downloadBytes: staged.downloadBytes,
    });
    emitAnalytics("completed", staged.version);
    if (staged.brainLayerId) {
      // Restart onto the Brain layer last: launchd or the Windows supervisor replaces this process.
      const restarted = await fastLayer.restartBrain();
      if (!restarted.ok) {
        captureLayerFailure("layer_apply_failed", "cli", "brain_kickstart_failed", {}, platform);
        deps.logger?.warn("brainQuietAutoUpdate.fast_layer_restart_failed", { error: restarted.error ?? null });
        return { status: "failed", version: staged.version, reason: "brain_kickstart_failed" };
      }
    }
    return { status: "applied", version: staged.version };
  };

  const runCheck = async (): Promise<BrainQuietAutoUpdateOutcome> => {
    if (stopped) return { status: "skipped", reason: "stopped" };
    if (!isBrainQuietAutoUpdateEligible(deps.currentVersion, env)) {
      return { status: "skipped", reason: "ineligible_build" };
    }

    // Linux `.deb` installs are manual-only and must never diverge via standalone update.
    const installMode = (deps.readUpdateInstallMode ?? readDesktopUpdateInstallMode)();
    if (installMode.updateInstallMode === "manual_download") {
      quietFirstSeen = null;
      return { status: "skipped", reason: "manual_install_only" };
    }

    // When Desktop is open, Desktop's autoUpdateService owns policy sync and
    // updates exclusively — return before touching policy or `update-track.json`.
    if (await isDesktopOpen()) {
      quietFirstSeen = null;
      return { status: "skipped", reason: "desktop_app_open" };
    }

    // The desktop's own launch steps for the preference, once per Brain (again after a failure), while it
    // is closed (checked just above: the desktop, which owns the file, is not running).
    if (!preferencesReconciled) {
      preferencesReconciled = reconcileHeadlessAutoUpdatePreferences({ currentVersion: deps.currentVersion, env, platform, logger: deps.logger });
    }

    await reconcileDetachedStatusOnce();

    const { policy, auth, baseUrl, effectiveTrack, crossTrackPendingPersist } =
      await fetchPolicyAndEffectiveTrack();

    if (policy?.installTiming === "manual") {
      quietFirstSeen = null;
      return { status: "skipped", reason: "automatic_install_disabled" };
    }

    const automaticInstall = deps.readAutomaticInstallEnabled
      ? await deps.readAutomaticInstallEnabled()
      : await readDesktopAutomaticInstallEnabled(env, platform);
    if (!automaticInstall) {
      quietFirstSeen = null;
      return { status: "skipped", reason: "automatic_install_disabled" };
    }

    const selectedTrack = effectiveTrack;
    const runningTrack = updateTrackOfVersion(deps.currentVersion);
    if (policy) {
      const activeHalt = policy.halts[selectedTrack] ?? { halted: policy.halted, reason: policy.haltReason };
      if (activeHalt.halted) {
        quietFirstSeen = null;
        emitAnalytics("skipped_halted");
        deps.logger?.info("brainQuietAutoUpdate.paused_halted", { track: selectedTrack, reason: activeHalt.reason });
        return { status: "skipped", reason: "rollout_halted" };
      }
    }

    // A cross-track switch is always a full update; a same-track signed layer is not.
    if (selectedTrack === runningTrack) {
      const fastOutcome = await tryFastLayer({ auth, baseUrl, track: selectedTrack, policy });
      if (fastOutcome) return fastOutcome;
    }

    const candidate = await resolveCandidateManifest({ track: selectedTrack, baseUrl, auth });
    if (candidate.kind === "blocked") {
      quietFirstSeen = null;
      emitAnalytics(candidate.reason === "halted" ? "skipped_halted" : "skipped_revoked");
      deps.logger?.info("brainQuietAutoUpdate.blocked", { track: selectedTrack, reason: candidate.reason });
      return { status: "skipped", reason: candidate.reason };
    }
    if (candidate.kind === "none") {
      quietFirstSeen = null;
      return { status: "skipped", reason: "no_candidate" };
    }

    const manifest = candidate.manifest;
    const sameTrack = selectedTrack === runningTrack;
    const isUpdate = sameTrack
      ? compareUpdateVersions(manifest.version, deps.currentVersion) > 0
      : compareUpdateVersions(manifest.version, deps.currentVersion) !== 0;
    if (!isUpdate) {
      quietFirstSeen = null;
      return { status: "skipped", reason: "up_to_date" };
    }

    if (policy && findRevokedReleaseInPolicy(policy.revokedVersions, manifest.version, platformSlug)) {
      quietFirstSeen = null;
      emitAnalytics("skipped_revoked");
      deps.logger?.info("brainQuietAutoUpdate.revoked_version_skipped", { version: manifest.version });
      return { status: "skipped", reason: "release_revoked" };
    }

    try {
      if (findDeniedUpdateVersion(manifest.version, env, platform)) {
        quietFirstSeen = null;
        return { status: "skipped", reason: "version_skipped_in_policy" };
      }
    } catch (error) {
      quietFirstSeen = null;
      deps.logger?.warn("brainQuietAutoUpdate.policy_unreadable", {
        error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
      });
      return { status: "skipped", reason: "policy_unreadable" };
    }

    // Owner Decision #3: database-change updates are NEVER silent.
    if (manifest.dbCompat == null || manifest.dbCompat !== DB_COMPAT_LEVEL) {
      quietFirstSeen = null;
      emitAnalytics("skipped_compat");
      deps.logger?.info("brainQuietAutoUpdate.skipped_db_compat_change", {
        version: manifest.version,
        targetDbCompat: manifest.dbCompat ?? null,
        runningDbCompat: DB_COMPAT_LEVEL,
      });
      return { status: "skipped", reason: "db_compat_changed" };
    }

    // Re-verify Desktop is still closed before probing activity.
    if (await isDesktopOpen()) {
      quietFirstSeen = null;
      return { status: "skipped", reason: "desktop_app_opened" };
    }

    const quietGate = await gateOnQuiet(manifest.version);
    if (quietGate) return quietGate;

    // Re-check quietness AND desktop-closed right before the detached helper
    // stops the Brain service (downloads can take minutes, during which a user
    // could open Desktop or start a remote turn).
    const canApplyStaged = async (): Promise<{ allowed: boolean; reason?: string }> => {
      if (stopped) return { allowed: false, reason: "stopped" };
      if (await isDesktopOpen()) return { allowed: false, reason: "desktop_app_opened" };
      const postDownloadQuiet = await isMachineQuietNow();
      return postDownloadQuiet.quiet
        ? { allowed: true }
        : { allowed: false, reason: postDownloadQuiet.reason ?? "busy_after_download" };
    };

    deps.logger?.info("brainQuietAutoUpdate.applying", {
      fromVersion: deps.currentVersion,
      toVersion: manifest.version,
      track: selectedTrack,
    });
    try {
      const apply = deps.applyUpdate ?? (async (tag: string, applyOpts?: { canApplyStaged?: typeof canApplyStaged }) => {
        const { runBrainUpdateCommand } = await import("../../commands/brainUpdate");
        const result = await runBrainUpdateCommand(["--version", tag], {
          currentVersion: deps.currentVersion,
          env,
          platform,
          arch,
          canApplyStaged: applyOpts?.canApplyStaged,
        });
        return {
          ok: result.ok === true,
          detached: result.detached === true,
          deferred: result.deferred === true,
          reason: typeof result.reason === "string" ? result.reason : undefined,
          message: typeof result.message === "string" ? result.message : undefined,
        };
      });
      const result = await apply(manifest.tag, { canApplyStaged });
      quietFirstSeen = null;
      if (result.deferred) {
        deps.logger?.info("brainQuietAutoUpdate.deferred_after_download", {
          version: manifest.version,
          reason: result.reason ?? "busy_after_download",
        });
        return { status: "skipped", reason: result.reason ?? "busy_after_download" };
      }
      if (!result.ok) {
        const reason = scrubFreeTextThenCut(result.message ?? "apply_returned_false", 200);
        deps.logger?.warn("brainQuietAutoUpdate.apply_failed", { version: manifest.version, reason });
        captureError(new Error(`Brain quiet auto-update failed: ${reason}`), {
          handled: true,
          level: "warning",
          tags: { area: "auto_update", step: "brain_quiet_auto_update" },
          fingerprint: ["auto_update", "brain_quiet_auto_update_failed"],
        });
        emitAnalytics("failed");
        return { status: "failed", version: manifest.version, reason };
      }
      // Persist the cross-track account choice only once the switch update was
      // actually staged/applied.
      if (crossTrackPendingPersist) {
        try {
          writeSavedUpdateTrack(selectedTrack, env);
        } catch (error) {
          deps.logger?.warn("brainQuietAutoUpdate.track_save_failed", {
            track: selectedTrack,
            error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
          });
        }
      }
      if (result.detached) {
        // Detached helper has not finished installing or passed post-restart
        // health checks yet; the restarted Brain emits `completed` once healthy.
        deps.logger?.info("brainQuietAutoUpdate.staged_for_detached_apply", { version: manifest.version });
        return { status: "staged", version: manifest.version };
      }
      deps.logger?.info("brainQuietAutoUpdate.applied", { version: manifest.version });
      emitAnalytics("completed", manifest.version);
      return { status: "applied", version: manifest.version };
    } catch (error) {
      quietFirstSeen = null;
      const message = error instanceof Error ? error.message : String(error);
      const reason = scrubFreeTextThenCut(message, 200);
      deps.logger?.warn("brainQuietAutoUpdate.apply_threw", { version: manifest.version, error: reason });
      const transportKind = classifyRemoteUpdateTransportFailure(error, null);
      if (transportKind) {
        sendSentryLog("warn", "auto_update.remote_transport_failure", {
          area: "auto_update",
          step: "brain_quiet_auto_update",
          kind: transportKind,
          code: describeFetchTransportFailure(error) ?? transportKind,
        });
      } else {
        captureError(error, {
          handled: true,
          level: "warning",
          tags: { area: "auto_update", step: "brain_quiet_auto_update" },
          fingerprint: ["auto_update", "brain_quiet_auto_update_threw", quietUpdateFailureCause(error, message)],
        });
      }
      emitAnalytics("failed");
      return { status: "failed", version: manifest.version, reason };
    }
  };

  const checkNow = (): Promise<BrainQuietAutoUpdateOutcome> => {
    if (inFlight) return inFlight;
    inFlight = runCheck().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  return {
    start(): void {
      if (stopped || initialTimer || periodicTimer) return;
      if (!isBrainQuietAutoUpdateEligible(deps.currentVersion, env)) return;
      initialTimer = setTimeout(() => {
        initialTimer = null;
        if (!stopped) void checkNow();
      }, initialDelayMs);
      initialTimer.unref?.();
      periodicTimer = setInterval(() => {
        if (!stopped) void checkNow();
      }, intervalMs);
      periodicTimer.unref?.();
    },
    stop(): void {
      stopped = true;
      if (initialTimer) clearTimeout(initialTimer);
      if (periodicTimer) clearInterval(periodicTimer);
      clearQuietRetryTimer();
      initialTimer = null;
      periodicTimer = null;
    },
    checkNow,
  };
}
