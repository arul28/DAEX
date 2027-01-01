import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openFreshKvDb } from "../../../test/freshKvDb";
import { encodeActiveDayBits } from "../lanes/laneUsageTombstone";
import type { AdeDb } from "../state/kvDb";
import { hasActiveUsageStatsWorker, runUsageStatsReads, type UsageStatsRead } from "./usageStatsDbWorker";
import { collectAdeDatabaseUsageStats, collectAdeDatabaseUsageStatsAsync } from "./usageStatsStore";
import { createUsageTrackingService } from "./usageTrackingService";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const at = (day: number, hour = 12) => new Date(2026, 6, day, hour).toISOString();
const range = { since: at(8, 0), until: new Date(2026, 6, 8, 23, 59, 59, 999).toISOString() };

function seedProject(db: AdeDb, id: string, root: string) {
  db.run(`insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at)
          values (?, ?, 'Synthetic', 'main', ?, ?)`, [id, root, at(1), at(8)]);
}

describe("project usage on disk", () => {
  let root: string;
  let dbPath: string;
  let db: AdeDb;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-usage-worker-"));
    dbPath = path.join(root, "ade.db");
    db = await openFreshKvDb(dbPath, logger);
    seedProject(db, "p", root);
  });

  afterEach(() => {
    db.close();
    // On Windows a surviving SQLite handle would prevent immediate removal.
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reads committed WAL rows with the same day totals and lifetime streak as a cold local reader", async () => {
    db.run(`insert into lanes(id, project_id, name, base_ref, branch_ref, worktree_path, status, created_at)
            values ('lane', 'p', 'Active', 'main', 'work', ?, 'active', ?)`, [root, at(8)]);
    db.run(`insert into terminal_sessions(id, lane_id, title, status, started_at, ended_at, tool_type, transcript_path)
            values ('shell', 'lane', 'Shell', 'completed', ?, ?, 'shell', 'synthetic')`, [at(8), at(8, 13)]);
    db.run(`insert into session_deltas(session_id, project_id, lane_id, started_at, ended_at, files_changed,
              insertions, deletions, touched_files_json, failure_lines_json, computed_at)
            values ('shell', 'p', 'lane', ?, ?, 3, 10, 4, '[]', '[]', ?)`, [at(8), at(8, 13), at(8, 14)]);
    db.run(`insert into usage_events(id, project_id, client_surface, action, feature, occurred_at)
            values ('event', 'p', 'desktop', 'chat.send', 'chat', ?)`, [at(8)]);
    db.run(`insert into operations(id, project_id, kind, started_at, status)
            values ('delete', 'p', 'lane_delete', ?, 'succeeded')`, [at(8)]);
    for (const day of [5, 6, 7, 8]) {
      db.run(`insert into ai_usage_log(id, timestamp, feature, provider, input_tokens, duration_ms, success)
              values (?, ?, 'chat', 'claude', 100, 200, 1)`, [String(day), at(day)]);
    }

    // The first day of the streak survives only in a deleted lane's bitmap.
    const days = encodeActiveDayBits(["2026-07-04"]);
    db.run(`insert into lane_usage_tombstones(project_id, lane_id, created_day, deleted_day, lanes_created,
              first_active_day, last_active_day, active_day_bits)
            values ('p', 'history', ?, ?, 1, ?, ?, ?)`,
      [days.firstDay, days.lastDay, days.firstDay, days.lastDay, days.bits]);
    db.run(`insert into lane_usage_tombstones(project_id, lane_id, created_day, deleted_day, lanes_created, files_changed)
            values ('p', 'deleted', '2026-07-08', '2026-07-08', 1, 7),
                   ('p', 'absorbed', '2026-07-08', '2026-07-08', 0, 2)`);
    expect(fs.statSync(dbPath + "-wal").size).toBeGreaterThan(0);

    const stats = await collectAdeDatabaseUsageStatsAsync(db, range, { dbPath, projectId: "p", signal: new AbortController().signal });
    const reader = await openFreshKvDb(dbPath, logger);
    try {
      expect(stats).toEqual(collectAdeDatabaseUsageStats(reader, range));
    } finally {
      reader.close();
    }
    expect(stats?.summary).toMatchObject({
      activeDays: 1, currentStreakDays: 5, longestStreakDays: 5,
      lanesCreated: 2, lanesDeleted: 1, filesChanged: 12, totalInteractions: 1,
    });
  });

  it("releases a rollback-journal database without scanning and retries once WAL is available", async () => {
    const read = () => collectAdeDatabaseUsageStatsAsync(db, range, {
      dbPath, projectId: "p", signal: new AbortController().signal,
    });
    expect(db.all<{ journal_mode: string }>("PRAGMA journal_mode = DELETE")[0]?.journal_mode).toBe("delete");
    await expect(read()).rejects.toThrow();
    expect(hasActiveUsageStatsWorker(dbPath)).toBe(false);
    expect(db.all<{ journal_mode: string }>("PRAGMA journal_mode")[0]?.journal_mode).toBe("delete");
    db.run(`insert into usage_events(id, project_id, client_surface, action, feature, occurred_at)
            values ('after', 'p', 'desktop', 'chat.send', 'chat', ?)`, [at(8)]);
    expect(db.all<{ journal_mode: string }>("PRAGMA journal_mode = WAL")[0]?.journal_mode).toBe("wal");
    expect((await read())?.summary.totalInteractions).toBe(1);
  });

  it.each(["init", "read", "close"])("retains the observed %s phase through a usage timeout and worker exit", async (phase) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let first: unknown;
      const deadline = () => vi.advanceTimersByTime(15_000);
      const pending = runUsageStatsReads(
        { dbPath, projectId: "p", signal: new AbortController().signal },
        function* (): Generator<UsageStatsRead, void, unknown> {
          const query: UsageStatsRead = { mode: "get", sql: "SELECT 1 AS n", params: [] };
          first = yield query;
          // Fire after posting the next query or close, before the worker's next reply.
          queueMicrotask(deadline);
          if (phase === "read") yield query;
          yield { mode: "close" };
        },
      );
      if (phase === "init") deadline();
      const failure = await pending.catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).toMatchObject({ message: "Usage statistics read timed out." });
      expect(Object.getOwnPropertyDescriptor(failure, "usageStatsPhase")).toMatchObject({ value: phase, enumerable: false });
      expect(first).toEqual(phase === "init" ? undefined : { n: 1 });
      expect(hasActiveUsageStatsWorker(dbPath)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels reads before startup and during worker startup", async () => {
    const controller = new AbortController();
    const read = () => collectAdeDatabaseUsageStatsAsync(db, range, { dbPath, projectId: "p", signal: controller.signal });
    const pending = read();
    expect(hasActiveUsageStatsWorker(dbPath)).toBe(true);
    controller.abort();
    expect(hasActiveUsageStatsWorker(dbPath)).toBe(true);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(hasActiveUsageStatsWorker(dbPath)).toBe(false);
    await expect(read()).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects another project's snapshot even when the live database path never changes", async () => {
    const otherPath = path.join(root, "other.db");
    const other = await openFreshKvDb(otherPath, logger);
    try {
      seedProject(other, "other", root);
      const read = (live: AdeDb, projectId: string) => collectAdeDatabaseUsageStatsAsync(live, range, {
        dbPath: otherPath, projectId, signal: new AbortController().signal,
      });
      await expect(read(db, "p")).rejects.toThrow();
      expect(hasActiveUsageStatsWorker(otherPath)).toBe(false);
      await expect(read(other, "other")).resolves.not.toBeNull();
    } finally {
      other.close();
    }
  });

  it("refuses a replacement database until the original project directory is restored", async () => {
    // Repoint a directory link so Windows need not rename an open SQLite file.
    const original = path.join(root, "original");
    const replacement = path.join(root, "replacement");
    const current = path.join(root, "current");
    const file = path.join(current, "ade.db");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.mkdirSync(original);
    const other = await openFreshKvDb(path.join(replacement, "ade.db"), logger);
    other.close();
    fs.symlinkSync(original, current, linkType);
    const live = await openFreshKvDb(file, logger);
    seedProject(live, "p", original);
    const read = () => collectAdeDatabaseUsageStatsAsync(live, range, {
      dbPath: file, projectId: "p", signal: new AbortController().signal,
    });
    try {
      try {
        fs.unlinkSync(current);
        fs.symlinkSync(replacement, current, linkType);
        await expect(read()).rejects.toMatchObject({ code: "db_path_changed" });
      } finally {
        fs.rmSync(current, { force: true });
        fs.symlinkSync(original, current, linkType);
      }
      await expect(read()).resolves.not.toBeNull();
    } finally {
      live.close();
    }
  });

  it("rejects a missing file without creating it or scanning the live handle as a fallback", async () => {
    const missing = path.join(root, "missing.db");
    expect(collectAdeDatabaseUsageStats(db, range)).not.toBeNull();
    await expect(collectAdeDatabaseUsageStatsAsync(db, range, {
      dbPath: missing, projectId: "p", signal: new AbortController().signal,
    })).rejects.toThrow();
    expect(fs.existsSync(missing)).toBe(false);
  });

  it("rejects a corrupt database without exposing the path or changing the file", async () => {
    const corrupt = path.join(root, "corrupt.db");
    const bytes = Buffer.alloc(512, 0x41);
    fs.writeFileSync(corrupt, bytes);
    const pending = collectAdeDatabaseUsageStatsAsync(db, range, {
      dbPath: corrupt, projectId: "p", signal: new AbortController().signal,
    });
    await expect(pending).rejects.toThrow();
    await expect(pending).rejects.not.toThrow(corrupt);
    expect(fs.readFileSync(corrupt)).toEqual(bytes);
  });

  it("cancels a detached project's report without cancelling its sibling", async () => {
    const service = createUsageTrackingService({
      logger,
      dependencies: {
        scanClaudeLogs: async () => [],
        scanGitHubStats: async () => { throw new Error("offline"); },
        collectDatabaseStats: () => { throw new Error("unexpected synchronous read"); },
      },
    });
    const siblingPath = path.join(root, "sibling.db");
    const sibling = await openFreshKvDb(siblingPath, logger);
    try {
      seedProject(sibling, "sibling", root);
      sibling.run(`insert into ai_usage_log(id, timestamp, feature, provider, input_tokens, duration_ms, success)
                   values ('other', ?, 'chat', 'claude', 42, 200, 1)`, [at(8)]);
      const a = service.attachProjectScope({ key: "a", db, dailyDatabase: { dbPath, projectId: "p" } });
      const b = service.attachProjectScope({
        key: "b", db: sibling, dailyDatabase: { dbPath: siblingPath, projectId: "sibling" },
      });
      const cancelled = a.getDailyProjectUsageStats(range.until);
      const other = b.getDailyProjectUsageStats(range.until);
      a.dispose();
      const [first, second] = await Promise.allSettled([cancelled, other]);
      expect(first).toMatchObject({ status: "rejected", reason: { name: "AbortError" } });
      expect(second).toMatchObject({ status: "fulfilled", value: { summary: { trackedAdeTokens: 42 } } });
      b.dispose();
    } finally {
      service.dispose();
      sibling.close();
    }
  });

  it("reads interactive project usage off-thread on WAL and retains local stats before WAL is enabled", async () => {
    db.run(`insert into ai_usage_log(id, timestamp, feature, provider, input_tokens, duration_ms, success)
            values ('interactive', ?, 'chat', 'claude', 42, 200, 1)`, [at(8)]);
    db.run(`insert into usage_events(id, project_id, client_surface, action, feature, occurred_at)
            values ('interactive-event', 'p', 'desktop', 'chat.send', 'chat', ?)`, [at(8)]);
    expect(fs.statSync(dbPath + "-wal").size).toBeGreaterThan(0);

    const service = createUsageTrackingService({
      logger,
      dependencies: {
        scanClaudeLogs: async () => [],
        scanGitHubStats: async () => { throw new Error("offline"); },
      },
    });
    const scope = service.attachProjectScope({ key: "interactive", db, dailyDatabase: { dbPath, projectId: "p" } });
    try {
      const pending = scope.getAdeUsageStats({ ...range, scope: "project" });
      const concurrent = scope.getAdeUsageStats({ ...range, scope: "project" });
      expect(hasActiveUsageStatsWorker(dbPath)).toBe(true);
      const stats = await pending;
      expect(hasActiveUsageStatsWorker(dbPath)).toBe(false);
      expect((await concurrent).summary).toEqual(stats.summary);
      expect(stats.summary).toMatchObject({ trackedAdeTokens: 42, totalInteractions: 1 });

      // Live updates ask for the preset again without supplying a timestamp.
      const now = Date.parse(at(8, 13));
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      try {
        const first = scope.getAdeUsageStats({ preset: "7d", scope: "project" });
        clock.mockReturnValue(now + 100);
        const second = scope.getAdeUsageStats({ preset: "7d", scope: "project" });
        const firstStats = await first;
        const queuedAnotherScan = hasActiveUsageStatsWorker(dbPath);
        const secondStats = await second;
        expect(queuedAnotherScan).toBe(false);
        expect(secondStats.summary).toEqual(firstStats.summary);
        expect(secondStats.range.until).toBe(new Date(now + 100).toISOString());
      } finally {
        clock.mockRestore();
      }

      expect(db.all<{ journal_mode: string }>("PRAGMA journal_mode = DELETE")[0]?.journal_mode).toBe("delete");
      db.run(`insert into usage_events(id, project_id, client_surface, action, feature, occurred_at)
              values ('non-wal-event', 'p', 'desktop', 'chat.send', 'chat', ?)`, [at(8)]);
      const localStats = await scope.getAdeUsageStats({ since: range.since, until: range.until, scope: "project" });
      expect(hasActiveUsageStatsWorker(dbPath)).toBe(false);
      expect(localStats.summary).toMatchObject({ trackedAdeTokens: 42, totalInteractions: 2 });
      expect(db.all<{ journal_mode: string }>("PRAGMA journal_mode")[0]?.journal_mode).toBe("delete");
    } finally {
      scope.dispose();
      service.dispose();
    }
  });

  it("cancels queued distinct interactive ranges on scope disposal with AbortError and releases SQLite", async () => {
    const service = createUsageTrackingService({
      logger,
      dependencies: {
        scanClaudeLogs: async () => [],
        scanGitHubStats: async () => { throw new Error("offline"); },
      },
    });
    const scope = service.attachProjectScope({ key: "queued", db, dailyDatabase: { dbPath, projectId: "p" } });
    const priorRange = { since: at(7, 0), until: new Date(2026, 6, 7, 23, 59, 59, 999).toISOString() };
    try {
      const first = scope.getAdeUsageStats({ ...range, scope: "project" });
      const queued = scope.getAdeUsageStats({ ...priorRange, scope: "project" });
      expect(hasActiveUsageStatsWorker(dbPath)).toBe(true);
      scope.dispose();
      const [firstResult, queuedResult] = await Promise.allSettled([first, queued]);
      expect(firstResult).toMatchObject({ status: "rejected", reason: { name: "AbortError" } });
      expect(queuedResult).toMatchObject({ status: "rejected", reason: { name: "AbortError" } });
      expect(hasActiveUsageStatsWorker(dbPath)).toBe(false);
      expect(db.all<{ journal_mode: string }>("PRAGMA journal_mode = DELETE")[0]?.journal_mode).toBe("delete");
    } finally {
      scope.dispose();
      service.dispose();
    }
  });
});
