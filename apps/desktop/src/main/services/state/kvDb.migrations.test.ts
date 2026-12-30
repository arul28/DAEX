import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type * as SQLite from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { constrainSqliteMaxPages } from "../../../test/faultInjection";
import { createLaneWorktreeLockService, LaneWorktreeLockedError } from "../lanes/laneWorktreeLockService";
import { processStartId } from "../shared/lockFile";
import { pathKey } from "../shared/pathCompare";
import { classifySqliteOpenError, makeCrrAwareDb, openKvDb, packSchemaFastPathUserVersion } from "./kvDb";
import { getKvDbSchemaFingerprint } from "./kvDbSchemaFingerprint";
import { isCrsqliteAvailable, resolveCrsqliteExtensionPath } from "./crsqliteExtension";
import { computeKvDbSchemaFingerprintFromRepo } from "../../../../../../scripts/build/kvDbSchemaFingerprint";
import { listDrafts } from "../chat/draftService";
import { createSessionService } from "../sessions/sessionService";

const require = createRequire(import.meta.url);

type RawDb = {
  exec: (sql: string) => void;
  prepare: (sql: string) => { run: (...params: unknown[]) => void };
  close: () => void;
};

function createLogger() {
  return {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  } as any;
}

function listColumnNames(db: Awaited<ReturnType<typeof openKvDb>>, table: string): string[] {
  const rows = db.all<{ name: string }>(`pragma table_info(${table})`);
  return rows.map((row) => String(row.name ?? "")).filter(Boolean);
}

function makeDbPath(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return path.join(root, ".ade", "kv.sqlite");
}

function isFts4Available(rawDb: RawDb): boolean {
  try {
    rawDb.exec("create virtual table if not exists temp.__ade_fts4_probe using fts4(content)");
    rawDb.exec("drop table if exists temp.__ade_fts4_probe");
    return true;
  } catch {
    return false;
  }
}

function expectTables(db: Awaited<ReturnType<typeof openKvDb>>, tables: readonly string[]): void {
  for (const table of tables) {
    const hit = db.get<{ name: string }>(
      "select name from sqlite_master where type = 'table' and name = ? limit 1",
      [table],
    );
    expect(hit?.name).toBe(table);
  }
}

function expectIndexes(db: Awaited<ReturnType<typeof openKvDb>>, indexes: readonly string[]): void {
  for (const indexName of indexes) {
    const hit = db.get<{ name: string }>(
      "select name from sqlite_master where type = 'index' and name = ? limit 1",
      [indexName],
    );
    expect(hit?.name).toBe(indexName);
  }
}

describe("kvDb migrations - legacy upgrade paths", () => {
  it("marks pre-integration usage rows local-only when adding the analytics export column", async () => {
    const dbPath = makeDbPath("ade-kvdb-usage-analytics-legacy-");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (path: string) => RawDb };
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      create table usage_events (
        id text primary key,
        project_id text not null,
        client_surface text not null,
        action text not null,
        feature text not null,
        session_id text,
        occurred_at text not null
      );
      insert into usage_events values (
        '11111111-1111-4111-8111-111111111111',
        'project-1',
        'desktop',
        'chat.send',
        'chat',
        'session-1',
        '2026-07-12T12:00:00.000Z'
      );
    `);
    rawDb.close();

    const db = await openKvDb(dbPath, createLogger());
    try {
      expect(listColumnNames(db, "usage_events")).toContain("analytics_exported_at");
      expect(db.get<{ value: string }>(
        "select analytics_exported_at as value from usage_events where id = ?",
        ["11111111-1111-4111-8111-111111111111"],
      )?.value).toBe("pre_analytics");
    } finally {
      db.close();
    }
  });

  it("drops legacy unified_memories FTS4 schema before retrofit passes run", async () => {
    const dbPath = makeDbPath("ade-kvdb-legacy-memory-");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (path: string) => RawDb };
    const rawDb = new DatabaseSync(dbPath);
    if (!isFts4Available(rawDb)) {
      rawDb.close();
      return;
    }

    const now = "2026-05-22T00:00:00.000Z";
    rawDb.exec(`
      create table projects (
        id text primary key,
        root_path text not null,
        display_name text not null,
        default_base_ref text not null,
        created_at text not null,
        last_opened_at text not null
      );
      insert into projects values ('project-1', '/repo', 'ADE', 'main', '${now}', '${now}');

      create table unified_memories (
        id text primary key,
        project_id text not null,
        scope text not null,
        scope_owner_id text,
        tier integer not null default 2,
        category text not null,
        content text not null,
        importance text not null default 'medium',
        confidence real not null default 1.0,
        observation_count integer not null default 1,
        status text not null default 'promoted',
        source_type text not null default 'agent',
        source_id text,
        source_session_id text,
        source_pack_key text,
        source_run_id text,
        file_scope_pattern text,
        agent_id text,
        pinned integer not null default 0,
        access_score real not null default 0,
        composite_score real not null default 0,
        write_gate_reason text,
        dedupe_key text not null default '',
        created_at text not null,
        updated_at text not null,
        last_accessed_at text not null,
        access_count integer not null default 0,
        promoted_at text
      );
      insert into unified_memories(
        id, project_id, scope, category, content, created_at, updated_at, last_accessed_at
      ) values ('mem-1', 'project-1', 'project', 'note', 'hello', '${now}', '${now}', '${now}');

      create virtual table unified_memories_fts using fts4(
        content,
        content='unified_memories'
      );
      create trigger unified_memories_fts_ai after insert on unified_memories begin
        insert into unified_memories_fts(rowid, content) values (new.rowid, new.content);
      end;
      create trigger unified_memories_fts_au after update on unified_memories begin
        insert into unified_memories_fts(unified_memories_fts, rowid, content) values ('delete', old.rowid, old.content);
        insert into unified_memories_fts(rowid, content) values (new.rowid, new.content);
      end;
      create trigger unified_memories_fts_bd before delete on unified_memories begin
        insert into unified_memories_fts(unified_memories_fts, rowid, content) values ('delete', old.rowid, old.content);
      end;
      create trigger unified_memories_fts_bu before update on unified_memories begin
        insert into unified_memories_fts(unified_memories_fts, rowid, content) values ('delete', old.rowid, old.content);
      end;
    `);
    rawDb.close();

    const db = await openKvDb(dbPath, createLogger());
    try {
      expect(db.get("select 1 as present from sqlite_master where name = 'unified_memories' limit 1")).toBeNull();
      expect(db.get("select 1 as present from sqlite_master where name = 'unified_memories_fts' limit 1")).toBeNull();
      expect(
        db.get<{ count: number }>(
          "select count(1) as count from sqlite_master where name like 'unified_memories_fts_%'",
        )?.count,
      ).toBe(0);
      expect(db.get<{ count: number }>("select count(1) as count from projects")?.count).toBe(1);
    } finally {
      db.close();
    }
  });

  it("drops retired execution tables and their terminal sessions on upgrade", async () => {
    const dbPath = makeDbPath("ade-kvdb-retired-execution-");
    const first = await openKvDb(dbPath, createLogger());
    first.run(
      `insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at)
       values (?, ?, ?, ?, ?, ?)`,
      ["project-1", "/repo", "ADE", "main", "2026-07-27T00:00:00.000Z", "2026-07-27T00:00:00.000Z"],
    );
    first.run(
      `insert into lanes(id, project_id, name, description, base_ref, branch_ref, worktree_path, status, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ["lane-1", "project-1", "main", "", "main", "main", "/repo", "active", "2026-07-27T00:00:00.000Z"],
    );
    first.run(
      `insert into terminal_sessions(
         id, lane_id, tracked, tool_type, pinned, manually_named, title, started_at,
         transcript_path, status
       ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ["session-1", "lane-1", 1, "run-shell", 0, 0, "Legacy", "2026-07-27T00:00:00.000Z", "/tmp/legacy.log", "completed"],
    );
    first.close();

    const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (path: string) => RawDb };
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      create table process_definitions (id text primary key);
      create table process_runtime (id text primary key);
      create table process_runs (id text primary key);
      create table stack_buttons (id text primary key);
    `);
    rawDb.close();

    const reopened = await openKvDb(dbPath, createLogger());
    try {
      for (const table of ["process_definitions", "process_runtime", "process_runs", "stack_buttons"]) {
        expect(
          reopened.get("select 1 as present from sqlite_master where type = 'table' and name = ? limit 1", [table]),
        ).toBeNull();
      }
      expect(reopened.get("select 1 as present from terminal_sessions where id = ?", ["session-1"])).toBeNull();
    } finally {
      reopened.close();
    }
  });

  it("recreates sync_peer_changeset_watermarks when it still has the single-column primary key", async () => {
    // v1 keyed the table by peer_device_id alone, so a device's row for one
    // host site overwrote its row for another — and the upsert could not name
    // the site as a conflict target at all. The table is local-only send
    // bookkeeping, so the migration just drops it; the cost is one extra
    // changeset replay per peer.
    const dbPath = makeDbPath("ade-kvdb-peer-watermark-pk-");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (path: string) => RawDb };
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      create table sync_peer_changeset_watermarks (
        peer_device_id text primary key,
        host_site_id text not null,
        db_version integer not null,
        updated_at text not null
      );
      insert into sync_peer_changeset_watermarks
        values ('device-1', 'site-a', 60210853, '2026-09-09T00:00:00.000Z');
    `);
    rawDb.close();

    const db = await openKvDb(dbPath, createLogger());
    try {
      const pkColumns = db.all<{ name: string; pk: number }>("pragma table_info(sync_peer_changeset_watermarks)")
        .filter((row) => Number(row.pk) > 0)
        .map((row) => String(row.name))
        .sort();
      expect(pkColumns).toEqual(["host_site_id", "peer_device_id"]);
      // The stale rows go with the old table: they were written under a key
      // that could not distinguish host sites, so none of them is evidence of
      // a delivery to any particular one.
      expect(db.get("select 1 as present from sync_peer_changeset_watermarks limit 1")).toBeNull();
      // Two host sites for one device now coexist.
      for (const site of ["site-a", "site-b"]) {
        db.run(
          `insert into sync_peer_changeset_watermarks (peer_device_id, host_site_id, db_version, updated_at)
           values (?, ?, ?, ?)
           on conflict(peer_device_id, host_site_id) do update set db_version = excluded.db_version`,
          ["device-1", site, 7, "2026-09-09T00:00:01.000Z"],
        );
      }
      expect(db.all("select 1 as present from sync_peer_changeset_watermarks where peer_device_id = ?", ["device-1"]))
        .toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it("leaves an already-migrated sync_peer_changeset_watermarks table alone", async () => {
    const dbPath = makeDbPath("ade-kvdb-peer-watermark-pk-stable-");
    const first = await openKvDb(dbPath, createLogger());
    first.run(
      `insert into sync_peer_changeset_watermarks (peer_device_id, host_site_id, db_version, updated_at)
       values (?, ?, ?, ?)`,
      ["device-1", "site-a", 4_090, "2026-09-09T00:00:00.000Z"],
    );
    first.close();

    const reopened = await openKvDb(dbPath, createLogger());
    try {
      expect(reopened.get<{ db_version: number }>(
        "select db_version from sync_peer_changeset_watermarks where peer_device_id = ? and host_site_id = ?",
        ["device-1", "site-a"],
      )?.db_version).toBe(4_090);
    } finally {
      reopened.close();
    }
  });

  it.skipIf(!isCrsqliteAvailable())("skips primary-key retrofit for tables that already have __crsql_clock companions", async () => {
    const dbPath = makeDbPath("ade-kvdb-pk-retrofit-skip-crr-");
    const first = await openKvDb(dbPath, createLogger());
    first.run("create unique index if not exists temp_ade_pk_retrofit_probe on lanes(project_id, name)");
    first.close();

    const reopened = await openKvDb(dbPath, createLogger());
    try {
      expect(
        reopened.get<{ name: string }>(
          "select name from sqlite_master where type = 'table' and name = 'lanes__crsql_clock' limit 1",
        )?.name,
      ).toBe("lanes__crsql_clock");
      reopened.run("drop index if exists temp_ade_pk_retrofit_probe");
    } finally {
      reopened.close();
    }
  });

  // A project whose one CRR lost half its sync metadata never opened: every
  // ALTER on that table failed in `crsql_commit_alter`, which rolled it back.
  it.skipIf(!isCrsqliteAvailable())("opens a project whose synced table lost its pks table before a column is added", async () => {
    const dbPath = makeDbPath("ade-kvdb-crr-half-metadata-");
    const first = await openKvDb(dbPath, createLogger());
    const now = "2026-11-23T00:00:00.000Z";
    first.run("pragma foreign_keys = off");
    first.run(
      `insert into pull_requests (id, project_id, lane_id, repo_owner, repo_name, github_pr_number, github_url, state,
         base_branch, head_branch, created_at, updated_at)
       values ('pr-1', 'project-1', 'lane-1', 'o', 'r', 7, 'https://github.com/o/r/pull/7', 'open', 'main', 'feat', ?, ?)`,
      [now, now],
    );
    // An install from before `merged_head_sha`, whose pks table is gone.
    first.get("select crsql_as_table('pull_requests') as ok");
    first.run("alter table pull_requests drop column merged_head_sha");
    first.get("select crsql_as_crr('pull_requests') as ok");
    // Its clock holds the database's newest changes, well past every other table's.
    for (let edit = 0; edit < 20; edit += 1) first.run("update pull_requests set title = ? where id = 'pr-1'", [`edit ${edit}`]);
    first.run("drop table pull_requests__crsql_pks");
    // What a peer has already been sent: the repair's writes must come after it.
    const syncedVersion = Number(first.get<{ v: number }>("select crsql_db_version() as v")?.v);
    first.close();

    const reopened = await openKvDb(dbPath, createLogger());
    try {
      expect(listColumnNames(reopened, "pull_requests")).toContain("merged_head_sha");
      expect(reopened.get<{ id: string }>("select id from pull_requests")?.id).toBe("pr-1");
      // A CRR again, with the row's clock: it still syncs.
      expect(reopened.get<{ count: number }>("select count(1) as count from pull_requests__crsql_pks")?.count).toBe(1);
      reopened.run("update pull_requests set title = 'renamed' where id = 'pr-1'");
      const titleChange = reopened.get<{ count: number; version: number }>(
        "select count(1) as count, max(db_version) as version from crsql_changes where [table] = 'pull_requests' and cid = 'title'",
      );
      expect(titleChange?.count).toBe(1);
      expect(Number(titleChange?.version)).toBeGreaterThan(syncedVersion);
    } finally {
      reopened.close();
    }
  });

  it("coalesces duplicate lane_linear_issue_links rows during migrate", async () => {
    const dbPath = makeDbPath("ade-kvdb-linear-links-dedupe-");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (path: string) => RawDb };
    const rawDb = new DatabaseSync(dbPath);
    const now = "2026-05-22T00:00:00.000Z";
    rawDb.exec(`
      create table projects (
        id text primary key,
        root_path text not null,
        display_name text not null,
        default_base_ref text not null,
        created_at text not null,
        last_opened_at text not null
      );
      insert into projects values ('project-1', '/repo', 'ADE', 'main', '${now}', '${now}');

      create table lane_linear_issue_links (
        id text primary key,
        project_id text not null,
        lane_id text not null,
        issue_id text not null,
        issue_json text not null,
        role text not null,
        source text not null,
        include_in_pr integer not null default 1,
        close_on_merge integer not null default 0,
        created_at text not null,
        updated_at text not null
      );
      insert into lane_linear_issue_links values
        ('link-old', 'project-1', 'lane-1', 'issue-1', '{}', 'primary', 'linear', 1, 0, '${now}', '2026-01-01T00:00:00.000Z'),
        ('link-new', 'project-1', 'lane-1', 'issue-1', '{}', 'primary', 'linear', 1, 0, '${now}', '${now}');
    `);
    rawDb.close();

    const db = await openKvDb(dbPath, createLogger());
    try {
      expect(db.get<{ count: number }>("select count(1) as count from lane_linear_issue_links")?.count).toBe(1);
      expect(db.get<{ id: string }>("select id from lane_linear_issue_links limit 1")?.id).toBe("link-new");
    } finally {
      db.close();
    }
  });

  it("drops legacy uq_lane_linear_issue_links_role before CRR conversion", async () => {
    const dbPath = makeDbPath("ade-kvdb-linear-links-");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (path: string) => RawDb };
    const rawDb = new DatabaseSync(dbPath);
    const now = "2026-05-22T00:00:00.000Z";
    rawDb.exec(`
      create table projects (
        id text primary key,
        root_path text not null,
        display_name text not null,
        default_base_ref text not null,
        created_at text not null,
        last_opened_at text not null
      );
      insert into projects values ('project-1', '/repo', 'ADE', 'main', '${now}', '${now}');

      create table lane_linear_issue_links (
        id text primary key,
        project_id text not null,
        lane_id text not null,
        issue_id text not null,
        issue_json text not null,
        role text not null,
        source text not null,
        include_in_pr integer not null default 1,
        close_on_merge integer not null default 0,
        created_at text not null,
        updated_at text not null
      );
      insert into lane_linear_issue_links values
        ('link-1', 'project-1', 'lane-1', 'issue-1', '{}', 'primary', 'linear', 1, 0, '${now}', '${now}');
      create unique index uq_lane_linear_issue_links_role
        on lane_linear_issue_links(project_id, lane_id, issue_id, role);
    `);
    rawDb.close();

    const db = await openKvDb(dbPath, createLogger());
    try {
      expect(
        db.get(
          "select 1 as present from sqlite_master where type = 'index' and name = 'uq_lane_linear_issue_links_role' limit 1",
        ),
      ).toBeNull();
      expect(db.get<{ count: number }>("select count(1) as count from lane_linear_issue_links")?.count).toBe(1);
      expect(db.get<{ id: string }>("select id from lane_linear_issue_links limit 1")?.id).toBe("link-1");
    } finally {
      db.close();
    }
  });
});

describe.skipIf(!isCrsqliteAvailable())("kvDb migrations - CRR alteration failures", () => {
  const alter = "alter table notes add column detail text";

  function withNotes(
    run: (db: SQLite.DatabaseSync) => void,
    beforePrepare?: (sql: string, db: SQLite.DatabaseSync) => void,
  ) {
    const { DatabaseSync } = require("node:sqlite") as typeof SQLite;
    const db = new DatabaseSync(":memory:", { allowExtension: true });
    try {
      db.loadExtension(resolveCrsqliteExtensionPath()!);
      try {
        db.exec(`
          create table notes (id text primary key not null, body text);
          select crsql_as_crr('notes');
          insert into notes values ('kept', 'first'), ('gone', 'obsolete');
          update notes set body = 'edited' where id = 'kept';
          delete from notes where id = 'gone';
        `);
        const prepare = db.prepare.bind(db);
        const spy = beforePrepare && vi.spyOn(db, "prepare").mockImplementation((sql) => {
          beforePrepare(sql, db);
          return prepare(sql);
        });
        try {
          run(db);
        } finally {
          spy?.mockRestore();
        }
      } finally {
        db.exec("select crsql_finalize()");
      }
    } finally {
      db.close();
    }
  }

  function migration(db: SQLite.DatabaseSync, freeBytes: number | null) {
    const warnings: string[] = [];
    const readFreeBytes = vi.fn(() => freeBytes);
    const store = makeCrrAwareDb({
      dbPath: ":memory:", getDb: () => db, isCrsqliteLoaded: () => true, readFreeBytes,
      logger: { ...createLogger(), warn: (event: string) => warnings.push(event) },
    });
    return { store, warnings, readFreeBytes };
  }

  function history(db: SQLite.DatabaseSync) {
    return {
      clocks: db.prepare("select * from notes__crsql_clock order by key, col_name").all(),
      keys: db.prepare("select * from notes__crsql_pks order by __crsql_key").all(),
    };
  }

  function capAtCurrentPages(db: SQLite.DatabaseSync) {
    constrainSqliteMaxPages(db, Number(db.prepare("pragma page_count").get()?.page_count));
  }

  it("preserves edits and tombstones when cr-sqlite masks a full database during commit", () => {
    let capped = false;
    withNotes((db) => {
      const { store, warnings, readFreeBytes } = migration(db, 512 * 1024);
      const before = history(db);
      expect(before.clocks.some((row) => Number(row.col_version) > 1)).toBe(true);
      expect(before.clocks.some((row) => String(row.col_name) === "-1")).toBe(true);
      expect(() => store.run(alter)).toThrow(/failed compacting tables post alteration/i);
      expect(warnings).toContain("db.crr_alter_reset_skipped_low_disk");
      expect(warnings).not.toContain("db.crr_alter_metadata_reset");
      expect(db.isTransaction).toBe(false);
      expect(history(db)).toEqual(before);
      expect(db.prepare("select * from notes").all()).toEqual([{ id: "kept", body: "edited" }]);
      constrainSqliteMaxPages(db, 1024);
      store.run(alter);
      expect(readFreeBytes).toHaveBeenCalledTimes(1);
      expect(db.prepare("select body, detail from notes").get()).toEqual({ body: "edited", detail: null });
    }, (sql, db) => {
      if (capped || !sql.includes("crsql_commit_alter")) return;
      capped = true;
      // While the ALTER has the replication triggers off, add enough rows
      // that the real commit needs new pages to backfill their clocks.
      db.exec(`with recursive ids(n) as (select 1 union all select n+1 from ids where n < 512)
        insert into notes select 'new-' || n, 'body', 'detail' from ids`);
      capAtCurrentPages(db);
    });
  });

  it.each([16 * 1024 * 1024, null])("still repairs broken metadata with %s free bytes", (freeBytes) => {
    withNotes((db) => {
      // The companion exists at preflight but cannot serve compaction.
      db.exec("alter table notes__crsql_pks rename column __crsql_key to broken_key");
      const { store, warnings, readFreeBytes } = migration(db, freeBytes);
      store.run(alter);
      expect(readFreeBytes).toHaveBeenCalledTimes(1);
      expect(warnings).toContain("db.crr_alter_metadata_reset");
      db.exec("update notes set detail = 'repaired'");
      expect(db.prepare("select body from notes").get()?.body).toBe("edited");
      expect(db.prepare("select count(*) as n from notes__crsql_clock where col_name = 'detail'").get()?.n).toBe(1);
    });
  });

  it("keeps the original SQLITE_FULL when the ALTER and its cleanup both fail", () => {
    let cleanupFailed = false;
    withNotes((db) => {
      const { store, readFreeBytes } = migration(db, null);
      const before = history(db);
      capAtCurrentPages(db);
      let failure: unknown;
      try {
        // Growing the schema record cannot fit in the capped in-memory DB.
        store.run(`${alter} default '${"x".repeat(64 * 1024)}'`);
      } catch (error) {
        failure = error;
      }
      expect(cleanupFailed).toBe(true);
      expect(failure).toMatchObject({ errcode: 13 });
      expect(classifySqliteOpenError(failure, { path: null })).toBe("disk_full");
      expect(readFreeBytes).not.toHaveBeenCalled();
      expect(db.isTransaction).toBe(false);
      expect(history(db)).toEqual(before);
    }, (sql) => {
      if (!sql.includes("crsql_commit_alter")) return;
      cleanupFailed = true;
      throw new Error("cleanup failure");
    });
  });

  it("keeps the clock on a direct space error even without a specific SQLite result code", () => {
    withNotes((db) => {
      const { store, readFreeBytes, warnings } = migration(db, null);
      const before = history(db);
      expect(() => store.run(alter)).toThrow(/no space left/i);
      expect(readFreeBytes).not.toHaveBeenCalled();
      expect(warnings).not.toContain("db.crr_alter_metadata_reset");
      expect(history(db)).toEqual(before);
    }, (sql, db) => {
      if (!sql.includes("crsql_commit_alter")) return;
      db.exec("rollback");
      throw Object.assign(new Error("no space left on device"), { errcode: 1 });
    });
  });

  it("surfaces a storage failure during reconversion after a proven missing-key repair", () => {
    withNotes((db) => {
      db.exec("drop table notes__crsql_pks");
      const { store, readFreeBytes, warnings } = migration(db, 0);
      expect(() => store.run(alter)).toThrow(/disk I\/O error/i);
      expect(readFreeBytes).not.toHaveBeenCalled();
      expect(warnings).toContain("db.crr_alter_reconvert_failed");
      expect(db.prepare("select body, detail from notes").get()).toEqual({ body: "edited", detail: null });
    }, (sql) => {
      if (sql.includes("crsql_as_crr")) throw Object.assign(new Error("disk I/O error"), { errcode: 10 });
    });
  });
});

describe("kvDb migrations - lane worktree lock schema", () => {
  it("repairs legacy lock tables before lane lock upserts run", async () => {
    const dbPath = makeDbPath("ade-kvdb-lane-lock-legacy-");
    const worktreePath = path.join(path.dirname(dbPath), "worktree");
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (path: string) => RawDb };
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      create table lane_worktree_locks (
        worktree_key text not null,
        worktree_path text not null,
        lane_id text not null,
        owner_kind text not null,
        owner_pr_id text,
        owner_session_id text,
        owner_proposal_id text,
        owner_label text not null,
        token text not null,
        created_at text not null,
        heartbeat_at text not null,
        expires_at text not null
      );
    `);
    const insert = rawDb.prepare(`
      insert into lane_worktree_locks (
        worktree_key, worktree_path, lane_id, owner_kind, owner_pr_id,
        owner_session_id, owner_proposal_id, owner_label, token,
        created_at, heartbeat_at, expires_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const key = fs.realpathSync.native(worktreePath);
    const expiredAt = "2026-01-01T00:00:00.000Z";
    insert.run(key, key, "lane-old", "conflict_resolution", "pr-old", null, null, "Old stale lock 1", "token-1", expiredAt, expiredAt, expiredAt);
    insert.run(key, key, "lane-old", "conflict_resolution", "pr-old", null, null, "Old stale lock 2", "token-2", expiredAt, expiredAt, expiredAt);
    rawDb.close();

    const db = await openKvDb(dbPath, createLogger());
    try {
      expect(
        db.get<{ name: string }>(
          "select name from sqlite_master where type = 'index' and name = 'idx_lane_worktree_locks_worktree_key_unique' limit 1",
        )?.name,
      ).toBe("idx_lane_worktree_locks_worktree_key_unique");
      expect(db.get<{ count: number }>("select count(1) as count from lane_worktree_locks where worktree_key = ?", [key])?.count).toBe(1);

      const service = createLaneWorktreeLockService({ db, logger: createLogger() });
      const acquired = service.acquire({
        laneId: "lane-new",
        worktreePath,
        ownerKind: "conflict_resolution",
        ownerPrId: "pr-new",
        ownerLabel: "Conflict resolution for PR #123",
      });

      // The lock key is a local comparison key (case-folded on Windows); the
      // path the lock reports keeps the on-disk spelling.
      const expectedKey = process.platform === "win32" ? pathKey(key) : key;
      expect(acquired.token).toBeTruthy();
      expect(acquired.lock.worktreeKey).toBe(expectedKey);
      expect(acquired.lock.worktreePath).toBe(key);
      expect(acquired.lock.laneId).toBe("lane-new");
      expect(db.get<{ count: number }>("select count(1) as count from lane_worktree_locks")?.count).toBe(1);
      expect(db.get<{ count: number }>("select count(1) as count from lane_worktree_locks where worktree_key = ?", [expectedKey])?.count).toBe(1);
    } finally {
      db.close();
    }
  });

  it("returns the actual number of rows released", async () => {
    const dbPath = makeDbPath("ade-kvdb-lane-lock-release-");
    const worktreePath = path.join(path.dirname(dbPath), "worktree");
    fs.mkdirSync(worktreePath, { recursive: true });

    const db = await openKvDb(dbPath, createLogger());
    try {
      const service = createLaneWorktreeLockService({ db, logger: createLogger() });
      const acquired = service.acquire({
        laneId: "lane-1",
        worktreePath,
        ownerKind: "conflict_resolution",
        ownerPrId: "pr-1",
        ownerLabel: "Conflict resolution for PR #1",
      });

      expect(service.release({ ownerKind: "conflict_resolution", ownerPrId: "missing" })).toBe(0);
      expect(service.getActiveForLane("lane-1")).toHaveLength(1);
      expect(service.release({ token: "missing-token" })).toBe(0);
      expect(service.release({ token: acquired.token })).toBe(1);
      expect(service.release({ token: acquired.token })).toBe(0);
    } finally {
      db.close();
    }
  });

  it("a storage lock of a process that is gone frees its lane after two minutes, and every other lock still blocks", async () => {
    const dbPath = makeDbPath("ade-kvdb-lane-lock-holder-");
    const db = await openKvDb(dbPath, createLogger());
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
    try {
      await once(other, "spawn");
      const service = createLaneWorktreeLockService({ db, logger: createLogger() });
      const take = (lane: string, ownerKind: "storage_lifecycle" | "conflict_resolution" = "storage_lifecycle") => service.acquire({
        laneId: lane, worktreePath: path.join(path.dirname(dbPath), lane), ownerKind, ownerSessionId: randomUUID(), ownerLabel: `Delete: ${lane}`,
      });
      const mark = `${other.pid}|${processStartId(other.pid!) ?? ""}`;
      // A lock as another process, or an older build, left it in the database.
      const leave = (lane: string, token: string, kind?: "conflict_resolution") =>
        db.run("update lane_worktree_locks set token = ? where token = ?", [token, take(lane, kind).token]);
      take("held-here");
      leave("held-by-other", `a|${mark}`);
      leave("same-id-other-start", `b|${process.pid}|earlier`);
      leave("other-kind", `c|${mark}`, "conflict_resolution");
      leave("older-build", "a-token-without-a-mark");
      const free = () => ["held-here", "held-by-other", "same-id-other-start", "other-kind", "older-build"].filter((lane) => {
        try {
          service.release({ token: take(lane).token });
          return true;
        } catch (error) {
          expect(error).toBeInstanceOf(LaneWorktreeLockedError);
          return false;
        }
      });

      expect(free()).toEqual(["same-id-other-start"]);
      other.kill("SIGKILL");
      await once(other, "exit");
      // Its last heartbeat is new: a removal it started may still run in the lane's folder.
      expect(free()).toEqual(["same-id-other-start"]);
      db.run("update lane_worktree_locks set heartbeat_at = ?", [new Date(Date.now() - 2 * 60_000).toISOString()]);
      expect(service.getActiveForLane("held-by-other")).toEqual([]);
      expect(free()).toEqual(["held-by-other", "same-id-other-start"]);
    } finally {
      other.kill("SIGKILL");
      db.close();
    }
  });

  it("clears legacy path_to_merge and pr_issue_resolution locks on open", async () => {
    const dbPath = makeDbPath("ade-kvdb-lane-lock-ptm-");
    const worktreePath = path.join(path.dirname(dbPath), "worktree");
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (path: string) => RawDb };
    const rawDb = new DatabaseSync(dbPath);
    const key = fs.realpathSync.native(worktreePath);
    const now = "2026-06-12T00:00:00.000Z";
    rawDb.exec(`
      create table lane_worktree_locks (
        worktree_key text not null unique,
        worktree_path text not null,
        lane_id text not null,
        owner_kind text not null,
        owner_pr_id text,
        owner_session_id text,
        owner_proposal_id text,
        owner_label text not null,
        token text not null,
        created_at text not null,
        heartbeat_at text not null,
        expires_at text not null
      );
    `);
    const insert = rawDb.prepare(`
      insert into lane_worktree_locks (
        worktree_key, worktree_path, lane_id, owner_kind, owner_pr_id,
        owner_session_id, owner_proposal_id, owner_label, token,
        created_at, heartbeat_at, expires_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insert.run(key, key, "lane-1", "path_to_merge", "pr-1", "session-1", null, "PtM", "token-ptm", now, now, "2099-01-01T00:00:00.000Z");
    insert.run(`${key}-other`, `${key}-other`, "lane-2", "pr_issue_resolution", "pr-2", "session-2", null, "Issue", "token-issue", now, now, "2099-01-01T00:00:00.000Z");
    rawDb.close();

    const db = await openKvDb(dbPath, createLogger());
    try {
      expect(db.get<{ count: number }>("select count(1) as count from lane_worktree_locks")?.count).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe("kvDb migrations - worker agent schema", () => {
  it("creates W2 worker tables and indexes", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-kvdb-workers-"));
    const dbPath = path.join(root, "ade.db");
    const db = await openKvDb(dbPath, createLogger());
    try {

    const expectedTables = [
      "worker_agents",
      "worker_agent_revisions",
      "worker_agent_cost_events",
      "worker_agent_task_sessions",
      "worker_agent_runs",
    ];

    expectTables(db, expectedTables);

    expect(listColumnNames(db, "worker_agents")).toEqual(
      expect.arrayContaining([
        "id",
        "project_id",
        "slug",
        "name",
        "role",
        "reports_to",
        "capabilities_json",
        "status",
        "adapter_type",
        "adapter_config_json",
        "runtime_config_json",
        "budget_monthly_cents",
        "spent_monthly_cents",
        "last_heartbeat_at",
        "created_at",
        "updated_at",
        "deleted_at",
      ]),
    );

    expect(listColumnNames(db, "worker_agent_revisions")).toEqual(
      expect.arrayContaining([
        "id",
        "project_id",
        "agent_id",
        "before_json",
        "after_json",
        "changed_keys_json",
        "had_redactions",
        "actor",
        "created_at",
      ]),
    );

    expect(listColumnNames(db, "worker_agent_cost_events")).toEqual(
      expect.arrayContaining([
        "id",
        "project_id",
        "agent_id",
        "run_id",
        "session_id",
        "provider",
        "model_id",
        "input_tokens",
        "output_tokens",
        "cost_cents",
        "estimated",
        "source",
        "occurred_at",
        "created_at",
      ]),
    );

    expect(listColumnNames(db, "worker_agent_task_sessions")).toEqual(
      expect.arrayContaining([
        "id",
        "project_id",
        "agent_id",
        "adapter_type",
        "task_key",
        "payload_json",
        "cleared_at",
        "created_at",
        "updated_at",
      ]),
    );

    expect(listColumnNames(db, "worker_agent_runs")).toEqual(
      expect.arrayContaining([
        "id",
        "project_id",
        "agent_id",
        "status",
        "wakeup_reason",
        "task_key",
        "issue_key",
        "execution_run_id",
        "execution_locked_at",
        "context_json",
        "result_json",
        "error_message",
        "started_at",
        "finished_at",
        "created_at",
        "updated_at",
      ]),
    );

    const expectedIndexes = [
      "idx_worker_agents_project",
      "idx_worker_agents_project_active",
      "idx_worker_agent_revisions_agent",
      "idx_worker_agent_task_sessions_lookup",
      "idx_worker_agent_runs_agent",
      "idx_worker_agent_runs_status",
      "idx_worker_agent_cost_events_agent",
      "idx_worker_agent_cost_events_month",
    ];

    expectIndexes(db, expectedIndexes);
    } finally {
      db.close();
    }
  });
});

describe("kvDb migrations - schema fast-path fingerprint", () => {
  it("migrates legacy rev-2 stamped databases that lack session_spawn_lineage and keeps warm-open fast path safe", async () => {
    const dbPath = makeDbPath("ade-kvdb-legacy-rev2-fastpath-");
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../../..");

    // Runtime fingerprint must match the build-time plugin helper byte-for-byte
    // so bundled desktop and CLI binaries share the exact same fast-path stamp.
    const runtimeFingerprint = getKvDbSchemaFingerprint();
    const buildFingerprint = computeKvDbSchemaFingerprintFromRepo(repoRoot);
    expect(runtimeFingerprint).toBe(buildFingerprint);
    expect(runtimeFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(packSchemaFastPathUserVersion(42, true, null)).toBeNull();

    const initial = await openKvDb(dbPath, createLogger());
    const crsqliteActive = Boolean(initial.sync.isAvailable?.());
    initial.close();

    // Simulate a v1.2.147 / v1.2.148-beta.1 database: drop the #3488 table and
    // indexes, then stamp PRAGMA user_version with the old rev-2 bit-packed
    // format `((2 & 0x3f) << 25) | (crsqlite << 24) | (schemaVersion & 0xffffff)`.
    const { DatabaseSync } = require("node:sqlite") as {
      DatabaseSync: new (p: string) => {
        exec: (sql: string) => void;
        prepare: (sql: string) => { get: () => Record<string, unknown> | undefined; run: (...params: unknown[]) => void };
        close: () => void;
      };
    };
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec("drop table if exists session_spawn_lineage");
      raw.exec("drop index if exists idx_terminal_sessions_settled_at");
      raw.exec("drop index if exists idx_terminal_sessions_active_settled");
      raw.exec("drop index if exists idx_terminal_sessions_leads");
      const schemaVersion = Number(raw.prepare("pragma schema_version").get()?.schema_version ?? 0);
      const legacyRev2Stamp = ((2 & 0x3f) << 25) | ((crsqliteActive ? 1 : 0) << 24) | (schemaVersion & 0x00ff_ffff);
      raw.exec(`pragma user_version = ${legacyRev2Stamp}`);
    } finally {
      raw.close();
    }

    let stampedUserVersion = 0;
    let stampedSchemaVersion = -1;
    let postUpgradeDbVersion = 0;
    const upgraded = await openKvDb(dbPath, createLogger());
    try {
      expectTables(upgraded, ["session_spawn_lineage"]);
      expectIndexes(upgraded, [
        "idx_session_spawn_lineage_parent",
        "idx_terminal_sessions_settled_at",
        "idx_terminal_sessions_active_settled",
        "idx_terminal_sessions_leads",
      ]);
      // Must stay local-only (not converted to a CRR).
      const clockTable = upgraded.get<{ name: string }>(
        "select name from sqlite_master where type = 'table' and name = 'session_spawn_lineage__crsql_clock' limit 1",
      );
      expect(clockTable).toBeNull();

      stampedUserVersion = Number(upgraded.get<{ user_version: number }>("pragma user_version")?.user_version ?? 0);
      stampedSchemaVersion = Number(upgraded.get<{ schema_version: number }>("pragma schema_version")?.schema_version ?? -1);
      expect(stampedUserVersion).toBeLessThan(0);
      expect(stampedUserVersion).toBe(packSchemaFastPathUserVersion(stampedSchemaVersion, Boolean(upgraded.sync.isAvailable?.())));

      // Exercise the exact sessionService path that crashed on upgraded DBs.
      const now = "2026-12-17T14:00:00.000Z";
      upgraded.run(
        "insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values (?, ?, ?, ?, ?, ?)",
        ["proj-1", "/repo", "Repo", "main", now, now],
      );
      upgraded.run(
        "insert into lanes(id, project_id, name, lane_type, base_ref, branch_ref, worktree_path, status, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ["lane-1", "proj-1", "Lane 1", "feature", "main", "feat/test", "/repo/.ade/worktrees/lane-1", "idle", now],
      );
      upgraded.run(
        "insert into terminal_sessions(id, lane_id, title, started_at, transcript_path, status, tool_type) values (?, ?, ?, ?, ?, ?, ?)",
        ["sess-1", "lane-1", "Test chat", now, "/tmp/transcript.jsonl", "running", "claude-chat"],
      );
      const sessionService = createSessionService({ db: upgraded, logger: createLogger() });
      expect(sessionService.get("sess-1")?.id).toBe("sess-1");
      postUpgradeDbVersion = upgraded.sync.getDbVersion();
    } finally {
      upgraded.close();
    }

    // Reopening without DDL changes takes the fast path: user_version,
    // schema_version, and crsql_db_version stay unchanged and no writes occur.
    const warm = await openKvDb(dbPath, createLogger());
    let warmUserVersion: number;
    try {
      warmUserVersion = Number(warm.get<{ user_version: number }>("pragma user_version")?.user_version ?? 0);
      const warmSchemaVersion = Number(warm.get<{ schema_version: number }>("pragma schema_version")?.schema_version ?? -1);
      const warmTotalChanges = Number(warm.get<{ changes: number }>("select total_changes() as changes")?.changes ?? -1);
      expect(warmUserVersion).toBe(stampedUserVersion);
      expect(warmSchemaVersion).toBe(stampedSchemaVersion);
      expect(warm.sync.getDbVersion()).toBe(postUpgradeDbVersion);
      expect(warmTotalChanges).toBe(0);
    } finally {
      warm.close();
    }

    // Out-of-band DDL bumps schema_version, invalidates the fast path, and
    // recreates dropped tables on next open.
    const rawDrop = new DatabaseSync(dbPath);
    try {
      rawDrop.exec("drop table session_spawn_lineage");
    } finally {
      rawDrop.close();
    }

    const repaired = await openKvDb(dbPath, createLogger());
    try {
      expectTables(repaired, ["session_spawn_lineage"]);
      const repairedUserVersion = Number(repaired.get<{ user_version: number }>("pragma user_version")?.user_version ?? 0);
      expect(repairedUserVersion).toBeLessThan(0);
      expect(repairedUserVersion).not.toBe(warmUserVersion);
    } finally {
      repaired.close();
    }
  });

  it("upgrades a minimal prior-release user DB and serves core startup service queries without losing rows", async () => {
    const dbPath = makeDbPath("ade-kvdb-golden-upgrade-smoke-");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const now = "2026-06-01T12:00:00.000Z";

    // Seed a realistic pre-upgrade database containing only legacy core tables
    // and existing user rows (no newer columns or tables) plus a legacy positive
    // user_version stamp so both schema migration and fast-path invalidation run.
    const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (p: string) => RawDb };
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec(`
        create table projects (
          id text primary key,
          root_path text not null,
          display_name text not null,
          default_base_ref text not null,
          created_at text not null,
          last_opened_at text not null
        );
        create table lanes (
          id text primary key,
          project_id text not null,
          name text not null,
          description text,
          lane_type text not null default 'worktree',
          base_ref text not null,
          branch_ref text not null,
          worktree_path text not null,
          attached_root_path text,
          is_edit_protected integer not null default 0,
          parent_lane_id text,
          color text,
          icon text,
          tags_json text,
          folder text,
          status text not null,
          created_at text not null,
          archived_at text
        );
        create table terminal_sessions (
          id text primary key,
          lane_id text not null,
          pty_id text,
          tracked integer not null default 1,
          goal text,
          tool_type text,
          pinned integer not null default 0,
          title text not null,
          started_at text not null,
          ended_at text,
          exit_code integer,
          transcript_path text not null,
          head_sha_start text,
          head_sha_end text,
          status text not null,
          last_output_preview text,
          last_output_at text,
          summary text
        );
        create table settings (
          key text primary key,
          value_json text not null
        );
        insert into projects values ('proj-legacy', '/repo/legacy', 'Legacy Repo', 'main', '${now}', '${now}');
        insert into lanes(id, project_id, name, lane_type, base_ref, branch_ref, worktree_path, status, created_at)
          values ('lane-legacy', 'proj-legacy', 'feat-upgrade', 'feature', 'main', 'feat/upgrade', '/repo/legacy/.ade/worktrees/feat-upgrade', 'idle', '${now}');
        insert into terminal_sessions(id, lane_id, title, started_at, transcript_path, status, tool_type)
          values ('sess-legacy', 'lane-legacy', 'Existing chat', '${now}', '/tmp/legacy.chat.jsonl', 'ended', 'claude-chat');
        insert into settings values ('theme', '"dark"');
        pragma user_version = 1;
      `);
    } finally {
      raw.close();
    }

    const upgraded = await openKvDb(dbPath, createLogger());
    try {
      const sessionService = createSessionService({ db: upgraded, logger: createLogger() });
      expect(sessionService.get("sess-legacy")?.title).toBe("Existing chat");
      expect(sessionService.getByIds(["sess-legacy"]).map((s) => s.id)).toEqual(["sess-legacy"]);
      expect(sessionService.listWorkGroups()).toEqual([]);
      expect(sessionService.listClaudeSessionPointers()).toEqual([]);
      expect(listDrafts(upgraded)).toEqual([]);
      expect(upgraded.get<{ display_name: string }>("select display_name from projects where id = ?", ["proj-legacy"])?.display_name).toBe("Legacy Repo");
      expect(upgraded.get<{ name: string }>("select name from lanes where id = ?", ["lane-legacy"])?.name).toBe("feat-upgrade");
      expect(upgraded.get<{ value_json: string }>("select value_json from settings where key = ?", ["theme"])?.value_json).toBe('"dark"');
    } finally {
      upgraded.close();
    }

    // Second open exercises the warm fast path on the newly upgraded database.
    const warm = await openKvDb(dbPath, createLogger());
    try {
      const sessionService = createSessionService({ db: warm, logger: createLogger() });
      expect(sessionService.get("sess-legacy")?.id).toBe("sess-legacy");
      expect(listDrafts(warm)).toEqual([]);
    } finally {
      warm.close();
    }
  });
});
