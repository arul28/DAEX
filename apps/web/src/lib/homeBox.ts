/**
 * The prompt box test: half of all browsers get a box to type an idea in
 * (`box`), the other half today's buttons (`classic`), on the home page,
 * `/free`, `/cloud` and `/ios-apps` alike.
 *
 * `index.html` picks the group before first paint, keeps it in this browser
 * (`daex.home-box.v1`) and writes it on `<html data-home-box-group>`. The
 * prerendered page carries both heroes and CSS shows the picked one, so
 * nothing flashes or moves; React drops the other after it hydrates. Without
 * storage or JavaScript it is `classic`. Off daex.dev, `?home_box=box` or
 * `classic` shows one without keeping it.
 */
import { useSyncExternalStore } from "react";

export type HomeBoxGroup = "box" | "classic";

export function homeBoxGroup(): HomeBoxGroup {
  return document.documentElement.dataset.homeBoxGroup === "box" ? "box" : "classic";
}

const subscribe = () => () => {};

/** This browser's group; null in the prerendered page and while it hydrates, which show both. */
export function useHomeBoxGroup(): HomeBoxGroup | null {
  return useSyncExternalStore(subscribe, homeBoxGroup, () => null);
}
