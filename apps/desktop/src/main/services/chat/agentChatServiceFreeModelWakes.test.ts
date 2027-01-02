import {
  type AgentChatEventEnvelope,
  type ChatScheduledWorkRecord,
  createScheduledWorkDb,
  createService,
  fs,
  mockState,
  path,
  readPersistedChatState,
  SCHEDULE_TEST_START,
  tmpRoot,
  waitForFakeTimerCondition,
  writePersistedChatState,
} from "./agentChatService.testHarness";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claudeSessionPath } from "../externalSessions/discoverClaude";
import { shutdownOpenCodeServers } from "../opencode/openCodeServer";

const FREE_MODEL_ID = "opencode/ade-free/deepseek-v4.1-flash";
const PAID_MODEL_ID = "opencode/openai/gpt-5.4";
const OTHER_PAID_MODEL_ID = "opencode/anthropic/claude-sonnet-5";
const HOUR_MS = 60 * 60_000;

/** Signed in, so only the rule under test can refuse. */
const freeModelsRelay = {
  available: () => true,
  register: vi.fn(async () => ({ baseURL: "http://127.0.0.1:1/c/x/v1", apiKey: "test", release: () => {} })),
  close: () => {},
};

afterEach(() => {
  // Chats on other models share a server, which would run the next test's turns.
  shutdownOpenCodeServers();
  vi.useRealTimers();
});

describe("scheduled wakes on a DAEX Free Model", () => {
  const setUp = async () => {
    vi.useFakeTimers();
    vi.setSystemTime(SCHEDULE_TEST_START);
    let scheduledWork = createScheduledWorkDb();
    const events: AgentChatEventEnvelope[] = [];
    const start = () => createService({
      db: scheduledWork.db,
      freeModelsRelay,
      onEvent: (event: AgentChatEventEnvelope) => events.push(event),
    }).service;
    const service = start();
    const session = await service.createSession({ laneId: "lane-1", provider: "opencode", model: "", modelId: PAID_MODEL_ID });
    const { item } = await service.createScheduledWork({ sessionId: session.id, cron: "*/5 * * * *", prompt: "Check CI." });
    return {
      service,
      sessionId: session.id,
      restart: (stored: Partial<ChatScheduledWorkRecord>, persisted: Record<string, unknown>) => {
        service.forceDisposeAll();
        writePersistedChatState(session.id, { ...readPersistedChatState(session.id), ...persisted });
        const state = scheduledWork.readState()!;
        scheduledWork = createScheduledWorkDb({ ...state, schedules: state.schedules.map((row) => ({ ...row, ...stored })) });
        return start();
      },
      cron: () => scheduledWork.readState()!.schedules.find((row) => row.id === item.id)!,
      pausedNotices: () => events.filter(({ event }) => event.type === "system_notice" && /wake-ups are paused/.test(event.message)),
      messages: () => events.flatMap(({ event }) => event.type === "user_message"
        ? [event.metadata?.hostContinuation?.reason ?? event.metadata?.scheduledWake?.kind ?? event.text]
        : []),
      turns: () => events.filter(({ event }) => event.type === "status"),
    };
  };

  it.each([
    ["wake", {}],
    // Its check wakes only on news, so most of its runs start no turn.
    ["wake with a check", { check: "echo same" }],
  ])("stops a recurring %s an older build left armed there, after one notice and no turn", async (_label, stored) => {
    const chat = await setUp();
    const service = chat.restart(stored, { modelId: FREE_MODEL_ID });

    await vi.advanceTimersByTimeAsync(3 * HOUR_MS);

    expect(chat.cron().status).toBe("paused");
    expect(chat.pausedNotices()).toHaveLength(1);
    expect(chat.turns()).toEqual([]);
    // No next wake: a cloud computer may sleep.
    expect((await service.getSessionSummary(chat.sessionId))?.nextWakeAt ?? null).toBeNull();
    // Nothing starts it again there.
    await expect(service.setScheduledWorkPaused({ sessionId: chat.sessionId, paused: false })).rejects.toThrow(/free models/i);
    await expect(service.runScheduledWorkNow({ sessionId: chat.sessionId, scheduleId: chat.cron().id, requestedBy: "person" }))
      .resolves.toMatchObject({ fired: false });
    await expect(service.createScheduledWork({ sessionId: chat.sessionId, delaySeconds: 60, prompt: "Again." }))
      .rejects.toThrow(/free models/i);
    service.forceDisposeAll();
  });

  it("runs a wake on the backup of a free model, and leaves the way back to the person's message", async () => {
    const chat = await setUp();
    const service = chat.restart({}, {
      fallbackChain: { steps: [{ provider: "opencode", modelId: PAID_MODEL_ID }], end: "wait", returnWhenReset: true },
      fallbackChainState: {
        stepIndex: 0,
        origin: { provider: "opencode", modelId: FREE_MODEL_ID, model: FREE_MODEL_ID },
        returnAt: new Date(SCHEDULE_TEST_START).toISOString(),
      },
    });

    await vi.advanceTimersByTimeAsync(11 * 60_000);
    // Moved back by the wake, the chat refused it and every later one.
    expect(chat.cron().status).toBe("scheduled");
    expect(chat.turns()).not.toEqual([]);

    await service.sendMessage({ sessionId: chat.sessionId, text: "I am back." });
    expect((await service.getSessionSummary(chat.sessionId))?.modelId).toBe(FREE_MODEL_ID);
    expect(chat.cron().status).toBe("paused");
    service.forceDisposeAll();
  });

  it.each([
    ["DAEX's own pause ends on another model", null, "scheduled"],
    ["the person's pause of the chat stays", "chat", "paused"],
    ["the person's pause of one row stays", "row", "paused"],
  ])("pauses with the switch to one: %s", async (_label, pausedByPerson, afterSwitchBack) => {
    const chat = await setUp();
    const pause = { sessionId: chat.sessionId, paused: true };
    if (pausedByPerson === "chat") await chat.service.setScheduledWorkPaused(pause);
    if (pausedByPerson === "row") await chat.service.setScheduledWorkItemPaused({ ...pause, scheduleId: chat.cron().id });

    await chat.service.updateSession({ sessionId: chat.sessionId, modelId: FREE_MODEL_ID });
    expect(chat.cron().status).toBe("paused");
    expect(chat.pausedNotices()).toHaveLength(pausedByPerson ? 0 : 1);

    await chat.service.updateSession({ sessionId: chat.sessionId, modelId: PAID_MODEL_ID });
    expect(chat.cron().status).toBe(afterSwitchBack);
    chat.service.forceDisposeAll();
  });

  it("continues a limited task on the new model before a wake that came due in the meantime", async () => {
    const chat = await setUp();
    await chat.service.runSessionTurn({ sessionId: chat.sessionId, text: "Start OpenCode." });
    const { client, publish } = mockState.openCodeServer!;
    client.session.prompt.mockImplementationOnce(async ({ sessionID }: { sessionID: string }) => {
      publish({ type: "session.execution.started", data: { sessionID } });
      publish({
        type: "session.execution.failed",
        data: { sessionID, error: { type: "provider.go-limit", message: "OpenCode Go usage limit reached.", status: 429 } },
      });
      return {};
    });
    await chat.service.runSessionTurn({ sessionId: chat.sessionId, text: "Fix the bug." }).catch(() => undefined);
    await chat.service.createScheduledWork({ sessionId: chat.sessionId, delaySeconds: 60, prompt: "Check CI." });
    // Due just after the switch, before its continue goes out.
    await vi.advanceTimersByTimeAsync(60_000 - 200);
    const before = chat.messages().length;

    await chat.service.updateSession({ sessionId: chat.sessionId, modelId: OTHER_PAID_MODEL_ID });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(chat.messages().slice(before)).toEqual(["usage_limit_move", "wakeup"]);
    chat.service.forceDisposeAll();
  });

  it("refuses a wake that arrives while its turn runs, and still takes the person's message", async () => {
    const { service } = createService({ freeModelsRelay });
    const session = await service.createSession({ laneId: "lane-1", provider: "opencode", model: "", modelId: FREE_MODEL_ID });
    await service.runSessionTurn({ sessionId: session.id, text: "Start OpenCode." });
    // From here on a prompt starts a run that ends only when the test says so.
    const { client, publish } = mockState.openCodeServer!;
    const sent: string[] = [];
    let running: string | null = null;
    client.session.prompt.mockImplementation(async (args: { sessionID: string }) => {
      sent.push(JSON.stringify(args));
      if (!running) publish({ type: "session.execution.started", data: { sessionID: args.sessionID } });
      running = args.sessionID;
      return {};
    });
    const turn = service.runSessionTurn({ sessionId: session.id, text: "Do the long work." });
    await vi.waitFor(() => expect(running).not.toBeNull());

    await expect(service.messageSession({
      sessionId: session.id,
      kind: "wake",
      text: "Check CI.",
      metadata: { scheduledWake: { scheduleId: "cron-1", kind: "cron", firedAt: new Date().toISOString(), reason: "Check CI" } },
    })).rejects.toThrow(/free models/i);
    await service.steer({ sessionId: session.id, text: "Also fix the tests." });

    expect(sent.join()).toContain("Also fix the tests.");
    expect(sent.join()).not.toContain("Check CI.");
    publish({ type: "session.execution.succeeded", data: { sessionID: running } });
    await turn;
    service.forceDisposeAll();
  });
});

it("keeps a child's report for the next start when the database closes between two tries", async () => {
  vi.useFakeTimers();
  const { service, sessionService, logger } = createService();
  const parent = await service.createSession({ laneId: "lane-1", provider: "opencode", model: "", modelId: PAID_MODEL_ID });
  let sessionReadError = "disk I/O error";
  let result: string | null = null;
  void service.deliverExternalChildCompletion({
    parentSessionId: parent.id,
    childSessionId: "child-1",
    childTitle: "Child",
    childProvider: "claude",
    spawnKind: "subagent",
    resultStatus: "completed",
    summary: "done",
    spawnCompletion: { childSessionId: "child-1", childTitle: "Child", spawnKind: "subagent", status: "completed", childTurnId: "turn-1" },
    wakeText: "Your subagent finished",
  }).then((value) => { result = value; });
  vi.spyOn(sessionService, "get").mockImplementation(() => { throw new Error(sessionReadError); });
  await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith("agent_chat.spawn_completion_delivery_failed", expect.anything()));

  // The next try waits on its timer while the brain stops.
  service.forceDisposeAll();
  sessionReadError = "database is not open";
  await vi.advanceTimersByTimeAsync(1_000);

  // "parent_gone" would drop the report. A throw past the delivery was an
  // unhandled rejection, and left the outbox without an answer.
  expect(result).toBe("failed");
});

it("runs a Claude CLI's own wakes only in the conversation that made them, and no expired job", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(SCHEDULE_TEST_START);
  const configDir = path.join(tmpRoot, "claude-cli-config");
  vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
  const at = (ms: number) => new Date(SCHEDULE_TEST_START + ms).toISOString();
  const call = (id: string, name: string, stamp: string, input: unknown, toolUseResult: unknown) => [
    { type: "assistant", timestamp: stamp, message: { content: [{ type: "tool_use", id, name, input }] } },
    { type: "user", timestamp: stamp, message: { content: [{ type: "tool_result", tool_use_id: id }] }, toolUseResult },
  ];
  const scheduledWork = createScheduledWorkDb();
  const sendToSession = vi.fn(async () => ({
    ptyId: "pty-2", sessionId: "cli-cleared", pid: 42, session: null, resumed: false, reusedExistingRuntime: false,
  }));
  let exited: (event: { sessionId: string }) => void = () => {};
  const { service, sessionService, laneService } = createService({
    db: scheduledWork.db,
    ptyService: {
      create: vi.fn(),
      canAcceptScheduledTurn: () => true,
      canTakeTypedMessage: () => true,
      enrichSessions: (rows: Array<Record<string, unknown>>) => rows,
      hasLivePty: () => false,
      onExit: (listener: typeof exited) => { exited = listener; return () => {}; },
      sendToSession,
    },
  });
  const cwd = laneService.getLaneBaseAndBranch("lane-1").worktreePath;
  const file = claudeSessionPath({ sessionId: "conversation-a", cwd, configDir });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    ...call("old-cron", "CronCreate", at(-60 * 24 * 60 * 60_000), { cron: "* * * * *", prompt: "Expired job." }, { id: "cron-1", recurring: true }),
    ...call("wake-1", "ScheduleWakeup", at(-1_000), { prompt: "First wake." }, { scheduledFor: SCHEDULE_TEST_START + 60_000 }),
    ...call("wake-2", "ScheduleWakeup", at(-1_000), { prompt: "Second wake." }, { scheduledFor: SCHEDULE_TEST_START + 600_000 }),
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");
  sessionService.create({ sessionId: "cli-cleared", laneId: "lane-1", ptyId: "pty-1", toolType: "claude" });
  const openConversation = (targetId: string) => {
    mockState.sessions.get("cli-cleared")!.resumeMetadata = { provider: "claude", targetKind: "session", targetId, launch: {} };
  };

  openConversation("conversation-a");
  exited({ sessionId: "cli-cleared" });
  await waitForFakeTimerCondition(() => scheduledWork.readState()?.schedules.length === 2, "both wakes saved");
  expect(scheduledWork.readState()?.schedules.map((schedule) => schedule.prompt)).toEqual(["First wake.", "Second wake."]);

  // The person typed /clear and went on in another conversation.
  openConversation("conversation-b");
  // DAEX leaves Claude 90 s to run it first.
  await vi.advanceTimersByTimeAsync(200_000);
  expect(scheduledWork.readState()?.schedules.find((schedule) => schedule.prompt === "First wake.")?.status).toBe("done");
  expect(sendToSession).not.toHaveBeenCalled();

  openConversation("conversation-a");
  await vi.advanceTimersByTimeAsync(600_000);
  expect(sendToSession).toHaveBeenCalledTimes(1);
  expect(sendToSession).toHaveBeenCalledWith(
    { sessionId: "cli-cleared", text: "Second wake." },
    { scheduledWake: expect.objectContaining({ kind: "wakeup", scheduleId: "cli-claude:pty-1:wakeup:wake-2" }) },
  );
  service.forceDisposeAll();
  vi.unstubAllEnvs();
});
