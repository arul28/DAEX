import type { CSSProperties, ReactNode } from "react";
import { cn } from "../../lib/cn";

/** Stagger by distance through the viewport, with no timers or hidden state. */
export function Reveal({ children, className, delay = 0, style, from }: {
  children: ReactNode;
  className?: string;
  delay?: number;
  style?: CSSProperties;
  from?: "left" | "right";
}) {
  return (
    <div
      className={cn("dx-glide", className)}
      data-from={from}
      style={{ ["--lag" as string]: `${Math.min(9, delay / 36)}%`, ...style }}
    >
      {children}
    </div>
  );
}
