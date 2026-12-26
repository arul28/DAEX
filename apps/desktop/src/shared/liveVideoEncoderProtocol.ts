/**
 * Messages between desktop main (`services/liveVideo/liveVideoEncoderHost.ts`)
 * and its hidden encoder page (`preload/liveVideoEncoder.ts`), over one
 * MessagePort per stream.
 */

import type { LiveVideoRate } from "./types/liveVideoBridge";

export const LIVE_VIDEO_ENCODER_PORT_CHANNEL = "ade.liveVideo.encoderPort";

/**
 * How the tab is laid out on its surface.
 *
 * `maxWidth` x `maxHeight` is the tab's own size in device pixels: asked for
 * more, Chromium raises the page's `devicePixelRatio` to fill it, and a viewer
 * must not change the page. `drawnScale` is below 1 while a device preset is
 * shrunk to fit the pane: the page then covers only that part of the surface.
 */
export type LiveVideoTabLayout = { maxWidth: number; maxHeight: number; drawnScale: number };

type StartOptions = LiveVideoRate & { t: "start"; maxLongEdge: number };
/** This page's own `getDisplayMedia`, which main has armed. */
export type LiveVideoTabStart = StartOptions & { source: "tab"; layout: LiveVideoTabLayout };
/** The pictures come as `frame` messages. */
export type LiveVideoEncoderStart = LiveVideoTabStart | (StartOptions & { source: "screencast" });

export type LiveVideoEncoderCommand =
  | LiveVideoEncoderStart
  /** One raw `Page.screencastFrame` message. */
  | { t: "frame"; message: Uint8Array }
  | { t: "layout"; layout: LiveVideoTabLayout }
  | { t: "keyframe" }
  | (LiveVideoRate & { t: "rate" })
  | { t: "stop" };

/** What a raw `Page.screencastFrame` message says. `data` is the JPEG in base64. */
export type ScreencastFrame = {
  frameId: number;
  data: string;
  /** The page's size in CSS px. 0 when the app did not say. */
  viewportWidth: number;
  viewportHeight: number;
};

/** Null for a message that is no picture. Pass the bytes as latin1: they are ASCII, and it decodes fastest. */
export function readScreencastFrame(message: string): ScreencastFrame | null {
  type Raw = { params?: { data?: unknown; sessionId?: unknown; metadata?: { deviceWidth?: unknown; deviceHeight?: unknown } } };
  let params: Raw["params"];
  try {
    params = (JSON.parse(message) as Raw).params;
  } catch {
    return null;
  }
  if (typeof params?.data !== "string" || typeof params.sessionId !== "number") return null;
  const width = Number(params.metadata?.deviceWidth);
  const height = Number(params.metadata?.deviceHeight);
  return {
    frameId: params.sessionId,
    data: params.data,
    viewportWidth: width > 0 ? Math.round(width) : 0,
    viewportHeight: height > 0 ? Math.round(height) : 0,
  };
}

export type LiveVideoEncoderEvent =
  /** One framed record (`videoRecords.ts`). */
  | { t: "record"; bytes: Uint8Array }
  /** The screencast frame is drawn or dropped. */
  | { t: "ack"; frameId: number }
  | { t: "failed"; message: string };
