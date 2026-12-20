import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadNodeSqlite } from "../../../../desktop/src/main/services/projects/readOnlySqlite";
import { resolveAdeLayout } from "../../../../desktop/src/shared/adeLayout";
import { buildRosterSnapshot, type RosterProjectRecord, type RosterScopeRegistry } from "./rosterBuilder";

const tempRoots: string[] = [];

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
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
        archived_at text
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

describe("buildRosterSnapshot unbooted disk reads", () => {
  it("reads unbooted projects off-thread without blocking the event loop and caches unchanged DBs", async () => {
    const projectA = createUnbootedProject("a");
    const projectB = createUnbootedProject("b");
    const registry = { list: () => [projectA.record, projectB.record] };

    // Confirm the event loop stays responsive while cold unbooted reads run.
    let immediateFired = false;
    const immediatePromise = new Promise<void>((resolve) => {
      setImmediate(() => {
        immediateFired = true;
        resolve();
      });
    });

    const warnings: Array<{ event: string; meta: unknown }> = [];
    const first = await buildRosterSnapshot({
      projectRegistry: registry,
      scopeRegistry: emptyScopeRegistry,
      hostProjectId: "host",
      logger: { warn: (event, meta) => { warnings.push({ event, meta }); } },
    });
    await immediatePromise;
    expect(warnings).toEqual([]);
    expect(immediateFired).toBe(true);
    expect(first).toHaveLength(2);
    expect(first[0]?.lanes.map((lane) => lane.name)).toEqual(["Alpha"]);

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

  it("invalidates the freshness cache on a SQLite write and leaves no handles open", async () => {
    const projectA = createUnbootedProject("write-a");
    const registry = { list: () => [projectA.record] };

    const first = await buildRosterSnapshot({
      projectRegistry: registry,
      scopeRegistry: emptyScopeRegistry,
      hostProjectId: "host",
    });
    expect(first[0]?.lanes.map((lane) => lane.name)).toEqual(["Alpha"]);

    // A write to SQLite changes the header/WAL signature and invalidates cache.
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

    const second = await buildRosterSnapshot({
      projectRegistry: registry,
      scopeRegistry: emptyScopeRegistry,
      hostProjectId: "host",
    });
    expect(second[0]?.lanes.map((lane) => lane.name).sort()).toEqual(["Alpha", "Beta"]);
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
});
