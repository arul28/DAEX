import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openKvDb, type AdeDb } from "../state/kvDb";
import { openFreshKvDb } from "../../../test/freshKvDb";

const testRequire = createRequire(import.meta.url);
const { DatabaseSync } = testRequire("node:sqlite") as {
  DatabaseSync: new (dbPath: string) => DatabaseSyncType;
};

/**
 * Which earlier runs the startup rescan may call dead at once
 * (`listDeadProcessIdentities`): their chats then continue within seconds of
 * a restart instead of after the fresh-activity grace.
 */
describe("process registry: dead runs after a restart", () => {
  const roots: string[] = [];
  const dbs: AdeDb[] = [];
  afterEach(() => {
    for (const db of dbs.splice(0)) db.close();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  const OWN_PID = 69;
  const OTHER_PID = 4_242;
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  // The clock and this process's uptime are fixed: the process started 100 s before "now".
  const NOW_MS = Date.parse("2026-11-17T05:00:00.000Z");
  const PROCESS_START_MS = NOW_MS - 100_000;
  const iso = (ms: number) => new Date(ms).toISOString();

  it.each<[string, { pid: number; startedAt: string; otherPidRunning?: boolean; rowBootId?: string; rowTicks?: number; ownBootId?: string; liveTicks?: number | null; legacyPreUpgradeSchema?: boolean }, boolean]>([
    ["this process's pid from a run before it started (a restarted container reuses the pid): dead", { pid: OWN_PID, startedAt: iso(PROCESS_START_MS - 60_000) }, true],
    ["this process's pid from just before its start, inside the 1 s allowance: not dead", { pid: OWN_PID, startedAt: iso(PROCESS_START_MS - 500) }, false],
    ["this process's pid from a registry it opened earlier (after the process started): not dead", { pid: OWN_PID, startedAt: iso(PROCESS_START_MS + 30_000) }, false],
    ["another pid that is gone: dead", { pid: OTHER_PID, startedAt: iso(PROCESS_START_MS - 60_000), otherPidRunning: false }, true],
    ["another pid that a live sibling still holds in the same boot: not dead", { pid: OTHER_PID, startedAt: iso(PROCESS_START_MS - 60_000), otherPidRunning: true, rowBootId: "boot-1:10", ownBootId: "boot-1:10", rowTicks: 450, liveTicks: 450 }, false],
    ["another pid with no boot_id/ticks (macOS/Windows sleep or NTP step): stays not dead when pid is live", { pid: 164, startedAt: iso(NOW_MS - 3_600_000), otherPidRunning: true }, false],
    ["another pid reused after a container/VM restart (boot_id changed): dead at once", { pid: 164, startedAt: iso(NOW_MS - 45_000), otherPidRunning: true, rowBootId: "boot-old:12", ownBootId: "boot-new:11", rowTicks: 450, liveTicks: 450 }, true],
    ["another pid recycled within the same boot (proc_start_ticks changed): dead at once", { pid: 164, startedAt: iso(NOW_MS - 45_000), otherPidRunning: true, rowBootId: "boot-1:10", ownBootId: "boot-1:10", rowTicks: 450, liveTicks: 980 }, true],
    ["upgraded pre-migration runtime_processes table lacking boot_id/proc_start_ticks migrates cleanly and separates live vs dead owners", { pid: 164, startedAt: iso(NOW_MS - 45_000), otherPidRunning: false, ownBootId: "boot-after-upgrade:7", legacyPreUpgradeSchema: true }, true],
  ])("%s", async (_label, row, dead) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-process-registry-"));
    roots.push(root);
    const dbPath = path.join(root, "ade.db");
    let db: AdeDb;
    if (row.legacyPreUpgradeSchema) {
      const legacy = new DatabaseSync(dbPath);
      legacy.exec(`
        create table runtime_processes (
          pid integer not null,
          role text not null,
          project_root text,
          started_at text not null,
          last_seen text not null,
          primary key (pid, started_at)
        );
      `);
      legacy.prepare(
        "insert into runtime_processes (pid, role, project_root, started_at, last_seen) values (?, ?, ?, ?, ?)",
      ).run(row.pid, "ade-serve-daemon", root, row.startedAt, iso(NOW_MS - 5_000));
      legacy.close();
      db = await openKvDb(dbPath, logger as never);
    } else {
      db = await openFreshKvDb(dbPath, logger as never);
      db.run(
        "insert into runtime_processes (pid, role, project_root, started_at, last_seen, boot_id, proc_start_ticks) values (?, ?, ?, ?, ?, ?, ?)",
        [row.pid, "ade-serve-daemon", root, row.startedAt, iso(NOW_MS - 5_000), row.rowBootId ?? null, row.rowTicks ?? null],
      );
    }
    dbs.push(db);
    vi.useFakeTimers({ now: NOW_MS, toFake: ["Date"] });
    vi.spyOn(process, "uptime").mockReturnValue((NOW_MS - PROCESS_START_MS) / 1000);
    // Loaded after the clock is set: the module reads the process start once, when it loads.
    const { createProcessRegistryService } = await import("./processRegistryService");
    const registry = createProcessRegistryService({
      db,
      logger: logger as never,
      pid: OWN_PID,
      role: "ade-serve-daemon",
      pidLivenessCheck: (pid) => pid === OWN_PID || (pid === row.pid && row.otherPidRunning === true),
      bootId: row.ownBootId ?? null,
      ...(row.legacyPreUpgradeSchema ? { procStartTicks: 1234 } : {}),
      readProcStartTicks: () => row.liveTicks ?? null,
    });

    if (row.legacyPreUpgradeSchema) {
      registry.start();
      try {
        const scope = registry.staleSessionOwnerScope();
        expect(scope.deadOwnerIdentities).toEqual([{ pid: row.pid, startedAt: row.startedAt }]);
        expect(scope.liveOwnerPids.has(OWN_PID)).toBe(true);
        expect(scope.liveOwnerPids.has(row.pid)).toBe(false);
        const ownRow = db.get<{ boot_id: string | null; proc_start_ticks: number | null }>(
          "select boot_id, proc_start_ticks from runtime_processes where pid = ? and started_at = ?",
          [OWN_PID, registry.startedAt],
        );
        expect(ownRow).toEqual({ boot_id: "boot-after-upgrade:7", proc_start_ticks: 1234 });
      } finally {
        registry.stop();
      }
      return;
    }

    const found = registry.listDeadProcessIdentities();

    expect(found.some((identity) => identity.pid === row.pid && identity.startedAt === row.startedAt)).toBe(dead);
    // `isProcessIdentityLive` agrees with `listDeadProcessIdentities`: a provably dead
    // pre-reboot or recycled pid is never reported live even inside the 90 s heartbeat window.
    if (row.pid !== OWN_PID) {
      expect(registry.isProcessIdentityLive(row.pid, row.startedAt)).toBe(!dead);
    }
    // This registry's own run is never dead.
    expect(found.some((identity) => identity.startedAt === registry.startedAt)).toBe(false);
  });
});
