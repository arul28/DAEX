import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { logRendererDebugEvent } from "../../lib/debugLog";
import {
  APPLE_DEVICE_POSE_TARGETS,
  APPLE_DUO_INNER_SCREEN_ID,
  type AppleDeviceOrientation,
  type AppleDevicePose,
  type AppleDevicePosture,
  type OpenProjectBinding,
} from "../../../shared/types";
import { appleDuoPanelOrientation, appleDuoScreenId, isAppleDeviceOrientation } from "../../../shared/appleOrientation";
import type { VideoFrameMeta } from "../device/videoRecordParser";
import { appleDuoSameHinge } from "./appleDuo";

/** How long ADE's own fold may sweep before the simulator's reports count again. */
const FOLD_HOLD_MS = 8_000;
/** A hinge drag sends its latest angle once the drag pauses, not every frame. */
const ANGLE_DEBOUNCE_MS = 250;
/** When the first read does not know how the phone is held, read once more after this. */
const POSTURE_REREAD_MS = 1_500;

function logReadFailure(cause: unknown): void {
  logRendererDebugEvent("apple.posture_read_failed", { error: cause instanceof Error ? cause.message : String(cause) });
}

/** The Duo's inner panel is the one showing (false for every rigid device). */
function appleDuoInnerPanelLive(posture: AppleDevicePosture | null | undefined): boolean {
  return Boolean(posture?.supported && posture.activeScreenId === APPLE_DUO_INNER_SCREEN_ID);
}

/** The panel on screen: the frame says it first, and the posture for a host that does not stamp frames. */
export function appleDuoScreenOn(
  posture: AppleDevicePosture | null | undefined,
  frame: VideoFrameMeta | null | undefined,
): number | null {
  return frame?.screenId ?? posture?.activeScreenId ?? null;
}

/** The orientation that a frame stamped with this many clockwise quarter turns is drawn in. */
const FRAME_TURN_ORIENTATION: Record<VideoFrameMeta["quarterTurns"], AppleDeviceOrientation> = {
  0: "portrait",
  1: "landscape-left",
  2: "portrait-upside-down",
  3: "landscape-right",
};

/**
 * How a stage should draw the stream for a device held at `orientation`, given
 * the Duo's live panel. A Duo says how its live panel's picture sits on the
 * framebuffer, for either panel and whatever the app on it decided; that is
 * drawn as reported; without the report, the inner panel is drawn a quarter
 * turn on (`appleDuoPanelOrientation`).
 *
 * The frame's own stamp wins over all of that: the posture arrives beside the
 * video, before or after the frames of the panel it is about, and drawn from it
 * a fold showed a few frames on their side. Only for a phone that folds: the
 * helper stamps a rigid one as upright however it is held.
 */
export function appleDuoDisplayOrientation(
  orientation: AppleDeviceOrientation,
  posture: AppleDevicePosture | null | undefined,
  frame?: VideoFrameMeta | null,
): AppleDeviceOrientation {
  if (frame && (posture?.supported || frame.screenId === APPLE_DUO_INNER_SCREEN_ID)) {
    return FRAME_TURN_ORIENTATION[frame.quarterTurns];
  }
  if (posture?.supported && posture.displayOrientation) return posture.displayOrientation;
  return appleDuoPanelOrientation(orientation, appleDuoInnerPanelLive(posture));
}

/**
 * What a foldable simulator reports about itself (its hinge and the panel
 * that is on), and the one way to fold it.
 *
 * Read once when enabled, then kept current by `apple.device.posture` events
 * from the device's own machine (the pin). A device without a hinge answers
 * `supported: false` and nothing else happens.
 *
 * `onAngle` hears the simulator's angle so the caller's drawn hinge follows a
 * fold made elsewhere (the CLI, another window). While ADE's own fold sweeps
 * to its target in 10° steps those reports are held back: drawing each step
 * pulled the hinge back toward where it came from.
 */
export function useAppleDuoPosture({
  enabled,
  deviceUdid,
  laneId,
  chatSessionId,
  runtimePinRef,
  pinKey,
  onAngle,
  onError,
}: {
  enabled: boolean;
  deviceUdid: string | null;
  laneId: string | null;
  chatSessionId: string | null;
  runtimePinRef: MutableRefObject<OpenProjectBinding>;
  /** `pin?.key`: re-read when the target machine changes, not when the pin object is rebuilt. */
  pinKey: string | null;
  onAngle?: (angle: number) => void;
  onError?: (error: unknown) => void;
}) {
  const [posture, setPosture] = useState<AppleDevicePosture | null>(null);
  const foldTargetRef = useRef<{ angle: number; until: number } | null>(null);
  const onAngleRef = useRef(onAngle);
  onAngleRef.current = onAngle;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const scopeRef = useRef({ laneId, chatSessionId });
  scopeRef.current = { laneId, chatSessionId };
  const deviceUdidRef = useRef(deviceUdid);
  deviceUdidRef.current = deviceUdid;
  /** Show a posture read from the device, hinge included. */
  const showRead = useCallback((next: AppleDevicePosture) => {
    setPosture(next);
    if (next.angle !== null) onAngleRef.current?.(next.angle);
  }, []);

  /** A hinge angle the simulator reported by itself. */
  const followAngle = useCallback((angle: number | null) => {
    if (angle === null) return;
    const fold = foldTargetRef.current;
    if (fold) {
      if (Date.now() < fold.until && !appleDuoSameHinge(angle, fold.angle)) return;
      foldTargetRef.current = null;
    }
    onAngleRef.current?.(angle);
  }, []);

  useEffect(() => {
    if (!enabled || !deviceUdid) {
      setPosture(null);
      return;
    }
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | null = null;
    const read = (again: boolean) => {
      void window.ade.iosSimulator
        .getPosture({ ...scopeRef.current, deviceUdid }, runtimePinRef.current)
        .then((next) => {
          if (cancelled) return;
          showRead(next);
          // A capture that just started has not heard how the phone is held
          // yet; it does within a moment, and a still phone sends no event.
          if (again && next.supported && next.orientation === null) retry = setTimeout(() => read(false), POSTURE_REREAD_MS);
        })
        // The view draws without a posture; the events fill it in once they come.
        .catch(logReadFailure);
    };
    read(true);
    const unsubscribe = window.ade.iosSimulator.onEvent((event) => {
      if (event.type !== "apple.device.posture" || event.udid !== deviceUdid) return;
      setPosture(event.posture);
      followAngle(event.posture.angle);
    }, runtimePinRef.current);
    return () => {
      cancelled = true;
      if (retry) clearTimeout(retry);
      unsubscribe?.();
    };
  }, [enabled, deviceUdid, followAngle, pinKey, runtimePinRef, showRead]);

  /** Fold the real simulator to a preset or an angle; its own posture settles the view. */
  const sendPosture = useCallback((target: { pose?: AppleDevicePose; angle?: number }) => {
    const angle = target.pose ? APPLE_DEVICE_POSE_TARGETS[target.pose].angle : target.angle;
    if (typeof angle === "number") foldTargetRef.current = { angle, until: Date.now() + FOLD_HOLD_MS };
    void window.ade.iosSimulator
      .setPosture({ ...scopeRef.current, ...target }, runtimePinRef.current)
      // The answer can come while the hinge still sweeps: the slider stays
      // where it was let go, and the fold hold above settles the rest.
      .then((result) => setPosture(result.posture))
      .catch((cause: unknown) => {
        onErrorRef.current?.(cause);
        // A fold that failed leaves the phone where it was: the drawn hinge
        // and the slider go back to the device's angle, not the one asked for.
        foldTargetRef.current = null;
        const readUdid = deviceUdidRef.current;
        if (!readUdid) return;
        void window.ade.iosSimulator
          .getPosture({ ...scopeRef.current, deviceUdid: readUdid }, runtimePinRef.current)
          // A switch to another device meanwhile: its own read already ran.
          .then((next) => { if (deviceUdidRef.current === readUdid) showRead(next); })
          .catch(logReadFailure);
      });
  }, [runtimePinRef, showRead]);

  const angleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sendAngleSoon = useCallback((angle: number) => {
    if (angleTimerRef.current) clearTimeout(angleTimerRef.current);
    angleTimerRef.current = setTimeout(() => {
      angleTimerRef.current = null;
      sendPosture({ angle: Math.round(angle) });
    }, ANGLE_DEBOUNCE_MS);
  }, [sendPosture]);
  useEffect(() => () => {
    if (angleTimerRef.current) clearTimeout(angleTimerRef.current);
  }, []);

  /** A posture read elsewhere (a rotate's answer), shown until the next event. */
  const showPosture = useCallback((next: AppleDevicePosture) => setPosture(next), []);

  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  /**
   * The posture as the relay notes it on the video's socket. The web client
   * hears no simulator events, so this is how a fold made elsewhere reaches it.
   */
  const showNote = useCallback((note: Record<string, unknown>) => {
    if (note.t !== "posture" || !enabledRef.current) return;
    const angle = typeof note.angle === "number" ? note.angle : null;
    setPosture((current) => ({
      // How the phone is held is not in the note.
      orientation: current?.orientation ?? null,
      supported: true,
      angle,
      tableMode: typeof note.tableMode === "boolean" ? note.tableMode : null,
      activeScreenId: appleDuoScreenId(note.screen),
      displayOrientation: typeof note.displayOrientation === "string" && isAppleDeviceOrientation(note.displayOrientation)
        ? note.displayOrientation
        : null,
    }));
    followAngle(angle);
  }, [followAngle]);

  return { posture, sendPosture, sendAngleSoon, showPosture, showNote };
}
