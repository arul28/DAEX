import { describe, expect, it } from "vitest";
import {
  readChatProvenance,
  readScoutAskCall,
  readScoutAskReplies,
  scoutAskHandoff,
} from "./chatHandoff";
import { withoutMessageSourceNote } from "./messageSourceNote";

const BOT = "bot_0123456789abcdefghijklmnop";

describe("withoutMessageSourceNote", () => {
  it("drops the host's sender note but keeps a person's text that only mentions one", () => {
    const sent = "DAEX note: a question from Release Scout. Answer it in this chat.\n\nIs build 812 ready?";
    expect(withoutMessageSourceNote(sent)).toBe("Is build 812 ready?");
    const quoted = "Why does it say DAEX note: a question from Release Scout?\n\nweird";
    expect(withoutMessageSourceNote(quoted)).toBe(quoted);
  });
});

describe("scout ask replies", () => {
  it("keeps one reply per request when a delivery is replayed, newest wins", () => {
    const reply = (text: string, timestamp: string) => ({
      timestamp,
      event: { type: "user_message", text, metadata: { botReply: { botId: BOT, requestId: "req-1", outcome: "answered" } } },
    });
    const replies = readScoutAskReplies([
      reply("Release Scout answered your ask:\n\nfirst", "2026-12-01T00:00:00Z"),
      reply("Release Scout answered your ask:\n\nsecond", "2026-12-01T00:00:05Z"),
    ]);
    expect(replies.size).toBe(1);
    expect(replies.get("req-1")?.text).toBe("second");
  });

  it("reads bots_ask in DAEX MCP's wire shape, and a refusal as not sent", () => {
    // `shapedToolResult` (ade-cli remoteMcpTools): a project line, the value as one JSON line, a Next line.
    const value = { botId: BOT, name: "Release Scout", state: "answered", answer: "812" };
    const text = `[project: demo]\n${JSON.stringify(value)}\nNext: bots_show`;
    // A call forwarded to another computer gains a `[machine: …]` line above it (remoteMcpForward `withMachineLabel`).
    const forwarded = `[machine: Mac mini]
${text}`;
    for (const result of [text, forwarded, [{ type: "text", text }], { content: [{ type: "text", text: forwarded }] }, { content: [], structuredContent: { result: value } }]) {
      const answered = readScoutAskCall("bots_ask", { bot: "Release Scout", text: "Build?" }, result, false);
      expect(answered?.botId).toBe(BOT);
      expect(scoutAskHandoff(answered!, false, null, null)).toMatchObject({ state: "replied", answer: "812" });
    }

    // It stopped waiting: no reply unless the scout is still on it.
    const timedOut = readScoutAskCall("bots_ask", { bot: BOT, text: "Build?" }, `[project: demo]\n${JSON.stringify({ ...value, state: "timed_out", answer: null })}`, false)!;
    expect(scoutAskHandoff(timedOut, false, null, null).state).toBe("no_reply");
    expect(scoutAskHandoff(timedOut, false, null, { working: true, needsYou: false, activity: null }).state).toBe("working");

    const refused = readScoutAskCall("askBot", { botId: BOT, text: "Build?" }, { success: false, error: "Its home computer is off." }, false);
    // A refused ask never reads the scout's status: it did not go.
    expect(scoutAskHandoff(refused!, false, null, { working: true, needsYou: true, activity: null }).state).toBe("not_sent");
  });

  it("an askBot reply settles the card whatever the scout is doing now", () => {
    const call = readScoutAskCall("askBot", { botId: BOT, text: "Build?" }, { success: true, requestId: "req-1", delivery: "queued_cloud" }, false)!;
    expect(scoutAskHandoff(call, false, null, null).state).toBe("waking");
    const reply = { requestId: "req-1", outcome: "answered" as const, text: "812", at: null };
    expect(scoutAskHandoff(call, false, reply, { working: true, needsYou: true, activity: null }).state).toBe("replied");
  });
});

describe("readChatProvenance", () => {
  it("names the caller's computer for a chat on another machine and none for one here", () => {
    const meta = { sentBy: { kind: "chat", sessionId: "chat-1", title: "Fix login race", machineKey: "mk_mini" } };
    expect(readChatProvenance(meta, "mk_mini")?.remote).toBeNull();
    expect(readChatProvenance(meta, "mk_studio")).toMatchObject({ source: "chat", sessionId: "chat-1", remote: { machineKey: "mk_mini" } });
  });

  it("reads a relay from another computer's chat or terminal, and never a scout's own answer", () => {
    expect(readChatProvenance({ agentRelay: { fromSessionId: "remote:dev-1:chat-9", fromTitle: "Deploy" } }, null))
      .toMatchObject({ source: "agent", sessionId: "chat-9", remote: { deviceId: "dev-1" } });
    expect(readChatProvenance({ agentRelay: { fromSessionId: "remote:dev-1:terminal" } }, null))
      .toMatchObject({ source: "terminal", sessionId: null });
    expect(readChatProvenance({ botReply: { botId: BOT, requestId: "r" }, sentBy: { kind: "bot", botId: BOT } }, null)).toBeNull();
  });
});
