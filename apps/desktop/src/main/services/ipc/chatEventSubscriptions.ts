import type { WebContents } from "electron";
import {
  isChatLifecycleEdgeEvent,
  readChatEnvelopeSessionId,
} from "../../../shared/chatEventFilter";

export type ChatEventSubscriptionFilter = {
  /**
   * When true, all chat events (including streaming deltas for every session)
   * are forwarded to this window. Used as the fail-open default whenever any
   * unscoped listener is active or before the renderer configures filtering.
   */
  wildcard: boolean;
  /** Session IDs whose full streaming deltas should be forwarded to this window. */
  sessionIds: Set<string>;
};

const subscriptionsByWebContentsId = new Map<number, ChatEventSubscriptionFilter>();
const cleanupRegistered = new Set<number>();

export function normalizeChatEventSubscriptions(arg: unknown): ChatEventSubscriptionFilter {
  if (!arg || typeof arg !== "object") {
    return { wildcard: true, sessionIds: new Set() };
  }
  const record = arg as { wildcard?: unknown; sessionIds?: unknown };
  const wildcard = record.wildcard !== false;
  const sessionIds = new Set<string>();
  if (Array.isArray(record.sessionIds)) {
    for (const item of record.sessionIds) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (trimmed) sessionIds.add(trimmed);
    }
  }
  return { wildcard, sessionIds };
}

function ensureWebContentsCleanup(sender: WebContents, webContentsId: number): void {
  if (cleanupRegistered.has(webContentsId)) return;
  if (typeof sender.once !== "function") return;
  cleanupRegistered.add(webContentsId);
  sender.once("destroyed", () => {
    cleanupRegistered.delete(webContentsId);
    subscriptionsByWebContentsId.delete(webContentsId);
  });
}

export function setChatEventSubscriptionsForSender(
  sender: WebContents,
  filter: ChatEventSubscriptionFilter,
): void {
  const webContentsId = sender.id;
  subscriptionsByWebContentsId.set(webContentsId, filter);
  ensureWebContentsCleanup(sender, webContentsId);
}

/**
 * Decides whether a chat event envelope should cross Electron IPC to `sender`.
 *
 * **Fail-open by design**:
 * - Windows that have not configured chat subscriptions receive everything.
 * - Windows with `wildcard: true` (any unscoped listener) receive everything.
 * - Lifecycle/meta/attention edge events ALWAYS cross IPC so background
 *   sidebars, badges, chimes, and auth monitors never miss a transition.
 * - Only high-frequency streaming deltas for sessions the window is neither
 *   displaying nor retaining are dropped before serialization.
 */
export function shouldSendChatEventToWebContents(
  sender: WebContents,
  envelope: unknown,
): boolean {
  const filter = subscriptionsByWebContentsId.get(sender.id);
  if (!filter || filter.wildcard) return true;
  if (isChatLifecycleEdgeEvent(envelope)) return true;
  const sessionId =
    envelope && typeof envelope === "object" && typeof (envelope as { sessionId?: unknown }).sessionId === "string"
      ? (envelope as { sessionId: string }).sessionId
      : readChatEnvelopeSessionId(envelope);
  if (!sessionId) return true;
  return filter.sessionIds.has(sessionId);
}

/** Test-only reset for unit tests sharing one process. */
export function resetChatEventSubscriptionsForTests(): void {
  subscriptionsByWebContentsId.clear();
  cleanupRegistered.clear();
}
