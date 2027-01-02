import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const claudeSdk = vi.hoisted(() => ({
  messages: [] as Array<Record<string, unknown>>,
  /** Holds the query open before its result, so a test can act mid-turn. */
  gate: null as null | { reached: () => void; open: Promise<void> },
  /** The CLI's live settings control; null is a process that does not offer it. */
  applyFlagSettings: null as null | ((settings: Record<string, unknown>) => Promise<void>),
  /** Keep the stream open after the result until close(), as a live process does. */
  holdOpen: false,
  /** Set: Claude says nothing before a message, answers each one, and keeps its text here. */
  received: null as null | string[],
}));

function makeClaudeQuery(messages: Array<Record<string, unknown>>, prompt: AsyncIterable<unknown>) {
  const { received } = claudeSdk;
  let closeStream = () => {};
  const closed = new Promise<void>((resolve) => { closeStream = resolve; });
  const holdOpen = claudeSdk.holdOpen;
  const iterator = (async function* () {
    if (received) {
      const input = prompt[Symbol.asyncIterator]();
      let next = await input.next();
      while (!next.done) {
        received.push(JSON.stringify(next.value));
        yield* messages;
        await claudeSdk.gate?.open;
        yield { type: "result", subtype: "success", is_error: false, session_id: "sdk-query-lifecycle" };
        // A stream that ends saves each turn the second it waits for more after its result.
        if (!claudeSdk.holdOpen) return;
        next = await input.next();
      }
      return;
    }
    for (const message of messages) yield message;
    if (claudeSdk.gate) {
      claudeSdk.gate.reached();
      await claudeSdk.gate.open;
    }
    yield {
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: "sdk-query-lifecycle",
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    if (holdOpen) await closed;
  })();
  return Object.assign(iterator, {
    ...(claudeSdk.applyFlagSettings ? { applyFlagSettings: claudeSdk.applyFlagSettings } : {}),
    close: vi.fn(() => closeStream()),
    interrupt: vi.fn(async () => undefined),
    stopTask: vi.fn(async () => undefined),
    setPermissionMode: vi.fn(async () => undefined),
    reloadPlugins: vi.fn(async () => ({ commands: [], agents: [], plugins: [], error_count: 0 })),
    supportedCommands: vi.fn(async () => []),
    getContextUsage: vi.fn(async () => ({
      categories: [],
      totalTokens: 0,
      maxTokens: 0,
      rawMaxTokens: 0,
      percentage: 0,
      gridRows: [],
      model: "",
    })),
  });
}

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  createSdkMcpServer: vi.fn((config: { name?: string; tools?: Array<{ name: string }> }) => ({
    type: "sdk",
    name: config?.name,
    instance: {
      _registeredTools: Object.fromEntries((config?.tools ?? []).map((tool) => [tool.name, tool])),
    },
  })),
  getSessionInfo: vi.fn(),
  getSessionMessages: vi.fn(async () => []),
  listSessions: vi.fn(async () => []),
  query: vi.fn(({ prompt }: { prompt: AsyncIterable<unknown> }) => makeClaudeQuery(claudeSdk.messages, prompt)),
  renameSession: vi.fn(async () => undefined),
  startup: vi.fn(async () => ({
    query: (prompt: AsyncIterable<unknown>) => makeClaudeQuery(claudeSdk.messages, prompt),
    close: vi.fn(),
  })),
  tagSession: vi.fn(async () => undefined),
  tool: vi.fn((name: string, description: string, inputSchema: unknown, handler: unknown) => ({
    name,
    description,
    inputSchema,
    handler,
  })),
}));

vi.mock("@factory/droid-sdk/node", () => ({
  createSdkMcpServer: vi.fn(() => ({ start: vi.fn(), close: vi.fn() })),
  tool: vi.fn((name: string, description: string, inputSchema: unknown, handler: unknown) => ({
    name,
    description,
    inputSchema,
    handler,
  })),
}));

vi.mock("../ai/tools/universalTools", () => ({
  createUniversalToolSet: vi.fn(() => ({
    readFile: { description: "stub", parameters: {}, execute: vi.fn() },
    grep: { description: "stub", parameters: {}, execute: vi.fn() },
    TodoRead: { description: "stub", parameters: {}, execute: vi.fn() },
    TodoWrite: { description: "stub", parameters: {}, execute: vi.fn() },
    bash: { description: "stub", parameters: {}, execute: vi.fn() },
  })),
}));
vi.mock("../ai/tools/ctoOperatorTools", () => ({ createCtoOperatorTools: vi.fn(() => []) }));
vi.mock("../ai/tools/systemPrompt", () => ({
  resolveCodeHostKindForCwd: () => "github",
  buildCodingAgentSystemPrompt: vi.fn(() => "system prompt"),
  buildNativeSubagentRoutingGuidance: vi.fn(() => "native subagent routing"),
  composeSystemPrompt: vi.fn(() => "system prompt"),
}));
vi.mock("../ai/claudeModelUtils", () => ({ resolveClaudeCliModel: vi.fn((model: string) => model) }));
vi.mock("../ai/claudeRuntimeProbe", () => ({
  CLAUDE_RUNTIME_AUTH_ERROR: "Claude authentication failed",
  isClaudeRuntimeAuthError: vi.fn(() => false),
}));
vi.mock("../ai/claudeCodeExecutable", () => ({
  isExecutablePath: vi.fn(() => true),
  resolveClaudeCodeExecutable: vi.fn(() => ({ path: "/usr/local/bin/claude", source: "path" })),
}));
vi.mock("../ai/authDetector", () => ({ detectAllAuth: vi.fn(async () => []) }));
vi.mock("../git/git", () => ({ runGit: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })) }));
vi.mock("./permissionMapping", () => ({
  mapPermissionToClaude: vi.fn(() => "default"),
  mapPermissionToCodex: vi.fn(() => ({ approvalPolicy: "on-request", sandbox: "read-only" })),
}));
vi.mock("../../../shared/chatTranscript", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../shared/chatTranscript")>()),
  parseAgentChatTranscript: vi.fn(() => []),
}));

import * as claudeAgentSdk from "@anthropic-ai/claude-agent-sdk";
import * as sentry from "../../../shared/sentry/capture";
import { getProviderRuntimeHealth, resetProviderRuntimeHealth } from "../ai/providerRuntimeHealth";
import { registerComposioAppsWarm } from "../composio/composioAppsCache";
import { mcpOAuthVaultKey, mcpSecretVaultKey, type McpRegistryServer } from "../../../shared/mcpRegistry";
import { createAgentChatService } from "./agentChatService";
import type { ClaudeSubprocessReaper } from "./claudeSubprocessReaper";
import type { AgentChatStopMode } from "../../../shared/chatStopModes";
import type { AgentChatEventEnvelope } from "../../../shared/types";

let tempRoot: string;
const activeServices: Array<{ disposeAll: () => Promise<void> }> = [];

function createReaperSpy(): ClaudeSubprocessReaper {
  return {
    reapForSession: vi.fn(),
    reapAll: vi.fn(),
    reapStaleRegistry: vi.fn(),
    register: vi.fn(),
    spawnClaudeCodeProcess: vi.fn(() => ({ pid: 4321 }) as any),
    liveRecords: vi.fn(() => []),
    recordsForSession: vi.fn(() => []),
    stopsLeftoversOf: () => false,
    terminatedByAdeSince: vi.fn(() => false),
    stderrTail: () => null,
    watchOutput: () => () => undefined,
  };
}

function createHarness(
  messages: Array<Record<string, unknown>>,
  machineAdeHome?: string,
  readAccountSecret?: (vaultKey: string) => string | null,
) {
  claudeSdk.messages = [
    { type: "system", subtype: "init", session_id: "sdk-query-lifecycle", slash_commands: [] },
    ...messages,
  ];

  const sessions = new Map<string, Record<string, any>>();
  const claudePointers = new Map<string, Record<string, any>>();
  const sessionService = {
    create: vi.fn((args: Record<string, any>) => {
      sessions.set(args.sessionId, {
        id: args.sessionId,
        laneId: args.laneId,
        title: args.title ?? "Chat",
        toolType: args.toolType ?? "claude-chat",
        status: "running",
        startedAt: args.startedAt ?? new Date().toISOString(),
        endedAt: null,
        archivedAt: null,
        transcriptPath: args.transcriptPath ?? "",
        resumeCommand: args.resumeCommand ?? null,
        goal: args.goal ?? null,
        manuallyNamed: false,
      });
    }),
    get: vi.fn((sessionId: string) => sessions.get(sessionId) ?? null),
    list: vi.fn(() => [...sessions.values()]),
    reopen: vi.fn(),
    end: vi.fn(),
    deleteSession: vi.fn(),
    archiveSession: vi.fn(),
    unarchiveSession: vi.fn(),
    updateMeta: vi.fn(),
    setHeadShaStart: vi.fn(),
    setHeadShaEnd: vi.fn(),
    setLastOutputPreview: vi.fn(),
    clearTurnStartMarkers: vi.fn(),
    clearAttentionRequest: vi.fn(() => true),
    clearSessionActivity: vi.fn(),
    markLastTurnFailed: vi.fn(),
    clearLastTurnFailed: vi.fn(),
    setSummary: vi.fn(),
    setResumeCommand: vi.fn(),
    upsertClaudeSessionPointer: vi.fn((pointer: Record<string, any>) => {
      const next = { tags: [], ...claudePointers.get(pointer.chatSessionId), ...pointer };
      if (pointer.chatSessionId) claudePointers.set(pointer.chatSessionId, next);
      return next;
    }),
    getClaudeSessionPointer: vi.fn(() => null),
    getClaudeSessionPointerByChatSessionId: vi.fn((sessionId: string) => claudePointers.get(sessionId) ?? null),
    listClaudeSessionPointers: vi.fn(() => [...claudePointers.values()]),
  };
  const laneService = {
    getLaneBaseAndBranch: vi.fn(() => ({
      baseRef: "main",
      branchRef: "feature/test",
      worktreePath: tempRoot,
      laneType: "feature",
    })),
    list: vi.fn(async () => []),
    getSummary: vi.fn(async () => null),
    getLane: vi.fn(() => null),
    listLinearIssuesForSession: vi.fn(() => []),
  };
  const events: AgentChatEventEnvelope[] = [];
  const reaper = createReaperSpy();
  const transcriptsDir = path.join(tempRoot, "transcripts");
  fs.mkdirSync(transcriptsDir, { recursive: true });

  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const service = createAgentChatService({
    getAccountUsage: () => null,
    projectRoot: tempRoot,
    machineAdeHome,
    readAccountSecret: readAccountSecret ?? null,
    transcriptsDir,
    laneService: laneService as any,
    sessionService: sessionService as any,
    projectConfigService: {
      get: vi.fn(() => ({
        effective: {
          ai: {
            permissions: { cli: { mode: "edit" }, inProcess: { mode: "edit" } },
            chat: {},
            sessionIntelligence: {},
          },
        },
      })),
      getAll: vi.fn(() => ({})),
      set: vi.fn(),
    } as any,
    aiIntegrationService: {
      summarizeTerminal: vi.fn(async () => ({ text: "", structuredOutput: null })),
      getMode: vi.fn(() => "subscription"),
    } as any,
    claudeSubprocessReaper: reaper,
    logger: logger as any,
    appVersion: "0.0.1-test",
    getDirtyFileTextForPath: () => undefined,
    onEvent: (event: AgentChatEventEnvelope) => events.push(event),
  });
  activeServices.push(service);
  return { service, events, reaper, logger };
}

async function createDrivenSession(messages: Array<Record<string, unknown>>, machineAdeHome?: string) {
  const harness = createHarness(messages, machineAdeHome);
  const session = await harness.service.createSession({
    laneId: "lane-1",
    provider: "claude",
    model: "claude-sonnet-5",
    modelId: "anthropic/claude-sonnet-5",
  });
  await harness.service.runSessionTurn({
    sessionId: session.id,
    text: "Exercise the Claude query lifecycle.",
  });
  vi.mocked(harness.reaper.reapForSession).mockClear();
  return { ...harness, session };
}

async function resetReasoningEffort(
  service: ReturnType<typeof createAgentChatService>,
  sessionId: string,
) {
  await service.updateSession({
    sessionId,
    reasoningEffort: "high",
  });
}

function lifecycleRestartNotices(events: AgentChatEventEnvelope[]) {
  return events.filter((envelope) =>
    envelope.event.type === "system_notice"
    && /session restarted/i.test(envelope.event.message)
    && /background tasks were stopped/i.test(envelope.event.message)
  );
}

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-claude-query-lifecycle-"));
  fs.mkdirSync(path.join(tempRoot, ".ade", "cache", "chat-sessions"), { recursive: true });
  fs.mkdirSync(path.join(tempRoot, ".ade", "transcripts", "chat"), { recursive: true });
  vi.spyOn(os, "homedir").mockReturnValue(tempRoot);
  claudeSdk.gate = null;
  claudeSdk.applyFlagSettings = null;
  claudeSdk.holdOpen = false;
  claudeSdk.received = null;
  vi.clearAllMocks();
});

afterEach(async () => {
  await Promise.all(activeServices.splice(0).map((service) => service.disposeAll()));
  resetProviderRuntimeHealth("claude");
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe("Claude query lifecycle", () => {
  it("keeps a missing warmup conversation local to the chat and resumes the same thread on send", async () => {
    const { service, session, logger } = await createDrivenSession([]);
    await resetReasoningEffort(service, session.id);
    const health = getProviderRuntimeHealth("claude");
    expect(health?.state).toBe("ready");
    const capture = vi.spyOn(sentry, "captureProblem");
    const startup = vi.mocked(claudeAgentSdk.startup).mockClear();
    const query = vi.mocked(claudeAgentSdk.query).mockClear();
    const warm = async (message: string) => {
      logger.info.mockClear();
      startup.mockRejectedValueOnce(new Error(message));
      await service.warmupModel({ sessionId: session.id, modelId: "anthropic/claude-sonnet-5" });
      await vi.waitFor(() => expect(logger.info).toHaveBeenCalledWith("agent_chat.claude_prewarm_settled", expect.anything()));
    };

    const missing = "No conversation found with session ID: sdk-query-lifecycle /private/fixture sample-prompt";
    await warm("Claude Code returned an error result: " + missing);
    await warm(missing);
    expect(startup.mock.calls.map(([call]) => call?.options?.resume)).toEqual(["sdk-query-lifecycle", "sdk-query-lifecycle"]);
    expect(query).not.toHaveBeenCalled();
    expect(getProviderRuntimeHealth("claude")).toBe(health);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0]?.[1]).toMatchObject({
      level: "warning",
      tags: { provider: "claude", scope: "session" },
      fingerprint: ["chat", "claude", "prewarm", "session-missing"],
    });
    const warnings = logger.warn.mock.calls.filter(([event]) => event === "agent_chat.claude_prewarm_failed");
    expect(warnings).toHaveLength(2);
    const reported = JSON.stringify([capture.mock.calls, warnings]);
    for (const value of [session.id, "sdk-query-lifecycle", "/private/fixture", "sample-prompt"]) {
      expect(reported).not.toContain(value);
    }

    await warm("failed to spawn Claude");
    expect(getProviderRuntimeHealth("claude")?.state).toBe("runtime-failed");
    expect(capture).toHaveBeenCalledTimes(2);
    expect(capture.mock.calls[1]?.[1]?.fingerprint).toEqual(["provider", "claude", "runtime-failed", "spawn-failed"]);
    expect(startup).toHaveBeenCalledTimes(3);
    expect(query).not.toHaveBeenCalled();
    await service.runSessionTurn({ sessionId: session.id, text: "Continue." });
    expect(query.mock.calls.map(([call]) => call.options?.resume)).toEqual(["sdk-query-lifecycle"]);
  });

  it("reaps the session subprocesses when a reasoning change resets the query", async () => {
    const { service, reaper, session } = await createDrivenSession([]);

    await resetReasoningEffort(service, session.id);

    expect(reaper.reapForSession).toHaveBeenCalledWith(
      session.id,
      expect.stringMatching(/^claude_/),
    );
  });

  it("keeps the agent process while a background task runs when a setting changes", async () => {
    const { service, events, reaper, session } = await createDrivenSession([
      {
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{
          task_id: "background-task-1",
          task_type: "local_bash",
          description: "Run the verification suite",
        }],
      },
      {
        type: "system",
        subtype: "task_started",
        task_id: "background-task-1",
        task_type: "local_bash",
        description: "Run the verification suite",
        command: "npm test",
      },
    ]);

    await resetReasoningEffort(service, session.id);

    // A reset would end the process and the background task with it, so the
    // reset stays pending until the background work is gone. (This mock's
    // stream ends after its turn, which a live process kept for background
    // work does not, so only the reset's own reap is ruled out.)
    expect(reaper.reapForSession).not.toHaveBeenCalledWith(session.id, "claude_session_reset");
    expect(lifecycleRestartNotices(events)).toHaveLength(0);
  });

  // The running process takes the new effort itself when it can, so nothing
  // waits and nothing restarts; when it refuses, the change waits for the
  // background work and the summary says which effort is still running.
  it.each([
    { name: "applies it live", applyFlagSettings: async () => undefined, deferred: false },
    {
      name: "defers it and reports the running effort when the process refuses",
      applyFlagSettings: async () => { throw new Error("unsupported"); },
      deferred: true,
    },
  ])("an effort change during background work $name", async ({ applyFlagSettings, deferred }) => {
    const live = vi.fn(applyFlagSettings);
    claudeSdk.applyFlagSettings = live;
    claudeSdk.holdOpen = true;
    const { service, events, reaper, session } = await createDrivenSession([
      {
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "background-task-1", task_type: "local_bash", description: "Run the verification suite" }],
      },
      {
        type: "system",
        subtype: "task_started",
        task_id: "background-task-1",
        task_type: "local_bash",
        description: "Run the verification suite",
        command: "npm test",
      },
    ]);
    const running = (await service.getSessionSummary(session.id))?.reasoningEffort ?? null;
    expect(running).not.toBe("low");
    await expect(service.refreshIntegrations({ sessionId: session.id })).rejects.toThrow(/finish its work/);

    await service.updateSession({ sessionId: session.id, reasoningEffort: "low" });

    expect(live).toHaveBeenCalledWith({ effortLevel: "low", ultracode: false });
    expect(reaper.reapForSession).not.toHaveBeenCalledWith(session.id, "claude_session_reset");
    expect(lifecycleRestartNotices(events)).toHaveLength(0);
    const summary = await service.getSessionSummary(session.id);
    expect(summary?.reasoningEffortChange).toEqual(
      deferred ? { current: running, next: "low", appliesAfter: "background" } : undefined,
    );
  });

  // A chat waiting on background work it then loses must be told once, and
  // only once: the wake turn starts the work again, and if a second restart
  // loses that too, waking again would loop for as long as restarts happen.
  it("wakes once, not again when a second restart loses the work the wake turn restarted", async () => {
    const { service, events, session } = await createDrivenSession([
      {
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "background-task-1", task_type: "local_bash", description: "Run the verification suite" }],
      },
      {
        type: "system",
        subtype: "task_started",
        task_id: "background-task-1",
        task_type: "local_bash",
        description: "Run the verification suite",
        command: "npm test",
      },
    ]);
    const wakeTurns = () => events.filter((envelope) =>
      envelope.event.type === "user_message"
      && (envelope.event.metadata as { hostContinuation?: { reason?: string } } | undefined)
        ?.hostContinuation?.reason === "background_work_lost");
    const lossNotices = () => events.filter((envelope) =>
      envelope.event.type === "system_notice" && /ended with the agent process/.test(envelope.event.message));

    await service.restartSession({ sessionId: session.id });
    await vi.waitFor(() => expect(wakeTurns()).toHaveLength(1));
    expect(lossNotices()[0]?.event).toMatchObject({ message: expect.stringContaining("npm test") });
    // The wake turn ran the same work again, and it is running when the next restart lands.
    await vi.waitFor(() => expect(events.filter((envelope) => envelope.event.type === "done")).toHaveLength(2));

    await service.restartSession({ sessionId: session.id });
    await vi.waitFor(() => expect(lossNotices()).toHaveLength(2));
    // The second loss's notice is the receipt of its wake decision, written
    // synchronously when the loss is reported: no wake, the next turn is told.
    expect(lossNotices()[1]?.event).toMatchObject({
      message: expect.stringContaining("The agent is told on its next turn."),
    });
    expect(wakeTurns()).toHaveLength(1);
  });

  // An afterTurn restart asked for mid-turn (the agent running `ade chat restart`
  // on itself) waits for that turn to end, runs once, and does not run again on a later turn.
  it("defers an afterTurn restart until the turn that asked for it ends, then runs it once", async () => {
    const { service, events } = createHarness([]);
    const session = await service.createSession({
      laneId: "lane-1",
      provider: "claude",
      model: "claude-sonnet-5",
      modelId: "anthropic/claude-sonnet-5",
    });
    let reached!: () => void;
    const parked = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let release!: () => void;
    claudeSdk.gate = {
      reached,
      open: new Promise<void>((resolve) => {
        release = resolve;
      }),
    };
    const restartNotices = () => events.filter((envelope) =>
      envelope.event.type === "system_notice" && /\bsession restarted\b/i.test(envelope.event.message));
    const turn = service.runSessionTurn({ sessionId: session.id, text: "Restart yourself when done." });
    await parked;

    await expect(service.refreshIntegrations({ sessionId: session.id })).rejects.toThrow(/finish its work/);
    const scheduled = await service.restartSession({ sessionId: session.id, afterTurn: true });
    expect(scheduled).toMatchObject({ restarted: false, scheduled: true });
    expect(restartNotices()).toHaveLength(0);

    claudeSdk.gate = null;
    release();
    await turn;
    await vi.waitFor(() => expect(restartNotices()).toHaveLength(1));

    await service.runSessionTurn({ sessionId: session.id, text: "A later turn." });
    await vi.waitFor(() => expect(events.filter((envelope) => envelope.event.type === "done")).toHaveLength(2));
    // The deferred restart is scheduled on a zero-delay timer after `done`; let that timer run before asserting it did not fire.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(restartNotices()).toHaveLength(1);
  });

  const textsIn = (received: string[]) => received.flatMap((message) =>
    ["Start again.", "Waiting message.", "Next message."].filter((text) => message.includes(text)));

  /** A chat whose first Claude start, or its warm-up, waits until `answer` is called, with one message behind that turn. */
  const startThatWaits = async (phase: "start" | "warm-up", note = "") => {
    const machineAdeHome = path.join(tempRoot, "machine");
    let answer = () => {};
    const wait = new Promise<void>((resolve) => { answer = resolve; });
    let holds = phase === "warm-up";
    const asked = vi.fn(() => (holds ? wait : null));
    registerComposioAppsWarm(machineAdeHome, asked);
    const received: string[] = [];
    claudeSdk.received = received;
    const harness = createHarness([], machineAdeHome);
    const { service, logger } = harness;
    const { id: sessionId } = await service.createSession({
      laneId: "lane-1",
      provider: "claude",
      model: "claude-sonnet-5",
      modelId: "anthropic/claude-sonnet-5",
    });
    if (phase === "start") {
      await service.runSessionTurn({ sessionId, text: "Warm." });
      await resetReasoningEffort(service, sessionId);
      holds = true;
    }
    service.queueAgentNote({ sessionId, note });
    received.length = 0;
    harness.events.length = 0;
    logger.info.mockClear();
    logger.debug.mockClear();
    if (phase === "start") asked.mockClear();
    // This send waits until Claude takes the message, so it hears the stopped turn's failure.
    const turn = service.sendMessage({ sessionId, text: "Start again." }, { awaitBackendDispatch: true }).catch(() => undefined);
    await vi.waitFor(() => {
      expect(asked).toHaveBeenCalled();
      if (phase === "warm-up") expect(logger.info).toHaveBeenCalledWith("agent_chat.claude_turn_waiting_for_warmup", expect.anything());
    });
    await service.steerUserMessage({ sessionId, text: "Waiting message." });
    return { ...harness, sessionId, received, turn, answer };
  };

  it("starts no Claude for a chat that closed while its start waited", async () => {
    const { service, reaper, logger, sessionId, turn, answer } = await startThatWaits("start");
    await service.dispose({ sessionId });
    vi.mocked(reaper.reapForSession).mockClear();
    answer();
    await turn;
    // The start reads nothing between its wait and this log line, so it is past both by now.
    await new Promise((resolve) => setImmediate(resolve));

    expect(logger.info).not.toHaveBeenCalledWith("agent_chat.claude_query_start", expect.anything());
    // The chat can have a newer Claude by now: this start must not end it.
    expect(reaper.reapForSession).not.toHaveBeenCalled();
  });

  it.each([
    { phase: "start", stops: ["stop_only"], runs: ["Waiting message."], ends: ["interrupted", "completed"] },
    { phase: "start", stops: ["stop_and_background"], runs: [], ends: ["interrupted"], later: ["Waiting message."] },
    { phase: "start", stops: ["stop_and_clear"], runs: [], ends: ["interrupted"] },
    { phase: "start", stops: ["stop_only", "stop_and_clear"], runs: [], ends: ["interrupted"] },
    { phase: "warm-up", stops: ["stop_only"], runs: ["Waiting message."], ends: ["interrupted", "completed"] },
    // The first Stop ends the warm-up, so the waiting message's turn starts at once, and the second Stop ends that one.
    { phase: "warm-up", stops: ["stop_only", "stop_and_clear"], runs: [], ends: ["interrupted", "interrupted"] },
  ] as Array<{ phase: "start" | "warm-up"; stops: AgentChatStopMode[]; runs: string[]; ends: string[]; later?: string[] }>)("a stopped $phase sends nothing of its turn after $stops, then runs $runs", async ({ phase, stops, runs, ends, later = [] }) => {
    const { service, events, logger, sessionId, received, turn, answer } = await startThatWaits(phase);
    claudeSdk.holdOpen = later.length > 0;
    let finish = () => {};
    if (runs.length) claudeSdk.gate = { reached: () => {}, open: new Promise<void>((resolve) => { finish = resolve; }) };
    for (const mode of stops) await service.interrupt({ sessionId, mode });
    answer();
    await turn;
    // The failed send must not take the state of the turn that runs next.
    if (runs.length) expect((await service.getSessionSummary(sessionId))?.status).toBe("active");
    finish();
    const seenEnds = () => events.flatMap(({ event }) => (event.type === "done" ? [event.status] : []));
    await vi.waitFor(() => {
      expect(seenEnds()).toEqual(ends);
      // Logged at the end of the stopped start; a Stop with the background leaves no Claude to read.
      if (!later.length) expect(logger.debug).toHaveBeenCalledWith("agent_chat.claude_idle_reader_start", expect.anything());
    });
    // A message that comes later finds nothing left of the stopped turn or of a cleared queue.
    await service.runSessionTurn({ sessionId, text: "Next message." });
    await vi.waitFor(() => expect(seenEnds()).toEqual([...ends, "completed", ...later.map(() => "completed")]));

    expect(textsIn(received)).toEqual([...runs, "Next message.", ...later]);
    expect(events.filter(({ event }) => event.type === "error")).toEqual([]);
  });

  it.each([
    { mode: "stop_and_clear", then: [] },
    { mode: "stop_only", then: ["Waiting message."] },
  ] as const)("sends a message that comes at once after $mode during a start, not the stopped one, then $then", async ({ mode, then }) => {
    const { service, events, sessionId, received, turn, answer } = await startThatWaits("start", "Read this first.");
    claudeSdk.holdOpen = then.length > 0;
    await service.interrupt({ sessionId, mode });
    const next = service.runSessionTurn({ sessionId, text: "Next message." });
    answer();
    await Promise.all([turn, next]);
    await vi.waitFor(() => expect(events.filter(({ event }) => event.type === "done")).toHaveLength(2 + then.length));

    expect(textsIn(received)).toEqual(["Next message.", ...then]);
    // The stopped turn took the note and never sent it: the next message carries it, once.
    expect(received.map((message) => message.includes("Read this first."))).toEqual([true, ...then.map(() => false)]);
    expect(events.flatMap(({ event }) => (event.type === "done" ? [event.status] : []))).toEqual(["interrupted", "completed", ...then.map(() => "completed")]);
    expect(events.filter(({ event }) => event.type === "error")).toEqual([]);
  });

  it("starts Claude again when a server in its own config is switched off or on in Settings, and denies it only while it is off", async () => {
    const machineAdeHome = path.join(tempRoot, "machine");
    const http = (name: string) => ({ type: "http", url: `https://${name}.example/mcp` });
    fs.mkdirSync(machineAdeHome, { recursive: true });
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(tempRoot, "login"));
    fs.mkdirSync(path.join(tempRoot, "login"));
    fs.writeFileSync(path.join(tempRoot, "login", ".claude.json"), JSON.stringify({ mcpServers: { scoped: http("scoped"), own: http("own") } }));
    const save = (projects: string[]) => fs.writeFileSync(path.join(machineAdeHome, "account-settings.json"), JSON.stringify({
      settings: { "all\u0000mcp.servers": { value: [{ name: "scoped", transport: "http", url: http("scoped").url, enabled: true, projects: { mode: projects.length ? "only" : "all", projects } }] } },
    }));
    // A process starts ahead of its first message (`startup`) or with it (`query`).
    const started = () => [vi.mocked(claudeAgentSdk.query).mock, vi.mocked(claudeAgentSdk.startup).mock]
      .flatMap((mock) => mock.calls.map(([call], index) => ({ order: mock.invocationCallOrder[index]!, settings: call?.options?.settings })))
      .sort((a, b) => a.order - b.order);
    const denied: unknown[] = [];
    let seen = 0;
    const turn = async (service: ReturnType<typeof createAgentChatService>, sessionId: string, text: string) => {
      await service.runSessionTurn({ sessionId, text });
      const starts = started();
      const settings = starts.at(-1)?.settings as { deniedMcpServers?: unknown } | undefined;
      denied.push(starts.length > seen ? settings?.deniedMcpServers ?? "none" : "same process");
      seen = starts.length;
    };
    // The process stays open between turns, as a live one does.
    claudeSdk.holdOpen = true;
    claudeSdk.received = [];
    const { service } = createHarness([], machineAdeHome);
    save(["repo:github.com/acme/other"]);
    const { id } = await service.createSession({ laneId: "lane-1", provider: "claude", model: "claude-sonnet-5", modelId: "anthropic/claude-sonnet-5" });
    await turn(service, id, "One.");
    await turn(service, id, "Two.");
    save([]);
    await turn(service, id, "Three.");
    save(["repo:github.com/acme/other"]);
    await turn(service, id, "Four.");

    const off = [{ serverName: "scoped" }];
    expect(denied).toEqual([off, "same process", "none", off]);
  });

  it("keeps a chat's MCP status quiet across OAuth token renewal and expiry, and reports a new sign-in", async () => {
    const machineAdeHome = path.join(tempRoot, "machine");
    const url = "https://mcp.sentry.dev/mcp";
    const docs: McpRegistryServer = {
      name: "docs", connectionId: "conn_docs", transport: "http", url, envNames: [], headerNames: [], enabled: true,
    };
    const keyed: McpRegistryServer = {
      name: "keyed", connectionId: "conn_keyed", transport: "http", url: "https://keyed.example/mcp", envNames: [], headerNames: ["X-API-Key"], enabled: true,
    };
    const blockedNative: McpRegistryServer = {
      name: "scoped", transport: "http", url: "https://scoped.example/mcp", envNames: [], headerNames: [], enabled: true,
      projects: { mode: "only", projects: ["repo:github.com/acme/other"], personalChats: false },
    };
    fs.mkdirSync(machineAdeHome, { recursive: true });
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(tempRoot, "login-oauth"));
    fs.mkdirSync(path.join(tempRoot, "login-oauth"), { recursive: true });
    fs.writeFileSync(
      path.join(tempRoot, "login-oauth", ".claude.json"),
      JSON.stringify({ mcpServers: { scoped: { type: "http", url: "https://scoped.example/mcp" } } }),
    );
    fs.writeFileSync(path.join(machineAdeHome, "account-settings.json"), JSON.stringify({
      accountUserId: "user_a",
      settings: { "all\u0000mcp.servers": { value: [docs, keyed, blockedNative] } },
    }));
    const vault = new Map<string, string>();
    const token = (accessToken: string, signedInAt: string, expiresAt = "2099-01-01T00:00:00.000Z") => JSON.stringify({
      v: 1, connectionId: "conn_docs", url, accessToken, refreshToken: "r1", expiresAt,
      scope: null, clientId: "cid", clientSecret: null, tokenEndpoint: "https://auth.example/token",
      resource: url, signedInAt,
    });
    const tokenKey = mcpOAuthVaultKey(docs);
    const apiKeyVault = mcpSecretVaultKey(keyed, "header", "X-API-Key");
    vault.set(tokenKey, token("access-1", "2026-12-01T00:00:00.000Z"));
    vault.set(apiKeyVault, "secret-1");
    const startCount = () => vi.mocked(claudeAgentSdk.query).mock.calls.length + vi.mocked(claudeAgentSdk.startup).mock.calls.length;
    // The process stays open between turns, as a live one does.
    claudeSdk.holdOpen = true;
    claudeSdk.received = [];
    const { service } = createHarness([], machineAdeHome, (key) => vault.get(key) ?? null);
    const { id } = await service.createSession({
      laneId: "lane-1",
      provider: "claude",
      model: "claude-sonnet-5",
      modelId: "anthropic/claude-sonnet-5",
    });
    await service.runSessionTurn({ sessionId: id, text: "Check the integrations." });
    const startsAfterFirstTurn = startCount();
    const quiet = { missing: [], changed: [], removed: [], needsSignIn: [] };
    expect(service.mcpRegistryChatStatus(id)).toMatchObject(quiet);

    // A background token renewal keeps the same sign-in identity: no chip,
    // while the next idle turn silently refreshes the process with the new token.
    vault.set(tokenKey, token("access-2", "2026-12-01T00:00:00.000Z"));
    expect(service.mcpRegistryChatStatus(id)).toMatchObject(quiet);
    await service.runSessionTurn({ sessionId: id, text: "Use the renewed token." });
    expect(startCount()).toBeGreaterThan(startsAfterFirstTurn);
    expect(service.mcpRegistryChatStatus(id)).toMatchObject(quiet);

    // A transient unreadable settings cache reports neither removals nor
    // false "new integration" additions for previously-blocked native servers.
    const settingsFile = path.join(machineAdeHome, "account-settings.json");
    const savedSettings = fs.readFileSync(settingsFile, "utf8");
    fs.writeFileSync(settingsFile, "{ not json");
    expect(service.mcpRegistryChatStatus(id)).toMatchObject(quiet);
    fs.writeFileSync(settingsFile, savedSettings);

    // An expired sign-in withholds the server and surfaces it for sign-in,
    // but is never mistaken for a removed integration.
    vault.set(tokenKey, token("access-2", "2026-12-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z"));
    expect(service.mcpRegistryChatStatus(id)).toMatchObject({ ...quiet, needsSignIn: ["docs"] });

    // A fresh sign-in changes the sign-in identity, so the running agent needs a refresh.
    vault.set(tokenKey, token("access-3", "2026-12-02T00:00:00.000Z"));
    expect(service.mcpRegistryChatStatus(id)).toMatchObject({
      missing: ["docs"], changed: ["docs"], removed: [], needsSignIn: [],
    });

    // Deleting a server's required secret genuinely removes it from the chat
    // so either a manual refresh or the next idle turn can revoke it.
    vault.delete(apiKeyVault);
    expect(service.mcpRegistryChatStatus(id)).toMatchObject({
      missing: ["docs"], changed: ["docs"], removed: ["keyed"], needsSignIn: [],
    });

    // Clicking twice (even from different clients) releases the stale runtime
    // once. Only the person's next message may start another provider turn.
    const starts = startCount();
    const received = claudeSdk.received.length;
    expect(await service.refreshIntegrations({ sessionId: id })).toEqual({ refreshed: true });
    expect(await service.refreshIntegrations({ sessionId: id })).toEqual({ refreshed: false });
    expect(startCount()).toBe(starts);
    expect(claudeSdk.received).toHaveLength(received);
    await service.runSessionTurn({ sessionId: id, text: "Use the new sign-in." });
    expect(startCount()).toBeGreaterThan(starts);
    expect(claudeSdk.received).toHaveLength(received + 1);
    expect(await service.refreshIntegrations({ sessionId: id })).toEqual({ refreshed: false });

    // Signing out of a catalogue account withholds the server entirely.
    // The old process must lose the bearer token before the next message.
    const signedInStarts = startCount();
    vault.delete(tokenKey);
    expect(service.mcpRegistryChatStatus(id)).toMatchObject({ ...quiet, needsSignIn: ["docs"] });
    await service.runSessionTurn({ sessionId: id, text: "Continue after sign-out." });
    expect(startCount()).toBeGreaterThan(signedInStarts);
    expect(claudeSdk.received).toHaveLength(received + 2);
    expect(await service.refreshIntegrations({ sessionId: id })).toEqual({ refreshed: false });
  });

  it("does not emit an orphan notice when reset has no open background task", async () => {
    const { service, events, session } = await createDrivenSession([]);

    await resetReasoningEffort(service, session.id);

    expect(lifecycleRestartNotices(events)).toHaveLength(0);
  });
});
