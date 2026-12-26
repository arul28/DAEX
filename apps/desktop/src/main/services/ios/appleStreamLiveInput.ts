import { randomBytes } from "node:crypto";

import { isAppleDeviceOrientation } from "../../../shared/appleOrientation";
import {
  APPLE_DEVICE_POSES,
  type AppleDeviceOrientation,
  type AppleDevicePose,
} from "../../../shared/types/iosSimulator";

/**
 * Live touch and hinge input on the stream socket.
 *
 * A stream ticket is a viewer's, and input is a controller's. So the socket
 * alone may never drive the device: each ticket names a `viewerId`, and the
 * controller-only sync command `apple.controlGrant` allows input for that id for
 * `APPLE_STREAM_CONTROL_GRANT_TTL_MS`. Every message checks the grant again,
 * and that the lane still holds the same device and no other chat claimed it.
 *
 * A finger never stays down: a closed socket, a hidden viewer, a revoked or
 * expired grant, and a changed device or owner all lift it.
 *
 * The messages, one JSON text frame each:
 * - `{t:"touch",g,p:"begin"|"move"|"end"|"cancel",scr?,s:[[ms,x,y],…]}`: one
 *   gesture `g`, oldest sample first. `ms` counts from the gesture's begin, and
 *   the helper replays the finger at that speed. The points are fractions of
 *   the raw frame, and two fingers are `[ms,x,y,x2,y2]`.
 * - `{t:"hinge",a?,panel?,o?,pose?}`: the phone's own fold and turn.
 *
 * Everything here is in memory, so a message costs no sync round trip.
 */

/** A grant ends this long after it was given or renewed. */
export const APPLE_STREAM_CONTROL_GRANT_TTL_MS = 30_000;
/** One code for "no such viewer", "another lane's" and "another device's": it says nothing about the id. */
export const APPLE_STREAM_VIEWER_UNKNOWN_CODE = "APPLE_STREAM_VIEWER_UNKNOWN" as const;

const MAX_TOUCH_SAMPLES = 16;
const MAX_SCREEN_ID = 255;
/** The longest gesture the helper takes: a day. */
const MAX_GESTURE_MS = 86_400_000;
/** Samples of a late burst that wait together: half a second of a fast finger. The oldest go first. */
const MAX_PENDING_SAMPLES = 128;
/** At most 60 folds a second reach the device; the newest wins. */
const HINGE_MIN_INTERVAL_MS = 17;
/**
 * Moves arriving in the same millisecond slab go out as one batch. Begin and
 * end never wait. Kept at 1 ms so 120 Hz ProMotion frames (~8.3 ms) never wait
 * on a timer while same-packet bursts still coalesce into one helper write.
 */
const TOUCH_MOVE_MIN_INTERVAL_MS = 1;

export type AppleLiveTouchPhase = "begin" | "move" | "end" | "cancel";

/** One timed touch sample: `[ms, x, y]` or `[ms, x, y, x2, y2]` in 0..1 frame fractions. */
export type AppleLiveTouchSample =
  | [number, number, number]
  | [number, number, number, number, number];

export type AppleLiveHinge = {
  angle?: number | null;
  pose?: AppleDevicePose | null;
  orientation?: AppleDeviceOrientation | null;
};

export type AppleLiveTouch = {
  /** Unique on this relay: two viewers may both call their gesture 1. */
  g: number;
  p: AppleLiveTouchPhase;
  scr: number | null;
  /** Empty for a lift where the finger is. */
  s: AppleLiveTouchSample[];
};

export type AppleStreamLiveInputDeps = {
  /**
   * Whether the lane still holds `deviceUdid` and `chatSessionId` may drive it.
   * Asked for every message. Without it all input is refused.
   */
  liveInputAllowed?: (args: { laneId: string; deviceUdid: string; chatSessionId: string | null }) => boolean;
  onLiveHinge?: (args: { laneId: string; deviceUdid: string } & AppleLiveHinge) => unknown;
  /** Answers false when the device did not take it. */
  onLiveTouch?: (args: { laneId: string; deviceUdid: string } & AppleLiveTouch) => unknown;
  /** The viewer is gone or lost its grant with a finger down: lift it. */
  onLiveTouchDisconnect?: (args: { laneId: string; deviceUdid: string; g: number }) => unknown;
};

export type AppleControlGrantArgs = {
  viewerId: string;
  laneId: string;
  deviceUdid: string;
  chatSessionId?: string | null;
  /** Who asks, as the host knows them. Must be who asked for the ticket. */
  peerId?: string | null;
};

type ControlGrant = {
  deviceUdid: string;
  chatSessionId: string | null;
  expiresAtMs: number;
  timer: ReturnType<typeof setTimeout>;
};

type HeldGesture = {
  wireId: number;
  id: number;
  deviceUdid: string;
  scr: number | null;
  pending: AppleLiveTouchSample[];
  lastMoveAt: number;
  timer: ReturnType<typeof setTimeout> | null;
};

type LiveViewer = {
  laneId: string;
  peerId: string | null;
  grant: ControlGrant | null;
  gesture: HeldGesture | null;
  hinge: AppleLiveHinge | null;
  hingeTimer: ReturnType<typeof setTimeout> | null;
  lastHingeAt: number;
};

function isFraction(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 1;
}

function isAppleDevicePose(value: unknown): value is AppleDevicePose {
  return typeof value === "string" && (APPLE_DEVICE_POSES as readonly string[]).includes(value);
}

/** The batch's samples, or null when empty, non-monotonic, or outside valid frame bounds. */
function readSamples(value: unknown): AppleLiveTouchSample[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_TOUCH_SAMPLES) return null;
  const samples: AppleLiveTouchSample[] = [];
  let prevMs = 0;
  for (const row of value) {
    if (!Array.isArray(row) || (row.length !== 3 && row.length !== 5)) return null;
    const ms = row[0];
    const x1 = row[1];
    const y1 = row[2];
    if (typeof ms !== "number" || !(ms >= prevMs && ms <= MAX_GESTURE_MS)) return null;
    if (!isFraction(x1) || !isFraction(y1)) return null;
    if (row.length === 5) {
      const x2 = row[3];
      const y2 = row[4];
      if (!isFraction(x2) || !isFraction(y2)) return null;
      samples.push([ms, x1, y1, x2, y2]);
    } else {
      samples.push([ms, x1, y1]);
    }
    prevMs = ms;
  }
  return samples;
}

/** The fold and turn a message asks for, or null when it asks for nothing valid. */
function readHinge(message: Record<string, unknown>): AppleLiveHinge | null {
  const { a, pose, o, panel } = message;
  const validAngle = a == null ? null : typeof a === "number" && a >= 0 && a <= 180 ? a : undefined;
  if (validAngle === undefined) return null;
  const validPose = pose == null ? null : isAppleDevicePose(pose) ? pose : undefined;
  if (validPose === undefined) return null;
  const validOrientation = o == null
    ? null
    : typeof o === "string" && isAppleDeviceOrientation(o)
      ? o
      : undefined;
  if (validOrientation === undefined) return null;
  if (panel != null && panel !== "cover" && panel !== "inner") return null;
  const hinge: AppleLiveHinge = {};
  if (validPose !== null) hinge.pose = validPose;
  else if (validAngle !== null) hinge.angle = validAngle;
  // A phone that cannot read its angle still knows which display is on.
  else if (panel != null) hinge.angle = panel === "cover" ? 0 : 180;
  if (validOrientation !== null) hinge.orientation = validOrientation;
  return hinge.pose != null || hinge.angle != null || hinge.orientation != null ? hinge : null;
}

function isTouchPhase(value: unknown): value is AppleLiveTouchPhase {
  return value === "begin" || value === "move" || value === "end" || value === "cancel";
}

export function createAppleStreamLiveInput(deps: AppleStreamLiveInputDeps & {
  now: () => number;
  warn: (event: string, data: Record<string, unknown>) => void;
}) {
  const viewers = new Map<string, LiveViewer>();
  let nextGestureId = 0;

  /** A device callback that throws must not reach the socket's message handler. */
  const call = (laneId: string, run: () => unknown): boolean => {
    try {
      return run() !== false;
    } catch (error) {
      deps.warn("apple.stream_live_input_failed", {
        laneId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  };

  const sendTouch = (viewer: LiveViewer, gesture: HeldGesture, p: AppleLiveTouchPhase, s: AppleLiveTouchSample[]): boolean => {
    const onLiveTouch = deps.onLiveTouch;
    return onLiveTouch != null && call(viewer.laneId, () => onLiveTouch({
      laneId: viewer.laneId,
      deviceUdid: gesture.deviceUdid,
      g: gesture.id,
      p,
      scr: gesture.scr,
      s,
    }));
  };

  const lift = (viewer: LiveViewer): void => {
    const gesture = viewer.gesture;
    if (!gesture) return;
    viewer.gesture = null;
    if (gesture.timer) clearTimeout(gesture.timer);
    const onDisconnect = deps.onLiveTouchDisconnect;
    if (onDisconnect) {
      call(viewer.laneId, () => onDisconnect({
        laneId: viewer.laneId,
        deviceUdid: gesture.deviceUdid,
        g: gesture.id,
      }));
    } else {
      sendTouch(viewer, gesture, "end", []);
    }
  };

  const dropPending = (viewer: LiveViewer): void => {
    lift(viewer);
    viewer.hinge = null;
    if (viewer.hingeTimer) clearTimeout(viewer.hingeTimer);
    viewer.hingeTimer = null;
  };

  const endGrant = (viewer: LiveViewer): void => {
    if (viewer.grant) clearTimeout(viewer.grant.timer);
    viewer.grant = null;
    dropPending(viewer);
  };

  const mayDrive = (laneId: string, deviceUdid: string, chatSessionId: string | null): boolean => {
    try {
      return deps.liveInputAllowed?.({ laneId, deviceUdid, chatSessionId }) === true;
    } catch {
      // Not known to be allowed is not allowed.
      return false;
    }
  };

  /** The viewer's grant when it holds right now. One that does not is ended here. */
  const activeGrant = (viewer: LiveViewer): ControlGrant | null => {
    const grant = viewer.grant;
    if (!grant) return null;
    if (grant.expiresAtMs > deps.now() && mayDrive(viewer.laneId, grant.deviceUdid, grant.chatSessionId)) return grant;
    endGrant(viewer);
    return null;
  };

  const flushMoves = (viewer: LiveViewer, gesture: HeldGesture): void => {
    if (gesture.timer) clearTimeout(gesture.timer);
    gesture.timer = null;
    if (gesture.pending.length === 0) return;
    const samples = gesture.pending;
    gesture.pending = [];
    gesture.lastMoveAt = deps.now();
    sendTouch(viewer, gesture, "move", samples);
  };

  const onTouch = (viewer: LiveViewer, message: Record<string, unknown>): void => {
    const phase = message.p;
    const wireId = message.g;
    if (!isTouchPhase(phase) || typeof wireId !== "number" || !Number.isSafeInteger(wireId) || wireId < 0) return;
    const grant = activeGrant(viewer);
    if (!grant) return;
    const samples = readSamples(message.s);
    if (phase === "begin") {
      const rawScr = message.scr ?? null;
      if (!samples) return;
      let scr: number | null = null;
      if (rawScr !== null) {
        if (typeof rawScr !== "number" || !Number.isInteger(rawScr) || rawScr < 0 || rawScr > MAX_SCREEN_ID) return;
        scr = rawScr;
      }
      lift(viewer);
      nextGestureId += 1;
      const gesture: HeldGesture = {
        wireId,
        id: nextGestureId,
        deviceUdid: grant.deviceUdid,
        scr,
        pending: [],
        lastMoveAt: deps.now(),
        timer: null,
      };
      if (sendTouch(viewer, gesture, "begin", samples)) viewer.gesture = gesture;
      return;
    }
    const gesture = viewer.gesture;
    if (!gesture || gesture.wireId !== wireId) return;
    if (phase === "move") {
      if (!samples) return;
      gesture.pending = [...gesture.pending, ...samples].slice(-MAX_PENDING_SAMPLES);
      const waitMs = gesture.lastMoveAt + TOUCH_MOVE_MIN_INTERVAL_MS - deps.now();
      if (waitMs <= 0) {
        flushMoves(viewer, gesture);
      } else if (!gesture.timer) {
        gesture.timer = setTimeout(() => {
          gesture.timer = null;
          if (viewer.gesture === gesture && activeGrant(viewer)) flushMoves(viewer, gesture);
        }, waitMs);
        gesture.timer.unref?.();
      }
      return;
    }
    // The finger comes up where it is when the message's own point is unreadable.
    flushMoves(viewer, gesture);
    viewer.gesture = null;
    sendTouch(viewer, gesture, phase, samples ?? []);
  };

  const flushHinge = (viewer: LiveViewer, deviceUdid: string): void => {
    const hinge = viewer.hinge;
    viewer.hinge = null;
    if (!hinge) return;
    viewer.lastHingeAt = deps.now();
    call(viewer.laneId, () => deps.onLiveHinge?.({ laneId: viewer.laneId, deviceUdid, ...hinge }));
  };

  const onHinge = (viewer: LiveViewer, message: Record<string, unknown>): void => {
    const next = readHinge(message);
    if (!next) return;
    const grant = activeGrant(viewer);
    if (!grant) return;
    // The newest fold replaces a waiting one, and a turn that waits beside it stays.
    const folds = next.angle != null || next.pose != null;
    const orientation = next.orientation ?? viewer.hinge?.orientation;
    viewer.hinge = {
      ...(folds ? { angle: next.angle, pose: next.pose } : { angle: viewer.hinge?.angle, pose: viewer.hinge?.pose }),
      ...(orientation ? { orientation } : {}),
    };
    const waitMs = viewer.lastHingeAt + HINGE_MIN_INTERVAL_MS - deps.now();
    if (waitMs <= 0) {
      flushHinge(viewer, grant.deviceUdid);
    } else if (!viewer.hingeTimer) {
      viewer.hingeTimer = setTimeout(() => {
        viewer.hingeTimer = null;
        const current = activeGrant(viewer);
        if (current) flushHinge(viewer, current.deviceUdid);
      }, waitMs);
      viewer.hingeTimer.unref?.();
    }
  };

  /** The viewer only when the id, the lane and the asking device all match. */
  const find = (args: { viewerId: string; laneId: string; peerId?: string | null }): LiveViewer | null => {
    const viewer = viewers.get(args.viewerId);
    return viewer && viewer.laneId === args.laneId && viewer.peerId === (args.peerId ?? null) ? viewer : null;
  };

  return {
    /** Name a ticket's viewer. It has no grant. */
    register(args: { laneId: string; peerId?: string | null }): string {
      const viewerId = randomBytes(18).toString("base64url");
      viewers.set(viewerId, {
        laneId: args.laneId,
        peerId: args.peerId ?? null,
        grant: null,
        gesture: null,
        hinge: null,
        hingeTimer: null,
        lastHingeAt: 0,
      });
      return viewerId;
    },

    /** The ticket expired or the socket closed. */
    forget(viewerId: string): void {
      const viewer = viewers.get(viewerId);
      if (!viewer) return;
      viewers.delete(viewerId);
      endGrant(viewer);
    },

    /** Lift what the viewer holds and keep its grant: it went hidden. */
    release(viewerId: string): void {
      const viewer = viewers.get(viewerId);
      if (viewer) dropPending(viewer);
    },

    /** The caller has already checked that the asker is a controller. */
    grant(args: AppleControlGrantArgs): { ok: true; expiresInMs: number } {
      const viewer = find(args);
      if (!viewer) {
        throw Object.assign(
          new Error(`${APPLE_STREAM_VIEWER_UNKNOWN_CODE}: this live view is not open any more. Open it again to control the device.`),
          { code: APPLE_STREAM_VIEWER_UNKNOWN_CODE },
        );
      }
      const nextChatSessionId = args.chatSessionId ?? null;
      // The rule every message is held to, said in words before the first one.
      if (!mayDrive(args.laneId, args.deviceUdid, nextChatSessionId)) {
        throw new Error("This device is not this lane's own, or another chat is driving it now.");
      }
      if (viewer.grant) clearTimeout(viewer.grant.timer);
      // A renewal keeps the finger down only when targeting the same device and chat session.
      if (
        viewer.grant
        && (viewer.grant.deviceUdid !== args.deviceUdid || viewer.grant.chatSessionId !== nextChatSessionId)
      ) {
        dropPending(viewer);
      }
      const timer = setTimeout(() => {
        if (viewer.grant?.timer === timer) endGrant(viewer);
      }, APPLE_STREAM_CONTROL_GRANT_TTL_MS);
      timer.unref?.();
      viewer.grant = {
        deviceUdid: args.deviceUdid,
        chatSessionId: nextChatSessionId,
        expiresAtMs: deps.now() + APPLE_STREAM_CONTROL_GRANT_TTL_MS,
        timer,
      };
      return { ok: true, expiresInMs: APPLE_STREAM_CONTROL_GRANT_TTL_MS };
    },

    /** Ends the grant. A viewer that is gone has none, so that is a success too. */
    revoke(args: { viewerId: string; laneId: string; peerId?: string | null }): { ok: true; expiresInMs: number } {
      const viewer = find(args);
      if (viewer) endGrant(viewer);
      return { ok: true, expiresInMs: 0 };
    },

    /** A `touch` or `hinge` message from the viewer's own socket. */
    onMessage(viewerId: string, message: Record<string, unknown>): void {
      const viewer = viewers.get(viewerId);
      if (!viewer) return;
      if (message.t === "touch") onTouch(viewer, message);
      else if (message.t === "hinge") onHinge(viewer, message);
    },

    dispose(): void {
      for (const viewer of viewers.values()) endGrant(viewer);
      viewers.clear();
    },
  };
}
