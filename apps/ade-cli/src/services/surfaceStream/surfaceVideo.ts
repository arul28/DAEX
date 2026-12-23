import type {
  AppleStreamRecord,
  AppleStreamSource,
  AppleStreamUpstream,
} from "../../../../desktop/src/main/services/ios/appleStreamUpstream";
import { connectAppleStream, splitAppleStreamRecords } from "../../../../desktop/src/main/services/ios/appleStreamUpstream";
import {
  openCdpScreencastFeed,
  readScreencastFrame,
  type CdpScreencastFeed,
} from "../../../../desktop/src/main/services/liveVideo/cdpScreencastFeed";
import { jpegDimensions } from "../../../../desktop/src/main/services/shared/imageDimensions";
import {
  VIDEO_RECORD_FLAG_KEYFRAME,
  VIDEO_RECORD_HEADER_BYTES,
  VIDEO_RECORD_MAGIC,
  VIDEO_RECORD_TYPE_ACCESS_UNIT,
  VIDEO_RECORD_TYPE_CONFIG,
} from "../../../../desktop/src/shared/types/videoRecords";
import { SURFACE_STREAM_JPEG_CODEC, type SurfaceStreamConfig } from "../../../../desktop/src/shared/types/surfaceStream";
import type { LiveVideoBridgeSource } from "../../../../desktop/src/shared/types/liveVideoBridge";
import type { LiveVideoBridgeClient } from "../builtInBrowser/liveVideoBridgeClient";

/** One opened picture source: whole records, a keyframe on demand, and an end. */
export type SurfaceVideo = {
  codec: "h264" | "jpeg";
  start(handlers: { onRecord: (record: AppleStreamRecord) => void; onEnd: (error?: Error) => void }): void;
  requestKeyframe(): void;
  /** False when this source has no encoder to cap. */
  setBitrate(kbps: number): boolean;
  close(): void;
};

/** JPEG pictures a second when no encoder runs. Each is a whole picture, so more only fills the link. */
const JPEG_MAX_FPS = 15;
const JPEG_MAX_LONG_EDGE = 1_280;

function record(type: number, keyframe: boolean, payload: Uint8Array): AppleStreamRecord {
  const bytes = new Uint8Array(VIDEO_RECORD_HEADER_BYTES + payload.byteLength);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, VIDEO_RECORD_MAGIC, false);
  view.setUint8(4, type);
  view.setUint8(5, keyframe ? VIDEO_RECORD_FLAG_KEYFRAME : 0);
  view.setUint32(8, payload.byteLength, false);
  bytes.set(payload, VIDEO_RECORD_HEADER_BYTES);
  return { type, keyframe, bytes };
}

function configRecord(config: SurfaceStreamConfig): AppleStreamRecord {
  return record(VIDEO_RECORD_TYPE_CONFIG, false, new TextEncoder().encode(JSON.stringify(config)));
}

/** One still JPEG as a stream that starts and ends with it. */
export function jpegRecords(jpeg: Uint8Array, config: SurfaceStreamConfig): AppleStreamRecord[] {
  return [configRecord(config), record(VIDEO_RECORD_TYPE_ACCESS_UNIT, true, jpeg)];
}

/** The JSON of a config record, or null for any other record. */
export function readSurfaceConfig(bytes: Uint8Array): Partial<SurfaceStreamConfig> | null {
  if (bytes.byteLength <= VIDEO_RECORD_HEADER_BYTES || bytes[4] !== VIDEO_RECORD_TYPE_CONFIG) return null;
  try {
    const value = JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset + VIDEO_RECORD_HEADER_BYTES, bytes.byteLength - VIDEO_RECORD_HEADER_BYTES).toString("utf8")) as unknown;
    return value && typeof value === "object" ? value as Partial<SurfaceStreamConfig> : null;
  } catch {
    return null;
  }
}

/** The desktop's H.264 encoder, read from its loopback body. */
export async function openDesktopVideo(args: {
  bridge: LiveVideoBridgeClient;
  source: LiveVideoBridgeSource;
  maxFps: number;
  maxLongEdge: number;
  bitrateKbps: number;
  connect?: (source: AppleStreamSource) => AppleStreamUpstream;
}): Promise<SurfaceVideo> {
  const { bridge } = args;
  const stream = await bridge.open({
    source: args.source,
    maxFps: args.maxFps,
    maxLongEdge: args.maxLongEdge,
    bitrateKbps: args.bitrateKbps,
  });
  let upstream: AppleStreamUpstream | null = null;
  let closed = false;
  return {
    codec: "h264",
    start({ onRecord, onEnd }) {
      const body = (args.connect ?? connectAppleStream)({ url: stream.url, token: stream.token });
      upstream = body;
      let rest: Uint8Array = new Uint8Array(0);
      body.onData((chunk) => {
        if (closed) return;
        const joined = rest.byteLength ? new Uint8Array(rest.byteLength + chunk.byteLength) : chunk;
        if (rest.byteLength) {
          joined.set(rest, 0);
          joined.set(chunk, rest.byteLength);
        }
        try {
          const split = splitAppleStreamRecords(joined);
          rest = split.rest;
          for (const next of split.records) onRecord(next);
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
export async function openJpegVideo(args: { cdpUrl: string; maxFps: number; maxLongEdge: number }): Promise<SurfaceVideo> {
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
    cdpUrl: args.cdpUrl,
    maxFps: Math.min(JPEG_MAX_FPS, args.maxFps),
    maxLongEdge: Math.min(JPEG_MAX_LONG_EDGE, args.maxLongEdge),
    onFrame: (message) => {
      const picture = readScreencastFrame(message);
      if (!picture) return;
      if (feed) feed.ack(picture.frameId);
      else unacked.push(picture.frameId);
      const size = jpegDimensions(picture.jpeg);
      if (!size) return;
      const viewportWidth = picture.viewportWidth || size.width;
      const viewportHeight = picture.viewportHeight || size.height;
      const key = `${size.width}x${size.height}:${viewportWidth}x${viewportHeight}`;
      if (key !== configKey) {
        configKey = key;
        config = configRecord({ codec: SURFACE_STREAM_JPEG_CODEC, ...size, annexB: false, viewportWidth, viewportHeight });
        handlers?.onRecord(config);
      }
      last = record(VIDEO_RECORD_TYPE_ACCESS_UNIT, true, picture.jpeg);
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
