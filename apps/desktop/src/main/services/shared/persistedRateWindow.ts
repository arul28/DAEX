/**
 * Rolling-window timestamps per id (wakes, spawns, lanes in the last hour),
 * kept in a kv store so an app restart or auto-update does not hand a loop a
 * fresh budget. Read once at creation, written on every change, pruned to the
 * window as it is read. Without a store it is memory only.
 */

import { createPersistedKvMap, type JsonKv } from "./persistedKvMap";

export type RateWindowKv = JsonKv;

export type PersistedRateWindow = {
  /** Times in the window for `id`, oldest first. */
  recent: (id: string, nowMs?: number) => number[];
  /** Adds `nowMs` for `id`. */
  note: (id: string, nowMs?: number) => void;
  /** Takes back one time noted for `id` at `at` (a refund for work that never ran). */
  remove: (id: string, at: number) => void;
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
  const byId = createPersistedKvMap<number[]>({
    db,
    key,
    max: maxIds,
    // Pruned on first use, against the clock the caller reads by.
    parse: (times) => {
      if (!Array.isArray(times)) return null;
      const kept = times.filter((at): at is number => typeof at === "number" && Number.isFinite(at)).slice(-maxPerId);
      return kept.length ? kept : null;
    },
    onError: args.onError,
  });

  const inWindow = (times: readonly number[], nowMs: number): number[] =>
    times.filter((at) => nowMs - at < windowMs && at <= nowMs + 60_000).slice(-maxPerId);

  return {
    recent: (id, nowMs = now()) => {
      const current = byId.get(id);
      if (!current) return [];
      const kept = inWindow(current, nowMs);
      if (kept.length === current.length) return [...kept];
      if (kept.length) {
        // Pruning keeps the id's place; only a new time makes it the newest.
        current.splice(0, current.length, ...kept);
        byId.save();
      } else {
        byId.delete(id);
      }
      return [...kept];
    },
    note: (id, nowMs = now()) => {
      const kept = inWindow(byId.get(id) ?? [], nowMs);
      kept.push(nowMs);
      byId.set(id, kept);
    },
    remove: (id, at) => {
      const current = byId.get(id);
      const index = current ? current.lastIndexOf(at) : -1;
      if (!current || index < 0) return;
      current.splice(index, 1);
      if (current.length) byId.save();
      else byId.delete(id);
    },
    clear: (id) => {
      byId.delete(id);
    },
  };
}
