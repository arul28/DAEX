/**
 * ADE Cloud's prices and plan rules for the website (`/pricing`, the home
 * page, the invite page). Every number comes from the account directory's
 * own source, the one the server bills with and the desktop shows:
 * `plans.ts` (plans, sizes, hours) and `contract.ts` (the offer's sentences,
 * the free plan's rules, invites, idle cleanup). Nothing here is typed by
 * hand. Pricing v2 (`docs/features/ade-cloud/README.md`, "Plans, credits and
 * sizes"): Small computers never use hours, bigger ones use Medium-hours,
 * each plan has a number of cloud computers, and no plan shows GB of disk (only the FAQ's idle
 * cleanup answer names it: a disk over 20 GB is cleaned up sooner). The site calls those numbers
 * credits; every unit word comes from `UNIT`.
 *
 * Both files are plain data with no Worker code, so the site bundles only
 * the values it uses. `deploy-web.yml` watches them too, so a
 * price change redeploys the site.
 */
import {
  CLOUD_CREDIT_UNIT_SENTENCE,
  CLOUD_FREE_GITHUB_MIN_AGE_DAYS,
  CLOUD_IDLE_CLEANUP_DAYS,
  CLOUD_IDLE_DISK_DAYS,
  CLOUD_REFERRAL_ENTER_DAYS,
  CLOUD_REFERRAL_REWARD_LIMIT,
  CLOUD_REFERRAL_REWARD_MILLI,
  CLOUD_SMALL_FAIR_USE_SENTENCE,
  CLOUD_SMALL_UNLIMITED_SENTENCE,
  type CloudCatalog,
  type CloudPlanId,
} from "../../../account-directory/src/cloud/contract";
import {
  AD_DISCOUNT_PCT_DEFAULT,
  CLOUD_PLANS,
  CREDIT_SCALE,
  MAC_MILLI_PER_MINUTE,
  PHONE_MILLI_PER_MINUTE_V3,
  SHOWN_CREDIT_MILLI,
  SMALL_NO_CARDS_RATE_MILLI,
  adRateMilli,
  cloudCatalog,
  v3FullRateMilli,
} from "../../../account-directory/src/cloud/plans";
import { BRAND } from "../../../desktop/src/shared/brand";

export { CLOUD_SMALL_FAIR_USE_SENTENCE };
/** Pricing v3's scale, rates and ad rounding, from the server's `plans.ts` (`pricingView.ts` builds the page's numbers from them). */
export { AD_DISCOUNT_PCT_DEFAULT, CREDIT_SCALE, MAC_MILLI_PER_MINUTE, PHONE_MILLI_PER_MINUTE_V3, SHOWN_CREDIT_MILLI, adRateMilli, v3FullRateMilli };

/** Which chats show ads, on the pricing page. The Terms and Privacy pages have the full rule. */
export const ADS_FREE_PLAN_SENTENCE =
  `With ads on, a chat or tracked interactive ${BRAND.NAME} CLI session that uses ${BRAND.CLOUD_NAME} may show a sponsored card. With ads off, only chats with Free Models show them, on any computer.`;

/**
 * Credits an ADE Cloud iPhone minute uses: one, as `CLOUD_CREDIT_UNIT_SENTENCE`
 * says (the server's `PHONE_CREDIT_MILLI_PER_MINUTE` is 1000 thousandths;
 * `credits.ts` carries Worker types the site can't bundle).
 */
export const PHONE_CREDITS_PER_MINUTE = 1;

/**
 * One balance for everything ADE Cloud runs (`apps/account-directory/src/cloud/credits.ts`):
 * a Medium computer uses one credit an hour, bigger sizes more, the ADE Cloud
 * iPhone one a minute; Small uses none. The words for it, built once below
 * (`UNIT`); every unit word on the site comes from there.
 */
export type CloudUnitWords = {
  /** "credit". */
  one: string;
  /** "credits". */
  many: string;
  /** "Credits". */
  title: string;
  /** "1 credit", "1,500 credits". */
  count: (value: number) => string;
  /** "Unlimited Small Linux hours. They never use your credits." */
  smallUnlimited: string;
  /** The offer's two sentences apart, for a headline and its second line. */
  smallUnlimitedParts: readonly [string, string];
  /** "Bigger computers use credits, and each plan has a number of cloud computers." */
  offerRest: string;
  /** What one credit is, in a sentence or two. */
  unitSentence: string;
  /** "What a credit buys": the rate table's heading. */
  rateTitle: string;
  /** What uses the plan's number: "bigger computers" (and the iPhone, once it is on the site). */
  spenders: string;
  /** "Extra credits". */
  extraTitle: string;
  /** "extra credits", inside a sentence. */
  extra: string;
};

/** The offer's first sentence ("Unlimited Small Linux hours.") and the rest. */
function splitOffer(sentence: string): readonly [string, string] {
  const at = sentence.indexOf(". ");
  return at < 0 ? [sentence, ""] : [sentence.slice(0, at + 1), sentence.slice(at + 2)];
}

function cloudUnitWords(): CloudUnitWords {
  const smallUnlimited = CLOUD_SMALL_UNLIMITED_SENTENCE;
  return {
    one: "credit",
    many: "credits",
    title: "Credits",
    count: (value) => `${formatCount(value)} ${value === 1 ? "credit" : "credits"}`,
    smallUnlimited,
    smallUnlimitedParts: splitOffer(smallUnlimited),
    offerRest: "Bigger computers use credits, and each plan has a number of cloud computers.",
    unitSentence: CLOUD_CREDIT_UNIT_SENTENCE,
    rateTitle: "What a credit buys",
    spenders: `bigger computers and the ${BRAND.CLOUD_NAME} iPhone`,
    extraTitle: "Extra credits",
    extra: "extra credits",
  };
}

/** The site's unit words. */
export const UNIT = cloudUnitWords();

/** The offer's first sentence without its period, for a pill or a link: "Unlimited Small Linux hours". */
export const CLOUD_SMALL_UNLIMITED_SHORT = UNIT.smallUnlimitedParts[0].replace(/\.$/, "");

/** Hours are kept in thousandths of a Medium-hour. */
const hoursOf = (milli: number): number => Math.round(milli / 1000);

export type PricingPlan = {
  id: CloudPlanId;
  name: string;
  priceUsd: number;
  /** A month's credits for the sizes bigger than Small (one is an hour on a Medium). */
  hours: number;
  /** How many cloud computers the account may have, asleep or not. */
  computerLimit: number;
  /** Whether outside agents (ADE MCP) may start ADE Cloud work. */
  outsideAgents: boolean;
  /** What an hour past the plan's costs, or null on Free, where work on the bigger sizes stops. */
  extraHourCents: number | null;
  /** Whether ADE Cloud chats on the plan may show a sponsored suggestion: only Free. */
  adSupported: boolean;
  /** Days an unused computer is kept before ADE cleans it up. */
  idleDays: number;
};

export const PRICING_PLANS: readonly PricingPlan[] = (["free", "plus", "pro", "max"] as const).map((id) => {
  const plan = CLOUD_PLANS[id];
  return {
    id,
    name: plan.label,
    priceUsd: plan.priceUsd,
    hours: hoursOf(plan.includedMilli),
    computerLimit: plan.computerLimit,
    outsideAgents: plan.outsideAgents,
    extraHourCents: plan.extraHourCents,
    adSupported: id === "free",
    idleDays: id === "free" ? CLOUD_IDLE_CLEANUP_DAYS.free : CLOUD_IDLE_CLEANUP_DAYS.paid,
  };
});

export const FREE_PLAN = PRICING_PLANS[0]!;

/** The most cloud computers any plan allows. */
export const MOST_COMPUTERS = Math.max(...PRICING_PLANS.map((plan) => plan.computerLimit));

/** Days an unused computer is kept on every paid plan. */
export const PAID_IDLE_DAYS = CLOUD_IDLE_CLEANUP_DAYS.paid;
/** The shorter days of a bigger disk, smallest disk first. */
export const BIG_DISK_IDLE = [...CLOUD_IDLE_DISK_DAYS].reverse();

export type PricingSize = {
  /** Its tier (`medium`), or its own id (`c-4x16`) when it has none. */
  id: string;
  /** "Medium", or its CPU and memory when it has no name of its own. */
  label: string;
  /** Has a name of its own: the four sizes every page may use as an example. */
  named: boolean;
  cpu: number;
  memoryGb: number;
  /** Medium-hours (credits) one hour awake uses: 0 (Small never uses any), 1, 2.5, 4. Shown as "2.5 credits an hour", never as "2.5x". */
  rate: number;
  /** A full computer: Docker and the Android emulator. */
  full: boolean;
  /** What a person would call it: "Medium Linux box". */
  machine: string;
  /** Its specs in words: "4 CPUs, 8 GB", plus "Docker and Android" on a full computer. */
  specs: string;
};

/**
 * The Linux sizes of a catalog that people can pick: Standard, then Full, each
 * from least memory to most. The server's catalog is the only list (`offered`
 * in `plans.ts`), so a size it starts to offer is on the site with the next deploy.
 */
export function pricingSizesOf(sizes: CloudCatalog["sizes"]): PricingSize[] {
  return sizes
    .filter((size) => size.offered !== false)
    .map((size): PricingSize => {
      const full = size.type === "vm";
      const shape = `${size.cpu} CPUs, ${size.memoryGb} GB`;
      const name = (size.tier && size.label) || null;
      return {
        id: size.tier ?? size.id ?? shape,
        label: name ?? shape,
        named: name != null,
        cpu: size.cpu,
        memoryGb: size.memoryGb,
        rate: size.multiplierMilli / 1000,
        full,
        machine: name ? `${name} Linux box` : `${full ? "Full" : "Standard"} Linux box, ${shape}`,
        specs: `${shape}${full ? ", Docker and Android" : ""}`,
      };
    })
    .sort((a, b) => Number(a.full) - Number(b.full) || a.memoryGb - b.memoryGb || a.cpu - b.cpu);
}

/** The sizes people pick, Small first. */
export const PRICING_SIZES: readonly PricingSize[] = pricingSizesOf(cloudCatalog({ pro: true, max: true }).sizes);
/** The sizes with a name (Small to X-Large): the examples outside the rate table, which lists every size. */
export const NAMED_SIZES: readonly PricingSize[] = PRICING_SIZES.filter((size) => size.named);

/** Credits an hour Free's Small uses without sponsored cards, or outside the US: the server's `SMALL_NO_CARDS_RATE_MILLI`. */
export const SMALL_NO_ADS_RATE = SMALL_NO_CARDS_RATE_MILLI / 1000;

export const SMALL_SIZE = PRICING_SIZES.find((size) => size.rate === 0) ?? PRICING_SIZES[0]!;
/** How many hours `hours` of the plan last on `size`, whole hours; null for Small, which never uses them. */
export function hoursOnSize(hours: number, size: PricingSize): number | null {
  return size.rate > 0 ? Math.floor(hours / size.rate) : null;
}

/** "a Medium", "an X-Large". */
export const withArticle = (label: string): string => `${/^[AEIOUX]/i.test(label) ? "an" : "a"} ${label}`;

/**
 * A plan's hours as time on each named size that uses them, never a multiplier:
 * "50 hours on a Medium · 20 on a Large · 12 on an X-Large" (or joined by
 * `separator`, such as ", " in a sentence). The sizes without a name are in the
 * rate table only.
 */
export function hoursOnSizesLine(hours: number, separator = " · ", sizes: readonly PricingSize[] = PRICING_SIZES): string {
  return sizes.filter((size) => size.named && size.rate > 0).map((size, index) => {
    const count = hoursOnSize(hours, size) ?? 0;
    const unit = index === 0 ? ` ${count === 1 ? "hour" : "hours"}` : "";
    return `${formatCount(count)}${unit} on ${withArticle(size.label)}`;
  }).join(separator);
}

export const FREE_RULES = {
  /** Free starts without GitHub or a card. A GitHub account at least this many days old, or a card with no charge, raises smaller Free limits. */
  githubMinAgeDays: CLOUD_FREE_GITHUB_MIN_AGE_DAYS,
} as const;

export const INVITE_RULES = {
  /** Extra hours an invite gives each person. */
  rewardHours: hoursOf(CLOUD_REFERRAL_REWARD_MILLI),
  /** Invite rewards one account can earn. */
  rewardLimit: CLOUD_REFERRAL_REWARD_LIMIT,
  /** Days after signing up that a friend's code can be entered. */
  enterDays: CLOUD_REFERRAL_ENTER_DAYS,
} as const;

/** "2¢", "1.5¢". */
export const formatCents = (cents: number): string => `${Number(cents.toFixed(2))}¢`;

/** "1,600". */
export const formatCount = (value: number): string => value.toLocaleString("en-US");

/** The month the plan finder counts in. */
export const FINDER_DAYS_A_MONTH = 30;

export type PlanCost = {
  plan: PricingPlan;
  /** What the month costs on this plan, extra hours included. */
  costUsd: number;
  /** Hours past the plan's own that the month needs. */
  extraHours: number;
  /** Hours of the plan left unused. */
  spareHours: number;
};

/**
 * What a month of `hours` (Medium-hours: Small computers use none) on
 * `computers` cloud computers costs on each plan that can run it, cheapest
 * first. A plan runs it only if it has that many computers. Free can run it
 * only inside its own hours (work on the bigger sizes stops there); a paid
 * plan runs past its hours with extra hours turned on.
 */
export function planCostsFor(hours: number, computers = 1, { freeExtraHours = 0 }: { freeExtraHours?: number } = {}): PlanCost[] {
  const needed = Math.max(0, hours);
  return PRICING_PLANS.flatMap((plan): PlanCost[] => {
    if (computers > plan.computerLimit) return [];
    const used = needed + (plan.priceUsd === 0 ? Math.max(0, freeExtraHours) : 0);
    const extraHours = Math.max(0, used - plan.hours);
    if (extraHours > 0 && plan.extraHourCents == null) return [];
    const costUsd = plan.priceUsd + (extraHours * (plan.extraHourCents ?? 0)) / 100;
    return [{ plan, costUsd, extraHours, spareHours: Math.max(0, plan.hours - used) }];
  }).sort((a, b) => a.costUsd - b.costUsd || b.spareHours - a.spareHours);
}

/** "$5", "$13.40". Rounded to the cent first, so plan arithmetic's float noise never shows. */
export const formatUsd = (usd: number): string => {
  const cents = Math.round(usd * 100) / 100;
  return Number.isInteger(cents) ? `$${cents}` : `$${cents.toFixed(2)}`;
};

/**
 * The plan the finder suggests for a month of `hours` on `computers`
 * computers, and the other plan worth naming. A plan that covers the month
 * with its own hours wins over a cheaper one that runs on extra hours, unless
 * it costs more than $5 or 30% more: a person rarely wants a bill that grows
 * with every hour to save a dollar or two.
 */
export function suggestPlan(hours: number, computers = 1, options?: { freeExtraHours?: number }): { pick: PlanCost; other: PlanCost | null } | null {
  const costs = planCostsFor(hours, computers, options);
  const cheapest = costs[0];
  if (!cheapest) return null;
  const covered = costs.find((cost) => cost.extraHours === 0) ?? null;
  if (cheapest.extraHours === 0 || !covered) return { pick: cheapest, other: null };
  const gap = covered.costUsd - cheapest.costUsd;
  return gap <= Math.max(5, cheapest.costUsd * 0.3)
    ? { pick: covered, other: cheapest }
    : { pick: cheapest, other: covered };
}

/** "Plus, Pro and Max". */
export function listNames(names: readonly string[]): string {
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names.join("");
}
