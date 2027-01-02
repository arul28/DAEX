import fs from "node:fs";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { ADE_DEEPLINK_SCHEME, buildDeeplink } from "../../../shared/deeplinks";
import { laneDisplayName } from "../../../shared/laneDisplayName";
import { NOT_A_VERIFY_LANE_SQL } from "../../../shared/laneCreator";
import { hasColumn, hasTable, openReadOnlyDatabase } from "../projects/readOnlySqlite";
import type { SearchCandidate } from "./searchIndexQuery";
import type { ParsedSearchQuery } from "./searchQueryParser";
import { matchesAllTerms, rankQueryText, substringRanges } from "./searchRanking";

const COLD_LANES_CACHE_MAX = 256;
const COLD_LANES_LIMIT = 500;

type SearchLane = {
  id: string;
  name: string;
  laneType?: string;
  description?: string | null;
  branchRef: string;
  createdAt: string;
};

type ColdLanesCacheEntry = {
  fingerprint: string;
  lanes: SearchLane[];
  truncated: boolean;
};

const coldLanesCache = new Map<string, ColdLanesCacheEntry>();

function sqliteFileFingerprint(dbPath: string): string | null {
  let main: fs.Stats;
  try {
    main = fs.statSync(dbPath);
  } catch {
    return null;
  }
  let wal: fs.Stats | null = null;
  try {
    wal = fs.statSync(`${dbPath}-wal`);
  } catch {
    // no active WAL
  }
  return `${main.mtimeMs}:${main.size}:${wal ? wal.mtimeMs : "-"}:${wal ? wal.size : "-"}`;
}

/**
 * Read active, non-archived lanes from a cold project's `ade.db` without
 * booting its runtime. Memoized by the WAL-safe `(ade.db, ade.db-wal)` stat
 * fingerprint so repeated Cmd+K keystrokes cost ~0.005 ms (zero SQLite opens).
 * Always closes the handle immediately (Windows-safe).
 *
 * Returns `null` when `ade.db` does not exist or cannot be read.
 */
export function readColdProjectLanes(adeDbPath: string): ColdLanesCacheEntry | null {
  const fingerprint = sqliteFileFingerprint(adeDbPath);
  if (!fingerprint) {
    coldLanesCache.delete(adeDbPath);
    return null;
  }
  const cached = coldLanesCache.get(adeDbPath);
  if (cached && cached.fingerprint === fingerprint) {
    coldLanesCache.delete(adeDbPath);
    coldLanesCache.set(adeDbPath, cached);
    return cached;
  }
  let db: DatabaseSyncType | null = null;
  try {
    db = openReadOnlyDatabase(adeDbPath);
    db.exec("PRAGMA busy_timeout = 10");
    if (!hasTable(db, "lanes")) {
      return rememberColdLanes(adeDbPath, { fingerprint, lanes: [], truncated: false });
    }
    const hasDescription = hasColumn(db, "lanes", "description");
    const hasLaneType = hasColumn(db, "lanes", "lane_type");
    const hasBranchRef = hasColumn(db, "lanes", "branch_ref");
    const hasStatus = hasColumn(db, "lanes", "status");
    const hasArchivedAt = hasColumn(db, "lanes", "archived_at");
    const hasCreatedAt = hasColumn(db, "lanes", "created_at");

    const whereParts: string[] = [];
    if (hasStatus) whereParts.push("coalesce(status, 'active') != 'archived'");
    if (hasArchivedAt) whereParts.push("archived_at is null");
    if (hasColumn(db, "lanes", "created_by_json")) whereParts.push(NOT_A_VERIFY_LANE_SQL);
    const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";

    const rows = db
      .prepare(
        `SELECT id, name,
                ${hasDescription ? "description" : "null AS description"},
                ${hasLaneType ? "lane_type" : "'worktree' AS lane_type"},
                ${hasBranchRef ? "branch_ref" : "'' AS branch_ref"},
                ${hasCreatedAt ? "created_at" : "'' AS created_at"}
         FROM lanes
         ${whereClause}
         ORDER BY id ASC
         LIMIT ${COLD_LANES_LIMIT + 1}`
      )
      .all() as Array<{
        id?: unknown;
        name?: unknown;
        description?: unknown;
        lane_type?: unknown;
        branch_ref?: unknown;
        created_at?: unknown;
      }>;

    const lanes: SearchLane[] = [];
    for (const row of rows.slice(0, COLD_LANES_LIMIT)) {
      if (typeof row.id !== "string" || !row.id) continue;
      const name = typeof row.name === "string" ? row.name : row.id;
      const laneType = row.lane_type === "primary" ? "primary" : "worktree";
      lanes.push({
        id: row.id,
        name,
        laneType,
        description: typeof row.description === "string" ? row.description : null,
        branchRef: typeof row.branch_ref === "string" ? row.branch_ref : "",
        createdAt: typeof row.created_at === "string" ? row.created_at : "",
      });
    }
    return rememberColdLanes(adeDbPath, { fingerprint, lanes, truncated: rows.length > COLD_LANES_LIMIT });
  } catch {
    // Transient open/busy failure: do not cache so a later call can retry.
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

function rememberColdLanes(adeDbPath: string, entry: ColdLanesCacheEntry): ColdLanesCacheEntry {
  if (coldLanesCache.size >= COLD_LANES_CACHE_MAX) {
    const oldest = coldLanesCache.keys().next().value;
    if (oldest !== undefined) coldLanesCache.delete(oldest);
  }
  coldLanesCache.set(adeDbPath, entry);
  return entry;
}

export function resolveSearchLane(lanes: readonly SearchLane[], requested: string): string | null {
  const needle = requested.toLowerCase();
  const match =
    lanes.find((lane) => lane.id === requested) ??
    lanes.find((lane) => lane.name.toLowerCase() === needle) ??
    lanes.find((lane) => laneDisplayName(lane).toLowerCase() === needle) ??
    lanes.find((lane) => lane.name.toLowerCase().includes(needle));
  return match?.id ?? null;
}

/** Unscoped file searches and their cached paths must refer to the same workspace. */
export function searchFileWorkspace(lanes: readonly SearchLane[]): SearchLane | undefined {
  return lanes.find((lane) => lane.laneType === "primary") ?? lanes[0];
}

/** Match both the stored and visible name. Only the visible name belongs in the result. */
export function laneCandidate(
  lane: SearchLane, parsed: ParsedSearchQuery, matchAll: boolean, queryText: string
): SearchCandidate | null {
  if (parsed.sinceIso && lane.createdAt < parsed.sinceIso) return null;
  const title = laneDisplayName(lane);
  const haystack = [lane.name, title, lane.description, lane.branchRef].join("\n");
  if (!matchAll && !matchesAllTerms(haystack, parsed)) return null;
  const snippet = (lane.description || lane.branchRef).slice(0, 240);
  let deepLink: string;
  try {
    deepLink = buildDeeplink({ kind: "lane", laneId: lane.id }, { form: "ade" });
  } catch {
    deepLink = `${ADE_DEEPLINK_SCHEME}://lane/${encodeURIComponent(lane.id)}`;
  }
  return {
    docId: `lane:${lane.id}`, kind: "lane", title, rankTitle: title, laneId: lane.id, laneName: title,
    sessionId: null, deepLink, updatedAt: lane.createdAt, bm25: 0, snippet,
    matchRanges: substringRanges(snippet, queryText),
  };
}

export function matchColdLaneCandidates(lanes: readonly SearchLane[], parsed: ParsedSearchQuery, matchAll: boolean) {
  const queryText = rankQueryText(parsed);
  const out: SearchCandidate[] = [];
  for (const lane of lanes) {
    const candidate = laneCandidate(lane, parsed, matchAll, queryText);
    if (candidate) out.push(candidate);
  }
  return out;
}
