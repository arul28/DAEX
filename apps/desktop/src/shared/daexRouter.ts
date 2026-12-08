/**
 * DAEX Router: the shared contract (ADE-159).
 *
 * The person picks the main model as always and turns Router on with the
 * switch at the foot of the model picker (or `daex chat create --router
 * --model <m>`). When the chat starts, the lane's machine plans the helpers:
 * a program fence (the account's allowed apps and blocked models, what is
 * signed in on that machine, live plan room) picks a cheap helper per kind of
 * work, keeps review and edits in the main model's own app, and lists backup
 * plans for when the main plan runs out. Each helper runs in its own official
 * client with its own sign-in (no login lending), started through
 * `daex chat create --router`, which asks the same planner for one task.
 *
 * Main, renderer, CLI, web client and phone all read this file, so the
 * setting key, the plan shape and the models Router never runs cannot drift.
 */

import type { AgentChatProvider } from "./types/chat";
import { ACCOUNT_SCOPE_ALL } from "./accountSettingsScope";
import { ADE_FREE_OPENCODE_PROVIDER_ID, isAdeFreeModelId } from "./adeFreeModels";

// ---------------------------------------------------------------------------
// Tiers
// ---------------------------------------------------------------------------

export const DAEX_ROUTER_TIERS = ["low", "medium", "high"] as const;
export type DaexRouterTier = (typeof DAEX_ROUTER_TIERS)[number];

export function normalizeDaexRouterTier(value: unknown): DaexRouterTier | null {
  if (typeof value !== "string") return null;
  const tier = value.trim().toLowerCase();
  if (tier === "low" || tier === "medium" || tier === "high") return tier;
  if (tier === "med") return "medium";
  return null;
}

const TIER_LABELS: Record<DaexRouterTier, string> = { low: "Low", medium: "Medium", high: "High" };

export function daexRouterTierLabel(tier: DaexRouterTier): string {
  return TIER_LABELS[tier];
}

/** Reasoning efforts from least to most, as DAEX stores them. */
export const DAEX_ROUTER_EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type DaexRouterEffort = (typeof DAEX_ROUTER_EFFORT_ORDER)[number];

/**
 * A tier is a budget, not a model list: a quality floor and a cost ceiling.
 *
 * - `maxExpensiveEffort`: the highest effort an expensive model may run at.
 *   A cheap model may run at any effort the tier's cost ceiling allows (a
 *   cheap model at max often costs less than an expensive one at low).
 * - `maxStepCostUsd`: the most one step may cost at API-equivalent prices,
 *   read from the registry's cost per Intelligence Index task.
 * - `coordinatorQualityFloor`: the coordinator's score (benchmarks times real
 *   use, `routerPlanner.ts`) must be at least this share of the best score on
 *   the shortlist. Low's floor is loose on purpose: Low is the cheapest
 *   well-used model that still clears it (Haiku, GPT-6 Luna, DeepSeek Flash).
 *
 * The numbers are a first cut, tuned with real runs; change them here only.
 * High's floor admits Opus at high and GPT-6.2 Sol at medium (about 0.82 and
 * 0.8 of the best): the owner's own examples of a High coordinator. No tier
 * runs an expensive model at max: Fable 5.2 at max costs about three times
 * its xhigh step for a point or two of score, which the owner judged never
 * worth it.
 */
export type DaexRouterTierBudget = {
  maxExpensiveEffort: DaexRouterEffort;
  maxStepCostUsd: number;
  coordinatorQualityFloor: number;
};

export const DAEX_ROUTER_TIER_BUDGETS: Record<DaexRouterTier, DaexRouterTierBudget> = {
  low: { maxExpensiveEffort: "high", maxStepCostUsd: 0.6, coordinatorQualityFloor: 0.45 },
  medium: { maxExpensiveEffort: "xhigh", maxStepCostUsd: 2.5, coordinatorQualityFloor: 0.75 },
  high: { maxExpensiveEffort: "xhigh", maxStepCostUsd: 30, coordinatorQualityFloor: 0.78 },
};

/**
 * The apps Router can run today. Each runs in its own official client on its
 * own sign-in (Antigravity: Google's `agy` with the person's Google account;
 * DAEX never lends that login through a proxy). Every other provider is "not
 * routed yet": the settings page lists them as such, and the planner never
 * picks them (`PROVIDER_DAEX_ROUTER` says why).
 */
export const DAEX_ROUTER_ROUTABLE_PROVIDERS = [
  "claude",
  "codex",
  "opencode",
  "cursor",
  "antigravity",
] as const satisfies readonly AgentChatProvider[];
export type DaexRouterProvider = (typeof DAEX_ROUTER_ROUTABLE_PROVIDERS)[number];

export function isDaexRouterProvider(value: unknown): value is DaexRouterProvider {
  return typeof value === "string" && (DAEX_ROUTER_ROUTABLE_PROVIDERS as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Settings (account-wide)
// ---------------------------------------------------------------------------

export const DAEX_ROUTER_SETTING_SCOPE = ACCOUNT_SCOPE_ALL;
export const DAEX_ROUTER_SETTING_KEY = "router.settings";

/**
 * What Router may use, for the whole account. One row in the account settings
 * store (scope `all`), so the phone, the laptop and a cloud lane read the same
 * answer.
 *
 * - `apps`: the apps Router may pick. `null` (the default) means every
 *   routable app signed in on the chat's machine.
 * - `blockedModels`: model ids Router must never pick, within allowed apps.
 */
export type DaexRouterSettings = {
  apps: DaexRouterProvider[] | null;
  blockedModels: string[];
};

export const DEFAULT_DAEX_ROUTER_SETTINGS: DaexRouterSettings = { apps: null, blockedModels: [] };

export function normalizeDaexRouterSettings(value: unknown): DaexRouterSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ...DEFAULT_DAEX_ROUTER_SETTINGS };
  const raw = value as Record<string, unknown>;
  const apps = Array.isArray(raw.apps)
    ? [...new Set(raw.apps.filter(isDaexRouterProvider))]
    : null;
  const blockedModels = Array.isArray(raw.blockedModels)
    ? [...new Set(raw.blockedModels.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim()))]
    : [];
  return { apps, blockedModels };
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

/** The task kinds the planner sorts helper work into (routerCore's classifier). */
export const DAEX_ROUTER_TASK_KINDS = ["read_only", "review", "test_run", "light_edit", "heavy_edit"] as const;
export type DaexRouterTaskKind = (typeof DAEX_ROUTER_TASK_KINDS)[number];

/** How big a brief looks from cheap signals (`estimateDaexRouterTaskSize` in the planner). */
export type DaexRouterTaskSize = "small" | "medium" | "large";

/**
 * What one step of a plan-billed route would use of that plan: the percent of
 * its tightest live window. `estimated` is true when no burn rate was measured
 * yet and the plan-value table stood in.
 */
export type DaexRouterPlanStep = {
  /** The plan (`claude`, `codex`, `cursor`, `opencode-go`, `antigravity`). */
  plan: string;
  /** `five_hour`, `weekly`, `monthly`. */
  windowType: string;
  /** Percent of the window one step uses. */
  percent: number;
  /** Percent of the window still free before the step. */
  roomPercent: number;
  estimated: boolean;
};

export type DaexRouterRoute = {
  provider: DaexRouterProvider;
  /** The DAEX model id to launch with (`AgentChatCreateArgs.modelId`). */
  modelId: string;
  /** The model's display name. */
  modelLabel: string;
  reasoningEffort: string | null;
  /** One short plain sentence: why this route. */
  why: string;
  /** API-equivalent cost of one Intelligence Index task, when the registry knows it. */
  stepCostUsd: number | null;
  /** What the whole task may cost at API prices; a running chat holds this much of its plan. */
  jobCostUsd?: number;
  /** How the step is paid: a plan's quota or metered API spend. */
  billing: "plan" | "api" | "unknown";
  /** For a plan route: what one step uses of the plan. Absent on plans made before ADE-159's plan pricing. */
  planStep?: DaexRouterPlanStep | null;
};

export type DaexRouterPlan = {
  tier: DaexRouterTier;
  coordinator: DaexRouterRoute;
  /** The helper route per task kind; null when nothing on the shortlist fits. */
  helpers: Record<DaexRouterTaskKind, DaexRouterRoute | null>;
  /**
   * Coordinators on other plans, best first: the chat's fallback chain, so a
   * plan that reaches its limit hands the chat to the next one (and back once
   * it resets). Empty when the person named the model. Absent on older plans.
   */
  fallbacks?: DaexRouterRoute[];
  /**
   * "ai": the picker model chose; "program": the fence's top choice (the AI
   * pick failed or was skipped); "named": the person named the main model.
   */
  pickedBy: "ai" | "program" | "named";
  /** The model that made the AI pick. */
  pickerModelId: string | null;
  /** How many routes passed the fence. */
  shortlistSize: number;
  /** Plain notes for the person (a source that was stale, an app with no plan room). */
  notes: string[];
  /** When the registry the plan used was built, and whether every source was fresh. */
  registryAsOf: string | null;
  registryFresh: boolean;
  createdAt: string;
};

/** Stored on the created chat (`AgentChatSession.router`). */
export type DaexRouterSessionInfo = {
  tier: DaexRouterTier;
  plan: DaexRouterPlan;
};

/** `AgentChatCreateArgs.router`. */
export type DaexRouterCreateRequest = {
  tier: DaexRouterTier;
  /** The person's first message, so the plan can weigh the task. Optional. */
  task?: string | null;
  /**
   * The main model the person picked (the create's `modelId`, `provider` and
   * `reasoningEffort` stay as sent): Router picks only the helpers and the
   * backup plans.
   */
  mainModelId?: string | null;
};

/** A plan with no chat made: `daex router plan` and `router.plan`. */
export type DaexRouterPlanArgs = DaexRouterCreateRequest & {
  /** The lane the chat would run in (its machine's sign-ins and plan room apply). */
  laneId?: string | null;
  /** With `mainModelId`: the picked model's app and effort. */
  mainProvider?: string | null;
  mainReasoningEffort?: string | null;
};

/** One helper pick, for `daex chat create --router` and `router.pickHelper`. */
export type DaexRouterHelperPickArgs = {
  /** The router chat that is delegating; its tier and allowed apps apply. */
  parentSessionId?: string | null;
  /** Used when there is no router parent. */
  tier?: DaexRouterTier | null;
  /** The helper's brief. */
  task: string;
};

export type DaexRouterHelperPick = {
  tier: DaexRouterTier;
  taskKind: DaexRouterTaskKind;
  /** The brief's estimated size; it chose the effort. */
  size?: DaexRouterTaskSize;
  route: DaexRouterRoute;
};

// ---------------------------------------------------------------------------
// The receipt
// ---------------------------------------------------------------------------

/**
 * A plan's share used, from the turns' API-priced cost and the account's
 * measured burn rate (dollars per percent of the window). Never from the
 * plan-value estimates: a receipt shows only what was measured.
 */
export type DaexRouterPlanShare = {
  plan: string;
  windowType: string;
  percent: number;
};

/** A plan percent, short: `<0.01%`, `0.4%`, `5.5%`, `12%`. */
export function formatDaexRouterPercent(value: number): string {
  if (value > 0 && value < 0.01) return "<0.01%";
  return `${Number(value.toFixed(value < 1 ? 2 : value < 10 ? 1 : 0))}%`;
}

export type DaexRouterReceiptRow = {
  role: "coordinator" | "helper";
  sessionId: string;
  title: string | null;
  provider: string;
  modelId: string | null;
  reasoningEffort: string | null;
  taskKind: DaexRouterTaskKind | null;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  /** What ran, at API prices (the turn ledger's API-equivalent dollars). Not what a plan bills. */
  costUsd: number | null;
  billing: "plan" | "api" | "unknown";
  /** The plan share this row used, when its account has a measured burn rate. */
  planShare?: DaexRouterPlanShare | null;
  /** Plan units the provider reported per turn (Cursor requests, Copilot premium requests), summed. */
  planUnits?: Array<{ unit: string; amount: number }>;
};

export type DaexRouterReceipt = {
  sessionId: string;
  tier: DaexRouterTier;
  rows: DaexRouterReceiptRow[];
  /** Every row at API prices. */
  totalCostUsd: number | null;
  /** The share of each plan the chat and its helpers used, one per plan and window. */
  planTotals?: DaexRouterPlanShare[];
  generatedAt: string;
};

// ---------------------------------------------------------------------------
// Wire readers (main, the sync host and the CLI read untrusted payloads)
// ---------------------------------------------------------------------------

/** `AgentChatCreateArgs.router` from a payload, or null when it names no tier. */
export function normalizeDaexRouterCreateRequest(value: unknown): DaexRouterCreateRequest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const tier = normalizeDaexRouterTier(raw.tier);
  if (!tier) return null;
  const task = typeof raw.task === "string" && raw.task.trim() ? raw.task.trim().slice(0, 8_000) : null;
  const mainModelId = typeof raw.mainModelId === "string" && raw.mainModelId.trim() ? raw.mainModelId.trim() : null;
  return { tier, ...(task ? { task } : {}), ...(mainModelId ? { mainModelId } : {}) };
}

/**
 * A stored `AgentChatSession.router`, or null when the record is not one. Only
 * the parts a client reads are checked; a plan written by a newer build keeps
 * its extra fields.
 */
export function normalizeDaexRouterSessionInfo(value: unknown): DaexRouterSessionInfo | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as { tier?: unknown; plan?: unknown };
  const tier = normalizeDaexRouterTier(raw.tier);
  const plan = raw.plan as Partial<DaexRouterPlan> | null | undefined;
  if (!tier || !plan || typeof plan !== "object") return null;
  const coordinator = plan.coordinator as Partial<DaexRouterRoute> | undefined;
  if (!coordinator || typeof coordinator.modelId !== "string" || !isDaexRouterProvider(coordinator.provider)) return null;
  const helpers = plan.helpers && typeof plan.helpers === "object" ? plan.helpers : null;
  if (!helpers) return null;
  return { tier, plan: plan as DaexRouterPlan };
}

// ---------------------------------------------------------------------------
// Models Router never runs
// ---------------------------------------------------------------------------

/**
 * A DAEX Free model (any alias under the `ade-free` OpenCode provider, also
 * one the server added after this build) or a `-free` id. Router never uses
 * them: a DAEX Free model runs only in a chat of its own, with its cards.
 */
export function isRouterExcludedFreeModelId(modelId: string | null | undefined): boolean {
  const id = modelId?.trim().toLowerCase() ?? "";
  if (!id) return false;
  if (isAdeFreeModelId(id)) return true;
  if (id.startsWith(`${ADE_FREE_OPENCODE_PROVIDER_ID}/`) || id.includes(`/${ADE_FREE_OPENCODE_PROVIDER_ID}/`)) return true;
  return /(^|[-/:])free$/.test(id);
}

/**
 * OpenCode connections to a model maker's own service (Anthropic, OpenAI,
 * Google, Copilot, xAI). OpenCode signs in to them with the person's
 * subscription login as often as with an API key, and Anthropic, Google and
 * Cursor forbid running a subscription in another app. Router never routes
 * through them: the maker's own app runs its models, each on its own login.
 * OpenCode's own gateways (Zen, Go) and other API providers stay routable.
 */
export const OPENCODE_VENDOR_GATEWAYS = new Set(["anthropic", "openai", "google", "google-vertex", "google-vertex-anthropic", "github-copilot", "xai", "amazon-bedrock", "azure"]);

export function isRouterVendorGatewayModel(provider: string, modelId: string): boolean {
  if (provider !== "opencode") return false;
  const gateway = modelId.split("/")[1]?.toLowerCase() ?? "";
  return OPENCODE_VENDOR_GATEWAYS.has(gateway);
}

