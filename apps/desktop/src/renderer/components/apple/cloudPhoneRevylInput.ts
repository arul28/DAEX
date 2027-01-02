import type { CloudPhonePoints } from "../../../shared/cloudPhoneViewer";
import type { CloudPhoneViewInputPhase } from "../../../shared/types/cloudPhoneView";

/**
 * A person's touches and keys on a DAEX Cloud iPhone the desktop plays itself:
 * the `STREAM` / `MANUAL_*` messages of DAEX's viewer page
 * (`phoneViewerPage.ts`), over the link's own socket. Keep the two alike: a
 * phone cannot tell which of them is talking.
 *
 * Points are the phone's own. Moves go once a frame, typed text goes to the
 * field last tapped, and what waited for a lost connection is dropped: a tap
 * must land on the screen the person saw.
 */

type Point = { x: number; y: number };

export type RevylInputOptions = {
  /** Null: this link only watches, and every call here does nothing. */
  url: string | null;
  points: CloudPhonePoints;
  /** The phone said it ended. */
  onEnded: () => void;
  /** The socket refused this link: a fresh one is needed. Reconnects go on meanwhile. */
  onLinkRefused?: () => void;
  /** The socket never opened from this page: the caller drives the phone another way. */
  onUnreachable?: () => void;
  deps?: Partial<{
    openSocket: (url: string) => WebSocket;
    now: () => number;
    requestFrame: (run: () => void) => number;
    cancelFrame: (id: number) => void;
  }>;
};

export type RevylInput = {
  pointer: (phase: CloudPhoneViewInputPhase, x: number, y: number) => void;
  scroll: (x: number, y: number, deltaX: number, deltaY: number) => void;
  /** True when the phone takes this key. */
  key: (key: string) => boolean;
  text: (text: string) => void;
  home: () => void;
  updateLink: (url: string | null, points: CloudPhonePoints) => void;
  /** After the phone said it ended: dial the current link again. */
  restart: () => void;
  setSuspended: (suspended: boolean) => void;
  close: () => void;
};

const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 4_000;
/** The first connection may hold what the person did while it opened, but only this fresh. */
const QUEUE_MAX_AGE_MS = 2_000;
const QUEUE_MAX = 50;
const TAP_SLOP_POINTS = 12;
const LONG_PRESS_MS = 500;
const WHEEL_END_MS = 60;
/** A wheel's finger this close to the screen's edge lifts and starts again. */
const WHEEL_EDGE_POINTS = 24;
const TYPING_BATCH_MS = 25;
const PASTE_MAX_CHARS = 2_000;
const ENDED_CLOSE_CODES = new Set([4404, 4410]);
const REFUSED_CLOSE_CODES = new Set([1008, 4401, 4403]);
const NEVER_OPENED_BEFORE_UNREACHABLE = 4;
const ENDED_MESSAGE = /"(SESSION_ENDED|DEVICE_STOPPED|session_ended)"/;
const NAMED_KEYS = new Map([["Enter", "ENTER"], ["Backspace", "BACKSPACE"]]);

export function openRevylInput(options: RevylInputOptions): RevylInput {
  const openSocket = options.deps?.openSocket ?? ((url: string) => new WebSocket(url));
  const now = options.deps?.now ?? Date.now;
  const requestFrame = options.deps?.requestFrame ?? ((run: () => void) => requestAnimationFrame(run));
  const cancelFrame = options.deps?.cancelFrame ?? ((id: number) => cancelAnimationFrame(id));

  let url = options.url;
  let points = options.points;
  let closed = false;
  let ended = false;
  let suspended = false;
  let socket: WebSocket | null = null;
  let everOpened = false;
  let neverOpened = 0;
  let retryMs = RETRY_MIN_MS;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let actionId = 0;
  let queue: Array<{ at: number; message: string }> = [];

  let down: { x: number; y: number; at: number; last: Point } | null = null;
  let movePoint: Point | null = null;
  let moveFrame = 0;
  let wheel: { cx: number; cy: number; at: number; timer: ReturnType<typeof setTimeout> | null } | null = null;
  let lastTap: Point | null = null;
  let typed = "";
  let typeTimer: ReturnType<typeof setTimeout> | null = null;
  /** Where a finger was when the socket dropped: the phone still holds it down. */
  let heldAt: Point | null = null;

  const active = () => url !== null && !closed && !ended && !suspended;
  /** A gesture may begin: the socket is up, or opening for the first time (its messages wait a moment). */
  const reachable = () => active() && (socket?.readyState === 1 || !everOpened);

  const encode = (action: string, fields: Record<string, unknown>) => JSON.stringify({
    event_type: "STREAM",
    action: `MANUAL_${action}`,
    action_id: ++actionId,
    client_sent_at_ms: now(),
    ...fields,
  });

  const send = (action: string, fields: Record<string, unknown>) => {
    if (!active()) return;
    const message = encode(action, fields);
    if (socket?.readyState === 1) socket.send(message);
    else if (!everOpened) {
      queue.push({ at: now(), message });
      if (queue.length > QUEUE_MAX) queue.shift();
    }
  };

  /** Forget the gesture and the text in progress; what they had sent is all the phone gets. */
  const resetGestures = () => {
    if (moveFrame) cancelFrame(moveFrame);
    moveFrame = 0;
    movePoint = null;
    down = null;
    if (wheel?.timer) clearTimeout(wheel.timer);
    wheel = null;
    if (typeTimer) clearTimeout(typeTimer);
    typeTimer = null;
    typed = "";
  };

  const clearRetry = () => {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
  };

  const dropSocket = () => {
    const previous = socket;
    socket = null;
    queue = [];
    if (!previous) return;
    previous.onopen = previous.onclose = previous.onmessage = previous.onerror = null;
    previous.close();
  };

  const end = () => {
    if (ended || closed) return;
    ended = true;
    clearRetry();
    resetGestures();
    dropSocket();
    options.onEnded();
  };

  const connect = () => {
    clearRetry();
    if (!active() || socket || !url) return;
    let next: WebSocket;
    try {
      next = openSocket(url);
    } catch {
      options.onUnreachable?.();
      return;
    }
    socket = next;
    next.onopen = () => {
      if (socket !== next) return;
      retryMs = RETRY_MIN_MS;
      everOpened = true;
      const waiting = queue;
      queue = [];
      const fresh = waiting.length > 0 && now() - waiting[0]!.at <= QUEUE_MAX_AGE_MS;
      if (fresh) for (const { message } of waiting) next.send(message);
      // Never half a gesture: what is still down began in messages just dropped.
      else if (waiting.length > 0) resetGestures();
      if (heldAt) {
        // The finger the last connection left down, lifted where it was and
        // as a drag, so the release is never read as a tap.
        next.send(encode("TOUCH_UP", { ...heldAt, gesture: "drag", duration_ms: 0 }));
        heldAt = null;
      }
    };
    next.onclose = (event) => {
      if (socket !== next) return;
      socket = null;
      queue = [];
      if (ENDED_CLOSE_CODES.has(event.code)) {
        end();
        return;
      }
      if (everOpened) {
        if (down) heldAt = down.last;
        else if (wheel) heldAt = { x: Math.round(wheel.cx), y: Math.round(wheel.cy) };
      }
      // What a gesture had queued is gone, so its end must not go out alone.
      resetGestures();
      if (!everOpened && ++neverOpened >= NEVER_OPENED_BEFORE_UNREACHABLE && globalThis.navigator?.onLine !== false) {
        options.onUnreachable?.();
        return;
      }
      if (REFUSED_CLOSE_CODES.has(event.code)) options.onLinkRefused?.();
      if (!active()) return;
      retryTimer = setTimeout(connect, retryMs);
      retryMs = Math.min(RETRY_MAX_MS, retryMs * 2);
    };
    next.onmessage = (event) => {
      if (socket === next && typeof event.data === "string" && ENDED_MESSAGE.test(event.data)) end();
    };
  };

  const clampPoint = (x: number, y: number): Point => ({
    x: Math.round(Math.max(0, Math.min(points.width, x))),
    y: Math.round(Math.max(0, Math.min(points.height, y))),
  });

  const flushMove = () => {
    if (moveFrame) cancelFrame(moveFrame);
    moveFrame = 0;
    const point = movePoint;
    movePoint = null;
    if (point && down) send("TOUCH_MOVE", point);
  };

  const sendTyped = (text: string) => {
    if (!lastTap) return;
    send("INPUT", { ...lastTap, value: text, incremental: true, skip_tap: true, clear_first: false });
  };

  const flushTyped = () => {
    if (typeTimer) clearTimeout(typeTimer);
    typeTimer = null;
    const text = typed;
    typed = "";
    if (text) sendTyped(text);
  };

  /** The first key goes at once; a burst after it goes together. */
  const type = (text: string) => {
    if (!reachable() || !lastTap || !text) return;
    if (typeTimer) {
      typed += text;
      return;
    }
    sendTyped(text);
    typeTimer = setTimeout(flushTyped, TYPING_BATCH_MS);
  };

  const wheelAt = () => ({ x: Math.round(wheel!.cx), y: Math.round(wheel!.cy) });
  const liftWheel = () => {
    if (!wheel) return;
    if (wheel.timer) clearTimeout(wheel.timer);
    send("TOUCH_UP", { ...wheelAt(), gesture: "drag", duration_ms: now() - wheel.at });
    wheel = null;
  };

  connect();

  return {
    pointer(phase, x, y) {
      if (!active() || !Number.isFinite(x) || !Number.isFinite(y)) return;
      const point = clampPoint(x, y);
      if (phase === "begin") {
        if (!reachable()) return;
        // One finger: a scroll still coasting lifts before the press.
        liftWheel();
        down = { ...point, at: now(), last: point };
        movePoint = null;
        send("TOUCH_DOWN", point);
        return;
      }
      if (!down) return;
      if (phase === "move") {
        down.last = point;
        movePoint = point;
        if (!moveFrame) moveFrame = requestFrame(() => { moveFrame = 0; flushMove(); });
        return;
      }
      flushMove();
      const held = now() - down.at;
      const gesture = Math.hypot(point.x - down.x, point.y - down.y) >= TAP_SLOP_POINTS
        ? "drag"
        : held >= LONG_PRESS_MS ? "long_press" : "tap";
      send("TOUCH_UP", { ...point, gesture, duration_ms: held });
      down = null;
      if (gesture === "tap") {
        flushTyped();
        lastTap = point;
      }
    },
    scroll(x, y, deltaX, deltaY) {
      if (!active() || down || ![x, y, deltaX, deltaY].every(Number.isFinite)) return;
      const point = clampPoint(x, y);
      if (!wheel) {
        if (!reachable()) return;
        wheel = { cx: point.x, cy: point.y, at: now(), timer: null };
        send("TOUCH_DOWN", point);
      }
      const { width, height } = points;
      const nextX = Math.max(0, Math.min(width, wheel.cx - deltaX));
      const nextY = Math.max(0, Math.min(height, wheel.cy - deltaY));
      wheel.cx = nextX;
      wheel.cy = nextY;
      send("TOUCH_MOVE", wheelAt());
      if (nextY < WHEEL_EDGE_POINTS || nextY > height - WHEEL_EDGE_POINTS) {
        send("TOUCH_UP", { ...wheelAt(), gesture: "drag", duration_ms: now() - wheel.at });
        const half = Math.round(height * 0.5);
        wheel.cx = point.x;
        wheel.cy = nextY < WHEEL_EDGE_POINTS
          ? Math.max(half, Math.min(height - WHEEL_EDGE_POINTS, point.y))
          : Math.min(half, Math.max(WHEEL_EDGE_POINTS, point.y));
        wheel.at = now();
        send("TOUCH_DOWN", wheelAt());
      }
      if (wheel.timer) clearTimeout(wheel.timer);
      wheel.timer = setTimeout(liftWheel, WHEEL_END_MS);
    },
    key(key) {
      if (!active()) return false;
      const named = NAMED_KEYS.get(key);
      if (named) {
        if (!lastTap) return true;
        flushTyped();
        send("KEY", { ...lastTap, key: named });
        return true;
      }
      if (Array.from(key).length !== 1) return false;
      type(key);
      return true;
    },
    text(text) {
      type(text.slice(0, PASTE_MAX_CHARS));
    },
    home() {
      send("GO_HOME", {});
    },
    updateLink(nextUrl, nextPoints) {
      points = nextPoints;
      if (nextUrl === url) return;
      url = nextUrl;
      ended = false;
      if (url === null) {
        clearRetry();
        resetGestures();
        dropSocket();
        return;
      }
      // An open socket keeps working on the link it opened with.
      if (!socket) connect();
    },
    restart() {
      if (!ended || closed) return;
      ended = false;
      connect();
    },
    setSuspended(next) {
      if (suspended === next || closed || ended) return;
      if (next) {
        clearRetry();
        liftWheel();
        if (down) send("TOUCH_UP", { ...down.last, gesture: "drag", duration_ms: now() - down.at });
        resetGestures();
        dropSocket();
        suspended = true;
      } else {
        suspended = false;
        connect();
      }
    },
    close() {
      if (closed) return;
      clearRetry();
      resetGestures();
      dropSocket();
      closed = true;
    },
  };
}
