/**
 * O(1) bounded collections and per-tab flood suppression for built-in browser
 * diagnostics, network tracking, and IPC coalescing.
 *
 * A single runaway webpage (e.g. a React render loop logging `console.error`
 * or calling `fetch` thousands of times per second) must never starve the
 * Electron main-process event loop, grow unbounded Maps/arrays, or flood IPC
 * broadcasts to renderer windows.
 *
 * Pure TypeScript with injectable clocks so every backpressure invariant is
 * deterministically testable without wall-clock sleeps.
 *
 * @module builtInBrowser/builtInBrowserDiagnosticsGuard
 */

/** Max console messages ingested per tab per flood window before suppressing. */
export const CONSOLE_DIAGNOSTIC_FLOOD_MAX_PER_WINDOW = 60;
/** Max network failure diagnostics ingested per tab per flood window before suppressing. */
export const NETWORK_DIAGNOSTIC_FLOOD_MAX_PER_WINDOW = 60;
/**
 * Max CDP `Network.*` events ingested per tab per flood window while full
 * network logging is enabled. Higher than console/error limits because a normal
 * page load can legitimately fire 100+ asset requests in one second.
 */
export const CDP_NETWORK_FLOOD_MAX_PER_WINDOW = 200;
/** Tumbling rate-limit window duration for per-tab diagnostic flood gates. */
export const DIAGNOSTIC_FLOOD_WINDOW_MS = 1_000;
/** Minimum interval between operational warning logs per tab and channel. */
export const DIAGNOSTIC_FLOOD_LOG_THROTTLE_MS = 30_000;
/** Hard cap on tracked in-flight `webRequest` entries per tab. */
export const MAX_PENDING_NETWORK_REQUESTS = 256;
/** Hard cap on tracked IDs for in-flight requests evicted from `pendingNetworkRequests`. */
export const MAX_EVICTED_PENDING_NETWORK_REQUEST_IDS = 1_024;
/** Hard cap on tracked in-flight CDP `Network.*` entries per tab. */
export const MAX_NETWORK_LOG_PENDING = 512;
/** Coalescing window for page-driven passive `emitStatus` updates. */
export const STATUS_EMIT_COALESCE_MS = 200;
/** Coalescing window for high-frequency console/network `notifyTabActivity` wakes. */
export const TAB_ACTIVITY_COALESCE_MS = 100;
/** Minimum interval between `tab_unresponsive` operational warning logs per tab. */
export const TAB_UNRESPONSIVE_LOG_THROTTLE_MS = 30_000;

/**
 * Fixed-capacity FIFO circular buffer with O(1) `push` and zero per-push array
 * copying. Only allocates an array when `toArray()` is read (e.g. on
 * `observe` / `snapshotDiagnostics`).
 */
export class BoundedRingBuffer<T> {
  private readonly capacity: number;
  private items: Array<T | undefined>;
  private head = 0;
  private count = 0;

  constructor(capacity: number) {
    this.capacity = Number.isFinite(capacity) ? Math.max(1, Math.floor(capacity)) : 1;
    this.items = new Array<T | undefined>(this.capacity);
  }

  get size(): number {
    return this.count;
  }

  push(item: T): void {
    if (this.count < this.capacity) {
      const tail = (this.head + this.count) % this.capacity;
      this.items[tail] = item;
      this.count += 1;
      return;
    }
    this.items[this.head] = item;
    this.head = (this.head + 1) % this.capacity;
  }

  toArray(limit = this.capacity): T[] {
    if (this.count === 0 || !Number.isFinite(limit) || limit <= 0) return [];
    const take = Math.min(this.count, Math.floor(limit));
    const startOffset = this.count - take;
    const out = new Array<T>(take);
    for (let index = 0; index < take; index += 1) {
      out[index] = this.items[(this.head + startOffset + index) % this.capacity] as T;
    }
    return out;
  }

  clear(): void {
    this.items = new Array<T | undefined>(this.capacity);
    this.head = 0;
    this.count = 0;
  }
}

export type DiagnosticFloodAdmission = {
  /** Whether the caller should ingest and allocate this event. */
  allowed: boolean;
  /** Whether this event crossed into a newly loggable suppression interval. */
  shouldLog: boolean;
  /** Cumulative suppressed events since the gate was created or last reset. */
  suppressedTotal: number;
  /** Suppressed events in the current rate-limit window. */
  suppressedInWindow: number;
};

/**
 * O(1), allocation-free per-tab flood gate for a single diagnostic channel.
 *
 * Callers check `admit(nowMs)` BEFORE formatting strings, allocating Date ISO
 * timestamps, normalizing headers, or cloning buffers, so a 50,000 events/sec
 * page loop costs only a few integer operations in Electron Main.
 */
export class DiagnosticFloodGate {
  private readonly maxPerWindow: number;
  private readonly windowMs: number;
  private readonly logThrottleMs: number;
  private windowStartMs = Number.NEGATIVE_INFINITY;
  private windowCount = 0;
  private windowSuppressed = 0;
  private totalSuppressed = 0;
  private lastSuppressedAtMs: number | null = null;
  private lastLoggedAtMs = Number.NEGATIVE_INFINITY;

  constructor(options: {
    maxPerWindow: number;
    windowMs?: number;
    logThrottleMs?: number;
  }) {
    this.maxPerWindow = Number.isFinite(options.maxPerWindow) ? Math.max(1, Math.floor(options.maxPerWindow)) : 1;
    const rawWindowMs = options.windowMs ?? DIAGNOSTIC_FLOOD_WINDOW_MS;
    this.windowMs = Number.isFinite(rawWindowMs) ? Math.max(1, Math.floor(rawWindowMs)) : DIAGNOSTIC_FLOOD_WINDOW_MS;
    const rawLogThrottleMs = options.logThrottleMs ?? DIAGNOSTIC_FLOOD_LOG_THROTTLE_MS;
    this.logThrottleMs = Number.isFinite(rawLogThrottleMs)
      ? Math.max(1, Math.floor(rawLogThrottleMs))
      : DIAGNOSTIC_FLOOD_LOG_THROTTLE_MS;
  }

  get limit(): number {
    return this.maxPerWindow;
  }

  get suppressedCount(): number {
    return this.totalSuppressed;
  }

  get suppressedAtMs(): number | null {
    return this.lastSuppressedAtMs;
  }

  admit(nowMs: number): DiagnosticFloodAdmission {
    if (nowMs - this.windowStartMs >= this.windowMs) {
      this.windowStartMs = nowMs;
      this.windowCount = 0;
      this.windowSuppressed = 0;
    }
    if (this.windowCount < this.maxPerWindow) {
      this.windowCount += 1;
      return {
        allowed: true,
        shouldLog: false,
        suppressedTotal: this.totalSuppressed,
        suppressedInWindow: this.windowSuppressed,
      };
    }
    this.windowSuppressed += 1;
    this.totalSuppressed += 1;
    this.lastSuppressedAtMs = nowMs;
    const shouldLog = nowMs - this.lastLoggedAtMs >= this.logThrottleMs;
    if (shouldLog) {
      this.lastLoggedAtMs = nowMs;
    }
    return {
      allowed: false,
      shouldLog,
      suppressedTotal: this.totalSuppressed,
      suppressedInWindow: this.windowSuppressed,
    };
  }

  reset(): void {
    this.windowStartMs = Number.NEGATIVE_INFINITY;
    this.windowCount = 0;
    this.windowSuppressed = 0;
    this.totalSuppressed = 0;
    this.lastSuppressedAtMs = null;
    this.lastLoggedAtMs = Number.NEGATIVE_INFINITY;
  }
}

/**
 * Inserts or updates `key` in `map` while enforcing a strict upper bound on
 * `map.size` via O(1) oldest-entry eviction (relying on JS `Map` insertion
 * order). Returns evicted keys (empty when nothing was evicted).
 */
export function setBoundedMapEntry<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxSize: number,
): K[] {
  const cap = Number.isFinite(maxSize) ? Math.max(1, Math.floor(maxSize)) : 1;
  if (map.has(key)) {
    map.set(key, value);
    return [];
  }
  const evicted: K[] = [];
  while (map.size >= cap) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
    evicted.push(oldest.value);
  }
  map.set(key, value);
  return evicted;
}

/**
 * Inserts `value` into `set` while enforcing a strict upper bound on `set.size`
 * via O(1) oldest-entry eviction.
 */
export function addBoundedSetEntry<T>(
  set: Set<T>,
  value: T,
  maxSize: number,
): void {
  const cap = Number.isFinite(maxSize) ? Math.max(1, Math.floor(maxSize)) : 1;
  if (set.has(value)) return;
  while (set.size >= cap) {
    const oldest = set.values().next();
    if (oldest.done) break;
    set.delete(oldest.value);
  }
  set.add(value);
}
