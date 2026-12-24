/** How long the setting a search or a link opened stays marked (`.ade-settings-flash`). */
export const SETTINGS_FLASH_MS = 3_200;

/** How long a deep link keeps its card in view while the page's cards load. */
const SETTLE_MS = 4_000;

/** The person's own scroll, click or key: the page is theirs again. */
const USER_SCROLL_EVENTS = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

/**
 * A settings deep link scrolls to its card once, but cards above it that fill
 * in after their own reads push it down the page. Until the page settles, put
 * the card back at the top each time `page` or one of its children changes
 * size (a scrolling page keeps its own size; what's inside it grows). The
 * person's own scroll, click or key ends it at once. Returns the stop.
 */
export function keepCardInViewWhileSettling(card: HTMLElement, page: HTMLElement | null): () => void {
  if (!page || typeof ResizeObserver === "undefined") return () => undefined;
  // The observer's first call is the size it starts at, not a change: skip it so the smooth scroll runs.
  let first = true;
  const observer = new ResizeObserver(() => {
    if (first) {
      first = false;
      return;
    }
    card.scrollIntoView({ block: "start", behavior: "auto" });
  });
  observer.observe(page);
  for (const child of Array.from(page.children)) observer.observe(child);
  const stop = () => {
    observer.disconnect();
    window.clearTimeout(timer);
    for (const type of USER_SCROLL_EVENTS) window.removeEventListener(type, stop, true);
  };
  const timer = window.setTimeout(stop, SETTLE_MS);
  for (const type of USER_SCROLL_EVENTS) window.addEventListener(type, stop, { capture: true, passive: true });
  return stop;
}
