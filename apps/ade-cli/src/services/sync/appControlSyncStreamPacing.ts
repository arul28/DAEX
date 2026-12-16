/**
 * Connection-scoped pacing and end-to-end `appControl.streamAck` windowing for
 * `appControlSyncStream`.
 *
 * Combines socket-level drain estimation (`SyncSocketDrainEstimator`) with an
 * opt-in per-connection ACK window so JPEG previews stay bounded even across
 * zero-`bufferedAmount` relay hops or full kernel TCP send buffers, while
 * expiring unacknowledged entries after a deadline so one lost receipt can
 * never stall streams sharing the connection.
 */

import {
  createSyncSocketDrainEstimator,
  type SyncSocketDrainEstimator,
} from "../../../../desktop/src/main/services/media/syncSocketDrainEstimator";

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
export const APP_CONTROL_SYNC_STREAM_TARGET_QUEUE_MS = 120;
/** Approximate JSON envelope bytes around `frame.data` in `appControl.streamFrame`. */
export const APP_CONTROL_SYNC_STREAM_FRAME_ENVELOPE_OVERHEAD_BYTES = 380;
/** Hard cap on unacknowledged frames across one connection when `appControl.streamAck` is active. */
export const APP_CONTROL_SYNC_STREAM_MAX_ACK_INFLIGHT_FRAMES = 2;
/**
 * Maximum time an unacknowledged frame may hold a slot in the shared connection
 * ACK window before being expired. Long enough for a 400 kbps 3G frame (~2 s)
 * plus transient jitter, short enough that a lost receipt never freezes sibling
 * streams until reconnect.
 */
export const APP_CONTROL_SYNC_STREAM_ACK_TIMEOUT_MS = 5_000;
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

type InflightAckEntry = {
  ackId: number;
  sentAtMs: number;
  wireBytes: number;
};

type SubscriptionAckTracker = {
  inflightAcks: InflightAckEntry[];
  lastIssuedAckId: number;
  lastAckedId: number;
};

export type AppControlConnectionPacerConfig = {
  pendingLimitBytes: number;
  minPendingLimitBytes: number;
  ackTimeoutMs?: number;
};

export type AppControlConnectionPacer = {
  readonly drain: SyncSocketDrainEstimator;
  readonly ackInflightFrames: number;
  readonly ackInflightWireBytes: number;
  readonly ackThroughputBytesPerMs: number | null;
  observeDrain(currentPending: number, nowMs: number): void;
  notePostSend(postPending: number, nowMs: number): void;
  effectivePendingLimit(currentPending: number): number;
  backpressureRetryDelayMs(
    minIntervalMs: number,
    currentPending: number,
    effectiveLimit: number,
    frameBytes: number,
  ): number;
  reapExpiredAcks(nowMs: number): number;
  nextAckDeadlineMs(nowMs: number): number | null;
  canAdmitAckFrame(wireBytes: number, nowMs: number): boolean;
  recordAckedSend(subscriptionKey: string, ackId: number, wireBytes: number, nowMs: number): void;
  acknowledge(subscriptionKey: string, ackId: number, nowMs: number): boolean;
  releaseSubscription(subscriptionKey: string): boolean;
};

export function createAppControlConnectionPacer(
  config: AppControlConnectionPacerConfig,
): AppControlConnectionPacer {
  const pendingLimitBytes = Math.max(0, config.pendingLimitBytes);
  const minPendingLimitBytes = Math.min(pendingLimitBytes, Math.max(0, config.minPendingLimitBytes));
  const ackTimeoutMs = Math.max(1, config.ackTimeoutMs ?? APP_CONTROL_SYNC_STREAM_ACK_TIMEOUT_MS);

  const drain = createSyncSocketDrainEstimator({
    pendingLimitBytes,
    minPendingLimitBytes,
    targetQueueMs: APP_CONTROL_SYNC_STREAM_TARGET_QUEUE_MS,
  });

  const trackers = new Map<string, SubscriptionAckTracker>();
  let lastDrainSampleAtMs: number | null = null;
  let ackInflightFrames = 0;
  let ackInflightWireBytes = 0;
  let ackBusyAnchorAtMs: number | null = null;
  let ackBusyAckedBytes = 0;
  let ackThroughputBytesPerMs: number | null = null;
  let ackThroughputAtMs: number | null = null;

  function getOrCreateTracker(subscriptionKey: string): SubscriptionAckTracker {
    let tracker = trackers.get(subscriptionKey);
    if (!tracker) {
      tracker = {
        inflightAcks: [],
        lastIssuedAckId: 0,
        lastAckedId: 0,
      };
      trackers.set(subscriptionKey, tracker);
    }
    return tracker;
  }

  function earliestInflightSentAtMs(): number | null {
    let earliest: number | null = null;
    for (const tracker of trackers.values()) {
      const oldest = tracker.inflightAcks[0];
      if (!oldest) continue;
      if (earliest === null || oldest.sentAtMs < earliest) earliest = oldest.sentAtMs;
    }
    return earliest;
  }

  function measuredAckThroughputBytesPerMs(nowMs: number): number | null {
    if (
      ackThroughputBytesPerMs !== null
      && ackThroughputAtMs !== null
      && nowMs - ackThroughputAtMs <= APP_CONTROL_SYNC_STREAM_ACK_THROUGHPUT_MAX_AGE_MS
    ) {
      return ackThroughputBytesPerMs;
    }
    return null;
  }

  function recordAckThroughputSample(bytes: number, dtMs: number, nowMs: number): void {
    const sample = bytes / Math.max(1, dtMs);
    ackThroughputBytesPerMs = ackThroughputBytesPerMs === null
      ? sample
      : ackThroughputBytesPerMs * 0.6 + sample * 0.4;
    ackThroughputAtMs = nowMs;
  }

  function reapExpiredAcks(nowMs: number): number {
    if (ackInflightFrames === 0) return 0;
    let expiredCount = 0;
    let expiredBytes = 0;
    for (const tracker of trackers.values()) {
      const inflight = tracker.inflightAcks;
      let removeCount = 0;
      while (removeCount < inflight.length && inflight[removeCount]!.sentAtMs + ackTimeoutMs <= nowMs) {
        expiredBytes += inflight[removeCount]!.wireBytes;
        removeCount += 1;
      }
      if (removeCount > 0) {
        inflight.splice(0, removeCount);
        expiredCount += removeCount;
      }
    }
    if (expiredCount === 0) return 0;
    ackInflightFrames = Math.max(0, ackInflightFrames - expiredCount);
    ackInflightWireBytes = Math.max(0, ackInflightWireBytes - expiredBytes);
    // Drop back to cold-start 1-in-flight pacing after an ACK timeout until a
    // real receipt measures current delivery speed again.
    ackThroughputBytesPerMs = null;
    ackThroughputAtMs = null;
    ackBusyAckedBytes = 0;
    ackBusyAnchorAtMs = ackInflightFrames === 0 ? null : earliestInflightSentAtMs();
    return expiredCount;
  }

  return {
    drain,
    get ackInflightFrames() {
      return ackInflightFrames;
    },
    get ackInflightWireBytes() {
      return ackInflightWireBytes;
    },
    get ackThroughputBytesPerMs() {
      return ackThroughputBytesPerMs;
    },

    observeDrain(currentPending, nowMs) {
      // Always observe `0` so idle/drained recovery runs promptly. For non-zero
      // queues, enforce >= 25 ms spacing so high-rate multi-lane or 60-120 Hz
      // callbacks never overwrite `lastPendingAtMs` below the estimator's 20 ms
      // sample floor.
      if (
        currentPending === 0
        || lastDrainSampleAtMs === null
        || nowMs - lastDrainSampleAtMs >= APP_CONTROL_SYNC_STREAM_MIN_BACKPRESSURE_RETRY_MS
      ) {
        drain.observe(currentPending, nowMs);
        lastDrainSampleAtMs = nowMs;
      }
    },

    notePostSend(postPending, nowMs) {
      drain.notePostSend(postPending, nowMs);
      lastDrainSampleAtMs = nowMs;
    },

    effectivePendingLimit(currentPending) {
      // Before a link's drain rate has been measured, refuse to stack additional
      // JPEG frames onto an already non-empty socket (`currentPending > 0`): wait
      // one sample to measure real drain instead of piling 256 KiB on top of a
      // saturated cellular link or full TCP SO_SNDBUF.
      if (currentPending > 0 && drain.drainBytesPerMs === null) {
        return minPendingLimitBytes;
      }
      return drain.effectivePendingLimitBytes();
    },

    backpressureRetryDelayMs(minIntervalMs, currentPending, effectiveLimit, frameBytes) {
      const ceiling = drain.isStalled
        ? APP_CONTROL_SYNC_STREAM_MAX_BACKPRESSURE_RETRY_MS
        : Math.max(
            APP_CONTROL_SYNC_STREAM_MIN_BACKPRESSURE_RETRY_MS,
            Math.min(minIntervalMs, APP_CONTROL_SYNC_STREAM_MAX_BACKPRESSURE_RETRY_MS),
          );
      const drainRate = drain.drainBytesPerMs;
      if (drainRate === null || drainRate <= 0) {
        return Math.min(
          ceiling,
          Math.max(APP_CONTROL_SYNC_STREAM_MIN_BACKPRESSURE_RETRY_MS, APP_CONTROL_SYNC_STREAM_COLD_BACKPRESSURE_RETRY_MS),
        );
      }
      const targetPending = Math.max(0, effectiveLimit - frameBytes);
      const bytesToDrain = Math.max(0, currentPending - targetPending);
      const estimatedMs = Math.ceil(bytesToDrain / drainRate);
      return Math.max(APP_CONTROL_SYNC_STREAM_MIN_BACKPRESSURE_RETRY_MS, Math.min(ceiling, estimatedMs));
    },

    reapExpiredAcks,

    nextAckDeadlineMs(nowMs) {
      const earliest = earliestInflightSentAtMs();
      if (earliest === null) return null;
      return Math.max(1, earliest + ackTimeoutMs - nowMs);
    },

    canAdmitAckFrame(wireBytes, nowMs) {
      reapExpiredAcks(nowMs);
      if (ackInflightFrames === 0) return true;
      if (ackInflightFrames >= APP_CONTROL_SYNC_STREAM_MAX_ACK_INFLIGHT_FRAMES) return false;
      const rate = measuredAckThroughputBytesPerMs(nowMs);
      // Cold start stays at 1 unacked frame until the first ACK measures real delivery speed,
      // preventing multi-frame startup bursts into kernel SO_SNDBUF or relay hops.
      if (rate === null || rate <= 0) return false;
      const estimatedWaitMs = ackInflightWireBytes / rate;
      if (estimatedWaitMs > APP_CONTROL_SYNC_STREAM_TARGET_QUEUE_MS) return false;
      return ackInflightWireBytes + wireBytes <= pendingLimitBytes;
    },

    recordAckedSend(subscriptionKey, ackId, wireBytes, nowMs) {
      const tracker = getOrCreateTracker(subscriptionKey);
      const wasIdle = ackInflightFrames === 0;
      tracker.lastIssuedAckId = ackId;
      tracker.inflightAcks.push({ ackId, sentAtMs: nowMs, wireBytes });
      ackInflightFrames += 1;
      ackInflightWireBytes += wireBytes;
      if (wasIdle) {
        ackBusyAnchorAtMs = nowMs;
        ackBusyAckedBytes = 0;
      }
    },

    acknowledge(subscriptionKey, ackId, nowMs) {
      const tracker = trackers.get(subscriptionKey);
      if (!tracker) return false;
      if (
        !Number.isSafeInteger(ackId)
        || ackId <= 0
        || ackId > tracker.lastIssuedAckId
        || ackId <= tracker.lastAckedId
      ) {
        return false;
      }
      const inflight = tracker.inflightAcks;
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

      let ackedBytesNow = 0;
      for (let i = 0; i <= matchedIndex; i += 1) {
        ackedBytesNow += inflight[i]!.wireBytes;
      }
      inflight.splice(0, matchedIndex + 1);
      tracker.lastAckedId = ackId;
      ackInflightFrames = Math.max(0, ackInflightFrames - (matchedIndex + 1));
      ackInflightWireBytes = Math.max(0, ackInflightWireBytes - ackedBytesNow);
      const stillBacklogged = ackInflightFrames > 0;

      if (ackBusyAnchorAtMs !== null) {
        ackBusyAckedBytes += ackedBytesNow;
        const rawDt = nowMs - ackBusyAnchorAtMs;
        if (
          rawDt >= APP_CONTROL_SYNC_STREAM_ACK_THROUGHPUT_MIN_MS
          && ackBusyAckedBytes >= APP_CONTROL_SYNC_STREAM_ACK_THROUGHPUT_MIN_BYTES
        ) {
          recordAckThroughputSample(ackBusyAckedBytes, rawDt, nowMs);
          ackBusyAnchorAtMs = stillBacklogged ? nowMs : null;
          ackBusyAckedBytes = 0;
        } else if (!stillBacklogged) {
          if (ackBusyAckedBytes >= APP_CONTROL_SYNC_STREAM_ACK_THROUGHPUT_MIN_BYTES) {
            recordAckThroughputSample(ackBusyAckedBytes, rawDt, nowMs);
          }
          ackBusyAnchorAtMs = null;
          ackBusyAckedBytes = 0;
        }
      } else if (stillBacklogged) {
        ackBusyAnchorAtMs = nowMs;
        ackBusyAckedBytes = 0;
      }

      // Also reap any unrelated sibling entry whose ACK deadline has passed.
      reapExpiredAcks(nowMs);
      return true;
    },

    releaseSubscription(subscriptionKey) {
      const tracker = trackers.get(subscriptionKey);
      if (!tracker) return false;
      trackers.delete(subscriptionKey);
      const inflight = tracker.inflightAcks;
      if (inflight.length === 0) return false;
      let releasedBytes = 0;
      for (const entry of inflight) releasedBytes += entry.wireBytes;
      const releasedCount = inflight.length;
      inflight.length = 0;
      ackInflightFrames = Math.max(0, ackInflightFrames - releasedCount);
      ackInflightWireBytes = Math.max(0, ackInflightWireBytes - releasedBytes);
      if (ackInflightFrames === 0) {
        ackBusyAnchorAtMs = null;
        ackBusyAckedBytes = 0;
      }
      return true;
    },
  };
}
