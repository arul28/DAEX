import type { AppleDevicePosture } from "../../../shared/types/iosSimulator";
import {
  APPLE_STREAM_NOT_RUNNING_CODE,
  createAppleStreamRelay,
  type AppleStreamRelay,
  type AppleStreamRelayDeps,
} from "./appleStreamRelay";
import type { AppleLiveHinge, AppleLiveTouch } from "./appleStreamLiveInput";
import { normalizeAppleStreamBitrateCapResult } from "./appleStreamPacing";

type StreamProfile = "local" | "remote";

/*
 * The stream relay over the simulator service: which captures it may start
 * and stop, and the pose notes it forwards. The relay itself
 * (`appleStreamRelay.ts`) knows nothing of the service.
 */

/** What the service may ask the relay before a local viewer's stop. */
export type AppleRemoteViewerProbe = {
  /** A remote viewer is reading this lane's capture right now. */
  watching(laneId: string): boolean;
  /** The relay now owns stopping this lane's capture. */
  adopt(laneId: string): void;
};

/** The slice of the simulator service the relay drives. */
export type AppleStreamOwningService = {
  getStreamStatus(args: { laneId?: string | null; profile?: "local" | "remote" }): {
    running: boolean;
    bitrateKbps?: number | null;
  };
  startStream(args: {
    laneId?: string | null;
    bitrateKbps?: number | null;
    profile?: "local" | "remote" | null;
    preferredCodec?: "h264" | "hevc" | null;
    maxLongEdge?: number | null;
  }): Promise<{
    /** The encoder this start gives out. Absent means the shared local one. */
    profile?: "local" | "remote" | null;
    transport?: {
      url?: string | null;
      token?: string | null;
      codec?: string | null;
      width?: number | null;
      height?: number | null;
    } | null;
  }>;
  stopStream(args: { laneId?: string | null; profile?: "local" | "remote" | null }): Promise<unknown>;
  /**
   * Is a renderer on this machine still watching this lane's stream? The
   * service tracks it, so the answer is the same whether the renderer reached
   * the service through IPC or a runtime action.
   */
  hasLocalViewer?: (laneId: string) => boolean;
  /**
   * Lets the service ask, before a LOCAL viewer's stop, whether a remote
   * viewer still reads the capture, and hand the stop to the relay if so.
   */
  setRemoteViewerProbe?: (probe: AppleRemoteViewerProbe | null) => void;
  /**
   * The last remote viewer left while a viewer on this machine still watches:
   * drop the remote bitrate cap so the local view is back at full quality.
   */
  liftStreamBitrateCap?: (args: { laneId: string }) => Promise<unknown>;
  /** Re-cap the capture that is running now, and never start one. Pacing uses it. */
  capLiveStream?: (args: { laneId: string; bitrateKbps: number; profile?: "local" | "remote" }) => Promise<unknown>;
  /**
   * Set when each cap change restarts the encoder (Android), at most once in
   * this time. The relay then takes no small steps, waits this long between
   * two steps down, and lets the restart bring the keyframe.
   */
  capRestartIntervalMs?: number;
  /** Ask the running encoder for a keyframe now, without ending the stream. */
  requestStreamKeyframe?: (args: { laneId: string; profile?: "local" | "remote" }) => Promise<{ applied: boolean }>;
  /** A foldable's pose now, read when the relay opens its capture. */
  getPosture?: (args: { laneId: string }) => Promise<AppleDevicePosture>;
  /** Hear each pose change of a streamed foldable; returns the unsubscribe. */
  onPostureChanged?: (listener: (laneId: string | null, posture: AppleDevicePosture) => void) => () => void;
  /** The chat that claimed the lane's device, and the lane's own device. Both from memory: live input asks per message. */
  getControlOwner?: (args: { laneId?: string | null }) => string | null;
  getClaimedDevice?: (args: { laneId?: string | null }) => string | null;
  /** Live input from a granted viewer's socket. A service without these takes none. */
  supportsLiveInput?: () => boolean;
  sendLiveHinge?: (deviceUdid: string, input: AppleLiveHinge) => boolean;
  sendLiveTouch?: (deviceUdid: string, input: AppleLiveTouch) => boolean;
  releaseLiveTouch?: (deviceUdid: string, g?: number) => boolean;
};

/**
 * Build a relay over a simulator service.
 *
 * The one rule worth naming: **the relay stops only what the relay started.**
 * The desktop reads the helper's loopback body itself, so the brain cannot see
 * its viewers; without this rule, closing a phone's viewer would black out the
 * Mac's own live view. Tracking which lanes this relay brought up is a cheaper
 * and more honest answer than inventing a local-viewer registry the desktop
 * would have to remember to update.
 *
 * What it started is one encoder, not the lane: the isolated `remote` one, or
 * the shared `local` one when the helper has no profiles. It stops exactly the
 * one it started, so it neither ends the Mac's view nor leaves a `local`
 * encoder running with no reader.
 */
export function createAppleStreamRelayForService(deps: {
  service: AppleStreamOwningService;
  /** `apple.remoteBitrateKbpsCap`, read per start so a settings change lands. */
  remoteBitrateKbpsCap: () => number | null;
  /**
   * Is a viewer on this machine's own renderer still watching this lane?
   *
   * `startedProfiles` below answers "did the relay bring this up", which is not
   * the same question: a web tab can start a capture that the desktop column
   * then joins, and closing the tab would stop a device somebody is still
   * looking at. The headless brain has no renderer, so it passes nothing and
   * the answer is a constant false.
   */
  hasLocalViewer?: (laneId: string) => boolean;
  logger?: AppleStreamRelayDeps["logger"];
  connect?: AppleStreamRelayDeps["connect"];
  publicOrigin?: AppleStreamRelayDeps["publicOrigin"];
}): AppleStreamRelay {
  /** The encoders this relay brought up, per lane, and the one it reads. */
  const startedProfiles = new Map<string, Set<StreamProfile>>();
  const openedProfiles = new Map<string, StreamProfile>();
  const markStarted = (laneId: string, profile: StreamProfile): void => {
    const profiles = startedProfiles.get(laneId) ?? new Set<StreamProfile>();
    startedProfiles.set(laneId, profiles.add(profile));
  };
  const stopProfile = async (laneId: string, profile: StreamProfile): Promise<void> => {
    try {
      await deps.service.stopStream({ laneId, profile });
    } catch (error) {
      // The body this relay read is already closed, but the helper may still
      // hold a capture. Reports under the relay's own close-failure name.
      deps.logger?.warn?.("apple.stream_close_failed", {
        laneId,
        profile,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  const { sendLiveHinge, sendLiveTouch, releaseLiveTouch } = deps.service;
  const capLiveStream = deps.service.capLiveStream;
  const requestStreamKeyframe = deps.service.requestStreamKeyframe;
  const getPosture = deps.service.getPosture;
  const relay = createAppleStreamRelay({
    logger: deps.logger,
    connect: deps.connect,
    publicOrigin: deps.publicOrigin,
    bitrateCapKbps: deps.remoteBitrateKbpsCap,
    requestKeyframe: requestStreamKeyframe
      ? ({ laneId }) => requestStreamKeyframe({ laneId, profile: openedProfiles.get(laneId) ?? "remote" })
      : undefined,
    // A service that restarts its encoder for each cap would lose more to a
    // small step than the lag it removes.
    softBitrateSteps: requestStreamKeyframe != null && deps.service.capRestartIntervalMs == null,
    capRestartIntervalMs: deps.service.capRestartIntervalMs,
    // Live input drives only the device the lane holds now, and only while no
    // other chat claimed it: what `apple.input` checks, on every message.
    liveInputAllowed: ({ laneId, deviceUdid, chatSessionId }) => {
      if (deps.service.getClaimedDevice?.({ laneId }) !== deviceUdid) return false;
      const owner = deps.service.getControlOwner?.({ laneId }) ?? null;
      return owner === null || owner === chatSessionId;
    },
    supportsLiveInput: () => deps.service.supportsLiveInput?.() ?? false,
    onLiveHinge: sendLiveHinge
      ? ({ deviceUdid, angle, pose, orientation }) => sendLiveHinge(deviceUdid, { angle, pose, orientation })
      : undefined,
    onLiveTouch: sendLiveTouch
      ? ({ deviceUdid, g, p, scr, s }) => sendLiveTouch(deviceUdid, { g, p, scr, s })
      : undefined,
    onLiveTouchDisconnect: releaseLiveTouch
      ? ({ deviceUdid, g }) => releaseLiveTouch(deviceUdid, g)
      : undefined,
    // Not `startStream`: that resolves the device again and starts a capture
    // when none is running, which a cap change must never do. Classify the
    // service reply explicitly so superseded caps reconcile instead of
    // confirming the stale request value.
    applyBitrateCap: capLiveStream
      ? async (args) => {
          const profile = openedProfiles.get(args.laneId) ?? "remote";
          const before = deps.service.getStreamStatus({ laneId: args.laneId, profile });
          const result = await capLiveStream({ ...args, profile });
          return normalizeAppleStreamBitrateCapResult(result, args.bitrateKbps, before);
        }
      : undefined,
    // Fall back to the service's own tracker, so the brain (which passes no
    // registry) still sees a desktop renderer that joined a remote-started
    // capture.
    hasLocalViewer: deps.hasLocalViewer
      ?? (deps.service.hasLocalViewer
        ? (laneId: string) => deps.service.hasLocalViewer?.(laneId) ?? false
        : undefined),
    // The pose the device is already in; the posture watcher reports changes
    // from here on. A rigid device answers "not supported" and adds nothing.
    readPosture: getPosture
      ? async ({ laneId }) => relay.notePosture(laneId, await getPosture({ laneId }))
      : undefined,
    openSource: async ({ laneId, preferredCodec, maxLongEdge }) => {
      const alreadyRunning = deps.service.getStreamStatus({ laneId }).running;
      const status = await deps.service.startStream({
        laneId,
        bitrateKbps: deps.remoteBitrateKbpsCap(),
        profile: "remote",
        ...(preferredCodec ? { preferredCodec } : {}),
        ...(maxLongEdge != null ? { maxLongEdge } : {}),
      });
      const profile: StreamProfile = status.profile === "remote" ? "remote" : "local";
      openedProfiles.set(laneId, profile);
      // The isolated encoder is only ever the relay's. The shared one is the
      // relay's when nobody had it running.
      if (profile === "remote" || !alreadyRunning) markStarted(laneId, profile);
      const transport = status.transport;
      if (!transport?.url || !transport.token) {
        throw new Error(
          `${APPLE_STREAM_NOT_RUNNING_CODE}: the Apple device helper reported no stream address for lane ${laneId}.`,
        );
      }
      return {
        url: transport.url,
        token: transport.token,
        codec: transport.codec ?? null,
        width: transport.width ?? null,
        height: transport.height ?? null,
      };
    },
    closeSource: async ({ laneId, localViewers }) => {
      const started = startedProfiles.get(laneId);
      const opened = openedProfiles.get(laneId);
      // Forgotten before the stops: a viewer that joins meanwhile starts its
      // own, and a later close must not inherit the right to end a local view.
      startedProfiles.delete(laneId);
      openedProfiles.delete(laneId);
      if (started?.has("remote")) await stopProfile(laneId, "remote");
      if (started?.has("local") && !localViewers) {
        await stopProfile(laneId, "local");
      } else if (opened !== "remote") {
        // The shared capture stays for whoever watches or started it, without
        // the remote cap.
        await deps.service.liftStreamBitrateCap?.({ laneId });
      }
    },
  });
  // A desktop viewer leaving must not cut off a phone still reading the same
  // capture: the service asks here first, and the relay takes the stop over.
  deps.service.setRemoteViewerProbe?.({
    watching: (laneId) => relay.visibleViewerCount(laneId) > 0,
    adopt: (laneId) => {
      markStarted(laneId, "local");
    },
  });
  // Every viewer of the lane hears a streamed foldable's pose as it changes.
  const stopPostureNotes = deps.service.onPostureChanged?.((laneId, posture) => relay.notePosture(laneId, posture));
  const disposeRelay = relay.dispose.bind(relay);
  return {
    ...relay,
    issue: (args) => {
      // The ticket's own command may have brought the encoder up. If nobody
      // uses the ticket, the relay's close is what ends it.
      if (args.startedProfile) markStarted(args.laneId.trim(), args.startedProfile);
      return relay.issue(args);
    },
    dispose: () => {
      deps.service.setRemoteViewerProbe?.(null);
      stopPostureNotes?.();
      disposeRelay();
    },
  };
}
