import type { OpenProjectBinding } from "../../shared/types";

/**
 * A clicked link waiting for the Work Browser pane to come on screen.
 *
 * Only the pane knows which tabs it shows: a chat on another machine or in
 * another copy of the project has its own tabs. The pane also keeps the clicked
 * address of a remote machine's `localhost` in the URL bar. A click brings the
 * pane on screen, but the pane is not there at that moment (Git or another tool
 * was showing, or another page). So the link waits here, and the pane takes it
 * when it shows.
 *
 * Every hold has a fallback. If no pane takes the link in time, the opener
 * makes the tab itself, in the tabs of the project the link came from.
 */

export type PendingBrowserLinkOpen = {
  url: string;
  /** The machine the link belongs to; null means the window's own machine. */
  runtimePin: OpenProjectBinding | null;
};

type Held = {
  link: PendingBrowserLinkOpen;
  id: number;
  fallback: ReturnType<typeof setTimeout>;
};

/** Long enough for the Work pane to switch tools and mount the browser. */
const FALLBACK_MS = 3_000;
const HOLD_CAP = 8;

let nextId = 1;
let holds: Held[] = [];

export function holdBrowserLinkOpen(link: PendingBrowserLinkOpen, fallback: () => void): void {
  const id = nextId++;
  const timer = setTimeout(() => {
    const index = holds.findIndex((held) => held.id === id);
    if (index < 0) return;
    holds.splice(index, 1);
    fallback();
  }, FALLBACK_MS);
  holds.push({ link, id, fallback: timer });
  while (holds.length > HOLD_CAP) {
    const dropped = holds.shift();
    if (dropped) clearTimeout(dropped.fallback);
  }
}

/** Take every held link that the pane says it can open. */
export function takeHeldBrowserLinkOpens(
  canOpen: (link: PendingBrowserLinkOpen) => boolean,
): PendingBrowserLinkOpen[] {
  const taken: PendingBrowserLinkOpen[] = [];
  holds = holds.filter((held) => {
    if (!canOpen(held.link)) return true;
    clearTimeout(held.fallback);
    taken.push(held.link);
    return false;
  });
  return taken;
}
