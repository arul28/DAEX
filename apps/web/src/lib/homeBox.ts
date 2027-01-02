/**
 * The prompt box test: half of all browsers get a box to type an idea in
 * (`box`), the other half today's buttons (`classic`), on the home page,
 * `/free`, `/cloud` and `/ios-apps` alike.
 *
 * `index.html` picks the group before first paint, keeps it in this browser
 * (`daex.home-box.v1`) and writes it on `<html data-home-box-group>`. The
 * prerendered page carries both heroes and CSS shows the picked one, so
 * nothing flashes or moves. `dropOtherHero` takes the other out just before
 * React hydrates, so React never builds or starts a hero nobody sees. Without
 * storage or JavaScript it is `classic`. Off daex.dev, `?home_box=box` or
 * `classic` shows one without keeping it.
 */
export type HomeBoxGroup = "box" | "classic";

/** This browser's group, the same for the whole page load. */
export function homeBoxGroup(): HomeBoxGroup {
  return document.documentElement.dataset.homeBoxGroup === "box" ? "box" : "classic";
}

/** The prerendered page draws both heroes. */
export const PRERENDERING = typeof document === "undefined";

/** Takes the hero this browser does not show out of the prerendered page. Runs right before React hydrates it. */
export function dropOtherHero(root: HTMLElement): void {
  for (const hero of root.querySelectorAll<HTMLElement>("[data-home-box]")) {
    if (hero.dataset.homeBox !== homeBoxGroup()) hero.remove();
  }
}
