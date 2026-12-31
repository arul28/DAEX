import { BRAND } from "../../../shared/brand";
import {
  setTrafficCopAccountTrack,
  type TrafficCopAuthContext,
  type TrafficCopUpdatePolicy,
} from "../../../shared/trafficCopClient";
import type { AutoUpdateSnapshot, UpdateTrackSwitchResult } from "../../../shared/types";
import { updateTrackOfVersion, type UpdateTrack } from "../../../shared/updateTrack";
import type { ProductAnalyticsService } from "../analytics/productAnalyticsService";
import type { Logger } from "../logging/logger";
import { reportAccountUpdateChoiceFailure } from "./accountInstallTiming";
import { checkTrackSwitch } from "./trackSwitchGuard";

type TrackSwitchService = {
  getSnapshot(): AutoUpdateSnapshot;
  startTrackSwitch(target: UpdateTrack, approvedVersion?: string): UpdateTrackSwitchResult;
  cancelTrackSwitch(target: UpdateTrack): void;
  setCompatHold(next: { target: UpdateTrack; reason: string } | null): void;
};

type SavedTrackRecord = {
  track: UpdateTrack;
  pendingSwitchFrom?: UpdateTrack | null;
} | null;

/**
 * Reconciles the account's canonical update track from Traffic Cop
 * (`GET /updates/policy`) with this computer's running build and local DB
 * compatibility.
 *
 * - When the account track matches `runningTrack`, cancels any stale pending
 *   switch (discarding its staged build) and clears any stale saved track file.
 * - When the account track differs from `runningTrack`, guards local database
 *   compatibility before starting a switch; if local DBs are newer than the
 *   target track (e.g. Beta → Stable), returns a calm `compatHold` instead of
 *   erroring or switching unsafely.
 */
export async function syncAccountTrackPolicy(args: {
  policy: TrafficCopUpdatePolicy;
  auth: TrafficCopAuthContext | null;
  runningVersion: string;
  trafficCopBaseUrl: string | null;
  readSavedTrack: () => SavedTrackRecord;
  writeSavedTrack: (track: UpdateTrack) => void;
  autoUpdateService: TrackSwitchService;
  logger: Pick<Logger, "info" | "warn">;
}): Promise<{ compatHold: { target: UpdateTrack; reason: string } | null }> {
  const { policy } = args;
  if (policy.trackSource !== "account") {
    return { compatHold: null };
  }
  const runningTrack = updateTrackOfVersion(args.runningVersion);
  const saved = args.readSavedTrack();
  if (policy.track === runningTrack) {
    const activeSwitch = args.autoUpdateService.getSnapshot().track?.switching ?? null;
    if (activeSwitch) {
      args.autoUpdateService.cancelTrackSwitch(activeSwitch);
      args.logger.info("autoUpdate.account_track_switch_cancelled_by_policy", {
        cancelledTarget: activeSwitch,
        runningTrack,
      });
    }
    if (saved?.track !== policy.track || saved?.pendingSwitchFrom != null) {
      args.writeSavedTrack(policy.track);
      args.logger.info("autoUpdate.account_track_synced_local", {
        track: policy.track,
        runningTrack,
      });
    }
    return { compatHold: null };
  }

  const check = await checkTrackSwitch({
    target: policy.track,
    runningVersion: args.runningVersion,
    deps: {
      trafficCopBaseUrl: args.trafficCopBaseUrl,
      trafficCopAuth: args.auth,
    },
    logger: args.logger,
  });
  if (!check.allowed) {
    args.logger.info("autoUpdate.account_track_compat_hold", {
      target: policy.track,
      runningTrack,
      reason: check.reason,
    });
    return { compatHold: { target: policy.track, reason: check.reason } };
  }

  const snapshot = args.autoUpdateService.getSnapshot();
  if (snapshot.status !== "installing" && snapshot.track?.switching !== policy.track) {
    args.autoUpdateService.startTrackSwitch(policy.track, check.targetVersion ?? undefined);
  }
  return { compatHold: null };
}

/**
 * Handles Settings › Update track switches:
 * - Signed in: updates the canonical account track via `PUT /updates/track`
 *   first (with PostHog telemetry), then either starts the local switch or
 *   holds safely on the current build if local DB compatibility blocks it.
 * - Signed out: checks compatibility and starts a local machine-only switch.
 */
export async function switchDesktopUpdateTrack(args: {
  target: UpdateTrack;
  runningVersion: string;
  accountContext: { baseUrl: string; auth: TrafficCopAuthContext } | null;
  autoUpdateService: TrackSwitchService | null;
  productAnalyticsService?: ProductAnalyticsService;
  logger: Pick<Logger, "info" | "warn">;
}): Promise<UpdateTrackSwitchResult> {
  const { target, autoUpdateService, accountContext } = args;
  if (!autoUpdateService) {
    return {
      ok: false,
      target,
      reason: `This build of ${BRAND.NAME} can't change its update track.`,
    };
  }
  if (accountContext?.auth.accessToken) {
    try {
      await setTrafficCopAccountTrack({
        baseUrl: accountContext.baseUrl,
        accessToken: accountContext.auth.accessToken,
        machineKey: accountContext.auth.machineKey,
        track: target,
      });
      args.logger.info("autoUpdate.account_track_updated", { track: target });
      args.productAnalyticsService?.captureInternal({
        event: "ade_feature_used",
        surface: "desktop",
        properties: {
          feature: "updates",
          action: "account_track_switch",
          outcome: target === "beta" ? "to_beta" : "to_stable",
          mode: "manual",
        },
        dedupeKey: `updates:account_track_switch:${target}`,
        minimumIntervalMs: 60_000,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code
        : null;
      args.logger.warn("autoUpdate.account_track_update_failed", { track: target, error: message, ...(code ? { code } : {}) });
      if (code === "account_blocked" || code === "rate_limited") {
        return {
          ok: false,
          target,
          reason: message || `${BRAND.NAME} couldn't update your account's update track right now.`,
        };
      }
      reportAccountUpdateChoiceFailure(error, { baseUrl: accountContext.baseUrl, step: "account_track_switch" });
      return {
        ok: false,
        target,
        reason: `${BRAND.NAME} couldn't update your account's update track right now. Check your connection and try again.`,
      };
    }

    const check = await checkTrackSwitch({
      target,
      runningVersion: args.runningVersion,
      deps: {
        trafficCopBaseUrl: accountContext.baseUrl,
        trafficCopAuth: accountContext.auth,
      },
      logger: args.logger,
    });
    if (!check.allowed) {
      autoUpdateService.setCompatHold({ target, reason: check.reason });
      return { ok: true, target };
    }
    autoUpdateService.setCompatHold(null);
    return autoUpdateService.startTrackSwitch(target, check.targetVersion ?? undefined);
  }

  // Signed out: local machine switch only.
  const check = await checkTrackSwitch({
    target,
    runningVersion: args.runningVersion,
    logger: args.logger,
  });
  if (!check.allowed) return { ok: false, target, reason: check.reason };
  autoUpdateService.setCompatHold(null);
  return autoUpdateService.startTrackSwitch(target, check.targetVersion ?? undefined);
}
