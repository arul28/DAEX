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

/** `projectKey`: the project tab on screen at the click. Another project's pane leaves the link alone. */
type HeldBrowserLinkOpen = PendingBrowserLinkOpen & { projectKey: string | null };

type Held = {
  link: HeldBrowserLinkOpen;
  fallback: () => void;
  timer: ReturnType<typeof setTimeout>;
};

/** Long enough for the Work pane to switch tools and mount the browser. */
const FALLBACK_MS = 3_000;
const HOLD_CAP = 8;

let holds: Held[] = [];

export function holdBrowserLinkOpen(link: HeldBrowserLinkOpen, fallback: () => void): void {
  const held: Held = { link, fallback, timer: setTimeout(() => openWithoutPane(held), FALLBACK_MS) };
  holds.push(held);
  // Past the cap the oldest link stops waiting. It still opens.
  if (holds.length > HOLD_CAP) openWithoutPane(holds[0]!);
}

function openWithoutPane(held: Held): void {
  clearTimeout(held.timer);
  holds = holds.filter((other) => other !== held);
  held.fallback();
}

/** Take every held link of the pane's project that the pane says it can open. */
export function takeHeldBrowserLinkOpens(
  projectKey: string | null,
  canOpen: (link: PendingBrowserLinkOpen) => boolean,
): PendingBrowserLinkOpen[] {
  const taken: PendingBrowserLinkOpen[] = [];
  holds = holds.filter((held) => {
    if (held.link.projectKey !== projectKey || !canOpen(held.link)) return true;
    clearTimeout(held.timer);
    taken.push(held.link);
    return false;
  });
  return taken;
}
