import { EventEmitter } from "node:events";
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import type { DesktopPairedMachineCredentials } from "../../../shared/types/pairedRuntime";
import {
  encodeSyncEnvelope,
  parseSyncEnvelope,
  SYNC_RUNTIME_ONLY_CAPABILITY,
  wsDataToText,
} from "../sync/syncProtocol";
import { isPairedRuntimeRpcOverBudgetError, isPairedRuntimeSupersededError } from "./pairedRuntimeErrors";
import { classifyPairedRuntimeFailure } from "./pairedRuntimeRoutes";
import { RuntimeRpcClient } from "./runtimeRpcClient";
import {
  buildDesktopPairedHello,
  openSyncEnvelopeConnection,
  openSyncRuntimeTransport,
  withSyncRelayCorrelationId,
} from "./syncRuntimeTransport";

class FakeWebSocket extends EventEmitter {
  readyState = 0;
  bufferedAmount = 0;
  readonly rawSent: Array<string | Buffer> = [];

  constructor(
    private readonly onSend: (text: string, ws: FakeWebSocket) => void,
    autoOpen = true,
  ) {
    super();
    if (autoOpen) {
      queueMicrotask(() => {
        this.readyState = 1;
        this.emit("open");
      });
    }
  }

  send(data: string | Buffer): void {
    this.rawSent.push(data);
    this.onSend(data.toString(), this);
  }

  receive(data: string | Buffer): void {
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    queueMicrotask(() => this.emit("message", payload));
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    queueMicrotask(() => this.emit("close"));
  }

  /** The host closes the socket, with the code and reason `ws` reports. */
  peerClose(code: number, reason: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    queueMicrotask(() => this.emit("close", code, Buffer.from(reason, "utf8")));
  }
}

function credentials(): DesktopPairedMachineCredentials {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = pair.publicKey.export({ format: "jwk" }) as { x?: string; y?: string };
  const publicKey = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x!, "base64url"),
    Buffer.from(jwk.y!, "base64url"),
  ]).toString("base64");
  return {
    version: 1,
    hostIdentity: {
      deviceId: "host-1",
      siteId: "host-site-1",
      name: "Mac Studio",
      platform: "macOS",
      deviceType: "desktop",
    },
    machineKey: null,
    deviceId: "desktop-1",
    siteId: "desktop-site-1",
    deviceName: "My Mac",
    secret: "paired-secret",
    dpopPrivateKey: pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    dpopPublicKey: publicKey,
    endpoints: [],
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
}

describe("openSyncRuntimeTransport", () => {
  it("adds a validated correlation id without changing the stored endpoint", async () => {
    const correlationId = "123e4567-e89b-42d3-a456-426614174000";
    let openedEndpoint = "";
    const connection = await openSyncEnvelopeConnection({
      endpoint: "wss://relay.example/connect/machine",
      correlationId,
      createWebSocket: (endpoint) => {
        openedEndpoint = endpoint;
        const socket = new FakeWebSocket(() => {});
        socket.once("open", () => {
          socket.receive(JSON.stringify({ t: "accepted", v: 2 }));
          socket.receive(JSON.stringify({ t: "ready", v: 2 }));
        });
        return socket as unknown as WebSocket;
      },
    });

    expect(openedEndpoint).toBe(
      "wss://relay.example/connect/machine?ready=2&cid=123e4567-e89b-42d3-a456-426614174000",
    );
    expect(connection.endpoint).toBe("wss://relay.example/connect/machine");
    connection.close();
    expect(() => withSyncRelayCorrelationId(
      "wss://relay.example/connect/machine",
      "not-a-correlation-id",
    )).toThrow("canonical UUID v4");
  });

  it("appends ready=2&waitMs on relay /connect URLs and waits for accepted+ready before returning", async () => {
    let openedEndpoint = "";
    let socketRef: FakeWebSocket | null = null;
    const opening = openSyncEnvelopeConnection({
      endpoint: "wss://relay.example/connect/machine",
      relayWaitForHostMs: 30_000,
      createWebSocket: (endpoint) => {
        openedEndpoint = endpoint;
        socketRef = new FakeWebSocket(() => {});
        return socketRef as unknown as WebSocket;
      },
    });

    // Wait a tick for the open event to attach the ready-v2 listener.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(openedEndpoint).toBe("wss://relay.example/connect/machine?ready=2&waitMs=25000");

    let resolved = false;
    void opening.then(() => { resolved = true; });
    socketRef!.receive(JSON.stringify({ t: "accepted", v: 2 }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(resolved).toBe(false);

    socketRef!.receive(JSON.stringify({ t: "ready", v: 2 }));
    const connection = await opening;
    expect(resolved).toBe(true);
    expect(connection.endpoint).toBe("wss://relay.example/connect/machine");
    connection.close();
  });

  it("keeps a ready=2 socket silent until ready, however late the relay answers, and says hello to an older relay on a fresh socket", async () => {
    const dial = async (answerAfterMs: number | null) => {
      const dialed: string[] = [];
      const sockets: FakeWebSocket[] = [];
      const opening = openSyncEnvelopeConnection({
        endpoint: "wss://relay.example/connect/machine",
        relayWaitForHostMs: 10_000,
        createWebSocket: (endpoint) => {
          dialed.push(endpoint);
          // The relay's rule: a frame before "ready" on a ready=2 socket is refused.
          const ws = new FakeWebSocket((_text, socket) => {
            if (endpoint.includes("ready=2") && !ready) socket.peerClose(4510, "relay bridge not ready");
          }, false);
          let ready = false;
          sockets.push(ws);
          queueMicrotask(() => {
            ws.readyState = 1;
            ws.emit("open");
            if (answerAfterMs == null) return;
            const accept = () => ws.receive(JSON.stringify({ t: "accepted", v: 2 }));
            // 0 mirrors `ws` setSocket(): bytes in the HTTP 101 head are emitted
            // on nextTick, before the promise of `open` resumes.
            if (answerAfterMs === 0) process.nextTick(accept);
            else setTimeout(accept, answerAfterMs);
            setTimeout(() => {
              ready = true;
              ws.receive(JSON.stringify({ t: "ready", v: 2 }));
            }, answerAfterMs + 5_000);
          });
          return ws as unknown as WebSocket;
        },
      });
      let closed = false;
      const saidHello = opening.then((connection) => {
        connection.onClose(() => { closed = true; });
        connection.send("hello", {});
        return connection;
      });
      await vi.advanceTimersByTimeAsync(10_000);
      const connection = await saidHello;
      const result = { dialed, sent: sockets.map((ws) => ws.rawSent.length), closed };
      connection.close();
      return result;
    };
    vi.useFakeTimers();
    try {
      const ready = "wss://relay.example/connect/machine?ready=2&waitMs=10000";
      expect(await dial(0)).toEqual({ dialed: [ready], sent: [1], closed: false });
      // 150 ms each way and one lost packet.
      expect(await dial(900)).toEqual({ dialed: [ready], sent: [1], closed: false });
      expect(await dial(null)).toEqual({
        dialed: [ready, "wss://relay.example/connect/machine"],
        sent: [0, 1],
        closed: false,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("adds an ephemeral account proof only to the relay hello", () => {
    const paired = credentials();
    const hello = buildDesktopPairedHello(paired, {
      appVersion: "1.2.3",
      relayAccountToken: "short-lived-clerk-token",
    });

    expect(hello.auth).toMatchObject({
      kind: "paired",
      relayAccountToken: "short-lived-clerk-token",
    });
    expect(paired).not.toHaveProperty("relayAccountToken");
  });

  it("does not construct a WebSocket for an already-cancelled attempt", async () => {
    const controller = new AbortController();
    controller.abort(new Error("cancel before connect"));
    let constructed = false;

    await expect(openSyncEnvelopeConnection({
      endpoint: "ws://offline.test",
      signal: controller.signal,
      createWebSocket: () => {
        constructed = true;
        return new FakeWebSocket(() => {}) as unknown as WebSocket;
      },
    })).rejects.toThrow("cancel before connect");
    expect(constructed).toBe(false);
  });

  it("cancels a paired WebSocket attempt that never opens", async () => {
    const controller = new AbortController();
    const socket = new FakeWebSocket(() => {}, false);
    const opening = openSyncEnvelopeConnection({
      endpoint: "ws://offline.test",
      connectTimeoutMs: 30_000,
      signal: controller.signal,
      createWebSocket: () => socket as unknown as WebSocket,
    });

    controller.abort(new Error("cancel offline target"));

    await expect(opening).rejects.toThrow("cancel offline target");
    expect(socket.readyState).toBe(3);
  });

  it("cancels a paired authentication wait after the WebSocket opens", async () => {
    const controller = new AbortController();
    const socket = new FakeWebSocket(() => {});
    const paired = credentials();
    const startedAt = Date.now();
    const opening = openSyncRuntimeTransport({
      credentials: paired,
      endpoint: "ws://auth-stall.test",
      connectTimeoutMs: 30_000,
      authTimeoutMs: 30_000,
      signal: controller.signal,
      createWebSocket: () => socket as unknown as WebSocket,
    });

    const timer = setTimeout(() => controller.abort(new Error("cancel stalled authentication")), 25);
    await expect(opening).rejects.toThrow("cancel stalled authentication");
    clearTimeout(timer);

    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(socket.readyState).toBe(3);
  });

  it("authenticates from saved paired credentials without an account token and opens RPC", async () => {
    let observedHello: Record<string, unknown> | null = null;
    let observedChannelId: string | null = null;
    const createWebSocket = () => new FakeWebSocket((text, ws) => {
        const envelope = parseSyncEnvelope(wsDataToText(text));
        if (envelope.type === "hello") {
          observedHello = envelope.payload as Record<string, unknown>;
          ws.receive(encodeSyncEnvelope({
            type: "hello_ok",
            requestId: envelope.requestId,
            payload: {
              peer: (envelope.payload as { peer: unknown }).peer,
              brain: {
                deviceId: "host-1",
                deviceName: "Mac Studio",
                platform: "macOS",
                deviceType: "desktop",
                siteId: "host-site-1",
                dbVersion: 0,
              },
              serverDbVersion: 0,
              heartbeatIntervalMs: 5_000,
              pollIntervalMs: 1_500,
              features: { rpcChannel: true, portForward: true },
            },
          }));
          return;
        }
        if (envelope.type === "rpc_open") {
          observedChannelId = (envelope.payload as { channelId: string }).channelId;
          return;
        }
        if (envelope.type !== "rpc_data") return;
        const payload = envelope.payload as { channelId: string; data: string };
        const request = JSON.parse(Buffer.from(payload.data, "base64").toString("utf8").trim()) as {
          id: number;
          method: string;
        };
        expect(request.method).toBe("ade/initialize");
        const response = Buffer.from(`${JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: { runtimeInfo: { name: "ade-rpc", multiProject: true } },
        })}\n`, "utf8");
        const split = 23;
        for (const part of [response.subarray(0, split), response.subarray(split)]) {
          ws.receive(encodeSyncEnvelope({
            type: "rpc_data",
            payload: {
              channelId: payload.channelId,
              data: part.toString("base64"),
            },
          }));
        }
    }) as unknown as WebSocket;

    const paired = credentials();
    paired.endpoints = ["ws://sync.test"];
    const transport = await openSyncRuntimeTransport({
      credentials: paired,
      channelId: "runtime-test",
      connectTimeoutMs: 2_000,
      authTimeoutMs: 2_000,
      createWebSocket,
    });
    const client = new RuntimeRpcClient(transport, 2_000);

    await expect(client.initialize("desktop-test", "1.2.3")).resolves.toEqual({
      runtimeInfo: { name: "ade-rpc", multiProject: true },
    });
    expect(observedChannelId).toBe("runtime-test");
    expect(observedHello).toMatchObject({
      peer: {
        deviceType: "desktop",
        deviceId: "desktop-1",
        capabilities: expect.arrayContaining([SYNC_RUNTIME_ONLY_CAPABILITY]),
      },
      auth: {
        kind: "paired",
        deviceId: "desktop-1",
        secret: "paired-secret",
        dpop: {
          publicKey: paired.dpopPublicKey,
          timestamp: expect.any(Number),
          nonce: expect.any(String),
          signature: expect.any(String),
        },
      },
    });
    expect((observedHello as unknown as { auth?: Record<string, unknown> }).auth).not.toHaveProperty(
      "accountToken",
    );
    client.close();
    expect(transport.connection.endpoint).toBe("ws://sync.test/");
    expect(transport.connection).toBeDefined();
  });

  /**
   * The host closes one RPC channel when a reply would pass its send budget.
   * The client must tell that apart from a lost machine, or every oversized
   * event drain turns the connection dot red. Newer hosts send a code; older
   * hosts send only this one reason.
   */
  it.each([
    ["the close code", { code: "rpc_over_budget", reason: "Runtime RPC channel fell behind the sync connection." }, true],
    ["the reason an older host sends", { reason: "Runtime RPC channel fell behind the sync connection." }, true],
    ["any other close", { reason: "Too many open runtime channels." }, false],
  ])("types an RPC channel close from %s", async (_label, closePayload, overBudget) => {
    const createWebSocket = () => new FakeWebSocket((text, ws) => {
      const envelope = parseSyncEnvelope(wsDataToText(text));
      if (envelope.type === "hello") {
        ws.receive(encodeSyncEnvelope({
          type: "hello_ok",
          requestId: envelope.requestId,
          payload: {
            peer: (envelope.payload as { peer: unknown }).peer,
            brain: {
              deviceId: "host-1",
              deviceName: "Mac Studio",
              platform: "macOS",
              deviceType: "desktop",
              siteId: "host-site-1",
              dbVersion: 0,
            },
            serverDbVersion: 0,
            heartbeatIntervalMs: 5_000,
            pollIntervalMs: 1_500,
            features: { rpcChannel: true, portForward: true },
          },
        }));
        return;
      }
      if (envelope.type !== "rpc_data") return;
      const payload = envelope.payload as { channelId: string };
      ws.receive(encodeSyncEnvelope({
        type: "rpc_close",
        payload: { channelId: payload.channelId, ...closePayload },
      }));
    }) as unknown as WebSocket;

    const paired = credentials();
    paired.endpoints = ["ws://sync.test"];
    const transport = await openSyncRuntimeTransport({
      credentials: paired,
      channelId: "runtime-over-budget",
      connectTimeoutMs: 2_000,
      authTimeoutMs: 2_000,
      createWebSocket,
    });
    const client = new RuntimeRpcClient(transport, 2_000);

    const failure = await client.call("ade/actions/call", { name: "stream_events" }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(isPairedRuntimeRpcOverBudgetError(failure)).toBe(overBudget);
    client.close();
  });

  /**
   * The host closes an older connection when a newer one from the same device
   * authenticates. Before, every such close read "connection closed", and two
   * clients sharing one pairing took the machine from each other every few
   * seconds with nothing in the message to say why.
   */
  it.each([
    ["the host's supersede close", 4000, "Superseded by a newer connection for this device", true, /4000: Superseded/],
    // The tunnel relay also uses 4000, for "partner closed". Code alone is not enough.
    ["a relay close that reuses 4000", 4000, "Partner closed", false, /4000: Partner closed/],
    ["an abnormal close", 1006, "", false, /closed by the other machine or the network \(1006\)/],
  ])("names the cause of %s", async (_label, code, reason, superseded, message) => {
    let socket: FakeWebSocket | null = null;
    const createWebSocket = () => {
      socket = new FakeWebSocket((text, ws) => {
        const envelope = parseSyncEnvelope(wsDataToText(text));
        if (envelope.type === "hello") {
          ws.receive(encodeSyncEnvelope({
            type: "hello_ok",
            requestId: envelope.requestId,
            payload: {
              peer: (envelope.payload as { peer: unknown }).peer,
              brain: {
                deviceId: "host-1",
                deviceName: "Mac Studio",
                platform: "macOS",
                deviceType: "desktop",
                siteId: "host-site-1",
                dbVersion: 0,
              },
              serverDbVersion: 0,
              heartbeatIntervalMs: 5_000,
              pollIntervalMs: 1_500,
              features: { rpcChannel: true, portForward: true },
            },
          }));
          return;
        }
        if (envelope.type === "rpc_data") ws.peerClose(code, reason);
      });
      return socket as unknown as WebSocket;
    };

    const paired = credentials();
    paired.endpoints = ["ws://sync.test"];
    const transport = await openSyncRuntimeTransport({
      credentials: paired,
      channelId: "runtime-superseded",
      connectTimeoutMs: 2_000,
      authTimeoutMs: 2_000,
      createWebSocket,
    });
    const client = new RuntimeRpcClient(transport, 2_000);

    const failure = await client.call("ade/actions/call", { name: "stream_events" }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(message);
    expect(isPairedRuntimeSupersededError(failure)).toBe(superseded);
    client.close();
  });

  it("gives every close callback the same close info, also one added after the close", async () => {
    const createWebSocket = () => new FakeWebSocket((text, ws) => {
      const envelope = parseSyncEnvelope(wsDataToText(text));
      if (envelope.type !== "hello") return;
      ws.receive(encodeSyncEnvelope({
        type: "hello_ok",
        requestId: envelope.requestId,
        payload: {
          peer: (envelope.payload as { peer: unknown }).peer,
          brain: {
            deviceId: "host-1",
            deviceName: "Mac Studio",
            platform: "macOS",
            deviceType: "desktop",
            siteId: "host-site-1",
            dbVersion: 0,
          },
          serverDbVersion: 0,
          heartbeatIntervalMs: 5_000,
          pollIntervalMs: 1_500,
          features: { rpcChannel: true, portForward: true },
        },
      }));
    }) as unknown as WebSocket;

    const paired = credentials();
    paired.endpoints = ["ws://sync.test"];
    const transport = await openSyncRuntimeTransport({
      credentials: paired,
      channelId: "runtime-local-close",
      connectTimeoutMs: 2_000,
      authTimeoutMs: 2_000,
      createWebSocket,
    });
    const onClose = transport.onClose;
    if (!onClose) throw new Error("The sync transport reports its close.");
    const early: unknown[] = [];
    onClose((info) => early.push(info));
    transport.close();
    const late = await new Promise<unknown>((resolve) => onClose(resolve));

    // The same words `describeSyncConnectionClose` gives any other close.
    expect(early).toEqual([{ detail: "closed by this computer (1000: Desktop RPC client closed.)" }]);
    expect(late).toBe(early[0]);
  });

  // A saved address can come to reach a different machine (another ADE on the
  // same port, a reused LAN address). Only the paired host's own rejection
  // may read as "pair it again"; anything another machine says is "identity",
  // which also makes the dial order forget the address.
  it.each([
    {
      name: "another host accepts the hello",
      reply: { type: "hello_ok", host: "replacement-host" },
      failure: "identity",
    },
    {
      name: "another host rejects the pairing",
      reply: { type: "hello_error", host: "replacement-host" },
      failure: "identity",
    },
    {
      name: "another host asks for a relay sign-in",
      reply: { type: "hello_error", host: "replacement-host", code: "relay_account_required" },
      failure: "identity",
    },
    {
      name: "the paired host rejects the pairing",
      reply: { type: "hello_error", host: "host-1" },
      failure: "pairing",
    },
    {
      name: "a host too old to name itself rejects the pairing",
      reply: { type: "hello_error", host: null },
      failure: "pairing",
    },
  ] as const)("classifies a refused hello when $name", async ({ reply, failure }) => {
    const socket = new FakeWebSocket((text, ws) => {
      const envelope = parseSyncEnvelope(wsDataToText(text));
      if (envelope.type !== "hello") return;
      ws.receive(encodeSyncEnvelope(reply.type === "hello_ok"
        ? {
          type: "hello_ok",
          requestId: envelope.requestId,
          payload: {
            peer: (envelope.payload as { peer: unknown }).peer,
            brain: {
              deviceId: reply.host,
              deviceName: "Different Mac",
              platform: "macOS",
              deviceType: "desktop",
              siteId: "replacement-site",
              dbVersion: 0,
            },
            serverDbVersion: 0,
            heartbeatIntervalMs: 5_000,
            pollIntervalMs: 1_500,
            features: { rpcChannel: true, portForward: true },
          },
        }
        : {
          type: "hello_error",
          requestId: envelope.requestId,
          payload: {
            code: "code" in reply ? reply.code : "repair_required",
            message: "This device is not paired with this machine. Pair it again.",
            ...(reply.host ? { host: { deviceId: reply.host, name: "Some Mac" } } : {}),
          },
        }));
    });

    const error = await openSyncRuntimeTransport({
      credentials: credentials(),
      endpoint: "ws://replacement.test",
      createWebSocket: () => socket as unknown as WebSocket,
    }).then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(classifyPairedRuntimeFailure(error)).toBe(failure);
    expect(socket.readyState).toBe(3);
  });

  it("advertises binary envelopes and deflate, decodes ADE1 binary frames, skips app gzip under permessage-deflate, and appends ready=2 on Relay", async () => {
    const {
      encodeSyncEnvelopeFrames,
      SYNC_BINARY_ENVELOPES_CAPABILITY,
    } = await import("../sync/syncProtocol");
    const hello = buildDesktopPairedHello(credentials());
    expect(hello.peer.capabilities).toContain(SYNC_BINARY_ENVELOPES_CAPABILITY);
    expect(hello.compression).toEqual(["deflate"]);

    let openedEndpoint = "";
    const sentFrames: unknown[] = [];
    const socket = new FakeWebSocket((frame) => { sentFrames.push(frame); });
    (socket as unknown as { extensions: string }).extensions = "permessage-deflate";

    const opening = openSyncEnvelopeConnection({
      endpoint: "wss://relay.example/connect/machine-1",
      createWebSocket: (endpoint) => {
        openedEndpoint = endpoint;
        return socket as unknown as WebSocket;
      },
    });
    // Relay /connect/ URLs always negotiate ready=2 even without relayWaitForHostMs.
    expect(openedEndpoint).toBe("wss://relay.example/connect/machine-1?ready=2");
    socket.receive(JSON.stringify({ t: "accepted", v: 2 }));
    socket.receive(JSON.stringify({ t: "ready", v: 2 }));
    const connection = await opening;

    // Outbound send skips app-level gzip when ws.extensions has permessage-deflate.
    connection.send("rpc_data", { channelId: "c1", data: "A".repeat(4_096) });
    expect(sentFrames).toHaveLength(1);
    const parsedOut = JSON.parse(String(sentFrames[0])) as { compression: string; payloadEncoding: string };
    expect(parsedOut.compression).toBe("none");
    expect(parsedOut.payloadEncoding).toBe("json");

    // Inbound binary ADE1 compressed envelope decodes cleanly.
    const received: unknown[] = [];
    connection.onEnvelope((env) => received.push(env));
    const binaryFrames = encodeSyncEnvelopeFrames({
      type: "rpc_data",
      payload: { channelId: "c1", data: "B".repeat(4_096) },
      compressionCodec: "deflate",
      binaryFrames: true,
    });
    expect(Buffer.isBuffer(binaryFrames[0])).toBe(true);
    socket.receive(binaryFrames[0]!);
    await Promise.resolve();
    expect(received).toHaveLength(1);
    expect((received[0] as { type: string; payload: { data: string } }).payload.data).toBe("B".repeat(4_096));
    connection.close();
  });

  it("sends compressed outbound ADE1 binary frames after binaryEnvelopes hello_ok and derives /prewarm URLs", async () => {
    const { deriveRelayPrewarmUrl, openPairedSyncConnection } = await import("./syncRuntimeTransport");
    const { parseSyncEnvelopeFrame } = await import("../sync/syncProtocol");

    const hexKey = "a".repeat(48);
    expect(deriveRelayPrewarmUrl(`wss://relay.example/connect/${hexKey}?ready=2`)).toBe(`https://relay.example/prewarm/${hexKey}`);
    expect(deriveRelayPrewarmUrl("wss://relay.example/connect/g1.guest-token")).toBeNull();

    const socket = new FakeWebSocket((frame) => {
      if (socket.rawSent.length === 1) {
        const hello = parseSyncEnvelopeFrame(frame);
        socket.receive(encodeSyncEnvelope({
          type: "hello_ok",
          requestId: hello.requestId,
          payload: {
            brain: { deviceId: "host-1", deviceName: "Cloud Box", platform: "linux", siteId: "host-site-1" },
            compression: { codec: "deflate" },
            features: { rpcChannel: true, portForward: true, binaryEnvelopes: true },
          },
        }));
      }
    });
    const authed = await openPairedSyncConnection({
      endpoint: "wss://relay.example/sync",
      credentials: credentials(),
      createWebSocket: () => socket as unknown as WebSocket,
    });
    authed.send("rpc_data", { channelId: "c1", data: "Z".repeat(4_096) });
    expect(Buffer.isBuffer(socket.rawSent[1])).toBe(true);
    expect((parseSyncEnvelopeFrame(socket.rawSent[1]).payload as { data: string }).data).toBe("Z".repeat(4_096));
    authed.close();
  });

  it("fast-fails non-waiting relay ready after RELAY_READY_TIMEOUT_MS instead of waiting 10s", async () => {
    const { RELAY_READY_TIMEOUT_MS } = await import("./syncRuntimeTransport");
    vi.useFakeTimers();
    try {
      const stalledSocket = new FakeWebSocket(() => {});
      const opening = openSyncEnvelopeConnection({
        endpoint: `wss://relay.example/connect/${"a".repeat(48)}`,
        connectTimeoutMs: 10_000,
        createWebSocket: () => stalledSocket as unknown as WebSocket,
      });
      stalledSocket.receive(JSON.stringify({ t: "accepted", v: 2 }));
      const settled = opening.then(() => "ok", (err: Error) => err.message);
      await vi.advanceTimersByTimeAsync(RELAY_READY_TIMEOUT_MS);
      await expect(settled).resolves.toContain(`after ${RELAY_READY_TIMEOUT_MS}ms`);
    } finally {
      vi.useRealTimers();
    }
  });
});
