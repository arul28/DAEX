import { describe, expect, it } from "vitest";
import type { AgentChatEventEnvelope, ChatLaunchSnapshot } from "../../../../shared/types";
import { createChatLaunchSnapshot } from "../../../../shared/chatLaunch";
import {
  buildChatLaunchThreadEvents,
  chatLaunchFirstTurnStartedAtMs,
  hasVisibleChatThreadEvents,
  isChatLaunchStartingFirstTurn,
  shouldSynthesizeChatLaunchThread,
} from "./chatLaunchSynthetic";

function launchSnapshot(overrides: Partial<ChatLaunchSnapshot> = {}): ChatLaunchSnapshot {
  return {
    ...createChatLaunchSnapshot({
      launch: {
        kind: "chat",
        mode: "foreground",
        launchId: "launch-1",
        prompt: "Fix the cloud handoff",
        modelId: "anthropic/claude-opus-5-5",
      },
      laneId: "lane-1",
      laneName: "Fix Cloud Handoff",
      includeFetch: false,
      includeEnvironment: true,
      nowIso: "2026-09-22T10:00:00.000Z",
    }),
    ...overrides,
  };
}

function envelope(event: AgentChatEventEnvelope["event"], timestamp = "2026-09-22T10:00:05.000Z"): AgentChatEventEnvelope {
  return { sessionId: "launch-1", timestamp, event };
}

describe("chatLaunchSynthetic handoff contracts", () => {
  it("keeps synthesizing opening prompt and setup card when only silent control events arrived", () => {
    const started = launchSnapshot({ sessionCreated: true, agentStarted: true, phase: "running" });
    const silentOnly = [
      envelope({ type: "status", turnStatus: "started", turnId: "t1" }),
      envelope({ type: "session_meta_updated", model: "claude-opus-5-5" }),
      envelope({ type: "turn_diagnostics", turnId: "t1" }),
    ];
    expect(hasVisibleChatThreadEvents(silentOnly)).toBe(false);
    expect(shouldSynthesizeChatLaunchThread(started, silentOnly)).toBe(true);

    // Once real user_message + setup card land, synthesis stops; if head is trimmed/paged, never re-inject.
    const realReplyOnly = [envelope({ type: "text", text: "Working on it", turnId: "t1" })];
    expect(shouldSynthesizeChatLaunchThread(started, realReplyOnly, { headTrimmedOrPaged: true })).toBe(false);
    expect(shouldSynthesizeChatLaunchThread(started, realReplyOnly, { headTrimmedOrPaged: false })).toBe(true);
  });

  it("places the synthetic setup card directly under the opening user message even if agent output arrived early", () => {
    const started = launchSnapshot({ sessionCreated: true, agentStarted: true, phase: "running" });
    const realEvents = [
      envelope({ type: "tool_call", tool: "bash", itemId: "tc1", args: { command: "git status" } }),
    ];
    const thread = buildChatLaunchThreadEvents(started, realEvents);
    expect(thread.map((entry) => entry.event.type)).toEqual(["user_message", "ade_card", "tool_call"]);
  });

  it("signals first-turn working right after agentStarted and drops cleanly once turn finishes or awaits input", () => {
    const started = launchSnapshot({
      sessionCreated: true,
      agentStarted: true,
      phase: "running",
      stages: [
        { id: "checkout", status: "done", startedAt: "2026-09-22T10:00:00.000Z", endedAt: "2026-09-22T10:00:01.000Z", percent: null, detail: null, error: null },
        { id: "environment", status: "running", startedAt: "2026-09-22T10:00:01.000Z", endedAt: null, percent: null, detail: null, error: null },
        { id: "agent", status: "done", startedAt: "2026-09-22T10:00:02.000Z", endedAt: "2026-09-22T10:00:05.000Z", percent: null, detail: null, error: null },
      ],
    });
    expect(chatLaunchFirstTurnStartedAtMs(started)).toBe(Date.parse("2026-09-22T10:00:05.000Z"));
    expect(isChatLaunchStartingFirstTurn({
      chatLaunch: started,
      events: [],
      selectedSession: null,
      turnActive: false,
      awaitingInput: false,
      computerResting: false,
      computerGone: false,
    })).toBe(true);

    // Transient error events do not end a turn, and a newer status:started outranks an older done.
    expect(isChatLaunchStartingFirstTurn({
      chatLaunch: started,
      events: [envelope({ type: "error", message: "transient retry", turnId: "t1" })],
      selectedSession: null,
      turnActive: false,
      awaitingInput: false,
      computerResting: false,
      computerGone: false,
    })).toBe(true);
    expect(isChatLaunchStartingFirstTurn({
      chatLaunch: started,
      events: [
        envelope({ type: "done", status: "completed", turnId: "t1" }),
        envelope({ type: "status", turnStatus: "started", turnId: "t2" }),
      ],
      selectedSession: null,
      turnActive: false,
      awaitingInput: false,
      computerResting: false,
      computerGone: false,
    })).toBe(true);

    // Drops as soon as the latest turn reaches a terminal event.
    expect(isChatLaunchStartingFirstTurn({
      chatLaunch: started,
      events: [envelope({ type: "done", status: "completed", turnId: "t1" })],
      selectedSession: null,
      turnActive: false,
      awaitingInput: false,
      computerResting: false,
      computerGone: false,
    })).toBe(false);

    // Drops when awaiting user input, Work row proves turn ended, or computer rests.
    expect(isChatLaunchStartingFirstTurn({
      chatLaunch: started,
      events: [],
      selectedSession: null,
      turnActive: false,
      rowTurnEnded: true,
      awaitingInput: false,
      computerResting: false,
      computerGone: false,
    })).toBe(false);
    expect(isChatLaunchStartingFirstTurn({
      chatLaunch: started,
      events: [],
      selectedSession: null,
      turnActive: false,
      awaitingInput: true,
      computerResting: false,
      computerGone: false,
    })).toBe(false);
    expect(isChatLaunchStartingFirstTurn({
      chatLaunch: started,
      events: [],
      selectedSession: null,
      turnActive: false,
      awaitingInput: false,
      computerResting: true,
      computerGone: false,
    })).toBe(false);
  });
});
