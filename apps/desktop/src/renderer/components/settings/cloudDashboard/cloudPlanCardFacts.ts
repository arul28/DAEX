import { CLOUD_PLAN_LABELS, cloudCatalogOf, cloudExtraHourCentsOf, cloudPlanIdOf, type CloudAccountState, type CloudPlanFacts, type CloudPlanId } from "../../../../shared/adeCloud";
import { cloudAdsViewOf, cloudPricingOf, cloudTierRateNowMilli, type CloudRatePair } from "../../../../shared/cloudAdPriceWords";
import { cloudMacOfferOf, cloudMacRatePair } from "../../../../shared/cloudMac";
import { cloudTiers } from "../../../../shared/cloudTiers";
import { cloudUnitWords } from "../../../../shared/cloudUnitWords";
import type { PlanCardPlan, PlanCardRates } from "../../../../shared/planCards/planCardModel";

/** This account's rates for the shared plan cards (`shared/planCards`): the server catalog's, at the price it pays now. */
export function cloudPlanCardRates(account: CloudAccountState): PlanCardRates {
  const catalog = cloudCatalogOf(account);
  const words = cloudUnitWords(account);
  const view = cloudAdsViewOf(account);
  const tiers = cloudTiers(catalog);
  const rateNow = (pair: CloudRatePair) => cloudTierRateNowMilli({ multiplierMilli: pair.fullMilli, adMultiplierMilli: pair.adMilli }, view);

  const medium = tiers.find((tier) => tier.id === "medium");
  const macOffer = cloudMacOfferOf(account);
  // Free's Small, for a viewer on any plan. An older server sends no `freeSmallMilli`: only a Free viewer's own catalog has it.
  const smallFull = catalog.freeSmallMilli
    ?? (cloudPlanIdOf(account) === "free" ? tiers.find((tier) => tier.id === "small")?.multiplierMilli ?? null : null);

  const freeSmall = (): PlanCardRates["freeSmall"] => {
    if (cloudPricingOf(account) != null) {
      if (smallFull === 0) return "always";
      return view?.available ? "ads" : "never";
    }
    // Before Pricing v3: where the ad switch reaches the account, sponsored cards keep Small free, in the US only.
    if (!account.sponsored) return "always";
    return account.sponsored.smallOutsideUS ? "never" : "sponsored";
  };

  return {
    scale: words.scale,
    mediumMilli: medium ? cloudTierRateNowMilli(medium, view) : 0,
    macMilli: macOffer ? rateNow(cloudMacRatePair(macOffer)) : 0,
    // The iPhone shows only to an account that has it.
    phoneMilli: account.phone?.access !== "on" ? 0 : catalog.phone
      ? rateNow({ fullMilli: catalog.phone.milliPerMinute, adMilli: catalog.phone.adMilliPerMinute })
      : words.phoneMilliPerMinute,
    freeSmallMilli: view?.available && view.on ? 0 : smallFull ?? 0,
    freeSmall: freeSmall(),
  };
}

/** A plan for the shared card; `includedMilli` differs from the catalog's for an account on old terms. */
export function cloudPlanCardPlan(account: CloudAccountState, id: CloudPlanId, facts: CloudPlanFacts, includedMilli = facts.includedMilli): PlanCardPlan {
  return { id, name: CLOUD_PLAN_LABELS[id], priceUsd: facts.priceUsd ?? 0, includedMilli, extraCents: cloudExtraHourCentsOf(id, cloudCatalogOf(account)) };
}
