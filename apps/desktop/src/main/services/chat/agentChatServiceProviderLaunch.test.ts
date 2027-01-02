import {
  AgentChatEventEnvelope,
  codexAppServerSpawns,
  createDynamicPiModelDescriptor,
  createService,
  expectProcessTreeSignalled,
  fs,
  mockState,
  os,
  path,
  readPersistedChatState,
  replaceDynamicPiModelDescriptors,
  spawn,
  tmpRoot,
  waitFor,
  waitForEvent,
} from "./agentChatService.testHarness";
import { afterEach, beforeEach, describe, expect, it, test, vi } from "vitest";
import { createDynamicAcpModelDescriptor, replaceDynamicAcpModelDescriptors } from "../../../shared/modelRegistry";
import { encodeMentionConnection } from "../../../shared/mentionConnection";
import { encodeConnectionRoute } from "../../../shared/connectionRoute";
import { encodeRoutePresetId } from "../../../shared/harnessRoutes";
import * as acpModelDiscovery from "./acpHost/acpModelDiscovery";
import * as harnessLaunchPrepare from "./harnessLaunchPrepare";
import * as onDemandTools from "../../../../../ade-cli/src/services/tools/onDemand";


describe("model switching, Fast mode, and mention connections", () => {
  it("delegates a direct model only with its original connection on the selected computer", async () => {
    const { service } = createService({ accountMachineMentions: { getLocalMachineKey: () => "work" } });
    const session = await service.createSession({
      laneId: "lane-1", provider: "codex", model: "gpt-5.4", modelId: "openai/gpt-5.4",
    });
    const id = "0b7c2f4e-9a51-4d0e-8c1a-3f6b2d9e7a10";
    const model = "vendor/model-v2";
    const chip = (machineKey: string, keyVersion: string) => encodeMentionConnection({
      harness: "codex", machineKey, source: "openrouter", id: `api:${id}`, keyVersion, modelId: model,
    });
    await service.sendMessage({
      sessionId: session.id, text: `Review with @model:${chip("work", "r1")} and @model:${chip("other", "r2")}.`,
    }, { awaitDispatch: true });
    const prompt = JSON.stringify(mockState.codexRequestPayloads.find(({ method }) => method === "turn/start"));
    const route = (revision: string) => encodeConnectionRoute({ harness: "codex", id, revision, model });
    expect(prompt).toContain(route("r1"));
    expect(prompt).not.toContain(route("r2"));
    expect(prompt).not.toContain("chat handoff");
    expect(prompt.match(/--model vendor\/model-v2/g)).toHaveLength(1);
    service.forceDisposeAll();
  });

  it("clears Fast on a switch to a model without a fast tier, and does not bring it back", async () => {
    const { service } = createService();
    const session = await service.createSession({
      laneId: "lane-1",
      provider: "claude",
      model: "opus-5",
      modelId: "anthropic/claude-opus-5",
      fastMode: true,
    } as any);
    expect((await service.getSessionSummary(session.id))?.fastMode).toBe(true);

    // Opus to Fable: both have a fast tier, so the choice stands.
    await service.updateSession({ sessionId: session.id, modelId: "anthropic/claude-fable-5-1" });
    expect((await service.getSessionSummary(session.id))?.fastMode).toBe(true);

    // Sonnet has none. Left on, it hid behind the missing chip and came back
    // on the next fast-capable model.
    await service.updateSession({ sessionId: session.id, modelId: "anthropic/claude-sonnet-5" });
    expect((await service.getSessionSummary(session.id))?.fastMode).not.toBe(true);
    expect(readPersistedChatState(session.id).fastMode).not.toBe(true);

    await service.updateSession({ sessionId: session.id, modelId: "anthropic/claude-opus-5" });
    expect((await service.getSessionSummary(session.id))?.fastMode).not.toBe(true);
  });

  it("keeps a turn that starts while a switch to a saved preset waits", async () => {
    let waitEnds = (): void => {};
    const { service } = createService();
    const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4", modelId: "openai/gpt-5.4" });
    const prepare = vi.spyOn(harnessLaunchPrepare, "prepareHarnessLaunch").mockImplementation(
      () => new Promise<boolean>((resolve) => { waitEnds = () => resolve(false); }),
    );
    const presetId = encodeRoutePresetId({ harness: "claude", source: { kind: "key", provider: "openai", credentialId: "key-1", label: "Key" }, model: "gpt-5.5" });
    try {
      const change = service.updateSession({ sessionId, presetId });
      await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
      void service.sendMessage({ sessionId, text: "Go on." }).catch(() => undefined);
      await vi.waitFor(() => expect(mockState.codexRequestPayloads.some(({ method }) => method === "turn/start")).toBe(true));
      waitEnds();
      await expect(change).rejects.toThrow("started to work");
      const summary = await service.getSessionSummary(sessionId);
      expect(summary).toMatchObject({ provider: "codex", modelId: "openai/gpt-5.4", status: "active" });
      expect(summary?.presetId ?? null).toBeNull();
    } finally {
      prepare.mockRestore();
      service.forceDisposeAll();
    }
  });

  it("keeps a newer effort and a newer preset when a switch to a saved preset waits", async () => {
    const preset = (model: string, reasoningEffort?: string) =>
      encodeRoutePresetId({ harness: "claude", source: { kind: "key", provider: "openai", credentialId: "key-1", label: "Key" }, model, ...(reasoningEffort ? { reasoningEffort } : {}) });
    const { service } = createService();
    let waitEnds = (): void => {};
    const prepare = vi.spyOn(harnessLaunchPrepare, "prepareHarnessLaunch").mockResolvedValue(false);
    const waitingSwitch = async (extra: Record<string, unknown> = {}, presetId = preset("gpt-5.5")) => {
      const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4", modelId: "openai/gpt-5.4" });
      prepare.mockClear().mockImplementationOnce(() => new Promise<boolean>((resolve) => { waitEnds = () => resolve(false); }));
      const change = service.updateSession({ sessionId, presetId, ...extra });
      await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
      return { sessionId, change };
    };
    try {
      for (const extra of [{}, { reasoningEffort: "low" }]) {
        const { sessionId, change } = await waitingSwitch(extra);
        await service.updateSession({ sessionId, reasoningEffort: "high" });
        waitEnds();
        await change;
        expect(await service.getSessionSummary(sessionId)).toMatchObject({ provider: "claude", presetId: preset("gpt-5.5"), reasoningEffort: "high" });
      }
      // The effort that a preset brings counts as set by the switch to it.
      const atHigh = preset("gpt-5.5", "high");
      const again = await waitingSwitch({ reasoningEffort: "low" }, atHigh);
      await service.updateSession({ sessionId: again.sessionId, presetId: atHigh });
      waitEnds();
      await again.change;
      expect(await service.getSessionSummary(again.sessionId)).toMatchObject({ presetId: atHigh, reasoningEffort: "high" });

      const { sessionId, change } = await waitingSwitch();
      await service.updateSession({ sessionId, presetId: preset("gpt-5.4") });
      waitEnds();
      await expect(change).rejects.toThrow("settings changed");
      expect((await service.getSessionSummary(sessionId))?.presetId).toBe(preset("gpt-5.4"));
    } finally {
      prepare.mockRestore();
      service.forceDisposeAll();
    }
  });

  it.each([
    ["keeps a newer Ultrafast choice when a switch that turned Fast off waits", { fastMode: false }, { fastTier: "ultrafast" as const }],
    ["turns Fast off when that is newer than a waiting Ultrafast choice", { fastTier: "ultrafast" as const }, { fastMode: false }],
  ])("%s", async (_name, waiting, newer) => {
    const presetId = encodeRoutePresetId({ harness: "codex", source: { kind: "key", provider: "openai", credentialId: "key-1", label: "Key" }, model: "gpt-5.5" });
    const { service } = createService();
    let waitEnds = (): void => {};
    const prepare = vi.spyOn(harnessLaunchPrepare, "prepareHarnessLaunch").mockResolvedValue(false);
    try {
      const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.5", modelId: "openai/gpt-5.5", fastMode: true });
      prepare.mockClear().mockImplementationOnce(() => new Promise<boolean>((resolve) => { waitEnds = () => resolve(false); }));
      const change = service.updateSession({ sessionId, presetId, ...waiting });
      await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
      await service.updateSession({ sessionId, ...newer });
      waitEnds();
      await change;
      // The preset's model is not known to have Ultrafast, so Fast is what stays.
      expect(await service.getSessionSummary(sessionId)).toMatchObject({ presetId, fastMode: "fastTier" in newer });
    } finally {
      prepare.mockRestore();
      service.forceDisposeAll();
    }
  });
});

describe("Pi follows the chat's effort and names another provider's route", () => {
  let sessionDir = "";
  const originalSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;

  beforeEach(() => {
    sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-pi-sessions-"));
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;
    mockState.piInstallation = {
      cliPath: null,
      packageRoot: sessionDir,
      packageEntry: path.join(sessionDir, "index.js"),
      version: "0.0.0-test",
      nodeVersion: process.versions.node,
      sdkAvailable: true,
      cliAvailable: false,
      agentDir: sessionDir,
      settingsPath: path.join(sessionDir, "settings.json"),
      authPath: path.join(sessionDir, "auth.json"),
      modelsPath: path.join(sessionDir, "models.json"),
      modelsStorePath: path.join(sessionDir, "models-store.json"),
      blocker: null,
    };
  });
  afterEach(() => {
    if (originalSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = originalSessionDir;
    fs.rmSync(sessionDir, { recursive: true, force: true });
  });

  /** A live Pi worker that answers every call without running Pi. */
  const installFakePiWorker = (sendPrompt?: (pooled: any) => Promise<unknown>) => {
    const pooled: any = {
      process: { exitCode: null, killed: false, connected: true },
      bridge: { onEvent: null, onLifecycle: null, onUiRequest: null },
      ready: null,
      sessionFile: path.join(sessionDir, "pi-session.jsonl"),
      sessionId: "pi-session-1",
      currentModel: null,
      account: null,
      version: null,
      availableModels: [],
      request: vi.fn(async () => ({})),
      steer: vi.fn(async () => ({})),
      followUp: vi.fn(async () => ({})),
      abort: vi.fn(async () => {}),
      setModel: vi.fn(async () => ({})),
      setThinking: vi.fn(async () => ({})),
      compact: vi.fn(async () => ({})),
      getContextUsage: vi.fn(async () => null),
      requestModels: vi.fn(async () => []),
      requestAuth: vi.fn(async () => ({})),
      login: vi.fn(async () => undefined),
      cancelLogin: vi.fn(),
      respondToUi: vi.fn(),
      dispose: vi.fn(),
    };
    pooled.sendPrompt = vi.fn(async () => (sendPrompt ? sendPrompt(pooled) : {}));
    mockState.piAcquire = async () => ({ generation: 1, pooled });
    return pooled;
  };

  const createPiSession = async (
    service: ReturnType<typeof createService>["service"],
    more: { reasoningEffort?: string; permissionMode?: string } = {},
  ) => {
    const descriptor = createDynamicPiModelDescriptor("anthropic", "claude-sonnet-5");
    replaceDynamicPiModelDescriptors([descriptor]);
    return service.createSession({
      laneId: "lane-1",
      provider: "pi",
      model: descriptor.id,
      modelId: descriptor.id as never,
      ...more,
    } as any);
  };

  // Plan mode grants Pi its shells, and only a read-only worker checks what they run.
  it.each([
    ["plan", true],
    ["default", undefined],
  ] as const)("starts a %s chat's Pi worker with readOnly %s", async (permissionMode, readOnly) => {
    installFakePiWorker();
    const acquire = mockState.piAcquire!;
    const starts: Array<Record<string, unknown>> = [];
    mockState.piAcquire = (args) => {
      starts.push(args);
      return acquire(args);
    };
    const { service } = createService();
    const session = await createPiSession(service, { permissionMode });

    await service.sendMessage({ sessionId: session.id, text: "Go." }, { awaitDispatch: true });

    expect(starts[0]?.tools).toContain("bash");
    expect(starts[0]?.readOnly).toBe(readOnly);
    service.forceDisposeAll();
  });

  // Pi fixes a worker's tools when it starts, so plan mode needs another worker.
  it("gives a chat that enters or leaves plan mode another Pi worker, and steers nothing into the old one", async () => {
    let turnEnds = (): void => {};
    const pooled = installFakePiWorker(() => new Promise<unknown>((resolve) => { turnEnds = () => resolve({}); }));
    const acquire = mockState.piAcquire!;
    const starts: Array<Record<string, unknown>> = [];
    mockState.piAcquire = (args) => {
      starts.push(args);
      return acquire(args);
    };
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const { id: sessionId } = await createPiSession(service, { permissionMode: "full-auto" });
    const turnsDone = () => events.filter(({ event }) => event.type === "done").length;

    void service.sendMessage({ sessionId, text: "Build it." });
    await vi.waitFor(() => expect(pooled.sendPrompt).toHaveBeenCalledTimes(1));
    await service.updateSession({ sessionId, permissionMode: "plan" });
    // The running turn still has its write tools, so this waits for the read-only worker.
    await expect(service.steer({ sessionId, text: "Only plan now.", dispatchMode: "inline" })).resolves.toMatchObject({ queued: true });
    turnEnds();
    await vi.waitFor(() => expect(pooled.sendPrompt).toHaveBeenCalledTimes(2));
    expect(pooled.steer).not.toHaveBeenCalled();
    expect(JSON.stringify(pooled.sendPrompt.mock.calls[1])).toContain("Only plan now.");
    turnEnds();
    await vi.waitFor(() => expect(turnsDone()).toBe(2));

    await service.updateSession({ sessionId, permissionMode: "full-auto" });
    void service.sendMessage({ sessionId, text: "Now build it." });
    await vi.waitFor(() => expect(pooled.sendPrompt).toHaveBeenCalledTimes(3));
    turnEnds();
    expect(starts.map(({ readOnly, tools }) => [readOnly === true, (tools as string[]).includes("write")])).toEqual([[false, true], [true, false], [false, true]]);
    service.forceDisposeAll();
  });

  // Since 1.11 Pi writes `@src/x.ts` to a new `@src` folder, so a mentioned
  // file reaches it without the `@`, and a rewind still finds the message.
  it("names a mentioned file by its real path to Pi, in a turn, a steer and a rewind", async () => {
    for (const file of ["src/x.ts", "@types/g.d.ts", "types/g.d.ts"]) {
      fs.mkdirSync(path.dirname(path.join(tmpRoot, file)), { recursive: true });
      fs.writeFileSync(path.join(tmpRoot, file), "");
    }
    const text = "Fix @src/x.ts (see @src/x.ts), not @types/g.d.ts or @chat:abc-1.";
    const plain = "Fix src/x.ts (see src/x.ts), not @types/g.d.ts or @chat:abc-1.";
    let turnEnds = (): void => {};
    const pooled = installFakePiWorker(() => new Promise<unknown>((resolve) => { turnEnds = () => resolve({}); }));
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const { id: sessionId } = await createPiSession(service);

    void service.sendMessage({ sessionId, text });
    await vi.waitFor(() => expect(pooled.sendPrompt).toHaveBeenCalledTimes(1));
    const prompt: string = pooled.sendPrompt.mock.calls[0][0].prompt;
    expect(prompt).toContain(plain);
    await service.steer({ sessionId, text, dispatchMode: "inline" });
    expect(pooled.steer.mock.calls[0][0]).toContain(plain);
    turnEnds();
    await vi.waitFor(() => expect(events.some(({ event }) => event.type === "done")).toBe(true));

    const sent = events.find(({ event }) => event.type === "user_message")!.event as { messageId: string; text: string };
    expect(sent.text).toContain(text);
    pooled.rewindPoints = vi.fn(async () => [{ entryId: "entry-1", at: Date.now(), text: prompt }]);
    await expect(service.rewindFiles({ sessionId, userMessageId: sent.messageId, dryRun: true }))
      .resolves.toMatchObject({ canRewind: true, conversationRollback: true });
    service.forceDisposeAll();
  });

  // A message sent while the first message's Pi worker starts: that turn
  // shows as working but holds no runtime yet. The message once ran its own
  // start and was refused behind the first turn, its text gone. It waits for
  // the start, then goes on Pi's queue and runs next.
  it.each([
    ["the composer's steer", "steer"],
    ["a direct send", "send"],
  ] as const)("runs %s made while the Pi worker starts after the first turn, losing neither", async (_label, route) => {
    let releaseFirst: (() => void) | null = null;
    const pooled = installFakePiWorker(async () => {
      if (pooled.sendPrompt.mock.calls.length === 1) await new Promise<void>((resolve) => { releaseFirst = resolve; });
      return {};
    });
    const acquire = mockState.piAcquire!;
    let releaseStart: (() => void) | null = null;
    const started = new Promise<void>((resolve) => { releaseStart = resolve; });
    let acquires = 0;
    mockState.piAcquire = async (args) => {
      acquires += 1;
      await started;
      return acquire(args);
    };
    const events: AgentChatEventEnvelope[] = [];
    const { service, logger } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const session = await createPiSession(service);

    void service.sendMessage({ sessionId: session.id, text: "first" });
    await vi.waitFor(() => expect(acquires).toBe(1));
    const second = { sessionId: session.id, text: "second" };
    const sent = route === "steer" ? service.steerUserMessage(second) : service.sendMessage(second);
    // It waits for the start (or settles, or opens a second worker of its own).
    let settled = false;
    sent.then(() => { settled = true; }, () => { settled = true; });
    await vi.waitFor(() => {
      expect(settled || acquires > 1 || logger.info.mock.calls.some(([name]) => name === "agent_chat.send_waits_for_turn_start")).toBe(true);
    });

    releaseStart!();
    await vi.waitFor(() => expect(releaseFirst).not.toBeNull());
    await sent;
    expect(events.some(({ event }) => event.type === "user_message" && event.text === "second" && event.deliveryState === "queued")).toBe(true);
    releaseFirst!();
    await vi.waitFor(() => expect(events.filter(({ event }) => event.type === "done")).toHaveLength(2));
    expect(events.flatMap(({ event }) => (event.type === "done" ? [event.status] : []))).toEqual(["completed", "completed"]);
    expect(events.filter(({ event }) => event.type === "error")).toEqual([]);
    expect(acquires).toBe(1);
    const prompts = pooled.sendPrompt.mock.calls.map((call: unknown[]) => JSON.stringify(call));
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("first");
    expect(prompts[1]).toContain("second");
    service.forceDisposeAll();
  });

  it.each(["idle", "in a turn"])("keeps a compaction that starts while a model switch waits for the account's list (the chat was %s before)", async (before) => {
    let turnEnds = (): void => {};
    const pooled = installFakePiWorker(() => new Promise<unknown>((resolve) => { turnEnds = () => resolve({}); }));
    let compacted = (_: unknown): void => {};
    pooled.compact = vi.fn(() => new Promise((resolve) => { compacted = resolve; }));
    let listArrives = (_: boolean): void => {};
    const readList = vi.spyOn(acpModelDiscovery, "refreshAcpModelCatalog").mockImplementation(() => new Promise<boolean>((resolve) => { listArrives = resolve; }));
    try {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const { id: sessionId, modelId } = await createPiSession(service);
      if (before === "in a turn") {
        void service.sendMessage({ sessionId, text: "first" });
        await vi.waitFor(() => expect(pooled.sendPrompt).toHaveBeenCalled());
      }
      const change = service.updateSession({ sessionId, modelId: "antigravity/gemini-4-argon" });
      await vi.waitFor(() => expect(readList).toHaveBeenCalled());
      if (before === "in a turn") {
        turnEnds();
        await vi.waitFor(() => expect(events.some(({ event }) => event.type === "done")).toBe(true));
      }
      const compaction = service.sendMessage({ sessionId, text: "/compact" });
      await vi.waitFor(() => expect(pooled.compact).toHaveBeenCalled());
      replaceDynamicAcpModelDescriptors("antigravity", [createDynamicAcpModelDescriptor("antigravity", "gemini-4-argon")]);
      listArrives(true);
      await expect(change).rejects.toThrow("started to work");
      compacted({});
      await compaction;
      expect((await service.getSessionSummary(sessionId))?.modelId).toBe(modelId);
      service.forceDisposeAll();
    } finally {
      readList.mockRestore();
      replaceDynamicAcpModelDescriptors("antigravity", []);
    }
  });

  // A Stop during the start ends the first turn. The message waiting on that
  // start once ran straight into the start's setup interrupt and failed; it
  // waits until the stopped start has cancelled, then runs as its own turn.
  it("runs a message waiting on a Pi start that Stop ends, once the start has cancelled", async () => {
    const pooled = installFakePiWorker();
    const acquire = mockState.piAcquire!;
    let releaseStart: (() => void) | null = null;
    const started = new Promise<void>((resolve) => { releaseStart = resolve; });
    let acquires = 0;
    mockState.piAcquire = async (args) => {
      acquires += 1;
      if (acquires === 1) await started;
      return acquire(args);
    };
    const events: AgentChatEventEnvelope[] = [];
    const { service, logger } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const session = await createPiSession(service);

    void service.sendMessage({ sessionId: session.id, text: "first" });
    await vi.waitFor(() => expect(acquires).toBe(1));
    const sent = service.steerUserMessage({ sessionId: session.id, text: "second" });
    await vi.waitFor(() => {
      expect(logger.info).toHaveBeenCalledWith("agent_chat.send_waits_for_turn_start", expect.anything());
    });
    await service.interrupt({ sessionId: session.id });
    releaseStart!();

    await sent;
    await vi.waitFor(() => expect(events.filter(({ event }) => event.type === "done")).toHaveLength(2));
    expect(events.flatMap(({ event }) => (event.type === "done" ? [event.status] : []))).toEqual(["interrupted", "completed"]);
    expect(events.filter(({ event }) => event.type === "error")).toEqual([]);
    const prompts = pooled.sendPrompt.mock.calls.map((call: unknown[]) => JSON.stringify(call));
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("second");
    service.forceDisposeAll();
  });

  it("holds a Pi message sent during compaction until the compaction ends", async () => {
    const pooled = installFakePiWorker();
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const session = await createPiSession(service);
    await service.resumeSession({ sessionId: session.id });

    pooled.bridge.onEvent({ type: "compaction_start" });
    await service.sendMessage({ sessionId: session.id, text: "after compaction" }, { awaitDispatch: true });

    // Pi refuses a prompt here, and the message used to be lost with the failed turn.
    expect(pooled.sendPrompt).not.toHaveBeenCalled();
    expect(events.some(({ event }) => event.type === "user_message"
      && event.text === "after compaction" && event.deliveryState === "queued")).toBe(true);

    pooled.bridge.onEvent({ type: "compaction_end" });
    await vi.waitFor(() => expect(pooled.sendPrompt).toHaveBeenCalledTimes(1));
    // The queued row becomes the delivered one; a second copy would stay queued beside it.
    const rows = events.flatMap(({ event }) => (event.type === "user_message" && event.text === "after compaction" ? [event] : []));
    expect(new Set(rows.map((row) => row.steerId)).size).toBe(1);
    expect(rows.at(-1)?.deliveryState).toBe("delivered");
    service.forceDisposeAll();
  });

  it("does not start a Pi message held for compaction after Stop", async () => {
    const pooled = installFakePiWorker();
    const { service } = createService();
    const session = await createPiSession(service);
    await service.resumeSession({ sessionId: session.id });

    pooled.bridge.onEvent({ type: "compaction_start" });
    await service.sendMessage({ sessionId: session.id, text: "after compaction" }, { awaitDispatch: true });
    await service.interrupt({ sessionId: session.id });
    pooled.bridge.onEvent({ type: "compaction_end" });
    await new Promise((resolve) => setImmediate(resolve));

    expect(pooled.sendPrompt).not.toHaveBeenCalled();
    service.forceDisposeAll();
  });

  it("keeps a queued subagent result when the user replaces the running turn", async () => {
    const pooled = installFakePiWorker();
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const session = await createPiSession(service);
    await service.resumeSession({ sessionId: session.id });

    pooled.bridge.onEvent({ type: "compaction_start" });
    await service.messageSession({
      sessionId: session.id,
      text: "Your subagent finished.",
      kind: "wake",
      metadata: {
        spawnCompletion: {
          childSessionId: "child-1",
          childTitle: "Review agent",
          spawnKind: "subagent",
          status: "completed",
          summary: "Review complete.",
        },
      },
    }, { trustedSpawnCompletion: true });
    await service.sendMessage({ sessionId: session.id, text: "an older note" }, { awaitDispatch: true });
    await service.messageSession({ sessionId: session.id, text: "do this instead", kind: "interrupt-replace" });

    const noticesFor = (text: string) => {
      const row = events.find(({ event }) => event.type === "user_message" && event.text === text)?.event as { steerId?: string } | undefined;
      return events.filter(({ event }) => event.type === "system_notice" && event.steerId === row?.steerId && /cancelled/i.test(event.message));
    };
    expect(noticesFor("an older note")).toHaveLength(1);
    expect(noticesFor("Your subagent finished.")).toHaveLength(0);

    pooled.bridge.onEvent({ type: "compaction_end" });
    await vi.waitFor(() => expect(pooled.sendPrompt).toHaveBeenCalled());
    const sent = JSON.stringify(pooled.sendPrompt.mock.calls);
    expect(sent).toContain("do this instead");
    expect(sent).toContain("Your subagent finished.");
    service.forceDisposeAll();
  });

  it("keeps a queued subagent result when the replacement is refused", async () => {
    const pooled = installFakePiWorker();
    const events: AgentChatEventEnvelope[] = [];
    let allowed = true;
    const { service } = createService({
      onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      diskPressureMonitor: {
        canPerform: () => (allowed ? { allowed: true } : { allowed: false, state: "critical", message: "Disk is full." }),
      },
    });
    const session = await createPiSession(service);
    await service.resumeSession({ sessionId: session.id });

    pooled.bridge.onEvent({ type: "compaction_start" });
    await service.messageSession({
      sessionId: session.id,
      text: "Your subagent finished.",
      kind: "wake",
      metadata: {
        spawnCompletion: {
          childSessionId: "child-1",
          childTitle: "Review agent",
          spawnKind: "subagent",
          status: "completed",
          summary: "Review complete.",
        },
      },
    }, { trustedSpawnCompletion: true });
    allowed = false;
    await service.messageSession({ sessionId: session.id, text: "do this instead", kind: "interrupt-replace" });
    allowed = true;

    const rows = events.flatMap(({ event }) => (event.type === "user_message" && event.text === "Your subagent finished." ? [event] : []));
    expect(rows.at(-1)?.deliveryState).toBe("queued");

    pooled.bridge.onEvent({ type: "compaction_end" });
    await vi.waitFor(() => expect(JSON.stringify(pooled.sendPrompt.mock.calls)).toContain("Your subagent finished."));
    service.forceDisposeAll();
  });

  it("clears a live Pi session's thinking level when the chat clears its effort", async () => {
    const pooled = installFakePiWorker();
    const { service } = createService();
    const session = await createPiSession(service, { reasoningEffort: "high" });
    await service.resumeSession({ sessionId: session.id });
    expect(mockState.piAcquire).not.toBeNull();

    await service.updateSession({ sessionId: session.id, reasoningEffort: null });

    // Before, a cleared effort mapped to no level and nothing was sent, so the
    // live session kept thinking at `high`.
    expect(pooled.setThinking).toHaveBeenCalledWith(null);
    service.forceDisposeAll();
  });

  it("keeps pasted-file contents out of the Pi transcript while sending them to the worker", async () => {
    const pooled = installFakePiWorker();
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const session = await createPiSession(service);
    const pastedPath = path.join(tmpRoot, "pasted-for-pi.txt");
    const pastedBody = "Pi should receive this pasted file once.";
    fs.writeFileSync(pastedPath, pastedBody);

    await service.sendMessage({
      sessionId: session.id,
      text: "",
      displayText: "",
      attachments: [{ path: pastedPath, type: "file", intent: "user_prompt" }],
    }, { awaitDispatch: true });
    await vi.waitFor(() => expect(pooled.sendPrompt).toHaveBeenCalled());

    const userMessage = events.find((event) => event.sessionId === session.id && event.event.type === "user_message");
    expect(userMessage?.event).toMatchObject({
      displayText: "",
      attachments: [expect.objectContaining({ path: pastedPath, intent: "user_prompt" })],
    });
    const providerPayload = JSON.stringify(pooled.sendPrompt.mock.calls[0]?.[0]);
    expect(providerPayload.split(pastedBody)).toHaveLength(2);
    expect(providerPayload).toContain("pasted-for-pi.txt");
    service.forceDisposeAll();
  });

  it.each([
    { label: "moves the row inline when the worker takes it", fails: false, states: ["accepted", "inline"] },
    { label: "fails the row and rethrows when the worker throws", fails: true, states: ["accepted", "failed"] },
  ])("shows a Pi steer as accepted before the worker answers, then $label", async ({ fails, states }) => {
    let releaseTurn!: () => void;
    const pooled = installFakePiWorker(() => new Promise((resolve) => { releaseTurn = () => resolve({}); }));
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const session = await createPiSession(service);
    const rowStates = () => events
      .filter((event) => event.event.type === "user_message" && event.event.text === "Also check the docs.")
      .map((event) => (event.event.type === "user_message" ? event.event.deliveryState : undefined));
    let statesWhileWorkerDecides: unknown[] = [];
    pooled.steer = vi.fn(async () => {
      statesWhileWorkerDecides = rowStates();
      if (fails) throw new Error("Pi worker gone");
      return {};
    });

    await service.sendMessage({ sessionId: session.id, text: "Start." }, { awaitDispatch: true });
    await vi.waitFor(() => expect(pooled.sendPrompt).toHaveBeenCalled());
    // Inline: a send with no mode waits in DAEX's queue for the turn to end.
    const steering = service.steer({ sessionId: session.id, text: "Also check the docs.", dispatchMode: "inline" });
    if (fails) await expect(steering).rejects.toThrow("Pi worker gone");
    else await expect(steering).resolves.toMatchObject({ queued: false });

    expect(pooled.steer).toHaveBeenCalledTimes(1);
    expect(statesWhileWorkerDecides).toEqual(["accepted"]);
    expect(rowStates()).toEqual(states);
    releaseTurn();
    service.forceDisposeAll();
  });

  it("logs a Pi turn another provider answered, though the model name is the same", async () => {
    installFakePiWorker(async (pooled) => {
      pooled.bridge.onEvent?.({
        type: "message_end",
        message: {
          role: "assistant",
          provider: "openrouter",
          model: "claude-sonnet-5",
          usage: { input: 10, output: 2 },
        },
      });
      return {};
    });
    const events: AgentChatEventEnvelope[] = [];
    const { service, logger } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const session = await createPiSession(service);

    await service.sendMessage({ sessionId: session.id, text: "Go." }, { awaitDispatch: true });
    const done = await waitForEvent(
      events,
      (event): event is AgentChatEventEnvelope & { event: Extract<AgentChatEventEnvelope["event"], { type: "done" }> } =>
        event.event.type === "done" && event.sessionId === session.id,
    );

    expect(done.event.servedModel).toBe("openrouter/claude-sonnet-5");
    expect(logger.warn).toHaveBeenCalledWith("agent_chat.served_model_mismatch", expect.objectContaining({
      sessionId: session.id,
      provider: "pi",
      servedModel: "openrouter/claude-sonnet-5",
    }));
    service.forceDisposeAll();
  });
});

describe("a new chat's warm start", () => {
  type AppServer = { on: ReturnType<typeof vi.fn> };
  const appServers = (): AppServer[] => codexAppServerSpawns().map(({ callIndex }) => vi.mocked(spawn).mock.results[callIndex]!.value as AppServer);
  const exit = (appServer: AppServer): void => {
    const exits = appServer.on.mock.calls.filter(([event]) => event === "exit");
    expect(exits.length).toBeGreaterThan(0);
    for (const [, listener] of exits) (listener as (code: number, signal: null) => void)(1, null);
  };
  const draft = { sessionId: "11111111-2222-4333-8444-555555555556", laneId: "lane-1", provider: "codex" as const, model: "gpt-5.4" };

  it.each(["after the service stopped", "while the draft is open", "while the draft is open and Codex is ready"])("writes nothing when the Codex app-server exits %s", async (when) => {
    if (!when.endsWith("ready")) mockState.delayedCodexMethods.add("initialize");
    const events: AgentChatEventEnvelope[] = [];
    const { service, sessionService } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    expect(await service.prewarmDraft(draft)).toMatchObject({ warming: true });
    await vi.waitFor(() => expect(appServers()).toHaveLength(1));
    if (when.endsWith("ready")) {
      await vi.waitFor(() => expect(mockState.codexRequestPayloads.some(({ method }) => method === "account/read")).toBe(true));
      await new Promise((resolve) => setImmediate(resolve));
    }

    if (when.startsWith("after")) service.forceDisposeAll();
    exit(appServers()[0]!);
    await new Promise((resolve) => setImmediate(resolve));

    // A draft has no row, and after a stop the database is closed, so a write would end the brain.
    expect(sessionService.reopen).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    service.forceDisposeAll();
  });

  it.each(["initialize", "skills/extraRoots/set"])("stops the Codex app-server of a draft that another model replaces before Codex answers %s", async (method) => {
    mockState.delayedCodexMethods.add(method);
    const { service } = createService({ getAdeCliAgentEnv: () => ({ ...process.env, ADE_AGENT_SKILLS_DIRS: os.tmpdir() }) });
    const processKill = vi.spyOn(process, "kill").mockReturnValue(true);
    try {
      await service.prewarmDraft(draft);
      await vi.waitFor(() => expect(mockState.codexRequestPayloads.some((payload) => payload.method === method)).toBe(true));
      await service.prewarmDraft({ ...draft, model: "gpt-5.5" });
      await expectProcessTreeSignalled({ callIndex: codexAppServerSpawns()[0]!.callIndex, signal: "SIGTERM", processKill });
    } finally {
      service.forceDisposeAll();
      processKill.mockRestore();
    }
  });

  it("starts no Codex app-server for a draft that ended while DAEX downloaded Codex", async () => {
    let finish!: () => void;
    const download = vi.spyOn(onDemandTools, "pinnedToolDownload").mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve(undefined as never); }));
    const { service } = createService();
    try {
      await service.prewarmDraft(draft);
      await vi.waitFor(() => expect(download).toHaveBeenCalled());
      service.forceDisposeAll();
      finish();
      await new Promise((resolve) => setImmediate(resolve));
      expect(appServers()).toHaveLength(0);
    } finally {
      service.forceDisposeAll();
      download.mockRestore();
    }
  });

  it("ends a stopped Claude turn at once while DAEX still downloads Claude Code", async () => {
    const download = vi.spyOn(onDemandTools, "pinnedToolDownload").mockReturnValue(new Promise(() => undefined));
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    try {
      const session = await service.createSession({ laneId: "lane-1", provider: "claude", model: "claude-opus-5-5", modelId: "anthropic/claude-opus-5-5" });
      // The second turn has no warm-up to wait on: the Stop ended it.
      for (const turn of [1, 2]) {
        void service.sendMessage({ sessionId: session.id, text: "hi" }).catch(() => undefined);
        await vi.waitFor(() => expect(events.filter(({ event }) => event.type === "system_notice" && event.status === "agent_download")).toHaveLength(turn));
        // A setting that resets the warm-up must not end the wait's Stop.
        if (turn === 1) await service.updateSession({ sessionId: session.id, fastMode: true });
        await service.interrupt({ sessionId: session.id });
        await vi.waitFor(async () => expect((await service.getSessionSummary(session.id))?.status).toBe("idle"));
      }
    } finally {
      service.forceDisposeAll();
      download.mockRestore();
    }
  });
});

describe("cloudSubscriptionRefusal for Codex on DAEX Cloud", () => {
  it("refuses non-base default codex-2 even with ambient OPENAI_API_KEY, and allows auto/keyring apiKey routes", async () => {
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cloud-codex-refusal-"));
    const baseCodex = path.join(adeHome, ".codex");
    fs.mkdirSync(baseCodex, { recursive: true });
    vi.stubEnv("ADE_HOME", adeHome);
    vi.stubEnv("CODEX_HOME", baseCodex);
    vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", "cloudbox01");
    vi.stubEnv("OPENAI_API_KEY", "sk-ambient-base-key");
    const { getMachineProviderInstanceStore, resetSharedProviderInstanceStoresForTests } = await import(
      "../../../../../ade-cli/src/services/providerInstances/providerInstanceStore"
    );
    const providerIdentity = await import("../usage/providerAccountIdentity");
    resetSharedProviderInstanceStoresForTests();
    const readNative = vi.spyOn(providerIdentity, "readNativeCodexAccount");
    const { service } = createService();
    try {
      const store = getMachineProviderInstanceStore();
      const { instance: secondary } = store.create({ provider: "codex", label: "Work" });
      store.setDefault(secondary.id);
      fs.mkdirSync(secondary.configHome, { recursive: true });
      fs.writeFileSync(path.join(secondary.configHome, "auth.json"), JSON.stringify({ tokens: { refresh_token: "sub-tok" } }), "utf8");
      // Default is secondary (codex-2): ambient OPENAI_API_KEY must NOT satisfy secondary subscription account.
      await expect(service.createSession({
        laneId: "lane-1", provider: "codex", model: "gpt-5.4", modelId: "openai/gpt-5.4",
      })).rejects.toThrow(/CLI session/i);

      // Base codex configured with auto/keyring whose native account is apiKey must be allowed!
      store.setDefault("codex");
      fs.writeFileSync(path.join(baseCodex, "config.toml"), 'cli_auth_credentials_store = "auto"\n', "utf8");
      readNative.mockResolvedValueOnce({ type: "apiKey" });
      const created = await service.createSession({
        laneId: "lane-1", provider: "codex", model: "gpt-5.4", modelId: "openai/gpt-5.4",
      });
      expect(created.provider).toBe("codex");
    } finally {
      service.forceDisposeAll();
      readNative.mockRestore();
      resetSharedProviderInstanceStoresForTests();
      vi.unstubAllEnvs();
      fs.rmSync(adeHome, { recursive: true, force: true });
    }
  });
});
