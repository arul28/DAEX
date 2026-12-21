import path from "node:path";
import {
  antigravityConversationsDir,
  readAntigravityConversationMeta,
  readAntigravityMessageWindow,
  readAntigravitySteps,
  type AntigravityConversationMeta,
  type AntigravityMessageWindow,
} from "../chat/acpHost/acpDialects/antigravitySessionLog";
import {
  EXTERNAL_SESSION_READ_BUDGET_MULTIPLIER,
  cwdIsInScope,
  normalizeExternalSessionLimit,
  normalizeProviderCwd,
  resolveHomeDir,
  safeReadDir,
  safeStat,
  type ExternalSessionDiscoveryArgs,
  type ExternalSessionDiscoveryRecord,
} from "./discoveryUtils";
import {
  acpDiscoveryRecord,
  collectNewestSessions,
  compact,
  neutralRecord,
  safeLookupId,
  startsWithAdeGuidance,
  summarizeNeutralRecords,
} from "./discoverAcpShared";

/**
 * Antigravity's agy CLI (verified 1.5.6) keeps every conversation, from its
 * TUI or from an ACP client, in one SQLite file:
 * `~/.gemini/antigravity-cli/conversations/<conversationId>.db`, with its
 * write-ahead log beside it while agy has it open. `antigravitySessionLog.ts`
 * reads the format.
 *
 * Left out: a subagent's conversation (it opens with its parent's message),
 * and a conversation ADE's own chat opened (its system prompt is ADE's
 * guidance). A live ADE chat is also matched by its session id. A `recovery`
 * finds exactly those instead (`recoverAntigravitySessions`).
 */
function antigravityCliDirFor(args: ExternalSessionDiscoveryArgs): string {
  return path.join(resolveHomeDir(args), ".gemini", "antigravity-cli");
}

type AntigravityCandidate = {
  id: string;
  file: string;
  mtimeMs: number;
  size: number;
};

function listAntigravityCandidates(args: ExternalSessionDiscoveryArgs, lookupId: string | null): AntigravityCandidate[] {
  const dir = antigravityConversationsDir(antigravityCliDirFor(args));
  const names = lookupId ? [`${lookupId}.db`] : safeReadDir(dir).filter((entry) => entry.isFile()).map((entry) => entry.name);
  const candidates: AntigravityCandidate[] = [];
  for (const name of names) {
    const match = /^([\w-]+)\.db$/u.exec(name);
    if (!match) continue;
    const file = path.join(dir, name);
    const stat = safeStat(file);
    if (!stat?.isFile()) continue;
    // While agy has a conversation open, its newest steps are in the WAL.
    const wal = safeStat(`${file}-wal`);
    candidates.push({
      id: match[1]!,
      file,
      mtimeMs: Math.floor(Math.max(stat.mtimeMs, wal?.mtimeMs ?? 0)),
      size: stat.size + (wal?.size ?? 0),
    });
  }
  return candidates;
}

/**
 * What a log said, kept while its file (and WAL) keeps its mtime and size.
 * Every list open used to open each log twice: 200 logs cost 250 ms warm on
 * an M3 Pro, all on the event loop. The window is read only for a log that
 * gets that far, then kept too. A failed read (a locked log) is never kept:
 * the next list reads it again.
 */
type CachedLog = {
  mtimeMs: number;
  size: number;
  meta: AntigravityConversationMeta | undefined;
  window?: AntigravityMessageWindow | undefined;
  /** The last record built from this log, for the scope it was built for. */
  record?: { scope: string; value: ExternalSessionDiscoveryRecord | null };
};
const logCache = new Map<string, CachedLog>();
const LOG_CACHE_MAX = 4_000;

function cachedLog(candidate: AntigravityCandidate): CachedLog {
  const hit = logCache.get(candidate.file);
  if (hit && hit.mtimeMs === candidate.mtimeMs && hit.size === candidate.size) return hit;
  const entry: CachedLog = { mtimeMs: candidate.mtimeMs, size: candidate.size, meta: readAntigravityConversationMeta(candidate.file) };
  logCache.delete(candidate.file);
  if (!entry.meta) return entry;
  logCache.set(candidate.file, entry);
  if (logCache.size > LOG_CACHE_MAX) logCache.delete(logCache.keys().next().value!);
  return entry;
}

function isCached(candidate: AntigravityCandidate): boolean {
  const hit = logCache.get(candidate.file);
  return Boolean(hit && hit.mtimeMs === candidate.mtimeMs && hit.size === candidate.size);
}

/** Reads not yet cached before the event loop gets a turn. */
const READS_PER_YIELD = 10;

function antigravityRecordFromCandidate(
  candidate: AntigravityCandidate,
  scopeRoots: readonly string[] | null | undefined,
  includeAdeOwned: boolean,
): ExternalSessionDiscoveryRecord | null {
  const log = cachedLog(candidate);
  const scope = `${includeAdeOwned ? 1 : 0}\u0000${(scopeRoots ?? []).join("\u0000")}`;
  if (log.record?.scope === scope) return log.record.value;
  const value = buildAntigravityRecord(candidate, log, scopeRoots, includeAdeOwned);
  // A record missing only because the window read failed is built again next time.
  if (value || log.window !== undefined || !log.meta || log.meta.isSubagent) log.record = { scope, value };
  return value;
}

function buildAntigravityRecord(
  candidate: AntigravityCandidate,
  log: CachedLog,
  scopeRoots: readonly string[] | null | undefined,
  includeAdeOwned: boolean,
): ExternalSessionDiscoveryRecord | null {
  const meta = log.meta;
  if (!meta || meta.isSubagent) return null;
  if (!includeAdeOwned && startsWithAdeGuidance(meta.systemPrompt)) return null;
  const cwd = normalizeProviderCwd(meta.workspace);
  if (!cwdIsInScope(cwd, scopeRoots)) return null;

  log.window ??= readAntigravityMessageWindow(candidate.file);
  const window = log.window;
  if (!window) return null;
  const toNeutral = (steps: typeof window.head) => compact(steps.map((step) => (step.kind === "user"
    ? neutralRecord("user", step.text, null)
    : neutralRecord("assistant", step.text, null))));
  const head = toNeutral(window.head);
  // The whole conversation fit in the window: every count below is exact.
  const complete = window.userMessageCount <= window.head.filter((step) => step.kind === "user").length;
  const summary = summarizeNeutralRecords("antigravity", {
    head,
    tail: toNeutral(window.tail),
    all: complete ? head : null,
  });
  if (!summary.hasPrompt) return null;

  return acpDiscoveryRecord({
    provider: "antigravity",
    id: candidate.id,
    cwd,
    title: null,
    preview: summary.preview,
    messages: summary.messages,
    createdAt: meta.createdAtMs,
    updatedAt: candidate.mtimeMs || null,
    messageCount: window.userMessageCount,
    launch: null,
    filePath: candidate.file,
    sourceMtimeMs: candidate.mtimeMs,
    sizeBytes: candidate.size,
  });
}

/** How many parents up a subagent's proof that DAEX started it may sit. */
const MAX_RECOVERY_ANCESTORS = 8;

/**
 * The conversations DAEX's own chats ran, for a recovery. A chat's
 * conversation carries DAEX's guidance as its system prompt. A subagent's
 * carries none, so its chain of parents must lead to one that does; each link
 * is what agy recorded, and each parent's log must still be here.
 */
async function recoverAntigravitySessions(
  args: ExternalSessionDiscoveryArgs,
  lookupId: string | null,
  limit: number,
): Promise<ExternalSessionDiscoveryRecord[]> {
  const parentId = args.recovery?.parentSessionId ?? null;
  const metaOf = (id: string): AntigravityConversationMeta | undefined => {
    const checked = safeLookupId(id);
    const [candidate] = checked ? listAntigravityCandidates(args, checked) : [];
    return candidate ? cachedLog(candidate).meta : undefined;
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
  let reads = 0;
  const candidates = listAntigravityCandidates(args, lookupId).sort((left, right) => right.mtimeMs - left.mtimeMs);
  for (const candidate of candidates) {
    if (records.length >= limit) break;
    if (args.recovery?.isHeld?.(candidate.id)) continue;
    if (!isCached(candidate) && ++reads % READS_PER_YIELD === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    const log = cachedLog(candidate);
    const meta = log.meta;
    if (!meta || !cwdIsInScope(normalizeProviderCwd(meta.workspace), args.scopeRoots)) continue;
    if (!lookupId && (parentId ? meta.parentConversationId !== parentId : meta.isSubagent)) continue;
    // A subagent with no recorded parent cannot be linked to one.
    if (meta.isSubagent && !meta.parentConversationId) continue;
    if (!daexStarted(meta)) continue;
    // The normal builder reads the window; a subagent's log can hold no user message at all.
    const topLevelView: CachedLog = { ...log, meta: { ...meta, isSubagent: false } };
    const built = buildAntigravityRecord(candidate, topLevelView, args.scopeRoots, true);
    log.window ??= topLevelView.window;
    const record = built ?? (meta.isSubagent ? antigravityChildRecord(candidate, meta) : null);
    if (record) records.push({ ...record, recoveryOrigin: { startedBy: "daex", parentSessionId: meta.parentConversationId } });
  }
  return records;
}

/** A subagent's log that opens with its parent's message, which is its prompt. */
function antigravityChildRecord(
  candidate: AntigravityCandidate,
  meta: AntigravityConversationMeta,
): ExternalSessionDiscoveryRecord {
  const opening = readAntigravitySteps(candidate.file, -1, 1)?.[0];
  const prompt = opening?.kind === "message" ? opening.content || opening.title : null;
  const summary = summarizeNeutralRecords("antigravity", {
    head: prompt ? compact([neutralRecord("user", prompt, null)]) : [],
    tail: [],
    all: null,
  });
  return acpDiscoveryRecord({
    provider: "antigravity",
    id: candidate.id,
    cwd: normalizeProviderCwd(meta.workspace),
    title: null,
    preview: summary.preview,
    messages: summary.messages,
    createdAt: meta.createdAtMs,
    updatedAt: candidate.mtimeMs || null,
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
  if (args.recovery) return recoverAntigravitySessions(args, lookupId, limit);
  const candidates = listAntigravityCandidates(args, lookupId);
  const read = (candidate: AntigravityCandidate) => antigravityRecordFromCandidate(candidate, args.scopeRoots, args.includeAdeOwned === true);
  if (!lookupId) {
    // Fill the cache newest first, the way the collection below reads, and
    // give the event loop a turn between batches of real reads.
    const ordered = candidates.slice().sort((left, right) => right.mtimeMs - left.mtimeMs);
    const readCap = Math.max(limit * EXTERNAL_SESSION_READ_BUDGET_MULTIPLIER, 200);
    let found = 0;
    let reads = 0;
    for (const candidate of ordered.slice(0, readCap)) {
      if (!isCached(candidate) && ++reads % READS_PER_YIELD === 0) await new Promise<void>((resolve) => setImmediate(resolve));
      if (read(candidate) && ++found >= limit) break;
    }
  }
  return collectNewestSessions({ candidates, limit, lookupId, read });
}
