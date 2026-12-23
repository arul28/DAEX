import { useCallback, useEffect, useRef, useState } from "react";
import type { OpenProjectBinding } from "../../../shared/types";
import type { SurfaceInputEvent, SurfaceStreamTarget } from "../../../shared/types/surfaceStream";
import { createLiveSurfaceSession, type LiveSurfaceSession, type LiveSurfaceState } from "./liveSurfaceSession";

/**
 * The live view of an App Control app or a browser tab, for a React viewer.
 *
 * The canvas belongs to this hook and not to the JSX, so a viewer that swaps
 * its layout, or shows its last picture behind Reconnect, never loses it.
 * Put it on screen with `LiveSurfaceCanvas`.
 */

export type LiveSurface = LiveSurfaceState & {
  canvas: HTMLCanvasElement;
  /** Video or its last picture is the thing to show. False: use the older view. */
  showing: boolean;
  /** The older view must run: this host, or this moment, has no live video. */
  needsFallback: boolean;
  setControl: (on: boolean) => void;
  /** False when the live path did not take it: send it the older way. */
  send: (event: SurfaceInputEvent) => boolean;
};

const IDLE_STATE: LiveSurfaceState = {
  phase: "connecting",
  hasPicture: false,
  geometry: null,
  controlling: false,
  controlRefused: false,
};

export function useLiveSurface(args: {
  /** Null while there is nothing to show. */
  target: SurfaceStreamTarget | null;
  pin: OpenProjectBinding | null;
  /** Off screen: the host may stop encoding. */
  paused: boolean;
  control: "held" | "on-input";
  onControlTaken?: () => void;
  /** Draw on this canvas in place of the hook's own. */
  canvas?: () => HTMLCanvasElement | null;
}): LiveSurface {
  const { target, pin, paused, control } = args;
  const [state, setState] = useState<LiveSurfaceState>(IDLE_STATE);
  const ownCanvasRef = useRef<HTMLCanvasElement | null>(null);
  ownCanvasRef.current ??= document.createElement("canvas");
  const sessionRef = useRef<LiveSurfaceSession | null>(null);
  const latest = useRef({ pin, paused, canvas: args.canvas, onControlTaken: args.onControlTaken });
  latest.current = { pin, paused, canvas: args.canvas, onControlTaken: args.onControlTaken };

  const surface = target?.surface ?? null;
  const targetId = target ? (target.surface === "browser" ? target.tabId : target.laneId) : null;
  const pinKey = pin?.key ?? null;
  const supported = typeof window.ade?.workTools?.surfaceStreamTicket === "function";

  useEffect(() => {
    const api = window.ade?.workTools;
    const requestTicket = api?.surfaceStreamTicket;
    const requestGrant = api?.surfaceControlGrant;
    if (!surface || !targetId || !requestTicket || !requestGrant) return undefined;
    setState(IDLE_STATE);
    const session = createLiveSurfaceSession({
      target: surface === "browser" ? { surface, tabId: targetId } : { surface, laneId: targetId },
      canvas: latest.current.canvas?.() ?? ownCanvasRef.current!,
      requestTicket: (request) => requestTicket(request, latest.current.pin),
      requestGrant: (request) => requestGrant(request, latest.current.pin),
      control,
      onState: (next) => {
        if (sessionRef.current === session || sessionRef.current === null) setState(next);
      },
      onControlTaken: () => latest.current.onControlTaken?.(),
    });
    sessionRef.current = session;
    session.setPaused(latest.current.paused);
    return () => {
      if (sessionRef.current === session) sessionRef.current = null;
      session.stop();
      // The picture on the canvas is this target's last one; the next target starts without it.
      setState(IDLE_STATE);
    };
  }, [control, pinKey, supported, surface, targetId]);

  useEffect(() => {
    sessionRef.current?.setPaused(paused);
  }, [paused]);

  const setControl = useCallback((on: boolean) => sessionRef.current?.setControl(on), []);
  const send = useCallback((event: SurfaceInputEvent) => sessionRef.current?.send(event) ?? false, []);
  const live = Boolean(surface && targetId) && supported;
  return {
    ...state,
    canvas: ownCanvasRef.current,
    showing: live && state.hasPicture && state.phase !== "unavailable",
    needsFallback: !live || state.phase === "unavailable",
    setControl,
    send,
  };
}
