import fs from "node:fs";
import path from "node:path";
import {
  type AgentChatEventEnvelope,
  claudeSdkCreateSessionCompat,
  createAcpSessionPool,
  createMockAcpAgent,
  createService,
  flushAllQueuedTranscriptWrites,
  installRealTranscriptParser,
  mockState,
  respondWithSession,
  readPersistedChatState,
  tmpRoot,
} from "./agentChatService.testHarness";
import { createStorageSendHold, HELD_SEND_LIMIT_MS } from "./chatStorageWait";
import { acquireCopilotSdkConnection } from "./copilotSdkPool";
import { setUnansweringRoots, StorageNotAnsweringError } from "../state/unansweringRoots";
import { TURN_ACCEPTED_START_TIMEOUT_MS } from "./agentChatService";
import { installProviderLoginGate } from "../providerLogins/providerLoginHooks";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";

type ChatService = ReturnType<typeof createService>["service"];

/** The harness's fake pool, read before any test resets the mock. */
const openCopilotPool = vi.mocked(acquireCopilotSdkConnection).getMockImplementation()!;

afterEach(() => {
  vi.unstubAllEnvs();
  installProviderLoginGate(null);
  setUnansweringRoots([]);
});

/**
 * Holds every turn before its provider starts, the way a cloud computer's
 * sign-in gate does while it fetches a fresh sign-in. The send is accepted but
 * its turn has not started or shown, so the chat reads idle with the marker.
 */
function holdTurnsAtSignInGate(): { release: () => void } {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  installProviderLoginGate(async () => {
    await held;
  });
  return { release };
}

/**
 * Sends a message that waits before its provider starts, and checks it is in
 * flight. The OpenCode session setup behind the gate never answers until the
 * test fails it. The caller enables fake timers and restores them.
 */
async function sendWhoseStartNeverAnswers(service: ChatService, sessionId: string) {
  const gate = holdTurnsAtSignInGate();
  let failSetup!: (error: Error) => void;
  mockState.openCodeSessionCreateBarrier = new Promise<void>((_resolve, reject) => {
    failSetup = reject;
  });
  await service.sendMessage({ sessionId, text: "Start the work." });
  expect((await service.getSessionSummary(sessionId))?.turnAcceptedAt).toBeTruthy();
  expect(readPersistedChatState(sessionId).turnState).toBe("running");
  expect(service.listLiveWorkChatIds()).toContain(sessionId);
  return { release: gate.release, failSetup };
}

const isSessionMetaUpdated = (envelope: AgentChatEventEnvelope): boolean =>
  envelope.event.type === "session_meta_updated";

it.each(["claude", "codex"] as const)("keeps automation forks, headless turns and steers off %s Scout subscriptions", async provider => {
  const { service } = createService();
  const home = fs.mkdtempSync(path.join(tmpRoot, "scout-automation-"));
  for (const name of ["ADE_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR"]) vi.stubEnv(name, home);
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "fixture");
  fs.writeFileSync(path.join(home, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "fixture" } }));
  const model = provider === "claude" ? "sonnet" : "gpt-5.5";
  const args = { laneId: "lane-1", provider, model };
  try {
    const source = await service.createSession(args);
    await expect(service.handoffSession({ sourceSessionId: source.id, mode: "fork", targetModelId: source.modelId!,
      automationId: "rule", automationRunId: "run",
    })).rejects.toThrow(/subscription/i);
    const scout = await service.createSession({ ...args, identityKey: "cto" });
    const send = { sessionId: scout.id, text: "Review", metadata: { automationRun: { name: "Review", automationId: "rule", runId: "run" } } };
    const dispatched = vi.fn();
    await expect(service.runSessionTurn({ ...send, onDispatched: dispatched, timeoutMs: 3000 })).rejects.toThrow(/subscription/i);
    await expect(service.steer(send)).rejects.toThrow(/subscription/i);
    await expect(service.messageSession({ ...send, kind: "queue" })).rejects.toThrow(/subscription/i);
    expect(dispatched).not.toHaveBeenCalled();
    expect((await service.getSessionSummary(scout.id))?.status).not.toBe("active");
  } finally {
    service.forceDisposeAll();
    vi.unstubAllEnvs();
  }
});

describe("a remote terminal watch's wake that may already be in the chat", () => {
  it.each([
    ["failed", 1],
    ["delivered", 0],
  ] as const)("reads back to the row that settles its queued steer as %s, then writes the wake %i time(s)", async (settled, writes) => {
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
    const clientSendId = "remote-tw:watch-1";
    const rows: AgentChatEventEnvelope["event"][] = [
      { type: "user_message", text: "The build ended.", steerId: "steer-1", deliveryState: settled },
      // Longer than the newest window that is read first.
      { type: "text", text: "x".repeat(2_100_000) },
      { type: "user_message", text: "The build ended.", steerId: "steer-1", deliveryState: "queued", clientSendId },
    ];
    fs.writeFileSync(path.join(tmpRoot, "transcripts", `${sessionId}.chat.jsonl`), rows.map((event, index) =>
      `${JSON.stringify({ sessionId, timestamp: `2026-04-23T10:0${index}:00.000Z`, event, sequence: index + 1 })}\n`).join(""));
    installRealTranscriptParser();

    await expect(service.messageSession({
      sessionId, clientSendId, text: "The build ended.", kind: "wake",
      metadata: { terminalWatchWake: { watchId: "watch-1", terminalId: "term-1", card: { cardId: "watch-1", variant: "terminal_watch_wake", state: "terminal", title: "Build", fallbackText: "The build ended." } } },
    })).resolves.toMatchObject({ delivery: "sent" });
    expect(events.filter(({ event }) => event.type === "user_message" && event.clientSendId === clientSendId)).toHaveLength(writes);
  });
});

describe("an accepted send whose provider start never completes", () => {
  it("stops reading as in flight once the bound passes, and still reports a start error that lands later", async () => {
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({
      onEvent: (event: AgentChatEventEnvelope) => events.push(event),
    });
    const session = await service.createSession({
      laneId: "lane-1",
      provider: "opencode",
      model: "",
      modelId: "opencode/anthropic/claude-sonnet-5",
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let stuckStart!: Awaited<ReturnType<typeof sendWhoseStartNeverAnswers>>;
    try {
      stuckStart = await sendWhoseStartNeverAnswers(service, session.id);

      await vi.advanceTimersByTimeAsync(TURN_ACCEPTED_START_TIMEOUT_MS - 1);
      expect((await service.getSessionSummary(session.id))?.turnAcceptedAt).toBeTruthy();

      const eventsBeforeBound = events.length;
      await vi.advanceTimersByTimeAsync(1);
      const summary = await service.getSessionSummary(session.id);
      expect(summary?.status).toBe("idle");
      expect(summary?.turnAcceptedAt).toBeUndefined();
      // The list is told to re-read the chat, so the row stops reading as working.
      expect(events.slice(eventsBeforeBound).some(isSessionMetaUpdated)).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    // The bound only stops the row reading as working. The start goes on once
    // the gate lets it, and a start that then fails still reaches the chat.
    stuckStart.release();
    stuckStart.failSetup(new Error("OpenCode session setup failed."));
    await vi.waitFor(() => {
      expect(events.some((envelope) =>
        envelope.event.type === "error" && envelope.event.message === "OpenCode session setup failed.",
      )).toBe(true);
    });
  });

  it("does not re-read a chat that was archived before the bound passed", async () => {
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({
      onEvent: (event: AgentChatEventEnvelope) => events.push(event),
    });
    const session = await service.createSession({
      laneId: "lane-1",
      provider: "opencode",
      model: "",
      modelId: "opencode/anthropic/claude-sonnet-5",
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let stuckStart: Awaited<ReturnType<typeof sendWhoseStartNeverAnswers>> | undefined;
    try {
      stuckStart = await sendWhoseStartNeverAnswers(service, session.id);
      // Half the bound in: the chat still reads as in flight.
      await vi.advanceTimersByTimeAsync(TURN_ACCEPTED_START_TIMEOUT_MS / 2);
      expect((await service.getSessionSummary(session.id))?.turnAcceptedAt).toBeTruthy();

      await service.archiveSession({ sessionId: session.id });
      // The archived chat's marker and bound go with it.
      expect((await service.getSessionSummary(session.id))?.turnAcceptedAt).toBeUndefined();

      // Well past the bound: nothing re-reads the archived chat.
      const eventsAfterArchive = events.length;
      await vi.advanceTimersByTimeAsync(TURN_ACCEPTED_START_TIMEOUT_MS * 2);
      expect(events.slice(eventsAfterArchive).some(isSessionMetaUpdated)).toBe(false);
    } finally {
      vi.useRealTimers();
      stuckStart?.release();
      stuckStart?.failSetup(new Error("OpenCode session setup failed."));
    }
  });

  it("cancels the bound when the service is disposed, so nothing fires into a disposed service", async () => {
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({
      onEvent: (event: AgentChatEventEnvelope) => events.push(event),
    });
    const session = await service.createSession({
      laneId: "lane-1",
      provider: "opencode",
      model: "",
      modelId: "opencode/anthropic/claude-sonnet-5",
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let stuckStart: Awaited<ReturnType<typeof sendWhoseStartNeverAnswers>> | undefined;
    try {
      stuckStart = await sendWhoseStartNeverAnswers(service, session.id);
      await vi.advanceTimersByTimeAsync(TURN_ACCEPTED_START_TIMEOUT_MS / 2);

      // The bound is the timer still pending for the chat. Dispose cancels it.
      const pendingBeforeDispose = vi.getTimerCount();
      await service.disposeAll();
      expect(vi.getTimerCount()).toBeLessThan(pendingBeforeDispose);

      // Well past the bound: the disposed service emits nothing for the chat.
      const eventsAfterDispose = events.length;
      await vi.advanceTimersByTimeAsync(TURN_ACCEPTED_START_TIMEOUT_MS * 2);
      expect(events.slice(eventsAfterDispose).some(isSessionMetaUpdated)).toBe(false);
    } finally {
      vi.useRealTimers();
      stuckStart?.release();
      stuckStart?.failSetup(new Error("OpenCode session setup failed."));
    }
  });
});

describe("a cold send whose provider is still starting", () => {
  it("is active at once, under the turn its start error later ends", async () => {
    // An OpenCode chat with no runtime: the session setup is slow, then fails.
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({
      onEvent: (event: AgentChatEventEnvelope) => events.push(event),
    });
    const session = await service.createSession({
      laneId: "lane-1",
      provider: "opencode",
      model: "",
      modelId: "opencode/anthropic/claude-sonnet-5",
    });
    let failSetup!: (error: Error) => void;
    mockState.openCodeSessionCreateBarrier = new Promise<void>((_resolve, reject) => {
      failSetup = reject;
    });

    await service.sendMessage({ sessionId: session.id, text: "Start the work." });

    // The turn shows before the start answers: the message, then `started`, and
    // the chat reads as working, not as merely accepted.
    const summary = await service.getSessionSummary(session.id);
    expect(summary?.status).toBe("active");
    expect(summary?.turnAcceptedAt).toBeUndefined();
    const started = events.find((envelope) =>
      envelope.event.type === "status" && envelope.event.turnStatus === "started");
    const turnId = (started?.event as { turnId?: string } | undefined)?.turnId;
    expect(turnId).toBeTruthy();
    expect(events.some((envelope) =>
      envelope.event.type === "user_message" && (envelope.event as { turnId?: string }).turnId === turnId)).toBe(true);

    // The start fails: that same turn ends with the error, and nothing is left working.
    failSetup(new Error("OpenCode session setup failed."));
    await vi.waitFor(() => {
      expect(events.some((envelope) => envelope.event.type === "done")).toBe(true);
    });
    const ofTurn = (type: string) => events.filter((envelope) => envelope.event.type === type)
      .map((envelope) => envelope.event as { turnId?: string; message?: string; status?: string });
    expect(ofTurn("error")).toEqual([expect.objectContaining({ turnId, message: "OpenCode session setup failed." })]);
    expect(ofTurn("done")).toEqual([expect.objectContaining({ turnId, status: "failed" })]);
    expect((await service.getSessionSummary(session.id))?.status).toBe("idle");
  });
});

// Mac Studio, 2026-12-22: a drive that stalled for a second ended agents, lost
// messages, and gave one failed turn two cards.
describe("a project drive that does not answer", () => {
  const openCodeChat = (overrides: Record<string, unknown> = {}) =>
    chatOn({ provider: "opencode", model: "", modelId: "opencode/anthropic/claude-sonnet-5" }, overrides);
  const chatOn = async (
    agent: { provider: "opencode" | "codex"; model: string; modelId?: string },
    overrides: Record<string, unknown> = {},
  ) => {
    const events: AgentChatEventEnvelope[] = [];
    const harness = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event), ...overrides });
    // The database is on the drive, so each read of it fails at once.
    const { get } = harness.sessionService;
    const readRow = vi.mocked(get).getMockImplementation()!;
    vi.mocked(get).mockImplementation((id: string) => {
      if (marked) throw new StorageNotAnsweringError(tmpRoot, tmpRoot);
      return readRow(id);
    });
    vi.mocked(harness.sessionService.clearLastTurnFailed).mockImplementation(() => {
      if (marked) throw new StorageNotAnsweringError(tmpRoot, tmpRoot);
    });
    let marked = false;
    const setDrive = (answers: boolean) => {
      marked = !answers;
      setUnansweringRoots(answers ? [] : [tmpRoot]);
    };
    const session = await harness.service.createSession({
      laneId: "lane-1",
      ...agent,
    });
    const written = <T extends AgentChatEventEnvelope["event"]["type"]>(type: T) => events
      .flatMap(({ event }) => event.type === type ? [event as Extract<AgentChatEventEnvelope["event"], { type: T }>] : []);
    return { ...harness, events, sessionId: session.id, setDrive, written };
  };

  type StopChat = Awaited<ReturnType<typeof openCodeChat>> & {
    pressed: ReturnType<typeof vi.fn>;
    /** A message that waits for the drive, and what became of it. */
    waits: (text: string, to?: string) => { text: string; end: string | null };
  };
  const answered = async ({ setDrive }: StopChat, ...messages: Array<{ end: string | null }>) => {
    setDrive(true);
    await vi.waitFor(() => expect(messages.map((message) => message.end)).not.toContain(null));
    return messages.map((message) => message.end);
  };
  /** Sends a message whose turn runs until its start fails, and waits until that start is past its own reads of the drive. */
  const startsATurn = async ({ service }: StopChat, sessionId: string) => {
    let failSetup!: (error: Error) => void;
    const setup = new Promise<void>((_resolve, reject) => { failSetup = reject; });
    await new Promise<void>((reached, refused) => {
      const barrier: Pick<Promise<void>, "then"> = {
        then: (...then) => {
          reached();
          return setup.then(...then);
        },
      };
      mockState.openCodeSessionCreateBarrier = barrier as Promise<void>;
      service.sendMessage({ sessionId, text: "work" }).catch(refused);
    });
    return failSetup;
  };
  /** A Claude turn with a message on DAEX's own queue behind it, or one whose Claude stays and begins a turn by itself later. */
  const claudeWithQueue = async ({ service, events }: Pick<StopChat, "service" | "events">, { sessionEnds = true, cto = false } = {}) => {
    let releaseTurn!: () => void;
    const turn = new Promise<void>((resolve) => { releaseTurn = resolve; });
    let beginOwnTurn!: () => void;
    const ownTurn = new Promise<void>((resolve) => { beginOwnTurn = resolve; });
    let streams = 0;
    vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
      send: vi.fn().mockResolvedValue(undefined),
      stream: vi.fn(() => (async function* () {
        streams += 1;
        if (streams === 1) {
          yield { type: "system", subtype: "init", session_id: "sdk-queue", slash_commands: [] };
          return;
        }
        yield { type: "assistant", message: { id: "m", content: [{ type: "text", text: "Working." }], usage: { input_tokens: 1, output_tokens: 1 } } };
        await turn;
        if (sessionEnds) return;
        yield { type: "result", subtype: "error_during_execution", is_error: true, errors: [], usage: { input_tokens: 1, output_tokens: 1 } };
        await ownTurn;
        yield { type: "stream_event", event: { type: "message_start", message: { id: "own" } } };
        yield { type: "assistant", message: { id: "own", content: [{ type: "text", text: "By itself." }], usage: { input_tokens: 1, output_tokens: 1 } } };
        await new Promise(() => {});
      })()),
      close: vi.fn(() => releaseTurn()),
      interrupt: vi.fn(async () => {
        releaseTurn();
        return { still_queued: [] };
      }),
      sessionId: "sdk-queue",
      setPermissionMode: vi.fn().mockResolvedValue(undefined),
    } as never);
    const { id } = await service.createSession({ laneId: "lane-1", provider: "claude", model: "claude-sonnet-5", modelId: "anthropic/claude-sonnet-5", ...(cto ? { identityKey: "cto" as const } : {}) });
    void service.runSessionTurn({ sessionId: id, text: "work" }).catch(() => undefined);
    await vi.waitFor(() => expect(events.some((entry) => entry.sessionId === id && entry.event.type === "text")).toBe(true));
    if (sessionEnds) await service.steer({ sessionId: id, text: "queued" });
    const delivered = () => events.filter(({ event }) => event.type === "system_notice" && /Delivering your queued/.test(event.message)).length;
    return { id, delivered, beginOwnTurn };
  };
  const stopRows: Array<[string, (chat: StopChat) => Promise<void>]> = [
    ["an idle chat: nothing to stop, and no read of the drive", async ({ service, sessionId, setDrive }) => {
      setDrive(false);
      await expect(service.interrupt({ sessionId })).resolves.toMatchObject({ cancelledQueuedCount: 0 });
    }],
    ["a running turn ends now", async (chat) => {
      await startsATurn(chat, chat.sessionId);
      chat.setDrive(false);
      await chat.service.interrupt({ sessionId: chat.sessionId, mode: "stop_only" });
      expect(chat.written("done")).toEqual([expect.objectContaining({ status: "interrupted" })]);
    }],
    ["a CLI that runs here gets its key now, and its waiting message is not typed", async (chat) => {
      chat.setDrive(false);
      const message = chat.waits("typed", "cli-1");
      await chat.service.interrupt({ sessionId: "cli-1" });
      expect(chat.pressed).toHaveBeenCalledWith("cli-1");
      expect(await answered(chat, message)).toEqual(["stopped"]);
    }],
    ["a chat that is not loaded: its waiting messages, and an honest error when there are none", async (chat) => {
      chat.setDrive(false);
      const message = chat.waits("cold", "not-loaded");
      await expect(chat.service.interrupt({ sessionId: "not-loaded" })).resolves.toMatchObject({ cancelledQueuedCount: 1 });
      await expect(chat.service.interrupt({ sessionId: "not-loaded" })).rejects.toThrow(StorageNotAnsweringError);
      expect(await answered(chat, message)).toEqual(["stopped"]);
    }],
    ["a clearing Stop takes all, an agent's message too, and not one sent after it", async (chat) => {
      chat.setDrive(false);
      const messages = [chat.waits("one"), chat.waits("two")];
      const agents = expect(chat.service.waitForStorage(chat.sessionId)).rejects.toThrow(/stopped before/);
      const stop = chat.service.interrupt({ sessionId: chat.sessionId });
      const after = chat.waits("after");
      await stop;
      await agents;
      expect(await answered(chat, ...messages, after)).toEqual(["stopped", "stopped", "sent"]);
    }],
    ["a Stop that keeps the queue takes none while a turn runs", async (chat) => {
      const failSetup = await startsATurn(chat, chat.sessionId);
      chat.setDrive(false);
      const message = chat.waits("next");
      await chat.service.interrupt({ sessionId: chat.sessionId, mode: "stop_only" });
      mockState.openCodeSessionCreateBarrier = null;
      failSetup(new Error("Stopped."));
      expect(await answered(chat, message)).toEqual(["sent"]);
    }],
    ["a Stop that keeps the queue takes only the first one of an idle chat", async (chat) => {
      chat.setDrive(false);
      const messages = [chat.waits("shown"), chat.waits("kept")];
      await chat.service.interrupt({ sessionId: chat.sessionId, mode: "stop_only" });
      expect(await answered(chat, ...messages)).toEqual(["stopped", "sent"]);
    }],
    ["a Stop for a turn that is over takes none", async (chat) => {
      chat.setDrive(false);
      const message = chat.waits("kept");
      await expect(chat.service.interrupt({ sessionId: chat.sessionId, expectedTurnId: "over" })).rejects.toThrow();
      expect(await answered(chat, message)).toEqual(["sent"]);
    }],
    ["a message whose delivery waits for the drive is not sent after a clearing Stop", async (chat) => {
      const { id, delivered } = await claudeWithQueue(chat);
      chat.setDrive(false);
      await chat.service.interrupt({ sessionId: id, mode: "stop_only" });
      await vi.waitFor(() => expect(chat.logger.info).toHaveBeenCalledWith("agent_chat.turn_end_waits_for_drive", expect.objectContaining({ sessionId: id })));
      await expect(chat.service.interrupt({ sessionId: id })).resolves.toMatchObject({ cancelledQueuedCount: 1 });
      chat.setDrive(true);
      await chat.service.waitForStorage(id);
      expect(delivered()).toBe(0);
    }],
    ["and is sent after one that keeps the queue", async (chat) => {
      const { id, delivered } = await claudeWithQueue(chat);
      chat.setDrive(false);
      await chat.service.interrupt({ sessionId: id, mode: "stop_only" });
      await chat.service.interrupt({ sessionId: id, mode: "stop_only" });
      chat.setDrive(true);
      await vi.waitFor(() => expect(delivered()).toBe(1));
    }],
    ["a child's report does not wake the parent that was stopped after the child ended", async (chat) => {
      const { service, sessionId, setDrive, events } = chat;
      const child = await service.createSession({
        laneId: "lane-1", provider: "opencode", model: "", modelId: "opencode/anthropic/claude-sonnet-5",
        orchestrationParentSessionId: sessionId, spawnKind: "subagent",
      });
      const failSetup = await startsATurn(chat, child.id);
      setDrive(false);
      failSetup(new Error("Setup failed."));
      await vi.waitFor(() => expect(chat.written("done")).toHaveLength(1));
      await service.interrupt({ sessionId });
      mockState.openCodeSessionCreateBarrier = null;
      setDrive(true);
      const ofParent = () => events.filter((entry) => entry.sessionId === sessionId).map((entry) => entry.event);
      await vi.waitFor(() => expect(ofParent().some((event) => event.type === "subagent_result")).toBe(true));
      expect(ofParent().filter((event) => event.type === "user_message" || event.type === "status")).toEqual([]);
    }],
  ];

  it.each(stopRows)("Stop: %s", async (_name, act) => {
    const pressed = vi.fn(async () => ({ live: true, interrupted: true, key: "Esc" }));
    const chat = await openCodeChat({
      ptyService: { hasLivePty: (id: string) => id === "cli-1", interruptAgentCli: pressed },
    });
    await act({
      ...chat,
      pressed,
      waits: (text, to = chat.sessionId) => {
        const message: { text: string; end: string | null } = { text, end: null };
        void chat.service.sendMessage({ sessionId: to, text }).then(
          () => { message.end = "sent"; },
          (error: Error) => { message.end = /stopped before/.test(error.message) ? "stopped" : error.message; },
        );
        return message;
      },
    });
  });

  it("holds messages in order, sends each once, and sends none after a Stop or the limit", async () => {
    const { service, sessionId, setDrive, written } = await openCodeChat();
    const texts = () => written("user_message").map((event) => event.text);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      setDrive(false);
      const stopped = service.sendMessage({ sessionId, text: "stopped", clientSendId: "c" });
      // Back to its client, which keeps the text.
      const refused = expect(stopped).rejects.toThrow(/stopped before/);
      await service.interrupt({ sessionId });
      await refused;
      const late = service.sendMessage({ sessionId, text: "late", clientSendId: "d" });
      await vi.advanceTimersByTimeAsync(HELD_SEND_LIMIT_MS);
      await late;
      // It stays in the chat, for the client that no longer listens and for Retry.
      expect(texts()).toEqual(["late"]);
      expect(written("done").map((event) => event.status)).toEqual(["failed"]);
      expect(written("error")).toEqual([expect.objectContaining({
        errorInfo: expect.objectContaining({ category: "busy", code: "storage_read_failed" }),
      })]);
      setDrive(true);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(written("status").filter((event) => event.turnStatus === "started")).toEqual([]);
      expect(mockState.openCodePromptCalls).toEqual([]);

      // Kept too when the chat's last turn failed, the usual state after a stall.
      setDrive(false);
      const later = service.sendMessage({ sessionId, text: "later", clientSendId: "e" });
      await vi.advanceTimersByTimeAsync(HELD_SEND_LIMIT_MS);
      await later;
      expect(texts()).toEqual(["late", "later"]);

      const first = service.sendMessage({ sessionId, text: "first", clientSendId: "a" });
      const second = service.sendMessage({ sessionId, text: "second", clientSendId: "b" });
      // A client that gave up on the answer asks again with the same id.
      const again = service.sendMessage({ sessionId, text: "first", clientSendId: "a" });
      await vi.advanceTimersByTimeAsync(40_000);
      expect(texts()).toEqual(["late", "later"]);
      setDrive(true);
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.all([first, second, again]);
      expect([...new Set(texts().slice(2))]).toEqual(["first", "second"]);
      expect(written("user_message").filter((event) => event.clientSendId === "a")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up on a message behind a slow one at its own limit, and keeps the order of the next", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      setUnansweringRoots([tmpRoot]);
      const hold = createStorageSendHold();
      const sent: string[] = [];
      const send = (text: string, work?: Promise<void>) => hold.run<string>({
        sessionId: "s",
        roots: [tmpRoot],
        send: async () => {
          sent.push(text);
          await work;
          return "sent";
        },
        unsent: async (reason) => reason,
      });
      let started!: () => void;
      const first = send("first", new Promise<void>((resolve) => { started = resolve; }));
      const second = send("second");
      setUnansweringRoots([]);
      await vi.advanceTimersByTimeAsync(60_000);
      const third = send("third");
      await vi.advanceTimersByTimeAsync(HELD_SEND_LIMIT_MS - 60_000);
      // Its client gives the text back soon: sent later, it would be sent twice.
      await expect(second).resolves.toBe("timeout");
      expect(sent).toEqual(["first"]);
      started();
      await expect(Promise.all([first, third])).resolves.toEqual(["sent", "sent"]);
      expect(sent).toEqual(["first", "third"]);
    } finally {
      vi.useRealTimers();
      setUnansweringRoots([]);
    }
  });

  it("ends a stopped turn with one failure and one done, live, and runs what the end does once when it answers", async () => {
    const { service, sessionService, sessionId, setDrive, written } = await openCodeChat();
    let failSetup!: (error: Error) => void;
    mockState.openCodeSessionCreateBarrier = new Promise<void>((_resolve, reject) => {
      failSetup = reject;
    });
    // The start can also stop on its own read of the drive, before the barrier.
    mockState.openCodeSessionCreateBarrier.catch(() => undefined);
    await service.sendMessage({ sessionId, text: "Start the work." });
    const turnId = written("status")[0]?.turnId;
    setDrive(false);
    failSetup(new StorageNotAnsweringError(tmpRoot, tmpRoot));
    // Before the drive answers: a client never shows a turn that runs for ever.
    await vi.waitFor(() => expect(written("done")).toHaveLength(1));
    expect(sessionService.markLastTurnFailed).not.toHaveBeenCalled();
    setDrive(true);
    await vi.waitFor(() => expect(sessionService.markLastTurnFailed).toHaveBeenCalledTimes(1));
    expect(written("error")).toEqual([expect.objectContaining({ turnId })]);
    expect(written("status").filter((event) => event.turnStatus === "failed")).toHaveLength(1);
    expect(written("done")).toEqual([expect.objectContaining({ turnId, status: "failed" })]);
    expect((await service.getSessionSummary(sessionId))?.status).toBe("idle");
  });

  it("lets no callback of Claude act after a Stop, except a background agent's that the Stop spared", async () => {
    const chat = await openCodeChat();
    const { id, beginOwnTurn } = await claudeWithQueue(chat, { sessionEnds: false });
    const { canUseTool, hooks } = vi.mocked(claudeSdkCreateSessionCompat).mock.calls.at(-1)![0] as {
      canUseTool: (tool: string, input: object, options: object) => Promise<{ behavior: string }>;
      hooks: Record<string, Array<{ hooks: Array<(input: object, toolUseId: string, options: object) => Promise<object>> }>>;
    };
    const live = new AbortController().signal;
    const plan = (options: object) => canUseTool("EnterPlanMode", {}, { signal: live, toolUseID: "tool", ...options });
    const hook = (event: string, input: object) =>
      hooks[event]![0]!.hooks[0]!({ hook_event_name: event, tool_name: "Bash", tool_input: { command: "ls" }, ...input }, "tool", { signal: live });
    const inPlanMode = () => chat.events.filter(({ event }) => event.type === "system_notice" && /entered plan mode/.test(event.message)).length;
    chat.setDrive(false);
    const main = [plan({}), plan({ agentID: "agent-1", signal: AbortSignal.abort() })];
    const spared = plan({ agentID: "agent-1" });
    const before = hook("PreToolUse", {});
    const records = hook("PostCompact", { compact_summary: "Summary." });
    await chat.service.interrupt({ sessionId: id, mode: "stop_only" });
    // Claude can still ask before it hears the Stop.
    main.push(plan({}));
    // The Stop opened the line, so Claude's own next turn starts before the late request goes on.
    await vi.waitFor(() => expect(chat.logger.debug).toHaveBeenCalledWith("agent_chat.claude_idle_reader_start", expect.anything()));
    beginOwnTurn();
    await vi.waitFor(() => expect(chat.written("status").filter((event) => event.turnStatus === "started")).toHaveLength(2));
    chat.setDrive(true);
    for (const answer of main) await expect(answer).resolves.toMatchObject({ behavior: "deny" });
    await expect(before).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    await expect(records).resolves.toEqual({ continue: true });
    await expect(spared).resolves.toMatchObject({ behavior: "allow" });
    expect(inPlanMode()).toBe(1);
  });

  it.each([
    { stop: "before the silence", runs: true },
    { stop: "in the silence", runs: false },
  ])("after a Stop $stop, a DAEX tool of an agent that the call does not name runs: $runs", async ({ runs }) => {
    const chat = await openCodeChat();
    const { id } = await claudeWithQueue(chat, { sessionEnds: false, cto: true });
    const { mcpServers } = vi.mocked(claudeSdkCreateSessionCompat).mock.calls.at(-1)![0] as unknown as {
      mcpServers: Record<string, { instance: { _registeredTools: Record<string, { handler: (args: object, extra: object) => Promise<object> }> } }>;
    };
    const tool = mcpServers["daex-cto"]!.instance._registeredTools.spawnChat!;
    chat.setDrive(runs);
    await chat.service.interrupt({ sessionId: id, mode: "stop_only" });
    if (runs) await vi.waitFor(() => expect(chat.logger.debug).toHaveBeenCalledWith("agent_chat.claude_idle_reader_start", expect.anything()));
    chat.setDrive(false);
    const call = tool.handler({}, { signal: new AbortController().signal }).then(() => "ran", (error: Error) => error.message);
    chat.setDrive(true);
    await expect(call).resolves.toBe(runs ? "ran" : "Stopped before this tool ran.");
  });

  it("unsubscribes a Codex thread whose answer waited for the drive while its chat closed", async () => {
    const { service, sessionId } = await chatOn({ provider: "codex", model: "gpt-5.4" });
    // It keeps the shared process alive.
    await service.sendMessage({ sessionId, text: "Stay." }, { awaitDispatch: true });
    const leaving = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
    mockState.delayedCodexMethods.add("thread/start");
    void service.sendMessage({ sessionId: leaving.id, text: "Start." }).catch(() => undefined);
    await vi.waitFor(() => expect(mockState.pendingCodexResponses).toHaveLength(1));
    setUnansweringRoots([tmpRoot]);
    mockState.flushCodexResponses();
    await new Promise((resolve) => setImmediate(resolve));
    await service.dispose({ sessionId: leaving.id });
    setUnansweringRoots([]);
    const unsubscribed = () => mockState.codexRequestPayloads.filter((payload) => payload.method === "thread/unsubscribe").map((payload) => payload.params);
    await vi.waitFor(() => expect(unsubscribed()).toEqual([{ threadId: `thread-${mockState.codexThreadCounter}` }]));
  });

  it.each(["the drive answers", "a Stop", "a Stop that loses a step", "a Stop before a lost step", "the limit", "the limit, for a turn with no id", "the limit, for a turn that Codex began"])(
    "holds what a running Codex agent sends: %s",
    async (end) => {
      const { service, sessionId, setDrive, written } = await chatOn({ provider: "codex", model: "gpt-5.4" });
      const notify = (method: string, params: Record<string, unknown>) =>
        mockState.emitCodexPayload({ jsonrpc: "2.0", method, params });
      const say = (text: string) => notify("item/agentMessage/delta", { turnId: "turn-1", itemId: `item-${text}`, delta: text });
      const interrupts = () => mockState.codexRequestPayloads.filter((payload) => payload.method === "turn/interrupt");
      const limit = end.startsWith("the limit");
      const named = end !== "the limit, for a turn with no id";
      const own = end === "the limit, for a turn that Codex began";
      const start = (id = "turn-1") => notify("turn/started", { threadId: `thread-${mockState.codexThreadCounter}`, turn: { id } });
      const asks = (id: number) => mockState.emitCodexPayload({
        jsonrpc: "2.0", id, method: "item/commandExecution/requestApproval", params: { turnId: "turn-1", itemId: `item-${id}`, command: "ls" },
      });
      if (!named) mockState.codexResponseOverrides.set("turn/start", { turn: {} });
      await service.sendMessage({ sessionId, text: "Start the work." }, { awaitDispatch: true });
      if (named) {
        start();
        say("one ");
        if (own) notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
      }
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setImmediate", "clearImmediate", "Date"] });
      try {
        await vi.advanceTimersByTimeAsync(1_000);
        setDrive(false);
        if (!named || own) start(own ? "turn-2" : "turn-1");
        const stop = end.startsWith("a Stop");
        const loses = /a (lost )?step$/.test(end);
        // Its handler reads the chat's row on the drive, so it fails while the gate is open.
        const rename = () => notify("thread/name/updated", { name: "A name", title: "A name" });
        say("two ");
        if (end === "a Stop that loses a step") rename();
        say("three");
        if (stop) {
          asks(901);
          // The person gets the answer now, and Codex hears it now.
          const stopping = service.interrupt({ sessionId });
          await vi.advanceTimersByTimeAsync(100);
          await stopping;
          asks(902);
          // Nothing may run because the person pressed Stop, and nothing asks them.
          expect(mockState.codexRequestPayloads.filter((payload) => payload.id === 901 || payload.id === 902).map((payload) => payload.result))
            .toEqual([{ decision: "decline" }, { decision: "decline" }]);
          expect(written("approval_request")).toEqual([]);
          if (end === "a Stop before a lost step") rename();
        }
        expect(interrupts()).toHaveLength(stop ? 1 : 0);
        if (!own) notify("turn/completed", { turn: { id: "turn-1", status: stop ? "interrupted" : "completed" } });
        await vi.advanceTimersByTimeAsync(limit ? 120_000 : 60_000);
        if (!limit) expect(written("done")).toHaveLength(stop ? 1 : 0);
        // It waits behind the held events, not beside them.
        const next = limit ? null : service.sendMessage({ sessionId, text: "next" }, { awaitDispatch: true });
        setDrive(true);
        await vi.advanceTimersByTimeAsync(5_000);
        await next;
        const text = written("text").map((event) => event.text).join("");
        if (limit) {
          expect(text).toBe(named ? "one " : "");
          expect(written("error")).toEqual([expect.objectContaining({
            errorInfo: expect.objectContaining({
              code: "storage_read_failed",
              presentation: expect.objectContaining({ title: "The drive didn't answer. Part of this turn is missing." }),
            }),
          })]);
          expect(written("done")).toEqual([
            ...(own ? [expect.objectContaining({ status: "completed", turnId: "turn-1" })] : []),
            expect.objectContaining({ status: "failed", turnId: own ? "turn-2" : "turn-1" }),
          ]);
          expect((await service.getSessionSummary(sessionId))?.status).toBe("idle");
          return;
        }
        expect(written("system_notice").filter((event) => /part of this turn is missing/.test(event.message))).toHaveLength(loses ? 1 : 0);
        expect(text).toBe("one two three");
        expect(written("error")).toEqual([]);
        expect(written("done")).toEqual([expect.objectContaining({ turnId: "turn-1", status: stop ? "interrupted" : "completed" })]);
        expect(interrupts()).toHaveLength(stop ? 1 : 0);
        expect(mockState.codexRequestPayloads.filter((payload) => payload.method === "turn/start")).toHaveLength(2);
      } finally {
        service.forceDisposeAll();
        vi.useRealTimers();
      }
    },
  );
});

describe("Codex receipt recovery for opening and queued messages", () => {
  // Stop can end a Codex turn before Codex records the message that opened
  // it. Only an item, output or request of the turn proves it was read;
  // without one the bubble comes back unprocessed, on the turn's own id.
  it.each([
    ...["empty", "history", "late", "restart-empty", "restart-history", "unavailable", "nested"].map((verify) => ({
      name: `a Stop before the first live item (${verify})`, verify, stop: true, frames: [], end: "interrupted", restored: verify !== "nested",
    })),
    { name: "an abort before Codex read the message", stop: true, frames: [], end: "aborted", restored: true },
    {
      name: "a Stop after Codex read the message (its item lands after the Stop)",
      stop: true,
      frames: [{ method: "item/started", params: { item: { id: "opening-user", type: "userMessage", content: [{ type: "text", text: "Open the turn." }] } } }],
      end: "interrupted",
      restored: false,
    },
    {
      name: "a Stop after output",
      stop: false,
      frames: [{ method: "item/agentMessage/delta", params: { itemId: "reply-1", delta: "Looking" } }],
      end: "interrupted",
      restored: false,
    },
    { name: "a completed turn with no items", stop: false, frames: [], end: "completed", restored: false },
    { name: "a failed turn with no items", stop: false, frames: [], end: "failed", restored: false },
  ])("gives the opening message back only after $name", async (scenario) => {
    installRealTranscriptParser();
    const { stop, frames, end, restored } = scenario;
    const verify = "verify" in scenario ? scenario.verify : undefined;
    const item = { id: "opening", type: "userMessage", content: [{ type: "text", text: "Open the turn." }] };
    const events: AgentChatEventEnvelope[] = [];
    const onEvent = (event: AgentChatEventEnvelope) => events.push(event);
    let { service } = createService({ onEvent });
    const session = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.5" });
    await service.sendMessage({ sessionId: session.id, text: "Open the turn." }, { awaitDispatch: true });
    await vi.waitFor(() => {
      expect(events.some((event) => event.event.type === "status" && event.event.turnId === "turn-1")).toBe(true);
    });

    expect(readPersistedChatState(session.id).turnState).toBe("running");
    expect(readPersistedChatState(session.id).openTurn).toBeUndefined();
    if (stop) await service.interrupt({ sessionId: session.id });
    for (const frame of frames) {
      mockState.emitCodexPayload({ method: frame.method, params: { ...frame.params, turnId: "turn-1" } });
    }
    mockState.emitCodexPayload(end === "aborted"
      ? { method: "turn/aborted", params: { turnId: "turn-1" } }
      : { method: "turn/completed", params: { turn: { id: "turn-1", status: end, items: verify === "nested" ? [item] : [] } } });
    await vi.waitFor(() => {
      expect(events.some((event) => event.event.type === "done" && event.event.turnId === "turn-1")).toBe(true);
    });

    if (!stop && end === "completed") expect(readPersistedChatState(session.id).turnState).toBe("resting");
    const restoredMessages = events.filter((event) =>
      event.event.type === "user_message" && event.event.deliveryState === "unprocessed");
    if (!restored) {
      expect(restoredMessages).toEqual([]);
      return;
    }
    expect(restoredMessages.map((event) => event.event)).toEqual([expect.objectContaining({
      type: "user_message",
      text: "Open the turn.",
      turnId: "turn-1",
      steerId: "turn-1",
      deliveryState: "unprocessed",
    })]);
    // It comes back before the turn's end, so it shows with that turn.
    const restoredIndex = events.indexOf(restoredMessages[0]!);
    const doneIndex = events.findIndex((event) => event.event.type === "done" && event.event.turnId === "turn-1");
    expect(restoredIndex).toBeLessThan(doneIndex);
    if (!verify) return;
    const args = { sessionId: session.id, steerId: "turn-1", action: "run_next" as const };
    const items = verify.endsWith("history") ? [item] : [];
    mockState.codexResponseOverrides.set("thread/turns/list", {
      data: verify === "unavailable" ? [] : [{ id: "turn-1", status: "interrupted", items }],
    });
    if (verify.startsWith("restart")) {
      service.forceDisposeAll();
      await flushAllQueuedTranscriptWrites();
      service = createService({ onEvent }).service;
      await service.resumeSession({ sessionId: session.id });
    }
    if (verify === "late") {
      mockState.emitCodexPayload({ method: "item/completed", params: { turnId: "turn-1", item } });
    }
    if (verify.endsWith("empty")) {
      await expect(service.resolveUnprocessedMessage(args)).resolves.toMatchObject({ status: "completed" });
      await expect(service.resolveUnprocessedMessage(args)).resolves.toMatchObject({ status: "already_completed" });
    } else {
      await expect(service.resolveUnprocessedMessage(args)).rejects.toThrow(/verify|no longer/);
      expect(events.filter(({ event }) => event.type === "user_message" && event.steerId === "turn-1").at(-1)?.event)
        .toMatchObject({ deliveryState: verify === "unavailable" ? "unconfirmed" : "processed" });
    }
    expect(mockState.codexRequestPayloads.filter((p) => p.method === "turn/start")).toHaveLength(verify.endsWith("empty") ? 2 : 1);
  });

  it.each(["listed", "unknown", "restart", "refused"])("protects a queue add with a lost answer (%s)", async (mode) => {
    installRealTranscriptParser();
    mockState.codexResponseOverrides.set("initialize", { userAgent: "codex/0.149.1" });
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (e: AgentChatEventEnvelope) => events.push(e) });
    const session = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.5" });
    await service.sendMessage({ sessionId: session.id, text: "Keep this turn active." }, { awaitDispatch: true });
    const args = { sessionId: session.id, text: "check in", clientSendId: "one-check-in" };
    const adds = () => mockState.codexRequestPayloads.filter((p) => p.method === "thread/queue/add");
    mockState.codexResponseOverrides.set("thread/queue/add", (payload) => {
      const { clientUserMessageId } = payload.params as { clientUserMessageId: string };
      mockState.codexResponseOverrides.set("thread/queue/list", {
        data: mode === "listed" ? [{ id: "found", clientUserMessageId }] : [],
      });
      return { error: { code: -32000, message: mode === "refused" ? "Queue refused" : "Codex request 'thread/queue/add' timed out after 5000ms." } };
    });
    if (mode === "refused") {
      await expect(service.steer(args)).rejects.toThrow(/Queue refused/);
      mockState.codexResponseOverrides.set("thread/queue/add", { queuedSubmission: { id: "retry" } });
      await expect(service.steer(args)).resolves.toMatchObject({ queued: true });
      expect(adds()).toHaveLength(2);
      return;
    }
    const { steerId, queued } = await service.steer(args);
    expect(queued).toBe(mode === "listed");
    const rows = () => events.flatMap(({ event }) => event.type === "user_message" && event.steerId === steerId ? [event] : []);
    expect(rows()[0]).toMatchObject({ clientSendId: args.clientSendId, text: args.text });
    expect(rows().at(-1)?.deliveryState).toBe(queued ? "queued" : "unconfirmed");
    let retry = service;
    if (mode === "restart") {
      service.forceDisposeAll();
      await flushAllQueuedTranscriptWrites();
      retry = createService({ onEvent: (e: AgentChatEventEnvelope) => events.push(e) }).service;
      await retry.resumeSession({ sessionId: session.id });
    }
    await retry.steer(args);
    expect(adds()).toHaveLength(1);
    expect(mockState.codexRequestPayloads.filter((p) => p.method === "turn/start")).toHaveLength(1);
    const turnId = mode === "restart" ? "queue-turn-2" : "turn-1";
    if (mode === "restart") {
      mockState.emitCodexPayload({ method: "turn/started", params: { turn: { id: turnId, status: "inProgress", items: [] } } });
    }
    mockState.emitCodexPayload({ method: "item/started", params: {
      turnId, item: { id: "queued", type: "userMessage", clientId: steerId },
    } });
    await vi.waitFor(() => expect(rows().at(-1)?.deliveryState).toBe("delivered"));
  });
});

describe("Codex still starts the first message", () => {
  const QUEUES = ["turn/start first", "thread/queue/add second"];
  it.each([
    { first: "desktop", later: ["desktop"], start: "goes on", asked: QUEUES, ends: [] },
    { first: "desktop", later: ["phone"], start: "goes on", asked: QUEUES, ends: [] },
    { first: "desktop", later: ["steer"], start: "goes on", asked: ["turn/start first", "turn/steer second"], ends: [] },
    { first: "phone", later: ["desktop"], start: "goes on", asked: QUEUES, ends: [] },
    { first: "desktop", text: "!first", later: ["desktop"], start: "goes on", asked: ["thread/shellCommand first", "thread/queue/add second"], ends: [] },
    { first: "desktop", text: "/review prompt first", later: ["desktop"], start: "goes on", asked: ["review/start first", "thread/queue/add second"], ends: [] },
    { first: "desktop", later: ["desktop"], start: "begins at that moment", asked: QUEUES, ends: [] },
    { first: "desktop", later: ["desktop"], start: "ends at that moment", asked: QUEUES, ends: [] },
    { first: "desktop", later: ["handoff"], start: "goes on", asked: ["turn/start first"], ends: [], refused: /already active/ },
    { first: "desktop", later: ["desktop", "desktop"], start: "fails", asked: ["turn/start first", "turn/start second", "thread/queue/add third"], ends: ["failed"] },
    { first: "desktop", later: ["desktop", "steer"], start: "is stopped", asked: [], ends: ["interrupted"], refused: /stopped before/ },
    { first: "desktop", later: ["desktop", "steer"], start: "loses its chat, which the person closes", asked: [], ends: ["interrupted"], refused: /was closed/ },
  ])("$text from $first, and a message from $later comes: the start $start", async ({ first, text = "first", later, start, asked, ends, refused }) => {
    mockState.codexResponseOverrides.set("initialize", { userAgent: "codex/0.177.4" });
    // A real Codex answers a shell command with nothing, and names its turn some seconds later.
    mockState.codexResponseOverrides.set("thread/shellCommand", {});
    const events: AgentChatEventEnvelope["event"][] = [];
    const { service } = createService({ onEvent: ({ event }: AgentChatEventEnvelope) => events.push(event) });
    const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
    const send = (from: string, text: string): Promise<unknown> => {
      const args = { sessionId, text, sentByUser: true };
      if (from === "steer") return service.steer({ ...args, dispatchMode: "inline" });
      if (from === "phone") return service.sendMessage(args, { routeActiveToSteer: true });
      return service.sendMessage(args, from === "handoff" ? { awaitDispatch: true } : undefined);
    };
    let starts = 0;
    if (start === "fails") {
      mockState.codexResponseOverrides.set("turn/start", () => ++starts === 1
        ? { error: { code: -32_000, message: "input rejected" } }
        : { turn: { id: `turn-${starts}`, status: "inProgress" } });
    }
    const gate = holdTurnsAtSignInGate();
    const opened = send(first, text);
    if (start !== "begins at that moment") await opened;
    if (start === "ends at that moment") {
      mockState.delayedCodexMethods.add("turn/start");
      gate.release();
      await vi.waitFor(() => expect(mockState.pendingCodexResponses).toHaveLength(1));
      mockState.flushCodexResponses();
    }
    const sent = Promise.allSettled(later.map((from, i) => send(from, ["second", "third"][i]!)));
    if (start === "goes on") mockState.delayedCodexMethods.add("thread/start");
    if (start === "is stopped") await service.interrupt({ sessionId });
    if (start.includes("closes")) await service.dispose({ sessionId });
    // The stopped start still waits for its sign-in here, and nobody waits with it.
    if (asked.length === 0) await sent;
    gate.release();
    if (start === "goes on") {
      await vi.waitFor(() => expect(mockState.pendingCodexResponses).toHaveLength(1));
      mockState.delayedCodexMethods.clear();
      mockState.flushCodexResponses();
    }
    if (text.startsWith("!")) {
      await vi.waitFor(() => expect(mockState.codexRequestPayloads.map(({ method }) => method)).toContain("thread/shellCommand"));
      mockState.emitCodexPayload({ jsonrpc: "2.0", method: "turn/started", params: { turn: { id: "shell-1", status: "inProgress" } } });
    }

    const texts = [text, ...later.map((_, i) => ["second", "third"][i])];
    for (const result of await sent) {
      if (refused) expect(result).toMatchObject({ status: "rejected", reason: { message: expect.stringMatching(refused) } });
      else expect(result.status).toBe("fulfilled");
    }
    await vi.waitFor(() => expect(mockState.codexRequestPayloads
      .filter(({ method }) => ["turn/start", "thread/shellCommand", "review/start", "turn/steer", "thread/queue/add"].includes(String(method)))
      .map(({ method, params }) => `${method} ${["first", "second", "third"].find((word) => JSON.stringify(params).includes(word))}`)).toEqual(asked));
    // A refused message never shows, so its sender still has it; no message shows twice or gets a card.
    expect(events.flatMap((event) => event.type === "user_message" ? [event.text] : [])).toEqual(refused ? [text] : texts);
    expect(events.flatMap((event) => event.type === "error" ? [event.message] : [])).toEqual(start === "fails" ? ["input rejected"] : []);
    expect(events.flatMap((event) => event.type === "done" ? [event.status] : [])).toEqual(ends);
    if (start.includes("closes")) expect((await service.getSessionSummary(sessionId))?.status).toBe("ended");
  });
});

// The phone or a second window began the turn, so this window does not know it
// runs and sends a plain message. Claude lost the words; Codex left them in the
// chat under an error, and never got them.
describe("a person's plain message into a running turn", () => {
  const never = () => new Promise<never>(() => {});
  it.each([
    {
      provider: "codex", model: "gpt-5.4",
      hold: () => mockState.codexResponseOverrides.set("initialize", { userAgent: "codex/0.177.4" }),
    },
    {
      provider: "claude", model: "claude-sonnet-5", modelId: "anthropic/claude-sonnet-5",
      hold: () => vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
        send: vi.fn(async () => undefined),
        stream: vi.fn(() => (async function* () { yield { type: "system", subtype: "init", session_id: "s", slash_commands: [] }; await never(); })()),
        close: vi.fn(), sessionId: "s", setPermissionMode: vi.fn(async () => undefined),
      } as never),
    },
    {
      provider: "copilot", model: "auto", modelId: "github-copilot/auto",
      hold: () => vi.mocked(acquireCopilotSdkConnection).mockImplementationOnce(async (...args: Parameters<typeof acquireCopilotSdkConnection>) => {
        const opened = await openCopilotPool(...args);
        vi.mocked(opened.pooled.send).mockImplementation(async () => "copilot-message");
        return opened;
      }),
    },
    {
      provider: "cursor", model: "auto", modelId: "cursor/auto",
      hold: () => { vi.stubEnv("CURSOR_API_KEY", "cursor-test-key"); mockState.cursorSendPromptGate = never(); },
    },
    { provider: "droid", model: "claude-opus-4-6", modelId: "droid/claude-opus-4-6", hold: () => { mockState.droidPromptGate = never(); } },
    {
      provider: "opencode", model: "", modelId: "opencode/openai/gpt-5.4",
      hold: () => {
        mockState.openCodeSessionCreateBarrier = vi.waitFor(() => {
          const { client, publish } = mockState.openCodeServer!;
          client.session.prompt.mockImplementation(async ({ sessionID }: { sessionID: string }) => {
            publish({ type: "session.execution.started", data: { sessionID } });
            return {};
          });
        });
      },
    },
    { provider: "grok", model: "grok-4.6", modelId: "xai/grok-4-6" },
  ])("$provider takes it once, in the queue", async ({ provider, model, modelId, hold }) => {
    hold?.();
    const acp = createMockAcpAgent();
    acp.on("session/new", respondWithSession("acp-session-1", {}));
    acp.on("session/set_config_option", () => ({ result: {} }));
    acp.on("session/prompt", never);
    const events: AgentChatEventEnvelope["event"][] = [];
    const { service } = createService({
      onEvent: ({ event }: AgentChatEventEnvelope) => events.push(event),
      acpSpawnOverride: () => acp.child,
      acpSessionPool: createAcpSessionPool(),
    });
    const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider, model, modelId } as never);
    await service.sendMessage({ sessionId, text: "first" }, { awaitDispatch: true });

    await expect(service.sendMessage({ sessionId, text: "second", sentByUser: true, clientSendId: "send-2" }))
      .resolves.toMatchObject({ queued: true });
    // The window knows its message by the id, so it does not draw it twice.
    expect(events.flatMap((event) => event.type === "user_message" ? [[event.text, event.deliveryState, event.clientSendId]] : []))
      .toEqual([["first", undefined, undefined], ["second", "queued", "send-2"]]);
    expect(events.filter(({ type }) => type === "error" || type === "done")).toEqual([]);
    service.forceDisposeAll();
  });
});

// Mac Studio, 2026-12-23: after a Stop in the first second, the agent still
// answered the stopped message, or the next message got no answer.
describe("a Stop, and the next message at once", () => {
  const stopChat = async (agent: { provider: "claude" | "codex" | "opencode"; model: string; modelId?: string }) => {
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const { id: sessionId } = await service.createSession({ laneId: "lane-1", ...agent });
    const written = <T extends AgentChatEventEnvelope["event"]["type"]>(type: T) => events
      .flatMap(({ event }) => event.type === type ? [event as Extract<AgentChatEventEnvelope["event"], { type: T }>] : []);
    return { service, sessionId, written, ends: () => written("done").map((event) => event.status) };
  };

  it.each([
    { moment: "before the thread exists", text: "first", waitsIn: "thread/start" },
    { moment: "while it takes the message", text: "first", waitsIn: "turn/start", stops: "turn-1" },
    { moment: "with a shell command that waits for the skill list", text: "!first", waitsIn: "skills/list" },
    { moment: "while it takes a shell command", text: "!first", waitsIn: "thread/shellCommand", stops: "shell-1" },
    { moment: "while it takes a review", text: "/review prompt first", waitsIn: "review/start", stops: "turn-1" },
    { moment: "in a turn that it ends a moment after it accepts the interrupt", text: "first", stops: "turn-1" },
  ])("Codex, stopped $moment: only the next message is answered", async ({ text, waitsIn, stops }) => {
    mockState.codexResponseOverrides.set("initialize", { userAgent: "codex/0.177.4" });
    const { service, sessionId, written, ends } = await stopChat({ provider: "codex", model: "gpt-5.4" });
    if (waitsIn === "skills/list") {
      // An earlier chat saw a skill, so this one waits for its own Codex to list it.
      mockState.codexResponseOverrides.set("skills/list", { skills: [{ name: "one-skill" }] });
      const earlier = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      await service.sendMessage({ sessionId: earlier.id, text: "earlier" }, { awaitDispatch: true });
      mockState.codexRequestPayloads.length = 0;
    }
    const asked = () => mockState.codexRequestPayloads
      .filter((payload) => ["turn/start", "review/start", "thread/shellCommand"].includes(String(payload.method)))
      .map((payload) => `${payload.method} ${JSON.stringify(payload.params).includes("second") ? "second" : "first"}`);
    const order: string[] = [];
    mockState.codexResponseOverrides.set("turn/interrupt", (payload) => {
      const { turnId } = payload.params as { turnId: string };
      setTimeout(() => {
        order.push(`${turnId} ended after ${asked().length} request`);
        mockState.emitCodexPayload({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: turnId, status: "interrupted" } } });
      }, 20);
      return {};
    });
    // A real Codex answers a shell command with nothing, and names its turn right after.
    mockState.codexResponseOverrides.set("thread/shellCommand", {});
    if (waitsIn) mockState.delayedCodexMethods.add(waitsIn);
    await service.sendMessage({ sessionId, text }, { awaitDispatch: !waitsIn });
    // Codex is asked for its skills twice: as it starts, and for this message once the thread exists.
    if (waitsIn) await vi.waitFor(() => expect(mockState.pendingCodexResponses).toHaveLength(waitsIn === "skills/list" ? 2 : 1));
    const stopping = service.interrupt({ sessionId });
    const next = service.sendMessage({ sessionId, text: "second" }, { awaitDispatch: true });
    await stopping;
    mockState.delayedCodexMethods.clear();
    mockState.flushCodexResponses();
    if (stops === "shell-1") {
      setTimeout(() => mockState.emitCodexPayload({ jsonrpc: "2.0", method: "turn/started", params: { turn: { id: stops, status: "inProgress" } } }), 5);
    }
    await next;

    expect(asked()).toEqual([...(stops ? [`${waitsIn ?? "turn/start"} first`] : []), "turn/start second"]);
    // The stopped turn has ended before the next one starts, on the same thread.
    expect(order).toEqual(stops ? [`${stops} ended after 1 request`] : []);
    expect(mockState.codexRequestPayloads.filter((payload) => payload.method === "thread/start")).toHaveLength(1);
    expect(ends()).toEqual(["interrupted"]);
    expect(written("error")).toEqual([]);
  });

  it.each([
    { codex: "never ends the turn", sender: "message", waitMs: 10_000, end: "interrupted" },
    { codex: "never ends the turn", sender: "automation", waitMs: 10_000, end: "interrupted" },
    { codex: "never names the turn of a shell command", sender: "message", waitMs: 10_000, end: "interrupted" },
    { codex: "goes", sender: "message", waitMs: 0, end: "failed" },
  ])("Codex accepts the Stop and $codex: the next $sender is answered after $waitMs ms", async ({ codex, sender, waitMs, end }) => {
    const { service, sessionId, written, ends } = await stopChat({ provider: "codex", model: "gpt-5.4" });
    const shell = codex === "never names the turn of a shell command";
    const started = () => mockState.codexRequestPayloads.filter((payload) => ["turn/start", "thread/shellCommand"].includes(String(payload.method)));
    mockState.codexResponseOverrides.set("turn/interrupt", {});
    if (shell) {
      mockState.codexResponseOverrides.set("initialize", { userAgent: "codex/0.177.4" });
      mockState.codexResponseOverrides.set("thread/shellCommand", {});
    }
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    try {
      await service.sendMessage({ sessionId, text: shell ? "!first" : "first" }, { awaitDispatch: !shell });
      await vi.advanceTimersByTimeAsync(100);
      expect(started()).toHaveLength(1);
      const process = vi.mocked(spawn).mock.results.at(-1)!.value as { on: ReturnType<typeof vi.fn> };
      await service.interrupt({ sessionId });
      const next = sender === "message"
        ? service.sendMessage({ sessionId, text: "second" }, { awaitDispatch: true })
        : new Promise<void>((resolve, reject) => {
          service.runSessionTurn({ sessionId, text: "second", onDispatched: resolve }).catch(reject);
        });
      if (codex === "goes") {
        for (const [event, listener] of process.on.mock.calls) if (event === "exit") listener(1, null);
      } else {
        await vi.advanceTimersByTimeAsync(waitMs - 100);
        expect(started()).toHaveLength(1);
      }
      await vi.advanceTimersByTimeAsync(200);
      await next;
    } finally {
      vi.useRealTimers();
    }
    expect(started().map((payload) => JSON.stringify(payload.params).includes("second"))).toEqual([false, true]);
    mockState.emitCodexPayload({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: shell ? "turn-1" : "turn-2", status: "completed" } } });
    await vi.waitFor(() => expect(ends()).toEqual([end, "completed"]));
    expect(written("error").map((event) => event.message)).toEqual(codex === "goes" ? [expect.stringContaining("exited")] : []);
  });

  it.each([
    { from: "an automation", ended: "chat" },
    { from: "another agent", ended: "chat" },
    { from: "the composer", ended: "lane" },
  ])("a message from $from that waits for a Stop does not open its chat when the $ended goes meanwhile", async ({ from, ended }) => {
    const { service, sessionId } = await stopChat({ provider: "codex", model: "gpt-5.4" });
    mockState.codexResponseOverrides.set("turn/interrupt", {});
    await service.sendMessage({ sessionId, text: "first" }, { awaitDispatch: true });
    await service.interrupt({ sessionId });
    const message = { sessionId, text: "second" };
    const refusal = (from === "an automation" ? service.runSessionTurn(message)
      : from === "another agent" ? service.messageSession(message) : service.steer(message)).then(() => "taken", (error: Error) => error.message);
    // The stopped turn ends while Codex still files the thread away, so the wait ends before the close does.
    mockState.delayedCodexMethods.add("thread/archive");
    const closing = ended === "chat" ? service.dispose({ sessionId }) : service.disposeForLane("lane-1", { deleting: true });
    await vi.waitFor(() => expect(mockState.pendingCodexResponses).toHaveLength(1));
    mockState.emitCodexPayload({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: "turn-1", status: "interrupted" } } });
    expect(await refusal).toMatch(/was closed/);
    mockState.flushCodexResponses();
    await closing;
    expect(mockState.codexRequestPayloads.filter((payload) => payload.method === "turn/start")).toHaveLength(1);
    expect((await service.getSessionSummary(sessionId))?.status).toBe("ended");
  });

  it.each([
    { provider: "claude", model: "claude-sonnet-5", modelId: "anthropic/claude-sonnet-5" },
    { provider: "opencode", model: "", modelId: "opencode/anthropic/claude-sonnet-5" },
  ] as const)("$provider, stopped while a cloud computer fetches its sign-in: only the next message runs", async (agent) => {
    const { service, sessionId, written, ends } = await stopChat(agent);
    const gate = holdTurnsAtSignInGate();
    await service.sendMessage({ sessionId, text: "first" });
    await service.interrupt({ sessionId });
    gate.release();
    await vi.waitFor(() => expect(ends()).toEqual(["interrupted"]));
    await service.sendMessage({ sessionId, text: "second" });
    await vi.waitFor(() => expect(ends()).toEqual(["interrupted", "completed"]));
    expect(written("user_message").map((event) => event.text)).toEqual(["first", "second"]);
    expect(written("status").filter((event) => event.turnStatus === "started")).toHaveLength(1);
  });

  /** A Claude chat whose stream the test writes, stopped after it said "one. " and before Claude sent the rest. */
  const stoppedClaude = async (options: { steer?: boolean } = {}) => {
    const queue: object[] = [];
    let wake = () => {};
    const emit = (...messages: object[]) => { queue.push(...messages); wake(); };
    let streams = 0;
    const send = vi.fn(async (_message: string | { uuid?: string }) => undefined);
    vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
      send,
      stream: vi.fn(() => (async function* () {
        streams += 1;
        yield { type: "system", subtype: "init", session_id: "sdk-stop", slash_commands: [] };
        while (streams > 1) {
          while (queue.length) yield queue.shift();
          await new Promise<void>((resolve) => { wake = resolve; });
        }
      })()),
      close: vi.fn(),
      interrupt: vi.fn(async () => ({ still_queued: [] })),
      sessionId: "sdk-stop",
      setPermissionMode: vi.fn().mockResolvedValue(undefined),
    } as never);
    const chat = await stopChat({ provider: "claude", model: "claude-sonnet-5", modelId: "anthropic/claude-sonnet-5" });
    const { service, sessionId, written } = chat;
    const idOf = (text: string) => written("user_message").find((event) => event.text === text)?.messageId;
    const says = (text: string, owner?: string) => ({
      type: "stream_event", ...(owner ? { user_message_uuid: owner } : {}),
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    });
    const ended = (owner?: string, how: "whole" | "steered" | "stopped" = "whole") => ({
      type: "result", ...(owner ? { user_message_uuid: owner } : {}), usage: { input_tokens: 1, output_tokens: 1 },
      ...(how === "stopped" ? { subtype: "error_during_execution", is_error: true, errors: [] } : { subtype: "success", is_error: false }),
      ...(how === "whole" ? {} : { terminal_reason: "aborted_streaming" }),
    });
    const shown = () => written("text").map((event) => event.text).join("");
    await service.sendMessage({ sessionId, text: "first" }, { awaitDispatch: true });
    emit(says("one. ", idOf("first")));
    await vi.waitFor(() => expect(shown()).toBe("one. "));
    // A steer that interrupts ends the first message; Claude then works on, and names, the steer.
    let stopped = idOf("first");
    if (options.steer) {
      await service.steer({ sessionId, text: "steer", dispatchMode: "interrupt" });
      emit(ended(stopped, "steered"));
      stopped = send.mock.calls.flatMap(([message]) => typeof message === "string" ? [] : [message.uuid]).at(-1);
      emit(says("steered. ", stopped));
      await vi.waitFor(() => expect(shown()).toBe("one. steered. "));
    }
    // The stopped turn still waits for Claude's next message when the new one starts.
    await service.interrupt({ sessionId });
    await service.sendMessage({ sessionId, text: "second" }, { awaitDispatch: true });
    return { ...chat, emit, says, ended, shown, send, first: stopped, second: idOf("second") };
  };
  const interruptedNote = { type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } };

  // Each order is one that a real Claude 2.1 sent (recorded 2026-12-23), or an older Claude that names nothing.
  it.each([
    "comes late", "comes late and names a steer", "never comes", "comes without a name", "never comes, and the new turn's result names a steer",
  ])("Claude: the next answer is whole when the stopped message's result %s", async (result) => {
    const { service, sessionId, written, ends, emit, says, ended, shown, first, second } = await stoppedClaude({ steer: result.endsWith("names a steer") && result.startsWith("comes") });
    if (result.startsWith("comes late")) emit(says("one, again", first), says("more of one"), ended(first, "stopped"), { type: "command_lifecycle", state: "started", command_uuid: second });
    else emit(interruptedNote);
    if (result === "comes without a name") emit(says("two"), says(" and more"), ended());
    else if (result.startsWith("never comes, ")) emit(says("two"), says(" and more"), ended("a-steer-that-joined-the-turn"));
    else emit(says("two"), says(" and more", second), ended(second));

    await vi.waitFor(() => expect(ends()).toEqual(["interrupted", "completed"]));
    expect(shown().replace("steered. ", "")).toBe("one. two and more");
    expect(written("error")).toEqual([]);
    expect((await service.getSessionSummary(sessionId))?.status).toBe("idle");
  });

  // Recorded the same day: the steer's answer starts within a second of the result it interrupted, and then Claude thinks.
  it("Claude: a steer that interrupts the new message is answered whole", async () => {
    const { service, sessionId, ends, emit, says, ended, shown, second, send } = await stoppedClaude();
    vi.useFakeTimers();
    try {
      emit(interruptedNote, { type: "command_lifecycle", state: "started", command_uuid: second });
      await service.steer({ sessionId, text: "steer", dispatchMode: "interrupt" });
      const steer = send.mock.calls.flatMap(([message]) => typeof message === "string" ? [] : [message.uuid]).at(-1);
      emit(ended(second, "stopped"), { type: "command_lifecycle", state: "started", command_uuid: steer });
      await vi.advanceTimersByTimeAsync(900);
      const message = { id: "msg-steer", role: "assistant", content: [{ type: "text", text: "steered and more" }] };
      emit({ type: "stream_event", user_message_uuid: steer, event: { type: "message_start", message: { id: message.id } } });
      await vi.advanceTimersByTimeAsync(3_000);
      emit(says("steered", steer), says(" and more", steer), { type: "assistant", user_message_uuid: steer, message }, ended(steer));
      await vi.advanceTimersByTimeAsync(2_000);
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(ends()).toEqual(["interrupted", "completed"]));
    expect(shown()).toBe("one. steered and more");
    expect((await service.getSessionSummary(sessionId))?.status).toBe("idle");
  });

  it("Claude: text with no name shows after 10 s, and a late result still ends nothing", async () => {
    const { ends, emit, says, ended, shown, first, second } = await stoppedClaude();
    vi.useFakeTimers();
    try {
      emit(interruptedNote, says("two"));
      await vi.advanceTimersByTimeAsync(9_000);
      expect(shown()).toBe("one. ");
      await vi.advanceTimersByTimeAsync(1_500);
      expect(shown()).toBe("one. two");
      emit(ended(first, "stopped"), says(" and more"), ended(second));
      await vi.advanceTimersByTimeAsync(2_000);
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(ends()).toEqual(["interrupted", "completed"]));
    expect(shown()).toBe("one. two and more");
  });
});
