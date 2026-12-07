import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { CONTROL_JSON_INITIAL_PING_DELAY_MS, createSyncTunnelClientService, makeBufferedForwarder, MAX_BUFFERED_TUNNEL_BYTES, MAX_PENDING_TUNNEL_BYTES, MAX_RELAY_WEBSOCKET_FRAME_BYTES, parseControlMessage, CONTROL_REPLACED_RETRY_BASE_MS, MAX_CONTROL_REPLACED_REATTEMPTS, RELAY_CLOSE_BRIDGE_REJECTED, RELAY_CLOSE_CONTROL_REPLACED, RELAY_CLOSE_FORWARD_FAILED, RELAY_CLOSE_HOST_UNAVAILABLE, RELAY_CONTROL_REPLACED_MESSAGE, RELAY_IDENTITY_ROTATION_CAPPED_MESSAGE, RELAY_READY_VERSION, RELAY_SELF_PROBE_DEBOUNCE_MS } from "./syncTunnelClientService";
import type { SyncLoopbackProbeResult } from "./syncLoopbackProbe";
import type { SyncCloudRelayStore } from "./syncCloudRelayStore";
import { createSharedSyncListener } from "./sharedSyncListener";

// syncCloudRelayStore itself (legacy-field cleanup, identity mint, URL
// derivation, signature builders) is covered in syncCloudRelayStore.test.ts.

function fakeStore(relayUrl = "https://relay.example.com"): SyncCloudRelayStore {
  let identity = { machineKey: "a".repeat(32), secret: "b".repeat(48) };
  return {
    getConfig: () => identity,
    getMachineIdentity: () => identity,
    getRelayUrl: () => relayUrl,
    setRelayUrl: () => identity,
    getRelayWssUrl: () => `wss://relay.example.com/connect/${identity.machineKey}`,
    rotateMachineIdentity: (expectedMachineKey: string) => {
      const rotated = identity.machineKey === expectedMachineKey;
      if (rotated) identity = { machineKey: "c".repeat(32), secret: "d".repeat(48) };
      return { config: identity, rotated, budgetExhausted: false, rotationsInWindow: rotated ? 1 : 0 };
    },
  } as unknown as SyncCloudRelayStore;
}

function epochFromControlUrl(requestUrl: string | undefined): string {
  const epoch = new URL(requestUrl ?? "/", "http://relay.invalid").searchParams.get("epoch");
  if (!epoch) throw new Error("expected epoch control registration");
  return epoch;
}

function epochOpen(requestUrl: string | undefined, id: string): string {
  return JSON.stringify({
    t: "open",
    id,
    epoch: epochFromControlUrl(requestUrl),
    readyVersion: RELAY_READY_VERSION,
  });
}

class StubWebSocket extends EventEmitter {
  readyState: number = WebSocket.CONNECTING;
  bufferedAmount = 0;
  readonly sent: string[] = [];
  readonly closes: Array<{ code: number; reason: string }> = [];
  sendCallbackError: Error | null = null;
  terminateCalls = 0;

  constructor(readonly url: string) {
    super();
  }

  open(): void {
    this.readyState = WebSocket.OPEN;
    this.emit("open");
  }

  receive(value: string): void {
    this.emit("message", Buffer.from(value));
  }

  remoteClose(code = 4505, reason = "control replaced"): void {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.emit("close", code, Buffer.from(reason));
  }

  send(
    data: unknown,
    optionsOrCallback?: unknown,
    callback?: (error?: Error) => void,
  ): void {
    if (this.readyState !== WebSocket.OPEN) throw new Error("cannot send on a closed test socket");
    const done = typeof optionsOrCallback === "function" ? optionsOrCallback : callback;
    const error = this.sendCallbackError;
    this.sendCallbackError = null;
    if (!error) this.sent.push(String(data));
    (done as ((error?: Error) => void) | undefined)?.(error ?? undefined);
  }

  ping(): void {}

  close(code = 1000, reason = ""): void {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSING;
    this.closes.push({ code, reason });
    queueMicrotask(() => {
      this.readyState = WebSocket.CLOSED;
      this.emit("close", code, Buffer.from(reason));
    });
  }

  terminate(): void {
    this.terminateCalls += 1;
    this.close(1006, "terminated");
  }
}

describe("parseControlMessage", () => {
  it("rejects an open envelope with a malformed id", () => {
    expect(parseControlMessage(JSON.stringify({ t: "open", id: "not hex!" }))).toBeNull();
    expect(parseControlMessage(JSON.stringify({ t: "open" }))).toBeNull();
    expect(parseControlMessage(JSON.stringify({ t: "open", id: "abcdef01", epoch: "short" }))).toBeNull();
    expect(parseControlMessage(JSON.stringify({
      t: "open",
      id: "abcdef01",
      epoch: "e".repeat(32),
      readyVersion: 99,
    }))).toBeNull();
  });
});

describe("makeBufferedForwarder", () => {
  it("bounds pre-open buffering by aggregate bytes across both directions", () => {
    const first = new StubWebSocket("ws://first");
    const second = new StubWebSocket("ws://second");
    const onFailure = vi.fn();
    const forward = makeBufferedForwarder(onFailure);
    const firstBytes = Math.floor(MAX_PENDING_TUNNEL_BYTES / 2);

    forward(first as unknown as WebSocket, Buffer.alloc(firstBytes), true);
    forward(second as unknown as WebSocket, Buffer.alloc(MAX_PENDING_TUNNEL_BYTES - firstBytes), true);
    forward(first as unknown as WebSocket, Buffer.from([1]), true);

    expect(onFailure).toHaveBeenCalledOnce();
    expect(onFailure).toHaveBeenCalledWith("bridge frame buffer overflow");
    expect(first.sent).toEqual([]);
    expect(second.sent).toEqual([]);
  });

  it("rejects a large frame behind queued bytes and any frame above the protocol limit", () => {
    const queuedTarget = new StubWebSocket("ws://queued-large-frame");
    queuedTarget.open();
    queuedTarget.bufferedAmount = 1;
    const queuedFailure = vi.fn();
    const forwardQueued = makeBufferedForwarder(queuedFailure);

    forwardQueued(
      queuedTarget as unknown as WebSocket,
      Buffer.alloc(MAX_BUFFERED_TUNNEL_BYTES + 1),
      true,
    );

    expect(queuedFailure).toHaveBeenCalledOnce();
    expect(queuedFailure).toHaveBeenCalledWith("bridge send buffer overflow");
    expect(queuedTarget.sent).toEqual([]);

    const oversizedTarget = new StubWebSocket("ws://oversized-frame");
    oversizedTarget.open();
    const oversizedFailure = vi.fn();
    const forwardOversized = makeBufferedForwarder(oversizedFailure);

    forwardOversized(
      oversizedTarget as unknown as WebSocket,
      Buffer.alloc(MAX_RELAY_WEBSOCKET_FRAME_BYTES + 1),
      true,
    );

    expect(oversizedFailure).toHaveBeenCalledOnce();
    expect(oversizedFailure).toHaveBeenCalledWith("bridge frame too large");
    expect(oversizedTarget.sent).toEqual([]);
  });
});

describe("createSyncTunnelClientService", () => {
  // Regression: the tunnel client is cached one-per-machine and built by
  // whichever runtime bootstrapped first — regularly a scope that owns no
  // listener (headless one-shot, embedded fallback). The accessors and the
  // loopback retry hook captured in that closure then read null for the life
  // of the process, so the bridge never validated and Relay stayed
  // fail-closed even though the real listener was bound and healthy.
  it("validates the bridge when the host attaches a listener the constructor never saw", async () => {
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const relay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve, reject) => {
      relay.once("listening", resolve);
      relay.once("error", reject);
    });
    const address = relay.address();
    const relayPort = typeof address === "object" && address ? address.port : 0;
    relay.on("connection", (socket, request) => {
      if ((request.url ?? "").startsWith("/connect/")) {
        socket.send(JSON.stringify({ t: "accepted", v: 2 }));
        socket.send(JSON.stringify({ t: "ready", v: 2 }));
      }
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, { status: 204 });
    // Built by a runtime with no listener: every accessor is null, and no
    // loopback subscription is possible.
    const service = createSyncTunnelClientService({
      getSyncPort: () => null,
      getExpectedLoopbackNonce: () => null,
      getRelayBridgeProof: () => null,
      configStore: fakeStore(`http://127.0.0.1:${relayPort}`),
    });

    try {
      await service.start();
      await vi.waitFor(() => {
        expect(service.getStatus().connected).toBe(true);
      });
      expect(service.getStatus().relayBridgeValidated).toBe(false);

      const syncPort = await listener.ensureListening([0]);
      // The host runtime hands over the listener it owns. Before the fix this
      // had no way in, and the client stayed pinned to the null accessors.
      service.attachHostListener(listener);

      await vi.waitFor(() => {
        expect(service.getStatus()).toMatchObject({
          connected: true,
          relayBridgeValidated: true,
          validatedPort: syncPort,
        });
      });
    } finally {
      await service.dispose();
      globalThis.fetch = originalFetch;
      await listener.close();
      await new Promise<void>((resolve) => relay.close(() => resolve()));
    }
  });

  it("keeps Relay offline signed out or turned off, resumes when allowed, and closes when token refresh fails", async () => {
    const relay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve, reject) => {
      relay.once("listening", resolve);
      relay.once("error", reject);
    });
    const address = relay.address();
    const relayPort = typeof address === "object" && address ? address.port : 0;
    let signedIn = false;
    let leaseValid = true;
    let relayEnabled = true;
    let connections = 0;
    let closes = 0;
    // Sign-in, sign-out and the relay setting arrive as events, as in
    // production; the backstop poll is longer than the 1 s the owner is
    // promised, so only the event path can meet the relay-off deadline.
    const eligibilityListeners = new Set<() => void>();
    const emitEligibilityChange = () => {
      for (const listener of eligibilityListeners) listener();
    };
    let leaseChecks = 0;
    relay.on("connection", (socket) => {
      connections += 1;
      socket.on("close", () => {
        closes += 1;
      });
    });
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    globalThis.fetch = fetchMock;
    const service = createSyncTunnelClientService({
      getSyncPort: () => 8787,
      getRelayBridgeProof: () => "e".repeat(43),
      isAccountSignedIn: () => signedIn,
      getAccountLease: async () => {
        leaseChecks += 1;
        return signedIn && leaseValid ? { userId: "relay-owner" } : null;
      },
      configStore: { ...fakeStore(`http://127.0.0.1:${relayPort}`), isRelayEnabled: () => relayEnabled },
      subscribeEligibilityChanges: (listener) => {
        eligibilityListeners.add(listener);
        return () => eligibilityListeners.delete(listener);
      },
      accountStatusPollMs: 2_000,
    });

    try {
      await service.start();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(service.getStatus()).toMatchObject({
        connected: false,
        activeTunnels: 0,
        lastError: "Sign in to DAEX to use DAEX Relay.",
      });

      signedIn = true;
      emitEligibilityChange();
      await vi.waitFor(() => {
        expect(connections).toBe(1);
        expect(service.getStatus().connected).toBe(true);
      }, { timeout: 3_000 });

      // The owner turns ADE Relay off: the live control socket closes, the
      // status says why, within a second, and no redial happens while it
      // stays off. It turns off just after a backstop poll, so the next poll
      // is about 2 s away and cannot be what closes it.
      const checksBefore = leaseChecks;
      await vi.waitFor(() => expect(leaseChecks).toBeGreaterThan(checksBefore), { timeout: 3_000 });
      relayEnabled = false;
      emitEligibilityChange();
      await vi.waitFor(() => {
        expect(closes).toBe(1);
        expect(service.getStatus()).toMatchObject({
          connected: false,
          activeTunnels: 0,
          relayTurnedOff: true,
          lastError: "DAEX Relay is turned off on this computer.",
        });
      }, { timeout: 1_000 });
      expect(connections).toBe(1);

      // Exactly one more dial: none happened while it was off.
      relayEnabled = true;
      emitEligibilityChange();
      await vi.waitFor(() => {
        expect(connections).toBe(2);
        expect(service.getStatus()).toMatchObject({ connected: true, relayTurnedOff: false });
      }, { timeout: 3_000 });

      // A lost lease has no event: the backstop poll finds it.
      leaseValid = false;
      await vi.waitFor(() => {
        expect(service.getStatus()).toMatchObject({
          connected: false,
          activeTunnels: 0,
          lastError: "Sign in to DAEX to use DAEX Relay.",
        });
      }, { timeout: 3_000 });
    } finally {
      await service.dispose();
      globalThis.fetch = originalFetch;
      await new Promise<void>((resolve) => relay.close(() => resolve()));
    }
  });

  it("does not start overlapping Relay claims while account status is polling", async () => {
    let signedIn = true;
    let releaseClaim!: (response: Response) => void;
    const claim = new Promise<Response>((resolve) => {
      releaseClaim = resolve;
    });
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async () => await claim);
    globalThis.fetch = fetchMock;
    const service = createSyncTunnelClientService({
      getSyncPort: () => 8787,
      getRelayBridgeProof: () => "e".repeat(43),
      isAccountSignedIn: () => signedIn,
      accountStatusPollMs: 5,
      configStore: fakeStore(),
    });

    try {
      const starting = service.start();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      signedIn = false;
      releaseClaim(new Response(null, { status: 204 }));
      await starting;
      await vi.waitFor(() => {
        expect(service.getStatus().connected).toBe(false);
        expect(service.getStatus().lastError).toBe("Sign in to DAEX to use DAEX Relay.");
      });
    } finally {
      await service.dispose();
      globalThis.fetch = originalFetch;
    }
  });

  it("gates an open immediately when sign-out happens before the next account poll", async () => {
    const local = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve, reject) => {
      local.once("listening", resolve);
      local.once("error", reject);
    });
    const localAddress = local.address();
    const localPort = typeof localAddress === "object" && localAddress ? localAddress.port : 0;
    let localConnections = 0;
    local.on("connection", () => { localConnections += 1; });

    const relay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve, reject) => {
      relay.once("listening", resolve);
      relay.once("error", reject);
    });
    const relayAddress = relay.address();
    const relayPort = typeof relayAddress === "object" && relayAddress ? relayAddress.port : 0;
    let controlSocket: WebSocket | null = null;
    let controlUrl: string | undefined;
    const relayConnections: string[] = [];
    const controlMessages: unknown[] = [];
    relay.on("connection", (socket, request) => {
      relayConnections.push(request.url ?? "");
      if (!request.url?.includes("/pipe/")) {
        controlSocket = socket;
        controlUrl = request.url;
        socket.on("message", (raw) => controlMessages.push(JSON.parse(raw.toString()) as unknown));
      }
    });

    let signedIn = true;
    const expectedNonce = "c".repeat(32);
    const loopbackProbe = vi.fn(async (port: number) => ({
      ok: true as const,
      port,
      statusCode: 426,
      statusMessage: "Upgrade Required",
      markerValue: expectedNonce,
      checkedAt: new Date().toISOString(),
      reason: null,
    }));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, { status: 204 });
    const service = createSyncTunnelClientService({
      getSyncPort: () => localPort,
      getExpectedLoopbackNonce: () => expectedNonce,
      getRelayBridgeProof: () => "e".repeat(43),
      isAccountSignedIn: () => signedIn,
      accountStatusPollMs: 10_000,
      configStore: fakeStore(`http://127.0.0.1:${relayPort}`),
      loopbackProbe,
    });

    try {
      await service.start();
      await vi.waitFor(() => {
        expect(service.getStatus().relayBridgeValidated).toBe(true);
        expect(controlSocket).not.toBeNull();
      });
      const probesBeforeSignOut = loopbackProbe.mock.calls.length;

      signedIn = false;
      (controlSocket as unknown as WebSocket).send(epochOpen(controlUrl, "abcdef01"));

      await vi.waitFor(() => {
        expect(controlMessages).toContainEqual(expect.objectContaining({
          t: "reject",
          id: "abcdef01",
          code: RELAY_CLOSE_HOST_UNAVAILABLE,
          reason: "bridge validation failed",
        }));
      });
      expect(loopbackProbe).toHaveBeenCalledTimes(probesBeforeSignOut);
      expect(relayConnections).toHaveLength(1);
      expect(localConnections).toBe(0);
      expect(service.getStatus().activeTunnels).toBe(0);
    } finally {
      await service.dispose();
      globalThis.fetch = originalFetch;
      await new Promise<void>((resolve) => local.close(() => resolve()));
      await new Promise<void>((resolve) => relay.close(() => resolve()));
    }
  });

  it("abandons an open immediately when its control closes during validation", async () => {
    const sockets: StubWebSocket[] = [];
    let finishProbe!: (result: SyncLoopbackProbeResult) => void;
    const probeResult = new Promise<SyncLoopbackProbeResult>((resolve) => {
      finishProbe = resolve;
    });
    const expectedNonce = "c".repeat(32);
    const loopbackProbe = vi.fn(async () => await probeResult);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, { status: 204 });
    const service = createSyncTunnelClientService({
      getSyncPort: () => 8787,
      getExpectedLoopbackNonce: () => expectedNonce,
      getRelayBridgeProof: () => "e".repeat(43),
      configStore: fakeStore(),
      loopbackProbe,
      reconnectBackoffMs: () => 0,
      createWebSocket: (url) => {
        const socket = new StubWebSocket(url);
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });

    try {
      await service.start();
      sockets[0].open();
      sockets[0].receive(epochOpen(sockets[0].url, "abcdef01"));
      await vi.waitFor(() => expect(loopbackProbe).toHaveBeenCalledOnce());

      sockets[0].remoteClose();
      expect(sockets[0].readyState).toBe(WebSocket.CLOSED);
      await vi.waitFor(() => expect(sockets).toHaveLength(2));
      sockets[1].open();
      finishProbe({
        ok: true,
        port: 8787,
        statusCode: 426,
        statusMessage: "Upgrade Required",
        markerValue: expectedNonce,
        checkedAt: new Date().toISOString(),
        reason: null,
      });

      await vi.waitFor(() => expect(service.getStatus().relayBridgeValidated).toBe(true));
      expect(sockets[0].sent).toEqual([]);
      expect(sockets.some((socket) => socket.url.includes("/pipe/"))).toBe(false);
      expect(service.getStatus().activeTunnels).toBe(0);
    } finally {
      await service.dispose();
      globalThis.fetch = originalFetch;
    }
  });

  it("does not announce ready after the validated listener identity changes", async () => {
    const sockets: StubWebSocket[] = [];
    let nonce = "c".repeat(32);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, { status: 204 });
    const service = createSyncTunnelClientService({
      getSyncPort: () => 8787,
      getExpectedLoopbackNonce: () => nonce,
      getRelayBridgeProof: () => "e".repeat(43),
      configStore: fakeStore(),
      loopbackProbe: async (port, expectedNonce) => ({
        ok: true,
        port,
        statusCode: 426,
        statusMessage: "Upgrade Required",
        markerValue: expectedNonce,
        checkedAt: new Date().toISOString(),
        reason: null,
      }),
      createWebSocket: (url) => {
        const socket = new StubWebSocket(url);
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });

    try {
      await service.start();
      const control = sockets[0];
      control.open();
      await vi.waitFor(() => expect(service.getStatus().relayBridgeValidated).toBe(true));
      control.receive(epochOpen(control.url, "abcdef03"));
      await vi.waitFor(() => expect(sockets).toHaveLength(3));
      const pipe = sockets.find((socket) => socket.url.includes("/pipe/"));
      const local = sockets.find((socket) => socket.url === "ws://127.0.0.1:8787");
      expect(pipe).toBeTruthy();
      expect(local).toBeTruthy();

      nonce = "d".repeat(32);
      pipe!.open();
      local!.open();

      await vi.waitFor(() => {
        expect(pipe!.readyState).toBe(WebSocket.CLOSED);
        expect(local!.readyState).toBe(WebSocket.CLOSED);
      });
      const lifecycle = control.sent.map((raw) => JSON.parse(raw) as { t?: string; reason?: string });
      expect(lifecycle).toContainEqual(expect.objectContaining({
        t: "reject",
        reason: "bridge identity changed",
      }));
      expect(lifecycle.some((message) => message.t === "ready")).toBe(false);
      expect(pipe!.closes).toContainEqual({ code: RELAY_CLOSE_BRIDGE_REJECTED, reason: "bridge identity changed" });
      expect(local!.closes).toContainEqual({ code: RELAY_CLOSE_BRIDGE_REJECTED, reason: "bridge identity changed" });
      expect(service.getStatus()).toMatchObject({ activeTunnels: 0, relayBridgeValidated: false });
    } finally {
      await service.dispose();
      globalThis.fetch = originalFetch;
    }
  });

  it("does not mark a tunnel ready when the control send callback fails synchronously", async () => {
    const sockets: StubWebSocket[] = [];
    const logger = { debug: vi.fn() };
    const expectedNonce = "c".repeat(32);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, { status: 204 });
    const service = createSyncTunnelClientService({
      logger,
      getSyncPort: () => 8787,
      getExpectedLoopbackNonce: () => expectedNonce,
      getRelayBridgeProof: () => "e".repeat(43),
      configStore: fakeStore(),
      loopbackProbe: async (port) => ({
        ok: true,
        port,
        statusCode: 426,
        statusMessage: "Upgrade Required",
        markerValue: expectedNonce,
        checkedAt: new Date().toISOString(),
        reason: null,
      }),
      reconnectBackoffMs: () => 0,
      createWebSocket: (url) => {
        const socket = new StubWebSocket(url);
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });

    try {
      await service.start();
      const control = sockets[0];
      control.open();
      await vi.waitFor(() => expect(service.getStatus().relayBridgeValidated).toBe(true));
      control.receive(epochOpen(control.url, "abcdef04"));
      await vi.waitFor(() => expect(sockets).toHaveLength(3));
      const pipe = sockets.find((socket) => socket.url.includes("/pipe/"));
      const local = sockets.find((socket) => socket.url === "ws://127.0.0.1:8787");
      expect(pipe).toBeTruthy();
      expect(local).toBeTruthy();

      control.sendCallbackError = new Error("injected ready send failure");
      pipe!.open();
      local!.open();

      await vi.waitFor(() => {
        expect(pipe!.readyState).toBe(WebSocket.CLOSED);
        expect(local!.readyState).toBe(WebSocket.CLOSED);
      });
      expect(control.sent.map((raw) => JSON.parse(raw) as { t?: string }))
        .not.toContainEqual(expect.objectContaining({ t: "ready" }));
      expect(logger.debug).not.toHaveBeenCalledWith("sync_tunnel.ready", expect.anything());
      expect(pipe!.closes).toContainEqual({
        code: RELAY_CLOSE_BRIDGE_REJECTED,
        reason: "relay readiness unavailable",
      });
      expect(local!.closes).toContainEqual({
        code: RELAY_CLOSE_BRIDGE_REJECTED,
        reason: "relay readiness unavailable",
      });
      expect(service.getStatus().activeTunnels).toBe(0);
    } finally {
      await service.dispose();
      globalThis.fetch = originalFetch;
    }
  });

  it("closes both tunnel sides with 4509 when Node's live send queue is full", async () => {
    const sockets: StubWebSocket[] = [];
    const expectedNonce = "c".repeat(32);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, { status: 204 });
    const service = createSyncTunnelClientService({
      getSyncPort: () => 8787,
      getExpectedLoopbackNonce: () => expectedNonce,
      getRelayBridgeProof: () => "e".repeat(43),
      configStore: fakeStore(),
      loopbackProbe: async (port) => ({
        ok: true,
        port,
        statusCode: 426,
        statusMessage: "Upgrade Required",
        markerValue: expectedNonce,
        checkedAt: new Date().toISOString(),
        reason: null,
      }),
      createWebSocket: (url) => {
        const socket = new StubWebSocket(url);
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });

    try {
      await service.start();
      const control = sockets[0];
      control.open();
      await vi.waitFor(() => expect(service.getStatus().relayBridgeValidated).toBe(true));
      control.receive(epochOpen(control.url, "abcdef05"));
      await vi.waitFor(() => expect(sockets).toHaveLength(3));
      const pipe = sockets.find((socket) => socket.url.includes("/pipe/"));
      const local = sockets.find((socket) => socket.url === "ws://127.0.0.1:8787");
      expect(pipe).toBeTruthy();
      expect(local).toBeTruthy();

      pipe!.open();
      local!.open();
      expect(control.sent.map((raw) => JSON.parse(raw) as { t?: string }))
        .toContainEqual(expect.objectContaining({ t: "ready" }));
      local!.bufferedAmount = MAX_BUFFERED_TUNNEL_BYTES;
      pipe!.receive("must-not-grow-the-node-queue");

      await vi.waitFor(() => {
        expect(pipe!.readyState).toBe(WebSocket.CLOSED);
        expect(local!.readyState).toBe(WebSocket.CLOSED);
      });
      expect(pipe!.closes).toContainEqual({
        code: RELAY_CLOSE_FORWARD_FAILED,
        reason: "bridge send buffer overflow",
      });
      expect(local!.closes).toContainEqual({
        code: RELAY_CLOSE_FORWARD_FAILED,
        reason: "bridge send buffer overflow",
      });
      expect(local!.sent).toEqual([]);
      expect(service.getStatus().activeTunnels).toBe(0);
    } finally {
      await service.dispose();
      globalThis.fetch = originalFetch;
    }
  });

  it("terminates and reconnects a control socket that misses its native pong deadline", async () => {
    const relay = new WebSocketServer({ host: "127.0.0.1", port: 0, autoPong: false });
    await new Promise<void>((resolve, reject) => {
      relay.once("listening", resolve);
      relay.once("error", reject);
    });
    const address = relay.address();
    const relayPort = typeof address === "object" && address ? address.port : 0;
    let connections = 0;
    let pings = 0;
    relay.on("connection", (socket) => {
      connections += 1;
      socket.on("ping", () => { pings += 1; });
    });
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    globalThis.fetch = fetchMock;
    const service = createSyncTunnelClientService({
      getSyncPort: () => null,
      getRelayBridgeProof: () => null,
      controlPingIntervalMs: 10,
      controlPongDeadlineMs: 10,
      // This test is about the pong deadline, not the reconnect schedule; the
      // real schedule now floors at 1s and would outlast the waitFor window.
      reconnectBackoffMs: () => 0,
      configStore: fakeStore(`http://127.0.0.1:${relayPort}`),
    });

    try {
      await service.start();
      await vi.waitFor(() => {
        expect(connections).toBeGreaterThanOrEqual(2);
      }, { timeout: 1_000 });
      expect(pings).toBeGreaterThanOrEqual(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      await service.dispose();
      random.mockRestore();
      globalThis.fetch = originalFetch;
      await new Promise<void>((resolve) => relay.close(() => resolve()));
    }
  });

  it("rotates and republishes a relay identity only after a confirmed claim conflict", async () => {
    const server = createServer();
    const relay = new WebSocketServer({ noServer: true });
    await new Promise<void>((resolve, reject) => {
      server.listen(0, "127.0.0.1", resolve);
      server.once("error", reject);
    });
    const address = server.address();
    const relayPort = typeof address === "object" && address ? address.port : 0;
    const pendingUpgrade: { release?: () => void } = {};
    let markUpgradeStarted: (() => void) | null = null;
    const upgradeStarted = new Promise<void>((resolve) => {
      markUpgradeStarted = resolve;
    });
    server.on("upgrade", (request, socket, head) => {
      pendingUpgrade.release = () => {
        relay.handleUpgrade(request, socket, head, (ws) => {
          relay.emit("connection", ws, request);
        });
      };
      markUpgradeStarted?.();
    });
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    globalThis.fetch = fetchMock;
    const onPublicationStateChanged = vi.fn();
    const store = fakeStore(`http://127.0.0.1:${relayPort}`);
    const service = createSyncTunnelClientService({
      getSyncPort: () => 8787,
      getExpectedLoopbackNonce: () => "f".repeat(32),
      getRelayBridgeProof: () => "e".repeat(43),
      configStore: store,
      onPublicationStateChanged,
      loopbackProbe: async (port, expectedNonce) => ({
        ok: true,
        port,
        statusCode: 426,
        statusMessage: "Upgrade Required",
        markerValue: expectedNonce,
        checkedAt: new Date().toISOString(),
        reason: null,
      }),
    });

    try {
      await service.start();
      await upgradeStarted;
      await expect(service.validateCurrentBridge()).resolves.toBe(true);
      expect(onPublicationStateChanged).not.toHaveBeenCalled();
      pendingUpgrade.release?.();
      delete pendingUpgrade.release;
      await vi.waitFor(() => expect(service.getStatus().connected).toBe(true));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(store.getMachineIdentity().machineKey).toBe("c".repeat(32));
      expect(service.getStatus().machineKey).toBe("c".repeat(32));
      await vi.waitFor(() => {
        expect(onPublicationStateChanged).toHaveBeenCalledOnce();
        expect(onPublicationStateChanged).toHaveBeenCalledWith("identity-rotated");
      });
    } finally {
      pendingUpgrade.release?.();
      await service.dispose();
      globalThis.fetch = originalFetch;
      await new Promise<void>((resolve) => relay.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("stops minting identities and asks for a reconnect once the budget is spent", async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async () => new Response(null, { status: 409 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const rotateMachineIdentity = vi.fn(() => ({
      config: { machineKey: "a".repeat(32), secret: "b".repeat(48) },
      rotated: false,
      budgetExhausted: true,
      rotationsInWindow: 2,
    }));
    const store = {
      ...fakeStore("http://127.0.0.1:9"),
      rotateMachineIdentity,
    } as unknown as SyncCloudRelayStore;
    const service = createSyncTunnelClientService({
      getSyncPort: () => 8787,
      getExpectedLoopbackNonce: () => "f".repeat(32),
      getRelayBridgeProof: () => "e".repeat(43),
      configStore: store,
      // Keep the retry far away; the capped state, not the schedule, is under test.
      reconnectBackoffMs: () => 600_000,
    });

    try {
      await service.start();
      await vi.waitFor(() => {
        expect(service.getStatus().identityRotationCapped).toBe(true);
      });
      // The machine keeps the key the account already knows about instead of
      // minting yet another row nobody asked for.
      expect(service.getStatus().machineKey).toBe("a".repeat(32));
      expect(service.getStatus().lastError).toBe(RELAY_IDENTITY_ROTATION_CAPPED_MESSAGE);
      expect(rotateMachineIdentity).toHaveBeenCalledTimes(1);
    } finally {
      await service.dispose();
      globalThis.fetch = originalFetch;
    }
  });

  it("refuses a relay pipe before forwarding when loopback is not ADE", async () => {
    const relay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve, reject) => {
      relay.once("listening", resolve);
      relay.once("error", reject);
    });
    const address = relay.address();
    const relayPort = typeof address === "object" && address ? address.port : 0;
    const connections: string[] = [];
    const controlMessages: unknown[] = [];
    relay.on("connection", (socket, request) => {
      connections.push(request.url ?? "");
      if (connections.length === 1) {
        socket.on("message", (raw) => {
          controlMessages.push(JSON.parse(raw.toString()) as unknown);
        });
        socket.send(epochOpen(request.url, "abcdef01"));
      }
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, { status: 204 });
    const expectedNonce = "c".repeat(32);
    const loopbackProbe = vi.fn(async (port: number, receivedNonce: string) => ({
      ok: false,
      port,
      statusCode: 426,
      statusMessage: "Upgrade Required",
      markerValue: "d".repeat(32),
      checkedAt: new Date().toISOString(),
      reason: `foreign listener does not match ${receivedNonce}`,
    }));
    const service = createSyncTunnelClientService({
      getSyncPort: () => 8787,
      getExpectedLoopbackNonce: () => expectedNonce,
      getRelayBridgeProof: () => "e".repeat(43),
      configStore: fakeStore(`http://127.0.0.1:${relayPort}`),
      loopbackProbe,
    });

    try {
      await service.start();
      await vi.waitFor(() => {
        expect(service.getStatus().lastError).toContain("Relay bridge refused");
      });
      expect(connections).toHaveLength(1);
      expect(connections[0]).toContain(`/host/${"a".repeat(32)}`);
      expect(loopbackProbe).toHaveBeenCalledWith(8787, expectedNonce);
      expect(service.getStatus()).toMatchObject({
        connected: true,
        activeTunnels: 0,
        relayBridgeValidated: false,
      });
      await vi.waitFor(() => {
        expect(controlMessages).toContainEqual(expect.objectContaining({
          t: "reject",
          id: "abcdef01",
          code: RELAY_CLOSE_BRIDGE_REJECTED,
          reason: "bridge validation failed",
        }));
      });
      expect(service.getStatus().lastFailureAt).not.toBeNull();
    } finally {
      await service.dispose();
      globalThis.fetch = originalFetch;
      await new Promise<void>((resolve) => relay.close(() => resolve()));
    }
  });

  it("invalidates the validation lease on listener, account, and control generation changes", async () => {
    const sockets: StubWebSocket[] = [];
    let port = 8787;
    let nonce = "c".repeat(32);
    let signedIn = true;
    const loopbackProbe = vi.fn(async (receivedPort: number, receivedNonce: string) => ({
      ok: true as const,
      port: receivedPort,
      statusCode: 426,
      statusMessage: "Upgrade Required",
      markerValue: receivedNonce,
      checkedAt: new Date().toISOString(),
      reason: null,
    }));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, { status: 204 });
    const service = createSyncTunnelClientService({
      getSyncPort: () => port,
      getExpectedLoopbackNonce: () => nonce,
      getRelayBridgeProof: () => "e".repeat(43),
      isAccountSignedIn: () => signedIn,
      configStore: fakeStore(),
      loopbackProbe,
      reconnectBackoffMs: () => 0,
      createWebSocket: (url) => {
        const socket = new StubWebSocket(url);
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });

    try {
      await service.start();
      sockets[0].open();
      await vi.waitFor(() => expect(loopbackProbe).toHaveBeenCalledTimes(1));
      await expect(service.validateCurrentBridge()).resolves.toBe(true);
      expect(loopbackProbe).toHaveBeenCalledTimes(1);

      nonce = "d".repeat(32);
      await expect(service.validateCurrentBridge()).resolves.toBe(true);
      port = 8788;
      await expect(service.validateCurrentBridge()).resolves.toBe(true);
      expect(loopbackProbe).toHaveBeenCalledTimes(3);

      signedIn = false;
      await expect(service.validateCurrentBridge()).resolves.toBe(false);
      signedIn = true;
      await expect(service.validateCurrentBridge()).resolves.toBe(true);
      expect(loopbackProbe).toHaveBeenCalledTimes(4);

      sockets[0].remoteClose();
      await vi.waitFor(() => expect(sockets).toHaveLength(2));
      sockets[1].open();
      await vi.waitFor(() => {
        expect(loopbackProbe).toHaveBeenCalledTimes(5);
        expect(service.getStatus().relayBridgeValidated).toBe(true);
      });
    } finally {
      await service.dispose();
      globalThis.fetch = originalFetch;
    }
  });

  it("preserves application close codes and reasons across the pipe/local bridge", async () => {
    const local = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve, reject) => {
      local.once("listening", resolve);
      local.once("error", reject);
    });
    const localAddress = local.address();
    const localPort = typeof localAddress === "object" && localAddress ? localAddress.port : 0;
    const localSockets: WebSocket[] = [];
    const localCloses: Array<{ code: number; reason: string }> = [];
    local.on("connection", (socket) => {
      const index = localSockets.push(socket) - 1;
      socket.on("close", (code, reason) => {
        localCloses[index] = { code, reason: reason.toString() };
      });
    });

    const relay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve, reject) => {
      relay.once("listening", resolve);
      relay.once("error", reject);
    });
    const relayAddress = relay.address();
    const relayPort = typeof relayAddress === "object" && relayAddress ? relayAddress.port : 0;
    let controlSocket: WebSocket | null = null;
    let controlUrl: string | undefined;
    const pipeSockets: WebSocket[] = [];
    const pipeCloses: Array<{ code: number; reason: string }> = [];
    relay.on("connection", (socket, request) => {
      if (request.url?.includes("/pipe/")) {
        const index = pipeSockets.push(socket) - 1;
        socket.on("close", (code, reason) => {
          pipeCloses[index] = { code, reason: reason.toString() };
        });
      } else {
        controlSocket = socket;
        controlUrl = request.url;
      }
    });
    const expectedNonce = "c".repeat(32);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, { status: 204 });
    const service = createSyncTunnelClientService({
      getSyncPort: () => localPort,
      getExpectedLoopbackNonce: () => expectedNonce,
      getRelayBridgeProof: () => "e".repeat(43),
      configStore: fakeStore(`http://127.0.0.1:${relayPort}`),
      loopbackProbe: async (port) => ({
        ok: true,
        port,
        statusCode: 426,
        statusMessage: "Upgrade Required",
        markerValue: expectedNonce,
        checkedAt: new Date().toISOString(),
        reason: null,
      }),
    });

    try {
      await service.start();
      await vi.waitFor(() => {
        expect(service.getStatus().relayBridgeValidated).toBe(true);
        expect(controlSocket).not.toBeNull();
      });
      (controlSocket as unknown as WebSocket).send(epochOpen(controlUrl, "abcdef01"));
      await vi.waitFor(() => {
        expect(pipeSockets).toHaveLength(1);
        expect(localSockets).toHaveLength(1);
      });
      localSockets[0]?.close(4666, "local app close");
      await vi.waitFor(() => {
        expect(pipeCloses[0]).toEqual({ code: 4666, reason: "local app close" });
      });

      (controlSocket as unknown as WebSocket).send(epochOpen(controlUrl, "abcdef02"));
      await vi.waitFor(() => {
        expect(pipeSockets).toHaveLength(2);
        expect(localSockets).toHaveLength(2);
      });
      pipeSockets[1]?.close(4777, "pipe app close");
      await vi.waitFor(() => {
        expect(localCloses[1]).toEqual({ code: 4777, reason: "pipe app close" });
        expect(service.getStatus().activeTunnels).toBe(0);
      });
    } finally {
      await service.dispose();
      globalThis.fetch = originalFetch;
      await new Promise<void>((resolve) => local.close(() => resolve()));
      await new Promise<void>((resolve) => relay.close(() => resolve()));
    }
  });

  it("does not open a pipe when the account lease expires during loopback validation", async () => {
    const relay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve, reject) => {
      relay.once("listening", resolve);
      relay.once("error", reject);
    });
    const address = relay.address();
    const relayPort = typeof address === "object" && address ? address.port : 0;
    const connections: string[] = [];
    relay.on("connection", (socket, request) => {
      connections.push(request.url ?? "");
      if (connections.length === 1) {
        socket.send(epochOpen(request.url, "abcdef01"));
      }
    });
    let leaseValid = true;
    let finishProbe: ((result: {
      ok: true;
      port: number;
      statusCode: number;
      statusMessage: string;
      markerValue: string;
      checkedAt: string;
      reason: null;
    }) => void) | null = null;
    let markProbeStarted: (() => void) | null = null;
    const probeStarted = new Promise<void>((resolve) => {
      markProbeStarted = resolve;
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, { status: 204 });
    const expectedNonce = "c".repeat(32);
    const service = createSyncTunnelClientService({
      getSyncPort: () => 8787,
      getExpectedLoopbackNonce: () => expectedNonce,
      getRelayBridgeProof: () => "e".repeat(43),
      getAccountLease: async () => leaseValid ? { userId: "relay-owner" } : null,
      accountStatusPollMs: 5,
      configStore: fakeStore(`http://127.0.0.1:${relayPort}`),
      loopbackProbe: async (port) => {
        markProbeStarted?.();
        return await new Promise((resolve) => {
          finishProbe = resolve;
        });
      },
    });

    try {
      await service.start();
      await probeStarted;
      leaseValid = false;
      await vi.waitFor(() => {
        expect(service.getStatus().accountLeaseValid).toBe(false);
      });
      finishProbe!({
        ok: true,
        port: 8787,
        statusCode: 426,
        statusMessage: "Upgrade Required",
        markerValue: expectedNonce,
        checkedAt: new Date().toISOString(),
        reason: null,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(connections).toHaveLength(1);
      expect(service.getStatus()).toMatchObject({
        accountLeaseValid: false,
        activeTunnels: 0,
        relayBridgeValidated: false,
        lastError: "Sign in to DAEX to use DAEX Relay.",
      });
    } finally {
      await service.dispose();
      globalThis.fetch = originalFetch;
      await new Promise<void>((resolve) => relay.close(() => resolve()));
    }
  });

  it("authenticates the tunnel client's local socket as the trusted relay bridge", async () => {
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const localOrigins: string[] = [];
    listener.setConnectionHandler((connection) => {
      localOrigins.push(connection.transportOrigin);
    });
    const syncPort = await listener.ensureListening([0]);
    const relay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve, reject) => {
      relay.once("listening", resolve);
      relay.once("error", reject);
    });
    const address = relay.address();
    const relayPort = typeof address === "object" && address ? address.port : 0;
    const connections: string[] = [];
    relay.on("connection", (socket, request) => {
      connections.push(request.url ?? "");
      if (connections.length === 1) {
        socket.send(epochOpen(request.url, "abcdef01"));
      }
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, { status: 204 });
    const service = createSyncTunnelClientService({
      getSyncPort: () => syncPort,
      getExpectedLoopbackNonce: () => listener.getExpectedLoopbackNonce(),
      getRelayBridgeProof: () => listener.getRelayBridgeProof(),
      configStore: fakeStore(`http://127.0.0.1:${relayPort}`),
    });

    try {
      await service.start();
      await vi.waitFor(() => {
        expect(connections).toHaveLength(2);
        expect(localOrigins).toEqual(["relay-bridge"]);
      });
      expect(connections[1]).toContain(`/pipe/abcdef01`);
      expect(service.getStatus()).toMatchObject({
        connected: true,
        relayBridgeValidated: true,
      });
    } finally {
      await service.dispose();
      globalThis.fetch = originalFetch;
      await listener.close();
      await new Promise<void>((resolve) => relay.close(() => resolve()));
    }
  });

  it("terminates and reconnects a zombie control that misses its JSON pong", async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, { status: 204 });
    const sockets: StubWebSocket[] = [];
    const logger = { warn: vi.fn() };
    const service = createSyncTunnelClientService({
      logger,
      getSyncPort: () => null,
      getRelayBridgeProof: () => null,
      configStore: fakeStore(),
      controlJsonPingIntervalMs: 5_000,
      controlJsonPongDeadlineMs: 100,
      reconnectBackoffMs: () => 0,
      createWebSocket: (url) => {
        const socket = new StubWebSocket(url);
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });

    try {
      await service.start();
      const control = sockets[0]!;
      control.open();
      await vi.advanceTimersByTimeAsync(CONTROL_JSON_INITIAL_PING_DELAY_MS + 100);
      await vi.runAllTicks();
      await vi.advanceTimersByTimeAsync(1);

      expect(control.terminateCalls).toBe(1);
      expect(sockets).toHaveLength(2);
      expect(service.getStatus().lastControlError)
        .toBe("relay control unreachable at relay (zombie socket)");
      expect(service.getStatus().relayEndToEndFailure)
        .toBe("relay control unreachable at relay (zombie socket)");
      expect(logger.warn).toHaveBeenCalledWith(
        "sync_tunnel.zombie_control_detected",
        expect.objectContaining({
          machineKey: "a".repeat(32),
          source: "json-ping",
          transportMode: "epoch",
        }),
      );
    } finally {
      await service.dispose();
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });

  it("fails publication state closed and reconnects when the self-probe cannot reach ready", async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, { status: 204 });
    const sockets: StubWebSocket[] = [];
    const expectedNonce = "c".repeat(32);
    const logger = { warn: vi.fn() };
    const onPublicationStateChanged = vi.fn();
    const service = createSyncTunnelClientService({
      logger,
      getSyncPort: () => 8787,
      getExpectedLoopbackNonce: () => expectedNonce,
      getRelayBridgeProof: () => "e".repeat(43),
      configStore: fakeStore(),
      loopbackProbe: async (port) => ({
        ok: true,
        port,
        statusCode: 426,
        statusMessage: "Upgrade Required",
        markerValue: expectedNonce,
        checkedAt: new Date().toISOString(),
        reason: null,
      }),
      onPublicationStateChanged,
      reconnectBackoffMs: () => 0,
      createWebSocket: (url) => {
        const socket = new StubWebSocket(url);
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });

    try {
      await service.start();
      const control = sockets[0]!;
      control.open();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(RELAY_SELF_PROBE_DEBOUNCE_MS);
      const probe = sockets.find((socket) => socket.url.includes("?ready=2"));
      expect(probe).toBeTruthy();
      probe!.receive(JSON.stringify({ t: "accepted", v: 2 }));
      probe!.remoteClose(4501, "host offline");
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(0);

      expect(service.getStatus()).toMatchObject({
        relayEndToEndVerifiedAt: null,
        relayEndToEndFailure: expect.stringContaining("host offline"),
      });
      expect(control.terminateCalls).toBe(1);
      expect(sockets.filter((socket) => socket.url.includes("/host/"))).toHaveLength(2);
      expect(onPublicationStateChanged).toHaveBeenCalledWith("route-state-changed");
      expect(logger.warn).toHaveBeenCalledWith(
        "sync_tunnel.self_probe_failed",
        expect.objectContaining({ reasonClass: "closed_before_ready" }),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        "sync_tunnel.zombie_control_detected",
        expect.objectContaining({ source: "self-probe" }),
      );
    } finally {
      await service.dispose();
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });
});

describe("relay control eviction (close 4505)", () => {
  const REARM_MS = 5 * CONTROL_REPLACED_RETRY_BASE_MS;
  const createEvictedService = (sockets: StubWebSocket[]) =>
    createSyncTunnelClientService({
      getSyncPort: () => null,
      getRelayBridgeProof: () => null,
      configStore: fakeStore(),
      controlReplacedRearmMs: REARM_MS,
      createWebSocket: (url) => {
        const socket = new StubWebSocket(url);
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });

  it("does not redial immediately after being replaced by another process", async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, { status: 204 });
    const sockets: StubWebSocket[] = [];
    const service = createEvictedService(sockets);

    try {
      await service.start();
      sockets[0]!.open();
      sockets[0]!.remoteClose(RELAY_CLOSE_CONTROL_REPLACED, "replaced by newer host");
      await vi.advanceTimersByTimeAsync(0);

      // The old schedule redialed within milliseconds, which evicted the rival
      // right back — the ~4s war that left relay dead for both processes.
      expect(sockets).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sockets).toHaveLength(1);

      expect(service.getStatus()).toMatchObject({
        connected: false,
        controlSuppressed: true,
        controlSuppressedReason: RELAY_CONTROL_REPLACED_MESSAGE,
      });
    } finally {
      await service.dispose();
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });

  it("reports one coarse analytics event per suppression episode and no relay identifiers", async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, { status: 204 });
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const sockets: StubWebSocket[] = [];
    const captureAnalytics = vi.fn();
    const service = createSyncTunnelClientService({
      getSyncPort: () => null,
      getRelayBridgeProof: () => null,
      configStore: fakeStore(),
      controlReplacedRearmMs: REARM_MS,
      captureAnalytics,
      createWebSocket: (url) => {
        const socket = new StubWebSocket(url);
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });

    try {
      await service.start();
      for (let round = 0; round <= MAX_CONTROL_REPLACED_REATTEMPTS; round += 1) {
        sockets[sockets.length - 1]!.open();
        sockets[sockets.length - 1]!.remoteClose(RELAY_CLOSE_CONTROL_REPLACED, "replaced by newer host");
        await vi.advanceTimersByTimeAsync(CONTROL_REPLACED_RETRY_BASE_MS + 1);
      }

      // Four evictions, ONE event: the product fact is the episode, not the
      // retry. Raw close reasons, the relay URL and the machineKey stay local.
      expect(captureAnalytics).toHaveBeenCalledTimes(1);
      const captured = captureAnalytics.mock.calls[0]![0] as Record<string, unknown>;
      expect(captured).toMatchObject({
        event: "ade_relay_suppressed",
        surface: "api",
        properties: { attempt: MAX_CONTROL_REPLACED_REATTEMPTS + 1, code: "control_replaced" },
      });
      expect(Object.keys(captured.properties as object).sort()).toEqual(["attempt", "code"]);
      expect(JSON.stringify(captured)).not.toContain("replaced by newer host");
      expect(JSON.stringify(captured)).not.toContain(service.getStatus().machineKey);
    } finally {
      await service.dispose();
      random.mockRestore();
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });

  it("re-arms and dials promptly once this process wins the sync host lease", async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, { status: 204 });
    const sockets: StubWebSocket[] = [];
    const service = createEvictedService(sockets);

    try {
      await service.start();
      sockets[0]!.open();
      sockets[0]!.remoteClose(RELAY_CLOSE_CONTROL_REPLACED, "replaced by newer host");
      await vi.advanceTimersByTimeAsync(0);
      expect(service.getStatus().controlSuppressed).toBe(true);
      expect(sockets).toHaveLength(1);

      service.clearControlSuppression();
      await vi.advanceTimersByTimeAsync(0);

      expect(sockets).toHaveLength(2);
      expect(service.getStatus()).toMatchObject({
        controlSuppressed: false,
        controlSuppressedReason: null,
      });
    } finally {
      await service.dispose();
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });

  it("treats an ordinary close as a network drop, not an eviction", async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, { status: 204 });
    const sockets: StubWebSocket[] = [];
    const service = createSyncTunnelClientService({
      getSyncPort: () => null,
      getRelayBridgeProof: () => null,
      configStore: fakeStore(),
      reconnectBackoffMs: () => 0,
      createWebSocket: (url) => {
        const socket = new StubWebSocket(url);
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });

    try {
      await service.start();
      sockets[0]!.open();
      sockets[0]!.remoteClose(1006, "connection reset");
      await vi.advanceTimersByTimeAsync(10);

      expect(sockets).toHaveLength(2);
      expect(service.getStatus().controlSuppressed).toBe(false);
    } finally {
      await service.dispose();
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });
});
