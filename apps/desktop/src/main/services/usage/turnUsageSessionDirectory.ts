import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AdeTurnUsageProjectKind } from "../../../shared/types";
import { resolveAdeLayout } from "../../../shared/adeLayout";
import { hasTable, openReadOnlyDatabase } from "../projects/readOnlySqlite";
import { pathKey } from "../shared/pathCompare";
import type { TurnUsageSessionDirectoryReader, TurnUsageSessionInfo } from "./turnUsageLedger";

/** A place a chat can run on this computer: a listed project, the scouts' home, or personal chats. */
export type TurnUsageKnownProject = {
  projectId: string | null;
  rootPath: string;
  name: string;
  kind: AdeTurnUsageProjectKind;
};

/** How long the project list and each chat's facts are reused before they are read again. */
const PROJECT_LIST_TTL_MS = 30_000;
const SESSION_INFO_TTL_MS = 60_000;
const MAX_CACHED_SESSIONS = 2_000;
/** SQLite caps bound parameters; ask in chunks well under it. */
const QUERY_CHUNK = 200;

function rootKey(root: string): string {
  return pathKey(path.resolve(root.trim()));
}

/**
 * Reads chat titles from every project this computer lists, so a usage list
 * can name a chat that ran in another project (its owner's own chat). Each
 * project database is opened read-only, asked once for a batch of chats, and
 * closed; answers are cached for a minute. A project no longer listed is
 * never opened, and a database that is missing or will not open reads as
 * "no facts", never as an error.
 */
export function createTurnUsageSessionDirectory(args: {
  listProjects: () => readonly TurnUsageKnownProject[];
  /** Test seam: where a root's database lives. Defaults to the project layout's `dbPath`. */
  dbPathFor?: (rootPath: string) => string;
  openDatabase?: (dbPath: string) => DatabaseSync;
  nowMs?: () => number;
}): TurnUsageSessionDirectoryReader {
  const now = args.nowMs ?? Date.now;
  const dbPathFor = args.dbPathFor ?? ((rootPath: string) => resolveAdeLayout(rootPath).dbPath);
  const openDatabase = args.openDatabase ?? openReadOnlyDatabase;
  let listed: { atMs: number; byKey: Map<string, TurnUsageKnownProject> } | null = null;
  const sessionCache = new Map<string, { atMs: number; info: TurnUsageSessionInfo | null }>();

  const projects = (): Map<string, TurnUsageKnownProject> => {
    const nowMs = now();
    if (listed && nowMs - listed.atMs < PROJECT_LIST_TTL_MS) return listed.byKey;
    const byKey = new Map<string, TurnUsageKnownProject>();
    try {
      for (const project of args.listProjects()) {
        if (!project.rootPath?.trim()) continue;
        const key = rootKey(project.rootPath);
        if (!byKey.has(key)) byKey.set(key, project);
      }
    } catch {
      // No list: no project is known, so none is opened.
    }
    listed = { atMs: nowMs, byKey };
    return byKey;
  };

  const project = (projectRoot: string | null) => {
    if (!projectRoot?.trim()) return null;
    const found = projects().get(rootKey(projectRoot));
    return found ? { projectId: found.projectId, name: found.name, kind: found.kind } : null;
  };

  const readSessions = (rootPath: string, ids: readonly string[]): Map<string, TurnUsageSessionInfo> => {
    const found = new Map<string, TurnUsageSessionInfo>();
    const dbPath = dbPathFor(rootPath);
    if (!fs.existsSync(dbPath)) return found;
    let db: DatabaseSync | null = null;
    try {
      db = openDatabase(dbPath);
      if (!hasTable(db, "terminal_sessions")) return found;
      for (let start = 0; start < ids.length; start += QUERY_CHUNK) {
        const chunk = ids.slice(start, start + QUERY_CHUNK);
        const rows = db
          .prepare(`select id, title, lane_id from terminal_sessions where id in (${chunk.map(() => "?").join(",")})`)
          .all<{ id: string; title: string | null; lane_id: string | null }>(...chunk);
        for (const row of rows) found.set(row.id, { title: row.title ?? null, laneId: row.lane_id ?? null });
      }
    } catch {
      // A locked, removed or older database names nothing; the list falls back.
    } finally {
      try {
        db?.close();
      } catch {
        // Already closed.
      }
    }
    return found;
  };

  return {
    project,
    sessions(projectRoot, sessionIds) {
      const result = new Map<string, TurnUsageSessionInfo>();
      const known = projectRoot?.trim() ? projects().get(rootKey(projectRoot)) : undefined;
      if (!known) return result;
      const nowMs = now();
      const prefix = `${rootKey(known.rootPath)}\u0000`;
      const missing: string[] = [];
      for (const id of new Set(sessionIds)) {
        if (!id) continue;
        const cached = sessionCache.get(prefix + id);
        if (cached && nowMs - cached.atMs < SESSION_INFO_TTL_MS) {
          if (cached.info) result.set(id, cached.info);
        } else {
          missing.push(id);
        }
      }
      if (missing.length > 0) {
        const read = readSessions(known.rootPath, missing);
        for (const id of missing) {
          const info = read.get(id) ?? null;
          sessionCache.delete(prefix + id);
          sessionCache.set(prefix + id, { atMs: nowMs, info });
          if (info) result.set(id, info);
        }
        while (sessionCache.size > MAX_CACHED_SESSIONS) {
          const oldest = sessionCache.keys().next().value;
          if (oldest === undefined) break;
          sessionCache.delete(oldest);
        }
      }
      return result;
    },
  };
}
