import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  VIDEO_RECORD_TYPE_ACCESS_UNIT,
  VIDEO_RECORD_TYPE_CONFIG,
} from "../../../shared/types/videoRecords";
import type { MacDesktopEventPayload } from "../../../shared/types/macDesktop";
import type {
  SyncMacDesktopStreamEndedPayload,
  SyncMacDesktopStreamRecordPayload,
} from "../../../shared/types/sync";
import { encodeVideoRecord } from "../media/videoRecords";
import {
  MAC_DESKTOP_SYNC_STREAM_DEFERRED_KEYFRAME_MAX_AGE_MS,
  MAC_DESKTOP_SYNC_STREAM_MAX_SUBSCRIPTION_ID_LENGTH,
  MAC_DESKTOP_SYNC_STREAM_PENDING_LIMIT_BYTES,
  MAC_DESKTOP_SYNC_STREAM_RESUME_PENDING_BYTES,
  createMacDesktopSyncStream,
  openLoopbackReader,
  type MacDesktopSyncStreamReader,
} from "./macDesktopSyncStream";
import { createH264FrameGate } from "../../../renderer/components/device/h264FrameGate";

const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

const CONFIG_JSON = JSON.stringify({
  codec: "avc1.640032",
  width: 2560,
  height: 1440,
  annexB: true,
});

function configRecord(): Buffer {
  return Buffer.from(encodeVideoRecord(VIDEO_RECORD_TYPE_CONFIG, Buffer.from(CONFIG_JSON, "utf8")));
}

function frameRecord(payload: Buffer, keyframe: boolean): Buffer {
  return Buffer.from(encodeVideoRecord(VIDEO_RECORD_TYPE_ACCESS_UNIT, payload, { keyframe }));
}

function createFakeReader() {
  const chunkHandlers: Array<(chunk: Buffer) => void> = [];
  const endHandlers: Array<() => void> = [];
  const errorHandlers: Array<(message: string) => void> = [];
  const state = { closed: false };
  const reader: MacDesktopSyncStreamReader = {
    onChunk: (callback) => chunkHandlers.push(callback),
    onEnd: (callback) => endHandlers.push(callback),
    onError: (callback) => errorHandlers.push(callback),
    close: () => {
      state.closed = true;
    },
  };
  return {
    reader,
    state,
    push: (bytes: Uint8Array) => {
      for (const handler of chunkHandlers) handler(Buffer.from(bytes));
    },
    end: () => {
      for (const handler of endHandlers) handler();
    },
    fail: (message: string) => {
      for (const handler of errorHandlers) handler(message);
    },
  };
}

function createSink(connectionId = "conn-1") {
  const records: SyncMacDesktopStreamRecordPayload[] = [];
  const ended: SyncMacDesktopStreamEndedPayload[] = [];
  let pending = 0;
  let accepts = true;
  return {
    records,
    ended,
    setPendingBytes: (value: number) => {
      pending = value;
    },
    setAccepts: (value: boolean) => {
      accepts = value;
    },
    sink: {
      connectionId,
      sendRecord: (record: SyncMacDesktopStreamRecordPayload) => {
        // Mirrors the sync host: a refused record never reaches the socket.
        if (!accepts) return false;
        records.push(record);
        return true;
      },
      sendEnded: (event: SyncMacDesktopStreamEndedPayload) => {
        ended.push(event);
      },
      pendingBytes: () => pending,
    },
  };
}

function createHarness(options: {
  reader?: ReturnType<typeof createFakeReader>;
  now?: () => number;
  noteActivity?: (laneId: string) => void;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  startStream?: (args: { laneId: string; ownerId: string }) => Promise<{
    url: string;
    width: number | null;
    height: number | null;
    codec: string | null;
  }>;
} = {}) {
  const reader = options.reader ?? createFakeReader();
  const startStream = vi.fn(options.startStream ?? (async () => ({
    url: "http://127.0.0.1:9/mac-desktop/stream?lane=lane-1&token=t",
    width: 2560,
    height: 1440,
    codec: "avc1.640032",
  })));
  const releaseOwner = vi.fn();
  const eventListeners: Array<(event: MacDesktopEventPayload) => void> = [];
  let clock = 0;
  const stream = createMacDesktopSyncStream({
    logger,
    startStream,
    releaseOwner,
    ...(options.noteActivity ? { noteActivity: options.noteActivity } : {}),
    ...(options.setTimer ? { setTimer: options.setTimer } : {}),
    ...(options.clearTimer ? { clearTimer: options.clearTimer } : {}),
    subscribeEvents: (listener) => {
      eventListeners.push(listener);
      return () => {
        const index = eventListeners.indexOf(listener);
        if (index >= 0) eventListeners.splice(index, 1);
      };
    },
    now: options.now ?? (() => {
      clock += 1_000;
      return clock;
    }),
    openReader: () => reader.reader,
  });
  return {
    stream,
    reader,
    startStream,
    releaseOwner,
    emitEvent: (event: MacDesktopEventPayload) => {
      for (const listener of [...eventListeners]) listener(event);
    },
  };
}

describe("macDesktopSyncStream", () => {
  it("pushes a config first, then the keyframe and the frames that follow it", async () => {
    const harness = createHarness();
    const sink = createSink();
    const result = await harness.stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-1",
      connectionId: "conn-1",
      sink: sink.sink,
    });

    expect(result).toEqual({ ok: true, width: 2560, height: 1440, codec: "avc1.640032" });
    expect(harness.startStream).toHaveBeenCalledWith({ laneId: "lane-1", ownerId: "conn-1\u0000sub-1" });

    const keyframe = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88]);
    const delta = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a]);
    harness.reader.push(configRecord());
    harness.reader.push(frameRecord(keyframe, true));
    harness.reader.push(frameRecord(delta, false));

    expect(sink.records.map((record) => [record.kind, record.keyframe])).toEqual([
      ["config", false],
      ["frame", true],
      ["frame", false],
    ]);
    expect(sink.records.map((record) => record.seq)).toEqual([0, 1, 2]);
    expect(sink.records[0]?.subscriptionId).toBe("sub-1");
    expect(Buffer.from(sink.records[0]!.data, "base64").toString("utf8")).toBe(CONFIG_JSON);
    expect(Buffer.from(sink.records[1]!.data, "base64")).toEqual(keyframe);
    expect(Buffer.from(sink.records[2]!.data, "base64")).toEqual(delta);
    expect(sink.records[1]!.timestampUs).toBeGreaterThan(0);
    expect(sink.records[2]!.timestampUs).toBeGreaterThanOrEqual(sink.records[1]!.timestampUs);
  });

  it("holds frames and keyframes under backpressure until the socket drains below hysteresis", async () => {
    let clock = 1_000;
    const timers: Array<() => void> = [];
    const harness = createHarness({
      now: () => clock,
      setTimer: (cb) => {
        timers.push(cb);
        return cb;
      },
      clearTimer: (handle) => {
        const index = timers.indexOf(handle as () => void);
        if (index >= 0) timers.splice(index, 1);
      },
    });
    const sink = createSink();
    await harness.stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-1",
      connectionId: "conn-1",
      sink: sink.sink,
    });

    harness.reader.push(configRecord());
    harness.reader.push(frameRecord(Buffer.from([1]), false));
    expect(sink.records.map((record) => record.kind)).toEqual(["config", "frame"]);

    sink.setPendingBytes(MAC_DESKTOP_SYNC_STREAM_PENDING_LIMIT_BYTES + 1);
    clock += 33;
    harness.reader.push(frameRecord(Buffer.from([2]), false));
    clock += 33;
    harness.reader.push(frameRecord(Buffer.from([3]), false));
    expect(sink.records).toHaveLength(2);

    // While the socket is still over the resume threshold, even a keyframe is
    // held rather than piled onto an already congested shared sync socket.
    clock += 33;
    harness.reader.push(frameRecord(Buffer.from([4]), true));
    expect(sink.records).toHaveLength(2);

    // Still above the low-water hysteresis mark: control/chat traffic keeps
    // priority and video stays deferred.
    sink.setPendingBytes(MAC_DESKTOP_SYNC_STREAM_RESUME_PENDING_BYTES + 1);
    clock += 50;
    timers.shift()?.();
    expect(sink.records).toHaveLength(2);

    // Once the socket drains below the resume threshold while the deferred
    // keyframe is still fresh and unbroken, it flushes and P-frames resume.
    sink.setPendingBytes(0);
    clock += 33;
    harness.reader.push(frameRecord(Buffer.from([5]), false));
    expect(sink.records).toHaveLength(4);
    expect(sink.records[2]!.keyframe).toBe(true);
    expect(Buffer.from(sink.records[2]!.data, "base64")).toEqual(Buffer.from([4]));
    expect(sink.records[3]!.keyframe).toBe(false);
    expect(Buffer.from(sink.records[3]!.data, "base64")).toEqual(Buffer.from([5]));
    expect(harness.stream.droppedFrameCount("sub-1")).toBe(2);
    // `seq` counts source records: the two dropped frames leave a gap (1 → 4)
    // so a client can hold P-frames until the keyframe that follows it.
    expect(sink.records.map((record) => record.seq)).toEqual([0, 1, 4, 5]);
  });

  it("coalesces deferred keyframes and never sends orphaned P-frames after a broken GOP", async () => {
    let clock = 1_000;
    const timers: Array<() => void> = [];
    const harness = createHarness({
      now: () => clock,
      setTimer: (cb) => {
        timers.push(cb);
        return cb;
      },
      clearTimer: (handle) => {
        const index = timers.indexOf(handle as () => void);
        if (index >= 0) timers.splice(index, 1);
      },
    });
    const sink = createSink();
    await harness.stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-1",
      connectionId: "conn-1",
      sink: sink.sink,
    });

    const gate = createH264FrameGate();
    harness.reader.push(configRecord());
    harness.reader.push(frameRecord(Buffer.from([1]), true));
    expect(gate.shouldDeliver(true, sink.records[1]!.seq)).toBe(true);

    // Congest the socket and push two keyframes plus a P-frame after the second.
    sink.setPendingBytes(MAC_DESKTOP_SYNC_STREAM_PENDING_LIMIT_BYTES + 1);
    clock += 33;
    harness.reader.push(frameRecord(Buffer.from([2]), true));
    clock += 33;
    harness.reader.push(frameRecord(Buffer.from([3]), true)); // supersedes [2]
    clock += 33;
    harness.reader.push(frameRecord(Buffer.from([4]), false)); // breaks [3]'s GOP
    expect(sink.records).toHaveLength(2);

    // Socket drains: deferred keyframe [3] flushes as a standalone fresh IDR,
    // but delta [5] from the broken GOP MUST still be dropped until keyframe [6].
    sink.setPendingBytes(0);
    clock += 33;
    harness.reader.push(frameRecord(Buffer.from([5]), false));
    expect(sink.records).toHaveLength(3);
    expect(sink.records[2]!.keyframe).toBe(true);
    expect(Buffer.from(sink.records[2]!.data, "base64")).toEqual(Buffer.from([3]));
    expect(gate.shouldDeliver(true, sink.records[2]!.seq)).toBe(true);

    // Next fresh keyframe [6] restarts an unbroken chain so [7] is delivered.
    clock += 33;
    harness.reader.push(frameRecord(Buffer.from([6]), true));
    clock += 33;
    harness.reader.push(frameRecord(Buffer.from([7]), false));
    expect(sink.records).toHaveLength(5);
    expect(Buffer.from(sink.records[3]!.data, "base64")).toEqual(Buffer.from([6]));
    expect(Buffer.from(sink.records[4]!.data, "base64")).toEqual(Buffer.from([7]));
    expect(gate.shouldDeliver(true, sink.records[3]!.seq)).toBe(true);
    expect(gate.shouldDeliver(false, sink.records[4]!.seq)).toBe(true);
    // Dropped: superseded keyframe [2], broken-GOP deltas [4] and [5].
    expect(harness.stream.droppedFrameCount("sub-1")).toBe(3);
  });

  it("discards stale deferred keyframes after first frame but preserves initial keyframe on cold start", async () => {
    let clock = 1_000;
    const timers: Array<() => void> = [];
    const harness = createHarness({
      now: () => clock,
      setTimer: (cb) => {
        timers.push(cb);
        return cb;
      },
      clearTimer: (handle) => {
        const index = timers.indexOf(handle as () => void);
        if (index >= 0) timers.splice(index, 1);
      },
    });
    const sink = createSink();
    await harness.stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-1",
      connectionId: "conn-1",
      sink: sink.sink,
    });

    harness.reader.push(configRecord());
    // Cold start under congestion: initial keyframe is held past the staleness
    // budget and delivered as soon as the socket drains so the viewer gets a picture.
    sink.setPendingBytes(MAC_DESKTOP_SYNC_STREAM_PENDING_LIMIT_BYTES + 1);
    harness.reader.push(frameRecord(Buffer.from([1]), true));
    expect(sink.records).toHaveLength(1);

    clock += MAC_DESKTOP_SYNC_STREAM_DEFERRED_KEYFRAME_MAX_AGE_MS + 500;
    sink.setPendingBytes(0);
    timers.shift()?.();
    expect(sink.records).toHaveLength(2);
    expect(Buffer.from(sink.records[1]!.data, "base64")).toEqual(Buffer.from([1]));

    // Once a frame has been delivered, a deferred keyframe that ages past the
    // freshness cap is discarded rather than sent stale right before a fresh IDR.
    sink.setPendingBytes(MAC_DESKTOP_SYNC_STREAM_PENDING_LIMIT_BYTES + 1);
    clock += 33;
    harness.reader.push(frameRecord(Buffer.from([2]), true));
    clock += MAC_DESKTOP_SYNC_STREAM_DEFERRED_KEYFRAME_MAX_AGE_MS + 1;
    sink.setPendingBytes(0);
    timers.shift()?.();
    expect(sink.records).toHaveLength(2);
    expect(harness.stream.droppedFrameCount("sub-1")).toBe(1);
  });

  it("releases the owner and tells the client when it unsubscribes", async () => {
    const harness = createHarness();
    const sink = createSink();
    await harness.stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-1",
      connectionId: "conn-1",
      sink: sink.sink,
    });

    harness.stream.unsubscribe("sub-1", "conn-1");

    expect(harness.reader.state.closed).toBe(true);
    expect(harness.releaseOwner).toHaveBeenCalledWith("conn-1\u0000sub-1");
    expect(sink.ended).toEqual([{ subscriptionId: "sub-1", reason: "unsubscribed" }]);
    expect(harness.stream.subscriptionCount()).toBe(0);
  });

  it("releases the owner without notifying when the sync connection closes", async () => {
    const harness = createHarness();
    const sink = createSink("conn-2");
    await harness.stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-2",
      connectionId: "conn-2",
      sink: sink.sink,
    });

    harness.stream.releaseConnection("conn-2");

    expect(harness.reader.state.closed).toBe(true);
    expect(harness.releaseOwner).toHaveBeenCalledWith("conn-2\u0000sub-2");
    // The socket is gone; an ended notice has nowhere to go.
    expect(sink.ended).toHaveLength(0);
    expect(harness.stream.subscriptionCount()).toBe(0);
  });

  it("releases the owner when the display is destroyed or the stream stops", async () => {
    const harness = createHarness();
    const sink = createSink();
    await harness.stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-1",
      connectionId: "conn-1",
      sink: sink.sink,
    });

    harness.emitEvent({ type: "display-destroyed", laneId: "lane-1", reason: "idle" });
    expect(sink.ended).toEqual([{ subscriptionId: "sub-1", reason: "display_destroyed" }]);
    expect(harness.releaseOwner).toHaveBeenCalledWith("conn-1\u0000sub-1");
    expect(harness.reader.state.closed).toBe(true);

    harness.emitEvent({
      type: "display-destroyed",
      laneId: "lane-2",
      reason: "stopped",
    });
    expect(sink.ended).toHaveLength(1);
  });

  it("releases an owner whose unsubscribe raced the start call", async () => {
    let resolveStart: ((value: {
      url: string;
      width: number | null;
      height: number | null;
      codec: string | null;
    }) => void) | null = null;
    const harness = createHarness({
      startStream: () => new Promise((resolve) => {
        resolveStart = resolve;
      }),
    });
    const sink = createSink();

    const starting = harness.stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-race",
      connectionId: "conn-1",
      sink: sink.sink,
    });
    harness.stream.unsubscribe("sub-race", "conn-1");
    resolveStart!({ url: "http://127.0.0.1:9/stream", width: null, height: null, codec: null });
    await starting;

    expect(harness.releaseOwner).toHaveBeenCalledWith("conn-1\u0000sub-race");
    expect(harness.stream.subscriptionCount()).toBe(0);
    expect(harness.reader.state.closed).toBe(false);
  });

  it("ends a subscription with an error when the framed bytes are unreadable", async () => {
    const harness = createHarness();
    const sink = createSink();
    await harness.stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-1",
      connectionId: "conn-1",
      sink: sink.sink,
    });

    harness.reader.push(Buffer.from("not-a-record"));

    expect(sink.ended).toHaveLength(1);
    expect(sink.ended[0]!.reason).toBe("error");
    expect(sink.ended[0]!.message).toContain("not framed as expected");
    expect(harness.releaseOwner).toHaveBeenCalledWith("conn-1\u0000sub-1");
  });

  it("cleans up on dispose and refuses later subscribes", async () => {
    const harness = createHarness();
    const sink = createSink();
    await harness.stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-1",
      connectionId: "conn-1",
      sink: sink.sink,
    });

    harness.stream.dispose();

    expect(sink.ended).toHaveLength(0);
    expect(harness.releaseOwner).toHaveBeenCalledWith("conn-1\u0000sub-1");
    await expect(harness.stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-2",
      connectionId: "conn-1",
      sink: sink.sink,
    })).rejects.toThrow(/disposed/);
  });

  it("skips to the next keyframe when the transport refuses a record", async () => {
    const harness = createHarness();
    const sink = createSink();
    await harness.stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-1",
      connectionId: "conn-1",
      sink: sink.sink,
    });

    harness.reader.push(configRecord());
    sink.setAccepts(false);
    harness.reader.push(frameRecord(Buffer.from([1]), false));
    expect(sink.records).toHaveLength(1);

    // The flag is latched: even after the transport accepts again, the P-frame
    // whose reference was lost is dropped.
    sink.setAccepts(true);
    harness.reader.push(frameRecord(Buffer.from([2]), false));
    expect(sink.records).toHaveLength(1);

    harness.reader.push(frameRecord(Buffer.from([3]), true));
    expect(sink.records).toHaveLength(2);
    expect(sink.records[1]!.keyframe).toBe(true);
    // The refused record spent a seq, so the delivered keyframe still carries
    // the gap the client's own gate holds P-frames across.
    expect(sink.records[1]!.seq).toBeGreaterThan(1);
    expect(harness.stream.droppedFrameCount("sub-1")).toBe(2);
  });

  it("counts a live subscriber as stream activity, throttled to once per second", async () => {
    let clock = 1_000;
    const noteActivity = vi.fn();
    const harness = createHarness({ noteActivity, now: () => clock });
    const sink = createSink();
    await harness.stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-1",
      connectionId: "conn-1",
      sink: sink.sink,
    });
    // Subscribing is activity by itself: the forced keyframe may take a moment.
    expect(noteActivity).toHaveBeenCalledTimes(1);
    expect(noteActivity).toHaveBeenCalledWith("lane-1");

    harness.reader.push(configRecord());
    harness.reader.push(frameRecord(Buffer.from([1]), true));
    // Two delivered records inside the same second are one note.
    expect(noteActivity).toHaveBeenCalledTimes(1);

    clock += 500;
    harness.reader.push(frameRecord(Buffer.from([2]), false));
    expect(noteActivity).toHaveBeenCalledTimes(1);

    clock += 600;
    harness.reader.push(frameRecord(Buffer.from([3]), false));
    expect(noteActivity).toHaveBeenCalledTimes(2);
  });

  it("refuses a subscription id longer than the cap, before opening a reader", async () => {
    const harness = createHarness();
    const sink = createSink();

    await expect(harness.stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "s".repeat(MAC_DESKTOP_SYNC_STREAM_MAX_SUBSCRIPTION_ID_LENGTH + 1),
      connectionId: "conn-1",
      sink: sink.sink,
    })).rejects.toMatchObject({ code: "MAC_DESKTOP_STREAM_SUBSCRIPTION_ID_TOO_LONG" });
    expect(harness.startStream).not.toHaveBeenCalled();
    expect(harness.stream.subscriptionCount()).toBe(0);
  });

  it("refuses a third live subscription on one connection for one lane", async () => {
    const harness = createHarness();
    const first = createSink("conn-1");
    const second = createSink("conn-1");
    const third = createSink("conn-1");
    await harness.stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-1",
      connectionId: "conn-1",
      sink: first.sink,
    });
    await harness.stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-2",
      connectionId: "conn-1",
      sink: second.sink,
    });

    await expect(harness.stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-3",
      connectionId: "conn-1",
      sink: third.sink,
    })).rejects.toMatchObject({ code: "MAC_DESKTOP_STREAM_SUBSCRIPTION_LIMIT" });
    expect(harness.stream.subscriptionCount()).toBe(2);

    // The cap is per connection and per lane: another lane and another
    // connection each get their own two.
    await harness.stream.subscribe({
      laneId: "lane-2",
      subscriptionId: "sub-4",
      connectionId: "conn-1",
      sink: third.sink,
    });
    await harness.stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-5",
      connectionId: "conn-2",
      sink: third.sink,
    });
    expect(harness.stream.subscriptionCount()).toBe(4);
  });

  it("retries an existing subscription id instead of counting it against the cap", async () => {
    const harness = createHarness();
    const sink = createSink();
    const first = await harness.stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-1",
      connectionId: "conn-1",
      sink: sink.sink,
    });
    await harness.stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-2",
      connectionId: "conn-1",
      sink: sink.sink,
    });

    // A lost reply makes the client ask again with the id it already used.
    await expect(harness.stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-1",
      connectionId: "conn-1",
      sink: sink.sink,
    })).resolves.toEqual(first);
    expect(harness.startStream).toHaveBeenCalledTimes(2);
  });
});

describe("openLoopbackReader", () => {
  const servers: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
      server.close(() => resolve());
    })));
  });

  it("dispatches the request and surfaces the framed bytes the server sends", async () => {
    const body = Buffer.concat([
      configRecord(),
      frameRecord(Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88]), true),
    ]);
    const server = createServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "application/octet-stream" });
      response.write(body);
      response.end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");

    const reader = openLoopbackReader(`http://127.0.0.1:${address.port}/mac-desktop-video?lane=lane-1&token=t`);
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      reader.onChunk((chunk) => chunks.push(chunk));
      reader.onEnd(() => resolve());
      reader.onError((message) => reject(new Error(message)));
    });

    // Without `request.end()` the server is never asked anything and this
    // never settles — the assertion is the test timing out.
    expect(Buffer.concat(chunks)).toEqual(body);
  });

  it("reports a non-200 answer as an error rather than an empty stream", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(403);
      response.end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");

    const reader = openLoopbackReader(`http://127.0.0.1:${address.port}/mac-desktop-video?lane=lane-1&token=t`);
    const message = await new Promise<string>((resolve) => {
      reader.onChunk(() => {});
      reader.onEnd(() => resolve("ended"));
      reader.onError((error) => resolve(error));
    });
    expect(message).toContain("403");
  });
});
