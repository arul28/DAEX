import {
  AgentChatCreateArgs,
  AgentChatEventEnvelope,
  buildCodingAgentSystemPrompt,
  createAgentChatService,
  createService,
  fs,
  mockState,
  path,
  readPersistedChatState,
  tmpRoot,
  waitForCondition,
  waitForEvent,
  waitForSessionTitle,
  writePersistedChatState,
} from "./agentChatService.testHarness";
import { describe, expect, it, test, vi } from "vitest";
import { QUESTION_DECLINED_MODEL_MESSAGE } from "../../../shared/pendingInputAnswers";

describe("createAgentChatService", () => {
  it("configures a new Droid SDK session with the selected model before prompting", async () => {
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

    await service.sendMessage({
      sessionId: session.id,
      text: "Use the selected Droid model.",
    }, { awaitDispatch: true });

    const doneEvent = await waitForEvent(
      events,
      (event): event is AgentChatEventEnvelope & {
        event: Extract<AgentChatEventEnvelope["event"], { type: "done" }>;
      } => event.event.type === "done" && event.sessionId === session.id,
    );
    const updated = await service.getSessionSummary(session.id);

    expect(mockState.droidAcquireCalls[0]?.settings).toMatchObject({
      modelId: "custom:claude-sonnet-5-thinking-32000",
    });
    expect(mockState.droidAcquireCalls[0]?.baseEnv).toEqual(expect.objectContaining({
      ADE_DEFAULT_ROLE: "agent",
      ADE_CHAT_SESSION_ID: session.id,
      ADE_LANE_ID: "lane-1",
      ADE_PROJECT_ROOT: tmpRoot,
    }));
    expect(mockState.droidSettingsUpdates.at(-1)).toMatchObject({
      modelId: "custom:claude-sonnet-5-thinking-32000",
      interactionMode: "auto",
    });
    expect(mockState.droidPromptCalls[0]?.settings).toMatchObject({
      modelId: "custom:claude-sonnet-5-thinking-32000",
    });
    expect(vi.mocked(buildCodingAgentSystemPrompt)).toHaveBeenCalledWith(expect.objectContaining({
      runtime: "droid-sdk",
      mode: "coding",
    }));
    // ADE's framing belongs to the Droid session and stays out of repeated turns.
    const firstPrompt = String(mockState.droidPromptCalls[0]?.promptText ?? "");
    const sessionFraming = String(mockState.droidPooled?.systemPromptAppend ?? "");
    expect(sessionFraming.length).toBeGreaterThan(0);
    expect(firstPrompt).not.toContain(sessionFraming);
    expect(firstPrompt).toContain("Use the selected Droid model.");
    const settingsOrder = mockState.droidPooled.updateSettings.mock.invocationCallOrder[0];
    const firstPromptOrder = mockState.droidPooled.sendPrompt.mock.invocationCallOrder[0];
    expect(settingsOrder).toBeDefined();
    expect(firstPromptOrder).toBeDefined();
    expect(settingsOrder).toBeLessThan(firstPromptOrder!);
    expect(updated?.model).toBe("custom:claude-sonnet-5-thinking-32000");
    expect(updated?.modelId).toBe("droid/custom:claude-sonnet-5-thinking-32000");
    expect(doneEvent.event.model).toBe("custom:claude-sonnet-5-thinking-32000");
    expect(doneEvent.event.modelId).toBe("droid/custom:claude-sonnet-5-thinking-32000");
  });

  // Droid's AskUser card waits in the chat's own card map, not the permission
  // waiters, so a Stop that settled only those left it open and Droid waiting.
  it("closes an open Droid AskUser card on Stop and tells Droid it was cancelled", async () => {
    let finishTurn = () => {};
    mockState.droidPromptGate = new Promise<void>((resolve) => { finishTurn = resolve; });
    const { service } = createService();
    const session = await service.createSession({
      laneId: "lane-1",
      provider: "droid",
      model: "custom:claude-sonnet-5-thinking-32000",
      modelId: "droid/custom:claude-sonnet-5-thinking-32000",
    });
    try {
      const turnPromise = service.sendMessage({ sessionId: session.id, text: "Ask me something." }, { awaitDispatch: true });
      await vi.waitFor(() => {
        expect(mockState.droidPromptCalls.length).toBeGreaterThan(0);
        expect(typeof mockState.droidPooled?.bridge.onAskUserRequest).toBe("function");
      });
      const askResponse = mockState.droidPooled.bridge.onAskUserRequest({
        id: "droid-ask-1",
        toolCallId: "tool-ask-1",
        title: "Pick one",
        questions: [{ id: "q1", question: "Which database?", options: [{ label: "Postgres", value: "Postgres" }] }],
        raw: {},
      });
      await vi.waitFor(() => {
        expect(service.listPendingInputs({ sessionId: session.id }).requests).toHaveLength(1);
      });

      await service.interrupt({ sessionId: session.id });

      expect(service.listPendingInputs({ sessionId: session.id }).requests).toEqual([]);
      await expect(askResponse).resolves.toEqual(expect.objectContaining({ cancelled: true }));
      finishTurn();
      await turnPromise.catch(() => undefined);
    } finally {
      finishTurn();
    }
  });

  it.each([
    ["an accept", { decision: "accept" }, "proceed_once"],
    ["an accept with a typed refusal", { decision: "accept", responseText: "cancel" }, "cancel"],
    ["an allow pick with a typed refusal", { decision: "accept", answers: { decision: "proceed_once" }, responseText: "cancel" }, "cancel"],
    ["a retry with an explicit remembered pick", { decision: "accept", answers: { decision: "proceed_always" } }, "proceed_always"],
    ["a decline with an allow pick", { decision: "decline", answers: { decision: ["proceed_once"] } }, "cancel"],
  ] as const)("lists and resolves a live Droid SDK permission card on %s", async (_label, reply, selectedOption) => {
    let finishTurn = () => {};
    mockState.droidPromptGate = new Promise<void>((resolve) => { finishTurn = resolve; });
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const session = await service.createSession({
      laneId: "lane-1", provider: "droid",
      model: "custom:claude-sonnet-5-thinking-32000", modelId: "droid/custom:claude-sonnet-5-thinking-32000",
    });

    try {
      const turnPromise = service.sendMessage({
        sessionId: session.id,
        text: "Read a file that needs permission.",
      }, { awaitDispatch: true });
      await vi.waitFor(() => {
        expect(mockState.droidPromptCalls.length).toBeGreaterThan(0);
        expect(typeof mockState.droidPooled?.bridge.onPermissionRequest).toBe("function");
      });

      const itemId = "droid-permission-card";
      const remembered = selectedOption === "proceed_always";
      const allow = remembered ? { label: "Always allow", value: "proceed_always" } : { label: "Allow once", value: "proceed_once" };
      const permissionResponse = mockState.droidPooled.bridge.onPermissionRequest({
        id: itemId,
        title: "Read file",
        summary: "Read README.md",
        toolName: "Read",
        toolInput: { filePath: "README.md" },
        toolUseIds: ["tool-use-1"],
        options: [allow, { label: "Cancel", value: "cancel" }],
        raw: { filePath: "README.md" },
      });
      const receipts = () => events.flatMap(({ event }) =>
        event.type === "pending_input_resolved" && event.itemId === itemId ? [event.resolution] : []);
      if (remembered) {
        await expect(service.respondToInput({ sessionId: session.id, itemId, decision: "accept" }))
          .rejects.toMatchObject({ adeExpected: "user" });
        await expect(service.respondToInput({ sessionId: session.id, itemId, decision: "accept", responseText: "proceed_always" }))
          .rejects.toMatchObject({ adeExpected: "user" });
        expect(receipts()).toEqual([]);
      }
      expect(service.listPendingInputs({ sessionId: session.id }).requests).toEqual([
        expect.objectContaining({
          itemId, source: "droid", kind: "permissions", blocking: true,
          options: expect.arrayContaining([expect.objectContaining(allow)]),
        }),
      ]);
      await service.respondToInput({ sessionId: session.id, itemId, ...reply } as Parameters<typeof service.respondToInput>[0]);
      await expect(permissionResponse).resolves.toEqual({ selectedOption });
      expect(receipts()).toEqual([selectedOption === "cancel" ? "declined" : "accepted"]);
      expect(service.listPendingInputs({ sessionId: session.id }).requests).toEqual([]);
      finishTurn();
      await expect(turnPromise).resolves.toBeUndefined();
    } finally {
      finishTurn();
    }
  });

  it("sends Droid screenshots as attachment paths over worker IPC", async () => {
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({
      onEvent: (event: AgentChatEventEnvelope) => events.push(event),
    });
    const imagePath = path.join(tmpRoot, "droid-shot.png");
    fs.writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const session = await service.createSession({
      laneId: "lane-1",
      provider: "droid",
      model: "custom:claude-sonnet-5-thinking-32000",
      modelId: "droid/custom:claude-sonnet-5-thinking-32000",
    });

    await service.sendMessage({
      sessionId: session.id,
      text: "Look at this screenshot.",
      attachments: [{ path: imagePath, type: "image" }],
    }, { awaitDispatch: true });

    await waitForEvent(
      events,
      (event): event is AgentChatEventEnvelope & {
        event: Extract<AgentChatEventEnvelope["event"], { type: "done" }>;
      } => event.event.type === "done" && event.sessionId === session.id,
    );

    const sentImages = mockState.droidPromptCalls[0]?.images as Array<{
      path?: string;
      data?: string;
      mimeType?: string;
      rootPath?: string;
    }> | undefined;
    expect(sentImages).toHaveLength(1);
    expect(sentImages?.[0]?.data).toBeUndefined();
    expect(sentImages?.[0]?.mimeType).toBe("image/png");
    expect(sentImages?.[0]?.rootPath).toBe(tmpRoot);
    expect(path.basename(sentImages?.[0]?.path ?? "")).toBe("droid-shot.png");
    expect(String(mockState.droidPromptCalls[0]?.promptText ?? "")).toContain("Look at this screenshot.");
    expect(String(mockState.droidPromptCalls[0]?.promptText ?? "")).not.toMatch(/iVBORw0KGgo/u);
  });

  it("uses Droid spec mode for ADE plan mode", async () => {
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({
      onEvent: (event: AgentChatEventEnvelope) => events.push(event),
    });

    const session = await service.createSession({
      laneId: "lane-1",
      provider: "droid",
      model: "custom:claude-sonnet-5-thinking-32000",
      modelId: "droid/custom:claude-sonnet-5-thinking-32000",
      interactionMode: "plan",
    });

    await service.sendMessage({
      sessionId: session.id,
      text: "Draft a Droid spec.",
    }, { awaitDispatch: true });

    await waitForEvent(
      events,
      (event): event is AgentChatEventEnvelope => event.event.type === "done" && event.sessionId === session.id,
    );

    expect(mockState.droidAcquireCalls[0]?.settings).toMatchObject({
      modelId: "custom:claude-sonnet-5-thinking-32000",
      interactionMode: "spec",
      specModeModelId: "custom:claude-sonnet-5-thinking-32000",
    });
    expect(mockState.droidSettingsUpdates.at(-1)).toMatchObject({
      modelId: "custom:claude-sonnet-5-thinking-32000",
      interactionMode: "spec",
      specModeModelId: "custom:claude-sonnet-5-thinking-32000",
    });
  });

  it("resumes a Droid SDK session and applies the selected model during warmup", async () => {
    const { service } = createService();

    const session = await service.createSession({
      laneId: "lane-1",
      provider: "droid",
      model: "custom:claude-sonnet-5-thinking-32000",
      modelId: "droid/custom:claude-sonnet-5-thinking-32000",
    });

    const persisted = readPersistedChatState(session.id);
    writePersistedChatState(session.id, {
      ...persisted,
      droidSdkSessionId: "persisted-droid-session-1",
    });

    await service.warmupModel({
      sessionId: session.id,
      modelId: "droid/custom:claude-sonnet-5-thinking-32000",
    });

    const updated = await service.getSessionSummary(session.id);

    expect(mockState.droidAcquireCalls[0]).toMatchObject({
      resumeSessionId: "persisted-droid-session-1",
      workspacePath: fs.realpathSync(tmpRoot),
    });
    expect(mockState.droidSettingsUpdates.at(-1)).toMatchObject({
      modelId: "custom:claude-sonnet-5-thinking-32000",
    });
    expect(mockState.droidNewSessionCalls).toHaveLength(0);
    expect(updated?.model).toBe("custom:claude-sonnet-5-thinking-32000");
    expect(updated?.modelId).toBe("droid/custom:claude-sonnet-5-thinking-32000");
  });

  it("moves a Droid chat to the session its compaction returns", async () => {
    // droid-sdk 0.11 `compact()` retires the session it compacts. A chat that
    // kept the old id would resume a retired session after a restart.
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const session = await service.createSession({
      laneId: "lane-1",
      provider: "droid",
      model: "custom:claude-sonnet-5-thinking-32000",
      modelId: "droid/custom:claude-sonnet-5-thinking-32000",
    });
    await service.warmupModel({ sessionId: session.id, modelId: "droid/custom:claude-sonnet-5-thinking-32000" });
    const firstSessionId = mockState.droidPooled.sdkSessionId;
    mockState.droidPooled.request.mockImplementation(async (type: string) =>
      type === "compact" ? { newSessionId: "droid-compacted-1", removedCount: 4 } : null);

    await service.sendMessage({ sessionId: session.id, text: "/compact" }, { awaitDispatch: true });

    expect(mockState.droidPooled.request).toHaveBeenCalledWith("compact", {});
    expect(readPersistedChatState(session.id).droidSdkSessionId).toBe("droid-compacted-1");
    expect(readPersistedChatState(session.id).droidSdkSessionId).not.toBe(firstSessionId);
    // The pooled worker's record follows too, so a reused worker is not
    // judged to be on the wrong session.
    expect(mockState.droidPooled.sdkSessionId).toBe("droid-compacted-1");
    expect(events.some((event) => event.event.type === "context_compact" && event.event.state === "completed")).toBe(true);
  });

  it("surfaces structured Droid SDK failures without collapsing them to [object Object]", async () => {
    const events: AgentChatEventEnvelope[] = [];
    mockState.droidPromptError = {
      code: -32603,
      message: "Connection error.",
      data: "This might be a network issue. Please check your internet connection.",
    };

    const { service } = createService({
      onEvent: (event: AgentChatEventEnvelope) => events.push(event),
    });

    const session = await service.createSession({
      laneId: "lane-1",
      provider: "droid",
      model: "custom:claude-sonnet-5-thinking-32000",
      modelId: "droid/custom:claude-sonnet-5-thinking-32000",
    });

    await service.sendMessage({
      sessionId: session.id,
      text: "test",
    }, { awaitDispatch: true });

    const errorEvent = await waitForEvent(
      events,
      (event): event is AgentChatEventEnvelope & {
        event: Extract<AgentChatEventEnvelope["event"], { type: "error" }>;
      } => event.event.type === "error" && event.sessionId === session.id,
    );

    expect(errorEvent.event.message).toBe("Connection error.");
    expect(errorEvent.event.detail).toContain("network issue");
    expect(errorEvent.event.errorInfo).toMatchObject({
      category: "network",
      provider: "Factory Droid",
    });
  });
});
