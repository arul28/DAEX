/**
 * The contract between the runtime daemon and the desktop's live video encoder
 * (`live_video.*` on the desktop bridge). The daemon's side is
 * `liveVideoBridgeClient.ts`, the desktop's `services/liveVideo`.
 */

export const LIVE_VIDEO_BRIDGE_PREFIX = "live_video.";
export const LIVE_VIDEO_BRIDGE_METHODS = ["open", "keyframe", "rate", "close", "input", "endInput"] as const;
export type LiveVideoBridgeMethod = (typeof LIVE_VIDEO_BRIDGE_METHODS)[number];

export function isLiveVideoBridgeMethod(name: string): name is LiveVideoBridgeMethod {
  return (LIVE_VIDEO_BRIDGE_METHODS as readonly string[]).includes(name);
}

/** What a live view is encoded at. The relay's pacing lowers the bitrate on a slow link. */
export const LIVE_VIDEO_MAX_FPS = 60;
/**
 * A screencast makes the watched app encode every frame as a JPEG itself: at 60
 * a second, two thirds of a core. It runs at that only while somebody drives it.
 */
export const LIVE_VIDEO_WATCHED_APP_FPS = 30;
export const LIVE_VIDEO_MAX_LONG_EDGE = 1_600;
/** Text stays sharp at this for a picture that size. */
export const LIVE_VIDEO_BITRATE_KBPS = 6_000;
/** JPEG pictures a second where no encoder runs. Each is a whole picture, so more only fills the link. */
export const LIVE_VIDEO_JPEG_MAX_FPS = 15;

/** Events one `input` call may carry. A longer list is refused whole. */
export const LIVE_VIDEO_INPUT_BATCH_MAX = 256;

export type LiveVideoBridgeSource =
  | { kind: "tab"; tabId: string }
  | { kind: "screencast"; cdpUrl: string };
export type LiveVideoBridgeOpen = {
  source: LiveVideoBridgeSource;
  maxFps: number;
  maxLongEdge: number;
  bitrateKbps: number;
};
/** What a running stream is held to. */
export type LiveVideoRate = Pick<LiveVideoBridgeOpen, "maxFps" | "bitrateKbps">;
/** A loopback HTTP body of video records, read with a bearer token. */
export type LiveVideoBridgeStream = { streamId: string; url: string; token: string };
