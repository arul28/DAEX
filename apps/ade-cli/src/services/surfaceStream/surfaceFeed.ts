import type { AppleStreamRecord, AppleStreamUpstream } from "../../../../desktop/src/main/services/ios/appleStreamUpstream";
import { VIDEO_RECORD_TYPE_ACCESS_UNIT } from "../../../../desktop/src/shared/types/videoRecords";
import { codedError } from "../../../../desktop/src/shared/codedError";
import { markExpected } from "../../../../desktop/src/shared/expectedError";
import { SURFACE_STREAM_NOT_RUNNING_CODE } from "../../../../desktop/src/shared/types/surfaceStream";
import type { SurfaceVideo } from "./surfaceVideo";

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

export type SurfaceFeed = AppleStreamUpstream & {
  readonly key: string;
  readonly codec: SurfaceVideo["codec"];
  requestKeyframe(): void;
  setBitrate(kbps: number): boolean;
  /** The surface moved to another capture: open that one now. */
  retarget(): void;
  /** The surface is gone for good. */
  end(error?: Error): void;
};

export function errorCode(error: unknown): string | null {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : null;
  return typeof code === "string" ? code : null;
}

export function createSurfaceFeed(deps: {
  key: string;
  video: SurfaceVideo;
  /** Opens the surface as it is now, at the feed's current bitrate. */
  open: (bitrateKbps: number | null) => Promise<SurfaceVideo>;
  /** A picture for a surface that draws none, or null. */
  stillPicture: () => Promise<AppleStreamRecord[] | null>;
  onClosed: () => void;
  now: () => number;
  debug: (event: string, data: Record<string, unknown>) => void;
}): SurfaceFeed {
  let video: SurfaceVideo | null = deps.video;
  let codec = deps.video.codec;
  let onData: (chunk: Uint8Array) => void = () => {};
  let onEnd: (error?: Error) => void = () => {};
  /** Bumped for every capture: a late record or end of an older one is nobody's. */
  let generation = 0;
  let closed = false;
  let reopening = false;
  let bitrateKbps: number | null = null;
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
    stillTimer = setTimeout(() => {
      stillTimer = null;
      void deps.stillPicture().then((records) => {
        if (generation !== mine || closed) return;
        for (const record of records ?? []) onData(record.bytes);
      }, () => {});
    }, STILL_PICTURE_AFTER_MS);
    stillTimer.unref?.();
    next.start({
      onRecord(record) {
        if (generation !== mine) return;
        if (stillTimer && record.type === VIDEO_RECORD_TYPE_ACCESS_UNIT) {
          clearTimeout(stillTimer);
          stillTimer = null;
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
    for (const delayMs of REOPEN_DELAYS_MS) {
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (closed) return;
      try {
        const next = await deps.open(bitrateKbps);
        if (closed) {
          next.close();
          return;
        }
        reopening = false;
        run(next);
        return;
      } catch (error) {
        last = error;
        deps.debug("surface_stream.reopen_failed", {
          key: deps.key,
          code: errorCode(error),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    end(last instanceof Error ? last : new Error("The live video ended."));
  };

  return {
    key: deps.key,
    get codec() {
      return codec;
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
    setBitrate(kbps) {
      bitrateKbps = kbps;
      return video?.setBitrate(kbps) ?? codec === "h264";
    },
    retarget: () => void reopen(),
    end,
  };
}

export function surfaceNotRunning(message: string): Error & { code: string } {
  return markExpected(codedError(message, SURFACE_STREAM_NOT_RUNNING_CODE), "user");
}
