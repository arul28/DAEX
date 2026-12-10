import type { RateWindowKv } from "../shared/persistedRateWindow";

/**
 * How many turns DAEX may start in one scout (or CTO) thread on its own
 * since the person last typed there: child reports, follow news, stall
 * nudges, another agent's message, a one-shot wake. Past it, automatic wakes
 * stop and the thread says once that it paused; the person's next message
 * starts the count over. No quota or clock is involved, so a scout that wakes
 * a child that wakes the scout cannot go on forever while nobody watches.
 */
export const MAX_UNATTENDED_SCOUT_WAKES = 30;

/** kv key of the per-thread counts, so a restart or update keeps them. */
export const SCOUT_WAKE_CHAIN_KV_KEY = "cto:wake-chain:v1";
/** Threads kept; the least recently woken go first. */
const MAX_TRACKED_THREADS = 500;

type ChainEntry = { depth: number; noticed: boolean; at: number };

export type ScoutWakeChain = {
  /** Automatic turns started in the thread since the person last typed there. */
  depth: (sessionId: string) => number;
  /** True when automatic wakes into the thread are stopped. */
  paused: (sessionId: string) => boolean;
  /**
   * One automatic wake is about to start a turn. False (and nothing counted)
   * when the thread is already paused.
   */
  admit: (sessionId: string) => boolean;
  /** True the first time it is asked for a pause, so the notice is written once. */
  claimPauseNotice: (sessionId: string) => boolean;
  /** The person typed in the thread: the count starts over. */
  reset: (sessionId: string) => void;
};

export function createScoutWakeChain(args: {
  db: RateWindowKv | null | undefined;
  maxDepth?: number;
  now?: () => number;
  onError?: (operation: "read" | "write", error: unknown) => void;
}): ScoutWakeChain {
  const maxDepth = args.maxDepth ?? MAX_UNATTENDED_SCOUT_WAKES;
  const now = args.now ?? (() => Date.now());
  const entries = new Map<string, ChainEntry>();

  try {
    const stored = args.db?.getJson(SCOUT_WAKE_CHAIN_KV_KEY);
    if (stored && typeof stored === "object" && !Array.isArray(stored)) {
      for (const [sessionId, raw] of Object.entries(stored as Record<string, unknown>)) {
        const entry = raw as Partial<ChainEntry> | null;
        if (!entry || typeof entry.depth !== "number" || !Number.isFinite(entry.depth) || entry.depth <= 0) continue;
        entries.set(sessionId, {
          depth: Math.floor(entry.depth),
          noticed: entry.noticed === true,
          at: typeof entry.at === "number" ? entry.at : 0,
        });
      }
    }
  } catch (error) {
    args.onError?.("read", error);
  }

  const save = (): void => {
    if (!args.db) return;
    try {
      args.db.setJson(SCOUT_WAKE_CHAIN_KV_KEY, Object.fromEntries(entries));
    } catch (error) {
      args.onError?.("write", error);
    }
  };

  const depth = (sessionId: string): number => entries.get(sessionId)?.depth ?? 0;
  const paused = (sessionId: string): boolean => depth(sessionId) >= maxDepth;

  return {
    depth,
    paused,
    admit: (sessionId) => {
      if (paused(sessionId)) return false;
      const previous = entries.get(sessionId);
      entries.delete(sessionId);
      entries.set(sessionId, { depth: (previous?.depth ?? 0) + 1, noticed: false, at: now() });
      while (entries.size > MAX_TRACKED_THREADS) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      save();
      return true;
    },
    claimPauseNotice: (sessionId) => {
      const entry = entries.get(sessionId);
      if (!entry || entry.depth < maxDepth || entry.noticed) return false;
      entry.noticed = true;
      save();
      return true;
    },
    reset: (sessionId) => {
      if (entries.delete(sessionId)) save();
    },
  };
}
