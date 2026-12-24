import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "../logging/logger";
import { createGeminiVoiceSessions, type GeminiVoiceChat } from "./geminiVoiceSession";
import { createVoiceLiveTraceStore } from "./voiceLiveTrace";
import { VOICE_CALL_LIMIT_MS, VOICE_CALL_WARNING_MS } from "../../../shared/codexVoice";
import { formatThreadReviewBlock } from "../../../shared/threadComments";
import { scrubVoiceUserMessage } from "./voiceLiveTrace";

const tempDirs: string[] = [];

function makeTempWorktree(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-gemini-voice-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createHarness(options: {
  running?: boolean;
  worktreePath?: string;
  actionServices?: Record<string, Record<string, unknown>>;
  persistedHistory?: Array<{ role: "user" | "assistant"; text: string }>;
} = {}) {
  let running = options.running ?? false;
  const worktreePath = options.worktreePath ?? makeTempWorktree();
  const chat: GeminiVoiceChat = {
    session: { id: "chat-voice-1", provider: "claude", model: "claude-opus-4-7", laneId: "lane-1" },
    laneWorktreePath: worktreePath,
    recentConversationEntries: [{ role: "user", text: "Check the failing tests" }],
  };
  const emitted: unknown[] = [];
  const sendMessage = vi.fn(async () => {
    running = true;
    return { ok: true };
  });
  const steer = vi.fn(async (): Promise<{ ok: boolean; queued?: boolean; steerId?: string; reason?: string }> => ({ ok: true }));
  const interrupt = vi.fn(async () => {
    running = false;
    return { ok: true };
  });
  const trace = createVoiceLiveTraceStore();
  const logger: Logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as Logger;

  const sessions = createGeminiVoiceSessions<GeminiVoiceChat>({
    logger,
    projectRoot: worktreePath,
    ensureChat: () => chat,
    emitChatEvent: (_c, event) => emitted.push(event),
    sendMessage,
    steer,
    interrupt,
    chatIsRunning: () => running,
    chatSummary: () => ({ title: "Fix auth", laneName: "feat/auth", spawnKind: null }),
    renameChat: vi.fn(async () => {}),
    readOtherChat: vi.fn(async () => options.persistedHistory ?? []),
    messageOtherChat: vi.fn(async () => {}),
    getLiveTrace: (id) => trace.snapshot(id),
    getActionServices: () => options.actionServices ?? {},
  });

  return {
    chat,
    worktreePath,
    emitted,
    sendMessage,
    steer,
    interrupt,
    trace,
    sessions,
    setRunning: (next: boolean) => {
      running = next;
    },
  };
}

describe("DAEX Gemini Live 1 voice sessions", () => {
  it("tracks followingCallTurn strictly for turns started in this call and emits a summary card", async () => {
    // Opening a call on an already-busy chat MUST NOT pause the 30s idle timer.
    const h = createHarness({ running: true });
    const started = await h.sessions.start({ sessionId: h.chat.session.id });
    expect(started.token).toBeTruthy();

    const beforeHandoff = h.sessions.syncState({
      sessionId: h.chat.session.id,
      token: started.token,
    });
    expect(beforeHandoff.status).toBe("live");
    expect(beforeHandoff.working).toBe(true);
    expect(beforeHandoff.followingCallTurn).toBe(false);

    // Steering/sending work during the call activates followingCallTurn.
    const handoff = await h.sessions.executeTool({
      sessionId: h.chat.session.id,
      token: started.token,
      callId: "call-1",
      name: "send_to_chat",
      arguments: { prompt: "Fix the failing auth test" },
    });
    expect(handoff.ok).toBe(true);
    expect(h.steer).toHaveBeenCalledTimes(1);

    const duringTurn = h.sessions.syncState({
      sessionId: h.chat.session.id,
      token: started.token,
    });
    expect(duringTurn.followingCallTurn).toBe(true);

    // A second handoff that is refused or throws must preserve Turn A's follow & narration state.
    h.steer.mockResolvedValueOnce({ ok: false, reason: "busy" });
    const refusedHandoff = await h.sessions.executeTool({
      sessionId: h.chat.session.id,
      token: started.token,
      callId: "call-1b",
      name: "send_to_chat",
      arguments: { prompt: "Also refactor billing" },
    });
    expect(refusedHandoff.ok).toBe(false);
    expect(h.sessions.syncState({ sessionId: h.chat.session.id, token: started.token }).followingCallTurn).toBe(true);

    // A queued handoff that is cancelled before Turn A finishes must not arm narration for a phantom turn.
    h.steer.mockResolvedValueOnce({ ok: true, queued: true, steerId: "steer-cancelled-1" });
    const queuedThenCancelled = await h.sessions.executeTool({
      sessionId: h.chat.session.id,
      token: started.token,
      callId: "call-1c",
      name: "send_to_chat",
      arguments: { prompt: "Queue follow-up" },
    });
    expect(queuedThenCancelled.ok).toBe(true);
    h.sessions.observeChatEvent(h.chat, {
      type: "system_notice",
      noticeKind: "info",
      steerId: "steer-cancelled-1",
      message: "Queued message cancelled.",
    });

    // Completing the followed turn queues narration, retained until acked, and clears followingCallTurn.
    h.setRunning(false);
    h.sessions.observeChatEvent(h.chat, { type: "done", turnId: "turn-1", status: "completed" });
    const afterDone = h.sessions.syncState({
      sessionId: h.chat.session.id,
      token: started.token,
    });
    expect(afterDone.followingCallTurn).toBe(false);
    expect(afterDone.working).toBe(false);
    expect(afterDone.pendingInputs.length).toBeGreaterThan(0);
    // Unacked sync retains outbound inputs; acking highest seq drains them.
    const unackedRetry = h.sessions.syncState({
      sessionId: h.chat.session.id,
      token: started.token,
    });
    expect(unackedRetry.pendingInputs).toEqual(afterDone.pendingInputs);
    const highestSeq = afterDone.pendingInputs[afterDone.pendingInputs.length - 1]!.seq!;
    const afterAck = h.sessions.syncState({
      sessionId: h.chat.session.id,
      token: started.token,
      ackOutboundSeq: highestSeq,
      transcriptLines: [
        { seq: 1, role: "user", text: "Fix the failing auth test" },
        { seq: 2, role: "assistant", text: "Sent that to Claude." },
      ],
    });
    expect(afterAck.pendingInputs).toEqual([]);

    // Ending the call records lookups/handoffs/endReason in one VoiceSessionCard notice;
    // replaying already-acked transcript seqs stays idempotent while preserving genuine repeats.
    await h.sessions.executeTool({
      sessionId: h.chat.session.id,
      token: started.token,
      callId: "call-2",
      name: "inspect_active_turn",
      arguments: {},
    });
    await h.sessions.stop({
      sessionId: h.chat.session.id,
      token: started.token,
      endReason: "idle_timeout",
      transcriptLines: [
        { seq: 1, role: "user", text: "Fix the failing auth test" },
        { seq: 2, role: "assistant", text: "Sent that to Claude." },
        { seq: 3, role: "user", text: "Fix the failing auth test" },
      ],
    });

    const notice = h.emitted.find((e) => (e as { status?: string }).status === "voice_session") as {
      message: string;
      voiceSession?: {
        engine?: string;
        endReason?: string;
        handoffs: number;
        lookups?: Array<{ tool: string }>;
        transcript: Array<{ role: string; text: string }>;
      };
    } | undefined;
    expect(notice).toBeDefined();
    expect(notice?.voiceSession?.engine).toBe("daex");
    expect(notice?.voiceSession?.endReason).toBe("idle_timeout");
    expect(notice?.voiceSession?.handoffs).toBe(2);
    expect(notice?.voiceSession?.lookups?.map((l) => l.tool)).toEqual(["inspect_active_turn"]);
    expect(notice?.voiceSession?.transcript).toHaveLength(3);
  });

  it("refuses secret files and worktree escapes in repo_read while scrubbing secrets from live trace", async () => {
    const h = createHarness();
    fs.writeFileSync(path.join(h.worktreePath, ".env"), "GEMINI_API_KEY=AIzaSySecretKey12345678901234567890\n");
    fs.writeFileSync(path.join(h.worktreePath, "server.pem"), "-----BEGIN PRIVATE KEY-----\n");
    fs.mkdirSync(path.join(h.worktreePath, ".git"), { recursive: true });
    fs.writeFileSync(path.join(h.worktreePath, ".git", "config"), "[remote \"origin\"]\n  url = https://user:secret@example.test/repo.git\n");
    fs.writeFileSync(path.join(h.worktreePath, "notes.txt"), "line one\nline two\n");
    const outsideDir = makeTempWorktree();
    const outsideFile = path.join(outsideDir, "outside-secret.txt");
    fs.writeFileSync(outsideFile, "top secret outside worktree\n");
    const isWin = process.platform === "win32";
    const escapeLinkName = isWin ? "escape-link" : "escape-link.txt";
    fs.symlinkSync(isWin ? outsideDir : outsideFile, path.join(h.worktreePath, escapeLinkName), isWin ? "junction" : "file");
    const escapeReadTarget = isWin ? `${escapeLinkName}/outside-secret.txt` : escapeLinkName;

    const started = await h.sessions.start({ sessionId: h.chat.session.id });

    // Refuse .env, .pem, .git/config, .daex/secrets, local.secret.yaml, and symlinks pointing outside the worktree.
    fs.mkdirSync(path.join(h.worktreePath, ".daex", "secrets"), { recursive: true });
    fs.writeFileSync(path.join(h.worktreePath, ".daex", "local.secret.yaml"), "webhook: top-secret-yaml\n");
    fs.writeFileSync(path.join(h.worktreePath, ".daex", "secrets", "api.txt"), "top-secret-file\n");

    const daexSecretYaml = await h.sessions.executeTool({
      sessionId: h.chat.session.id,
      token: started.token,
      callId: "call-3-yaml",
      name: "repo_read",
      arguments: { op: "read_file", path: ".daex/local.secret.yaml" },
    });
    expect(daexSecretYaml.ok).toBe(false);
    expect(JSON.stringify(daexSecretYaml)).not.toContain("top-secret-yaml");

    const daexSecretsDir = await h.sessions.executeTool({
      sessionId: h.chat.session.id,
      token: started.token,
      callId: "call-3-dir",
      name: "repo_read",
      arguments: { op: "read_file", path: ".daex/secrets/api.txt" },
    });
    expect(daexSecretsDir.ok).toBe(false);

    const daexList = await h.sessions.executeTool({
      sessionId: h.chat.session.id,
      token: started.token,
      callId: "call-3-list",
      name: "repo_read",
      arguments: { op: "list_files", path: ".daex" },
    });
    expect(daexList.ok).toBe(true);
    const daexEntries = (daexList.result as { entries?: string[] }).entries ?? [];
    expect(daexEntries).not.toContain("local.secret.yaml");
    expect(daexEntries).not.toContain("secrets/");

    const envRead = await h.sessions.executeTool({
      sessionId: h.chat.session.id,
      token: started.token,
      callId: "call-3",
      name: "repo_read",
      arguments: { op: "read_file", path: ".env" },
    });
    expect(envRead.ok).toBe(false);
    expect(JSON.stringify(envRead)).not.toContain("AIzaSySecretKey");

    const pemRead = await h.sessions.executeTool({
      sessionId: h.chat.session.id,
      token: started.token,
      callId: "call-4",
      name: "repo_read",
      arguments: { op: "read_file", path: "server.pem" },
    });
    expect(pemRead.ok).toBe(false);

    const gitConfigRead = await h.sessions.executeTool({
      sessionId: h.chat.session.id,
      token: started.token,
      callId: "call-4b",
      name: "repo_read",
      arguments: { op: "read_file", path: ".git/config" },
    });
    expect(gitConfigRead.ok).toBe(false);

    const symlinkRead = await h.sessions.executeTool({
      sessionId: h.chat.session.id,
      token: started.token,
      callId: "call-4c",
      name: "repo_read",
      arguments: { op: "read_file", path: escapeReadTarget },
    });
    expect(symlinkRead.ok).toBe(false);
    expect(JSON.stringify(symlinkRead)).not.toContain("top secret outside");

    // Refuse path traversal outside worktree for both read_file and list_files.
    const escapeRead = await h.sessions.executeTool({
      sessionId: h.chat.session.id,
      token: started.token,
      callId: "call-5",
      name: "repo_read",
      arguments: { op: "read_file", path: "../outside.txt" },
    });
    expect(escapeRead.ok).toBe(false);

    const escapeList = await h.sessions.executeTool({
      sessionId: h.chat.session.id,
      token: started.token,
      callId: "call-5b",
      name: "repo_read",
      arguments: { op: "list_files", path: ".." },
    });
    expect(escapeList.ok).toBe(false);

    // Allow normal file inside worktree while preserving line structure.
    const okRead = await h.sessions.executeTool({
      sessionId: h.chat.session.id,
      token: started.token,
      callId: "call-6",
      name: "repo_read",
      arguments: { op: "read_file", path: "notes.txt" },
    });
    expect(okRead.ok).toBe(true);
    expect((okRead.result as { content?: string }).content).toBe("line one\nline two\n");

    // Live trace scrubs API tokens and quoted ENV assignments, and clears stale turn state on new turn start.
    h.trace.observe(h.chat.session.id, {
      type: "command",
      itemId: "cmd-1",
      command: "API_KEY=\"quoted-secret-value\" curl -H 'Authorization: Bearer sk-ant-api03-secretsecretsecret' https://example.test",
      cwd: h.worktreePath,
      status: "failed",
      exitCode: 1,
      output: "failed with key AIzaSySecretKey12345678901234567890",
    });
    h.trace.observe(h.chat.session.id, {
      type: "file_change",
      itemId: "fc-1",
      path: "notes.txt",
      diff: "+line",
      kind: "modify",
    });
    const inspected = await h.sessions.executeTool({
      sessionId: h.chat.session.id,
      token: started.token,
      callId: "call-7",
      name: "inspect_active_turn",
      arguments: {},
    });
    expect(inspected.ok).toBe(true);
    const serialized = JSON.stringify(inspected.result);
    expect(serialized).not.toContain("quoted-secret-value");
    expect(serialized).not.toContain("sk-ant-api03");
    expect(serialized).not.toContain("AIzaSySecretKey");
    expect(serialized).toContain("[redacted]");
    expect((inspected.result as { editedFiles?: string[] }).editedFiles).toEqual(["notes.txt"]);

    // Starting a new turn resets editedFiles/lastCommand/lastError so old state isn't reported as current.
    h.trace.observe(h.chat.session.id, { type: "status", turnStatus: "started" });
    const inspectedNextTurn = await h.sessions.executeTool({
      sessionId: h.chat.session.id,
      token: started.token,
      callId: "call-8",
      name: "inspect_active_turn",
      arguments: {},
    });
    expect(inspectedNextTurn.ok).toBe(true);
    expect((inspectedNextTurn.result as { editedFiles?: string[] }).editedFiles).toEqual([]);
    expect((inspectedNextTurn.result as { lastCommand?: unknown }).lastCommand).toBeNull();

    await h.sessions.stop({ sessionId: h.chat.session.id, token: started.token, endReason: "user" });

    // A chat rooted at os.homedir() must never expose ~/ to repo_read.
    const homeChat = createHarness({ worktreePath: os.homedir() });
    const homeStarted = await homeChat.sessions.start({ sessionId: homeChat.chat.session.id });
    const homeRead = await homeChat.sessions.executeTool({
      sessionId: homeChat.chat.session.id,
      token: homeStarted.token,
      callId: "call-home",
      name: "repo_read",
      arguments: { op: "list_files" },
    });
    expect(homeRead.ok).toBe(false);
    await homeChat.sessions.stop({ sessionId: homeChat.chat.session.id, token: homeStarted.token, endReason: "user" });
  });

  it("relays mid-call written thread messages/replies with dedupe, edits, scrubbing, attribution, and surface gating", async () => {
    const browserObserve = vi.fn(async () => ({ ok: false, error: "No browser tab open" }));
    const androidScreenshot = vi.fn(async () => ({ path: "" }));
    const androidGetStatus = vi.fn(async () => ({ lane: { state: "off" } }));
    const iosGetStatus = vi.fn(async () => ({ activeSession: null, deviceSession: null, stream: null, laneDevice: null }));
    const iosScreenshot = vi.fn(async () => ({ filePath: "", width: null, height: null }));
    const h = createHarness({
      running: true,
      persistedHistory: [{ role: "user", text: "Prior token AIzaSySecretKey12345678901234567890" }],
      actionServices: {
        built_in_browser: { observe: browserObserve },
        ios_simulator: { getStatus: iosGetStatus, screenshot: iosScreenshot },
        android_emulator: { getStatus: androidGetStatus, screenshot: androidScreenshot },
      },
    });
    const started = await h.sessions.start({ sessionId: h.chat.session.id });
    // Prior thread messages injected into systemInstruction and returned by read_this_chat must be scrubbed.
    expect(started.systemInstruction).not.toContain("AIzaSySecretKey");
    const historyRead = await h.sessions.executeTool({
      sessionId: h.chat.session.id,
      token: started.token,
      callId: "hist-1",
      name: "workspace_read",
      arguments: { op: "read_this_chat" },
    });
    expect(historyRead.ok).toBe(true);
    expect(JSON.stringify(historyRead.result)).not.toContain("AIzaSySecretKey");

    // Auto look must skip erroring browser and inactive lane emulator/simulator without calling screenshot.
    const autoLook = await h.sessions.executeTool({
      sessionId: h.chat.session.id,
      token: started.token,
      callId: "look-1",
      name: "look_at_surface",
      arguments: { surface: "auto" },
    });
    expect(autoLook.ok).toBe(false);
    expect(browserObserve).toHaveBeenCalledTimes(1);
    expect(androidGetStatus).toHaveBeenCalledTimes(1);
    expect(androidScreenshot).not.toHaveBeenCalled();
    expect(iosScreenshot).not.toHaveBeenCalled();

    // Even when explicitly targeting a device surface, a frameless capture must fail instead of returning ok:true "captured".
    const explicitLook = await h.sessions.executeTool({
      sessionId: h.chat.session.id,
      token: started.token,
      callId: "look-2",
      name: "look_at_surface",
      arguments: { surface: "android" },
    });
    expect(explicitLook.ok).toBe(false);
    expect(androidScreenshot).toHaveBeenCalledTimes(1);

    // A live watch whose device closed takes no picture of it, and none of another preview.
    const browserLooks = browserObserve.mock.calls.length;
    const closedWatch = await h.sessions.executeTool({
      sessionId: h.chat.session.id,
      token: started.token,
      callId: "look-3",
      name: "look_at_surface",
      arguments: { surface: "android", liveWatchTick: true },
    });
    expect(closedWatch).toMatchObject({ ok: false, lookup: { detail: "not open" } });
    expect(androidScreenshot).toHaveBeenCalledTimes(1);
    expect(browserObserve).toHaveBeenCalledTimes(browserLooks);

    // Mid-call steer -> delivered transition dedupes across steerId + messageId,
    // edits with the same steerId relay updates, failed/unprocessed are skipped,
    // guest messages are labeled untrusted, and voice-originated handoffs are not echoed.
    h.sessions.observeChatEvent(h.chat, {
      type: "user_message",
      text: "can you delete this lane? key=AIzaSySecretKey12345678901234567890",
      steerId: "steer-typed-1",
      deliveryState: "queued",
    });
    h.sessions.observeChatEvent(h.chat, {
      type: "user_message",
      text: "can you delete this lane? key=AIzaSySecretKey12345678901234567890",
      steerId: "steer-typed-1",
      messageId: "msg-typed-1",
      deliveryState: "delivered",
    });
    h.sessions.observeChatEvent(h.chat, {
      type: "user_message",
      text: "actually archive this lane instead",
      steerId: "steer-typed-1",
      deliveryState: "queued",
    });
    h.sessions.observeChatEvent(h.chat, {
      type: "user_message",
      text: "failed send should be ignored",
      steerId: "steer-failed-1",
      deliveryState: "failed",
    });
    h.sessions.observeChatEvent(h.chat, {
      type: "user_message",
      text: "guest message text",
      messageId: "msg-guest-1",
      metadata: { author: { kind: "guest", userId: "u2", name: "Guest" } },
    });
    h.sessions.observeChatEvent(h.chat, {
      type: "user_message",
      text: "echoed from voice",
      messageId: "msg-voice-1",
      metadata: { voiceInput: { realtimeSessionId: started.token } },
    });

    // Queuing a voice send_to_chat (`waitForNextTurn: true`) while an unfollowed turn is running
    // must NOT drop the unfollowed turn's final answer; commentary is superseded by final_answer.
    h.sessions.observeChatEvent(h.chat, { type: "status", turnStatus: "started" });
    h.sessions.observeChatEvent(h.chat, {
      type: "text",
      itemId: "item-commentary",
      phase: "commentary",
      text: "Checking lane state... ".repeat(40),
    });
    h.steer.mockResolvedValueOnce({ ok: true, queued: true, steerId: "voice-q-1" });
    await h.sessions.executeTool({
      sessionId: h.chat.session.id,
      token: started.token,
      callId: "voice-queue-1",
      name: "send_to_chat",
      arguments: { prompt: "Follow up after this" },
    });
    h.sessions.observeChatEvent(h.chat, {
      type: "text",
      itemId: "item-final",
      phase: "final_answer",
      text: "Yes, I can delete both this lane and chat.",
    });
    h.sessions.observeChatEvent(h.chat, { type: "done", turnId: "turn-typed-1", status: "completed" });

    const synced = h.sessions.syncState({ sessionId: h.chat.session.id, token: started.token });
    const silentTexts = synced.pendingInputs.filter((p) => p.mode === "silent").map((p) => p.text);
    const userRelays = silentTexts.filter((t) => t.includes("Latest written user message"));
    expect(userRelays).toHaveLength(1);
    expect(userRelays[0]).toContain("can you delete this lane?");
    expect(userRelays[0]).not.toContain("AIzaSySecretKey");
    expect(silentTexts.some((t) => t.includes("User edited a written message") && t.includes("archive this lane"))).toBe(true);
    expect(silentTexts.some((t) => t.includes("failed send should be ignored"))).toBe(false);
    expect(silentTexts.some((t) => t.includes("guest on this shared lane") && t.includes("guest message text"))).toBe(true);
    expect(silentTexts.some((t) => t.includes("echoed from voice"))).toBe(false);
    expect(silentTexts.some((t) => t.includes("Latest written reply") && t.includes("delete both this lane and chat"))).toBe(true);

    await h.sessions.stop({ sessionId: h.chat.session.id, token: started.token, endReason: "user" });
  });

  it("warns a minute before the call's limit, past a backlog of updates, then ends it as a normal call", async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sessionId = h.chat.session.id;
      const { token, limitMs } = await h.sessions.start({ sessionId });
      expect(limitMs).toBe(VOICE_CALL_LIMIT_MS);
      const sync = () => h.sessions.syncState({ sessionId, token });
      const advance = async (ms: number) => {
        for (let left = ms; left > 0; left -= 10_000) {
          await vi.advanceTimersByTimeAsync(Math.min(left, 10_000));
          sync();
        }
      };
      const warnings = () => sync().pendingInputs.filter((item) => item.mode === "queue" && item.text.includes("ends in one minute"));

      // Connecting does not count: the clock starts with the first sync.
      await vi.advanceTimersByTimeAsync(30_000);
      sync();
      await advance(VOICE_CALL_WARNING_MS - 1_000);
      expect(warnings()).toEqual([]);
      await advance(1_000);
      for (let i = 0; i < 40; i += 1) {
        h.sessions.observeChatEvent(h.chat, { type: "subagent_started", taskId: `t${i}`, description: `Task ${i}` });
      }
      expect(warnings()).toHaveLength(1);

      await advance(VOICE_CALL_LIMIT_MS - VOICE_CALL_WARNING_MS);
      expect(sync()).toMatchObject({ status: "ended", endCause: "ceiling_timeout", error: null });
      expect(h.emitted.at(-1)).toMatchObject({
        noticeKind: "info",
        voiceSession: { endReason: "ceiling_timeout", error: null, durationMs: VOICE_CALL_LIMIT_MS },
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

// This text leaves the machine for the voice provider.
describe("scrubVoiceUserMessage", () => {
  const review = (quote: string): string => formatThreadReviewBlock([{
    messageExcerpt: "Here is the config",
    anchor: { kind: "text", quote, prefix: "", suffix: "" },
    body: "rotate this",
  }])!;

  it("keeps a call through a slow lookup, and tells each ended call its own cause", async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sessionId = h.chat.session.id;
      const first = await h.sessions.start({ sessionId });
      h.sessions.syncState({ sessionId, token: first.token });
      let accept: () => void = () => {};
      h.sendMessage.mockImplementationOnce(() => new Promise<{ ok: boolean }>((resolve) => { accept = () => resolve({ ok: true }); }));
      const slow = h.sessions.executeTool({
        sessionId, token: first.token, callId: "slow", name: "send_to_chat", arguments: { prompt: "Fix it" },
      });
      // A client that waits for the lookup sends no sync meanwhile.
      await vi.advanceTimersByTimeAsync(60_000);
      accept();
      await slow;
      expect(h.sessions.syncState({ sessionId, token: first.token }).status).toBe("live");

      const second = await h.sessions.start({ sessionId });
      expect(h.sessions.syncState({ sessionId, token: first.token })).toMatchObject({ status: "ended", endCause: "replaced", error: null });

      // The lines spoken around the goodbye arrive with the next sync, after the call's own end.
      await h.sessions.executeTool({ sessionId, token: second.token, callId: "end", name: "end_call", arguments: {} });
      let last = h.sessions.syncState({ sessionId, token: second.token });
      for (let i = 0; i < 20 && last.status === "live"; i += 1) {
        await vi.advanceTimersByTimeAsync(1_500);
        last = h.sessions.syncState({
          sessionId, token: second.token, transcriptLines: [{ role: "assistant", text: `line ${i}`, seq: i + 1 }],
        });
        if (last.status === "ended") expect(JSON.stringify(h.emitted.at(-1))).toContain(`line ${i}`);
      }
      expect(last).toMatchObject({ status: "ended", endCause: "voice" });
      expect(h.sessions.syncState({ sessionId, token: first.token }).endCause).toBe("replaced");
    } finally {
      vi.useRealTimers();
    }
  });

  it("redacts a secret that ends a comment and still sends the comment", () => {
    const sent = scrubVoiceUserMessage({ text: `${review("API_KEY=hunter2hunter2")}\n\nplease`, displayText: "please" }, 4_000);
    expect(sent).not.toContain("hunter2");
    expect(sent).toContain("<note>rotate this</note>");
    expect(sent.endsWith("please")).toBe(true);
  });

  it("redacts a quoted secret that the length limit cuts in two", () => {
    const text = `${review(`PASSWORD="${"correct horse ".repeat(20)}"`)}\n\nplease`;
    for (let max = 200; max < text.length; max += 7) {
      expect(scrubVoiceUserMessage({ text, displayText: "please" }, max)).not.toContain("correct horse");
    }
  });
});
