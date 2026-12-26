import type {
  AgentChatEventEnvelope,
  AgentChatScheduledWorkItem,
  AgentChatSessionSummary,
} from "../../shared/types/chat";
import type { AgentChatFallbackChain, AgentChatFallbackChainState } from "../../shared/chatFallbackChain";
import type {
  ComputerUseArtifactLink,
  ComputerUseArtifactView,
  ComputerUseOwnerSnapshot,
} from "../../shared/types/computerUseArtifacts";
import { unresolvedApprovalRequestEnvelopes } from "../../shared/chatPendingInputRetention";
import {
  hasClippedLeadingAssistantMessage,
  messageAlignedSnapshotStart,
} from "../../shared/chatSnapshotBoundary";
import {
  estimatedChatEventResidentBytes,
  residentChatEventBytes,
} from "../components/chat/chatHistoryWindow";
import { registerAccountOwnedCache } from "./accountOwnedCaches";
import { accountScope, onAccountScope, type AccountScope } from "./accountScopedStorage";

/**
 * Persistent, account-scoped local disk cache for remote & DAEX Cloud chat
 * transcripts and session model metadata.
 *
 * Why this exists:
 * `agentChatSessionViewCacheBySessionId` in `AgentChatPane.tsx` is RAM-only and
 * cleared on reload, eviction, or departed-roster refreshes. Opening a cloud
 * chat whose computer went to sleep (or over a slow relay) used to paint empty
 * skeleton bars (`data-chat-cold-skeleton`) + "Loading model…" until the full
 * history RPC answered.
 *
 * Design:
 * - Hot in-memory mirror (`hotCache`) hydrates asynchronously from IndexedDB on
 *   app boot so render-time `peekCloudTranscriptDiskCache` is a synchronous O(1)
 *   hit (0 ms paint, zero skeleton flash).
 * - Strict LRU bounds: at most 60 sessions, at most 12 MiB total (2 MiB max per
 *   session), and at most the latest 80 events per session.
 * - Coalesced async writes (`WRITE_COALESCE_MS`) so live streaming never causes
 *   IndexedDB churn or frame drops.
 * - Strictly account-scoped: records are tagged with the signed-in account's
 *   userId, never restored for a different account, and wiped completely from
 *   both memory and IndexedDB on sign-out / account switch via
 *   `registerAccountOwnedCache`.
 * - Graceful degradation: if IndexedDB is unavailable, blocked, or hits
 *   `QuotaExceededError`, the hot in-memory mirror keeps working without
 *   throwing.
 */

export const CLOUD_TRANSCRIPT_DISK_CACHE_MAX_SESSIONS = 60;
export const CLOUD_TRANSCRIPT_DISK_CACHE_MAX_BYTES_TOTAL = 12 * 1024 * 1024;
export const CLOUD_TRANSCRIPT_DISK_CACHE_MAX_BYTES_PER_SESSION = 2 * 1024 * 1024;
export const CLOUD_TRANSCRIPT_DISK_CACHE_MAX_EVENTS = 250;
export const CLOUD_TRANSCRIPT_DISK_WRITE_COALESCE_MS = 450;
const CLOUD_TRANSCRIPT_DISK_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const DB_NAME = "daex-cloud-transcript-cache";
const DB_VERSION = 1;
const ENTRIES_STORE = "entries";
const MODEL_METADATA_OVERHEAD_BYTES = 512;

export type CloudTranscriptCachedModel = {
  provider?: string | null;
  model?: string | null;
  modelId?: string | null;
  presetId?: string | null;
  reasoningEffort?: string | null;
  permissionMode?: string | null;
  fastMode?: boolean | null;
  fastTier?: string | null;
  title?: string | null;
  laneId?: string | null;
};

export type CloudTranscriptCachedAccount = {
  provider: string;
  instanceId?: string | null;
  credentialId?: string | null;
  primary: string;
  detail: string;
};

type NullableSummaryActions = {
  [K in
    | "orchestrationParentSessionId" | "orchestrationParentReachable" | "spawnKind"
    | "parentIdentityKey" | "parentBotId" | "fallbackChain" | "fallbackChainState"
    | "sideChatSessionId" | "sideChatTurnsBehind" | "instanceId" | "credentialId"
    | "codexGoal" | "claudeGoal" | "chatGoal" | "scheduledWork" | "scheduledWorkPaused"
  ]?: AgentChatSessionSummary[K] | null;
};

/** Compact last-known Chat Actions metadata stored beside a cached transcript. */
export type CloudTranscriptCachedActions = NullableSummaryActions & {
  account?: CloudTranscriptCachedAccount | null;
  proofArtifacts?: ComputerUseArtifactView[] | null;
};

export type CloudTranscriptDiskCacheEntry = {
  sessionId: string;
  /** Account userId that owns this record, or null when unauthenticated (e.g. standalone mock/tests). */
  accountId: string | null;
  events: AgentChatEventEnvelope[];
  turnActive: boolean;
  historyCursor: number | null;
  headTrimmed: boolean;
  /** Tail byte offset & generation from the host snapshot so reopen can delta-resume via `afterOffset`. */
  tailEndOffset?: number | null;
  historyGeneration?: number | null;
  routeKey?: string | null;
  /** Origin of this cached tail (`live`, hover `prefetch`, or resting `saved`). */
  source?: "live" | "prefetch" | "saved";
  model: CloudTranscriptCachedModel | null;
  /** Last-known Chat Actions drawer state (goal, side chat, fallback chain, parent, account, proof). */
  actions?: CloudTranscriptCachedActions | null;
  updatedAtMs: number;
  lastAccessedAtMs: number;
  estimatedBytes: number;
};

export type CloudTranscriptDiskCacheWriteInput = {
  events: AgentChatEventEnvelope[];
  turnActive?: boolean;
  historyCursor?: number | null;
  headTrimmed?: boolean;
  tailEndOffset?: number | null;
  historyGeneration?: number | null;
  routeKey?: string | null;
  source?: "live" | "prefetch" | "saved";
  model?: CloudTranscriptCachedModel | null;
  actions?: CloudTranscriptCachedActions | null;
  updatedAtMs?: number;
};

export type CloudTranscriptDiskCacheLimits = {
  maxSessions?: number;
  maxBytesTotal?: number;
  maxBytesPerSession?: number;
  maxEvents?: number;
  writeCoalesceMs?: number;
};

type ResolvedLimits = Required<CloudTranscriptDiskCacheLimits>;

const DEFAULT_LIMITS: ResolvedLimits = {
  maxSessions: CLOUD_TRANSCRIPT_DISK_CACHE_MAX_SESSIONS,
  maxBytesTotal: CLOUD_TRANSCRIPT_DISK_CACHE_MAX_BYTES_TOTAL,
  maxBytesPerSession: CLOUD_TRANSCRIPT_DISK_CACHE_MAX_BYTES_PER_SESSION,
  maxEvents: CLOUD_TRANSCRIPT_DISK_CACHE_MAX_EVENTS,
  writeCoalesceMs: CLOUD_TRANSCRIPT_DISK_WRITE_COALESCE_MS,
};

let limits: ResolvedLimits = { ...DEFAULT_LIMITS };

/** Insertion-ordered LRU map (oldest first, newest last). */
const hotCache = new Map<string, CloudTranscriptDiskCacheEntry>();
/** Maintained incrementally in O(1) across every hotCache mutation. */
let hotCacheTotalBytes = 0;

const MAX_IN_MEMORY_ACTIONS_SESSIONS = 120;
const MAX_IN_MEMORY_ACTIONS_BYTES = 512 * 1024;
const inMemoryActionsCache = new Map<string, { accountId: string | null; actions: CloudTranscriptCachedActions; bytes: number }>();
let inMemoryActionsTotalBytes = 0;

function deleteInMemoryActions(sessionId: string): void {
  const prev = inMemoryActionsCache.get(sessionId);
  if (!prev) return;
  inMemoryActionsCache.delete(sessionId);
  inMemoryActionsTotalBytes = Math.max(0, inMemoryActionsTotalBytes - prev.bytes);
}

function setInMemoryActions(sessionId: string, accountId: string | null, actions: CloudTranscriptCachedActions, bytes: number): void {
  deleteInMemoryActions(sessionId);
  inMemoryActionsCache.set(sessionId, { accountId, actions, bytes });
  inMemoryActionsTotalBytes += bytes;
  while (inMemoryActionsCache.size > MAX_IN_MEMORY_ACTIONS_SESSIONS || inMemoryActionsTotalBytes > MAX_IN_MEMORY_ACTIONS_BYTES) {
    const oldest = inMemoryActionsCache.keys().next().value as string | undefined;
    if (!oldest || oldest === sessionId) break;
    deleteInMemoryActions(oldest);
  }
}

function hotCacheSet(sessionId: string, entry: CloudTranscriptDiskCacheEntry, moveToEnd = true): void {
  const previous = hotCache.get(sessionId);
  if (previous) {
    hotCacheTotalBytes -= previous.estimatedBytes;
    if (moveToEnd) hotCache.delete(sessionId);
  }
  hotCache.set(sessionId, entry);
  hotCacheTotalBytes += entry.estimatedBytes;
}

function hotCacheDelete(sessionId: string): boolean {
  const previous = hotCache.get(sessionId);
  if (!previous) return false;
  hotCache.delete(sessionId);
  hotCacheTotalBytes -= previous.estimatedBytes;
  return true;
}

function hotCacheClear(): void {
  hotCache.clear();
  hotCacheTotalBytes = 0;
}

/** Trailing throttle window for active streaming disk-cache writes (ms). */
const STREAMING_DISK_WRITE_THROTTLE_MS = 1_500;
const pendingStreamingWrites = new Map<string, CloudTranscriptDiskCacheWriteInput>();
let streamingWriteTimer: ReturnType<typeof setTimeout> | null = null;

function clearStreamingWriteTimer(): void {
  if (streamingWriteTimer != null) {
    clearTimeout(streamingWriteTimer);
    streamingWriteTimer = null;
  }
}
/**
 * Entries read from IndexedDB before `accountScope()` settled. Once the first
 * account status arrives, entries matching that userId promote into `hotCache`
 * and any other account's entries are dropped from memory and IndexedDB.
 */
let pendingHydratedEntries: CloudTranscriptDiskCacheEntry[] | null = null;
/** Pending coalesced writes & deletes for the next IndexedDB transaction. */
const pendingWrites = new Map<string, CloudTranscriptDiskCacheEntry>();
const pendingDeletes = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushInFlight: Promise<void> | null = null;
/** Bumped on every account clear/reset so in-flight async work from an older epoch is ignored. */
let cacheGeneration = 0;
let dbPromise: Promise<IDBDatabase | null> | null = null;
let diskDisabled = false;
let hydratedGeneration: number | null = null;
let hydrationInFlight: Promise<void> | null = null;
let hydrationRevision = 0;
let consecutiveFlushFailures = 0;
const MAX_CONSECUTIVE_FLUSH_RETRIES = 2;
const hydrationListeners = new Set<() => void>();
const warnedIssueKinds = new Set<string>();

function warnDiskCacheIssue(kind: string, error?: unknown): void {
  if (warnedIssueKinds.has(kind)) return;
  warnedIssueKinds.add(kind);
  const detail = error instanceof Error ? error.message : error != null ? String(error) : undefined;
  console.warn(`[cloudTranscriptDiskCache] ${kind}`, detail ? { detail } : undefined);
}

function notifyHydrated(): void {
  hydrationRevision += 1;
  for (const listener of hydrationListeners) {
    try {
      listener();
    } catch {
      // listener errors never break cache hydration
    }
  }
}

/** Monotonic counter bumped on hydration or account-clear for `useSyncExternalStore`. */
export function cloudTranscriptDiskCacheRevision(): number {
  return hydrationRevision;
}

/** Subscribe to disk-cache hydration or account clear updates. */
export function subscribeCloudTranscriptDiskCache(listener: () => void): () => void {
  hydrationListeners.add(listener);
  return () => {
    hydrationListeners.delete(listener);
  };
}

function currentAccountOwner(): { kind: "user"; userId: string } | { kind: "signed-out" } | { kind: "unknown" } {
  const scope: AccountScope = accountScope();
  if (typeof scope === "string" && scope.length > 0) return { kind: "user", userId: scope };
  if (scope === null) return { kind: "signed-out" };
  return { kind: "unknown" };
}

function canUseIndexedDb(): boolean {
  return !diskDisabled && typeof indexedDB !== "undefined" && typeof indexedDB?.open === "function";
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function isQuotaExceededError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  const code = (error as { code?: unknown }).code;
  return name === "QuotaExceededError"
    || name === "NS_ERROR_DOM_QUOTA_REACHED"
    || code === 22
    || code === 1014;
}

function openDatabase(): Promise<IDBDatabase | null> {
  if (!canUseIndexedDb()) return Promise.resolve(null);
  if (!dbPromise) {
    dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      let request: IDBOpenDBRequest;
      try {
        request = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (error) {
        diskDisabled = true;
        warnDiskCacheIssue("indexeddb_open_threw", error);
        resolve(null);
        return;
      }
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(ENTRIES_STORE)) {
          db.createObjectStore(ENTRIES_STORE, { keyPath: "sessionId" });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        dbPromise = null;
        warnDiskCacheIssue("indexeddb_open_error", request.error);
        resolve(null);
      };
      request.onblocked = () => {
        dbPromise = null;
        warnDiskCacheIssue("indexeddb_open_blocked");
        resolve(null);
      };
    });
  }
  return dbPromise;
}

const SENSITIVE_DISK_CACHE_KEYS = new Set([
  "secretValue",
  "authToken",
  "accessToken",
  "refreshToken",
  "apiKey",
  "password",
]);

function scrubSensitiveValue(value: unknown, depth: number): unknown {
  if (depth <= 0 || value == null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const scrubbed = scrubSensitiveValue(item, depth - 1);
      if (scrubbed !== item) changed = true;
      return scrubbed;
    });
    return changed ? next : value;
  }
  const record = value as Record<string, unknown>;
  let changed = false;
  for (const key of Object.keys(record)) {
    if (SENSITIVE_DISK_CACHE_KEYS.has(key)) {
      changed = true;
      break;
    }
    const child = record[key];
    if (child != null && typeof child === "object") {
      if (scrubSensitiveValue(child, depth - 1) !== child) {
        changed = true;
        break;
      }
    }
  }
  if (!changed) return value;
  const cleaned: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (SENSITIVE_DISK_CACHE_KEYS.has(key)) continue;
    cleaned[key] = scrubSensitiveValue(entry, depth - 1);
  }
  return cleaned;
}

const sanitizedEnvelopeCache = new WeakMap<AgentChatEventEnvelope, AgentChatEventEnvelope>();
const sanitizedEnvelopeBytesCache = new WeakMap<AgentChatEventEnvelope, number>();

/**
 * Defensively strip any sensitive/transient fields from cached events before
 * storing on disk. Transcript events already exclude `isSecret` values by
 * contract; this guards against accidental credential fields in metadata.
 *
 * WeakMap-memoized per `AgentChatEventEnvelope` so repeated tail flushes skip
 * the recursive depth-5 walk on the 79 unchanged events in O(1).
 */
function sanitizeEventsForDisk(events: readonly AgentChatEventEnvelope[]): AgentChatEventEnvelope[] {
  const out = new Array<AgentChatEventEnvelope>(events.length);
  for (let i = 0; i < events.length; i += 1) {
    const envelope = events[i]!;
    const cached = sanitizedEnvelopeCache.get(envelope);
    if (cached) {
      out[i] = cached;
      continue;
    }
    const raw = envelope.event;
    if (!raw || typeof raw !== "object") {
      sanitizedEnvelopeCache.set(envelope, envelope);
      out[i] = envelope;
      continue;
    }
    const cleaned = scrubSensitiveValue(raw, 5);
    const sanitized = cleaned === raw ? envelope : { ...envelope, event: cleaned as AgentChatEventEnvelope["event"] };
    sanitizedEnvelopeCache.set(envelope, sanitized);
    out[i] = sanitized;
  }
  return out;
}

function estimateSanitizedEventsBytes(events: readonly AgentChatEventEnvelope[]): number {
  let total = 0;
  for (let i = 0; i < events.length; i += 1) {
    const env = events[i]!;
    let bytes = sanitizedEnvelopeBytesCache.get(env);
    if (bytes === undefined) {
      bytes = residentChatEventBytes([env]);
      sanitizedEnvelopeBytesCache.set(env, bytes);
    }
    total += bytes;
  }
  return total;
}

function normalizeModel(model: CloudTranscriptCachedModel | null | undefined): CloudTranscriptCachedModel | null {
  if (!model) return null;
  const cleaned: CloudTranscriptCachedModel = {};
  if (typeof model.provider === "string" && model.provider.trim()) cleaned.provider = model.provider.trim();
  if (typeof model.model === "string" && model.model.trim()) cleaned.model = model.model.trim();
  if (typeof model.modelId === "string" && model.modelId.trim()) cleaned.modelId = model.modelId.trim();
  if (typeof model.presetId === "string" && model.presetId.trim()) cleaned.presetId = model.presetId.trim();
  else if (model.presetId === null) cleaned.presetId = null;
  if (typeof model.reasoningEffort === "string" && model.reasoningEffort.trim()) cleaned.reasoningEffort = model.reasoningEffort.trim();
  if (typeof model.permissionMode === "string" && model.permissionMode.trim()) cleaned.permissionMode = model.permissionMode.trim();
  if (typeof model.fastMode === "boolean") cleaned.fastMode = model.fastMode;
  if (typeof model.fastTier === "string" && model.fastTier.trim()) cleaned.fastTier = model.fastTier.trim();
  if (typeof model.title === "string" && model.title.trim()) cleaned.title = model.title.trim();
  if (typeof model.laneId === "string" && model.laneId.trim()) cleaned.laneId = model.laneId.trim();
  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

/** Extract compact model/config metadata from a session summary for persistence. */
export function cachedModelFromSessionSummary(
  summary: Partial<AgentChatSessionSummary> | null | undefined,
): CloudTranscriptCachedModel | null {
  if (!summary) return null;
  return normalizeModel({
    provider: summary.provider ?? null,
    model: summary.model ?? null,
    modelId: summary.modelId ?? null,
    presetId: summary.presetId,
    reasoningEffort: summary.reasoningEffort ?? null,
    permissionMode: summary.permissionMode ?? null,
    fastMode: summary.fastMode ?? null,
    fastTier: summary.fastTier ?? null,
    title: summary.title ?? null,
    laneId: summary.laneId ?? null,
  });
}

const MAX_CACHED_PROOF_ARTIFACTS = 40;
const MAX_CACHED_SCHEDULED_WORK = 30;
const MAX_CACHED_ACTIONS_BYTES = 32 * 1024;
const MAX_ACTION_TEXT_CHARS = 512;
const MAX_ACTION_SHORT_CHARS = 256;
const MAX_ACTION_PROOF_META_BYTES = 1_024;

function clipActionText(value: unknown, maxChars = MAX_ACTION_TEXT_CHARS): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? (trimmed.length > maxChars ? trimmed.slice(0, maxChars) : trimmed) : null;
}

function estimateJsonBytes(value: unknown): number {
  if (value == null) return 0;
  try { return new TextEncoder().encode(JSON.stringify(value)).byteLength; } catch { return 0; }
}

function compactProofMeta(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object") return {};
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ["turnId", "kind", "provenance", "sourcePath", "sourceUri", "absolutePath"]) {
    if (!(key in src)) continue;
    const scrubbed = scrubSensitiveValue(src[key], 3);
    const val = typeof scrubbed === "string" ? clipActionText(scrubbed) : scrubbed;
    if (val != null && estimateJsonBytes({ ...out, [key]: val }) <= MAX_ACTION_PROOF_META_BYTES) out[key] = val;
  }
  return out;
}

function compactCachedProofArtifacts(
  artifacts: readonly ComputerUseArtifactView[] | null | undefined,
): ComputerUseArtifactView[] | null {
  if (!Array.isArray(artifacts) || !artifacts.length) return null;
  return artifacts.slice(0, MAX_CACHED_PROOF_ARTIFACTS).map((a) => ({
    ...a,
    backendName: clipActionText(a.backendName, 64) ?? a.backendName,
    sourceToolName: clipActionText(a.sourceToolName, 64),
    originalType: clipActionText(a.originalType, 64),
    title: clipActionText(a.title, MAX_ACTION_SHORT_CHARS) ?? "Proof",
    description: clipActionText(a.description, MAX_ACTION_SHORT_CHARS),
    uri: clipActionText(a.uri) ?? "",
    mimeType: clipActionText(a.mimeType, 64),
    metadata: compactProofMeta(a.metadata),
    links: Array.isArray(a.links) ? a.links.slice(0, 4).map((l: ComputerUseArtifactLink) => ({ ...l, metadata: null })) : [],
    reviewNote: clipActionText(a.reviewNote, MAX_ACTION_SHORT_CHARS),
  }));
}

function clipRecordStrings<T extends Record<string, unknown>>(
  raw: T,
  fieldLimits: Partial<Record<keyof T, number>>,
): T {
  const out = { ...(scrubSensitiveValue(raw, 4) as T) };
  for (const [key, max] of Object.entries(fieldLimits)) {
    const val = out[key as keyof T];
    if (typeof val === "string") {
      (out as Record<string, unknown>)[key] = clipActionText(val, max) ?? "";
    }
  }
  return out;
}

function compactScheduledWork(
  items: readonly AgentChatScheduledWorkItem[] | null | undefined,
): AgentChatScheduledWorkItem[] | null {
  if (!Array.isArray(items) || !items.length) return null;
  return items.slice(-MAX_CACHED_SCHEDULED_WORK).map((item) => clipRecordStrings(item, {
    title: MAX_ACTION_SHORT_CHARS,
    prompt: MAX_ACTION_TEXT_CHARS,
    reason: MAX_ACTION_SHORT_CHARS,
    outcomeSummary: MAX_ACTION_SHORT_CHARS,
    cron: 128,
  }));
}

function fitCachedActionsToCap(
  actions: CloudTranscriptCachedActions | null,
): { actions: CloudTranscriptCachedActions | null; bytes: number } {
  if (!actions) return { actions: null, bytes: 0 };
  const current: CloudTranscriptCachedActions = { ...actions };
  let bytes = estimateJsonBytes(current);
  const trimList = (key: "proofArtifacts" | "scheduledWork", fromEnd: boolean) => {
    while (bytes > MAX_CACHED_ACTIONS_BYTES && current[key]?.length) {
      const next = Math.floor(current[key]!.length / 2);
      if (next === 0) delete current[key];
      else current[key] = (fromEnd ? current[key]!.slice(-next) : current[key]!.slice(0, next)) as never;
      bytes = estimateJsonBytes(current);
    }
  };
  trimList("proofArtifacts", false);
  trimList("scheduledWork", true);
  if (bytes > MAX_CACHED_ACTIONS_BYTES) {
    delete current.proofArtifacts;
    delete current.scheduledWork;
    bytes = estimateJsonBytes(current);
  }
  return Object.keys(current).length > 0 ? { actions: current, bytes } : { actions: null, bytes: 0 };
}

const ACTION_ID_KEYS = [
  "orchestrationParentSessionId", "parentIdentityKey", "parentBotId", "sideChatSessionId", "instanceId", "credentialId",
] as const;

const ACTION_SUMMARY_KEYS = [
  ...ACTION_ID_KEYS, "orchestrationParentReachable", "spawnKind", "fallbackChain", "fallbackChainState",
  "sideChatTurnsBehind", "codexGoal", "claudeGoal", "chatGoal", "scheduledWork", "scheduledWorkPaused",
] as const;

function normalizeCachedActions(actions: CloudTranscriptCachedActions | null | undefined): CloudTranscriptCachedActions | null {
  if (!actions || typeof actions !== "object") return null;
  const out: CloudTranscriptCachedActions = {};
  for (const key of ACTION_ID_KEYS) {
    const v = clipActionText(actions[key], 128);
    if (v) out[key] = v;
  }
  if (typeof actions.orchestrationParentReachable === "boolean") out.orchestrationParentReachable = actions.orchestrationParentReachable;
  if (actions.spawnKind === "subagent" || actions.spawnKind === "peer") out.spawnKind = actions.spawnKind;
  if (actions.fallbackChain) out.fallbackChain = scrubSensitiveValue(actions.fallbackChain, 4) as AgentChatFallbackChain;
  if (actions.fallbackChainState) out.fallbackChainState = scrubSensitiveValue(actions.fallbackChainState, 4) as AgentChatFallbackChainState;
  if (typeof actions.sideChatTurnsBehind === "number" && Number.isFinite(actions.sideChatTurnsBehind)) {
    out.sideChatTurnsBehind = Math.max(0, Math.floor(actions.sideChatTurnsBehind));
  }
  if (actions.codexGoal) out.codexGoal = clipRecordStrings(actions.codexGoal, { objective: MAX_ACTION_TEXT_CHARS });
  if (actions.claudeGoal) out.claudeGoal = clipRecordStrings(actions.claudeGoal, { condition: MAX_ACTION_TEXT_CHARS, lastReason: MAX_ACTION_SHORT_CHARS });
  if (actions.chatGoal) out.chatGoal = clipRecordStrings(actions.chatGoal, { objective: MAX_ACTION_TEXT_CHARS, currentWork: MAX_ACTION_SHORT_CHARS, lastReason: MAX_ACTION_SHORT_CHARS });
  const scheduled = compactScheduledWork(actions.scheduledWork);
  if (scheduled) out.scheduledWork = scheduled;
  if (typeof actions.scheduledWorkPaused === "boolean") out.scheduledWorkPaused = actions.scheduledWorkPaused;
  if (actions.account) {
    const primary = clipActionText(actions.account.primary, MAX_ACTION_SHORT_CHARS);
    const provider = clipActionText(actions.account.provider, 64);
    if (primary && provider) {
      const inst = clipActionText(actions.account.instanceId, 128);
      const cred = clipActionText(actions.account.credentialId, 128);
      out.account = { provider, ...(inst ? { instanceId: inst } : {}), ...(cred ? { credentialId: cred } : {}), primary, detail: clipActionText(actions.account.detail) ?? "" };
    }
  }
  const proof = compactCachedProofArtifacts(actions.proofArtifacts);
  if (proof) out.proofArtifacts = proof;
  return fitCachedActionsToCap(Object.keys(out).length > 0 ? out : null).actions;
}

/** Project cached Chat Actions onto `AgentChatSessionSummary` fields (one shared helper). */
export function cachedActionsSummaryFields(
  actions: CloudTranscriptCachedActions | null | undefined,
): Partial<AgentChatSessionSummary> {
  if (!actions) return {};
  const out: Record<string, unknown> = {};
  for (const key of ACTION_SUMMARY_KEYS) {
    const value = actions[key];
    if (value !== undefined && value !== null) out[key] = value;
  }
  return out as Partial<AgentChatSessionSummary>;
}

/**
 * Extract compact Chat Actions metadata from a live session summary for offline
 * fallback. Pass `authoritative: true` so omitted fields clear stale cached values.
 */
export function cachedActionsFromSessionSummary(
  summary: Partial<AgentChatSessionSummary> | null | undefined,
  options?: { authoritative?: boolean },
): CloudTranscriptCachedActions | null {
  if (!summary) return null;
  const authoritative = options?.authoritative === true;
  const patch: Record<string, unknown> = {};
  for (const key of ACTION_SUMMARY_KEYS) {
    const raw = (summary as Record<string, unknown>)[key];
    if (raw !== undefined) patch[key] = raw;
    else if (authoritative) patch[key] = null;
  }
  return authoritative ? (patch as CloudTranscriptCachedActions) : normalizeCachedActions(patch as CloudTranscriptCachedActions);
}

/** Extract compact proof artifact metadata from a live computer-use snapshot. */
export function cachedProofArtifactsFromSnapshot(
  snapshot: ComputerUseOwnerSnapshot | null | undefined,
): ComputerUseArtifactView[] | null {
  return compactCachedProofArtifacts(snapshot?.artifacts);
}

/** Synchronous lookup of last-known Chat Actions metadata for a session. */
export function peekCachedChatActions(
  sessionId: string | null | undefined,
): CloudTranscriptCachedActions | null {
  if (!sessionId) return null;
  const owner = currentAccountOwner();
  if (owner.kind === "signed-out") return null;
  const fromHot = hotCache.get(sessionId)?.actions;
  if (fromHot) return fromHot;
  const mem = inMemoryActionsCache.get(sessionId);
  if (!mem) return null;
  if (owner.kind === "user" && mem.accountId !== null && mem.accountId !== owner.userId) return null;
  return mem.actions;
}

/** Build a minimal fallback `AgentChatSessionSummary` from a cached disk entry. */
export function fallbackSessionSummaryFromDiskCache(
  entry: CloudTranscriptDiskCacheEntry,
): AgentChatSessionSummary | null {
  const model = entry.model;
  if (!model || (!model.model && !model.modelId && !model.provider)) return null;
  const iso = new Date(entry.updatedAtMs || Date.now()).toISOString();
  const actions = entry.actions ?? null;
  return {
    sessionId: entry.sessionId,
    laneId: model.laneId ?? "",
    provider: model.provider ?? "claude",
    model: model.model ?? model.modelId ?? "",
    ...(model.modelId ? { modelId: model.modelId } : {}),
    ...(typeof model.presetId === "string" ? { presetId: model.presetId } : {}),
    ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort as AgentChatSessionSummary["reasoningEffort"] } : {}),
    ...(model.permissionMode ? { permissionMode: model.permissionMode as AgentChatSessionSummary["permissionMode"] } : {}),
    ...(typeof model.fastMode === "boolean" ? { fastMode: model.fastMode } : {}),
    ...(model.fastTier ? { fastTier: model.fastTier as AgentChatSessionSummary["fastTier"] } : {}),
    ...cachedActionsSummaryFields(actions),
    title: model.title ?? null,
    status: entry.turnActive ? "active" : "idle",
    startedAt: iso,
    lastActivityAt: iso,
    endedAt: null,
    lastOutputPreview: null,
    summary: null,
    nextWakeAt: null,
  };
}

function fitEventsToCaps(
  rawEvents: readonly AgentChatEventEnvelope[],
  historyCursor: number | null,
  headTrimmed: boolean,
  actionsBytes = 0,
): { events: AgentChatEventEnvelope[]; historyCursor: number | null; headTrimmed: boolean; estimatedBytes: number } {
  const metadataOverhead = MODEL_METADATA_OVERHEAD_BYTES + Math.max(0, actionsBytes);
  let start = rawEvents.length > limits.maxEvents
    ? rawEvents.length - limits.maxEvents
    : 0;
  if (start > 0) {
    // Align count cuts back to the start of the leading assistant reply so
    // persisting a long streamed response never stores a mid-message or
    // mid-scene slice that paints raw HTML/JS on reopen.
    const alignBudget = Math.max(0, Math.floor(limits.maxBytesPerSession / 2));
    start = messageAlignedSnapshotStart(
      rawEvents,
      start,
      alignBudget,
      (index) => estimatedChatEventResidentBytes(rawEvents[index]!),
    );
  }
  let sliced = start > 0 ? rawEvents.slice(start) : rawEvents.slice();
  let trimmed = headTrimmed || sliced.length < rawEvents.length;
  sliced = sanitizeEventsForDisk(sliced);
  // Compute unresolved cards from `rawEvents` upfront so when byte-trimming
  // drops older rows we reserve their budget BEFORE reply-boundary alignment
  // (preventing a later prepend from slicing into an already-aligned reply).
  const unresolvedFromRaw = unresolvedApprovalRequestEnvelopes(rawEvents);
  const missingUnresolvedFor = (windowEvents: readonly AgentChatEventEnvelope[]): AgentChatEventEnvelope[] => {
    if (!unresolvedFromRaw.length) return [];
    const presentItemIds = new Set<string>();
    for (const envelope of windowEvents) {
      if (envelope.event.type === "approval_request" || envelope.event.type === "structured_question") {
        const itemId = typeof envelope.event.itemId === "string" ? envelope.event.itemId.trim() : "";
        if (itemId.length) presentItemIds.add(itemId);
      }
    }
    return sanitizeEventsForDisk(unresolvedFromRaw.filter((envelope) => {
      if (envelope.event.type !== "approval_request" && envelope.event.type !== "structured_question") return false;
      const itemId = typeof envelope.event.itemId === "string" ? envelope.event.itemId.trim() : "";
      return itemId.length > 0 && !presentItemIds.has(itemId);
    }));
  };
  const computeReservedCards = (
    windowEvents: readonly AgentChatEventEnvelope[],
  ): { cards: AgentChatEventEnvelope[]; bytes: number } => {
    const cards = missingUnresolvedFor(windowEvents);
    const cardBytes = cards.length > 0 ? estimateSanitizedEventsBytes(cards) : 0;
    if (cardBytes + metadataOverhead > limits.maxBytesPerSession) {
      return { cards: [], bytes: 0 };
    }
    return { cards, bytes: cardBytes };
  };
  let { cards: reservedCards, bytes: reservedBytes } = sliced.length < rawEvents.length
    ? computeReservedCards(sliced)
    : { cards: [], bytes: 0 };
  let bytes = estimateSanitizedEventsBytes(sliced) + metadataOverhead;
  // If a single session exceeds the per-session byte ceiling (e.g. giant tool
  // output in an older event), keep the newest message-aligned tail that fits
  // (reserving space for any unresolved cards outside the tail).
  if (sliced.length > 1 && bytes + reservedBytes > limits.maxBytesPerSession) {
    // Re-check against the post-trim candidate budget: any card dropped by the
    // byte cut itself will also be pinned ahead of the window.
    const allUnresolvedSanitized = unresolvedFromRaw.length > 0 ? sanitizeEventsForDisk(unresolvedFromRaw) : [];
    const maxCardReserve = allUnresolvedSanitized.length > 0 ? estimateSanitizedEventsBytes(allUnresolvedSanitized) : 0;
    const effectiveReserve = maxCardReserve + metadataOverhead <= limits.maxBytesPerSession
      ? maxCardReserve
      : 0;
    const budgetForEvents = Math.max(0, limits.maxBytesPerSession - metadataOverhead - effectiveReserve);
    let keptBytes = 0;
    let byteStart = sliced.length;
    for (let index = sliced.length - 1; index >= 0; index -= 1) {
      const envBytes = estimateSanitizedEventsBytes([sliced[index]!]);
      if (byteStart < sliced.length && keptBytes + envBytes > budgetForEvents) break;
      keptBytes += envBytes;
      byteStart = index;
    }
    if (byteStart > 0) {
      // First try aligning backward within the remaining byte headroom.
      const remainingHeadroom = Math.max(0, budgetForEvents - keptBytes);
      let aligned = messageAlignedSnapshotStart(
        sliced,
        byteStart,
        remainingHeadroom,
        (index) => estimateSanitizedEventsBytes([sliced[index]!]),
      );
      // If aligning backward didn't fit (e.g. huge reply exceeded the byte
      // ceiling), drop the clipped leading reply prefix rather than persisting
      // a broken mid-fence fragment — unless dropping it would leave nothing.
      if (aligned > 0 && hasClippedLeadingAssistantMessage(sliced.slice(aligned), { allowStreamingUnclosedTail: true })) {
        let nextBoundary = aligned + 1;
        while (nextBoundary < sliced.length) {
          const ev = sliced[nextBoundary]!.event;
          if (ev.type === "user_message" || (ev.type === "status" && ev.turnStatus === "started")) break;
          nextBoundary += 1;
        }
        if (nextBoundary < sliced.length) aligned = nextBoundary;
      }
      sliced = sliced.slice(aligned);
      trimmed = true;
      bytes = estimateSanitizedEventsBytes(sliced) + metadataOverhead;
    }
    ({ cards: reservedCards, bytes: reservedBytes } = computeReservedCards(sliced));
  }
  while (sliced.length > 1 && bytes + reservedBytes > limits.maxBytesPerSession) {
    sliced = sliced.slice(Math.max(1, Math.floor(sliced.length / 2)));
    trimmed = true;
    ({ cards: reservedCards, bytes: reservedBytes } = computeReservedCards(sliced));
    bytes = estimateSanitizedEventsBytes(sliced) + metadataOverhead;
  }
  if (bytes + reservedBytes > limits.maxBytesPerSession && sliced.length === 1) {
    if (reservedCards.length > 0 && reservedBytes + metadataOverhead <= limits.maxBytesPerSession) {
      return {
        events: reservedCards,
        historyCursor: null,
        headTrimmed: true,
        estimatedBytes: reservedBytes + metadataOverhead,
      };
    }
    return { events: [], historyCursor: null, headTrimmed: true, estimatedBytes: 0 };
  }
  if (reservedCards.length > 0) {
    sliced = [...reservedCards, ...sliced];
    bytes = estimateSanitizedEventsBytes(sliced) + metadataOverhead;
  }
  // If we dropped events off the head of the caller's window, clear any `0`
  // ("head reached") cursor so scrolling up knows older history exists.
  const nextCursor = sliced.length < rawEvents.length ? null : historyCursor;
  return {
    events: sliced,
    historyCursor: nextCursor,
    headTrimmed: nextCursor == null && trimmed,
    estimatedBytes: bytes,
  };
}

function enforceHotCacheLru(): string[] {
  if (hotCache.size <= limits.maxSessions && hotCacheTotalBytes <= limits.maxBytesTotal) {
    return [];
  }
  const evicted: string[] = [];
  for (const [sessionId] of hotCache) {
    if (hotCache.size <= limits.maxSessions && hotCacheTotalBytes <= limits.maxBytesTotal) break;
    hotCacheDelete(sessionId);
    evicted.push(sessionId);
  }
  return evicted;
}

function scheduleFlush(delayMs = limits.writeCoalesceMs): void {
  if (!canUseIndexedDb()) return;
  if (flushTimer != null) return;
  const scheduledGen = cacheGeneration;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    if (scheduledGen !== cacheGeneration) return;
    void flushCloudTranscriptDiskWrites();
  }, delayMs);
}

function requeueFailedBatch(
  writes: readonly CloudTranscriptDiskCacheEntry[],
  deletes: readonly string[],
): boolean {
  let requeued = false;
  for (const entry of writes) {
    if (!pendingWrites.has(entry.sessionId) && !pendingDeletes.has(entry.sessionId) && hotCache.has(entry.sessionId)) {
      pendingWrites.set(entry.sessionId, entry);
      requeued = true;
    }
  }
  for (const sessionId of deletes) {
    if (!pendingWrites.has(sessionId) && !pendingDeletes.has(sessionId)) {
      pendingDeletes.add(sessionId);
      requeued = true;
    }
  }
  return requeued;
}

async function applyDiskBatch(
  db: IDBDatabase,
  writes: readonly CloudTranscriptDiskCacheEntry[],
  deletes: readonly string[],
): Promise<void> {
  const tx = db.transaction(ENTRIES_STORE, "readwrite");
  const store = tx.objectStore(ENTRIES_STORE);
  for (const sessionId of deletes) store.delete(sessionId);
  for (const entry of writes) store.put(entry);
  await transactionDone(tx);
}

async function evictOldestHalfOnQuota(db: IDBDatabase): Promise<void> {
  const half = Math.max(1, Math.floor(hotCache.size / 2));
  const doomed: string[] = [];
  for (const sessionId of hotCache.keys()) {
    if (doomed.length >= half) break;
    doomed.push(sessionId);
  }
  for (const sessionId of doomed) {
    hotCacheDelete(sessionId);
    pendingWrites.delete(sessionId);
  }
  if (doomed.length > 0) {
    const tx = db.transaction(ENTRIES_STORE, "readwrite");
    const store = tx.objectStore(ENTRIES_STORE);
    for (const sessionId of doomed) store.delete(sessionId);
    await transactionDone(tx);
  }
}

/** Flush all coalesced writes & deletes to IndexedDB immediately. */
export async function flushCloudTranscriptDiskWrites(): Promise<void> {
  flushPendingCloudTranscriptStreamingWrites();
  if (flushTimer != null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (flushInFlight) {
    await flushInFlight;
    if (pendingWrites.size === 0 && pendingDeletes.size === 0) return;
  }
  if (pendingWrites.size === 0 && pendingDeletes.size === 0) return;
  if (!canUseIndexedDb()) {
    pendingWrites.clear();
    pendingDeletes.clear();
    return;
  }
  const generation = cacheGeneration;
  const writes = [...pendingWrites.values()];
  const deletes = [...pendingDeletes];
  pendingWrites.clear();
  pendingDeletes.clear();

  const run = (async () => {
    const db = await openDatabase();
    if (generation !== cacheGeneration) return;
    if (!db) {
      if (!diskDisabled && consecutiveFlushFailures < MAX_CONSECUTIVE_FLUSH_RETRIES) {
        consecutiveFlushFailures += 1;
        if (requeueFailedBatch(writes, deletes)) {
          scheduleFlush(limits.writeCoalesceMs * (consecutiveFlushFailures + 1));
        }
      }
      return;
    }
    try {
      await applyDiskBatch(db, writes, deletes);
      consecutiveFlushFailures = 0;
    } catch (error) {
      if (generation !== cacheGeneration) return;
      if (isQuotaExceededError(error)) {
        try {
          await evictOldestHalfOnQuota(db);
          // Retry only entries still resident in `hotCache`.
          const surviving = writes.filter((entry) => hotCache.has(entry.sessionId));
          if (surviving.length > 0) {
            await applyDiskBatch(db, surviving, deletes);
            consecutiveFlushFailures = 0;
          } else {
            // Even a single entry couldn't fit in storage quota: degrade cleanly to hot mirror only.
            diskDisabled = true;
            warnDiskCacheIssue("quota_exceeded_disk_disabled", error);
          }
        } catch (retryError) {
          // Still over quota: fall back gracefully to in-memory hot mirror only.
          diskDisabled = true;
          warnDiskCacheIssue("quota_retry_failed_disk_disabled", retryError);
        }
      } else {
        // Transient IDB error: re-queue for a bounded retry so the latest transcript survives reload.
        warnDiskCacheIssue("indexeddb_write_failed", error);
        if (consecutiveFlushFailures < MAX_CONSECUTIVE_FLUSH_RETRIES) {
          consecutiveFlushFailures += 1;
          if (requeueFailedBatch(writes, deletes)) {
            scheduleFlush(limits.writeCoalesceMs * (consecutiveFlushFailures + 1));
          }
        }
      }
    }
  })();
  flushInFlight = run;
  try {
    await run;
  } finally {
    if (flushInFlight === run) flushInFlight = null;
  }
}

function isValidStoredEntry(raw: unknown): raw is CloudTranscriptDiskCacheEntry {
  if (!raw || typeof raw !== "object") return false;
  const candidate = raw as Partial<CloudTranscriptDiskCacheEntry>;
  return typeof candidate.sessionId === "string"
    && candidate.sessionId.length > 0
    && Array.isArray(candidate.events)
    && typeof candidate.updatedAtMs === "number"
    && typeof candidate.lastAccessedAtMs === "number"
    && typeof candidate.estimatedBytes === "number";
}

function adoptHydratedEntries(entries: readonly CloudTranscriptDiskCacheEntry[], owner: ReturnType<typeof currentAccountOwner>): void {
  if (owner.kind === "signed-out") {
    pendingHydratedEntries = null;
    if (entries.length > 0) void clearIndexedDbStore(cacheGeneration);
    return;
  }
  if (owner.kind === "unknown") {
    // Hold until account status resolves; never expose another account's records.
    pendingHydratedEntries = entries.slice();
    return;
  }
  pendingHydratedEntries = null;
  const now = Date.now();
  const staleOrForeignIds: string[] = [];
  const matching: CloudTranscriptDiskCacheEntry[] = [];
  for (const entry of entries) {
    const expired = now - entry.updatedAtMs > CLOUD_TRANSCRIPT_DISK_MAX_AGE_MS;
    const ownerMismatch = entry.accountId !== owner.userId;
    if (expired || ownerMismatch) {
      staleOrForeignIds.push(entry.sessionId);
      continue;
    }
    matching.push(entry);
  }
  // Oldest accessed first so insertion order matches LRU recency.
  matching.sort((a, b) => a.lastAccessedAtMs - b.lastAccessedAtMs);
  let adopted = false;
  for (const entry of matching) {
    // Live writes since boot always win over older disk records.
    if (hotCache.has(entry.sessionId)) continue;
    let normalized = entry;
    if (entry.actions) {
      const capped = fitCachedActionsToCap(normalizeCachedActions(entry.actions));
      const eventsBytes = estimateSanitizedEventsBytes(entry.events) + MODEL_METADATA_OVERHEAD_BYTES;
      normalized = {
        ...entry,
        ...(capped.actions ? { actions: capped.actions } : { actions: null }),
        estimatedBytes: Math.max(entry.estimatedBytes, eventsBytes + capped.bytes),
      };
    }
    hotCacheSet(normalized.sessionId, normalized, false);
    adopted = true;
  }
  const evicted = enforceHotCacheLru();
  const toDelete = [...staleOrForeignIds, ...evicted];
  if (toDelete.length > 0) {
    for (const id of toDelete) pendingDeletes.add(id);
    scheduleFlush();
  }
  if (adopted) notifyHydrated();
}

/**
 * Hydrate the hot in-memory mirror from IndexedDB. Safe to call on app boot
 * (non-blocking, idempotent, no-op when IndexedDB is unavailable).
 */
export function hydrateCloudTranscriptDiskCache(): Promise<void> {
  if (!canUseIndexedDb()) return Promise.resolve();
  if (hydratedGeneration === cacheGeneration) return Promise.resolve();
  if (hydrationInFlight) return hydrationInFlight;
  const generation = cacheGeneration;
  const run = (async () => {
    const db = await openDatabase();
    if (!db || generation !== cacheGeneration) return;
    try {
      const raw = await requestResult(
        db.transaction(ENTRIES_STORE, "readonly").objectStore(ENTRIES_STORE).getAll(),
      ) as unknown[];
      if (generation !== cacheGeneration) return;
      const valid = Array.isArray(raw) ? raw.filter(isValidStoredEntry) : [];
      hydratedGeneration = generation;
      adoptHydratedEntries(valid, currentAccountOwner());
    } catch (error) {
      // Best-effort hydration: ignore corrupted/unavailable IndexedDB.
      warnDiskCacheIssue("indexeddb_hydrate_failed", error);
    }
  })();
  hydrationInFlight = run;
  return run.finally(() => {
    if (hydrationInFlight === run) hydrationInFlight = null;
  });
}

/**
 * Synchronous, side-effect-free lookup into the hot in-memory mirror.
 * Safe to call during React render for 0 ms paint without skeleton flashes.
 */
export function peekCloudTranscriptDiskCache(
  sessionId: string | null | undefined,
): CloudTranscriptDiskCacheEntry | null {
  if (!sessionId) return null;
  if (currentAccountOwner().kind === "signed-out") return null;
  return hotCache.get(sessionId) ?? null;
}

/**
 * Touch LRU recency for a session (call outside render, e.g. on open/read).
 */
export function touchCloudTranscriptDiskCache(sessionId: string | null | undefined): CloudTranscriptDiskCacheEntry | null {
  if (!sessionId) return null;
  if (pendingStreamingWrites.has(sessionId)) {
    flushPendingCloudTranscriptStreamingWrites(sessionId);
  }
  const existing = hotCache.get(sessionId);
  if (!existing) return null;
  const touched: CloudTranscriptDiskCacheEntry = {
    ...existing,
    lastAccessedAtMs: Date.now(),
  };
  hotCacheSet(sessionId, touched, true);
  return touched;
}

/**
 * Drain deferred streaming writes into `hotCache` + IndexedDB queue.
 * Called automatically on turn-end, chat switch / `touchCloudTranscriptDiskCache`,
 * `visibilitychange`, `pagehide`, `beforeunload`, and every 1,500 ms while streaming.
 */
export function flushPendingCloudTranscriptStreamingWrites(sessionId?: string): void {
  if (sessionId) {
    const pending = pendingStreamingWrites.get(sessionId);
    if (!pending) return;
    pendingStreamingWrites.delete(sessionId);
    if (pendingStreamingWrites.size === 0) clearStreamingWriteTimer();
    const wrote = writeCloudTranscriptDiskCache(sessionId, pending);
    if (!wrote) deleteCloudTranscriptDiskCache(sessionId);
    return;
  }
  clearStreamingWriteTimer();
  if (pendingStreamingWrites.size === 0) return;
  const batch = [...pendingStreamingWrites.entries()];
  pendingStreamingWrites.clear();
  for (const [id, input] of batch) {
    const wrote = writeCloudTranscriptDiskCache(id, input);
    if (!wrote) deleteCloudTranscriptDiskCache(id);
  }
}

/**
 * Throttled disk-cache mirror for active streaming frames (1,500 ms trailing).
 * RAM `agentChatSessionViewCacheBySessionId` already guarantees 0 ms paint
 * during streaming; deferring disk-cache sanitization off rAF avoids running
 * depth-5 scrubs & byte sums 30x/sec per streaming tile. Turn-end (`turnActive: false`),
 * first write for an uncached session, chat switch, and page hide flush immediately.
 */
export function scheduleCloudTranscriptDiskCacheStreamingWrite(
  sessionId: string,
  input: CloudTranscriptDiskCacheWriteInput,
): boolean {
  if (!sessionId || !Array.isArray(input.events) || input.events.length === 0) {
    pendingStreamingWrites.delete(sessionId);
    return false;
  }
  if (currentAccountOwner().kind === "signed-out") return false;
  if (!input.turnActive || !hotCache.has(sessionId)) {
    pendingStreamingWrites.delete(sessionId);
    if (pendingStreamingWrites.size === 0) clearStreamingWriteTimer();
    return writeCloudTranscriptDiskCache(sessionId, input);
  }
  pendingStreamingWrites.set(sessionId, input);
  if (streamingWriteTimer == null) {
    const scheduledGen = cacheGeneration;
    streamingWriteTimer = setTimeout(() => {
      streamingWriteTimer = null;
      if (scheduledGen !== cacheGeneration) return;
      flushPendingCloudTranscriptStreamingWrites();
    }, STREAMING_DISK_WRITE_THROTTLE_MS);
  }
  return true;
}

/**
 * Write or update a cloud/remote session in the hot mirror immediately and
 * schedule a coalesced async IndexedDB write.
 */
export function writeCloudTranscriptDiskCache(
  sessionId: string,
  input: CloudTranscriptDiskCacheWriteInput,
): boolean {
  if (!sessionId || !Array.isArray(input.events) || input.events.length === 0) return false;
  const owner = currentAccountOwner();
  if (owner.kind === "signed-out") return false;

  const existing = hotCache.get(sessionId);
  const previousActions = existing?.actions ?? inMemoryActionsCache.get(sessionId)?.actions ?? null;
  const mergedActions = input.actions !== undefined
    ? normalizeCachedActions({ ...(previousActions ?? {}), ...(input.actions ?? {}) })
    : previousActions;
  const actionsBytes = estimateJsonBytes(mergedActions);
  const fitted = fitEventsToCaps(
    input.events,
    input.historyCursor ?? null,
    input.headTrimmed === true,
    actionsBytes,
  );
  if (fitted.events.length === 0) return false;

  const now = Date.now();
  const mergedModel = normalizeModel(input.model ?? existing?.model ?? null);
  const rawTailEndOffset = input.tailEndOffset === undefined ? existing?.tailEndOffset : input.tailEndOffset;
  const rawHistoryGeneration = input.historyGeneration === undefined ? existing?.historyGeneration : input.historyGeneration;
  const rawRouteKey = input.routeKey === undefined ? existing?.routeKey : input.routeKey;
  const tailEndOffset = typeof rawTailEndOffset === "number" && Number.isSafeInteger(rawTailEndOffset) && rawTailEndOffset >= 0
    ? rawTailEndOffset
    : null;
  const historyGeneration = typeof rawHistoryGeneration === "number" && Number.isSafeInteger(rawHistoryGeneration)
    ? rawHistoryGeneration
    : null;
  const routeKey = typeof rawRouteKey === "string" && rawRouteKey.trim()
    ? rawRouteKey.trim()
    : null;
  const entry: CloudTranscriptDiskCacheEntry = {
    sessionId,
    accountId: owner.kind === "user" ? owner.userId : null,
    events: fitted.events,
    turnActive: input.turnActive === true,
    historyCursor: fitted.historyCursor,
    headTrimmed: fitted.headTrimmed,
    ...(tailEndOffset != null && historyGeneration != null
      ? { tailEndOffset, historyGeneration, ...(routeKey ? { routeKey } : {}) }
      : {}),
    ...(input.source ? { source: input.source } : {}),
    model: mergedModel,
    ...(mergedActions ? { actions: mergedActions } : {}),
    updatedAtMs: input.updatedAtMs ?? now,
    lastAccessedAtMs: now,
    estimatedBytes: fitted.estimatedBytes,
  };

  pendingStreamingWrites.delete(sessionId);
  hotCacheSet(sessionId, entry, true);
  pendingDeletes.delete(sessionId);
  const evicted = enforceHotCacheLru();
  for (const id of evicted) {
    pendingWrites.delete(id);
    pendingDeletes.add(id);
  }
  // Only persist to IndexedDB when we know the owning userId (or in unauth mock
  // environments where account status isn't wired; `onAccountScope` still drops
  // mismatched records if an account later signs in).
  if (hotCache.has(sessionId) && owner.kind === "user") {
    pendingWrites.set(sessionId, entry);
    scheduleFlush();
  } else if (evicted.length > 0) {
    scheduleFlush();
  }
  return true;
}

/** Update only the cached model/config metadata of an already-cached session. */
export function updateCloudTranscriptDiskCacheModel(
  sessionId: string,
  model: CloudTranscriptCachedModel | null | undefined,
): void {
  if (!sessionId || !model) return;
  const existing = hotCache.get(sessionId);
  if (!existing) return;
  const merged = normalizeModel({ ...existing.model, ...model });
  if (!merged) return;
  const pendingStreaming = pendingStreamingWrites.get(sessionId);
  if (pendingStreaming) {
    pendingStreamingWrites.set(sessionId, { ...pendingStreaming, model: merged });
  }
  const updated: CloudTranscriptDiskCacheEntry = {
    ...existing,
    model: merged,
    updatedAtMs: Date.now(),
  };
  hotCacheSet(sessionId, updated, false);
  const owner = currentAccountOwner();
  if (owner.kind === "user") {
    pendingWrites.set(sessionId, updated);
    scheduleFlush();
  }
}

/** Update last-known Chat Actions metadata for a session (memory + disk when cached). */
export function updateCloudTranscriptDiskCacheActions(
  sessionId: string,
  patch: CloudTranscriptCachedActions | null | undefined,
): void {
  if (!sessionId || !patch) return;
  const owner = currentAccountOwner();
  if (owner.kind === "signed-out") return;
  const existing = hotCache.get(sessionId);
  const previous = existing?.actions ?? inMemoryActionsCache.get(sessionId)?.actions ?? null;
  const merged = normalizeCachedActions({ ...(previous ?? {}), ...patch });
  if (!merged && !previous) return;
  const prevJson = previous ? JSON.stringify(previous) : "";
  const nextJson = merged ? JSON.stringify(merged) : "";
  // Avoid rewriting memory or scheduling IndexedDB flushes when nothing changed.
  if (prevJson === nextJson) return;
  const oldBytes = prevJson ? new TextEncoder().encode(prevJson).byteLength : 0;
  const newBytes = nextJson ? new TextEncoder().encode(nextJson).byteLength : 0;
  const accountId = owner.kind === "user" ? owner.userId : null;
  if (merged) {
    setInMemoryActions(sessionId, accountId, merged, newBytes);
  } else {
    deleteInMemoryActions(sessionId);
  }
  if (!existing) return;
  const pendingStreaming = pendingStreamingWrites.get(sessionId);
  if (pendingStreaming) {
    pendingStreamingWrites.set(sessionId, { ...pendingStreaming, actions: merged });
  }
  const nextEstimatedBytes = Math.max(0, existing.estimatedBytes - oldBytes + newBytes);
  const refitted = nextEstimatedBytes > limits.maxBytesPerSession
    ? fitEventsToCaps(existing.events, existing.historyCursor, existing.headTrimmed, newBytes)
    : null;
  const updated: CloudTranscriptDiskCacheEntry = {
    ...existing,
    ...(refitted ? { events: refitted.events, historyCursor: refitted.historyCursor, headTrimmed: refitted.headTrimmed } : {}),
    actions: merged,
    estimatedBytes: refitted ? refitted.estimatedBytes : nextEstimatedBytes,
    updatedAtMs: Date.now(),
  };
  hotCacheSet(sessionId, updated, false);
  const evicted = enforceHotCacheLru();
  for (const id of evicted) { pendingWrites.delete(id); pendingDeletes.add(id); }
  if (hotCache.has(sessionId) && owner.kind === "user") {
    pendingWrites.set(sessionId, updated);
    scheduleFlush();
  } else if (evicted.length > 0) {
    scheduleFlush();
  }
}

/** Remove a deleted/archived session from both the hot mirror and IndexedDB. */
export function deleteCloudTranscriptDiskCache(sessionId: string | null | undefined): void {
  if (!sessionId) return;
  pendingStreamingWrites.delete(sessionId);
  if (pendingStreamingWrites.size === 0) clearStreamingWriteTimer();
  deleteInMemoryActions(sessionId);
  hotCacheDelete(sessionId);
  pendingWrites.delete(sessionId);
  pendingDeletes.add(sessionId);
  scheduleFlush();
}

async function clearIndexedDbStore(generation: number): Promise<void> {
  const db = await openDatabase();
  if (!db) return;
  try {
    const tx = db.transaction(ENTRIES_STORE, "readwrite");
    tx.objectStore(ENTRIES_STORE).clear();
    await transactionDone(tx);
  } catch (error) {
    // Best effort: account-switch clear never throws.
    warnDiskCacheIssue("indexeddb_clear_failed", error);
  }
  if (generation === cacheGeneration) hydratedGeneration = generation;
}

/** Wipe all cached cloud transcripts from memory and IndexedDB (sign-out / account switch). */
export function clearCloudTranscriptDiskCache(): void {
  cacheGeneration += 1;
  consecutiveFlushFailures = 0;
  clearStreamingWriteTimer();
  pendingStreamingWrites.clear();
  if (flushTimer != null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  hotCacheClear();
  inMemoryActionsCache.clear();
  inMemoryActionsTotalBytes = 0;
  pendingHydratedEntries = null;
  pendingWrites.clear();
  pendingDeletes.clear();
  hydratedGeneration = null;
  hydrationInFlight = null;
  // Always attempt an IndexedDB wipe on sign-out / account switch even if an
  // earlier quota or open error disabled writes (`diskDisabled`).
  if (typeof indexedDB !== "undefined") {
    diskDisabled = false;
    void clearIndexedDbStore(cacheGeneration);
  }
  notifyHydrated();
}

// Reconcile pending hydrated entries once accountScope() first resolves, or
// re-persist entries written right before the account id arrived.
onAccountScope((next, previous) => {
  if (previous === undefined) {
    const owner = currentAccountOwner();
    if (pendingHydratedEntries) {
      adoptHydratedEntries(pendingHydratedEntries, owner);
    }
    if (owner.kind === "user") {
      let queued = false;
      for (const [sessionId, entry] of hotCache) {
        if (entry.accountId === null) {
          const tagged: CloudTranscriptDiskCacheEntry = { ...entry, accountId: owner.userId };
          hotCacheSet(sessionId, tagged, false);
          pendingWrites.set(sessionId, tagged);
          queued = true;
        }
      }
      for (const [sessionId, entry] of inMemoryActionsCache) {
        if (entry.accountId === null) {
          inMemoryActionsCache.set(sessionId, { accountId: owner.userId, actions: entry.actions, bytes: entry.bytes });
        }
      }
      if (queued) scheduleFlush();
    } else if (owner.kind === "signed-out") {
      clearCloudTranscriptDiskCache();
    }
    return;
  }
  // Account switch or sign-out is also handled by `registerAccountOwnedCache`
  // below; clearing here guarantees disk cleanup even if listeners run first.
  if (next !== previous) {
    clearCloudTranscriptDiskCache();
  }
});

registerAccountOwnedCache("cloudTranscriptDiskCache", clearCloudTranscriptDiskCache);

// Best-effort flush on page hide / visibility hidden / unload so recently viewed cloud chats survive reloads.
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("pagehide", () => {
    void flushCloudTranscriptDiskWrites();
  });
  window.addEventListener("beforeunload", () => {
    void flushCloudTranscriptDiskWrites();
  });
}
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      void flushCloudTranscriptDiskWrites();
    }
  });
}

/** Test-only hooks for configuring tight LRU/byte limits and resetting module state. */
export function configureCloudTranscriptDiskCacheForTests(
  overrides: CloudTranscriptDiskCacheLimits | null,
): void {
  limits = overrides ? { ...DEFAULT_LIMITS, ...overrides } : { ...DEFAULT_LIMITS };
}

export function resetCloudTranscriptDiskCacheForTests(): void {
  limits = { ...DEFAULT_LIMITS };
  diskDisabled = false;
  dbPromise = null;
  warnedIssueKinds.clear();
  clearCloudTranscriptDiskCache();
}

export function cloudTranscriptDiskCacheStatsForTests(): {
  sessionCount: number;
  totalBytes: number;
  sessionIdsOldestFirst: string[];
  diskDisabled: boolean;
} {
  return {
    sessionCount: hotCache.size,
    totalBytes: hotCacheTotalBytes,
    sessionIdsOldestFirst: [...hotCache.keys()],
    diskDisabled,
  };
}
