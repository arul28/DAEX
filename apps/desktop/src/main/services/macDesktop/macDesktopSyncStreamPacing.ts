/**
 * Adaptive pacing & encoder/capture rate controller for `macDesktopSyncStream`.
 *
 * Combines the shared sync-socket drain estimator with frame-size tracking,
 * keyframe-drain admission (so sending a fresh IDR on a 1 Mbps link does not
 * immediately drop P-frame #1 and collapse the GOP to 0.5 fps), and debounced
 * upstream `{ fps, bitrateKbps }` cap adaptation.
 */

import { request as httpRequest } from "node:http";

import {
  createSyncSocketDrainEstimator,
  type SyncSocketDrainEstimator,
} from "../media/syncSocketDrainEstimator";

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
 * The default reader: one HTTP GET against the lane's loopback stream. The
 * stream server treats it exactly like a desktop reader — its own upstream TCP
 * connection, its own config record, and a forced keyframe.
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
      settled = true;
    },
  };
}

/**
 * Maximum queued bytes on the shared sync socket before a subscription enters
 * backpressure (half of `SYNC_HOST_CHAT_ACTIVE_BACKGROUND_BACKPRESSURE_BYTES`).
 */
export const MAC_DESKTOP_SYNC_STREAM_PENDING_LIMIT_BYTES = 256 * 1024;
/** Lower bound for the drain-rate-adapted queue budget on weak links. */
export const MAC_DESKTOP_SYNC_STREAM_MIN_PENDING_LIMIT_BYTES = 48 * 1024;
/** Low-water mark (hysteresis) before sending a keyframe to resume. */
export const MAC_DESKTOP_SYNC_STREAM_RESUME_PENDING_BYTES = 64 * 1024;
/** Target max queueing delay used to size the adaptive video buffer on slow links. */
export const MAC_DESKTOP_SYNC_STREAM_TARGET_QUEUE_MS = 600;
/** Max age of a deferred keyframe before discarding it for the next fresh IDR. */
export const MAC_DESKTOP_SYNC_STREAM_DEFERRED_KEYFRAME_MAX_AGE_MS = 600;

/**
 * Hard ceiling on estimated queue drain wait (ms) while a freshly sent keyframe
 * is still finishing serialization. Keeps usable freshness bounded while letting
 * adapted low-rate P-frames follow an IDR instead of killing the whole GOP.
 */
export const MAC_DESKTOP_SYNC_STREAM_MAX_QUEUE_WAIT_MS = 1_100;

/** Adaptive capture/encoder rate bounds when pacing a constrained sync socket. */
export const MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MIN_FPS = 2;
export const MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MAX_FPS = 30;
export const MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MIN_BITRATE_KBPS = 200;
export const MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MAX_BITRATE_KBPS = 4_000;

/** Minimum spacing between adaptive encoder step-downs. */
const RATE_CAP_LOWER_INTERVAL_MS = 1_000;
/** Wait after a bitrate cap before concluding the driver is FPS-only and tightening FPS further. */
const RATE_CAP_BITRATE_SETTLE_MS = 1_500;
/** Sustained clean quiet period before probing upward, with backoff on re-congestion. */
const RATE_CAP_RAISE_QUIET_MS = 8_000;
const RATE_CAP_RAISE_MAX_QUIET_MS = 30_000;
const RATE_CAP_RAISE_INTERVAL_MS = 6_000;
/** Fraction of measured link capacity allocated to video (leaves ~28% for control + chat). */
const LINK_VIDEO_SHARE = 0.72;
/** Base64 (4/3) + JSON envelope expansion from raw H.264 bytes to WebSocket wire bytes. */
const WIRE_OVERHEAD_RATIO = 1.38;
/** Approximate JSON envelope bytes around the base64 payload in `macDesktop.streamRecord`. */
const STREAM_RECORD_ENVELOPE_OVERHEAD_BYTES = 192;
/** End-to-end ACK pacing windows & lag budgets (active only when client opted in). */
const ACK_RTT_WINDOW_MS = 5_000;
const ACK_THROUGHPUT_MIN_MS = 150;
const ACK_THROUGHPUT_MIN_BYTES = 8 * 1024;
const ACK_THROUGHPUT_MAX_AGE_MS = 10_000;
const ACK_MAX_INFLIGHT_RECORDS = 512;
/** Cold-start inflight ceiling before throughput is measured (allows a 20 Mbps LAN IDR + deltas without false drops). */
const ACK_COLD_START_INFLIGHT_BYTES = 384 * 1024;
/** Upper bound on BDP-scaled unacked wire bytes on fast LAN/high-BDP links. */
const ACK_MAX_INFLIGHT_BYTES = 1024 * 1024;
export const MAC_DESKTOP_SYNC_STREAM_ACK_LAG_BUDGET_MS = 350;
export const MAC_DESKTOP_SYNC_STREAM_ACK_RESUME_LAG_MS = 120;

/** Estimated wire bytes of a `macDesktop.streamRecord` envelope (base64 + JSON). */
export function estimateMacDesktopRecordWireBytes(payloadBytes: number): number {
  return Math.ceil(payloadBytes / 3) * 4 + STREAM_RECORD_ENVELOPE_OVERHEAD_BYTES;
}

function bitrateTierFps(bitrateKbps: number): number {
  if (bitrateKbps < 260) return 8;
  if (bitrateKbps < 420) return 12;
  if (bitrateKbps < 700) return 15;
  if (bitrateKbps < 1_200) return 24;
  return MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MAX_FPS;
}

export type MacDesktopSyncStreamPacerConfig = {
  pendingLimitBytes: number;
  minPendingLimitBytes: number;
  resumePendingBytes: number;
  targetQueueMs: number;
  acknowledgements?: boolean;
  highRefresh?: boolean;
  onTiming?: (metrics: { samples: number; meanAckMs: number; maxAckMs: number; fps: number }) => void;
  siblingCount: () => number;
  onRateCap?: (cap: { fps: number | null; bitrateKbps: number | null }) => void;
};

export type MacDesktopSyncStreamPacer = {
  readonly drain: SyncSocketDrainEstimator;
  readonly acknowledgements: boolean;
  readonly ackInflightBytes: number;
  effectivePendingBytes(socketPendingBytes: number): number;
  ackLagMs(nowMs: number): number;
  observePending(socketPendingBytes: number, nowMs: number): number;
  notePostSend(socketPendingBytes: number, nowMs: number): void;
  recordAckedSend(ackId: number, wireBytes: number, nowMs: number): void;
  acknowledge(ackId: number, socketPendingBytes: number, nowMs: number): boolean;
  noteFrameReceived(keyframe: boolean, wireBytes: number, nowMs: number): void;
  noteKeyframeSent(wireBytes: number, nowMs: number, ackId?: number): void;
  effectivePendingLimitBytes(nowMs?: number): number;
  effectiveResumePendingBytes(nowMs?: number): number;
  canAdmitDelta(socketPendingBytes: number, wireBytes: number, nowMs: number): boolean;
  canSendKeyframe(
    socketPendingBytes: number,
    wireBytes: number,
    droppingFrames: boolean,
    sharedWithSibling: boolean,
    nowMs: number,
  ): boolean;
  isDrainedForRecovery(socketPendingBytes: number, sharedWithSibling: boolean, nowMs: number): boolean;
  canResumeFromLag(nowMs: number): boolean;
  onCongestion(nowMs: number): void;
  maybeRaise(socketPendingBytes: number, hasDeferredKeyframe: boolean, droppingFrames: boolean, nowMs: number): void;
  shouldAdaptAfterKeyframe(wireBytes: number, nowMs?: number): boolean;
  clearRateCap(): void;
};

export function createMacDesktopSyncStreamPacer(
  config: MacDesktopSyncStreamPacerConfig,
): MacDesktopSyncStreamPacer {
  const acknowledgements = config.acknowledgements === true;
  const drain = createSyncSocketDrainEstimator({
    pendingLimitBytes: config.pendingLimitBytes,
    minPendingLimitBytes: config.minPendingLimitBytes,
    targetQueueMs: config.targetQueueMs,
  });

  // Opt-in end-to-end ACK tracking (used only when `acknowledgements === true`).
  let inflight: Array<{ ackId: number; sentAtMs: number; wireBytes: number }> = [];
  let inflightHead = 0;
  let inflightWireBytes = 0;
  let lastIssuedAckId = 0;
  let lastAckedId = 0;
  let rttMin: number | null = null;
  let rttPrevMin: number | null = null;
  let rttWindowStartedAtMs: number | null = null;
  let busyAnchorAtMs: number | null = null;
  let busyAnchorIsSend = false;
  let busyAckedBytes = 0;
  let ackThroughputBytesPerMs: number | null = null;
  let ackThroughputAtMs: number | null = null;

  const compactInflight = (): void => {
    if (inflightHead === 0) return;
    if (inflightHead >= inflight.length) {
      inflight = [];
      inflightHead = 0;
    } else if (inflightHead >= 64 && inflightHead * 2 >= inflight.length) {
      inflight = inflight.slice(inflightHead);
      inflightHead = 0;
    }
  };

  const rttFloor = (): number | null => {
    if (rttMin === null) return rttPrevMin;
    if (rttPrevMin === null) return rttMin;
    return Math.min(rttMin, rttPrevMin);
  };

  const currentAckLagMs = (nowMs: number): number => {
    if (!acknowledgements) return 0;
    const floor = rttFloor();
    const oldest = inflight[inflightHead];
    if (floor === null || !oldest) return 0;
    return Math.max(0, nowMs - oldest.sentAtMs - floor);
  };

  const effectivePendingBytes = (socketPendingBytes: number): number =>
    acknowledgements ? Math.max(socketPendingBytes, inflightWireBytes) : socketPendingBytes;

  const measuredRateBytesPerMs = (nowMs?: number): number | null => {
    if (
      acknowledgements
      && ackThroughputBytesPerMs !== null
      && ackThroughputAtMs !== null
      && (nowMs === undefined || nowMs - ackThroughputAtMs <= ACK_THROUGHPUT_MAX_AGE_MS)
    ) {
      return ackThroughputBytesPerMs;
    }
    return drain.drainBytesPerMs;
  };

  const ackInflightLimitBytes = (nowMs?: number): number => {
    const rate = measuredRateBytesPerMs(nowMs);
    if (rate === null) {
      return Math.max(config.pendingLimitBytes, ACK_COLD_START_INFLIGHT_BYTES);
    }
    const budgetMs = (rttFloor() ?? 0) + MAC_DESKTOP_SYNC_STREAM_ACK_LAG_BUDGET_MS;
    const target = Math.round(rate * budgetMs);
    return Math.max(config.minPendingLimitBytes, Math.min(ACK_MAX_INFLIGHT_BYTES, target));
  };

  const ackResumeBytes = (nowMs?: number): number =>
    Math.min(config.resumePendingBytes, Math.floor(ackInflightLimitBytes(nowMs) * 0.25));

  const effectivePendingLimitBytes = (nowMs?: number): number => {
    if (acknowledgements) return ackInflightLimitBytes(nowMs);
    return drain.effectivePendingLimitBytes();
  };

  const socketResumeBytes = (): number =>
    Math.min(config.resumePendingBytes, Math.floor(drain.effectivePendingLimitBytes() * 0.25));

  let avgKeyframeWireBytes: number | null = null;
  let avgDeltaWireBytes: number | null = null;
  let lastKeyframeAtMs: number | null = null;
  let avgKeyframeIntervalMs = 2_000;
  let lastSentKeyframeAtMs: number | null = null;
  let lastSentKeyframeWireBytes = 0;
  let lastSentKeyframeAckId: number | null = null;

  let appliedCapFps: number | null = null;
  let appliedCapBitrateKbps: number | null = null;
  let lastRateCapChangeAtMs: number | null = null;
  let rateCapEpochAtMs: number | null = null;
  let lastCongestionAtMs: number | null = null;
  let lastChangeWasRaise = false;
  let raiseQuietMs = RATE_CAP_RAISE_QUIET_MS;

  // An uncapped physical stream starts at 30. Probe 60 only after a
  // sustained run of prompt receipts. Congestion caps always win.
  let fast = false;
  let clearSince: number | null = null;
  let clearReceipts = 0;
  let lastReceipt = 0;
  let receiptCount = 0;
  let receiptTotal = 0;
  let receiptPeak = 0;
  let lastReport: number | null = null;

  const resetFast = (): void => {
    clearSince = null;
    clearReceipts = 0;
    if (fast) {
      fast = false;
      config.onRateCap?.({ fps: null, bitrateKbps: null });
    }
  };

  const observeReceipt = (rtt: number, pending: number, nowMs: number): void => {
    if (!config.highRefresh || !config.onRateCap) return;
    lastReport ??= nowMs;
    receiptCount++;
    receiptTotal += rtt;
    receiptPeak = Math.max(receiptPeak, rtt);
    if (nowMs - lastReport >= 5_000) {
      config.onTiming?.({ samples: receiptCount, meanAckMs: Math.round(receiptTotal / receiptCount),
        maxAckMs: receiptPeak, fps: fast ? 60 : appliedCapFps ?? 30 });
      lastReport = nowMs;
      receiptCount = receiptTotal = receiptPeak = 0;
    }
    const gap = nowMs - lastReceipt;
    lastReceipt = nowMs;
    const jitter = rtt - (rttFloor() ?? rtt);
    if (appliedCapFps !== null || appliedCapBitrateKbps !== null || config.siblingCount() > 1
        || gap > 500 || rtt > (fast ? 180 : 125) || jitter > (fast ? 55 : 25)
        || pending > socketResumeBytes() || currentAckLagMs(nowMs) > 50
        || (lastCongestionAtMs !== null && nowMs - lastCongestionAtMs < raiseQuietMs)) {
      resetFast();
      return;
    }
    clearSince ??= nowMs;
    if (!fast && ++clearReceipts >= 24 && nowMs - clearSince >= 1_500) {
      fast = true;
      config.onRateCap({ fps: 60, bitrateKbps: null });
    }
  };

  const effectiveResumePendingBytes = (nowMs?: number): number => {
    const limit = effectivePendingLimitBytes(nowMs);
    return Math.min(config.resumePendingBytes, Math.floor(limit * 0.25));
  };

  const applyCap = (
    fps: number | null,
    bitrateKbps: number | null,
    nowMs: number,
    raised: boolean,
  ): void => {
    if (!config.onRateCap) return;
    if (fps === appliedCapFps && bitrateKbps === appliedCapBitrateKbps) return;
    const bitrateChanged = bitrateKbps !== appliedCapBitrateKbps;
    appliedCapFps = fps;
    appliedCapBitrateKbps = bitrateKbps;
    lastRateCapChangeAtMs = nowMs;
    lastChangeWasRaise = raised;
    if (bitrateChanged && bitrateKbps !== null) {
      rateCapEpochAtMs = nowMs;
    } else if (bitrateKbps === null) {
      rateCapEpochAtMs = null;
    }
    config.onRateCap({ fps, bitrateKbps });
  };

  return {
    drain,
    acknowledgements,

    get ackInflightBytes() {
      return inflightWireBytes;
    },

    effectivePendingBytes,

    ackLagMs: currentAckLagMs,

    observePending(socketPendingBytes, nowMs) {
      drain.observe(socketPendingBytes, nowMs);
      return effectivePendingBytes(socketPendingBytes);
    },

    notePostSend(socketPendingBytes, nowMs) {
      drain.notePostSend(socketPendingBytes, nowMs);
    },

    recordAckedSend(ackId, wireBytes, nowMs) {
      if (!acknowledgements) return;
      const wasIdle = inflightHead >= inflight.length;
      lastIssuedAckId = ackId;
      const bytes = Math.max(0, wireBytes);
      inflight.push({ ackId, sentAtMs: nowMs, wireBytes: bytes });
      inflightWireBytes += bytes;
      if (wasIdle) {
        busyAnchorAtMs = nowMs;
        busyAnchorIsSend = true;
        busyAckedBytes = 0;
      }
      while (inflight.length - inflightHead > ACK_MAX_INFLIGHT_RECORDS) {
        const evicted = inflight[inflightHead]!;
        inflightWireBytes = Math.max(0, inflightWireBytes - evicted.wireBytes);
        inflightHead += 1;
      }
      compactInflight();
    },

    acknowledge(ackId, socketPendingBytes, nowMs) {
      if (!acknowledgements) return false;
      if (!Number.isSafeInteger(ackId) || ackId <= 0 || ackId > lastIssuedAckId || ackId <= lastAckedId) {
        return false;
      }
      // Verify `ackId` was actually issued to this subscription (prevents
      // accepting a sibling subscription's id from a shared monotonic counter).
      let matchedIndex = -1;
      for (let i = inflightHead; i < inflight.length; i += 1) {
        const id = inflight[i]!.ackId;
        if (id === ackId) {
          matchedIndex = i;
          break;
        }
        if (id > ackId) break;
      }
      if (matchedIndex < 0) return false;

      let newest: { ackId: number; sentAtMs: number; wireBytes: number } | undefined;
      let ackedBytesNow = 0;
      while (inflightHead <= matchedIndex) {
        newest = inflight[inflightHead]!;
        ackedBytesNow += newest.wireBytes;
        inflightWireBytes = Math.max(0, inflightWireBytes - newest.wireBytes);
        inflightHead += 1;
      }
      lastAckedId = ackId;
      const stillBacklogged = inflightHead < inflight.length;
      compactInflight();

      if (newest) {
        const priorRttFloor = rttFloor();
        const rtt = Math.max(0, nowMs - newest.sentAtMs);
        if (rttWindowStartedAtMs === null) {
          rttWindowStartedAtMs = nowMs;
        } else if (nowMs - rttWindowStartedAtMs >= ACK_RTT_WINDOW_MS) {
          rttPrevMin = rttMin;
          rttMin = null;
          rttWindowStartedAtMs = nowMs;
        }
        rttMin = rttMin === null ? rtt : Math.min(rttMin, rtt);
        observeReceipt(rtt, socketPendingBytes, nowMs);

        if (busyAnchorAtMs !== null) {
          busyAckedBytes += ackedBytesNow;
          const rawDt = nowMs - busyAnchorAtMs;
          const effectiveDt = busyAnchorIsSend
            ? Math.max(0, rawDt - (priorRttFloor ?? 0))
            : rawDt;
          if (effectiveDt >= ACK_THROUGHPUT_MIN_MS && busyAckedBytes >= ACK_THROUGHPUT_MIN_BYTES) {
            const sample = busyAckedBytes / effectiveDt;
            ackThroughputBytesPerMs = ackThroughputBytesPerMs === null
              ? sample
              : ackThroughputBytesPerMs * 0.6 + sample * 0.4;
            ackThroughputAtMs = nowMs;
            busyAnchorAtMs = stillBacklogged ? nowMs : null;
            busyAnchorIsSend = false;
            busyAckedBytes = 0;
          } else if (!stillBacklogged) {
            busyAnchorAtMs = null;
            busyAnchorIsSend = false;
            busyAckedBytes = 0;
          }
        } else if (stillBacklogged) {
          busyAnchorAtMs = nowMs;
          busyAnchorIsSend = false;
          busyAckedBytes = 0;
        }
      }
      drain.observe(socketPendingBytes, nowMs);
      return true;
    },

    noteFrameReceived(keyframe, wireBytes, nowMs) {
      if (keyframe) {
        if (lastKeyframeAtMs !== null) {
          const intervalMs = nowMs - lastKeyframeAtMs;
          if (intervalMs >= 200 && intervalMs <= 15_000) {
            avgKeyframeIntervalMs = avgKeyframeIntervalMs * 0.7 + intervalMs * 0.3;
          }
        }
        lastKeyframeAtMs = nowMs;
        avgKeyframeWireBytes = avgKeyframeWireBytes === null
          ? wireBytes
          : avgKeyframeWireBytes * 0.6 + wireBytes * 0.4;
      } else {
        avgDeltaWireBytes = avgDeltaWireBytes === null
          ? wireBytes
          : avgDeltaWireBytes * 0.7 + wireBytes * 0.3;
      }
    },

    noteKeyframeSent(wireBytes, nowMs, ackId) {
      lastSentKeyframeAtMs = nowMs;
      lastSentKeyframeWireBytes = wireBytes;
      lastSentKeyframeAckId = ackId ?? null;
    },

    effectivePendingLimitBytes,

    effectiveResumePendingBytes,

    canResumeFromLag(nowMs) {
      if (!acknowledgements) return true;
      return currentAckLagMs(nowMs) <= MAC_DESKTOP_SYNC_STREAM_ACK_RESUME_LAG_MS;
    },

    canAdmitDelta(socketPendingBytes, wireBytes, nowMs) {
      // Local WS queue hard ceiling always protects chat/control traffic.
      if (
        socketPendingBytes > config.pendingLimitBytes
        || (socketPendingBytes > 0 && socketPendingBytes + wireBytes > config.pendingLimitBytes)
      ) {
        return false;
      }
      const rate = measuredRateBytesPerMs(nowMs);
      const kfRemaining =
        rate !== null && rate > 0 && lastSentKeyframeAtMs !== null
          ? Math.max(0, lastSentKeyframeWireBytes - Math.max(0, nowMs - lastSentKeyframeAtMs) * rate)
          : 0;
      const socketLimit = drain.effectivePendingLimitBytes();
      const socketFits =
        kfRemaining > 0 && rate !== null && rate > 0
          ? Math.max(0, socketPendingBytes - kfRemaining) + wireBytes <= socketLimit
            && (socketPendingBytes + wireBytes) / rate <= MAC_DESKTOP_SYNC_STREAM_MAX_QUEUE_WAIT_MS
          : socketPendingBytes <= socketLimit
            && (socketPendingBytes === 0 || socketPendingBytes + wireBytes <= socketLimit);
      if (!socketFits) return false;
      if (!acknowledgements) return true;

      const lagMs = currentAckLagMs(nowMs);
      if (lagMs > MAC_DESKTOP_SYNC_STREAM_MAX_QUEUE_WAIT_MS) return false;
      const ackLimit = ackInflightLimitBytes(nowMs);
      const kfStillUnacked = lastSentKeyframeAckId !== null
        && lastAckedId < lastSentKeyframeAckId
        && lastSentKeyframeAtMs !== null;
      if (kfStillUnacked && rate !== null && rate > 0) {
        const expectedKfAckMs = lastSentKeyframeWireBytes / rate + (rttFloor() ?? 0) + 120;
        const elapsedMs = Math.max(0, nowMs - lastSentKeyframeAtMs!);
        if (elapsedMs <= expectedKfAckMs) {
          const nonKfInflight = Math.max(0, inflightWireBytes - lastSentKeyframeWireBytes);
          const estimatedWaitMs = (inflightWireBytes + wireBytes) / rate;
          return nonKfInflight + wireBytes <= ackLimit
            && estimatedWaitMs <= MAC_DESKTOP_SYNC_STREAM_MAX_QUEUE_WAIT_MS;
        }
      }
      if (lagMs > MAC_DESKTOP_SYNC_STREAM_ACK_LAG_BUDGET_MS) return false;
      return inflightWireBytes <= ackLimit
        && (inflightWireBytes === 0 || inflightWireBytes + wireBytes <= ackLimit);
    },

    canSendKeyframe(socketPendingBytes, wireBytes, droppingFrames, sharedWithSibling, nowMs) {
      const socketLimit = drain.effectivePendingLimitBytes();
      const socketResume = socketResumeBytes();
      const socketOk = droppingFrames
        ? socketPendingBytes <= socketResume
          || (sharedWithSibling && socketPendingBytes <= socketLimit && socketPendingBytes + wireBytes <= socketLimit)
        : socketPendingBytes <= socketResume || socketPendingBytes + wireBytes <= socketLimit;
      if (!socketOk) return false;
      if (!acknowledgements) return true;
      if (currentAckLagMs(nowMs) > MAC_DESKTOP_SYNC_STREAM_ACK_RESUME_LAG_MS) return false;
      const ackLimit = ackInflightLimitBytes(nowMs);
      const ackResume = ackResumeBytes(nowMs);
      return droppingFrames
        ? inflightWireBytes <= ackResume
          || (sharedWithSibling && inflightWireBytes <= ackLimit && inflightWireBytes + wireBytes <= ackLimit)
        : inflightWireBytes <= ackResume || inflightWireBytes + wireBytes <= ackLimit;
    },

    isDrainedForRecovery(socketPendingBytes, sharedWithSibling, nowMs) {
      const socketLimit = drain.effectivePendingLimitBytes();
      const socketResume = socketResumeBytes();
      const socketDrained = socketPendingBytes <= socketResume
        || (sharedWithSibling && socketPendingBytes <= socketLimit);
      if (!socketDrained) return false;
      if (!acknowledgements) return true;
      if (currentAckLagMs(nowMs) > MAC_DESKTOP_SYNC_STREAM_ACK_RESUME_LAG_MS) return false;
      const ackLimit = ackInflightLimitBytes(nowMs);
      const ackResume = ackResumeBytes(nowMs);
      return inflightWireBytes <= ackResume || (sharedWithSibling && inflightWireBytes <= ackLimit);
    },

    onCongestion(nowMs) {
      resetFast();
      lastCongestionAtMs = nowMs;
      if (lastChangeWasRaise) {
        raiseQuietMs = Math.min(RATE_CAP_RAISE_MAX_QUIET_MS, Math.round(raiseQuietMs * 1.75));
        lastChangeWasRaise = false;
      }
      if (!config.onRateCap) return;
      if (lastRateCapChangeAtMs !== null && nowMs - lastRateCapChangeAtMs < RATE_CAP_LOWER_INTERVAL_MS) {
        return;
      }
      const siblingCount = Math.max(1, config.siblingCount());
      const rate = measuredRateBytesPerMs(nowMs);
      if (rate === null) {
        if (appliedCapFps === null && appliedCapBitrateKbps === null) {
          applyCap(
            Math.max(MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MIN_FPS, Math.floor(15 / siblingCount)),
            Math.max(MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MIN_BITRATE_KBPS, Math.round(1_200 / siblingCount)),
            nowMs,
            false,
          );
        }
        return;
      }
      const linkKbps = rate * 8;
      const wireBudgetKbps = (linkKbps * LINK_VIDEO_SHARE) / siblingCount;
      const targetBitrateKbps = Math.max(
        MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MIN_BITRATE_KBPS,
        Math.min(
          MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MAX_BITRATE_KBPS,
          Math.round(wireBudgetKbps / WIRE_OVERHEAD_RATIO),
        ),
      );
      let targetFps = bitrateTierFps(targetBitrateKbps);
      // If a bitrate cap has had time to settle and observed frame sizes still
      // exceed what it predicts (e.g. an FPS-only driver that ignores bitrateKbps),
      // compute the sustainable FPS directly from measured wire frame sizes.
      const settled = rateCapEpochAtMs !== null && nowMs - rateCapEpochAtMs >= RATE_CAP_BITRATE_SETTLE_MS;
      if (settled && avgDeltaWireBytes !== null && appliedCapBitrateKbps !== null) {
        const expectedDeltaWireBytes = ((appliedCapBitrateKbps * 1_000) / 8 / Math.max(1, targetFps))
          * WIRE_OVERHEAD_RATIO
          * 1.4;
        if (avgDeltaWireBytes > expectedDeltaWireBytes) {
          const wireBudgetBytesPerSec = (rate * 1_000 * 0.80) / siblingCount;
          const keyframeIntervalSec = Math.max(0.5, avgKeyframeIntervalMs / 1_000);
          const kfBytesPerSec = (avgKeyframeWireBytes ?? 0) / keyframeIntervalSec;
          const deltaBudgetBytesPerSec = Math.max(0, wireBudgetBytesPerSec - kfBytesPerSec);
          const sustainableFps = Math.max(
            MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MIN_FPS,
            Math.min(
              MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MAX_FPS,
              Math.floor(deltaBudgetBytesPerSec / Math.max(512, avgDeltaWireBytes)),
            ),
          );
          targetFps = Math.min(targetFps, sustainableFps);
        }
      }
      const nextFps = appliedCapFps === null ? targetFps : Math.min(appliedCapFps, targetFps);
      const nextBitrate = appliedCapBitrateKbps === null
        ? targetBitrateKbps
        : Math.min(appliedCapBitrateKbps, targetBitrateKbps);
      applyCap(nextFps, nextBitrate, nowMs, false);
    },

    maybeRaise(socketPendingBytes, hasDeferredKeyframe, droppingFrames, nowMs) {
      if (!config.onRateCap) return;
      if (appliedCapFps === null && appliedCapBitrateKbps === null) return;
      if (
        droppingFrames
        || hasDeferredKeyframe
        || socketPendingBytes > socketResumeBytes()
        || (acknowledgements && (
          inflightWireBytes > ackResumeBytes(nowMs)
          || currentAckLagMs(nowMs) > MAC_DESKTOP_SYNC_STREAM_ACK_RESUME_LAG_MS
        ))
      ) {
        return;
      }
      if (lastCongestionAtMs !== null && nowMs - lastCongestionAtMs < raiseQuietMs) return;
      if (lastRateCapChangeAtMs !== null && nowMs - lastRateCapChangeAtMs < RATE_CAP_RAISE_INTERVAL_MS) return;

      const currentBitrate = appliedCapBitrateKbps ?? MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MAX_BITRATE_KBPS;
      const currentFps = appliedCapFps ?? MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MAX_FPS;
      const factor = measuredRateBytesPerMs(nowMs) !== null ? 1.1 : 1.25;
      const nextBitrate = Math.round(currentBitrate * factor);
      const nextFps = Math.min(
        MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MAX_FPS,
        Math.max(currentFps + 2, Math.round(currentFps * factor)),
      );
      if (nextBitrate >= 3_500 && nextFps >= MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MAX_FPS) {
        raiseQuietMs = RATE_CAP_RAISE_QUIET_MS;
        applyCap(null, null, nowMs, true);
        return;
      }
      applyCap(
        nextFps,
        Math.min(MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MAX_BITRATE_KBPS, nextBitrate),
        nowMs,
        true,
      );
    },

    shouldAdaptAfterKeyframe(wireBytes, nowMs) {
      const rate = measuredRateBytesPerMs(nowMs);
      return rate !== null && rate > 0 && wireBytes / rate > config.targetQueueMs;
    },

    clearRateCap() {
      resetFast();
      if (!config.onRateCap) return;
      if (appliedCapFps === null && appliedCapBitrateKbps === null) return;
      appliedCapFps = null;
      appliedCapBitrateKbps = null;
      rateCapEpochAtMs = null;
      lastChangeWasRaise = false;
      config.onRateCap({ fps: null, bitrateKbps: null });
    },
  };
}
