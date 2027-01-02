import type { CloudSavedChatProofArgs, CloudSavedChatProofResult } from "../../shared/cloudSavedChats";
import { readChatTurns } from "../../shared/proofDrawerModel";
import { citedProofArtifactIds, PROOF_COMPARE_FENCE_LANGUAGE } from "../../shared/proofCitation";
import type { AgentChatEventEnvelope } from "../../shared/types/chat";
import { registerAccountOwnedCache } from "./accountOwnedCaches";
import { accountReadStamp, accountScope, isAccountReadCurrent, onAccountScope } from "./accountScopedStorage";

/** The saved transcript and the mounted citations share account reads. */
export type SavedProofReachTag = "up" | "rest";

type CachedSavedProofEntry = {
  at: number;
  proof: CloudSavedChatProofResult | null;
  tag: SavedProofReachTag;
  missEpoch: number;
};

type PendingSavedProofRead = {
  promise: Promise<CloudSavedChatProofResult | null>;
  missEpoch: number;
};

const answers = new Map<string, CachedSavedProofEntry>();
const pending = new Map<string, PendingSavedProofRead>();
const reconnectListeners = new Set<() => void>();
const NONE_KEPT_MS = 5 * 60_000;
/** The pictures kept in memory, as data URL characters (about 40 MiB). The oldest go first. */
const KEPT_CHARS = 40 * 1024 * 1024;
/** Stop background prefetch once the cache is 80% full so prefetch never evicts viewed proofs. */
const PREFETCH_SOFT_CAP_CHARS = Math.floor(KEPT_CHARS * 0.8);
/** Maximum newest unique cited proofs prefetched per saved transcript load. */
const SAVED_PROOF_PREFETCH_LIMIT = 6;
/** Maximum concurrent background prefetch reads per transcript load. */
const SAVED_PROOF_PREFETCH_CONCURRENCY = 3;

let keptChars = 0;
let missEpoch = 0;
let cacheGeneration = 0;
let listenersAttached = false;

export function savedChatProofCacheKey(machineKey: string, chatId: string, artifactId: string): string {
  return `${machineKey}\0${chatId}\0${artifactId}`;
}

export function helperSavedProofCacheKey(sessionId: string, artifactId: string): string {
  return `helpers\0${sessionId}\0${artifactId}`;
}

function isBrowserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function ensureReconnectHooks(): void {
  if (listenersAttached) return;
  listenersAttached = true;
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("online", noteSavedProofReconnect);
  }
  onAccountScope((next, previous) => {
    // Boot reads that returned null before account status settled must not stick once signed in.
    if (previous === undefined && next != null) noteSavedProofReconnect();
  });
}

function notifyReconnectListeners(): void {
  for (const listener of reconnectListeners) {
    try {
      listener();
    } catch {
      // Listener errors must not block other subscribers.
    }
  }
}

/**
 * Drop all cached misses (`proof === null`) and advance the reconnect epoch so
 * mounted citations retry and in-flight pre-reconnect misses are not cached.
 * Valid cached pictures (`proof !== null`) are kept.
 */
function noteSavedProofReconnect(): void {
  missEpoch += 1;
  for (const [key, entry] of answers) {
    if (!entry.proof) answers.delete(key);
  }
  notifyReconnectListeners();
}

export function savedProofReconnectEpoch(): number {
  ensureReconnectHooks();
  return missEpoch;
}

export function subscribeSavedProofReconnect(listener: () => void): () => void {
  reconnectListeners.add(listener);
  return () => {
    reconnectListeners.delete(listener);
  };
}

registerAccountOwnedCache("cloud: saved proof pictures", () => {
  cacheGeneration += 1;
  missEpoch += 1;
  answers.clear();
  pending.clear();
  keptChars = 0;
  notifyReconnectListeners();
});

function remember(key: string, proof: CloudSavedChatProofResult | null, tag: SavedProofReachTag, entryMissEpoch: number): void {
  const old = answers.get(key);
  if (old?.proof) keptChars -= old.proof.dataUrl.length;
  answers.delete(key);
  answers.set(key, { at: Date.now(), proof, tag, missEpoch: entryMissEpoch });
  if (proof) keptChars += proof.dataUrl.length;
  for (const [oldest, entry] of answers) {
    if ((keptChars <= KEPT_CHARS && answers.size <= 512) || oldest === key) break;
    if (entry.proof) keptChars -= entry.proof.dataUrl.length;
    answers.delete(oldest);
  }
}

export function cachedSavedChatProof(
  key: string,
  tag: SavedProofReachTag,
): { proof: CloudSavedChatProofResult | null } | null {
  ensureReconnectHooks();
  const entry = answers.get(key);
  if (!entry) return null;
  if (!entry.proof) {
    if (entry.missEpoch !== missEpoch || entry.tag !== tag || Date.now() - entry.at > NONE_KEPT_MS) {
      return null;
    }
  }
  return entry;
}

export function readSavedChatProofCached(
  key: string,
  tag: SavedProofReachTag,
  read: () => Promise<CloudSavedChatProofResult | null>,
  options: { bypassCachedMiss?: boolean } = {},
): Promise<CloudSavedChatProofResult | null> {
  ensureReconnectHooks();
  const known = cachedSavedChatProof(key, tag);
  if (known && (known.proof || !options.bypassCachedMiss)) {
    return Promise.resolve(known.proof);
  }
  const currentMissEpoch = missEpoch;
  const existing = pending.get(key);
  if (existing && existing.missEpoch === currentMissEpoch) {
    return existing.promise;
  }
  const stamp = accountReadStamp();
  const startGeneration = cacheGeneration;
  const entry: PendingSavedProofRead = {
    missEpoch: currentMissEpoch,
    promise: Promise.resolve()
      .then(() => isAccountReadCurrent(stamp) && startGeneration === cacheGeneration ? read() : null)
      .then(
        (proof) => {
          // Another account signed in meanwhile: this picture is not theirs.
          if (!isAccountReadCurrent(stamp) || cacheGeneration !== startGeneration) return null;
          if (proof) {
            remember(key, proof, tag, currentMissEpoch);
          } else if (
            missEpoch === currentMissEpoch
            && !isBrowserOffline()
            && accountScope() !== null
          ) {
            // Never cache misses across reconnects, while offline, or while signed out.
            remember(key, null, tag, currentMissEpoch);
          }
          return proof;
        },
        (error: unknown) => {
          console.warn("[cloud] reading a saved proof failed", error instanceof Error ? error.message : String(error));
          return null;
        },
      )
      .finally(() => {
        if (pending.get(key) === entry) pending.delete(key);
      }),
  };
  pending.set(key, entry);
  return entry.promise;
}

/**
 * Extract up to `limit` unique cited proof artifact IDs from transcript events,
 * newest assistant answers first (matching the bottom-anchored chat viewport).
 */
function extractCitedProofIdsFromEvents(events: readonly AgentChatEventEnvelope[]): string[] {
  // Bound work on a large reopen. Older citations still load on mount.
  const ids = new Set<string>();
  for (const { answerText } of readChatTurns(events.slice(-512)).reverse()) {
    if (!answerText.includes("ade-proof") && !answerText.includes(PROOF_COMPARE_FENCE_LANGUAGE)) continue;
    for (const id of citedProofArtifactIds(answerText)) {
      ids.add(id);
      if (ids.size === SAVED_PROOF_PREFETCH_LIMIT) return [...ids];
    }
  }
  return [...ids];
}

/**
 * Fire-and-forget bounded prefetch of the newest cited proof images/stills for
 * a saved Cloud transcript. Shares `answers` + `pending` with `SavedChatProof`,
 * honors account isolation, respects memory and concurrency caps, and never
 * wakes any computer.
 */
export function prefetchSavedChatProofs(args: {
  machineKey: string | null | undefined;
  chatId: string | null | undefined;
  events: readonly AgentChatEventEnvelope[];
  readProof: ((request: CloudSavedChatProofArgs) => Promise<CloudSavedChatProofResult | null>) | null | undefined;
  tag: SavedProofReachTag;
}): void {
  ensureReconnectHooks();
  const machineKey = args.machineKey?.trim() ?? "";
  const chatId = args.chatId?.trim() ?? "";
  const readProof = args.readProof;
  if (!machineKey || !chatId || typeof readProof !== "function") return;
  if (isBrowserOffline() || accountScope() === null || keptChars >= PREFETCH_SOFT_CAP_CHARS) return;

  const ids = extractCitedProofIdsFromEvents(args.events);
  if (ids.length === 0) return;

  const currentMissEpoch = missEpoch;
  const queue = ids.filter((artifactId) => {
    const key = savedChatProofCacheKey(machineKey, chatId, artifactId);
    if (cachedSavedChatProof(key, args.tag)) return false;
    const existing = pending.get(key);
    return !(existing && existing.missEpoch === currentMissEpoch);
  });
  if (queue.length === 0) return;

  const stamp = accountReadStamp();
  const startGeneration = cacheGeneration;
  let cursor = 0;
  const workerCount = Math.min(SAVED_PROOF_PREFETCH_CONCURRENCY, queue.length);
  const runWorker = async () => {
    while (cursor < queue.length) {
      if (!isAccountReadCurrent(stamp) || cacheGeneration !== startGeneration) return;
      if (isBrowserOffline() || keptChars >= PREFETCH_SOFT_CAP_CHARS) return;
      const artifactId = queue[cursor++]!;
      const key = savedChatProofCacheKey(machineKey, chatId, artifactId);
      await readSavedChatProofCached(key, args.tag, () => readProof({ machineKey, chatId, artifactId }));
    }
  };
  for (let i = 0; i < workerCount; i += 1) {
    void runWorker();
  }
}
