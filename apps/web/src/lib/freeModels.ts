import { ADE_FREE_MODEL_MAKER_LABELS, ADE_FREE_MODELS, type AdeFreeModelCost, type AdeFreeModelMaker } from "../../../desktop/src/shared/adeFreeModels";

/**
 * The DAEX Free Models the site names, from the apps' own catalog
 * (`adeFreeModels.ts`), so a model the apps add or replace shows here too.
 * A replaced model (kept in the catalog for saved chats) and one nobody is
 * offered yet are left out. Order:
 * the newest and strongest first, the way the site leads with them.
 */

/** The site's logo for each maker (`components/home/providers.tsx`). */
const MAKER_LOGO: Record<AdeFreeModelMaker, string> = {
  openai: "x-openai",
  deepseek: "deepseek",
  zai: "x-zhipu-color",
  meta: "muse",
};

/**
 * In the apps' catalog, but with no host yet, so the account server offers it
 * to nobody (`offeredFreeModels`). Take it out of here when it gets its row in
 * `FALLBACK_MODELS` (`freeModelsFallback.ts`), and add it to the lines that
 * name the models by hand ("DeepSeek and GLM", and `FreeForever.tsx`).
 */
const NOT_OFFERED_YET: ReadonlySet<string> = new Set(["muse-ember-1.1"]);

const COST_ORDER: Record<AdeFreeModelCost, number> = { high: 0, medium: 1, low: 2, very_low: 3 };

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
};

export const FREE_MODELS: readonly SiteFreeModel[] = ADE_FREE_MODELS
  .filter((model) => !model.replacedBy && !NOT_OFFERED_YET.has(model.alias))
  .slice()
  .sort((a, b) => COST_ORDER[a.cost] - COST_ORDER[b.cost])
  .map((model) => ({
    id: model.alias,
    // "DeepSeek V4.1 Flash 1214": the release suffix means nothing on a web page.
    name: model.displayName.replace(/\s+\d{4}$/, ""),
    maker: ADE_FREE_MODEL_MAKER_LABELS[model.maker],
    logo: MAKER_LOGO[model.maker],
    cost: COST_WORDS[model.cost],
    context: `${Math.round(model.contextWindow / 1000)}K context`,
    isNew: model.isNew === true,
  }));

/** The logos of the free models, one per maker, newest first. */
export const FREE_MODEL_LOGOS: readonly string[] = [...new Set(FREE_MODELS.map((model) => model.logo))];

/** "GPT-6.2 Sol, GPT-6.1 Terra, GLM 5.3 Flash and DeepSeek V4.1 Flash". */
export function freeModelNames(): string {
  const names = FREE_MODELS.map((model) => model.name);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0] ?? "";
}
