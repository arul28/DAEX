import type {
  AgentChatEventEnvelope,
  AgentChatEventHistorySnapshot,
  AgentChatOpenBundleArgs,
  AgentChatOpenBundleResult,
  AgentChatSessionSummary,
  OpenProjectBinding,
} from "../../../shared/types";
import type { ChatThreadComment } from "../../../shared/threadComments";
import type { ClockReading } from "./hostClock";
import { nextChatReadSequence } from "../../lib/agentChatSessionListCache";
import { seedAgentChatSlashCommandsCache } from "../../lib/agentChatSlashCommandsCache";
import { seedAiStatusCache } from "../../lib/aiDiscoveryCache";
import {
  peekProjectConfigCached,
  registerPendingProjectConfigSeed,
  seedProjectConfigCache,
} from "../../lib/projectConfigCache";
import { agentChatEventIdentityKey } from "../../../shared/chatHistoryMerge";
import { isAccountAnsweredPin } from "../../../shared/adeCloud/binding";
import { isReadStillOwned, registerAccountOwnedCache } from "../../state/accountOwnedCaches";
import { accountReadStamp } from "../../state/accountScopedStorage";

// Remote pins whose host brain rejected `chat.openBundle` as an unknown/unexposed
// action. Cleared on sign-out / account switch so a reconnected or upgraded brain
// is probed fresh.
const openBundleUnsupportedPinKeys = new Set<string>();

/** `seq`: when its read was sent (`nextChatReadSequence`), so it never passes for a newer one. */
type BundledSummarySeed = { hit: true; summary: AgentChatSessionSummary | null; seq: number } | { hit: false };
type BundledThreadCommentsSeed = { hit: true; comments: ChatThreadComment[] } | { hit: false };
type BundledConsumeOptions = { connectionMark?: string; allowCachedReuse?: boolean };
type BundledSeedResult<T> = { hit: true; value: T; seq: number } | { hit: false };
type CachedBundledEntry<T> = { value: T; seq: number; expiresAt: number; connectionMark?: string; consumed?: boolean };
type PendingBundledEntry<T> = {
  seq: number;
  connectionMark?: string;
  promise: Promise<BundledSeedResult<T>>;
  cachedEntry: CachedBundledEntry<T> | null;
  miss: () => void;
};

const BUNDLED_SUMMARY_TTL_MS = 5_000;
const MAX_CACHED_BUNDLED_SUMMARIES = 32;

function normalizeConnectionMark(mark: string | undefined): string | undefined {
  const trimmed = mark?.trim();
  return trimmed ? trimmed : undefined;
}

/** `reusable`: whether a value already taken may answer again. */
function createBundledSeedStore<T>(reusable: (value: T) => boolean = () => true) {
  const pendingByKey = new Map<string, PendingBundledEntry<T>>();
  const cachedByKey = new Map<string, CachedBundledEntry<T>>();

  const store = (key: string, value: T, seq: number, connectionMark?: string): CachedBundledEntry<T> => {
    const now = Date.now();
    for (const [existingKey, entry] of cachedByKey) {
      if (entry.expiresAt <= now) cachedByKey.delete(existingKey);
    }
    cachedByKey.delete(key);
    const cachedEntry: CachedBundledEntry<T> = {
      value,
      seq,
      expiresAt: now + BUNDLED_SUMMARY_TTL_MS,
      ...(connectionMark ? { connectionMark } : {}),
    };
    cachedByKey.set(key, cachedEntry);
    while (cachedByKey.size > MAX_CACHED_BUNDLED_SUMMARIES) {
      const oldest = cachedByKey.keys().next().value;
      if (oldest === undefined) break;
      cachedByKey.delete(oldest);
    }
    return cachedEntry;
  };

  const begin = (key: string, seq: number, rawConnectionMark?: string) => {
    const connectionMark = normalizeConnectionMark(rawConnectionMark);
    cachedByKey.delete(key);
    pendingByKey.get(key)?.miss();

    let resolvePromise = (_result: BundledSeedResult<T>): void => {};
    const promise = new Promise<BundledSeedResult<T>>((resolve) => {
      resolvePromise = resolve;
    });
    let settled = false;
    const miss = (): void => {
      if (settled) return;
      settled = true;
      resolvePromise({ hit: false });
    };
    const entry: PendingBundledEntry<T> = { seq, connectionMark, promise, cachedEntry: null, miss };
    pendingByKey.set(key, entry);

    return {
      /** Stores and resolves only if this pending token is still the active entry for `key`. */
      resolve(value: T): boolean {
        if (settled || pendingByKey.get(key) !== entry) {
          miss();
          return false;
        }
        entry.cachedEntry = store(key, value, seq, connectionMark);
        settled = true;
        resolvePromise({ hit: true, value, seq });
        return true;
      },
      finish(): void {
        if (pendingByKey.get(key) === entry) {
          pendingByKey.delete(key);
        }
        miss();
      },
    };
  };

  const consume = async (key: string, options?: BundledConsumeOptions): Promise<BundledSeedResult<T>> => {
    const requestedMark = normalizeConnectionMark(options?.connectionMark);
    const pending = pendingByKey.get(key);
    if (pending && pending.connectionMark === requestedMark) {
      const result = await pending.promise.catch((): BundledSeedResult<T> => ({ hit: false }));
      if (!result.hit) return { hit: false };
      const stored = cachedByKey.get(key);
      if (!pending.cachedEntry || stored !== pending.cachedEntry) return { hit: false };
      if (stored.expiresAt <= Date.now()) {
        cachedByKey.delete(key);
        return { hit: false };
      }
      if (stored.connectionMark && reusable(stored.value)) stored.consumed = true;
      else cachedByKey.delete(key);
      return result;
    }

    const cached = cachedByKey.get(key);
    if (!cached) return { hit: false };
    if (cached.expiresAt <= Date.now()) {
      cachedByKey.delete(key);
      return { hit: false };
    }
    if (cached.connectionMark !== requestedMark) return { hit: false };
    if (!cached.consumed) {
      if (cached.connectionMark && reusable(cached.value)) cached.consumed = true;
      else cachedByKey.delete(key);
      return { hit: true, value: cached.value, seq: cached.seq };
    }
    if (options?.allowCachedReuse !== false && Boolean(cached.connectionMark)) {
      return { hit: true, value: cached.value, seq: cached.seq };
    }
    return { hit: false };
  };

  const invalidate = (key: string): void => {
    const pending = pendingByKey.get(key);
    if (pending) {
      pendingByKey.delete(key);
      pending.miss();
    }
    cachedByKey.delete(key);
  };

  /** Forget what a read sent before `seq` brought, or will bring. */
  const invalidateOlderThan = (key: string, seq: number): void => {
    const pending = pendingByKey.get(key);
    if (pending && pending.seq < seq) {
      pendingByKey.delete(key);
      pending.miss();
    }
    const cached = cachedByKey.get(key);
    if (cached && cached.seq < seq) cachedByKey.delete(key);
  };

  /** The host pushed the whole value: it replaces what a read sent before brought, or will bring. */
  const replace = (key: string, value: T, connectionMark: string): void => {
    invalidate(key);
    store(key, value, nextChatReadSequence(), connectionMark);
  };

  const clear = (): void => {
    for (const pending of pendingByKey.values()) pending.miss();
    pendingByKey.clear();
    cachedByKey.clear();
  };

  return { begin, consume, invalidate, invalidateOlderThan, replace, clear };
}

// No summary can be a failed read on the computer: the retry has to ask it again.
const bundledSummaryStore = createBundledSeedStore<AgentChatSessionSummary | null>((summary) => summary != null);
const bundledThreadCommentsStore = createBundledSeedStore<ChatThreadComment[]>();

// Lightweight shared recent-history mirror + in-flight coordinator so sibling
// consumers (such as `useChatToolActivity` in the Tools Sidebar) reuse
// `AgentChatPane`'s already-fetched tail events instead of firing a duplicate
// 256 KB `getEventHistory` RPC on chat open.
const MAX_SHARED_HISTORY_ENTRIES = 16;
const MAX_SHARED_HISTORY_EVENTS = 200;
const RECENT_HISTORY_TTL_MS = 2_000;
const OPEN_HISTORY_FRESH_MS = 5_000;
const SAVED_HISTORY_MARK_PREFIX = "saved:";
/**
 * A sleeping DAEX Cloud chat's saved copy encodes `(lastSeq, updatedAt)` into
 * its `saved:...` connection mark. While that mark is unchanged, the saved
 * copy is immutable, so rapid and medium-interval switches can stay fresh
 * without re-fetching over HTTPS every time.
 */
const SAVED_COPY_HISTORY_FRESH_MS = 60_000;

export function savedChatHistoryConnectionMark(
  readMachineKey: string,
  lastSeq: number,
  updatedAt: number,
): string {
  if (lastSeq <= 0 && updatedAt <= 0) return "";
  return `${SAVED_HISTORY_MARK_PREFIX}${readMachineKey}:${lastSeq}:${updatedAt}`;
}

export function isSavedChatHistoryConnectionMark(mark: string | undefined): boolean {
  return Boolean(mark && mark.startsWith(SAVED_HISTORY_MARK_PREFIX));
}
type RecentChatHistoryEntry = {
  connectionMark?: string;
  freshUntil: number;
  events: readonly AgentChatEventEnvelope[];
  expiresAt: number;
};
const recentChatHistoryByKey = new Map<string, RecentChatHistoryEntry>();
const pendingChatHistoryByKey = new Map<string, Promise<readonly AgentChatEventEnvelope[] | null>>();

function bundledKey(pinKey: string | null | undefined, sessionId: string): string {
  return `${pinKey ?? "__local__"}::${sessionId}`;
}

export function sliceSharedChatHistoryEvents(
  events: readonly AgentChatEventEnvelope[],
): readonly AgentChatEventEnvelope[] {
  return events.length > MAX_SHARED_HISTORY_EVENTS
    ? events.slice(-MAX_SHARED_HISTORY_EVENTS)
    : events;
}

export function publishRecentChatHistoryEvents(
  pinKey: string | null | undefined,
  sessionId: string,
  events: readonly AgentChatEventEnvelope[],
  connectionMark?: string,
): readonly AgentChatEventEnvelope[] {
  const tail = sliceSharedChatHistoryEvents(events);
  if (!sessionId) return tail;
  const key = bundledKey(pinKey, sessionId);
  const freshWindowMs = isSavedChatHistoryConnectionMark(connectionMark)
    ? SAVED_COPY_HISTORY_FRESH_MS
    : OPEN_HISTORY_FRESH_MS;
  recentChatHistoryByKey.delete(key);
  recentChatHistoryByKey.set(key, {
    events: tail,
    connectionMark,
    freshUntil: Date.now() + freshWindowMs,
    expiresAt: Date.now() + RECENT_HISTORY_TTL_MS,
  });
  while (recentChatHistoryByKey.size > MAX_SHARED_HISTORY_ENTRIES) {
    const oldest = recentChatHistoryByKey.keys().next().value;
    if (oldest === undefined) break;
    recentChatHistoryByKey.delete(oldest);
  }
  return tail;
}

// A short freshness window covers rapid tab switches. Reconnects, a
// different cached tail, live invalidation and account changes all bypass it.
export function remoteHistoryFreshMs(
  pinKey: string,
  sessionId: string,
  connectionMark: string,
  events: readonly AgentChatEventEnvelope[],
): number {
  const entry = recentChatHistoryByKey.get(bundledKey(pinKey, sessionId));
  if (!connectionMark || entry?.connectionMark !== connectionMark || !events.length) return 0;
  const remaining = entry.freshUntil - Date.now();
  if (remaining <= 0) return 0;
  if (entry.events.at(-1) === events.at(-1)) return remaining;
  // A restored transcript can be a structured clone. In that case require
  // the entire shared tail to match, including payloads (sequence numbers
  // restart across provider runs). A shorter window can hide a gap.
  const start = events.length - entry.events.length;
  if (start < 0 || !entry.events.length) return 0;
  for (let i = entry.events.length - 1; i >= 0; i--) {
    const held = entry.events[i]!;
    const restored = events[start + i]!;
    if (held !== restored && (held.sessionId !== restored.sessionId
      || agentChatEventIdentityKey(held) !== agentChatEventIdentityKey(restored))) return 0;
  }
  return remaining;
}

type OpeningHistory = { snapshot: AgentChatEventHistorySnapshot; /** When the read was sent, by this window's clock. */ askedAt: ClockReading; summary?: AgentChatSessionSummary | null };
const openingReads = new Map<string, Promise<OpeningHistory>>();

export function shareOpeningHistory(key: string, read: () => Promise<OpeningHistory>): Promise<OpeningHistory> {
  const pending = openingReads.get(key);
  if (pending) return pending;
  const task = read().finally(() => {
    if (openingReads.get(key) === task) openingReads.delete(key);
  });
  openingReads.set(key, task);
  return task;
}

export function invalidateRecentChatHistoryEvents(
  pinKey: string | null | undefined,
  sessionId: string,
): void {
  if (!sessionId) return;
  const key = bundledKey(pinKey, sessionId);
  recentChatHistoryByKey.delete(key);
  bundledSummaryStore.invalidate(key);
  bundledThreadCommentsStore.invalidate(key);
}

export function peekRecentChatHistoryEvents(
  pinKey: string | null | undefined,
  sessionId: string,
): readonly AgentChatEventEnvelope[] | null {
  if (!sessionId) return null;
  const key = bundledKey(pinKey, sessionId);
  const entry = recentChatHistoryByKey.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    if (entry.freshUntil <= Date.now()) recentChatHistoryByKey.delete(key);
    return null;
  }
  return entry.events;
}

export function registerPendingChatHistoryRead(
  pinKey: string | null | undefined,
  sessionId: string,
  pending: Promise<readonly AgentChatEventEnvelope[] | null>,
): () => void {
  if (!sessionId) return () => undefined;
  const key = bundledKey(pinKey, sessionId);
  pendingChatHistoryByKey.set(key, pending);
  return () => {
    if (pendingChatHistoryByKey.get(key) === pending) {
      pendingChatHistoryByKey.delete(key);
    }
  };
}

export function getPendingChatHistoryRead(
  pinKey: string | null | undefined,
  sessionId: string,
): Promise<readonly AgentChatEventEnvelope[] | null> | null {
  if (!sessionId) return null;
  return pendingChatHistoryByKey.get(bundledKey(pinKey, sessionId)) ?? null;
}

export async function consumePendingOpenBundleSummary(
  sessionId: string,
  pin: OpenProjectBinding | null | undefined,
  options?: BundledConsumeOptions,
): Promise<BundledSummarySeed> {
  if (!sessionId || !pin) return { hit: false };
  const result = await bundledSummaryStore.consume(bundledKey(pin.key, sessionId), options);
  return result.hit ? { hit: true, summary: result.value, seq: result.seq } : { hit: false };
}

/** Forget the bundled summary, and the one a request already out will bring. */
export function clearCachedBundledSummary(
  sessionId: string,
  pin: OpenProjectBinding | null | undefined,
): void {
  if (!sessionId || !pin) return;
  bundledSummaryStore.invalidate(bundledKey(pin.key, sessionId));
}

/** A read sent at `seq` was shown: a bundle asked for before it must not come back over it. */
export function clearBundledSummaryOlderThan(
  sessionId: string,
  pin: OpenProjectBinding | null | undefined,
  seq: number,
): void {
  if (!sessionId || !pin) return;
  bundledSummaryStore.invalidateOlderThan(bundledKey(pin.key, sessionId), seq);
}

/** Forget the bundled thread comments, and the list a request already out will bring. */
export function clearCachedBundledThreadComments(
  sessionId: string,
  pin: OpenProjectBinding | null | undefined,
): void {
  if (!sessionId || !pin) return;
  bundledThreadCommentsStore.invalidate(bundledKey(pin.key, sessionId));
}

/**
 * The comment lists one live chat feed pushes. Each is the host's whole list
 * (an empty one too), so a quick return shows it instead of asking again. It
 * is kept only while this feed runs, for the account it started under and the
 * connection it came over; any other list only drops what was kept.
 */
export function createThreadCommentFeed(
  pin: OpenProjectBinding | null | undefined,
  connectionMarkNow: (targetId: string) => string,
): { take: (sessionId: string, comments: ChatThreadComment[]) => void; stop: () => void } {
  const accountStamp = accountReadStamp();
  let running = true;
  return {
    take(sessionId, comments) {
      if (!sessionId || !pin) return;
      const key = bundledKey(pin.key, sessionId);
      const connectionMark = running && pin.kind === "remote" && isReadStillOwned(pin.key, accountStamp)
        ? normalizeConnectionMark(connectionMarkNow(pin.targetId))
        : undefined;
      if (connectionMark) bundledThreadCommentsStore.replace(key, comments, connectionMark);
      else bundledThreadCommentsStore.invalidate(key);
    },
    stop() {
      running = false;
    },
  };
}

export async function consumePendingOpenBundleThreadComments(
  sessionId: string,
  pin: OpenProjectBinding | null | undefined,
  options?: BundledConsumeOptions,
): Promise<BundledThreadCommentsSeed> {
  if (!sessionId || !pin) return { hit: false };
  const result = await bundledThreadCommentsStore.consume(bundledKey(pin.key, sessionId), options);
  return result.hit ? { hit: true, comments: result.value } : { hit: false };
}

function clearRemoteChatOpenBundleCaches(): void {
  openBundleUnsupportedPinKeys.clear();
  bundledSummaryStore.clear();
  bundledThreadCommentsStore.clear();
  recentChatHistoryByKey.clear();
  openingReads.clear();
  pendingChatHistoryByKey.clear();
}

registerAccountOwnedCache("remoteChatOpenBundle", clearRemoteChatOpenBundleCaches);

const UNSUPPORTED_OPEN_BUNDLE_RE =
  /not callable|not exposed|not available|is unavailable|unsupported|unknown action/i;

export function isOpenBundleUnsupportedError(error: unknown): boolean {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (code === "unsupported_action" || code === "unknown_action") return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return UNSUPPORTED_OPEN_BUNDLE_RE.test(message);
}

export function resetOpenBundleUnsupportedPinsForTests(): void {
  clearRemoteChatOpenBundleCaches();
}

export type RemoteChatOpenBundleApi = {
  openBundle?: (
    args: AgentChatOpenBundleArgs,
    pin: OpenProjectBinding,
  ) => Promise<AgentChatOpenBundleResult | null>;
  getEventHistory: (
    args: {
      sessionId: string;
      maxEvents: number;
      maxBytes: number;
      includeLeadingMessage?: boolean;
      afterOffset?: number;
      historyGeneration?: number;
      supersessionScope?: string;
    },
    pin: OpenProjectBinding,
  ) => Promise<AgentChatEventHistorySnapshot>;
};

export async function readChatHistoryWithRemoteOpenBundle(args: {
  api: RemoteChatOpenBundleApi;
  chatPin: OpenProjectBinding;
  sessionId: string;
  laneId?: string | null;
  projectRoot?: string | null;
  maxEvents: number;
  maxBytes: number;
  resumeFrom: { offset: number; generation?: number } | null;
  supersessionScope?: string;
  includeSummary?: boolean;
  connectionMark?: string;
  onSummary?: (summary: AgentChatSessionSummary | null) => void;
}): Promise<AgentChatEventHistorySnapshot> {
  const { api, chatPin, sessionId, laneId, projectRoot, maxEvents, maxBytes, resumeFrom, supersessionScope, connectionMark } = args;
  // On a live remote/awake-cloud pin, use the single-RTT `chat.openBundle` for
  // both cold opens and `afterOffset` delta resumes. Include only zero-cost
  // synchronous host fields (`summary`, `projectConfig`, `threadComments`) so
  // history is never stalled by slow CLI discovery probes, and never park
  // `aiStatus` / `slashCommands` behind an openBundle that doesn't fetch them.
  // Older brains that lack `chat.openBundle` fall back to `getEventHistory`,
  // and older brains that omit `threadComments` or `afterOffset` fall back
  // transparently to standalone `listThreadComments` / full snapshot merge.
  if (
    chatPin?.kind === "remote"
    && !isAccountAnsweredPin(chatPin)
    && typeof api.openBundle === "function"
    && !openBundleUnsupportedPinKeys.has(chatPin.key)
  ) {
    const accountStamp = accountReadStamp();
    // Match `resolveAiStatusRuntimeScope`: foreign chats key AI status by the
    // remote pin's own rootPath rather than the local tab's projectRoot.
    const aiStatusProjectRoot = chatPin.rootPath || projectRoot;
    const includeProjectConfig = Boolean(projectRoot) && !peekProjectConfigCached(projectRoot, chatPin);
    const slashArgs = { projectRoot, sessionId };
    const includeSummary = args.includeSummary !== false;
    const includeThreadComments = true;

    let resolvePendingSeed = (): void => {};
    const pendingSeed = new Promise<void>((resolve) => {
      resolvePendingSeed = resolve;
    });
    const summaryKey = bundledKey(chatPin.key, sessionId);
    const summarySeq = nextChatReadSequence();
    const pendingSummary = includeSummary
      ? bundledSummaryStore.begin(summaryKey, summarySeq, connectionMark)
      : null;
    const pendingThreadComments = bundledThreadCommentsStore.begin(summaryKey, summarySeq, connectionMark);

    const cleanups: Array<() => void> = [];
    if (includeProjectConfig) {
      cleanups.push(registerPendingProjectConfigSeed({
        projectRoot,
        pin: chatPin,
        pending: pendingSeed,
      }));
    }

    try {
      const bundle = await api.openBundle({
        sessionId,
        ...(laneId ? { laneId } : {}),
        maxEvents,
        maxBytes,
        includeLeadingMessage: true,
        ...(resumeFrom ? { afterOffset: resumeFrom.offset, historyGeneration: resumeFrom.generation } : {}),
        ...(supersessionScope ? { supersessionScope } : {}),
        includeSummary,
        includeThreadComments,
        // Fast synchronous read on the host; bundle when uncached to save an RTT.
        includeProjectConfig,
        // Slow async CLI discovery probes stay off the openBundle critical path
        // and run concurrently instead of stalling behind history.
        includeAiStatus: false,
        includeSlashCommands: false,
      }, chatPin);
      if (bundle?.history) {
        if (isReadStillOwned(chatPin.key, accountStamp)) {
          if (pendingSummary && bundle.summary !== undefined) {
            const summaryValue = bundle.summary ?? null;
            if (pendingSummary.resolve(summaryValue)) {
              args.onSummary?.(summaryValue);
            }
          }
          if (Array.isArray(bundle.threadComments)) {
            pendingThreadComments.resolve(bundle.threadComments);
          }
          if (bundle.aiStatus) {
            seedAiStatusCache({
              projectRoot: aiStatusProjectRoot,
              pin: chatPin,
              status: bundle.aiStatus,
            });
          }
          if (bundle.projectConfig && projectRoot) {
            seedProjectConfigCache({
              projectRoot,
              pin: chatPin,
              value: bundle.projectConfig,
            });
          }
          if (bundle.slashCommands) {
            seedAgentChatSlashCommandsCache(
              slashArgs,
              chatPin,
              bundle.slashCommands,
            );
          }
        }
        return bundle.history;
      }
      if (!isReadStillOwned(chatPin.key, accountStamp)) {
        return { sessionId, events: [], truncated: false, unavailable: true };
      }
    } catch (bundleError) {
      if (!isReadStillOwned(chatPin.key, accountStamp)) throw bundleError;
      if (isOpenBundleUnsupportedError(bundleError)) {
        openBundleUnsupportedPinKeys.add(chatPin.key);
      }
    } finally {
      pendingSummary?.finish();
      pendingThreadComments.finish();
      for (const cleanup of cleanups) cleanup();
      resolvePendingSeed();
    }
  }
  return api.getEventHistory({
    sessionId,
    maxEvents,
    maxBytes,
    includeLeadingMessage: true,
    ...(resumeFrom ? { afterOffset: resumeFrom.offset, historyGeneration: resumeFrom.generation } : {}),
    ...(supersessionScope ? { supersessionScope } : {}),
  }, chatPin);
}
