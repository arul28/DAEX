import { describe, expect, it } from "vitest";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import type {
  AppControlEventPayload,
  AppControlScreencastFrame,
  AppControlSession,
} from "../../../../desktop/src/shared/types/appControl";
import {
  APP_CONTROL_INPUT_INVALID_CODE,
  APP_CONTROL_INPUT_NOT_CONNECTED_CODE,
  APP_CONTROL_INPUT_STALE_VIEW_CODE,
  APP_CONTROL_STREAM_SUBSCRIPTION_LIMIT_CODE,
  AppControlSyncStreamError,
  createAppControlSyncStream,
  type AppControlSyncStreamSink,
} from "./appControlSyncStream";

const logger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function sink(): AppControlSyncStreamSink {
  return {
    connectionId: "conn-1",
    sendFrame: () => true,
    sendEnded: () => undefined,
    pendingBytes: () => 0,
  };
}

describe("createAppControlSyncStream", () => {
  it("leaves no subscription when unsubscribe or release lands during the status read", async () => {
    let resolveStatus: (value: { activeSession: null }) => void = () => undefined;
    const stream = createAppControlSyncStream({
      logger,
      source: {
        getStatus: () => new Promise((resolve) => {
          resolveStatus = resolve;
        }),
        subscribeEvents: () => () => undefined,
      },
    });

    const pending = stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-1",
      connectionId: "conn-1",
      sink: sink(),
    });
    stream.unsubscribe("sub-1", "conn-1");
    resolveStatus({ activeSession: null });
    await pending;
    expect(stream.subscriptionCount()).toBe(0);

    let resolveReleased: (value: { activeSession: null }) => void = () => undefined;
    const released = createAppControlSyncStream({
      logger,
      source: {
        getStatus: () => new Promise((resolve) => {
          resolveReleased = resolve;
        }),
        subscribeEvents: () => () => undefined,
      },
    });
    const second = released.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-2",
      connectionId: "conn-1",
      sink: sink(),
    });
    released.releaseConnection("conn-1");
    resolveReleased({ activeSession: null });
    await second;
    expect(released.subscriptionCount()).toBe(0);
  });

  it("caps a connection at 8 subscriptions and 2 per lane", async () => {
    const stream = createAppControlSyncStream({
      logger,
      source: {
        getStatus: async () => ({ activeSession: null }),
        subscribeEvents: () => () => undefined,
      },
    });
    await stream.subscribe({ laneId: "lane-1", subscriptionId: "a", connectionId: "conn-1", sink: sink() });
    await stream.subscribe({ laneId: "lane-1", subscriptionId: "b", connectionId: "conn-1", sink: sink() });
    await expect(stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "c",
      connectionId: "conn-1",
      sink: sink(),
    })).rejects.toMatchObject({ code: APP_CONTROL_STREAM_SUBSCRIPTION_LIMIT_CODE });

    for (let index = 0; index < 6; index += 1) {
      await stream.subscribe({
        laneId: `lane-${index + 2}`,
        subscriptionId: `extra-${index}`,
        connectionId: "conn-1",
        sink: sink(),
      });
    }
    expect(stream.subscriptionCount()).toBe(8);
    await expect(stream.subscribe({
      laneId: "lane-9",
      subscriptionId: "ninth",
      connectionId: "conn-1",
      sink: sink(),
    })).rejects.toBeInstanceOf(AppControlSyncStreamError);
    expect(stream.subscriptionCount()).toBe(8);
  });

  it("tells the service which lanes it has viewers for", async () => {
    const demand: string[][] = [];
    const stream = createAppControlSyncStream({
      logger,
      source: {
        getStatus: async () => ({ activeSession: null }),
        subscribeEvents: () => () => undefined,
        setFrameDemand: (_sourceId, laneIds) => demand.push([...laneIds].sort()),
      },
    });
    await stream.subscribe({ laneId: "lane-1", subscriptionId: "a", connectionId: "conn-1", sink: sink() });
    await stream.subscribe({ laneId: "lane-2", subscriptionId: "b", connectionId: "conn-1", sink: sink() });
    expect(demand.at(-1)).toEqual(["lane-1", "lane-2"]);
    stream.unsubscribe("a", "conn-1");
    expect(demand.at(-1)).toEqual(["lane-2"]);
    stream.releaseConnection("conn-1");
    expect(demand.at(-1)).toEqual([]);
  });

  it("gives a new viewer a fresh picture instead of a frame from before the lane was paused", async () => {
    let clock = 0;
    let emit: (event: AppControlEventPayload) => void = () => undefined;
    const session = { id: "app-1", laneId: "lane-1" } as AppControlSession;
    const frame = (data: string) => ({ sessionId: "app-1", laneId: "lane-1", data, mimeType: "image/jpeg", width: 2, height: 2 }) as AppControlScreencastFrame;
    const sent: string[] = [];
    const timers: Array<() => void> = [];
    const stream = createAppControlSyncStream({
      logger,
      now: () => clock,
      setTimer: (callback) => { timers.push(callback); return timers.length; },
      clearTimer: () => undefined,
      source: {
        getStatus: async () => ({ activeSession: session, sessions: [session] }),
        subscribeEvents: (listener) => { emit = listener; return () => undefined; },
        getLatestFrame: async () => frame("fresh"),
      },
    });
    emit({ type: "frame", laneId: "lane-1", frame: frame("from before the pause") });
    clock = 60_000;

    await stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "viewer",
      connectionId: "conn-1",
      sink: { ...sink(), sendFrame: (payload) => { sent.push(payload.data); return true; } },
    });
    await new Promise((resolve) => setImmediate(resolve));
    while (timers.length > 0) timers.shift()!();
    expect(sent).toEqual(["fresh"]);
  });

  it("accepts input only from the live subscription, for the app and view it last received", async () => {
    let emit: (event: AppControlEventPayload) => void = () => undefined;
    let session = { id: "app-1", laneId: "lane-1", status: "connected", cdpTargetId: "page-1" } as AppControlSession;
    let duringStatus: () => void = () => undefined;
    const frame = (cdpTargetId: string, viewportWidth = 800) => ({
      sessionId: session.id, laneId: "lane-1", cdpTargetId, data: "x", mimeType: "image/jpeg",
      width: 400, height: 300, viewportWidth, viewportHeight: 600,
    }) as AppControlScreencastFrame;
    const calls: unknown[] = [];
    const record = (name: string) => async (args: unknown) => {
      calls.push([name, args]);
      return { ok: true as const };
    };
    let clock = 0;
    let closed = false;
    const stream = createAppControlSyncStream({
      logger,
      now: () => clock,
      source: {
        getStatus: async () => { duringStatus(); return { sessions: [session] }; },
        subscribeEvents: (listener) => { emit = listener; return () => undefined; },
        click: record("click"),
        scroll: record("scroll"),
        typeText: record("typeText"),
        dispatchKey: record("dispatchKey"),
      },
    });
    const show = (next: AppControlScreencastFrame) => {
      clock += 1_000;
      emit({ type: "frame", laneId: "lane-1", frame: next });
    };
    const subscribe = () => stream.subscribe({
      laneId: "lane-1", subscriptionId: "viewer", connectionId: "conn-1", sink: { ...sink(), isClosed: () => closed },
    });
    const tap = { kind: "tap", x: 700, y: 500 };
    const input = (over: Partial<Parameters<typeof stream.input>[0]> = {}) => stream.input({
      laneId: "lane-1", subscriptionId: "viewer", connectionId: "conn-1", sessionId: "app-1", frameSeq: 0, event: tap, ...over,
    });
    const refuses = async (code: string, over?: Parameters<typeof input>[0]) => {
      await expect(input(over)).rejects.toMatchObject({ code });
    };

    await refuses(APP_CONTROL_INPUT_NOT_CONNECTED_CODE);
    await subscribe();
    // Subscribed, but no picture received yet.
    await refuses(APP_CONTROL_INPUT_STALE_VIEW_CODE);
    show(frame("page-1"));

    await refuses(APP_CONTROL_INPUT_NOT_CONNECTED_CODE, { connectionId: "conn-2" });
    await refuses(APP_CONTROL_INPUT_NOT_CONNECTED_CODE, { laneId: "lane-2" });
    await refuses(APP_CONTROL_INPUT_NOT_CONNECTED_CODE, { sessionId: "app-0" });
    await refuses(APP_CONTROL_INPUT_STALE_VIEW_CODE, { frameSeq: 1 });
    await refuses(APP_CONTROL_INPUT_INVALID_CODE, { event: { kind: "tap", x: 800, y: 10 } });
    await refuses(APP_CONTROL_INPUT_INVALID_CODE, { event: { kind: "key", key: "Meta+q" } });
    await refuses(APP_CONTROL_INPUT_INVALID_CODE, { event: { kind: "text", text: "a\u001b[A" } });
    await refuses(APP_CONTROL_INPUT_INVALID_CODE, { event: { kind: "attachToTarget", targetId: "page-2" } });
    expect(calls).toEqual([]);

    // Fields the event must not carry never reach the service.
    await input({ event: { ...tap, laneId: "lane-2", sessionId: "app-2" } });
    expect(calls).toEqual([["click", { laneId: "lane-1", sessionId: "app-1", x: 700, y: 500, coordinateSpace: "viewport" }]]);
    calls.length = 0;

    // The window changed size: the old picture's points mean something else.
    show(frame("page-1", 1_000));
    await refuses(APP_CONTROL_INPUT_STALE_VIEW_CODE, { frameSeq: 0 });
    // The app moved to another window that this viewer has not seen.
    session = { ...session, cdpTargetId: "page-2" };
    await refuses(APP_CONTROL_INPUT_STALE_VIEW_CODE, { frameSeq: 1 });
    show(frame("page-2"));
    session = { ...session, status: "stopping" };
    await refuses(APP_CONTROL_INPUT_NOT_CONNECTED_CODE, { frameSeq: 2 });
    session = { ...session, status: "connected" };

    closed = true;
    await refuses(APP_CONTROL_INPUT_NOT_CONNECTED_CODE, { frameSeq: 2 });
    closed = false;
    // The connection goes away while the host reads the app's status.
    duringStatus = () => stream.releaseConnection("conn-1");
    await refuses(APP_CONTROL_INPUT_NOT_CONNECTED_CODE, { frameSeq: 2 });
    expect(calls).toEqual([]);
  });

  it("adapts preview backpressure budget to slow socket drain so previews stay bounded and latest-frame-wins", async () => {
    let clock = 1_000;
    let emit: (event: AppControlEventPayload) => void = () => undefined;
    const timers: Array<() => void> = [];
    let pendingBytes = 0;
    const sent: string[] = [];
    const stream = createAppControlSyncStream({
      logger,
      now: () => clock,
      setTimer: (callback) => { timers.push(callback); return callback; },
      clearTimer: (handle) => {
        const idx = timers.indexOf(handle as () => void);
        if (idx >= 0) timers.splice(idx, 1);
      },
      source: {
        getStatus: async () => ({ activeSession: null }),
        subscribeEvents: (listener) => { emit = listener; return () => undefined; },
      },
    });
    const makeFrame = (tag: string) => ({
      sessionId: "app-1",
      laneId: "lane-1",
      mimeType: "image/jpeg",
      data: tag + "x".repeat(24_000),
      width: 800,
      height: 600,
      scale: 1,
      capturedAt: String(clock),
    }) as AppControlScreencastFrame;

    await stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "preview-1",
      connectionId: "conn-1",
      sink: {
        connectionId: "conn-1",
        sendFrame: (payload) => {
          sent.push(payload.data.slice(0, 2));
          pendingBytes += 24_000;
          return true;
        },
        sendEnded: () => undefined,
        pendingBytes: () => pendingBytes,
      },
    });

    // Send first frame on empty socket; simulate 1 Mbps drain (125 B/ms):
    // after 100 ms, 12.5 KB drained -> 11.5 KB remains, so drain rate is measured
    // and adapted limit tightens to 32 KiB.
    emit({ type: "frame", laneId: "lane-1", frame: makeFrame("f1") });
    expect(sent).toEqual(["f1"]);
    clock += 100;
    pendingBytes = 11_500;
    emit({ type: "frame", laneId: "lane-1", frame: makeFrame("f2") });
    // 11.5 KB + 24 KB > 32 KiB adapted limit -> f2 is deferred rather than bloating the socket.
    expect(sent).toEqual(["f1"]);

    // Newer frame f3 replaces f2 in the single pending slot while still congested.
    clock += 100;
    pendingBytes = 15_000;
    emit({ type: "frame", laneId: "lane-1", frame: makeFrame("f3") });
    expect(sent).toEqual(["f1"]);

    // Once the socket drains, only the latest frame f3 is delivered.
    clock += 100;
    pendingBytes = 0;
    timers.shift()?.();
    expect(sent).toEqual(["f1", "f3"]);
  });
});

