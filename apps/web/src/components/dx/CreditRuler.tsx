import { useState } from "react";
import { PRICING_PLANS, formatCount, type PricingPlan } from "../../lib/cloudPricing";
import { useLivePricing, adPriceRuleSentence } from "../../lib/pricingView";
import { MARKETING_FEATURES, type MarketingScreen } from "../../lib/marketingAnalytics";
import { captureMarketingFeature } from "../../lib/marketingAnalyticsBrowser";
import { Container, Sheet } from "./Section";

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
    <div className="switcher" role="group" aria-label="Compare cloud rates">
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

export function CreditRuler({ comparison }: { comparison: ReturnType<typeof useRateComparison> }) {
  const { view, toggle } = comparison;
  const [plan, setPlan] = useState<PricingPlan>(PRICING_PLANS[0] ?? { id: "free", name: "Free", priceUsd: 0, hours: 50, computerLimit: 2, idleDays: 3 });
  const [linux, setLinux] = useState(40);
  const [mac, setMac] = useState(50);
  const total = view.credits(plan.hours);
  const desktop = Math.round((total * linux) / 100);
  const build = view.mac ? Math.round(((total - desktop) * mac) / 100) : 0;
  const share = { medium: desktop, mac: build, iphone: total - desktop - build };
  const machines = view.machines.filter((m) => m.id in share);
  return (
    <Sheet tone="char" id="credits">
      <Container className="split chapter">
        <div className="story dx-glide" data-from="left">
          <h2 className="dx-h2">
            Split your <span className="dx-accent">cloud credits</span>
          </h2>
          <p>
            Adjust each machine’s share to see how long it can run. Sleeping machines use zero credits.
          </p>
          {toggle}
          {view.withAds && view.ads && <small>{adPriceRuleSentence(view.ads)}</small>}
        </div>
        <div className="ruler dx-glide" data-from="right">
          <div className="switcher" role="group" aria-label="Monthly credits by plan">
            {PRICING_PLANS.map((p) => (
              <button key={p.id} onClick={() => setPlan(p)} aria-pressed={plan.id === p.id}>
                {p.name}
              </button>
            ))}
          </div>
          <h3>
            {view.creditsLabel(total)} <small>/ month</small>
          </h3>
          <div className="scale-line">
            {Object.entries(share).map(([id, amount]) => (
              <span key={id} data-unit={id} style={{ width: (amount / total) * 100 + "%" }} />
            ))}
          </div>
          <div aria-live="polite" className="allocations">
            {machines.map((m) => {
              const amount = share[m.id as keyof typeof share];
              const time = view.timeOn((plan.hours * amount) / total, m);
              return (
                <div key={m.id}>
                  <i data-unit={m.id} />
                  {m.id === "medium" ? "Medium Linux" : m.id === "mac" ? "Cloud Mac" : "Cloud iPhone"}
                  <strong>
                    {formatCount(time)} {m.per === "hour" ? "hr" : "min"}
                  </strong>
                  <small>{formatCount(amount)} credits</small>
                </div>
              );
            })}
          </div>
          <label>
            Linux share{" "}
            <input type="range" value={linux} aria-valuetext={desktop + " credits"} onChange={(e) => setLinux(+e.target.value)} />
          </label>
          {view.mac && (
            <label>
              Mac share of the rest{" "}
              <input
                type="range"
                disabled={linux === 100}
                value={mac}
                aria-valuetext={build + " credits"}
                onChange={(e) => setMac(+e.target.value)}
              />
            </label>
          )}
          <small>
            Whole hours and minutes at {view.withAds ? "ad-supported" : "standard"} rates. Unused credits stay in the pool until the
            monthly reset.
          </small>
        </div>
      </Container>
    </Sheet>
  );
}
