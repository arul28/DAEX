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

  it("lets only the subscribing viewer, on the app it saw, send shortcuts and switch, reload, resize or read logs", async () => {
    let emit: (event: AppControlEventPayload) => void = () => undefined;
    let session = { id: "app-1", laneId: "lane-1", status: "connected", cdpTargetId: "page-1" } as AppControlSession;
    const calls: unknown[] = [];
    const record = (name: string) => async (args: unknown) => {
      calls.push([name, args]);
      return { ok: true as const };
    };
    const windows = [
      { id: "page-1", title: "Main", url: "app://main?token=t", type: "page", active: true },
      { id: "worker-1", title: "Worker", url: null, type: "service_worker", active: false },
    ];
    const stream = createAppControlSyncStream({
      logger,
      source: {
        getStatus: async () => ({ sessions: [session] }),
        subscribeEvents: (listener) => { emit = listener; return () => undefined; },
        click: record("click"),
        scroll: record("scroll"),
        typeText: record("typeText"),
        dispatchKey: record("dispatchKey"),
        pointer: record("pointer"),
        reload: record("reload"),
        windows: async () => ({ sessionId: "app-1", activeTargetId: "page-1", windows }),
        switchWindow: async (args) => {
          calls.push(["switchWindow", args]);
          return { sessionId: "app-1", activeTargetId: "page-1", windows };
        },
        resizeWindow: async (args) => {
          calls.push(["resizeWindow", args]);
          return { ok: true as const, width: 390, height: 844, resized: true };
        },
        pageSize: async () => ({ supported: true, resized: true, width: 390, height: 844 }),
        diagnostics: () => ({
          capturedAt: "now",
          pendingRequestCount: 0,
          console: [{ level: "error" as const, message: "boom", sourceId: "https://h/app.js?k=secret", line: 3, column: 1, timestamp: "t" }],
          network: [
            { url: "https://api/x?token=secret", method: "GET", resourceType: null, statusCode: 500, error: null, startedAt: null, endedAt: "t", durationMs: 4 },
            { url: "https://api/ok", method: "GET", resourceType: null, statusCode: 200, error: null, startedAt: null, endedAt: "t", durationMs: 4 },
          ],
        }),
      },
    });
    const subscribed = await stream.subscribe({ laneId: "lane-1", subscriptionId: "viewer", connectionId: "conn-1", sink: sink() });
    expect(subscribed.control?.kinds).toContain("drag");
    emit({
      type: "frame",
      laneId: "lane-1",
      frame: { sessionId: "app-1", laneId: "lane-1", cdpTargetId: "page-1", data: "x", mimeType: "image/jpeg", width: 400, height: 300, viewportWidth: 800, viewportHeight: 600 } as AppControlScreencastFrame,
    });
    const own = { laneId: "lane-1", subscriptionId: "viewer", connectionId: "conn-1", sessionId: "app-1" };
    const other = { ...own, connectionId: "conn-2" };
    const stale = { ...own, sessionId: "app-0" };

    for (const args of [other, stale]) {
      await expect(stream.reload(args)).rejects.toMatchObject({ code: APP_CONTROL_INPUT_NOT_CONNECTED_CODE });
      await expect(stream.resizeWindow({ ...args, width: 390, height: 844 })).rejects.toMatchObject({ code: APP_CONTROL_INPUT_NOT_CONNECTED_CODE });
      await expect(stream.switchWindow({ ...args, targetId: "page-1" })).rejects.toMatchObject({ code: APP_CONTROL_INPUT_NOT_CONNECTED_CODE });
    }
    await expect(stream.logs(other)).rejects.toMatchObject({ code: APP_CONTROL_INPUT_NOT_CONNECTED_CODE });
    await expect(stream.windows(other)).rejects.toMatchObject({ code: APP_CONTROL_INPUT_NOT_CONNECTED_CODE });
    // Only the app's own page windows can be switched to.
    await expect(stream.switchWindow({ ...own, targetId: "worker-1" })).rejects.toMatchObject({ code: APP_CONTROL_INPUT_INVALID_CODE });
    // A plain character is text, never a key; a shortcut needs a real modifier.
    const key = (event: unknown) => stream.input({ ...own, frameSeq: 0, event });
    await expect(key({ kind: "key", key: "q" })).rejects.toMatchObject({ code: APP_CONTROL_INPUT_INVALID_CODE });
    await expect(key({ kind: "key", key: "q", modifiers: ["Shift"] })).rejects.toMatchObject({ code: APP_CONTROL_INPUT_INVALID_CODE });
    await expect(key({ kind: "key", key: "q", modifiers: ["Hyper"] })).rejects.toMatchObject({ code: APP_CONTROL_INPUT_INVALID_CODE });
    await expect(key({ kind: "drag", points: [{ x: 1, y: 1 }, { x: 900, y: 1 }] })).rejects.toMatchObject({ code: APP_CONTROL_INPUT_INVALID_CODE });
    expect(calls).toEqual([]);

    await key({ kind: "key", key: "K", modifiers: ["Meta", "Shift"] });
    expect(calls.map((call) => (call as [string, { key?: string; modifiers?: number }])[1]))
      .toMatchObject([{ key: "K", modifiers: 12 }, { key: "K", modifiers: 12 }]);
    calls.length = 0;
    await stream.resizeWindow({ ...own, width: 390, height: 844 });
    expect(calls).toEqual([["resizeWindow", { laneId: "lane-1", sessionId: "app-1", targetId: "page-1", width: 390, height: 844 }]]);
    // A viewer that opens later learns that there is a size to undo.
    expect(await stream.windows(own)).toMatchObject({
      windows: [{ id: "page-1", title: "Main", active: true }],
      pageSize: { supported: true, resized: true },
    });
    // The app moved to a window this viewer has not seen: its size is not for that one.
    session = { ...session, cdpTargetId: "page-2" };
    await expect(stream.resizeWindow({ ...own, restore: true })).rejects.toMatchObject({ code: APP_CONTROL_INPUT_STALE_VIEW_CODE });
    // Live video brings the picture on its own socket, so that viewer names the window it shows.
    await stream.subscribe({ laneId: "lane-1", subscriptionId: "live", connectionId: "conn-1", pictures: false, sink: sink() });
    const live = { ...own, subscriptionId: "live", restore: true };
    for (const targetId of ["page-1", undefined]) {
      await expect(stream.resizeWindow({ ...live, targetId })).rejects.toMatchObject({ code: APP_CONTROL_INPUT_STALE_VIEW_CODE });
    }
    expect(calls).toHaveLength(1);
    await stream.resizeWindow({ ...live, targetId: "page-2" });
    expect(calls).toHaveLength(2);
    session = { ...session, cdpTargetId: "page-1" };
    const logs = await stream.logs(own);
    expect(logs.console[0]?.source).toBe("app.js:3");
    expect(logs.network).toEqual([expect.objectContaining({ url: "https://api/x", statusCode: 500 })]);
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

  it("shares drain state and round-robins congested turns across lanes on one connection without starving siblings", async () => {
    let clock = 0;
    let emit: (event: AppControlEventPayload) => void = () => undefined;
    const queue: Array<{ at: number; fn: () => void; cancelled: boolean }> = [];
    let pendingBytes = 0;
    let lastUpdateAt = 0;
    const drainBytesPerMs = 250; // 2 Mbps
    const currentPending = () => {
      const elapsed = Math.max(0, clock - lastUpdateAt);
      pendingBytes = Math.max(0, pendingBytes - elapsed * drainBytesPerMs);
      lastUpdateAt = clock;
      return pendingBytes;
    };

    const deliveredByLane = new Map<string, number>();
    const stream = createAppControlSyncStream({
      logger,
      now: () => clock,
      setTimer: (callback, ms) => {
        const entry = { at: clock + ms, fn: callback, cancelled: false };
        queue.push(entry);
        queue.sort((a, b) => a.at - b.at);
        return entry;
      },
      clearTimer: (handle) => {
        (handle as { cancelled: boolean }).cancelled = true;
      },
      source: {
        getStatus: async () => ({ activeSession: null }),
        subscribeEvents: (listener) => { emit = listener; return () => undefined; },
      },
    });

    const sharedSink: AppControlSyncStreamSink = {
      connectionId: "conn-grid",
      sendFrame: (payload) => {
        currentPending();
        pendingBytes += payload.data.length;
        deliveredByLane.set(payload.laneId, (deliveredByLane.get(payload.laneId) ?? 0) + 1);
        return true;
      },
      sendEnded: () => undefined,
      pendingBytes: () => currentPending(),
    };

    const lanes = ["lane-1", "lane-2", "lane-3", "lane-4"];
    for (const laneId of lanes) {
      await stream.subscribe({
        laneId,
        subscriptionId: `sub-${laneId}`,
        connectionId: "conn-grid",
        maxFps: 4,
        sink: sharedSink,
      });
    }

    const frameData = "x".repeat(40_000);
    for (let t = 0; t <= 4_000; t += 16) {
      while (queue.length > 0 && queue[0]!.at <= t) {
        const next = queue.shift()!;
        if (next.cancelled) continue;
        clock = next.at;
        next.fn();
      }
      clock = t;
      for (const laneId of lanes) {
        emit({
          type: "frame",
          laneId,
          frame: {
            sessionId: `app-${laneId}`,
            laneId,
            mimeType: "image/jpeg",
            data: frameData,
            width: 800,
            height: 600,
            scale: 1,
            capturedAt: String(t),
          } as AppControlScreencastFrame,
        });
      }
    }

    const counts = lanes.map((laneId) => deliveredByLane.get(laneId) ?? 0);
    const min = Math.min(...counts);
    const max = Math.max(...counts);
    expect(min).toBeGreaterThanOrEqual(4);
    expect(min / max).toBeGreaterThanOrEqual(0.75);
    stream.dispose();
  });

  it("isolates a fast viewer from a stalled viewer on the same lane and avoids 60 Hz pendingBytes spin", async () => {
    let clock = 0;
    let emit: (event: AppControlEventPayload) => void = () => undefined;
    const queue: Array<{ at: number; fn: () => void; cancelled: boolean }> = [];
    const demandUpdates: string[][] = [];
    const stream = createAppControlSyncStream({
      logger,
      now: () => clock,
      setTimer: (callback, ms) => {
        const entry = { at: clock + ms, fn: callback, cancelled: false };
        queue.push(entry);
        queue.sort((a, b) => a.at - b.at);
        return entry;
      },
      clearTimer: (handle) => {
        (handle as { cancelled: boolean }).cancelled = true;
      },
      source: {
        getStatus: async () => ({ activeSession: null }),
        subscribeEvents: (listener) => { emit = listener; return () => undefined; },
        setFrameDemand: (_sourceId, laneIds) => demandUpdates.push([...laneIds]),
      },
    });

    let fastDelivered = 0;
    let stalledDelivered = 0;
    let stalledPendingReads = 0;
    await stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "fast",
      connectionId: "conn-fast",
      maxFps: 10,
      sink: {
        connectionId: "conn-fast",
        sendFrame: () => { fastDelivered += 1; return true; },
        sendEnded: () => undefined,
        pendingBytes: () => 0,
      },
    });
    await stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "stalled",
      connectionId: "conn-stalled",
      maxFps: 10,
      sink: {
        connectionId: "conn-stalled",
        sendFrame: () => { stalledDelivered += 1; return true; },
        sendEnded: () => undefined,
        pendingBytes: () => { stalledPendingReads += 1; return 512 * 1024; },
      },
    });
    // Joining a second viewer on the same lane does not emit a redundant demand sweep.
    expect(demandUpdates).toEqual([["lane-1"]]);

    const frameData = "y".repeat(80_000);
    for (let t = 0; t < 2_000; t += 16) {
      while (queue.length > 0 && queue[0]!.at <= t) {
        const next = queue.shift()!;
        if (next.cancelled) continue;
        clock = next.at;
        next.fn();
      }
      clock = t;
      emit({
        type: "frame",
        laneId: "lane-1",
        frame: {
          sessionId: "app-1",
          laneId: "lane-1",
          mimeType: "image/jpeg",
          data: frameData,
          width: 800,
          height: 600,
          scale: 1,
          capturedAt: String(t),
        } as AppControlScreencastFrame,
      });
    }

    expect(fastDelivered).toBeGreaterThanOrEqual(18);
    expect(stalledDelivered).toBe(0);
    // 125 frames arrived at ~60 Hz over 2 s; stalled consumer must back off instead of reading pendingBytes on every frame.
    expect(stalledPendingReads).toBeLessThan(20);

    stream.releaseConnection("conn-fast");
    stream.releaseConnection("conn-stalled");
    expect(demandUpdates.at(-1)).toEqual([]);
    expect(stream.subscriptionCount()).toBe(0);
  });

  it("paces opt-in appControl.streamAck frames across zero-pending relays, validates ackIds, and releases sibling turns on unsubscribe", async () => {
    let clock = 1_000;
    let emit: (event: AppControlEventPayload) => void = () => undefined;
    const ackHandlers = new Map<string, (ackId: number) => boolean>();
    const sent: Array<{ sub: string; tag: string; ackId?: number }> = [];
    let pendingReads = 0;

    const stream = createAppControlSyncStream({
      logger,
      now: () => clock,
      setTimer: () => 1,
      clearTimer: () => undefined,
      source: {
        getStatus: async () => ({ activeSession: null }),
        subscribeEvents: (listener) => { emit = listener; return () => undefined; },
      },
    });

    const makeSink = (connectionId: string): AppControlSyncStreamSink => ({
      connectionId,
      sendFrame: (payload) => {
        sent.push({ sub: payload.subscriptionId, tag: payload.data.slice(0, 2), ackId: payload.ackId });
        return true;
      },
      sendEnded: () => undefined,
      // Models a relay hop or kernel SO_SNDBUF where ws.bufferedAmount stays 0.
      pendingBytes: () => {
        pendingReads += 1;
        return 0;
      },
      registerAckHandler: (subscriptionId, handler) => {
        ackHandlers.set(subscriptionId, handler);
        return () => {
          if (ackHandlers.get(subscriptionId) === handler) ackHandlers.delete(subscriptionId);
        };
      },
    });

    const frame = (laneId: string, tag: string, bytes = 80_000) => ({
      sessionId: `app-${laneId}`,
      laneId,
      mimeType: "image/jpeg",
      data: tag + "z".repeat(Math.max(0, bytes - tag.length)),
      width: 1280,
      height: 800,
      scale: 1,
      capturedAt: String(clock),
    }) as AppControlScreencastFrame;

    // 1) Legacy subscriber without acknowledgements: never tagged, never registers ACK handler.
    await stream.subscribe({
      laneId: "lane-legacy",
      subscriptionId: "sub-legacy",
      connectionId: "conn-legacy",
      sink: makeSink("conn-legacy"),
    });
    expect(ackHandlers.has("sub-legacy")).toBe(false);
    emit({ type: "frame", laneId: "lane-legacy", frame: frame("lane-legacy", "L1") });
    expect(sent.at(-1)).toEqual({ sub: "sub-legacy", tag: "L1", ackId: undefined });
    stream.unsubscribe("sub-legacy", "conn-legacy");
    sent.length = 0;

    // 2) Opt-in subscriber on a relay (pendingBytes === 0): holds at 1 unacked frame
    //    during cold start and slow links, dropping stale frames until ACKed.
    await stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-1",
      connectionId: "conn-ack",
      maxFps: 10,
      acknowledgements: true,
      sink: makeSink("conn-ack"),
    });
    await stream.subscribe({
      laneId: "lane-2",
      subscriptionId: "sub-2",
      connectionId: "conn-ack",
      maxFps: 10,
      acknowledgements: true,
      sink: makeSink("conn-ack"),
    });
    expect(ackHandlers.has("sub-1")).toBe(true);
    expect(ackHandlers.has("sub-2")).toBe(true);

    emit({ type: "frame", laneId: "lane-1", frame: frame("lane-1", "A1") });
    expect(sent).toHaveLength(1);
    const ack1 = sent[0]!.ackId!;
    expect(ack1).toBeGreaterThan(0);

    // While A1 is unacked, sibling lane-2 and newer lane-1 frames wait without
    // piling into the zero-bufferedAmount relay or spinning pendingBytes().
    const readsBeforeBurst = pendingReads;
    clock += 100;
    emit({ type: "frame", laneId: "lane-2", frame: frame("lane-2", "B1") });
    clock += 100;
    emit({ type: "frame", laneId: "lane-1", frame: frame("lane-1", "A2") });
    clock += 100;
    emit({ type: "frame", laneId: "lane-2", frame: frame("lane-2", "B2") });
    expect(sent).toHaveLength(1);
    expect(pendingReads).toBe(readsBeforeBurst);

    // Invalid, sibling, and out-of-range ackIds are rejected.
    expect(ackHandlers.get("sub-1")!(0)).toBe(false);
    expect(ackHandlers.get("sub-1")!(ack1 + 1)).toBe(false);
    expect(ackHandlers.get("sub-2")!(ack1)).toBe(false);
    expect(sent).toHaveLength(1);

    // Valid ACK for A1 after 640 ms (~1 Mbps link) immediately wakes the fairest
    // ready sibling (sub-2) with its newest frame B2, and duplicate ACK is ignored.
    clock += 340;
    expect(ackHandlers.get("sub-1")!(ack1)).toBe(true);
    expect(ackHandlers.get("sub-1")!(ack1)).toBe(false);
    expect(sent.map((s) => `${s.sub}:${s.tag}`)).toEqual(["sub-1:A1", "sub-2:B2"]);
    const ack2 = sent[1]!.ackId!;
    expect(ack2).toBeGreaterThan(ack1);

    // Unsubscribing sub-2 while B2 is still unacked unregisters its handler AND
    // releases its inflight slot on the shared connection so sub-1 wakes with A2.
    clock += 50;
    stream.unsubscribe("sub-2", "conn-ack");
    expect(ackHandlers.has("sub-2")).toBe(false);
    expect(sent.map((s) => `${s.sub}:${s.tag}`)).toEqual(["sub-1:A1", "sub-2:B2", "sub-1:A2"]);

    // Releasing the connection clears remaining ACK handler registrations cleanly.
    stream.releaseConnection("conn-ack");
    expect(ackHandlers.size).toBe(0);
    stream.dispose();
  });
});

