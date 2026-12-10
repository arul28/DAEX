/**
 * The marketing site's first touch, carried to the web app as one coarse slug
 * (`?daex_src=google`), so a sign-up there can say where the person first came
 * from. Only slugs cross: never the referrer's address or any id. The web app
 * keeps it and hands it to Clerk at sign-up; the account server keeps it only
 * when it is on its own list (`SIGNUP_SOURCES` in
 * apps/account-directory/src/signupAnalytics.ts, which this list must match).
 *
 * An ad's campaign crosses the same way, as a slug (`?daex_campaign=`): this
 * visit's landing `?daex_src=` (e.g. `free-machines-ad`) or `utm_campaign`, else
 * the first touch's. The first touch's `utm_source` / `utm_medium` /
 * `utm_campaign` go along as slugs, for `signup_campaign` and `first_utm_*` on
 * `ade_signed_up`.
 */
import {
  campaignSlug,
  DISTINCT_ID_STORAGE_KEY,
  FIRST_TOUCH_STORAGE_KEY,
  LANDING_STORAGE_KEY,
  VALID_DISTINCT_ID,
} from "./marketingAnalytics";

export const SIGNUP_SOURCE_PARAM = "daex_src";
export const SIGNUP_CAMPAIGN_PARAM = "daex_campaign";
/** Anonymous marketing distinct id handed to the web app for post-sign-up PostHog stitching. */
export const SIGNUP_ANON_ID_PARAM = "daex_aid";

/**
 * The home page's "Get a free cloud computer for your agents" button: the web
 * app, whose signed-out page is the sign-up. `daex_entry` names the button for
 * the sign-up (`signup_entry: site_cloud_cta` on `ade_signed_up`).
 */
export const CLOUD_SIGNUP_ENTRY = "site_cloud_cta";

export type SignupSource =
  | "google"
  | "bing"
  | "chatgpt"
  | "perplexity"
  | "claude"
  | "producthunt"
  | "github"
  | "x"
  | "reddit"
  | "hn"
  | "youtube"
  | "linkedin"
  | "direct"
  | "other";

/** Host suffix (or utm_source value) → slug. First match wins. */
const SOURCE_RULES: ReadonlyArray<[RegExp, SignupSource]> = [
  [/(^|\.)google\.[a-z.]+$|^google$/, "google"],
  [/(^|\.)bing\.com$|^bing$/, "bing"],
  [/(^|\.)(chatgpt\.com|openai\.com)$|^chatgpt(\.com)?$/, "chatgpt"],
  [/(^|\.)perplexity\.ai$|^perplexity$/, "perplexity"],
  [/(^|\.)claude\.ai$|^claude$/, "claude"],
  [/(^|\.)producthunt\.com$|^producthunt$|^product_hunt$/, "producthunt"],
  [/(^|\.)github\.com$|^github$/, "github"],
  [/(^|\.)(x\.com|twitter\.com|t\.co)$|^(x|twitter)$/, "x"],
  [/(^|\.)reddit\.com$|^reddit$/, "reddit"],
  [/(^|\.)news\.ycombinator\.com$|^(hn|hackernews|ycombinator)$/, "hn"],
  [/(^|\.)(youtube\.com|youtu\.be)$|^youtube$/, "youtube"],
  [/(^|\.)(linkedin\.com|lnkd\.in)$|^linkedin$/, "linkedin"],
];

/**
 * The slug for a stored first touch (`firstTouchProperties`): its
 * `first_utm_source` when it names a known source, else its first referring
 * domain. `$direct` is `direct`; anything else is `other`.
 */
export function signupSourceSlug(firstTouch: Record<string, string> | null | undefined): SignupSource | null {
  if (!firstTouch) return null;
  const candidates = [firstTouch.first_utm_source, firstTouch.first_referring_domain]
    .map((value) => value?.trim().toLowerCase().replace(/^www\./, "") ?? "")
    .filter(Boolean);
  for (const candidate of candidates) {
    for (const [pattern, slug] of SOURCE_RULES) if (pattern.test(candidate)) return slug;
  }
  if (firstTouch.first_referring_domain === "$direct" && !firstTouch.first_utm_source) return "direct";
  return candidates.length > 0 ? "other" : null;
}

type StoredProperties = Record<string, string> | null | undefined;

/**
 * The campaign and first-touch utm slugs a sign-up carries, as web-app link
 * params: `daex_campaign` (this visit's landing before the first touch's) and
 * `utm_source` / `utm_medium` / `utm_campaign` (the first touch's).
 */
export function signupAttributionParams(firstTouch: StoredProperties, landing: StoredProperties): Record<string, string> {
  const params: Record<string, string> = {};
  const campaign = campaignSlug(landing?.daex_campaign)
    ?? campaignSlug(landing?.utm_campaign)
    ?? campaignSlug(firstTouch?.first_daex_campaign)
    ?? campaignSlug(firstTouch?.first_utm_campaign);
  if (campaign) params[SIGNUP_CAMPAIGN_PARAM] = campaign;
  for (const key of ["utm_source", "utm_medium", "utm_campaign"] as const) {
    const value = campaignSlug(firstTouch?.[`first_${key}`]);
    if (value) params[key] = value;
  }
  return params;
}

/** Returns the stored marketing anonymous distinct id when it is a safe random token, else null. */
export function validMarketingAnonId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!VALID_DISTINCT_ID.test(trimmed) || trimmed.startsWith("ade_user_")) return null;
  return trimmed;
}

/** `href` with the slugs (and optional anonymous marketing id) added when it opens the web app; any other link comes back as it was. */
export function withSignupSource(
  href: string,
  slug: SignupSource | null,
  webClientOrigin: string,
  attribution: Record<string, string> = {},
  anonId: string | null = null,
): string {
  const safeAnonId = validMarketingAnonId(anonId);
  if (!slug && Object.keys(attribution).length === 0 && !safeAnonId) return href;
  try {
    const url = new URL(href);
    if (url.origin !== new URL(webClientOrigin).origin) return href;
    if (slug) url.searchParams.set(SIGNUP_SOURCE_PARAM, slug);
    for (const [key, value] of Object.entries(attribution)) url.searchParams.set(key, value);
    if (safeAnonId) url.searchParams.set(SIGNUP_ANON_ID_PARAM, safeAnonId);
    return url.toString();
  } catch {
    return href;
  }
}

/**
 * At a click on a link to the web app, adds this browser's first-touch slug
 * and anonymous marketing distinct id to it. Nothing when analytics is off
 * for this visitor (the first touch and id are then not kept either).
 */
export function decorateWebClientLink(target: Element, webClientOrigin: string, analyticsEnabled: boolean): void {
  if (!analyticsEnabled) return;
  const anchor = target.closest("a[href]");
  if (!(anchor instanceof HTMLAnchorElement)) return;
  const read = (storage: () => Storage, key: string): Record<string, string> | null => {
    try {
      const stored = storage().getItem(key);
      return stored ? (JSON.parse(stored) as Record<string, string>) : null;
    } catch {
      return null;
    }
  };
  let anonId: string | null = null;
  try {
    anonId = validMarketingAnonId(window.localStorage.getItem(DISTINCT_ID_STORAGE_KEY));
  } catch {
    anonId = null;
  }
  const firstTouch = read(() => window.localStorage, FIRST_TOUCH_STORAGE_KEY);
  const landing = read(() => window.sessionStorage, LANDING_STORAGE_KEY);
  const next = withSignupSource(
    anchor.href,
    signupSourceSlug(firstTouch),
    webClientOrigin,
    signupAttributionParams(firstTouch, landing),
    anonId,
  );
  if (next !== anchor.href) anchor.href = next;
}
