import { useEffect, type RefObject } from "react";
import { isGravityUrl, type CloudSponsoredAd } from "../../../../shared/adeCloud";
import { openExternalUrl } from "../../../lib/openExternal";
import { registerAccountOwnedCache } from "../../../state/accountOwnedCaches";
import { useOnScreen } from "./sponsoredOnScreen";
import type { SponsoredWhyContext } from "./SponsoredWhyModal";
import { useDocumentVisible } from "./useSponsoredViewer";

/** Gravity's viewability rule: half of the card on screen for a full second. */
const SPONSORED_VIEWABLE_MS = 1_000;

const viewedLinks = new Set<string>();
export const hiddenSponsoredKeys = new Set<string>();

registerAccountOwnedCache("sponsored: view & hide cache", () => {
  viewedLinks.clear();
  hiddenSponsoredKeys.clear();
});

/** Evicts the oldest entry when a bounded Map or Set exceeds `limit`. */
export function evictOldest<K>(collection: Map<K, unknown> | Set<K>, limit: number): void {
  if (collection.size <= limit) return;
  const first = collection.keys().next();
  if (!first.done) collection.delete(first.value);
}

/** One of a card's Gravity links, once per key. Not delivered (offline): the next look sends it again. */
function sendSponsoredLink(key: string, url: string | null): void {
  if (!url || viewedLinks.has(key)) return;
  viewedLinks.add(key);
  void window.ade?.cloud?.sponsoredViewed?.(url)?.then((delivered) => {
    if (!delivered) viewedLinks.delete(key);
  }, () => viewedLinks.delete(key));
}

/** The card's view link with Gravity's viewability event, named as DAEX's own renderer. */
function sponsoredViewabilityUrl(impUrl: string, ev: "measured" | "viewable"): string | null {
  try {
    const url = new URL(impUrl);
    url.searchParams.append("ev", ev);
    url.searchParams.append("sdk", "ade-js");
    url.searchParams.append("sv", "1");
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Gravity's view link and viewability links: once half of the card is on screen
 * in a visible window (`active`), fires the view link and `ev=measured`; after
 * a full second of continuous visibility, fires `ev=viewable`. Returns the click opener.
 */
export function useSponsoredView(ref: RefObject<HTMLElement | null>, ad: CloudSponsoredAd | null, active = true): () => void {
  const visible = useDocumentVisible();
  const halfOnScreen = useOnScreen(ref, 0.5, active && ad !== null);
  const adId = ad?.id ?? null;
  const impUrl = ad?.impUrl ?? null;
  useEffect(() => {
    if (!active || !halfOnScreen || !visible || !adId || !impUrl) return;
    sendSponsoredLink(adId, impUrl);
    sendSponsoredLink(`${adId} measured`, sponsoredViewabilityUrl(impUrl, "measured"));
    if (viewedLinks.has(`${adId} viewable`)) return;
    const timer = window.setTimeout(
      () => sendSponsoredLink(`${adId} viewable`, sponsoredViewabilityUrl(impUrl, "viewable")),
      SPONSORED_VIEWABLE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [active, halfOnScreen, visible, adId, impUrl]);
  return () => {
    if (ad && isGravityUrl(ad.clickUrl)) openExternalUrl(ad.clickUrl);
  };
}

/** Resolves the tailored "Why am I seeing this?" context for a chat's reply or timed card. */
export function whyContextFor(input: {
  freeModels: boolean;
  instanceId: string | null;
  phoneId: string | null;
  runner?: boolean;
  timed: boolean;
  chatTitle?: string | null;
}): SponsoredWhyContext {
  if (input.freeModels) return { kind: "free_models", chatTitle: input.chatTitle };
  if (!input.instanceId && input.phoneId) return { kind: "phone", chatTitle: input.chatTitle };
  if (input.runner && !input.timed) return { kind: "runner", chatTitle: input.chatTitle };
  return { kind: input.timed ? "timed" : "cloud", chatTitle: input.chatTitle };
}
