/**
 * What a plan card says: one set of words for the website
 * (`apps/web/src/lib/pricingView.ts`) and the desktop's Settings
 * (`cloudPlanCardFacts.ts`). Each side passes its own plans from the account
 * server; nothing here knows a price.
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

export type PlanCardTerms = {
  /** Shown credits in one Medium-hour. */
  scale: number;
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
  /** "Unlimited Small Linux hours". */
  alwaysFree: string;
  /** The small line under it: "Extra credits: $4 per 1,000", or on Free "With ads on". */
  note: string | null;
};

const count = (value: number): string => value.toLocaleString("en-US", { maximumFractionDigits: 2 });

const SMALL = "Unlimited Small Linux hours";

/** Free's two lines. Small is free there only with ads on, and not at all where there are none. */
const FREE_LINES: Record<PlanCardTerms["freeSmall"], Pick<PlanCardModel, "alwaysFree" | "note">> = {
  always: { alwaysFree: SMALL, note: null },
  ads: { alwaysFree: SMALL, note: "With ads on" },
  sponsored: { alwaysFree: SMALL, note: "With sponsored cards on" },
  never: { alwaysFree: "Free on your own computers", note: "With every agent" },
};

function extraLine({ extraCents }: PlanCardPlan, scale: number): string | null {
  if (extraCents == null || extraCents <= 0) return null;
  return scale === 1 ? `Extra credits: ${count(extraCents)}¢ each` : `Extra credits: $${count((extraCents * 1000) / scale / 100)} per 1,000`;
}

/** Every line is a label that must fit on one line of the narrowest card. */
export function planCardModel(plan: PlanCardPlan, terms: PlanCardTerms): PlanCardModel {
  return {
    id: plan.id,
    name: plan.name,
    price: `$${plan.priceUsd}`,
    credits: count(Math.floor((plan.includedMilli * terms.scale) / 1000)),
    ...(plan.priceUsd === 0 ? FREE_LINES[terms.freeSmall] : { alwaysFree: SMALL, note: extraLine(plan, terms.scale) }),
  };
}
