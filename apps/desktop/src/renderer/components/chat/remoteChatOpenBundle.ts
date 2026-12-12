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
const pendingBundledSummaryByKey = new Map<string, Promise<BundledSummarySeed>>();
const cachedBundledSummaryByKey = new Map<string, CachedBundledSummary>();

// Lightweight shared recent-history mirror + in-flight coordinator so sibling
// consumers (such as `useChatToolActivity` in the Tools Sidebar) reuse
// `AgentChatPane`'s already-fetched events instead of firing a duplicate
// 256 KB `getEventHistory` RPC on chat open.
const MAX_SHARED_HISTORY_ENTRIES = 16;
const recentChatHistoryByKey = new Map<string, readonly AgentChatEventEnvelope[]>();
const pendingChatHistoryByKey = new Map<string, Promise<readonly AgentChatEventEnvelope[] | null>>();

function bundledKey(pinKey: string | null | undefined, sessionId: string): string {
  return `${pinKey ?? "__local__"}::${sessionId}`;
}

export function publishRecentChatHistoryEvents(
  pinKey: string | null | undefined,
  sessionId: string,
  events: readonly AgentChatEventEnvelope[],
): void {
  if (!sessionId) return;
  const key = bundledKey(pinKey, sessionId);
  recentChatHistoryByKey.delete(key);
  recentChatHistoryByKey.set(key, events);
  while (recentChatHistoryByKey.size > MAX_SHARED_HISTORY_ENTRIES) {
    const oldest = recentChatHistoryByKey.keys().next().value;
    if (oldest === undefined) break;
    recentChatHistoryByKey.delete(oldest);
  }
}

export function peekRecentChatHistoryEvents(
  pinKey: string | null | undefined,
  sessionId: string,
): readonly AgentChatEventEnvelope[] | null {
  if (!sessionId) return null;
  return recentChatHistoryByKey.get(bundledKey(pinKey, sessionId)) ?? null;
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

registerAccountOwnedCache("remoteChatOpenBundle", () => {
  openBundleUnsupportedPinKeys.clear();
  pendingBundledSummaryByKey.clear();
  cachedBundledSummaryByKey.clear();
  recentChatHistoryByKey.clear();
  pendingChatHistoryByKey.clear();
});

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
  openBundleUnsupportedPinKeys.clear();
  pendingBundledSummaryByKey.clear();
  cachedBundledSummaryByKey.clear();
  recentChatHistoryByKey.clear();
  pendingChatHistoryByKey.clear();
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
  // non-resume opens to fetch history + summary + AI status + project config +
  // slash commands together; older brains fall back to `getEventHistory`.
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
        includeSummary,
        includeAiStatus,
        includeProjectConfig,
        includeSlashCommands,
      }, chatPin);
      if (bundle?.history) {
        if (isReadStillOwned(chatPin.key, accountStamp)) {
          if (includeSummary && bundle.summary !== undefined) {
            const summaryValue = bundle.summary ?? null;
            cachedBundledSummaryByKey.set(summaryKey, {
              summary: summaryValue,
              expiresAt: Date.now() + BUNDLED_SUMMARY_TTL_MS,
            });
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
    ...(resumeFrom ? { afterOffset: resumeFrom.offset, historyGeneration: resumeFrom.generation } : {}),
  }, chatPin);
}
