import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadNodeSqlite } from "../../../../desktop/src/main/services/projects/readOnlySqlite";
import { resolveAdeLayout } from "../../../../desktop/src/shared/adeLayout";
import { removeTestTree } from "../../test/filesystem";
import { createEventBuffer } from "../../eventBuffer";
import { createDefaultLeadConfig } from "../../../../desktop/src/shared/lead";
import { SYNC_ROSTER_CHAT_PAGE_MAX, type SyncRosterProject } from "../../../../desktop/src/shared/types";
import { resolveMachineAdeLayout } from "../projects/machineLayout";
import { folderIsNotAnswering, readProjectFolderStates } from "../projects/projectFolderPresence";
import { deriveProjectId, ProjectRegistry } from "../projects/projectRegistry";
import { buildRosterSnapshot, type RosterProjectRecord, type RosterScopeRegistry } from "./rosterBuilder";
import {
  createSyncRosterFanout,
  createSyncRosterPeerState,
  pagedRosterProject,
  rosterChatsPage,
  ROSTER_DEBOUNCE_MS,
  ROSTER_PRIORITY_SNAPSHOT_CHATS,
} from "./syncRosterFanout";

const tempRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) await removeTestTree(dir);
  }
});

function createUnbootedProject(name: string): { rootPath: string; dbPath: string; record: RosterProjectRecord } {
  const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), `ade-roster-${name}-`));
  tempRoots.push(rootPath);
  const dbPath = resolveAdeLayout(rootPath).dbPath;
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      create table lanes (
        id text primary key,
        name text not null,
        color text,
        icon text,
        lane_type text,
        branch_ref text,
        worktree_path text,
        attached_root_path text,
        status text,
        archived_at text,
        created_at text
      );
      create table terminal_sessions (
        id text primary key,
        lane_id text not null,
        chat_session_id text,
        tool_type text,
        title text,
        status text,
        ended_at text,
        last_output_preview text,
        last_output_at text,
        pinned integer,
        exit_code integer,
        started_at text,
        archived_at text,
        resume_metadata_json text
      );
      insert into lanes (id, name, lane_type, worktree_path, status, created_at)
      values ('lane-1', 'Alpha', 'primary', '${rootPath.replaceAll("'", "''")}', 'active', '2026-01-01T00:00:00.000Z');
    `);
  } finally {
    db.close();
  }
  const record: RosterProjectRecord = {
    projectId: `proj-${name}`,
    rootPath,
    displayName: name,
    lastOpenedAt: Date.now(),
    catalogVisibility: "recent",
  };
  return { rootPath, dbPath, record };
}

const emptyScopeRegistry: RosterScopeRegistry = {
  getIfBooted: () => null,
  isOpenBlocked: () => false,
};

function insertChats(dbPath: string, ids: string[]) {
  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(dbPath);
  try {
    const insert = db.prepare(`
      insert into terminal_sessions (id, lane_id, tool_type, title, status, last_output_at, chat_session_id)
      values (?, 'lane-1', 'codex-chat', ?, 'running', ?, ?)
    `);
    ids.forEach((id, index) => insert.run(id, id, new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      id === "child" ? "identity" : null));
  } finally {
    db.close();
  }
}

describe("buildRosterSnapshot unbooted disk reads", () => {
  it("reads unbooted projects off-thread without blocking the event loop and caches unchanged DBs", async () => {
    const projectA = createUnbootedProject("a");
    const projectB = createUnbootedProject("b");
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(projectA.dbPath, past, past);
    fs.utimesSync(projectB.dbPath, past, past);
    const registry = { list: () => [projectA.record, projectB.record] };

    // A previous registry read returns an empty list after the new roster
    // has been cached. It must not evict the newer scan's projects.
    let finishListing!: (records: RosterProjectRecord[]) => void;
    const delayed = new Promise<RosterProjectRecord[]>((resolve) => { finishListing = resolve; });
    const older = buildRosterSnapshot({
      projectRegistry: { ...registry, listForRpc: () => delayed },
      scopeRegistry: emptyScopeRegistry,
    });

    // Confirm the event loop stays responsive while cold unbooted reads run:
    // `setImmediate` must fire BEFORE `buildRosterSnapshot` resolves.
    let immediateFiredDuringScan = false;
    setImmediate(() => {
      immediateFiredDuringScan = true;
    });

    const warnings: Array<{ event: string; meta: unknown }> = [];
    const first = await buildRosterSnapshot({
      projectRegistry: registry,
      scopeRegistry: emptyScopeRegistry,
      hostProjectId: "host",
      logger: { warn: (event, meta) => { warnings.push({ event, meta }); } },
    });
    expect(warnings).toEqual([]);
    expect(immediateFiredDuringScan).toBe(true);
    expect(first).toHaveLength(2);
    expect(first[0]?.lanes.map((lane) => lane.name)).toEqual(["Alpha"]);

    finishListing([]);
    expect(await older).toEqual([]);

    // Second scan with unchanged DB + WAL hits the freshness signature cache
    // and returns the memoized project object without re-opening SQLite.
    const second = await buildRosterSnapshot({
      projectRegistry: registry,
      scopeRegistry: emptyScopeRegistry,
      hostProjectId: "host",
    });
    expect(second[0]).toBe(first[0]);
    expect(second[1]).toBe(first[1]);
  });

  it("keeps an unavailable project listed without synchronous disk probes and restores its chats on recovery", async () => {
    const { record, dbPath } = createUnbootedProject("offline");
    insertChats(dbPath, ["recoverable"]);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-roster-home-"));
    tempRoots.push(home);
    const registry = new ProjectRegistry(resolveMachineAdeLayout({ ADE_HOME: home }));
    const rootPath = fs.realpathSync.native(record.rootPath);
    const projectId = deriveProjectId(rootPath);
    fs.writeFileSync(registry.path, JSON.stringify({ version: 2, projects: [{ ...record, rootPath, projectId }] }));
    registry.setFolderReadSkip((_, root) => folderIsNotAnswering(root));
    const scan = () => buildRosterSnapshot({ projectRegistry: registry, scopeRegistry: emptyScopeRegistry });

    // Only the folder probe fails. A second read would reach the real database.
    vi.spyOn(fs.promises, "stat").mockRejectedValueOnce(Object.assign(new Error("drive offline"), { code: "EIO" }));
    const stats = vi.spyOn(fs, "statSync");
    const offline = await scan();
    expect(offline).toMatchObject([{ projectId, lanes: [], chats: [] }]);
    expect(stats.mock.calls.some(([file]) => String(file).startsWith(rootPath + path.sep))).toBe(false);

    await readProjectFolderStates([{ rootPath }], { fresh: true });
    const [restored] = await scan();
    expect(restored.projectId).toBe(projectId);
    expect(restored.chats.map((chat) => chat.id)).toEqual(["recoverable"]);

    // Only previously visible work may survive a failure. An archived
    // session can still have a live runtime which reports activity.
    insertChats(dbPath, ["identity", "side"]);
    vi.stubEnv("ADE_HOME", home);
    vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", "abcdefghij");
    const { DatabaseSync } = loadNodeSqlite();
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("update terminal_sessions set chat_session_id = id where id = 'recoverable'");
      db.prepare("insert into lanes (id, name, lane_type, worktree_path, status) values ('cloud', 'Cloud', 'worktree', ?, 'active')").run(home);
    } finally {
      db.close();
    }
    const eventBuffer = createEventBuffer();
    const listSessions = vi.fn(async () => [
      { sessionId: "recoverable", status: "active" as const, sidecarResolved: true as const },
      { sessionId: "identity", status: "active" as const, sidecarResolved: true as const, identityKey: "cto" },
      { sessionId: "side", status: "active" as const, sidecarResolved: true as const, sideChatParentSessionId: "recoverable" },
    ]);
    let awaitingInput = false;
    let sourceLane = "lane-1";
    const runtime = { eventBuffer, agentChatService: {
      listSessions,
      getRosterWorkInMemory: () => ({ laneId: sourceLane, awaitingInput, lastActivityAt: "2026-01-01T00:00:00Z" }),
    } };
    const open = () => buildRosterSnapshot({
      projectRegistry: registry,
      scopeRegistry: { ...emptyScopeRegistry, getIfBooted: async () => ({ runtime }) },
    });
    expect((await open())[0]?.chats.map((chat) => chat.id)).toEqual(["recoverable"]);
    const asyncStats = vi.spyOn(fs.promises, "stat");
    asyncStats.mockRejectedValueOnce(Object.assign(new Error("drive offline"), { code: "EIO" }));
    await readProjectFolderStates([{ rootPath }], { fresh: true });
    asyncStats.mockClear();
    listSessions.mockClear();
    expect(await open()).toMatchObject([{ booted: true, runningCount: 1,
      chats: [{ id: "recoverable", chatSessionId: "recoverable", laneId: "cloud", status: "running" }] }]);
    sourceLane = "cloud";
    expect((await open())[0]?.chats).toEqual([]);
    sourceLane = "lane-1";
    awaitingInput = true;
    expect(await open()).toMatchObject([{ runningCount: 0, attentionCount: 1, chats: [{ status: "awaiting" }] }]);
    eventBuffer.push({ timestamp: new Date().toISOString(), category: "runtime",
      payload: { type: "terminal_session_changed", event: { sessionId: "recoverable", reason: "meta-updated" } } });
    expect(await open()).toMatchObject([{ booted: true, lanes: [], chats: [] }]);
    expect(listSessions).not.toHaveBeenCalled();
    expect(asyncStats.mock.calls.some(([file]) => String(file).startsWith(rootPath + path.sep))).toBe(false);
  });

  it("leaves filesystem capacity for another drive across overlapping lists and timed-out probes", async () => {
    const drive = process.platform === "win32" ? "Q:\\" : process.platform === "darwin" ? "/Volumes/roster" : "/mnt/roster";
    const stalled = [1, 2, 3, 4].map((n) => ({ rootPath: path.join(drive, "offline-" + n) }));
    const healthy = { rootPath: process.platform === "win32" ? "R:\\online" : "/online" };
    const directory = { isDirectory: () => true } as fs.Stats;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let stuck = 0;
    vi.useFakeTimers();
    try {
      vi.spyOn(fs.promises, "stat").mockImplementation((async (file: fs.PathLike) => {
        if (file !== healthy.rootPath) {
          stuck++;
          await gate;
        }
        return directory;
      }) as typeof fs.promises.stat);
      const list = () => readProjectFolderStates([healthy, ...stalled], { fresh: true });
      const first = list();
      const second = list();
      await vi.advanceTimersByTimeAsync(300);
      for (const states of await Promise.all([first, second])) {
        expect(states).toEqual(["present", "unknown", "unknown", "unknown", "unknown"]);
      }
      expect(stalled.every(({ rootPath }) => folderIsNotAnswering(rootPath))).toBe(true);
      const retry = readProjectFolderStates(stalled, { fresh: true });
      await vi.advanceTimersByTimeAsync(300);
      expect(await retry).toEqual(Array(4).fill("unknown"));
      expect(stuck).toBe(1);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(await list()).toEqual(Array(5).fill("present"));
    } finally {
      release();
      vi.useRealTimers();
    }

    // A blocked parent probe leaves the local drive reachable via a real
    // child. Only the mocked parent sees the synthetic drive.
    const local = { rootPath: fs.mkdtempSync(path.join(os.tmpdir(), "ade-roster-batch-")) };
    tempRoots.push(local.rootPath);
    const folders = Array.from({ length: 12 }, (_, i) => {
      const rootPath = path.join(local.rootPath, "project " + i);
      fs.mkdirSync(rootPath);
      return { rootPath };
    });
    folders.push({ rootPath: path.join(local.rootPath, "missing") });
    const remote = process.platform === "win32" && local.rootPath.toUpperCase().startsWith("Q:")
      ? { rootPath: "R:\\offline" } : stalled[0];
    let unblock!: () => void;
    const pending = new Promise<void>((resolve) => { unblock = resolve; });
    vi.mocked(fs.promises.stat).mockClear().mockImplementation(async () => {
      await pending;
      throw Object.assign(new Error("drive offline"), { code: "EIO" });
    });
    const hanging = readProjectFolderStates([remote], { fresh: true });
    try {
      const checkLocal = () => readProjectFolderStates(folders, { fresh: true, budgetMs: 3_000 });
      const expected = [...Array(12).fill("present"), "unknown"];
      expect(await Promise.all([checkLocal(), checkLocal()])).toEqual([expected, expected]);
      expect(await checkLocal()).toEqual(expected);
      expect(fs.promises.stat).toHaveBeenCalledTimes(1);
    } finally {
      unblock();
      await hanging;
      await new Promise((resolve) => setImmediate(resolve));
    }
  });

  it("reads cold and newly visible chat metadata without synchronous file calls or exposing hidden chats", async () => {
    const { rootPath, dbPath, record } = createUnbootedProject("sidecars");
    const dir = resolveAdeLayout(rootPath).chatSessionsDir;
    fs.mkdirSync(dir, { recursive: true });
    const ids = Array.from({ length: 12 }, (_, i) => `chat-${i}`);
    insertChats(dbPath, ["missing", "corrupt", "identity", "child", "side", ...ids]);
    const write = (id: string, data: object) => fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(data));
    fs.writeFileSync(path.join(dir, "corrupt.json"), "{");
    write("identity", { identityKey: "cto", awaitingInput: true });
    write("side", { sideChatParentSessionId: "chat-0", awaitingInput: true });
    for (const id of ids) write(id, { provider: "codex", model: id });
    write("chat-0", { awaitingInput: true, eventSequence: 42, historyGeneration: 3, sideChatSessionId: "side", sideChatTurnsBehind: 2 });
    // The file precedes its database row, so the folder stays unchanged on extension.
    write("later", { provider: "codex", model: "later" });
    // Make the next SQLite write distinct even with the advanced sidecar clock.
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(dbPath, past, past);
    const realNow = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 60_000);
    const stats = vi.spyOn(fs, "statSync");
    const reads = vi.spyOn(fs, "readFileSync");
    const asyncStats = vi.spyOn(fs.promises, "stat");
    const args = { projectRegistry: { list: () => [record] }, scopeRegistry: emptyScopeRegistry, hostProjectId: "host" };
    const blocked = await buildRosterSnapshot({
      ...args, scopeRegistry: { ...emptyScopeRegistry, isOpenBlocked: () => true },
    });
    expect(blocked[0]?.chats).toEqual([]);
    expect(asyncStats.mock.calls.some(([file]) => String(file).startsWith(dir))).toBe(false);

    const [first] = await buildRosterSnapshot(args);
    expect(first.chats.map((chat) => chat.id)).toEqual([...ids].reverse().concat("corrupt", "missing"));
    expect(first).toMatchObject({ runningCount: 0, attentionCount: 1 });
    expect(first.chats.find((chat) => chat.id === "chat-0")).toMatchObject({
      status: "awaiting", maxSequence: 42, historyGeneration: 3, sideChatSessionId: "side", sideChatTurnsBehind: 2,
    });
    expect(first.chats[0]).toMatchObject({ provider: "codex", model: "chat-11" });
    insertChats(dbPath, ["later"]);
    const [next] = await buildRosterSnapshot(args);
    expect(next.chats.find((chat) => chat.id === "later")).toMatchObject({ model: "later" });
    expect(next.chats.filter((chat) => chat.id !== "later")).toEqual(first.chats);
    expect(stats.mock.calls.some(([file]) => String(file).startsWith(dir))).toBe(false);
    expect(reads.mock.calls.some(([file]) => String(file).startsWith(dir))).toBe(false);
  });

  it("lets a newer scan finish while an earlier metadata read is pending and keeps the newer snapshot", async () => {
    const { rootPath, dbPath, record } = createUnbootedProject("overlap");
    const dir = resolveAdeLayout(rootPath).chatSessionsDir;
    fs.mkdirSync(dir, { recursive: true });
    insertChats(dbPath, ["one"]);
    const file = path.join(dir, "one.json");
    fs.writeFileSync(file, JSON.stringify({ model: "old" }));
    const realNow = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 60_000);
    let signal!: () => void;
    let resume!: () => void;
    const started = new Promise<void>((resolve) => { signal = resolve; });
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const read = fs.promises.readFile;
    let pause = true;
    vi.spyOn(fs.promises, "readFile").mockImplementation(async (target, options) => {
      const data = await read(target, options);
      if (target === file && pause) {
        pause = false;
        signal();
        await gate;
      }
      return data;
    });
    const scan = () => buildRosterSnapshot({
      projectRegistry: { list: () => [record] }, scopeRegistry: emptyScopeRegistry, hostProjectId: "host",
    });
    const older = scan();
    try {
      expect(await Promise.race([started.then(() => true), older.then(() => false)])).toBe(true);
      fs.writeFileSync(file, JSON.stringify({ model: "newer" }));
      expect((await scan())[0]?.chats[0]?.model).toBe("newer");
    } finally {
      resume();
      await older;
    }
    expect((await older)[0]?.chats[0]?.model).toBe("old");
    expect((await scan())[0]?.chats[0]?.model).toBe("newer");
  });

  it("invalidates the freshness cache on a SQLite write and leaves no handles open", async () => {
    const projectA = createUnbootedProject("write-a");
    const scan = () => buildRosterSnapshot({
      projectRegistry: { list: () => [projectA.record] },
      scopeRegistry: emptyScopeRegistry,
      hostProjectId: "host",
    });
    // Model a filesystem tick spanning both commits, regardless of runner speed.
    const tick = Math.floor(Date.now() / 1000);
    fs.utimesSync(projectA.dbPath, tick, tick);
    const clock = vi.spyOn(Date, "now").mockReturnValue(tick * 1000);
    const first = await scan();
    expect(first[0]?.lanes.map((lane) => lane.name)).toEqual(["Alpha"]);
    expect((await scan())[0]).not.toBe(first[0]);

    const { DatabaseSync } = loadNodeSqlite();
    const db = new DatabaseSync(projectA.dbPath);
    try {
      db.exec(`
        insert into lanes (id, name, lane_type, worktree_path, status, created_at)
        values ('lane-2', 'Beta', 'worktree', '${projectA.rootPath.replaceAll("'", "''")}', 'active', '2026-01-02T00:00:00.000Z');
      `);
    } finally {
      db.close();
    }

    // Closing the writer checkpoints the WAL. Advancing time alone must
    // never turn an earlier unsettled read into a valid cache hit.
    fs.utimesSync(projectA.dbPath, tick, tick);
    clock.mockImplementation(() => new Date().getTime() + 60_000);
    const second = await scan();
    expect(second[0]?.lanes.map((lane) => lane.name).sort()).toEqual(["Alpha", "Beta"]);
    expect((await scan())[0]).toBe(second[0]);
  });

  it("handles missing databases cleanly without throwing", async () => {
    const missingRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-roster-missing-"));
    tempRoots.push(missingRoot);
    const record: RosterProjectRecord = {
      projectId: "proj-missing",
      rootPath: missingRoot,
      displayName: "missing",
      lastOpenedAt: Date.now(),
      catalogVisibility: "recent",
    };
    const snapshot = await buildRosterSnapshot({
      projectRegistry: { list: () => [record] },
      scopeRegistry: emptyScopeRegistry,
      hostProjectId: "host",
    });
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0]?.lanes).toEqual([]);
  });

  it("keeps the intermediate parent on the first roster and on later pages with self-linked chat IDs", () => {
    const idle = { laneId: "L", status: "idle" } as const;
    const project: SyncRosterProject = {
      projectId: "p", displayName: "P", booted: true, runningCount: 0, attentionCount: 0, lanes: [],
      chats: [
        { ...idle, id: "lead", lead: createDefaultLeadConfig() },
        ...Array.from({ length: ROSTER_PRIORITY_SNAPSHOT_CHATS }, (_, i) => ({
          ...idle, id: `recent-${i}`, lastActivityAt: "2026-12-03",
        })),
        { ...idle, id: "worker", chatSessionId: "worker", orchestrationParentSessionId: "middle", lastActivityAt: "2026-12-02" },
        { ...idle, id: "middle", chatSessionId: "middle", launchedBySessionId: "lead", lastActivityAt: "2026-12-01" },
      ],
    };
    const exact = rosterChatsPage([project], { projectId: "p", ids: ["worker"] });
    expect(exact.chats.map((chat) => chat.id)).toEqual(["worker"]);
    const named = rosterChatsPage([project], { projectId: "p", ids: ["worker"], includeAncestors: true });
    expect(named.chats.map((chat) => chat.id)).toEqual(["worker", "middle", "lead"]);
    const page = rosterChatsPage([project], { projectId: "p", limit: 1 });
    expect(page.chats.map((chat) => chat.id)).toEqual(["worker", "middle"]);
    expect(page.next?.id).toBe("worker");
    const stale = { ...project, chats: project.chats.map((chat) =>
      chat.id === "worker" ? { ...chat, chatSessionId: "removed" } : chat) };
    expect(rosterChatsPage([stale], { projectId: "p", limit: 1 }).chats.map((chat) => chat.id)).toEqual(["worker", "middle"]);
    const live = pagedRosterProject({ ...project, runningCount: 1, chats: project.chats.map((chat) =>
      chat.id === "worker" ? { ...chat, status: "running" } : chat) });
    expect(live.chats.map((chat) => chat.id)).toEqual(expect.arrayContaining(["lead", "middle", "worker"]));
    expect(live.chatTotal).toBe(project.chats.length);
  });

  it("bounds extra parent summaries without crowding out named chats", () => {
    const project: SyncRosterProject = {
      projectId: "p", displayName: "P", booted: true, runningCount: 0, attentionCount: 0, lanes: [],
      chats: Array.from({ length: SYNC_ROSTER_CHAT_PAGE_MAX + 4 }, (_, i) => ({
        id: String(i), launchedBySessionId: String(i + 1), laneId: "L", status: "idle" as const,
      })),
    };
    const last = String(project.chats.length - 1);
    const page = rosterChatsPage([project], { projectId: "p", ids: ["0", last], includeAncestors: true });
    expect(page.chats).toHaveLength(SYNC_ROSTER_CHAT_PAGE_MAX + 2);
    expect(page.chats.map((chat) => chat.id)).toContain(last);
    expect(page.hasMore).toBe(false);
  });

  it("emits startedAt, launchedBySessionId, awaitingOwnWorkAt, turnOpenWorkCount (including 0) and a peer's reportingTakenOver on SyncRosterChat", async () => {
    const project = createUnbootedProject("w51-wire");
    const { DatabaseSync } = loadNodeSqlite();
    const db = new DatabaseSync(project.dbPath);
    try {
      db.exec(`
        insert into terminal_sessions (id, lane_id, tool_type, title, status, started_at, last_output_at)
        values
          ('chat-running', 'lane-1', 'claude-chat', 'Running', 'running', '2026-12-09T09:00:00.000Z', '2026-12-09T11:55:00.000Z'),
          ('chat-coord', 'lane-1', 'claude-chat', 'Coordinator', 'running', '2026-12-09T09:05:00.000Z', '2026-12-09T11:56:00.000Z'),
          ('chat-awaiting', 'lane-1', 'claude-chat', 'Awaiting', 'running', '2026-12-09T09:10:00.000Z', '2026-12-09T11:57:00.000Z'),
          ('chat-sidecar', 'lane-1', 'codex-chat', 'Sidecar Child', 'running', '2026-12-09T09:15:00.000Z', '2026-12-09T11:58:00.000Z'),
          ('chat-watch', 'lane-1', 'codex-chat', 'Watching', 'running', '2026-12-09T09:16:00.000Z', '2026-12-09T11:58:00.000Z'),
          ('cli-child', 'lane-1', 'claude', 'CLI Child', 'running', '2026-12-09T09:20:00.000Z', '2026-12-09T11:59:00.000Z');
        update terminal_sessions
        set resume_metadata_json = '{"launchedBySessionId":"chat-coord"}'
        where id = 'cli-child';
      `);
    } finally {
      db.close();
    }
    const chatSessionsDir = resolveAdeLayout(project.rootPath).chatSessionsDir;
    fs.mkdirSync(chatSessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(chatSessionsDir, "chat-sidecar.json"),
      JSON.stringify({
        provider: "codex", launchedBySessionId: "chat-coord",
        spawnKind: "peer", orchestrationParentSessionId: "chat-coord", reportingTakenOver: true,
      }),
      "utf8",
    );

    const activePrWatch = { startedAt: "2026-12-09T11:55:00.000Z", githubPrNumber: 88, count: 3, shipCount: 1 };
    const limit = {
      provider: "codex", state: "armed", fireAt: "2026-12-09T12:15:00.000Z", resetAt: null, attempts: 1,
      updatedAt: "2026-12-09T11:58:00.000Z",
    } as const;
    const usageLimitResume = { ...limit, providerDetail: "Limit message", alternateAccount: { label: "Other" } };
    const bootedScopeRegistry: RosterScopeRegistry = {
      isOpenBlocked: () => false,
      getIfBooted: (projectId) => projectId !== project.record.projectId ? null : Promise.resolve({
        runtime: {
          ptyService: {
            hasLivePty: (id) => id === "cli-child",
            getSignInNeed: () => ({ since: "2026-12-09T11:59:00.000Z" }),
          },
          agentChatService: {
            listSessions: async () => [],
            listRosterLiveSessions: async () => [
              {
                sessionId: "chat-running",
                status: "active",
                activePrWatch,
                startedAt: "2026-12-09T09:00:00.000Z",
                currentTurnStartedAt: "2026-12-09T11:54:00.000Z",
                turnOpenWorkCount: 0,
                awaitingOwnWorkAt: "2026-12-09T11:50:00.000Z", // suppressed while running
                launchedBySessionId: "chat-coord",
                spawnKind: "peer",
                orchestrationParentSessionId: "chat-coord",
                reportingTakenOver: false,
                sidecarResolved: true,
              },
              {
                sessionId: "chat-coord",
                status: "idle",
                startedAt: "2026-12-09T09:05:00.000Z",
                awaitingOwnWorkAt: "2026-12-09T11:56:30.000Z",
                turnOpenWorkCount: 0, // suppressed while idle
                sidecarResolved: true,
              },
              {
                sessionId: "chat-awaiting",
                status: "active",
                activePrWatch,
                awaitingInput: true,
                currentTurnStartedAt: "2026-12-09T11:57:00.000Z",
                turnOpenWorkCount: 0, // suppressed while awaiting input
                sidecarResolved: true,
              },
              {
                sessionId: "chat-watch", status: "idle", activePrWatch, usageLimitResume, sidecarResolved: true,
                activeBackgroundTaskCount: 1, backgroundWork: { workingCount: 0, monitoringCount: 1 },
              },
            ],
          },
        },
      }),
    };

    const snapshot = await buildRosterSnapshot({
      projectRegistry: { list: () => [project.record] },
      scopeRegistry: bootedScopeRegistry,
      hostProjectId: project.record.projectId,
    });
    const byId = new Map(snapshot[0]?.chats.map((chat) => [chat.id, chat]) ?? []);

    expect(byId.get("chat-running")?.startedAt).toBe("2026-12-09T09:00:00.000Z");
    expect(byId.get("chat-running")?.launchedBySessionId).toBe("chat-coord");
    expect(byId.get("chat-running")?.turnOpenWorkCount).toBe(0);
    expect(byId.get("chat-running")?.awaitingOwnWorkAt).toBeUndefined();

    expect(byId.get("chat-coord")?.startedAt).toBe("2026-12-09T09:05:00.000Z");
    expect(byId.get("chat-coord")?.awaitingOwnWorkAt).toBe("2026-12-09T11:56:30.000Z");
    expect(byId.get("chat-coord")?.turnOpenWorkCount).toBeUndefined();

    expect(byId.get("chat-awaiting")?.status).toBe("awaiting");
    expect(byId.get("chat-awaiting")?.turnOpenWorkCount).toBeUndefined();
    expect(byId.get("chat-awaiting")?.restingPrWatch).toBeUndefined();
    expect(byId.get("chat-running")?.restingPrWatch).toBeUndefined();
    expect(byId.get("chat-watch")?.usageLimitResume).toEqual(limit);
    expect(byId.get("chat-watch")).toMatchObject({
      status: "running", restingPrWatch: activePrWatch, backgroundWork: { workingCount: 0, monitoringCount: 1 },
    });

    expect(byId.get("chat-sidecar")?.startedAt).toBe("2026-12-09T09:15:00.000Z");
    expect(byId.get("chat-sidecar")?.launchedBySessionId).toBe("chat-coord");

    // Without the mark, the phone takes a Lead's peer out of its crew.
    expect(byId.get("chat-running")?.reportingTakenOver).toBe(false);
    expect(byId.get("chat-sidecar")?.reportingTakenOver).toBe(true);
    expect(byId.get("chat-coord")).not.toHaveProperty("reportingTakenOver");

    expect(byId.get("cli-child")).toMatchObject({ status: "awaiting", attentionMessage: "Sign in needed" });
    expect(byId.get("cli-child")?.startedAt).toBe("2026-12-09T09:20:00.000Z");
    expect(byId.get("cli-child")?.launchedBySessionId).toBe("chat-coord");
  });
});

describe("roster delivery across overlapping builds", () => {
  function projects(version: string): SyncRosterProject[] {
    return [{
      projectId: "p", displayName: version, booted: true, runningCount: 0, attentionCount: 0, lanes: [],
      chats: [
        ...Array.from({ length: ROSTER_PRIORITY_SNAPSHOT_CHATS }, (_, i) => ({
          id: `head-${i}`, laneId: "lane", status: "idle" as const, lastActivityAt: "2026-01-02",
        })),
        { id: version, laneId: "lane", status: "idle", lastActivityAt: "2026-01-01" },
      ],
    }];
  }

  it.each(["full", "paged", "priority", "resume", "in-place", "handoff", "empty"])(
    "keeps the newer delivery and pages when a slow %s build finishes last",
    async (mode) => {
      vi.useFakeTimers();
      const peer = createSyncRosterPeerState();
      let finish!: (result: SyncRosterProject[]) => void;
      const slow = new Promise<SyncRosterProject[]>((resolve) => { finish = resolve; });
      const latest = mode === "empty" ? [] : projects("new");
      const sent: Array<{ type: string; payload: { seq: number }; requestId?: string | null }> = [];
      let next = Promise.resolve(projects("initial"));
      const fanout = createSyncRosterFanout({
        provider: { buildSnapshot: () => next },
        subscribers: () => peer.rosterSubscribed ? [peer] : [],
        send: (_peer, type, payload, requestId) => {
          sent.push({ type, payload, requestId });
          return true;
        },
        resumeIdentity: () => "device-" + mode,
        acceptsChatPages: () => mode === "paged",
        acceptsPrioritySnapshot: () => mode === "priority",
        isDisposed: () => false,
        logger: { warn() {} },
        buildFailedLogEvent: "test",
      });
      try {
        let since: number | undefined;
        if (mode === "resume" || mode === "in-place") {
          await fanout.subscribe(peer, "initial");
          since = peer.rosterSeq;
          if (mode === "resume") fanout.unsubscribe(peer);
          sent.length = 0;
        }
        next = slow;
        if (mode === "handoff") peer.rosterSubscribed = true;
        const pending = mode === "handoff" ? fanout.reprimePeers([peer]) : fanout.subscribe(peer, "start", since);
        next = Promise.resolve(latest);
        fanout.markDirty();
        await vi.advanceTimersByTimeAsync(ROSTER_DEBOUNCE_MS);
        expect(sent).toHaveLength(1);
        const delivered = sent[0].payload.seq;
        if (mode === "in-place") {
          expect(sent[0].payload).toMatchObject({ changed: [{ displayName: "new" }] });
        } else {
          expect(sent[0].payload).toMatchObject({ projects: mode === "empty" ? [] : [{ displayName: "new" }] });
        }
        finish(projects("old"));
        await pending;
        if (mode === "handoff") {
          expect(sent).toHaveLength(1);
        } else {
          expect(sent.slice(1)).toEqual([{ type: "roster_delta", payload: { seq: delivered + 1 }, requestId: "start" }]);
        }
        const expected = mode === "empty" ? [] : ["new"];
        const page = await fanout.chatPage({ projectId: "p" });
        const named = await fanout.chatPage({ projectId: "p", ids: ["old", "new"] });
        expect(page.chats.map((chat) => chat.id)).toEqual(expected);
        expect(named.chats.map((chat) => chat.id)).toEqual(expected);
      } finally {
        fanout.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("does not answer a cancelled subscription on a re-subscribed peer", async () => {
    const peer = createSyncRosterPeerState();
    const pending: Array<(rows: SyncRosterProject[]) => void> = [];
    const replies: Array<string | null | undefined> = [];
    const fanout = createSyncRosterFanout({
      provider: { buildSnapshot: () => new Promise((resolve) => pending.push(resolve)) },
      subscribers: () => peer.rosterSubscribed ? [peer] : [],
      send: (_peer, _type, _payload, requestId) => { replies.push(requestId); return true; },
      isDisposed: () => false,
      logger: { warn() {} },
      buildFailedLogEvent: "test",
    });
    try {
      const old = fanout.subscribe(peer, "old");
      fanout.unsubscribe(peer);
      const fresh = fanout.subscribe(peer, "new");
      pending[0](projects("old"));
      await old;
      expect(replies).toEqual([]);
      pending[1](projects("new"));
      await fresh;
      expect(replies).toEqual(["new"]);
    } finally {
      fanout.dispose();
    }
  });

  it("retains archived historical Cursor chat rows as top-level roster chats", async () => {
    const project = createUnbootedProject("cursor-archived");
    const { DatabaseSync } = loadNodeSqlite();
    const db = new DatabaseSync(project.dbPath);
    try {
      db.prepare(`
        insert into terminal_sessions (id, lane_id, tool_type, title, status, last_output_at)
        values ('cursor-old-1', 'lane-1', 'cursor', 'Old Cursor chat', 'completed', '2026-01-01T00:00:00.000Z')
      `).run();
    } finally {
      db.close();
    }
    const snapshot = await buildRosterSnapshot({
      projectRegistry: { list: () => [project.record] },
      scopeRegistry: emptyScopeRegistry,
    });
    expect(snapshot[0]?.chats.map((chat) => ({ id: chat.id, toolType: chat.toolType }))).toEqual([
      { id: "cursor-old-1", toolType: "cursor" },
    ]);
  });
});
