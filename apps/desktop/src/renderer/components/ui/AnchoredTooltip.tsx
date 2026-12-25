import { useEffect, useRef, type CSSProperties, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { usePortalContainer } from "./portalContainer";
import type { TooltipSide } from "./tooltipPosition";
import { useTooltipPlacement } from "./useTooltipPlacement";
import { ViewportOverlayHost } from "./ViewportOverlayHost";

/**
 * A read-only card placed next to a trigger the caller owns: a commit preview
 * on a history row, a help hint, a chart's day readout.
 *
 * For tooltips whose content or trigger is too custom for `SmartTooltip` or
 * `PaneTooltip`; it uses the same placement (`computeTooltipPosition`: flip,
 * then shift, never over the trigger). Rendered on the viewport tooltip layer
 * (or inside the open dialog), so no clipping parent can cut it off. It stays
 * hidden until placed, so it never paints in the corner first.
 *
 * The caller owns `open`. `onDismiss` runs on a scroll or resize while open:
 * the card would otherwise stay put while its trigger moves away. Pass anything
 * that changes the card's size as `remeasureKey`.
 */
export function AnchoredTooltip({
  open,
  triggerRef,
  side = "top",
  remeasureKey = null,
  onDismiss,
  id,
  className,
  style,
  testId,
  children,
}: {
  open: boolean;
  triggerRef: RefObject<HTMLElement | null>;
  side?: TooltipSide;
  remeasureKey?: unknown;
  onDismiss: () => void;
  id?: string;
  className?: string;
  style?: CSSProperties;
  testId?: string;
  children: ReactNode;
}) {
  const portalContainer = usePortalContainer();
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const placement = useTooltipPlacement({ open, triggerRef, tooltipRef, side, remeasureKey });
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  useEffect(() => {
    if (!open) return;
    const dismiss = () => onDismissRef.current();
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    return () => {
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
    };
  }, [open]);

  if (!open || typeof document === "undefined") return null;
  return createPortal(
    <ViewportOverlayHost layer="tooltip">
      <div
        ref={tooltipRef}
        id={id}
        role="tooltip"
        data-testid={testId}
        className={className}
        style={{
          ...style,
          // Relative to the host: the window, or the transformed dialog around it.
          position: "absolute",
          left: placement?.x ?? 0,
          top: placement?.y ?? 0,
          visibility: placement ? "visible" : "hidden",
        }}
      >
        {children}
      </div>
    </ViewportOverlayHost>,
    portalContainer ?? document.body,
  );
}
