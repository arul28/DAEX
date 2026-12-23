import { JsonRpcError, JsonRpcErrorCode } from "../../../../../ade-cli/src/jsonrpc";
import {
  isLiveVideoBridgeMethod,
  LIVE_VIDEO_BRIDGE_PREFIX,
} from "../../../../../ade-cli/src/services/builtInBrowser/liveVideoBridgeClient";
import { readSurfaceInputEvent, type SurfaceInputEvent } from "../../../shared/types/surfaceStream";
import type { BuiltInBrowserService } from "../builtInBrowser/builtInBrowserService";
import { isRecord } from "../shared/utils";
import type { LiveVideoEncoderHost, LiveVideoOpenOptions, LiveVideoStream } from "./liveVideoEncoderHost";

/**
 * `live_video.*` on the desktop bridge: the brain opens a live view here and
 * sends the input its own rules allowed (`surfaceLiveInput.ts`). One value per
 * bridge connection holds what that connection started.
 */
export type LiveVideoBridgeSession = {
  handle: (name: string, params: Record<string, unknown>) => Promise<unknown>;
  /** The connection closed: end its streams and lift every button it held. */
  dispose: () => void;
};

/** One batch never carries more than the brain's own queue does. */
const MAX_EVENTS_PER_BATCH = 256;

function clamped(value: unknown, fallback: number, min: number, max: number): number {
  const number = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.round(Math.min(max, Math.max(min, number)));
}

export function createLiveVideoBridgeSession(deps: {
  host: LiveVideoEncoderHost;
  service: Pick<BuiltInBrowserService, "openLiveTabForRuntime" | "sendLiveInputForRuntime" | "endLiveInputForRuntime">;
}): LiveVideoBridgeSession {
  const { host, service } = deps;
  const streamIds = new Set<string>();
  const drivenTabIds = new Set<string>();
  let closed = false;

  const text = (value: unknown, name: string): string => {
    if (typeof value === "string" && value.trim()) return value.trim();
    throw new JsonRpcError(JsonRpcErrorCode.invalidParams, `live_video needs ${name}.`);
  };
  /** A connection reaches only the streams it opened. */
  const ownStream = (params: Record<string, unknown>): string | null => {
    const streamId = text(params.streamId, "streamId");
    return streamIds.has(streamId) ? streamId : null;
  };

  const open = async (params: Record<string, unknown>): Promise<LiveVideoStream> => {
    const source = isRecord(params.source) ? params.source : {};
    const options: LiveVideoOpenOptions = {
      maxFps: clamped(params.maxFps, 60, 1, 60),
      maxLongEdge: clamped(params.maxLongEdge, 1_600, 320, 2_560),
      bitrateKbps: clamped(params.bitrateKbps, 6_000, 200, 20_000),
    };
    let stream: LiveVideoStream;
    if (source.kind === "tab") {
      const tab = await service.openLiveTabForRuntime({ tabId: text(source.tabId, "tabId"), maxLongEdge: options.maxLongEdge });
      if (!tab) throw new JsonRpcError(JsonRpcErrorCode.invalidParams, "That browser tab is not open.");
      stream = await host.open({ kind: "tab", ...tab }, options);
    } else if (source.kind === "screencast") {
      stream = await host.open({ kind: "screencast", cdpUrl: text(source.cdpUrl, "cdpUrl") }, options);
    } else {
      throw new JsonRpcError(JsonRpcErrorCode.invalidParams, "live_video.open needs a tab or a screencast.");
    }
    if (closed) host.close(stream.streamId);
    else streamIds.add(stream.streamId);
    return stream;
  };

  const input = async (params: Record<string, unknown>): Promise<{ ok: boolean }> => {
    const tabId = text(params.tabId, "tabId");
    if (!Array.isArray(params.events) || params.events.length > MAX_EVENTS_PER_BATCH) {
      throw new JsonRpcError(JsonRpcErrorCode.invalidParams, "live_video.input needs a list of events.");
    }
    const events = params.events
      .map((event) => (isRecord(event) ? readSurfaceInputEvent(event) : null))
      .filter((event): event is SurfaceInputEvent => event != null);
    drivenTabIds.add(tabId);
    return await service.sendLiveInputForRuntime({ tabId, events });
  };

  return {
    async handle(name, params) {
      if (!isLiveVideoBridgeMethod(name)) {
        throw new JsonRpcError(
          JsonRpcErrorCode.methodNotFound,
          `Action '${LIVE_VIDEO_BRIDGE_PREFIX}${name}' is not exposed by the desktop bridge.`,
        );
      }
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
      if (name === "bitrate") return { ok: host.setBitrate(streamId, clamped(params.kbps, 6_000, 200, 20_000)) };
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
