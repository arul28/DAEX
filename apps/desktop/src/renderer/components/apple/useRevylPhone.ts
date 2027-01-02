import { useEffect, useRef, useState } from "react";
import type { CloudPhoneDirectLink, CloudPhonePoints } from "../../../shared/cloudPhoneViewer";
import { openRevylInput, type RevylInput } from "./cloudPhoneRevylInput";
import { openRevylStream, type RevylStream, type RevylStreamState } from "./cloudPhoneRevylStream";

/** Off screen this long, the video stops: it is a real download, and the last picture stays up. */
const SUSPEND_AFTER_MS = 20_000;

export type RevylPhone = {
  video: HTMLVideoElement | null;
  /** The video's own size, once it has a picture. */
  pixelSize: { width: number; height: number } | null;
  /** The phone's screen in points, turned the way its video is. */
  points: CloudPhonePoints;
  state: RevylStreamState | "idle";
  input: { current: RevylInput | null };
};

function turned(points: CloudPhonePoints, pixels: { width: number; height: number } | null): boolean {
  return pixels !== null && pixels.width !== pixels.height && points.width !== points.height
    && (pixels.width > pixels.height) !== (points.width > points.height);
}

/**
 * A phone played straight in this window. One connection lasts as long as the
 * phone does: a newer link for it, a change between 3D and flat, or a while
 * off screen never starts a second one. `link` null closes it.
 */
export function useRevylPhone({ link, renewals, modelPoints, hidden, onLinkStale, onUnreachable }: {
  link: CloudPhoneDirectLink | null;
  /** Grows each time an asked-for link arrives, which may be the same link again. */
  renewals: number;
  modelPoints: CloudPhonePoints;
  hidden: boolean;
  /** The link was refused, or no longer matches the screen: a fresh one is wanted. */
  onLinkStale: () => void;
  /** This window cannot reach the phone's servers: show it another way. */
  onUnreachable: () => void;
}): RevylPhone {
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const [pixelSize, setPixelSize] = useState<{ width: number; height: number } | null>(null);
  const [state, setState] = useState<RevylStreamState | "idle">("idle");
  const streamRef = useRef<RevylStream | null>(null);
  const input = useRef<RevylInput | null>(null);
  const callbacks = useRef({ onLinkStale, onUnreachable });
  callbacks.current = { onLinkStale, onUnreachable };

  const linkPoints = link?.points ?? modelPoints;
  // A phone unfolded or turned since the link was made: its video says so first.
  const isTurned = turned(linkPoints, pixelSize);
  const pointWidth = isTurned ? linkPoints.height : linkPoints.width;
  const pointHeight = isTurned ? linkPoints.width : linkPoints.height;
  const latest = useRef({ link, points: { width: pointWidth, height: pointHeight } });
  latest.current = { link, points: { width: pointWidth, height: pointHeight } };

  const open = link !== null;
  useEffect(() => {
    const { link: first, points } = latest.current;
    if (!open || !first) return undefined;
    const element = document.createElement("video");
    element.muted = true;
    element.autoplay = true;
    element.playsInline = true;
    element.disablePictureInPicture = true;
    const measure = () => {
      const { videoWidth: width, videoHeight: height } = element;
      if (width <= 0 || height <= 0) return;
      setPixelSize((current) => current?.width === width && current.height === height ? current : { width, height });
    };
    element.addEventListener("loadedmetadata", measure);
    element.addEventListener("resize", measure);
    const stream = openRevylStream({
      video: element,
      link: first,
      onState: (next) => {
        measure();
        setState(next);
      },
      onLinkRefused: () => callbacks.current.onLinkStale(),
      onUnreachable: () => callbacks.current.onUnreachable(),
    });
    const controls = openRevylInput({
      url: first.control,
      points,
      onEnded: () => stream.end(),
      onLinkRefused: () => callbacks.current.onLinkStale(),
      onUnreachable: () => callbacks.current.onUnreachable(),
    });
    streamRef.current = stream;
    input.current = controls;
    setVideo(element);
    return () => {
      element.removeEventListener("loadedmetadata", measure);
      element.removeEventListener("resize", measure);
      stream.close();
      controls.close();
      streamRef.current = null;
      input.current = null;
      setVideo(null);
      setPixelSize(null);
      setState("idle");
    };
  }, [open]);

  useEffect(() => {
    if (!link) return;
    streamRef.current?.updateLink(link);
    input.current?.updateLink(link.control, { width: pointWidth, height: pointHeight });
  }, [link, pointHeight, pointWidth]);

  // The phone still runs, or no link would have come: what had ended starts again.
  useEffect(() => {
    streamRef.current?.restart();
    input.current?.restart();
  }, [renewals]);

  useEffect(() => {
    if (isTurned) callbacks.current.onLinkStale();
  }, [isTurned]);

  useEffect(() => {
    const suspend = (off: boolean) => {
      streamRef.current?.setSuspended(off);
      input.current?.setSuspended(off);
    };
    if (!hidden) {
      suspend(false);
      return undefined;
    }
    const timer = window.setTimeout(() => suspend(true), SUSPEND_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [hidden, open]);

  return { video, pixelSize, points: { width: pointWidth, height: pointHeight }, state, input };
}
