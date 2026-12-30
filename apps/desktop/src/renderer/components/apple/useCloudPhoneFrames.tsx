import { useCallback, useMemo, useState } from "react";
import { readCloudPhoneDirectLink } from "../../../shared/cloudPhoneViewer";
import type { CloudPhoneViewDeviceFamily, CloudPhoneViewInputPhase, CloudPhoneViewState } from "../../../shared/types/cloudPhoneView";
import type { AppleDeviceOrientation } from "../../../shared/types";
import type { DeviceScreenSource } from "../device/deviceScreenSource";
import type { AppleViewMode } from "./appleDeviceState";
import { CloudPhoneNativeSurface } from "./CloudPhoneNativeSurface";
import { useCloudPhonePage } from "./useCloudPhonePage";
import { useRevylPhone } from "./useRevylPhone";

/**
 * The DAEX Cloud iPhone's picture and controls, whichever way it is streamed:
 *
 * - A link that names a WebRTC stream plays in this window (`useRevylPhone`).
 *   3D and flat show the same `<video>`.
 * - Any other phone has only a page, which the main process shows
 *   (`useCloudPhonePage`): over the flat screen, or as GPU frames for 3D.
 *
 * Neither reads a frame back to memory or sends one as bytes. A browser (DAEX
 * Web) has no `cloudPhoneView` and shows the link in an iframe instead.
 */
export type CloudPhoneFrames = {
  source: DeviceScreenSource;
  /** The screen in points and how it is held, as its picture shows it now. */
  points: { width: number; height: number };
  orientation: AppleDeviceOrientation;
  /** The mode shown: flat when `threeUnavailable`. */
  mode: AppleViewMode;
  /** Why this phone has no 3D here. Null when it does. */
  threeUnavailable: string | null;
  state: Exclude<CloudPhoneViewState, "no_gpu_frames"> | "idle";
  /** Why the view is not live, for the strip. Null unless `state` is `error`. */
  message: string | null;
  /** Device points, exactly what the device views' `onDeviceInput` gives. */
  input: (phase: CloudPhoneViewInputPhase, x: number, y: number) => void;
  scroll: (x: number, y: number, deltaX: number, deltaY: number) => void;
  /** True when the phone took the key. */
  key: (key: string) => boolean;
  text: (text: string) => void;
  home: () => void;
};

/** The page draws its own canvas sharper than its points: the flat view may grow past them this much. */
const PAGE_PIXELS_PER_POINT = 3;
const PASTE_MAX_CHARS = 2_000;

export function useCloudPhoneFrames({ url, renewals, family, pointSize, mode: wantedMode, hidden, onLinkStale }: {
  /** The control-view link (NoMac's page or DAEX's viewer page). Null closes the view. */
  url: string | null;
  /** Grows each time a link asked for with `onLinkStale` arrives, even when it is the same one. */
  renewals: number;
  family: CloudPhoneViewDeviceFamily;
  /** The model's screen in points. */
  pointSize: { width: number; height: number };
  mode: AppleViewMode;
  /** The surface is mounted but not visible. */
  hidden: boolean;
  /** A fresh link is wanted; the phone keeps running. */
  onLinkStale: () => void;
}): CloudPhoneFrames {
  // The stream's servers refused this window: this phone goes through its page.
  // The next phone (the link goes null between two) tries again.
  const [unreachable, setUnreachable] = useState(false);
  if (url === null && unreachable) setUnreachable(false);
  const direct = useMemo(
    () => url && !unreachable ? readCloudPhoneDirectLink(url, { allowLoopback: import.meta.env.DEV }) : null,
    [unreachable, url],
  );

  const revyl = useRevylPhone({
    link: direct,
    renewals,
    modelPoints: pointSize,
    hidden,
    onLinkStale,
    onUnreachable: useCallback(() => setUnreachable(true), []),
  });
  const page = useCloudPhonePage({
    url: direct ? null : url,
    renewals,
    wantedSurface: wantedMode === "3d" ? "texture" : "native",
    family,
    points: pointSize,
    hidden,
  });
  const isDirect = direct !== null;
  const mode: AppleViewMode = isDirect ? wantedMode : page.surface === "texture" ? "3d" : "flat";

  const { width: pointWidth, height: pointHeight } = pointSize;
  const { video, pixelSize: videoSize } = revyl;
  const { frames, pixelSize: frameSize, poster, viewId } = page;
  const source = useMemo<DeviceScreenSource>(() => {
    if (isDirect) return video ? { kind: "video", video, pixelSize: videoSize } : { kind: "canvas", canvas: null, pixelSize: null };
    if (mode === "flat") {
      return {
        kind: "native",
        surface: <CloudPhoneNativeSurface viewId={viewId} poster={poster} />,
        pixelSize: { width: pointWidth * PAGE_PIXELS_PER_POINT, height: pointHeight * PAGE_PIXELS_PER_POINT },
      };
    }
    if (frameSize) return { kind: "frames", frames, pixelSize: frameSize };
    return { kind: "canvas", canvas: poster, pixelSize: poster ? { width: poster.width, height: poster.height } : null };
  }, [frameSize, frames, isDirect, mode, pointHeight, pointWidth, poster, video, videoSize, viewId]);

  const shownSize = isDirect ? videoSize : mode === "3d" ? source.pixelSize : null;
  const landscape = shownSize !== null && shownSize.width > shownSize.height;
  const points = isDirect
    ? revyl.points
    : landscape !== (pointWidth > pointHeight) ? { width: pointHeight, height: pointWidth } : pointSize;

  const { input: revylInput } = revyl;
  const { input: pageInput, scroll: pageScroll, key: pageKey, home: pageHome } = page;
  const input = useCallback((phase: CloudPhoneViewInputPhase, x: number, y: number) => {
    if (isDirect) revylInput.current?.pointer(phase, x, y);
    else pageInput(phase, x, y);
  }, [isDirect, pageInput, revylInput]);
  const scroll = useCallback((x: number, y: number, deltaX: number, deltaY: number) => {
    if (isDirect) revylInput.current?.scroll(x, y, deltaX, deltaY);
    else pageScroll(x, y, deltaX, deltaY);
  }, [isDirect, pageScroll, revylInput]);
  const key = useCallback((pressed: string) => {
    if (isDirect) return revylInput.current?.key(pressed) ?? false;
    pageKey(pressed);
    return true;
  }, [isDirect, pageKey, revylInput]);
  const text = useCallback((pasted: string) => {
    if (isDirect) {
      revylInput.current?.text(pasted);
      return;
    }
    for (const character of Array.from(pasted.slice(0, PASTE_MAX_CHARS))) pageKey(character === "\n" ? "Enter" : character);
  }, [isDirect, pageKey, revylInput]);
  const home = useCallback(() => {
    if (isDirect) revylInput.current?.home();
    else pageHome();
  }, [isDirect, pageHome, revylInput]);

  return {
    source,
    points,
    orientation: landscape ? "landscape-left" : "portrait",
    mode,
    threeUnavailable: !isDirect && page.noGpuFrames ? "This computer can't draw this phone in 3D, so it shows flat." : null,
    state: !isDirect ? page.state : revyl.state === "connecting" ? "loading" : revyl.state,
    message: isDirect
      ? revyl.state === "error" ? "The phone's picture stopped. Trying again." : null
      : page.message,
    input,
    scroll,
    key,
    text,
    home,
  };
}
