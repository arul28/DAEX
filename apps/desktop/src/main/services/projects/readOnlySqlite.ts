import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { assertStorageAnswering } from "../state/unansweringRoots";

type DatabaseSyncConstructor = new (
  dbPath: string,
  options?: { allowExtension?: boolean; readOnly?: boolean },
) => DatabaseSyncType;

export type NodeSqlite = {
  DatabaseSync: DatabaseSyncConstructor;
  backup: (source: DatabaseSyncType, destination: string) => Promise<number>;
};

let nodeSqlite: NodeSqlite | null = null;

/**
 * `node:sqlite`, loaded on the first open. Shared by every caller, including
 * ones that open a database for writing or back one up, so the workaround
 * below lives in one place. A static import is rewritten by the
 * desktop test bundler into a missing `sqlite` URL, so it is a runtime require.
 * Loading it lazily lets modules that load with every ACP dialect, and the
 * usage ledger worker, import this one without paying for SQLite until a
 * database is actually opened.
 */
export function loadNodeSqlite(): NodeSqlite {
  if (!nodeSqlite) {
    const require = createRequire(path.join(process.cwd(), "ade-runtime.cjs"));
    nodeSqlite = require("node:sqlite") as NodeSqlite;
  }
  return nodeSqlite;
}

/** Bytes 18 and 19 of the SQLite header are 2 for a database in write-ahead-log mode. */
function isWalDatabase(dbPath: string): boolean {
  const header = Buffer.alloc(20);
  const fd = fs.openSync(dbPath, "r");
  try {
    return fs.readSync(fd, header, 0, 20, 0) === 20 && header[18] === 2 && header[19] === 2;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * What to open for a read that leaves no files behind. SQLite creates empty
 * `-wal` and `-shm` files beside a WAL database, even for a read-only open.
 * With nothing in the log, the main file is complete, so it opens as
 * `immutable`. A log with content opens normally, to include its newest rows.
 * So does a database with a `-shm` file: a program can have it open, and an
 * immutable read would miss what that program writes next.
 */
export function readOnlyDatabaseTarget(dbPath: string): string {
  let realPath: string;
  try {
    // SQLite keeps the log beside the real file, not beside a link to it.
    realPath = fs.realpathSync(dbPath);
    const wal = fs.statSync(`${realPath}-wal`, { throwIfNoEntry: false });
    if (wal?.size || fs.existsSync(`${realPath}-shm`) || !isWalDatabase(realPath)) return dbPath;
  } catch {
    return dbPath;
  }
  const uri = pathToFileURL(realPath);
  // SQLite refuses a file URL that names a host (a Windows network folder).
  if (uri.host) return dbPath;
  uri.searchParams.set("immutable", "1");
  return uri.href;
}

/**
 * Open `dbPath` read-only. Throws when the file cannot be opened.
 * `leaveNoFiles` is for another tool's store: see `readOnlyDatabaseTarget`.
 */
export function openReadOnlyDatabase(dbPath: string, options: { leaveNoFiles?: boolean } = {}): DatabaseSyncType {
  // A native open: under a folder waiting on a permission prompt it would
  // freeze the calling thread, and no `fs` guard sees it.
  assertStorageAnswering(dbPath);
  const { DatabaseSync } = loadNodeSqlite();
  return new DatabaseSync(options.leaveNoFiles ? readOnlyDatabaseTarget(dbPath) : dbPath, { readOnly: true });
}

export function hasTable(db: DatabaseSyncType, tableName: string): boolean {
  return Boolean(
    db.prepare("select 1 as present from sqlite_master where type = 'table' and name = ? limit 1")
      .get<{ present?: number }>(tableName)?.present,
  );
}

export function hasColumn(
  db: DatabaseSyncType,
  tableName: string,
  columnName: string,
): boolean {
  return db.prepare(`pragma table_info(${tableName})`)
    .all<{ name?: string }>()
    .some((row) => row.name === columnName);
}
