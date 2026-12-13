// Boots fresh DAEX databases with the real code and prints their schema as JSON.
// compute-real-schema-hash.mjs bundles this file with esbuild and runs it in a
// child process; it is never part of the app.
//
//   node schema-probe.cjs <scratch dir> <output json file>
//
// - The project database: openKvDb runs every migration, the lane-share and
//   automation schedule DDL, and makes the cr-sqlite CRR tables.
// - The search index database (searchIndexDb.ts).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openKvDb } from "../../../apps/desktop/src/main/services/state/kvDb";
import { openSearchIndexDb } from "../../../apps/desktop/src/main/services/search/searchIndexDb";

type MasterRow = { type: string; name: string; tbl_name: string; sql: string | null };

const MASTER_SQL = "select type, name, tbl_name, sql from sqlite_master order by type, name";

function canonicalRows(rows: MasterRow[]): Array<{ type: string; name: string; table: string; sql: string }> {
  return rows
    .filter((row) => row.sql && !row.name.startsWith("sqlite_"))
    .map((row) => ({
      type: row.type,
      name: row.name,
      table: row.tbl_name,
      // As SQLite stores it: quoted defaults keep every character.
      sql: String(row.sql),
    }))
    .sort((a, b) => (a.type + a.name < b.type + b.name ? -1 : a.type + a.name > b.type + b.name ? 1 : 0));
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(process.argv[2] || os.tmpdir(), "daex-schema-probe-"));
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  try {
    const db = await openKvDb(path.join(root, ".ade", "ade.db"), logger as never);
    const kvRows = canonicalRows(db.all<MasterRow>(MASTER_SQL));
    const crrTables = db
      .all<{ name: string }>("select name from sqlite_master where type = 'table' and name like '%\\_\\_crsql\\_clock' escape '\\' order by name")
      .map((row) => row.name.replace(/__crsql_clock$/, ""))
      .sort();
    db.flushNow();
    db.close();

    const search = openSearchIndexDb(path.join(root, "search-cache"));
    const searchRows = canonicalRows(search.db.prepare(MASTER_SQL).all() as MasterRow[]);
    search.close();

    if (kvRows.length === 0 || crrTables.length === 0) {
      throw new Error(`Fresh project database looks empty (${kvRows.length} objects, ${crrTables.length} CRR tables).`);
    }
    // A file, not stdout: process.exit below can cut a piped stdout short.
    fs.writeFileSync(process.argv[3], JSON.stringify({ kvDb: kvRows, crrTables, searchIndex: searchRows }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exit(1);
  },
);
