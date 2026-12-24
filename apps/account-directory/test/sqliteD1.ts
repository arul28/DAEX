import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

/**
 * D1 over node:sqlite with every migration in `../migrations` applied, for
 * suites that need the real schema and SQL. A batch is one transaction, as on
 * D1. Older suites carry their own copy of this; new ones import it.
 */

type SqliteStatement = {
  run(...params: unknown[]): { changes: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
};
export type MigratedMemoryDb = {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  serialize(): Uint8Array;
  deserialize(buffer: Uint8Array): void;
  close(): void;
};
// Loaded at run time: the test runner's resolver does not know `node:sqlite`.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string, options?: { limits?: { column?: number } }) => MigratedMemoryDb;
};

/**
 * D1's own SQLite limit: 100 columns, in a table and in a query's result
 * (`too many columns in result set`). SQLite's default is 2000, so a query
 * past D1's cap passes here and fails in production without it.
 */
export const D1_LIMITS = { limits: { column: 100 } };

// Apply every migration in `../migrations` once per worker and snapshot the
// resulting SQLite database bytes. Hydrating each test's `:memory:` handle
// via `deserialize()` produces an identical byte-for-byte schema and seed
// state in ~0.1 ms instead of re-reading and executing 130+ SQL files (~350 ms).
let migratedSnapshot: Uint8Array | null = null;
let cachedMigrationSql: string[] | null = null;

function readMigrationSql(): string[] {
  if (cachedMigrationSql) return cachedMigrationSql;
  const dir = path.join(__dirname, "../migrations");
  cachedMigrationSql = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((file) => fs.readFileSync(path.join(dir, file), "utf8"));
  return cachedMigrationSql;
}

function getMigratedSnapshot(): Uint8Array | null {
  if (migratedSnapshot) return migratedSnapshot;
  const template = new DatabaseSync(":memory:", D1_LIMITS);
  if (typeof template.serialize !== "function" || typeof template.deserialize !== "function") {
    template.close();
    return null;
  }
  for (const sql of readMigrationSql()) template.exec(sql);
  migratedSnapshot = template.serialize();
  template.close();
  return migratedSnapshot;
}

export function openMigratedMemoryDb(): MigratedMemoryDb {
  const db = new DatabaseSync(":memory:", D1_LIMITS);
  const snapshot = getMigratedSnapshot();
  if (snapshot) {
    db.deserialize(snapshot);
  } else {
    for (const sql of readMigrationSql()) db.exec(sql);
  }
  return db;
}

export function sqliteD1() {
  const db = openMigratedMemoryDb();
  const statement = (sql: string, params: unknown[] = []) => ({
    bind: (...next: unknown[]) => statement(sql, next),
    run: async () => ({ success: true, meta: { changes: Number(db.prepare(sql).run(...params).changes) } }),
    first: async <T>() => (db.prepare(sql).get(...params) ?? null) as T | null,
    all: async <T>() => ({ success: true, results: db.prepare(sql).all(...params) as T[] }),
    // As in D1, a read in a batch answers its rows.
    apply: () => (/^\s*select\b/i.test(sql)
      ? { success: true, results: db.prepare(sql).all(...params), meta: { changes: 0 } }
      : { success: true, meta: { changes: Number(db.prepare(sql).run(...params).changes) } }),
  });
  const DB = {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: Array<ReturnType<typeof statement>>) => {
      db.exec("begin");
      try {
        const results = statements.map((entry) => entry.apply());
        db.exec("commit");
        return results;
      } catch (error) {
        db.exec("rollback");
        throw error;
      }
    },
  } as unknown as D1Database;
  return {
    DB,
    exec: (sql: string, ...params: unknown[]) => { db.prepare(sql).run(...params); },
    rows: (sql: string, ...params: unknown[]) => db.prepare(sql).all(...params).map((row) => ({ ...row })),
  };
}
