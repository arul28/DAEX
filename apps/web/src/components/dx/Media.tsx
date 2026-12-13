import { useEffect, useRef, useState } from "react";
import { Pause, Play } from "lucide-react";
import { useReducedMotion } from "../../lib/scrollFrame";
import { cn } from "../../lib/cn";

/**
 * A real DAEX recording. It loads nothing until it is near the screen, plays
 * muted while in view and pauses when it leaves; reduced motion shows the poster.
 * Includes a subtle pause/play control whose paused state persists across scroll
 * exit and re-entry so visitors can read without continuous motion.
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
  const [userPaused, setUserPaused] = useState(false);
  const pausedRef = useRef(false);
  pausedRef.current = userPaused;
  const timeRef = useRef(onTime);
  timeRef.current = onTime;

  useEffect(() => {
    const video = ref.current;
    if (!video || typeof IntersectionObserver === "undefined") return;
    if (still) {
      video.pause();
      return;
    }
    let visible = false;
    const seek = () => {
      if (start > 0 && video.currentTime < start) video.currentTime = start;
    };
    const sync = () => {
      if (visible && active && !pausedRef.current) {
        if (video.preload !== "auto") video.preload = "auto";
        seek();
        void video.play().catch(() => undefined);
      } else {
        video.pause();
      }
    };
    const onEnded = () => {
      video.currentTime = start;
      if (visible && active && !pausedRef.current) void video.play().catch(() => undefined);
    };
    const onUpdate = () => {
      if (end && video.currentTime >= end) video.currentTime = start;
      timeRef.current?.(video.currentTime);
    };
    video.addEventListener("loadedmetadata", seek);
    video.addEventListener("ended", onEnded);
    video.addEventListener("timeupdate", onUpdate);
    const io = new IntersectionObserver(
      ([entry]) => {
        visible = Boolean(entry?.isIntersecting);
        sync();
      },
      { threshold: 0.25 },
    );
    io.observe(video);
    sync();
    return () => {
      video.pause();
      io.disconnect();
      video.removeEventListener("loadedmetadata", seek);
      video.removeEventListener("ended", onEnded);
      video.removeEventListener("timeupdate", onUpdate);
    };
  }, [active, start, end, still, userPaused]);

  const togglePause = () => {
    setUserPaused((wasPaused) => {
      const next = !wasPaused;
      const video = ref.current;
      if (video) {
        if (next) video.pause();
        else {
          if (video.preload !== "auto") video.preload = "auto";
          if (start > 0 && video.currentTime < start) video.currentTime = start;
          void video.play().catch(() => undefined);
        }
      }
      return next;
    });
  };

  return (
    <div className="group/vid relative h-full w-full">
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
      {!still && active && (
        <button
          type="button"
          onClick={togglePause}
          aria-label={userPaused ? `Play ${label}` : `Pause ${label}`}
          aria-pressed={userPaused}
          className={cn(
            "absolute bottom-3 right-3 z-10 inline-flex h-9 w-9 items-center justify-center rounded-full bg-[#110e22]/85 text-white shadow-[0_6px_18px_rgba(4,2,14,0.55)] ring-1 ring-white/20 backdrop-blur-md transition-opacity duration-200 hover:bg-[#1e1740] focus-visible:opacity-100",
            userPaused ? "opacity-100" : "opacity-0 group-hover/vid:opacity-100",
          )}
        >
          {userPaused ? <Play className="h-4 w-4 translate-x-[1px]" /> : <Pause className="h-4 w-4" />}
        </button>
      )}
    </div>
  );
}
