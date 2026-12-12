/** A kv store holding JSON values (the project or machine kv). */
export type JsonKv = {
  getJson: (key: string) => unknown;
  setJson: (key: string, value: unknown) => void;
};

/**
 * A bounded map of id to value, kept under one kv key so an app restart or
 * auto-update keeps it. Read once at creation, written on every change.
 * Insertion-ordered: `set` makes an id the newest, and past `max` the oldest
 * go first. With `evictable`, only evictable entries go, and a map full of
 * the others refuses new ids. Without a store it is memory only.
 */
export type PersistedKvMap<V> = {
  get: (id: string) => V | undefined;
  /**
   * Stores `value` as the newest entry for `id`. False (nothing stored) for a
   * new id when the map is full of entries that must stay (`evictable`).
   */
  set: (id: string, value: V) => boolean;
  /** Forgets `id`; true when it was there. */
  delete: (id: string) => boolean;
  /** Writes the map after a caller changed a stored value in place. */
  save: () => void;
};

export function createPersistedKvMap<V>(args: {
  db: JsonKv | null | undefined;
  key: string;
  max: number;
  /** A stored value, or null to drop it. */
  parse: (raw: unknown) => V | null;
  /**
   * False for entries that must outlive newer ones: they are never evicted to
   * make room, and a full map of them refuses new ids instead.
   */
  evictable?: (value: V) => boolean;
  onError?: (operation: "read" | "write", error: unknown) => void;
}): PersistedKvMap<V> {
  const { db, key, max } = args;
  const byId = new Map<string, V>();

  /** Never drops `keepId`, the entry just written. */
  const evict = (keepId?: string): void => {
    if (byId.size <= max) return;
    if (args.evictable) {
      for (const [id, value] of byId) {
        if (byId.size <= max) return;
        if (id !== keepId && args.evictable(value)) byId.delete(id);
      }
      // Only must-keep entries left: `set` refuses new ids, so this is a
      // stored map over a lowered `max` at load; it stays as stored.
      return;
    }
    for (const id of byId.keys()) {
      if (byId.size <= max) return;
      if (id !== keepId) byId.delete(id);
    }
  };
  const fullOfKeepers = (id: string): boolean => {
    if (!args.evictable || byId.has(id) || byId.size < max) return false;
    for (const [other, value] of byId) {
      if (other !== id && args.evictable(value)) return false;
    }
    return true;
  };

  try {
    const stored = db?.getJson(key);
    if (stored && typeof stored === "object" && !Array.isArray(stored)) {
      for (const [id, raw] of Object.entries(stored as Record<string, unknown>)) {
        const value = args.parse(raw);
        if (value !== null) byId.set(id, value);
      }
      evict();
    }
  } catch (error) {
    args.onError?.("read", error);
  }

  const save = (): void => {
    if (!db) return;
    try {
      db.setJson(key, Object.fromEntries(byId));
    } catch (error) {
      args.onError?.("write", error);
    }
  };

  return {
    get: (id) => byId.get(id),
    set: (id, value) => {
      if (fullOfKeepers(id)) return false;
      byId.delete(id);
      byId.set(id, value);
      evict(id);
      save();
      return true;
    },
    delete: (id) => {
      if (!byId.delete(id)) return false;
      save();
      return true;
    },
    save,
  };
}
