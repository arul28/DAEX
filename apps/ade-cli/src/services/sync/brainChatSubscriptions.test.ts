import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentChatEventEnvelope } from "../../../../desktop/src/shared/types";
import { createEventBuffer } from "../../eventBuffer";
import { createMultiProjectRpcRequestHandler } from "../../multiProjectRpcServer";
import { ProjectRegistry } from "../projects/projectRegistry";
import type { ProjectScopeRegistry } from "../projects/projectScope";
import { createBrainChatSubscriptions, type BrainChatPeer } from "./brainChatSubscriptions";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brain-chat-subs-"));
  tempDirs.push(dir);
  const transcriptPath = path.join(dir, "scout-chat.jsonl");
  const sent: Array<{ type: string; payload: unknown }> = [];
  const changed = vi.fn();
  const subscriptions = createBrainChatSubscriptions({
    logger: { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} } as never,
    foreignChatProvider: { resolveTranscriptPath: () => transcriptPath },
    send: (_ws, type, payload) => {
      sent.push({ type, payload });
      return true;
    },
    isPeerBackpressured: () => false,
    onTranscriptChanged: changed,
  });
  const peer: BrainChatPeer = { ws: {} as WebSocket, metadata: null, chatSubscriptions: new Map() };
  return { transcriptPath, sent, changed, subscriptions, peer };
}

describe("brain chat subscriptions", () => {
  it("keeps a not-yet-written transcript subscribed and pushes its first row as soon as it is written", async () => {
    const { transcriptPath, sent, changed, subscriptions, peer } = setup();
    await subscriptions.subscribe(
      peer,
      "subscribe-1",
      { sessionId: "scout-chat", projectId: "daex-bots-scope" },
      () => true,
    );
    // An empty snapshot, and the subscription stays live for the first turn.
    expect(sent).toHaveLength(1);
    expect(sent[0]?.type).toBe("chat_subscribe");
    expect((sent[0]?.payload as { events: unknown[] }).events).toEqual([]);
    expect(peer.chatSubscriptions.has("scout-chat")).toBe(true);

    changed.mockClear();
    const row: AgentChatEventEnvelope = {
      sessionId: "scout-chat",
      timestamp: "2026-12-14T12:00:00.000Z",
      sequence: 1,
      event: { type: "text", text: "first words" },
    };
    fs.appendFileSync(transcriptPath, `${JSON.stringify(row)}\n`, "utf8");
    // The file change itself asks for a tail: no timer tick needed.
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(peer), { timeout: 3_000 });

    await subscriptions.pump(peer, () => true);
    const events = sent.filter((entry) => entry.type === "chat_event");
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0]?.payload)).toContain("first words");
    // A second tail never sends the same row twice.
    await subscriptions.pump(peer, () => true);
    expect(sent.filter((entry) => entry.type === "chat_event")).toHaveLength(1);

    subscriptions.releasePeer(peer);
    expect(peer.chatSubscriptions.size).toBe(0);
  });

  it("filters background chat streaming deltas via runtimeEvents chatSessionIds while forwarding lifecycle edges", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brain-chat-filter-"));
    tempDirs.push(dir);
    const rawProjectRoot = path.join(dir, "repo");
    fs.mkdirSync(rawProjectRoot, { recursive: true });
    const projectRoot = fs.realpathSync.native(rawProjectRoot);
    const home = path.join(dir, "home");
    const registry = new ProjectRegistry({
      adeDir: home,
      projectsPath: path.join(home, "projects.json"),
      secretsDir: path.join(home, "secrets"),
      sockDir: path.join(home, "sock"),
      socketPath: path.join(home, "sock", "ade.sock"),
      desktopBridgeSocketPath: path.join(home, "sock", "desktop-bridge.sock"),
      binDir: path.join(home, "bin"),
      runtimeDir: path.join(home, "runtime"),
    });
    const added = registry.add(projectRoot);
    const eventBuffer = createEventBuffer();
    const scopeRegistry = {
      get: vi.fn(async () => ({
        registryProjectId: added.projectId,
        record: added,
        runtime: { eventBuffer, dispose: vi.fn() },
        dispose: vi.fn(),
      })),
      onDispose: () => () => {},
      ensureSyncHost: vi.fn(),
      dispose: vi.fn(),
      disposeAll: vi.fn(),
    } as unknown as ProjectScopeRegistry;
    const handler = createMultiProjectRpcRequestHandler({ serverVersion: "test", projectRegistry: registry, scopeRegistry });
    try {
      const forwarded: string[] = [];
      handler.setNotifier((method, params) => {
        if (method !== "runtime/event") return;
        const p = (typeof params === "string" ? JSON.parse(params) : params) as {
          event: { payload: { sessionId?: string; event?: { type?: string } } };
        };
        forwarded.push(`${p.event.payload.sessionId}:${p.event.payload.event?.type}`);
      });
      const init = (await handler({ jsonrpc: "2.0", id: 0, method: "ade/initialize", params: {} })) as {
        capabilities: { chatEventFilter?: boolean };
      };
      expect(init.capabilities.chatEventFilter).toBe(true);
      const sub = (await handler({
        jsonrpc: "2.0",
        id: 1,
        method: "runtimeEvents.subscribe",
        params: { projectId: added.projectId, replay: false, chatSessionIds: ["sess-open"] },
      })) as { subscriptionId: string };
      eventBuffer.push({ timestamp: "t1", category: "runtime", payload: { sessionId: "sess-open", timestamp: "t1", event: { type: "text", text: "hi" } } });
      eventBuffer.push({ timestamp: "t2", category: "runtime", payload: { sessionId: "sess-bg", timestamp: "t2", event: { type: "text", text: "drop" } } });
      eventBuffer.push({ timestamp: "t3", category: "runtime", payload: { sessionId: "sess-bg", timestamp: "t3", event: { type: "done" } } });
      await handler({ jsonrpc: "2.0", id: 2, method: "runtimeEvents.setChatEventFilter", params: { subscriptionId: sub.subscriptionId, chatSessionIds: ["sess-bg"] } });
      eventBuffer.push({ timestamp: "t4", category: "runtime", payload: { sessionId: "sess-bg", timestamp: "t4", event: { type: "reasoning", text: "ok" } } });
      eventBuffer.push({ timestamp: "t5", category: "runtime", payload: { sessionId: "sess-open", timestamp: "t5", event: { type: "text", text: "drop" } } });
      await handler({ jsonrpc: "2.0", id: 3, method: "runtimeEvents.setChatEventFilter", params: { subscriptionId: sub.subscriptionId, chatSessionIds: null } });
      eventBuffer.push({ timestamp: "t6", category: "runtime", payload: { sessionId: "sess-open", timestamp: "t6", event: { type: "text", text: "all" } } });
      expect(forwarded).toEqual(["sess-open:text", "sess-bg:done", "sess-bg:reasoning", "sess-open:text"]);
    } finally {
      handler.dispose();
    }
  });
});
