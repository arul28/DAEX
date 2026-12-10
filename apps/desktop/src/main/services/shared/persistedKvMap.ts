/** A kv store holding JSON values (the project or machine kv). */
export type JsonKv = {
  getJson: (key: string) => unknown;
  setJson: (key: string, value: unknown) => void;
};

/**
 * A bounded map of id to value, kept under one kv key so an app restart or
 * auto-update keeps it. Read once at creation, written on every change.
 * Insertion-ordered: `set` makes an id the newest, and past `max` the oldest
 * go first (the oldest `evictable` ones first, when given), never the entry
 * just set. Without a store it is memory only.
 */
export type PersistedKvMap<V> = {
  get: (id: string) => V | undefined;
  /** Stores `value` as the newest entry for `id`. */
  set: (id: string, value: V) => void;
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
  /** False for entries that must outlive newer ones when the map is full. */
  evictable?: (value: V) => boolean;
  onError?: (operation: "read" | "write", error: unknown) => void;
}): PersistedKvMap<V> {
  const { db, key, max } = args;
  const byId = new Map<string, V>();

  /** Never drops `keepId`, the entry just written: a full map must not swallow it. */
  const evict = (keepId?: string): void => {
    if (byId.size <= max) return;
    if (args.evictable) {
      for (const [id, value] of byId) {
        if (byId.size <= max) return;
        if (id !== keepId && args.evictable(value)) byId.delete(id);
      }
    }
    // Still over with only entries that should stay: the oldest of them go
    // (most likely from deleted chats), still never the one just written.
    for (const id of byId.keys()) {
      if (byId.size <= max) return;
      if (id !== keepId) byId.delete(id);
    }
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
      byId.delete(id);
      byId.set(id, value);
      evict(id);
      save();
    },
    delete: (id) => {
      if (!byId.delete(id)) return false;
      save();
      return true;
    },
    save,
  };
}
