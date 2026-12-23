import {
  isLiveVideoBridgeMethod,
  LIVE_VIDEO_BITRATE_KBPS,
  LIVE_VIDEO_INPUT_BATCH_MAX,
  LIVE_VIDEO_MAX_FPS,
  LIVE_VIDEO_MAX_LONG_EDGE,
  type LiveVideoBridgeStream,
  type LiveVideoRate,
} from "../../../shared/types/liveVideoBridge";
import { readSurfaceInputEvent, type SurfaceInputEvent } from "../../../shared/types/surfaceStream";
import type { BuiltInBrowserService } from "../builtInBrowser/builtInBrowserService";
import { isRecord } from "../shared/utils";
import type { LiveVideoEncoderHost, LiveVideoOpenOptions } from "./liveVideoEncoderHost";

/**
 * `live_video.*` on the desktop bridge: the brain opens a live view here and
 * sends the input its own rules allowed (`surfaceLiveInput.ts`). One value per
 * bridge connection holds what that connection started.
 */
export type LiveVideoBridgeSession = {
  /** `undefined` for a method this bridge does not have. */
  handle: (name: string, params: Record<string, unknown>) => Promise<unknown>;
  /** The connection closed: end its streams and lift every button it held. */
  dispose: () => void;
};

/** A number up to `max`, which a caller that names none gets. */
function clamped(value: unknown, min: number, max: number): number {
  const number = typeof value === "number" && Number.isFinite(value) ? value : max;
  return Math.round(Math.min(max, Math.max(min, number)));
}
const readRate = (params: Record<string, unknown>): LiveVideoRate => ({
  maxFps: clamped(params.maxFps, 1, LIVE_VIDEO_MAX_FPS),
  bitrateKbps: clamped(params.bitrateKbps, 200, LIVE_VIDEO_BITRATE_KBPS),
});

export function createLiveVideoBridgeSession(deps: {
  host: LiveVideoEncoderHost;
  service: Pick<BuiltInBrowserService, "openLiveTabForRuntime" | "sendLiveInputForRuntime" | "endLiveInputForRuntime">;
  /** The bridge's own "bad params" error. */
  invalidParams: (message: string) => Error;
}): LiveVideoBridgeSession {
  const { host, service, invalidParams } = deps;
  const streamIds = new Set<string>();
  const drivenTabIds = new Set<string>();
  let closed = false;

  const text = (value: unknown, name: string): string => {
    if (typeof value === "string" && value.trim()) return value.trim();
    throw invalidParams(`live_video needs ${name}.`);
  };
  /** A connection reaches only the streams it opened. */
  const ownStream = (params: Record<string, unknown>): string | null => {
    const streamId = text(params.streamId, "streamId");
    return streamIds.has(streamId) ? streamId : null;
  };

  const open = async (params: Record<string, unknown>): Promise<LiveVideoBridgeStream> => {
    const source = isRecord(params.source) ? params.source : {};
    const options: LiveVideoOpenOptions = {
      ...readRate(params),
      maxLongEdge: clamped(params.maxLongEdge, 320, LIVE_VIDEO_MAX_LONG_EDGE),
    };
    let stream: LiveVideoBridgeStream;
    if (source.kind === "tab") {
      const tab = await service.openLiveTabForRuntime({ tabId: text(source.tabId, "tabId"), maxLongEdge: options.maxLongEdge });
      if (!tab) throw invalidParams("That browser tab is not open.");
      stream = await host.open({ kind: "tab", ...tab }, options);
    } else if (source.kind === "screencast") {
      stream = await host.open({ kind: "screencast", cdpUrl: text(source.cdpUrl, "cdpUrl") }, options);
    } else {
      throw invalidParams("live_video.open needs a tab or a screencast.");
    }
    if (closed) host.close(stream.streamId);
    else streamIds.add(stream.streamId);
    return stream;
  };

  const input = async (params: Record<string, unknown>): Promise<{ ok: boolean }> => {
    const tabId = text(params.tabId, "tabId");
    if (!Array.isArray(params.events) || params.events.length > LIVE_VIDEO_INPUT_BATCH_MAX) {
      throw invalidParams("live_video.input needs a list of events.");
    }
    const events = params.events
      .map((event) => (isRecord(event) ? readSurfaceInputEvent(event) : null))
      .filter((event): event is SurfaceInputEvent => event != null);
    drivenTabIds.add(tabId);
    return await service.sendLiveInputForRuntime({ tabId, events });
  };

  return {
    async handle(name, params) {
      if (!isLiveVideoBridgeMethod(name)) return undefined;
      if (name === "open") return await open(params);
      if (name === "input") return await input(params);
      if (name === "endInput") {
        const tabId = text(params.tabId, "tabId");
        drivenTabIds.delete(tabId);
        await service.endLiveInputForRuntime({ tabId });
        return { ok: true };
      }
      const streamId = ownStream(params);
      if (!streamId) return { ok: false };
      if (name === "keyframe") return { ok: host.requestKeyframe(streamId) };
      if (name === "rate") return { ok: host.setRate(streamId, readRate(params)) };
      streamIds.delete(streamId);
      host.close(streamId);
      return { ok: true };
    },
    dispose() {
      closed = true;
      for (const streamId of streamIds) host.close(streamId);
      streamIds.clear();
      for (const tabId of drivenTabIds) void service.endLiveInputForRuntime({ tabId }).catch(() => {});
      drivenTabIds.clear();
    },
  };
}
