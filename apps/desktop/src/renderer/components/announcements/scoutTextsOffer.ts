import { useSyncExternalStore } from "react";
import { runAccountCall } from "../../lib/adeCloudAccountRead";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";

/**
 * Whether this account may text a scout, for the "Text your Scout" page. The
 * server hides texting while it is switched off or no spot is left
 * (`hidden`), and the page must not promise it then. Read once per account,
 * and only when something asks: the page is due, or Help lists every page.
 * Null while unknown (not read yet, signed out, a failed read): the page then
 * does not show, but it does not lose its chance to either. An account change
 * drops the answer.
 */
let offered: boolean | null = null;
let reading: Promise<void> | null = null;
let generation = 0;
let failedAt = 0;
const listeners = new Set<() => void>();

const RETRY_MS = 60_000;

function set(next: boolean | null): void {
  if (offered === next) return;
  offered = next;
  for (const listener of listeners) listener();
}

registerAccountOwnedCache("what's new: scout texting offer", () => {
  generation += 1;
  reading = null;
  failedAt = 0;
  set(null);
});

function read(retryNow = false): Promise<void> {
  if (offered !== null || (!retryNow && Date.now() - failedAt < RETRY_MS)) return Promise.resolve();
  const mine = generation;
  reading ??= runAccountCall({ call: "scoutTexts" }).then((answer) => {
    if (mine !== generation) return;
    reading = null;
    // No account bridge, or a server without the route: texting is not there to offer.
    if (!answer || (answer.ok && !answer.result)) set(false);
    else if (answer.ok && answer.result) set(answer.result.state !== "hidden");
    else failedAt = Date.now();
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
  void read(true);
}

/** Resolves once the answer is in, or after `ms`. */
export function scoutTextsOfferReady(ms: number): Promise<void> {
  return Promise.race([read(), new Promise<void>((resolve) => { window.setTimeout(resolve, ms); })]);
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
