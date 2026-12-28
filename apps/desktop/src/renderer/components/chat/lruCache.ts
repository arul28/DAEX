/** A small least-recently-used map: reads refresh an entry, the oldest goes past the limit. */
export class LRUCache<K, V> {
  private map = new Map<K, V>();
  constructor(private maxSize: number) {}

  /** True when `key` is held, even when its value is `null`. */
  has(key: K): boolean {
    return this.map.has(key);
  }

  get(key: K): V | undefined {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key) as V;
    // Move to end (most recently used)
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  delete(key: K): boolean {
    return this.map.delete(key);
  }

  deleteMatching(predicate: (key: K, value: V) => boolean): void {
    for (const [key, value] of [...this.map.entries()]) {
      if (predicate(key, value)) this.map.delete(key);
    }
  }

  clear(): void {
    this.map.clear();
  }

  trimTo(limit: number): void {
    for (const key of this.map.keys()) {
      if (this.map.size <= limit) break;
      this.map.delete(key);
    }
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxSize) {
      // Delete the oldest (first) entry
      const firstKey = this.map.keys().next().value;
      if (firstKey !== undefined) this.map.delete(firstKey);
    }
    this.map.set(key, value);
  }
}
