import type {
  DesktopAppTrackSwitchRequest,
  DesktopAppUpdateInstallRequest,
  DesktopAppUpdateInstallResult,
} from "../../../../../ade-cli/src/services/runtime/desktopAppUpdateBridge";
import type { AutoUpdateSnapshot, TrackSwitchCheckResult, UpdateTrackSwitchResult } from "../../../shared/types";
import { compareUpdateVersions, isWindowsSelfInstallBlocked } from "../../../shared/updateVersions";
import { updateTrackLabel, updateTrackOfVersion, type UpdateTrack } from "../../../shared/updateTrack";
import type { Logger } from "../logging/logger";
import { BRAND } from "../../../shared/brand";
import type { UpdateBlockReportWriter } from "./updateBlockReport";

/**
 * This app's half of "Update & restart" pressed on ANOTHER machine.
 *
 * The brain here forwards the request over the desktop bridge (see
 * `desktopAppUpdateBridge` in ade-cli). Answering it means doing exactly what
 * this app's own "Restart to update" does -- the consented `quitAndInstall`
 * that uninstalls the service, swaps the app and restarts the brain on the new
 * build after relaunch -- because that transaction is the only one that moves
 * the app and its brain together.
 *
 * The answer goes back first and the quit follows a moment later: the brain
 * that asked dies with the service uninstall, and the person who pressed the
 * button should hear "installing" rather than a dropped connection.
 */

type UpdateService = {
  getSnapshot(): AutoUpdateSnapshot;
  checkForUpdates(options?: { userInitiated?: boolean }): Promise<void>;
  quitAndInstall(resumeChats?: boolean, options?: { requestedRemotely?: boolean }): Promise<boolean>;
  onStateChange(cb: (snapshot: AutoUpdateSnapshot) => void): () => void;
  startTrackSwitch(target: UpdateTrack, approvedVersion?: string): UpdateTrackSwitchResult;
  cancelTrackSwitch(target: UpdateTrack): void;
};

export type RemoteUpdateInstaller = {
  install(request: DesktopAppUpdateInstallRequest): Promise<DesktopAppUpdateInstallResult>;
  /**
   * "Stable / Beta" pressed on another machine: this app's own guarded switch
   * (Settings › About), then the install of that track's build, answered as
   * `install` answers.
   */
  switchTrack(request: DesktopAppTrackSwitchRequest): Promise<DesktopAppUpdateInstallResult>;
  /** This app's updater snapshot, for `daex update status` on this machine. Null with no updater. */
  status(): AutoUpdateSnapshot | null;
  dispose(): void;
};

/** Long enough for the brain's reply to reach the asking machine. */
const DEFAULT_INSTALL_DELAY_MS = 1_500;
/** The feed answer only; a download that starts is followed separately. */
const DEFAULT_CHECK_TIMEOUT_MS = 60_000;
/** A download still running after this is abandoned, not installed later. */
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 30 * 60_000;

/**
 * One remote request this app answered "downloading" or "installing" for:
 * `announced` is the version that answer named (the one the asking computer
 * waits for), `seq` which request it was (`install` counts them).
 */
type AnsweredRequest = { seq: number; announced: string | null; track?: UpdateTrack };

function covers(version: string | null, targetVersion: string | null, track?: UpdateTrack): boolean {
  if (!version) return false;
  if (track) return version === targetVersion && updateTrackOfVersion(version) === track;
  return targetVersion == null || compareUpdateVersions(version, targetVersion) >= 0;
}

export function createRemoteUpdateInstaller(args: {
  getService: () => UpdateService | null;
  /** False for development and channel builds: they have no feed of their own. */
  supported: boolean;
  /**
   * Whether the install's own preparation would go ahead, asked before this
   * app tells anyone it is installing. The answer goes back before the quit,
   * so a refusal found later would reach the asking machine only as an update
   * that never landed.
   */
  preflightInstall?: () => Promise<{ ok: true } | { ok: false; message: string }>;
  /** The database guard a track switch runs first (`checkTrackSwitch`). */
  checkTrackSwitch: (target: UpdateTrack) => Promise<TrackSwitchCheckResult>;
  /**
   * Machine-level deny-list reader (`~/.ade/update-policy.json` `skippedVersions`
   * plus legacy `wentBackFrom`). Remote "Update & restart" refuses to install
   * any version on this list so another computer cannot push back a rolled-back build.
   */
  readSkippedVersions?: () => readonly string[];
  /**
   * The report other computers read when an update stops after this app
   * answered "downloading" or "installing" (`updateBlockReport.ts`, sent by
   * the brain as `runtimeInfo.lastUpdateBlock`). Without it, the asking
   * computer waits out its whole grace (35 minutes for a download).
   */
  blockReport?: Pick<UpdateBlockReportWriter, "write" | "clear">;
  logger: Pick<Logger, "info" | "warn">;
  installDelayMs?: number;
  checkTimeoutMs?: number;
  downloadTimeoutMs?: number;
}): RemoteUpdateInstaller {
  const installDelayMs = args.installDelayMs ?? DEFAULT_INSTALL_DELAY_MS;
  const checkTimeoutMs = args.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const downloadTimeoutMs = args.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
  let pendingInstall: { timer: ReturnType<typeof setTimeout>; version: string | null; request: AnsweredRequest } | null = null;
  /** The wait for a download to finish; one at a time, the latest request wins. */
  let pendingDownload: { stop: () => void; request: AnsweredRequest } | null = null;
  /** The request whose install started and has not settled yet (`quitAndInstall` still verifies). */
  let startingInstall: AnsweredRequest | null = null;
  /** Counts requests that took the wait over: only the latest may report a stop. */
  let requestSeq = 0;
  let disposed = false;

  /** The reason the install would refuse, or null when it would go ahead. */
  const preflight = async (): Promise<string | null> => {
    if (!args.preflightInstall) return null;
    try {
      const answer = await args.preflightInstall();
      return answer.ok ? null : answer.message;
    } catch (error) {
      // A check that cannot run is not a refusal: the install decides then.
      args.logger.warn("autoUpdate.remote_install_preflight_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  };

  const clearPendingDownload = (): void => {
    pendingDownload?.stop();
    pendingDownload = null;
  };

  const clearPendingInstall = (): void => {
    if (pendingInstall) clearTimeout(pendingInstall.timer);
    pendingInstall = null;
  };

  const clearPending = (): void => {
    clearPendingDownload();
    clearPendingInstall();
  };

  const isSkippedVersion = (version: string | null | undefined): boolean => {
    const trimmed = version?.trim();
    if (!trimmed || !args.readSkippedVersions) return false;
    try {
      for (const denied of args.readSkippedVersions()) {
        if (denied && compareUpdateVersions(trimmed, denied) === 0) return true;
      }
    } catch (error) {
      args.logger.warn("autoUpdate.remote_install_policy_read_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return false;
  };

  /**
   * An update this app already answered "downloading" or "installing" for has
   * stopped: the asking computer hears why through the report, not after its
   * grace runs out. A track switch that cannot finish is cancelled too. A
   * request a newer one replaced reports nothing: the file speaks for the
   * newest request only.
   */
  const reportStopped = (service: UpdateService, request: AnsweredRequest, message: string): void => {
    if (request.track) service.cancelTrackSwitch(request.track);
    if (disposed || request.seq !== requestSeq) return;
    void args.blockReport?.write({ targetVersion: request.announced, message });
  };

  const scheduleInstall = (service: UpdateService, version: string | null, request: AnsweredRequest): void => {
    clearPendingDownload();
    if (pendingInstall?.version === version && pendingInstall.request.track === request.track) {
      // The same install, asked again: it reports for the newest request.
      pendingInstall.request = request;
      return;
    }
    clearPendingInstall();
    const named = `${BRAND.NAME} ${version ?? request.announced ?? "update"}`;
    const timer = setTimeout(() => {
      const current = entry.request;
      pendingInstall = null;
      if (disposed) return;
      const { track } = current;
      if (track && !covers(service.getSnapshot().version, version, track)) {
        args.logger.warn("autoUpdate.remote_track_switch_archive_changed", { track, version });
        reportStopped(service, current, `The ${updateTrackLabel(track)} build changed before ${named} could install.`);
        return;
      }
      args.logger.info("autoUpdate.remote_install_start", { version });
      // Kept until the install settles: a quit while it still verifies the
      // download must still tell the asker.
      startingInstall = current;
      const settled = () => {
        if (startingInstall === current) startingInstall = null;
      };
      // Resume interrupted chats on relaunch, as the in-app button offers: the
      // person who asked is not here to resume them by hand.
      void service.quitAndInstall(true, { requestedRemotely: true }).then(
        (started) => {
          settled();
          if (!started) {
            args.logger.warn("autoUpdate.remote_install_not_started", { version });
            // The install's own checks put it off: a chat started, unsaved
            // work or dictation appeared, or the release was paused.
            reportStopped(
              service,
              current,
              `${named} didn't start installing: that computer put it off (an agent started, unsaved edits, or the release was paused).`,
            );
          }
        },
        (error: unknown) => {
          settled();
          const message = error instanceof Error ? error.message : String(error);
          args.logger.warn("autoUpdate.remote_install_failed", { version, error: message });
          reportStopped(service, current, `${named} couldn't install: ${message}`);
        },
      );
    }, installDelayMs);
    const entry = { timer, version, request };
    pendingInstall = entry;
  };

  const installWhenDownloaded = (service: UpdateService, targetVersion: string | null, request: AnsweredRequest): void => {
    clearPending();
    const { track, announced } = request;
    let unsubscribe: (() => void) | null = null;
    const named = `${BRAND.NAME} ${announced ?? "update"}`;
    const fail = (message: string): void => {
      stop();
      reportStopped(service, request, message);
    };
    const timeout = setTimeout(() => {
      args.logger.warn("autoUpdate.remote_install_download_timeout", { targetVersion });
      fail(`The download of ${named} didn't finish in ${Math.round(downloadTimeoutMs / 60_000)} minutes.`);
    }, downloadTimeoutMs);
    const stop = (): void => {
      clearTimeout(timeout);
      unsubscribe?.();
      unsubscribe = null;
      if (pendingDownload === entry) pendingDownload = null;
    };
    const entry = { stop, request };
    pendingDownload = entry;
    const onSnapshot = (snapshot: AutoUpdateSnapshot): void => {
      if (pendingDownload !== entry) return;
      if (snapshot.status === "ready") {
        // Keep this request current through preflight, without handling another snapshot.
        clearTimeout(timeout);
        unsubscribe?.();
        unsubscribe = null;
        if (isSkippedVersion(snapshot.version)) {
          args.logger.warn("autoUpdate.remote_install_skipped_version_refused", { version: snapshot.version });
          fail(`Refusing to install ${BRAND.NAME} ${snapshot.version} because this computer previously rolled back from it. Wait for a newer release.`);
          return;
        }
        if (covers(snapshot.version, targetVersion, track)) {
          const version = snapshot.version;
          void preflight().then((blocked) => {
            if (pendingDownload !== entry || disposed) return;
            if (blocked) {
              args.logger.warn("autoUpdate.remote_install_blocked", { version, reason: blocked });
              // The download stays on disk: the next Update (or the quiet
              // install when idle) starts at once.
              fail(`${BRAND.NAME} ${version} downloaded but can't restart right now: ${blocked}`);
              return;
            }
            scheduleInstall(service, version, request);
          });
        } else {
          args.logger.warn("autoUpdate.remote_install_downloaded_older", {
            targetVersion,
            version: snapshot.version,
          });
          fail(`The ${BRAND.NAME} app on that computer only downloaded ${snapshot.version ?? "an older version"}, not ${announced ?? targetVersion ?? "the newest version"}.`);
        }
        return;
      }
      if (snapshot.status === "error" || snapshot.status === "idle") {
        args.logger.warn("autoUpdate.remote_install_download_ended", {
          targetVersion,
          status: snapshot.status,
          error: snapshot.error,
        });
        const why = snapshot.status === "error" ? snapshot.error?.trim() : "";
        fail(why ? `The download of ${named} failed: ${why}` : `The download of ${named} stopped before it finished.`);
      }
    };
    unsubscribe = service.onStateChange(onSnapshot);
    // The download may have finished between the check and this subscription.
    onSnapshot(service.getSnapshot());
  };

  /** Waits for the feed's answer: a download (or a staged update), or the check ending. */
  const awaitCheck = async (
    service: UpdateService,
    targetVersion: string | null,
    track?: UpdateTrack,
  ): Promise<AutoUpdateSnapshot> => {
    let unsubscribe: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const decided = new Promise<AutoUpdateSnapshot>((resolve) => {
        unsubscribe = service.onStateChange((snapshot) => {
          if (
            snapshot.status === "installing" || snapshot.status === "error"
            || (snapshot.status === "downloading" && (!track || covers(snapshot.version, targetVersion, track)))
            || (snapshot.status === "ready" && covers(snapshot.version, targetVersion, track))
          ) {
            resolve(snapshot);
          }
        });
      });
      const checked = service.checkForUpdates({ userInitiated: true })
        .catch(() => undefined)
        .then(() => service.getSnapshot());
      const timedOut = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), checkTimeoutMs);
      });
      const settled = await Promise.race([decided, checked, timedOut]);
      return settled ?? service.getSnapshot();
    } finally {
      if (timer) clearTimeout(timer);
      (unsubscribe as (() => void) | null)?.();
    }
  };

  const result = (
    outcome: DesktopAppUpdateInstallResult["outcome"],
    snapshot: AutoUpdateSnapshot | null,
    version: string | null,
    message: string,
  ): DesktopAppUpdateInstallResult => ({
    outcome,
    currentVersion: snapshot?.currentVersion ?? null,
    version,
    message,
  });

  async function install(request: DesktopAppUpdateInstallRequest, track?: UpdateTrack): Promise<DesktopAppUpdateInstallResult> {
    const targetVersion = request.targetVersion?.trim() || null;
    const service = args.getService();
    if (!service || !args.supported || disposed) {
      return result(
        "unsupported",
        service?.getSnapshot() ?? null,
        null,
        `This ${BRAND.NAME} app is a development or channel build and does not update itself.`,
      );
    }
    // Called only when this request takes the wait over: from then on an
    // earlier request still waiting cannot report over it, and its refusal no
    // longer speaks. A request that ends early leaves both as they are.
    const takeOver = async (announced: string | null): Promise<AnsweredRequest> => {
      const answered = { seq: ++requestSeq, announced, track };
      await args.blockReport?.clear();
      return answered;
    };
    // This request refused, and so does any earlier one still waiting: its
    // install must not fire now, and its asker hears why.
    const refuseWaiting = (message: string): void => {
      const waiting = pendingDownload?.request ?? pendingInstall?.request;
      clearPending();
      if (waiting) reportStopped(service, waiting, message);
    };
    try {
      let snapshot = service.getSnapshot();
      args.logger.info("autoUpdate.remote_install_requested", {
        targetVersion,
        requestedByKind: request.requestedBy?.clientKind ?? "unknown",
        requestedByName: request.requestedBy?.machineName ?? null,
        currentVersion: snapshot.currentVersion,
        status: snapshot.status,
        version: snapshot.version,
      });
      if (!track && snapshot.track?.switching) {
        return result("failed", snapshot, null, "A track switch is already running on this computer. Try again after it finishes.");
      }
      if (!track && targetVersion && compareUpdateVersions(snapshot.currentVersion, targetVersion) >= 0) {
        return result("already_current", snapshot, snapshot.currentVersion, `${BRAND.NAME} is already on ${snapshot.currentVersion}.`);
      }
      if (targetVersion && isSkippedVersion(targetVersion)) {
        args.logger.warn("autoUpdate.remote_install_skipped_version_refused", { targetVersion });
        return result(
          "failed",
          snapshot,
          targetVersion,
          `Refusing to install ${BRAND.NAME} ${targetVersion} because this computer previously rolled back from it. Wait for a newer release.`,
        );
      }
      if (snapshot.status === "installing") {
        return result("installing", snapshot, snapshot.version, `${BRAND.NAME} ${snapshot.version ?? "update"} is already installing.`);
      }
      if (!(snapshot.status === "ready" && covers(snapshot.version, targetVersion, track))
        && !(snapshot.status === "downloading" && covers(snapshot.version, targetVersion, track))) {
        snapshot = await awaitCheck(service, targetVersion, track);
      }
      if (snapshot.status === "installing") {
        return result("installing", snapshot, snapshot.version, `${BRAND.NAME} ${snapshot.version ?? "update"} is already installing.`);
      }
      if (snapshot.status === "ready" && snapshot.version) {
        if (isSkippedVersion(snapshot.version)) {
          args.logger.warn("autoUpdate.remote_install_skipped_version_refused", { version: snapshot.version });
          return result(
            "failed",
            snapshot,
            snapshot.version,
            `Refusing to install ${BRAND.NAME} ${snapshot.version} because this computer previously rolled back from it. Wait for a newer release.`,
          );
        }
        if (!covers(snapshot.version, targetVersion, track)) {
          return result(
            "no_update",
            snapshot,
            snapshot.version,
            track
              ? `The ${BRAND.NAME} app could not find a ${updateTrackLabel(track)} build to install.`
              : `The ${BRAND.NAME} app on that machine only found ${snapshot.version}, not ${targetVersion}.`,
          );
        }
        const blocked = await preflight();
        if (blocked) {
          const message = `${BRAND.NAME} ${snapshot.version} is downloaded but can't install: ${blocked}`;
          refuseWaiting(message);
          return result("failed", snapshot, snapshot.version, message);
        }
        const answered = await takeOver(snapshot.version);
        if (disposed) return result("failed", snapshot, snapshot.version, `The ${BRAND.NAME} app on that computer is closing.`);
        scheduleInstall(service, snapshot.version, answered);
        return result("installing", snapshot, snapshot.version, `Installing ${BRAND.NAME} ${snapshot.version}.`);
      }
      if (snapshot.status === "downloading" && (!track || covers(snapshot.version, targetVersion, track))) {
        const announced = snapshot.version ?? targetVersion;
        // Asked now, not only once the download is done: an install that
        // would refuse must say so in this answer, not minutes later.
        const blocked = await preflight();
        if (blocked) {
          // The download itself goes on: the next Update, or the quiet
          // install when idle, starts at once.
          args.logger.warn("autoUpdate.remote_install_blocked", { version: announced, reason: blocked, phase: "downloading" });
          const message = `Downloading ${BRAND.NAME} ${announced ?? "update"} in the background, but can't restart right now: ${blocked}`;
          refuseWaiting(message);
          return result("failed", snapshot, announced, message);
        }
        const answered = await takeOver(announced);
        if (disposed) return result("failed", snapshot, announced, `The ${BRAND.NAME} app on that computer is closing.`);
        installWhenDownloaded(service, targetVersion, answered);
        return result(
          "downloading",
          snapshot,
          announced,
          `Downloading ${BRAND.NAME} ${announced ?? "update"}; it installs when the download finishes.`,
        );
      }
      if (snapshot.status === "error") {
        return result("failed", snapshot, snapshot.version, snapshot.error?.trim() || "The update check failed.");
      }
      if (snapshot.status === "checking") {
        return result("failed", snapshot, null, "The update check on that machine did not finish in time.");
      }
      return result(
        "no_update",
        snapshot,
        null,
        `The ${BRAND.NAME} app on that machine found no newer version than ${snapshot.currentVersion}.`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      args.logger.warn("autoUpdate.remote_install_request_failed", { targetVersion, error: message });
      return result("failed", null, null, message);
    }
  }

  return {
    install,
    async switchTrack(request) {
      const target = request.track;
      const label = updateTrackLabel(target);
      const service = args.getService();
      if (!service || !args.supported || disposed) {
        return result(
          "unsupported",
          service?.getSnapshot() ?? null,
          null,
          `This ${BRAND.NAME} app is a development or channel build and can't switch tracks.`,
        );
      }
      const snapshot = service.getSnapshot();
      const runningTrack = updateTrackOfVersion(snapshot.currentVersion);
      if (isWindowsSelfInstallBlocked(snapshot.currentVersion, process.platform)) {
        return result("failed", snapshot, null, "Use Update & restart to update this Windows installation before switching tracks.");
      }
      args.logger.info("autoUpdate.remote_track_switch_requested", {
        target,
        requestedByKind: request.requestedBy?.clientKind ?? "unknown",
        requestedByName: request.requestedBy?.machineName ?? null,
        currentVersion: snapshot.currentVersion,
      });
      let approvedVersion: string | undefined;
      try {
        // Checked here too, not trusted from the brain: this is the app that installs.
        const check = await args.checkTrackSwitch(target);
        if (!check.allowed) return result("failed", snapshot, null, check.reason);
        approvedVersion = check.targetVersion ?? undefined;
        if (target !== runningTrack && !approvedVersion) {
          return result("failed", snapshot, null, `${BRAND.NAME} couldn't verify the ${label} build that would install. Try again when ${label} release details are available.`);
        }
        const started = service.startTrackSwitch(target, approvedVersion);
        if (!started.ok) return result("failed", snapshot, null, started.reason);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        args.logger.warn("autoUpdate.remote_track_switch_failed", { target, error: message });
        return result("failed", snapshot, null, message);
      }
      if (target === runningTrack) {
        if (pendingInstall?.request.track) clearPendingInstall();
        if (pendingDownload?.request.track) clearPendingDownload();
        return result("already_current", snapshot, snapshot.currentVersion, `Follows ${label} again. Nothing to install.`);
      }
      if (pendingInstall?.request.track !== target || pendingInstall.version !== approvedVersion) clearPendingInstall();
      clearPendingDownload();
      // Install the release that passed the compatibility check.
      const answer = await install({ targetVersion: approvedVersion ?? null, requestedBy: request.requestedBy ?? null }, target);
      if (answer.outcome !== "installing" && answer.outcome !== "downloading") {
        // The asking machine hears this failed: the switch must not finish later on its own.
        service.cancelTrackSwitch(target);
      }
      return answer;
    },
    status() {
      return disposed ? null : args.getService()?.getSnapshot() ?? null;
    },
    dispose() {
      // This app is closing while another computer still waits on it. Not
      // when it closes to install: that update is going ahead.
      const waiting = (pendingDownload ?? pendingInstall)?.request ?? startingInstall;
      if (waiting && waiting.seq === requestSeq && args.getService()?.getSnapshot().status !== "installing") {
        void args.blockReport?.write({
          targetVersion: waiting.announced,
          message: `The ${BRAND.NAME} app on that computer closed before ${BRAND.NAME} ${waiting.announced ?? "update"} installed.`,
        });
      }
      disposed = true;
      clearPending();
    },
  };
}
