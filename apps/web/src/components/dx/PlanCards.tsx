import { PlanCard, PlanCardGrid } from "../../../../desktop/src/shared/planCards/PlanCards";
import { planCardModel } from "../../../../desktop/src/shared/planCards/planCardModel";
import { cn } from "../../lib/cn";
import type { PricingPlan } from "../../lib/cloudPricing";
import { planCardInputs, type PricingView } from "../../lib/pricingView";
import { PLAN_CTAS, planHref } from "../../lib/planLinks";
import { PLAN_SCOUTS } from "./rateComparison";

/** The four plans, on `/pricing` and the home page: the desktop's own cards (`shared/planCards`) in the site's colours. */
export function SitePlanCards({ view, position }: { view: PricingView; position: string }) {
  const { plans, terms } = planCardInputs(view);
  return (
    <div className="site-plans">
      <PlanCardGrid columns={plans.length}>
        {plans.map((plan) => {
          const id = plan.id as PricingPlan["id"];
          const featured = id === "pro";
          const cta = PLAN_CTAS[id];
          return (
            <PlanCard
              key={id}
              plan={planCardModel(plan, terms)}
              className="dx-glide dx-lift"
              flags={{ featured }}
              art={PLAN_SCOUTS[id] ? <img src={PLAN_SCOUTS[id]} alt="" aria-hidden width={36} height={36} loading="lazy" decoding="async" /> : null}
              tag={featured ? <span className="site-plan-tag">Popular</span> : null}
              action={
                <a
                  href={planHref(id)}
                  target="_blank"
                  rel="noreferrer"
                  data-ade-analytics-cta={cta.cta}
                  data-ade-analytics-position={position}
                  className={cn("dx-btn w-full", featured ? "dx-btn-violet" : "dx-btn-line")}
                >
                  {cta.label}
                </a>
              }
            />
          );
        })}
      </PlanCardGrid>
    </div>
  );
}
