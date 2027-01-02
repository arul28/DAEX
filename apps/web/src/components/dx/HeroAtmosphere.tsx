import { useEffect, useRef } from "react";
import { useReducedMotion } from "../../lib/scrollFrame";

/**
 * The painted twilight dusk sky with subtle half-res WebGL atmospheric drift
 * and twinkling stars. Pauses off-screen via IntersectionObserver and falls
 * back cleanly to the static painted twilight under prefers-reduced-motion.
 */
export function HeroAtmosphere({ className }: { className?: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const still = useReducedMotion();
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || still) return;
    let stop: (() => void) | undefined;
    let dead = false;
    const size = () => {
      canvas.width = Math.max(320, Math.round(canvas.clientWidth * 0.5));
      canvas.height = Math.max(200, Math.round(canvas.clientHeight * 0.5));
    };
    size();
    const ro = new ResizeObserver(size);
    ro.observe(canvas);
    void import("../../lib/atmosphere")
      .then(({ illuminate }) => {
        if (dead || !canvas) return;
        stop = illuminate(canvas);
      })
      .catch(() => undefined);
    return () => {
      dead = true;
      ro.disconnect();
      stop?.();
    };
  }, [still]);

  return (
    <div aria-hidden className={`pointer-events-none absolute inset-0 overflow-hidden bg-[#07061a] ${className ?? ""}`}>
      {/* Phones show only the middle of the sky, so they load only that. First in line: it is the page's largest picture. */}
      <picture>
        <source media="(max-width: 640px)" srcSet="/images/redesign/art/sky-phone.webp" width={1000} height={1267} />
        <img
          src="/images/redesign/art/sky.webp"
          alt=""
          width={2240}
          height={1267}
          decoding="async"
          // React 18 passes only the lowercase attribute through.
          {...{ fetchpriority: "high" }}
          className="absolute inset-0 h-full w-full object-cover object-center opacity-95"
        />
      </picture>
      <canvas ref={canvasRef} className="absolute inset-0 h-full w-full mix-blend-screen opacity-80" />
      <div className="dx-stars absolute inset-x-0 top-0 h-[58%]" />
      <div className="absolute inset-0 bg-[radial-gradient(ellipse_62%_32%_at_50%_62%,rgba(255,146,112,0.22),transparent_72%),linear-gradient(180deg,rgba(7,6,26,0.52)_0%,rgba(13,10,36,0.18)_42%,rgba(7,6,26,0.88)_100%)]" />
    </div>
  );
}
