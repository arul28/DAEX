import React, { useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { revealTransition } from "../../../lib/motion";
import { ProjectSidebarToggle } from "./ProjectSidebarToggle";

const SLIDE: KeyframeAnimationOptions = {
  duration: revealTransition.duration * 1000,
  easing: `cubic-bezier(${revealTransition.ease.join(", ")})`,
  id: "sidebar-toggle",
  // Held at its end until the bar is laid out there (`settle`).
  fill: "both",
};

/** On the logo, and on every bar item after it up to the project tabs: they slide with the toggle. */
export const SIDEBAR_TOGGLE_SLIDES = { "data-sidebar-toggle-slides": "" } as const;

/** Motion follows a press. The project a launch or a link opens is simply there. */
function mayAnimate(): boolean {
  return document.documentElement.dataset.motion !== "reduced"
    && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches !== true
    && navigator.userActivation?.hasBeenActive === true
    && typeof Element.prototype.animate === "function";
}

/**
 * Starts the slide between the bar without the toggle and the bar with it.
 * Each item moves by what the toggle really moves it: on a full bar the tabs'
 * right end and the buttons after them stay put, clear of the controls there.
 * Everything is read first, then everything starts; `slot` ends out of the row.
 */
function startSlide({ slot, bar, strip, entering, settleStrip, running }: {
  slot: HTMLElement;
  bar: HTMLElement;
  strip: HTMLElement | null;
  entering: boolean;
  settleStrip: () => void;
  running: readonly Animation[];
}): Animation[] {
  const row = strip?.parentElement;
  const items = [...bar.querySelectorAll(":scope > [data-sidebar-toggle-slides]")]
    .flatMap((item) => (item === row ? [...item.children] : [item]))
    .filter((item) => item !== strip);
  const tabs = strip ? [...strip.children] : [];
  const left = (element: Element) => element.getBoundingClientRect().left;
  const read = () => ({
    items: items.map(left),
    tabs: tabs.map(left),
    stripLeft: strip ? left(strip) : 0,
    stripRight: strip?.getBoundingClientRect().right ?? 0,
  });
  // A quick change of mind goes on from where the bar is drawn now.
  const midway = running.length > 0 ? read() : null;
  const opacity = midway ? getComputedStyle(slot).opacity : entering ? 0 : 1;
  for (const slide of running) slide.cancel();
  const midwayAlone = midway ? read() : null;
  // The bar scrolls the tab in front into view in this same frame, and again
  // once the toggle has its place: both layouts are read scrolled that way.
  slot.style.position = "static";
  settleStrip();
  const beside = read();
  slot.style.position = "absolute";
  settleStrip();
  const alone = read();
  // Rects are on-screen pixels; a transform is in the page's own, which the web zooms.
  const zoom = bar.getBoundingClientRect().width / bar.offsetWidth || 1;

  // The strip goes with its right end, its tabs the rest of the way, and its
  // left end is cut to follow the item before it.
  const shifts = (at: typeof alone, base = alone) => {
    const end = at.stripRight - base.stripRight;
    return {
      end,
      // `items[0]` is the logo, which goes the toggle's whole width.
      cut: Math.max(0, at.items[0]! - base.items[0]! - end),
      items: at.items.map((x, index) => x - base.items[index]!),
      tabs: at.tabs.map((x, index) => x - base.tabs[index]! - end),
    };
  };
  const from = midway && midwayAlone ? shifts(midway, midwayAlone) : shifts(entering ? alone : beside);
  const to = shifts(entering ? beside : alone);
  const slides = [slot.animate([{ opacity }, { opacity: entering ? 1 : 0 }], SLIDE)];
  const slide = (element: Element, start: number, end: number) => {
    if (Math.abs(start) < 0.5 && Math.abs(end) < 0.5) return;
    slides.push(element.animate([start, end].map((x) => ({ transform: `translateX(${x / zoom}px)` })), SLIDE));
  };
  items.forEach((item, index) => slide(item, from.items[index]!, to.items[index]!));
  tabs.forEach((tab, index) => slide(tab, from.tabs[index]!, to.tabs[index]!));
  if (strip) {
    slide(strip, from.end, to.end);
    if (from.cut > 0.5 || to.cut > 0.5) {
      slides.push(strip.animate([from.cut, to.cut].map((x) => ({ clipPath: `inset(0 0 0 ${x / zoom}px)` })), SLIDE));
    }
  }
  return slides;
}

/**
 * The sidebar toggle's place before the logo. Opening a project fades it in
 * while the logo and tabs slide over; leaving runs it back. While they move,
 * the bar stays laid out without the toggle and only transforms change.
 */
export function SidebarToggleSlot({ visible, shortcut, locked, tabStripRef, settleStrip }: {
  visible: boolean;
  shortcut: string | null;
  locked: boolean;
  tabStripRef: React.RefObject<HTMLElement | null>;
  settleStrip: () => void;
}) {
  const slotRef = useRef<HTMLDivElement | null>(null);
  const wasVisible = useRef(visible);
  const slides = useRef<Animation[]>([]);
  const [place, setPlace] = useState<"row" | "sliding" | "none">(visible ? "row" : "none");

  useLayoutEffect(() => {
    if (wasVisible.current === visible) return;
    wasVisible.current = visible;
    const slot = slotRef.current;
    // React 18 has no `inert` prop.
    if (slot) slot.inert = !visible;
    const stop = () => {
      for (const running of slides.current) running.cancel();
      slides.current = [];
    };
    const bar = slot?.parentElement;
    if (!slot || !bar || !mayAnimate()) {
      stop();
      setPlace(visible ? "row" : "none");
      return;
    }
    setPlace("sliding");
    slides.current = startSlide({
      slot, bar, strip: tabStripRef.current, entering: visible, settleStrip, running: slides.current,
    });
    slides.current[0]!.onfinish = () => {
      // The new layout and the end of the slide reach the screen in one frame.
      flushSync(() => setPlace(wasVisible.current ? "row" : "none"));
      stop();
    };
  }, [settleStrip, tabStripRef, visible]);

  // Gone mid-slide: nothing is held out of place, and no finish runs.
  useLayoutEffect(() => () => {
    for (const running of slides.current) {
      running.onfinish = null;
      running.cancel();
    }
    slides.current = [];
  }, []);

  if (!visible && place === "none") return null;
  return (
    <div
      ref={slotRef}
      className="inline-flex shrink-0"
      // Out of the row until the slide ends, so the bar is laid out once on the way.
      style={visible && place === "row" ? undefined : { position: "absolute", left: "var(--shell-header-inset-start, var(--shell-header-padding-start))" }}
    >
      <ProjectSidebarToggle shortcut={shortcut} locked={locked} />
    </div>
  );
}
