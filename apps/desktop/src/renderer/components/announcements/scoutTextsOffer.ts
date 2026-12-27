import { useSyncExternalStore } from "react";
import { runAccountCall } from "../../lib/adeCloudAccountRead";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";

/**
 * Whether this account may text a scout, for the "Text your Scout" page. The
 * server hides texting while it is switched off or no spot is left
 * (`hidden`), and the page must not promise it then. Read once per account,
 * and only when something asks: the page is due, or Help lists every page.
 * Unknown (not read yet, signed out, a failed read) counts as not offered.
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

function read(): Promise<void> {
  if (offered !== null || Date.now() - failedAt < RETRY_MS) return Promise.resolve();
  const mine = generation;
  reading ??= runAccountCall({ call: "scoutTexts" }).then((answer) => {
    if (mine !== generation) return;
    reading = null;
    if (answer?.ok && answer.result) set(answer.result.state !== "hidden");
    else failedAt = Date.now();
  });
  return reading;
}

/** The last answer; the first ask starts the read. */
export function scoutTextsOffered(): boolean {
  void read();
  return offered === true;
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
