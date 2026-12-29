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
type CachedBundledSummary = { summary: AgentChatSessionSummary | null; seq: number; expiresAt: number };
type BundledThreadCommentsSeed = { hit: true; comments: ChatThreadComment[] } | { hit: false };
type CachedBundledThreadComments = { comments: ChatThreadComment[]; expiresAt: number };

const BUNDLED_SUMMARY_TTL_MS = 5_000;
const MAX_CACHED_BUNDLED_SUMMARIES = 32;
const pendingBundledSummaryByKey = new Map<string, Promise<BundledSummarySeed>>();
const cachedBundledSummaryByKey = new Map<string, CachedBundledSummary>();
/** When a chat's summary last changed: a bundle asked for before that brings the old one. */
const summaryChangedSeqByKey = new Map<string, number>();
const MAX_SUMMARY_CHANGES = 256;
const pendingBundledThreadCommentsByKey = new Map<string, Promise<BundledThreadCommentsSeed>>();
const cachedBundledThreadCommentsByKey = new Map<string, CachedBundledThreadComments>();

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
  recentChatHistoryByKey.delete(bundledKey(pinKey, sessionId));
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
): Promise<BundledSummarySeed> {
  if (!sessionId || !pin) return { hit: false };
  const key = bundledKey(pin.key, sessionId);
  const cached = cachedBundledSummaryByKey.get(key);
  if (cached) {
    cachedBundledSummaryByKey.delete(key);
    if (cached.expiresAt > Date.now()) {
      return { hit: true, summary: cached.summary, seq: cached.seq };
    }
  }
  const pending = pendingBundledSummaryByKey.get(key);
  if (!pending) return { hit: false };
  const result = await pending.catch((): BundledSummarySeed => ({ hit: false }));
  if (result.hit) {
    cachedBundledSummaryByKey.delete(key);
  }
  return result;
}

/** Forget the bundled summary, and the one a request already out will bring. */
export function clearCachedBundledSummary(
  sessionId: string,
  pin: OpenProjectBinding | null | undefined,
): void {
  if (!sessionId || !pin) return;
  const key = bundledKey(pin.key, sessionId);
  cachedBundledSummaryByKey.delete(key);
  summaryChangedSeqByKey.delete(key);
  summaryChangedSeqByKey.set(key, nextChatReadSequence());
  if (summaryChangedSeqByKey.size > MAX_SUMMARY_CHANGES) {
    summaryChangedSeqByKey.delete(summaryChangedSeqByKey.keys().next().value!);
  }
}

export async function consumePendingOpenBundleThreadComments(
  sessionId: string,
  pin: OpenProjectBinding | null | undefined,
): Promise<BundledThreadCommentsSeed> {
  if (!sessionId || !pin) return { hit: false };
  const key = bundledKey(pin.key, sessionId);
  const cached = cachedBundledThreadCommentsByKey.get(key);
  if (cached) {
    cachedBundledThreadCommentsByKey.delete(key);
    if (cached.expiresAt > Date.now()) {
      return { hit: true, comments: cached.comments };
    }
  }
  const pending = pendingBundledThreadCommentsByKey.get(key);
  if (!pending) return { hit: false };
  const result = await pending.catch((): BundledThreadCommentsSeed => ({ hit: false }));
  if (result.hit) {
    cachedBundledThreadCommentsByKey.delete(key);
  }
  return result;
}

function storeCachedBundledThreadComments(key: string, comments: ChatThreadComment[]): void {
  const now = Date.now();
  for (const [existingKey, entry] of cachedBundledThreadCommentsByKey) {
    if (entry.expiresAt <= now) cachedBundledThreadCommentsByKey.delete(existingKey);
  }
  cachedBundledThreadCommentsByKey.delete(key);
  cachedBundledThreadCommentsByKey.set(key, {
    comments,
    expiresAt: now + BUNDLED_SUMMARY_TTL_MS,
  });
  while (cachedBundledThreadCommentsByKey.size > MAX_CACHED_BUNDLED_SUMMARIES) {
    const oldest = cachedBundledThreadCommentsByKey.keys().next().value;
    if (oldest === undefined) break;
    cachedBundledThreadCommentsByKey.delete(oldest);
  }
}

function storeCachedBundledSummary(key: string, summary: AgentChatSessionSummary | null, seq: number): void {
  const now = Date.now();
  for (const [existingKey, entry] of cachedBundledSummaryByKey) {
    if (entry.expiresAt <= now) cachedBundledSummaryByKey.delete(existingKey);
  }
  cachedBundledSummaryByKey.delete(key);
  cachedBundledSummaryByKey.set(key, {
    summary,
    seq,
    expiresAt: now + BUNDLED_SUMMARY_TTL_MS,
  });
  while (cachedBundledSummaryByKey.size > MAX_CACHED_BUNDLED_SUMMARIES) {
    const oldest = cachedBundledSummaryByKey.keys().next().value;
    if (oldest === undefined) break;
    cachedBundledSummaryByKey.delete(oldest);
  }
}

function clearRemoteChatOpenBundleCaches(): void {
  openBundleUnsupportedPinKeys.clear();
  pendingBundledSummaryByKey.clear();
  cachedBundledSummaryByKey.clear();
  pendingBundledThreadCommentsByKey.clear();
  cachedBundledThreadCommentsByKey.clear();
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
  onSummary?: (summary: AgentChatSessionSummary | null) => void;
}): Promise<AgentChatEventHistorySnapshot> {
  const { api, chatPin, sessionId, laneId, projectRoot, maxEvents, maxBytes, resumeFrom, supersessionScope } = args;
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
    let resolvePendingSummary = (_value: BundledSummarySeed): void => {};
    const summaryKey = bundledKey(chatPin.key, sessionId);
    let pendingSummaryPromise: Promise<BundledSummarySeed> | null = null;
    if (includeSummary) {
      pendingSummaryPromise = new Promise<BundledSummarySeed>((resolve) => {
        resolvePendingSummary = resolve;
      });
      pendingBundledSummaryByKey.set(summaryKey, pendingSummaryPromise);
    }
    let resolvePendingThreadComments = (_value: BundledThreadCommentsSeed): void => {};
    const pendingThreadCommentsPromise = new Promise<BundledThreadCommentsSeed>((resolve) => {
      resolvePendingThreadComments = resolve;
    });
    pendingBundledThreadCommentsByKey.set(summaryKey, pendingThreadCommentsPromise);

    const cleanups: Array<() => void> = [];
    if (includeProjectConfig) {
      cleanups.push(registerPendingProjectConfigSeed({
        projectRoot,
        pin: chatPin,
        pending: pendingSeed,
      }));
    }

    const summarySeq = nextChatReadSequence();
    let summaryResolved = false;
    let threadCommentsResolved = false;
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
          const summaryIsOld = (summaryChangedSeqByKey.get(summaryKey) ?? 0) > summarySeq;
          if (includeSummary && bundle.summary !== undefined && !summaryIsOld) {
            const summaryValue = bundle.summary ?? null;
            storeCachedBundledSummary(summaryKey, summaryValue, summarySeq);
            args.onSummary?.(summaryValue);
            resolvePendingSummary({ hit: true, summary: summaryValue, seq: summarySeq });
            summaryResolved = true;
          }
          if (Array.isArray(bundle.threadComments)) {
            storeCachedBundledThreadComments(summaryKey, bundle.threadComments);
            resolvePendingThreadComments({ hit: true, comments: bundle.threadComments });
            threadCommentsResolved = true;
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
    } catch (bundleError) {
      if (isReadStillOwned(chatPin.key, accountStamp) && isOpenBundleUnsupportedError(bundleError)) {
        openBundleUnsupportedPinKeys.add(chatPin.key);
      }
    } finally {
      if (pendingSummaryPromise && pendingBundledSummaryByKey.get(summaryKey) === pendingSummaryPromise) {
        pendingBundledSummaryByKey.delete(summaryKey);
      }
      if (pendingBundledThreadCommentsByKey.get(summaryKey) === pendingThreadCommentsPromise) {
        pendingBundledThreadCommentsByKey.delete(summaryKey);
      }
      if (!summaryResolved) {
        resolvePendingSummary({ hit: false });
      }
      if (!threadCommentsResolved) {
        resolvePendingThreadComments({ hit: false });
      }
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
