import { useLayoutEffect, useState, type RefObject } from "react";
import { fixedFrameOf, fixedRect, fixedViewport } from "../../lib/webZoom";
import { computeTooltipPosition, type TooltipPlacement, type TooltipSide } from "./tooltipPosition";

/**
 * Measures an open tooltip and its trigger, and returns where the tooltip goes.
 *
 * Placement only. When a tooltip shows and what dismisses it differ on purpose
 * between `AnchoredTooltip`, `PaneTooltip` and `SmartTooltip`, so each owns that.
 * Null until measured: draw the tooltip hidden, so it never paints in the corner.
 */
export function useTooltipPlacement({
  open,
  triggerRef,
  tooltipRef,
  side,
  gap,
  pad,
  remeasureKey = null,
}: {
  open: boolean;
  triggerRef: RefObject<HTMLElement | null>;
  tooltipRef: RefObject<HTMLElement | null>;
  side: TooltipSide;
  gap?: number;
  pad?: number;
  remeasureKey?: unknown;
}): TooltipPlacement | null {
  const [placement, setPlacement] = useState<TooltipPlacement | null>(null);

  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const tooltip = tooltipRef.current;
    if (!open || !trigger || !tooltip) {
      setPlacement(null);
      return;
    }
    // Measured rects are screen px; convert the trigger, tooltip and window into
    // the frame the tooltip is written in (the body, or a transformed dialog).
    const frame = fixedFrameOf(tooltip.parentElement);
    const triggerBox = fixedRect(frame, trigger.getBoundingClientRect());
    const tooltipBox = fixedRect(frame, tooltip.getBoundingClientRect());
    const viewport = fixedViewport(frame);
    const next = computeTooltipPosition({
      preferredSide: side,
      trigger: {
        top: triggerBox.top,
        left: triggerBox.left,
        right: triggerBox.right,
        bottom: triggerBox.bottom,
        width: triggerBox.width,
        height: triggerBox.height,
      },
      tooltip: { width: tooltipBox.width, height: tooltipBox.height },
      viewport: { width: viewport.width, height: viewport.height },
      gap,
      pad,
    });
    setPlacement((prev) => (
      prev && prev.x === next.x && prev.y === next.y && prev.side === next.side ? prev : next
    ));
  }, [open, side, gap, pad, remeasureKey, triggerRef, tooltipRef]);

  return placement;
}
