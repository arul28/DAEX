import { ADE_FREE_MODEL_MAKER_LABELS, ADE_FREE_MODELS, type AdeFreeModelCost, type AdeFreeModelMaker } from "../../../desktop/src/shared/adeFreeModels";

/** The site's logo for each maker (`components/home/providers.tsx`). */
const MAKER_LOGO: Record<AdeFreeModelMaker, string> = {
  openai: "x-openai",
  deepseek: "deepseek",
  zai: "x-zhipu-color",
  meta: "muse",
  minimax: "x-minimax-color",
  anthropic: "x-anthropic",
  // The site has no Particle mark yet. Use the runtime's mark for its row.
  particle: "opencode",
};

/** How much of the day's allowance a model uses, in the app's words (`modelFacts.ts`). */
const COST_WORDS: Record<AdeFreeModelCost, string> = {
  very_low: "Very low cost",
  low: "Low cost",
  medium: "Medium cost",
  high: "High cost",
};

/**
 * Hosted aliases that don't drain the daily allowance bar under the hosted cap
 * (`GRAVITY_MODELS` in `apps/account-directory/src/cloud/freeModels.ts`).
 */
const UNLIMITED_HOSTED_ALIASES: ReadonlySet<string> = new Set([
  "glm-5.3-flash",
  "deepseek-v4.1-flash-1214",
  "deepseek-v4.1-flash",
]);

export type SiteFreeModel = {
  id: string;
  name: string;
  maker: string;
  logo: string;
  cost: string;
  context: string;
  isNew: boolean;
  paidOnly: boolean;
  /** Hosted model that doesn't drain the daily bar under its hosted cap (heavy use can still draw on it). */
  unlimited: boolean;
};

/** Use the shared picker order, with the models available on every plan first. */
export const FREE_MODELS: readonly SiteFreeModel[] = ADE_FREE_MODELS
  .filter((model) => !model.replacedBy)
  .map((model) => ({
    id: model.alias,
    // Both DeepSeek releases are selectable, so keep their release numbers.
    name: model.displayName,
    paidOnly: model.paidOnly === true,
    unlimited: !model.paidOnly && UNLIMITED_HOSTED_ALIASES.has(model.alias),
    maker: ADE_FREE_MODEL_MAKER_LABELS[model.maker],
    logo: MAKER_LOGO[model.maker],
    cost: COST_WORDS[model.cost],
    context: `${Math.round(model.contextWindow / 1000)}K context`,
    isNew: model.isNew === true,
  }));

export const ALL_PLAN_MODELS = FREE_MODELS.filter((model) => !model.paidOnly);
export const UNLIMITED_FREE_MODELS = ALL_PLAN_MODELS.filter((model) => model.unlimited);
export const DAILY_FREE_MODELS = ALL_PLAN_MODELS.filter((model) => !model.unlimited);
export const PLUS_MODELS = FREE_MODELS.filter((model) => model.paidOnly);

/** Only show makers available on every plan in free previews. */
export const FREE_MODEL_LOGOS: readonly string[] = [...new Set(ALL_PLAN_MODELS.map((model) => model.logo))];

export function freeModelNames(models: readonly SiteFreeModel[] = FREE_MODELS): string {
  const names = models.map((model) => model.name);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0] ?? "";
}
