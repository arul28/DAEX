import React, { useLayoutEffect, useRef } from "react";
import { cn } from "../ui/cn";

/**
 * One comment card in the margin, at its text's height. It measures itself and
 * reports its height, so the layer can push the cards below it down.
 */
export function MarginCard({
  top,
  active,
  onHeight,
  onHover,
  children,
}: {
  top: number;
  active: boolean;
  onHeight: (height: number) => void;
  onHover: (over: boolean) => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const onHeightRef = useRef(onHeight);
  onHeightRef.current = onHeight;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const report = (height: number) => {
      if (height > 0) onHeightRef.current(Math.round(height));
    };
    report(el.offsetHeight);
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry) report(entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return (
    <div
      ref={ref}
      data-thread-comment-ignore=""
      data-testid="thread-comment-card"
      className={cn(
        "pointer-events-auto absolute left-5 right-0 top-0 rounded-lg border bg-(color:--work-popover-bg) shadow-[0_8px_24px_rgba(0,0,0,0.35)] transition-[border-color,transform] duration-150 will-change-transform",
        active
          ? "border-[color:color-mix(in_srgb,var(--chat-accent)_55%,transparent)]"
          : "border-fg/[0.07] hover:border-fg/[0.14]",
      )}
      style={{ transform: `translate3d(0, ${top}px, 0)` }}
      onMouseEnter={() => onHover(true)}
      onMouseLeave={() => onHover(false)}
    >
      {children}
    </div>
  );
}
