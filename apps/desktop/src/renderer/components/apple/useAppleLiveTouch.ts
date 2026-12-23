import { useEffect, useMemo, useRef, type MutableRefObject } from "react";
import type { OpenProjectBinding } from "../../../shared/types";
import { logRendererDebugEvent } from "../../lib/debugLog";
import { screenContentSize } from "../device/DeviceFlatView";
import {
  createAppleCommandTouch,
  createAppleSocketTouch,
  type AppleLiveTouchChannel,
} from "./appleLiveTouch";
import type { AppleDeviceStream } from "./useAppleDeviceStream";

/** The host ends a grant after 30 s, so one lost renewal still leaves time for the next. */
const GRANT_RENEW_MS = 15_000;
const GRANT_RETRY_MS = 3_000;
const GRANT_RETRY_MAX_MS = 30_000;

export type AppleLiveTouchStream = Pick<
  AppleDeviceStream,
  "playerRef" | "liveViewerId" | "devicePointSize" | "width" | "height" | "frameMeta"
>;

/** The size of the screen in the unit that the presenters report points in. */
export function appleTouchSpace(stream: AppleLiveTouchStream): { width: number; height: number } | null {
  const { devicePointSize, width, height } = stream;
  return screenContentSize(devicePointSize, width && height ? { width, height } : null);
}

/**
 * How a finger reaches the device while it is down, or null when only whole
 * gestures can go (`useAppleDeviceInput`).
 *
 * The web client's stream is a WebSocket the host opened for a viewer, and a
 * viewer may not drive the device. So while this one controls it, it holds a
 * grant (`apple.controlGrant`, for controllers only), renews it, and gives it
 * back when control ends or the tab is hidden. The host checks the grant, the
 * device and the chat again for every message, and lifts the finger when any
 * of them no longer holds.
 */
export function useAppleLiveTouch({
  stream,
  deviceUdid,
  laneId,
  chatSessionId,
  enabled,
  runtimePinRef,
  pinKey,
}: {
  stream: AppleLiveTouchStream;
  deviceUdid: string | null;
  laneId: string | null;
  chatSessionId: string | null;
  enabled: boolean;
  runtimePinRef: MutableRefObject<OpenProjectBinding>;
  /** `pin?.key`: another machine may be older or newer. */
  pinKey: string | null;
}): AppleLiveTouchChannel | null {
  const { playerRef, liveViewerId } = stream;
  const streamRef = useRef(stream);
  streamRef.current = stream;
  /** `performance.now()` at which the grant ends. 0: there is none. */
  const grantedUntilRef = useRef(0);

  useEffect(() => {
    const controlGrant = window.ade?.iosSimulator?.controlGrant;
    if (!enabled || !liveViewerId || !laneId || !deviceUdid || !controlGrant) return undefined;
    const scope = { laneId, chatSessionId, viewerId: liveViewerId, deviceUdid };
    // The machine that opened this viewer, also for the last revoke.
    const pin = runtimePinRef.current;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let retryMs = GRANT_RETRY_MS;
    // Counts pauses: an answer to a question asked before one is not used after it.
    let term = 0;
    let asked = false;
    const renew = async (mine: number): Promise<void> => {
      timer = null;
      asked = true;
      const askedAt = performance.now();
      let nextMs = GRANT_RENEW_MS;
      try {
        const { expiresInMs } = await controlGrant(scope, pin);
        if (mine !== term) return;
        grantedUntilRef.current = askedAt + expiresInMs;
        retryMs = GRANT_RETRY_MS;
      } catch (error) {
        if (mine !== term) return;
        logRendererDebugEvent("apple.control_grant_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        nextMs = retryMs;
        retryMs = Math.min(retryMs * 2, GRANT_RETRY_MAX_MS);
      }
      timer = setTimeout(() => void renew(mine), nextMs);
    };
    const giveBack = (): void => {
      term += 1;
      if (timer) clearTimeout(timer);
      timer = null;
      grantedUntilRef.current = 0;
      // Also when the answer is still on its way: the host may have said yes.
      if (asked) void controlGrant({ ...scope, revoke: true }, pin).catch(() => {});
      asked = false;
    };
    const follow = (): void => {
      giveBack();
      if (document.visibilityState !== "hidden") void renew(term);
    };
    follow();
    document.addEventListener("visibilitychange", follow);
    return () => {
      document.removeEventListener("visibilitychange", follow);
      giveBack();
    };
  }, [chatSessionId, deviceUdid, enabled, laneId, liveViewerId, runtimePinRef]);

  return useMemo(() => {
    const api = window.ade?.iosSimulator;
    if (!deviceUdid || !api) return null;
    if (liveViewerId && api.controlGrant) {
      return createAppleSocketTouch({
        send: (message) => playerRef.current?.send(message) === true,
        granted: () => performance.now() < grantedUntilRef.current,
        size: () => appleTouchSpace(streamRef.current),
        screenId: () => streamRef.current.frameMeta?.screenId ?? null,
      });
    }
    const touch = api.touch;
    if (!touch) return null;
    // Read once: the finger lifts on the machine it went down on.
    const pin = runtimePinRef.current;
    return createAppleCommandTouch((phase, point) => touch(
      { deviceUdid, laneId, chatSessionId, phase, x: point.x, y: point.y },
      pin,
    ));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `pinKey` stands for the pin behind the ref
  }, [chatSessionId, deviceUdid, laneId, liveViewerId, pinKey, playerRef, runtimePinRef]);
}
