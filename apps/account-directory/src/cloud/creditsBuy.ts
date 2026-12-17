import type { CloudPricingState } from "./contract";
import { adsCountryHas, type GravityEnv } from "./gravity";
import { pricingAccountState, publicPricing } from "./adPrice";
import { knowsPricingV3 } from "./http";
import { PHONE_CREDIT_MILLI_PER_MINUTE } from "./credits";
import { macReaches } from "./macSwitch";
import { phoneAccess, phoneAccessSetting } from "./phones";
import { CREDIT_SCALE, MAC_MILLI_PER_MINUTE, PHONE_MILLI_PER_MINUTE_V3, adRateMilli, cloudSizeForTier, v3FullRateMilli } from "./plans";
import { sponsoredRequester } from "./sponsoredConsent";
import { reportCloudFailure, type AccountRow, type CloudEnv } from "./store";

/**
 * What an amount of credits buys, in one sentence for every app and the
 * website (a promo code's reward, README "Referrals and the free plan"): the
 * person's own rates now, never a number typed by hand. With ads on, the price
 * with ads, and the sentence says so; else the full price.
 */
export type CreditsBuyTerms = { v3: boolean; adDiscountPct: number | null; phone: boolean; mac: boolean };

/** Pure. "About 75 min of Cloud Mac or iPhone, or 37 hours on Medium Linux, with ads on." Rounded down; null when it buys nothing to name. */
export function creditsBuyLine(milli: number, { v3, adDiscountPct, phone, mac }: CreditsBuyTerms): string | null {
  const withAds = v3 && adDiscountPct != null && adDiscountPct > 0;
  const rate = (full: number): number => (withAds ? adRateMilli(full, adDiscountPct) : full);
  const medium = cloudSizeForTier("medium")?.multiplierMilli ?? 0;
  const hours = medium > 0 ? Math.floor(milli / rate(v3 ? v3FullRateMilli(medium) : medium)) : 0;
  const devices = [
    ...(mac ? [{ name: "Mac", rate: rate(MAC_MILLI_PER_MINUTE) }] : []),
    ...(phone ? [{ name: "iPhone", rate: rate(v3 ? PHONE_MILLI_PER_MINUTE_V3 : PHONE_CREDIT_MILLI_PER_MINUTE) }] : []),
  ];
  // The dearer of the two, so the minutes hold for both.
  const minutes = devices.length ? Math.floor(milli / Math.max(...devices.map((device) => device.rate))) : 0;
  const parts = [
    ...(minutes > 0 ? [`${minutes.toLocaleString("en-US")} min of Cloud ${devices.map((device) => device.name).join(" or ")}`] : []),
    ...(hours > 0 ? [`${hours.toLocaleString("en-US")} ${hours === 1 ? "hour" : "hours"} on Medium Linux`] : []),
  ];
  return parts.length ? `About ${parts.join(", or ")}${withAds ? ", with ads on" : ""}.` : null;
}

/** An account's terms, from its pricing state (undefined while Pricing v3 doesn't reach it). */
export const accountBuyTerms = (pricing: CloudPricingState | undefined, phone: boolean, mac: boolean): CreditsBuyTerms => ({
  v3: pricing !== undefined,
  adDiscountPct: pricing?.ads.available && pricing.ads.on ? pricing.ads.discountPct : null,
  phone,
  mac,
});

/** For a signed-in account, outside the account read (which has the terms already). Null when they can't be read. */
export async function accountCreditsBuy(env: CloudEnv, account: AccountRow, request: Request, milli: number, now: number): Promise<string | null> {
  try {
    const who = sponsoredRequester(request);
    const gravity = env as GravityEnv;
    const [priced, phone, mac] = await Promise.all([
      pricingAccountState(gravity, account, [], who, adsCountryHas(gravity, who.country), knowsPricingV3(request), now),
      phoneAccess(env, account.user_id),
      macReaches(env, account.user_id),
    ]);
    return creditsBuyLine(milli, accountBuyTerms(priced?.state, phone.access === "on", mac));
  } catch (error) {
    reportCloudFailure("cloud.promo.buys_failed", { userId: account.user_id, message: error instanceof Error ? error.message : "unknown" }, "cloud-promo-codes");
    return null;
  }
}

/**
 * A promo code's reward for a visitor with no account yet: the amount as a new
 * account's app shows it, and what it buys at a new Free account's rates where
 * the request comes from. Empty when the rates can't be read.
 */
export async function visitorPromoReward(env: CloudEnv, request: Request, milli: number): Promise<{ credits?: number; buys?: string }> {
  try {
    const pricing = await publicPricing(env as GravityEnv, request);
    const ads = pricing.pricingV3 ? pricing.ads : null;
    const buys = creditsBuyLine(milli, {
      v3: pricing.pricingV3,
      adDiscountPct: ads?.startsOn ? ads.discountPct : null,
      phone: phoneAccessSetting(env) === "all",
      mac: pricing.pricingV3 && pricing.mac === true,
    });
    return { credits: Math.round((milli / 1000) * (pricing.pricingV3 ? CREDIT_SCALE : 1)), ...(buys ? { buys } : {}) };
  } catch (error) {
    reportCloudFailure("cloud.promo.buys_failed", { message: error instanceof Error ? error.message : "unknown" }, "cloud-promo-codes");
    return {};
  }
}
