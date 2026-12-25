import { homedir } from "node:os";
import { EventEmitter } from "node:events";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCodexVoiceStyleInstructions,
  codexPlanIncludesVoice,
  DEFAULT_CODEX_VOICE_PREFERENCES,
  normalizeCodexVoicePreferences,
  VOICE_CALL_LIMIT_MS,
  VOICE_CALL_WARNING_MS,
} from "../../../shared/codexVoice";
import type { Logger } from "../logging/logger";
import { startCodexVoiceHost, type CodexVoiceHost } from "./codexVoiceHost";
import {
  createCodexVoiceSessions,
  type CodexVoiceChat,
  type CodexVoiceRuntime,
} from "./codexVoiceSession";
import { expectedErrorKind } from "../../../shared/expectedError";

const { voiceHostSpawn } = vi.hoisted(() => ({ voiceHostSpawn: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: voiceHostSpawn,
}));

type VoiceHostRpcMessage = {
  id?: string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
};

function createVoiceHostProcess() {
  const process = new EventEmitter() as EventEmitter & {
    pid?: number;
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  process.stdin = new PassThrough();
  process.stdout = new PassThrough();
  process.stderr = new PassThrough();
  const killCalled = deferred<void>();
  process.kill = vi.fn(() => {
    killCalled.resolve();
    return true;
  });
  const requests: VoiceHostRpcMessage[] = [];
  const waiters: Array<{ count: number; resolve: () => void }> = [];
  let buffered = "";
  const writeMessage = (message: VoiceHostRpcMessage) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const waitForRequestCount = (count: number): Promise<void> => {
    if (requests.length >= count) return Promise.resolve();
    return new Promise((resolve) => waiters.push({ count, resolve }));
  };
  process.stdin.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8");
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const request = JSON.parse(line) as VoiceHostRpcMessage;
      if (request.id === undefined || typeof request.method !== "string") continue;
      requests.push(request);
      for (let index = waiters.length - 1; index >= 0; index -= 1) {
        if (requests.length >= waiters[index]!.count) waiters.splice(index, 1)[0]!.resolve();
      }
      if (request.method.startsWith("manual/")) continue;
      const result = request.method === "account/read"
        ? { account: { type: "chatgpt", planType: "pro" } }
        : request.method === "thread/start"
          ? { thread: { id: "relay-thread" } }
          : {};
      writeMessage({ id: request.id, result });
      if (request.method === "thread/realtime/start") {
        writeMessage({ method: "thread/realtime/sdp", params: { sdp: "remote-answer\r\n" } });
      }
    }
  });
  return {
    process,
    requests,
    waitForRequestCount,
    killCalled: killCalled.promise,
    reply: (id: string, result: unknown) => writeMessage({ id, result }),
    emitExit: () => process.emit("exit", 0, null),
  };
}

afterEach(() => {
  voiceHostSpawn.mockReset();
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function nativeVoiceHarness(options: {
  planType?: string | null;
  serverVersion?: { major: number; minor: number; patch: number } | null;
  runtimeReady?: Promise<CodexVoiceRuntime>;
  answerOnStart?: boolean;
  failRealtimeStart?: boolean;
  failVoiceSettingsWrite?: boolean;
  selected?: string;
  voices?: string[];
  failVoiceReads?: boolean;
  rejectPrompt?: boolean;
  maxRealtimeStarts?: number;
} = {}) {
  const chat: CodexVoiceChat = {
    session: { id: "chat-1", provider: "codex", model: "gpt-6-astra" },
    runtime: null,
    laneWorktreePath: "/workspace",
    recentConversationEntries: [],
  };
  let handleNotification: (
    chat: CodexVoiceChat,
    method: string,
    params: Record<string, unknown>,
  ) => void = () => {};
  const startRequestSeen = deferred<void>();
  const sendRemoteAnswer = () => handleNotification(chat, "thread/realtime/sdp", { sdp: "remote-answer\r\n" });
  let realtimeStartCount = 0;
  const runtimeRequest = vi.fn(async (method: string, _params?: unknown) => {
    if (method === "thread/realtime/listVoices" || method === "account/voiceSettings/read") {
      if (options.failVoiceReads) throw new Error("Method not found");
      return method === "thread/realtime/listVoices"
        ? { voices: { v3: options.voices ?? ["cove", "juniper", "maple", "ember"] } }
        : { selected: options.selected ?? "cove" };
    }
    if (method === "account/voiceSettings/write" && options.failVoiceSettingsWrite) {
      throw new Error("Voice preference service unavailable.");
    }
    if (method === "thread/realtime/start") {
      realtimeStartCount += 1;
      if (options.rejectPrompt && (_params as { prompt?: string }).prompt) throw new Error("unknown field prompt");
      startRequestSeen.resolve();
      if (options.failRealtimeStart) throw new Error("Realtime start was sent unexpectedly.");
      if (options.maxRealtimeStarts !== undefined && realtimeStartCount > options.maxRealtimeStarts) {
        throw new Error("Too many realtime starts.");
      }
      if (options.answerOnStart !== false) sendRemoteAnswer();
    }
    return {};
  });
  const runtime: CodexVoiceRuntime = {
    request: runtimeRequest as unknown as CodexVoiceRuntime["request"],
    activeTurnId: null,
    awaitingTurnStart: false,
    accountPlanType: options.planType ?? "pro",
    ...(options.serverVersion !== undefined ? { serverVersion: options.serverVersion } : {}),
  };
  const emitChatEvent = vi.fn();
  const analytics = { captureInternal: vi.fn() };
  const interrupt = vi.fn().mockResolvedValue(undefined);
  const ensureCodexThread = vi.fn(async () => "thread-1");
  const logger = { info: vi.fn(), warn: vi.fn() } as unknown as Logger;
  const sessions = createCodexVoiceSessions<CodexVoiceChat, CodexVoiceRuntime>({
    logger,
    analytics,
    requestTimeoutMs: 5_000,
    ensureChat: () => chat,
    emitChatEvent,
    sendMessage: async () => {},
    steer: async () => {},
    interrupt,
    chatIsRunning: () => false,
    ensureCodexRuntime: () => options.runtimeReady ?? Promise.resolve(runtime),
    ensureCodexThread,
    resolveCodexExecutable: () => ({ executable: "codex", env: process.env }),
    chatSummary: () => null,
  });
  handleNotification = sessions.handleNotification;
  return {
    chat,
    runtime,
    runtimeRequest,
    startRequestSeen: startRequestSeen.promise,
    sendRemoteAnswer,
    emitChatEvent,
    analytics,
    logger,
    interrupt,
    ensureCodexThread,
    sessions,
  };
}

function hostedVoiceHarness(options: {
  chatIsRunning?: boolean;
  onVoiceInvalidation?: (sessionId: string, reason: "speech_start" | "stop" | "correction") => void;
  getRunningApps?: () => string[];
  voiceGlossaryTerms?: () => string[];
} = {}) {
  const hostProcess = createVoiceHostProcess();
  voiceHostSpawn.mockReturnValue(hostProcess.process as unknown as ChildProcessWithoutNullStreams);
  const chat: CodexVoiceChat = {
    // A hosted (non-Codex) chat with no inline steer (Kimi: queue or
    // interrupt), so a request during a running turn queues behind it.
    session: { id: "chat-host", provider: "kimi", model: "kimi-k2" },
    runtime: null,
    laneWorktreePath: "/workspace",
    recentConversationEntries: [],
  };
  const interrupt = vi.fn().mockResolvedValue(undefined);
  const steer = vi.fn().mockResolvedValue({ queued: false });
  const messageSent = deferred<Record<string, unknown>>();
  const sendMessage = vi.fn(async (args: Record<string, unknown>) => { messageSent.resolve(args); });
  const emitChatEvent = vi.fn();
  const logger = { info: vi.fn(), warn: vi.fn() } as unknown as Logger;
  const sessions = createCodexVoiceSessions<CodexVoiceChat, CodexVoiceRuntime>({
    logger,
    requestTimeoutMs: 5_000,
    ensureChat: () => chat,
    emitChatEvent,
    sendMessage,
    interrupt,
    steer,
    chatIsRunning: () => options.chatIsRunning ?? false,
    ensureCodexRuntime: async () => ({
      request: vi.fn().mockResolvedValue(undefined),
      activeTurnId: null,
      awaitingTurnStart: false,
      accountPlanType: "pro",
    }),
    ensureCodexThread: async () => "unused-native-thread",
    resolveCodexExecutable: () => ({ executable: "codex", env: process.env }),
    chatSummary: () => null,
    onVoiceInvalidation: options.onVoiceInvalidation,
    getRunningApps: options.getRunningApps,
    voiceGlossaryTerms: options.voiceGlossaryTerms,
  });
  return { chat, hostProcess, interrupt, steer, messageSent: messageSent.promise, sendMessage, emitChatEvent, sessions };
}

async function stopHostedVoiceHarness(harness: ReturnType<typeof hostedVoiceHarness>, token: string): Promise<void> {
  await harness.sessions.stop({ sessionId: harness.chat.session.id, token });
  await harness.hostProcess.killCalled;
  harness.hostProcess.emitExit();
}

describe("Codex voice preferences and plans", () => {
  it("normalizes account-synced settings before they reach Codex", () => {
    const preferences = normalizeCodexVoicePreferences({
      enabled: false,
      personality: "custom",
      customPersonality: `  ${"x".repeat(601)}  `,
      voice: "unsupported-voice",
      preferredName: `  ${"n".repeat(61)}  `,
      updates: "verbose",
      language: "  French  ",
    });

    expect(preferences.enabled).toBe(false);
    expect(preferences.personality).toBe("custom");
    expect(preferences.voice).toBe(DEFAULT_CODEX_VOICE_PREFERENCES.voice);
    expect(preferences.customPersonality).toHaveLength(600);
    expect(preferences.preferredName).toHaveLength(60);
    expect(preferences.updates).toBe(DEFAULT_CODEX_VOICE_PREFERENCES.updates);
    expect(preferences.language).toBe("French");
  });

  it("reads the old saved default backend as Auto until the person picks it, and keeps a newer app's fields", () => {
    const saved = normalizeCodexVoicePreferences({ engine: "daex", soundCues: false, newerSetting: "on", newerList: ["x"] });
    expect(saved).toMatchObject({ engine: "auto", soundCues: false, newerSetting: "on" });
    expect(saved).not.toHaveProperty("newerList");
    expect(normalizeCodexVoicePreferences({ engine: "codex" }).engine).toBe("codex");

    const picked = normalizeCodexVoicePreferences({ ...saved, engine: "daex", engineExplicit: true });
    expect(picked).toMatchObject({ engine: "daex", engineExplicit: true });
    // An old app writes its row back without the mark; the row is merged over these settings.
    const auto = normalizeCodexVoicePreferences({ ...picked, engine: "auto" });
    expect(normalizeCodexVoicePreferences({ ...auto, engine: "daex" }).engine).toBe("auto");
  });

  it("includes custom voice choices without pinning the generated wording", () => {
    const instructions = buildCodexVoiceStyleInstructions({
      ...DEFAULT_CODEX_VOICE_PREFERENCES,
      personality: "custom",
      customPersonality: "Use brief technical phrases",
      preferredName: "Sam",
      updates: "quiet",
      language: "French",
    });

    expect(instructions).toContain("Use brief technical phrases");
    expect(instructions).toContain("Sam");
    expect(instructions).toContain("French");
  });

  it("blocks plans that exclude voice and permits unknown plan names", () => {
    for (const plan of ["free", "go", "free_workspace"]) {
      expect(codexPlanIncludesVoice(plan), plan).toBe(false);
    }
    expect(codexPlanIncludesVoice("plus")).toBe(true);
    expect(codexPlanIncludesVoice("future_plan")).toBe(true);
    expect(codexPlanIncludesVoice(null)).toBe(true);
  });
});

describe("Codex voice host request transport", () => {
  it("matches out-of-order app-server responses to the request that sent them", async () => {
    const server = createVoiceHostProcess();
    voiceHostSpawn.mockReturnValue(server.process as unknown as ChildProcessWithoutNullStreams);
    const logger = { info: vi.fn(), warn: vi.fn() } as unknown as Logger;
    let host: CodexVoiceHost | null = null;

    try {
      host = await startCodexVoiceHost({
        executable: "codex",
        env: process.env,
        cwd: "/workspace",
        logger,
        sessionId: "chat-host",
        onNotification: vi.fn(),
        onExit: vi.fn(),
      });
      const bothRequestsReceived = server.waitForRequestCount(5);
      const first = host.request<{ label: string }>("manual/first", {}).then(
        (value) => ({ request: "first", value }),
        (error) => ({ request: "first", error }),
      );
      const second = host.request<{ label: string }>("manual/second", {}).then(
        (value) => ({ request: "second", value }),
        (error) => ({ request: "second", error }),
      );
      await bothRequestsReceived;
      const requests = server.requests.filter((request) => request.method?.startsWith("manual/"));

      server.reply(requests[1]!.id!, { label: "second" });
      await expect(Promise.race([first, second])).resolves.toEqual({
        request: "second",
        value: { label: "second" },
      });
      server.reply(requests[0]!.id!, { label: "first" });
      await expect(first).resolves.toEqual({ request: "first", value: { label: "first" } });
    } finally {
      host?.close();
      server.emitExit();
    }
  });
});

describe("createCodexVoiceSessions", () => {
  it.each([false, true])("keeps bare check-ins out of the chat, running=%s", async (chatIsRunning) => {
    const harness = hostedVoiceHarness({ chatIsRunning });
    const { chat, sessions, hostProcess, sendMessage, steer } = harness;
    const sessionId = chat.session.id;
    const { token } = await sessions.start({ sessionId, sdp: "offer" });
    const handoff = (input_transcript: string) => sessions.handleNotification(chat, "thread/realtime/itemAdded", {
      item: { type: "handoff_request", input_transcript },
    });
    try {
      const phrases = ["hello?", "hi", "Hey!", "Are you there?", "You still there?", "What's going on?", "how’s it going?", "any update?", "got it", "wait a sec"];
      phrases.forEach(handoff);
      expect(sendMessage).not.toHaveBeenCalled();
      expect(steer).not.toHaveBeenCalled();
      expect(sessions.getState({ sessionId, token }).handoffs).toBe(0);
      expect(hostProcess.requests.filter((r) => r.method === "thread/realtime/appendSpeech")).toHaveLength(phrases.length);
      handoff("Hey, what's going on with the failing build?");
      expect(sendMessage).toHaveBeenCalledOnce();
    } finally {
      await stopHostedVoiceHarness(harness, token);
    }
  });

  it.each([
    "stop", "cancel that!", "hold on, stop", "No, stop!", "Open Settings, then Reports. No, stop.",
    "Open settings then reports, no, stop", "Open Settings, no, no, stop.", "Open Twitter, but wait, stop",
    "Open Twitter but wait stop.", "Wait, stop!", "Open settings then reports no stop",
  ])("interrupts once for %s across transcript and handoff", async (text) => {
    const harness = hostedVoiceHarness({ chatIsRunning: true });
    const { chat, sessions, interrupt, sendMessage, steer } = harness;
    const sessionId = chat.session.id;
    const { token } = await sessions.start({ sessionId, sdp: "offer" });
    try {
      sessions.handleNotification(chat, "thread/realtime/transcript/done", { role: "user", text });
      sessions.handleNotification(chat, "thread/realtime/itemAdded", { item: { type: "handoff_request", input_transcript: text } });
      expect(interrupt).toHaveBeenCalledOnce();
      expect(interrupt).toHaveBeenCalledWith({ sessionId, mode: "stop_only" });
      expect(sendMessage).not.toHaveBeenCalled();
      expect(steer).not.toHaveBeenCalled();
      expect(sessions.getState({ sessionId, token }).status).toBe("live");
      sessions.handleNotification(chat, "thread/realtime/itemAdded", { item: { type: "handoff_request", input_transcript: "stop the server" } });
      expect(sendMessage).toHaveBeenCalledOnce();
    } finally {
      await stopHostedVoiceHarness(harness, token);
    }
  });

  it("stops consecutive hosted turns even when both stops arrive inside the duplicate window", async () => {
    const harness = hostedVoiceHarness({ chatIsRunning: true });
    const { chat, sessions, interrupt } = harness;
    const { token } = await sessions.start({ sessionId: chat.session.id, sdp: "offer" });
    const transcript = () => sessions.handleNotification(chat, "thread/realtime/transcript/done", { role: "user", text: "stop" });
    const handoff = () => sessions.handleNotification(chat, "thread/realtime/itemAdded", {
      item: { type: "handoff_request", input_transcript: "Stop!" },
    });
    try {
      transcript();
      handoff();
      expect(interrupt).toHaveBeenCalledOnce();
      sessions.observeChatEvent(chat, { type: "status", turnStatus: "interrupted", turnId: "first" });
      sessions.observeChatEvent(chat, { type: "status", turnStatus: "started", turnId: "second" });
      handoff();
      transcript();
      expect(interrupt).toHaveBeenCalledTimes(2);
    } finally {
      await stopHostedVoiceHarness(harness, token);
    }
  });

  it("hosts a projectless Claude Scout and relays a pre-existing turn without narrating tools", async () => {
    const harness = hostedVoiceHarness({ chatIsRunning: true });
    const { chat, sessions, hostProcess, steer } = harness;
    chat.session.provider = "claude";
    chat.laneWorktreePath = "";
    const { token } = await sessions.start({ sessionId: chat.session.id, sdp: "offer" });
    try {
      expect(hostProcess.requests.find((r) => r.method === "thread/start")?.params?.cwd).toBe(homedir());
      expect(hostProcess.requests.find((r) => r.method === "thread/realtime/start")?.params).toMatchObject({
        backendReasoningStatus: true, flushTranscriptTailOnSessionEnd: true, includeStartupContext: false,
      });
      sessions.observeChatEvent(chat, { type: "activity", activity: "working", detail: "Looking at Safari", showDetail: true });
      expect(hostProcess.requests.at(-1)).toMatchObject({
        method: "thread/realtime/appendText", params: { role: "developer", text: expect.stringContaining("Safari") },
      });
      sessions.observeChatEvent(chat, { type: "tool_call", tool: "Save", itemId: "2", args: { value: "private" } });
      sessions.handleNotification(chat, "thread/realtime/itemAdded", { item: { type: "handoff_request", input_transcript: "Any update?" } });
      expect(hostProcess.requests.at(-1)?.params?.text).toContain("Save");
      expect(JSON.stringify(hostProcess.requests)).not.toContain("private");
      for (const input_transcript of ["Into…", "Is this"]) {
        sessions.handleNotification(chat, "thread/realtime/itemAdded", { item: { type: "handoff_request", input_transcript } });
      }
      expect(steer).not.toHaveBeenCalled();
      const ack = hostProcess.waitForRequestCount(hostProcess.requests.length + 1);
      sessions.handleNotification(chat, "thread/realtime/itemAdded", { item: { type: "handoff_request", input_transcript: "Use a new tab" } });
      await ack;
      expect(steer).toHaveBeenCalledWith(expect.objectContaining({ dispatchMode: "inline", displayText: "Use a new tab" }));
      expect(hostProcess.requests.at(-1)?.params?.text).toMatch(/working now/i);
    } finally {
      await stopHostedVoiceHarness(harness, token);
    }
  });

  it("keeps command arguments out of both live updates and spoken replies", async () => {
    const harness = hostedVoiceHarness({ chatIsRunning: true });
    const { chat, sessions, hostProcess } = harness;
    const { token } = await sessions.start({ sessionId: chat.session.id, sdp: "offer" });
    const command = "example --private private-value";
    try {
      sessions.observeChatEvent(chat, { type: "activity", activity: "running_command", detail: command });
      sessions.observeChatEvent(chat, { type: "command", command, itemId: "1", cwd: "", output: "private-value", status: "running" });
      sessions.handleNotification(chat, "thread/realtime/itemAdded", { item: { type: "handoff_request", input_transcript: "Any update?" } });
      const updates = hostProcess.requests.filter((r) => r.method?.startsWith("thread/realtime/append"));
      expect(updates.map((r) => r.method)).toEqual(["thread/realtime/appendText", "thread/realtime/appendSpeech"]);
      expect(updates[0]?.params?.text).toMatch(/command/i);
      expect(JSON.stringify(updates)).not.toContain("private-value");
    } finally {
      await stopHostedVoiceHarness(harness, token);
    }
  });

  it("interrupts an unwanted native stop turn even after the original task stopped", async () => {
    const { chat, sessions, runtime, runtimeRequest, interrupt } = nativeVoiceHarness();
    const sessionId = chat.session.id;
    const { token } = await sessions.start({ sessionId, sdp: "offer" });
    try {
      runtime.activeTurnId = "original";
      sessions.handleNotification(chat, "thread/realtime/transcript/done", { role: "user", text: "stop" });
      expect(interrupt).toHaveBeenCalledOnce();
      runtime.activeTurnId = null;
      const accepted = (turnId: string, input: string, mode = "start") => sessions.handleNotification(chat, "thread/realtime/item/completed", {
        item: { type: "turnInputAccepted", turnId, input, mode },
      });
      accepted("original", "hello?", "steer");
      accepted("control", "Stop!");
      accepted("real", "Stop the server");
      accepted("other", "Start the server. No, stop the server.");
      accepted("retracted", "Start the task. No, cancel that.");
      expect(runtimeRequest.mock.calls.filter(([m]) => m === "turn/interrupt").map(([, p]) => p)).toEqual([
        { threadId: "thread-1", turnId: "control" },
        { threadId: "thread-1", turnId: "retracted" },
      ]);
      expect(sessions.getState({ sessionId, token }).handoffs).toBe(0);
    } finally {
      await sessions.stop({ sessionId, token });
    }
  });

  it("retries a rejected prompt with just the older fields and the same routing rules", async () => {
    const { sessions, runtimeRequest } = nativeVoiceHarness({ rejectPrompt: true, failVoiceReads: true, maxRealtimeStarts: 2 });
    const { token } = await sessions.start({ sessionId: "chat-1", sdp: "offer" });
    try {
      const starts = runtimeRequest.mock.calls.filter(([m]) => m === "thread/realtime/start").map(([, p]) => p as Record<string, unknown>);
      expect(starts).toHaveLength(2);
      expect(starts[0]).toMatchObject({
        prompt: expect.stringContaining("handoff_request"), flushTranscriptTailOnSessionEnd: true,
        realtimeStartInstructions: expect.any(String), realtimeEndInstructions: expect.any(String),
        voiceSessionId: expect.any(String), voice: "cove",
      });
      expect(starts[1]).not.toHaveProperty("prompt");
      expect(starts[1]).not.toHaveProperty("voiceSessionId");
      expect(starts[1]).not.toHaveProperty("flushTranscriptTailOnSessionEnd");
      expect(starts[1]).not.toHaveProperty("realtimeStartInstructions");
      expect(JSON.stringify(starts[1]?.initialItems)).toContain("handoff_request");
    } finally {
      await sessions.stop({ sessionId: "chat-1", token });
    }
  });

  it("attaches a negotiated call without waiting for a new SDP answer", async () => {
    const { sessions, runtimeRequest } = nativeVoiceHarness({ answerOnStart: false });
    const existingCall = { callId: "rtc-existing" };
    const { token, sdp } = await sessions.start({ sessionId: "chat-1", existingCall });
    try {
      expect(sdp).toBe("");
      expect(runtimeRequest).toHaveBeenCalledWith("thread/realtime/start", expect.objectContaining({
        transport: { type: "existingCall", ...existingCall },
      }), expect.anything());
    } finally {
      await sessions.stop({ sessionId: "chat-1", token });
    }
  });

  it.each([
    { selected: "juniper", voice: "cove", explicit: false, write: false, failVoiceReads: false },
    { selected: "newvoice", voice: "newvoice", explicit: true, write: false, failVoiceReads: false },
    { selected: "juniper", voice: "newvoice", explicit: true, write: true, failVoiceReads: false },
    { selected: "juniper", voice: "cove", explicit: true, write: true, failVoiceReads: false },
    { selected: "juniper", voice: "cove", explicit: true, write: false, failVoiceReads: true },
  ])("syncs only deliberate voice changes with a confirmed account ($selected to $voice, explicit=$explicit, offline=$failVoiceReads)", async ({ selected, voice, explicit, write, failVoiceReads }) => {
    const { sessions, runtimeRequest } = nativeVoiceHarness({
      serverVersion: { major: 0, minor: 177, patch: 4 }, voices: ["cove", "newvoice", "juniper"], selected, failVoiceReads,
    });
    const { token } = await sessions.start({
      sessionId: "chat-1", sdp: "offer", preferences: { ...DEFAULT_CODEX_VOICE_PREFERENCES, voice, voiceExplicit: explicit },
    });
    try {
      const methods = runtimeRequest.mock.calls.map(([method]) => method);
      expect(methods).toContain("thread/realtime/listVoices");
      expect(methods).toContain("account/voiceSettings/read");
      expect(methods.includes("account/voiceSettings/write")).toBe(write);
      if (write) expect(methods.indexOf("account/voiceSettings/read")).toBeLessThan(methods.indexOf("account/voiceSettings/write"));
    } finally {
      await sessions.stop({ sessionId: "chat-1", token });
    }
  });

  it("records voice adoption only after the realtime offer is answered", async () => {
    const harness = nativeVoiceHarness({ answerOnStart: false });
    const start = harness.sessions.start({ sessionId: "chat-1", sdp: "offer\r\n" });
    await harness.startRequestSeen;
    const adoptionEventsBeforeAnswer = harness.analytics.captureInternal.mock.calls.length;
    harness.sendRemoteAnswer();
    const result = await start;
    try {
      expect(result.sdp).toBe("remote-answer\r\n");
      expect(adoptionEventsBeforeAnswer).toBe(0);
      expect(harness.analytics.captureInternal).toHaveBeenCalledTimes(1);
      expect(harness.analytics.captureInternal).toHaveBeenCalledWith(expect.objectContaining({
        event: "ade_feature_used",
        surface: "desktop",
        sessionId: "chat-1",
        properties: {
          feature: "chat",
          action: "voice_conversation_started",
          outcome: "completed",
          provider: "codex",
          mode: "codex_voice",
        },
      }));
    } finally {
      await harness.sessions.stop({ sessionId: "chat-1", token: result.token });
    }
  });

  it("stops an in-flight native startup before it can start a realtime call", async () => {
    const ready = deferred<CodexVoiceRuntime>();
    const harness = nativeVoiceHarness({ runtimeReady: ready.promise, failRealtimeStart: true });
    const start = harness.sessions.start({ sessionId: "chat-1", sdp: "offer\r\n" });
    const stopped = expect(start).rejects.toThrow("Voice was stopped.");

    await harness.sessions.stop({ sessionId: "chat-1" });
    ready.resolve(harness.runtime);

    try {
      await stopped;
      expect(harness.ensureCodexThread).toHaveBeenCalledOnce();
      expect(harness.runtimeRequest.mock.calls.map(([method]) => method)).toEqual([
        "thread/realtime/stop",
      ]);
      expect(harness.sessions.getState({ sessionId: "chat-1", token: "stale" })).toMatchObject({
        status: "ended",
        error: null,
      });
      expect(harness.emitChatEvent).not.toHaveBeenCalled();
    } finally {
      await harness.sessions.stop({ sessionId: "chat-1" });
    }
  });

  it("rejects an ineligible plan before opening the voice thread", async () => {
    const harness = nativeVoiceHarness({ planType: "free" });

    await expect(harness.sessions.start({ sessionId: "chat-1", sdp: "offer\r\n" }))
      .rejects.toThrow("does not include Codex voice");

    expect(harness.ensureCodexThread).not.toHaveBeenCalled();
    expect(harness.runtimeRequest).not.toHaveBeenCalled();
  });

  it("replaces an in-flight startup and sends only the newer realtime start", async () => {
    vi.useFakeTimers();
    const ready = deferred<CodexVoiceRuntime>();
    const harness = nativeVoiceHarness({ runtimeReady: ready.promise, maxRealtimeStarts: 1 });
    let token: string | null = null;
    try {
      const firstStart = harness.sessions.start({ sessionId: "chat-1", sdp: "first-offer\r\n" });
      const firstStopped = expect(firstStart).rejects.toThrow("Voice was stopped.");
      const secondStart = harness.sessions.start({ sessionId: "chat-1", sdp: "second-offer\r\n" });
      ready.resolve(harness.runtime);

      const [, result] = await Promise.all([firstStopped, secondStart]);
      token = result.token;
      expect(harness.runtimeRequest.mock.calls.filter(([method]) => method === "thread/realtime/start")).toHaveLength(1);
      expect(harness.runtimeRequest.mock.calls.some(([method]) => method === "thread/realtime/stop")).toBe(false);
      expect(harness.analytics.captureInternal).toHaveBeenCalledTimes(1);
    } finally {
      if (token) await harness.sessions.stop({ sessionId: "chat-1", token });
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each([
    ["thread/realtime/closed", { reason: "previous call closed" }],
    ["thread/realtime/error", { message: "previous call failed" }],
  ])("ignores %s from the previous call before this session starts", async (method, params) => {
    const ready = deferred<CodexVoiceRuntime>();
    const harness = nativeVoiceHarness({ runtimeReady: ready.promise });
    const start = harness.sessions.start({ sessionId: "chat-1", sdp: "offer\r\n" });
    harness.sessions.handleNotification(harness.chat, method, params);
    ready.resolve(harness.runtime);

    const result = await start;
    try {
      expect(result.sdp).toBe("remote-answer\r\n");
      expect(harness.sessions.getState({ sessionId: "chat-1", token: result.token }).status).toBe("live");
    } finally {
      await harness.sessions.stop({ sessionId: "chat-1", token: result.token });
    }
  });

  it("uses native transcript items and ignores the host-only flat transcript", async () => {
    const harness = nativeVoiceHarness();
    const result = await harness.sessions.start({ sessionId: "chat-1", sdp: "offer\r\n" });

    harness.sessions.handleNotification(harness.chat, "thread/realtime/transcript/delta", {
      role: "assistant",
      delta: "wrong source",
    });
    harness.sessions.handleNotification(harness.chat, "thread/realtime/item/started", {
      item: { type: "transcriptSegment", id: "assistant-1", role: "assistant", text: "" },
    });
    harness.sessions.handleNotification(harness.chat, "thread/realtime/item/transcript/delta", {
      itemId: "assistant-1",
      delta: "native answer",
    });
    harness.sessions.handleNotification(harness.chat, "thread/realtime/item/completed", {
      item: { type: "transcriptSegment", id: "assistant-1", role: "assistant", text: "native answer" },
    });

    try {
      expect(harness.sessions.getState({ sessionId: "chat-1", token: result.token }).captions).toEqual([
        { id: "assistant-1", role: "assistant", text: "native answer", final: true },
      ]);
    } finally {
      await harness.sessions.stop({ sessionId: "chat-1", token: result.token });
    }
  });

  it("ends a live voice session after the renderer stops reading state", async () => {
    vi.useFakeTimers();
    const harness = nativeVoiceHarness();
    const result = await harness.sessions.start({ sessionId: "chat-1", sdp: "offer\r\n" });

    try {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(harness.sessions.getState({ sessionId: "chat-1", token: result.token })).toMatchObject({
        status: "ended",
        error: "The voice window went away.",
      });
    } finally {
      await harness.sessions.stop({ sessionId: "chat-1", token: result.token });
      vi.useRealTimers();
    }
  });

  it("warns a minute before the call's limit, then ends it as a normal call", async () => {
    vi.useFakeTimers();
    const harness = nativeVoiceHarness();
    const { token, limitMs } = await harness.sessions.start({ sessionId: "chat-1", sdp: "offer\r\n" });
    const state = () => harness.sessions.getState({ sessionId: "chat-1", token });
    const advance = async (ms: number) => {
      for (let left = ms; left > 0; left -= 10_000) {
        await vi.advanceTimersByTimeAsync(Math.min(left, 10_000));
        state();
      }
    };
    const spoken = () => harness.runtimeRequest.mock.calls.filter(([method]) => method === "thread/realtime/appendSpeech");
    try {
      expect(limitMs).toBe(VOICE_CALL_LIMIT_MS);
      await advance(VOICE_CALL_WARNING_MS - 1_000);
      // The user is talking when the warning is due, so it waits for them.
      harness.sessions.handleNotification(harness.chat, "thread/realtime/transcript/delta", { role: "user", delta: "and then" });
      await advance(1_000);
      expect(spoken()).toEqual([]);
      await advance(5_000);
      expect(spoken()).toHaveLength(1);
      expect(state().status).toBe("live");
      await advance(VOICE_CALL_LIMIT_MS - VOICE_CALL_WARNING_MS - 5_000);
      expect(state()).toMatchObject({ status: "ended", endCause: "ceiling_timeout", error: null });
    } finally {
      await harness.sessions.stop({ sessionId: "chat-1", token });
      vi.useRealTimers();
    }
  });

  it("attaches recent spoken requests and skips stale requests on later native turns", async () => {
    vi.useFakeTimers();
    const harness = nativeVoiceHarness();
    const result = await harness.sessions.start({ sessionId: "chat-1", sdp: "offer\r\n" });
    harness.sessions.handleNotification(harness.chat, "thread/realtime/itemAdded", {
      item: { type: "handoff_request", input_transcript: "recent spoken request" },
    });

    try {
      expect(harness.sessions.adoptTurn(harness.chat, harness.runtime, "recent-turn")).toBe(true);
      expect(harness.emitChatEvent).toHaveBeenCalledWith(harness.chat, expect.objectContaining({
        type: "user_message",
        text: "recent spoken request",
      }));

      harness.sessions.handleNotification(harness.chat, "thread/realtime/itemAdded", {
        item: { type: "handoff_request", input_transcript: "stale spoken request" },
      });
      vi.setSystemTime(Date.now() + 15_001);
      expect(harness.sessions.adoptTurn(harness.chat, harness.runtime, "late-turn")).toBe(true);
      expect(harness.emitChatEvent).toHaveBeenCalledTimes(1);
    } finally {
      await harness.sessions.stop({ sessionId: "chat-1", token: result.token });
      vi.useRealTimers();
    }
  });

  it("uses flat transcript events for a host session and ignores native transcript items", async () => {
    const harness = hostedVoiceHarness();
    const result = await harness.sessions.start({ sessionId: harness.chat.session.id, sdp: "offer\r\n" });
    harness.sessions.handleNotification(harness.chat, "thread/realtime/item/started", {
      item: { type: "transcriptSegment", id: "native-1", role: "assistant", text: "wrong source" },
    });
    harness.sessions.handleNotification(harness.chat, "thread/realtime/transcript/delta", {
      role: "assistant",
      delta: "host answer",
    });
    harness.sessions.handleNotification(harness.chat, "thread/realtime/transcript/done", {
      role: "assistant",
      text: "host answer",
    });

    try {
      expect(harness.sessions.getState({ sessionId: harness.chat.session.id, token: result.token }).captions).toEqual([
        { id: "flat-assistant-0", role: "assistant", text: "host answer", final: true },
      ]);
    } finally {
      await stopHostedVoiceHarness(harness, result.token);
    }
  });

  it("speaks the queued chat turn's answer instead of the turn already running", async () => {
    const harness = hostedVoiceHarness({ chatIsRunning: true });
    const result = await harness.sessions.start({ sessionId: harness.chat.session.id, sdp: "offer\r\n" });
    try {
      harness.sessions.handleNotification(harness.chat, "thread/realtime/itemAdded", {
        item: { type: "handoff_request", input_transcript: "spoken request" },
      });
      await expect(harness.messageSent).resolves.toMatchObject({ displayText: "spoken request" });

      harness.sessions.observeChatEvent(harness.chat, { type: "done" } as never);
      const speech = () => harness.hostProcess.requests.filter((request) => request.method === "thread/realtime/appendSpeech");
      expect(speech().map((request) => request.params?.text)).toEqual([expect.stringMatching(/queued/i)]);

      harness.sessions.observeChatEvent(harness.chat, { type: "status", turnStatus: "started", turnId: "turn-2" } as never);
      harness.sessions.observeChatEvent(harness.chat, { type: "text", text: "answer from the queued turn" } as never);
      harness.sessions.observeChatEvent(harness.chat, { type: "done" } as never);
      const spoken = speech().at(-1);
      expect(spoken?.params).toMatchObject({ text: "answer from the queued turn" });
    } finally {
      await stopHostedVoiceHarness(harness, result.token);
    }
  });
});

/**
 * The prose streamer. This is the part of narration no running app can show
 * without a live Codex call and a microphone, so the test is the only way to
 * see it work.
 */
describe("Codex voice narration", () => {
  const spokenLines = (harness: ReturnType<typeof hostedVoiceHarness>): string[] =>
    harness.hostProcess.requests
      .filter((request) => request.method === "thread/realtime/appendSpeech")
      .map((request) => String((request.params as { text?: unknown } | undefined)?.text ?? ""));

  /** Starts a hosted session and hands it a spoken request, so a turn is followed. */
  async function speakingHarness() {
    const harness = hostedVoiceHarness();
    const result = await harness.sessions.start({ sessionId: harness.chat.session.id, sdp: "offer\r\n" });
    harness.sessions.handleNotification(harness.chat, "thread/realtime/itemAdded", {
      item: { type: "handoff_request", input_transcript: "spoken request" },
    });
    await harness.messageSent;
    return { harness, token: result.token };
  }

  it("speaks the answer as it is written instead of once at the end", async () => {
    const { harness, token } = await speakingHarness();
    try {
      harness.sessions.observeChatEvent(harness.chat, { type: "text", text: "I checked the PR and its CI. " } as never);
      harness.sessions.observeChatEvent(harness.chat, { type: "text", text: "Everything is green, so it is merging now. " } as never);
      expect(spokenLines(harness)).toEqual([
        "I checked the PR and its CI.",
        "Everything is green, so it is merging now.",
      ]);

      // The turn's end must not read the answer a second time.
      harness.sessions.observeChatEvent(harness.chat, { type: "done", turnId: "turn-1", status: "completed" } as never);
      expect(spokenLines(harness)).toHaveLength(2);
    } finally {
      await stopHostedVoiceHarness(harness, token);
    }
  });

  it("says the prose and drops the code around it", async () => {
    const { harness, token } = await speakingHarness();
    try {
      harness.sessions.observeChatEvent(harness.chat, {
        type: "text",
        text: "Here is the fix:\n\n```ts\nconst secret = 42;\n```\n\nThat should do it. ",
      } as never);
      harness.sessions.observeChatEvent(harness.chat, { type: "done", turnId: "turn-1", status: "completed" } as never);

      const spoken = spokenLines(harness).join(" ");
      expect(spoken).toContain("Here is the fix:");
      expect(spoken).toContain("That should do it.");
      expect(spoken).not.toContain("secret");
    } finally {
      await stopHostedVoiceHarness(harness, token);
    }
  });

  it("stays quiet while the user is talking", async () => {
    const { harness, token } = await speakingHarness();
    try {
      harness.sessions.handleNotification(harness.chat, "thread/realtime/transcript/delta", {
        role: "user",
        delta: "hold on",
      });
      harness.sessions.observeChatEvent(harness.chat, { type: "text", text: "The tests all passed. " } as never);
      expect(spokenLines(harness)).toEqual([]);
    } finally {
      await stopHostedVoiceHarness(harness, token);
    }
  });
});

/**
 * Hanging up because of something the user did not say is the one mistake here
 * that cannot be taken back, so the wording that decides it is pinned by test.
 * Reaching it any other way needs a live Codex call and a microphone.
 */
describe("Codex voice ending on request", () => {
  it.each([
    ["can you end the call", true],
    ["please hang up now", true],
    ["stop the conversation", true],
    ["bye", true],
    ["that's all for now", true],
    ["don't end the call", false],
    ["no need to hang up", false],
    ["does this end the call?", false],
    ["is there a way to close the session?", false],
    // A terminal is full of other "sessions" and other "calls".
    ["stop the session", false],
    ["close the session", false],
    ["stop the call to the API and stub it locally", false],
  ])("reads %j as a request to end: %s", async (utterance, shouldEnd) => {
    vi.useFakeTimers();
    const harness = hostedVoiceHarness();
    const result = await harness.sessions.start({ sessionId: harness.chat.session.id, sdp: "offer\r\n" });
    try {
      harness.sessions.handleNotification(harness.chat, "thread/realtime/transcript/done", {
        role: "user",
        text: utterance,
      });
      // The voice is given a moment to say goodbye before the call closes.
      await vi.advanceTimersByTimeAsync(4_000);
      const state = harness.sessions.getState({ sessionId: harness.chat.session.id, token: result.token });
      expect(state.status).toBe(shouldEnd ? "ended" : "live");
    } finally {
      await stopHostedVoiceHarness(harness, result.token);
    }
  });

  it("keeps the call open when the user says the farewell and then keeps talking", async () => {
    vi.useFakeTimers();
    const harness = hostedVoiceHarness();
    const result = await harness.sessions.start({ sessionId: harness.chat.session.id, sdp: "offer\r\n" });
    try {
      // A transcriber splits one utterance into segments, so "That's it" is a
      // farewell only if nothing follows it.
      harness.sessions.handleNotification(harness.chat, "thread/realtime/transcript/done", {
        role: "user",
        text: "that's all",
      });
      harness.sessions.handleNotification(harness.chat, "thread/realtime/transcript/done", {
        role: "user",
        text: "wait, one more thing",
      });

      await vi.advanceTimersByTimeAsync(4_000);
      expect(harness.sessions.getState({ sessionId: harness.chat.session.id, token: result.token }).status).toBe("live");
    } finally {
      await stopHostedVoiceHarness(harness, result.token);
    }
  });

  it("counts a user's words in a native call even when they arrive as the flat transcript", async () => {
    // Both transports are client-managed now, so which shape carries the user's
    // words must not decide whether they get the floor.
    const harness = nativeVoiceHarness();
    const result = await harness.sessions.start({ sessionId: "chat-1", sdp: "offer\r\n" });
    const calls = harness.runtimeRequest.mock.calls as unknown as Array<[string, { text?: string }?]>;
    const spoken = () => calls
      .filter(([method]) => method === "thread/realtime/appendSpeech")
      .map(([, params]) => String(params?.text ?? ""));
    try {
      harness.sessions.handleNotification(harness.chat, "thread/realtime/itemAdded", {
        item: { type: "handoff_request", input_transcript: "spoken request" },
      });
      harness.sessions.handleNotification(harness.chat, "thread/realtime/transcript/done", {
        role: "user",
        text: "hold on a second",
      });

      harness.sessions.observeChatEvent(harness.chat, { type: "text", text: "The tests all passed. " } as never);
      expect(spoken()).toEqual([]);
    } finally {
      await harness.sessions.stop({ sessionId: "chat-1", token: result.token });
    }
  });

  it("keeps an explicit request to end when the user trails off afterwards", async () => {
    vi.useFakeTimers();
    const harness = hostedVoiceHarness();
    const result = await harness.sessions.start({ sessionId: harness.chat.session.id, sdp: "offer\r\n" });
    try {
      // "end the call" is what they meant; a trailing "okay" in the next
      // segment does not retract it, where a trailing word after a bare
      // farewell does.
      for (const text of ["can you end the call", "okay"]) {
        harness.sessions.handleNotification(harness.chat, "thread/realtime/transcript/done", { role: "user", text });
      }
      await vi.advanceTimersByTimeAsync(4_000);
      expect(harness.sessions.getState({ sessionId: harness.chat.session.id, token: result.token }).status).toBe("ended");
    } finally {
      await stopHostedVoiceHarness(harness, result.token);
    }
  });

  it("lets a later explicit request outrank an earlier farewell", async () => {
    vi.useFakeTimers();
    const harness = hostedVoiceHarness();
    const result = await harness.sessions.start({ sessionId: harness.chat.session.id, sdp: "offer\r\n" });
    try {
      // A "bye" that is then said plainly is no longer a farewell that the next
      // stray word can call off.
      for (const text of ["that's all for now", "can you end the call", "actually hold on"]) {
        harness.sessions.handleNotification(harness.chat, "thread/realtime/transcript/done", { role: "user", text });
      }
      await vi.advanceTimersByTimeAsync(4_000);
      expect(harness.sessions.getState({ sessionId: harness.chat.session.id, token: result.token }).status).toBe("ended");
    } finally {
      await stopHostedVoiceHarness(harness, result.token);
    }
  });

  it("lets a handed-off farewell be called off like a spoken one", async () => {
    vi.useFakeTimers();
    const harness = hostedVoiceHarness();
    const result = await harness.sessions.start({ sessionId: harness.chat.session.id, sdp: "offer\r\n" });
    try {
      // The model hands a farewell over instead of saying goodbye itself, and
      // it never reaches the agent. How it was asked has to survive that path:
      // armed as a plain end, the "wait" below could not call it off and the
      // call would hang up on someone still talking.
      harness.sessions.handleNotification(harness.chat, "thread/realtime/itemAdded", {
        item: { type: "handoff_request", input_transcript: "bye" },
      });
      expect(harness.sendMessage).not.toHaveBeenCalled();

      harness.sessions.handleNotification(harness.chat, "thread/realtime/transcript/done", {
        role: "user",
        text: "wait, one more thing",
      });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(harness.sessions.getState({ sessionId: harness.chat.session.id, token: result.token }).status).toBe("live");
    } finally {
      await stopHostedVoiceHarness(harness, result.token);
    }
  });

  it("leaves the readable transcript in detail and the card's numbers beside it", async () => {
    vi.useFakeTimers();
    const harness = hostedVoiceHarness();
    const result = await harness.sessions.start({ sessionId: harness.chat.session.id, sdp: "offer\r\n" });
    try {
      for (const [role, text] of [["user", "hello there"], ["assistant", "Hey! What's up?"], ["user", "can you end the call"]]) {
        harness.sessions.handleNotification(harness.chat, "thread/realtime/transcript/done", { role, text });
      }
      await vi.advanceTimersByTimeAsync(4_000);

      const notice = harness.emitChatEvent.mock.calls
        .map(([, event]) => event as { type?: string; detail?: unknown; voiceSession?: Record<string, unknown> })
        .find((event) => event.type === "system_notice");
      // `detail` is what a surface without the card prints — iOS pretty-prints an
      // object there as raw JSON — so it keeps the transcript as text.
      expect(typeof notice?.detail).toBe("string");
      expect(String(notice?.detail)).toContain("You: hello there");
      expect(notice?.voiceSession).toMatchObject({ endedByVoice: true, requests: 2 });
    } finally {
      await stopHostedVoiceHarness(harness, result.token);
    }
  });

  it("never sends a request to end the call on to the agent", async () => {
    vi.useFakeTimers();
    const harness = hostedVoiceHarness();
    const result = await harness.sessions.start({ sessionId: harness.chat.session.id, sdp: "offer\r\n" });
    try {
      harness.sessions.handleNotification(harness.chat, "thread/realtime/itemAdded", {
        item: { type: "handoff_request", input_transcript: "Can you end this call" },
      });

      // The agent cannot end a call it has no control over, so a turn asking it
      // to is a turn spent explaining that back to the user.
      expect(harness.sendMessage).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(4_000);
      expect(harness.sessions.getState({ sessionId: harness.chat.session.id, token: result.token }).status).toBe("ended");
    } finally {
      await stopHostedVoiceHarness(harness, result.token);
    }
  });

  it("writes account voice settings and omits realtime start voice on Codex 0.174+", async () => {
    const harness = nativeVoiceHarness({ serverVersion: { major: 0, minor: 177, patch: 1 } });
    const result = await harness.sessions.start({
      sessionId: "chat-1",
      sdp: "offer\r\n",
      preferences: { ...DEFAULT_CODEX_VOICE_PREFERENCES, voice: "juniper" },
    });
    try {
      const writeCall = harness.runtimeRequest.mock.calls.find(([method]) => method === "account/voiceSettings/write");
      const startCall = harness.runtimeRequest.mock.calls.find(([method]) => method === "thread/realtime/start");
      expect(writeCall?.[1]).toEqual({ voice: "juniper" });
      expect(startCall?.[1]).not.toHaveProperty("voice");
    } finally {
      await harness.sessions.stop({ sessionId: "chat-1", token: result.token });
    }
  });

  it("still starts the call if account/voiceSettings/write fails on Codex 0.174+", async () => {
    const harness = nativeVoiceHarness({
      serverVersion: { major: 0, minor: 177, patch: 1 },
      failVoiceSettingsWrite: true,
    });
    const result = await harness.sessions.start({
      sessionId: "chat-1",
      sdp: "offer\r\n",
      preferences: { ...DEFAULT_CODEX_VOICE_PREFERENCES, voice: "maple" },
    });
    try {
      expect(result.sdp).toBe("remote-answer\r\n");
      const startCall = harness.runtimeRequest.mock.calls.find(([method]) => method === "thread/realtime/start");
      expect(startCall?.[1]).not.toHaveProperty("voice");
    } finally {
      await harness.sessions.stop({ sessionId: "chat-1", token: result.token });
    }
  });

  it("passes legacy voice on thread/realtime/start for Codex older than 0.174", async () => {
    const harness = nativeVoiceHarness({ serverVersion: { major: 0, minor: 172, patch: 0 } });
    const result = await harness.sessions.start({
      sessionId: "chat-1",
      sdp: "offer\r\n",
      preferences: { ...DEFAULT_CODEX_VOICE_PREFERENCES, voice: "ember" },
    });
    try {
      expect(harness.runtimeRequest.mock.calls.some(([method]) => method === "account/voiceSettings/write")).toBe(false);
      const startCall = harness.runtimeRequest.mock.calls.find(([method]) => method === "thread/realtime/start");
      expect((startCall?.[1] as { voice?: unknown } | undefined)?.voice).toBe("ember");
    } finally {
      await harness.sessions.stop({ sessionId: "chat-1", token: result.token });
    }
  });

  it("invalidates CUA actions on speech-start/stop/correction, dedupes handoffs, supersedes on replacement corrections, injects glossary/apps, and preserves action errors", async () => {
    const invalidations: Array<{ sessionId: string; reason: string }> = [];
    const harness = hostedVoiceHarness({
      chatIsRunning: true,
      onVoiceInvalidation: (sessionId, reason) => invalidations.push({ sessionId, reason }),
      getRunningApps: () => ["Safari", "Notes", "Slack"],
      voiceGlossaryTerms: () => ["DAEX", "worktree"],
    });
    const { chat, sessions, hostProcess, sendMessage, interrupt } = harness;
    const { token } = await sessions.start({ sessionId: chat.session.id, sdp: "offer" });
    try {
      // Initial developer item includes running apps, glossary terms, and point/draw/act guidance.
      const startParams = hostProcess.requests.find((r) => r.method === "thread/realtime/start")?.params as { initialItems?: Array<{ text: string }> } | undefined;
      const devText = startParams?.initialItems?.[0]?.text ?? "";
      expect(devText).toContain("Open apps on this computer: Safari, Notes, Slack");
      expect(devText).toContain("Vocabulary / proper nouns: DAEX, worktree");
      expect(devText).toMatch(/ring or arrow.*strokes.*click, type/i);

      // Speech start triggers invalidation once per user caption segment.
      sessions.handleNotification(chat, "thread/realtime/transcript/delta", { role: "user", delta: "Open " });
      sessions.handleNotification(chat, "thread/realtime/transcript/delta", { role: "user", delta: "Chrome" });
      expect(invalidations).toEqual([{ sessionId: chat.session.id, reason: "speech_start" }]);

      // Normalized handoff deduplication drops identical duplicates within 2.5s.
      sessions.handleNotification(chat, "thread/realtime/itemAdded", { item: { type: "handoff_request", input_transcript: "Open Chrome!" } });
      sessions.handleNotification(chat, "thread/realtime/itemAdded", { item: { type: "handoff_request", input_transcript: "open chrome" } });
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));

      // Replacement correction invalidates, interrupts in-flight turn, and dispatches superseding request.
      sessions.handleNotification(chat, "thread/realtime/itemAdded", { item: { type: "handoff_request", input_transcript: "No, I meant Safari" } });
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
      expect(interrupt).toHaveBeenCalledTimes(1);
      expect(invalidations.map((e) => e.reason)).toContain("correction");

      // Failed screen-control command preserves its error detail in voice context instead of stripping it.
      sessions.observeChatEvent(chat, {
        type: "command",
        command: "daex screen-control open https://example.com",
        itemId: "cmd-err",
        cwd: "",
        output: "copilot_invalid: Use `daex browser open https://example.com` for websites.",
        status: "failed",
        exitCode: 1,
      });
      const devNotes = hostProcess.requests
        .filter((r) => r.method === "thread/realtime/appendText")
        .map((r) => String(r.params?.text ?? ""));
      expect(devNotes.some((line) => line.includes("daex browser open https://example.com"))).toBe(true);
    } finally {
      await stopHostedVoiceHarness(harness, token);
    }
  });

  it("classifies post-ack SDP answer timeout as expected network error while preserving PostHog failure tracking and phase logging", async () => {
    vi.useFakeTimers();
    const harness = nativeVoiceHarness({ answerOnStart: false });
    const startPromise = harness.sessions.start({ sessionId: "chat-1", sdp: "offer\r\n" });
    const caught = startPromise.then(
      () => null,
      (error: unknown) => error,
    );
    await harness.startRequestSeen;
    // Allow thread/realtime/start to resolve (startAcked = true), then expire ANSWER_TIMEOUT_MS (30s).
    await vi.advanceTimersByTimeAsync(31_000);
    const error = await caught;
    expect(error).toBeInstanceOf(Error);
    expect(expectedErrorKind(error)).toBe("network");
    expect(harness.logger.warn).toHaveBeenCalledWith(
      "agent_chat.codex_realtime_start_failed",
      expect.objectContaining({
        phase: "awaiting_sdp_answer",
        startAcked: true,
        answerTimedOut: true,
      }),
    );
    expect(harness.analytics.captureInternal).toHaveBeenCalledWith(expect.objectContaining({
      event: "ade_feature_used",
      properties: expect.objectContaining({
        action: "voice_conversation_started",
        outcome: "failed",
      }),
    }));

    // Pre-ack thread/realtime/start failure stays unexpected (not marked expected network error).
    const preAckHarness = nativeVoiceHarness({ failRealtimeStart: true });
    const preAckError = await preAckHarness.sessions.start({ sessionId: "chat-1", sdp: "offer\r\n" }).then(
      () => null,
      (err: unknown) => err,
    );
    expect(preAckError).toBeInstanceOf(Error);
    expect(expectedErrorKind(preAckError)).toBeNull();
    expect(preAckHarness.logger.warn).toHaveBeenCalledWith(
      "agent_chat.codex_realtime_start_failed",
      expect.objectContaining({
        phase: "start_request",
        startAcked: false,
        answerTimedOut: false,
      }),
    );
  });
});
