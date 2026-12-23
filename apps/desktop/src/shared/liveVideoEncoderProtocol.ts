/**
 * Messages between desktop main (`services/liveVideo/liveVideoEncoderHost.ts`)
 * and its hidden encoder page (`preload/liveVideoEncoder.ts`), over one
 * MessagePort per stream.
 */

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

export type LiveVideoEncoderStart = {
  t: "start";
  /** `tab`: this page's own `getDisplayMedia`, which main has armed. `screencast`: `frame` messages. */
  source: "tab" | "screencast";
  maxFps: number;
  maxLongEdge: number;
  bitrateKbps: number;
  /** `tab` only. */
  layout?: LiveVideoTabLayout;
};

export type LiveVideoEncoderCommand =
  | LiveVideoEncoderStart
  /** One raw `Page.screencastFrame` message. */
  | { t: "frame"; message: Uint8Array }
  | { t: "layout"; layout: LiveVideoTabLayout }
  | { t: "keyframe" }
  | { t: "bitrate"; kbps: number }
  | { t: "stop" };

export type LiveVideoEncoderEvent =
  /** One framed record (`videoRecords.ts`). */
  | { t: "record"; bytes: Uint8Array }
  /** The screencast frame is drawn or dropped. */
  | { t: "ack"; frameId: number }
  | { t: "failed"; message: string };
