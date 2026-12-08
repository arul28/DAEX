/**
 * Route catalog: every way this machine can run a model, rated from the model
 * registry.
 *
 * A route is harness × model × effort. The harness is the ADE chat provider
 * (`claude`, `codex`, `opencode`, `cursor`, `antigravity`); the channel is who
 * bills it (a plan, a metered gateway, or free). Each route gets:
 * - a quality estimate: the Artificial Analysis Coding Agent Index score when
 *   AA measured this harness running this variant, otherwise a line fitted
 *   from the rows AA did measure (agent score against the model's Intelligence
 *   Index). On 2026-09-29 that line had R² 0.94 over 23 rows, and the harness
 *   moved the score by at most ±0.02, so model and effort decide quality.
 * - a cost and time shape: what one AA Intelligence Index task cost and took
 *   on that variant. It is a relative size, the same task on every route.
 * - real use (`usage`): the model's share of the app's turns on T3 Code over
 *   30 days, with its interrupt and fail rates, when the snapshot has them.
 * - a Bug Hunt Bench arm (`bugHunt`): fixes out of 105 for this app, model and
 *   effort; the nearest effort when that one was not run; the same model in
 *   another app (a routed path DAEX cannot run as-is) when this app has none.
 *   The planner (`routerPlanner.ts`) weighs these per role.
 *
 * Pure: no I/O. The caller passes the model list and the registry snapshot.
 */
import type { AgentChatModelInfo } from "../../../shared/types/chat";
import type {
  ModelRegistryAgentRow,
  ModelRegistryBugHuntRow,
  ModelRegistryModel,
  ModelRegistryPrice,
  ModelRegistrySnapshot,
  ModelRegistryUsageRow,
} from "../../../shared/routerRegistry";

export type RouteHarness = "claude" | "codex" | "opencode" | "cursor" | "antigravity";

export type RouteBilling =
  | { kind: "plan"; plan: "claude" | "codex" | "cursor" | "opencode-go" | "antigravity" }
  | { kind: "metered"; channel: string }
  | { kind: "free" };

export type RouteQuality = {
  /** Coding Agent Index scale, 0 to 1. Null when no public data covers the model. */
  score: number | null;
  source: "aa_agent_row" | "aa_index_fit" | "none";
  /** True when the effort level had no AA variant and the score was scaled. */
  effortScaled: boolean;
};

/**
 * Real use of the route's model in the route's app (T3 Code, 30 days).
 * `share` is 0 when the app's named rows cover it and this model is not among
 * them; read it with `appCoverage`: in an app where most turns name no model
 * (OpenCode, Cursor, Antigravity), a missing row says nothing.
 */
export type RouteUsage = {
  /** This model's share of the app's turns, 0 to 1. */
  share: number;
  interruptRate: number | null;
  failRate: number | null;
  /** 1 for the app's most-used model; null when the model has no row. */
  rank: number | null;
  /** The share of the app's turns that name a known model, 0 to 1. */
  appCoverage: number;
};

/** A Bug Hunt Bench arm for the route (medians, fixes out of 105). */
export type RouteBugHunt = {
  fixed: number;
  /** The arm's effort; null for an arm run at the app's default. */
  effort: string | null;
  /** False when the arm ran another effort (the nearest one was used). */
  exactEffort: boolean;
  /** False when the arm ran this model in another app or a routed path. */
  sameApp: boolean;
  wallMinutes: number | null;
  costUsd: number | null;
  /** 1 when this model's best arm is the app's best (same-app arms only). */
  rankInApp: number | null;
};

export type ModelRoute = {
  /** `harness|modelId|effort`, stable across refreshes. */
  id: string;
  harness: RouteHarness;
  modelId: string;
  displayName: string;
  /** Effort level, or null for a model without levels. */
  effort: string | null;
  /** True for the effort the model runs at when the caller names none. */
  defaultEffort: boolean;
  billing: RouteBilling;
  /** The registry variant the ratings came from. */
  registrySlug: string | null;
  quality: RouteQuality;
  costPerIndexTaskUsd: number | null;
  secondsPerIndexTask: number | null;
  outputTokensPerSecond: number | null;
  /** The channel's own per-token price, when models.dev lists it. */
  price: ModelRegistryPrice | null;
  /**
   * The model's first-party list output price (USD per million tokens) that
   * Artificial Analysis records, for routes whose channel lists none (a plan
   * app such as Codex or Claude). Only the "expensive model" test reads it.
   */
  listOutputUsd?: number | null;
  /** Real use in this app; null when the snapshot has no usage rows for the app (or none at all). */
  usage?: RouteUsage | null;
  /** The Bug Hunt Bench arm that best matches the route; null when none. */
  bugHunt?: RouteBugHunt | null;
};

/** Harness names as Artificial Analysis writes them in the Coding Agent Index. */
const AA_HARNESS_NAME: Record<RouteHarness, string | null> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  cursor: null,
  antigravity: "Antigravity",
};

/** ADE model names that AA files under another family slug. */
const FAMILY_ALIASES: Record<string, string> = {
  "claude-haiku-4-5": "claude-4-5-haiku",
  "claude-sonnet-4-5": "claude-4-5-sonnet",
  "gemini-3-1-pro": "gemini-3-1-pro-preview",
  "gemini-3-flash": "gemini-3-flash-preview",
  "deepseek-flash": "deepseek-v4-1-flash-1017",
  "deepseek-v4-1-flash": "deepseek-v4-1-flash-1017",
  "qwen3-8-max": "qwen3-8-max-0902",
  "mimo-v2-5": "mimo-v2-5-0424",
  "glm-5p3": "glm-5-3",
  "glm-5p3-flash": "glm-5-3-flash",
};

/**
 * Fallback for the effort levels AA did not measure: the median share of the
 * `max` Intelligence Index that each level keeps, over 13 families (2026-09-29).
 */
const EFFORT_SHARE_OF_MAX: Record<string, number> = {
  low: 0.713,
  medium: 0.837,
  high: 0.902,
  xhigh: 0.937,
  max: 1,
};

/** ADE's effort names that mean the same AA level. */
function aaEffortFor(effort: string | null): string | null {
  if (!effort) return null;
  switch (effort) {
    case "ultra":
    case "ultracode":
    case "thinking":
      return "max";
    case "minimal":
    case "none":
      return "low";
    default:
      return effort;
  }
}

/** The family slug of an ADE model id: `openai/gpt-5.6-sol` → `gpt-5-6-sol`. */
export function registryFamilyForModelId(modelId: string): string {
  let name = (modelId.split("/").pop() ?? modelId).toLowerCase();
  name = name.replace(/-20\d{6}$/, "");
  name = name.replace(/-(free|fast|exp|contributor|contributor-free)$/, "");
  name = name.replace(/-contributor$/, "");
  name = name.replace(/(\d)\.(\d)/g, "$1-$2");
  return FAMILY_ALIASES[name] ?? name;
}

export function routeHarnessOf(provider: string): RouteHarness | null {
  return provider === "claude" || provider === "codex" || provider === "opencode" || provider === "cursor" || provider === "antigravity"
    ? provider
    : null;
}

/** Who bills a route, from the harness and the model id's gateway segment. */
export function routeBillingFor(harness: RouteHarness, modelId: string): RouteBilling {
  // Only a trailing `-free` (or a bare `free` id) is a free route — the same
  // suffix `registryFamilyForModelId` strips. A `free` segment in the middle of
  // a name must not override plan/metered billing.
  if (/(^|[-/])free$/.test(modelId)) return { kind: "free" };
  // Antigravity runs every model (Gemini and the Claude ones it offers) on the
  // Google account's own Antigravity plan, in Google's own client.
  if (harness === "claude" || harness === "codex" || harness === "cursor" || harness === "antigravity") return { kind: "plan", plan: harness };
  const gateway = modelId.split("/")[1] ?? "";
  if (gateway === "opencode-go") return { kind: "plan", plan: "opencode-go" };
  if (gateway === "opencode") return { kind: "metered", channel: "opencode-zen" };
  return { kind: "metered", channel: `opencode-${gateway || "unknown"}` };
}

/** The models.dev price table and model id a route bills against. */
function priceFor(snapshot: ModelRegistrySnapshot, harness: RouteHarness, modelId: string): ModelRegistryPrice | null {
  const segments = modelId.split("/");
  const name = segments[segments.length - 1] ?? modelId;
  let channel: string | null = null;
  if (harness === "claude") channel = "anthropic";
  else if (harness === "codex") channel = "openai";
  else if (harness === "opencode") {
    const gateway = segments[1] ?? "";
    channel = gateway === "opencode" ? "opencode" : gateway;
  } else if (harness === "antigravity") {
    channel = name.startsWith("claude") ? "anthropic" : name.startsWith("gemini") ? "google" : null;
  }
  if (!channel) return null;
  const table = snapshot.prices[channel];
  return table?.[name] ?? table?.[name.replace(/-20\d{6}$/, "")] ?? null;
}

export type AgentScoreFit = { intercept: number; slope: number; rows: number };

/**
 * Agent score as a line in the Intelligence Index, fitted from the snapshot's
 * own single-model agent rows, so the line moves with every refresh.
 */
export function fitAgentScore(snapshot: ModelRegistrySnapshot): AgentScoreFit {
  const bySlug = new Map(snapshot.models.map((model) => [model.slug, model]));
  const points: Array<[number, number]> = [];
  for (const row of snapshot.agents) {
    if (row.pair || !row.modelSlug || row.score == null) continue;
    const index = bySlug.get(row.modelSlug)?.intelligenceIndex;
    if (index == null) continue;
    points.push([index / 100, row.score]);
  }
  // Too few rows to trust a fresh fit: keep the 2026-09-29 line.
  if (points.length < 8) return { intercept: -0.059, slope: 1.284, rows: points.length };
  const meanX = points.reduce((sum, [x]) => sum + x, 0) / points.length;
  const meanY = points.reduce((sum, [, y]) => sum + y, 0) / points.length;
  let covariance = 0;
  let variance = 0;
  for (const [x, y] of points) {
    covariance += (x - meanX) * (y - meanY);
    variance += (x - meanX) ** 2;
  }
  const slope = variance > 0 ? covariance / variance : 0;
  return { intercept: meanY - slope * meanX, slope, rows: points.length };
}

type FamilyIndex = Map<string, ModelRegistryModel[]>;

function indexFamilies(snapshot: ModelRegistrySnapshot): FamilyIndex {
  const families: FamilyIndex = new Map();
  for (const model of snapshot.models) {
    const list = families.get(model.releaseSlug) ?? [];
    list.push(model);
    families.set(model.releaseSlug, list);
  }
  return families;
}

/**
 * The variant for an effort level. Exact when AA measured that level;
 * otherwise the family's best-measured variant, with the index scaled by the
 * effort curve.
 */
function variantFor(
  family: ModelRegistryModel[] | undefined,
  effort: string | null,
): { model: ModelRegistryModel; index: number | null; scaled: boolean } | null {
  if (!family?.length) return null;
  const wanted = aaEffortFor(effort);
  const exact = family.find((model) => model.effort === wanted) ?? (wanted ? null : family.find((model) => !model.effort));
  if (exact) return { model: exact, index: exact.intelligenceIndex, scaled: false };
  const base = family.find((model) => model.effort === "max")
    ?? family.find((model) => model.effort === "xhigh")
    ?? [...family].sort((a, b) => (b.intelligenceIndex ?? 0) - (a.intelligenceIndex ?? 0))[0]!;
  const baseShare = base.effort ? EFFORT_SHARE_OF_MAX[base.effort] : undefined;
  const wantedShare = wanted ? EFFORT_SHARE_OF_MAX[wanted] : undefined;
  const index = base.intelligenceIndex != null && baseShare && wantedShare
    ? base.intelligenceIndex * (wantedShare / baseShare)
    : base.intelligenceIndex;
  return { model: base, index, scaled: Boolean(baseShare && wantedShare && wanted !== base.effort) };
}

function measuredAgentRow(
  agents: readonly ModelRegistryAgentRow[],
  harness: RouteHarness,
  slug: string,
): ModelRegistryAgentRow | null {
  const name = AA_HARNESS_NAME[harness]?.toLowerCase();
  if (!name) return null;
  // AA's casing drifts (`Opencode`, then `OpenCode`), so match without case.
  return agents.find((row) => !row.pair && row.modelSlug === slug && row.agent.toLowerCase().startsWith(name) && row.score != null) ?? null;
}

const EFFORT_LADDER = ["low", "medium", "high", "xhigh", "max"] as const;

/** A bench or route effort on the ladder; a default or unknown level reads as high. */
function effortStep(effort: string | null): number {
  const value = aaEffortFor(effort);
  const index = value ? (EFFORT_LADDER as readonly string[]).indexOf(value) : -1;
  return index >= 0 ? index : 2;
}

/** A bench effort that means "whatever the app runs by default". */
function benchEffort(effort: string | null): string | null {
  return !effort || effort === "default" || effort === "enabled" ? null : effort;
}

type UsageIndex = Map<string, { rows: Map<string, ModelRegistryUsageRow & { rank: number }>; coverage: number }>;

function indexUsage(rows: readonly ModelRegistryUsageRow[] | undefined): UsageIndex {
  const out: UsageIndex = new Map();
  if (!rows?.length) return out;
  const byApp = new Map<string, ModelRegistryUsageRow[]>();
  for (const row of rows) {
    if (!row.harness) continue;
    const list = byApp.get(row.harness) ?? [];
    list.push(row);
    byApp.set(row.harness, list);
  }
  for (const [app, list] of byApp) {
    const named = list.filter((row) => row.releaseSlug).sort((a, b) => b.shareOfHarness - a.shareOfHarness);
    const byRelease = new Map<string, ModelRegistryUsageRow & { rank: number }>();
    named.forEach((row, index) => {
      if (!byRelease.has(row.releaseSlug!)) byRelease.set(row.releaseSlug!, { ...row, rank: index + 1 });
    });
    out.set(app, { rows: byRelease, coverage: Math.min(1, named.reduce((sum, row) => sum + row.shareOfHarness, 0)) });
  }
  return out;
}

function usageFor(index: UsageIndex, harness: RouteHarness, family: string): RouteUsage | null {
  const app = index.get(harness);
  if (!app) return null;
  const row = app.rows.get(family);
  return row
    ? { share: row.shareOfHarness, interruptRate: row.interruptRate, failRate: row.failRate, rank: row.rank, appCoverage: app.coverage }
    : { share: 0, interruptRate: null, failRate: null, rank: null, appCoverage: app.coverage };
}

/**
 * The Bug Hunt arm for a route: this app's arms of the model first, at the
 * route's effort or the nearest one run (a tie goes to the lower effort); with
 * none in this app, the same model's nearest-effort arm elsewhere (the best of
 * them), marked `sameApp: false` so the planner discounts it.
 */
export function bugHuntFor(
  rows: readonly ModelRegistryBugHuntRow[] | undefined,
  harness: RouteHarness,
  family: string,
  effort: string | null,
): RouteBugHunt | null {
  if (!rows?.length) return null;
  const own = rows.filter((row) => row.releaseSlug === family);
  if (!own.length) return null;
  const sameApp = own.filter((row) => row.harness === harness);
  const pool = sameApp.length ? sameApp : own;
  const wanted = effortStep(effort);
  const distance = (row: ModelRegistryBugHuntRow) => Math.abs(effortStep(benchEffort(row.effort)) - wanted);
  const nearest = Math.min(...pool.map(distance));
  const best = pool
    .filter((row) => distance(row) === nearest)
    .sort((a, b) => effortStep(benchEffort(a.effort)) - effortStep(benchEffort(b.effort)) || b.fixed - a.fixed)[0]!;
  const top = new Map<string, number>();
  if (sameApp.length) {
    for (const row of rows) {
      if (row.harness !== harness || !row.releaseSlug) continue;
      top.set(row.releaseSlug, Math.max(top.get(row.releaseSlug) ?? 0, row.fixed));
    }
  }
  const mine = top.get(family);
  return {
    fixed: best.fixed,
    effort: benchEffort(best.effort),
    exactEffort: nearest === 0,
    sameApp: sameApp.length > 0,
    wallMinutes: best.wallMinutes,
    costUsd: best.costUsd,
    rankInApp: mine != null ? 1 + [...top.values()].filter((value) => value > mine).length : null,
  };
}

/**
 * The route a task would run on anyway. Claude subagents name a model by
 * alias (`opus`, `sonnet`, `haiku`) or leave it to the parent (`inherit`).
 * An unknown effort (null) takes the model's default effort, then `high`, then
 * none; a known effort the catalog does not list falls back the same way.
 * The exact model id wins over its family: OpenCode serves one model through
 * several gateways (`opencode-go/…` on the Go plan, `deepseek/…` metered), and
 * the gateway decides who bills the route. A harness preset can run another
 * harness's model (OpenCode Go's DeepSeek inside Claude Code); when the harness
 * lists no such model, the route that serves the same bare model id elsewhere
 * stands in, since that gateway bills it.
 */
export function findReferenceRoute(
  routes: readonly ModelRoute[],
  harness: string,
  model: string | null,
  effort: string | null,
): ModelRoute | null {
  if (!model) return null;
  const inHarness = routes.filter((route) => route.harness === harness);
  const alias = model.toLowerCase();
  const exact = inHarness.filter((route) => route.modelId.toLowerCase() === alias);
  const family = ["opus", "sonnet", "haiku", "fable"].includes(alias)
    ? registryFamilyForModelId(inHarness.find((route) => route.modelId.toLowerCase().includes(alias))?.modelId ?? model)
    : registryFamilyForModelId(model);
  let candidates = exact.length ? exact : inHarness.filter((route) => registryFamilyForModelId(route.modelId) === family);
  if (!candidates.length && !alias.includes("/")) {
    // A plan gateway (OpenCode Go) before a metered one (Zen): presets bill a plan.
    candidates = routes
      .filter((route) => route.modelId.toLowerCase().endsWith(`/${alias}`))
      .sort((a, b) => Number(a.billing.kind !== "plan") - Number(b.billing.kind !== "plan"));
  }
  if (!candidates.length) return null;
  return (effort != null ? candidates.find((route) => route.effort === effort) : undefined)
    ?? candidates.find((route) => route.defaultEffort)
    ?? candidates.find((route) => route.effort === "high")
    ?? candidates.find((route) => route.effort === null)
    ?? candidates[0]!;
}

export type CatalogModel = { provider: string; info: AgentChatModelInfo };

/** Every route of the given models, one per effort level they offer. */
export function buildModelRoutes(models: readonly CatalogModel[], snapshot: ModelRegistrySnapshot): ModelRoute[] {
  const families = indexFamilies(snapshot);
  const fit = fitAgentScore(snapshot);
  const usage = indexUsage(snapshot.usage);
  const routes: ModelRoute[] = [];
  for (const { provider, info } of models) {
    const harness = routeHarnessOf(provider);
    if (!harness) continue;
    const modelId = info.modelId ?? info.id;
    const efforts: Array<string | null> = info.reasoningEfforts?.length
      ? info.reasoningEfforts.map((entry) => entry.effort)
      : [null];
    const familySlug = registryFamilyForModelId(modelId);
    const family = families.get(familySlug);
    const routeUsage = usageFor(usage, harness, family?.[0]?.releaseSlug ?? familySlug);
    for (const effort of efforts) {
      const variant = variantFor(family, effort);
      const measured = variant && !variant.scaled ? measuredAgentRow(snapshot.agents, harness, variant.model.slug) : null;
      let quality: RouteQuality = { score: null, source: "none", effortScaled: false };
      if (measured?.score != null) {
        quality = { score: measured.score, source: "aa_agent_row", effortScaled: false };
      } else if (variant?.index != null) {
        const score = fit.intercept + fit.slope * (variant.index / 100);
        quality = { score: Math.max(0, Math.min(1, score)), source: "aa_index_fit", effortScaled: variant.scaled };
      }
      routes.push({
        id: `${harness}|${modelId}|${effort ?? "-"}`,
        harness,
        modelId,
        displayName: info.displayName,
        effort,
        defaultEffort: effort != null && effort === (info.defaultReasoningEffort ?? null),
        billing: routeBillingFor(harness, modelId),
        registrySlug: variant?.model.slug ?? null,
        quality,
        costPerIndexTaskUsd: variant?.model.costPerIndexTaskUsd ?? null,
        secondsPerIndexTask: variant?.model.secondsPerIndexTask ?? null,
        outputTokensPerSecond: variant?.model.outputTokensPerSecond ?? null,
        price: priceFor(snapshot, harness, modelId),
        listOutputUsd: variant?.model.price?.output ?? family?.find((model) => model.price?.output != null)?.price.output ?? null,
        usage: routeUsage,
        bugHunt: bugHuntFor(snapshot.bugHunt, harness, family?.[0]?.releaseSlug ?? familySlug, effort),
      });
    }
  }
  return routes;
}
