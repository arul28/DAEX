import { BRAND } from "../brand";

/**
 * What a plan card says, and the "What credits buy" table under the cards:
 * one set of words for the website (`apps/web/src/lib/pricingView.ts`) and
 * the desktop's Settings (`cloudPlanCardFacts.ts`). Each side passes its own
 * plans and rates from the account server; nothing here knows a price.
 *
 * Amounts are the server's thousandths of a Medium-hour; `scale` turns them
 * into the credits people see (10 under Pricing v3).
 */
export type PlanCardPlan = {
  id: string;
  name: string;
  priceUsd: number;
  /** The month's credits. */
  includedMilli: number;
  /** What one extra Medium-hour costs, in cents; null where extra credits aren't sold. */
  extraCents: number | null;
};

export type PlanCardRates = {
  /** Shown credits in one Medium-hour. */
  scale: number;
  /** Credits an hour on Medium, at the price the cards show now; 0 when unknown. */
  mediumMilli: number;
  /** Credits a minute on the cloud Mac and the cloud iPhone; 0 where not offered. */
  macMilli: number;
  phoneMilli: number;
  /** Credits an hour Small uses on Free now; 0 while it is free. */
  freeSmallMilli: number;
  /** When Small is free on Free: on every account, only with ads (or sponsored cards) on, or never here. */
  freeSmall: "always" | "ads" | "sponsored" | "never";
};

export type PlanCardModel = {
  id: string;
  name: string;
  /** "$5". */
  price: string;
  /** "1,000". */
  credits: string;
  /** "about 250 min of Cloud Mac or iPhone"; null when no rate is known. */
  example: string | null;
  /** "Unlimited Small Linux hours". */
  alwaysFree: string;
  /** "Extra credits: $4 per 1,000"; null on Free. */
  extra: string | null;
};

/** One machine: its rate, then what each plan's whole month buys of it. */
export type CreditsTableRow = { machine: string; rate: string; cells: string[] };

const count = (value: number): string => value.toLocaleString("en-US", { maximumFractionDigits: 2 });
const buys = (milli: number, rate: number): string => count(Math.floor(milli / rate + 1e-9));

const SMALL = "Unlimited Small Linux hours";

/** What costs nothing on the plan. On Free, Small is free only with ads on, and not at all where there are none. */
function alwaysFreeLine(free: boolean, freeSmall: PlanCardRates["freeSmall"]): string {
  if (!free || freeSmall === "always") return SMALL;
  if (freeSmall === "ads") return `${SMALL}, with ads on`;
  if (freeSmall === "sponsored") return `${SMALL}, with sponsored cards on`;
  return `${BRAND.NAME} on your own computers, free`;
}

/** The machines billed by the minute, as one where they cost the same. */
function minuteMachines(rates: PlanCardRates): Array<{ name: string; milli: number }> {
  if (rates.macMilli > 0 && rates.macMilli === rates.phoneMilli) return [{ name: "Cloud Mac or iPhone", milli: rates.macMilli }];
  return [{ name: "Cloud Mac", milli: rates.macMilli }, { name: "Cloud iPhone", milli: rates.phoneMilli }].filter((machine) => machine.milli > 0);
}

export function planCardModel(plan: PlanCardPlan, rates: PlanCardRates): PlanCardModel {
  const minute = minuteMachines(rates)[0];
  return {
    id: plan.id,
    name: plan.name,
    price: `$${plan.priceUsd}`,
    credits: count(Math.floor((plan.includedMilli * rates.scale) / 1000)),
    example: minute
      ? `about ${buys(plan.includedMilli, minute.milli)} min of ${minute.name}`
      : rates.mediumMilli > 0 ? `about ${buys(plan.includedMilli, rates.mediumMilli)} hrs of Medium Linux` : null,
    alwaysFree: alwaysFreeLine(plan.priceUsd === 0, rates.freeSmall),
    extra: plan.extraCents == null || plan.extraCents <= 0 ? null
      : rates.scale === 1 ? `Extra credits: ${count(plan.extraCents)}¢ each`
        : `Extra credits: $${count((plan.extraCents * 1000) / rates.scale / 100)} per 1,000`,
  };
}

/** Medium, the Mac and iPhone, then Small: each the whole month's credits on that one machine. */
export function creditsTableRows(plans: readonly PlanCardPlan[], rates: PlanCardRates): CreditsTableRow[] {
  const shown = (milli: number) => count((milli * rates.scale) / 1000);
  return [
    ...(rates.mediumMilli > 0 ? [{
      machine: "Medium Linux",
      rate: `${shown(rates.mediumMilli)} credits an hour`,
      cells: plans.map((plan) => `${buys(plan.includedMilli, rates.mediumMilli)} hrs`),
    }] : []),
    ...minuteMachines(rates).map((machine) => ({
      machine: machine.name,
      rate: `${shown(machine.milli)} credits a minute`,
      cells: plans.map((plan) => `${buys(plan.includedMilli, machine.milli)} min`),
    })),
    {
      machine: "Small Linux",
      rate: rates.freeSmallMilli > 0 ? `${shown(rates.freeSmallMilli)} credits an hour on Free` : "no credits",
      cells: plans.map((plan) => (plan.priceUsd === 0 && rates.freeSmallMilli > 0 ? `${buys(plan.includedMilli, rates.freeSmallMilli)} hrs` : "Unlimited")),
    },
  ];
}
