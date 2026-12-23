import { randomBytes, timingSafeEqual } from "node:crypto";

import {
  type AppleDevicePosture,
} from "../../../shared/types/iosSimulator";
import {
  VIDEO_RECORD_HEADER_BYTES,
  VIDEO_RECORD_TYPE_ACCESS_UNIT,
  VIDEO_RECORD_TYPE_CONFIG,
} from "../../../shared/types/videoRecords";
import {
  connectAppleStream,
  splitAppleStreamRecords,
  type AppleStreamRecord,
  type AppleStreamSource,
  type AppleStreamUpstream,
} from "./appleStreamUpstream";
import { appleDuoScreenName } from "../../../shared/appleOrientation";
import {
  createAppleStreamBitrateAdapter,
  createAppleStreamViewerPacer,
  normalizeAppleStreamBitrateCapResult,
  type AppleStreamBitrateAdapter,
  type AppleStreamBitrateCapResult,
  type AppleStreamViewerPacer,
} from "./appleStreamPacing";
import {
  createAppleStreamLiveInput,
  type AppleControlGrantArgs,
  type AppleStreamLiveInputDeps,
} from "./appleStreamLiveInput";

/**
 * Brain-side forwarder for the Apple device video stream.
 *
 * The helper encodes H.264 on the Mac that owns the simulator and serves it on
 * a loopback HTTP body that only this process can read — the token never leaves
 * the brain. A phone, a hosted web tab, or a desktop bound to another Mac has
 * no route to that loopback, so this service is the one place that does:
 *
 * 1. A viewer asks the sync command channel for a ticket (`apple.streamTicket`).
 *    The ticket is short-lived, single-use, and names one lane.
 * 2. The viewer opens a second WebSocket to the brain's sync listener at
 *    `/apple/stream/<ticket>?token=<token>` and this service pipes the helper's
 *    records through unchanged.
 * 3. `{t:"visible"}` / `{t:"hidden"}` from the viewer gate forwarding. When the
 *    last remote viewer goes hidden or leaves, the upstream body is dropped and
 *    the owning service is asked to stop capture — unless a viewer on the Mac
 *    itself is still watching.
 *
 * Two deliberate properties:
 *
 * **Record-aligned fan-out.** The upstream is a byte stream whose chunks split
 * records at arbitrary offsets. Forwarding raw chunks would hand a viewer that
 * joined mid-chunk half a header, so this parses the frame boundaries and sends
 * one binary WebSocket frame per record. The bytes inside a record are never
 * touched — the relay does not decode, transcode, or re-time anything.
 *
 * **Late joiners get a decodable start.** H.264 without SPS/PPS and a keyframe
 * is noise, so the last config record and the last keyframe access unit are
 * cached and replayed to a viewer the moment it attaches. Without this a second
 * viewer stared at black until the encoder's next IDR.
 *
 * A viewer that joins a running stream gets that still and then waits for
 * a fresh keyframe, which the relay asks for: the deltas after the cached one
 * reference frames the viewer never saw.
 *
 * **A viewer that acks is paced** (`appleStreamPacing.ts`): one that falls
 * behind skips delta frames and resumes at a keyframe, and the lane's encoder
 * cap follows the slowest paced link. A viewer that never acks (the web
 * client, older phones) is paced by its socket's send buffer alone.
 *
 * **Watching is not control.** The ticket is a viewer's. Touch and hinge
 * messages on the socket count only while a controller's grant for that viewer
 * holds (`appleStreamLiveInput.ts`).
 */

export { splitAppleStreamRecords, type AppleStreamRecord, type AppleStreamBitrateCapResult, type AppleStreamSource, type AppleStreamUpstream };

export const APPLE_STREAM_PATH_PREFIX = "/apple/stream/";
export const APPLE_STREAM_TICKET_TTL_MS = 60_000;
export const APPLE_STREAM_NOT_RUNNING_CODE = "APPLE_STREAM_NOT_RUNNING" as const;

/** Keyframe requests per lane, and per viewer that asks, at most one this often. */
const KEYFRAME_REQUEST_MIN_INTERVAL_MS = 250;
/** A keyframe that has not come this long after the request is asked for again. */
const KEYFRAME_ANSWER_TIMEOUT_MS = 400;
/**
 * A source that rebuilds its encoder for a new cap (Android, an older helper)
 * starts the rebuild with a keyframe. Wait this long for it before asking for
 * another.
 */
const CAP_KEYFRAME_FALLBACK_MS = 100;
/** How often a skipping viewer that does not ack has its send buffer read. */
const BACKLOG_POLL_MS = 50;
/** No message a viewer sends is longer; a longer one is dropped before it is parsed. */
const MAX_VIEWER_MESSAGE_BYTES = 2_048;
/** Capped backoff (ms) when requests end without delivering an upstream IDR. */
const KEYFRAME_RECOVERY_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 30_000] as const;

/**
 * The relay's `{t:"posture"}` note: a foldable's hinge, the panel that is on,
 * and how its picture sits on the framebuffer. Text, like `{t:"stats"}`, so a
 * viewer that does not know it skips it.
 */
function appleStreamPostureNote(posture: AppleDevicePosture): string | null {
  if (!posture.supported) return null;
  return JSON.stringify({
    t: "posture",
    angle: posture.angle,
    screen: appleDuoScreenName(posture.activeScreenId),
    displayOrientation: posture.displayOrientation,
    tableMode: posture.tableMode,
  });
}

/** A ticket, as the requester receives it over the JSON sync channel. */
export type AppleStreamTicket = {
  /** Absolute when the host knows its own reachable address; else null. */
  url: string | null;
  /** Always present. Resolve against the sync endpoint the client is on. */
  path: string;
  token: string;
  ticket: string;
  codec: string | null;
  width: number | null;
  height: number | null;
  /** Device POINTS, so a viewer can turn a touch on the picture into a tap. */
  pointWidth: number | null;
  pointHeight: number | null;
  /** Names this viewer to `apple.controlGrant`. It opens nothing by itself. */
  viewerId: string;
  expiresAt: string;
};

/** Just enough of a `ws` socket to forward records onto it. */
export type AppleStreamViewerSocket = {
  /** Binary for a record, text for the relay's own `{t:"stats"}` notes. */
  send(data: Uint8Array | string): void;
  close(code?: number, reason?: string): void;
  /** Bytes sent and still held here, as `ws` reports it. Absent when the transport cannot say. */
  readonly bufferedAmount?: number;
  on(event: "message", listener: (data: unknown, isBinary?: boolean) => void): void;
  on(event: "close" | "error", listener: (...args: unknown[]) => void): void;
};

export type AppleStreamRelayDeps = AppleStreamLiveInputDeps & {
  /**
   * Start (or restart) capture for this lane at the remote-viewer bitrate cap
   * and hand back the loopback body. Called for the FIRST remote viewer of a
   * lane only — later viewers share the one upstream.
   */
  openSource(args: {
    laneId: string;
    preferredCodec?: "h264" | "hevc" | null;
    maxLongEdge?: number | null;
  }): Promise<AppleStreamSource>;
  /**
   * The last remote viewer went away. `localViewers` says whether someone on
   * this Mac is still watching, so the implementation can leave capture up.
   */
  closeSource(args: { laneId: string; localViewers: boolean }): Promise<void>;
  /**
   * Non-destructive IDR request sent directly to the helper (`force-keyframe`)
   * so recovery never opens a throwaway loopback socket or rebuilds VTCompressionSession.
   * When absent or returning `{ applied: false }`, falls back to the loopback probe.
   */
  requestKeyframe?: (args: { laneId: string }) => Promise<{ applied?: boolean } | boolean | void> | { applied?: boolean } | boolean | void;
  /**
   * Read the device's pose for a capture just opened (`notePosture` it). The
   * frames do not wait for it: the viewers hear the pose as soon as it is read.
   */
  readPosture?: (args: { laneId: string }) => Promise<void>;
  /** Whether a viewer on the owning machine is watching right now. */
  hasLocalViewer?: (laneId: string) => boolean;
  /** Absolute `ws://host:port` prefix for the ticket URL, when known. */
  publicOrigin?: () => string | null;
  connect?: (source: AppleStreamSource) => AppleStreamUpstream;
  /**
   * The configured remote cap, the ceiling adaptive pacing may climb back to.
   * Without it (or `applyBitrateCap`) pacing still skips frames but never
   * touches the encoder.
   */
  bitrateCapKbps?: () => number | null;
  /** Re-cap the lane's live encoder. It may answer without a keyframe, so recovery asks for one itself. */
  applyBitrateCap?: (args: { laneId: string; bitrateKbps: number }) => Promise<unknown> | unknown;
  /**
   * Whether the cap may move in small steps while no frame is lost. False when
   * each change restarts the encoder. Default true.
   */
  softBitrateSteps?: boolean;
  /** A cap change restarts the encoder, at most once in this time, and the restart starts with a keyframe. */
  capRestartIntervalMs?: number;
  /** Whether the lane's machine can take live input at all. Absent: it can when the callbacks are there. */
  supportsLiveInput?: () => boolean;
  now?: () => number;
  logger?: {
    debug?: (event: string, data?: Record<string, unknown>) => void;
    warn?: (event: string, data?: Record<string, unknown>) => void;
  };
};

export type AppleStreamRelay = {
  issue(args: {
    laneId: string;
    codec?: string | null;
    preferredCodec?: "h264" | "hevc" | null;
    maxLongEdge?: number | null;
    width?: number | null;
    height?: number | null;
    pointWidth?: number | null;
    pointHeight?: number | null;
    /** The device that asks, as the host knows it. Only it may be granted control of this viewer. */
    peerId?: string | null;
    /** The encoder the ticket's own `startStream` brought up, so a ticket nobody uses does not leave it running. */
    startedProfile?: "local" | "remote" | null;
  }): AppleStreamTicket;
  /** The ticket id in `/apple/stream/<id>`, or null when the url is not ours. */
  ticketFromUrl(url: string | null | undefined): string | null;
  /** True while this relay holds the unexpired, unused ticket. */
  hasTicket(ticket: string): boolean;
  /**
   * Effective remote codec for a lane when minting a ticket: `"hevc"` only when
   * `requestedCodec === "hevc"` and no attached viewer or pending ticket on the
   * lane requires H.264 (web client or legacy iOS).
   */
  resolveRemoteCodec(laneId: string, requestedCodec?: "h264" | "hevc" | null): "h264" | "hevc";
  /**
   * Take over a freshly upgraded socket. Resolves false when the ticket is
   * unknown, expired, already used, or the token does not match — the caller
   * has already closed the socket in that case.
   */
  attach(socket: AppleStreamViewerSocket, args: { ticket: string; token: string | null }): Promise<boolean>;
  /**
   * A foldable's pose changed (or was read): every viewer of the lane hears
   * it as a `{t:"posture"}` note, and a viewer that joins later gets the last
   * one before its first frame. A phone draws the live panel the way the
   * guest says it sits, as the desktop does.
   */
  notePosture(laneId: string | null | undefined, posture: AppleDevicePosture): void;
  /** Whether this relay can take touch and hinge messages from a granted viewer. */
  liveInputAvailable(): boolean;
  /** Whether this chat may drive this device now: what every live message is checked against. */
  controlAllowed(args: { laneId: string; deviceUdid: string; chatSessionId: string | null }): boolean;
  /**
   * Allow live input from one viewer for a short time, or renew it. The caller
   * has already checked that the asker is a controller who may drive the
   * device. Throws when the viewer is not this lane's and this asker's.
   */
  grantControl(args: AppleControlGrantArgs): { ok: true; expiresInMs: number };
  /** End a viewer's live input now and lift a finger it holds. */
  revokeControl(args: { viewerId: string; laneId: string; peerId?: string | null }): { ok: true; expiresInMs: number };
  /** Remote viewers currently attached (visible or hidden). */
  viewerCount(laneId?: string): number;
  /** Remote viewers currently asking for frames. */
  visibleViewerCount(laneId?: string): number;
  pendingTicketCount(): number;
  dispose(): void;
};

type PendingTicket = {
  ticket: string;
  token: string;
  laneId: string;
  codec: string | null;
  preferredCodec: "h264" | "hevc" | null;
  maxLongEdge: number | null;
  width: number | null;
  height: number | null;
  viewerId: string;
  expiresAtMs: number;
  timer: ReturnType<typeof setTimeout>;
};

type Viewer = {
  viewerId: string;
  socket: AppleStreamViewerSocket;
  laneId: string;
  preferredCodec: "h264" | "hevc" | null;
  maxLongEdge: number | null;
  visible: boolean;
  closed: boolean;
  pacer: AppleStreamViewerPacer;
  /** Joined a running stream: deltas wait for the next keyframe. */
  awaitingKeyframe: boolean;
  /** Its decoder asked for a keyframe. The deltas still go out until one comes. */
  keyframeWanted: boolean;
  lastKeyframeAskAt: number | null;
  backlogTimer: ReturnType<typeof setTimeout> | null;
};

type LaneStream = {
  laneId: string;
  viewers: Set<Viewer>;
  upstream: AppleStreamUpstream | null;
  opening: Promise<void> | null;
  /** The loopback body the upstream reads, kept for keyframe probes. */
  source: AppleStreamSource | null;
  /** Codec the currently open upstream encoder is producing. */
  activeCodec: "h264" | "hevc" | null;
  /** Codec declared by `configRecord`'s JSON payload, when present. */
  configCodec: "h264" | "hevc" | null;
  /** True while switching an HEVC upstream down to H.264 until an H.264 config lands. */
  downgradingToH264: boolean;
  /** Whole framed records, kept so a late joiner can decode immediately. */
  configRecord: AppleStreamRecord | null;
  keyframeRecord: AppleStreamRecord | null;
  /** Incremented whenever upstream delivers a keyframe; resets recovery state. */
  keyframeSeq: number;
  keyframeRecoveryAttempts: number;
  nextKeyframeAllowedAt: number;
  keyframeRetryTimer: ReturnType<typeof setTimeout> | null;
  buffer: Uint8Array;
  lastKeyframeRequestAt: number;
  keyframeProbe: AppleStreamUpstream | null;
  bitrate: AppleStreamBitrateAdapter;
};

function configRecordCodec(record: AppleStreamRecord): "h264" | "hevc" | null {
  if (record.type !== VIDEO_RECORD_TYPE_CONFIG || record.bytes.byteLength <= VIDEO_RECORD_HEADER_BYTES) {
    return null;
  }
  try {
    const text = Buffer.from(
      record.bytes.buffer,
      record.bytes.byteOffset + VIDEO_RECORD_HEADER_BYTES,
      record.bytes.byteLength - VIDEO_RECORD_HEADER_BYTES,
    ).toString("utf8");
    const parsed = JSON.parse(text) as { codec?: unknown };
    if (typeof parsed.codec !== "string") return null;
    const lower = parsed.codec.trim().toLowerCase();
    if (lower.startsWith("hvc1") || lower.startsWith("hev1") || lower === "hevc" || lower === "h265") return "hevc";
    if (lower.startsWith("avc1") || lower.startsWith("avc3") || lower === "h264") return "h264";
  } catch {
    // Non-JSON or unrecognized config payload: treat as unknown.
  }
  return null;
}

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b.slice();
  const next = new Uint8Array(a.byteLength + b.byteLength);
  next.set(a, 0);
  next.set(b, a.byteLength);
  return next;
}

export function createAppleStreamRelay(deps: AppleStreamRelayDeps): AppleStreamRelay {
  const now = deps.now ?? Date.now;
  const connect = deps.connect ?? connectAppleStream;
  const tickets = new Map<string, PendingTicket>();
  const lanes = new Map<string, LaneStream>();
  /** The last posture note per lane, for viewers that join after it. */
  const postureNotes = new Map<string, string>();
  let disposed = false;

  const debug = (event: string, data?: Record<string, unknown>): void => {
    try {
      deps.logger?.debug?.(event, data);
    } catch {
      // A logger that throws must not take the stream with it.
    }
  };
  const warn = (event: string, data?: Record<string, unknown>): void => {
    try {
      deps.logger?.warn?.(event, data);
    } catch {
      // as above
    }
  };

  const hasVisibleViewer = (stream: LaneStream): boolean =>
    [...stream.viewers].some((viewer) => viewer.visible && !viewer.closed);

  /** True when any attached viewer or pending ticket on `laneId` requires H.264. */
  const hasNonHevcParticipant = (laneId: string): boolean => {
    const stream = lanes.get(laneId);
    if (stream) {
      for (const viewer of stream.viewers) {
        if (!viewer.closed && viewer.preferredCodec !== "hevc") return true;
      }
    }
    for (const pending of tickets.values()) {
      if (pending.laneId === laneId && pending.preferredCodec !== "hevc") return true;
    }
    return false;
  };

  /**
   * Effective codec for a lane's shared remote encoder: `"hevc"` only when every
   * attached viewer explicitly requested `"hevc"`, `"h264"` when any viewer
   * requested `"h264"` or mixes with an HEVC viewer, and `null` when no viewer
   * specified a codec (preserving omitted-field payloads for Android / legacy callers).
   */
  const desiredCodec = (stream: LaneStream): "h264" | "hevc" | null => {
    let any = false;
    let anyExplicit = false;
    let allHevc = true;
    for (const viewer of stream.viewers) {
      if (viewer.closed) continue;
      any = true;
      if (viewer.preferredCodec != null) anyExplicit = true;
      if (viewer.preferredCodec !== "hevc") allHevc = false;
    }
    if (!any || !anyExplicit) return null;
    return allHevc ? "hevc" : "h264";
  };

  /** Max requested long-edge cap across attached viewers, or null when any wants unscaled. */
  const desiredMaxLongEdge = (stream: LaneStream): number | null => {
    let maxEdge: number | null = null;
    for (const viewer of stream.viewers) {
      if (viewer.closed) continue;
      if (viewer.maxLongEdge == null) return null;
      maxEdge = maxEdge == null ? viewer.maxLongEdge : Math.max(maxEdge, viewer.maxLongEdge);
    }
    return maxEdge;
  };

  const liveInput = createAppleStreamLiveInput({
    now,
    warn,
    liveInputAllowed: deps.liveInputAllowed,
    onLiveHinge: deps.onLiveHinge,
    onLiveTouch: deps.onLiveTouch,
    onLiveTouchDisconnect: deps.onLiveTouchDisconnect,
  });

  /**
   * Nobody used the ticket. The command that minted it started a capture, and
   * without a viewer nothing else would stop that.
   */
  const expireTicket = (pending: PendingTicket): void => {
    if (!tickets.delete(pending.ticket)) return;
    clearTimeout(pending.timer);
    liveInput.forget(pending.viewerId);
    if (disposed) return;
    for (const other of tickets.values()) {
      if (other.laneId === pending.laneId) return;
    }
    const stream = lanes.get(pending.laneId);
    if (stream && hasVisibleViewer(stream)) return;
    closeSource(pending.laneId);
  };

  const pruneTickets = (): void => {
    const nowMs = now();
    for (const ticket of [...tickets.values()]) {
      if (ticket.expiresAtMs <= nowMs) expireTicket(ticket);
    }
  };

  const laneStream = (laneId: string): LaneStream => {
    const existing = lanes.get(laneId);
    if (existing) return existing;
    const created: LaneStream = {
      laneId,
      viewers: new Set(),
      upstream: null,
      opening: null,
      source: null,
      activeCodec: null,
      configCodec: null,
      downgradingToH264: false,
      configRecord: null,
      keyframeRecord: null,
      keyframeSeq: 0,
      keyframeRecoveryAttempts: 0,
      nextKeyframeAllowedAt: 0,
      keyframeRetryTimer: null,
      buffer: new Uint8Array(0),
      lastKeyframeRequestAt: 0,
      keyframeProbe: null,
      bitrate: createAppleStreamBitrateAdapter({
        now,
        // Without `applyBitrateCap` the relay cannot change the encoder, so
        // report no ceiling: otherwise `adaptToThroughput` would claim a
        // change that never happened.
        ceilingKbps: () => (deps.applyBitrateCap ? (deps.bitrateCapKbps?.() ?? null) : null),
        apply: (kbps, generation) => applyBitrateCap(created, kbps, generation),
        lowerIntervalMs: deps.capRestartIntervalMs,
      }),
    };
    lanes.set(laneId, created);
    return created;
  };

  const sendRaw = (viewer: Viewer, data: Uint8Array | string): boolean => {
    try {
      viewer.socket.send(data);
      return true;
    } catch (error) {
      warn("apple.stream_send_failed", {
        laneId: viewer.laneId,
        error: error instanceof Error ? error.message : String(error),
      });
      dropViewer(viewer, 1011, "send failed");
      return false;
    }
  };

  const clearKeyframeRetryTimer = (stream: LaneStream): void => {
    if (stream.keyframeRetryTimer) {
      clearTimeout(stream.keyframeRetryTimer);
      stream.keyframeRetryTimer = null;
    }
  };

  const clearKeyframeRecovery = (stream: LaneStream): void => {
    stream.keyframeRecoveryAttempts = 0;
    stream.nextKeyframeAllowedAt = 0;
    clearKeyframeRetryTimer(stream);
  };

  const anyViewerNeedsKeyframe = (stream: LaneStream): boolean => {
    for (const candidate of stream.viewers) {
      if (!candidate.visible || candidate.closed) continue;
      if (candidate.pacer.wantsKeyframe || candidate.awaitingKeyframe) return true;
      // A viewer that is still behind would only drop the keyframe it asked for.
      if (candidate.keyframeWanted && !candidate.pacer.skipping) return true;
    }
    return false;
  };

  const nextKeyframeWaitMs = (stream: LaneStream, at: number): number => {
    const cooldownEnd = stream.lastKeyframeRequestAt > 0
      ? stream.lastKeyframeRequestAt + KEYFRAME_REQUEST_MIN_INTERVAL_MS
      : 0;
    return Math.max(0, Math.max(cooldownEnd, stream.nextKeyframeAllowedAt) - at);
  };

  const scheduleKeyframeRetry = (
    stream: LaneStream,
    upstreamAtRequest: AppleStreamUpstream,
    keyframeSeqAtRequest: number,
    delayMs: number,
  ): void => {
    clearKeyframeRetryTimer(stream);
    const timer = setTimeout(() => {
      if (stream.keyframeRetryTimer === timer) stream.keyframeRetryTimer = null;
      if (disposed || stream.upstream !== upstreamAtRequest) return;
      if (stream.keyframeSeq !== keyframeSeqAtRequest) return;
      if (!anyViewerNeedsKeyframe(stream)) {
        clearKeyframeRecovery(stream);
        return;
      }
      requestKeyframe(stream);
    }, delayMs);
    timer.unref?.();
    stream.keyframeRetryTimer = timer;
  };

  const scheduleKeyframeRecoveryRetry = (
    stream: LaneStream,
    upstreamAtProbe: AppleStreamUpstream,
    keyframeSeqAtProbe: number,
  ): void => {
    if (disposed || stream.upstream !== upstreamAtProbe) return;
    if (stream.keyframeSeq !== keyframeSeqAtProbe) return;
    if (!anyViewerNeedsKeyframe(stream)) {
      clearKeyframeRecovery(stream);
      return;
    }
    const maxIndex = KEYFRAME_RECOVERY_RETRY_DELAYS_MS.length - 1;
    const backoffMs = KEYFRAME_RECOVERY_RETRY_DELAYS_MS[Math.min(stream.keyframeRecoveryAttempts, maxIndex)]!;
    stream.keyframeRecoveryAttempts = Math.min(stream.keyframeRecoveryAttempts + 1, maxIndex);
    const at = now();
    const delayMs = Math.max(backoffMs, nextKeyframeWaitMs(stream, at));
    stream.nextKeyframeAllowedAt = Math.max(stream.nextKeyframeAllowedAt, at + delayMs);
    scheduleKeyframeRetry(stream, upstreamAtProbe, keyframeSeqAtProbe, delayMs);
  };

  const openKeyframeProbe = (
    stream: LaneStream,
    source: AppleStreamSource,
    upstreamAtRequest: AppleStreamUpstream,
    keyframeSeqAtProbe: number,
  ): void => {
    if (disposed || stream.upstream !== upstreamAtRequest || stream.keyframeSeq !== keyframeSeqAtProbe) return;
    if (stream.keyframeProbe) return;
    let probe: AppleStreamUpstream;
    try {
      probe = connect(source);
    } catch (error) {
      warn("apple.stream_keyframe_probe_failed", {
        laneId: stream.laneId,
        error: error instanceof Error ? error.message : String(error),
      });
      scheduleKeyframeRecoveryRetry(stream, upstreamAtRequest, keyframeSeqAtProbe);
      return;
    }
    stream.keyframeProbe = probe;
    const finish = (error?: Error): void => {
      clearTimeout(timer);
      if (error) {
        warn("apple.stream_keyframe_probe_failed", { laneId: stream.laneId, error: error.message });
      }
      if (stream.keyframeProbe !== probe) return;
      stream.keyframeProbe = null;
      try {
        probe.close();
      } catch {
        // Already ended.
      }
      // Keep recovery alive with bounded backoff if the probe ended, failed,
      // or timed out before an actual IDR arrived on `stream.upstream`.
      scheduleKeyframeRecoveryRetry(stream, upstreamAtRequest, keyframeSeqAtProbe);
    };
    const timer = setTimeout(() => finish(), KEYFRAME_ANSWER_TIMEOUT_MS);
    timer.unref?.();
    probe.onData(() => finish());
    probe.onEnd(finish);
    debug("apple.stream_keyframe_requested", { laneId: stream.laneId, mode: "probe" });
  };

  /**
   * Ask the helper for an immediate keyframe. Prefers the non-destructive
   * `deps.requestKeyframe` (`force-keyframe` NDJSON command) when supported,
   * falling back to a loopback probe for older helpers.
   */
  const requestKeyframe = (stream: LaneStream): void => {
    const source = stream.source;
    const upstreamAtRequest = stream.upstream;
    if (!source || !upstreamAtRequest || disposed) return;
    if (!anyViewerNeedsKeyframe(stream)) {
      clearKeyframeRecovery(stream);
      return;
    }
    if (stream.keyframeProbe) return;
    const at = now();
    const remainingMs = nextKeyframeWaitMs(stream, at);
    if (remainingMs > 0) {
      // A still simulator may never send another delta. Keep one wake-up
      // for a viewer waiting across the cooldown or retry backoff window.
      if (!stream.keyframeRetryTimer) {
        scheduleKeyframeRetry(stream, upstreamAtRequest, stream.keyframeSeq, remainingMs);
      }
      return;
    }
    const keyframeSeqAtProbe = stream.keyframeSeq;
    stream.lastKeyframeRequestAt = at;
    clearKeyframeRetryTimer(stream);
    if (deps.requestKeyframe) {
      debug("apple.stream_keyframe_requested", { laneId: stream.laneId, mode: "command" });
      // The answer is the keyframe itself, not the reply. Ask again when it
      // does not come, and less often each time.
      const attempts = stream.keyframeRecoveryAttempts;
      const lastDelayIndex = KEYFRAME_RECOVERY_RETRY_DELAYS_MS.length - 1;
      const answerMs = attempts === 0
        ? KEYFRAME_ANSWER_TIMEOUT_MS
        : KEYFRAME_RECOVERY_RETRY_DELAYS_MS[Math.min(attempts - 1, lastDelayIndex)]
          ?? KEYFRAME_RECOVERY_RETRY_DELAYS_MS[lastDelayIndex];
      stream.keyframeRecoveryAttempts = Math.min(attempts + 1, KEYFRAME_RECOVERY_RETRY_DELAYS_MS.length);
      stream.nextKeyframeAllowedAt = at + answerMs;
      scheduleKeyframeRetry(stream, upstreamAtRequest, keyframeSeqAtProbe, answerMs);
      const probeInstead = (): void => {
        if (stream.upstream !== upstreamAtRequest || stream.keyframeSeq !== keyframeSeqAtProbe) return;
        stream.keyframeRecoveryAttempts = attempts;
        stream.nextKeyframeAllowedAt = 0;
        openKeyframeProbe(stream, source, upstreamAtRequest, keyframeSeqAtProbe);
      };
      void Promise.resolve()
        .then(() => deps.requestKeyframe?.({ laneId: stream.laneId }))
        .then((result) => {
          const applied = result === true
            || (typeof result === "object" && result !== null && "applied" in result && result.applied === true);
          // Helper does not support `force-keyframe`: fall back to loopback probe.
          if (!applied) probeInstead();
        })
        .catch((error: unknown) => {
          warn("apple.stream_keyframe_command_failed", {
            laneId: stream.laneId,
            error: error instanceof Error ? error.message : String(error),
          });
          probeInstead();
        });
      return;
    }
    openKeyframeProbe(stream, source, upstreamAtRequest, keyframeSeqAtProbe);
  };

  /**
   * Re-cap the lane's running capture for pacing. Never while no upstream is
   * up: a cap sent to a capture the relay is closing could start a new one.
   */
  const applyBitrateCap = (stream: LaneStream, kbps: number, generation: number): void => {
    if (!deps.applyBitrateCap || !stream.upstream || disposed) {
      stream.bitrate.rejectApplied(generation);
      return;
    }
    const upstreamAtRequest = stream.upstream;
    debug("apple.stream_bitrate_adapted", { laneId: stream.laneId, bitrateKbps: kbps });

    const onSettled = (result: unknown): void => {
      if (disposed || stream.upstream !== upstreamAtRequest) return;
      const outcome = normalizeAppleStreamBitrateCapResult(result, kbps);
      if (outcome.status === "noop") {
        stream.bitrate.rejectApplied(generation);
        if (anyViewerNeedsKeyframe(stream)) requestKeyframe(stream);
        return;
      }
      if (outcome.status === "superseded") {
        stream.bitrate.reconcileApplied(generation, outcome.bitrateKbps);
        if (anyViewerNeedsKeyframe(stream)) requestKeyframe(stream);
        return;
      }
      stream.bitrate.confirmApplied(generation);
      if (outcome.status === "unchanged" && anyViewerNeedsKeyframe(stream)) {
        requestKeyframe(stream);
      }
    };

    const onFailed = (error: unknown): void => {
      warn("apple.stream_bitrate_adapt_failed", {
        laneId: stream.laneId,
        error: error instanceof Error ? error.message : String(error),
      });
      if (disposed || stream.upstream !== upstreamAtRequest) return;
      stream.bitrate.rejectApplied(generation);
      // A failed cap rebuild did not emit an IDR: fall back to a keyframe probe
      // if any viewer is still waiting to resume.
      if (anyViewerNeedsKeyframe(stream) || anyViewerSkipping(stream)) requestKeyframe(stream);
    };

    let result: unknown;
    try {
      result = deps.applyBitrateCap({ laneId: stream.laneId, bitrateKbps: kbps });
    } catch (error) {
      onFailed(error);
      return;
    }
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      void (result as PromiseLike<unknown>).then(onSettled, onFailed);
    } else {
      onSettled(result);
    }
  };

  /**
   * The paced viewers left and someone unpaced still watches: the lowered cap
   * was for a link that is gone. With nobody watching, `releaseIfIdle` lifts
   * the remote cap itself.
   */
  const restoreCapIfUnpaced = (stream: LaneStream): void => {
    const watching = [...stream.viewers].filter((viewer) => viewer.visible && !viewer.closed);
    if (watching.length === 0) return;
    if (watching.some((viewer) => viewer.pacer.acking)) return;
    stream.bitrate.restore();
  };

  const anyViewerSkipping = (stream: LaneStream): boolean => {
    for (const candidate of stream.viewers) {
      if (candidate.visible && !candidate.closed && candidate.pacer.skipping) return true;
    }
    return false;
  };

  const recoverSkippingViewer = (stream: LaneStream, viewer: Viewer): void => {
    // The stall measured what the link really carries. When the cap is well
    // above that, bring it down first, so the resume keyframe is not one that
    // stalls again.
    const capChanged = stream.bitrate.adaptToThroughput(viewer.pacer.estimatedKbps);
    const upstream = stream.upstream;
    const capBringsKeyframe = deps.capRestartIntervalMs != null || !deps.requestKeyframe;
    if (!capChanged || !capBringsKeyframe || !upstream) {
      requestKeyframe(stream);
      return;
    }
    if (stream.keyframeProbe || stream.keyframeRetryTimer) return;
    scheduleKeyframeRetry(
      stream,
      upstream,
      stream.keyframeSeq,
      Math.max(CAP_KEYFRAME_FALLBACK_MS, nextKeyframeWaitMs(stream, now())),
    );
  };

  /**
   * A viewer that does not ack says nothing when it catches up, and a still
   * simulator sends no next frame to notice it on. Read its send buffer until
   * it has drained.
   */
  const watchBacklog = (stream: LaneStream, viewer: Viewer): void => {
    if (viewer.backlogTimer || viewer.pacer.acking) return;
    viewer.backlogTimer = setTimeout(() => {
      viewer.backlogTimer = null;
      if (viewer.closed || !viewer.visible || !stream.upstream || !viewer.pacer.skipping) return;
      if (viewer.pacer.wantsKeyframe) recoverSkippingViewer(stream, viewer);
      else watchBacklog(stream, viewer);
    }, BACKLOG_POLL_MS);
    viewer.backlogTimer.unref?.();
  };

  /**
   * H.264-only viewers (web or legacy iOS) must never receive HEVC config or
   * access-unit records, including in-flight HEVC records while a downgrade to
   * H.264 is pending.
   */
  const viewerCanDecodeStream = (stream: LaneStream, viewer: Viewer): boolean => {
    if (viewer.preferredCodec === "hevc") return true;
    if (stream.downgradingToH264) return false;
    if (stream.configCodec === "hevc") return false;
    if (stream.configCodec === null && stream.activeCodec === "hevc") return false;
    return true;
  };

  const sendTo = (stream: LaneStream, viewer: Viewer, record: AppleStreamRecord): void => {
    if (viewer.closed || !viewer.visible) return;
    if (!viewerCanDecodeStream(stream, viewer)) return;
    if (record.type === VIDEO_RECORD_TYPE_ACCESS_UNIT) {
      if (viewer.awaitingKeyframe) {
        if (!record.keyframe) {
          requestKeyframe(stream);
          return;
        }
        viewer.awaitingKeyframe = false;
      }
      const admission = viewer.pacer.admit(record.keyframe);
      if (admission.stalled) {
        debug("apple.stream_viewer_skipping", {
          laneId: stream.laneId,
          estimatedKbps: viewer.pacer.estimatedKbps,
        });
        stream.bitrate.stalled(viewer.pacer.estimatedKbps);
      }
      if (!admission.send) {
        if (viewer.pacer.wantsKeyframe) recoverSkippingViewer(stream, viewer);
        else watchBacklog(stream, viewer);
        return;
      }
      if (admission.lagging && deps.softBitrateSteps !== false) {
        stream.bitrate.lagging(viewer.pacer.estimatedKbps);
      }
    }
    if (!sendRaw(viewer, record.bytes)) return;
    viewer.pacer.recordSent(record.bytes.byteLength);
    if (record.keyframe) viewer.keyframeWanted = false;
    // An acking viewer earns the cap back in `onAck`.
    if (!viewer.pacer.acking && !anyViewerSkipping(stream)) stream.bitrate.maybeRaise();
  };

  /** `{t:"keyframe"}`: the viewer's decoder lost the picture. */
  const onKeyframeAsked = (stream: LaneStream, viewer: Viewer): void => {
    const at = now();
    if (viewer.lastKeyframeAskAt != null && at - viewer.lastKeyframeAskAt < KEYFRAME_REQUEST_MIN_INTERVAL_MS) return;
    viewer.lastKeyframeAskAt = at;
    viewer.keyframeWanted = true;
    requestKeyframe(stream);
  };

  /** `{t:"ack",n}`: the viewer has received `n` records on this socket. */
  const onAck = (stream: LaneStream, viewer: Viewer, received: number): void => {
    if (viewer.closed || !viewer.visible) return;
    if (!viewer.pacer.ack(received)) return;
    // An idle simulator may send nothing for seconds, so a viewer that caught
    // up asks for its keyframe here rather than waiting on the next frame.
    if (viewer.pacer.wantsKeyframe) recoverSkippingViewer(stream, viewer);
    // Do not raise the lane's encoder cap while another visible viewer on the
    // same lane is still skipping behind a slower link.
    if (!anyViewerSkipping(stream)) stream.bitrate.maybeRaise();
    const stats = viewer.pacer.takeStats(stream.bitrate.kbps);
    if (stats) sendRaw(viewer, stats);
  };

  const onUpstreamChunk = (stream: LaneStream, chunk: Uint8Array): void => {
    let split: { records: AppleStreamRecord[]; rest: Uint8Array };
    try {
      split = splitAppleStreamRecords(concat(stream.buffer, chunk));
    } catch (error) {
      warn("apple.stream_framing_failed", {
        laneId: stream.laneId,
        error: error instanceof Error ? error.message : String(error),
      });
      closeUpstream(stream);
      for (const viewer of [...stream.viewers]) dropViewer(viewer, 1011, "stream framing failed");
      return;
    }
    stream.buffer = split.rest;
    for (const record of split.records) {
      if (record.type === VIDEO_RECORD_TYPE_CONFIG) {
        const parsedCodec = configRecordCodec(record);
        const prevConfigCodec = stream.configCodec;
        stream.configRecord = record;
        stream.configCodec = parsedCodec;
        if (parsedCodec && prevConfigCodec && parsedCodec !== prevConfigCodec) {
          stream.keyframeRecord = null;
        }
        if (parsedCodec === "h264") {
          stream.activeCodec = "h264";
        }
        if (stream.downgradingToH264 && parsedCodec !== "hevc") {
          stream.downgradingToH264 = false;
        }
      } else if (record.type === VIDEO_RECORD_TYPE_ACCESS_UNIT && record.keyframe) {
        if (!stream.downgradingToH264) {
          stream.keyframeRecord = record;
          stream.keyframeSeq += 1;
          clearKeyframeRecovery(stream);
        }
      }
      for (const viewer of [...stream.viewers]) sendTo(stream, viewer, record);
    }
  };

  const closeUpstream = (stream: LaneStream): void => {
    const upstream = stream.upstream;
    const probe = stream.keyframeProbe;
    stream.upstream = null;
    stream.keyframeProbe = null;
    stream.activeCodec = null;
    stream.configCodec = null;
    stream.downgradingToH264 = false;
    clearKeyframeRecovery(stream);
    stream.buffer = new Uint8Array(0);
    // The next upstream is a new capture, opened on its own keyframe: the old
    // start would only show a stale picture and cost an encoder rebuild.
    stream.configRecord = null;
    stream.keyframeRecord = null;
    // It also starts at the configured cap, so pacing starts over.
    stream.bitrate.forget();
    try {
      probe?.close();
    } catch {
      // Already ended.
    }
    if (!upstream) return;
    try {
      upstream.close();
    } catch {
      // Closing a body that already ended is not a failure.
    }
  };

  /** Read the pose for a new capture. The frames do not wait for it. */
  const readFirstPosture = (laneId: string): void => {
    const read = async (): Promise<void> => deps.readPosture?.({ laneId });
    void read().catch((error: unknown) => {
      // The watcher's next change still reaches the viewers.
      warn("apple.stream_relay.posture_read_failed", {
        laneId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };

  /**
   * Downgrade an active HEVC remote upstream to H.264 in place when an H.264-only
   * viewer (Web or legacy iOS) joins the lane. Drops cached HEVC config and
   * keyframe records, withholds in-flight HEVC records from H.264 viewers until
   * an H.264 config arrives, and disconnects H.264 viewers if downgrade fails.
   */
  const downgradeToH264IfNeeded = async (stream: LaneStream): Promise<void> => {
    if (disposed || !stream.upstream || stream.activeCodec !== "hevc" || desiredCodec(stream) === "hevc") return;
    // `apple.streamTicket` may have already switched the helper to H.264 before
    // this viewer's WebSocket attached; keep that fresh H.264 config so the
    // joining viewer does not block waiting for a config that will not resend.
    if (stream.configCodec === "h264" && stream.configRecord) {
      stream.activeCodec = "h264";
      stream.downgradingToH264 = false;
      return;
    }
    stream.activeCodec = "h264";
    stream.downgradingToH264 = true;
    stream.configRecord = null;
    stream.configCodec = null;
    stream.keyframeRecord = null;
    for (const candidate of stream.viewers) {
      if (!candidate.closed) candidate.awaitingKeyframe = true;
    }
    const maxEdge = desiredMaxLongEdge(stream);
    try {
      await deps.openSource({
        laneId: stream.laneId,
        preferredCodec: "h264",
        ...(maxEdge != null ? { maxLongEdge: maxEdge } : {}),
      });
      if (!disposed && stream.upstream && !stream.keyframeRecord) {
        requestKeyframe(stream);
      }
    } catch (error: unknown) {
      if (stream.upstream && stream.activeCodec === "h264") stream.activeCodec = "hevc";
      stream.downgradingToH264 = false;
      warn("apple.stream_codec_downgrade_failed", {
        laneId: stream.laneId,
        error: error instanceof Error ? error.message : String(error),
      });
      for (const candidate of [...stream.viewers]) {
        if (!candidate.closed && candidate.preferredCodec !== "hevc") {
          dropViewer(candidate, 1012, "codec downgrade failed");
        }
      }
    }
  };

  /**
   * Bring the upstream up for the first viewer that wants frames.
   *
   * Deliberately keyed on "wants frames" rather than "is attached": a viewer
   * that attached hidden (a backgrounded phone restoring its socket) must not
   * restart capture at the remote bitrate, because that would re-encode for
   * nobody and — when a local viewer is watching — visibly degrade their view.
   */
  const ensureUpstream = async (stream: LaneStream): Promise<void> => {
    if (disposed || stream.upstream || stream.opening) {
      if (stream.opening) await stream.opening;
      await downgradeToH264IfNeeded(stream);
      return;
    }
    const codec = desiredCodec(stream);
    const maxEdge = desiredMaxLongEdge(stream);
    const open = (async () => {
      const source = await deps.openSource({
        laneId: stream.laneId,
        ...(codec ? { preferredCodec: codec } : {}),
        ...(maxEdge != null ? { maxLongEdge: maxEdge } : {}),
      });
      if (disposed) return;
      if (!hasVisibleViewer(stream)) {
        // Everyone left while it opened, and their close went out before the
        // capture was up. A newer stream of the lane may read it by now.
        const current = lanes.get(stream.laneId);
        if (!current || !hasVisibleViewer(current)) closeSource(stream.laneId);
        return;
      }
      readFirstPosture(stream.laneId);
      stream.source = source;
      stream.activeCodec = codec;
      const upstream = connect(source);
      stream.upstream = upstream;
      upstream.onData((chunk) => onUpstreamChunk(stream, chunk));
      upstream.onEnd((error) => {
        if (stream.upstream !== upstream) return;
        stream.upstream = null;
        stream.activeCodec = null;
        stream.configCodec = null;
        stream.downgradingToH264 = false;
        stream.buffer = new Uint8Array(0);
        stream.configRecord = null;
        stream.keyframeRecord = null;
        if (error) {
          warn("apple.stream_upstream_ended", { laneId: stream.laneId, error: error.message });
        }
        for (const viewer of [...stream.viewers]) dropViewer(viewer, 1012, "stream ended");
      });
    })().catch((error: unknown) => {
      warn("apple.stream_open_failed", {
        laneId: stream.laneId,
        error: error instanceof Error ? error.message : String(error),
      });
      for (const viewer of [...stream.viewers]) dropViewer(viewer, 1011, "stream unavailable");
    }).finally(() => {
      stream.opening = null;
    });
    stream.opening = open;
    await open;
    await downgradeToH264IfNeeded(stream);
  };

  const closeSource = (laneId: string): void => {
    const close = async (): Promise<void> =>
      deps.closeSource({ laneId, localViewers: deps.hasLocalViewer?.(laneId) ?? false });
    void close().catch((error: unknown) => {
      warn("apple.stream_close_failed", {
        laneId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };

  /** Nobody remote wants frames any more: drop the body, maybe stop capture. */
  const releaseIfIdle = (stream: LaneStream): void => {
    if (hasVisibleViewer(stream)) return;
    closeUpstream(stream);
    if (stream.viewers.size === 0) lanes.delete(stream.laneId);
    closeSource(stream.laneId);
  };

  function dropViewer(viewer: Viewer, code: number, reason: string): void {
    if (viewer.closed) return;
    viewer.closed = true;
    viewer.visible = false;
    // First, whatever fails below: the finger comes up and the grant ends.
    liveInput.forget(viewer.viewerId);
    if (viewer.backlogTimer) clearTimeout(viewer.backlogTimer);
    const stream = lanes.get(viewer.laneId);
    stream?.viewers.delete(viewer);
    try {
      viewer.socket.close(code, reason);
    } catch {
      // Already closing.
    }
    if (!stream) return;
    if (!anyViewerNeedsKeyframe(stream)) clearKeyframeRecovery(stream);
    releaseIfIdle(stream);
    restoreCapIfUnpaced(stream);
  }

  /**
   * The cached config and keyframe at once, so a viewer that joins or comes
   * back has a picture, then no deltas until a fresh keyframe: the deltas
   * after the cached one reference frames it never saw. A viewer that opened
   * the lane finds nothing cached and reads the upstream from its start.
   */
  const primeViewer = (stream: LaneStream, viewer: Viewer): void => {
    // The pose first, so the first frame is drawn the right way up.
    const posture = postureNotes.get(stream.laneId);
    if (posture && !viewer.closed) {
      try {
        viewer.socket.send(posture);
      } catch {
        // The close handler drops it.
      }
    }
    if (!stream.configRecord && !stream.keyframeRecord) return;
    if (stream.configRecord) sendTo(stream, viewer, stream.configRecord);
    if (stream.keyframeRecord) sendTo(stream, viewer, stream.keyframeRecord);
    viewer.awaitingKeyframe = true;
    requestKeyframe(stream);
  };

  return {
    issue({
      laneId,
      codec = null,
      preferredCodec = null,
      maxLongEdge = null,
      width = null,
      height = null,
      pointWidth = null,
      pointHeight = null,
      peerId = null,
    }) {
      pruneTickets();
      const trimmed = laneId.trim();
      if (!trimmed) throw new Error("apple.streamTicket requires a laneId.");
      const ticket = randomBytes(24).toString("base64url");
      const token = randomBytes(32).toString("base64url");
      const viewerId = liveInput.register({ laneId: trimmed, peerId });
      const expiresAtMs = now() + APPLE_STREAM_TICKET_TTL_MS;
      const timer = setTimeout(() => expireTicket(pending), APPLE_STREAM_TICKET_TTL_MS);
      timer.unref?.();
      const pending: PendingTicket = {
        ticket,
        token,
        laneId: trimmed,
        codec,
        preferredCodec,
        maxLongEdge,
        width,
        height,
        viewerId,
        expiresAtMs,
        timer,
      };
      tickets.set(ticket, pending);
      const path = `${APPLE_STREAM_PATH_PREFIX}${ticket}`;
      const origin = deps.publicOrigin?.() ?? null;
      return {
        url: origin ? `${origin.replace(/\/+$/, "")}${path}?token=${token}` : null,
        path,
        token,
        ticket,
        codec,
        width,
        height,
        pointWidth,
        pointHeight,
        viewerId,
        expiresAt: new Date(expiresAtMs).toISOString(),
      };
    },

    hasTicket(ticket) {
      pruneTickets();
      return tickets.has(ticket);
    },

    resolveRemoteCodec(laneId, requestedCodec = null) {
      pruneTickets();
      const trimmed = laneId.trim();
      if (!trimmed || requestedCodec !== "hevc") return "h264";
      return hasNonHevcParticipant(trimmed) ? "h264" : "hevc";
    },

    ticketFromUrl(url) {
      if (typeof url !== "string" || !url.startsWith(APPLE_STREAM_PATH_PREFIX)) return null;
      const withoutQuery = url.split("?")[0] ?? "";
      const id = withoutQuery.slice(APPLE_STREAM_PATH_PREFIX.length);
      return /^[A-Za-z0-9_-]{8,128}$/.test(id) ? id : null;
    },

    async attach(socket, { ticket, token }) {
      pruneTickets();
      const pending = tickets.get(ticket);
      if (!pending || !token || !constantTimeEquals(pending.token, token)) {
        // A warning, not a debug line: the viewer only says "the stream pass
        // expired", and this line is the one place that says why.
        warn("apple.stream_ticket_rejected", {
          reason: !pending ? "unknown_or_used_ticket" : !token ? "missing_token" : "token_mismatch",
        });
        try {
          socket.close(4401, "invalid stream ticket");
        } catch {
          // already closing
        }
        return false;
      }
      // Single use: a replayed ticket must not resume someone else's view.
      tickets.delete(ticket);
      clearTimeout(pending.timer);
      const stream = laneStream(pending.laneId);
      const viewer: Viewer = {
        viewerId: pending.viewerId,
        socket,
        laneId: pending.laneId,
        preferredCodec: pending.preferredCodec === "hevc"
          ? "hevc"
          : pending.preferredCodec === "h264"
            ? "h264"
            : null,
        maxLongEdge: pending.maxLongEdge,
        visible: true,
        closed: false,
        pacer: createAppleStreamViewerPacer(now, () => {
          const bytes = socket.bufferedAmount;
          return typeof bytes === "number" && bytes > 0 ? bytes : 0;
        }),
        awaitingKeyframe: stream.upstream != null || stream.opening != null,
        keyframeWanted: false,
        lastKeyframeAskAt: null,
        backlogTimer: null,
      };
      stream.viewers.add(viewer);

      socket.on("message", (data: unknown, isBinary?: boolean) => {
        if (isBinary === true) return;
        const text = typeof data === "string"
          ? data
          : Buffer.isBuffer(data)
            ? data.toString("utf8")
            : data instanceof Uint8Array
              ? Buffer.from(data).toString("utf8")
              : null;
        if (!text || Buffer.byteLength(text) > MAX_VIEWER_MESSAGE_BYTES) return;
        let parsed: Record<string, unknown>;
        try {
          const value = JSON.parse(text) as unknown;
          if (!value || typeof value !== "object") return;
          parsed = value as Record<string, unknown>;
        } catch {
          return;
        }
        if (parsed.t === "touch" || parsed.t === "hinge") {
          // A viewer that is hidden shows no picture to touch.
          if (viewer.visible && !viewer.closed) liveInput.onMessage(viewer.viewerId, parsed);
          return;
        }
        if (parsed.t === "keyframe") {
          if (viewer.visible && !viewer.closed) onKeyframeAsked(stream, viewer);
          return;
        }
        if (parsed.t === "ack") {
          if (typeof parsed.n === "number") onAck(stream, viewer, parsed.n);
          return;
        }
        if (parsed.t === "hidden") {
          if (!viewer.visible) return;
          viewer.visible = false;
          liveInput.release(viewer.viewerId);
          if (!anyViewerNeedsKeyframe(stream)) clearKeyframeRecovery(stream);
          releaseIfIdle(stream);
          restoreCapIfUnpaced(stream);
          return;
        }
        if (parsed.t === "visible") {
          if (viewer.visible || viewer.closed) return;
          viewer.visible = true;
          // What was out while hidden says nothing about the link now.
          viewer.pacer.reset();
          viewer.keyframeWanted = false;
          void ensureUpstream(stream).then(() => primeViewer(stream, viewer));
        }
      });
      const onGone = (): void => dropViewer(viewer, 1000, "viewer closed");
      socket.on("close", onGone);
      socket.on("error", onGone);

      await ensureUpstream(stream);
      if (!viewer.closed) primeViewer(stream, viewer);
      return true;
    },

    notePosture(laneId, posture) {
      const key = laneId?.trim();
      if (!key || disposed) return;
      const note = appleStreamPostureNote(posture);
      // Not a foldable (another device now, or a rigid one): no pose to
      // replay, or a later viewer would draw it a Duo's way up.
      if (!note) {
        postureNotes.delete(key);
        return;
      }
      if (postureNotes.get(key) === note) return;
      postureNotes.set(key, note);
      const stream = lanes.get(key);
      if (!stream) return;
      for (const viewer of stream.viewers) {
        if (viewer.closed) continue;
        try {
          viewer.socket.send(note);
        } catch {
          // The close handler drops it.
        }
      }
    },

    liveInputAvailable() {
      return deps.onLiveTouch != null && deps.liveInputAllowed != null && (deps.supportsLiveInput?.() ?? true);
    },

    controlAllowed(args) {
      return deps.liveInputAllowed?.(args) === true;
    },

    grantControl(args) {
      pruneTickets();
      return liveInput.grant(args);
    },

    revokeControl(args) {
      return liveInput.revoke(args);
    },

    viewerCount(laneId) {
      if (laneId) return lanes.get(laneId)?.viewers.size ?? 0;
      let total = 0;
      for (const stream of lanes.values()) total += stream.viewers.size;
      return total;
    },

    visibleViewerCount(laneId) {
      const count = (stream: LaneStream): number =>
        [...stream.viewers].filter((viewer) => viewer.visible && !viewer.closed).length;
      if (laneId) {
        const stream = lanes.get(laneId);
        return stream ? count(stream) : 0;
      }
      let total = 0;
      for (const stream of lanes.values()) total += count(stream);
      return total;
    },

    pendingTicketCount() {
      pruneTickets();
      return tickets.size;
    },

    dispose() {
      disposed = true;
      liveInput.dispose();
      for (const pending of tickets.values()) clearTimeout(pending.timer);
      tickets.clear();
      postureNotes.clear();
      for (const stream of [...lanes.values()]) {
        closeUpstream(stream);
        for (const viewer of [...stream.viewers]) {
          viewer.closed = true;
          if (viewer.backlogTimer) clearTimeout(viewer.backlogTimer);
          try {
            viewer.socket.close(1001, "going away");
          } catch {
            // already closing
          }
        }
        stream.viewers.clear();
      }
      lanes.clear();
    },
  };
}
