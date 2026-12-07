import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearOpenCodeBinaryCache } from "../opencode/openCodeBinaryManager";
import { discoverClaudeSessions } from "./discoverClaude";
import { discoverCodexSessions } from "./discoverCodex";
import { discoverDroidSessions, droidProjectSlugForCwd } from "./discoverDroid";
import { claudeProjectSlugForCwd } from "./discoveryUtils";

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

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-external-discovery-"));
  previousHome = process.env.HOME;
  previousPath = process.env.PATH;
  previousDisableBundledOpenCode = process.env.ADE_DISABLE_BUNDLED_OPENCODE;
  previousCodexHome = process.env.CODEX_HOME;
});

afterEach(() => {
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
  fs.rmSync(root, { recursive: true, force: true });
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

});

// Claude chain-dedupe + classification suite (folded in from discoverClaude.test.ts
// during /test consolidation; fixtures are Claude-specific and scoped here).

