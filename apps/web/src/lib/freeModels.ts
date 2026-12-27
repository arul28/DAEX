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

export type SiteFreeModel = {
  id: string;
  name: string;
  maker: string;
  logo: string;
  cost: string;
  context: string;
  isNew: boolean;
  paidOnly: boolean;
};

/** Use the shared picker order, with the models available on every plan first. */
export const FREE_MODELS: readonly SiteFreeModel[] = ADE_FREE_MODELS
  .filter((model) => !model.replacedBy)
  .map((model) => ({
    id: model.alias,
    // Both DeepSeek releases are selectable, so keep their release numbers.
    name: model.displayName,
    paidOnly: model.paidOnly === true,
    maker: ADE_FREE_MODEL_MAKER_LABELS[model.maker],
    logo: MAKER_LOGO[model.maker],
    cost: COST_WORDS[model.cost],
    context: `${Math.round(model.contextWindow / 1000)}K context`,
    isNew: model.isNew === true,
  }));

export const ALL_PLAN_MODELS = FREE_MODELS.filter((model) => !model.paidOnly);
export const PLUS_MODELS = FREE_MODELS.filter((model) => model.paidOnly);

/** Only show makers available on every plan in free previews. */
export const FREE_MODEL_LOGOS: readonly string[] = [...new Set(ALL_PLAN_MODELS.map((model) => model.logo))];

export function freeModelNames(models: readonly SiteFreeModel[] = FREE_MODELS): string {
  const names = models.map((model) => model.name);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0] ?? "";
}
