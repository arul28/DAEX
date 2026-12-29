import * as antigravityLog from "./acpHost/acpDialects/antigravitySessionLog";
import { withBrainIssueRecorder } from "../../../../../ade-cli/src/test/brainIssueRecorder";
import { installProviderLoginGate } from "../providerLogins/providerLoginHooks";
import type { AgentChatEventEnvelope } from "./agentChatService.testHarness";
import {
  claudeSdkCreateSessionCompat,
  claudeSdkResumeSessionCompat,
  createCtoMemoryService,
  createCtoStateService,
  createLogger,
  createScheduledWorkDb,
  createService,
  flushAllQueuedTranscriptWrites,
  fs,
  gzipSync,
  injectFsFault,
  mockState,
  os,
  parseAgentChatTranscript,
  path,
  readPersistedChatState,
  readThreadPointerLedger,
  tmpRoot,
  waitForFakeTimerCondition,
  writePersistedChatState,
} from "./agentChatService.testHarness";
import { openFreshKvDb } from "../../../test/freshKvDb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as harnessLaunch from "./harnessPresetLaunch";

// These tests poll the real filesystem for a write the service performs
// asynchronously with no completion receipt to await. vitest's default
// `vi.waitFor` budget is one second, which is simply too tight for that I/O
// inside a 1150-test file under parallel load — it was the second-largest
// source of flakes here. The bound below is explicit and generous; a genuine
// regression still fails the assertion, just later.
describe("durable chat metadata and transcript continuity", () => {
  it("continues from the source transcript in another CLI without writing to the chat or another lane", async () => {
    vi.stubEnv("CURSOR_API_KEY", "cursor-test-key");
    const { service } = createService();
    try {
      const source = await service.createSession({
        laneId: "lane-1", provider: "cursor", model: "composer-2", modelId: "cursor/composer-2",
      });
      await service.sendMessage({ sessionId: source.id, text: "Original user turn 732" }, { awaitDispatch: true });
      await vi.waitFor(() => { expect(source.status).toBe("idle"); });
      const query = { sessionId: source.id, modelId: "openai/gpt-5", laneId: "lane-1" };
      const replay = service.resolveCliChatHistory(query);
      expect(replay).toContain("Original user turn 732");
      expect(() => service.resolveCliChatHistory({ ...query, laneId: "other" })).toThrow();
      expect(source.provider).toBe("cursor");
      expect(source.status).toBe("idle");
    } finally {
      service.forceDisposeAll();
      vi.unstubAllEnvs();
    }
  });

  const chatSessionsDir = () => path.join(tmpRoot, ".ade", "cache", "chat-sessions");
  const metadataPath = (sessionId: string) => path.join(chatSessionsDir(), `${sessionId}.json`);
  const ledgerPath = () => path.join(chatSessionsDir(), "thread-pointers.jsonl");

  async function completeCodexTurn(turnPromise: Promise<unknown>, text = "done"): Promise<void> {
    await vi.waitFor(() => {
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(true);
    }, { timeout: 10_000, interval: 25 });
    const turnNumber = mockState.codexTurnCounter;
    mockState.emitCodexPayload({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { turn: { id: `turn-${turnNumber}`, status: "inProgress" } },
    });
    mockState.emitCodexPayload({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { turnId: `turn-${turnNumber}`, delta: text },
    });
    mockState.emitCodexPayload({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { turn: { id: `turn-${turnNumber}`, status: "completed" } },
    });
    await turnPromise;
  }

  it("reports only a detached dispatch defect and leaves awaited errors to their caller", async () => {
    await withBrainIssueRecorder(async (issues) => {
      const { service } = createService();
      const prepare = async () => {
        const session = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
        return { sessionId: session.id, text: "private fixture" };
      };
      const awaited = await prepare();
      const offline = await prepare();
      const detached = await prepare();
      const failed = vi.fn();
      try {
        // A synchronous throw before dispatch, outside the provider's asynchronous error handling.
        installProviderLoginGate(() => { throw new TypeError("private fixture"); });
        await expect(service.sendMessage(awaited, { awaitBackendDispatch: true })).rejects.toThrow("private fixture");
        expect(issues).toEqual([]);
        installProviderLoginGate(() => { throw new TypeError("fetch failed"); });
        await service.sendMessage(offline, { onDispatchFailed: failed });
        await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
        expect(issues).toEqual([]);
        installProviderLoginGate(() => { throw new TypeError("private fixture"); });
        await service.sendMessage(detached, { onDispatchFailed: failed });
        await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(2));
        expect(issues).toEqual([["brain", "chat_dispatch", "codex_defect"]]);
      } finally {
        installProviderLoginGate(null);
      }
    });
  });

  it.each(["ENOSPC", "ENOTDIR"])("keeps live repair atomic on %s and reports only the underlying defect", async (code) => {
    await withBrainIssueRecorder(async (issues) => {
      const { service } = createService();
      const { id } = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      await flushAllQueuedTranscriptWrites();
      const file = path.join(tmpRoot, ".ade", "transcripts", "chat", `${id}.jsonl`);
      const request = { chatSessionId: id, laneId: "lane-1", sourceSessionId: "source", sourcePath: "fixture" };
      const row = (sequence: number, messageId: string, event: object) => JSON.stringify({
        sessionId: id, sequence, event,
        provenance: { targetKind: "external_import", sourceSessionId: "source", laneId: "lane-1", messageId },
      });
      const before = [
        row(1, "agy:1:text", { type: "text", text: "short" }),
        row(2, "agy:1:clipped", { type: "system_notice", message: "the copy shows its start." }),
      ].join("\n") + "\n";
      fs.writeFileSync(file, before);
      const generation = service.getChatLogState(id)?.historyGeneration;
      const source = vi.spyOn(antigravityLog, "readOriginalAntigravityMessage").mockReturnValue({ imported: "short", full: "short reply" });
      const fault = injectFsFault({
        op: "renameSync",
        ...(code === "ENOTDIR" ? { error: () => Object.assign(new Error(code), { code }) } : {}),
        matchPath: (candidate) => path.resolve(candidate) === path.resolve(metadataPath(id)),
      });
      try {
        const { digest } = await service.repairRecoveredMessages(request);
        await expect(service.repairRecoveredMessages({ ...request, digest })).rejects.toMatchObject({
          adeExpected: "user", message: "Could not save the new history generation. Repair stopped.",
        });
        expect(service.getChatLogState(id)?.historyGeneration).toBe(generation);
        expect(fs.readFileSync(file, "utf8")).toBe(before);
        expect(issues).toEqual(code === "ENOTDIR" ? [["brain", "chat_persist", "invalid_target_backup_matches"]] : []);
      } finally {
        fault.restore();
        source.mockRestore();
      }
    });
  });

  it("preserves prior metadata on ENOSPC and succeeds on the next persist", async () => {
    const first = createService();
    const session = await first.service.createSession({
      laneId: "lane-1",
      provider: "codex",
      model: "gpt-5.4",
    });
    first.service.forceDisposeAll();
    writePersistedChatState(session.id, {
      ...readPersistedChatState(session.id),
      threadId: "thread-resumed",
    });

    const { service, logger } = createService();
    await service.resumeSession({ sessionId: session.id });
    const before = fs.readFileSync(metadataPath(session.id));
    const renameFault = injectFsFault({
      op: "renameSync",
      matchPath: (candidate) => path.resolve(candidate) === path.resolve(metadataPath(session.id)),
    });

    mockState.emitCodexPayload({
      jsonrpc: "2.0",
      method: "thread/deleted",
      params: { threadId: "thread-resumed" },
    });
    await vi.waitFor(() => {
      expect(logger.warn).toHaveBeenCalledWith(
        "agent_chat.persist_failed",
        expect.objectContaining({ sessionId: session.id, lkgUpdated: true }),
      );
    }, { timeout: 10_000, interval: 25 });
    expect(fs.readFileSync(metadataPath(session.id))).toEqual(before);
    expect(readPersistedChatState(session.id).threadId).toBe("thread-resumed");
    expect(fs.readdirSync(chatSessionsDir()).filter((name) => name.includes(".tmp-"))).toEqual([]);

    renameFault.restore();
    await service.updateSession({ sessionId: session.id, title: "Persist after ENOSPC" });
    expect(readPersistedChatState(session.id).threadId).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(`${metadataPath(session.id)}.lkg`, "utf8")).threadId).toBe("thread-resumed");
  });

  it("recovers a corrupt primary from the lkg and logs the recovery", async () => {
    const first = createService();
    const session = await first.service.createSession({
      laneId: "lane-1",
      provider: "codex",
      model: "gpt-5.4",
    });
    first.service.forceDisposeAll();
    const recoveredState = {
      ...readPersistedChatState(session.id),
      threadId: "thread-from-lkg",
    };
    fs.writeFileSync(`${metadataPath(session.id)}.lkg`, JSON.stringify(recoveredState, null, 2));
    fs.writeFileSync(metadataPath(session.id), "{");

    const { service, logger } = createService();
    const resumed = await service.resumeSession({ sessionId: session.id });
    expect(resumed.threadId).toBe("thread-from-lkg");
    expect(logger.warn).toHaveBeenCalledWith(
      "agent_chat.persisted_state_recovered_lkg",
      { sessionId: session.id },
    );
  });

  it("records pointer changes, avoids restart duplicates, and compacts above 64 KiB", async () => {
    const first = createService();
    const session = await first.service.createSession({
      laneId: "lane-1",
      provider: "codex",
      model: "gpt-5.4",
    });
    const firstTurn = first.service.runSessionTurn({ sessionId: session.id, text: "start a thread" });
    await vi.waitFor(() => {
      expect(readThreadPointerLedger(chatSessionsDir()).get(session.id)?.pointer).toBe("thread-1");
    }, { timeout: 10_000, interval: 25 });
    await completeCodexTurn(firstTurn);
    first.service.forceDisposeAll();
    await flushAllQueuedTranscriptWrites();
    const lineCountBeforeRestart = fs.readFileSync(ledgerPath(), "utf8").trim().split("\n").length;

    const second = createService();
    await second.service.resumeSession({ sessionId: session.id });
    expect(fs.readFileSync(ledgerPath(), "utf8").trim().split("\n")).toHaveLength(lineCountBeforeRestart);

    const oldEntry = {
      sessionId: "older-session",
      provider: "codex",
      pointer: "old",
      prevPointer: null,
      reason: "persist_change",
      at: "2026-01-01T00:00:00.000Z",
    };
    const newEntry = { ...oldEntry, pointer: "new", prevPointer: "old", at: "2026-01-02T00:00:00.000Z" };
    fs.appendFileSync(
      ledgerPath(),
      `${JSON.stringify(oldEntry)}\n${JSON.stringify(newEntry)}\n${"x".repeat(70 * 1024)}\n`,
    );
    mockState.emitCodexPayload({
      jsonrpc: "2.0",
      method: "thread/deleted",
      params: { threadId: "thread-1" },
    });
    await vi.waitFor(() => {
      expect(fs.statSync(ledgerPath()).size).toBeLessThanOrEqual(64 * 1024);
      expect(readThreadPointerLedger(chatSessionsDir()).get(session.id)?.pointer).toBeNull();
    }, { timeout: 10_000, interval: 25 });
    expect(readThreadPointerLedger(chatSessionsDir()).get("older-session")?.pointer).toBe("new");
  });

  it("leaves no chat state file behind for a Codex model-list probe", async () => {
    const { service } = createService();
    mockState.codexRequestPayloads = [];
    await service.getAvailableModels({ provider: "codex" });
    expect(mockState.codexRequestPayloads.some((payload) => payload.method === "model/list")).toBe(true);
    await flushAllQueuedTranscriptWrites();
    const probeFiles = (fs.existsSync(chatSessionsDir()) ? fs.readdirSync(chatSessionsDir()) : [])
      .filter((name) => name.endsWith(".json"))
      .filter((name) => {
        try {
          return JSON.parse(fs.readFileSync(path.join(chatSessionsDir(), name), "utf8"))?.laneId === "temporary";
        } catch {
          return false;
        }
      });
    expect(probeFiles).toEqual([]);
    service.forceDisposeAll();
  });

  it("isolates a truncated transcript tail before the next user event", async () => {
    const { service, logger } = createService();
    const session = await service.createSession({
      laneId: "lane-1",
      provider: "codex",
      model: "gpt-5.4",
    });
    const transcriptFile = path.join(tmpRoot, ".ade", "transcripts", "chat", `${session.id}.jsonl`);
    const prefix: AgentChatEventEnvelope = {
      sessionId: session.id,
      sequence: 1,
      timestamp: "2026-01-01T00:00:00.000Z",
      event: { type: "text", text: "valid prefix" },
    };
    const fragment = "{\"id\":\"truncated";
    fs.writeFileSync(transcriptFile, `${JSON.stringify(prefix)}\n${fragment}`, "utf8");

    const turn = service.runSessionTurn({ sessionId: session.id, text: "fresh user event" });
    await vi.waitFor(() => {
      const raw = fs.readFileSync(transcriptFile, "utf8");
      expect(raw).toContain(`${fragment}\n{`);
      expect(raw).toContain("fresh user event");
    }, { timeout: 10_000, interval: 25 });
    await completeCodexTurn(turn, "fresh response");

    const raw = fs.readFileSync(transcriptFile, "utf8");
    const lines = raw.trimEnd().split("\n");
    expect(JSON.parse(lines[0]!)).toEqual(prefix);
    expect(lines[1]).toBe(fragment);
    expect(JSON.parse(lines[2]!).event).toMatchObject({ type: "user_message", text: "fresh user event" });
    const actualTranscript = await vi.importActual<typeof import("../../../shared/chatTranscript")>("../../../shared/chatTranscript");
    const parsed = actualTranscript.parseAgentChatTranscript(raw);
    expect(parsed).toEqual(expect.arrayContaining([
      expect.objectContaining({ timestamp: prefix.timestamp, event: expect.objectContaining({ text: "valid prefix" }) }),
      expect.objectContaining({ event: expect.objectContaining({ type: "user_message", text: "fresh user event" }) }),
    ]));
    expect(logger.warn).toHaveBeenCalledWith(
      "agent_chat.transcript_tail_healed",
      { path: path.resolve(transcriptFile), priorSize: Buffer.byteLength(`${JSON.stringify(prefix)}\n${fragment}`) },
    );
  });
});

describe("DAEX Cloud computers a chat borrowed", () => {
  it("releases what an ended chat, side chat or lane borrowed, and never what a moved chat did", async () => {
    const ended: Array<{ sessionId: string; ended: string }> = [];
    const { db } = createScheduledWorkDb();
    const { service, sessionService } = createService({
      db,
      cloudRunnerChats: {
        ended: (event: { sessionIds: readonly string[]; ended: string }) =>
          ended.push(...event.sessionIds.map((sessionId) => ({ sessionId, ended: event.ended }))),
        reopened: () => {},
        moved: () => {},
      },
    });
    const create = async () => (await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" })).id;
    const moveAway = (sessionId: string, state: string) => db.setJson(`agent-chat-cross-machine-move:v1:${sessionId}`, {
      record: { handoffId: `handoff-${state}`, state, targetMachineKey: "mk_dest", targetMachineName: "Mac Studio", targetSessionId: "dest-chat" },
      request: { targetMachineKey: "mk_dest" },
    });

    const normal = await create();
    await service.deleteSession({ sessionId: normal });
    const moved = await create();
    moveAway(moved, "continued");
    await service.deleteSession({ sessionId: moved });
    // A Lead deleted without its threads still gives back its own; a chat a scout takes over hands it on.
    const lead = await create();
    await service.deleteSession({ sessionId: lead, keepSubagents: true });
    const adopted = await create();
    await service.deleteSession({ sessionId: adopted, keepSubagents: true, keepCloudRunners: true });
    expect(ended).toEqual([normal, lead].map((sessionId) => ({ sessionId, ended: "deleted" })));

    const parent = await create();
    const side = await create();
    await service.dispose({ sessionId: side });
    writePersistedChatState(side, { ...(readPersistedChatState(side) ?? {}), sideChatParentSessionId: parent });
    ended.length = 0;
    await service.endSideChat({ sessionId: side });
    expect(ended).toEqual([{ sessionId: side, ended: "deleted" }]);

    // A lane: its open and archived chats and its CLIs, read before their rows go.
    const archived = await create();
    await service.archiveSession({ sessionId: archived });
    const movedInLane = await create();
    moveAway(movedInLane, "sending");
    sessionService.create({
      sessionId: "cli-in-lane",
      laneId: "lane-1",
      ptyId: null,
      tracked: true,
      title: "Claude Code",
      startedAt: new Date().toISOString(),
      transcriptPath: "",
      toolType: "claude",
    });
    ended.length = 0;
    const release = service.prepareCloudRunnerRelease("lane-1", "deleted");
    expect(ended).toEqual([]);
    release();
    const releasedIds = ended.map((event) => event.sessionId);
    expect(releasedIds).toEqual(expect.arrayContaining([parent, archived, "cli-in-lane"]));
    expect(releasedIds).not.toContain(movedInLane);
    await service.disposeAll();
  });
});

describe("once-per-thread sections across a brain restart", () => {
  beforeEach(() => {
    vi.stubEnv("CODEX_HOME", path.join(tmpRoot, ".codex"));
    vi.stubEnv("OPENAI_API_KEY", "test-cto-key");
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  async function createCtoServices() {
    const adeDir = path.join(tmpRoot, ".ade");
    fs.mkdirSync(adeDir, { recursive: true });
    const db = await openFreshKvDb(path.join(adeDir, "ade.db"), createLogger() as any);
    const ctoMemoryService = createCtoMemoryService({ adeDir });
    const ctoStateService = createCtoStateService({ db, projectId: "project-test", adeDir, ctoMemoryService });
    // Not about the opening turn: keep it from dispatching in the background.
    ctoStateService.completeOnboardingStep("intro");
    return { db, ctoStateService, ctoMemoryService };
  }

  const turnStarts = () => mockState.codexRequestPayloads.filter((payload) => payload.method === "turn/start");
  const lastTurnText = (): string => {
    const input = (turnStarts().at(-1)?.params as { input?: Array<{ text?: unknown }> } | undefined)?.input ?? [];
    return input.map((entry) => (typeof entry.text === "string" ? entry.text : "")).join("\n");
  };
  async function ctoTurn(service: ReturnType<typeof createService>["service"], sessionId: string, text: string): Promise<string> {
    mockState.codexRequestPayloads = [];
    await service.sendMessage({ sessionId, text });
    await vi.waitFor(() => expect(turnStarts().length).toBe(1), { timeout: 10_000, interval: 25 });
    const sent = lastTurnText();
    const turnId = `turn-${mockState.codexTurnCounter}`;
    mockState.emitCodexPayload({ jsonrpc: "2.0", method: "turn/started", params: { turn: { id: turnId, status: "inProgress" } } });
    mockState.emitCodexPayload({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { turnId, delta: `Re: ${text}` } });
    mockState.emitCodexPayload({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
    return sent;
  }
  async function restart(service: ReturnType<typeof createService>["service"]): Promise<void> {
    service.forceDisposeAll();
    await flushAllQueuedTranscriptWrites();
  }

  // The live regression: a brain restart forgot what the resumed thread held
  // and re-sent the CTO's whole prefix (~112 KB) into the very same thread.
  it("does not re-send the CTO prefix or the tail into the same thread after a restart, and does on a new thread or changed content", async () => {
    const { db, ctoStateService, ctoMemoryService } = await createCtoServices();
    const first = createService({ ctoStateService, ctoMemoryService });
    const session = await first.service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4", identityKey: "cto" });
    const opening = await ctoTurn(first.service, session.id, "What is on fire?");
    expect(opening).toContain("CTO Runtime Identity");
    expect(opening).toContain("CTO Context");
    expect(await ctoTurn(first.service, session.id, "And the runner?")).not.toContain("CTO Runtime Identity");
    const threadId = readPersistedChatState(session.id).threadId;
    expect(threadId).toBeTruthy();
    await restart(first.service);

    // Same thread resumed: nothing once-per-thread rides again.
    const second = createService({ ctoStateService, ctoMemoryService });
    const resumed = await ctoTurn(second.service, session.id, "Back yet?");
    expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/resume")).toBe(true);
    expect(readPersistedChatState(session.id).threadId).toBe(threadId);
    for (const held of ["CTO Runtime Identity", "CTO Context", "## Rules", "- Running now:", "Recent Conversation Tail"]) {
      expect(resumed).not.toContain(held);
    }
    expect(resumed).toContain("The person's time:");

    // Edited identity under the same thread: the static block moves with it.
    ctoStateService.updateIdentity({ name: "Ada" });
    await restart(second.service);
    const third = createService({ ctoStateService, ctoMemoryService });
    const renamed = await ctoTurn(third.service, session.id, "Who are you?");
    expect(renamed).toContain("CTO Runtime Identity");
    expect(renamed).toContain("You are Ada.");
    expect(renamed).not.toContain("## Rules");
    await restart(third.service);

    // A different provider thread than the markers were saved for holds none of it.
    writePersistedChatState(session.id, { ...readPersistedChatState(session.id), threadId: "thread-rotated" });
    mockState.codexResponseOverrides.set("thread/resume", { thread: { id: "thread-rotated" } });
    const fourth = createService({ ctoStateService, ctoMemoryService });
    const rotated = await ctoTurn(fourth.service, session.id, "Still there?");
    expect(rotated).toContain("CTO Runtime Identity");
    expect(rotated).toContain("CTO Context");
    expect(rotated).toContain("Recent Conversation Tail");

    fourth.service.forceDisposeAll();
    db.close();
  });

  // Settings saved the same model without its key. The switch stops the provider, so it must not run in a reconnect.
  it("drops a scout's saved key only after its chat has reconnected", async () => {
    const launch = vi.spyOn(harnessLaunch, "resolveLaunchBrain").mockReturnValue({
      status: "ready", provider: "codex", presetId: null, model: "gpt-5.4", passthroughModelId: true, env: {},
    });
    try {
      const { db, ctoStateService, ctoMemoryService } = await createCtoServices();
      ctoStateService.updateIdentity({ modelPreferences: { provider: "codex", model: "gpt-5.4", modelId: "openai/gpt-5.4" } });
      const first = createService({ ctoStateService, ctoMemoryService });
      const { id: sessionId } = await first.service.ensureIdentitySession({ identityKey: "cto", laneId: "lane-1" });
      await ctoTurn(first.service, sessionId, "What is on fire?");
      await restart(first.service);
      const saved = readPersistedChatState(sessionId);
      writePersistedChatState(sessionId, {
        ...saved,
        credentialId: "key-1",
        continuityRecovery: { state: "required", reason: "unknown", provider: "codex", originalThreadId: saved.threadId!, at: new Date().toISOString() },
      });

      const { service } = createService({ ctoStateService, ctoMemoryService });
      const reconcile = async () => {
        await service.ensureIdentitySession({ identityKey: "cto", laneId: "lane-1" });
        return readPersistedChatState(sessionId).credentialId;
      };
      mockState.delayedCodexMethods.add("thread/resume");
      const reconnect = service.recoverContinuity({ sessionId, mode: "retry_original" });
      await vi.waitFor(() => expect(mockState.pendingCodexResponses).toHaveLength(1));
      expect(await reconcile()).toBe("key-1");
      mockState.delayedCodexMethods.clear();
      mockState.pendingCodexResponses.splice(0).forEach((answer) => answer());
      expect(await reconnect).toMatchObject({ ok: true });
      expect(await reconcile()).toBeUndefined();
      service.forceDisposeAll();
      db.close();
    } finally {
      launch.mockRestore();
    }
  });

  it("hydrates a state file from before the markers as nothing staged", async () => {
    const { db, ctoStateService, ctoMemoryService } = await createCtoServices();
    const first = createService({ ctoStateService, ctoMemoryService });
    const session = await first.service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4", identityKey: "cto" });
    await ctoTurn(first.service, session.id, "What is on fire?");
    await restart(first.service);
    const { stagedSections: _dropped, ...legacy } = readPersistedChatState(session.id) as Record<string, unknown>;
    writePersistedChatState(session.id, legacy);

    const second = createService({ ctoStateService, ctoMemoryService });
    expect(await ctoTurn(second.service, session.id, "Back yet?")).toContain("CTO Runtime Identity");
    second.service.forceDisposeAll();
    db.close();
  });
});

it("keeps selected accounts off the Cloud key and carries explicit keys only within the same provider", async () => {
  const { service } = createService();
  const adeHome = fs.mkdtempSync(path.join(tmpRoot, "ade-codex-cloud-default-"));
  const codexHome = path.join(adeHome, ".codex");
  fs.mkdirSync(codexHome, { recursive: true });
  vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", "cloudbox02");
  vi.stubEnv("ADE_HOME", adeHome);
  vi.stubEnv("CODEX_HOME", codexHome);
  vi.stubEnv("OPENAI_API_KEY", "");
  const accounts = await import("../../../../../ade-cli/src/services/providerInstances/providerInstanceStore");
  const { getMachineProviderInstanceStore, resetSharedProviderInstanceStoresForTests } = accounts;
  const apiKeyStore = await import("../ai/apiKeyStore");
  resetSharedProviderInstanceStoresForTests();
  const summarySpy = vi.spyOn(apiKeyStore, "getApiCredentialSummary").mockReturnValue({
    provider: "openai", credentialId: "default", label: "OpenAI API key",
    source: "store", envVar: "OPENAI_API_KEY", updatedAt: "2026-01-01T00:00:00.000Z",
  } as any);
  const brainSpy = vi.spyOn(harnessLaunch, "resolveLaunchBrain").mockReturnValue({
    status: "ready", provider: "codex", instanceId: null, env: {},
  } as any);
  try {
    const store = getMachineProviderInstanceStore();
    const secondary = store.create({ provider: "codex", label: "Work" }).instance;
    store.setDefault(secondary.id);

    // A secondary default and a selected base both stay off the stored key.
    for (const instanceId of [undefined, "codex"]) {
      await expect(service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4", instanceId }))
        .rejects.toThrow(/ChatGPT and Codex subscriptions on DAEX Cloud can only run in a CLI session/);
    }
    // Explicitly selected credential route still works regardless of default Codex account.
    const explicitCredSession = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4", credentialId: "default" });
    expect(explicitCredSession.credentialId).toBe("default");
    // Cloud preflight and creation must agree, even when a brief changes models.
    const brief = await service.handoffSession({ sourceSessionId: explicitCredSession.id, mode: "brief", targetModelId: "openai/gpt-5.5" });
    expect(brief.session.credentialId).toBe("default");
    const other = await service.handoffSession({ sourceSessionId: explicitCredSession.id, mode: "brief", targetModelId: "opencode/openai/gpt-5.4-mini" });
    expect(other.session.credentialId).toBeFalsy();

    // A paid switch requires a deliberate choice, even with a usable default key.
    const source = await service.createSession({
      laneId: "lane-1", provider: "opencode", model: "openai/gpt-5.4-mini", modelId: "opencode/openai/gpt-5.4-mini",
    });
    const pick = { sessionId: source.id, modelId: "openai/gpt-5.4", presetId: null, cloudApiKey: "codex" as const, cloudKeyVersion: "a".repeat(32) };
    const key = { provider: "openai", credentialId: "default", label: "Native", source: "store" as const, createdAt: "", updatedAt: "", useWhenSignedOut: false };
    summarySpy.mockReturnValue({ ...key, rejectedAt: new Date().toISOString() });
    await expect(service.updateSession(pick)).rejects.toThrow(/rejected API key/);
    expect((await service.getSessionSummary(source.id))?.provider).toBe("opencode");
    summarySpy.mockReturnValue({ ...key, keyVersion: "b".repeat(32) });
    await expect(service.updateSession(pick)).rejects.toThrow(/API key changed/);
    expect((await service.getSessionSummary(source.id))?.provider).toBe("opencode");
    summarySpy.mockReturnValue({ ...key, keyVersion: pick.cloudKeyVersion });
    await expect(service.updateSession(pick)).resolves.toMatchObject({ provider: "codex", credentialId: "default" });
    expect((await service.getSessionSummary(source.id))?.credentialId).toBe("default");
  } finally {
    summarySpy.mockRestore();
    brainSpy.mockRestore();
    resetSharedProviderInstanceStoresForTests();
    vi.unstubAllEnvs();
    service.forceDisposeAll();
  }
});

describe("explicit provider-thread continuity recovery", () => {
  const metadataPath = (sessionId: string) => path.join(tmpRoot, ".ade", "cache", "chat-sessions", `${sessionId}.json`);
  const ledgerPath = () => path.join(tmpRoot, ".ade", "cache", "chat-sessions", "thread-pointers.jsonl");
  const transcriptPath = (sessionId: string) => path.join(tmpRoot, ".ade", "transcripts", "chat", `${sessionId}.jsonl`);

  // Rollout-probe classification must not depend on the machine's real
  // ~/.codex tree: an empty CODEX_HOME gives a deterministic completed
  // probe (definitive absence); tests that want "local history exists"
  // write a rollout fixture with writeCodexRolloutFixture.
  let codexHomeDir: string | null = null;
  beforeEach(() => {
    codexHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-codex-home-"));
    process.env.CODEX_HOME = codexHomeDir;
  });
  afterEach(() => {
    if (codexHomeDir) {
      fs.rmSync(codexHomeDir, { recursive: true, force: true });
      codexHomeDir = null;
    }
  });

  function writeCodexRolloutFixture(threadId: string): string {
    const rolloutDir = path.join(process.env.CODEX_HOME!, "sessions", "2026", "07", "12");
    fs.mkdirSync(rolloutDir, { recursive: true });
    const rolloutPath = path.join(rolloutDir, `rollout-2026-07-12T01-00-00-${threadId}.jsonl`);
    fs.writeFileSync(rolloutPath, `${JSON.stringify({ type: "session_meta" })}\n`, "utf8");
    return rolloutPath;
  }

  async function createPersistedCodexThread() {
    const first = createService();
    const session = await first.service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
    const turn = first.service.runSessionTurn({ sessionId: session.id, text: "Keep the original thread." });
    await vi.waitFor(() => expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(true));
    mockState.emitCodexPayload({ jsonrpc: "2.0", method: "turn/started", params: { turn: { id: "turn-1", status: "inProgress" } } });
    mockState.emitCodexPayload({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } } });
    await turn;
    first.service.forceDisposeAll();
    // `forceDisposeAll()` fires `flushAllQueuedTranscriptWrites()` without
    // awaiting it; drain the background libuv append before returning so tests
    // that overwrite or replace `.jsonl` with `.jsonl.gz` cannot race with it.
    await flushAllQueuedTranscriptWrites();
    mockState.codexRequestPayloads = [];
    return session;
  }

  it("resolves a native CLI launch only in the original lane and account with the saved rollout present", async () => {
    const session = await createPersistedCodexThread();
    const threadId = "01234567-89ab-7def-8123-456789abcdef";
    writePersistedChatState(session.id, { ...readPersistedChatState(session.id), threadId });
    const { service } = createService();
    const source = { sessionId: session.id, laneId: "lane-1", instanceId: "codex", provider: "codex", mode: "fork" } as const;
    try {
      await expect(service.resolveNativeCliChat(source)).rejects.toThrow(/history/);
      writeCodexRolloutFixture(threadId);
      await expect(service.resolveNativeCliChat({ ...source, instanceId: "other" })).rejects.toThrow(/original/);
      await expect(service.resolveNativeCliChat({ ...source, laneId: "other" })).rejects.toThrow(/original/);
      await expect(service.resolveNativeCliChat(source)).resolves.toBe(threadId);
      await expect(service.resolveNativeCliChat({ ...source, mode: "resume" })).resolves.toBe(threadId);
    } finally {
      service.forceDisposeAll();
    }
  });

  it("resumes the original verified rollout by path when Codex misses it by id, and sends once", async () => {
    const session = await createPersistedCodexThread();
    const file = writeCodexRolloutFixture("thread-1");
    fs.writeFileSync(file, JSON.stringify({ type: "session_meta", payload: { id: "thread-1" } }) + "\n");
    mockState.codexResponseOverrides.set("thread/resume", (payload) =>
      (payload.params as { path?: string }).path === fs.realpathSync(file)
        ? { thread: { id: "thread-1" } }
        : { error: { code: -32600, message: "no rollout found for thread id thread-1" } });
    const { service } = createService();
    try {
      await service.sendMessage({ sessionId: session.id, text: "Continue once." }, { awaitDispatch: true });
      expect(mockState.codexRequestPayloads.filter((p) => p.method === "thread/resume")).toHaveLength(2);
      expect(mockState.codexRequestPayloads.filter((p) => p.method === "turn/start")).toHaveLength(1);
      expect(mockState.codexRequestPayloads.some((p) => p.method === "thread/start")).toBe(false);
      expect(readPersistedChatState(session.id).continuityRecovery).toBeUndefined();
    } finally {
      service.forceDisposeAll();
    }
  });

  it("preserves the pointer and emits a failed turn plus recovery notice when resume reports not found", async () => {
    const session = await createPersistedCodexThread();
    // The provider claims the thread is gone but local history still exists,
    // so classification must not trust the deletion (reason "unknown").
    writeCodexRolloutFixture("thread-1");
    const resumeCommand = mockState.sessions.get(session.id)?.resumeCommand;
    mockState.codexResponseOverrides.set("thread/resume", { error: { code: -32000, message: "thread not found" } });
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });

    await expect(service.sendMessage({ sessionId: session.id, text: "Continue." }, { awaitDispatch: true }))
      .rejects.toThrow("Could not resume the original Codex chat");
    await vi.waitFor(() => expect(events.some((entry) => entry.event.type === "done" && entry.event.status === "failed")).toBe(true));

    expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/start")).toBe(false);
    expect(readPersistedChatState(session.id)).toMatchObject({
      threadId: "thread-1",
      continuityRecovery: { state: "required", reason: "unknown", originalThreadId: "thread-1" },
    });
    expect(mockState.sessions.get(session.id)?.resumeCommand).toBe(resumeCommand);
    expect(events.some((entry) => entry.event.type === "system_notice"
      && typeof entry.event.detail === "object"
      && entry.event.detail?.kind === "continuity_recovery")).toBe(true);
  });

  it.each([
    { cause: "MCP startup failures", message: "MCP server startup failed", kind: "provider_environment", resumes: 1 },
  ])("keeps $cause retryable without continuity recovery", async ({ message, kind, resumes }) => {
    const session = await createPersistedCodexThread();
    mockState.codexResponseOverrides.set("thread/resume", { error: { code: -32000, message } });
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });

    await expect(service.sendMessage({ sessionId: session.id, text: "Retry later." }, { awaitDispatch: true })).rejects.toThrow();
    await vi.waitFor(() => expect(events.some((entry) => entry.event.type === "error")).toBe(true));

    expect(readPersistedChatState(session.id).continuityRecovery).toBeUndefined();
    expect(readPersistedChatState(session.id).threadId).toBe("thread-1");
    expect(events.find((entry) => entry.event.type === "error")?.event).toMatchObject({
      errorInfo: { resumeFailure: { kind } },
    });
    expect(mockState.codexRequestPayloads.filter((payload) => payload.method === "thread/resume")).toHaveLength(resumes);
  });

  it.each([
    { entry: "a send", retry: false },
    // The receipt says the chat moved to a copy, not that it got the original back.
    { entry: "Try again", retry: true },
  ])("continues on a fork of a thread another process keeps holding via $entry", async ({ retry }) => {
    const session = await createPersistedCodexThread();
    if (retry) {
      writePersistedChatState(session.id, {
        ...readPersistedChatState(session.id),
        continuityRecovery: {
          state: "required",
          reason: "unknown",
          provider: "codex",
          originalThreadId: "thread-1",
          at: new Date().toISOString(),
        },
      });
    }
    mockState.codexResponseOverrides.set("thread/resume", (payload) => {
      const threadId = (payload.params as { threadId?: string } | undefined)?.threadId;
      return threadId === "thread-1"
        ? { error: { code: -32000, message: "thread thread-1 already has an active writer" } }
        : { thread: { id: threadId } };
    });
    mockState.codexResponseOverrides.set("thread/fork", { thread: { id: "thread-fork" } });
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const done = retry
        ? service.recoverContinuity({ sessionId: session.id, mode: "retry_original" })
        : service.sendMessage({ sessionId: session.id, text: "Carry on." }, { awaitDispatch: true });
      await vi.advanceTimersByTimeAsync(30_000);
      const result = await done;
      if (retry) expect(result).toMatchObject({ ok: true, threadId: "thread-fork" });
    } finally {
      vi.useRealTimers();
    }

    expect(mockState.codexRequestPayloads.find((payload) => payload.method === "thread/fork"))
      .toMatchObject({ params: { threadId: "thread-1" } });
    expect(readPersistedChatState(session.id)).toMatchObject({ threadId: "thread-fork" });
    expect(readPersistedChatState(session.id).continuityRecovery).toBeUndefined();
    expect(events.some((entry) => entry.event.type === "system_notice"
      && entry.event.message.includes("continued on a copy"))).toBe(true);
    if (retry) {
      const receipt = events.filter((entry) => entry.event.type === "system_notice"
        && typeof entry.event.detail === "object"
        && entry.event.detail?.kind === "continuity_recovery").at(-1)?.event as { message: string; detail?: unknown } | undefined;
      expect(receipt?.message).not.toBe("Reconnected to the original chat.");
      expect(receipt?.detail).toMatchObject({ state: "reconstructed", originalThreadId: "thread-1", reconstructedThreadId: "thread-fork" });
    } else {
      await vi.waitFor(() => expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(true));
      expect(mockState.codexRequestPayloads.find((payload) => payload.method === "turn/start"))
        .toMatchObject({ params: { threadId: "thread-fork" } });
    }
    service.forceDisposeAll();
  });

  it("a Stop during the fork past a writer lock ends the send at once", async () => {
    const session = await createPersistedCodexThread();
    mockState.codexResponseOverrides.set("thread/resume", { error: { code: -32000, message: "thread thread-1 already has an active writer" } });
    mockState.codexResponseOverrides.set("thread/fork", { thread: { id: "thread-fork" } });
    // The fork's process never answers.
    mockState.delayedCodexMethods.add("thread/fork");
    const { service } = createService();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let outcome: unknown = null;
      const sent = service.sendMessage({ sessionId: session.id, text: "Then stop." }, { awaitDispatch: true })
        .then(() => "sent", (error: unknown) => error);
      void sent.then((value) => { outcome = value; });
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/fork")).toBe(true));
      await service.interrupt({ sessionId: session.id });
      // Well short of the fork's own 30 s deadline.
      await vi.advanceTimersByTimeAsync(100);
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toContain("Stopped before the turn started");
    } finally {
      vi.useRealTimers();
    }
    expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(false);
    expect(readPersistedChatState(session.id).continuityRecovery).toBeUndefined();
    expect(readPersistedChatState(session.id).threadId).toBe("thread-1");
  });

  it("fails new turns fast while recovery is required without contacting the provider", async () => {
    const session = await createPersistedCodexThread();
    writePersistedChatState(session.id, {
      ...readPersistedChatState(session.id),
      continuityRecovery: {
        state: "required",
        reason: "thread_missing",
        provider: "codex",
        originalThreadId: "thread-1",
        at: new Date().toISOString(),
      },
    });
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    mockState.codexRequestPayloads = [];

    await expect(service.sendMessage({ sessionId: session.id, text: "Do not dispatch." }))
      .rejects.toMatchObject({ code: "continuity_recovery_required" });

    expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/start" || payload.method === "thread/resume")).toBe(false);
    expect(events.some((entry) => entry.event.type === "system_notice" && entry.event.message.includes("original AI session"))).toBe(true);
  });

  it.each([
    { entry: "a send", retry: false },
    // An older build called it "unknown" and left the chat blocked.
    { entry: "Try again", retry: true },
    { entry: "a mismatched file in the account folder", retry: true, wrongId: true },
  ])("recovers a missing Codex thread via $entry", async ({ retry, wrongId = false }) => {
    const session = await createPersistedCodexThread();
    if (wrongId) {
      const file = writeCodexRolloutFixture("thread-1");
      fs.writeFileSync(file, JSON.stringify({ type: "session_meta", payload: { id: "another-chat" } }) + "\n");
    }
    if (retry) {
      writePersistedChatState(session.id, {
        ...readPersistedChatState(session.id),
        continuityRecovery: { state: "required", reason: "unknown", provider: "codex", originalThreadId: "thread-1", at: new Date().toISOString() },
      });
    }
    mockState.codexResponseOverrides.set("thread/resume", { error: { code: -32600, message: "no rollout found for thread id thread-1" } });
    const { service } = createService();

    if (retry) {
      await expect(service.recoverContinuity({ sessionId: session.id, mode: "retry_original" })).resolves.toMatchObject({ ok: true });
    } else {
      await expect(service.sendMessage({ sessionId: session.id, text: "Continue." }, { awaitDispatch: true })).rejects.toThrow("no rollout found");
    }
    await vi.waitFor(() => expect(readPersistedChatState(session.id).continuityRecovery).toMatchObject({ state: "reconstructed", originalThreadId: "thread-1" }));
    expect(mockState.codexRequestPayloads.filter((payload) => payload.method === "turn/start")).toHaveLength(1);
    expect(mockState.codexRequestPayloads.filter((payload) => payload.method === "thread/resume")
      .some((payload) => Boolean((payload.params as { path?: string }).path))).toBe(false);
    service.forceDisposeAll();
  });

  it.each([
    { left: "by the switch", olderBuild: false },
    { left: "by an older build's switch", olderBuild: true },
  ])("a lost Codex thread $left to Claude no longer blocks the chat", async ({ olderBuild }) => {
    const session = await createPersistedCodexThread();
    writePersistedChatState(session.id, {
      ...readPersistedChatState(session.id),
      ...(olderBuild ? { provider: "claude", model: "claude-sonnet-5", modelId: "anthropic/claude-sonnet-5", threadId: undefined } : {}),
      continuityRecovery: {
        state: "required",
        reason: "unknown",
        provider: "codex",
        originalThreadId: "thread-1",
        at: new Date().toISOString(),
      },
    });
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    if (!olderBuild) await service.updateSession({ sessionId: session.id, modelId: "anthropic/claude-sonnet-5" });

    // The message box reads the summary: it must not hold the send back.
    expect((await service.getSessionSummary(session.id))?.continuityRecovery).toBeUndefined();
    const sent = await service.sendMessage({ sessionId: session.id, text: "Go on." }).then(() => null, (error: unknown) => error);
    expect(sent).toBeNull();
    // The old failure card is settled in the transcript.
    expect(events.filter((entry) => entry.event.type === "system_notice"
      && typeof entry.event.detail === "object"
      && entry.event.detail?.kind === "continuity_recovery").at(-1)?.event)
      .toMatchObject({ detail: { state: "reconstructed", originalThreadId: "thread-1" } });
    service.forceDisposeAll();
  });

  it("retries the original pointer explicitly and clears recovery on success", async () => {
    const session = await createPersistedCodexThread();
    writePersistedChatState(session.id, {
      ...readPersistedChatState(session.id),
      continuityRecovery: {
        state: "required",
        reason: "unknown",
        provider: "codex",
        originalThreadId: "thread-1",
        at: new Date().toISOString(),
      },
    });
    mockState.codexResponseOverrides.set("thread/resume", () => ({ thread: { id: "thread-1" } }));
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });

    await expect(service.recoverContinuity({ sessionId: session.id, mode: "retry_original" }))
      .resolves.toEqual(expect.objectContaining({ ok: true, mode: "retry_original", threadId: "thread-1" }));
    expect(readPersistedChatState(session.id).continuityRecovery).toBeUndefined();
    // Tagged so a reopened transcript settles the failure notice for this thread,
    // and keeps the failed turn's Retry because nothing resent that message.
    const receipt = events.find((entry) => entry.event.type === "system_notice" && entry.event.message === "Reconnected to the original chat.")?.event;
    expect(receipt).toMatchObject({
      detail: { kind: "continuity_recovery", state: "reconstructed", originalThreadId: "thread-1", originalThreadResumed: true },
    });
  });

  type ContinuityService = ReturnType<typeof createService>["service"];
  it.each([
    {
      entry: "a send",
      recovering: false,
      act: (service: ContinuityService, sessionId: string) =>
        expect(service.sendMessage({ sessionId, text: "Continue." }, { awaitDispatch: true }))
          .rejects.toThrow("already has an active writer"),
    },
    {
      entry: "Try again",
      recovering: true,
      act: (service: ContinuityService, sessionId: string) =>
        expect(service.recoverContinuity({ sessionId, mode: "retry_original" }))
          .resolves.toMatchObject({ ok: true, threadId: "thread-2" }),
    },
  ])("rebuilds from history when $entry meets a Codex thread another process will not release", async ({ recovering, act }) => {
    const session = await createPersistedCodexThread();
    if (recovering) {
      writePersistedChatState(session.id, {
        ...readPersistedChatState(session.id),
        continuityRecovery: {
          state: "required",
          reason: "unknown",
          provider: "codex",
          originalThreadId: "thread-1",
          at: new Date().toISOString(),
        },
      });
    }
    // Held by a process no DAEX app-server owns (the person's own `codex`).
    mockState.codexResponseOverrides.set("thread/resume", {
      error: { code: -32600, message: "thread thread-1 already has an active writer" },
    });
    const { service } = createService();
    mockState.codexRequestPayloads = [];

    await act(service, session.id);
    await vi.waitFor(() => expect(readPersistedChatState(session.id).continuityRecovery).toMatchObject({
      state: "reconstructed",
      originalThreadId: "thread-1",
      reconstructedThreadId: "thread-2",
    }));
    expect(mockState.codexRequestPayloads.filter((payload) => payload.method === "thread/start")).toHaveLength(1);
  });

  it("rejects a concurrent continuity recovery, and a model change, for the same session", async () => {
    const session = await createPersistedCodexThread();
    writePersistedChatState(session.id, {
      ...readPersistedChatState(session.id),
      continuityRecovery: {
        state: "required",
        reason: "unknown",
        provider: "codex",
        originalThreadId: "thread-1",
        at: new Date().toISOString(),
      },
    });
    mockState.codexResponseOverrides.set("thread/resume", { thread: { id: "thread-1" } });
    mockState.delayedCodexMethods.add("thread/resume");
    const { service } = createService();

    const first = service.recoverContinuity({ sessionId: session.id, mode: "retry_original" });
    await vi.waitFor(() => {
      expect(mockState.codexRequestPayloads.filter((payload) => payload.method === "thread/resume")).toHaveLength(1);
    });

    await expect(service.recoverContinuity({ sessionId: session.id, mode: "retry_original" }))
      .resolves.toEqual({ ok: false, mode: "retry_original", reason: "recovery_failed" });
    expect(mockState.codexRequestPayloads.filter((payload) => payload.method === "thread/resume")).toHaveLength(1);
    // The thread it gets would be written over the new model's.
    await expect(service.updateSession({ sessionId: session.id, modelId: "anthropic/claude-sonnet-5" })).rejects.toThrow("reconnecting this chat");

    mockState.pendingCodexResponses.splice(0).forEach((respond) => respond());
    await expect(first).resolves.toEqual(expect.objectContaining({ ok: true, mode: "retry_original" }));
  });

  it("retires an app-server that never answers thread/resume instead of reusing it", async () => {
    const session = await createPersistedCodexThread();
    // The app-server answers initialize but never answers resume: a wedged
    // process that stays "ready" from the outside.
    mockState.delayedCodexMethods.add("thread/resume");
    vi.useFakeTimers();
    const { service } = createService();
    try {
      const firstSend = service.sendMessage({ sessionId: session.id, text: "Continue." }, { awaitDispatch: true });
      firstSend.catch(() => {});
      await waitForFakeTimerCondition(
        () => mockState.codexRequestPayloads.some((payload) => payload.method === "thread/resume"),
        "the app-server to receive thread/resume",
      );
      // The per-request deadline is the only signal the process gives.
      await vi.advanceTimersByTimeAsync(30_001);
      await expect(firstSend).rejects.toThrow(/Could not resume the original Codex chat/);
      const initializesBefore = mockState.codexRequestPayloads
        .filter((payload) => payload.method === "initialize").length;
      expect(initializesBefore).toBe(1);

      mockState.delayedCodexMethods.clear();
      const secondSend = service.sendMessage({ sessionId: session.id, text: "Continue." }, { awaitDispatch: true });
      secondSend.catch(() => {});
      // The wedged process must be forgotten: the next send starts a fresh one.
      await waitForFakeTimerCondition(
        () => mockState.codexRequestPayloads.filter((payload) => payload.method === "initialize").length
          > initializesBefore,
        "a fresh app-server to be started",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("retires an app-server whose resume hit its deadline after a Stop, without recovery", async () => {
    const session = await createPersistedCodexThread();
    // Initialize is answered; the resume never is.
    mockState.delayedCodexMethods.add("thread/resume");
    vi.useFakeTimers();
    const { service } = createService();
    try {
      const firstSend = service.sendMessage({ sessionId: session.id, text: "Then stop." }, { awaitDispatch: true });
      firstSend.catch(() => {});
      await waitForFakeTimerCondition(
        () => mockState.codexRequestPayloads.some((payload) => payload.method === "thread/resume"),
        "the app-server to receive thread/resume",
      );
      await service.interrupt({ sessionId: session.id });
      await vi.advanceTimersByTimeAsync(30_001);
      await expect(firstSend).rejects.toThrow("Stopped before the turn started");
      expect(readPersistedChatState(session.id).continuityRecovery).toBeUndefined();
      const initializesBefore = mockState.codexRequestPayloads.filter((payload) => payload.method === "initialize").length;

      mockState.delayedCodexMethods.clear();
      const secondSend = service.sendMessage({ sessionId: session.id, text: "Continue." }, { awaitDispatch: true });
      secondSend.catch(() => {});
      // The silent process is not handed back: the next send starts a fresh one.
      await waitForFakeTimerCondition(
        () => mockState.codexRequestPayloads.filter((payload) => payload.method === "initialize").length > initializesBefore,
        "a fresh app-server to be started",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves required recovery untouched when disk pressure blocks history reconstruction", async () => {
    const session = await createPersistedCodexThread();
    const continuityRecovery = {
      state: "required" as const,
      reason: "thread_missing" as const,
      provider: "codex" as const,
      originalThreadId: "thread-1",
      at: new Date().toISOString(),
    };
    writePersistedChatState(session.id, {
      ...readPersistedChatState(session.id),
      continuityRecovery,
    });
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({
      diskPressureMonitor: {
        canPerform: vi.fn(() => ({
          allowed: false,
          state: "exhausted",
          code: "disk_full",
          message: "Your computer is almost out of storage. ADE paused new agent work to protect your chats and projects. Free up space, then resume.",
        })),
      },
      onEvent: (event: AgentChatEventEnvelope) => events.push(event),
    });
    mockState.codexRequestPayloads = [];

    await expect(service.recoverContinuity({ sessionId: session.id, mode: "recover_from_history" }))
      .resolves.toEqual({ ok: false, mode: "recover_from_history", reason: "recovery_failed" });

    expect(readPersistedChatState(session.id)).toMatchObject({
      threadId: "thread-1",
      continuityRecovery,
    });
    expect(mockState.codexRequestPayloads).toEqual([]);
    expect(events.filter((entry) => entry.event.type === "error"
      && typeof entry.event.errorInfo === "object"
      && entry.event.errorInfo?.code === "disk_full")).toHaveLength(1);
  });

  it("restores required recovery and the original pointer when capsule dispatch rejects", async () => {
    const session = await createPersistedCodexThread();
    const continuityRecovery = {
      state: "required" as const,
      reason: "thread_missing" as const,
      provider: "codex" as const,
      originalThreadId: "thread-1",
      at: new Date().toISOString(),
    };
    writePersistedChatState(session.id, {
      ...readPersistedChatState(session.id),
      continuityRecovery,
    });
    const { service, sessionService } = createService();
    const originalResumeCommand = sessionService.get(session.id)?.resumeCommand;
    mockState.codexRequestPayloads = [];
    mockState.codexResponseOverrides.set("turn/start", {
      error: { code: -32000, message: "capsule dispatch rejected" },
    });

    await expect(service.recoverContinuity({ sessionId: session.id, mode: "recover_from_history" }))
      .resolves.toEqual({ ok: false, mode: "recover_from_history", reason: "recovery_failed" });

    expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/start")).toBe(true);
    expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(true);
    expect(readPersistedChatState(session.id)).toMatchObject({
      threadId: "thread-1",
      continuityRecovery,
    });
    expect(readThreadPointerLedger(path.dirname(metadataPath(session.id))).get(session.id)?.pointer).toBe("thread-1");
    expect(sessionService.get(session.id)?.resumeCommand).toBe(originalResumeCommand);

    mockState.codexResponseOverrides.delete("turn/start");
    mockState.codexRequestPayloads = [];
    await expect(service.recoverContinuity({ sessionId: session.id, mode: "retry_original" }))
      .resolves.toMatchObject({ ok: true, mode: "retry_original", threadId: "thread-1" });
    mockState.codexRequestPayloads = [];
    await service.sendMessage({ sessionId: session.id, text: "Continue after recovery failed." }, { awaitDispatch: true });
    const ordinaryTurnStart = mockState.codexRequestPayloads.find((payload) => payload.method === "turn/start");
    const ordinaryParams = ordinaryTurnStart?.params as {
      threadId?: string;
      input?: Array<{ text?: unknown }>;
    } | undefined;
    const ordinaryInputText = ordinaryParams?.input
      ?.map((item) => typeof item.text === "string" ? item.text : "")
      .join("\n") ?? "";
    expect(ordinaryParams?.threadId).toBe("thread-1");
    expect(ordinaryInputText).toContain("Continue after recovery failed.");
    expect(ordinaryInputText).not.toContain("[DAEX launch directive]");
    service.forceDisposeAll();
  });

  it("reconstructs a bounded hidden history capsule in the same chat", async () => {
    const session = await createPersistedCodexThread();
    writePersistedChatState(session.id, {
      ...readPersistedChatState(session.id),
      continuityRecovery: {
        state: "required",
        reason: "thread_missing",
        provider: "codex",
        originalThreadId: "thread-1",
        at: new Date().toISOString(),
      },
    });
    const actualTranscript = await vi.importActual<typeof import("../../../shared/chatTranscript")>("../../../shared/chatTranscript");
    vi.mocked(parseAgentChatTranscript).mockImplementation(actualTranscript.parseAgentChatTranscript);
    const envelope = (sequence: number, event: Record<string, unknown>) => JSON.stringify({
      sessionId: session.id,
      sequence,
      timestamp: new Date(1_760_000_000_000 + sequence).toISOString(),
      event,
    });
    fs.writeFileSync(transcriptPath(session.id), [
      envelope(1, { type: "user_message", text: "Original task" }),
      `{"oversized":"${"x".repeat(3 * 1024 * 1024)}"}`,
      envelope(2, { type: "user_message", text: "Most recent request" }),
      envelope(3, { type: "todo_update", items: [{ id: "one", description: "Keep continuity", status: "in_progress" }] }),
    ].join("\n") + "\n");
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    mockState.codexRequestPayloads = [];

    const result = await service.recoverContinuity({ sessionId: session.id, mode: "recover_from_history" });

    expect(result).toMatchObject({ ok: true, mode: "recover_from_history", threadId: "thread-2" });
    expect(Buffer.byteLength(result.capsulePreview ?? "", "utf8")).toBeLessThanOrEqual(24 * 1024);
    expect(readPersistedChatState(session.id).continuityRecovery).toMatchObject({
      state: "reconstructed",
      originalThreadId: "thread-1",
      reconstructedThreadId: "thread-2",
    });
    expect(events.some((entry) => entry.event.type === "user_message"
      && entry.event.displayText === "Rebuilt this chat from DAEX history."
      && entry.event.metadata?.hideFullPrompt === true)).toBe(true);
    expect(readThreadPointerLedger(path.dirname(metadataPath(session.id))).get(session.id)).toMatchObject({
      pointer: "thread-2",
      prevPointer: "thread-1",
    });
  });

  it("decompresses a gzipped transcript when building the recovery capsule", async () => {
    const session = await createPersistedCodexThread();
    writePersistedChatState(session.id, {
      ...readPersistedChatState(session.id),
      continuityRecovery: {
        state: "required",
        reason: "thread_missing",
        provider: "codex",
        originalThreadId: "thread-1",
        at: new Date().toISOString(),
      },
    });
    const actualTranscript = await vi.importActual<typeof import("../../../shared/chatTranscript")>("../../../shared/chatTranscript");
    vi.mocked(parseAgentChatTranscript).mockImplementation(actualTranscript.parseAgentChatTranscript);
    const envelope = (sequence: number, event: Record<string, unknown>) => JSON.stringify({
      sessionId: session.id,
      sequence,
      timestamp: new Date(1_760_000_000_000 + sequence).toISOString(),
      event,
    });
    // Compress the transcript and remove the plain file, as the sweep would,
    // so only the .gz remains for the capsule to read.
    const plain = transcriptPath(session.id);
    fs.mkdirSync(path.dirname(plain), { recursive: true });
    fs.rmSync(plain, { force: true });
    fs.writeFileSync(`${plain}.gz`, gzipSync([
      envelope(1, { type: "user_message", text: "Compressed original task" }),
      envelope(2, { type: "text", text: "Assistant reply worth keeping" }),
    ].join("\n") + "\n"));
    const { service } = createService();
    mockState.codexRequestPayloads = [];

    const result = await service.recoverContinuity({ sessionId: session.id, mode: "recover_from_history" });

    expect(result).toMatchObject({ ok: true, mode: "recover_from_history" });
    // The capsule must carry the original task from the compressed history,
    // not be empty because the gzip bytes failed to parse.
    expect(result.capsulePreview).toContain("Compressed original task");
  });

  it.each([
    { via: "the card's start-new-chat", superseded: false },
    // A CTO an older build already moved to a "(recovered)" chat: its card has
    // no action left, so the next message is what frees it.
    { via: "the next message", superseded: true },
  ])("gives a CTO in continuity recovery a fresh thread in the same chat via $via", async ({ via, superseded }) => {
    vi.stubEnv("OPENAI_API_KEY", "test-cto-key");
    let activeService: ReturnType<typeof createService>["service"] | null = null;
    try {
      const session = await createPersistedCodexThread();
      writePersistedChatState(session.id, {
        ...readPersistedChatState(session.id),
        identityKey: "cto",
        continuityRecovery: {
          state: "required",
          reason: "unknown",
          provider: "codex",
          originalThreadId: "thread-1",
          at: new Date().toISOString(),
          detail: "thread thread-1 already has an active writer",
          ...(superseded ? { supersededBySessionId: "older-recovered-chat" } : {}),
        },
      });
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      activeService = service;
      const sessionCount = mockState.sessions.size;

      if (via === "the next message") {
        await service.sendMessage({ sessionId: session.id, text: "Still there?" }, { awaitDispatch: true });
        await vi.waitFor(() => expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(true));
        // The old, locked thread is never asked for again.
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/resume")).toBe(false);
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/start")).toBe(true);
      } else {
        const result = await service.recoverContinuity({ sessionId: session.id, mode: "start_new_chat" });
        expect(result).toMatchObject({ ok: true, mode: "start_new_chat" });
        expect(result.newSessionId).toBeUndefined();
        const persisted = readPersistedChatState(session.id);
        expect(persisted.threadId).toBeUndefined();
      }
      expect(readPersistedChatState(session.id).continuityRecovery).toBeUndefined();
      expect(mockState.sessions.size).toBe(sessionCount);
      // The old thread's card is settled in the transcript, so a reopened chat
      // draws it resolved rather than the failure (or the "(recovered)" link).
      const lastNotice = events.filter((entry) => entry.event.type === "system_notice"
        && typeof entry.event.detail === "object"
        && entry.event.detail?.kind === "continuity_recovery").at(-1)?.event;
      expect(lastNotice).toMatchObject({ detail: { state: "reconstructed", originalThreadId: "thread-1" } });
      expect((lastNotice as { detail?: { supersededBySessionId?: string } } | undefined)?.detail?.supersededBySessionId).toBeUndefined();
    } finally {
      activeService?.forceDisposeAll();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    { outcome: "succeeds", answer: { thread: { id: "thread-1" } } },
    // A resume that fails after Stop is the Stop's, not a lost thread.
    { outcome: "fails", answer: { error: { code: -32000, message: "thread not found" } } },
  ])("a Stop during an in-flight resume that then $outcome starts no turn and leaves the thread out of recovery", async ({ answer }) => {
    const session = await createPersistedCodexThread();
    mockState.codexResponseOverrides.set("thread/resume", answer);
    mockState.delayedCodexMethods.add("thread/resume");
    const { service } = createService();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const sent = service.sendMessage({ sessionId: session.id, text: "Then stop." }, { awaitDispatch: true });
      const settled = expect(sent).rejects.toThrow("Stopped before the turn started");
      await vi.waitFor(() => expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/resume")).toBe(true));
      await service.interrupt({ sessionId: session.id });
      mockState.pendingCodexResponses.splice(0).forEach((respond) => respond());
      await vi.advanceTimersByTimeAsync(30_000);
      await settled;
    } finally {
      vi.useRealTimers();
    }

    expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(false);
    expect(readPersistedChatState(session.id).continuityRecovery).toBeUndefined();
    expect(readPersistedChatState(session.id).threadId).toBe("thread-1");
  });

  it.each([
    { surfacedBy: "the turn's stream", streamError: "session not found", permissionModeError: null },
    // The permission-mode switch is the first call on a resumed query, so a
    // missing thread usually surfaces there; it must not quietly start fresh.
    {
      surfacedBy: "the permission-mode switch",
      streamError: null,
      permissionModeError: "Claude Code returned an error result: No conversation found with session ID: sdk-stale",
    },
  ])("moves a stale Claude SDK pointer into continuity recovery when $surfacedBy reports it", async ({ streamError, permissionModeError }) => {
    let streamCall = 0;
    const handle = {
      send: vi.fn().mockResolvedValue(undefined),
      stream: vi.fn(() => (async function* () {
        streamCall += 1;
        if (streamCall === 1) {
          yield { type: "system", subtype: "init", session_id: "sdk-stale", slash_commands: [] };
          return;
        }
        // The first turn writes the thread; it goes stale after.
        if (streamCall === 2) {
          yield { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } };
          return;
        }
        // The auto-recovery rebuild starts a fresh query (no redundant
        // `setPermissionMode` call when mode matches), so the simulated second
        // loss surfaces on the stream.
        const secondLossError = streamError ?? permissionModeError;
        if (secondLossError) throw new Error(secondLossError);
        yield { type: "result", usage: { input_tokens: 1, output_tokens: 1 } };
      })()),
      close: vi.fn(),
      sessionId: "sdk-stale",
      // Stale only once the first turn has written the thread.
      setPermissionMode: vi.fn(async () => {
        if (permissionModeError && streamCall >= 2) throw new Error(permissionModeError);
      }),
    };
    vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue(handle as any);
    vi.mocked(claudeSdkResumeSessionCompat).mockReturnValue(handle as any);
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const session = await service.createSession({ laneId: "lane-1", provider: "claude", model: "claude-sonnet-5" });
    await service.runSessionTurn({ sessionId: session.id, text: "Start the Claude task." });
    await vi.waitFor(() => expect(readPersistedChatState(session.id).sdkSessionId).toBeTruthy());
    const originalSdkSessionId = readPersistedChatState(session.id).sdkSessionId as string;
    const continuityNotices = () => events.flatMap((entry) =>
      entry.event.type === "system_notice"
      && typeof entry.event.detail === "object"
      && entry.event.detail?.kind === "continuity_recovery"
        ? [entry.event.detail]
        : []);

    await service.sendMessage({ sessionId: session.id, text: "Continue the Claude task." });
    // The lost thread is rebuilt by itself, once. This mock loses the rebuilt
    // thread too; that second loss must wait for the user, not rebuild again
    // (each rebuild is a billed turn).
    await vi.waitFor(() => {
      const notices = continuityNotices();
      expect(notices[0]).toMatchObject({ originalThreadId: originalSdkSessionId, autoRecovery: "pending" });
      expect(notices.some((detail) => detail.originalThreadId !== originalSdkSessionId && detail.autoRecovery !== "pending"))
        .toBe(true);
    });
    const handOffs = events.filter((entry) =>
      entry.event.type === "user_message" && entry.event.metadata?.kind === "continuity_recovery");
    expect(handOffs).toHaveLength(1);
    expect(continuityNotices().filter((detail) => detail.autoRecovery === "pending")).toHaveLength(1);

    const recovery = readPersistedChatState(session.id).continuityRecovery;
    expect(recovery).toMatchObject({ state: "required", provider: "claude" });
    expect(readPersistedChatState(session.id).sdkSessionId).toBeUndefined();
    expect(readThreadPointerLedger(path.dirname(metadataPath(session.id))).get(session.id)).toMatchObject({
      pointer: null,
      prevPointer: recovery?.originalThreadId,
    });
  });

  it("reconciles missing metadata from ledger, resume command, transcript, or marks recovery required", async () => {
    const actualTranscript = await vi.importActual<typeof import("../../../shared/chatTranscript")>("../../../shared/chatTranscript");
    vi.mocked(parseAgentChatTranscript).mockImplementation(actualTranscript.parseAgentChatTranscript);
    const { service, sessionService } = createService();
    const sessions = await Promise.all(["ledger", "resume", "transcript", "none"].map((title) =>
      service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4", title })));
    service.forceDisposeAll();
    const [ledger, resume, transcript, none] = sessions;
    for (const session of sessions) {
      fs.rmSync(metadataPath(session.id), { force: true });
      fs.rmSync(`${metadataPath(session.id)}.lkg`, { force: true });
    }
    fs.writeFileSync(ledgerPath(), `${JSON.stringify({
      sessionId: ledger.id, provider: "codex", pointer: "thread-ledger", prevPointer: null,
      reason: "persist_change", at: new Date().toISOString(),
    })}\n`);
    sessionService.setResumeCommand(resume.id, "chat:codex:thread-resume");
    sessionService.setResumeCommand(transcript.id, null);
    sessionService.setResumeCommand(none.id, "chat:codex:   ");
    fs.writeFileSync(transcriptPath(transcript.id), `${JSON.stringify({
      sessionId: transcript.id,
      timestamp: new Date().toISOString(),
      event: { type: "codex_token_usage", usage: { threadId: "thread-transcript" } },
    })}\n`);

    service.reconcileThreadPointerFromRedundantSources(ledger.id);
    service.reconcileThreadPointerFromRedundantSources(resume.id);
    service.reconcileThreadPointerFromRedundantSources(transcript.id);
    service.reconcileThreadPointerFromRedundantSources(none.id);

    expect(readPersistedChatState(ledger.id).threadId).toBe("thread-ledger");
    expect(readPersistedChatState(resume.id).threadId).toBe("thread-resume");
    expect(readPersistedChatState(transcript.id).threadId).toBe("thread-transcript");
    expect(readPersistedChatState(none.id).continuityRecovery).toMatchObject({ state: "required", reason: "unknown" });

    const acp = await service.createSession({
      laneId: "lane-1",
      provider: "qwen",
      model: "qwen3-coder-plus",
      modelId: "qwen/qwen3-coder-plus",
      title: "Qwen chat",
    });
    fs.rmSync(metadataPath(acp.id), { force: true });
    fs.rmSync(metadataPath(acp.id) + ".lkg", { force: true });
    sessionService.setResumeCommand(acp.id, "chat:qwen:" + acp.id);
    // The old provider's last meter cannot identify the new thread if the
    // metadata disappeared between a handoff and its first request.
    fs.writeFileSync(transcriptPath(acp.id), [
      { type: "codex_token_usage", usage: { threadId: "previous-codex-thread" } },
      { type: "model_handoff", fromProvider: "codex", toProvider: "qwen" },
    ].map((event, index) => JSON.stringify({
      sessionId: acp.id, timestamp: new Date().toISOString(), sequence: index + 1, event,
    })).join("\n") + "\n");
    service.reconcileThreadPointerFromRedundantSources(acp.id);
    expect(readPersistedChatState(acp.id).acpSessionId).toBeUndefined();
    expect(readPersistedChatState(acp.id).continuityRecovery).toMatchObject({
      state: "required",
      reason: "unknown",
      provider: "qwen",
    });
  });
});
