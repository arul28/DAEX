import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openFreshKvDb } from "../../../test/freshKvDb";
import type { AdeDb as Db } from "../state/kvDb";
import { createTerminalWatchService } from "../pty/terminalWatchService";
import { writeCarriesTypedInput } from "./agentShellCleanup";
import { createSessionService } from "./sessionService";

const databases: Db[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

/**
 * `agentShellCleanup` deletes a dead shell App Control started, and only then.
 * The rules are the whole contract: a replaced shell goes at once, a clean exit
 * or an ADE stop waits out the grace period, a crash waits for the chat to
 * settle, anything the person typed into is theirs and is never deleted, and a
 * running shell is never touched. Exercised through the real service over a
 * real temp database, so the sweep's join and the ledger trim are real too.
 */

const NOW = "2026-03-17T00:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const MINUTE = 60_000;
const GRACE = 10 * MINUTE;

function insertAgentShellProjectGraph(db: Db): void {
  db.run(
    `insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at)
     values (?, ?, ?, ?, ?, ?)`,
    ["project-1", "/repo/ade", "ADE", "main", NOW, NOW],
  );
  db.run(
    `insert into lanes(id, project_id, name, lane_type, base_ref, branch_ref, worktree_path, status, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ["lane-1", "project-1", "Lane 1", "worktree", "main", "feature/lane-1", "/repo/ade/.ade/worktrees/lane-1", "active", NOW],
  );
}

function insertSession(db: Db, overrides: Partial<{
  id: string;
  status: string;
  toolType: string;
  exitCode: number | null;
  endedAt: string | null;
  chatSessionId: string | null;
  settledAt: string | null;
  archivedAt: string | null;
}> = {}): string {
  const id = overrides.id ?? "shell-1";
  db.run(
    `insert into terminal_sessions(
       id, lane_id, title, started_at, ended_at, exit_code, transcript_path, status,
       tool_type, chat_session_id, settled_at, archived_at
     ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      "lane-1",
      id,
      NOW,
      overrides.endedAt === undefined ? NOW : overrides.endedAt,
      overrides.exitCode === undefined ? 0 : overrides.exitCode,
      `/tmp/${id}.log`,
      overrides.status ?? "completed",
      overrides.toolType ?? "shell",
      overrides.chatSessionId ?? null,
      overrides.settledAt ?? null,
      overrides.archivedAt ?? null,
    ],
  );
  return id;
}

async function createHarness() {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-agent-shell-cleanup-"));
  const db = await openFreshKvDb(path.join(projectRoot, ".ade", "ade.db"), { debug() {}, info() {}, warn() {}, error() {} });
  databases.push(db);
  insertAgentShellProjectGraph(db);
  const service = createSessionService({ db });
  return { db, service, agentShells: service.agentShells };
}

function rowExists(db: Db, id: string): boolean {
  return Boolean(db.get<{ present: number }>("select 1 as present from terminal_sessions where id = ?", [id]));
}

function ledgerCount(db: Db, id: string): number {
  return Number(db.get<{ count: number }>("select count(*) as count from agent_shell_cleanup where session_id = ?", [id])?.count ?? 0);
}

/** An agent-launched shell under a chat, tracked in the ledger. */
function seedAgentShell(
  db: Db,
  agentShells: ReturnType<typeof createSessionService>["agentShells"],
  overrides: Parameters<typeof insertSession>[1] = {},
): string {
  const id = insertSession(db, overrides);
  agentShells.markAgentLaunched(id);
  return id;
}

describe("writeCarriesTypedInput", () => {
  it("separates what a person typed from what a terminal emits on its own", () => {
    expect(writeCarriesTypedInput("git status\n")).toBe(true);
    // Focus in / cursor position / device attributes are the emulator talking,
    // not a person: they must never count as the user claiming a shell.
    expect(writeCarriesTypedInput("\x1b[I")).toBe(false);
    expect(writeCarriesTypedInput("\x1b[?1;2c")).toBe(false);
    expect(writeCarriesTypedInput("")).toBe(false);
  });
});

describe("agent shell cleanup sweep", () => {
  it("archives ended agent watch commands once, preserving logs, held wakes, and user terminals", async () => {
    const { db, agentShells, service } = await createHarness();
    insertSession(db, { id: "chat-1", toolType: "codex-chat", status: "running" });
    for (const id of ["success", "failed", "held", "typed", "pinned", "running", "manual", "relaunched"]) {
      insertSession(db, {
        id, chatSessionId: "chat-1",
        status: id === "failed" ? "failed" : id === "running" ? "running" : "completed",
        exitCode: id === "failed" ? 1 : 0,
      });
      if (id !== "manual") agentShells.markWatchedCommand(id, NOW);
    }
    const archived = () => db.all<{ id: string }>(
      "select id from terminal_sessions where archived_at is not null order by id",
    ).map(row => row.id);
    const release = agentShells.hold("held");
    agentShells.markUserInput("typed");
    db.run("update terminal_sessions set pinned = 1 where id = 'pinned'");
    db.run("update terminal_sessions set started_at = ? where id = 'relaunched'", [new Date(NOW_MS + MINUTE).toISOString()]);
    expect(agentShells.canRelaunchIn("failed", { laneId: "lane-1", chatSessionId: "chat-1" })).toBe(false);
    agentShells.sweep(NOW_MS + MINUTE);
    expect(archived()).toEqual([]);
    expect(agentShells.sweep(NOW_MS + GRACE)).toEqual([]);
    expect(archived()).toEqual(["failed", "success"]);
    expect(db.get("select exit_code, transcript_path from terminal_sessions where id = 'failed'"))
      .toMatchObject({ exit_code: 1, transcript_path: "/tmp/failed.log" });
    service.unarchiveSession("failed");
    release();
    agentShells.sweep(NOW_MS + GRACE * 2);
    expect(archived()).toEqual(["held", "success"]);
    expect(db.get<{ n: number }>("select count(*) as n from terminal_sessions")?.n).toBe(9);
  });

  it("deletes a relaunched shell at once, even after an unclean exit", async () => {
    const { db, agentShells } = await createHarness();
    const id = seedAgentShell(db, agentShells, { id: "relaunched", chatSessionId: "chat-1", status: "failed", exitCode: 1 });
    insertSession(db, { id: "chat-1", toolType: "codex-chat" });
    db.run("update agent_shell_cleanup set retired_reason = 'relaunch' where session_id = ?", [id]);

    expect(agentShells.sweep(NOW_MS)).toEqual([id]);
    expect(rowExists(db, id)).toBe(false);
  });

  it("deletes a clean exit only after the grace period", async () => {
    const { db, agentShells } = await createHarness();
    const id = seedAgentShell(db, agentShells, { id: "clean", chatSessionId: "chat-1", status: "completed", exitCode: 0 });
    insertSession(db, { id: "chat-1", toolType: "codex-chat" });

    expect(agentShells.sweep(NOW_MS + MINUTE)).toEqual([]);
    expect(rowExists(db, id)).toBe(true);
    expect(agentShells.sweep(NOW_MS + GRACE)).toEqual([id]);
    expect(rowExists(db, id)).toBe(false);
  });

  it("deletes a crashed shell whose chat was deleted, instead of waiting for it forever", async () => {
    // Deleting a chat does NOT clear the shell's `chat_session_id` (the column
    // has no foreign key), so the shell keeps an id whose row is gone. The
    // unclean end is the case `parentQuiet` decides: before this rule that
    // shell could never be swept, because the parent it was waiting to settle
    // no longer existed.
    const { db, agentShells } = await createHarness();
    const id = seedAgentShell(db, agentShells, { id: "orphan-crashed", chatSessionId: "deleted-chat", status: "failed", exitCode: 1 });

    expect(agentShells.sweep(NOW_MS + MINUTE)).toEqual([id]);
    expect(rowExists(db, id)).toBe(false);
  });

  it("never deletes a shell somebody typed into, chat or no chat", async () => {
    const { db, agentShells } = await createHarness();
    const id = seedAgentShell(db, agentShells, { id: "orphan-typed", chatSessionId: "deleted-chat", status: "failed", exitCode: 1 });
    agentShells.markUserInput(id);

    expect(agentShells.sweep(NOW_MS + GRACE * 4)).toEqual([]);
    expect(rowExists(db, id)).toBe(true);
  });

  it("treats an ADE stop as a clean end, waiting out the same grace period", async () => {
    const { db, agentShells } = await createHarness();
    const id = seedAgentShell(db, agentShells, { id: "stopped", chatSessionId: "chat-1", status: "failed", exitCode: 1 });
    insertSession(db, { id: "chat-1", toolType: "codex-chat" });
    db.run("update agent_shell_cleanup set retired_reason = 'stop' where session_id = ?", [id]);

    expect(agentShells.sweep(NOW_MS + MINUTE)).toEqual([]);
    expect(agentShells.sweep(NOW_MS + GRACE)).toEqual([id]);
    expect(rowExists(db, id)).toBe(false);
  });

  it("holds a crashed shell until its chat settles, and keeps a chatless crash", async () => {
    const { db, agentShells } = await createHarness();
    const id = seedAgentShell(db, agentShells, { id: "crashed", chatSessionId: "chat-1", status: "failed", exitCode: 1 });
    const chatless = seedAgentShell(db, agentShells, { id: "chatless-crashed", status: "failed", exitCode: 1 });
    insertSession(db, { id: "chat-1", toolType: "codex-chat" });

    expect(agentShells.sweep(NOW_MS + 10 * MINUTE)).toEqual([]);
    db.run("update terminal_sessions set settled_at = ? where id = 'chat-1'", [NOW]);
    expect(agentShells.sweep(NOW_MS + 10 * MINUTE)).toEqual([id]);
    // A chatless failure has no chat to settle: it stays in view until a
    // relaunch reuses the shell rather than being deleted out from under it.
    expect(rowExists(db, chatless)).toBe(true);
    expect(agentShells.sweep(NOW_MS + GRACE * 4)).toEqual([]);
    expect(rowExists(db, chatless)).toBe(true);
  });

  it("keeps a dead shell a relaunch holds, then deletes it once released", async () => {
    const { db, agentShells } = await createHarness();
    const id = seedAgentShell(db, agentShells, { id: "held", chatSessionId: "chat-1", status: "completed", exitCode: 0 });
    insertSession(db, { id: "chat-1", toolType: "codex-chat" });

    const release = agentShells.hold(id);
    // Due on its own, but a relaunch is between claiming the shell and running
    // its new process in it: deleting the row there would strand the launch.
    expect(agentShells.sweep(NOW_MS + GRACE)).toEqual([]);
    expect(rowExists(db, id)).toBe(true);
    release();
    expect(agentShells.sweep(NOW_MS + GRACE)).toEqual([id]);
    expect(rowExists(db, id)).toBe(false);
  });

  it("never deletes a shell the person typed into, and drops its ledger row", async () => {
    const { db, agentShells } = await createHarness();
    const id = seedAgentShell(db, agentShells, { id: "typed", chatSessionId: "chat-1", status: "completed", exitCode: 0 });
    insertSession(db, { id: "chat-1", toolType: "codex-chat" });
    db.run("update agent_shell_cleanup set retired_reason = 'relaunch' where session_id = ?", [id]);
    agentShells.markUserInput(id);

    expect(agentShells.sweep(NOW_MS + GRACE)).toEqual([]);
    expect(rowExists(db, id)).toBe(true);
    // The ledger only needs rows that may still be deleted; a claimed shell is done.
    expect(ledgerCount(db, id)).toBe(0);
  });

  it("leaves running and detached shells alone", async () => {
    const { db, agentShells } = await createHarness();
    const running = seedAgentShell(db, agentShells, { id: "running", chatSessionId: "chat-1", status: "running", endedAt: null });
    const detached = seedAgentShell(db, agentShells, { id: "detached", chatSessionId: "chat-1", status: "detached", endedAt: null });
    insertSession(db, { id: "chat-1", toolType: "codex-chat" });
    db.run("update agent_shell_cleanup set retired_reason = 'relaunch' where session_id in ('running','detached')");

    expect(agentShells.sweep(NOW_MS + GRACE)).toEqual([]);
    expect(rowExists(db, running)).toBe(true);
    expect(rowExists(db, detached)).toBe(true);
    expect(ledgerCount(db, running)).toBe(1);
  });

  it("trims the ledger once the shell it tracked is deleted", async () => {
    const { db, agentShells } = await createHarness();
    const id = seedAgentShell(db, agentShells, { id: "gone", chatSessionId: "chat-1", status: "completed", exitCode: 0 });
    insertSession(db, { id: "chat-1", toolType: "codex-chat" });

    expect(agentShells.sweep(NOW_MS + GRACE)).toEqual([id]);
    expect(rowExists(db, id)).toBe(false);
    expect(ledgerCount(db, id)).toBe(0);
  });
});

describe("relaunch eligibility", () => {
  it.each([
    ["the same chat", {}, { laneId: "lane-1", chatSessionId: "chat-1" }, true],
    ["both chatless", { chatSessionId: null }, { laneId: "lane-1", chatSessionId: null }, true],
    ["typed into", { typed: true }, { laneId: "lane-1", chatSessionId: "chat-1" }, false],
    ["archived", { archivedAt: NOW }, { laneId: "lane-1", chatSessionId: "chat-1" }, false],
    ["another chat's", {}, { laneId: "lane-1", chatSessionId: "chat-2" }, false],
    ["a chatless shell for a chat's launch", { chatSessionId: null }, { laneId: "lane-1", chatSessionId: "chat-1" }, false],
    ["in another lane", {}, { laneId: "lane-2", chatSessionId: "chat-1" }, false],
    ["still running", { status: "running", endedAt: null }, { laneId: "lane-1", chatSessionId: "chat-1" }, false],
  ])("answers a relaunch for a shell that is %s", async (
    _label: string,
    overrides: NonNullable<Parameters<typeof insertSession>[1]> & { typed?: boolean },
    scope: { laneId: string; chatSessionId: string | null },
    expected: boolean,
  ) => {
    const { db, agentShells } = await createHarness();
    const { typed, ...sessionOverrides } = overrides;
    const id = seedAgentShell(db, agentShells, {
      id: "candidate",
      chatSessionId: "chat-1",
      status: "completed",
      exitCode: 0,
      ...sessionOverrides,
    });
    insertSession(db, { id: "chat-1", toolType: "codex-chat" });
    if (typed) agentShells.markUserInput(id);

    expect(agentShells.canRelaunchIn(id, scope)).toBe(expected);
  });
});

describe("watched command early exit", () => {
  it("delivers exit wake and releases archive hold when a fast command exits before create resolves", async () => {
    vi.useFakeTimers();
    try {
      const { db, service, agentShells } = await createHarness();
      insertSession(db, { id: "chat-fast", toolType: "codex-chat", status: "running", endedAt: null });
      let exitListener: ((event: { sessionId: string; exitCode: number | null; relaunching?: boolean }) => void) | null = null;
      const wakes: Array<{ sessionId: string; terminalId: string | undefined; text: string }> = [];
      let live = true;

      const watchService = createTerminalWatchService({
        ptyService: {
          hasLivePty: () => live,
          readTerminal: async () => ({ terminalId: "fast-cmd", data: "", nextSince: 0, totalChars: 0, truncated: false, status: "failed" as const, exitCode: 1 }),
          onData: () => () => {},
          onExit: (listener) => {
            exitListener = listener;
            return () => { if (exitListener === listener) exitListener = null; };
          },
          holdAgentShell: (sessionId) => agentShells.hold(sessionId),
          create: async () => {
            insertSession(db, { id: "fast-cmd", chatSessionId: "chat-fast", status: "failed", exitCode: 1, endedAt: NOW });
            agentShells.markWatchedCommand("fast-cmd", NOW);
            live = false;
            // Exit fires before create() resolves (mirrors supervisedPtyHost early-exit replay).
            exitListener?.({ sessionId: "fast-cmd", exitCode: 1 });
            return { ptyId: "pty-fast", sessionId: "fast-cmd" };
          },
        },
        sessionService: {
          get: (id) => service.get(id),
          onChanged: () => () => {},
        },
        messageSession: async (args) => {
          wakes.push({
            sessionId: args.sessionId,
            terminalId: args.metadata?.terminalWatchWake?.terminalId,
            text: args.text,
          });
        },
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      });

      await watchService.watch({ chatSessionId: "chat-fast", command: "exit 1", armedBy: "agent" });
      // Held while final wake is pending.
      agentShells.sweep(NOW_MS + GRACE);
      expect(service.get("fast-cmd")?.archivedAt).toBeNull();

      // Advance past the 250ms exit flush delay; watch wakes chat, closes itself, and releases hold.
      await vi.advanceTimersByTimeAsync(300);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]!.sessionId).toBe("chat-fast");
      expect(wakes[0]!.terminalId).toBe("fast-cmd");
      expect(wakes[0]!.text).toContain("1");
      expect(watchService.listWatches({ chatSessionId: "chat-fast" })).toEqual([]);

      // Hold is released, so the 10-minute sweep archives the finished command.
      agentShells.sweep(NOW_MS + GRACE);
      expect(service.get("fast-cmd")?.archivedAt).not.toBeNull();
      watchService.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
