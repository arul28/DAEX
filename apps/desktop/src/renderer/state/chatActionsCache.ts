/**
 * Dedicated per-(account, chat) cache of last-known Chat Actions state
 * (goal, schedules, fallback chain, side chat, parent, account, proof).
 *
 * Separate from `cloudTranscriptDiskCache` with its own 512 KiB oldest-out LRU
 * budget so action metadata never touches, refits, or shrinks transcripts and
 * never serializes while text streams.
 */

import type {
  AgentChatScheduledWorkItem,
  AgentChatSessionSummary,
  ComputerUseArtifactLink,
  ComputerUseArtifactView,
  ComputerUseOwnerSnapshot,
} from "../../shared/types";
import type { AgentChatFallbackChain, AgentChatFallbackChainState } from "../../shared/chatFallbackChain";
import { registerAccountOwnedCache } from "./accountOwnedCaches";
import { accountScope, onAccountScope, type AccountScope } from "./accountScopedStorage";

export type ChatActionsCachedAccount = {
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

export type ChatActionsCachedData = NullableSummaryActions & {
  account?: ChatActionsCachedAccount | null;
  proofArtifacts?: ComputerUseArtifactView[] | null;
  goalTruncated?: boolean;
  truncatedScheduleIds?: string[];
};

type CacheEntry = { sessionId: string; accountId: string | null; actions: ChatActionsCachedData; bytes: number; updatedAtMs: number };

const DB_NAME = "ade-chat-actions-cache-v1";
const STORE_NAME = "entries";
const MAX_TOTAL_BYTES = 512 * 1024;
const MAX_ENTRY_BYTES = 32 * 1024;
const MAX_PROOF_ITEMS = 40;
const MAX_SCHEDULE_ITEMS = 30;
const MAX_DISPLAY_CHARS = 512;
const MAX_SHORT_CHARS = 256;
const MAX_PROOF_META_BYTES = 1_024;
const WRITE_COALESCE_MS = 350;

const SENSITIVE_KEYS = new Set(["secretValue", "authToken", "accessToken", "refreshToken", "apiKey", "password"]);
const ACTION_ID_KEYS = ["orchestrationParentSessionId", "parentIdentityKey", "parentBotId", "sideChatSessionId", "instanceId", "credentialId"] as const;
const ACTION_SUMMARY_KEYS = [
  ...ACTION_ID_KEYS, "orchestrationParentReachable", "spawnKind", "fallbackChain", "fallbackChainState",
  "sideChatTurnsBehind", "codexGoal", "claudeGoal", "chatGoal", "scheduledWork", "scheduledWorkPaused",
] as const;

const entries = new Map<string, CacheEntry>();
const jsonBySession = new Map<string, string>();
let totalBytes = 0;

/** O(1) reference-equality guards so streaming never serializes unchanged action data. */
const lastSummaryRefs = new Map<string, readonly unknown[]>();
const lastProofArtifactsRef = new Map<string, readonly ComputerUseArtifactView[] | null>();
const lastAccountSignature = new Map<string, string>();

const pendingWrites = new Map<string, CacheEntry>();
const pendingDeletes = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let dbPromise: Promise<IDBDatabase | null> | null = null;
let diskDisabled = false;
let cacheGeneration = 0;
let hydratedGeneration: number | null = null;
let hydrationInFlight: Promise<void> | null = null;
let pendingHydrated: CacheEntry[] | null = null;
let revision = 0;
const listeners = new Set<() => void>();

const notify = () => { revision += 1; for (const l of listeners) { try { l(); } catch { /* ignore */ } } };
export const chatActionsCacheRevision = (): number => revision;
export function subscribeChatActionsCache(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function currentOwner(): { kind: "user"; userId: string } | { kind: "signed-out" } | { kind: "unknown" } {
  const scope: AccountScope = accountScope();
  return typeof scope === "string" && scope.length > 0 ? { kind: "user", userId: scope } : scope === null ? { kind: "signed-out" } : { kind: "unknown" };
}

const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;

function scrub(value: unknown, depth: number): unknown {
  if (depth <= 0 || value == null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => scrub(item, depth - 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) if (!SENSITIVE_KEYS.has(k)) out[k] = scrub(v, depth - 1);
  return out;
}

function clipDisplay(value: unknown, max = MAX_DISPLAY_CHARS): { text: string | null; truncated: boolean } {
  if (typeof value !== "string") return { text: null, truncated: false };
  const t = value.trim();
  return !t ? { text: null, truncated: false } : t.length > max ? { text: t.slice(0, max), truncated: true } : { text: t, truncated: false };
}

function compactProofArtifacts(artifacts: readonly ComputerUseArtifactView[] | null | undefined): ComputerUseArtifactView[] | null {
  if (!Array.isArray(artifacts) || !artifacts.length) return null;
  return artifacts.slice(0, MAX_PROOF_ITEMS).map((a) => {
    const uri = typeof a.uri === "string" ? a.uri.trim() : "";
    const uriTooLong = uri.length > MAX_DISPLAY_CHARS;
    const meta: Record<string, unknown> = uriTooLong || a.metadata?.truncatedAddress === true ? { truncatedAddress: true } : {};
    if (a.metadata && typeof a.metadata === "object") {
      for (const k of ["turnId", "kind", "provenance", "sourcePath", "sourceUri", "absolutePath"]) {
        if (!(k in a.metadata)) continue;
        const cleaned = scrub((a.metadata as Record<string, unknown>)[k], 3);
        const val = typeof cleaned === "string" ? clipDisplay(cleaned).text : cleaned;
        if (val != null && utf8Bytes(JSON.stringify({ ...meta, [k]: val })) <= MAX_PROOF_META_BYTES) meta[k] = val;
      }
    }
    return {
      ...a,
      backendName: clipDisplay(a.backendName, 64).text ?? a.backendName,
      sourceToolName: clipDisplay(a.sourceToolName, 64).text,
      originalType: clipDisplay(a.originalType, 64).text,
      title: clipDisplay(a.title, MAX_SHORT_CHARS).text ?? "Proof",
      description: clipDisplay(a.description, MAX_SHORT_CHARS).text,
      uri: uriTooLong ? uri.slice(0, MAX_DISPLAY_CHARS) : uri,
      mimeType: clipDisplay(a.mimeType, 64).text,
      metadata: meta,
      links: Array.isArray(a.links) ? a.links.slice(0, 4).map((l: ComputerUseArtifactLink) => ({ ...l, metadata: null })) : [],
      reviewNote: clipDisplay(a.reviewNote, MAX_SHORT_CHARS).text,
    };
  });
}

function normalizeAndFit(raw: ChatActionsCachedData | null | undefined): { actions: ChatActionsCachedData; json: string; bytes: number } | null {
  if (!raw || typeof raw !== "object") return null;
  const out: ChatActionsCachedData = {};
  let goalTruncated = raw.goalTruncated === true;
  for (const key of ACTION_ID_KEYS) { const v = clipDisplay(raw[key], 128).text; if (v) out[key] = v; }
  if (typeof raw.orchestrationParentReachable === "boolean") out.orchestrationParentReachable = raw.orchestrationParentReachable;
  if (raw.spawnKind === "subagent" || raw.spawnKind === "peer") out.spawnKind = raw.spawnKind;
  if (raw.fallbackChain) out.fallbackChain = scrub(raw.fallbackChain, 4) as AgentChatFallbackChain;
  if (raw.fallbackChainState) out.fallbackChainState = scrub(raw.fallbackChainState, 4) as AgentChatFallbackChainState;
  if (typeof raw.sideChatTurnsBehind === "number" && Number.isFinite(raw.sideChatTurnsBehind)) out.sideChatTurnsBehind = Math.max(0, Math.floor(raw.sideChatTurnsBehind));
  if (raw.codexGoal) {
    const g = scrub(raw.codexGoal, 4) as NonNullable<ChatActionsCachedData["codexGoal"]>;
    const obj = clipDisplay(g.objective);
    if (obj.truncated) goalTruncated = true;
    out.codexGoal = { ...g, objective: obj.text ?? "" };
  }
  if (raw.claudeGoal) {
    const g = scrub(raw.claudeGoal, 4) as NonNullable<ChatActionsCachedData["claudeGoal"]>;
    const cond = clipDisplay(g.condition);
    if (cond.truncated) goalTruncated = true;
    out.claudeGoal = { ...g, condition: cond.text ?? "", ...(g.lastReason ? { lastReason: clipDisplay(g.lastReason, MAX_SHORT_CHARS).text ?? undefined } : {}) };
  }
  if (raw.chatGoal) {
    const g = scrub(raw.chatGoal, 4) as NonNullable<ChatActionsCachedData["chatGoal"]>;
    const obj = clipDisplay(g.objective);
    if (obj.truncated) goalTruncated = true;
    out.chatGoal = { ...g, objective: obj.text ?? "", ...(g.currentWork ? { currentWork: clipDisplay(g.currentWork, MAX_SHORT_CHARS).text } : {}), ...(g.lastReason ? { lastReason: clipDisplay(g.lastReason, MAX_SHORT_CHARS).text } : {}) };
  }
  if (goalTruncated) out.goalTruncated = true;
  if (Array.isArray(raw.scheduledWork) && raw.scheduledWork.length) {
    const truncatedIds: string[] = [];
    out.scheduledWork = raw.scheduledWork.slice(-MAX_SCHEDULE_ITEMS).map((item) => {
      const s = scrub(item, 3) as AgentChatScheduledWorkItem;
      const prompt = clipDisplay(s.prompt);
      if (prompt.truncated) truncatedIds.push(s.id);
      return {
        ...s,
        title: clipDisplay(s.title, MAX_SHORT_CHARS).text ?? "",
        prompt: prompt.text ?? "",
        ...(s.reason !== undefined ? { reason: clipDisplay(s.reason, MAX_SHORT_CHARS).text ?? undefined } : {}),
        ...(s.outcomeSummary !== undefined ? { outcomeSummary: clipDisplay(s.outcomeSummary, MAX_SHORT_CHARS).text ?? undefined } : {}),
      };
    });
    const mergedTruncated = [...new Set([...(raw.truncatedScheduleIds ?? []), ...truncatedIds])].filter((id) => out.scheduledWork!.some((i) => i.id === id));
    if (mergedTruncated.length) out.truncatedScheduleIds = mergedTruncated;
  }
  if (typeof raw.scheduledWorkPaused === "boolean") out.scheduledWorkPaused = raw.scheduledWorkPaused;
  if (raw.account) {
    const primary = clipDisplay(raw.account.primary, MAX_SHORT_CHARS).text;
    const provider = clipDisplay(raw.account.provider, 64).text;
    if (primary && provider) {
      const inst = clipDisplay(raw.account.instanceId, 128).text;
      const cred = clipDisplay(raw.account.credentialId, 128).text;
      out.account = { provider, ...(inst ? { instanceId: inst } : {}), ...(cred ? { credentialId: cred } : {}), primary, detail: clipDisplay(raw.account.detail).text ?? "" };
    }
  }
  const proof = compactProofArtifacts(raw.proofArtifacts);
  if (proof) out.proofArtifacts = proof;

  // Enforce hard 32 KiB per-entry ceiling — never accept an oversized remainder.
  const measure = () => { const json = JSON.stringify(out); return { json, bytes: utf8Bytes(json) }; };
  let measured = measure();
  for (const [key, fromEnd] of [["proofArtifacts", false], ["scheduledWork", true]] as const) {
    while (measured.bytes > MAX_ENTRY_BYTES && out[key]?.length) {
      const next = Math.floor(out[key]!.length / 2);
      if (next === 0) delete out[key];
      else out[key] = (fromEnd ? out[key]!.slice(-next) : out[key]!.slice(0, next)) as never;
      measured = measure();
    }
  }
  if (measured.bytes > MAX_ENTRY_BYTES) {
    delete out.proofArtifacts; delete out.scheduledWork; delete out.truncatedScheduleIds; delete out.fallbackChain; delete out.fallbackChainState;
    measured = measure();
  }
  return measured.bytes <= MAX_ENTRY_BYTES && Object.keys(out).length > 0 ? { actions: out, json: measured.json, bytes: measured.bytes } : null;
}

function setEntry(entry: CacheEntry, json: string): string[] {
  const prev = entries.get(entry.sessionId);
  if (prev) { totalBytes = Math.max(0, totalBytes - prev.bytes); entries.delete(entry.sessionId); }
  entries.set(entry.sessionId, entry);
  jsonBySession.set(entry.sessionId, json);
  totalBytes += entry.bytes;
  const evicted: string[] = [];
  while (totalBytes > MAX_TOTAL_BYTES) {
    const oldest = entries.keys().next().value as string | undefined;
    if (!oldest || oldest === entry.sessionId) break;
    const dropped = entries.get(oldest);
    entries.delete(oldest); jsonBySession.delete(oldest);
    if (dropped) totalBytes = Math.max(0, totalBytes - dropped.bytes);
    evicted.push(oldest);
  }
  return evicted;
}

const canUseIdb = () => !diskDisabled && typeof indexedDB !== "undefined" && typeof indexedDB?.open === "function";
function openDb(): Promise<IDBDatabase | null> {
  if (!canUseIdb()) return Promise.resolve(null);
  dbPromise ??= new Promise<IDBDatabase | null>((resolve) => {
    let req: IDBOpenDBRequest;
    try { req = indexedDB.open(DB_NAME, 1); } catch { diskDisabled = true; resolve(null); return; }
    req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(STORE_NAME)) req.result.createObjectStore(STORE_NAME, { keyPath: "sessionId" }); };
    req.onsuccess = () => { req.result.onversionchange = () => { req.result.close(); dbPromise = null; }; resolve(req.result); };
    req.onerror = req.onblocked = () => { dbPromise = null; resolve(null); };
  });
  return dbPromise;
}

function scheduleFlush(): void {
  if (flushTimer != null || !canUseIdb()) return;
  flushTimer = setTimeout(() => { flushTimer = null; void flushDisk(); }, WRITE_COALESCE_MS);
}

async function flushDisk(): Promise<void> {
  if (!pendingWrites.size && !pendingDeletes.size) return;
  const gen = cacheGeneration;
  const writes = [...pendingWrites.values()];
  const deletes = [...pendingDeletes];
  pendingWrites.clear(); pendingDeletes.clear();
  const db = await openDb();
  if (!db || gen !== cacheGeneration) return;
  try {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    for (const id of deletes) store.delete(id);
    for (const entry of writes) store.put(entry);
    await new Promise<void>((res, rej) => { tx.oncomplete = () => res(); tx.onerror = tx.onabort = () => rej(tx.error); });
  } catch { /* best-effort persistence */ }
}

function adoptHydrated(raw: readonly CacheEntry[], owner: ReturnType<typeof currentOwner>): void {
  if (owner.kind === "signed-out") { pendingHydrated = null; return; }
  if (owner.kind === "unknown") { pendingHydrated = [...raw]; return; }
  pendingHydrated = null;
  let changed = false;
  for (const record of [...raw].sort((a, b) => (a.updatedAtMs || 0) - (b.updatedAtMs || 0))) {
    if (!record?.sessionId || !record.actions) continue;
    if (record.accountId !== owner.userId) { pendingDeletes.add(record.sessionId); continue; }
    if (entries.has(record.sessionId)) continue;
    const json = JSON.stringify(record.actions);
    const bytes = typeof record.bytes === "number" && record.bytes > 0 ? record.bytes : utf8Bytes(json);
    if (bytes > MAX_ENTRY_BYTES) { pendingDeletes.add(record.sessionId); continue; }
    for (const id of setEntry({ ...record, bytes }, json)) pendingDeletes.add(id);
    changed = true;
  }
  if (pendingDeletes.size) scheduleFlush();
  if (changed) notify();
}

export function hydrateChatActionsCache(): void {
  if (!canUseIdb() || hydratedGeneration === cacheGeneration || hydrationInFlight) return;
  const gen = cacheGeneration;
  hydrationInFlight = (async () => {
    const db = await openDb();
    if (!db || gen !== cacheGeneration) return;
    try {
      const req = db.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).getAll();
      const rows = await new Promise<CacheEntry[]>((res, rej) => {
        req.onsuccess = () => res(Array.isArray(req.result) ? (req.result as CacheEntry[]) : []);
        req.onerror = () => rej(req.error);
      });
      if (gen === cacheGeneration) { hydratedGeneration = gen; adoptHydrated(rows, currentOwner()); }
    } catch { /* ignore */ }
  })().finally(() => { hydrationInFlight = null; });
}

function patchCachedActions(sessionId: string, patch: ChatActionsCachedData): void {
  const owner = currentOwner();
  if (owner.kind === "signed-out") return;
  const existing = entries.get(sessionId);
  const merged = normalizeAndFit({ ...(existing?.actions ?? {}), ...patch });
  if (!merged) {
    if (!existing) return;
    entries.delete(sessionId); jsonBySession.delete(sessionId);
    totalBytes = Math.max(0, totalBytes - existing.bytes);
    pendingWrites.delete(sessionId); pendingDeletes.add(sessionId);
    scheduleFlush();
    return;
  }
  if (jsonBySession.get(sessionId) === merged.json) return;
  const entry: CacheEntry = { sessionId, accountId: owner.kind === "user" ? owner.userId : null, actions: merged.actions, bytes: merged.bytes, updatedAtMs: Date.now() };
  const evicted = setEntry(entry, merged.json);
  for (const id of evicted) { pendingWrites.delete(id); pendingDeletes.add(id); }
  pendingDeletes.delete(sessionId);
  if (entries.has(sessionId) && owner.kind === "user") { pendingWrites.set(sessionId, entry); scheduleFlush(); }
  else if (evicted.length) scheduleFlush();
}

export function recordChatActionsSummary(sessionId: string, summary: AgentChatSessionSummary): void {
  const refs = ACTION_SUMMARY_KEYS.map((key) => summary[key]);
  const prev = lastSummaryRefs.get(sessionId);
  if (prev && prev.every((v, i) => Object.is(v, refs[i]))) return;
  lastSummaryRefs.set(sessionId, refs);
  const patch: Record<string, unknown> = { goalTruncated: false, truncatedScheduleIds: [] };
  for (const key of ACTION_SUMMARY_KEYS) patch[key] = summary[key] === undefined ? null : summary[key];
  patchCachedActions(sessionId, patch as ChatActionsCachedData);
}

export function recordChatActionsProof(sessionId: string, snapshot: ComputerUseOwnerSnapshot): void {
  const artifacts = snapshot.artifacts ?? null;
  if (lastProofArtifactsRef.get(sessionId) === artifacts) return;
  lastProofArtifactsRef.set(sessionId, artifacts);
  patchCachedActions(sessionId, { proofArtifacts: artifacts });
}

export function recordChatActionsAccount(sessionId: string, account: ChatActionsCachedAccount): void {
  const sig = `${account.provider}\0${account.instanceId ?? ""}\0${account.credentialId ?? ""}\0${account.primary}\0${account.detail}`;
  if (lastAccountSignature.get(sessionId) === sig) return;
  lastAccountSignature.set(sessionId, sig);
  patchCachedActions(sessionId, { account });
}

export function peekCachedChatActions(sessionId: string | null | undefined): ChatActionsCachedData | null {
  if (!sessionId) return null;
  const owner = currentOwner();
  if (owner.kind === "signed-out") return null;
  hydrateChatActionsCache();
  const entry = entries.get(sessionId);
  if (!entry || (owner.kind === "user" && entry.accountId !== null && entry.accountId !== owner.userId)) return null;
  return entry.actions;
}

export function cachedActionsSummaryFields(actions: ChatActionsCachedData | null | undefined): Partial<AgentChatSessionSummary> {
  if (!actions) return {};
  const out: Record<string, unknown> = {};
  for (const key of ACTION_SUMMARY_KEYS) if (actions[key] != null) out[key] = actions[key];
  return out as Partial<AgentChatSessionSummary>;
}

export function clearChatActionsCache(): void {
  cacheGeneration += 1;
  if (flushTimer != null) { clearTimeout(flushTimer); flushTimer = null; }
  entries.clear(); jsonBySession.clear(); totalBytes = 0;
  lastSummaryRefs.clear(); lastProofArtifactsRef.clear(); lastAccountSignature.clear();
  pendingWrites.clear(); pendingDeletes.clear(); pendingHydrated = null;
  hydratedGeneration = null; hydrationInFlight = null;
  if (typeof indexedDB !== "undefined") {
    diskDisabled = false;
    const gen = cacheGeneration;
    void openDb().then((db) => {
      if (!db) return;
      try { const tx = db.transaction(STORE_NAME, "readwrite"); tx.objectStore(STORE_NAME).clear(); tx.oncomplete = () => { if (gen === cacheGeneration) hydratedGeneration = gen; }; } catch { /* ignore */ }
    });
  }
  notify();
}

onAccountScope((next, previous) => {
  if (previous === undefined) {
    const owner = currentOwner();
    if (pendingHydrated) adoptHydrated(pendingHydrated, owner);
    if (owner.kind === "user") {
      let queued = false;
      for (const [id, entry] of entries) {
        if (entry.accountId === null) {
          const tagged = { ...entry, accountId: owner.userId };
          entries.set(id, tagged); pendingWrites.set(id, tagged); queued = true;
        }
      }
      if (queued) scheduleFlush();
    } else if (owner.kind === "signed-out") clearChatActionsCache();
    return;
  }
  if (next !== previous) clearChatActionsCache();
});

registerAccountOwnedCache("chatActionsCache", clearChatActionsCache);

export const chatActionsCacheStatsForTests = () => ({ count: entries.size, totalBytes, sessionIds: [...entries.keys()] });
export const resetChatActionsCacheForTests = () => clearChatActionsCache();
