import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mergeAgentChatHistorySnapshot, mergeAgentChatLiveEvents } from "../../shared/chatHistoryMerge";
import type { CloudSavedChatPage, CloudSavedChatRow } from "../../shared/cloudSavedChats";
import type { AgentChatEventEnvelope, OpenProjectBinding } from "../../shared/types";
import type { AgentChatApi } from "../components/chat/agentChatApi";
import { prependOlderChatHistoryPage, readOlderHistoryBatch, resolveMergedSnapshotHistoryCursor, resolveSnapshotHistoryCursor } from "../components/chat/chatHistoryWindow";
import { transcriptHasUnfinishedTurn } from "../components/chat/chatTurnState";
import { CLOUD_COMPUTER_SLEEPING_CODE } from "../../../../account-directory/src/cloud/contract";
import { codedError } from "../../shared/codedError";
import { SAVED_CHATS_MACHINE_PREFIX } from "../../shared/cloudSavedChats";
import { CLOUD_SEND_ANSWER_WAIT_MS, chatSendReach, clearQueuedChatPicks, isCloudPin, noteQueuedChatPicksSent, peekQueuedChatPicks, queuedSendSettings, replaceCloudConnectionTargets, replaceSavedChatLocations, savedChatSession, savedChatSnapshot, withSavedChatReads } from "./cloudSavedChats";
import { peekCloudTranscriptDiskCache, resetCloudTranscriptDiskCacheForTests } from "./cloudTranscriptDiskCache";
import { remapTerminalTabs, savedTerminalSession, terminalTabSwaps, type TerminalRoster } from "./cloudSavedTerminals";

const PIN = {
  kind: "remote",
  key: "env-cloud:proj",
  targetId: "env-cloud",
  runtimeName: "ADE Cloud",
  transport: "paired",
  projectId: "proj",
  rootPath: "/repo",
  displayName: "repo",
} as OpenProjectBinding;

const ARGS = { sessionId: "chat-1", text: "hello", clientSendId: "send-1" };
const DEAD_LINK = new Error("Timed out waiting for remote command result.");
const RECONNECTING = new Error("Reconnecting to this computer. Try again when connected.");
const TURN_RUNNING = new Error("A turn is already running in this chat.");

type Direct = "answers" | "hangs" | "dead link" | "reconnecting" | "turn running";

function directSend(kind: Direct): () => Promise<void> {
  switch (kind) {
    case "answers": return () => Promise.resolve();
    case "hangs": return () => new Promise<void>(() => {});
    case "dead link": return () => Promise.reject(DEAD_LINK);
    case "reconnecting": return () => Promise.reject(RECONNECTING);
    case "turn running": return () => Promise.reject(TURN_RUNNING);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  // A live chat on an ADE Cloud connection: the saved list holds no copy of it.
  replaceCloudConnectionTargets([["env-cloud", "machine-key-1"]]);
  replaceSavedChatLocations([]);
});

afterEach(() => {
  vi.useRealTimers();
  replaceCloudConnectionTargets([]);
});

describe("a send to a chat on an ADE Cloud computer that may have just gone to sleep", () => {
  it.each<{ direct: Direct; queued: boolean; outcome: "resolves" | Error }>([
    // Answered in time: the queue is never asked.
    { direct: "answers", queued: false, outcome: "resolves" },
    // No answer on a link that still reads connected: the queue takes it once the wait is over.
    { direct: "hangs", queued: true, outcome: "resolves" },
    // A lost answer or a refusal before it left: the queue takes it at once.
    { direct: "dead link", queued: true, outcome: "resolves" },
    { direct: "reconnecting", queued: true, outcome: "resolves" },
    // Refused by the chat itself: queueing would change nothing.
    { direct: "turn running", queued: false, outcome: TURN_RUNNING },
  ])("direct send $direct → queued: $queued", async ({ direct, queued, outcome }) => {
    const send = vi.fn(directSend(direct));
    const queueSend = vi.fn(async () => "sent" as const);
    const api = withSavedChatReads(
      { send } as unknown as AgentChatApi,
      {} as never,
      () => true,
      { pinFor: async () => null, reached: () => {}, queueSend },
    );
    const result = api.send(ARGS, PIN).then(() => "resolves" as const, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(CLOUD_SEND_ANSWER_WAIT_MS - 1);
    if (direct === "hangs") expect(queueSend).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe(outcome);
    expect(send).toHaveBeenCalledTimes(1);
    // The queue sends the same id the direct send carried, so the computer runs it once.
    expect(queueSend.mock.calls).toEqual(queued
      ? [[{ machineKey: "machine-key-1", chatId: "chat-1", pinKey: PIN.key, row: { provider: null, model: null } }, ARGS]]
      : []);
  });

  it("does not wake the computer for a metadata-only updateSession whose link died, nor double-send a message the queue can't take", async () => {
    const woken = { ...PIN, key: "env-cloud:woken" } as OpenProjectBinding;
    const wakeForSend = vi.fn(async () => woken);
    const updateSession = vi.fn(async () => { throw DEAD_LINK; });
    const send = vi.fn(async () => { throw DEAD_LINK; });
    const api = withSavedChatReads({ updateSession, send } as unknown as AgentChatApi, {} as never, () => true, {
      pinFor: async () => null, reached: () => {}, wakeForSend, queueSend: async () => "unsupported",
    });
    await expect(api.updateSession({ sessionId: "chat-1" }, PIN)).rejects.toBe(DEAD_LINK);
    expect(wakeForSend).not.toHaveBeenCalled();
    await expect(api.send(ARGS, PIN)).rejects.toBe(DEAD_LINK);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("does not wake or retry a bound mention the queue cannot take (online: %s)", async online => {
    const send = vi.fn(directSend("reconnecting"));
    const pinFor = vi.fn(async () => PIN);
    const wakeForSend = vi.fn(async () => PIN);
    const queueSend = vi.fn(async () => "unsupported" as const);
    const api = withSavedChatReads({ send } as unknown as AgentChatApi, {} as never, () => online,
      { pinFor, wakeForSend, queueSend, reached: () => {} });
    // Even a damaged or future connection token must not turn into a plain send.
    const args = { ...ARGS, text: "Use @model:pick.v2.unknown.end" };
    await expect(api.send(args, PIN)).rejects.toThrow();
    expect(queueSend).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(online ? 1 : 0);
    expect(pinFor).not.toHaveBeenCalled();
    expect(wakeForSend).not.toHaveBeenCalled();
  });

  it("keeps the direct answer when the queue refuses while the direct call is still out", async () => {
    let answer: () => void = () => {};
    const send = vi.fn(() => new Promise<void>((resolve) => { answer = resolve; }));
    const queueSend = vi.fn(async () => { throw new Error("You are out of ADE Cloud hours."); });
    const api = withSavedChatReads({ send } as unknown as AgentChatApi, {} as never, () => true, { pinFor: async () => null, reached: () => {}, queueSend });
    const result = api.send(ARGS, PIN).then(() => "resolves" as const, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(CLOUD_SEND_ANSWER_WAIT_MS);
    expect(queueSend).toHaveBeenCalledTimes(1);
    answer();
    expect(await result).toBe("resolves");
  });
});

it("keeps a foreign CLI open, active, selected and in its grid through sleep and wake on the same computer", () => {
  const copy = (machineKey: string) => savedTerminalSession({
    machineKey, sessionId: "cli", kind: "cli", toolType: "codex", status: "running", title: null,
    laneId: "lane", laneName: null, projectKey: null, projectId: null, parentChatId: null,
    instanceId: null, lastActivityAt: null, lineCount: 0, bytes: 0, updatedAt: 1,
  });
  const saved = copy("key-a");
  const other = copy("key-b");
  const live = { ...saved, id: "cli", cloudSavedCopy: false };
  const awake = {
    sessionsById: new Map([[live.id, live]]), boundRemoteTargetId: null,
    slices: [{ machineId: "target-a", accountMachineKey: "KEY-A", online: true, sessions: [live] }],
  };
  const asleep = { sessionsById: new Map([[saved.id, saved], [other.id, other]]), boundRemoteTargetId: null, slices: [] };
  const tabs = (id: string) => ({
    openItemIds: ["chat", id], activeItemId: id, selectedItemId: id,
    gridSets: [{ id: "grid", layoutId: "layout", sessionIds: [id, "chat"] }],
  });
  const missingOwners = new Map<string, string>();
  const swap = (view: ReturnType<typeof tabs>, previous: TerminalRoster, current: TerminalRoster) =>
    remapTerminalTabs(view, terminalTabSwaps(new Set(view.openItemIds), current, previous,
      (target) => target === "target-a" ? "key-a" : null, () => false, missingOwners));
  const sleeping = swap(tabs(live.id), awake, asleep);
  expect(sleeping).toEqual(tabs(saved.id));
  expect(swap(sleeping, asleep, awake)).toEqual(tabs(live.id));

  // The bound computer's pin expires before its saved overview answers.
  const bound = { ...awake, boundRemoteTargetId: "target-a", slices: [] };
  const empty = { ...bound, sessionsById: new Map() };
  const unrelated = { ...empty, sessionsById: new Map([[other.id, other]]) };
  const waiting = swap(tabs(live.id), bound, empty);
  const stillWaiting = swap(waiting, empty, unrelated);
  expect(stillWaiting).toEqual(tabs(live.id));
  expect(swap(stillWaiting, unrelated, asleep)).toEqual(tabs(saved.id));

  // Closing it during the gap must forget that owner, even if the id is reused.
  swap(tabs(live.id), bound, empty);
  swap(tabs("another"), empty, empty);
  expect(swap(tabs(live.id), empty, asleep)).toEqual(tabs(live.id));
});

describe("a chat's older history while its ADE Cloud computer sleeps and wakes", () => {
  it("pages the saved copy after the computer wakes, so the older turns still load", async () => {
    // Six saved parts, one turn each; a page holds two parts.
    const turn = (n: number): AgentChatEventEnvelope[] => [
      { sessionId: "chat-1", timestamp: `2026-11-26T00:0${n}:00.000Z`, sequence: n * 2 - 1, event: { type: "user_message", text: `ask ${n}` } },
      { sessionId: "chat-1", timestamp: `2026-11-26T00:0${n}:30.000Z`, sequence: n * 2, event: { type: "text", text: `answer ${n}` } },
    ];
    const row = { chatId: "chat-1", machineKey: "machine-key-1", lastSeq: 6 } as CloudSavedChatRow;
    const read = vi.fn(async ({ before }: { before?: number | null }): Promise<CloudSavedChatPage> => {
      const newest = before ? before - 1 : 6;
      const oldest = Math.max(1, newest - 1);
      const parts = [];
      for (let seq = newest; seq >= oldest; seq -= 1) parts.push({ seq, text: `${turn(seq).map((event) => JSON.stringify(event)).join("\n")}\n` });
      return { chat: row, parts, hasMore: oldest > 1, nextBefore: oldest > 1 ? oldest : null };
    });
    replaceSavedChatLocations([{
      pinKey: PIN.key,
      location: { machineKey: "machine-key-1", readMachineKey: "machine-key-1", chatId: "chat-1", machineId: "env-cloud", computerGone: false, row },
    }]);
    let awake = false;
    // The awake computer's own transcript: its newest window is the last turn, at a byte offset.
    const live = {
      getEventHistory: vi.fn(async () => ({ sessionId: "chat-1", events: turn(6), truncated: true, sessionFound: true, hasOlderHistory: true, tailStartOffset: 2_400_000 })),
      getEventHistoryPage: vi.fn(async ({ beforeOffset }: { beforeOffset: number }) => (
        beforeOffset < 2_400_000
          ? { sessionId: "chat-1", events: [], startOffset: 0, hasMore: false, sessionFound: true }
          : { sessionId: "chat-1", events: turn(5), startOffset: 1_200_000, hasMore: true, sessionFound: true }
      )),
    };
    const api = withSavedChatReads(live as unknown as AgentChatApi, { read } as never, () => awake);
    const texts = (events: AgentChatEventEnvelope[]) => events.map((event) => (event.event as { text: string }).text);

    // Opened while the computer rests: the saved copy's newest page.
    const resting = await api.getEventHistory({ sessionId: "chat-1" }, PIN);
    expect(texts(resting.events)).toEqual(["ask 5", "answer 5", "ask 6", "answer 6"]);
    let cursor: number | null = resolveSnapshotHistoryCursor(resting);

    // The computer wakes: the sidebar's next list read leaves its chats out
    // (the live list owns them), and the chat reads its history again from it.
    awake = true;
    replaceSavedChatLocations([]);
    const woke = await api.getEventHistory({ sessionId: "chat-1" }, PIN);
    const onScreen = mergeAgentChatHistorySnapshot(woke.events, resting.events);
    cursor = resolveMergedSnapshotHistoryCursor({
      snapshotCursor: resolveSnapshotHistoryCursor(woke),
      currentCursor: cursor,
      snapshotEvents: woke.events,
      existingEvents: resting.events,
      mergedEvents: onScreen,
      detached: false,
    });
    expect(cursor).not.toBeNull();

    // Scrolling up loads the turns before the saved page, from the saved copy.
    const older = await readOlderHistoryBatch({
      sessionId: "chat-1",
      beforeOffset: cursor!,
      isCurrent: () => true,
      readPage: (beforeOffset) => api.getEventHistoryPage({ sessionId: "chat-1", beforeOffset }, PIN),
    });
    expect(texts(older?.events ?? [])).toEqual(["ask 3", "answer 3", "ask 4", "answer 4"]);
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ before: 5 }));
    expect(live.getEventHistoryPage).not.toHaveBeenCalled();
    expect(older?.nextCursor).toBeGreaterThan(0);
  });
});

describe("a chat's saved rows and the live rows they were copied from", () => {
  // The computer's transcript, as the awake computer reads it.
  const at = (second: number) => `2026-11-26T01:00:0${second}.000Z`;
  const longOutput = `${"log line\n".repeat(30_000)}tail`;
  const live: AgentChatEventEnvelope[] = [
    { sessionId: "chat-1", timestamp: at(1), sequence: 1, event: { type: "user_message", text: "deploy with token=ghp_abcdefghijklmnopqrstuvwxyz0123456789" } },
    { sessionId: "chat-1", timestamp: at(2), sequence: 2, event: { type: "tool_call", tool: "bash", args: { token: "abcd-1234", deep: { level: { list: [1, 2] } } }, itemId: "tool-1", turnId: "turn-1" } },
    { sessionId: "chat-1", timestamp: at(3), sequence: 3, event: { type: "command", command: "cat build.log", cwd: "/repo", output: longOutput, itemId: "cmd-1", turnId: "turn-1", status: "completed" } },
    { sessionId: "chat-1", timestamp: at(4), sequence: 4, event: { type: "text", text: "Deployed." } },
  ];
  // The same lines as the uploader saved them: a secret redacted, a
  // credential field replaced, a deep value and a long string cut. The plain
  // text line is unchanged.
  const savedLines: AgentChatEventEnvelope[] = [
    { ...live[0]!, event: { type: "user_message", text: "deploy with token=[REDACTED]" } },
    { ...live[1]!, event: { type: "tool_call", tool: "bash", args: { token: "[REDACTED]", deep: "[truncated]" }, itemId: "tool-1", turnId: "turn-1" } },
    { ...live[2]!, event: { type: "command", command: "cat build.log", cwd: "/repo", output: `${longOutput.slice(0, 1000)}\n[truncated]`, itemId: "cmd-1", turnId: "turn-1", status: "completed" } },
    live[3]!,
  ];
  const savedRead = (lines: AgentChatEventEnvelope[]) => savedChatSnapshot({
    chat: { chatId: "chat-1", machineKey: "machine-key-1", lastSeq: 1 } as CloudSavedChatRow,
    parts: [{ seq: 1, text: `${lines.map((line) => JSON.stringify(line)).join("\n")}\n` }],
    hasMore: false,
    nextBefore: null,
  }, "chat-1").events;
  const saved = savedRead(savedLines);
  // A live row that already says `[REDACTED]`; its saved copy redacts more.
  const literal: AgentChatEventEnvelope = { sessionId: "chat-1", timestamp: at(5), sequence: 5, event: { type: "text", text: "Explain [REDACTED] in the header Bearer demo123" } };
  const [literalSaved] = savedRead([{ ...literal, event: { type: "text", text: "Explain [REDACTED] in the header [REDACTED]" } }]);
  // The same time, kind and number as the saved line, but a real difference
  // outside what the uploader marks: a different event, never hidden.
  const otherCommand: AgentChatEventEnvelope = { ...live[2]!, event: { type: "command", command: "cat other.log", cwd: "/repo", output: longOutput, itemId: "cmd-1", turnId: "turn-1", status: "completed" } };

  it.each<{ seam: string; merge: () => AgentChatEventEnvelope[]; shows: AgentChatEventEnvelope[] }>([
    {
      seam: "the computer wakes and the chat reads its history from it",
      merge: () => mergeAgentChatHistorySnapshot(live, saved),
      shows: live,
    },
    {
      seam: "the computer sleeps and the chat reads its saved copy",
      merge: () => mergeAgentChatHistorySnapshot(saved, live),
      shows: live,
    },
    {
      seam: "the woken computer streams events the saved copy holds",
      merge: () => mergeAgentChatLiveEvents(saved, live),
      shows: live,
    },
    {
      seam: "a live event that differs for real arrives over a saved row",
      merge: () => mergeAgentChatLiveEvents(saved, [otherCommand]),
      shows: [saved[0]!, saved[1]!, saved[2]!, otherCommand, saved[3]!],
    },
    {
      seam: "an older saved page loads above the computer's own rows",
      merge: () => prependOlderChatHistoryPage(saved, live.slice(2), true),
      shows: [saved[0]!, saved[1]!, live[2]!, live[3]!],
    },
    {
      seam: "an older page from the computer loads above saved rows",
      merge: () => prependOlderChatHistoryPage(live.slice(0, 2), saved),
      shows: [live[0]!, live[1]!, saved[2]!, saved[3]!],
    },
    {
      seam: "a saved page repeats a live row that already says [REDACTED]",
      merge: () => prependOlderChatHistoryPage([literalSaved!], [literal], true),
      shows: [literal],
    },
  ])("$seam: each event shows once, as the computer wrote it when it has it", ({ merge, shows }) => {
    expect(merge()).toEqual(shows);
  });
});

describe("a model change for a chat whose ADE Cloud computer is asleep", () => {
  // A Codex chat at full access. A model change carries the new agent's access fields with it.
  const RESTING = {
    machineKey: "machine-key-1", readMachineKey: "machine-key-1", chatId: "chat-1", machineId: "env-cloud", computerGone: false,
    row: {
      provider: "codex", model: "openai/gpt-6.2-sol", title: "Chat", updatedAt: 1, lastActivityAt: null, laneId: "lane-1",
      settings: { codexApprovalPolicy: "never", codexSandbox: "danger-full-access", permissionMode: "full-auto" },
    } as unknown as CloudSavedChatRow,
  };
  const CLAUDE = "anthropic/claude-opus-5-5";

  it.each([
    // The level the chat has: the computer's own model switch keeps it, so any computer may send it.
    { pick: { modelId: CLAUDE, interactionMode: "default", claudePermissionMode: "bypassPermissions", permissionMode: "full-auto" }, required: false, shows: "claude" },
    // Another level: only a computer that applies the controls may send the message.
    { pick: { modelId: CLAUDE, interactionMode: "default", claudePermissionMode: "default", permissionMode: "default" }, required: true, shows: "claude" },
    // A model this window can't place on an agent: its access can't be judged, so it is treated as a change.
    { pick: { modelId: "nobody/unknown-model", claudePermissionMode: "bypassPermissions" }, required: true, shows: "codex" },
  ] as const)("$pick.modelId at $pick.claudePermissionMode rides the queue, controls required: $required", async ({ pick, required, shows }) => {
    replaceSavedChatLocations([{ pinKey: PIN.key, location: RESTING }]);
    clearQueuedChatPicks("chat-1");
    const updateSession = vi.fn(async () => ({}));
    const queueSend = vi.fn(async () => "sent" as const);
    const api = withSavedChatReads(
      { updateSession, send: vi.fn(async () => undefined) } as unknown as AgentChatApi,
      {} as never,
      () => false,
      { pinFor: async () => null, reached: () => {}, queueSend },
    );
    // The pick never wakes the computer: it waits for the send.
    await api.updateSession({ sessionId: "chat-1", ...pick }, PIN);
    expect(updateSession).not.toHaveBeenCalled();
    // The chat reads as the picked model's agent until the computer saves its own row.
    expect((await api.getSummary({ sessionId: "chat-1" }, PIN))?.provider).toBe(shows);
    // The message carries the model and every control, and says whether the computer must apply them.
    const { modelId, settings } = queuedSendSettings(RESTING, null);
    expect(modelId).toBe(pick.modelId);
    const { modelId: _model, ...controls } = pick;
    expect(settings?.controls).toEqual(controls);
    expect(settings?.controlsRequired === true).toBe(required);
    await api.send(ARGS, PIN);
    expect(queueSend).toHaveBeenCalledTimes(1);
    expect(updateSession).not.toHaveBeenCalled();
  });

  // The queue took a send at a lowered level, but the computer hasn't saved it. A later send the queue can't
  // take (`update_needed`, files) goes straight to the computer: it must carry that level too.
  it.each([
    { apply: "applies", sent: true },
    { apply: "refuses", sent: false },
  ] as const)("a direct send after a queued lowered level: the chat $apply it, message sent: $sent", async ({ apply, sent }) => {
    replaceSavedChatLocations([{ pinKey: PIN.key, location: RESTING }]);
    clearQueuedChatPicks("chat-1");
    const lowered = { modelId: CLAUDE, claudePermissionMode: "default", permissionMode: "default" } as const;
    const updateSession = vi.fn(async () => {
      if (apply === "refuses") throw new Error("no such mode");
      return {};
    });
    const send = vi.fn(async () => undefined);
    const api = withSavedChatReads(
      { updateSession, send } as unknown as AgentChatApi,
      {} as never,
      () => false,
      { pinFor: async () => null, reached: () => {}, queueSend: vi.fn(async () => "unsupported" as const) },
    );
    await api.updateSession({ sessionId: "chat-1", ...lowered }, PIN);
    // The account's queue took the first send with these picks.
    noteQueuedChatPicksSent("chat-1", peekQueuedChatPicks("chat-1"), Date.now());
    expect(peekQueuedChatPicks("chat-1")).toBeNull();

    const outcome = api.send(ARGS, PIN);
    if (sent) await expect(outcome).resolves.toBeUndefined();
    else await expect(outcome).rejects.toThrow("no such mode");
    expect(updateSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "chat-1", ...lowered }), PIN);
    expect(send).toHaveBeenCalledTimes(sent ? 1 : 0);
  });

  it("wakes once for held comment hand-over, reuses that pin for the direct send, registers isCloudPin, and retries on computer_sleeping", async () => {
    const syntheticId = `${SAVED_CHATS_MACHINE_PREFIX}mk-sleep-comment`;
    const syntheticPin: OpenProjectBinding = {
      kind: "remote",
      key: `${syntheticId}:proj`,
      targetId: syntheticId,
      runtimeName: "DAEX Cloud",
      transport: "paired",
      projectId: "proj",
      rootPath: "/repo",
      displayName: "repo",
    };
    const wokePin: OpenProjectBinding = {
      kind: "remote",
      key: "env-woke-fresh:proj",
      targetId: "env-woke-fresh",
      runtimeName: "DAEX Cloud",
      transport: "paired",
      projectId: "proj",
      rootPath: "/repo",
      displayName: "repo",
    };
    const rewokenPin: OpenProjectBinding = {
      ...wokePin,
      key: "env-woke-fresh:proj-rewoken",
    };
    replaceCloudConnectionTargets([]);
    replaceSavedChatLocations([{
      pinKey: syntheticPin.key,
      location: {
        machineKey: "mk-sleep-comment",
        readMachineKey: "mk-sleep-comment",
        chatId: "chat-comment-1",
        machineId: syntheticId,
        computerGone: false,
        row: { provider: "claude", model: null, title: "Chat", updatedAt: 1, lastActivityAt: null, laneId: "lane-1", projectKey: "github.com/acme/repo", projectId: "proj", projectRoot: "/repo" } as unknown as CloudSavedChatRow,
      },
    }]);

    const pinFor = vi.fn(async () => wokePin);
    const wakeForSend = vi.fn(async () => rewokenPin);
    const reached = vi.fn();
    let sendCalls = 0;
    const send = vi.fn(async (_args: unknown, pin?: OpenProjectBinding | null) => {
      sendCalls += 1;
      if (sendCalls === 1) throw codedError("Computer is going to sleep. Send again in a moment.", CLOUD_COMPUTER_SLEEPING_CODE);
      expect(pin).toBe(rewokenPin);
    });
    const api = withSavedChatReads(
      { send, updateSession: vi.fn(async () => ({})) } as unknown as AgentChatApi,
      {} as never,
      (targetId) => targetId === "env-woke-fresh",
      { pinFor, reached, wakeForSend, queueSend: vi.fn(async () => "unsupported" as const) },
    );

    // Step 1: comment hand-over calls chatSendReach -> wakes once and registers isCloudPin immediately.
    const reach = chatSendReach(api)!;
    const commentPin = await reach("chat-comment-1", syntheticPin, async (callPin) => callPin);
    expect(commentPin).toBe(wokePin);
    expect(pinFor).toHaveBeenCalledTimes(1);
    expect(isCloudPin(wokePin)).toBe(true);

    // Step 2: the direct send that follows reuses wokePin without a second pinFor, and retries once when computer_sleeping hits.
    await expect(api.send({ sessionId: "chat-comment-1", text: "", includeThreadComments: true, clientSendId: "send-c1" }, syntheticPin)).resolves.toBeUndefined();
    expect(pinFor).toHaveBeenCalledTimes(1);
    expect(wakeForSend).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect(reached).toHaveBeenCalledTimes(1);

    // Step 3: a second project on the same machineKey must NOT reuse proj's cached recentReachedPins entry.
    const otherProjSyntheticPin: OpenProjectBinding = {
      ...syntheticPin,
      key: `${syntheticId}:proj-other`,
      projectId: "proj-other",
      rootPath: "/other-repo",
      displayName: "other-repo",
    };
    const otherProjWokePin: OpenProjectBinding = {
      ...wokePin,
      key: "env-woke-fresh:proj-other",
      projectId: "proj-other",
      rootPath: "/other-repo",
      displayName: "other-repo",
    };
    replaceSavedChatLocations([{
      pinKey: otherProjSyntheticPin.key,
      location: {
        machineKey: "mk-sleep-comment",
        readMachineKey: "mk-sleep-comment",
        chatId: "chat-other-proj",
        machineId: syntheticId,
        computerGone: false,
        row: { provider: "claude", model: null, title: "Other", updatedAt: 1, lastActivityAt: null, laneId: "lane-2", projectKey: "github.com/acme/other", projectId: "proj-other", projectRoot: "/other-repo" } as unknown as CloudSavedChatRow,
      },
    }]);
    pinFor.mockResolvedValueOnce(otherProjWokePin);
    const otherCommentPin = await reach("chat-other-proj", otherProjSyntheticPin, async (callPin) => callPin);
    expect(otherCommentPin).toBe(otherProjWokePin);
    expect(pinFor).toHaveBeenCalledTimes(2);
  });

  it("carries settledAt from a saved cloud chat row onto the Work session summary", () => {
    const settledRowBase: CloudSavedChatRow = {
      machineKey: "mk-1",
      chatId: "chat-settled",
      instanceId: null,
      title: "Done chat",
      laneId: "lane-1",
      laneName: "My lane",
      status: "completed",
      toolType: "claude-chat",
      provider: "claude",
      model: null,
      projectKey: "github.com/acme/repo",
      projectId: "proj-1",
      projectRoot: "/repo",
      lastActivityAt: "2026-12-03T12:00:00.000Z",
      settledAt: "2026-12-03T13:00:00.000Z",
      lastSeq: 1,
      updatedAt: 1,
    };
    const settled = savedChatSession(settledRowBase, true);
    expect(settled.settledAt).toBe("2026-12-03T13:00:00.000Z");

    const unsettled = savedChatSession({
      machineKey: "mk-1",
      chatId: "chat-open",
      instanceId: null,
      title: "Open chat",
      laneId: "lane-1",
      laneName: "My lane",
      status: "completed",
      toolType: "claude-chat",
      provider: "claude",
      model: null,
      projectKey: "github.com/acme/repo",
      projectId: "proj-1",
      projectRoot: "/repo",
      lastActivityAt: "2026-12-03T12:00:00.000Z",
      settledAt: null,
      lastSeq: 1,
      updatedAt: 1,
    }, true);
    expect(Boolean(unsettled.settledAt), "an unsettled row does not read as settled").toBe(false);

    // A saved row still marked "active" when its computer rests/was deleted slept
    // mid-turn -> Stopped ("disposed"), whereas an awake computer's "active" row
    // or terminal_sessions' idle "running" status stays "completed".
    expect(savedChatSession({ ...settledRowBase, status: "active" }, false, true).status).toBe("disposed");
    expect(savedChatSession({ ...settledRowBase, status: "active" }, false, false).status).toBe("completed");
    expect(savedChatSession({ ...settledRowBase, status: "running" }, false, true).status).toBe("completed");
  });

  it("detects an unfinished turn without flagging inline steers, failed steers, or silent turns", () => {
    const env = (event: AgentChatEventEnvelope["event"]): AgentChatEventEnvelope => ({
      sessionId: "chat-1",
      timestamp: "2026-12-08T16:00:00.000Z",
      event,
    });
    expect(transcriptHasUnfinishedTurn([
      env({ type: "user_message", text: "Fix it" }),
      env({ type: "status", turnStatus: "started", turnId: "t1" }),
      env({ type: "text", text: "Looking into both now:", turnId: "t1" }),
    ])).toBe(true);
    // Inline steer appended after the turn ended stays part of the earlier turn.
    expect(transcriptHasUnfinishedTurn([
      env({ type: "user_message", text: "Fix it", turnId: "t1" }),
      env({ type: "done", status: "completed", turnId: "t1" }),
      env({ type: "user_message", text: "Also check tests", steerId: "s1", turnId: "t1", deliveryState: "delivered" }),
    ])).toBe(false);
    // Failed / queued steers after done and silent turns are not cut-short replies.
    expect(transcriptHasUnfinishedTurn([
      env({ type: "done", status: "completed", turnId: "t1" }),
      env({ type: "user_message", text: "dropped", deliveryState: "failed" }),
    ])).toBe(false);
    expect(transcriptHasUnfinishedTurn([
      env({ type: "status", turnStatus: "started", turnId: "t2", silentTurn: true }),
      env({ type: "text", text: "background note", turnId: "t2" }),
    ])).toBe(false);
    // Turnless out-of-turn ACP background wakeups and late trailing events for an ended turn are not cut-short replies.
    expect(transcriptHasUnfinishedTurn([
      env({ type: "done", status: "failed", turnId: "t1" }),
      env({ type: "text", text: "Individual quota reached. Resets in 4m30s." }),
    ])).toBe(false);
    expect(transcriptHasUnfinishedTurn([
      env({ type: "done", status: "completed", turnId: "t1" }),
      env({ type: "text", text: "late chunk", turnId: "t1" }),
    ])).toBe(false);
    // A new turn's work (distinct turnId or new user message) after a prior done IS cut short.
    expect(transcriptHasUnfinishedTurn([
      env({ type: "done", status: "completed", turnId: "t1" }),
      env({ type: "text", text: "started next turn", turnId: "t2" }),
    ])).toBe(true);
    expect(transcriptHasUnfinishedTurn([
      env({ type: "done", status: "completed", turnId: "t1" }),
      env({ type: "user_message", text: "continue" }),
      env({ type: "text", text: "working on it" }),
    ])).toBe(true);
    // An unfinished silent turn must not mask a real cut-short turn after it, and tool_call counts as turn work.
    expect(transcriptHasUnfinishedTurn([
      env({ type: "status", turnStatus: "started", turnId: "t-silent", silentTurn: true }),
      env({ type: "user_message", text: "real follow-up" }),
    ])).toBe(true);
    expect(transcriptHasUnfinishedTurn([
      env({ type: "done", status: "completed", turnId: "t1" }),
      env({ type: "tool_call", itemId: "tc-1", tool: "Read", args: {}, turnId: "t2" }),
    ])).toBe(true);
  });

  it("opens a cloud chat that just fell asleep directly from the saved copy without waiting for wake and seeds the disk cache", async () => {
    resetCloudTranscriptDiskCacheForTests();
    const events: AgentChatEventEnvelope[] = [
      { sessionId: "chat-just-slept", timestamp: "2026-12-07T16:45:00.000Z", sequence: 1, event: { type: "user_message", text: "Fix GitHub issue 2998 workflow" } },
      { sessionId: "chat-just-slept", timestamp: "2026-12-07T16:45:10.000Z", sequence: 2, event: { type: "text", text: "Updated the workflow." } },
    ];
    const read = vi.fn(async (): Promise<CloudSavedChatPage> => ({
      chat: {
        chatId: "chat-just-slept",
        machineKey: "machine-key-1",
        provider: "codex",
        model: "gpt-5.4",
        title: "Fix GitHub issue 2998 workflow",
        lastSeq: 1,
      } as CloudSavedChatRow,
      parts: [{ seq: 1, text: `${events.map((e) => JSON.stringify(e)).join("\n")}\n` }],
      hasMore: false,
      nextBefore: null,
    }));
    // Stale online state (before crossMachineLanes dims) and empty saved locations
    // (before refreshCloudSavedChats finishes): live RPC throws a sleep backoff error.
    const live = {
      openBundle: vi.fn(async () => { throw RECONNECTING; }),
      getEventHistory: vi.fn(async () => { throw RECONNECTING; }),
    };
    const wakeForSend = vi.fn(async () => null);
    const api = withSavedChatReads(live as unknown as AgentChatApi, { read } as never, () => true, {
      pinFor: async () => null,
      reached: () => {},
      wakeForSend,
    });

    const snapshot = await api.getEventHistory({ sessionId: "chat-just-slept" }, PIN);
    expect(snapshot.events.map((e) => (e.event as { text: string }).text)).toEqual([
      "Fix GitHub issue 2998 workflow",
      "Updated the workflow.",
    ]);
    expect(wakeForSend).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledWith({ machineKey: "machine-key-1", chatId: "chat-just-slept" });
    // Subsequent open gets a synchronous disk-cache hit with preserved model metadata.
    const cached = peekCloudTranscriptDiskCache("chat-just-slept");
    expect(cached?.events).toHaveLength(2);
    expect(cached?.model?.model).toBe("gpt-5.4");

    // Once the cloud target reads offline (even before `locations` populates),
    // `openBundle` returns null immediately without dialing live.
    const offlineApi = withSavedChatReads(live as unknown as AgentChatApi, { read } as never, () => false, {
      pinFor: async () => null,
      reached: () => {},
      wakeForSend,
    });
    await expect(offlineApi.openBundle!({ sessionId: "chat-just-slept" }, PIN)).resolves.toBeNull();
    expect(live.openBundle).not.toHaveBeenCalled();

    // A lagging saved-copy read must never clobber a newer local disk-cache transcript.
    const { writeCloudTranscriptDiskCache } = await import("./cloudTranscriptDiskCache");
    writeCloudTranscriptDiskCache("chat-just-slept", {
      events: [
        { sessionId: "chat-just-slept", timestamp: "2026-12-07T18:00:00.000Z", sequence: 1, event: { type: "user_message", text: "Fix GitHub issue 2998 workflow", turnId: "t1" } },
        { sessionId: "chat-just-slept", timestamp: "2026-12-07T18:00:01.000Z", sequence: 2, event: { type: "text", text: "Updated the workflow.", turnId: "t1", itemId: "i1" } },
        { sessionId: "chat-just-slept", timestamp: "2026-12-07T18:05:00.000Z", sequence: 3, event: { type: "text", text: "Newer live turn not yet uploaded.", turnId: "t2", itemId: "i2" } },
      ],
      updatedAtMs: Date.parse("2026-12-07T18:05:00.000Z"),
    });
    await offlineApi.getEventHistory({ sessionId: "chat-just-slept" }, PIN);
    const preserved = peekCloudTranscriptDiskCache("chat-just-slept");
    expect(preserved?.events).toHaveLength(3);
    expect((preserved?.events[2]?.event as { text: string }).text).toBe("Newer live turn not yet uploaded.");
    resetCloudTranscriptDiskCacheForTests();
  });

  it("wakes a sleeping cloud computer before delivering messageSubagent", async () => {
    const wokenPin = { ...PIN, key: "env-cloud:woken-subagent" } as OpenProjectBinding;
    const messageSubagent = vi.fn(async (_args: unknown, pin?: OpenProjectBinding | null) => {
      if (pin !== wokenPin) throw RECONNECTING;
      return { delivered: true };
    });
    const pinFor = vi.fn(async () => wokenPin);
    const api = withSavedChatReads(
      { messageSubagent } as unknown as AgentChatApi,
      {} as never,
      () => false,
      { pinFor, reached: () => {} },
    );

    const result = await api.messageSubagent({ sessionId: "chat-1", taskId: "task-1", text: "Keep going" }, PIN);
    expect(result).toEqual({ delivered: true });
    expect(pinFor).toHaveBeenCalledTimes(1);
    expect(messageSubagent).toHaveBeenCalledWith({ sessionId: "chat-1", taskId: "task-1", text: "Keep going" }, wokenPin);
  });

  it("routes sends through the new computer during a move handoff and downgrades transient errors to status notices", async () => {
    const { shownChatNotice } = await import("../components/chat/chatNotice");
    const { REMOTE_TARGET_NOT_FOUND_MESSAGE } = await import("../../shared/types/remoteRuntime");
    const row = { chatId: "chat-moved", machineKey: "mk-old", laneId: "lane-moved", provider: "antigravity", model: "gemini" } as CloudSavedChatRow;
    replaceSavedChatLocations([{
      pinKey: PIN.key,
      location: { machineKey: "mk-old", readMachineKey: "mk-old", chatId: "chat-moved", machineId: "env-cloud", computerGone: true, row },
    }]);
    const queueSend = vi.fn(async () => "sent" as const);
    const send = vi.fn(async () => { throw new Error(REMOTE_TARGET_NOT_FOUND_MESSAGE); });
    const api = withSavedChatReads({ send } as unknown as AgentChatApi, {} as never, () => false, {
      pinFor: async () => null,
      reached: () => {},
      queueSend,
      movedMachineKeyFor: () => "mk-new",
    });

    await expect(api.send({ sessionId: "chat-moved", text: "continue", clientSendId: "s-moved" }, PIN)).resolves.toBeUndefined();
    expect(queueSend).toHaveBeenCalledWith(
      expect.objectContaining({ machineKey: "mk-new", chatId: "chat-moved" }),
      expect.objectContaining({ sessionId: "chat-moved", text: "continue" }),
    );

    // Direct send hitting REMOTE_TARGET_NOT_FOUND_MESSAGE right after old computer removal also queues to mk-new.
    replaceSavedChatLocations([]);
    replaceCloudConnectionTargets([]);
    queueSend.mockClear();
    await expect(api.send({ sessionId: "chat-moved", text: "continue 2", clientSendId: "s-moved-2" }, { ...PIN, hostname: "inst-old" } as OpenProjectBinding)).resolves.toBeUndefined();
    expect(queueSend).toHaveBeenCalledWith(
      expect.objectContaining({ machineKey: "mk-new", chatId: "chat-moved" }),
      expect.objectContaining({ sessionId: "chat-moved", text: "continue 2" }),
    );

    // Transient or gone-target errors during an active/recent handoff render as a calm status notice, not red failure.
    const downgraded = shownChatNotice(
      { kind: "failure", message: REMOTE_TARGET_NOT_FOUND_MESSAGE },
      true,
      false,
      "Approval Flow",
      { toLabel: "X-Large" },
    );
    expect(downgraded).toEqual({
      kind: "status",
      message: "Connecting to X-Large… Your chat stays here and reconnects automatically.",
    });
  });

  it("resolves newer scoped saved models via location.pinKey in picksChangeAccessLevel and preferAccount", async () => {
    const { picksChangeAccessLevel } = await import("./cloudSavedChats");
    const { NEW_CLOUD_CATALOG_SCOPE, rememberAccountModels, resolveScopedModelDescriptor } = await import("../components/shared/ModelPicker/modelCatalog");
    const { clearAccountModelDescriptors, runtimeCatalogScopeDescriptors } = await import("../components/shared/ModelPicker/runtimeCatalogCache");
    const scopeKey = "remote:cloud-box-scope:proj-1";
    try {
      rememberAccountModels(scopeKey, [{
        id: "anthropic/claude-future-9",
        provider: "claude",
        displayName: "Claude Future 9 (saved)",
        reasoningTiers: ["low", "high", "max"],
        providerRoute: "claude-sdk",
        providerModelId: "claude-future-9",
      }]);
      // Simulate a stale pre-sleep live descriptor in the same scope with Fast and custom window.
      runtimeCatalogScopeDescriptors(scopeKey).set("anthropic/claude-future-9", {
        id: "anthropic/claude-future-9",
        shortId: "claude-future-9",
        displayName: "Claude Future 9 (stale live)",
        family: "anthropic",
        authTypes: ["oauth"],
        contextWindow: 400_000,
        maxOutputTokens: 16_000,
        capabilities: { tools: true, vision: true, reasoning: true, streaming: true },
        color: "#D97757",
        reasoningTiers: ["low"],
        defaultReasoningEffort: "low",
        serviceTiers: ["fast"],
        providerRoute: "claude-sdk",
        providerModelId: "claude-future-9",
        isCliWrapped: true,
      });

      // A future computer cannot assume the account on the sleeping one.
      expect(resolveScopedModelDescriptor("anthropic/claude-future-9", NEW_CLOUD_CATALOG_SCOPE, true)).toBeUndefined();
      rememberAccountModels(null, [{ id: "xai/grok-future", provider: "grok", displayName: "Grok Future", reasoningTiers: [] }]);
      expect(resolveScopedModelDescriptor("xai/grok-future", NEW_CLOUD_CATALOG_SCOPE, true)).toMatchObject({
        providerRoute: "grok-acp", providerModelId: "grok-future", isCliWrapped: true,
      });
      const preferred = resolveScopedModelDescriptor("anthropic/claude-future-9", scopeKey, true);
      expect(preferred?.displayName).toBe("Claude Future 9 (saved)");
      expect(preferred?.reasoningTiers).toEqual(["low", "high", "max"]);
      // Live-only fields that saved lists omit (serviceTiers, contextWindow, valid default) are preserved.
      expect(preferred?.serviceTiers).toEqual(["fast"]);
      expect(preferred?.contextWindow).toBe(400_000);
      expect(preferred?.defaultReasoningEffort).toBe("low");
      expect(preferred?.capabilities.reasoning).toBe(true);
      expect(resolveScopedModelDescriptor("anthropic/claude-future-9", scopeKey, false)?.reasoningTiers).toEqual(["low"]);

      const row = {
        chatId: "chat-future",
        machineKey: "mk-1",
        laneId: "lane-1",
        provider: "claude",
        model: "anthropic/claude-opus-5-5",
        settings: { claudePermissionMode: "bypassPermissions" },
      } as CloudSavedChatRow;
      // Same access level on a newer scoped saved model must NOT force controlsRequired.
      expect(picksChangeAccessLevel(row, { modelId: "anthropic/claude-future-9", claudePermissionMode: "bypassPermissions" }, scopeKey)).toBe(false);
      // Lowering access level still requires controls.
      expect(picksChangeAccessLevel(row, { modelId: "anthropic/claude-future-9", claudePermissionMode: "default" }, scopeKey)).toBe(true);
    } finally {
      clearAccountModelDescriptors();
      runtimeCatalogScopeDescriptors(scopeKey).clear();
    }
  });
});

describe("sleeping saved-chat page caching", () => {
  it("caches sleeping saved-chat pages for unchanged (lastSeq, updatedAt) and refreshes when they advance or send invalidates", async () => {
    const turn = (seq: number): AgentChatEventEnvelope[] => [
      { sessionId: "chat-cache", sequence: seq * 2 - 1, timestamp: `2026-06-01T00:0${seq}:00.000Z`, event: { type: "user_message", text: `ask ${seq}` } },
      { sessionId: "chat-cache", sequence: seq * 2, timestamp: `2026-06-01T00:0${seq}:05.000Z`, event: { type: "text", text: `answer ${seq}` } },
    ];
    let currentRow = { chatId: "chat-cache", machineKey: "mk-cache", lastSeq: 4, updatedAt: 1_000 } as CloudSavedChatRow;
    let releasePendingRead: (() => void) | undefined;
    const read = vi.fn(async ({ before }: { before?: number | null }): Promise<CloudSavedChatPage> => {
      if (!releasePendingRead && read.mock.calls.length === 4) {
        await new Promise<void>((resolve) => {
          releasePendingRead = resolve;
        });
      }
      const seq = before ? before - 1 : currentRow.lastSeq;
      return {
        chat: currentRow,
        parts: [{ seq, text: `${turn(seq).map((event) => JSON.stringify(event)).join("\n")}\n` }],
        hasMore: seq > 1,
        nextBefore: seq > 1 ? seq : null,
      };
    });
    const setLocation = (row: CloudSavedChatRow) => {
      currentRow = row;
      replaceSavedChatLocations([{
        pinKey: PIN.key,
        location: { machineKey: "mk-cache", readMachineKey: "mk-cache", chatId: "chat-cache", machineId: "env-cloud", computerGone: false, row },
      }]);
    };
    setLocation(currentRow);
    const queueSend = vi.fn(async () => "sent" as const);
    const api = withSavedChatReads({} as unknown as AgentChatApi, { read } as never, () => false, {
      pinFor: async () => null,
      reached: () => {},
      queueSend,
    });

    const first = await api.getEventHistory({ sessionId: "chat-cache" }, PIN);
    const second = await api.getEventHistory({ sessionId: "chat-cache" }, PIN);
    expect(first.events.length).toBe(2);
    expect(second.events.length).toBe(2);
    expect(read).toHaveBeenCalledTimes(1);

    // Newer saved upload changes (lastSeq, updatedAt) -> bypasses stale cache entry.
    setLocation({ ...currentRow, lastSeq: 5, updatedAt: 2_000 });
    const updated = await api.getEventHistory({ sessionId: "chat-cache" }, PIN);
    expect((updated.events[0]?.event as { text: string }).text).toBe("ask 5");
    expect(read).toHaveBeenCalledTimes(2);

    // Sending invalidates the cached pages for that chat.
    await api.send({ sessionId: "chat-cache", text: "wake up" }, PIN);
    await api.getEventHistory({ sessionId: "chat-cache" }, PIN);
    expect(read).toHaveBeenCalledTimes(3);

    // A send that lands while a read is in flight invalidates that read so it
    // cannot repopulate the cache with stale pre-send bytes.
    await api.send({ sessionId: "chat-cache", text: "clear first" }, PIN);
    const inFlightRead = api.getEventHistory({ sessionId: "chat-cache" }, PIN);
    await api.send({ sessionId: "chat-cache", text: "during read" }, PIN);
    (releasePendingRead as (() => void) | undefined)?.();
    await inFlightRead;
    await api.getEventHistory({ sessionId: "chat-cache" }, PIN);
    expect(read).toHaveBeenCalledTimes(5);

    // If the chat drops out of the live sidebar location index and falls back
    // to `answeredSavedCopies`, latest-page reads must revalidate instead of
    // serving a frozen cached page indefinitely.
    replaceSavedChatLocations([]);
    await api.getEventHistory({ sessionId: "chat-cache" }, PIN);
    expect(read).toHaveBeenCalledTimes(6);
  });
});
