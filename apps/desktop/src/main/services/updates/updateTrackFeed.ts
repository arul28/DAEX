import type { AutoUpdatePhase, AutoUpdateTrackState } from "../../../shared/types";
import {
  BETA_FEED_BASE_URL,
  isOrdinaryUpdateOffer,
  updateTrackOfVersion,
  type UpdateTrack,
} from "../../../shared/updateTrack";
import { compareUpdateVersions } from "../../../shared/updateVersions";
import { trafficCopFeedBaseUrl } from "../../../shared/trafficCopClient";
import { scrubFreeTextThenCut } from "../../../shared/sentry/scrub";
import type { Logger } from "../logging/logger";

/**
 * Which builds this launch takes, and from which feed (docs/plans/beta-track.md).
 *
 * An ordinary check only moves forward inside the selected track. Crossing to
 * the other track happens only through `beginSwitch`, which the service calls
 * after the database guard allowed it; during that switch the target track's
 * builds, older ones included, are accepted.
 */
export type TrackFeedUpdater = {
  allowPrerelease?: boolean;
  allowDowngrade?: boolean;
  setFeedURL?: (
    options:
      | { provider: "github"; owner: string; repo: string }
      | { provider: "generic"; url: string },
  ) => void;
};

export type TrackFeedPolicy = ReturnType<typeof createTrackFeedPolicy>;

// Local on purpose: the service's formatter lives in autoUpdateService.ts,
// which imports this module.
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createTrackFeedPolicy(args: {
  updater: TrackFeedUpdater;
  currentVersion: string;
  /** The dev feed override. It wins over tracks: it tests the install flow itself. */
  overrideFeedUrl: string | undefined;
  /** `owner/repo` of the stable feed. */
  releaseRepository: string;
  readSelectedTrack: (() => UpdateTrack | null) | undefined;
  /**
   * A build this machine went back from (`startupRecovery.ts`). An ordinary
   * check never offers it again; a newer build is offered as usual.
   */
  skippedVersion?: string | null;
  /**
   * Optional machine-level deny-list reader (e.g. `~/.ade/update-policy.json`).
   * Versions listed here are never offered by ordinary checks or track switches.
   */
  readSkippedVersions?: () => readonly string[];
  /**
   * Optional Traffic Cop base URL (account directory origin). When configured,
   * ordinary checks and track switches read `/updates/feed/:track/` first and
   * fall back seamlessly to direct GitHub feeds if the directory is unreachable.
   */
  trafficCopBaseUrl?: () => string | null | undefined;
  /**
   * Optional server revocation predicate (from Traffic Cop `/updates/policy`
   * or a `410 release_revoked` feed response). Revoked versions are never offered.
   */
  isRevokedVersion?: (version: string) => boolean;
  logger: Logger;
}) {
  const { updater, currentVersion, overrideFeedUrl, logger } = args;
  const runningTrack = updateTrackOfVersion(currentVersion);
  // The service always passes a validated `owner/repo`.
  const [releaseOwner, releaseRepo] = args.releaseRepository.split("/") as [string, string];

  const readSaved = (): UpdateTrack => {
    try {
      return args.readSelectedTrack?.() ?? runningTrack;
    } catch (error) {
      logger.warn("autoUpdate.track_read_failed", { message: errorText(error) });
      return runningTrack;
    }
  };

  let selected: UpdateTrack = readSaved();
  // Set only while this launch moves the machine to the other track. Kept in
  // memory: the build the switch installs saves the choice once it has
  // landed, so quitting before the restart leaves the machine on its old track.
  let switching: UpdateTrack | null = null;
  // The track the updater's feed is set up for; null until the first setup.
  let feedTrack: UpdateTrack | null = null;
  // Which feed backend is currently configured on `updater`.
  let feedMode: "traffic_cop" | "github" | null = null;
  let activeGenericFeedUrl: string | undefined;
  // Whether this launch pointed the updater at a generic feed (Beta or Traffic Cop).
  // Kept apart from `feedTrack`, which a switch clears to force a new setup.
  let pointedAtGenericFeed = false;
  // Set only while this launch goes back to the build it came from: the feed
  // is that build's own release, and only that build is accepted.
  let goingBack: { version: string; url: string } | null = null;
  const skippedVersion = args.skippedVersion?.trim() || null;

  const isSkippedOffer = (version: string): boolean => {
    if (skippedVersion && compareUpdateVersions(version, skippedVersion) === 0) return true;
    if (args.isRevokedVersion) {
      try {
        if (args.isRevokedVersion(version)) return true;
      } catch (error) {
        logger.warn("autoUpdate.revocation_check_failed", { message: scrubFreeTextThenCut(errorText(error), 300) });
      }
    }
    if (!args.readSkippedVersions) return false;
    try {
      for (const denied of args.readSkippedVersions()) {
        if (denied && compareUpdateVersions(version, denied) === 0) return true;
      }
    } catch (error) {
      logger.warn("autoUpdate.policy_read_failed", { message: scrubFreeTextThenCut(errorText(error), 300) });
    }
    return false;
  };

  /** The track whose builds this launch takes: a switch's target, else the choice. */
  const targetTrack = (): UpdateTrack => switching ?? selected;

  const resolveTrafficCopUrl = (track: UpdateTrack): string | null => {
    if (!args.trafficCopBaseUrl) return null;
    try {
      return trafficCopFeedBaseUrl(args.trafficCopBaseUrl(), track);
    } catch {
      return null;
    }
  };

  function configure(options: { useGithubFallback?: boolean } = {}): void {
    const track = targetTrack();
    if (goingBack || overrideFeedUrl) return;
    const trafficCopUrl = options.useGithubFallback ? null : resolveTrafficCopUrl(track);
    const desiredMode: "traffic_cop" | "github" = trafficCopUrl ? "traffic_cop" : "github";
    const desiredGenericUrl = trafficCopUrl ?? (track === "beta" ? BETA_FEED_BASE_URL : undefined);
    if (feedTrack === track && feedMode === desiredMode && activeGenericFeedUrl === desiredGenericUrl) return;
    try {
      if (trafficCopUrl) {
        updater.setFeedURL?.({ provider: "generic", url: trafficCopUrl });
        pointedAtGenericFeed = true;
      } else if (track === "beta") {
        updater.setFeedURL?.({ provider: "generic", url: BETA_FEED_BASE_URL });
        pointedAtGenericFeed = true;
      } else if (pointedAtGenericFeed || runningTrack === "beta") {
        // A Stable build never got here before tracks existed, so its packaged
        // feed is left exactly as it was; only a build that was pointed at a
        // generic feed, or a Beta build moving to Stable, is pointed back.
        updater.setFeedURL?.({ provider: "github", owner: releaseOwner, repo: releaseRepo });
        pointedAtGenericFeed = false;
      }
      // On the GitHub feed a `-beta.` build would otherwise take the newest
      // release of any kind. Stable reads only `releases/latest`.
      updater.allowPrerelease = false;
      // Older builds are accepted only while a switch moves this machine to
      // the other track (`switching` is never the running track); the switch
      // already checked the databases.
      updater.allowDowngrade = switching !== null;
      feedTrack = track;
      feedMode = desiredMode;
      activeGenericFeedUrl = desiredGenericUrl;
      logger.info("autoUpdate.track_feed_configured", {
        track,
        runningTrack,
        switching,
        feedMode: desiredMode,
      });
    } catch (error) {
      logger.warn("autoUpdate.track_feed_config_failed", { track, feedMode: desiredMode, message: errorText(error) });
    }
  }

  return {
    runningTrack,

    /**
     * Rereads the saved choice (the CLI can change it). True when it changed.
     * A switch in progress keeps its own target until it installs or is
     * cancelled.
     */
    refreshSelected(): boolean {
      if (switching) return false;
      const saved = readSaved();
      if (saved === selected) return false;
      selected = saved;
      return true;
    },

    configure,

    /** Whether `version` is currently denied by skippedVersions / wentBackFrom (excluding revocation). */
    isSkippedVersion(version: string): boolean {
      if (skippedVersion && compareUpdateVersions(version, skippedVersion) === 0) return true;
      if (!args.readSkippedVersions) return false;
      try {
        for (const denied of args.readSkippedVersions()) {
          if (denied && compareUpdateVersions(version, denied) === 0) return true;
        }
      } catch (error) {
        logger.warn("autoUpdate.policy_read_failed", { message: scrubFreeTextThenCut(errorText(error), 300) });
      }
      return false;
    },

    /** Whether a build the feed answered with may be offered in this launch. */
    acceptsOffer(version: string): boolean {
      if (goingBack) return compareUpdateVersions(version, goingBack.version) === 0;
      if (overrideFeedUrl) return true;
      if (isSkippedOffer(version)) return false;
      if (switching && updateTrackOfVersion(version) === switching) {
        // The switch target itself, or a newer build on that track.
        return compareUpdateVersions(version, currentVersion) !== 0;
      }
      return isOrdinaryUpdateOffer({ selectedTrack: selected, currentVersion, offeredVersion: version });
    },

    /**
     * The Beta feed answers 404 between betas, or before the first one exists.
     * That means "no Beta build right now", not a failure to show. A bare 404
     * counts only while checking: during a download it means a beta's own file
     * is gone, which is a real failure.
     */
    isMissingFeed(error: unknown, phase: AutoUpdatePhase): boolean {
      // A release that is gone is the answer to a go-back, not "nothing new".
      if (goingBack || targetTrack() !== "beta" || overrideFeedUrl) return false;
      if ((error as { code?: unknown } | null)?.code === "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND") return true;
      return phase === "check" && /\b404\b/.test(errorText(error));
    },

    state(): AutoUpdateTrackState {
      return { selected, running: runningTrack, switching };
    },

    /** The feed a network probe should ask: the active generic feed (Traffic Cop or Beta). */
    genericFeedUrl(): string | undefined {
      if (goingBack) return goingBack.url;
      return overrideFeedUrl ?? activeGenericFeedUrl ?? (targetTrack() === "beta" ? BETA_FEED_BASE_URL : undefined);
    },

    /** True when the updater is currently pointed at Traffic Cop rather than direct GitHub. */
    isUsingTrafficCop(): boolean {
      return !goingBack && !overrideFeedUrl && feedMode === "traffic_cop";
    },

    /** The build a go-back installs, or null. */
    goingBackTo(): string | null {
      return goingBack?.version ?? null;
    },

    /**
     * Points the feed at one release, `version`'s own (`releaseUrl` ends in
     * `/releases/download/v<version>/`), and accepts only that build, older
     * or newer, from either track. It lasts for the rest of this launch; the
     * install that follows ends it.
     */
    beginGoBack(version: string, releaseUrl: string): void {
      goingBack = { version, url: releaseUrl };
      switching = null;
      feedTrack = null;
      feedMode = null;
      activeGenericFeedUrl = releaseUrl;
      pointedAtGenericFeed = true;
      try {
        updater.setFeedURL?.({ provider: "generic", url: releaseUrl });
        updater.allowPrerelease = false;
        updater.allowDowngrade = true;
        logger.info("autoUpdate.go_back_feed_configured", { version, url: releaseUrl, runningTrack });
      } catch (error) {
        logger.warn("autoUpdate.go_back_feed_config_failed", { version, message: errorText(error) });
      }
    },

    /** Points the feed at `target` for this launch. Back to the running track cancels a switch. */
    beginSwitch(target: UpdateTrack): void {
      selected = target;
      switching = target === runningTrack ? null : target;
      feedTrack = null;
      feedMode = null;
      configure();
    },
  };
}
