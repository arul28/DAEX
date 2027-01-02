import path from "node:path";
import { hasTable } from "../projects/readOnlySqlite";
import {
  antigravityConversationsDir,
  antigravityLaunchFromDb,
  antigravityMetaFromDb,
  antigravityWindowFromDb,
  antigravityWorkspacePath,
  type AntigravityConversationMeta,
  type AntigravityMessageWindow,
} from "../chat/acpHost/acpDialects/antigravitySessionLog";
import type { TerminalResumeLaunchConfig } from "../../../shared/types/sessions";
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
  recordWithFile,
  sortDiscoveryRecords,
  sqliteFileStamp,
  type ExternalSessionDiscoveryArgs,
  type ExternalSessionDiscoveryRecord,
} from "./discoveryUtils";
import {
  compact,
  neutralRecord,
  safeLookupId,
  startsWithAdeGuidance,
  summarizeNeutralRecords,
  type AcpRecordSummary,
} from "./discoverAcpShared";

/**
 * Antigravity's agy CLI keeps every conversation in
 * `~/.gemini/antigravity-cli/conversations/<conversationId>.db`, and indexes
 * them in `~/.gemini/antigravity-cli/conversation_summaries.db` (title,
 * workspace_uris, parent_conversation_id, step_count, last_modified_time).
 *
 * The index only leaves out other folders and subagents before their `.db`
 * files are opened; a conversation it does not list is read from its own file.
 * All SQLite opens go through `openExternalSessionDb` so WAL-mode files without
 * a non-empty `-wal` are opened immutable and never create empty
 * `-wal`/`-shm` sidecars.
 */
function antigravityCliDirFor(args: ExternalSessionDiscoveryArgs): string {
  return path.join(resolveHomeDir(args), ".gemini", "antigravity-cli");
}

function workspacePathFromUri(url: string): string | null {
  return normalizeProviderCwd(antigravityWorkspacePath(url));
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

type AntigravitySummaryIndexRow = {
  id: string;
  title: string | null;
  workspaces: string[];
  parentConversationId: string | null;
  nestingDepth: number;
  lastModifiedMs: number | null;
};

const summaryIndexCache = createFileRecordCache<Map<string, AntigravitySummaryIndexRow>>(8);

async function readSummaryIndex(
  cliDir: string,
  lookupId: string | null,
  logger: ExternalSessionDiscoveryArgs["logger"],
  scanStats: ExternalSessionDiscoveryArgs["scanStats"],
  yielder: ReturnType<typeof createBatchYielder>,
): Promise<Map<string, AntigravitySummaryIndexRow> | null> {
  const dbPath = path.join(cliDir, "conversation_summaries.db");
  const stamp = sqliteFileStamp(dbPath);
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
    const stmt = db.prepare(
      `SELECT conversation_id, title, last_modified_time, workspace_uris,
              parent_conversation_id, nesting_depth
         FROM conversation_summaries
        ${lookupId ? "WHERE conversation_id = ?" : ""}`,
    );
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

function statConversationCandidate(
  id: string,
  file: string,
  summary: AntigravitySummaryIndexRow | null,
): AntigravityCandidate | null {
  const stamp = sqliteFileStamp(file);
  return stamp && { id, file, ...stamp, summary };
}

/**
 * The conversations to read, newest first by their own files: the index can be
 * hours behind a conversation in use, and can count 0 steps for one that has some.
 */
async function listAntigravityCandidates(
  args: ExternalSessionDiscoveryArgs,
  lookupId: string | null,
  summaryIndex: Map<string, AntigravitySummaryIndexRow> | null,
  yielder: ReturnType<typeof createBatchYielder>,
): Promise<AntigravityCandidate[]> {
  const dir = antigravityConversationsDir(antigravityCliDirFor(args));
  const ids = lookupId
    ? [lookupId]
    : compact(safeReadDir(dir).map((entry) => (entry.isFile() ? /^([\w-]+)\.db$/u.exec(entry.name)?.[1] : null)));
  const parentId = args.recovery?.parentSessionId ?? null;
  const excluded = (summary: AntigravitySummaryIndexRow): boolean => {
    const isChild = Boolean(summary.parentConversationId) || summary.nestingDepth > 0;
    if (parentId ? summary.parentConversationId && summary.parentConversationId !== parentId : isChild) return true;
    return summary.workspaces.length > 0
      && !summary.workspaces.some((workspace) => cwdIsInScope(workspace, args.scopeRoots));
  };
  const candidates: AntigravityCandidate[] = [];
  for (const id of ids) {
    const summary = summaryIndex?.get(id) ?? null;
    if (!lookupId && summary && excluded(summary)) continue;
    const y = yielder.maybeYield();
    if (y) await y;
    const candidate = statConversationCandidate(id, path.join(dir, `${id}.db`), summary);
    if (candidate) candidates.push(candidate);
  }
  return candidates.sort((left, right) => right.mtimeMs - left.mtimeMs);
}

type CachedAntigravityLog = {
  meta: AntigravityConversationMeta;
  /** Read on demand, for a conversation that passes the caller's filter. */
  details?: {
    userMessageCount: number;
    summary: AcpRecordSummary;
    launch: TerminalResumeLaunchConfig | null;
  };
};

const logCache = createFileRecordCache<CachedAntigravityLog | "no_steps">(4_000);

type AntigravityReadArgs = Pick<ExternalSessionDiscoveryArgs, "logger" | "scanStats">;

/** Without a filter, read only ancestor metadata. Apply the caller's filter even to a cached message window. */
function readConversationLog(
  candidate: AntigravityCandidate,
  args: AntigravityReadArgs,
  accepts?: (meta: AntigravityConversationMeta) => boolean,
): CachedAntigravityLog | null {
  const stats = args.scanStats;
  const hit = logCache.get(candidate.file, candidate.size, candidate.mtimeMs);
  if (hit === "no_steps") return null;
  if (hit) {
    if (accepts && !accepts(hit.meta)) return null;
    if (!accepts || hit.details) return hit;
  }
  // A verified child can still be recovered from its opening message if the
  // subsequent detail read fails. Never cache a failed read as an empty log.
  let childFallback = hit?.meta.isSubagent ? hit : null;
  const db = openExternalSessionDb(candidate.file, args.logger);
  if (!db) {
    if (stats) stats.unreadable += 1;
    return childFallback;
  }
  if (stats) stats.filesRead += 1;
  try {
    db.exec("PRAGMA busy_timeout = 50");
    if (!hasTable(db, "steps")) {
      // Cache only a successful schema read. A database or WAL change invalidates it.
      logCache.set(candidate.file, candidate.size, candidate.mtimeMs, "no_steps");
      return null;
    }
    const meta = hit?.meta ?? antigravityMetaFromDb(db);
    const entry: CachedAntigravityLog = { meta };
    if (accepts) {
      if (!hit && !accepts(meta)) {
        logCache.set(candidate.file, candidate.size, candidate.mtimeMs, entry);
        return null;
      }
      if (meta.isSubagent) childFallback = entry;
      const window = antigravityWindowFromDb(db);
      entry.details = {
        userMessageCount: window.userMessageCount,
        summary: summarizeWindow(window),
        launch: antigravityLaunchFromDb(db),
      };
    }
    logCache.set(candidate.file, candidate.size, candidate.mtimeMs, entry);
    return entry;
  } catch {
    if (stats) stats.unreadable += 1;
    return childFallback;
  } finally {
    closeExternalSessionDb(db);
  }
}

function summarizeWindow(window: AntigravityMessageWindow): AcpRecordSummary {
  const toNeutral = (steps: typeof window.head) => compact(steps.map((step) => (
    neutralRecord(step.kind === "user" ? "user" : "assistant", step.text, null)
  )));
  const head = toNeutral(window.head);
  const complete = window.userMessageCount <= window.head.filter((step) => step.kind === "user").length;
  return summarizeNeutralRecords("antigravity", { head, tail: toNeutral(window.tail), all: complete ? head : null });
}

function conversationCwd(candidate: AntigravityCandidate, meta: AntigravityConversationMeta): string | null {
  return normalizeProviderCwd(meta.workspace ?? candidate.summary?.workspaces[0]);
}

function conversationRecord(
  candidate: AntigravityCandidate,
  meta: AntigravityConversationMeta,
  summary: AcpRecordSummary,
  messageCount: number | null,
  launch: TerminalResumeLaunchConfig | null,
): ExternalSessionDiscoveryRecord {
  return recordWithFile({
    provider: "antigravity",
    id: candidate.id,
    cwd: conversationCwd(candidate, meta),
    title: candidate.summary?.title ?? null,
    preview: summary.preview,
    messages: summary.messages,
    createdAt: meta.createdAtMs,
    updatedAt: candidate.mtimeMs || candidate.summary?.lastModifiedMs || null,
    messageCount,
    launch,
    filePath: candidate.file,
    sourceMtimeMs: candidate.mtimeMs,
    sizeBytes: candidate.size,
  });
}

/** Build a row from an accepted log without reopening the conversation database. */
function buildAntigravityRecord(
  candidate: AntigravityCandidate,
  log: CachedAntigravityLog,
): ExternalSessionDiscoveryRecord | null {
  if (!log.details || log.details.summary.messageCount === 0) return null;
  const { summary, userMessageCount, launch } = log.details;
  return conversationRecord(candidate, log.meta, summary, userMessageCount, launch);
}

/** A subagent's conversation holds no prompt of its own: its parent's opening message stands for one. */
function antigravityChildRecord(
  candidate: AntigravityCandidate,
  meta: AntigravityConversationMeta,
): ExternalSessionDiscoveryRecord {
  const head = compact([neutralRecord("user", meta.openingMessage, null)]);
  return conversationRecord(candidate, meta, summarizeNeutralRecords("antigravity", { head, tail: [], all: null }), null, null);
}

/** How many parents up a subagent's proof that DAEX started it may sit. */
const MAX_RECOVERY_ANCESTORS = 8;

async function recoverAntigravitySessions(
  args: ExternalSessionDiscoveryArgs,
  lookupId: string | null,
  limit: number,
  summaryIndex: Map<string, AntigravitySummaryIndexRow> | null,
  yielder: ReturnType<typeof createBatchYielder>,
): Promise<ExternalSessionDiscoveryRecord[]> {
  const parentId = args.recovery?.parentSessionId ?? null;
  const dir = antigravityConversationsDir(antigravityCliDirFor(args));
  const metaOf = (id: string): AntigravityConversationMeta | undefined => {
    const checked = safeLookupId(id);
    if (!checked) return undefined;
    const candidate = statConversationCandidate(checked, path.join(dir, `${checked}.db`), summaryIndex?.get(checked) ?? null);
    if (!candidate) return undefined;
    return readConversationLog(candidate, args)?.meta;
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

  const records: ExternalSessionDiscoveryRecord[] = [];
  for (const candidate of await listAntigravityCandidates(args, lookupId, summaryIndex, yielder)) {
    if (records.length >= limit) break;
    if (args.recovery?.isHeld?.(candidate.id)) continue;
    const y = yielder.maybeYield();
    if (y) await y;
    const log = readConversationLog(candidate, args, (meta) => {
      if (!cwdIsInScope(conversationCwd(candidate, meta), args.scopeRoots)) return false;
      if (!lookupId && (parentId ? meta.parentConversationId !== parentId : meta.isSubagent)) return false;
      if (meta.isSubagent && !meta.parentConversationId) return false;
      return daexStarted(meta);
    });
    if (!log) continue;
    const { meta } = log;
    const record = buildAntigravityRecord(candidate, log)
      ?? (meta.isSubagent ? antigravityChildRecord(candidate, meta) : null);
    if (record) records.push({ ...record, recoveryOrigin: { startedBy: "daex", parentSessionId: meta.parentConversationId } });
  }
  return records;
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
    if (args.recovery) return await recoverAntigravitySessions(args, lookupId, limit, summaryIndex, yielder);
    const records: ExternalSessionDiscoveryRecord[] = [];
    for (const candidate of await listAntigravityCandidates(args, lookupId, summaryIndex, yielder)) {
      if (records.length >= limit) break;
      const y = yielder.maybeYield();
      if (y) await y;
      const log = readConversationLog(candidate, args, (meta) => (
        !meta.isSubagent
        && (args.includeAdeOwned === true || !startsWithAdeGuidance(meta.systemPrompt))
        && cwdIsInScope(conversationCwd(candidate, meta), args.scopeRoots)
      ));
      if (!log) continue;
      const record = buildAntigravityRecord(candidate, log);
      if (record) records.push(record);
    }
    return sortDiscoveryRecords(records, limit);
  } finally {
    yielder.finish();
  }
}
