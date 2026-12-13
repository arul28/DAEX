import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AdeTurnUsageProjectKind, AdeTurnUsageRecord, AdeTurnUsageSummaryRow } from "../../../shared/types";
import { resolveAdeLayout } from "../../../shared/adeLayout";
import { setBounded } from "../../../shared/boundedMap";
import { turnUsageRowRole } from "../../../shared/turnUsagePresentation";
import { createPerKeyThrottle } from "../device/deviceMaintenance";
import type { Logger } from "../logging/logger";
import { hasTable, openReadOnlyDatabase } from "../projects/readOnlySqlite";
import { pathKey } from "../shared/pathCompare";
import { getErrorMessage } from "../shared/utils";
import { assertStorageAnswering } from "../state/unansweringRoots";

/** A place a chat can run on this computer: a listed project, the scouts' home, or personal chats. */
export type TurnUsageKnownProject = {
  projectId: string | null;
  rootPath: string;
  name: string;
  kind: AdeTurnUsageProjectKind;
};

/** A chat's facts as its project's database knows them. */
export type TurnUsageSessionInfo = { title: string | null; laneId: string | null };

/**
 * Every project this computer lists, and what their databases say about a
 * chat (`turnUsageSessionDirectory.ts`). Lets a usage list name another
 * project's chat; it is the owner's own computer, so that is theirs to see.
 */
export type TurnUsageSessionDirectoryReader = {
  /** The listed project (or scouts' or personal chats' home) at this root, else null. */
  project(projectRoot: string | null): { projectId: string | null; name: string; kind: AdeTurnUsageProjectKind } | null;
  /** The chats of the listed project at `projectRoot` that its database knows. Never throws. */
  sessions(projectRoot: string, sessionIds: readonly string[]): Map<string, TurnUsageSessionInfo>;
};

/** What the ledger's own rows say about one chat. */
type LedgerSessionFacts = { projectRoot: string | null; parentSessionId: string | null; botId: string | null; atMs: number };

/** Each chat's newest project root, parent and scout, from the ledger rows in hand. */
function ledgerSessionFacts(rows: readonly AdeTurnUsageRecord[]): Map<string, LedgerSessionFacts> {
  const facts = new Map<string, LedgerSessionFacts>();
  for (const row of rows) {
    const atMs = Date.parse(row.at);
    const known = facts.get(row.sessionId);
    if (!known) {
      facts.set(row.sessionId, {
        projectRoot: row.projectRoot ?? null,
        parentSessionId: row.parentSessionId ?? null,
        botId: row.botId ?? null,
        atMs,
      });
      continue;
    }
    if (!(atMs < known.atMs)) {
      known.atMs = atMs;
      if (row.projectRoot) known.projectRoot = row.projectRoot;
    }
    if (row.parentSessionId) known.parentSessionId = row.parentSessionId;
    if (row.botId) known.botId = row.botId;
  }
  return facts;
}

/** The chat at the top of a subagent's parent chain, as far as the ledger's rows reach. */
function rootSessionOf(sessionId: string, facts: ReadonlyMap<string, LedgerSessionFacts>): string {
  const seen = new Set<string>([sessionId]);
  let current = sessionId;
  for (let depth = 0; depth < 32; depth += 1) {
    const parent = facts.get(current)?.parentSessionId ?? null;
    if (!parent || seen.has(parent)) break;
    seen.add(parent);
    current = parent;
  }
  return current;
}

/**
 * Names each grouped chat: its title from its own project's database (the
 * calling project's first, then any project this computer lists), its
 * project, its role, its scout, and the chat at the top of a subagent's
 * chain. A project no longer listed, or a database that cannot be read,
 * leaves the title null; the caller shows a fallback. The ledger's summary
 * calls it for `groupBy: "session"` rows.
 */
export function nameSessionRows(
  rows: AdeTurnUsageSummaryRow[],
  ledgerRows: readonly AdeTurnUsageRecord[],
  options: {
    sessionInfo?: (sessionId: string) => TurnUsageSessionInfo | null;
    directory?: TurnUsageSessionDirectoryReader | null;
    logger?: Pick<Logger, "warn"> | null;
  },
): AdeTurnUsageSummaryRow[] {
  const facts = ledgerSessionFacts(ledgerRows);
  // A lookup that throws leaves its rows untitled; the list still shows.
  const lookupFailed = (lookup: string, error: unknown): void => {
    if (nameLookupWarnThrottle.take(lookup)) {
      options.logger?.warn("usage.session_name_lookup_failed", { lookup, error: getErrorMessage(error) });
    }
  };
  const callerInfo = new Map<string, TurnUsageSessionInfo | null>();
  const fromCaller = (sessionId: string): TurnUsageSessionInfo | null => {
    if (!callerInfo.has(sessionId)) {
      let info: TurnUsageSessionInfo | null = null;
      try {
        info = options.sessionInfo ? options.sessionInfo(sessionId) : null;
      } catch (error) {
        lookupFailed("caller", error);
        info = null;
      }
      callerInfo.set(sessionId, info);
    }
    return callerInfo.get(sessionId) ?? null;
  };
  const projectOf = (root: string | null) => {
    try {
      return options.directory?.project(root) ?? null;
    } catch (error) {
      lookupFailed("project", error);
      return null;
    }
  };
  // One read per project database for every chat it is asked about.
  const wanted = new Map<string, Set<string>>();
  const want = (sessionId: string | null | undefined) => {
    if (!sessionId || fromCaller(sessionId)?.title) return;
    const root = facts.get(sessionId)?.projectRoot ?? null;
    if (!root || !projectOf(root)) return;
    const ids = wanted.get(root) ?? new Set<string>();
    ids.add(sessionId);
    wanted.set(root, ids);
  };
  const roots = new Map<string, string>();
  for (const row of rows) {
    if (!row.sessionId) continue;
    want(row.sessionId);
    const root = rootSessionOf(row.sessionId, facts);
    roots.set(row.sessionId, root);
    if (root !== row.sessionId) want(root);
    if (row.orchestrationParentSessionId) want(row.orchestrationParentSessionId);
  }
  const directoryInfo = new Map<string, TurnUsageSessionInfo>();
  for (const [root, ids] of wanted) {
    let found: Map<string, TurnUsageSessionInfo> | null = null;
    try {
      found = options.directory?.sessions(root, [...ids]) ?? null;
    } catch (error) {
      lookupFailed("sessions", error);
      found = null;
    }
    for (const [id, info] of found ?? []) directoryInfo.set(id, info);
  }
  const titleOf = (sessionId: string | null | undefined): string | null => {
    if (!sessionId) return null;
    return fromCaller(sessionId)?.title?.trim() || directoryInfo.get(sessionId)?.title?.trim() || null;
  };
  return rows.map((row) => {
    if (!row.sessionId) return row;
    const own = facts.get(row.sessionId) ?? null;
    const info = fromCaller(row.sessionId);
    const project = projectOf(own?.projectRoot ?? null);
    const rootId = roots.get(row.sessionId) ?? row.sessionId;
    const botId = own?.botId ?? (rootId !== row.sessionId ? facts.get(rootId)?.botId ?? null : null);
    const parentTitle = row.orchestrationParentSessionId ? titleOf(row.orchestrationParentSessionId) : null;
    const rootTitle = rootId !== row.sessionId ? titleOf(rootId) : null;
    const projectName = project?.name
      ?? (own?.projectRoot ? path.basename(path.resolve(own.projectRoot)) || null : null);
    return {
      ...row,
      sessionTitle: titleOf(row.sessionId),
      laneId: row.laneId ?? info?.laneId ?? directoryInfo.get(row.sessionId)?.laneId ?? null,
      inProject: Boolean(info),
      ...(parentTitle ? { parentSessionTitle: parentTitle } : {}),
      projectName,
      projectId: project?.projectId ?? null,
      projectKind: project?.kind ?? null,
      botId,
      // The same rule the clients read a row's role by.
      role: turnUsageRowRole({
        isSubagent: row.isSubagent,
        identityKey: row.identityKey,
        surface: row.surface,
        projectKind: project?.kind ?? null,
      }),
      ...(rootId !== row.sessionId ? { rootSessionId: rootId, rootSessionTitle: rootTitle } : {}),
    };
  });
}

/** How long the project list and each chat's facts are reused before they are read again. */
const PROJECT_LIST_TTL_MS = 30_000;
const SESSION_INFO_TTL_MS = 60_000;
const MAX_CACHED_SESSIONS = 2_000;
const WARN_EVERY_MS = 10 * 60_000;
const nameLookupWarnThrottle = createPerKeyThrottle(WARN_EVERY_MS);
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
  logger?: Pick<Logger, "warn"> | null;
}): TurnUsageSessionDirectoryReader {
  const now = args.nowMs ?? Date.now;
  /** One warning per kind every ten minutes: the list falls back, so a broken database must not flood the log. */
  const warnThrottle = createPerKeyThrottle(WARN_EVERY_MS, now);
  const warn = (event: string, meta: Record<string, unknown>): void => {
    if (warnThrottle.take(event)) args.logger?.warn(event, meta);
  };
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
    } catch (error) {
      // No list: no project is known, so none is opened.
      warn("usage.session_directory_list_failed", { error: getErrorMessage(error) });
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
    let db: DatabaseSync | null = null;
    try {
      // A folder that stopped answering (a sleeping network drive) is never
      // touched, not even by the exists check, which would hang this thread.
      assertStorageAnswering(dbPath);
      if (!fs.existsSync(dbPath)) return found;
      db = openDatabase(dbPath);
      if (!hasTable(db, "terminal_sessions")) return found;
      for (let start = 0; start < ids.length; start += QUERY_CHUNK) {
        const chunk = ids.slice(start, start + QUERY_CHUNK);
        const rows = db
          .prepare(`select id, title, lane_id from terminal_sessions where id in (${chunk.map(() => "?").join(",")})`)
          .all<{ id: string; title: string | null; lane_id: string | null }>(...chunk);
        for (const row of rows) found.set(row.id, { title: row.title ?? null, laneId: row.lane_id ?? null });
      }
    } catch (error) {
      // A locked, removed or older database names nothing; the list falls back.
      warn("usage.session_directory_read_failed", { error: getErrorMessage(error) });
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
          setBounded(sessionCache, prefix + id, { atMs: nowMs, info }, MAX_CACHED_SESSIONS);
          if (info) result.set(id, info);
        }
      }
      return result;
    },
  };
}
