import fs from "node:fs";
import path from "node:path";
import {
  MAX_TRANSPARENT_HISTORY_BYTES,
  openHistoryReadStream,
  readHistoryFileSize
} from "../storage/historyCompression";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { ADE_DEEPLINK_SCHEME, buildDeeplink, isValidRepoRelativePath, type DeeplinkEnvelope, type DeeplinkOwnership } from "../../../shared/deeplinks";
import { isParentVisibleTranscriptEnvelope, parseAgentChatTranscript } from "../../../shared/chatTranscript";
import type { AgentChatEventEnvelope } from "../../../shared/types/chat";
import type { LaneSummary } from "../../../shared/types/lanes";
import type { GitBranchSummary, GitCommitSummary } from "../../../shared/types/git";
import type { PrSummary } from "../../../shared/types/prs";
import { isTrackedAgentCliToolType, type TerminalSessionSummary } from "../../../shared/types/sessions";
import type {
  SearchDocKind,
  SearchIndexStatus,
  SearchQueryArgs,
  SearchQueryResult,
  SearchRebuildResult
} from "../../../shared/types/search";
import type { MaintenanceStepResult } from "../../../shared/types/storage";
import type { Logger } from "../logging/logger";
import {
  SEARCH_INDEX_BUSY_MS,
  SEARCH_INDEX_SCHEMA_VERSION,
  clearSearchIndex,
  compactSearchIndex,
  openSearchIndexDb,
  SearchIndexFts5UnavailableError,
  SEARCH_INDEX_DB_FILENAME,
  type SearchIndexDb
} from "./searchIndexDb";
import {
  isMatchAllQuery,
  parseSearchQuery,
  type ParsedSearchQuery
} from "./searchQueryParser";
import {
  matchesAllTerms,
  substringRanges,
  rankCandidates,
  rankQueryText
} from "./searchRanking";
import {
  candidateToResultItem,
  effectiveSearchKinds,
  queryFtsCandidates,
  type SearchCandidate as Candidate
} from "./searchIndexQuery";
import { laneCandidate, resolveSearchLane, searchFileWorkspace } from "./searchLanes";
import { hydrateFtsSnippets } from "./searchSnippets";
import { chunkTerminalTranscript, sanitizeIndexedText } from "./terminalChunking";
import { isSqliteBusyOrLockedError, retrySqliteBusy } from "../state/sqliteErrors";
import { laneDisplayName } from "../../../shared/laneDisplayName";

/**
 * Universal search over ADE state. Heavy text (chat messages, terminal
 * scrollback, PRs, commits, branches) is FTS5-indexed into the disposable
 * `.ade/cache/search-index.db`; cheap or fast-changing sources (lanes, files,
 * artifacts, Linear issues) are delegated to their owning service at query
 * time so results are always fresh. All index writes run on a debounced
 * background queue — never on the PTY/chat hot paths.
 */

const DELEGATED_FILE_LIMIT = 30;
const DELEGATED_ARTIFACT_LIMIT = 200;
const MAX_DOC_BODY_CHARS = 32_000;
// One pass indexes this much transcript in a single synchronous transaction.
// 4 MB passes held the brain for 1.5-2 s at a time while a terminal flooded
// output; the queue re-enqueues the remainder and yields between passes.
const MAX_READ_BYTES_PER_PASS = 512 * 1024;
// A chat record longer than one pass is read on to its newline, up to this
// (the window chat passes always had); a longer record is skipped, as before.
const MAX_CHAT_RECORD_BYTES = 4 * 1024 * 1024;
const COMMITS_PER_LANE = 100;
const DEFAULT_QUERY_LIMIT = 50;
const BACKFILL_RETRY_MS = 60_000;
const MAX_QUERY_LIMIT = 200;

const DEBOUNCE_MS: Record<SourceKind, number> = {
  "chat-session": 300,
  "terminal-session": 1200,
  pr: 500,
  "pr-sweep": 1000,
  "lane-git": 1000,
  "palette-snapshot": 30_000
};

type SourceKind = "chat-session" | "terminal-session" | "pr" | "pr-sweep" | "lane-git" | "palette-snapshot";

type QueueEntry = {
  sourceKind: SourceKind;
  id: string;
  dueAt: number;
};

export type SearchServiceDeps = {
  automations?: {
    listRules(): Array<{ id: string; name: string; description?: string }>;
    listRuns(args: { limit: number }): Array<{
      id: string; automationId: string; startedAt: string; status: string; summary: string | null;
    }>;
  } | null;
  cacheDir: string;
  transcriptsDir: string;
  chatTranscriptsDir: string;
  /** A chat's history generation, which each rewrite of its transcript raises; null when not known. */
  chatHistoryGeneration?: (sessionId: string) => number | null;
  logger?: Logger | null;
  repoSlug?: () => Promise<{ owner: string; name: string } | null>;
  /** This computer and project, so a result's chat link opens here from any computer. Never throws. */
  linkOwnership?: () => DeeplinkOwnership | null;
  sessions: {
    list: () => Promise<TerminalSessionSummary[]>;
    get?: (sessionId: string) => Promise<TerminalSessionSummary | null>;
  };
  lanes?: {
    list: () => Promise<LaneSummary[]>;
  } | null;
  prs?: {
    listAll: (args?: { laneId?: string }) => PrSummary[] | Promise<PrSummary[]>;
  } | null;
  git?: {
    listRecentCommits: (args: { laneId: string; limit?: number }) => Promise<GitCommitSummary[]>;
    listBranches: (args: { laneId: string }) => Promise<GitBranchSummary[]>;
  } | null;
  /** Pre-bound to the project; pass laneId to search that lane's workspace. */
  files?: {
    quickOpen: (query: string, limit: number, laneId?: string | null) => Promise<Array<{ path: string }>>;
    searchText: (
      query: string,
      limit: number,
      laneId?: string | null
    ) => Promise<Array<{ path: string; line: number; column: number; preview: string }>>;
  } | null;
  artifacts?: {
    list: (limit: number) => Array<{
      id: string;
      title: string | null;
      description: string | null;
      createdAt: string | null;
    }>;
  } | null;
  /**
   * Live network delegation — only consulted when the caller explicitly asks
   * for Linear results (`kind:linear` / kinds arg), never on the default path.
   */
  linear?: {
    searchIssues: (query: string) => Promise<{
      issues: Array<{
        identifier: string;
        title: string;
        description?: string | null;
        updatedAt?: string | null;
      }>;
    }>;
  } | null;
  now?: () => Date;
};

function isChatToolType(toolType: string | null | undefined): boolean {
  if (!toolType) return false;
  const normalized = toolType.trim().toLowerCase();
  // Cursor SDK chats are recorded as plain "cursor" (the CLI variant is
  // "cursor-cli"); every other chat provider uses a "-chat" suffix.
  return normalized === "cursor" || normalized.endsWith("-chat");
}

// A tracked agent CLI is searchable with chats, but retains the raw
// terminal reader, byte offsets, source cursor and stable document ids.
function isAgentCli(session: TerminalSessionSummary): boolean {
  return session.tracked && isTrackedAgentCliToolType(session.toolType);
}

function clampBody(text: string): string {
  return text.length > MAX_DOC_BODY_CHARS ? text.slice(0, MAX_DOC_BODY_CHARS) : text;
}

function sessionUpdatedAt(session: TerminalSessionSummary): string {
  return session.lastActivityAt || session.endedAt || session.startedAt || "";
}

function sessionDeepLink(
  session: Pick<TerminalSessionSummary, "id" | "laneId">,
  envelope?: DeeplinkEnvelope | null,
  ownership?: DeeplinkOwnership | null,
): string {
  try {
    return buildDeeplink(
      {
        kind: "session",
        sessionId: session.id,
        laneId: session.laneId || undefined,
        ...(envelope ? { envelope } : {}),
        ...(ownership ? { ownership } : {}),
      },
      { form: "ade" }
    );
  } catch {
    return `${ADE_DEEPLINK_SCHEME}://session/${encodeURIComponent(session.id)}`;
  }
}

function withQueryParam(link: string, key: string, value: string | number): string {
  return `${link}${link.includes("?") ? "&" : "?"}${key}=${encodeURIComponent(String(value))}`;
}

function chatEventSearchText(envelope: AgentChatEventEnvelope): string | null {
  const event = envelope.event as {
    type?: string;
    text?: unknown;
    displayText?: unknown;
    deliveryState?: unknown;
  };
  if (!event || typeof event !== "object") return null;
  if (event.type === "user_message") {
    // A staged steer is not a sent message yet. Its later lifecycle rows are
    // folded onto one doc per steerId by the indexer (`chatEventSteerId`).
    if (event.deliveryState === "queued") return null;
    const display = typeof event.displayText === "string" ? event.displayText : "";
    const text = typeof event.text === "string" ? event.text : "";
    return display.trim() || text.trim() || null;
  }
  if (event.type === "text") {
    const text = typeof event.text === "string" ? event.text : "";
    return text.trim() || null;
  }
  return null;
}

/**
 * A steer writes its row once per lifecycle state on one steerId (`accepted`
 * then `inline`, `processed`, `delivered`, ...), with the same text. Keying
 * its doc by steerId makes it one hit. The first row indexed keeps the doc, so
 * the hit links to where the message first showed.
 */
function chatEventSteerId(envelope: AgentChatEventEnvelope): string | null {
  const event = envelope.event as { type?: string; steerId?: unknown } | null | undefined;
  if (!event || event.type !== "user_message" || typeof event.steerId !== "string") return null;
  return event.steerId.trim() || null;
}

export type SearchService = ReturnType<typeof createSearchService>;

/** How long one read of this project's link ownership serves search links. */
const LINK_OWNERSHIP_READ_MS = 30_000;

export function createSearchService(deps: SearchServiceDeps) {
  const logger = deps.logger ?? null;
  const now = deps.now ?? (() => new Date());
  // One read per short window: indexing calls this for every session, and it reads a file.
  let linkOwnershipRead: { at: number; value: DeeplinkOwnership | null } | null = null;
  const linkOwnershipNow = (): DeeplinkOwnership | null => {
    const at = now().getTime();
    if (!linkOwnershipRead || at - linkOwnershipRead.at > LINK_OWNERSHIP_READ_MS) {
      linkOwnershipRead = { at, value: deps.linkOwnership?.() ?? null };
    }
    return linkOwnershipRead.value;
  };

  let index: SearchIndexDb | null = null;
  let disposed = false;
  let backfillComplete = false;
  let backfillStarted = false;

  const queue = new Map<string, QueueEntry>();
  let timer: NodeJS.Timeout | null = null;
  let timerDueAt = Number.POSITIVE_INFINITY;
  // All queue drains serialize through this chain so concurrent callers can
  // never lose freshly-enqueued work to an in-flight drain.
  let workChain: Promise<void> = Promise.resolve();

  /*
   * Set once when this runtime cannot host a search index at all, and
   * rethrown by every later `ensureDb`.
   *
   * `ensureDb` is lazy and called per operation, so a permanent failure was
   * retried on every chat event: the open threw "no such module: fts5", the
   * per-source catch logged it, and the next event did it again — several
   * lines a second on a dev brain, each one also deleting and recreating the
   * index file. A missing module is a property of the runtime, not of the
   * attempt, so it is remembered and the indexer stands down.
   */
  let unavailable: SearchIndexFts5UnavailableError | null = null;

  const ensureDb = (busyTimeoutMs = SEARCH_INDEX_BUSY_MS): SearchIndexDb => {
    // A source processor resuming from an await after dispose() must not
    // re-open the just-closed database (handle leak + writes after teardown);
    // the throw is caught and logged by the queue drain's per-source catch.
    if (disposed) throw new Error("search index disposed");
    if (unavailable) throw unavailable;
    if (!index) {
      try {
        index = openSearchIndexDb(deps.cacheDir, busyTimeoutMs);
      } catch (error) {
        if (error instanceof SearchIndexFts5UnavailableError) {
          unavailable = error;
          // ONE line, at warn, naming the consequence and its bound.
          logger?.warn("search.index_unavailable", {
            reason: error.code,
            detail: error.message,
          });
          queue.clear();
        }
        throw error;
      }
    }
    return index;
  };

  const run = (sql: string, params: Array<string | number | null> = []): void => {
    ensureDb().prepare(sql).run(...params);
  };

  const all = <T,>(sql: string, params: Array<string | number | null> = []): T[] => {
    return ensureDb().prepare(sql).all(...params) as T[];
  };

  const getRow = <T,>(sql: string, params: Array<string | number | null> = []): T | null => {
    return (ensureDb().prepare(sql).get(...params) as T | undefined) ?? null;
  };

  let repoSlugPass: Promise<{ owner: string; name: string } | null> | null = null;
  let laneBranchPass: Promise<Map<string, string>> | null = null;
  // Every lane's git source is due at once after a start, and each one listed
  // every lane again (a `git worktree list` and more per list): quadratic in
  // lanes. One list per pass serves them all.
  let lanesPass: Promise<LaneSummary[]> | null = null;
  // A sweep enqueues every PR at once, and each one re-read the whole PR list
  // and re-synced its chat terms: quadratic in PRs, seconds of brain time per
  // drain on a repo with a thousand of them. One read per pass serves them all.
  let prSummariesPass: Promise<PrSummary[]> | null = null;

  const stripBranchRef = (branchRef: string | null | undefined): string | null => {
    const trimmed = (branchRef ?? "").trim();
    if (!trimmed) return null;
    return trimmed.replace(/^refs\/heads\//, "");
  };

  const resolveRepoSlug = async (): Promise<{ owner: string; name: string } | null> => {
    if (!deps.repoSlug) return null;
    if (!repoSlugPass) {
      repoSlugPass = deps.repoSlug().catch(() => null);
    }
    return repoSlugPass;
  };

  const resolveLaneBranchMap = async (): Promise<Map<string, string>> => {
    if (!deps.lanes) return new Map();
    if (!laneBranchPass) {
      laneBranchPass = deps.lanes.list()
        .then((lanes) => {
          const map = new Map<string, string>();
          for (const lane of lanes) {
            const branch = stripBranchRef(lane.branchRef);
            if (branch) map.set(lane.id, branch);
          }
          return map;
        })
        .catch(() => new Map());
    }
    return laneBranchPass;
  };

  const envelopeForLane = async (
    laneId: string | null | undefined,
    branchHint?: string | null,
  ): Promise<DeeplinkEnvelope | null> => {
    const repo = await resolveRepoSlug();
    if (!repo) return null;
    const branchMap = await resolveLaneBranchMap();
    const branch = stripBranchRef(branchHint) ?? (laneId ? branchMap.get(laneId) ?? null : null);
    return {
      repoOwner: repo.owner,
      repoName: repo.name,
      ...(branch ? { branch } : {}),
    };
  };

  // ---------------------------------------------------------------------
  // Ingestion queue
  // ---------------------------------------------------------------------

  const armTimer = (dueAt: number): void => {
    // The queue lives on hot paths (PTY data, chat events): only re-arm when
    // the new work is due before the already-armed wakeup.
    if (disposed || dueAt >= timerDueAt) return;
    if (timer) clearTimeout(timer);
    timerDueAt = dueAt;
    timer = setTimeout(() => {
      timer = null;
      timerDueAt = Number.POSITIVE_INFINITY;
      void processQueue();
    }, Math.max(0, dueAt - Date.now()));
    timer.unref?.();
  };

  const scheduleTimer = (): void => {
    if (disposed || queue.size === 0) return;
    const nextDue = Math.min(...[...queue.values()].map((entry) => entry.dueAt));
    armTimer(nextDue);
  };

  const enqueue = (sourceKind: SourceKind, id: string, debounceMs?: number): void => {
    if (disposed) return;
    // A PR that changed after this pass read the list must not be indexed from it.
    if (sourceKind === "pr") prSummariesPass = null;
    const key = `${sourceKind}:${id}`;
    const dueAt = Date.now() + (debounceMs ?? DEBOUNCE_MS[sourceKind]);
    if (unavailable) return;
    const existing = queue.get(key);
    // Keep the earlier due time so a steady stream of events cannot starve
    // the source forever.
    const effectiveDueAt = existing ? Math.min(existing.dueAt, dueAt) : dueAt;
    if (existing) existing.dueAt = effectiveDueAt;
    else queue.set(key, { sourceKind, id, dueAt: effectiveDueAt });
    armTimer(effectiveDueAt);
  };

  const yieldLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  const drainDueEntries = async (duringBackfill = false): Promise<void> => {
    try {
      // Drain in passes: each pass takes the currently-due entries.
      for (;;) {
        if (disposed) return;
        const dueNow = [...queue.entries()].filter(([, entry]) => entry.dueAt <= Date.now());
        if (dueNow.length === 0) break;
        repoSlugPass = null;
        laneBranchPass = null;
        lanesPass = null;
        prSummariesPass = null;
        for (const [key, entry] of dueNow) {
          queue.delete(key);
          try {
            await processSource(entry);
          } catch (error) {
            if (duringBackfill && isSqliteBusyOrLockedError(error)) throw error;
            logger?.warn("search.index_source_failed", {
              sourceKind: entry.sourceKind,
              id: entry.id,
              error: error instanceof Error ? error.message : String(error)
            });
          }
          if (disposed) return;
          await yieldLoop();
        }
      }
    } finally {
      scheduleTimer();
    }
  };

  const processQueue = (): Promise<void> => {
    workChain = workChain.then(() => drainDueEntries());
    return workChain;
  };

  type SourceRow = { exists: boolean; cursor: number; docSeq: number; state: string | null };

  const getSource = (sourceId: string): SourceRow => {
    const row = getRow<{ cursor: number; doc_seq: number; state: string | null }>(
      "SELECT cursor, doc_seq, state FROM sources WHERE source_id = ?",
      [sourceId]
    );
    return row
      ? { exists: true, cursor: row.cursor, docSeq: row.doc_seq, state: row.state }
      : { exists: false, cursor: 0, docSeq: 0, state: null };
  };

  const putSource = (sourceId: string, kind: string, cursor: number, docSeq: number, state: string | null): void => {
    run(
      `INSERT INTO sources (source_id, kind, cursor, doc_seq, state, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id) DO UPDATE SET cursor = excluded.cursor, doc_seq = excluded.doc_seq,
         state = excluded.state, updated_at = excluded.updated_at`,
      [sourceId, kind, cursor, docSeq, state, now().toISOString()]
    );
  };

  const putSourceIfChanged = (
    source: SourceRow,
    sourceId: string,
    kind: string,
    cursor: number,
    docSeq: number,
    state: string | null
  ): void => {
    if (source.exists && source.cursor === cursor && source.docSeq === docSeq && source.state === state) {
      return;
    }
    putSource(sourceId, kind, cursor, docSeq, state);
  };

  const upsertDoc = (doc: {
    docId: string;
    kind: SearchDocKind;
    laneId: string | null;
    laneName: string | null;
    sessionId: string | null;
    /** Owning chat session for attached terminals (terminal_sessions.chatSessionId). */
    ownerSessionId?: string | null;
    title: string;
    rankTitle: string | null;
    snippetSource: string | null;
    deepLink: string;
    updatedAt: string;
    body: string;
  }): void => {
    const idx = ensureDb();
    const existing = idx.prepare("SELECT id FROM docs WHERE doc_id = ?").get(doc.docId) as
      | { id: number }
      | undefined;
    if (existing) {
      idx.prepare("DELETE FROM docs_fts WHERE rowid = ?").run(existing.id);
      idx.prepare(
        `UPDATE docs SET kind = ?, lane_id = ?, lane_name = ?, session_id = ?, owner_session_id = ?, title = ?, rank_title = ?,
           snippet_source = ?, deep_link = ?, updated_at = ? WHERE id = ?`
      ).run(
        doc.kind,
        doc.laneId,
        doc.laneName,
        doc.sessionId,
        doc.ownerSessionId ?? null,
        doc.title,
        doc.rankTitle,
        doc.snippetSource,
        doc.deepLink,
        doc.updatedAt,
        existing.id
      );
      idx.prepare("INSERT INTO docs_fts (rowid, rank_title, body) VALUES (?, ?, ?)").run(
        existing.id,
        doc.rankTitle ?? "",
        clampBody(doc.body)
      );
      return;
    }
    const inserted = idx.prepare(
      `INSERT INTO docs (doc_id, kind, lane_id, lane_name, session_id, owner_session_id, title, rank_title, snippet_source, deep_link, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      doc.docId,
      doc.kind,
      doc.laneId,
      doc.laneName,
      doc.sessionId,
      doc.ownerSessionId ?? null,
      doc.title,
      doc.rankTitle,
      doc.snippetSource,
      doc.deepLink,
      doc.updatedAt
    );
    idx.prepare("INSERT INTO docs_fts (rowid, rank_title, body) VALUES (?, ?, ?)").run(
      Number(inserted.lastInsertRowid),
      doc.rankTitle ?? "",
      clampBody(doc.body)
    );
  };

  const deleteDocsWhere = (where: string, params: Array<string | number>): void => {
    const idx = ensureDb();
    const rows = idx.prepare(`SELECT id FROM docs WHERE ${where}`).all(...params) as Array<{ id: number }>;
    if (rows.length === 0) return;
    const del = idx.prepare("DELETE FROM docs_fts WHERE rowid = ?");
    for (const row of rows) del.run(row.id);
    idx.prepare(`DELETE FROM docs WHERE ${where}`).run(...params);
  };

  const withTransaction = (fn: () => void): void => {
    const db = ensureDb().db;
    db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw error;
    }
  };

  // Scope the zero timeout to synchronous work, including a cold open.
  // Other users of this connection keep their usual timeout across awaits.
  const tryIndexWithoutWaiting = <T,>(work: () => T): T => {
    const db = ensureDb(0).db;
    db.exec("PRAGMA busy_timeout = 0");
    try {
      return work();
    } finally {
      db.exec(`PRAGMA busy_timeout = ${SEARCH_INDEX_BUSY_MS}`);
    }
  };

  const ingestionTransaction = (work: () => void): void =>
    tryIndexWithoutWaiting(() => withTransaction(work));

  // ---------------------------------------------------------------------
  // Source processors
  // ---------------------------------------------------------------------

  const resolveSession = async (sessionId: string): Promise<TerminalSessionSummary | null> => {
    if (deps.sessions.get) {
      try {
        const session = await deps.sessions.get(sessionId);
        if (session) return session;
      } catch {
        // fall through to list scan
      }
    }
    try {
      const sessions = await deps.sessions.list();
      return sessions.find((session) => session.id === sessionId) ?? null;
    } catch {
      return null;
    }
  };

  /**
   * PR identifiers per chat session, refreshed whenever PRs are indexed. It
   * lets "#1237" or a pasted PR url find the CHAT that is working on that PR,
   * not only the PR document itself. Kept as a plain map because the metadata
   * upsert is synchronous and must not grow an await.
   */
  const prTermsByChatSession = new Map<string, string[]>();

  /** Derive the next map from the PR set. Pure: publishes nothing. */
  const computePrTermsByChatSession = (summaries: readonly PrSummary[]): Map<string, string[]> => {
    const next = new Map<string, string[]>();
    for (const pr of summaries) {
      const repo = pr.repoOwner && pr.repoName ? `${pr.repoOwner}/${pr.repoName}` : "";
      const terms = [
        `#${pr.githubPrNumber}`,
        repo ? `${repo}#${pr.githubPrNumber}` : "",
        pr.githubUrl ?? "",
        pr.title ?? "",
      ].filter(Boolean);
      for (const sessionId of pr.chatSessionIds ?? []) {
        if (!sessionId) continue;
        const existing = next.get(sessionId);
        if (existing) existing.push(...terms);
        else next.set(sessionId, [...terms]);
      }
    }
    return next;
  };

  /**
   * The session ids whose PR terms would change if `next` were published, so
   * the caller can re-index those chat meta docs. Without that, the map is
   * ambient state with an implicit ordering dependency: a chat indexed before
   * the first PR sweep never gets its PR terms, and unlinking a PR leaves
   * stale `#123` terms on the chat doc forever.
   */
  const changedPrTermSessions = (next: ReadonlyMap<string, string[]>): Set<string> => {
    // Union of old and new: a session that LOST its last PR needs re-indexing
    // just as much as one that gained a PR.
    const changed = new Set<string>();
    for (const [sessionId, terms] of next) {
      if (prTermsByChatSession.get(sessionId)?.join("\u0000") !== terms.join("\u0000")) changed.add(sessionId);
    }
    for (const sessionId of prTermsByChatSession.keys()) {
      if (!next.has(sessionId)) changed.add(sessionId);
    }
    return changed;
  };

  const publishPrTermsByChatSession = (next: ReadonlyMap<string, string[]>): void => {
    prTermsByChatSession.clear();
    for (const [sessionId, terms] of next) prTermsByChatSession.set(sessionId, terms);
  };

  type SessionSourceState = {
    path?: string;
    mtimeMs?: number;
    compressedSize?: number;
    /** The chat's history generation the cursor is a place in; absent means 1. */
    history?: number;
    metaHash?: string;
    metaUpdatedAt?: string;
  };

  class CompressedStreamReadError extends Error {
    constructor(cause: unknown) {
      super(cause instanceof Error ? cause.message : String(cause));
      this.name = "CompressedStreamReadError";
      this.cause = cause;
    }
  }

  const parseSessionSourceState = (raw: string | null): SessionSourceState | null => {
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object" ? (parsed as SessionSourceState) : null;
    } catch {
      return null;
    }
  };

  const serializeSessionSourceState = (state: SessionSourceState): string => JSON.stringify(state);

  const sessionMetaFields = (session: TerminalSessionSummary, kind: "chat" | "terminal", deepLink: string) => {
    const bodyParts = [
      session.title,
      session.goal ?? "",
      session.summary ?? "",
      ...(kind === "chat" ? prTermsByChatSession.get(session.id) ?? [] : []),
    ].filter(Boolean);
    const ownerSessionId = kind === "terminal" ? session.chatSessionId ?? null : null;
    const snippetSource = session.summary || session.lastOutputPreview || session.goal || null;
    const body = sanitizeIndexedText(bodyParts.join("\n"));
    const updatedAt = sessionUpdatedAt(session);
    const metaHash = createHash("sha1")
      .update(
        JSON.stringify([
          kind,
          session.laneId || null,
          session.laneName || null,
          ownerSessionId,
          session.title,
          snippetSource,
          deepLink,
          body,
        ])
      )
      .digest("base64");
    return { ownerSessionId, snippetSource, body, metaHash, updatedAt };
  };

  const upsertSessionMetaDoc = (
    session: TerminalSessionSummary,
    kind: "chat" | "terminal",
    deepLink: string,
    precomputed?: ReturnType<typeof sessionMetaFields>
  ): void => {
    const prefix = kind === "chat" && !isAgentCli(session) ? "chat" : "term";
    const fields = precomputed ?? sessionMetaFields(session, kind, deepLink);
    upsertDoc({
      docId: `${prefix}:${session.id}:meta`,
      kind,
      laneId: session.laneId || null,
      laneName: session.laneName || null,
      sessionId: session.id,
      ownerSessionId: fields.ownerSessionId,
      title: session.title,
      rankTitle: session.title,
      snippetSource: fields.snippetSource,
      deepLink,
      updatedAt: fields.updatedAt,
      body: fields.body
    });
  };

  const touchSessionMetaUpdatedAt = (docId: string, updatedAt: string): void => {
    ensureDb().prepare("UPDATE docs SET updated_at = ? WHERE doc_id = ?").run(updatedAt, docId);
  };

  /**
   * Stream a `.gz` transcript asynchronously off the event loop (libuv zlib
   * threadpool) in bounded passes, yielding between commits so large archives
   * never block the brain loop or double-buffer in memory.
   *
   * Returns `true` only when EOF was reached and every buffered byte was
   * consumed by `onPass`. Stream/decompression failures are wrapped in
   * `CompressedStreamReadError` so SQLite errors from `onPass` propagate cleanly.
   */
  const activeSessionIngestions = new Map<string, { invalidated: boolean }>();

  const streamCompressedHistory = async (
    filePath: string,
    startOffset: number,
    onPass: (chunk: Buffer, isEof: boolean) => number,
    isInvalidated: () => boolean
  ): Promise<boolean> => {
    let stream: ReturnType<typeof openHistoryReadStream>;
    try {
      stream = openHistoryReadStream(filePath);
    } catch (err) {
      throw new CompressedStreamReadError(err);
    }
    let totalLogicalBytes = 0;
    let skipped = 0;
    let pending: Buffer = Buffer.alloc(0);

    try {
      const iterator = stream[Symbol.asyncIterator]();
      while (true) {
        if (isInvalidated()) {
          stream.destroy();
          return false;
        }
        let step: IteratorResult<unknown>;
        try {
          step = await iterator.next();
        } catch (err) {
          throw new CompressedStreamReadError(err);
        }
        if (step.done) break;
        if (isInvalidated()) {
          stream.destroy();
          return false;
        }
        const rawChunk = step.value;
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
        totalLogicalBytes += chunk.length;
        if (totalLogicalBytes > MAX_TRANSPARENT_HISTORY_BYTES) {
          stream.destroy();
          throw new CompressedStreamReadError(new Error("compressed_history_too_large"));
        }
        let slice = chunk;
        if (skipped < startOffset) {
          const needSkip = startOffset - skipped;
          if (slice.length <= needSkip) {
            skipped += slice.length;
            continue;
          }
          slice = slice.subarray(needSkip);
          skipped = startOffset;
        }
        if (slice.length === 0) continue;
        pending = pending.length === 0 ? slice : Buffer.concat([pending, slice]);
        while (pending.length >= MAX_READ_BYTES_PER_PASS) {
          if (isInvalidated()) {
            stream.destroy();
            return false;
          }
          const consumed = onPass(pending, false);
          if (consumed > 0) {
            pending = consumed >= pending.length ? Buffer.alloc(0) : pending.subarray(consumed);
          }
          if (isInvalidated()) {
            stream.destroy();
            return false;
          }
          if (consumed === 0) break;
          await yieldLoop();
        }
      }
      if (isInvalidated()) return false;
      if (pending.length > 0) {
        const consumed = onPass(pending, true);
        if (consumed > 0) {
          pending = consumed >= pending.length ? Buffer.alloc(0) : pending.subarray(consumed);
        }
      }
      return !isInvalidated() && pending.length === 0;
    } finally {
      if (!stream.destroyed) stream.destroy();
    }
  };

  type SessionIndexContext = {
    filePath: string;
    metaFields: ReturnType<typeof sessionMetaFields>;
    getSource: () => SourceRow;
    setSource: (next: SourceRow) => void;
    isInvalidated: () => boolean;
    syncMetaInTx: () => void;
    flushMetaOnly: (nextStateObj: SessionSourceState) => void;
    withMetaFields: (extra?: Omit<SessionSourceState, "metaHash" | "metaUpdatedAt">) => SessionSourceState;
  };

  type TranscriptReader = {
    onCompressedPass: (ctx: SessionIndexContext, buf: Buffer, isEof: boolean) => number;
    onPlainFile: (ctx: SessionIndexContext, stat: fs.Stats) => Promise<void>;
  };

  const indexSessionTranscript = async (
    sessionId: string,
    sourceKind: "chat-session" | "terminal-session",
  ): Promise<void> => {
    // A deletion can arrive during session resolution or any filesystem probe.
    const ingestionToken = { invalidated: false };
    activeSessionIngestions.set(sessionId, ingestionToken);
    const isInvalidated = (): boolean => disposed || ingestionToken.invalidated;

    try {
      const session = await resolveSession(sessionId);
      if (isInvalidated()) return;
      if (!session || session.archivedAt) {
        tryIndexWithoutWaiting(() => removeSessionDocs(sessionId));
        return;
      }

      // Legacy chats may have toolType "other". Resolve their path once for
      // both classification and ingestion. Known chats keep metadata even
      // without a transcript, and agent CLIs keep the terminal byte reader.
      const chat = sourceKind === "chat-session";
      const knownChat = isChatToolType(session.toolType);
      if (!chat && knownChat) return;
      const chatPath = await chatTranscriptPathFor(session);
      const hasChatSource = knownChat || chatPath !== null;
      if (isInvalidated() || chat !== hasChatSource) return;
      const baseLink = sessionDeepLink(session, await envelopeForLane(session.laneId), linkOwnershipNow());
      if (isInvalidated()) return;
      // Compression can replace a terminal log with its gzip archive during the link lookup.
      const filePath = chat ? chatPath : await terminalTranscriptPathFor(session);
      if (isInvalidated()) return;
      const sourceId = `${chat ? "chat" : "term"}:${sessionId}`;
      const kind = chat || isAgentCli(session) ? "chat" : "terminal";
      const { onCompressedPass, onPlainFile } = chat
        ? chatReader(session, sourceId, baseLink)
        : terminalReader(session, sourceId, baseLink, kind);
      const prefix = kind === "chat" && !isAgentCli(session) ? "chat" : "term";
      const metaDocId = `${prefix}:${session.id}:meta`;
      const metaFields = sessionMetaFields(session, kind, baseLink);

      let source = tryIndexWithoutWaiting(() => getSource(sourceId));
      const priorState = parseSessionSourceState(source.state);
      let metaDirty = priorState?.metaHash !== metaFields.metaHash;
      let metaTimestampDirty = !metaDirty && priorState?.metaUpdatedAt !== metaFields.updatedAt;
      let pendingResetBeforeFirstWrite = false;
      const priorHistory = priorState?.history ?? 1;
      const history = sourceKind === "chat-session" ? deps.chatHistoryGeneration?.(session.id) ?? priorHistory : 1;
      const sameArchive = filePath?.endsWith(".gz") === true && priorState?.path === filePath;
      if (history !== priorHistory && source.cursor > 0 && !sameArchive) {
        // The transcript was rewritten: the cursor is no place in it any more. An archive never is.
        ingestionTransaction(() => {
          deleteDocsWhere("session_id = ? AND kind = ? AND doc_id NOT LIKE '%:meta'", [session.id, kind]);
        });
        source = { exists: source.exists, cursor: 0, docSeq: 0, state: null };
      }

      const withMetaFields = (
        extra: Omit<SessionSourceState, "metaHash" | "metaUpdatedAt"> = {}
      ): SessionSourceState => ({
        ...extra,
        ...(history > 1 ? { history } : {}),
        metaHash: metaFields.metaHash,
        metaUpdatedAt: metaFields.updatedAt,
      });

      const syncMetaInTx = (): void => {
        if (pendingResetBeforeFirstWrite) {
          deleteDocsWhere("session_id = ? AND kind = ? AND doc_id NOT LIKE '%:meta'", [session.id, kind]);
          pendingResetBeforeFirstWrite = false;
        }
        if (metaDirty) {
          if (sourceKind === "terminal-session" && source.exists) {
            // Migrate older indexed scrollback without re-reading its file.
            ensureDb().prepare("UPDATE docs SET kind = ? WHERE session_id = ? AND kind <> ? AND doc_id LIKE 'term:%'")
              .run(kind, session.id, kind);
          }
          upsertSessionMetaDoc(session, kind, baseLink, metaFields);
          metaDirty = false;
          metaTimestampDirty = false;
        } else if (metaTimestampDirty) {
          touchSessionMetaUpdatedAt(metaDocId, metaFields.updatedAt);
          metaTimestampDirty = false;
        }
      };

      const flushMetaOnly = (nextStateObj: SessionSourceState): void => {
        if (isInvalidated()) return;
        const nextState = serializeSessionSourceState(nextStateObj);
        const sourceChanged = !source.exists || source.state !== nextState;
        if (!metaDirty && !metaTimestampDirty && !sourceChanged) return;
        ingestionTransaction(() => {
          syncMetaInTx();
          putSourceIfChanged(source, sourceId, sourceKind, source.cursor, source.docSeq, nextState);
        });
        source = { exists: true, cursor: source.cursor, docSeq: source.docSeq, state: nextState };
      };

      const priorWithoutMeta = (state: SessionSourceState | null): Omit<SessionSourceState, "metaHash" | "metaUpdatedAt"> => {
        if (!state) return {};
        const { metaHash: _h, metaUpdatedAt: _u, ...rest } = state;
        return rest;
      };

      if (!filePath) {
        if (metaDirty || metaTimestampDirty) {
          flushMetaOnly(withMetaFields(priorWithoutMeta(priorState)));
        }
        return;
      }

      const isGzip = filePath.endsWith(".gz");
      if (chat) {
        const canonicalFilePath = isGzip ? filePath.slice(0, -3) : filePath;
        const canonicalPriorPath = priorState?.path?.endsWith(".gz") ? priorState.path.slice(0, -3) : priorState?.path;
        if (canonicalPriorPath && canonicalPriorPath !== canonicalFilePath) {
          // Transcript moved (durable file appeared) — reindex from scratch.
          ingestionTransaction(() => {
            deleteDocsWhere("session_id = ? AND kind = ? AND doc_id NOT LIKE '%:meta'", [session.id, kind]);
          });
          source = { exists: source.exists, cursor: 0, docSeq: 0, state: null };
        }
      }

      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(filePath);
      } catch {
        if (!isInvalidated() && (metaDirty || metaTimestampDirty)) {
          flushMetaOnly(withMetaFields(priorWithoutMeta(priorState)));
        }
        return;
      }
      if (isInvalidated()) return;

      const ctx: SessionIndexContext = {
        filePath,
        metaFields,
        getSource: () => source,
        setSource: (next) => {
          source = next;
        },
        isInvalidated,
        syncMetaInTx,
        flushMetaOnly,
        withMetaFields,
      };

      if (isGzip) {
        // Fast path: unchanged compressed archive already indexed to EOF.
        // Avoids reading or gunzipping hundreds of MB on every brain boot.
        if (
          priorState?.path === filePath &&
          priorState.mtimeMs === stat.mtimeMs &&
          priorState.compressedSize === stat.size
        ) {
          flushMetaOnly(withMetaFields({ path: filePath, mtimeMs: stat.mtimeMs, compressedSize: stat.size }));
          return;
        }

        const sourceBeforeReset = source;
        if (source.cursor > 0) {
          let logicalSize: number | null = null;
          try {
            logicalSize = await readHistoryFileSize(filePath);
          } catch {
            logicalSize = null;
          }
          if (isInvalidated()) return;
          if (logicalSize !== null) {
            if (logicalSize === source.cursor) {
              flushMetaOnly(withMetaFields({ path: filePath, mtimeMs: stat.mtimeMs, compressedSize: stat.size }));
              return;
            }
            if (logicalSize < source.cursor) {
              // Defer deleting existing search hits until the shorter archive
              // opens and delivers its first replacement write transaction, so
              // an unreadable archive leaves the previous generation intact.
              pendingResetBeforeFirstWrite = true;
              source = { exists: source.exists, cursor: 0, docSeq: 0, state: source.state };
            }
          }
        }

        try {
          const fullyConsumed = await streamCompressedHistory(
            filePath,
            source.cursor,
            (buf, isEof) => onCompressedPass(ctx, buf, isEof),
            isInvalidated
          );
          if (isInvalidated()) return;
          if (fullyConsumed) {
            const doneState = serializeSessionSourceState(
              withMetaFields({ path: filePath, mtimeMs: stat.mtimeMs, compressedSize: stat.size })
            );
            ingestionTransaction(() => {
              syncMetaInTx();
              putSourceIfChanged(source, sourceId, sourceKind, source.cursor, source.docSeq, doneState);
            });
            source = { exists: true, cursor: source.cursor, docSeq: source.docSeq, state: doneState };
          }
        } catch (err) {
          if (!(err instanceof CompressedStreamReadError)) throw err;
          if (isInvalidated()) return;
          logger?.warn("search.compressed_stream_failed", {
            sourceId,
            filePath,
            error: err.message,
          });
          if (pendingResetBeforeFirstWrite) {
            // Archive never became readable — preserve previous hits & cursor.
            pendingResetBeforeFirstWrite = false;
            source = sourceBeforeReset;
          }
          const currentState = parseSessionSourceState(source.state);
          const { mtimeMs: _m, compressedSize: _c, ...rest } = priorWithoutMeta(currentState);
          flushMetaOnly(withMetaFields(rest));
        }
        return;
      }

      if (stat.size < source.cursor) {
        // Truncated/rewritten (e.g. storage compaction) — reindex from scratch.
        ingestionTransaction(() => {
          deleteDocsWhere("session_id = ? AND kind = ? AND doc_id NOT LIKE '%:meta'", [session.id, kind]);
        });
        source = { exists: source.exists, cursor: 0, docSeq: 0, state: null };
      }
      if (stat.size === source.cursor) {
        flushMetaOnly(withMetaFields({ path: filePath }));
        return;
      }

      await onPlainFile(ctx, stat);
    } finally {
      if (activeSessionIngestions.get(sessionId) === ingestionToken) {
        activeSessionIngestions.delete(sessionId);
      }
    }
  };

  const firstTranscript = async (paths: string[]): Promise<string | null> => {
    // Prefer plain to gzip at each location. A row can repeat a canonical path.
    for (const candidate of new Set(paths)) {
      for (const file of [candidate, `${candidate}.gz`]) {
        try {
          await fs.promises.access(file);
          return file;
        } catch {
          // As with existsSync, inaccessible candidates fall through.
        }
      }
    }
    return null;
  };

  const chatTranscriptPathFor = (session: TerminalSessionSummary): Promise<string | null> => {
    const paths = [
      path.join(deps.chatTranscriptsDir, `${session.id}.jsonl`),
      path.join(deps.transcriptsDir, `${session.id}.chat.jsonl`),
    ];
    if (session.transcriptPath?.endsWith(".jsonl")) paths.push(session.transcriptPath);
    return firstTranscript(paths);
  };

  const terminalTranscriptPathFor = (session: TerminalSessionSummary): Promise<string | null> => {
    const paths = [path.join(deps.transcriptsDir, `${session.id}.log`)];
    if (session.transcriptPath?.endsWith(".log")) paths.unshift(session.transcriptPath);
    return firstTranscript(paths);
  };

  const isChatSession = async (session: TerminalSessionSummary): Promise<boolean> =>
    isChatToolType(session.toolType) || (await chatTranscriptPathFor(session)) !== null;

  const chatReader = (session: TerminalSessionSummary, sourceId: string, baseLink: string): TranscriptReader => {
    const sessionId = session.id;
    const laneId = session.laneId || null;
    const laneName = session.laneName || null;

    const indexChatBuffer = (
      ctx: SessionIndexContext,
      buf: Buffer,
      nextStateObj: SessionSourceState
    ): { cursor: number; docSeq: number } => {
      const current = ctx.getSource();
      const envelopes = parseAgentChatTranscript(buf.toString("utf8")).filter(isParentVisibleTranscriptEnvelope);
      let docSeq = current.docSeq;
      const nextCursor = current.cursor + buf.length;
      const nextState = serializeSessionSourceState(nextStateObj);
      ingestionTransaction(() => {
        ctx.syncMetaInTx();
        for (const envelope of envelopes) {
          const seq = docSeq;
          docSeq += 1;
          const steerId = chatEventSteerId(envelope);
          // A steer the turn refused goes back to the staging strip, and its
          // bubble is hidden until it is sent. Drop its hit until then.
          if (steerId && (envelope.event as { deliveryState?: unknown }).deliveryState === "queued") {
            deleteDocsWhere("doc_id = ?", [`chat:${sessionId}:steer:${steerId}`]);
            continue;
          }
          const text = chatEventSearchText(envelope);
          if (!text) continue;
          const sanitized = sanitizeIndexedText(text);
          // Anchor by the persisted envelope sequence when present — the
          // renderer matches loaded envelopes by `sequence`, which a tail-paged
          // transcript can resolve; the docSeq ordinal only aligns when the
          // full history is loaded.
          const anchorSeq =
            typeof envelope.sequence === "number" && envelope.sequence >= 0
              ? envelope.sequence
              : seq;
          const docId = steerId ? `chat:${sessionId}:steer:${steerId}` : `chat:${sessionId}:${seq}`;
          if (steerId && getRow("SELECT 1 FROM docs WHERE doc_id = ?", [docId])) continue;
          upsertDoc({
            docId,
            kind: "chat",
            laneId,
            laneName,
            sessionId,
            title: session.title,
            rankTitle: null,
            snippetSource: sanitized.slice(0, 240),
            deepLink: withQueryParam(baseLink, "event", anchorSeq),
            updatedAt: envelope.timestamp,
            body: sanitized
          });
        }
        putSource(sourceId, "chat-session", nextCursor, docSeq, nextState);
      });
      ctx.setSource({ exists: true, cursor: nextCursor, docSeq, state: nextState });
      return { cursor: nextCursor, docSeq };
    };

    return {
      onCompressedPass: (ctx, buf, isEof) => {
        const lastNewline = buf.lastIndexOf(0x0a);
        if (lastNewline < 0) {
          if (!isEof && buf.length < MAX_CHAT_RECORD_BYTES) return 0;
          if (!isEof) {
            // Single record over MAX_CHAT_RECORD_BYTES; skip defensively.
            const current = ctx.getSource();
            const nextCursor = current.cursor + buf.length;
            const midState = serializeSessionSourceState(ctx.withMetaFields({ path: ctx.filePath }));
            ingestionTransaction(() => {
              ctx.syncMetaInTx();
              putSource(sourceId, "chat-session", nextCursor, current.docSeq, midState);
            });
            ctx.setSource({ exists: true, cursor: nextCursor, docSeq: current.docSeq, state: midState });
            return buf.length;
          }
        }
        // Immutable `.gz` archive at EOF: consume the full remaining buffer so
        // a final JSONL line without a trailing newline is indexed cleanly.
        const consumed = isEof ? buf.length : lastNewline + 1;
        indexChatBuffer(ctx, buf.subarray(0, consumed), ctx.withMetaFields({ path: ctx.filePath }));
        return consumed;
      },
      onPlainFile: async (ctx, stat) => {
        const fileSize = stat.size;
        const current = ctx.getSource();
        const readRange = async (start: number, end: number): Promise<Buffer> => {
          const range = Buffer.alloc(end - start);
          const handle = await fs.promises.open(ctx.filePath, "r");
          try {
            await handle.read(range, 0, range.length, start);
          } finally {
            await handle.close();
          }
          return range;
        };
        let readEnd = Math.min(fileSize, current.cursor + MAX_READ_BYTES_PER_PASS);
        const ranges = [await readRange(current.cursor, readEnd)];
        // One record longer than the pass: read on to its newline, so it is indexed
        // whole instead of being split across passes. The ranges are joined once.
        const recordEnd = Math.min(fileSize, current.cursor + MAX_CHAT_RECORD_BYTES);
        while (ranges[ranges.length - 1].lastIndexOf(0x0a) < 0 && readEnd < recordEnd) {
          const nextEnd = Math.min(recordEnd, readEnd + MAX_READ_BYTES_PER_PASS);
          ranges.push(await readRange(readEnd, nextEnd));
          readEnd = nextEnd;
        }
        const buf = ranges.length === 1 ? ranges[0] : Buffer.concat(ranges);
        if (ctx.isInvalidated()) return;
        const lastNewline = buf.lastIndexOf(0x0a);
        if (lastNewline < 0 && readEnd < fileSize) {
          // A single record over MAX_CHAT_RECORD_BYTES; skip past it defensively.
          const nextState = serializeSessionSourceState(ctx.withMetaFields({ path: ctx.filePath }));
          ingestionTransaction(() => {
            ctx.syncMetaInTx();
            putSource(sourceId, "chat-session", readEnd, current.docSeq, nextState);
          });
          ctx.setSource({ exists: true, cursor: readEnd, docSeq: current.docSeq, state: nextState });
          enqueue("chat-session", sessionId, 0);
          return;
        }
        // Never consume an unterminated tail: the writer appends whole
        // `JSON.stringify(envelope) + "\n"` lines, so a missing trailing newline
        // means a torn in-progress write — consuming it would advance the cursor
        // past a half-written event and permanently drop it from the index.
        const consumed = lastNewline >= 0 ? lastNewline + 1 : 0;
        if (consumed === 0) {
          ctx.flushMetaOnly(ctx.withMetaFields({ path: ctx.filePath }));
          return;
        }
        const updated = indexChatBuffer(ctx, buf.subarray(0, consumed), ctx.withMetaFields({ path: ctx.filePath }));
        if (updated.cursor < fileSize) enqueue("chat-session", sessionId, 0);
      },
    };
  };

  const terminalReader = (
    session: TerminalSessionSummary,
    sourceId: string,
    baseLink: string,
    kind: "chat" | "terminal",
  ): TranscriptReader => {
    const sessionId = session.id;
    const indexTerminalBuffer = (
      ctx: SessionIndexContext,
      buf: Buffer,
      force: boolean,
      nextStateObj: SessionSourceState
    ): { cursor: number; docSeq: number; consumedBytes: number } => {
      const current = ctx.getSource();
      const { chunks, consumedBytes } = chunkTerminalTranscript(buf, current.cursor, { force });
      if (consumedBytes === 0) return { cursor: current.cursor, docSeq: current.docSeq, consumedBytes: 0 };
      let docSeq = current.docSeq;
      const nextCursor = current.cursor + consumedBytes;
      const nextState = serializeSessionSourceState(nextStateObj);
      ingestionTransaction(() => {
        ctx.syncMetaInTx();
        for (const chunk of chunks) {
          const seq = docSeq;
          docSeq += 1;
          if (!chunk.text) continue;
          upsertDoc({
            docId: `term:${sessionId}:${seq}`,
            kind,
            laneId: session.laneId || null,
            laneName: session.laneName || null,
            sessionId,
            ownerSessionId: session.chatSessionId ?? null,
            title: session.title,
            rankTitle: null,
            snippetSource: chunk.text.slice(0, 240),
            deepLink: withQueryParam(baseLink, "offset", chunk.startOffset),
            updatedAt: ctx.metaFields.updatedAt,
            body: chunk.text
          });
        }
        putSource(sourceId, "terminal-session", nextCursor, docSeq, nextState);
      });
      ctx.setSource({ exists: true, cursor: nextCursor, docSeq, state: nextState });
      return { cursor: nextCursor, docSeq, consumedBytes };
    };

    return {
      onCompressedPass: (ctx, buf, isEof) => {
        const force = isEof && session.status !== "running";
        return indexTerminalBuffer(ctx, buf, force, ctx.withMetaFields({ path: ctx.filePath })).consumedBytes;
      },
      onPlainFile: async (ctx, stat) => {
        const fileSize = stat.size;
        const current = ctx.getSource();
        const readEnd = Math.min(fileSize, current.cursor + MAX_READ_BYTES_PER_PASS);
        const buf = Buffer.alloc(readEnd - current.cursor);
        const handle = await fs.promises.open(ctx.filePath, "r");
        try {
          await handle.read(buf, 0, buf.length, current.cursor);
        } finally {
          await handle.close();
        }
        if (ctx.isInvalidated()) return;
        const force = session.status !== "running" && readEnd === fileSize;
        const updated = indexTerminalBuffer(ctx, buf, force, ctx.withMetaFields({ path: ctx.filePath }));
        if (updated.consumedBytes === 0) {
          ctx.flushMetaOnly(ctx.withMetaFields({ path: ctx.filePath }));
          return;
        }
        if (updated.cursor < fileSize) enqueue("terminal-session", sessionId, 0);
      },
    };
  };

  // PR sweeps serialize on workChain. A deletion must also invalidate rows
  // already captured in a sweep snapshot, including those not yet visited.
  let pendingPrSessions: Set<string> | null = null;

  /**
   * Re-write the chat meta docs whose PR terms just changed. The terms are read
   * by `upsertSessionMetaDoc`, which otherwise runs only when the chat itself
   * changes — so without this, "find a chat by its PR number" worked only when
   * the PR happened to be indexed before the chat.
   */
  const reindexChatsForChangedPrTerms = async (
    changedSessionIds: Set<string>,
    committed: Map<string, string[]>,
  ): Promise<void> => {
    if (changedSessionIds.size === 0) return;
    const sessions = await deps.sessions.list();
    for (const session of sessions) {
      if (disposed) return;
      if (session.archivedAt || !changedSessionIds.has(session.id)) continue;
      if (!(await isChatSession(session))) continue;
      const link = sessionDeepLink(session, await envelopeForLane(session.laneId), linkOwnershipNow());
      if (disposed || !changedSessionIds.has(session.id)) continue;
      const metaFields = sessionMetaFields(session, "chat", link);
      const sourceId = `chat:${session.id}`;
      tryIndexWithoutWaiting(() => {
        const source = getSource(sourceId);
        const priorState = parseSessionSourceState(source.state);
        const nextState = serializeSessionSourceState({
          ...(priorState ?? {}),
          metaHash: metaFields.metaHash,
          metaUpdatedAt: metaFields.updatedAt,
        });
        withTransaction(() => {
          upsertSessionMetaDoc(session, "chat", link, metaFields);
          putSourceIfChanged(source, sourceId, "chat-session", source.cursor, source.docSeq, nextState);
        });
        // Each chat has its own transaction. A later failure cannot roll
        // this one back, even if the next snapshot undoes the link change.
        const terms = prTermsByChatSession.get(session.id);
        if (terms) committed.set(session.id, terms);
        else committed.delete(session.id);
      });
    }
  };

  /**
   * Publish a new PR-term map and rewrite the chat meta docs it changes.
   *
   * The rewrite reads the published map. On failure, restore the terms
   * actually committed per chat so the next snapshot retries unfinished
   * writes and reconciles any links that changed during the retry delay.
   */
  const syncPrTermsByChatSession = async (summaries: readonly PrSummary[]): Promise<void> => {
    const next = computePrTermsByChatSession(summaries);
    const changed = changedPrTermSessions(next);
    if (changed.size === 0) {
      // No document depends on the difference, so there is nothing to undo.
      publishPrTermsByChatSession(next);
      return;
    }
    const committed = new Map(prTermsByChatSession);
    publishPrTermsByChatSession(next);
    try {
      pendingPrSessions = changed;
      await reindexChatsForChangedPrTerms(changed, committed);
    } catch (error) {
      publishPrTermsByChatSession(committed);
      throw error;
    } finally {
      pendingPrSessions = null;
    }
  };

  const prSummariesForPass = (prs: NonNullable<typeof deps.prs>): Promise<PrSummary[]> => {
    if (!prSummariesPass) {
      const pending = (async () => {
        const summaries = await prs.listAll();
        await syncPrTermsByChatSession(summaries);
        return summaries;
      })();
      prSummariesPass = pending;
      // A failed listing clears the shared pass, so the next caller retries it.
      pending.catch(() => {
        if (prSummariesPass === pending) prSummariesPass = null;
      });
    }
    return prSummariesPass;
  };

  // The desktop and brain can index the same project. A locked schema can
  // block even a SELECT. Retry the whole operation with fresh summaries, and
  // restore the normal timeout before yielding the connection to other work.
  const withPrIndex = async (indexRows: (summaries: PrSummary[]) => void): Promise<void> => {
    const prs = deps.prs;
    if (!prs) return;
    await retrySqliteBusy(async () => {
      if (disposed) return;
      const summaries = await prSummariesForPass(prs);
      try {
        tryIndexWithoutWaiting(() => indexRows(summaries));
      } catch (error) {
        prSummariesPass = null;
        throw error;
      }
    });
  };

  const processPr = (prId: string): Promise<void> => withPrIndex((summaries) => {
    const summary = summaries.find((pr) => pr.id === prId);
    const docId = `pr:${prId}`;
    if (!summary) {
      if (getRow("SELECT 1 FROM docs WHERE doc_id = ?", [docId])) {
        withTransaction(() => deleteDocsWhere("doc_id = ?", [docId]));
      }
      return;
    }
    // Index local PR rows only. `getDetail` / `getComments` hit GitHub REST
    // (pull + issue comments + review comments) for every row on backfill and
    // every `prs-updated` — on a project with hundreds of historical PRs that
    // is a 2:1 `repo_pulls`/`repo_issues` stampede that exhausts the hourly
    // quota. Title, number, and URL are already on the local summary; FTS
    // indexes those fields, not GitHub bodies or comments.
    const body = sanitizeIndexedText(
      [`#${summary.githubPrNumber}`, summary.title, summary.githubUrl].filter(Boolean).join("\n"),
    );
    let deepLink: string;
    try {
      deepLink = buildDeeplink(
        {
          kind: "pr",
          repoOwner: summary.repoOwner,
          repoName: summary.repoName,
          prNumber: summary.githubPrNumber
        },
        { form: "ade" }
      );
    } catch {
      deepLink = summary.githubUrl;
    }
    // Sweeps enqueue every PR. Compare the actual indexed fields (including
    // FTS content) so a deleted then restored PR or a same-timestamp edit
    // cannot be skipped because an old source row survived the deletion.
    const title = `#${summary.githubPrNumber} ${summary.title}`;
    const laneId = summary.laneId || null;
    const snippetSource = summary.title.slice(0, 240);
    if (getRow(
      `SELECT 1 FROM docs d JOIN docs_fts f ON f.rowid = d.id
       WHERE d.doc_id = ? AND d.kind = 'pr' AND d.lane_id IS ? AND d.title = ?
         AND d.rank_title = ? AND d.snippet_source = ? AND d.deep_link = ? AND d.updated_at = ?
         AND f.rank_title = ? AND f.body = ?`,
      [docId, laneId, title, summary.title, snippetSource, deepLink, summary.updatedAt, summary.title, clampBody(body)]
    )) return;
    withTransaction(() => {
      upsertDoc({
        docId, kind: "pr", laneId, laneName: null, sessionId: null,
        title, rankTitle: summary.title, snippetSource, deepLink, updatedAt: summary.updatedAt, body
      });
      putSource(docId, "pr", 0, 0, null);
    });
  });

  const processPrSweep = (): Promise<void> => withPrIndex((summaries) => {
    const liveIds = new Set(summaries.map((pr) => `pr:${pr.id}`));
    const indexed = all<{ doc_id: string }>("SELECT doc_id FROM docs WHERE kind = 'pr'");
    const stale = indexed.filter((row) => !liveIds.has(row.doc_id));
    if (stale.length) {
      withTransaction(() => {
        for (const row of stale) deleteDocsWhere("doc_id = ?", [row.doc_id]);
      });
    }
    for (const summary of summaries) enqueue("pr", summary.id, 0);
  });

  const processLaneGit = async (laneId: string): Promise<void> => {
    if (!deps.git || !deps.lanes) return;
    lanesPass ??= deps.lanes.list();
    const lanes = await lanesPass;
    const lane = lanes.find((entry) => entry.id === laneId);
    if (!lane) {
      ingestionTransaction(() => {
        deleteDocsWhere("lane_id = ? AND kind IN ('commit', 'branch')", [laneId]);
        run("DELETE FROM sources WHERE source_id = ?", [`lanegit:${laneId}`]);
      });
      return;
    }
    let commits: GitCommitSummary[] = [];
    let branches: GitBranchSummary[] = [];
    try {
      commits = await deps.git.listRecentCommits({ laneId, limit: COMMITS_PER_LANE });
    } catch {
      // lane worktree may be unavailable
    }
    // listBranches returns every branch visible from the lane's repo, so
    // indexing it per lane would duplicate the whole branch list N times.
    // Branches are indexed once, from the primary lane.
    if (lane.laneType === "primary") {
      try {
        branches = await deps.git.listBranches({ laneId });
      } catch {
        // ignore
      }
    }
    const laneEnvelope = await envelopeForLane(laneId, lane.branchRef);
    const repo = await resolveRepoSlug();
    let laneLink: string;
    try {
      laneLink = buildDeeplink(
        { kind: "lane", laneId, ...(laneEnvelope ? { envelope: laneEnvelope } : {}) },
        { form: "ade" },
      );
    } catch {
      laneLink = `${ADE_DEEPLINK_SCHEME}://lane/${encodeURIComponent(laneId)}`;
    }
    const docs: Array<Parameters<typeof upsertDoc>[0]> = [];
    for (const commit of commits) {
      docs.push({
        docId: `commit:${laneId}:${commit.sha}`,
        kind: "commit",
        laneId,
        laneName: lane.name,
        sessionId: null,
        title: commit.subject,
        rankTitle: commit.subject,
        snippetSource: `${commit.shortSha} ${commit.authorName}`,
        deepLink: buildDeeplink(
          { kind: "commit", sha: commit.sha, laneId, ...(laneEnvelope ? { envelope: laneEnvelope } : {}) },
          { form: "ade" },
        ),
        updatedAt: commit.authoredAt,
        body: sanitizeIndexedText(
          [commit.subject, commit.authorName, commit.sha, commit.shortSha].join("\n")
        )
      });
    }
    for (const branch of branches) {
      docs.push({
        docId: `branch:${laneId}:${branch.name}`,
        kind: "branch",
        laneId,
        laneName: lane.name,
        sessionId: null,
        title: branch.name,
        rankTitle: branch.name,
        snippetSource: branch.lastCommitMessage ?? null,
        deepLink: repo
          ? buildDeeplink(
            { kind: "branch", repoOwner: repo.owner, repoName: repo.name, branch: branch.name },
            { form: "ade" },
          )
          : withQueryParam(laneLink, "branch", branch.name),
        updatedAt: lane.createdAt,
        body: sanitizeIndexedText([branch.name, branch.lastCommitMessage ?? ""].join("\n"))
      });
    }
    // A lane's commits and branches rarely change between passes (every
    // brain start re-queues every lane), and rewriting them is ~500
    // statements and a commit for the primary lane, all on the event loop.
    const fingerprint = createHash("sha1").update(JSON.stringify(docs)).digest("base64");
    if (tryIndexWithoutWaiting(() => getSource(`lanegit:${laneId}`)).state === fingerprint) return;
    ingestionTransaction(() => {
      deleteDocsWhere("lane_id = ? AND kind IN ('commit', 'branch')", [laneId]);
      for (const doc of docs) upsertDoc(doc);
      putSource(`lanegit:${laneId}`, "lane-git", 0, 0, fingerprint);
    });
  };

  const processSource = async (entry: QueueEntry): Promise<void> => {
    // PR processors own their retry so each attempt can refresh the snapshot.
    if (entry.sourceKind === "pr") return processPr(entry.id);
    if (entry.sourceKind === "pr-sweep") return processPrSweep();
    return retrySqliteBusy(async () => {
      if (disposed) return;
      switch (entry.sourceKind) {
        case "chat-session":
        case "terminal-session":
          return indexSessionTranscript(entry.id, entry.sourceKind);
        case "lane-git":
          return processLaneGit(entry.id);
        case "palette-snapshot":
          return refreshPaletteSnapshot();
      }
    });
  };

  const removeSessionDocs = (sessionId: string): void => {
    pendingPrSessions?.delete(sessionId);
    const active = activeSessionIngestions.get(sessionId);
    if (active) active.invalidated = true;
    withTransaction(() => {
      deleteDocsWhere("session_id = ?", [sessionId]);
      run("DELETE FROM sources WHERE source_id IN (?, ?)", [`chat:${sessionId}`, `term:${sessionId}`]);
    });
  };

  // ---------------------------------------------------------------------
  // Backfill
  // ---------------------------------------------------------------------

  const retryBackfillStep = (work: () => void): Promise<void> =>
    retrySqliteBusy(() => {
      if (!disposed) tryIndexWithoutWaiting(work);
    });

  const indexedSessionIds = async (): Promise<Set<string>> => {
    const ids = new Set<string>();
    // DISTINCT visits every transcript chunk, even with a covering index.
    // Seek past each session in docs_session_idx and yield between batches.
    let cursor: string | null = null;
    let done = false;
    while (!disposed && !done) {
      await retryBackfillStep(() => {
        for (let i = 0; i < 64; i++) {
          const row: { session_id: string } | null = cursor === null
            ? getRow("SELECT session_id FROM docs WHERE session_id IS NOT NULL ORDER BY session_id LIMIT 1")
            : getRow("SELECT session_id FROM docs WHERE session_id > ? ORDER BY session_id LIMIT 1", [cursor]);
          if (!row) {
            done = true;
            return;
          }
          cursor = row.session_id;
          ids.add(row.session_id);
        }
      });
      if (!done && !disposed) await yieldLoop();
    }
    return ids;
  };

  const startBackfill = (): void => {
    if (backfillStarted || disposed) return;
    backfillStarted = true;
    // Serialize the snapshot and cleanup with ingestion and rebuilds. A new
    // session indexed during a yield would otherwise look like a deletion.
    workChain = workChain.then(async () => {
      try {
        if (disposed) return;
        // A peer can index new sessions while list() is pending. Only delete
        // IDs already in the index before taking the live session snapshot.
        const missing = await indexedSessionIds();
        if (disposed) return;
        const sessions = await deps.sessions.list();
        if (disposed) return;
        for (const session of sessions) missing.delete(session.id);
        for (const id of missing) {
          if (disposed) return;
          await retryBackfillStep(() => removeSessionDocs(id));
          await yieldLoop();
        }
        // Limit concurrent path probes while preserving queue and deletion order.
        const batchSize = 8;
        for (let start = 0; start < sessions.length; start += batchSize) {
          if (disposed) return;
          const batch = sessions.slice(start, start + batchSize);
          const chats = await Promise.all(batch.map((session) => !session.archivedAt && isChatSession(session)));
          for (const [i, session] of batch.entries()) {
            if (disposed) return;
            if (session.archivedAt) {
              await retryBackfillStep(() => removeSessionDocs(session.id));
              continue;
            }
            if (chats[i]) enqueue("chat-session", session.id, 0);
            if (!isChatToolType(session.toolType)) enqueue("terminal-session", session.id, 0);
          }
          if (start + batchSize < sessions.length) await yieldLoop();
        }
        if (disposed) return;
        if (deps.prs) enqueue("pr-sweep", "all", 0);
        if (deps.files || deps.artifacts || deps.automations) enqueue("palette-snapshot", "all", 0);
        if (deps.lanes && deps.git) {
          const lanes = await deps.lanes.list();
          for (const lane of lanes) {
            if (!lane.archivedAt) enqueue("lane-git", lane.id, 0);
          }
        }
        // Already on workChain. Queuing another drain here would wait on ourselves.
        await drainDueEntries(true);
        await retryBackfillStep(() => {
          run("INSERT OR REPLACE INTO meta (key, value) VALUES ('backfillComplete', '1')");
          backfillComplete = true;
          logger?.info("search.backfill_complete", { docCount: countDocs() });
        });
      } catch (error) {
        logger?.warn("search.backfill_failed", {
          error: error instanceof Error ? error.message : String(error)
        });
        // Allow a later attempt to enqueue the sources this pass missed
        // (source lists can be transiently unavailable during startup).
        backfillStarted = false;
        if (!disposed) {
          const retry = setTimeout(() => startBackfill(), BACKFILL_RETRY_MS);
          retry.unref?.();
        }
      }
    });
  };

  const countDocs = (): number => {
    return getRow<{ n: number }>("SELECT COUNT(*) AS n FROM docs")?.n ?? 0;
  };

  // ---------------------------------------------------------------------
  // Query
  // ---------------------------------------------------------------------

  const resolveLaneFilter = async (
    args: SearchQueryArgs,
    parsed: ParsedSearchQuery
  ): Promise<string | null> => {
    // Both the API arg and the inline lane: filter accept a lane id OR name.
    const requested = args.laneId?.trim() || parsed.lane;
    if (!requested) return null;
    if (!deps.lanes) return requested;
    try {
      const lanes = await deps.lanes.list();
      return resolveSearchLane(lanes, requested) ?? requested;
    } catch {
      return requested;
    }
  };

  const delegatedLaneCandidates = async (
    parsed: ParsedSearchQuery,
    matchAll: boolean,
    includeLinkedIssues: boolean
  ): Promise<Candidate[]> => {
    if (!deps.lanes) return [];
    let lanes: LaneSummary[] = [];
    try {
      lanes = await deps.lanes.list();
    } catch {
      return [];
    }
    const queryText = rankQueryText(parsed);
    const out: Candidate[] = [];
    for (const lane of lanes) {
      if (lane.archivedAt) continue;
      // A plain palette query can match issues already attached to the lane.
      // Only an explicit kind:issue may send the query to Linear.
      if (includeLinkedIssues) {
        for (const issue of [lane.linearIssue, ...(lane.linearIssueLinks ?? []).map((link) => link.issue)]) {
          if (!issue || (parsed.sinceIso && issue.updatedAt < parsed.sinceIso)) continue;
          const title = `${issue.identifier} ${issue.title}`;
          if (!matchesAllTerms(title, parsed)) continue;
          out.push({
            kind: "linear", docId: `linear:${issue.identifier}`, title, rankTitle: issue.title,
            laneId: lane.id, laneName: laneDisplayName(lane), sessionId: null, updatedAt: issue.updatedAt, bm25: 0,
            deepLink: buildDeeplink({ kind: "linear-issue", issueIdentifier: issue.identifier }, { form: "ade" }),
            snippet: issue.stateName, matchRanges: [],
          });
        }
      }
      const candidate = laneCandidate(lane, parsed, matchAll, queryText);
      if (!candidate) continue;
      try {
        const envelope = await envelopeForLane(lane.id, lane.branchRef);
        if (envelope) {
          candidate.deepLink = buildDeeplink({ kind: "lane", laneId: lane.id, envelope }, { form: "ade" });
        }
      } catch {
        // A missing envelope leaves the project-local link usable.
      }
      out.push(candidate);
    }
    return out;
  };

  const delegatedFileCandidates = async (
    parsed: ParsedSearchQuery,
    matchAll: boolean,
    laneId: string | null
  ): Promise<Candidate[]> => {
    if (!deps.files || (matchAll && !parsed.kinds.includes("file"))) return [];
    // File hits carry no timestamps, so a since: filter cannot be honored for
    // them — skip rather than return results of unknown recency.
    if (parsed.sinceIso) return [];
    const queryText = rankQueryText(parsed);
    const out: Candidate[] = [];
    const seen = new Set<string>();
    try {
      const quick = await deps.files.quickOpen(queryText, DELEGATED_FILE_LIMIT, laneId);
      for (const item of quick) {
        const docId = `file:${item.path}`;
        if (seen.has(docId)) continue;
        seen.add(docId);
        out.push({
          docId,
          kind: "file",
          title: item.path,
          rankTitle: path.basename(item.path),
          laneId,
          laneName: null,
          sessionId: null,
          deepLink: buildDeeplink(
            { kind: "file", path: item.path, ...(laneId ? { laneId } : {}) },
            { form: "ade" }
          ),
          updatedAt: "",
          bm25: 0,
          snippet: item.path,
          matchRanges: substringRanges(item.path, queryText)
        });
      }
    } catch {
      // file index unavailable
    }
    if (!queryText) return out;
    try {
      const matches = await deps.files.searchText(queryText, DELEGATED_FILE_LIMIT, laneId);
      for (const match of matches) {
        const docId = `file:${match.path}:${match.line}`;
        if (seen.has(docId)) continue;
        seen.add(docId);
        out.push({
          docId,
          kind: "file",
          title: `${match.path}:${match.line}`,
          rankTitle: "",
          laneId,
          laneName: null,
          sessionId: null,
          deepLink: buildDeeplink(
            { kind: "file", path: match.path, line: match.line, ...(laneId ? { laneId } : {}) },
            { form: "ade" }
          ),
          updatedAt: "",
          bm25: 0,
          snippet: match.preview.slice(0, 240),
          matchRanges: substringRanges(match.preview.slice(0, 240), queryText)
        });
      }
    } catch {
      // content search unavailable
    }
    return out;
  };

  // A transient service failure must not replace a good snapshot with an empty one.
  const failedSources = new Set<string>();
  const reportSourceFailure = (source: string) => {
    if (failedSources.has(source)) return;
    failedSources.add(source);
    logger?.warn("search.palette_source_failed", { source });
  };

  const delegatedArtifactCandidates = (parsed: ParsedSearchQuery, matchAll: boolean): Candidate[] | null => {
    if (!deps.artifacts) return [];
    let artifacts: ReturnType<NonNullable<SearchServiceDeps["artifacts"]>["list"]>;
    try {
      artifacts = deps.artifacts.list(DELEGATED_ARTIFACT_LIMIT);
    } catch {
      reportSourceFailure("artifact");
      return null;
    }
    const queryText = rankQueryText(parsed);
    const out: Candidate[] = [];
    for (const artifact of artifacts) {
      const title = artifact.title || artifact.id;
      const haystack = `${title}\n${artifact.description ?? ""}`;
      if (!matchAll && !matchesAllTerms(haystack, parsed)) continue;
      if (parsed.sinceIso && (artifact.createdAt ?? "") < parsed.sinceIso) continue;
      const snippet = (artifact.description || title).slice(0, 240);
      out.push({
        docId: `artifact:${artifact.id}`,
        kind: "artifact",
        title,
        rankTitle: title,
        laneId: null,
        laneName: null,
        sessionId: null,
        deepLink: buildDeeplink({ kind: "artifact", artifactId: artifact.id }, { form: "ade" }),
        updatedAt: artifact.createdAt ?? "",
        bm25: 0,
        snippet,
        matchRanges: substringRanges(snippet, queryText)
      });
    }
    return out;
  };

  // Only rule metadata and recent run summaries. Never read execution logs or
  // evaluate rules from a keystroke. A broken automation should not block search.
  const automationCandidates = (parsed: ParsedSearchQuery): Candidate[] | null => {
    const service = deps.automations;
    if (!service) return [];
    try {
      const rules = new Map(service.listRules().map((rule) => [rule.id, rule]));
      const found: Candidate[] = [];
      const add = (docId: string, title: string, snippet: string, updatedAt: string, deepLink: string) => {
        if (parsed.sinceIso && updatedAt < parsed.sinceIso) return;
        if (!matchesAllTerms([title, snippet, docId].join("\n"), parsed)) return;
        found.push({
          docId, kind: "automation", title, rankTitle: title, updatedAt, deepLink,
          snippet: snippet.slice(0, 240), matchRanges: substringRanges(snippet.slice(0, 240), rankQueryText(parsed)),
          bm25: 0, laneId: null, laneName: null, sessionId: null,
        });
      };
      for (const rule of rules.values()) {
        add(`automation:${rule.id}`, rule.name, rule.description ?? "", "", "");
      }
      if (rules.size) {
        for (const run of service.listRuns({ limit: 50 })) {
          const rule = rules.get(run.automationId);
          if (!rule) continue;
          const link = buildDeeplink({ kind: "automation-run", ruleId: rule.id, runId: run.id }, { form: "ade" });
          add(`automation-run:${run.id}`, `${rule.name} · ${run.status}`, run.summary ?? "", run.startedAt, link);
        }
      }
      return found;
    } catch {
      reportSourceFailure("automation");
      return null;
    }
  };

  // Only the background queue populates the closed-project catalogue. Never
  // walk a closed checkout, read file bodies or run a service on a keystroke.
  const refreshPaletteSnapshot = async (): Promise<void> => {
    const update = (kind: "file" | "artifact" | "automation", rows: Candidate[] | null) => {
      if (disposed) return;
      if (!rows) {
        enqueue("palette-snapshot", "all", BACKFILL_RETRY_MS);
        return;
      }
      failedSources.delete(kind);
      const key = `${kind}:snapshot`;
      const fingerprint = createHash("sha1").update(JSON.stringify(rows)).digest("base64");
      if (tryIndexWithoutWaiting(() => getSource(key)).state === fingerprint) return;
      ingestionTransaction(() => {
        deleteDocsWhere("kind = ?", [kind]);
        for (const row of rows) {
          upsertDoc({
            ...row, snippetSource: row.snippet,
            body: sanitizeIndexedText([row.title, row.snippet].join("\n")),
          });
        }
        putSource(key, kind, 0, 0, fingerprint);
      });
    };
    const all = parseSearchQuery("");
    if (deps.artifacts) update("artifact", delegatedArtifactCandidates(all, true));
    if (deps.automations) update("automation", automationCandidates(all));
    if (deps.files) {
      let workspace: ReturnType<typeof searchFileWorkspace>;
      let paths: Array<{ path: string }>;
      try {
        if (deps.lanes) {
          lanesPass ??= deps.lanes.list();
          workspace = searchFileWorkspace(await lanesPass);
        }
        paths = deps.lanes && !workspace ? [] : await deps.files.quickOpen("", 500, workspace?.id);
      } catch {
        reportSourceFailure("file");
        update("file", null);
        return;
      }
      const laneId = workspace?.id ?? null;
      const laneName = workspace ? laneDisplayName(workspace) : null;
      update("file", paths.filter((file) => isValidRepoRelativePath(file.path)).map((file) => ({
        kind: "file", docId: `file:${file.path}`, title: file.path, rankTitle: path.basename(file.path),
        snippet: file.path, matchRanges: [], bm25: 0, laneId, laneName, sessionId: null,
        updatedAt: "", deepLink: buildDeeplink({ kind: "file", path: file.path, laneId: workspace?.id }, { form: "ade" }),
      })));
    }
  };

  const delegatedLinearCandidates = async (parsed: ParsedSearchQuery): Promise<Candidate[]> => {
    if (!deps.linear) return [];
    const queryText = rankQueryText(parsed);
    if (!queryText) return [];
    try {
      const { issues } = await deps.linear.searchIssues(queryText);
      const recentEnough = parsed.sinceIso
        ? issues.filter((issue) => (issue.updatedAt ?? "") >= parsed.sinceIso!)
        : issues;
      return recentEnough.map((issue) => {
        let deepLink: string;
        try {
          deepLink = buildDeeplink(
            { kind: "linear-issue", issueIdentifier: issue.identifier },
            { form: "ade" }
          );
        } catch {
          deepLink = `${ADE_DEEPLINK_SCHEME}://linear-issue/${encodeURIComponent(issue.identifier)}`;
        }
        const snippet = (issue.description ?? issue.title).slice(0, 240);
        return {
          docId: `linear:${issue.identifier}`,
          kind: "linear" as const,
          title: `${issue.identifier} ${issue.title}`,
          rankTitle: issue.title,
          laneId: null,
          laneName: null,
          sessionId: null,
          deepLink,
          updatedAt: issue.updatedAt ?? "",
          bm25: 0,
          snippet,
          matchRanges: substringRanges(snippet, queryText)
        };
      });
    } catch {
      return [];
    }
  };

  const decodeCursor = (cursor: string | undefined): number => {
    if (!cursor) return 0;
    try {
      const parsed = JSON.parse(Buffer.from(cursor, "base64").toString("utf8")) as { offset?: number };
      return Number.isInteger(parsed.offset) && parsed.offset! >= 0 ? parsed.offset! : 0;
    } catch {
      return 0;
    }
  };

  const encodeCursor = (offset: number): string => {
    return Buffer.from(JSON.stringify({ offset }), "utf8").toString("base64");
  };

  const query = async (args: SearchQueryArgs): Promise<SearchQueryResult> => {
    const parsed = parseSearchQuery(args.query ?? "", { now: now() });
    // A typoed inline filter (kind:bogus, since:whenever) must not silently
    // broaden into a match-all across every kind — reject deterministically.
    if (parsed.invalidFilters.length > 0) {
      return { results: [], totalByKind: {}, nextCursor: null };
    }
    const kinds = effectiveSearchKinds(args, parsed);
    if (kinds.length === 0) return { results: [], totalByKind: {}, nextCursor: null };
    const matchAll = isMatchAllQuery(parsed);
    const laneId = await resolveLaneFilter(args, parsed);
    const limit = Math.max(1, Math.min(args.limit ?? DEFAULT_QUERY_LIMIT, MAX_QUERY_LIMIT));
    const offset = decodeCursor(args.cursor);

    const scopeChatSessionId = args.callerScope?.chatSessionId?.trim() || null;
    const excludeSessionContent = args.callerScope?.excludeSessionContent === true;
    // `session:<id>` is also an exact lookup contract, not merely an FTS
    // filter. Resolve the owning session directly so a newly-created chat is
    // findable before the background indexer has written its metadata row.
    const session = parsed.sessionId && matchAll && !excludeSessionContent
      ? await resolveSession(parsed.sessionId)
      : null;
    if (disposed) return { results: [], totalByKind: {}, nextCursor: null };
    const { candidates: ftsCandidates, totals } = queryFtsCandidates(all, parsed, kinds, {
      laneId,
      sessionId: parsed.sessionId,
      sessionArchived: !!session?.archivedAt,
      scopeChatSessionId,
      excludeSessionContent,
    }, args.allProjects ? { includeExactTotals: false } : undefined);

    const delegated: Candidate[] = [];
    if (session && !session.archivedAt) {
      const kind: "chat" | "terminal" = isAgentCli(session) || (await isChatSession(session)) ? "chat" : "terminal";
      const scopeAllowsSession = !scopeChatSessionId
        || session.id === scopeChatSessionId
        || session.chatSessionId === scopeChatSessionId;
      const laneMatches = !laneId || session.laneId === laneId;
      const kindMatches = kinds.includes(kind);
      const sinceMatches = !parsed.sinceIso || sessionUpdatedAt(session) >= parsed.sinceIso;
      if (scopeAllowsSession && laneMatches && kindMatches && sinceMatches) {
        delegated.push({
          docId: `${kind === "chat" && !isAgentCli(session) ? "chat" : "term"}:${session.id}:meta`,
          kind,
          title: session.title,
          rankTitle: session.title,
          laneId: session.laneId || null,
          laneName: session.laneName || null,
          sessionId: session.id,
          deepLink: sessionDeepLink(session, await envelopeForLane(session.laneId), linkOwnershipNow()),
          updatedAt: sessionUpdatedAt(session),
          bm25: 0,
          snippet: (session.summary || session.lastOutputPreview || session.goal || session.title).slice(0, 240),
          matchRanges: [],
        });
      }
    }
    if (!parsed.sessionId) {
      if (kinds.includes("automation") && !laneId && (args.allProjects || parsed.kinds.includes("automation") || args.kinds?.includes("automation"))) {
        delegated.push(...(automationCandidates(parsed) ?? []));
      }
      const delegatedBatches = await Promise.all([
        kinds.includes("lane") && !laneId ? delegatedLaneCandidates(parsed, matchAll, !!args.allProjects && !parsed.kinds.length && !matchAll) : Promise.resolve([]),
        kinds.includes("file") ? delegatedFileCandidates(parsed, matchAll, laneId) : Promise.resolve([]),
        kinds.includes("artifact") && !laneId ? Promise.resolve(delegatedArtifactCandidates(parsed, matchAll) ?? []) : Promise.resolve([]),
        kinds.includes("linear") && !matchAll ? delegatedLinearCandidates(parsed) : Promise.resolve([]),
      ]);
      for (const batch of delegatedBatches) delegated.push(...batch);
    }

    const candidatesById = new Map<string, Candidate>();
    for (const candidate of ftsCandidates) {
      if (!candidatesById.has(candidate.docId)) candidatesById.set(candidate.docId, candidate);
    }
    for (const candidate of delegated) {
      // Exact-session lookup is live session state and should replace a stale
      // background-index metadata row with the same id.
      const alreadyIndexed = candidatesById.has(candidate.docId);
      if (parsed.sessionId || !alreadyIndexed) candidatesById.set(candidate.docId, candidate);
      if (!alreadyIndexed) totals[candidate.kind] = (totals[candidate.kind] ?? 0) + 1;
    }
    const candidates = Array.from(candidatesById.values());
    const tiered = rankCandidates(candidates, parsed);

    const page = tiered.slice(offset, offset + limit);
    // If the service was disposed during the async delegated lookups above,
    // keep the already-populated `snippet_source` fallback instead of reopening
    // or throwing from a closed index handle.
    if (!disposed) hydrateFtsSnippets(all, page, parsed);
    const results = page.map((candidate) => candidateToResultItem(candidate, args.allProjects === true));

    return {
      results,
      totalByKind: totals,
      nextCursor: offset + limit < tiered.length ? encodeCursor(offset + limit) : null
    };
  };

  // ---------------------------------------------------------------------
  // Public surface
  // ---------------------------------------------------------------------

  return {
    query,

    /** Storage doctor step: give the index's free pages back to the disk. */
    compactIndex(): MaintenanceStepResult {
      if (disposed || unavailable) return { itemsAffected: 0, bytesReclaimed: 0, skippedReason: "unsupported" };
      const result = compactSearchIndex(ensureDb());
      if (result.itemsAffected > 0) {
        logger?.info("search.index_compacted", {
          freedPages: result.itemsAffected,
          bytesReclaimed: result.bytesReclaimed,
        });
      }
      return result;
    },

    indexStatus(): SearchIndexStatus {
      if (unavailable) {
        // `ready: false` is the honest answer and the one the field exists
        // for. Throwing here would turn "this machine cannot search" into an
        // error dialog on a status read.
        return {
          ready: false,
          schemaVersion: SEARCH_INDEX_SCHEMA_VERSION,
          docCount: 0,
          docCountByKind: {},
          pendingSources: 0,
          backfillComplete: false,
          lastUpdatedAt: null,
          indexPath: path.join(deps.cacheDir, SEARCH_INDEX_DB_FILENAME),
        };
      }
      const db = ensureDb();
      const byKind: Partial<Record<SearchDocKind, number>> = {};
      for (const row of all<{ kind: string; n: number }>(
        "SELECT kind, COUNT(*) AS n FROM docs GROUP BY kind"
      )) {
        byKind[row.kind as SearchDocKind] = row.n;
      }
      const lastUpdated = getRow<{ v: string | null }>("SELECT MAX(updated_at) AS v FROM sources");
      const persistedBackfill = getRow<{ value: string }>(
        "SELECT value FROM meta WHERE key = 'backfillComplete'"
      );
      return {
        ready: true,
        schemaVersion: SEARCH_INDEX_SCHEMA_VERSION,
        docCount: countDocs(),
        docCountByKind: byKind,
        pendingSources: queue.size,
        backfillComplete: backfillComplete || persistedBackfill?.value === "1",
        lastUpdatedAt: lastUpdated?.v ?? null,
        indexPath: db.path
      };
    },

    rebuildIndex(): SearchRebuildResult {
      if (disposed) return { started: false };
      queue.clear();
      pendingPrSessions?.clear();
      for (const active of activeSessionIngestions.values()) active.invalidated = true;
      // Serialize the clear behind any in-flight source processor: clearing
      // mid-source would let that processor resume, write only its later
      // chunk, and persist an advanced cursor into the freshly cleared index.
      workChain = workChain.then(() => {
        if (disposed) return;
        clearSearchIndex(ensureDb().db);
        backfillComplete = false;
        backfillStarted = false;
        startBackfill();
      }).catch((error: unknown) => {
        // A locked stale database must stay closed, but a later drain or
        // rebuild must be able to open it after the lock is released.
        logger?.warn("search.rebuild_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
      return { started: true };
    },

    startBackfill,

    /** Hook: a chat event was committed for this session. */
    notifyChatEvent(sessionId: string): void {
      enqueue("chat-session", sessionId);
    },

    /** Hook: PTY output was appended to this session's transcript. */
    notifyTerminalData(sessionId: string): void {
      enqueue("terminal-session", sessionId);
    },

    /** Hook: session meta changed or the session was deleted. */
    notifySessionChanged(sessionId: string, reason: "meta-updated" | "deleted"): void {
      if (reason === "deleted") {
        try {
          removeSessionDocs(sessionId);
        } catch (error) {
          logger?.warn("search.session_delete_failed", {
            sessionId,
            error: error instanceof Error ? error.message : String(error)
          });
        }
        return;
      }
      // A rename or archive supersedes any PR sweep's session snapshot.
      pendingPrSessions?.delete(sessionId);
      // Re-resolve tool type at process time.
      enqueue("chat-session", sessionId);
      enqueue("terminal-session", sessionId);
    },

    /** Hook: a PR was refreshed (or, with no id, the PR set changed). */
    notifyPrChanged(prId?: string): void {
      if (prId) enqueue("pr", prId);
      else enqueue("pr-sweep", "all");
    },

    /** Hook: lane commits/branches likely changed. */
    notifyLaneActivity(laneId: string): void {
      enqueue("lane-git", laneId);
      if (deps.files || deps.artifacts || deps.automations) enqueue("palette-snapshot", "all");
    },

    /** Drain the ingestion queue now (tests + rebuild). */
    async processPendingNow(): Promise<void> {
      for (const entry of queue.values()) entry.dueAt = 0;
      await processQueue();
    },

    dispose(): void {
      disposed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      queue.clear();
      index?.close();
      index = null;
    }
  };
}
