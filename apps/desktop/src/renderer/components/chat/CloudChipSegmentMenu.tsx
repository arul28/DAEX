// Compact upward popover above a `@DAEX Cloud` chip's OS or Size segment.
// Mirrors `ModelChipSegmentMenu`: the composer owns keyboard navigation while
// keeping focus in the editor; this draws the choices and handles clicks.

import { useMemo } from "react";
import { BRAND } from "../../../shared/brand";
import { toneText } from "../lanes/laneDesignTokens";
import { AnchoredMenu } from "../ui/AnchoredMenu";
import { cn } from "../ui/cn";
import { Z_LAYERS } from "../ui/zLayers";
import { POPOVER_SURFACE_CLASS } from "../ui/paneMenuTokens";
import type { CloudChipOption, CloudChipSegment } from "./composerCloudChip";

const CLOUD_ACCENT_RGB = "56, 189, 248";

export function CloudChipSegmentMenu({
  anchor,
  segment,
  options,
  activeIndex,
  onPick,
  onClose,
}: {
  anchor: HTMLElement;
  segment: CloudChipSegment;
  options: CloudChipOption[];
  activeIndex: number;
  onPick: (index: number) => void;
  onClose: () => void;
}) {
  const anchorRef = useMemo(() => ({ current: anchor }), [anchor]);
  if (!options.length) return null;
  const index = Math.min(Math.max(0, activeIndex), options.length - 1);
  const active = options[index]!;
  const heading = segment === "os" ? "OS" : segment === "kind" ? "Computer type" : "Size";

  return (
    <AnchoredMenu
      open
      anchorRef={anchorRef}
      onClose={onClose}
      placement="top-start"
      offset={6}
      zIndex={Z_LAYERS.popover}
      remeasureKey={`${segment}:${options.length}`}
      role="listbox"
      aria-label={`${BRAND.CLOUD_NAME} ${heading}`}
      className={cn(
        "overflow-hidden rounded-xl p-1.5",
        POPOVER_SURFACE_CLASS,
        "w-[344px] max-w-[calc(100vw-24px)]",
      )}
      onMouseDown={(event) => event.preventDefault()}
    >
      <div className="flex items-center gap-1.5 px-1 pb-1.5 pt-0.5 font-sans text-[10px] leading-none text-muted-fg/65">
        <span>{heading}</span>
        <span className="truncate font-semibold" style={{ color: toneText(`rgb(${CLOUD_ACCENT_RGB})`) }}>
          {active.label}
        </span>
        <span className="ml-auto shrink-0 text-muted-fg/45">Tab · Esc</span>
      </div>
      <div className="max-h-[min(50vh,380px)] overflow-y-auto rounded-lg bg-fg/[0.04] p-[2px] ring-1 ring-inset ring-border/60">
        {options.map((option, optionIndex) => {
          const lit = optionIndex === index;
          const disabled = option.disabled === true;
          return (
            <div
              key={option.value}
              role="option"
              aria-selected={lit}
              aria-disabled={disabled || undefined}
              data-active={lit}
              className={cn(
                "flex flex-col justify-center rounded-md px-2 py-1.5 font-sans transition-colors duration-100",
                disabled
                  ? "cursor-not-allowed text-muted-fg/45"
                  : lit
                    ? "cursor-pointer bg-sky-500/20 text-fg"
                    : "cursor-pointer text-fg/75 hover:bg-fg/[0.06] hover:text-fg",
              )}
              onClick={() => {
                if (!disabled) onPick(optionIndex);
              }}
            >
              <span className="truncate text-[11px] font-medium leading-tight">{option.label}</span>
              {option.detail ? (
                <span className="text-[10px] leading-snug text-muted-fg/75">{option.detail}</span>
              ) : null}
            </div>
          );
        })}
      </div>
    </AnchoredMenu>
  );
}
