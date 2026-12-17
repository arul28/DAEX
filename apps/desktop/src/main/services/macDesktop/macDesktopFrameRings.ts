/**
 * One frame ring and one watch engine per lane screen (Mac and Windows seats).
 *
 * The rings are lazy: a lane gets one the first time something reads it (an
 * observe, an action, a settle, a watch). A ring samples only while it is
 * wanted (see `createFrameRingSampler`) and goes when the lane's screen does,
 * ending every watch on it with `lane_stopped`.
 *
 * What crosses the log/Sentry bridge from here is counters and closed words:
 * no screen text, no titles, no app names, no pixels.
 */

import type {
  CuaFrameEffect,
  CuaFrameMark,
  CuaFrameMotionSummary,
  CuaFrameRect,
  CuaFrameRingStats,
  CuaFrameSettleOptions,
  CuaFrameSettleResult,
  CuaWatchEndReason,
  CuaWatchInfo,
} from "../../../shared/types/cuaFrameRing";
import type { MacDesktopObservation } from "../../../shared/types/macDesktop";
import { FrameRing } from "../cua/frameRing/frameRing";
import { parseDriverFrameSample } from "../cua/frameRing/driverSample";
import { createFrameRingSampler, type FrameRingSampler } from "../cua/frameRing/sampler";
import { createWatchEngine, type WatchEngine, type WatchProbeResult } from "../cua/watch/watchEngine";
import type { WatchRegistration } from "../cua/watch/watchEngine";
import type { Logger } from "../logging/logger";

/** An older helper (or Linux's) with no `frame.sample`: never asked again for the lane. */
const UNKNOWN_OP = "unknown_op";
const ERROR_CODE = /^[A-Za-z_]{1,64}$/;
/**
 * The shortest gap between two watch probes of one lane, however many watches
 * it has. The helpers keep a lane's last 6–8 observations for element handles,
 * so probing faster would expire the handles an agent is about to click.
 */
const MIN_PROBE_GAP_MS = 1_500;

type LaneRing = {
  ring: FrameRing;
  sampler: FrameRingSampler;
  watches: WatchEngine;
  lastCapturedAtMs: number | null;
  lastStreamFrameSeq: number | null;
};

export type MacDesktopFrameRingsDeps = {
  logger: Logger;
  /**
   * One `frame.sample` for the lane, or null when no driver runs. Throws the
   * driver's error.
   */
  requestSample: (laneId: string, full: boolean) => Promise<unknown> | null;
  /** An accessibility read of the lane, no screenshot: the watch probe. */
  observe: (laneId: string) => Promise<MacDesktopObservation>;
  hasDisplay: (laneId: string) => boolean;
  now?: () => number;
};

export type MacDesktopFrameRings = ReturnType<typeof createMacDesktopFrameRings>;

/** An element or window frame (screen points) in the ring's frame pixels. */
function toFramePixels(frame: { x: number; y: number; width: number; height: number }, observation: MacDesktopObservation,
  frameWidth: number | null): CuaFrameRect {
  const display = observation.display;
  const origin = display.origin ?? { x: 0, y: 0 };
  const scale = frameWidth && display.width > 0 ? frameWidth / display.width : display.scale || 1;
  return {
    x: Math.round((frame.x - origin.x) * scale),
    y: Math.round((frame.y - origin.y) * scale),
    width: Math.round(frame.width * scale),
    height: Math.round(frame.height * scale),
  };
}

export function createMacDesktopFrameRings(deps: MacDesktopFrameRingsDeps) {
  const now = deps.now ?? Date.now;
  const lanes = new Map<string, LaneRing>();
  /** Lanes whose driver answered `unknown_op`: an older helper, never asked again. */
  const unsupported = new Set<string>();
  let disposed = false;

  const metric = (event: string, fields: Record<string, number | string | boolean>) =>
    deps.logger.info(`cua.${event}`, fields);

  /**
   * The lane's watch probes share one observe, at most one per
   * MIN_PROBE_GAP_MS: callers that ask before a read starts all get that read,
   * which is never older than their request.
   */
  const sharedObserve = (laneId: string, alive: () => boolean) => {
    let lastStartAt = -Infinity;
    let running: Promise<unknown> | null = null;
    let queued: Promise<MacDesktopObservation> | null = null;
    const read = async (): Promise<MacDesktopObservation> => {
      // Always yields first, so `queued` holds this read before it can start
      // (and clear `queued` again below).
      await (running ? running.catch(() => undefined) : undefined);
      const wait = lastStartAt + MIN_PROBE_GAP_MS - now();
      if (wait > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, wait);
          (timer as { unref?: () => void }).unref?.();
        });
      }
      queued = null;
      if (!alive()) throw new Error("The lane's watches have stopped.");
      lastStartAt = now();
      const mine = deps.observe(laneId);
      running = mine;
      try {
        return await mine;
      } finally {
        if (running === mine) running = null;
      }
    };
    return () => (queued ??= read());
  };

  const probe = (ring: FrameRing, observe: () => Promise<MacDesktopObservation>) => async (request: { needsText: boolean }): Promise<WatchProbeResult> => {
    const observation = await observe();
    const frameWidth = ring.gridShape?.width ?? null;
    const windows = observation.windows.map((w) => ({ appName: w.appName, bundleId: w.bundleId, title: w.title }));
    const appByWindow = new Map(observation.windows.map((w) => [w.id, w.appName]));
    const texts: WatchProbeResult["texts"] = [];
    if (request.needsText) {
      for (const element of observation.elements) {
        const appName = element.windowId != null ? appByWindow.get(element.windowId) ?? null : null;
        const rect = toFramePixels(element.frame, observation, frameWidth);
        for (const text of [element.title, element.label, element.value, element.help]) {
          if (typeof text === "string" && text.trim()) texts.push({ text, appName, rect });
        }
      }
      for (const w of observation.windows) {
        if (w.title) texts.push({ text: w.title, appName: w.appName, rect: toFramePixels(w.frame, observation, frameWidth) });
      }
    }
    return { windows, texts };
  };

  const laneRing = (laneId: string): LaneRing | null => {
    if (disposed || unsupported.has(laneId) || !deps.hasDisplay(laneId)) return null;
    const existing = lanes.get(laneId);
    if (existing) return existing;
    const ring = new FrameRing({ now });
    const entryState = {
      lastCapturedAtMs: null as number | null,
      lastStreamFrameSeq: null as number | null,
    };
    const sampler = createFrameRingSampler({
      ring,
      now,
      sample: async () => {
        if (!deps.hasDisplay(laneId)) return null;
        const sentAt = now();
        const pending = deps.requestSample(laneId, !ring.warm);
        if (!pending) return null;
        try {
          const raw = await pending;
          const rawObj = raw && typeof raw === "object" ? raw as Record<string, unknown> : null;
          const rawCapturedAtMs = typeof rawObj?.capturedAtMs === "number" && Number.isFinite(rawObj.capturedAtMs) && rawObj.capturedAtMs > 0
            ? rawObj.capturedAtMs
            : null;
          const rawFrameSeq = typeof rawObj?.frameSeq === "number" && Number.isFinite(rawObj.frameSeq)
            ? rawObj.frameSeq
            : null;
          const sample = parseDriverFrameSample(raw, now);
          if (!sample) return null;
          if (sample.stale) return sample;
          // N-05: carry the driver's real capture timestamp and frame sequence.
          // Never stamp a fresh `sentAt` onto a frozen/repeated idle SCStream
          // buffer, or `FrameRing.settle()` can be tricked by a stalled stream.
          let capturedAtMs: number;
          const isIdleStream = sample.source === "sck_stream" && !sample.changed;
          const sameStreamSeq = isIdleStream && rawFrameSeq !== null && entryState.lastStreamFrameSeq !== null
            && rawFrameSeq === entryState.lastStreamFrameSeq;
          if (sameStreamSeq) {
            capturedAtMs = entryState.lastCapturedAtMs ?? (rawCapturedAtMs !== null ? Math.min(rawCapturedAtMs, sentAt) : sentAt);
          } else if (isIdleStream) {
            if (rawCapturedAtMs !== null) {
              capturedAtMs = Math.min(rawCapturedAtMs, sentAt);
            } else if (entryState.lastCapturedAtMs !== null) {
              capturedAtMs = entryState.lastCapturedAtMs;
            } else {
              capturedAtMs = sentAt;
            }
          } else {
            capturedAtMs = rawCapturedAtMs !== null ? Math.min(rawCapturedAtMs, sentAt) : sentAt;
          }
          entryState.lastCapturedAtMs = capturedAtMs;
          if (sample.source === "sck_stream" && rawFrameSeq !== null) {
            entryState.lastStreamFrameSeq = rawFrameSeq;
          }
          const live = lanes.get(laneId);
          if (live) {
            live.lastCapturedAtMs = entryState.lastCapturedAtMs;
            live.lastStreamFrameSeq = entryState.lastStreamFrameSeq;
          }
          return { ...sample, capturedAtMs };
        } catch (error) {
          if ((error as { code?: unknown } | null)?.code === UNKNOWN_OP) {
            // Its watches could never fire: end them now rather than leave them waiting.
            unsupported.add(laneId);
            queueMicrotask(() => forget(laneId, "disposed"));
            return null;
          }
          // A screen that is gone or locked backs off; the lane's own teardown ends it.
          throw error;
        }
      },
      onError: (error, consecutive) => {
        // The first failure and then every doubling: a locked PC must not log twice a second.
        if (consecutive & (consecutive - 1)) return;
        const code = (error as { code?: unknown } | null)?.code;
        deps.logger.warn("cua.frame_ring.sample_failed", {
          consecutive,
          code: typeof code === "string" && ERROR_CODE.test(code) ? code : "unknown",
        });
      },
    });
    const observe = sharedObserve(laneId, () => lanes.get(laneId) === entry);
    const watches = createWatchEngine({
      laneId,
      ring,
      sampler,
      now,
      probe: probe(ring, observe),
      onMetric: (event, fields) => {
        if (event !== "watch_probe_failed") return metric(event, fields);
        // The first failure and then every doubling, as a warning: a probe
        // that keeps failing is a broken watch, not a quiet one.
        const consecutive = typeof fields.consecutive === "number" ? fields.consecutive : 1;
        if (!(consecutive & (consecutive - 1))) deps.logger.warn("cua.watch_probe_failed", fields);
      },
    });
    const entry: LaneRing = {
      ring,
      sampler,
      watches,
      lastCapturedAtMs: entryState.lastCapturedAtMs,
      lastStreamFrameSeq: entryState.lastStreamFrameSeq,
    };
    lanes.set(laneId, entry);
    return entry;
  };

  const forget = (laneId: string, reason: CuaWatchEndReason) => {
    const entry = lanes.get(laneId);
    if (!entry) return;
    lanes.delete(laneId);
    entry.watches.dispose(reason);
    entry.sampler.stop();
    const stats = entry.ring.stats();
    entry.ring.dispose();
    metric("frame_ring.stats", {
      samples: stats.samples,
      changedSamples: stats.changedSamples,
      idleSamples: stats.idleSamples,
      ringBytes: stats.ringBytes,
      wakeCount: stats.wakeCount,
      lastSampleCostMs: stats.lastSampleCostMs ?? -1,
      source: entry.ring.source ?? "none",
    });
  };

  return {
    /** Something read or drove the lane: keep its ring warm for a while. */
    touch(laneId: string): void {
      laneRing(laneId)?.sampler.touch();
    },
    /** Marks the ring before an action, so `effectSince` measures that action. */
    mark(laneId: string, label: string): CuaFrameMark | null {
      const entry = laneRing(laneId);
      if (!entry) return null;
      entry.sampler.touch();
      return entry.ring.warm ? entry.ring.mark(label) : null;
    },
    /** Pass the action's mark: a sample already in flight when it began is not its effect. */
    effectSince(laneId: string, since: number | CuaFrameMark): CuaFrameEffect | null {
      const entry = lanes.get(laneId);
      return entry?.ring.warm ? entry.ring.effectSince(since) : null;
    },
    summarize(laneId: string, windowMs = 500): CuaFrameMotionSummary | null {
      const entry = lanes.get(laneId);
      return entry?.ring.warm ? entry.ring.summarizeMotion(windowMs) : null;
    },
    dirtyRegionsSince(laneId: string, seq: number) {
      const entry = lanes.get(laneId);
      return entry?.ring.warm ? entry.ring.dirtyRegionsSince(seq) : null;
    },
    /** Event-driven settle: no dirty tiles (spinners aside) for `quietMs`. Null when the lane cannot be sampled. */
    async settle(laneId: string, options: CuaFrameSettleOptions = {}): Promise<CuaFrameSettleResult | null> {
      const entry = laneRing(laneId);
      if (!entry) return null;
      // The waiter first, so the touch re-arms the sampler at the active cadence.
      const pending = entry.ring.settle(options);
      entry.sampler.touch();
      const result = await pending;
      metric("frame_ring.settle", { settled: result.settled, waitedMs: result.waitedMs, ignoredTiles: result.ignoredTiles });
      return result;
    },
    watch(laneId: string, registration: WatchRegistration): CuaWatchInfo | null {
      const entry = laneRing(laneId);
      if (!entry) return null;
      const info = entry.watches.register(registration);
      metric("watch_registered", {
        hasApp: Boolean(registration.predicate.appBundleOrProcess),
        hasTitle: Boolean(registration.predicate.windowTitleRegex),
        hasText: Boolean(registration.predicate.textRegex),
        hasRegion: Boolean(registration.predicate.region),
      });
      return info;
    },
    cancelWatch(laneId: string, watchId: string): boolean {
      return lanes.get(laneId)?.watches.cancel(watchId) ?? false;
    },
    listWatches(laneId: string): CuaWatchInfo[] {
      return lanes.get(laneId)?.watches.list() ?? [];
    },
    stats(laneId: string): CuaFrameRingStats | null {
      return lanes.get(laneId)?.ring.stats() ?? null;
    },
    frameAgeMs(laneId: string): number | null {
      const last = lanes.get(laneId)?.lastCapturedAtMs ?? null;
      return last == null ? null : Math.max(0, now() - last);
    },
    /** The lane's screen went: end its watches and drop its ring. */
    forgetLane(laneId: string, reason: CuaWatchEndReason = "lane_stopped"): void {
      unsupported.delete(laneId);
      forget(laneId, reason);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const laneId of [...lanes.keys()]) forget(laneId, "disposed");
    },
  };
}
