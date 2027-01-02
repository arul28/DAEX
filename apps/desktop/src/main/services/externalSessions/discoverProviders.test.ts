import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearOpenCodeBinaryCache } from "../opencode/openCodeBinaryManager";
import { repairImportedMessages } from "../chat/repairImportedMessages";
import { discoverAntigravitySessions } from "./discoverAntigravity";
import { discoverClaudeSessions } from "./discoverClaude";
import { discoverCodexSessions } from "./discoverCodex";
import { loadWholeExternalSessionHistory } from "./events";
import { discoverDroidSessions, droidProjectSlugForCwd, droidSessionAfterClears } from "./discoverDroid";
import { discoverOpenCodeSessions } from "./discoverOpenCode";
import { claudeProjectSlugForCwd, closeExternalSessionDb, openExternalSessionDb } from "./discoveryUtils";

type DatabaseSyncConstructor = new (dbPath: string) => DatabaseSyncType;
const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: DatabaseSyncConstructor };

let root: string;
let previousHome: string | undefined;
let previousPath: string | undefined;
let previousDisableBundledOpenCode: string | undefined;
let previousCodexHome: string | undefined;

function writeJsonl(filePath: string, rows: unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");
}

function touch(filePath: string, epochMs: number): void {
  const seconds = epochMs / 1000;
  fs.utimesSync(filePath, seconds, seconds);
}

function codexRolloutPath(homeDir: string, id: string, day = "08"): string {
  return path.join(homeDir, ".codex", "sessions", "2026", "07", day, `rollout-2026-07-${day}T10-00-00-${id}.jsonl`);
}

function writeCodexRollout(filePath: string, meta: Record<string, unknown>, rows: unknown[] = []): void {
  writeJsonl(filePath, [{ type: "session_meta", payload: { source: "cli", originator: "codex-tui", ...meta } }, ...rows]);
}

function codexUserRow(message: string): unknown {
  return { type: "event_msg", payload: { type: "user_message", message } };
}

type CodexThreadFixture = {
  id: string;
  rolloutPath: string;
  cwd: string;
  createdAtMs: number;
  updatedAtMs: number;
  source?: string;
  archived?: number;
  agentRole?: string | null;
  name?: string | null;
  title?: string;
  preview?: string;
  firstUserMessage?: string;
};

/** Mirrors the columns `discoverCodex` reads from a real `~/.codex/state_5.sqlite`. */
function writeCodexStateDb(
  homeDir: string,
  threads: CodexThreadFixture[],
  spawnEdges: Array<{ parent: string; child: string }> = [],
): void {
  const dbPath = path.join(homeDir, ".codex", "state_5.sqlite");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        rollout_path TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        source TEXT NOT NULL,
        cwd TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        archived INTEGER NOT NULL DEFAULT 0,
        agent_role TEXT,
        name TEXT,
        created_at_ms INTEGER,
        updated_at_ms INTEGER,
        preview TEXT NOT NULL DEFAULT '',
        first_user_message TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE thread_spawn_edges (
        parent_thread_id TEXT NOT NULL,
        child_thread_id TEXT NOT NULL PRIMARY KEY,
        status TEXT NOT NULL
      );
    `);
    const insertThread = db.prepare(`
      INSERT INTO threads (
        id, rollout_path, created_at, updated_at, source, cwd, title, archived,
        agent_role, name, created_at_ms, updated_at_ms, preview, first_user_message
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const thread of threads) {
      insertThread.run(
        thread.id,
        thread.rolloutPath,
        Math.floor(thread.createdAtMs / 1000),
        Math.floor(thread.updatedAtMs / 1000),
        thread.source ?? "cli",
        thread.cwd,
        thread.title ?? "",
        thread.archived ?? 0,
        thread.agentRole ?? null,
        thread.name ?? null,
        thread.createdAtMs,
        thread.updatedAtMs,
        thread.preview ?? "",
        thread.firstUserMessage ?? "",
      );
    }
    const insertEdge = db.prepare(
      "INSERT INTO thread_spawn_edges (parent_thread_id, child_thread_id, status) VALUES (?, ?, ?)",
    );
    for (const edge of spawnEdges) insertEdge.run(edge.parent, edge.child, "closed");
  } finally {
    db.close();
  }
}

const utf8 = (value: string) => new TextEncoder().encode(value);

/** One length-delimited protobuf field, as agy writes its step payloads. */
function agyField(number: number, ...parts: Uint8Array[]): Uint8Array {
  const varint = (value: number): number[] => (value < 128 ? [value] : [(value & 127) | 128, ...varint(value >>> 7)]);
  const body = Buffer.concat(parts);
  return Uint8Array.from([...varint((number << 3) | 2), ...varint(body.length), ...body]);
}

const agyUserStep = (text: string): [number, Uint8Array] => [14, agyField(19, agyField(2, utf8(text)))];

function writeAgyConversation(homeDir: string, cwd: string, id: string, meta: Uint8Array[], steps: Array<[number, Uint8Array]>): string {
  const file = path.join(homeDir, ".gemini", "antigravity-cli", "conversations", `${id}.db`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB); CREATE TABLE trajectory_metadata_blob(data BLOB); BEGIN");
    const insert = db.prepare("INSERT INTO steps VALUES (?, ?, 3, ?)");
    steps.forEach(([type, payload], idx) => insert.run(idx, type, payload));
    db.prepare("INSERT INTO trajectory_metadata_blob VALUES (?)")
      .run(Buffer.concat([agyField(1, agyField(1, utf8(pathToFileURL(cwd).href))), ...meta]));
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  return file;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-external-discovery-"));
  previousHome = process.env.HOME;
  previousPath = process.env.PATH;
  previousDisableBundledOpenCode = process.env.ADE_DISABLE_BUNDLED_OPENCODE;
  previousCodexHome = process.env.CODEX_HOME;
});

afterEach(async () => {
  if (previousHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = previousHome;
  }
  if (previousPath === undefined) {
    delete process.env.PATH;
  } else {
    process.env.PATH = previousPath;
  }
  if (previousDisableBundledOpenCode === undefined) {
    delete process.env.ADE_DISABLE_BUNDLED_OPENCODE;
  } else {
    process.env.ADE_DISABLE_BUNDLED_OPENCODE = previousDisableBundledOpenCode;
  }
  if (previousCodexHome === undefined) {
    delete process.env.CODEX_HOME;
  } else {
    process.env.CODEX_HOME = previousCodexHome;
  }
  clearOpenCodeBinaryCache();
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("external session provider discovery", () => {
  it("discovers Claude sessions without exposing local command wrappers", async () => {
    const homeDir = path.join(root, "home");
    const cwd = path.join(root, "repo");
    fs.mkdirSync(cwd, { recursive: true });
    const id = "11111111-1111-4111-8111-111111111111";
    writeJsonl(path.join(homeDir, ".claude", "projects", claudeProjectSlugForCwd(cwd), `${id}.jsonl`), [
      { type: "mode", sessionId: id, cwd, entrypoint: "cli" },
      {
        type: "user",
        sessionId: id,
        cwd,
        timestamp: "2026-07-06T10:00:00.000Z",
        isMeta: true,
        message: { role: "user", content: [{ type: "text", text: "<local-command-caveat>Caveat: local commands are synthetic</local-command-caveat>" }] },
      },
      {
        type: "user",
        sessionId: id,
        cwd,
        isMeta: true,
        message: { role: "user", content: [{ type: "text", text: "<command-name>/model</command-name><command-args>opus</command-args>" }] },
      },
      {
        type: "user",
        sessionId: id,
        cwd,
        isMeta: true,
        message: { role: "user", content: [{ type: "text", text: "<local-command-stdout>Set model to opus</local-command-stdout>" }] },
      },
      {
        type: "user",
        sessionId: id,
        cwd,
        timestamp: "2026-07-06T10:01:00.000Z",
        message: { role: "user", content: [{ type: "text", text: "this is a test message" }] },
      },
      { type: "assistant", sessionId: id, cwd, message: { role: "assistant", content: "Understood." } },
      {
        type: "user",
        sessionId: id,
        cwd,
        timestamp: "2026-07-06T10:02:00.000Z",
        message: { role: "user", content: [{ type: "text", text: "this is a test message" }] },
      },
      { type: "ai-title", sessionId: id, aiTitle: "Test message" },
    ]);

    const sessions = await discoverClaudeSessions({ homeDir, limit: 10 });

    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      provider: "claude",
      id,
      cwd,
      title: "Test message",
      preview: "this is a test message",
      messages: [
        { role: "user", text: "/model", at: null },
        {
          role: "user",
          text: "this is a test message",
          at: Date.parse("2026-07-06T10:01:00.000Z"),
        },
        { role: "assistant", text: "Understood.", at: null },
        {
          role: "user",
          text: "this is a test message",
          at: Date.parse("2026-07-06T10:02:00.000Z"),
        },
      ],
      createdAt: Date.parse("2026-07-06T10:00:00.000Z"),
    });
    expect(sessions[0]?.messageCount).toBe(2);
  });

  it("limits Claude content reads to the newest stat candidates", async () => {
    const homeDir = path.join(root, "home");
    const cwd = path.join(root, "repo");
    fs.mkdirSync(cwd, { recursive: true });
    const newerId = "11111111-1111-4111-8111-111111111111";
    const olderId = "22222222-2222-4222-8222-222222222222";
    const projectDir = path.join(homeDir, ".claude", "projects", claudeProjectSlugForCwd(cwd));
    const newerPath = path.join(projectDir, `${newerId}.jsonl`);
    const olderPath = path.join(projectDir, `${olderId}.jsonl`);
    writeJsonl(newerPath, [
      { type: "message", sessionId: newerId, cwd, message: { role: "user", content: "newer request" } },
    ]);
    writeJsonl(olderPath, [
      { type: "message", sessionId: olderId, cwd, message: { role: "user", content: "older request" } },
    ]);
    fs.utimesSync(olderPath, new Date("2026-07-05T10:00:00.000Z"), new Date("2026-07-05T10:00:00.000Z"));
    fs.utimesSync(newerPath, new Date("2026-07-06T10:00:00.000Z"), new Date("2026-07-06T10:00:00.000Z"));

    const openSync = vi.spyOn(fs, "openSync");
    let openedPaths: string[] = [];
    try {
      const sessions = await discoverClaudeSessions({ homeDir, limit: 1 });
      expect(sessions.map((session) => session.id)).toEqual([newerId]);
      openedPaths = openSync.mock.calls.map((call) => String(call[0]));
    } finally {
      openSync.mockRestore();
    }

    expect(openedPaths).toContain(newerPath);
    expect(openedPaths).not.toContain(olderPath);
  });

  it("scopes Codex discovery by state DB cwd without reading out-of-scope rollouts", async () => {
    const homeDir = path.join(root, "home");
    const projectCwd = path.join(root, "repo");
    const otherCwd = path.join(root, "other-repo");
    fs.mkdirSync(projectCwd, { recursive: true });
    fs.mkdirSync(otherCwd, { recursive: true });
    const insideId = "34000000-0000-4000-8000-000000000000";
    const outsideId = "34000000-0000-4000-8000-000000000001";
    const insidePath = codexRolloutPath(homeDir, insideId, "07");
    const outsidePath = codexRolloutPath(homeDir, outsideId, "08");
    writeCodexRollout(insidePath, { id: insideId, cwd: projectCwd }, [codexUserRow("inside project")]);
    writeCodexRollout(outsidePath, { id: outsideId, cwd: otherCwd }, [codexUserRow("outside project")]);
    const base = Date.parse("2026-07-08T10:00:00.000Z");
    writeCodexStateDb(homeDir, [
      { id: insideId, rolloutPath: insidePath, cwd: projectCwd, createdAtMs: base, updatedAtMs: base + 1_000 },
      { id: outsideId, rolloutPath: outsidePath, cwd: otherCwd, createdAtMs: base, updatedAtMs: base + 900_000 },
    ]);

    const openSync = vi.spyOn(fs, "openSync");
    let openedPaths: string[] = [];
    try {
      await expect(discoverCodexSessions({ homeDir, limit: 10, scopeRoots: [projectCwd] })).resolves.toEqual([
        expect.objectContaining({ id: insideId, cwd: projectCwd, preview: "inside project" }),
      ]);
      openedPaths = openSync.mock.calls.map((call) => String(call[0]));
    } finally {
      openSync.mockRestore();
    }
    expect(openedPaths).not.toContain(outsidePath);
  });

  it("recovers only the Codex threads DAEX ran, archived ones included, with a parent both records agree on", async () => {
    const homeDir = path.join(root, "home");
    const cwd = path.join(root, "repo");
    const at = 1_780_000_000_000;
    const [lead, terminal, child, disputed] = ["1", "2", "3", "4"].map((digit) => `${digit.repeat(8)}-1111-4111-8111-111111111111`) as [string, string, string, string];
    const spawnedBy = (parent: string) => ({ subagent: { thread_spawn: { parent_thread_id: parent, depth: 1 } } });
    const thread = (id: string) => ({ id, rolloutPath: codexRolloutPath(homeDir, id), cwd, createdAtMs: at, updatedAtMs: at });
    // Closing the chat archived the thread; the store still names the old place.
    writeCodexRollout(path.join(homeDir, ".codex", "archived_sessions", path.basename(codexRolloutPath(homeDir, lead))), { id: lead, cwd, originator: "ade_desktop" }, [codexUserRow("lead")]);
    writeCodexRollout(codexRolloutPath(homeDir, terminal), { id: terminal, cwd }, [codexUserRow("a person's own terminal")]);
    writeCodexRollout(codexRolloutPath(homeDir, child), { id: child, cwd, originator: "ade_desktop", source: spawnedBy(lead) }, [codexUserRow("child")]);
    writeCodexRollout(codexRolloutPath(homeDir, disputed), { id: disputed, cwd, originator: "ade_desktop", source: spawnedBy(terminal) }, [codexUserRow("disputed")]);
    writeCodexStateDb(
      homeDir,
      [{ ...thread(lead), archived: 1 }, thread(terminal), { ...thread(child), agentRole: "worker" }, { ...thread(disputed), agentRole: "worker" }],
      [{ parent: lead, child }, { parent: lead, child: disputed }],
    );
    const recover = (parentSessionId: string | null) => discoverCodexSessions({ homeDir, env: {}, scopeRoots: [cwd], recovery: { parentSessionId } });

    await expect(recover(null)).resolves.toEqual([
      expect.objectContaining({ id: lead, recoveryOrigin: { startedBy: "daex", parentSessionId: null } }),
    ]);
    await expect(recover(lead)).resolves.toEqual([
      expect.objectContaining({ id: child, recoveryOrigin: { startedBy: "daex", parentSessionId: lead } }),
    ]);
  });

  it("retries unreadable Antigravity logs and discovers a conversation once its steps appear", async () => {
    const id = "77777777-1111-4111-8111-111111111111";
    const dir = path.join(root, ".gemini", "antigravity-cli", "conversations");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.db`);
    const scan = async () => {
      const scanStats = { filesRead: 0, unreadable: 0, longestBlockMs: 0 };
      const records = await discoverAntigravitySessions({ homeDir: root, env: {}, scopeRoots: [root], scanStats });
      return { ids: records.map((row) => row.id), filesRead: scanStats.filesRead, unreadable: scanStats.unreadable };
    };

    fs.writeFileSync(file, "not a SQLite database");
    expect(await scan()).toMatchObject({ ids: [], unreadable: 1 });
    expect(await scan()).toMatchObject({ ids: [], unreadable: 1 });
    fs.truncateSync(file);
    const db = new DatabaseSync(file);
    try {
      db.exec("CREATE TABLE setup (id INTEGER)");
    } finally {
      db.close();
    }
    expect(await scan()).toEqual({ ids: [], filesRead: 1, unreadable: 0 });
    expect(await scan()).toEqual({ ids: [], filesRead: 0, unreadable: 0 });
    writeAgyConversation(root, root, id, [], [agyUserStep("first prompt")]);
    expect(await scan()).toEqual({ ids: [id], filesRead: 1, unreadable: 0 });
  });

  it("recovers an Antigravity subagent only when its recorded parent is a DAEX conversation", async () => {
    const homeDir = path.join(root, "home");
    const cwd = path.join(root, "repo");
    const [lead, child, terminal, terminalChild] = ["1", "2", "3", "4"].map((digit) => `${digit.repeat(8)}-1111-4111-8111-111111111111`) as [string, string, string, string];
    // A message from another conversation (step 101): 114.2.10.1 content, 114.4.3 sender.
    const messageFrom = (sender: string): [number, Uint8Array] => [101, agyField(
      114,
      agyField(2, agyField(10, agyField(1, utf8("check the parser")))),
      agyField(4, agyField(3, utf8(sender))),
    )];
    const guidance = agyField(20, agyField(1, utf8("acp_system_prompt")), agyField(2, utf8("## DAEX\nguidance")));
    writeAgyConversation(homeDir, cwd, lead, [guidance], [agyUserStep("lead the work")]);
    writeAgyConversation(homeDir, cwd, child, [], [messageFrom(lead)]);
    writeAgyConversation(homeDir, cwd, terminal, [], [agyUserStep("a person's own terminal")]);
    writeAgyConversation(homeDir, cwd, terminalChild, [], [messageFrom(terminal)]);
    const scanStats = { filesRead: 0, unreadable: 0, longestBlockMs: 0 };
    const recover = (parentSessionId: string | null) => discoverAntigravitySessions({ homeDir, env: {}, scopeRoots: [cwd], recovery: { parentSessionId }, scanStats });

    expect((await recover(null)).map((session) => session.id)).toEqual([lead]);
    expect(scanStats.filesRead).toBe(4); // Each conversation opened once, including the matching lead.
    await expect(recover(lead)).resolves.toEqual([
      expect.objectContaining({ id: child, recoveryOrigin: { startedBy: "daex", parentSessionId: lead } }),
    ]);
    await expect(recover(terminal)).resolves.toEqual([]);
    await expect(discoverAntigravitySessions({
      homeDir, env: {}, scopeRoots: [path.join(root, "elsewhere")], recovery: { parentSessionId: null },
    })).resolves.toEqual([]);
  });

  it("repairs only a verified clipped message and retains later turns and sequence numbers", async () => {
    const sourceSessionId = "99999999-1111-4111-8111-111111111111";
    const original = "a".repeat(32_000) + " final paragraph";
    const answer = "b".repeat(32_000) + " after tool planning";
    const tool = agyField(7, agyField(1, utf8("call")), agyField(2, utf8("read")), agyField(3, utf8("{}")));
    const long = "c".repeat(270_000);
    const sourcePath = writeAgyConversation(root, root, sourceSessionId, [], [
      agyUserStep("    " + original + "<system-reminder>private guidance</system-reminder>"),
      [15, agyField(20, agyField(1, utf8(answer)), tool)],
      [101, agyField(114, agyField(2, agyField(10, agyField(1, utf8(long)))))],
      [15, agyField(20, agyField(3, utf8(long)))],
      [15, agyField(20, agyField(1, utf8(long)))],
    ]);
    const request = { chatSessionId: "chat", laneId: "lane", sourceSessionId, sourcePath };
    const history = await loadWholeExternalSessionHistory({
      provider: "antigravity", sessionId: sourceSessionId, chatSessionId: "chat", laneId: "lane",
      record: { provider: "antigravity", id: sourceSessionId, cwd: root, title: null, preview: null,
        messages: null, createdAt: 1_780_000_000_000, updatedAt: null, messageCount: null, sourcePath },
    });
    const file = path.join(root, "chat.jsonl");
    writeJsonl(file, history.events.map((row, sequence) => ({ ...row, sequence })));
    const before = fs.readFileSync(file, "utf8");
    const idle = () => {};
    const preview = await repairImportedMessages(file, request, idle);
    expect(preview).toMatchObject({ count: 3, applied: false });
    await expect(repairImportedMessages(file, { ...request, digest: "stale" }, idle)).rejects.toThrow(/Preview/);
    expect(fs.readFileSync(file, "utf8")).toBe(before);

    const later = JSON.stringify({ sessionId: "chat", sequence: 99, event: { type: "text", text: "later" } });
    fs.appendFileSync(file, later + "\n");
    const apply = { ...request, digest: preview.digest };
    expect((await repairImportedMessages(file, apply, idle)).applied).toBe(true);
    const result = fs.readFileSync(file, "utf8");
    expect(result).toContain(original);
    expect(result).not.toContain("private guidance");
    expect(result).toContain(answer);
    expect(result).toContain(long);
    for (const id of ["agy-tool:call", "agy:2:message", "agy:2:clipped", "agy:3:clipped"]) {
      const line = before.split("\n").find((entry) => entry.includes(`"${id}"`));
      expect(line).toBeDefined();
      expect(result).toContain(line);
    }
    expect(result.endsWith(later + "\n")).toBe(true);
    expect(result.split("\n").map((line) => line && JSON.parse(line).sequence))
      .toEqual((before + later + "\n").split("\n").map((line) => line && JSON.parse(line).sequence));
    const backup = fs.readdirSync(root).find((name) => name.endsWith(".repair.bak"))!;
    expect(fs.readFileSync(path.join(root, backup), "utf8")).toBe(before + later + "\n");
    expect((await repairImportedMessages(file, apply, idle)).applied).toBe(false);

    // A partial protobuf can still produce the same preview text. Never promote it to a full message.
    const db = new DatabaseSync(sourcePath);
    try {
      db.prepare("UPDATE steps SET step_payload = ? WHERE idx = 0")
        .run(agyField(19, agyField(2, utf8("    " + original)).subarray(0, -1)));
    } finally {
      db.close();
    }
    const saved = path.join(root, backup);
    await expect(repairImportedMessages(saved, request, idle)).rejects.toThrow(/could not be verified/);
    expect(fs.readFileSync(saved, "utf8")).toBe(before + later + "\n");
  });

  it("reads a long history across every page, and says what it could not keep whole", async () => {
    const homeDir = path.join(root, "home");
    const sessionId = "55555555-1111-4111-8111-111111111111";
    const load = async (steps: Array<[number, Uint8Array]>, id: string) => {
      const sourcePath = writeAgyConversation(homeDir, root, id, [], steps);
      const history = await loadWholeExternalSessionHistory({
        provider: "antigravity",
        sessionId: id,
        chatSessionId: "chat-1",
        record: { provider: "antigravity", id, cwd: root, title: null, preview: null, messages: null, createdAt: 1_780_000_000_000, updatedAt: null, messageCount: null, sourcePath },
      });
      return { ...history, texts: history.events.flatMap(({ event }) => (event.type === "user_message" ? [event.text] : [])) };
    };

    // One page scans 2,000 steps and one import used to stop at 2,000 events.
    const prompts = Array.from({ length: 4_100 }, (_, index) => `prompt ${index}`);
    const whole = await load(prompts.map(agyUserStep), sessionId);
    expect(whole.texts).toEqual(prompts);
    expect(whole.partial).toBeNull();

    await expect(load([agyUserStep("x".repeat(40_000))], sessionId.replace("55555555", "66666666")))
      .resolves.toMatchObject({ partial: "shortened" });

    // A Claude record longer than the largest read window sits between two prompts.
    const claudeLog = path.join(root, "long.jsonl");
    const row = (text: string) => JSON.stringify({ type: "user", uuid: text.slice(0, 8), sessionId, timestamp: "2026-06-01T00:00:00.000Z", message: { role: "user", content: text } });
    fs.writeFileSync(claudeLog, `${[row("before"), row("y".repeat(17 * 1024 * 1024)), row("after")].join("\n")}\n`);
    const gap = await loadWholeExternalSessionHistory({
      provider: "claude",
      sessionId,
      chatSessionId: "chat-1",
      record: { provider: "claude", id: sessionId, cwd: root, title: null, preview: null, messages: null, createdAt: null, updatedAt: null, messageCount: null, sourcePath: claudeLog },
    });
    expect(gap.partial).toBe("missing");
    expect(gap.events.flatMap(({ event }) => (event.type === "user_message" ? [event.text] : event.type === "system_notice" ? ["notice"] : [])))
      .toEqual(["notice", "before", "notice", "after"]);

    // A rewind left a branch longer than one read window, so no window holds both its start and its end.
    const link = (uuid: string, parentUuid: string | null, padding = "") => JSON.stringify({
      type: "user", uuid, parentUuid, sessionId, timestamp: "2026-06-01T00:00:00.000Z", message: { role: "user", content: `turn ${uuid}` }, padding,
    });
    const branch = (name: string) => Array.from({ length: 5 }, (_, index) => (
      link(`${name}-${index}`, index ? `${name}-${index - 1}` : "first", "z".repeat(4 * 1024 * 1024))
    ));
    fs.writeFileSync(claudeLog, `${[link("first", null), ...branch("left"), ...branch("live")].join("\n")}\n`);
    const rewound = await loadWholeExternalSessionHistory({
      provider: "claude",
      sessionId,
      chatSessionId: "chat-1",
      record: { provider: "claude", id: sessionId, cwd: root, title: null, preview: null, messages: null, createdAt: null, updatedAt: null, messageCount: null, sourcePath: claudeLog },
    });
    expect(rewound.events.flatMap(({ event }) => (event.type === "user_message" ? [event.text] : [])))
      .toEqual(["turn first", "turn live-0", "turn live-1", "turn live-2", "turn live-3", "turn live-4"]);
  });

  // Line 1 as Droid 1.42.0 writes it (`exec --fork`), with the null that its schema gives a `/clear`.
  it("follows a Droid /clear to the newest session with a message, and stays where it is not sure", () => {
    vi.stubEnv("FACTORY_HOME_OVERRIDE", path.join(root, "droid-clear-home"));
    const cwd = path.join(root, "droid-clear-repo");
    const dir = path.join(root, "droid-clear-home", ".factory", "sessions", droidProjectSlugForCwd(cwd));
    const session = (id: string, start: Record<string, unknown>, at: string | null) => writeJsonl(path.join(dir, `${id}.jsonl`), [
      { type: "session_start", id, title: id, version: 2, cwd, ...start },
      ...(at ? [{ type: "message", timestamp: at, message: { role: "user", content: [{ type: "text", text: "ok" }] } }] : []),
    ]);
    const cleared = (parent: string) => ({ parent, forkedAtMessageId: null });
    const after = (sessionId: string, options: { endedAtMs?: number; excluded?: string[] } = {}) => droidSessionAfterClears({
      sessionId,
      endedAtMs: options.endedAtMs ?? null,
      excludedIds: new Set(options.excluded ?? []),
    });
    try {
      session("one", {}, "2026-12-01T10:00:00.000Z");
      session("fork", { parent: "one", forkedAtMessageId: "message-1" }, "2026-12-01T10:30:00.000Z");
      session("task", { ...cleared("one"), callingSessionId: "one" }, "2026-12-01T10:30:00.000Z");
      expect(after("one"), "a fork the person made and a subagent are not a /clear").toBe("one");

      session("two", cleared("one"), "2026-12-01T11:00:00.000Z");
      session("three", cleared("two"), null);
      expect(after("one"), "the newest is still empty").toBe("two");
      session("three", cleared("two"), "2026-12-01T12:00:00.000Z");
      expect(after("one")).toBe("three");
      expect(after("one", { endedAtMs: Date.parse("2026-12-01T11:30:00.000Z") }), "cleared after this terminal ended").toBe("two");
      expect(after("one", { excluded: ["three"] }), "another terminal's").toBe("two");
      session("other-three", cleared("two"), "2026-12-01T12:00:00.000Z");
      expect(after("one"), "two successors").toBe("two");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("scopes Droid session directories before the recent-session cut", async () => {
    const homeDir = path.join(root, "home");
    const cwd = path.join(root, "droid-scoped-repo");
    const elsewhere = path.join(root, "droid-elsewhere");
    const inProjectId = "88888888-8888-4888-8888-888888888888";
    const inProjectPath = path.join(homeDir, ".factory", "sessions", droidProjectSlugForCwd(cwd), `${inProjectId}.jsonl`);
    writeJsonl(inProjectPath, [
      { type: "session_start", id: inProjectId, title: "In project", cwd },
      { type: "message", timestamp: "2026-07-01T10:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "In project prompt" }] } },
    ]);
    touch(inProjectPath, 1_780_000_000_000);
    // Newer sessions elsewhere: one batch under an escaped path that scope rules
    // out outright, one under a name that only the session's own cwd can place.
    for (let index = 0; index < 3; index += 1) {
      for (const directory of [droidProjectSlugForCwd(elsewhere), "relative-elsewhere"]) {
        const id = `9999999${directory.length % 10}-9999-4999-8999-99999999999${index}`;
        const filePath = path.join(homeDir, ".factory", "sessions", directory, `${id}.jsonl`);
        writeJsonl(filePath, [
          { type: "session_start", id, title: "Elsewhere", cwd: elsewhere },
          { type: "message", timestamp: "2026-07-20T10:00:00.000Z", message: { role: "user", content: [{ type: "text", text: `Elsewhere prompt ${index}` }] } },
        ]);
        touch(filePath, 1_782_000_000_000 + index);
      }
    }

    const sessions = await discoverDroidSessions({ homeDir, scopeRoots: [cwd], limit: 1 });

    expect(sessions.map((session) => session.id)).toEqual([inProjectId]);
  });

  it("hides Claude SDK chats whose first record holds a large image and fills CLI launch effort and permissionMode", async () => {
    const homeDir = path.join(root, "home");
    const cwd = path.join(root, "claude-sdk-image-repo");
    fs.mkdirSync(cwd, { recursive: true });
    const projectDir = path.join(homeDir, ".claude", "projects", claudeProjectSlugForCwd(cwd));
    const sdkId = "aaaa1111-1111-4111-8111-111111111111";
    const cliId = "bbbb2222-2222-4222-8222-222222222222";
    // Record 1 > 600 KiB pushes `"entrypoint":"sdk-ts"` past the initial window.
    writeJsonl(path.join(projectDir, `${sdkId}.jsonl`), [
      {
        type: "user",
        sessionId: sdkId,
        cwd,
        timestamp: "2026-07-06T10:00:00.000Z",
        message: { role: "user", content: [{ type: "image", data: "A".repeat(650 * 1024) }, { type: "text", text: "sdk image prompt" }] },
        entrypoint: "sdk-ts",
      },
      { type: "assistant", sessionId: sdkId, cwd, entrypoint: "sdk-ts", message: { role: "assistant", model: "claude-sonnet-4-6", content: "ok" } },
    ]);
    writeJsonl(path.join(projectDir, `${cliId}.jsonl`), [
      { type: "permission-mode", sessionId: cliId, permissionMode: "acceptEdits" },
      { type: "user", sessionId: cliId, cwd, entrypoint: "cli", timestamp: "2026-07-06T10:05:00.000Z", message: { role: "user", content: "real cli prompt" } },
      { type: "assistant", sessionId: cliId, cwd, entrypoint: "cli", effort: "high", message: { role: "assistant", model: "claude-opus-4-6", content: "done" } },
      { type: "assistant", sessionId: cliId, cwd, entrypoint: "cli", isSidechain: true, effort: "low", message: { role: "assistant", model: "claude-haiku-4-5", content: "sidechain" } },
      { type: "permission-mode", sessionId: cliId, permissionMode: "auto" },
      { type: "permission-mode", sessionId: cliId, isMeta: true, permissionMode: "plan" },
    ]);

    const sessions = await discoverClaudeSessions({ homeDir, scopeRoots: [cwd], limit: 10 });

    expect(sessions.map((session) => session.id)).toEqual([cliId]);
    expect(sessions[0]?.launch).toEqual({
      model: "claude-opus-4-6",
      reasoningEffort: "high",
      permissionMode: "auto",
    });
  });

  it("opens WAL SQLite DBs without creating sidecars and merges OpenCode v1+v2 while hiding DAEX chats", async () => {
    // 1) WAL DB with no sidecars stays sidecar-free; live non-empty WAL still shows newest rows.
    const cleanDbPath = path.join(root, "clean-wal.db");
    {
      const writer = new DatabaseSync(cleanDbPath);
      writer.exec("PRAGMA journal_mode = WAL; CREATE TABLE items(v INT); INSERT INTO items VALUES (1);");
      writer.close();
    }
    for (const suffix of ["-wal", "-shm"]) {
      await fs.promises.rm(`${cleanDbPath}${suffix}`, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
    const cleanRead = openExternalSessionDb(cleanDbPath);
    try {
      expect(cleanRead?.prepare("SELECT v FROM items").all()).toEqual([{ v: 1 }]);
    } finally {
      closeExternalSessionDb(cleanRead);
    }
    expect(fs.existsSync(`${cleanDbPath}-wal`)).toBe(false);
    expect(fs.existsSync(`${cleanDbPath}-shm`)).toBe(false);

    const liveDbPath = path.join(root, "live-wal.db");
    const liveWriter = new DatabaseSync(liveDbPath);
    try {
      liveWriter.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE items(v INT); INSERT INTO items VALUES (1); PRAGMA wal_checkpoint(TRUNCATE);");
      const liveRead = openExternalSessionDb(liveDbPath);
      try {
        // The log was empty when the reader opened; the program still has the store open and writes on.
        liveWriter.exec("INSERT INTO items VALUES (2)");
        expect(liveRead?.prepare("SELECT v FROM items ORDER BY v").all()).toEqual([{ v: 1 }, { v: 2 }]);
      } finally {
        closeExternalSessionDb(liveRead);
      }
    } finally {
      liveWriter.close();
    }

    // 2) OpenCode dual-schema store merges v1 + v2 (newer copy wins), hides adeSurface="chat" from browse, and fills preview.
    const homeDir = path.join(root, "oc-home");
    const cwd = path.join(root, "oc-repo");
    fs.mkdirSync(cwd, { recursive: true });
    const ocDbPath = path.join(homeDir, ".local", "share", "opencode", "opencode.db");
    fs.mkdirSync(path.dirname(ocDbPath), { recursive: true });
    const ocDb = new DatabaseSync(ocDbPath);
    try {
      ocDb.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, metadata TEXT, time_created INT, time_updated INT, time_archived INT);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INT, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);
        CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, metadata TEXT, time_created INT, time_updated INT, time_archived INT);
        CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INT, time_created INT, data TEXT);
        INSERT INTO session_v2 VALUES ('ses_chat', NULL, '${cwd.replace(/'/g, "''")}', 'DAEX chat', '{"adeSurface":"chat"}', 1000, 9000, NULL);
        INSERT INTO session_message VALUES ('m_c1', 'ses_chat', 'user', 1, 1000, '{"text":"daex chat prompt"}');
        INSERT INTO session_v2 VALUES ('ses_v2', NULL, '${cwd.replace(/'/g, "''")}', 'V2 title', NULL, 1000, 3000, NULL);
        INSERT INTO session_message VALUES ('m_2', 'ses_v2', 'user', 1, 1000, '{"text":"hello from v2"}');
        INSERT INTO session VALUES ('ses_v1_only', NULL, '${cwd.replace(/'/g, "''")}', 'V1 only title', NULL, 2000, 5000, NULL);
        INSERT INTO message VALUES ('m_1', 'ses_v1_only', 2000, '{"role":"user"}');
        INSERT INTO part VALUES ('p_1', 'm_1', 'ses_v1_only', '{"type":"text","text":"hello from v1"}');
      `);
    } finally {
      ocDb.close();
    }

    const browse = await discoverOpenCodeSessions({ homeDir, env: { HOME: homeDir }, scopeRoots: [cwd], limit: 10 });
    expect(browse.map((row) => ({ id: row.id, preview: row.preview, count: row.messageCount }))).toEqual([
      { id: "ses_v1_only", preview: "hello from v1", count: 1 },
      { id: "ses_v2", preview: "hello from v2", count: 1 },
    ]);
    const exact = await discoverOpenCodeSessions({ homeDir, env: { HOME: homeDir }, sessionId: "ses_chat", includeAdeOwned: true, limit: 1 });
    expect(exact.map((row) => row.id)).toEqual(["ses_chat"]);
  });

});

// Claude chain-dedupe + classification suite (folded in from discoverClaude.test.ts
// during /test consolidation; fixtures are Claude-specific and scoped here).

