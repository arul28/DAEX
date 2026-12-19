/**
 * Shared classification for `AgentChatEventEnvelope` payloads crossing Main ↔
 * Preload ↔ Renderer.
 *
 * All predicates here are deliberately **fail-open** (unknown or malformed
 * payloads return `true`), so a new future event type is never silently
 * dropped by IPC filtering or cache invalidation.
 */

const STREAMING_NON_LIFECYCLE_CHAT_EVENT_TYPES: ReadonlySet<string> = new Set([
  "text",
  "reasoning",
  "tool_call",
  "tool_result",
  "file_change",
  "command",
  "plan",
  "activity",
  "tokens",
  "todo_update",
  "subagent_progress",
  "subagent.progress",
  "tool_use_summary",
  "context_usage",
  "turn_diagnostics",
  "web_search",
  "sources",
  "turn_diff_summary",
  "cloud_artifact",
  "step_boundary",
]);

/**
 * Pure high-frequency streaming deltas that never alter fields cached on
 * `AgentChatSessionSummary` (title, status, model, permissionMode,
 * pendingApproval, nextWakeAt, etc.).
 */
const SUMMARY_CACHE_NON_MUTATING_CHAT_EVENT_TYPES: ReadonlySet<string> = new Set([
  "text",
  "reasoning",
  "activity",
  "tokens",
  "turn_diagnostics",
  "subagent_progress",
  "subagent.progress",
  "step_boundary",
]);

function readChatEventType(envelope: unknown): string | null {
  if (!envelope || typeof envelope !== "object") return null;
  const event = (envelope as { event?: unknown }).event;
  if (!event || typeof event !== "object") return null;
  const type = (event as { type?: unknown }).type;
  return typeof type === "string" && type.length > 0 ? type : null;
}

/**
 * True when a chat envelope is a lifecycle/meta/attention edge event (or an
 * unknown event type) that lifecycle-only consumers (`crossMachineSessionFeeds`,
 * `useWorkSessions`, `LanesPage`, `useAppWideSessionAttention`, `AppShell`,
 * `useCtoAttention`, `useCtoActivityData`, `CopilotShellAuthCard`,
 * `ProvidersSection`, background turn chimes) may inspect.
 *
 * Returns `false` ONLY for high-frequency streaming content/tool/telemetry
 * deltas that only an open or retained chat transcript pane consumes.
 */
export function isChatLifecycleEdgeEvent(envelope: unknown): boolean {
  const type = readChatEventType(envelope);
  if (!type) return true;
  return !STREAMING_NON_LIFECYCLE_CHAT_EVENT_TYPES.has(type);
}

/**
 * True when an incoming chat event can mutate cached session summary metadata
 * and should invalidate that session's entry in `agentChatSummaryCache`.
 */
export function doesChatEventMutateSummaryCache(envelope: unknown): boolean {
  const type = readChatEventType(envelope);
  if (!type) return true;
  return !SUMMARY_CACHE_NON_MUTATING_CHAT_EVENT_TYPES.has(type);
}

/**
 * True when a chat event is latency-sensitive or low-frequency and should flush
 * across IPC immediately (0 ms delay) instead of waiting in a 6 ms streaming
 * batch window.
 */
export function shouldFlushChatEventImmediately(envelope: unknown): boolean {
  const type = readChatEventType(envelope);
  if (!type) return true;
  return !STREAMING_NON_LIFECYCLE_CHAT_EVENT_TYPES.has(type);
}

/**
 * Extract the chat `sessionId` from a bare runtime event payload (or a wrapped
 * `{ sessionId, timestamp, event }` envelope), or null if the payload is not a
 * chat event envelope.
 */
export function readChatEnvelopeSessionId(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  if (record.type !== undefined) return null;
  if (typeof record.sessionId !== "string" || !record.sessionId) return null;
  if (!record.event || typeof record.event !== "object") return null;
  return record.sessionId;
}
