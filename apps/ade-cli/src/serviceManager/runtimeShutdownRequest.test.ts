import { EventEmitter } from "node:events";
import fs from "node:fs";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startJsonRpcServer } from "../jsonrpc";
import { createMultiProjectRpcRequestHandler } from "../multiProjectRpcServer";
import type { AccountAuthService } from "../services/account/accountAuthService";
import { removeTestTree } from "../test/filesystem";
import { probeAdeRuntimeInfo, requestAdeRuntimeShutdown } from "./runtimeShutdownRequest";

/**
 * A stand-in for a fresh brain connection. After initialization, `replies`
 * maps methods to results; anything absent is simply not answered, which is how
 * a wedged brain behaves. `closeOnShutdown` models the brain whose orderly exit
 * drops the socket before its own response gets out.
 */
function fakeEndpoint(
  replies: Record<string, unknown>,
  options: { closeOnShutdown?: boolean; refuse?: string; initDelayMs?: number } = {},
): {
  socket: Socket;
  methods: string[];
} {
  const methods: string[] = [];
  const results: Record<string, unknown> = { "ade/initialize": { runtimeInfo: { pid: 4242 } }, ...replies };
  let initialized = false;
  const socket = new EventEmitter() as unknown as Socket & { destroy: () => void };
  let buffer = "";
  (socket as unknown as { write: unknown }).write = (payload: string) => {
    buffer += payload;
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const message = JSON.parse(line) as { id: number; method: string };
      methods.push(message.method);
      const init = message.method === "ade/initialize";
      const refused = (!init && !initialized) || message.method === options.refuse;
      if (!refused && options.closeOnShutdown && message.method === "shutdown") {
        queueMicrotask(() => socket.emit("close"));
        continue;
      }
      if (!refused && !(message.method in results)) continue;
      const reply = () => {
        if (init && !refused) initialized = true;
        const response = refused
          ? { error: { code: -32600, message: "private-detail" } }
          : { result: results[message.method] };
        socket.emit("data", Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, ...response })}\n`));
      };
      if (init && options.initDelayMs) setTimeout(reply, options.initDelayMs);
      else queueMicrotask(reply);
    }
    return true;
  };
  (socket as unknown as { destroy: () => void }).destroy = () => {};
  queueMicrotask(() => socket.emit("connect"));
  return { socket, methods };
}

describe("requestAdeRuntimeShutdown", () => {
  const socketPath = String.raw`\\.\pipe\ade-runtime-stable-0123456789abcdef`;

  it("identifies the endpoint before asking it to leave", async () => {
    const endpoint = fakeEndpoint({ "runtime/info": { pid: 4242 }, shutdown: {} });
    const result = await requestAdeRuntimeShutdown({
      pid: 4242,
      socketPath,
      connect: () => endpoint.socket,
    });
    expect(result).toEqual({ requested: true });
    expect(endpoint.methods).toEqual(["ade/initialize", "runtime/info", "shutdown"]);
  });

  it("refuses to shut down a pid the endpoint does not belong to", async () => {
    // A pid scraped from a port diagnosis or a supervisor record can have been
    // recycled; shutting down whoever happens to answer would be a stranger.
    const endpoint = fakeEndpoint({ "runtime/info": { pid: 999 }, shutdown: {} });
    const result = await requestAdeRuntimeShutdown({
      pid: 4242,
      socketPath,
      connect: () => endpoint.socket,
    });
    expect(result).toEqual({ requested: false, reason: "runtime endpoint pid mismatch" });
    expect(endpoint.methods).toEqual(["ade/initialize", "runtime/info"]);
  });

  it.each([
    ["ade/initialize", "runtime initialization failed"],
    ["runtime/info", "runtime/info failed"],
    ["shutdown", "the runtime refused the shutdown request"],
  ])("stops on %s refusal without forwarding peer details", async (refuse, reason) => {
    const endpoint = fakeEndpoint({ "runtime/info": { pid: 4242 }, shutdown: {} }, { refuse });
    const result = await requestAdeRuntimeShutdown({ pid: 4242, socketPath, connect: () => endpoint.socket });
    expect(result).toEqual({ requested: false, reason });
    expect(endpoint.methods.at(-1)).toBe(refuse);
    if (refuse !== "shutdown") {
      const probe = fakeEndpoint({ "runtime/info": { pid: 4242 } }, { refuse });
      expect(await probeAdeRuntimeInfo({ socketPath, connect: () => probe.socket })).toEqual({ ok: false, reason });
      expect(probe.methods.at(-1)).toBe(refuse);
    }
  });

  it("never substitutes the initialization PID for missing runtime ownership", async () => {
    const endpoint = fakeEndpoint({ "runtime/info": {}, shutdown: {} });
    const result = await requestAdeRuntimeShutdown({ pid: 4242, socketPath, connect: () => endpoint.socket });
    expect(result).toEqual({ requested: false, reason: "runtime/info did not include a valid pid" });
    expect(endpoint.methods).not.toContain("shutdown");
  });

  it("does not advance past a malformed initialization reply", async () => {
    const endpoint = fakeEndpoint({ "ade/initialize": null, "runtime/info": { pid: 4242 }, shutdown: {} });
    const result = await requestAdeRuntimeShutdown({ pid: 4242, socketPath, connect: () => endpoint.socket });
    expect(result).toEqual({ requested: false, reason: "runtime initialization failed" });
    expect(endpoint.methods).toEqual(["ade/initialize"]);
  });

  /**
   * The orderly exit this path asks for tears down the brain's listening
   * socket, which races the JSON-RPC response back to us. Reading the close as
   * a refusal would send the caller to `taskkill /F` and cut the flush short.
   */
  it("treats a close after the request as the shutdown taking effect", async () => {
    const endpoint = fakeEndpoint({ "runtime/info": { pid: 4242 } }, { closeOnShutdown: true });
    const result = await requestAdeRuntimeShutdown({
      pid: 4242,
      socketPath,
      connect: () => endpoint.socket,
    });
    expect(result).toEqual({ requested: true });
  });

  it("reports a close before the request as the endpoint hanging up", async () => {
    const endpoint = fakeEndpoint({});
    queueMicrotask(() => endpoint.socket.emit("close"));
    const result = await requestAdeRuntimeShutdown({
      pid: 4242,
      socketPath,
      connect: () => endpoint.socket,
    });
    expect(result).toEqual({
      requested: false,
      reason: "the runtime endpoint closed before it could be asked to stop",
    });
  });

  it("charges initialization and identification to the same shutdown deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const endpoint = fakeEndpoint({ "runtime/info": { pid: 4242 } }, { initDelayMs: 200 });
      const result = requestAdeRuntimeShutdown({ pid: 4242, socketPath, timeoutMs: 250, connect: () => endpoint.socket });
      await vi.advanceTimersByTimeAsync(250);
      expect(endpoint.methods).toEqual(["ade/initialize", "runtime/info", "shutdown"]);
      expect(await result).toEqual({
        requested: false,
        reason: "the runtime endpoint did not answer within 250ms",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("never dials a tcp runtime endpoint", async () => {
    const endpoint = {
      socketPath: "tcp://127.0.0.1:9999?token=secret",
      connect: vi.fn(() => { throw new Error("must not connect"); }),
    };
    const reason = "runtime endpoint is not a local socket";
    expect(await requestAdeRuntimeShutdown({ pid: 4242, ...endpoint })).toEqual({ requested: false, reason });
    expect(await probeAdeRuntimeInfo(endpoint)).toEqual({ ok: false, reason });
    expect(endpoint.connect).not.toHaveBeenCalled();
  });
});

describe("service connections to the multi-project RPC server", () => {
  let isolatedAdeHome: string | undefined;

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (isolatedAdeHome) await removeTestTree(isolatedAdeHome);
  });

  // Keep the handler off the shared account singleton. No handshake needs auth.
  const unexpectedAuth = (): never => { throw new Error("Unexpected account operation"); };
  const accountAuthService: AccountAuthService = {
    getStatus: () => ({ signedIn: false, userId: null, email: null, name: null, expiresAt: null }),
    getSessionReadState: () => "missing",
    getSessionReadFailureReason: () => null,
    onSignedIn: () => () => {},
    startLogin: unexpectedAuth,
    pollLogin: unexpectedAuth,
    startDeviceLogin: unexpectedAuth,
    pollDeviceLogin: unexpectedAuth,
    getAccessToken: unexpectedAuth,
    createToken: unexpectedAuth,
    cancelLogin: unexpectedAuth,
    signOut: unexpectedAuth,
    consumePairingGrant: unexpectedAuth,
    dispose() {},
  };

  it("initializes each service connection before probing or requesting a verified shutdown", async () => {
    isolatedAdeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-runtime-shutdown-"));
    for (const key of ["ADE_HOME", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) vi.stubEnv(key, isolatedAdeHome);
    vi.stubEnv("ADE_DISABLE_GH_AUTH_FALLBACK", "1");
    vi.stubEnv("ADE_RUNTIME_BUILD_HASH", "replacement-build");
    const onShutdown = vi.fn();
    const dispose: Array<() => void> = [];
    // Fresh server state per dial. Only JSONL crosses this in-memory transport.
    const connect = () => {
      const handler = createMultiProjectRpcRequestHandler({
        serverVersion: "1.2.155",
        accountAuthService,
        localProjectSocket: true,
        onShutdown,
      });
      let receive: (chunk: Buffer) => void;
      const socket = new Duplex({
        read() {},
        write(chunk, _encoding, done) { receive(chunk); done(); },
      });
      const stop = startJsonRpcServer(handler, {
        onData(callback) { receive = callback; },
        write(data) { socket.push(Buffer.from(data)); },
        close() { socket.destroy(); },
      }, { nonFatal: true });
      dispose.push(() => { stop(); socket.destroy(); handler.dispose(); });
      queueMicrotask(() => socket.emit("connect"));
      return socket as Socket;
    };
    const endpoint = { socketPath: "in-memory", connect };
    try {
      expect(await probeAdeRuntimeInfo(endpoint)).toEqual({
        ok: true, pid: process.pid, version: "1.2.155", buildHash: "replacement-build",
      });
      expect(await requestAdeRuntimeShutdown({ ...endpoint, pid: process.pid + 1 })).toMatchObject({ requested: false });
      expect(await requestAdeRuntimeShutdown({ ...endpoint, pid: process.pid })).toEqual({ requested: true });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(onShutdown).toHaveBeenCalledTimes(1);
    } finally {
      for (const close of dispose) close();
    }
  });
});
