// Run from repo root (Node 24+ / 26+):
//   node --import ./apps/ade-cli/node_modules/tsx/dist/loader.mjs scripts/perf/service/app-control-browser-sync-stream.bench.mts
// Env flags:
//   SKIP_LOOPBACK=1   Run deterministic virtual-clock + CPU suites only
//   DURATION_MS=20000 Override deterministic scenario duration (default 20000 ms)
//
// Measures:
//   1. `appControlSyncStream.ts` single-viewer interactive streaming across LAN,
//      LTE, weak LTE, 3G, and stalled Wi-Fi at realistic CDP frame sizes (40-160 KB)
//      and 60 Hz monitor-refresh capture rates, with concurrent `appControl.input`
//      and control/chat traffic sharing the sync WebSocket.
//   2. Multi-viewer & slow-consumer isolation (fast LAN + slow 3G + stalled viewer
//      on the same lane) and multi-lane shared-connection fairness (4-lane grid and
//      reconnect overlap sharing one sync WebSocket).
//   3. Opt-in & zero background drain checks + CPU hot-path cost (0 / 1 / 8 subs).
//   4. Mobile browser pull-poll (`workTools.readBrowserTabFrame` + `createBuiltInBrowserPreviewStreams`)
//      bandwidth, static-page redundancy, multi-viewer contention, and input RTT.
//   5. Live local 127.0.0.1 TCP + WebSocket loopback through a token-bucket throttle
//      proxy for App Control (single, multi-viewer, 4-lane grid) and Browser pull-poll.

import net from "node:net";
import { performance } from "node:perf_hooks";
import { WebSocket, WebSocketServer } from "ws";

import type {
  AppControlEventPayload,
  AppControlScreencastFrame,
  AppControlSession,
} from "../../../apps/desktop/src/shared/types/appControl";
import type { SyncAppControlStreamFramePayload } from "../../../apps/desktop/src/shared/types/sync";
import { createAppControlSyncStream } from "../../../apps/ade-cli/src/services/sync/appControlSyncStream";
import { createBuiltInBrowserPreviewStreams } from "../../../apps/desktop/src/main/services/builtInBrowser/builtInBrowserPreviewStream";

const PEER_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
const CHAT_BG_BACKPRESSURE_BYTES = 512 * 1024;
const DURATION_MS = Number(process.env.DURATION_MS ?? 20_000);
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
  totalBytesEnqueued = 0;
  secondHalfBytesEnqueued = 0;

  constructor(clock: VirtualClock, linkKbps: number, oneWayMs: number, stall?: StallSpec) {
    this.clock = clock;
    this.bytesPerMs = linkKbps / 8;
    this.oneWayMs = oneWayMs;
    this.stall = stall;
  }

  private awake(at: number): number {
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
    this.totalBytesEnqueued += bytes;
    if (this.clock.nowMs >= DURATION_MS / 2) this.secondHalfBytesEnqueued += bytes;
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

const maxOf = (vals: number[]): number | null =>
  (vals.length ? Math.round(vals.reduce((a, b) => (b > a ? b : a), vals[0]!)) : null);

function makeBase64Body(bytes: number, tag: number): string {
  const prefix = `F${String(tag).padStart(7, "0")}`;
  return prefix + "A".repeat(Math.max(0, bytes - prefix.length));
}

function makeSession(laneId: string, id = `app-${laneId}`): AppControlSession {
  return {
    id,
    appKind: "electron",
    label: `App ${laneId}`,
    laneId,
    chatSessionId: null,
    provider: "cdp",
    driver: "electron",
    status: "connected",
    cdpTargetId: `page-${laneId}`,
    startedAt: "2026-12-16T00:00:00.000Z",
    connectedAt: "2026-12-16T00:00:00.000Z",
    lastError: null,
  } as unknown as AppControlSession;
}

function makeAppFrame(laneId: string, sessionId: string, data: string, atMs: number): AppControlScreencastFrame {
  return {
    sessionId,
    laneId,
    cdpTargetId: `page-${laneId}`,
    mimeType: "image/jpeg",
    data,
    width: 1280,
    height: 800,
    scale: 1,
    viewportWidth: 1280,
    viewportHeight: 800,
    devicePixelRatio: 2,
    scaleX: 1,
    scaleY: 1,
    capturedAt: String(Math.round(atMs)),
  } as AppControlScreencastFrame;
}

function scheduleCompetingTraffic(clock: VirtualClock, link: SimulatedLink) {
  const controlLat: number[] = [];
  let samples256 = 0;
  let samples512 = 0;
  let totalSamples = 0;
  for (let t = 1_000; t < DURATION_MS; t += 500) {
    clock.scheduleAt(t, () => {
      const sentAt = clock.nowMs;
      link.enqueue(256, () => {
        if (sentAt >= DURATION_MS / 2) controlLat.push(clock.nowMs - sentAt);
      });
    });
  }
  for (let t = 50; t < DURATION_MS; t += 50) {
    clock.scheduleAt(t, () => {
      totalSamples += 1;
      const buf = link.bufferedAmount();
      if (buf >= 256 * 1024) samples256 += 1;
      if (buf >= CHAT_BG_BACKPRESSURE_BYTES) samples512 += 1;
    });
  }
  return {
    control: () => ({ p50: pct(controlLat, 0.5), p90: pct(controlLat, 0.9), max: maxOf(controlLat) }),
    pctAbove256: () => (totalSamples ? +((samples256 / totalSamples) * 100).toFixed(1) : 0),
    pctAbove512: () => (totalSamples ? +((samples512 / totalSamples) * 100).toFixed(1) : 0),
  };
}

// ---------------------------------------------------------------------------
// Suite 1: Single interactive iPhone App Control viewer across network profiles
// ---------------------------------------------------------------------------

type AppControlScenarioSpec = {
  name: string;
  linkKbps: number;
  oneWayMs: number;
  frameBytes: number;
  sourceFps: number;
  maxFps?: number;
  stall?: StallSpec;
  acknowledgements?: boolean;
  /** Models a relay hop or kernel SO_SNDBUF where ws.bufferedAmount stays 0. */
  relayHop?: boolean;
};

async function runSingleInteractiveAppControl(spec: AppControlScenarioSpec) {
  const clock = new VirtualClock();
  const link = new SimulatedLink(clock, spec.linkKbps, spec.oneWayMs, spec.stall);
  const bg = scheduleCompetingTraffic(clock, link);
  const session = makeSession("lane-1");
  let emitFn: ((e: AppControlEventPayload) => void) | null = null;
  const emit = (event: AppControlEventPayload): void => { emitFn?.(event); };
  let pendingReads = 0;
  let clicksApplied = 0;
  const ackHandlers = new Map<string, (ackId: number) => boolean>();

  const stream = createAppControlSyncStream({
    logger: NOOP_LOG,
    now: () => clock.nowMs,
    setTimer: (cb, ms) => clock.schedule(ms, cb),
    clearTimer: (h) => clock.cancel(h as ScheduledEvent),
    source: {
      getStatus: () => ({ laneId: "lane-1", supported: true, activeSession: session, sessions: [session] }),
      subscribeEvents: (fn) => { emitFn = fn; return () => { emitFn = null; }; },
      click: async () => { clicksApplied += 1; return { ok: true }; },
      scroll: async () => ({ ok: true }),
      typeText: async () => ({ ok: true }),
      dispatchKey: async () => ({ ok: true }),
    },
  });

  const frameLat2: number[] = [];
  const inputRtt2: number[] = [];
  let deliveredTotal = 0;
  let delivered2 = 0;
  let lastDeliveredSeq = -1;
  let lastDeliveredTag = -1;
  let finalEmittedTag = -1;
  let inputAccepted = 0;
  let inputRejected = 0;

  const frameWireOverhead = 380;
  const sink = {
    connectionId: "conn-phone",
    sendFrame(payload: SyncAppControlStreamFramePayload) {
      if (!spec.relayHop && link.bufferedAmount() >= PEER_BACKPRESSURE_BYTES) return false;
      const wireBytes = payload.data.length + frameWireOverhead;
      const capturedAt = Number(payload.capturedAt);
      const tag = Number(payload.data.slice(1, 8));
      const seq = payload.seq;
      const ackId = payload.ackId;
      const subId = payload.subscriptionId;
      link.enqueue(wireBytes, () => {
        deliveredTotal += 1;
        lastDeliveredSeq = seq;
        lastDeliveredTag = tag;
        if (capturedAt >= DURATION_MS / 2) {
          delivered2 += 1;
          frameLat2.push(clock.nowMs - capturedAt);
        }
        if (typeof ackId === "number" && ackId > 0) {
          clock.schedule(spec.oneWayMs, () => {
            ackHandlers.get(subId)?.(ackId);
          });
        }
      });
      return true;
    },
    sendEnded() {},
    pendingBytes() {
      pendingReads += 1;
      return spec.relayHop ? 0 : link.bufferedAmount();
    },
    registerAckHandler(subscriptionId: string, handler: (ackId: number) => boolean) {
      ackHandlers.set(subscriptionId, handler);
      return () => {
        if (ackHandlers.get(subscriptionId) === handler) ackHandlers.delete(subscriptionId);
      };
    },
  };

  await stream.subscribe({
    laneId: "lane-1",
    subscriptionId: "ios-sub-1",
    connectionId: "conn-phone",
    maxFps: spec.maxFps ?? 10,
    ...(spec.acknowledgements ? { acknowledgements: true } : {}),
    sink,
  });

  const stepMs = 1_000 / spec.sourceFps;
  let tagCounter = 0;
  // Pre-build a small pool of unique base64 payloads so frames differ like real repaints.
  const payloadPool = Array.from({ length: 16 }, (_, idx) => makeBase64Body(spec.frameBytes, idx));
  for (let t = 0; t < DURATION_MS; t += stepMs) {
    const at = Math.round(t);
    clock.scheduleAt(at, () => {
      tagCounter += 1;
      finalEmittedTag = tagCounter;
      const body = tagCounter === Math.floor(DURATION_MS / stepMs)
        ? makeBase64Body(spec.frameBytes, tagCounter)
        : `F${String(tagCounter).padStart(7, "0")}${payloadPool[tagCounter % payloadPool.length]!.slice(8)}`;
      emit({
        type: "frame",
        laneId: "lane-1",
        frame: makeAppFrame("lane-1", session.id, body, clock.nowMs),
      } as AppControlEventPayload);
    });
  }

  // Schedule interactive taps from the phone every 500 ms once a frame is on screen.
  for (let t = 1_000; t < DURATION_MS; t += 500) {
    clock.scheduleAt(t, () => {
      if (lastDeliveredSeq < 0) return;
      const startedAt = clock.nowMs;
      const seqAtTap = lastDeliveredSeq;
      // Uplink one-way latency for tap command, then host validates + clicks, then reply rides shared downlink.
      clock.schedule(spec.oneWayMs, () => {
        void stream.input({
          laneId: "lane-1",
          subscriptionId: "ios-sub-1",
          connectionId: "conn-phone",
          sessionId: session.id,
          frameSeq: seqAtTap,
          event: { kind: "tap", x: 320, y: 240 },
        }).then(
          () => {
            inputAccepted += 1;
            link.enqueue(160, () => {
              if (startedAt >= DURATION_MS / 2) inputRtt2.push(clock.nowMs - startedAt);
            });
          },
          () => {
            inputRejected += 1;
          },
        );
      });
    });
  }

  // Pump in 20 ms slices so async `stream.input()` calls settle at the exact simulated time.
  for (let t = 20; t <= DURATION_MS; t += 20) {
    clock.runUntil(t);
    await new Promise((r) => setImmediate(r));
  }
  // Allow pending trailing frame + in-flight packets to flush.
  for (let t = DURATION_MS + 100; t <= DURATION_MS + 15_000; t += 500) {
    clock.drain(t);
    await new Promise((r) => setImmediate(r));
  }
  stream.dispose();

  const secondHalfSec = DURATION_MS / 2_000;
  return {
    suite: "appControlInteractive",
    scenario: spec.name,
    linkKbps: spec.linkKbps,
    frameKiB: Math.round(spec.frameBytes / 1024),
    sourceFps: spec.sourceFps,
    deliveredFps2ndHalf: +(delivered2 / secondHalfSec).toFixed(2),
    deliveredTotal,
    wireKbps2ndHalf: +((link.secondHalfBytesEnqueued * 8) / (DURATION_MS / 2)).toFixed(1),
    frameLatMs: { p50: pct(frameLat2, 0.5), p90: pct(frameLat2, 0.9), max: maxOf(frameLat2) },
    inputRttMs: { p50: pct(inputRtt2, 0.5), p90: pct(inputRtt2, 0.9), max: maxOf(inputRtt2) },
    input: { accepted: inputAccepted, rejected: inputRejected, clicksApplied },
    controlMs: bg.control(),
    peakBufferedKiB: Math.round(link.peakBufferedBytes / 1024),
    pctAbove256KiB: bg.pctAbove256(),
    pctAbove512KiB: bg.pctAbove512(),
    pendingBytesReads: pendingReads,
    finalFrameDelivered: lastDeliveredTag === finalEmittedTag,
  };
}

// ---------------------------------------------------------------------------
// Suite 2: Multi-viewer isolation & multi-lane shared-connection fairness
// ---------------------------------------------------------------------------

async function runMultiViewerIsolation(frameBytes: number, sourceFps: number) {
  const clock = new VirtualClock();
  const fastLink = new SimulatedLink(clock, 20_000, 5);
  const slowLink = new SimulatedLink(clock, 400, 200);
  const fastBg = scheduleCompetingTraffic(clock, fastLink);
  const slowBg = scheduleCompetingTraffic(clock, slowLink);
  const session = makeSession("lane-1");
  let emitFn: ((e: AppControlEventPayload) => void) | null = null;
  const emit = (event: AppControlEventPayload): void => { emitFn?.(event); };

  const stream = createAppControlSyncStream({
    logger: NOOP_LOG,
    now: () => clock.nowMs,
    setTimer: (cb, ms) => clock.schedule(ms, cb),
    clearTimer: (h) => clock.cancel(h as ScheduledEvent),
    source: {
      getStatus: () => ({ laneId: "lane-1", supported: true, activeSession: session, sessions: [session] }),
      subscribeEvents: (fn) => { emitFn = fn; return () => { emitFn = null; }; },
    },
  });

  const makeViewer = (name: string, link: SimulatedLink | null, stalled = false) => {
    const lat2: number[] = [];
    let del2 = 0;
    let delTotal = 0;
    let lastTag = -1;
    let refused = 0;
    let pendingReads = 0;
    return {
      name,
      sink: {
        connectionId: `conn-${name}`,
        sendFrame(payload: SyncAppControlStreamFramePayload) {
          if (stalled || !link) {
            refused += 1;
            return false;
          }
          if (link.bufferedAmount() >= PEER_BACKPRESSURE_BYTES) {
            refused += 1;
            return false;
          }
          const wireBytes = payload.data.length + 380;
          const at = Number(payload.capturedAt);
          const tag = Number(payload.data.slice(1, 8));
          link.enqueue(wireBytes, () => {
            delTotal += 1;
            lastTag = tag;
            if (at >= DURATION_MS / 2) {
              del2 += 1;
              lat2.push(clock.nowMs - at);
            }
          });
          return true;
        },
        sendEnded() {},
        pendingBytes() {
          pendingReads += 1;
          return stalled ? 512 * 1024 : (link ? link.bufferedAmount() : 0);
        },
      },
      summary: (bg?: ReturnType<typeof scheduleCompetingTraffic>, finalTag?: number) => ({
        viewer: name,
        fps2ndHalf: +(del2 / (DURATION_MS / 2_000)).toFixed(2),
        deliveredTotal: delTotal,
        refused,
        pendingBytesReads: pendingReads,
        wireKbps2ndHalf: link ? +((link.secondHalfBytesEnqueued * 8) / (DURATION_MS / 2)).toFixed(1) : 0,
        frameLatMs: { p50: pct(lat2, 0.5), p90: pct(lat2, 0.9), max: maxOf(lat2) },
        ...(bg ? { controlMs: bg.control(), pctAbove512KiB: bg.pctAbove512() } : {}),
        peakBufferedKiB: link ? Math.round(link.peakBufferedBytes / 1024) : 512,
        finalFrameDelivered: finalTag !== undefined ? lastTag === finalTag : undefined,
      }),
    };
  };

  const fast = makeViewer("fast_lan_20mbps", fastLink);
  const slow = makeViewer("slow_3g_400kbps", slowLink);
  const stalled = makeViewer("stalled_consumer", null, true);

  for (const v of [fast, slow, stalled]) {
    await stream.subscribe({
      laneId: "lane-1",
      subscriptionId: `sub-${v.name}`,
      connectionId: v.sink.connectionId,
      maxFps: 10,
      sink: v.sink,
    });
  }

  const basePayload = "A".repeat(Math.max(0, frameBytes - 8));
  const stepMs = 1_000 / sourceFps;
  let tag = 0;
  for (let t = 0; t < DURATION_MS; t += stepMs) {
    clock.scheduleAt(Math.round(t), () => {
      tag += 1;
      emit({
        type: "frame",
        laneId: "lane-1",
        frame: makeAppFrame("lane-1", session.id, `F${String(tag).padStart(7, "0")}${basePayload}`, clock.nowMs),
      } as AppControlEventPayload);
    });
  }

  clock.runUntil(DURATION_MS);
  clock.drain(DURATION_MS + 15_000);
  stream.dispose();

  return {
    suite: "multiViewerIsolation",
    scenario: `same_lane_fast_slow_stalled_${Math.round(frameBytes / 1024)}kb_${sourceFps}hz`,
    viewers: [
      fast.summary(fastBg, tag),
      slow.summary(slowBg, tag),
      stalled.summary(undefined, tag),
    ],
  };
}

async function runSharedConnectionMultiLane(
  name: string,
  linkKbps: number,
  oneWayMs: number,
  lanes: number,
  frameBytes: number,
  sourceFps: number,
  maxFps: number,
  sameLaneReconnectOverlap = false,
  opts: { acknowledgements?: boolean; relayHop?: boolean } = {},
) {
  const clock = new VirtualClock();
  const link = new SimulatedLink(clock, linkKbps, oneWayMs);
  const bg = scheduleCompetingTraffic(clock, link);
  let emitFn: ((e: AppControlEventPayload) => void) | null = null;
  const emit = (event: AppControlEventPayload): void => { emitFn?.(event); };
  let pendingReads = 0;
  const ackHandlers = new Map<string, (ackId: number) => boolean>();

  const stream = createAppControlSyncStream({
    logger: NOOP_LOG,
    now: () => clock.nowMs,
    setTimer: (cb, ms) => clock.schedule(ms, cb),
    clearTimer: (h) => clock.cancel(h as ScheduledEvent),
    source: {
      getStatus: () => ({ activeSession: null, sessions: [] }),
      subscribeEvents: (fn) => { emitFn = fn; return () => { emitFn = null; }; },
    },
  });

  const subStats: Array<{ id: string; laneId: string; del2: number; lat2: number[] }> = [];
  const subCount = sameLaneReconnectOverlap ? 2 : lanes;
  for (let i = 0; i < subCount; i += 1) {
    const laneId = sameLaneReconnectOverlap ? "lane-1" : `lane-${i + 1}`;
    const stat = { id: `sub-${i + 1}`, laneId, del2: 0, lat2: [] as number[] };
    subStats.push(stat);
    await stream.subscribe({
      laneId,
      subscriptionId: stat.id,
      connectionId: "conn-shared",
      maxFps,
      ...(opts.acknowledgements ? { acknowledgements: true } : {}),
      sink: {
        connectionId: "conn-shared",
        sendFrame(payload) {
          if (!opts.relayHop && link.bufferedAmount() >= PEER_BACKPRESSURE_BYTES) return false;
          const wireBytes = payload.data.length + 380;
          const at = Number(payload.capturedAt);
          const ackId = payload.ackId;
          const subId = payload.subscriptionId;
          link.enqueue(wireBytes, () => {
            if (at >= DURATION_MS / 2) {
              stat.del2 += 1;
              stat.lat2.push(clock.nowMs - at);
            }
            if (typeof ackId === "number" && ackId > 0) {
              clock.schedule(oneWayMs, () => {
                ackHandlers.get(subId)?.(ackId);
              });
            }
          });
          return true;
        },
        sendEnded() {},
        pendingBytes() {
          pendingReads += 1;
          return opts.relayHop ? 0 : link.bufferedAmount();
        },
        registerAckHandler(subscriptionId, handler) {
          ackHandlers.set(subscriptionId, handler);
          return () => {
            if (ackHandlers.get(subscriptionId) === handler) ackHandlers.delete(subscriptionId);
          };
        },
      },
    });
  }

  const basePayload = "B".repeat(Math.max(0, frameBytes - 8));
  const stepMs = 1_000 / sourceFps;
  const uniqueLanes = sameLaneReconnectOverlap ? 1 : lanes;
  for (let i = 0; i < uniqueLanes; i += 1) {
    const laneId = `lane-${i + 1}`;
    let tag = 0;
    for (let t = i * 7; t < DURATION_MS; t += stepMs) {
      clock.scheduleAt(Math.round(t), () => {
        tag += 1;
        emit({
          type: "frame",
          laneId,
          frame: makeAppFrame(laneId, `app-${laneId}`, `F${String(tag).padStart(7, "0")}${basePayload}`, clock.nowMs),
        } as AppControlEventPayload);
      });
    }
  }

  clock.runUntil(DURATION_MS);
  clock.drain(DURATION_MS + 15_000);
  stream.dispose();

  const secondHalfSec = DURATION_MS / 2_000;
  const perSubFps = subStats.map((s) => +(s.del2 / secondHalfSec).toFixed(2));
  const allLat = subStats.flatMap((s) => s.lat2);
  const minFps = Math.min(...perSubFps);
  const maxSubFps = Math.max(...perSubFps);
  return {
    suite: "sharedConnectionFairness",
    scenario: name,
    linkKbps,
    subscriptions: subCount,
    frameKiB: Math.round(frameBytes / 1024),
    sourceFps,
    aggFps2ndHalf: +perSubFps.reduce((a, b) => a + b, 0).toFixed(2),
    perSubFps,
    fairnessMinMaxRatio: maxSubFps > 0 ? +(minFps / maxSubFps).toFixed(2) : 0,
    wireKbps2ndHalf: +((link.secondHalfBytesEnqueued * 8) / (DURATION_MS / 2)).toFixed(1),
    frameLatMs: { p50: pct(allLat, 0.5), p90: pct(allLat, 0.9), max: maxOf(allLat) },
    controlMs: bg.control(),
    peakBufferedKiB: Math.round(link.peakBufferedBytes / 1024),
    pctAbove256KiB: bg.pctAbove256(),
    pctAbove512KiB: bg.pctAbove512(),
    pendingBytesReads: pendingReads,
  };
}

// ---------------------------------------------------------------------------
// Suite 3: Opt-in, zero background drain & CPU hotpath
// ---------------------------------------------------------------------------

async function runOptInAndCpuCheck() {
  let emitFn: ((e: AppControlEventPayload) => void) | null = null;
  const emit = (event: AppControlEventPayload): void => { emitFn?.(event); };
  let activeTimers = 0;
  let demandCalls = 0;
  let lastDemand: string[] = [];
  let clock = 1_000;
  const timers = new Set<number>();
  let nextTimerId = 1;

  const stream = createAppControlSyncStream({
    logger: NOOP_LOG,
    now: () => clock,
    setTimer: () => {
      const id = nextTimerId++;
      timers.add(id);
      activeTimers = timers.size;
      return id;
    },
    clearTimer: (h) => {
      timers.delete(h as number);
      activeTimers = timers.size;
    },
    source: {
      getStatus: () => ({ activeSession: null, sessions: [] }),
      subscribeEvents: (fn) => { emitFn = fn; return () => { emitFn = null; }; },
      setFrameDemand: (_source, lanes) => {
        demandCalls += 1;
        lastDemand = [...lanes].sort();
      },
    },
  });

  // 1) 0 viewers: 10,000 frames across 4 lanes
  const sampleFrame = makeAppFrame("lane-1", "app-lane-1", "C".repeat(80_000), 1_000);
  const t0 = performance.now();
  for (let i = 0; i < 10_000; i += 1) {
    clock += 16;
    emit({ type: "frame", laneId: "lane-1", frame: sampleFrame } as AppControlEventPayload);
  }
  const zeroViewerMs = +(performance.now() - t0).toFixed(2);
  const timersWhenIdle = activeTimers;
  const demandCallsWhenIdle = demandCalls;

  // 2) Subscribe 2 viewers to same lane -> verify demand calls, then release all -> verify 0 timers & empty demand
  await stream.subscribe({
    laneId: "lane-1",
    subscriptionId: "s1",
    connectionId: "c1",
    sink: { connectionId: "c1", sendFrame: () => true, sendEnded: () => {}, pendingBytes: () => 0 },
  });
  const demandAfterFirstSub = demandCalls;
  await stream.subscribe({
    laneId: "lane-1",
    subscriptionId: "s2",
    connectionId: "c2",
    sink: { connectionId: "c2", sendFrame: () => true, sendEnded: () => {}, pendingBytes: () => 0 },
  });
  const demandAfterSecondSameLaneSub = demandCalls;

  // 3) 8 subscriptions across 4 lanes: 3,600 frames (60 Hz x 60s)
  for (let i = 2; i <= 4; i += 1) {
    for (let v = 1; v <= 2; v += 1) {
      await stream.subscribe({
        laneId: `lane-${i}`,
        subscriptionId: `s-${i}-${v}`,
        connectionId: `c-${v}`,
        sink: { connectionId: `c-${v}`, sendFrame: () => true, sendEnded: () => {}, pendingBytes: () => 0 },
      });
    }
  }
  const laneFrames = Array.from({ length: 4 }, (_, idx) =>
    makeAppFrame(`lane-${idx + 1}`, `app-lane-${idx + 1}`, "D".repeat(80_000), clock),
  );
  const t1 = performance.now();
  for (let i = 0; i < 3_600; i += 1) {
    clock += 16;
    const laneIdx = i % 4;
    emit({ type: "frame", laneId: `lane-${laneIdx + 1}`, frame: laneFrames[laneIdx]! } as AppControlEventPayload);
  }
  const eightSubMs = +(performance.now() - t1).toFixed(2);

  stream.releaseConnection("c1");
  stream.releaseConnection("c2");
  stream.releaseConnection("c-1");
  stream.releaseConnection("c-2");
  const afterRelease = {
    subscriptions: stream.subscriptionCount(),
    activeTimers,
    lastDemand,
  };
  stream.dispose();

  return {
    suite: "optInAndCpu",
    zeroViewer10kFramesMs: zeroViewerMs,
    zeroViewerUsPerFrame: +((zeroViewerMs * 1_000) / 10_000).toFixed(2),
    timersWhenIdle,
    demandCallsWhenIdle,
    demandCallsOnSameLaneSecondSub: demandAfterSecondSameLaneSub - demandAfterFirstSub,
    eightSubs3600FramesMs: eightSubMs,
    afterRelease,
  };
}

// ---------------------------------------------------------------------------
// Suite 4: Mobile browser pull-poll (`workTools.readBrowserTabFrame`)
// ---------------------------------------------------------------------------

type BrowserPollSpec = {
  name: string;
  linkKbps: number;
  oneWayMs: number;
  frameBytes: number;
  staticPage: boolean;
  conditional: boolean;
  viewers: Array<{ label: string; pollMs: number; sharedLink: boolean }>;
};

async function runBrowserPullPollScenario(spec: BrowserPollSpec) {
  const clock = new VirtualClock();
  const primaryLink = new SimulatedLink(clock, spec.linkKbps, spec.oneWayMs);
  const bg = scheduleCompetingTraffic(clock, primaryLink);

  let captureCount = 0;
  let emittedCount = 0;
  let latestFrame: { dataUrl: string; width: number; height: number; capturedAt: string } | null = null;
  let pageVersion = 0;
  let metadataVersion = 0;
  const staticDataUrl = `data:image/jpeg;base64,${"E".repeat(spec.frameBytes)}`;

  // Drive the real `createBuiltInBrowserPreviewStreams` at the host's remote watch rate (4 fps).
  const timers = new Map<number, ScheduledEvent>();
  let nextHandle = 1;
  const preview = createBuiltInBrowserPreviewStreams({
    capture: async () => {
      captureCount += 1;
      const ver = spec.staticPage ? 0 : pageVersion;
      const dataUrl = spec.staticPage
        ? staticDataUrl
        : `data:image/jpeg;base64,V${String(ver).padStart(7, "0")}${"E".repeat(Math.max(0, spec.frameBytes - 8))}`;
      return { dataUrl, width: 1000, height: 1500 };
    },
    emit: (frame) => {
      emittedCount += 1;
      latestFrame = { dataUrl: frame.dataUrl, width: frame.width, height: frame.height, capturedAt: frame.capturedAt };
    },
    isTabAlive: () => true,
    isVisible: () => true,
    now: () => clock.nowMs,
    setLoopTimer: (fn, ms) => {
      const id = nextHandle++;
      const tick = () => {
        if (!timers.has(id)) return;
        fn();
        timers.set(id, clock.schedule(ms, tick));
      };
      timers.set(id, clock.schedule(ms, tick));
      return id as unknown as ReturnType<typeof setInterval>;
    },
    clearLoopTimer: (h) => {
      const id = h as unknown as number;
      const ev = timers.get(id);
      clock.cancel(ev);
      timers.delete(id);
    },
  });

  if (!spec.staticPage) {
    for (let t = 0; t < DURATION_MS; t += 250) {
      clock.scheduleAt(t, () => { pageVersion += 1; });
    }
  }
  // Mutate tab metadata (title / navigation state) every 1s to verify fresh metadata on unchanged replies.
  for (let t = 1_000; t < DURATION_MS; t += 1_000) {
    clock.scheduleAt(t, () => { metadataVersion += 1; });
  }

  let leaseTimer: ScheduledEvent | null = null;
  let started = false;
  const watchTabForRemote = (ifNoneMatchCapturedAt: string | null) => {
    if (leaseTimer) clock.cancel(leaseTimer);
    if (!started) {
      started = true;
      preview.start("tab-1", { fps: 4, maxWidth: 1000, owner: "remote" });
    }
    leaseTimer = clock.schedule(6_000, () => {
      started = false;
      preview.stop("tab-1", "remote");
      latestFrame = null;
    });
    const frame = latestFrame;
    const unchanged = Boolean(ifNoneMatchCapturedAt && frame && frame.capturedAt === ifNoneMatchCapturedAt);
    return {
      frame: unchanged ? null : frame,
      unchanged,
      frameCapturedAt: unchanged && frame ? frame.capturedAt : null,
      metadataVersion,
      navigation: { back: metadataVersion > 0, forward: metadataVersion % 2 === 0 },
    };
  };

  // Interactive browser input (`workTools.sendBrowserTabInput`) every 500 ms on primary phone link
  const inputRtt2: number[] = [];
  for (let t = 1_000; t < DURATION_MS; t += 500) {
    clock.scheduleAt(t, () => {
      const startedAt = clock.nowMs;
      clock.schedule(spec.oneWayMs + 4, () => {
        primaryLink.enqueue(180, () => {
          if (startedAt >= DURATION_MS / 2) inputRtt2.push(clock.nowMs - startedAt);
        });
      });
    });
  }

  const viewerSummaries: Array<{
    label: string;
    polls2ndHalf: number;
    uniqueFrames2ndHalf: number;
    unchangedReplies2ndHalf: number;
    redundantReplies2ndHalf: number;
    freshMetadataUpdates2ndHalf: number;
    pollRttMs: { p50: number | null; p90: number | null; max: number | null };
  }> = [];

  for (const [idx, v] of spec.viewers.entries()) {
    const vLink = v.sharedLink ? primaryLink : new SimulatedLink(clock, spec.linkKbps, spec.oneWayMs);
    let polls2 = 0;
    let unique2 = 0;
    let unchanged2 = 0;
    let redundant2 = 0;
    let freshMeta2 = 0;
    let lastSeenCapturedAt: string | null = null;
    let lastSeenMetaVersion = -1;
    const pollRtt2: number[] = [];

    const runPoll = () => {
      if (clock.nowMs >= DURATION_MS) return;
      const pollStartedAt = clock.nowMs;
      const token = spec.conditional ? lastSeenCapturedAt : null;
      // Uplink request + 4 ms desktop-bridge hop
      clock.schedule(spec.oneWayMs + 4, () => {
        const res = watchTabForRemote(token);
        const replyBytes = res.frame
          ? res.frame.dataUrl.length + 340
          : (res.unchanged ? 320 : 240);
        const capturedAt = res.frame?.capturedAt ?? res.frameCapturedAt;
        vLink.enqueue(replyBytes, () => {
          if (pollStartedAt >= DURATION_MS / 2) {
            polls2 += 1;
            pollRtt2.push(clock.nowMs - pollStartedAt);
            if (res.unchanged) unchanged2 += 1;
            else if (capturedAt && capturedAt !== lastSeenCapturedAt) unique2 += 1;
            else if (res.frame) redundant2 += 1;
            if (res.metadataVersion > lastSeenMetaVersion) freshMeta2 += 1;
          }
          lastSeenMetaVersion = Math.max(lastSeenMetaVersion, res.metadataVersion);
          if (capturedAt) lastSeenCapturedAt = capturedAt;
          const elapsed = clock.nowMs - pollStartedAt;
          const wait = Math.max(0, v.pollMs - elapsed);
          if (clock.nowMs + wait < DURATION_MS) clock.schedule(wait, runPoll);
        });
      });
    };
    clock.scheduleAt(idx * 50, runPoll);
    viewerSummaries.push({
      label: v.label,
      get polls2ndHalf() { return polls2; },
      get uniqueFrames2ndHalf() { return unique2; },
      get unchangedReplies2ndHalf() { return unchanged2; },
      get redundantReplies2ndHalf() { return redundant2; },
      get freshMetadataUpdates2ndHalf() { return freshMeta2; },
      get pollRttMs() { return { p50: pct(pollRtt2, 0.5), p90: pct(pollRtt2, 0.9), max: maxOf(pollRtt2) }; },
    });
  }

  // Pump virtual clock in 20 ms slices so async capture() promises resolve cleanly between ticks.
  for (let t = 20; t <= DURATION_MS; t += 20) {
    clock.runUntil(t);
    await new Promise((r) => setImmediate(r));
  }
  clock.drain(DURATION_MS + 15_000);
  await new Promise((r) => setImmediate(r));
  const afterLeaseExpiryStopped = !started && !preview.hasWatchers("tab-1");
  preview.dispose();

  return {
    suite: "browserPullPoll",
    scenario: spec.name,
    conditional: spec.conditional,
    linkKbps: spec.linkKbps,
    frameKiB: Math.round(spec.frameBytes / 1024),
    staticPage: spec.staticPage,
    hostCaptures: captureCount,
    hostUniqueEmits: emittedCount,
    primaryWireKbps2ndHalf: +((primaryLink.secondHalfBytesEnqueued * 8) / (DURATION_MS / 2)).toFixed(1),
    inputRttMs: { p50: pct(inputRtt2, 0.5), p90: pct(inputRtt2, 0.9), max: maxOf(inputRtt2) },
    controlMs: bg.control(),
    peakBufferedKiB: Math.round(primaryLink.peakBufferedBytes / 1024),
    pctAbove512KiB: bg.pctAbove512(),
    leaseAutoStopped: afterLeaseExpiryStopped,
    viewers: viewerSummaries.map((v) => ({
      label: v.label,
      pollsPerSec2ndHalf: +(v.polls2ndHalf / (DURATION_MS / 2_000)).toFixed(2),
      uniqueFps2ndHalf: +(v.uniqueFrames2ndHalf / (DURATION_MS / 2_000)).toFixed(2),
      unchangedReplies2ndHalf: v.unchangedReplies2ndHalf,
      redundantReplies2ndHalf: v.redundantReplies2ndHalf,
      freshMetadataUpdates2ndHalf: v.freshMetadataUpdates2ndHalf,
      pollRttMs: v.pollRttMs,
    })),
  };
}

async function runBrowserLeaseDowngradeBench() {
  const clock = new VirtualClock();
  const timers = new Map<number, ScheduledEvent>();
  let nextHandle = 1;
  let phaseCaptures = 0;
  let lastCaptureWidth = 0;
  const preview = createBuiltInBrowserPreviewStreams({
    capture: async (_tabId, maxWidth) => {
      phaseCaptures += 1;
      lastCaptureWidth = maxWidth;
      return { dataUrl: `data:image/jpeg;base64,w${maxWidth}-${phaseCaptures}`, width: maxWidth, height: 800 };
    },
    emit: () => {},
    isTabAlive: () => true,
    isVisible: () => true,
    now: () => clock.nowMs,
    setLoopTimer: (fn, ms) => {
      const id = nextHandle++;
      const tick = () => {
        if (!timers.has(id)) return;
        fn();
        timers.set(id, clock.schedule(ms, tick));
      };
      timers.set(id, clock.schedule(ms, tick));
      return id as unknown as ReturnType<typeof setInterval>;
    },
    clearLoopTimer: (h) => {
      const id = h as unknown as number;
      clock.cancel(timers.get(id));
      timers.delete(id);
    },
  });

  const pump = async (ms: number) => {
    const end = clock.nowMs + ms;
    for (let t = clock.nowMs + 20; t <= end; t += 20) {
      clock.runUntil(t);
      await new Promise((r) => setImmediate(r));
    }
  };

  // Phase 1: Local 24 fps card + remote 4 fps phone (1000px) -> runs at 24 fps, 1000px.
  preview.start("tab-1", { fps: 24, maxWidth: 640, owner: "local-wc-1" });
  preview.start("tab-1", { fps: 4, maxWidth: 1000, owner: "remote" });
  phaseCaptures = 0;
  await pump(2_000);
  const capturesWithLocal24Fps = phaseCaptures;
  const widthPhase1 = lastCaptureWidth;

  // Phase 2: Local card unmounts -> steps down to 4 fps immediately (6x fewer captures).
  preview.stop("tab-1", "local-wc-1");
  phaseCaptures = 0;
  await pump(2_000);
  const capturesAfterLocalStop = phaseCaptures;

  // Phase 3: Wider remote viewer joins -> updateOwner widens to 1280px immediately.
  preview.updateOwner("tab-1", "remote", { fps: 4, maxWidth: 1280 });
  await pump(500);
  const widthAfterUpgrade = lastCaptureWidth;

  // Phase 4: Wider remote viewer lease expires -> updateOwner steps back down to 1000px.
  preview.updateOwner("tab-1", "remote", { fps: 4, maxWidth: 1000 });
  await pump(500);
  const widthAfterDowngrade = lastCaptureWidth;

  preview.stop("tab-1", "remote");
  const watchersAfterStop = preview.hasWatchers("tab-1");
  preview.dispose();

  return {
    suite: "browserLeaseDowngrade",
    capturesIn2sWithLocal24Fps: capturesWithLocal24Fps,
    capturesIn2sAfterLocalStop4Fps: capturesAfterLocalStop,
    captureReductionRatio: capturesAfterLocalStop > 0 ? +(capturesWithLocal24Fps / capturesAfterLocalStop).toFixed(2) : null,
    widthPhase1,
    widthAfterUpgrade,
    widthAfterDowngrade,
    watchersAfterStop,
  };
}

// ---------------------------------------------------------------------------
// Suite 5: Live local 127.0.0.1 TCP + WebSocket loopback with throttle proxy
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
        const t = setTimeout(() => {
          timers.delete(t);
          flush();
        }, Math.min(20, Math.max(5, Math.ceil((1_024 - bucket) / bytesPerMs))));
        timers.add(t);
        timer = t;
      }
    };

    upstream.on("data", (chunk: Buffer) => {
      pending.push(chunk);
      pendingBytes += chunk.byteLength;
      if (pendingBytes >= 32_768 && !upstream.isPaused()) upstream.pause();
      if (!timer) flush();
    });

    const cleanup = () => {
      if (timer) { clearTimeout(timer); timers.delete(timer); timer = null; }
      clientSock.destroy();
      upstream.destroy();
      sockets.delete(clientSock);
      sockets.delete(upstream);
    };
    clientSock.on("close", cleanup);
    clientSock.on("error", cleanup);
    upstream.on("close", cleanup);
    upstream.on("error", cleanup);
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

async function runLiveAppControlLoopback(opts: {
  name: string;
  durationMs: number;
  frameBytes: number;
  sourceFps: number;
  acknowledgements?: boolean;
  viewers: Array<{ label: string; linkKbps: number | null; lanes: number; maxFps: number }>;
}) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false });
  await new Promise<void>((r) => wss.once("listening", r));
  const wsPort = (wss.address() as net.AddressInfo).port;

  let emitFn: ((e: AppControlEventPayload) => void) | null = null;
  const emit = (event: AppControlEventPayload): void => { emitFn?.(event); };
  const maxLanes = Math.max(...opts.viewers.map((v) => v.lanes));
  const sessions = Array.from({ length: maxLanes }, (_, i) => makeSession(`lane-${i + 1}`));
  const stream = createAppControlSyncStream({
    logger: NOOP_LOG,
    source: {
      getStatus: (args) => {
        const lane = args?.laneId ?? "lane-1";
        const s = sessions.find((x) => x.laneId === lane) ?? null;
        return { laneId: lane, supported: true, activeSession: s, sessions };
      },
      subscribeEvents: (fn) => { emitFn = fn; return () => { emitFn = null; }; },
      click: async () => ({ ok: true }),
      scroll: async () => ({ ok: true }),
      typeText: async () => ({ ok: true }),
      dispatchKey: async () => ({ ok: true }),
    },
  });

  const proxies: Array<Awaited<ReturnType<typeof startTcpThrottleProxy>>> = [];
  const clientSockets: WebSocket[] = [];
  const serverSockets: WebSocket[] = [];
  const results: Array<{
    label: string;
    linkKbps: number | null;
    lanes: number;
    deliveredTotal: number;
    fps2ndHalf: number;
    perLaneFps2ndHalf?: number[];
    wireKbps2ndHalf: number;
    frameLatMs: { p50: number | null; p90: number | null; max: number | null };
    inputRttMs: { p50: number | null; p90: number | null; max: number | null };
    inputCount: number;
    peakBufferedKiB: number;
  }> = [];

  const startWall = Date.now();
  const halfWall = startWall + opts.durationMs / 2;

  const viewerRuntimes: Array<{
    stop: () => void;
    snapshot: () => (typeof results)[number];
  }> = [];

  for (const [vIdx, v] of opts.viewers.entries()) {
    const proxy = v.linkKbps ? await startTcpThrottleProxy(wsPort, v.linkKbps) : null;
    if (proxy) proxies.push(proxy);
    const serverReady = new Promise<WebSocket>((r) => wss.once("connection", r));
    const clientWs = new WebSocket(`ws://127.0.0.1:${proxy ? proxy.port : wsPort}`, { perMessageDeflate: false });
    await new Promise<void>((res, rej) => { clientWs.once("open", res); clientWs.once("error", rej); });
    const peerWs = await serverReady;
    clientSockets.push(clientWs);
    serverSockets.push(peerWs);

    const connId = `live-conn-${vIdx}`;
    const ackHandlers = new Map<string, (ackId: number) => boolean>();
    let peakBuf = 0;
    let wireBytes2 = 0;
    let delTotal = 0;
    let del2 = 0;
    const perLaneDel2 = Array.from({ length: v.lanes }, () => 0);
    const frameLat2: number[] = [];
    const inputRtt2: number[] = [];
    let lastSeqLane1 = -1;

    peerWs.on("message", (raw: Buffer | ArrayBuffer | Buffer[]) => {
      const msg = JSON.parse(raw.toString("utf8")) as {
        type: string;
        id?: number;
        seq?: number;
        sentAt?: number;
        payload?: { subscriptionId?: string; ackId?: number };
      };
      if (msg.type === "appControl.streamAck" && msg.payload) {
        const subId = msg.payload.subscriptionId;
        const ackId = msg.payload.ackId;
        if (typeof subId === "string" && typeof ackId === "number") {
          ackHandlers.get(subId)?.(ackId);
        }
        return;
      }
      if (msg.type === "appControl.input") {
        void stream.input({
          laneId: "lane-1",
          subscriptionId: `${connId}-lane-1`,
          connectionId: connId,
          sessionId: "app-lane-1",
          frameSeq: msg.seq,
          event: { kind: "tap", x: 100, y: 100 },
        }).then(
          () => {
            if (peerWs.readyState === WebSocket.OPEN) {
              peerWs.send(JSON.stringify({ type: "appControl.inputResult", id: msg.id, ok: true, sentAt: msg.sentAt }));
            }
          },
          () => {
            if (peerWs.readyState === WebSocket.OPEN) {
              peerWs.send(JSON.stringify({ type: "appControl.inputResult", id: msg.id, ok: false, sentAt: msg.sentAt }));
            }
          },
        );
      }
    });

    clientWs.on("message", (raw: Buffer | ArrayBuffer | Buffer[]) => {
      const bytes = Buffer.isBuffer(raw) ? raw.byteLength : Buffer.byteLength(String(raw));
      const nowMs = Date.now();
      if (nowMs >= halfWall) wireBytes2 += bytes;
      const msg = JSON.parse(raw.toString("utf8")) as {
        type: string;
        sentAt?: number;
        payload?: SyncAppControlStreamFramePayload;
      };
      if (msg.type === "appControl.inputResult" && typeof msg.sentAt === "number") {
        if (nowMs >= halfWall) inputRtt2.push(Math.max(0, nowMs - msg.sentAt));
        return;
      }
      if (msg.type === "appControl.streamFrame" && msg.payload) {
        if (typeof msg.payload.ackId === "number" && msg.payload.ackId > 0 && clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(JSON.stringify({
            type: "appControl.streamAck",
            payload: { subscriptionId: msg.payload.subscriptionId, ackId: msg.payload.ackId },
          }));
        }
        delTotal += 1;
        if (msg.payload.laneId === "lane-1") lastSeqLane1 = msg.payload.seq;
        const capAt = Number(msg.payload.capturedAt);
        if (nowMs >= halfWall) {
          del2 += 1;
          const laneNum = Number(msg.payload.laneId.replace("lane-", "")) - 1;
          if (laneNum >= 0 && laneNum < perLaneDel2.length) perLaneDel2[laneNum] = perLaneDel2[laneNum]! + 1;
          frameLat2.push(Math.max(0, nowMs - capAt));
        }
      }
    });

    for (let l = 1; l <= v.lanes; l += 1) {
      const laneId = `lane-${l}`;
      await stream.subscribe({
        laneId,
        subscriptionId: `${connId}-${laneId}`,
        connectionId: connId,
        maxFps: v.maxFps,
        ...(opts.acknowledgements ? { acknowledgements: true } : {}),
        sink: {
          connectionId: connId,
          sendFrame(payload) {
            if (peerWs.readyState !== WebSocket.OPEN || peerWs.bufferedAmount >= PEER_BACKPRESSURE_BYTES) return false;
            peerWs.send(JSON.stringify({ type: "appControl.streamFrame", payload }));
            if (peerWs.bufferedAmount > peakBuf) peakBuf = peerWs.bufferedAmount;
            return true;
          },
          sendEnded() {},
          pendingBytes: () => peerWs.bufferedAmount,
          isClosed: () => peerWs.readyState !== WebSocket.OPEN,
          registerAckHandler(subscriptionId, handler) {
            ackHandlers.set(subscriptionId, handler);
            return () => {
              if (ackHandlers.get(subscriptionId) === handler) ackHandlers.delete(subscriptionId);
            };
          },
        },
      });
    }

    let inputId = 0;
    const inputInterval = setInterval(() => {
      if (lastSeqLane1 < 0 || clientWs.readyState !== WebSocket.OPEN) return;
      inputId += 1;
      clientWs.send(JSON.stringify({ type: "appControl.input", id: inputId, seq: lastSeqLane1, sentAt: Date.now() }));
    }, 400);

    viewerRuntimes.push({
      stop: () => clearInterval(inputInterval),
      snapshot: () => ({
        label: v.label,
        linkKbps: v.linkKbps,
        lanes: v.lanes,
        deliveredTotal: delTotal,
        fps2ndHalf: +(del2 / (opts.durationMs / 2_000)).toFixed(2),
        ...(v.lanes > 1 ? { perLaneFps2ndHalf: perLaneDel2.map((n) => +(n / (opts.durationMs / 2_000)).toFixed(2)) } : {}),
        wireKbps2ndHalf: +((wireBytes2 * 8) / (opts.durationMs / 2)).toFixed(1),
        frameLatMs: { p50: pct(frameLat2, 0.5), p90: pct(frameLat2, 0.9), max: maxOf(frameLat2) },
        inputRttMs: { p50: pct(inputRtt2, 0.5), p90: pct(inputRtt2, 0.9), max: maxOf(inputRtt2) },
        inputCount: inputRtt2.length,
        peakBufferedKiB: Math.round(peakBuf / 1024),
      }),
    });
  }

  const basePayload = "L".repeat(Math.max(0, opts.frameBytes - 8));
  let frameTag = 0;
  const emitInterval = setInterval(() => {
    const nowMs = Date.now();
    for (let l = 1; l <= maxLanes; l += 1) {
      frameTag += 1;
      const laneId = `lane-${l}`;
      emit({
        type: "frame",
        laneId,
        frame: makeAppFrame(laneId, `app-${laneId}`, `F${String(frameTag).padStart(7, "0")}${basePayload}`, nowMs),
      } as AppControlEventPayload);
    }
  }, Math.max(10, Math.round(1_000 / opts.sourceFps)));

  await new Promise<void>((r) => setTimeout(r, opts.durationMs));
  clearInterval(emitInterval);
  for (const rt of viewerRuntimes) rt.stop();
  await new Promise<void>((r) => setTimeout(r, 250));

  for (const rt of viewerRuntimes) results.push(rt.snapshot());

  stream.dispose();
  for (const ws of [...clientSockets, ...serverSockets]) ws.terminate();
  for (const p of proxies) await p.close();
  await new Promise<void>((r) => wss.close(() => r()));

  return {
    suite: "liveLoopback",
    scenario: opts.name,
    durationMs: opts.durationMs,
    frameKiB: Math.round(opts.frameBytes / 1024),
    viewers: results,
  };
}

async function runLiveBrowserPollLoopback(
  linkKbps: number,
  durationMs: number,
  frameBytes: number,
  staticPage: boolean,
  conditional: boolean,
) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false });
  await new Promise<void>((r) => wss.once("listening", r));
  const wsPort = (wss.address() as net.AddressInfo).port;
  const proxy = await startTcpThrottleProxy(wsPort, linkKbps);

  const serverReady = new Promise<WebSocket>((r) => wss.once("connection", r));
  const clientWs = new WebSocket(`ws://127.0.0.1:${proxy.port}`, { perMessageDeflate: false });
  await new Promise<void>((res, rej) => { clientWs.once("open", res); clientWs.once("error", rej); });
  const peerWs = await serverReady;

  const basePayload = "B".repeat(Math.max(0, frameBytes - 8));
  let ver = 0;
  let metaVer = 0;
  let capturedAt = new Date().toISOString();
  const refreshTimer = setInterval(() => {
    metaVer += 1;
    if (!staticPage) {
      ver += 1;
      capturedAt = new Date().toISOString();
    }
  }, 250);

  peerWs.on("message", (raw: Buffer | ArrayBuffer | Buffer[]) => {
    const msg = JSON.parse(raw.toString("utf8")) as {
      type: string;
      id: number;
      sentAt: number;
      ifNoneMatchCapturedAt?: string | null;
    };
    if (peerWs.readyState !== WebSocket.OPEN) return;
    if (msg.type === "workTools.readBrowserTabFrame") {
      const unchanged = Boolean(msg.ifNoneMatchCapturedAt && msg.ifNoneMatchCapturedAt === capturedAt);
      const dataUrl = `data:image/jpeg;base64,V${String(ver).padStart(7, "0")}${basePayload}`;
      peerWs.send(JSON.stringify({
        type: "workTools.readBrowserTabFrameResult",
        id: msg.id,
        sentAt: msg.sentAt,
        tabId: "tab-1",
        url: `https://app.test/page?m=${metaVer}`,
        title: `Page ${metaVer}`,
        isLoading: false,
        navigation: { back: metaVer > 0, forward: false },
        frame: unchanged ? null : { dataUrl, width: 1000, height: 1500, capturedAt },
        ...(unchanged ? { unchanged: true, frameCapturedAt: capturedAt } : {}),
      }));
    } else if (msg.type === "workTools.sendBrowserTabInput") {
      peerWs.send(JSON.stringify({ type: "workTools.sendBrowserTabInputResult", id: msg.id, sentAt: msg.sentAt, ok: true }));
    }
  });

  const startWall = Date.now();
  const halfWall = startWall + durationMs / 2;
  let wireBytes2 = 0;
  let polls2 = 0;
  let unique2 = 0;
  let unchanged2 = 0;
  let lastSeenCap: string | null = null;
  const pollRtt2: number[] = [];
  const inputRtt2: number[] = [];
  let pollInflight = false;
  let reqId = 0;

  clientWs.on("message", (raw: Buffer | ArrayBuffer | Buffer[]) => {
    const bytes = Buffer.isBuffer(raw) ? raw.byteLength : Buffer.byteLength(String(raw));
    const nowMs = Date.now();
    if (nowMs >= halfWall) wireBytes2 += bytes;
    const msg = JSON.parse(raw.toString("utf8")) as {
      type: string;
      sentAt: number;
      unchanged?: boolean;
      frameCapturedAt?: string | null;
      frame?: { capturedAt: string } | null;
    };
    if (msg.type === "workTools.readBrowserTabFrameResult") {
      pollInflight = false;
      const cap = msg.frame?.capturedAt ?? msg.frameCapturedAt ?? null;
      if (msg.sentAt >= halfWall) {
        polls2 += 1;
        pollRtt2.push(Math.max(0, nowMs - msg.sentAt));
        if (msg.unchanged) unchanged2 += 1;
        else if (cap && cap !== lastSeenCap) unique2 += 1;
      }
      if (cap) lastSeenCap = cap;
    } else if (msg.type === "workTools.sendBrowserTabInputResult") {
      if (msg.sentAt >= halfWall) inputRtt2.push(Math.max(0, nowMs - msg.sentAt));
    }
  });

  const pollTimer = setInterval(() => {
    if (pollInflight || clientWs.readyState !== WebSocket.OPEN) return;
    pollInflight = true;
    reqId += 1;
    clientWs.send(JSON.stringify({
      type: "workTools.readBrowserTabFrame",
      id: reqId,
      sentAt: Date.now(),
      ...(conditional && lastSeenCap ? { ifNoneMatchCapturedAt: lastSeenCap } : {}),
    }));
  }, 300);

  const inputTimer = setInterval(() => {
    if (clientWs.readyState !== WebSocket.OPEN) return;
    reqId += 1;
    clientWs.send(JSON.stringify({ type: "workTools.sendBrowserTabInput", id: reqId, sentAt: Date.now() }));
  }, 500);

  await new Promise<void>((r) => setTimeout(r, durationMs));
  clearInterval(refreshTimer);
  clearInterval(pollTimer);
  clearInterval(inputTimer);
  await new Promise<void>((r) => setTimeout(r, 200));

  clientWs.terminate();
  peerWs.terminate();
  await proxy.close();
  await new Promise<void>((r) => wss.close(() => r()));

  return {
    suite: "liveLoopback",
    scenario: `live_browser_poll_${staticPage ? "static" : "active"}_${conditional ? "conditional" : "legacy"}_${linkKbps}kbps`,
    durationMs,
    linkKbps,
    frameKiB: Math.round(frameBytes / 1024),
    pollsPerSec2ndHalf: +(polls2 / (durationMs / 2_000)).toFixed(2),
    uniqueFps2ndHalf: +(unique2 / (durationMs / 2_000)).toFixed(2),
    unchangedReplies2ndHalf: unchanged2,
    wireKbps2ndHalf: +((wireBytes2 * 8) / (durationMs / 2)).toFixed(1),
    pollRttMs: { p50: pct(pollRtt2, 0.5), p90: pct(pollRtt2, 0.9), max: maxOf(pollRtt2) },
    inputRttMs: { p50: pct(inputRtt2, 0.5), p90: pct(inputRtt2, 0.9), max: maxOf(inputRtt2) },
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const results: unknown[] = [];

  const singleSpecs: AppControlScenarioSpec[] = [
    { name: "lan_20000kbps_5ms_80kb_60hz", linkKbps: 20_000, oneWayMs: 5, frameBytes: 80_000, sourceFps: 60 },
    { name: "mid_5000kbps_20ms_80kb_60hz", linkKbps: 5_000, oneWayMs: 20, frameBytes: 80_000, sourceFps: 60 },
    { name: "weak_lte_1000kbps_60ms_80kb_60hz", linkKbps: 1_000, oneWayMs: 60, frameBytes: 80_000, sourceFps: 60 },
    { name: "weak_lte_1000kbps_60ms_80kb_10hz", linkKbps: 1_000, oneWayMs: 60, frameBytes: 80_000, sourceFps: 10 },
    { name: "3g_400kbps_200ms_80kb_60hz", linkKbps: 400, oneWayMs: 200, frameBytes: 80_000, sourceFps: 60 },
    {
      name: "congested_wifi_2000kbps_stall_120kb_60hz",
      linkKbps: 2_000,
      oneWayMs: 25,
      frameBytes: 120_000,
      sourceFps: 60,
      stall: { everyMs: 4_000, ms: 400 },
    },
    { name: "large_160kb_1000kbps_60ms_60hz", linkKbps: 1_000, oneWayMs: 60, frameBytes: 160_000, sourceFps: 60 },
    // Opt-in appControl.streamAck scenarios (LAN, relay hop where ws.bufferedAmount === 0, LTE, 3G, stalled Wi-Fi).
    { name: "lan_20000kbps_5ms_80kb_60hz_ack", linkKbps: 20_000, oneWayMs: 5, frameBytes: 80_000, sourceFps: 60, acknowledgements: true },
    { name: "relay_20000kbps_40ms_80kb_60hz_ack", linkKbps: 20_000, oneWayMs: 40, frameBytes: 80_000, sourceFps: 60, acknowledgements: true, relayHop: true },
    { name: "relay_1000kbps_60ms_80kb_60hz_legacy", linkKbps: 1_000, oneWayMs: 60, frameBytes: 80_000, sourceFps: 60, acknowledgements: false, relayHop: true },
    { name: "relay_1000kbps_60ms_80kb_60hz_ack", linkKbps: 1_000, oneWayMs: 60, frameBytes: 80_000, sourceFps: 60, acknowledgements: true, relayHop: true },
    { name: "mid_5000kbps_20ms_80kb_60hz_ack", linkKbps: 5_000, oneWayMs: 20, frameBytes: 80_000, sourceFps: 60, acknowledgements: true },
    { name: "weak_lte_1000kbps_60ms_80kb_60hz_ack", linkKbps: 1_000, oneWayMs: 60, frameBytes: 80_000, sourceFps: 60, acknowledgements: true },
    { name: "3g_400kbps_200ms_80kb_60hz_ack", linkKbps: 400, oneWayMs: 200, frameBytes: 80_000, sourceFps: 60, acknowledgements: true },
    {
      name: "congested_wifi_2000kbps_stall_120kb_60hz_ack",
      linkKbps: 2_000,
      oneWayMs: 25,
      frameBytes: 120_000,
      sourceFps: 60,
      stall: { everyMs: 4_000, ms: 400 },
      acknowledgements: true,
    },
  ];
  for (const spec of singleSpecs) results.push(await runSingleInteractiveAppControl(spec));

  results.push(await runMultiViewerIsolation(80_000, 60));

  results.push(await runSharedConnectionMultiLane("4_lanes_grid_2000kbps_40kb_60hz", 2_000, 30, 4, 40_000, 60, 4));
  results.push(await runSharedConnectionMultiLane("4_lanes_grid_1000kbps_40kb_60hz", 1_000, 60, 4, 40_000, 60, 4));
  results.push(await runSharedConnectionMultiLane("4_lanes_grid_2000kbps_24kb_10hz", 2_000, 30, 4, 24_000, 10, 4));
  results.push(await runSharedConnectionMultiLane("reconnect_overlap_2_subs_1000kbps_80kb_60hz", 1_000, 60, 1, 80_000, 60, 10, true));
  results.push(await runSharedConnectionMultiLane("4_lanes_grid_1000kbps_40kb_60hz_relay_legacy", 1_000, 60, 4, 40_000, 60, 4, false, { acknowledgements: false, relayHop: true }));
  results.push(await runSharedConnectionMultiLane("4_lanes_grid_1000kbps_40kb_60hz_relay_ack", 1_000, 60, 4, 40_000, 60, 4, false, { acknowledgements: true, relayHop: true }));
  results.push(await runSharedConnectionMultiLane("4_lanes_grid_2000kbps_40kb_60hz_ack", 2_000, 30, 4, 40_000, 60, 4, false, { acknowledgements: true }));

  results.push(await runOptInAndCpuCheck());

  const browserSpecs: BrowserPollSpec[] = [
    {
      name: "phone_static_legacy_60kb_1000kbps_60ms",
      linkKbps: 1_000,
      oneWayMs: 60,
      frameBytes: 60_000,
      staticPage: true,
      conditional: false,
      viewers: [{ label: "iphone", pollMs: 300, sharedLink: true }],
    },
    {
      name: "phone_static_conditional_60kb_1000kbps_60ms",
      linkKbps: 1_000,
      oneWayMs: 60,
      frameBytes: 60_000,
      staticPage: true,
      conditional: true,
      viewers: [{ label: "iphone", pollMs: 300, sharedLink: true }],
    },
    {
      name: "phone_static_conditional_60kb_3g_400kbps_200ms",
      linkKbps: 400,
      oneWayMs: 200,
      frameBytes: 60_000,
      staticPage: true,
      conditional: true,
      viewers: [{ label: "iphone", pollMs: 300, sharedLink: true }],
    },
    {
      name: "phone_active_conditional_60kb_1000kbps_60ms",
      linkKbps: 1_000,
      oneWayMs: 60,
      frameBytes: 60_000,
      staticPage: false,
      conditional: true,
      viewers: [{ label: "iphone", pollMs: 300, sharedLink: true }],
    },
    {
      name: "phone_active_conditional_60kb_3g_400kbps_200ms",
      linkKbps: 400,
      oneWayMs: 200,
      frameBytes: 60_000,
      staticPage: false,
      conditional: true,
      viewers: [{ label: "iphone", pollMs: 300, sharedLink: true }],
    },
    {
      name: "2_viewers_static_conditional_same_conn_1000kbps",
      linkKbps: 1_000,
      oneWayMs: 60,
      frameBytes: 60_000,
      staticPage: true,
      conditional: true,
      viewers: [
        { label: "iphone", pollMs: 300, sharedLink: true },
        { label: "remote_desktop", pollMs: 250, sharedLink: true },
      ],
    },
    {
      name: "2_viewers_active_conditional_same_conn_1000kbps",
      linkKbps: 1_000,
      oneWayMs: 60,
      frameBytes: 60_000,
      staticPage: false,
      conditional: true,
      viewers: [
        { label: "iphone", pollMs: 300, sharedLink: true },
        { label: "remote_desktop", pollMs: 250, sharedLink: true },
      ],
    },
    {
      name: "2_viewers_independent_links_1000kbps",
      linkKbps: 1_000,
      oneWayMs: 60,
      frameBytes: 60_000,
      staticPage: false,
      conditional: true,
      viewers: [
        { label: "iphone", pollMs: 300, sharedLink: true },
        { label: "remote_desktop", pollMs: 250, sharedLink: false },
      ],
    },
  ];
  for (const spec of browserSpecs) results.push(await runBrowserPullPollScenario(spec));
  results.push(await runBrowserLeaseDowngradeBench());

  if (RUN_LOOPBACK) {
    results.push(await runLiveAppControlLoopback({
      name: "live_app_control_lan_unthrottled",
      durationMs: 2_000,
      frameBytes: 80_000,
      sourceFps: 30,
      viewers: [{ label: "lan_phone", linkKbps: null, lanes: 1, maxFps: 10 }],
    }));
    results.push(await runLiveAppControlLoopback({
      name: "live_app_control_lan_unthrottled_ack",
      durationMs: 2_000,
      frameBytes: 80_000,
      sourceFps: 30,
      acknowledgements: true,
      viewers: [{ label: "lan_phone", linkKbps: null, lanes: 1, maxFps: 10 }],
    }));
    results.push(await runLiveAppControlLoopback({
      name: "live_app_control_1000kbps_single",
      durationMs: 6_000,
      frameBytes: 80_000,
      sourceFps: 30,
      viewers: [{ label: "lte_phone", linkKbps: 1_000, lanes: 1, maxFps: 10 }],
    }));
    results.push(await runLiveAppControlLoopback({
      name: "live_app_control_1000kbps_single_ack",
      durationMs: 6_000,
      frameBytes: 80_000,
      sourceFps: 30,
      acknowledgements: true,
      viewers: [{ label: "lte_phone", linkKbps: 1_000, lanes: 1, maxFps: 10 }],
    }));
    results.push(await runLiveAppControlLoopback({
      name: "live_app_control_multi_viewer_lan_plus_500kbps",
      durationMs: 6_000,
      frameBytes: 80_000,
      sourceFps: 30,
      viewers: [
        { label: "lan_viewer", linkKbps: null, lanes: 1, maxFps: 10 },
        { label: "slow_500kbps_viewer", linkKbps: 500, lanes: 1, maxFps: 10 },
      ],
    }));
    results.push(await runLiveAppControlLoopback({
      name: "live_app_control_multi_viewer_lan_plus_500kbps_ack",
      durationMs: 6_000,
      frameBytes: 80_000,
      sourceFps: 30,
      acknowledgements: true,
      viewers: [
        { label: "lan_viewer", linkKbps: null, lanes: 1, maxFps: 10 },
        { label: "slow_500kbps_viewer", linkKbps: 500, lanes: 1, maxFps: 10 },
      ],
    }));
    results.push(await runLiveAppControlLoopback({
      name: "live_app_control_4_lanes_1000kbps",
      durationMs: 6_000,
      frameBytes: 40_000,
      sourceFps: 30,
      viewers: [{ label: "4_lane_grid", linkKbps: 1_000, lanes: 4, maxFps: 4 }],
    }));
    results.push(await runLiveAppControlLoopback({
      name: "live_app_control_4_lanes_1000kbps_ack",
      durationMs: 6_000,
      frameBytes: 40_000,
      sourceFps: 30,
      acknowledgements: true,
      viewers: [{ label: "4_lane_grid", linkKbps: 1_000, lanes: 4, maxFps: 4 }],
    }));
    results.push(await runLiveBrowserPollLoopback(1_000, 4_000, 60_000, true, false));
    results.push(await runLiveBrowserPollLoopback(1_000, 4_000, 60_000, true, true));
    results.push(await runLiveBrowserPollLoopback(1_000, 4_000, 60_000, false, true));
  }

  for (const row of results) {
    process.stdout.write(`${JSON.stringify(row)}\n`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
