import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  startJsonRpcServer,
  type JsonRpcRequest,
  type JsonRpcTransport,
} from "../../jsonrpc";
import {
  bridgeCallTimeoutMs,
  createBuiltInBrowserDesktopBridgeClient,
  DesktopBridgeTimeoutError,
  DesktopBridgeUnavailableError,
  probeDesktopBridge,
} from "./desktopBridgeClient";
import { createDesktopBridgeConnection } from "./desktopBridgeConnection";
import {
  createScenePreviewBridgeClient,
  createScenePreviewerWithHeadlessFallback,
  SCENE_PREVIEW_NO_DESKTOP,
} from "./scenePreviewBridgeClient";
import { JsonRpcResponseError } from "../../lib/jsonRpcClient";
import type { BuiltInBrowserDesktopBridgeClient } from "./desktopBridgeMethods";
import {
  createRemoteBrowserForwarder,
  withRemoteBrowserForwarding,
} from "./remoteBrowserForwarder";

function silentLogger() {
  return {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  };
}

type ServerHandle = {
  socketPath: string;
  connectionCount: () => number;
  close: () => Promise<void>;
};

function createBridgeSocketPath(prefix = "ade-bridge-test"): string {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\${prefix}-${process.pid}-${randomUUID()}`;
  }
  return path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`)),
    "bridge.sock",
  );
}

async function startBridgeServer(
  handler: (request: JsonRpcRequest) => Promise<unknown>,
  socketPath = createBridgeSocketPath(),
): Promise<ServerHandle> {
  const stopHandles = new Set<() => void>();
  const sockets = new Set<net.Socket>();
  let connectionCount = 0;
  const server = net.createServer((conn) => {
    connectionCount += 1;
    sockets.add(conn);
    const transport: JsonRpcTransport = {
      onData: (callback) => conn.on("data", callback),
      write: (data) => conn.write(data),
      close: () => {
        if (!conn.destroyed) conn.destroy();
      },
    };
    const stop = startJsonRpcServer(handler, transport, { nonFatal: true });
    stopHandles.add(stop);
    conn.on("close", () => {
      sockets.delete(conn);
      stopHandles.delete(stop);
      stop();
    });
    conn.on("error", () => {});
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  return {
    socketPath,
    connectionCount: () => connectionCount,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) {
          try {
            s.destroy();
          } catch {
            // ignore
          }
        }
        for (const stop of stopHandles) {
          try {
            stop();
          } catch {
            // ignore
          }
        }
        server.close(() => {
          try {
            fs.unlinkSync(socketPath);
          } catch {
            // ignore
          }
          resolve();
        });
      }),
  };
}

describe("createBuiltInBrowserDesktopBridgeClient", () => {
  let server: ServerHandle | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  it("forwards method + params and resolves the JSON-RPC response", async () => {
    const seen: JsonRpcRequest[] = [];
    server = await startBridgeServer(async (request) => {
      seen.push(request);
      if (request.method === "built_in_browser.navigate") {
        return { ok: true, url: (request.params as { url: string }).url };
      }
      throw new Error(`unexpected method: ${request.method}`);
    });
    const client = createBuiltInBrowserDesktopBridgeClient({
      socketPath: server.socketPath,
      logger: silentLogger(),
    });
    const result = await client.navigate({ url: "https://example.com" });
    expect(result).toEqual({ ok: true, url: "https://example.com" });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe("built_in_browser.navigate");
    expect(seen[0]?.params).toEqual({ url: "https://example.com" });
    client.dispose();
  });

  it("reports a headless machine as bridge-unavailable when no desktop is attached", async () => {
    const missingPath = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), "ade-bridge-test-headless-")),
      "absent.sock",
    );
    const client = createBuiltInBrowserDesktopBridgeClient({
      socketPath: missingPath,
      logger: silentLogger(),
    });
    await expect(client.navigate({ url: "http://localhost:4567" })).rejects.toBeInstanceOf(
      DesktopBridgeUnavailableError,
    );
    client.dispose();
  });

  it("authenticates no-arg methods", async () => {
    const recorded: JsonRpcRequest[] = [];
    server = await startBridgeServer(async (request) => {
      recorded.push(request);
      return { tabs: [] };
    });
    const client = createBuiltInBrowserDesktopBridgeClient({
      socketPath: server.socketPath,
      logger: silentLogger(),
    });
    await client.getStatus();
    expect(recorded[0]?.method).toBe("built_in_browser.getStatus");
    expect(recorded[0]?.params).toEqual({});
    client.dispose();
  });

  it("scopes bridge calls to the runtime project root", async () => {
    const recorded: JsonRpcRequest[] = [];
    server = await startBridgeServer(async (request) => {
      recorded.push(request);
      return { ok: true };
    });
    const client = createBuiltInBrowserDesktopBridgeClient({
      socketPath: server.socketPath,
      projectRoot: "/Users/ade/project-alpha",
      logger: silentLogger(),
    });

    await client.getStatus();
    await client.navigate({ url: "https://example.com", projectRoot: "/tmp/spoof" });

    expect(recorded[0]?.params).toEqual({
      projectRoot: "/Users/ade/project-alpha",
    });
    expect(recorded[1]?.params).toEqual({
      url: "https://example.com",
      projectRoot: "/Users/ade/project-alpha",
    });
    client.dispose();
  });

  it("forwards the runtime project scope while erasing caller routing", async () => {
    const recorded: JsonRpcRequest[] = [];
    server = await startBridgeServer(async (request) => {
      recorded.push(request);
      return { ok: true };
    });
    const client = createBuiltInBrowserDesktopBridgeClient({
      socketPath: server.socketPath,
      projectRoot: "/Users/ade/project-alpha",
      logger: silentLogger(),
    });

    const runtimeScopedNavigate = {
      url: "https://personal.example.test",
      chatSessionId: "chat-personal",
      projectRoot: "/tmp/spoofed-project",
      tabCollection: "personal" as const,
    };
    await client.navigate(runtimeScopedNavigate);

    expect(recorded[0]?.params).toEqual({
      url: "https://personal.example.test",
      chatSessionId: "chat-personal",
      tabCollection: "personal",
    });
    client.dispose();
  });

  it("surfaces a clear error when the bridge socket does not exist", async () => {
    const missingPath = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), "ade-bridge-test-missing-")),
      "absent.sock",
    );
    const client = createBuiltInBrowserDesktopBridgeClient({
      socketPath: missingPath,
      logger: silentLogger(),
    });
    await expect(client.getStatus()).rejects.toThrow(
      /No DAEX Desktop browser is attached to this machine/,
    );
    client.dispose();
  });

  it("propagates JSON-RPC server errors", async () => {
    server = await startBridgeServer(async () => {
      throw new Error("Browser pane is offline");
    });
    const client = createBuiltInBrowserDesktopBridgeClient({
      socketPath: server.socketPath,
      logger: silentLogger(),
    });
    await expect(client.getStatus()).rejects.toThrow(/Browser pane is offline/);
    client.dispose();
  });

  it("keeps the connection when a call answers with an error", async () => {
    let callCount = 0;
    server = await startBridgeServer(async () => {
      callCount += 1;
      if (callCount === 1) throw new Error("temporary");
      return { ok: true };
    });
    const client = createBuiltInBrowserDesktopBridgeClient({
      socketPath: server.socketPath,
      logger: silentLogger(),
    });
    await expect(client.getStatus()).rejects.toThrow(/temporary/);
    const result = await client.getStatus();
    expect(result).toEqual({ ok: true });
    expect(callCount).toBe(2);
    // An answer (a bad selector, a missing element) did not cost a reconnect.
    expect(server.connectionCount()).toBe(1);
    client.dispose();
  });

  it("forgets a cached bridge connection when the socket closes", async () => {
    const socketPath = createBridgeSocketPath("ade-bridge-test-restart");
    let generation = 1;
    server = await startBridgeServer(async () => ({ generation }), socketPath);
    const client = createBuiltInBrowserDesktopBridgeClient({
      socketPath,
      logger: silentLogger(),
    });

    await expect(client.getStatus()).resolves.toEqual({ generation: 1 });
    await server.close();
    server = null;

    generation = 2;
    server = await startBridgeServer(async () => ({ generation }), socketPath);

    await expect(client.getStatus()).resolves.toEqual({ generation: 2 });
    client.dispose();
  });

  it("probes an attached desktop without sending a bridge secret", async () => {
    const recorded: JsonRpcRequest[] = [];
    server = await startBridgeServer(async (request) => {
      recorded.push(request);
      return { authenticated: true };
    });

    await expect(probeDesktopBridge({ socketPath: server.socketPath })).resolves.toEqual({ attached: true });
    expect(recorded).toEqual([expect.objectContaining({
      method: "built_in_browser.authenticate",
      params: {},
    })]);
  });

  it("turns an old desktop's authentication refusal into an update message", async () => {
    server = await startBridgeServer(async () => {
      throw new Error("Desktop bridge authentication failed.");
    });

    await expect(probeDesktopBridge({ socketPath: server.socketPath })).resolves.toEqual({
      attached: false,
      kind: "unreachable",
      reason: "DAEX Desktop is older than DAEX's background service. Restart DAEX Desktop to finish updating.",
    });
  });

  it("times out status probes at the short deadline without tearing down the shared bridge socket", async () => {
    expect(bridgeCallTimeoutMs("getStatus", {})).toBeLessThanOrEqual(4_000);
    expect(bridgeCallTimeoutMs("listTabsForAgent", {})).toBeLessThanOrEqual(4_000);
    // Every open chat polls this one, and a phone's later requests wait behind it.
    expect(bridgeCallTimeoutMs("getStatusForRuntime", {})).toBeLessThanOrEqual(4_000);
    // The desktop may spend 15 s on the user's "Allow" and 20 s on the page.
    expect(bridgeCallTimeoutMs("navigate", {})).toBeGreaterThan(35_000);

    const releaseHungStatus: Array<() => void> = [];
    server = await startBridgeServer(async (request) => {
      if (request.method === "built_in_browser.getStatus") {
        await new Promise<void>((resolve) => {
          releaseHungStatus.push(resolve);
        });
        return { tabs: [] };
      }
      if (request.method === "built_in_browser.navigate") {
        return { ok: true, url: "https://example.com" };
      }
      return { ok: true };
    });

    const client = createBuiltInBrowserDesktopBridgeClient({
      socketPath: server.socketPath,
      logger: silentLogger(),
      statusTimeoutMs: 60,
    });

    // Establish the shared connection with a healthy call first.
    await expect(client.navigate({ url: "https://example.com" })).resolves.toEqual({ ok: true, url: "https://example.com" });
    expect(server.connectionCount()).toBe(1);

    // Status probe times out fast with DesktopBridgeTimeoutError, and leaves the shared socket open.
    await expect(client.getStatus()).rejects.toBeInstanceOf(DesktopBridgeTimeoutError);
    await expect(client.navigate({ url: "https://example.com" })).resolves.toEqual({ ok: true, url: "https://example.com" });
    expect(server.connectionCount()).toBe(1);

    for (const release of releaseHungStatus) release();
    client.dispose();
  });

  it("keeps the shared connection when a page open times out, and says whether the page or the app is slow", async () => {
    let desktopAnswers = true;
    const held: Array<(value: unknown) => void> = [];
    server = await startBridgeServer(async (request) => {
      if (request.method === "built_in_browser.getStatus" && desktopAnswers) {
        return { tabs: [
          { id: "tab-other", url: "https://slow.test/", ownerChatSessionId: "chat-2" },
          { id: "tab-mine", url: "https://slow.test/", ownerChatSessionId: "chat-1" },
        ] };
      }
      return await new Promise((resolve) => held.push(resolve));
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const client = createBuiltInBrowserDesktopBridgeClient({ socketPath: server.socketPath, logger: silentLogger() });
      const received = async (count: number) => {
        while (held.length < count) await new Promise((resolve) => setImmediate(resolve));
      };
      const answer = async (promise: Promise<unknown>, firstMs: number) => {
        const outcome = promise.then(() => "answered", (error: Error) => error.message);
        vi.advanceTimersByTime(firstMs);
        for (;;) {
          const message = await Promise.race([outcome, new Promise<null>((resolve) => setImmediate(() => resolve(null)))]);
          if (message) return message;
          if (!desktopAnswers) vi.advanceTimersByTime(1_000);
        }
      };
      const slowOpen = client.navigate({ url: "slow.test", chatSessionId: "chat-1" });
      await received(1);
      vi.advanceTimersByTime(50_000);
      const click = client.click({ tabId: "tab-mine", selector: "#save" });
      await received(2);

      const message = await answer(slowOpen, bridgeCallTimeoutMs("navigate", {}) - 50_000);
      expect(message).toContain("still answers");
      expect(message).toContain("browser close --tab tab-mine");
      // The other caller on this connection still gets its answer.
      held[1]!({ ok: true });
      await expect(click).resolves.toEqual({ ok: true });
      expect(server.connectionCount()).toBe(1);

      desktopAnswers = false;
      const stuckOpen = client.navigate({ url: "https://stuck.test", chatSessionId: "chat-1" });
      await received(3);
      await expect(answer(stuckOpen, bridgeCallTimeoutMs("navigate", {}))).resolves.toContain("not answering at all");
      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

const forwarderLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as Parameters<typeof createRemoteBrowserForwarder>[0]["logger"];

async function unavailable(): Promise<never> {
  throw new DesktopBridgeUnavailableError("/sock/desktop-bridge.sock", "no desktop here");
}

function makeBridge(overrides: Record<string, unknown> = {}): BuiltInBrowserDesktopBridgeClient {
  return {
    navigate: vi.fn(unavailable),
    createTab: vi.fn(unavailable),
    showPanel: vi.fn(unavailable),
    observe: vi.fn(unavailable),
    dispose: vi.fn(),
    ...overrides,
  } as unknown as BuiltInBrowserDesktopBridgeClient;
}

describe("remote browser forwarder", () => {
  it("carries `awaitingApproval` back so the CLI does not report a live request as failed", async () => {
    // A first-use tunnel port needs a human "Allow" on the desktop, which
    // cannot land inside the 5s ack window. The desktop acks immediately as
    // awaiting-approval and navigates later; without this the CLI printed
    // "no desktop is attached" for a request that was about to succeed.
    const forwarder = createRemoteBrowserForwarder({
      emitEvent: (payload) => {
        const request = payload.event as { requestId: string };
        queueMicrotask(() => {
          forwarder.acknowledgeRemoteRequest({
            requestId: request.requestId,
            desktopLabel: "Studio",
            accepted: true,
            awaitingApproval: true,
          });
        });
      },
      logger: forwarderLogger,
      ackTimeoutMs: 500,
    });
    const bridge = withRemoteBrowserForwarding(makeBridge(), forwarder);

    const result = await bridge.navigate({ url: "http://localhost:3000/" } as never) as Record<string, unknown>;
    expect(result).toMatchObject({
      status: "forwarded_to_desktop",
      acknowledged: true,
      awaitingApproval: true,
      desktopLabel: "Studio",
    });
  });

  it("omits `awaitingApproval` when the desktop navigated straight away", async () => {
    const forwarder = createRemoteBrowserForwarder({
      emitEvent: (payload) => {
        const request = payload.event as { requestId: string };
        queueMicrotask(() => {
          forwarder.acknowledgeRemoteRequest({ requestId: request.requestId, accepted: true });
        });
      },
      logger: forwarderLogger,
      ackTimeoutMs: 500,
    });
    const bridge = withRemoteBrowserForwarding(makeBridge(), forwarder);
    const result = await bridge.navigate({ url: "http://localhost:3000/" } as never) as Record<string, unknown>;
    expect(result.acknowledged).toBe(true);
    expect(result).not.toHaveProperty("awaitingApproval");
  });

  it("forwards a headless `browser open` as a runtime event and reports the ack", async () => {
    const events: Record<string, unknown>[] = [];
    const forwarder = createRemoteBrowserForwarder({
      emitEvent: (payload) => {
        events.push(payload);
        // A desktop holding a remote pin on this machine takes the request.
        const request = payload.event as { requestId: string };
        queueMicrotask(() => {
          forwarder.acknowledgeRemoteRequest({
            requestId: request.requestId,
            desktopLabel: "Studio",
            accepted: true,
          });
        });
      },
      logger: forwarderLogger,
      ackTimeoutMs: 500,
    });
    const bridge = withRemoteBrowserForwarding(makeBridge(), forwarder);

    const result = await bridge.navigate({
      url: "http://localhost:3000/",
      laneId: "lane-1",
      chatSessionId: "chat-1",
    } as never) as Record<string, unknown>;

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("built_in_browser_remote_request");
    expect(events[0].event).toMatchObject({
      url: "http://localhost:3000/",
      laneId: "lane-1",
      chatSessionId: "chat-1",
      openPanel: true,
    });
    expect(result).toMatchObject({
      status: "forwarded_to_desktop",
      url: "http://localhost:3000/",
      acknowledged: true,
      desktopLabel: "Studio",
    });
    expect(typeof result.requestId).toBe("string");
  });

  /**
   * An isolated sign-in must never land in the user's own sign-in. It opens
   * on the user's desktop only through a path that keeps it: the command path,
   * or a pane request path the desktop said carries it. Otherwise it stays on
   * this machine, or is refused when there is no desktop here.
   */
  it("opens an isolated tab where the user sits only through a path that keeps the sign-in", async () => {
    const run = async (desktop: "none" | "takes" | "old-pane" | "new-pane") => {
      const events: Array<{ type: string; event: Record<string, unknown> }> = [];
      const forwarder = createRemoteBrowserForwarder({
        emitEvent: (payload) => {
          const entry = payload as { type: string; event: Record<string, unknown> };
          events.push(entry);
          if (desktop === "none") return;
          const requestId = String(entry.event.requestId);
          queueMicrotask(() => {
            if (entry.type === "built_in_browser_remote_request") {
              forwarder.acknowledgeRemoteRequest({ requestId, desktopLabel: "MacBook", accepted: true });
              return;
            }
            forwarder.replyRemoteCall({ requestId, clientId: "macbook", phase: "taken" });
            forwarder.replyRemoteCall(desktop === "takes"
              ? { requestId, clientId: "macbook", phase: "done", desktopLabel: "MacBook", ok: true, result: { targetTabId: "tab-mac" } }
              : {
                requestId, clientId: "macbook", phase: "done", desktopLabel: "MacBook", ok: false, code: "needs_pane", error: "needs pane",
                ...(desktop === "new-pane" ? { requestCarriesSignIn: true } : {}),
              });
          });
        },
        logger: forwarderLogger,
        resolveOrigin: () => ({ clientId: "macbook", local: false }),
        callTakenTimeoutMs: 20,
        ackTimeoutMs: 20,
      });
      const localNavigate = vi.fn(async () => ({ targetTabId: "tab-here" }));
      const bridge = withRemoteBrowserForwarding(makeBridge({ navigate: localNavigate }), forwarder);
      const result = await bridge.navigate({ url: "http://localhost:3000/login", profile: "viewer", chatSessionId: "chat-1" } as never) as Record<string, unknown>;
      const requests = events.filter((entry) => entry.type === "built_in_browser_remote_request").map((entry) => entry.event);
      const calls = events.filter((entry) => entry.type === "built_in_browser_remote_call").map((entry) => entry.event);
      return { result, requests, calls, localNavigate };
    };

    // The user's desktop runs it, with the sign-in it was asked for.
    const takes = await run("takes");
    expect(takes.result).toMatchObject({ targetTabId: "tab-mac", browserHost: { userComputer: true } });
    expect((takes.calls[0]?.input as Record<string, unknown>).profile).toBe("viewer");
    expect(takes.localNavigate).not.toHaveBeenCalled();

    // An older desktop's pane path would use the user's sign-in: stay here.
    const oldPane = await run("old-pane");
    expect(oldPane.requests).toHaveLength(0);
    expect(oldPane.localNavigate).toHaveBeenCalledTimes(1);
    expect(oldPane.result).toMatchObject({ targetTabId: "tab-here", browserHost: { userElsewhere: true } });

    // A desktop that keeps it on the pane path gets the request with the sign-in.
    const newPane = await run("new-pane");
    expect(newPane.requests).toEqual([expect.objectContaining({ profile: "viewer", targetClientId: "macbook" })]);
    expect(newPane.localNavigate).not.toHaveBeenCalled();

    // No desktop anywhere: refused, never sent to any desktop.
    const forwarder = createRemoteBrowserForwarder({ emitEvent: () => {}, logger: forwarderLogger, ackTimeoutMs: 10 });
    await expect(withRemoteBrowserForwarding(makeBridge(), forwarder).navigate({
      url: "http://localhost:3000/login",
      isolated: true,
      chatSessionId: "chat-1",
    } as never)).rejects.toThrow(/isolated tab.*not sent anywhere else/);
  });

  /**
   * One task stays on one machine: a command for a tab goes to the machine
   * whose browser holds it, an id this daemon does not know is looked up on
   * every desktop first, and a holder that does not answer is an error,
   * never a run in a browser that does not have the tab.
   */
  it("loads a background localhost page over the chat's own tab there, never one the person took", async () => {
    const run = async (tab: Record<string, unknown>, method: "navigate" | "createTab" = "navigate") => {
      const requests: Record<string, unknown>[] = [];
      const forwarder = createRemoteBrowserForwarder({
        emitEvent: (payload) => {
          const { type, event } = payload as { type: string; event: Record<string, unknown> };
          const requestId = String(event.requestId);
          queueMicrotask(() => {
            if (type === "built_in_browser_remote_request") {
              requests.push(event);
              forwarder.acknowledgeRemoteRequest({ requestId, desktopLabel: "MacBook", accepted: true });
              return;
            }
            forwarder.replyRemoteCall({ requestId, clientId: "macbook", phase: "taken" });
            forwarder.replyRemoteCall({
              requestId, clientId: "macbook", phase: "done", desktopLabel: "MacBook",
              ...(event.method === "getStatus"
                ? { ok: true, result: { tabs: [{ id: "tab-1", openedBy: "chat", ownerChatSessionId: "chat-1", keptByPerson: false, ...tab }] } }
                : { ok: false, code: "needs_pane", error: "needs pane" }),
            });
          });
        },
        logger: forwarderLogger,
        resolveOrigin: () => ({ clientId: "macbook", local: false }),
        callTakenTimeoutMs: 20,
        ackTimeoutMs: 20,
      });
      await withRemoteBrowserForwarding(makeBridge(), forwarder)[method]({
        url: "http://localhost:3000/", background: true, openPanel: false, reuseOwnedTab: method === "navigate", laneId: "lane-1", chatSessionId: "chat-1",
      } as never);
      expect(requests).toHaveLength(1);
      return { tabId: requests[0]!.tabId, newTab: requests[0]!.newTab };
    };
    expect(await run({})).toEqual({ tabId: "tab-1", newTab: undefined });
    expect(await run({ keptByPerson: true })).toEqual({ tabId: undefined, newTab: true });
    expect(await run({ ownerChatSessionId: "chat-2" })).toEqual({ tabId: undefined, newTab: true });
    expect(await run({}, "createTab")).toEqual({ tabId: undefined, newTab: true });
  });

  it("sends a tab's commands to the machine that holds it", async () => {
    const online = new Map<string, boolean>([["macbook", true], ["windows", true]]);
    const windowsTab = "tab-windows-1";
    const ran: string[] = [];
    const forwarder = createRemoteBrowserForwarder({
      emitEvent: (payload) => {
        const call = payload.event as { requestId: string; method: string; targetClientId: string; broadcast?: boolean; input: Record<string, unknown> };
        for (const [clientId, up] of online) {
          if (!up || (!call.broadcast && call.targetClientId !== clientId)) continue;
          queueMicrotask(() => {
            forwarder.replyRemoteCall({ requestId: call.requestId, clientId, phase: "taken" });
            if (call.method === "listTabsForAgent") {
              const tabs = clientId === "windows" ? [{ id: windowsTab }] : [];
              forwarder.replyRemoteCall({ requestId: call.requestId, clientId, phase: "done", desktopLabel: clientId, ok: true, result: { tabs, tabCount: tabs.length, tabLimit: 20 } });
              return;
            }
            ran.push(`${clientId}:${call.method}:${String(call.input.tabId ?? "")}`);
            const found = clientId === "windows" ? call.input.tabId === windowsTab : call.input.tabId === undefined;
            forwarder.replyRemoteCall(found
              ? { requestId: call.requestId, clientId, phase: "done", desktopLabel: clientId, ok: true, result: { targetTabId: call.method === "navigate" ? "tab-mac-1" : undefined } }
              : { requestId: call.requestId, clientId, phase: "done", desktopLabel: clientId, ok: false, error: `Browser tab not found: ${String(call.input.tabId)}` });
          });
        }
      },
      logger: forwarderLogger,
      resolveOrigin: () => ({ clientId: "macbook", local: false }),
      callTakenTimeoutMs: 20,
      broadcastWaitMs: { first: 30, known: 60 },
    });
    const local = vi.fn(async (input: Record<string, unknown>) => ({ from: "here", targetTabId: input.tabId ?? null }));
    const bridge = withRemoteBrowserForwarding(makeBridge({
      click: local,
      listTabsForAgent: vi.fn(async () => ({ tabs: [], tabCount: 0, tabLimit: 20 })),
    }), forwarder);

    // A tab this daemon has never seen is found on the Windows desktop, and
    // the click runs there, not on the user's MacBook or here.
    const clicked = await bridge.click({ chatSessionId: "chat-1", tabId: windowsTab } as never) as Record<string, unknown>;
    expect(clicked.browserHost).toMatchObject({ machine: "windows", userComputer: false });
    expect(ran).toEqual([`macbook:click:${windowsTab}`, `windows:click:${windowsTab}`]);

    // Now known, the next command goes straight there.
    await bridge.click({ chatSessionId: "chat-1", tabId: windowsTab } as never);
    expect(ran.at(-1)).toBe(`windows:click:${windowsTab}`);
    expect(ran).toHaveLength(3);

    // A stale local route must not lose a command when its desktop has
    // since gone away. Rediscover the tab without acting on any other tab.
    await bridge.click({ chatSessionId: "chat-1", tabId: windowsTab, here: true } as never);
    local.mockRejectedValueOnce(new DesktopBridgeUnavailableError("/sock/desktop-bridge.sock", "headless"));
    await bridge.click({ chatSessionId: "chat-1" } as never);
    expect(ran.at(-1)).toBe(`windows:click:${windowsTab}`);

    // The holder goes away: the command fails and runs nowhere else.
    online.set("windows", false);
    await expect(bridge.click({ chatSessionId: "chat-1", tabId: windowsTab } as never))
      .rejects.toThrow(/windows, which did not answer.*did not run anywhere/);
    expect(local).toHaveBeenCalledTimes(2);
    expect(ran).toHaveLength(4);
  });

  it("stops waiting when no desktop answers, instead of failing the command", async () => {
    const forwarder = createRemoteBrowserForwarder({
      emitEvent: () => {},
      logger: forwarderLogger,
      ackTimeoutMs: 10,
    });
    const bridge = withRemoteBrowserForwarding(makeBridge(), forwarder);

    const result = await bridge.createTab({ url: "http://127.0.0.1:5173/" } as never);

    expect(result).toMatchObject({
      status: "forwarded_to_desktop",
      acknowledged: false,
      desktopLabel: null,
    });
  });

  it("carries a desktop's refusal back so the CLI can say why", async () => {
    const forwarder = createRemoteBrowserForwarder({
      emitEvent: (payload) => {
        const request = payload.event as { requestId: string };
        queueMicrotask(() => {
          forwarder.acknowledgeRemoteRequest({
            requestId: request.requestId,
            desktopLabel: "This computer",
            accepted: false,
            reason: "Reaching port 8080 on Mac Studio was not allowed.",
          });
        });
      },
      logger: forwarderLogger,
      ackTimeoutMs: 500,
    });
    const bridge = withRemoteBrowserForwarding(makeBridge(), forwarder);

    const result = await bridge.showPanel({ url: "http://localhost:8080/" } as never);

    expect(result).toMatchObject({
      acknowledged: false,
      reason: "Reaching port 8080 on Mac Studio was not allowed.",
    });
  });

  it("leaves tab-scoped actions failing, and passes a working bridge straight through", async () => {
    const forwarder = createRemoteBrowserForwarder({ emitEvent: () => {}, logger: forwarderLogger });
    const navigate = vi.fn(async () => ({ attached: true }));
    const bridge = withRemoteBrowserForwarding(makeBridge({ navigate }), forwarder);

    // `observe` acts on a specific live tab; no other desktop can stand in.
    await expect(bridge.observe({} as never)).rejects.toThrow(DesktopBridgeUnavailableError);
    // With a desktop attached here, nothing is forwarded.
    await expect(bridge.navigate({ url: "http://localhost:3000/" } as never))
      .resolves.toEqual({ attached: true });
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      label: "`open --panel` while the user talks from another machine",
      origin: { clientId: "macbook", local: false },
      method: "navigate" as const,
      args: { url: "http://localhost:4180/", chatSessionId: "chat-1", openPanel: true },
      localArgs: null,
      forwards: [{ kind: "request", target: "macbook" }],
    },
    {
      label: "`open --panel` while the user is at this machine",
      origin: { clientId: "studio", local: true },
      method: "navigate" as const,
      args: { url: "http://localhost:4180/", chatSessionId: "chat-1", openPanel: true },
      localArgs: { openPanel: true },
      forwards: [],
    },
    {
      label: "`open --panel` when nobody can tell where the user is",
      origin: null,
      method: "navigate" as const,
      args: { url: "http://localhost:4180/", chatSessionId: "chat-1", openPanel: true },
      localArgs: { openPanel: true },
      forwards: [{ kind: "request", target: null }],
    },
    {
      label: "an agent opening a tab for itself",
      origin: { clientId: "macbook", local: false },
      method: "navigate" as const,
      args: { url: "http://localhost:4180/", chatSessionId: "chat-1", openPanel: false },
      localArgs: null,
      // An agent's own open now loads quietly in a background tab on the
      // user's desktop (the call path), so this machine's bridge is not used.
      forwards: [{ kind: "call", target: "macbook" }],
    },
    {
      label: "`browser panel` while the user talks from another machine",
      origin: { clientId: "macbook", local: false },
      method: "showPanel" as const,
      args: { chatSessionId: "chat-1" },
      localArgs: null,
      forwards: [{ kind: "request", target: "macbook" }],
    },
  ])("with a desktop here, routes $label", async ({ origin, method, args, localArgs, forwards }) => {
    const emitted: Array<{ kind: string; target: string | null }> = [];
    const forwarder = createRemoteBrowserForwarder({
      emitEvent: (payload) => {
        const request = payload.event as { requestId: string; targetClientId?: string | null };
        const kind = payload.type === "built_in_browser_remote_call" ? "call" : "request";
        emitted.push({ kind, target: request.targetClientId ?? null });
        queueMicrotask(() => {
          if (kind === "call") {
            forwarder.replyRemoteCall({ requestId: request.requestId, clientId: "macbook", phase: "taken", desktopLabel: "MacBook" });
            forwarder.replyRemoteCall({ requestId: request.requestId, clientId: "macbook", phase: "done", desktopLabel: "MacBook", ok: true, result: { attached: true } });
          } else {
            forwarder.acknowledgeRemoteRequest({ requestId: request.requestId, desktopLabel: "MacBook", accepted: true });
          }
        });
      },
      logger: forwarderLogger,
      resolveOrigin: () => origin,
      ackTimeoutMs: 500,
      callTakenTimeoutMs: 500,
    });
    const local = vi.fn(async () => ({ attached: true }));
    const bridge = withRemoteBrowserForwarding(makeBridge({ [method]: local }), forwarder);

    await bridge[method](args as never);

    // A command that acts on the chat's tabs runs where the user is, or falls
    // back to this machine only when nobody there takes it; a plain open that
    // shows the panel is a request to the user's desktop instead.
    if (localArgs) {
      expect(local).toHaveBeenCalledTimes(1);
      expect(local).toHaveBeenCalledWith(expect.objectContaining({ url: args.url, ...localArgs }));
    } else {
      expect(local).not.toHaveBeenCalled();
    }
    expect(emitted).toEqual(forwards);
  });

  it("forwards from a real headless runtime when no desktop is attached", async () => {
    const missingPath = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), "ade-bridge-test-forward-")),
      "absent.sock",
    );
    const emitted: Record<string, unknown>[] = [];
    const forwarder = createRemoteBrowserForwarder({
      emitEvent: (payload) => {
        emitted.push(payload);
        const request = payload.event as { requestId: string };
        queueMicrotask(() => {
          forwarder.acknowledgeRemoteRequest({
            requestId: request.requestId,
            desktopLabel: "Studio",
            accepted: true,
            awaitingApproval: true,
          });
        });
      },
      logger: forwarderLogger,
      ackTimeoutMs: 500,
    });
    const headless = createBuiltInBrowserDesktopBridgeClient({
      socketPath: missingPath,
      logger: silentLogger(),
    });
    const bridge = withRemoteBrowserForwarding(headless, forwarder);

    const result = await bridge.navigate({
      url: "http://localhost:4567/",
    } as never) as Record<string, unknown>;

    expect(emitted).toHaveLength(1);
    expect(result).toMatchObject({
      status: "forwarded_to_desktop",
      url: "http://localhost:4567/",
      acknowledged: true,
      awaitingApproval: true,
      desktopLabel: "Studio",
    });
    headless.dispose();
  });

  it("ignores an acknowledgement for a request nobody is waiting on", () => {
    const forwarder = createRemoteBrowserForwarder({ emitEvent: () => {}, logger: forwarderLogger });
    expect(forwarder.acknowledgeRemoteRequest({ requestId: "bbr-gone" })).toEqual({ ok: false });
    expect(forwarder.acknowledgeRemoteRequest({})).toEqual({ ok: false });
  });

  it("sends a tab command to the user's desktop and reports where it ran", async () => {
    const emitted: Record<string, unknown>[] = [];
    const forwarder = createRemoteBrowserForwarder({
      emitEvent: (payload) => {
        emitted.push(payload);
        const call = payload.event as { requestId: string };
        queueMicrotask(() => {
          forwarder.replyRemoteCall({ requestId: call.requestId, clientId: "studio", phase: "taken", desktopLabel: "Studio" });
          forwarder.replyRemoteCall({ requestId: call.requestId, clientId: "studio", phase: "done", desktopLabel: "Studio", ok: true, result: { elements: ["a"] } });
        });
      },
      logger: forwarderLogger,
      resolveOrigin: () => ({ clientId: "studio", local: false }),
      callTakenTimeoutMs: 500,
    });
    const local = vi.fn(async () => ({ elements: ["local"] }));
    const bridge = withRemoteBrowserForwarding(makeBridge({ observe: local }), forwarder);

    const result = await bridge.observe({ chatSessionId: "chat-1", tabId: "tab-1" } as never) as Record<string, unknown>;

    expect(result).toMatchObject({
      elements: ["a"],
      browserHost: { machine: "Studio", userComputer: true },
    });
    expect(local).not.toHaveBeenCalled();
    expect(emitted.map((entry) => entry.type)).toEqual(["built_in_browser_remote_call"]);
  });

  it("falls back to this machine when nobody takes the call, then skips the silent desktop", async () => {
    const emitted: Record<string, unknown>[] = [];
    const forwarder = createRemoteBrowserForwarder({
      emitEvent: (payload) => { emitted.push(payload); },
      logger: forwarderLogger,
      resolveOrigin: () => ({ clientId: "studio", local: false }),
      callTakenTimeoutMs: 5,
    });
    const local = vi.fn(async () => ({ attached: true }));
    const bridge = withRemoteBrowserForwarding(makeBridge({ observe: local }), forwarder);
    const remoteCalls = () => emitted.filter((entry) => entry.type === "built_in_browser_remote_call");

    const first = await bridge.observe({ chatSessionId: "chat-1" } as never) as Record<string, unknown>;
    expect(first).toMatchObject({
      attached: true,
      browserHost: { machine: "this machine", userComputer: false, userElsewhere: true },
    });
    expect(local).toHaveBeenCalledTimes(1);
    expect(remoteCalls()).toHaveLength(1);

    // Inside the "desktop stayed silent" window this chat's commands run
    // here without waiting out the call clock again.
    const second = await bridge.observe({ chatSessionId: "chat-1" } as never) as Record<string, unknown>;
    expect(second).toMatchObject({ attached: true, browserHost: { userElsewhere: true } });
    expect(local).toHaveBeenCalledTimes(2);
    expect(remoteCalls()).toHaveLength(1);
  });

  it("takes a remote-call reply only from the desktop it was sent to", async () => {
    const emitted: Record<string, unknown>[] = [];
    let requestId = "";
    const forwarder = createRemoteBrowserForwarder({
      emitEvent: (payload) => {
        emitted.push(payload);
        requestId = (payload.event as { requestId: string }).requestId;
      },
      logger: forwarderLogger,
      resolveOrigin: () => ({ clientId: "studio", local: false }),
      callTakenTimeoutMs: 500,
    });
    const local = vi.fn(async () => ({ from: "local" }));
    const bridge = withRemoteBrowserForwarding(makeBridge({ observe: local }), forwarder);

    const pending = bridge.observe({ chatSessionId: "chat-1" } as never);
    await vi.waitFor(() => expect(requestId).not.toBe(""));

    // A reply from a desktop that was not asked is ignored, so it cannot
    // settle the call with a wrong answer.
    expect(forwarder.replyRemoteCall({ requestId, clientId: "someone-else", phase: "done", ok: true, result: { from: "wrong" } })).toEqual({ ok: false });
    expect(forwarder.replyRemoteCall({ requestId, clientId: "studio", phase: "taken", desktopLabel: "Studio" })).toEqual({ ok: true });
    expect(forwarder.replyRemoteCall({ requestId, clientId: "studio", phase: "done", desktopLabel: "Studio", ok: true, result: { from: "right" } })).toEqual({ ok: true });

    const result = await pending as Record<string, unknown>;
    expect(result).toMatchObject({ from: "right", browserHost: { machine: "Studio", userComputer: true } });
    expect(local).not.toHaveBeenCalled();
  });

  it("refuses `--here` with no desktop on this machine instead of forwarding", async () => {
    const emitted: Record<string, unknown>[] = [];
    const forwarder = createRemoteBrowserForwarder({
      emitEvent: (payload) => { emitted.push(payload); },
      logger: forwarderLogger,
      resolveOrigin: () => ({ clientId: "studio", local: false }),
      ackTimeoutMs: 20,
    });
    const bridge = withRemoteBrowserForwarding(makeBridge(), forwarder);

    await expect(bridge.navigate({
      url: "http://localhost:3000/",
      chatSessionId: "chat-1",
      here: true,
    } as never)).rejects.toThrow(/--here/);
    expect(emitted).toHaveLength(0);
  });

  it("refuses a background open with no desktop instead of opening a window on the lane's screen", async () => {
    const openOnOwnScreen = vi.fn(async () => ({ app: "Safari" }) as never);
    const forwarder = createRemoteBrowserForwarder({
      emitEvent: () => {}, logger: forwarderLogger, ackTimeoutMs: 10, desktopsConnected: () => false, openOnOwnScreen,
    });
    const bridge = withRemoteBrowserForwarding(makeBridge(), forwarder);
    const open = { url: "https://example.com", laneId: "lane-1", chatSessionId: "chat-1", openPanel: false };

    await expect(bridge.navigate({ ...open, background: true } as never)).rejects.toThrow(/DAEX Desktop is not running/);
    expect(openOnOwnScreen).not.toHaveBeenCalled();
    // Without --background the lane's screen is still the fallback.
    await expect(bridge.navigate(open as never)).resolves.toMatchObject({ status: "opened_on_lane_screen" });
  });

  it("appends lane-screen next step on `--isolated --here` without downgrading isolation", async () => {
    const forwarder = createRemoteBrowserForwarder({
      emitEvent: () => {},
      logger: forwarderLogger,
      ackTimeoutMs: 10,
      noDesktopNextStep: (url) => `Run \`daex screen open ${url}\`.`,
    });
    const bridge = withRemoteBrowserForwarding(makeBridge(), forwarder);

    await expect(bridge.navigate({
      url: "http://localhost:3000/login",
      chatSessionId: "chat-1",
      isolated: true,
      here: true,
    } as never)).rejects.toThrow(/isolated tab.*not sent anywhere else.*daex screen open http:\/\/localhost:3000\/login/i);
  });

  it("reports truthful availability and isolatedTabs when local status is unavailable or timed out", async () => {
    const forwarder = createRemoteBrowserForwarder({
      emitEvent: () => {},
      logger: forwarderLogger,
      broadcastWaitMs: { first: 10, known: 10 },
    });
    const timedOutBridge = withRemoteBrowserForwarding(
      makeBridge({
        getStatus: vi.fn(async () => {
          throw new DesktopBridgeTimeoutError("getStatus", 3500, "Desktop browser bridge call getStatus timed out after 3500ms.");
        }),
        listTabsForAgent: vi.fn(async () => {
          throw new DesktopBridgeTimeoutError("listTabsForAgent", 3500, "timed out");
        }),
      }),
      forwarder,
    );

    const status = await timedOutBridge.getStatus({ allMachines: true } as never) as {
      availability: string;
      route: { availability: string; isolatedTabs: string; reason: string };
    };
    expect(status.availability).toBe("timed_out");
    expect(status.route.availability).toBe("timed_out");
    expect(status.route.isolatedTabs).toMatch(/unavailable/i);
    expect(status.route.isolatedTabs).not.toBe("this machine's browser");
  });

  it("keeps a file command off the user's desktop until a command ran here", async () => {
    const forwarder = createRemoteBrowserForwarder({
      emitEvent: () => {},
      logger: forwarderLogger,
      resolveOrigin: () => ({ clientId: "studio", local: false }),
      callTakenTimeoutMs: 5,
    });
    const uploadFile = vi.fn(async () => ({ uploaded: true }));
    const observe = vi.fn(async () => ({ attached: true }));
    const bridge = withRemoteBrowserForwarding(makeBridge({ uploadFile, observe }), forwarder);

    // The chat's browser is the user's, so a file on this machine is refused.
    await expect(bridge.uploadFile({ chatSessionId: "chat-1", path: "/tmp/a.png" } as never)).rejects.toThrow(/--here/);
    expect(uploadFile).not.toHaveBeenCalled();

    // A tab command the user's desktop never takes runs here, which records
    // that this chat's browser is on this machine after all.
    await bridge.observe({ chatSessionId: "chat-1" } as never);
    expect(observe).toHaveBeenCalledTimes(1);

    const result = await bridge.uploadFile({ chatSessionId: "chat-1", path: "/tmp/a.png" } as never);
    expect(result).toMatchObject({ uploaded: true, browserHost: { userElsewhere: true } });
    expect(uploadFile).toHaveBeenCalledTimes(1);
  });

  it("writes a done reply's file where the agent can read it and clears foreign paths", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-forwarder-files-"));
    try {
      const bytes = Buffer.from("screenshot-bytes", "utf8");
      const forwarder = createRemoteBrowserForwarder({
        emitEvent: (payload) => {
          const call = payload.event as { requestId: string };
          queueMicrotask(() => {
            forwarder.replyRemoteCall({
              requestId: call.requestId,
              clientId: "studio",
              phase: "done",
              desktopLabel: "Studio",
              ok: true,
              result: {
                observation: { filePath: "/Users/user/on/studio/shot.png", relativePath: "shot.png" },
                thumbnail: { filePath: "/Users/user/on/studio/thumb.png" },
              },
              files: [
                { pointer: ["observation", "filePath"], fileName: "shot.png", base64: bytes.toString("base64") },
              ],
            });
          });
        },
        logger: forwarderLogger,
        resolveOrigin: () => ({ clientId: "studio", local: false }),
        receivedFilesDir: dir,
        callTakenTimeoutMs: 500,
      });
      const bridge = withRemoteBrowserForwarding(makeBridge({ observe: vi.fn(async () => ({})) }), forwarder);

      const result = await bridge.observe({ chatSessionId: "chat-1" } as never) as unknown as {
        observation: { filePath: string; relativePath: string | null };
        thumbnail: { filePath: string | null };
      };

      // The bytes that crossed the wire are the bytes on disk here.
      expect(fs.readFileSync(result.observation.filePath)).toEqual(bytes);
      expect(result.observation.relativePath).toBeNull();
      // The thumbnail was never sent, so its path on the desktop is dropped.
      expect(result.thumbnail.filePath).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not keep more than four files from one reply", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-forwarder-files-cap-"));
    try {
      const pointers = [0, 1, 2, 3, 4];
      const forwarder = createRemoteBrowserForwarder({
        emitEvent: (payload) => {
          const call = payload.event as { requestId: string };
          queueMicrotask(() => {
            forwarder.replyRemoteCall({
              requestId: call.requestId,
              clientId: "studio",
              phase: "done",
              desktopLabel: "Studio",
              ok: true,
              result: Object.fromEntries(pointers.map((n) => [`f${n}`, { filePath: `/Users/user/on/studio/f${n}.png` }])),
              files: pointers.map((n) => ({
                pointer: [`f${n}`, "filePath"],
                fileName: `f${n}.png`,
                base64: Buffer.from(`bytes-${n}`, "utf8").toString("base64"),
              })),
            });
          });
        },
        logger: forwarderLogger,
        resolveOrigin: () => ({ clientId: "studio", local: false }),
        receivedFilesDir: dir,
        callTakenTimeoutMs: 500,
      });
      const bridge = withRemoteBrowserForwarding(makeBridge({ observe: vi.fn(async () => ({})) }), forwarder);

      const result = await bridge.observe({ chatSessionId: "chat-1" } as never) as unknown as Record<string, { filePath: string | null }>;

      for (const n of [0, 1, 2, 3]) {
        expect(fs.readFileSync(result[`f${n}`].filePath as string)).toEqual(Buffer.from(`bytes-${n}`, "utf8"));
      }
      // The fifth file is past the cap, so its desktop-only path is dropped.
      expect(result.f4.filePath).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * The shared connection the desktop-only engines reach through. The desktop
 * ties work (a recording, a demo job) to the connection that started it, so the
 * socket survives a call that fails as an ANSWER and is dropped only when the
 * transport itself is gone.
 */
describe("createDesktopBridgeConnection", () => {
  let server: ServerHandle | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  function open(overrides: Partial<Parameters<typeof createDesktopBridgeConnection>[0]> = {}) {
    return createDesktopBridgeConnection({
      socketPath: "/nonexistent/bridge.sock",
      unavailableMessage: "no desktop attached",
      closedMessage: "connection closed",
      ...overrides,
    });
  }

  it("keeps the socket open when a call answers with an error", async () => {
    let calls = 0;
    server = await startBridgeServer(async () => {
      calls += 1;
      if (calls === 1) throw new Error("render failed");
      return { ok: true };
    });
    const connection = open({ socketPath: server.socketPath });

    await expect(connection.request("scene_preview.render", {}, 5_000)).rejects.toThrow("render failed");
    await expect(connection.request("scene_preview.render", {}, 5_000)).resolves.toEqual({ ok: true });
    // The error answer did not cost a reconnect.
    expect(server.connectionCount()).toBe(1);
  });

  it("refuses a call made after close", async () => {
    const connection = open();
    connection.close();
    await expect(connection.request("scene_preview.render", {}, 5_000))
      .rejects.toThrow("connection closed");
  });
});

/**
 * The scene preview client queues its own renders. The desktop runs them one at
 * a time anyway, but the queue is what starts each request's timeout when it is
 * sent, so a preview waiting behind two slow ones does not time out in transit
 * and drop the shared socket.
 */
describe("createScenePreviewBridgeClient", () => {
  let server: ServerHandle | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  it("sends one render at a time", async () => {
    let active = 0;
    let maxActive = 0;
    let received = 0;
    const gates: Array<() => void> = [];
    server = await startBridgeServer(async () => {
      received += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => gates.push(resolve));
      active -= 1;
      return { title: null, width: 720, height: 0, readyMs: null, settledMs: null, screenshotBase64: null, problems: [] };
    });
    const previewer = createScenePreviewBridgeClient({
      socketPath: server.socketPath,
    });

    const first = previewer.render({ source: "<p>a</p>" });
    const second = previewer.render({ source: "<p>b</p>" });
    await vi.waitFor(() => expect(received).toBe(1));
    // The second has not reached the server while the first is outstanding.
    expect(received).toBe(1);
    gates[0]!();
    await vi.waitFor(() => expect(received).toBe(2));
    gates[1]!();
    const results = await Promise.all([first, second]);
    previewer.dispose();

    expect(results).toHaveLength(2);
    expect(maxActive).toBe(1);
  });

  it("falls back once to headless on transport-unavailable errors, never on JSON-RPC application errors", async () => {
    const headlessResult = { title: "Headless", width: 720, height: 120, readyMs: 10, settledMs: 20, screenshotBase64: "abc", problems: [] };
    const headlessRender = vi.fn(async () => headlessResult);
    const desktopRender = vi.fn()
      .mockRejectedValueOnce(new Error(SCENE_PREVIEW_NO_DESKTOP))
      .mockRejectedValueOnce(new JsonRpcResponseError("Scene policy blocked script"));
    const onFallback = vi.fn();
    const previewer = createScenePreviewerWithHeadlessFallback({
      getDesktopPreviewer: () => ({ render: desktopRender, dispose: () => {} }),
      getHeadlessPreviewer: () => ({ render: headlessRender, dispose: () => {} }),
      onFallback,
    });

    await expect(previewer.render({ source: "<p>ok</p>" })).resolves.toEqual(headlessResult);
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(headlessRender).toHaveBeenCalledTimes(1);

    await expect(previewer.render({ source: "<script>bad()</script>" }))
      .rejects.toThrow("Scene policy blocked script");
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(headlessRender).toHaveBeenCalledTimes(1);
  });
});
