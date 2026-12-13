import { useEffect, useRef } from "react";
import { useReducedMotion } from "../../lib/scrollFrame";
import { cn } from "../../lib/cn";

/**
 * A real DAEX recording. It loads nothing until it is near the screen, plays
 * muted while in view and pauses when it leaves; reduced motion shows the poster.
 * `start`: where the clip begins and where each loop starts again, so it never
 * opens on an empty first beat. `onTime` hears the playhead (about four times a second).
 */
export function Video({
  src,
  poster,
  width,
  height,
  label,
  className,
  active = true,
  start = 0,
  end,
  onTime,
}: {
  src: string;
  poster: string;
  width: number;
  height: number;
  label: string;
  className?: string;
  active?: boolean;
  start?: number;
  /** Where each loop ends early, before a dull last beat. */
  end?: number;
  onTime?: (seconds: number) => void;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const still = useReducedMotion();
  const timeRef = useRef(onTime);
  timeRef.current = onTime;
  useEffect(() => {
    const video = ref.current;
    if (!video || typeof IntersectionObserver === "undefined") return;
    if (still) return;
    let visible = false;
    const seek = () => {
      if (start > 0 && video.currentTime < start) video.currentTime = start;
    };
    const sync = () => {
      if (visible && active) {
        if (video.preload !== "auto") video.preload = "auto";
        seek();
        void video.play().catch(() => undefined);
      } else video.pause();
    };
    const onEnded = () => {
      video.currentTime = start;
      if (visible && active) void video.play().catch(() => undefined);
    };
    const onUpdate = () => {
      if (end && video.currentTime >= end) video.currentTime = start;
      timeRef.current?.(video.currentTime);
    };
    video.addEventListener("loadedmetadata", seek);
    video.addEventListener("ended", onEnded);
    video.addEventListener("timeupdate", onUpdate);
    const io = new IntersectionObserver(([entry]) => {
      visible = Boolean(entry?.isIntersecting);
      sync();
    }, { threshold: 0.25 });
    io.observe(video);
    sync();
    return () => {
      video.pause();
      io.disconnect();
      video.removeEventListener("loadedmetadata", seek);
      video.removeEventListener("ended", onEnded);
      video.removeEventListener("timeupdate", onUpdate);
    };
  }, [active, start, end, still]);
  return (
    <video
      ref={ref}
      src={src}
      poster={poster}
      width={width}
      height={height}
      muted
      playsInline
      preload="none"
      aria-label={label}
      className={cn("block h-auto w-full", className)}
    />
  );
}
