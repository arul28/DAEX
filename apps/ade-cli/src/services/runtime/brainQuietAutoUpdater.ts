import fs from "node:fs";
import os from "node:os";

import { isAdeCloudComputer } from "../../../../desktop/src/main/services/adeCloud/cloudComputerRules";
import { checkTrackSwitch } from "../../../../desktop/src/main/services/updates/trackSwitchGuard";
import { isGateExemptVersion } from "../../../../desktop/src/shared/clientUpdateGate";
import { normalizeAppPackageChannel } from "../../../../desktop/src/shared/packageChannel";
import { DB_COMPAT_LEVEL } from "../../../../desktop/src/shared/releaseCompat";
import { captureError } from "../../../../desktop/src/shared/sentry/capture";
import { scrubFreeTextThenCut } from "../../../../desktop/src/shared/sentry/scrub";
import {
  fetchTrafficCopFeedManifestJson,
  fetchTrafficCopPolicy,
  findRevokedReleaseInPolicy,
  normalizeTrafficCopBaseUrl,
  trafficCopPlatformSlug,
  type TrafficCopAuthContext,
  type TrafficCopUpdatePolicy,
} from "../../../../desktop/src/shared/trafficCopClient";
import type { ProductAnalyticsCapture } from "../../../../desktop/src/shared/types/productAnalytics";
import {
  BETA_FEED_MANIFEST_URL,
  LATEST_STABLE_MANIFEST_URL,
  parseReleaseManifest,
  updateTrackOfVersion,
  type ReleaseManifest,
  type UpdateTrack,
} from "../../../../desktop/src/shared/updateTrack";
import { compareUpdateVersions } from "../../../../desktop/src/shared/updateVersions";
import { fetchReleaseManifestJson } from "../../lib/releaseAssets";
import { resolveReachableMachineDesktopBridgeSocketPath } from "../projects/machineLayout";
import { readDesktopAppUpdateStatus } from "./desktopAppUpdateBridge";
import { findDeniedUpdateVersion, resolveDesktopGlobalStatePath } from "./updatePolicyStore";
import { readSavedUpdateTrack, resolveSelectedUpdateTrack, writeSavedUpdateTrack } from "./updateTrackStore";

/**
 * Always-on closed-app quiet auto-updater for the background Brain (e.g. a Mac
 * Studio driven remotely while the Desktop window is closed, or a headless box
 * with automatic installs enabled).
 *
 * Safety invariants:
 * - Never runs on DAEX Cloud computers (Cloud manages its own image updates),
 *   dev/Alpha builds, or when `ADE_DISABLE_AUTO_UPDATE_APPLY=1`.
 * - Never runs while the local Desktop app is open (Desktop's `autoUpdateService`
 *   owns updates whenever a window is open, so two updaters never race).
 * - Only installs when `autoUpdatePreferences.automaticInstall === true`.
 * - Respects Traffic Cop `GET /updates/policy` (canonical account track, ring,
 *   `halted`, `revokedVersions`) and `~/.ade/update-policy.json` `skippedVersions`.
 * - NEVER silently installs a `DB_COMPAT_LEVEL` change (Owner Decision #3).
 * - Requires genuine quietness across two consecutive observations: zero active
 *   turns/PTYs/lane setups/watched terminals/PR watches/recordings/remote MCP
 *   runs, no recent remote phone/web interaction within 5 min, and no imminent
 *   scheduled wake/Scout within 5 min.
 * - Strictly ONE Brain at a time: delegates to `runBrainUpdateCommand` which
 *   performs atomic swap + clean stop before starting the single replacement brain.
 */

export const DEFAULT_BRAIN_AUTO_UPDATE_INITIAL_DELAY_MS = 5 * 60_000;
export const DEFAULT_BRAIN_AUTO_UPDATE_INTERVAL_MS = 30 * 60_000;
export const DEFAULT_BRAIN_QUIET_GRACE_MS = 2 * 60_000;
export const DEFAULT_BRAIN_REMOTE_INTERACTION_WINDOW_MS = 5 * 60_000;
export const DEFAULT_BRAIN_SCHEDULED_WORK_LEAD_MS = 5 * 60_000;
const QUIET_UPDATE_ANALYTICS_DEDUPE_MS = 4 * 60 * 60_000;

export type BrainQuietActivityProbe = {
  idle: boolean;
  lastRemoteInteractionAtMs?: number | null;
  nextScheduledWakeAtMs?: number | null;
};

export type BrainQuietAutoUpdateOutcome =
  | { status: "skipped"; reason: string }
  | { status: "waiting_quiet"; version: string }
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
  /** True when the machine has `automaticInstall` enabled in desktop `ade-state.json`. */
  readAutomaticInstallEnabled?: () => boolean;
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
  applyUpdate?: (targetTag: string) => Promise<{ ok: boolean; message?: string }>;
  logger?: {
    info: (event: string, data?: Record<string, unknown>) => void;
    warn: (event: string, data?: Record<string, unknown>) => void;
  };
  captureAnalytics?: (input: ProductAnalyticsCapture) => void;
};

export type BrainQuietAutoUpdater = {
  start: () => void;
  stop: () => void;
  checkNow: () => Promise<BrainQuietAutoUpdateOutcome>;
};

export function readDesktopAutomaticInstallEnabled(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const statePath = resolveDesktopGlobalStatePath(env, platform);
  if (!statePath) return false;
  try {
    const raw = fs.readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw) as { autoUpdatePreferences?: { automaticInstall?: unknown } };
    return parsed?.autoUpdatePreferences?.automaticInstall === true;
  } catch {
    return false;
  }
}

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

  const emitAnalytics = (
    outcome: "completed" | "failed" | "skipped_compat" | "skipped_halted" | "skipped_revoked",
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
      dedupeKey: `updates:brain_quiet_auto_update:${outcome}`,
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

  const syncAccountTrackAndFetchPolicy = async (): Promise<{
    policy: TrafficCopUpdatePolicy | null;
    auth: TrafficCopAuthContext | null;
    baseUrl: string | null;
  }> => {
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
      return { policy: null, auth, baseUrl };
    }
    try {
      const policy = await (deps.fetchTrafficCopPolicyImpl ?? fetchTrafficCopPolicy)({
        baseUrl,
        accessToken: auth.accessToken,
        machineKey: auth.machineKey,
        platform: platformSlug,
      });
      if (policy.trackSource === "account") {
        const runningTrack = updateTrackOfVersion(deps.currentVersion);
        const saved = readSavedUpdateTrack(env);
        if (policy.track === runningTrack) {
          if (saved?.track !== policy.track || saved?.pendingSwitchFrom != null) {
            writeSavedUpdateTrack(policy.track, env);
          }
        } else if (saved?.track !== policy.track) {
          // Guard cross-track DB compatibility before saving local track.
          const check = await (deps.checkTrackSwitchImpl ?? checkTrackSwitch)({
            target: policy.track,
            runningVersion: deps.currentVersion,
            deps: { trafficCopBaseUrl: baseUrl, trafficCopAuth: auth },
            logger: deps.logger,
          });
          if (check.allowed) {
            writeSavedUpdateTrack(policy.track, env);
            deps.logger?.info("brainQuietAutoUpdate.account_track_synced", {
              track: policy.track,
              runningTrack,
            });
          } else {
            deps.logger?.info("brainQuietAutoUpdate.account_track_compat_hold", {
              target: policy.track,
              runningTrack,
              reason: scrubFreeTextThenCut(check.reason, 200),
            });
          }
        }
      }
      return { policy, auth, baseUrl };
    } catch (error) {
      deps.logger?.warn("brainQuietAutoUpdate.policy_fetch_failed", {
        error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
      });
      captureError(error, {
        handled: true,
        level: "warning",
        tags: { area: "auto_update", step: "brain_quiet_policy_fetch" },
        fingerprint: ["auto_update", "brain_quiet_policy_fetch_failed"],
      });
      return { policy: null, auth, baseUrl };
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
    if (args.baseUrl) {
      try {
        const feed = await (deps.fetchTrafficCopManifestImpl ?? fetchTrafficCopFeedManifestJson)({
          baseUrl: args.baseUrl,
          track: args.track,
          auth: args.auth,
        });
        if (feed.kind === "halted") return { kind: "blocked", reason: "halted" };
        if (feed.kind === "revoked") return { kind: "blocked", reason: "revoked" };
        if (feed.kind === "not_found") return { kind: "none" };
        const parsed = parseReleaseManifest(feed.body);
        return parsed && parsed.track === args.track ? { kind: "ok", manifest: parsed } : { kind: "none" };
      } catch (error) {
        deps.logger?.warn("brainQuietAutoUpdate.traffic_cop_fallback", {
          track: args.track,
          error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
        });
        captureError(error, {
          handled: true,
          level: "warning",
          tags: { area: "auto_update", step: "brain_quiet_traffic_cop_fallback" },
          fingerprint: ["auto_update", "brain_quiet_traffic_cop_fallback"],
        });
      }
    }
    try {
      const url = args.track === "beta" ? BETA_FEED_MANIFEST_URL : LATEST_STABLE_MANIFEST_URL;
      const raw = await (deps.fetchGithubManifestImpl ?? fetchReleaseManifestJson)(url);
      if (!raw) return { kind: "none" };
      const parsed = parseReleaseManifest(raw);
      return parsed && parsed.track === args.track ? { kind: "ok", manifest: parsed } : { kind: "none" };
    } catch {
      return { kind: "none" };
    }
  };

  const runCheck = async (): Promise<BrainQuietAutoUpdateOutcome> => {
    if (stopped) return { status: "skipped", reason: "stopped" };
    if (!isBrainQuietAutoUpdateEligible(deps.currentVersion, env)) {
      return { status: "skipped", reason: "ineligible_build" };
    }

    // Always sync canonical account track even if automaticInstall is off or desktop is open.
    const { policy, auth, baseUrl } = await syncAccountTrackAndFetchPolicy();

    const automaticInstall = deps.readAutomaticInstallEnabled
      ? deps.readAutomaticInstallEnabled()
      : readDesktopAutomaticInstallEnabled(env, platform);
    if (!automaticInstall) {
      quietFirstSeen = null;
      return { status: "skipped", reason: "automatic_install_disabled" };
    }

    // When Desktop is open, Desktop's autoUpdateService owns updates exclusively.
    if (await isDesktopOpen()) {
      quietFirstSeen = null;
      return { status: "skipped", reason: "desktop_app_open" };
    }

    const selectedTrack = resolveSelectedUpdateTrack(deps.currentVersion, env);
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

    // Require genuine quietness across two consecutive observations separated by quietGraceMs.
    const quietCheck = await isMachineQuietNow();
    if (!quietCheck.quiet) {
      quietFirstSeen = null;
      return { status: "skipped", reason: quietCheck.reason ?? "busy" };
    }

    const now = nowMs();
    if (!quietFirstSeen || compareUpdateVersions(quietFirstSeen.version, manifest.version) !== 0) {
      quietFirstSeen = { version: manifest.version, atMs: now };
      if (!stopped && quietGraceMs > 0) {
        clearQuietRetryTimer();
        quietRetryTimer = setTimeout(() => {
          quietRetryTimer = null;
          if (!stopped) void checkNow();
        }, quietGraceMs + 1_000);
        quietRetryTimer.unref?.();
      }
      return { status: "waiting_quiet", version: manifest.version };
    }
    if (now - quietFirstSeen.atMs < quietGraceMs) {
      return { status: "waiting_quiet", version: manifest.version };
    }

    // Re-verify Desktop is still closed and machine is still quiet immediately before applying.
    if (await isDesktopOpen()) {
      quietFirstSeen = null;
      return { status: "skipped", reason: "desktop_app_opened" };
    }
    const finalQuiet = await isMachineQuietNow();
    if (!finalQuiet.quiet) {
      quietFirstSeen = null;
      return { status: "skipped", reason: finalQuiet.reason ?? "busy_before_apply" };
    }

    deps.logger?.info("brainQuietAutoUpdate.applying", {
      fromVersion: deps.currentVersion,
      toVersion: manifest.version,
      track: selectedTrack,
    });
    try {
      const apply = deps.applyUpdate ?? (async (tag: string) => {
        const { runBrainUpdateCommand } = await import("../../commands/brainUpdate");
        const result = await runBrainUpdateCommand(["--version", tag], {
          currentVersion: deps.currentVersion,
          env,
          platform,
          arch,
        });
        return {
          ok: result.ok === true,
          message: typeof result.message === "string" ? result.message : undefined,
        };
      });
      const result = await apply(manifest.tag);
      quietFirstSeen = null;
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
      deps.logger?.info("brainQuietAutoUpdate.applied", { version: manifest.version });
      emitAnalytics("completed");
      return { status: "applied", version: manifest.version };
    } catch (error) {
      quietFirstSeen = null;
      const reason = scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200);
      deps.logger?.warn("brainQuietAutoUpdate.apply_threw", { version: manifest.version, error: reason });
      captureError(error, {
        handled: true,
        level: "warning",
        tags: { area: "auto_update", step: "brain_quiet_auto_update" },
        fingerprint: ["auto_update", "brain_quiet_auto_update_threw"],
      });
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
