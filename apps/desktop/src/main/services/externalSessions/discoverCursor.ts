import { createHash } from "node:crypto";
import path from "node:path";
import { cursorProjectSlug } from "../../../shared/cursorProjectSlug";
import {
  asEpochMs,
  asRecord,
  asString,
  cleanExternalSessionUserText,
  cleanSessionTitle,
  closeExternalSessionDb,
  countExternalSessionUserMessages,
  createBatchYielder,
  createFileRecordCache,
  createSlugDirCache,
  cursorSlugCwdCandidates,
  cwdCandidatesIncludeScope,
  cwdIsInScope,
  extractText,
  firstUserTextFromRecords,
  isAdeContinuityPrompt,
  moreCompleteFileCandidate,
  normalizeExternalSessionLimit,
  normalizeProviderCwd,
  openExternalSessionDb,
  readBoundedJsonlFile,
  readFilePrefix,
  recordWithFile,
  resolveCursorCwdFromSlug,
  resolveHomeDir,
  safeParseJson,
  safeReadDir,
  safeStat,
  slugMatchesScopeRoots,
  sortDiscoveryRecords,
  type ExternalSessionDiscoveryArgs,
  type ExternalSessionDiscoveryRecord,
  type SlugDirCache,
} from "./discoveryUtils";

/**
 * Cursor hands this id to unrelated runs, so its artifacts belong to no single
 * conversation. Grouping them would fuse strangers into one session.
 */
const CURSOR_BLOCKED_SESSION_IDS = new Set(["00000000-0000-4000-8000-000000000000"]);
const CURSOR_HEAD_BYTES = 64 * 1024;
const CURSOR_TAIL_BYTES = 64 * 1024;

function isCursorConversationId(id: string): boolean {
  return id.length > 0 && !id.startsWith("agent-") && !CURSOR_BLOCKED_SESSION_IDS.has(id);
}

function cursorProjectSlugForCwd(cwd: string): string {
  return cursorProjectSlug(cwd);
}

function cursorWorkspaceHash(cwd: string): string {
  return createHash("md5").update(cwd).digest("hex");
}

function trustedCursorWorkspacePath(projectDir: string): string | null {
  const text = readFilePrefix(path.join(projectDir, ".workspace-trusted"), 64 * 1024);
  const record = text ? asRecord(safeParseJson(text)) : null;
  return asString(record?.workspacePath);
}

type CursorScope = "in" | "unknown" | "out";

function widerCursorScope(left: CursorScope, right: CursorScope): CursorScope {
  if (left === "in" || right === "in") return "in";
  if (left === "unknown" || right === "unknown") return "unknown";
  return "out";
}

function cursorScopeForCwd(
  cwd: string | null,
  scopeRoots: readonly string[] | null | undefined,
): CursorScope {
  if (cwdIsInScope(cwd, scopeRoots)) return "in";
  return cwd ? "out" : "unknown";
}

type CursorChatMeta = {
  cwd: string | null;
  title: string | null;
  createdAt: number | null;
};

function readCursorChatMeta(sessionDir: string): CursorChatMeta | null {
  const text = readFilePrefix(path.join(sessionDir, "meta.json"), 64 * 1024);
  const record = text ? asRecord(safeParseJson(text)) : null;
  if (!record) return null;
  return {
    cwd: normalizeProviderCwd(asString(record.cwd)),
    title: cleanSessionTitle(asString(record.title)),
    createdAt: asEpochMs(record.createdAtMs),
  };
}

export function cursorCliChatIdsCreatedBetween(args: {
  cwd: string;
  startMs: number;
  endMs: number;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): string[] {
  const homeDir = resolveHomeDir({ homeDir: args.homeDir, env: args.env });
  const bucket = path.join(homeDir, ".cursor", "chats", cursorWorkspaceHash(args.cwd));
  const wantedCwd = normalizeProviderCwd(args.cwd);
  const ids: string[] = [];
  for (const entry of safeReadDir(bucket)) {
    if (!entry.isDirectory() || !isCursorConversationId(entry.name)) continue;
    const text = readFilePrefix(path.join(bucket, entry.name, "meta.json"), 64 * 1024);
    const record = text ? asRecord(safeParseJson(text)) : null;
    if (!record || record.hasConversation === false) continue;
    const createdAt = asEpochMs(record.createdAtMs);
    if (createdAt == null || createdAt < args.startMs || createdAt > args.endMs) continue;
    const recordedCwd = normalizeProviderCwd(asString(record.cwd));
    if (recordedCwd && wantedCwd && recordedCwd.toLowerCase() !== wantedCwd.toLowerCase()) continue;
    ids.push(entry.name);
  }
  return ids;
}

function cursorStoreMtime(sessionDir: string, storeStat: { mtimeMs: number }): number {
  const storePath = path.join(sessionDir, "store.db");
  const walStat = safeStat(`${storePath}-wal`);
  const walMtime = walStat?.isFile() && walStat.size > 0 ? walStat.mtimeMs : 0;
  return Math.max(
    storeStat.mtimeMs,
    walMtime,
    safeStat(path.join(sessionDir, "meta.json"))?.mtimeMs ?? 0,
  );
}

/** Bounds for reading prompts out of a store with no transcript beside it. */
const CURSOR_STORE_PROMPT_SCAN_MESSAGES = 1000;
const CURSOR_STORE_PROMPT_MAX_BLOB_BYTES = 256 * 1024;

export type CursorStorePrompts = {
  firstUserText: string | null;
  userCount: number | null;
  adeOrigin: boolean;
};

function blobText(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8");
  return null;
}

export function isCursorEnvironmentMessage(raw: string): boolean {
  return /^<user_info>/u.test(raw.trim());
}

export function readCursorStorePrompts(
  storePath: string,
  logger: ExternalSessionDiscoveryArgs["logger"],
): CursorStorePrompts | null {
  const conversation = openCursorStoreConversation(storePath, logger);
  if (!conversation) return null;
  try {
    return extractPromptsFromConversation(conversation);
  } catch {
    return null;
  } finally {
    conversation.close();
  }
}

function extractPromptsFromConversation(conversation: CursorStoreConversation): CursorStorePrompts {
  let firstUserText: string | null = null;
  let userCount = 0;
  let adeOrigin = false;
  let skippedAny = false;
  for (const id of conversation.messageIds.slice(0, CURSOR_STORE_PROMPT_SCAN_MESSAGES)) {
    const size = conversation.messageSize(id);
    if (size === null || size > CURSOR_STORE_PROMPT_MAX_BLOB_BYTES) {
      skippedAny = true;
      continue;
    }
    const record = conversation.readMessage(id);
    if (asString(record?.role) !== "user") continue;
    const raw = extractText(record?.content);
    if (!raw) continue;
    const cleaned = cleanExternalSessionUserText(raw);
    if (isAdeContinuityPrompt(cleaned)) adeOrigin = true;
    if (!cleaned || isCursorEnvironmentMessage(raw)) continue;
    userCount += 1;
    firstUserText ??= cleaned;
  }
  const scanWasPartial = skippedAny || conversation.messageIds.length > CURSOR_STORE_PROMPT_SCAN_MESSAGES;
  return { firstUserText, userCount: userCount === 0 && scanWasPartial ? null : userCount, adeOrigin };
}

function protobufFields(bytes: Uint8Array): Array<[number, Uint8Array | number]> | null {
  const fields: Array<[number, Uint8Array | number]> = [];
  let offset = 0;
  const varint = (): number | null => {
    let value = 0;
    let scale = 1;
    for (let i = 0; i < 10 && offset < bytes.length; i += 1) {
      const byte = bytes[offset++]!;
      value += (byte & 0x7f) * scale;
      if (!(byte & 0x80)) return value;
      scale *= 128;
    }
    return null;
  };
  while (offset < bytes.length) {
    const tag = varint();
    if (tag === null) return null;
    const field = Math.floor(tag / 8);
    switch (tag % 8) {
      case 0: {
        const value = varint();
        if (value === null) return null;
        fields.push([field, value]);
        break;
      }
      case 1:
        offset += 8;
        break;
      case 2: {
        const length = varint();
        if (length === null || offset + length > bytes.length) return null;
        fields.push([field, bytes.subarray(offset, offset + length)]);
        offset += length;
        break;
      }
      case 5:
        offset += 4;
        break;
      default:
        return null;
    }
  }
  return offset === bytes.length ? fields : null;
}

function protobufBlobRefs(fields: Array<[number, Uint8Array | number]>, field: number): string[] {
  const refs: string[] = [];
  for (const [number, value] of fields) {
    if (number === field && value instanceof Uint8Array && value.length === 32) {
      refs.push(Buffer.from(value).toString("hex"));
    }
  }
  return refs;
}

export const CURSOR_STORE_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;

export type CursorStoreConversation = {
  messageIds: string[];
  summaryIndex: number | null;
  summaryId: string | null;
  messageSize: (id: string) => number | null;
  readMessage: (id: string) => Record<string, unknown> | null;
  close: () => void;
};

function decodeCursorMetaJson(encoded: string): Record<string, unknown> | null {
  if (!encoded) return null;
  const json = /^[0-9a-f]+$/iu.test(encoded) && encoded.length % 2 === 0
    ? Buffer.from(encoded, "hex").toString("utf8")
    : encoded;
  return asRecord(safeParseJson(json));
}

function buildConversationFromDb(
  db: NonNullable<ReturnType<typeof openExternalSessionDb>>,
  rootId: string,
): CursorStoreConversation | null {
  const selectData = db.prepare("SELECT data FROM blobs WHERE id = ?");
  const selectSize = db.prepare("SELECT length(data) AS size FROM blobs WHERE id = ?");
  const readProtobuf = (id: string) => {
    const row = selectData.get(id) as { data?: unknown } | undefined;
    return row?.data instanceof Uint8Array ? protobufFields(row.data) : null;
  };
  const root = readProtobuf(rootId);
  const rootIds = root ? protobufBlobRefs(root, 1) : [];
  if (!root || rootIds.length === 0) return null;
  let messageIds = rootIds;
  let summaryIndex: number | null = null;
  let summaryId: string | null = null;
  const summaryRef = protobufBlobRefs(root, 13)[0] ?? null;
  const summary = summaryRef ? readProtobuf(summaryRef) : null;
  if (summary) {
    const replaced = protobufBlobRefs(summary, 1);
    const summaryMessage = protobufBlobRefs(summary, 4)[0] ?? null;
    const resumeAt = summaryMessage ? rootIds.indexOf(summaryMessage) : -1;
    if (replaced.length > 0 && resumeAt >= 0) {
      messageIds = [...replaced, ...rootIds.slice(resumeAt + 1)];
      summaryIndex = replaced.length;
      summaryId = summaryRef;
    }
  }
  return {
    messageIds,
    summaryIndex,
    summaryId,
    messageSize: (id) => {
      const row = selectSize.get(id) as { size?: unknown } | undefined;
      return typeof row?.size === "number" ? row.size : null;
    },
    readMessage: (id) => {
      const row = selectData.get(id) as { data?: unknown } | undefined;
      const text = blobText(row?.data);
      if (!text || !text.trimStart().startsWith("{")) return null;
      return asRecord(safeParseJson(text));
    },
    close: () => closeExternalSessionDb(db),
  };
}

export function openCursorStoreConversation(
  storePath: string,
  logger: ExternalSessionDiscoveryArgs["logger"],
): CursorStoreConversation | null {
  const db = openExternalSessionDb(storePath, logger);
  if (!db) return null;
  try {
    const metaRow = db.prepare("SELECT value FROM meta WHERE key = '0'").get() as { value?: unknown } | undefined;
    const encoded = typeof metaRow?.value === "string" ? metaRow.value.trim() : "";
    const rootId = asString(decodeCursorMetaJson(encoded)?.latestRootBlobId);
    if (!rootId) {
      closeExternalSessionDb(db);
      return null;
    }
    const conversation = buildConversationFromDb(db, rootId);
    if (!conversation) {
      closeExternalSessionDb(db);
      return null;
    }
    return conversation;
  } catch {
    closeExternalSessionDb(db);
    return null;
  }
}

type CachedCursorStore = {
  meta: { title: string | null; createdAt: number | null } | null;
  prompts?: CursorStorePrompts | null;
};

type CachedCursorTranscript = {
  cwd: string | null;
  preview: string | null;
  createdAt: number | null;
  messageCount: number | null;
};

const cursorStoreCache = createFileRecordCache<CachedCursorStore>(2_000);
const cursorTranscriptCache = createFileRecordCache<CachedCursorTranscript>(4_000);

function readCursorStoreCached(
  artifact: CursorArtifact,
  needPrompts: boolean,
  logger: ExternalSessionDiscoveryArgs["logger"],
  scanStats: ExternalSessionDiscoveryArgs["scanStats"],
): CachedCursorStore {
  const hit = cursorStoreCache.get(artifact.filePath, artifact.size, artifact.mtimeMs);
  if (hit && (!needPrompts || hit.prompts !== undefined)) return hit;

  const db = openExternalSessionDb(artifact.filePath, logger);
  if (!db) return { meta: null, ...(needPrompts ? { prompts: null } : {}) };
  if (scanStats) scanStats.filesRead += 1;
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = '0'").get() as { value?: unknown } | undefined;
    const encoded = typeof row?.value === "string" ? row.value.trim() : "";
    const record = decodeCursorMetaJson(encoded);
    const agentId = asString(record?.agentId);
    const meta = agentId && isCursorConversationId(agentId)
      ? { title: cleanSessionTitle(asString(record?.name)), createdAt: asEpochMs(record?.createdAt) }
      : null;
    let prompts: CursorStorePrompts | null | undefined = hit?.prompts;
    if (needPrompts && prompts === undefined) {
      const rootId = asString(record?.latestRootBlobId);
      const conv = rootId ? buildConversationFromDb(db, rootId) : null;
      prompts = conv ? extractPromptsFromConversation(conv) : null;
    }
    const entry: CachedCursorStore = { meta, ...(prompts !== undefined ? { prompts } : {}) };
    cursorStoreCache.set(artifact.filePath, artifact.size, artifact.mtimeMs, entry);
    return entry;
  } catch {
    const entry: CachedCursorStore = { meta: hit?.meta ?? null, ...(needPrompts ? { prompts: null } : {}) };
    cursorStoreCache.set(artifact.filePath, artifact.size, artifact.mtimeMs, entry);
    return entry;
  } finally {
    closeExternalSessionDb(db);
  }
}

function readCursorTranscriptCached(
  artifact: CursorArtifact,
  scanStats: ExternalSessionDiscoveryArgs["scanStats"],
): CachedCursorTranscript {
  const hit = cursorTranscriptCache.get(artifact.filePath, artifact.size, artifact.mtimeMs);
  if (hit) return hit;

  if (scanStats) scanStats.filesRead += 1;
  const bounded = readBoundedJsonlFile(artifact.filePath, artifact.size, CURSOR_HEAD_BYTES, CURSOR_TAIL_BYTES);
  const head = bounded?.head ?? [];
  const first = asRecord(head[0]);
  const entry: CachedCursorTranscript = {
    cwd: cursorCwdFromRecords(head),
    preview: head.length ? firstUserTextFromRecords(head) : null,
    createdAt: asEpochMs(first?.timestamp) ?? asEpochMs(asRecord(first?.message)?.timestamp),
    messageCount: bounded?.all ? countExternalSessionUserMessages(bounded.all, "cursor") : null,
  };
  cursorTranscriptCache.set(artifact.filePath, artifact.size, artifact.mtimeMs, entry);
  return entry;
}

type CursorArtifact = {
  filePath: string;
  mtimeMs: number;
  size: number;
  cwd: string | null;
  meta: CursorChatMeta | null;
};

type CursorSessionGroup = {
  id: string;
  store: CursorArtifact | null;
  transcript: CursorArtifact | null;
  scope: CursorScope;
  mtimeMs: number;
};

function moreCompleteCursorArtifact(
  current: CursorArtifact | null,
  next: CursorArtifact,
): CursorArtifact {
  return current ? moreCompleteFileCandidate(current, next) : next;
}

function upsertCursorGroup(
  groups: Map<string, CursorSessionGroup>,
  id: string,
  kind: "store" | "transcript",
  artifact: CursorArtifact,
  scope: CursorScope,
): void {
  const existing = groups.get(id);
  const group: CursorSessionGroup = existing ?? {
    id,
    store: null,
    transcript: null,
    scope: "out",
    mtimeMs: 0,
  };
  if (kind === "store") {
    group.store = moreCompleteCursorArtifact(group.store, artifact);
  } else {
    group.transcript = moreCompleteCursorArtifact(group.transcript, artifact);
  }
  group.scope = widerCursorScope(group.scope, scope);
  group.mtimeMs = Math.max(group.mtimeMs, artifact.mtimeMs);
  groups.set(id, group);
}

/**
 * Maps chat bucket hashes back to their cwd. Avoids de-slugging every project
 * folder when `chatsDir` has no buckets (or every bucket is already named by
 * `scopeRoots` or `.workspace-trusted`).
 */
async function cursorWorkspaceByHash(
  bucketHashes: ReadonlySet<string>,
  scopeRoots: readonly string[] | null | undefined,
  resolveSlugCwd: (slug: string) => string | null,
  trustedCwdBySlug: Map<string, string | null>,
  yielder: ReturnType<typeof createBatchYielder>,
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  for (const scopeRoot of scopeRoots ?? []) {
    const cwd = path.resolve(scopeRoot);
    result.set(cursorWorkspaceHash(cwd), cwd);
  }
  if (!bucketHashes.size) return result;
  const unresolved = (): boolean => {
    for (const hash of bucketHashes) {
      if (!result.has(hash)) return true;
    }
    return false;
  };
  if (!unresolved()) return result;
  for (const [slug, trusted] of trustedCwdBySlug) {
    const y = yielder.maybeYield();
    if (y) await y;
    if (trusted) result.set(cursorWorkspaceHash(trusted), trusted);
    else if (unresolved()) {
      const resolved = resolveSlugCwd(slug);
      if (resolved) result.set(cursorWorkspaceHash(resolved), resolved);
    }
  }
  return result;
}

async function collectCursorStores(
  chatsDir: string,
  workspaceByHash: Map<string, string>,
  lookupId: string | null,
  args: ExternalSessionDiscoveryArgs,
  groups: Map<string, CursorSessionGroup>,
  yielder: ReturnType<typeof createBatchYielder>,
): Promise<void> {
  for (const workspaceEntry of safeReadDir(chatsDir)) {
    if (!workspaceEntry.isDirectory()) continue;
    const y = yielder.maybeYield();
    if (y) await y;
    const hashedCwd = workspaceByHash.get(workspaceEntry.name) ?? null;
    if (hashedCwd && !cwdIsInScope(hashedCwd, args.scopeRoots)) continue;
    const workspaceDir = path.join(chatsDir, workspaceEntry.name);
    const ids = lookupId
      ? [lookupId]
      : safeReadDir(workspaceDir).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    for (const id of ids) {
      if (!isCursorConversationId(id)) continue;
      const sessionDir = path.join(workspaceDir, id);
      const storePath = path.join(sessionDir, "store.db");
      const stat = safeStat(storePath);
      if (!stat?.isFile()) continue;
      const meta = readCursorChatMeta(sessionDir);
      const cwd = meta?.cwd ?? hashedCwd;
      upsertCursorGroup(groups, id, "store", {
        filePath: storePath,
        mtimeMs: Math.floor(cursorStoreMtime(sessionDir, stat)),
        size: stat.size,
        cwd,
        meta,
      }, cursorScopeForCwd(cwd, args.scopeRoots));
    }
  }
}

function cursorTranscriptScope(
  projectSlug: string,
  trustedCwd: string | null,
  args: ExternalSessionDiscoveryArgs,
  resolveSlugCwd: (slug: string) => string | null,
  slugDirCache: SlugDirCache,
): CursorScope {
  if (!args.scopeRoots?.length) return "in";
  if (
    cwdIsInScope(trustedCwd, args.scopeRoots)
    || slugMatchesScopeRoots(projectSlug, args.scopeRoots, cursorProjectSlugForCwd)
    || cwdCandidatesIncludeScope(cursorSlugCwdCandidates(projectSlug, slugDirCache), args.scopeRoots)
  ) {
    return "in";
  }
  return resolveSlugCwd(projectSlug) ? "out" : "unknown";
}

async function collectCursorTranscripts(
  projectsDir: string,
  lookupId: string | null,
  args: ExternalSessionDiscoveryArgs,
  resolveSlugCwd: (slug: string) => string | null,
  trustedCwdBySlug: Map<string, string | null>,
  groups: Map<string, CursorSessionGroup>,
  slugDirCache: SlugDirCache,
  yielder: ReturnType<typeof createBatchYielder>,
): Promise<void> {
  for (const [slug, trustedCwd] of trustedCwdBySlug) {
    const y = yielder.maybeYield();
    if (y) await y;
    const scope = cursorTranscriptScope(slug, trustedCwd, args, resolveSlugCwd, slugDirCache);
    if (scope === "out") continue;
    const transcriptRoot = path.join(projectsDir, slug, "agent-transcripts");
    const ids = lookupId
      ? [lookupId]
      : safeReadDir(transcriptRoot).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    if (!ids.length) continue;
    const slugCwd = trustedCwd ?? resolveSlugCwd(slug);
    for (const id of ids) {
      if (!isCursorConversationId(id)) continue;
      const filePath = path.join(transcriptRoot, id, `${id}.jsonl`);
      const stat = safeStat(filePath);
      if (!stat?.isFile()) continue;
      upsertCursorGroup(groups, id, "transcript", {
        filePath,
        mtimeMs: Math.floor(stat.mtimeMs),
        size: stat.size,
        cwd: slugCwd,
        meta: null,
      }, scope);
    }
  }
}

export async function discoverCursorSessions(
  args: ExternalSessionDiscoveryArgs = {},
): Promise<ExternalSessionDiscoveryRecord[]> {
  const limit = normalizeExternalSessionLimit(args.limit);
  const homeDir = resolveHomeDir(args);
  const projectsDir = path.join(homeDir, ".cursor", "projects");
  const chatsDir = path.join(homeDir, ".cursor", "chats");
  const lookupId = args.sessionId?.trim() || null;
  if (lookupId && !isCursorConversationId(lookupId)) return [];

  const yielder = createBatchYielder(args.scanStats);
  try {
    const slugCwdCache = new Map<string, string | null>();
    const slugDirCache = createSlugDirCache();
    const resolveSlugCwd = (slug: string): string | null => {
      const cached = slugCwdCache.get(slug);
      if (cached !== undefined) return cached;
      const resolved = resolveCursorCwdFromSlug(slug, slugDirCache);
      slugCwdCache.set(slug, resolved);
      return resolved;
    };

    const trustedCwdBySlug = new Map<string, string | null>();
    for (const projectEntry of safeReadDir(projectsDir)) {
      if (!projectEntry.isDirectory()) continue;
      trustedCwdBySlug.set(projectEntry.name, trustedCursorWorkspacePath(path.join(projectsDir, projectEntry.name)));
      const y = yielder.maybeYield();
      if (y) await y;
    }

    const bucketHashes = new Set(
      safeReadDir(chatsDir).filter((entry) => entry.isDirectory()).map((entry) => entry.name),
    );
    const groups = new Map<string, CursorSessionGroup>();
    const workspaceByHash = await cursorWorkspaceByHash(
      bucketHashes,
      args.scopeRoots,
      resolveSlugCwd,
      trustedCwdBySlug,
      yielder,
    );
    await collectCursorStores(chatsDir, workspaceByHash, lookupId, args, groups, yielder);
    await collectCursorTranscripts(
      projectsDir,
      lookupId,
      args,
      resolveSlugCwd,
      trustedCwdBySlug,
      groups,
      slugDirCache,
      yielder,
    );

    const ordered = Array.from(groups.values())
      .filter((group) => group.scope !== "out")
      .sort((left, right) => {
        if (left.scope !== right.scope) return left.scope === "in" ? -1 : 1;
        if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
        return left.id.localeCompare(right.id);
      });

    const records: ExternalSessionDiscoveryRecord[] = [];
    for (const group of ordered) {
      if (!lookupId && records.length >= limit) break;
      const y = yielder.maybeYield();
      if (y) await y;
      const storeData = group.store
        ? readCursorStoreCached(group.store, !group.transcript, args.logger, args.scanStats)
        : null;
      const storePrompts = !group.transcript ? storeData?.prompts ?? null : null;
      if (storePrompts?.adeOrigin && !args.includeAdeOwned) continue;
      const transcriptData = group.transcript
        ? readCursorTranscriptCached(group.transcript, args.scanStats)
        : null;
      const cwd = group.store?.cwd
        ?? transcriptData?.cwd
        ?? group.transcript?.cwd
        ?? null;
      if (!cwdIsInScope(cwd, args.scopeRoots)) continue;
      const record = recordWithFile({
        provider: "cursor",
        id: group.id,
        cwd,
        title: storeData?.meta?.title ?? group.store?.meta?.title ?? null,
        preview: transcriptData?.preview ?? storePrompts?.firstUserText ?? null,
        createdAt: storeData?.meta?.createdAt
          ?? group.store?.meta?.createdAt
          ?? transcriptData?.createdAt
          ?? null,
        updatedAt: group.mtimeMs,
        messageCount: transcriptData
          ? transcriptData.messageCount
          : storePrompts?.userCount ?? null,
        filePath: group.transcript?.filePath ?? group.store?.filePath ?? null,
        sourceMtimeMs: group.mtimeMs,
      });
      record.sizeBytes = group.transcript?.size ?? group.store?.size ?? null;
      records.push(record);
    }

    return sortDiscoveryRecords(records, limit);
  } finally {
    yielder.finish();
  }
}

function cursorCwdFromRecords(records: unknown[]): string | null {
  for (const record of records) {
    const obj = asRecord(record);
    if (!obj) continue;
    const message = asRecord(obj.message);
    const payload = asRecord(obj.payload);
    const cwd = asString(obj.cwd)
      ?? asString(obj.workspacePath)
      ?? asString(obj.workspace_path)
      ?? asString(message?.cwd)
      ?? asString(payload?.cwd)
      ?? asString(payload?.workspacePath)
      ?? asString(payload?.workspace_path);
    if (cwd) return normalizeProviderCwd(cwd);
  }
  return null;
}
