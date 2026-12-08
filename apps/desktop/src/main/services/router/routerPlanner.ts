/**
 * DAEX Router's planner (ADE-159): which app, model and effort runs a router
 * chat's coordinator and each kind of helper work.
 *
 * Two parts:
 * - A program fence (`fenceRoutes`): from every rated route on the lane's
 *   machine (routeCatalog), keep what the account allows and the machine has
 *   signed in, apply the tier's budget, drop plans with no room, and rank a
 *   shortlist per role. Its top choice is the program pick.
 * - An AI pick: one cheap model reads short cards of the shortlist and picks
 *   the coordinator and a helper per task kind. The caller runs the model;
 *   this file builds the prompt (`buildRouterPickPrompt`) and checks the
 *   answer (`applyRouterPick`): an id that is not on its role's shortlist
 *   falls back to the program pick.
 *
 * ## Quality, per role (`routeRoleScore`)
 *
 * In two sentences: a coordinator scores its benchmark strength (the mean of
 * its Bug Hunt fixes out of 105 and its Coding Agent Index score in that app,
 * whichever exist) times a real-use factor from 0.85 to 1 that grows with its
 * share of that app's turns on T3 Code and drops with its interrupt and fail
 * rates. Edit and review helpers score Bug Hunt first (that app, model and
 * effort, else the nearest effort), then the Index; read-only and test helpers
 * only need to clear a floor, and then the cheapest step wins (the faster on
 * a tie).
 *
 * The weights:
 * - Bug Hunt = fixes / 105. An arm from another app or a routed path counts
 *   at 80% (`ROUTER_CROSS_APP_BUG_HUNT`).
 * - Index = the Coding Agent Index (the app's own row, else the line fitted
 *   from the Intelligence Index) × 0.9, which puts it on Bug Hunt's scale: on
 *   the 27 arms that have both, the Index ran about 10% higher (2026-12-03).
 * - Real use = 0.85 + 0.15 × u − p. u is the log of the model's share of the
 *   app's turns, from 0 at 0.2% to 1 at 50%. p = 1.5 × (interrupt rate + fail
 *   rate − 4%), from 0 to 0.3. When the app's rows name too few of its turns
 *   to say (OpenCode, Cursor, Antigravity), u = 0.5 and the rates count only
 *   when the model has a row.
 * - A model under 0.2% of an app's turns (where the rows can say so) is never
 *   the program's coordinator while a used model clears the tier, unless its
 *   same-app Bug Hunt arm is within 10% of the shortlist's best.
 *
 * ## Cost, in what the person pays (`planStepCost`)
 *
 * A plan route's step costs the percent of the plan's tightest live window it
 * would use: the step's API-priced dollars over the account's measured dollars
 * per percent (`routerCore`'s burn rate for that window), or, before anything
 * was measured, the plan-value estimate (`ROUTER_PLAN_VALUE_MULTIPLIER_ESTIMATE`:
 * Claude Max about 46× its price, ChatGPT Pro about 10×). Routes rank on the
 * share of the room left that the step would use, so a percent of a plan that
 * is 80% used costs four and a half times one of a plan at 10%. A step bigger
 * than the room left is dropped, and a plan near its limit is left out
 * (`routerCore`'s `blockedReason`). The coordinator runs many steps, so its
 * plan must hold the whole task (`ROUTER_JOB` by its size) and still keep
 * `COORDINATOR_MIN_ROOM_PERCENT` of the window free (while some plan can);
 * helpers then see its plan as already holding those steps. At Medium and
 * High, edit and review helpers take the best edit score after a discount
 * for the share of the room left that one step uses (a step that eats 20% of
 * what is left counts at 80% of its score); at Low, and for read and test
 * helpers, the cheapest over the floor wins. So when quality is close, work
 * lands on the plans with the most room. Metered
 * API routes rank only behind plan routes, in dollars.
 *
 * "Expensive" (the tier's `maxExpensiveEffort` cap): a model whose list output
 * price is at least $10 per million tokens on its channel (models.dev, the
 * route's own price). With no price listed, a model whose dearest effort costs
 * at least $2 per Intelligence Index task. Claude Opus and Sonnet, GPT Sol and
 * Astra are expensive; Haiku, GPT Luna, DeepSeek Flash are not, so a cheap
 * model may run at max effort while the tier's step-cost ceiling allows it.
 *
 * Effort follows the brief's size for helpers (`estimateDaexRouterTaskSize`):
 * small briefs run low or medium on the cheapest model over the kind's floor,
 * large ones high or xhigh, within the tier.
 *
 * Pure: no I/O and no clock reads. The chat service supplies the routes, the
 * plan states, the settings and the signed-in apps, and runs the AI call.
 */
import {
  DAEX_ROUTER_EFFORT_ORDER,
  DAEX_ROUTER_ROUTABLE_PROVIDERS,
  DAEX_ROUTER_TASK_KINDS,
  DAEX_ROUTER_TIER_BUDGETS,
  formatDaexRouterPercent,
  isDaexRouterProvider,
  isRouterExcludedFreeModelId,
  isRouterVendorGatewayModel,
  type DaexRouterHelperPick,
  type DaexRouterPlan,
  type DaexRouterPlanShare,
  type DaexRouterPlanStep,
  type DaexRouterProvider,
  type DaexRouterReceipt,
  type DaexRouterReceiptRow,
  type DaexRouterRoute,
  type DaexRouterSettings,
  type DaexRouterTaskKind,
  type DaexRouterTaskSize,
  type DaexRouterTier,
} from "../../../shared/daexRouter";
import type { AdeTurnUsageRecord } from "../../../shared/types/turnUsage";
import type { ModelRegistrySnapshot } from "../../../shared/routerRegistry";
import { registryFamilyForModelId, routeBillingFor, routeHarnessOf, type ModelRoute, type RouteUsage } from "./routeCatalog";
import { classifyRouterTaskDetailed, estimatedPlanUsdPerPercent, MEASURED_RATE_MAX_RATIO, ROUTER_QUALITY_TOLERANCE, type PlanState, type RouterTaskKind } from "./routerCore";

// ---------------------------------------------------------------------------
// Budget helpers
// ---------------------------------------------------------------------------

/** The Claude aliases a blocked-models entry may name (`opus` blocks every Opus version). */
const CLAUDE_ALIASES = ["opus", "sonnet", "haiku", "fable"] as const;
/** List output price (USD per million tokens) at or above which a model is expensive. */
export const ROUTER_EXPENSIVE_OUTPUT_USD_PER_MTOK = 10;
/** With no list price: the dearest effort's cost per Intelligence Index task at or above which a model is expensive. */
export const ROUTER_EXPENSIVE_STEP_USD_FALLBACK = 2;

/** Effort names DAEX stores, as a rank on DAEX_ROUTER_EFFORT_ORDER. Unknown names rank as high. */
export function routerEffortRank(effort: string | null | undefined): number {
  if (effort == null) return 0;
  const value = effort.toLowerCase();
  if (value === "none") return 0;
  if (value === "ultra" || value === "ultracode" || value === "thinking") return DAEX_ROUTER_EFFORT_ORDER.indexOf("max");
  const index = (DAEX_ROUTER_EFFORT_ORDER as readonly string[]).indexOf(value);
  return index >= 0 ? index : DAEX_ROUTER_EFFORT_ORDER.indexOf("high");
}

function modelKey(route: Pick<ModelRoute, "harness" | "modelId">): string {
  return `${route.harness}|${route.modelId}`;
}

/**
 * See the file comment. `dearestStepUsd` is the model's highest cost per index
 * task over its efforts; `familyOutputUsd` the highest list output price any
 * channel of the same model shows. A plan app (Codex, Claude) lists no price
 * of its own, so its routes take the model's first-party price, then the
 * price another channel of the same model lists, before the step fallback.
 */
export function isExpensiveRoute(
  route: Pick<ModelRoute, "price" | "listOutputUsd">,
  dearestStepUsd: number | null,
  familyOutputUsd: number | null = null,
): boolean {
  const output = route.price?.output ?? route.listOutputUsd ?? familyOutputUsd;
  if (output != null) return output >= ROUTER_EXPENSIVE_OUTPUT_USD_PER_MTOK;
  return dearestStepUsd != null && dearestStepUsd >= ROUTER_EXPENSIVE_STEP_USD_FALLBACK;
}

/** A route with no effort level priced like its model's dearest effort runs at that effort: max. */
const NO_EFFORT_AT_MAX_SHARE = 0.95;

export function isRouterVendorGatewayRoute(route: Pick<ModelRoute, "harness" | "modelId">): boolean {
  return isRouterVendorGatewayModel(route.harness, route.modelId);
}

/** A Claude alias ("opus") blocks every version of it; anything else matches the id, its bare name or its family. */
function blockedMatches(blocked: readonly string[], modelId: string): boolean {
  if (!blocked.length) return false;
  const id = modelId.toLowerCase();
  const bare = id.split("/").pop() ?? id;
  const family = registryFamilyForModelId(modelId);
  return blocked.some((entry) => {
    const value = entry.trim().toLowerCase();
    if (!value) return false;
    const valueBare = value.split("/").pop() ?? value;
    if ((CLAUDE_ALIASES as readonly string[]).includes(value)) return family.startsWith(`claude-${value}`);
    return value === id || valueBare === bare || registryFamilyForModelId(value) === family;
  });
}

/**
 * A model's line and version: `gpt-6.2-sol` is line `gpt-|-sol` at [6, 2],
 * `claude-opus-5-5` is `claude-opus-|` at [5, 5]. A date suffix and a speed
 * suffix (`-ultrafast`) are not part of the version. Null for an id with no
 * version number.
 */
export function modelLineOf(modelId: string): { line: string; version: number[] } | null {
  const bare = (modelId.toLowerCase().split("/").pop() ?? "").replace(/-\d{8}$/, "").replace(/-ultrafast$/, "");
  const match = /^(.*?)(\d+(?:[.-]\d+)*)(.*)$/.exec(bare);
  if (!match) return null;
  const version = match[2]!.split(/[.-]/).map(Number);
  if (version.some((part) => !Number.isFinite(part))) return null;
  return { line: `${match[1]}|${match[3]}`, version };
}

function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

function channelOf(route: ModelRoute): string {
  const billing = route.billing as { kind: string; plan?: string; channel?: string };
  return `${route.harness}|${billing.kind}|${billing.plan ?? billing.channel ?? ""}`;
}

/**
 * Model keys (`harness|modelId`) a newer model of the same line replaces on
 * the same app and channel: GPT-5.6 Luna once GPT-6 Luna is there, Fable 5.1
 * once Fable 5.2 is. People move to the newest of a line, so Router does too
 * (the owner: "nobody uses 5.6 Luna").
 */
export function supersededModelKeys(routes: readonly ModelRoute[]): Set<string> {
  const newest = new Map<string, number[]>();
  const lines = new Map<string, { group: string; version: number[] }>();
  for (const route of routes) {
    const parsed = modelLineOf(route.modelId);
    if (!parsed) continue;
    const group = `${channelOf(route)}|${parsed.line}`;
    lines.set(modelKey(route), { group, version: parsed.version });
    const top = newest.get(group);
    if (!top || compareVersions(parsed.version, top) > 0) newest.set(group, parsed.version);
  }
  const out = new Set<string>();
  for (const [key, { group, version }] of lines) {
    if (compareVersions(version, newest.get(group)!) < 0) out.add(key);
  }
  return out;
}

/** Efforts that duplicate max under another name, or a special mode Router does not choose. */
const SKIPPED_EFFORTS = new Set(["ultra", "ultracode", "thinking"]);

function billingOf(route: ModelRoute): DaexRouterRoute["billing"] {
  if (route.billing.kind === "plan") return "plan";
  if (route.billing.kind === "metered") return "api";
  return "unknown";
}

// ---------------------------------------------------------------------------
// Quality per role (see the file comment)
// ---------------------------------------------------------------------------

/** The Coding Agent Index × this reads on Bug Hunt's fixes/105 scale. */
export const ROUTER_INDEX_TO_BUG_HUNT = 0.9;
/** A Bug Hunt arm from another app or a routed path counts at this share. */
export const ROUTER_CROSS_APP_BUG_HUNT = 0.8;
/** Below this share of an app's turns, a model is unused there. */
export const ROUTER_UNUSED_SHARE = 0.002;
/** An app's usage rows can call a model unused only when they name at least this share of its turns. */
const USAGE_COVERAGE_MIN = 0.5;
/** The share of turns at which real use stops adding (`u` = 1). */
const USAGE_SHARE_FULL = 0.5;
/** Interrupts plus failures up to this rate cost nothing. */
const RELIABILITY_FREE_RATE = 0.04;

/** Which scoring a task kind uses. */
export type RouterRole = "coordinator" | "edit" | "light";

export function routerRoleForKind(kind: DaexRouterTaskKind): Exclude<RouterRole, "coordinator"> {
  return kind === "read_only" || kind === "test_run" ? "light" : "edit";
}

/** Bug Hunt fixes / 105, discounted when the arm ran in another app. Null with no arm. */
export function routeBugHuntScore(route: Pick<ModelRoute, "bugHunt">): number | null {
  const arm = route.bugHunt;
  if (!arm) return null;
  return (arm.fixed / 105) * (arm.sameApp ? 1 : ROUTER_CROSS_APP_BUG_HUNT);
}

function indexScore(route: Pick<ModelRoute, "quality">): number | null {
  return route.quality.score != null ? route.quality.score * ROUTER_INDEX_TO_BUG_HUNT : null;
}

/** Whether the app's usage rows can speak for this model at all. */
function usageKnown(usage: RouteUsage | null | undefined): usage is RouteUsage {
  return usage != null && (usage.rank != null || usage.appCoverage >= USAGE_COVERAGE_MIN);
}

/** Real use in the app as a multiplier, 0.55 to 1; 0.925 when the rows cannot say. */
export function realUseFactor(usage: RouteUsage | null | undefined): number {
  const known = usageKnown(usage);
  const u = !known
    ? 0.5
    : usage.share <= ROUTER_UNUSED_SHARE
      ? 0
      : Math.min(1, Math.log(usage.share / ROUTER_UNUSED_SHARE) / Math.log(USAGE_SHARE_FULL / ROUTER_UNUSED_SHARE));
  const rates = known && usage.rank != null ? (usage.interruptRate ?? 0) + (usage.failRate ?? 0) : RELIABILITY_FREE_RATE;
  const penalty = Math.min(0.3, Math.max(0, (rates - RELIABILITY_FREE_RATE) * 1.5));
  return 0.85 + 0.15 * u - penalty;
}

/** A model the app's rows say almost nobody runs there (under 0.2% of its turns). */
export function isUnusedInApp(route: Pick<ModelRoute, "usage">): boolean {
  return usageKnown(route.usage) && route.usage.share < ROUTER_UNUSED_SHARE;
}

/** A route's quality for one role, on Bug Hunt's 0..1 scale. Null when no data covers it. */
export function routeRoleScore(route: Pick<ModelRoute, "quality" | "bugHunt" | "usage">, role: RouterRole): number | null {
  const bugHunt = routeBugHuntScore(route);
  const index = indexScore(route);
  if (role === "edit") return bugHunt ?? index;
  if (role === "light") return index ?? bugHunt;
  const parts = [bugHunt, index].filter((value): value is number => value != null);
  if (!parts.length) return null;
  return (parts.reduce((sum, value) => sum + value, 0) / parts.length) * realUseFactor(route.usage);
}

// ---------------------------------------------------------------------------
// Cost in plan share (see the file comment)
// ---------------------------------------------------------------------------

/**
 * What a whole task takes, by the brief's size: the first five hours of 527
 * real chats with their helpers (25th, 50th and 75th percentile), as average
 * turns and as API-priced dollars on a model at `JOB_OUTPUT_USD` (they mostly
 * ran on Opus 5.5). The coordinator's plan must hold all of it in every live
 * window, the 5-hour one included: GPT-6.2 Astra emptied a ChatGPT Plus 5-hour
 * window four minutes into a medium task ($6.30).
 */
const ROUTER_JOB: Record<DaexRouterTaskSize, { steps: number; usd: number }> = {
  small: { steps: 3, usd: 3 },
  medium: { steps: 8, usd: 13 },
  large: { steps: 16, usd: 33 },
};
const JOB_OUTPUT_USD = 20;

/**
 * A whole task's API-priced cost on one route: the larger of its steps and the
 * real chats' dollars scaled by the model's price. Steps alone run low where
 * the turns behind them were short.
 */
function jobUsdFor(size: DaexRouterTaskSize, stepUsd: number | null, outputUsd: number | null): number | null {
  const byStep = stepUsd != null ? stepUsd * ROUTER_JOB[size].steps : null;
  const byPrice = outputUsd != null ? ROUTER_JOB[size].usd * (outputUsd / JOB_OUTPUT_USD) : null;
  return byStep == null ? byPrice : Math.max(byStep, byPrice ?? 0);
}

/** A plan hosts the coordinator only if this much of its window stays free after the task (while another can). */
export const COORDINATOR_MIN_ROOM_PERCENT = 25;
/** A roomy plan's coordinator must score at least this share of the best that fits to go first. */
const ROOMY_SCORE_SHARE = 0.85;

export type RouterPlanCost = DaexRouterPlanStep & {
  /** The step's share of the room left in its binding window: what plan routes rank on. */
  shareOfRoom: number;
  /** False when the step is bigger than some window's room. */
  fits: boolean;
  /** Steps that fit in the tightest live window, the 5-hour one included. */
  stepsLeft: number;
};

/**
 * What one step of `stepUsd` (API-priced) would use of a plan. Each live
 * window prices the step with its own burn rate (the plan's rate on that
 * window type, else the estimate). The binding window is the budget window
 * (weekly, monthly) whose room the step eats most: the 5-hour window refills
 * within hours, so it limits how many steps fit now (`fits`, `stepsLeft`) but
 * does not set the price unless the plan has no other window. `reservedUsd`
 * is spent from every window first (the coordinator's share, for helpers).
 * Null when the step has no price.
 */
export function planStepCost(stepUsd: number | null, plan: string, state: PlanState | undefined, reservedUsd = 0): RouterPlanCost | null {
  if (stepUsd == null) return null;
  // A reading that is not a number is no reading; one outside 0–100 is held to it.
  const windows = (state?.windows ?? []).filter((window) => window.live !== false && window.percentUsed != null && Number.isFinite(window.percentUsed));
  const readings = windows.length
    ? windows.map((window) => ({ windowType: window.windowType, used: Math.max(0, Math.min(100, window.percentUsed!)), rate: window.usdPerPercent ?? (window.windowType === state?.rateWindow ? state?.usdPerPercent : null) ?? null }))
    : [{ windowType: state?.rateWindow ?? "weekly", used: 0, rate: state?.usdPerPercent ?? null }];
  const hasBudgetWindow = readings.some((reading) => reading.windowType !== "five_hour");
  let binding: RouterPlanCost | null = null;
  let fits = true;
  let stepsLeft = Number.POSITIVE_INFINITY;
  for (const reading of readings) {
    const estimate = estimatedPlanUsdPerPercent(plan, reading.windowType, state?.planName);
    const measured = reading.rate != null && Number.isFinite(reading.rate) && reading.rate > 0 ? reading.rate : null;
    const rate = measured ?? estimate;
    // A measured rate held at the clamp (`trustedPlanRate`) says only "the
    // estimate, ×3 or ÷3": it is an estimate too.
    const clamped = measured != null && estimate != null
      && [estimate * MEASURED_RATE_MAX_RATIO, estimate / MEASURED_RATE_MAX_RATIO].some((bound) => Math.abs(measured - bound) <= bound * 1e-6);
    if (rate == null || rate <= 0) continue;
    const percent = stepUsd / rate;
    const room = Math.max(0, 100 - reading.used - reservedUsd / rate);
    if (percent > room) fits = false;
    stepsLeft = Math.min(stepsLeft, percent > 0 ? room / percent : Number.POSITIVE_INFINITY);
    if (hasBudgetWindow && reading.windowType === "five_hour") continue;
    const shareOfRoom = room > 0 ? percent / room : Number.POSITIVE_INFINITY;
    if (!binding || shareOfRoom > binding.shareOfRoom) {
      binding = { plan, windowType: reading.windowType, percent, roomPercent: room, estimated: measured == null || clamped, shareOfRoom, fits: true, stepsLeft: 0 };
    }
  }
  return binding ? { ...binding, fits, stepsLeft } : null;
}


// ---------------------------------------------------------------------------
// The fence
// ---------------------------------------------------------------------------

export type RouterFenceInput = {
  routes: readonly ModelRoute[];
  tier: DaexRouterTier;
  /** Only the lists the fence reads. */
  settings: Pick<DaexRouterSettings, "apps" | "blockedModels">;
  /** Routable apps signed in on the lane's machine. */
  signedIn: ReadonlySet<string>;
  /** Live plan states by plan name (`routerCore.planStatesFromBurnRates`). */
  plans: ReadonlyMap<string, PlanState>;
  /** This machine's real turn costs by app, model and effort (`routerTurnCosts`); steps are priced from them. */
  turnCosts?: RouterTurnCosts | null;
  /** The task's size: how much room its coordinator's plan must have. Medium when unknown. */
  taskSize?: DaexRouterTaskSize;
  /** API-priced dollars that running Router chats are still expected to use, by plan: spent before this task. */
  inFlightUsd?: ReadonlyMap<string, number>;
};

/**
 * Real turn costs from the turn ledger: completed turns' API-equivalent
 * dollars, by `harness|model family|effort` (and `harness|model family|*` for
 * every effort). What one coordinator step really uses of a plan.
 */
export type RouterTurnCosts = ReadonlyMap<string, { turns: number; meanUsd: number }>;

/** A bucket needs this many completed turns before its mean prices a step. */
export const ROUTER_TURN_COST_MIN_TURNS = 15;

function turnCostKey(harness: string, modelId: string, effort: string | null | "*"): string {
  return `${harness}|${registryFamilyForModelId(modelId)}|${effort ?? "-"}`;
}

/** Turn cost buckets from ledger rows: completed turns with an API-equivalent price. */
export function routerTurnCosts(turns: ReadonlyArray<{
  provider: string;
  status: string;
  servedModel: string | null;
  requestedModel: string | null;
  reasoningEffort: string | null;
  apiEquivalentUsd: number | null;
}>): RouterTurnCosts {
  const sums = new Map<string, { turns: number; usd: number }>();
  const add = (key: string, usd: number) => {
    const entry = sums.get(key) ?? { turns: 0, usd: 0 };
    entry.turns += 1;
    entry.usd += usd;
    sums.set(key, entry);
  };
  for (const turn of turns) {
    const harness = routeHarnessOf(turn.provider);
    const model = turn.servedModel ?? turn.requestedModel;
    const usd = turn.apiEquivalentUsd;
    if (!harness || !model || turn.status !== "completed" || usd == null || !Number.isFinite(usd) || usd <= 0) continue;
    add(turnCostKey(harness, model, turn.reasoningEffort?.toLowerCase() ?? null), usd);
    add(turnCostKey(harness, model, "*"), usd);
  }
  return new Map([...sums].map(([key, entry]) => [key, { turns: entry.turns, meanUsd: entry.usd / entry.turns }]));
}

/**
 * What one step of a route costs at API prices, for plan room: the mean of
 * this machine's real turns on that app, model and effort once there are
 * enough of them; else the Intelligence Index task cost scaled by how real
 * turns compare with index tasks on the routes that have data (`ratio`). The
 * index cost runs 1× to 30× a real turn depending on the model, so unscaled it
 * overstated the plan share and skewed the ranking. Tier caps still read the
 * index cost: it is the like-for-like price of a model.
 */
function stepUsdFor(route: ModelRoute, turnCosts: RouterTurnCosts | null | undefined, ratio: number): number | null {
  const exact = turnCosts?.get(turnCostKey(route.harness, route.modelId, route.effort?.toLowerCase() ?? null));
  if (exact && exact.turns >= ROUTER_TURN_COST_MIN_TURNS) return exact.meanUsd;
  return route.costPerIndexTaskUsd != null ? route.costPerIndexTaskUsd * ratio : null;
}

/** The median real-turn-to-index-task cost ratio over routes with enough turns; 1 with none. */
function turnCostRatio(routes: readonly ModelRoute[], turnCosts: RouterTurnCosts | null | undefined): number {
  if (!turnCosts?.size) return 1;
  const ratios: number[] = [];
  const seen = new Set<string>();
  for (const route of routes) {
    if (route.costPerIndexTaskUsd == null || route.costPerIndexTaskUsd <= 0) continue;
    const key = turnCostKey(route.harness, route.modelId, route.effort?.toLowerCase() ?? null);
    const bucket = turnCosts.get(key);
    if (!bucket || bucket.turns < ROUTER_TURN_COST_MIN_TURNS || seen.has(key)) continue;
    seen.add(key);
    ratios.push(bucket.meanUsd / route.costPerIndexTaskUsd);
  }
  if (!ratios.length) return 1;
  ratios.sort((a, b) => a - b);
  const mid = Math.floor(ratios.length / 2);
  return ratios.length % 2 ? ratios[mid]! : (ratios[mid - 1]! + ratios[mid]!) / 2;
}

export type RouterCandidate = {
  /** The route id (`harness|modelId|effort`): what the AI pick answers with. */
  id: string;
  route: ModelRoute;
  provider: DaexRouterProvider;
  /** The coordinator score (`routeRoleScore`). */
  score: number;
  /** Scores for helper roles. */
  editScore: number | null;
  lightScore: number | null;
  stepCostUsd: number | null;
  expensive: boolean;
  billing: DaexRouterRoute["billing"];
  /** Share of the plan's binding window still free, 0..1; null when not a plan. */
  planRoom: number | null;
  /** What one step uses of the plan; null when not a plan route or unpriced. */
  planCost: RouterPlanCost | null;
  /** What the whole task may cost at API prices, and may use of the plan. */
  jobUsd: number | null;
  jobCost: RouterPlanCost | null;
};

export type RouterShortlist = {
  tier: DaexRouterTier;
  coordinator: RouterCandidate[];
  helpers: Record<DaexRouterTaskKind, RouterCandidate[]>;
  /** Every route that passed the fence, priced as a helper (after the coordinator's reserve). */
  passed: RouterCandidate[];
  /** Routes that passed every fence step before the role cuts. */
  size: number;
  notes: string[];
  /** Coordinators whose plan cannot hold the whole task: never a first pick, only a later fallback. */
  backups: RouterCandidate[];
  /**
   * The helper lists and pool for another coordinator: the AI's pick or a
   * named model. Its plan holds the reserve and its step caps each helper.
   */
  helpersFor?: (top: RouterCandidate | undefined) => Pick<RouterShortlist, "helpers" | "passed">;
  /** A route priced as this fence prices a coordinator (a named model that may sit outside the shortlist). */
  candidateFor?: (route: ModelRoute) => RouterCandidate;
};

/** Plan-billed first, then metered, then anything unpriced. */
function billingClass(candidate: RouterCandidate): number {
  if (candidate.billing === "plan") return 0;
  if (candidate.billing === "api") return 1;
  return 2;
}

/** What a candidate costs the person: plan routes their share of the room left, metered routes dollars. */
export function candidateRankCost(candidate: Pick<RouterCandidate, "billing" | "planCost" | "stepCostUsd">): number {
  if (candidate.billing === "plan") return candidate.planCost?.shareOfRoom ?? candidate.stepCostUsd ?? Number.POSITIVE_INFINITY;
  return candidate.stepCostUsd ?? Number.POSITIVE_INFINITY;
}

/**
 * Best first: billing class, then quality; inside `band` of the leader's
 * score the cheaper step wins (Low prefers cost, High near-best quality), the
 * faster one on a tie.
 */
function rank(candidates: readonly RouterCandidate[], band: number, scoreOf: (item: RouterCandidate) => number): RouterCandidate[] {
  const sorted = [...candidates].sort((a, b) => billingClass(a) - billingClass(b) || scoreOf(b) - scoreOf(a));
  const out: RouterCandidate[] = [];
  const pool = [...sorted];
  while (pool.length) {
    const leader = pool[0]!;
    const cls = billingClass(leader);
    const group = pool.filter((item) => billingClass(item) === cls && scoreOf(leader) - scoreOf(item) <= band);
    group.sort((a, b) => candidateRankCost(a) - candidateRankCost(b)
      || (a.route.secondsPerIndexTask ?? Number.POSITIVE_INFINITY) - (b.route.secondsPerIndexTask ?? Number.POSITIVE_INFINITY)
      || scoreOf(b) - scoreOf(a));
    out.push(...group);
    for (const item of group) pool.splice(pool.indexOf(item), 1);
  }
  return out;
}

/** How close to the best score counts as "as good" when the coordinator is ranked. */
const COORDINATOR_BAND: Record<DaexRouterTier, number> = { low: 1, medium: 0.04, high: 0.01 };
/** Cheapest over the floor: Low's helpers, and read and test helpers at every tier. */
const CHEAPEST_BAND = 1;
/** Over a tier's cost ceiling with nothing under it, routes up to this many times the cheapest step stand in. */
const OVER_CEILING_SHARE = 1.5;
/**
 * Kinds whose helper floor is a share of the coordinator's score, not a band
 * just under it: reading (Haiku 5.5 reads at about 0.59 of Fable 5.2's light
 * score; 0.55 keeps that class in), running tests and setup (commands and a
 * report, no deep thought: 0.4 keeps a small model at a medium effort in, so
 * a strong coordinator does not push it to xhigh at about 13 times the cost
 * a step) and small edits (a solid mid model, not the coordinator's class).
 * Review and large edits keep the band.
 */
const HELPER_FLOOR_SHARE: Partial<Record<DaexRouterTaskKind, number>> = { read_only: 0.55, test_run: 0.4, light_edit: 0.8 };
/** Room-discounted edit scores this close count as a tie, and the cheaper step wins. */
const VALUE_TIE_BAND = 0.005;

/** An edit score discounted by the share of the plan's room left one step uses. */
export function roomDiscountedScore(score: number, candidate: Pick<RouterCandidate, "billing" | "planCost">): number {
  const share = candidate.billing === "plan" ? candidate.planCost?.shareOfRoom ?? 0 : 0;
  return score * Math.max(0, 1 - Math.min(1, share));
}

function providerLabel(provider: string): string {
  switch (provider) {
    case "claude": return "Claude";
    case "codex": return "Codex";
    case "cursor": return "Cursor";
    case "opencode": return "OpenCode";
    case "opencode-go": return "OpenCode Go";
    case "antigravity": return "Antigravity";
    default: return provider;
  }
}

function candidateFor(
  route: ModelRoute,
  expensive: boolean,
  plans: ReadonlyMap<string, PlanState>,
  reservedUsd: ReadonlyMap<string, number>,
  stepUsd: number | null = route.costPerIndexTaskUsd,
  jobUsd: number | null = null,
): RouterCandidate {
  const plan = route.billing.kind === "plan" ? route.billing.plan : null;
  const planCost = plan ? planStepCost(stepUsd, plan, plans.get(plan), reservedUsd.get(plan) ?? 0) : null;
  const jobCost = plan ? planStepCost(jobUsd, plan, plans.get(plan), reservedUsd.get(plan) ?? 0) : null;
  return {
    id: route.id,
    route,
    provider: route.harness as DaexRouterProvider,
    score: routeRoleScore(route, "coordinator") ?? 0,
    editScore: routeRoleScore(route, "edit"),
    lightScore: routeRoleScore(route, "light"),
    stepCostUsd: stepUsd,
    expensive,
    billing: billingOf(route),
    jobUsd,
    jobCost,
    planRoom: planCost ? Math.max(0, Math.min(1, planCost.roomPercent / 100)) : null,
    planCost,
  };
}

export function fenceRoutes(input: RouterFenceInput): RouterShortlist {
  const budget = DAEX_ROUTER_TIER_BUDGETS[input.tier];
  const notes: string[] = [];
  const allowedApps = new Set<string>((input.settings.apps ?? DAEX_ROUTER_ROUTABLE_PROVIDERS).filter((app) => input.signedIn.has(app)));
  const dearest = new Map<string, number>();
  const familyDearest = new Map<string, number>();
  const familyOutput = new Map<string, number>();
  for (const route of input.routes) {
    const family = registryFamilyForModelId(route.modelId);
    const output = route.price?.output ?? route.listOutputUsd ?? null;
    if (output != null) familyOutput.set(family, Math.max(familyOutput.get(family) ?? 0, output));
    if (route.costPerIndexTaskUsd == null) continue;
    const key = modelKey(route);
    dearest.set(key, Math.max(dearest.get(key) ?? 0, route.costPerIndexTaskUsd));
    familyDearest.set(family, Math.max(familyDearest.get(family) ?? 0, route.costPerIndexTaskUsd));
  }
  const ratio = turnCostRatio(input.routes, input.turnCosts);
  const stepOf = (route: ModelRoute) => stepUsdFor(route, input.turnCosts, ratio);
  const maxEffort = routerEffortRank(budget.maxExpensiveEffort);
  const maxRank = routerEffortRank("max");
  // An app that names no effort (Antigravity's Claude models) runs the model
  // at the effort it was priced at; priced like the model's dearest effort, it
  // counts as max, so it cannot slip past a tier's effort cap.
  const effortRankOf = (route: ModelRoute): number => {
    if (route.effort != null) return routerEffortRank(route.effort);
    const top = familyDearest.get(registryFamilyForModelId(route.modelId));
    return route.costPerIndexTaskUsd != null && top != null && top > 0 && route.costPerIndexTaskUsd >= NO_EFFORT_AT_MAX_SHARE * top ? maxRank : 0;
  };
  const inFlight: ReadonlyMap<string, number> = input.inFlightUsd ?? new Map();
  const taskSize = input.taskSize ?? "medium";
  const jobUsdOf = (route: ModelRoute, size: DaexRouterTaskSize = taskSize) => jobUsdFor(size, stepOf(route), route.price?.output ?? route.listOutputUsd ?? familyOutput.get(registryFamilyForModelId(route.modelId)) ?? null);
  const blockedPlans = new Map<string, string>();
  const fullPlans = new Set<string>();
  const fenced: Array<{ route: ModelRoute; expensive: boolean }> = [];
  /** Routes the tier's cost ceiling alone kept out (see below). */
  const overCeiling: Array<{ route: ModelRoute; expensive: boolean }> = [];
  for (const route of input.routes) {
    if (route.effort && SKIPPED_EFFORTS.has(route.effort.toLowerCase())) continue;
    if (/-ultrafast$/i.test(route.modelId)) continue;
    // 1. Allowed, signed in, not blocked, never a free or DAEX Free model.
    if (!isDaexRouterProvider(route.harness) || !allowedApps.has(route.harness)) continue;
    if (route.billing.kind === "free" || isRouterExcludedFreeModelId(route.modelId)) continue;
    if (isRouterVendorGatewayRoute(route)) continue;
    if (blockedMatches(input.settings.blockedModels, route.modelId)) continue;
    if (route.quality.score == null && !route.bugHunt) continue;
    // 2. The tier's budget.
    const expensive = isExpensiveRoute(route, dearest.get(modelKey(route)) ?? null, familyOutput.get(registryFamilyForModelId(route.modelId)) ?? null);
    if (expensive && effortRankOf(route) > maxEffort) continue;
    const pricedOver = route.costPerIndexTaskUsd != null && route.costPerIndexTaskUsd > budget.maxStepCostUsd;
    // 3. No room: a plan near its limit, or a step bigger than the room left.
    if (route.billing.kind === "plan") {
      const state = input.plans.get(route.billing.plan);
      if (state?.blockedReason) {
        blockedPlans.set(route.billing.plan, state.blockedReason);
        continue;
      }
      if (planStepCost(stepOf(route), route.billing.plan, state, inFlight.get(route.billing.plan) ?? 0)?.fits === false) {
        fullPlans.add(route.billing.plan);
        continue;
      }
    }
    (pricedOver ? overCeiling : fenced).push({ route, expensive });
  }
  // The cost ceiling keeps a tier's own picks cheap; it must not leave the
  // person with no chat at all. When nothing the apps allow fits under it
  // (Antigravity alone at Low: every Gemini step costs more), the cheapest
  // routes over it stand in, and the plan says so.
  if (!fenced.length && overCeiling.length) {
    const cheapest = Math.min(...overCeiling.map((item) => item.route.costPerIndexTaskUsd ?? Number.POSITIVE_INFINITY));
    fenced.push(...overCeiling.filter((item) => (item.route.costPerIndexTaskUsd ?? Number.POSITIVE_INFINITY) <= OVER_CEILING_SHARE * cheapest));
    notes.push("Nothing you allow fits Router's cost cap for a step, so Router uses the cheapest model you allow.");
  }
  // An older version of a line goes only when a newer one passed too: a
  // blocked, disallowed or over-budget newest version leaves the older in.
  const superseded = supersededModelKeys(fenced.map((item) => item.route));
  const kept = fenced.filter((item) => !superseded.has(modelKey(item.route)));
  for (const [plan, reason] of blockedPlans) notes.push(`${providerLabel(plan)} has no room right now (${reason}), so Router left it out.`);
  for (const plan of fullPlans) if (!blockedPlans.has(plan)) notes.push(`Some ${providerLabel(plan)} models cost more per step than that plan has room for right now, so Router left them out.`);
  if (input.settings.apps && input.settings.apps.some((app) => !input.signedIn.has(app))) {
    const missing = input.settings.apps.filter((app) => !input.signedIn.has(app)).map(providerLabel);
    notes.push(`Not signed in on this computer: ${missing.join(", ")}.`);
  }
  const passed = kept.map(({ route, expensive }) => candidateFor(route, expensive, input.plans, inFlight, stepOf(route), jobUsdOf(route)));
  // Plans the person already pays for come first: metered API spend (an API
  // key, OpenCode Zen) is only a fallback for a role no plan route can fill,
  // and it never sets the quality bar plan routes are held to.
  const planFirst = (pool: readonly RouterCandidate[]): RouterCandidate[] => {
    const plans = pool.filter((item) => item.billing !== "api");
    return plans.length ? plans : [...pool];
  };
  const usable = planFirst(passed);
  if (usable.length && usable.every((item) => item.billing === "api")) {
    notes.push("No plan route fits this tier, so Router uses metered API spend.");
  }
  // 4. The coordinator's quality floor, against the best that passed; then
  // no model almost nobody runs in its app, while a used one clears the floor
  // (a strong same-app Bug Hunt arm overrides that).
  // The coordinator runs the whole task: its plan must hold all of it and
  // keep some room, else a plan with room left takes it.
  const afterReserve = (item: RouterCandidate) => {
    if (!item.jobCost) return Number.POSITIVE_INFINITY;
    return item.jobCost.fits ? item.jobCost.roomPercent - item.jobCost.percent : -1;
  };
  // The floor is a share of the best model that can run the whole task: a
  // stronger model on a plan too empty to hold it must not lift the floor
  // over every route that can (an empty Codex week once left only Codex).
  const runnable = usable.filter((item) => afterReserve(item) >= 0);
  const best = (runnable.length ? runnable : usable).reduce((top, item) => Math.max(top, item.score), 0);
  const overFloor = usable.filter((item) => item.score > 0 && item.score >= budget.coordinatorQualityFloor * best);
  const bestBugHunt = overFloor.reduce((top, item) => Math.max(top, item.route.bugHunt?.sameApp ? routeBugHuntScore(item.route) ?? 0 : 0), 0);
  const provenUnused = (item: RouterCandidate) => item.route.bugHunt?.sameApp === true && (routeBugHuntScore(item.route) ?? 0) >= 0.9 * bestBugHunt && bestBugHunt > 0;
  const used = overFloor.filter((item) => !isUnusedInApp(item.route) || provenUnused(item));
  const base = used.length ? used : overFloor;
  const fitting = base.filter((item) => afterReserve(item) >= 0);
  const band = COORDINATOR_BAND[input.tier];
  // A roomy plan goes first only with a model nearly as good as the best one
  // that fits (or inside the tier's band: Low takes any score over its
  // floor): room spreads the load, but never at the price of a much weaker
  // coordinator while another plan still holds its steps.
  const bestFitting = (fitting.length ? fitting : base).reduce((top, item) => Math.max(top, item.score), 0);
  const roomyFloor = bestFitting - Math.max(band, (1 - ROOMY_SCORE_SHARE) * bestFitting);
  const roomy = base.filter((item) => afterReserve(item) >= COORDINATOR_MIN_ROOM_PERCENT && item.score >= roomyFloor);
  const byScore = (item: RouterCandidate) => item.score;
  // When the task fits nowhere whole, the plan that holds the most of it.
  const byRoom = (pool: readonly RouterCandidate[]) => [...pool].sort((a, b) => (b.jobCost?.stepsLeft ?? 0) - (a.jobCost?.stepsLeft ?? 0) || b.score - a.score);
  // Only roomy plans while one can run the chat: the AI pick once put a
  // coordinator on a plan with 17% of its week left while another had 96%,
  // shown the room on the cards. Tight plans that still fit stay backups.
  const coordinator = roomy.length
    ? rank(roomy, band, byScore)
    : fitting.length ? rank(fitting, band, byScore) : byRoom(base);
  if (base.length && !fitting.length) {
    notes.push("No plan has room for a whole task this size right now, so Router starts where the most fits and moves on when that plan runs out.");
  }
  // 5. Helpers, for whichever coordinator the chat runs (the program's top,
  // the AI's pick or a model the person named): its plan already holds a few
  // of its steps, and no helper step costs more than one of its steps.
  const helpersFor = (top: RouterCandidate | undefined): Pick<RouterShortlist, "helpers" | "passed"> => {
    const reserve = new Map(inFlight);
    if (top?.route.billing.kind === "plan" && top.jobUsd != null) {
      const plan = top.route.billing.plan;
      reserve.set(plan, (reserve.get(plan) ?? 0) + top.jobUsd);
    }
    // A helper is a chat of its own with no fallback plan, so its plan must
    // hold at least a small task beside the coordinator's.
    const priced = reserve.size
      ? kept.map(({ route, expensive }) => candidateFor(route, expensive, input.plans, reserve, stepOf(route), jobUsdOf(route, "small"))).filter((item) => item.planCost?.fits !== false)
      : passed;
    const roomForTask = priced.filter((item) => item.jobCost?.fits !== false);
    const helperPool = roomForTask.length ? roomForTask : priced;
    // Within the kind's tolerance of the coordinator, scored for the kind's role; cheapest first.
    const helpers = Object.fromEntries(DAEX_ROUTER_TASK_KINDS.map((kind) => {
      const role = routerRoleForKind(kind);
      const scoreOf = (item: RouterCandidate) => (role === "edit" ? item.editScore : item.lightScore) ?? 0;
      const pool = planFirst(helperPool);
      const reference = top ? scoreOf(top) : pool.reduce((max, item) => Math.max(max, scoreOf(item)), 0);
      // Reading and running tests need a capable model, not the coordinator's
      // class: their floor is a share of the coordinator's score, so a High
      // chat's lookups go to a Haiku-class model instead of spending the
      // scarce frontier plan on them.
      const share = HELPER_FLOOR_SHARE[kind];
      const floor = share != null
        ? Math.min(reference - ROUTER_QUALITY_TOLERANCE[kind], share * reference)
        : reference - ROUTER_QUALITY_TOLERANCE[kind];
      const overFloor = pool.filter((item) => scoreOf(item) > 0 && scoreOf(item) >= floor);
      const topStep = top?.stepCostUsd ?? null;
      const withinCoordinator = topStep == null ? overFloor : overFloor.filter((item) => item.stepCostUsd == null || item.stepCostUsd <= topStep);
      // With a main model, a helper never costs more a step than it does: none
      // that cheap means the main model does that work (no helper).
      const anyApp = top ? withinCoordinator : overFloor;
      // Review and edits need thinking: they stay in the main model's own
      // app, the one the person picked and trusts. A benchmark lead never
      // sends them to a model in another app. None there: the main model
      // does them (no helper). Reading and test runs go anywhere cheap.
      const overHelperFloor = role === "edit" && top ? anyApp.filter((item) => item.provider === top.provider) : anyApp;
      if (role === "edit" && input.tier !== "low") {
        return [kind, rank(overHelperFloor, VALUE_TIE_BAND, (item) => roomDiscountedScore(scoreOf(item), item))];
      }
      return [kind, rank(overHelperFloor, CHEAPEST_BAND, scoreOf)];
    })) as Record<DaexRouterTaskKind, RouterCandidate[]>;
    return { helpers, passed: helperPool };
  };
  const forTop = helpersFor(coordinator[0]);
  return {
    tier: input.tier,
    coordinator,
    helpers: forTop.helpers,
    passed: forTop.passed,
    size: passed.length,
    notes,
    backups: byRoom(base.filter((item) => !coordinator.includes(item))),
    helpersFor,
    candidateFor: (route: ModelRoute) => candidateFor(route, isExpensiveRoute(route, dearest.get(modelKey(route)) ?? null, familyOutput.get(registryFamilyForModelId(route.modelId)) ?? null), input.plans, inFlight, stepOf(route), jobUsdOf(route)),
  };
}

// ---------------------------------------------------------------------------
// Routes and the program pick
// ---------------------------------------------------------------------------

const WINDOW_LABEL: Record<string, string> = { five_hour: "5-hour", weekly: "weekly", monthly: "monthly" };

export function planWindowLabel(windowType: string): string {
  return WINDOW_LABEL[windowType] ?? windowType;
}

function planStepOf(candidate: RouterCandidate): DaexRouterPlanStep | null {
  const cost = candidate.planCost;
  if (!cost) return null;
  return {
    plan: cost.plan,
    windowType: cost.windowType,
    percent: Math.round(cost.percent * 10_000) / 10_000,
    roomPercent: Math.round(cost.roomPercent * 100) / 100,
    estimated: cost.estimated,
  };
}

export function toDaexRouterRoute(candidate: RouterCandidate, why: string): DaexRouterRoute {
  return {
    provider: candidate.provider,
    modelId: candidate.route.modelId,
    modelLabel: candidate.route.displayName,
    reasoningEffort: candidate.route.effort,
    why,
    stepCostUsd: candidate.stepCostUsd != null ? Math.round(candidate.stepCostUsd * 10_000) / 10_000 : null,
    billing: candidate.billing,
    planStep: planStepOf(candidate),
    ...(candidate.jobUsd != null ? { jobCostUsd: Math.round(candidate.jobUsd * 100) / 100 } : {}),
  };
}

/** How a route is paid: what one step uses of the plan, or with `whole` what the whole task may use. */
function billingWhy(candidate: RouterCandidate, whole = false): string {
  if (candidate.billing === "plan") {
    const cost = candidate.planCost;
    if (!cost) return "on your plan";
    const job = whole ? candidate.jobCost : null;
    if (job) {
      const plan = providerLabel(job.plan);
      return job.fits
        ? `a task this size may use about ${formatDaexRouterPercent(job.percent)} of your ${plan} ${planWindowLabel(job.windowType)} limit, ${formatDaexRouterPercent(job.roomPercent)} left`
        : `a task this size may need more than your ${plan} limits have left`;
    }
    return `${cost.percent > 0 && cost.percent < 0.01 ? "under 0.01%" : `about ${formatDaexRouterPercent(cost.percent)}`} of your ${providerLabel(cost.plan)} ${planWindowLabel(cost.windowType)} limit a step${cost.estimated ? " (estimated)" : ""}, ${formatDaexRouterPercent(cost.roomPercent)} left`;
  }
  if (candidate.billing === "api") return "billed as API use";
  return "billing unknown";
}

const KIND_LABEL: Record<DaexRouterTaskKind, string> = {
  read_only: "research and reading",
  review: "review",
  test_run: "running tests",
  light_edit: "small edits",
  heavy_edit: "large edits",
};

function helperWhy(kind: DaexRouterTaskKind, candidate: RouterCandidate, by: "ai" | "program", size?: DaexRouterTaskSize): string {
  const lead = by === "ai" ? `Picked for ${KIND_LABEL[kind]}` : `Cheapest model good enough for ${KIND_LABEL[kind]}`;
  const sized = size && size !== "medium" && candidate.route.effort ? ` (${size} task, ${candidate.route.effort} effort)` : "";
  return `${lead}${sized}, ${billingWhy(candidate)}.`;
}

export type RouterPlanContext = {
  registryAsOf: string | null;
  registryFresh: boolean;
  createdAt: string;
  notes?: readonly string[];
};

// ---------------------------------------------------------------------------
// Task size (for helper effort, and a hint to the AI pick)
// ---------------------------------------------------------------------------

const PATH_TOKEN = /(?:[\w.-]+\/)+[\w.*-]+|\b[\w-]+\.(?:tsx?|jsx?|mjs|cjs|swift|py|go|rs|kt|java|rb|cs|cpp|c|h|css|scss|html|md|json|ya?ml|toml|sql|sh)\b/g;
const LARGE_WORDS = /\b(entire|whole|across|everywhere|every (?:file|caller|call site|screen|provider|surface)|all (?:the )?(?:files|callers|call sites|screens|providers|surfaces)|migrat\w*|refactor\w*|rewrit\w*|overhaul\w*|redesign\w*|architecture|end-to-end|codebase)\b/gi;
const HARD_WORDS = /\b(race(?: condition)?s?|concurren\w*|deadlock\w*|data loss|corrupt\w*|memory leak|intermittent\w*)\b/gi;
const SMALL_WORDS = /\b(one[- ]line(?:r)?|single[- ]line|typo\w*|rename|tiny|trivial|quick|small|nit|bump|a comment|wording|spelling)\b/gi;

function distinct(text: string, pattern: RegExp): string[] {
  return [...new Set([...text.matchAll(pattern)].map((match) => match[0]!.toLowerCase()))];
}

/**
 * A brief's size from cheap signals: its length, how many files or folders it
 * names, and words like "across", "migrate", "refactor" (larger), "race",
 * "deadlock" (harder), "one line", "typo" (smaller). Points: a long brief +1
 * (+2 past 2,500 characters), a short one −1 unless it has a larger or harder
 * word; 2 to 4 paths +1, 5 or more +2; each larger word +1 and each harder
 * word +2 (3 at most together); each smaller word −1 (−2 at most). −1 or less
 * is small, 2 or more is large.
 */
export function estimateDaexRouterTaskSize(text: string | null | undefined): { size: DaexRouterTaskSize; signals: string[] } {
  const brief = (text ?? "").trim();
  if (!brief) return { size: "medium", signals: [] };
  let points = 0;
  const signals: string[] = [];
  const large = distinct(brief, LARGE_WORDS);
  const hard = distinct(brief, HARD_WORDS);
  // The word lists are English. A brief mostly in another script (or only
  // emoji) says nothing they can read, and its character count runs short:
  // call it medium rather than small.
  const latinLetters = (brief.match(/[a-z]/gi) ?? []).length;
  const letters = (brief.match(/\p{L}/gu) ?? []).length;
  if (letters === 0 || latinLetters < letters * 0.5) return { size: "medium", signals: ["not English"] };
  if (brief.length > 2_500) { points += 2; signals.push("long brief"); }
  else if (brief.length > 900) { points += 1; signals.push("long brief"); }
  else if (brief.length < 200 && !large.length && !hard.length) { points -= 1; signals.push("short brief"); }
  const paths = distinct(brief, PATH_TOKEN).length;
  if (paths >= 5) { points += 2; signals.push(`names ${paths} files or folders`); }
  else if (paths >= 2) { points += 1; signals.push(`names ${paths} files or folders`); }
  points += Math.min(3, large.length + 2 * hard.length);
  signals.push(...[...large, ...hard].map((word) => `"${word}"`));
  const small = distinct(brief, SMALL_WORDS);
  points -= Math.min(2, small.length);
  signals.push(...small.map((word) => `"${word}"`));
  return { size: points <= -1 ? "small" : points >= 2 ? "large" : "medium", signals };
}

/** The efforts a small or large brief prefers for a kind, best first. */
function preferredEfforts(size: Exclude<DaexRouterTaskSize, "medium">, kind: DaexRouterTaskKind): string[] {
  // Running commands and reporting needs no deep thought, however long the brief.
  if (kind === "test_run") return size === "small" ? ["low", "minimal", "medium"] : [];
  const light = kind === "read_only" || kind === "light_edit";
  if (size === "small") return light ? ["low", "minimal", "medium"] : ["medium", "low"];
  return light ? ["high", "xhigh"] : ["xhigh", "high"];
}

/**
 * The same model at the effort the brief's size wants, among its routes that
 * passed the fence (so within the tier's caps and the plan's room): a small
 * brief low or medium, a large one high or xhigh. A medium brief keeps the
 * plan's effort, a small one never goes above it and a large one never below
 * it. A model without effort levels, or with none of the wanted levels
 * passing, keeps the chosen route.
 */
export function routeForTaskSize(chosen: RouterCandidate, passed: readonly RouterCandidate[], size: DaexRouterTaskSize, kind: DaexRouterTaskKind): RouterCandidate {
  if (chosen.route.effort == null || size === "medium") return chosen;
  const current = routerEffortRank(chosen.route.effort);
  const siblings = passed.filter((item) => item.provider === chosen.provider && item.route.modelId === chosen.route.modelId);
  for (const effort of preferredEfforts(size, kind)) {
    const rankOf = routerEffortRank(effort);
    if (size === "small" ? rankOf >= current : rankOf <= current) return chosen;
    const match = siblings.find((item) => item.route.effort === effort);
    if (match) return match;
  }
  return chosen;
}

/** Fallback coordinators a Router chat carries (the chain allows six; three plans is plenty). */
export const ROUTER_FALLBACK_STEPS = 3;

function planKeyOf(candidate: Pick<RouterCandidate, "route">): string {
  const billing = candidate.route.billing;
  return billing.kind === "plan" ? `plan:${billing.plan}` : `${billing.kind}:${candidate.route.harness}`;
}

/**
 * Where a Router chat goes when its coordinator's plan reaches its limit: the
 * best coordinator on each other plan the shortlist holds, in shortlist
 * order. Plan routes only (metered spend is never a silent fallback), never
 * the coordinator's own plan, one per plan.
 */
export function routerFallbackRoutes(shortlist: RouterShortlist, coordinator: Pick<DaexRouterRoute, "provider" | "modelId">): DaexRouterRoute[] {
  const chosen = shortlist.coordinator.find((item) => item.provider === coordinator.provider && item.route.modelId === coordinator.modelId);
  const used = new Set<string>([chosen ? planKeyOf(chosen) : `plan:${coordinator.provider === "opencode" ? "opencode-go" : coordinator.provider}`]);
  const out: DaexRouterRoute[] = [];
  for (const item of [...shortlist.coordinator, ...shortlist.backups]) {
    if (out.length >= ROUTER_FALLBACK_STEPS) break;
    if (item.billing !== "plan") continue;
    const key = planKeyOf(item);
    if (used.has(key)) continue;
    used.add(key);
    out.push(toDaexRouterRoute(item, `Backup if an earlier plan runs out, ${billingWhy(item)}.`));
  }
  return out;
}

/**
 * The plan for a model the person named: it runs the main chat whatever the
 * tier or the Router lists say, and the helpers are fenced against it. A model
 * named in the message gets no fallbacks (it is never swapped out behind the
 * person's back). A model picked with "Router for the rest" on
 * (`withFallbacks`) gets the backup plans: the person asked Router to move
 * the chat when that plan runs out.
 */
export function namedRoutePlan(
  shortlist: RouterShortlist,
  named: ModelRoute,
  context: RouterPlanContext,
  options: { withFallbacks?: boolean } = {},
): DaexRouterPlan {
  const candidate = shortlist.candidateFor?.(named) ?? null;
  const lists = candidate && shortlist.helpersFor ? shortlist.helpersFor(candidate).helpers : shortlist.helpers;
  const billing = named.billing.kind === "plan" ? "plan" : named.billing.kind === "metered" ? "api" : "unknown";
  const coordinator: DaexRouterRoute = candidate
    ? toDaexRouterRoute(candidate, `You picked this model, so it runs the main chat${candidate.billing === "api" ? " (billed as API use)" : ""}.`)
    : {
      provider: named.harness,
      modelId: named.modelId,
      modelLabel: named.displayName,
      reasoningEffort: named.effort,
      why: "You picked this model, so it runs the main chat.",
      stepCostUsd: named.costPerIndexTaskUsd,
      billing,
      planStep: null,
    };
  return {
    tier: shortlist.tier,
    coordinator,
    // A helper on the main model itself is no helper (a cold cache for no
    // saving): the main model does that kind of work.
    helpers: Object.fromEntries(DAEX_ROUTER_TASK_KINDS.map((kind) => {
      const first = lists[kind].find((item) => !(item.provider === coordinator.provider && item.route.modelId === coordinator.modelId));
      return [kind, first ? toDaexRouterRoute(first, helperWhy(kind, first, "program")) : null];
    })) as DaexRouterPlan["helpers"],
    pickedBy: "named",
    pickerModelId: null,
    shortlistSize: shortlist.size,
    notes: [
      ...(context.notes ?? []),
      ...shortlist.notes,
      // The main model's own line already says the person picked it.
      ...(options.withFallbacks ? [] : [`You named ${named.displayName}, so Router used it for the main chat and picked only the helpers.`]),
    ],
    registryAsOf: context.registryAsOf,
    registryFresh: context.registryFresh,
    createdAt: context.createdAt,
    fallbacks: options.withFallbacks ? routerFallbackRoutes(shortlist, coordinator) : [],
  };
}

/**
 * The route for a model the person picked in the model picker: the same app
 * and model, at the effort they chose (else the model's default effort). Null
 * when Router cannot run that model (another app, a free model, a gateway).
 */
export function findPickedModelRoute(
  picked: { provider: string; modelId: string; reasoningEffort?: string | null },
  routes: readonly ModelRoute[],
  signedIn: ReadonlySet<string>,
): ModelRoute | null {
  if (!isDaexRouterProvider(picked.provider) || !signedIn.has(picked.provider)) return null;
  const same = routes.filter((route) => route.harness === picked.provider
    && route.modelId === picked.modelId
    && route.billing.kind !== "free"
    && !isRouterExcludedFreeModelId(route.modelId)
    && !isRouterVendorGatewayRoute(route));
  const effort = picked.reasoningEffort?.trim().toLowerCase() || null;
  // No effort named: the model's default, else medium, then high (most
  // catalogs name no default, and the lowest effort would price the chat,
  // and fence its helpers, far below what it runs at).
  return (effort ? same.find((route) => route.effort?.toLowerCase() === effort) : undefined)
    ?? same.find((route) => route.defaultEffort)
    ?? same.find((route) => route.effort?.toLowerCase() === "medium")
    ?? same.find((route) => route.effort?.toLowerCase() === "high")
    ?? same[0]
    ?? null;
}

// ---------------------------------------------------------------------------
// Notes on the registry
// ---------------------------------------------------------------------------

const SOURCE_LABEL: Record<string, string> = { artificialAnalysis: "Artificial Analysis", modelsDev: "models.dev", media: "the speech leaderboards" };
/** A registry older than this is not fresh. */
const REGISTRY_FRESH_MS = 3 * 86_400_000;

export function registryFreshness(snapshot: Pick<ModelRegistrySnapshot, "generatedAt" | "sources"> | null, nowMs: number): { asOf: string | null; fresh: boolean; notes: string[] } {
  if (!snapshot) return { asOf: null, fresh: false, notes: ["The model list has not loaded yet, so Router used what this computer knows."] };
  const failed = Object.entries(snapshot.sources ?? {})
    .filter(([key, status]) => key !== "media" && status && (status as { ok?: boolean }).ok === false)
    .map(([key]) => SOURCE_LABEL[key] ?? key);
  const generatedMs = Date.parse(snapshot.generatedAt);
  const old = !Number.isFinite(generatedMs) || nowMs - generatedMs > REGISTRY_FRESH_MS;
  const date = Number.isFinite(generatedMs) ? new Date(generatedMs).toISOString().slice(0, 10) : "an unknown date";
  const notes: string[] = [];
  if (failed.length || old) {
    const sourceNote = failed.length ? `; ${failed.length === 1 ? "one source" : "some sources"} (${failed.join(", ")}) failed, so scores may be old` : "";
    notes.push(`The model list is from ${date}${sourceNote}.`);
  }
  return { asOf: snapshot.generatedAt ?? null, fresh: !failed.length && !old, notes };
}

// ---------------------------------------------------------------------------
// One helper pick (fence only, no AI call)
// ---------------------------------------------------------------------------

/** routerCore's kind as a Router task kind: `lead` and `unknown` are edits a coordinator would hand out. */
export function routerTaskKindFor(kind: RouterTaskKind, brief: string): DaexRouterTaskKind {
  if (kind === "lead") return "heavy_edit";
  if (kind === "unknown") return brief.length > 1_500 ? "heavy_edit" : "light_edit";
  return kind;
}

/** Grunt work a helper brief asks for: setup, installs, a test run. */
const GRUNT_BRIEF_SIGNALS = [
  /\b(git\s+)?clone\b/i,
  /\binstall\b[^.\n]{0,40}\b(packages|dependencies|deps)\b|\b(npm|pnpm|yarn|bun)\s+(install|i|ci)\b/i,
  /\brun\b[^.\n]{0,30}\b(tests?|test suite|suite)\b|\btest suite\b|\b(npm|pnpm|yarn|bun)\s+(run\s+)?test\b/i,
];
/** An edit verb; one counts as an ask unless a "do not" comes just before it. */
const BRIEF_EDIT_VERB = /\b(fix|implement|refactor|rewrite|write|add|update|change|edit|patch|apply|migrate|remove|delete|port|speed up|optimi[sz]e)\b/gi;
const NEGATION_BEFORE_VERB = /\b(not|never|no|without|n't)\s+(\w+\s+){0,1}$/i;

function briefAsksForEdit(brief: string): boolean {
  for (const match of brief.matchAll(BRIEF_EDIT_VERB)) {
    const before = brief.slice(Math.max(0, match.index - 24), match.index);
    if (!NEGATION_BEFORE_VERB.test(before)) return true;
  }
  return false;
}

/**
 * The kind of one helper brief. Setup, installs and test runs with no edit
 * step are a test run (cheap, low effort), whatever the general classifier
 * reads in the brief's rules ("work only inside …" reads as an edit there).
 */
export function classifyDaexRouterTask(brief: string): DaexRouterTaskKind {
  const gruntSignals = GRUNT_BRIEF_SIGNALS.filter((signal) => signal.test(brief)).length;
  const asksForEdit = briefAsksForEdit(brief);
  if (gruntSignals >= 2 && !asksForEdit) return "test_run";
  const label = brief.split(/\r?\n/, 1)[0]?.slice(0, 200) ?? "";
  const kind = routerTaskKindFor(classifyRouterTaskDetailed(label, null, brief).kind, brief);
  // "Run the tests, then fix the slowest" is an edit: never a cheap test-run helper.
  return kind === "test_run" && asksForEdit ? "light_edit" : kind;
}

/**
 * The route for one helper brief. A small brief takes the kind's cheapest
 * option; otherwise the parent plan's helper for the kind wins while it is
 * still on the shortlist, else the shortlist's first for the kind. Then the
 * brief's size sets the effort within that model (`routeForTaskSize`). Null
 * when nothing passed the fence.
 */
/** A small brief's helper score floor: the share of the best score Low holds its coordinator to. */
const SMALL_TASK_FLOOR_SHARE = DAEX_ROUTER_TIER_BUDGETS.low.coordinatorQualityFloor;

function cheapestForSmallTask(shortlist: RouterShortlist, kind: DaexRouterTaskKind, parent: ModelRoute | null): RouterCandidate | undefined {
  const role = routerRoleForKind(kind);
  const scoreOf = (item: RouterCandidate) => (role === "edit" ? item.editScore : item.lightScore) ?? 0;
  // Never the parent's own model; edits stay in the parent's app (`helpersFor`).
  const all = (shortlist.passed ?? []).filter((item) => !parent || (
    !(item.provider === parent.harness && item.route.modelId === parent.modelId)
    && (role !== "edit" || item.provider === parent.harness)
  ));
  const plans = all.filter((item) => item.billing !== "api");
  const pool = plans.length ? plans : all;
  const best = pool.reduce((top, item) => Math.max(top, scoreOf(item)), 0);
  const over = pool.filter((item) => scoreOf(item) > 0 && scoreOf(item) >= SMALL_TASK_FLOOR_SHARE * best);
  const used = over.filter((item) => !isUnusedInApp(item.route));
  return [...(used.length ? used : over)]
    .sort((a, b) => billingClass(a) - billingClass(b) || candidateRankCost(a) - candidateRankCost(b) || scoreOf(b) - scoreOf(a))[0];
}

export function pickHelperRoute(args: {
  task: string;
  tier: DaexRouterTier;
  shortlist: RouterShortlist;
  parentPlan?: DaexRouterPlan | null;
  /** The route the parent chat's coordinator runs on: helpers are fenced against it, not the program's top pick. */
  parentRoute?: ModelRoute | null;
}): DaexRouterHelperPick | null {
  const { size } = estimateDaexRouterTaskSize(args.task);
  // A large brief the keywords call a small edit is a large edit.
  const classified = classifyDaexRouterTask(args.task);
  const taskKind: DaexRouterTaskKind = classified === "light_edit" && size === "large" ? "heavy_edit" : classified;
  const parentCandidate = args.parentRoute && args.shortlist.candidateFor ? args.shortlist.candidateFor(args.parentRoute) : null;
  const shortlist: RouterShortlist = parentCandidate && args.shortlist.helpersFor
    ? { ...args.shortlist, ...args.shortlist.helpersFor(parentCandidate) }
    : args.shortlist;
  // Under a Router chat the parent's main model sets the limits: never that
  // model itself (a cold cache and a hand-off for no saving), review and edits
  // only in its app, and no step dearer than one of its own.
  const parentModel = args.parentRoute ?? null;
  const parentProvider = parentModel?.harness ?? args.parentPlan?.coordinator.provider ?? null;
  const parentModelId = parentModel?.modelId ?? args.parentPlan?.coordinator.modelId ?? null;
  const parentStep = parentCandidate?.stepCostUsd ?? args.parentPlan?.coordinator.stepCostUsd ?? null;
  const editRole = routerRoleForKind(taskKind) === "edit";
  const allowed = (item: RouterCandidate): boolean => !parentProvider || (
    !(item.provider === parentProvider && item.route.modelId === parentModelId)
    && (!editRole || item.provider === parentProvider)
    && (parentStep == null || item.stepCostUsd == null || item.stepCostUsd <= parentStep)
  );
  const list = shortlist.helpers[taskKind].filter(allowed);
  // A small brief needs no strong fixer: the cheapest well-used route over
  // Low's floor, at any tier, even where the chat's plan names a stronger
  // helper for the kind (a typo fix on a High chat is still a typo fix).
  const smallPick = size === "small" ? cheapestForSmallTask(shortlist, taskKind, parentModel) : undefined;
  const cheapest = size === "small" ? (smallPick && allowed(smallPick) ? smallPick : list[0]) : undefined;
  const planned = cheapest ? null : args.parentPlan?.helpers[taskKind];
  const fromPlan = planned
    ? list.find((item) => item.route.modelId === planned.modelId && item.provider === planned.provider && item.route.effort === planned.reasoningEffort)
    : undefined;
  // Under a Router chat, no helper for the kind means the main model does it.
  const first = fromPlan ?? cheapest ?? list[0] ?? (parentProvider ? undefined : shortlist.coordinator[0]);
  if (!first) return null;
  // The brief's size may move the effort, but never past the limits above.
  const resized = routeForTaskSize(first, shortlist.passed ?? [], size, taskKind);
  const sized = allowed(resized) ? resized : first;
  const route = fromPlan && sized === fromPlan
    ? { ...toDaexRouterRoute(fromPlan, ""), why: `From this chat's plan for ${KIND_LABEL[taskKind]}.` }
    : toDaexRouterRoute(sized, fromPlan
      ? `This chat's ${KIND_LABEL[taskKind]} model at ${sized.route.effort ?? "its default"} effort for a ${size} task, ${billingWhy(sized)}.`
      : helperWhy(taskKind, sized, "program", size));
  return { tier: args.tier, taskKind, size, route };
}


// ---------------------------------------------------------------------------
// The coordinator's instructions
// ---------------------------------------------------------------------------

/** What one step of a route costs, in the unit the person pays it in. */
function routeCostText(route: DaexRouterRoute): string {
  const step = route.billing === "plan" ? route.planStep : null;
  if (step) {
    const plan = `${providerLabel(step.plan)} ${planWindowLabel(step.windowType)}`;
    return `${step.estimated ? "about " : ""}${formatDaexRouterPercent(step.percent)} of ${plan} a step, ${formatDaexRouterPercent(step.roomPercent)} free`;
  }
  if (route.stepCostUsd != null) {
    const usd = `$${route.stepCostUsd < 0.1 ? route.stepCostUsd.toFixed(3) : route.stepCostUsd.toFixed(2)}`;
    return route.billing === "api" ? `${usd} a step, paid by API` : `${usd} a step at API prices`;
  }
  return "cost not known";
}

/**
 * The helper route a coordinator's own subagent tool should default to: the
 * plan's cheap grunt-work helper (`daexRouterCheapGruntHelper`) when it runs
 * in the coordinator's own app. Only Claude and Codex let DAEX set that
 * model; null for every other app, and when no helper there saves anything.
 */
export function daexRouterNativeSubagentRoute(plan: DaexRouterPlan): DaexRouterRoute | null {
  const provider = plan.coordinator.provider;
  if (provider !== "claude" && provider !== "codex") return null;
  return daexRouterCheapGruntHelper(plan, { sameApp: true });
}

/** The Claude Agent tool's model names, cheapest first. */
const CLAUDE_AGENT_MODELS = ["haiku", "sonnet", "opus", "fable"] as const;
export type ClaudeAgentModel = (typeof CLAUDE_AGENT_MODELS)[number];

function claudeAgentModelOf(modelId: string | null | undefined): ClaudeAgentModel | null {
  const id = (modelId ?? "").toLowerCase();
  return CLAUDE_AGENT_MODELS.find((name) => id.includes(name)) ?? null;
}

/**
 * The model a Claude Router chat's read-only subagents (reviews, research)
 * run on: the plan's review helper when it is a cheaper Claude model than
 * the main one. The agent starts that subagent either way, so a cheaper
 * model adds no hand-off: it only saves. Measured on the owner's own Opus
 * reviews: Sonnet found the same top findings for about 40% of the cost.
 */
export function daexRouterReadOnlySubagentRoute(plan: DaexRouterPlan): DaexRouterRoute | null {
  const c = plan.coordinator;
  const review = plan.helpers.review;
  if (c.provider !== "claude" || !review || review.provider !== "claude") return null;
  const own = claudeAgentModelOf(c.modelId);
  const helper = claudeAgentModelOf(review.modelId);
  if (!own || !helper) return null;
  return CLAUDE_AGENT_MODELS.indexOf(helper) < CLAUDE_AGENT_MODELS.indexOf(own) ? review : null;
}

const READ_ONLY_BRIEF = [
  /\bread[- ]only\b/i,
  /\bfindings only\b/i,
  /\b(?:do not|don't|never|must not)\s+(?:edit|modify|change)\s+(?:any(?:thing)?|files?|code)\b/i,
  /\b(?:do not|don't|never|must not)\s+(?:edit|modify|change)\s*[,.;:—–-]/i,
];
const BRIEF_ASKS_FOR_A_FIX = /\b(?:fix|implement|apply)\s+(?:it|them|the|this|these|each|every|all)\b/i;
const BRIEF_REFUSES_A_FIX = /\b(?:do not|don't|never|must not)\s+(?:fix|implement|apply)\b/i;

/** True when a subagent brief says the subagent edits nothing. */
function isReadOnlyBrief(text: string): boolean {
  if (!READ_ONLY_BRIEF.some((re) => re.test(text))) return false;
  return !BRIEF_ASKS_FOR_A_FIX.test(text) || BRIEF_REFUSES_A_FIX.test(text);
}

/**
 * The model DAEX Router sets on a Claude Agent tool call, or null to leave
 * the call as it is. Only a read-only brief that would run on a dearer model
 * than the review helper moves; a subagent that edits, a fork (it always runs
 * on the parent's model) and a subagent type with its own model stay.
 * `defaultModelId` is the model an Agent call with no `model` runs on.
 */
export function daexRouterAgentModel(
  plan: DaexRouterPlan,
  call: { prompt?: unknown; description?: unknown; subagent_type?: unknown; model?: unknown },
  defaultModelId: string,
): ClaudeAgentModel | null {
  const route = daexRouterReadOnlySubagentRoute(plan);
  const target = route ? claudeAgentModelOf(route.modelId) : null;
  if (!target) return null;
  const type = typeof call.subagent_type === "string" ? call.subagent_type : "";
  if (type === "fork") return null;
  const named = typeof call.model === "string" ? claudeAgentModelOf(call.model) : null;
  // With no model named, a subagent type other than the general one may set
  // its own model in its definition, which DAEX cannot read here.
  if (!named && type && type !== "general-purpose") return null;
  const requested = named ?? claudeAgentModelOf(defaultModelId);
  if (!requested || CLAUDE_AGENT_MODELS.indexOf(requested) <= CLAUDE_AGENT_MODELS.indexOf(target)) return null;
  const brief = `${typeof call.description === "string" ? call.description : ""}\n${typeof call.prompt === "string" ? call.prompt : ""}`;
  return isReadOnlyBrief(brief) ? target : null;
}

/**
 * How much cheaper the grunt-work helper is than the coordinator, at API
 * prices (comparable across plans), as " One step of …". Empty when either
 * price is unknown or the helper is not at least twice as cheap.
 */
function helperShareText(plan: DaexRouterPlan, helper: DaexRouterRoute | null = daexRouterCheapGruntHelper(plan)): string {
  const own = plan.coordinator.stepCostUsd;
  if (own == null || own <= 0 || !helper || helper.stepCostUsd == null || helper.stepCostUsd <= 0) return "";
  const times = own / helper.stepCostUsd;
  if (times < 2) return "";
  return ` One step of ${helper.modelLabel} costs about 1/${Math.round(times)} of one of yours.`;
}

/**
 * The reading or test-run helper, when it saves the person plan room: another
 * model or effort than the main one, and at least twice as cheap a step at
 * API prices when both prices are known. Null when the person picked a model
 * as cheap as the helpers (Haiku), so handing work off would only cost time.
 */
export function daexRouterCheapGruntHelper(plan: DaexRouterPlan, options: { sameApp?: boolean } = {}): DaexRouterRoute | null {
  const c = plan.coordinator;
  // Setup, installs and test runs are commands and a report: the test-run
  // helper first, then the reading one.
  for (const kind of ["test_run", "read_only"] as const) {
    const helper = plan.helpers[kind];
    if (!helper) continue;
    if (options.sameApp && helper.provider !== c.provider) continue;
    // The same model at another effort is no cheaper helper: it adds a cold
    // cache and a hand-off for little saving.
    if (helper.provider === c.provider && helper.modelId === c.modelId) continue;
    if (c.stepCostUsd != null && helper.stepCostUsd != null && helper.stepCostUsd * 2 > c.stepCostUsd) continue;
    return helper;
  }
  return null;
}

/** Long, low-thinking shell work a Router coordinator should hand to a helper. */
export type DaexRouterGruntKind = "repo setup" | "package install" | "full test run";

const GRUNT_KIND_PHRASE: Record<DaexRouterGruntKind, string> = {
  "repo setup": "repo setup",
  "package install": "a package install",
  "full test run": "a full test run",
};

/**
 * The kind of grunt work a shell command starts, or null. A test run of named
 * test files is the coordinator's own check, not a full run.
 */
export function daexRouterGruntKind(command: string): DaexRouterGruntKind | null {
  // Only what the shell runs counts. Quoted text and heredocs are data: a
  // helper's brief (`daex chat create --prompt "…install, run the tests…"`),
  // an echo, a commit message.
  const unquoted = command
    .replace(/<<-?\s*(['"]?)(\w+)\1[\s\S]*?\n\s*\2\b/g, " ")
    .replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, " ");
  let found: DaexRouterGruntKind | null = null;
  for (const raw of unquoted.split(/&&|\|\||[;|\n]/)) {
    const kind = gruntKindOfStep(raw.trim().split(/\s+/).filter(Boolean));
    if (kind === "repo setup") return kind;
    if (kind === "package install") found = kind;
    else if (kind && !found) found = kind;
  }
  return found;
}

/** Flags that take the next word as their value (`pnpm --filter desktop test`). */
const FLAG_WITH_VALUE = new Set(["--filter", "-F", "--prefix", "-C", "--dir", "--cwd", "--workspace", "-w", "--project", "-p", "-m"]);

/** The first word after `from` that is not a flag (or a flag's value), and the words after it. */
function subcommandOf(words: readonly string[], from: number): { sub: string | null; rest: string[] } {
  let i = from;
  while (i < words.length && words[i]!.startsWith("-")) {
    if (FLAG_WITH_VALUE.has(words[i]!)) i += 1;
    i += 1;
  }
  return { sub: words[i] ?? null, rest: words.slice(i + 1) };
}

/** A test command aimed at named files, folders or tests is the coordinator's own check. */
function targetsSomething(rest: readonly string[]): boolean {
  return rest.some((word, index) => {
    if (word === "--" || word.startsWith("-") || word === "./..." || word === "run") return false;
    // A flag's value (`--reporter verbose`), not a target.
    const before = rest[index - 1];
    return !(before && before.startsWith("-") && before !== "--" && !before.includes("="));
  });
}

function gruntKindOfStep(stepWords: readonly string[]): DaexRouterGruntKind | null {
  // A step's own words, past `VAR=value` settings and wrappers.
  let start = 0;
  while (start < stepWords.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(stepWords[start]!) || ["time", "env", "command", "sudo", "exec"].includes(stepWords[start]!))) start += 1;
  let words = stepWords.slice(start);
  if (!words.length || words.some((word) => word === "--help" || word === "-h" || word === "--version")) return null;
  // Runners started through a package runner: `npx vitest`, `pnpm exec jest`, `bunx vitest`.
  if ((words[0] === "npx" || words[0] === "bunx") && words[1]) words = words.slice(1);
  else if ((words[0] === "pnpm" || words[0] === "yarn") && words[1] === "exec" && words[2]) words = words.slice(2);
  const tool = words[0]!;
  if (tool === "git") return subcommandOf(words, 1).sub === "clone" ? "repo setup" : null;
  if (tool === "vitest" || tool === "jest") return targetsSomething(words.slice(1)) ? null : "full test run";
  if (tool === "pytest") return targetsSomething(words.slice(1)) ? null : "full test run";
  if ((tool === "python" || tool === "python3") && words[1] === "-m" && words[2] === "pytest") return targetsSomething(words.slice(3)) ? null : "full test run";
  if (tool === "cargo" || tool === "go") {
    const { sub, rest } = subcommandOf(words, 1);
    if (sub !== "test") return null;
    if (tool === "go") return rest.includes("./...") && !rest.some((word) => !word.startsWith("-") && word !== "./...") ? "full test run" : null;
    return targetsSomething(rest) ? null : "full test run";
  }
  if (["pip", "pip3"].includes(tool)) return words[1] === "install" && words.includes("-r") ? "package install" : null;
  if (tool === "uv") return words[1] === "sync" ? "package install" : null;
  if (["poetry", "bundle", "pod"].includes(tool)) return words[1] === "install" ? "package install" : null;
  if (["npm", "pnpm", "yarn", "bun"].includes(tool)) {
    const { sub, rest } = subcommandOf(words, 1);
    // Bare `yarn` (with or without flags) installs.
    if (sub == null) return tool === "yarn" ? "package install" : null;
    if (sub === "install" || sub === "i" || (tool === "npm" && sub === "ci")) return "package install";
    if (sub === "test" || (tool === "npm" && sub === "t")) return targetsSomething(rest) ? null : "full test run";
    if (sub === "run" && (rest[0] === "test" || rest[0] === "t")) return targetsSomething(rest.slice(1)) ? null : "full test run";
  }
  return null;
}

/**
 * DAEX's one-time reminder when a Router coordinator starts grunt work itself
 * (a Claude PreToolUse hook holds the command back once). Running the same
 * command again runs it: the agent still decides.
 */
export function buildDaexRouterGruntReminder(plan: DaexRouterPlan, kind: DaexRouterGruntKind): string | null {
  // A helper no cheaper than the main model saves nothing: no reminder.
  const helper = daexRouterCheapGruntHelper(plan);
  if (!helper) return null;
  const native = daexRouterNativeSubagentRoute(plan);
  const share = helperShareText(plan, helper).trim();
  const how = native
    ? `Your Agent tool runs on ${native.modelLabel} here; or use \`daex chat create --router --prompt "<brief>"\`.`
    : "Use `daex chat create --router --prompt \"<brief>\"`.";
  return [
    `Not run yet. DAEX Router: this is ${GRUNT_KIND_PHRASE[kind]}, long work that needs little thinking. Give it to a helper and do the parts that need thinking while it runs.`,
    ...(share ? [share] : []),
    how,
    "To run it yourself anyway, run the same command again. DAEX reminds you once per kind of work.",
  ].join(" ");
}

/** What the coordinator is told about Router: what each route costs, and when to hand work off. */
export function buildDaexRouterInstructions(plan: DaexRouterPlan): string {
  const route = (r: DaexRouterRoute | null) => r
    ? `${r.modelLabel} in ${providerLabel(r.provider)}${r.reasoningEffort ? ` at ${r.reasoningEffort} effort` : ""} (${routeCostText(r)})`
    : "you do this yourself";
  const c = plan.coordinator;
  const native = daexRouterNativeSubagentRoute(plan);
  const fallbacks = (plan.fallbacks ?? []).map((r) => `${r.modelLabel} in ${providerLabel(r.provider)}`);
  const fallbackLine = fallbacks.length ? [`If your plan runs out, DAEX moves this chat to ${fallbacks.join(", then ")}. You do not need to do anything.`] : [];
  const readOnly = daexRouterReadOnlySubagentRoute(plan);
  const readOnlyLine = readOnly
    ? [`DAEX runs each subagent whose brief says it edits nothing (a review, research) on ${readOnly.modelLabel}, also when you name a dearer model. Say "read-only" or "do not edit any files" in such a brief. A subagent that edits keeps the model you name.`]
    : [];
  // The person picked a model as cheap as any helper: handing work off saves nothing.
  if (!daexRouterCheapGruntHelper(plan)) {
    return [
      `DAEX Router runs this chat. You are the main model on ${route(c)}.`,
      "No helper here is much cheaper than your model, so do the work yourself.",
      ...readOnlyLine,
      ...fallbackLine,
      "Apart from that, a model the person or a skill names always wins: use it as named.",
    ].join("\n");
  }
  return [
    `DAEX Router runs this chat. You are the main model (the coordinator) on ${route(c)}.`,
    "Helpers by task kind (model, app, effort, cost):",
    ...DAEX_ROUTER_TASK_KINDS.map((kind) => `- ${KIND_LABEL[kind]}: ${route(plan.helpers[kind])}`),
    `Each of your turns uses the person's plan room on your model.${helperShareText(plan)} Keep your own turns for the hard parts: decisions, tricky code, the final check.`,
    "Give a helper work that is long, uses many tokens and needs little thinking: set up a repo or its prerequisites, install packages, run a long build or test run and report the failures, read long logs, search wide, make the same edit in many files, collect facts for you.",
    "Before you clone or set up a repo, install packages, or start a full test suite or build yourself, start a helper for it, unless it is one or two quick commands. While it runs, do the parts that need thinking.",
    "Start a helper with `daex chat create --router --prompt \"<brief>\"`. DAEX picks its app, model and effort from the brief, and the helper reports back to you. Write the goal, the files and what to report. Do the hard part while it runs.",
    "In a Router chat this rule wins over a general rule to do the work yourself or to use few subagents: those rules exist to save usage, and a cheap helper saves more. Keep small, quick steps for yourself.",
    native
      ? `Your own subagent tool runs on ${native.modelLabel} here unless you name a model, so you may use it for the rows in ${providerLabel(c.provider)}. A row in another app needs \`daex chat create --router\`.`
      : "Do not use your own subagent tool for helper work: it runs on your model and your plan. Use `daex chat create --router`.",
    ...readOnlyLine,
    ...fallbackLine,
    readOnly
      ? "Apart from read-only subagents, a model the person or a skill names always wins: use it as named, not the table."
      : "A model the person or a skill names always wins: use it as named, not the table.",
  ].join("\n");
}


// ---------------------------------------------------------------------------
// The receipt
// ---------------------------------------------------------------------------

/** An account's measured burn rate, by the turn ledger's account key (`routerCore` account states). */
export type RouterReceiptAccountRate = Pick<PlanState, "plan" | "usdPerPercent" | "rateWindow">;

function add(a: number | null, b: number | null): number | null {
  if (a == null) return b;
  if (b == null) return a;
  return a + b;
}

function round4(value: number | null): number | null {
  return value == null ? null : Math.round(value * 10_000) / 10_000;
}

/**
 * The measured rate of a turn's account. A turn filed under `<provider>:local`
 * ran on the provider's one account, whatever name its readings carry
 * (`quotaBurnRate.ts` matches them the same way).
 */
function receiptAccount<T>(accounts: ReadonlyMap<string, T>, accountKey: string): T | undefined {
  const exact = accounts.get(accountKey);
  if (exact || !accountKey.endsWith(":local")) return exact;
  const prefix = accountKey.slice(0, -"local".length);
  const named = [...accounts].filter(([id]) => id.startsWith(prefix));
  return named.length === 1 ? named[0]![1] : undefined;
}

/**
 * The receipt for one router chat: one row per chat (the coordinator, then
 * each helper that names it as parent), from the machine's turn ledger. Each
 * row shows its turns, tokens, what they cost at API prices, any plan units
 * the provider reported (Cursor requests), and the plan share used: the
 * turns' API-priced cost over the turn account's measured dollars per percent
 * of its longest measured window. A turn whose account has no measured rate
 * adds no share (no estimate stands in). `planTotals` sums the share per plan
 * and window.
 */
export function buildRouterReceipt(args: {
  sessionId: string;
  tier: DaexRouterTier;
  turns: readonly AdeTurnUsageRecord[];
  sessions: ReadonlyMap<string, { title: string | null; taskKind: DaexRouterTaskKind | null }>;
  /** Account states by account id (`accountStatesFromBurnRates`). */
  accounts: ReadonlyMap<string, RouterReceiptAccountRate>;
  generatedAt: string;
}): DaexRouterReceipt {
  const rows = new Map<string, DaexRouterReceiptRow>();
  const shares = new Map<string, Map<string, DaexRouterPlanShare>>();
  const units = new Map<string, Map<string, number>>();
  for (const turn of args.turns) {
    const own = turn.sessionId === args.sessionId;
    // `sessions` names the chat and every chat under it (a helper's helpers too).
    if (!own && turn.parentSessionId !== args.sessionId && !args.sessions.has(turn.sessionId)) continue;
    // One row per chat and model: a chat that moved to a backup plan shows
    // what it ran on each plan.
    const rowKey = `${turn.sessionId}|${turn.provider}|${turn.servedModel ?? turn.requestedModel ?? ""}`;
    let row = rows.get(rowKey);
    if (!row) {
      const facts = args.sessions.get(turn.sessionId);
      row = {
        role: own ? "coordinator" : "helper",
        sessionId: turn.sessionId,
        title: facts?.title ?? null,
        provider: turn.provider,
        modelId: turn.servedModel ?? turn.requestedModel,
        reasoningEffort: turn.reasoningEffort,
        taskKind: own ? null : facts?.taskKind ?? null,
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        costUsd: null,
        billing: "unknown",
        planShare: null,
        planUnits: [],
      };
      rows.set(rowKey, row);
    }
    row.turns += 1;
    row.inputTokens += turn.inputTokens ?? 0;
    row.outputTokens += (turn.outputTokens ?? 0) + (turn.reasoningTokens ?? 0);
    row.cachedInputTokens += turn.cacheReadTokens ?? 0;
    row.costUsd = add(row.costUsd, turn.apiEquivalentUsd);
    // The turn's own record first; else how the app bills that model.
    const harness = routeHarnessOf(turn.provider);
    const modelId = turn.servedModel ?? turn.requestedModel;
    const known = harness && modelId ? routeBillingFor(harness, modelId) : null;
    const turnBilling = turn.planUsage?.length || turn.account?.kind === "subscription"
      ? "plan"
      : turn.costSource === "provider"
        ? "api"
        : known?.kind === "plan" ? "plan" : known?.kind === "metered" ? "api" : "unknown";
    // A row with any plan turn is a plan row; a later API turn does not undo it.
    if (row.billing !== "plan" && turnBilling !== "unknown") row.billing = turnBilling;
    for (const usage of turn.planUsage ?? []) {
      const byUnit = units.get(rowKey) ?? new Map<string, number>();
      byUnit.set(usage.unit, (byUnit.get(usage.unit) ?? 0) + usage.amount);
      units.set(rowKey, byUnit);
    }
    const account = receiptAccount(args.accounts, turn.accountKey);
    if (turnBilling === "plan" && account?.usdPerPercent && account.rateWindow && turn.apiEquivalentUsd != null) {
      const key = `${account.plan}|${account.rateWindow}`;
      const byPlan = shares.get(rowKey) ?? new Map<string, DaexRouterPlanShare>();
      const share = byPlan.get(key) ?? { plan: account.plan, windowType: account.rateWindow, percent: 0 };
      share.percent += turn.apiEquivalentUsd / account.usdPerPercent;
      byPlan.set(key, share);
      shares.set(rowKey, byPlan);
    }
  }
  const totals = new Map<string, DaexRouterPlanShare>();
  const list = [...rows]
    .map(([rowKey, row]) => {
      const rowShares = [...(shares.get(rowKey)?.values() ?? [])];
      for (const share of rowShares) {
        const key = `${share.plan}|${share.windowType}`;
        const total = totals.get(key) ?? { plan: share.plan, windowType: share.windowType, percent: 0 };
        total.percent += share.percent;
        totals.set(key, total);
      }
      // One chat runs on one account, so one share; the largest when an account changed mid-chat.
      const main = rowShares.sort((a, b) => b.percent - a.percent)[0];
      return {
        ...row,
        costUsd: round4(row.costUsd),
        planShare: main ? { ...main, percent: round4(main.percent)! } : null,
        planUnits: [...(units.get(rowKey) ?? new Map<string, number>())].map(([unit, amount]) => ({ unit, amount })),
      };
    })
    .sort((a, b) => Number(a.role !== "coordinator") - Number(b.role !== "coordinator"));
  const total = list.reduce<number | null>((sum, row) => add(sum, row.costUsd), null);
  return {
    sessionId: args.sessionId,
    tier: args.tier,
    rows: list,
    totalCostUsd: round4(total),
    planTotals: [...totals.values()].map((share) => ({ ...share, percent: round4(share.percent)! })).sort((a, b) => b.percent - a.percent),
    generatedAt: args.generatedAt,
  };
}
