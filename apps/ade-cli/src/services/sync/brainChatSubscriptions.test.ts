import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentChatEventEnvelope } from "../../../../desktop/src/shared/types";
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
});
