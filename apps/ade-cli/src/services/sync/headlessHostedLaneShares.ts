import { Worker } from "node:worker_threads";
import { ADE_DIR_NAME, LEGACY_ADE_DIR_NAME } from "../../../../desktop/src/shared/adeDirNames";
import {
  LANE_SHARE_HOSTED_COUNT_SQL,
  LANE_SHARE_LINK_RIGHTS_MAX_AGE_MS,
  LANE_SHARE_LINK_RIGHTS_TABLE,
  LANE_SHARE_RIGHTS_TABLE,
} from "../../../../desktop/src/main/services/lanes/laneShareRightsStore";
import { assertStorageAnswering } from "../../../../desktop/src/main/services/state/unansweringRoots";

/**
 * Lane shares and share links hosted across the machine's registered
 * projects, open or not (a guest's claim opens a closed one), for the brain's
 * clean idle exit (`brainCleanIdleExit.ts`).
 *
 * Each project's database is read read-only with `node:sqlite` (no cr-sqlite,
 * no runtime boot), and the whole read, stat, open and query alike, runs on a
 * short-lived worker thread with a deadline: a project on a stalled drive can
 * neither block the brain's event loop nor its file-worker pool. One scan runs
 * at a time; a worker past its deadline is given up on, and no new scan starts
 * until it has exited, so at most one thread waits on a stalled drive.
 */

/** The whole scan gives up after this, and the count is unknown. */
const SCAN_DEADLINE_MS = 5_000;

// A string, not a function's source: the bundle is minified, and a function
// stringified into a worker loses the names it reached outside itself.
// The data folder is chosen by `chooseAdeDirName`'s rules (`adeDirNames.ts`;
// keep the two in step), so a legacy `.ade` left beside a migrated `.daex`
// is not counted. Unlike that resolver, a stat that fails for any reason but
// a missing entry (no permission, a broken mount) throws: only a missing
// database counts as none, so an unreadable one never hides behind the
// other folder name.
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { roots, currentName, legacyName, rightsTable, linkRightsTable, grantsSql, linksSql, linksSince } = workerData;
const missing = (error) => Boolean(error) && (error.code === "ENOENT" || error.code === "ENOTDIR");
const statOrNull = (target) => { try { return fs.statSync(target); } catch (error) { if (missing(error)) return null; throw error; } };
const lstatOrNull = (target) => { try { return fs.lstatSync(target); } catch (error) { if (missing(error)) return null; throw error; } };
const isRealDirectory = (target) => { const stat = lstatOrNull(target); return Boolean(stat) && stat.isDirectory(); };
const holdsState = (dir) => statOrNull(path.join(dir, "ade.db")) !== null;
const leadsTo = (link, target) => { try { return fs.realpathSync(link) === fs.realpathSync(target); } catch { return false; } };
function dataFolder(root) {
  const current = path.join(root, currentName);
  const legacy = path.join(root, legacyName);
  if (isRealDirectory(current)) {
    if (isRealDirectory(legacy) && !holdsState(current) && holdsState(legacy)) return legacy;
    return current;
  }
  const currentStat = lstatOrNull(current);
  if (currentStat && currentStat.isSymbolicLink()) return leadsTo(current, legacy) || !isRealDirectory(legacy) ? current : legacy;
  const legacyStat = lstatOrNull(legacy);
  if (legacyStat && !(legacyStat.isSymbolicLink() && statOrNull(legacy) === null)) return legacy;
  return current;
}
try {
  let total = 0;
  for (const root of roots) {
    const dbPath = path.join(dataFolder(root), "ade.db");
    if (statOrNull(dbPath) === null) continue;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 1000");
      // Grants predate links. Check each table in the same snapshot so a link
      // converted to a grant between counts cannot disappear from both.
      db.exec("BEGIN");
      const hasTable = db.prepare("select 1 from sqlite_master where type = 'table' and name = ?");
      const grants = hasTable.get(rightsTable) ? Number(db.prepare(grantsSql).get().n) : 0;
      const links = hasTable.get(linkRightsTable) ? Number(db.prepare(linksSql).get(linksSince).n) : 0;
      db.exec("COMMIT");
      if (!Number.isFinite(grants) || !Number.isFinite(links)) throw new Error("lane share count unreadable");
      total += grants + links;
    } finally {
      db.close();
    }
  }
  parentPort.postMessage({ ok: true, total });
} catch (error) {
  parentPort.postMessage({ ok: false, error: String((error && error.message) || error) });
}
`;

let stuckWorker: Worker | null = null;

/** Rejects when any project cannot answer (no permission, corrupt, a stalled or unanswering folder): unknown. */
export function countHostedLaneSharesOnDisk(projectRoots: readonly string[]): Promise<number> {
  for (const root of projectRoots) assertStorageAnswering(root);
  if (projectRoots.length === 0) return Promise.resolve(0);
  if (stuckWorker) return Promise.reject(new Error("an earlier hosted-share read is still waiting on storage"));
  return new Promise<number>((resolve, reject) => {
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: {
        roots: [...projectRoots],
        currentName: ADE_DIR_NAME,
        legacyName: LEGACY_ADE_DIR_NAME,
        rightsTable: LANE_SHARE_RIGHTS_TABLE,
        linkRightsTable: LANE_SHARE_LINK_RIGHTS_TABLE,
        grantsSql: LANE_SHARE_HOSTED_COUNT_SQL.grants,
        linksSql: LANE_SHARE_HOSTED_COUNT_SQL.links,
        linksSince: Date.now() - LANE_SHARE_LINK_RIGHTS_MAX_AGE_MS,
      },
    });
    worker.unref();
    let settled = false;
    const done = (error: Error | null, total?: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      void worker.terminate().catch(() => undefined);
      if (error) reject(error);
      else resolve(total ?? 0);
    };
    const deadline = setTimeout(() => {
      if (settled) return;
      // `terminate` cannot interrupt a native call stuck on the drive.
      stuckWorker = worker;
      worker.once("exit", () => {
        if (stuckWorker === worker) stuckWorker = null;
      });
      done(new Error("project storage did not answer"));
    }, SCAN_DEADLINE_MS);
    deadline.unref();
    worker.once("message", (answer: { ok: boolean; total?: number; error?: string }) =>
      done(answer.ok ? null : new Error(answer.error ?? "hosted share read failed"), answer.total));
    worker.once("error", (error) => done(error instanceof Error ? error : new Error(String(error))));
    worker.once("exit", () => done(new Error("hosted share read stopped")));
  });
}
