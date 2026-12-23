/**
 * The contract between the runtime daemon and the desktop's live video encoder
 * (`live_video.*` on the desktop bridge). The daemon's side is
 * `liveVideoBridgeClient.ts`, the desktop's `services/liveVideo`.
 */

export const LIVE_VIDEO_BRIDGE_PREFIX = "live_video.";
export const LIVE_VIDEO_BRIDGE_METHODS = ["open", "keyframe", "bitrate", "close", "input", "endInput"] as const;
export type LiveVideoBridgeMethod = (typeof LIVE_VIDEO_BRIDGE_METHODS)[number];

export function isLiveVideoBridgeMethod(name: string): name is LiveVideoBridgeMethod {
  return (LIVE_VIDEO_BRIDGE_METHODS as readonly string[]).includes(name);
}

export type LiveVideoBridgeSource =
  | { kind: "tab"; tabId: string }
  | { kind: "screencast"; cdpUrl: string };
export type LiveVideoBridgeOpen = {
  source: LiveVideoBridgeSource;
  maxFps: number;
  maxLongEdge: number;
  bitrateKbps: number;
};
/** A loopback HTTP body of video records, read with a bearer token. */
export type LiveVideoBridgeStream = { streamId: string; url: string; token: string };
