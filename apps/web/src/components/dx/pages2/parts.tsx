import { useEffect, useState, type ReactNode, type RefObject } from "react";
import { cn } from "../../../lib/cn";
import { afterScrollRead, useScrollFrame } from "../../../lib/scrollFrame";

/**
 * Small parts the /cloud, /ios-apps, /scouts and /prs pages share. The scroll
 * kit (`app/pages/product/kit.tsx`) holds the big moments; these are the
 * bits around them.
 */

export { useScrollFrame } from "../../../lib/scrollFrame";

/** Whether a stage pins: wide enough and motion allowed. False in the prerendered page. */
export function usePin(minWidth = 768) {
  const [pin, setPin] = useState(false);
  useEffect(() => {
    const wide = window.matchMedia(`(min-width: ${minWidth}px) and (prefers-reduced-motion: no-preference)`);
    const sync = () => setPin(wide.matches);
    sync();
    wide.addEventListener("change", sync);
    return () => wide.removeEventListener("change", sync);
  }, [minWidth]);
  return pin;
}

/**
 * Writes how far `ref` has come on screen to `name`: 0 as its top enters at
 * the bottom, 1 once its top reaches `until` of the window's height.
 */
export function useArrive<T extends HTMLElement>(ref: RefObject<T>, name = "--r", until = 0.35) {
  useScrollFrame(() => {
    const node = ref.current;
    if (!node) return;
    const r = node.getBoundingClientRect();
    const vh = window.innerHeight;
    if (r.top > vh * 1.1 || r.bottom < -vh * 0.1) return;
    const p = Math.min(1, Math.max(0, (vh - r.top) / (vh * (1 - until))));
    afterScrollRead(() => node.style.setProperty(name, p.toFixed(3)));
  });
}

/** A real capture with its half-size copy (every capture under /images/redesign/cap has one). */
export function Capture({ src, w, h, alt, sizes, eager, className }: { src: string; w: number; h: number; alt: string; sizes: string; eager?: boolean; className?: string }) {
  const one = src.replace(/\.webp$/, "-1x.webp");
  return (
    <img
      src={src}
      srcSet={`${one} ${Math.round(w / 2)}w, ${src} ${w}w`}
      sizes={sizes}
      width={w}
      height={h}
      loading={eager ? "eager" : "lazy"}
      decoding="async"
      alt={alt}
      className={cn("block h-auto w-full", className)}
    />
  );
}

/** A glass note floating over media, in the app's own style: an icon, a bold start and the rest. */
export function Note({ icon, title, line, className }: { icon: ReactNode; title: ReactNode; line?: ReactNode; className?: string }) {
  return (
    <div className={cn("flex items-center gap-3 rounded-[16px] bg-[#1b1630]/80 py-2.5 pl-2.5 pr-4 text-white shadow-[0_24px_50px_-20px_rgba(4,2,14,0.9)] ring-1 ring-white/[0.12] backdrop-blur-xl", className)}>
      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[11px] bg-white/[0.08]">{icon}</span>
      <span className="min-w-0 leading-tight">
        <span className="block whitespace-nowrap text-[14px] font-semibold">{title}</span>
        {line && <span className="mt-0.5 block whitespace-nowrap text-[13px] text-white/70">{line}</span>}
      </span>
    </div>
  );
}
