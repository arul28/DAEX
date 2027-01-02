import { randomUUID } from "node:crypto";
import {
  initialPrWatchState,
  type PrChatWatchSummary,
  type PrWatchArmedBy,
  type PrWatchMode,
  type PrWatchState,
  type PrWatchStopReason,
  type SessionActivePrWatch,
} from "../../../shared/prWatch";
import { parseSyntheticGithubPrId } from "../../../shared/types/prs";
import type { Logger } from "../logging/logger";
import type { AdeDb, SqlValue } from "../state/kvDb";
import { getErrorMessage, nowIso } from "../shared/utils";

/**
 * Owns `pull_request_chat_watches` (one row per chat watching a PR) and
 * `pull_request_ade_comments` (comments ADE posted, which never wake a watch).
 *
 * Both tables are machine-local, never CRRs: the watch wakes a chat that runs
 * on this machine, and a synced copy on another machine would wake its own
 * copy of the chat a second time. Clients learn a chat's watch through the
 * `prs.getChatWatches` action and the `pr-chat-watch-changed` event instead.
 */
export type PrChatWatchRecord = {
  id: string;
  prId: string;
  sessionId: string;
  mode: PrWatchMode;
  armedBy: PrWatchArmedBy;
  state: PrWatchState;
  startedAt: string;
  stoppedAt: string | null;
  stopReason: PrWatchStopReason | null;
  lastToldAt: string | null;
  lastToldSummary: string | null;
  updatedAt: string;
};

type WatchRow = {
  id: string;
  pr_id: string;
  session_id: string;
  mode: string;
  armed_by: string;
  state_json: string;
  started_at: string;
  stopped_at: string | null;
  stop_reason: string | null;
  last_told_at: string | null;
  last_told_summary: string | null;
  updated_at: string;
};

/** How many ADE-authored comment ids to keep per PR. */
const ADE_COMMENT_IDS_PER_PR_CAP = 500;

function parseState(raw: string, fallbackStartedAt: string): PrWatchState {
  try {
    const parsed = JSON.parse(raw) as Partial<PrWatchState>;
    const base = initialPrWatchState(fallbackStartedAt, null);
    const failedChecks = Array.isArray(parsed.failedChecks) ? parsed.failedChecks.map(String) : [];
    const pendingReviewBotChecks = Array.isArray(parsed.pendingReviewBotChecks)
      ? parsed.pendingReviewBotChecks.map(String)
      : undefined;
    return {
      ...base,
      ...parsed,
      failedChecks,
      ...(pendingReviewBotChecks && pendingReviewBotChecks.length > 0 ? { pendingReviewBotChecks } : {}),
      remarkIds: Array.isArray(parsed.remarkIds) ? parsed.remarkIds.map(String) : [],
      held: Array.isArray(parsed.held) ? parsed.held : [],
      // A watch saved before these fields existed: if it already saw checks
      // fail or pass on this head, CI ran, so "no CI" must not be reported.
      checksSeen: typeof parsed.checksSeen === "boolean" ? parsed.checksSeen : parsed.passed === true || failedChecks.length > 0,
      noChecksSince: typeof parsed.noChecksSince === "string" ? parsed.noChecksSince : null,
      noChecksTold: parsed.noChecksTold === true,
      mergeQueueRemovalId: typeof parsed.mergeQueueRemovalId === "string" ? parsed.mergeQueueRemovalId : null,
    };
  } catch {
    return initialPrWatchState(fallbackStartedAt, null);
  }
}

function rowToRecord(row: WatchRow): PrChatWatchRecord {
  return {
    id: row.id,
    prId: row.pr_id,
    sessionId: row.session_id,
    mode: row.mode === "ship" ? "ship" : "watch",
    armedBy: row.armed_by === "agent" ? "agent" : "user",
    state: parseState(row.state_json, row.started_at),
    startedAt: row.started_at,
    stoppedAt: row.stopped_at,
    stopReason: (row.stop_reason as PrWatchStopReason | null) ?? null,
    lastToldAt: row.last_told_at,
    lastToldSummary: row.last_told_summary,
    updatedAt: row.updated_at,
  };
}

/**
 * Non-enumerable marker attached to the map returned by `activeBySession()`
 * when the underlying SQLite read threw, so callers that distinguish "no
 * watches armed" from "watch state unknown" fail open instead of treating a
 * recovered read as newly armed watches.
 */
export const ACTIVE_PR_WATCHES_READ_FAILED = Symbol.for("daex.prChatWatchStore.readFailed");

export type ActiveChatWatchEntry = {
  watchId: string;
  prId: string;
  githubPrNumber: number | null;
  repoOwner?: string | null;
  repoName?: string | null;
  startedAt: string;
};

export type ActiveChatWatch = SessionActivePrWatch & {
  fingerprint?: string;
  watches?: ActiveChatWatchEntry[];
};

export function prChatWatchSummary(
  record: PrChatWatchRecord,
  extras: { githubPrNumber: number | null },
): PrChatWatchSummary {
  return {
    watchId: record.id,
    prId: record.prId,
    sessionId: record.sessionId,
    // A watch on a PR with no row here (its lane is on another machine) names
    // the PR by its `gh:` id, which carries the number.
    githubPrNumber: extras.githubPrNumber ?? parseSyntheticGithubPrId(record.prId)?.githubPrNumber ?? null,
    mode: record.mode,
    armedBy: record.armedBy,
    status: record.stoppedAt ? "stopped" : "active",
    startedAt: record.startedAt,
    stoppedAt: record.stoppedAt,
    stopReason: record.stopReason,
    lastToldAt: record.lastToldAt,
    lastToldSummary: record.lastToldSummary,
    holding: !record.stoppedAt && record.state.held.length > 0,
  };
}

export type PrChatWatchStore = ReturnType<typeof createPrChatWatchStore>;

export function createPrChatWatchStore(args: { db: AdeDb; projectId: string; logger: Logger }) {
  const { db, projectId, logger } = args;

  const SELECT = `
    select id, pr_id, session_id, mode, armed_by, state_json, started_at,
           stopped_at, stop_reason, last_told_at, last_told_summary, updated_at
      from pull_request_chat_watches
  `;

  let lastListReadFailed = false;

  const safeAll = (sql: string, params: SqlValue[]): WatchRow[] => {
    try {
      const rows = db.all<WatchRow>(sql, params);
      lastListReadFailed = false;
      return rows;
    } catch (error) {
      lastListReadFailed = true;
      logger.warn("prs.chat_watch_read_failed", { error: getErrorMessage(error) });
      return [];
    }
  };

  /** The latest row for a (PR, chat) pair, live or stopped. */
  const getForPair = (prId: string, sessionId: string): PrChatWatchRecord | null => {
    const row = safeAll(
      `${SELECT} where project_id = ? and pr_id = ? and session_id = ? order by updated_at desc limit 1`,
      [projectId, prId, sessionId],
    )[0];
    return row ? rowToRecord(row) : null;
  };

  const get = (watchId: string): PrChatWatchRecord | null => {
    const row = safeAll(`${SELECT} where project_id = ? and id = ? limit 1`, [projectId, watchId])[0];
    return row ? rowToRecord(row) : null;
  };

  /** Every watch row for a chat or PR, newest first. Stopped rows included. */
  const list = (filter: { sessionId?: string; prId?: string; activeOnly?: boolean }): PrChatWatchRecord[] => {
    const clauses = ["project_id = ?"];
    const params: SqlValue[] = [projectId];
    if (filter.sessionId) {
      clauses.push("session_id = ?");
      params.push(filter.sessionId);
    }
    if (filter.prId) {
      clauses.push("pr_id = ?");
      params.push(filter.prId);
    }
    if (filter.activeOnly) clauses.push("stopped_at is null");
    return safeAll(`${SELECT} where ${clauses.join(" and ")} order by updated_at desc`, params).map(rowToRecord);
  };

  /**
   * Every chat's live watches, folded for its Work row. One read for a whole
   * chat listing: the list is a hot path and most chats have no watch.
   */
  const activeBySession = (): Map<string, ActiveChatWatch> => {
    const bySession = new Map<string, ActiveChatWatch>();
    let rows: Array<{
      id: string;
      session_id: string;
      pr_id: string;
      mode: string;
      started_at: string;
      github_pr_number: number | null;
      repo_owner: string | null;
      repo_name: string | null;
    }> = [];
    try {
      rows = db.all(
        `select w.id, w.session_id, w.pr_id, w.mode, w.started_at,
                p.github_pr_number, p.repo_owner, p.repo_name
           from pull_request_chat_watches w
           left join pull_requests p on p.id = w.pr_id
          where w.project_id = ? and w.stopped_at is null
          order by w.started_at asc, w.pr_id asc`,
        [projectId],
      );
    } catch (error) {
      logger.warn("prs.chat_watch_read_failed", { error: getErrorMessage(error) });
      Object.defineProperty(bySession, ACTIVE_PR_WATCHES_READ_FAILED, { value: true });
    }
    for (const row of rows) {
      const existing = bySession.get(row.session_id);
      // A watch on a PR with no row here (`gh:owner/repo#n`) carries its repo + number in the id.
      const synthetic = parseSyntheticGithubPrId(row.pr_id);
      const githubPrNumber = row.github_pr_number ?? synthetic?.githubPrNumber ?? null;
      const repoOwner = row.repo_owner ?? synthetic?.repoOwner ?? null;
      const repoName = row.repo_name ?? synthetic?.repoName ?? null;
      // Replacing even a non-oldest watch invalidates a quiet report. Changing mode does not.
      const shipCount = row.mode === "ship" ? 1 : 0;
      const key = JSON.stringify([row.pr_id, row.started_at]);
      const entry: ActiveChatWatchEntry = {
        watchId: row.id,
        prId: row.pr_id,
        githubPrNumber,
        ...(repoOwner ? { repoOwner } : {}),
        ...(repoName ? { repoName } : {}),
        startedAt: row.started_at,
      };
      if (existing) {
        existing.count += 1;
        existing.shipCount = (existing.shipCount ?? 0) + shipCount;
        existing.fingerprint += key;
        existing.watches?.push(entry);
      } else {
        bySession.set(row.session_id, { startedAt: row.started_at, githubPrNumber, count: 1, shipCount, fingerprint: key, watches: [entry] });
      }
    }
    return bySession;
  };

  /**
   * Start, switch, or restart a watch. Switching Watch ↔ Ship keeps what the
   * agent was already told, so the switch itself is not news. `carry` is the
   * same chat's watch on the same PR under another id (a `gh:` watch the PR's
   * new row replaces, or the watch a moved chat brought): the new record
   * starts from what that one had told, and DAEX's own comments recorded
   * under that id.
   */
  const arm = (input: {
    prId: string;
    sessionId: string;
    mode: PrWatchMode;
    armedBy: PrWatchArmedBy;
    headSha: string | null;
    carry?: Pick<PrChatWatchRecord, "prId" | "sessionId" | "state" | "startedAt" | "lastToldAt" | "lastToldSummary"> | null;
  }): PrChatWatchRecord => {
    const now = nowIso();
    const existing = getForPair(input.prId, input.sessionId);
    if (existing && !existing.stoppedAt) {
      db.run(
        `update pull_request_chat_watches
            set mode = ?, armed_by = ?, updated_at = ?
          where id = ? and project_id = ?`,
        [input.mode, input.armedBy, now, existing.id, projectId],
      );
      return get(existing.id) ?? existing;
    }
    const id = existing?.id ?? randomUUID();
    const carry = input.carry && input.carry.sessionId === input.sessionId ? input.carry : null;
    const state = carry?.state ?? initialPrWatchState(now, input.headSha);
    const startedAt = carry?.startedAt ?? now;
    const lastToldAt = carry?.lastToldAt ?? null;
    const lastToldSummary = carry?.lastToldSummary ?? null;
    if (existing) {
      db.run(
        `update pull_request_chat_watches
            set mode = ?, armed_by = ?, state_json = ?, started_at = ?, stopped_at = null,
                stop_reason = null, last_told_at = ?, last_told_summary = ?, updated_at = ?
          where id = ? and project_id = ?`,
        [input.mode, input.armedBy, JSON.stringify(state), startedAt, lastToldAt, lastToldSummary, now, id, projectId],
      );
    } else {
      db.run(
        `insert into pull_request_chat_watches(
           id, project_id, pr_id, session_id, mode, armed_by, state_json, started_at,
           stopped_at, stop_reason, last_told_at, last_told_summary, updated_at
         ) values (?, ?, ?, ?, ?, ?, ?, ?, null, null, ?, ?, ?)`,
        [id, projectId, input.prId, input.sessionId, input.mode, input.armedBy, JSON.stringify(state), startedAt, lastToldAt, lastToldSummary, now],
      );
    }
    // The carried state's cutoff predates comments DAEX posted under the other
    // id: they come along, or the next pass reads them as news.
    if (carry && carry.prId !== input.prId) {
      for (const commentId of adeCommentIds(carry.prId)) recordAdeComment(input.prId, commentId);
    }
    return get(id)!;
  };

  const stop = (watchId: string, reason: PrWatchStopReason): PrChatWatchRecord | null => {
    const now = nowIso();
    db.run(
      `update pull_request_chat_watches
          set state_json = case when json_valid(state_json) then json_set(state_json, '$.held', json('[]')) else state_json end,
              stopped_at = ?, stop_reason = ?, updated_at = ?
        where id = ? and project_id = ? and stopped_at is null`,
      [now, reason, now, watchId, projectId],
    );
    return get(watchId);
  };

  /**
   * Record what the agent was told. Guarded on `expectedStartedAt`: a watch
   * stopped or restarted while the reactor was reading GitHub must not take the
   * stale pass's state. A mode switch meanwhile keeps the watch, so the told
   * state still lands and the news is not told twice.
   */
  const commitPass = (input: {
    watchId: string;
    expectedStartedAt: string;
    expectedPassSeq: number;
    state: PrWatchState;
    told?: { summary: string; at: string } | null;
    stopReason?: PrWatchStopReason | null;
  }): boolean => {
    const now = nowIso();
    const sets = ["state_json = ?", "updated_at = ?"];
    // Mode changes preserve state. Compare its revision instead of the wall
    // clock, which can also repeat across two commits in the same millisecond.
    const state = { ...input.state, passSeq: input.expectedPassSeq + 1 };
    const params: SqlValue[] = [JSON.stringify(state), now];
    if (input.told) {
      sets.push("last_told_at = ?", "last_told_summary = ?");
      params.push(input.told.at, input.told.summary);
    }
    if (input.stopReason) {
      sets.push("stopped_at = ?", "stop_reason = ?");
      params.push(now, input.stopReason);
    }
    return db.runChanged(
      `update pull_request_chat_watches set ${sets.join(", ")}
        where id = ? and project_id = ? and started_at = ? and stopped_at is null
          and coalesce(json_extract(case when json_valid(state_json) then state_json end, '$.passSeq'), 0) = ?`,
      [...params, input.watchId, projectId, input.expectedStartedAt, input.expectedPassSeq],
    ) > 0;
  };

  const recordAdeComment = (prId: string, commentId: string | null | undefined): void => {
    const id = String(commentId ?? "").trim();
    if (!prId || !id) return;
    try {
      db.run(
        `insert or ignore into pull_request_ade_comments(comment_key, project_id, pr_id, comment_id, created_at)
         values (?, ?, ?, ?, ?)`,
        [`${prId}:${id}`, projectId, prId, id, nowIso()],
      );
      db.run(
        `delete from pull_request_ade_comments
          where project_id = ? and pr_id = ? and comment_key not in (
            select comment_key from pull_request_ade_comments
             where project_id = ? and pr_id = ?
             order by created_at desc limit ?
          )`,
        [projectId, prId, projectId, prId, ADE_COMMENT_IDS_PER_PR_CAP],
      );
    } catch (error) {
      logger.warn("prs.ade_comment_record_failed", { prId, error: getErrorMessage(error) });
    }
  };

  const adeCommentIds = (prId: string): Set<string> => {
    try {
      return new Set(
        db.all<{ comment_id: string }>(
          "select comment_id from pull_request_ade_comments where project_id = ? and pr_id = ?",
          [projectId, prId],
        ).map((row) => row.comment_id),
      );
    } catch {
      return new Set();
    }
  };

  /** True when the most recent `list()` / `get()` read hit a database error and fell back to empty. */
  const lastReadFailed = (): boolean => lastListReadFailed;

  return { get, getForPair, list, lastReadFailed, activeBySession, arm, stop, commitPass, recordAdeComment, adeCommentIds };
}
