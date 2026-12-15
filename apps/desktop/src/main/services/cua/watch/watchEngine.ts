/**
 * Watch mode: "wake me when the build fails", with no model in the loop.
 *
 * A watch is a predicate checked locally, and only after the screen moved:
 *
 *   frame ring change ─(inside the watch's region?)→ pending
 *        → debounce / settle / cooldown ─→ one accessibility (or OCR) probe
 *        → predicate matches ─→ fire
 *
 * While the screen is still, nothing runs but the ring's idle samples: no
 * probe, no tree walk, no tokens. Patterns are compiled by `compileWatchRegex`
 * and the text they read is bounded, so an agent's regex cannot hang the brain.
 * Fires carry which predicate parts matched, never the matched text, so the
 * watch's own logs and counters never hold screen text.
 */

import type {
  CuaFrameRect,
  CuaWatchEndReason,
  CuaWatchFire,
  CuaWatchInfo,
  CuaWatchPredicate,
} from "../../../../shared/types/cuaFrameRing";
import type { FrameRing, FrameRingChange } from "../frameRing/frameRing";
import type { FrameRingSampler } from "../frameRing/sampler";
import { rectsIntersect, rectTileBits } from "../frameRing/tileGrid";
import { compileWatchRegex, matchesAnyWatchText, WatchPatternTooSlowError, WatchPredicateError } from "./safeRegex";

export const MAX_WATCHES_PER_LANE = 16;
const MAX_PROBE_TEXTS = 2_000;
const MAX_APP_FILTER_LENGTH = 200;
const DEFAULT_TTL_MS = 30 * 60_000;
const MAX_TTL_MS = 24 * 60 * 60_000;

/** What one probe saw: the lane's windows and the text on them, in frame pixels. */
export type WatchProbeResult = {
  windows: Array<{ appName: string; bundleId?: string | null; title?: string | null }>;
  texts: Array<{ text: string; appName?: string | null; rect?: CuaFrameRect | null }>;
};

export type WatchProbe = (request: {
  /** Only this region changed; a probe may read just it. */
  region: CuaFrameRect | null;
  needsText: boolean;
}) => Promise<WatchProbeResult>;

export type WatchEngineDeps = {
  laneId: string;
  ring: FrameRing;
  sampler: FrameRingSampler;
  probe: WatchProbe;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  /** Counters only; see the file comment. */
  onMetric?: (event: "watch_check" | "watch_fire" | "watch_end" | "watch_probe_failed", fields: Record<string, number | string | boolean>) => void;
};

export type WatchRegistration = {
  predicate: CuaWatchPredicate;
  onFire: (fire: CuaWatchFire) => void;
  onEnd?: (info: CuaWatchInfo) => void;
  /** Ends the watch after this long. Default 30 min, at most 24 h. */
  ttlMs?: number;
};

type Watch = {
  info: CuaWatchInfo;
  app: string | null;
  title: RegExp | null;
  text: RegExp | null;
  region: CuaFrameRect | null;
  requireSettledMs: number;
  debounceMs: number;
  cooldownMs: number;
  maxFires: number;
  onFire: (fire: CuaWatchFire) => void;
  onEnd?: (info: CuaWatchInfo) => void;
  pending: boolean;
  checking: boolean;
  /** When the oldest unchecked change arrived. */
  pendingSince: number;
  /** Failed probes in a row; the change they read stays pending, backed off. */
  probeFailures: number;
  retryAt: number;
  lastDirtyAt: number;
  lastCheckAt: number;
  lastFireAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  expiry: ReturnType<typeof setTimeout> | null;
  releaseDemand: () => void;
};

export type WatchEngine = {
  register(registration: WatchRegistration): CuaWatchInfo;
  cancel(watchId: string): boolean;
  list(): CuaWatchInfo[];
  readonly activeCount: number;
  dispose(reason?: CuaWatchEndReason): void;
};

const clampMs = (value: number | null | undefined, fallback: number, max: number) =>
  (typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(0, Math.round(value))) : fallback);

function readRegion(region: CuaFrameRect | null | undefined): CuaFrameRect | null {
  if (!region) return null;
  const { x, y, width, height } = region;
  if (![x, y, width, height].every((n) => typeof n === "number" && Number.isFinite(n)) || width <= 0 || height <= 0) {
    throw new WatchPredicateError("Watch region needs a finite x, y and a positive width and height.");
  }
  return { x, y, width, height };
}

const appMatches = (needle: string, appName: string, bundleId?: string | null) =>
  appName.toLowerCase().includes(needle) || Boolean(bundleId && bundleId.toLowerCase().includes(needle));

export function createWatchEngine(deps: WatchEngineDeps): WatchEngine {
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => {
    const timer = setTimeout(fn, ms);
    (timer as { unref?: () => void }).unref?.();
    return timer;
  });
  const clearTimer = deps.clearTimer ?? ((timer: ReturnType<typeof setTimeout>) => clearTimeout(timer));
  const watches = new Map<string, Watch>();
  let disposed = false;
  let counter = 0;

  const end = (watch: Watch, reason: CuaWatchEndReason) => {
    if (!watch.info.active) return;
    watch.info.active = false;
    watch.info.endReason = reason;
    watches.delete(watch.info.watchId);
    if (watch.timer) clearTimer(watch.timer);
    if (watch.expiry) clearTimer(watch.expiry);
    watch.timer = null;
    watch.expiry = null;
    watch.releaseDemand();
    deps.onMetric?.("watch_end", { reason, fires: watch.info.fireCount, checks: watch.info.checks });
    try { watch.onEnd?.({ ...watch.info }); } catch { /* the listener's own failure */ }
  };

  const schedule = (watch: Watch) => {
    if (!watch.info.active || !watch.pending || watch.checking) return;
    // Debounce waits for a pause, but never past maxWait: a caret or spinner
    // that never pauses must not silence the watch. Settling is judged in
    // `check`, spinners aside, so it only sets the earliest look here.
    const maxWaitMs = Math.max(1_000, watch.debounceMs * 4);
    const due = Math.max(
      Math.min(watch.lastDirtyAt + watch.debounceMs, watch.pendingSince + maxWaitMs),
      watch.lastCheckAt + watch.debounceMs,
      watch.lastFireAt + watch.cooldownMs,
      watch.pendingSince + watch.requireSettledMs,
      watch.retryAt,
    );
    if (watch.timer) clearTimer(watch.timer);
    watch.timer = setTimer(() => {
      watch.timer = null;
      void check(watch);
    }, Math.max(0, due - now()));
  };

  const check = async (watch: Watch) => {
    if (!watch.info.active || watch.checking || !watch.pending) return;
    if (watch.requireSettledMs > 0) {
      const quiet = deps.ring.quietFor({ region: watch.region, ignoreOscillating: true });
      const quietFor = quiet?.quietForMs ?? 0;
      if (quietFor < watch.requireSettledMs) {
        // Still moving: look again once it could have settled.
        watch.timer = setTimer(() => {
          watch.timer = null;
          void check(watch);
        }, Math.max(16, watch.requireSettledMs - quietFor));
        return;
      }
    }
    watch.pending = false;
    watch.checking = true;
    watch.lastCheckAt = now();
    watch.info.checks += 1;
    const started = now();
    let matched: CuaWatchFire["matched"] | null = null;
    try {
      matched = await evaluate(watch);
      watch.probeFailures = 0;
      deps.onMetric?.("watch_check", { probeMs: now() - started, matched: Boolean(matched) });
    } catch (error) {
      if (error instanceof WatchPatternTooSlowError) {
        watch.checking = false;
        end(watch, "pattern_too_slow");
        return;
      }
      // The change was never read: keep it pending, and back off so a
      // helper that keeps failing is not asked twice a second.
      watch.probeFailures += 1;
      watch.retryAt = now() + Math.min(30_000, 1_000 * 2 ** Math.min(5, watch.probeFailures - 1));
      if (!watch.pending) watch.pendingSince = started;
      watch.pending = true;
      deps.onMetric?.("watch_probe_failed", { probeMs: now() - started, consecutive: watch.probeFailures });
    } finally {
      watch.checking = false;
    }
    if (!watch.info.active) return;
    if (matched) {
      watch.info.fireCount += 1;
      watch.lastFireAt = now();
      const fire: CuaWatchFire = {
        watchId: watch.info.watchId,
        laneId: deps.laneId,
        firedAtMs: watch.lastFireAt,
        fireCount: watch.info.fireCount,
        matched,
        motion: deps.ring.summarizeMotion().text,
      };
      deps.onMetric?.("watch_fire", { fireCount: watch.info.fireCount, settleMs: Math.max(0, watch.lastFireAt - watch.lastDirtyAt) });
      try { watch.onFire(fire); } catch { /* the listener's own failure */ }
      if (watch.info.fireCount >= watch.maxFires) {
        end(watch, "max_fires");
        return;
      }
    }
    // A change that arrived during the probe is checked on its own schedule.
    schedule(watch);
  };

  const evaluate = async (watch: Watch): Promise<CuaWatchFire["matched"] | null> => {
    const matched: CuaWatchFire["matched"] = [];
    if (watch.region) matched.push("region");
    if (!watch.app && !watch.title && !watch.text) return matched.length ? matched : ["region"];
    const seen = await deps.probe({ region: watch.region, needsText: Boolean(watch.text) });
    const windows = watch.app
      ? seen.windows.filter((w) => appMatches(watch.app!, w.appName, w.bundleId))
      : seen.windows;
    if (watch.app) {
      if (!windows.length) return null;
      matched.push("app");
    }
    if (watch.title) {
      const titles = windows.flatMap((w) => (typeof w.title === "string" ? [w.title] : []));
      if (!matchesAnyWatchText(watch.title, titles)) return null;
      matched.push("window_title");
    }
    if (watch.text) {
      const texts = seen.texts.slice(0, MAX_PROBE_TEXTS).filter((entry) =>
        (!watch.app || !entry.appName || appMatches(watch.app, entry.appName)) &&
        (!watch.region || !entry.rect || rectsIntersect(watch.region, entry.rect)));
      if (!matchesAnyWatchText(watch.text, texts.map((entry) => entry.text))) return null;
      matched.push("text");
    }
    return matched;
  };

  const onChange = (change: FrameRingChange) => {
    for (const watch of watches.values()) {
      if (watch.region && !change.resized) {
        const region = rectTileBits(watch.region, change.shape);
        let hit = false;
        for (let i = 0; i < region.length && !hit; i += 1) hit = ((region[i] ?? 0) & (change.dirty[i] ?? 0)) !== 0;
        if (!hit) continue;
      }
      if (!watch.pending) watch.pendingSince = change.atMs;
      watch.pending = true;
      watch.lastDirtyAt = change.atMs;
      schedule(watch);
    }
  };
  const unsubscribe = deps.ring.onChange(onChange);

  return {
    register(registration) {
      if (disposed) throw new WatchPredicateError("This lane's watches have stopped.");
      if (watches.size >= MAX_WATCHES_PER_LANE) {
        throw new WatchPredicateError(`A lane can hold at most ${MAX_WATCHES_PER_LANE} watches. Cancel one first.`);
      }
      const p = registration.predicate ?? {};
      const appRaw = typeof p.appBundleOrProcess === "string" ? p.appBundleOrProcess.trim() : "";
      if (appRaw.length > MAX_APP_FILTER_LENGTH) throw new WatchPredicateError("Watch app filter is too long.");
      const title = p.windowTitleRegex ? compileWatchRegex(p.windowTitleRegex) : null;
      const text = p.textRegex ? compileWatchRegex(p.textRegex) : null;
      const region = readRegion(p.region);
      counter += 1;
      const createdAt = now();
      const info: CuaWatchInfo = {
        watchId: `watch-${createdAt.toString(36)}-${counter}`,
        laneId: deps.laneId,
        createdAtMs: createdAt,
        fireCount: 0,
        checks: 0,
        active: true,
        endReason: null,
      };
      const watch: Watch = {
        info,
        app: appRaw ? appRaw.toLowerCase() : null,
        title,
        text,
        region,
        requireSettledMs: clampMs(p.requireSettledMs, 0, 60_000),
        debounceMs: clampMs(p.debounceMs, 250, 60_000),
        cooldownMs: clampMs(p.cooldownMs, 5_000, 60 * 60_000),
        maxFires: Math.max(1, Math.min(1_000, Math.floor(p.maxFires ?? 1))),
        onFire: registration.onFire,
        ...(registration.onEnd ? { onEnd: registration.onEnd } : {}),
        pending: false,
        checking: false,
        pendingSince: -Infinity,
        probeFailures: 0,
        retryAt: -Infinity,
        lastDirtyAt: -Infinity,
        lastCheckAt: -Infinity,
        lastFireAt: -Infinity,
        timer: null,
        expiry: null,
        // A watch keeps the ring sampling at its idle cadence, and no faster.
        releaseDemand: deps.sampler.demand(),
      };
      watches.set(info.watchId, watch);
      watch.expiry = setTimer(() => end(watch, "expired"), clampMs(registration.ttlMs, DEFAULT_TTL_MS, MAX_TTL_MS));
      return { ...info };
    },
    cancel(watchId) {
      const watch = watches.get(watchId);
      if (!watch) return false;
      end(watch, "cancelled");
      return true;
    },
    list() {
      return [...watches.values()].map((watch) => ({ ...watch.info }));
    },
    get activeCount() { return watches.size; },
    dispose(reason = "disposed") {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      for (const watch of [...watches.values()]) end(watch, reason);
    },
  };
}
