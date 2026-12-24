import { Smartphone } from "lucide-react";
import { cn } from "../../lib/cn";
import type { Machine } from "../../lib/pricingView";
import { AppleMark, LinuxMark } from "../home/marks";

/** Linux deepens with its size, so the rate rows read as a ladder. */
const LINUX_TINT: Record<string, string> = {
  small: "bg-white text-[color:var(--dx-violet-ink)] ring-1 ring-[color:var(--dx-violet)]/25 shadow-[0_1px_2px_rgba(20,17,31,0.06)]",
  medium: "bg-[#d6c9ff] text-[color:var(--dx-violet-ink)]",
  large: "bg-[color:var(--dx-violet)] text-white",
  xlarge: "bg-[linear-gradient(160deg,#7c5cff,#c2449f)] text-white",
};

/** A cloud machine's mark on `/pricing`: Linux, the Mac, the iPhone. */
export function MachineMark({ kind, size, className }: { kind: Machine["kind"]; size?: string; className?: string }) {
  const tile = cn("grid h-9 w-9 shrink-0 place-items-center rounded-[11px]", className);
  if (kind === "mac")
    return (
      <span className={cn(tile, "bg-[color:var(--dx-ink)] text-white")}>
        <AppleMark className="h-4 w-4 -translate-y-px" />
      </span>
    );
  if (kind === "iphone")
    return (
      <span className={cn(tile, "bg-[linear-gradient(160deg,#5fd3ff,#1668f2)] text-white")}>
        <Smartphone className="h-4 w-4" />
      </span>
    );
  return (
    <span className={cn(tile, LINUX_TINT[size ?? "small"] ?? LINUX_TINT.small)}>
      <LinuxMark className="h-[17px] w-[17px]" />
    </span>
  );
}
