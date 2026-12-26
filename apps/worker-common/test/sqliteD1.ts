import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

/**
 * D1 over node:sqlite, for the Worker suites that need the real schema and SQL.
 * Each Worker's `test/sqliteD1.ts` binds it to that Worker's own migrations. A
 * batch is one transaction, as on D1.
 */

export type SqliteRow = Record<string, unknown>;
type SqliteStatement = {
  run(...params: unknown[]): { changes: number | bigint };
  get(...params: unknown[]): SqliteRow | undefined;
  all(...params: unknown[]): SqliteRow[];
  columns(): unknown[];
};
export type SqliteDb = {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  serialize(): Uint8Array;
  deserialize(buffer: Uint8Array): void;
  close(): void;
};
// Loaded at run time: the test runner's resolver does not know `node:sqlite`.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string, options?: { limits?: { column?: number } }) => SqliteDb;
};

/**
 * D1's own SQLite limit: 100 columns, in a table and in a query's result
 * (`too many columns in result set`). SQLite's default is 2000, so a query
 * past D1's cap passes here and fails in production without it.
 */
const D1_LIMITS = { limits: { column: 100 } };

/** Every `.sql` file of a Worker's `migrations` folder, in the order Wrangler applies them. */
export function migrationFiles(dir: string): string[] {
  return fs.readdirSync(dir).filter((name) => name.endsWith(".sql")).sort().map((name) => path.join(dir, name));
}

/**
 * Opens databases with `sqlFiles` applied. The files run once per test process;
 * each `:memory:` database then loads a snapshot of the result, which gives the
 * same schema and seed rows in ~0.1 ms instead of ~350 ms for 130+ files.
 */
export function migratedDb(sqlFiles: string[]): (file?: string) => SqliteDb {
  let snapshot: Uint8Array | null = null;
  const migrate = (db: SqliteDb) => {
    for (const file of sqlFiles) db.exec(fs.readFileSync(file, "utf8"));
    return db;
  };
  return (file = ":memory:") => {
    const db = new DatabaseSync(file, D1_LIMITS);
    if (file !== ":memory:" || typeof db.serialize !== "function" || typeof db.deserialize !== "function") return migrate(db);
    if (!snapshot) {
      const template = migrate(new DatabaseSync(":memory:", D1_LIMITS));
      snapshot = template.serialize();
      template.close();
    }
    db.deserialize(snapshot);
    return db;
  };
}

/** A second connection to a database file another one migrated. */
export const openDbFile = (file: string): SqliteDb => new DatabaseSync(file, D1_LIMITS);

/** The D1 binding over `db`, plus the direct access a test seeds and asserts with. */
export function d1Over(db: SqliteDb) {
  let fault: ((sql: string, params: unknown[]) => boolean) | null = null;
  let batchFailure: number | null = null;
  let batchObserver: { index: number; observe: () => Promise<void> } | null = null;
  const barriers: Array<{ match: RegExp; missing: number; release: () => void; released: Promise<void> }> = [];
  const interruptions: Array<{ match: RegExp; left: number; act: () => void | Promise<void> }> = [];
  const writes: Array<{ sql: string; changes: number }> = [];

  const execute = (sql: string, params: unknown[]) => {
    if (fault?.(sql, params)) throw new Error("D1_ERROR: injected");
    const prepared = db.prepare(sql);
    // As in D1, a statement with result columns answers its rows: a read, or a write with `returning`.
    const answersRows = prepared.columns().length > 0;
    const isWrite = !answersRows || /\breturning\b/i.test(sql);
    const results = answersRows ? prepared.all(...params) : [];
    const changes = answersRows ? (isWrite ? results.length : 0) : Number(prepared.run(...params).changes);
    if (isWrite) writes.push({ sql, changes });
    return { success: true, results, meta: { changes } };
  };

  const statement = (sql: string, params: unknown[] = []) => ({
    bind: (...next: unknown[]) => statement(sql, next),
    run: async () => execute(sql, params),
    all: async <T>() => execute(sql, params) as { success: boolean; results: T[]; meta: { changes: number } },
    first: async <T>() => {
      const interruption = interruptions.find(({ match, left }) => left > 0 && match.test(sql));
      if (interruption) {
        interruption.left -= 1;
        await interruption.act();
      }
      const row = (execute(sql, params).results[0] ?? null) as T | null;
      const barrier = barriers.find(({ match, missing }) => missing > 0 && match.test(sql));
      if (barrier) {
        barrier.missing -= 1;
        if (barrier.missing === 0) barrier.release();
        await barrier.released;
      }
      return row;
    },
    /** The statement inside its batch's transaction. */
    apply: () => execute(sql, params),
  });

  const DB = {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: Array<ReturnType<typeof statement>>) => {
      const failure = batchFailure;
      const observer = batchObserver;
      batchFailure = null;
      batchObserver = null;
      db.exec("begin");
      try {
        const results = [];
        for (const [index, entry] of statements.entries()) {
          if (index === failure) throw new Error(`injected batch failure at statement ${index}`);
          results.push(entry.apply());
          if (index === observer?.index) await observer.observe();
        }
        db.exec("commit");
        return results;
      } catch (error) {
        db.exec("rollback");
        throw error;
      }
    },
  } as unknown as D1Database;

  const rows = <T = SqliteRow>(sql: string, ...params: unknown[]) =>
    db.prepare(sql).all(...params).map((row) => ({ ...row })) as T[];

  return {
    DB,
    /** The database itself, for prepared bulk seeds and schema changes. */
    native: db,
    /** Each write that ran, in order, with the rows it changed. */
    writes,
    /** Every statement `next` answers true for throws, as D1 does when a table is missing or the database is unwell. */
    injectFault: (next: typeof fault) => { fault = next; },
    /** The next batch throws in place of its statement `index`, so the statements before it must roll back. */
    failNextBatchAt: (index: number) => { batchFailure = index; },
    /** Runs `observe` inside the next batch's transaction, after its statement `index`. */
    observeNextBatchAfter: (index: number, observe: () => Promise<void>) => { batchObserver = { index, observe }; },
    /**
     * Runs `act` before each of the next `times` `first()` calls whose SQL
     * matches: it can throw D1's own error, wait, or write what a concurrent
     * request would have written.
     */
    beforeFirst: (match: RegExp, times: number, act: () => void | Promise<void>) => { interruptions.push({ match, left: times, act }); },
    /**
     * Holds each `first()` whose SQL matches until `count` of them have read, so
     * concurrent requests all read before any of them writes. Resolves then.
     */
    holdReads: (match: RegExp, count: number): Promise<void> => {
      let release = () => {};
      const released = new Promise<void>((resolve) => { release = resolve; });
      barriers.push({ match, missing: count, release, released });
      return released;
    },
    insert: (table: string, row: SqliteRow) => {
      const keys = Object.keys(row);
      db.prepare(`insert into ${table} (${keys.join(", ")}) values (${keys.map(() => "?").join(", ")})`).run(...Object.values(row));
    },
    exec: (sql: string, ...params: unknown[]) => { db.prepare(sql).run(...params); },
    row: (sql: string, ...params: unknown[]) => db.prepare(sql).get(...params) as SqliteRow,
    rows,
    /** Every row of `table`, in insert order. It is a copy, so its type is read-only: a test changes a row with `exec` or `insert`. */
    stored: <T>(table: string): ReadonlyArray<Readonly<T>> => rows<T>(`select * from ${table} order by rowid`),
  };
}
