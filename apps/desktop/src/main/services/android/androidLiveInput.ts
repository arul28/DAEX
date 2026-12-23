import type { AppleLiveTouch, AppleLiveTouchSample } from "../ios/appleStreamLiveInput";
import type { AppleStreamOwningService } from "../ios/appleStreamRelayForService";
import type { AndroidLiveFinger, AndroidStreamHub } from "./androidStream";

/*
 * Live touch and hinge input from a granted viewer's stream socket.
 *
 * The relay owns who may send (`appleStreamLiveInput.ts`: the controller-only
 * grant, its 30 s life, the lane's device and lease on every message, and the
 * lift when any of them goes). This file is what the emulator does with it.
 *
 * scrcpy stamps a touch with the time it injects it, not the time the finger
 * moved. Samples that a slow link delivers in one clump would so become one
 * jump, and a flick released inside it would fling at a wild speed. So a clump
 * is replayed near the finger's own spacing: a little faster, to catch up, and
 * never more than `MAX_BEHIND_MS` behind. Samples that arrive on time go out
 * as they arrive, with no timer.
 *
 * Points are fractions of the video frame, which is the space scrcpy takes, so
 * a gesture needs no display size and cannot be off by one after a fold.
 *
 * Node built-ins and relative imports only, so it runs under `tsx`.
 */

/** The replay runs this much faster than the finger did, so a late gesture catches up. */
const CATCH_UP = 0.75;
/** A clump longer than this loses its oldest moves rather than lag the finger. */
const MAX_BEHIND_MS = 40;
/** A sample due this soon goes now: a Windows timer can take 15 ms to wait for 3. */
const EARLY_MS = 6;
/** No word for this long and the finger comes up. The phone repeats a still finger well inside it. */
const IDLE_RELEASE_MS = 4_000;
/** Travel, as a share of the frame's long edge, past which a gesture is drawn as a drag on a recording. */
const DRAG_TRAVEL = 0.012;

type Point = { x: number; y: number };

type Gesture = {
  g: number;
  serial: string;
  /** The video's size at the begin. Another one means the picture changed under the finger. */
  frame: { width: number; height: number };
  /** The fingers on the glass, by scrcpy slot. */
  down: Map<0 | 1, Point>;
  queue: Array<{ dueMs: number; sample: AppleLiveTouchSample | null; lift: boolean }>;
  lastDueMs: number;
  lastSampleMs: number;
  timer: ReturnType<typeof setTimeout> | null;
  idle: ReturnType<typeof setTimeout> | null;
  start: Point;
  last: Point;
  startedAtMs: number;
};

/** A finished gesture in frame fractions, for the recording that runs. */
export type AndroidLiveGestureNote = {
  frame: { width: number; height: number };
  from: Point;
  to: Point;
  dragged: boolean;
  startedAtMs: number;
};

export type AndroidLiveInputDeps = {
  streams: Pick<AndroidStreamHub, "sendLiveFingers" | "videoSize">;
  /** The lane's own device, by AVD name. */
  laneAvd: (laneId: string) => string | null;
  /** The lane that holds this AVD as its own device. */
  laneOf: (avdName: string) => string | null;
  /** The serial of the lane's live stream, when one runs. */
  liveStreamSerial: (laneId: string) => string | null;
  /** Whether that serial is this AVD's emulator now. Asked once per gesture. */
  servesAvd: (serial: string, avdName: string) => boolean;
  /** The chat (or the name) that holds the lane's device lease. */
  leaseOwner: (laneId: string) => string | null;
  followHinge: (laneId: string, angle: number) => void;
  /** The screen may differ now: a gesture began or ended. */
  onTouched: (laneId: string) => void;
  onGesture: (laneId: string, note: AndroidLiveGestureNote) => void;
  now?: () => number;
};

function pointsOf(sample: AppleLiveTouchSample): Point[] {
  const first = { x: sample[1], y: sample[2] };
  return sample.length === 5 ? [first, { x: sample[3], y: sample[4] }] : [first];
}

function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** What the fingers do to get from where they are to `points`. Updates `down`. */
function fingersFor(down: Map<0 | 1, Point>, points: readonly Point[]): AndroidLiveFinger[] {
  const out: AndroidLiveFinger[] = [];
  const held = [...down.entries()];
  const targets = new Map<0 | 1, Point>();
  if (points.length === 1 && held.length === 2) {
    // One of two fingers came up. The one that stays is the nearer one.
    const [a, b] = held as [[0 | 1, Point], [0 | 1, Point]];
    targets.set(distance(a[1], points[0]!) <= distance(b[1], points[0]!) ? a[0] : b[0], points[0]!);
  } else if (points.length === 2 && held.length === 1) {
    const [slot, at] = held[0]!;
    const other = slot === 0 ? 1 : 0;
    const keepsFirst = distance(at, points[0]!) <= distance(at, points[1]!);
    targets.set(slot, keepsFirst ? points[0]! : points[1]!);
    targets.set(other, keepsFirst ? points[1]! : points[0]!);
  } else {
    points.forEach((point, index) => targets.set(index === 0 ? (held[0]?.[0] ?? 0) : (held[1]?.[0] ?? 1), point));
  }
  for (const [slot, at] of held) {
    if (targets.has(slot)) continue;
    out.push({ action: "up", slot, ...at });
    down.delete(slot);
  }
  for (const [slot, point] of targets) {
    out.push({ action: down.has(slot) ? "move" : "down", slot, ...point });
    down.set(slot, point);
  }
  return out;
}

export function createAndroidLiveInput(deps: AndroidLiveInputDeps) {
  const now = deps.now ?? (() => performance.now());
  /** One gesture per emulator: a second viewer's ends the first. */
  const gestures = new Map<string, Gesture>();

  const forget = (avdName: string, gesture: Gesture): void => {
    if (gesture.timer) clearTimeout(gesture.timer);
    if (gesture.idle) clearTimeout(gesture.idle);
    gesture.timer = null;
    gesture.idle = null;
    gesture.queue = [];
    if (gestures.get(avdName) === gesture) gestures.delete(avdName);
  };

  /** Every finger up where it is, now. */
  const lift = (avdName: string, gesture: Gesture): void => {
    const fingers = [...gesture.down].map(([slot, at]) => ({ action: "up" as const, slot, ...at }));
    gesture.down.clear();
    forget(avdName, gesture);
    if (fingers.length > 0) deps.streams.sendLiveFingers(gesture.serial, fingers);
    const laneId = deps.laneOf(avdName);
    if (laneId) deps.onTouched(laneId);
  };

  const finish = (avdName: string, gesture: Gesture): void => {
    lift(avdName, gesture);
    const laneId = deps.laneOf(avdName);
    if (!laneId) return;
    const { frame, start, last } = gesture;
    const travel = Math.hypot((last.x - start.x) * frame.width, (last.y - start.y) * frame.height);
    deps.onGesture(laneId, {
      frame,
      from: start,
      to: last,
      dragged: travel > Math.max(frame.width, frame.height) * DRAG_TRAVEL,
      startedAtMs: gesture.startedAtMs,
    });
  };

  /** Send what is due. False when the emulator did not take it; the gesture is over then. */
  const play = (avdName: string, gesture: Gesture): boolean => {
    if (gesture.timer) clearTimeout(gesture.timer);
    gesture.timer = null;
    const frame = deps.streams.videoSize(gesture.serial);
    if (!frame || frame.width !== gesture.frame.width || frame.height !== gesture.frame.height) {
      // A fold or a turn: the same fraction is another place now.
      lift(avdName, gesture);
      return false;
    }
    const at = now() + EARLY_MS;
    const fingers: AndroidLiveFinger[] = [];
    let lifted = false;
    while (gesture.queue[0] && gesture.queue[0].dueMs <= at) {
      const entry = gesture.queue.shift()!;
      if (entry.sample) {
        const points = pointsOf(entry.sample);
        fingers.push(...fingersFor(gesture.down, points));
        gesture.last = points[0]!;
      }
      if (entry.lift) lifted = true;
    }
    if (fingers.length > 0 && !deps.streams.sendLiveFingers(gesture.serial, fingers)) {
      forget(avdName, gesture);
      return false;
    }
    if (lifted) {
      finish(avdName, gesture);
      return true;
    }
    const next = gesture.queue[0];
    if (next) {
      gesture.timer = setTimeout(() => {
        gesture.timer = null;
        play(avdName, gesture);
      }, Math.max(1, Math.round(next.dueMs - now())));
      gesture.timer.unref?.();
    }
    return true;
  };

  const queueSamples = (gesture: Gesture, samples: readonly AppleLiveTouchSample[], liftAfter: boolean): void => {
    const at = now();
    for (const sample of samples) {
      const dueMs = Math.max(at, gesture.lastDueMs + CATCH_UP * Math.max(0, sample[0] - gesture.lastSampleMs));
      gesture.queue.push({ dueMs, sample, lift: false });
      gesture.lastDueMs = dueMs;
      gesture.lastSampleMs = Math.max(gesture.lastSampleMs, sample[0]);
    }
    if (liftAfter) {
      const tail = gesture.queue.at(-1);
      if (tail) tail.lift = true;
      else gesture.queue.push({ dueMs: at, sample: null, lift: true });
    }
    const behind = gesture.lastDueMs - at - MAX_BEHIND_MS;
    if (behind <= 0) return;
    gesture.lastDueMs -= behind;
    for (const entry of gesture.queue) entry.dueMs -= behind;
    // Of the moves that are now in the past, only where the finger got to counts.
    let late = 0;
    while (gesture.queue[late + 1] && gesture.queue[late + 1]!.dueMs <= at) late += 1;
    gesture.queue.splice(0, late);
  };

  const armIdle = (avdName: string, gesture: Gesture): void => {
    if (gesture.idle) clearTimeout(gesture.idle);
    gesture.idle = setTimeout(() => lift(avdName, gesture), IDLE_RELEASE_MS);
    gesture.idle.unref?.();
  };

  const begin = (avdName: string, touch: AppleLiveTouch): boolean => {
    const first = touch.s[0];
    const laneId = deps.laneOf(avdName);
    const serial = laneId ? deps.liveStreamSerial(laneId) : null;
    const frame = serial ? deps.streams.videoSize(serial) : null;
    if (!first || !laneId || !serial || !frame || !deps.servesAvd(serial, avdName)) return false;
    const before = gestures.get(avdName);
    if (before) lift(avdName, before);
    const start = pointsOf(first)[0]!;
    const gesture: Gesture = {
      g: touch.g,
      serial,
      frame: { width: frame.width, height: frame.height },
      down: new Map(),
      queue: [],
      lastDueMs: now(),
      lastSampleMs: first[0],
      timer: null,
      idle: null,
      start,
      last: start,
      startedAtMs: Date.now(),
    };
    gestures.set(avdName, gesture);
    deps.onTouched(laneId);
    queueSamples(gesture, touch.s, false);
    armIdle(avdName, gesture);
    return play(avdName, gesture);
  };

  const sendLiveTouch = (avdName: string, touch: AppleLiveTouch): boolean => {
    if (touch.p === "begin") return begin(avdName, touch);
    const gesture = gestures.get(avdName);
    if (!gesture || gesture.g !== touch.g) return false;
    if (touch.p === "cancel") {
      lift(avdName, gesture);
      return true;
    }
    queueSamples(gesture, touch.s, touch.p === "end");
    armIdle(avdName, gesture);
    return play(avdName, gesture);
  };

  return {
    relay: {
      supportsLiveInput: () => true,
      getClaimedDevice: ({ laneId }) => (laneId ? deps.laneAvd(laneId) : null),
      getControlOwner: ({ laneId }) => (laneId ? deps.leaseOwner(laneId) : null),
      sendLiveTouch,
      releaseLiveTouch: (avdName, g) => {
        const gesture = gestures.get(avdName);
        if (!gesture || (g !== undefined && gesture.g !== g)) return false;
        lift(avdName, gesture);
        return true;
      },
      // A turn is not taken: Android turns the picture itself, and a lock from
      // here would change the emulator's own setting.
      sendLiveHinge: (avdName, { angle }) => {
        const laneId = deps.laneOf(avdName);
        if (angle == null || !laneId) return false;
        deps.followHinge(laneId, angle);
        return true;
      },
    } satisfies Partial<AppleStreamOwningService>,

    dispose(): void {
      for (const [avdName, gesture] of [...gestures]) lift(avdName, gesture);
    },
  };
}
