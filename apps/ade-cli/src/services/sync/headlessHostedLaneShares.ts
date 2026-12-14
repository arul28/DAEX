import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { resolveAdeLayout } from "../../../../desktop/src/shared/adeLayout";
import {
  createLaneShareRightsStore,
  LANE_SHARE_RIGHTS_TABLE,
} from "../../../../desktop/src/main/services/lanes/laneShareRightsStore";
import type { AdeDb, SqlValue } from "../../../../desktop/src/main/services/state/kvDb";
import { assertStorageAnswering } from "../../../../desktop/src/main/services/state/unansweringRoots";

// The same cheap cross-project read as `headlessProjectLaneCount.ts`: each
// project's `.ade/ade.db` opened read-only with `node:sqlite`, no cr-sqlite and
// no runtime boot, so a project that is not open still answers.
type DatabaseSyncConstructor = new (
  dbPath: string,
  options?: { readOnly?: boolean },
) => DatabaseSyncType;
const require = createRequire(path.join(process.cwd(), "ade-runtime.cjs"));
const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: DatabaseSyncConstructor };

/** The database's folder must answer a stat this fast before any synchronous read. */
const STORAGE_PROBE_MS = 1_000;

/**
 * Lane shares and share links a project hosts (`countHosted`), read off disk.
 * A project with no database (its folder gone, or never used), or one from
 * before lane shares, hosts none. Rejects when the database cannot answer
 * (locked, corrupt, no permission) or its folder has stopped answering: the
 * folder is probed off the event loop first, so a stalled drive is never
 * opened natively here.
 */
export async function countHostedLaneSharesOnDisk(projectRoot: string): Promise<number> {
  assertStorageAnswering(projectRoot);
  const dbPath = resolveAdeLayout(projectRoot).dbPath;
  let probeTimer: ReturnType<typeof setTimeout> | undefined;
  const stat = await Promise.race([
    fs.promises.stat(dbPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    }),
    new Promise<never>((_, reject) => {
      probeTimer = setTimeout(() => reject(new Error("project storage did not answer")), STORAGE_PROBE_MS);
      probeTimer.unref?.();
    }),
  ]).finally(() => clearTimeout(probeTimer));
  if (!stat) return 0;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 1000");
    const hasTable = db
      .prepare("select 1 as present from sqlite_master where type = 'table' and name = ? limit 1")
      .get(LANE_SHARE_RIGHTS_TABLE);
    if (!hasTable) return 0;
    const readOnlyDb: Pick<AdeDb, "get" | "all" | "run"> = {
      get: <T extends Record<string, unknown>>(sql: string, params: SqlValue[] = []) =>
        (db.prepare(sql).get(...params) as T | undefined) ?? null,
      all: <T extends Record<string, unknown>>(sql: string, params: SqlValue[] = []) =>
        db.prepare(sql).all(...params) as T[],
      run: () => {
        throw new Error("read only");
      },
    };
    const store = createLaneShareRightsStore({ db: readOnlyDb });
    return store.countHosted();
  } finally {
    db.close();
  }
}
