import {
  type AgentChatEventEnvelope,
  createService,
  flushAllQueuedTranscriptWrites,
  installRealTranscriptParser,
  fs,
  mockState,
  parseAgentChatTranscript,
  path,
  readPersistedChatState,
  writePersistedChatState,
  writeTestTranscriptEnvelopes,
  tmpHomeRoot,
  tmpRoot,
  waitFor,
} from "./agentChatService.testHarness";
import { describe, expect, it, vi } from "vitest";
import { AdeExpectedError } from "../../../shared/expectedError";
import { QUESTION_SKIPPED_FOR_REPLY_ANSWER } from "../../../shared/pendingInputAnswers";
import type { AgentChatApprovalDecision } from "../../../shared/types/chat";
import { connectSentry } from "../../../shared/sentry/capture";
import { createDynamicAcpModelDescriptor, replaceDynamicAcpModelDescriptors, replaceDynamicCopilotModelDescriptors } from "../../../shared/modelRegistry";
import * as acpModelDiscovery from "./acpHost/acpModelDiscovery";
import { copilotSdkModelDescriptors, invalidateCopilotModelCatalogCache, writeCopilotModelCatalogCache } from "./copilotModelsDiscovery";
import { acquireCopilotSdkConnection } from "./copilotSdkPool";
import * as harnessLaunch from "./harnessPresetLaunch";
import { SIDE_CHAT_READ_ONLY_MESSAGE } from "../../../shared/sideChat";
import { collapseChatTranscriptEvents } from "../../../renderer/components/chat/chatTranscriptRows";

// ---------------------------------------------------------------------------
// GitHub Copilot (SDK provider)
// ---------------------------------------------------------------------------
//
// The SDK worker is faked at its pool. Copilot asks ADE about every tool call
// through `bridge.onPermissionRequest`, and the answer goes straight back to
// Copilot: an approval mapped the wrong way silently denies or silently runs.

type CopilotLevel = "ask" | "assisted" | "auto-edit" | "full-auto" | "plan";

/** The harness's fake pool, read before any test resets the mock. */
const openCopilotPool = vi.mocked(acquireCopilotSdkConnection).getMockImplementation()!;

async function openCopilotChat(
  level: CopilotLevel,
  options: { permissionPolicy?: Record<string, unknown>; onCopilotSessionRecovery?: (event: { outcome: string }) => void } = {},
) {
  const events: AgentChatEventEnvelope[] = [];
  const harness = createService({
    onEvent: (event: AgentChatEventEnvelope) => events.push(event),
    ...(options.onCopilotSessionRecovery ? { onCopilotSessionRecovery: options.onCopilotSessionRecovery } : {}),
  });
  const session = await harness.service.createSession({
    laneId: "lane-1",
    provider: "copilot",
    model: "auto",
    modelId: "github-copilot/auto",
    copilotPermissionMode: level,
    ...(options.permissionPolicy ? { surface: "personal", permissionPolicy: options.permissionPolicy } : {}),
  } as never);
  // A first turn opens the runtime, which wires the bridge Copilot calls.
  await harness.service.sendMessage({ sessionId: session.id, text: "hi" });
  await waitFor(() => events.some((envelope) => envelope.event.type === "done"));
  const bridge = mockState.copilotPooled.bridge;
  const ask = (request: Record<string, unknown>) => bridge.onPermissionRequest(session.id, "waiter-1", request);
  const cards = () => events.filter((envelope) => envelope.event.type === "approval_request");
  return { harness, session, ask, cards, events };
}

describe("copilot chat runtime", () => {
  it.each(["automatic", "disabled", "explicit"])("keeps the %s Copilot billing choice across a restart", async choice => {
    vi.stubEnv("COPILOT_HOME", tmpHomeRoot);
    vi.stubEnv("GH_CONFIG_DIR", tmpHomeRoot);
    vi.stubEnv("COPILOT_GITHUB_TOKEN", "");
    const keys = await import("../ai/apiKeyStore");
    const summary = vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue({
      provider: "copilot", credentialId: "default", label: "PAT", source: "store", createdAt: "", updatedAt: "",
      useWhenSignedOut: true, useForCloudChats: true,
    });
    const key = vi.spyOn(keys, "getApiCredentialKey").mockReturnValue("stored-pat");
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    try {
      const session = await service.createSession({
        laneId: "lane-1", provider: "copilot", model: "auto", modelId: "github-copilot/auto",
        disableAutomaticApiKey: choice !== "automatic", ...(choice === "explicit" ? { credentialId: "default" } : {}),
      });
      const sessionId = session.id;
      await service.sendMessage({ sessionId, text: "hello" });
      await waitFor(() => events.some(e => e.sessionId === sessionId && e.event.type === "done"));
      const expected = choice === "disabled" ? { mode: "none" } : { mode: "token", token: "stored-pat" };
      expect(vi.mocked(acquireCopilotSdkConnection).mock.calls.at(-1)?.[0].githubAuth).toEqual(expected);
      expect(readPersistedChatState(sessionId).credentialId).toBe(choice === "disabled" ? undefined : "default");
      service.forceDisposeAll();
      const { service: reopened } = createService();
      vi.mocked(acquireCopilotSdkConnection).mockClear();
      await reopened.resumeSession({ sessionId });
      await reopened.sendMessage({ sessionId, text: "again" });
      await waitFor(() => vi.mocked(acquireCopilotSdkConnection).mock.calls.length > 0);
      expect(vi.mocked(acquireCopilotSdkConnection).mock.calls.at(-1)?.[0].githubAuth).toEqual(expected);
    } finally {
      key.mockRestore();
      summary.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it.each(["credentialId", "presetId"] as const)("honors a fork's GitHub account over its source %s", async field => {
    const { service } = createService();
    const route = vi.spyOn(harnessLaunch, "resolveLaunchBrain").mockReturnValue({
      status: "ready", provider: "copilot", presetId: null, model: "auto", passthroughModelId: true, env: {},
    });
    const auth = await import("../ai/copilotAccountAuth");
    const resolve = vi.spyOn(auth, "resolveCopilotSessionAuth").mockResolvedValue({
      kind: "oauth", githubUserId: 42, login: "work", source: "copilot_app",
      acquireToken: async () => ({ accessToken: "test", expiresInSec: 7200 }),
    });
    try {
      const source = await service.createSession({
        laneId: "lane-1", provider: "copilot", model: "auto", modelId: "github-copilot/auto", [field]: "work",
      });
      expect(source[field]).toBe("work");
      writeTestTranscriptEnvelopes(source.id, [
        { sessionId: source.id, timestamp: "2026-07-10T11:01:00Z", event: { type: "user_message", messageId: "m1", text: "Review", turnId: "t1" } },
        { sessionId: source.id, timestamp: "2026-07-10T11:01:01Z", event: { type: "done", turnId: "t1", status: "completed" } },
      ] as AgentChatEventEnvelope[]);
      const { session } = await service.handoffSession({
        sourceSessionId: source.id, mode: "fork", targetModelId: "github-copilot/auto", githubUserId: 42,
      });
      expect(session.githubUserId).toBe(42);
      expect(session.credentialId).toBeUndefined();
      expect(session.presetId).toBeUndefined();
    } finally {
      resolve.mockRestore();
      route.mockRestore();
    }
  });

  it("pins the Copilot account on handoff, inherits it on fork and restores it only with its parked thread", async () => {
    installRealTranscriptParser();
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const auth = await import("../ai/copilotAccountAuth");
    const resolve = vi.spyOn(auth, "resolveCopilotSessionAuth").mockImplementation(async options => options?.githubUserId === 42
      ? { kind: "oauth", githubUserId: 42, login: "work", source: "copilot_app",
          acquireToken: async () => ({ accessToken: "test", expiresInSec: 7200 }) }
      : { kind: "none" });
    try {
      const source = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.5", modelId: "openai/gpt-5.5" });
      writeTestTranscriptEnvelopes(source.id, [
        { sessionId: source.id, timestamp: "2026-07-10T11:01:00Z", event: { type: "user_message", messageId: "m1", text: "Study the route.", turnId: "t1" } },
        { sessionId: source.id, timestamp: "2026-07-10T11:01:01Z", event: { type: "done", turnId: "t1", status: "completed" } },
      ] as AgentChatEventEnvelope[]);
      const { session } = await service.handoffSession({
        sourceSessionId: source.id, mode: "fork", targetModelId: "github-copilot/auto", githubUserId: 42,
      });
      expect(session.githubUserId).toBe(42);
      await service.sendMessage({ sessionId: session.id, text: "Continue." });
      await waitFor(() => events.some(e => e.sessionId === session.id && e.event.type === "done"));
      expect(readPersistedChatState(session.id)?.githubUserId).toBe(42);
      const fork = await service.handoffSession({ sourceSessionId: session.id, mode: "fork", targetModelId: "github-copilot/auto" });
      expect(fork.session.githubUserId).toBe(42);
      expect(readPersistedChatState(fork.session.id)?.githubUserId).toBe(42);
      const outgoing = await service.updateSession({ sessionId: session.id, modelId: "openai/gpt-5.5" });
      expect(outgoing.githubUserId).toBeUndefined();
      expect(readPersistedChatState(session.id)?.githubUserId).toBeUndefined();
      expect((await service.getSessionSummary(session.id))?.githubUserId).toBeUndefined();
      const parked = readPersistedChatState(session.id).parkedProviderThreads?.copilot;
      expect(parked).toMatchObject({ githubUserId: 42 });
      service.forceDisposeAll();
      await flushAllQueuedTranscriptWrites();
      const { service: reopened } = createService();
      await reopened.resumeSession({ sessionId: session.id });
      // An explicit GitHub pick takes the current default account. The parked
      // SDK session continues only because that is the same account.
      resolve.mockResolvedValueOnce({
        kind: "oauth", githubUserId: 42, login: "work", source: "copilot_app",
        acquireToken: async () => ({ accessToken: "test", expiresInSec: 7200 }),
      });
      const returned = await reopened.updateSession({
        sessionId: session.id, modelId: "github-copilot/auto", connection: { id: "account:github" },
      });
      expect(returned.githubUserId).toBe(42);
      expect(readPersistedChatState(session.id)).toMatchObject({ githubUserId: 42, copilotSdkSessionId: parked.ref });
    } finally {
      resolve.mockRestore();
    }
  });

  async function openAutoSwitch() {
    const { harness: { service }, session: { id: sessionId }, events } = await openCopilotChat("ask");
    const { bridge } = mockState.copilotPooled;
    const start = (message: string) => {
      bridge.onEvent(sessionId, { type: "user.message", data: { content: "Continue" } });
      bridge.onEvent(sessionId, { type: "session.error", data: { eligibleForAutoSwitch: true, message } });
    };
    const idle = async () => {
      const done = () => events.filter(({ event }) => event.type === "done").length;
      const before = done();
      bridge.onEvent(sessionId, { type: "session.idle", data: {} });
      await waitFor(() => done() > before);
    };
    const errors = () => events.flatMap(({ event }) => event.type === "error" ? [event.message] : []);
    start("First limit");
    const result = bridge.onAutoModeSwitchRequest(sessionId, "auto", { retryAfterSeconds: 30 });
    const pending = () => service.listPendingInputs({ sessionId }).requests[0];
    await waitFor(() => Boolean(pending()));
    expect(pending()).toMatchObject({
      allowsFreeform: false,
      questions: [{ id: "copilot-auto-switch", allowsFreeform: false, options: [{ value: "yes" }, { value: "no" }] }],
    });
    const itemId = pending()!.requestId;
    expect(errors()).toEqual([]);
    return { service, sessionId, itemId, result, errors, start, idle };
  }

  it.each<[AgentChatApprovalDecision, string | string[] | null, string | null, "yes" | "no"]>([
    ["accept", "yes", null, "yes"],
    ["accept", ["yes"], null, "yes"],
    ["accept_for_session", "yes", null, "yes"],
    ["accept", ["yes", "no"], null, "no"],
    ["accept", ["yes", "yes"], null, "no"],
    ["accept", ["yes", "only later"], null, "no"],
    ["accept", "yes", "no", "no"],
    ["accept", "yes", "later", "no"],
    ["accept", " yes ", null, "no"],
    ["accept", "no", null, "no"],
    ["accept", "no", "yes", "no"],
    ["decline", "yes", null, "no"],
    ["cancel", ["yes"], null, "no"],
    ["accept", null, "yes", "no"],
    ["accept", QUESTION_SKIPPED_FOR_REPLY_ANSWER, null, "no"],
  ])("answers Auto on %s with pick %s and note %s", async (decision, pick, responseText, expected) => {
    const { service, sessionId, itemId, result, errors, idle } = await openAutoSwitch();
    await service.respondToInput({
      sessionId, itemId, decision, responseText,
      ...(pick === null ? {} : { answers: { "copilot-auto-switch": pick } }),
    });
    await expect(result).resolves.toBe(expected);
    expect(errors()).toEqual(expected === "yes" ? [] : ["First limit"]);
    await idle();
    expect(errors()).toEqual(expected === "yes" ? [] : ["First limit"]);
  });

  it("refuses an open Auto prompt and any new one on an interrupted turn", async () => {
    const { service, sessionId, result, errors, idle } = await openAutoSwitch();
    await service.interrupt({ sessionId });
    await expect(result).resolves.toBe("no");
    const late = mockState.copilotPooled.bridge.onAutoModeSwitchRequest(sessionId, "late", {});
    expect(service.listPendingInputs({ sessionId }).requests).toEqual([]);
    await expect(late).resolves.toBe("no");
    await idle();
    expect(errors()).toEqual([]);
  });

  it("keeps a late Auto yes from consuming the next turn's rate limit", async () => {
    const { service, sessionId, itemId, result, errors, start, idle } = await openAutoSwitch();
    await idle();
    start("Second limit");
    await service.respondToInput({ sessionId, itemId, decision: "accept", answers: { "copilot-auto-switch": "yes" } });
    await expect(result).resolves.toBe("no");
    expect(errors()).toEqual(["First limit"]);
    await idle();
    expect(errors()).toEqual(["First limit", "Second limit"]);
  });

  it.each(["keep", "agent", "convert", "timeout"])("only spends a Copilot history conversion request with personal consent (%s)", async (answer) => {
    replaceDynamicCopilotModelDescriptors(copilotSdkModelDescriptors([{ id: "other", name: "Other" }]));
    const { harness: { service }, session } = await openCopilotChat("full-auto");
    const sessionId = session.id;
    const pool = mockState.copilotPooled;
    pool.setModel.mockResolvedValueOnce({ needsConfirmation: true });
    if (answer === "timeout") pool.setModel.mockRejectedValueOnce(new Error("Conversion timed out"));
    const update = service.updateSession({ sessionId, modelId: "github-copilot/other" });
    const outcome = answer === "convert"
      ? expect(update).resolves.toMatchObject({ modelId: "github-copilot/other" })
      : expect(update).rejects.toThrow();
    const pending = () => service.listPendingInputs({ sessionId }).requests[0];
    await waitFor(() => Boolean(pending()));
    expect((await service.getSessionSummary(sessionId))?.modelId).toBe("github-copilot/auto");
    expect(pool.setModel.mock.calls[0][3]).not.toHaveProperty("compactionDecision");
    await service.respondToInput({
      sessionId, itemId: pending()!.itemId!, decision: "accept",
      answers: { conversion: [answer === "keep" ? "keep" : "convert"] },
      ...(answer === "agent" ? { runtimeActor: { kind: "agent", chatSessionId: null } } : {}),
    } as never);
    await outcome;
    if (answer === "timeout") {
      expect(pool.disconnect).toHaveBeenCalledWith(sessionId);
      expect((await service.getSessionSummary(sessionId))?.modelId).toBe("github-copilot/auto");
    } else if (answer === "convert") {
      expect(pool.setModel.mock.calls[1][3]).toMatchObject({ compactionDecision: "compact" });
    } else {
      expect(pool.setModel).toHaveBeenCalledTimes(1);
      expect((await service.getSessionSummary(sessionId))?.modelId).toBe("github-copilot/auto");
    }
  });

  it("keeps the fields of a switch that waits when the person refuses a newer one on Copilot's card", async () => {
    const list = (...ids: string[]) => replaceDynamicAcpModelDescriptors("antigravity", ids.map((id) => createDynamicAcpModelDescriptor("antigravity", id)));
    list("gemini-4-neon");
    let listArrives = (): void => {};
    const readList = vi.spyOn(acpModelDiscovery, "refreshAcpModelCatalog").mockImplementation((_provider, options) => options?.force
      ? new Promise<boolean>((resolve) => { listArrives = () => { list("gemini-4-neon", "gemini-4-argon"); resolve(true); }; })
      : Promise.resolve(true));
    try {
      replaceDynamicCopilotModelDescriptors(copilotSdkModelDescriptors([{ id: "other", name: "Other" }]));
      const { harness: { service }, session: { id: sessionId } } = await openCopilotChat("full-auto");
      const older = service.updateSession({ sessionId, modelId: "antigravity/gemini-4-argon", title: "My name" });
      await waitFor(() => readList.mock.calls.some(([, options]) => options?.force));
      mockState.copilotPooled.setModel.mockResolvedValueOnce({ needsConfirmation: true });
      const newer = expect(service.updateSession({ sessionId, modelId: "github-copilot/other", title: "Other name" })).rejects.toThrow();
      const card = () => service.listPendingInputs({ sessionId }).requests[0];
      await waitFor(() => Boolean(card()));
      await service.respondToInput({ sessionId, itemId: card()!.itemId!, decision: "accept", answers: { conversion: ["keep"] } } as never);
      await newer;
      listArrives();
      await older;
      expect(await service.getSessionSummary(sessionId)).toMatchObject({ modelId: "antigravity/gemini-4-argon", title: "My name" });
    } finally {
      readList.mockRestore();
      replaceDynamicAcpModelDescriptors("antigravity", []);
    }
  });

  it.each(["the chat's mode and name", "the access of the agent that asks"])("keeps a newer change of %s that comes while Copilot's card is open", async (changes) => {
    replaceDynamicCopilotModelDescriptors(copilotSdkModelDescriptors([{ id: "other", name: "Other" }]));
    const { harness: { service }, session: { id: sessionId } } = await openCopilotChat("ask");
    const { setModel, setPermissionMode, disconnect } = mockState.copilotPooled;
    const byAgent = changes.includes("agent");
    const { id: agentId } = await service.createSession({ laneId: "lane-1", provider: "copilot", model: "auto", modelId: "github-copilot/auto", copilotPermissionMode: "full-auto" });
    setModel.mockResolvedValueOnce({ needsConfirmation: true });
    const older = service.updateSession({
      sessionId, modelId: "github-copilot/other", copilotPermissionMode: "full-auto", title: "Old name",
      ...(byAgent ? { runtimeActor: { kind: "agent", chatSessionId: agentId } } : {}),
    }).then(() => null, (error: Error) => error.message);
    const card = () => service.listPendingInputs({ sessionId }).requests[0];
    await waitFor(() => Boolean(card()));
    await service.updateSession(byAgent ? { sessionId: agentId, copilotPermissionMode: "plan" } : { sessionId, copilotPermissionMode: "plan", title: "New name" });
    await service.respondToInput({ sessionId, itemId: card()!.itemId!, decision: "accept", answers: { conversion: ["convert"] } } as never);
    expect(await older).toEqual(byAgent ? expect.stringContaining("more access") : null);
    expect(setPermissionMode.mock.calls.map((call: unknown[]) => call[1])).not.toContain("full-auto");
    expect(readPersistedChatState(sessionId)).toMatchObject(byAgent
      ? { modelId: "github-copilot/auto", copilotPermissionMode: "ask" }
      : { modelId: "github-copilot/other", copilotPermissionMode: "plan" });
    if (!byAgent) expect((await service.getSessionSummary(sessionId))?.title).toBe("New name");
    // Copilot took a model that the chat did not, so it does not go on with it.
    else expect(disconnect).toHaveBeenCalledWith(sessionId);
  });

  it("starts no second Copilot switch before the chat has the model of the first one", async () => {
    replaceDynamicCopilotModelDescriptors(copilotSdkModelDescriptors([{ id: "other", name: "Other" }, { id: "third", name: "Third" }]));
    const { harness: { service }, session: { id: sessionId } } = await openCopilotChat("ask");
    const { setModel, setPermissionMode } = mockState.copilotPooled;
    let modeIsSet = (): void => {};
    setPermissionMode.mockImplementationOnce(() => new Promise((resolve) => { modeIsSet = () => resolve({ mode: "auto-edit", error: null }); }));
    const first = service.updateSession({ sessionId, modelId: "github-copilot/other", copilotPermissionMode: "auto-edit" });
    await waitFor(() => setPermissionMode.mock.calls.length > 0);
    const second = service.updateSession({ sessionId, modelId: "github-copilot/third" }).then(() => null, (error: Error) => error.message);
    expect(await second).toContain("pending Copilot switch");
    modeIsSet();
    await first;
    expect(setModel.mock.calls.map((call: unknown[]) => call[1])).toEqual(["other"]);
    expect(await service.getSessionSummary(sessionId)).toMatchObject({ modelId: "github-copilot/other", copilotPermissionMode: "auto-edit" });
    // The next switch is free again.
    await service.updateSession({ sessionId, modelId: "github-copilot/third" });
    expect((await service.getSessionSummary(sessionId))?.modelId).toBe("github-copilot/third");
  });

  it.each([
    // [level, request, user decision on the card (null: no card expected), Copilot gets]
    ["ask", { kind: "shell", fullCommandText: "rm -rf build" }, "accept", { kind: "approve-once" }],
    ["ask", { kind: "shell", fullCommandText: "rm -rf build" }, "decline", { kind: "reject" }],
    // A session approval carries the rule Copilot remembers, and only when Copilot offers one.
    ["ask", { kind: "write", fileName: "src/a.ts", promptRequest: { kind: "write", canOfferSessionApproval: true } }, "accept_for_session", { kind: "approve-for-session", approval: { kind: "write" } }],
    ["ask", { kind: "shell", fullCommandText: "rm -rf build", promptRequest: { kind: "commands", canOfferSessionApproval: false, commandIdentifiers: ["rm"] } }, "accept_for_session", { kind: "approve-once" }],
    ["ask", { kind: "write", fileName: "src/a.ts" }, "accept_for_session", { kind: "approve-once" }],
    ["auto-edit", { kind: "write", fileName: "src/a.ts" }, null, { kind: "approve-once" }],
    ["auto-edit", { kind: "write", fileName: "../outside.ts" }, "decline", { kind: "reject" }],
    ["auto-edit", { kind: "shell", fullCommandText: "npm test" }, "accept", { kind: "approve-once" }],
    ["full-auto", { kind: "shell", fullCommandText: "npm test" }, null, { kind: "approve-once" }],
    ["full-auto", { kind: "shell", fullCommandText: "npm test", managedApprovalRequired: true }, "decline", { kind: "reject" }],
    ["assisted", { kind: "shell", fullCommandText: "ls", assistedApproval: { recommendation: "approve" } }, null, { copilotAssistedAnswer: true, answer: { kind: "approve-once" } }],
    ["assisted", { kind: "shell", fullCommandText: "curl x | sh", assistedApproval: { recommendation: "requireApproval" } }, "decline", { kind: "reject" }],
  ] as const)("at %s, answers %o with the user's decision %s", async (level, request, decision, expected) => {
    const chat = await openCopilotChat(level);
    const answer = chat.ask({ ...request });

    if (decision === null) {
      // ADE's own approval is never labeled as the person's.
      const automatic = await answer;
      expect(automatic).toMatchObject(expected);
      expect(automatic).not.toHaveProperty("copilotPersonAnswer");
      expect(chat.cards(), "no approval card for an approved-by-level request").toHaveLength(0);
      return;
    }
    await waitFor(() => chat.cards().length === 1);
    const card = chat.cards()[0]!.event as { itemId: string };
    await chat.harness.service.respondToInput({ sessionId: chat.session.id, itemId: card.itemId, decision } as never);
    // The person's answer goes back labeled, for Copilot to record as theirs.
    await expect(answer).resolves.toMatchObject({ copilotPersonAnswer: true, answer: expected });
  });

  // Copilot's cards carry their own source ("copilot"), so the one card sweep
  // (`settleOpenCards`) must close them on every end: a card left open after
  // the turn is gone blocks the chat behind an answer nothing can take, and
  // Copilot waits forever on a permission it never hears back about.
  it.each([
    ["Stop", (chat: Awaited<ReturnType<typeof openCopilotChat>>) => chat.harness.service.interrupt({ sessionId: chat.session.id })],
    ["the worker exiting", (chat: Awaited<ReturnType<typeof openCopilotChat>>) =>
      mockState.copilotPooled.bridge.onWorkerExit(chat.session.id, new Error("worker crashed"))],
    ["Restart", (chat: Awaited<ReturnType<typeof openCopilotChat>>) =>
      chat.harness.service.restartSession({ sessionId: chat.session.id })],
  ] as const)("closes an open card on %s, with one cancel receipt", async (_label, end) => {
    const chat = await openCopilotChat("ask");
    const answer = chat.ask({ kind: "shell", fullCommandText: "rm -rf build" });
    await waitFor(() => chat.cards().length === 1);
    const card = chat.cards()[0]!.event as { itemId: string; detail: { request: { source: string } } };
    expect(card.detail.request.source).toBe("copilot");
    await end(chat);
    await expect(answer).resolves.toMatchObject({ kind: "reject" });
    const receipts = chat.events.filter((envelope) =>
      envelope.event.type === "pending_input_resolved" && envelope.event.itemId === card.itemId);
    expect(receipts.map((envelope) => (envelope.event as { resolution: string }).resolution)).toEqual(["cancelled"]);
    await expect(chat.harness.service.getSessionSummary(chat.session.id)).resolves.not.toMatchObject({ awaitingInput: true });
  });

  it("enforces host permissionPolicy pre-approvals, MCP auto-approvals, denies, managed override, and plan-mode safety", async () => {
    const allowedChat = await openCopilotChat("ask", {
      permissionPolicy: {
        allowedTools: ["shell"],
        autoApproveMcpServers: ["linear"],
        deniedTools: ["mcp:linear:delete_issue"],
        fallback: "ask",
      },
    });
    // Pre-approved shell and MCP server run without an approval card.
    await expect(allowedChat.ask({ kind: "shell", fullCommandText: "npm test" })).resolves.toEqual({
      kind: "approve-once",
      approvedInteractively: false,
    });
    await expect(
      allowedChat.ask({ kind: "mcp", serverName: "linear", toolName: "list_issues" }),
    ).resolves.toEqual({
      kind: "approve-once",
      approvedInteractively: false,
    });
    // Explicit deny beats autoApproveMcpServers.
    await expect(
      allowedChat.ask({ kind: "mcp", serverName: "linear", toolName: "delete_issue" }),
    ).resolves.toMatchObject({ kind: "reject" });
    expect(allowedChat.cards()).toHaveLength(0);

    // Managed approval is never bypassed by permissionPolicy.
    const managedAnswer = allowedChat.ask({ kind: "shell", fullCommandText: "npm test", managedApprovalRequired: true });
    await waitFor(() => allowedChat.cards().length === 1);
    const managedCard = allowedChat.cards()[0]!.event as { itemId: string };
    await allowedChat.harness.service.respondToInput({
      sessionId: allowedChat.session.id,
      itemId: managedCard.itemId,
      decision: "decline",
    } as never);
    await expect(managedAnswer).resolves.toMatchObject({ copilotPersonAnswer: true, answer: { kind: "reject" } });

    // Explicit deny beats full-auto.
    const deniedFullAuto = await openCopilotChat("full-auto", {
      permissionPolicy: { deniedTools: ["shell"], fallback: "ask" },
    });
    await expect(deniedFullAuto.ask({ kind: "shell", fullCommandText: "rm -rf build" })).resolves.toMatchObject({
      kind: "reject",
    });

    // Plan mode never auto-approves mutating writes even when permissionPolicy allows them.
    const planChat = await openCopilotChat("plan", {
      permissionPolicy: { allowedTools: ["write"], fallback: "ask" },
    });
    const planWrite = planChat.ask({ kind: "write", fileName: "src/a.ts" });
    await waitFor(() => planChat.cards().length === 1);
    const planCard = planChat.cards()[0]!.event as { itemId: string };
    await planChat.harness.service.respondToInput({
      sessionId: planChat.session.id,
      itemId: planCard.itemId,
      decision: "decline",
    } as never);
    await expect(planWrite).resolves.toMatchObject({ copilotPersonAnswer: true, answer: { kind: "reject" } });
    // A command that only reads also asks when the host's policy says "ask".
    const planRead = planChat.ask({ kind: "shell", fullCommandText: "git log --oneline -5", commands: [{ identifier: "git log", readOnly: true }] });
    await waitFor(() => planChat.cards().length === 2);
    await planChat.harness.service.respondToInput({
      sessionId: planChat.session.id,
      itemId: (planChat.cards()[1]!.event as { itemId: string }).itemId,
      decision: "decline",
    } as never);
    await expect(planRead).resolves.toMatchObject({ copilotPersonAnswer: true, answer: { kind: "reject" } });
    // With no policy it runs, unless the runtime says that it runs in DAEX's data.
    const plainPlan = await openCopilotChat("plan");
    await expect(plainPlan.ask({ kind: "shell", fullCommandText: "cat notes.md" })).resolves.toMatchObject({ kind: "approve-once" });
    void plainPlan.ask({ kind: "shell", fullCommandText: "cat notes.md", resolvedWorkingDirectory: path.join(tmpRoot, ".ade", "secrets") });
    await waitFor(() => plainPlan.cards().length === 1);

    // `fallback: "ask"` is never bypassed by `full-auto` mode, `requestSandboxBypass`,
    // symlink targets escaping `sandboxRoot`, or `toolName` shadowing `kind`.
    const sandboxDir = fs.realpathSync(fs.mkdtempSync(path.join(tmpHomeRoot, "copilot-sandbox-")));
    const insideFile = path.join(sandboxDir, "src", "a.ts");
    const outsideDir = fs.mkdtempSync(path.join(tmpHomeRoot, "copilot-outside-"));
    const outsideTarget = path.join(outsideDir, "file.txt");
    fs.writeFileSync(outsideTarget, "secret");
    const link = path.join(sandboxDir, "escape-link");
    // Windows directory junctions exercise the same path resolution without
    // requiring the test runner to have file-symlink privileges.
    const windows = process.platform === "win32";
    fs.symlinkSync(windows ? outsideDir : outsideTarget, link, windows ? "junction" : "file");
    const escapeLink = windows ? path.join(link, path.basename(outsideTarget)) : link;
    const strictChat = await openCopilotChat("full-auto", {
      permissionPolicy: {
        deniedTools: ["shell"],
        sandboxRoot: sandboxDir,
        fallback: "ask",
      },
    });
    // `toolName: "bash"` cannot shadow `deniedTools: ["shell"]`.
    await expect(strictChat.ask({ kind: "shell", toolName: "bash", fullCommandText: "ls" })).resolves.toMatchObject({
      kind: "reject",
    });
    // Relative file with canonical `resolvedPath` inside `sandboxRoot` is auto-allowed.
    await expect(strictChat.ask({ kind: "write", fileName: "src/a.ts", resolvedPath: insideFile })).resolves.toEqual({
      kind: "approve-once",
      approvedInteractively: false,
    });
    // Real symlink inside `sandboxRoot` pointing outside must prompt instead of auto-approving.
    const symlinkEscape = strictChat.ask({ kind: "write", fileName: escapeLink });
    await waitFor(() => strictChat.cards().length === 1);
    const symlinkCard = strictChat.cards()[0]!.event as { itemId: string };
    await strictChat.harness.service.respondToInput({
      sessionId: strictChat.session.id,
      itemId: symlinkCard.itemId,
      decision: "decline",
    } as never);
    await expect(symlinkEscape).resolves.toMatchObject({ copilotPersonAnswer: true, answer: { kind: "reject" } });
    // Explicit `requestSandboxBypass: true` must prompt even when `resolvedPath` is inside `sandboxRoot`.
    const bypassAsk = strictChat.ask({
      kind: "write",
      fileName: "src/a.ts",
      resolvedPath: insideFile,
      requestSandboxBypass: true,
    });
    await waitFor(() => strictChat.cards().length === 2);
    const bypassCard = strictChat.cards()[1]!.event as { itemId: string };
    await strictChat.harness.service.respondToInput({
      sessionId: strictChat.session.id,
      itemId: bypassCard.itemId,
      decision: "decline",
    } as never);
    await expect(bypassAsk).resolves.toMatchObject({ copilotPersonAnswer: true, answer: { kind: "reject" } });
    // Relative file without `resolvedPath` is resolved from the lane worktree,
    // not from a subfolder `sandboxRoot`, so `config.json` outside `sandboxDir` still prompts.
    const relativeOutside = strictChat.ask({ kind: "write", fileName: "config.json" });
    await waitFor(() => strictChat.cards().length === 3);
    const relativeCard = strictChat.cards()[2]!.event as { itemId: string };
    await strictChat.harness.service.respondToInput({
      sessionId: strictChat.session.id,
      itemId: relativeCard.itemId,
      decision: "decline",
    } as never);
    await expect(relativeOutside).resolves.toMatchObject({ copilotPersonAnswer: true, answer: { kind: "reject" } });
    // Capability report for Copilot reports `best-effort` rather than `unsupported`.
    expect(strictChat.session.permissionCapability?.level).toBe("best-effort");

    // Under `fallback: "deny"`, an explicit allow on `toolName` (`bash`) is not
    // rejected just because `kind` (`shell`) didn't match `allowedTools`.
    const denyFallbackChat = await openCopilotChat("ask", {
      permissionPolicy: { allowedTools: ["bash"], fallback: "deny" },
    });
    await expect(denyFallbackChat.ask({ kind: "shell", toolName: "bash", fullCommandText: "echo hi" })).resolves.toEqual({
      kind: "approve-once",
      approvedInteractively: false,
    });
    await expect(denyFallbackChat.ask({ kind: "shell", toolName: "zsh", fullCommandText: "echo hi" })).resolves.toMatchObject({
      kind: "reject",
    });
    // Nor does it wait for a card when the policy's allow does not count: a sandbox bypass, the organization's own rule, a write in plan mode.
    const denyFallbackPlan = await openCopilotChat("plan", {
      permissionPolicy: { allowedTools: ["bash", "shell"], fallback: "deny" },
    });
    const refused = await Promise.all([
      denyFallbackChat.ask({ kind: "shell", toolName: "bash", fullCommandText: "echo hi", requestSandboxBypass: true }),
      denyFallbackChat.ask({ kind: "shell", toolName: "bash", fullCommandText: "echo hi", managedApprovalRequired: true }),
      denyFallbackPlan.ask({ kind: "shell", fullCommandText: "npm test" }),
    ]);
    expect(refused.map((answer) => answer.kind)).toEqual(["reject", "reject", "reject"]);
    await expect(denyFallbackPlan.ask({ kind: "shell", fullCommandText: "git status" })).resolves.toMatchObject({ kind: "approve-once" });
  });

  // Who answered decides whether Copilot records the decision as the
  // person's (Assisted treats that as their authority). An agent's answer,
  // stamped or through approveToolUse, must never carry the label.
  it.each([
    ["an agent", "respond_as_agent", "accept", undefined, false, { kind: "approve-once", approvedInteractively: true }],
    ["approveToolUse", "approve_tool_use", "accept", undefined, false, { kind: "approve-once", approvedInteractively: true }],
    // A plain `ade` shell may be an agent's: the RPC server marks it unattributed.
    ["a plain ade shell", "respond_unattributed", "accept", undefined, false, { kind: "approve-once", approvedInteractively: true }],
    ["the person picking the whole site", "respond", "accept_for_session", "approve-parent-domain", true, { kind: "approve-for-session", domain: "https://*.example.com" }],
    ["the person allowing the exact site", "respond", "accept_for_session", undefined, true, { kind: "approve-for-session", domain: "api.example.com" }],
    ["Allow once and a note", "respond", "accept", undefined, true, { kind: "approve-once", approvedInteractively: true }, "approve-parent-domain"],
    ["a one-use pick and a note", "respond", "accept", "approve-once", true, { kind: "approve-once", approvedInteractively: true }, "approve-for-session"],
    ["a session pick and a note", "respond", "accept", "approve-for-session", true, { kind: "approve-for-session", domain: "api.example.com" }, "approve-parent-domain"],
    ["a typed refusal", "respond", "accept", "approve-once", true, { kind: "reject", feedback: "reject" }, "reject"],
  ] as const)("a URL prompt answered by %s", async (_label, via, decision, option, byPerson, expected, responseText?) => {
    const chat = await openCopilotChat("ask");
    const url = "https://api.example.com/v1";
    const answer = chat.ask({ kind: "url", url, promptRequest: { kind: "url", url, parentDomainPattern: "https://*.example.com" } });
    await waitFor(() => chat.cards().length === 1);
    const itemId = (chat.cards()[0]!.event as { itemId: string }).itemId;
    const args = { sessionId: chat.session.id, itemId, decision, ...(option ? { answers: { "copilot-permission": [option] } } : {}) };
    if (via === "approve_tool_use") await chat.harness.service.approveToolUse(args as never);
    else await chat.harness.service.respondToInput({
      ...args,
      responseText,
      ...(via === "respond_as_agent" ? { runtimeActor: { kind: "agent", chatSessionId: null } } : {}),
      ...(via === "respond_unattributed" ? { unattributed: true } : {}),
    } as never);
    const result = await answer;
    expect(result).toEqual(byPerson ? { copilotPersonAnswer: true, answer: expected } : expected);
    const receipts = chat.events.flatMap(({ event }) =>
      event.type === "pending_input_resolved" && event.itemId === itemId ? [event.resolution] : []);
    expect(receipts).toEqual([expected.kind === "reject" ? "declined" : "accepted"]);
  });

  // A message sent while the first message's Copilot worker starts: that turn
  // shows as working but holds no runtime yet, so the message took the new-turn
  // path and was refused ("Turn is already active"), its text gone. It steers
  // into the first turn once the worker is up, on Copilot's own path.
  it.each([
    ["the composer's steer", "steer", "enqueue"],
    ["an inline steer", "inlineSteer", "immediate"],
    ["a routed send (CLI, automations)", "routedSend", "enqueue"],
  ] as const)("steers %s made while the Copilot worker starts into the first turn", async (_label, route, mode) => {
    const events: AgentChatEventEnvelope[] = [];
    const harness = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const session = await harness.service.createSession({
      laneId: "lane-1", provider: "copilot", model: "auto", modelId: "github-copilot/auto",
    } as never);
    let releaseStart: (() => void) | null = null;
    vi.mocked(acquireCopilotSdkConnection).mockImplementationOnce(async (...args: Parameters<typeof acquireCopilotSdkConnection>) => {
      await new Promise<void>((resolve) => { releaseStart = resolve; });
      const opened = await openCopilotPool(...args);
      // The first turn runs until Copilot says it is idle.
      (opened.pooled as unknown as { send: ReturnType<typeof vi.fn> }).send.mockImplementation(async () => "copilot-message");
      return opened;
    });

    void harness.service.sendMessage({ sessionId: session.id, text: "first" });
    await waitFor(() => releaseStart !== null);
    const second = { sessionId: session.id, text: "second" };
    const steered = route === "routedSend"
      ? harness.service.sendMessage(second, { routeActiveToSteer: true })
      : harness.service.steerUserMessage(route === "inlineSteer" ? { ...second, dispatchMode: "inline" } : second);
    // It waits for the start (or, refused at once, settles).
    let settled = false;
    steered.then(() => { settled = true; }, () => { settled = true; });
    await waitFor(() => settled || harness.logger.info.mock.calls.some(([name]) => name === "agent_chat.send_waits_for_turn_start"));

    releaseStart!();
    await expect(steered).resolves.toMatchObject({ queued: mode === "enqueue" });
    const sends = mockState.copilotPooled.send.mock.calls as Array<[string, string, unknown[], string | undefined]>;
    expect(sends).toHaveLength(2);
    expect(sends[0]![1]).toContain("first");
    expect(sends[0]![3]).toBeUndefined();
    // Never a second prompt alongside the first: Copilot's own mid-turn send.
    expect(sends[1]![1]).toContain("second");
    expect(sends[1]![3]).toBe(mode);

    mockState.copilotPooled.bridge.onEvent?.(session.id, { type: "session.idle", data: {} });
    await waitFor(() => events.some((envelope) => envelope.event.type === "done"));
    const dones = events.flatMap(({ event }) => (event.type === "done" ? [event] : []));
    expect(dones.map((event) => event.status)).toEqual(["completed"]);
    expect(events.filter(({ event }) => event.type === "error")).toEqual([]);
    expect(events.some(({ event }) => event.type === "user_message" && event.text === "second")).toBe(true);
  });

  // Copilot's plan mode is all that makes a side chat read-only.
  it("keeps a side chat in plan mode and refuses what does not read, with no card", async () => {
    const { harness: { service }, session: { id: sessionId }, cards, events } = await openCopilotChat("plan");
    const main = await service.createSession({ laneId: "lane-1", provider: "copilot", model: "auto", modelId: "github-copilot/auto" });
    await service.dispose({ sessionId });
    writePersistedChatState(sessionId, { ...readPersistedChatState(sessionId), sideChatParentSessionId: main.id, copilotSdkSessionId: "forked" });
    const turns = events.filter(({ event }) => event.type === "done").length;
    await service.sendMessage({ sessionId, text: "Why?" });
    await waitFor(() => events.filter(({ event }) => event.type === "done").length > turns);

    const { bridge } = mockState.copilotPooled;
    const ask = (request: Record<string, unknown>) => bridge.onPermissionRequest(sessionId, "waiter-1", request);
    const exit = await bridge.onExitPlanRequest(sessionId, "waiter-1", { summary: "Build it", actions: ["interactive", "autopilot"] });
    expect(exit).toEqual({ approved: false, feedback: SIDE_CHAT_READ_ONLY_MESSAGE });
    expect(readPersistedChatState(sessionId)).toMatchObject({ copilotPermissionMode: "plan" });
    for (const refused of [
      { kind: "write", fileName: "src/a.ts" },
      { kind: "shell", fullCommandText: "npm test" },
      { kind: "shell", fullCommandText: "daex chat note hi" },
      { kind: "mcp", serverName: "linear", toolName: "create_issue" },
    ]) await expect(ask(refused), JSON.stringify(refused)).resolves.toEqual({ kind: "reject", feedback: SIDE_CHAT_READ_ONLY_MESSAGE });
    await expect(ask({ kind: "shell", fullCommandText: "cat notes.md" })).resolves.toMatchObject({ kind: "approve-once" });
    expect(cards()).toEqual([]);
  });

  // It reads a pull request a stranger may have written, so nothing in it may reach the person's tools or sign-ins.
  it("holds a Verify reviewer to reads of its checkout, whatever mode it was given", async () => {
    const { harness: { service }, session: { id: sessionId }, cards, events } = await openCopilotChat("full-auto");
    await service.dispose({ sessionId });
    writePersistedChatState(sessionId, { ...readPersistedChatState(sessionId), surface: "verify", verifyRunId: "run-1" });
    const turns = events.filter(({ event }) => event.type === "done").length;
    await service.sendMessage({ sessionId, text: "Review" });
    await waitFor(() => events.filter(({ event }) => event.type === "done").length > turns);
    const ask = (request: Record<string, unknown>) => mockState.copilotPooled.bridge.onPermissionRequest(sessionId, "waiter-1", request);
    for (const refused of [
      { kind: "write", fileName: "src/a.ts" },
      { kind: "shell", fullCommandText: "npm test" },
      { kind: "shell", fullCommandText: "gh pr view 7" },
      { kind: "shell", fullCommandText: "cat /etc/passwd" },
      { kind: "mcp", serverName: "linear", toolName: "list_issues", readOnly: true },
    ]) await expect(ask(refused), JSON.stringify(refused)).resolves.toMatchObject({ kind: "reject" });
    await expect(ask({ kind: "shell", fullCommandText: "cat notes.md" })).resolves.toMatchObject({ kind: "approve-once" });
    expect(cards()).toEqual([]);
  });

  it("lets a side chat with DAEX's own operator tools call the ones that read, and no look-alike", async () => {
    const { harness: { service }, session: { id: sessionId }, cards, events } = await openCopilotChat("plan");
    const main = await service.createSession({ laneId: "lane-1", provider: "copilot", model: "auto", modelId: "github-copilot/auto" });
    await service.dispose({ sessionId });
    writePersistedChatState(sessionId, { ...readPersistedChatState(sessionId), identityKey: "cto", sideChatParentSessionId: main.id, copilotSdkSessionId: "forked" });
    const turns = events.filter(({ event }) => event.type === "done").length;
    await service.sendMessage({ sessionId, text: "Which chats run?" });
    await waitFor(() => events.filter(({ event }) => event.type === "done").length > turns);

    const ask = (serverName: string, toolName: string, more: Record<string, unknown> = {}) =>
      mockState.copilotPooled.bridge.onPermissionRequest(sessionId, "waiter-1", { kind: "mcp", serverName, toolName, readOnly: true, ...more });
    await expect(ask("daex-cto", "listChats")).resolves.toEqual({ kind: "approve-once", approvedInteractively: false });
    for (const [server, tool, more] of [
      ["daex-cto", "createLane"],
      ["daex-cto", "callCtoTool"],
      ["daex-cto", "listChats", { managedApprovalRequired: true }],
      ["daex-apps", "listChats"],
      ["linear", "listChats"],
      ["linear", "mcp__daex-cto__listChats"],
    ] as const) await expect(ask(server, tool, more), `${server} ${tool}`).resolves.toEqual({ kind: "reject", feedback: SIDE_CHAT_READ_ONLY_MESSAGE });
    expect(cards()).toEqual([]);
  });

  it.each(["recap", "fresh", "cancel", "dismiss", "stop"])("asks before a message reaches a new session when Copilot lost the old one (%s)", async (choice) => {
    mockState.copilotSendEvents = [
      { type: "assistant.reasoning", data: { reasoningId: "r1", content: "private-thought" } },
      { type: "tool.execution_start", data: { toolCallId: "t1", toolName: "bash", arguments: { command: "echo private-command" } } },
      { type: "tool.execution_complete", data: { toolCallId: "t1", success: true, result: { content: "private-output" } } },
      { type: "assistant.message", data: { messageId: "m1", content: "The port is 4310." } },
    ];
    // Each deliberate choice is reported once; a Stop settles the card but is not one.
    const outcomes: string[] = [];
    const { harness: { service }, session: { id: sessionId }, events } = await openCopilotChat("ask", {
      onCopilotSessionRecovery: ({ outcome }) => outcomes.push(outcome),
    });
    const savedId = () => readPersistedChatState(sessionId).copilotSdkSessionId;
    const lostId = savedId();
    mockState.copilotSendEvents = [];

    // The worker is gone, and the next one finds no session under the saved id.
    mockState.copilotPooled.process.connected = false;
    let lost = true;
    const pools: any[] = [];
    vi.mocked(acquireCopilotSdkConnection).mockImplementation(async (args) => {
      const acquired = await openCopilotPool(args);
      const pooled = acquired.pooled as any;
      const open = pooled.openSession.getMockImplementation();
      pooled.openSession.mockImplementation(async (config: Record<string, unknown>, resume: boolean) => {
        if (resume && lost) throw new Error(`Request session.resume failed with message: Session not found: ${lostId}`);
        return { ...await open(config), sessionId: resume ? config.sessionId : "copilot-sdk-session-2" };
      });
      pools.push(pooled);
      return acquired;
    });
    try {
      const prompts = () => pools.flatMap((pooled) => pooled.send.mock.calls.map((call: unknown[]) => call[1] as string));
      const dones = () => events.flatMap(({ event }) => event.type === "done" ? [event.status] : []);
      const card = () => service.listPendingInputs({ sessionId }).requests[0];
      await service.sendMessage({ sessionId, text: "use that port" });
      await waitFor(() => Boolean(card()));
      const recap = card()!.questions[0]!.options!.find((option) => option.value === "recap")!.preview!;
      expect(recap).toContain("The port is 4310.");
      expect(recap).not.toMatch(/private-|use that port/);
      expect(prompts()).toEqual([]);
      expect(savedId()).toBe(lostId);

      if (choice === "stop") {
        await service.interrupt({ sessionId });
      } else if (choice === "dismiss") {
        await service.respondToInput({ sessionId, itemId: card()!.itemId!, decision: "decline" });
      } else {
        // A second message sent meanwhile waits for the choice.
        const second = choice === "cancel" ? null : service.sendMessage({ sessionId, text: "and then test it", sentByUser: true });
        await service.respondToInput({ sessionId, itemId: card()!.itemId!, decision: "accept", answers: { recovery: [choice] } });
        await second;
      }

      if (choice === "recap" || choice === "fresh") {
        await waitFor(() => prompts().length === 2 && dones().length >= 2);
        const [first, second] = prompts();
        expect(first).toContain("use that port");
        expect(first!.includes("The port is 4310.")).toBe(choice === "recap");
        expect(first).not.toContain("private-");
        expect(second).toContain("and then test it");
        expect(second).not.toMatch(/The port is 4310|use that port/);
        expect(savedId()).toBe("copilot-sdk-session-2");
        expect(outcomes).toEqual([choice === "recap" ? "continued" : "refreshed"]);
        return;
      }
      await waitFor(() => dones().length === 2);
      expect(dones()).toEqual(["completed", "interrupted"]);
      expect(card()).toBeUndefined();
      expect(prompts()).toEqual([]);
      // Nothing was replaced: a session that comes back resumes as before.
      lost = false;
      await service.sendMessage({ sessionId, text: "try again" });
      await waitFor(() => dones().length === 3);
      expect(savedId()).toBe(lostId);
      expect(prompts()).toHaveLength(1);
      expect(prompts()[0]).not.toContain("The port is 4310.");
      expect(outcomes).toEqual(choice === "stop" ? [] : ["cancelled"]);
    } finally {
      vi.mocked(acquireCopilotSdkConnection).mockImplementation(openCopilotPool);
    }
  });

  it("rewinds the exact turn picked, even when another turn reads the same", async () => {
    // Copilot keys its rewind points by each prompt's `user.message` event, and
    // records the prompt with ADE's context ahead of what the user typed. Two
    // turns that end the same way must not be confused: a rewind to the wrong
    // point discards the other turn's file changes.
    const events: AgentChatEventEnvelope[] = [];
    const harness = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const session = await harness.service.createSession({
      laneId: "lane-1", provider: "copilot", model: "auto", modelId: "github-copilot/auto",
    } as never);
    const sentTurns: Array<{ eventId: string; prompt: string }> = [];
    const send = async (text: string) => {
      const done = events.filter((envelope) => envelope.event.type === "done").length;
      await harness.service.sendMessage({ sessionId: session.id, text });
      await waitFor(() => events.filter((envelope) => envelope.event.type === "done").length === done + 1);
    };
    await send("open the runtime");
    const pooled = mockState.copilotPooled;
    pooled.send.mockImplementation(async (chatId: string, prompt: string) => {
      const eventId = `copilot-user-event-${sentTurns.length + 1}`;
      sentTurns.push({ eventId, prompt });
      queueMicrotask(() => {
        // A hidden skill injection arrives first; it is not the prompt.
        pooled.bridge.onEvent?.(chatId, { type: "user.message", id: `skill-${eventId}`, data: { content: "skill", source: "skill-pdf" } });
        pooled.bridge.onEvent?.(chatId, { type: "user.message", id: eventId, data: { content: `ADE context\n\n${prompt}` } });
        pooled.bridge.onEvent?.(chatId, { type: "session.idle", data: {} });
      });
      return `message-${eventId}`;
    });
    await send("please fix it");
    await send("fix it");
    pooled.request.mockImplementation(async (type: string, payload: { action?: string; eventId?: string }) => {
      if (type !== "rewind") return null;
      if (payload.action === "list") {
        return {
          fileChangeTrackingEnabled: true,
          points: sentTurns.map((turn) => ({ eventId: turn.eventId, userMessage: turn.prompt, canRestoreFiles: true, linesAdded: 1, linesRemoved: 0 })),
        };
      }
      if (payload.action === "preview") return { available: true, files: [{ path: "a.ts", linesAdded: 1, linesRemoved: 0 }] };
      return { outcome: "success", restoredFiles: ["a.ts"], skippedFiles: [] };
    });

    const userMessages = events
      .map((envelope) => envelope.event as { type: string; text?: string; messageId?: string })
      .filter((event) => event.type === "user_message" && event.messageId);
    const fixIt = userMessages.find((event) => event.text === "fix it");
    expect(fixIt?.messageId, "the second turn's ADE message").toBeTruthy();

    const result = await harness.service.rewindFiles({ sessionId: session.id, userMessageId: fixIt!.messageId! });

    expect(result.canRewind).toBe(true);
    const applied = pooled.request.mock.calls.find(([, payload]: [string, { action?: string }]) => payload.action === "apply");
    expect(applied?.[1]).toMatchObject({ eventId: "copilot-user-event-2" });
    expect(result.filesChanged).toEqual(["a.ts"]);
  });

  // The Copilot session reads the context tier when it opens. A tier picked
  // between turns must reach the open session, or the next turn runs on the
  // old window while the picker shows the new one.
  it.each([undefined, "work"])("sends a context tier picked between turns to the open Copilot session (key %s)", async (credentialId) => {
    const route = credentialId
      ? vi.spyOn(harnessLaunch, "resolveLaunchBrain").mockReturnValue({
        status: "ready", provider: "copilot", presetId: null, model: "claude-long",
        passthroughModelId: true,
        env: { COPILOT_PROVIDER_BASE_URL: "https://custom.test", COPILOT_PROVIDER_API_KEY: "custom-key", COPILOT_MODEL: "claude-long" },
      })
      : null;
    try {
      replaceDynamicCopilotModelDescriptors(copilotSdkModelDescriptors([{
        id: "claude-long",
        name: "Claude Long",
        billing: { tokenPrices: { maxPromptTokens: 128_000, longContext: { maxPromptTokens: 1_000_000 } } },
      }]));
      const events: AgentChatEventEnvelope[] = [];
      const harness = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const session = await harness.service.createSession({
        laneId: "lane-1", provider: "copilot", model: "claude-long", modelId: "github-copilot/claude-long", credentialId,
      } as never);
      await harness.service.sendMessage({ sessionId: session.id, text: "open the runtime" });
      await waitFor(() => events.some((envelope) => envelope.event.type === "done"));
      if (credentialId) {
        expect(acquireCopilotSdkConnection).toHaveBeenCalledWith(expect.objectContaining({
          githubAuth: { mode: "none" }, baseEnv: expect.objectContaining({ COPILOT_MODEL: "claude-long" }),
        }));
      }
      const pooled = mockState.copilotPooled;
      pooled.setModel.mockClear();

      const updated = await harness.service.updateSession({ sessionId: session.id, copilotContextTier: "long_context" });

      expect(updated.copilotContextTier).toBe("long_context");
      expect(pooled.setModel).toHaveBeenCalledTimes(1);
      expect(pooled.setModel).toHaveBeenCalledWith(session.id, "claude-long", undefined, { contextTier: "long_context" });
    } finally {
      route?.mockRestore();
    }
  });

  it("takes a context window picked mid-turn and compacts at the setting on the window it runs", async () => {
    replaceDynamicCopilotModelDescriptors(copilotSdkModelDescriptors([{
      id: "claude-long",
      name: "Claude Long",
      billing: { tokenPrices: { maxPromptTokens: 128_000, longContext: { maxPromptTokens: 1_000_000 } } },
    }]));
    const events: AgentChatEventEnvelope[] = [];
    const harness = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const config = harness.projectConfigService.get();
    harness.projectConfigService.get.mockReturnValue({
      ...config,
      effective: { ...config.effective, ai: { ...config.effective.ai, compaction: { copilot: { atTokens: 100_000 } } } },
    });
    const session = await harness.service.createSession({
      laneId: "lane-1", provider: "copilot", model: "claude-long", modelId: "github-copilot/claude-long",
    } as never);
    const dones = () => events.filter((envelope) => envelope.event.type === "done");
    await harness.service.sendMessage({ sessionId: session.id, text: "start" });
    await waitFor(() => dones().length === 1);
    const pooled = mockState.copilotPooled;
    // The turn stays open until Copilot goes idle.
    let idle: (() => void) | null = null;
    const holdTurn = async (chatId: string) => {
      idle = () => pooled.bridge.onEvent?.(chatId, { type: "session.idle", data: {} });
      return "copilot-message";
    };
    // A reopen acquires a fresh pooled worker: read every one this chat used.
    const pools = new Set([pooled]);
    const opens = () => [...pools.add(mockState.copilotPooled)].flatMap((pool) => pool.openSession.mock.calls.map(([openConfig]: [Record<string, unknown>]) => openConfig));
    const opened = () => opens().map((openConfig) => openConfig.backgroundCompactionThreshold);
    expect(opened()).toEqual([100_000 / 128_000]);

    pooled.send.mockImplementation(holdTurn);
    await harness.service.sendMessage({ sessionId: session.id, text: "long task" });
    await waitFor(() => idle !== null);
    pooled.setModel.mockClear();
    const updated = await harness.service.updateSession({ sessionId: session.id, copilotContextTier: "long_context" });
    expect(updated.copilotContextTier).toBe("long_context");
    // Copilot takes it now and uses it from the next message; the turn runs on.
    expect(pooled.setModel).toHaveBeenCalledWith(session.id, "claude-long", undefined, { contextTier: "long_context" });
    expect(dones()).toHaveLength(1);
    idle!();
    await waitFor(() => dones().length === 2);

    // "Compact at" 100k is a smaller share of the long window: the next turn
    // reopens Copilot with it, on the same conversation.
    await harness.service.sendMessage({ sessionId: session.id, text: "next" });
    await waitFor(() => dones().length === 3);
    expect(opened()).toEqual([100_000 / 128_000, 0.1]);
    expect(opens().at(-1)).toMatchObject({ contextTier: "long_context" });
  });

  // Copilot SDK rejects any reasoningEffort when opening or switching onto the
  // "auto" model. Clearing it across create, cross-provider switch, and live
  // Copilot switch prevents a Codex/reasoning chat's carried effort from
  // crashing `session.create` or `session.switchModel`.
  it("clears reasoningEffort on github-copilot/auto across create, cross-provider switch, and live model switch", async () => {
    try {
      replaceDynamicCopilotModelDescriptors(copilotSdkModelDescriptors([
        { id: "auto", name: "Auto" },
        { id: "gpt-reasoning", name: "GPT Reasoning", supportedReasoningEfforts: ["low", "medium", "high"] },
      ]));
      const events: AgentChatEventEnvelope[] = [];
      const harness = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const dones = () => events.filter((envelope) => envelope.event.type === "done");

      // 1. Direct create on Auto drops an explicit reasoningEffort.
      const directAuto = await harness.service.createSession({
        laneId: "lane-1",
        provider: "copilot",
        model: "auto",
        modelId: "github-copilot/auto",
        reasoningEffort: "high",
      } as never);
      expect(directAuto.reasoningEffort ?? null).toBeNull();

      // 2. Switching a Codex session (which carries default reasoningEffort "medium")
      // onto github-copilot/auto clears reasoningEffort before Copilot opens.
      const codexToAuto = await harness.service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
        modelId: "openai/gpt-5.4",
        reasoningEffort: "medium",
      } as never);
      expect(codexToAuto.reasoningEffort).toBe("medium");
      const switched = await harness.service.updateSession({
        sessionId: codexToAuto.id,
        modelId: "github-copilot/auto",
      });
      expect(switched.modelId).toBe("github-copilot/auto");
      expect(switched.reasoningEffort).toBeNull();

      await harness.service.sendMessage({ sessionId: codexToAuto.id, text: "hello on auto" });
      await waitFor(() => dones().length === 1);
      expect(mockState.copilotPooled.openSession.mock.calls.at(-1)?.[0]).toMatchObject({
        model: undefined,
        reasoningEffort: null,
      });

      // 3. A reasoning-capable Copilot model keeps its effort, then live-switching
      // onto Auto sends null effort and clears the session's stored effort.
      const reasoningChat = await harness.service.createSession({
        laneId: "lane-1",
        provider: "copilot",
        model: "gpt-reasoning",
        modelId: "github-copilot/gpt-reasoning",
        reasoningEffort: "high",
      } as never);
      expect(reasoningChat.reasoningEffort).toBe("high");
      await harness.service.sendMessage({ sessionId: reasoningChat.id, text: "open reasoning" });
      await waitFor(() => dones().length === 2);
      expect(mockState.copilotPooled.openSession.mock.calls.at(-1)?.[0]).toMatchObject({
        model: "gpt-reasoning",
        reasoningEffort: "high",
      });

      mockState.copilotPooled.setModel.mockClear();
      const switchedToAuto = await harness.service.updateSession({
        sessionId: reasoningChat.id,
        modelId: "github-copilot/auto",
      });
      expect(switchedToAuto.modelId).toBe("github-copilot/auto");
      expect(switchedToAuto.reasoningEffort).toBeNull();
      expect(mockState.copilotPooled.setModel).toHaveBeenCalledWith(
        reasoningChat.id,
        "auto",
        null,
        { contextTier: "default" },
      );
    } finally {
      replaceDynamicCopilotModelDescriptors([]);
    }
  });

  // An eligible rate limit is held while Copilot offers Auto. When no one says
  // "yes" (the card never showed, or the turn ended first), the held error is
  // still the turn's error: a turn that reads "completed" never arms the
  // usage-limit resume.
  it("fails the turn with a held rate-limit error that no one switched away from", async () => {
    const events: AgentChatEventEnvelope[] = [];
    const harness = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const session = await harness.service.createSession({
      laneId: "lane-1", provider: "copilot", model: "auto", modelId: "github-copilot/auto",
    } as never);
    const dones = () => events.filter((envelope) => envelope.event.type === "done");
    await harness.service.sendMessage({ sessionId: session.id, text: "open the runtime" });
    await waitFor(() => dones().length === 1);
    const pooled = mockState.copilotPooled;
    pooled.send.mockImplementation(async (chatId: string) => {
      queueMicrotask(() => {
        pooled.bridge.onEvent?.(chatId, {
          type: "session.error",
          data: { message: "You have hit the rate limit.", errorType: "rate_limit", eligibleForAutoSwitch: true },
        });
        pooled.bridge.onEvent?.(chatId, { type: "session.idle", data: {} });
      });
      return "copilot-message-2";
    });

    await harness.service.sendMessage({ sessionId: session.id, text: "keep going" });
    await waitFor(() => dones().length === 2);

    const done = dones()[1]!.event as { status: string };
    const errors = events
      .map((envelope) => envelope.event as { type: string; message?: string; errorInfo?: { category?: string } })
      .filter((event) => event.type === "error");
    expect(done.status).toBe("failed");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ message: "You have hit the rate limit.", errorInfo: { category: "rate_limit" } });
  });

  // Runtime 1.0.117's own payloads (SDK 2.0.4; 1.0.112 sends the same): a
  // shell call is a command row with its line and exit code, never Copilot's
  // `<shellId: …>` trailer, and its output once, whether the result repeats the
  // live chunks differently (LF for CRLF, no last newline) or there were none;
  // `view` is a read row of its file.
  it("shows Copilot's shell and view calls as a command and a read of their target", async () => {
    const events: AgentChatEventEnvelope[] = [];
    const harness = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const session = await harness.service.createSession({
      laneId: "lane-1", provider: "copilot", model: "auto", modelId: "github-copilot/auto",
    } as never);
    const dones = () => events.filter((envelope) => envelope.event.type === "done");
    await harness.service.sendMessage({ sessionId: session.id, text: "open the runtime" });
    await waitFor(() => dones().length === 1);
    const pooled = mockState.copilotPooled;
    const shellId = "call_95d21bbf09d74873b6807d04c5e9cebb";
    const viewId = "call_ac5ab7b16ed24ab8b45643f076a0eddf";
    const linesId = "call_awAOVFQtBwSl8268F52eHckM";
    const quietId = "call_quiet";
    const repeatId = "call_repeat";
    const file = "C:\\Users\\me\\lane\\notes.txt";
    const chunk = (toolCallId: string, text: string, sequence: number) => ({ type: "tool.shell_output", data: { toolCallId, stream: "stdout", text, sequence } });
    const shellDone = (toolCallId: string, shellId: string, content: string) => ({ type: "tool.execution_complete", data: { toolCallId, shellExecution: { exitCode: 0 }, success: true, result: {
      content: `${content}<shellId: ${shellId} completed with exit code 0>`, contents: [{ type: "shell_exit", shellId, exitCode: 0, cwd: "C:\\Users\\me\\lane" }],
    } } });
    pooled.send.mockImplementation(async (chatId: string) => {
      queueMicrotask(() => {
        for (const event of [
          { type: "tool.execution_start", data: { toolCallId: linesId, toolName: "powershell", arguments: { command: "Write-Output one; Start-Sleep -Milliseconds 700; Write-Output two; Start-Sleep -Milliseconds 700; Write-Output three" } } },
          chunk(linesId, "on", 0), chunk(linesId, "e\r\n", 1), chunk(linesId, "two", 2), chunk(linesId, "\r\n", 3), chunk(linesId, "thre", 4), chunk(linesId, "e\r\n", 5),
          shellDone(linesId, "1", "one\ntwo\nthree\n"),
          { type: "tool.execution_start", data: { toolCallId: quietId, toolName: "powershell", arguments: { command: "git rev-parse --short HEAD" } } },
          shellDone(quietId, "2", "aedfdabb5\n"),
          // A chunk that starts with everything shown so far reads as a resend unless it says so.
          { type: "tool.execution_start", data: { toolCallId: repeatId, toolName: "powershell", arguments: { command: "Write-Output x; Write-Output x; Write-Output done" } } },
          chunk(repeatId, "x\n", 0), chunk(repeatId, "x\n", 1), chunk(repeatId, "done\n", 2),
          shellDone(repeatId, "3", "x\nx\ndone\n"),
          { type: "tool.execution_start", data: { toolCallId: shellId, toolName: "powershell", arguments: { command: "echo hello-ade; exit 3", description: "Run requested shell command" }, toolTitle: "Running command", shellToolInfo: { possiblePaths: [], hasWriteFileRedirection: false } } },
          { type: "tool.shell_output", data: { toolCallId: shellId, stream: "stdout", text: "hello-ad", sequence: 0 } },
          { type: "tool.shell_output", data: { toolCallId: shellId, stream: "stdout", text: "e\r\n", sequence: 1 } },
          { type: "tool.execution_complete", data: { toolCallId: shellId, shellExecution: { exitCode: 3 }, success: true, result: {
            content: "hello-ade\n<shellId: 0 completed with exit code 3>", detailedContent: "hello-ade\n<shellId: 0 completed with exit code 3>",
            contents: [{ type: "shell_exit", shellId: "0", exitCode: 3, cwd: "C:\\Users\\me\\lane", outputPreview: "hello-ade\n" }], structuredContent: { shellId: "0" },
          } } },
          { type: "tool.execution_start", data: { toolCallId: viewId, toolName: "view", arguments: { path: file }, toolTitle: "Viewing file" } },
          { type: "tool.execution_complete", data: { toolCallId: viewId, success: true, result: {
            content: "alpha\nbeta\r\n", detailedContent: "\ndiff --git a/C:/Users/me/lane/notes.txt b/C:/Users/me/lane/notes.txt\n@@ -1,3 +1,3 @@\n alpha\n beta\n",
          } } },
          { type: "session.idle", data: {} },
        ]) pooled.bridge.onEvent?.(chatId, event);
      });
      return "copilot-message-2";
    });

    await harness.service.sendMessage({ sessionId: session.id, text: "run it and read it" });
    await waitFor(() => dones().length === 2);

    const rows = events.map((envelope) => envelope.event as Record<string, unknown>);
    const commands = rows.filter((event) => event.type === "command" && event.itemId === shellId);
    expect(commands.at(-1)).toMatchObject({ command: "echo hello-ade; exit 3", exitCode: 3, status: "failed", cwd: "C:\\Users\\me\\lane" });
    expect(rows.some((event) => event.type === "command" && String(event.output).includes("<shellId"))).toBe(false);
    // What the row shows once its running and finished events are merged.
    const shown = collapseChatTranscriptEvents(events);
    const rowOutput = (itemId: string) => shown.flatMap((row) => (
      row.event.type === "work_log_entry" && row.event.entry.itemId === itemId ? [row.event.entry.output] : []
    ));
    expect(rowOutput(shellId)).toEqual(["hello-ade\r\n"]);
    expect(rowOutput(linesId)).toEqual(["one\r\ntwo\r\nthree\r\n"]);
    expect(rowOutput(quietId)).toEqual(["aedfdabb5"]);
    expect(rowOutput(repeatId)).toEqual(["x\nx\ndone\n"]);
    expect(rows.some((event) => event.itemId === shellId && (event.type === "tool_call" || event.type === "tool_result"))).toBe(false);
    expect(rows.find((event) => event.type === "tool_call" && event.itemId === viewId)).toMatchObject({ tool: "Read", args: { path: file } });
    expect(rows.find((event) => event.type === "tool_result" && event.itemId === viewId)).toMatchObject({ tool: "Read", result: "alpha\nbeta\r\n", status: "completed" });
  });

  // The events of a dropped model stream, as runtime 1.0.129 sent them: the
  // retry writes the reply again from its start, under a new message id.
  it.each([
    ["once when the retry writes it again", ["Hello ", "world"], ["Hello world"]],
    ["as far as it came when the retry writes nothing", [], ["Hello wor"]],
    ["as far as it came when the retry only calls a tool", [""], ["Hello wor"]],
  ])("shows a reply %s", async (_label, retried, shown) => {
    const delta = (messageId: string, deltaContent: string) => ({ type: "assistant.message_delta", data: { messageId, deltaContent } });
    mockState.copilotSendEvents = [
      delta("m-1", "Hello "), delta("m-1", "wor"),
      { type: "assistant.turn_retry", data: { turnId: "0", reason: "streaming_error" } },
      ...retried.map((text) => delta("m-2", text)),
      ...(retried.length ? [{ type: "assistant.message", data: { messageId: "m-2", content: retried.join("") } }] : []),
    ];
    const { events, harness, session } = await openCopilotChat("ask");
    expect(collapseChatTranscriptEvents(events).flatMap(({ event }) => (event.type === "text" ? [event.text] : []))).toEqual(shown);
    const { parseAgentChatTranscript: parse } = await vi.importActual<typeof import("../../../shared/chatTranscript")>("../../../shared/chatTranscript");
    vi.mocked(parseAgentChatTranscript).mockImplementation(parse);
    await flushAllQueuedTranscriptWrites();
    // So do an agent that reads the chat from its transcript, and the report a parent chat gets.
    const replies = (entries: ReadonlyArray<{ role: string; text: string }> | undefined) =>
      entries?.filter((entry) => entry.role === "assistant").map((entry) => entry.text);
    expect(replies((await harness.service.getChatTranscript({ sessionId: session.id })).entries)).toEqual(shown);
    expect(replies(readPersistedChatState(session.id).recentConversationEntries)).toEqual(shown);
    // And a new Copilot session after a restart, which gets the end of the chat from its transcript.
    harness.service.forceDisposeAll();
    const { service: reopened } = createService();
    mockState.copilotPooled.send.mockClear();
    await reopened.resumeSession({ sessionId: session.id });
    await reopened.sendMessage({ sessionId: session.id, text: "and now?" });
    await waitFor(() => mockState.copilotPooled.send.mock.calls.length > 0);
    expect(String(mockState.copilotPooled.send.mock.calls[0]?.[1])).toContain(`User: hi\nAssistant: ${shown[0]}\n\nand now?`);
  });

  // Which Copilot failures reach Sentry as issues, and what they carry. The
  // SDK is the process boundary: `connectSentry` takes a fake one. A provider's
  // message can quote the request, so a session error's title is its kind alone.
  it.each([
    ["an unexpected session error", { sessionError: { message: "messages.3 rejected: fix the login bug in auth.ts", errorType: "query", errorCode: "invalid_request_body", statusCode: 400 } },
      { title: "Copilot session error", fingerprint: ["copilot", "session_error", "query", "invalid_request_body"] }],
    ["a rate limit", { sessionError: { message: "You have hit the rate limit.", errorType: "rate_limit" } }, null],
    ["a GitHub outage", { sessionError: { message: "Service unavailable", errorType: "query", statusCode: 503 } }, null],
    ["a send ADE could not make", { sendError: new Error("Copilot SDK send failed: worker refused the attachment") },
      { title: "Copilot SDK send failed: worker refused the attachment", fingerprint: ["copilot", "turn_failed", "Copilot SDK send failed: worker refused the attachment"] }],
    ["an offline send", { sendError: new AdeExpectedError("fetch failed", "network") }, null],
  ] as const)("reports %s to Sentry only when ADE could be at fault", async (_label, trigger, expected) => {
    const captured: Array<{ title: string; fingerprint?: string[]; tags: Record<string, string> }> = [];
    let scope: { fingerprint?: string[]; tags: Record<string, string> } = { tags: {} };
    connectSentry({
      withScope: (callback) => {
        scope = { tags: {} };
        callback({
          setTag: (key, value) => { scope.tags[key] = value; },
          setExtras: () => undefined,
          setFingerprint: (value) => { scope.fingerprint = value; },
          setLevel: () => undefined,
        });
      },
      captureException: (error) => { captured.push({ title: (error as Error).message, fingerprint: scope.fingerprint, tags: scope.tags }); },
      addBreadcrumb: () => undefined,
      logger: { warn: () => undefined, error: () => undefined },
    });
    const events: AgentChatEventEnvelope[] = [];
    const harness = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const session = await harness.service.createSession({
      laneId: "lane-1", provider: "copilot", model: "auto", modelId: "github-copilot/auto",
    } as never);
    const dones = () => events.filter((envelope) => envelope.event.type === "done");
    await harness.service.sendMessage({ sessionId: session.id, text: "open the runtime" });
    await waitFor(() => dones().length === 1);
    expect(captured, "a clean first turn reports nothing").toHaveLength(0);
    const pooled = mockState.copilotPooled;
    pooled.send.mockImplementation(async (chatId: string) => {
      if ("sendError" in trigger) throw trigger.sendError;
      queueMicrotask(() => {
        pooled.bridge.onEvent?.(chatId, { type: "session.error", data: trigger.sessionError });
        pooled.bridge.onEvent?.(chatId, { type: "session.idle", data: {} });
      });
      return "copilot-message-2";
    });

    await harness.service.sendMessage({ sessionId: session.id, text: "fix the login bug" });
    await waitFor(() => dones().length === 2);

    expect((dones()[1]!.event as { status: string }).status).toBe("failed");
    if (!expected) {
      expect(captured).toHaveLength(0);
      return;
    }
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({ title: expected.title, fingerprint: [...expected.fingerprint] });
    expect(captured[0]!.tags).toMatchObject({ provider: "copilot" });
    expect(captured[0]!.title).not.toContain("login bug");
  });

  it("lets a Copilot background compaction finish after its turn instead of calling it failed", async () => {
    const events: AgentChatEventEnvelope[] = [];
    const harness = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const session = await harness.service.createSession({
      laneId: "lane-1", provider: "copilot", model: "auto", modelId: "github-copilot/auto",
    } as never);
    const dones = () => events.filter((envelope) => envelope.event.type === "done");
    const compactions = (id: string) => events
      .map((envelope) => envelope.event as Record<string, unknown>)
      .filter((event) => event.type === "context_compact" && event.compactionId === id);
    await harness.service.sendMessage({ sessionId: session.id, text: "warm up" });
    await waitFor(() => dones().length === 1);
    const pooled = mockState.copilotPooled;
    // The order a live Copilot session sends: the compaction starts in the
    // turn, the turn ends, and the compaction ends about two seconds later.
    pooled.send.mockImplementation(async (chatId: string) => {
      queueMicrotask(() => {
        pooled.bridge.onEvent?.(chatId, { type: "session.compaction_start", data: { compactionAttemptId: "bg-1", trigger: "threshold", currentTokens: 14000 } });
        pooled.bridge.onEvent?.(chatId, { type: "session.idle", data: {} });
      });
      return "copilot-message-2";
    });
    await harness.service.sendMessage({ sessionId: session.id, text: "keep going" });
    await waitFor(() => dones().length === 2);
    const turnId = (dones()[1]!.event as { turnId?: string }).turnId;
    expect(compactions("bg-1").map((event) => event.state)).toEqual(["started"]);

    pooled.bridge.onEvent?.(session.id, { type: "session.compaction_complete", data: {
      compactionAttemptId: "bg-1", success: true, outcome: "applied", trigger: "threshold", preCompactionTokens: 14000, postCompactionTokens: 3000,
    } });
    await waitFor(() => compactions("bg-1").length === 2);
    expect(compactions("bg-1")[1]).toMatchObject({ state: "completed", turnId, postTokens: 3000 });

    // The SDK marks the attempt id optional: one without it still ends on its
    // own turn, which also names it.
    pooled.send.mockImplementation(async (chatId: string) => {
      queueMicrotask(() => {
        pooled.bridge.onEvent?.(chatId, { type: "session.compaction_start", data: { trigger: "threshold" } });
        pooled.bridge.onEvent?.(chatId, { type: "session.idle", data: {} });
      });
      return "copilot-message-unnamed";
    });
    await harness.service.sendMessage({ sessionId: session.id, text: "once more" });
    await waitFor(() => dones().length === 3);
    const unnamedTurn = (dones()[2]!.event as { turnId: string }).turnId;
    const unnamed = () => compactions(unnamedTurn);
    pooled.bridge.onEvent?.(session.id, { type: "session.compaction_complete", data: { success: true, outcome: "applied", trigger: "threshold" } });
    await waitFor(() => unnamed().length === 2);
    expect(unnamed().map((event) => [event.state, event.turnId])).toEqual([["started", unnamedTurn], ["completed", unnamedTurn]]);

    // Copilot reports a cancel and "nothing to compact" as success: false too.
    // Only a real failure is one, with a warning.
    const warnings = () => events.filter((envelope) => {
      const event = envelope.event as Record<string, unknown>;
      return event.type === "system_notice" && String(event.message).startsWith("Copilot could not compact");
    }).length;
    const ends = [
      { compactionAttemptId: "bg-cancel", success: false, outcome: "cancelled", outcomeReason: "host_cancelled", error: "Compaction Cancelled" },
      { compactionAttemptId: "bg-empty", success: false, outcome: "not_applicable", outcomeReason: "nothing_to_compact", error: "Nothing to compact." },
      { compactionAttemptId: "bg-deadline", success: false, outcome: "failed", failureReason: "compaction_deadline", error: "summarizer exceeded its deadline" },
    ];
    for (const data of ends) pooled.bridge.onEvent?.(session.id, { type: "session.compaction_complete", data: { trigger: "threshold", ...data } });
    await waitFor(() => compactions("bg-deadline").length === 1);
    expect(ends.map((data) => compactions(data.compactionAttemptId)[0]?.failReason)).toEqual(["interrupted", "nothing_to_compact", "timed_out"]);
    expect(warnings()).toBe(1);

    // One still open when the worker goes away closes quietly, not as a failure.
    pooled.send.mockImplementation(async (chatId: string) => {
      queueMicrotask(() => {
        pooled.bridge.onEvent?.(chatId, { type: "session.compaction_start", data: { compactionAttemptId: "bg-2", trigger: "threshold" } });
        pooled.bridge.onEvent?.(chatId, { type: "session.idle", data: {} });
      });
      return "copilot-message-3";
    });
    await harness.service.sendMessage({ sessionId: session.id, text: "and more" });
    await waitFor(() => dones().length === 4);
    pooled.bridge.onWorkerExit(session.id, new Error("worker crashed"));
    await waitFor(() => compactions("bg-2").length === 2);
    expect(compactions("bg-2")[1]).toMatchObject({ state: "failed", failReason: "interrupted" });
  });

  // A command's password prompt (`onShellAuthenticationRequest`). Copilot
  // promises the answer reaches only the program that asked; DAEX must keep
  // that promise: the password goes back to the worker and nowhere else, not
  // into a chat event, the transcript, the chat's saved state or a log line.
  it("hands a shell password to Copilot and writes it nowhere else", async () => {
    // A fake password, built at runtime so a secret scanner does not read the
    // fixture as a key.
    const secret = ["fake", "shell", "password", "for", "test"].join("-");
    const events: AgentChatEventEnvelope[] = [];
    const harness = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const session = await harness.service.createSession({
      laneId: "lane-1", provider: "copilot", model: "auto", modelId: "github-copilot/auto",
    } as never);
    await harness.service.sendMessage({ sessionId: session.id, text: "install the package" });
    await waitFor(() => events.some((envelope) => envelope.event.type === "done"));
    const pooled = mockState.copilotPooled;
    const openPrompts = () => events
      .map((envelope) => envelope.event as { type: string; copilotShellAuth?: Array<{ promptId: string }> })
      .filter((event) => event.type === "session_meta_updated" && event.copilotShellAuth !== undefined)
      .at(-1)?.copilotShellAuth;

    const answer = pooled.bridge.onShellAuthRequest(session.id, "shell-waiter-1", {
      program: "sudo", prompt: "[sudo] password for dev:", inputKind: "secret", command: "sudo -A apt install jq", cwd: "/repo",
    });
    await waitFor(() => openPrompts()?.length === 1);
    const [prompt] = harness.service.getCopilotShellAuthPrompts({ sessionId: session.id });
    expect(prompt).toMatchObject({ program: "sudo", inputKind: "secret", prompt: "[sudo] password for dev:" });

    const delivered = harness.service.answerCopilotShellAuthPrompt({ sessionId: session.id, promptId: prompt!.promptId, action: "accept", value: secret });

    expect(delivered).toEqual({ delivered: true });
    await expect(answer).resolves.toEqual({ action: "accept", value: secret });
    expect(openPrompts(), "the card closes once answered").toEqual([]);
    // A second answer to the same prompt goes nowhere.
    expect(harness.service.answerCopilotShellAuthPrompt({ sessionId: session.id, promptId: prompt!.promptId, action: "accept", value: secret })).toEqual({ delivered: false });

    await flushAllQueuedTranscriptWrites();
    expect(JSON.stringify(events), "no chat event carries the password").not.toContain(secret);
    const logged = JSON.stringify(Object.values(harness.logger).map((log) => log.mock.calls));
    expect(logged, "no log line carries the password").not.toContain(secret);
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else files.push(full);
      }
    };
    walk(tmpHomeRoot);
    expect(files.length, "the chat wrote its transcript and state").toBeGreaterThan(0);
    const leaked = files.filter((file) => fs.readFileSync(file).toString("utf8").includes(secret));
    expect(leaked, "no file on disk holds the password").toEqual([]);
  });

  const copilotCatalogIds = (catalog: Awaited<ReturnType<ReturnType<typeof createService>["service"]["getModelCatalog"]>>) =>
    catalog.groups
      .filter((group) => group.key === "copilot")
      .flatMap((group) => group.providers.flatMap((provider) => provider.subsections.flatMap((sub) => sub.models.map((m) => m.id))));

  async function withCopilotCatalogTestEnv(
    liveModels: Array<Record<string, unknown>>,
    run: (ctx: { service: ReturnType<typeof createService>["service"]; requestMock: ReturnType<typeof vi.fn> }) => Promise<void>,
  ) {
    const previousCopilotExec = process.env.COPILOT_EXECUTABLE;
    const previousAdeHome = process.env.ADE_HOME;
    const previousCopilotHome = process.env.COPILOT_HOME;
    const testHome = fs.mkdtempSync(path.join(tmpHomeRoot, "copilot-catalog-"));
    process.env.COPILOT_EXECUTABLE = path.join(testHome, "copilot-runtime");
    process.env.ADE_HOME = testHome;
    process.env.COPILOT_HOME = testHome;
    invalidateCopilotModelCatalogCache();

    const requestMock = vi.fn(async (method: string) => (method === "models" ? { models: liveModels, auto: null } : null));
    const acquireMock = vi.mocked(acquireCopilotSdkConnection);
    const originalImpl = acquireMock.getMockImplementation();
    acquireMock.mockImplementation(async () => ({
      pooled: { request: requestMock } as never,
      generation: 1,
      poolKey: "copilot-catalog-test",
    }));

    try {
      const { service } = createService();
      await run({ service, requestMock });
    } finally {
      if (originalImpl) acquireMock.mockImplementation(originalImpl);
      if (previousCopilotExec === undefined) delete process.env.COPILOT_EXECUTABLE;
      else process.env.COPILOT_EXECUTABLE = previousCopilotExec;
      if (previousAdeHome === undefined) delete process.env.ADE_HOME;
      else process.env.ADE_HOME = previousAdeHome;
      if (previousCopilotHome === undefined) delete process.env.COPILOT_HOME;
      else process.env.COPILOT_HOME = previousCopilotHome;
      invalidateCopilotModelCatalogCache();
    }
  }

  it("keeps Copilot stale after a passive refresh-stale catalog build so opening the Copilot picker loads the account's full model list", async () => {
    await withCopilotCatalogTestEnv([
      { id: "auto", name: "Auto" },
      { id: "claude-opus-5.5", name: "Claude Opus 5.5", modelPickerCategory: "powerful", modelPickerPriceCategory: "high" },
      { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", modelPickerCategory: "powerful", modelPickerPriceCategory: "medium" },
    ], async ({ service, requestMock }) => {
      // Passive cold-start catalog build (default mode: "refresh-stale", no
      // refreshProvider) never probes Copilot and falls back to Auto alone.
      const passive = await service.getModelCatalog({ mode: "refresh-stale" });
      expect(copilotCatalogIds(passive)).toEqual(["github-copilot/auto"]);
      expect(requestMock).not.toHaveBeenCalled();

      // Opening the Copilot rail asks refresh-stale for copilot: it must still
      // report stale (not marked fresh by the passive build above).
      const railCheck = await service.getModelCatalog({ mode: "refresh-stale", refreshProvider: "copilot" });
      expect(railCheck.stale).toBe(true);

      // The picker's follow-up force refresh loads the account's full list.
      const forced = await service.getModelCatalog({ mode: "force", refreshProvider: "copilot" });
      expect(copilotCatalogIds(forced)).toEqual([
        "github-copilot/auto",
        "github-copilot/claude-opus-5.5",
        "github-copilot/gpt-6.2-sol",
      ]);
      expect(requestMock).toHaveBeenCalledWith("models");

      // Once Copilot's live probe succeeded, a subsequent rail check is fresh.
      const afterProbe = await service.getModelCatalog({ mode: "refresh-stale", refreshProvider: "copilot" });
      expect(afterProbe.stale).toBe(false);
    });
  });

  it("invalidates the cached chat catalog when Copilot's shared cache updates out-of-band and reuses it without a duplicate SDK probe", async () => {
    await withCopilotCatalogTestEnv([
      { id: "auto", name: "Auto" },
      { id: "gpt-6-luna", name: "GPT-6 Luna" },
    ], async ({ service, requestMock }) => {
      const initial = await service.getModelCatalog({ mode: "cached" });
      expect(copilotCatalogIds(initial)).toEqual(["github-copilot/auto"]);

      // Simulate aiIntegrationService finishing Copilot discovery in the background.
      writeCopilotModelCatalogCache(
        copilotSdkModelDescriptors([
          { id: "auto", name: "Auto" },
          { id: "claude-sonnet-5.5", name: "Claude Sonnet 5.5" },
        ]),
        null,
      );

      const staleCheck = await service.getModelCatalog({ mode: "cached" });
      expect(staleCheck.stale).toBe(true);

      // Automatic stale refresh picks up the freshly saved list with zero extra SDK probes.
      const refreshed = await service.getModelCatalog({ mode: "force", refreshProvider: "copilot" });
      expect(copilotCatalogIds(refreshed)).toEqual(["github-copilot/auto", "github-copilot/claude-sonnet-5.5"]);
      expect(requestMock).not.toHaveBeenCalled();

      // An explicit user Refresh always queries Copilot live.
      const userRefreshed = await service.getModelCatalog({ mode: "force", refreshProvider: "copilot", userRefresh: true });
      expect(copilotCatalogIds(userRefreshed)).toEqual(["github-copilot/auto", "github-copilot/gpt-6-luna"]);
      expect(requestMock).toHaveBeenCalledTimes(1);
    });
  });
});
