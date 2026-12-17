/**
 * An ad's promo code (`https://daex.dev/ios-apps?code=SHIPIOS`), kept in this
 * browser for 30 days so it reaches the sign-up:
 * - every link into the web app carries it (`?invite=`, `decorateWebClientLinkWithPromo`);
 * - a desktop or CLI sign-in passes through `/continue` (index.html), which
 *   reads the same entry (`daex.promoCode.v1`, `{ code, at }`) and adds it.
 *
 * It gives the visitor credits, so it is kept with website analytics off too.
 * What a code gives and whether it still works is the account server's answer
 * (`apps/account-directory/src/cloud/promoCodes.ts`).
 */
import { useEffect, useSyncExternalStore } from "react";
import { accountDirectoryBase } from "./accountDirectory";
import { LINKS } from "./links";
import { lookUpPromoOffer, type PromoOffer } from "../../../desktop/src/shared/promoReward";
import { parseCloudCode } from "../../../account-directory/src/cloud/inviteCode";

export const PROMO_STORAGE_KEY = "daex.promoCode.v1";
const KEEP_MS = 30 * 24 * 60 * 60_000;
const ACCOUNT_DIRECTORY = accountDirectoryBase(import.meta.env.VITE_ADE_ACCOUNT_DIRECTORY_URL as string | undefined);

export type KeptPromo = { code: string; at: number; /** The visitor closed the bar. */ closed?: boolean };

let kept: KeptPromo | null | undefined;
const listeners = new Set<() => void>();

const promoCodeOf = (input: unknown): string | null => {
  const parsed = parseCloudCode(input);
  return parsed?.kind === "promo" ? parsed.code : null;
};

const fresh = (at: number): boolean => Date.now() - at < KEEP_MS;

function current(): KeptPromo | null {
  // A page left open past the 30 days stops carrying it too.
  if (kept !== undefined) return kept && fresh(kept.at) ? kept : null;
  kept = null;
  try {
    const stored = JSON.parse(window.localStorage.getItem(PROMO_STORAGE_KEY) ?? "null") as Partial<KeptPromo> | null;
    const code = promoCodeOf(stored?.code);
    if (code && typeof stored?.at === "number" && fresh(stored.at)) kept = { code, at: stored.at, ...(stored.closed === true ? { closed: true } : {}) };
    else if (stored) window.localStorage.removeItem(PROMO_STORAGE_KEY);
  } catch {
    // Unreadable: no code.
  }
  return kept;
}

function write(next: KeptPromo | null): void {
  kept = next;
  try {
    if (next) window.localStorage.setItem(PROMO_STORAGE_KEY, JSON.stringify(next));
    else window.localStorage.removeItem(PROMO_STORAGE_KEY);
  } catch {
    // Storage off: kept for this page only.
  }
  for (const listener of listeners) listener();
}

/** Keeps the promo code in a page address's `?code=`; a newer ad's code replaces an older one. The code, or null. */
export function keepPromoCodeFrom(search: string): string | null {
  const code = promoCodeOf(new URLSearchParams(search).get("code"));
  if (code) write({ code, at: Date.now() });
  return code;
}

/** Drops `code` (it ended, or never was one); a code kept since stays. */
export function forgetPromoCode(code: string): void {
  if (current()?.code === code) write(null);
}

export function closePromoBar(): void {
  const promo = current();
  if (promo) write({ ...promo, closed: true });
}

/** Another tab kept or dropped a code: read it again, so this tab never works on the older one. */
function onStorage(event: StorageEvent): void {
  if (event.key !== PROMO_STORAGE_KEY && event.key !== null) return;
  kept = undefined;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) window.addEventListener("storage", onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("storage", onStorage);
  };
}

/** The kept promo code; null during the prerender. */
export function useKeptPromo(): KeptPromo | null {
  return useSyncExternalStore(subscribe, current, () => null);
}

/** Adds the kept code to a link into the web app; a friend's invite on the link stays. */
export function decorateWebClientLinkWithPromo(target: Element): void {
  const code = current()?.code ?? null;
  const anchor = target.closest("a[href]");
  if (!(anchor instanceof HTMLAnchorElement)) return;
  // A code this added before is replaced by the one kept now (another tab's newer code), or taken off when none is.
  const added = anchor.dataset.daexPromo ?? null;
  if (!code && !added) return;
  try {
    const url = new URL(anchor.href);
    if (url.origin !== new URL(LINKS.webClient).origin) return;
    if (url.searchParams.has("invite") && url.searchParams.get("invite") !== added) return;
    if (code) url.searchParams.set("invite", code);
    else url.searchParams.delete("invite");
    anchor.href = url.toString();
    if (code) anchor.dataset.daexPromo = code;
    else delete anchor.dataset.daexPromo;
  } catch {
    // Not a web address.
  }
}

/** Each code's answer; null while it is asked. */
const offers = new Map<string, PromoOffer | null>();

/** What the code gives now, from the account server's public lookup (asked once a page load); null while it is asked. */
export function usePromoOffer(code: string | null): PromoOffer | null {
  useEffect(() => {
    if (!code || offers.has(code)) return;
    offers.set(code, null);
    void lookUpPromoOffer(ACCOUNT_DIRECTORY, code).then((offer) => {
      offers.set(code, offer);
      for (const listener of listeners) listener();
    });
  }, [code]);
  return useSyncExternalStore(subscribe, () => (code ? offers.get(code) ?? null : null), () => null);
}
