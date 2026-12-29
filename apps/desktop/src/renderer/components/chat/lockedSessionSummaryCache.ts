import type { AgentChatEventEnvelope, AgentChatSessionSummary } from "../../../shared/types/chat";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";
import {
  cachedModelFromSessionSummary,
  deleteCloudTranscriptDiskCache,
  fallbackSessionSummaryFromDiskCache,
  scheduleCloudTranscriptDiskCacheStreamingWrite,
  updateCloudTranscriptDiskCacheModel,
  writeCloudTranscriptDiskCache,
  type CloudTranscriptDiskCacheEntry,
} from "../../state/cloudTranscriptDiskCache";
import { isRemoteOrCloudChatSession } from "../../state/cloudTranscriptPrefetch";

/**
 * Last summary read for each locked chat, kept across pane mounts under its
 * proven machine/account scope (remote pin key or personal scope key), and kept
 * aligned with the persistent cloud transcript disk cache.
 */
const lastLockedSessionSummaryById = new Map<string, AgentChatSessionSummary>();
const LAST_LOCKED_SESSION_SUMMARY_LIMIT = 200;

export function normalizedSummaryScopeKey(scopeKey: string | null | undefined): string | null {
  return typeof scopeKey === "string" && scopeKey.trim().length > 0 ? scopeKey.trim() : null;
}

export function lockedSessionSummaryKey(sessionId: string, scopeKey?: string | null): string {
  const scope = normalizedSummaryScopeKey(scopeKey) ?? "";
  return scope ? `${scope}\0${sessionId}` : sessionId;
}

export function peekRememberedLockedSessionSummary(
  sessionId: string,
  scopeKey?: string | null,
): AgentChatSessionSummary | undefined {
  if (scopeKey) return lastLockedSessionSummaryById.get(lockedSessionSummaryKey(sessionId, scopeKey));
  return lastLockedSessionSummaryById.get(sessionId);
}

export function rememberLockedSessionSummary(
  summary: AgentChatSessionSummary,
  scopeKey?: string | null,
  options?: { persistToDisk?: boolean },
): void {
  const resolvedScope = normalizedSummaryScopeKey(scopeKey);
  const key = lockedSessionSummaryKey(summary.sessionId, resolvedScope);
  lastLockedSessionSummaryById.delete(key);
  lastLockedSessionSummaryById.set(key, summary);
  if (lastLockedSessionSummaryById.size > LAST_LOCKED_SESSION_SUMMARY_LIMIT) {
    const oldest = lastLockedSessionSummaryById.keys().next().value;
    if (oldest != null) lastLockedSessionSummaryById.delete(oldest);
  }
  if (resolvedScope && options?.persistToDisk !== false) {
    updateCloudTranscriptDiskCacheModel(
      summary.sessionId,
      cachedModelFromSessionSummary(summary),
      resolvedScope,
    );
  }
}

export function forgetRememberedLockedSessionSummary(sessionId: string, scopeKey?: string | null): void {
  lastLockedSessionSummaryById.delete(lockedSessionSummaryKey(sessionId, scopeKey));
  lastLockedSessionSummaryById.delete(sessionId);
}

export function clearRememberedLockedSessionSummaries(): void {
  lastLockedSessionSummaryById.clear();
}

registerAccountOwnedCache("lockedSessionSummaries", () => {
  clearRememberedLockedSessionSummaries();
});

/**
 * Keep the persistent cloud disk mirror aligned with `writeAgentChatSessionViewCache`:
 * empty or uncacheable updates clear any older disk snapshot so a stale copy
 * never replaces a newer live view, while oversized remote/cloud transcripts
 * still write their bounded latest tail (trimmed with `headTrimmed: true`).
 */
export function syncCloudTranscriptDiskCacheForView(
  sessionId: string,
  events: AgentChatEventEnvelope[],
  turnActive: boolean,
  historyCursor: number | null,
  headTrimmed: boolean,
  resumeMeta?: { routeKey: string | null; offset: number; generation: number } | null,
  scopeKey?: string | null,
): void {
  if (events.length === 0) {
    deleteCloudTranscriptDiskCache(sessionId);
    return;
  }
  if (!isRemoteOrCloudChatSession(sessionId)) {
    return;
  }
  const resolvedScopeKey = normalizedSummaryScopeKey(scopeKey)
    ?? normalizedSummaryScopeKey(resumeMeta?.routeKey);
  const resumeFields = resumeMeta === undefined
    ? {}
    : resumeMeta === null
      ? { tailEndOffset: null, historyGeneration: null, routeKey: null }
      : {
          tailEndOffset: resumeMeta.offset,
          historyGeneration: resumeMeta.generation,
          routeKey: resumeMeta.routeKey,
        };
  const rememberedSummary = resolvedScopeKey
    ? peekRememberedLockedSessionSummary(sessionId, resolvedScopeKey)
    : undefined;
  const input = {
    events,
    turnActive,
    historyCursor,
    headTrimmed: historyCursor == null && headTrimmed,
    ...resumeFields,
    ...(resolvedScopeKey ? { routeKey: resolvedScopeKey } : {}),
    source: "live" as const,
    model: cachedModelFromSessionSummary(rememberedSummary),
  };
  const wrote = turnActive
    ? scheduleCloudTranscriptDiskCacheStreamingWrite(sessionId, input)
    : writeCloudTranscriptDiskCache(sessionId, input);
  if (!wrote) {
    deleteCloudTranscriptDiskCache(sessionId);
  }
}

/**
 * Seed the scoped locked-session summary cache from a cold-promoted disk entry
 * ONLY when both the current pane scope and the disk entry's recorded route are
 * known and equal. Never seeds an unknown-route entry or leaks across same-ID
 * chats on different machines.
 */
export function seedLockedSessionSummaryFromDiskCache(
  onDisk: CloudTranscriptDiskCacheEntry,
  scopeKey?: string | null,
): boolean {
  const expectedScope = normalizedSummaryScopeKey(scopeKey);
  const diskRoute = normalizedSummaryScopeKey(onDisk.routeKey);
  if (!expectedScope || !diskRoute || diskRoute !== expectedScope) return false;
  if (peekRememberedLockedSessionSummary(onDisk.sessionId, expectedScope)) return false;
  const summary = fallbackSessionSummaryFromDiskCache(onDisk);
  if (!summary) return false;
  rememberLockedSessionSummary(summary, expectedScope, { persistToDisk: false });
  return true;
}
