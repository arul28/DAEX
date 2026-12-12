import type { AutoUpdateSnapshot } from "../../../shared/types";
import { updateTrackLabel, updateTrackOfVersion, type UpdateTrack } from "../../../shared/updateTrack";
import { BRAND } from "../../../shared/brand";

/**
 * The one name for "put the downloaded build in place". The top bar, the
 * floating prompt, Settings and the install dialog all say it the same way,
 * so a person never meets a button a note told them about under another name.
 */
export type UpdateRestartAction = {
  /**
   * How the build goes in, whatever the track: a full update quits and
   * reopens, a fast layer applies in about 3 seconds, a renderer-only layer
   * reloads the windows in place. The main process picks the same way.
   */
  via: "restart" | "apply" | "reload";
  /** The track this moves the computer to; null for an ordinary update. */
  switchTo: UpdateTrack | null;
  /** The target as people read it ("1.2.145-beta.2"), or null when unknown. */
  version: string | null;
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
  snapshot: Pick<AutoUpdateSnapshot, "version" | "track" | "updateKind">,
): UpdateRestartAction {
  const track = snapshot.track;
  const target = track
    ? (snapshot.version ? updateTrackOfVersion(snapshot.version) : track.switching)
    : null;
  const switchTo = track && target && target !== track.running ? target : null;
  const version = snapshot.version?.trim().replace(/^v/i, "") || null;
  const named = version ? `v${version}` : "the update";
  const via = snapshot.updateKind === "layer_renderer_only"
    ? "reload"
    : snapshot.updateKind === "layer_fast" ? "apply" : "restart";
  if (switchTo) {
    return {
      via,
      switchTo,
      version,
      label: `${via === "reload" ? "Reload" : "Restart"} and switch to ${updateTrackLabel(switchTo)}`,
      title: via === "reload"
        ? `Reload the window to use ${updateTrackLabel(switchTo)} ${named}.`
        : `${BRAND.NAME} quits and reopens on ${updateTrackLabel(switchTo)} ${named}.`,
    };
  }
  if (via === "reload") {
    return {
      via,
      switchTo,
      version,
      label: "Reload to update",
      title: `Reload the window to use ${named}. Chats, terminals and the background service keep running.`,
    };
  }
  if (via === "apply") {
    return {
      via,
      switchTo,
      version,
      label: "Apply update (~3 s)",
      title: `Apply ${named}. ${BRAND.NAME} closes and reopens in about 3 seconds, right where you left off.`,
    };
  }
  return {
    via,
    switchTo,
    version,
    label: "Restart and update",
    title: `Restart and update to ${named}. ${BRAND.NAME} quits and reopens on its own.`,
  };
}
