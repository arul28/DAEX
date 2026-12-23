// Portions adapted from MIT-licensed code; see NOTICE.
// Adapted: the pointer-capture gesture shape and the
// normalise-against-the-drawn-frame rule.
import { useCallback, useEffect, useMemo, useRef, type MutableRefObject } from "react";
import { isUnsupportedAdeActionError } from "../../../shared/codedError";
import type { OpenProjectBinding } from "../../../shared/types";
import type { DeviceInput } from "../device/DeviceFlatView";
import type { AppleLiveFinger, AppleLiveTouchChannel, AppleTouchPoint } from "./appleLiveTouch";

/**
 * One pointer gesture on the device, turned into ONE call.
 *
 * Round 2 sent `tap` on pointer-up and threw `begin` and `move` away. Three
 * things followed from that, all of them in the 2026-09-21 live test:
 *
 * 1. **A drag did nothing.** Scrolling a list, swiping a row, dragging a
 *    slider: all of them arrived as a single tap at the point the finger
 *    happened to lift.
 * 2. **A burst of taps was a burst of runtime actions.** Every one is an
 *    `ade/actions/call` with the default 25s timeout, and the device's control
 *    queue runs them one at a time — so a slow or wedged runtime turned a few
 *    impatient taps into the storm of identical timeouts in the desktop log.
 * 3. There was no way to tell a tap from the end of a drag, so the service
 *    could not have done better with what it was given.
 *
 * The gesture is recognised here, where the pointer stream already is, and
 * leaves as exactly one action: `tap` for a press that did not travel,
 * `longPress` for one that did not travel and was held (a context menu),
 * `drag` for one that did (the service replays it as begin → moves → end on
 * the helper, with the real duration, which is what makes iOS read it as a
 * drag rather than a flick). A wheel is a drag too — iOS has no scroll event.
 *
 * With a live channel (`appleLiveTouch.ts`) the device also moves DURING the
 * gesture. A `socket` takes the finger from its first touch, so there is
 * nothing to recognise. A `command` channel takes only a drag that has lasted
 * longer than a flick. A gesture the channel does not take leaves as the one
 * action above, so an older host works as it did.
 */

/** Travel, in device points, under which a gesture is a tap and not a drag. */
export const APPLE_TAP_SLOP_POINTS = 10;

/** A wheel notch is ~120; this is how far the finger travels per unit. */
const WHEEL_TO_POINTS = 1;

/**
 * A press that stays put this long is a long press, replayed for as long as
 * it was held: iOS opens a context menu at about half a second, and a zero-hold
 * tap could never reach one from the pane.
 */
export const APPLE_LONG_PRESS_THRESHOLD_MS = 500;
const MAX_LONG_PRESS_MS = 5_000;

/** Below this a drag is a flick; iOS ignores flicks on most scrollers. */
const MIN_DRAG_MS = 60;
const MAX_DRAG_MS = 2_000;

/** A drag this old is not a flick any more: from here the device follows it. */
const LIVE_DRAG_AFTER_MS = 200;
/** The wheel has been still this long: lift its finger. */
const WHEEL_END_MS = 120;
/** A wheel's finger stays this share of the screen inside its edges: a swipe from the edge is Home or Control Center. */
const WHEEL_EDGE = 0.06;
/** And starts with at least this share of the screen ahead of it, so it always travels: one that cannot is a tap. */
const WHEEL_ROOM = 0.25;

/** Where on one axis a wheel's finger goes down: at the pointer, moved only to leave room for `step`. */
function wheelStart(at: number, step: number, length: number): number {
  const room = Math.abs(step) > APPLE_TAP_SLOP_POINTS / 2 ? length * WHEEL_ROOM : 0;
  const low = (length * WHEEL_EDGE) + (step < 0 ? room : 0);
  const high = (length * (1 - WHEEL_EDGE)) - (step > 0 ? room : 0);
  return Math.min(high, Math.max(low, at));
}

function insideEdges(at: number, length: number): number {
  return Math.min(length * (1 - WHEEL_EDGE), Math.max(length * WHEEL_EDGE, at));
}

export type AppleDeviceInputSender = {
  /** Wire to `AppleDeviceStage`'s `onDeviceInput`. */
  send: (input: DeviceInput) => void;
  /** Wire to `AppleDeviceStage`'s `onDeviceScroll`. */
  scroll: (delta: { x: number; y: number; deltaX: number; deltaY: number }) => void;
  /** Wire to the focused frame's `onKeyDown`. Returns true when it was sent. */
  key: (event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean }) => boolean;
};

export type UseAppleDeviceInputArgs = {
  deviceUdid: string | null;
  laneId: string | null;
  chatSessionId: string | null;
  /** False drops every event: not live, watching someone else, inspect on. */
  enabled: boolean;
  runtimePinRef: MutableRefObject<OpenProjectBinding>;
  onError?: (error: unknown) => void;
  /** From `useAppleLiveTouch`. Null: every gesture is one command. */
  live?: AppleLiveTouchChannel | null;
  /** The screen in the unit the points come in, to keep a wheel's finger on it. */
  screenSize?: { width: number; height: number } | null;
};

type ActiveGesture = {
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  travel: number;
  startedAt: number;
  /** The live finger, once there is one. */
  finger: AppleLiveFinger | null;
  /**
   * `whole`: leaves as one command when it ends. `live`: the finger is on the
   * device. `failed`: the host refused it for a reason a command would hit too.
   */
  route: "whole" | "live" | "failed";
  /** The live channel was asked and would not: do not ask on every move. */
  liveRefused: boolean;
  ended: boolean;
};

type WheelScroll = {
  /** Null while the wheel has turned less than a tap's slop: a finger that lifts there would tap. */
  finger: AppleLiveFinger | null;
  x: number;
  y: number;
  /** Turned so far with no finger down. */
  stepX: number;
  stepY: number;
  timer: ReturnType<typeof setTimeout> | null;
};

/** The text a key event puts on the device, or null when it puts none. */
export function appleKeyText(event: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
}): string | null {
  if (event.metaKey || event.ctrlKey || event.altKey) return null;
  if (event.key === "Enter") return "\n";
  // A single printable character. Every named key ("Shift", "ArrowUp",
  // "Backspace") is longer than one char, which is exactly the filter the
  // helper's `type` command needs: it types text and cannot press keys.
  if (event.key.length === 1) return event.key;
  return null;
}

/** The host predates this input: its action is unknown, or its `apple.input` has no such kind. */
function isInputUnsupportedError(error: unknown, kind: "long-press" | "touch"): boolean {
  if (isUnsupportedAdeActionError(error)) return true;
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(`does not support '${kind}'`)
    || message.includes(`apple.input ${kind} is not available`);
}

export function useAppleDeviceInput({
  deviceUdid,
  laneId,
  chatSessionId,
  enabled,
  runtimePinRef,
  onError,
  live = null,
  screenSize = null,
}: UseAppleDeviceInputArgs): AppleDeviceInputSender {
  const gestureRef = useRef<ActiveGesture | null>(null);
  const wheelRef = useRef<WheelScroll | null>(null);
  /** The channel whose host turned out to be too old for it. */
  const unsupportedRef = useRef<AppleLiveTouchChannel | null>(null);
  const screenSizeRef = useRef(screenSize);
  screenSizeRef.current = screenSize;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const fail = useCallback((error: unknown) => {
    onErrorRef.current?.(error);
  }, []);

  const scope = useMemo(
    () => ({ laneId, chatSessionId }),
    [chatSessionId, laneId],
  );

  const liftAll = useCallback(() => {
    const gesture = gestureRef.current;
    gestureRef.current = null;
    gesture?.finger?.cancel();
    const wheel = wheelRef.current;
    wheelRef.current = null;
    if (wheel?.timer) clearTimeout(wheel.timer);
    wheel?.finger?.cancel();
  }, []);

  // A finger never outlives the control behind it: Inspect on, a stream that
  // stopped, another device, chat or channel, and this view going away.
  useEffect(() => (enabled ? liftAll : undefined), [enabled, deviceUdid, scope, live, liftAll]);
  // The pointer's own `up` may never come once the window is not in front.
  useEffect(() => {
    window.addEventListener("blur", liftAll);
    return () => window.removeEventListener("blur", liftAll);
  }, [liftAll]);

  /** The whole gesture as the one action it was: `tap`, `longPress` or `drag`. */
  const sendWhole = useCallback((gesture: ActiveGesture) => {
    if (!deviceUdid) return;
    const x = gesture.lastX;
    const y = gesture.lastY;
    const pin = runtimePinRef.current;
    if (gesture.travel <= APPLE_TAP_SLOP_POINTS) {
      const heldMs = Date.now() - gesture.startedAt;
      if (heldMs >= APPLE_LONG_PRESS_THRESHOLD_MS) {
        const point = { deviceUdid, x: gesture.startX, y: gesture.startY, ...scope };
        void window.ade.iosSimulator
          .longPress({ ...point, durationMs: Math.min(MAX_LONG_PRESS_MS, heldMs) }, pin)
          .catch((error: unknown) => {
            // A host from before long press (no `longPress` action, or an
            // `apple.input` without `long-press`): the press still lands, as a tap.
            if (!isInputUnsupportedError(error, "long-press")) throw error;
            return window.ade.iosSimulator.tap(point, pin);
          })
          .catch(fail);
        return;
      }
      void window.ade.iosSimulator
        .tap({ deviceUdid, x, y, ...scope }, pin)
        .catch(fail);
      return;
    }
    const durationMs = Math.min(
      MAX_DRAG_MS,
      Math.max(MIN_DRAG_MS, Date.now() - gesture.startedAt),
    );
    void window.ade.iosSimulator
      .drag(
        {
          deviceUdid,
          startX: gesture.startX,
          startY: gesture.startY,
          endX: x,
          endY: y,
          durationMs,
          ...scope,
        },
        pin,
      )
      .catch(fail);
  }, [deviceUdid, fail, runtimePinRef, scope]);

  /** Put a finger on the device through the live channel, or null to send commands. */
  const startLive = useCallback((
    point: AppleTouchPoint,
    onRefused: (tooOld: boolean) => void,
  ): AppleLiveFinger | null => {
    if (!live || unsupportedRef.current === live) return null;
    return live.begin(point, (error) => {
      const tooOld = isInputUnsupportedError(error, "touch");
      if (tooOld) unsupportedRef.current = live;
      else fail(error);
      onRefused(tooOld);
    });
  }, [fail, live]);

  const goLive = useCallback((gesture: ActiveGesture, point: AppleTouchPoint) => {
    const finger = startLive(point, (tooOld) => {
      gesture.finger = null;
      gesture.route = tooOld ? "whole" : "failed";
      gesture.liveRefused = true;
      if (tooOld && gesture.ended) sendWhole(gesture);
    });
    gesture.finger = finger;
    gesture.liveRefused = finger === null;
    if (finger) gesture.route = "live";
  }, [sendWhole, startLive]);

  const send = useCallback((input: DeviceInput) => {
    if (!enabled || !deviceUdid) {
      liftAll();
      return;
    }
    const x = Math.round(input.x);
    const y = Math.round(input.y);
    if (input.phase === "begin") {
      // Also a wheel's finger: the device has one.
      liftAll();
      const gesture: ActiveGesture = {
        startX: x,
        startY: y,
        lastX: x,
        lastY: y,
        travel: 0,
        startedAt: Date.now(),
        finger: null,
        route: "whole",
        liveRefused: false,
        ended: false,
      };
      gestureRef.current = gesture;
      if (live?.kind === "socket") goLive(gesture, input);
      return;
    }
    const gesture = gestureRef.current;
    if (!gesture) return;
    gesture.travel = Math.max(
      gesture.travel,
      Math.hypot(x - gesture.startX, y - gesture.startY),
    );
    gesture.lastX = x;
    gesture.lastY = y;
    if (input.phase === "move") {
      if (
        live?.kind === "command"
        && gesture.route === "whole"
        && !gesture.liveRefused
        && gesture.travel > APPLE_TAP_SLOP_POINTS
        && Date.now() - gesture.startedAt >= LIVE_DRAG_AFTER_MS
      ) {
        goLive(gesture, { x: gesture.startX, y: gesture.startY });
      }
      gesture.finger?.move(input);
      return;
    }

    gestureRef.current = null;
    gesture.ended = true;
    if (gesture.finger) gesture.finger.end(input);
    else if (gesture.route === "whole") sendWhole(gesture);
  }, [deviceUdid, enabled, goLive, liftAll, live, sendWhole]);

  /** One notch as one `drag`: with no live channel there is no finger to keep down. */
  const dragWheel = useCallback((delta: { x: number; y: number; deltaX: number; deltaY: number }) => {
    // The finger moves opposite to the content, exactly as the helper's own
    // wheel path documents: scrolling the content down is a swipe up.
    const endX = delta.x - (delta.deltaX * WHEEL_TO_POINTS);
    const endY = delta.y - (delta.deltaY * WHEEL_TO_POINTS);
    void window.ade.iosSimulator
      .drag(
        {
          deviceUdid,
          startX: Math.round(delta.x),
          startY: Math.round(delta.y),
          endX: Math.round(endX),
          endY: Math.round(endY),
          durationMs: 120,
          ...scope,
        },
        runtimePinRef.current,
      )
      .catch(fail);
  }, [deviceUdid, fail, runtimePinRef, scope]);

  const scroll = useCallback((delta: { x: number; y: number; deltaX: number; deltaY: number }) => {
    if (!enabled || !deviceUdid) return;
    if (!Number.isFinite(delta.deltaX) || !Number.isFinite(delta.deltaY)) return;
    if (delta.deltaX === 0 && delta.deltaY === 0) return;
    // A finger is down already, and the device has one.
    if (gestureRef.current) return;
    const size = screenSizeRef.current;
    if (!live || unsupportedRef.current === live || !size) {
      dragWheel(delta);
      return;
    }
    const wheel: WheelScroll = wheelRef.current
      ?? { finger: null, x: 0, y: 0, stepX: 0, stepY: 0, timer: null };
    wheelRef.current = wheel;
    if (wheel.timer) clearTimeout(wheel.timer);
    wheel.timer = null;
    const stepX = wheel.stepX - (delta.deltaX * WHEEL_TO_POINTS);
    const stepY = wheel.stepY - (delta.deltaY * WHEEL_TO_POINTS);
    if (!wheel.finger) {
      wheel.stepX = stepX;
      wheel.stepY = stepY;
      if (Math.hypot(stepX, stepY) <= APPLE_TAP_SLOP_POINTS) {
        wheel.timer = setTimeout(() => {
          if (wheelRef.current === wheel) wheelRef.current = null;
        }, WHEEL_END_MS);
        return;
      }
      wheel.x = wheelStart(delta.x, stepX, size.width);
      wheel.y = wheelStart(delta.y, stepY, size.height);
      wheel.finger = startLive({ x: wheel.x, y: wheel.y }, () => {
        if (wheelRef.current !== wheel) return;
        if (wheel.timer) clearTimeout(wheel.timer);
        wheelRef.current = null;
      });
      if (!wheel.finger) {
        wheelRef.current = null;
        dragWheel({ x: delta.x, y: delta.y, deltaX: -stepX / WHEEL_TO_POINTS, deltaY: -stepY / WHEEL_TO_POINTS });
        return;
      }
      wheel.stepX = 0;
      wheel.stepY = 0;
    }
    const finger = wheel.finger;
    const wantedX = wheel.x + stepX;
    const wantedY = wheel.y + stepY;
    wheel.x = insideEdges(wantedX, size.width);
    wheel.y = insideEdges(wantedY, size.height);
    finger.move({ x: wheel.x, y: wheel.y });
    const lift = (): void => {
      if (wheelRef.current !== wheel) return;
      wheelRef.current = null;
      finger.end({ x: wheel.x, y: wheel.y });
    };
    // Out of screen: up now, and the next notch starts at the pointer again.
    if (wheel.x !== wantedX || wheel.y !== wantedY) lift();
    else wheel.timer = setTimeout(lift, WHEEL_END_MS);
  }, [deviceUdid, dragWheel, enabled, live, startLive]);

  const key = useCallback((event: {
    key: string;
    metaKey: boolean;
    ctrlKey: boolean;
    altKey: boolean;
  }): boolean => {
    if (!enabled || !deviceUdid) return false;
    const text = appleKeyText(event);
    if (text == null) return false;
    void window.ade.iosSimulator
      .typeText({ deviceUdid, text, ...scope }, runtimePinRef.current)
      .catch(fail);
    return true;
  }, [deviceUdid, enabled, fail, runtimePinRef, scope]);

  return { send, scroll, key };
}
