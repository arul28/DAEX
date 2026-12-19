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
const LEGACY_PERSONAL_CHAT_SNAPSHOT_MAX_BYTES = 128 * 1024;
const LEGACY_BUFFERED_EVENTS_LIMIT = 2_000;
const LEGACY_BUFFER_COMPACT_THRESHOLD = 1_000;

/**
 * Legacy hosts without `personalChats.streamEvents` buffer live events via
 * `chat_subscribe`. Never subscribe from `list` (which would open one stream
 * per personal chat across every machine); subscribe lazily only when a single
 * session is opened, read, or written.
 */
const LEGACY_LAZY_SUBSCRIBE_ACTIONS: ReadonlySet<PersonalChatAction> = new Set([
  "create",
  "getSummary",
  "read",
  "getEventHistory",
  "getEventHistoryPage",
  "send",
  "steer",
]);

export function createPersonalChatsNamespace(infra: AdapterInfra): AdeNamespace<"personalChats"> {
  const { client, commands } = infra;
  // A read carries a fallback; a mutation has none — its fallback could never
  // be resolved — so the two shapes stay disjoint at the call site.
  const mutation = { idempotent: false } as const;
  const subscriptions = new Map<string, () => void>();
  let buffered: RemoteRuntimeBufferedEvent[] = [];
  let bufferedHead = 0;
  // Insertion-ordered Set gives O(1) dedupe + O(1) FIFO eviction at 2,000 keys.
  const delivered = new Set<string>();
  let nextEventId = 1;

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

  const ensureSubscription = (sessionId: unknown) => {
    if (typeof sessionId !== "string" || !sessionId) return;
    const existing = subscriptions.get(sessionId);
    if (existing) {
      // Map insertion order is the LRU order.
      subscriptions.delete(sessionId);
      subscriptions.set(sessionId, existing);
      return;
    }
    while (subscriptions.size >= LEGACY_PERSONAL_CHAT_SUBSCRIPTION_LIMIT) {
      const oldest = subscriptions.entries().next().value;
      if (!oldest) break;
      subscriptions.delete(oldest[0]);
      oldest[1]();
    }
    subscriptions.set(sessionId, client.subscribeChat(
      sessionId,
      { chatScope: "personal", maxBytes: LEGACY_PERSONAL_CHAT_SNAPSHOT_MAX_BYTES },
      {
        snapshot: (snapshot) => snapshot.events.forEach((event) => pushEvent(event as SyncChatEventPayload)),
        event: pushEvent,
      },
    ));
  };

  const ensureFromResult = (result: unknown): void => {
    if (Array.isArray(result)) {
      result.forEach(ensureFromResult);
      return;
    }
    if (!result || typeof result !== "object") return;
    const record = result as Record<string, unknown>;
    ensureSubscription(record.sessionId ?? record.id);
  };

  infra.addDispose(() => {
    subscriptions.forEach((unsubscribe) => unsubscribe());
    subscriptions.clear();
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
      // The read and mutation shapes are disjoint, so this branches instead of
      // building a union of the two.
      const result = await (isRead
        ? commands.call<unknown>(action, args, { fallback: fallbackFor(request.action), requireProject: false })
        : commands.call<unknown>(action, args, { ...mutation, requireProject: false }));
      // Modern hosts serve `personalChats.streamEvents` directly from host RPC
      // and never read the client-side `buffered` fallback. Before `hello_ok`
      // populates descriptors (`!commands.knowsActions()`), do not eagerly open
      // a legacy stream that a modern host would never drain.
      if (
        commands.knowsActions()
        && !commands.hasAction("personalChats.streamEvents")
        && LEGACY_LAZY_SUBSCRIBE_ACTIONS.has(request.action)
      ) {
        ensureFromResult(result);
        ensureSubscription(args.sessionId);
      }
      return { action: request.action, result };
    },
    streamEvents: async (request: PersonalChatStreamEventsArgs = {}): Promise<PersonalChatStreamEventsResult> => {
      if (commands.hasAction("personalChats.streamEvents")) {
        return await commands.call<PersonalChatStreamEventsResult>("personalChats.streamEvents", request, {
          fallback: { events: [], nextCursor: request.cursor ?? 0, hasMore: false },
          idempotent: true,
          requireProject: false,
        });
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
      return {
        events,
        nextCursor: events.at(-1)?.id ?? cursor,
        hasMore: startIndex + events.length < buffered.length,
      };
    },
  };
}
