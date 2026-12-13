import { useCallback, useState } from "react";
import type { AutoUpdateSnapshot, AutoUpdateTrackState } from "../../../shared/types";
import { updateTrackLabel, type UpdateTrack } from "../../../shared/updateTrack";
import { captureError } from "../../../shared/sentry/capture";
import { useAccountStatus } from "../../lib/account";
import { confirmDialog } from "../ui/dialog";
import { Banner, type BannerModel } from "../ui/notice";
import { markFoundHere } from "../../onboarding/foundFeatures";
import { ModernRow, ModernRows, SettingsSegmented } from "./primitives";
import { BRAND } from "../../../shared/brand";

/** Stable and Beta, with what each means; the one list of tracks a control offers. */
export const UPDATE_TRACK_OPTIONS = [
  { value: "stable", label: "Stable", hint: "Tested releases" },
  { value: "beta", label: "Beta", hint: "New builds every few hours" },
] as const;

type Blocked = { target: UpdateTrack; reason: string };

/**
 * The one line under the control: what is happening with this computer's
 * track right now, or null when nothing is.
 */
function trackStatusModel(args: {
  track: AutoUpdateTrackState;
  snapshot: AutoUpdateSnapshot;
  checking: UpdateTrack | null;
  blocked: Blocked | null;
  clearBlocked: () => void;
  finishSwitch: (target: UpdateTrack) => void;
}): BannerModel | null {
  const { track, snapshot, checking, blocked } = args;
  if (checking) {
    return {
      id: "update-track-checking",
      tone: "info",
      busy: true,
      title: `Checking that ${updateTrackLabel(checking)} can open your projects…`,
    };
  }
  if (blocked) {
    return {
      id: "update-track-blocked",
      tone: "warning",
      title: `This computer stays on ${updateTrackLabel(track.running)}`,
      detail: blocked.reason,
      report: false,
      dismiss: { onDismiss: args.clearBlocked },
    };
  }
  if (track.rolloutHalted) {
    return {
      id: "update-track-halted",
      tone: "info",
      title: `${updateTrackLabel(track.selected)} updates are temporarily paused`,
      detail: track.rolloutHalted.reason ?? "Updates will resume automatically once the pause lifts.",
      report: false,
    };
  }
  if (track.compatHold) {
    const targetLabel = updateTrackLabel(track.compatHold.target);
    return {
      id: "update-track-compat-hold",
      tone: "info",
      title: `Account set to ${targetLabel} — this computer will switch once ${targetLabel} catches up`,
      detail: track.compatHold.reason,
      report: false,
    };
  }
  if (track.switching) {
    const label = updateTrackLabel(track.switching);
    // A downloaded switch has one button, "Restart and switch to …", on the
    // version card above (and the app's prompt elsewhere): not repeated here.
    if (snapshot.status === "ready") return null;
    if (snapshot.status === "checking" || snapshot.status === "downloading") {
      return {
        id: "update-track-downloading",
        tone: "info",
        busy: true,
        title: snapshot.status === "downloading" && snapshot.version
          ? `Downloading ${label} ${snapshot.version}…`
          : `Looking for the newest ${label} build…`,
      };
    }
    if (snapshot.status === "idle" && snapshot.lastCheckedAt != null) {
      return {
        id: "update-track-none",
        tone: "info",
        title: `There is no ${label} build to switch to right now`,
        detail: `Try again later, or choose ${updateTrackLabel(track.running)} to stay.`,
        actions: [{ label: "Try again", onClick: () => { void window.ade.updateCheckForUpdates(); } }],
      };
    }
    return null;
  }
  if (track.selected !== track.running) {
    return {
      id: "update-track-unfinished",
      tone: "warning",
      title: `The switch to ${updateTrackLabel(track.selected)} didn't finish`,
      detail: `This computer still runs ${updateTrackLabel(track.running)}.`,
      actions: [{ label: "Finish switching", onClick: () => args.finishSwitch(track.selected) }],
    };
  }
  return null;
}

function buildTrackSwitchConfirmMessage(args: {
  accountWide: boolean;
  target: UpdateTrack;
  runningTrack: UpdateTrack;
  allowed: boolean;
  targetVersion: string | null;
}): string {
  const { accountWide, target, runningTrack, allowed, targetVersion } = args;
  const label = updateTrackLabel(target);
  const versionText = allowed && targetVersion ? ` ${targetVersion}` : "";
  if (!accountWide) {
    return target === "beta"
      ? `${BRAND.NAME} downloads Beta${versionText}, then asks you to restart. Your projects and chats stay, and Beta can have bugs Stable doesn't.`
      : `${BRAND.NAME} downloads Stable${versionText}, then asks you to restart. Your projects and chats stay.`;
  }
  if (target === runningTrack) {
    return `Every computer signed into your account and ${BRAND.CLOUD_NAME} will follow ${label}. This computer already runs ${label}.`;
  }
  if (!allowed) {
    return `Every computer signed into your account and ${BRAND.CLOUD_NAME} will follow ${label}. This computer will stay safely on ${updateTrackLabel(runningTrack)} until ${label} can open your local databases.`;
  }
  if (target === "beta") {
    return `Every computer signed into your account and ${BRAND.CLOUD_NAME} will follow Beta. This computer downloads Beta${versionText}, then asks you to restart. Beta can have bugs Stable doesn't.`;
  }
  return `Every computer signed into your account and ${BRAND.CLOUD_NAME} will follow Stable. This computer downloads Stable${versionText}, then asks you to restart.`;
}

/**
 * Stable or Beta for this computer (docs/plans/beta-track.md).
 *
 * The words stay plain on purpose, because two tracks are easy to confuse:
 * the control shows what this computer follows, and one line under it says
 * what is happening. Both tracks are the same app with the same projects and
 * chats; only which builds arrive changes. Renders nothing for a build with
 * no track (dev, Alpha).
 */
export function UpdateTrackControls({ snapshot }: { snapshot: AutoUpdateSnapshot }) {
  const { status: accountStatus } = useAccountStatus();
  const [checking, setChecking] = useState<UpdateTrack | null>(null);
  const [blocked, setBlocked] = useState<Blocked | null>(null);
  const track = snapshot.track;
  const accountWide = accountStatus.signedIn || track?.accountManaged === true;

  const switchTo = useCallback(async (target: UpdateTrack) => {
    if (checking || !track) return;
    setBlocked(null);
    // Back to the track this build is on: nothing installs on this machine.
    if (target === track.running && !accountWide) {
      const result = await window.ade.updateSwitchTrack(target);
      if (!result.ok) setBlocked({ target, reason: result.reason });
      return;
    }
    setChecking(target);
    try {
      const check = await window.ade.updateCheckTrackSwitch(target);
      if (!check.allowed && !accountWide) {
        setBlocked({ target, reason: check.reason });
        return;
      }
      const label = updateTrackLabel(target);
      const confirmed = await confirmDialog({
        title: accountWide ? `Switch your account to ${label}?` : `Switch this computer to ${label}?`,
        message: buildTrackSwitchConfirmMessage({
          accountWide,
          target,
          runningTrack: track.running,
          allowed: check.allowed,
          targetVersion: check.allowed ? check.targetVersion : null,
        }),
        confirmLabel: `Switch to ${label}`,
        tone: target === "beta" ? "warning" : "accent",
      });
      if (!confirmed) return;
      const result = await window.ade.updateSwitchTrack(target);
      if (!result.ok) setBlocked({ target, reason: result.reason });
      // The person chose Beta, and the switch was accepted.
      else if (target === "beta") markFoundHere("beta-track");
    } catch (error) {
      captureError(error, { tags: { area: "update_track", step: "switch" }, fingerprint: ["update_track", "switch"] });
      setBlocked({ target, reason: `${BRAND.NAME} couldn't start the switch. Try again.` });
    } finally {
      setChecking(null);
    }
  }, [accountWide, checking, track]);

  if (!track || snapshot.installMode === "manual") return null;

  const status = trackStatusModel({
    track,
    snapshot,
    checking,
    blocked,
    clearBlocked: () => setBlocked(null),
    finishSwitch: (target) => { void switchTo(target); },
  });

  const displaySelected: UpdateTrack = track.compatHold?.target ?? track.selected;

  return (
    <ModernRows>
      <ModernRow
        anchor="update-track"
        title="Update track"
        hint={accountWide
          ? `Applies to every computer signed into your account and ${BRAND.CLOUD_NAME}. Both use the same projects, chats and settings.`
          : "Both use the same projects, chats and settings."}
        control={
          <SettingsSegmented<UpdateTrack>
            ariaLabel="Update track"
            value={displaySelected}
            options={UPDATE_TRACK_OPTIONS}
            disabled={checking != null || snapshot.status === "installing"}
            onChange={(next) => { void switchTo(next); }}
          />
        }
      >
        {status ? <Banner layout="inline" model={status} /> : null}
      </ModernRow>
    </ModernRows>
  );
}
