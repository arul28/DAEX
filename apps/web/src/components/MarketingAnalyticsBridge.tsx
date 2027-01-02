import { useEffect, useLayoutEffect, useRef } from "react";

/** A layout effect in the browser; nothing during the prerender (`entry-server.tsx`). */
const useBrowserLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;
import { useLocation } from "react-router-dom";

import {
  isMarketingLinkScreen,
  MARKETING_CTA_LABELS,
  normalizeMarketingScreen,
  routeMarketingAnalyticsClick,
  type MarketingCtaLabel,
} from "../lib/marketingAnalytics";
import {
  captureMarketingAppOpened,
  captureMarketingCta,
  captureMarketingFeature,
  captureMarketingLink,
  captureMarketingScreen,
  captureUnhandledRejection,
  captureWindowError,
  installMarketingAnalyticsPreferenceApi,
  isMarketingAnalyticsEnabled,
  isMarketingVisitorVerified,
  onMarketingAnalyticsPreferenceChange,
  onMarketingVisitorVerified,
} from "../lib/marketingAnalyticsBrowser";
import { markMarketingReplayRoute, syncMarketingReplay } from "../lib/marketingReplay";
import { trackMarketingPage } from "../lib/marketingEngagement";
import { LINKS } from "../lib/links";
import { decorateWebClientLink } from "../lib/signupSource";
import {
  captureGravityClickFromUrl,
  decorateWebClientLinkWithGravity,
  loadGravityPixel,
  refreshGravityAttributionSoon,
  resolveGravityRegion,
  resumeGravityMeasurement,
  stopGravityMeasurement,
  syncGravityMeasurementChoice,
  trackGravityDownload,
} from "../lib/gravityPixel";
import { X_DOWNLOAD_CTAS } from "../lib/xConversions";

/** Download buttons Gravity hears about: X's set plus the install dialog's other installers (X's set stays X's). */
const GRAVITY_DOWNLOAD_CTAS: ReadonlySet<MarketingCtaLabel> = new Set([
  ...X_DOWNLOAD_CTAS,
  MARKETING_CTA_LABELS.DOWNLOAD_MAC_X64,
  MARKETING_CTA_LABELS.DOWNLOAD_LINUX_X64_DEB,
  MARKETING_CTA_LABELS.DOWNLOAD_LINUX_ARM64_DEB,
  MARKETING_CTA_LABELS.DOWNLOAD_LINUX_X64_APPIMAGE,
  MARKETING_CTA_LABELS.DOWNLOAD_LINUX_ARM64_APPIMAGE,
]);

/** Session replay starts once the page is idle, so the SDK never competes with first paint. */
function whenIdle(run: () => void, timeout = 5_000): () => void {
  if (typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(run, { timeout });
    return () => window.cancelIdleCallback(id);
  }
  const id = window.setTimeout(run, Math.min(timeout, 2_000));
  return () => window.clearTimeout(id);
}

export function MarketingAnalyticsBridge() {
  const location = useLocation();
  const appOpenedSent = useRef(false);

  useEffect(() => {
    installMarketingAnalyticsPreferenceApi();
    // Gravity ad measurement (`gravityPixel.ts`), once the visitor's region is known: the click on the
    // landing URL first (read now, before any navigation changes it), then the Pixel.
    const landing = { search: window.location.search, pathname: window.location.pathname };
    syncGravityMeasurementChoice();
    let gravityStopped = false;
    let cancelGravityRefresh = () => {};
    void resolveGravityRegion().then(() => {
      if (gravityStopped) return;
      captureGravityClickFromUrl(landing);
      loadGravityPixel();
      cancelGravityRefresh = refreshGravityAttributionSoon();
    });
    // Returning visitors are already human-verified, so start replay promptly after
    // first paint while opening events wait briefly for `$session_id`.
    const cancelReplayStart = whenIdle(syncMarketingReplay, isMarketingVisitorVerified() ? 500 : 5_000);
    const offPreference = onMarketingAnalyticsPreferenceChange((enabled) => {
      syncMarketingReplay();
      if (enabled) {
        resumeGravityMeasurement();
        loadGravityPixel();
      } else stopGravityMeasurement();
    });
    // Replay waits for a person (link scanners load pages too), then starts.
    const offVerified = onMarketingVisitorVerified(syncMarketingReplay);

    const onClick = (event: MouseEvent) => {
      if (!(event.target instanceof Element)) return;
      // A link into the web app carries the first-touch slug, for a sign-up there.
      decorateWebClientLink(event.target, LINKS.webClient, isMarketingAnalyticsEnabled());
      // …and the Gravity ad click that brought this visitor, for that sign-up.
      decorateWebClientLinkWithGravity(event.target, LINKS.webClient);
      routeMarketingAnalyticsClick(event.target, window.location.pathname, {
        captureCta: (ctaLabel, screen, position) => {
          captureMarketingCta(ctaLabel, screen, position);
          if (GRAVITY_DOWNLOAD_CTAS.has(ctaLabel)) trackGravityDownload(ctaLabel);
        },
        captureFeature: captureMarketingFeature,
        captureLink: captureMarketingLink,
      }, window.location.href);
    };
    const onError = (event: ErrorEvent) => {
      if (typeof event.message === "string" && event.message.startsWith("ResizeObserver loop")) return;
      captureWindowError();
    };
    const onUnhandledRejection = () => captureUnhandledRejection();

    document.addEventListener("click", onClick, { capture: true });
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onUnhandledRejection);
    return () => {
      gravityStopped = true;
      cancelGravityRefresh();
      cancelReplayStart();
      offPreference();
      offVerified();
      document.removeEventListener("click", onClick, { capture: true });
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onUnhandledRejection);
    };
  }, []);

  // A visit that starts on a link page (no Pixel there) and moves on inside the site gets the Pixel
  // on the first page that allows it. `loadGravityPixel` checks the page, the person's choice and
  // the region, and loads once.
  useEffect(() => {
    let stale = false;
    void resolveGravityRegion().then(() => {
      if (!stale) loadGravityPixel();
    });
    return () => {
      stale = true;
    };
  }, [location.pathname]);

  // A layout effect, so /open and /pair are marked for text masking before the
  // recorder sees their content.
  useBrowserLayoutEffect(() => {
    markMarketingReplayRoute(location.pathname);
  }, [location.pathname]);

  useEffect(() => {
    const screen = normalizeMarketingScreen(location.pathname);
    if (!screen) return;
    // The visit counts once per page load, on the first page that is not a
    // link page (/open, /pair, /invite): scanners that only load a link page
    // send the screen view alone.
    if (!appOpenedSent.current && !isMarketingLinkScreen(screen)) {
      appOpenedSent.current = true;
      captureMarketingAppOpened(screen);
    }
    captureMarketingScreen(screen);
    return trackMarketingPage(screen);
  }, [location.pathname]);

  return null;
}
