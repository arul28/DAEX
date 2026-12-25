import { describe, expect, it } from "vitest";
import { cloudCatalog, pricingV3Rates } from "../../../account-directory/src/cloud/plans";
import { NAMED_SIZES, PRICING_SIZES, hoursOnSizesLine, pricingSizesOf } from "./cloudPricing";
import { hourPriceOf, linuxGroupsOf, pricingViewFor } from "./pricingView";
import type { SiteOffer } from "./siteOffer";

const LEGACY = ["vm-2x4", "vm-4x32"];
const catalog = cloudCatalog({ pro: true, max: true }).sizes;
/** The server's own rows with exactly these offered, whatever `plans.ts` offers today. */
const FOUR = pricingSizesOf(catalog.map((size) => ({ ...size, offered: size.tier !== null })));
const EIGHT = pricingSizesOf(catalog.map((size) => ({ ...size, offered: !LEGACY.includes(size.id!) })));

const OFFER: SiteOffer = { v3: true, mac: true, freeSmallMilli: 500, ads: { startsOn: true, discountPct: 20, windowMinutes: 60 } };

/** Every Linux rate on the page: the no-ads price, then the price with ads. */
function rates(sizes: typeof EIGHT) {
  const [full, ads] = [pricingViewFor(OFFER, false, sizes), pricingViewFor(OFFER, true, sizes)];
  return full.linux.map((group) => [group.title, ...group.sizes.map((size) => {
    const price = (view: typeof full) => view.machines.find((machine) => machine.id === size.id)?.price.now ?? view.freeSmall.now;
    return `${size.id} ${size.cpu}/${size.memoryGb} ${price(full)} ${price(ads)}`;
  })]);
}

describe("the website's Linux rates", () => {
  it("lists the four named sizes as one group", () => {
    expect(rates(FOUR)).toEqual([["Linux", "small 2/4 5 0", "medium 4/8 10 8", "large 4/8 25 20", "xlarge 4/16 40 32"]]);
  });

  it("lists all eight as Standard and Full, at the prices the server charges", () => {
    expect(rates(EIGHT)).toEqual([
      ["Standard Linux", "small 2/4 5 0", "medium 4/8 10 8", "c-4x16 4/16 16 12", "c-4x32 4/32 29 23"],
      ["Full Linux", "vm-2x8 2/8 20 16", "large 4/8 25 20", "xlarge 4/16 40 32", "vm-8x32 8/32 80 64"],
    ]);
  });

  it("follows what the server offers today and never lists a hidden or legacy size", () => {
    const offered = catalog.filter((size) => size.offered).map((size) => size.tier ?? size.id);
    expect(PRICING_SIZES.map((size) => size.id).sort()).toEqual(offered.sort());
    expect(EIGHT.some((size) => LEGACY.includes(size.id))).toBe(false);
    expect(linuxGroupsOf(PRICING_SIZES).flatMap((group) => group.sizes)).toHaveLength(PRICING_SIZES.length);
  });

  it("keeps the named sizes' prices when more sizes are offered", () => {
    const eight = pricingViewFor(OFFER, true, EIGHT).machines;
    for (const { tier, adMilli } of pricingV3Rates(20).sizes.filter((size) => size.tier !== "small")) {
      expect(eight.find((machine) => machine.id === tier)?.price.now).toBe(adMilli / 100);
    }
    expect(NAMED_SIZES.map((size) => size.label)).toEqual(["Small", "Medium", "Large", "X-Large"]);
    expect(hoursOnSizesLine(50, ", ", EIGHT)).toBe(hoursOnSizesLine(50, ", ", FOUR));
  });

  it("gives a machine priced by the minute its price for an hour, beside the sizes priced by the hour", () => {
    const hours = (withAds: boolean) => Object.fromEntries(pricingViewFor(OFFER, withAds, FOUR).machines.map((machine) => [machine.id, hourPriceOf(machine)]));
    expect(hours(false)).toMatchObject({ medium: 10, mac: 300, iphone: 300 });
    expect(hours(true)).toMatchObject({ medium: 8, mac: 240 });
  });
});
