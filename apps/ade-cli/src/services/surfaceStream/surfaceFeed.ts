import type { AppleStreamRecord, AppleStreamUpstream } from "../../../../desktop/src/main/services/ios/appleStreamUpstream";
import type { SurfaceStreamCodec } from "../../../../desktop/src/shared/types/surfaceStream";
import { VIDEO_RECORD_TYPE_CONFIG } from "../../../../desktop/src/shared/types/videoRecords";
import { codeOf, messageOf } from "./surfaceStreamErrors";
import type { SurfaceDemand, SurfaceVideo } from "./surfaceVideo";

/**
 * One surface's video as the relay reads it: a single upstream that outlives
 * the captures behind it.
 *
 * An app that opens another window, reloads into a new DevTools target or
 * loses its encoder needs a new capture. The viewers do not: the next capture
 * simply starts with its own config record and keyframe, so a viewer keeps
 * its socket, its last picture and its control across the change.
 */

/** Waits before each try to open the surface again. The last picture stays up meanwhile. */
const REOPEN_DELAYS_MS = [0, 250, 750, 1_500, 3_000];
/** A capture that keeps ending is not coming back. */
const MAX_REOPENS = 8;
const REOPEN_WINDOW_MS = 60_000;
/** A window that draws nothing (minimized) sends no picture. After this a still one is asked for. */
const STILL_PICTURE_AFTER_MS = 1_200;

/** What a surface is asked for until a viewer says more. */
export const WATCHED: SurfaceDemand = { bitrateKbps: null, driven: false };

export type SurfaceFeed = AppleStreamUpstream & {
  readonly key: string;
  readonly codec: SurfaceStreamCodec;
  /** The capture whose config the readers have. The older one until a new one says its own. */
  readonly shown: SurfaceVideo | null;
  requestKeyframe(): void;
  /** What a viewer asks for now. It also holds for the captures that follow. */
  ask(demand: Partial<SurfaceDemand>): void;
  /** The surface moved to another capture: open that one now. */
  retarget(): void;
  /** The surface is gone for good. */
  end(error?: Error): void;
};

export function createSurfaceFeed(deps: {
  key: string;
  video: SurfaceVideo;
  /** Opens the surface as it is now. */
  open: (demand: SurfaceDemand) => Promise<SurfaceVideo>;
  /** A picture for a surface that draws none, or null. */
  stillPicture: () => Promise<AppleStreamRecord[] | null>;
  onClosed: () => void;
  now: () => number;
  debug: (event: string, data: Record<string, unknown>) => void;
}): SurfaceFeed {
  let video: SurfaceVideo | null = deps.video;
  let codec = deps.video.codec;
  let shown: SurfaceVideo | null = null;
  let onData: (chunk: Uint8Array) => void = () => {};
  let onEnd: (error?: Error) => void = () => {};
  /** Bumped for every capture: a late record or end of an older one is nobody's. */
  let generation = 0;
  let closed = false;
  let reopening = false;
  /** The surface moved again while a capture was opening, so that one is of the old place. */
  let movedAgain = false;
  let demand = WATCHED;
  let reopens: number[] = [];
  let stillTimer: ReturnType<typeof setTimeout> | null = null;

  const stopVideo = (): void => {
    generation += 1;
    if (stillTimer) clearTimeout(stillTimer);
    stillTimer = null;
    const current = video;
    video = null;
    current?.close();
  };

  const close = (): boolean => {
    if (closed) return false;
    closed = true;
    stopVideo();
    deps.onClosed();
    return true;
  };

  const end = (error?: Error): void => {
    if (close()) onEnd(error);
  };

  const run = (next: SurfaceVideo): void => {
    video = next;
    codec = next.codec;
    generation += 1;
    const mine = generation;
    let drew = false;
    let config: Uint8Array | null = null;
    /** The viewers read by the still's config, not this capture's. */
    let showsStill = false;
    stillTimer = setTimeout(() => {
      stillTimer = null;
      void deps.stillPicture().then((records) => {
        // The capture's own picture is newer, whenever this one was taken.
        if (generation !== mine || closed || drew || !records) return;
        showsStill = true;
        shown = next;
        for (const record of records) onData(record.bytes);
      }, () => {});
    }, STILL_PICTURE_AFTER_MS);
    stillTimer.unref?.();
    next.start({
      onRecord(record) {
        if (generation !== mine) return;
        if (record.type === VIDEO_RECORD_TYPE_CONFIG) {
          config = record.bytes;
          shown = next;
          showsStill = false;
        } else {
          drew = true;
          if (stillTimer) clearTimeout(stillTimer);
          stillTimer = null;
          // An encoder says its config once, before the still replaced it.
          if (showsStill && config) onData(config);
          showsStill = false;
        }
        onData(record.bytes);
      },
      onEnd(error) {
        if (generation === mine) void reopen(error);
      },
    });
  };

  const reopen = async (cause?: Error): Promise<void> => {
    if (closed || reopening) return;
    stopVideo();
    const at = deps.now();
    reopens = [...reopens.filter((time) => at - time < REOPEN_WINDOW_MS), at];
    if (reopens.length > MAX_REOPENS) {
      end(cause ?? new Error("The live video kept ending."));
      return;
    }
    reopening = true;
    let last: unknown = cause;
    for (let attempt = 0; attempt < REOPEN_DELAYS_MS.length; attempt += 1) {
      const delayMs = REOPEN_DELAYS_MS[attempt]!;
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (closed) return;
      try {
        movedAgain = false;
        const asked = demand;
        const next = await deps.open(asked);
        if (closed) {
          next.close();
          return;
        }
        if (movedAgain) {
          next.close();
          attempt = -1;
          continue;
        }
        reopening = false;
        run(next);
        if (demand !== asked) next.setDemand(demand);
        return;
      } catch (error) {
        last = error;
        deps.debug("surface_stream.reopen_failed", { key: deps.key, code: codeOf(error), error: messageOf(error) });
      }
    }
    end(last instanceof Error ? last : new Error("The live video ended."));
  };

  return {
    key: deps.key,
    get codec() {
      return codec;
    },
    get shown() {
      return shown;
    },
    onData(listener) {
      onData = listener;
    },
    onEnd(listener) {
      onEnd = listener;
      // The relay sets both listeners before it reads anything.
      if (video && generation === 0) run(video);
    },
    close() {
      close();
    },
    requestKeyframe: () => video?.requestKeyframe(),
    ask(next) {
      const { bitrateKbps, driven } = { ...demand, ...next };
      if (bitrateKbps === demand.bitrateKbps && driven === demand.driven) return;
      demand = { bitrateKbps, driven };
      video?.setDemand(demand);
    },
    retarget() {
      movedAgain = true;
      void reopen();
    },
    end,
  };
}
