/**
 * Contracts for `appControlSyncStream`: limits, error codes, the App Control
 * source it reads, and the arguments and state of its subscriptions.
 */

import type {
  AppControlClickArgs,
  AppControlDiagnostics,
  AppControlDispatchKeyArgs,
  AppControlEventPayload,
  AppControlInspectPointArgs,
  AppControlInspectResult,
  AppControlPageSize,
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
import type {
  SyncAppControlStreamEndedPayload,
  SyncAppControlStreamFramePayload,
  SyncAppControlStreamSubscribeResult,
} from "../../../../desktop/src/shared/types/sync";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import type { AppControlConnectionPacer } from "./appControlSyncStreamPacing";

export const APP_CONTROL_SYNC_STREAM_DEFAULT_MAX_FPS = 10;
/** Base64 characters one subscription may receive per rolling second. */
export const APP_CONTROL_SYNC_STREAM_MAX_BYTES_PER_SECOND = 1_500_000;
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
export type AppControlFrameEvent = Extract<AppControlEventPayload, { type: "frame" }> & {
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
  /** Whether the app takes a page size, and the one in effect. Without it the phone offers none. */
  pageSize?: (args: AppControlSessionTargetArgs) => Promise<AppControlPageSize>;
  diagnostics?: (args: AppControlSessionTargetArgs) => Promise<AppControlDiagnostics> | AppControlDiagnostics;
  /**
   * Which lanes this module has viewers for. The service streams a lane's
   * screencast only while something wants its frames.
   */
  setFrameDemand?: (sourceId: string, laneIds: readonly string[]) => void;
};

export type AppControlSyncStreamDeps = {
  logger: Logger;
  source: AppControlSyncSource;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  maxBytesPerSecond?: number;
  pendingLimitBytes?: number;
  ackTimeoutMs?: number;
};

export type AppControlSyncStreamSubscribeArgs = {
  laneId: string;
  subscriptionId: string;
  connectionId: string;
  viewerLabel?: string | null;
  maxFps?: number | null;
  /** Opt in to per-frame `ackId` tagging and end-to-end `appControl.streamAck` pacing. */
  acknowledgements?: boolean;
  /**
   * False: send no frames. The viewer has the app as live video and needs the
   * subscription for the commands that act on it (windows, reload, size, logs).
   */
  pictures?: boolean;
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
  /** Off the wire, checked here. `targetId`: the window the person saw, from a viewer whose subscription brings no pictures. */
  targetId?: unknown;
  width?: unknown;
  height?: unknown;
  restore?: unknown;
};

/** What a point on a frame means: the same numbers on another view hit another thing. */
export type FrameView = {
  sessionId: string;
  cdpTargetId: string | null;
  width: number;
  height: number;
};

export type LaneFrame = {
  frame: AppControlScreencastFrame;
  receivedAtMs: number;
};

export type ConnectionState = {
  /** Shared socket drain estimator and ACK window for every subscription on this socket. */
  pacer: AppControlConnectionPacer;
  subscriptions: Set<Subscription>;
};

export type Subscription = {
  /** The subscription's key: its connection and its client-chosen id. */
  key: string;
  subscriptionId: string;
  laneId: string;
  connectionId: string;
  viewerLabel: string | null;
  pictures: boolean;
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
  sentFrames: number;
  droppedFrames: number;
  ended: boolean;
};
