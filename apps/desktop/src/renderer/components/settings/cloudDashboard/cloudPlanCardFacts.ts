import { CLOUD_PLAN_LABELS, cloudCatalogOf, cloudExtraHourCentsOf, cloudPlanIdOf, type CloudAccountState, type CloudPlanFacts, type CloudPlanId } from "../../../../shared/adeCloud";
import { cloudAdsViewOf, cloudPricingOf } from "../../../../shared/cloudAdPriceWords";
import { cloudTiers } from "../../../../shared/cloudTiers";
import { cloudUnitWords } from "../../../../shared/cloudUnitWords";
import type { PlanCardPlan, PlanCardTerms } from "../../../../shared/planCards/planCardModel";

/** When Small is free on Free, for this account. */
function freeSmallOf(account: CloudAccountState): PlanCardTerms["freeSmall"] {
  if (cloudPricingOf(account) != null) {
    const catalog = cloudCatalogOf(account);
    // For a viewer on any plan. An older server sends no `freeSmallMilli`: only a Free viewer's own catalog has it.
    const full = catalog.freeSmallMilli
      ?? (cloudPlanIdOf(account) === "free" ? cloudTiers(catalog).find((tier) => tier.id === "small")?.multiplierMilli ?? null : null);
    if (full === 0) return "always";
    return cloudAdsViewOf(account)?.available ? "ads" : "never";
  }
  // Before Pricing v3: where the ad switch reaches the account, sponsored cards keep Small free, in the US only.
  if (!account.sponsored) return "always";
  return account.sponsored.smallOutsideUS ? "never" : "sponsored";
}

/** This account's terms for the shared plan cards (`shared/planCards`). */
export function cloudPlanCardTerms(account: CloudAccountState): PlanCardTerms {
  return { scale: cloudUnitWords(account).scale, freeSmall: freeSmallOf(account) };
}

/** A plan for the shared card; `includedMilli` differs from the catalog's for an account on old terms. */
export function cloudPlanCardPlan(account: CloudAccountState, id: CloudPlanId, facts: CloudPlanFacts, includedMilli = facts.includedMilli): PlanCardPlan {
  return { id, name: CLOUD_PLAN_LABELS[id], priceUsd: facts.priceUsd ?? 0, includedMilli, extraCents: cloudExtraHourCentsOf(id, cloudCatalogOf(account)) };
}
