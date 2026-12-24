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
  /** A physical source locked. Invalidate unsent images without disconnecting. */
  onReset?(callback: () => void): void;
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
/**
 * Upper adaptive cap ceiling for interactive `highRefresh` streams before
 * releasing the cap completely. Prevents a 2–3x bitrate cliff when uncapping
 * high-resolution encoders (e.g. 1440p30 default ~8.8 Mbps) on 6–12 Mbps links.
 */
const HIGH_REFRESH_ADAPTIVE_MAX_BITRATE_KBPS = 10_000;
const HIGH_REFRESH_UNCAP_BITRATE_KBPS = 8_500;
/** Small transient non-video writes on a shared socket (e.g. 24 kHz PCM audio packets) below real backlog. */
const SHARED_SOCKET_NOISE_BYTES = 8 * 1024;
/** Initial quiet period before probing 60 fps, with backoff after failed fast probes. */
const FAST_PROBE_INITIAL_QUIET_MS = 1_500;
const FAST_PROBE_MAX_QUIET_MS = 30_000;
const FAST_PROBE_STABLE_MS = 10_000;
const FAST_JITTER_EXIT_STREAK = 3;
const SEND_RATE_WINDOW_MS = 500;

/** Minimum spacing between adaptive encoder step-downs. */
const RATE_CAP_LOWER_INTERVAL_MS = 1_000;
/** Wait after a bitrate cap before concluding the driver is FPS-only and tightening FPS further. */
const RATE_CAP_BITRATE_SETTLE_MS = 1_500;
/** Sustained clean quiet period before probing upward, with backoff on re-congestion. */
const RATE_CAP_RAISE_QUIET_MS = 4_000;
const RATE_CAP_RAISE_MAX_QUIET_MS = 30_000;
const RATE_CAP_RAISE_INTERVAL_MS = 3_000;
/** Delay after a rate cap change before sampling post-cap frame sizes for FPS-only detection. */
const RATE_CAP_SAMPLE_SETTLE_MS = 500;
/** Minimum post-cap deltas required before concluding the encoder ignores bitrate caps. */
const FPS_ONLY_MIN_DELTA_SAMPLES = 4;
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
/** Large single-burst threshold (e.g. a 1440p IDR on a fast WAN link) that can seed capacity faster. */
const ACK_FAST_BURST_MIN_MS = 40;
const ACK_FAST_BURST_MIN_BYTES = 64 * 1024;
/** Excess queueing delay above RTT floor required before treating an ACK window as link-saturated. */
const ACK_SATURATED_EXCESS_DELAY_MS = 80;
/** Excess delay for a single un-backlogged burst (e.g. isolated IDR) to count as link-saturated. */
const ACK_SATURATED_BURST_DELAY_MS = 150;
const ACK_SATURATED_BURST_MIN_BYTES = 32 * 1024;
const ACK_THROUGHPUT_MAX_AGE_MS = 10_000;
const ACK_MAX_INFLIGHT_RECORDS = 512;
/** Cold-start inflight ceiling before throughput is measured (allows a 20 Mbps LAN IDR + deltas without false drops). */
const ACK_COLD_START_INFLIGHT_BYTES = 384 * 1024;
/** Upper bound on BDP-scaled unacked wire bytes on fast LAN/high-BDP links. */
const ACK_MAX_INFLIGHT_BYTES = 1024 * 1024;
export const MAC_DESKTOP_SYNC_STREAM_ACK_LAG_BUDGET_MS = 350;
export const MAC_DESKTOP_SYNC_STREAM_ACK_RESUME_LAG_MS = 120;
/** Reporting interval for periodic `mac_desktop.stream_delivery` diagnostics. */
const DELIVERY_REPORT_INTERVAL_MS = 5_000;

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

export type MacDesktopSyncStreamDeliveryMetrics = {
  /** Elapsed duration of this reporting window (ms). */
  windowMs: number;
  /** Target capture/encoder FPS cap currently requested (not actual delivered FPS). */
  targetFps: number;
  /** Active encoder bitrate cap in kbps, or null when uncapped. */
  capBitrateKbps: number | null;
  /** Actual video frames received from the upstream encoder in this window. */
  receivedFrames: number;
  /** Actual video frames sent onto the sync transport in this window. */
  sentFrames: number;
  /** Actual video frames/sec sent onto the sync transport in this window. */
  sentFps: number;
  /** Keyframes sent onto the sync transport in this window. */
  sentKeyframes: number;
  /** Video frames dropped by pacing/backpressure in this window. */
  droppedFrames: number;
  /** Keyframes deferred due to backpressure in this window. */
  deferredKeyframes: number;
  /** On-demand keyframe recovery requests issued in this window. */
  keyframeRequests: number;
  /** ACK receipts observed in this window. */
  ackedRecords: number;
  /** Actual ACKed records/sec in this window. */
  ackedFps: number;
  /** Mean and peak end-to-end ACK RTT (ms) across `ackedRecords`, or null if 0 ACKs. */
  meanAckMs: number | null;
  maxAckMs: number | null;
  /** Baseline RTT floor (ms) and oldest-unacked excess lag (ms) at report time. */
  rttFloorMs: number | null;
  ackLagMs: number;
  /** Current unacked wire bytes, adaptive inflight budget, and estimated link kbps. */
  inflightBytes: number;
  ackLimitBytes: number;
  estLinkKbps: number | null;
};

export type MacDesktopSyncStreamPacerConfig = {
  pendingLimitBytes: number;
  minPendingLimitBytes: number;
  resumePendingBytes: number;
  targetQueueMs: number;
  acknowledgements?: boolean;
  highRefresh?: boolean;
  onTiming?: (metrics: MacDesktopSyncStreamDeliveryMetrics) => void;
  siblingCount: () => number;
  onRateCap?: (cap: { fps: number | null; bitrateKbps: number | null }) => void;
};

export type MacDesktopSyncStreamPacer = {
  readonly drain: SyncSocketDrainEstimator;
  readonly acknowledgements: boolean;
  readonly ackInflightBytes: number;
  effectivePendingBytes(socketPendingBytes: number): number;
  ackLagMs(nowMs: number): number;
  isWithinKeyframeDrain(nowMs: number): boolean;
  isSocketStalled(socketPendingBytes: number): boolean;
  observePending(socketPendingBytes: number, nowMs: number): number;
  notePostSend(socketPendingBytes: number, nowMs: number): void;
  recordAckedSend(ackId: number, wireBytes: number, nowMs: number): void;
  acknowledge(ackId: number, socketPendingBytes: number, nowMs: number): boolean;
  noteFrameReceived(keyframe: boolean, wireBytes: number, nowMs: number): void;
  noteFrameSent(keyframe: boolean, nowMs: number): void;
  noteFrameDropped(nowMs: number): void;
  noteKeyframeDeferred(nowMs: number): void;
  noteKeyframeRequested(nowMs: number): void;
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
  let saturatedLowCount = 0;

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

  const resumeFraction = config.pendingLimitBytes > 0
    ? Math.min(0.25, Math.max(0, config.resumePendingBytes / config.pendingLimitBytes))
    : 0.25;

  const ackResumeBytes = (nowMs?: number): number =>
    Math.floor(ackInflightLimitBytes(nowMs) * resumeFraction);

  const effectivePendingLimitBytes = (nowMs?: number): number => {
    if (acknowledgements) return ackInflightLimitBytes(nowMs);
    return drain.effectivePendingLimitBytes();
  };

  const socketResumeBytes = (): number =>
    Math.min(config.resumePendingBytes, Math.floor(drain.effectivePendingLimitBytes() * 0.25));

  let avgKeyframeWireBytes: number | null = null;
  let postCapDeltaWireBytes: number | null = null;
  let postCapDeltaCount = 0;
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
  let fastEnteredAtMs: number | null = null;
  let fastProbeQuietMs = FAST_PROBE_INITIAL_QUIET_MS;
  let fastJitterStreak = 0;
  let clearSince: number | null = null;
  let clearReceipts = 0;
  let lastReceipt = 0;
  let sendRateWindowStartMs: number | null = null;
  let sendRateWindowBytes = 0;
  let recentSendBytesPerMs: number | null = null;
  let receiptCount = 0;
  let ackedRecordCount = 0;
  let receiptTotal = 0;
  let receiptPeak = 0;
  let windowReceivedFrames = 0;
  let windowSentFrames = 0;
  let windowSentKeyframes = 0;
  let windowDroppedFrames = 0;
  let windowDeferredKeyframes = 0;
  let windowKeyframeRequests = 0;
  let lastReport: number | null = null;

  const maybeEmitDeliveryReport = (nowMs: number): void => {
    if (!config.onTiming || (!config.highRefresh && !acknowledgements)) return;
    if (lastReport === null) {
      lastReport = nowMs;
      return;
    }
    const windowMs = nowMs - lastReport;
    if (windowMs < DELIVERY_REPORT_INTERVAL_MS) return;
    const rate = measuredRateBytesPerMs(nowMs);
    const floor = rttFloor();
    config.onTiming({
      windowMs: Math.round(windowMs),
      targetFps: fast ? 60 : appliedCapFps ?? MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MAX_FPS,
      capBitrateKbps: appliedCapBitrateKbps,
      receivedFrames: windowReceivedFrames,
      sentFrames: windowSentFrames,
      sentFps: Number(((windowSentFrames * 1_000) / windowMs).toFixed(1)),
      sentKeyframes: windowSentKeyframes,
      droppedFrames: windowDroppedFrames,
      deferredKeyframes: windowDeferredKeyframes,
      keyframeRequests: windowKeyframeRequests,
      ackedRecords: ackedRecordCount,
      ackedFps: Number(((ackedRecordCount * 1_000) / windowMs).toFixed(1)),
      meanAckMs: receiptCount > 0 ? Math.round(receiptTotal / receiptCount) : null,
      maxAckMs: receiptCount > 0 ? Math.round(receiptPeak) : null,
      rttFloorMs: floor !== null ? Math.round(floor) : null,
      ackLagMs: Math.round(currentAckLagMs(nowMs)),
      inflightBytes: inflightWireBytes,
      ackLimitBytes: ackInflightLimitBytes(nowMs),
      estLinkKbps: rate !== null ? Math.round(rate * 8) : null,
    });
    lastReport = nowMs;
    receiptCount = 0;
    ackedRecordCount = 0;
    receiptTotal = 0;
    receiptPeak = 0;
    windowReceivedFrames = 0;
    windowSentFrames = 0;
    windowSentKeyframes = 0;
    windowDroppedFrames = 0;
    windowDeferredKeyframes = 0;
    windowKeyframeRequests = 0;
  };

  const resetFast = (nowMs?: number, penalize = false): void => {
    clearSince = null;
    clearReceipts = 0;
    fastJitterStreak = 0;
    if (fast) {
      if (penalize || (nowMs !== undefined && fastEnteredAtMs !== null && nowMs - fastEnteredAtMs < FAST_PROBE_STABLE_MS)) {
        fastProbeQuietMs = Math.min(FAST_PROBE_MAX_QUIET_MS, Math.max(4_000, Math.round(fastProbeQuietMs * 2)));
      }
      fast = false;
      fastEnteredAtMs = null;
      config.onRateCap?.({ fps: null, bitrateKbps: null });
    }
  };

  const observeReceipt = (rtt: number, ackedCount: number, pending: number, nowMs: number): void => {
    receiptCount += 1;
    ackedRecordCount += ackedCount;
    receiptTotal += rtt;
    receiptPeak = Math.max(receiptPeak, rtt);
    maybeEmitDeliveryReport(nowMs);
    if (!config.highRefresh || !config.onRateCap) return;
    const gap = nowMs - lastReceipt;
    lastReceipt = nowMs;
    const jitter = rtt - (rttFloor() ?? rtt);
    const ackLag = currentAckLagMs(nowMs);
    const hardInvalid = appliedCapFps !== null || appliedCapBitrateKbps !== null || config.siblingCount() > 1
      || gap > 500 || rtt > (fast ? 180 : 125)
      || pending > socketResumeBytes()
      || (lastCongestionAtMs !== null && nowMs - lastCongestionAtMs < raiseQuietMs);
    if (hardInvalid) {
      resetFast(nowMs, rtt > 180 || pending > socketResumeBytes());
      return;
    }
    if (fast) {
      if (ackLag > MAC_DESKTOP_SYNC_STREAM_ACK_RESUME_LAG_MS) {
        resetFast(nowMs, true);
        return;
      }
      // Periodic IDR serialization briefly raises RTT/lag without indicating
      // sustained 60 fps saturation; don't thrash capture configuration for it.
      if (isWithinKeyframeDrain(nowMs)) {
        fastJitterStreak = 0;
        return;
      }
      if (jitter > 55 || ackLag > 50) {
        if (++fastJitterStreak >= FAST_JITTER_EXIT_STREAK) {
          resetFast(nowMs, true);
        }
        return;
      }
      fastJitterStreak = 0;
      if (fastEnteredAtMs !== null && nowMs - fastEnteredAtMs >= FAST_PROBE_STABLE_MS) {
        fastProbeQuietMs = FAST_PROBE_INITIAL_QUIET_MS;
      }
      return;
    }
    if (jitter > 25 || ackLag > 50) {
      clearSince = null;
      clearReceipts = 0;
      return;
    }
    const rate = measuredRateBytesPerMs(nowMs);
    if (rate !== null && recentSendBytesPerMs !== null && recentSendBytesPerMs * 1.8 > rate * LINK_VIDEO_SHARE) {
      clearSince = null;
      clearReceipts = 0;
      return;
    }
    clearSince ??= nowMs;
    if (++clearReceipts >= 24 && nowMs - clearSince >= fastProbeQuietMs) {
      fast = true;
      fastEnteredAtMs = nowMs;
      fastJitterStreak = 0;
      config.onRateCap({ fps: 60, bitrateKbps: null });
    }
  };

  const isWithinKeyframeDrain = (nowMs: number): boolean => {
    if (!acknowledgements || lastSentKeyframeAtMs === null) return false;
    const elapsedMs = Math.max(0, nowMs - lastSentKeyframeAtMs);
    const floor = rttFloor() ?? 0;
    const rate = measuredRateBytesPerMs(nowMs);
    const kfStillUnacked = lastSentKeyframeAckId !== null && lastAckedId < lastSentKeyframeAckId;
    if (rate !== null && rate > 0) {
      const expectedKfDrainMs = lastSentKeyframeWireBytes / rate + floor + 150;
      if (elapsedMs > expectedKfDrainMs) return false;
      if (kfStillUnacked) return true;
      // Right after a large IDR ACKs, deltas queued directly behind it may
      // still be finishing their burst drain for a brief tail window.
      const oldest = inflight[inflightHead];
      return oldest !== undefined
        && oldest.sentAtMs <= lastSentKeyframeAtMs + lastSentKeyframeWireBytes / rate + 50;
    }
    if (!kfStillUnacked) return false;
    const coldStartWindowMs = (rttFloor() ?? 150) + MAC_DESKTOP_SYNC_STREAM_ACK_LAG_BUDGET_MS;
    return elapsedMs <= coldStartWindowMs;
  };

  const effectiveResumePendingBytes = (nowMs?: number): number => {
    if (acknowledgements) return ackResumeBytes(nowMs);
    return socketResumeBytes();
  };

  const applyCap = (
    fps: number | null,
    bitrateKbps: number | null,
    nowMs: number,
    raised: boolean,
  ): void => {
    if (!config.onRateCap) return;
    if (fps === appliedCapFps && bitrateKbps === appliedCapBitrateKbps) return;
    appliedCapFps = fps;
    appliedCapBitrateKbps = bitrateKbps;
    lastRateCapChangeAtMs = nowMs;
    lastChangeWasRaise = raised;
    postCapDeltaWireBytes = null;
    postCapDeltaCount = 0;
    if (bitrateKbps !== null) {
      rateCapEpochAtMs = nowMs;
    } else {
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

    isWithinKeyframeDrain,

    isSocketStalled(socketPendingBytes) {
      if (!drain.isStalled) return false;
      return !acknowledgements || socketPendingBytes > socketResumeBytes();
    },

    observePending(socketPendingBytes, nowMs) {
      const drainPending = acknowledgements && socketPendingBytes <= SHARED_SOCKET_NOISE_BYTES
        ? 0
        : socketPendingBytes;
      drain.observe(drainPending, nowMs);
      return effectivePendingBytes(socketPendingBytes);
    },

    notePostSend(socketPendingBytes, nowMs) {
      const drainPending = acknowledgements && socketPendingBytes <= SHARED_SOCKET_NOISE_BYTES
        ? 0
        : socketPendingBytes;
      drain.notePostSend(drainPending, nowMs);
    },

    recordAckedSend(ackId, wireBytes, nowMs) {
      if (!acknowledgements) return;
      const wasIdle = inflightHead >= inflight.length;
      lastIssuedAckId = ackId;
      const bytes = Math.max(0, wireBytes);
      if (sendRateWindowStartMs === null) {
        sendRateWindowStartMs = nowMs;
        sendRateWindowBytes = bytes;
      } else {
        sendRateWindowBytes += bytes;
        const sendDt = nowMs - sendRateWindowStartMs;
        if (sendDt >= SEND_RATE_WINDOW_MS) {
          const sample = sendRateWindowBytes / sendDt;
          recentSendBytesPerMs = recentSendBytesPerMs === null ? sample : recentSendBytesPerMs * 0.5 + sample * 0.5;
          sendRateWindowStartMs = nowMs;
          sendRateWindowBytes = 0;
        }
      }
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
      let ackedCountNow = 0;
      while (inflightHead <= matchedIndex) {
        newest = inflight[inflightHead]!;
        ackedBytesNow += newest.wireBytes;
        ackedCountNow += 1;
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
        observeReceipt(rtt, ackedCountNow, socketPendingBytes, nowMs);

        if (busyAnchorAtMs !== null) {
          busyAckedBytes += ackedBytesNow;
          const rawDt = nowMs - busyAnchorAtMs;
          const effectiveDt = busyAnchorIsSend
            ? Math.max(0, rawDt - (priorRttFloor ?? 0))
            : rawDt;
          const fastBurstReady = busyAnchorIsSend
            && priorRttFloor !== null
            && busyAckedBytes >= ACK_FAST_BURST_MIN_BYTES
            && effectiveDt >= ACK_FAST_BURST_MIN_MS;
          const windowReady = effectiveDt >= ACK_THROUGHPUT_MIN_MS && busyAckedBytes >= ACK_THROUGHPUT_MIN_BYTES;
          if (windowReady || fastBurstReady) {
            const sample = busyAckedBytes / effectiveDt;
            const excessDelayMs = priorRttFloor !== null ? Math.max(0, rtt - priorRttFloor) : 0;
            const remainingLagMs = currentAckLagMs(nowMs);
            // A delivery-rate sample only bounds capacity from above when the
            // link itself is genuinely saturated (local socket backlog above
            // shared-socket noise such as audio writes, or sustained end-to-end
            // queueing above WAN jitter — not an app-limited stream).
            const socketBacklogged = socketPendingBytes > socketResumeBytes();
            const saturated = socketBacklogged
              || (priorRttFloor !== null && (
                (stillBacklogged
                  && excessDelayMs >= ACK_SATURATED_EXCESS_DELAY_MS
                  && remainingLagMs >= ACK_SATURATED_EXCESS_DELAY_MS)
                || (!stillBacklogged
                  && busyAnchorIsSend
                  && excessDelayMs >= ACK_SATURATED_BURST_DELAY_MS
                  && busyAckedBytes >= ACK_SATURATED_BURST_MIN_BYTES)
              ));
            const coldStartRate = Math.max(config.pendingLimitBytes, ACK_COLD_START_INFLIGHT_BYTES)
              / ((rttFloor() ?? 0) + MAC_DESKTOP_SYNC_STREAM_ACK_LAG_BUDGET_MS);
            const previous = ackThroughputBytesPerMs;
            const faster = sample > (previous ?? coldStartRate);
            saturatedLowCount = !faster && saturated ? saturatedLowCount + 1 : 0;
            // One late receipt is common on a relay. Require a second
            // saturated window unless backlog or an isolated large transfer
            // already demonstrates the bottleneck.
            const confirmedSlow = saturated && (
              socketBacklogged || saturatedLowCount >= 2
              || remainingLagMs >= MAC_DESKTOP_SYNC_STREAM_ACK_LAG_BUDGET_MS
              || (previous === null && !stillBacklogged && busyAnchorIsSend)
            );
            if (faster || confirmedSlow) {
              const weight = faster ? 0.5 : 0.35;
              ackThroughputBytesPerMs = previous === null ? sample : previous * (1 - weight) + sample * weight;
              ackThroughputAtMs = nowMs;
            }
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
      const drainPending = socketPendingBytes <= SHARED_SOCKET_NOISE_BYTES ? 0 : socketPendingBytes;
      drain.observe(drainPending, nowMs);
      return true;
    },

    noteFrameReceived(keyframe, wireBytes, nowMs) {
      windowReceivedFrames += 1;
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
        if (rateCapEpochAtMs !== null && nowMs - rateCapEpochAtMs >= RATE_CAP_SAMPLE_SETTLE_MS) {
          postCapDeltaWireBytes = postCapDeltaWireBytes === null
            ? wireBytes
            : postCapDeltaWireBytes * 0.7 + wireBytes * 0.3;
          postCapDeltaCount += 1;
        }
      }
      maybeEmitDeliveryReport(nowMs);
    },

    noteFrameSent(keyframe, nowMs) {
      windowSentFrames += 1;
      if (keyframe) windowSentKeyframes += 1;
      maybeEmitDeliveryReport(nowMs);
    },

    noteFrameDropped(nowMs) {
      windowDroppedFrames += 1;
      maybeEmitDeliveryReport(nowMs);
    },

    noteKeyframeDeferred(nowMs) {
      windowDeferredKeyframes += 1;
      maybeEmitDeliveryReport(nowMs);
    },

    noteKeyframeRequested(nowMs) {
      windowKeyframeRequests += 1;
      maybeEmitDeliveryReport(nowMs);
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
      if (inflightWireBytes > 0 && inflightWireBytes + wireBytes > ACK_MAX_INFLIGHT_BYTES) {
        return false;
      }
      const ackLimit = ackInflightLimitBytes(nowMs);
      const kfStillUnacked = lastSentKeyframeAckId !== null
        && lastAckedId < lastSentKeyframeAckId
        && lastSentKeyframeAtMs !== null;
      if (kfStillUnacked) {
        const elapsedMs = Math.max(0, nowMs - lastSentKeyframeAtMs!);
        const nonKfInflight = Math.max(0, inflightWireBytes - lastSentKeyframeWireBytes);
        if (rate !== null && rate > 0) {
          const expectedKfAckMs = lastSentKeyframeWireBytes / rate + (rttFloor() ?? 0) + 150;
          if (elapsedMs <= expectedKfAckMs) {
            // Subtract keyframe bytes already drained onto the wire since send,
            // mirroring `kfRemaining` in the local socket branch.
            const kfDrained = Math.min(lastSentKeyframeWireBytes, elapsedMs * rate);
            const remainingQueueBytes = Math.max(0, inflightWireBytes - kfDrained);
            const estimatedWaitMs = (remainingQueueBytes + wireBytes) / rate;
            return nonKfInflight + wireBytes <= ackLimit
              && estimatedWaitMs <= MAC_DESKTOP_SYNC_STREAM_MAX_QUEUE_WAIT_MS;
          }
        } else {
          // Cold start before throughput is measured: allow deltas behind an
          // initial high-res IDR while within the first RTT + lag budget so a
          // fast high-RTT link doesn't drop frame #2 before the first ACK returns,
          // while capping non-keyframe burst to `pendingLimitBytes` so slow links
          // stay bounded.
          const coldStartWindowMs = (rttFloor() ?? 150) + MAC_DESKTOP_SYNC_STREAM_ACK_LAG_BUDGET_MS;
          const coldStartDeltaCap = Math.min(ackLimit, config.pendingLimitBytes);
          if (elapsedMs <= coldStartWindowMs) {
            return nonKfInflight + wireBytes <= coldStartDeltaCap;
          }
        }
      } else if (
        lastSentKeyframeAckId !== null
        && lastAckedId >= lastSentKeyframeAckId
        && lastSentKeyframeAtMs !== null
        && rate !== null
        && rate > 0
      ) {
        // Right after a large IDR finishes ACKing, deltas queued behind it can
        // momentarily sit past `ACK_LAG_BUDGET_MS` while draining in a burst.
        const elapsedMs = Math.max(0, nowMs - lastSentKeyframeAtMs);
        const kfSerializeMs = lastSentKeyframeWireBytes / rate;
        const oldest = inflight[inflightHead];
        if (
          oldest !== undefined
          && oldest.sentAtMs <= lastSentKeyframeAtMs + kfSerializeMs + 50
          && elapsedMs <= kfSerializeMs + (rttFloor() ?? 0) + 250
          && (inflightWireBytes + wireBytes) / rate <= MAC_DESKTOP_SYNC_STREAM_MAX_QUEUE_WAIT_MS
          && inflightWireBytes + wireBytes <= ackLimit
        ) {
          return true;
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
      const lagMs = currentAckLagMs(nowMs);
      const ackLimit = ackInflightLimitBytes(nowMs);
      const ackResume = ackResumeBytes(nowMs);
      if (droppingFrames) {
        if (lagMs > MAC_DESKTOP_SYNC_STREAM_ACK_RESUME_LAG_MS) return false;
        return inflightWireBytes <= ackResume
          || (sharedWithSibling && inflightWireBytes <= ackLimit && inflightWireBytes + wireBytes <= ackLimit);
      }
      // Healthy periodic keyframe (`droppingFrames === false`): use the steady-state
      // lag budget (not the recovery low-water mark) so normal WAN jitter or BDP
      // in-flight deltas never unnecessarily defer an IDR and break the GOP.
      if (lagMs > MAC_DESKTOP_SYNC_STREAM_ACK_LAG_BUDGET_MS) return false;
      if (inflightWireBytes <= ackResume) return true;
      if (inflightWireBytes + wireBytes <= ackLimit) return true;
      if (inflightWireBytes > ackLimit || inflightWireBytes + wireBytes > ACK_MAX_INFLIGHT_BYTES) {
        return false;
      }
      const rate = measuredRateBytesPerMs(nowMs);
      if (rate !== null && rate > 0) {
        return lagMs <= MAC_DESKTOP_SYNC_STREAM_ACK_LAG_BUDGET_MS * 0.7
          && (inflightWireBytes + wireBytes) / rate <= MAC_DESKTOP_SYNC_STREAM_MAX_QUEUE_WAIT_MS;
      }
      return lagMs <= MAC_DESKTOP_SYNC_STREAM_ACK_RESUME_LAG_MS;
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
      resetFast(nowMs, true);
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
          // On a solo high-refresh interactive stream with unmeasured capacity,
          // cut bitrate first and keep 30 fps instead of halving frame rate
          // before link throughput is known.
          const fallbackFps = config.highRefresh && siblingCount === 1
            ? MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MAX_FPS
            : Math.max(MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MIN_FPS, Math.floor(15 / siblingCount));
          applyCap(
            fallbackFps,
            Math.max(MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MIN_BITRATE_KBPS, Math.round(1_200 / siblingCount)),
            nowMs,
            false,
          );
        }
        return;
      }
      const maxAdaptiveBitrateKbps = config.highRefresh
        ? HIGH_REFRESH_ADAPTIVE_MAX_BITRATE_KBPS
        : MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MAX_BITRATE_KBPS;
      const linkKbps = rate * 8;
      const wireBudgetKbps = (linkKbps * LINK_VIDEO_SHARE) / siblingCount;
      const rawBudgetKbps = Math.max(
        MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MIN_BITRATE_KBPS,
        Math.min(
          maxAdaptiveBitrateKbps,
          Math.round(wireBudgetKbps / WIRE_OVERHEAD_RATIO),
        ),
      );
      let targetBitrateKbps = rawBudgetKbps;
      const settled = rateCapEpochAtMs !== null && nowMs - rateCapEpochAtMs >= RATE_CAP_BITRATE_SETTLE_MS;
      // If congestion persists after a bitrate cap settled (e.g. hardware
      // encoder motion overshoot), tighten bitrate first instead of collapsing
      // FPS while leaving the same bitrate spread over fewer, larger frames.
      if (settled && appliedCapBitrateKbps !== null && targetBitrateKbps >= appliedCapBitrateKbps) {
        targetBitrateKbps = Math.max(
          MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MIN_BITRATE_KBPS,
          Math.round(appliedCapBitrateKbps * 0.75),
        );
      }
      // On a single interactive stream, keep the motion cadence when
      // bandwidth permits 1 Mbps of video. The temporary bitrate reduction
      // above absorbs bursts. Applying it to FPS too makes the next frames
      // larger and prolongs recovery. Still respect an FPS-only driver below.
      const canKeepCadence = config.highRefresh && siblingCount === 1
        && wireBudgetKbps >= 1_000 * WIRE_OVERHEAD_RATIO;
      let targetFps = canKeepCadence
        ? MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MAX_FPS
        : bitrateTierFps(config.highRefresh ? rawBudgetKbps : targetBitrateKbps);
      // If a bitrate cap has settled and post-cap frame sizes still grossly
      // exceed what `appliedCapBitrateKbps / appliedCapFps` predicts (e.g. an
      // FPS-only driver that ignores bitrateKbps), compute sustainable FPS from
      // measured link capacity and observed post-cap delta size.
      const observedDeltaBytes = postCapDeltaCount >= FPS_ONLY_MIN_DELTA_SAMPLES
        ? postCapDeltaWireBytes
        : null;
      if (settled && observedDeltaBytes !== null && appliedCapBitrateKbps !== null) {
        const activeFps = Math.max(1, appliedCapFps ?? MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MAX_FPS);
        const expectedDeltaWireBytes = ((appliedCapBitrateKbps * 1_000) / 8 / activeFps)
          * WIRE_OVERHEAD_RATIO
          * 2.0;
        if (observedDeltaBytes > expectedDeltaWireBytes) {
          const wireBudgetBytesPerSec = (rate * 1_000 * 0.80) / siblingCount;
          const keyframeIntervalSec = Math.max(2.0, avgKeyframeIntervalMs / 1_000);
          const kfBytesPerSec = (avgKeyframeWireBytes ?? 0) / keyframeIntervalSec;
          const deltaBudgetBytesPerSec = Math.max(
            wireBudgetBytesPerSec * 0.4,
            wireBudgetBytesPerSec - kfBytesPerSec,
          );
          const sustainableFps = Math.max(
            MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MIN_FPS,
            Math.min(
              MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MAX_FPS,
              Math.floor(deltaBudgetBytesPerSec / Math.max(512, observedDeltaBytes)),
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
      const ackQuietBytes = Math.max(
        ackResumeBytes(nowMs),
        Math.floor(ackInflightLimitBytes(nowMs) * 0.5),
      );
      if (
        droppingFrames
        || hasDeferredKeyframe
        || socketPendingBytes > socketResumeBytes()
        || (acknowledgements && (
          inflightWireBytes > ackQuietBytes
          || currentAckLagMs(nowMs) > MAC_DESKTOP_SYNC_STREAM_ACK_RESUME_LAG_MS
        ))
      ) {
        return;
      }
      if (lastCongestionAtMs !== null && nowMs - lastCongestionAtMs < raiseQuietMs) return;
      if (lastRateCapChangeAtMs !== null && nowMs - lastRateCapChangeAtMs < RATE_CAP_RAISE_INTERVAL_MS) return;

      const maxAdaptiveBitrateKbps = config.highRefresh
        ? HIGH_REFRESH_ADAPTIVE_MAX_BITRATE_KBPS
        : MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MAX_BITRATE_KBPS;
      const uncapBitrateKbps = config.highRefresh ? HIGH_REFRESH_UNCAP_BITRATE_KBPS : 3_500;
      const currentBitrate = appliedCapBitrateKbps ?? maxAdaptiveBitrateKbps;
      const currentFps = appliedCapFps ?? MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MAX_FPS;
      const rate = measuredRateBytesPerMs(nowMs);
      const siblingCount = Math.max(1, config.siblingCount());
      const measuredBudgetKbps = rate !== null
        ? ((rate * 8 * LINK_VIDEO_SHARE) / siblingCount) / WIRE_OVERHEAD_RATIO
        : null;
      const headroom = measuredBudgetKbps === null || currentBitrate < measuredBudgetKbps * 0.75;
      const factor = headroom ? 1.25 : 1.15;
      const nextBitrate = Math.round(currentBitrate * factor);
      const tierFps = bitrateTierFps(nextBitrate);
      const nextFps = Math.min(
        MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MAX_FPS,
        Math.max(
          currentFps + (headroom ? 4 : 2),
          Math.min(tierFps, Math.round(currentFps * factor)),
        ),
      );
      if (nextBitrate >= uncapBitrateKbps && nextFps >= MAC_DESKTOP_SYNC_STREAM_ADAPTIVE_MAX_FPS) {
        raiseQuietMs = RATE_CAP_RAISE_QUIET_MS;
        applyCap(null, null, nowMs, true);
        return;
      }
      applyCap(
        nextFps,
        Math.min(maxAdaptiveBitrateKbps, nextBitrate),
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
      postCapDeltaWireBytes = null;
      postCapDeltaCount = 0;
      lastChangeWasRaise = false;
      config.onRateCap({ fps: null, bitrateKbps: null });
    },
  };
}
