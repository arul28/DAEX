import { BRAND } from "../../../../desktop/src/shared/brand";
import type { SurfaceInputEvent } from "../../../../desktop/src/shared/types/surfaceStream";
import { createDesktopBridgeConnection } from "./desktopBridgeConnection";

/**
 * The desktop's live video encoder and a browser tab's live input, as the
 * runtime daemon reaches them (`live_video.*`, `services/liveVideo` in the
 * desktop).
 *
 * The desktop ties every stream and every driven tab to the connection that
 * asked for them and lets go of both when it closes, so a brain that crashes
 * leaves no hidden capture running and no button held in a page.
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

/** A first stream starts the encoder window and may retry a capture that drew nothing. */
const OPEN_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 5_000;
/** A batch may hold several events, each with the page's own time limit. */
const INPUT_TIMEOUT_MS = 10_000;

export type LiveVideoBridgeClient = ReturnType<typeof createLiveVideoBridgeClient>;

export function createLiveVideoBridgeClient(args: { socketPath: string }) {
  const connection = createDesktopBridgeConnection({
    socketPath: args.socketPath,
    unavailableMessage: `Live video needs the ${BRAND.NAME} desktop app on this machine, and none is attached.`,
    closedMessage: "The live video bridge was closed.",
  });
  const call = <T>(method: LiveVideoBridgeMethod, params: Record<string, unknown>, timeoutMs = CALL_TIMEOUT_MS): Promise<T> =>
    connection.request<T>(`${LIVE_VIDEO_BRIDGE_PREFIX}${method}`, params, timeoutMs);

  return {
    open: (params: LiveVideoBridgeOpen) => call<LiveVideoBridgeStream>("open", params, OPEN_TIMEOUT_MS),
    keyframe: (streamId: string) => call<{ ok: boolean }>("keyframe", { streamId }),
    bitrate: (streamId: string, kbps: number) => call<{ ok: boolean }>("bitrate", { streamId, kbps }),
    close: (streamId: string) => call<{ ok: boolean }>("close", { streamId }),
    /** Resolves once the page took the events, so the caller can fold what waits meanwhile. */
    input: (tabId: string, events: readonly SurfaceInputEvent[]) =>
      call<{ ok: boolean }>("input", { tabId, events }, INPUT_TIMEOUT_MS),
    /** Nobody drives the tab any more: the desktop lifts what is held. */
    endInput: (tabId: string) => call<{ ok: boolean }>("endInput", { tabId }),
    dispose: () => connection.close(),
  };
}
