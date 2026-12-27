import { createDefaultLeadConfig } from "../../../shared/lead";
import type { AgentChatEventEnvelope } from "./agentChatService.testHarness";
import {
  claudeSdkCreateSessionCompat,
  claudeSdkResumeSessionCompat,
  createClaudeStreamFixture,
  createService,
  detectAllAuth,
  flushAllQueuedTranscriptWrites,
  fs,
  installClaudeResponseFixture,
  installRealTranscriptParser,
  mockState,
  path,
  readPersistedChatState,
  renameSession,
  tmpRoot,
  waitFor,
  waitForEvent,
  waitForSessionTitle,
} from "./agentChatService.testHarness";
import { COMPACT_REPLAY_HEADER, MISSED_TURNS_REPLAY_HEADER } from "./crossProviderReplayFork";
import { describe, expect, it, vi } from "vitest";

function installAutoTitleAuth(): void {
  // Auto-titling is skipped outright when no model is reachable.
  vi.mocked(detectAllAuth).mockResolvedValue([
    { type: "cli-subscription" as any, cli: "codex", authenticated: true, path: "/usr/bin/codex", verified: true },
    { type: "cli-subscription" as any, cli: "claude", authenticated: true, path: "/usr/bin/claude", verified: true },
  ] as never);
}

function installAutoTitleClaudeStream(): void {
  let streamCall = 0;
  vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
    send: vi.fn().mockResolvedValue(undefined),
    stream: vi.fn(() => (async function* () {
      streamCall += 1;
      if (streamCall === 1) {
        yield { type: "system", subtype: "init", session_id: "sdk-session-1", slash_commands: [] };
        yield { type: "result", usage: { input_tokens: 1, output_tokens: 1 } };
        return;
      }
      yield {
        type: "assistant",
        message: { content: [{ type: "text", text: "Done" }], usage: { input_tokens: 1, output_tokens: 1 } },
      };
      yield { type: "result", usage: { input_tokens: 1, output_tokens: 1 } };
    })()),
    close: vi.fn(),
    sessionId: "sdk-session-1",
    setPermissionMode: vi.fn().mockResolvedValue(undefined),
  } as any);
}

describe("createAgentChatService", () => {
  // --------------------------------------------------------------------------
  // getSlashCommands
  // --------------------------------------------------------------------------

  describe("getSlashCommands", () => {

    it("does not let a filesystem /login command replace provider auth guidance", async () => {
      const commandsDir = path.join(tmpRoot, ".claude", "commands");
      fs.mkdirSync(commandsDir, { recursive: true });
      fs.writeFileSync(path.join(commandsDir, "login.md"), [
        "---",
        "description: Project login override",
        "---",
        "",
        "This should not replace ADE's login command.",
        "",
      ].join("\n"));

      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "sonnet",
      });

      const commands = await service.getSlashCommands({ sessionId: session.id });
      const loginCmd = commands.find((c: any) => c.name === "/login");
      expect(loginCmd).toBeUndefined();
    });

  });

  it("sends Claude provider slash commands as the raw SDK prompt", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    let streamCall = 0;
    const stream = vi.fn(() => (async function* () {
      streamCall += 1;
      if (streamCall === 1) {
        yield {
          type: "system",
          subtype: "init",
          session_id: "sdk-session-slash-command",
          slash_commands: ["/automate"],
        };
        yield {
          type: "result",
          usage: { input_tokens: 1, output_tokens: 1 },
        };
        return;
      }
      yield {
        type: "result",
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    })());

    vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
      send,
      stream,
      close: vi.fn(),
      sessionId: "sdk-session-slash-command",
      setPermissionMode: vi.fn().mockResolvedValue(undefined),
    } as any);

    const { service } = createService();
    const session = await service.createSession({
      laneId: "lane-1",
      provider: "claude",
      model: "claude-sonnet-5",
      modelId: "anthropic/claude-sonnet-5",
    });

    await service.sendMessage({
      sessionId: session.id,
      text: "/automate chat slash commands",
    });

    await vi.waitFor(() => {
      expect(send).toHaveBeenLastCalledWith("/automate chat slash commands");
    });
  });

  it("does not forward Claude /login into the Agent SDK", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
      send,
      stream: vi.fn(() => (async function* () {
        yield {
          type: "system",
          subtype: "init",
          session_id: "sdk-session-login-command",
          slash_commands: ["/login"],
        };
      })()),
      close: vi.fn(),
      sessionId: "sdk-session-login-command",
      setPermissionMode: vi.fn().mockResolvedValue(undefined),
    } as any);

    const { service } = createService();
    const session = await service.createSession({
      laneId: "lane-1",
      provider: "claude",
      model: "claude-sonnet-5",
      modelId: "anthropic/claude-sonnet-5",
    });

    await expect(service.sendMessage({
      sessionId: session.id,
      text: "/login",
    })).rejects.toThrow("/login is not an SDK-dispatchable command");
    expect(send).not.toHaveBeenCalledWith("/login");
  });

  it("keeps built-in Codex slash commands routed to the app server", async () => {
    const promptsDir = path.join(tmpRoot, ".codex", "prompts");
    fs.mkdirSync(promptsDir, { recursive: true });
    fs.writeFileSync(path.join(promptsDir, "review.md"), "This project prompt must not replace built-in review.");
    vi.mocked(detectAllAuth).mockResolvedValue([
      { type: "cli-subscription", cli: "claude", authenticated: true },
    ] as any);

    const { service, aiIntegrationService } = createService();
    const session = await service.createSession({
      laneId: "lane-1",
      provider: "codex",
      model: "gpt-5.4",
    });

    await service.sendMessage({
      sessionId: session.id,
      text: "/review",
    }, { awaitDispatch: true });

    await vi.waitFor(() => {
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "review/start")).toBe(true);
    });
    expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(false);
    expect(aiIntegrationService.summarizeTerminal).not.toHaveBeenCalled();
  });

  describe("leading-slash prompts on OpenCode", () => {
    // OpenCode fails the whole turn with "Command not found: <name>" for a
    // name it does not list, so only its own commands may reach its command
    // endpoint. ADE's skills arrive expanded; any other `/word` is text.
    it.each([
      {
        label: "expands an ADE project skill",
        text: "/ship resume for lane x",
        prompt: "Ship the lane.\n\nTask: resume for lane x",
      },
      {
        label: "sends an unknown name as the user's text",
        text: "/nonexistentcmd hello",
        prompt: "/nonexistentcmd hello",
      },
      {
        label: "runs a command OpenCode lists",
        text: "/init the repo",
        command: { name: "init", text: "the repo" },
      },
      {
        // The chat's first turn: nothing has listed OpenCode's commands yet.
        label: "runs OpenCode's own command over a same-named ADE skill on the first turn",
        text: "/ship resume for lane x",
        openCodeCommands: ["init", "ship"],
        command: { name: "ship", text: "resume for lane x" },
      },
      {
        // OpenCode's own composer attaches a skill to the prompt; DAEX does
        // the same for a skill the server lists, over its own expansion.
        label: "attaches a skill OpenCode lists to the prompt",
        text: "/ship resume for lane x",
        prompt: "/ship resume for lane x",
        openCodeSkills: [{ id: "skill_ship", name: "ship" }],
        skills: [{ id: "skill_ship" }],
      },
    ])("$label", async ({ text, prompt, command, openCodeCommands, openCodeSkills, skills }) => {
      const skillDir = path.join(tmpRoot, ".claude", "skills", "ship");
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(path.join(skillDir, "SKILL.md"), [
        "---",
        "name: ship",
        "description: Ship the lane",
        "---",
        "",
        "Ship the lane.",
        "",
        "Task: $ARGUMENTS",
        "",
      ].join("\n"));
      mockState.openCodeCommands = openCodeCommands ?? ["init"];
      mockState.openCodeSkills = openCodeSkills ?? [];

      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "opencode",
        model: "",
        modelId: "opencode/openai/gpt-5.4",
      });
      await service.sendMessage({ sessionId: session.id, text }, { awaitDispatch: true });

      await vi.waitFor(() => {
        expect(events.some((entry) => entry.event.type === "done")).toBe(true);
      });
      expect(events.filter((entry) => entry.event.type === "error")).toEqual([]);
      if (command) {
        expect(mockState.openCodeCommandCalls).toEqual([expect.objectContaining(command)]);
        expect(mockState.openCodePromptCalls).toEqual([]);
      } else {
        expect(mockState.openCodeCommandCalls).toEqual([]);
        expect(mockState.openCodePromptCalls).toEqual([expect.objectContaining({ text: prompt })]);
        expect((mockState.openCodePromptCalls[0] as { skills?: unknown }).skills).toEqual(skills);
      }
    });

    // An OpenCode server older than `skill.list`: its commands are kept, so
    // each `/` open does not ask (and warn) again until the list changes.
    // A list read that an update overtook is old: it must not become the
    // command names a later send routes by when the send's own read fails.
    it("does not route a send by a command list an update made stale while it was read", async () => {
      const skillDir = path.join(tmpRoot, ".claude", "skills", "ship");
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(path.join(skillDir, "SKILL.md"), ["---", "name: ship", "description: Ship the lane", "---", "", "Ship the lane.", "", "Task: $ARGUMENTS", ""].join("\n"));
      mockState.openCodeCommands = ["init"];
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "opencode",
        model: "",
        modelId: "opencode/openai/gpt-5.4",
      });
      await service.sendMessage({ sessionId: session.id, text: "hello" }, { awaitDispatch: true });
      await vi.waitFor(() => {
        expect(events.some((entry) => entry.event.type === "done")).toBe(true);
      });
      const { client, publish } = mockState.openCodeServer!;

      // The `/` menu's read is in flight when OpenCode drops `/ship`.
      let answerStaleList!: () => void;
      client.command.list.mockImplementationOnce(() => new Promise((resolve) => {
        answerStaleList = () => resolve({ data: [{ name: "init" }, { name: "ship" }] });
      }));
      const menuRead = service.getSlashCommands({ sessionId: session.id });
      await vi.waitFor(() => expect(answerStaleList).toBeTypeOf("function"));
      publish({ type: "command.updated", location: { directory: tmpRoot }, data: {} });
      // The event stream is a microtask chain; one macrotask turn drains it.
      await new Promise((resolve) => setImmediate(resolve));
      answerStaleList();
      await menuRead;

      // The send's own list read fails, so the last good names decide.
      client.command.list.mockRejectedValueOnce(new Error("list failed"));
      const before = events.filter((entry) => entry.event.type === "done").length;
      await service.sendMessage({ sessionId: session.id, text: "/ship resume" }, { awaitDispatch: true });
      await vi.waitFor(() => {
        expect(events.filter((entry) => entry.event.type === "done").length).toBeGreaterThan(before);
      });

      expect(mockState.openCodeCommandCalls).toEqual([]);
      expect(mockState.openCodePromptCalls.at(-1)).toEqual(expect.objectContaining({ text: "Ship the lane.\n\nTask: resume" }));
    });

    it("redacts secrets in a failed turn's log and never logs the user prompt", async () => {
      // Low-entropy and built at runtime: a real-looking key literal would trip
      // the repo's gitleaks secret-scan, and `redactSecrets` still strips it.
      const secret = "z".repeat(40);
      mockState.openCodePromptError = new Error(`Command not found: ship — Bearer ${secret} rejected`);
      const events: AgentChatEventEnvelope[] = [];
      const { service, logger } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "opencode",
        model: "",
        modelId: "opencode/openai/gpt-5.4",
      });
      await service.sendMessage({ sessionId: session.id, text: "PROMPTMARKER please ship it" }, { awaitDispatch: true });

      await vi.waitFor(() => {
        expect(events.some((entry) => entry.event.type === "error")).toBe(true);
      });
      const logCall = logger.warn.mock.calls.find(([event]) => event === "agent_chat.turn_error");
      const logged = logCall?.[1] as { message?: string } | undefined;
      expect(logged?.message, "the failed turn is logged").toBeTruthy();
      expect(logged?.message).not.toContain(secret);
      expect(logged?.message).not.toContain("PROMPTMARKER");
      expect(logged?.message?.length).toBeLessThanOrEqual(300);
    });
  });

  describe("Codex 0.149 app-server composer commands", () => {
    const pin149 = () => {
      mockState.codexResponseOverrides.set("initialize", { userAgent: "codex/0.149.1" });
    };

    const setupQueuedCodexTurn = async () => {
      pin149();
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
      });
      await service.sendMessage({
        sessionId: session.id,
        text: "Keep this turn active.",
      }, { awaitDispatch: true });
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "item/started",
        params: { turnId: "turn-1", item: { id: "compact-1", type: "contextCompaction" } },
      });
      return { service, session, events };
    };

    it("sends ! and /shell drafts through thread/shellCommand", async () => {
      pin149();
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "!git status --short",
      }, { awaitDispatch: true });

      await vi.waitFor(() => {
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/shellCommand")).toBe(true);
      });
      const shell = mockState.codexRequestPayloads.find((payload) => payload.method === "thread/shellCommand");
      expect(shell?.params).toEqual(expect.objectContaining({
        command: "git status --short",
      }));
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(false);
    });

    it("adopts the thread/shellCommand turn so the composer can settle", async () => {
      pin149();
      mockState.codexResponseOverrides.set("thread/shellCommand", { turn: { id: "shell-turn-1" } });
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "!pwd",
      }, { awaitDispatch: true });
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { turn: { id: "shell-turn-1", status: "completed" } },
      });
      await vi.waitFor(() => {
        expect(events.some((event) =>
          event.event.type === "done"
          && event.event.turnId === "shell-turn-1",
        )).toBe(true);
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "Continue after the shell command.",
      }, { awaitDispatch: true });
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(true);
    });

    it.each([
      ["names its turn after 5 s", "shell-1"],
      ["never names its turn", null],
    ])("settles an idle user shell when Codex answers with no turn id and %s", async (_how, shellTurnId) => {
      pin149();
      mockState.codexResponseOverrides.set("thread/shellCommand", {});
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      const ends = () => events.flatMap(({ event }) => event.type === "done" ? [event.turnId] : []);
      const notify = (method: string, turn: object) => mockState.emitCodexPayload({ jsonrpc: "2.0", method, params: { turn } });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      try {
        await service.sendMessage({ sessionId, text: "!pwd" });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(ends()).toEqual([]);
        if (shellTurnId) {
          notify("turn/started", { id: shellTurnId, status: "inProgress" });
          await vi.advanceTimersByTimeAsync(100);
          notify("turn/completed", { id: shellTurnId, status: "completed" });
        }
        await vi.advanceTimersByTimeAsync(26_000);
      } finally {
        vi.useRealTimers();
      }
      expect(ends()).toEqual([shellTurnId ?? expect.any(String)]);
      // With no turn there is no output either: the chat says so, and does not only show the command as done.
      expect(events.filter(({ event }) => event.type === "system_notice")).toHaveLength(shellTurnId ? 0 : 1);
      await service.sendMessage({ sessionId, text: "Continue after the shell command." }, { awaitDispatch: true });
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(true);
    });

    it("does not reset memory until /memory-reset confirm", async () => {
      pin149();
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "/memory-reset",
      }, { awaitDispatch: true });

      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "memory/reset")).toBe(false);
      expect(events.some((event) =>
        event.event.type === "system_notice"
        && String(event.event.message).includes("/memory-reset confirm"),
      )).toBe(true);

      await service.sendMessage({
        sessionId: session.id,
        text: "/memory-reset confirm",
      }, { awaitDispatch: true });

      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "memory/reset")).toBe(true);
    });

    it("queues a follow-up during compaction instead of steering", async () => {
      pin149();
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
      });
      await service.sendMessage({
        sessionId: session.id,
        text: "Keep this turn active.",
      }, { awaitDispatch: true });
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "item/started",
        params: {
          turnId: "turn-1",
          item: { id: "compact-1", type: "contextCompaction" },
        },
      });

      const queued = await service.steer({
        sessionId: session.id,
        text: "are u still alive",
      });
      expect(queued.queued).toBe(true);
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/queue/add")).toBe(true);
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/steer")).toBe(false);

      const coalesced = await service.steer({
        sessionId: session.id,
        text: "are u still alive",
      });
      expect(coalesced.queued).toBe(true);
      expect(events.some((event) =>
        event.event.type === "system_notice"
        && event.event.message === "Duplicate check-in ignored.",
      )).toBe(true);
    });

    it("sends the messages an automatic compaction staged into the turn once it ends, in queue order", async () => {
      // Codex refuses turn/steer while it compacts, so a message meant for the
      // running turn (a child's report, another agent's note) went on Codex's
      // queue and waited for the whole turn to end. A CTO never queues, so its
      // reports read "Queued" for as long as that turn ran.
      const { service, session, events } = await setupQueuedCodexTurn();
      const { steerId: firstId } = await service.steer({ sessionId: session.id, text: "first report", dispatchMode: "inline" });
      const { steerId: afterTurnId } = await service.steer({ sessionId: session.id, text: "after the turn" });
      const image = { path: path.join(tmpRoot, "queued.png"), type: "image" as const };
      fs.writeFileSync(image.path, "synthetic image");
      const { steerId: secondId } = await service.steer({ sessionId: session.id, text: "second report", attachments: [image], dispatchMode: "inline" });
      const secondInput = mockState.codexRequestPayloads.filter((p) => p.method === "thread/queue/add").at(-1)?.params as { input: unknown[] };
      // The person moved the second report to the top of the queue.
      mockState.codexResponseOverrides.set("thread/queue/list", {
        data: [
          { id: "sub-second", clientUserMessageId: secondId, input: secondInput.input },
          { id: "sub-after", clientUserMessageId: afterTurnId, input: [{ type: "text", text: "after the turn" }] },
          { id: "sub-first", clientUserMessageId: firstId, input: [{ type: "text", text: "first report" }] },
        ],
        nextCursor: null,
      });
      const steers = () => mockState.codexRequestPayloads.filter((payload) => payload.method === "turn/steer");
      expect(steers()).toHaveLength(0);

      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "item/completed",
        params: { turnId: "turn-1", item: { id: "compact-1", type: "contextCompaction" } },
      });

      await vi.waitFor(() => {
        expect(steers().map((payload) => (payload.params as { clientUserMessageId?: string }).clientUserMessageId))
          .toEqual([secondId, firstId]);
      });
      const deleted = mockState.codexRequestPayloads
        .filter((payload) => payload.method === "thread/queue/delete")
        .map((payload) => (payload.params as { queuedSubmissionId?: string }).queuedSubmissionId);
      // "Send after turn" keeps its place on Codex's queue.
      expect(deleted).toEqual(["sub-second", "sub-first"]);
      const state = (steerId: string) => events.findLast(({ event }) => event.type === "user_message" && event.steerId === steerId)?.event;
      // An unrelated receipt with the same words cannot claim the first message.
      const receipt = (id: string, clientId: string | undefined, content: unknown[]) => mockState.emitCodexPayload({
        method: "item/started", params: { turnId: "turn-1", item: { id, type: "userMessage", clientId, content } },
      });
      receipt("other", "foreign", [{ type: "text", text: "first report" }]);
      receipt("image", undefined, secondInput.input);
      await vi.waitFor(() => expect(state(secondId)).toMatchObject({ deliveryState: "processed", attachments: [image], turnId: "turn-1" }));
      expect(state(firstId)).toMatchObject({ deliveryState: "accepted" });
      receipt("first", firstId, []);
      mockState.emitCodexPayload({ method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } } });
      await vi.waitFor(() => expect(state(firstId)).toMatchObject({ deliveryState: "processed", turnId: "turn-1" }));
      expect(events.some(({ event }) => event.type === "user_message" && event.deliveryState === "unprocessed")).toBe(false);
      expect(steers()).toHaveLength(2);
    });

    it("keeps same-text steers separate when receipts precede the RPC answer or follow turn end", async () => {
      installRealTranscriptParser();
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({ onEvent: (e: AgentChatEventEnvelope) => events.push(e) });
      const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.5" });
      await service.setSessionLead({ sessionId, lead: createDefaultLeadConfig({ seed: sessionId }) });
      const wake = { sessionId, text: "Crew update", metadata: { agentRelay: { fromSessionId: "crew" } } };
      await service.sendMessage(wake, { awaitDispatch: true });
      expect(service.markLeadTurnSilent({ sessionId }).silent).toBe(true);
      const send = () => service.steer({ sessionId, text: "Same", dispatchMode: "inline" });
      const { steerId } = await send();
      expect(service.markLeadTurnSilent({ sessionId }).silent).toBe(false);
      const ack = (clientId: string) => mockState.emitCodexPayload({
        method: "item/completed", params: { turnId: "turn-1", item: { id: clientId, type: "userMessage", clientId } },
      });
      mockState.codexResponseOverrides.set("turn/steer", ({ params }) => {
        ack((params as { clientUserMessageId: string }).clientUserMessageId);
        return {};
      });
      const second = await send();
      const state = (id: string) => events.findLast(({ event }) => event.type === "user_message" && event.steerId === id)?.event;
      mockState.emitCodexPayload({ method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } } });
      await vi.waitFor(() => expect(state(steerId)).toMatchObject({ deliveryState: "unconfirmed" }));
      expect(state(second.steerId)).toMatchObject({ deliveryState: "processed" });
      await expect(service.resolveUnprocessedMessage({ sessionId, steerId, action: "run_next" })).rejects.toThrow(/no longer/);
      await service.sendMessage(wake, { awaitDispatch: true });
      expect(service.markLeadTurnSilent({ sessionId }).silent).toBe(true);
      ack(steerId);
      await vi.waitFor(() => expect(state(steerId)).toMatchObject({ deliveryState: "processed" }));
      mockState.emitCodexPayload({ method: "turn/completed", params: { turn: { id: "turn-2", status: "completed" } } });
      await vi.waitFor(() => expect(events.findLast(({ event }) => event.type === "done")?.event).toMatchObject({ turnId: "turn-2", quiet: true }));
      expect(mockState.codexRequestPayloads.filter((p) => p.method === "turn/start")).toHaveLength(2);
    });

    it.each([true, false])("consumes both frames of the queue opening item exactly once (clientId %s)", async (identified) => {
      const { service, session, events } = await setupQueuedCodexTurn();
      const sessionId = session.id;
      const text = "inspect this build";
      const { steerId } = await service.steer({ sessionId, text });
      mockState.emitCodexPayload({ method: "item/completed", params: { turnId: "turn-1", item: { id: "compact-1", type: "contextCompaction" } } });
      const turnId = "queue-turn-2";
      const state = (id: string) => events.findLast(({ event }) => event.type === "user_message" && event.steerId === id)?.event;
      mockState.emitCodexPayload({ method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } } });
      await vi.waitFor(() => expect(events.some(({ event }) => event.type === "done" && event.turnId === "turn-1")).toBe(true));
      mockState.emitCodexPayload({ method: "turn/started", params: { turn: { id: turnId, status: "inProgress", items: [] } } });
      const item = { id: "queue-item", type: "userMessage", clientId: identified ? steerId : null, content: [{ type: "text", text }] };
      mockState.emitCodexPayload({ method: "item/started", params: { turnId, item } });
      await vi.waitFor(() => expect(state(steerId)).toMatchObject({ deliveryState: "delivered", turnId }));
      expect(events.some(({ event }) => event.type === "status" && event.turnStatus === "started" && event.turnId === turnId)).toBe(true);
      const inline = await service.steer({ sessionId, text, dispatchMode: "inline" });
      expect(state(inline.steerId)).toMatchObject({ deliveryState: "accepted" });
      mockState.emitCodexPayload({ method: "item/completed", params: { turnId, item } });
      // A fresh idless item with two possible recipients is also insufficient.
      await service.steer({ sessionId, text: "other staged work" });
      const staged = await service.steer({ sessionId, text });
      for (const method of ["item/started", "item/completed"]) {
        mockState.emitCodexPayload({ method, params: { turnId, item: { ...item, id: "ambiguous", clientId: null } } });
      }
      mockState.emitCodexPayload({ method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
      expect(state(staged.steerId)).toMatchObject({ deliveryState: "queued" });
      await vi.waitFor(() => expect(state(inline.steerId)).toMatchObject({ deliveryState: "unconfirmed" }));
    });

    it("does not give the opening item's completion to a later identical steer", async () => {
      pin149();
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({ onEvent: (e: AgentChatEventEnvelope) => events.push(e) });
      const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      const text = "same prompt";
      await service.sendMessage({ sessionId, text }, { awaitDispatch: true });
      const turnId = "turn-1";
      const item = { type: "userMessage", id: "original", text };
      mockState.emitCodexPayload({ method: "item/started", params: { turnId, item } });
      const { steerId } = await service.steer({ sessionId, text, dispatchMode: "inline" });
      mockState.emitCodexPayload({ method: "item/completed", params: { turnId, item } });
      mockState.emitCodexPayload({ method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
      await vi.waitFor(() => expect(events.some(({ event }) => event.type === "user_message"
        && event.steerId === steerId && event.deliveryState === "unconfirmed")).toBe(true));
    });

    it("cancels a queued Codex message and clears the staged chip", async () => {
      const { service, session, events } = await setupQueuedCodexTurn();

      const { steerId } = await service.steer({ sessionId: session.id, text: "check in" });
      await service.cancelSteer({ sessionId: session.id, steerId });

      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/queue/delete")).toBe(true);
      expect(events.some((event) =>
        event.event.type === "system_notice"
        && event.event.message === "Queued message cancelled."
        && event.event.steerId === steerId,
      )).toBe(true);
    });

    it("recovers the Codex queue submission id when the in-memory mapping is missing", async () => {
      // `queuedSubmissionBySteerId` lives only on the runtime object, so a
      // restart, a rehydration, or a remote-handled cancel arrives with it
      // empty while the transcript still renders the staged chip. The server
      // is the durable half of the mapping.
      const { service, session } = await setupQueuedCodexTurn();

      // A queue/add that reports no id leaves the runtime with no mapping —
      // the same state a restart or a rehydrated session produces — while the
      // server still holds the submission under the steerId ADE sent it as.
      mockState.codexResponseOverrides.set("thread/queue/add", (payload) => ({
        queuedSubmission: {
          clientUserMessageId: (payload.params as { clientUserMessageId?: string }).clientUserMessageId,
        },
      }));
      const { steerId } = await service.steer({ sessionId: session.id, text: "check in" });
      mockState.codexResponseOverrides.set("thread/queue/list", {
        data: [{ id: "recovered-submission", clientUserMessageId: steerId }],
        nextCursor: null,
      });

      await service.cancelSteer({ sessionId: session.id, steerId, requireQueued: true });

      expect(mockState.codexRequestPayloads.some((payload) =>
        payload.method === "thread/queue/delete"
        && (payload.params as { queuedSubmissionId?: string }).queuedSubmissionId === "recovered-submission",
      )).toBe(true);
    });

    it("raises instead of reporting a cancellation Codex refused", async () => {
      // Swallowing this cleared the chip while the submission stayed queued and
      // still ran — a false success, which is worse than a visible failure.
      const { service, session, events } = await setupQueuedCodexTurn();

      const { steerId } = await service.steer({ sessionId: session.id, text: "check in" });
      mockState.codexResponseOverrides.set("thread/queue/delete", {
        error: { code: -32000, message: "queue is locked" },
      });

      await expect(service.cancelSteer({ sessionId: session.id, steerId })).rejects.toThrow("queue is locked");
      expect(events.some((event) =>
        event.event.type === "system_notice"
        && event.event.message === "Queued message cancelled."
        && event.event.steerId === steerId,
      )).toBe(false);
    });

    it("keeps the staged Codex message when queue recovery itself fails", async () => {
      const { service, session, events } = await setupQueuedCodexTurn();

      mockState.codexResponseOverrides.set("thread/queue/add", (payload) => ({
        queuedSubmission: {
          clientUserMessageId: (payload.params as { clientUserMessageId?: string }).clientUserMessageId,
        },
      }));
      const { steerId } = await service.steer({ sessionId: session.id, text: "check in" });
      mockState.codexResponseOverrides.set("thread/queue/list", {
        error: { code: -32000, message: "queue temporarily unavailable" },
      });

      await expect(service.cancelSteer({ sessionId: session.id, steerId })).rejects.toThrow(
        "Could not inspect Codex's queued messages: queue temporarily unavailable",
      );
      expect(events.some((event) =>
        event.event.type === "system_notice"
        && event.event.message === "Queued message cancelled."
        && event.event.steerId === steerId,
      )).toBe(false);
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/queue/delete")).toBe(false);
    });

    it("clears an unrecoverable staged Codex message instead of silently doing nothing", async () => {
      const { service, session, events } = await setupQueuedCodexTurn();

      // Mapping never recorded AND the server queue is empty: nothing can
      // deliver this message, so the chip has to clear rather than sit there
      // with a button that does nothing every time it is pressed.
      mockState.codexResponseOverrides.set("thread/queue/add", (payload) => ({
        queuedSubmission: {
          clientUserMessageId: (payload.params as { clientUserMessageId?: string }).clientUserMessageId,
        },
      }));
      const { steerId } = await service.steer({ sessionId: session.id, text: "check in" });

      await service.cancelSteer({ sessionId: session.id, steerId });

      expect(events.some((event) =>
        event.event.type === "system_notice"
        && event.event.message === "Queued message cancelled."
        && event.event.steerId === steerId,
      )).toBe(true);
      await expect(
        service.cancelSteer({ sessionId: session.id, steerId, requireQueued: true }),
      ).rejects.toThrow("no longer queued");
    });

    it("runs mid-turn ! commands as user shell instead of steer", async () => {
      pin149();
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
      });
      await service.sendMessage({
        sessionId: session.id,
        text: "Keep this turn active.",
      }, { awaitDispatch: true });

      await service.steer({
        sessionId: session.id,
        text: "!pwd",
      });

      expect(mockState.codexRequestPayloads.some((payload) =>
        payload.method === "thread/shellCommand"
        && (payload.params as { command?: string }).command === "pwd",
      )).toBe(true);
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/steer")).toBe(false);
    });

    it("keeps the parent turn active when a mid-turn user shell fails", async () => {
      pin149();
      mockState.codexResponseOverrides.set("thread/shellCommand", {
        error: { code: -32000, message: "shell failed" },
      });
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
      });
      await service.sendMessage({
        sessionId: session.id,
        text: "Keep this turn active.",
      }, { awaitDispatch: true });

      await service.sendMessage({
        sessionId: session.id,
        text: "!pwd",
      }, { awaitDispatch: true });
      expect(events.some((event) =>
        event.event.type === "system_notice"
        && String(event.event.message).includes("user shell failed"),
      )).toBe(true);
      await expect(service.sendMessage({
        sessionId: session.id,
        text: "Continue the original turn.",
      }, { awaitDispatch: true })).rejects.toThrow(/turn is already active/i);
    });

    it("fail-opens compaction when the turn is interrupted", async () => {
      pin149();
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
      });
      await service.sendMessage({
        sessionId: session.id,
        text: "Keep this turn active.",
      }, { awaitDispatch: true });
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "item/started",
        params: {
          turnId: "turn-1",
          item: { id: "compact-stall", type: "contextCompaction" },
        },
      });
      await vi.waitFor(() => {
        expect(events.some((event) =>
          (event.event.type === "context_compact" || event.event.type === "codex_context_compaction")
          && event.event.state === "started",
        )).toBe(true);
      });

      await service.interrupt({ sessionId: session.id });
      expect(events.some((event) =>
        (event.event.type === "context_compact" || event.event.type === "codex_context_compaction")
        && event.event.state === "failed"
        && event.event.failReason === "interrupted",
      )).toBe(true);
    });

    it("fail-opens compaction after a stall", async () => {
      pin149();
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
      });
      await service.sendMessage({
        sessionId: session.id,
        text: "Keep this turn active.",
      }, { awaitDispatch: true });
      vi.useFakeTimers();
      try {
        mockState.emitCodexPayload({
          jsonrpc: "2.0",
          method: "item/started",
          params: {
            turnId: "turn-1",
            item: { id: "compact-timeout", type: "contextCompaction" },
          },
        });
        let started = false;
        for (let i = 0; i < 20 && !started; i += 1) {
          await Promise.resolve();
          started = events.some((event) =>
            (event.event.type === "context_compact" || event.event.type === "codex_context_compaction")
            && event.event.state === "started"
            && event.event.compactionId === "compact-timeout",
          );
        }
        expect(started).toBe(true);
        await vi.advanceTimersByTimeAsync(180_000);
      } finally {
        vi.useRealTimers();
      }
      expect(events.some((event) =>
        (event.event.type === "context_compact" || event.event.type === "codex_context_compaction")
        && event.event.compactionId === "compact-timeout"
        && event.event.state === "failed"
        && event.event.failReason === "timed_out",
      )).toBe(true);
    });
  });

  describe("runtime-native chat titles", () => {
    it("adopts Codex thread/name/updated notifications without overwriting manual names", async () => {
      const { service, sessionService } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
      });

      await service.sendMessage({ sessionId: session.id, text: "Name this from runtime." });
      await vi.waitFor(() => {
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(true);
      });

      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "thread/name/updated",
        params: { threadId: "thread-1", threadName: "Captured Runtime Title" },
      });
      await waitForSessionTitle(sessionService, session.id, "Captured Runtime Title");

      await service.updateSession({ sessionId: session.id, title: "Manual Title", manuallyNamed: true });
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "thread/name/updated",
        params: { threadId: "thread-1", name: "Should Not Win" },
      });
      await waitForSessionTitle(sessionService, session.id, "Manual Title");
    });

    it("never names a CTO's chat from a message, and takes back a name an older build gave it", async () => {
      const { service, sessionService } = createService();
      const chat = { laneId: "lane-1", provider: "codex", model: "gpt-5.4" } as const;
      const cto = await service.createSession({ ...chat, identityKey: "cto" });
      const work = await service.createSession(chat);
      const unnamed = sessionService.get(cto.id)?.title;
      const text = "Check the login page";

      await service.sendMessage({ sessionId: cto.id, text });
      await service.sendMessage({ sessionId: work.id, text });
      // Asked second, so the CTO's chat had its chance by the time this one has a name.
      await waitForSessionTitle(sessionService, work.id, text);
      expect(sessionService.get(cto.id)?.title).toBe(unnamed);
      await expect(service.regenerateSessionMetadata({ sessionId: cto.id })).rejects.toThrow("Rename it instead");

      sessionService.updateMeta({ sessionId: cto.id, title: text, manuallyNamed: false });
      await service.ensureIdentitySession({ identityKey: "cto", laneId: "lane-1" });
      expect(sessionService.get(cto.id)?.title).toBe(unnamed);

      await service.updateSession({ sessionId: cto.id, title: "Atlas", manuallyNamed: true });
      await service.ensureIdentitySession({ identityKey: "cto", laneId: "lane-1" });
      expect(sessionService.get(cto.id)?.title).toBe("Atlas");
    });

    it("never takes a trailing Droid context sample as the next turn's dispatch ack, and keeps it on its own turn", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "droid",
        model: "custom:claude-sonnet-5-thinking-32000",
        modelId: "droid/custom:claude-sonnet-5-thinking-32000",
      });

      await service.sendMessage({ sessionId: session.id, text: "First." }, { awaitDispatch: true });
      const firstDone = await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope & {
          event: Extract<AgentChatEventEnvelope["event"], { type: "done" }>;
        } => event.event.type === "done",
      );
      const firstTurnId = firstDone.event.turnId;
      expect(mockState.droidPromptCalls[0]?.turnId).toBe(firstTurnId);

      let releaseTurn: () => void = () => {};
      mockState.droidPromptGate = new Promise<void>((resolve) => { releaseTurn = resolve; });
      let dispatched = false;
      const second = service.sendMessage({ sessionId: session.id, text: "Second." }, { awaitBackendDispatch: true })
        .then(() => { dispatched = true; });
      await vi.waitFor(() => expect(mockState.droidPromptCalls).toHaveLength(2));
      const secondTurnId = mockState.droidPromptCalls[1]?.turnId;
      expect(typeof secondTurnId).toBe("string");
      expect(secondTurnId).not.toBe(firstTurnId);

      // Turn one's trailing sample lands while turn two waits on Droid.
      mockState.droidPooled.bridge.onEvent?.({
        type: "context_stats",
        contextStats: { used: 900, remaining: 1_100, limit: 2_000, accuracy: "exact", updatedAt: "2026-09-23T12:00:00.000Z" },
        turnId: firstTurnId,
      });
      const usage = await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope & {
          event: Extract<AgentChatEventEnvelope["event"], { type: "context_usage" }>;
        } => event.event.type === "context_usage",
      );
      expect(usage.event.turnId).toBe(firstTurnId);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(dispatched).toBe(false);

      // A real stream event from turn two is the acknowledgement.
      mockState.droidPooled.bridge.onEvent?.({ type: "working_state_changed", state: "streaming_assistant_message" });
      await vi.waitFor(() => expect(dispatched).toBe(true));
      releaseTurn();
      await second;
    });
  });

  // --------------------------------------------------------------------------
  // updateSession
  // --------------------------------------------------------------------------

  describe("updateSession", () => {
    it("does not let a stale Claude title sync overwrite a newer rename", async () => {
      const { service, sessionService, session } = await createClaudeStreamFixture({
        sdkSessionId: "sdk-session-title-race",
        messages: [
          {
            type: "assistant",
            message: { content: [{ type: "text", text: "Ready" }], usage: { input_tokens: 1, output_tokens: 1 } },
          },
          {
            type: "result",
            subtype: "success",
            is_error: false,
            session_id: "sdk-session-title-race",
          },
        ],
      });

      let releaseGenerated!: () => void;
      const generatedGate = new Promise<void>((resolve) => { releaseGenerated = resolve; });
      let markGeneratedStarted!: () => void;
      const generatedStarted = new Promise<void>((resolve) => { markGeneratedStarted = resolve; });
      const renameTitles: string[] = [];
      vi.mocked(renameSession)
        .mockImplementationOnce(async (_sessionId, title) => {
          renameTitles.push(title);
          markGeneratedStarted();
          await generatedGate;
        })
        .mockImplementationOnce(async (_sessionId, title) => {
          renameTitles.push(title);
        });

      const generated = service.updateSession({
        sessionId: session.id,
        title: "Generated Title",
        manuallyNamed: true,
      });
      await generatedStarted;

      const manual = service.updateSession({
        sessionId: session.id,
        title: "User Title",
        manuallyNamed: true,
      });
      await vi.waitFor(() => expect(sessionService.get(session.id)?.title).toBe("User Title"));

      releaseGenerated();
      await Promise.all([generated, manual]);

      expect(renameTitles).toEqual(["Generated Title", "User Title"]);
      expect(sessionService.getClaudeSessionPointerByChatSessionId(session.id)?.title).toBe("User Title");
    });

    it("replays the full transcript when switching to an out-of-family model", async () => {
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "sonnet",
      });
      await service.sendMessage({
        sessionId: session.id,
        text: "Seamless replay-fork on model change.",
      }, { awaitDispatch: true });
      await vi.waitFor(() => {
        expect(session.status).toBe("idle");
      });

      const updated = await service.updateSession({
        sessionId: session.id,
        modelId: "openai/gpt-5.5",
      });
      const persisted = readPersistedChatState(updated.id);

      expect(updated.provider).toBe("codex");
      expect(persisted.pendingTranscriptReplay).toContain("Seamless replay-fork on model change.");
      expect(persisted.pendingTranscriptReplay).toContain(COMPACT_REPLAY_HEADER);
    });

    it("resumes the Claude thread it left on a round trip, with only the turns it missed", async () => {
      // A restart below reads the conversation back from its file.
      installRealTranscriptParser();
      const events: AgentChatEventEnvelope[] = [];
      const { send } = installClaudeResponseFixture({ sdkSessionId: "sdk-round-trip", responseText: "Noted.", cacheWrite5mTokens: 4_000 });
      const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const session = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
      await service.sendMessage({ sessionId: session.id, text: "Remember the round trip." }, { awaitDispatch: true });
      await vi.waitFor(() => {
        expect(readPersistedChatState(session.id).sdkSessionId).toBe("sdk-round-trip");
        expect(events.some((entry) => entry.event.type === "done")).toBe(true);
      });

      // A turn on another provider, which the Claude thread never heard.
      const cache = readPersistedChatState(session.id).promptCache;
      expect(cache).toMatchObject({ ttl: "5m" });
      await service.updateSession({ sessionId: session.id, modelId: "opencode/openai/gpt-5.4" });
      expect(readPersistedChatState(session.id).promptCache).toBeUndefined();
      mockState.openCodePromptCalls.length = 0;
      const doneBefore = events.filter((entry) => entry.event.type === "done").length;
      await service.sendMessage({ sessionId: session.id, text: "Said while away." }, { awaitDispatch: true });
      await vi.waitFor(() => {
        expect(mockState.openCodePromptCalls).toHaveLength(1);
        expect(events.filter((entry) => entry.event.type === "done").length).toBeGreaterThan(doneBefore);
      });
      // Its first time in the chat: the whole conversation, compact.
      expect(mockState.openCodePromptCalls[0]!.text).toContain(COMPACT_REPLAY_HEADER);
      expect(mockState.openCodePromptCalls[0]!.text).toContain("Remember the round trip.");
      vi.mocked(claudeSdkCreateSessionCompat).mockClear();
      vi.mocked(claudeSdkResumeSessionCompat).mockClear();
      // The kept thread outlives a restart: a new service knows it only from disk.
      service.forceDisposeAll();
      await flushAllQueuedTranscriptWrites();
      const { service: restarted } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });

      const back = await restarted.updateSession({ sessionId: session.id, modelId: "anthropic/claude-sonnet-5" });

      expect(back.provider).toBe("claude");
      const persisted = readPersistedChatState(session.id);
      expect(persisted.claudeFreshThreadPending).not.toBe(true);
      expect(persisted.sdkSessionId).toBe("sdk-round-trip");
      expect(persisted.promptCache).toEqual(cache);

      await restarted.sendMessage({ sessionId: session.id, text: "Still there?" }, { awaitDispatch: true });
      await vi.waitFor(() => expect(send.mock.calls.some((call) => JSON.stringify(call[0]).includes("Still there?"))).toBe(true));
      const prompt = send.mock.calls
        .map((call) => JSON.stringify(call[0]))
        .find((sent) => sent.includes("Still there?"));
      // Only what it missed: the thread already holds its own turns.
      expect(prompt).toContain(MISSED_TURNS_REPLAY_HEADER);
      expect(prompt).toContain("Said while away.");
      expect(prompt).not.toContain("Remember the round trip.");
      expect(prompt).not.toContain("Recent Conversation Tail");
      expect(claudeSdkResumeSessionCompat).toHaveBeenCalled();
      expect(claudeSdkCreateSessionCompat).not.toHaveBeenCalled();
    });

    it.each([
      ["accepts the insert", false],
      ["refuses the insert", true],
    ])("puts a resumed Codex thread's missed turns in its history natively, or as text when Codex %s", async (_label, refused) => {
      installRealTranscriptParser();
      const events: AgentChatEventEnvelope[] = [];
      installClaudeResponseFixture({ sdkSessionId: "sdk-codex-trip", responseText: "Noted." });
      const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const session = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.5" });
      await service.sendMessage({ sessionId: session.id, text: "Remember the Codex thread." }, { awaitDispatch: true });
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId: readPersistedChatState(session.id).threadId, turn: { id: `turn-${mockState.codexTurnCounter}`, status: "completed" } },
      });
      await vi.waitFor(() => expect(events.some((entry) => entry.event.type === "done")).toBe(true));

      await service.updateSession({ sessionId: session.id, modelId: "anthropic/claude-sonnet-5" });
      const doneBefore = events.filter((entry) => entry.event.type === "done").length;
      await service.sendMessage({ sessionId: session.id, text: "Said while Codex was away." }, { awaitDispatch: true });
      await vi.waitFor(() => expect(events.filter((entry) => entry.event.type === "done").length).toBeGreaterThan(doneBefore));

      if (refused) mockState.codexResponseOverrides.set("thread/inject_items", { error: { code: -32601, message: "Method not found" } });
      mockState.codexRequestPayloads = [];
      await service.updateSession({ sessionId: session.id, modelId: "openai/gpt-5.5" });
      await service.sendMessage({ sessionId: session.id, text: "Back on Codex?" }, { awaitDispatch: true });
      await vi.waitFor(() => expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(true));

      const inject = mockState.codexRequestPayloads.find((payload) => payload.method === "thread/inject_items");
      const injected = JSON.stringify(inject?.params ?? null);
      expect(injected).toContain("Said while Codex was away.");
      expect(injected).not.toContain("Remember the Codex thread.");
      const turnInput = JSON.stringify(mockState.codexRequestPayloads.find((payload) => payload.method === "turn/start")?.params);
      expect(turnInput).toContain("Back on Codex?");
      if (refused) {
        // Nothing went in: the missed turns ride the message as text.
        expect(turnInput).toContain(MISSED_TURNS_REPLAY_HEADER);
        expect(turnInput).toContain("Said while Codex was away.");
      } else {
        // In the thread already: never sent twice, a restart included.
        expect(turnInput).not.toContain(MISSED_TURNS_REPLAY_HEADER);
        expect(turnInput).not.toContain("Said while Codex was away.");
        expect(readPersistedChatState(session.id).pendingTranscriptReplay ?? null).toBeNull();
      }
    });

    it("imports a resumed Copilot session's missed turns, dropping only the import's own echoes", async () => {
      installRealTranscriptParser();
      const events: AgentChatEventEnvelope[] = [];
      installClaudeResponseFixture({ sdkSessionId: "sdk-copilot-trip", responseText: "Noted." });
      const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const session = await service.createSession({
        laneId: "lane-1", provider: "copilot", model: "auto", modelId: "github-copilot/auto",
      } as never);
      const doneCount = () => events.filter((entry) => entry.event.type === "done").length;
      await service.sendMessage({ sessionId: session.id, text: "Remember the Copilot session." }, { awaitDispatch: true });
      await vi.waitFor(() => expect(doneCount()).toBe(1));

      await service.updateSession({ sessionId: session.id, modelId: "anthropic/claude-sonnet-5" });
      await service.sendMessage({ sessionId: session.id, text: "Said while Copilot was away." }, { awaitDispatch: true });
      await vi.waitFor(() => expect(doneCount()).toBe(2));

      expect(readPersistedChatState(session.id).parkedProviderThreads?.copilot).toBeTruthy();
      const imported: Array<{ role: string; text: string }> = [];
      // Copilot's import echoes each imported message as a live event before
      // the call answers; this turn's real answer has the same text as one.
      mockState.copilotImportHandler = (pooled, chatId, messages) => {
        imported.push(...messages);
        for (const message of messages) {
          pooled.bridge.onEvent?.(chatId, {
            type: message.role === "user" ? "user.message" : "assistant.message",
            data: { content: message.text, messageId: `imported-${imported.length}` },
          });
        }
      };
      mockState.copilotSendEvents = [{ type: "assistant.message", data: { content: "Noted.", messageId: "real-answer" } }];
      await service.updateSession({ sessionId: session.id, modelId: "github-copilot/auto" });
      const shownBefore = events.length;
      await service.sendMessage({ sessionId: session.id, text: "Back on Copilot?" }, { awaitDispatch: true });
      await vi.waitFor(() => expect(doneCount()).toBe(3));

      expect(imported.map((message) => message.text).join("\n")).toContain("Said while Copilot was away.");
      expect(imported.some((message) => message.role === "assistant" && message.text.includes("Noted."))).toBe(true);
      const prompt = String((mockState.copilotPooled as any).send.mock.calls.at(-1)?.[1] ?? "");
      expect(prompt).toContain("Back on Copilot?");
      expect(prompt).not.toContain(MISSED_TURNS_REPLAY_HEADER);
      const shown = events.slice(shownBefore).map((entry) => entry.event);
      // The echoes are not this turn's prompt or answer; the real answer is.
      expect(shown.filter((event) => event.type === "user_message" && String((event as { text?: string }).text).includes("Said while Copilot was away."))).toHaveLength(0);
      expect(shown.filter((event) => event.type === "text" && (event as { text?: string }).text === "Noted.")).toHaveLength(1);
    });

    it.each([
      ["a move back to it", true],
      ["another model on the same provider", false],
    ])("sends the whole conversation when OpenCode opens a new session instead of the kept one, after %s", async (_label, viaOtherProvider) => {
      const events: AgentChatEventEnvelope[] = [];
      installClaudeResponseFixture({ sdkSessionId: "sdk-kept-gone", responseText: "Noted." });
      const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const session = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
      const doneCount = () => events.filter((entry) => entry.event.type === "done").length;
      const turn = async (text: string) => {
        const before = doneCount();
        await service.sendMessage({ sessionId: session.id, text }, { awaitDispatch: true });
        await vi.waitFor(() => expect(doneCount()).toBeGreaterThan(before));
      };
      await turn("First said on Claude.");
      await service.updateSession({ sessionId: session.id, modelId: "opencode/openai/gpt-5.4" });
      mockState.openCodePromptCalls.length = 0;
      await turn("Said on OpenCode.");
      const keptSessionId = mockState.openCodePromptCalls[0]!.sessionID;
      if (viaOtherProvider) {
        await service.updateSession({ sessionId: session.id, modelId: "anthropic/claude-sonnet-5" });
        await turn("Said on Claude again.");
      }
      // OpenCode no longer has the kept session; it opens an empty one.
      mockState.openCodeMissingSessionIds.add(keptSessionId);

      await service.updateSession({
        sessionId: session.id,
        modelId: viaOtherProvider ? "opencode/openai/gpt-5.4" : "opencode/anthropic/claude-sonnet-5",
      });
      mockState.openCodePromptCalls.length = 0;
      await turn("Back on OpenCode.");

      const call = mockState.openCodePromptCalls[0]!;
      expect(call.sessionID).not.toBe(keptSessionId);
      // The new session has heard nothing, so it gets all of it, not only
      // what the kept one missed.
      expect(call.text).toContain(COMPACT_REPLAY_HEADER);
      expect(call.text).not.toContain(MISSED_TURNS_REPLAY_HEADER);
      expect(call.text).toContain("First said on Claude.");
      expect(call.text).toContain("Said on OpenCode.");
      if (viaOtherProvider) expect(call.text).toContain("Said on Claude again.");
    });

    it("keeps the missed turns for the next send when the first turn after a switch back fails before Claude gets it", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const session = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
      await service.sendMessage({ sessionId: session.id, text: "Said on Claude." }, { awaitDispatch: true });
      await vi.waitFor(() => expect(events.some((entry) => entry.event.type === "done")).toBe(true));
      await service.updateSession({ sessionId: session.id, modelId: "opencode/openai/gpt-5.4" });
      mockState.openCodePromptCalls.length = 0;
      const doneBefore = events.filter((entry) => entry.event.type === "done").length;
      await service.sendMessage({ sessionId: session.id, text: "Carry this across." }, { awaitDispatch: true });
      await vi.waitFor(() => expect(events.filter((entry) => entry.event.type === "done").length).toBeGreaterThan(doneBefore));
      // Claude cannot start: the turn fails before its message is written.
      let launchFailures = 0;
      const failLaunch = () => {
        launchFailures += 1;
        throw new Error("Claude Code failed to start.");
      };
      vi.mocked(claudeSdkCreateSessionCompat).mockImplementation(failLaunch);
      vi.mocked(claudeSdkResumeSessionCompat).mockImplementation(failLaunch);
      await service.updateSession({ sessionId: session.id, modelId: "anthropic/claude-sonnet-5" });

      await service.sendMessage({ sessionId: session.id, text: "First turn on Claude." }).catch(() => undefined);
      await vi.waitFor(() => expect(session.status).toBe("idle"));
      // The injected launch failure is what this turn hit.
      expect(launchFailures).toBeGreaterThan(0);

      // The next launch succeeds and still carries what the Claude thread missed.
      const { send } = installClaudeResponseFixture({ sdkSessionId: "sdk-after-failure", responseText: "Noted." });
      await service.sendMessage({ sessionId: session.id, text: "Second try." }, { awaitDispatch: true });
      await vi.waitFor(() => expect(send.mock.calls.some((call) => JSON.stringify(call[0]).includes("Second try."))).toBe(true));
      const prompt = send.mock.calls.map((call) => JSON.stringify(call[0])).find((sent) => sent.includes("Second try."));
      expect(prompt).toContain("Carry this across.");
    });

    it("does not clobber a manual rename that lands while auto-titling is in flight", async () => {
      const events: AgentChatEventEnvelope[] = [];
      installAutoTitleClaudeStream();
      installAutoTitleAuth();

      let renameDuringNaming: Promise<unknown> | null = null;
      const { service, sessionService, aiIntegrationService } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });

      // The naming request only resolves after the user has renamed the chat,
      // which is exactly the race that used to overwrite their title and clear
      // the manuallyNamed flag.
      aiIntegrationService.summarizeTerminal.mockImplementation(async () => {
        if (renameDuringNaming) return { text: "Model Picked That" } as never;
        renameDuringNaming = service.updateSession({
          sessionId: session.id,
          title: "User Picked This",
          manuallyNamed: true,
        });
        await renameDuringNaming;
        return { text: "Model Picked That" } as never;
      });

      await service.sendMessage({ sessionId: session.id, text: "Build me a new feature" });
      await waitForEvent(events, (event): event is AgentChatEventEnvelope => event.event.type === "done");
      await waitFor(() => Boolean(renameDuringNaming));
      await renameDuringNaming;
      // Wait for the clobber itself rather than a fixed delay: a clobber lands as
      // soon as the naming call resolves. It must not happen, so the timeout is
      // the passing path here.
      await waitFor(() => sessionService.get(session.id)?.title === "Model Picked That", 1_000)
        .catch(() => undefined);

      expect(renameDuringNaming, "auto-title never ran, so the race was not exercised").not.toBeNull();
      expect(aiIntegrationService.summarizeTerminal).toHaveBeenCalled();
      expect(sessionService.get(session.id)?.title).toBe("User Picked This");
      expect(sessionService.get(session.id)?.manuallyNamed).toBe(true);
      expect(sessionService.updateMeta).not.toHaveBeenCalledWith(
        expect.objectContaining({ title: "Model Picked That" }),
      );
    });

  });

  describe("regenerateSessionMetadata", () => {
    const generatedMetadata = {
      chatTitle: "Refresh Session Metadata",
      laneName: "Metadata Refresh",
      statusLine: "Regenerating visible session details",
    };

    it("keeps a same-text manual rename made while generation is in flight", async () => {
      installAutoTitleAuth();
      const { service, sessionService, laneService, aiIntegrationService } = createService();
      const session = await service.createSession({
        laneId: "lane-2",
        provider: "opencode",
        model: "",
        modelId: "opencode/anthropic/claude-sonnet-5",
      });
      const existingTitle = sessionService.get(session.id)?.title;
      expect(existingTitle).toBeTruthy();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      aiIntegrationService.summarizeTerminal.mockImplementation(async () => {
        await gate;
        return {
          text: JSON.stringify(generatedMetadata),
          structuredOutput: generatedMetadata,
        } as never;
      });

      const regeneration = service.regenerateSessionMetadata({ sessionId: session.id });
      await vi.waitFor(() => expect(aiIntegrationService.summarizeTerminal).toHaveBeenCalledTimes(1));
      await service.updateSession({
        sessionId: session.id,
        title: existingTitle!,
        manuallyNamed: true,
      });
      release();

      const result = await regeneration;

      expect(result.applied).toEqual(["statusLine", "laneName"]);
      expect(result.skipped).toEqual(["title"]);
      expect(sessionService.get(session.id)).toMatchObject({
        title: existingTitle,
        manuallyNamed: true,
        statusNote: generatedMetadata.statusLine,
      });
      expect(sessionService.updateMeta).not.toHaveBeenCalledWith(expect.objectContaining({
        title: generatedMetadata.chatTitle,
      }));
      expect(laneService.rename).toHaveBeenCalledWith({ laneId: "lane-2", name: generatedMetadata.laneName });
    });

    it("does not let a newer request apply a stale lane name", async () => {
      installAutoTitleAuth();
      const { service, laneService, aiIntegrationService } = createService();
      const session = await service.createSession({
        laneId: "lane-2",
        provider: "opencode",
        model: "",
        modelId: "opencode/anthropic/claude-sonnet-5",
      });
      const staleMetadata = { ...generatedMetadata, laneName: "Stale Lane Name" };
      const freshMetadata = { ...generatedMetadata, laneName: "Fresh Lane Name" };
      let aiCall = 0;
      let releaseFirstModel!: () => void;
      const firstModelGate = new Promise<void>((resolve) => { releaseFirstModel = resolve; });
      let releaseStaleLaneLookup!: () => void;
      const staleLaneLookup = new Promise<void>((resolve) => { releaseStaleLaneLookup = resolve; });
      let summaryCall = 0;
      const originalGetSummary = laneService.getSummary;
      laneService.getSummary = vi.fn(async (laneId: string) => {
        summaryCall += 1;
        if (summaryCall === 2) await staleLaneLookup;
        return await originalGetSummary(laneId);
      });
      aiIntegrationService.summarizeTerminal.mockImplementation(async () => {
        aiCall += 1;
        if (aiCall === 1) await firstModelGate;
        const metadata = aiCall === 1 ? staleMetadata : freshMetadata;
        return { text: JSON.stringify(metadata), structuredOutput: metadata } as never;
      });

      const staleRequest = service.regenerateSessionMetadata({ sessionId: session.id, fields: ["laneName"] });
      await vi.waitFor(() => expect(aiIntegrationService.summarizeTerminal).toHaveBeenCalledTimes(1));
      releaseFirstModel();
      await vi.waitFor(() => expect(summaryCall).toBe(2));

      const freshRequest = service.regenerateSessionMetadata({ sessionId: session.id, fields: ["laneName"] });
      await expect(freshRequest).resolves.toMatchObject({ applied: ["laneName"], skipped: [] });
      releaseStaleLaneLookup();

      await expect(staleRequest).resolves.toMatchObject({ applied: [], skipped: ["laneName"] });
      expect(laneService.rename).toHaveBeenCalledTimes(1);
      expect(laneService.rename).toHaveBeenCalledWith({ laneId: "lane-2", name: freshMetadata.laneName });
    });
  });
});
