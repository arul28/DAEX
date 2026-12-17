import { cloudCatalogOf, cloudPlanIdOf, type CloudAccountState, type CloudPlanFacts, type CloudPlanId } from "../../../../shared/adeCloud";
import { cloudAdsViewOf, cloudPricingOf, cloudRateNumber, cloudTierRateNowMilli, type CloudRatePair } from "../../../../shared/cloudAdPriceWords";
import { cloudMacOfferOf, cloudMacRatePair } from "../../../../shared/cloudMac";
import { cloudTiers } from "../../../../shared/cloudTiers";
import { cloudUnitWords } from "../../../../shared/cloudUnitWords";
import { BRAND } from "../../../../shared/brand";

/**
 * The plan cards' words, as the website's pricing page says them
 * (`apps/web/src/lib/pricingView.ts` `planCardFacts`): what is always free,
 * then what the month's credits could buy. Every rate is the server
 * catalog's, at the price this account pays now; only the credits part
 * follows the ads switch.
 */
export type CloudPlanCardWords = {
  alwaysFree: (plan: CloudPlanId) => string[];
  /** One machine each for the whole month's credits ("62 hrs of Medium Linux"): alternatives, never a sum. */
  examples: (plan: CloudPlanId, facts: Pick<CloudPlanFacts, "includedMilli">) => string[];
  /** Small uses credits on the Free plan at the price now. */
  freeSmallCharges: boolean;
  /** "Credits pay for time on bigger machines: 8 an hour on Medium Linux, 4 a minute on a Cloud Mac or iPhone." */
  creditMeaning: string;
};

const whole = (value: number): string => Math.floor(value + 1e-9).toLocaleString("en-US");

export function cloudPlanCardWords(account: CloudAccountState): CloudPlanCardWords {
  const catalog = cloudCatalogOf(account);
  const words = cloudUnitWords(account);
  const view = cloudAdsViewOf(account);
  const priced = cloudPricingOf(account) != null;
  const tiers = cloudTiers(catalog);
  const rateNow = (pair: CloudRatePair) => cloudTierRateNowMilli({ multiplierMilli: pair.fullMilli, adMultiplierMilli: pair.adMilli }, view);

  const medium = tiers.find((tier) => tier.id === "medium");
  const mediumRate = medium ? cloudTierRateNowMilli(medium, view) : 0;
  const macOffer = cloudMacOfferOf(account);
  const macRate = macOffer ? rateNow(cloudMacRatePair(macOffer)) : 0;
  // The iPhone shows only to an account that has it.
  const phoneRate = account.phone?.access !== "on" ? 0 : catalog.phone
    ? rateNow({ fullMilli: catalog.phone.milliPerMinute, adMilli: catalog.phone.adMilliPerMinute })
    : words.phoneMilliPerMinute;

  // Free's Small, for a viewer on any plan. An older server sends no `freeSmallMilli`: only a Free viewer's own catalog has it.
  const smallFull = catalog.freeSmallMilli
    ?? (cloudPlanIdOf(account) === "free" ? tiers.find((tier) => tier.id === "small")?.multiplierMilli ?? null : null);
  const smallRate = view?.available && view.on ? 0 : smallFull ?? 0;

  const small = "Unlimited Small Linux hours";
  const freeSmallLine = (): string | null => {
    if (priced) {
      if (smallFull === 0) return small;
      return view?.available ? `${small}, with ads on` : null;
    }
    // Before Pricing v3: where the ad switch reaches the account, sponsored cards keep Small free, in the US only.
    if (!account.sponsored) return small;
    return account.sponsored.smallOutsideUS ? null : `${small}, with sponsored cards on`;
  };

  const minutes: Array<{ rate: number; name: string }> = macRate > 0 && macRate === phoneRate
    ? [{ rate: macRate, name: "Cloud Mac or iPhone" }]
    : [{ rate: macRate, name: "Cloud Mac" }, { rate: phoneRate, name: "Cloud iPhone" }].filter((entry) => entry.rate > 0);

  const meaning = [
    ...(mediumRate > 0 ? [`${cloudRateNumber(mediumRate, words)} an hour on Medium Linux`] : []),
    ...minutes.map((entry) => `${cloudRateNumber(entry.rate, words)} a minute on a ${entry.name}`),
  ];
  return {
    alwaysFree: (plan) => {
      const line = plan === "free" ? freeSmallLine() : small;
      return [...(line ? [line] : []), `${BRAND.NAME} on your own computers, forever`];
    },
    examples: (plan, { includedMilli }) => [
      ...(plan === "free" && smallRate > 0 ? [`${whole(includedMilli / smallRate)} hrs of Small Linux`] : []),
      ...(mediumRate > 0 ? [`${whole(includedMilli / mediumRate)} hrs of Medium Linux`] : []),
      ...minutes.map((entry) => `${whole(includedMilli / entry.rate)} min of ${entry.name}`),
    ],
    freeSmallCharges: smallRate > 0,
    creditMeaning: `Credits pay for time on bigger machines: ${meaning.join(", ")}.${smallRate > 0 ? ` On Free, Small Linux uses ${cloudRateNumber(smallRate, words)} an hour.` : ""}`,
  };
}
