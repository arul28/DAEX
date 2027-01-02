import { reportDesktopFailure } from "../../../shared/desktopOperationFailure";
import fs from "node:fs";
import path from "node:path";
import { app } from "electron";
import {
  attachBackgroundDebInstall,
  attachBackgroundDebInstallIfDebUpdater,
  type DebUpdaterClass,
  type DebUpdaterInternals,
} from "./debBackgroundInstall";
import type { AppUpdater, UpdateInfo } from "electron-updater";
import {
  DEFAULT_AUTO_UPDATE_PREFERENCES,
  isFastLayerUpdateKind,
  isPendingInstallHandoffStep,
  type PendingInstallHandoffStep,
  type AutoUpdateErrorDetails,
  type AutoUpdateErrorKind,
  type AutoUpdateInstallAbortReason,
  type AutoUpdatePhase,
  type AutoUpdatePreferences,
  type AutoUpdatePreferencesPatch,
  type AutoUpdateSnapshot,
  type AutoUpdateSwitches,
  type RecentlyInstalledUpdate,
  type RuntimeActivityCounts,
  type UpdateInstallTiming,
  type UpdateInterruptedChat,
  type UpdateTransactionResult,
  type UpdateTransactionStepId,
  type UpdateWaitingFor,
} from "../../../shared/types";
import {
  installTimingFromPatch,
  installTimingFromSwitches,
} from "../../../shared/updateInstallTiming";
import type { Logger } from "../logging/logger";
import type { ProductAnalyticsService } from "../analytics/productAnalyticsService";
import { brainOwnedAppSettings, updateOverrides } from "../settings/brainOwnedAppSettings";
import { readGlobalState, readGlobalStateForUpdate, writeGlobalState, writeGlobalStateStrict, type GlobalState } from "../state/globalState";
import { clearPassedWentBack, migrateAutoUpdateDefaultOn } from "./autoUpdateDefaultOn";
import {
  classifyUpdateError,
  downloadedUpdateArchivePresent,
  estimateUpdateRequiredBytes,
  exceedsMacUpdateArtifactLimit,
  finitePositive,
  isNonemptyUpdateFile,
  isStaleHandoffError,
  MAC_UPDATE_ARTIFACT_MAX_BYTES,
  MAC_UPDATE_ARTIFACT_TOO_LARGE_MESSAGE,
  readDiskSpace,
  updateDownloadBytes,
  updaterPendingBytes,
  type DiskSpaceInfo,
} from "./autoUpdateErrors";
import {
  buildGithubReleaseUrl,
  buildReleaseNotesUrl,
  compareUpdateVersions,
  DEFAULT_RELEASE_NOTES_BASE_URL,
  DEFAULT_RELEASE_REPOSITORY,
} from "./autoUpdateVersions";
import {
  buildUpdateFeedProbeUrl,
  canReplaceUpdaterNetSession,
  describeChromiumNet,
  isChromiumNetError,
  probeUpdateFeed,
  replaceUpdaterNetSession,
  switchUpdaterToNodeTransport,
} from "./updaterNetRecovery";
import { startDownloadStallWatchdog, type DownloadStallWatchdog } from "./downloadStallWatchdog";
import { updateTrackOfVersion, type UpdateTrack } from "../../../shared/updateTrack";
import {
  buildTrafficCopHeaders,
  classifyTrafficCopFeedError,
  fetchTrafficCopPolicy,
  findRevokedReleaseInPolicy,
  revokedVersionsForPlatform,
  TRAFFIC_COP_APP_ID,
  trafficCopPlatformSlug,
  type TrafficCopAuthContext,
  type TrafficCopRevokedRelease,
  type TrafficCopUpdatePolicy,
} from "../../../shared/trafficCopClient";
import { scrubFreeTextThenCut } from "../../../shared/sentry/scrub";
import { createTrackFeedPolicy } from "./updateTrackFeed";
import type { LatestByTrackReader } from "../../../shared/latestByTrack";
import type { UpdateTrackSwitchResult } from "../../../shared/types";
import { InstallOnQuitDeferredError } from "./installOnQuit";
import {
  classifyRemoteUpdateTransportFailure,
  describeFetchTransportFailure,
} from "../../../shared/fetchTransportFailure";
import { captureError, sendSentryLog, setSentryUpdateRingResolver } from "../../../shared/sentry/capture";
import {
  createRecentInteractionBlocker,
  createTrueIdleGate,
  createUpcomingScheduleBlocker,
  GATE_RESET_BLOCKER_ID,
  OS_INPUT_ACTIVE_BLOCKER_ID,
  SUSPENDED_BLOCKER_ID,
  type IdleBlocker,
  type PowerSuspendResumeSource,
  type TrueIdleEvaluation,
} from "./trueIdleGate";
import { updateBlockCause } from "../../../shared/updateBlock";
import { RUNTIME_SERVICE_INSTALL_LOCK_WAIT_MS } from "../../../../../ade-cli/src/serviceManager/runtimeServiceBudgets";
import { BRAND } from "../../../shared/brand";
import { snapshotKindForLayer, type FastLayerCheckOutcome } from "./fastLayerUpdate";
import type { LayerComponent } from "../shared/layers/types";
import {
  restoreFastLayerPendingInstall,
  writeFastLayerPendingInstall,
  writeRendererLayerInstalledRecord,
  type FastLayerPendingSnapshot,
} from "./fastLayerInstallRecord";
import type { StagedLayerRelease } from "../shared/layers/layerApplier";

const DEFAULT_INSTALL_WATCHDOG_MS = 30_000;
/**
 * The prepare limit for a Windows install. Prepare removes the brain's
 * service there: it may wait the whole install lock, then runs several
 * PowerShell calls in a row, so it gets the lock wait twice over. The app
 * passes this; the service's own default stays the install watchdog.
 */
export const WINDOWS_PREPARE_WATCHDOG_MS = 2 * RUNTIME_SERVICE_INSTALL_LOCK_WAIT_MS;
// A download that received nothing for this long is cancelled, and the next
// check starts over (see downloadStallWatchdog.ts). Left alone, it would stay
// pending and every later check would wait on it until ADE restarts.
const DEFAULT_DOWNLOAD_STALL_MS = 2 * 60_000;
const DEFAULT_DOWNLOAD_STALL_POLL_MS = 15_000;
const DOWNLOAD_STALLED_MESSAGE =
  `The update download stopped receiving data, so ${BRAND.NAME} cancelled it. ${BRAND.NAME} tries again on the next check.`;
// Warn only, never fatal. Squirrel.Mac needs roughly this long just to expand
// and code-sign verify the archive, so killing here loses a coin flip against a
// healthy install — which is exactly the bug this replaced.
const DEFAULT_QUIT_STAGING_SLOW_WARN_MS = 10_000;
// Hard bound while the OS installer may still be staging. Only a genuinely
// wedged handoff should reach this. macOS only: it is long because Squirrel.Mac
// stages in-process and signals when it is done.
const DEFAULT_QUIT_HARD_DEADLINE_MS = 5 * 60_000;
// Everywhere else the installer is an external process (NSIS, AppImage) that
// never emits the staging signal, so the long bound would just hang the app in
// "installing" for five minutes. Nothing stages in-process there, so a short
// bound is correct — and still far more generous than the 10s that broke macOS.
const DEFAULT_QUIT_HARD_DEADLINE_NO_STAGING_MS = 60_000;
// The quit deadlines count awake time only. A plain timer also counts time the
// computer sleeps (macOS timers run on a clock that keeps going in sleep), so a
// lid closed during staging force-quit a healthy install the moment it woke and
// killed Squirrel mid-staging. The deadline checks every few seconds and counts
// at most one bounded step per check (a third of the bound, at least one check
// interval): the sleep between two checks adds no more.
const QUIT_DEADLINE_CHECK_MS = 5_000;
const QUIT_DEADLINE_MAX_STEP_MS = 3 * QUIT_DEADLINE_CHECK_MS;
// Once staging is done the installer is already running and about to replace
// the bundle, so a process that still has not exited is a real wedge and a
// short bound is safe again.
const DEFAULT_QUIT_POST_STAGING_DEADLINE_MS = 15_000;
const FAILED_INSTALL_CACHE_RESET_ATTEMPTS = 2;
const DEFAULT_AUTO_APPLY_IDLE_MS = 2 * 60_000;
const DEFAULT_AUTO_APPLY_COUNTDOWN_MS = 10_000;
/** Shorter cancelable countdown for a fast layer: it applies in a few seconds. */
const DEFAULT_FAST_LAYER_COUNTDOWN_MS = 5_000;
const DEFAULT_AUTO_APPLY_SUPPRESSION_MS = 4 * 60 * 60_000;
const DEFAULT_ACTIVITY_CHECK_MS = 5_000;
/** How often the checks look past a person at the keyboard for what else the update waits for. */
const WAIT_BEHIND_INPUT_MS = 15_000;
const DEFAULT_REMOTE_INTERACTION_WINDOW_MS = 3 * 60_000;
const DEFAULT_SCHEDULED_WORK_LEAD_MS = 3 * 60_000;
const AUTO_UPDATE_PREFERENCE_ANALYTICS_DEDUPE_MS = 24 * 60 * 60_000;
const UPDATE_TRANSACTION_ANALYTICS_DEDUPE_MS = 60 * 60_000;
const AUTO_APPLY_DEFERRED_ANALYTICS_DEDUPE_MS = 4 * 60 * 60_000;

type AutoApplyDeferOutcome =
  | "defer_os_active"
  | "defer_runtime_busy"
  | "defer_unsaved_editors"
  | "defer_voice_dictation"
  | "defer_recording"
  | "defer_music"
  | "defer_remote_interaction"
  | "defer_scheduled_work"
  | "defer_power_event"
  | "defer_safety_check";

function mapIdleBlockerToDeferOutcome(
  blockedBy: string | null | undefined,
  reason?: string,
): AutoApplyDeferOutcome {
  if (blockedBy === "os_input_active" || blockedBy === "recent_app_input") return "defer_os_active";
  if (blockedBy === "suspended") return "defer_power_event";
  if (blockedBy === "unsaved_editors") return "defer_unsaved_editors";
  if (blockedBy === "voice_dictation") return "defer_voice_dictation";
  if (blockedBy === "active_recordings") return "defer_recording";
  if (blockedBy === "music_playing") return "defer_music";
  if (blockedBy === "recent_remote_interaction" || reason === "recent_remote_interaction") {
    return "defer_remote_interaction";
  }
  if (blockedBy === "imminent_scheduled_work" || reason === "scheduled_work_imminent") {
    return "defer_scheduled_work";
  }
  if (blockedBy === "runtime_activity") return "defer_runtime_busy";
  return "defer_safety_check";
}
/**
 * Steps whose failure is a NEW product-level failure category: the app updated
 * but the background service did not follow. `swap` is excluded because the app
 * half already reports through `ade_update_install_did_not_land`.
 */
const UPDATE_TRANSACTION_ANALYTICS_STEPS = new Set<UpdateTransactionStepId>([
  "service", "restart", "health",
]);
/**
 * builder-util-runtime's `CancellationToken`. ADE never constructs one from its
 * own import: electron-updater tells a cancel apart from a failure with
 * `instanceof`, so the token has to come from electron-updater's copy, which
 * the check result carries.
 */
type CancellationTokenLike = {
  readonly cancelled: boolean;
  cancel: () => void;
};

type AutoUpdaterLike = {
  logger: AppUpdater["logger"];
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  disableDifferentialDownload?: boolean;
  /** electron-updater: take prereleases from the GitHub feed. */
  allowPrerelease?: boolean;
  /** electron-updater: accept an older version from the feed. */
  allowDowngrade?: boolean;
  /** electron-updater: extra HTTP headers (set ONLY around Traffic Cop check, cleared before download). */
  requestHeaders?: Record<string, string> | null;
  setFeedURL?: (
    options:
      | { provider: "github"; owner: string; repo: string }
      | { provider: "generic"; url: string },
  ) => void;
  checkForUpdates: () => Promise<unknown>;
  downloadUpdate?: (cancellationToken?: CancellationTokenLike) => Promise<unknown>;
  quitAndInstall: (isSilent?: boolean, isForceRunAfter?: boolean) => void;
  quitAndInstallCalled?: boolean;
  /**
   * Set on a Linux `DebUpdater` only (`attachBackgroundDebInstall`): installs
   * the downloaded .deb without blocking the main thread. The next
   * `quitAndInstall` then only relaunches and quits.
   */
  installDebInBackground?: () => Promise<void>;
  on: (event: string, listener: (...args: any[]) => void) => unknown;
  removeListener: (event: string, listener: (...args: any[]) => void) => unknown;
};

// Electron's own `autoUpdater`, i.e. the Squirrel.Mac binding that
// electron-updater's MacUpdater drives underneath. Its `update-downloaded`
// fires when the OS installer has finished staging the new bundle — the only
// in-process signal that the native handoff actually got somewhere.
type NativeUpdaterLike = {
  on: (event: string, listener: (...args: any[]) => void) => unknown;
  removeListener: (event: string, listener: (...args: any[]) => void) => unknown;
};

function resolveNativeUpdater(): NativeUpdaterLike | null {
  // Resolved through require, NOT a static import, and this is load-bearing:
  // tests mock "electron" as `{ app }`, and a static `import { autoUpdater }`
  // makes vitest throw "No 'autoUpdater' export is defined on the electron
  // mock" before any test body runs. A missing native updater must degrade to
  // "no staging signal", never to a crash.
  try {
    if (typeof require !== "function") return null;
    const electron = require("electron") as { autoUpdater?: NativeUpdaterLike };
    const candidate = electron?.autoUpdater;
    return typeof candidate?.on === "function" ? candidate : null;
  } catch {
    return null;
  }
}

/**
 * electron-updater starts the new AppImage with `child_process.spawn`, which
 * hands it every descriptor this app has open: the connections to the old
 * version's GPU, network and crash-reporter processes, and files inside the old
 * mount. Those processes then never see their app quit, and they keep the old,
 * already deleted AppImage mounted (about 290 MB) until ADE quits again.
 * bash closes every descriptor past stdio, then becomes the new AppImage.
 * (Electron's `app.relaunch` cannot do it: its relauncher is the old binary,
 * which runs from the old mount that goes away as this app exits.) The
 * AppImage's own launcher is a bash script, so bash is always there.
 */
const CLOSE_INHERITED_FILES_THEN_EXEC =
  'for fd in /proc/$$/fd/*; do fd=${fd##*/}; if [ "$fd" -gt 2 ]; then eval "exec $fd>&-"; fi; done 2>/dev/null; exec "$@"';

function relaunchAppImageWithoutInheritedFiles(updater: AutoUpdaterLike): void {
  if (process.platform !== "linux" || !process.env.APPIMAGE) return;
  const appImageUpdater = updater as AutoUpdaterLike & {
    spawnLog?: (command: string, args?: string[], env?: NodeJS.ProcessEnv) => Promise<boolean>;
  };
  const spawnLog = appImageUpdater.spawnLog?.bind(updater);
  if (!spawnLog) return;
  appImageUpdater.spawnLog = (command, args = [], env) =>
    spawnLog("/usr/bin/env", ["bash", "-c", CLOSE_INHERITED_FILES_THEN_EXEC, "bash", command, ...args], env);
}

/**
 * electron-updater's `autoUpdater`, loaded at its first real use.
 *
 * Requiring electron-updater, and the platform updater its `autoUpdater`
 * getter builds, ran on every launch before the first window, while the
 * first check waits seconds (`startupDelayMs`). Until the first real use, the
 * fields the service sets (`logger`, `autoDownload`, ...), the listeners it
 * adds or removes, and the feed it points the updater at (`setFeedURL`, which
 * the track policy calls at construction on every Beta build) are kept, and
 * replayed in the same order onto the real updater when it loads. Any other
 * use (a check, a download, a read of a field not set here, the net recovery
 * reading its executor) loads it first, so everything after the load talks to
 * the real updater as before.
 */
function lazyElectronAutoUpdater(
  logger?: Pick<Logger, "warn">,
  effectiveCurrentVersion?: string,
): AutoUpdaterLike {
  let real: AutoUpdaterLike | null = null;
  const written = new Map<PropertyKey, unknown>();
  const replay: Array<(updater: AutoUpdaterLike) => void> = [];
  const load = (): AutoUpdaterLike => {
    if (real) return real;
    // Resolved through require so the module stays external and loads here.
    const electronUpdater = require("electron-updater") as { autoUpdater: AppUpdater; DebUpdater?: DebUpdaterClass };
    const loaded = electronUpdater.autoUpdater as unknown as AutoUpdaterLike;
    // When running on a verified JS layer whose effective version is newer than
    // the immutable shell binary's `app.getVersion()`, align electron-updater's
    // `currentVersion` SemVer so it never re-offers the already-applied version.
    const trimmedEffective = effectiveCurrentVersion?.trim();
    const existingCurrent = electronUpdater.autoUpdater.currentVersion as unknown as
      | { version?: string; constructor: new (v: string) => unknown }
      | undefined;
    if (trimmedEffective && existingCurrent && existingCurrent.version !== trimmedEffective) {
      try {
        (electronUpdater.autoUpdater as unknown as { currentVersion: unknown }).currentVersion =
          new existingCurrent.constructor(trimmedEffective);
      } catch (error) {
        logger?.warn("autoUpdate.effective_version_override_failed", {
          message: formatErrorMessage(error),
        });
      }
    }
    relaunchAppImageWithoutInheritedFiles(loaded);
    const { DebUpdater } = electronUpdater;
    if (process.platform === "linux" && DebUpdater && loaded instanceof (DebUpdater as unknown as new () => object)) {
      attachBackgroundDebInstall(loaded as unknown as DebUpdaterInternals, DebUpdater);
    }
    real = loaded;
    for (const apply of replay.splice(0)) apply(loaded);
    written.clear();
    return loaded;
  };
  const read = (target: AutoUpdaterLike, key: PropertyKey): unknown => {
    const value: unknown = Reflect.get(target, key);
    return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
  };
  const kept = {
    on: (event: string, listener: (...args: any[]) => void): unknown => {
      if (real) return real.on(event, listener);
      replay.push((updater) => updater.on(event, listener));
      return proxy;
    },
    removeListener: (event: string, listener: (...args: any[]) => void): unknown => {
      if (real) return real.removeListener(event, listener);
      replay.push((updater) => updater.removeListener(event, listener));
      return proxy;
    },
    setFeedURL: (options: Parameters<NonNullable<AutoUpdaterLike["setFeedURL"]>>[0]): void => {
      if (real) {
        real.setFeedURL?.(options);
        return;
      }
      replay.push((updater) => {
        // Called at construction inside the service's own try/catch, which
        // logs a failure and keeps the packaged feed. Replayed here, the same
        // failure is logged the same way and does not stop the load.
        try {
          updater.setFeedURL?.(options);
        } catch (error) {
          logger?.warn("autoUpdate.feed_config_failed", {
            message: error instanceof Error ? error.message : String(error),
            deferred: true,
          });
        }
      });
    },
  };
  const proxy = new Proxy({} as AutoUpdaterLike, {
    get(_target, key) {
      if (real) return read(real, key);
      if (key === "on" || key === "removeListener" || key === "setFeedURL") return kept[key];
      if (written.has(key)) return written.get(key);
      return read(load(), key);
    },
    set(_target, key, value) {
      if (real) return Reflect.set(real, key, value);
      written.set(key, value);
      replay.push((updater) => {
        Reflect.set(updater, key, value);
      });
      return true;
    },
    has(_target, key) {
      return key in load();
    },
  });
  return proxy;
}

type CreateAutoUpdateServiceArgs = {
  logger: Logger;
  currentVersion: string;
  /** Immutable shell binary version (used for rollback `fromVersion` metadata when a JS layer is active). */
  shellVersion?: string;
  globalStatePath: string;
  updater?: AutoUpdaterLike;
  /**
   * Runs immediately before the native install handoff. `resumeChats` is the
   * user's install-dialog choice. Returning the chats it armed for post-restart
   * resume lets the service persist them alongside the pending install, so the
   * launch that lands the update can name what came back. With
   * `closeAfterInstall` (a quit installs it), throwing
   * `InstallOnQuitDeferredError` turns the install back into a plain quit.
   */
  beforeQuitAndInstall?: (
    resumeChats: boolean,
    options: { closeAfterInstall: boolean; automaticInstall?: boolean; requestedRemotely?: boolean },
  ) => void | Promise<UpdateInterruptedChat[] | void>;
  /** Asks this desktop's owned runtime child to shut down before the app quits. */
  stopOwnedRuntimeCooperatively?: (options?: { closeAdmission?: boolean }) => Promise<void>;
  rollbackQuitAndInstall?: (reason: string) => void | Promise<void>;
  /**
   * Runs right before the native installer takes over, so something can be on
   * screen while ADE is gone (a Windows install is silent). Returns a cancel
   * that runs when the install unwinds and ADE stays open.
   * `closeAfterInstall`: the person quit, and the relaunch closes again.
   */
  onInstallHandoff?: (args: {
    version: string;
    installerPath: string | null;
    closeAfterInstall: boolean;
  }) => (() => void) | null;
  /**
   * Non-blocking, fail-open hook run right before the native installer handoff
   * (e.g. staging the verified fallback payload and beginning external rescue
   * probation). Any rejection is logged and ignored so updates are never wedged.
   */
  onBeforeInstallHandoff?: (args: {
    currentVersion: string;
    targetVersion: string;
    downloadedFilePath: string | null;
    downloadedSha512Base64: string | null;
  }) => Promise<void> | void;
  /** Quits and reopens ADE, after the usual quit warnings. */
  /** Resolves true once the person agreed to restart; false when they kept ADE open. */
  relaunchApp?: () => Promise<boolean>;
  forceQuit?: (args: { blockedPhase: string; blockedMs: number }) => void;
  getRuntimeActivitySummary?: () => Promise<Partial<RuntimeActivityCounts> & {
    idle: boolean;
    lastRemoteInteractionAtMs?: number | null;
    nextScheduledWakeAtMs?: number | null;
  }>;
  /** Quiet window required after a remote phone/web interaction before auto-installing. */
  remoteInteractionWindowMs?: number;
  /** Lead window before an imminent scheduled job/Scout wake during which auto-install waits. */
  scheduledWorkLeadMs?: number;
  /** Pluggable blockers evaluated by `TrueIdleGate` when `onlyWhenIdle` is on. */
  idleBlockers?: readonly IdleBlocker[];
  /**
   * Safety blockers (e.g. unsaved editors, active voice dictation) that prevent
   * automatic installation even when `onlyWhenIdle` is off so unsaved work is
   * never silently wiped.
   */
  criticalAutoApplyBlockers?: readonly IdleBlocker[];
  /** OS keyboard/mouse user-activity probe (`true` = active, `false` = idle/locked, `null` = unknown). */
  osUserActiveProvider?: () => boolean | null;
  /** OS keyboard/mouse idle seconds provider (e.g. `powerMonitor.getSystemIdleTime`). */
  osIdleSecondsProvider?: () => number | null;
  minOsIdleSeconds?: number;
  /** System suspend/resume source (`powerMonitor`) that resets idle tracking on sleep/wake. */
  suspendResumeSource?: PowerSuspendResumeSource | null;
  /** Override for sleep-gap detection between polls (`null` disables). */
  maxIdleTickGapMs?: number | null;
  productAnalyticsService?: Pick<ProductAnalyticsService, "captureInternal">;
  /**
   * The Windows installer's report of what held the install folder's files
   * when an update could not replace them (`build/ade-update-holders.ps1`),
   * parsed; null when there is none. Read only by the launch that finds a
   * failed install.
   */
  readUpdateBlockReport?: () => unknown;
  now?: () => string;
  nowMs?: () => number;
  releaseNotesBaseUrl?: string;
  releaseRepository?: string;
  startupDelayMs?: number;
  periodicCheckMs?: number;
  updaterCacheDir?: string;
  installTargetPath?: string;
  getDiskSpace?: (targetPath: string) => DiskSpaceInfo;
  platform?: NodeJS.Platform;
  installWatchdogMs?: number;
  /**
   * The limit for the prepare step alone; the install watchdog when not set.
   * Inside the install watchdog a slow Windows machine answered
   * `prepare_timeout` for a step that was still working
   * (see {@link WINDOWS_PREPARE_WATCHDOG_MS}).
   */
  prepareWatchdogMs?: number;
  downloadStallMs?: number;
  downloadStallPollMs?: number;
  quitStagingSlowWarnMs?: number;
  quitHardDeadlineMs?: number;
  quitPostStagingDeadlineMs?: number;
  nativeUpdater?: NativeUpdaterLike | null;
  autoApplyIdleMs?: number;
  autoApplyCountdownMs?: number;
  autoApplySuppressionMs?: number;
  activityCheckMs?: number;
  autoCheckEnabled?: boolean;
  /** A Linux package which must be updated by the package manager or by hand. */
  manualInstallOnly?: boolean;
  /** Fetches the newest stable release for a package managed outside ADE. */
  checkManualRelease?: () => Promise<{ version: string; url: string | null } | null>;
  autoApplyEnabled?: boolean;
  /**
   * The machine's chosen update track (`~/.ade/update-track.json`). Read again
   * before every check, because the CLI can change it. Absent: the track of
   * the running build.
   */
  readSelectedTrack?: () => UpdateTrack | null;
  /** Saves the machine's chosen track. Absent: a switch cannot be started. */
  writeSelectedTrack?: (track: UpdateTrack) => void;
  /**
   * Optional machine-level deny-list reader (e.g. `~/.ade/update-policy.json`
   * `skippedVersions`). Versions listed here are never offered by ordinary
   * checks or track switches.
   */
  readSkippedVersions?: () => readonly string[];
  /**
   * Optional Traffic Cop (account directory) base URL. When configured, checks
   * query `/updates/policy` (when signed in) and `/updates/feed/:track/` first,
   * falling back seamlessly to direct GitHub feeds if the directory is unreachable.
   */
  trafficCopBaseUrl?: () => string | null | undefined;
  /** Optional signed-in account credentials for Traffic Cop requests. */
  getTrafficCopAuthContext?: () => Promise<TrafficCopAuthContext | null>;
  /** Injectable Traffic Cop policy fetcher (for tests). */
  fetchTrafficCopPolicyImpl?: typeof fetchTrafficCopPolicy;
  /**
   * Called after each successful `/updates/policy` read so the host can sync
   * the account's canonical track into `~/.ade/update-track.json` (respecting
   * `DB_COMPAT_LEVEL` / `trackSwitchGuard` when switching Beta → Stable).
   */
  onAccountTrackPolicy?: (
    policy: TrafficCopUpdatePolicy,
    auth: TrafficCopAuthContext | null,
  ) => Promise<{ compatHold?: { target: UpdateTrack; reason: string } | null } | void>;
  /** Host CPU architecture (defaults to `process.arch`). */
  arch?: string;
  /**
   * Reads the newest build of both tracks beside each update check
   * (`latestByTrack.ts`). Absent: never read, and the snapshot carries no
   * `latestByTrack` (dev, Alpha, tests).
   */
  latestByTrack?: LatestByTrackReader;
  /**
   * macOS fast signed-layer updates (Chapter 3 Wave 3). When set, each check
   * asks Traffic Cop for a `layerOffer` first; a staged layer replaces the
   * full `electron-updater` download. Absent: full updates only.
   */
  fastLayer?: FastLayerHost;
};

/**
 * Host hooks for fast signed-layer updates. `checkAndStage` downloads, verifies
 * and stages without activating; `apply` activates and swaps (renderer reload,
 * Brain kickstart, or app relaunch). Every failure falls back to the full update.
 */
export type FastLayerHost = {
  checkAndStage: (ctx: {
    auth: TrafficCopAuthContext | null;
    track: UpdateTrack;
    revokedVersions: string[];
    skippedVersions: readonly string[];
    onProgress: (progress: { transferredBytes: number; totalBytes: number | null }) => void;
  }) => Promise<FastLayerCheckOutcome>;
  /**
   * Captures what a relaunch must carry (drafts, workspace, live chats) before
   * the pending install is written. Not called for a renderer-only layer.
   */
  prepare?: (args: { resumeChats: boolean; automatic: boolean; requestedRemotely?: boolean }) => Promise<UpdateInterruptedChat[]>;
  /**
   * Activates the staged layers and swaps them in. A renderer-only layer reloads
   * the windows in place; a Brain layer restarts the Brain via launchd; a Desktop
   * layer relaunches the app (this call then does not return in practice).
   */
  apply: (args: { staged: StagedLayerRelease; automatic: boolean; onQuit?: boolean }) => Promise<{ ok: boolean; reason?: string }>;
  /**
   * Completes a remote revocation/halt rollback after `checkAndStage` has
   * quarantined the revoked layer(s): restarts Brain (if reverted) and
   * relaunches Desktop onto the previous good layer / built-in shell (if
   * Desktop is currently running a reverted layer).
   */
  revertRunningLayer?: (args: {
    components: readonly LayerComponent[];
    reason: "revoked" | "halted";
    userInitiated: boolean;
  }) => Promise<void>;
  /** The fast layer running now (Settings status line); null on the built-in bundle. */
  activeLayer?: () => { version: string; appliedAt: number | null } | null;
  /** Countdown before a True Idle fast-layer apply (default 5 s). */
  countdownMs?: number;
};

type UpdateCheckResultLike = {
  downloadPromise?: Promise<unknown> | null;
  updateInfo?: UpdateInfo;
  cancellationToken?: unknown;
};

function isCancellationTokenLike(value: unknown): value is CancellationTokenLike {
  return Boolean(value)
    && typeof value === "object"
    && typeof (value as { cancel?: unknown }).cancel === "function"
    && typeof (value as { cancelled?: unknown }).cancelled === "boolean";
}

type ProgressInfo = {
  percent: number;
  bytesPerSecond: number;
  transferred: number;
  total: number;
};

type UpdateDownloadedInfo = UpdateInfo & { downloadedFile?: string };

type PreservedDownloadRetry = {
  version: string;
  releaseNotesUrl: string | null;
};

/** "Go back" turned automatic install off on this computer, and it is still off. */
function goBackPausesInstalls(state: GlobalState): boolean {
  return state.wentBackFrom?.pausedAutomaticInstall === true
    && state.autoUpdatePreferences?.automaticInstall === false;
}

export function createEmptyAutoUpdateSnapshot(currentVersion = ""): AutoUpdateSnapshot {
  return {
    status: "idle",
    currentVersion,
    latestKnownVersion: null,
    version: null,
    progressPercent: null,
    bytesPerSecond: null,
    transferredBytes: null,
    totalBytes: null,
    releaseNotesUrl: null,
    error: null,
    errorDetails: null,
    recentlyInstalled: null,
    parked: null,
    lastInstallFailed: null,
    autoApplyPending: null,
    autoApplySuppressedUntil: null,
    updateTransaction: null,
    lastCheckedAt: null,
    checkFailure: null,
  };
}

function isUpdateCheckResultLike(result: unknown): result is UpdateCheckResultLike {
  return Boolean(
    result
    && typeof result === "object"
    && ("downloadPromise" in result || "updateInfo" in result),
  );
}

function extractDownloadPromise(result: unknown): Promise<unknown> | null {
  if (!isUpdateCheckResultLike(result)) return null;
  const downloadPromise = result.downloadPromise;
  return downloadPromise && typeof (downloadPromise as Promise<unknown>).then === "function"
    ? downloadPromise
    : null;
}

function cloneRecentlyInstalledUpdate(
  update: RecentlyInstalledUpdate | null,
): RecentlyInstalledUpdate | null {
  return update ? { ...update } : null;
}

/** How long a quiet automatic-update What's New pill remains eligible after install. */
export const AUTOMATIC_INSTALLED_NOTICE_TTL_MS = 24 * 60 * 60_000;

/**
 * Whether the installed notice should still be shown for a record.
 *
 * A record whose notice the user dismissed is kept in state for the one thing
 * it still owes: the continue rows it has not managed to arm yet. Two readers
 * need that same answer — the notice the launch reconciles, and the row it
 * consumes — so the record's owner answers it, in one place. Automatic updates
 * also expire quietly after 24 hours so stale pills never linger across days.
 */
export function shouldShowInstalledNotice(
  update: RecentlyInstalledUpdate | null | undefined,
  nowMsValue: number = Date.now(),
): update is RecentlyInstalledUpdate {
  if (update == null || update.noticeDismissedAt != null) return false;
  if (update.automatic === true) {
    const installedAtMs = Date.parse(update.installedAt);
    if (Number.isFinite(installedAtMs) && nowMsValue - installedAtMs >= AUTOMATIC_INSTALLED_NOTICE_TTL_MS) {
      return false;
    }
  }
  return true;
}

// Backfill missing links and replace stale links from packages that did not
// persist their configured update repository yet.
function withGithubReleaseUrl(
  update: RecentlyInstalledUpdate | null,
  releaseRepository: string,
): RecentlyInstalledUpdate | null {
  if (!update) return null;
  const githubReleaseUrl = buildGithubReleaseUrl(update.version, releaseRepository);
  if (update.githubReleaseUrl === githubReleaseUrl) return update;
  return { ...update, githubReleaseUrl };
}

function cloneSnapshot(snapshot: AutoUpdateSnapshot): AutoUpdateSnapshot {
  return {
    ...snapshot,
    recentlyInstalled: cloneRecentlyInstalledUpdate(snapshot.recentlyInstalled),
    parked: snapshot.parked ? { ...snapshot.parked } : null,
    lastInstallFailed: snapshot.lastInstallFailed ? { ...snapshot.lastInstallFailed } : null,
    autoApplyPending: snapshot.autoApplyPending ? { ...snapshot.autoApplyPending } : null,
    waitingFor: snapshot.waitingFor ? { ...snapshot.waitingFor } : null,
    checkFailure: snapshot.checkFailure ? { ...snapshot.checkFailure } : null,
    ...(snapshot.track
      ? {
          track: {
            ...snapshot.track,
            ...(snapshot.track.rolloutHalted ? { rolloutHalted: { ...snapshot.track.rolloutHalted } } : {}),
            ...(snapshot.track.compatHold ? { compatHold: { ...snapshot.track.compatHold } } : {}),
          },
        }
      : {}),
    ...(snapshot.latestByTrack ? { latestByTrack: { ...snapshot.latestByTrack } } : {}),
    updateTransaction: snapshot.updateTransaction
      ? {
          ...snapshot.updateTransaction,
          steps: snapshot.updateTransaction.steps.map((step) => ({ ...step })),
        }
      : null,
  };
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "unknown");
}

function matchDownloadedFileSha512(info: UpdateDownloadedInfo, downloadedPath: string | null): string | null {
  const downloadedBase = downloadedPath ? path.basename(downloadedPath).toLowerCase() : null;
  if (downloadedBase && Array.isArray(info.files) && info.files.length > 0) {
    for (const file of info.files) {
      if (typeof file?.sha512 !== "string" || !file.sha512.trim()) continue;
      const rawUrl = typeof file.url === "string" ? file.url.trim() : "";
      if (!rawUrl) continue;
      let candidateName = rawUrl;
      try {
        candidateName = decodeURIComponent(rawUrl.split("?")[0]?.split("#")[0] ?? rawUrl);
      } catch {
        candidateName = rawUrl;
      }
      if (path.posix.basename(candidateName.replace(/\\/g, "/")).toLowerCase() === downloadedBase) {
        return file.sha512.trim();
      }
    }
    // Multi-file manifests (e.g. latest-mac.yml containing both arm64 & x64 zips)
    // put the arm64 hash in top-level `info.sha512`. If no `files[]` entry matched
    // `downloadedPath`, return null so `desktopCrashReferee` computes the real SHA-512
    // from disk instead of pairing an arm64 hash with an x64 archive!
    if (info.files.length > 1) return null;
  }
  if (typeof info.sha512 === "string" && info.sha512.trim()) return info.sha512.trim();
  const singleFile = Array.isArray(info.files) && info.files.length === 1 ? info.files[0] : null;
  return typeof singleFile?.sha512 === "string" && singleFile.sha512.trim() ? singleFile.sha512.trim() : null;
}

function updateDownloadedFilePath(info: UpdateDownloadedInfo): string | null {
  const candidate = info.downloadedFile;
  if (typeof candidate !== "string") return null;
  const trimmed = candidate.trim();
  return trimmed.length > 0 ? path.resolve(trimmed) : null;
}

function cleanupUpdaterCacheDir(args: {
  updaterCacheDir?: string;
  logger: Logger;
  reason: string;
}): void {
  const rawCacheDir = args.updaterCacheDir?.trim();
  if (!rawCacheDir) return;

  const updaterCacheDir = path.resolve(rawCacheDir);
  if (!fs.existsSync(updaterCacheDir)) return;

  try {
    const entries = fs.readdirSync(updaterCacheDir, { withFileTypes: true });
    let entriesRemoved = 0;
    for (const entry of entries) {
      fs.rmSync(path.join(updaterCacheDir, entry.name), {
        recursive: true,
        force: true,
      });
      entriesRemoved += 1;
    }
    if (entriesRemoved > 0) {
      args.logger.info("autoUpdate.cache_cleaned", {
        reason: args.reason,
        updaterCacheDir,
        entriesRemoved,
      });
    }
  } catch (error) {
    args.logger.warn("autoUpdate.cache_cleanup_failed", {
      reason: args.reason,
      updaterCacheDir,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Whether a launch on `currentVersion` means the install of `targetVersion`
 * landed: the target or newer, on the target's own track. The track matters
 * for a switch from Beta to Stable, which installs an OLDER version: a launch
 * that came back on the beta is newer than the target and would otherwise
 * read as a landed install.
 */
function installLanded(currentVersion: string, targetVersion: string): boolean {
  return updateTrackOfVersion(currentVersion) === updateTrackOfVersion(targetVersion)
    && compareUpdateVersions(currentVersion, targetVersion) >= 0;
}

/** Where a failed install's quit stopped; the two times only when ADE force-quit it. */
type FailedInstallHandoff = {
  step: PendingInstallHandoffStep | null;
  ageMs: number | null;
  blockedMs: number | null;
  awakeMs: number | null;
};

const finiteOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function reconcilePersistedUpdateState(args: {
  state: GlobalState;
  currentVersion: string;
  now: string;
  releaseNotesBaseUrl: string;
  releaseRepository: string;
}): {
  state: GlobalState;
  changed: boolean;
  recentlyInstalled: RecentlyInstalledUpdate | null;
  cacheCleanupReason: string | null;
  /** `requestedAt` only on the launch that found it: when that install was asked for. */
  failedInstall: { targetVersion: string; attempt: number; requestedAt?: string } | null;
  /** Where the failed install's quit stopped, and how long before this launch it began. */
  failedInstallHandoff: FailedInstallHandoff | null;
  /**
   * This launch is the one that found `failedInstall` (its pending install did
   * not land). False when the failure is only carried over from an earlier
   * launch for the notice, which was reported then.
   */
  failedInstallFoundNow: boolean;
  /** The install a quit started (`closeAfterInstall`) that this launch landed. */
  landedQuitInstall: { requestedAt: string } | null;
  /** This launch landed an install that moved the machine to another track. */
  landedTrackSwitch: boolean;
} {
  const nextState: GlobalState = { ...args.state };
  let changed = false;
  let landedQuitInstall: { requestedAt: string } | null = null;
  let landedTrackSwitch = false;
  let cacheCleanupReason: string | null = null;
  let failedInstall: { targetVersion: string; attempt: number; requestedAt?: string } | null = null;
  let failedInstallFoundNow = false;
  let failedInstallHandoff: FailedInstallHandoff | null = null;

  if (
    nextState.recentlyInstalledUpdate
    && nextState.recentlyInstalledUpdate.version !== args.currentVersion
  ) {
    nextState.recentlyInstalledUpdate = undefined;
    changed = true;
  }

  // A failure for a version this launch already runs is resolved, however it
  // got here: a retry that landed without a pending record, or a manual
  // install. Left alone it re-reported `install_did_not_land` on the version it
  // named, and counted toward evicting the next download.
  if (
    nextState.failedInstallAttempts
    && installLanded(args.currentVersion, nextState.failedInstallAttempts.targetVersion)
  ) {
    nextState.failedInstallAttempts = undefined;
    changed = true;
  }

  // The counter outlives the launch that recorded it, so the notice has to as
  // well. Without this, one ordinary quit-and-reopen drops lastInstallFailed
  // from the snapshot while the persisted counter still makes the next failure
  // attempt 2 and evicts the cache — the UI would claim a clean slate the
  // policy does not agree with. The renderer only shows it when it matches the
  // version actually being offered, so surfacing it here is safe.
  const persistedFailure = nextState.failedInstallAttempts;
  if (persistedFailure) {
    failedInstall = {
      targetVersion: persistedFailure.targetVersion,
      attempt: persistedFailure.count,
    };
  }

  const pendingInstall = nextState.pendingInstallUpdate;
  if (pendingInstall) {
    const installedTargetOrNewer = installLanded(args.currentVersion, pendingInstall.targetVersion);
    if (installedTargetOrNewer) {
      const wasAutomatic = pendingInstall.automatic === true || pendingInstall.closeAfterInstall === true;
      nextState.recentlyInstalledUpdate = {
        version: args.currentVersion,
        installedAt: args.now,
        fromVersion: pendingInstall.fromVersion,
        ...(pendingInstall.requestedRemotely ? { requestedRemotely: true } : {}),
        ...(wasAutomatic ? { automatic: true } : {}),
        releaseNotesUrl: buildReleaseNotesUrl(args.currentVersion, args.releaseNotesBaseUrl)
          ?? pendingInstall.releaseNotesUrl,
        githubReleaseUrl: buildGithubReleaseUrl(args.currentVersion, args.releaseRepository),
        ...(pendingInstall.resumedChats && pendingInstall.resumedChats.length > 0
          ? { resumedChats: pendingInstall.resumedChats }
          : {}),
      };
      cacheCleanupReason = "installed";
      nextState.failedInstallAttempts = undefined;
      failedInstall = null;
      // Read once, here: the pending record is cleared below, so a crash and
      // relaunch of this same version opens normally.
      landedTrackSwitch = updateTrackOfVersion(pendingInstall.fromVersion) !== updateTrackOfVersion(args.currentVersion);
      landedQuitInstall = pendingInstall.closeAfterInstall === true
        ? { requestedAt: pendingInstall.requestedAt }
        : null;
    } else {
      const previous = nextState.failedInstallAttempts;
      const attempt = previous?.targetVersion === pendingInstall.targetVersion
        ? previous.count + 1
        : 1;
      nextState.failedInstallAttempts = {
        targetVersion: pendingInstall.targetVersion,
        count: attempt,
        lastFailedAt: args.now,
      };
      failedInstall = { targetVersion: pendingInstall.targetVersion, attempt, requestedAt: pendingInstall.requestedAt };
      failedInstallFoundNow = true;
      const requestedAtMs = Date.parse(pendingInstall.requestedAt);
      const nowMsValue = Date.parse(args.now);
      failedInstallHandoff = {
        step: isPendingInstallHandoffStep(pendingInstall.handoffStep) ? pendingInstall.handoffStep : null,
        ageMs: Number.isFinite(requestedAtMs) && Number.isFinite(nowMsValue)
          ? Math.max(0, nowMsValue - requestedAtMs)
          : null,
        blockedMs: finiteOrNull(pendingInstall.handoffBlockedMs),
        awakeMs: finiteOrNull(pendingInstall.handoffAwakeMs),
      };
      // First failure: the archive passed its checksum before it ever went
      // "ready", so the quit lost a race rather than the bytes being bad.
      // Keeping it turns a retry into a click instead of a fresh download of
      // the whole release. A second failure stops trusting it.
      cacheCleanupReason = attempt >= FAILED_INSTALL_CACHE_RESET_ATTEMPTS
        ? "failed_install"
        : null;
    }
    nextState.pendingInstallUpdate = undefined;
    changed = true;
  }

  // A record the user dismissed is kept in state only for the continue rows it
  // still owes; it must not bring the notice back on the next launch.
  const installedUpdate = nextState.recentlyInstalledUpdate ?? null;
  const reconcileNowMs = Date.parse(args.now);
  const effectiveNowMs = Number.isFinite(reconcileNowMs) ? reconcileNowMs : Date.now();
  const recentlyInstalled = withGithubReleaseUrl(
    cloneRecentlyInstalledUpdate(shouldShowInstalledNotice(installedUpdate, effectiveNowMs) ? installedUpdate : null),
    args.releaseRepository,
  );
  if (
    recentlyInstalled
    && nextState.recentlyInstalledUpdate?.githubReleaseUrl !== recentlyInstalled.githubReleaseUrl
  ) {
    nextState.recentlyInstalledUpdate = recentlyInstalled;
    changed = true;
  }

  return {
    state: nextState,
    changed,
    recentlyInstalled,
    cacheCleanupReason,
    failedInstall,
    failedInstallFoundNow,
    failedInstallHandoff,
    landedQuitInstall,
    landedTrackSwitch,
  };
}

function applyUpdateInfo(
  info: Pick<UpdateInfo, "version">,
  releaseNotesBaseUrl: string,
): Partial<AutoUpdateSnapshot> {
  return {
    latestKnownVersion: info.version,
    version: info.version,
    releaseNotesUrl: buildReleaseNotesUrl(info.version, releaseNotesBaseUrl),
    error: null,
    errorDetails: null,
  };
}

/** A terminal or a private console seat by itself is not a running agent.
 * Brains predating the separate counts must positively confirm idle. */
export function updateHasRunningAgents(activity: {
  idle: boolean;
  activeAgentTurns?: number;
  waitingOnPersonTurns?: number;
  activeAgentCliSessions?: number;
}): boolean {
  return (activity.activeAgentTurns ?? (activity.idle ? 0 : 1)) !== 0
    || (activity.waitingOnPersonTurns ?? 0) !== 0
    || (activity.activeAgentCliSessions ?? 0) !== 0;
}

/** What holds an install while the brain is busy, for the reason the app shows. */
function waitingForActivity(
  activity: Partial<RuntimeActivityCounts> & { idle: boolean },
): UpdateWaitingFor {
  const counted = (reason: "agents" | "terminals", count: number | undefined): UpdateWaitingFor =>
    count && count > 0 ? { reason, count } : { reason };
  if (updateHasRunningAgents(activity)) return counted("agents", activity.runningAgents);
  const terminals = Math.max(activity.activeWorkSessions ?? 0, activity.watchedTerminals ?? 0);
  return terminals > 0 ? counted("terminals", terminals) : { reason: "other" };
}

export function createAutoUpdateService({
  logger,
  currentVersion,
  shellVersion,
  globalStatePath,
  updater: injectedUpdater,
  beforeQuitAndInstall,
  stopOwnedRuntimeCooperatively,
  rollbackQuitAndInstall,
  onInstallHandoff,
  relaunchApp,
  forceQuit,
  getRuntimeActivitySummary,
  remoteInteractionWindowMs = DEFAULT_REMOTE_INTERACTION_WINDOW_MS,
  scheduledWorkLeadMs = DEFAULT_SCHEDULED_WORK_LEAD_MS,
  idleBlockers,
  criticalAutoApplyBlockers,
  osUserActiveProvider,
  osIdleSecondsProvider,
  minOsIdleSeconds,
  suspendResumeSource,
  maxIdleTickGapMs,
  productAnalyticsService,
  now = () => new Date().toISOString(),
  nowMs = () => Date.now(),
  releaseNotesBaseUrl = DEFAULT_RELEASE_NOTES_BASE_URL,
  releaseRepository = DEFAULT_RELEASE_REPOSITORY,
  startupDelayMs = 5_000,
  periodicCheckMs = 30 * 60 * 1_000,
  updaterCacheDir,
  installTargetPath = process.execPath,
  getDiskSpace = readDiskSpace,
  platform = process.platform,
  installWatchdogMs = DEFAULT_INSTALL_WATCHDOG_MS,
  prepareWatchdogMs = installWatchdogMs,
  downloadStallMs = DEFAULT_DOWNLOAD_STALL_MS,
  downloadStallPollMs = DEFAULT_DOWNLOAD_STALL_POLL_MS,
  quitStagingSlowWarnMs = DEFAULT_QUIT_STAGING_SLOW_WARN_MS,
  // Only Squirrel.Mac reports staging progress; electron-updater's other
  // backends never touch the native updater, so arming the long bound off a
  // signal that cannot arrive would strand the app in "installing".
  nativeUpdater = process.platform === "darwin" ? resolveNativeUpdater() : null,
  quitHardDeadlineMs = nativeUpdater
    ? DEFAULT_QUIT_HARD_DEADLINE_MS
    : DEFAULT_QUIT_HARD_DEADLINE_NO_STAGING_MS,
  quitPostStagingDeadlineMs = DEFAULT_QUIT_POST_STAGING_DEADLINE_MS,
  autoApplyIdleMs = DEFAULT_AUTO_APPLY_IDLE_MS,
  autoApplyCountdownMs = DEFAULT_AUTO_APPLY_COUNTDOWN_MS,
  autoApplySuppressionMs = DEFAULT_AUTO_APPLY_SUPPRESSION_MS,
  activityCheckMs = DEFAULT_ACTIVITY_CHECK_MS,
  autoCheckEnabled = true,
  manualInstallOnly = false,
  checkManualRelease,
  autoApplyEnabled = autoCheckEnabled && process.env.ADE_DISABLE_AUTO_UPDATE_APPLY !== "1",
  readSelectedTrack,
  writeSelectedTrack,
  latestByTrack,
  readUpdateBlockReport,
  arch = process.arch,
  readSkippedVersions,
  trafficCopBaseUrl,
  getTrafficCopAuthContext,
  fetchTrafficCopPolicyImpl,
  onAccountTrackPolicy,
  onBeforeInstallHandoff,
  fastLayer,
}: CreateAutoUpdateServiceArgs) {
  // The default updater attaches the .deb install itself when it loads.
  // Reading its fields here would load electron-updater on every launch.
  if (injectedUpdater && platform === "linux") attachBackgroundDebInstallIfDebUpdater(injectedUpdater);
  const updater = injectedUpdater ?? lazyElectronAutoUpdater(logger, currentVersion);
  updater.logger = null;
  // Manual download is required so ADE can preflight the updater cache volume
  // after discovering the artifact size but before bytes are written.
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  // Always download the whole archive. The differential path fetches one byte
  // range per request, one after another, and those requests take no
  // cancellation token: one that hangs cannot be stopped, so the download
  // watchdog below could never free it. GitHub also refuses multi-range
  // requests, so on a slow link a differential update is hundreds of
  // sequential round trips and slower than the full download.
  updater.disableDifferentialDownload = true;
  let overrideFeedUrl: string | undefined;
  try {
    // Dev/test override: ADE_UPDATE_FEED_URL points the updater at a local/staging
    // feed (generic provider) instead of the GitHub release feed. Used to exercise
    // the real Install-update flow against a local server. Unset in production.
    // Defense-in-depth: only honor the override in non-packaged (dev/test) builds so
    // a packaged app can never be redirected to an attacker-controlled feed.
    overrideFeedUrl = !app.isPackaged ? process.env.ADE_UPDATE_FEED_URL?.trim() : undefined;
    if (overrideFeedUrl) {
      updater.setFeedURL?.({ provider: "generic", url: overrideFeedUrl });
      logger.info("autoUpdate.feed_override", { url: overrideFeedUrl });
    }
    // Packaged builds intentionally keep electron-builder's generated
    // app-update.yml as the sole update-feed authority. Calling setFeedURL here
    // would silently replace build-time repository configuration.
  } catch (error) {
    logger.warn("autoUpdate.feed_config_failed", {
      message: formatErrorMessage(error),
    });
  }

  const initialState = reconcilePersistedUpdateState({
    state: readGlobalState(globalStatePath),
    currentVersion,
    now: now(),
    releaseNotesBaseUrl,
    releaseRepository,
  });
  // A switch to the other track is saved here, by the build it installed,
  // and only once that install has landed: a failed or abandoned install
  // leaves the machine's choice exactly as it was (docs/plans/beta-track.md).
  // Runs before `createTrackFeedPolicy` below, which reads the saved choice.
  // Because only a landed install saves a switch, a saved choice that names
  // the other track at launch is always stale: a save that failed, or a build
  // installed by hand. It would block updates from both tracks, so the running
  // build's track wins and the choice is saved again.
  if (writeSelectedTrack) {
    const runningBuildTrack = updateTrackOfVersion(currentVersion);
    let saved: UpdateTrack | null = null;
    try {
      saved = readSelectedTrack?.() ?? null;
    } catch {
      saved = null;
    }
    if (initialState.landedTrackSwitch || (saved !== null && saved !== runningBuildTrack)) {
      if (!initialState.landedTrackSwitch) {
        logger.warn("autoUpdate.track_choice_stale", { saved, running: runningBuildTrack });
      }
      try {
        writeSelectedTrack(runningBuildTrack);
      } catch (error) {
        logger.error("autoUpdate.track_save_failed", { track: runningBuildTrack, error });
      }
    }
  }
  if (initialState.changed) {
    writeGlobalState(globalStatePath, initialState.state);
  }
  if (initialState.cacheCleanupReason) {
    cleanupUpdaterCacheDir({
      updaterCacheDir,
      logger,
      reason: initialState.cacheCleanupReason,
    });
  }
  if (initialState.failedInstall && initialState.failedInstallFoundNow) {
    // Relaunching on the old version after an install was requested means the
    // handoff never landed. Say so plainly: silently re-offering the same
    // update is what made this look like the update "did nothing".
    //
    // Reported by the launch that found it. The failure stays saved for the
    // notice (and the retry count), and later launches that only carry it
    // over used to report the same failure again every time.
    // Only a report written during this attempt: a retry that failed before
    // the installer ran must not blame what blocked the last one.
    const blockedBy = updateBlockCause(
      readUpdateBlockReport?.() ?? null,
      initialState.failedInstall.targetVersion,
      Date.parse(initialState.failedInstall.requestedAt ?? ""),
    );
    logger.error("autoUpdate.install_did_not_land", {
      targetVersion: initialState.failedInstall.targetVersion,
      blockedBy,
      currentVersion,
      attempt: initialState.failedInstall.attempt,
      downloadPreserved: initialState.cacheCleanupReason == null,
      // Where the quit stopped: no step means the updater was never asked to
      // quit (ADE closed another way first); `quit_started` without
      // `native_staged` on macOS means Squirrel never staged the bundle;
      // `native_staged` means the installer ran after the quit and failed.
      handoffStep: initialState.failedInstallHandoff?.step ?? "none",
      handoffAgeMs: initialState.failedInstallHandoff?.ageMs ?? null,
      // Set when ADE force-quit the quit: blocked far above awake = it slept.
      handoffBlockedMs: initialState.failedInstallHandoff?.blockedMs ?? null,
      handoffAwakeMs: initialState.failedInstallHandoff?.awakeMs ?? null,
      platform,
    });
    productAnalyticsService?.captureInternal({
      event: "ade_update_install_did_not_land",
      surface: "desktop",
      properties: {
        attempt: initialState.failedInstall.attempt,
        handoff_step: initialState.failedInstallHandoff?.step ?? "none",
        blocked_by: blockedBy,
      },
    });
  }

  // Past the build "Go back" left: the skip is no longer needed, and
  // automatic install comes back on if Go back is what turned it off.
  const wentBackCleared = clearPassedWentBack(initialState.state, currentVersion);
  if (wentBackCleared) {
    initialState.state = wentBackCleared.state;
    try {
      writeGlobalState(globalStatePath, initialState.state);
      logger.info("autoUpdate.went_back_cleared", {
        leftVersion: wentBackCleared.leftVersion,
        currentVersion,
        automaticInstallResumed: wentBackCleared.resumed,
      });
    } catch (error) {
      logger.warn("autoUpdate.went_back_clear_failed", { message: formatErrorMessage(error) });
    }
  }

  // One-time migration to default-ON automatic updates (per-machine).
  // Runs once per machine (`autoUpdateDefaultOnMigratedV1`): respects an active
  // `wentBackFrom` rollback pause (deferring enablement until a newer build
  // passes `wentBackFrom.version`), enables `automaticInstall` for machines
  // still on the legacy default, and preserves any subsequent user opt-out
  // permanently across restarts and future updates.
  // The same step the closed-app Brain runs on a machine whose desktop never opens (`autoUpdateDefaultOn.ts`).
  const migration = migrateAutoUpdateDefaultOn(initialState.state, currentVersion);
  if (migration) {
    initialState.state = migration.state;
    try {
      // Read-modify-write via `readGlobalStateForUpdate` so a transiently
      // locked or corrupt state file throws instead of being wiped by `{}`.
      const liveState = readGlobalStateForUpdate(globalStatePath);
      if (liveState.autoUpdateDefaultOnMigratedV1) {
        initialState.state = {
          ...initialState.state,
          autoUpdateDefaultOnMigratedV1: true,
          ...(liveState.autoUpdatePreferences ? { autoUpdatePreferences: liveState.autoUpdatePreferences } : {}),
        };
      } else {
        const persistedState: GlobalState = { ...liveState, ...initialState.state };
        writeGlobalStateStrict(globalStatePath, persistedState);
        initialState.state = persistedState;
        logger.info("autoUpdate.default_on_migrated", { ...migration.facts, manualInstallOnly });
      }
    } catch (error) {
      logger.warn("autoUpdate.default_on_migration_failed", {
        message: scrubFreeTextThenCut(formatErrorMessage(error), 300),
      });
    }
  }
  const effectiveAutoApplyEnabled = autoApplyEnabled && !manualInstallOnly;
  const machineSettings = brainOwnedAppSettings();
  let installTiming: UpdateInstallTiming;
  let preferredOnlyWhenIdle: boolean = DEFAULT_AUTO_UPDATE_PREFERENCES.onlyWhenIdle;
  let goBackPaused = goBackPausesInstalls(initialState.state);
  try {
    const merged = {
      ...initialState.state.autoUpdatePreferences,
      // The go-back wrote this `false`, not the person; the choice under it stays.
      ...(goBackPaused ? { automaticInstall: true } : {}),
      ...updateOverrides(machineSettings.read()),
    };
    if (typeof merged.onlyWhenIdle === "boolean") preferredOnlyWhenIdle = merged.onlyWhenIdle;
    installTiming = installTimingFromSwitches(merged);
  } catch (error) {
    logger.warn("autoUpdate.machine_settings_load_failed", { message: scrubFreeTextThenCut(formatErrorMessage(error), 300) });
    installTiming = "manual";
  }
  const effectiveSwitches = (): AutoUpdateSwitches => ({
    automaticInstall: !goBackPaused && installTiming !== "manual",
    onlyWhenIdle: installTiming === "manual" ? preferredOnlyWhenIdle : installTiming !== "when-ready",
  });
  let autoUpdatePreferences = effectiveSwitches();
  /** Counts the choices made here, so an account answer read before one never undoes it. */
  let installTimingEdits = 0;
  /** What the last look at the idle gate or the blockers found; null before the first one. */
  let gateWaitingFor: UpdateWaitingFor | null = null;
  let accountManagedTrack = false;
  let currentRing: string | null = null;
  // Updater events in Sentry say which rollout ring this account is in.
  setSentryUpdateRingResolver(() => currentRing);
  let rolloutHalted: { reason: string | null } | null = null;
  let compatHold: { target: UpdateTrack; reason: string } | null = null;
  let revokedReleases: TrafficCopRevokedRelease[] = [];
  let trafficCopCheckInProgress = false;
  const trafficCopPlatform = trafficCopPlatformSlug(platform, arch);

  const isVersionRevoked = (version: string | null | undefined): boolean =>
    findRevokedReleaseInPolicy(revokedReleases, version, trafficCopPlatform) !== null;

  const rememberRevokedVersion = (version: string | null | undefined, reason: string | null): void => {
    const trimmed = version?.trim();
    if (!trimmed || isVersionRevoked(trimmed)) return;
    revokedReleases = [
      ...revokedReleases,
      {
        appId: TRAFFIC_COP_APP_ID,
        version: trimmed,
        platform: trafficCopPlatform,
        reason,
        revokedAt: nowMs(),
      },
    ];
  };

  // Update tracks: docs/plans/beta-track.md and updateTrackFeed.ts. A build
  // that cannot save a choice (dev, Alpha) has no track, so its snapshot
  // carries none and Settings shows no Update track control.
  const trackFeed = createTrackFeedPolicy({
    updater,
    currentVersion,
    overrideFeedUrl,
    releaseRepository,
    readSelectedTrack,
    skippedVersion: typeof initialState.state.wentBackFrom?.version === "string"
      ? initialState.state.wentBackFrom.version
      : null,
    readSkippedVersions,
    trafficCopBaseUrl,
    isRevokedVersion: isVersionRevoked,
    logger,
  });
  function readActiveFastLayer(): AutoUpdateSnapshot["activeFastLayer"] {
    try {
      return fastLayer?.activeLayer?.() ?? null;
    } catch (error) {
      logger.warn("autoUpdate.fast_layer_active_read_failed", { message: formatErrorMessage(error) });
      return null;
    }
  }

  const trackPatch = (): Pick<AutoUpdateSnapshot, "track"> =>
    (writeSelectedTrack
      ? {
          track: {
            ...trackFeed.state(),
            ...(accountManagedTrack ? { accountManaged: true } : {}),
            ...(currentRing ? { ring: currentRing } : {}),
            ...(rolloutHalted ? { rolloutHalted } : {}),
            ...(compatHold ? { compatHold } : {}),
          },
        }
      : {});

  const preferencesPatch = (): Pick<AutoUpdateSnapshot, "automaticInstall" | "installTiming"> => ({
    automaticInstall: manualInstallOnly ? false : autoUpdatePreferences.automaticInstall,
    installTiming,
  });

  let snapshot: AutoUpdateSnapshot = {
    ...createEmptyAutoUpdateSnapshot(currentVersion),
    installMode: manualInstallOnly ? "manual" : "automatic",
    ...preferencesPatch(),
    downloadUrl: manualInstallOnly ? `https://github.com/${releaseRepository}/releases/latest` : null,
    recentlyInstalled: initialState.recentlyInstalled,
    lastInstallFailed: initialState.failedInstall
      ? { targetVersion: initialState.failedInstall.targetVersion, attempt: initialState.failedInstall.attempt }
      : null,
    ...trackPatch(),
    ...(latestByTrack ? { latestByTrack: { ...latestByTrack.current() } } : {}),
    ...(fastLayer ? { activeFastLayer: readActiveFastLayer() } : {}),
  };
  trackFeed.configure();
  /** The signed fast layer staged by the last check (never activated until applied). */
  let stagedFastLayer: StagedLayerRelease | null = null;
  /** Set after a fast-layer apply failed: the rest of this launch uses full updates. */
  let fastLayerDisabledReason: string | null = null;
  /** The ready check just asked Traffic Cop and dropped the layer: skip asking again. */
  let skipFastLayerOnce = false;
  let checkPromise: Promise<unknown> | null = null;
  let cancellingTrackSwitch: UpdateTrack | null = null;
  let approvedTrackSwitchVersion: string | undefined;
  // In-flight guard for quitAndInstall. Two IPC callers (e.g. AutoUpdateControl
  // double-click, or a renderer click that races a menu trigger) can both
  // reach the await on refreshReadyUpdateBeforeInstall before either of them
  // calls updater.quitAndInstall. Mirror the checkPromise pattern: the first
  // call sets this; subsequent calls return the same promise so we never
  // race the actual install.
  let quitAndInstallPromise: Promise<boolean> | null = null;
  let installReadySnapshot: AutoUpdateSnapshot | null = null;
  let ignoredDownloadVersion: string | null = null;
  let readyRefreshInProgress = false;
  /**
   * A feed check that started while an update was already staged, from any
   * entry point. A strictly newer release supersedes the staged one, so this
   * flag only protects the failure path: a check that cannot answer must leave
   * the staged update, its version and its archive exactly as it found them.
   * It is never set for the pre-install refresh, which owns its own failure
   * handling through `readyRefreshInProgress`.
   */
  let readyCheckInProgress = false;
  /**
   * The shared failure guard for a check that started while an update was
   * staged. The check asked what the newest version is and the feed did not
   * answer. That is a reason to report nothing new, not a reason to throw away
   * the update already downloaded: setErrorSnapshot would replace the `ready`
   * snapshot and, with currentPhase already moved to "download" by
   * `checking-for-update`, take the finished download with it. Once a supersede
   * has started the status is no longer `ready`, so a failure of the new
   * download flows through the normal error path instead.
   *
   * Keeping the download must not hide the failure, though: `checkFailure`
   * tells Settings the newest version it shows may be out of date.
   *
   * Returns true when the caller must leave the rest of the snapshot alone.
   */
  function preserveStagedUpdateOnCheckFailure(err: unknown): boolean {
    if (!readyCheckInProgress || snapshot.status !== "ready") return false;
    const message = formatErrorMessage(err);
    // network_stuck describes a Chromium net failure only; anything else the
    // recovery's retries hit keeps its own classification.
    const kind = (isChromiumNetError(err) ? checkFailureKind : null)
      ?? classifyUpdateError(err, currentPhase).kind;
    logger.warn("autoUpdate.ready_check_failed", {
      message,
      kind,
      readyVersion: snapshot.version,
    });
    patchSnapshot({ checkFailure: { kind, message, at: nowMs() } });
    return true;
  }
  const readyRefreshFailure: {
    current: { error: unknown; phase: AutoUpdatePhase } | null;
  } = { current: null };
  let currentPhase: AutoUpdatePhase = "download";
  let compressedUpdateBytes: number | null = null;
  let compressedUpdateVersion: string | null = null;
  let preservedDownloadRetry: PreservedDownloadRetry | null = null;
  let escalationTimer: ReturnType<typeof setTimeout> | null = null;
  let stagingSlowWarnTimer: ReturnType<typeof setTimeout> | null = null;
  let quitArmedAtMs: number | null = null;
  /** Awake time since the install's quit was armed (see QUIT_DEADLINE_CHECK_MS); `blockedMs` is the wall time. */
  let quitAwakeMs = 0;
  /** When the last deadline check counted awake time. */
  let quitLastCheckMs: number | null = null;
  let nativeStagingCompleted = false;
  let detachNativeStagingListener: (() => void) | null = null;
  let autoApplyScheduleTimer: ReturnType<typeof setTimeout> | null = null;
  let autoApplyDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
  let installQuitArmed = false;
  let backgroundInstallInProgress = false;
  /** Cancels whatever `onInstallHandoff` put on screen for the armed install. */
  let cancelInstallHandoff: (() => void) | null = null;
  let activityCheckFailed = false;
  let criticalBlockerFailed = false;
  let activityCheckInProgress = false;
  let disposed = false;
  let downloadedFilePath: string | null = null;
  let downloadedFileSha512: string | null = null;
  let restorePromise: Promise<boolean> | null = null;
  let archiveRestoreInProgress = false;
  let staleHandoffRecoveriesThisInstall = 0;
  let staleHandoffRecoveryInProgress = false;
  /**
   * What the armed install was asked for, so a stale-handoff retry asks for
   * the same: the person's "resume chats", a remote request, a quit-install,
   * and the chats the first attempt listed (the brain it stopped has none
   * running any more, so a fresh list would be empty).
   */
  let armedInstallRequest: {
    resumeChats: boolean;
    requestedRemotely: boolean;
    closeAfterInstall: boolean;
    automaticInstall: boolean;
    resumedChats: UpdateInterruptedChat[];
  } | null = null;
  /** Chats a stale-handoff retry carries into its own install record. */
  let carriedResumedChats: UpdateInterruptedChat[] = [];
  // Fresh updater sessions handed out so far; each needs its own partition name.
  let netSessionGeneration = 0;
  // Neither a fresh session nor Node transport was available for this
  // streak. Background checks stop retrying until a check succeeds; a user's
  // Check again may still try once more.
  let netRecoveryExhausted = false;
  // Set by the net recovery when the feed is reachable but the updater is not.
  let checkFailureKind: AutoUpdateErrorKind | null = null;
  // Only one download runs at a time: a check's and a staged-archive restore's
  // never overlap (runUpdateCheck returns early while `downloading`, and a
  // restore owns `archiveRestoreInProgress`).
  let downloadWatchdog: DownloadStallWatchdog | null = null;
  /** Set when the watchdog cancelled the running download; read once by its owner. */
  let downloadStalled = false;
  /** electron-updater's own token class, learned from the last check result. */
  let cancellationTokenClass: (new () => CancellationTokenLike) | null = null;
  const listeners = new Set<(snapshot: AutoUpdateSnapshot) => void>();

  function emit(): void {
    const nextSnapshot = cloneSnapshot(snapshot);
    for (const listener of listeners) {
      listener(nextSnapshot);
    }
  }

  function waitingForOf(next: AutoUpdateSnapshot): UpdateWaitingFor | null {
    if (next.status !== "ready") return null;
    if (!effectiveAutoApplyEnabled) return { reason: "manual" };
    if (!autoUpdatePreferences.automaticInstall) return { reason: goBackPaused && installTiming !== "manual" ? "paused" : "manual" };
    if (rolloutHalted || (next.autoApplySuppressedUntil ?? 0) > nowMs()) return { reason: "paused" };
    return next.autoApplyPending ? { reason: "countdown" } : gateWaitingFor;
  }

  function patchSnapshot(partial: Partial<AutoUpdateSnapshot>): void {
    const previousStatus = snapshot.status;
    let nextSnapshot = { ...snapshot, ...partial };
    if (nextSnapshot.status !== "ready") {
      resetAutoApplyTracking(false);
      gateWaitingFor = null;
      nextSnapshot = { ...nextSnapshot, autoApplyPending: null };
    }
    snapshot = { ...nextSnapshot, waitingFor: waitingForOf(nextSnapshot) };
    emit();
    if (snapshot.status === "ready" && previousStatus !== "ready") {
      scheduleAutoApply(0);
    }
  }

  /** Pushes a snapshot only when the reason or its count changed. */
  function noteWaitingFor(next: UpdateWaitingFor): void {
    if (snapshot.status !== "ready") return;
    if (gateWaitingFor?.reason === next.reason && gateWaitingFor.count === next.count) return;
    gateWaitingFor = next;
    patchSnapshot({});
  }

  /** Record how far the install's quit got in the pending record (see `PendingInstallUpdate.handoffStep`). */
  function notePendingInstallHandoff(
    step: PendingInstallHandoffStep,
    escalation?: { blockedMs: number; awakeMs: number },
  ): void {
    try {
      const currentState = readGlobalState(globalStatePath);
      const pending = currentState.pendingInstallUpdate;
      if (!pending || pending.handoffStep === step) return;
      writeGlobalState(globalStatePath, {
        ...currentState,
        pendingInstallUpdate: {
          ...pending,
          handoffStep: step,
          ...(escalation ? { handoffBlockedMs: escalation.blockedMs, handoffAwakeMs: escalation.awakeMs } : {}),
        },
      });
    } catch {
      // A note for the next launch's report; the install never waits on it.
    }
  }

  function clearPendingInstallUpdate(): void {
    const currentState = readGlobalState(globalStatePath);
    if (!currentState.pendingInstallUpdate) return;
    writeGlobalState(globalStatePath, {
      ...currentState,
      pendingInstallUpdate: undefined,
      restoreUpdateWorkspaceOnLaunch: undefined,
    });
  }

  function clearQuitDeadline(): void {
    if (escalationTimer) {
      clearTimeout(escalationTimer);
      escalationTimer = null;
    }
    if (stagingSlowWarnTimer) {
      clearTimeout(stagingSlowWarnTimer);
      stagingSlowWarnTimer = null;
    }
    detachNativeStagingListener?.();
    detachNativeStagingListener = null;
    quitArmedAtMs = null;
    quitAwakeMs = 0;
    quitLastCheckMs = null;
    nativeStagingCompleted = false;
  }

  function clearAutoApplyDeadline(): void {
    if (!autoApplyDeadlineTimer) return;
    clearTimeout(autoApplyDeadlineTimer);
    autoApplyDeadlineTimer = null;
  }

  function clearAutoApplySchedule(): void {
    if (!autoApplyScheduleTimer) return;
    clearTimeout(autoApplyScheduleTimer);
    autoApplyScheduleTimer = null;
  }

  function rememberUpdateSize(info: UpdateInfo | null | undefined): void {
    if (!info) return;
    const nextSize = updateDownloadBytes(info);
    if (compressedUpdateVersion !== info.version) {
      compressedUpdateVersion = info.version;
      compressedUpdateBytes = nextSize;
      return;
    }
    compressedUpdateBytes = nextSize ?? compressedUpdateBytes;
  }

  function readReadyRefreshFailure(): { error: unknown; phase: AutoUpdatePhase } | null {
    return readyRefreshFailure.current;
  }

  function shouldPreserveDownloadedUpdate(
    kind: AutoUpdateErrorKind,
    phase: AutoUpdatePhase,
  ): boolean {
    return phase !== "download"
      && phase !== "check"
      && (kind === "insufficient_space" || kind === "disk_full" || kind === "quota" || kind === "permission" || kind === "installer");
  }

  // Only classify failures for reporting. The updater still owns recovery and UI state.
  function expectedUpdateExit(message: string): boolean {
    return /cancel|abort|declin|user denied|not authori[sz]ed|offline|network|net::err_|fetch failed|econn|enotfound|etimedout|enospc|edquot|disk full|no space left/i.test(message);
  }

  function updateProgress() {
    return {
      last_step: snapshot.status === "installing" ? "prepared"
        : snapshot.status === "ready" ? "downloaded"
        : snapshot.status === "downloading" ? "available" : "unknown",
      retry: staleHandoffRecoveryInProgress || (snapshot.status === "installing" && staleHandoffRecoveriesThisInstall > 0)
        ? "stale_archive_retry" : "initial",
    } as const;
  }

  function reportUpdateError(message: string, kind: AutoUpdateErrorKind, phase: AutoUpdatePhase): void {
    if (expectedUpdateExit(message) || backgroundInstallInProgress) return;
    // The UI classifier also matches "sha" inside unrelated words like "shared".
    if (kind === "verification" && !/\bsha(?:256|512)?\b|checksum|verif|corrupt/i.test(message)) return;
    if (kind === "signature" || kind === "verification") {
      reportDesktopFailure(["verification", kind], updateProgress());
    } else if (kind === "permission" && phase === "download") {
      reportDesktopFailure(["download", "permission"], updateProgress());
    } else if (kind === "installer") {
      reportDesktopFailure(["install", "installer"], updateProgress());
    }
  }

  function setErrorSnapshot(args: {
    error: unknown;
    fallbackPhase: AutoUpdatePhase;
    /**
     * Set by callers that already know why they failed. Message-sniffing is only
     * for opaque errors from electron-updater; a caller that raised the failure
     * itself must not have its own copy parsed back into a kind.
     */
    kind?: AutoUpdateErrorKind;
    capacity?: Pick<AutoUpdateErrorDetails, "availableBytes" | "requiredBytes" | "volumePath">;
    message?: string;
    preservesDownload?: boolean;
    preservedUpdate?: PreservedDownloadRetry;
  }): void {
    const classified = args.kind
      ? { kind: args.kind, phase: args.fallbackPhase }
      : classifyUpdateError(args.error, args.fallbackPhase);
    const message = args.message ?? formatErrorMessage(args.error);
    reportUpdateError(message, classified.kind, classified.phase);
    const preservesDownload = args.preservesDownload
      ?? shouldPreserveDownloadedUpdate(classified.kind, classified.phase);
    let capacity = args.capacity;
    if (
      !capacity
      && (classified.kind === "insufficient_space" || classified.kind === "disk_full" || classified.kind === "quota")
    ) {
      try {
        const downloadSide = classified.phase === "download" || classified.phase === "check";
        const targetPath = downloadSide
          ? updaterCacheDir ?? path.dirname(globalStatePath)
          : installTargetPath;
        const disk = getDiskSpace(targetPath);
        capacity = {
          availableBytes: disk.availableBytes,
          requiredBytes: estimateUpdateRequiredBytes(
            downloadSide ? "download" : "install",
            compressedUpdateBytes,
          ),
          volumePath: disk.volumePath,
        };
      } catch {
        // Preserve the original updater failure when a follow-up probe fails.
      }
    }
    const details: AutoUpdateErrorDetails = {
      kind: classified.kind,
      phase: classified.phase,
      message,
      availableBytes: capacity?.availableBytes ?? null,
      requiredBytes: capacity?.requiredBytes ?? null,
      volumePath: capacity?.volumePath ?? null,
      preservesDownload,
    };
    if (!preservesDownload) {
      downloadedFilePath = null;
      cleanupUpdaterCacheDir({
        updaterCacheDir,
        logger,
        reason: classified.kind === "verification" || classified.kind === "signature"
          ? "unsafe_update_error"
          : "error",
      });
    }
    patchSnapshot({
      status: "error",
      error: message,
      errorDetails: details,
      progressPercent: null,
      bytesPerSecond: null,
      transferredBytes: null,
      totalBytes: null,
      ...(args.preservedUpdate ?? {}),
    });
  }

  function preservedUpdateForRetryError(error: unknown): PreservedDownloadRetry | null {
    if (!preservedDownloadRetry || snapshot.status !== "checking") return null;
    if (
      snapshot.version
      && compareUpdateVersions(snapshot.version, preservedDownloadRetry.version) > 0
    ) {
      return null;
    }
    const { kind } = classifyUpdateError(error, currentPhase);
    return kind === "signature" || kind === "verification" ? null : preservedDownloadRetry;
  }

  // Squirrel.Mac crashes the app on an oversized archive rather than failing the
  // install, so this refuses the download outright instead of handing the bytes
  // to a code path that cannot survive them.
  function preflightArtifactSize(): boolean {
    if (!exceedsMacUpdateArtifactLimit(platform, compressedUpdateBytes)) return true;
    logger.error("autoUpdate.artifact_too_large", {
      version: snapshot.version,
      compressedUpdateBytes,
      maxBytes: MAC_UPDATE_ARTIFACT_MAX_BYTES,
    });
    setErrorSnapshot({
      error: new Error(MAC_UPDATE_ARTIFACT_TOO_LARGE_MESSAGE),
      fallbackPhase: "download",
      kind: "artifact_too_large",
      message: MAC_UPDATE_ARTIFACT_TOO_LARGE_MESSAGE,
      preservesDownload: false,
    });
    return false;
  }

  function preflightSpace(
    phase: "download" | "install",
    targetPath: string,
  ): boolean {
    const requiredBytes = estimateUpdateRequiredBytes(phase, compressedUpdateBytes);
    try {
      const disk = getDiskSpace(targetPath);
      logger.info("autoUpdate.space_preflight", {
        phase,
        targetPath,
        volumePath: disk.volumePath,
        availableBytes: disk.availableBytes,
        requiredBytes,
        compressedUpdateBytes,
      });
      if (disk.availableBytes >= requiredBytes) return true;
      const error = new Error(`Not enough space to update ${BRAND.NAME}.`);
      setErrorSnapshot({
        error,
        fallbackPhase: phase,
        capacity: {
          availableBytes: disk.availableBytes,
          requiredBytes,
          volumePath: disk.volumePath,
        },
        message: `Not enough space to update ${BRAND.NAME}.`,
        preservesDownload: phase === "install",
      });
      return false;
    } catch (error) {
      // A failed capacity probe should not block updates. Runtime ENOSPC/EDQUOT
      // errors remain classified if the updater later encounters them.
      logger.warn("autoUpdate.space_preflight_failed", {
        phase,
        targetPath,
        message: formatErrorMessage(error),
      });
      return true;
    }
  }

  function isTerminalSnapshotStatus(): boolean {
    return snapshot.status === "ready" || snapshot.status === "installing";
  }

  function preservedOrIdlePatch(idleStatus: AutoUpdateSnapshot["status"]): Partial<AutoUpdateSnapshot> {
    if (isTerminalSnapshotStatus()) {
      return {
        status: snapshot.status,
        latestKnownVersion: snapshot.latestKnownVersion,
        version: snapshot.version,
        progressPercent: snapshot.progressPercent,
        bytesPerSecond: snapshot.bytesPerSecond,
        transferredBytes: snapshot.transferredBytes,
        totalBytes: snapshot.totalBytes,
        releaseNotesUrl: snapshot.releaseNotesUrl,
        error: null,
        errorDetails: null,
        parked: snapshot.parked,
        autoApplyPending: snapshot.autoApplyPending,
        autoApplySuppressedUntil: snapshot.autoApplySuppressedUntil,
      };
    }
    return {
      status: idleStatus,
      latestKnownVersion: snapshot.latestKnownVersion,
      version: null,
      progressPercent: null,
      bytesPerSecond: null,
      transferredBytes: null,
      totalBytes: null,
      releaseNotesUrl: null,
      error: null,
      errorDetails: null,
      parked: null,
      autoApplyPending: null,
    };
  }

  const onCheckingForUpdate = () => {
    logger.info("autoUpdate.checking");
    currentPhase = "check";
    patchSnapshot(preservedOrIdlePatch("checking"));
  };

  const onUpdateAvailable = (info: UpdateInfo) => {
    logger.info("autoUpdate.update_available", { version: info.version });
    if (!trackFeed.acceptsOffer(info.version)) {
      // A build from the wrong track (or an older one) answered. That is "no
      // update" for this machine, never an offer (T3 #2049). The check's
      // result is turned down the same way in runUpdateCheck.
      logger.info("autoUpdate.update_available_ignored", {
        version: info.version,
        reason: "track",
        ...trackFeed.state(),
      });
      if (snapshot.status === "checking") patchSnapshot(preservedOrIdlePatch("idle"));
      return;
    }
    if (snapshot.status === "ready" && snapshot.version) {
      const comparison = compareUpdateVersions(info.version, snapshot.version);
      if (comparison <= 0) {
        ignoredDownloadVersion = info.version;
        logger.info("autoUpdate.update_available_ignored", {
          version: info.version,
          readyVersion: snapshot.version,
          reason: comparison === 0 ? "same_ready_version" : "older_than_ready_version",
        });
        return;
      }
      // A strictly newer release supersedes the staged one, whichever check
      // found it. Keeping the older archive would pin the app to a version the
      // feed has already replaced until the next relaunch, which is the exact
      // complaint this behavior exists to answer.
      if (!readyRefreshInProgress) {
        downloadedFilePath = null;
        cleanupUpdaterCacheDir({
          updaterCacheDir,
          logger,
          reason: "superseded_ready_update",
        });
      }
    }
    ignoredDownloadVersion = null;
    rememberUpdateSize(info);
    patchSnapshot({
      status: "checking",
      parked: null,
      autoApplyPending: null,
      progressPercent: null,
      bytesPerSecond: null,
      transferredBytes: null,
      totalBytes: compressedUpdateBytes,
      ...applyUpdateInfo(info, releaseNotesBaseUrl),
    });
  };

  const onDownloadProgress = (info: ProgressInfo) => {
    downloadWatchdog?.noteProgress(finitePositive(info.total) != null && info.transferred >= info.total);
    if (ignoredDownloadVersion) return;
    currentPhase = "download";
    compressedUpdateBytes = finitePositive(info.total) ?? compressedUpdateBytes;
    compressedUpdateVersion = snapshot.version;
    patchSnapshot({
      status: "downloading",
      progressPercent: info.percent,
      bytesPerSecond: info.bytesPerSecond,
      transferredBytes: info.transferred,
      totalBytes: info.total,
      error: null,
      errorDetails: null,
    });
  };

  const onUpdateDownloaded = (info: UpdateDownloadedInfo) => {
    logger.info("autoUpdate.update_downloaded", { version: info.version });
    if (snapshot.version && compareUpdateVersions(info.version, snapshot.version) < 0) {
      logger.info("autoUpdate.update_downloaded_ignored", {
        version: info.version,
        readyVersion: snapshot.version,
        reason: "older_than_ready_version",
      });
      if (ignoredDownloadVersion === info.version) ignoredDownloadVersion = null;
      return;
    }
    if (ignoredDownloadVersion === info.version) {
      rememberUpdateSize(info);
      logger.info("autoUpdate.update_downloaded_ignored", {
        version: info.version,
        readyVersion: snapshot.version,
        reason: "ignored_ready_version",
      });
      ignoredDownloadVersion = null;
      return;
    }
    if (!trackFeed.goingBackTo() && (isVersionRevoked(info.version) || trackFeed.isSkippedVersion(info.version))) {
      const revoked = isVersionRevoked(info.version);
      logger.warn(revoked ? "autoUpdate.downloaded_revoked_discarded" : "autoUpdate.downloaded_skipped_discarded", {
        version: info.version,
      });
      clearRevokedStagedUpdate(revoked ? "downloaded_revoked" : "downloaded_skipped", info.version);
      if (revoked) captureUpdateBlockedAnalytics("revoked");
      return;
    }
    rememberUpdateSize(info);
    downloadedFilePath = updateDownloadedFilePath(info);
    downloadedFileSha512 = matchDownloadedFileSha512(info, downloadedFilePath);
    stagedFastLayer = null;
    patchSnapshot({
      status: "ready",
      parked: null,
      autoApplyPending: null,
      progressPercent: 100,
      bytesPerSecond: null,
      transferredBytes: null,
      totalBytes: null,
      updateKind: "full",
      downloadBytes: compressedUpdateBytes,
      ...applyUpdateInfo(info, releaseNotesBaseUrl),
    });
  };

  const onUpdateNotAvailable = (info?: UpdateInfo) => {
    if (archiveRestoreInProgress) {
      logger.info("autoUpdate.update_not_available_ignored_during_archive_restore");
      if (info?.version) {
        patchSnapshot({ latestKnownVersion: info.version });
      }
      return;
    }
    logger.info("autoUpdate.update_not_available");
    if (info?.version) {
      patchSnapshot({ latestKnownVersion: info.version });
    }
    if (!isTerminalSnapshotStatus()) {
      compressedUpdateBytes = null;
      compressedUpdateVersion = null;
      downloadedFilePath = null;
      cleanupUpdaterCacheDir({
        updaterCacheDir,
        logger,
        reason: "not_available",
      });
    }
    patchSnapshot(preservedOrIdlePatch("idle"));
  };

  const onUpdateCancelled = (info: UpdateInfo) => {
    if (archiveRestoreInProgress) {
      logger.warn("autoUpdate.update_cancelled_ignored_during_archive_restore", {
        version: info.version,
      });
      return;
    }
    if (downloadStalled) {
      // The watchdog cancelled it. electron-updater has already removed the
      // partial file; the download's owner decides what the snapshot says.
      logger.info("autoUpdate.update_cancelled_after_stall", { version: info.version });
      return;
    }
    logger.warn("autoUpdate.update_cancelled", { version: info.version });
    ignoredDownloadVersion = null;
    compressedUpdateBytes = null;
    compressedUpdateVersion = null;
    downloadedFilePath = null;
    cleanupUpdaterCacheDir({
      updaterCacheDir,
      logger,
      reason: "cancelled",
    });
    patchSnapshot({
      ...createEmptyAutoUpdateSnapshot(currentVersion),
      latestKnownVersion: snapshot.latestKnownVersion ?? info.version,
      recentlyInstalled: snapshot.recentlyInstalled,
      autoApplySuppressedUntil: snapshot.autoApplySuppressedUntil,
      // A cancelled download says nothing about the update that already landed.
      updateTransaction: snapshot.updateTransaction ?? null,
    });
  };

  const onError = (err: unknown) => {
    const message = formatErrorMessage(err);
    const trafficCopSignal = currentPhase === "check" ? classifyTrafficCopFeedError(err) : null;
    if (trafficCopSignal) {
      // Handled quietly in runUpdateCheck (410 release_revoked / 503 rollout_halted):
      // never show a scary generic network-error banner.
      return;
    }
    if (trafficCopCheckInProgress && currentPhase === "check") {
      // Traffic Cop check failed and is about to fall back to GitHub; suppress
      // intermediate error banners so the fallback runs cleanly.
      return;
    }
    const classified = classifyUpdateError(err, currentPhase);
    const logFailure = (outcome: string) => logger.warn("autoUpdate.error", {
      message, kind: classified.kind, phase: classified.phase, operation: currentPhase, outcome, ...updateProgress(),
    });
    // Restore's downloadUpdate() catch / update-downloaded is the source of
    // truth. A leftover native error is often not stale-shaped (checksum,
    // cancelled, generic download failure) and setErrorSnapshot(phase=download)
    // would wipe the ZIP this path just restored. Guard with a sync flag:
    // downloadUpdate can emit before restorePromise is assigned, because the
    // async IIFE runs until its first await.
    if (archiveRestoreInProgress) {
      logFailure("ignored_restore");
      logger.warn("autoUpdate.error_ignored_during_archive_restore", {
        message,
        kind: classified.kind,
        phase: classified.phase,
      });
      return;
    }
    ignoredDownloadVersion = null;
    if (trackFeed.isMissingFeed(err, currentPhase)) {
      logFailure("missing_feed");
      logger.info("autoUpdate.beta_feed_missing", { message });
      if (snapshot.status === "checking") patchSnapshot(preservedOrIdlePatch("idle"));
      return;
    }
    if (staleHandoffRecoveryInProgress && isStaleHandoffError(err)) return logFailure("retry_pending");
    // A Chromium net failure of the feed request belongs to runUpdateCheck: it
    // may still recover and retry, so nothing is surfaced from here. Its catch
    // applies the same ordering as below if the check really failed.
    if (currentPhase === "check" && isChromiumNetError(err)) return logFailure("check_pending");
    // The pre-install refresh is tested first. It can piggyback on a periodic
    // check that is already in flight, which leaves `readyCheckInProgress` set
    // too. Recording the failure is what aborts the install; swallowing it here
    // would let the install proceed on an unverified staged version.
    if (readyRefreshInProgress) {
      logFailure("refresh_failed");
      readyRefreshFailure.current = {
        error: err,
        phase: snapshot.status === "downloading" ? "download" : "verification",
      };
      return;
    }
    if (preserveStagedUpdateOnCheckFailure(err)) return logFailure("preserved_ready");
    if (snapshot.status === "installing") {
      if (
        isStaleHandoffError(err)
        && staleHandoffRecoveriesThisInstall < 1
      ) {
        logFailure("retry_stale_archive");
        staleHandoffRecoveriesThisInstall += 1;
        staleHandoffRecoveryInProgress = true;
        void recoverStaleInstallHandoff();
        return;
      }
      logFailure("handoff_aborted");
      reportUpdateError(message, classified.kind, classified.phase);
      void abortInstall("handoff_failed", installReadySnapshot ?? snapshot);
      return;
    }
    logFailure("terminal_error");
    const preservedUpdate = preservedUpdateForRetryError(err);
    setErrorSnapshot({
      error: err,
      fallbackPhase: currentPhase,
      preservesDownload: preservedUpdate ? true : undefined,
      preservedUpdate: preservedUpdate ?? undefined,
    });
  };

  updater.on("checking-for-update", onCheckingForUpdate);
  updater.on("update-available", onUpdateAvailable);
  updater.on("download-progress", onDownloadProgress);
  updater.on("update-downloaded", onUpdateDownloaded);
  updater.on("update-not-available", onUpdateNotAvailable);
  updater.on("update-cancelled", onUpdateCancelled);
  updater.on("error", onError);

  /** Reads and clears whether the watchdog cancelled the download that just ended. */
  function takeDownloadStalled(): boolean {
    const stalled = downloadStalled;
    downloadStalled = false;
    return stalled;
  }

  function newCancellationToken(): CancellationTokenLike | null {
    if (!cancellationTokenClass) return null;
    try {
      return new cancellationTokenClass();
    } catch {
      return null;
    }
  }

  /**
   * Runs `downloadUpdate()` under a stall watchdog (downloadStallWatchdog.ts)
   * and cancels it when no bytes arrive for `downloadStallMs`.
   *
   * Cancelling makes electron-updater remove the partial file, emit
   * `update-cancelled`, and reject with a `CancellationError`, so the caller's
   * catch runs; it calls `takeDownloadStalled()` to tell a stall from a
   * failure. Without a token there is nothing that can stop the request, and
   * the download runs unwatched, as before.
   */
  async function downloadWatchingForStall(
    token: CancellationTokenLike | null,
    context: "check" | "restore",
  ): Promise<unknown> {
    const downloadUpdate = updater.downloadUpdate;
    if (!downloadUpdate) return undefined;
    downloadStalled = false;
    if (!token) {
      logger.warn("autoUpdate.download_watchdog_unavailable", { context, version: snapshot.version });
      return downloadUpdate.call(updater);
    }
    const watchdog = startDownloadStallWatchdog({
      stallMs: downloadStallMs,
      pollMs: downloadStallPollMs,
      nowMs,
      readPendingBytes: () => (updaterCacheDir ? updaterPendingBytes(updaterCacheDir) : null),
      onSuspendGap: (gapMs) => {
        logger.info("autoUpdate.download_watchdog_resumed", { context, sinceLastPollMs: gapMs });
      },
      onStall: (idleMs) => {
        downloadStalled = true;
        logger.warn("autoUpdate.download_stalled", {
          context,
          version: snapshot.version,
          idleMs,
          progressPercent: snapshot.progressPercent,
          transferredBytes: snapshot.transferredBytes,
          totalBytes: snapshot.totalBytes,
        });
        token.cancel();
      },
    });
    downloadWatchdog = watchdog;
    try {
      return await downloadUpdate.call(updater, token);
    } finally {
      watchdog.stop();
      if (downloadWatchdog === watchdog) downloadWatchdog = null;
    }
  }

  /**
   * One feed check that survives a wedged updater session. When Chromium fails
   * the request, Node asks the feed the same question. Node getting through
   * means the network is fine and the updater's session is not, so the updater
   * gets a fresh session and the check runs once more. When the fresh session
   * fails too, the updater moves to Node's HTTP stack for the rest of the
   * launch and the check runs a last time. Any failure that is left propagates
   * to runUpdateCheck's catch.
   */
  async function checkFeedRecoveringNetSession(userInitiated: boolean): Promise<unknown> {
    try {
      return await updater.checkForUpdates();
    } catch (error) {
      if (
        currentPhase !== "check"
        || !isChromiumNetError(error)
        || !canReplaceUpdaterNetSession(updater)
      ) {
        throw error;
      }
      const message = formatErrorMessage(error);
      const probeUrl = buildUpdateFeedProbeUrl({
        platform,
        repository: releaseRepository,
        genericFeedUrl: trackFeed.genericFeedUrl(),
      });
      if (!probeUrl) throw error;
      const probe = await probeUpdateFeed(probeUrl);
      if (!probe.reachable) {
        logger.warn("autoUpdate.feed_unreachable", { message, probe });
        throw error;
      }
      checkFailureKind = "network_stuck";
      const attemptRecovery = !netRecoveryExhausted || userInitiated;
      const chromiumDiagnostics = describeChromiumNet(probeUrl);
      logger.warn("autoUpdate.net_wedge_detected", {
        message,
        probe,
        attemptRecovery,
        userInitiated,
      });
      void chromiumDiagnostics.then((chromium) => {
        logger.info("autoUpdate.chromium_net_diagnostics", { chromium });
      });
      if (!attemptRecovery) throw error;
      netSessionGeneration += 1;
      const partition = `electron-updater-recovered-${netSessionGeneration}`;
      if (replaceUpdaterNetSession(updater, partition)) {
        try {
          const result = await updater.checkForUpdates();
          checkFailureKind = null;
          logger.info("autoUpdate.net_wedge_recovered", { partition, transport: "fresh_session", probe });
          return result;
        } catch (retryError) {
          if (!isChromiumNetError(retryError)) {
            // The fresh session reached the server; whatever failed now is a
            // different problem with its own classification.
            checkFailureKind = null;
            throw retryError;
          }
          logger.warn("autoUpdate.net_fresh_session_failed", {
            partition,
            message: formatErrorMessage(retryError),
          });
        }
      } else {
        logger.warn("autoUpdate.net_fresh_session_failed", { partition, reason: "session_unavailable" });
      }
      // Chromium refuses the feed even on a fresh session while Node reaches
      // it, so the updater stops using Chromium until the next launch.
      if (!switchUpdaterToNodeTransport(updater)) {
        netRecoveryExhausted = true;
        logger.warn("autoUpdate.net_wedge_unrecovered", { partition, reason: "node_transport_unavailable", message });
        throw error;
      }
      // Node reached the feed moments ago, so a failure from here is not the
      // stuck session. Cleared first: the updater's `error` event runs before
      // the rejection and must not file it as network_stuck.
      checkFailureKind = null;
      const result = await updater.checkForUpdates();
      logger.info("autoUpdate.net_wedge_recovered", { partition, transport: "node", probe });
      return result;
    }
  }

  const captureUpdateBlockedAnalytics = (kind: "revoked" | "halted"): void => {
    productAnalyticsService?.captureInternal({
      event: "ade_feature_used",
      surface: "desktop",
      properties: {
        feature: "updates",
        action: "update_blocked",
        outcome: kind,
        mode: "automatic",
      },
      dedupeKey: `updates:update_blocked:${kind}`,
      minimumIntervalMs: AUTO_APPLY_DEFERRED_ANALYTICS_DEDUPE_MS,
    });
  };

  const clearRevokedStagedUpdate = (reason: string, revokedVersion?: string | null): void => {
    const stagedVersion = snapshot.version;
    const matchesStaged = Boolean(
      stagedVersion
      && (
        (revokedVersion && compareUpdateVersions(stagedVersion, revokedVersion) === 0)
        || isVersionRevoked(stagedVersion)
      ),
    );
    if (!matchesStaged) return;
    resetAutoApplyTracking(true);
    stagedFastLayer = null;
    downloadedFilePath = null;
    downloadedFileSha512 = null;
    compressedUpdateBytes = null;
    compressedUpdateVersion = null;
    ignoredDownloadVersion = null;
    cleanupUpdaterCacheDir({
      updaterCacheDir,
      logger,
      reason: `revoked:${reason}`,
    });
    logger.warn("autoUpdate.staged_update_revoked_cleared", {
      version: stagedVersion,
      reason,
    });
    patchSnapshot({
      ...createEmptyAutoUpdateSnapshot(currentVersion),
      installMode: snapshot.installMode,
      downloadUrl: snapshot.downloadUrl,
      recentlyInstalled: snapshot.recentlyInstalled,
      lastInstallFailed: snapshot.lastInstallFailed,
      autoApplySuppressedUntil: snapshot.autoApplySuppressedUntil,
      updateTransaction: snapshot.updateTransaction ?? null,
      lastCheckedAt: nowMs(),
      ...trackPatch(),
      ...(latestByTrack ? { latestByTrack: { ...latestByTrack.current() } } : {}),
    });
  };

  const readPreferences = (): AutoUpdatePreferences => ({
    installTiming,
    accountManaged: accountManagedTrack,
    ...autoUpdatePreferences,
  });

  /**
   * Keeps the choice where this app, the brain and older builds read it: as
   * the two switches, in the machine settings and in the desktop state.
   */
  function saveInstallTiming(next: UpdateInstallTiming, options: { goBackPaused: boolean }): void {
    machineSettings.setInstallTiming(next);
    installTiming = next;
    if (next !== "manual") preferredOnlyWhenIdle = next !== "when-ready";
    goBackPaused = options.goBackPaused;
    autoUpdatePreferences = effectiveSwitches();
    const state = readGlobalState(globalStatePath);
    const saved = state.autoUpdatePreferences;
    const endsPause = !goBackPaused && state.wentBackFrom?.pausedAutomaticInstall === true;
    if (
      !state.autoUpdateDefaultOnMigratedV1
      || endsPause
      || saved?.automaticInstall !== autoUpdatePreferences.automaticInstall
      || saved?.onlyWhenIdle !== autoUpdatePreferences.onlyWhenIdle
    ) {
      writeGlobalState(globalStatePath, {
        ...state,
        ...(endsPause && state.wentBackFrom
          ? { wentBackFrom: { ...state.wentBackFrom, pausedAutomaticInstall: false } }
          : {}),
        autoUpdateDefaultOnMigratedV1: true,
        autoUpdatePreferences,
      });
    }
    patchSnapshot(preferencesPatch());
  }

  function restartAutoApply(): void {
    gateWaitingFor = null;
    waitBehindInput = null;
    resetAutoApplyTracking(true);
    if (autoUpdatePreferences.automaticInstall) scheduleAutoApply(0);
  }

  /** The account's choice, made on another computer. A go-back pause is this computer's own and stays. */
  function adoptAccountInstallTiming(next: UpdateInstallTiming): void {
    try {
      const previous = installTiming;
      saveInstallTiming(next, { goBackPaused: goBackPausesInstalls(readGlobalState(globalStatePath)) });
      if (previous === next) return;
      logger.info("autoUpdate.account_install_timing_synced", { from: previous, to: next });
      restartAutoApply();
    } catch (error) {
      logger.warn("autoUpdate.account_install_timing_sync_failed", {
        installTiming: next,
        error: scrubFreeTextThenCut(formatErrorMessage(error), 300),
      });
      captureError(error, {
        level: "warning",
        tags: { area: "auto_update", step: "account_install_timing_sync" },
        fingerprint: ["auto_update", "account_install_timing_sync_failed"],
      });
    }
  }

  const refreshTrafficCopPolicyInternal = async (): Promise<{
    policy: TrafficCopUpdatePolicy | null;
    auth: TrafficCopAuthContext | null;
    halted: boolean;
  }> => {
    let baseUrl: string | null = null;
    try {
      baseUrl = trafficCopBaseUrl?.()?.trim() || null;
    } catch {
      baseUrl = null;
    }
    let auth: TrafficCopAuthContext | null = null;
    if (getTrafficCopAuthContext) {
      try {
        auth = await getTrafficCopAuthContext();
      } catch {
        auth = null;
      }
    }
    if (!baseUrl || !auth?.accessToken) {
      const wasAccountManaged = accountManagedTrack
        || currentRing !== null
        || compatHold !== null
        || rolloutHalted !== null
        || revokedReleases.length > 0;
      accountManagedTrack = false;
      currentRing = null;
      compatHold = null;
      rolloutHalted = null;
      revokedReleases = [];
      if (wasAccountManaged) patchSnapshot(trackPatch());
      return { policy: null, auth, halted: false };
    }
    const editsBeforeRead = installTimingEdits;
    try {
      const fetcher = fetchTrafficCopPolicyImpl ?? fetchTrafficCopPolicy;
      const policy = await fetcher({
        baseUrl,
        accessToken: auth.accessToken,
        machineKey: auth.machineKey,
        platform: trafficCopPlatform,
      });
      accountManagedTrack = true;
      if (policy.installTiming && installTimingEdits === editsBeforeRead) adoptAccountInstallTiming(policy.installTiming);
      currentRing = policy.ring;
      revokedReleases = policy.revokedVersions;
      if (onAccountTrackPolicy) {
        try {
          const synced = await onAccountTrackPolicy(policy, auth);
          compatHold = synced?.compatHold ?? null;
        } catch (error) {
          logger.warn("autoUpdate.account_track_sync_failed", {
            track: policy.track,
            error: scrubFreeTextThenCut(formatErrorMessage(error), 300),
          });
          captureError(error, {
            level: "warning",
            tags: { area: "auto_update", step: "account_track_sync" },
            fingerprint: ["auto_update", "account_track_sync_failed"],
          });
        }
      }
      trackFeed.refreshSelected();
      const activeTrack = trackFeed.state().switching ?? trackFeed.state().selected;
      const activeHalt = policy.halts[activeTrack] ?? { halted: policy.halted, reason: policy.haltReason };
      const wasHalted = rolloutHalted != null;
      rolloutHalted = activeHalt.halted ? { reason: activeHalt.reason } : null;
      if (snapshot.version && isVersionRevoked(snapshot.version)) {
        clearRevokedStagedUpdate("policy_revoked", snapshot.version);
        captureUpdateBlockedAnalytics("revoked");
      }
      if (rolloutHalted) {
        resetAutoApplyTracking(true);
        captureUpdateBlockedAnalytics("halted");
      }
      patchSnapshot(trackPatch());
      // The halt stopped the idle checks; nothing else starts them for an update that stayed ready.
      if (wasHalted && !rolloutHalted) scheduleAutoApply(0);
      return { policy, auth, halted: Boolean(rolloutHalted) };
    } catch (error) {
      logger.warn("autoUpdate.policy_fetch_failed", {
        error: scrubFreeTextThenCut(formatErrorMessage(error), 300),
      });
      const transportKind = classifyRemoteUpdateTransportFailure(error, baseUrl);
      if (transportKind) {
        sendSentryLog("warn", "auto_update.remote_transport_failure", {
          area: "auto_update",
          step: "traffic_cop_policy",
          kind: transportKind,
          code: describeFetchTransportFailure(error) ?? transportKind,
        });
      } else {
        captureError(error, {
          level: "warning",
          tags: { area: "auto_update", step: "traffic_cop_policy" },
          fingerprint: ["auto_update", "traffic_cop_policy_fetch_failed"],
        });
      }
      return { policy: null, auth, halted: false };
    }
  };

  async function checkFeedWithTrafficCopAndNetRecovery(
    userInitiated: boolean,
    auth: TrafficCopAuthContext | null,
  ): Promise<unknown> {
    if (!trackFeed.isUsingTrafficCop()) {
      updater.requestHeaders = null;
      return await checkFeedRecoveringNetSession(userInitiated);
    }
    trafficCopCheckInProgress = true;
    updater.requestHeaders = auth?.accessToken ? buildTrafficCopHeaders(auth) : null;
    try {
      const result = await checkFeedRecoveringNetSession(userInitiated);
      // Traffic Cop answered 200: clear any prior feed-level halt notice.
      if (rolloutHalted) {
        rolloutHalted = null;
        patchSnapshot(trackPatch());
      }
      return result;
    } catch (error) {
      const signal = classifyTrafficCopFeedError(error);
      if (signal) {
        // Explicit server kill switch (410 revoked or 503 halted): NEVER bypass to GitHub.
        throw error;
      }
      // Missing beta feed (404) is a valid Traffic Cop answer, not an outage.
      if (trackFeed.isMissingFeed(error, currentPhase)) {
        throw error;
      }
      // Traffic Cop unreachable / 5xx: fall back seamlessly to direct GitHub feeds.
      logger.warn("autoUpdate.traffic_cop_fallback_to_github", {
        track: trackFeed.state().switching ?? trackFeed.state().selected,
        error: scrubFreeTextThenCut(formatErrorMessage(error), 300),
      });
      let feedBaseUrl: string | null = null;
      try {
        feedBaseUrl = trafficCopBaseUrl?.()?.trim() || null;
      } catch {
        feedBaseUrl = null;
      }
      const transportKind = classifyRemoteUpdateTransportFailure(error, feedBaseUrl);
      if (transportKind) {
        sendSentryLog("warn", "auto_update.remote_transport_failure", {
          area: "auto_update",
          step: "traffic_cop_feed_fallback",
          kind: transportKind,
          code: describeFetchTransportFailure(error) ?? transportKind,
        });
      } else {
        captureError(error, {
          level: "warning",
          tags: { area: "auto_update", step: "traffic_cop_feed_fallback" },
          fingerprint: ["auto_update", "traffic_cop_fallback_to_github"],
        });
      }
      trafficCopCheckInProgress = false;
      updater.requestHeaders = null;
      trackFeed.configure({ useGithubFallback: true });
      return await checkFeedRecoveringNetSession(userInitiated);
    } finally {
      trafficCopCheckInProgress = false;
      // CRITICAL: always clear requestHeaders before downloadUpdate() fetches GitHub assets
      // so account bearer tokens NEVER leave the Traffic Cop origin.
      updater.requestHeaders = null;
    }
  }

  async function runUpdateCheck(userInitiated = false): Promise<void> {
    if (checkPromise) {
      await checkPromise;
      return;
    }
    const isReadyCheck = snapshot.status === "ready" && !readyRefreshInProgress;
    // An install transaction holds the staged archive until it flips the
    // snapshot to `installing`, and the status stays `ready` across the whole
    // `beforeQuitAndInstall` service uninstall. A check started in that window
    // would let a strictly newer feed answer supersede and wipe the archive the
    // install is about to hand to Squirrel/NSIS. The `!readyRefreshInProgress`
    // term is required: when `restorePromise` is non-null, `run()` suspends at
    // `await restorePromise` before the pre-install refresh, so
    // `quitAndInstallPromise` is already assigned when that refresh runs.
    if (isReadyCheck && (quitAndInstallPromise != null || installQuitArmed)) return;
    if (
      snapshot.status === "checking"
      || snapshot.status === "downloading"
      || snapshot.status === "installing"
    ) {
      return;
    }
    if (isReadyCheck && isFastLayerUpdateKind(snapshot.updateKind)) {
      // A staged fast layer has no updater archive: re-ask Traffic Cop so a
      // revoked or superseded layer is dropped, and only then the full feed.
      let fastLayerHandled = false;
      checkPromise = (async () => {
        const policyOutcome = await refreshTrafficCopPolicyInternal();
        if (policyOutcome.halted) return;
        fastLayerHandled = await tryFastLayerUpdate(policyOutcome.auth, userInitiated);
      })().catch((error: unknown) => {
        logger.warn("autoUpdate.fast_layer_ready_check_failed", {
          error: scrubFreeTextThenCut(formatErrorMessage(error), 300),
        });
      }).finally(() => {
        checkPromise = null;
      });
      await checkPromise;
      if (fastLayerHandled || snapshot.status === "ready") return;
      // The layer was dropped: an ordinary full check, without asking Traffic Cop again.
      skipFastLayerOnce = true;
      return await runUpdateCheck(userInitiated);
    }
    if (isReadyCheck) {
      // A restore already owns the staged archive and drives the updater
      // itself. Starting a feed check on top of it would race its download.
      if (archiveRestoreInProgress) return;
      // The archive is the thing the restart depends on. Put it back first and
      // ask the feed on the next cycle, so one cycle never does both.
      if (!stagedArchiveStillPresent()) {
        void restoreStagedArchiveIfMissing("periodic_ready_check");
        return;
      }
    }
    const reusableDownloadedVersion = snapshot.status === "error"
      && snapshot.errorDetails?.preservesDownload
      ? snapshot.version
      : null;
    preservedDownloadRetry = reusableDownloadedVersion
      ? { version: reusableDownloadedVersion, releaseNotesUrl: snapshot.releaseNotesUrl }
      : null;
    readyCheckInProgress = isReadyCheck;
    checkFailureKind = null;
    checkPromise = (async () => {
      let trafficCopAuth: TrafficCopAuthContext | null = null;
      if (!trackFeed.goingBackTo()) {
        const policyOutcome = await refreshTrafficCopPolicyInternal();
        trafficCopAuth = policyOutcome.auth;
        if (policyOutcome.halted) {
          logger.info("autoUpdate.check_paused_rollout_halted", {
            track: trackFeed.state().switching ?? trackFeed.state().selected,
            reason: rolloutHalted?.reason ?? null,
          });
          patchSnapshot({ lastCheckedAt: nowMs(), checkFailure: null, ...trackPatch() });
          return;
        }
      }
      // The CLI or policy sync can change the choice between checks.
      if (trackFeed.refreshSelected()) patchSnapshot(trackPatch());
      // A compatible signed fast layer replaces the full download entirely.
      const askFastLayer = !isReadyCheck && !skipFastLayerOnce;
      skipFastLayerOnce = false;
      if (askFastLayer && await tryFastLayerUpdate(trafficCopAuth, userInitiated)) return;
      trackFeed.configure();
      const result = await checkFeedWithTrafficCopAndNetRecovery(userInitiated, trafficCopAuth);
      // The feed answered, so the updater's session works again and anything
      // that fails from here on is download-side.
      netRecoveryExhausted = false;
      currentPhase = "download";
      patchSnapshot({ lastCheckedAt: nowMs(), checkFailure: null });
      const offeredInfo = isUpdateCheckResultLike(result) ? result.updateInfo : undefined;
      const offerRejected = offeredInfo?.version != null && !trackFeed.acceptsOffer(offeredInfo.version);
      // A turned-down offer is not this machine's latest version either.
      const updateInfo = offerRejected ? undefined : offeredInfo;
      const checkToken = isUpdateCheckResultLike(result) && isCancellationTokenLike(result.cancellationToken)
        ? result.cancellationToken
        : null;
      if (checkToken) {
        cancellationTokenClass = checkToken.constructor as new () => CancellationTokenLike;
      }
      if (
        updateInfo
        && (!snapshot.version || compareUpdateVersions(updateInfo.version, snapshot.version) >= 0)
      ) {
        rememberUpdateSize(updateInfo);
      }
      if (updateInfo?.version) {
        patchSnapshot({ latestKnownVersion: updateInfo.version });
      }
      if (snapshot.status === "ready" || ignoredDownloadVersion) {
        ignoredDownloadVersion = null;
        return;
      }
      if (offerRejected) return;
      if (snapshot.version) {
        const downloadTarget = updaterCacheDir ?? path.dirname(globalStatePath);
        const reusesPreservedDownload = reusableDownloadedVersion === snapshot.version;
        if (!preflightArtifactSize()) return;
        if (!reusesPreservedDownload && !preflightSpace("download", downloadTarget)) return;
        currentPhase = "download";
        patchSnapshot({
          status: "downloading",
          progressPercent: 0,
          totalBytes: compressedUpdateBytes,
          updateKind: "full",
          downloadBytes: compressedUpdateBytes,
          error: null,
          errorDetails: null,
        });
        if (updater.downloadUpdate) {
          await downloadWatchingForStall(checkToken ?? newCancellationToken(), "check");
          return;
        }
      }
      const downloadPromise = extractDownloadPromise(result);
      if (downloadPromise) {
        await downloadPromise;
      }
    })()
      .catch((error) => {
        const trafficCopSignal = classifyTrafficCopFeedError(error);
        if (trafficCopSignal?.kind === "revoked") {
          rememberRevokedVersion(trafficCopSignal.version, trafficCopSignal.reason);
          logger.warn("autoUpdate.release_revoked", {
            version: trafficCopSignal.version,
            reason: trafficCopSignal.reason,
          });
          clearRevokedStagedUpdate("feed_410_revoked", trafficCopSignal.version);
          captureUpdateBlockedAnalytics("revoked");
          if (readyRefreshInProgress) {
            readyRefreshFailure.current = { error, phase: "verification" };
            return;
          }
          if (snapshot.status === "checking") {
            patchSnapshot({ ...preservedOrIdlePatch("idle"), lastCheckedAt: nowMs(), checkFailure: null });
          } else {
            patchSnapshot({ lastCheckedAt: nowMs(), checkFailure: null, ...trackPatch() });
          }
          return;
        }
        if (trafficCopSignal?.kind === "halted") {
          rolloutHalted = { reason: trafficCopSignal.reason };
          resetAutoApplyTracking(true);
          logger.info("autoUpdate.rollout_halted", { reason: trafficCopSignal.reason });
          captureUpdateBlockedAnalytics("halted");
          if (readyRefreshInProgress) {
            readyRefreshFailure.current = { error, phase: "verification" };
            return;
          }
          if (snapshot.status === "checking") {
            patchSnapshot({ ...preservedOrIdlePatch("idle"), lastCheckedAt: nowMs(), checkFailure: null, ...trackPatch() });
          } else {
            patchSnapshot({ lastCheckedAt: nowMs(), checkFailure: null, ...trackPatch() });
          }
          return;
        }
        if (trackFeed.isMissingFeed(error, currentPhase)) {
          if (snapshot.status === "checking") patchSnapshot(preservedOrIdlePatch("idle"));
          return;
        }
        const stalled = takeDownloadStalled();
        // Same ordering as onError: the pre-install refresh owns the failure
        // first, then the guard that keeps a staged update intact.
        if (readyRefreshInProgress) {
          readyRefreshFailure.current = {
            error,
            phase: snapshot.status === "downloading" ? "download" : "verification",
          };
          return;
        }
        if (preserveStagedUpdateOnCheckFailure(error)) return;
        if (stalled) {
          // A network failure of the download, with words that say what
          // happened instead of electron-updater's bare "cancelled". The
          // periodic check (or Check again) starts a fresh download.
          setErrorSnapshot({
            error,
            fallbackPhase: "download",
            kind: "network",
            message: DOWNLOAD_STALLED_MESSAGE,
            preservesDownload: false,
          });
          return;
        }
        // electron-updater normally emits `error` as well as rejecting. Keep
        // this fallback so synchronous filesystem failures cannot disappear.
        if (snapshot.status !== "error") {
          const preservedUpdate = preservedUpdateForRetryError(error);
          setErrorSnapshot({
            error,
            fallbackPhase: currentPhase,
            kind: checkFailureKind ?? undefined,
            preservesDownload: preservedUpdate ? true : undefined,
            preservedUpdate: preservedUpdate ?? undefined,
          });
        }
      })
      .finally(() => {
        checkPromise = null;
        preservedDownloadRetry = null;
        readyCheckInProgress = false;
      });
    await checkPromise;
  }

  /**
   * Every entry point behaves the same way, whether it is the Settings button,
   * the startup and periodic timers, the `ade update` CLI, or an ADE action.
   * An update that is already staged does not stop the check: a strictly newer
   * release supersedes the staged one and downloads in its place, a same or
   * older release is ignored, and a check that fails leaves the staged update
   * untouched. `userInitiated` is recorded for the logs only.
   */
  /**
   * Settles when the check (and any download it started) is over. Never
   * rejects: failures land on the snapshot. Timers and the Settings button
   * fire and forget; a caller that must know the outcome awaits it.
   */
  function checkForUpdates(options: { userInitiated?: boolean } = {}): Promise<void> {
    if (manualInstallOnly) {
      if (checkPromise) return checkPromise.then(() => undefined);
      patchSnapshot({ status: "checking", error: null });
      checkPromise = (async () => {
        const release = await checkManualRelease?.();
        if (!release || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(release.version)) {
          throw new Error(`Could not check the latest ${BRAND.NAME} release. Try again or open the download page.`);
        }
        const newer = compareUpdateVersions(release.version, currentVersion) > 0;
        patchSnapshot({
          status: newer ? "ready" : "idle",
          version: newer ? release.version : null,
          latestKnownVersion: release.version,
          downloadUrl: release.url || `https://github.com/${releaseRepository}/releases/latest`,
          lastCheckedAt: nowMs(),
          error: null,
        });
      })().catch((error: unknown) => {
        logger.warn("autoUpdate.manual_release_check_failed", { message: formatErrorMessage(error) });
        patchSnapshot({ status: "error", version: null, error: error instanceof Error ? error.message : String(error) });
      }).finally(() => { checkPromise = null; });
      return checkPromise.then(() => undefined);
    }
    logger.info("autoUpdate.check_requested", {
      userInitiated: options.userInitiated === true,
      status: snapshot.status,
    });
    refreshLatestByTrack();
    return runUpdateCheck(options.userInitiated === true);
  }

  /** Beside the check, not inside it: the check never waits on the other track's feed. */
  function refreshLatestByTrack(): void {
    if (!latestByTrack) return;
    void latestByTrack.refresh().then((next) => {
      if (disposed) return;
      const known = snapshot.latestByTrack;
      if (known && known.stable === next.stable && known.beta === next.beta) return;
      patchSnapshot({ latestByTrack: { ...next } });
    });
  }

  async function refreshReadyUpdateBeforeInstall(): Promise<boolean> {
    if (snapshot.status !== "ready" || !snapshot.version) return false;
    const readyVersion = snapshot.version;
    logger.info("autoUpdate.refresh_ready_before_install", { version: readyVersion });
    readyRefreshInProgress = true;
    readyRefreshFailure.current = null;
    try {
      await runUpdateCheck();
    } finally {
      readyRefreshInProgress = false;
    }
    const refreshFailure = readReadyRefreshFailure();
    if (refreshFailure) {
      const failureMessage = formatErrorMessage(refreshFailure.error);
      // A revoked or paused rollout is a policy decision, even if its reason names a bad signature.
      if (!classifyTrafficCopFeedError(refreshFailure.error)) {
        const classified = classifyUpdateError(refreshFailure.error, refreshFailure.phase);
        reportUpdateError(failureMessage, classified.kind, classified.phase);
      }
      logger.warn("autoUpdate.refresh_ready_before_install_failed", {
        version: readyVersion,
        message: failureMessage,
      });
      return false;
    }
    if (snapshot.status === "ready" && snapshot.version) {
      logger.info("autoUpdate.refresh_ready_before_install_completed", {
        previousVersion: readyVersion,
        version: snapshot.version,
      });
    }
    return snapshot.status === "ready" && Boolean(snapshot.version);
  }

  async function waitForInstallStep<T>(
    task: Promise<T>,
    phase: AutoUpdatePhase,
    timeoutMessage: string,
    timeoutMs: number = installWatchdogMs,
  ): Promise<{ completed: true; value: T } | { completed: false }> {
    let timeout: ReturnType<typeof setTimeout> | null = null;
    const timeoutResult = new Promise<{ completed: false }>((resolve) => {
      timeout = setTimeout(() => {
        logger.warn("autoUpdate.install_step_timed_out", {
          phase,
          timeoutMs,
          message: timeoutMessage,
        });
        resolve({ completed: false });
      }, timeoutMs);
    });
    const taskResult = task.then((value) => ({ completed: true as const, value }));
    try {
      return await Promise.race([taskResult, timeoutResult]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  /** A window reload: the brain, its agents and its terminals keep running. */
  const isWindowOnlyUpdate = (): boolean => snapshot.updateKind === "layer_renderer_only";
  /** What the last busy answer of the brain was about. */
  let runtimeWaitingFor: UpdateWaitingFor = { reason: "other" };
  const runningAgents: IdleBlocker | null = getRuntimeActivitySummary
    ? {
        id: "runtime_activity",
        async check() {
          const activity = await getRuntimeActivitySummary();
          if (!updateHasRunningAgents(activity)) return { blocked: false };
          runtimeWaitingFor = waitingForActivity(activity);
          return { blocked: true, reason: "runtime_busy" };
        },
      }
    : null;
  const runtimeActivityBlocker: IdleBlocker | null = getRuntimeActivitySummary
    ? {
        id: "runtime_activity",
        async check() {
          if (isWindowOnlyUpdate()) return { blocked: false };
          const activity = await getRuntimeActivitySummary();
          if (!activity.idle || updateHasRunningAgents(activity)) {
            runtimeWaitingFor = waitingForActivity(activity);
            return { blocked: true, reason: "runtime_busy" };
          }
          const remoteCheck = await createRecentInteractionBlocker({
            id: "recent_remote_interaction",
            windowMs: remoteInteractionWindowMs,
            nowMs,
            getLastInteractionAtMs: () => activity.lastRemoteInteractionAtMs ?? null,
          }).check();
          if (remoteCheck.blocked) return remoteCheck;
          return createUpcomingScheduleBlocker({
            id: "imminent_scheduled_work",
            leadWindowMs: scheduledWorkLeadMs,
            nowMs,
            getNextScheduledAtMs: () => activity.nextScheduledWakeAtMs ?? null,
          }).check();
        },
      }
    : null;
  const criticalBlockersList: readonly IdleBlocker[] = criticalAutoApplyBlockers ?? [];
  /** What holds an automatic install outside the idle gate. A window reload stops no agent, but it interrupts typing. */
  const automaticBlockers = (): readonly IdleBlocker[] => {
    if (isWindowOnlyUpdate()) return [...criticalBlockersList, ...(idleBlockers ?? [])];
    return runningAgents ? [...criticalBlockersList, runningAgents] : criticalBlockersList;
  };
  const allIdleBlockers: IdleBlocker[] = [
    ...criticalBlockersList,
    ...(idleBlockers ?? []),
    ...(runtimeActivityBlocker ? [runtimeActivityBlocker] : []),
  ];
  const hasIdleGateSignal = Boolean(
    allIdleBlockers.length > 0
    || osUserActiveProvider
    || osIdleSecondsProvider,
  );
  const trueIdleGate = createTrueIdleGate({
    idleThresholdMs: autoApplyIdleMs,
    nowMs,
    osUserActiveProvider,
    osIdleSecondsProvider,
    minOsIdleSeconds,
    suspendResumeSource,
    maxTickGapMs: maxIdleTickGapMs === undefined
      ? Math.max(60_000, activityCheckMs * 6, autoApplyCountdownMs * 2)
      : maxIdleTickGapMs,
    blockers: allIdleBlockers,
    onSuspendOrResume: (event) => {
      if (disposed) return;
      const hadPendingOrReady = effectiveAutoApplyEnabled
        && autoUpdatePreferences.automaticInstall
        && snapshot.status === "ready";
      clearAutoApplySchedule();
      clearPendingAutoApply();
      logger.info("autoUpdate.auto_apply_reset_on_power_event", { event });
      if (hadPendingOrReady) {
        captureAutoApplyDeferred("defer_power_event");
      }
      if (event === "resume") {
        scheduleAutoApply(activityCheckMs);
      }
    },
  });

  function captureAutoApplyDeferred(outcome: AutoApplyDeferOutcome): void {
    productAnalyticsService?.captureInternal({
      event: "ade_feature_used",
      surface: "desktop",
      properties: {
        feature: "updates",
        action: "auto_apply_deferred",
        mode: "automatic",
        outcome,
      },
      dedupeKey: `auto_apply_deferred:${outcome}`,
      minimumIntervalMs: AUTO_APPLY_DEFERRED_ANALYTICS_DEDUPE_MS,
    });
  }

  function canAutoApply(mode: "idle" | "immediate"): boolean {
    if (
      disposed
      || !effectiveAutoApplyEnabled
      || !autoUpdatePreferences.automaticInstall
      || snapshot.status !== "ready"
      || quitAndInstallPromise != null
      || installQuitArmed
      || rolloutHalted != null
    ) {
      return false;
    }
    return mode === "idle"
      ? autoUpdatePreferences.onlyWhenIdle && hasIdleGateSignal
      : !autoUpdatePreferences.onlyWhenIdle;
  }

  function waitingForBlocker(blockedBy: string | null, reason?: string): UpdateWaitingFor {
    switch (blockedBy) {
      case "runtime_activity":
        if (reason === "runtime_busy") return runtimeWaitingFor;
        return { reason: reason === "recent_remote_interaction" ? "typing" : "other" };
      case "unsaved_editors": return { reason: "unsaved" };
      case "os_input_active":
      case "recent_app_input":
      case "voice_dictation": return { reason: "typing" };
      default: return { reason: "other" };
    }
  }

  let waitBehindInput: { checkedAt: number; waitingFor: UpdateWaitingFor } | null = null;
  /**
   * The gate stops at a person who uses the computer, and that is also the
   * person who reads the reason. So look further, less often than the gate
   * runs: running agents explain the wait better than their own typing.
   */
  async function lookBehindInput(): Promise<UpdateWaitingFor> {
    if (waitBehindInput && nowMs() - waitBehindInput.checkedAt < WAIT_BEHIND_INPUT_MS) return waitBehindInput.waitingFor;
    let waitingFor: UpdateWaitingFor = { reason: "typing" };
    try {
      for (const blocker of [...criticalBlockersList, ...(runtimeActivityBlocker ? [runtimeActivityBlocker] : [])]) {
        const result = await blocker.check();
        if (!result.blocked) continue;
        waitingFor = waitingForBlocker(blocker.id, result.reason);
        break;
      }
    } catch {
      // The gate reports a failing check itself, once nobody uses the computer.
    }
    waitBehindInput = { checkedAt: nowMs(), waitingFor };
    return waitingFor;
  }

  async function noteGateWait(evaluation: TrueIdleEvaluation): Promise<void> {
    // A sleep, or a check cut short by one: the next check answers.
    if (evaluation.blockedBy === SUSPENDED_BLOCKER_ID || evaluation.blockedBy === GATE_RESET_BLOCKER_ID) return;
    const inputOnly = evaluation.blockedBy === OS_INPUT_ACTIVE_BLOCKER_ID || evaluation.blockedBy === "recent_app_input";
    if (!inputOnly) waitBehindInput = null;
    noteWaitingFor(inputOnly ? await lookBehindInput() : waitingForBlocker(evaluation.blockedBy, evaluation.reason));
  }

  async function findBlockingCriticalSafety(blockers = automaticBlockers()): Promise<AutoApplyDeferOutcome | null> {
    for (const blocker of blockers) {
      try {
        const result = await blocker.check();
        if (!result.blocked) continue;
        noteWaitingFor(waitingForBlocker(blocker.id, result.reason));
        return mapIdleBlockerToDeferOutcome(blocker.id, result.reason);
      } catch (error) {
        noteWaitingFor({ reason: "other" });
        if (!criticalBlockerFailed) {
          criticalBlockerFailed = true;
          logger.warn("autoUpdate.critical_blocker_failed", {
            blocker: blocker.id,
            message: formatErrorMessage(error),
          });
          captureError(error, {
            level: "warning",
            tags: { area: "auto_update", step: "critical_blocker", blocker: blocker.id },
            fingerprint: ["auto_update", "critical_blocker_failed", blocker.id],
          });
        }
        return "defer_safety_check";
      }
    }
    criticalBlockerFailed = false;
    return null;
  }

  function resetAutoApplyTracking(clearPending: boolean): void {
    clearAutoApplySchedule();
    clearAutoApplyDeadline();
    trueIdleGate.reset();
    if (clearPending && snapshot.autoApplyPending) {
      patchSnapshot({ autoApplyPending: null });
    }
  }

  function scheduleActivityCheck(delayMs: number): void {
    if (!canAutoApply("idle") || activityCheckInProgress || autoApplyScheduleTimer) {
      return;
    }
    autoApplyScheduleTimer = setTimeout(() => {
      autoApplyScheduleTimer = null;
      void checkAutoApplyActivity();
    }, Math.max(0, delayMs));
    autoApplyScheduleTimer.unref?.();
  }

  function currentAutoApplyCountdownMs(): number {
    return isFastLayerUpdateKind(snapshot.updateKind)
      ? (fastLayer?.countdownMs ?? DEFAULT_FAST_LAYER_COUNTDOWN_MS)
      : autoApplyCountdownMs;
  }

  function armAutoApplyCountdown(deadlineAt = nowMs() + currentAutoApplyCountdownMs()): void {
    if (disposed || snapshot.autoApplyPending || autoApplyDeadlineTimer) return;
    patchSnapshot({ autoApplyPending: { deadlineAt } });
    autoApplyDeadlineTimer = setTimeout(() => {
      autoApplyDeadlineTimer = null;
      void applyAutoUpdateAtDeadline(deadlineAt);
    }, Math.max(0, deadlineAt - nowMs()));
    autoApplyDeadlineTimer.unref?.();
  }

  function scheduleAutomaticInstallCountdown(delayMs: number): void {
    if (!canAutoApply("immediate") || autoApplyScheduleTimer || snapshot.autoApplyPending) {
      return;
    }
    autoApplyScheduleTimer = setTimeout(() => {
      autoApplyScheduleTimer = null;
      const run = async (): Promise<void> => {
        if (!canAutoApply("immediate")) return;
        const suppressedUntil = snapshot.autoApplySuppressedUntil;
        const currentMs = nowMs();
        if (suppressedUntil != null && suppressedUntil > currentMs) {
          scheduleAutoApply(suppressedUntil - currentMs);
          return;
        }
        if (suppressedUntil != null) {
          patchSnapshot({ autoApplySuppressedUntil: null });
        }
        const criticalBlocker = await findBlockingCriticalSafety();
        if (criticalBlocker) {
          captureAutoApplyDeferred(criticalBlocker);
          if (!disposed) scheduleAutoApply(activityCheckMs);
          return;
        }
        if (!canAutoApply("immediate")) return;
        armAutoApplyCountdown();
      };
      void run();
    }, Math.max(0, delayMs));
    autoApplyScheduleTimer.unref?.();
  }

  function scheduleAutoApply(delayMs: number): void {
    if (disposed) return;
    if (autoUpdatePreferences.onlyWhenIdle) {
      scheduleActivityCheck(delayMs);
      return;
    }
    scheduleAutomaticInstallCountdown(delayMs);
  }

  function clearPendingAutoApply(): void {
    clearAutoApplyDeadline();
    if (!snapshot.autoApplyPending) return;
    patchSnapshot({ autoApplyPending: null });
  }

  async function applyAutoUpdateAtDeadline(deadlineAt: number): Promise<void> {
    if (
      disposed
      || !effectiveAutoApplyEnabled
      || !autoUpdatePreferences.automaticInstall
      || snapshot.status !== "ready"
      || snapshot.autoApplyPending?.deadlineAt !== deadlineAt
      || (snapshot.autoApplySuppressedUntil ?? 0) > nowMs()
    ) {
      return;
    }
    try {
      let canInstall: boolean;
      let deferOutcome: AutoApplyDeferOutcome | null = null;
      if (autoUpdatePreferences.onlyWhenIdle) {
        const evaluation = await trueIdleGate.evaluate();
        if (evaluation.error !== undefined) {
          logger.warn("autoUpdate.deadline_activity_check_failed", {
            blocker: evaluation.blockedBy,
            message: formatErrorMessage(evaluation.error),
          });
          captureError(evaluation.error, {
            level: "warning",
            tags: { area: "auto_update", step: "deadline_idle_gate", blocker: evaluation.blockedBy ?? "unknown" },
            fingerprint: ["auto_update", "deadline_idle_gate_failed", evaluation.blockedBy ?? "unknown"],
          });
          deferOutcome = "defer_safety_check";
        } else if (!evaluation.ready) {
          deferOutcome = evaluation.sleepGapDetected
            ? "defer_power_event"
            : mapIdleBlockerToDeferOutcome(evaluation.blockedBy, evaluation.reason);
        }
        canInstall = evaluation.ready;
      } else {
        deferOutcome = await findBlockingCriticalSafety();
        canInstall = deferOutcome === null;
      }
      if (
        disposed
        || !effectiveAutoApplyEnabled
        || !autoUpdatePreferences.automaticInstall
        || snapshot.status !== "ready"
        || snapshot.autoApplyPending?.deadlineAt !== deadlineAt
        || (snapshot.autoApplySuppressedUntil ?? 0) > nowMs()
      ) {
        return;
      }
      if (!canInstall) {
        if (deferOutcome) captureAutoApplyDeferred(deferOutcome);
        trueIdleGate.reset();
        clearPendingAutoApply();
        scheduleAutoApply(activityCheckMs);
        return;
      }
      patchSnapshot({ autoApplyPending: null });
      // Resume on: the feed refresh inside the install takes seconds after the
      // idle check, and a turn that starts meanwhile must still be continued
      // after the update. With nothing running the list is empty.
      const started = await quitAndInstall(true, { automaticInstall: true });
      if (!started) return;
      productAnalyticsService?.captureInternal({
        event: "ade_update_auto_applied",
        surface: "desktop",
      });
    } catch (error) {
      if (disposed) return;
      trueIdleGate.reset();
      clearPendingAutoApply();
      logger.warn("autoUpdate.deadline_activity_check_failed", {
        message: formatErrorMessage(error),
      });
      captureError(error, {
        level: "warning",
        tags: { area: "auto_update", step: "deadline_idle_gate" },
        fingerprint: ["auto_update", "deadline_idle_gate_unexpected_error"],
      });
      captureAutoApplyDeferred("defer_safety_check");
      scheduleAutoApply(activityCheckMs);
    }
  }

  async function checkAutoApplyActivity(): Promise<void> {
    if (activityCheckInProgress || !canAutoApply("idle")) {
      return;
    }
    const currentMs = nowMs();
    const suppressedUntil = snapshot.autoApplySuppressedUntil;
    if (suppressedUntil != null && suppressedUntil > currentMs) {
      trueIdleGate.reset();
      clearPendingAutoApply();
      scheduleAutoApply(suppressedUntil - currentMs);
      return;
    }
    if (suppressedUntil != null) {
      patchSnapshot({ autoApplySuppressedUntil: null });
    }

    activityCheckInProgress = true;
    try {
      const evaluation = await trueIdleGate.evaluate();
      if (!canAutoApply("idle")) {
        return;
      }
      if (evaluation.error !== undefined) {
        clearPendingAutoApply();
        noteWaitingFor({ reason: "other" });
        captureAutoApplyDeferred("defer_safety_check");
        if (!activityCheckFailed) {
          activityCheckFailed = true;
          logger.warn("autoUpdate.activity_check_failed", {
            blocker: evaluation.blockedBy,
            message: formatErrorMessage(evaluation.error),
          });
          captureError(evaluation.error, {
            level: "warning",
            tags: { area: "auto_update", step: "idle_gate", blocker: evaluation.blockedBy ?? "unknown" },
            fingerprint: ["auto_update", "idle_gate_failed", evaluation.blockedBy ?? "unknown"],
          });
        }
        return;
      }
      if (activityCheckFailed) {
        activityCheckFailed = false;
        logger.info("autoUpdate.activity_check_recovered");
      }
      if (evaluation.sleepGapDetected) {
        captureAutoApplyDeferred("defer_power_event");
      }
      if (!evaluation.idleNow) {
        clearPendingAutoApply();
        captureAutoApplyDeferred(mapIdleBlockerToDeferOutcome(evaluation.blockedBy, evaluation.reason));
        await noteGateWait(evaluation);
        return;
      }
      noteWaitingFor({ reason: "countdown" });
      if (snapshot.autoApplyPending || !evaluation.ready) return;
      armAutoApplyCountdown();
    } catch (error) {
      if (disposed) return;
      trueIdleGate.reset();
      clearPendingAutoApply();
      captureAutoApplyDeferred("defer_safety_check");
      if (!activityCheckFailed) {
        activityCheckFailed = true;
        logger.warn("autoUpdate.activity_check_failed", {
          message: formatErrorMessage(error),
        });
        captureError(error, {
          level: "warning",
          tags: { area: "auto_update", step: "idle_gate" },
          fingerprint: ["auto_update", "idle_gate_unexpected_error"],
        });
      }
    } finally {
      activityCheckInProgress = false;
      if (!disposed) scheduleAutoApply(activityCheckMs);
    }
  }

  function stagedArchiveStillPresent(): boolean {
    // The recorded pending file is what Squirrel.Mac / NSIS actually consume.
    // Root `update.zip` is only electron-updater's differential cache copy — a
    // leftover there must not count as the staged installer.
    if (downloadedFilePath) return isNonemptyUpdateFile(downloadedFilePath);
    if (updaterCacheDir?.trim()) return downloadedUpdateArchivePresent(updaterCacheDir);
    return true;
  }

  function stagedArchiveRestoreSucceeded(): boolean {
    return snapshot.status === "ready"
      && Boolean(snapshot.version)
      && stagedArchiveStillPresent();
  }

  function revertStagedArchiveRestore(readySnapshot: AutoUpdateSnapshot): void {
    // A failed restore must not leave a partial ZIP that looks like a staged
    // payload when downloadedFile was never recorded. Keep a still-present
    // recorded file (rebind / cache-hit) so recovery can retry native handoff.
    if (!downloadedFilePath || !isNonemptyUpdateFile(downloadedFilePath)) {
      downloadedFilePath = null;
      cleanupUpdaterCacheDir({
        updaterCacheDir,
        logger,
        reason: "staged_archive_restore_failed",
      });
    }
    patchSnapshot({
      ...readySnapshot,
      status: "ready",
      error: null,
      errorDetails: null,
    });
  }

  async function restoreStagedArchiveIfMissing(reason: string): Promise<boolean> {
    if (stagedArchiveStillPresent()) return true;
    return redownloadStagedArchive(reason);
  }

  async function redownloadStagedArchive(reason: string): Promise<boolean> {
    if (restorePromise) return restorePromise;
    archiveRestoreInProgress = true;
    restorePromise = (async () => {
      if (!updater.downloadUpdate) {
        logger.warn("autoUpdate.staged_archive_restore_unavailable", {
          reason,
          version: snapshot.version,
        });
        return false;
      }
      logger.warn("autoUpdate.staged_archive_missing", {
        reason,
        version: snapshot.version,
        archivePresent: stagedArchiveStillPresent(),
      });
      const restoreReadySnapshot = cloneSnapshot({
        ...snapshot,
        status: "ready",
        progressPercent: 100,
      });
      if (!stagedArchiveStillPresent()) {
        downloadedFilePath = null;
        cleanupUpdaterCacheDir({
          updaterCacheDir,
          logger,
          reason: "staged_archive_missing",
        });
      }
      const downloadTarget = updaterCacheDir ?? path.dirname(globalStatePath);
      if (!preflightArtifactSize()) return false;
      if (!preflightSpace("download", downloadTarget)) return false;
      currentPhase = "download";
      patchSnapshot({
        status: "downloading",
        parked: null,
        progressPercent: 0,
        totalBytes: compressedUpdateBytes,
        error: null,
        errorDetails: null,
      });
      try {
        await downloadWatchingForStall(newCancellationToken(), "restore");
      } catch (error) {
        logger.warn("autoUpdate.staged_archive_restore_failed", {
          reason,
          version: snapshot.version,
          message: formatErrorMessage(error),
          stalled: takeDownloadStalled(),
        });
        // Leftover Squirrel errors often reject downloadUpdate after
        // update-downloaded already restored the archive. Wiping here would
        // delete the ZIP the consented retry needs.
        if (stagedArchiveRestoreSucceeded()) return true;
        revertStagedArchiveRestore(restoreReadySnapshot);
        return false;
      }
      const restored = stagedArchiveRestoreSucceeded();
      if (restored) {
        logger.info("autoUpdate.staged_archive_restored", {
          reason,
          version: snapshot.version,
        });
      } else {
        logger.warn("autoUpdate.staged_archive_restore_failed", {
          reason,
          version: snapshot.version,
          status: snapshot.status,
        });
        revertStagedArchiveRestore(restoreReadySnapshot);
      }
      return restored;
    })().finally(() => {
      restorePromise = null;
      archiveRestoreInProgress = false;
    });
    return restorePromise;
  }

  async function unwindArmedInstall(rollbackReason: string): Promise<void> {
    runInstallHandoffCancel();
    clearQuitDeadline();
    installQuitArmed = false;
    clearPendingInstallUpdate();
    resetAutoApplyTracking(true);
    try {
      await rollbackQuitAndInstall?.(rollbackReason);
    } catch (error) {
      logger.error("autoUpdate.install_rollback_failed", {
        reason: rollbackReason,
        message: formatErrorMessage(error),
      });
    }
  }

  async function recoverStaleInstallHandoff(): Promise<void> {
    const readySnapshot = installReadySnapshot ?? cloneSnapshot(snapshot);
    const request = armedInstallRequest;
    logger.warn("autoUpdate.stale_handoff_recovering", {
      version: readySnapshot.version,
      resumeChats: request?.resumeChats ?? false,
      resumedChats: request?.resumedChats.length ?? 0,
    });
    await unwindArmedInstall("handoff_stale_archive");
    patchSnapshot({
      ...readySnapshot,
      status: "ready",
      latestKnownVersion: snapshot.latestKnownVersion ?? readySnapshot.latestKnownVersion,
      progressPercent: 100,
      bytesPerSecond: null,
      transferredBytes: null,
      totalBytes: null,
      error: null,
      errorDetails: null,
      parked: null,
      lastInstallFailed: null,
      autoApplyPending: null,
    });
    installReadySnapshot = null;
    try {
      const restored = await redownloadStagedArchive("stale_handoff");
      if (!restored || snapshot.status !== "ready") {
        parkReadyInstall("handoff_failed", readySnapshot);
        return;
      }
      if (quitAndInstallPromise) {
        await quitAndInstallPromise;
        return;
      }
      if (installQuitArmed) return;
      carriedResumedChats = request?.resumedChats ?? [];
      await quitAndInstall(request?.resumeChats ?? false, {
        ...(request?.requestedRemotely ? { requestedRemotely: true } : {}),
        ...(request?.closeAfterInstall ? { closeAfterInstall: true } : {}),
        ...(request?.automaticInstall ? { automaticInstall: true } : {}),
      });
    } finally {
      carriedResumedChats = [];
      staleHandoffRecoveryInProgress = false;
    }
  }

  function parkReadyInstall(
    reason: AutoUpdateInstallAbortReason,
    readySnapshot: AutoUpdateSnapshot,
  ): false {
    logger.warn("autoUpdate.install_aborted", {
      reason,
      version: readySnapshot.version,
    });
    productAnalyticsService?.captureInternal({
      event: "ade_update_install_aborted",
      surface: "desktop",
      properties: { reason },
    });
    patchSnapshot({
      ...readySnapshot,
      ...trackPatch(),
      status: "ready",
      latestKnownVersion: snapshot.latestKnownVersion ?? readySnapshot.latestKnownVersion,
      progressPercent: 100,
      bytesPerSecond: null,
      transferredBytes: null,
      totalBytes: null,
      error: null,
      errorDetails: null,
      parked: { reason, at: nowMs() },
      autoApplyPending: null,
    });
    installReadySnapshot = null;
    if (!rolloutHalted) scheduleAutoApply(0);
    return false;
  }

  async function abortInstall(
    reason: AutoUpdateInstallAbortReason,
    readySnapshot: AutoUpdateSnapshot,
  ): Promise<false> {
    await unwindArmedInstall(reason);
    return parkReadyInstall(reason, readySnapshot);
  }

  function escalateQuit(reason: "hard_deadline" | "post_staging"): void {
    if (!installQuitArmed) return;
    const blockedMs = quitBlockedMs();
    const awakeMs = quitAwakeMs;
    const blockedPhase = "app_quit";
    logger.error("autoUpdate.quit_escalated", {
      blockedPhase,
      blockedMs,
      awakeMs,
      reason,
      nativeStagingCompleted,
    });
    productAnalyticsService?.captureInternal({
      event: "ade_update_quit_escalated",
      surface: "desktop",
      properties: {
        blocked_ms: blockedMs,
        escalation_reason: reason,
        native_staging_completed: nativeStagingCompleted,
      },
    });
    // The next launch reports these: a blocked time far above the awake time
    // means the computer slept through the quit.
    notePendingInstallHandoff(`quit_escalated_${reason}`, { blockedMs, awakeMs });
    // forceQuit ends the process outright, and log writes are batched onto an
    // async stream — without this the record above dies with the process and
    // the escalation leaves no trace at all.
    logger.flushSync?.();
    forceQuit?.({ blockedPhase, blockedMs });
  }

  const quitBlockedMs = (): number => Math.max(0, nowMs() - (quitArmedAtMs ?? nowMs()));

  // One escalation timer, re-armed. Before staging completes it carries the
  // long bound; after, the short one. Two variables would imply two ways to get
  // force-quit, and there is only ever one armed at a time.
  function armEscalation(delayMs: number, reason: "hard_deadline" | "post_staging"): void {
    if (escalationTimer) clearTimeout(escalationTimer);
    const maxStepMs = Math.min(QUIT_DEADLINE_MAX_STEP_MS, Math.max(QUIT_DEADLINE_CHECK_MS, delayMs / 3));
    // Counts the awake time up to now, so the deadline armed next starts from here.
    const countAwake = () => {
      const checkedAt = nowMs();
      quitAwakeMs += Math.min(Math.max(0, checkedAt - (quitLastCheckMs ?? checkedAt)), maxStepMs);
      quitLastCheckMs = checkedAt;
    };
    countAwake();
    const armedAwakeMs = quitAwakeMs;
    const schedule = () => {
      escalationTimer = setTimeout(check, Math.min(QUIT_DEADLINE_CHECK_MS, delayMs - (quitAwakeMs - armedAwakeMs)));
      escalationTimer.unref?.();
    };
    const check = () => {
      countAwake();
      if (quitAwakeMs - armedAwakeMs < delayMs) {
        schedule();
        return;
      }
      escalationTimer = null;
      escalateQuit(reason);
    };
    schedule();
  }

  // Squirrel finished expanding and verifying the new bundle and is handing off
  // to its installer, so the remaining window is short and bounded.
  function onNativeStagingComplete(): void {
    if (!installQuitArmed || nativeStagingCompleted) return;
    nativeStagingCompleted = true;
    logger.info("autoUpdate.native_staging_complete", { elapsedMs: quitBlockedMs() });
    notePendingInstallHandoff("native_staged");
    armEscalation(quitPostStagingDeadlineMs, "post_staging");
  }

  function armQuitDeadline(): void {
    clearQuitDeadline();
    installQuitArmed = true;
    nativeStagingCompleted = false;
    quitArmedAtMs = nowMs();

    if (nativeUpdater) {
      const listener = () => onNativeStagingComplete();
      nativeUpdater.on("update-downloaded", listener);
      detachNativeStagingListener = () => {
        try {
          nativeUpdater.removeListener("update-downloaded", listener);
        } catch {
          // A detached native updater is not worth failing the install over.
        }
      };
    }

    // Observation, not enforcement: staging legitimately runs past this on a
    // large bundle or a busy disk. Killing here is what broke installs before.
    stagingSlowWarnTimer = setTimeout(() => {
      stagingSlowWarnTimer = null;
      if (!installQuitArmed || nativeStagingCompleted) return;
      logger.warn("autoUpdate.quit_staging_slow", { blockedMs: quitBlockedMs() });
    }, quitStagingSlowWarnMs);
    stagingSlowWarnTimer.unref?.();

    armEscalation(quitHardDeadlineMs, "hard_deadline");
  }

  function dismissInstalledNotice(): void {
    if (!snapshot.recentlyInstalled) return;
    const currentState = readGlobalState(globalStatePath);
    const installed = currentState.recentlyInstalledUpdate;
    // The notice and the resume are two promises. Dismissing the notice is not
    // a refusal to resume, so a continue row this install still owes a chat
    // — the launch that lands it may not have managed to arm one — outlives
    // the notice instead of being deleted with it. The record goes entirely
    // once there is nothing left to arm for.
    const unarmed = installed?.resumedChats ?? [];
    writeGlobalState(globalStatePath, {
      ...currentState,
      recentlyInstalledUpdate: installed && unarmed.length > 0
        ? { ...installed, noticeDismissedAt: now() }
        : undefined,
    });
    patchSnapshot({
      recentlyInstalled: null,
    });
  }

  /** Records that this install's post-update transaction finished (`serviceUpdatedAt`). */
  function markServiceUpdated(): void {
    let marked: RecentlyInstalledUpdate;
    try {
      const currentState = readGlobalStateForUpdate(globalStatePath);
      const installed = currentState.recentlyInstalledUpdate;
      if (!installed || installed.version !== currentVersion || installed.serviceUpdatedAt) return;
      marked = { ...installed, serviceUpdatedAt: now() };
      writeGlobalState(globalStatePath, { ...currentState, recentlyInstalledUpdate: marked });
    } catch (error) {
      // An unreadable state file. A failed write is silent (`writeGlobalState`
      // swallows it). Either way the next launch runs the transaction again:
      // slower, not wrong.
      logger.warn("autoUpdate.service_updated_mark_failed", { message: formatErrorMessage(error) });
      return;
    }
    if (snapshot.recentlyInstalled?.version === currentVersion) {
      patchSnapshot({ recentlyInstalled: { ...snapshot.recentlyInstalled, serviceUpdatedAt: marked.serviceUpdatedAt } });
    }
  }

  function runInstallHandoffCancel(): void {
    const cancel = cancelInstallHandoff;
    cancelInstallHandoff = null;
    if (!cancel) return;
    try {
      cancel();
    } catch (error) {
      logger.warn("autoUpdate.install_handoff_surface_cancel_failed", {
        message: formatErrorMessage(error),
      });
    }
  }

  // A revoked layer is already quarantined on disk. A second feed check
  // might never mention it again, so own the restart until it is safe.
  type LayerRollback = Parameters<NonNullable<FastLayerHost["revertRunningLayer"]>>[0];
  let pendingRollback: LayerRollback | null = null;
  let rollbackTimer: ReturnType<typeof setTimeout> | null = null;
  async function finishLayerRollback(rollback: LayerRollback): Promise<void> {
    if (disposed || !fastLayer?.revertRunningLayer || pendingRollback !== rollback) return;
    try {
      let blocker = await findBlockingCriticalSafety();
      if (!blocker && rollback.components.includes("desktop") && fastLayer.prepare) {
        await fastLayer.prepare({ resumeChats: false, automatic: true });
        blocker = await findBlockingCriticalSafety();
      }
      if (disposed || pendingRollback !== rollback) return;
      if (blocker || quitAndInstallPromise) return;
      pendingRollback = null;
      await fastLayer.revertRunningLayer(rollback);
    } catch (error) {
      logger.warn("autoUpdate.fast_layer_revert_failed", {
        error: scrubFreeTextThenCut(formatErrorMessage(error), 300),
      });
    } finally {
      if (!disposed && pendingRollback === rollback && !rollbackTimer) {
        rollbackTimer = setTimeout(() => {
          rollbackTimer = null;
          void finishLayerRollback(rollback);
        }, activityCheckMs);
        rollbackTimer.unref?.();
      }
    }
  }

  /**
   * Asks Traffic Cop for a signed fast layer and stages it. True when a layer
   * is ready (the full `electron-updater` download is skipped); false sends the
   * caller down the untouched full update path.
   */
  async function tryFastLayerUpdate(auth: TrafficCopAuthContext | null, userInitiated: boolean): Promise<boolean> {
    if (!fastLayer || fastLayerDisabledReason || manualInstallOnly) return false;
    // A halt blocks installs (`applyStagedFastLayer`, `canAutoApply`), never the
    // check: a fresh answer is what clears it.
    if (trackFeed.goingBackTo() || trackFeed.state().switching) return false;
    const layerWasReady = snapshot.status === "ready" && isFastLayerUpdateKind(snapshot.updateKind);
    if (snapshot.status === "ready" && !layerWasReady) return false;
    let outcome: FastLayerCheckOutcome;
    try {
      outcome = await fastLayer.checkAndStage({
        auth,
        track: trackFeed.state().selected,
        revokedVersions: revokedVersionsForPlatform(revokedReleases, trafficCopPlatform),
        skippedVersions: readSkippedVersions?.() ?? [],
        onProgress: ({ transferredBytes, totalBytes }) => {
          if (snapshot.status === "ready") return;
          patchSnapshot({
            status: "downloading",
            transferredBytes,
            totalBytes,
            progressPercent: totalBytes ? Math.min(99, Math.round((transferredBytes / totalBytes) * 100)) : null,
            error: null,
            errorDetails: null,
          });
        },
      });
    } catch (error) {
      logger.warn("autoUpdate.fast_layer_check_failed", {
        error: scrubFreeTextThenCut(formatErrorMessage(error), 300),
      });
      let layerBaseUrl: string | null = null;
      try {
        layerBaseUrl = trafficCopBaseUrl?.()?.trim() || null;
      } catch {
        layerBaseUrl = null;
      }
      const transportKind = classifyRemoteUpdateTransportFailure(error, layerBaseUrl);
      if (transportKind) {
        sendSentryLog("warn", "auto_update.remote_transport_failure", {
          area: "auto_update",
          step: "fast_layer_check",
          kind: transportKind,
          code: describeFetchTransportFailure(error) ?? transportKind,
        });
      } else {
        captureError(error, {
          level: "warning",
          tags: { area: "auto_update", step: "fast_layer_check" },
          fingerprint: ["auto_update", "fast_layer_check_threw"],
        });
      }
      outcome = { kind: "fallback", stage: "stage", reason: "threw" };
    }
    if (outcome.kind === "staged") {
      const staged = outcome.staged;
      stagedFastLayer = staged;
      patchSnapshot({
        status: "ready",
        ...applyUpdateInfo({ version: staged.version }, releaseNotesBaseUrl),
        updateKind: snapshotKindForLayer(staged.kind),
        downloadBytes: staged.downloadBytes,
        progressPercent: 100,
        bytesPerSecond: null,
        transferredBytes: null,
        totalBytes: null,
        parked: null,
        lastCheckedAt: nowMs(),
        checkFailure: null,
      });
      return true;
    }
    // Traffic Cop answered without a halt (the policy did not report one either,
    // or this check would not run): a halt recorded by an earlier answer is over.
    if (rolloutHalted && outcome.kind !== "halted" && outcome.kind !== "unavailable") {
      rolloutHalted = null;
      patchSnapshot(trackPatch());
    }
    // A halt blocks every install (layer or full) until a later policy or feed
    // answer clears it; the staged files stay on disk.
    if (outcome.kind === "halted") {
      rolloutHalted = { reason: null };
      resetAutoApplyTracking(true);
      captureUpdateBlockedAnalytics("halted");
      patchSnapshot(trackPatch());
    }
    // A transient answer (Traffic Cop unreachable, signed out, halted) says
    // nothing about the staged layer: keep it ready and skip the full download.
    if (layerWasReady && stagedFastLayer && (outcome.kind === "unavailable" || outcome.kind === "halted")) {
      patchSnapshot({ lastCheckedAt: nowMs() });
      return true;
    }
    if (outcome.kind === "running_layer_reverted") {
      logger.warn("autoUpdate.fast_layer_running_reverted", {
        reason: outcome.reason,
        components: outcome.components,
      });
      stagedFastLayer = null;
      patchSnapshot({
        status: "idle",
        version: null,
        updateKind: undefined,
        downloadBytes: null,
        progressPercent: null,
        transferredBytes: null,
        totalBytes: null,
        lastCheckedAt: nowMs(),
        checkFailure: null,
      });
      if (fastLayer.revertRunningLayer) {
        pendingRollback = {
          components: [...new Set([...(pendingRollback?.components ?? []), ...outcome.components])],
          reason: outcome.reason,
          userInitiated,
        };
        if (rollbackTimer) clearTimeout(rollbackTimer);
        rollbackTimer = null;
        await finishLayerRollback(pendingRollback);
      }
      return true;
    }
    // No layer this time: forget a staged one and leave the full path a clean slate.
    if (layerWasReady || stagedFastLayer || snapshot.status === "downloading") {
      stagedFastLayer = null;
      patchSnapshot({
        status: layerWasReady ? "idle" : "checking",
        version: null,
        updateKind: undefined,
        downloadBytes: null,
        progressPercent: null,
        transferredBytes: null,
        totalBytes: null,
      });
    }
    return false;
  }

  /**
   * Applies a staged fast layer. Unsaved editors and dictation hold it (a
   * reload or relaunch would lose them) unless a person on this computer
   * confirmed that loss (`unsavedWorkConfirmed`); an automatic apply
   * re-checks True Idle.
   * A renderer-only layer reloads the windows in place; a Brain-only layer
   * restarts the Brain; a Desktop layer writes the pending install (workspace,
   * resumed chats, `automatic`) and relaunches. Any failure falls back to the
   * full update for the rest of this launch.
   */
  async function applyStagedFastLayer(
    staged: StagedLayerRelease,
    resumeChats: boolean,
    options: {
      requestedRemotely?: boolean;
      closeAfterInstall?: boolean;
      automaticInstall?: boolean;
      unsavedWorkConfirmed?: boolean;
    },
  ): Promise<boolean> {
    if (!fastLayer) return false;
    resetAutoApplyTracking(true);
    const automatic = options.automaticInstall === true || options.closeAfterInstall === true;
    if (isVersionRevoked(staged.version) || trackFeed.isSkippedVersion(staged.version)) {
      clearRevokedStagedUpdate("pre_apply_revoked", staged.version);
      return false;
    }
    if (rolloutHalted) return false;
    // Unsaved edits and dictation hold every apply except one a person
    // confirmed on this computer after being told unsaved edits may be lost
    // (the install dialog, the app menu, the update-required screen), as a
    // manual full update does. A remote or CLI request and the one-click
    // apply or reload keep the hold.
    const lossConfirmedHere = options.unsavedWorkConfirmed === true
      && !automatic
      && options.requestedRemotely !== true;
    // An automatic apply waits for what an automatic install waits for; a quit already closes the windows.
    const applyBlockers = automatic && !(options.closeAfterInstall && isWindowOnlyUpdate())
      ? automaticBlockers()
      : criticalBlockersList;
    const critical = lossConfirmedHere ? null : await findBlockingCriticalSafety(applyBlockers);
    if (critical) {
      logger.info("autoUpdate.fast_layer_apply_blocked", { version: staged.version, outcome: critical });
      if (options.automaticInstall) {
        captureAutoApplyDeferred(critical);
        scheduleAutoApply(activityCheckMs);
      }
      return false;
    }
    if (options.automaticInstall && autoUpdatePreferences.onlyWhenIdle) {
      const evaluation = await trueIdleGate.evaluate();
      if (evaluation.error !== undefined || !evaluation.idleNow) {
        captureAutoApplyDeferred(evaluation.error !== undefined
          ? "defer_safety_check"
          : mapIdleBlockerToDeferOutcome(evaluation.blockedBy, evaluation.reason));
        trueIdleGate.reset();
        scheduleAutoApply(activityCheckMs);
        return false;
      }
    }
    if (options.closeAfterInstall) {
      // Install on Quit: activate now and let the plain quit continue; the
      // next launch boots the layer and shows the quiet "Updated to" pill.
      let pendingBeforeQuit: FastLayerPendingSnapshot | null = null;
      if (staged.kind === "desktop_and_brain") {
        pendingBeforeQuit = writeFastLayerPendingInstall({
          globalStatePath,
          fromVersion: currentVersion,
          targetVersion: staged.version,
          releaseNotesUrl: snapshot.releaseNotesUrl,
          requestedAt: now(),
          automatic: true,
          restoreWorkspace: false,
        });
      }
      let appliedOnQuit: { ok: boolean; reason?: string };
      try {
        appliedOnQuit = await fastLayer.apply({ staged, automatic: true, onQuit: true });
      } catch (error) {
        appliedOnQuit = { ok: false, reason: scrubFreeTextThenCut(formatErrorMessage(error), 120) };
      }
      logger.info("autoUpdate.fast_layer_applied_on_quit", { version: staged.version, ok: appliedOnQuit.ok });
      if (appliedOnQuit.ok) stagedFastLayer = null;
      else if (pendingBeforeQuit) restoreFastLayerPendingInstall(globalStatePath, pendingBeforeQuit);
      return false;
    }
    const readySnapshot = cloneSnapshot(snapshot);
    const relaunches = staged.kind === "desktop_and_brain";
    patchSnapshot({
      status: "installing",
      progressPercent: 100,
      error: null,
      errorDetails: null,
      parked: null,
      lastInstallFailed: null,
      autoApplyPending: null,
    });
    let stateBeforeApply: FastLayerPendingSnapshot | null = null;
    if (relaunches) {
      let resumedChats: UpdateInterruptedChat[] = [];
      try {
        resumedChats = (await fastLayer.prepare?.({
          resumeChats, automatic, ...(options.requestedRemotely ? { requestedRemotely: true } : {}),
        })) ?? [];
      } catch (error) {
        if (error instanceof InstallOnQuitDeferredError) {
          logger.info("autoUpdate.fast_layer_prepare_deferred", { version: staged.version });
        } else {
          logger.warn("autoUpdate.fast_layer_prepare_failed", { message: formatErrorMessage(error) });
        }
        patchSnapshot({ ...readySnapshot, autoApplyPending: null });
        if (options.automaticInstall) scheduleAutoApply(activityCheckMs);
        return false;
      }
      // Saving drafts can take seconds. The brain is still reachable until apply.
      // A person confirmed a remote update with its running chats listed, so
      // only unsaved edits and dictation hold it.
      if (automatic || options.requestedRemotely) {
        const blocker = await findBlockingCriticalSafety(automatic ? automaticBlockers() : criticalBlockersList);
        if (blocker) {
          captureAutoApplyDeferred(blocker);
          patchSnapshot({ ...readySnapshot, autoApplyPending: null });
          return false;
        }
      }
      stateBeforeApply = writeFastLayerPendingInstall({
        globalStatePath,
        fromVersion: currentVersion,
        targetVersion: staged.version,
        releaseNotesUrl: snapshot.releaseNotesUrl,
        requestedAt: now(),
        requestedRemotely: options.requestedRemotely,
        automatic,
        resumedChats,
        restoreWorkspace: true,
      });
    }
    logger.info("autoUpdate.fast_layer_apply", { version: staged.version, kind: staged.kind, automatic });
    let applied: { ok: boolean; reason?: string };
    try {
      applied = await fastLayer.apply({ staged, automatic });
    } catch (error) {
      applied = { ok: false, reason: scrubFreeTextThenCut(formatErrorMessage(error), 120) };
    }
    if (!applied.ok) {
      if (stateBeforeApply) restoreFastLayerPendingInstall(globalStatePath, stateBeforeApply);
      stagedFastLayer = null;
      fastLayerDisabledReason = applied.reason ?? "apply_failed";
      logger.warn("autoUpdate.fast_layer_apply_failed_fallback_full", {
        version: staged.version,
        reason: fastLayerDisabledReason,
      });
      patchSnapshot({
        ...preservedOrIdlePatch("idle"),
        status: "idle",
        version: null,
        updateKind: undefined,
        downloadBytes: null,
      });
      void runUpdateCheck(false);
      return false;
    }
    stagedFastLayer = null;
    if (relaunches) return true;
    // Applied in place: a renderer-only layer is now what the windows show; a
    // Brain-only layer changed only the background service.
    const rendererOnly = staged.kind === "renderer_only";
    let recentlyInstalled = snapshot.recentlyInstalled;
    if (rendererOnly) {
      const installed: RecentlyInstalledUpdate = {
        version: staged.version,
        installedAt: now(),
        fromVersion: snapshot.currentVersion,
        releaseNotesUrl: snapshot.releaseNotesUrl,
        githubReleaseUrl: null,
        ...(automatic ? { automatic: true } : {}),
      };
      recentlyInstalled = withGithubReleaseUrl(installed, releaseRepository);
      try {
        if (recentlyInstalled) writeRendererLayerInstalledRecord(globalStatePath, recentlyInstalled);
      } catch (error) {
        logger.warn("autoUpdate.fast_layer_installed_record_failed", { message: formatErrorMessage(error) });
      }
    }
    patchSnapshot({
      ...preservedOrIdlePatch("idle"),
      status: "idle",
      version: null,
      latestKnownVersion: staged.version,
      updateKind: undefined,
      downloadBytes: null,
      progressPercent: null,
      ...(rendererOnly ? { currentVersion: staged.version } : {}),
      recentlyInstalled,
      activeFastLayer: readActiveFastLayer(),
    });
    return true;
  }

  async function quitAndInstall(
    resumeChats = false,
    options: {
      requestedRemotely?: boolean;
      /**
       * The person quit with automatic install on: the launch that lands this
       * install restarts the service on the new build and closes again.
       */
      closeAfterInstall?: boolean;
      /**
       * Triggered automatically (no explicit user click). Re-checks safety
       * blockers after the slow feed refresh and before any destructive step so
       * newly opened unsaved edits or dictation are never silently wiped.
       */
      automaticInstall?: boolean;
      /**
       * A person on this computer confirmed that unsaved edits may be lost
       * (the install dialog, the app menu, the update-required screen). Only
       * a fast layer reads it; see `applyStagedFastLayer`.
       */
      unsavedWorkConfirmed?: boolean;
    } = {},
  ): Promise<boolean> {
    if (manualInstallOnly || cancellingTrackSwitch) return false;
    // Mirrors checkPromise: collapse concurrent IPC/idle-timer calls onto one
    // transaction so cleanup, rollback, and native handoff cannot race.
    if (quitAndInstallPromise) return quitAndInstallPromise;
    if (stagedFastLayer && isFastLayerUpdateKind(snapshot.updateKind) && snapshot.status === "ready") {
      quitAndInstallPromise = applyStagedFastLayer(stagedFastLayer, resumeChats, options).finally(() => {
        quitAndInstallPromise = null;
        // canAutoApply rejects scheduling while this transaction is in flight.
        if (options.automaticInstall && snapshot.status === "ready") scheduleAutoApply(activityCheckMs);
      });
      return quitAndInstallPromise;
    }
    const waitingForRestore = restorePromise != null
      && (snapshot.status === "ready" || snapshot.status === "downloading");
    if (!waitingForRestore && (snapshot.status !== "ready" || !snapshot.version)) {
      return false;
    }
    const matchesApprovedVersion = () => !approvedTrackSwitchVersion || snapshot.version === approvedTrackSwitchVersion;
    if (!matchesApprovedVersion()) return false;
    const originalReadySnapshot = snapshot.status === "ready"
      ? cloneSnapshot(snapshot)
      : cloneSnapshot({
          ...snapshot,
          status: "ready",
          progressPercent: 100,
        });
    if (!originalReadySnapshot.version) return false;
    resetAutoApplyTracking(true);
    let autoApplyDeferred = false;
    const run = async (): Promise<boolean> => {
      if (!staleHandoffRecoveryInProgress) {
        staleHandoffRecoveriesThisInstall = 0;
      }
      if (restorePromise) {
        const restored = await restorePromise;
        if (!restored || snapshot.status !== "ready" || !snapshot.version) {
          return await abortInstall("refresh_failed", originalReadySnapshot);
        }
      }
      if (snapshot.status !== "ready" || !snapshot.version) return false;
      currentPhase = "verification";
      const refreshSucceeded = await refreshReadyUpdateBeforeInstall();
      if (!refreshSucceeded) {
        if (!trackFeed.goingBackTo() && (rolloutHalted || isVersionRevoked(originalReadySnapshot.version))) {
          if (isVersionRevoked(originalReadySnapshot.version)) {
            clearRevokedStagedUpdate("pre_install_refresh_revoked", originalReadySnapshot.version);
          }
          return false;
        }
        return await abortInstall("refresh_failed", originalReadySnapshot);
      }
      const installVersion = snapshot.version;
      if (!installVersion) {
        return await abortInstall("refresh_failed", originalReadySnapshot);
      }
      if (!trackFeed.goingBackTo() && isVersionRevoked(installVersion)) {
        logger.warn("autoUpdate.install_blocked_revoked", { version: installVersion });
        clearRevokedStagedUpdate("pre_install_revoked", installVersion);
        captureUpdateBlockedAnalytics("revoked");
        return false;
      }
      if (!trackFeed.goingBackTo() && trackFeed.isSkippedVersion(installVersion)) {
        logger.warn("autoUpdate.install_blocked_skipped", { version: installVersion });
        clearRevokedStagedUpdate("pre_install_skipped", installVersion);
        return false;
      }
      if (!trackFeed.goingBackTo() && rolloutHalted) {
        logger.info("autoUpdate.install_blocked_halted", { version: installVersion, reason: rolloutHalted.reason });
        captureUpdateBlockedAnalytics("halted");
        return false;
      }
      if (!stagedArchiveStillPresent()) {
        const restored = await restoreStagedArchiveIfMissing("install_preflight");
        if (!restored || snapshot.status !== "ready" || !snapshot.version) {
          return await abortInstall("refresh_failed", originalReadySnapshot);
        }
      }
      if (!matchesApprovedVersion()) {
        logger.warn("autoUpdate.track_switch_archive_changed", { approvedVersion: approvedTrackSwitchVersion, version: snapshot.version });
        return parkReadyInstall("refresh_failed", cloneSnapshot(snapshot));
      }
      installReadySnapshot = cloneSnapshot(snapshot);
      currentPhase = "staging";
      if (!preflightSpace("install", installTargetPath)) {
        return await abortInstall("install_preflight_failed", installReadySnapshot);
      }
      if (options.automaticInstall || options.requestedRemotely) {
        // The feed refresh and archive restore above can take several seconds;
        // re-check before any destructive prepare step so a newly synced manual
        // policy or work started in the meantime is never silently overridden.
        if (options.automaticInstall && !autoUpdatePreferences.automaticInstall) {
          logger.info("autoUpdate.auto_apply_cancelled_manual_policy", { version: installVersion });
          trueIdleGate.reset();
          installReadySnapshot = null;
          return false;
        }
        let deferOutcome: AutoApplyDeferOutcome | null = null;
        if (options.automaticInstall && autoUpdatePreferences.onlyWhenIdle) {
          const evaluation = await trueIdleGate.evaluate();
          if (evaluation.error !== undefined) {
            logger.warn("autoUpdate.prepare_activity_check_failed", {
              blocker: evaluation.blockedBy,
              message: formatErrorMessage(evaluation.error),
            });
            captureError(evaluation.error, {
              level: "warning",
              tags: { area: "auto_update", step: "pre_prepare_idle_gate", blocker: evaluation.blockedBy ?? "unknown" },
              fingerprint: ["auto_update", "pre_prepare_idle_gate_failed", evaluation.blockedBy ?? "unknown"],
            });
            deferOutcome = "defer_safety_check";
          } else if (!evaluation.idleNow) {
            deferOutcome = mapIdleBlockerToDeferOutcome(evaluation.blockedBy, evaluation.reason);
          }
        } else {
          // Running chats hold only an automatic install; a remote one continues them.
          deferOutcome = await findBlockingCriticalSafety(options.automaticInstall ? automaticBlockers() : criticalBlockersList);
        }
        if (deferOutcome) {
          autoApplyDeferred = true;
          logger.info("autoUpdate.auto_apply_deferred_before_prepare", { version: installVersion, outcome: deferOutcome });
          captureAutoApplyDeferred(deferOutcome);
          trueIdleGate.reset();
          installReadySnapshot = null;
          return false;
        }
      }
      let resumedChats: UpdateInterruptedChat[] = [];
      try {
        const prepareResult = await waitForInstallStep(
          Promise.resolve(beforeQuitAndInstall?.(resumeChats, {
            closeAfterInstall: options.closeAfterInstall === true,
            ...(options.automaticInstall ? { automaticInstall: true } : {}),
            ...(options.requestedRemotely ? { requestedRemotely: true } : {}),
          })),
          "install",
          `${BRAND.NAME} could not prepare to quit for the update. Try again.`,
          prepareWatchdogMs,
        );
        if (!prepareResult.completed) {
          reportDesktopFailure(["handoff", "prepare_failed"], updateProgress());
          return await abortInstall("prepare_timeout", installReadySnapshot);
        }
        resumedChats = Array.isArray(prepareResult.value) ? prepareResult.value : [];
        // A stale-handoff retry keeps the chats the first attempt stopped.
        if (carriedResumedChats.length > 0) {
          const listed = new Set(resumedChats.map((chat) => chat.sessionId));
          resumedChats = [...resumedChats, ...carriedResumedChats.filter((chat) => !listed.has(chat.sessionId))];
        }
      } catch (error) {
        if (error instanceof InstallOnQuitDeferredError) {
          // Work or unsaved edits started while preparing. Not a failed install:
          // leave the update ready and let the caller/idle scheduler retry later.
          autoApplyDeferred = options.automaticInstall === true;
          await unwindArmedInstall(options.automaticInstall ? "auto_apply_safety_blocked" : "quit_install_deferred");
          installReadySnapshot = null;
          return false;
        }
        const message = formatErrorMessage(error);
        if (!expectedUpdateExit(message)) reportDesktopFailure(["handoff", "prepare_failed"], updateProgress());
        logger.warn("autoUpdate.prepare_quit_and_install_failed", {
          version: installVersion,
          message,
        });
        return await abortInstall("prepare_failed", installReadySnapshot);
      }
      if (!matchesApprovedVersion()) return await abortInstall("refresh_failed", cloneSnapshot(snapshot));
      if (options.automaticInstall || options.requestedRemotely) {
        // The service brain has already stopped. main checks it immediately
        // before that stop, so only local blockers can be sampled here.
        const postPrepareBlocker = await findBlockingCriticalSafety(criticalBlockersList);
        if (postPrepareBlocker) {
          autoApplyDeferred = true;
          logger.info("autoUpdate.auto_apply_deferred_after_prepare", { version: installVersion, outcome: postPrepareBlocker });
          captureAutoApplyDeferred(postPrepareBlocker);
          await unwindArmedInstall("auto_apply_safety_blocked");
          installReadySnapshot = null;
          return false;
        }
      }
      const stateBeforeInstall = readGlobalState(globalStatePath);
      // This install supersedes the record of the last one, and with it any
      // continue row that record still owed a chat no project would claim. A
      // chat that is gone is the usual reason, and one still mid-turn is queued
      // again by this install — but a resume the user asked for must never go
      // quiet, so a chat this install does NOT carry forward is named.
      const carriedForwardResumes = new Set(resumedChats.map((chat) => chat.sessionId));
      const droppedResumes = (stateBeforeInstall.recentlyInstalledUpdate?.resumedChats ?? [])
        .filter((chat) => !carriedForwardResumes.has(chat.sessionId));
      if (droppedResumes.length > 0) {
        logger.warn("autoUpdate.install_superseded_unarmed_resumes", {
          chats: droppedResumes.length,
        });
      }
      const isAutomaticInstall = options.automaticInstall === true || options.closeAfterInstall === true;
      const rollbackFromVersion = shellVersion?.trim() || currentVersion;
      writeGlobalState(globalStatePath, {
        ...stateBeforeInstall,
        pendingInstallUpdate: {
          fromVersion: rollbackFromVersion,
          targetVersion: snapshot.version ?? installVersion,
          releaseNotesUrl: snapshot.releaseNotesUrl,
          requestedAt: now(),
          ...(options.requestedRemotely ? { requestedRemotely: true } : {}),
          ...(options.closeAfterInstall ? { closeAfterInstall: true } : {}),
          ...(isAutomaticInstall ? { automatic: true } : {}),
          ...(resumedChats.length > 0 ? { resumedChats } : {}),
        },
        recentlyInstalledUpdate: undefined,
        restoreUpdateWorkspaceOnLaunch: true,
      });
      armedInstallRequest = {
        resumeChats,
        requestedRemotely: options.requestedRemotely === true,
        closeAfterInstall: options.closeAfterInstall === true,
        automaticInstall: options.automaticInstall === true,
        resumedChats,
      };
      logger.info("autoUpdate.quit_and_install", { version: snapshot.version ?? installVersion });
      patchSnapshot({
        status: "installing",
        progressPercent: 100,
        error: null,
        errorDetails: null,
        parked: null,
        // This attempt supersedes the notice about the previous one.
        lastInstallFailed: null,
        autoApplyPending: null,
      });
      try {
        currentPhase = "install";
        // Started before the quit deadline is armed, so whatever the hook
        // costs is not counted as quitting.
        runInstallHandoffCancel();
        try {
          await onBeforeInstallHandoff?.({
            currentVersion,
            targetVersion: snapshot.version ?? installVersion,
            downloadedFilePath,
            downloadedSha512Base64: downloadedFileSha512,
          });
        } catch (error) {
          logger.warn("autoUpdate.before_install_handoff_failed", {
            version: snapshot.version ?? installVersion,
            message: formatErrorMessage(error),
          });
        }
        try {
          // A quit-install gets it too: on Windows it is also what keeps a copy
          // of ADE opened by hand mid-install from starting and being killed.
          cancelInstallHandoff = onInstallHandoff?.({
            version: snapshot.version ?? installVersion,
            installerPath: downloadedFilePath,
            closeAfterInstall: options.closeAfterInstall === true,
          }) ?? null;
        } catch (error) {
          // The window is a courtesy; the install goes ahead without it.
          logger.warn("autoUpdate.install_handoff_surface_failed", {
            message: formatErrorMessage(error),
          });
        }
        // The preparation hook has already captured chat state and completed
        // any service-brain uninstall. Only this desktop's owned child is
        // stopped here, just before electron-updater starts quitting the app.
        if (platform === "win32" && stopOwnedRuntimeCooperatively) {
          // The native handoff can fail and leave ADE open, so this preparatory
          // stop must not permanently close the pool's connection admission.
          await stopOwnedRuntimeCooperatively({ closeAdmission: false });
          logger.info("autoUpdate.owned_runtime_stop_before_quit_done", {
            version: snapshot.version ?? installVersion,
          });
        }
        // A Linux .deb installs here, before the quit deadline is armed: the
        // polkit prompt waits on the person, and the deadline must not
        // force-quit in the middle of dpkg. A failure lands in the catch below.
        if (updater.installDebInBackground) {
          updater.quitAndInstallCalled = false;
          backgroundInstallInProgress = true;
          try {
            await updater.installDebInBackground();
          } finally {
            backgroundInstallInProgress = false;
          }
        }
        // Mark the quit before entering electron-updater: it calls app.quit()
        // synchronously, and ADE's before-quit handler must recognize this
        // consented path instead of opening the normal quit confirmation.
        armQuitDeadline();
        notePendingInstallHandoff("quit_started");
        // NSIS BaseUpdater latches quitAndInstallCalled on the first call and
        // silently ignores later ones. A parked retry or stale-handoff recovery
        // must clear that latch or Windows never launches the installer again.
        updater.quitAndInstallCalled = false;
        // `isSilent` MUST be true on Windows, and it is what makes the relaunch
        // happen at all. ADE's NSIS target is `oneClick: false`, so the
        // installer is the assisted one, and app-builder-lib's
        // `installSection.nsh` starts the app from exactly one place:
        //
        //   !else  # assisted
        //     ${if} ${isForceRun}
        //     ${andIf} ${Silent}
        //       !insertmacro doStartApp
        //
        // `--force-run` was never the missing piece: `isForceRunAfter` only
        // reaches the installer when `isSilent` is true
        // (`BaseUpdater.quitAndInstall` substitutes `autoRunAppAfterInstall`
        // otherwise), and that defaults to true, so the flag was passed either
        // way. `${Silent}` is the half that was false, and without it
        // `doStartApp` cannot run. The other route, the finish page's run
        // checkbox, is not even compiled in: `runAfterFinish: false` defines
        // `HIDE_RUN_AFTER_FINISH`. So no path could relaunch ADE — the "it never
        // comes back" half of the Windows update complaint — and the installer's
        // pages sat on screen waiting for a click (~146 s of the last update,
        // between the last file written and the app starting).
        //
        // macOS ignores both flags for this purpose; its updater relaunches on
        // its own.
        updater.quitAndInstall(true, true);
        return true;
      } catch (error) {
        const message = formatErrorMessage(error);
        // A .deb failure can be a refused polkit prompt.
        if (!updater.installDebInBackground && !expectedUpdateExit(message)) {
          reportDesktopFailure(["handoff", "handoff_failed"], updateProgress());
        }
        logger.warn("autoUpdate.quit_and_install_failed", {
          version: snapshot.version ?? installVersion,
          message,
        });
        return await abortInstall("handoff_failed", installReadySnapshot);
      }
    };
    quitAndInstallPromise = run().finally(() => {
      quitAndInstallPromise = null;
      if (snapshot.status === "ready" && !rolloutHalted) {
        scheduleAutoApply(autoApplyDeferred ? activityCheckMs : 0);
      }
    });
    return quitAndInstallPromise;
  }

  /**
   * The remedy for a `network_stuck` check: a relaunch has cleared it every
   * time. main.ts owns the quit warnings and the relaunch itself.
   */
  async function requestRelaunch(): Promise<boolean> {
    logger.info("autoUpdate.relaunch_requested", {
      status: snapshot.status,
      kind: snapshot.errorDetails?.kind ?? null,
    });
    if (!relaunchApp) return false;
    return relaunchApp();
  }

  const startupTimer = autoCheckEnabled ? setTimeout(checkForUpdates, startupDelayMs) : null;
  const periodicTimer = autoCheckEnabled ? setInterval(checkForUpdates, periodicCheckMs) : null;

  function discardUpdateForOtherTrack(target: UpdateTrack): void {
    if (!snapshot.version || updateTrackOfVersion(snapshot.version) === target) return;
    logger.info("autoUpdate.track_switch_discarded_staged_update", { version: snapshot.version, target });
    downloadedFilePath = null;
    compressedUpdateBytes = null;
    compressedUpdateVersion = null;
    cleanupUpdaterCacheDir({ updaterCacheDir, logger, reason: "track_switch" });
    patchSnapshot({ ...createEmptyAutoUpdateSnapshot(currentVersion), recentlyInstalled: snapshot.recentlyInstalled });
  }

  /** Cancel a refused remote switch, including one whose feed request is still running. */
  function cancelTrackSwitch(target: UpdateTrack): void {
    if (trackFeed.state().switching !== target || cancellingTrackSwitch || quitAndInstallPromise || installQuitArmed) return;
    cancellingTrackSwitch = target;
    const finish = (): void => {
      if (!disposed && trackFeed.state().switching === target) {
        trackFeed.beginSwitch(trackFeed.runningTrack);
        approvedTrackSwitchVersion = undefined;
        discardUpdateForOtherTrack(trackFeed.runningTrack);
        patchSnapshot(trackPatch());
        logger.info("autoUpdate.track_switch_cancelled", { target });
      }
      cancellingTrackSwitch = null;
    };
    // Let the in-flight request finish writing before removing its archive.
    // The install path is blocked while this cleanup is pending.
    const pending = checkPromise ?? restorePromise;
    if (pending) void pending.then(finish, finish);
    else finish();
  }

  /**
   * Moves this machine to `target`. The caller runs the database guard first
   * (it needs the brain) and calls this only for an allowed switch.
   *
   * The choice is saved by the build the switch installs, once that install
   * has landed (see `landedTrackSwitch`). Until then it lives only in this
   * launch, so a machine that quits before the restart, or whose install
   * fails, stays wholly on its old track: the brain and the CLI never act on a
   * half-made switch.
   * Choosing the running build's track again cancels a switch that has not
   * installed yet.
   */
  function startTrackSwitch(target: UpdateTrack, approvedVersion?: string): UpdateTrackSwitchResult {
    if (manualInstallOnly) return { ok: false, target, reason: "This Linux installation must be updated manually." };
    if (!writeSelectedTrack) {
      return { ok: false, target, reason: "This build can't change its update track." };
    }
    if (snapshot.status === "installing" || quitAndInstallPromise != null || installQuitArmed) {
      return { ok: false, target, reason: `An update is installing. Try again when ${BRAND.NAME} has restarted.` };
    }
    if (snapshot.status === "downloading" || snapshot.status === "checking" || cancellingTrackSwitch) {
      return { ok: false, target, reason: `${BRAND.NAME} is still handling an update check. Try again in a moment.` };
    }
    if (trackFeed.goingBackTo()) {
      return { ok: false, target, reason: `${BRAND.NAME} is going back to the version it came from. Switch tracks after it restarts.` };
    }
    // Back to the running track is saved now: it clears a switch that did not
    // finish. A move to the other track is saved by the build it installs,
    // once that install landed (`landedTrackSwitch`), so quitting before the
    // restart changes nothing.
    if (target === trackFeed.runningTrack) {
      try {
        writeSelectedTrack(target);
      } catch (error) {
        return { ok: false, target, reason: `${BRAND.NAME} couldn't save the choice: ${formatErrorMessage(error)}` };
      }
    }
    const previousSelected = trackFeed.state().selected;
    // Preserve a remote approval if someone selects the same pending track locally.
    approvedTrackSwitchVersion = target === trackFeed.runningTrack
      ? undefined
      : approvedVersion ?? approvedTrackSwitchVersion;
    trackFeed.beginSwitch(target);
    // A staged update from the other track must never install after the
    // choice changed (for example a beta download, then "Stable" again).
    if (snapshot.status === "ready") discardUpdateForOtherTrack(target);
    patchSnapshot(trackPatch());
    logger.info("autoUpdate.track_switch_started", { from: previousSelected, target, runningTrack: trackFeed.runningTrack });
    if (trackFeed.state().switching) {
      productAnalyticsService?.captureInternal({
        event: "ade_feature_used",
        surface: "desktop",
        properties: { feature: "updates", action: "track_switch", outcome: target === "beta" ? "to_beta" : "to_stable" },
        // At most one accepted switch event per direction per hour per install.
        dedupeKey: `update_track_switch:${target}`,
        minimumIntervalMs: 60 * 60 * 1000,
      });
      void runUpdateCheck(true);
    }
    return { ok: true, target };
  }

  /**
   * Downloads `version`, the build this machine ran before the update that
   * could not start (`startupRecovery.ts`), from that build's own release.
   * Only that exact build is accepted, older or not. The install itself is
   * the ordinary `quitAndInstall`, once the snapshot is `ready` for it; the
   * caller puts the database copies back in `beforeQuitAndInstall`.
   */
  async function startGoBack(version: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (manualInstallOnly) return { ok: false, reason: "This Linux installation must be updated manually." };
    if (snapshot.status === "installing" || quitAndInstallPromise != null || installQuitArmed) {
      return { ok: false, reason: `An update is installing. Wait for ${BRAND.NAME} to restart.` };
    }
    // A check, its download, or a staged-archive restore already running
    // finishes first, on the feed it started on; whatever it staged is dropped
    // below. Both downloads live inside these two promises. Nothing awaits
    // between the last one settling and `beginGoBack`, so no new one can start
    // on the old feed in between.
    while (checkPromise || restorePromise) {
      await Promise.allSettled([checkPromise, restorePromise].filter((pending) => pending != null));
    }
    const stagedOther = snapshot.version != null
      && snapshot.version !== version
      && (snapshot.status === "ready" || snapshot.status === "error" || downloadedFilePath != null);
    if (stagedOther) {
      logger.info("autoUpdate.go_back_discarded_staged_update", { version: snapshot.version, target: version });
      downloadedFilePath = null;
      compressedUpdateBytes = null;
      compressedUpdateVersion = null;
      cleanupUpdaterCacheDir({ updaterCacheDir, logger, reason: "go_back" });
      patchSnapshot({ ...createEmptyAutoUpdateSnapshot(currentVersion), recentlyInstalled: snapshot.recentlyInstalled });
    }
    approvedTrackSwitchVersion = undefined;
    trackFeed.beginGoBack(version, `https://github.com/${releaseRepository}/releases/download/v${version}/`);
    patchSnapshot(trackPatch());
    logger.info("autoUpdate.go_back_started", { version, currentVersion });
    if (snapshot.status === "ready" && snapshot.version === version) return { ok: true };
    void runUpdateCheck(true);
    return { ok: true };
  }

  return {
    checkForUpdates,
    refreshPolicy: async (): Promise<void> => {
      await refreshTrafficCopPolicyInternal();
    },
    setCompatHold: (next: { target: UpdateTrack; reason: string } | null): void => {
      compatHold = next;
      patchSnapshot(trackPatch());
    },
    startTrackSwitch,
    cancelTrackSwitch,
    startGoBack,
    getSnapshot(): AutoUpdateSnapshot {
      return cloneSnapshot(snapshot);
    },
    getPreferences: readPreferences,
    /** A person's choice for this computer alone. `setDesktopInstallTiming` also saves it to the account. */
    setPreferences(next: unknown): AutoUpdatePreferences {
      installTimingEdits += 1;
      const asked = (next && typeof next === "object" ? next : {}) as AutoUpdatePreferencesPatch;
      const nextTiming = installTimingFromPatch(next, { installTiming, onlyWhenIdle: preferredOnlyWhenIdle });
      if (nextTiming === "manual" && typeof asked.onlyWhenIdle === "boolean") {
        preferredOnlyWhenIdle = asked.onlyWhenIdle;
        machineSettings.set("updates.onlyWhenIdle", preferredOnlyWhenIdle);
      }
      // Picking a choice here ends this computer's go-back pause: a later
      // version passing `wentBackFrom.version` must not change it again.
      saveInstallTiming(nextTiming, { goBackPaused: false });
      logger.info("autoUpdate.preferences_updated", autoUpdatePreferences);
      productAnalyticsService?.captureInternal({
        event: "ade_feature_used",
        surface: "desktop",
        properties: {
          feature: "updates",
          action: "preferences_changed",
          mode: autoUpdatePreferences.automaticInstall ? "automatic" : "manual",
          outcome: autoUpdatePreferences.onlyWhenIdle ? "idle_only" : "immediate",
        },
        dedupeKey:
          `update_preferences:${autoUpdatePreferences.automaticInstall}:`
          + `${autoUpdatePreferences.onlyWhenIdle}`,
        minimumIntervalMs: AUTO_UPDATE_PREFERENCE_ANALYTICS_DEDUPE_MS,
      });
      restartAutoApply();
      return readPreferences();
    },
    onStateChange(cb: (snapshot: AutoUpdateSnapshot) => void) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    dismissInstalledNotice,
    requestRelaunch,
    /**
     * Publishes the post-relaunch update-transaction result. It rides the same
     * snapshot as everything else about updates, so the renderer learns about a
     * half-applied update through `IPC.updateEvent` with no extra channel.
     */
    setUpdateTransaction(result: UpdateTransactionResult | null): void {
      patchSnapshot({ updateTransaction: result });
      if (!result) return;
      if (result.ok) {
        markServiceUpdated();
        return;
      }
      // One coarse event per failed transaction, at the boundary where the
      // outcome is known. The step id is the only thing sent — no versions,
      // paths, step details, or failure copy.
      const failedStep = result.steps.find((step) => step.status === "failed")?.id;
      if (!failedStep || !UPDATE_TRANSACTION_ANALYTICS_STEPS.has(failedStep)) return;
      productAnalyticsService?.captureInternal({
        event: "ade_feature_used",
        surface: "desktop",
        properties: {
          feature: "updates",
          action: "transaction_failed",
          outcome: failedStep,
        },
        dedupeKey: `update_transaction_failed:${failedStep}`,
        minimumIntervalMs: UPDATE_TRANSACTION_ANALYTICS_DEDUPE_MS,
      });
    },
    quitAndInstall,
    /**
     * The update a quit should install, or null. Only with automatic install
     * on, a staged update, and no install already under way. Whether running
     * work allows it is the caller's decision (`installOnQuit.ts`).
     */
    installOnQuitVersion(): string | null {
      if (
        !effectiveAutoApplyEnabled
        || !autoUpdatePreferences.automaticInstall
        || snapshot.status !== "ready"
        || !snapshot.version
        || quitAndInstallPromise != null
        || installQuitArmed
      ) {
        return null;
      }
      return snapshot.version;
    },
    /**
     * The install a quit started that this launch landed, or null; see
     * `PendingInstallUpdate.closeAfterInstall`. Whether this launch is the
     * updater's relaunch of it is `installOnQuit.ts`'s call.
     */
    landedQuitInstall(): { requestedAt: string } | null {
      return initialState.landedQuitInstall;
    },
    cancelAutoApply(): boolean {
      if (snapshot.status !== "ready" || !snapshot.autoApplyPending) return false;
      const autoApplySuppressedUntil = nowMs() + autoApplySuppressionMs;
      resetAutoApplyTracking(true);
      patchSnapshot({ autoApplySuppressedUntil });
      productAnalyticsService?.captureInternal({
        event: "ade_update_auto_apply_cancelled",
        surface: "desktop",
      });
      scheduleAutoApply(autoApplySuppressionMs);
      return true;
    },
    isInstallQuitArmed(): boolean {
      return installQuitArmed;
    },
    isBackgroundInstallInProgress(): boolean {
      return backgroundInstallInProgress;
    },
    notifyQuitHandoffStarted(): void {
      installQuitArmed = false;
      installReadySnapshot = null;
      clearQuitDeadline();
    },
    dispose() {
      // Shutdown disposes twice (the shutdown sequence, then the exit cleanup).
      // The record below must be written once.
      if (!disposed) {
        disposed = true;
        // A quit installs only through quitAndInstall (`autoInstallOnAppQuit`
        // is off: the install needs the service handoff), and only with
        // automatic install on and nothing running on the brain
        // (installOnQuit.ts). A quit that leaves a downloaded update behind is the one
        // outcome no other line records, and without it "downloaded, then
        // nothing" cannot be told apart from a crash or a stuck install.
        // `installing` (and a running transaction) is the install's own quit.
        if (snapshot.status === "ready" && quitAndInstallPromise == null) {
          logger.warn("autoUpdate.quit_with_update_ready", {
            version: snapshot.version,
            currentVersion,
            automaticInstall: autoUpdatePreferences.automaticInstall,
            onlyWhenIdle: autoUpdatePreferences.onlyWhenIdle,
          });
          // The process exits within the same shutdown; a batched line dies with it.
          logger.flushSync?.();
        }
      }
      if (rollbackTimer) clearTimeout(rollbackTimer);
      pendingRollback = null;
      if (startupTimer) clearTimeout(startupTimer);
      if (periodicTimer) clearInterval(periodicTimer);
      clearQuitDeadline();
      clearAutoApplySchedule();
      clearAutoApplyDeadline();
      trueIdleGate.dispose();
      downloadWatchdog?.stop();
      downloadWatchdog = null;
      listeners.clear();
      updater.removeListener("checking-for-update", onCheckingForUpdate);
      updater.removeListener("update-available", onUpdateAvailable);
      updater.removeListener("download-progress", onDownloadProgress);
      updater.removeListener("update-downloaded", onUpdateDownloaded);
      updater.removeListener("update-not-available", onUpdateNotAvailable);
      updater.removeListener("update-cancelled", onUpdateCancelled);
      updater.removeListener("error", onError);
    },
  };
}
