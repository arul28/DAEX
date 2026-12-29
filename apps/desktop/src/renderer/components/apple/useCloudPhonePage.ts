import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CloudPhoneViewDeviceFamily,
  CloudPhoneViewInputPhase,
  CloudPhoneViewState,
  CloudPhoneViewSurface,
} from "../../../shared/types/cloudPhoneView";
import { createDeviceGpuFrames, type DeviceGpuFrames } from "../device/deviceScreenSource";

type Size = { width: number; height: number };

export type CloudPhonePage = {
  viewId: string | null;
  /** The surface in use: `native` when `noGpuFrames`, whatever was wanted. */
  surface: CloudPhoneViewSurface;
  state: Exclude<CloudPhoneViewState, "no_gpu_frames"> | "idle";
  /** Why the page is not live. Null unless `state` is `error`. */
  message: string | null;
  frames: DeviceGpuFrames;
  /** The phone's size in the painted frames. Null until this view's first one. */
  pixelSize: Size | null;
  /** The last picture of the view before this one, up until this one draws. */
  poster: HTMLCanvasElement | null;
  /** This computer gave no GPU frames: only the flat view can show the phone. */
  noGpuFrames: boolean;
  input: (phase: CloudPhoneViewInputPhase, x: number, y: number) => void;
  scroll: (x: number, y: number, deltaX: number, deltaY: number) => void;
  key: (key: string) => void;
  home: () => void;
};

/** Every view on its way out. The next open waits for them, in this pane or in one mounted after it. */
let closing: Promise<unknown> = Promise.resolve();
function waitForClose(leaving: Promise<void>): void {
  closing = Promise.all([closing, leaving]);
}

async function posterFromPng(dataUrl: string): Promise<HTMLCanvasElement | null> {
  const image = new Image();
  image.src = dataUrl;
  await image.decode();
  return posterFrom(image, { x: 0, y: 0, width: image.naturalWidth, height: image.naturalHeight });
}

function posterFrom(image: CanvasImageSource, part: { x: number; y: number } & Size): HTMLCanvasElement | null {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(part.width));
  canvas.height = Math.max(1, Math.round(part.height));
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.drawImage(image, part.x, part.y, part.width, part.height, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/**
 * A phone that only has a page, shown by the main process: a view over the
 * flat screen, or GPU frames for the 3D body. One view is open at a time. A
 * change of surface or link closes the old one first, so the phone never has
 * two people driving it, and its last picture stays up until the new one
 * draws: the pane never drops back to its loading card. `url` null closes it.
 */
export function useCloudPhonePage({ url, renewals, wantedSurface, family, points, hidden }: {
  url: string | null;
  /** A link asked for because the page had stopped: it opens again, even on the same `url`. */
  renewals: number;
  wantedSurface: CloudPhoneViewSurface;
  family: CloudPhoneViewDeviceFamily;
  points: Size;
  hidden: boolean;
}): CloudPhonePage {
  const { width: pointWidth, height: pointHeight } = points;
  const [viewId, setViewId] = useState<string | null>(null);
  /** Read by listeners and by input, which must not wait for a render. */
  const viewIdRef = useRef<string | null>(null);
  const [state, setState] = useState<CloudPhonePage["state"]>("idle");
  const stateRef = useRef(state);
  stateRef.current = state;
  const [message, setMessage] = useState<string | null>(null);
  const [pixelSize, setPixelSize] = useState<Size | null>(null);
  const [poster, setPoster] = useState<HTMLCanvasElement | null>(null);
  const [noGpuFrames, setNoGpuFrames] = useState(false);
  const surface = noGpuFrames ? "native" : wantedSurface;
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  const urlRef = useRef(url);
  urlRef.current = url;
  const mountedRef = useRef(true);
  const feed = useMemo(createDeviceGpuFrames, []);

  // Declared before the view's own effect: its cleanup asks whether this one ran.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const usingPage = url !== null;
  useEffect(() => {
    if (!usingPage) return undefined;
    const api = window.ade.cloudPhoneView;
    const offState = api.onState((event) => {
      if (event.viewId !== viewIdRef.current) return;
      if (event.state === "no_gpu_frames") {
        setNoGpuFrames(true);
        return;
      }
      if (event.state === "loading") return;
      setState(event.state);
      setMessage(event.state === "error" ? (event.message ?? "The phone's view stopped.") : null);
    });
    const offFrame = api.onFrame(({ viewId: from, frame, crop }) => {
      if (from !== viewIdRef.current) {
        frame.close();
        return;
      }
      const width = Math.round(crop.width * frame.displayWidth);
      const height = Math.round(crop.height * frame.displayHeight);
      feed.push({ frame, crop });
      setPixelSize((current) => current?.width === width && current.height === height ? current : { width, height });
    });
    return () => {
      offState();
      offFrame();
    };
  }, [feed, usingPage]);

  useEffect(() => {
    if (!url) {
      setPoster(null);
      setState("idle");
      setMessage(null);
      return undefined;
    }
    const api = window.ade.cloudPhoneView;
    let cancelled = false;
    let opened: string | null = null;
    // A picture already up stays up; otherwise the pane shows its loading card.
    if (stateRef.current !== "live") setState("loading");
    setMessage(null);
    const opening = closing
      .then(() => cancelled ? null : api.open({ url, surface, deviceFamily: family, pointSize: { width: pointWidth, height: pointHeight } }))
      .then(async (result) => {
        if (!result) return;
        if (cancelled) {
          if (result.viewId) await api.close({ viewId: result.viewId }).catch(() => {});
          return;
        }
        if (!result.viewId) {
          setNoGpuFrames(true);
          return;
        }
        opened = result.viewId;
        viewIdRef.current = result.viewId;
        setViewId(result.viewId);
        if (hiddenRef.current) void api.setHidden({ viewId: result.viewId, hidden: true }).catch(() => {});
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setState("error");
        setMessage(error instanceof Error ? error.message : "The phone's view didn't open.");
      });
    return () => {
      cancelled = true;
      viewIdRef.current = null;
      setViewId(null);
      const last = feed.current();
      const wanted = mountedRef.current && urlRef.current !== null && stateRef.current === "live";
      if (last && wanted) {
        const { frame, crop } = last;
        try {
          const drawn = posterFrom(frame, {
            x: crop.x * frame.displayWidth,
            y: crop.y * frame.displayHeight,
            width: crop.width * frame.displayWidth,
            height: crop.height * frame.displayHeight,
          });
          if (drawn) setPoster(drawn);
        } catch {
          // The GPU took the frame back: no poster, but the view still closes below.
        }
      }
      feed.clear();
      setPixelSize(null);
      const leaving = opened;
      if (!leaving) {
        // Still opening: it closes itself once it has, and the next open waits for that.
        waitForClose(opening);
        return;
      }
      waitForClose((async () => {
        try {
          const still = !last && wanted ? await api.still({ viewId: leaving }) : null;
          const drawn = still ? await posterFromPng(still) : null;
          if (drawn && mountedRef.current && urlRef.current !== null) setPoster(drawn);
        } catch {
          // No still: the new view comes up over black.
        }
        await api.close({ viewId: leaving }).catch(() => {});
      })());
    };
  }, [family, feed, pointHeight, pointWidth, renewals, surface, url]);

  useEffect(() => {
    if (!viewId) return;
    void window.ade.cloudPhoneView.setHidden({ viewId, hidden }).catch(() => {});
  }, [hidden, viewId]);

  /** The page maps points on the size it was opened with; a turned phone's come in the other way round. */
  const landscape = pixelSize !== null && (pixelSize.width > pixelSize.height) !== (pointWidth > pointHeight);
  const toPage = useCallback((x: number, y: number) => landscape
    ? { x: (x / pointHeight) * pointWidth, y: (y / pointWidth) * pointHeight }
    : { x, y }, [landscape, pointHeight, pointWidth]);

  const input = useCallback((phase: CloudPhoneViewInputPhase, x: number, y: number) => {
    if (viewIdRef.current) window.ade.cloudPhoneView.input({ viewId: viewIdRef.current, phase, ...toPage(x, y) });
  }, [toPage]);
  const scroll = useCallback((x: number, y: number, deltaX: number, deltaY: number) => {
    if (viewIdRef.current) window.ade.cloudPhoneView.scroll({ viewId: viewIdRef.current, ...toPage(x, y), deltaX, deltaY });
  }, [toPage]);
  const key = useCallback((pressed: string) => {
    if (viewIdRef.current && pressed) window.ade.cloudPhoneView.key({ viewId: viewIdRef.current, key: pressed });
  }, []);
  const home = useCallback(() => {
    if (viewIdRef.current) void window.ade.cloudPhoneView.home({ viewId: viewIdRef.current }).catch(() => {});
  }, []);

  return { viewId, surface, state, message, frames: feed, pixelSize, poster, noGpuFrames, input, scroll, key, home };
}
