/**
 * X (Twitter) ads conversions. Each conversion event has its own oct.js
 * website tag id, set at build time; an unset id sends nothing for that event:
 *  - `VITE_X_PIXEL_SITE_VISIT`: a visit's landing page view;
 *  - `VITE_X_PIXEL_DOWNLOAD`: a download button (`X_DOWNLOAD_CTAS`).
 * The "Sign up" conversion (`VITE_X_PIXEL_SIGNUP`) is sent by the web app when
 * an account is made (apps/desktop/src/renderer/webclient/account/xSignupConversion.ts).
 *
 * oct.js loads once the visit is a person's and analytics is on (`warmXConversions`,
 * so a download click finds it ready), or on the first conversion. Consent
 * and the person check are the caller's (`marketingAnalyticsBrowser.ts`, the
 * same rules as its PostHog events); `allowed` is asked again just before
 * each send, so an opt-out while oct.js loads still sends nothing.
 */
import { MARKETING_CTA_LABELS, type MarketingCtaLabel } from "./marketingAnalytics";

const OCT_SRC = "https://platform.twitter.com/oct.js";
const X_TAG_ID = /^[a-z0-9]{1,16}$/i;

/** The download buttons that count as X's "Download" conversion. */
export const X_DOWNLOAD_CTAS: ReadonlySet<MarketingCtaLabel> = new Set([
  MARKETING_CTA_LABELS.DOWNLOAD_MAC,
  MARKETING_CTA_LABELS.DOWNLOAD_WINDOWS,
  MARKETING_CTA_LABELS.DOWNLOAD_LINUX,
  MARKETING_CTA_LABELS.DOWNLOAD_MAC_ARM64,
  MARKETING_CTA_LABELS.DOWNLOAD_WINDOWS_X64,
  MARKETING_CTA_LABELS.DOWNLOAD_IOS,
  MARKETING_CTA_LABELS.DOWNLOAD_ON_IPHONE,
]);

type TrackPid = (pid: string, options: { tw_sale_amount: number; tw_order_quantity: number }) => void;

declare global {
  interface Window {
    twttr?: { conversion?: { trackPid?: TrackPid } };
  }
}

function tagId(value: string | undefined): string | null {
  const id = value?.trim() ?? "";
  return X_TAG_ID.test(id) ? id : null;
}

const SITE_VISIT_TAG = tagId(import.meta.env.VITE_X_PIXEL_SITE_VISIT as string | undefined);
const DOWNLOAD_TAG = tagId(import.meta.env.VITE_X_PIXEL_DOWNLOAD as string | undefined);

let octLoad: Promise<TrackPid | null> | null = null;

function loadOct(): Promise<TrackPid | null> {
  if (octLoad) return octLoad;
  octLoad = new Promise((resolve) => {
    const script = document.createElement("script");
    script.src = OCT_SRC;
    script.async = true;
    script.onload = () => resolve(window.twttr?.conversion?.trackPid ?? null);
    // A content blocker: no conversions this page load.
    script.onerror = () => resolve(null);
    document.head.appendChild(script);
  });
  return octLoad;
}

function track(id: string | null, allowed: () => boolean): void {
  if (!id || typeof document === "undefined") return;
  void loadOct().then((trackPid) => {
    if (!allowed()) return;
    try {
      trackPid?.(id, { tw_sale_amount: 0, tw_order_quantity: 0 });
    } catch {
      // X's script failing never affects the page.
    }
  });
}

export function hasXSiteVisitTag(): boolean {
  return SITE_VISIT_TAG !== null;
}

/** Whether `label` sends X's "Download" conversion (a download button, with its tag set). */
export function isXDownloadCta(label: MarketingCtaLabel): boolean {
  return DOWNLOAD_TAG !== null && X_DOWNLOAD_CTAS.has(label);
}

/** Loads oct.js ahead of a conversion, when any tag is set. */
export function warmXConversions(): void {
  if ((SITE_VISIT_TAG || DOWNLOAD_TAG) && typeof document !== "undefined") void loadOct();
}

export function trackXSiteVisit(allowed: () => boolean): void {
  track(SITE_VISIT_TAG, allowed);
}

export function trackXDownload(allowed: () => boolean): void {
  track(DOWNLOAD_TAG, allowed);
}
