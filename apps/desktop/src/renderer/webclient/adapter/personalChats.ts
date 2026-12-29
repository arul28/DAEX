import type {
  PersonalChatAction,
  PersonalChatCallArgs,
  PersonalChatCallResponse,
  PersonalChatStreamEventsArgs,
  PersonalChatStreamEventsResult,
  RemoteRuntimeBufferedEvent,
} from "../../../shared/types";
import type { SyncChatEventPayload } from "../../../shared/types/sync";
import { chatEventDedupKey } from "./infra/chatEventDedup";
import type { AdapterInfra, AdeNamespace } from "./types";
import { BRAND } from "../../../shared/brand";

function fallbackFor(action: PersonalChatAction): unknown {
  if (action === "list" || action === "models") return [];
  if (action === "modelCatalog") {
    return { groups: [], fetchedAt: new Date(0).toISOString(), stale: true };
  }
  if (action === "getEventHistory") {
    // Reached only when the host command is unreachable/undispatchable, so mark
    // it `unavailable`: `sessionFound: false` alone reads as an authoritative
    // "this session does not exist" and must never be inferred from a
    // connection failure.
    return { sessionId: "", events: [], truncated: false, sessionFound: false, unavailable: true };
  }
  if (action === "getEventHistoryPage") {
    return () => {
      throw new Error(`Personal chat history paging is unavailable on the connected ${BRAND.NAME} host.`);
    };
  }
  return null;
}

const LEGACY_PERSONAL_CHAT_SUBSCRIPTION_LIMIT = 8;
const LEGACY_PERSONAL_CHAT_SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024;
const LEGACY_BUFFERED_EVENTS_LIMIT = 2_000;
const LEGACY_BUFFER_COMPACT_THRESHOLD = 1_000;
const WEB_PERSONAL_CHAT_INITIAL_HISTORY_MAX_EVENTS = 512;
// Keep the 128 KiB ceiling on personal `getEventHistory` so send/steer
// delivery reconciliation (which omits `maxBytes`) sees 48-128 KiB of trailing
// output, while opening reads explicitly pass 48 KiB (`boundedPositiveInteger`
// honors smaller values).
const WEB_PERSONAL_CHAT_HISTORY_MAX_BYTES = 128 * 1024;
const WEB_PERSONAL_CHAT_HISTORY_PAGE_BYTES = 512 * 1024;

function boundedPositiveInteger(value: unknown, maximum: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return maximum;
  return Math.max(1, Math.min(maximum, Math.floor(value)));
}

/**
 * Legacy hosts without `personalChats.streamEvents` buffer live events via
 * `chat_subscribe`. Non-session catalog actions and removal actions never open
 * a legacy stream; all other session-scoped actions subscribe lazily on demand,
 * and `list` only fills spare slots (up to 8) for currently running/active
 * chats without evicting open chats.
 */
const LEGACY_NO_SUBSCRIBE_ACTIONS: ReadonlySet<PersonalChatAction> = new Set([
  "list",
  "models",
  "modelCatalog",
  "delete",
  "archive",
]);

function extractSessionId(value: unknown): string | null {
  if (typeof value === "string" && value) return value;
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const id = record.sessionId ?? record.id;
  return typeof id === "string" && id ? id : null;
}

function isLivePersonalChatRecord(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const record = entry as Record<string, unknown>;
  if (record.archivedAt) return false;
  const status = typeof record.status === "string" ? record.status.toLowerCase() : "";
  return (
    status === "active"
    || status === "running"
    || status === "live"
    || record.awaitingInput === true
    || record.turnAcceptedAt != null
    || record.sideChatAnswering === true
  );
}

function rememberBoundedMru(set: Set<string>, id: string, limit: number): void {
  set.delete(id);
  set.add(id);
  while (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

export function createPersonalChatsNamespace(infra: AdapterInfra): AdeNamespace<"personalChats"> {
  const { client, commands } = infra;
  // A read carries a fallback; a mutation has none — its fallback could never
  // be resolved — so the two shapes stay disjoint at the call site.
  const mutation = { idempotent: false } as const;
  const subscriptions = new Map<string, () => void>();
  // Bounded MRU tracking of actively opened/interacted sessions and any
  // sessionIds touched before `hello_ok` advertised host actions.
  const openSessionIds = new Set<string>();
  const pendingLegacySessionIds = new Set<string>();
  let buffered: RemoteRuntimeBufferedEvent[] = [];
  let bufferedHead = 0;
  // Insertion-ordered Set gives O(1) dedupe + O(1) FIFO eviction at 2,000 keys.
  const delivered = new Set<string>();
  let nextEventId = 1;

  // The page reads the chat again on a new effort. That read must not join one
  // sent before the change: its answer is the old one.
  const dropOldReads = (payloads: readonly unknown[]) => {
    const changed = payloads.some((payload) => {
      const event = (payload as Partial<SyncChatEventPayload> | null)?.event;
      return event?.type === "session_meta_updated" && event.reasoningEffort !== undefined;
    });
    if (changed) commands.invalidateCache(["personalChats.getSummary", "personalChats.list"]);
  };

  const pushEvent = (payload: SyncChatEventPayload) => {
    const key = chatEventDedupKey(payload);
    if (delivered.has(key)) return;
    delivered.add(key);
    while (delivered.size > LEGACY_BUFFERED_EVENTS_LIMIT) {
      const oldest = delivered.values().next().value;
      if (oldest === undefined) break;
      delivered.delete(oldest);
    }
    buffered.push({
      id: nextEventId++,
      timestamp: payload.timestamp,
      category: "runtime",
      payload: payload as unknown as Record<string, unknown>,
    });
    const excess = buffered.length - bufferedHead - LEGACY_BUFFERED_EVENTS_LIMIT;
    if (excess > 0) bufferedHead += excess;
    if (bufferedHead >= LEGACY_BUFFER_COMPACT_THRESHOLD) {
      buffered = buffered.slice(bufferedHead);
      bufferedHead = 0;
    }
  };

  const unsubscribeSession = (sessionId: string): void => {
    const unsubscribe = subscriptions.get(sessionId);
    if (!unsubscribe) return;
    subscriptions.delete(sessionId);
    unsubscribe();
  };

  const touchSubscriptionMru = (sessionId: string): boolean => {
    const existing = subscriptions.get(sessionId);
    if (!existing) return false;
    subscriptions.delete(sessionId);
    subscriptions.set(sessionId, existing);
    return true;
  };

  const ensureSubscription = (sessionId: unknown, options?: { protectOpen?: boolean }): boolean => {
    if (typeof sessionId !== "string" || !sessionId) return false;
    if (touchSubscriptionMru(sessionId)) return true;
    while (subscriptions.size >= LEGACY_PERSONAL_CHAT_SUBSCRIPTION_LIMIT) {
      let evictKey: string | undefined;
      for (const candidate of subscriptions.keys()) {
        if (!options?.protectOpen || !openSessionIds.has(candidate)) {
          evictKey = candidate;
          break;
        }
      }
      if (evictKey === undefined) return false;
      unsubscribeSession(evictKey);
    }
    subscriptions.set(sessionId, client.subscribeChat(
      sessionId,
      { chatScope: "personal", maxBytes: LEGACY_PERSONAL_CHAT_SNAPSHOT_MAX_BYTES },
      {
        snapshot: (snapshot) => snapshot.events.forEach((event) => pushEvent(event as SyncChatEventPayload)),
        event: pushEvent,
      },
    ));
    return true;
  };

  const flushPendingLegacySubscriptions = (): void => {
    if (pendingLegacySessionIds.size === 0) return;
    const pending = [...pendingLegacySessionIds];
    pendingLegacySessionIds.clear();
    for (const id of pending) ensureSubscription(id);
  };

  const ensureOpenSubscriptionsMru = (): void => {
    for (const id of openSessionIds) {
      ensureSubscription(id);
    }
  };

  const collectSessionIdsFromResult = (result: unknown, target: string[]): void => {
    if (Array.isArray(result)) {
      for (const item of result) collectSessionIdsFromResult(item, target);
      return;
    }
    const id = extractSessionId(result);
    if (id) target.push(id);
  };

  infra.addDispose(() => {
    subscriptions.forEach((unsubscribe) => unsubscribe());
    subscriptions.clear();
    openSessionIds.clear();
    pendingLegacySessionIds.clear();
    buffered = [];
    bufferedHead = 0;
    delivered.clear();
  });

  return {
    call: async (request: PersonalChatCallArgs): Promise<PersonalChatCallResponse> => {
      const action = `personalChats.${request.action}`;
      const args = (request.args ?? {}) as Record<string, unknown>;
      const isRead = request.action === "list"
        || request.action === "getSummary"
        || request.action === "read"
        || request.action === "models"
        || request.action === "modelCatalog"
        || request.action === "getEventHistory"
        || request.action === "getEventHistoryPage";
      const callArgs = request.action === "getEventHistory"
        ? {
            ...args,
            maxEvents: boundedPositiveInteger(args.maxEvents, WEB_PERSONAL_CHAT_INITIAL_HISTORY_MAX_EVENTS),
            maxBytes: boundedPositiveInteger(args.maxBytes, WEB_PERSONAL_CHAT_HISTORY_MAX_BYTES),
          }
        : request.action === "getEventHistoryPage"
          ? {
              ...args,
              maxBytes: WEB_PERSONAL_CHAT_HISTORY_PAGE_BYTES,
            }
          : args;
      const bypassRetain = request.action === "getSummary"
        || request.action === "getEventHistory"
        || request.action === "getEventHistoryPage";
      // The read and mutation shapes are disjoint, so this branches instead of
      // building a union of the two.
      const result = await (isRead
        ? commands.call<unknown>(action, callArgs, {
          fallback: fallbackFor(request.action),
          requireProject: false,
          ...(bypassRetain ? { retainLastRead: false as const, joinInFlight: false as const } : {}),
        })
        : commands.call<unknown>(action, callArgs, { ...mutation, requireProject: false }));

      // Modern hosts serve `personalChats.streamEvents` directly from host RPC
      // and never read or allocate the legacy client-side `buffered` fallback.
      if (commands.hasAction("personalChats.streamEvents")) {
        pendingLegacySessionIds.clear();
        openSessionIds.clear();
        return { action: request.action, result };
      }

      if (request.action === "delete" || request.action === "archive") {
        const removedId = extractSessionId(args.sessionId) ?? extractSessionId(result);
        if (removedId) {
          openSessionIds.delete(removedId);
          pendingLegacySessionIds.delete(removedId);
          unsubscribeSession(removedId);
        }
        return { action: request.action, result };
      }

      if (request.action === "list") {
        if (commands.knowsActions() && Array.isArray(result)) {
          flushPendingLegacySubscriptions();
          ensureOpenSubscriptionsMru();
          const activeIds: string[] = [];
          for (const entry of result) {
            if (!isLivePersonalChatRecord(entry)) continue;
            const id = extractSessionId(entry);
            if (id && !openSessionIds.has(id) && !activeIds.includes(id)) {
              activeIds.push(id);
            }
          }
          const activeSet = new Set(activeIds);
          for (const id of activeIds) {
            if (subscriptions.has(id)) continue;
            if (subscriptions.size >= LEGACY_PERSONAL_CHAT_SUBSCRIPTION_LIMIT) {
              // Evict only stale non-open, non-active subscriptions; never displace
              // actively open chats or another currently active listed chat.
              let staleKey: string | undefined;
              for (const candidate of subscriptions.keys()) {
                if (!openSessionIds.has(candidate) && !activeSet.has(candidate)) {
                  staleKey = candidate;
                  break;
                }
              }
              if (staleKey === undefined) break;
              unsubscribeSession(staleKey);
            }
            ensureSubscription(id, { protectOpen: true });
          }
          // Keep open chats at the MRU end above background active-list chats.
          for (const id of openSessionIds) touchSubscriptionMru(id);
        }
        return { action: request.action, result };
      }

      if (!LEGACY_NO_SUBSCRIBE_ACTIONS.has(request.action)) {
        const sessionIds: string[] = [];
        collectSessionIdsFromResult(result, sessionIds);
        const argId = extractSessionId(args.sessionId);
        if (argId && !sessionIds.includes(argId)) sessionIds.push(argId);
        for (const id of sessionIds) {
          rememberBoundedMru(openSessionIds, id, LEGACY_PERSONAL_CHAT_SUBSCRIPTION_LIMIT);
        }
        if (commands.knowsActions()) {
          flushPendingLegacySubscriptions();
          for (const id of sessionIds) ensureSubscription(id);
        } else {
          // Before `hello_ok` populates descriptors, remember sessionIds without
          // subscribing yet so modern hosts stay at 0 streams and legacy hosts
          // subscribe once `hello_ok` arrives (e.g. in `streamEvents()`).
          for (const id of sessionIds) {
            rememberBoundedMru(pendingLegacySessionIds, id, LEGACY_PERSONAL_CHAT_SUBSCRIPTION_LIMIT);
          }
        }
      }
      return { action: request.action, result };
    },
    streamEvents: async (request: PersonalChatStreamEventsArgs = {}): Promise<PersonalChatStreamEventsResult> => {
      if (commands.hasAction("personalChats.streamEvents")) {
        pendingLegacySessionIds.clear();
        openSessionIds.clear();
        const page = await commands.call<PersonalChatStreamEventsResult>("personalChats.streamEvents", request, {
          fallback: { events: [], nextCursor: request.cursor ?? 0, hasMore: false },
          idempotent: true,
          requireProject: false,
        });
        dropOldReads(page.events.map((entry) => entry.payload));
        return page;
      }
      if (commands.knowsActions()) {
        flushPendingLegacySubscriptions();
        const requestedId = extractSessionId((request as { sessionId?: unknown }).sessionId);
        if (requestedId) {
          rememberBoundedMru(openSessionIds, requestedId, LEGACY_PERSONAL_CHAT_SUBSCRIPTION_LIMIT);
        }
        ensureOpenSubscriptionsMru();
      }
      const cursor = typeof request.cursor === "number" ? Math.max(0, Math.floor(request.cursor)) : 0;
      const limit = typeof request.limit === "number" ? Math.max(1, Math.min(500, Math.floor(request.limit))) : 100;
      const activeCount = buffered.length - bufferedHead;
      if (activeCount <= 0) {
        return { events: [], nextCursor: cursor, hasMore: false };
      }
      const firstId = buffered[bufferedHead]!.id;
      let startIndex = cursor < firstId
        ? bufferedHead
        : Math.min(buffered.length, bufferedHead + (cursor - firstId + 1));
      while (startIndex < buffered.length && buffered[startIndex]!.id <= cursor) {
        startIndex += 1;
      }
      const events = buffered.slice(startIndex, startIndex + limit);
      dropOldReads(events.map((entry) => entry.payload));
      return {
        events,
        nextCursor: events.at(-1)?.id ?? cursor,
        hasMore: startIndex + events.length < buffered.length,
      };
    },
  };
}
