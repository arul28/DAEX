/**
 * The App Control live view for sync clients (phone and hosted web client).
 *
 * App Control already receives a CDP screencast for the desktop's own live
 * view: JPEG frames, emitted as `{ type: "frame" }` service events. This module
 * forwards those frames to sync subscribers, keyed by lane. It never starts or
 * stops the screencast and never encodes anything.
 *
 * Every subscription is throttled on its own:
 * - at most `maxFps` frames a second (10 by default, a client may ask for less);
 * - at most `maxBytesPerSecond` of base64 per rolling second;
 * - only the newest frame is kept. A frame that cannot go out now (rate, byte
 *   budget, or a socket over `pendingLimitBytes`) waits in a single slot and is
 *   replaced by any newer frame. Nothing queues.
 *
 * A pending frame is always delivered once the throttle allows it, so a still
 * app (CDP sends frames only when the page repaints) ends on its real last
 * picture rather than on whatever frame happened to fit the budget.
 *
 * Per lane: frames are matched to a lane by `event.laneId`, then
 * `event.frame.laneId`, then the session id → lane map this module builds from
 * session events and status reads. That covers both the single-session service
 * (frames carry only `sessionId`) and the per-lane service (frames carry
 * `laneId`).
 *
 * When no subscription is live, a frame costs one map write: the newest frame
 * per lane is kept by reference so a new viewer sees a picture at once.
 *
 * `input` lets a paired controller act on the app it is watching. It is tied to
 * the caller's own live subscription and to the view it last received, so a
 * stale picture, another lane or a closed connection reaches nothing.
 */

import type {
  AppControlClickArgs,
  AppControlDiagnostics,
  AppControlDispatchKeyArgs,
  AppControlEventPayload,
  AppControlInspectPointArgs,
  AppControlInspectResult,
  AppControlPointerArgs,
  AppControlReloadArgs,
  AppControlResizeWindowArgs,
  AppControlResizeWindowResult,
  AppControlScreencastFrame,
  AppControlScrollArgs,
  AppControlSession,
  AppControlSessionTargetArgs,
  AppControlSwitchWindowArgs,
  AppControlTypeTextArgs,
  AppControlWindowsResult,
} from "../../../../desktop/src/shared/types/appControl";
import { keyEventsForAgentInput } from "../../../../desktop/src/shared/agentObservation";
import {
  SYNC_APP_CONTROL_INPUT_CHORD_CHARACTERS,
  SYNC_APP_CONTROL_INPUT_DRAG_MAX_POINTS,
  SYNC_APP_CONTROL_INPUT_KEYS,
  SYNC_APP_CONTROL_INPUT_MODIFIERS,
  SYNC_APP_CONTROL_INPUT_MORE_KEYS,
} from "../../../../desktop/src/shared/types/sync";
import type {
  SyncAppControlControlCapabilities,
  SyncAppControlInputEvent,
  SyncAppControlInputModifier,
  SyncAppControlLogsResult,
  SyncAppControlResizeWindowResult,
  SyncAppControlSession,
  SyncAppControlStatus,
  SyncAppControlStreamEndedPayload,
  SyncAppControlStreamFramePayload,
  SyncAppControlStreamSubscribeResult,
  SyncAppControlWindowsResult,
} from "../../../../desktop/src/shared/types/sync";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import {
  createSyncSocketDrainEstimator,
  type SyncSocketDrainEstimator,
} from "../../../../desktop/src/main/services/media/syncSocketDrainEstimator";

export const APP_CONTROL_SYNC_STREAM_DEFAULT_MAX_FPS = 10;
/** Base64 characters one subscription may receive per rolling second. */
export const APP_CONTROL_SYNC_STREAM_MAX_BYTES_PER_SECOND = 1_500_000;
/**
 * Socket queue depth past which a subscription waits instead of sending.
 * Kept at 256 KiB (half of `SYNC_HOST_CHAT_ACTIVE_BACKGROUND_BACKPRESSURE_BYTES`)
 * so JPEG previews never push the shared sync socket over the 512 KiB chat-first
 * deferral wall or starve control traffic.
 */
export const APP_CONTROL_SYNC_STREAM_PENDING_LIMIT_BYTES = 256 * 1024;
/** Lower bound for drain-rate-adapted queue budgeting on slow links. */
export const APP_CONTROL_SYNC_STREAM_MIN_PENDING_LIMIT_BYTES = 32 * 1024;
/** Target max queueing delay (ms) for JPEG previews on a constrained sync socket. */
const APP_CONTROL_SYNC_STREAM_TARGET_QUEUE_MS = 120;
/** Approximate JSON envelope bytes around `frame.data` in `appControl.streamFrame`. */
const APP_CONTROL_SYNC_STREAM_FRAME_ENVELOPE_OVERHEAD_BYTES = 380;
/** Hard cap on unacknowledged frames across one connection when `appControl.streamAck` is active. */
const APP_CONTROL_SYNC_STREAM_MAX_ACK_INFLIGHT_FRAMES = 2;
/** Minimum elapsed window and bytes before updating end-to-end ACK throughput EWMA. */
const APP_CONTROL_SYNC_STREAM_ACK_THROUGHPUT_MIN_MS = 10;
const APP_CONTROL_SYNC_STREAM_ACK_THROUGHPUT_MIN_BYTES = 8 * 1024;
const APP_CONTROL_SYNC_STREAM_ACK_THROUGHPUT_MAX_AGE_MS = 10_000;
/**
 * Minimum spacing between non-zero `drain.observe()` samples and minimum
 * backpressure retry delay. Must stay at or above `DRAIN_SAMPLE_MIN_DT_MS`
 * (20 ms) in `syncSocketDrainEstimator.ts` so 60-120 Hz CDP frame bursts never
 * reset `lastPendingAtMs` before a drain sample can be measured.
 */
const APP_CONTROL_SYNC_STREAM_MIN_BACKPRESSURE_RETRY_MS = 25;
/** Maximum backpressure retry delay so a recovering link is detected promptly. */
const APP_CONTROL_SYNC_STREAM_MAX_BACKPRESSURE_RETRY_MS = 250;
/** Cold-start retry delay when a non-empty socket has no drain measurement yet. */
const APP_CONTROL_SYNC_STREAM_COLD_BACKPRESSURE_RETRY_MS = 40;
export const APP_CONTROL_SYNC_STREAM_MAX_SUBSCRIPTION_ID_LENGTH = 128;
/** One viewer, plus one reconnect that has not released the first yet. */
export const APP_CONTROL_SYNC_STREAM_MAX_SUBSCRIPTIONS_PER_CONNECTION_LANE = 2;
/** Across every lane: enough for a grid of lane previews, not an unbounded fan-out. */
export const APP_CONTROL_SYNC_STREAM_MAX_SUBSCRIPTIONS_PER_CONNECTION = 8;
/** A lane counts as live while its newest frame is younger than this. */
export const APP_CONTROL_SYNC_STREAM_LIVE_WINDOW_MS = 5_000;

export const APP_CONTROL_STREAM_SUBSCRIPTION_LIMIT_CODE = "app_control_stream_subscription_limit";
export const APP_CONTROL_STREAM_SUBSCRIPTION_ID_TOO_LONG_CODE = "app_control_stream_subscription_id_too_long";

/** Control is over: no subscription, no connected app, or another app session. */
export const APP_CONTROL_INPUT_NOT_CONNECTED_CODE = "app_control_input_not_connected";
/** The picture the person acted on is no longer the app's view. Watching goes on. */
export const APP_CONTROL_INPUT_STALE_VIEW_CODE = "app_control_input_stale_view";
export const APP_CONTROL_INPUT_INVALID_CODE = "app_control_input_invalid";
const APP_CONTROL_INPUT_TEXT_MAX_BYTES = 4 * 1024;
/** CSS px one scroll call may travel on an axis. */
const APP_CONTROL_INPUT_SCROLL_MAX = 4_000;
/** Entries one `logs` read returns, newest last, and the longest message kept. */
const APP_CONTROL_LOGS_MAX_CONSOLE = 100;
const APP_CONTROL_LOGS_MAX_NETWORK = 40;
const APP_CONTROL_LOGS_MAX_MESSAGE = 2_000;
const APP_CONTROL_LOGS_MAX_URL = 300;

/**
 * Actions whose handler reads the calling connection (`context.appControlStream`).
 * The sync host builds that sink only for these, so a connection can act on its
 * own subscriptions and never on another's.
 */
export const APP_CONTROL_SYNC_CONNECTION_ACTIONS: ReadonlySet<string> = new Set([
  "appControl.streamSubscribe",
  "appControl.streamUnsubscribe",
  "appControl.input",
  "appControl.windows",
  "appControl.switchWindow",
  "appControl.reload",
  "appControl.resizeWindow",
  "appControl.logs",
]);

export class AppControlSyncStreamError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "AppControlSyncStreamError";
    this.code = code;
  }
}

/** Where one subscriber's frames go. The sync host owns delivery. */
export type AppControlSyncStreamSink = {
  connectionId: string;
  /** False when the transport refused the frame (its backpressure gate). */
  sendFrame(frame: SyncAppControlStreamFramePayload): boolean;
  sendEnded(ended: SyncAppControlStreamEndedPayload): void;
  pendingBytes(): number;
  /**
   * True once the socket is gone. A command routed to another project's host
   * is not released by this host's close handler, so the fan-out checks this
   * itself before every send.
   */
  isClosed?(): boolean;
  /**
   * Optional peer-level fast O(1) registration for opt-in `appControl.streamAck`
   * receipts. Returns an unregister callback invoked when the subscription ends.
   */
  registerAckHandler?: (
    subscriptionId: string,
    handler: (ackId: number) => boolean,
  ) => () => void;
};

/**
 * The status shape this module reads. It accepts both the single-session
 * service (`activeSession` only) and the per-lane service (`sessions`, and a
 * `getStatus({ laneId })` that answers for that lane).
 */
export type AppControlSyncStatusSource = {
  /** The lane the service answered for (per-lane service only). */
  laneId?: string | null;
  platform?: string | null;
  supported?: boolean | null;
  activeSession?: AppControlSession | null;
  sessions?: AppControlSession[] | null;
};

/** A frame event, with the lane fields a per-lane service adds. */
type AppControlFrameEvent = Extract<AppControlEventPayload, { type: "frame" }> & {
  laneId?: string | null;
  frame: AppControlScreencastFrame & { laneId?: string | null };
};

/** The narrow App Control surface this module needs. */
export type AppControlSyncSource = {
  getStatus: (
    args?: { laneId?: string | null; chatSessionId?: string | null },
  ) => Promise<AppControlSyncStatusSource> | AppControlSyncStatusSource;
  subscribeEvents: (listener: (event: AppControlEventPayload) => void) => () => void;
  /**
   * The lane's current picture when this module has none: a still app sends
   * no screencast frames, so a new viewer would wait forever. The service
   * publishes a fresh capture as a `frame` event, which fans out as usual.
   */
  getLatestFrame?: (args: { laneId: string }) => Promise<AppControlScreencastFrame | null>;
  /**
   * Element under one point of the live frame, for a remote viewer's frozen
   * inspect view. Read-only (no click, no screenshot unless asked); the caller
   * sends viewport coordinates and gets the host's own hit-test back.
   */
  inspectPoint?: (args: AppControlInspectPointArgs) => Promise<AppControlInspectResult>;
  /** The person's input from a controller. All four or no `appControl.input`. */
  click?: (args: AppControlClickArgs) => Promise<{ ok: true }>;
  scroll?: (args: AppControlScrollArgs) => Promise<{ ok: true }>;
  typeText?: (args: AppControlTypeTextArgs) => Promise<{ ok: true }>;
  dispatchKey?: (args: AppControlDispatchKeyArgs) => Promise<{ ok: true }>;
  /** Double and right clicks, and drags. Without it `control.kinds` leaves them out. */
  pointer?: (args: AppControlPointerArgs) => Promise<{ ok: true }>;
  /** A controller's window list and switch, reload, window size and log read. */
  windows?: (args: AppControlSessionTargetArgs) => Promise<AppControlWindowsResult>;
  switchWindow?: (args: AppControlSwitchWindowArgs) => Promise<AppControlWindowsResult>;
  reload?: (args: AppControlReloadArgs) => Promise<{ ok: true }>;
  resizeWindow?: (args: AppControlResizeWindowArgs) => Promise<AppControlResizeWindowResult>;
  diagnostics?: (args: AppControlSessionTargetArgs) => Promise<AppControlDiagnostics> | AppControlDiagnostics;
  /**
   * Which lanes this module has viewers for. The service streams a lane's
   * screencast only while something wants its frames.
   */
  setFrameDemand?: (sourceId: string, laneIds: readonly string[]) => void;
};

/** This module's name in the service's frame-demand registry. */
const APP_CONTROL_SYNC_STREAM_DEMAND_SOURCE = "sync-stream";

export type AppControlSyncStreamDeps = {
  logger: Logger;
  source: AppControlSyncSource;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  maxBytesPerSecond?: number;
  pendingLimitBytes?: number;
};

export type AppControlSyncStreamSubscribeArgs = {
  laneId: string;
  subscriptionId: string;
  connectionId: string;
  viewerLabel?: string | null;
  maxFps?: number | null;
  /** Opt in to per-frame `ackId` tagging and end-to-end `appControl.streamAck` pacing. */
  acknowledgements?: boolean;
  sink?: AppControlSyncStreamSink;
};

/** Which caller, on which of its subscriptions, acting on which app session. */
export type AppControlSyncControlArgs = {
  laneId: string;
  subscriptionId: string;
  connectionId: string;
  /** The app session the person saw. Required for anything that changes the app. */
  sessionId?: string | null;
};

export type AppControlSyncInputArgs = AppControlSyncControlArgs & {
  sessionId: string;
  /** Off the wire, checked here. */
  frameSeq: unknown;
  event: unknown;
};

export type AppControlSyncResizeArgs = AppControlSyncControlArgs & {
  sessionId: string;
  /** Off the wire, checked here. */
  width?: unknown;
  height?: unknown;
  restore?: unknown;
};

/** What a point on a frame means: the same numbers on another view hit another thing. */
type FrameView = {
  sessionId: string;
  cdpTargetId: string | null;
  width: number;
  height: number;
};

type LaneFrame = {
  frame: AppControlScreencastFrame;
  receivedAtMs: number;
};

type ConnectionState = {
  /** Shared socket drain estimator for every subscription riding this connection. */
  drain: SyncSocketDrainEstimator;
  subscriptions: Set<Subscription>;
  /** Last timestamp passed to `drain.observe()` / `drain.notePostSend()`. */
  lastDrainSampleAtMs: number | null;
  /** Shared end-to-end ACK window across ACK-enabled subscriptions on this socket. */
  ackInflightFrames: number;
  ackInflightWireBytes: number;
  ackBusyAnchorAtMs: number | null;
  ackBusyAnchorIsSend: boolean;
  ackBusyAckedBytes: number;
  ackThroughputBytesPerMs: number | null;
  ackThroughputAtMs: number | null;
};

type Subscription = {
  /** The subscription's key: its connection and its client-chosen id. */
  key: string;
  subscriptionId: string;
  laneId: string;
  connectionId: string;
  viewerLabel: string | null;
  sink: AppControlSyncStreamSink;
  result: SyncAppControlStreamSubscribeResult;
  minIntervalMs: number;
  seq: number;
  /** The view the client last received, and the first `seq` that showed it. */
  view: FrameView | null;
  viewSinceSeq: number;
  lastSentAtMs: number | null;
  /** Start of the current one-second byte window, and bytes sent in it. */
  windowStartedAtMs: number;
  windowBytes: number;
  pending: AppControlScreencastFrame | null;
  timer: unknown;
  connection: ConnectionState;
  acknowledgements: boolean;
  unregisterAckHandler: (() => void) | null;
  inflightAcks: Array<{ ackId: number; sentAtMs: number; wireBytes: number }>;
  lastIssuedAckId: number;
  lastAckedId: number;
  sentFrames: number;
  droppedFrames: number;
  ended: boolean;
};

function cleanId(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** Strips host-only fields (launch command, CDP endpoint, pid, terminal ids). */
export function toSyncAppControlSession(session: AppControlSession | null | undefined): SyncAppControlSession | null {
  if (!session) return null;
  return {
    id: session.id,
    appKind: session.appKind,
    label: session.label,
    laneId: session.laneId ?? null,
    chatSessionId: session.chatSessionId ?? null,
    provider: session.provider,
    driver: session.driver,
    status: session.status,
    cdpTargetId: session.cdpTargetId ?? null,
    startedAt: session.startedAt,
    connectedAt: session.connectedAt ?? null,
    lastError: session.lastError ?? null,
  };
}

function statusSessions(status: AppControlSyncStatusSource | null | undefined): AppControlSession[] {
  const sessions: AppControlSession[] = [];
  const seen = new Set<string>();
  const add = (session: AppControlSession | null | undefined) => {
    if (!session || seen.has(session.id)) return;
    seen.add(session.id);
    sessions.push(session);
  };
  for (const session of status?.sessions ?? []) add(session);
  add(status?.activeSession ?? null);
  return sessions;
}

/** The lane's session in a status answer, whichever service shape it came from. */
function laneSession(status: AppControlSyncStatusSource | null | undefined, laneId: string): AppControlSession | null {
  return statusSessions(status).find((session) => session.laneId === laneId) ?? null;
}

/**
 * A subscription id is the client's own name for its stream, so it is only
 * unique on the connection that chose it. Keying by both means one viewer can
 * never end or replace another viewer's stream by reusing its id.
 */
function subscriptionKey(connectionId: string, subscriptionId: string): string {
  return `${connectionId}\u0000${subscriptionId}`;
}

function clampFps(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return APP_CONTROL_SYNC_STREAM_DEFAULT_MAX_FPS;
  return Math.max(1, Math.min(APP_CONTROL_SYNC_STREAM_DEFAULT_MAX_FPS, Math.floor(value)));
}

function frameView(frame: AppControlScreencastFrame): FrameView {
  return {
    sessionId: frame.sessionId,
    cdpTargetId: frame.cdpTargetId ?? null,
    width: frame.viewportWidth ?? 0,
    height: frame.viewportHeight ?? 0,
  };
}

function sameView(a: FrameView, b: FrameView): boolean {
  return a.sessionId === b.sessionId
    && a.cdpTargetId === b.cdpTargetId
    && a.width === b.width
    && a.height === b.height;
}

function invalidInput(message: string): AppControlSyncStreamError {
  return new AppControlSyncStreamError(APP_CONTROL_INPUT_INVALID_CODE, `appControl.input ${message}`);
}

const NAMED_INPUT_KEYS: readonly string[] = [...SYNC_APP_CONTROL_INPUT_KEYS, ...SYNC_APP_CONTROL_INPUT_MORE_KEYS];

/** What this host's input takes beyond the original four kinds, for the subscribe reply. */
function controlCapabilities(source: AppControlSyncSource): SyncAppControlControlCapabilities {
  return {
    kinds: source.pointer
      ? ["tap", "doubleTap", "secondaryTap", "drag", "scroll", "text", "key"]
      : ["tap", "scroll", "text", "key"],
    keys: [...NAMED_INPUT_KEYS],
    modifiers: [...SYNC_APP_CONTROL_INPUT_MODIFIERS],
    chordCharacters: SYNC_APP_CONTROL_INPUT_CHORD_CHARACTERS,
    maxDragPoints: SYNC_APP_CONTROL_INPUT_DRAG_MAX_POINTS,
  };
}

/** The event off the wire, rebuilt from the allowed fields only. */
function parseInputEvent(value: unknown, view: FrameView, options: { pointer: boolean }): SyncAppControlInputEvent {
  const event = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const numberIn = (record: Record<string, unknown>, key: string): number => {
    const candidate = record[key];
    if (typeof candidate !== "number" || !Number.isFinite(candidate)) throw invalidInput(`requires a numeric ${key}.`);
    return candidate;
  };
  const number = (key: string): number => numberIn(event, key);
  const pointIn = (record: Record<string, unknown>): { x: number; y: number } => {
    const x = numberIn(record, "x");
    const y = numberIn(record, "y");
    if (x < 0 || y < 0 || x >= view.width || y >= view.height) throw invalidInput("point is outside the app.");
    return { x, y };
  };
  const point = (): { x: number; y: number } => pointIn(event);
  const requirePointer = (): void => {
    if (!options.pointer) throw invalidInput("does not support that kind.");
  };
  switch (event.kind) {
    case "tap":
      return { kind: "tap", ...point() };
    case "doubleTap":
      requirePointer();
      return { kind: "doubleTap", ...point() };
    case "secondaryTap":
      requirePointer();
      return { kind: "secondaryTap", ...point() };
    case "drag": {
      requirePointer();
      const raw = event.points;
      if (!Array.isArray(raw) || raw.length < 2 || raw.length > SYNC_APP_CONTROL_INPUT_DRAG_MAX_POINTS) {
        throw invalidInput(`drag needs 2 to ${SYNC_APP_CONTROL_INPUT_DRAG_MAX_POINTS} points.`);
      }
      const points = raw.map((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw invalidInput("drag point is not a point.");
        return pointIn(entry as Record<string, unknown>);
      });
      return { kind: "drag", points };
    }
    case "scroll": {
      const deltaX = number("deltaX");
      const deltaY = number("deltaY");
      if (Math.max(Math.abs(deltaX), Math.abs(deltaY)) > APP_CONTROL_INPUT_SCROLL_MAX) throw invalidInput("scroll is too long.");
      return { kind: "scroll", ...point(), deltaX, deltaY };
    }
    case "text": {
      const text = event.text;
      if (typeof text !== "string" || !text) throw invalidInput("text requires text.");
      if (Buffer.byteLength(text, "utf8") > APP_CONTROL_INPUT_TEXT_MAX_BYTES) throw invalidInput("text is limited to 4 KiB per call.");
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(text)) throw invalidInput("text has control characters.");
      return { kind: "text", text };
    }
    case "key": {
      const rawModifiers = event.modifiers ?? [];
      if (!Array.isArray(rawModifiers) || rawModifiers.length > SYNC_APP_CONTROL_INPUT_MODIFIERS.length) {
        throw invalidInput("modifiers must be a short list.");
      }
      const modifiers: SyncAppControlInputModifier[] = [];
      for (const raw of rawModifiers) {
        const modifier = SYNC_APP_CONTROL_INPUT_MODIFIERS.find((allowed) => allowed === raw);
        if (!modifier) throw invalidInput("does not support that modifier.");
        if (!modifiers.includes(modifier)) modifiers.push(modifier);
      }
      const named = NAMED_INPUT_KEYS.find((allowed) => allowed === event.key);
      // A character only as a shortcut: plain characters are typed as text.
      const shortcut = modifiers.some((modifier) => modifier !== "Shift");
      const character = shortcut
        && typeof event.key === "string"
        && [...event.key].length === 1
        && SYNC_APP_CONTROL_INPUT_CHORD_CHARACTERS.includes(event.key.toLowerCase())
        ? event.key.toLowerCase()
        : null;
      const key = named ?? character;
      if (!key) throw invalidInput("does not support that key.");
      return modifiers.length ? { kind: "key", key, modifiers } : { kind: "key", key };
    }
    default:
      throw invalidInput("does not support that kind.");
  }
}

/** `Meta+Shift+k` for the shared key-event builder, modifiers in a fixed order. */
function keyCombo(event: Extract<SyncAppControlInputEvent, { kind: "key" }>): string {
  const key = event.key === "Space" ? "space" : event.key;
  const modifiers = SYNC_APP_CONTROL_INPUT_MODIFIERS.filter((modifier) => event.modifiers?.includes(modifier));
  return [...modifiers, key].join("+");
}

/**
 * On a Mac host, edit shortcuts work through the app's Edit menu, which a CDP
 * key event does not reach. Chromium runs the editing command when it rides
 * with the keyDown, the way a real ⌘C does.
 */
const MAC_EDIT_COMMANDS: Readonly<Record<string, string>> = {
  "Meta+a": "selectAll",
  "Meta+c": "copy",
  "Meta+x": "cut",
  "Meta+v": "paste",
  "Meta+z": "undo",
  "Meta+Shift+z": "redo",
};

/** A script location as a short `file.js:12`, never a whole URL with its query. */
function shortSource(sourceId: string | null, line: number | null): string | null {
  if (!sourceId) return null;
  const withoutQuery = sourceId.split(/[?#]/)[0] ?? sourceId;
  const name = withoutQuery.split("/").filter(Boolean).at(-1) ?? withoutQuery;
  const clipped = name.slice(0, 120);
  return line != null ? `${clipped}:${line}` : clipped;
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** A request URL without its query or fragment, which can carry tokens. */
function safeUrl(url: string): string {
  return clip(url.split(/[?#]/)[0] ?? url, APP_CONTROL_LOGS_MAX_URL);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function createAppControlSyncStream(deps: AppControlSyncStreamDeps) {
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((callback: () => void, ms: number) => {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  });
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const maxBytesPerSecond = Math.max(1, deps.maxBytesPerSecond ?? APP_CONTROL_SYNC_STREAM_MAX_BYTES_PER_SECOND);
  const pendingLimitBytes = Math.max(0, deps.pendingLimitBytes ?? APP_CONTROL_SYNC_STREAM_PENDING_LIMIT_BYTES);
  const minPendingLimitBytes = Math.min(pendingLimitBytes, APP_CONTROL_SYNC_STREAM_MIN_PENDING_LIMIT_BYTES);

  const subscriptions = new Map<string, Subscription>();
  const subscriptionsByLane = new Map<string, Set<Subscription>>();
  const connections = new Map<string, ConnectionState>();
  let nextAckId = 1;
  let lastDemandedLanesKey: string | null = null;
  const reportFrameDemand = (): void => {
    const laneIds = [...subscriptionsByLane.keys()].sort();
    const key = laneIds.join("\u0000");
    if (key === lastDemandedLanesKey) return;
    lastDemandedLanesKey = key;
    deps.source.setFrameDemand?.(APP_CONTROL_SYNC_STREAM_DEMAND_SOURCE, laneIds);
  };

  function getOrCreateConnection(connectionId: string): ConnectionState {
    let conn = connections.get(connectionId);
    if (!conn) {
      conn = {
        drain: createSyncSocketDrainEstimator({
          pendingLimitBytes,
          minPendingLimitBytes,
          targetQueueMs: APP_CONTROL_SYNC_STREAM_TARGET_QUEUE_MS,
        }),
        subscriptions: new Set(),
        lastDrainSampleAtMs: null,
        ackInflightFrames: 0,
        ackInflightWireBytes: 0,
        ackBusyAnchorAtMs: null,
        ackBusyAnchorIsSend: false,
        ackBusyAckedBytes: 0,
        ackThroughputBytesPerMs: null,
        ackThroughputAtMs: null,
      };
      connections.set(connectionId, conn);
    }
    return conn;
  }

  function measuredAckThroughputBytesPerMs(conn: ConnectionState, nowMs: number): number | null {
    if (
      conn.ackThroughputBytesPerMs !== null
      && conn.ackThroughputAtMs !== null
      && nowMs - conn.ackThroughputAtMs <= APP_CONTROL_SYNC_STREAM_ACK_THROUGHPUT_MAX_AGE_MS
    ) {
      return conn.ackThroughputBytesPerMs;
    }
    return null;
  }

  function canAdmitAckFrame(conn: ConnectionState, wireBytes: number, nowMs: number): boolean {
    if (conn.ackInflightFrames === 0) return true;
    if (conn.ackInflightFrames >= APP_CONTROL_SYNC_STREAM_MAX_ACK_INFLIGHT_FRAMES) return false;
    const rate = measuredAckThroughputBytesPerMs(conn, nowMs);
    // Cold start stays at 1 unacked frame until the first ACK measures real delivery speed,
    // preventing multi-frame startup bursts into kernel SO_SNDBUF or relay hops.
    if (rate === null || rate <= 0) return false;
    const estimatedWaitMs = conn.ackInflightWireBytes / rate;
    if (estimatedWaitMs > APP_CONTROL_SYNC_STREAM_TARGET_QUEUE_MS) return false;
    return conn.ackInflightWireBytes + wireBytes <= pendingLimitBytes;
  }

  function recordAckedSend(subscription: Subscription, ackId: number, wireBytes: number, nowMs: number): void {
    const conn = subscription.connection;
    const wasIdle = conn.ackInflightFrames === 0;
    subscription.lastIssuedAckId = ackId;
    subscription.inflightAcks.push({ ackId, sentAtMs: nowMs, wireBytes });
    conn.ackInflightFrames += 1;
    conn.ackInflightWireBytes += wireBytes;
    if (wasIdle) {
      conn.ackBusyAnchorAtMs = nowMs;
      conn.ackBusyAnchorIsSend = true;
      conn.ackBusyAckedBytes = 0;
    }
  }

  function releaseSubscriptionInflightAcks(subscription: Subscription): boolean {
    const inflight = subscription.inflightAcks;
    if (inflight.length === 0) return false;
    const conn = subscription.connection;
    let releasedBytes = 0;
    for (const entry of inflight) releasedBytes += entry.wireBytes;
    const releasedCount = inflight.length;
    inflight.length = 0;
    conn.ackInflightFrames = Math.max(0, conn.ackInflightFrames - releasedCount);
    conn.ackInflightWireBytes = Math.max(0, conn.ackInflightWireBytes - releasedBytes);
    if (conn.ackInflightFrames === 0) {
      conn.ackBusyAnchorAtMs = null;
      conn.ackBusyAnchorIsSend = false;
      conn.ackBusyAckedBytes = 0;
    }
    return true;
  }

  function observeConnectionDrain(conn: ConnectionState, currentPending: number, nowMs: number): void {
    // Always observe `0` so idle/drained recovery runs promptly. For non-zero
    // queues, enforce >= 25 ms spacing so high-rate multi-lane or 60-120 Hz
    // callbacks never overwrite `lastPendingAtMs` below the estimator's 20 ms
    // sample floor.
    if (
      currentPending === 0
      || conn.lastDrainSampleAtMs === null
      || nowMs - conn.lastDrainSampleAtMs >= APP_CONTROL_SYNC_STREAM_MIN_BACKPRESSURE_RETRY_MS
    ) {
      conn.drain.observe(currentPending, nowMs);
      conn.lastDrainSampleAtMs = nowMs;
    }
  }

  function effectiveConnectionPendingLimit(conn: ConnectionState, currentPending: number): number {
    // Before a link's drain rate has been measured, refuse to stack additional
    // JPEG frames onto an already non-empty socket (`currentPending > 0`): wait
    // one sample to measure real drain instead of piling 256 KiB on top of a
    // saturated cellular link or full TCP SO_SNDBUF.
    if (currentPending > 0 && conn.drain.drainBytesPerMs === null) {
      return minPendingLimitBytes;
    }
    return conn.drain.effectivePendingLimitBytes();
  }

  function backpressureRetryDelayMs(
    subscription: Subscription,
    currentPending: number,
    effectiveLimit: number,
    frameBytes: number,
  ): number {
    const ceiling = subscription.connection.drain.isStalled
      ? APP_CONTROL_SYNC_STREAM_MAX_BACKPRESSURE_RETRY_MS
      : Math.max(
          APP_CONTROL_SYNC_STREAM_MIN_BACKPRESSURE_RETRY_MS,
          Math.min(subscription.minIntervalMs, APP_CONTROL_SYNC_STREAM_MAX_BACKPRESSURE_RETRY_MS),
        );
    const drainRate = subscription.connection.drain.drainBytesPerMs;
    if (drainRate === null || drainRate <= 0) {
      return Math.min(ceiling, Math.max(APP_CONTROL_SYNC_STREAM_MIN_BACKPRESSURE_RETRY_MS, APP_CONTROL_SYNC_STREAM_COLD_BACKPRESSURE_RETRY_MS));
    }
    const targetPending = Math.max(0, effectiveLimit - frameBytes);
    const bytesToDrain = Math.max(0, currentPending - targetPending);
    const estimatedMs = Math.ceil(bytesToDrain / drainRate);
    return Math.max(APP_CONTROL_SYNC_STREAM_MIN_BACKPRESSURE_RETRY_MS, Math.min(ceiling, estimatedMs));
  }

  function isReadyForByteAndRateBudget(subscription: Subscription, nowMs: number): boolean {
    if (!subscription.pending || subscription.ended) return false;
    if (subscription.lastSentAtMs != null && subscription.lastSentAtMs + subscription.minIntervalMs > nowMs) {
      return false;
    }
    const windowBytes = nowMs - subscription.windowStartedAtMs >= 1_000 ? 0 : subscription.windowBytes;
    const bytes = subscription.pending.data.length;
    if (windowBytes > 0 && windowBytes + bytes > maxBytesPerSecond) return false;
    if (subscription.acknowledgements) {
      const wireBytes = bytes + APP_CONTROL_SYNC_STREAM_FRAME_ENVELOPE_OVERHEAD_BYTES;
      if (!canAdmitAckFrame(subscription.connection, wireBytes, nowMs)) return false;
    }
    return true;
  }

  /**
   * When multiple subscriptions share one sync socket (e.g., 4-lane grid or
   * reconnect overlap), pick the ready subscriber that has waited longest since
   * its last frame so fast-arriving lanes cannot phase-lock and starve siblings.
   */
  function pickFairestReadySubscriber(candidate: Subscription, nowMs: number): Subscription {
    const conn = candidate.connection;
    if (conn.subscriptions.size <= 1) return candidate;
    let winner = candidate;
    let winnerLastSent = candidate.lastSentAtMs ?? -Infinity;
    for (const sibling of conn.subscriptions) {
      if (sibling === candidate || !isReadyForByteAndRateBudget(sibling, nowMs)) continue;
      const siblingLastSent = sibling.lastSentAtMs ?? -Infinity;
      if (siblingLastSent < winnerLastSent) {
        winner = sibling;
        winnerLastSent = siblingLastSent;
      }
    }
    return winner;
  }
  /**
   * Subscribe calls still awaiting the status read. An unsubscribe or a
   * socket close that lands meanwhile marks the entry cancelled, so the call
   * does not register a subscription nobody will ever release.
   */
  const pendingSubscribes = new Set<{ key: string; connectionId: string; laneId: string; cancelled: boolean }>();
  /** sessionId → laneId, learned from session events and status reads. */
  const sessionLanes = new Map<string, string>();
  /** laneId → newest frame, kept by reference. */
  const latestFrames = new Map<string, LaneFrame>();
  let disposed = false;

  function learnSession(session: AppControlSession | null | undefined): void {
    if (!session) return;
    const laneId = cleanId(session.laneId);
    if (laneId) sessionLanes.set(session.id, laneId);
  }

  function forgetSession(session: AppControlSession | null | undefined): void {
    if (!session) return;
    const laneId = sessionLanes.get(session.id) ?? cleanId(session.laneId);
    sessionLanes.delete(session.id);
    // The lane's last picture belongs to the app that just went away.
    if (laneId && latestFrames.get(laneId)?.frame.sessionId === session.id) latestFrames.delete(laneId);
  }

  function frameLaneId(event: AppControlFrameEvent): string | null {
    return cleanId(event.laneId)
      ?? cleanId(event.frame.laneId)
      ?? sessionLanes.get(event.frame.sessionId)
      ?? null;
  }

  const eventUnsubscribe = deps.source.subscribeEvents((event) => {
    if (disposed) return;
    switch (event.type) {
      case "session-started":
        learnSession(event.session);
        return;
      case "session-updated":
        learnSession(event.session);
        return;
      case "session-stopped":
        forgetSession(event.previousSession);
        return;
      case "frame": {
        const frameEvent = event as AppControlFrameEvent;
        const laneId = frameLaneId(frameEvent);
        if (!laneId) return;
        latestFrames.set(laneId, { frame: frameEvent.frame, receivedAtMs: now() });
        const laneSubs = subscriptionsByLane.get(laneId);
        if (!laneSubs || laneSubs.size === 0) return;
        for (const subscription of [...laneSubs]) {
          if (subscription.ended) continue;
          if (subscription.pending !== null) subscription.droppedFrames += 1;
          subscription.pending = frameEvent.frame;
          // If a rate, byte-budget, or backpressure retry timer is already
          // armed, simply replace the single pending slot (latest-frame-wins)
          // instead of spinning `pendingBytes()` and `drain.observe()` at
          // 60-120 Hz.
          if (subscription.timer === null) flush(subscription);
        }
        return;
      }
      default:
        return;
    }
  });

  function cancelTimer(subscription: Subscription): void {
    if (subscription.timer == null) return;
    clearTimer(subscription.timer);
    subscription.timer = null;
  }

  function schedule(subscription: Subscription, delayMs: number): void {
    if (subscription.timer != null || subscription.ended) return;
    subscription.timer = setTimer(() => {
      subscription.timer = null;
      flush(subscription);
    }, Math.max(1, Math.ceil(delayMs)));
  }

  function flushReadySubscribersForConnection(conn: ConnectionState): void {
    if (disposed || conn.subscriptions.size === 0) return;
    const nowMs = now();
    let fallback: Subscription | null = null;
    for (const sub of conn.subscriptions) {
      if (sub.ended || !sub.pending) continue;
      if (isReadyForByteAndRateBudget(sub, nowMs)) {
        cancelTimer(sub);
        flush(sub);
        return;
      }
      if (!fallback && sub.timer === null) fallback = sub;
    }
    if (fallback) flush(fallback);
  }

  function acknowledgeSubscription(subscription: Subscription, ackId: number): boolean {
    if (subscription.ended || disposed || !subscription.acknowledgements) return false;
    if (
      !Number.isSafeInteger(ackId)
      || ackId <= 0
      || ackId > subscription.lastIssuedAckId
      || ackId <= subscription.lastAckedId
    ) {
      return false;
    }
    const inflight = subscription.inflightAcks;
    let matchedIndex = -1;
    for (let i = 0; i < inflight.length; i += 1) {
      const id = inflight[i]!.ackId;
      if (id === ackId) {
        matchedIndex = i;
        break;
      }
      if (id > ackId) break;
    }
    if (matchedIndex < 0) return false;

    const nowMs = now();
    const conn = subscription.connection;
    let ackedBytesNow = 0;
    for (let i = 0; i <= matchedIndex; i += 1) {
      ackedBytesNow += inflight[i]!.wireBytes;
    }
    inflight.splice(0, matchedIndex + 1);
    subscription.lastAckedId = ackId;
    conn.ackInflightFrames = Math.max(0, conn.ackInflightFrames - (matchedIndex + 1));
    conn.ackInflightWireBytes = Math.max(0, conn.ackInflightWireBytes - ackedBytesNow);
    const stillBacklogged = conn.ackInflightFrames > 0;

    if (conn.ackBusyAnchorAtMs !== null) {
      conn.ackBusyAckedBytes += ackedBytesNow;
      const rawDt = nowMs - conn.ackBusyAnchorAtMs;
      if (
        rawDt >= APP_CONTROL_SYNC_STREAM_ACK_THROUGHPUT_MIN_MS
        && conn.ackBusyAckedBytes >= APP_CONTROL_SYNC_STREAM_ACK_THROUGHPUT_MIN_BYTES
      ) {
        const sample = conn.ackBusyAckedBytes / rawDt;
        conn.ackThroughputBytesPerMs = conn.ackThroughputBytesPerMs === null
          ? sample
          : conn.ackThroughputBytesPerMs * 0.6 + sample * 0.4;
        conn.ackThroughputAtMs = nowMs;
        conn.ackBusyAnchorAtMs = stillBacklogged ? nowMs : null;
        conn.ackBusyAnchorIsSend = false;
        conn.ackBusyAckedBytes = 0;
      } else if (!stillBacklogged) {
        if (conn.ackBusyAckedBytes >= APP_CONTROL_SYNC_STREAM_ACK_THROUGHPUT_MIN_BYTES) {
          const sample = conn.ackBusyAckedBytes / Math.max(1, rawDt);
          conn.ackThroughputBytesPerMs = conn.ackThroughputBytesPerMs === null
            ? sample
            : conn.ackThroughputBytesPerMs * 0.6 + sample * 0.4;
          conn.ackThroughputAtMs = nowMs;
        }
        conn.ackBusyAnchorAtMs = null;
        conn.ackBusyAnchorIsSend = false;
        conn.ackBusyAckedBytes = 0;
      }
    } else if (stillBacklogged) {
      conn.ackBusyAnchorAtMs = nowMs;
      conn.ackBusyAnchorIsSend = false;
      conn.ackBusyAckedBytes = 0;
    }

    observeConnectionDrain(conn, subscription.sink.pendingBytes(), nowMs);
    flushReadySubscribersForConnection(conn);
    return true;
  }

  /** Sends the pending frame now if the throttle allows it, else waits. */
  function flush(initialSubscription: Subscription): void {
    if (initialSubscription.ended || disposed) return;
    if (!initialSubscription.pending) return;
    if (initialSubscription.sink.isClosed?.()) {
      endSubscription(initialSubscription, "connection_closed", undefined, { notify: false });
      return;
    }
    const nowMs = now();
    if (initialSubscription.lastSentAtMs != null) {
      const waitMs = initialSubscription.lastSentAtMs + initialSubscription.minIntervalMs - nowMs;
      if (waitMs > 0) {
        schedule(initialSubscription, waitMs);
        return;
      }
    }
    if (nowMs - initialSubscription.windowStartedAtMs >= 1_000) {
      initialSubscription.windowStartedAtMs = nowMs;
      initialSubscription.windowBytes = 0;
    }
    const initialBytes = initialSubscription.pending.data.length;
    // One frame larger than the whole budget still goes out on a fresh window;
    // otherwise a big screen would never be shown at all.
    if (initialSubscription.windowBytes > 0 && initialSubscription.windowBytes + initialBytes > maxBytesPerSecond) {
      schedule(initialSubscription, initialSubscription.windowStartedAtMs + 1_000 - nowMs);
      return;
    }

    // Fair turn-taking across subscriptions sharing one connection.
    const subscription = pickFairestReadySubscriber(initialSubscription, nowMs);
    if (subscription !== initialSubscription) {
      if (subscription.sink.isClosed?.()) {
        endSubscription(subscription, "connection_closed", undefined, { notify: false });
        flush(initialSubscription);
        return;
      }
      cancelTimer(subscription);
      if (nowMs - subscription.windowStartedAtMs >= 1_000) {
        subscription.windowStartedAtMs = nowMs;
        subscription.windowBytes = 0;
      }
    }

    const frame = subscription.pending;
    if (!frame) return;
    const bytes = frame.data.length;
    const wireBytes = bytes + APP_CONTROL_SYNC_STREAM_FRAME_ENVELOPE_OVERHEAD_BYTES;
    const conn = subscription.connection;
    if (subscription.acknowledgements && !canAdmitAckFrame(conn, wireBytes, nowMs)) {
      // Waiting on an in-flight `appControl.streamAck`; the receipt handler
      // wakes `flushReadySubscribersForConnection` directly without spinning
      // `pendingBytes()` or timers.
      return;
    }
    const currentPending = subscription.sink.pendingBytes();
    observeConnectionDrain(conn, currentPending, nowMs);
    const effectiveLimit = effectiveConnectionPendingLimit(conn, currentPending);
    if (currentPending > effectiveLimit || (currentPending > 0 && currentPending + bytes > effectiveLimit)) {
      // The socket is behind. Keep only this frame and look again once it
      // has had time to drain.
      const retryMs = backpressureRetryDelayMs(subscription, currentPending, effectiveLimit, bytes);
      schedule(subscription, retryMs);
      if (subscription !== initialSubscription && !initialSubscription.ended && initialSubscription.pending) {
        schedule(initialSubscription, retryMs);
      }
      return;
    }
    const ackId = subscription.acknowledgements ? nextAckId++ : undefined;
    const payload: SyncAppControlStreamFramePayload = {
      subscriptionId: subscription.subscriptionId,
      laneId: subscription.laneId,
      seq: subscription.seq,
      ...(ackId !== undefined ? { ackId } : {}),
      sessionId: frame.sessionId,
      cdpTargetId: frame.cdpTargetId ?? null,
      mimeType: frame.mimeType,
      data: frame.data,
      width: frame.width,
      height: frame.height,
      scale: frame.scale,
      ...(frame.viewportWidth != null ? { viewportWidth: frame.viewportWidth } : {}),
      ...(frame.viewportHeight != null ? { viewportHeight: frame.viewportHeight } : {}),
      ...(frame.devicePixelRatio != null ? { devicePixelRatio: frame.devicePixelRatio } : {}),
      ...(frame.scaleX != null ? { scaleX: frame.scaleX } : {}),
      ...(frame.scaleY != null ? { scaleY: frame.scaleY } : {}),
      capturedAt: frame.capturedAt,
    };
    let delivered: boolean;
    try {
      delivered = subscription.sink.sendFrame(payload) !== false;
    } catch (error) {
      // A throwing sink is a dead transport. End without notifying it.
      endSubscription(subscription, "error", error instanceof Error ? error.message : String(error), { notify: false });
      return;
    }
    if (!delivered) {
      subscription.droppedFrames += 1;
      schedule(subscription, subscription.minIntervalMs);
      if (subscription !== initialSubscription && !initialSubscription.ended && initialSubscription.pending) {
        schedule(initialSubscription, initialSubscription.minIntervalMs);
      }
      return;
    }
    if (ackId !== undefined) {
      recordAckedSend(subscription, ackId, wireBytes, nowMs);
    }
    const view = frameView(frame);
    if (!subscription.view || !sameView(subscription.view, view)) {
      subscription.view = view;
      subscription.viewSinceSeq = subscription.seq;
    }
    subscription.seq += 1;
    subscription.sentFrames += 1;
    subscription.lastSentAtMs = nowMs;
    subscription.windowBytes += bytes;
    const postPending = subscription.sink.pendingBytes();
    conn.drain.notePostSend(postPending, nowMs);
    conn.lastDrainSampleAtMs = nowMs;
    // Only clear the slot if no newer frame replaced it during the send.
    if (subscription.pending === frame) subscription.pending = null;
    // If another subscriber yielded its turn to `subscription`, arm its retry
    // timer based on the post-send queue so it picks up right after this frame
    // (or on the next tick when the socket still has headroom).
    if (subscription !== initialSubscription && !initialSubscription.ended && initialSubscription.pending) {
      const nextBytes = initialSubscription.pending.data.length;
      const nextWireBytes = nextBytes + APP_CONTROL_SYNC_STREAM_FRAME_ENVELOPE_OVERHEAD_BYTES;
      if (!initialSubscription.acknowledgements || canAdmitAckFrame(conn, nextWireBytes, nowMs)) {
        const nextLimit = effectiveConnectionPendingLimit(conn, postPending);
        const retryMs = postPending === 0 || postPending + nextBytes <= nextLimit
          ? 1
          : backpressureRetryDelayMs(initialSubscription, postPending, nextLimit, nextBytes);
        schedule(initialSubscription, retryMs);
      }
    }
  }

  function endSubscription(
    subscription: Subscription,
    reason: SyncAppControlStreamEndedPayload["reason"],
    message: string | undefined,
    options: { notify: boolean },
  ): void {
    if (subscription.ended) return;
    subscription.ended = true;
    subscriptions.delete(subscription.key);
    const laneSubs = subscriptionsByLane.get(subscription.laneId);
    if (laneSubs) {
      laneSubs.delete(subscription);
      if (laneSubs.size === 0) subscriptionsByLane.delete(subscription.laneId);
    }
    if (subscription.unregisterAckHandler) {
      try {
        subscription.unregisterAckHandler();
      } catch {
        // Best-effort cleanup; peer close clears the peer's map anyway.
      }
      subscription.unregisterAckHandler = null;
    }
    const releasedInflightAcks = releaseSubscriptionInflightAcks(subscription);
    subscription.connection.subscriptions.delete(subscription);
    if (subscription.connection.subscriptions.size === 0) {
      connections.delete(subscription.connectionId);
    } else if (releasedInflightAcks) {
      flushReadySubscribersForConnection(subscription.connection);
    }
    reportFrameDemand();
    cancelTimer(subscription);
    subscription.pending = null;
    if (options.notify) {
      try {
        subscription.sink.sendEnded({
          subscriptionId: subscription.subscriptionId,
          reason,
          ...(message ? { message } : {}),
        });
      } catch (error) {
        deps.logger.debug("app_control.sync_stream_ended_send_failed", {
          subscriptionId: subscription.subscriptionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    deps.logger.debug("app_control.sync_stream_ended", {
      subscriptionId: subscription.subscriptionId,
      laneId: subscription.laneId,
      reason,
      sentFrames: subscription.sentFrames,
      droppedFrames: subscription.droppedFrames,
    });
  }

  /**
   * Live subscriptions this connection holds, on one lane or (laneId null)
   * across all lanes. With `includePending`, in-flight subscribe calls count
   * too; the re-check after the await leaves them out, since each one
   * re-checks for itself when it lands.
   */
  function connectionSubscriptionCount(
    connectionId: string,
    laneId: string | null,
    options: { includePending: boolean },
  ): number {
    let count = 0;
    for (const subscription of subscriptions.values()) {
      if (subscription.connectionId !== connectionId) continue;
      if (laneId === null || subscription.laneId === laneId) count += 1;
    }
    if (options.includePending) {
      for (const entry of pendingSubscribes) {
        if (entry.cancelled || entry.connectionId !== connectionId) continue;
        if (laneId === null || entry.laneId === laneId) count += 1;
      }
    }
    return count;
  }

  function assertUnderSubscriptionLimits(
    connectionId: string,
    laneId: string,
    options: { includePending: boolean },
  ): void {
    if (connectionSubscriptionCount(connectionId, laneId, options) >= APP_CONTROL_SYNC_STREAM_MAX_SUBSCRIPTIONS_PER_CONNECTION_LANE) {
      throw new AppControlSyncStreamError(
        APP_CONTROL_STREAM_SUBSCRIPTION_LIMIT_CODE,
        `appControl.streamSubscribe allows ${APP_CONTROL_SYNC_STREAM_MAX_SUBSCRIPTIONS_PER_CONNECTION_LANE} live subscriptions per connection per lane.`,
      );
    }
    if (connectionSubscriptionCount(connectionId, null, options) >= APP_CONTROL_SYNC_STREAM_MAX_SUBSCRIPTIONS_PER_CONNECTION) {
      throw new AppControlSyncStreamError(
        APP_CONTROL_STREAM_SUBSCRIPTION_LIMIT_CODE,
        `appControl.streamSubscribe allows ${APP_CONTROL_SYNC_STREAM_MAX_SUBSCRIPTIONS_PER_CONNECTION} live subscriptions per connection.`,
      );
    }
  }

  async function readStatus(
    laneId: string | null,
    chatSessionId: string | null = null,
  ): Promise<AppControlSyncStatusSource | null> {
    try {
      const status = await deps.source.getStatus(
        laneId || chatSessionId
          ? { ...(laneId ? { laneId } : {}), ...(chatSessionId ? { chatSessionId } : {}) }
          : undefined,
      );
      for (const session of statusSessions(status)) learnSession(session);
      return status ?? null;
    } catch (error) {
      deps.logger.debug("app_control.sync_stream_status_failed", {
        laneId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  function laneViewerCount(laneId: string): number {
    return subscriptionsByLane.get(laneId)?.size ?? 0;
  }

  function notConnected(): AppControlSyncStreamError {
    return new AppControlSyncStreamError(
      APP_CONTROL_INPUT_NOT_CONNECTED_CODE,
      "This viewer is no longer connected to the app.",
    );
  }

  /**
   * The caller's own live subscription on the lane, and the lane's connected
   * app session. With a `sessionId`, that session must be the one the person
   * saw. Fails closed: another connection's id, another lane, a closed socket,
   * an app that is not connected or a different app all reach nothing.
   */
  async function controlTarget(args: AppControlSyncControlArgs): Promise<{ subscription: Subscription; session: AppControlSession }> {
    const subscription = subscriptions.get(subscriptionKey(args.connectionId, args.subscriptionId));
    if (!subscription || subscription.laneId !== args.laneId) throw notConnected();
    const session = laneSession(await readStatus(subscription.laneId), subscription.laneId);
    // Checked after the read: the stream or the app can end while it runs.
    if (disposed || subscription.ended || subscription.sink.isClosed?.()) throw notConnected();
    if (!session || session.status !== "connected") throw notConnected();
    const sessionId = cleanId(args.sessionId);
    if (sessionId && session.id !== sessionId) throw notConnected();
    return { subscription, session };
  }

  /** Re-checked after another await, before an action that changes the app. */
  async function assertStillControlling(subscription: Subscription, sessionId: string): Promise<void> {
    const session = laneSession(await readStatus(subscription.laneId), subscription.laneId);
    if (disposed || subscription.ended || subscription.sink.isClosed?.()) throw notConnected();
    if (!session || session.status !== "connected" || session.id !== sessionId) throw notConnected();
  }

  return {
    /**
     * The lane's App Control state for a remote viewer. A chat id names the
     * chat's lane. With neither there is no session to show: a viewer watches
     * one lane at a time, like Mac Desktop and Apple, and never falls back to
     * some other lane's app.
     */
    async getStatus(args: { laneId?: string | null; chatSessionId?: string | null } = {}): Promise<SyncAppControlStatus> {
      const chatSessionId = cleanId(args.chatSessionId);
      const status = await readStatus(cleanId(args.laneId), chatSessionId);
      const laneId = cleanId(args.laneId) ?? cleanId(status?.laneId);
      const session = laneId ? laneSession(status, laneId) : null;
      const latest = laneId ? latestFrames.get(laneId) ?? null : null;
      const latestIsCurrent = Boolean(latest && session && latest.frame.sessionId === session.id);
      return {
        laneId,
        platform: status?.platform ?? process.platform,
        supported: status?.supported ?? false,
        session: toSyncAppControlSession(session),
        stream: {
          live: Boolean(latestIsCurrent && latest && now() - latest.receivedAtMs < APP_CONTROL_SYNC_STREAM_LIVE_WINDOW_MS),
          lastFrameAt: latestIsCurrent && latest ? latest.frame.capturedAt : null,
          width: latestIsCurrent && latest ? latest.frame.width : null,
          height: latestIsCurrent && latest ? latest.frame.height : null,
          viewerCount: laneId ? laneViewerCount(laneId) : 0,
        },
      };
    },

    /**
     * The element under one point of the lane's current frame, for a viewer
     * that froze the picture and is inspecting it. The host does the hit-test:
     * the phone has no DOM, and the frame it froze was captured at whatever
     * size the screencast cap allowed.
     *
     * `includeScreenshot` is forced off — a remote inspect needs no second
     * picture, and the viewer already holds the frame it tapped.
     */
    async inspectPoint(args: AppControlInspectPointArgs): Promise<AppControlInspectResult> {
      const laneId = cleanId(args.laneId);
      if (!laneId) throw new Error("appControl.inspectPoint requires laneId.");
      if (!deps.source.inspectPoint) {
        throw new Error("App Control inspect is not available in this runtime.");
      }
      return await deps.source.inspectPoint({
        ...args,
        laneId,
        includeScreenshot: false,
      });
    },

    /**
     * One input from a controller into the app it is watching.
     *
     * Every check fails closed: the calling connection must own the live
     * subscription, the lane must be the one it watches, the app session must
     * be the connected one, and the frame the person acted on must still show
     * the current window at its current size.
     */
    async input(args: AppControlSyncInputArgs): Promise<{ ok: true }> {
      const { click, scroll, typeText, dispatchKey, pointer } = deps.source;
      if (!click || !scroll || !typeText || !dispatchKey) {
        throw new Error("App Control input is not available in this runtime.");
      }
      const { subscription, session } = await controlTarget(args);
      const laneId = subscription.laneId;
      const view = subscription.view;
      const latest = latestFrames.get(laneId);
      const frameSeq = args.frameSeq;
      if (
        !view
        || view.sessionId !== session.id
        || (session.cdpTargetId && view.cdpTargetId !== session.cdpTargetId)
        || (latest && !sameView(view, frameView(latest.frame)))
        || typeof frameSeq !== "number"
        || !Number.isInteger(frameSeq)
        || frameSeq < subscription.viewSinceSeq
        || frameSeq >= subscription.seq
      ) {
        throw new AppControlSyncStreamError(APP_CONTROL_INPUT_STALE_VIEW_CODE, "The app changed since that picture.");
      }
      const event = parseInputEvent(args.event, view, { pointer: Boolean(pointer) });
      const target = { laneId, sessionId: session.id };
      switch (event.kind) {
        case "tap":
          await click({ ...target, x: event.x, y: event.y, coordinateSpace: "viewport" });
          break;
        case "doubleTap":
          await pointer!({ ...target, kind: "click", x: event.x, y: event.y, clickCount: 2 });
          break;
        case "secondaryTap":
          await pointer!({ ...target, kind: "click", x: event.x, y: event.y, button: "right" });
          break;
        case "drag":
          await pointer!({ ...target, kind: "drag", path: event.points });
          break;
        case "scroll":
          await scroll({
            ...target,
            x: event.x,
            y: event.y,
            deltaX: event.deltaX,
            deltaY: event.deltaY,
            coordinateSpace: "viewport",
          });
          break;
        case "text":
          await typeText({ ...target, text: event.text });
          break;
        case "key": {
          const combo = keyCombo(event);
          const { down, up } = keyEventsForAgentInput(combo);
          const command = process.platform === "darwin" ? MAC_EDIT_COMMANDS[combo] : undefined;
          await dispatchKey({ ...down, ...(command ? { commands: [command] } : {}), ...target } as AppControlDispatchKeyArgs);
          await dispatchKey({ ...up, ...target } as AppControlDispatchKeyArgs);
          break;
        }
      }
      return { ok: true };
    },

    /**
     * The watched app's windows. A read, but only for a caller with a live
     * subscription on the lane: the list names what the app has open.
     */
    async windows(args: AppControlSyncControlArgs): Promise<SyncAppControlWindowsResult> {
      const read = deps.source.windows;
      if (!read) throw new Error("App Control windows are not available in this runtime.");
      const { subscription, session } = await controlTarget({ ...args, sessionId: null });
      const result = await read({ laneId: subscription.laneId, sessionId: session.id });
      return {
        sessionId: session.id,
        activeTargetId: result.activeTargetId ?? null,
        windows: result.windows
          .filter((window) => window.type === "page")
          .map((window) => ({
            id: window.id,
            title: window.title ? clip(window.title, 200) : null,
            active: window.id === result.activeTargetId,
          })),
      };
    },

    /**
     * Moves the session to another of the app's windows. The next frame shows
     * the new window, so input aimed at the old one is refused as stale.
     */
    async switchWindow(args: AppControlSyncControlArgs & { sessionId: string; targetId: string }): Promise<SyncAppControlWindowsResult> {
      const read = deps.source.windows;
      const change = deps.source.switchWindow;
      if (!read || !change) throw new Error("App Control window switching is not available in this runtime.");
      const { subscription, session } = await controlTarget(args);
      const target = { laneId: subscription.laneId, sessionId: session.id };
      const known = await read(target);
      const window = known.windows.find((candidate) => candidate.id === args.targetId && candidate.type === "page");
      if (!window) throw invalidInput("names a window the app does not have.");
      await assertStillControlling(subscription, session.id);
      const result = await change({ ...target, targetId: window.id });
      return {
        sessionId: session.id,
        activeTargetId: result.activeTargetId ?? null,
        windows: result.windows
          .filter((candidate) => candidate.type === "page")
          .map((candidate) => ({
            id: candidate.id,
            title: candidate.title ? clip(candidate.title, 200) : null,
            active: candidate.id === result.activeTargetId,
          })),
      };
    },

    async reload(args: AppControlSyncControlArgs & { sessionId: string; ignoreCache?: unknown }): Promise<{ ok: true }> {
      const run = deps.source.reload;
      if (!run) throw new Error("App Control reload is not available in this runtime.");
      const { subscription, session } = await controlTarget(args);
      return await run({ laneId: subscription.laneId, sessionId: session.id, ignoreCache: args.ignoreCache === true });
    },

    /** The app window's size, from a preset the person picked, or back to its own. */
    async resizeWindow(args: AppControlSyncResizeArgs): Promise<SyncAppControlResizeWindowResult> {
      const run = deps.source.resizeWindow;
      if (!run) throw new Error("App Control window sizes are not available in this runtime.");
      const restore = args.restore === true;
      const width = finiteNumber(args.width);
      const height = finiteNumber(args.height);
      if (!restore && (width == null || height == null)) throw invalidInput("resize needs a width and a height, or restore.");
      const { subscription, session } = await controlTarget(args);
      const result = await run({
        laneId: subscription.laneId,
        sessionId: session.id,
        ...(restore ? { restore: true } : { width, height }),
      });
      return { ok: true, width: result.width, height: result.height, resized: result.resized };
    },

    /**
     * The app's recent console messages and failed requests. Request URLs lose
     * their query, script locations are a file name and line, and messages are
     * clipped, so a log read is small and carries no URL tokens.
     */
    async logs(args: AppControlSyncControlArgs): Promise<SyncAppControlLogsResult> {
      const read = deps.source.diagnostics;
      if (!read) throw new Error("App Control logs are not available in this runtime.");
      const { subscription, session } = await controlTarget({ ...args, sessionId: null });
      const diagnostics = await read({ laneId: subscription.laneId, sessionId: session.id });
      return {
        capturedAt: diagnostics.capturedAt,
        pendingRequestCount: diagnostics.pendingRequestCount,
        console: diagnostics.console.slice(-APP_CONTROL_LOGS_MAX_CONSOLE).map((entry) => ({
          level: entry.level,
          message: clip(entry.message, APP_CONTROL_LOGS_MAX_MESSAGE),
          source: shortSource(entry.sourceId, entry.line),
          timestamp: entry.timestamp,
        })),
        network: diagnostics.network
          .filter((entry) => entry.error || (entry.statusCode != null && entry.statusCode >= 400))
          .slice(-APP_CONTROL_LOGS_MAX_NETWORK)
          .map((entry) => ({
            url: safeUrl(entry.url),
            method: entry.method,
            statusCode: entry.statusCode,
            error: entry.error ? clip(entry.error, 300) : null,
            durationMs: entry.durationMs,
            endedAt: entry.endedAt,
          })),
      };
    },

    /**
     * Starts forwarding the lane's frames to this sink. Idempotent per
     * `subscriptionId` on the same connection. Subscribing to a lane with no
     * session is allowed: frames start when an app attaches there.
     */
    async subscribe(args: AppControlSyncStreamSubscribeArgs): Promise<SyncAppControlStreamSubscribeResult> {
      if (disposed) throw new Error("The App Control sync stream has been disposed.");
      const laneId = cleanId(args.laneId);
      const subscriptionId = cleanId(args.subscriptionId);
      if (!laneId) throw new Error("appControl.streamSubscribe requires laneId.");
      if (!subscriptionId) throw new Error("appControl.streamSubscribe requires subscriptionId.");
      if (subscriptionId.length > APP_CONTROL_SYNC_STREAM_MAX_SUBSCRIPTION_ID_LENGTH) {
        throw new AppControlSyncStreamError(
          APP_CONTROL_STREAM_SUBSCRIPTION_ID_TOO_LONG_CODE,
          `appControl.streamSubscribe subscriptionId is limited to ${APP_CONTROL_SYNC_STREAM_MAX_SUBSCRIPTION_ID_LENGTH} characters.`,
        );
      }
      const sink = args.sink;
      if (!sink) throw new Error("appControl.streamSubscribe requires a live sync connection.");
      const key = subscriptionKey(args.connectionId, subscriptionId);
      const existing = subscriptions.get(key);
      if (existing) {
        if (existing.laneId === laneId) return existing.result;
        endSubscription(existing, "connection_closed", undefined, { notify: false });
      }
      assertUnderSubscriptionLimits(args.connectionId, laneId, { includePending: true });
      if (sink.isClosed?.()) throw new Error("The sync connection closed before appControl.streamSubscribe finished.");
      const pendingEntry = { key, connectionId: args.connectionId, laneId, cancelled: false };
      pendingSubscribes.add(pendingEntry);
      let status: AppControlSyncStatusSource | null;
      try {
        status = await readStatus(laneId);
      } finally {
        pendingSubscribes.delete(pendingEntry);
      }
      if (disposed) throw new Error("The App Control sync stream has been disposed.");
      const session = laneSession(status, laneId);
      const latest = latestFrames.get(laneId) ?? null;
      const maxFps = clampFps(args.maxFps);
      const result: SyncAppControlStreamSubscribeResult = {
        ok: true,
        laneId,
        maxFps,
        session: toSyncAppControlSession(session),
        width: latest?.frame.width ?? null,
        height: latest?.frame.height ?? null,
        // Only where input can be sent at all; the phone reads it per subscription.
        ...(deps.source.click && deps.source.scroll && deps.source.typeText && deps.source.dispatchKey
          ? { control: controlCapabilities(deps.source) }
          : {}),
      };
      // A second subscribe with the same id can land while the status read was
      // in flight. The first one wins; this one hands back its result.
      const raced = subscriptions.get(key);
      if (raced && raced.laneId === laneId) return raced.result;
      if (raced) endSubscription(raced, "connection_closed", undefined, { notify: false });
      // An unsubscribe or a socket close landed while the status read was in
      // flight, or the socket is already gone: registering now would leak a
      // subscription nothing will ever release.
      if (pendingEntry.cancelled || sink.isClosed?.()) return result;
      assertUnderSubscriptionLimits(args.connectionId, laneId, { includePending: false });
      const connection = getOrCreateConnection(args.connectionId);
      const acknowledgements = args.acknowledgements === true;
      const subscription: Subscription = {
        key,
        subscriptionId,
        laneId,
        connectionId: args.connectionId,
        viewerLabel: cleanId(args.viewerLabel),
        sink,
        result,
        minIntervalMs: 1_000 / maxFps,
        seq: 0,
        view: null,
        viewSinceSeq: 0,
        lastSentAtMs: null,
        windowStartedAtMs: now(),
        windowBytes: 0,
        pending: null,
        timer: null,
        connection,
        acknowledgements,
        unregisterAckHandler: null,
        inflightAcks: [],
        lastIssuedAckId: 0,
        lastAckedId: 0,
        sentFrames: 0,
        droppedFrames: 0,
        ended: false,
      };
      subscriptions.set(key, subscription);
      if (acknowledgements && sink.registerAckHandler) {
        subscription.unregisterAckHandler = sink.registerAckHandler(
          subscriptionId,
          (ackId) => acknowledgeSubscription(subscription, ackId),
        );
      }
      let laneSubs = subscriptionsByLane.get(laneId);
      if (!laneSubs) {
        laneSubs = new Set();
        subscriptionsByLane.set(laneId, laneSubs);
      }
      laneSubs.add(subscription);
      connection.subscriptions.add(subscription);
      reportFrameDemand();
      deps.logger.debug("app_control.sync_stream_subscribed", {
        subscriptionId,
        laneId,
        connectionId: args.connectionId,
        viewerLabel: subscription.viewerLabel,
        maxFps,
      });
      // The newest frame goes out on the next tick, after the command reply,
      // so the client has registered its handler for this subscription id.
      // A lane nobody was watching streamed nothing, so its cached frame can be
      // minutes old; a fresh capture replaces it when one can be taken.
      const latestUsable = latest
        && (!session || latest.frame.sessionId === session.id)
        && (now() - latest.receivedAtMs < APP_CONTROL_SYNC_STREAM_LIVE_WINDOW_MS || !deps.source.getLatestFrame);
      if (latest && latestUsable) {
        subscription.pending = latest.frame;
        schedule(subscription, 1);
      } else if (session && deps.source.getLatestFrame) {
        // No current picture (a still app, a lane that was paused, or frames
        // from before this module listened). Ask for one; it arrives as a frame
        // event.
        void Promise.resolve()
          .then(() => deps.source.getLatestFrame?.({ laneId }))
          .then((frame) => {
            if (!frame || subscription.ended || disposed || subscription.pending || subscription.sentFrames > 0) return;
            if (frame.sessionId !== session.id) return;
            subscription.pending = frame;
            schedule(subscription, 1);
          })
          .catch((error: unknown) => {
            deps.logger.debug("app_control.sync_stream_latest_frame_failed", {
              laneId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }
      return result;
    },

    /**
     * Ends one of this connection's subscriptions. Safe for an id this process
     * never had, and a no-op for another connection's id: without the
     * connection that subscribed there is nothing this caller may end.
     */
    unsubscribe(subscriptionId: string, connectionId?: string | null): { ok: true } {
      const id = cleanId(subscriptionId);
      const subscription = id && connectionId ? subscriptions.get(subscriptionKey(connectionId, id)) : undefined;
      if (subscription) endSubscription(subscription, "unsubscribed", undefined, { notify: true });
      if (id && connectionId) {
        const key = subscriptionKey(connectionId, id);
        for (const entry of pendingSubscribes) {
          if (entry.key === key) entry.cancelled = true;
        }
      }
      return { ok: true };
    },

    /** Every subscription this sync connection owns is gone. */
    releaseConnection(connectionId: string): void {
      for (const entry of pendingSubscribes) {
        if (entry.connectionId === connectionId) entry.cancelled = true;
      }
      for (const subscription of [...subscriptions.values()]) {
        if (subscription.connectionId !== connectionId) continue;
        endSubscription(subscription, "connection_closed", undefined, { notify: false });
      }
    },

    /** Direct ACK entry point (tests and non-sink callers); fast path uses `sink.registerAckHandler`. */
    acknowledge(subscriptionId: string, connectionId: string, ackId: number): boolean {
      const id = cleanId(subscriptionId);
      if (!id || !connectionId) return false;
      const subscription = subscriptions.get(subscriptionKey(connectionId, id));
      if (!subscription) return false;
      return acknowledgeSubscription(subscription, ackId);
    },

    /** Test seam: live subscriptions. */
    subscriptionCount(): number {
      return subscriptions.size;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const subscription of [...subscriptions.values()]) {
        endSubscription(subscription, "stopped", undefined, { notify: true });
      }
      for (const entry of pendingSubscribes) entry.cancelled = true;
      pendingSubscribes.clear();
      latestFrames.clear();
      sessionLanes.clear();
      try {
        eventUnsubscribe();
      } catch {
        // The source is going away with us.
      }
    },
  };
}

export type AppControlSyncStream = ReturnType<typeof createAppControlSyncStream>;

/**
 * Reads App Control events from the runtime event buffer. The service's
 * `onEvent` callback has one slot, which the runtime uses to push
 * `{ type: "app_control_event", event }` into its buffer; subscribing to that
 * buffer is how a second consumer hears the same events without changing the
 * service.
 */
export function appControlEventsFromRuntimeBuffer(buffer: {
  subscribe(listener: (event: { category: string; payload: Record<string, unknown> }) => void): () => void;
}): AppControlSyncSource["subscribeEvents"] {
  return (listener) => buffer.subscribe((entry) => {
    if (entry.category !== "runtime") return;
    const payload = entry.payload;
    if (payload?.type !== "app_control_event") return;
    const event = payload.event as AppControlEventPayload | undefined;
    if (event && typeof event === "object" && typeof event.type === "string") listener(event);
  });
}
