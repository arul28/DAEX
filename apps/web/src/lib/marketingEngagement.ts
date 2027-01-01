/**
 * What a visitor does on one page view: the sections they stop at, how long
 * they are active, how far they scroll, and whether they use the live demo.
 *
 * One check a second reads the page. It sends closed-list names and whole
 * numbers only: no text, no addresses and nothing typed. Quotas, the
 * opt-out and the wait for a real person are `MarketingAnalytics`'s.
 */
import {
  ANALYTICS_SECTION_ATTRIBUTE,
  isMarketingLinkScreen,
  isMarketingSection,
  marketingCurrentUrl,
  marketingDemoTab,
  type MarketingScreen,
  type MarketingSection,
} from "./marketingAnalytics";
import { captureMarketingDemo, captureMarketingPageLeft, captureMarketingSection } from "./marketingAnalyticsBrowser";

const TICK_MS = 1_000;
/** With no input for this long, the visitor is counted as away. */
const IDLE_MS = 30_000;
const INPUT_EVENTS = ["pointermove", "pointerdown", "keydown", "wheel", "touchstart", "scroll"] as const;

let lastInputAt = 0;
let demoFrame: Window | null = null;
let demoClicks = 0;

const noteInput = () => {
  lastInputAt = Date.now();
};

/** The live demo is its own same-origin frame: its input never reaches this page. */
export function watchMarketingDemo(frame: Window): () => void {
  const onPress = (event: Event) => {
    if (event.isTrusted) demoClicks += 1;
  };
  try {
    for (const type of INPUT_EVENTS) frame.addEventListener(type, noteInput, { capture: true, passive: true });
    frame.addEventListener("pointerdown", onPress, { capture: true, passive: true });
  } catch {
    return () => {};
  }
  demoFrame = frame;
  return () => {
    if (demoFrame === frame) demoFrame = null;
    try {
      for (const type of INPUT_EVENTS) frame.removeEventListener(type, noteInput, { capture: true });
      frame.removeEventListener("pointerdown", onPress, { capture: true });
    } catch {
      // A frame that navigated away has nothing left to remove.
    }
  };
}

/** The section across the middle of the window. A section inside another one wins. */
function sectionInView(): MarketingSection | null {
  const middle = window.innerHeight / 2;
  let found: MarketingSection | null = null;
  for (const node of document.querySelectorAll(`[${ANALYTICS_SECTION_ATTRIBUTE}]`)) {
    const box = node.getBoundingClientRect();
    const name = node.getAttribute(ANALYTICS_SECTION_ATTRIBUTE);
    if (box.top <= middle && box.bottom >= middle && isMarketingSection(name)) found = name;
  }
  return found;
}

/** Follows one page view until the returned function is called. */
export function trackMarketingPage(screen: MarketingScreen): () => void {
  if (isMarketingLinkScreen(screen)) return () => {};
  const page = marketingCurrentUrl(window.location.href);
  const pageView = Math.random().toString(36).slice(2, 12);
  const seen = new Set<MarketingSection>();
  const demoTabs = new Set<string>();
  const demoClicksBefore = demoClicks;
  let demoClicksChecked = demoClicks;
  let activeSeconds = 0;
  let furthest = 0;
  let scrollPercent = 0;
  let lastSection: MarketingSection | null = null;
  let sent = "";
  noteInput();

  // Measured against the page's latest height: a page still loading is short, and would read as fully scrolled.
  const readScroll = () => {
    const height = document.documentElement.scrollHeight;
    furthest = Math.max(furthest, window.scrollY + window.innerHeight);
    if (height > 0) scrollPercent = Math.min(100, (furthest / height) * 100);
  };

  const tick = () => {
    if (document.visibilityState !== "visible") return;
    readScroll();
    if (Date.now() - lastInputAt < IDLE_MS) activeSeconds += TICK_MS / 1_000;
    // Seen on two checks in a row: stopped at, not flown past.
    const section = sectionInView();
    if (section && section === lastSection && !seen.has(section)) {
      seen.add(section);
      captureMarketingSection(section, screen);
    }
    lastSection = section;
    readDemo();
  };

  /** A tab counts once the visitor has pressed something in the demo. */
  const readDemo = () => {
    if (!demoFrame || demoClicks === demoClicksChecked) return;
    demoClicksChecked = demoClicks;
    try {
      const tab = marketingDemoTab(demoFrame.location.hash);
      if (!tab || demoTabs.has(tab)) return;
      demoTabs.add(tab);
      captureMarketingDemo(tab, screen);
    } catch {
      // The frame is gone or no longer this site's.
    }
  };

  /** Sent when the page is hidden, and again only if the visitor came back and did more. */
  const report = () => {
    readDemo();
    const clicks = demoClicks - demoClicksBefore;
    const state = `${activeSeconds}:${Math.round(scrollPercent)}:${clicks}`;
    if (state === sent) return;
    sent = state;
    captureMarketingPageLeft(screen, { pageView, activeSeconds, scrollPercent, demoClicks: clicks, page });
  };
  const onVisibility = () => {
    if (document.visibilityState === "hidden") report();
  };

  for (const type of INPUT_EVENTS) window.addEventListener(type, noteInput, { capture: true, passive: true });
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", report);
  const timer = window.setInterval(tick, TICK_MS);
  return () => {
    window.clearInterval(timer);
    for (const type of INPUT_EVENTS) window.removeEventListener(type, noteInput, { capture: true });
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pagehide", report);
    report();
  };
}
