import { EventEmitter } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { CloudPhoneRevylTunnel, type RevylTunnelActivityRequest, type RevylTunnelActivityResponse, type RevylTunnelStartRequest } from "./cloudPhoneRevylTunnel";

async function listenHttp(handler: http.RequestListener): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as AddressInfo).port };
}

async function createMockRelay() {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const port = (wss.address() as AddressInfo).port;
  const connections: Array<{ ws: WebSocket; headers: http.IncomingHttpHeaders }> = [];
  const messages: Array<Record<string, unknown>> = [];
  const waiters: Array<(msg: Record<string, unknown>) => boolean> = [];

  wss.on("connection", (ws, req) => {
    connections.push({ ws, headers: req.headers });
    ws.on("message", (raw) => {
      const parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      messages.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i]!(parsed)) waiters.splice(i, 1);
      }
    });
  });

  const nextMessage = (predicate: (msg: Record<string, unknown>) => boolean, timeoutMs = 5_000): Promise<Record<string, unknown>> => {
    const existing = messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for relay message")), timeoutMs);
      waiters.push((msg) => {
        if (!predicate(msg)) return false;
        clearTimeout(timer);
        resolve(msg);
        return true;
      });
    });
  };

  return {
    wss,
    url: `ws://127.0.0.1:${port}/connect`,
    publicUrl: "https://relay.example/r/test",
    connections,
    messages,
    nextMessage,
    close: () => new Promise<void>((resolve) => {
      for (const conn of connections) conn.ws.terminate();
      wss.close(() => resolve());
    }),
  };
}

describe("CloudPhoneRevylTunnel", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it("authenticates relay connections, enforces tunnel key and selector, streams TCP bytes, reconnects on drain, and tears down cleanly", async () => {
    let localRequests = 0;
    const appServer = await listenHttp((req, res) => {
      localRequests += 1;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`ok:${req.method}:${req.url}`);
    });
    cleanups.push(() => new Promise<void>((resolve) => appServer.server.close(() => resolve())));

    const relay = await createMockRelay();
    cleanups.push(() => relay.close());

    const starts: RevylTunnelStartRequest[] = [];
    const activities: RevylTunnelActivityRequest[] = [];
    const stops: Array<{ tunnel_id: string }> = [];
    const revokes: string[] = [];

    const tunnel = new CloudPhoneRevylTunnel(
      appServer.port,
      "127.0.0.1",
      {
        createRelay: async () => ({
          provider: "revyl",
          relayId: "rel-1",
          publicUrl: relay.publicUrl,
          connectUrl: relay.url,
          connectToken: "tok-secret-1",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        }),
        heartbeatRelay: async () => ({ active: true }),
        revokeRelay: async (relayId) => { revokes.push(relayId); },
        tunnelStart: async (req) => { starts.push(req); },
        tunnelActivity: async (req): Promise<RevylTunnelActivityResponse> => {
          activities.push(req);
          return { active: true, tunnel_id: req.tunnel_id };
        },
        tunnelStop: async (req) => { stops.push(req); },
      },
      undefined,
      { heartbeatIntervalMs: 0, activityIntervalMs: 0, reconnectBaseMs: 20 },
    );
    cleanups.push(() => tunnel.stop());

    const phonePort = await tunnel.ready();
    expect(phonePort).toBe(appServer.port);
    expect(starts).toHaveLength(1);
    const startReq = starts[0]!;
    expect(startReq.relay_url).toBe(relay.publicUrl);
    expect(startReq.selectors).toEqual([`localhost:${appServer.port}`]);
    expect(startReq.key.length).toBeGreaterThanOrEqual(40);
    expect(startReq.tunnel_id).toBeTruthy();

    // Verify WS upgrade headers match Revyl's relay protocol.
    expect(relay.connections).toHaveLength(1);
    const conn = relay.connections[0]!;
    expect(conn.headers.authorization).toBe("Bearer tok-secret-1");
    expect(conn.headers["x-relay-agent-capabilities"]).toBe("drain-hint");

    // 1. Unauthorized key must be rejected with stream.error without dialing local server.
    conn.ws.send(JSON.stringify({
      kind: "ws.start",
      stream_id: "stream-bad-key",
      path: "/_revyl/tunnel/v1",
      query: `dst=localhost:${appServer.port}`,
      subprotocols: ["revyl-tunnel.v1"],
      headers: { "X-Revyl-Tunnel-Key": ["wrong-key"] },
    }));
    const badKeyErr = await relay.nextMessage((m) => m.kind === "stream.error" && m.stream_id === "stream-bad-key");
    expect(badKeyErr.message).toBe("tunnel stream refused");

    // 2. Wrong selector must also be rejected with stream.error without dialing local server.
    conn.ws.send(JSON.stringify({
      kind: "ws.start",
      stream_id: "stream-bad-dst",
      path: "/_revyl/tunnel/v1",
      query: "dst=localhost:9999",
      subprotocols: ["revyl-tunnel.v1"],
      headers: { "X-Revyl-Tunnel-Key": [startReq.key] },
    }));
    const badDstErr = await relay.nextMessage((m) => m.kind === "stream.error" && m.stream_id === "stream-bad-dst");
    expect(badDstErr.message).toBe("tunnel stream refused");
    expect(localRequests).toBe(0);

    // 3. Authorized stream connects to local HTTP server and relays request + response bytes.
    conn.ws.send(JSON.stringify({
      kind: "ws.start",
      stream_id: "stream-ok",
      path: "/_revyl/tunnel/v1",
      query: `dst=localhost:${appServer.port}`,
      subprotocols: ["revyl-tunnel.v1"],
      headers: { "X-Revyl-Tunnel-Key": [startReq.key] },
    }));
    const opened = await relay.nextMessage((m) => m.kind === "ws.opened" && m.stream_id === "stream-ok");
    expect(opened.subprotocol).toBe("revyl-tunnel.v1");

    const httpReq = "GET /hello HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n";
    conn.ws.send(JSON.stringify({
      kind: "ws.message",
      stream_id: "stream-ok",
      binary: true,
      body_chunk_b64: Buffer.from(httpReq, "utf8").toString("base64"),
    }));

    await relay.nextMessage((m) => m.kind === "ws.close" && m.stream_id === "stream-ok");
    const responseChunks = relay.messages
      .filter((m) => m.kind === "ws.message" && m.stream_id === "stream-ok" && typeof m.body_chunk_b64 === "string")
      .map((m) => Buffer.from(String(m.body_chunk_b64), "base64"));
    const responseText = Buffer.concat(responseChunks).toString("utf8");
    expect(responseText).toContain("HTTP/1.1 200 OK");
    expect(responseText).toContain("ok:GET:/hello");
    expect(localRequests).toBe(1);

    // 4. Ping receives pong.
    conn.ws.send(JSON.stringify({ kind: "ping" }));
    await relay.nextMessage((m) => m.kind === "pong");

    // 5. relay.drain triggers fast reconnect to relay without dropping the tunnel permanently.
    conn.ws.send(JSON.stringify({ kind: "relay.drain" }));
    await vi.waitFor(() => {
      expect(relay.connections.length).toBeGreaterThanOrEqual(2);
    });
    expect(await tunnel.ready()).toBe(appServer.port);

    // 6. Stop tears down worker tunnel_stop + revokes relay cleanly.
    tunnel.stop();
    await vi.waitFor(() => {
      expect(stops).toEqual([{ tunnel_id: startReq.tunnel_id }]);
      expect(revokes).toEqual(["rel-1"]);
    });
    expect(tunnel.status().state).toBe("closed");
  });

  it("stops cleanly without clobbering a replacement tunnel when tunnel_activity reports another tunnel_id", async () => {
    const appServer = await listenHttp((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    cleanups.push(() => new Promise<void>((resolve) => appServer.server.close(() => resolve())));

    const relay = await createMockRelay();
    cleanups.push(() => relay.close());

    const stops: Array<{ tunnel_id: string }> = [];
    const revokes: string[] = [];
    let onStoppedCalled = false;

    const tunnel = new CloudPhoneRevylTunnel(
      appServer.port,
      "127.0.0.1",
      {
        createRelay: async () => ({
          provider: "revyl",
          relayId: "rel-replace",
          publicUrl: relay.publicUrl,
          connectUrl: relay.url,
          connectToken: "tok-replace",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        }),
        heartbeatRelay: async () => ({ active: true }),
        revokeRelay: async (relayId) => { revokes.push(relayId); },
        tunnelStart: async () => {},
        tunnelActivity: async () => ({ active: true, tunnel_id: "some-newer-tunnel" }),
        tunnelStop: async (req) => { stops.push(req); },
      },
      () => { onStoppedCalled = true; },
      { heartbeatIntervalMs: 0, activityIntervalMs: 25 },
    );
    cleanups.push(() => tunnel.stop());

    await tunnel.ready();
    await vi.waitFor(() => {
      expect(onStoppedCalled).toBe(true);
    });
    // Must NOT call tunnel_stop on the worker (would kill the replacement tunnel), but MUST revoke its own relay.
    expect(stops).toEqual([]);
    expect(revokes).toEqual(["rel-replace"]);
  });

  it("re-attaches via tunnel_start if tunnel_activity reports the worker lost the tunnel", async () => {
    const appServer = await listenHttp((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    cleanups.push(() => new Promise<void>((resolve) => appServer.server.close(() => resolve())));

    const relay = await createMockRelay();
    cleanups.push(() => relay.close());

    let startCount = 0;
    let activityCalls = 0;

    const tunnel = new CloudPhoneRevylTunnel(
      appServer.port,
      "127.0.0.1",
      {
        createRelay: async () => ({
          provider: "revyl",
          relayId: "rel-reattach",
          publicUrl: relay.publicUrl,
          connectUrl: relay.url,
          connectToken: "tok-reattach",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        }),
        heartbeatRelay: async () => ({ active: true }),
        revokeRelay: async () => {},
        tunnelStart: async () => { startCount += 1; },
        tunnelActivity: async (req) => {
          activityCalls += 1;
          return activityCalls === 1
            ? { active: false, tunnel_id: req.tunnel_id }
            : { active: true, tunnel_id: req.tunnel_id };
        },
        tunnelStop: async () => {},
      },
      undefined,
      { heartbeatIntervalMs: 0, activityIntervalMs: 25 },
    );
    cleanups.push(() => tunnel.stop());

    await tunnel.ready();
    expect(startCount).toBe(1);
    await vi.waitFor(() => {
      expect(startCount).toBe(2);
    });
    expect(tunnel.status().state).toBe("open");
  });

  it("does not create duplicate reconnect loops or leak WebSockets after an error-then-close reconnect failure", async () => {
    class MockWs extends EventEmitter {
      readyState = 0;
      bufferedAmount = 0;
      closed = false;
      close(): void {
        this.closed = true;
        this.readyState = 3;
      }
      terminate(): void {
        this.closed = true;
        this.readyState = 3;
      }
      send(): void {}
    }
    const sockets: MockWs[] = [];
    const tunnel = new CloudPhoneRevylTunnel(
      9001,
      "127.0.0.1",
      {
        createRelay: async () => ({
          provider: "revyl",
          relayId: "rel-reconnect",
          publicUrl: "https://relay.example",
          connectUrl: "wss://relay.example/ws",
          connectToken: "tok",
          expiresAt: null,
        }),
        heartbeatRelay: async () => ({ active: true }),
        revokeRelay: async () => {},
        tunnelStart: async () => {},
        tunnelActivity: async () => ({ active: true }),
        tunnelStop: async () => {},
      },
      undefined,
      {
        heartbeatIntervalMs: 0,
        activityIntervalMs: 0,
        reconnectBaseMs: 10,
        createWebSocket: () => {
          const ws = new MockWs();
          sockets.push(ws);
          queueMicrotask(() => {
            if (sockets.length === 1) {
              ws.readyState = 1;
              ws.emit("open");
            } else if (sockets.length === 2) {
              // Error-then-close ordering during reconnect handshake.
              ws.emit("error", new Error("handshake failed"));
              ws.emit("close", 1006);
            } else {
              ws.readyState = 1;
              ws.emit("open");
            }
          });
          return ws as unknown as WebSocket;
        },
      },
    );
    cleanups.push(() => tunnel.stop());

    await tunnel.ready();
    expect(sockets.length).toBe(1);
    sockets[0]!.emit("close", 1006);
    await vi.waitFor(() => {
      expect(sockets.length).toBe(3);
      expect(tunnel.status().state).toBe("open");
    });
    expect(sockets.filter((ws) => !ws.closed && ws.readyState === 1)).toHaveLength(1);
    tunnel.stop();
    expect(sockets.filter((ws) => !ws.closed)).toHaveLength(0);
  });

  it("compensates late tunnel_start attachment when stop() cancels during attach", async () => {
    const relay = await createMockRelay();
    cleanups.push(() => relay.close());
    const stops: Array<{ tunnel_id: string }> = [];
    const revokes: string[] = [];
    let resolveAttach!: () => void;
    let attachStarted!: () => void;
    const attachStartedPromise = new Promise<void>((r) => { attachStarted = r; });

    const tunnel = new CloudPhoneRevylTunnel(
      9002,
      "127.0.0.1",
      {
        createRelay: async () => ({
          provider: "revyl",
          relayId: "rel-cancel-attach",
          publicUrl: relay.publicUrl,
          connectUrl: relay.url,
          connectToken: "tok",
          expiresAt: null,
        }),
        heartbeatRelay: async () => ({ active: true }),
        revokeRelay: async (id) => { revokes.push(id); },
        tunnelStart: async () => {
          attachStarted();
          await new Promise<void>((r) => { resolveAttach = r; });
        },
        tunnelActivity: async () => ({ active: true }),
        tunnelStop: async (req) => { stops.push(req); },
      },
      undefined,
      { heartbeatIntervalMs: 0, activityIntervalMs: 0 },
    );

    await attachStartedPromise;
    tunnel.stop();
    resolveAttach();
    await vi.waitFor(() => {
      expect(stops.length).toBeGreaterThanOrEqual(1);
      expect(revokes).toEqual(["rel-cancel-attach"]);
    });

    // Also compensate when tunnelStart rejects after stop() aborts the HTTP request (worker may already have processed it).
    const abortStops: Array<{ tunnel_id: string }> = [];
    let rejectAttach!: (err: Error) => void;
    let attach2Started!: () => void;
    const attach2StartedPromise = new Promise<void>((r) => { attach2Started = r; });
    const tunnel2 = new CloudPhoneRevylTunnel(
      9004,
      "127.0.0.1",
      {
        createRelay: async () => ({
          provider: "revyl",
          relayId: "rel-cancel-abort",
          publicUrl: relay.publicUrl,
          connectUrl: relay.url,
          connectToken: "tok",
          expiresAt: null,
        }),
        heartbeatRelay: async () => ({ active: true }),
        revokeRelay: async () => {},
        tunnelStart: async () => {
          attach2Started();
          await new Promise<void>((_r, reject) => { rejectAttach = reject; });
        },
        tunnelActivity: async () => ({ active: true }),
        tunnelStop: async (req) => { abortStops.push(req); },
      },
      undefined,
      { heartbeatIntervalMs: 0, activityIntervalMs: 0 },
    );
    await attach2StartedPromise;
    tunnel2.stop();
    rejectAttach(new Error("aborted"));
    await vi.waitFor(() => {
      expect(abortStops.length).toBeGreaterThanOrEqual(1);
    });
  });

  it("stops the tunnel when heartbeat reports active: false", async () => {
    const relay = await createMockRelay();
    cleanups.push(() => relay.close());
    let stopped = false;
    const tunnel = new CloudPhoneRevylTunnel(
      9003,
      "127.0.0.1",
      {
        createRelay: async () => ({
          provider: "revyl",
          relayId: "rel-hb-inactive",
          publicUrl: relay.publicUrl,
          connectUrl: relay.url,
          connectToken: "tok",
          expiresAt: null,
        }),
        heartbeatRelay: async () => ({ active: false }),
        revokeRelay: async () => {},
        tunnelStart: async () => {},
        tunnelActivity: async () => ({ active: true }),
        tunnelStop: async () => {},
      },
      () => { stopped = true; },
      { heartbeatIntervalMs: 15, activityIntervalMs: 0 },
    );
    cleanups.push(() => tunnel.stop());
    await tunnel.ready();
    await vi.waitFor(() => {
      expect(stopped).toBe(true);
    });
    expect(tunnel.status().state).toBe("closed");
  });
});
