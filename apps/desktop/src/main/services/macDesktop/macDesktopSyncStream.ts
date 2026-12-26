/**
 * The subscription fan-out that turns a lane's loopback H.264 stream into
 * sync-socket push notifications.
 *
 * The desktop reads its stream from a token-guarded loopback URL that no paired
 * phone or hosted web client can reach. This module opens that same loopback
 * reader in-process — one HTTP reader per subscription, which the stream server
 * already maps to its own upstream TCP connection and its own forced keyframe —
 * and re-publishes each framed record through the subscriber's sink.
 *
 * Ownership rides the existing stream-owner set: every subscription is passed
 * to `startStream` as an owner keyed by its `subscriptionId`, so a viewer that
 * unsubscribes (or whose sync socket closes) drops out exactly like a closing
 * chat, and the encoder stops when the last owner leaves.
 *
 * Backpressure is per subscription and adaptive to the shared sync socket:
 * - Video stops queueing deltas above `MAC_DESKTOP_SYNC_STREAM_PENDING_LIMIT_BYTES`
 *   (256 KiB ceiling — half of the sync host's 512 KiB chat-first threshold and
 *   far below its 4 MiB peer-backpressure cliff), and adapts tighter toward
 *   `MAC_DESKTOP_SYNC_STREAM_MIN_PENDING_LIMIT_BYTES` when the socket drains
 *   slowly or competes with control/chat traffic.
 * - Once backpressured, P-frames are dropped until the socket drains below the
 *   low-water resume threshold (`MAC_DESKTOP_SYNC_STREAM_RESUME_PENDING_BYTES`
 *   hysteresis) and a keyframe restarts the H.264 reference chain.
 * - Keyframes arriving while congested are NOT blindly piled onto the socket:
 *   only the newest keyframe is held (latest-keyframe-wins) and flushed once
 *   the queue drains while still fresh. If any delta after a deferred keyframe
 *   was dropped before flush, the deferred IDR still updates the picture while
 *   subsequent P-frames remain gated until the next unbroken keyframe.
 */

import {
  VIDEO_RECORD_FLAG_KEYFRAME,
  VIDEO_RECORD_TYPE_CONFIG,
} from "../../../shared/types/videoRecords";
import {
  MAC_DESKTOP_STREAM_SUBSCRIPTION_ID_TOO_LONG_CODE,
  MAC_DESKTOP_STREAM_SUBSCRIPTION_LIMIT_CODE,
  type MacDesktopEventPayload,
} from "../../../shared/types/macDesktop";
import type {
  SyncMacDesktopStreamEndedPayload,
  SyncMacDesktopStreamRecordPayload,
  SyncMacDesktopStreamSubscribeResult,
} from "../../../shared/types/sync";
import type { Logger } from "../logging/logger";
import { createVideoRecordSplitter, VideoRecordFramingError } from "../media/videoRecords";
import { MAC_DESKTOP_STREAM_OWNER_PARAM } from "./macDesktopStreamServer";
import {
  MAC_DESKTOP_SYNC_STREAM_ACK_RESUME_LAG_MS,
  createMacDesktopSyncStreamPacer,
  estimateMacDesktopRecordWireBytes,
  MAC_DESKTOP_SYNC_STREAM_DEFERRED_KEYFRAME_MAX_AGE_MS,
  MAC_DESKTOP_SYNC_STREAM_MIN_PENDING_LIMIT_BYTES,
  MAC_DESKTOP_SYNC_STREAM_PENDING_LIMIT_BYTES,
  MAC_DESKTOP_SYNC_STREAM_RESUME_PENDING_BYTES,
  MAC_DESKTOP_SYNC_STREAM_TARGET_QUEUE_MS,
  openLoopbackReader,
  type MacDesktopSyncStreamPacer,
  type MacDesktopSyncStreamReader,
} from "./macDesktopSyncStreamPacing";

export {
  MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MAX_BITRATE_KBPS,
  MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MAX_FPS,
  MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MIN_BITRATE_KBPS,
  MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MIN_FPS,
  MAC_DESKTOP_SYNC_STREAM_DEFERRED_KEYFRAME_MAX_AGE_MS,
  MAC_DESKTOP_SYNC_STREAM_MAX_QUEUE_WAIT_MS,
  MAC_DESKTOP_SYNC_STREAM_MIN_PENDING_LIMIT_BYTES,
  MAC_DESKTOP_SYNC_STREAM_PENDING_LIMIT_BYTES,
  MAC_DESKTOP_SYNC_STREAM_RESUME_PENDING_BYTES,
  MAC_DESKTOP_SYNC_STREAM_TARGET_QUEUE_MS,
  openLoopbackReader,
  type MacDesktopSyncStreamDeliveryMetrics,
  type MacDesktopSyncStreamReader,
} from "./macDesktopSyncStreamPacing";

/** Poll interval while a deferred keyframe or recovery probe waits for the socket to drain. */
const DEFERRED_KEYFRAME_POLL_MS = 50;
/** Minimum interval before retrying an unanswered keyframe request per subscription. */
const KEYFRAME_REQUEST_MIN_INTERVAL_MS = 1_000;
/** Minimum cooldown after a previously fulfilled keyframe request before requesting another. */
const KEYFRAME_REQUEST_FULFILLED_COOLDOWN_MS = 500;
/** Timeout before abandoning a fallback loopback keyframe probe. */
const KEYFRAME_PROBE_TIMEOUT_MS = 3_000;

/** The longest `subscriptionId` the fan-out accepts from a sync client. */
export const MAC_DESKTOP_SYNC_STREAM_MAX_SUBSCRIPTION_ID_LENGTH = 128;

/**
 * Live subscriptions one connection may hold on one lane. A viewer needs one;
 * the second is a reconnect that has not released the first yet. More than two
 * is a client bug, and each one costs its own upstream connection.
 */
export const MAC_DESKTOP_SYNC_STREAM_MAX_SUBSCRIPTIONS_PER_CONNECTION_LANE = 2;

/** How often a delivered record is allowed to count as stream activity. */
export const MAC_DESKTOP_SYNC_STREAM_ACTIVITY_THROTTLE_MS = 1_000;

/**
 * A refusal the sync client can branch on: the host sends `error.code` with
 * the command result, and both limits are client mistakes rather than failures.
 */
export class MacDesktopSyncStreamError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "MacDesktopSyncStreamError";
    this.code = code;
  }
}

/**
 * Where one subscriber's records go. `pendingBytes` is the transport's own
 * queue depth; the sink owns delivery, the fan-out only decides what is worth
 * sending.
 */
export type MacDesktopSyncStreamSink = {
  /** Identifies this subscriber's sync connection, for close-time cleanup. */
  connectionId: string;
  /**
   * False when the transport refused the record rather than queued it (the
   * sync host's `send` returns false at its 4 MiB backpressure gate). The
   * fan-out then treats the picture as broken and skips to the next keyframe,
   * the same as if `pendingBytes` had crossed the limit.
   */
  sendRecord(record: SyncMacDesktopStreamRecordPayload): boolean;
  sendEnded(ended: SyncMacDesktopStreamEndedPayload): void;
  pendingBytes(): number;
  /**
   * Optional peer-level fast O(1) registration for opt-in `macDesktop.streamAck`
   * frames arriving on this connection. Returns an unregister callback that
   * only clears the slot if this subscription's handler is still installed.
   */
  registerAckHandler?: (
    subscriptionId: string,
    handler: (ackId: number) => boolean,
  ) => () => void;
};

export type MacDesktopSyncStreamStarted = {
  url: string;
  width: number | null;
  height: number | null;
  codec: string | null;
};

export type MacDesktopSyncStreamSubscribeArgs = {
  laneId: string;
  subscriptionId: string;
  connectionId: string;
  viewerLabel?: string | null;
  /** Opt in to per-record `ackId` tagging and end-to-end `macDesktop.streamAck` pacing. */
  acknowledgements?: boolean;
  highRefresh?: boolean;
  sink?: MacDesktopSyncStreamSink;
};

export type MacDesktopSyncStreamDeps = {
  logger: Logger;
  /** Starts (or joins) the lane's stream and returns its loopback transport. */
  startStream: (args: { laneId: string; ownerId: string }) => Promise<MacDesktopSyncStreamStarted>;
  /** Drops one owner; stops the encoder when it was the lane's last. */
  releaseOwner: (ownerId: string) => Promise<void> | void;
  subscribeEvents?: (listener: (event: MacDesktopEventPayload) => void) => () => void;
  /**
   * Counts a live subscription as stream activity, so a passive viewer does
   * not fall to the idle rate after five quiet seconds. Wired to the stream
   * server's own `noteActivity`.
   */
  noteActivity?: (laneId: string) => void;
  /**
   * Adapts the lane's capture FPS and/or encoder bitrate cap when this sync
   * subscriber's socket is constrained, and restores uncapped rate on recovery
   * or unsubscribe. Optional so older/mock seats continue working unchanged.
   */
  setStreamRateCap?: (args: {
    laneId: string;
    ownerId: string;
    fps: number | null;
    bitrateKbps: number | null;
  }) => void;
  /**
   * Asks the lane's upstream encoder for an immediate IDR when a recovering
   * subscription has drained below its resume mark (so Linux 600-frame GOPs and
   * Windows 30-frame GOPs at low fps never stall for tens of seconds). Falls
   * back to a short-lived loopback probe reader when omitted.
   */
  requestKeyframe?: (laneId: string) => void;
  /** Same process clock as the physical driver RPC completion. */
  inputClock?: () => number;
  now?: () => number;
  /** Test seam for deferred keyframe drain checks. Defaults to unref'd `setTimeout`. */
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Optional ceiling override (defaults to `MAC_DESKTOP_SYNC_STREAM_PENDING_LIMIT_BYTES`). */
  pendingLimitBytes?: number;
  /** Optional hysteresis resume threshold override. */
  resumePendingBytes?: number;
  /** Test seam. Defaults to a loopback HTTP reader. */
  openReader?: (url: string) => MacDesktopSyncStreamReader;
};

type DeferredKeyframe = {
  payload: Buffer;
  receivedAtMs: number;
  /**
   * True once any P-frame after this keyframe has been dropped. The IDR itself
   * can still update a stale picture on the client, but subsequent deltas from
   * this GOP cannot decode against it so `droppingFrames` must remain latched.
   */
  chainBroken: boolean;
};

type Subscription = {
  /** The subscription's key: its connection and its client-chosen id. */
  key: string;
  subscriptionId: string;
  laneId: string;
  connectionId: string;
  viewerLabel: string | null;
  sink: MacDesktopSyncStreamSink;
  url: string;
  result: SyncMacDesktopStreamSubscribeResult;
  reader: MacDesktopSyncStreamReader | null;
  splitter: ReturnType<typeof createVideoRecordSplitter>;
  seq: number;
  startedAtMs: number;
  droppingFrames: boolean;
  deliveredFrames: number;
  droppedFrames: number;
  deferredKeyframe: DeferredKeyframe | null;
  pendingConfig: Buffer | null;
  deferredTimer: unknown;
  lastKeyframeRequestAtMs: number;
  keyframeRequestPending: boolean;
  keyframeProbe: MacDesktopSyncStreamReader | null;
  keyframeProbeTimer: unknown;
  acknowledgements: boolean;
  highRefresh: boolean;
  lagSinceMs: number | null;
  unregisterAckHandler: (() => void) | null;
  pacer: MacDesktopSyncStreamPacer;
  ended: boolean;
};

/**
 * A subscription id is the client's own name for its stream, so it is only
 * unique on the connection that chose it. Keying by both means one viewer can
 * never end, replace or release another viewer's stream by reusing its id.
 * The key is also the stream owner id, so two connections' owners never merge.
 */
export function macDesktopSubscriptionKey(connectionId: string, subscriptionId: string): string {
  return `${connectionId}\u0000${subscriptionId}`;
}

function appendStreamReaderOwner(rawUrl: string, ownerId: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.searchParams.set(MAC_DESKTOP_STREAM_OWNER_PARAM, ownerId);
    return parsed.toString();
  } catch { return rawUrl; }
}

export function createMacDesktopSyncStream(deps: MacDesktopSyncStreamDeps) {
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((callback: () => void, ms: number) => {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  });
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const pendingLimitBytes = Math.max(1, deps.pendingLimitBytes ?? MAC_DESKTOP_SYNC_STREAM_PENDING_LIMIT_BYTES);
  const minPendingLimitBytes = Math.min(pendingLimitBytes, MAC_DESKTOP_SYNC_STREAM_MIN_PENDING_LIMIT_BYTES);
  const resumePendingBytes = Math.min(
    pendingLimitBytes,
    Math.max(0, deps.resumePendingBytes ?? MAC_DESKTOP_SYNC_STREAM_RESUME_PENDING_BYTES),
  );
  const openReader = deps.openReader ?? openLoopbackReader;
  const subscriptions = new Map<string, Subscription>();
  /** Subscribe calls still inside `startStream`, keyed by subscription key. */
  type StartingSubscription = {
    connectionId: string;
    laneId: string;
    cancelled: boolean;
    result: Promise<SyncMacDesktopStreamSubscribeResult> | null;
  };
  const pending = new Map<string, StartingSubscription>();
  /** laneId → `now()` of the last activity note, for the 1s throttle. */
  const lastActivityNotedAtMs = new Map<string, number>();
  /** Monotonic positive id for opt-in `ackId` values (never reused across resubscribes). */
  let nextAckId = 1;
  let disposed = false;

  function connectionSubscriptionCount(connectionId: string): number {
    let count = 0;
    for (const candidate of subscriptions.values()) {
      if (!candidate.ended && candidate.connectionId === connectionId) count += 1;
    }
    return Math.max(1, count);
  }

  function cancelDeferredTimer(subscription: Subscription): void {
    if (subscription.deferredTimer == null) return;
    clearTimer(subscription.deferredTimer);
    subscription.deferredTimer = null;
  }

  function closeKeyframeProbe(subscription: Subscription): void {
    if (subscription.keyframeProbeTimer != null) {
      clearTimer(subscription.keyframeProbeTimer);
      subscription.keyframeProbeTimer = null;
    }
    const probe = subscription.keyframeProbe;
    if (!probe) return;
    subscription.keyframeProbe = null;
    try {
      probe.close();
    } catch {
      // Already closed.
    }
  }

  function requestKeyframe(subscription: Subscription, nowMs: number): void {
    if (subscription.ended || disposed) return;
    const minIntervalMs = subscription.keyframeRequestPending
      ? KEYFRAME_REQUEST_MIN_INTERVAL_MS
      : KEYFRAME_REQUEST_FULFILLED_COOLDOWN_MS;
    if (nowMs - subscription.lastKeyframeRequestAtMs < minIntervalMs) return;
    subscription.lastKeyframeRequestAtMs = nowMs;
    subscription.keyframeRequestPending = true;
    subscription.pacer.noteKeyframeRequested(nowMs);
    if (deps.requestKeyframe) {
      try {
        deps.requestKeyframe(subscription.laneId);
      } catch (error) {
        deps.logger.debug("mac_desktop.sync_stream_keyframe_request_failed", {
          subscriptionId: subscription.subscriptionId,
          laneId: subscription.laneId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }
    if (subscription.keyframeProbe) return;
    let probe: MacDesktopSyncStreamReader;
    try {
      probe = openReader(subscription.url);
    } catch {
      return;
    }
    // Guard against singleton fake readers in unit tests so probing never closes
    // the primary subscription reader.
    if (probe === subscription.reader) return;
    subscription.keyframeProbe = probe;
    const finish = (): void => {
      if (subscription.keyframeProbe !== probe) return;
      closeKeyframeProbe(subscription);
    };
    subscription.keyframeProbeTimer = setTimer(finish, KEYFRAME_PROBE_TIMEOUT_MS);
    probe.onChunk(finish);
    probe.onEnd(finish);
    probe.onError(finish);
  }

  function pollRecovery(subscription: Subscription, nowMs: number): void {
    if (subscription.ended || disposed) return;
    if (subscription.deferredKeyframe) {
      flushDeferredKeyframe(subscription, nowMs);
      if (subscription.ended || !subscription.droppingFrames) return;
    }
    if (!subscription.droppingFrames) return;
    const socketPending = subscription.sink.pendingBytes();
    subscription.pacer.observePending(socketPending, nowMs);
    const sharedWithSibling = connectionSubscriptionCount(subscription.connectionId) > 1;
    const drained = subscription.pacer.isDrainedForRecovery(socketPending, sharedWithSibling, nowMs);
    if (drained && !subscription.deferredKeyframe) {
      requestKeyframe(subscription, nowMs);
    }
    scheduleDeferredPoll(subscription);
  }

  function acknowledgeSubscription(subscription: Subscription, ackId: number): boolean {
    if (subscription.ended || disposed || !subscription.acknowledgements) return false;
    const nowMs = now();
    const socketPending = subscription.sink.pendingBytes();
    if (!subscription.pacer.acknowledge(ackId, socketPending, nowMs)) return false;
    // On an interactive stream, reduce encoder load before the hard
    // drop threshold breaks the frame chain. Measure only excess delay
    // still queued *after* an ACK, so neither distance nor one late frame
    // is enough to lower quality. The pacer limits rate changes.
    const recovering = subscription.deferredKeyframe || subscription.droppingFrames;
    if (subscription.highRefresh && !recovering
        && !subscription.pacer.isWithinKeyframeDrain(nowMs)
        && subscription.pacer.ackLagMs(nowMs) > MAC_DESKTOP_SYNC_STREAM_ACK_RESUME_LAG_MS) {
      subscription.lagSinceMs ??= nowMs;
      if (nowMs - subscription.lagSinceMs >= MAC_DESKTOP_SYNC_STREAM_ACK_RESUME_LAG_MS) {
        subscription.pacer.onCongestion(nowMs);
      }
      return true;
    }
    subscription.lagSinceMs = null;
    if (recovering) {
      pollRecovery(subscription, nowMs);
    } else {
      subscription.pacer.maybeRaise(socketPending, false, false, nowMs);
    }
    return true;
  }

  function scheduleDeferredPoll(subscription: Subscription): void {
    if (subscription.deferredTimer != null || subscription.ended || disposed) return;
    subscription.deferredTimer = setTimer(() => {
      subscription.deferredTimer = null;
      pollRecovery(subscription, now());
    }, DEFERRED_KEYFRAME_POLL_MS);
  }

  function discardDeferredKeyframe(subscription: Subscription, nowMs: number): void {
    if (!subscription.deferredKeyframe) return;
    subscription.deferredKeyframe = null;
    if (!subscription.droppingFrames) cancelDeferredTimer(subscription);
    subscription.droppedFrames += 1;
    subscription.seq += 1;
    subscription.pacer.noteFrameDropped(nowMs);
  }

  function holdDeferredKeyframe(subscription: Subscription, payload: Buffer, nowMs: number): void {
    // Latest-keyframe-wins: replace any older deferred keyframe and count it
    // as dropped so the sequence gap remains visible to the client's gate.
    if (subscription.deferredKeyframe) {
      subscription.droppedFrames += 1;
      subscription.seq += 1;
      subscription.pacer.noteFrameDropped(nowMs);
    }
    subscription.droppingFrames = true;
    // Copy out of the splitter's buffer so a deferred keyframe never pins a
    // larger incoming chunk slab.
    subscription.deferredKeyframe = {
      payload: Buffer.from(payload),
      receivedAtMs: nowMs,
      chainBroken: false,
    };
    subscription.pacer.noteKeyframeDeferred(nowMs);
    scheduleDeferredPoll(subscription);
  }

  function flushDeferredKeyframe(subscription: Subscription, nowMs: number): void {
    const deferred = subscription.deferredKeyframe;
    if (!deferred || subscription.ended) return;
    // Discard stale deferred keyframes once the viewer already has a picture:
    // sending a stale IDR right before the next fresh one only clogs a slow link.
    if (
      subscription.deliveredFrames > 0
      && nowMs - deferred.receivedAtMs > MAC_DESKTOP_SYNC_STREAM_DEFERRED_KEYFRAME_MAX_AGE_MS
    ) {
      discardDeferredKeyframe(subscription, nowMs);
      // After discarding a stale IDR while still dropping, request a fresh IDR
      // as soon as the socket has drained instead of waiting out a long GOP.
      if (subscription.droppingFrames) scheduleDeferredPoll(subscription);
      return;
    }
    const socketPending = subscription.sink.pendingBytes();
    subscription.pacer.observePending(socketPending, nowMs);
    const wireBytes = estimateMacDesktopRecordWireBytes(deferred.payload.byteLength);
    const sharedWithSibling = connectionSubscriptionCount(subscription.connectionId) > 1;
    const canFlush = subscription.pacer.canSendKeyframe(socketPending, wireBytes, true, sharedWithSibling, nowMs);
    if (!canFlush) {
      scheduleDeferredPoll(subscription);
      return;
    }
    subscription.deferredKeyframe = null;
    cancelDeferredTimer(subscription);
    const delivered = pushRecord(subscription, "frame", true, deferred.payload);
    if (!delivered) {
      if (!subscription.ended) scheduleDeferredPoll(subscription);
      return;
    }
    if (subscription.ended) return;
    // Only clear `droppingFrames` if no delta following this keyframe was
    // dropped while it waited; otherwise the IDR refreshes the picture while
    // orphaned deltas from this GOP continue to be dropped until the next IDR.
    if (!deferred.chainBroken) {
      subscription.droppingFrames = false;
      subscription.keyframeRequestPending = false;
      closeKeyframeProbe(subscription);
    } else {
      scheduleDeferredPoll(subscription);
    }
  }

  /**
   * A live viewer is doing something: it is watching. Without this the stream
   * server's idle timer only hears about input paths, so a phone or browser
   * watching a lane the agent is not touching drops to the idle rate after
   * five seconds. Delivered records call it throttled to once per second;
   * subscribing calls it immediately because the forced keyframe that answers
   * a subscribe may not arrive for a moment.
   */
  function noteActivity(laneId: string, force = false): void {
    const note = deps.noteActivity;
    if (!note) return;
    const nowMs = now();
    if (!force) {
      const last = lastActivityNotedAtMs.get(laneId);
      if (last !== undefined && nowMs - last < MAC_DESKTOP_SYNC_STREAM_ACTIVITY_THROTTLE_MS) return;
    }
    lastActivityNotedAtMs.set(laneId, nowMs);
    note(laneId);
  }

  /** Live and in-flight subscriptions this connection holds on this lane. */
  function connectionLaneSubscriptionCount(connectionId: string, laneId: string): number {
    let count = 0;
    for (const subscription of subscriptions.values()) {
      if (subscription.connectionId === connectionId && subscription.laneId === laneId) count += 1;
    }
    for (const entry of pending.values()) {
      if (entry.connectionId === connectionId && entry.laneId === laneId) count += 1;
    }
    return count;
  }

  const eventUnsubscribe = deps.subscribeEvents?.((event) => {
    if (event.type === "display-destroyed") {
      endLaneSubscriptions(event.laneId, "display_destroyed", undefined);
      return;
    }
    if (event.type === "stream-stopped") {
      endLaneSubscriptions(event.status.laneId, "stopped", undefined);
      return;
    }
    if (event.type === "stream-error") {
      endLaneSubscriptions(event.status.laneId, "error", event.status.lastError ?? "The desktop stream failed.");
    }
  }) ?? null;

  function releaseOwner(ownerId: string): void {
    try {
      const result = deps.releaseOwner(ownerId);
      if (result && typeof (result as Promise<void>).then === "function") {
        void (result as Promise<void>).catch((error) => {
          deps.logger.debug("mac_desktop.sync_stream_release_failed", {
            subscriptionId: ownerId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    } catch (error) {
      deps.logger.debug("mac_desktop.sync_stream_release_failed", {
        subscriptionId: ownerId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function endLaneSubscriptions(
    laneId: string,
    reason: SyncMacDesktopStreamEndedPayload["reason"],
    message: string | undefined,
  ): void {
    for (const subscription of [...subscriptions.values()]) {
      if (subscription.laneId !== laneId) continue;
      endSubscription(subscription, reason, message, { notify: true });
    }
  }

  function endSubscription(
    subscription: Subscription,
    reason: SyncMacDesktopStreamEndedPayload["reason"],
    message: string | undefined,
    options: { notify: boolean },
  ): void {
    if (subscription.ended) return;
    subscription.ended = true;
    // Remove before releasing: releaseOwner can stop the stream, which closes
    // our reader and would re-enter this path.
    subscriptions.delete(subscription.key);
    subscription.unregisterAckHandler?.();
    subscription.unregisterAckHandler = null;
    cancelDeferredTimer(subscription);
    closeKeyframeProbe(subscription);
    subscription.deferredKeyframe = null;
    subscription.pacer.clearRateCap();
    subscription.reader?.close();
    subscription.reader = null;
    if (options.notify) {
      try {
        subscription.sink.sendEnded({
          subscriptionId: subscription.subscriptionId,
          reason,
          ...(message ? { message } : {}),
        });
      } catch (error) {
        deps.logger.debug("mac_desktop.sync_stream_ended_send_failed", {
          subscriptionId: subscription.subscriptionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    releaseOwner(subscription.key);
    deps.logger.debug("mac_desktop.sync_stream_ended", {
      subscriptionId: subscription.subscriptionId,
      laneId: subscription.laneId,
      reason,
      droppedFrames: subscription.droppedFrames,
    });
  }

  function resetReader(subscription: Subscription): void {
    if (subscription.ended) return;
    discardDeferredKeyframe(subscription, now());
    cancelDeferredTimer(subscription);
    closeKeyframeProbe(subscription);
    subscription.pendingConfig = null;
    subscription.droppingFrames = false;
    subscription.keyframeRequestPending = false;
    subscription.lagSinceMs = null;
    subscription.splitter = createVideoRecordSplitter();
  }

  function handleChunk(subscription: Subscription, chunk: Buffer): void {
    if (subscription.ended) return;
    let records;
    try {
      records = subscription.splitter.push(chunk);
    } catch (error) {
      const message = error instanceof VideoRecordFramingError
        ? error.message
        : error instanceof Error
          ? error.message
          : String(error);
      endSubscription(subscription, "error", message, { notify: true });
      return;
    }
    for (const record of records) {
      if (subscription.ended) return;
      if (record.type === VIDEO_RECORD_TYPE_CONFIG) {
        // Any deferred keyframe belongs to the prior decoder config.
        discardDeferredKeyframe(subscription, now());
        // A config always goes: it is small, and it is what lets a client that
        // joined mid-stream configure a decoder at all.
        subscription.pendingConfig = pushRecord(subscription, "config", false, record.payload)
          ? null : Buffer.from(record.payload);
        continue;
      }
      const keyframe = (record.flags & VIDEO_RECORD_FLAG_KEYFRAME) !== 0;
      const nowMs = now();
      if (subscription.deferredKeyframe) {
        if (keyframe) {
          // A newer keyframe supersedes any deferred one.
          discardDeferredKeyframe(subscription, nowMs);
        } else {
          flushDeferredKeyframe(subscription, nowMs);
          if (subscription.ended) return;
        }
      }
      const socketPending = subscription.sink.pendingBytes();
      subscription.pacer.observePending(socketPending, nowMs);
      const wireBytes = estimateMacDesktopRecordWireBytes(record.payload.byteLength);
      subscription.pacer.noteFrameReceived(keyframe, wireBytes, nowMs);
      const sharedWithSibling = connectionSubscriptionCount(subscription.connectionId) > 1;

      if (!keyframe) {
        const alreadyDropping = subscription.droppingFrames;
        const admitted = !alreadyDropping
          && subscription.pacer.canAdmitDelta(socketPending, wireBytes, nowMs);
        if (!admitted) {
          subscription.droppingFrames = true;
          if (subscription.deferredKeyframe) {
            subscription.deferredKeyframe.chainBroken = true;
          }
          subscription.droppedFrames += 1;
          // `seq` counts source records, sent or not: a gap tells the client
          // frames were dropped, so it can hold P-frames until the keyframe.
          subscription.seq += 1;
          subscription.pacer.noteFrameDropped(nowMs);
          const drained = subscription.pacer.isDrainedForRecovery(socketPending, sharedWithSibling, nowMs);
          // Only penalize the encoder on fresh drops or active backlog — never
          // while already drained and simply waiting for a requested IDR.
          if (!alreadyDropping || !drained) {
            subscription.pacer.onCongestion(nowMs);
          }
          if (!subscription.deferredKeyframe) {
            if (drained) {
              requestKeyframe(subscription, nowMs);
            }
            scheduleDeferredPoll(subscription);
          }
          continue;
        }
        if (subscription.pacer.isSocketStalled(socketPending)) {
          subscription.pacer.onCongestion(nowMs);
        } else {
          subscription.pacer.maybeRaise(
            socketPending,
            subscription.deferredKeyframe !== null,
            subscription.droppingFrames,
            nowMs,
          );
        }
        pushRecord(subscription, "frame", false, record.payload);
        continue;
      }

      const canSendKeyframeNow = subscription.pacer.canSendKeyframe(
        socketPending,
        wireBytes,
        subscription.droppingFrames,
        sharedWithSibling,
        nowMs,
      );
      if (!canSendKeyframeNow) {
        holdDeferredKeyframe(subscription, record.payload, nowMs);
        subscription.pacer.onCongestion(nowMs);
        continue;
      }
      // Resuming at a keyframe is the only safe way back from dropped frames.
      const delivered = pushRecord(subscription, "frame", true, record.payload);
      if (delivered) {
        subscription.droppingFrames = false;
        subscription.keyframeRequestPending = false;
        cancelDeferredTimer(subscription);
        closeKeyframeProbe(subscription);
        if (subscription.pacer.shouldAdaptAfterKeyframe(wireBytes, nowMs)) {
          // Even when the IDR fit an empty socket, an IDR whose own wire time
          // exceeds the target queue budget indicates a link slower than the
          // current encoder settings — adapt proactively before the next GOP.
          subscription.pacer.onCongestion(nowMs);
        } else {
          subscription.pacer.maybeRaise(
            socketPending,
            subscription.deferredKeyframe !== null,
            subscription.droppingFrames,
            nowMs,
          );
        }
      }
    }
  }

  function pushRecord(
    subscription: Subscription,
    kind: "config" | "frame",
    keyframe: boolean,
    payload: Buffer,
  ): boolean {
    // A refused config cannot be recovered by an IDR alone. Retry it first
    // even when a deferred keyframe is flushed by an acknowledgement.
    if (kind === "frame" && keyframe && subscription.pendingConfig) {
      if (!pushRecord(subscription, "config", false, subscription.pendingConfig) || subscription.ended) return false;
      subscription.pendingConfig = null;
    }
    const sentAtMs = now();
    const ackId = subscription.acknowledgements ? nextAckId++ : undefined;
    const record: SyncMacDesktopStreamRecordPayload = {
      subscriptionId: subscription.subscriptionId,
      seq: subscription.seq,
      ...(ackId !== undefined ? { ackId } : {}),
      kind,
      keyframe,
      timestampUs: Math.max(0, Math.round((sentAtMs - subscription.startedAtMs) * 1000)),
      ...(kind === "frame" && deps.inputClock ? { hostSentMs: deps.inputClock() } : {}),
      data: payload.toString("base64"),
    };
    subscription.seq += 1;
    let delivered = true;
    try {
      // The sync host's `send` returns false at its 4 MiB backpressure gate
      // instead of throwing. A refused record is lost but its `seq` is spent,
      // so the next delivered record carries the gap; the flag makes sure the
      // first one after that is a keyframe.
      delivered = subscription.sink.sendRecord(record) !== false;
    } catch (error) {
      // A throwing sink is a dead transport. End without notifying it.
      endSubscription(subscription, "error", error instanceof Error ? error.message : String(error), { notify: false });
      return false;
    }
    if (!delivered) {
      subscription.droppingFrames = true;
      subscription.droppedFrames += 1;
      subscription.pacer.noteFrameDropped(sentAtMs);
      scheduleDeferredPoll(subscription);
      return false;
    }
    const wireBytes = estimateMacDesktopRecordWireBytes(payload.byteLength);
    if (ackId !== undefined) {
      subscription.pacer.recordAckedSend(ackId, wireBytes, sentAtMs);
    }
    if (kind === "frame") {
      subscription.deliveredFrames += 1;
      subscription.pacer.noteFrameSent(keyframe, sentAtMs);
      if (keyframe) {
        subscription.pacer.noteKeyframeSent(wireBytes, sentAtMs, ackId);
      }
    }
    subscription.pacer.notePostSend(subscription.sink.pendingBytes(), sentAtMs);
    noteActivity(subscription.laneId);
    return true;
  }

  async function openSubscription(
    key: string,
    args: MacDesktopSyncStreamSubscribeArgs & { sink: MacDesktopSyncStreamSink },
    opening: StartingSubscription,
  ): Promise<SyncMacDesktopStreamSubscribeResult> {
    const { laneId, subscriptionId, sink } = args;
    let started: MacDesktopSyncStreamStarted;
    try {
      started = await deps.startStream({ laneId, ownerId: key });
    } finally {
      pending.delete(key);
    }
    const result: SyncMacDesktopStreamSubscribeResult = {
      ok: true,
      width: started.width,
      height: started.height,
      codec: started.codec,
    };
    // `startStream` is async; an unsubscribe or a socket close can land while
    // it was in flight. The owner was registered either way, so it still has
    // to be released.
    if (disposed || opening.cancelled) {
      releaseOwner(key);
      return result;
    }
    noteActivity(laneId, true);
    const acknowledgements = args.acknowledgements === true;
    const readerUrl = appendStreamReaderOwner(started.url, key);
    const subscription: Subscription = {
      key,
      subscriptionId,
      laneId,
      connectionId: args.connectionId,
      viewerLabel: args.viewerLabel?.trim() || null,
      sink,
      url: readerUrl,
      result,
      reader: null,
      splitter: createVideoRecordSplitter(),
      seq: 0,
      startedAtMs: now(),
      droppingFrames: false,
      deliveredFrames: 0,
      droppedFrames: 0,
      deferredKeyframe: null,
      pendingConfig: null,
      deferredTimer: null,
      lastKeyframeRequestAtMs: -KEYFRAME_REQUEST_MIN_INTERVAL_MS,
      keyframeRequestPending: false,
      keyframeProbe: null,
      keyframeProbeTimer: null,
      acknowledgements,
      highRefresh: args.highRefresh === true,
      lagSinceMs: null,
      unregisterAckHandler: null,
      pacer: createMacDesktopSyncStreamPacer({
        pendingLimitBytes,
        minPendingLimitBytes,
        resumePendingBytes,
        targetQueueMs: MAC_DESKTOP_SYNC_STREAM_TARGET_QUEUE_MS,
        acknowledgements,
        highRefresh: args.highRefresh,
        onTiming: (metrics) => deps.logger.info("mac_desktop.stream_delivery", metrics),
        siblingCount: () => connectionSubscriptionCount(args.connectionId),
        ...(deps.setStreamRateCap
          ? {
              onRateCap: ({ fps, bitrateKbps }) => {
                try {
                  deps.setStreamRateCap!({ laneId, ownerId: key, fps, bitrateKbps });
                } catch (error) {
                  deps.logger.debug("mac_desktop.sync_stream_rate_cap_failed", {
                    subscriptionId,
                    laneId,
                    error: error instanceof Error ? error.message : String(error),
                  });
                }
              },
            }
          : {}),
      }),
      ended: false,
    };
    subscriptions.set(key, subscription);
    try {
      if (acknowledgements && sink.registerAckHandler) {
        subscription.unregisterAckHandler = sink.registerAckHandler(subscriptionId, (ackId) => acknowledgeSubscription(subscription, ackId));
      }
      const reader = openReader(readerUrl);
      subscription.reader = reader;
      reader.onReset?.(() => resetReader(subscription));
      reader.onChunk((chunk) => handleChunk(subscription, chunk));
      reader.onEnd(() => endSubscription(subscription, "stopped", undefined, { notify: true }));
      reader.onError((message) => endSubscription(subscription, "error", message, { notify: true }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      endSubscription(subscription, "error", message, { notify: false });
      throw error instanceof Error ? error : new Error(message);
    }
    deps.logger.debug("mac_desktop.sync_stream_subscribed", {
      subscriptionId,
      laneId,
      connectionId: args.connectionId,
      viewerLabel: subscription.viewerLabel,
    });
    return result;
  }

  return {
    /**
     * Starts a subscription. Idempotent per `subscriptionId`: a client that
     * retries after a lost reply gets the live subscription back rather than a
     * second reader on the same lane.
     */
    async subscribe(args: MacDesktopSyncStreamSubscribeArgs): Promise<SyncMacDesktopStreamSubscribeResult> {
      if (disposed) throw new Error("The lane screen sync stream has been disposed.");
      const laneId = args.laneId?.trim();
      const subscriptionId = args.subscriptionId?.trim();
      if (!laneId) throw new Error("macDesktop.streamSubscribe requires laneId.");
      if (!subscriptionId) throw new Error("macDesktop.streamSubscribe requires subscriptionId.");
      if (subscriptionId.length > MAC_DESKTOP_SYNC_STREAM_MAX_SUBSCRIPTION_ID_LENGTH) {
        throw new MacDesktopSyncStreamError(
          MAC_DESKTOP_STREAM_SUBSCRIPTION_ID_TOO_LONG_CODE,
          `macDesktop.streamSubscribe subscriptionId is limited to `
            + `${MAC_DESKTOP_SYNC_STREAM_MAX_SUBSCRIPTION_ID_LENGTH} characters.`,
        );
      }
      const key = macDesktopSubscriptionKey(args.connectionId, subscriptionId);
      // A retry can arrive before the first reader even opens. Share the
      // entire start (including reader errors) so only one owner is created.
      const inProgress = pending.get(key);
      const existing = subscriptions.get(key) ?? inProgress;
      if (existing) {
        if (existing.laneId !== laneId || inProgress?.cancelled || !existing.result) {
          throw new Error("This desktop subscription ID is already in use.");
        }
        return existing.result;
      }
      if (
        connectionLaneSubscriptionCount(args.connectionId, laneId)
        >= MAC_DESKTOP_SYNC_STREAM_MAX_SUBSCRIPTIONS_PER_CONNECTION_LANE
      ) {
        throw new MacDesktopSyncStreamError(
          MAC_DESKTOP_STREAM_SUBSCRIPTION_LIMIT_CODE,
          `macDesktop.streamSubscribe allows `
            + `${MAC_DESKTOP_SYNC_STREAM_MAX_SUBSCRIPTIONS_PER_CONNECTION_LANE} live subscriptions `
            + "per connection per lane.",
        );
      }
      const sink = args.sink;
      if (!sink) throw new Error("macDesktop.streamSubscribe requires a live sync connection.");
      const opening: StartingSubscription = { connectionId: args.connectionId, laneId, cancelled: false, result: null };
      pending.set(key, opening);
      opening.result = openSubscription(key, { ...args, laneId, subscriptionId, sink }, opening);
      return opening.result;
    },

    /**
     * Ends one of this connection's subscriptions. Safe for an id this
     * process never had — the unsubscribe may race the connection that owned
     * it — and a no-op for another connection's id: without the connection
     * that subscribed there is nothing this caller may end.
     */
    unsubscribe(subscriptionId: string, connectionId?: string | null): { ok: boolean } {
      const id = subscriptionId?.trim();
      if (!id || !connectionId) return { ok: true };
      const key = macDesktopSubscriptionKey(connectionId, id);
      const subscription = subscriptions.get(key);
      if (subscription) {
        endSubscription(subscription, "unsubscribed", undefined, { notify: true });
        return { ok: true };
      }
      // Still inside `startStream`: mark it so the owner is released when the
      // transport comes back.
      const opening = pending.get(key);
      if (opening) opening.cancelled = true;
      return { ok: true };
    },

    /**
     * Records a client acknowledgement for an opted-in subscription. Validates
     * peer (`connectionId`), `subscriptionId`, opt-in state, and issued `ackId`.
     */
    acknowledge(args: { connectionId: string; subscriptionId: string; ackId: number }): boolean {
      const id = args.subscriptionId?.trim();
      if (!id || !args.connectionId) return false;
      const subscription = subscriptions.get(macDesktopSubscriptionKey(args.connectionId, id));
      if (!subscription) return false;
      return acknowledgeSubscription(subscription, args.ackId);
    },

    /** Every subscription this sync connection owns is gone. */
    releaseConnection(connectionId: string): void {
      for (const owner of pending.values()) {
        if (owner.connectionId !== connectionId) continue;
        owner.cancelled = true;
      }
      for (const subscription of [...subscriptions.values()]) {
        if (subscription.connectionId !== connectionId) continue;
        endSubscription(subscription, "connection_closed", undefined, { notify: false });
      }
    },

    /** Test seam: how many subscriptions are live. */
    subscriptionCount(): number {
      return subscriptions.size;
    },

    /** Test seam: how many frames one subscription has dropped. */
    droppedFrameCount(subscriptionId: string): number {
      for (const subscription of subscriptions.values()) {
        if (subscription.subscriptionId === subscriptionId) return subscription.droppedFrames;
      }
      return 0;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const subscription of [...subscriptions.values()]) {
        endSubscription(subscription, "stopped", undefined, { notify: false });
      }
      pending.clear();
      lastActivityNotedAtMs.clear();
      eventUnsubscribe?.();
    },
  };
}

export type MacDesktopSyncStream = ReturnType<typeof createMacDesktopSyncStream>;

/** What `createMacDesktopSyncStreamFor` reads off a seat service. */
export type MacDesktopSyncStreamSeat = {
  startStreamForSubscription(args: { laneId: string; subscriptionId: string }): Promise<{
    transport?: { url: string | null; width: number | null; height: number | null; codec: string | null } | null;
  }>;
  releaseStreamSubscription(subscriptionId: string): Promise<void>;
  subscribe(listener: (event: MacDesktopEventPayload) => void): () => void;
  noteStreamActivity(laneId: string): void;
  setStreamRateCap?: (
    laneId: string,
    ownerId: string,
    cap: { fps?: number | null; bitrateKbps?: number | null } | null,
  ) => void;
  requestStreamKeyframe?: (laneId: string) => void;
};

/**
 * The fan-out for one seat service: each subscription is a stream owner of
 * its own (`startStreamForSubscription`), and a viewer that keeps receiving
 * records counts as activity, so a passive viewer does not drop the screen to
 * the idle rate.
 */
export function createMacDesktopSyncStreamFor(seat: MacDesktopSyncStreamSeat, logger: Logger): MacDesktopSyncStream {
  return createMacDesktopSyncStream({
    logger,
    startStream: async ({ laneId, ownerId }) => {
      const status = await seat.startStreamForSubscription({ laneId, subscriptionId: ownerId });
      const transport = status.transport;
      if (!transport?.url) {
        throw new Error("The Mac Desktop stream did not hand back a loopback URL.");
      }
      return { url: transport.url, width: transport.width, height: transport.height, codec: transport.codec };
    },
    releaseOwner: (ownerId) => seat.releaseStreamSubscription(ownerId),
    subscribeEvents: (listener) => seat.subscribe(listener),
    noteActivity: (laneId) => seat.noteStreamActivity(laneId),
    ...(seat.setStreamRateCap
      ? {
          setStreamRateCap: ({ laneId, ownerId, fps, bitrateKbps }) => {
            seat.setStreamRateCap!(
              laneId,
              ownerId,
              fps === null && bitrateKbps === null ? null : { fps, bitrateKbps },
            );
          },
        }
      : {}),
    ...(seat.requestStreamKeyframe
      ? {
          requestKeyframe: (laneId) => seat.requestStreamKeyframe!(laneId),
        }
      : {}),
  });
}
