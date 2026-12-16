// Run from repo root:
//   node --import ./apps/ade-cli/node_modules/tsx/dist/loader.mjs scripts/perf/service/mac-desktop-sync-stream.bench.mts
// Set SKIP_LOOPBACK=1 to run only the deterministic virtual-clock suites.
//
// Benchmarks:
//   1. `macDesktopSyncStream.ts` + `macDesktopStreamServer.ts` (shared WS with
//      control & chat; bitrate+FPS, FPS-only, and Linux 600-frame GOP recovery)
//   2. `appleStreamRelay.ts` + `appleStreamPacing.ts` (ACK-paced dedicated WS)
//   3. Previews & dual streams (`appControlSyncStream.ts`, dual Mac Desktop,
//      desktop + App Control preview, 4-lane preview grid, dual Apple Compare)
//   4. Live 127.0.0.1 TCP/HTTP/WS loopback through real stream server & fan-out

import http from "node:http";
import net from "node:net";
import { WebSocket, WebSocketServer } from "ws";

import {
  VIDEO_RECORD_FLAG_KEYFRAME,
  VIDEO_RECORD_HEADER_BYTES,
  VIDEO_RECORD_MAGIC,
  VIDEO_RECORD_TYPE_ACCESS_UNIT,
  VIDEO_RECORD_TYPE_CONFIG,
} from "../../../apps/desktop/src/shared/types/videoRecords";
import type { SyncMacDesktopStreamRecordPayload } from "../../../apps/desktop/src/shared/types/sync";
import type {
  AppControlEventPayload,
  AppControlScreencastFrame,
} from "../../../apps/desktop/src/shared/types/appControl";
import { encodeVideoRecord } from "../../../apps/desktop/src/main/services/media/videoRecords";
import { createMacDesktopStreamServer } from "../../../apps/desktop/src/main/services/macDesktop/macDesktopStreamServer";
import { createMacDesktopSyncStream } from "../../../apps/desktop/src/main/services/macDesktop/macDesktopSyncStream";
import { createH264FrameGate } from "../../../apps/desktop/src/renderer/components/device/h264FrameGate";
import {
  createAppleStreamRelay,
  type AppleStreamUpstream,
  type AppleStreamViewerSocket,
} from "../../../apps/desktop/src/main/services/ios/appleStreamRelay";
import { createAppControlSyncStream } from "../../../apps/ade-cli/src/services/sync/appControlSyncStream";

const PEER_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
const CHAT_BG_BACKPRESSURE_BYTES = 512 * 1024;
const DURATION_MS = Number(process.env.DURATION_MS ?? 30_000);
const RUN_LOOPBACK = process.env.SKIP_LOOPBACK !== "1";
const NOOP_LOG = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

type ScheduledEvent = { id: number; at: number; fn: () => void; cancelled: boolean };

class VirtualClock {
  nowMs = 0;
  private nextId = 1;
  private queue: ScheduledEvent[] = [];

  schedule(delayMs: number, fn: () => void): ScheduledEvent {
    return this.scheduleAt(this.nowMs + Math.max(0, delayMs), fn);
  }
  scheduleAt(atMs: number, fn: () => void): ScheduledEvent {
    const ev: ScheduledEvent = { id: this.nextId++, at: Math.max(this.nowMs, atMs), fn, cancelled: false };
    let lo = 0;
    let hi = this.queue.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const item = this.queue[mid]!;
      if (item.at < ev.at || (item.at === ev.at && item.id < ev.id)) lo = mid + 1;
      else hi = mid;
    }
    this.queue.splice(lo, 0, ev);
    return ev;
  }
  cancel(ev: ScheduledEvent | null | undefined): void {
    if (ev) ev.cancelled = true;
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

type StallSpec = { everyMs: number; ms: number };
type QueuedPkt = { bytes: number; txStartMs: number; txEndMs: number };

class SimulatedLink {
  private readonly clock: VirtualClock;
  private readonly bytesPerMs: number;
  private readonly oneWayMs: number;
  private readonly stall: StallSpec | undefined;
  private wireFreeAt = 0;
  private inflight: QueuedPkt[] = [];
  peakBufferedBytes = 0;

  constructor(clock: VirtualClock, linkKbps: number, oneWayMs: number, stall?: StallSpec) {
    this.clock = clock;
    this.bytesPerMs = linkKbps / 8;
    this.oneWayMs = oneWayMs;
    this.stall = stall;
  }
  awake(at: number): number {
    if (!this.stall) return at;
    const phase = at % this.stall.everyMs;
    return phase < this.stall.ms ? at + (this.stall.ms - phase) : at;
  }
  private finishTxAt(startAt: number, bytes: number): number {
    let rem = bytes;
    let t = this.awake(startAt);
    if (!this.stall) return t + rem / this.bytesPerMs;
    while (rem > 0) {
      const untilStall = this.stall.everyMs - (t % this.stall.everyMs);
      const cap = untilStall * this.bytesPerMs;
      if (rem <= cap) return t + rem / this.bytesPerMs;
      rem -= cap;
      t += untilStall + this.stall.ms;
    }
    return t;
  }
  bufferedAmount(): number {
    const now = this.clock.nowMs;
    while (this.inflight.length > 0 && this.inflight[0]!.txEndMs <= now) this.inflight.shift();
    let total = 0;
    for (const p of this.inflight) {
      if (now <= p.txStartMs) total += p.bytes;
      else total += Math.ceil(p.bytes * Math.max(0, (p.txEndMs - now) / Math.max(0.001, p.txEndMs - p.txStartMs)));
    }
    return total;
  }
  enqueue(bytes: number, onArrive: () => void): void {
    const txStartMs = this.awake(Math.max(this.clock.nowMs, this.wireFreeAt));
    const txEndMs = this.finishTxAt(txStartMs, bytes);
    this.wireFreeAt = txEndMs;
    this.inflight.push({ bytes, txStartMs, txEndMs });
    const cur = this.bufferedAmount();
    if (cur > this.peakBufferedBytes) this.peakBufferedBytes = cur;
    this.clock.scheduleAt(txEndMs + this.oneWayMs, onArrive);
  }
}

const pct = (vals: number[], q: number): number | null => {
  if (!vals.length) return null;
  const s = [...vals].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))]!);
};
const maxOf = (vals: number[]): number | null => (vals.length ? Math.round(vals.reduce((a, b) => (b > a ? b : a), vals[0]!)) : null);

function tagPayload(rawBytes: number, idx: number, atMs: number): Buffer {
  const buf = Buffer.alloc(Math.max(12, rawBytes), 0x41);
  buf.writeUInt32BE(idx, 0);
  buf.writeUInt32BE(Math.round(atMs) >>> 0, 4);
  return buf;
}

const CONFIG_BUF = Buffer.from(encodeVideoRecord(
  VIDEO_RECORD_TYPE_CONFIG,
  Buffer.from(JSON.stringify({ codec: "avc1.640032", width: 1920, height: 1080, annexB: true }), "utf8"),
));

type DesktopSpec = {
  name: string;
  driverMode: "bitrate_and_fps" | "fps_only";
  linkKbps: number;
  oneWayMs: number;
  keyframeIntervalMs: number;
  keyframeEveryNFrames?: number;
  keyframeRawBytes: number;
  deltaRawBytes: number;
  kfMult?: number;
  stall?: StallSpec;
  acknowledgements?: boolean;
  hideSocketBuffered?: boolean;
};

function frameSizes(spec: DesktopSpec, fps: number, bitrateKbps: number | null): { kf: number; delta: number } {
  if (spec.driverMode !== "bitrate_and_fps" || bitrateKbps === null) {
    return { kf: spec.keyframeRawBytes, delta: spec.deltaRawBytes };
  }
  const kfMult = spec.kfMult ?? 10;
  const rawBps = (bitrateKbps * 1_000) / 8;
  const kfPerSec = 1_000 / Math.max(500, spec.keyframeIntervalMs);
  const delta = Math.max(600, Math.round(rawBps / Math.max(1, fps + (kfMult - 1) * kfPerSec)));
  const kf = Math.max(delta * 3, Math.min(spec.keyframeRawBytes, Math.min(delta * kfMult, Math.round(rawBps * 0.75))));
  return { kf, delta };
}

function scheduleCompetingTraffic(clock: VirtualClock, link: SimulatedLink, includeChat: boolean) {
  const controlLat: number[] = [];
  const chatLat: number[] = [];
  let above512 = 0;
  let samples = 0;
  for (let t = 125; t < DURATION_MS; t += 250) {
    clock.scheduleAt(t, () => {
      const s = clock.nowMs;
      link.enqueue(280, () => controlLat.push(clock.nowMs - s));
    });
  }
  if (includeChat) {
    for (let t = 100; t < DURATION_MS; t += 200) {
      const bytes = t % 2_000 === 0 ? 8_192 : 650;
      clock.scheduleAt(t, () => {
        if (link.bufferedAmount() >= PEER_BACKPRESSURE_BYTES) return;
        const s = clock.nowMs;
        link.enqueue(bytes, () => chatLat.push(clock.nowMs - s));
      });
    }
  }
  for (let t = 0; t < DURATION_MS; t += 100) {
    clock.scheduleAt(t, () => {
      samples += 1;
      if (link.bufferedAmount() >= CHAT_BG_BACKPRESSURE_BYTES) above512 += 1;
    });
  }
  return {
    control: () => ({ p50: pct(controlLat, 0.5), p90: pct(controlLat, 0.9) }),
    chat: () => ({ p50: pct(chatLat, 0.5), p90: pct(chatLat, 0.9) }),
    pctAbove512: () => +((above512 * 100) / Math.max(1, samples)).toFixed(1),
  };
}

// ---------------------------------------------------------------------------
// Suite 1: Mac Desktop sync stream (single & multi-lane helper)
// ---------------------------------------------------------------------------

async function runDesktopLanes(
  spec: DesktopSpec,
  laneCount = 1,
  includeChat = true,
): Promise<Record<string, unknown>> {
  const clock = new VirtualClock();
  const link = new SimulatedLink(clock, spec.linkKbps, spec.oneWayMs, spec.stall);
  const bg = scheduleCompetingTraffic(clock, link, includeChat);
  const laneIds = Array.from({ length: laneCount }, (_, i) => (laneCount === 1 ? "bench" : `lane-${i + 1}`));
  const handlers = new Map<string, (chunk: Buffer) => void>();
  const lanes = new Map(laneIds.map((id) => [id, {
    fps: 30,
    bitrateKbps: null as number | null,
    rateCapChanges: 0,
    sourceIdx: 0,
    lastKfAt: -spec.keyframeIntervalMs,
    framesSinceKf: spec.keyframeEveryNFrames ?? 0,
    forceKf: false,
    gate: createH264FrameGate(),
    lastDecoded: -1,
    hostLastSent: -1,
    hostOrphans: 0,
    undecodable: 0,
    delivered: 0,
    delivered2nd: 0,
    lat2nd: [] as number[],
    latAll: [] as number[],
  }]));

  const stream = createMacDesktopSyncStream({
    logger: NOOP_LOG,
    startStream: async ({ laneId }) => ({
      url: `http://127.0.0.1:9/mac-desktop/stream?lane=${laneId}&token=t`,
      width: 1920,
      height: 1080,
      codec: "avc1.640032",
    }),
    releaseOwner: () => {},
    setStreamRateCap: ({ laneId, fps, bitrateKbps }) => {
      const l = lanes.get(laneId);
      if (!l) return;
      l.rateCapChanges += 1;
      l.fps = fps ?? 30;
      l.bitrateKbps = spec.driverMode === "bitrate_and_fps" ? bitrateKbps : null;
    },
    requestKeyframe: (laneId) => {
      const l = lanes.get(laneId);
      if (l) l.forceKf = true;
    },
    now: () => clock.nowMs,
    openReader: (url) => {
      const laneId = new URL(url).searchParams.get("lane")!;
      return { onChunk(cb) { handlers.set(laneId, cb); }, onEnd() {}, onError() {}, close() {} };
    },
    setTimer: (cb, ms) => clock.schedule(ms, cb),
    clearTimer: (h) => clock.cancel(h as ScheduledEvent),
  });

  const ackHandlers = new Map<string, (ackId: number) => boolean>();
  for (const laneId of laneIds) {
    const l = lanes.get(laneId)!;
    await stream.subscribe({
      laneId,
      subscriptionId: `sub-${laneId}`,
      connectionId: "conn-bench",
      ...(spec.acknowledgements ? { acknowledgements: true } : {}),
      sink: {
        connectionId: "conn-bench",
        sendRecord(record) {
          if (link.bufferedAmount() >= PEER_BACKPRESSURE_BYTES) return false;
          const wireBytes = Buffer.byteLength(JSON.stringify({ type: "macDesktop.streamRecord", payload: record }));
          if (record.kind === "frame") {
            const idx = Buffer.from(record.data, "base64").readUInt32BE(0);
            if (!record.keyframe && idx !== l.hostLastSent + 1) l.hostOrphans += 1;
            l.hostLastSent = idx;
          }
          link.enqueue(wireBytes, () => {
            if (typeof record.ackId === "number") {
              const ackId = record.ackId;
              const subId = record.subscriptionId;
              clock.schedule(spec.oneWayMs, () => { ackHandlers.get(subId)?.(ackId); });
            }
            if (record.kind === "config") { l.gate.reset(); return; }
            const raw = Buffer.from(record.data, "base64");
            const idx = raw.readUInt32BE(0);
            const at = raw.readUInt32BE(4);
            if (!l.gate.shouldDeliver(record.keyframe, record.seq)) return;
            if (!record.keyframe && idx !== l.lastDecoded + 1) l.undecodable += 1;
            l.lastDecoded = idx;
            l.delivered += 1;
            const lat = clock.nowMs - at;
            l.latAll.push(lat);
            if (at >= DURATION_MS / 2) { l.delivered2nd += 1; l.lat2nd.push(lat); }
          });
          return true;
        },
        sendEnded() {},
        pendingBytes: () => (spec.hideSocketBuffered ? 0 : link.bufferedAmount()),
        registerAckHandler: (subId, handler) => {
          ackHandlers.set(subId, handler);
          return () => { if (ackHandlers.get(subId) === handler) ackHandlers.delete(subId); };
        },
      },
    });
    handlers.get(laneId)!(CONFIG_BUF);
  }

  for (let i = 0; i < laneIds.length; i += 1) {
    const laneId = laneIds[i]!;
    const l = lanes.get(laneId)!;
    const emit = (): void => {
      const at = Math.round(clock.nowMs);
      if (at >= DURATION_MS) return;
      const naturalKf = spec.keyframeEveryNFrames != null
        ? l.framesSinceKf >= spec.keyframeEveryNFrames
        : at - l.lastKfAt >= spec.keyframeIntervalMs;
      const isKf = l.forceKf || naturalKf;
      l.forceKf = false;
      if (isKf) { l.lastKfAt = at; l.framesSinceKf = 0; }
      l.framesSinceKf += 1;
      const sz = frameSizes(spec, l.fps, l.bitrateKbps);
      const rec = Buffer.from(encodeVideoRecord(
        VIDEO_RECORD_TYPE_ACCESS_UNIT,
        tagPayload(isKf ? sz.kf : sz.delta, l.sourceIdx++, at),
        { keyframe: isKf },
      ));
      handlers.get(laneId)!(rec);
      const next = Math.max(1, Math.round(1_000 / Math.max(1, l.fps)));
      if (clock.nowMs + next < DURATION_MS) clock.schedule(next, emit);
    };
    clock.scheduleAt(i * 15, emit);
  }

  clock.runUntil(DURATION_MS);
  clock.drain(DURATION_MS + 120_000);
  const snapshots = laneIds.map((id) => {
    const l = lanes.get(id)!;
    return {
      laneId: id,
      finalRateCap: { fps: l.fps, bitrateKbps: l.bitrateKbps },
      rateCapChanges: l.rateCapChanges,
      droppedFrames: stream.droppedFrameCount(`sub-${id}`),
      secondHalfFps: +(l.delivered2nd / (DURATION_MS / 2_000)).toFixed(1),
      p50Ms: pct(l.lat2nd, 0.5),
      p90Ms: pct(l.lat2nd, 0.9),
      maxMs: maxOf(l.latAll),
      hostOrphans: l.hostOrphans,
      undecodable: l.undecodable,
    };
  });
  stream.dispose();

  return {
    suite: laneCount === 1 ? "macDesktopSyncStream" : "previewsAndDualStreams",
    scenario: spec.name,
    linkKbps: spec.linkKbps,
    ...(laneCount === 1 ? { video: snapshots[0] } : { lanes: snapshots }),
    control: bg.control(),
    ...(includeChat ? { chat: bg.chat() } : {}),
    peakBufferedKiB: Math.round(link.peakBufferedBytes / 1024),
    pctAbove512KiB: bg.pctAbove512(),
  };
}

// ---------------------------------------------------------------------------
// Suite 2: Apple stream pacing & Duo Compare (deterministic virtual clock)
// ---------------------------------------------------------------------------

function appleRec(type: number, size: number, keyframe: boolean, seq = 0): Uint8Array {
  const len = Math.max(size, 4);
  const b = new Uint8Array(VIDEO_RECORD_HEADER_BYTES + len);
  const v = new DataView(b.buffer);
  v.setUint32(0, VIDEO_RECORD_MAGIC, false);
  v.setUint8(4, type);
  v.setUint8(5, keyframe ? VIDEO_RECORD_FLAG_KEYFRAME : 0);
  v.setUint32(8, len, false);
  v.setUint32(12, seq, false);
  return b;
}

async function runAppleStreams(
  name: string,
  streams: Array<{ label: string; paced: boolean; linkKbps: number; oneWayMs: number; stall?: StallSpec; shared?: boolean }>,
  sharedLinkKbps?: number,
): Promise<Record<string, unknown>> {
  const clock = new VirtualClock();
  const sharedLink = sharedLinkKbps != null ? new SimulatedLink(clock, sharedLinkKbps, streams[0]!.oneWayMs) : null;
  const singleRelay = sharedLink == null;

  const buildRelay = () => {
    let encoderKbps = 2_500;
    let forceKf = true;
    let feed: ((c: Uint8Array) => void) | null = null;
    let readers = 0;
    const caps: number[] = [];
    const relay = createAppleStreamRelay({
      openSource: async () => ({ url: "loopback", token: "token" }),
      closeSource: async () => {},
      connect: () => {
        readers += 1;
        const isProbe = readers > 1;
        if (isProbe) forceKf = true;
        return {
          onData: (cb) => { if (isProbe) clock.schedule(20, () => cb(new Uint8Array(1))); else feed = cb; },
          onEnd: () => {},
          close: () => {},
        } as AppleStreamUpstream;
      },
      now: () => clock.nowMs,
      bitrateCapKbps: () => 2_500,
      applyBitrateCap: async ({ bitrateKbps }) => { caps.push(bitrateKbps); encoderKbps = bitrateKbps; forceKf = true; },
    });
    return {
      relay,
      caps,
      getKbps: () => encoderKbps,
      takeForceKf: () => { const v = forceKf; forceKf = false; return v; },
      push: (c: Uint8Array) => feed?.(c),
    };
  };

  const sharedRelay = singleRelay ? buildRelay() : null;
  const items = streams.map((spec, idx) => {
    const host = sharedRelay ?? buildRelay();
    const link = sharedLink ?? new SimulatedLink(clock, spec.linkKbps, spec.oneWayMs, spec.stall);
    const listeners: Array<(d: unknown, isBin?: boolean) => void> = [];
    const late: number[] = [];
    let recvd = 0;
    let waitKf = true;
    let lastSeq = 0;
    let undecodable = 0;
    let skipped = 0;
    const socket = {
      send(data: Uint8Array | string) {
        const sentAt = clock.nowMs;
        link.enqueue(typeof data === "string" ? data.length : data.byteLength, () => {
          if (typeof data === "string") {
            const p = JSON.parse(data) as { t?: string; skipped?: number };
            if (p.t === "stats" && typeof p.skipped === "number") skipped = p.skipped;
            return;
          }
          recvd += 1;
          if (data[4] === VIDEO_RECORD_TYPE_ACCESS_UNIT) {
            const seq = new DataView(data.buffer, data.byteOffset).getUint32(12, false);
            if (seq !== lastSeq + 1) waitKf = true;
            lastSeq = seq;
            if ((data[5]! & VIDEO_RECORD_FLAG_KEYFRAME) !== 0) waitKf = false;
            else if (waitKf) undecodable += 1;
            if (sentAt >= DURATION_MS / 2) late.push(clock.nowMs - sentAt);
          }
          if (!spec.paced) return;
          const n = recvd;
          clock.scheduleAt(link.awake(clock.nowMs) + spec.oneWayMs, () => {
            const msg = Buffer.from(JSON.stringify({ t: "ack", n }));
            for (const fn of listeners) fn(msg, false);
          });
        });
      },
      close() {},
      on(ev: string, fn: (d: unknown, isBin?: boolean) => void) { if (ev === "message") listeners.push(fn); },
    } as unknown as AppleStreamViewerSocket;
    return { spec, host, socket, idx, metrics: () => ({
      label: spec.label,
      finalCapKbps: host.caps.at(-1) ?? 2_500,
      fps: +(late.length / (DURATION_MS / 2_000)).toFixed(1),
      p50Ms: pct(late, 0.5),
      p90Ms: pct(late, 0.9),
      p99Ms: pct(late, 0.99),
      skipped,
      undecodable,
    }) };
  });

  const uniqueHosts = [...new Set(items.map((x) => x.host))];
  for (const item of items) {
    const ticket = item.host.relay.issue({ laneId: singleRelay ? "bench" : item.spec.label });
    await item.host.relay.attach(item.socket, { ticket: ticket.ticket, token: ticket.token });
  }
  for (const h of uniqueHosts) h.push(appleRec(VIDEO_RECORD_TYPE_CONFIG, 16, false));

  const seqs = uniqueHosts.map(() => 0);
  const lastKf = uniqueHosts.map(() => -5_000);
  for (let t = 0; t < DURATION_MS; t += 1_000 / 60) {
    const at = Math.round(t);
    uniqueHosts.forEach((h, i) => {
      clock.scheduleAt(at + i * 8, () => {
        const kf = h.takeForceKf() || clock.nowMs - lastKf[i]! >= 5_000;
        if (kf) lastKf[i] = clock.nowMs;
        const delta = Math.round((h.getKbps() * 1_000) / 8 / 60);
        seqs[i] = seqs[i]! + 1;
        h.push(appleRec(VIDEO_RECORD_TYPE_ACCESS_UNIT, kf ? delta * 20 : delta, kf, seqs[i]!));
      });
    });
  }

  clock.runUntil(DURATION_MS);
  clock.drain(DURATION_MS + 120_000);
  for (const h of uniqueHosts) h.relay.dispose();

  return {
    suite: sharedLink ? "previewsAndDualStreams" : "appleStreamPacing",
    scenario: name,
    ...(sharedRelay ? { caps: sharedRelay.caps } : {}),
    viewers: items.map((x) => x.metrics()),
  };
}

// ---------------------------------------------------------------------------
// Suite 3: App Control previews (solo grid & shared with Mac Desktop)
// ---------------------------------------------------------------------------

async function runAppPreviewsScenario(linkKbps: number, oneWayMs: number, lanes: number, withDesktop: boolean) {
  const clock = new VirtualClock();
  const link = new SimulatedLink(clock, linkKbps, oneWayMs);
  const bg = scheduleCompetingTraffic(clock, link, false);

  let appEmit: ((e: AppControlEventPayload) => void) | null = null;
  const appStream = createAppControlSyncStream({
    logger: NOOP_LOG,
    now: () => clock.nowMs,
    setTimer: (cb, ms) => clock.schedule(ms, cb),
    clearTimer: (h) => clock.cancel(h as ScheduledEvent),
    source: {
      getStatus: async () => ({ activeSession: null, sessions: [] }),
      subscribeEvents: (fn) => { appEmit = fn; return () => { appEmit = null; }; },
    },
  });

  const pLat: number[] = [];
  let pDel2 = 0;
  const jpeg = "J".repeat(24_000);
  for (let i = 0; i < lanes; i += 1) {
    const laneId = `app-${i + 1}`;
    await appStream.subscribe({
      laneId,
      subscriptionId: `sub-${laneId}`,
      connectionId: "conn-mix",
      maxFps: lanes > 1 ? 4 : 10,
      sink: {
        connectionId: "conn-mix",
        sendFrame(frame) {
          if (link.bufferedAmount() >= PEER_BACKPRESSURE_BYTES) return false;
          const wireBytes = Buffer.byteLength(JSON.stringify({ type: "appControl.streamFrame", payload: frame }));
          const at = Number(frame.capturedAt);
          link.enqueue(wireBytes, () => { if (at >= DURATION_MS / 2) { pDel2 += 1; pLat.push(clock.nowMs - at); } });
          return true;
        },
        sendEnded() {},
        pendingBytes: () => link.bufferedAmount(),
      },
    });
    for (let t = i * 25; t < DURATION_MS; t += 100) {
      clock.scheduleAt(t, () => appEmit?.({
        type: "frame",
        laneId,
        frame: {
          sessionId: `s-${i + 1}`, laneId, mimeType: "image/jpeg", data: jpeg,
          width: 800, height: 600, scale: 1, capturedAt: String(Math.round(clock.nowMs)),
        } as AppControlScreencastFrame,
      } as AppControlEventPayload));
    }
  }

  let deskSnap: (() => Record<string, unknown>) | null = null;
  let deskDispose: (() => void) | null = null;
  if (withDesktop) {
    let ch: ((b: Buffer) => void) | null = null;
    let dFps = 30;
    let dBitrate: number | null = null;
    let dForceKf = false;
    const dGate = createH264FrameGate();
    let dLast = -1;
    let dUndec = 0;
    let dDel2 = 0;
    const dLat: number[] = [];
    const desk = createMacDesktopSyncStream({
      logger: NOOP_LOG,
      startStream: async () => ({ url: "http://127.0.0.1:9/s", width: 1920, height: 1080, codec: "avc1.640032" }),
      releaseOwner: () => {},
      setStreamRateCap: ({ fps, bitrateKbps }) => { dFps = fps ?? 30; dBitrate = bitrateKbps; },
      requestKeyframe: () => { dForceKf = true; },
      now: () => clock.nowMs,
      openReader: () => ({ onChunk(cb) { ch = cb; }, onEnd() {}, onError() {}, close() {} }),
      setTimer: (cb, ms) => clock.schedule(ms, cb),
      clearTimer: (h) => clock.cancel(h as ScheduledEvent),
    });
    deskDispose = () => desk.dispose();
    await desk.subscribe({
      laneId: "desk",
      subscriptionId: "sub-desk",
      connectionId: "conn-mix",
      sink: {
        connectionId: "conn-mix",
        sendRecord(rec) {
          if (link.bufferedAmount() >= PEER_BACKPRESSURE_BYTES) return false;
          const wireBytes = Buffer.byteLength(JSON.stringify({ type: "macDesktop.streamRecord", payload: rec }));
          link.enqueue(wireBytes, () => {
            if (rec.kind === "config") { dGate.reset(); return; }
            const raw = Buffer.from(rec.data, "base64");
            const idx = raw.readUInt32BE(0);
            const at = raw.readUInt32BE(4);
            if (!dGate.shouldDeliver(rec.keyframe, rec.seq)) return;
            if (!rec.keyframe && idx !== dLast + 1) dUndec += 1;
            dLast = idx;
            if (at >= DURATION_MS / 2) { dDel2 += 1; dLat.push(clock.nowMs - at); }
          });
          return true;
        },
        sendEnded() {},
        pendingBytes: () => link.bufferedAmount(),
      },
    });
    ch!(CONFIG_BUF);
    const dSpec: DesktopSpec = {
      name: "mix", driverMode: "bitrate_and_fps", linkKbps, oneWayMs,
      keyframeIntervalMs: 2_000, keyframeRawBytes: 90_000, deltaRawBytes: 7_000, kfMult: 10,
    };
    let idx = 0;
    let lastKf = -2_000;
    const emitD = (): void => {
      const at = Math.round(clock.nowMs);
      if (at >= DURATION_MS) return;
      const isKf = dForceKf || at - lastKf >= 2_000;
      dForceKf = false;
      if (isKf) lastKf = at;
      const sz = frameSizes(dSpec, dFps, dBitrate);
      ch!(Buffer.from(encodeVideoRecord(VIDEO_RECORD_TYPE_ACCESS_UNIT, tagPayload(isKf ? sz.kf : sz.delta, idx++, at), { keyframe: isKf })));
      const next = Math.max(1, Math.round(1_000 / Math.max(1, dFps)));
      if (clock.nowMs + next < DURATION_MS) clock.schedule(next, emitD);
    };
    clock.scheduleAt(0, emitD);
    deskSnap = () => ({
      finalRateCap: { fps: dFps, bitrateKbps: dBitrate },
      secondHalfFps: +(dDel2 / (DURATION_MS / 2_000)).toFixed(1),
      p50Ms: pct(dLat, 0.5),
      p90Ms: pct(dLat, 0.9),
      undecodable: dUndec,
    });
  }

  clock.runUntil(DURATION_MS);
  clock.drain(DURATION_MS + 120_000);
  const desktop = deskSnap?.();
  appStream.dispose();
  deskDispose?.();

  return {
    suite: "previewsAndDualStreams",
    scenario: withDesktop ? `desktop_plus_${lanes}_app_preview_${linkKbps}kbps` : `app_control_preview_${lanes}_lanes_${linkKbps}kbps`,
    linkKbps,
    previews: { lanes, aggFps: +(pDel2 / (DURATION_MS / 2_000)).toFixed(1), p50Ms: pct(pLat, 0.5), p90Ms: pct(pLat, 0.9) },
    ...(desktop ? { desktop } : {}),
    control: bg.control(),
    peakBufferedKiB: Math.round(link.peakBufferedBytes / 1024),
    pctAbove512KiB: bg.pctAbove512(),
  };
}

// ---------------------------------------------------------------------------
// Suite 4: Live local loopback (real 127.0.0.1 TCP + HTTP + WebSocket)
// ---------------------------------------------------------------------------

async function startTcpThrottleProxy(targetPort: number, linkKbps: number) {
  const bytesPerMs = linkKbps / 8;
  const sockets = new Set<net.Socket>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const server = net.createServer((clientSock) => {
    sockets.add(clientSock);
    clientSock.setNoDelay(true);
    const upstream = net.connect({ host: "127.0.0.1", port: targetPort });
    sockets.add(upstream);
    upstream.setNoDelay(true);
    clientSock.pipe(upstream);

    const pending: Buffer[] = [];
    let pendingBytes = 0;
    let bucket = Math.max(4_096, Math.round(bytesPerMs * 25));
    const maxBucket = Math.max(8_192, Math.round(bytesPerMs * 40));
    let lastRefill = Date.now();
    let timer: ReturnType<typeof setTimeout> | null = null;

    const flush = (): void => {
      timer = null;
      if (clientSock.destroyed) return;
      const now = Date.now();
      bucket = Math.min(maxBucket, bucket + Math.max(0, now - lastRefill) * bytesPerMs);
      lastRefill = now;
      while (pending.length > 0 && bucket >= 1) {
        const head = pending[0]!;
        const allow = Math.min(head.byteLength, Math.floor(bucket));
        if (allow <= 0) break;
        const slice = allow === head.byteLength ? pending.shift()! : head.subarray(0, allow);
        if (allow < head.byteLength) pending[0] = head.subarray(allow);
        pendingBytes -= slice.byteLength;
        bucket -= slice.byteLength;
        clientSock.write(slice);
      }
      if (pendingBytes < 16_384 && upstream.isPaused()) upstream.resume();
      if (pending.length > 0) {
        const t = setTimeout(() => { timers.delete(t); flush(); }, Math.min(20, Math.max(5, Math.ceil((1_024 - bucket) / bytesPerMs))));
        timers.add(t);
        timer = t;
      }
    };
    upstream.on("data", (c: Buffer) => {
      pending.push(c);
      pendingBytes += c.byteLength;
      if (pendingBytes >= 32_768 && !upstream.isPaused()) upstream.pause();
      if (!timer) flush();
    });
    const cleanup = () => {
      if (timer) { clearTimeout(timer); timers.delete(timer); timer = null; }
      clientSock.destroy(); upstream.destroy();
      sockets.delete(clientSock); sockets.delete(upstream);
    };
    clientSock.on("close", cleanup); clientSock.on("error", cleanup);
    upstream.on("close", cleanup); upstream.on("error", cleanup);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as net.AddressInfo).port,
    close: async () => {
      for (const t of timers) clearTimeout(t);
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

async function runLiveMacDesktopLoopback(linkKbps: number, durationMs: number, acknowledgements = false) {
  let fps = 30;
  let bitrateKbps: number | null = null;
  let forceKf = false;
  const driverClients = new Set<net.Socket>();
  const driverServer = net.createServer((sock) => {
    sock.setNoDelay(true);
    driverClients.add(sock);
    forceKf = true;
    sock.write(encodeVideoRecord(VIDEO_RECORD_TYPE_CONFIG, Buffer.from("avc1.640032", "utf8")));
    sock.on("close", () => driverClients.delete(sock));
    sock.on("error", () => driverClients.delete(sock));
  });
  await new Promise<void>((r) => driverServer.listen(0, "127.0.0.1", r));
  const driverPort = (driverServer.address() as net.AddressInfo).port;

  let rateChanges = 0;
  const streamServer = createMacDesktopStreamServer({
    logger: NOOP_LOG,
    setRate: ({ fps: nextFps, bitrateKbps: nextBr }) => {
      rateChanges += 1;
      fps = nextFps;
      bitrateKbps = nextBr === undefined || nextBr === 0 ? null : nextBr;
    },
  });
  const transport = await streamServer.start({ laneId: "lb", sourcePort: driverPort, width: 1920, height: 1080, codec: "avc1.640032", fps: 30, idleFps: 2 });
  const syncStream = createMacDesktopSyncStream({
    logger: NOOP_LOG,
    startStream: async () => ({ url: transport.url, width: transport.width, height: transport.height, codec: transport.codec }),
    releaseOwner: () => {},
    noteActivity: (id) => streamServer.noteActivity(id),
    setStreamRateCap: ({ laneId, ownerId, fps: f, bitrateKbps: b }) => streamServer.setRemoteRateCap(laneId, ownerId, f === null && b === null ? null : { fps: f, bitrateKbps: b }),
    requestKeyframe: (id) => streamServer.requestKeyframe(id),
  });

  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false });
  await new Promise<void>((r) => wss.once("listening", r));
  const wsPort = (wss.address() as net.AddressInfo).port;
  const proxy = linkKbps < 20_000 ? await startTcpThrottleProxy(wsPort, linkKbps) : null;
  const serverReady = new Promise<WebSocket>((r) => wss.once("connection", r));
  const clientWs = new WebSocket(`ws://127.0.0.1:${proxy ? proxy.port : wsPort}`, { perMessageDeflate: false });
  await new Promise<void>((res, rej) => { clientWs.once("open", res); clientWs.once("error", rej); });
  const peerWs = await serverReady;

  const gate = createH264FrameGate();
  let lastDec = -1;
  let undec = 0;
  let del2 = 0;
  const lat2: number[] = [];
  const ctrlLat: number[] = [];
  let peakBuf = 0;
  const startWall = Date.now();

  const ackHandlers = new Map<string, (ackId: number) => boolean>();
  let acksSent = 0;
  let acksAccepted = 0;
  peerWs.on("message", (d) => {
    const m = JSON.parse(d.toString("utf8")) as { type: string; payload?: { subscriptionId?: string; ackId?: number } };
    if (m.type === "macDesktop.streamAck" && m.payload?.subscriptionId && typeof m.payload.ackId === "number") {
      if (ackHandlers.get(m.payload.subscriptionId)?.(m.payload.ackId)) acksAccepted += 1;
    }
  });

  clientWs.on("message", (d) => {
    const m = JSON.parse(d.toString("utf8")) as { type: string; sentAt?: number; payload?: SyncMacDesktopStreamRecordPayload };
    if (m.type === "control" && typeof m.sentAt === "number") { ctrlLat.push(Date.now() - m.sentAt); return; }
    if (m.type !== "macDesktop.streamRecord" || !m.payload) return;
    const rec = m.payload;
    if (typeof rec.ackId === "number" && clientWs.readyState === WebSocket.OPEN) {
      acksSent += 1;
      clientWs.send(JSON.stringify({ type: "macDesktop.streamAck", payload: { subscriptionId: rec.subscriptionId, ackId: rec.ackId } }));
    }
    if (rec.kind === "config") { gate.reset(); return; }
    const raw = Buffer.from(rec.data, "base64");
    const idx = raw.readUInt32BE(0);
    const off = raw.readUInt32BE(4);
    if (!gate.shouldDeliver(rec.keyframe, rec.seq)) return;
    if (!rec.keyframe && idx !== lastDec + 1) undec += 1;
    lastDec = idx;
    if (off >= durationMs / 2) { del2 += 1; lat2.push(Math.max(0, Date.now() - startWall - off)); }
  });

  await syncStream.subscribe({
    laneId: "lb", subscriptionId: "sub-lb", connectionId: "conn-lb",
    ...(acknowledgements ? { acknowledgements: true } : {}),
    sink: {
      connectionId: "conn-lb",
      sendRecord(r) {
        if (peerWs.readyState !== WebSocket.OPEN || peerWs.bufferedAmount >= PEER_BACKPRESSURE_BYTES) return false;
        peerWs.send(JSON.stringify({ type: "macDesktop.streamRecord", payload: r }));
        if (peerWs.bufferedAmount > peakBuf) peakBuf = peerWs.bufferedAmount;
        return true;
      },
      sendEnded() {},
      pendingBytes: () => peerWs.bufferedAmount,
      registerAckHandler: (subId, handler) => {
        ackHandlers.set(subId, handler);
        return () => { if (ackHandlers.get(subId) === handler) ackHandlers.delete(subId); };
      },
    },
  });
  await new Promise<void>((r) => { const check = () => (driverClients.size > 0 ? r() : setTimeout(check, 5)); check(); });

  const spec: DesktopSpec = { name: "lb", driverMode: "bitrate_and_fps", linkKbps, oneWayMs: 0, keyframeIntervalMs: 2_000, keyframeRawBytes: 90_000, deltaRawBytes: 7_000, kfMult: 10 };
  let idx = 0;
  let lastKf = -2_000;
  let stopped = false;
  const push = () => {
    if (stopped) return;
    const off = Date.now() - startWall;
    if (off >= durationMs) return;
    const isKf = forceKf || off - lastKf >= 2_000;
    forceKf = false;
    if (isKf) lastKf = off;
    const sz = frameSizes(spec, fps, bitrateKbps);
    const buf = encodeVideoRecord(VIDEO_RECORD_TYPE_ACCESS_UNIT, tagPayload(isKf ? sz.kf : sz.delta, idx++, off), { keyframe: isKf });
    for (const s of driverClients) if (!s.destroyed) s.write(buf);
    setTimeout(push, Math.max(10, Math.round(1_000 / Math.max(1, fps))));
  };
  push();
  const ctrlTimer = setInterval(() => {
    if (peerWs.readyState === WebSocket.OPEN) peerWs.send(JSON.stringify({ type: "control", sentAt: Date.now(), pad: "x".repeat(220) }));
  }, 250);

  await new Promise((r) => setTimeout(r, durationMs));
  stopped = true;
  clearInterval(ctrlTimer);
  await new Promise((r) => setTimeout(r, 350));

  const finalCap = { fps, bitrateKbps };
  syncStream.dispose(); streamServer.dispose();
  clientWs.close(); peerWs.close();
  await new Promise<void>((r) => wss.close(() => r()));
  if (proxy) await proxy.close();
  for (const s of driverClients) s.destroy();
  await new Promise<void>((r) => driverServer.close(() => r()));

  return {
    suite: "liveLoopback", scenario: `live_mac_desktop_${linkKbps}kbps${acknowledgements ? "_ack" : ""}`, linkKbps, acknowledgements, finalCap, rateChanges,
    secondHalfFps: +(del2 / (durationMs / 2_000)).toFixed(1), p50Ms: pct(lat2, 0.5), controlP50Ms: pct(ctrlLat, 0.5),
    peakBufferedKiB: Math.round(peakBuf / 1024), undecodable: undec, ...(acknowledgements ? { acksSent, acksAccepted } : {}),
  };
}

async function runLiveAppleRelayLoopback(linkKbps: number, durationMs: number) {
  let encoderKbps = 2_500;
  let forceKf = true;
  const responses = new Set<http.ServerResponse>();
  const helper = http.createServer((req, res) => {
    if (req.headers.authorization !== "bearer secret") { res.writeHead(403).end(); return; }
    res.writeHead(200, { "Content-Type": "application/octet-stream" });
    res.flushHeaders();
    forceKf = true;
    responses.add(res);
    res.write(appleRec(VIDEO_RECORD_TYPE_CONFIG, 16, false));
    res.on("close", () => responses.delete(res));
  });
  await new Promise<void>((r) => helper.listen(0, "127.0.0.1", r));
  const helperPort = (helper.address() as net.AddressInfo).port;
  const caps: number[] = [];
  const relay = createAppleStreamRelay({
    openSource: async () => ({ url: `http://127.0.0.1:${helperPort}/stream`, token: "secret" }),
    closeSource: async () => {},
    bitrateCapKbps: () => 2_500,
    applyBitrateCap: async ({ bitrateKbps }) => { caps.push(bitrateKbps); encoderKbps = bitrateKbps; forceKf = true; },
  });
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false });
  await new Promise<void>((r) => wss.once("listening", r));
  const proxy = await startTcpThrottleProxy((wss.address() as net.AddressInfo).port, linkKbps);
  const ticket = relay.issue({ laneId: "lb-apple" });
  const attached = new Promise<void>((r) => wss.once("connection", (ws) => {
    void relay.attach(ws as unknown as AppleStreamViewerSocket, { ticket: ticket.ticket, token: ticket.token }).then(() => r());
  }));
  const clientWs = new WebSocket(`ws://127.0.0.1:${proxy.port}`, { perMessageDeflate: false });
  await new Promise<void>((res, rej) => { clientWs.once("open", res); clientWs.once("error", rej); });
  await attached;

  let recvd = 0; let lastSeq = 0; let waitKf = true; let undec = 0; let skipped = 0; let f2 = 0;
  const startWall = Date.now();
  clientWs.on("message", (data, isBin) => {
    if (!isBin) { const p = JSON.parse(data.toString("utf8")) as { t?: string; skipped?: number }; if (p.t === "stats" && typeof p.skipped === "number") skipped = p.skipped; return; }
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
    recvd += 1;
    if (buf[4] === VIDEO_RECORD_TYPE_ACCESS_UNIT) {
      const seq = buf.readUInt32BE(12);
      if (seq !== lastSeq + 1) waitKf = true;
      lastSeq = seq;
      if ((buf[5]! & VIDEO_RECORD_FLAG_KEYFRAME) !== 0) waitKf = false;
      else if (waitKf) undec += 1;
      if (Date.now() - startWall >= durationMs / 2) f2 += 1;
    }
    if (clientWs.readyState === WebSocket.OPEN) clientWs.send(JSON.stringify({ t: "ack", n: recvd }));
  });
  let seq = 0; let lastKf = 0;
  const timer = setInterval(() => {
    const now = Date.now();
    const kf = forceKf || now - lastKf >= 3_000;
    forceKf = false;
    if (kf) lastKf = now;
    const delta = Math.round((encoderKbps * 1_000) / 8 / 60);
    seq += 1;
    const rec = appleRec(VIDEO_RECORD_TYPE_ACCESS_UNIT, kf ? delta * 20 : delta, kf, seq);
    for (const r of responses) if (!r.destroyed) r.write(rec);
  }, Math.round(1_000 / 60));

  await new Promise((r) => setTimeout(r, durationMs));
  clearInterval(timer);
  await new Promise((r) => setTimeout(r, 250));
  relay.dispose(); clientWs.close();
  await new Promise<void>((r) => wss.close(() => r()));
  await proxy.close();
  for (const r of responses) r.destroy();
  await new Promise<void>((r) => helper.close(() => r()));

  return {
    suite: "liveLoopback", scenario: `live_apple_relay_${linkKbps}kbps`, linkKbps, caps,
    secondHalfFps: +(f2 / (durationMs / 2_000)).toFixed(1), receivedRecords: recvd, skipped, undecodable: undec,
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const DESKTOP_SCENARIOS: DesktopSpec[] = [
  { name: "3g_400kbps_200ms", driverMode: "bitrate_and_fps", linkKbps: 400, oneWayMs: 200, keyframeIntervalMs: 2_000, keyframeRawBytes: 90_000, deltaRawBytes: 7_000, kfMult: 10 },
  { name: "weak_lte_1000kbps_60ms", driverMode: "bitrate_and_fps", linkKbps: 1_000, oneWayMs: 60, keyframeIntervalMs: 2_000, keyframeRawBytes: 90_000, deltaRawBytes: 7_000, kfMult: 10 },
  { name: "retina_keyframe_1000kbps_60ms", driverMode: "bitrate_and_fps", linkKbps: 1_000, oneWayMs: 60, keyframeIntervalMs: 2_000, keyframeRawBytes: 150_000, deltaRawBytes: 8_000, kfMult: 14 },
  { name: "congested_wifi_2000kbps_stall", driverMode: "bitrate_and_fps", linkKbps: 2_000, oneWayMs: 25, keyframeIntervalMs: 2_000, keyframeRawBytes: 90_000, deltaRawBytes: 7_000, kfMult: 10, stall: { everyMs: 2_000, ms: 250 } },
  { name: "weak_lte_1000kbps_60ms_fps_only", driverMode: "fps_only", linkKbps: 1_000, oneWayMs: 60, keyframeIntervalMs: 2_000, keyframeRawBytes: 90_000, deltaRawBytes: 7_000 },
  { name: "linux_600f_gop_1000kbps_fps_only", driverMode: "fps_only", linkKbps: 1_000, oneWayMs: 60, keyframeIntervalMs: 600_000, keyframeEveryNFrames: 600, keyframeRawBytes: 90_000, deltaRawBytes: 7_000 },
  { name: "congested_wifi_2000kbps_stall_fps_only", driverMode: "fps_only", linkKbps: 2_000, oneWayMs: 25, keyframeIntervalMs: 2_000, keyframeRawBytes: 90_000, deltaRawBytes: 7_000, stall: { everyMs: 2_000, ms: 250 } },
  { name: "mid_5000kbps_20ms", driverMode: "bitrate_and_fps", linkKbps: 5_000, oneWayMs: 20, keyframeIntervalMs: 2_000, keyframeRawBytes: 90_000, deltaRawBytes: 7_000, kfMult: 10 },
  { name: "lan_20000kbps_5ms", driverMode: "bitrate_and_fps", linkKbps: 20_000, oneWayMs: 5, keyframeIntervalMs: 2_000, keyframeRawBytes: 90_000, deltaRawBytes: 7_000, kfMult: 10 },
  { name: "relay_1000kbps_60ms_ack", driverMode: "bitrate_and_fps", linkKbps: 1_000, oneWayMs: 60, keyframeIntervalMs: 2_000, keyframeRawBytes: 90_000, deltaRawBytes: 7_000, kfMult: 10, acknowledgements: true, hideSocketBuffered: true },
  { name: "lan_20000kbps_5ms_ack", driverMode: "bitrate_and_fps", linkKbps: 20_000, oneWayMs: 5, keyframeIntervalMs: 2_000, keyframeRawBytes: 90_000, deltaRawBytes: 7_000, kfMult: 10, acknowledgements: true },
];

for (const s of DESKTOP_SCENARIOS) console.log(JSON.stringify(await runDesktopLanes(s)));
console.log(JSON.stringify(await runAppleStreams("apple_unpaced_1000kbps_40ms", [{ label: "unpaced", paced: false, linkKbps: 1_000, oneWayMs: 40 }])));
console.log(JSON.stringify(await runAppleStreams("apple_paced_1000kbps_40ms", [{ label: "phone", paced: true, linkKbps: 1_000, oneWayMs: 40 }])));
console.log(JSON.stringify(await runAppleStreams("apple_paced_600kbps_120ms", [{ label: "phone", paced: true, linkKbps: 600, oneWayMs: 120 }])));
console.log(JSON.stringify(await runAppleStreams("apple_paced_400kbps_200ms_3g", [{ label: "phone", paced: true, linkKbps: 400, oneWayMs: 200 }])));
console.log(JSON.stringify(await runAppleStreams("apple_paced_5000kbps_20ms", [{ label: "phone", paced: true, linkKbps: 5_000, oneWayMs: 20 }])));
console.log(JSON.stringify(await runAppleStreams("apple_paced_20000kbps_5ms_wifi_stall", [{ label: "phone", paced: true, linkKbps: 20_000, oneWayMs: 5, stall: { everyMs: 2_000, ms: 250 } }])));
console.log(JSON.stringify(await runAppleStreams("apple_multi_viewer_lan_and_600kbps", [
  { label: "lan", paced: true, linkKbps: 20_000, oneWayMs: 5 },
  { label: "phone_600", paced: true, linkKbps: 600, oneWayMs: 120 },
])));

console.log(JSON.stringify(await runDesktopLanes({ name: "dual_mac_desktop_2000kbps", driverMode: "bitrate_and_fps", linkKbps: 2_000, oneWayMs: 25, keyframeIntervalMs: 2_000, keyframeRawBytes: 90_000, deltaRawBytes: 7_000, kfMult: 10 }, 2, false)));
console.log(JSON.stringify(await runDesktopLanes({ name: "dual_mac_desktop_5000kbps", driverMode: "bitrate_and_fps", linkKbps: 5_000, oneWayMs: 20, keyframeIntervalMs: 2_000, keyframeRawBytes: 90_000, deltaRawBytes: 7_000, kfMult: 10 }, 2, false)));
console.log(JSON.stringify(await runAppPreviewsScenario(1_000, 60, 1, true)));
console.log(JSON.stringify(await runAppPreviewsScenario(2_000, 25, 1, true)));
console.log(JSON.stringify(await runAppPreviewsScenario(2_000, 25, 4, false)));
console.log(JSON.stringify(await runAppleStreams("dual_apple_compare_2000kbps", [
  { label: "compare-ios", paced: true, linkKbps: 2_000, oneWayMs: 40 },
  { label: "compare-companion", paced: true, linkKbps: 2_000, oneWayMs: 40 },
], 2_000)));

if (RUN_LOOPBACK) {
  console.log(JSON.stringify(await runLiveMacDesktopLoopback(1_000, 5_000, false)));
  console.log(JSON.stringify(await runLiveMacDesktopLoopback(1_000, 5_000, true)));
  console.log(JSON.stringify(await runLiveMacDesktopLoopback(20_000, 3_000, true)));
  console.log(JSON.stringify(await runLiveAppleRelayLoopback(1_000, 5_000)));
}
process.exit(0);
