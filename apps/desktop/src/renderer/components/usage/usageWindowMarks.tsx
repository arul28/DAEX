/**
 * The two marks a quota window wears, so a stack of bars is readable at a
 * glance: the window's length (a clock for 5-hour, a calendar for weekly or
 * monthly) and, when the provider splits one type into named buckets, the
 * model family that bucket meters (Gemini, Claude, OpenAI).
 *
 * The label is the provider's own text (`Weekly · Gemini`); these read it,
 * they never rewrite it. Pure presentation, no data.
 */
import { CalendarBlank, CalendarDots, Clock } from "@phosphor-icons/react";
import { ProviderLogo } from "../shared/ProviderLogos";
import { cn } from "../ui/cn";

/** The fields that decide a window's marks; satisfied by `UsageWindow` and a card label. */
export type UsageWindowMarkInput = {
  windowType?: string | null;
  label?: string | null;
};

export type UsageWindowKind = "short" | "week" | "month";

export function usageWindowKind(window: UsageWindowMarkInput): UsageWindowKind {
  const type = (window.windowType ?? "").toLowerCase();
  if (type === "monthly") return "month";
  if (type === "weekly" || type.startsWith("weekly_")) return "week";
  if (type === "five_hour") return "short";
  const label = (window.label ?? "").toLowerCase();
  if (label.startsWith("monthly")) return "month";
  if (label.startsWith("weekly")) return "week";
  return "short";
}

/** "5h" / "1h" / "wk" / "mo" — the kind on a compact tile strip. */
export function usageWindowShortKind(window: UsageWindowMarkInput): string {
  const kind = usageWindowKind(window);
  if (kind === "week") return "wk";
  if (kind === "month") return "mo";
  const base = (window.label ?? "").trim().split(" · ")[0]?.toLowerCase() ?? "";
  if (base && base !== "5-hour") {
    if (base.endsWith("-hour")) return `${base.slice(0, -"-hour".length)}h`;
    if (base.endsWith("-min")) return `${base.slice(0, -"-min".length)}m`;
  }
  return "5h";
}

/**
 * The model family a split bucket names, for its mark. A plain window
 * (`Weekly`) belongs to the provider already shown in the header, so it gets
 * no second mark.
 */
export function usageWindowFamily(window: UsageWindowMarkInput): "gemini" | "claude" | "openai" | null {
  const label = (window.label ?? "").toLowerCase();
  if (!label) return null;
  if (label.includes("gemini")) return "gemini";
  if (label.includes("claude")) return "claude";
  if (label.includes("gpt") || label.includes("openai")) return "openai";
  return null;
}

/** "Gemini" / "Claude" / "GPT" — the family's short name for a compact strip. */
export function usageWindowFamilyName(window: UsageWindowMarkInput): string | null {
  const family = usageWindowFamily(window);
  if (family === "gemini") return "Gemini";
  if (family === "claude") return "Claude";
  if (family === "openai") return "GPT";
  return null;
}

export function UsageWindowKindIcon({
  window,
  size = 11,
  className,
}: {
  window: UsageWindowMarkInput;
  size?: number;
  className?: string;
}) {
  const kind = usageWindowKind(window);
  if (kind === "month") return <CalendarDots size={size} className={className} aria-hidden />;
  if (kind === "week") return <CalendarBlank size={size} className={className} aria-hidden />;
  return <Clock size={size} className={className} aria-hidden />;
}

/** The kind mark plus the family mark, in that order. */
export function UsageWindowMarks({
  window,
  size = 12,
  className,
}: {
  window: UsageWindowMarkInput;
  size?: number;
  className?: string;
}) {
  const family = usageWindowFamily(window);
  return (
    <span className={cn("usage-window-marks", className)} aria-hidden>
      <UsageWindowKindIcon window={window} size={size} className="usage-window-kind" />
      {family ? <ProviderLogo family={family} size={size} className="usage-window-family" /> : null}
    </span>
  );
}
