import React, { useLayoutEffect, useRef, useState } from "react";
import { revealTransition } from "../../../lib/motion";
import { ProjectSidebarToggle } from "./ProjectSidebarToggle";

const SLIDE: KeyframeAnimationOptions = {
  duration: revealTransition.duration * 1000,
  easing: `cubic-bezier(${revealTransition.ease.join(", ")})`,
};

/** On the logo, and on every bar item after it up to the project tabs: they slide with the toggle. */
export const SIDEBAR_TOGGLE_SLIDES = { "data-sidebar-toggle-slides": "" } as const;

function slideOffset(element: Element): number {
  const transform = getComputedStyle(element).transform;
  return transform && transform !== "none" ? new DOMMatrixReadOnly(transform).m41 : 0;
}

/** Motion follows a press. The project a launch or a link opens is simply there. */
function mayAnimate(): boolean {
  return document.documentElement.dataset.motion !== "reduced"
    && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches !== true
    && navigator.userActivation?.hasBeenActive === true
    && typeof Element.prototype.animate === "function";
}

/**
 * The sidebar toggle's place before the logo. Opening a project fades it in
 * while the logo and tabs slide over; leaving runs it back. The bar is laid
 * out once and only transforms move, so the tabs never resize on the way.
 */
export function SidebarToggleSlot({ visible, shortcut, locked }: {
  visible: boolean;
  shortcut: string | null;
  locked: boolean;
}) {
  const slotRef = useRef<HTMLDivElement | null>(null);
  const wasVisible = useRef(visible);
  /** Stays in the bar until its fade out ends. */
  const [mounted, setMounted] = useState(visible);

  useLayoutEffect(() => {
    if (wasVisible.current === visible) return;
    wasVisible.current = visible;
    const slot = slotRef.current;
    // React 18 has no `inert` prop.
    if (slot) slot.inert = !visible;
    if (!slot?.parentElement || !mayAnimate()) {
      for (const running of slot?.getAnimations?.() ?? []) if (running.id === "sidebar-toggle") running.cancel();
      setMounted(visible);
      return;
    }
    setMounted(true);
    const bar = slot.parentElement;
    const width = slot.offsetWidth + (Number.parseFloat(getComputedStyle(bar).columnGap) || 0);
    for (const item of bar.querySelectorAll(":scope > [data-sidebar-toggle-slides]")) {
      // From where it is drawn now, so a quick change of mind turns around in place.
      const from = slideOffset(item) + (visible ? -width : width);
      for (const running of item.getAnimations()) if (running.id === "sidebar-toggle") running.cancel();
      item.animate([{ transform: `translateX(${from}px)` }, { transform: "translateX(0)" }], { ...SLIDE, id: "sidebar-toggle" });
    }
    const opacity = Number(getComputedStyle(slot).opacity);
    const fading = slot.getAnimations().some((running) => running.id === "sidebar-toggle");
    for (const running of slot.getAnimations()) if (running.id === "sidebar-toggle") running.cancel();
    const fade = slot.animate(
      [{ opacity: fading ? opacity : visible ? 0 : 1 }, { opacity: visible ? 1 : 0 }],
      { ...SLIDE, id: "sidebar-toggle", fill: visible ? "none" : "forwards" },
    );
    if (!visible) fade.onfinish = () => setMounted(false);
  }, [visible]);

  if (!visible && !mounted) return null;
  return (
    <div
      ref={slotRef}
      className="inline-flex shrink-0"
      // Out of the row while it fades, so the bar is laid out without it at once.
      style={visible ? undefined : { position: "absolute", left: "var(--shell-header-inset-start, var(--shell-header-padding-start))" }}
    >
      <ProjectSidebarToggle shortcut={shortcut} locked={locked} />
    </div>
  );
}
