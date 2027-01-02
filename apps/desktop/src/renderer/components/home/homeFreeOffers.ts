import { useMemo } from "react";
import { cloudCatalogOf, cloudHoursLeftMilli, type CloudAccountState } from "../../../shared/adeCloud";
import { adeFreeModelById, listedAdeFreeModelIds } from "../../../shared/adeFreeModels";
import { cloudLaneStartBlock, freeWithAdsNow } from "../../../shared/cloudLaneLaunch";
import { cloudMacOfferOf } from "../../../shared/cloudMac";
import { cloudKnownSize } from "../../../shared/cloudTiers";

export type HomeFreeOffers = {
  /** The free models this account can use now, in the picker's order. */
  modelIds: string[];
  /** Who makes them, each once: the logos on the row. */
  makers: string[];
  linux: boolean;
  mac: boolean;
};

const NOTHING: HomeFreeOffers = { modelIds: [], makers: [], linux: false, mac: false };

/**
 * What this account can use without paying, by the same checks that start it: a small Linux computer (free
 * with ads, or on the free plan's credits), a Mac (only on credits), and the free models. A paid plan's
 * credits are not free, so its computers are left out.
 */
export function homeFreeOffersOf(account: CloudAccountState | null): HomeFreeOffers {
  if (!account) return NOTHING;
  const free = account.freeModels;
  const modelIds = free?.available && free.consent !== "declined" && !free.locked
    ? listedAdeFreeModelIds(free.modelIds ?? [], null)
    : [];
  const size = cloudKnownSize(cloudCatalogOf(account), "small");
  const starts = (os: "linux" | "mac") => !cloudLaneStartBlock(account, { newLane: true, sizeId: "small", personMessage: true, os });
  const freeCredits = account.plan === "free" && cloudHoursLeftMilli(account) > 0;
  return {
    modelIds,
    makers: [...new Set(modelIds.flatMap((id) => adeFreeModelById(id)?.maker ?? []))],
    linux: size != null && starts("linux") && (freeCredits || freeWithAdsNow(account, size)),
    mac: cloudMacOfferOf(account) != null && starts("mac") && freeCredits,
  };
}

export function useHomeFreeOffers(account: CloudAccountState | null): HomeFreeOffers {
  return useMemo(() => homeFreeOffersOf(account), [account]);
}
