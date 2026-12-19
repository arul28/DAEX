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
import { gravityClickFromSearch } from "../../../desktop/src/shared/gravityAttribution";
import { LANDING_STORAGE_KEY } from "./marketingAnalytics";

export const PAID_AD_MEDIUMS: ReadonlySet<string> = new Set([
  "ai_suggestion",
  "paid",
  "cpc",
  "ppc",
  "paid_social",
  "cpm",
  "display",
]);

export const PAID_CLICK_ID_PARAMS = ["twclid", "gclid", "fbclid", "msclkid", "ttclid"] as const;

export type AdVisitorCampaignTags = {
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

/** Whether campaign/source tags explicitly mark paid-ad traffic. */
export function isPaidAdCampaignTags(tags: AdVisitorCampaignTags): boolean {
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

export type AdVisitorSession = {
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

export function hasSessionPaidAd(): boolean {
  return defaultSession.hasMatched();
}

export function rememberPaidAdSearch(search: string): boolean {
  return defaultSession.rememberSearch(search);
}

export function subscribeSessionPaidAd(listener: () => void): () => void {
  return defaultSession.subscribe(listener);
}

export type AdVisitorSnapshotInputs = {
  hasPromo: boolean;
  hasStoredGravity: boolean;
  search: string;
  sessionFlag: boolean;
  analyticsAllowed: boolean;
  sessionStorage?: Pick<Storage, "getItem"> | null;
};

/** Combines all ad-visitor signals into one boolean snapshot. */
export function isAdVisitorSnapshot(inputs: AdVisitorSnapshotInputs): boolean {
  if (inputs.hasPromo) return true;
  if (inputs.hasStoredGravity) return true;
  if (inputs.sessionFlag) return true;
  if (isPaidAdSearch(inputs.search)) return true;
  return readPaidAdLandingFromSessionStorage(inputs.sessionStorage, inputs.analyticsAllowed);
}
