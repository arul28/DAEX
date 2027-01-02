import { useSyncExternalStore } from "react";
import { runAccountCall } from "../../lib/adeCloudAccountRead";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";

/**
 * Whether this account may text a scout, for the "Text your Scout" page. The
 * server hides texting while it is switched off or no spot is left
 * (`hidden`), and the page must not promise it then. Read only when something
 * asks (the page is due, or Help lists every page), and again for each showing.
 * Null while unknown (not read yet, signed out, a failed read): the page then
 * does not show, but it does not lose its chance to either. An account change
 * drops the answer.
 */
let offered: boolean | null = null;
let reading: Promise<void> | null = null;
let generation = 0;
/** Until then the last read stands, answered or failed. */
let nextReadAt = 0;
const listeners = new Set<() => void>();

const RETRY_MS = 60_000;
/** Spots fill up and free up while the app runs, so an answer is asked for again after this, and for every showing. */
const FRESH_MS = 5 * 60_000;

function set(next: boolean | null): void {
  if (offered === next) return;
  offered = next;
  for (const listener of listeners) listener();
}

registerAccountOwnedCache("what's new: scout texting offer", () => {
  generation += 1;
  reading = null;
  nextReadAt = 0;
  set(null);
});

/** One read at a time. The last answer stands while it runs and if it fails. `now`: do not wait for `nextReadAt`. */
function read(now = false): Promise<void> {
  if (!now && Date.now() < nextReadAt) return Promise.resolve();
  const mine = generation;
  reading ??= runAccountCall({ call: "scoutTexts" }).then((answer) => {
    if (mine !== generation) return;
    reading = null;
    nextReadAt = Date.now() + (!answer || answer.ok ? FRESH_MS : RETRY_MS);
    // No account bridge, or a server without the route: texting is not there to offer.
    if (!answer || (answer.ok && !answer.result)) set(false);
    else if (answer.ok && answer.result) set(answer.result.state !== "hidden");
  });
  return reading;
}

/** The last answer, null while unknown; the first ask starts the read. */
export function scoutTextsOffered(): boolean | null {
  void read();
  return offered;
}

/** Asks again now if the answer is still unknown, without the wait after a failure: the person is looking at the list. */
export function retryScoutTextsOffer(): void {
  if (offered === null) void read(true);
}

/** A window opens: asks again, known or not. An open window follows the answer. */
export function refreshScoutTextsOffer(): void {
  void read(true);
}

/** Asks again for a showing; resolves once the answer is in, or after `ms`. */
export function scoutTextsOfferReady(ms: number): Promise<void> {
  return Promise.race([read(true), new Promise<void>((resolve) => { window.setTimeout(resolve, ms); })]);
}

/** Redraws when the answer comes, so a page it allows can become due. */
export function useScoutTextsOffer(): void {
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    () => offered,
    () => offered,
  );
}
