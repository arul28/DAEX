import { describe, expect, it } from "vitest";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import type {
  AppControlEventPayload,
  AppControlScreencastFrame,
} from "../../../../desktop/src/shared/types/appControl";
import {
  APP_CONTROL_SYNC_STREAM_ACK_TIMEOUT_MS,
  createAppControlSyncStream,
  type AppControlSyncStreamSink,
} from "./appControlSyncStream";
import {
  APP_CONTROL_SYNC_STREAM_MIN_PENDING_LIMIT_BYTES,
  APP_CONTROL_SYNC_STREAM_PENDING_LIMIT_BYTES,
  createAppControlConnectionPacer,
} from "./appControlSyncStreamPacing";

const logger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

type ScheduledTimer = { at: number; fn: () => void; cancelled: boolean };

function createFakeClock(startMs = 1_000) {
  let clock = startMs;
  const queue: ScheduledTimer[] = [];

  const runDueTimers = (upToMs: number) => {
    while (queue.length > 0 && queue[0]!.at <= upToMs) {
      const next = queue.shift()!;
      if (next.cancelled) continue;
      clock = next.at;
      next.fn();
    }
    clock = upToMs;
  };

  return {
    now: () => clock,
    setNow: (ms: number) => {
      clock = ms;
    },
    advance: (deltaMs: number) => {
      runDueTimers(clock + deltaMs);
    },
    runDueTimers,
    activeTimerCount: () => queue.filter((entry) => !entry.cancelled).length,
    setTimer: (callback: () => void, ms: number): ScheduledTimer => {
      const entry: ScheduledTimer = { at: clock + ms, fn: callback, cancelled: false };
      queue.push(entry);
      queue.sort((a, b) => a.at - b.at);
      return entry;
    },
    clearTimer: (handle: unknown) => {
      (handle as ScheduledTimer).cancelled = true;
    },
  };
}

function makeFrame(laneId: string, tag: string, capturedAtMs: number, bytes = 80_000): AppControlScreencastFrame {
  return {
    sessionId: `app-${laneId}`,
    laneId,
    mimeType: "image/jpeg",
    data: tag + "z".repeat(Math.max(0, bytes - tag.length)),
    width: 1280,
    height: 800,
    scale: 1,
    capturedAt: String(capturedAtMs),
  } as AppControlScreencastFrame;
}

describe("createAppControlConnectionPacer", () => {
  it("keeps cold start and slow links at 1 in-flight, pipelines 2 in-flight on fast links, and expires hanging ACKs cleanly", () => {
    const pacer = createAppControlConnectionPacer({
      pendingLimitBytes: APP_CONTROL_SYNC_STREAM_PENDING_LIMIT_BYTES,
      minPendingLimitBytes: APP_CONTROL_SYNC_STREAM_MIN_PENDING_LIMIT_BYTES,
      ackTimeoutMs: 5_000,
    });

    // Cold start admits 1 frame, then blocks a second until throughput is measured.
    expect(pacer.canAdmitAckFrame(80_380, 1_000)).toBe(true);
    pacer.recordAckedSend("sub-1", 1, 80_380, 1_000);
    expect(pacer.canAdmitAckFrame(80_380, 1_010)).toBe(false);
    expect(pacer.nextAckDeadlineMs(1_010)).toBe(4_990);

    // Fast LAN ACK in 20 ms (~4 MB/s): estimated wait ~20 ms <= 120 ms target -> pipelines 2nd frame.
    expect(pacer.acknowledge("sub-1", 1, 1_020)).toBe(true);
    expect(pacer.ackInflightFrames).toBe(0);
    expect(pacer.ackThroughputBytesPerMs).toBeGreaterThan(3_000);

    pacer.recordAckedSend("sub-1", 2, 80_380, 1_020);
    expect(pacer.canAdmitAckFrame(80_380, 1_030)).toBe(true);
    pacer.recordAckedSend("sub-2", 3, 80_380, 1_030);
    // Hard cap of 2 in-flight frames across the connection.
    expect(pacer.canAdmitAckFrame(80_380, 1_035)).toBe(false);

    // sub-2 ACKs on time at 1_050; sub-1's ackId=2 is lost.
    expect(pacer.acknowledge("sub-2", 3, 1_050)).toBe(true);
    expect(pacer.ackInflightFrames).toBe(1);
    expect(pacer.ackInflightWireBytes).toBe(80_380);

    // sub-2 sends a newer frame at 5_900 while sub-1's ackId=2 is still pending.
    pacer.recordAckedSend("sub-2", 4, 80_380, 5_900);
    expect(pacer.ackInflightFrames).toBe(2);

    // At 6_020 (sub-1's sentAtMs 1_020 + 5_000), ONLY sub-1's expired entry is reaped;
    // sub-2's fresh entry remains accounted for and throughput resets to cold-start probing.
    expect(pacer.reapExpiredAcks(6_020)).toBe(1);
    expect(pacer.ackInflightFrames).toBe(1);
    expect(pacer.ackInflightWireBytes).toBe(80_380);
    expect(pacer.ackThroughputBytesPerMs).toBeNull();

    // A super-late ACK for the already-expired ackId=2 is ignored without double-decrementing.
    expect(pacer.acknowledge("sub-1", 2, 6_050)).toBe(false);
    expect(pacer.ackInflightFrames).toBe(1);
    expect(pacer.ackInflightWireBytes).toBe(80_380);

    // sub-2's live ACK clears the remaining slot cleanly.
    expect(pacer.acknowledge("sub-2", 4, 6_060)).toBe(true);
    expect(pacer.ackInflightFrames).toBe(0);
    expect(pacer.ackInflightWireBytes).toBe(0);
  });
});

describe("createAppControlSyncStream ACK latency and hanging-ACK recovery", () => {
  it("recovers a still app and a blocked sibling stream after a missing ACK deadline without stalling until reconnect", async () => {
    const fakeClock = createFakeClock(1_000);
    let emit: (event: AppControlEventPayload) => void = () => undefined;
    const ackHandlers = new Map<string, (ackId: number) => boolean>();
    const sent: Array<{ sub: string; tag: string; ackId?: number; at: number }> = [];

    const stream = createAppControlSyncStream({
      logger,
      now: fakeClock.now,
      setTimer: fakeClock.setTimer,
      clearTimer: fakeClock.clearTimer,
      source: {
        getStatus: async () => ({ activeSession: null }),
        subscribeEvents: (listener) => {
          emit = listener;
          return () => undefined;
        },
      },
    });

    const makeSink = (connectionId: string): AppControlSyncStreamSink => ({
      connectionId,
      sendFrame: (payload) => {
        sent.push({
          sub: payload.subscriptionId,
          tag: payload.data.slice(0, 2),
          ackId: payload.ackId,
          at: fakeClock.now(),
        });
        return true;
      },
      sendEnded: () => undefined,
      pendingBytes: () => 0,
      registerAckHandler: (subscriptionId, handler) => {
        ackHandlers.set(subscriptionId, handler);
        return () => {
          if (ackHandlers.get(subscriptionId) === handler) ackHandlers.delete(subscriptionId);
        };
      },
    });

    await stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-1",
      connectionId: "conn-1",
      maxFps: 10,
      acknowledgements: true,
      sink: makeSink("conn-1"),
    });
    await stream.subscribe({
      laneId: "lane-2",
      subscriptionId: "sub-2",
      connectionId: "conn-1",
      maxFps: 10,
      acknowledgements: true,
      sink: makeSink("conn-1"),
    });

    // sub-1 sends A1 at t=1_000, and its receipt is lost forever (simulating a dropped ACK).
    emit({ type: "frame", laneId: "lane-1", frame: makeFrame("lane-1", "A1", fakeClock.now()) });
    expect(sent).toHaveLength(1);
    const lostAckId = sent[0]!.ackId!;

    // Still apps: one final frame lands on sub-2 (B1) and one on sub-1 (A2), then no further CDP frames arrive.
    fakeClock.advance(50);
    emit({ type: "frame", laneId: "lane-2", frame: makeFrame("lane-2", "B1", fakeClock.now()) });
    fakeClock.advance(10);
    emit({ type: "frame", laneId: "lane-1", frame: makeFrame("lane-1", "A2", fakeClock.now()) });

    // Before the deadline expires, neither B1 nor A2 is stacked onto the link.
    fakeClock.advance(APP_CONTROL_SYNC_STREAM_ACK_TIMEOUT_MS - 100);
    expect(sent).toHaveLength(1);

    // Crossing the deadline wakes the fairest blocked subscriber (sub-2) automatically.
    fakeClock.advance(100);
    expect(sent.map((entry) => `${entry.sub}:${entry.tag}`)).toEqual(["sub-1:A1", "sub-2:B1"]);
    const b1AckId = sent[1]!.ackId!;
    expect(sent[1]!.at).toBe(1_000 + APP_CONTROL_SYNC_STREAM_ACK_TIMEOUT_MS);

    // Late arrival of the lost A1 receipt is rejected and does NOT release B1's slot early.
    fakeClock.advance(20);
    expect(ackHandlers.get("sub-1")!(lostAckId)).toBe(false);
    expect(sent).toHaveLength(2);

    // Normal ACK for B1 wakes sub-1 immediately with its pending final frame A2.
    fakeClock.advance(20);
    expect(ackHandlers.get("sub-2")!(b1AckId)).toBe(true);
    expect(sent.map((entry) => `${entry.sub}:${entry.tag}`)).toEqual(["sub-1:A1", "sub-2:B1", "sub-1:A2"]);

    stream.dispose();
    expect(ackHandlers.size).toBe(0);
    expect(fakeClock.activeTimerCount()).toBe(0);
  });

  it("replaces a 5s ACK deadline timer with the shorter byte-budget delay when a larger pending frame awaits receipt", async () => {
    const fakeClock = createFakeClock(1_000);
    let emit: (event: AppControlEventPayload) => void = () => undefined;
    const ackHandlers = new Map<string, (ackId: number) => boolean>();
    const sent: Array<{ tag: string; ackId?: number; at: number }> = [];

    const stream = createAppControlSyncStream({
      logger,
      now: fakeClock.now,
      setTimer: fakeClock.setTimer,
      clearTimer: fakeClock.clearTimer,
      source: {
        getStatus: async () => ({ activeSession: null }),
        subscribeEvents: (listener) => {
          emit = listener;
          return () => undefined;
        },
      },
    });

    await stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-1",
      connectionId: "conn-1",
      maxFps: 10,
      acknowledgements: true,
      sink: {
        connectionId: "conn-1",
        sendFrame: (payload) => {
          sent.push({
            tag: payload.data.slice(0, 2),
            ackId: payload.ackId,
            at: fakeClock.now(),
          });
          return true;
        },
        sendEnded: () => undefined,
        pendingBytes: () => 0,
        registerAckHandler: (subscriptionId, handler) => {
          ackHandlers.set(subscriptionId, handler);
          return () => {
            if (ackHandlers.get(subscriptionId) === handler) ackHandlers.delete(subscriptionId);
          };
        },
      },
    });

    // Send a 900 KB frame at t=1_000 (consumes 900 KB of the 1.5 MB/s window, holds 1 inflight ACK).
    emit({ type: "frame", laneId: "lane-1", frame: makeFrame("lane-1", "A1", fakeClock.now(), 900_000) });
    expect(sent).toHaveLength(1);
    const a1AckId = sent[0]!.ackId!;

    // At t=1_100, a smaller 100 KB frame fits the remaining byte budget, hits the ACK gate,
    // and arms the 5 s ACK deadline timer (t=6_000).
    fakeClock.advance(100);
    emit({ type: "frame", laneId: "lane-1", frame: makeFrame("lane-1", "A2", fakeClock.now(), 100_000) });
    expect(sent).toHaveLength(1);
    expect(fakeClock.activeTimerCount()).toBe(1);

    // At t=1_110, a larger 900 KB frame replaces the pending slot and exceeds the 1.5 MB/s budget.
    fakeClock.advance(10);
    emit({ type: "frame", laneId: "lane-1", frame: makeFrame("lane-1", "A3", fakeClock.now(), 900_000) });
    expect(sent).toHaveLength(1);

    // At t=1_150, A1's receipt arrives. The subscription is still byte-budget limited until t=2_000,
    // so the receipt must cancel the 5 s ACK deadline timer and reschedule for the 1 s byte window.
    fakeClock.advance(40);
    expect(ackHandlers.get("sub-1")!(a1AckId)).toBe(true);
    expect(sent).toHaveLength(1);

    // Still held right before the 1 s byte window resets, then flushes immediately at t=2_000 (not t=6_000).
    fakeClock.advance(849);
    expect(sent).toHaveLength(1);
    fakeClock.advance(1);
    expect(sent.map((entry) => `${entry.tag}@${entry.at}`)).toEqual(["A1@1000", "A3@2000"]);
    expect(sent[1]!.at).toBeLessThan(1_000 + APP_CONTROL_SYNC_STREAM_ACK_TIMEOUT_MS);

    // After A3 is acknowledged, subsequent frames flush normally without any stale 5 s timer blocking them.
    const a3AckId = sent[1]!.ackId!;
    fakeClock.advance(100);
    expect(ackHandlers.get("sub-1")!(a3AckId)).toBe(true);
    emit({ type: "frame", laneId: "lane-1", frame: makeFrame("lane-1", "A4", fakeClock.now(), 100_000) });
    expect(sent.map((entry) => `${entry.tag}@${entry.at}`)).toEqual(["A1@1000", "A3@2000", "A4@2100"]);

    stream.dispose();
    expect(ackHandlers.size).toBe(0);
    expect(fakeClock.activeTimerCount()).toBe(0);
  });

  it("bounds frame delivery latency across a slow zero-pending relay and pipelines smoothly on LAN", async () => {
    const runScenario = async (options: { linkKbps: number; rttMs: number; durationMs: number }) => {
      const fakeClock = createFakeClock(0);
      let emit: (event: AppControlEventPayload) => void = () => undefined;
      const ackHandlers = new Map<string, (ackId: number) => boolean>();
      let linkFreeAtMs = 0;
      const deliveredLatenciesMs: number[] = [];
      let deliveredTags: string[] = [];
      let maxInflightObserved = 0;
      let currentInflight = 0;

      const stream = createAppControlSyncStream({
        logger,
        now: fakeClock.now,
        setTimer: fakeClock.setTimer,
        clearTimer: fakeClock.clearTimer,
        source: {
          getStatus: async () => ({ activeSession: null }),
          subscribeEvents: (listener) => {
            emit = listener;
            return () => undefined;
          },
        },
      });

      await stream.subscribe({
        laneId: "lane-1",
        subscriptionId: "sub-1",
        connectionId: "conn-1",
        maxFps: 10,
        acknowledgements: true,
        sink: {
          connectionId: "conn-1",
          sendFrame: (payload) => {
            const nowMs = fakeClock.now();
            const wireBytes = payload.data.length + 380;
            const serializeMs = Math.ceil((wireBytes * 8) / options.linkKbps);
            const startMs = Math.max(nowMs, linkFreeAtMs);
            const arriveAtClientMs = startMs + serializeMs + Math.ceil(options.rttMs / 2);
            linkFreeAtMs = startMs + serializeMs;
            const ackBackAtHostMs = arriveAtClientMs + Math.ceil(options.rttMs / 2);
            const capturedAtMs = Number(payload.capturedAt);
            const ackId = payload.ackId!;
            currentInflight += 1;
            if (currentInflight > maxInflightObserved) maxInflightObserved = currentInflight;

            fakeClock.setTimer(() => {
              deliveredLatenciesMs.push(arriveAtClientMs - capturedAtMs);
              deliveredTags.push(payload.data.slice(0, 4));
            }, Math.max(1, arriveAtClientMs - nowMs));

            fakeClock.setTimer(() => {
              currentInflight -= 1;
              ackHandlers.get(payload.subscriptionId)?.(ackId);
            }, Math.max(1, ackBackAtHostMs - nowMs));
            return true;
          },
          sendEnded: () => undefined,
          // Zero-bufferedAmount relay: pacing relies solely on ACK feedback.
          pendingBytes: () => 0,
          registerAckHandler: (subscriptionId, handler) => {
            ackHandlers.set(subscriptionId, handler);
            return () => {
              if (ackHandlers.get(subscriptionId) === handler) ackHandlers.delete(subscriptionId);
            };
          },
        },
      });

      // Emit 60 Hz frames across the run, then let the final frame settle.
      let seq = 0;
      for (let t = 0; t < options.durationMs; t += 16) {
        fakeClock.runDueTimers(t);
        seq += 1;
        emit({ type: "frame", laneId: "lane-1", frame: makeFrame("lane-1", `F${String(seq).padStart(3, "0")}`, t, 80_000) });
      }
      const lastTag = `F${String(seq).padStart(3, "0")}`;
      fakeClock.advance(2_000);
      stream.dispose();

      return {
        deliveredCount: deliveredLatenciesMs.length,
        maxLatencyMs: Math.max(...deliveredLatenciesMs),
        maxInflightObserved,
        finalFrameDelivered: deliveredTags.at(-1) === lastTag,
      };
    };

    // 1 Mbps LTE relay: 80 KB frame serializes in ~644 ms + 60 ms RTT.
    // ACK pacing holds at 1 in-flight so latency stays bounded (< 1.5 s, never multi-second queue bloat).
    const lte = await runScenario({ linkKbps: 1_000, rttMs: 60, durationMs: 6_000 });
    expect(lte.maxInflightObserved).toBe(1);
    expect(lte.deliveredCount).toBeGreaterThanOrEqual(6);
    expect(lte.maxLatencyMs).toBeLessThan(1_500);
    expect(lte.finalFrameDelivered).toBe(true);

    // 20 Mbps LAN relay: reaches full 10 fps cap with low frame latency.
    const lan = await runScenario({ linkKbps: 20_000, rttMs: 10, durationMs: 2_000 });
    expect(lan.deliveredCount).toBeGreaterThanOrEqual(18);
    expect(lan.maxLatencyMs).toBeLessThan(100);
    expect(lan.finalFrameDelivered).toBe(true);
  });

  it("isolates subscription ownership across connections and lane replacements without leaking handlers or timers", async () => {
    const fakeClock = createFakeClock(1_000);
    let emit: (event: AppControlEventPayload) => void = () => undefined;
    const handlersByConn = new Map<string, Map<string, (ackId: number) => boolean>>();
    const sent: Array<{ conn: string; sub: string; lane: string; tag: string; ackId?: number }> = [];

    const stream = createAppControlSyncStream({
      logger,
      now: fakeClock.now,
      setTimer: fakeClock.setTimer,
      clearTimer: fakeClock.clearTimer,
      source: {
        getStatus: async () => ({ activeSession: null }),
        subscribeEvents: (listener) => {
          emit = listener;
          return () => undefined;
        },
      },
    });

    const makeSink = (connectionId: string): AppControlSyncStreamSink => {
      const map = handlersByConn.get(connectionId) ?? new Map<string, (ackId: number) => boolean>();
      handlersByConn.set(connectionId, map);
      return {
        connectionId,
        sendFrame: (payload) => {
          sent.push({
            conn: connectionId,
            sub: payload.subscriptionId,
            lane: payload.laneId,
            tag: payload.data.slice(0, 2),
            ackId: payload.ackId,
          });
          return true;
        },
        sendEnded: () => undefined,
        pendingBytes: () => 0,
        registerAckHandler: (subscriptionId, handler) => {
          map.set(subscriptionId, handler);
          return () => {
            if (map.get(subscriptionId) === handler) map.delete(subscriptionId);
          };
        },
      };
    };

    // Two connections use the SAME client-chosen subscriptionId "viewer" on lane-1.
    await stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "viewer",
      connectionId: "conn-A",
      acknowledgements: true,
      sink: makeSink("conn-A"),
    });
    await stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "viewer",
      connectionId: "conn-B",
      acknowledgements: true,
      sink: makeSink("conn-B"),
    });

    emit({ type: "frame", laneId: "lane-1", frame: makeFrame("lane-1", "A1", fakeClock.now()) });
    expect(sent).toHaveLength(2);
    const ackA = sent.find((entry) => entry.conn === "conn-A")!.ackId!;
    const ackB = sent.find((entry) => entry.conn === "conn-B")!.ackId!;

    // conn-A cannot ACK conn-B's frame or unsubscribe conn-B.
    expect(stream.acknowledge("viewer", "conn-A", ackB)).toBe(false);
    expect(stream.acknowledge("viewer", "conn-B", ackA)).toBe(false);

    // Replacing conn-A's "viewer" subscription with lane-2 unregisters old ACK state and frees conn-A's inflight slot.
    await stream.subscribe({
      laneId: "lane-2",
      subscriptionId: "viewer",
      connectionId: "conn-A",
      acknowledgements: true,
      sink: makeSink("conn-A"),
    });
    expect(handlersByConn.get("conn-A")!.size).toBe(1);
    expect(stream.acknowledge("viewer", "conn-A", ackA)).toBe(false);

    // conn-A's new lane-2 subscription can send immediately (old unacked lane-1 frame was released).
    fakeClock.advance(20);
    emit({ type: "frame", laneId: "lane-2", frame: makeFrame("lane-2", "C1", fakeClock.now()) });
    expect(sent.filter((entry) => entry.conn === "conn-A" && entry.lane === "lane-2")).toHaveLength(1);

    // conn-B is still unaffected and can ACK its own frame normally.
    expect(stream.acknowledge("viewer", "conn-B", ackB)).toBe(true);

    stream.releaseConnection("conn-A");
    expect(handlersByConn.get("conn-A")!.size).toBe(0);
    expect(stream.subscriptionCount()).toBe(1);

    stream.releaseConnection("conn-B");
    expect(handlersByConn.get("conn-B")!.size).toBe(0);
    expect(stream.subscriptionCount()).toBe(0);
    expect(fakeClock.activeTimerCount()).toBe(0);
    stream.dispose();
  });
});
