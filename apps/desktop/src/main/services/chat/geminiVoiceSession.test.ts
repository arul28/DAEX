import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "../logging/logger";
import { createGeminiVoiceSessions, type GeminiVoiceChat } from "./geminiVoiceSession";
import { createVoiceLiveTraceStore } from "./voiceLiveTrace";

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

function createHarness(options: { running?: boolean; worktreePath?: string } = {}) {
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
  const steer = vi.fn(async () => ({ ok: true }));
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
    readOtherChat: vi.fn(async () => ({ messages: [] })),
    messageOtherChat: vi.fn(async () => {}),
    getLiveTrace: (id) => trace.snapshot(id),
    getActionServices: () => ({}),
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

    // Completing the followed turn clears followingCallTurn so the idle timer resumes.
    h.setRunning(false);
    h.sessions.observeChatEvent(h.chat, { type: "done", turnId: "turn-1", status: "completed" });
    const afterDone = h.sessions.syncState({
      sessionId: h.chat.session.id,
      token: started.token,
    });
    expect(afterDone.followingCallTurn).toBe(false);

    // Ending the call records lookups/handoffs/endReason in one VoiceSessionCard notice.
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
        { role: "user", text: "Fix the failing auth test" },
        { role: "assistant", text: "Sent that to Claude." },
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
    expect(notice?.voiceSession?.handoffs).toBe(1);
    expect(notice?.voiceSession?.lookups?.map((l) => l.tool)).toEqual(["inspect_active_turn"]);
    expect(notice?.voiceSession?.transcript).toHaveLength(2);
  });

  it("refuses secret files and worktree escapes in repo_read while scrubbing secrets from live trace", async () => {
    const h = createHarness();
    fs.writeFileSync(path.join(h.worktreePath, ".env"), "GEMINI_API_KEY=AIzaSySecretKey12345678901234567890\n");
    fs.writeFileSync(path.join(h.worktreePath, "server.pem"), "-----BEGIN PRIVATE KEY-----\n");
    fs.writeFileSync(path.join(h.worktreePath, "notes.txt"), "hello voice\n");

    const started = await h.sessions.start({ sessionId: h.chat.session.id });

    // Refuse .env and .pem files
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

    // Refuse path traversal outside worktree
    const escapeRead = await h.sessions.executeTool({
      sessionId: h.chat.session.id,
      token: started.token,
      callId: "call-5",
      name: "repo_read",
      arguments: { op: "read_file", path: "../outside.txt" },
    });
    expect(escapeRead.ok).toBe(false);

    // Allow normal file inside worktree
    const okRead = await h.sessions.executeTool({
      sessionId: h.chat.session.id,
      token: started.token,
      callId: "call-6",
      name: "repo_read",
      arguments: { op: "read_file", path: "notes.txt" },
    });
    expect(okRead.ok).toBe(true);
    expect(JSON.stringify(okRead.result)).toContain("hello voice");

    // Live trace scrubs API tokens from command output
    h.trace.observe(h.chat.session.id, {
      type: "command",
      itemId: "cmd-1",
      command: "curl -H 'Authorization: Bearer sk-ant-api03-secretsecretsecret' https://example.test",
      cwd: h.worktreePath,
      status: "failed",
      exitCode: 1,
      output: "failed with key AIzaSySecretKey12345678901234567890",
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
    expect(serialized).not.toContain("sk-ant-api03");
    expect(serialized).not.toContain("AIzaSySecretKey");
    expect(serialized).toContain("[redacted]");

    await h.sessions.stop({ sessionId: h.chat.session.id, token: started.token, endReason: "user" });
  });
});
