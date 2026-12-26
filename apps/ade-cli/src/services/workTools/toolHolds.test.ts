import { afterEach, describe, expect, it, vi } from "vitest";

import { createToolHoldActions, createToolHoldChatEffects, createToolHolds, joinMachineToolHolds, type ToolHoldChatServices } from "./toolHolds";

/**
 * The PR #3128 rule, for take over and hand back: no path here starts a turn.
 * A note joins a running turn only by naming it (`expectedTurnId`), and is
 * otherwise left for the chat's next turn; a waiting `daex ui wait` gets it
 * instead of either.
 */
function harness(chat: { status: "active" | "idle"; provider: string; turnId: string | null }) {
  const steer = vi.fn(async () => ({ steerId: "s1", queued: false }));
  const queueAgentNote = vi.fn();
  const noteHandBack = vi.fn();
  const emitAdeCard = vi.fn(async () => {});
  const requestAttention = vi.fn();
  const clearAttention = vi.fn();
  const services: ToolHoldChatServices = {
    agentChat: {
      emitAdeCard,
      getSessionSummary: async () => ({ provider: chat.provider, status: chat.status }),
      getTurnId: () => chat.turnId,
      steer,
      queueAgentNote,
      noteHandBack,
    },
    requestAttention,
    clearAttention,
    // Claude takes a note mid-turn; Droid, Qwen, Kimi and Antigravity only between turns.
    takesNotesMidTurn: (provider) => provider === "claude",
    publish: vi.fn(),
  };
  const holds = createToolHolds({ onChange: createToolHoldChatEffects(() => services) });
  return { holds, steer, queueAgentNote, noteHandBack, emitAdeCard, requestAttention, clearAttention };
}

/** Let the effects' awaited reads (summary, turn id) run out: microtasks only. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
});

describe("tool holds: hand back reaches the agent", () => {
  it("leaves the note for an idle chat's next turn, whatever the provider", async () => {
    for (const provider of ["claude", "droid"]) {
      const h = harness({ status: "idle", provider, turnId: "turn-old" });
      h.holds.takeOver({ chatSessionId: "chat-1", kind: "browser" });
      await settle();
      h.holds.handBack({ chatSessionId: "chat-1", kind: "browser", note: "Logged in, go ahead" });
      await settle();
      await settle();
      expect(h.steer).not.toHaveBeenCalled();
      // The chat service keeps the note; it starts a turn with it for a scout only.
      expect(h.noteHandBack).toHaveBeenCalledTimes(1);
      expect(h.noteHandBack.mock.calls[0]![0].note).toContain("Logged in, go ahead");
    }
  });

  it("joins a running turn only by naming it, and only for a provider that takes notes mid-turn", async () => {
    const inline = harness({ status: "active", provider: "claude", turnId: "turn-7" });
    inline.holds.takeOver({ chatSessionId: "chat-1", kind: "ios" });
    inline.holds.handBack({ chatSessionId: "chat-1", kind: "ios" });
    await vi.waitFor(() => expect(inline.steer).toHaveBeenCalledTimes(2));
    for (const [args] of inline.steer.mock.calls as unknown as [Record<string, unknown>][]) {
      expect(args).toMatchObject({ dispatchMode: "inline", expectedTurnId: "turn-7" });
    }
    expect(inline.noteHandBack).not.toHaveBeenCalled();

    // A queue-only provider mid-turn: a steer would queue into a new turn, so none is sent.
    const queueOnly = harness({ status: "active", provider: "droid", turnId: "turn-9" });
    queueOnly.holds.takeOver({ chatSessionId: "chat-1", kind: "ios" });
    queueOnly.holds.handBack({ chatSessionId: "chat-1", kind: "ios" });
    await vi.waitFor(() => expect(queueOnly.noteHandBack).toHaveBeenCalledTimes(1));
    expect(queueOnly.steer).not.toHaveBeenCalled();
  });

  it("gives the note to a waiting agent instead of the chat", async () => {
    const h = harness({ status: "active", provider: "claude", turnId: "turn-1" });
    h.holds.handoff({ chatSessionId: "chat-1", kind: "screen", reason: "approve the permission prompt", laneId: "lane-1" });
    const waited = h.holds.wait({ chatSessionId: "chat-1", laneId: "lane-1", kind: "screen" });
    h.holds.takeOver({ chatSessionId: "chat-1", kind: "screen" });
    h.holds.handBack({ chatSessionId: "chat-1", kind: "screen", note: "Approved" });
    await expect(waited).resolves.toMatchObject({ ended: true, endedBy: "hand-back", note: "Approved" });
    await settle();
    await settle();
    expect(h.steer).not.toHaveBeenCalled();
    expect(h.noteHandBack).not.toHaveBeenCalled();
    // The hand went up for the agent's ask, and came down on the hand back.
    expect(h.requestAttention).toHaveBeenCalledTimes(1);
    expect(h.clearAttention).toHaveBeenCalledWith("chat-1");
  });

  it("gives the tool back and lowers the hand when nobody hands it back in time", async () => {
    vi.useFakeTimers();
    const h = harness({ status: "idle", provider: "kimi", turnId: null });
    h.holds.handoff({ chatSessionId: "chat-1", kind: "android", reason: "solve the CAPTCHA", timeoutMs: 60_000 });
    expect(h.holds.blocking({ domain: "android_emulator", action: "tap", chatSessionId: "chat-1", laneId: null })).not.toBeNull();
    await vi.advanceTimersByTimeAsync(60_001);
    expect(h.holds.list()).toEqual([]);
    expect(h.holds.blocking({ domain: "android_emulator", action: "tap", chatSessionId: "chat-1", laneId: null })).toBeNull();
    expect(h.clearAttention).toHaveBeenCalledWith("chat-1");
    expect(h.steer).not.toHaveBeenCalled();
    // Nobody pressed Hand back: the note waits, also for a scout.
    await settle();
    expect(h.queueAgentNote).toHaveBeenCalledTimes(1);
    expect(h.noteHandBack).not.toHaveBeenCalled();
  });

  it("stops waiting when the agent's connection goes away, and keeps the hold", async () => {
    const h = harness({ status: "idle", provider: "claude", turnId: null });
    h.holds.takeOver({ chatSessionId: "chat-1", kind: "browser" });
    const abort = new AbortController();
    const waited = h.holds.wait({ chatSessionId: "chat-1", kind: "browser", signal: abort.signal });
    abort.abort();
    await expect(waited).resolves.toMatchObject({ ended: false });
    expect(h.holds.list()).toHaveLength(1);
  });

  it("recovers a lost browser takeover reply without attributing a prior or replacement hold to the caller", () => {
    const { holds } = harness({ status: "idle", provider: "claude", turnId: null });
    const actions = createToolHoldActions(holds, null);
    const tool = { chatSessionId: "chat-1", kind: "browser" };
    actions.takeOver({ ...tool, acquisitionId: "first" }); // discard the reply
    actions.takeOver({ ...tool, acquisitionId: "other" });
    const [original] = actions.listHolds(tool).holds;
    expect(original.acquisitionId).toBe("first");
    actions.handBack({ ...tool, holdId: original.holdId, released: true });
    const { hold: replacement } = actions.takeOver({ ...tool, acquisitionId: "later" });
    expect(replacement.holdId).not.toBe(original.holdId);
    actions.handBack({ ...tool, holdId: original.holdId, released: true });
    expect(actions.listHolds(tool).holds).toEqual([replacement]);
    holds.dispose();
  });

  it("never reaches back into a chat that ended, and a stale let-go never ends a newer hold", async () => {
    const h = harness({ status: "idle", provider: "claude", turnId: null });
    // A window let go of its take-over after the person took the tool again elsewhere.
    const first = h.holds.takeOver({ chatSessionId: "chat-1", kind: "screen" });
    h.holds.handBack({ chatSessionId: "chat-1", kind: "screen" });
    const second = h.holds.takeOver({ chatSessionId: "chat-1", kind: "screen" });
    expect(second.holdId).not.toBe(first.holdId);
    expect(h.holds.handBack({ chatSessionId: "chat-1", kind: "screen", released: true, holdId: first.holdId })).toBeNull();
    expect(h.holds.list().map((hold) => hold.holdId)).toEqual([second.holdId]);
    await settle();
    h.emitAdeCard.mockClear();
    h.noteHandBack.mockClear();
    // The chat was deleted: its holds end, and nothing is written into it (a card or a
    // note would bring the chat back).
    expect(h.holds.release({ chatSessionId: "chat-1", cause: "chat-gone" })).toHaveLength(1);
    await settle();
    expect(h.holds.list()).toHaveLength(0);
    expect(h.emitAdeCard).not.toHaveBeenCalled();
    expect(h.queueAgentNote).not.toHaveBeenCalled();
    expect(h.noteHandBack).not.toHaveBeenCalled();
  });

  it("is one table for every runtime of the brain, and tells the chat on its own runtime", async () => {
    // A window bound to a project takes over a personal chat's browser; the
    // agent's call reaches the personal-chats runtime. Both read one table.
    const runtime = (knows: string) => {
      const emitAdeCard = vi.fn(async () => {});
      const noteHandBack = vi.fn();
      const services: ToolHoldChatServices = {
        agentChat: {
          emitAdeCard,
          getSessionSummary: async (id) => (id === knows ? { provider: "claude", status: "idle" } : null),
          getTurnId: () => null,
          steer: vi.fn(async () => ({})),
          queueAgentNote: vi.fn(),
          noteHandBack,
        },
        requestAttention: vi.fn(),
        clearAttention: vi.fn(),
        takesNotesMidTurn: () => true,
        publish: vi.fn(),
      };
      return { services, emitAdeCard, noteHandBack };
    };
    const project = runtime("work-chat");
    const personal = runtime("personal-chat");
    const a = joinMachineToolHolds(() => project.services);
    const b = joinMachineToolHolds(() => personal.services);
    try {
      a.holds.takeOver({ chatSessionId: "personal-chat", kind: "browser" });
      expect(b.holds.blocking({ domain: "built_in_browser", action: "click", chatSessionId: "personal-chat", laneId: null })).not.toBeNull();
      b.holds.handBack({ chatSessionId: "personal-chat", kind: "browser", note: "done" });
      await vi.waitFor(() => expect(personal.noteHandBack).toHaveBeenCalledTimes(1));
      expect(personal.emitAdeCard).toHaveBeenCalled();
      expect(project.emitAdeCard).not.toHaveBeenCalled();
      expect(project.noteHandBack).not.toHaveBeenCalled();
    } finally {
      a.leave();
      b.leave();
    }
  });

  it("holds one scout's screen and leaves the other scouts alone, though every scout's chat has the same lane", () => {
    const h = harness({ status: "idle", provider: "claude", turnId: null });
    const scoutOf: Record<string, string> = { "chat-a": "bot_a", "chat-b": "bot_b" };
    const actions = createToolHoldActions(h.holds, null, null, (chat) => scoutOf[chat] ?? null);
    actions.takeOver({ chatSessionId: "chat-a", laneId: "bots-lane", kind: "screen" });
    const click = (chat: string) => h.holds.blocking({ domain: "mac_desktop", action: "click", chatSessionId: chat, laneId: scoutOf[chat]! });
    expect(click("chat-a")).not.toBeNull();
    expect(click("chat-b")).toBeNull();
    expect(actions.listHolds({ chatSessionId: "chat-b", laneId: "bots-lane" }).holds).toEqual([]);
  });
});
