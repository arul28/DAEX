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

import { request as httpRequest } from "node:http";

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

/**
 * Maximum queued bytes on the shared sync socket before a subscription enters
 * backpressure. Kept at half of `SYNC_HOST_CHAT_ACTIVE_BACKGROUND_BACKPRESSURE_BYTES`
 * (512 KiB) so video never crowds out control replies, heartbeats, or chat
 * streaming, and stays far below the 4 MiB peer-backpressure cliff.
 */
export const MAC_DESKTOP_SYNC_STREAM_PENDING_LIMIT_BYTES = 256 * 1024;

/** Lower bound for the drain-rate-adapted queue budget on weak links. */
export const MAC_DESKTOP_SYNC_STREAM_MIN_PENDING_LIMIT_BYTES = 48 * 1024;

/**
 * Low-water mark (hysteresis): once a subscription enters backpressure, it
 * waits until the socket queue drains below this (or 25% of the current
 * adaptive budget, whichever is smaller) before sending a keyframe to resume.
 */
export const MAC_DESKTOP_SYNC_STREAM_RESUME_PENDING_BYTES = 64 * 1024;

/** Target max queueing delay used to size the adaptive video buffer on slow links. */
export const MAC_DESKTOP_SYNC_STREAM_TARGET_QUEUE_MS = 600;

/**
 * Maximum age of a deferred keyframe to flush once the socket drains. Older
 * deferred keyframes are discarded in favor of waiting for the next fresh IDR
 * (except on cold start before any frame has been delivered).
 */
export const MAC_DESKTOP_SYNC_STREAM_DEFERRED_KEYFRAME_MAX_AGE_MS = 600;

/** Poll interval while a deferred keyframe waits for the socket queue to drain. */
const DEFERRED_KEYFRAME_POLL_MS = 50;
/** Minimum elapsed time between pending-byte samples for drain-rate updates. */
const DRAIN_SAMPLE_MIN_DT_MS = 20;
/** Sustained zero-backlog spell after which the adaptive budget restores to full ceiling. */
const DRAIN_RELAX_QUIET_MS = 2_000;
/** Consecutive non-draining queue duration before tightening the adaptive budget. */
const DRAIN_STALL_TIGHTEN_MS = 100;
/** Approximate JSON envelope bytes around the base64 payload in `macDesktop.streamRecord`. */
const STREAM_RECORD_ENVELOPE_OVERHEAD_BYTES = 192;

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
 * The reader half of a subscription: raw framed bytes from the lane's loopback
 * stream, with the transport's end and failure as separate signals. Injectable
 * so the fan-out can be tested without a socket.
 */
export type MacDesktopSyncStreamReader = {
  onChunk(callback: (chunk: Buffer) => void): void;
  onEnd(callback: () => void): void;
  onError(callback: (message: string) => void): void;
  close(): void;
};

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
  result: SyncMacDesktopStreamSubscribeResult;
  reader: MacDesktopSyncStreamReader | null;
  splitter: ReturnType<typeof createVideoRecordSplitter>;
  seq: number;
  startedAtMs: number;
  droppingFrames: boolean;
  deliveredFrames: number;
  droppedFrames: number;
  deferredKeyframe: DeferredKeyframe | null;
  deferredTimer: unknown;
  /** Socket queue observation state for drain-rate-adapted queue budgeting. */
  lastPendingBytes: number;
  lastPendingAtMs: number | null;
  drainBytesPerMs: number | null;
  zeroPendingSinceMs: number | null;
  stalledDrainMs: number;
  ended: boolean;
};

/** Estimated wire bytes of a `macDesktop.streamRecord` envelope (base64 + JSON). */
function estimateRecordWireBytes(payloadBytes: number): number {
  return Math.ceil(payloadBytes / 3) * 4 + STREAM_RECORD_ENVELOPE_OVERHEAD_BYTES;
}

/**
 * A subscription id is the client's own name for its stream, so it is only
 * unique on the connection that chose it. Keying by both means one viewer can
 * never end, replace or release another viewer's stream by reusing its id.
 * The key is also the stream owner id, so two connections' owners never merge.
 */
function subscriptionKey(connectionId: string, subscriptionId: string): string {
  return `${connectionId}\u0000${subscriptionId}`;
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
  const minDrainBytesPerMs = minPendingLimitBytes / MAC_DESKTOP_SYNC_STREAM_TARGET_QUEUE_MS;
  const openReader = deps.openReader ?? openLoopbackReader;
  const subscriptions = new Map<string, Subscription>();
  /** Subscribe calls still inside `startStream`, keyed by subscription key. */
  const pending = new Map<string, { connectionId: string; laneId: string }>();
  const cancelled = new Set<string>();
  /** laneId → `now()` of the last activity note, for the 1s throttle. */
  const lastActivityNotedAtMs = new Map<string, number>();
  let disposed = false;

  /**
   * Samples `sink.pendingBytes()` to track how quickly the shared sync socket
   * drains. Because `pendingBytes()` includes control replies and chat traffic,
   * any competing writes reduce apparent net drain and tighten video's budget
   * automatically.
   */
  function observePending(subscription: Subscription, currentPending: number, nowMs: number): void {
    if (subscription.lastPendingAtMs !== null) {
      const dt = nowMs - subscription.lastPendingAtMs;
      if (currentPending === 0) {
        if (subscription.zeroPendingSinceMs === null) {
          subscription.zeroPendingSinceMs = nowMs;
        } else if (nowMs - subscription.zeroPendingSinceMs >= DRAIN_RELAX_QUIET_MS) {
          subscription.drainBytesPerMs = null;
        }
        if (subscription.lastPendingBytes > 0 && dt >= 10 && subscription.drainBytesPerMs !== null) {
          const lowerBound = subscription.lastPendingBytes / dt;
          if (lowerBound > subscription.drainBytesPerMs) {
            subscription.drainBytesPerMs = subscription.drainBytesPerMs * 0.5 + lowerBound * 0.5;
          }
        }
        subscription.stalledDrainMs = 0;
      } else {
        subscription.zeroPendingSinceMs = null;
        if (subscription.lastPendingBytes > 0 && dt >= DRAIN_SAMPLE_MIN_DT_MS) {
          const drained = subscription.lastPendingBytes - currentPending;
          if (drained > 0) {
            subscription.stalledDrainMs = 0;
            const sample = drained / dt;
            subscription.drainBytesPerMs = subscription.drainBytesPerMs === null
              ? sample
              : subscription.drainBytesPerMs * 0.7 + sample * 0.3;
          } else {
            subscription.stalledDrainMs += dt;
            if (subscription.stalledDrainMs >= DRAIN_STALL_TIGHTEN_MS) {
              subscription.drainBytesPerMs = subscription.drainBytesPerMs === null
                ? minDrainBytesPerMs
                : Math.max(minDrainBytesPerMs, subscription.drainBytesPerMs * 0.7);
            }
          }
        }
      }
    }
    subscription.lastPendingBytes = currentPending;
    subscription.lastPendingAtMs = nowMs;
  }

  function effectivePendingLimitBytes(subscription: Subscription): number {
    if (subscription.drainBytesPerMs === null) return pendingLimitBytes;
    const target = Math.round(subscription.drainBytesPerMs * MAC_DESKTOP_SYNC_STREAM_TARGET_QUEUE_MS);
    return Math.max(minPendingLimitBytes, Math.min(pendingLimitBytes, target));
  }

  function effectiveResumePendingBytes(subscription: Subscription): number {
    const limit = effectivePendingLimitBytes(subscription);
    return Math.min(resumePendingBytes, Math.floor(limit * 0.25));
  }

  function cancelDeferredTimer(subscription: Subscription): void {
    if (subscription.deferredTimer == null) return;
    clearTimer(subscription.deferredTimer);
    subscription.deferredTimer = null;
  }

  function scheduleDeferredPoll(subscription: Subscription): void {
    if (subscription.deferredTimer != null || subscription.ended || disposed) return;
    subscription.deferredTimer = setTimer(() => {
      subscription.deferredTimer = null;
      if (subscription.ended || disposed) return;
      flushDeferredKeyframe(subscription, now());
    }, DEFERRED_KEYFRAME_POLL_MS);
  }

  function discardDeferredKeyframe(subscription: Subscription): void {
    if (!subscription.deferredKeyframe) return;
    subscription.deferredKeyframe = null;
    cancelDeferredTimer(subscription);
    subscription.droppedFrames += 1;
    subscription.seq += 1;
  }

  function holdDeferredKeyframe(subscription: Subscription, payload: Buffer, nowMs: number): void {
    // Latest-keyframe-wins: replace any older deferred keyframe and count it
    // as dropped so the sequence gap remains visible to the client's gate.
    if (subscription.deferredKeyframe) {
      subscription.droppedFrames += 1;
      subscription.seq += 1;
    }
    subscription.droppingFrames = true;
    // Copy out of the splitter's buffer so a deferred keyframe never pins a
    // larger incoming chunk slab.
    subscription.deferredKeyframe = {
      payload: Buffer.from(payload),
      receivedAtMs: nowMs,
      chainBroken: false,
    };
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
      discardDeferredKeyframe(subscription);
      return;
    }
    const currentPending = subscription.sink.pendingBytes();
    observePending(subscription, currentPending, nowMs);
    if (currentPending > effectiveResumePendingBytes(subscription)) {
      scheduleDeferredPoll(subscription);
      return;
    }
    subscription.deferredKeyframe = null;
    cancelDeferredTimer(subscription);
    const delivered = pushRecord(subscription, "frame", true, deferred.payload);
    if (!delivered || subscription.ended) return;
    // Only clear `droppingFrames` if no delta following this keyframe was
    // dropped while it waited; otherwise the IDR refreshes the picture while
    // orphaned deltas from this GOP continue to be dropped until the next IDR.
    if (!deferred.chainBroken) {
      subscription.droppingFrames = false;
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
    cancelDeferredTimer(subscription);
    subscription.deferredKeyframe = null;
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
        discardDeferredKeyframe(subscription);
        // A config always goes: it is small, and it is what lets a client that
        // joined mid-stream configure a decoder at all.
        pushRecord(subscription, "config", false, record.payload);
        continue;
      }
      const keyframe = (record.flags & VIDEO_RECORD_FLAG_KEYFRAME) !== 0;
      const nowMs = now();
      if (subscription.deferredKeyframe) {
        if (keyframe) {
          // A newer keyframe supersedes any deferred one.
          discardDeferredKeyframe(subscription);
        } else {
          flushDeferredKeyframe(subscription, nowMs);
          if (subscription.ended) return;
        }
      }
      const currentPending = subscription.sink.pendingBytes();
      observePending(subscription, currentPending, nowMs);
      const limit = effectivePendingLimitBytes(subscription);
      const resume = effectiveResumePendingBytes(subscription);
      const wireBytes = estimateRecordWireBytes(record.payload.byteLength);

      if (!keyframe) {
        const wouldExceed = currentPending > limit || (currentPending > 0 && currentPending + wireBytes > limit);
        if (subscription.droppingFrames || wouldExceed) {
          subscription.droppingFrames = true;
          if (subscription.deferredKeyframe) {
            subscription.deferredKeyframe.chainBroken = true;
          }
          subscription.droppedFrames += 1;
          // `seq` counts source records, sent or not: a gap tells the client
          // frames were dropped, so it can hold P-frames until the keyframe.
          subscription.seq += 1;
          continue;
        }
        pushRecord(subscription, "frame", false, record.payload);
        continue;
      }

      const canSendKeyframeNow = subscription.droppingFrames
        ? currentPending <= resume
        : currentPending <= resume || currentPending + wireBytes <= limit;
      if (!canSendKeyframeNow) {
        holdDeferredKeyframe(subscription, record.payload, nowMs);
        continue;
      }
      // Resuming at a keyframe is the only safe way back from dropped frames.
      const delivered = pushRecord(subscription, "frame", true, record.payload);
      if (delivered) {
        subscription.droppingFrames = false;
      }
    }
  }

  function pushRecord(
    subscription: Subscription,
    kind: "config" | "frame",
    keyframe: boolean,
    payload: Buffer,
  ): boolean {
    const record: SyncMacDesktopStreamRecordPayload = {
      subscriptionId: subscription.subscriptionId,
      seq: subscription.seq,
      kind,
      keyframe,
      timestampUs: Math.max(0, Math.round((now() - subscription.startedAtMs) * 1000)),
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
      return false;
    }
    if (kind === "frame") {
      subscription.deliveredFrames += 1;
    }
    subscription.lastPendingBytes = subscription.sink.pendingBytes();
    subscription.lastPendingAtMs = now();
    noteActivity(subscription.laneId);
    return true;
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
      const key = subscriptionKey(args.connectionId, subscriptionId);
      const existing = subscriptions.get(key);
      if (existing) return existing.result;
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
      pending.set(key, { connectionId: args.connectionId, laneId });
      let started: MacDesktopSyncStreamStarted;
      try {
        started = await deps.startStream({ laneId, ownerId: key });
      } catch (error) {
        pending.delete(key);
        cancelled.delete(key);
        throw error;
      }
      pending.delete(key);
      const result: SyncMacDesktopStreamSubscribeResult = {
        ok: true,
        width: started.width,
        height: started.height,
        codec: started.codec,
      };
      // `startStream` is async; an unsubscribe or a socket close can land while
      // it was in flight. The owner was registered either way, so it still has
      // to be released.
      const wasCancelled = cancelled.delete(key);
      if (disposed || wasCancelled) {
        releaseOwner(key);
        return result;
      }
      noteActivity(laneId, true);
      const subscription: Subscription = {
        key,
        subscriptionId,
        laneId,
        connectionId: args.connectionId,
        viewerLabel: args.viewerLabel?.trim() || null,
        sink,
        result,
        reader: null,
        splitter: createVideoRecordSplitter(),
        seq: 0,
        startedAtMs: now(),
        droppingFrames: false,
        deliveredFrames: 0,
        droppedFrames: 0,
        deferredKeyframe: null,
        deferredTimer: null,
        lastPendingBytes: 0,
        lastPendingAtMs: null,
        drainBytesPerMs: null,
        zeroPendingSinceMs: null,
        stalledDrainMs: 0,
        ended: false,
      };
      subscriptions.set(key, subscription);
      let reader: MacDesktopSyncStreamReader;
      try {
        reader = openReader(started.url);
      } catch (error) {
        endSubscription(
          subscription,
          "error",
          error instanceof Error ? error.message : String(error),
          { notify: false },
        );
        throw error instanceof Error ? error : new Error(String(error));
      }
      subscription.reader = reader;
      reader.onChunk((chunk) => handleChunk(subscription, chunk));
      reader.onEnd(() => endSubscription(subscription, "stopped", undefined, { notify: true }));
      reader.onError((message) => endSubscription(subscription, "error", message, { notify: true }));
      deps.logger.debug("mac_desktop.sync_stream_subscribed", {
        subscriptionId,
        laneId,
        connectionId: args.connectionId,
        viewerLabel: subscription.viewerLabel,
      });
      return result;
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
      const key = subscriptionKey(connectionId, id);
      const subscription = subscriptions.get(key);
      if (subscription) {
        endSubscription(subscription, "unsubscribed", undefined, { notify: true });
        return { ok: true };
      }
      // Still inside `startStream`: mark it so the owner is released when the
      // transport comes back.
      if (pending.has(key)) cancelled.add(key);
      return { ok: true };
    },

    /** Every subscription this sync connection owns is gone. */
    releaseConnection(connectionId: string): void {
      for (const [id, owner] of [...pending]) {
        if (owner.connectionId !== connectionId) continue;
        cancelled.add(id);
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
      cancelled.clear();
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
  });
}

/**
 * The default reader: one HTTP GET against the lane's loopback stream. The
 * stream server treats it exactly like a desktop reader — its own upstream TCP
 * connection, its own config record, and a forced keyframe — so the brain does
 * not need a second framing path.
 *
 * The request is dispatched here, after every handler is wired: `http.request`
 * only builds the request object. Without `end()` nothing is written to the
 * socket, the server never answers, and the reader sits silent forever — which
 * is exactly how the brain's first live view behaved.
 */
export function openLoopbackReader(url: string): MacDesktopSyncStreamReader {
  let chunkHandler: ((chunk: Buffer) => void) | null = null;
  let endHandler: (() => void) | null = null;
  let errorHandler: ((message: string) => void) | null = null;
  let settled = false;

  const settleEnd = (): void => {
    if (settled) return;
    settled = true;
    endHandler?.();
  };
  const settleError = (message: string): void => {
    if (settled) return;
    settled = true;
    errorHandler?.(message);
  };

  const request = httpRequest(new URL(url), { method: "GET" }, (response) => {
    if (response.statusCode !== 200) {
      settleError(`The desktop stream answered ${response.statusCode}.`);
      response.resume();
      return;
    }
    response.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      chunkHandler?.(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    response.on("end", settleEnd);
    response.on("error", (error: Error) => settleError(error.message));
  });
  request.on("error", (error: Error) => settleError(error.message));
  request.on("close", settleEnd);
  // Dispatch now that the response path is wired. Nothing can be delivered
  // before the caller registers its handlers: both the response callback and
  // every socket event are asynchronous, so the same-turn registration in
  // `subscribe` always wins the race.
  request.end();

  return {
    onChunk(callback) {
      chunkHandler = callback;
    },
    onEnd(callback) {
      endHandler = callback;
    },
    onError(callback) {
      errorHandler = callback;
    },
    close() {
      if (settled) return;
      request.destroy();
      // The request's own close event is asynchronous, so this guard still
      // lands first: an explicit close never doubles as an end notification.
      settled = true;
    },
  };
}
