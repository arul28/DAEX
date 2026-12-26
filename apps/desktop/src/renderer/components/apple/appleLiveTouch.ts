/**
 * A finger that moves the simulator while it is down, in two ways:
 *
 * - `socket` (the web client): messages on the video's own WebSocket, which the
 *   host takes only while this viewer holds a control grant
 *   (`useAppleLiveTouch`). Each sample carries its time, and the simulator
 *   replays the finger at that speed, so taps, presses and flicks go this way too.
 * - `command` (a desktop, on this Mac or another one): one `touch` call per
 *   move. A round trip sits between two calls, so a flick would lose its speed
 *   and a slow tap would turn into a press; the caller keeps those as one
 *   command each and sends only a drag this way.
 *
 * Either way the host lifts a finger it hears nothing about, so a still one
 * repeats where it is.
 */

/** Device POINTS on the raw frame: what the presenters report. */
export type AppleTouchPoint = { x: number; y: number };

export type AppleLiveFinger = {
  move(point: AppleTouchPoint): void;
  end(point: AppleTouchPoint): void;
  /** Lift it where it is: the window lost focus, or the device is not ours to drive any more. */
  cancel(): void;
};

export type AppleLiveTouchChannel = {
  kind: "socket" | "command";
  /**
   * Put a finger down. Null when it cannot go down this way now, and the
   * caller sends a command. `onRefused` says a finger that seemed to go down
   * did not; it may come after `end`.
   */
  begin(point: AppleTouchPoint, onRefused: (error: unknown) => void): AppleLiveFinger | null;
};

/** The host lifts a finger after four quiet seconds. */
const STILL_REPEAT_MS = 1_000;

/** Calls `repeat` for each second in which nothing was `sent`. */
function whileStill(repeat: () => void): { sent(): void; stop(): void } {
  let quiet = true;
  const timer = setInterval(() => {
    if (quiet) repeat();
    quiet = true;
  }, STILL_REPEAT_MS);
  return {
    sent: () => { quiet = false; },
    stop: () => clearInterval(timer),
  };
}

function fraction(value: number, size: number): number {
  return Math.round(Math.min(1, Math.max(0, value / size)) * 100_000) / 100_000;
}

export function createAppleSocketTouch(deps: {
  /** False when the socket is not open. */
  send: (message: Record<string, unknown>) => boolean;
  /** Whether the host takes this viewer's input right now. */
  granted: () => boolean;
  /** The size the points are measured in. */
  size: () => { width: number; height: number } | null;
  /** The panel on screen, so a finger lands on the one the person saw. */
  screenId: () => number | null;
}): AppleLiveTouchChannel {
  let gestures = 0;
  return {
    kind: "socket",
    begin(point) {
      const size = deps.size();
      if (!size || !deps.granted()) return null;
      gestures += 1;
      const g = gestures;
      const startedAt = performance.now();
      const scr = deps.screenId();
      let last = point;
      let down = true;
      const say = (p: "begin" | "move" | "end", at: AppleTouchPoint): boolean => deps.send({
        t: "touch",
        g,
        p,
        ...(p === "begin" && scr !== null ? { scr } : {}),
        s: [[Math.round(performance.now() - startedAt), fraction(at.x, size.width), fraction(at.y, size.height)]],
      });
      if (!say("begin", point)) return null;
      const still = whileStill(() => say("move", last));
      const lift = (send: () => void): void => {
        if (!down) return;
        down = false;
        still.stop();
        send();
      };
      return {
        move(next) {
          if (!down) return;
          last = next;
          still.sent();
          say("move", next);
        },
        end: (at) => lift(() => say("end", at)),
        // No sample: the host lifts the finger where it is.
        cancel: () => lift(() => deps.send({ t: "touch", g, p: "cancel", s: [] })),
      };
    },
  };
}

export function createAppleCommandTouch(
  touch: (phase: "begin" | "move" | "end", point: AppleTouchPoint) => Promise<unknown>,
): AppleLiveTouchChannel {
  return {
    kind: "command",
    begin(point, onRefused) {
      let last = point;
      let waiting: AppleTouchPoint | null = null;
      // One move is out at a time, so a slow machine gets fewer, newer moves
      // and never a queue of old ones.
      let busy = true;
      let down = true;
      const pump = (): void => {
        if (!down || busy || !waiting) return;
        const next = waiting;
        waiting = null;
        busy = true;
        // A lost move is followed by a newer one, or by the lift.
        void touch("move", next).catch(() => {}).finally(() => {
          busy = false;
          pump();
        });
      };
      const still = whileStill(() => {
        waiting = last;
        pump();
      });
      const lift = (at: AppleTouchPoint): void => {
        if (!down) return;
        down = false;
        still.stop();
        // Behind whatever is out: the host runs a lane's touches in order.
        void touch("end", at).catch(() => {});
      };
      void touch("begin", point).then(
        () => {
          busy = false;
          pump();
        },
        (error: unknown) => {
          down = false;
          still.stop();
          onRefused(error);
        },
      );
      return {
        move(next) {
          last = next;
          waiting = next;
          still.sent();
          pump();
        },
        end: lift,
        cancel: () => lift(last),
      };
    },
  };
}
