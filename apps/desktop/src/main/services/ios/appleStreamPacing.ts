/**
 * Pacing for the Apple device stream relay: how far behind a viewer is, when
 * it stops getting delta frames, and the lane's encoder cap.
 *
 * Over the tunnel relay the socket the brain writes to is a loopback pipe, so
 * its `bufferedAmount` stays near zero while frames queue up somewhere between
 * the Mac and the phone. A viewer that sends `{t:"ack",n}` (records received
 * so far) gives the one honest measure of that queue: how long the oldest
 * unacked record has been out, over the best round trip seen lately. On a
 * direct socket, and on a tunnel pipe this process holds itself, the send
 * buffer says the same, so it counts too, also for a viewer that never acks.
 *
 * Three steps, so a slow link does not fill with queued frames:
 * 1. Lag that stays past `APPLE_STREAM_SOFT_LAG_MS` lowers the lane's encoder
 *    cap a little. The viewer loses no frame.
 * 2. Past `APPLE_STREAM_LAG_BUDGET_MS` the viewer stops getting delta frames,
 *    and the cap comes down more.
 * 3. Back within `APPLE_STREAM_RESUME_LAG_MS` it resumes at a keyframe the
 *    relay asks the helper for.
 * A quiet spell raises the cap back.
 *
 * Kept apart from the relay, which owns tickets, sockets and upstreams: this
 * file only does arithmetic on send and ack times.
 */

/** How far behind its best round trip a paced viewer may fall before deltas are skipped. */
export const APPLE_STREAM_LAG_BUDGET_MS = 120;
/** Lag that stays past this lowers the encoder cap before a frame is lost. */
export const APPLE_STREAM_SOFT_LAG_MS = 60;
/** How long the lag must stay past the soft limit: one late ack is not a slow link. */
const SOFT_LAG_SUSTAIN_MS = 50;
/**
 * A keyframe is many times a delta, so it takes longer than the budget to cross
 * a slow link, and the deltas behind it wait too. For this long after one goes
 * out the viewer gets the wider budget. Without it every resume keyframe reads
 * as a new stall, which asks for the next keyframe, and the picture never moves.
 */
const KEYFRAME_SETTLE_MS = 600;
const KEYFRAME_SETTLE_BUDGET_MS = 250;
/**
 * More than this in the socket's own send buffer means the link is not keeping
 * up. How long it stays there is the lag.
 */
const SEND_BUFFER_BUSY_BYTES = 64 * 1024;
/** A skipping viewer resumes, at a keyframe, once it is back within this. */
export const APPLE_STREAM_RESUME_LAG_MS = 60;
/**
 * The lowest encoder cap stalls may push a lane to.
 * Lowered to 200 kbps so weak cellular / 3G (~400 kbps) links still keep
 * headroom for periodic 20x keyframes without falling into keyframe stall loops.
 */
export const APPLE_STREAM_MIN_ADAPTIVE_KBPS = 200;
const STATS_INTERVAL_MS = 1_000;
/** The round-trip floor is the best of the last two windows of this length. */
const RTT_WINDOW_MS = 5_000;
/** A lowered cap gets this long to take effect before the next step down. */
const BITRATE_LOWER_INTERVAL_MS = 2_000;
/** Soft steps are smaller and need less time to show their effect. */
const BITRATE_SOFT_LOWER_INTERVAL_MS = 500;
/** What a soft step leaves of the cap: 18% off. */
const BITRATE_SOFT_LOWER_FACTOR = 0.82;
/** How long without soft lag before a lowered cap may step back up. */
const BITRATE_SOFT_RAISE_QUIET_MS = 5_000;
/** How long without a stall before a lowered cap steps back up, and how often. */
const BITRATE_RAISE_QUIET_MS = 15_000;
const BITRATE_RAISE_MAX_QUIET_MS = 45_000;
const BITRATE_RAISE_INTERVAL_MS = 10_000;
/** Gentle step-up factor near an estimated link ceiling to avoid keyframe-stall oscillation. */
const BITRATE_RAISE_GENTLE_FACTOR = 1.1;
const BITRATE_RAISE_DEFAULT_FACTOR = 1.25;
/** Sends remembered per viewer; a viewer this far behind is skipping anyway. */
const MAX_INFLIGHT_RECORDS = 1_024;
/** Minimum continuously backlogged interval and bytes before trusting a throughput sample. */
const THROUGHPUT_SAMPLE_MIN_MS = 150;
const THROUGHPUT_SAMPLE_MIN_BYTES = 8 * 1024;
/**
 * Excess queueing delay above the RTT floor required before an ACK window
 * counts as bottleneck saturation rather than normal high-RTT source spacing.
 */
const THROUGHPUT_QUEUE_EVIDENCE_MS = 40;
/**
 * Maximum age of a measured throughput sample before it is treated as stale.
 * Prevents an old weak-cellular estimate from dragging down a link that has
 * since recovered to fast Wi-Fi and hits a brief transient radio pause.
 */
const THROUGHPUT_ESTIMATE_MAX_AGE_MS = 10_000;
/** Fraction of estimated link throughput targeted so 20x keyframes stay under lag budget. */
const THROUGHPUT_HEADROOM_FACTOR = 0.65;

/** What one access unit gets. */
export type AppleStreamAdmission = {
  send: boolean;
  /** This call began a stall: the lane's cap should come down. */
  stalled: boolean;
  /** The lag stays past the soft limit: the cap should come down a little. */
  lagging: boolean;
};

export type AppleStreamViewerPacer = {
  /** A record went out on the viewer's socket. Every record, so the count matches the viewer's. */
  recordSent(bytes?: number): void;
  /** `{t:"ack",n}`. Returns false for an ack that cannot be true, which changes nothing. */
  ack(received: number): boolean;
  /** Whether the viewer has acked at all. One that never does is paced by its send buffer alone. */
  readonly acking: boolean;
  /** True while dropping deltas until a keyframe can land on time. */
  readonly skipping: boolean;
  /** Estimated bottleneck delivery rate (kbps) sampled while backlogged, or null if unmeasured. */
  readonly estimatedKbps: number | null;
  /** Skipping, and caught up: the next keyframe would be on time, so ask for one. */
  readonly wantsKeyframe: boolean;
  /** Whether this access unit goes to the viewer now. Records sent before the first ack count. */
  admit(keyframe: boolean): AppleStreamAdmission;
  /**
   * The `{t:"stats"}` note when one is due, else null. The phone reads the
   * round trip and the skip count; the rest is there for whoever reads the
   * socket while diagnosing a slow link.
   */
  takeStats(bitrateKbps: number | null): string | null;
  /** Forget what was out: the viewer was hidden, and nothing it missed says anything about the link now. */
  reset(): void;
};

export function createAppleStreamViewerPacer(
  now: () => number,
  /** Bytes the viewer's socket holds and has not sent. Omit it when the socket cannot say. */
  bufferedBytes: () => number = () => 0,
): AppleStreamViewerPacer {
  /** Sent and not yet acked, oldest at `inflightHead`. */
  let inflight: Array<{ seq: number; at: number; bytes: number }> = [];
  let inflightHead = 0;
  let sent = 0;
  let acked = 0;
  let acking = false;
  let lastRttMs: number | null = null;
  /** Best round trip in the current and the previous `RTT_WINDOW_MS`. */
  let rttMin: number | null = null;
  let rttPrevMin: number | null = null;
  let rttWindowStartedAt = now();
  /** Continuous backlogged delivery window for bottleneck bandwidth estimation. */
  let busyAnchorAt: number | null = null;
  let busyAckedBytes = 0;
  let estimatedKbps: number | null = null;
  let estimatedAt: number | null = null;
  /** Dropping access units until a keyframe can be delivered on time. */
  let skipping = false;
  let skipped = 0;
  let lastStatsAt = now();
  /** Since when the send buffer has held more than `SEND_BUFFER_BUSY_BYTES`. */
  let bufferBusySince: number | null = null;
  /** Since when the lag has been past the soft limit. */
  let softLagSince: number | null = null;
  let lastKeyframeAt: number | null = null;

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
    if (rttMin == null) return rttPrevMin;
    if (rttPrevMin == null) return rttMin;
    return Math.min(rttMin, rttPrevMin);
  };

  const lag = (): number => {
    const oldest = inflight[inflightHead];
    if (!oldest) return 0;
    return Math.max(0, now() - oldest.at - (rttFloor() ?? 0));
  };

  /**
   * The acks' lag or the send buffer's, whichever is worse. Acks count only
   * once a round trip is measured: without a floor every link slower than the
   * budget would look like a stall on its first frame.
   */
  const behindMs = (): number => {
    if (bufferedBytes() > SEND_BUFFER_BUSY_BYTES) bufferBusySince ??= now();
    else bufferBusySince = null;
    return Math.max(
      acking && rttFloor() != null ? lag() : 0,
      bufferBusySince == null ? 0 : now() - bufferBusySince,
    );
  };

  const settlingKeyframe = (): boolean =>
    lastKeyframeAt != null && now() - lastKeyframeAt < KEYFRAME_SETTLE_MS + (rttFloor() ?? 0);

  const recordThroughputSample = (at: number): void => {
    if (busyAnchorAt == null) return;
    const dt = at - busyAnchorAt;
    if (dt < THROUGHPUT_SAMPLE_MIN_MS || busyAckedBytes < THROUGHPUT_SAMPLE_MIN_BYTES) return;
    const sampleKbps = (busyAckedBytes * 8) / dt;
    const isFresh = estimatedKbps != null
      && estimatedAt != null
      && at - estimatedAt <= THROUGHPUT_ESTIMATE_MAX_AGE_MS;
    estimatedKbps = isFresh
      ? estimatedKbps! * 0.6 + sampleKbps * 0.4
      : sampleKbps;
    estimatedAt = at;
    busyAnchorAt = at;
    busyAckedBytes = 0;
  };

  return {
    recordSent(bytes = 0) {
      sent += 1;
      inflight.push({ seq: sent, at: now(), bytes: bytes > 0 ? bytes : 0 });
      if (inflight.length - inflightHead > MAX_INFLIGHT_RECORDS) {
        inflightHead += 1;
        compactInflight();
      }
    },

    ack(received) {
      if (!Number.isFinite(received) || received < 0 || received > sent) return false;
      acking = true;
      if (received <= acked) return true;
      acked = received;
      const at = now();
      let newest: { seq: number; at: number; bytes: number } | undefined;
      let ackedBytesNow = 0;
      while (inflightHead < inflight.length && inflight[inflightHead]!.seq <= received) {
        newest = inflight[inflightHead]!;
        ackedBytesNow += newest.bytes;
        inflightHead += 1;
      }
      const stillBacklogged = inflightHead < inflight.length;
      compactInflight();
      if (!newest) return true;
      const rtt = at - newest.at;
      lastRttMs = rtt;
      if (at - rttWindowStartedAt >= RTT_WINDOW_MS) {
        rttPrevMin = rttMin;
        rttMin = null;
        rttWindowStartedAt = at;
      }
      rttMin = rttMin == null ? rtt : Math.min(rttMin, rtt);
      const floor = rttFloor();
      const queueDelayMs = floor == null ? 0 : Math.max(0, rtt - floor);
      const hasExcessQueueing = queueDelayMs >= THROUGHPUT_QUEUE_EVIDENCE_MS
        || lag() >= THROUGHPUT_QUEUE_EVIDENCE_MS;

      if (busyAnchorAt != null && hasExcessQueueing) {
        busyAckedBytes += ackedBytesNow;
        recordThroughputSample(at);
        if (!stillBacklogged) {
          busyAnchorAt = null;
          busyAckedBytes = 0;
        }
      } else if (stillBacklogged) {
        // Anchor at the latest unqueued ack while more frames are in flight:
        // on a healthy high-RTT pipe this rolls forward without recording
        // source rate as link capacity; once excess queueing builds, later
        // queued bytes over (at - busyAnchorAt) measure wire drain rate.
        busyAnchorAt = at;
        busyAckedBytes = 0;
      } else {
        busyAnchorAt = null;
        busyAckedBytes = 0;
      }
      return true;
    },

    get acking() {
      return acking;
    },

    get skipping() {
      return skipping;
    },

    get estimatedKbps() {
      if (estimatedKbps == null || estimatedAt == null) return null;
      if (now() - estimatedAt > THROUGHPUT_ESTIMATE_MAX_AGE_MS) return null;
      return Math.round(estimatedKbps);
    },

    get wantsKeyframe() {
      return skipping && behindMs() <= APPLE_STREAM_RESUME_LAG_MS;
    },

    admit(keyframe) {
      const behind = behindMs();
      const settling = settlingKeyframe();
      if (behind <= APPLE_STREAM_SOFT_LAG_MS || settling) softLagSince = null;
      else softLagSince ??= now();
      if (!skipping) {
        if (behind > (settling ? KEYFRAME_SETTLE_BUDGET_MS : APPLE_STREAM_LAG_BUDGET_MS)) {
          skipping = true;
          skipped += 1;
          softLagSince = null;
          return { send: false, stalled: true, lagging: false };
        }
        if (keyframe) lastKeyframeAt = now();
        return {
          send: true,
          stalled: false,
          lagging: softLagSince != null && now() - softLagSince >= SOFT_LAG_SUSTAIN_MS,
        };
      }
      // Caught up. Only a keyframe can restart a decoder that missed frames.
      if (keyframe && behind <= APPLE_STREAM_RESUME_LAG_MS) {
        skipping = false;
        lastKeyframeAt = now();
        return { send: true, stalled: false, lagging: false };
      }
      skipped += 1;
      return { send: false, stalled: false, lagging: false };
    },

    takeStats(bitrateKbps) {
      const at = now();
      if (!acking || at - lastStatsAt < STATS_INTERVAL_MS) return null;
      lastStatsAt = at;
      const floor = rttFloor();
      return JSON.stringify({
        t: "stats",
        rttMs: lastRttMs == null ? null : Math.round(lastRttMs),
        baseRttMs: floor == null ? null : Math.round(floor),
        lagMs: Math.round(lag()),
        skipped,
        bitrateKbps,
      });
    },

    reset() {
      inflight = [];
      inflightHead = 0;
      busyAnchorAt = null;
      busyAckedBytes = 0;
      estimatedKbps = null;
      estimatedAt = null;
      skipping = false;
      bufferBusySince = null;
      softLagSince = null;
      lastKeyframeAt = null;
    },
  };
}

export type AppleStreamBitrateCapResult =
  | { status: "applied"; bitrateKbps?: number | null }
  | { status: "unchanged"; bitrateKbps?: number | null }
  | { status: "superseded"; bitrateKbps: number | null }
  | { status: "noop" };

const MIN_PROVIDER_BITRATE_KBPS = 100;
const MAX_PROVIDER_BITRATE_KBPS = 20_000;

function clampProviderBitrateKbps(value: number): number {
  return Math.max(MIN_PROVIDER_BITRATE_KBPS, Math.min(MAX_PROVIDER_BITRATE_KBPS, Math.round(value)));
}

function normalizeReportedBitrateKbps(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return Math.round(value);
}

/**
 * Classify a bitrate-cap reply from either a structured provider or a raw
 * simulator stream status (`{ running, bitrateKbps }`).
 */
export function normalizeAppleStreamBitrateCapResult(
  result: unknown,
  requestedKbps: number,
  priorStatus?: { running?: boolean; bitrateKbps?: number | null } | null,
): AppleStreamBitrateCapResult {
  if (result === false || result === null) return { status: "noop" };
  const targetKbps = clampProviderBitrateKbps(requestedKbps);
  if (result === undefined || result === true) {
    return { status: "applied", bitrateKbps: targetKbps };
  }
  if (typeof result !== "object") return { status: "noop" };
  const record = result as {
    status?: unknown;
    running?: unknown;
    bitrateKbps?: unknown;
  };
  if (record.status === "noop") return { status: "noop" };
  if (record.status === "superseded") {
    return { status: "superseded", bitrateKbps: normalizeReportedBitrateKbps(record.bitrateKbps) };
  }
  if (record.status === "applied" || record.status === "unchanged") {
    const reported = "bitrateKbps" in record ? normalizeReportedBitrateKbps(record.bitrateKbps) : targetKbps;
    return { status: record.status, bitrateKbps: reported };
  }
  if (record.running === false || !("bitrateKbps" in record)) return { status: "noop" };
  const reported = normalizeReportedBitrateKbps(record.bitrateKbps);
  if (reported !== targetKbps) {
    return { status: "superseded", bitrateKbps: reported };
  }
  if (priorStatus?.running && normalizeReportedBitrateKbps(priorStatus.bitrateKbps) === targetKbps) {
    return { status: "unchanged", bitrateKbps: reported };
  }
  return { status: "applied", bitrateKbps: reported };
}

export type AppleStreamBitrateAdapter = {
  /** The cap the lane runs at now, or null when nothing is configured. */
  readonly kbps: number | null;
  /** A viewer stalled: step the cap down, at most once per `BITRATE_LOWER_INTERVAL_MS`. */
  stalled(estimatedKbps?: number | null): void;
  /**
   * A viewer's lag stays past the soft limit: step the cap down a little, at
   * most once per `BITRATE_SOFT_LOWER_INTERVAL_MS`. A stall right after still
   * takes its full step.
   */
  lagging(estimatedKbps?: number | null): void;
  /**
   * Align a recovering lane's cap directly with a freshly measured bottleneck
   * delivery rate before asking for a resume keyframe. Returns true when a cap
   * change was requested (the caller keeps a keyframe fallback until confirmed).
   */
  adaptToThroughput(estimatedKbps: number | null): boolean;
  /** Confirm that an applied cap request (`generation`) was accepted by the helper. */
  confirmApplied(generation: number): void;
  /** Reconcile a superseded cap request (`generation`) with the cap reported by the service. */
  reconcileApplied(generation: number, reportedKbps: number | null): void;
  /** Roll back an unconfirmed cap request (`generation`) that failed or was a no-op. */
  rejectApplied(generation: number): void;
  /** Called as acks arrive: a quiet link earns back a quarter at a time. */
  maybeRaise(): void;
  /** Nobody paced is watching any more: put the configured cap back. */
  restore(): void;
  /** The capture went away; the next one starts at the configured cap. */
  forget(): void;
};

/**
 * The lane's encoder cap under pacing.
 *
 * Skipping alone cannot fix a link slower than the encoder: every resume
 * starts with a keyframe the link then queues behind, so the viewer stutters
 * between stalls. A lower cap is what makes it smooth again. The cap is the
 * lane's, so it also reaches the Mac's own view while a remote viewer is
 * attached, as the remote cap already did.
 */
export function createAppleStreamBitrateAdapter(deps: {
  now: () => number;
  /** The configured remote cap, the ceiling to climb back to. */
  ceilingKbps: () => number | null;
  /** Re-cap the running capture. `kbps` is always a real cap. */
  apply: (kbps: number, generation: number) => void;
  /** The shortest time between two steps down, when an encoder needs longer than the default to take one. */
  lowerIntervalMs?: number;
}): AppleStreamBitrateAdapter {
  const lowerIntervalMs = Math.max(BITRATE_LOWER_INTERVAL_MS, deps.lowerIntervalMs ?? 0);
  /** Last cap confirmed by the helper below the configured ceiling; null when untouched. */
  let confirmedAdaptiveKbps: number | null = null;
  /** Single in-flight cap RPC awaiting helper settlement, or null when idle. */
  let inFlightRequest: { generation: number; kbps: number | null; raised: boolean } | null = null;
  /** Latest queued cap target (including restore as `kbps: null`) waiting on `inFlightRequest`. */
  let queuedRequest: { kbps: number | null; raised: boolean; soft: boolean } | null = null;
  let nextGeneration = 0;
  let lastStallAt: number | null = null;
  let lastChangeAt: number | null = null;
  /** True when the most recent confirmed or in-flight cap change was an upward probe. */
  let lastChangeWasRaise = false;
  let lastSoftLagAt: number | null = null;
  /** The last cap change was a soft step, which does not hold back a stall's step. */
  let lastChangeWasSoft = false;
  /** Backoff quiet period after an upward probe stalls, to curb oscillation. */
  let raiseQuietMs = BITRATE_RAISE_QUIET_MS;
  /** Most recent throughput-derived sustainable cap, if any. */
  let knownThroughputCapKbps: number | null = null;

  const activeAdaptiveKbps = (): number | null => {
    if (queuedRequest !== null) return queuedRequest.kbps;
    if (inFlightRequest !== null) return inFlightRequest.kbps;
    return confirmedAdaptiveKbps;
  };

  const dispatch = (kbps: number | null, raised = false, soft = false): void => {
    if (inFlightRequest !== null) {
      // Serialize helper cap RPCs: keep only the latest target (including restore)
      // so an in-flight lower cap cannot be forgotten or raced by a newer request.
      queuedRequest = { kbps, raised, soft };
      lastChangeAt = deps.now();
      lastChangeWasRaise = raised;
      lastChangeWasSoft = soft;
      return;
    }
    if (kbps === confirmedAdaptiveKbps) return;
    const target = kbps ?? deps.ceilingKbps();
    if (target == null) return;
    nextGeneration += 1;
    const generation = nextGeneration;
    inFlightRequest = { generation, kbps, raised };
    lastChangeAt = deps.now();
    lastChangeWasRaise = raised;
    lastChangeWasSoft = soft;
    deps.apply(target, generation);
  };

  const flushQueued = (): void => {
    if (inFlightRequest !== null || queuedRequest === null) return;
    const next = queuedRequest;
    queuedRequest = null;
    dispatch(next.kbps, next.raised, next.soft);
  };

  const targetFromThroughput = (estimatedKbps: number | null | undefined): number | null => {
    if (estimatedKbps == null || !Number.isFinite(estimatedKbps) || estimatedKbps <= 0) return null;
    return Math.max(APPLE_STREAM_MIN_ADAPTIVE_KBPS, Math.round(estimatedKbps * THROUGHPUT_HEADROOM_FACTOR));
  };

  /** The last raise went past what the link holds: wait longer before the next one. */
  const noteOvershoot = (at: number): void => {
    if (!lastChangeWasRaise) return;
    lastStallAt = at;
    raiseQuietMs = Math.min(BITRATE_RAISE_MAX_QUIET_MS, Math.round(raiseQuietMs * 1.75));
    lastChangeWasRaise = false;
  };

  return {
    get kbps() {
      return confirmedAdaptiveKbps ?? deps.ceilingKbps();
    },

    lagging(estimatedKbps = null) {
      const at = deps.now();
      lastSoftLagAt = at;
      noteOvershoot(at);
      if (lastChangeAt != null && at - lastChangeAt < BITRATE_SOFT_LOWER_INTERVAL_MS) return;
      const ceiling = deps.ceilingKbps();
      if (ceiling == null) return;
      const current = activeAdaptiveKbps() ?? ceiling;
      // The link carries more than the cap, so the lag is the radio, not the rate.
      const throughputTarget = targetFromThroughput(estimatedKbps);
      if (throughputTarget != null && throughputTarget >= current) return;
      const next = Math.max(APPLE_STREAM_MIN_ADAPTIVE_KBPS, Math.round(current * BITRATE_SOFT_LOWER_FACTOR));
      if (next < current) dispatch(next, false, true);
    },

    stalled(estimatedKbps = null) {
      const at = deps.now();
      noteOvershoot(at);
      lastStallAt = at;
      if (lastChangeAt != null && !lastChangeWasSoft && at - lastChangeAt < lowerIntervalMs) return;
      const ceiling = deps.ceilingKbps();
      if (ceiling == null) return;
      const current = activeAdaptiveKbps() ?? ceiling;
      const throughputTarget = targetFromThroughput(estimatedKbps);
      if (throughputTarget != null) knownThroughputCapKbps = throughputTarget;
      // If measured throughput already exceeds the current cap with headroom,
      // the stall was a transient radio pause rather than insufficient bandwidth.
      if (throughputTarget != null && throughputTarget >= current) return;
      const multiplicative = Math.max(APPLE_STREAM_MIN_ADAPTIVE_KBPS, Math.round(current * 0.6));
      const next = throughputTarget != null ? Math.min(multiplicative, throughputTarget) : multiplicative;
      if (next < current) dispatch(next, false);
    },

    adaptToThroughput(estimatedKbps) {
      const ceiling = deps.ceilingKbps();
      if (ceiling == null) return false;
      const throughputTarget = targetFromThroughput(estimatedKbps);
      if (throughputTarget == null) return false;
      knownThroughputCapKbps = throughputTarget;
      const current = activeAdaptiveKbps() ?? ceiling;
      // Only jump straight down when the current cap is meaningfully above the
      // sustainable throughput target (avoids unnecessary encoder rebuilds).
      if (throughputTarget >= Math.round(current * 0.85)) return false;
      const at = deps.now();
      // The step the stall took is still on its way: judge the link after it.
      if (deps.lowerIntervalMs != null && lastChangeAt != null && at - lastChangeAt < lowerIntervalMs) return false;
      lastStallAt = at;
      dispatch(throughputTarget, false);
      return true;
    },

    confirmApplied(generation) {
      if (inFlightRequest == null || inFlightRequest.generation !== generation) return;
      confirmedAdaptiveKbps = inFlightRequest.kbps;
      inFlightRequest = null;
      flushQueued();
    },

    reconcileApplied(generation, reportedKbps) {
      if (inFlightRequest == null || inFlightRequest.generation !== generation) return;
      const ceiling = deps.ceilingKbps();
      const normalized = normalizeReportedBitrateKbps(reportedKbps);
      confirmedAdaptiveKbps = normalized != null && (ceiling == null || normalized !== ceiling)
        ? normalized
        : null;
      inFlightRequest = null;
      lastChangeWasRaise = false;
      flushQueued();
    },

    rejectApplied(generation) {
      if (inFlightRequest == null || inFlightRequest.generation !== generation) return;
      inFlightRequest = null;
      lastChangeWasRaise = false;
      flushQueued();
    },

    maybeRaise() {
      if (inFlightRequest != null || queuedRequest != null || confirmedAdaptiveKbps == null) return;
      const at = deps.now();
      if (lastStallAt != null && at - lastStallAt < raiseQuietMs) return;
      if (lastSoftLagAt != null && at - lastSoftLagAt < BITRATE_SOFT_RAISE_QUIET_MS) return;
      if (lastChangeAt != null && at - lastChangeAt < BITRATE_RAISE_INTERVAL_MS) return;
      const ceiling = deps.ceilingKbps();
      if (ceiling == null) return;
      const nearKnownLimit = knownThroughputCapKbps != null
        && confirmedAdaptiveKbps >= Math.round(knownThroughputCapKbps * 0.85);
      const factor = nearKnownLimit ? BITRATE_RAISE_GENTLE_FACTOR : BITRATE_RAISE_DEFAULT_FACTOR;
      const next = Math.round(confirmedAdaptiveKbps * factor);
      if (next >= ceiling) {
        raiseQuietMs = BITRATE_RAISE_QUIET_MS;
        knownThroughputCapKbps = null;
        dispatch(null, true);
      } else {
        dispatch(next, true);
      }
    },

    restore() {
      if (activeAdaptiveKbps() != null) {
        raiseQuietMs = BITRATE_RAISE_QUIET_MS;
        knownThroughputCapKbps = null;
        dispatch(null, false);
      }
    },

    forget() {
      confirmedAdaptiveKbps = null;
      inFlightRequest = null;
      queuedRequest = null;
      nextGeneration += 1;
      lastStallAt = null;
      lastChangeAt = null;
      lastChangeWasRaise = false;
      lastSoftLagAt = null;
      lastChangeWasSoft = false;
      raiseQuietMs = BITRATE_RAISE_QUIET_MS;
      knownThroughputCapKbps = null;
    },
  };
}
