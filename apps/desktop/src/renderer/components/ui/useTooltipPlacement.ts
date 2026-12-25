import { useLayoutEffect, useState, type RefObject } from "react";
import { fixedFrameOf, fixedRect, fixedViewport } from "../../lib/webZoom";
import { computeTooltipPosition, type TooltipPlacement, type TooltipSide } from "./tooltipPosition";

/**
 * Measures an open tooltip and its trigger, and returns where the tooltip goes.
 *
 * Placement only. When a tooltip shows and what dismisses it differ on purpose
 * between its callers, so each owns that.
 * Null until measured: draw the tooltip hidden, so it never paints in the corner.
 */
export function useTooltipPlacement({
  open,
  triggerRef,
  tooltipRef,
  side,
  gap,
  pad,
  remeasureKey,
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
    const place = () => {
      const trigger = triggerRef.current;
      const tooltip = tooltipRef.current;
      if (!open || !trigger || !tooltip) {
        setPlacement(null);
        return;
      }
      // Measured rects are screen px; convert the trigger, tooltip and window into
      // the frame the tooltip is written in (the body, or a transformed dialog).
      const frame = fixedFrameOf(tooltip.parentElement);
      const tooltipBox = fixedRect(frame, tooltip.getBoundingClientRect());
      const next = computeTooltipPosition({
        preferredSide: side,
        trigger: fixedRect(frame, trigger.getBoundingClientRect()),
        tooltip: { width: tooltipBox.width, height: tooltipBox.height },
        viewport: fixedViewport(frame),
        gap,
        pad,
      });
      setPlacement((prev) => (
        prev && prev.x === next.x && prev.y === next.y && prev.side === next.side ? prev : next
      ));
    };
    place();
    if (!open) return;
    // A dialog is the tooltip's frame only while its open animation transforms it.
    // When that ends, the same x/y mean another point on screen: measure again.
    const onMotionEnd = (event: Event) => {
      const tooltip = tooltipRef.current;
      if (event.target instanceof Node && event.target !== tooltip && event.target.contains(tooltip)) place();
    };
    document.addEventListener("animationend", onMotionEnd);
    document.addEventListener("transitionend", onMotionEnd);
    return () => {
      document.removeEventListener("animationend", onMotionEnd);
      document.removeEventListener("transitionend", onMotionEnd);
    };
  }, [open, side, gap, pad, remeasureKey, triggerRef, tooltipRef]);

  return placement;
}
