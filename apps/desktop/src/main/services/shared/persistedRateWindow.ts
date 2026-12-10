/**
 * Rolling-window timestamps per id (wakes, spawns, lanes in the last hour),
 * kept in a kv store so an app restart or auto-update does not hand a loop a
 * fresh budget. Read once at creation, written on every change, pruned to the
 * window as it is read. Without a store it is memory only.
 */

export type RateWindowKv = {
  getJson: (key: string) => unknown;
  setJson: (key: string, value: unknown) => void;
};

export type PersistedRateWindow = {
  /** Times in the window for `id`, oldest first. */
  recent: (id: string, nowMs?: number) => number[];
  /** Adds `nowMs` for `id`. */
  note: (id: string, nowMs?: number) => void;
  /** Forgets `id`. */
  clear: (id: string) => void;
};

export function createPersistedRateWindow(args: {
  db: RateWindowKv | null | undefined;
  key: string;
  windowMs: number;
  /** Ids kept; the least recently noted go first. */
  maxIds?: number;
  /** Times kept per id. */
  maxPerId?: number;
  now?: () => number;
  onError?: (operation: "read" | "write", error: unknown) => void;
}): PersistedRateWindow {
  const { db, key, windowMs } = args;
  const maxIds = args.maxIds ?? 256;
  const maxPerId = args.maxPerId ?? 1_000;
  const now = args.now ?? (() => Date.now());
  const byId = new Map<string, number[]>();

  const inWindow = (times: readonly number[], nowMs: number): number[] =>
    times.filter((at) => nowMs - at < windowMs && at <= nowMs + 60_000).slice(-maxPerId);

  try {
    const stored = db?.getJson(key);
    if (stored && typeof stored === "object" && !Array.isArray(stored)) {
      // Pruned on first use, against the clock the caller reads by.
      for (const [id, times] of Object.entries(stored as Record<string, unknown>)) {
        if (!Array.isArray(times)) continue;
        const kept = times.filter((at): at is number => typeof at === "number" && Number.isFinite(at)).slice(-maxPerId);
        if (kept.length) byId.set(id, kept);
      }
      while (byId.size > maxIds) {
        const oldest = byId.keys().next().value;
        if (oldest === undefined) break;
        byId.delete(oldest);
      }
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
    recent: (id, nowMs = now()) => {
      const current = byId.get(id);
      if (!current) return [];
      const kept = inWindow(current, nowMs);
      if (kept.length === current.length) return [...kept];
      if (kept.length) byId.set(id, kept);
      else byId.delete(id);
      save();
      return [...kept];
    },
    note: (id, nowMs = now()) => {
      const kept = inWindow(byId.get(id) ?? [], nowMs);
      kept.push(nowMs);
      byId.delete(id);
      byId.set(id, kept);
      while (byId.size > maxIds) {
        const oldest = byId.keys().next().value;
        if (oldest === undefined) break;
        byId.delete(oldest);
      }
      save();
    },
    clear: (id) => {
      if (byId.delete(id)) save();
    },
  };
}
