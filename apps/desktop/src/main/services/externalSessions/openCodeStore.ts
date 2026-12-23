import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { resolveAdeOpenCodeStoreDir, resolveUserOpenCodeDataRoot } from "../../../shared/opencodeDataHome";
import { hasColumn, hasTable } from "../projects/readOnlySqlite";
import {
  asRecord,
  asString,
  clipExternalSessionText,
  closeExternalSessionDb,
  extractText,
  openExternalSessionDb,
  resolveHomeDir,
  safeParseJson,
  type ExternalSessionDiscoveryArgs,
} from "./discoveryUtils";

/**
 * The user's own OpenCode store (and ADE's managed store), read directly and read-only.
 *
 * ADE never starts OpenCode on the user's store: OpenCode 2.0 migrates a v1
 * database in place when it opens one, and the user's own OpenCode may still be
 * 1.x. A single database can contain BOTH schemas at once — 2.x creates
 * `session_v2`/`session_message`, while 1.18 keeps writing to `session`/
 * `message`/`part` — so both are queried and merged per session id (newest wins).
 */

export type OpenCodeStoreSchema = "v1" | "v2";

const V2_PAGE_ROWS = 200;
const PREVIEW_JSON_MAX_CHARS = 8 * 1024;

export type OpenCodeStoreHandle = {
  db: DatabaseSyncType;
  hasV2: boolean;
  hasV1: boolean;
  close(): void;
};

export type OpenCodeStoreSessionRow = {
  id: string;
  directory: string | null;
  title: string | null;
  createdAt: number | null;
  updatedAt: number | null;
  userMessageCount: number | null;
  /** Which schema table produced this row (used to fetch its preview cleanly). */
  sourceSchema: OpenCodeStoreSchema;
};

/** One stored message: `data` is OpenCode's own JSON for it. */
export type OpenCodeStoreMessageRow = {
  id: string;
  /** v2: the message type. v1: always "message" (the role is inside `data`). */
  type: string;
  createdAt: number | null;
  data: string;
  /** v1 only: the message's parts, oldest first, each OpenCode's own JSON. */
  parts?: Array<{ id: string; data: string }>;
};

/** `opencode.db` of the user's own store, honoring a caller-supplied home. */
export function resolveUserOpenCodeDbPath(
  args: Pick<ExternalSessionDiscoveryArgs, "homeDir" | "env"> = {},
): string | null {
  // A caller-supplied home must not be overridden by this machine's own
  // XDG_DATA_HOME, or a test or remote-profile read would reach the real store.
  const baseEnv = args.env ?? (args.homeDir ? {} : process.env);
  const root = resolveUserOpenCodeDataRoot({ ...baseEnv, HOME: resolveHomeDir(args) });
  return root ? path.join(root, "opencode.db") : null;
}

/** `opencode.db` of ADE's own managed store, where every ADE-launched session lives. */
export function resolveAdeOpenCodeDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveAdeOpenCodeStoreDir(env), "opencode.db");
}

/** Open one OpenCode SQLite store by its exact database path. */
export function openOpenCodeStoreAt(
  dbPath: string | null,
  logger?: ExternalSessionDiscoveryArgs["logger"],
): OpenCodeStoreHandle | null {
  if (!dbPath) return null;
  const db = openExternalSessionDb(dbPath, logger);
  if (!db) return null;
  try {
    // A running OpenCode may hold the write lock; answer at once rather than wait.
    db.exec("PRAGMA busy_timeout = 0");
    const hasV2 = hasTable(db, "session_v2") && hasTable(db, "session_message");
    const hasV1 = hasTable(db, "session") && hasTable(db, "message") && hasTable(db, "part");
    if (!hasV2 && !hasV1) {
      closeExternalSessionDb(db);
      return null;
    }
    return { db, hasV2, hasV1, close: () => closeExternalSessionDb(db) };
  } catch (error) {
    logger?.warn?.("external_sessions.opencode_store_unreadable", {
      dbPath,
      error: error instanceof Error ? error.message : String(error),
    });
    closeExternalSessionDb(db);
    return null;
  }
}

export function openUserOpenCodeStore(
  args: Pick<ExternalSessionDiscoveryArgs, "homeDir" | "env" | "logger"> = {},
): OpenCodeStoreHandle | null {
  return openOpenCodeStoreAt(resolveUserOpenCodeDbPath(args), args.logger);
}

/** ADE's own managed store; only the discovery path opts into it. */
export function openAdeOpenCodeStore(
  args: Pick<ExternalSessionDiscoveryArgs, "env" | "logger"> = {},
): OpenCodeStoreHandle | null {
  return openOpenCodeStoreAt(resolveAdeOpenCodeDbPath(args.env), args.logger);
}

function numberOrNull(value: unknown): number | null {
  const n = typeof value === "bigint" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/** True or false, never null: `=` would give null for metadata without the key, and `NOT null` drops the row. */
function isAdeChatSql(alias: "s" | "v"): string {
  return `(json_valid(${alias}.metadata) AND json_extract(${alias}.metadata, '$.adeSurface') IS 'chat')`;
}

function adeChatFilterSql(db: DatabaseSyncType, tableName: "session" | "session_v2", excludeAdeChat: boolean): string {
  if (!excludeAdeChat || !hasColumn(db, tableName, "metadata")) return "";
  return `AND NOT ${isAdeChatSql("s")}`;
}

function querySchemaSessions(
  db: DatabaseSyncType,
  schema: OpenCodeStoreSchema,
  args: { limit: number; sessionId?: string | null; excludeAdeChat: boolean; hasV2: boolean },
): OpenCodeStoreSessionRow[] {
  const idFilter = args.sessionId ? "AND s.id = ?" : "";
  const chatFilter = adeChatFilterSql(db, schema === "v2" ? "session_v2" : "session", args.excludeAdeChat);
  // A session the v2 table hides (archived, a subagent, a DAEX chat) must not come back as its old v1 row.
  const hiddenInV2 = schema === "v1" && args.hasV2
    ? `AND NOT EXISTS (SELECT 1 FROM session_v2 v WHERE v.id = s.id AND (v.parent_id IS NOT NULL OR v.time_archived IS NOT NULL
         ${args.excludeAdeChat && hasColumn(db, "session_v2", "metadata") ? `OR ${isAdeChatSql("v")}` : ""}))`
    : "";
  const params: Array<string | number> = [...(args.sessionId ? [args.sessionId] : []), Math.max(1, args.limit)];
  const sql = schema === "v2"
    ? `SELECT s.id AS id, s.directory AS directory, s.title AS title,
              s.time_created AS createdAt, s.time_updated AS updatedAt,
              (SELECT count(*) FROM session_message m WHERE m.session_id = s.id AND m.type = 'user') AS userMessageCount
         FROM session_v2 s
        WHERE s.parent_id IS NULL AND s.time_archived IS NULL ${chatFilter} ${idFilter}
        ORDER BY s.time_updated DESC
        LIMIT ?`
    : `SELECT s.id AS id, s.directory AS directory, s.title AS title,
              s.time_created AS createdAt, s.time_updated AS updatedAt,
              NULL AS userMessageCount
         FROM session s
        WHERE s.parent_id IS NULL AND s.time_archived IS NULL ${chatFilter} ${hiddenInV2} ${idFilter}
        ORDER BY s.time_updated DESC
        LIMIT ?`;
  const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
  const out: OpenCodeStoreSessionRow[] = [];
  for (const row of rows) {
    const id = textOrNull(row.id);
    if (!id) continue;
    out.push({
      id,
      directory: textOrNull(row.directory),
      title: textOrNull(row.title),
      createdAt: numberOrNull(row.createdAt),
      updatedAt: numberOrNull(row.updatedAt),
      userMessageCount: numberOrNull(row.userMessageCount),
      sourceSchema: schema,
    });
  }
  return out;
}

/**
 * The copy to read when a store holds a session in both formats: the newer one,
 * unless only the other still has the prompts (an unfinished migration, or a
 * 1.x write after it).
 */
function schemaToRead(
  db: DatabaseSyncType,
  sessionId: string,
  updated: { v1: number | null; v2: number | null },
): OpenCodeStoreSchema {
  const [newer, older] = (updated.v1 ?? 0) > (updated.v2 ?? 0) ? ["v1", "v2"] as const : ["v2", "v1"] as const;
  return !hasPrompt(db, sessionId, newer) && hasPrompt(db, sessionId, older) ? older : newer;
}

const V1_PROMPT_SQL = `session_id = ? AND CASE WHEN json_valid(data) THEN json_extract(data, '$.role') END = 'user'`;

function hasPrompt(db: DatabaseSyncType, sessionId: string, schema: OpenCodeStoreSchema): boolean {
  return db.prepare(schema === "v2"
    ? "SELECT 1 AS present FROM session_message WHERE session_id = ? AND type = 'user' LIMIT 1"
    : `SELECT 1 AS present FROM message WHERE ${V1_PROMPT_SQL} LIMIT 1`).get(sessionId) != null;
}

/**
 * Top-level, unarchived sessions, newest first. Child sessions are subagent
 * runs, not something a user picks to continue. A session in both formats
 * comes from the copy its history is read from (`schemaToRead`).
 */
export function listOpenCodeStoreSessions(
  store: OpenCodeStoreHandle,
  args: { limit: number; sessionId?: string | null; excludeAdeChat?: boolean },
): OpenCodeStoreSessionRow[] {
  const excludeAdeChat = args.excludeAdeChat === true;
  const queryArgs = { limit: args.limit, sessionId: args.sessionId, excludeAdeChat, hasV2: store.hasV2 };
  const v2Rows = store.hasV2 ? querySchemaSessions(store.db, "v2", queryArgs) : [];
  const v1Rows = store.hasV1 ? querySchemaSessions(store.db, "v1", queryArgs) : [];
  if (!store.hasV1) return v2Rows;
  if (!store.hasV2) return v1Rows;

  const merged = new Map(v1Rows.map((row) => [row.id, row]));
  for (const v2 of v2Rows) {
    // An old v1 copy can be past the limit; it matters only when v2 has no prompt.
    const v1 = merged.get(v2.id)
      ?? (v2.userMessageCount === 0 ? querySchemaSessions(store.db, "v1", { ...queryArgs, limit: 1, sessionId: v2.id })[0] : undefined);
    const schema = v1 ? schemaToRead(store.db, v2.id, { v1: v1.updatedAt, v2: v2.updatedAt }) : "v2";
    merged.set(v2.id, schema === "v1" ? v1! : v2);
  }
  return Array.from(merged.values())
    .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
    .slice(0, Math.max(1, args.limit));
}

/** Cheap per-session user message count for v1 rows (called only on surviving rows). */
export function readOpenCodeV1UserMessageCount(
  store: OpenCodeStoreHandle,
  sessionId: string,
): number | null {
  if (!store.hasV1) return null;
  try {
    const row = store.db.prepare(`
      SELECT count(*) AS c
        FROM message
       WHERE ${V1_PROMPT_SQL}
    `).get(sessionId) as { c?: unknown } | undefined;
    return numberOrNull(row?.c);
  } catch {
    return null;
  }
}

/**
 * A row's JSON, small enough to parse. A long one keeps only the fields a
 * preview reads: a pasted file or image beside the text would fill any cut.
 */
const PREVIEW_JSON_SQL = `CASE
    WHEN length(data) <= ${PREVIEW_JSON_MAX_CHARS} OR NOT json_valid(data) THEN substr(data, 1, ${PREVIEW_JSON_MAX_CHARS})
    ELSE json_object('role', json_extract(data, '$.role'), 'type', json_extract(data, '$.type'),
                     'text', substr(json_extract(data, '$.text'), 1, ${PREVIEW_JSON_MAX_CHARS}))
  END`;

/**
 * First user prompt preview for a single OpenCode session row, read from the
 * schema that owns that row. Bounded to the first few user messages so large
 * sessions stay cheap.
 */
export function readOpenCodeSessionPreview(
  store: OpenCodeStoreHandle,
  sessionId: string,
  schema: OpenCodeStoreSchema,
): string | null {
  try {
    if (schema === "v2" && store.hasV2) {
      const rows = store.db.prepare(`
        SELECT ${PREVIEW_JSON_SQL} AS data
          FROM session_message
         WHERE session_id = ? AND type = 'user'
         ORDER BY seq ASC
         LIMIT 5
      `).all(sessionId) as Array<{ data?: unknown }>;
      for (const row of rows) {
        if (typeof row.data !== "string") continue;
        const parsed = asRecord(safeParseJson(row.data));
        const raw = asString(parsed?.text) ?? extractText(parsed);
        const clipped = clipExternalSessionText(raw);
        if (clipped) return clipped;
      }
      return null;
    }
    if (store.hasV1) {
      const messageRows = store.db.prepare(`
        SELECT id AS id, ${PREVIEW_JSON_SQL} AS data
          FROM message
         WHERE session_id = ?
         ORDER BY time_created ASC, id ASC
         LIMIT 12
      `).all(sessionId) as Array<{ id?: unknown; data?: unknown }>;
      const partsStmt = store.db.prepare(`
        SELECT ${PREVIEW_JSON_SQL} AS data
          FROM part
         WHERE message_id = ?
         ORDER BY id ASC
         LIMIT 8
      `);
      for (const msg of messageRows) {
        const msgId = textOrNull(msg.id);
        if (!msgId || typeof msg.data !== "string") continue;
        const parsed = asRecord(safeParseJson(msg.data));
        if (asString(parsed?.role) !== "user") continue;
        const parts = partsStmt.all(msgId) as Array<{ data?: unknown }>;
        const texts: string[] = [];
        for (const part of parts) {
          if (typeof part.data !== "string") continue;
          const partObj = asRecord(safeParseJson(part.data));
          if (asString(partObj?.type) !== "text") continue;
          const text = asString(partObj?.text);
          if (text) texts.push(text);
        }
        const clipped = clipExternalSessionText(texts.join("\n") || extractText(parsed?.summary));
        if (clipped) return clipped;
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * An assistant message's JSON with its `session_part` rows as its content, in
 * ordinal order and ahead of any inline content (an older build that wrote
 * inline after the split), as OpenCode itself reads it. No rows: unchanged.
 */
function withPartRows(data: string, parts: ReadonlyArray<Record<string, unknown>>): string {
  const blocks = parts.flatMap((part) => {
    if (typeof part.data !== "string") return [];
    try {
      return [JSON.parse(part.data) as unknown];
    } catch {
      return [];
    }
  });
  if (!blocks.length) return data;
  try {
    const message = JSON.parse(data) as unknown;
    if (!message || typeof message !== "object" || Array.isArray(message)) return data;
    const inline = (message as { content?: unknown }).content;
    return JSON.stringify({ ...message, content: [...blocks, ...(Array.isArray(inline) ? inline : [])] });
  } catch {
    return data;
  }
}

function readOpenCodeMessagesV2(
  db: DatabaseSyncType,
  args: { sessionId: string; maxBytes: number },
): { messages: OpenCodeStoreMessageRow[]; truncated: boolean } {
  const messages: OpenCodeStoreMessageRow[] = [];
  let bytes = 0;
  let truncated = false;
  const page = db.prepare(`
    SELECT id AS id, type AS type, seq AS seq, time_created AS createdAt, data AS data
      FROM session_message
     WHERE session_id = ? AND seq < ?
     ORDER BY seq DESC
     LIMIT ${V2_PAGE_ROWS}
  `);
  const partsOf = hasTable(db, "session_part")
    ? db.prepare(`
        SELECT data AS data
          FROM session_part
         WHERE message_id = ?
         ORDER BY ordinal ASC
      `)
    : null;
  let beforeSeq = Number.MAX_SAFE_INTEGER;
  pages: for (;;) {
    const startSeq = beforeSeq;
    const rows = page.all(args.sessionId, beforeSeq) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const seq = numberOrNull(row.seq);
      if (seq != null) beforeSeq = Math.min(beforeSeq, seq);
      const id = textOrNull(row.id);
      const type = textOrNull(row.type) ?? "unknown";
      const stored = typeof row.data === "string" ? row.data : null;
      if (!id || stored == null) continue;
      const data = partsOf && type === "assistant"
        ? withPartRows(stored, partsOf.all(id) as Array<Record<string, unknown>>)
        : stored;
      bytes += data.length;
      if (bytes > args.maxBytes && messages.length) {
        truncated = true;
        break pages;
      }
      messages.push({ id, type, createdAt: numberOrNull(row.createdAt), data });
    }
    if (rows.length < V2_PAGE_ROWS || beforeSeq >= startSeq) break;
  }
  return { messages: messages.reverse(), truncated };
}

function readOpenCodeMessagesV1(
  db: DatabaseSyncType,
  args: { sessionId: string; maxBytes: number },
): { messages: OpenCodeStoreMessageRow[]; truncated: boolean } {
  const messages: OpenCodeStoreMessageRow[] = [];
  let bytes = 0;
  let truncated = false;
  const messageRows = db.prepare(`
    SELECT id AS id, time_created AS createdAt, data AS data
      FROM message
     WHERE session_id = ?
     ORDER BY time_created DESC, id DESC
  `).all(args.sessionId) as Array<Record<string, unknown>>;
  const partsOf = db.prepare(`
    SELECT id AS id, data AS data
      FROM part
     WHERE message_id = ?
     ORDER BY id ASC
  `);
  for (const row of messageRows) {
    const id = textOrNull(row.id);
    const data = typeof row.data === "string" ? row.data : null;
    if (!id || data == null) continue;
    const parts: Array<{ id: string; data: string }> = [];
    let messageBytes = data.length;
    for (const part of partsOf.all(id) as Array<Record<string, unknown>>) {
      const partId = textOrNull(part.id);
      const partData = typeof part.data === "string" ? part.data : null;
      if (!partId || partData == null) continue;
      messageBytes += partData.length;
      parts.push({ id: partId, data: partData });
    }
    bytes += messageBytes;
    if (bytes > args.maxBytes && messages.length) {
      truncated = true;
      break;
    }
    messages.push({ id, type: "message", createdAt: numberOrNull(row.createdAt), data, parts });
  }
  return { messages: messages.reverse(), truncated };
}

/** A session's messages, oldest first, newest kept when the byte budget runs out, and the format they are in. */
export function readOpenCodeStoreMessages(
  store: OpenCodeStoreHandle,
  args: { sessionId: string; maxBytes: number },
): { schema: OpenCodeStoreSchema; messages: OpenCodeStoreMessageRow[]; truncated: boolean } {
  const updatedIn = (table: "session" | "session_v2"): number | null => numberOrNull(
    (store.db.prepare(`SELECT time_updated AS u FROM ${table} WHERE id = ?`).get(args.sessionId) as { u?: unknown } | undefined)?.u,
  );
  const schema = store.hasV2 && store.hasV1
    ? schemaToRead(store.db, args.sessionId, { v1: updatedIn("session"), v2: updatedIn("session_v2") })
    : store.hasV2 ? "v2" : "v1";
  return { schema, ...(schema === "v2" ? readOpenCodeMessagesV2(store.db, args) : readOpenCodeMessagesV1(store.db, args)) };
}
