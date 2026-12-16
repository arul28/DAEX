// Run from repo root:
//   node --import apps/ade-cli/node_modules/tsx/dist/loader.mjs scripts/perf/service/mac-desktop-sync-stream.bench.mts
// or from apps/ade-cli:
//   node --import tsx ../../scripts/perf/service/mac-desktop-sync-stream.bench.mts
//
// Deterministic virtual-clock benchmark for:
//   1. `macDesktopSyncStream.ts` (desktop-to-iPhone / hosted-web H.264 stream
//      over the shared sync WebSocket, competing with control & chat traffic)
//   2. `appleStreamRelay.ts` + `appleStreamPacing.ts` (dedicated Apple device
//      stream WebSocket with ACK-driven pacing & adaptive encoder cap)
//
// Zero wall-clock timers: every event runs on a deterministic discrete-event
// clock so Before/After comparisons are bit-for-bit reproducible.
//
// Limitations of this model (documented for honest interpretation):
// - Models a single FIFO link with fixed rate + one-way delay + optional
//   periodic radio stalls; does not model TCP slow-start, CUBIC/BBR cwnd,
//   packet loss/RTO, TLS framing, or Cloudflare Durable Object relay buffering
//   where local loopback `ws.bufferedAmount` stays near zero.
// - Mac Desktop encoder bitrate is fixed (driver exposes FPS, not live kbps
//   re-capping), so `macDesktopSyncStream` can only shape wire traffic via
//   frame/keyframe backpressure on the shared sync socket.
// - H.264 validity is verified structurally (config + GOP reference chain +
//   real `createH264FrameGate`), not through VideoToolbox / WebCodecs decode.

import {
  VIDEO_RECORD_FLAG_KEYFRAME,
  VIDEO_RECORD_HEADER_BYTES,
  VIDEO_RECORD_MAGIC,
  VIDEO_RECORD_TYPE_ACCESS_UNIT,
  VIDEO_RECORD_TYPE_CONFIG,
} from "../../../apps/desktop/src/shared/types/videoRecords";
import type { SyncMacDesktopStreamRecordPayload } from "../../../apps/desktop/src/shared/types/sync";
import { encodeVideoRecord } from "../../../apps/desktop/src/main/services/media/videoRecords";
import {
  createMacDesktopSyncStream,
  type MacDesktopSyncStreamReader,
} from "../../../apps/desktop/src/main/services/macDesktop/macDesktopSyncStream";
import { createH264FrameGate } from "../../../apps/desktop/src/renderer/components/device/h264FrameGate";
import {
  createAppleStreamRelay,
  type AppleStreamUpstream,
  type AppleStreamViewerSocket,
} from "../../../apps/desktop/src/main/services/ios/appleStreamRelay";

const PEER_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
const CHAT_ACTIVE_BG_BACKPRESSURE_BYTES = 512 * 1024;
const DURATION_MS = Number(process.env.DURATION_MS ?? 30_000);

const noopLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

// ---------------------------------------------------------------------------
// Deterministic virtual clock + priority event queue
// ---------------------------------------------------------------------------

type ScheduledEvent = {
  id: number;
  at: number;
  fn: () => void;
  cancelled: boolean;
};

class VirtualClock {
  nowMs = 0;
  private nextId = 1;
  private queue: ScheduledEvent[] = [];

  schedule(delayMs: number, fn: () => void): ScheduledEvent {
    const ev: ScheduledEvent = {
      id: this.nextId++,
      at: this.nowMs + Math.max(0, delayMs),
      fn,
      cancelled: false,
    };
    this.insert(ev);
    return ev;
  }

  scheduleAt(atMs: number, fn: () => void): ScheduledEvent {
    const ev: ScheduledEvent = {
      id: this.nextId++,
      at: Math.max(this.nowMs, atMs),
      fn,
      cancelled: false,
    };
    this.insert(ev);
    return ev;
  }

  cancel(ev: ScheduledEvent | null | undefined): void {
    if (ev) ev.cancelled = true;
  }

  private insert(ev: ScheduledEvent): void {
    let lo = 0;
    let hi = this.queue.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const item = this.queue[mid]!;
      if (item.at < ev.at || (item.at === ev.at && item.id < ev.id)) lo = mid + 1;
      else hi = mid;
    }
    this.queue.splice(lo, 0, ev);
  }

  runUntil(endMs: number): void {
    while (this.queue.length > 0 && this.queue[0]!.at <= endMs) {
      const ev = this.queue.shift()!;
      if (ev.cancelled) continue;
      this.nowMs = ev.at;
      ev.fn();
    }
    if (this.nowMs < endMs) this.nowMs = endMs;
  }

  drain(maxEndMs: number): void {
    while (this.queue.length > 0 && this.queue[0]!.at <= maxEndMs) {
      const ev = this.queue.shift()!;
      if (ev.cancelled) continue;
      this.nowMs = ev.at;
      ev.fn();
    }
  }
}

function percentile(values: number[], q: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!);
}

function maxOf(values: number[]): number | null {
  if (values.length === 0) return null;
  let m = values[0]!;
  for (let i = 1; i < values.length; i += 1) {
    if (values[i]! > m) m = values[i]!;
  }
  return Math.round(m);
}

// ---------------------------------------------------------------------------
// Simulated FIFO link with continuous byte-level bufferedAmount accounting
// ---------------------------------------------------------------------------

type StallSpec = { everyMs: number; ms: number };

type QueuedPacket = {
  bytes: number;
  txStartMs: number;
  txEndMs: number;
  deliverAtMs: number;
};

class SimulatedLink {
  private readonly clock: VirtualClock;
  private readonly linkBytesPerMs: number;
  private readonly oneWayMs: number;
  private readonly stall: StallSpec | undefined;
  private wireFreeAt = 0;
  private inflight: QueuedPacket[] = [];
  peakBufferedBytes = 0;

  constructor(clock: VirtualClock, linkKbps: number, oneWayMs: number, stall?: StallSpec) {
    this.clock = clock;
    this.linkBytesPerMs = linkKbps / 8; // kilobits/s === bits/ms => /8 = bytes/ms
    this.oneWayMs = oneWayMs;
    this.stall = stall;
  }

  /** Next time at or after `at` when the radio/link is not stalled. */
  awake(at: number): number {
    if (!this.stall) return at;
    const phase = at % this.stall.everyMs;
    return phase < this.stall.ms ? at + (this.stall.ms - phase) : at;
  }

  /** Advance serialization over stall windows accurately. */
  private finishTxAt(startAt: number, bytes: number): number {
    let remaining = bytes;
    let t = this.awake(startAt);
    if (!this.stall) {
      return t + remaining / this.linkBytesPerMs;
    }
    while (remaining > 0) {
      const phase = t % this.stall.everyMs;
      const untilNextStall = this.stall.everyMs - phase;
      const canSend = untilNextStall * this.linkBytesPerMs;
      if (remaining <= canSend) {
        return t + remaining / this.linkBytesPerMs;
      }
      remaining -= canSend;
      t = t + untilNextStall + this.stall.ms;
    }
    return t;
  }

  /** Bytes currently still unsent on the host side (mirrors `ws.bufferedAmount`). */
  bufferedAmount(): number {
    const now = this.clock.nowMs;
    while (this.inflight.length > 0 && this.inflight[0]!.txEndMs <= now) {
      this.inflight.shift();
    }
    let total = 0;
    for (const pkt of this.inflight) {
      if (now <= pkt.txStartMs) {
        total += pkt.bytes;
      } else {
        const span = Math.max(0.001, pkt.txEndMs - pkt.txStartMs);
        const fracRemaining = Math.max(0, (pkt.txEndMs - now) / span);
        total += Math.ceil(pkt.bytes * fracRemaining);
      }
    }
    return total;
  }

  enqueue(bytes: number, onArrive: () => void): { txEndMs: number; deliverAtMs: number } {
    const now = this.clock.nowMs;
    const txStartMs = this.awake(Math.max(now, this.wireFreeAt));
    const txEndMs = this.finishTxAt(txStartMs, bytes);
    this.wireFreeAt = txEndMs;
    const deliverAtMs = txEndMs + this.oneWayMs;
    this.inflight.push({ bytes, txStartMs, txEndMs, deliverAtMs });
    const current = this.bufferedAmount();
    if (current > this.peakBufferedBytes) this.peakBufferedBytes = current;
    this.clock.scheduleAt(deliverAtMs, onArrive);
    return { txEndMs, deliverAtMs };
  }
}

// ---------------------------------------------------------------------------
// Part 1: Mac Desktop sync stream benchmark (shared WebSocket with control+chat)
// ---------------------------------------------------------------------------

type MacDesktopScenario = {
  name: string;
  linkKbps: number;
  oneWayMs: number;
  fps: number;
  keyframeIntervalMs: number;
  keyframeRawBytes: number;
  deltaRawBytes: number;
  stall?: StallSpec;
};

const MAC_DESKTOP_SCENARIOS: MacDesktopScenario[] = [
  {
    name: "3g_400kbps_200ms",
    linkKbps: 400,
    oneWayMs: 200,
    fps: 30,
    keyframeIntervalMs: 2_000,
    keyframeRawBytes: 90_000,
    deltaRawBytes: 7_000,
  },
  {
    name: "weak_lte_1000kbps_60ms",
    linkKbps: 1_000,
    oneWayMs: 60,
    fps: 30,
    keyframeIntervalMs: 2_000,
    keyframeRawBytes: 90_000,
    deltaRawBytes: 7_000,
  },
  {
    name: "congested_wifi_2000kbps_stall",
    linkKbps: 2_000,
    oneWayMs: 25,
    fps: 30,
    keyframeIntervalMs: 2_000,
    keyframeRawBytes: 90_000,
    deltaRawBytes: 7_000,
    stall: { everyMs: 2_000, ms: 250 },
  },
  {
    name: "mid_5000kbps_20ms",
    linkKbps: 5_000,
    oneWayMs: 20,
    fps: 30,
    keyframeIntervalMs: 2_000,
    keyframeRawBytes: 90_000,
    deltaRawBytes: 7_000,
  },
  {
    name: "lan_20000kbps_5ms",
    linkKbps: 20_000,
    oneWayMs: 5,
    fps: 30,
    keyframeIntervalMs: 2_000,
    keyframeRawBytes: 90_000,
    deltaRawBytes: 7_000,
  },
  {
    name: "retina_keyframe_1000kbps_60ms",
    linkKbps: 1_000,
    oneWayMs: 60,
    fps: 30,
    keyframeIntervalMs: 2_000,
    keyframeRawBytes: 150_000,
    deltaRawBytes: 8_000,
  },
];

function makeTaggedPayload(rawBytes: number, sourceIdx: number, capturedAtMs: number): Buffer {
  const buf = Buffer.alloc(Math.max(12, rawBytes), 0x41);
  buf.writeUInt32BE(sourceIdx, 0);
  buf.writeUInt32BE(Math.round(capturedAtMs) >>> 0, 4);
  return buf;
}

async function runMacDesktopScenario(scenario: MacDesktopScenario): Promise<Record<string, unknown>> {
  const clock = new VirtualClock();
  const link = new SimulatedLink(clock, scenario.linkKbps, scenario.oneWayMs, scenario.stall);

  let chunkHandler: ((chunk: Buffer) => void) | null = null;
  const fakeReader: MacDesktopSyncStreamReader = {
    onChunk(cb) { chunkHandler = cb; },
    onEnd() {},
    onError() {},
    close() {},
  };

  // Wire the production fan-out with deterministic virtual clock & timers.
  const stream = createMacDesktopSyncStream({
    logger: noopLogger,
    startStream: async () => ({
      url: "http://127.0.0.1:9/mac-desktop/stream?lane=bench&token=t",
      width: 1920,
      height: 1080,
      codec: "avc1.640032",
    }),
    releaseOwner: () => {},
    now: () => clock.nowMs,
    openReader: () => fakeReader,
    ...({
      setTimer: (cb: () => void, ms: number) => clock.schedule(ms, cb),
      clearTimer: (handle: unknown) => clock.cancel(handle as ScheduledEvent),
    } as Record<string, unknown>),
  });

  // Receiver state: real H264FrameGate + independent GOP dependency validator.
  const gate = createH264FrameGate();
  let lastDecodedSourceIdx = -1;
  let hostLastSentSourceIdx = -1;
  let hostOrphanDeltas = 0;
  let undecodable = 0;
  let deliveredFrames = 0;
  let deliveredKeyframes = 0;
  let deliveredFramesSecondHalf = 0;
  const videoLatenciesMs: number[] = [];
  const videoLatenciesSecondHalfMs: number[] = [];
  const controlLatenciesMs: number[] = [];
  const chatLatenciesMs: number[] = [];
  let controlSent = 0;
  let chatSent = 0;
  let chatDroppedAt4MiB = 0;
  let videoRefusedAt4MiB = 0;
  let samplesAbove512KiB = 0;
  let samplesAbove4MiB = 0;
  let bufferSamples = 0;

  // Shared sync WebSocket sink (mirrors `syncHostService.ts` send() + pendingBytes()).
  const sink = {
    connectionId: "conn-bench",
    sendRecord(record: SyncMacDesktopStreamRecordPayload): boolean {
      const pending = link.bufferedAmount();
      if (pending >= PEER_BACKPRESSURE_BYTES) {
        videoRefusedAt4MiB += 1;
        return false;
      }
      const wireBytes = Buffer.byteLength(JSON.stringify({ type: "macDesktop.streamRecord", payload: record }));
      if (record.kind === "frame") {
        const raw = Buffer.from(record.data, "base64");
        const sourceIdx = raw.readUInt32BE(0);
        if (!record.keyframe && sourceIdx !== hostLastSentSourceIdx + 1) {
          hostOrphanDeltas += 1;
        }
        hostLastSentSourceIdx = sourceIdx;
      }
      link.enqueue(wireBytes, () => {
        if (record.kind === "config") {
          gate.reset();
          return;
        }
        const raw = Buffer.from(record.data, "base64");
        const sourceIdx = raw.readUInt32BE(0);
        const capturedAtMs = raw.readUInt32BE(4);
        const allowed = gate.shouldDeliver(record.keyframe, record.seq);
        if (!allowed) return;
        if (!record.keyframe && sourceIdx !== lastDecodedSourceIdx + 1) {
          undecodable += 1;
        }
        lastDecodedSourceIdx = sourceIdx;
        deliveredFrames += 1;
        if (record.keyframe) deliveredKeyframes += 1;
        const latencyMs = clock.nowMs - capturedAtMs;
        videoLatenciesMs.push(latencyMs);
        if (capturedAtMs >= DURATION_MS / 2) {
          deliveredFramesSecondHalf += 1;
          videoLatenciesSecondHalfMs.push(latencyMs);
        }
      });
      return true;
    },
    sendEnded() {},
    pendingBytes: () => link.bufferedAmount(),
  };

  await stream.subscribe({
    laneId: "bench",
    subscriptionId: "sub-bench",
    connectionId: "conn-bench",
    sink,
  });

  // Push config record at t=0.
  const configBuf = Buffer.from(encodeVideoRecord(
    VIDEO_RECORD_TYPE_CONFIG,
    Buffer.from(JSON.stringify({ codec: "avc1.640032", width: 1920, height: 1080, annexB: true }), "utf8"),
  ));
  chunkHandler!(configBuf);

  // Schedule 30 fps video frames over DURATION_MS.
  const frameIntervalMs = 1_000 / scenario.fps;
  let sourceIdx = 0;
  let lastKeyframeMs = -scenario.keyframeIntervalMs;
  for (let t = 0; t < DURATION_MS; t += frameIntervalMs) {
    const capturedAt = Math.round(t);
    const isKeyframe = capturedAt - lastKeyframeMs >= scenario.keyframeIntervalMs;
    if (isKeyframe) lastKeyframeMs = capturedAt;
    const idx = sourceIdx++;
    const payload = makeTaggedPayload(
      isKeyframe ? scenario.keyframeRawBytes : scenario.deltaRawBytes,
      idx,
      capturedAt,
    );
    const encoded = Buffer.from(encodeVideoRecord(VIDEO_RECORD_TYPE_ACCESS_UNIT, payload, { keyframe: isKeyframe }));
    clock.scheduleAt(capturedAt, () => {
      chunkHandler!(encoded);
    });
  }

  // Schedule competing control commands/replies (required sends: input replies,
  // lease renewals, heartbeats) every 250 ms (~280 B wire).
  for (let t = 125; t < DURATION_MS; t += 250) {
    clock.scheduleAt(t, () => {
      const sentAt = clock.nowMs;
      controlSent += 1;
      link.enqueue(280, () => {
        controlLatenciesMs.push(clock.nowMs - sentAt);
      });
    });
  }

  // Schedule competing chat / sync traffic every 200 ms (~650 B chat_event;
  // plus an 8 KiB changeset every 2 s). Dropped at 4 MiB just like syncHostService.
  for (let t = 100; t < DURATION_MS; t += 200) {
    const bytes = t % 2_000 === 0 ? 8_192 : 650;
    clock.scheduleAt(t, () => {
      const sentAt = clock.nowMs;
      const pending = link.bufferedAmount();
      if (pending >= PEER_BACKPRESSURE_BYTES) {
        chatDroppedAt4MiB += 1;
        return;
      }
      chatSent += 1;
      link.enqueue(bytes, () => {
        chatLatenciesMs.push(clock.nowMs - sentAt);
      });
    });
  }

  // Sample socket buffer depth every 100 ms.
  for (let t = 0; t < DURATION_MS; t += 100) {
    clock.scheduleAt(t, () => {
      const b = link.bufferedAmount();
      bufferSamples += 1;
      if (b >= CHAT_ACTIVE_BG_BACKPRESSURE_BYTES) samplesAbove512KiB += 1;
      if (b >= PEER_BACKPRESSURE_BYTES) samplesAbove4MiB += 1;
    });
  }

  clock.runUntil(DURATION_MS);
  // Let any in-flight bytes finish arriving so tail latency is accurately captured.
  clock.drain(DURATION_MS + 180_000);
  const droppedFrames = stream.droppedFrameCount("sub-bench");
  stream.dispose();

  return {
    suite: "macDesktopSyncStream",
    scenario: scenario.name,
    linkKbps: scenario.linkKbps,
    oneWayMs: scenario.oneWayMs,
    video: {
      sourceFrames: sourceIdx,
      deliveredFrames,
      deliveredKeyframes,
      droppedFrames,
      secondHalfFps: +(deliveredFramesSecondHalf / (DURATION_MS / 2_000)).toFixed(1),
      latencyMs: {
        p50: percentile(videoLatenciesSecondHalfMs, 0.5),
        p90: percentile(videoLatenciesSecondHalfMs, 0.9),
        p99: percentile(videoLatenciesSecondHalfMs, 0.99),
        max: maxOf(videoLatenciesMs),
      },
      hostOrphanDeltas,
      undecodable,
      refusedAt4MiB: videoRefusedAt4MiB,
    },
    control: {
      sent: controlSent,
      latencyMs: {
        p50: percentile(controlLatenciesMs, 0.5),
        p90: percentile(controlLatenciesMs, 0.9),
        p99: percentile(controlLatenciesMs, 0.99),
        max: maxOf(controlLatenciesMs),
      },
    },
    chat: {
      sent: chatSent,
      droppedAt4MiB: chatDroppedAt4MiB,
      latencyMs: {
        p50: percentile(chatLatenciesMs, 0.5),
        p90: percentile(chatLatenciesMs, 0.9),
        p99: percentile(chatLatenciesMs, 0.99),
      },
    },
    socket: {
      peakBufferedKiB: Math.round(link.peakBufferedBytes / 1024),
      pctTimeAbove512KiB: +((samplesAbove512KiB * 100) / Math.max(1, bufferSamples)).toFixed(1),
      pctTimeAbove4MiB: +((samplesAbove4MiB * 100) / Math.max(1, bufferSamples)).toFixed(1),
    },
  };
}

// ---------------------------------------------------------------------------
// Part 2: Deterministic Apple stream pacing benchmark (virtual clock)
// ---------------------------------------------------------------------------

type AppleScenario = {
  name: string;
  viewers: Array<{
    label: string;
    paced: boolean;
    linkKbps: number;
    oneWayMs: number;
    stall?: StallSpec;
  }>;
};

const APPLE_SCENARIOS: AppleScenario[] = [
  {
    name: "apple_unpaced_1000kbps_40ms",
    viewers: [{ label: "unpaced", paced: false, linkKbps: 1_000, oneWayMs: 40 }],
  },
  {
    name: "apple_paced_1000kbps_40ms",
    viewers: [{ label: "phone", paced: true, linkKbps: 1_000, oneWayMs: 40 }],
  },
  {
    name: "apple_paced_600kbps_120ms",
    viewers: [{ label: "phone", paced: true, linkKbps: 600, oneWayMs: 120 }],
  },
  {
    name: "apple_paced_400kbps_200ms_3g",
    viewers: [{ label: "phone", paced: true, linkKbps: 400, oneWayMs: 200 }],
  },
  {
    name: "apple_paced_5000kbps_20ms",
    viewers: [{ label: "phone", paced: true, linkKbps: 5_000, oneWayMs: 20 }],
  },
  {
    name: "apple_paced_20000kbps_5ms_wifi_stall",
    viewers: [{ label: "phone", paced: true, linkKbps: 20_000, oneWayMs: 5, stall: { everyMs: 2_000, ms: 250 } }],
  },
  {
    name: "apple_multi_viewer_lan_and_600kbps",
    viewers: [
      { label: "lan", paced: true, linkKbps: 20_000, oneWayMs: 5 },
      { label: "phone_600", paced: true, linkKbps: 600, oneWayMs: 120 },
    ],
  },
];

function appleRecord(type: number, size: number, keyframe: boolean, seq = 0): Uint8Array {
  const payloadLen = Math.max(size, 4);
  const bytes = new Uint8Array(VIDEO_RECORD_HEADER_BYTES + payloadLen);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, VIDEO_RECORD_MAGIC, false);
  view.setUint8(4, type);
  view.setUint8(5, keyframe ? VIDEO_RECORD_FLAG_KEYFRAME : 0);
  view.setUint32(8, payloadLen, false);
  view.setUint32(12, seq, false);
  return bytes;
}

async function runAppleScenario(scenario: AppleScenario): Promise<Record<string, unknown>> {
  const clock = new VirtualClock();
  const fps = 60;
  const capKbps = 2_500;
  const keyframeFactor = 20;

  let encoderKbps = capKbps;
  let forceKeyframe = true;
  let feed: ((chunk: Uint8Array) => void) | null = null;
  let readers = 0;
  const caps: number[] = [];

  const connect = (): AppleStreamUpstream => {
    readers += 1;
    const isProbe = readers > 1;
    if (isProbe) forceKeyframe = true;
    return {
      onData: (listener) => {
        if (isProbe) clock.schedule(20, () => listener(new Uint8Array(1)));
        else feed = listener;
      },
      onEnd: () => {},
      close: () => {},
    };
  };

  const relay = createAppleStreamRelay({
    openSource: async () => ({ url: "loopback", token: "token" }),
    closeSource: async () => {},
    connect,
    now: () => clock.nowMs,
    bitrateCapKbps: () => capKbps,
    applyBitrateCap: async ({ bitrateKbps }) => {
      caps.push(bitrateKbps);
      encoderKbps = bitrateKbps;
      forceKeyframe = true;
    },
  });

  const viewerStates = scenario.viewers.map((spec) => {
    const link = new SimulatedLink(clock, spec.linkKbps, spec.oneWayMs, spec.stall);
    const listeners: Array<(data: unknown, isBinary?: boolean) => void> = [];
    const lateDelays: number[] = [];
    let received = 0;
    let awaitingKeyframe = true;
    let lastSeq = 0;
    let undecodable = 0;
    let skipped = 0;

    const socket = {
      send(data: Uint8Array | string) {
        const sentAt = clock.nowMs;
        const bytes = typeof data === "string" ? data.length : data.byteLength;
        link.enqueue(bytes, () => {
          if (typeof data === "string") {
            const parsed = JSON.parse(data) as { t?: string; skipped?: number };
            if (parsed.t === "stats" && typeof parsed.skipped === "number") {
              skipped = parsed.skipped;
            }
            return;
          }
          received += 1;
          if (data[4] === VIDEO_RECORD_TYPE_ACCESS_UNIT) {
            const seq = new DataView(data.buffer, data.byteOffset).getUint32(12, false);
            if (seq !== lastSeq + 1) awaitingKeyframe = true;
            lastSeq = seq;
            if ((data[5]! & VIDEO_RECORD_FLAG_KEYFRAME) !== 0) awaitingKeyframe = false;
            else if (awaitingKeyframe) undecodable += 1;
            if (sentAt >= DURATION_MS / 2) lateDelays.push(clock.nowMs - sentAt);
          }
          if (!spec.paced) return;
          const n = received;
          const ackAt = link.awake(clock.nowMs) + spec.oneWayMs;
          clock.scheduleAt(ackAt, () => {
            const msg = Buffer.from(JSON.stringify({ t: "ack", n }));
            for (const listener of listeners) listener(msg, false);
          });
        });
      },
      close() {},
      on(event: string, listener: (data: unknown, isBinary?: boolean) => void) {
        if (event === "message") listeners.push(listener);
      },
    } as unknown as AppleStreamViewerSocket;

    return {
      spec,
      socket,
      metrics: () => ({
        label: spec.label,
        linkKbps: spec.linkKbps,
        oneWayMs: spec.oneWayMs,
        fps: +(lateDelays.length / (DURATION_MS / 2_000)).toFixed(1),
        secondHalf: {
          frames: lateDelays.length,
          p50: percentile(lateDelays, 0.5),
          p90: percentile(lateDelays, 0.9),
          p99: percentile(lateDelays, 0.99),
          max: maxOf(lateDelays),
        },
        skipped,
        undecodable,
      }),
    };
  });

  for (const viewer of viewerStates) {
    const ticket = relay.issue({ laneId: "bench" });
    await relay.attach(viewer.socket, { ticket: ticket.ticket, token: ticket.token });
  }

  feed!(appleRecord(VIDEO_RECORD_TYPE_CONFIG, 16, false));
  const frameIntervalMs = 1_000 / fps;
  let lastKeyframeAt = -5_000;
  let seq = 0;
  for (let t = 0; t < DURATION_MS; t += frameIntervalMs) {
    const at = Math.round(t);
    clock.scheduleAt(at, () => {
      const keyframe = forceKeyframe || clock.nowMs - lastKeyframeAt >= 5_000;
      forceKeyframe = false;
      if (keyframe) lastKeyframeAt = clock.nowMs;
      const deltaBytes = Math.round((encoderKbps * 1_000) / 8 / fps);
      seq += 1;
      feed!(appleRecord(VIDEO_RECORD_TYPE_ACCESS_UNIT, keyframe ? deltaBytes * keyframeFactor : deltaBytes, keyframe, seq));
    });
  }

  clock.runUntil(DURATION_MS);
  clock.drain(DURATION_MS + 180_000);
  relay.dispose();

  return {
    suite: "appleStreamPacing",
    scenario: scenario.name,
    caps,
    finalCapKbps: caps.length > 0 ? caps[caps.length - 1] : capKbps,
    viewers: viewerStates.map((v) => v.metrics()),
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

for (const scenario of MAC_DESKTOP_SCENARIOS) {
  console.log(JSON.stringify(await runMacDesktopScenario(scenario)));
}
for (const scenario of APPLE_SCENARIOS) {
  console.log(JSON.stringify(await runAppleScenario(scenario)));
}
process.exit(0);
