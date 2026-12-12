import type { AutoUpdateSnapshot } from "../../../shared/types";
import { updateTrackLabel, updateTrackOfVersion, type UpdateTrack } from "../../../shared/updateTrack";
import { BRAND } from "../../../shared/brand";

/**
 * The one name for "put the downloaded build in place". The top bar, the
 * floating prompt, Settings and the install dialog all say it the same way,
 * so a person never meets a button a note told them about under another name.
 */
export type UpdateRestartAction = {
  /** The track this restart moves the computer to; null for an ordinary update. */
  switchTo: UpdateTrack | null;
  /**
   * "Restart and update", "Restart and switch to Stable", "Apply update (~3 s)"
   * for a fast layer, or "Reload to update" for a renderer-only layer.
   */
  label: string;
  /** One sentence for the button's tooltip: what the click does. */
  title: string;
};

/**
 * A downloaded build on the other track than the running one is a track
 * switch, whether it started in this launch (`track.switching`) or before a
 * restart that did not install it. Builds with no track (dev, Alpha) never are.
 */
export function updateRestartAction(
  snapshot: Pick<AutoUpdateSnapshot, "version" | "track"> & Partial<Pick<AutoUpdateSnapshot, "updateKind">>,
): UpdateRestartAction {
  const track = snapshot.track;
  const target = track
    ? (snapshot.version ? updateTrackOfVersion(snapshot.version) : track.switching)
    : null;
  const switchTo = track && target && target !== track.running ? target : null;
  const version = snapshot.version ? `v${snapshot.version.trim().replace(/^v/i, "")}` : "the update";
  if (switchTo) {
    return {
      switchTo,
      label: `Restart and switch to ${updateTrackLabel(switchTo)}`,
      title: `${BRAND.NAME} quits and reopens on ${updateTrackLabel(switchTo)} ${version}.`,
    };
  }
  if (snapshot.updateKind === "layer_renderer_only") {
    return {
      switchTo: null,
      label: "Reload to update",
      title: `Reload the window to use ${version}. Chats, terminals and the background service keep running.`,
    };
  }
  if (snapshot.updateKind === "layer_fast") {
    return {
      switchTo: null,
      label: "Apply update (~3 s)",
      title: `Apply ${version}. ${BRAND.NAME} closes and reopens in about 3 seconds, right where you left off.`,
    };
  }
  return {
    switchTo: null,
    label: "Restart and update",
    title: `Restart and update to ${version}. ${BRAND.NAME} quits and reopens on its own.`,
  };
}
