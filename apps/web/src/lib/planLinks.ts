import { LINKS } from "./links";
import { MARKETING_CTA_LABELS, type MarketingCtaLabel } from "./marketingAnalytics";
import type { PricingPlan } from "./cloudPricing";
import { CLOUD_SIGNUP_ENTRY } from "./signupSource";

type CloudPlanId = PricingPlan["id"];

/** The web app, signed out: its sign-in card makes the account, and the free plan's cloud computer comes with it. */
export const CLOUD_SIGNUP_HREF = `${LINKS.webClient}/?daex_entry=${CLOUD_SIGNUP_ENTRY}`;

/** Each plan's button words and the CTA it records, on the home page and `/pricing` alike. */
export const PLAN_CTAS: Record<CloudPlanId, { label: string; cta: MarketingCtaLabel }> = {
  free: { label: "Start free", cta: MARKETING_CTA_LABELS.CHOOSE_PLAN_FREE },
  plus: { label: "Get Plus", cta: MARKETING_CTA_LABELS.CHOOSE_PLAN_PLUS },
  pro: { label: "Get Pro", cta: MARKETING_CTA_LABELS.CHOOSE_PLAN_PRO },
  max: { label: "Get Max", cta: MARKETING_CTA_LABELS.CHOOSE_PLAN_MAX },
};

/** The web app at that plan: free goes straight to the main workspace; paid plans open DAEX Cloud settings (`?cloudPlan=`). */
export function planHref(plan: CloudPlanId): string {
  if (plan === "free") return CLOUD_SIGNUP_HREF;
  return `${LINKS.webClient}/?cloudPlan=${plan}`;
}
