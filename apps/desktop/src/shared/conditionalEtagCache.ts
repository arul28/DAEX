/**
 * Shared bounded LRU cache for conditional `ETag` / `If-None-Match` HTTP reads.
 *
 * Security & correctness invariants:
 * - Strictly scoped by the verified JWT payload `sub` claim (decoded as UTF-8).
 *   Callers without a `sub` claim skip conditional caching entirely.
 * - Tracks a monotonic `clearEpoch` incremented on `clear()` so in-flight
 *   responses that started before sign-out/account-switch can never resurrect
 *   stale entries after `clear()`.
 * - Callers capture `lookup()` BEFORE awaiting the network request so mid-flight
 *   LRU eviction never turns a `304 Not Modified` into an error.
 * - Zero dependencies so it stays safe in the hosted web client signed-out entry chunk.
 */

export interface ConditionalEtagLookup<T> {
  readonly subject: string;
  readonly url: string;
  readonly etag: string;
  readonly value: T;
  readonly epoch: number;
}

function decodeBase64UrlUtf8(segment: string): string | null {
  try {
    const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    if (typeof Buffer !== "undefined") {
      return Buffer.from(padded, "base64").toString("utf8");
    }
    if (typeof atob !== "function") return null;
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

export function jwtSubjectScope(token: string): string | null {
  const parts = token.split(".");
  if (parts.length < 2) return null;
  const decoded = decodeBase64UrlUtf8(parts[1]);
  if (!decoded) return null;
  try {
    const parsed: unknown = JSON.parse(decoded);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const sub = (parsed as Record<string, unknown>).sub;
    return typeof sub === "string" && sub.trim().length > 0 ? sub.trim() : null;
  } catch {
    return null;
  }
}

export function cloneConditionalCacheValue<T>(value: T): T {
  if (typeof structuredClone === "function") {
    try {
      return structuredClone(value);
    } catch {
      // Fall through to JSON round-trip for plain DTO objects.
    }
  }
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
}

interface StoredEntry<T> {
  etag: string;
  value: T;
}

export class ConditionalEtagCache<T> {
  private readonly maxEntries: number;
  private readonly cloneValue: (value: T) => T;
  private readonly entries = new Map<string, StoredEntry<T>>();
  private epoch = 0;

  constructor(options: { maxEntries?: number; clone?: (value: T) => T } = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? 32);
    this.cloneValue = options.clone ?? cloneConditionalCacheValue;
  }

  currentEpoch(): number {
    return this.epoch;
  }

  lookup(subject: string | null, url: string): ConditionalEtagLookup<T> | null {
    if (!subject) return null;
    const key = `${subject}\0${url}`;
    const entry = this.entries.get(key);
    if (!entry) return null;
    return {
      subject,
      url,
      etag: entry.etag,
      value: entry.value,
      epoch: this.epoch,
    };
  }

  touch(lookup: ConditionalEtagLookup<T>): T {
    if (lookup.epoch === this.epoch) {
      const key = `${lookup.subject}\0${lookup.url}`;
      const existing = this.entries.get(key);
      const entry: StoredEntry<T> = existing ?? {
        etag: lookup.etag,
        value: this.cloneValue(lookup.value),
      };
      this.entries.delete(key);
      this.entries.set(key, entry);
      this.evictIfNeeded();
    }
    return this.cloneValue(lookup.value);
  }

  store(
    subject: string | null,
    url: string,
    etag: string | null | undefined,
    value: T,
    startEpoch: number,
  ): void {
    if (!subject || startEpoch !== this.epoch) return;
    const trimmed = typeof etag === "string" ? etag.trim() : "";
    if (!trimmed) return;
    const key = `${subject}\0${url}`;
    this.entries.delete(key);
    this.entries.set(key, { etag: trimmed, value: this.cloneValue(value) });
    this.evictIfNeeded();
  }

  clear(): void {
    this.epoch += 1;
    this.entries.clear();
  }

  private evictIfNeeded(): void {
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

/**
 * Coalesces concurrent in-flight GET requests keyed by `(account/subject, url)`,
 * fenced by both the ETag cache's clear epoch and a local monotonic write epoch.
 * Reused values are cloned via `cloneConditionalCacheValue` so callers never
 * share mutable DTOs; mutations call `invalidateWrites()` so post-write reads
 * never join pre-write GETs.
 */
interface InFlightGet {
  promise: Promise<unknown>;
  etagEpoch: number;
  writeEpoch: number;
  /** Aborts the read once every caller that waited for it gave up. */
  abandon: AbortController;
  waiting: number;
}

/** `promise`, or a rejection as soon as `signal` aborts. */
async function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return await promise;
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
  });
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export class InFlightGetCoalescer {
  private writeEpoch = 0;
  private readonly inFlight = new Map<string, InFlightGet>();

  currentWriteEpoch(): number {
    return this.writeEpoch;
  }

  invalidateWrites(): void {
    this.writeEpoch += 1;
    this.inFlight.clear();
  }

  clear(): void {
    this.inFlight.clear();
  }

  peek(key: string, epochs: { etagEpoch: number; writeEpoch: number }): Promise<unknown> | null {
    return this.joinable(key, epochs)?.promise ?? null;
  }

  private joinable(key: string, epochs: { etagEpoch: number; writeEpoch: number }): InFlightGet | null {
    const existing = this.inFlight.get(key);
    return existing && existing.etagEpoch === epochs.etagEpoch && existing.writeEpoch === epochs.writeEpoch ? existing : null;
  }

  private drop(key: string, entry: InFlightGet): void {
    if (this.inFlight.get(key) === entry) this.inFlight.delete(key);
  }

  private begin<T>(
    key: string,
    epochs: { etagEpoch: number; writeEpoch: number },
    execute: (abandoned: AbortSignal) => Promise<T>,
  ): InFlightGet {
    const abandon = new AbortController();
    const entry: InFlightGet = {
      promise: execute(abandon.signal).finally(() => this.drop(key, entry)),
      etagEpoch: epochs.etagEpoch,
      writeEpoch: epochs.writeEpoch,
      abandon,
      waiting: 0,
    };
    this.inFlight.set(key, entry);
    return entry;
  }

  async start<T>(
    key: string,
    epochs: { etagEpoch: number; writeEpoch: number },
    execute: () => Promise<T>,
  ): Promise<T> {
    return await this.begin(key, epochs, execute).promise as T;
  }

  /**
   * Joins the read in flight, or starts one. A caller whose `signal` aborts
   * stops waiting, and nobody joins that read any more: its own retry must not
   * wait on the read that just hung. Callers still waiting keep it; the last
   * one to give up aborts it.
   */
  async run<T>(
    key: string,
    epochs: { etagEpoch: number; writeEpoch: number },
    execute: (abandoned: AbortSignal) => Promise<T>,
    options: { afterReuse?: () => void; signal?: AbortSignal } = {},
  ): Promise<T> {
    const { afterReuse, signal } = options;
    const existing = this.joinable(key, epochs);
    const entry = existing ?? this.begin(key, epochs, execute);
    entry.waiting += 1;
    try {
      const value = await untilAborted(entry.promise, signal);
      if (!existing) return value as T;
      afterReuse?.();
      return cloneConditionalCacheValue(value) as T;
    } finally {
      entry.waiting -= 1;
      if (signal?.aborted) {
        this.drop(key, entry);
        if (entry.waiting === 0) entry.abandon.abort();
      }
    }
  }
}
