import { useState } from "react";
import { useLivePricing } from "../../lib/pricingView";
import { MARKETING_FEATURES, type MarketingScreen } from "../../lib/marketingAnalytics";
import { captureMarketingFeature } from "../../lib/marketingAnalyticsBrowser";

/** Each plan's scout, on its card and in the plan switch. */
export const PLAN_SCOUTS: Record<string, string> = {
  free: "/images/redesign/art/owl.webp",
  plus: "/images/redesign/art/fox.webp",
  pro: "/images/redesign/art/penguin.webp",
  max: "/images/redesign/r4/pricing-bear.webp",
};

// A comparison, independent of the account's billing preference. Defaults to
// ad-supported pricing where available so visitors immediately see the lower rates.
const seen = new Set<boolean>();
export function useRateComparison(screen: MarketingScreen) {
  const pricing = useLivePricing();
  const [ads, select] = useState(true);
  const view = (ads && pricing.withAds) || pricing.full;
  function choose(on: boolean) {
    if (view.withAds === on) return;
    select(on);
    if (!seen.has(on)) {
      seen.add(on);
      captureMarketingFeature(on ? MARKETING_FEATURES.CHOOSE_AD_PRICES : MARKETING_FEATURES.CHOOSE_NO_ADS_PRICES, screen);
    }
  }
  const toggle = pricing.withAds?.ads && (
    <div className="switcher" role="group" aria-label="Compare cloud rates" data-ade-analytics-quiet>
      <button aria-pressed={view.withAds} onClick={() => choose(true)}>
        With ads <small>−{pricing.withAds.ads.discountPct}%</small>
      </button>
      <button aria-pressed={!view.withAds} onClick={() => choose(false)}>
        No ads
      </button>
    </div>
  );
  return { pricing, view, toggle };
}
