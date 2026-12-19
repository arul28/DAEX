/**
 * One registration per remote runtime event domain.
 *
 * Every domain the renderer can receive over a remote (or pinned-local)
 * runtime binding used to be four hand-copied edits in four places: a `Set` of
 * callbacks, a clause in `hasRemoteRuntimeEventSubscribers`, an
 * `if (toWrappedEvent(…))` block in the dispatcher, and a `subscribeRemote*`
 * function. Thirty-four domains meant two independently hand-maintained lists
 * of thirty-four — and a domain missing from the `has…` list silently stops the
 * event pump for that domain with nothing failing anywhere.
 *
 * A fanout is the single place that knows the shape, so the two lists become
 * one array and adding a domain is one entry in it.
 */
export type RemoteRuntimeFanoutEntry = {
  /** Wire discriminator this domain answers to; also its identity in tests. */
  readonly eventType: string;
  /** True while at least one renderer callback is registered. */
  readonly hasSubscribers: boolean;
  /** Delivers the payload if it belongs to this domain. Returns whether it matched. */
  dispatch: (payload: Record<string, unknown>) => boolean;
  /**
   * Optional O(1) dispatch hints. When omitted on a custom-extractor fanout,
   * the dispatcher falls back to offering every payload (fail-open).
   */
  readonly matchTypes?: readonly string[];
  readonly matchKinds?: readonly string[];
  readonly matchPayloadKey?: string;
};

export type RemoteRuntimeFanout<T> = RemoteRuntimeFanoutEntry & {
  subscribe: (cb: (payload: T) => void) => () => void;
  /**
   * The domain payload of one runtime envelope, or null when the envelope is
   * not this domain's. A pinned listener (another copy's pump) decodes with
   * this, so the domain keeps one shape in one place. It does not run the
   * invalidation: the domain's caches hold the tab's copy, and another copy's
   * event says nothing about them.
   */
  decode: (payload: Record<string, unknown>) => T | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createRemoteRuntimeFanout<T>(args: {
  eventType: string;
  /** Name used when a renderer listener throws, e.g. "lane rebase". */
  label: string;
  /** Runs whenever a callback is added — the shared runtime event pump. */
  onSubscribe?: () => void;
  /**
   * Pulls the domain payload out of the runtime envelope. Defaults to the
   * `{ type, event }` wrapper every ordinary domain uses; the few that carry a
   * different shape (auth status, sync/usage snapshots, automations) pass their
   * own.
   */
  extract?: (payload: Record<string, unknown>) => T | null;
  /**
   * Optional O(1) dispatch routing hints for custom extractors. Default
   * extractors automatically register `matchTypes: [eventType]`.
   */
  matchTypes?: readonly string[];
  matchKinds?: readonly string[];
  matchPayloadKey?: string;
  /** Renderer caches this event invalidates. Runs once per matched event, before delivery. */
  invalidate?: (event: T) => void;
  /** Last word on delivery after extraction (the per-id pty_data subscription filter). */
  shouldDeliver?: (event: T) => boolean;
}): RemoteRuntimeFanout<T> {
  const callbacks = new Set<(payload: T) => void>();
  // Copy-on-write snapshot avoids allocating `[...callbacks]` on every hot event.
  let snapshot: readonly ((payload: T) => void)[] = [];
  const hasCustomExtract = typeof args.extract === "function";
  const extract = args.extract
    ?? ((payload: Record<string, unknown>): T | null => (
      payload.type === args.eventType && isRecord(payload.event)
        ? (payload.event as T)
        : null
    ));
  const matchTypes = args.matchTypes ?? (hasCustomExtract ? undefined : [args.eventType]);
  const matchKinds = args.matchKinds;
  const matchPayloadKey = args.matchPayloadKey;

  return {
    eventType: args.eventType,
    ...(matchTypes ? { matchTypes } : {}),
    ...(matchKinds ? { matchKinds } : {}),
    ...(matchPayloadKey ? { matchPayloadKey } : {}),
    get hasSubscribers() {
      return callbacks.size > 0;
    },
    subscribe(cb) {
      if (!callbacks.has(cb)) {
        callbacks.add(cb);
        snapshot = [...callbacks];
      }
      args.onSubscribe?.();
      return () => {
        if (callbacks.delete(cb)) {
          snapshot = callbacks.size === 0 ? [] : [...callbacks];
        }
      };
    },
    decode(payload) {
      return extract(payload);
    },
    dispatch(payload) {
      const event = extract(payload);
      if (event == null) return false;
      // Cache invalidation is the domain's, not the subscriber's: it has to
      // happen even when nothing is currently listening, or a later read of a
      // project-scoped cache serves state this event already superseded.
      args.invalidate?.(event);
      if (args.shouldDeliver && !args.shouldDeliver(event)) return true;
      const listeners = snapshot;
      for (let i = 0; i < listeners.length; i += 1) {
        try {
          listeners[i]!(event);
        } catch (error) {
          console.error(`preload remote ${args.label} listener failed`, error);
        }
      }
      return true;
    },
  };
}

/** True when any domain has a listener, i.e. the runtime event pump is worth running. */
export function hasRemoteRuntimeFanoutSubscribers(
  fanouts: readonly RemoteRuntimeFanoutEntry[],
): boolean {
  for (let i = 0; i < fanouts.length; i += 1) {
    if (fanouts[i]!.hasSubscribers) return true;
  }
  return false;
}

type CompiledFanoutIndex = {
  byType: Map<string, RemoteRuntimeFanoutEntry[]>;
  byKind: Map<string, RemoteRuntimeFanoutEntry[]>;
  byPayloadKey: Array<{ key: string; entries: RemoteRuntimeFanoutEntry[] }>;
  fallback: RemoteRuntimeFanoutEntry[];
};

function compileFanoutIndex(fanouts: readonly RemoteRuntimeFanoutEntry[]): CompiledFanoutIndex {
  const byType = new Map<string, RemoteRuntimeFanoutEntry[]>();
  const byKind = new Map<string, RemoteRuntimeFanoutEntry[]>();
  const byPayloadKeyMap = new Map<string, RemoteRuntimeFanoutEntry[]>();
  const fallback: RemoteRuntimeFanoutEntry[] = [];

  for (let i = 0; i < fanouts.length; i += 1) {
    const entry = fanouts[i]!;
    let indexed = false;
    if (entry.matchTypes && entry.matchTypes.length > 0) {
      for (const typeName of entry.matchTypes) {
        let bucket = byType.get(typeName);
        if (!bucket) {
          bucket = [];
          byType.set(typeName, bucket);
        }
        bucket.push(entry);
      }
      indexed = true;
    }
    if (entry.matchKinds && entry.matchKinds.length > 0) {
      for (const kindName of entry.matchKinds) {
        let bucket = byKind.get(kindName);
        if (!bucket) {
          bucket = [];
          byKind.set(kindName, bucket);
        }
        bucket.push(entry);
      }
      indexed = true;
    }
    if (entry.matchPayloadKey) {
      let bucket = byPayloadKeyMap.get(entry.matchPayloadKey);
      if (!bucket) {
        bucket = [];
        byPayloadKeyMap.set(entry.matchPayloadKey, bucket);
      }
      bucket.push(entry);
      indexed = true;
    }
    if (!indexed) {
      fallback.push(entry);
    }
  }

  const byPayloadKey: Array<{ key: string; entries: RemoteRuntimeFanoutEntry[] }> = [];
  for (const [key, entries] of byPayloadKeyMap) {
    byPayloadKey.push({ key, entries });
  }
  return { byType, byKind, byPayloadKey, fallback };
}

function dispatchWithIndex(
  index: CompiledFanoutIndex,
  payload: Record<string, unknown>,
): void {
  // Fast zero-alloc single-bucket path: only instantiate a deduplication Set
  // when a payload hits more than one index bucket so an entry registered on
  // multiple hints (e.g. `matchTypes` + `matchPayloadKey`) is never invoked
  // twice for the same payload.
  let seen: Set<RemoteRuntimeFanoutEntry> | null = null;
  let firstBucket: readonly RemoteRuntimeFanoutEntry[] | null = null;
  const invokeBucket = (entries: readonly RemoteRuntimeFanoutEntry[]): void => {
    if (firstBucket === null) {
      firstBucket = entries;
      for (let i = 0; i < entries.length; i += 1) {
        entries[i]!.dispatch(payload);
      }
      return;
    }
    if (seen === null) {
      seen = new Set(firstBucket);
    }
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      if (seen.has(entry)) continue;
      seen.add(entry);
      entry.dispatch(payload);
    }
  };

  const payloadType = payload.type;
  if (typeof payloadType === "string") {
    const typeEntries = index.byType.get(payloadType);
    if (typeEntries) invokeBucket(typeEntries);
  }
  const payloadKind = payload.kind;
  if (typeof payloadKind === "string") {
    const kindEntries = index.byKind.get(payloadKind);
    if (kindEntries) invokeBucket(kindEntries);
  }
  const byKey = index.byPayloadKey;
  for (let i = 0; i < byKey.length; i += 1) {
    const group = byKey[i]!;
    if (payload[group.key] !== undefined) invokeBucket(group.entries);
  }
  if (index.fallback.length > 0) {
    invokeBucket(index.fallback);
  }
}

const compiledIndexCache = new WeakMap<readonly RemoteRuntimeFanoutEntry[], CompiledFanoutIndex>();

function getCompiledIndex(fanouts: readonly RemoteRuntimeFanoutEntry[]): CompiledFanoutIndex {
  let cached = compiledIndexCache.get(fanouts);
  if (!cached) {
    cached = compileFanoutIndex(fanouts);
    compiledIndexCache.set(fanouts, cached);
  }
  return cached;
}

/**
 * Builds a pre-indexed O(1) dispatcher for a fixed fanout table.
 * Still offers a payload to every matching domain (e.g., if a payload matches
 * both a `type` bucket and a `matchPayloadKey` or fallback domain).
 */
export function createRemoteRuntimeFanoutDispatcher(
  fanouts: readonly RemoteRuntimeFanoutEntry[],
): (payload: Record<string, unknown>) => void {
  const index = getCompiledIndex(fanouts);
  return (payload) => dispatchWithIndex(index, payload);
}

/**
 * Offers one runtime payload to every matching domain using a cached O(1) index.
 *
 * Every matching fanout is offered the payload rather than stopping at the first
 * match: a payload that two domains both recognise (e.g. a wrapper type plus a
 * snapshot shape) still reaches both.
 */
export function dispatchRemoteRuntimeFanouts(
  fanouts: readonly RemoteRuntimeFanoutEntry[],
  payload: Record<string, unknown>,
): void {
  dispatchWithIndex(getCompiledIndex(fanouts), payload);
}
