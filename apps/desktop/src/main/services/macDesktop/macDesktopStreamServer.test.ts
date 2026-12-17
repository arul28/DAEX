import { connect as netConnect, createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MAC_DESKTOP_STREAM_PATH } from "../../../shared/types/macDesktop";
import { MAC_DESKTOP_INPUT_PATH, MAC_DESKTOP_STREAM_OWNER_PARAM } from "./macDesktopStreamServer";
import {
  VIDEO_RECORD_TYPE_ACCESS_UNIT,
  VIDEO_RECORD_TYPE_CONFIG,
} from "../../../shared/types/videoRecords";
import { encodeVideoRecord } from "../media/videoRecords";
// The renderer's own reader, used as the assertion: a test that re-implements
// the framing proves the test agrees with itself and nothing else.
import { createVideoRecordParser } from "../../../renderer/components/device/videoRecordParser";
import { createMacDesktopStreamServer } from "./macDesktopStreamServer";

/** What the Swift driver actually writes: the config payload is a bare codec. */
const driverConfigRecord = (codec: string): Buffer =>
  Buffer.from(encodeVideoRecord(VIDEO_RECORD_TYPE_CONFIG, Buffer.from(codec, "utf8")));

const driverAccessUnit = (payload: Buffer, keyframe: boolean): Buffer =>
  Buffer.from(encodeVideoRecord(VIDEO_RECORD_TYPE_ACCESS_UNIT, payload, { keyframe }));

/** Reads the response body until `count` records have been parsed, or it ends. */
async function readRecords(response: Response, count: number) {
  const parser = createVideoRecordParser();
  const reader = response.body!.getReader();
  const records: ReturnType<typeof parser.push> = [];
  while (records.length < count) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) records.push(...parser.push(value));
  }
  await reader.cancel().catch(() => {});
  return records;
}

const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

/** Stands in for the helper's raw H.264 socket. */
async function startUpstream(payload: Buffer): Promise<{ port: number; close: () => void; server: Server }> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    if (payload.byteLength > 0) socket.write(payload);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return {
    port: address.port,
    close: () => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      server.close();
    },
    server,
  };
}

const ownerUrl = (url: string, ownerId: string): string => {
  const parsed = new URL(url);
  parsed.searchParams.set(MAC_DESKTOP_STREAM_OWNER_PARAM, ownerId);
  return parsed.toString();
};

describe("macDesktopStreamServer", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
  });

  it("logs each reader that attaches and leaves, so a stop by the last reader is visible", async () => {
    // The owner's 2026-09-24 log could not tell a stream nobody read from a
    // stream whose reader left: both lines were debug-only.
    const upstream = await startUpstream(Buffer.from([]));
    cleanups.push(upstream.close);
    const info = vi.fn();
    const server = createMacDesktopStreamServer({ logger: { ...logger, info } });
    cleanups.push(() => server.dispose());
    const transport = await server.start({ laneId: "lane-1", sourcePort: upstream.port });

    const abort = new AbortController();
    const response = await fetch(transport.url, { signal: abort.signal });
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(info).toHaveBeenCalledWith(
      "mac_desktop.stream_client_attached",
      expect.objectContaining({ laneId: "lane-1", clients: 1 }),
    ));
    abort.abort();
    await vi.waitFor(() => expect(info).toHaveBeenCalledWith(
      "mac_desktop.stream_client_dropped",
      expect.objectContaining({ laneId: "lane-1", clients: 0 }),
    ));
  });

  it("refuses a request with no token, a wrong token, and an unknown lane", async () => {
    const upstream = await startUpstream(Buffer.from([1, 2, 3]));
    cleanups.push(upstream.close);
    const server = createMacDesktopStreamServer({ logger });
    cleanups.push(() => server.dispose());
    const transport = await server.start({ laneId: "lane-1", sourcePort: upstream.port });

    const base = `http://127.0.0.1:${transport.port}${MAC_DESKTOP_STREAM_PATH}`;
    const noToken = await fetch(`${base}?lane=lane-1`);
    expect(noToken.status).toBe(403);
    await noToken.arrayBuffer();

    const wrongToken = await fetch(`${base}?lane=lane-1&token=${"0".repeat(64)}`);
    expect(wrongToken.status).toBe(403);
    await wrongToken.arrayBuffer();

    // A lane that exists with the right-looking token still gets one answer:
    // distinguishing "no such lane" would leak which lanes run on this Mac.
    const unknownLane = await fetch(`${base}?lane=lane-2&token=${transport.token}`);
    expect(unknownLane.status).toBe(403);
    await unknownLane.arrayBuffer();

    const wrongPath = await fetch(`http://127.0.0.1:${transport.port}/nope?lane=lane-1&token=${transport.token}`);
    expect(wrongPath.status).toBe(404);
    await wrongPath.arrayBuffer();
  });

  it("serves the takeover fast path on the stream token and hands the body to the input module", async () => {
    const upstream = await startUpstream(Buffer.from([]));
    cleanups.push(() => upstream.close());
    const posted: unknown[] = [];
    const server = createMacDesktopStreamServer({
      logger,
      postRealInput: async (args) => { posted.push(args); },
    });
    cleanups.push(() => server.dispose());
    const transport = await server.start({ laneId: "lane-1", sourcePort: upstream.port });
    const base = `http://127.0.0.1:${transport.port}${MAC_DESKTOP_INPUT_PATH}`;
    const body = JSON.stringify({
      controllerId: "ade-window:abc",
      chatSessionId: "chat-1",
      command: "click",
      payload: { x: 10, y: 20, button: "left", count: 1 },
    });

    // Same token as the stream: no token, or the wrong one, is refused.
    const noToken = await fetch(`${base}?lane=lane-1`, { method: "POST", body });
    expect(noToken.status).toBe(403);
    const wrongToken = await fetch(`${base}?lane=lane-1&token=nope`, { method: "POST", body });
    expect(wrongToken.status).toBe(403);
    expect(posted).toEqual([]);

    const ok = await fetch(`${base}?lane=lane-1&token=${transport.token}`, { method: "POST", body });
    expect(ok.status).toBe(204);
    expect(posted).toEqual([{
      laneId: "lane-1",
      controllerId: "ade-window:abc",
      chatSessionId: "chat-1",
      command: "click",
      payload: { x: 10, y: 20, button: "left", count: 1 },
    }]);

    // A refusal from the input module (a lost lease) comes back as 409 with its code.
    const refused = createMacDesktopStreamServer({
      logger,
      postRealInput: async () => { throw Object.assign(new Error("Someone else has control."), { code: "MAC_DESKTOP_USER_HAS_CONTROL" }); },
    });
    cleanups.push(() => refused.dispose());
    const t2 = await refused.start({ laneId: "lane-2", sourcePort: upstream.port });
    const denied = await fetch(`http://127.0.0.1:${t2.port}${MAC_DESKTOP_INPUT_PATH}?lane=lane-2&token=${t2.token}`, { method: "POST", body });
    expect(denied.status).toBe(409);
    expect(await denied.json()).toEqual({ code: "MAC_DESKTOP_USER_HAS_CONTROL", message: "Someone else has control." });
  });

  it("rewrites the helper's bare-codec config into the record the renderer parses", async () => {
    // The driver writes `avc1.640032` as the config payload; the renderer
    // JSON.parses it. Forwarding it untouched is what produced "The video
    // stream sent an unreadable configuration." in the panel.
    const accessUnit = Buffer.from([0, 0, 0, 1, 0x65, 0xb8, 0x10]);
    const upstream = await startUpstream(Buffer.concat([
      driverConfigRecord("avc1.640032"),
      driverAccessUnit(accessUnit, true),
    ]));
    cleanups.push(upstream.close);
    const server = createMacDesktopStreamServer({ logger });
    cleanups.push(() => server.dispose());
    const transport = await server.start({
      laneId: "lane-1",
      sourcePort: upstream.port,
      width: 1512,
      height: 945,
    });

    const response = await fetch(transport.url);
    expect(response.status).toBe(200);
    const records = await readRecords(response, 2);
    expect(records[0]).toEqual({
      kind: "config",
      codec: "avc1.640032",
      width: 1512,
      height: 945,
      annexB: true,
    });
    expect(records[1]?.kind).toBe("access-unit");
    expect(records[1]!.kind === "access-unit" && records[1]!.keyframe).toBe(true);
    expect(Buffer.from((records[1] as { bytes: Uint8Array }).bytes)).toEqual(accessUnit);
    // The codec the helper only learns at its first keyframe is now the
    // server's too, so a status read reports it.
    expect(server.metrics("lane-1")?.codec).toBe("avc1.640032");
  });

  it("sends one config per reader when the helper repeats it", async () => {
    const upstream = await startUpstream(Buffer.concat([
      driverConfigRecord("avc1.640032"),
      driverConfigRecord("avc1.640032"),
      driverAccessUnit(Buffer.from([1, 2, 3]), true),
    ]));
    cleanups.push(upstream.close);
    const server = createMacDesktopStreamServer({ logger });
    cleanups.push(() => server.dispose());
    const transport = await server.start({ laneId: "lane-1", sourcePort: upstream.port });

    const records = await readRecords(await fetch(transport.url), 2);
    // A second config record would make the renderer rebuild its decoder and
    // wait for another keyframe.
    expect(records.filter((record) => record.kind === "config")).toHaveLength(1);
    expect(records[1]?.kind).toBe("access-unit");
  });

  it("passes a config the helper already wrote as JSON through unchanged", async () => {
    const json = JSON.stringify({ codec: "avc1.42E01E", width: 800, height: 600, annexB: true });
    const upstream = await startUpstream(Buffer.concat([
      Buffer.from(encodeVideoRecord(VIDEO_RECORD_TYPE_CONFIG, Buffer.from(json, "utf8"))),
      driverAccessUnit(Buffer.from([9]), true),
    ]));
    cleanups.push(upstream.close);
    const server = createMacDesktopStreamServer({ logger });
    cleanups.push(() => server.dispose());
    const transport = await server.start({ laneId: "lane-1", sourcePort: upstream.port, width: 1, height: 2 });

    const records = await readRecords(await fetch(transport.url), 1);
    expect(records[0]).toEqual({
      kind: "config",
      codec: "avc1.42E01E",
      width: 800,
      height: 600,
      annexB: true,
    });
  });

  it("drops a reader when the helper's bytes are not framed at all", async () => {
    const upstream = await startUpstream(Buffer.from("not-a-record-at-all"));
    cleanups.push(upstream.close);
    const server = createMacDesktopStreamServer({ logger });
    cleanups.push(() => server.dispose());
    const transport = await server.start({ laneId: "lane-1", sourcePort: upstream.port });

    const response = await fetch(transport.url);
    await response.body?.getReader().read().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.clientCount("lane-1")).toBe(0);
    expect(server.metrics("lane-1")?.lastError).toContain("not framed");
  });

  it("keeps the token — and the reader — when a second viewer starts the same lane", async () => {
    const upstream = await startUpstream(Buffer.from([1]));
    cleanups.push(upstream.close);
    const server = createMacDesktopStreamServer({ logger });
    cleanups.push(() => server.dispose());
    const first = await server.start({ laneId: "lane-1", sourcePort: upstream.port });
    const response = await fetch(first.url);
    expect(response.status).toBe(200);

    // The second chat opening the same lane's tab must not evict the first:
    // a rotated token would leave the running reader holding a dead URL.
    const second = await server.start({ laneId: "lane-1", sourcePort: upstream.port });
    expect(second.token).toBe(first.token);
    expect(second.url).toBe(first.url);
    expect(server.clientCount("lane-1")).toBe(1);
    await response.body?.cancel();
  });

  it("reports the running transport without starting anything", async () => {
    const upstream = await startUpstream(Buffer.from([1]));
    cleanups.push(upstream.close);
    const server = createMacDesktopStreamServer({ logger });
    cleanups.push(() => server.dispose());
    expect(server.getTransport("lane-1")).toBeNull();
    const started = await server.start({ laneId: "lane-1", sourcePort: upstream.port });
    expect(server.getTransport("lane-1")).toEqual(started);
    server.stop("lane-1");
    expect(server.getTransport("lane-1")).toBeNull();
  });

  it("mints a new token for a run started after the last one stopped", async () => {
    const upstream = await startUpstream(Buffer.from([1]));
    cleanups.push(upstream.close);
    const server = createMacDesktopStreamServer({ logger });
    cleanups.push(() => server.dispose());
    const first = await server.start({ laneId: "lane-1", sourcePort: upstream.port });
    server.stop("lane-1");
    const second = await server.start({ laneId: "lane-1", sourcePort: upstream.port });
    expect(second.token).not.toBe(first.token);
    const stale = await fetch(`http://127.0.0.1:${second.port}${MAC_DESKTOP_STREAM_PATH}?lane=lane-1&token=${first.token}`);
    expect(stale.status).toBe(403);
    await stale.arrayBuffer();
  });

  it("drops to the idle rate after quiet, and back to full on activity", async () => {
    const upstream = await startUpstream(Buffer.from([1]));
    cleanups.push(upstream.close);
    const rates: number[] = [];
    const server = createMacDesktopStreamServer({
      logger,
      setRate: ({ fps }) => {
        rates.push(fps);
      },
    });
    cleanups.push(() => server.dispose());
    vi.useFakeTimers();
    try {
      await server.start({ laneId: "lane-1", sourcePort: upstream.port, fps: 30, idleFps: 3 });
      expect(server.metrics("lane-1")?.fps).toBe(30);

      vi.advanceTimersByTime(5_100);
      expect(rates).toContain(3);
      expect(server.metrics("lane-1")?.idle).toBe(true);

      server.noteActivity("lane-1");
      expect(rates).toContain(30);
      expect(server.metrics("lane-1")?.idle).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never goes idle while a viewer keeps noting activity", async () => {
    const upstream = await startUpstream(Buffer.from([1]));
    cleanups.push(upstream.close);
    const rates: number[] = [];
    const server = createMacDesktopStreamServer({
      logger,
      setRate: ({ fps }) => {
        rates.push(fps);
      },
    });
    cleanups.push(() => server.dispose());
    vi.useFakeTimers();
    try {
      await server.start({ laneId: "lane-1", sourcePort: upstream.port, fps: 30, idleFps: 3 });
      // The sync fan-out notes activity once a second while records flow, so
      // the five-second idle timer is always re-armed before it can fire.
      for (let second = 0; second < 8; second += 1) {
        vi.advanceTimersByTime(1_000);
        server.noteActivity("lane-1");
      }
      expect(rates).not.toContain(3);
      expect(server.metrics("lane-1")?.idle).toBe(false);
      expect(server.metrics("lane-1")?.fps).toBe(30);
    } finally {
      vi.useRealTimers();
    }
  });

  it("arbitrates tightest remote rate cap only when all viewers are capped, protects local viewers, and supports keyframe probes", async () => {
    let upstreamConnections = 0;
    const upstream = await startUpstream(driverConfigRecord("avc1.640032"));
    upstream.server.on("connection", () => { upstreamConnections += 1; });
    cleanups.push(upstream.close);
    const applied: Array<{ fps: number; bitrateKbps?: number | null }> = [];
    const server = createMacDesktopStreamServer({
      logger,
      setRate: ({ fps, bitrateKbps }) => {
        applied.push({ fps, ...(bitrateKbps !== undefined ? { bitrateKbps } : {}) });
      },
    });
    cleanups.push(() => server.dispose());
    const transport = await server.start({ laneId: "lane-1", sourcePort: upstream.port, fps: 30, idleFps: 2 });

    // Attach one remote viewer and apply its rate cap -> cap takes effect.
    const remoteAbort = new AbortController();
    const remoteResp = await fetch(ownerUrl(transport.url, "viewer-a"), { signal: remoteAbort.signal });
    await vi.waitFor(() => expect(server.clientCount("lane-1")).toBe(1));
    server.setRemoteRateCap("lane-1", "viewer-a", { fps: 15, bitrateKbps: 520 });
    expect(applied.at(-1)).toEqual({ fps: 15, bitrateKbps: 520 });
    expect(server.metrics("lane-1")?.fps).toBe(15);

    // An uncapped local desktop viewer attaches -> cap must immediately lift so
    // a weak phone cannot degrade the local desktop pane.
    const localAbort = new AbortController();
    const localResp = await fetch(transport.url, { signal: localAbort.signal });
    await vi.waitFor(() => expect(server.clientCount("lane-1")).toBe(2));
    expect(applied.at(-1)).toEqual({ fps: 30, bitrateKbps: 0 });
    expect(server.metrics("lane-1")?.fps).toBe(30);

    // Local viewer leaves -> remote cap re-engages, and `noteActivity` preserves it.
    localAbort.abort();
    await localResp.body?.cancel().catch(() => {});
    await vi.waitFor(() => expect(server.clientCount("lane-1")).toBe(1));
    expect(applied.at(-1)).toEqual({ fps: 15, bitrateKbps: 520 });
    const countBeforeActivity = applied.length;
    server.noteActivity("lane-1");
    expect(applied).toHaveLength(countBeforeActivity);

    // Keyframe probe pokes the upstream TCP port without changing `clientCount` or rate cap.
    const connectionsBeforeProbe = upstreamConnections;
    server.requestKeyframe("lane-1");
    await vi.waitFor(() => expect(upstreamConnections).toBeGreaterThan(connectionsBeforeProbe));
    expect(server.clientCount("lane-1")).toBe(1);
    expect(applied).toHaveLength(countBeforeActivity);

    // Clearing the remote cap restores uncapped 30 fps (`bitrateKbps: 0`).
    server.setRemoteRateCap("lane-1", "viewer-a", null);
    expect(applied.at(-1)).toEqual({ fps: 30, bitrateKbps: 0 });
    expect(server.metrics("lane-1")?.fps).toBe(30);

    remoteAbort.abort();
    await remoteResp.body?.cancel().catch(() => {});
    await vi.waitFor(() => expect(server.clientCount("lane-1")).toBe(0));
  });

  it("backs off repeated keyframe probes 1/2/4/8s only when uncapped viewers exist and resets after a stable interval", async () => {
    let clockMs = 10_000;
    const upstream = await startUpstream(driverConfigRecord("avc1.640032"));
    cleanups.push(upstream.close);
    let lastProbeClosed: Promise<void> = Promise.resolve();
    const connectUpstream = vi.fn((port: number) => {
      const sock = netConnect({ host: "127.0.0.1", port });
      lastProbeClosed = new Promise<void>((resolve) => sock.once("close", () => resolve()));
      return sock;
    });
    const server = createMacDesktopStreamServer({ logger, now: () => clockMs, connectUpstream });
    cleanups.push(() => server.dispose());
    const transport = await server.start({ laneId: "lane-1", sourcePort: upstream.port, fps: 30, idleFps: 2 });

    // Attach 1 remote viewer (capped) + 1 local viewer (uncapped).
    const remoteAbort = new AbortController();
    const remoteResp = await fetch(ownerUrl(transport.url, "viewer-remote"), { signal: remoteAbort.signal });
    const localAbort = new AbortController();
    const localResp = await fetch(transport.url, { signal: localAbort.signal });
    await vi.waitFor(() => expect(server.clientCount("lane-1")).toBe(2));
    server.setRemoteRateCap("lane-1", "viewer-remote", { fps: 12, bitrateKbps: 400 });

    const expectProbe = async (deltaMs: number, shouldFire: boolean): Promise<void> => {
      clockMs += deltaMs;
      const before = connectUpstream.mock.calls.length;
      server.requestKeyframe("lane-1");
      if (shouldFire) {
        expect(connectUpstream).toHaveBeenCalledTimes(before + 1);
        await lastProbeClosed;
      } else {
        expect(connectUpstream).toHaveBeenCalledTimes(before);
      }
    };

    // First probe is immediate, then 1s -> 2s -> 4s -> 8s backoff while uncapped local viewer is present.
    await expectProbe(0, true);
    await expectProbe(999, false);
    await expectProbe(1, true);     // +1s
    await expectProbe(1_999, false);
    await expectProbe(1, true);     // +2s
    await expectProbe(3_999, false);
    await expectProbe(1, true);     // +4s
    await expectProbe(7_999, false);
    await expectProbe(1, true);     // +8s
    await expectProbe(7_999, false);
    await expectProbe(1, true);     // +8s cap

    // Stable 16s quiet interval resets backoff -> immediate probe, next allowed after 1s.
    await expectProbe(16_000, true);
    await expectProbe(1_000, true);

    // Once the uncapped local viewer leaves (all remaining viewers capped), probes stay at 1s.
    localAbort.abort();
    await localResp.body?.cancel().catch(() => {});
    await vi.waitFor(() => expect(server.clientCount("lane-1")).toBe(1));
    await expectProbe(1_000, true);
    await expectProbe(1_000, true);

    remoteAbort.abort();
    await remoteResp.body?.cancel().catch(() => {});
    await vi.waitFor(() => expect(server.clientCount("lane-1")).toBe(0));
  });

  it("keeps rejected bitrate resets pending with retry, reconciles timed-out caps with explicit reset, serializes async setRate, and fires onRateConfirmed after state updates", async () => {
    const upstream = await startUpstream(driverConfigRecord("avc1.640032"));
    cleanups.push(upstream.close);
    const calls: Array<{ fps: number; bitrateKbps?: number | null }> = [];
    const confirmedEvents: number[] = [];
    let rejectNextReset = false;
    let rejectFirstCap = false;
    let deferredFirst: { resolve: () => void; reject: (err: Error) => void } | null = null;
    let holdFirstCap = false;
    const server = createMacDesktopStreamServer({
      logger,
      setRate: ({ fps, bitrateKbps }) => {
        calls.push({ fps, ...(bitrateKbps !== undefined ? { bitrateKbps } : {}) });
        if (holdFirstCap && bitrateKbps === 520) {
          holdFirstCap = false;
          return new Promise<void>((resolve, reject) => { deferredFirst = { resolve, reject }; });
        }
        if (rejectFirstCap && bitrateKbps === 400) {
          rejectFirstCap = false;
          return new Promise<void>((resolve, reject) => { deferredFirst = { resolve, reject }; });
        }
        if (rejectNextReset && bitrateKbps === 0) {
          rejectNextReset = false;
          return Promise.reject(new Error("driver busy"));
        }
        return Promise.resolve();
      },
      onRateConfirmed: (laneId) => {
        confirmedEvents.push(server.metrics(laneId)?.fps ?? -1);
      },
    });
    cleanups.push(() => server.dispose());
    const transport = await server.start({ laneId: "lane-1", sourcePort: upstream.port, fps: 30, idleFps: 2 });

    // Attach 1 remote viewer; hold the async 520k cap in flight while an uncapped
    // local viewer attaches so the server must apply the reset strictly after cap settles.
    const remoteAbort = new AbortController();
    const remoteResp = await fetch(ownerUrl(transport.url, "viewer-a"), { signal: remoteAbort.signal });
    await vi.waitFor(() => expect(server.clientCount("lane-1")).toBe(1));
    holdFirstCap = true;
    server.setRemoteRateCap("lane-1", "viewer-a", { fps: 15, bitrateKbps: 520 });
    expect(calls).toEqual([{ fps: 15, bitrateKbps: 520 }]);
    // Unconfirmed async cap must not overwrite confirmed status fps yet.
    expect(server.metrics("lane-1")?.fps).toBe(30);
    expect(confirmedEvents).toEqual([]);

    const localAbort = new AbortController();
    const localResp = await fetch(transport.url, { signal: localAbort.signal });
    await vi.waitFor(() => expect(server.clientCount("lane-1")).toBe(2));
    // Reset waits in order until the in-flight 520k call settles; then fails once.
    expect(calls).toHaveLength(1);
    rejectNextReset = true;
    deferredFirst!.resolve();

    // After 520k confirms (15 fps) and reset rejects, confirmed fps remains 15,
    // and automatic retry re-sends `{ fps: 30, bitrateKbps: 0 }` and confirms 30 fps.
    await vi.waitFor(() => expect(calls).toEqual([
      { fps: 15, bitrateKbps: 520 },
      { fps: 30, bitrateKbps: 0 },
    ]));
    expect(server.metrics("lane-1")?.fps).toBe(15);
    expect(confirmedEvents).toEqual([15]);

    await vi.waitFor(() => expect(calls).toEqual([
      { fps: 15, bitrateKbps: 520 },
      { fps: 30, bitrateKbps: 0 },
      { fps: 30, bitrateKbps: 0 },
    ]), { timeout: 2_000 });
    expect(server.metrics("lane-1")?.fps).toBe(30);
    expect(confirmedEvents).toEqual([15, 30]);

    // Timeout/rejection on an in-flight cap after desired already reset to uncapped
    // (30/null == confirmed 30/null): must still mark driver state unknown and
    // reconcile with explicit `{ fps: 30, bitrateKbps: 0 }`.
    server.setRemoteRateCap("lane-1", "viewer-a", null);
    localAbort.abort();
    await localResp.body?.cancel().catch(() => {});
    await vi.waitFor(() => expect(server.clientCount("lane-1")).toBe(1));
    rejectFirstCap = true;
    server.setRemoteRateCap("lane-1", "viewer-a", { fps: 12, bitrateKbps: 400 });
    expect(calls.at(-1)).toEqual({ fps: 12, bitrateKbps: 400 });
    server.setRemoteRateCap("lane-1", "viewer-a", null); // desired back to 30 / null while 400k in flight
    deferredFirst!.reject(new Error("timeout"));
    await vi.waitFor(() => expect(calls.at(-1)).toEqual({ fps: 30, bitrateKbps: 0 }));
    await vi.waitFor(() => expect(confirmedEvents).toEqual([15, 30, 30]));

    remoteAbort.abort();
    await remoteResp.body?.cancel().catch(() => {});
    await vi.waitFor(() => expect(server.clientCount("lane-1")).toBe(0));
  });

  it("matches remote rate caps to attached owners so departed or unattached caps never slow local viewers or suppress backoff", async () => {
    let clockMs = 10_000;
    const upstreamSockets: Socket[] = [];
    const upstream = await startUpstream(driverConfigRecord("avc1.640032"));
    upstream.server.on("connection", (socket) => { upstreamSockets.push(socket); });
    cleanups.push(upstream.close);

    let lastProbeClosed: Promise<void> = Promise.resolve();
    const connectUpstream = vi.fn((port: number) => {
      const sock = netConnect({ host: "127.0.0.1", port });
      lastProbeClosed = new Promise<void>((resolve) => sock.once("close", () => resolve()));
      return sock;
    });
    const applied: Array<{ fps: number; bitrateKbps?: number | null }> = [];
    const server = createMacDesktopStreamServer({
      logger,
      now: () => clockMs,
      connectUpstream,
      setRate: ({ fps, bitrateKbps }) => {
        applied.push({ fps, ...(bitrateKbps !== undefined ? { bitrateKbps } : {}) });
      },
    });
    cleanups.push(() => server.dispose());
    const transport = await server.start({ laneId: "lane-1", sourcePort: upstream.port, fps: 30, idleFps: 2 });

    // Local viewer attaches alone; an unattached remote cap must not slow it down.
    const localAbort = new AbortController();
    const localResp = await fetch(transport.url, { signal: localAbort.signal });
    await vi.waitFor(() => expect(server.clientCount("lane-1")).toBe(1));
    await vi.waitFor(() => expect(upstreamSockets.length).toBe(1));
    server.setRemoteRateCap("lane-1", "viewer-unattached", { fps: 8, bitrateKbps: 250 });
    expect(applied).toEqual([]);
    expect(server.metrics("lane-1")?.fps).toBe(30);

    // Remote viewer attaches and sets a cap while the local viewer is present.
    const remoteAbort = new AbortController();
    const remoteResp = await fetch(ownerUrl(transport.url, "viewer-remote"), { signal: remoteAbort.signal });
    await vi.waitFor(() => expect(server.clientCount("lane-1")).toBe(2));
    await vi.waitFor(() => expect(upstreamSockets.length).toBeGreaterThanOrEqual(2));
    server.setRemoteRateCap("lane-1", "viewer-remote", { fps: 12, bitrateKbps: 400 });
    expect(applied).toEqual([]);

    // Remote viewer's upstream socket closes BEFORE its subscription clears the cap.
    // The remaining local viewer must stay at 30 fps (no intervening rate drop)
    // and keyframe probe backoff must remain active for the uncapped local viewer.
    const remoteUpstream = upstreamSockets[1]!;
    remoteUpstream.destroy();
    await vi.waitFor(() => expect(server.clientCount("lane-1")).toBe(1));
    expect(applied).toEqual([]);
    expect(server.metrics("lane-1")?.fps).toBe(30);

    const beforeFirstProbe = connectUpstream.mock.calls.length;
    server.requestKeyframe("lane-1");
    expect(connectUpstream).toHaveBeenCalledTimes(beforeFirstProbe + 1);
    await lastProbeClosed;
    clockMs += 1_000;
    server.requestKeyframe("lane-1");
    expect(connectUpstream).toHaveBeenCalledTimes(beforeFirstProbe + 2);
    await lastProbeClosed;
    // Backoff step increased to 2s because the local viewer is uncapped.
    clockMs += 1_000;
    server.requestKeyframe("lane-1");
    expect(connectUpstream).toHaveBeenCalledTimes(beforeFirstProbe + 2);

    // Two capped remote viewers (local leaves): when the slower one's upstream closes,
    // the lane immediately steps up to the remaining attached viewer's cap.
    localAbort.abort();
    await localResp.body?.cancel().catch(() => {});
    await remoteResp.body?.cancel().catch(() => {});
    await vi.waitFor(() => expect(server.clientCount("lane-1")).toBe(0));
    server.setRemoteRateCap("lane-1", "viewer-unattached", null);

    const countBeforeA = upstreamSockets.length;
    const aAbort = new AbortController();
    const aResp = await fetch(ownerUrl(transport.url, "viewer-a"), { signal: aAbort.signal });
    await vi.waitFor(() => expect(upstreamSockets.length).toBe(countBeforeA + 1));
    const bAbort = new AbortController();
    const bResp = await fetch(ownerUrl(transport.url, "viewer-b"), { signal: bAbort.signal });
    await vi.waitFor(() => expect(upstreamSockets.length).toBe(countBeforeA + 2));
    await vi.waitFor(() => expect(server.clientCount("lane-1")).toBe(2));
    const bUpstream = upstreamSockets[countBeforeA + 1]!;
    server.setRemoteRateCap("lane-1", "viewer-a", { fps: 15, bitrateKbps: 520 });
    server.setRemoteRateCap("lane-1", "viewer-b", { fps: 8, bitrateKbps: 250 });
    expect(applied.at(-1)).toEqual({ fps: 8, bitrateKbps: 250 });

    bUpstream.destroy();
    await vi.waitFor(() => expect(server.clientCount("lane-1")).toBe(1));
    expect(applied.at(-1)).toEqual({ fps: 15, bitrateKbps: 520 });

    aAbort.abort();
    bAbort.abort();
    await aResp.body?.cancel().catch(() => {});
    await bResp.body?.cancel().catch(() => {});
    await vi.waitFor(() => expect(server.clientCount("lane-1")).toBe(0));
  });

  it("stops reporting a lane once it is stopped", async () => {
    const upstream = await startUpstream(Buffer.from([1]));
    cleanups.push(upstream.close);
    const server = createMacDesktopStreamServer({ logger });
    cleanups.push(() => server.dispose());
    const transport = await server.start({ laneId: "lane-1", sourcePort: upstream.port });
    expect(server.isStreaming("lane-1")).toBe(true);
    expect(server.stop("lane-1")).toBe(true);
    expect(server.isStreaming("lane-1")).toBe(false);
    const after = await fetch(transport.url);
    expect(after.status).toBe(403);
    await after.arrayBuffer();
  });

  it("binds one server when two lanes start at the same time", async () => {
    const upstream = await startUpstream(Buffer.from([1]));
    cleanups.push(upstream.close);
    const info = vi.fn();
    const server = createMacDesktopStreamServer({ logger: { ...logger, info } });
    cleanups.push(() => server.dispose());
    const [first, second] = await Promise.all([
      server.start({ laneId: "lane-1", sourcePort: upstream.port }),
      server.start({ laneId: "lane-2", sourcePort: upstream.port }),
    ]);
    expect(info.mock.calls.filter(([event]) => event === "mac_desktop.stream_server_listening")).toHaveLength(1);
    expect(first.port).toBe(second.port);
    expect(server.port()).toBe(first.port);
  });

  it("ends a run no reader ever connected to after the zero-client grace", async () => {
    const upstream = await startUpstream(Buffer.from([1]));
    cleanups.push(upstream.close);
    const onZeroClients = vi.fn();
    const server = createMacDesktopStreamServer({ logger, onZeroClients });
    cleanups.push(() => server.dispose());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await server.start({ laneId: "lane-1", sourcePort: upstream.port });
      vi.advanceTimersByTime(2_999);
      expect(onZeroClients).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(onZeroClients).toHaveBeenCalledWith("lane-1");
    } finally {
      vi.useRealTimers();
    }
  });
});
