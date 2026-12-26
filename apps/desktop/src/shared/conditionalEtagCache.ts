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

interface InFlightGet {
  promise: Promise<unknown>;
  etagEpoch: number;
  writeEpoch: number;
}

/**
 * Coalesces concurrent in-flight GET requests keyed by `(account/subject, url)`,
 * fenced by both the ETag cache's clear epoch and a local monotonic write epoch.
 * Reused values are cloned via `cloneConditionalCacheValue` so callers never
 * share mutable DTOs; mutations call `invalidateWrites()` so post-write reads
 * never join pre-write GETs.
 */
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

  private begin(
    key: string,
    epochs: { etagEpoch: number; writeEpoch: number },
    execute: () => Promise<unknown>,
  ): InFlightGet {
    const entry: InFlightGet = {
      promise: execute().finally(() => this.drop(key, entry)),
      etagEpoch: epochs.etagEpoch,
      writeEpoch: epochs.writeEpoch,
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
   * Joins the read in flight, or starts one. Once a caller's `overdue` aborts,
   * nobody joins that read any more, so a retry sends a request of its own.
   * Everyone who already waits for it still gets its answer.
   */
  async run<T>(
    key: string,
    epochs: { etagEpoch: number; writeEpoch: number },
    execute: () => Promise<T>,
    options: { afterReuse?: () => void; overdue?: AbortSignal } = {},
  ): Promise<T> {
    const { afterReuse, overdue } = options;
    const existing = this.joinable(key, epochs);
    const entry = existing ?? this.begin(key, epochs, execute);
    const retire = () => this.drop(key, entry);
    // Never fires for a caller already late when it gets here: that says nothing about this read.
    overdue?.addEventListener("abort", retire, { once: true });
    try {
      const value = await entry.promise;
      if (!existing) return value as T;
      afterReuse?.();
      return cloneConditionalCacheValue(value) as T;
    } finally {
      overdue?.removeEventListener("abort", retire);
    }
  }
}
