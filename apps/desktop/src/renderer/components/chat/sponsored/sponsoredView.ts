import { useEffect, type RefObject } from "react";
import { isGravityUrl, type CloudSponsoredAd } from "../../../../shared/adeCloud";
import { openExternalUrl } from "../../../lib/openExternal";
import { registerAccountOwnedCache } from "../../../state/accountOwnedCaches";
import { useOnScreen } from "./sponsoredOnScreen";
import type { SponsoredWhyContext } from "./SponsoredWhyModal";
import { useDocumentVisible } from "./useSponsoredViewer";

/** Gravity's viewability rule: half of the card on screen for a full second. */
export const SPONSORED_VIEWABLE_MS = 1_000;

const CACHE_LIMIT = 500;

/**
 * Module-level impression guards keyed by `ad.id`:
 * - `firedImpressionIds`: recorded ONLY after `sponsoredViewed(impUrl)` resolves `true`.
 * - `inFlightImpressionIds`: prevents concurrent renders from double-firing while
 *   a request is running, and cleans up on failure so network drops can retry.
 */
export const firedImpressionIds = new Set<string>();
export const inFlightImpressionIds = new Set<string>();

const viewedLinks = new Set<string>();
const inFlightLinks = new Set<string>();
export const hiddenSponsoredKeys = new Set<string>();
let viewCacheGeneration = 0;

registerAccountOwnedCache("sponsored: view & hide cache", () => {
  viewCacheGeneration += 1;
  firedImpressionIds.clear();
  inFlightImpressionIds.clear();
  viewedLinks.clear();
  inFlightLinks.clear();
  hiddenSponsoredKeys.clear();
});

/** Evicts the oldest entry when a bounded Map or Set exceeds `limit`. */
export function evictOldest<K>(collection: Map<K, unknown> | Set<K>, limit: number): void {
  if (collection.size <= limit) return;
  const first = collection.keys().next();
  if (!first.done) collection.delete(first.value);
}

/** One of a card's Gravity links, once per key. Not delivered (offline): cleans up in-flight so the next look sends it again. */
export function sendSponsoredLink(key: string, url: string | null, onDelivered?: () => void): void {
  if (!url || viewedLinks.has(key) || inFlightLinks.has(key)) return;
  const send = window.ade?.cloud?.sponsoredViewed;
  if (!send) return;
  const gen = viewCacheGeneration;
  inFlightLinks.add(key);
  void send(url).then(
    (delivered) => {
      inFlightLinks.delete(key);
      if (delivered && gen === viewCacheGeneration) {
        viewedLinks.add(key);
        evictOldest(viewedLinks, CACHE_LIMIT);
        onDelivered?.();
      }
    },
    () => {
      inFlightLinks.delete(key);
    },
  );
}

/** The card's view link with Gravity's viewability event, named as DAEX's own renderer. */
export function sponsoredViewabilityUrl(impUrl: string, ev: "measured" | "viewable"): string | null {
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
 * a full second of continuous visibility, fires `ev=viewable` independently of
 * whether the impression beacon already fired (so scrolling away before 1 s and
 * returning later still completes viewability cleanly). Returns the click opener.
 */
export function useSponsoredView(
  ref: RefObject<HTMLElement | null>,
  ad: CloudSponsoredAd | null,
  active = true,
  options?: { firedIds?: Set<string>; inFlightIds?: Set<string> },
): () => void {
  const visible = useDocumentVisible();
  const halfOnScreen = useOnScreen(ref, 0.5, active && ad !== null);
  const adId = ad?.id ?? null;
  const impUrl = ad?.impUrl ?? null;
  const firedIds = options?.firedIds;
  const inFlightIds = options?.inFlightIds;

  // Impression + measured beacons: record `firedIds` ONLY after delivery succeeds.
  useEffect(() => {
    if (!active || !halfOnScreen || !visible || !adId || !impUrl) return;
    const alreadyFired = firedIds ? firedIds.has(adId) : viewedLinks.has(adId);
    const alreadyInFlight = inFlightIds ? inFlightIds.has(adId) : inFlightLinks.has(adId);
    if (!alreadyFired && !alreadyInFlight) {
      const send = window.ade?.cloud?.sponsoredViewed;
      if (send) {
        const gen = viewCacheGeneration;
        inFlightIds?.add(adId);
        inFlightLinks.add(adId);
        void send(impUrl).then(
          (ok) => {
            inFlightIds?.delete(adId);
            inFlightLinks.delete(adId);
            if (ok && gen === viewCacheGeneration) {
              viewedLinks.add(adId);
              evictOldest(viewedLinks, CACHE_LIMIT);
              if (firedIds) {
                firedIds.add(adId);
                evictOldest(firedIds, CACHE_LIMIT);
              }
            }
          },
          () => {
            inFlightIds?.delete(adId);
            inFlightLinks.delete(adId);
          },
        );
      }
    }
    sendSponsoredLink(`${adId} measured`, sponsoredViewabilityUrl(impUrl, "measured"));
  }, [active, halfOnScreen, visible, adId, impUrl, firedIds, inFlightIds]);

  // Independent 1 s continuous viewability timer: never skipped just because `firedIds` already recorded the impression.
  useEffect(() => {
    if (!active || !halfOnScreen || !visible || !adId || !impUrl) return;
    const viewableKey = `${adId} viewable`;
    if (viewedLinks.has(viewableKey) || inFlightLinks.has(viewableKey)) return;
    const timer = window.setTimeout(
      () => sendSponsoredLink(viewableKey, sponsoredViewabilityUrl(impUrl, "viewable")),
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
  chatId?: string | null;
  chatTitle?: string | null;
  laneId?: string | null;
  laneName?: string | null;
}): SponsoredWhyContext {
  const shared = {
    chatId: input.chatId,
    chatTitle: input.chatTitle,
    laneId: input.laneId,
    laneName: input.laneName,
  };
  if (input.freeModels) return { kind: "free_models", ...shared };
  if (!input.instanceId && input.phoneId) return { kind: "phone", ...shared };
  if (input.runner && !input.timed) return { kind: "runner", ...shared };
  return { kind: input.timed ? "timed" : "cloud", ...shared };
}
