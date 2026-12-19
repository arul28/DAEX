/**
 * Paid-ad visitor detection for the marketing site (`daex.dev`).
 *
 * Strictly read-only with respect to persistent browser storage and cookies:
 * never writes to `localStorage`, `sessionStorage`, or `document.cookie`.
 *
 * A visitor counts as arriving from a paid ad when any of these hold:
 * 1. A kept promo code (`promoCode.ts`, 30 days).
 * 2. A Gravity click in the current URL (`grclid` / `grcpid`) or kept for 30
 *    days in `daex.gravity.attribution.v1` (`gravityPixel.ts`, only while
 *    analytics is on and Global Privacy Control is off).
 * 3. Explicit paid-ad campaign tags or paid click IDs in the current URL,
 *    remembered in JS memory for this SPA session (so client-side navigation
 *    like `/models?utm_source=gravity` -> `/pricing` stays ad-attributed even
 *    with analytics off or GPC on), or read from `sessionStorage` landing
 *    attribution (`LANDING_STORAGE_KEY`) while analytics is on and GPC is off.
 *
 * Organic and direct traffic (e.g. `chatgpt.com`, `producthunt`, `betalist`,
 * `discord`, `email`, `hn`, `github`, direct, or plain `utm_source=x` with
 * `utm_medium=social` and no `-ad` campaign or `twclid`) always return false.
 */
import { useEffect, useSyncExternalStore } from "react";
import { useLocation } from "react-router-dom";
import { gravityClickFromSearch } from "../../../desktop/src/shared/gravityAttribution";
import { hasStoredGravityAttribution, isAdAnalyticsAllowed, subscribeGravityAttribution } from "./gravityPixel";
import { LANDING_STORAGE_KEY } from "./marketingAnalytics";
import { onMarketingAnalyticsPreferenceChange } from "./marketingAnalyticsBrowser";
import { useKeptPromo } from "./promoCode";

const PAID_AD_MEDIUMS: ReadonlySet<string> = new Set([
  "ai_suggestion",
  "paid",
  "cpc",
  "ppc",
  "paid_social",
  "cpm",
  "display",
]);

/**
 * Click IDs exclusively attached by paid ad platforms. `fbclid` is deliberately
 * excluded because Facebook/Instagram also append it to organic shared links
 * (paid Meta ads still match via `utm_medium=paid_social`/`paid` or `*-ad`).
 */
const PAID_CLICK_ID_PARAMS = ["twclid", "gclid", "msclkid", "ttclid"] as const;

type AdVisitorCampaignTags = {
  utm_source?: unknown;
  utm_medium?: unknown;
  utm_campaign?: unknown;
  daex_src?: unknown;
  daex_campaign?: unknown;
};

function normalizeTag(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function isGravityCampaign(campaign: string): boolean {
  return campaign.startsWith("gravity-") && campaign.length > "gravity-".length;
}

function isAdSuffixedTag(value: string): boolean {
  return value.endsWith("-ad") && value.length > "-ad".length;
}

function isPaidAdCampaignTags(tags: AdVisitorCampaignTags): boolean {
  if (normalizeTag(tags.utm_source) === "gravity") return true;
  if (PAID_AD_MEDIUMS.has(normalizeTag(tags.utm_medium))) return true;
  const campaign = normalizeTag(tags.utm_campaign);
  if (isGravityCampaign(campaign) || isAdSuffixedTag(campaign)) return true;
  if (isAdSuffixedTag(normalizeTag(tags.daex_src))) return true;
  if (isAdSuffixedTag(normalizeTag(tags.daex_campaign))) return true;
  return false;
}

/**
 * Whether a URL query string carries a Gravity click, paid click ID, or
 * explicit paid-ad campaign tags. Pure and storage-free (safe on first paint
 * even when analytics is off or Global Privacy Control is set).
 */
export function isPaidAdSearch(search: string): boolean {
  if (!search) return false;
  if (gravityClickFromSearch(search) !== null) return true;
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search);
  } catch {
    return false;
  }
  for (const key of PAID_CLICK_ID_PARAMS) {
    if ((params.get(key)?.trim() ?? "").length > 0) return true;
  }
  return isPaidAdCampaignTags({
    utm_source: params.get("utm_source"),
    utm_medium: params.get("utm_medium"),
    utm_campaign: params.get("utm_campaign"),
    daex_src: params.get("daex_src"),
    daex_campaign: params.get("daex_campaign"),
  });
}

/** Whether a parsed `LANDING_STORAGE_KEY` object came from a paid ad. */
export function isPaidAdLanding(landing: unknown): boolean {
  if (!landing || typeof landing !== "object" || Array.isArray(landing)) return false;
  return isPaidAdCampaignTags(landing as AdVisitorCampaignTags);
}

/**
 * Reads `LANDING_STORAGE_KEY` from `sessionStorage` when analytics is allowed
 * and Global Privacy Control is off. Never writes to storage.
 */
export function readPaidAdLandingFromSessionStorage(
  storage: Pick<Storage, "getItem"> | null | undefined,
  analyticsAllowed: boolean,
): boolean {
  if (!analyticsAllowed || !storage) return false;
  try {
    const raw = storage.getItem(LANDING_STORAGE_KEY);
    if (!raw) return false;
    return isPaidAdLanding(JSON.parse(raw));
  } catch {
    return false;
  }
}

type AdVisitorSession = {
  hasMatched: () => boolean;
  rememberSearch: (search: string) => boolean;
  subscribe: (listener: () => void) => () => void;
};

/**
 * In-memory-only SPA session tracker: keeps an ad arrival across client-side
 * route transitions without touching `localStorage`, `sessionStorage`, or cookies.
 */
export function createAdVisitorSession(): AdVisitorSession {
  let matched = false;
  const listeners = new Set<() => void>();
  return {
    hasMatched: () => matched,
    rememberSearch(search: string): boolean {
      if (matched) return true;
      if (!isPaidAdSearch(search)) return false;
      matched = true;
      for (const listener of listeners) listener();
      return true;
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const defaultSession = createAdVisitorSession();

function subscribeAdSignals(listener: () => void): () => void {
  const offGravity = subscribeGravityAttribution(listener);
  const offSession = defaultSession.subscribe(listener);
  const offPref = onMarketingAnalyticsPreferenceChange(() => listener());
  return () => {
    offGravity();
    offSession();
    offPref();
  };
}

/** Reads the browser's non-promo ad-visitor signals, short-circuiting before storage reads. */
export function readBrowserAdVisitor(search: string, session: AdVisitorSession = defaultSession): boolean {
  if (session.hasMatched() || isPaidAdSearch(search)) return true;
  if (!isAdAnalyticsAllowed()) return false;
  if (hasStoredGravityAttribution()) return true;
  let sessionStore: Pick<Storage, "getItem"> | null = null;
  try {
    sessionStore = window.sessionStorage;
  } catch {
    sessionStore = null;
  }
  return readPaidAdLandingFromSessionStorage(sessionStore, true);
}

/**
 * Whether the current visitor arrived from a paid ad (kept promo code, Gravity
 * click, or explicit paid-ad campaign/click params). Server/prerender snapshot
 * is always `false` to prevent hydration mismatch.
 */
export function useAdVisitor(): boolean {
  const { search } = useLocation();
  const hasPromo = useKeptPromo() !== null;
  const isAd = useSyncExternalStore(
    subscribeAdSignals,
    () => (hasPromo ? true : readBrowserAdVisitor(search)),
    () => false,
  );
  useEffect(() => {
    defaultSession.rememberSearch(search);
  }, [search]);
  return isAd;
}
