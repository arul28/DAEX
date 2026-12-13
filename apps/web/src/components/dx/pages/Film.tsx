import { useEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { cn } from "../../../lib/cn";
import { useReducedMotion } from "../../../lib/scrollFrame";

/**
 * Full-window real DAEX screen recordings. Every recording already contains
 * the real DAEX chat on the left and the real remote Linux / Mac / iPhone
 * simulator on the right — played naturally, uncropped, with zero fake chat UI.
 */

export function Clip({
  src,
  poster,
  width,
  height,
  label,
  start = 0,
  end,
  active = true,
  className,
}: {
  src: string;
  poster: string;
  width: number;
  height: number;
  label: string;
  start?: number;
  end?: number;
  active?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const still = useReducedMotion();
  useEffect(() => {
    const video = ref.current;
    if (!video || typeof IntersectionObserver === "undefined" || still) return;
    let visible = false;
    const toStart = () => {
      if (video.readyState >= 1 && (video.currentTime < start || (end != null && video.currentTime >= end))) video.currentTime = start;
    };
    const onTime = () => {
      if (end != null && video.currentTime >= end) video.currentTime = start;
    };
    const onEnded = () => {
      video.currentTime = start;
      void video.play().catch(() => undefined);
    };
    const sync = () => {
      if (visible && active) {
        if (video.preload !== "auto") video.preload = "auto";
        toStart();
        void video.play().catch(() => undefined);
      } else video.pause();
    };
    video.addEventListener("loadedmetadata", toStart);
    video.addEventListener("timeupdate", onTime);
    video.addEventListener("ended", onEnded);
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
      video.removeEventListener("loadedmetadata", toStart);
      video.removeEventListener("timeupdate", onTime);
      video.removeEventListener("ended", onEnded);
    };
  }, [active, start, end, still]);
  return <video ref={ref} src={src} poster={poster} width={width} height={height} muted playsInline preload="none" aria-label={label} className={cn("block h-auto w-full", className)} />;
}

export type Film = {
  src: string;
  poster: string;
  w: number;
  h: number;
  start?: number;
  end?: number;
  label: string;
};

export const FILMS = {
  linux: {
    src: "/film/linux-chat-hd.mp4",
    poster: "/images/redesign/r4/linux-chat-poster.webp",
    w: 1600,
    h: 1000,
    start: 1.1,
    label: "Real DAEX chat beside a cloud Linux desktop: the agent opens checkout in the browser, pays with the test card, and places the order",
  },
  xcode: {
    src: "/film/xcode-chat-hd.mp4",
    poster: "/images/redesign/r4/xcode-chat-poster.webp",
    w: 1600,
    h: 1000,
    start: 0.2,
    label: "Real DAEX chat beside a cloud Mac: the agent opens the project in Xcode, clicks Run, and launches the app on the iPhone 18 Pro simulator",
  },
  mac: {
    src: "/film/cloud-mac-live.mp4",
    poster: "/film/cloud-mac-live.webp",
    w: 1440,
    h: 900,
    start: 0,
    label: "Crisp 30fps cloud build finishing with BUILD SUCCEEDED and launching the app on the iPhone 18 Pro simulator",
  },
  tools: {
    src: "/film/testing-tools.mp4",
    poster: "/film/testing-tools.webp",
    w: 1600,
    h: 1000,
    start: 0,
    label: "Real DAEX chat beside the built-in Tools pane: simulators, browser, terminal, PR checks, Git and Files",
  },
  duo: {
    src: "/film/devices-iphone.mp4",
    poster: "/images/redesign/art/devices-poster.webp",
    w: 1440,
    h: 864,
    start: 0.5,
    end: 9.8,
    label: "Real DAEX chat driving a folding iPhone Duo simulator in DAEX Cloud: opens the library, checks recipes, and tests each fold",
  },
} satisfies Record<string, Film>;

/** Plays a full, natural, uncropped DAEX recording inside a clean dark frame. */
export function FilmStage({ film, active = true, className }: { film: Film; active?: boolean; tall?: boolean; phoneChat?: boolean; className?: string }) {
  const aspect = film.w / film.h;
  return (
    <div
      className={cn(
        "relative mx-auto w-full overflow-hidden rounded-[clamp(12px,1.4vw,20px)] bg-[#0b0919] shadow-[inset_0_1px_0_rgba(255,255,255,0.12),0_0_0_1px_rgba(184,158,255,0.22),0_50px_100px_-40px_rgba(4,2,14,0.95)] md:w-[min(100%,var(--film-w))]",
        className,
      )}
      style={{ ["--film-w" as string]: `calc(100cqh * ${aspect.toFixed(4)})` } as CSSProperties}
    >
      <Clip src={film.src} poster={film.poster} width={film.w} height={film.h} start={film.start} end={film.end} active={active} label={film.label} />
    </div>
  );
}

/** Clean natural framing for a real still capture — zero fake coded chat sidebar. */
export function ScreenStage({ w, h, children, className }: { w: number; h: number; children: ReactNode; className?: string }) {
  const aspect = w / h;
  return (
    <div
      className={cn(
        "relative mx-auto w-full overflow-hidden rounded-[clamp(12px,1.4vw,20px)] bg-[#0b0919] shadow-[inset_0_1px_0_rgba(255,255,255,0.12),0_0_0_1px_rgba(184,158,255,0.22),0_50px_100px_-40px_rgba(4,2,14,0.95)] md:w-[min(100%,var(--film-w))]",
        className,
      )}
      style={{ ["--film-w" as string]: `calc(100cqh * ${aspect.toFixed(4)})` } as CSSProperties}
    >
      {children}
    </div>
  );
}
