/**
 * DAEX as a Gravity advertiser, on this website: the Gravity Pixel, and the
 * ad click that brought the visitor here, kept for their sign-up.
 *
 * - The Pixel (public pixel id, no key) records page views and the click
 *   context for Gravity. It loads only while website analytics is on, never
 *   for a browser that sends Global Privacy Control (the Pixel itself also
 *   stays quiet then), and through this site's own `/gr/` path (`worker/gravity.ts`
 *   forwards it to Gravity), as Gravity's docs recommend. It also never loads
 *   for a visitor in a country where an ad pixel needs a yes first (the EU and
 *   EEA, the UK, Switzerland, or a country the site can't tell): the site asks
 *   `/api/region` once per browser session, and this site has no consent
 *   prompt, so there it stays off. Everywhere else the Pixel runs on every page
 *   (except link pages), which is what lets Gravity build "visited daex.dev"
 *   audiences for retargeting.
 * - The click: when a visitor lands from a Gravity ad, the landing URL carries
 *   Gravity's click parameters (`grclid`, …). This module keeps them in this
 *   browser (`daex.gravity.attribution.v1`, the latest click wins, for 30
 *   days) with the Pixel's visitor and session ids once it has loaded. A link
 *   into the web app carries them (`?daex_gr=`), and so does the desktop/CLI
 *   sign-in hop (`/continue` in index.html, which reads the same key), so the
 *   account server can tell Gravity which sign-up its ad brought. Turning
 *   analytics off on /privacy deletes the kept click. The click is kept under
 *   the same rules as the Pixel.
 *
 * The wire format and every check are in `gravityAttribution.ts`, shared with
 * the web app and the account server.
 */
import {
  decodeGravityAttribution,
  encodeGravityAttribution,
  GRAVITY_ATTRIBUTION_MAX_AGE_MS,
  GRAVITY_ATTRIBUTION_PARAM,
  GRAVITY_CLICK_PARAMS,
  GRAVITY_LINK_TIME_PARAM,
  GRAVITY_MEASURE_PARAM,
  gravityClickFromSearch,
  sanitizeGravityAttribution,
  type GravityAttribution,
  type GravityClick,
} from "../../../desktop/src/shared/gravityAttribution";
import { isMarketingAnalyticsEnabled, isMarketingVisitorVerified, onMarketingVisitorVerified } from "./marketingAnalyticsBrowser";

/** DAEX's advertiser pixel (Gravity Events Manager). Public: it can only record page views. */
export const GRAVITY_PIXEL_ID = "04ab3f30-e2fd-4e3b-9106-c07e9762f27f";
const PIXEL_SCRIPT_ID = "gravity-pixel";
const PIXEL_SCRIPT_SRC = "https://code.trygravity.com/gr-pix.js";
/** This site's forwarding path to Gravity (`worker/gravity.ts`). */
const PIXEL_PROXY_PATH = "/gr/";
/** Read by the sign-in hop in index.html too: keep the name and the `{ v, at }` shape in step. */
export const GRAVITY_ATTRIBUTION_STORAGE_NAME = "daex.gravity.attribution.v1";

type GravityQueue = ((...args: unknown[]) => void) & { q?: unknown[][]; l?: number };
type GravityCapiData = {
  user_data?: Record<string, unknown> | null;
  client_context?: unknown;
  event_source_url?: unknown;
} | null;

declare global {
  interface Window {
    gravity?: GravityQueue;
    GravityPixelObject?: string;
    GRAVITY_PIXEL_CONFIG?: Record<string, unknown>;
    gravityPixel?: { getCAPIData?: () => GravityCapiData; track?: (eventType: string, metadata?: Record<string, unknown>) => void };
  }
  interface Navigator {
    globalPrivacyControl?: boolean;
  }
}

/** `ok`: this visitor's country needs no yes for an ad pixel; `consent`: it does, or the site can't tell. */
type GravityRegion = "ok" | "consent";
const REGION_SESSION_NAME = "daex.gravity.region.v1";
const REGION_URL = "/api/region";
let region: GravityRegion | null = null;
let regionLookup: Promise<GravityRegion> | null = null;

/** Local development has no `/api/region` and no real visitors. */
function isLocalDevelopment(): boolean {
  return window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1";
}

/**
 * Finds out once per browser session whether this visitor's country needs a
 * yes before an ad pixel runs (`api/region.ts`). Any failure counts as yes
 * needed, so the Pixel stays off.
 */
export function resolveGravityRegion(): Promise<GravityRegion> {
  if (region) return Promise.resolve(region);
  if (regionLookup) return regionLookup;
  regionLookup = (async (): Promise<GravityRegion> => {
    if (isLocalDevelopment()) return "ok";
    try {
      const saved = window.sessionStorage.getItem(REGION_SESSION_NAME);
      if (saved === "ok" || saved === "consent") return saved;
    } catch {
      // Asked again below.
    }
    let answer: GravityRegion = "consent";
    try {
      const response = await fetch(REGION_URL, { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(5_000) });
      const body = response.ok ? ((await response.json()) as { adConsentRequired?: unknown }) : null;
      if (body?.adConsentRequired === false) answer = "ok";
    } catch {
      answer = "consent";
    }
    try {
      window.sessionStorage.setItem(REGION_SESSION_NAME, answer);
    } catch {
      // Asked again next page load.
    }
    return answer;
  })().then((answer) => {
    region = answer;
    return answer;
  });
  return regionLookup;
}

/**
 * Ad measurement runs only with website analytics on, no Global Privacy
 * Control signal, and a country that needs no yes first (known once
 * `resolveGravityRegion` has answered; until then, off).
 */
export function gravityMeasurementAllowed(): boolean {
  if (typeof window === "undefined") return false;
  if (navigator.globalPrivacyControl === true) return false;
  if (region !== "ok") return false;
  return isMarketingAnalyticsEnabled();
}

type StoredAttribution = { v: string; at: number };

const FUTURE_SKEW_MS = 10 * 60_000;
const attributionListeners = new Set<() => void>();
let cachedStoredRaw: string | null | undefined;
let cachedStoredAttribution: GravityAttribution | null = null;

function notifyAttributionListeners(): void {
  for (const listener of attributionListeners) listener();
}

function onAttributionStorage(event: StorageEvent): void {
  if (event.key !== GRAVITY_ATTRIBUTION_STORAGE_NAME && event.key !== null) return;
  cachedStoredRaw = undefined;
  cachedStoredAttribution = null;
  notifyAttributionListeners();
}

/** Subscribes to writes, removals, and cross-tab storage updates for `daex.gravity.attribution.v1`. */
export function subscribeGravityAttribution(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  if (attributionListeners.size === 0) window.addEventListener("storage", onAttributionStorage);
  attributionListeners.add(listener);
  return () => {
    attributionListeners.delete(listener);
    if (attributionListeners.size === 0) window.removeEventListener("storage", onAttributionStorage);
  };
}

/**
 * Whether this browser currently holds a fresh Gravity ad click in `localStorage`.
 * Strictly read-only (never writes storage or cookies) and always false when website
 * analytics is off or Global Privacy Control is set.
 */
export function hasStoredGravityAttribution(nowMs = Date.now()): boolean {
  if (typeof window === "undefined") return false;
  if (navigator.globalPrivacyControl === true || !isMarketingAnalyticsEnabled()) return false;
  try {
    const raw = window.localStorage.getItem(GRAVITY_ATTRIBUTION_STORAGE_NAME);
    if (!raw) {
      cachedStoredRaw = null;
      cachedStoredAttribution = null;
      return false;
    }
    if (raw !== cachedStoredRaw) {
      cachedStoredRaw = raw;
      const parsed = JSON.parse(raw) as Partial<StoredAttribution> | null;
      cachedStoredAttribution =
        parsed && typeof parsed.v === "string" ? decodeGravityAttribution(parsed.v, nowMs) : null;
    }
    const kept = cachedStoredAttribution;
    if (!kept) return false;
    return kept.capturedAt <= nowMs + FUTURE_SKEW_MS && nowMs - kept.capturedAt <= GRAVITY_ATTRIBUTION_MAX_AGE_MS;
  } catch {
    return false;
  }
}

function readStored(nowMs: number): GravityAttribution | null {
  try {
    const raw = window.localStorage.getItem(GRAVITY_ATTRIBUTION_STORAGE_NAME);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredAttribution> | null;
    if (!parsed || typeof parsed.v !== "string") return null;
    const attribution = decodeGravityAttribution(parsed.v, nowMs);
    if (!attribution) {
      window.localStorage.removeItem(GRAVITY_ATTRIBUTION_STORAGE_NAME);
      cachedStoredRaw = null;
      cachedStoredAttribution = null;
      notifyAttributionListeners();
    }
    return attribution;
  } catch {
    return null;
  }
}

function writeStored(attribution: GravityAttribution): void {
  try {
    const stored: StoredAttribution = { v: encodeGravityAttribution(attribution), at: attribution.capturedAt };
    const raw = JSON.stringify(stored);
    window.localStorage.setItem(GRAVITY_ATTRIBUTION_STORAGE_NAME, raw);
    cachedStoredRaw = raw;
    cachedStoredAttribution = attribution;
    notifyAttributionListeners();
  } catch {
    // Without storage the click lives only as long as this page's links carry it.
  }
}

/**
 * While this cookie is set, this site's `/gr/` path (`worker/gravity.ts`)
 * forwards nothing to Gravity. A Pixel already running on an open page keeps
 * trying to send after the person turns analytics off, and Gravity offers no
 * call to stop it; this is what makes the "no" hold at once, on every open tab.
 */
export const GRAVITY_OFF_COOKIE = "daex_gr_off";

/**
 * Website analytics turned off (or Global Privacy Control): deletes the kept
 * click and stops the Pixel's sends. Also run at every page load, so an
 * earlier "no" holds for a Pixel on a tab opened before it.
 */
export function stopGravityMeasurement(): void {
  cachedStoredRaw = null;
  cachedStoredAttribution = null;
  try {
    window.localStorage.removeItem(GRAVITY_ATTRIBUTION_STORAGE_NAME);
  } catch {
    // Nothing kept.
  }
  try {
    document.cookie = `${GRAVITY_OFF_COOKIE}=1; Path=/; Max-Age=${400 * 24 * 60 * 60}; SameSite=Lax${window.location.protocol === "https:" ? "; Secure" : ""}`;
  } catch {
    // Cookies blocked: the Pixel's own cookies are blocked too.
  }
  notifyAttributionListeners();
}

/** Website analytics turned back on: `/gr/` forwards again. The Pixel still loads only where `loadGravityPixel` allows. */
export function resumeGravityMeasurement(): void {
  try {
    document.cookie = `${GRAVITY_OFF_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax${window.location.protocol === "https:" ? "; Secure" : ""}`;
  } catch {
    // Nothing set.
  }
}

/** At page load: the cookie follows the person's current choice. */
export function syncGravityMeasurementChoice(): void {
  if (navigator.globalPrivacyControl === true || !isMarketingAnalyticsEnabled()) stopGravityMeasurement();
  else if (document.cookie.split(";").some((part) => part.trim().startsWith(`${GRAVITY_OFF_COOKIE}=`))) resumeGravityMeasurement();
}

/** The same ad click: the same `grclid`, or, for a campaign-only click, every field the same. */
function sameGravityClick(kept: GravityClick, incoming: GravityClick): boolean {
  if (kept.grclid || incoming.grclid) return kept.grclid === incoming.grclid;
  return GRAVITY_CLICK_PARAMS.every((key) => kept[key] === incoming[key]);
}

/**
 * Keeps the click on this page's address, when it carries one. A newer click
 * replaces an older one; the same click seen again keeps its first time.
 */
export function captureGravityClickFromUrl(
  landing: { search: string; pathname: string } = window.location,
  nowMs = Date.now(),
): void {
  if (!gravityMeasurementAllowed()) return;
  const click = gravityClickFromSearch(landing.search);
  if (!click) return;
  const existing = readStored(nowMs);
  if (existing && sameGravityClick(existing.click, click)) return;
  const attribution = sanitizeGravityAttribution({
    click,
    capturedAt: nowMs,
    landingUrl: `${window.location.origin}${landing.pathname}`,
  }, nowMs);
  if (attribution) writeStored(attribution);
}

/**
 * Adds the Pixel's visitor and session ids and device context to the kept
 * click. Only a click this module kept counts: the Pixel's own copy carries no
 * capture time, so adopting it could bring back a click older than 30 days.
 * `getCAPIData()` is null before the Pixel loads and for a visitor it holds no
 * consent for.
 */
function refreshFromPixel(nowMs: number): GravityAttribution | null {
  const existing = readStored(nowMs);
  if (!existing) return null;
  let data: GravityCapiData = null;
  try {
    data = window.gravityPixel?.getCAPIData?.() ?? null;
  } catch {
    data = null;
  }
  if (!data || typeof data !== "object") return existing;
  const userData = data.user_data && typeof data.user_data === "object" ? data.user_data : {};
  const next = sanitizeGravityAttribution({
    click: existing.click,
    capturedAt: existing.capturedAt,
    landingUrl: existing.landingUrl ?? (typeof data.event_source_url === "string" ? data.event_source_url : undefined),
    visitorId: userData.visitor_id,
    sessionId: userData.session_id,
    clientContext: data.client_context,
  }, nowMs);
  if (!next) return existing;
  writeStored(next);
  return next;
}

/**
 * Link pages carry codes in their address (`/invite/<code>`, `/open?…`,
 * `/pair`, `/device`) and the Pixel reports page addresses, so it never loads
 * on one. The site has no link from a marketing page to them, so a Pixel
 * loaded elsewhere never follows into one.
 */
const NO_PIXEL_PATH = /^\/(?:open|pair|invite|device|_og)(?:\/|$)/i;

/**
 * Pixel extras that are on unless turned off, and that this site neither needs nor describes in its
 * privacy policy: hashing contact fields typed into forms (and `identify`), copying `window.dataLayer`
 * and other ad tags' conversion calls, and Chrome's Topics interests. Page views, engagement events and the ad click are unaffected; sign-ups reach Gravity from the account
 * server. The Pixel's browser fingerprint (`enableFingerprinting`) stays on, by the owner's choice, for
 * better matching; the privacy policy describes it. Names from Gravity's docs ("Automatic events and capture") and gr-pix.js's own defaults.
 */
const PIXEL_EXTRAS_OFF = {
  autoCaptureIdentity: false,
  hashIdentityFields: false,
  autoMirrorDataLayer: false,
  autoMirrorTags: false,
  enablePrivacySandbox: false,
} as const;

/** Loads the Pixel once, only while ad measurement is allowed and not on a link page. */
export function loadGravityPixel(): void {
  if (!gravityMeasurementAllowed() || NO_PIXEL_PATH.test(window.location.pathname)) return;
  if (document.getElementById(PIXEL_SCRIPT_ID)) return;
  window.GRAVITY_PIXEL_CONFIG = { ...(window.GRAVITY_PIXEL_CONFIG ?? {}), proxyEndpoint: PIXEL_PROXY_PATH, ...PIXEL_EXTRAS_OFF };
  // Gravity's own snippet, unminified: a queue stub first, so the `init` below waits for the async script.
  window.GravityPixelObject = "gravity";
  window.gravity =
    window.gravity ||
    Object.assign(
      function (...args: unknown[]) {
        (window.gravity!.q = window.gravity!.q || []).push(args);
      },
      { l: Date.now() },
    );
  const script = document.createElement("script");
  script.id = PIXEL_SCRIPT_ID;
  script.async = true;
  script.src = PIXEL_SCRIPT_SRC;
  script.addEventListener("load", flushDownloadsBeforePixel, { once: true });
  document.head.appendChild(script);
  window.gravity("init", GRAVITY_PIXEL_ID);
}

/**
 * At a click on a link into the web app (`webClientOrigin`): the kept click,
 * with the Pixel's latest ids, goes along as `?daex_gr=`. When this browser
 * turned website analytics off or sends Global Privacy Control, the link
 * carries `?daex_gm=0` instead, so the web app doesn't report the sign-up to
 * Gravity. Nothing otherwise.
 */
export function decorateWebClientLinkWithGravity(target: Element, webClientOrigin: string, nowMs = Date.now()): void {
  const anchor = target.closest("a[href]");
  if (!(anchor instanceof HTMLAnchorElement)) return;
  try {
    const url = new URL(anchor.href);
    if (url.origin !== new URL(webClientOrigin).origin) return;
    // Decided afresh at every click: a link decorated earlier (opened in a new tab, say) must not
    // keep a click after the person turns analytics off, nor keep their old "no" after they turn it on.
    let measure: string | null = null;
    let carried: string | null = null;
    if (navigator.globalPrivacyControl === true || !isMarketingAnalyticsEnabled()) {
      // The person's own "no" here goes along, so the web app doesn't mark the sign-up for Gravity either.
      measure = "0";
    } else if (gravityMeasurementAllowed()) {
      const attribution = refreshFromPixel(nowMs);
      carried = attribution ? encodeGravityAttribution(attribution) : null;
    }
    if (carried === null && url.searchParams.get(GRAVITY_MEASURE_PARAM) === measure && !url.searchParams.has(GRAVITY_ATTRIBUTION_PARAM) && !url.searchParams.has(GRAVITY_LINK_TIME_PARAM)) return;
    if (measure === null) url.searchParams.delete(GRAVITY_MEASURE_PARAM);
    else url.searchParams.set(GRAVITY_MEASURE_PARAM, measure);
    if (carried === null) {
      url.searchParams.delete(GRAVITY_ATTRIBUTION_PARAM);
      url.searchParams.delete(GRAVITY_LINK_TIME_PARAM);
    } else {
      url.searchParams.set(GRAVITY_ATTRIBUTION_PARAM, carried);
      // When this link was made: only a link made after the web app took a "no" lifts it.
      url.searchParams.set(GRAVITY_LINK_TIME_PARAM, String(nowMs));
    }
    anchor.href = url.toString();
  } catch {
    // The link goes as it was.
  }
}

/** Once the Pixel has had time to load, the kept click picks up its ids for the sign-in hop. */
export function refreshGravityAttributionSoon(): () => void {
  const id = window.setTimeout(() => {
    if (gravityMeasurementAllowed()) refreshFromPixel(Date.now());
  }, 4_000);
  return () => window.clearTimeout(id);
}

/**
 * A click on a download button, as the Pixel's own `file_download` engagement event (the Pixel only
 * finds one itself on a link that ends in a file name, and the site's are `/download/<platform>`).
 * Like X's "Download", it waits for the site's check that the visitor is a person (clicks before it
 * count once), and asks again whether ad measurement is allowed just before sending.
 */
let downloadWaiting = false;

/** Download clicks made before the Pixel script has loaded, sent when it loads (a few at most). */
const downloadsBeforePixel: string[] = [];

function sendGravityDownload(cta: string): void {
  if (!gravityMeasurementAllowed()) return;
  const track = window.gravityPixel?.track;
  if (!track) {
    if (downloadsBeforePixel.length < 5) downloadsBeforePixel.push(cta);
    return;
  }
  try {
    track("file_download", { cta, file_name: cta });
  } catch {
    // The Pixel's own failure never breaks the click.
  }
}

function flushDownloadsBeforePixel(): void {
  for (const cta of downloadsBeforePixel.splice(0)) sendGravityDownload(cta);
}

export function trackGravityDownload(cta: string): void {
  if (!gravityMeasurementAllowed()) return;
  if (isMarketingVisitorVerified()) return sendGravityDownload(cta);
  if (downloadWaiting) return;
  downloadWaiting = true;
  const off = onMarketingVisitorVerified(() => {
    off();
    downloadWaiting = false;
    sendGravityDownload(cta);
  });
}
