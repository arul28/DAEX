import { memo } from "react";
import { Gift } from "@phosphor-icons/react";
import type { AdeFreeModelCost } from "../../../../shared/adeFreeModels";
import { FREE_MODEL_BADGE_LABELS, type FreeModelBadge as FreeModelBadgeKind } from "../../../../shared/freeModels";
import { cn } from "../../ui/cn";
import { ADE_FREE_USAGE_RATE_LABELS, ADE_FREE_USAGE_RATE_TOOLTIPS } from "./modelFacts";

/**
 * The tag on a free model's row: "Free" (sky, with the gift mark the Free
 * page uses) or "Ad-supported" (quiet outline). iOS draws the same two.
 * The name comes first: a row narrower than 480 px shows "Ads", so the tag
 * never cuts the model's name to a few letters.
 */
export const FreeModelBadge = memo(function FreeModelBadge({ badge }: { badge: FreeModelBadgeKind }) {
  const label = FREE_MODEL_BADGE_LABELS[badge];
  return (
    <span
      data-free-model-badge={badge}
      title={badge === "free" ? "Free to use, no account or key" : "Free, paid for by ads"}
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-px text-[9px] font-medium leading-none",
        badge === "free"
          ? "bg-sky-400/[0.13] text-sky-300/90 [[data-theme=light]_&]:bg-sky-500/[0.12] [[data-theme=light]_&]:text-sky-700"
          : "border border-fg/[0.10] font-medium text-muted-fg/80",
      )}
    >
      {badge === "free" ? <Gift size={8} weight="fill" className="shrink-0" aria-hidden /> : null}
      {badge === "ad-supported" ? (
        <>
          <span aria-hidden className="@[480px]/row:hidden">Ads</span>
          <span className="sr-only @[480px]/row:not-sr-only">{label}</span>
        </>
      ) : label}
    </span>
  );
});

export const NO_BAR_TOOLTIP =
  "Paid for by ads · Unlimited under normal daily use; heavy overflow draws from your daily free limit";

/** Crisp emerald badge for DAEX Free Models that stay unlimited under normal daily use. */
export const NoBarFreeModelBadge = memo(function NoBarFreeModelBadge() {
  return (
    <span
      data-free-model-nobar="true"
      title={NO_BAR_TOOLTIP}
      className={cn(
        "inline-flex shrink-0 items-center whitespace-nowrap rounded-full border px-1.5 py-px text-[9px] font-semibold leading-none tracking-[0.01em]",
        "border-emerald-400/30 bg-emerald-500/[0.14] text-emerald-300",
        "[[data-theme=light]_&]:border-emerald-600/30 [[data-theme=light]_&]:bg-emerald-500/[0.12] [[data-theme=light]_&]:text-emerald-800",
      )}
    >
      Unlimited
    </span>
  );
});

const USAGE_GAUGE_SPEC: Record<AdeFreeModelCost, { filled: 1 | 2 | 3; fillClass: string }> = {
  very_low: {
    filled: 1,
    fillClass: "bg-emerald-400/90 [[data-theme=light]_&]:bg-emerald-600/85",
  },
  low: {
    filled: 1,
    fillClass: "bg-emerald-400/90 [[data-theme=light]_&]:bg-emerald-600/85",
  },
  medium: {
    filled: 2,
    fillClass: "bg-amber-400/90 [[data-theme=light]_&]:bg-amber-600/90",
  },
  high: {
    filled: 3,
    fillClass: "bg-orange-400/95 [[data-theme=light]_&]:bg-orange-600/90",
  },
};

const USAGE_GAUGE_EMPTY_CLASS = "bg-fg/[0.16] [[data-theme=light]_&]:bg-fg/[0.18]";

/** Crisp mini 3-bar usage gauge + plain label for metered DAEX Free Models. */
export const FreeModelUsageGauge = memo(function FreeModelUsageGauge({
  cost,
  className,
}: {
  cost: AdeFreeModelCost;
  className?: string;
}) {
  const { filled, fillClass } = USAGE_GAUGE_SPEC[cost];
  return (
    <span
      title={ADE_FREE_USAGE_RATE_TOOLTIPS[cost]}
      data-ade-free-usage-rate={cost}
      className={cn("inline-flex items-center gap-1 text-fg/75 [[data-theme=light]_&]:text-fg/80", className)}
    >
      <span className="inline-flex h-[9px] items-end gap-[1.5px]" aria-hidden>
        <span className={cn("h-[5px] w-[2.5px] rounded-[0.75px]", filled >= 1 ? fillClass : USAGE_GAUGE_EMPTY_CLASS)} />
        <span className={cn("h-[7px] w-[2.5px] rounded-[0.75px]", filled >= 2 ? fillClass : USAGE_GAUGE_EMPTY_CLASS)} />
        <span className={cn("h-[9px] w-[2.5px] rounded-[0.75px]", filled >= 3 ? fillClass : USAGE_GAUGE_EMPTY_CLASS)} />
      </span>
      <span>{ADE_FREE_USAGE_RATE_LABELS[cost]}</span>
    </span>
  );
});

/** Sleek pill badge for paid-plan DAEX Free Models shown in the "Included with Plus" sub-section. */
export const PlusPlanBadge = memo(function PlusPlanBadge() {
  return (
    <span
      data-free-model-plus="true"
      className={cn(
        "inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[9.5px] font-semibold leading-none tracking-[0.01em]",
        "border-violet-400/35 bg-violet-500/[0.14] text-violet-200",
        "[[data-theme=light]_&]:border-violet-500/30 [[data-theme=light]_&]:bg-violet-500/[0.10] [[data-theme=light]_&]:text-violet-700",
      )}
    >
      Plus
    </span>
  );
});
