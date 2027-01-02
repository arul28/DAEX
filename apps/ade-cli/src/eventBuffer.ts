import { randomUUID } from "node:crypto";

import type { RemoteRuntimeEventCategory } from "../../desktop/src/shared/types/remoteRuntime";

export type BufferedEvent = {
  id: number;
  timestamp: string;
  /** See `REMOTE_RUNTIME_EVENT_CATEGORIES` for the list and what each carries. */
  category: RemoteRuntimeEventCategory;
  payload: Record<string, unknown>;
};

export type EventBufferDrainResult = {
  events: BufferedEvent[];
  nextCursor: number;
  hasMore: boolean;
  eventEpoch: string;
  gap: boolean;
  oldestCursor: number | null;
};

export type EventBufferDrainOptions = {
  /** Returns only matching events. The cursor still moves past the rest. */
  filter?: (event: BufferedEvent) => boolean;
  /** With `filter`: the most events one drain looks at. Defaults to `limit`. */
  maxScan?: number;
};

export type EventBuffer = {
  /** serializePayload, when supplied, must return exactly JSON.stringify(event.payload). */
  push(event: Omit<BufferedEvent, "id">, serializePayload?: () => string): void;
  drain(cursor: number, limit?: number, options?: EventBufferDrainOptions): EventBufferDrainResult;
  subscribe(listener: (event: BufferedEvent) => void): () => void;
  epoch(): string;
  latestCursor(): number;
  size(): number;
  /**
   * Drop every retained event, as if each had been evicted: a later drain
   * from an older cursor reports a gap, the same answer eviction gives. Ids,
   * the epoch and live listeners are kept. Optional so test doubles need not
   * implement it.
   */
  releaseRetained?(): void;
};

type RetainedBufferedEvent = {
  event: BufferedEvent;
  bytes: number;
};

export type EventBufferOptions = {
  maxBytes?: number;
  maxEventBytes?: number;
  /**
   * Byte budget for the events one drain returns. The first event always
   * returns, so one large event cannot stall the stream.
   */
  drainMaxBytes?: number;
  /**
   * Events that are delivered to live listeners but never retained for replay.
   * A screencast frame is one: replaying a stale frame is useless, and kept in
   * the buffer each 80-350 KB frame pushes real state changes out of the byte
   * budget within a second, so every reconnect read as a gap. A transient
   * event still takes an id, and it is never measured.
   */
  isTransient?: (event: BufferedEvent) => boolean;
};

const DEFAULT_EVENT_BUFFER_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_EVENT_BUFFER_MAX_EVENT_BYTES = 1024 * 1024;
/**
 * A drain is one RPC reply. A remote desktop reads it over the sync socket, and
 * the host closes an RPC channel when the socket holds 12 MiB it has not sent
 * (`RPC_CHANNEL_BACKPRESSURE_BYTES`). With only a count cap, 200 full-list PR
 * events made an 11.5 MB reply, and the channel closed on every poll. Several
 * event pumps share one socket, so each reply stays small: 1 MiB, or one event
 * when that event alone is larger (the buffer keeps none over 1 MiB).
 */
export const DEFAULT_EVENT_BUFFER_DRAIN_MAX_BYTES = 1024 * 1024;

/**
 * Synchronous single-slot cache holding the serialized JSON of the
 * `BufferedEvent` currently being dispatched to live subscribers inside
 * `EventBuffer.push`.
 *
 * `EventBuffer.push` already serializes retained events for byte-budget
 * accounting; keeping that string on the call stack during synchronous
 * subscriber dispatch lets `multiProjectRpcServer` broadcast `runtime/event`
 * across N clients with zero extra `JSON.stringify` calls, zero `WeakMap`
 * ephemeron overhead per push, and zero extra retained heap memory in the ring.
 */
let activeDispatchEvent: BufferedEvent | null = null;
let activeDispatchEventJson: string | null = null;

/**
 * Returns the exact `JSON.stringify(event)` string for a buffered event,
 * reusing the string already computed during `EventBuffer.push` (or computing
 * and caching it once across all live listeners for transient events).
 */
export function getSerializedBufferedEventJson(event: BufferedEvent): string {
  if (event === activeDispatchEvent) {
    if (activeDispatchEventJson === null) {
      activeDispatchEventJson = JSON.stringify(event);
    }
    return activeDispatchEventJson;
  }
  return JSON.stringify(event);
}

export function createEventBuffer(
  capacity = 10_000,
  options: EventBufferOptions = {},
): EventBuffer {
  const maxCapacity = Math.max(0, Math.floor(capacity));
  // Fixed-cap circular ring buffer (grows dynamically up to `maxCapacity` so
  // huge capacities never pre-allocate sparse arrays, and evicts in O(1) once
  // full instead of O(N) `Array.shift()`).
  let ring: Array<RetainedBufferedEvent | undefined> = [];
  let head = 0;
  let count = 0;
  const listeners = new Set<(event: BufferedEvent) => void>();
  // Copy-on-write listener array invalidated only on subscribe/unsubscribe.
  let listenerSnapshot: Array<(event: BufferedEvent) => void> | null = null;
  const eventEpoch = randomUUID();
  const maxBytes = Math.max(0, Math.floor(options.maxBytes ?? DEFAULT_EVENT_BUFFER_MAX_BYTES));
  const maxEventBytes = Math.max(0, Math.floor(options.maxEventBytes ?? DEFAULT_EVENT_BUFFER_MAX_EVENT_BYTES));
  const drainMaxBytes = Math.max(0, Math.floor(options.drainMaxBytes ?? DEFAULT_EVENT_BUFFER_DRAIN_MAX_BYTES));
  let nextId = 1;
  let retainedBytes = 0;
  let lastSkippedCursor: number | null = null;
  // The newest id a drain can no longer return: evicted, or never kept because
  // the buffer retains nothing. Transient ids are not lost -- nobody replays
  // them -- so ids are not contiguous and a gap is judged against this.
  let lostThroughCursor = 0;

  const at = (logicalIndex: number): RetainedBufferedEvent => {
    const idx = head + logicalIndex;
    return ring[idx >= ring.length ? idx - ring.length : idx]!;
  };

  const pushRetained = (item: RetainedBufferedEvent): void => {
    if (count === ring.length) {
      const nextLen = ring.length === 0
        ? Math.min(maxCapacity, 64)
        : Math.min(maxCapacity, ring.length * 2);
      const nextRing = new Array<RetainedBufferedEvent | undefined>(nextLen).fill(undefined);
      for (let i = 0; i < count; i += 1) {
        const idx = head + i;
        nextRing[i] = ring[idx >= ring.length ? idx - ring.length : idx];
      }
      ring = nextRing;
      head = 0;
    }
    const tail = head + count;
    ring[tail >= ring.length ? tail - ring.length : tail] = item;
    count += 1;
  };

  const evictOldest = (): void => {
    if (count === 0) return;
    const evicted = ring[head]!;
    ring[head] = undefined;
    head += 1;
    if (head === ring.length) head = 0;
    count -= 1;
    retainedBytes = Math.max(0, retainedBytes - evicted.bytes);
    lostThroughCursor = evicted.event.id;
  };

  const findFirstIndexAfter = (cursor: number): number => {
    if (count === 0) return -1;
    if (at(count - 1).event.id <= cursor) return -1;
    if (at(0).event.id > cursor) return 0;
    let lo = 0;
    let hi = count - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (at(mid).event.id > cursor) {
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    return lo;
  };

  const drainMetadata = (cursor: number): Pick<EventBufferDrainResult, "gap" | "oldestCursor"> => {
    const oldest = count > 0 ? at(0).event.id : null;
    const skippedGap = lastSkippedCursor != null && cursor < lastSkippedCursor;
    const lostGap = cursor < lostThroughCursor;
    if (oldest == null) {
      const gap = lostGap || skippedGap;
      return {
        gap,
        oldestCursor: gap ? nextId : null,
      };
    }
    return {
      gap: lostGap || skippedGap,
      oldestCursor: skippedGap
        ? Math.max(oldest, (lastSkippedCursor ?? 0) + 1)
        : oldest,
    };
  };

  return {
    push(event, serializePayload) {
      const entry: BufferedEvent = { id: nextId++, ...event };
      let serialized: string | null = null;
      if (!options.isTransient?.(entry)) {
        // Shared snapshots are large. Keep each buffer's id, timestamp and
        // exact byte budget, and only splice into the standard envelope.
        serialized = serializePayload && Object.keys(entry).join(",") === "id,timestamp,category,payload"
          ? `{"id":${entry.id},"timestamp":${JSON.stringify(entry.timestamp)},"category":${JSON.stringify(entry.category)},"payload":${serializePayload()}}`
          : JSON.stringify(entry);
        const bytes = Buffer.byteLength(serialized, "utf8");
        if (bytes > maxEventBytes) {
          lastSkippedCursor = entry.id;
        } else if (maxCapacity > 0 && maxBytes > 0) {
          if (count >= maxCapacity) evictOldest();
          pushRetained({ event: entry, bytes });
          retainedBytes += bytes;
          while (count > maxCapacity || retainedBytes > maxBytes) {
            evictOldest();
          }
        } else {
          lostThroughCursor = entry.id;
        }
      }
      if (listeners.size > 0) {
        const snapshot = listenerSnapshot ?? (listenerSnapshot = [...listeners]);
        const prevEvent = activeDispatchEvent;
        const prevJson = activeDispatchEventJson;
        activeDispatchEvent = entry;
        activeDispatchEventJson = serialized;
        try {
          for (let i = 0; i < snapshot.length; i += 1) {
            try {
              snapshot[i]!(entry);
            } catch {
              // Event delivery is best-effort; one subscriber must not break producers.
            }
          }
        } finally {
          activeDispatchEvent = prevEvent;
          activeDispatchEventJson = prevJson;
        }
      }
    },
    drain(cursor, limit = 100, drainOptions = {}) {
      const clamped = Math.max(1, Math.min(1000, limit));
      const { filter } = drainOptions;
      const maxScan = filter
        ? Math.max(clamped, Math.min(1000, Math.floor(drainOptions.maxScan ?? clamped)))
        : clamped;
      const metadata = drainMetadata(cursor);
      const startIdx = findFirstIndexAfter(cursor);
      if (startIdx === -1) {
        return {
          events: [],
          nextCursor: metadata.gap ? nextId - 1 : cursor,
          hasMore: false,
          eventEpoch,
          ...metadata,
        };
      }
      const drained: BufferedEvent[] = [];
      let drainedBytes = 0;
      let nextCursor = cursor;
      let index = startIdx;
      for (; index < count && index - startIdx < maxScan && drained.length < clamped; index += 1) {
        const entry = at(index);
        if (filter && !filter(entry.event)) {
          nextCursor = entry.event.id;
          continue;
        }
        if (drained.length > 0 && drainedBytes + entry.bytes > drainMaxBytes) break;
        drained.push(entry.event);
        drainedBytes += entry.bytes;
        nextCursor = entry.event.id;
      }
      return {
        events: drained,
        nextCursor,
        hasMore: index < count,
        eventEpoch,
        ...metadata,
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      listenerSnapshot = null;
      return () => {
        if (listeners.delete(listener)) {
          listenerSnapshot = null;
        }
      };
    },
    epoch() {
      return eventEpoch;
    },
    latestCursor() {
      return nextId - 1;
    },
    size() {
      return count;
    },
    releaseRetained() {
      if (count > 0) {
        lostThroughCursor = at(count - 1).event.id;
        ring = [];
        head = 0;
        count = 0;
      }
      retainedBytes = 0;
    },
  };
}
