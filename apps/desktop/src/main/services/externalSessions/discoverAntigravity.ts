import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { hasTable } from "../projects/readOnlySqlite";
import {
  antigravityConversationsDir,
  parseAntigravityStep,
  type AntigravityConversationMeta,
  type AntigravityMessageWindow,
} from "../chat/acpHost/acpDialects/antigravitySessionLog";
import type { TerminalResumeLaunchConfig } from "../../../shared/types/sessions";
import { isAgentConversationId } from "../../../shared/types/teamBoard";
import {
  asEpochMs,
  asString,
  cleanSessionTitle,
  closeExternalSessionDb,
  createBatchYielder,
  createFileRecordCache,
  cwdIsInScope,
  normalizeExternalSessionLimit,
  normalizeProviderCwd,
  openExternalSessionDb,
  resolveHomeDir,
  safeParseJson,
  safeReadDir,
  safeStat,
  sortDiscoveryRecords,
  type ExternalSessionDiscoveryArgs,
  type ExternalSessionDiscoveryRecord,
} from "./discoveryUtils";
import {
  acpDiscoveryRecord,
  compact,
  neutralRecord,
  safeLookupId,
  startsWithAdeGuidance,
  summarizeNeutralRecords,
} from "./discoverAcpShared";

/**
 * Antigravity's agy CLI keeps every conversation in
 * `~/.gemini/antigravity-cli/conversations/<conversationId>.db`, and indexes
 * them in `~/.gemini/antigravity-cli/conversation_summaries.db` (title,
 * workspace_uris, parent_conversation_id, step_count, last_modified_time).
 *
 * We query `conversation_summaries.db` first to filter by scope, subagents,
 * and empty conversations before opening individual `.db` files, and fall back
 * to scanning `.db` files directly when the summary index is absent or misses
 * a newly created conversation. All SQLite opens go through
 * `openExternalSessionDb` so WAL-mode files without a non-empty `-wal` are
 * opened immutable and never create empty `-wal`/`-shm` sidecars.
 */
function antigravityCliDirFor(args: ExternalSessionDiscoveryArgs): string {
  return path.join(resolveHomeDir(args), ".gemini", "antigravity-cli");
}

const STEP_TYPE_MESSAGE = 101;
const MAX_PAYLOAD_BYTES = 256 * 1024;
const WINDOW_PAYLOAD_BYTES = 64 * 1024;
const TEXT_LIMIT = 32_000;
const META_SEARCH_DEPTH = 8;
const SYSTEM_PROMPT_KEY = "acp_system_prompt";
/** The model id sits in the first KB of a `gen_metadata` row; a whole row can pass 1 MB. */
const GEN_METADATA_BYTES = 4096;

const utf8Decoder = new TextDecoder("utf-8");

type ProtoField = readonly [number, Uint8Array | number];

function protoFields(bytes: Uint8Array | undefined): ProtoField[] {
  if (!bytes) return [];
  const out: ProtoField[] = [];
  let offset = 0;
  const varint = (): number => {
    let value = 0;
    for (let shift = 0; shift < 64; shift += 7) {
      const byte = bytes[offset++];
      if (byte === undefined) throw new Error("eof");
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    throw new Error("overlong");
  };
  try {
    while (offset < bytes.length) {
      const key = varint();
      const wire = key % 8;
      const field = Math.floor(key / 8);
      if (wire === 0) out.push([field, varint()]);
      else if (wire === 1) offset += 8;
      else if (wire === 5) offset += 4;
      else if (wire === 2) {
        const length = varint();
        out.push([field, bytes.subarray(offset, Math.min(bytes.length, offset + length))]);
        offset += length;
      } else {
        break;
      }
    }
  } catch {
    // Truncated payload: keep decoded fields so far.
  }
  return out;
}

function protoSub(bytes: Uint8Array | undefined, ...fieldPath: number[]): Uint8Array | undefined {
  let current = bytes;
  for (const number of fieldPath) {
    const value = protoFields(current).find(([field]) => field === number)?.[1];
    current = value instanceof Uint8Array ? value : undefined;
    if (!current) return undefined;
  }
  return current;
}

function protoVarint(bytes: Uint8Array | undefined, number: number): number | null {
  const value = protoFields(bytes).find(([field]) => field === number)?.[1];
  return typeof value === "number" ? value : null;
}

function protoText(bytes: Uint8Array | undefined, ...fieldPath: number[]): string {
  const value = protoSub(bytes, ...fieldPath);
  if (!value) return "";
  const decoded = utf8Decoder.decode(value);
  return decoded.length > TEXT_LIMIT ? decoded.slice(0, TEXT_LIMIT) : decoded;
}

function protoKeyedText(bytes: Uint8Array, key: string, depth: number): string | null {
  if (depth <= 0) return null;
  const entries = protoFields(bytes);
  if (protoText(bytes, 1) === key) {
    const value = protoText(bytes, 2);
    if (value) return value;
  }
  for (const [, value] of entries) {
    if (!(value instanceof Uint8Array) || value.length < key.length) continue;
    const found = protoKeyedText(value, key, depth - 1);
    if (found) return found;
  }
  return null;
}

function workspacePathFromUri(url: string): string | null {
  if (!url.startsWith("file://")) return null;
  try {
    return normalizeProviderCwd(fileURLToPath(url));
  } catch {
    return null;
  }
}

function parseWorkspaceUris(raw: unknown): string[] {
  const text = asString(raw);
  if (!text) return [];
  const parsed = safeParseJson(text);
  if (Array.isArray(parsed)) {
    return compact(parsed.map((entry) => (typeof entry === "string" ? workspacePathFromUri(entry) : null)));
  }
  const single = workspacePathFromUri(text);
  return single ? [single] : [];
}

function readMetaFromDb(db: DatabaseSyncType): AntigravityConversationMeta {
  const first = db
    .prepare(
      `SELECT step_type AS type, CASE WHEN step_type = ${STEP_TYPE_MESSAGE} THEN substr(step_payload, 1, ?) END AS payload FROM steps ORDER BY idx LIMIT 1`,
    )
    .get<{ type?: unknown; payload?: unknown }>(MAX_PAYLOAD_BYTES);
  const isSubagentStep = first?.type === STEP_TYPE_MESSAGE;
  const opening = isSubagentStep && first?.payload instanceof Uint8Array
    ? parseAntigravityStep(0, STEP_TYPE_MESSAGE, first.payload)
    : null;
  const sender = opening?.kind === "message" ? opening.senderId : null;
  const senderId = sender && isAgentConversationId(sender) ? sender : null;
  if (!hasTable(db, "trajectory_metadata_blob")) {
    return {
      workspace: null,
      createdAtMs: null,
      systemPrompt: null,
      isSubagent: isSubagentStep,
      parentConversationId: senderId,
    };
  }
  const row = db
    .prepare("SELECT substr(data, 1, ?) AS data FROM trajectory_metadata_blob LIMIT 1")
    .get<{ data?: unknown }>(MAX_PAYLOAD_BYTES);
  const blob = row?.data instanceof Uint8Array ? row.data : undefined;
  const seconds = protoVarint(protoSub(blob, 2), 1);
  const hasParentLink = Boolean(
    protoText(blob, 5)
    || protoText(blob, 12, 1, 1)
    || protoText(blob, 12, 4)
    || protoVarint(protoSub(blob, 12), 3) === 1,
  );
  return {
    workspace: workspacePathFromUri(protoText(blob, 1, 1)) ?? workspacePathFromUri(protoText(blob, 7)),
    createdAtMs: seconds && seconds > 0 ? seconds * 1000 : null,
    systemPrompt: blob ? protoKeyedText(blob, SYSTEM_PROMPT_KEY, META_SEARCH_DEPTH) : null,
    isSubagent: isSubagentStep || hasParentLink,
    parentConversationId: protoText(blob, 5) || protoText(blob, 12, 1, 1) || senderId,
  };
}

function readWindowFromDb(db: DatabaseSyncType): AntigravityMessageWindow {
  const query = (order: "ASC" | "DESC", limit: number) => db
    .prepare(
      `SELECT idx, step_type AS type, substr(step_payload, 1, ?) AS payload FROM steps WHERE step_type IN (14, 15) ORDER BY idx ${order} LIMIT ?`,
    )
    .all<{ idx?: unknown; type?: unknown; payload?: unknown }>(WINDOW_PAYLOAD_BYTES, limit)
    .flatMap((row) => {
      if (typeof row.idx !== "number" || typeof row.type !== "number") return [];
      const step = parseAntigravityStep(row.idx, row.type, row.payload instanceof Uint8Array ? row.payload : null);
      return step.kind === "user" || step.kind === "reply" ? [step] : [];
    });
  const count = db.prepare("SELECT count(*) AS count FROM steps WHERE step_type = 14").get<{ count?: unknown }>()?.count;
  return {
    userMessageCount: typeof count === "number" ? count : 0,
    head: query("ASC", 20),
    tail: query("DESC", 40).reverse(),
  };
}

/**
 * The model of the last answer. agy records a full id (`gemini-4-neon-high`):
 * the model DAEX lists plus the thinking level.
 */
function readLaunchFromDb(db: DatabaseSyncType): TerminalResumeLaunchConfig | null {
  if (!hasTable(db, "gen_metadata")) return null;
  const row = db
    .prepare("SELECT substr(data, 1, ?) AS data FROM gen_metadata ORDER BY idx DESC LIMIT 1")
    .get<{ data?: unknown }>(GEN_METADATA_BYTES);
  const fullId = protoText(row?.data instanceof Uint8Array ? row.data : undefined, 3, 28).trim();
  if (!/^[\w.-]+$/u.test(fullId)) return null;
  const [, model, reasoningEffort] = /^(.+)-(minimal|low|medium|high|xhigh|max)$/u.exec(fullId) ?? [];
  return model && reasoningEffort ? { model, reasoningEffort } : { model: fullId };
}

function readOpeningChildPromptFromDb(db: DatabaseSyncType): string | null {
  const row = db
    .prepare("SELECT idx, step_type AS type, substr(step_payload, 1, ?) AS payload FROM steps WHERE idx > -1 ORDER BY idx LIMIT 1")
    .get<{ idx?: unknown; type?: unknown; payload?: unknown }>(MAX_PAYLOAD_BYTES);
  if (typeof row?.idx !== "number" || typeof row?.type !== "number") return null;
  const step = parseAntigravityStep(row.idx, row.type, row.payload instanceof Uint8Array ? row.payload : null);
  return step.kind === "message" ? (step.content || step.title || null) : null;
}

type AntigravitySummaryIndexRow = {
  id: string;
  title: string | null;
  workspaces: string[];
  parentConversationId: string | null;
  nestingDepth: number;
  stepCount: number;
  lastUserInputStepIndex: number;
  lastModifiedMs: number | null;
};

const summaryIndexCache = createFileRecordCache<Map<string, AntigravitySummaryIndexRow>>(8);

function summaryDbStamp(dbPath: string): { size: number; mtimeMs: number } | null {
  const stat = safeStat(dbPath);
  if (!stat?.isFile()) return null;
  const wal = safeStat(`${dbPath}-wal`);
  const hasActiveWal = Boolean(wal?.isFile() && wal.size > 0);
  return {
    size: stat.size + (hasActiveWal ? wal!.size : 0),
    mtimeMs: Math.floor(hasActiveWal ? Math.max(stat.mtimeMs, wal!.mtimeMs) : stat.mtimeMs),
  };
}

async function readSummaryIndex(
  cliDir: string,
  lookupId: string | null,
  logger: ExternalSessionDiscoveryArgs["logger"],
  scanStats: ExternalSessionDiscoveryArgs["scanStats"],
  yielder: ReturnType<typeof createBatchYielder>,
): Promise<Map<string, AntigravitySummaryIndexRow> | null> {
  const dbPath = path.join(cliDir, "conversation_summaries.db");
  const stamp = summaryDbStamp(dbPath);
  if (!stamp) return null;
  if (!lookupId) {
    const cached = summaryIndexCache.get(dbPath, stamp.size, stamp.mtimeMs);
    if (cached) return cached;
  }

  const db = openExternalSessionDb(dbPath, logger);
  if (!db) return null;
  if (scanStats) scanStats.filesRead += 1;
  try {
    if (!hasTable(db, "conversation_summaries")) return null;
    db.exec("PRAGMA busy_timeout = 50");
    const sql = lookupId
      ? `SELECT conversation_id, title, step_count, last_modified_time, workspace_uris,
                parent_conversation_id, nesting_depth, last_user_input_step_index
           FROM conversation_summaries
          WHERE conversation_id = ?`
      : `SELECT conversation_id, title, step_count, last_modified_time, workspace_uris,
                parent_conversation_id, nesting_depth, last_user_input_step_index
           FROM conversation_summaries
          ORDER BY last_modified_time DESC`;
    const stmt = db.prepare(sql);
    const iter = (lookupId ? stmt.iterate(lookupId) : stmt.iterate()) as IterableIterator<Record<string, unknown>>;
    const index = new Map<string, AntigravitySummaryIndexRow>();
    for (const row of iter) {
      const y = yielder.maybeYield();
      if (y) await y;
      const id = asString(row.conversation_id);
      if (!id) continue;
      index.set(id, {
        id,
        title: cleanSessionTitle(asString(row.title)),
        workspaces: parseWorkspaceUris(row.workspace_uris),
        parentConversationId: asString(row.parent_conversation_id),
        nestingDepth: typeof row.nesting_depth === "number" ? row.nesting_depth : 0,
        stepCount: typeof row.step_count === "number" ? row.step_count : 0,
        lastUserInputStepIndex: typeof row.last_user_input_step_index === "number" ? row.last_user_input_step_index : 0,
        lastModifiedMs: asEpochMs(row.last_modified_time),
      });
    }
    if (!lookupId) summaryIndexCache.set(dbPath, stamp.size, stamp.mtimeMs, index);
    return index;
  } catch {
    return null;
  } finally {
    closeExternalSessionDb(db);
  }
}

type AntigravityCandidate = {
  id: string;
  file: string;
  mtimeMs: number;
  size: number;
  summary: AntigravitySummaryIndexRow | null;
};

/**
 * Stat one conversation `.db`. Empty `-wal` sidecars (0 bytes) are ignored:
 * older read-only opens left thousands of empty `-wal` files whose newer mtime
 * made old conversations look freshly updated.
 */
function statConversationCandidate(
  id: string,
  file: string,
  summary: AntigravitySummaryIndexRow | null,
): AntigravityCandidate | null {
  const stat = safeStat(file);
  if (!stat?.isFile()) return null;
  const wal = safeStat(`${file}-wal`);
  const hasActiveWal = Boolean(wal?.isFile() && wal.size > 0);
  const mtimeMs = Math.floor(hasActiveWal ? Math.max(stat.mtimeMs, wal!.mtimeMs) : stat.mtimeMs);
  const size = stat.size + (hasActiveWal ? wal!.size : 0);
  return { id, file, mtimeMs, size, summary };
}

type AntigravityPendingCandidate = {
  id: string;
  file: string;
  sortTimeMs: number;
  summary: AntigravitySummaryIndexRow | null;
  statted: AntigravityCandidate | null;
};

async function listAntigravityPendingCandidates(
  args: ExternalSessionDiscoveryArgs,
  lookupId: string | null,
  summaryIndex: Map<string, AntigravitySummaryIndexRow> | null,
  isRecovery: boolean,
  yielder: ReturnType<typeof createBatchYielder>,
): Promise<AntigravityPendingCandidate[]> {
  const dir = antigravityConversationsDir(antigravityCliDirFor(args));
  const diskIds = new Set<string>();
  if (lookupId) {
    if (safeStat(path.join(dir, `${lookupId}.db`))?.isFile()) diskIds.add(lookupId);
  } else {
    for (const entry of safeReadDir(dir)) {
      if (!entry.isFile()) continue;
      const match = /^([\w-]+)\.db$/u.exec(entry.name);
      if (match) diskIds.add(match[1]!);
    }
  }
  const pending: AntigravityPendingCandidate[] = [];
  const seen = new Set<string>();

  if (summaryIndex) {
    const parentId = args.recovery?.parentSessionId ?? null;
    for (const [id, summary] of summaryIndex) {
      if (!diskIds.has(id)) continue;
      seen.add(id);
      if (!lookupId) {
        if (!isRecovery) {
          if (summary.parentConversationId || summary.nestingDepth > 0) continue;
          if (summary.stepCount <= 0) continue;
        } else if (parentId) {
          if (summary.parentConversationId && summary.parentConversationId !== parentId) continue;
        } else if (summary.parentConversationId || summary.nestingDepth > 0) {
          continue;
        }
        if (args.scopeRoots?.length && summary.workspaces.length > 0) {
          if (!summary.workspaces.some((workspace) => cwdIsInScope(workspace, args.scopeRoots))) continue;
        }
      }
      // Defer stat() until the candidate is actually visited: `conversation_summaries`
      // is already ordered by `last_modified_time DESC`, so all-scope stops after ~200 stats.
      pending.push({
        id,
        file: path.join(dir, `${id}.db`),
        sortTimeMs: summary.lastModifiedMs ?? 0,
        summary,
        statted: null,
      });
    }
  }

  // Fallback for conversations not yet present in `conversation_summaries.db` (or when absent).
  for (const id of diskIds) {
    if (seen.has(id)) continue;
    const y = yielder.maybeYield();
    if (y) await y;
    const statted = statConversationCandidate(id, path.join(dir, `${id}.db`), null);
    if (!statted) continue;
    pending.push({
      id,
      file: statted.file,
      sortTimeMs: statted.mtimeMs,
      summary: null,
      statted,
    });
  }
  return pending.sort((left, right) => right.sortTimeMs - left.sortTimeMs);
}

type CachedAntigravityLog = {
  meta: AntigravityConversationMeta;
  /** Populated on demand for conversations that pass the origin/scope filter. */
  window?: AntigravityMessageWindow;
  /** Read with `window`. */
  launch?: TerminalResumeLaunchConfig | null;
  /** Cached neutral summary computed from `window`, so repeat scans do zero regex work. */
  summary?: ReturnType<typeof summarizeNeutralRecords>;
  openingChildPrompt?: string | null;
};

const logCache = createFileRecordCache<CachedAntigravityLog>(4_000);

function readConversationLog(
  candidate: AntigravityCandidate,
  needWindow: boolean,
  needChildPrompt: boolean,
  logger: ExternalSessionDiscoveryArgs["logger"],
  scanStats: ExternalSessionDiscoveryArgs["scanStats"],
): CachedAntigravityLog | null {
  const hit = logCache.get(candidate.file, candidate.size, candidate.mtimeMs);
  if (
    hit
    && (!needWindow || hit.window !== undefined)
    && (!needChildPrompt || hit.openingChildPrompt !== undefined)
  ) {
    return hit;
  }
  const db = openExternalSessionDb(candidate.file, logger);
  if (!db) return null;
  if (scanStats) scanStats.filesRead += 1;
  try {
    db.exec("PRAGMA busy_timeout = 50");
    if (!hasTable(db, "steps")) return null;
    const meta = hit?.meta ?? readMetaFromDb(db);
    const entry: CachedAntigravityLog = hit ? { ...hit, meta } : { meta };
    // Avoid reading the message window if this log is already excluded by caller check,
    // except when the caller specifically asked for it in one open handle.
    if (needWindow && entry.window === undefined) {
      entry.window = readWindowFromDb(db);
      entry.launch = readLaunchFromDb(db);
    }
    if (needChildPrompt && entry.openingChildPrompt === undefined) {
      entry.openingChildPrompt = readOpeningChildPromptFromDb(db);
    }
    logCache.set(candidate.file, candidate.size, candidate.mtimeMs, entry);
    return entry;
  } catch {
    return null;
  } finally {
    closeExternalSessionDb(db);
  }
}

function buildAntigravityRecord(
  candidate: AntigravityCandidate,
  scopeRoots: readonly string[] | null | undefined,
  includeAdeOwned: boolean,
  logger: ExternalSessionDiscoveryArgs["logger"],
  scanStats: ExternalSessionDiscoveryArgs["scanStats"],
  overrideSubagent = false,
): ExternalSessionDiscoveryRecord | null {
  // Open once: read meta, and if it passes filters, read the message window from the same handle.
  const cached = logCache.get(candidate.file, candidate.size, candidate.mtimeMs);
  let log: CachedAntigravityLog | null = cached ?? null;
  if (!log) {
    const db = openExternalSessionDb(candidate.file, logger);
    if (!db) return null;
    if (scanStats) scanStats.filesRead += 1;
    try {
      db.exec("PRAGMA busy_timeout = 50");
      if (!hasTable(db, "steps")) return null;
      const meta = readMetaFromDb(db);
      log = { meta };
      const effectiveSubagent = overrideSubagent ? false : meta.isSubagent;
      const cwd = normalizeProviderCwd(meta.workspace ?? candidate.summary?.workspaces[0]);
      if (
        !effectiveSubagent
        && (includeAdeOwned || !startsWithAdeGuidance(meta.systemPrompt))
        && cwdIsInScope(cwd, scopeRoots)
      ) {
        log.window = readWindowFromDb(db);
        log.launch = readLaunchFromDb(db);
      }
      logCache.set(candidate.file, candidate.size, candidate.mtimeMs, log);
    } catch {
      return null;
    } finally {
      closeExternalSessionDb(db);
    }
  }

  const meta = log.meta;
  if (!overrideSubagent && meta.isSubagent) return null;
  if (!includeAdeOwned && startsWithAdeGuidance(meta.systemPrompt)) return null;
  const cwd = normalizeProviderCwd(meta.workspace ?? candidate.summary?.workspaces[0]);
  if (!cwdIsInScope(cwd, scopeRoots)) return null;

  if (log.window === undefined) {
    log = readConversationLog(candidate, true, false, logger, scanStats);
    if (!log?.window) return null;
  }

  const window = log.window;
  let summary = log.summary;
  if (!summary) {
    const toNeutral = (steps: typeof window.head) => compact(steps.map((step) => (step.kind === "user"
      ? neutralRecord("user", step.text, null)
      : neutralRecord("assistant", step.text, null))));
    const head = toNeutral(window.head);
    const complete = window.userMessageCount <= window.head.filter((step) => step.kind === "user").length;
    summary = summarizeNeutralRecords("antigravity", {
      head,
      tail: toNeutral(window.tail),
      all: complete ? head : null,
    });
    log.summary = summary;
  }
  if (!summary.hasPrompt) return null;

  return acpDiscoveryRecord({
    provider: "antigravity",
    id: candidate.id,
    cwd,
    title: candidate.summary?.title ?? null,
    preview: summary.preview,
    messages: summary.messages,
    createdAt: meta.createdAtMs,
    updatedAt: candidate.mtimeMs || candidate.summary?.lastModifiedMs || null,
    messageCount: window.userMessageCount,
    launch: log.launch ?? null,
    filePath: candidate.file,
    sourceMtimeMs: candidate.mtimeMs,
    sizeBytes: candidate.size,
  });
}

/** How many parents up a subagent's proof that DAEX started it may sit. */
const MAX_RECOVERY_ANCESTORS = 8;

async function recoverAntigravitySessions(
  args: ExternalSessionDiscoveryArgs,
  lookupId: string | null,
  limit: number,
  summaryIndex: Map<string, AntigravitySummaryIndexRow> | null,
): Promise<ExternalSessionDiscoveryRecord[]> {
  const parentId = args.recovery?.parentSessionId ?? null;
  const dir = antigravityConversationsDir(antigravityCliDirFor(args));
  const metaOf = (id: string): AntigravityConversationMeta | undefined => {
    const checked = safeLookupId(id);
    if (!checked) return undefined;
    const candidate = statConversationCandidate(checked, path.join(dir, `${checked}.db`), summaryIndex?.get(checked) ?? null);
    if (!candidate) return undefined;
    return readConversationLog(candidate, false, false, args.logger, args.scanStats)?.meta;
  };
  const daexStarted = (meta: AntigravityConversationMeta): boolean => {
    let current: AntigravityConversationMeta | undefined = meta;
    for (let depth = 0; current && depth <= MAX_RECOVERY_ANCESTORS; depth += 1) {
      if (startsWithAdeGuidance(current.systemPrompt)) return true;
      if (!current.parentConversationId) return false;
      current = metaOf(current.parentConversationId);
    }
    return false;
  };

  const yielder = createBatchYielder(args.scanStats);
  const pending = await listAntigravityPendingCandidates(args, lookupId, summaryIndex, true, yielder);
  const records: ExternalSessionDiscoveryRecord[] = [];
  try {
    for (const item of pending) {
      if (records.length >= limit) break;
      if (args.recovery?.isHeld?.(item.id)) continue;
      const y = yielder.maybeYield();
      if (y) await y;
      const candidate = item.statted ?? statConversationCandidate(item.id, item.file, item.summary);
      if (!candidate) continue;
      const log = readConversationLog(candidate, false, false, args.logger, args.scanStats);
      const meta = log?.meta;
      if (!meta || !cwdIsInScope(normalizeProviderCwd(meta.workspace ?? candidate.summary?.workspaces[0]), args.scopeRoots)) continue;
      if (!lookupId && (parentId ? meta.parentConversationId !== parentId : meta.isSubagent)) continue;
      if (meta.isSubagent && !meta.parentConversationId) continue;
      if (!daexStarted(meta)) continue;
      const built = buildAntigravityRecord(candidate, args.scopeRoots, true, args.logger, args.scanStats, true);
      const record = built ?? (meta.isSubagent ? antigravityChildRecord(candidate, meta, args.logger, args.scanStats) : null);
      if (record) records.push({ ...record, recoveryOrigin: { startedBy: "daex", parentSessionId: meta.parentConversationId } });
    }
  } finally {
    yielder.finish();
  }
  return records;
}

function antigravityChildRecord(
  candidate: AntigravityCandidate,
  meta: AntigravityConversationMeta,
  logger: ExternalSessionDiscoveryArgs["logger"],
  scanStats: ExternalSessionDiscoveryArgs["scanStats"],
): ExternalSessionDiscoveryRecord {
  const log = readConversationLog(candidate, false, true, logger, scanStats);
  const prompt = log?.openingChildPrompt ?? null;
  const summary = summarizeNeutralRecords("antigravity", {
    head: prompt ? compact([neutralRecord("user", prompt, null)]) : [],
    tail: [],
    all: null,
  });
  return acpDiscoveryRecord({
    provider: "antigravity",
    id: candidate.id,
    cwd: normalizeProviderCwd(meta.workspace ?? candidate.summary?.workspaces[0]),
    title: candidate.summary?.title ?? null,
    preview: summary.preview,
    messages: summary.messages,
    createdAt: meta.createdAtMs,
    updatedAt: candidate.mtimeMs || candidate.summary?.lastModifiedMs || null,
    messageCount: null,
    launch: null,
    filePath: candidate.file,
    sourceMtimeMs: candidate.mtimeMs,
    sizeBytes: candidate.size,
  });
}

/** Lists agy conversations from the CLI's own on-disk store. */
export async function discoverAntigravitySessions(
  args: ExternalSessionDiscoveryArgs = {},
): Promise<ExternalSessionDiscoveryRecord[]> {
  const lookupId = safeLookupId(args.sessionId);
  if (lookupId === false) return [];
  const limit = normalizeExternalSessionLimit(args.limit);
  const cliDir = antigravityCliDirFor(args);
  const yielder = createBatchYielder(args.scanStats);
  try {
    const summaryIndex = await readSummaryIndex(cliDir, lookupId, args.logger, args.scanStats, yielder);
    if (args.recovery) return await recoverAntigravitySessions(args, lookupId, limit, summaryIndex);
    const pending = await listAntigravityPendingCandidates(args, lookupId, summaryIndex, false, yielder);
    const includeAdeOwned = args.includeAdeOwned === true;
    const recordsById = new Map<string, ExternalSessionDiscoveryRecord>();
    for (const item of pending) {
      const y = yielder.maybeYield();
      if (y) await y;
      const candidate = item.statted ?? statConversationCandidate(item.id, item.file, item.summary);
      if (!candidate) continue;
      const record = buildAntigravityRecord(candidate, args.scopeRoots, includeAdeOwned, args.logger, args.scanStats);
      if (!record || recordsById.has(record.id)) continue;
      if (lookupId && record.id !== lookupId) continue;
      recordsById.set(record.id, record);
      if (!lookupId && recordsById.size >= limit) break;
    }
    return sortDiscoveryRecords(Array.from(recordsById.values()), limit);
  } finally {
    yielder.finish();
  }
}
