import {
  connectAppleStream,
  type AppleStreamRecord,
  type AppleStreamUpstream,
} from "../../../../desktop/src/main/services/ios/appleStreamUpstream";
import { openCdpScreencastFeed, type CdpScreencastFeed } from "../../../../desktop/src/main/services/liveVideo/cdpScreencastFeed";
import { createVideoRecordSplitter } from "../../../../desktop/src/main/services/media/videoRecords";
import { jpegDimensions } from "../../../../desktop/src/main/services/shared/imageDimensions";
import { readScreencastFrame } from "../../../../desktop/src/shared/liveVideoEncoderProtocol";
import {
  LIVE_VIDEO_BITRATE_KBPS,
  LIVE_VIDEO_JPEG_MAX_FPS,
  LIVE_VIDEO_MAX_FPS,
  LIVE_VIDEO_MAX_LONG_EDGE,
  type LiveVideoBridgeSource,
} from "../../../../desktop/src/shared/types/liveVideoBridge";
import {
  SURFACE_STREAM_JPEG_CODEC,
  type SurfaceStreamCodec,
  type SurfaceStreamConfig,
} from "../../../../desktop/src/shared/types/surfaceStream";
import {
  encodeVideoRecord,
  VIDEO_RECORD_FLAG_KEYFRAME,
  VIDEO_RECORD_TYPE_ACCESS_UNIT,
  VIDEO_RECORD_TYPE_CONFIG,
} from "../../../../desktop/src/shared/types/videoRecords";
import type { LiveVideoBridgeClient } from "../builtInBrowser/liveVideoBridgeClient";

/** One opened picture source: whole records, a keyframe on demand, and an end. */
export type SurfaceVideo = {
  codec: SurfaceStreamCodec;
  start(handlers: { onRecord: (record: AppleStreamRecord) => void; onEnd: (error?: Error) => void }): void;
  requestKeyframe(): void;
  /** False when this source has no encoder to cap. */
  setBitrate(kbps: number): boolean;
  close(): void;
};

const JPEG_MAX_LONG_EDGE = 1_280;

function configRecord(config: SurfaceStreamConfig): AppleStreamRecord {
  const payload = new TextEncoder().encode(JSON.stringify(config));
  return { type: VIDEO_RECORD_TYPE_CONFIG, keyframe: false, bytes: encodeVideoRecord(VIDEO_RECORD_TYPE_CONFIG, payload) };
}

function jpegRecord(jpeg: Uint8Array): AppleStreamRecord {
  return {
    type: VIDEO_RECORD_TYPE_ACCESS_UNIT,
    keyframe: true,
    bytes: encodeVideoRecord(VIDEO_RECORD_TYPE_ACCESS_UNIT, jpeg, { keyframe: true }),
  };
}

/** One still JPEG as a stream that starts and ends with it. */
export function jpegRecords(jpeg: Uint8Array, config: SurfaceStreamConfig): AppleStreamRecord[] {
  return [configRecord(config), jpegRecord(jpeg)];
}

/** The desktop's H.264 encoder, read from its loopback body. */
export async function openDesktopVideo(args: {
  bridge: LiveVideoBridgeClient;
  source: LiveVideoBridgeSource;
  /** Null for the full rate. */
  bitrateKbps: number | null;
}): Promise<SurfaceVideo> {
  const { bridge } = args;
  const stream = await bridge.open({
    source: args.source,
    maxFps: LIVE_VIDEO_MAX_FPS,
    maxLongEdge: LIVE_VIDEO_MAX_LONG_EDGE,
    bitrateKbps: args.bitrateKbps ?? LIVE_VIDEO_BITRATE_KBPS,
  });
  let upstream: AppleStreamUpstream | null = null;
  let closed = false;
  return {
    codec: "h264",
    start({ onRecord, onEnd }) {
      const body = connectAppleStream({ url: stream.url, token: stream.token });
      upstream = body;
      const splitter = createVideoRecordSplitter();
      body.onData((chunk) => {
        if (closed) return;
        try {
          for (const { type, flags, raw } of splitter.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))) {
            onRecord({ type, keyframe: (flags & VIDEO_RECORD_FLAG_KEYFRAME) !== 0, bytes: raw });
          }
        } catch (error) {
          body.close();
          onEnd(error instanceof Error ? error : new Error(String(error)));
        }
      });
      body.onEnd((error) => {
        if (!closed) onEnd(error);
      });
    },
    requestKeyframe() {
      void bridge.keyframe(stream.streamId).catch(() => {});
    },
    setBitrate(kbps) {
      void bridge.bitrate(stream.streamId, kbps).catch(() => {});
      return true;
    },
    close() {
      if (closed) return;
      closed = true;
      upstream?.close();
      void bridge.close(stream.streamId).catch(() => {});
    },
  };
}

/**
 * An App Control app's own JPEG screencast, read here: no desktop app is
 * attached (a headless or cloud machine), or its GPU has no H.264 encoder.
 * Binary, so a picture costs a third less than the same one in base64 JSON.
 */
export async function openJpegVideo(cdpUrl: string): Promise<SurfaceVideo> {
  type Handlers = Parameters<SurfaceVideo["start"]>[0];
  let handlers: Handlers | null = null;
  let last: AppleStreamRecord | null = null;
  let config: AppleStreamRecord | null = null;
  let configKey = "";
  let ended: { error?: Error } | null = null;
  // The first picture can come in with the answer that opens the feed.
  let feed: CdpScreencastFeed | null = null;
  const unacked: number[] = [];
  feed = await openCdpScreencastFeed({
    cdpUrl,
    maxFps: LIVE_VIDEO_JPEG_MAX_FPS,
    maxLongEdge: JPEG_MAX_LONG_EDGE,
    onFrame: (message) => {
      const picture = readScreencastFrame(message.toString("latin1"));
      if (!picture) return;
      if (feed) feed.ack(picture.frameId);
      else unacked.push(picture.frameId);
      const jpeg = Buffer.from(picture.data, "base64");
      const size = jpegDimensions(jpeg);
      if (!size) return;
      const viewportWidth = picture.viewportWidth || size.width;
      const viewportHeight = picture.viewportHeight || size.height;
      const key = `${size.width}x${size.height}:${viewportWidth}x${viewportHeight}`;
      if (key !== configKey) {
        configKey = key;
        config = configRecord({ codec: SURFACE_STREAM_JPEG_CODEC, ...size, annexB: false, viewportWidth, viewportHeight });
        handlers?.onRecord(config);
      }
      last = jpegRecord(jpeg);
      handlers?.onRecord(last);
    },
    onEnd: (error) => {
      ended = { error };
      handlers?.onEnd(error);
    },
  });
  for (const frameId of unacked) feed.ack(frameId);
  return {
    codec: "jpeg",
    start(next) {
      handlers = next;
      if (config) next.onRecord(config);
      if (last) next.onRecord(last);
      if (ended) next.onEnd(ended.error);
    },
    // Every picture is whole. A viewer that skipped the newest one gets it again.
    requestKeyframe() {
      if (last) handlers?.onRecord(last);
    },
    setBitrate: () => false,
    close() {
      handlers = null;
      feed?.close();
    },
  };
}
