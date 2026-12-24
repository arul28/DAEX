import { createServer } from "node:http";
import { createServer as createNetServer, type Socket } from "node:net";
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
  MAC_DESKTOP_STREAM_OWNER_PARAM,
  createMacDesktopStreamServer,
} from "./macDesktopStreamServer";
import {
  MAC_DESKTOP_SYNC_STREAM_DEFERRED_KEYFRAME_MAX_AGE_MS,
  MAC_DESKTOP_SYNC_STREAM_MAX_SUBSCRIPTION_ID_LENGTH,
  MAC_DESKTOP_SYNC_STREAM_PENDING_LIMIT_BYTES,
  MAC_DESKTOP_SYNC_STREAM_RESUME_PENDING_BYTES,
  createMacDesktopSyncStream,
  openLoopbackReader,
  type MacDesktopSyncStreamDeliveryMetrics,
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
  setStreamRateCap?: (args: {
    laneId: string;
    ownerId: string;
    fps: number | null;
    bitrateKbps: number | null;
  }) => void;
  requestKeyframe?: (laneId: string) => void;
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
    ...(options.setStreamRateCap ? { setStreamRateCap: options.setStreamRateCap } : {}),
    ...(options.requestKeyframe ? { requestKeyframe: options.requestKeyframe } : {}),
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

  it("adapts upstream capture/encoder rate on congestion, preserves keyframe-draining GOPs, and restores on unsubscribe", async () => {
    let clock = 1_000;
    const rateCaps: Array<{ laneId: string; ownerId: string; fps: number | null; bitrateKbps: number | null }> = [];
    const harness = createHarness({
      now: () => clock,
      setStreamRateCap: (cap) => {
        rateCaps.push(cap);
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
    // Send a 90 KB keyframe (~120 KB wire) on an empty socket, simulating a
    // 1 Mbps (125 B/ms) link where the keyframe drains over ~960 ms.
    const bigKeyframe = Buffer.alloc(90_000, 1);
    const delta = Buffer.alloc(7_000, 2);
    harness.reader.push(frameRecord(bigKeyframe, true));
    sink.setPendingBytes(120_000);

    // 200 ms later, 25 KB drained (125 B/ms = 1,000 kbps). Even though 95 KB
    // still exceeds the 75 KB steady-state budget, it is the keyframe itself
    // finishing drain, so the following P-frame is admitted instead of killing
    // the entire GOP.
    clock += 200;
    sink.setPendingBytes(95_000);
    harness.reader.push(frameRecord(delta, false));
    expect(sink.records).toHaveLength(3);
    expect(sink.records[2]!.keyframe).toBe(false);

    // Sustained congestion past the hard 256 KiB ceiling drops the P-frame and
    // requests a lower adaptive fps + bitrate cap from the upstream encoder.
    clock += 100;
    sink.setPendingBytes(MAC_DESKTOP_SYNC_STREAM_PENDING_LIMIT_BYTES + 1);
    harness.reader.push(frameRecord(delta, false));
    expect(rateCaps.length).toBeGreaterThanOrEqual(1);
    const activeCap = rateCaps.at(-1)!;
    expect(activeCap.laneId).toBe("lane-1");
    expect(activeCap.fps).not.toBeNull();
    expect(activeCap.fps!).toBeLessThan(30);
    expect(activeCap.bitrateKbps).not.toBeNull();
    expect(activeCap.bitrateKbps!).toBeGreaterThanOrEqual(200);

    // Unsubscribing clears the cap so local viewers return to full quality.
    harness.stream.unsubscribe("sub-1", "conn-1");
    expect(rateCaps.at(-1)).toEqual({
      laneId: "lane-1",
      ownerId: "conn-1\u0000sub-1",
      fps: null,
      bitrateKbps: null,
    });
  });

  it("requests a keyframe on drain instead of freezing for a 600-frame GOP or still screen", async () => {
    let clock = 1_000;
    const timers: Array<() => void> = [];
    const requestedKeyframes: string[] = [];
    const harness = createHarness({
      now: () => clock,
      requestKeyframe: (laneId) => {
        requestedKeyframes.push(laneId);
      },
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
      laneId: "lane-linux",
      subscriptionId: "sub-linux",
      connectionId: "conn-1",
      sink: sink.sink,
    });

    const gate = createH264FrameGate();
    harness.reader.push(configRecord());
    harness.reader.push(frameRecord(Buffer.from([1]), true));
    expect(gate.shouldDeliver(true, sink.records[1]!.seq)).toBe(true);

    // Drop a delta under backpressure on an encoder with a 600-frame GOP
    // (no natural keyframe arrives for 200 s at 3 fps, or 10 min on a still screen).
    sink.setPendingBytes(MAC_DESKTOP_SYNC_STREAM_PENDING_LIMIT_BYTES + 1);
    clock += 333;
    harness.reader.push(frameRecord(Buffer.from([2]), false));
    expect(requestedKeyframes).toEqual([]);

    // Screen goes completely still (no further frames pushed) while the socket
    // drains below resume: the recovery timer must request a fresh IDR.
    sink.setPendingBytes(0);
    clock += 50;
    timers.shift()?.();
    expect(requestedKeyframes).toEqual(["lane-linux"]);

    // Rate-limited to at most once per second while waiting for the IDR.
    clock += 50;
    timers.shift()?.();
    expect(requestedKeyframes).toHaveLength(1);

    // Driver responds to the probe with a forced keyframe; stream resumes cleanly.
    clock += 50;
    harness.reader.push(frameRecord(Buffer.from([3]), true));
    clock += 333;
    harness.reader.push(frameRecord(Buffer.from([4]), false));
    expect(sink.records.slice(2).map((r) => [r.keyframe, Buffer.from(r.data, "base64")[0]])).toEqual([
      [true, 3],
      [false, 4],
    ]);
    expect(gate.shouldDeliver(true, sink.records[2]!.seq)).toBe(true);
    expect(gate.shouldDeliver(false, sink.records[3]!.seq)).toBe(true);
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

    const args = { laneId: "lane-1", subscriptionId: "sub-race", connectionId: "conn-1", sink: sink.sink };
    const starting = harness.stream.subscribe(args);
    const retry = harness.stream.subscribe(args);
    expect(harness.startStream).toHaveBeenCalledTimes(1);
    harness.stream.unsubscribe("sub-race", "conn-1");
    resolveStart!({ url: "http://127.0.0.1:9/stream", width: null, height: null, codec: null });
    await Promise.all([starting, retry]);
    expect(harness.releaseOwner).toHaveBeenCalledTimes(1);
    expect(harness.releaseOwner).toHaveBeenCalledWith("conn-1\u0000sub-race");
    expect(harness.stream.subscriptionCount()).toBe(0);
    expect(harness.reader.state.closed).toBe(false);
  });

  it("unwinds one failed transport registration across concurrent retries and allows a clean restart", async () => {
    const harness = createHarness();
    const sink = createSink();
    const args = { laneId: "lane-1", subscriptionId: "sub-1", connectionId: "conn-1",
      acknowledgements: true, sink: { ...sink.sink, registerAckHandler: () => { throw new Error("socket closed"); } },
    };
    const results = await Promise.allSettled([harness.stream.subscribe(args), harness.stream.subscribe(args)]);
    expect(results.map(r => r.status)).toEqual(["rejected", "rejected"]);
    expect(harness.releaseOwner).toHaveBeenCalledTimes(1);
    expect(harness.stream.subscriptionCount()).toBe(0);
    await harness.stream.subscribe({ ...args, sink: sink.sink });
    expect(harness.stream.subscriptionCount()).toBe(1);
    harness.stream.dispose();
    expect(harness.releaseOwner).toHaveBeenCalledTimes(2);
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

    // A resize config can hit the same transport gate. The new picture
    // must not appear with the previous display's input coordinates.
    sink.setAccepts(false);
    harness.reader.push(configRecord());
    sink.setAccepts(true);
    harness.reader.push(frameRecord(Buffer.of(4), true));
    expect(sink.records.slice(2).map(r => r.kind)).toEqual(["config", "frame"]);
    expect(Buffer.from(sink.records[2]!.data, "base64").toString()).toBe(CONFIG_JSON);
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
    const args = { laneId: "lane-1", subscriptionId: "sub-1", connectionId: "conn-1", sink: sink.sink };
    const [first, retry] = await Promise.all([harness.stream.subscribe(args), harness.stream.subscribe(args)]);
    expect(retry).toEqual(first);
    expect(harness.startStream).toHaveBeenCalledTimes(1);
    await expect(harness.stream.subscribe({ ...args, laneId: "other" })).rejects.toThrow();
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

  it("supports opt-in end-to-end ACK pacing, validates ackIds per peer/subscription, paces zero-buffered relays, and cleans up sink ack handlers", async () => {
    let clockMs = 1_000;
    const rateCaps: Array<{ ownerId: string; fps: number | null; bitrateKbps: number | null }> = [];
    const readers: Array<ReturnType<typeof createFakeReader>> = [];
    const stream = createMacDesktopSyncStream({
      logger,
      startStream: async () => ({
        url: "http://127.0.0.1:9/mac-desktop/stream?lane=lane-1&token=t",
        width: 2560,
        height: 1440,
        codec: "avc1.640032",
      }),
      releaseOwner: () => {},
      now: () => clockMs,
      setStreamRateCap: ({ ownerId, fps, bitrateKbps }) => {
        rateCaps.push({ ownerId, fps, bitrateKbps });
      },
      requestKeyframe: () => {},
      openReader: () => {
        const next = createFakeReader();
        readers.push(next);
        return next.reader;
      },
    });

    // A physical viewer can request 60 Hz, but must demonstrate timely delivery first.
    const fast = createSink("fast");
    await stream.subscribe({
      laneId: "lane-1", subscriptionId: "fast", connectionId: "fast",
      sink: fast.sink, acknowledgements: true, highRefresh: true,
    });
    const source = readers.pop()!;
    source.push(configRecord());
    const acknowledge = (delay: number) => {
      clockMs += delay;
      const ackId = fast.records.at(-1)!.ackId!;
      expect(stream.acknowledge({ connectionId: "fast", subscriptionId: "fast", ackId })).toBe(true);
    };
    for (let i = 0; i < 50; i++) {
      source.push(frameRecord(Buffer.alloc(1024), i === 0));
      acknowledge(12);
      clockMs += 22;
    }
    expect(rateCaps.map(cap => cap.fps)).toEqual([60]);
    source.push(frameRecord(Buffer.alloc(1024), false));
    acknowledge(200);
    expect(rateCaps.at(-1)?.fps).toBeNull();
    // One delayed receipt drained the queue above. With persistent excess
    // delay behind multiple receipts, ease off before losing a delta.
    const pending: number[] = [];
    for (let i = 0; i < 4; i++) {
      source.push(frameRecord(Buffer.alloc(4096), false));
      pending.push(fast.records.at(-1)!.ackId!);
      clockMs += 30;
    }
    const beforeLag = rateCaps.length;
    for (const delay of [60, 70, 60]) {
      clockMs += delay;
      expect(stream.acknowledge({ connectionId: "fast", subscriptionId: "fast", ackId: pending.shift()! })).toBe(true);
    }
    expect(rateCaps.length).toBeGreaterThan(beforeLag);
    expect(rateCaps.at(-1)?.bitrateKbps).toBeGreaterThan(0);
    expect(stream.droppedFrameCount("fast")).toBe(0);
    stream.unsubscribe("fast", "fast");

    // At a stable 180 ms RTT, several tiny deltas are always in flight
    // even on an uncongested link. A later keyframe should still fit.
    rateCaps.length = 0;
    const quiet = createSink("quiet");
    await stream.subscribe({
      laneId: "lane-1", subscriptionId: "quiet", connectionId: "quiet",
      sink: quiet.sink, acknowledgements: true, highRefresh: true,
    });
    const quietSource = readers.pop()!;
    quietSource.push(configRecord());
    const receipts: number[] = [];
    for (let i = 0; i < 32; ++i) {
      if (receipts.length === 6) {
        stream.acknowledge({ connectionId: "quiet", subscriptionId: "quiet", ackId: receipts.shift()! });
      }
      quietSource.push(frameRecord(Buffer.alloc(2000), i === 0));
      receipts.push(quiet.records.at(-1)!.ackId!);
      clockMs += 30;
    }
    quietSource.push(frameRecord(Buffer.alloc(80_000), true));
    expect(quiet.records.at(-1)?.keyframe).toBe(true);
    expect(rateCaps).toEqual([]);
    stream.unsubscribe("quiet", "quiet");
    rateCaps.length = 0;

    // Legacy non-opting subscriber never receives ackId and rejects ACKs.
    const legacy = createSink("conn-legacy");
    await stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-legacy",
      connectionId: "conn-legacy",
      sink: legacy.sink,
    });
    readers[0]!.push(configRecord());
    readers[0]!.push(frameRecord(Buffer.alloc(1_024, 1), true));
    expect(legacy.records.every((record) => record.ackId === undefined)).toBe(true);
    expect(stream.acknowledge({ connectionId: "conn-legacy", subscriptionId: "sub-legacy", ackId: 1 })).toBe(false);

    // Opt-in subscriber registers an O(1) peer ack handler and tags both config & frames.
    const ackHandlers = new Map<string, (ackId: number) => boolean>();
    const optedIn = createSink("conn-ack");
    const optedSink = {
      ...optedIn.sink,
      registerAckHandler: (subscriptionId: string, handler: (ackId: number) => boolean) => {
        ackHandlers.set(subscriptionId, handler);
        return () => {
          if (ackHandlers.get(subscriptionId) === handler) ackHandlers.delete(subscriptionId);
        };
      },
    };
    await stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-ack",
      connectionId: "conn-ack",
      acknowledgements: true,
      sink: optedSink,
    });
    expect(ackHandlers.has("sub-ack")).toBe(true);

    // Sibling subscription on the same connection gets distinct monotonic ackIds.
    const sibling = createSink("conn-ack");
    await stream.subscribe({
      laneId: "lane-2",
      subscriptionId: "sub-sib",
      connectionId: "conn-ack",
      acknowledgements: true,
      sink: sibling.sink,
    });

    // Config and first keyframe carry strictly increasing positive ackIds.
    readers[1]!.push(configRecord());
    const configAckId = optedIn.records[0]!.ackId!;
    expect(Number.isSafeInteger(configAckId) && configAckId > 0).toBe(true);
    // Establish baseline RTT (10 ms) via O(1) peer ack handler.
    clockMs += 10;
    expect(ackHandlers.get("sub-ack")!(configAckId)).toBe(true);
    // Replay of already-acked id and wrong peer/subscription/future ids are rejected.
    expect(ackHandlers.get("sub-ack")!(configAckId)).toBe(false);
    expect(stream.acknowledge({ connectionId: "conn-wrong", subscriptionId: "sub-ack", ackId: configAckId + 1 })).toBe(false);
    expect(stream.acknowledge({ connectionId: "conn-ack", subscriptionId: "sub-ack", ackId: 999_999 })).toBe(false);

    // Sibling's ackId must not be accepted by sub-ack.
    readers[2]!.push(configRecord());
    const sibAckId = sibling.records[0]!.ackId!;
    expect(sibAckId).toBeGreaterThan(configAckId);
    expect(ackHandlers.get("sub-ack")!(sibAckId)).toBe(false);

    // With sink.pendingBytes() permanently 0 (relay/kernel-buffered socket),
    // unacked lag > 350 ms still triggers backpressure and encoder adaptation.
    readers[1]!.push(frameRecord(Buffer.alloc(60_000, 2), true));
    const kfAckId = optedIn.records[1]!.ackId!;
    expect(kfAckId).toBeGreaterThan(sibAckId);
    clockMs += 400; // lag = 400 - 10 = 390 ms > 350 ms budget
    readers[1]!.push(frameRecord(Buffer.alloc(4_000, 3), false));
    expect(stream.droppedFrameCount("sub-ack")).toBe(1);
    expect(rateCaps.some((cap) => cap.fps !== null && cap.bitrateKbps !== null)).toBe(true);

    // A deferred keyframe held while unacked flushes immediately once the prior
    // keyframe is ACKed (still with pendingBytes === 0).
    readers[1]!.push(frameRecord(Buffer.alloc(20_000, 4), true));
    const beforeFlush = optedIn.records.length;
    clockMs += 100;
    expect(ackHandlers.get("sub-ack")!(kfAckId)).toBe(true);
    expect(optedIn.records.length).toBe(beforeFlush + 1);
    expect(optedIn.records.at(-1)?.keyframe).toBe(true);
    const flushedAckId = optedIn.records.at(-1)!.ackId!;
    expect(flushedAckId).toBeGreaterThan(kfAckId);

    // Unsubscribe cleans up the peer ack handler; resubscribing with the same id
    // never reuses prior ackIds.
    stream.unsubscribe("sub-ack", "conn-ack");
    expect(ackHandlers.has("sub-ack")).toBe(false);

    await stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-ack",
      connectionId: "conn-ack",
      acknowledgements: true,
      sink: optedSink,
    });
    readers[3]!.push(configRecord());
    expect(optedIn.records.at(-1)!.ackId!).toBeGreaterThan(flushedAckId);
    stream.dispose();
    expect(ackHandlers.size).toBe(0);
  });

  it("keeps video decodable and limits backlog across delayed and bandwidth-constrained connections", async () => {
    type SimOptions = {
      baseRttMs: number;
      linkWireKbps: number;
      jitterMs: number;
      spikeEveryMs?: number;
      spikeMs?: number;
      initialRawBitrateKbps: number;
      bitrateOvershoot?: number;
      minIdrRawBytes: number;
      idrMultiplier?: number;
      honorsBitrateCap?: boolean;
      fixedRawDeltaBytes?: number;
      audioWireBytesPer20ms?: number;
      audioTransientBufBytes?: number;
      scaleUncappedAt60?: boolean;
      durationMs: number;
    };

    async function runAckDelaySim(options: SimOptions) {
      let nowMs = 1_000;
      let order = 0;
      const events: Array<{ atMs: number; order: number; fn: () => void }> = [];
      const schedule = (atMs: number, fn: () => void) => {
        events.push({ atMs, order: order++, fn });
      };
      let nextTimerId = 1;
      const activeTimers = new Map<number, boolean>();
      const reader = createFakeReader();
      const gate = createH264FrameGate();
      const deliveryLogs: MacDesktopSyncStreamDeliveryMetrics[] = [];
      const linkBytesPerMs = (options.linkWireKbps * 1_000) / 8 / 1_000;
      let linkBusyUntilMs = nowMs;
      let currentFps = 30;
      let fpsChanges = 0;
      let currentCapKbps: number | null = null;
      let forcedKeyframe = false;
      let inflightBytes = 0;
      let maxInflightBytes = 0;
      let badH264 = 0;
      let lastAck = nowMs;
      let audioBufUntilMs = 0;
      const perSecDecodable = new Map<number, number>();

      const stream = createMacDesktopSyncStream({
        logger: {
          debug: () => {},
          info: (msg, data) => {
            if (msg === "mac_desktop.stream_delivery") {
              deliveryLogs.push(data as MacDesktopSyncStreamDeliveryMetrics);
            }
          },
          warn: () => {},
          error: () => {},
        },
        startStream: async () => ({
          url: "physical://sim",
          width: 2560,
          height: 1440,
          codec: "avc1.4d0032",
        }),
        releaseOwner: () => {},
        now: () => nowMs,
        setTimer: (cb, ms) => {
          const id = nextTimerId++;
          activeTimers.set(id, true);
          schedule(nowMs + ms, () => {
            if (!activeTimers.get(id)) return;
            activeTimers.delete(id);
            cb();
          });
          return id;
        },
        clearTimer: (handle) => {
          activeTimers.delete(handle as number);
        },
        setStreamRateCap: ({ fps, bitrateKbps }) => {
          const nextFps = fps ?? 30;
          if (nextFps !== currentFps) fpsChanges += 1;
          currentFps = nextFps;
          currentCapKbps = options.honorsBitrateCap === false ? null : bitrateKbps;
        },
        requestKeyframe: () => {
          schedule(nowMs + 35, () => {
            forcedKeyframe = true;
          });
        },
        openReader: () => reader.reader,
      });

      let ackHandler: ((ackId: number) => boolean) | null = null;
      let jitterStep = 0;
      await stream.subscribe({
        laneId: "sim",
        subscriptionId: "sub-sim",
        connectionId: "conn-sim",
        acknowledgements: true,
        highRefresh: true,
        sink: {
          connectionId: "conn-sim",
          pendingBytes: () => (options.audioTransientBufBytes && nowMs <= audioBufUntilMs ? options.audioTransientBufBytes : 0),
          registerAckHandler: (_subId, handler) => {
            ackHandler = handler;
            return () => {
              ackHandler = null;
            };
          },
          sendEnded: () => {},
          sendRecord: (record) => {
            const wireBytes = record.data.length + 192;
            if (record.kind === "frame") {
              if (gate.shouldDeliver(record.keyframe, record.seq)) {
                const sec = Math.floor((nowMs - 1_000) / 1_000);
                perSecDecodable.set(sec, (perSecDecodable.get(sec) ?? 0) + 1);
              } else {
                badH264 += 1;
              }
            }
            const startTx = Math.max(nowMs, linkBusyUntilMs);
            const finishTx = startTx + wireBytes / linkBytesPerMs;
            linkBusyUntilMs = finishTx;
            inflightBytes += wireBytes;
            if (inflightBytes > maxInflightBytes) maxInflightBytes = inflightBytes;
            jitterStep += 1;
            const jitter = options.jitterMs > 0 ? (((jitterStep * 37) % 100) / 100) * options.jitterMs : 0;
            const spike = options.spikeEveryMs && options.spikeMs
              && Math.floor((finishTx - 1_000) / options.spikeEveryMs)
                !== Math.floor((finishTx - 1_000 - 35) / options.spikeEveryMs)
              ? options.spikeMs
              : 0;
            // A single WebSocket preserves receipt order even during a stall.
            lastAck = Math.max(lastAck, finishTx + options.baseRttMs + jitter + spike);
            schedule(lastAck, () => {
              inflightBytes = Math.max(0, inflightBytes - wireBytes);
              if (record.ackId !== undefined && ackHandler) ackHandler(record.ackId);
            });
            return true;
          },
        },
      });

      reader.push(configRecord());
      const endMs = 1_000 + options.durationMs;
      if (options.audioWireBytesPer20ms) {
        const audioWireBytes = options.audioWireBytesPer20ms;
        const scheduleAudio = (atMs: number) => {
          if (atMs > endMs) return;
          schedule(atMs, () => {
            if (options.audioTransientBufBytes) audioBufUntilMs = nowMs + 15;
            linkBusyUntilMs = Math.max(nowMs, linkBusyUntilMs) + audioWireBytes / linkBytesPerMs;
            scheduleAudio(nowMs + 20);
          });
        };
        scheduleAudio(1_015);
      }
      let lastKfMs = -10_000;
      let frameIndex = 0;
      const idrMult = options.idrMultiplier ?? 5;
      const overshoot = options.bitrateOvershoot ?? 1.0;

      const scheduleFrame = (atMs: number) => {
        if (atMs > endMs) return;
        schedule(atMs, () => {
          const intervalMs = 1_000 / Math.max(1, currentFps);
          const keyframe = frameIndex === 0 || nowMs - lastKfMs >= 2_000 || forcedKeyframe;
          forcedKeyframe = false;
          if (keyframe) lastKfMs = nowMs;
          frameIndex += 1;
          let rawBytes: number;
          if (options.fixedRawDeltaBytes !== undefined) {
            rawBytes = keyframe
              ? Math.max(options.minIdrRawBytes, options.fixedRawDeltaBytes * idrMult)
              : options.fixedRawDeltaBytes;
          } else {
            const uncappedKbps = options.scaleUncappedAt60 && currentFps > 30
              ? options.initialRawBitrateKbps * (currentFps / 30)
              : options.initialRawBitrateKbps;
            const effKbps = currentCapKbps !== null ? currentCapKbps * overshoot : uncappedKbps;
            const gopRawBytes = ((effKbps * 1_000) / 8) * 2;
            const pRawBytes = Math.max(2_500, Math.round(gopRawBytes / (idrMult + Math.max(1, currentFps * 2 - 1))));
            rawBytes = keyframe ? Math.max(options.minIdrRawBytes, Math.round(pRawBytes * idrMult)) : pRawBytes;
          }
          reader.push(frameRecord(Buffer.alloc(rawBytes, keyframe ? 0x65 : 0x41), keyframe));
          scheduleFrame(nowMs + intervalMs);
        });
      };
      scheduleFrame(1_010);

      while (events.length > 0) {
        events.sort((a, b) => a.atMs - b.atMs || a.order - b.order);
        const next = events.shift()!;
        if (next.atMs > endMs + 2_000) break;
        nowMs = next.atMs;
        next.fn();
      }
      stream.dispose();

      const secs = Array.from({ length: Math.floor(options.durationMs / 1_000) }, (_, i) => perSecDecodable.get(i) ?? 0);
      const steady = secs.slice(2);
      const steadyFps = steady.reduce((acc, v) => acc + v, 0) / Math.max(1, steady.length);
      return { steadyFps, minSteadySec: Math.min(...steady), badH264, maxInflightBytes, fpsChanges, deliveryLogs };
    }

    // 1. Fast 15 Mbps 115ms RTT NoMac link with 10 Mbps video, 220KB IDR & 200ms spikes:
    //    must keep 30 fps steady, zero H.264 gate violations, bounded inflight <= 1 MiB.
    const fast = await runAckDelaySim({
      baseRttMs: 115,
      linkWireKbps: 15_000,
      jitterMs: 50,
      spikeEveryMs: 4_000,
      spikeMs: 200,
      initialRawBitrateKbps: 10_000,
      bitrateOvershoot: 1.4,
      minIdrRawBytes: 220_000,
      durationMs: 12_000,
    });
    expect(fast.badH264).toBe(0);
    expect(fast.steadyFps).toBeGreaterThanOrEqual(25);
    expect(fast.maxInflightBytes).toBeLessThanOrEqual(1024 * 1024);

    // 2. Constrained 3 Mbps 115ms RTT link with 1.6x encoder overshoot & spikes:
    //    previously collapsed to ~1 fps via poisoned throughput & FPS-only ratchet.
    const constrained = await runAckDelaySim({
      baseRttMs: 115,
      linkWireKbps: 3_000,
      jitterMs: 60,
      spikeEveryMs: 4_000,
      spikeMs: 180,
      initialRawBitrateKbps: 6_000,
      bitrateOvershoot: 1.6,
      minIdrRawBytes: 120_000,
      durationMs: 12_000,
    });
    expect(constrained.badH264).toBe(0);
    expect(constrained.steadyFps).toBeGreaterThanOrEqual(12);
    expect(constrained.minSteadySec).toBeGreaterThanOrEqual(8);
    expect(constrained.maxInflightBytes).toBeLessThanOrEqual(1024 * 1024);

    // 3. Small 24KB IDR 3 Mbps video on 6 Mbps link + 180ms spikes:
    //    isolated spikes must not seed a false low capacity or cut FPS from 30.
    const smallIdr = await runAckDelaySim({
      baseRttMs: 115,
      linkWireKbps: 6_000,
      jitterMs: 40,
      spikeEveryMs: 3_500,
      spikeMs: 180,
      initialRawBitrateKbps: 3_000,
      minIdrRawBytes: 24_000,
      idrMultiplier: 2,
      durationMs: 10_000,
    });
    expect(smallIdr.badH264).toBe(0);
    expect(smallIdr.steadyFps).toBeGreaterThanOrEqual(28);

    // 4. True FPS-only driver on 4 Mbps 115ms link adapts to sustainable FPS (not 1 fps).
    const fpsOnly = await runAckDelaySim({
      baseRttMs: 115,
      linkWireKbps: 4_000,
      jitterMs: 30,
      initialRawBitrateKbps: 6_000,
      honorsBitrateCap: false,
      fixedRawDeltaBytes: 20_000,
      minIdrRawBytes: 100_000,
      durationMs: 12_000,
    });
    expect(fpsOnly.badH264).toBe(0);
    expect(fpsOnly.steadyFps).toBeGreaterThanOrEqual(8);
    expect(fpsOnly.maxInflightBytes).toBeLessThanOrEqual(1024 * 1024);

    // 5. Slow 1 Mbps link stays decodable with strictly bounded inflight backlog.
    const slow = await runAckDelaySim({
      baseRttMs: 115,
      linkWireKbps: 1_000,
      jitterMs: 30,
      initialRawBitrateKbps: 5_000,
      minIdrRawBytes: 40_000,
      durationMs: 12_000,
    });
    expect(slow.badH264).toBe(0);
    expect(slow.maxInflightBytes).toBeLessThanOrEqual(512 * 1024);

    // 6. Delivery diagnostics explicitly separate targetFps from actual sent/acked rates.
    expect(fast.deliveryLogs.length).toBeGreaterThanOrEqual(2);
    const sampleLog = fast.deliveryLogs.at(-1)!;
    expect(sampleLog.windowMs).toBeGreaterThanOrEqual(5_000);
    expect(sampleLog.targetFps).toBe(30);
    expect(sampleLog.sentFps).toBeGreaterThanOrEqual(25);
    expect(sampleLog.ackedFps).toBeGreaterThanOrEqual(20);
    expect(sampleLog.receivedFrames).toBeGreaterThanOrEqual(sampleLog.sentFrames);
    expect(sampleLog.ackedRecords).toBeGreaterThan(0);
    expect(sampleLog.meanAckMs).toBeGreaterThanOrEqual(115);
    expect(sampleLog.rttFloorMs).toBeGreaterThanOrEqual(115);

    // 7. 62 ms RTT, 8 Mbps high-motion 1440p + shared-socket 24 kHz audio noise:
    //    must neither false-stall from small audio buffer writes nor cliff-crash when raising past 3.5 Mbps.
    const audioShared = await runAckDelaySim({
      baseRttMs: 62,
      linkWireKbps: 8_000,
      jitterMs: 25,
      initialRawBitrateKbps: 8_850,
      bitrateOvershoot: 1.25,
      minIdrRawBytes: 150_000,
      audioWireBytesPer20ms: 1_460,
      audioTransientBufBytes: 2_920,
      durationMs: 20_000,
    });
    expect(audioShared.badH264).toBe(0);
    expect(audioShared.steadyFps).toBeGreaterThanOrEqual(28);
    expect(audioShared.minSteadySec).toBeGreaterThanOrEqual(24);
    expect(audioShared.fpsChanges).toBe(0);

    // 8. 62 ms RTT, 15 Mbps high-motion 1440p + audio: must not thrash 30 <-> 60 fps
    //    when uncapped 60 fps would exceed link capacity.
    const noFastThrash = await runAckDelaySim({
      baseRttMs: 62,
      linkWireKbps: 15_000,
      jitterMs: 15,
      initialRawBitrateKbps: 8_850,
      scaleUncappedAt60: true,
      bitrateOvershoot: 1.3,
      minIdrRawBytes: 180_000,
      audioWireBytesPer20ms: 1_460,
      durationMs: 20_000,
    });
    expect(noFastThrash.badH264).toBe(0);
    expect(noFastThrash.steadyFps).toBeGreaterThanOrEqual(28);
    expect(noFastThrash.fpsChanges).toBeLessThanOrEqual(2);

    // 9. 62 ms RTT, 35 Mbps link with periodic 180 KB keyframes + audio:
    //    promotes to 60 fps and holds it across keyframe serialization without oscillating.
    const fast60Steady = await runAckDelaySim({
      baseRttMs: 62,
      linkWireKbps: 35_000,
      jitterMs: 10,
      initialRawBitrateKbps: 8_000,
      scaleUncappedAt60: true,
      minIdrRawBytes: 180_000,
      audioWireBytesPer20ms: 1_460,
      durationMs: 12_000,
    });
    expect(fast60Steady.badH264).toBe(0);
    expect(fast60Steady.steadyFps).toBeGreaterThanOrEqual(45);
    expect(fast60Steady.fpsChanges).toBeLessThanOrEqual(2);
  });

  it("keeps 30 fps on first unmeasured highRefresh solo cap and distinguishes actual vs target FPS in delivery diagnostics", async () => {
    let clockMs = 1_000;
    const rateCaps: Array<{ fps: number | null; bitrateKbps: number | null }> = [];
    const logs: MacDesktopSyncStreamDeliveryMetrics[] = [];
    const reader = createFakeReader();
    const stream = createMacDesktopSyncStream({
      logger: {
        debug: () => {},
        info: (msg, data) => {
          if (msg === "mac_desktop.stream_delivery") logs.push(data as MacDesktopSyncStreamDeliveryMetrics);
        },
        warn: () => {},
        error: () => {},
      },
      startStream: async () => ({
        url: "physical://solo",
        width: 2560,
        height: 1440,
        codec: "avc1.4d0032",
      }),
      releaseOwner: () => {},
      now: () => clockMs,
      setStreamRateCap: ({ fps, bitrateKbps }) => {
        rateCaps.push({ fps, bitrateKbps });
      },
      openReader: () => reader.reader,
    });

    const sink = createSink("conn-solo");
    await stream.subscribe({
      laneId: "lane-1",
      subscriptionId: "sub-solo",
      connectionId: "conn-solo",
      acknowledgements: true,
      highRefresh: true,
      sink: sink.sink,
    });

    reader.push(configRecord());
    clockMs += 115;
    expect(stream.acknowledge({ connectionId: "conn-solo", subscriptionId: "sub-solo", ackId: sink.records[0]!.ackId! })).toBe(true);

    // Trigger congestion while capacity is still unmeasured (`rate === null`):
    // solo highRefresh must keep 30 fps and lower bitrate first.
    reader.push(frameRecord(Buffer.alloc(30_000, 1), true));
    const kfAckId = sink.records[1]!.ackId!;
    clockMs += 500; // exceeds cold-start lag window
    reader.push(frameRecord(Buffer.alloc(5_000, 2), false));
    expect(rateCaps).toHaveLength(1);
    expect(rateCaps[0]).toEqual({ fps: 30, bitrateKbps: 1_200 });

    // Low actual frame rate (only 3 frames in 5.5s) must log actual sentFps/ackedFps
    // separately from targetFps (30).
    expect(stream.acknowledge({ connectionId: "conn-solo", subscriptionId: "sub-solo", ackId: kfAckId })).toBe(true);
    clockMs += 2_500;
    reader.push(frameRecord(Buffer.alloc(10_000, 3), true));
    clockMs += 120;
    expect(stream.acknowledge({ connectionId: "conn-solo", subscriptionId: "sub-solo", ackId: sink.records.at(-1)!.ackId! })).toBe(true);
    clockMs += 2_600;
    reader.push(frameRecord(Buffer.alloc(10_000, 4), true));
    clockMs += 120;
    expect(stream.acknowledge({ connectionId: "conn-solo", subscriptionId: "sub-solo", ackId: sink.records.at(-1)!.ackId! })).toBe(true);

    expect(logs.length).toBeGreaterThanOrEqual(1);
    const report = logs.at(-1)!;
    expect(report.targetFps).toBe(30);
    expect(report.capBitrateKbps).toBe(1_200);
    expect(report.sentFps).toBeLessThan(2);
    expect(report.ackedFps).toBeLessThan(2);
    expect(report.droppedFrames).toBeGreaterThanOrEqual(1);
    stream.dispose();
  });

  it("tags loopback sync readers with their subscription owner so streamServer isolates caps from local viewers", async () => {
    const upstreamSockets: Socket[] = [];
    const upstreamServer = createNetServer((socket) => {
      upstreamSockets.push(socket);
      socket.on("error", () => {});
      socket.write(Buffer.concat([
        Buffer.from(encodeVideoRecord(VIDEO_RECORD_TYPE_CONFIG, Buffer.from("avc1.640032", "utf8"))),
        frameRecord(Buffer.alloc(4_000, 1), true),
      ]));
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
    const address = upstreamServer.address();
    if (!address || typeof address === "string") throw new Error("no port");

    const applied: Array<{ fps: number; bitrateKbps?: number | null }> = [];
    const streamServer = createMacDesktopStreamServer({
      logger,
      setRate: ({ fps, bitrateKbps }) => {
        applied.push({ fps, ...(bitrateKbps !== undefined ? { bitrateKbps } : {}) });
      },
    });
    let openedUrl: string | null = null;
    const syncStream = createMacDesktopSyncStream({
      logger,
      startStream: async ({ laneId }) => {
        const transport = await streamServer.start({ laneId, sourcePort: address.port, fps: 30, idleFps: 2 });
        return { url: transport.url, width: 2560, height: 1440, codec: "avc1.640032" };
      },
      releaseOwner: () => {},
      setStreamRateCap: ({ laneId, ownerId, fps, bitrateKbps }) => {
        streamServer.setRemoteRateCap(laneId, ownerId, fps === null && bitrateKbps === null ? null : { fps, bitrateKbps });
      },
      openReader: (url) => {
        openedUrl = url;
        return openLoopbackReader(url);
      },
    });

    const localAbort = new AbortController();
    let localResp: Response | null = null;
    try {
      const sink = createSink("conn-1");
      await syncStream.subscribe({
        laneId: "lane-1",
        subscriptionId: "sub-1",
        connectionId: "conn-1",
        sink: sink.sink,
      });
      expect(openedUrl).not.toBeNull();
      expect(new URL(openedUrl!).searchParams.get(MAC_DESKTOP_STREAM_OWNER_PARAM)).toBe("conn-1\u0000sub-1");
      await vi.waitFor(() => expect(streamServer.clientCount("lane-1")).toBe(1));
      await vi.waitFor(() => expect(sink.records.length).toBeGreaterThanOrEqual(2));

      // Congest the remote sync viewer so it installs a rate cap on the stream server.
      sink.setPendingBytes(MAC_DESKTOP_SYNC_STREAM_PENDING_LIMIT_BYTES + 1);
      upstreamSockets[0]!.write(frameRecord(Buffer.alloc(2_000, 2), false));
      await vi.waitFor(() => expect(applied.length).toBeGreaterThanOrEqual(1));
      expect(applied.at(-1)!.fps).toBeLessThan(30);

      // Local viewer attaches -> uncapped rate restores immediately.
      const transport = streamServer.getTransport("lane-1")!;
      localResp = await fetch(transport.url, { signal: localAbort.signal });
      await vi.waitFor(() => expect(streamServer.clientCount("lane-1")).toBe(2));
      expect(applied.at(-1)).toEqual({ fps: 30, bitrateKbps: 0 });
      const callsBeforeRemoteDrop = applied.length;

      // Remote viewer's upstream socket closes while the local viewer stays attached:
      // local viewer must stay at 30 fps with zero intervening rate downgrade.
      upstreamSockets[0]!.destroy();
      await vi.waitFor(() => expect(streamServer.clientCount("lane-1")).toBe(1));
      await vi.waitFor(() => expect(syncStream.subscriptionCount()).toBe(0));
      expect(applied).toHaveLength(callsBeforeRemoteDrop);
      expect(streamServer.metrics("lane-1")?.fps).toBe(30);
    } finally {
      localAbort.abort();
      await localResp?.body?.cancel().catch(() => {});
      syncStream.dispose();
      streamServer.dispose();
      for (const socket of upstreamSockets) socket.destroy();
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    }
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
