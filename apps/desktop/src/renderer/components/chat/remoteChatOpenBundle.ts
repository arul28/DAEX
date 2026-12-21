import type {
  AgentChatEventEnvelope,
  AgentChatEventHistorySnapshot,
  AgentChatOpenBundleArgs,
  AgentChatOpenBundleResult,
  AgentChatSessionSummary,
  OpenProjectBinding,
} from "../../../shared/types";
import {
  peekAgentChatSlashCommandsCache,
  registerPendingAgentChatSlashCommandsSeed,
  seedAgentChatSlashCommandsCache,
} from "../../lib/agentChatSlashCommandsCache";
import {
  isAiStatusInFlight,
  peekAiStatusCached,
  registerPendingAiStatusSeed,
  seedAiStatusCache,
} from "../../lib/aiDiscoveryCache";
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

type BundledSummarySeed = { hit: true; summary: AgentChatSessionSummary | null } | { hit: false };
type CachedBundledSummary = { summary: AgentChatSessionSummary | null; expiresAt: number };

const BUNDLED_SUMMARY_TTL_MS = 5_000;
const MAX_CACHED_BUNDLED_SUMMARIES = 32;
const pendingBundledSummaryByKey = new Map<string, Promise<BundledSummarySeed>>();
const cachedBundledSummaryByKey = new Map<string, CachedBundledSummary>();

// Lightweight shared recent-history mirror + in-flight coordinator so sibling
// consumers (such as `useChatToolActivity` in the Tools Sidebar) reuse
// `AgentChatPane`'s already-fetched tail events instead of firing a duplicate
// 256 KB `getEventHistory` RPC on chat open.
const MAX_SHARED_HISTORY_ENTRIES = 16;
const MAX_SHARED_HISTORY_EVENTS = 200;
const RECENT_HISTORY_TTL_MS = 2_000;
const OPEN_HISTORY_FRESH_MS = 5_000;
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
  recentChatHistoryByKey.delete(key);
  recentChatHistoryByKey.set(key, {
    events: tail,
    connectionMark,
    freshUntil: Date.now() + OPEN_HISTORY_FRESH_MS,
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

type OpeningHistory = { snapshot: AgentChatEventHistorySnapshot; summary?: AgentChatSessionSummary | null };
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
      return { hit: true, summary: cached.summary };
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

export function clearCachedBundledSummary(
  sessionId: string,
  pin: OpenProjectBinding | null | undefined,
): void {
  if (!sessionId || !pin) return;
  cachedBundledSummaryByKey.delete(bundledKey(pin.key, sessionId));
}

function storeCachedBundledSummary(key: string, summary: AgentChatSessionSummary | null): void {
  const now = Date.now();
  for (const [existingKey, entry] of cachedBundledSummaryByKey) {
    if (entry.expiresAt <= now) cachedBundledSummaryByKey.delete(existingKey);
  }
  cachedBundledSummaryByKey.delete(key);
  cachedBundledSummaryByKey.set(key, {
    summary,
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
  includeSummary?: boolean;
  onSummary?: (summary: AgentChatSessionSummary | null) => void;
}): Promise<AgentChatEventHistorySnapshot> {
  const { api, chatPin, sessionId, laneId, projectRoot, maxEvents, maxBytes, resumeFrom } = args;
  // On a live remote/awake-cloud pin, try the single-RTT `chat.openBundle` on
  // non-resume opens. Keep sibling cache readers parked until history
  // returns, then let them load any missing discovery data independently.
  // Older brains fall back to `getEventHistory`.
  if (
    !resumeFrom
    && chatPin?.kind === "remote"
    && !isAccountAnsweredPin(chatPin)
    && typeof api.openBundle === "function"
    && !openBundleUnsupportedPinKeys.has(chatPin.key)
  ) {
    const accountStamp = accountReadStamp();
    // Match `resolveAiStatusRuntimeScope`: foreign chats key AI status by the
    // remote pin's own rootPath rather than the local tab's projectRoot.
    const aiStatusProjectRoot = chatPin.rootPath || projectRoot;
    const includeAiStatus = !peekAiStatusCached(aiStatusProjectRoot, chatPin)
      && !isAiStatusInFlight(aiStatusProjectRoot, chatPin);
    const includeProjectConfig = Boolean(projectRoot) && !peekProjectConfigCached(projectRoot, chatPin);
    const slashArgs = { projectRoot, sessionId };
    const includeSlashCommands = !peekAgentChatSlashCommandsCache(slashArgs, chatPin);
    const includeSummary = args.includeSummary !== false;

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
    const cleanups: Array<() => void> = [];
    if (includeAiStatus) {
      cleanups.push(registerPendingAiStatusSeed({
        projectRoot: aiStatusProjectRoot,
        pin: chatPin,
        pending: pendingSeed,
      }));
    }
    if (includeProjectConfig) {
      cleanups.push(registerPendingProjectConfigSeed({
        projectRoot,
        pin: chatPin,
        pending: pendingSeed,
      }));
    }
    if (includeSlashCommands) {
      cleanups.push(registerPendingAgentChatSlashCommandsSeed(slashArgs, chatPin, pendingSeed));
    }

    let summaryResolved = false;
    try {
      const bundle = await api.openBundle({
        sessionId,
        ...(laneId ? { laneId } : {}),
        maxEvents,
        maxBytes,
        includeLeadingMessage: true,
        includeSummary,
        // The host awaits every requested field before returning any events.
        includeAiStatus: false,
        includeProjectConfig: false,
        includeSlashCommands: false,
      }, chatPin);
      if (bundle?.history) {
        if (isReadStillOwned(chatPin.key, accountStamp)) {
          if (includeSummary && bundle.summary !== undefined) {
            const summaryValue = bundle.summary ?? null;
            storeCachedBundledSummary(summaryKey, summaryValue);
            args.onSummary?.(summaryValue);
            resolvePendingSummary({ hit: true, summary: summaryValue });
            summaryResolved = true;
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
      if (!summaryResolved) {
        resolvePendingSummary({ hit: false });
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
  }, chatPin);
}
