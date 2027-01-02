import {
  type AgentChatEventEnvelope,
  createDynamicOpenCodeModelDescriptor,
  createScheduledWorkDb,
  createService,
  mockState,
  readPersistedChatState,
  replaceDynamicOpenCodeModelDescriptors,
  SCHEDULE_TEST_START,
  storedWakeup,
  writePersistedChatState,
} from "./agentChatService.testHarness";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shutdownOpenCodeServers } from "../opencode/openCodeServer";
import { markOpenCodeZenModelUnhealthy, resetOpenCodeZenHealthForTest } from "./openCodeZenFallback";

const FREE_MODEL_ID = "opencode/ade-free/deepseek-v4.1-flash";
const OTHER_FREE_MODEL_ID = "opencode/ade-free/glm-5.3-flash";
const PAID_MODEL_ID = "opencode/openai/gpt-5.4";
const ZEN_MODEL_ID = "opencode/opencode/first-free";
const OTHER_ZEN_MODEL_ID = "opencode/opencode/second-free";
const THIRD_ZEN_MODEL_ID = "opencode/opencode/third-free";

const LIMIT_SENTENCE = "You've used today's DAEX Free Models. They're back at midnight UTC.";
/** The account server's daily limit, as OpenCode passes it on. */
const freeModelsLimit = {
  type: "provider.rate-limit",
  message: LIMIT_SENTENCE,
  status: 429,
  response: { body: JSON.stringify({ error: { code: "free_models_limit", message: LIMIT_SENTENCE } }) },
};
const zenLimit = { type: "provider.free-limit", message: "Free usage limit reached.", status: 429 };
const planLimit = { type: "provider.go-limit", message: "OpenCode Go usage limit reached.", status: 429 };

const freeModelsRelay = {
  available: () => true,
  register: vi.fn(async () => ({ baseURL: "http://127.0.0.1:1/c/x/v1", apiKey: "test", release: () => {} })),
  close: () => {},
};

const listZenModels = (...ids: string[]) => replaceDynamicOpenCodeModelDescriptors(ids.map((id) => {
  const openCodeModelId = id.split("/").at(-1)!;
  return createDynamicOpenCodeModelDescriptor(`opencode/${openCodeModelId}`, { openCodeProviderId: "opencode", openCodeModelId });
}));

beforeEach(() => {
  // Chats share a server, so the one an earlier test left would run this test's turns.
  shutdownOpenCodeServers();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
});

afterEach(() => {
  resetOpenCodeZenHealthForTest();
  vi.useRealTimers();
});

const openChat = async (modelId: string) => {
  const events: AgentChatEventEnvelope[] = [];
  const { service } = createService({ freeModelsRelay, onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
  const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "opencode", model: "", modelId });
  return {
    service,
    sessionId,
    texts: () => events.flatMap(({ event }) => event.type === "user_message" && event.deliveryState !== "queued" ? [event.text] : []),
    errors: () => events.flatMap(({ event }) => event.type === "error" ? [event] : []),
    notices: () => events.flatMap(({ event }) => event.type === "system_notice" ? [event.message] : []),
    summary: async () => (await service.getSessionSummary(sessionId))!,
    /** A turn that ends at `error`, with a follow-up queued behind it. */
    async hitLimit(error: unknown, text = "Fix the bug.") {
      await service.runSessionTurn({ sessionId, text: "Start OpenCode." });
      const { client, publish } = mockState.openCodeServer!;
      client.session.inbox = { cancel: vi.fn(async () => ({})) };
      let running: string | null = null;
      const run = async ({ sessionID }: { sessionID: string }) => {
        publish({ type: "session.execution.started", data: { sessionID } });
        running = sessionID;
        return {};
      };
      if (text === "/compact") client.session.compact = vi.fn(run);
      else client.session.prompt.mockImplementationOnce(run);
      const turn = service.runSessionTurn({ sessionId, text }).catch(() => undefined);
      await vi.waitFor(() => expect(running).not.toBeNull());
      client.session.prompt.mockImplementationOnce(async () => ({ id: "inbox-1" }));
      await service.steer({ sessionId, text: "Also fix the tests." });
      publish({ type: "session.execution.failed", data: { sessionID: running, error } });
      await turn;
    },
  };
};

it("keeps the account's consent refusal recoverable in the transcript without retrying a blocked turn", async () => {
  const chat = await openChat(FREE_MODEL_ID);
  try {
    const message = "Turn on DAEX Free Models in DAEX first.";
    await chat.hitLimit({
      type: "provider.permission",
      status: 403,
      message: "Forbidden",
      response: { body: JSON.stringify({ error: { code: "free_models_consent", message } }) },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(chat.errors()).toMatchObject([{ detail: "free_models_consent", message }]);
    expect((await chat.summary()).usageLimitResume ?? null).toBeNull();
    expect(chat.texts()).toEqual(["Start OpenCode.", "Fix the bug."]);
  } finally {
    chat.service.forceDisposeAll();
  }
});

describe("a DAEX Free Model's daily limit", () => {
  it.each([
    ["another free model", OTHER_FREE_MODEL_ID],
    ["a paid model", PAID_MODEL_ID],
  ])("pauses nothing: a switch to %s sends nothing until the person does", async (_label, nextModelId) => {
    const chat = await openChat(FREE_MODEL_ID);
    await chat.hitLimit(freeModelsLimit);

    expect((await chat.summary()).usageLimitResume ?? null).toBeNull();
    // Queued behind a turn that failed: told so, not kept where nothing sends it.
    expect(chat.notices()).toContain("Queued message cancelled because the current turn failed.");
    expect(readPersistedChatState(chat.sessionId).usageLimitHeldSteers).toBeUndefined();

    const before = chat.texts().length;
    await chat.service.updateSession({ sessionId: chat.sessionId, modelId: nextModelId });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(chat.texts().slice(before)).toEqual([]);

    await chat.service.runSessionTurn({ sessionId: chat.sessionId, text: "Fix the bug." });
    expect(chat.texts().slice(before)).toEqual(["Fix the bug."]);
    expect((await chat.summary()).modelId).toBe(nextModelId);
    chat.service.forceDisposeAll();
  });

  it("drops the pause an older build saved there, and sends what that pause held with the next message", async () => {
    const chat = await openChat(FREE_MODEL_ID);
    await chat.service.runSessionTurn({ sessionId: chat.sessionId, text: "Start OpenCode." });
    chat.service.forceDisposeAll();
    writePersistedChatState(chat.sessionId, {
      ...readPersistedChatState(chat.sessionId),
      usageLimitResume: {
        state: "no_reset",
        provider: "opencode",
        fireAt: null,
        resetAt: null,
        scheduleId: null,
        attempts: 0,
        providerDetail: null,
        turnId: "turn-limited",
        updatedAt: new Date().toISOString(),
      },
      usageLimitHeldSteers: [{ steerId: "held-1", text: "Also fix the tests.", reasoningEffort: "high" }],
    });
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({
      // The retry that build armed there too, due after the switch.
      db: createScheduledWorkDb({
        version: 1,
        pausedSessionIds: [],
        schedules: [storedWakeup(chat.sessionId, {
          id: `auto-resume:${chat.sessionId}`,
          source: "auto_resume_limit",
          prompt: "Continue where you stopped.",
          fireAt: Date.now() + 30_000,
        })],
      }).db,
      freeModelsRelay,
      onEvent: (event: AgentChatEventEnvelope) => events.push(event),
    });
    expect((await service.getSessionSummary(chat.sessionId))?.usageLimitResume ?? null).toBeNull();

    await service.updateSession({ sessionId: chat.sessionId, modelId: PAID_MODEL_ID, reasoningEffort: "low" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events.filter(({ event }) => event.type === "user_message")).toEqual([]);

    await service.runSessionTurn({ sessionId: chat.sessionId, text: "Go on." });
    await vi.waitFor(() => expect(JSON.stringify(mockState.openCodeServer!.client.session.prompt.mock.calls)).toContain("Also fix the tests."));
    // Its level was picked for the free model: the switch's own one stands.
    expect((await service.getSessionSummary(chat.sessionId))?.reasoningEffort).toBe("low");
    service.forceDisposeAll();
  });

  it("pauses nothing when it stops a compaction on the last step of a fallback chain", async () => {
    const chat = await openChat(PAID_MODEL_ID);
    chat.service.setFallbackChain({ sessionId: chat.sessionId, chain: { steps: [{ modelId: FREE_MODEL_ID }], end: "stop" } });
    await chat.hitLimit(planLimit);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await chat.summary()).modelId).toBe(FREE_MODEL_ID);

    await chat.hitLimit(freeModelsLimit, "/compact");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(readPersistedChatState(chat.sessionId).usageLimitHeldSteers).toBeUndefined();

    const before = chat.texts().length;
    await chat.service.updateSession({ sessionId: chat.sessionId, modelId: "opencode/anthropic/claude-sonnet-5" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(chat.texts().slice(before)).toEqual([]);
    chat.service.forceDisposeAll();
  });

  it("still moves the chat and its queue down its fallback chain", async () => {
    const chat = await openChat(FREE_MODEL_ID);
    chat.service.setFallbackChain({ sessionId: chat.sessionId, chain: { steps: [{ modelId: PAID_MODEL_ID }], end: "stop" } });
    await chat.hitLimit(freeModelsLimit);
    await vi.advanceTimersByTimeAsync(5_000);

    expect((await chat.summary()).modelId).toBe(PAID_MODEL_ID);
    expect(chat.texts()).toContain("Also fix the tests.");
    expect(chat.notices()).not.toContain("Queued message cancelled because the current turn failed.");
    chat.service.forceDisposeAll();
  });

  it.each([
    ["a paid plan", PAID_MODEL_ID, planLimit],
    ["OpenCode Zen", ZEN_MODEL_ID, zenLimit],
  ])("leaves the pause at %s's limit as it was: the queue waits for the switch", async (_label, modelId, error) => {
    const chat = await openChat(modelId);
    await chat.hitLimit(error);
    expect((await chat.summary()).usageLimitResume).toMatchObject({ state: "no_reset" });
    expect(chat.texts()).not.toContain("Also fix the tests.");

    await chat.service.updateSession({ sessionId: chat.sessionId, modelId: "opencode/anthropic/claude-sonnet-5" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(chat.texts().at(-1)).toBe("Also fix the tests.");
    chat.service.forceDisposeAll();
  });
});

describe("the first turn of a chat on an OpenCode Zen model that is known not to answer", () => {
  it.each([
    ["left Zen's list", () => listZenModels(OTHER_ZEN_MODEL_ID)],
    ["was busy a moment ago", () => {
      listZenModels(ZEN_MODEL_ID, OTHER_ZEN_MODEL_ID);
      markOpenCodeZenModelUnhealthy(ZEN_MODEL_ID, "rate_limit");
    }],
  ])("runs on another one when it %s", async (_label, makeUnhealthy) => {
    makeUnhealthy();
    const chat = await openChat(ZEN_MODEL_ID);
    await chat.service.runSessionTurn({ sessionId: chat.sessionId, text: "Fix the bug." });

    expect((await chat.summary()).modelId).toBe(OTHER_ZEN_MODEL_ID);
    const { client } = mockState.openCodeServer!;
    expect(client.session.switchModel.mock.lastCall?.[0].model).toMatchObject({ providerID: "opencode", id: "second-free" });
    expect(client.session.prompt).toHaveBeenCalledTimes(1);
    expect(chat.texts()).toEqual(["Fix the bug."]);
    chat.service.forceDisposeAll();
  });

  it("tries each other one once, in the same turn, when every one answers that it is busy", async () => {
    listZenModels(ZEN_MODEL_ID, OTHER_ZEN_MODEL_ID, THIRD_ZEN_MODEL_ID);
    // Busy too, so the retry's pick is one the start of a turn would move off again.
    for (const id of [OTHER_ZEN_MODEL_ID, THIRD_ZEN_MODEL_ID]) markOpenCodeZenModelUnhealthy(id, "rate_limit");
    const chat = await openChat(ZEN_MODEL_ID);
    mockState.openCodePromptError = Object.assign(new Error(zenLimit.message), zenLimit);
    await chat.service.runSessionTurn({ sessionId: chat.sessionId, text: "Fix the bug." }).catch(() => undefined);

    const { client } = mockState.openCodeServer!;
    expect(client.session.prompt).toHaveBeenCalledTimes(3);
    expect(chat.notices().filter((message) => message.includes("trying"))).toHaveLength(2);
    expect(chat.notices().filter((message) => message.includes("isn't available right now"))).toEqual([]);
    chat.service.forceDisposeAll();
  });
});

it("spaces out repeated Zen limits on a five-minute routine and recovers without a reply", async () => {
  vi.setSystemTime(SCHEDULE_TEST_START);
  listZenModels(ZEN_MODEL_ID, OTHER_ZEN_MODEL_ID);
  const chat = await openChat(ZEN_MODEL_ID);
  const { service, sessionId } = chat;
  const { item } = await service.createScheduledWork({ sessionId, cron: "*/5 * * * *", prompt: "Check CI." });
  const nextMinute = async () => {
    const row = (await service.listScheduledWork({ sessionId })).find((entry) => entry.id === item.id)!;
    return (Date.parse(row.nextRunAt!) - SCHEDULE_TEST_START) / 60_000;
  };
  mockState.openCodePromptError = Object.assign(new Error(zenLimit.message), zenLimit);
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  // Two model attempts per wake still make one failed turn.
  expect(chat.texts()).toHaveLength(3);
  expect(await nextMinute()).toBe(45);
  expect(chat.errors().at(-1)?.errorInfo).toMatchObject({ category: "rate_limit", scheduledRoutineId: item.id });
  expect((await chat.summary()).usageLimitResume ?? null).toBeNull();
  await vi.advanceTimersByTimeAsync(29 * 60_000);
  expect(chat.texts()).toHaveLength(3);
  mockState.openCodePromptError = null;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(chat.texts()).toHaveLength(4);
  expect(await nextMinute()).toBe(50);
  service.forceDisposeAll();
});

it("does not count a routine as empty when an earlier Zen attempt produced tokens", async () => {
  vi.setSystemTime(SCHEDULE_TEST_START);
  listZenModels(ZEN_MODEL_ID, OTHER_ZEN_MODEL_ID);
  const chat = await openChat(ZEN_MODEL_ID);
  const { service, sessionId } = chat;
  await service.runSessionTurn({ sessionId, text: "Start OpenCode." });
  const { client, publish } = mockState.openCodeServer!;
  client.session.prompt.mockImplementationOnce(async ({ sessionID }: { sessionID: string }) => {
    publish({ type: "session.execution.started", data: { sessionID } });
    publish({ type: "session.step.failed", data: {
      sessionID, assistantMessageID: "first", tokens: { input: 10, output: 5 }, error: zenLimit,
    } });
    publish({ type: "session.execution.failed", data: { sessionID, error: zenLimit } });
    return {};
  });
  mockState.openCodePromptError = Object.assign(new Error(zenLimit.message), zenLimit);
  await service.createScheduledWork({ sessionId, cron: "*/5 * * * *", prompt: "Check CI." });
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect((await chat.summary()).modelId).toBe(OTHER_ZEN_MODEL_ID);
  expect(chat.errors().at(-1)?.errorInfo).toMatchObject({ category: "rate_limit" });
  expect(chat.errors().at(-1)?.errorInfo).not.toHaveProperty("scheduledRoutineId");
  service.forceDisposeAll();
});

it.each([false, true])("leaves a Zen reset to the routine without a continuation (exhausted chain: %s)", async (chain) => {
  vi.setSystemTime(SCHEDULE_TEST_START);
  listZenModels(ZEN_MODEL_ID);
  const chat = await openChat(chain ? PAID_MODEL_ID : ZEN_MODEL_ID);
  const { service, sessionId } = chat;
  if (chain) {
    // Reach the final step through a real, eligible move before scheduling.
    service.setFallbackChain({ sessionId, chain: { steps: [{ modelId: ZEN_MODEL_ID }], end: "wait" } });
    await chat.hitLimit(planLimit);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await chat.summary()).modelId).toBe(ZEN_MODEL_ID);
  }
  const before = chat.texts().length;
  const { item } = await service.createScheduledWork({ sessionId, cron: "*/5 * * * *", prompt: "Check CI." });
  mockState.openCodePromptError = Object.assign(new Error(zenLimit.message), zenLimit, { retryAfterMs: 32 * 60_000 });
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  expect((await chat.summary()).usageLimitResume ?? null).toBeNull();
  expect(await service.listScheduledWork({ sessionId })).toMatchObject([
    { id: item.id, nextRunAt: new Date(SCHEDULE_TEST_START + 50 * 60_000).toISOString() },
  ]);
  // An unsuccessful manual attempt cannot bring the next timer forward.
  mockState.openCodePromptError = new Error("Network unavailable");
  await expect(service.runScheduledWorkNow({ sessionId, scheduleId: item.id, requestedBy: "person" }))
    .resolves.toMatchObject({ fired: true });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await service.listScheduledWork({ sessionId })).toMatchObject([
    { id: item.id, nextRunAt: new Date(SCHEDULE_TEST_START + 50 * 60_000).toISOString() },
  ]);
  mockState.openCodePromptError = null;
  await service.updateSession({ sessionId, modelId: PAID_MODEL_ID });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(chat.texts().slice(before)).toHaveLength(4);
  await expect(service.runScheduledWorkNow({ sessionId, scheduleId: item.id, requestedBy: "person" }))
    .resolves.toMatchObject({ fired: true });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(chat.texts().slice(before)).toHaveLength(5);
  expect(await service.listScheduledWork({ sessionId })).toMatchObject([
    { id: item.id, nextRunAt: new Date(SCHEDULE_TEST_START + 20 * 60_000).toISOString() },
  ]);
  service.forceDisposeAll();
});
