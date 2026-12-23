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

  // A reloaded, navigated, or crashed renderer starts with a fresh dormant
  // preload; clear this document's filter immediately so Main and any remote
  // hosts fail open until the new document registers its own subscriptions.
  const forgetDocument = (): void => {
    subscriptionsByWebContentsId.delete(webContentsId);
    pushRemoteChatEventFiltersByWebContentsId(webContentsId);
  };
  const onDidStartNavigation = (
    _event: Electron.Event,
    _url: string,
    isInPlace: boolean,
    isMainFrame: boolean,
  ): void => {
    if (isMainFrame && !isInPlace) forgetDocument();
  };
  const hasOn = typeof sender.on === "function";
  if (hasOn) {
    sender.on("did-start-navigation", onDidStartNavigation);
    sender.on("render-process-gone", forgetDocument);
  }
  sender.once("destroyed", () => {
    if (hasOn && typeof sender.removeListener === "function") {
      sender.removeListener("did-start-navigation", onDidStartNavigation);
      sender.removeListener("render-process-gone", forgetDocument);
    }
    cleanupRegistered.delete(webContentsId);
    subscriptionsByWebContentsId.delete(webContentsId);
    remoteFiltersByWebContentsId.delete(webContentsId);
  });
}

export function setChatEventSubscriptionsForSender(
  sender: WebContents,
  filter: ChatEventSubscriptionFilter,
): void {
  const webContentsId = sender.id;
  subscriptionsByWebContentsId.set(webContentsId, filter);
  ensureWebContentsCleanup(sender, webContentsId);
  pushRemoteChatEventFiltersByWebContentsId(webContentsId);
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

function chatSessionIdsForWebContentsId(webContentsId: number): string[] | null {
  const filter = subscriptionsByWebContentsId.get(webContentsId);
  if (!filter || filter.wildcard) return null;
  return [...filter.sessionIds].sort();
}

function chatSessionIdsSignature(sessionIds: string[] | null): string | null {
  return sessionIds ? sessionIds.join("\0") : null;
}

const UNKNOWN_CHAT_EVENT_SIGNATURE = Symbol("unknown");

/**
 * Host-side chat streaming filter for one push subscription on another machine.
 * Mirrors `RemotePtyDataFilter`: keeps background streaming chat deltas off
 * the Cloudflare tunnel while always forwarding lifecycle/meta/attention edges.
 */
export type RemoteChatEventFilter = {
  /** Current allow-list of session IDs, or null for wildcard (send all). */
  current(): string[] | null;
  onChange: ((chatSessionIds: string[] | null) => Promise<void>) | null;
  ready: Promise<void>;
  markReady: () => void;
};

type RemoteChatFilterEntry = { bindingKey: string; filter: RemoteChatEventFilter };

const remoteFiltersByWebContentsId = new Map<number, Set<RemoteChatFilterEntry>>();

const DEFAULT_CHAT_FILTER_RETRY_DELAYS_MS = [500, 1_500, 3_000] as const;
const retryCleanupByFilter = new WeakMap<RemoteChatEventFilter, () => void>();

export function attachRemoteChatEventFilter(
  filter: RemoteChatEventFilter,
  options: {
    initialChatSessionIds: string[] | null;
    isClosed: () => boolean;
    apply: (chatSessionIds: string[] | null) => Promise<void>;
    retryDelaysMs?: readonly number[];
  },
): void {
  const retryDelays = options.retryDelaysMs ?? DEFAULT_CHAT_FILTER_RETRY_DELAYS_MS;
  let sent: string | null | typeof UNKNOWN_CHAT_EVENT_SIGNATURE = chatSessionIdsSignature(
    options.initialChatSessionIds,
  );
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let consecutiveFailures = 0;
  const clearRetryTimer = () => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };
  retryCleanupByFilter.set(filter, clearRetryTimer);

  const inFlight = new Map<string | null, Promise<void>>();
  const sendFilter = (chatSessionIds: string[] | null, allowRetry: boolean): Promise<void> => {
    const signature = chatSessionIdsSignature(chatSessionIds);
    if (options.isClosed()) {
      clearRetryTimer();
      return Promise.resolve();
    }
    if (signature === sent) return inFlight.get(signature) ?? Promise.resolve();
    clearRetryTimer();
    sent = signature;
    const call: Promise<void> = options.apply(chatSessionIds).then(
      () => {
        consecutiveFailures = 0;
        clearRetryTimer();
      },
      (error: unknown) => {
        if (sent === signature) sent = UNKNOWN_CHAT_EVENT_SIGNATURE;
        if (!options.isClosed() && allowRetry) {
          const delayMs = retryDelays[consecutiveFailures];
          consecutiveFailures += 1;
          if (delayMs !== undefined) {
            clearRetryTimer();
            retryTimer = setTimeout(() => {
              retryTimer = null;
              if (options.isClosed()) return;
              void sendFilter(filter.current(), true).catch(() => {});
            }, delayMs);
            retryTimer.unref?.();
          } else if (filter.current() !== null) {
            // Repeated filter-update failures must never strand the host on a
            // stale narrow allow-list: fail open once so active chats keep streaming.
            console.warn("[chat-filter] remote chat filter retries exhausted; failing open", {
              error: error instanceof Error ? error.message : String(error),
            });
            consecutiveFailures = 0;
            void sendFilter(null, false).catch((fallbackError: unknown) => {
              console.warn("[chat-filter] remote chat filter fail-open failed", {
                error: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
              });
            });
          }
        }
        throw error;
      },
    );
    inFlight.set(signature, call);
    const settleInFlight = () => {
      if (inFlight.get(signature) === call) inFlight.delete(signature);
    };
    void call.then(settleInFlight, settleInFlight);
    return call;
  };

  filter.onChange = (chatSessionIds) => sendFilter(chatSessionIds, true);
  void filter.onChange(filter.current())
    .catch(() => undefined)
    .finally(() => filter.markReady());
}

export function detachRemoteChatEventFilter(filter: RemoteChatEventFilter | undefined): void {
  if (!filter) return;
  retryCleanupByFilter.get(filter)?.();
  retryCleanupByFilter.delete(filter);
  filter.onChange = null;
  filter.markReady();
}

export function openRemoteChatEventFilter(
  sender: WebContents,
  bindingKey: string,
): { filter: RemoteChatEventFilter; release: () => void } {
  const webContentsId = sender.id;
  ensureWebContentsCleanup(sender, webContentsId);
  let resolveReady: (() => void) | null = null;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const markReady = () => {
    resolveReady?.();
  };
  const entry: RemoteChatFilterEntry = {
    bindingKey,
    filter: {
      current: () => chatSessionIdsForWebContentsId(webContentsId),
      onChange: null,
      ready,
      markReady,
    },
  };
  let entries = remoteFiltersByWebContentsId.get(webContentsId);
  if (!entries) {
    entries = new Set();
    remoteFiltersByWebContentsId.set(webContentsId, entries);
  }
  entries.add(entry);
  return {
    filter: entry.filter,
    release: () => {
      detachRemoteChatEventFilter(entry.filter);
      const current = remoteFiltersByWebContentsId.get(webContentsId);
      current?.delete(entry);
      if (current?.size === 0) remoteFiltersByWebContentsId.delete(webContentsId);
    },
  };
}

function pushRemoteChatEventFiltersByWebContentsId(webContentsId: number): void {
  const entries = remoteFiltersByWebContentsId.get(webContentsId);
  if (!entries?.size) return;
  const chatSessionIds = chatSessionIdsForWebContentsId(webContentsId);
  for (const entry of [...entries]) {
    void entry.filter.onChange?.(chatSessionIds)?.catch(() => {});
  }
}

/** Test-only reset for unit tests sharing one process. */
export function resetChatEventSubscriptionsForTests(): void {
  subscriptionsByWebContentsId.clear();
  cleanupRegistered.clear();
  remoteFiltersByWebContentsId.clear();
}
