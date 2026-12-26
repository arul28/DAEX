import type { ModelDescriptor } from "./modelRegistry";

/** A T3 Code thread's model, only ever from its default Codex or Claude instance. */
export type T3Model = { provider: "codex" | "claude"; model: string; effort?: string };

// T3 Code v0.1.17 `ModelSelection`: default instance id per driver, effort option id, DAEX route.
const PROVIDERS = {
  codex: { instance: "codex", option: "reasoningEffort", route: "codex-cli" },
  claude: { instance: "claudeAgent", option: "effort", route: "claude-cli" },
} as const;
const TOKEN = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const EFFORT = /^[a-z]{1,16}$/;

function effortOf(options: unknown, id: string): string | undefined {
  const value = Array.isArray(options)
    ? options.find((entry) => entry && typeof entry === "object" && entry.id === id)?.value
    : options && typeof options === "object" ? (options as Record<string, unknown>)[id] : undefined;
  return typeof value === "string" && EFFORT.test(value.trim()) ? value.trim() : undefined;
}

/** Reads a T3 `modelSelection`. Custom instances, other drivers and odd values give null. */
export function parseT3ModelSelection(selection: unknown): T3Model | null {
  if (!selection || typeof selection !== "object" || Array.isArray(selection)) return null;
  const raw = selection as Record<string, unknown>;
  const instance = raw.instanceId !== undefined ? raw.instanceId : raw.provider;
  const provider = (Object.keys(PROVIDERS) as T3Model["provider"][]).find((key) => PROVIDERS[key].instance === instance);
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  if (!provider || !TOKEN.test(model)) return null;
  const effort = effortOf(raw.options, PROVIDERS[provider].option);
  return effort ? { provider, model, effort } : { provider, model };
}

export function isT3Model(value: unknown): value is T3Model {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { provider, model, effort, ...rest } = value as Record<string, unknown>;
  return Object.keys(rest).length === 0 && (provider === "codex" || provider === "claude") &&
    typeof model === "string" && TOKEN.test(model) && (effort === undefined || (typeof effort === "string" && EFFORT.test(effort)));
}

/** Whether a copied chat can continue in this DAEX model: a current Codex or Claude one. */
export function continuesT3Chat(row: ModelDescriptor): boolean {
  return !row.deprecated && Object.values(PROVIDERS).some(({ route }) => route === row.providerRoute);
}

/** The efforts a continued chat may ask for. Ultracode is an orchestration, not an effort T3 Code has. */
export function t3EffortTiers(row: ModelDescriptor): string[] {
  return (row.reasoningTiers ?? []).filter((tier) => tier !== "ultracode");
}

/**
 * The one non-deprecated DAEX catalog row whose provider model id is exactly
 * this T3 model, with the effort kept only when that row offers it. No aliases.
 */
export function matchT3Model(
  model: T3Model,
  catalog: readonly ModelDescriptor[],
): { modelId: string; t3Model: T3Model } | null {
  if (!isT3Model(model)) return null;
  const rows = catalog.filter((row) =>
    row.providerRoute === PROVIDERS[model.provider].route && row.providerModelId === model.model && !row.deprecated);
  if (rows.length !== 1) return null;
  const effort = model.effort && t3EffortTiers(rows[0]).includes(model.effort) ? model.effort : undefined;
  return {
    modelId: rows[0].id,
    t3Model: effort ? { provider: model.provider, model: model.model, effort } : { provider: model.provider, model: model.model },
  };
}
