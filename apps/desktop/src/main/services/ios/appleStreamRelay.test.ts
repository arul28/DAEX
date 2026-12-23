import { describe, expect, it, vi } from "vitest";

import {
  APPLE_STREAM_PATH_PREFIX,
  APPLE_STREAM_TICKET_TTL_MS,
  createAppleStreamRelay,
  splitAppleStreamRecords,
  type AppleStreamSource,
  type AppleStreamUpstream,
  type AppleStreamViewerSocket,
} from "./appleStreamRelay";
import { createAppleStreamRelayForService } from "./appleStreamRelayForService";
import {
  APPLE_DUO_INNER_SCREEN_ID,
  type AppleDevicePosture,
} from "../../../shared/types/iosSimulator";
import {
  VIDEO_RECORD_FLAG_KEYFRAME,
  VIDEO_RECORD_HEADER_BYTES,
  VIDEO_RECORD_MAGIC,
  VIDEO_RECORD_TYPE_ACCESS_UNIT,
  VIDEO_RECORD_TYPE_CONFIG,
} from "../../../shared/types/videoRecords";

function record(type: number, payload: Uint8Array, keyframe = false): Uint8Array {
  const bytes = new Uint8Array(VIDEO_RECORD_HEADER_BYTES + payload.byteLength);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, VIDEO_RECORD_MAGIC, false);
  view.setUint8(4, type);
  view.setUint8(5, keyframe ? VIDEO_RECORD_FLAG_KEYFRAME : 0);
  view.setUint32(8, payload.byteLength, false);
  bytes.set(payload, VIDEO_RECORD_HEADER_BYTES);
  return bytes;
}

const configRecord = record(
  VIDEO_RECORD_TYPE_CONFIG,
  new TextEncoder().encode(JSON.stringify({ codec: "avc1.42E01E", width: 393, height: 852, annexB: true })),
);
const keyframeRecord = record(VIDEO_RECORD_TYPE_ACCESS_UNIT, new Uint8Array([1, 2, 3, 4]), true);
const deltaRecord = record(VIDEO_RECORD_TYPE_ACCESS_UNIT, new Uint8Array([9, 9]), false);

function fakeUpstream(): AppleStreamUpstream & { push(chunk: Uint8Array): void; end(error?: Error): void; closed: () => boolean } {
  let data: ((chunk: Uint8Array) => void) | null = null;
  let end: ((error?: Error) => void) | null = null;
  let closed = false;
  return {
    onData: (listener) => {
      data = listener;
    },
    onEnd: (listener) => {
      end = listener;
    },
    close: () => {
      closed = true;
    },
    push: (chunk) => data?.(chunk),
    end: (error) => end?.(error),
    closed: () => closed,
  };
}

function fakeSocket(): AppleStreamViewerSocket & {
  sent: Array<Uint8Array | string>;
  emit(event: "message" | "close" | "error", ...args: unknown[]): void;
  closeCode: number | null;
} {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const sent: Array<Uint8Array | string> = [];
  let closeCode: number | null = null;
  return {
    sent,
    get closeCode() {
      return closeCode;
    },
    send: (data: Uint8Array | string) => {
      sent.push(data);
    },
    close: (code?: number) => {
      closeCode = code ?? 1000;
    },
    on: (event: string, listener: (...args: unknown[]) => void) => {
      const bucket = listeners.get(event) ?? [];
      bucket.push(listener);
      listeners.set(event, bucket);
    },
    emit: (event: string, ...args: unknown[]) => {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    },
  } as never;
}

function harness(overrides: Partial<Parameters<typeof createAppleStreamRelay>[0]> = {}) {
  const upstream = fakeUpstream();
  const openSource = vi.fn(async (): Promise<AppleStreamSource> => ({
    url: "http://127.0.0.1:52341/stream",
    token: "helper-token",
  }));
  const closeSource = vi.fn(async () => {});
  let nowMs = 1_700_000_000_000;
  const relay = createAppleStreamRelay({
    openSource,
    closeSource,
    connect: () => upstream,
    now: () => nowMs,
    ...overrides,
  });
  return {
    relay,
    upstream,
    openSource,
    closeSource,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe("splitAppleStreamRecords", () => {
  it("returns whole records and keeps the partial tail", () => {
    const stream = new Uint8Array(configRecord.byteLength + keyframeRecord.byteLength + 5);
    stream.set(configRecord, 0);
    stream.set(keyframeRecord, configRecord.byteLength);
    stream.set(new Uint8Array(5), configRecord.byteLength + keyframeRecord.byteLength);
    // Feed everything but the last two bytes so the second record is complete
    // and a 3-byte fragment of a third is left over.
    const { records, rest } = splitAppleStreamRecords(stream.subarray(0, stream.byteLength - 2));
    expect(records).toHaveLength(2);
    expect(records[0]?.type).toBe(VIDEO_RECORD_TYPE_CONFIG);
    expect(records[1]?.keyframe).toBe(true);
    expect(rest.byteLength).toBe(3);
  });

  it("refuses a stream that is not framed as expected", () => {
    expect(() => splitAppleStreamRecords(new Uint8Array(VIDEO_RECORD_HEADER_BYTES)))
      .toThrow(/not framed as expected/);
  });
});

describe("createAppleStreamRelay tickets", () => {
  it("issues a single-use ticket carrying the path, token, and geometry", () => {
    const { relay } = harness();
    const ticket = relay.issue({ laneId: "lane-a", codec: "avc1.42E01E", width: 393, height: 852 });
    expect(ticket.path.startsWith(APPLE_STREAM_PATH_PREFIX)).toBe(true);
    expect(ticket.token).toHaveLength(43);
    expect(ticket.codec).toBe("avc1.42E01E");
    expect(ticket.width).toBe(393);
    expect(relay.ticketFromUrl(`${ticket.path}?token=x`)).toBe(ticket.ticket);
    expect(relay.ticketFromUrl("/other/path")).toBeNull();
  });

  it("builds an absolute url when the host knows its own origin", () => {
    const { relay } = harness({ publicOrigin: () => "ws://10.0.0.4:8787/" });
    const ticket = relay.issue({ laneId: "lane-a" });
    expect(ticket.url).toBe(`ws://10.0.0.4:8787${ticket.path}?token=${ticket.token}`);
  });

  it("refuses an expired ticket and closes the socket", async () => {
    const { relay, advance } = harness();
    const ticket = relay.issue({ laneId: "lane-a" });
    advance(APPLE_STREAM_TICKET_TTL_MS + 1);
    const socket = fakeSocket();
    await expect(relay.attach(socket, { ticket: ticket.ticket, token: ticket.token })).resolves.toBe(false);
    expect(socket.closeCode).toBe(4401);
  });

  it("refuses a wrong token and cannot be replayed once used", async () => {
    const { relay } = harness();
    const ticket = relay.issue({ laneId: "lane-a" });
    const wrong = fakeSocket();
    await expect(relay.attach(wrong, { ticket: ticket.ticket, token: "nope" })).resolves.toBe(false);

    const first = fakeSocket();
    await expect(relay.attach(first, { ticket: ticket.ticket, token: ticket.token })).resolves.toBe(true);
    const replay = fakeSocket();
    await expect(relay.attach(replay, { ticket: ticket.ticket, token: ticket.token })).resolves.toBe(false);
    expect(replay.closeCode).toBe(4401);
  });
});

describe("createAppleStreamRelay forwarding", () => {
  it("passes records through unchanged, one frame per record", async () => {
    const { relay, upstream } = harness();
    const ticket = relay.issue({ laneId: "lane-a" });
    const socket = fakeSocket();
    await relay.attach(socket, { ticket: ticket.ticket, token: ticket.token });

    // Split across chunk boundaries the way a real body does.
    const joined = new Uint8Array(configRecord.byteLength + keyframeRecord.byteLength);
    joined.set(configRecord, 0);
    joined.set(keyframeRecord, configRecord.byteLength);
    upstream.push(joined.subarray(0, configRecord.byteLength + 3));
    upstream.push(joined.subarray(configRecord.byteLength + 3));

    expect(socket.sent).toHaveLength(2);
    expect(Buffer.from(socket.sent[0]!)).toEqual(Buffer.from(configRecord));
    expect(Buffer.from(socket.sent[1]!)).toEqual(Buffer.from(keyframeRecord));
  });

  it("primes a late joiner with the cached start, then holds deltas until a fresh keyframe", async () => {
    // A fresh upstream per connect: the second one is the keyframe probe.
    const upstreams: Array<ReturnType<typeof fakeUpstream>> = [];
    const { relay } = harness({
      connect: () => {
        const next = fakeUpstream();
        upstreams.push(next);
        return next;
      },
    });
    const first = relay.issue({ laneId: "lane-a" });
    const firstSocket = fakeSocket();
    await relay.attach(firstSocket, { ticket: first.ticket, token: first.token });
    const upstream = upstreams[0]!;
    upstream.push(configRecord);
    upstream.push(keyframeRecord);
    upstream.push(deltaRecord);

    const second = relay.issue({ laneId: "lane-a" });
    const secondSocket = fakeSocket();
    await relay.attach(secondSocket, { ticket: second.ticket, token: second.token });
    expect(secondSocket.sent.map((bytes) => Buffer.from(bytes))).toEqual([
      Buffer.from(configRecord),
      Buffer.from(keyframeRecord),
    ]);
    // The deltas after the cached keyframe reference frames this viewer never
    // saw: it waits, and the relay asks the helper for a keyframe.
    expect(upstreams).toHaveLength(2);
    upstream.push(deltaRecord);
    expect(secondSocket.sent).toHaveLength(2);
    upstream.push(keyframeRecord);
    upstream.push(deltaRecord);
    expect(secondSocket.sent.slice(2).map((bytes) => Buffer.from(bytes))).toEqual([
      Buffer.from(keyframeRecord),
      Buffer.from(deltaRecord),
    ]);
    // The viewer that was there all along never stopped.
    expect(firstSocket.sent).toHaveLength(6);
  });

  it("paces a viewer that acks: skips deltas when it falls behind, lowers the cap, resumes on a keyframe", async () => {
    const upstreams: Array<ReturnType<typeof fakeUpstream>> = [];
    const applyBitrateCap = vi.fn(async () => {});
    const { relay, advance } = harness({
      connect: () => {
        const next = fakeUpstream();
        upstreams.push(next);
        return next;
      },
      bitrateCapKbps: () => 2_500,
      applyBitrateCap,
    });
    const ticket = relay.issue({ laneId: "lane-a" });
    const socket = fakeSocket();
    await relay.attach(socket, { ticket: ticket.ticket, token: ticket.token });
    const upstream = upstreams[0]!;
    const records = () => socket.sent.filter((data): data is Uint8Array => typeof data !== "string");
    const ack = (n: number) => socket.emit("message", JSON.stringify({ t: "ack", n }), false);

    upstream.push(configRecord);
    upstream.push(keyframeRecord);
    advance(40);
    ack(2);
    upstream.push(deltaRecord);
    expect(records()).toHaveLength(3);

    // No ack for 400 ms on a 40 ms link: the viewer is behind, so deltas stop
    // and the lane's cap comes down.
    advance(400);
    upstream.push(deltaRecord);
    upstream.push(deltaRecord);
    expect(records()).toHaveLength(3);
    expect(applyBitrateCap).toHaveBeenCalledWith({ laneId: "lane-a", bitrateKbps: 1_500 });

    // Caught up: a keyframe is asked for, deltas still wait for it.
    ack(3);
    expect(upstreams).toHaveLength(2);
    upstream.push(deltaRecord);
    expect(records()).toHaveLength(3);
    upstream.push(keyframeRecord);
    upstream.push(deltaRecord);
    expect(records().slice(3).map((bytes) => Buffer.from(bytes))).toEqual([
      Buffer.from(keyframeRecord),
      Buffer.from(deltaRecord),
    ]);
  });

  it("converges bitrate directly to measured weak-link throughput on recovery and holds raise while another viewer skips", async () => {
    const applyBitrateCap = vi.fn(async (_args: { laneId: string; bitrateKbps: number }) => {});
    const { relay, upstream, advance } = harness({
      bitrateCapKbps: () => 2_500,
      applyBitrateCap,
    });
    const slowTicket = relay.issue({ laneId: "lane-a" });
    const slowSocket = fakeSocket();
    await relay.attach(slowSocket, { ticket: slowTicket.ticket, token: slowTicket.token });
    const fastTicket = relay.issue({ laneId: "lane-a" });
    const fastSocket = fakeSocket();
    await relay.attach(fastSocket, { ticket: fastTicket.ticket, token: fastTicket.token });

    const ack = (socket: ReturnType<typeof fakeSocket>, n: number) =>
      socket.emit("message", JSON.stringify({ t: "ack", n }), false);

    // Send config + a 40 KB keyframe + a delta to establish a saturated backlog.
    const bigKeyframe = record(VIDEO_RECORD_TYPE_ACCESS_UNIT, new Uint8Array(40_000), true);
    const bigDelta = record(VIDEO_RECORD_TYPE_ACCESS_UNIT, new Uint8Array(10_000), false);
    upstream.push(configRecord);
    upstream.push(bigKeyframe);
    upstream.push(bigDelta);

    // Fast viewer acks everything in 20 ms.
    advance(20);
    ack(fastSocket, 3);
    // Slow viewer acks config at 200 ms (anchoring the busy delivery window while
    // the 40 KB keyframe and 10 KB delta remain queued behind it).
    advance(180);
    ack(slowSocket, 1);

    // At 600 ms total (+400 ms), slow viewer exceeds lag budget -> first stall.
    advance(400);
    upstream.push(deltaRecord);
    ack(fastSocket, 4);
    expect(applyBitrateCap).toHaveBeenLastCalledWith({ laneId: "lane-a", bitrateKbps: 1_500 });

    // Slow viewer finishes receiving the 50 KB queued burst 1,000 ms after the
    // config ack (~400 kbps link). Recovery aligns the cap directly below 400 kbps
    // (~260 kbps) once the serialized 1,500 cap settles instead of stepping 1500 -> 900 -> 540 -> 400.
    advance(600);
    ack(slowSocket, 3);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const lastCall = applyBitrateCap.mock.calls.at(-1)?.[0];
    expect(lastCall?.bitrateKbps).toBeGreaterThanOrEqual(200);
    expect(lastCall?.bitrateKbps).toBeLessThan(400);

    // While slowViewer is STILL skipping (no keyframe resumed it yet), advance past
    // the 15 s quiet window and ack on fastViewer: the lane's cap must NOT raise.
    const callsBeforeQuiet = applyBitrateCap.mock.calls.length;
    advance(20_000);
    upstream.push(deltaRecord);
    ack(fastSocket, 5);
    expect(applyBitrateCap).toHaveBeenCalledTimes(callsBeforeQuiet);
  });

  it("recovers via keyframe probe when applyBitrateCap is absent and expires stale throughput estimates", async () => {
    // 1. Without `applyBitrateCap`, recovery MUST still open a keyframe probe
    //    even if `bitrateCapKbps` is configured (no stranded skipping viewer).
    const upstreams: Array<ReturnType<typeof fakeUpstream>> = [];
    const { relay, advance } = harness({
      connect: () => {
        const next = fakeUpstream();
        upstreams.push(next);
        return next;
      },
      bitrateCapKbps: () => 2_500,
      applyBitrateCap: undefined,
    });
    const ticket = relay.issue({ laneId: "lane-a" });
    const socket = fakeSocket();
    await relay.attach(socket, { ticket: ticket.ticket, token: ticket.token });
    const upstream = upstreams[0]!;
    const ack = (n: number) => socket.emit("message", JSON.stringify({ t: "ack", n }), false);

    const bigKeyframe = record(VIDEO_RECORD_TYPE_ACCESS_UNIT, new Uint8Array(40_000), true);
    const bigDelta = record(VIDEO_RECORD_TYPE_ACCESS_UNIT, new Uint8Array(10_000), false);
    upstream.push(configRecord);
    upstream.push(bigKeyframe);
    upstream.push(bigDelta);
    advance(200);
    ack(1);
    advance(400);
    upstream.push(deltaRecord); // stalls
    advance(600);
    ack(3); // drains backlog with ~400 kbps measured throughput
    expect(upstreams.length).toBeGreaterThanOrEqual(2);

    // 2. With `applyBitrateCap` wired, a throughput sample older than 10 s must
    //    expire rather than dragging down a later transient stall on recovery.
    const applyBitrateCap = vi.fn(async () => {});
    const second = harness({
      bitrateCapKbps: () => 2_500,
      applyBitrateCap,
    });
    const t2 = second.relay.issue({ laneId: "lane-b" });
    const s2 = fakeSocket();
    await second.relay.attach(s2, { ticket: t2.ticket, token: t2.token });
    const ack2 = (n: number) => s2.emit("message", JSON.stringify({ t: "ack", n }), false);

    second.upstream.push(configRecord);
    second.upstream.push(bigKeyframe);
    second.upstream.push(bigDelta);
    second.advance(50);
    ack2(1);
    second.advance(1_000);
    ack2(3); // records ~400 kbps estimate at t=1050

    // Advance 12 s (past 10 s expiry) on a healthy link, then hit a brief stall:
    // cap should step down only by the default 0.6x factor (1,500), NOT slam to ~260 kbps.
    second.advance(12_000);
    second.upstream.push(deltaRecord);
    second.advance(400);
    second.upstream.push(deltaRecord);
    expect(applyBitrateCap).toHaveBeenLastCalledWith({ laneId: "lane-b", bitrateKbps: 1_500 });

    // 3. When a stale high throughput sample (> 10 s old) expires, a fresh slow
    //    sample must replace it rather than smoothing 0.6 * old + 0.4 * new.
    const staleCaps: number[] = [];
    const stale = harness({
      bitrateCapKbps: () => 2_500,
      applyBitrateCap: async ({ bitrateKbps }) => { staleCaps.push(bitrateKbps); },
    });
    const t3 = stale.relay.issue({ laneId: "lane-c" });
    const s3 = fakeSocket();
    await stale.relay.attach(s3, { ticket: t3.ticket, token: t3.token });
    const ack3 = (n: number) => s3.emit("message", JSON.stringify({ t: "ack", n }), false);

    // Establish 20 ms RTT, then record a queued ~8,000 kbps sample (200 KB / 200 ms).
    stale.upstream.push(configRecord);   // seq 1
    stale.upstream.push(keyframeRecord); // seq 2
    stale.advance(20);
    ack3(2);
    const fastBurst = record(VIDEO_RECORD_TYPE_ACCESS_UNIT, new Uint8Array(200_000), false);
    stale.upstream.push(deltaRecord); // seq 3
    stale.upstream.push(fastBurst);   // seq 4
    stale.advance(20);
    ack3(3); // anchors busy window while fastBurst is in flight
    stale.advance(200);
    ack3(4); // RTT 220 ms (queueDelay 200 ms >= 40 ms) -> records ~8,000 kbps

    // Expire the 8,000 kbps sample (> 10 s), then stall and drain a ~400 kbps burst.
    stale.advance(12_000);
    const slowBurst = record(VIDEO_RECORD_TYPE_ACCESS_UNIT, new Uint8Array(30_000), false);
    stale.upstream.push(deltaRecord); // seq 5
    stale.upstream.push(slowBurst);   // seq 6
    stale.advance(20);
    ack3(5);
    stale.advance(400);
    stale.upstream.push(deltaRecord); // stalls -> 1,500
    stale.advance(200);
    ack3(6); // 30 KB / 600 ms ~= 400 kbps -> target ~260 kbps (NOT blended to ~5,000)
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(staleCaps.at(-1)).toBeLessThan(400);
    stale.relay.dispose();
  });

  it("ignores unqueued high-RTT source spacing for saturation and keeps keyframe recovery on failed or no-op caps", async () => {
    // 1. Healthy 100 ms RTT link sending 4 KB every 33 ms (~960 kbps source rate)
    //    always has ~3 unacked frames in flight without queueing. A brief ACK
    //    pause must fall back to 1,500 kbps (0.6x), NOT slam to ~624 kbps.
    const capCalls: number[] = [];
    const healthy = harness({
      bitrateCapKbps: () => 2_500,
      applyBitrateCap: async ({ bitrateKbps }) => { capCalls.push(bitrateKbps); },
    });
    const t1 = healthy.relay.issue({ laneId: "lane-rtt" });
    const s1 = fakeSocket();
    await healthy.relay.attach(s1, { ticket: t1.ticket, token: t1.token });
    const ack1 = (n: number) => s1.emit("message", JSON.stringify({ t: "ack", n }), false);
    const frame4k = record(VIDEO_RECORD_TYPE_ACCESS_UNIT, new Uint8Array(4_000), false);

    // Send 10 frames 33 ms apart; ACKs are processed on the first tick after 100 ms.
    const sentSeqs: Array<{ seq: number; ackAt: number }> = [];
    let clock = 0;
    let seq = 0;
    healthy.upstream.push(configRecord);
    seq += 1;
    sentSeqs.push({ seq, ackAt: clock + 100 });
    for (let i = 0; i < 10; i += 1) {
      healthy.upstream.push(i === 0 ? keyframeRecord : frame4k);
      seq += 1;
      sentSeqs.push({ seq, ackAt: clock + 100 });
      healthy.advance(33);
      clock += 33;
      while (sentSeqs.length > 0 && sentSeqs[0]!.ackAt <= clock) {
        ack1(sentSeqs.shift()!.seq);
      }
    }
    // Brief ACK pause (> 250 ms lag) -> must take the 1,500 kbps fallback.
    healthy.advance(400);
    healthy.upstream.push(frame4k);
    expect(capCalls).toEqual([1_500]);

    healthy.relay.dispose();

    // 2. Failed upward raise leaves confirmed cap at 1,500 so recovery with
    //    target 1,500 immediately probes; and a no-op cap (async or sync) that
    //    resolves without an IDR falls back to a keyframe probe at the exact
    //    1,000 ms cooldown boundary on an idle screen.
    const flushAsync = () => new Promise<void>((resolve) => setImmediate(resolve));
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(1_700_000_000_000);
    try {
      const upstreams: Array<ReturnType<typeof fakeUpstream>> = [];
      let failNext = false;
      const recordedCaps: number[] = [];
      const applyBitrateCap = async ({ bitrateKbps }: { laneId: string; bitrateKbps: number }) => {
        recordedCaps.push(bitrateKbps);
        if (failNext) {
          failNext = false;
          throw new Error("helper rejected cap");
        }
      };
      const rec = harness({
        now: () => Date.now(),
        connect: () => {
          const next = fakeUpstream();
          upstreams.push(next);
          return next;
        },
        bitrateCapKbps: () => 2_500,
        applyBitrateCap,
      });
      const t2 = rec.relay.issue({ laneId: "lane-rec" });
      const s2 = fakeSocket();
      await rec.relay.attach(s2, { ticket: t2.ticket, token: t2.token });
      const upstream = upstreams[0]!;
      const ack2 = (n: number) => s2.emit("message", JSON.stringify({ t: "ack", n }), false);

      // Establish 20 ms RTT, stall to drop confirmed cap to 1,500, resume on IDR.
      upstream.push(configRecord);   // seq 1
      upstream.push(keyframeRecord); // seq 2
      vi.advanceTimersByTime(20);
      ack2(2);
      upstream.push(deltaRecord);    // seq 3 (in flight)
      vi.advanceTimersByTime(350);
      upstream.push(deltaRecord);    // lag 330 ms > 250 ms -> stalls -> requests 1,500
      await flushAsync();
      expect(recordedCaps.at(-1)).toBe(1_500);
      ack2(3);                       // catches up -> opens keyframe probe upstreams[1]
      upstreams.at(-1)!.push(new Uint8Array([1])); // complete probe so later probes can open
      upstream.push(keyframeRecord); // seq 4 -> resumes at confirmed 1,500
      vi.advanceTimersByTime(20);
      ack2(4);

      // After 16 s quiet, upward raise to 1,875 rejects -> confirmed cap stays 1,500.
      failNext = true;
      vi.advanceTimersByTime(16_000);
      upstream.push(deltaRecord);    // seq 5
      vi.advanceTimersByTime(20);
      ack2(5); // triggers raise to 1,875, which rejects
      await flushAsync();
      expect(recordedCaps.at(-1)).toBe(1_875);

      // Now stall with a genuinely queued ~2,308 kbps burst over 508 ms (target = 1,500):
      // because confirmed cap is still 1,500, recovery opens a keyframe probe immediately.
      const probesBefore = upstreams.length;
      const burst = record(VIDEO_RECORD_TYPE_ACCESS_UNIT, new Uint8Array(146_500), false);
      upstream.push(deltaRecord); // seq 6
      upstream.push(burst);       // seq 7
      vi.advanceTimersByTime(20);
      ack2(6);                    // anchors window while burst is in flight
      vi.advanceTimersByTime(300);
      upstream.push(deltaRecord); // stalls
      vi.advanceTimersByTime(208); // ~146.5 KB / 508 ms ~= 2,307 kbps, queueDelay > 40 ms
      ack2(7);                    // catches up -> wantsKeyframe -> probes immediately (T0)
      expect(upstreams.length).toBe(probesBefore + 1);
      upstreams.at(-1)!.push(new Uint8Array([1])); // complete probe

      // Resume, then trigger a lower cap based on the smoothed estimate.
      // The encoder takes the cap without an IDR on the now-idle screen, so
      // the probe opens after the 100 ms this source gets to send one.
      upstream.push(keyframeRecord); // seq 8
      vi.advanceTimersByTime(20);    // T0 + 20
      ack2(8);
      const probesBeforeNoOp = upstreams.length;
      const slowBurst = record(VIDEO_RECORD_TYPE_ACCESS_UNIT, new Uint8Array(30_000), false);
      upstream.push(deltaRecord); // seq 9
      upstream.push(slowBurst);   // seq 10
      vi.advanceTimersByTime(20); // T0 + 40
      ack2(9);
      vi.advanceTimersByTime(400); // T0 + 440
      upstream.push(deltaRecord);  // stalls
      vi.advanceTimersByTime(200); // T0 + 640: 30 KB / 600 ms = 400 kbps
      ack2(10);                    // adaptToThroughput requests a lower cap
      await flushAsync();
      expect(upstreams.length).toBe(probesBeforeNoOp);
      expect(recordedCaps.at(-1)).toBeLessThan(1_500);
      vi.advanceTimersByTime(99);
      expect(upstreams.length).toBe(probesBeforeNoOp);
      vi.advanceTimersByTime(1);   // No frames and no ACKs: the timer alone asks.
      expect(upstreams.length).toBe(probesBeforeNoOp + 1);
      rec.relay.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("serializes cap RPCs (including queued restore and forget) and arms recovery fallback before RPC settles", async () => {
    const flushAsync = () => new Promise<void>((resolve) => setImmediate(resolve));
    const deferred = () => {
      let resolve!: (value?: unknown) => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<unknown>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(1_700_000_000_000);
    try {
      // 1. Overlapping stall cap (1,500) + recovery cap (260):
      //    - 260 queues behind 1,500 instead of racing concurrently.
      //    - Recovery fallback probes after 100 ms even while 1,500 is still pending.
      //    - When 1,500 confirms and queued 260 subsequently fails, confirmed cap stays 1,500.
      const upstreams: Array<ReturnType<typeof fakeUpstream>> = [];
      const capLog: Array<{ kbps: number; gate: ReturnType<typeof deferred> }> = [];
      const h1 = harness({
        now: () => Date.now(),
        connect: () => {
          const next = fakeUpstream();
          upstreams.push(next);
          return next;
        },
        bitrateCapKbps: () => 2_500,
        applyBitrateCap: ({ bitrateKbps }) => {
          const gate = deferred();
          capLog.push({ kbps: bitrateKbps, gate });
          return gate.promise;
        },
      });
      const t1 = h1.relay.issue({ laneId: "lane-ser" });
      const s1 = fakeSocket();
      await h1.relay.attach(s1, { ticket: t1.ticket, token: t1.token });
      const u1 = upstreams[0]!;
      const ack1 = (n: number) => s1.emit("message", JSON.stringify({ t: "ack", n }), false);

      u1.push(configRecord);   // seq 1
      u1.push(keyframeRecord); // seq 2
      vi.advanceTimersByTime(20);
      ack1(2);

      const slowBurst = record(VIDEO_RECORD_TYPE_ACCESS_UNIT, new Uint8Array(30_000), false);
      u1.push(deltaRecord); // seq 3
      u1.push(slowBurst);   // seq 4
      vi.advanceTimersByTime(20);
      ack1(3);
      vi.advanceTimersByTime(400);
      u1.push(deltaRecord); // stalls -> sends 1,500 (still in flight!)
      expect(capLog.map((c) => c.kbps)).toEqual([1_500]);

      const probesBeforeHang = upstreams.length;
      vi.advanceTimersByTime(200); // 30 KB / 600 ms = 400 kbps -> target 260
      ack1(4);                     // queues 260 behind in-flight 1,500; arms 100 ms fallback
      expect(capLog.map((c) => c.kbps)).toEqual([1_500]);

      // Even though 1,500 RPC has NOT settled yet, the 100 ms fallback fires a probe.
      vi.advanceTimersByTime(99);
      expect(upstreams.length).toBe(probesBeforeHang);
      vi.advanceTimersByTime(1);
      expect(upstreams.length).toBe(probesBeforeHang + 1);
      upstreams.at(-1)!.push(new Uint8Array([1]));

      // Now 1,500 succeeds -> queued 260 dispatches sequentially; 260 fails -> 1,500 stays confirmed.
      capLog[0]!.gate.resolve();
      await flushAsync();
      expect(capLog.map((c) => c.kbps)).toEqual([1_500, 260]);

      capLog[1]!.gate.reject(new Error("helper rejected 260"));
      await flushAsync();
      u1.push(keyframeRecord); // seq 5 -> resume
      vi.advanceTimersByTime(2_100);
      s1.sent.length = 0;
      ack1(5);
      const statsMsg = s1.sent
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => JSON.parse(entry) as { t: string; bitrateKbps?: number })
        .find((entry) => entry.t === "stats");
      expect(statsMsg?.bitrateKbps).toBe(1_500);

      // An observed IDR cancels a pending recovery fallback timer before it fires.
      // Advance past the 10 s throughput expiry so the stall takes 0.6x (900)
      // and recovery triggers a fresh adaptToThroughput (260) with a 100 ms fallback.
      vi.advanceTimersByTime(12_000);
      const probesBeforeIdr = upstreams.length;
      u1.push(deltaRecord); // seq 6
      u1.push(slowBurst);   // seq 7
      vi.advanceTimersByTime(20);
      ack1(6);
      vi.advanceTimersByTime(400);
      u1.push(deltaRecord); // stalls -> sends 900 (pending)
      vi.advanceTimersByTime(200);
      ack1(7);              // adaptToThroughput queues 260 and arms 100 ms fallback
      vi.advanceTimersByTime(50);
      u1.push(keyframeRecord); // IDR arrives before 100 ms -> cancels fallback
      vi.advanceTimersByTime(100);
      expect(upstreams.length).toBe(probesBeforeIdr);
      h1.relay.dispose();

      // 2. Queued restore waits for in-flight lower cap; skips rebuild if lower cap fails;
      //    upstream close (`forget`) drops any queued target.
      const restoreLog: Array<{ kbps: number; gate: ReturnType<typeof deferred> }> = [];
      const restoreUpstreams: Array<ReturnType<typeof fakeUpstream>> = [];
      const h2 = harness({
        now: () => Date.now(),
        connect: () => {
          const next = fakeUpstream();
          restoreUpstreams.push(next);
          return next;
        },
        bitrateCapKbps: () => 2_500,
        applyBitrateCap: ({ bitrateKbps }) => {
          const gate = deferred();
          restoreLog.push({ kbps: bitrateKbps, gate });
          return gate.promise;
        },
      });
      const tp = h2.relay.issue({ laneId: "lane-restore" });
      const tu = h2.relay.issue({ laneId: "lane-restore" });
      const paced = fakeSocket();
      const unpaced = fakeSocket();
      await h2.relay.attach(paced, { ticket: tp.ticket, token: tp.token });
      await h2.relay.attach(unpaced, { ticket: tu.ticket, token: tu.token });
      const u2 = restoreUpstreams[0]!;
      const ackP = (n: number) => paced.emit("message", JSON.stringify({ t: "ack", n }), false);

      u2.push(configRecord);   // seq 1
      u2.push(keyframeRecord); // seq 2
      vi.advanceTimersByTime(20);
      ackP(2);
      u2.push(deltaRecord);    // seq 3
      vi.advanceTimersByTime(350);
      u2.push(deltaRecord);    // stalls -> sends 1,500 (still in flight)
      expect(restoreLog.map((c) => c.kbps)).toEqual([1_500]);

      // Paced viewer leaves while 1,500 is in flight -> restore queues behind 1,500.
      paced.emit("close");
      expect(restoreLog.map((c) => c.kbps)).toEqual([1_500]);

      // Once 1,500 confirms, restore dispatches 2,500 sequentially.
      restoreLog[0]!.gate.resolve();
      await flushAsync();
      expect(restoreLog.map((c) => c.kbps)).toEqual([1_500, 2_500]);
      restoreLog[1]!.gate.resolve();
      await flushAsync();

      // If an in-flight lower cap fails while restore is queued, no redundant 2,500 is sent.
      const tp2 = h2.relay.issue({ laneId: "lane-restore" });
      const paced2 = fakeSocket();
      await h2.relay.attach(paced2, { ticket: tp2.ticket, token: tp2.token });
      const ackP2 = (n: number) => paced2.emit("message", JSON.stringify({ t: "ack", n }), false);
      vi.advanceTimersByTime(5_000);
      u2.push(keyframeRecord); // clears awaitingKeyframe (seq 3 on paced2)
      vi.advanceTimersByTime(20);
      ackP2(3);
      u2.push(deltaRecord); // seq 4
      vi.advanceTimersByTime(350);
      u2.push(deltaRecord); // stalls -> sends 1,500
      expect(restoreLog.map((c) => c.kbps)).toEqual([1_500, 2_500, 1_500]);
      paced2.emit("close"); // queues restore
      restoreLog[2]!.gate.reject(new Error("helper rejected 1500"));
      await flushAsync();
      expect(restoreLog.map((c) => c.kbps)).toEqual([1_500, 2_500, 1_500]);

      // Upstream end (`forget`) drops any queued request when old RPC settles later.
      const tp3 = h2.relay.issue({ laneId: "lane-restore" });
      const paced3 = fakeSocket();
      await h2.relay.attach(paced3, { ticket: tp3.ticket, token: tp3.token });
      const ackP3 = (n: number) => paced3.emit("message", JSON.stringify({ t: "ack", n }), false);
      vi.advanceTimersByTime(5_000);
      u2.push(keyframeRecord); // clears awaitingKeyframe (seq 3 on paced3)
      vi.advanceTimersByTime(20);
      ackP3(3);
      u2.push(deltaRecord); // seq 4
      vi.advanceTimersByTime(350);
      u2.push(deltaRecord); // sends 1,500
      expect(restoreLog.map((c) => c.kbps)).toEqual([1_500, 2_500, 1_500, 1_500]);
      paced3.emit("close"); // queues restore
      u2.end(new Error("helper restarted")); // calls closeUpstream -> bitrate.forget()
      restoreLog[3]!.gate.resolve();
      await flushAsync();
      expect(restoreLog.map((c) => c.kbps)).toEqual([1_500, 2_500, 1_500, 1_500]);
      h2.relay.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconciles superseded service caps instead of confirming stale requests (including void Android replies)", async () => {
    const flushAsync = () => new Promise<void>((resolve) => setImmediate(resolve));
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(1_700_000_000_000);
    try {
      // 1. Real simulator service shape: { running: true, bitrateKbps }.
      //    When a concurrent startStream supersedes 260 kbps with 1,500 kbps,
      //    capLiveStream returns { running: true, bitrateKbps: 1500 }.
      //    Pacing must reconcile to 1,500 (not confirm 260).
      let serviceBitrate: number | null = 2_500;
      const requestedCaps: number[] = [];
      const upstreams: Array<ReturnType<typeof fakeUpstream>> = [];
      const relay = createAppleStreamRelayForService({
        remoteBitrateKbpsCap: () => 2_500,
        connect: () => {
          const next = fakeUpstream();
          upstreams.push(next);
          return next;
        },
        service: {
          getStreamStatus: () => ({ running: true, bitrateKbps: serviceBitrate }),
          startStream: async () => ({
            transport: { url: "http://127.0.0.1:52341/stream", token: "helper-token" },
          }),
          stopStream: async () => {},
          capLiveStream: async ({ bitrateKbps }) => {
            requestedCaps.push(bitrateKbps);
            if (bitrateKbps < 1_000) {
              // Superseded by a newer startStream at 1,500 kbps.
              serviceBitrate = 1_500;
              return { running: true, bitrateKbps: 1_500 };
            }
            serviceBitrate = bitrateKbps;
            return { running: true, bitrateKbps };
          },
        },
      });
      const t1 = relay.issue({ laneId: "lane-sup" });
      const s1 = fakeSocket();
      await relay.attach(s1, { ticket: t1.ticket, token: t1.token });
      const u1 = upstreams[0]!;
      const ack1 = (n: number) => s1.emit("message", JSON.stringify({ t: "ack", n }), false);

      u1.push(configRecord);   // seq 1
      u1.push(keyframeRecord); // seq 2
      vi.advanceTimersByTime(20);
      ack1(2);

      // Stall -> 1,500 applied; then drain slow burst (~400 kbps) -> requests 260,
      // which the service supersedes with 1,500.
      const slowBurst = record(VIDEO_RECORD_TYPE_ACCESS_UNIT, new Uint8Array(30_000), false);
      u1.push(deltaRecord); // seq 3
      u1.push(slowBurst);   // seq 4
      vi.advanceTimersByTime(20);
      ack1(3);
      vi.advanceTimersByTime(400);
      u1.push(deltaRecord); // stalls -> applies 1,500
      await flushAsync();
      vi.advanceTimersByTime(200);
      ack1(4);              // requests ~260 -> service returns superseded { running: true, bitrateKbps: 1500 }
      await flushAsync();
      expect(requestedCaps.length).toBe(2);
      expect(requestedCaps[1]).toBeLessThan(400);

      u1.push(keyframeRecord); // seq 5 -> resume
      vi.advanceTimersByTime(2_100);
      s1.sent.length = 0;
      ack1(5);
      const statsMsg = s1.sent
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => JSON.parse(entry) as { t: string; bitrateKbps?: number })
        .find((entry) => entry.t === "stats");
      expect(statsMsg?.bitrateKbps).toBe(1_500);
      relay.dispose();

      // 2. Object reply without a reported bitrateKbps is treated as noop (not confirmed).
      const opaqueUpstreams: Array<ReturnType<typeof fakeUpstream>> = [];
      const opaqueRelay = createAppleStreamRelayForService({
        remoteBitrateKbpsCap: () => 2_500,
        connect: () => {
          const next = fakeUpstream();
          opaqueUpstreams.push(next);
          return next;
        },
        service: {
          getStreamStatus: () => ({ running: true }),
          startStream: async () => ({
            transport: { url: "http://127.0.0.1:52343/stream", token: "opaque-token" },
          }),
          stopStream: async () => {},
          capLiveStream: async () => ({ running: true }),
        },
      });
      const to = opaqueRelay.issue({ laneId: "lane-opaque" });
      const so = fakeSocket();
      await opaqueRelay.attach(so, { ticket: to.ticket, token: to.token });
      const uo = opaqueUpstreams[0]!;
      const ackO = (n: number) => so.emit("message", JSON.stringify({ t: "ack", n }), false);
      uo.push(configRecord);
      uo.push(keyframeRecord);
      vi.advanceTimersByTime(20);
      ackO(2);
      uo.push(deltaRecord); // seq 3
      vi.advanceTimersByTime(350);
      uo.push(deltaRecord); // stalls -> requests 1,500 -> { running: true } without bitrateKbps = noop
      await flushAsync();
      ackO(3);
      uo.push(keyframeRecord); // seq 4
      vi.advanceTimersByTime(2_100);
      so.sent.length = 0;
      ackO(4);
      const opaqueStats = so.sent
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => JSON.parse(entry) as { t: string; bitrateKbps?: number })
        .find((entry) => entry.t === "stats");
      expect(opaqueStats?.bitrateKbps).toBe(2_500);
      opaqueRelay.dispose();

      // 3. Android provider shape: capLiveStream returns undefined (void) on success.
      const androidUpstreams: Array<ReturnType<typeof fakeUpstream>> = [];
      const androidRelay = createAppleStreamRelayForService({
        remoteBitrateKbpsCap: () => 2_500,
        connect: () => {
          const next = fakeUpstream();
          androidUpstreams.push(next);
          return next;
        },
        service: {
          getStreamStatus: () => ({ running: true }),
          startStream: async () => ({
            transport: { url: "http://127.0.0.1:52342/stream", token: "android-token" },
          }),
          stopStream: async () => {},
          capLiveStream: async () => {},
        },
      });
      const ta = androidRelay.issue({ laneId: "lane-and" });
      const sa = fakeSocket();
      await androidRelay.attach(sa, { ticket: ta.ticket, token: ta.token });
      const ua = androidUpstreams[0]!;
      const ackA = (n: number) => sa.emit("message", JSON.stringify({ t: "ack", n }), false);
      ua.push(configRecord);
      ua.push(keyframeRecord);
      vi.advanceTimersByTime(20);
      ackA(2);
      ua.push(deltaRecord); // seq 3
      vi.advanceTimersByTime(350);
      ua.push(deltaRecord); // stalls -> requests 1,500 -> void resolves as applied
      await flushAsync();
      ackA(3); // catch up
      ua.push(keyframeRecord); // seq 4 -> resumes
      vi.advanceTimersByTime(2_100);
      sa.sent.length = 0;
      ackA(4);
      const androidStats = sa.sent
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => JSON.parse(entry) as { t: string; bitrateKbps?: number })
        .find((entry) => entry.t === "stats");
      expect(androidStats?.bitrateKbps).toBe(1_500);
      androidRelay.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps keyframe recovery pending across failed or timed-out probes with bounded backoff and cancels on IDR or viewer leave", async () => {
    const flushAsync = () => new Promise<void>((resolve) => setImmediate(resolve));
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(1_700_000_000_000);
    try {
      const upstreams: Array<ReturnType<typeof fakeUpstream>> = [];
      let resolveCap!: () => void;
      const h = harness({
        now: () => Date.now(),
        connect: () => {
          const next = fakeUpstream();
          upstreams.push(next);
          return next;
        },
        bitrateCapKbps: () => 2_500,
        applyBitrateCap: () => new Promise<void>((resolve) => { resolveCap = resolve; }),
      });

      // Viewer 1 attaches and establishes 20 ms RTT.
      const t1 = h.relay.issue({ laneId: "lane-persist" });
      const s1 = fakeSocket();
      await h.relay.attach(s1, { ticket: t1.ticket, token: t1.token });
      const u = upstreams[0]!;
      const ack1 = (n: number) => s1.emit("message", JSON.stringify({ t: "ack", n }), false);

      u.push(configRecord);   // seq 1
      u.push(keyframeRecord); // seq 2
      vi.advanceTimersByTime(20);
      ack1(2);

      // Viewer 1 stalls (requesting 1,500), then Viewer 2 joins and opens probe #1.
      const slowBurst = record(VIDEO_RECORD_TYPE_ACCESS_UNIT, new Uint8Array(30_000), false);
      u.push(deltaRecord); // seq 3
      u.push(slowBurst);   // seq 4
      vi.advanceTimersByTime(20);
      ack1(3);
      vi.advanceTimersByTime(400);
      u.push(deltaRecord); // stalls -> sends 1,500
      resolveCap();
      await flushAsync();

      const t2 = h.relay.issue({ laneId: "lane-persist" });
      const s2 = fakeSocket();
      await h.relay.attach(s2, { ticket: t2.ticket, token: t2.token });
      expect(upstreams).toHaveLength(2); // probe #1 opened by viewer 2
      const probe1 = upstreams[1]!;

      // While probe #1 is open, Viewer 1 catches up -> requests lower cap (~260).
      vi.advanceTimersByTime(200);
      ack1(4);
      // Probe #1 fails without delivering an IDR; cap RPC settles normally (no IDR).
      probe1.end(new Error("probe failed"));
      resolveCap();
      await flushAsync();
      expect(upstreams).toHaveLength(2);

      // Without any more frames or ACKs, recovery retries with bounded backoff:
      // Retry #1 after 1,000 ms -> probe #2.
      vi.advanceTimersByTime(999);
      expect(upstreams).toHaveLength(2);
      vi.advanceTimersByTime(1);
      expect(upstreams).toHaveLength(3);

      // Probe #2 times out at 400 ms without IDR -> Retry #2 after 2,000 ms -> probe #3.
      vi.advanceTimersByTime(400);
      expect(upstreams).toHaveLength(3);
      vi.advanceTimersByTime(1_999);
      expect(upstreams).toHaveLength(3);
      vi.advanceTimersByTime(1);
      expect(upstreams).toHaveLength(4);

      // Probe #3 sees a byte without delivering an upstream IDR -> Retry #3 after 4,000 ms -> probe #4.
      upstreams[3]!.push(new Uint8Array([1]));
      vi.advanceTimersByTime(3_999);
      expect(upstreams).toHaveLength(4);
      vi.advanceTimersByTime(1);
      expect(upstreams).toHaveLength(5);

      // Probe #4 ends cleanly without IDR -> Retry #4 after 8,000 ms -> probe #5.
      upstreams[4]!.end();
      vi.advanceTimersByTime(7_999);
      expect(upstreams).toHaveLength(5);
      vi.advanceTimersByTime(1);
      expect(upstreams).toHaveLength(6);

      // Probe #5 fails -> capped at 30,000 ms backoff (never permanently disables recovery),
      // and incoming deltas during the backoff window do not bypass it.
      upstreams[5]!.end(new Error("still unhealthy"));
      vi.advanceTimersByTime(15_000);
      u.push(deltaRecord);
      vi.advanceTimersByTime(14_999);
      expect(upstreams).toHaveLength(6);
      vi.advanceTimersByTime(1);
      expect(upstreams).toHaveLength(7); // Retry #5 at 30,000 ms cap

      // Actual upstream IDR resets backoff from 30 s back to 1 s; viewer leaving cancels pending timer.
      upstreams[6]!.end(new Error("still unhealthy"));
      u.push(keyframeRecord);
      vi.advanceTimersByTime(1_000); // past 1 s probe cooldown (well under 30 s backoff)
      const t3 = h.relay.issue({ laneId: "lane-persist" });
      const s3 = fakeSocket();
      await h.relay.attach(s3, { ticket: t3.ticket, token: t3.token });
      expect(upstreams).toHaveLength(8); // fresh probe allowed after IDR reset
      upstreams[7]!.end(new Error("probe failed")); // arms 1,000 ms retry timer
      s3.emit("close"); // only viewer needing IDR leaves -> timer cancelled
      vi.advanceTimersByTime(60_000);
      expect(upstreams).toHaveLength(8);

      h.relay.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts capture once for a lane no matter how many viewers attach", async () => {
    const { relay, openSource } = harness();
    for (let index = 0; index < 3; index += 1) {
      const ticket = relay.issue({ laneId: "lane-a" });
      // eslint-disable-next-line no-await-in-loop
      await relay.attach(fakeSocket(), { ticket: ticket.ticket, token: ticket.token });
    }
    expect(openSource).toHaveBeenCalledTimes(1);
    expect(openSource).toHaveBeenCalledWith({ laneId: "lane-a" });
    expect(relay.viewerCount("lane-a")).toBe(3);
  });

  it("never stomps an H.264 viewer with HEVC and disconnects on downgrade failure", async () => {
    const hevcConfigRecord = record(VIDEO_RECORD_TYPE_CONFIG, new TextEncoder().encode(JSON.stringify({ codec: "hvc1.1.6.L93.B0", width: 1600, height: 1124, annexB: true })));
    const requestKeyframe = vi.fn(() => true);
    const { relay, upstream, openSource } = harness({ requestKeyframe });
    const hevcTicket = relay.issue({ laneId: "lane-a", preferredCodec: "hevc" });
    await relay.attach(fakeSocket(), { ticket: hevcTicket.ticket, token: hevcTicket.token });
    upstream.push(hevcConfigRecord);
    upstream.push(keyframeRecord);
    expect(relay.resolveRemoteCodec("lane-a", "h264")).toBe("h264");
    const h264Ticket = relay.issue({ laneId: "lane-a", preferredCodec: "h264" });
    const h264Socket = fakeSocket();
    await relay.attach(h264Socket, { ticket: h264Ticket.ticket, token: h264Ticket.token });
    expect(openSource).toHaveBeenLastCalledWith({ laneId: "lane-a", preferredCodec: "h264" });
    expect(requestKeyframe).toHaveBeenCalledWith({ laneId: "lane-a" });
    upstream.push(hevcConfigRecord);
    upstream.push(keyframeRecord);
    expect(h264Socket.sent).toEqual([]);
    upstream.push(configRecord);
    upstream.push(keyframeRecord);
    expect(h264Socket.sent).toEqual([configRecord, keyframeRecord]);
    expect(relay.resolveRemoteCodec("lane-a", "hevc")).toBe("h264");
    relay.dispose();
    // Pre-switched H.264 config arriving before attach (via streamTicket) is preserved, not wiped.
    const pre = harness({ requestKeyframe });
    const pt1 = pre.relay.issue({ laneId: "lane-c", preferredCodec: "hevc" });
    await pre.relay.attach(fakeSocket(), { ticket: pt1.ticket, token: pt1.token });
    pre.upstream.push(hevcConfigRecord);
    pre.upstream.push(configRecord);
    const pt2 = pre.relay.issue({ laneId: "lane-c", preferredCodec: "h264" });
    const ps2 = fakeSocket();
    await pre.relay.attach(ps2, { ticket: pt2.ticket, token: pt2.token });
    expect(ps2.sent).toEqual([configRecord]);
    pre.relay.dispose();
    // If downgrade fails, incompatible H.264 viewers are closed cleanly while HEVC viewers stay up.
    const failUpstream = fakeUpstream();
    const failRelay = createAppleStreamRelay({
      openSource: vi.fn(async (args: { preferredCodec?: "h264" | "hevc" | null }) => {
        if (args.preferredCodec === "h264") throw new Error("helper downgrade failed");
        return { url: "http://127.0.0.1:4100/ios-simulator-video-remote", token: "tok" };
      }),
      closeSource: vi.fn(async () => undefined),
      connect: () => failUpstream,
      logger: { debug: vi.fn(), warn: vi.fn() },
    });
    const t1 = failRelay.issue({ laneId: "lane-b", preferredCodec: "hevc" });
    const s1 = fakeSocket();
    await failRelay.attach(s1, { ticket: t1.ticket, token: t1.token });
    failUpstream.push(hevcConfigRecord);
    const t2 = failRelay.issue({ laneId: "lane-b", preferredCodec: "h264" });
    const s2 = fakeSocket();
    await failRelay.attach(s2, { ticket: t2.ticket, token: t2.token });
    expect([s2.sent, s2.closeCode, s1.closeCode]).toEqual([[], 1012, null]);
    failRelay.dispose();
  });

  it("stops forwarding on hidden and resumes on visible", async () => {
    const { relay, upstream, openSource } = harness();
    const ticket = relay.issue({ laneId: "lane-a" });
    const socket = fakeSocket();
    await relay.attach(socket, { ticket: ticket.ticket, token: ticket.token });
    upstream.push(configRecord);
    upstream.push(keyframeRecord);
    socket.sent.length = 0;

    socket.emit("message", JSON.stringify({ t: "hidden" }), false);
    expect(relay.visibleViewerCount("lane-a")).toBe(0);
    upstream.push(deltaRecord);
    expect(socket.sent).toHaveLength(0);

    socket.emit("message", JSON.stringify({ t: "visible" }), false);
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    expect(relay.visibleViewerCount("lane-a")).toBe(1);
    // A new capture, read from its own start: nothing stale from the old one.
    expect(openSource).toHaveBeenCalledTimes(2);
    expect(socket.sent).toHaveLength(0);
    upstream.push(configRecord);
    upstream.push(keyframeRecord);
    upstream.push(deltaRecord);
    expect(socket.sent).toHaveLength(3);
  });

  it("asks the service to stop capture when the last remote viewer hides and no local viewer is watching", async () => {
    const { relay, upstream, closeSource } = harness();
    const ticket = relay.issue({ laneId: "lane-a" });
    const socket = fakeSocket();
    await relay.attach(socket, { ticket: ticket.ticket, token: ticket.token });
    socket.emit("message", JSON.stringify({ t: "hidden" }), false);
    expect(closeSource).toHaveBeenCalledWith({ laneId: "lane-a", localViewers: false });
    expect(upstream.closed()).toBe(true);
  });

  it("keeps capture up for a local viewer", async () => {
    const hasLocalViewer = vi.fn(() => true);
    const { relay, closeSource } = harness({ hasLocalViewer });
    const ticket = relay.issue({ laneId: "lane-a" });
    const socket = fakeSocket();
    await relay.attach(socket, { ticket: ticket.ticket, token: ticket.token });
    socket.emit("close");
    expect(closeSource).toHaveBeenCalledWith({ laneId: "lane-a", localViewers: true });
  });

  it("drops every viewer when the upstream body ends", async () => {
    const { relay, upstream } = harness();
    const ticket = relay.issue({ laneId: "lane-a" });
    const socket = fakeSocket();
    await relay.attach(socket, { ticket: ticket.ticket, token: ticket.token });
    upstream.end(new Error("helper went away"));
    expect(socket.closeCode).toBe(1012);
    expect(relay.viewerCount("lane-a")).toBe(0);
  });
});

describe("createAppleStreamRelay posture", () => {
  const openDuo: AppleDevicePosture = {
    supported: true,
    angle: 180,
    orientation: "portrait",
    tableMode: false,
    activeScreenId: APPLE_DUO_INNER_SCREEN_ID,
    displayOrientation: "landscape-left",
  };
  const rigid: AppleDevicePosture = {
    supported: false,
    angle: null,
    orientation: null,
    tableMode: null,
    activeScreenId: null,
    displayOrientation: null,
  };

  it("sends the last pose ahead of the cached start, and forgets it once the device stops folding", async () => {
    const { relay, upstream } = harness();
    relay.notePosture("lane-a", openDuo);
    const first = relay.issue({ laneId: "lane-a" });
    await relay.attach(fakeSocket(), { ticket: first.ticket, token: first.token });
    upstream.push(configRecord);

    const second = relay.issue({ laneId: "lane-a" });
    const secondSocket = fakeSocket();
    await relay.attach(secondSocket, { ticket: second.ticket, token: second.token });
    // The pose first, so the first frame is drawn the right way up.
    expect(secondSocket.sent).toHaveLength(2);
    expect(JSON.parse(String(secondSocket.sent[0]))).toMatchObject({
      t: "posture",
      angle: 180,
      screen: "inner",
      displayOrientation: "landscape-left",
    });
    expect(Buffer.from(secondSocket.sent[1] as Uint8Array)).toEqual(Buffer.from(configRecord));

    // Another device now holds the lane and it does not fold: a replayed pose
    // would draw a rigid screen a Duo's way up, so the note is dropped.
    relay.notePosture("lane-a", rigid);
    const third = relay.issue({ laneId: "lane-a" });
    const thirdSocket = fakeSocket();
    await relay.attach(thirdSocket, { ticket: third.ticket, token: third.token });
    expect(thirdSocket.sent.map((data) => typeof data === "string")).toEqual([false]);
  });

  it("sends the first frame before the pose is read, and the pose as soon as it is", async () => {
    let answer!: () => void;
    const readPosture = vi.fn(() => new Promise<void>((resolve) => { answer = resolve; }));
    const { relay, upstream } = harness({
      readPosture: () => readPosture().then(() => relay.notePosture("lane-a", openDuo)),
    });
    const ticket = relay.issue({ laneId: "lane-a" });
    const socket = fakeSocket();
    await relay.attach(socket, { ticket: ticket.ticket, token: ticket.token });
    upstream.push(configRecord);
    upstream.push(keyframeRecord);
    expect(socket.sent).toHaveLength(2);

    answer();
    await vi.waitFor(() => expect(socket.sent).toHaveLength(3));
    expect(JSON.parse(String(socket.sent[2]))).toMatchObject({ t: "posture", screen: "inner" });
  });
});

describe("createAppleStreamRelay keyframe command", () => {
  it("asks for a keyframe itself after it lowers the cap, asks again after 400 ms, and limits a viewer that asks", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const requestKeyframe = vi.fn(() => ({ applied: true }));
      const applyBitrateCap = vi.fn();
      const { relay, upstream } = harness({
        now: () => Date.now(),
        bitrateCapKbps: () => 8_000,
        applyBitrateCap,
        requestKeyframe,
      });
      const ticket = relay.issue({ laneId: "lane-a" });
      const socket = fakeSocket();
      await relay.attach(socket, { ticket: ticket.ticket, token: ticket.token });
      const say = (message: unknown) => socket.emit("message", JSON.stringify(message), false);

      upstream.push(configRecord);
      upstream.push(keyframeRecord);
      vi.advanceTimersByTime(20);
      say({ t: "ack", n: 2 });
      vi.advanceTimersByTime(1_000);

      // 30 KB takes 600 ms to cross: past 120 ms the deltas stop.
      upstream.push(deltaRecord);
      upstream.push(record(VIDEO_RECORD_TYPE_ACCESS_UNIT, new Uint8Array(30_000)));
      vi.advanceTimersByTime(20);
      say({ t: "ack", n: 3 });
      vi.advanceTimersByTime(150);
      const sentBefore = socket.sent.length;
      upstream.push(deltaRecord);
      expect(socket.sent).toHaveLength(sentBefore);
      vi.advanceTimersByTime(430);
      say({ t: "ack", n: 4 });
      await vi.advanceTimersByTimeAsync(0);
      // The measured rate lowered the cap, and the keyframe did not wait on that.
      expect(applyBitrateCap).toHaveBeenLastCalledWith(expect.objectContaining({ laneId: "lane-a" }));
      expect(requestKeyframe).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(399);
      expect(requestKeyframe).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(requestKeyframe).toHaveBeenCalledTimes(2);
      upstream.push(keyframeRecord);
      vi.advanceTimersByTime(20);
      say({ t: "ack", n: 5 });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(requestKeyframe).toHaveBeenCalledTimes(2);

      // The viewer's decoder lost the picture. The deltas still go out.
      requestKeyframe.mockClear();
      for (let ask = 0; ask < 5; ask += 1) say({ t: "keyframe" });
      await vi.advanceTimersByTimeAsync(0);
      expect(requestKeyframe).toHaveBeenCalledTimes(1);
      const sentWhileAsking = socket.sent.length;
      upstream.push(deltaRecord);
      expect(socket.sent).toHaveLength(sentWhileAsking + 1);
      upstream.push(keyframeRecord);
      await vi.advanceTimersByTimeAsync(249);
      say({ t: "keyframe" });
      await vi.advanceTimersByTimeAsync(0);
      expect(requestKeyframe).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      say({ t: "keyframe" });
      await vi.advanceTimersByTimeAsync(0);
      expect(requestKeyframe).toHaveBeenCalledTimes(2);
      relay.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("createAppleStreamRelay live input", () => {
  /** A relay with one attached viewer. The device calls it makes are in `device`. */
  async function liveHarness() {
    const device: unknown[][] = [];
    const lane = { udid: "device-a", owner: null as string | null };
    const h = harness({
      now: () => Date.now(),
      liveInputAllowed: ({ deviceUdid, chatSessionId }) =>
        deviceUdid === lane.udid && (lane.owner === null || lane.owner === chatSessionId),
      onLiveTouch: ({ deviceUdid, p, s }) => { device.push([p, deviceUdid, s]); },
      onLiveTouchDisconnect: ({ deviceUdid }) => { device.push(["lift", deviceUdid]); },
      onLiveHinge: ({ deviceUdid, angle }) => { device.push(["hinge", deviceUdid, angle]); },
    });
    const ticket = h.relay.issue({ laneId: "lane-a", peerId: "phone" });
    const socket = fakeSocket();
    await h.relay.attach(socket, { ticket: ticket.ticket, token: ticket.token });
    const who = { viewerId: ticket.viewerId, laneId: "lane-a", peerId: "phone" };
    return {
      ...h,
      device,
      lane,
      who,
      socket,
      say: (message: unknown) => socket.emit("message", JSON.stringify(message), false),
      grant: () => h.relay.grantControl({ ...who, deviceUdid: "device-a" }),
    };
  }
  const begin = { t: "touch", g: 1, p: "begin", s: [[0, 0.5, 0.5]] };

  it.each<[string, (h: Awaited<ReturnType<typeof liveHarness>>) => void]>([
    ["the socket closes", (h) => h.socket.emit("close")],
    ["the viewer hides", (h) => h.say({ t: "hidden" })],
    ["the grant is revoked", (h) => { h.relay.revokeControl(h.who); }],
    ["the grant runs out", () => { vi.advanceTimersByTime(30_000); }],
    ["another chat claims the device", (h) => {
      h.lane.owner = "agent-chat";
      h.say({ t: "touch", g: 1, p: "move", s: [[8, 0.6, 0.6]] });
    }],
    ["the lane gets another device", (h) => {
      h.lane.udid = "device-b";
      h.say({ t: "touch", g: 1, p: "move", s: [[8, 0.6, 0.6]] });
    }],
    ["the relay stops", (h) => h.relay.dispose()],
  ])("lifts a held finger, on the device that holds it, when %s", async (_when, stop) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const h = await liveHarness();
      expect(h.grant()).toEqual({ ok: true, expiresInMs: 30_000 });
      h.say(begin);
      expect(h.device).toEqual([["begin", "device-a", [[0, 0.5, 0.5]]]]);
      stop(h);
      expect(h.device.slice(1)).toEqual([["lift", "device-a"]]);
      // And nothing goes on from there: no move or new finger, no late end.
      h.say({ t: "touch", g: 1, p: "end", s: [[8, 0.6, 0.6]] });
      h.say({ ...begin, g: 2 });
      expect(h.device.filter(([kind]) => kind === "end" || kind === "move")).toEqual([]);
      h.relay.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a message that is too large, malformed or out of range, and still lets a finger up", async () => {
    const h = await liveHarness();
    h.grant();
    for (const message of [
      { ...begin, pad: "x".repeat(2_048) },
      { ...begin, s: Array.from({ length: 17 }, () => [0, 0.5, 0.5]) },
      { ...begin, s: [] },
      { ...begin, s: [[0, 1.01, 0.5]] },
      { ...begin, s: [[0, "0.5", 0.5]] },
      { ...begin, s: [[0, 0.5]] },
      { ...begin, s: [[-1, 0.5, 0.5]] },
      { ...begin, g: 1.5 },
      { ...begin, p: "hover" },
      { ...begin, scr: "1" },
      { t: "hinge", a: 181 },
      { t: "hinge", a: "90" },
      { t: "hinge", pose: "origami" },
      { t: "hinge", o: "sideways" },
      null,
      [],
    ]) h.say(message);
    expect(h.device).toEqual([]);

    h.say(begin);
    h.say({ t: "touch", g: 1, p: "end", s: "gone" });
    expect(h.device.map(([kind]) => kind)).toEqual(["begin", "end"]);
    expect(h.device[1]).toEqual(["end", "device-a", []]);
    h.relay.dispose();
  });

  it("keeps begin, each point and end in order when moves come in a burst, and only the newest hinge", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const h = await liveHarness();
      h.grant();
      h.say(begin);
      for (const [ms, x] of [[8, 0.1], [16, 0.2], [24, 0.3]]) h.say({ t: "touch", g: 1, p: "move", s: [[ms, x, 0.5]] });
      h.say({ t: "touch", g: 1, p: "end", s: [[32, 0.4, 0.5]] });
      expect(h.device).toEqual([
        ["begin", "device-a", [[0, 0.5, 0.5]]],
        ["move", "device-a", [[8, 0.1, 0.5], [16, 0.2, 0.5], [24, 0.3, 0.5]]],
        ["end", "device-a", [[32, 0.4, 0.5]]],
      ]);

      h.device.length = 0;
      for (const a of [10, 20, 30, 40]) h.say({ t: "hinge", a });
      expect(h.device).toEqual([["hinge", "device-a", 10]]);
      vi.advanceTimersByTime(17);
      expect(h.device).toEqual([["hinge", "device-a", 10], ["hinge", "device-a", 40]]);
      // One that still waits when the grant ends does not go out.
      h.say({ t: "hinge", a: 50 });
      h.relay.revokeControl(h.who);
      vi.advanceTimersByTime(100);
      expect(h.device).toHaveLength(2);
      h.relay.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("createAppleStreamRelayForService encoders", () => {
  function service(profile: "local" | "remote" | null, running = false) {
    const stopStream = vi.fn(async () => {});
    const liftStreamBitrateCap = vi.fn(async () => {});
    const relay = createAppleStreamRelayForService({
      remoteBitrateKbpsCap: () => 8_000,
      connect: () => fakeUpstream(),
      service: {
        getStreamStatus: () => ({ running }),
        startStream: async () => ({
          ...(profile ? { profile } : {}),
          transport: { url: "http://127.0.0.1:52341/stream", token: "helper-token" },
        }),
        stopStream,
        liftStreamBitrateCap,
      },
    });
    return { relay, stopStream, liftStreamBitrateCap };
  }

  it.each([
    // The Mac's own view runs, and the phone has its own encoder beside it.
    { profile: "remote", running: true, stops: "remote", lifts: 0 },
    { profile: "remote", running: false, stops: "remote", lifts: 0 },
    // A helper with no profiles: the shared one, which the relay brought up or joined.
    { profile: null, running: false, stops: "local", lifts: 0 },
    { profile: null, running: true, stops: null, lifts: 1 },
  ] as const)("stops the $stops encoder when the last viewer leaves (profile $profile, running $running)", async ({ profile, running, stops, lifts }) => {
    const { relay, stopStream, liftStreamBitrateCap } = service(profile, running);
    const ticket = relay.issue({ laneId: "lane-a" });
    const socket = fakeSocket();
    await relay.attach(socket, { ticket: ticket.ticket, token: ticket.token });
    socket.emit("close");
    await vi.waitFor(() => expect(stopStream.mock.calls.length + liftStreamBitrateCap.mock.calls.length).toBe(1));
    expect(stopStream.mock.calls).toEqual(stops ? [[{ laneId: "lane-a", profile: stops }]] : []);
    expect(liftStreamBitrateCap).toHaveBeenCalledTimes(lifts);
    relay.dispose();
  });

  it("stops the encoder a ticket brought up when nobody uses the ticket", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const { relay, stopStream } = service(null, true);
      relay.issue({ laneId: "lane-a", startedProfile: "local" });
      await vi.advanceTimersByTimeAsync(APPLE_STREAM_TICKET_TTL_MS - 1);
      expect(stopStream).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(stopStream.mock.calls).toEqual([[{ laneId: "lane-a", profile: "local" }]]);
      relay.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
