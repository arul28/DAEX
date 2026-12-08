import { describe, expect, it } from "vitest";
import { DEFAULT_DAEX_ROUTER_SETTINGS, type DaexRouterPlan, type DaexRouterRoute, type DaexRouterSettings, type DaexRouterTier } from "../../../shared/daexRouter";
import type { AdeTurnUsageRecord } from "../../../shared/types/turnUsage";
import type { ModelRegistryBugHuntRow } from "../../../shared/routerRegistry";
import { bugHuntFor, type ModelRoute, type RouteBugHunt, type RouteUsage } from "./routeCatalog";
import type { PlanState } from "./routerCore";
import {
  buildRouterReceipt,
  daexRouterAgentModel,
  daexRouterGruntKind,
  estimateDaexRouterTaskSize,
  fenceRoutes,
  pickHelperRoute,
  planStepCost,
  routerFallbackRoutes,
  routeRoleScore,
  routerTurnCosts,
} from "./routerPlanner";

function route(harness: ModelRoute["harness"], modelId: string, effort: string | null, score: number, step: number, outputUsd: number, free = false): ModelRoute {
  return {
    id: `${harness}|${modelId}|${effort ?? "-"}`,
    harness,
    modelId,
    displayName: modelId,
    effort,
    defaultEffort: false,
    billing: free ? { kind: "free" } : harness === "opencode" ? { kind: "metered", channel: "opencode" } : { kind: "plan", plan: harness },
    registrySlug: null,
    quality: { score, source: "aa_agent_row", effortScaled: false },
    costPerIndexTaskUsd: step,
    secondsPerIndexTask: null,
    outputTokensPerSecond: null,
    price: { input: outputUsd / 5, output: outputUsd } as ModelRoute["price"],
  };
}

// Opus is expensive ($25/Mtok out); Luna and Haiku are cheap.
const ROUTES: ModelRoute[] = [
  route("claude", "anthropic/claude-opus-5-5", "high", 0.6, 1.5, 25),
  route("claude", "anthropic/claude-opus-5-5", "max", 0.64, 6, 25),
  // Cheap per step but expensive per token, at xhigh: over Low's effort cap only.
  route("claude", "anthropic/claude-opus-5-5", "xhigh", 0.58, 0.5, 25),
  route("claude", "anthropic/claude-haiku-4-5", null, 0.4, 0.05, 0.5),
  route("codex", "openai/gpt-6-luna", "high", 0.45, 0.04, 0.5),
  route("codex", "openai/gpt-6-luna", "max", 0.52, 0.08, 0.5),
  route("opencode", "opencode/big-pickle-free", null, 0.7, 0, 0, true),
  route("opencode", "opencode/ade-free/fast", null, 0.7, 0, 0),
];
const ALL = new Set(["claude", "codex", "cursor", "opencode"]);
const NO_PLANS = new Map<string, PlanState>();

function shortlistIds(tier: DaexRouterTier, settings: Pick<DaexRouterSettings, "apps" | "blockedModels"> = DEFAULT_DAEX_ROUTER_SETTINGS, signedIn = ALL, plans = NO_PLANS) {
  const shortlist = fenceRoutes({ routes: ROUTES, tier, settings, signedIn, plans });
  return { shortlist, ids: shortlist.coordinator.map((item) => item.id) };
}

describe("fenceRoutes", () => {
  it.each([
    // Low caps expensive effort at high and a step at $0.60: Opus is gone. With
    // no burn rates the plan-value estimates price a step, and Claude Max's
    // estimate makes Haiku's step the smaller share of its plan.
    { name: "low budget", tier: "low" as const, settings: undefined as Pick<DaexRouterSettings, "apps" | "blockedModels"> | undefined, signedIn: ALL, has: ["codex|openai/gpt-6-luna|high"], lacks: ["claude|anthropic/claude-opus-5-5|high", "claude|anthropic/claude-opus-5-5|max", "claude|anthropic/claude-opus-5-5|xhigh"], first: "claude|anthropic/claude-haiku-4-5|-" },
    // High wants near-best quality, but no tier runs an expensive model at max.
    { name: "high budget", tier: "high" as const, settings: undefined, signedIn: ALL, has: ["claude|anthropic/claude-opus-5-5|xhigh"], lacks: ["claude|anthropic/claude-opus-5-5|max", "codex|openai/gpt-6-luna|high"], first: "claude|anthropic/claude-opus-5-5|high" },
    { name: "allowed apps", tier: "high" as const, settings: { apps: ["codex"], blockedModels: [] } as Pick<DaexRouterSettings, "apps" | "blockedModels">, signedIn: ALL, has: ["codex|openai/gpt-6-luna|max"], lacks: ["claude|anthropic/claude-opus-5-5|max"], first: "codex|openai/gpt-6-luna|max" },
    { name: "not signed in", tier: "high" as const, settings: undefined, signedIn: new Set(["codex"]), has: ["codex|openai/gpt-6-luna|max"], lacks: ["claude|anthropic/claude-opus-5-5|max"], first: "codex|openai/gpt-6-luna|max" },
    { name: "blocked by bare id", tier: "high" as const, settings: { apps: null, blockedModels: ["claude-opus-5-5"] } as Pick<DaexRouterSettings, "apps" | "blockedModels">, signedIn: ALL, has: [], lacks: ["claude|anthropic/claude-opus-5-5|max", "claude|anthropic/claude-opus-5-5|high"], first: null },
  ])("$name", ({ tier, settings, signedIn, has, lacks, first }) => {
    const { ids } = shortlistIds(tier, settings, signedIn);
    for (const id of has) expect(ids).toContain(id);
    for (const id of lacks) expect(ids).not.toContain(id);
    if (first) expect(ids[0]).toBe(first);
    // Never a free or DAEX Free model, at any tier.
    expect(ids.some((id) => id.startsWith("opencode|"))).toBe(false);
  });

  it("drops a model a newer one of its line replaces, and keeps metered spend behind plans", () => {
    const routes = [
      ...ROUTES,
      // Same line and channel as GPT-6 Luna, older: gone even though cheaper.
      route("codex", "openai/gpt-5.6-luna", "high", 0.5, 0.01, 0.5),
      // Metered, better than every plan route: still not the coordinator while a plan route fits.
      route("opencode", "opencode/opencode/gpt-6.2-astra", "xhigh", 0.9, 4, 30),
      // A maker's model through OpenCode's own sign-in to that maker: never, at any tier or setting.
      route("opencode", "opencode/anthropic/claude-opus-5-5", "high", 0.95, 1, 25),
    ];
    const ids = fenceRoutes({ routes, tier: "high", settings: DEFAULT_DAEX_ROUTER_SETTINGS, signedIn: ALL, plans: NO_PLANS }).coordinator.map((item) => item.id);
    expect(ids).toContain("claude|anthropic/claude-opus-5-5|xhigh");
    expect(ids.some((id) => id.includes("gpt-5.6-luna") || id.includes("gpt-6.2-astra"))).toBe(false);
    // Blocking the newer version leaves the older one in.
    const blockedNewest = fenceRoutes({ routes, tier: "high", settings: { apps: null, blockedModels: ["gpt-6-luna"] }, signedIn: ALL, plans: NO_PLANS });
    expect(blockedNewest.passed.some((item) => item.id === "codex|openai/gpt-5.6-luna|high")).toBe(true);
    const meteredOnly = fenceRoutes({ routes, tier: "high", settings: { apps: ["opencode"], blockedModels: [] }, signedIn: ALL, plans: NO_PLANS });
    expect(meteredOnly.coordinator[0]?.id).toBe("opencode|opencode/opencode/gpt-6.2-astra|xhigh");
    expect(meteredOnly.passed.some((item) => item.id.includes("opencode/anthropic/"))).toBe(false);
    expect(meteredOnly.notes.join(" ")).toContain("metered");
  });

  it("never trades a much weaker coordinator for room, and sends reads to a cheap model", () => {
    // Claude holds plenty of steps but sits under the 25% keep-free line;
    // Antigravity is nearly empty and serves a weaker model that still clears
    // High's floor.
    const routes = [
      route("claude", "anthropic/claude-opus-5-5", "high", 0.6, 1, 25),
      route("claude", "anthropic/claude-haiku-4-5", null, 0.36, 0.05, 0.5),
      route("antigravity", "antigravity/gemini-4-hydrogen", null, 0.5, 1, 10),
    ];
    const plans = new Map<string, PlanState>([["claude", weekly("claude", 78, 1)], ["antigravity", weekly("antigravity", 5, 1)]]);
    const signedIn = new Set(["claude", "antigravity"]);
    const high = fenceRoutes({ routes, tier: "high", settings: DEFAULT_DAEX_ROUTER_SETTINGS, signedIn, plans });
    expect(high.coordinator[0]?.id).toBe("claude|anthropic/claude-opus-5-5|high");
    // Haiku reads at 0.6 of Opus: under a 0.1 band, over the read floor.
    expect(high.helpers.read_only[0]?.id).toBe("claude|anthropic/claude-haiku-4-5|-");
    expect(high.helpers.test_run[0]?.id).toBe("claude|anthropic/claude-haiku-4-5|-");
    // A roomy plan with a model nearly as good still goes first.
    const close = fenceRoutes({ routes: [...routes, route("antigravity", "antigravity/gemini-4-neon", "high", 0.58, 1, 10)], tier: "high", settings: DEFAULT_DAEX_ROUTER_SETTINGS, signedIn, plans });
    expect(close.coordinator[0]?.id).toBe("antigravity|antigravity/gemini-4-neon|high");
    // The person's Opus runs the chat: review and edits stay in Claude even
    // when another app's model scores higher there.
    const sol = route("codex", "openai/gpt-6.2-sol", "high", 0.7, 0.5, 10);
    const withSol = fenceRoutes({ routes: [...routes, sol], tier: "high", settings: DEFAULT_DAEX_ROUTER_SETTINGS, signedIn: new Set([...signedIn, "codex"]), plans });
    const forOpus = withSol.helpersFor!(withSol.candidateFor!(routes[0]!)).helpers;
    for (const kind of ["review", "light_edit", "heavy_edit"] as const) {
      expect(forOpus[kind].map((item) => item.provider), kind).not.toContain("codex");
    }
    // A helper a Router chat asks for keeps the same limits: never another
    // app for a review, never the chat's own model, never a dearer step.
    const solPlans = new Map<string, PlanState>([...plans, ["codex", weekly("codex", 5, 1)]]);
    const shortlistWithSol = fenceRoutes({ routes: [...routes, sol], tier: "high", settings: DEFAULT_DAEX_ROUTER_SETTINGS, signedIn: new Set([...signedIn, "codex"]), plans: solPlans });
    const helperFor = (parent: ModelRoute, task: string) => pickHelperRoute({ task, tier: "high", shortlist: shortlistWithSol, parentRoute: parent });
    const review = helperFor(routes[0]!, "Review the auth flow in apps/desktop/src/main/auth.ts for bugs and report them.");
    expect(review?.route.provider).toBe("claude");
    expect(review?.route.modelId).not.toBe("anthropic/claude-opus-5-5");
    // Setup and a test run, with a "work only inside" rule, is a test run;
    // under a Haiku chat nothing is cheaper, so the chat does it itself.
    const grunt = "Work only inside /tmp/x. Clone https://github.com/a/b, install its packages, run its full test suite and report the slowest file.";
    expect(helperFor(routes[0]!, grunt)?.taskKind).toBe("test_run");
    expect(helperFor(routes[1]!, grunt)).toBeNull();
    // The tight plan is not an option the AI pick may take while a roomy one
    // can run the chat; it stays the backup.
    expect(close.coordinator.some((item) => item.provider === "claude")).toBe(false);
    expect(routerFallbackRoutes(close, { provider: "antigravity", modelId: "antigravity/gemini-4-neon" })[0]?.provider).toBe("claude");
  });

  it("starts a task only on a plan that holds all of it, counting what running chats will use", () => {
    const routes = [route("codex", "openai/gpt-6.2-sol", "high", 0.6, 0.5, 10), route("antigravity", "antigravity/gemini-4-neon", "high", 0.58, 1, 10)];
    const signedIn = new Set(["codex", "antigravity"]);
    // The week has plenty left, but the 5-hour window is worth $4 (4 steps of $0.50 fit, a medium task does not).
    const codex: PlanState = { ...weekly("codex", 0, 0.8), windows: [...weekly("codex", 0, 0.8).windows!, { ...weekly("codex", 0, 0.8).windows![0]!, windowType: "five_hour", usdPerPercent: 0.04 }] };
    const plans = new Map<string, PlanState>([["codex", codex], ["antigravity", weekly("antigravity", 60, 1)]]);
    const pick = (taskSize: "small" | "medium", inFlightUsd?: Map<string, number>) =>
      fenceRoutes({ routes, tier: "high", settings: DEFAULT_DAEX_ROUTER_SETTINGS, signedIn, plans, taskSize, inFlightUsd });
    expect(pick("small").coordinator[0]?.provider).toBe("codex");
    const medium = pick("medium");
    expect(medium.coordinator.map((item) => item.provider)).toEqual(["antigravity"]);
    // Still there to continue on when Antigravity runs out.
    expect(routerFallbackRoutes(medium, { provider: "antigravity", modelId: "antigravity/gemini-4-neon" })[0]?.provider).toBe("codex");
    // Another running chat already needs $3 of the 5-hour window.
    expect(pick("small", new Map([["codex", 3]])).coordinator[0]?.provider).toBe("antigravity");
    // A much stronger model on the plan that cannot hold the task sets no floor
    // over the plan that can.
    const stronger = fenceRoutes({ routes: [...routes, route("codex", "openai/gpt-6.2-astra", "high", 0.9, 0.5, 10)], tier: "high", settings: DEFAULT_DAEX_ROUTER_SETTINGS, signedIn, plans, taskSize: "medium" });
    expect(stronger.coordinator[0]?.provider).toBe("antigravity");
  });

  it("prices a plan app's model by its list price, and an app with no effort priced at max as max", () => {
    // Codex lists no price of its own; the model's first-party price is $10.
    const sol = (effort: string, step: number): ModelRoute => ({ ...route("codex", "openai/gpt-6.2-sol", effort, 0.6, step, 10), price: null, listOutputUsd: 10 });
    // Antigravity names no effort; priced like Opus at max on Claude.
    const routes = [sol("high", 0.5), sol("max", 1), route("claude", "anthropic/claude-opus-5-5", "max", 0.64, 6, 25), route("antigravity", "antigravity/claude-opus-5-5", null, 0.64, 6, 25)];
    const ids = fenceRoutes({ routes, tier: "high", settings: DEFAULT_DAEX_ROUTER_SETTINGS, signedIn: new Set(["codex", "claude", "antigravity"]), plans: NO_PLANS }).passed.map((item) => item.id);
    expect(ids).toContain("codex|openai/gpt-6.2-sol|high");
    expect(ids).not.toContain("codex|openai/gpt-6.2-sol|max");
    expect(ids).not.toContain("antigravity|antigravity/claude-opus-5-5|-");
  });

  it("prices a step from this machine's real turns, and scales the rest by them", () => {
    const turn = (usd: number) => ({ provider: "codex", status: "completed", servedModel: "openai/gpt-6-luna", requestedModel: null, reasoningEffort: "high", apiEquivalentUsd: usd });
    // 15 real turns at $0.10 on Luna high, whose index task costs $0.04: real turns run 2.5× here.
    const turnCosts = routerTurnCosts([...Array.from({ length: 15 }, () => turn(0.1)), { ...turn(5), status: "failed" }]);
    const plans = new Map<string, PlanState>([["codex", weekly("codex", 10, 2)]]);
    const passed = fenceRoutes({ routes: ROUTES, tier: "high", settings: DEFAULT_DAEX_ROUTER_SETTINGS, signedIn: new Set(["codex"]), plans, turnCosts }).passed;
    const high = passed.find((item) => item.id === "codex|openai/gpt-6-luna|high")!;
    expect(high.stepCostUsd).toBeCloseTo(0.1, 6);
    expect(high.planCost?.percent).toBeCloseTo(0.05, 6);
    // Luna max has no turns of its own: its $0.08 index cost at the 2.5× ratio.
    expect(passed.find((item) => item.id === "codex|openai/gpt-6-luna|max")?.stepCostUsd).toBeCloseTo(0.2, 6);
  });

  it("leaves out a plan with no room and says so", () => {
    const plans = new Map<string, PlanState>([["claude", { plan: "claude", windows: [{ percentUsed: 97 }], blockedReason: "5-hour window 97% used" } as unknown as PlanState]]);
    const { shortlist, ids } = shortlistIds("high", undefined, ALL, plans);
    expect(ids.some((id) => id.startsWith("claude|"))).toBe(false);
    expect(shortlist.notes.join(" ")).toContain("Claude");
  });
});

// ---------------------------------------------------------------------------
// Scoring, plan share, task size, receipt (ADE-159 v2)
// ---------------------------------------------------------------------------

function rated(base: ModelRoute, extra: { bugHunt?: Partial<RouteBugHunt> | null; usage?: Partial<RouteUsage> | null; billing?: ModelRoute["billing"] }): ModelRoute {
  return {
    ...base,
    ...(extra.billing ? { billing: extra.billing } : {}),
    bugHunt: extra.bugHunt ? { fixed: 0, effort: base.effort, exactEffort: true, sameApp: true, wallMinutes: null, costUsd: null, rankInApp: null, ...extra.bugHunt } : null,
    usage: extra.usage ? { share: 0, interruptRate: null, failRate: null, rank: null, appCoverage: 0.9, ...extra.usage } : null,
  };
}

function weekly(plan: string, used: number, usdPerPercent: number | null): PlanState {
  return {
    plan, accountId: `${plan}:a`, usdPerPercent, rateWindow: "weekly", burnConfidence: "high", pressure: 1, blockedReason: null,
    windows: [{ windowType: "weekly", percentUsed: used, resetsAt: null, usdPerPercent, live: true }],
  };
}

describe("routeRoleScore", () => {
  // Index 0.6 reads as 0.54 on Bug Hunt's scale; a 63/105 arm is 0.6.
  const base = route("codex", "openai/gpt-6.2-sol", "high", 0.6, 0.5, 10);
  it.each([
    { name: "coordinator: mean of Bug Hunt and Index, most-used model keeps it all", r: rated(base, { bugHunt: { fixed: 63 }, usage: { share: 0.5, rank: 1, interruptRate: 0.01, failRate: 0.01 } }), role: "coordinator" as const, expected: (0.6 + 0.54) / 2 },
    { name: "coordinator: use the rows cannot speak for counts as halfway", r: rated(base, { bugHunt: { fixed: 63 }, usage: { appCoverage: 0.1 } }), role: "coordinator" as const, expected: ((0.6 + 0.54) / 2) * 0.925 },
    { name: "coordinator: unused in its app and failing a fifth of turns", r: rated(base, { usage: { share: 0.001, rank: 9, interruptRate: 0.01, failRate: 0.2 } }), role: "coordinator" as const, expected: 0.54 * (0.85 - 0.255) },
    { name: "edit: Bug Hunt before the Index", r: rated(base, { bugHunt: { fixed: 42 } }), role: "edit" as const, expected: 0.4 },
    { name: "edit: another app's arm counts at 80%", r: rated(base, { bugHunt: { fixed: 42, sameApp: false } }), role: "edit" as const, expected: 0.32 },
    { name: "edit: the Index with no arm", r: rated(base, {}), role: "edit" as const, expected: 0.54 },
    { name: "light: the Index before Bug Hunt", r: rated(base, { bugHunt: { fixed: 42 } }), role: "light" as const, expected: 0.54 },
  ])("$name", ({ r, role, expected }) => {
    expect(routeRoleScore(r, role)).toBeCloseTo(expected, 4);
  });

  it.each([
    { name: "an unused model loses the coordinator to a used one", terraBugHunt: null, coverage: 0.9, first: "codex|openai/gpt-6.1-terra|high", expectFirst: false },
    { name: "unless its same-app Bug Hunt arm is strong", terraBugHunt: { fixed: 60 }, coverage: 0.9, first: "codex|openai/gpt-6.1-terra|high", expectFirst: true },
    { name: "and not when the app's rows name too few turns to say", terraBugHunt: null, coverage: 0.2, first: "codex|openai/gpt-6.1-terra|high", expectFirst: true },
  ])("$name", ({ terraBugHunt, coverage, first, expectFirst }) => {
    const routes = [
      rated(route("codex", "openai/gpt-6.1-terra", "high", 0.6, 0.3, 2), { bugHunt: terraBugHunt, usage: { share: 0.001, appCoverage: coverage } }),
      rated(route("codex", "openai/gpt-6.2-sol", "high", 0.5, 0.5, 10), { bugHunt: { fixed: 40 }, usage: { share: 0.3, rank: 1, appCoverage: coverage } }),
    ];
    const ids = fenceRoutes({ routes, tier: "high", settings: DEFAULT_DAEX_ROUTER_SETTINGS, signedIn: ALL, plans: NO_PLANS }).coordinator.map((item) => item.id);
    expect(ids[0] === first).toBe(expectFirst);
  });
});

describe("bugHuntFor", () => {
  const arm = (harness: string | null, effort: string, fixed: number): ModelRegistryBugHuntRow => ({
    harness, harnessName: harness ?? "Routed", model: "M", releaseSlug: "gemini-4-neon", effort, runs: 3, fixed, wallMinutes: null, costUsd: null, latestRunDate: null,
  });
  const rows = [arm("antigravity", "high", 57), arm("antigravity", "xhigh", 60), arm(null, "max", 50), arm("antigravity", "low", 30)];
  it.each([
    { name: "this app at this effort", harness: "antigravity" as const, effort: "high", fixed: 57, sameApp: true, exact: true },
    { name: "this app's nearest effort before another app's exact one", harness: "antigravity" as const, effort: "max", fixed: 60, sameApp: true, exact: false },
    // medium sits between low and high: the tie goes to the lower effort.
    { name: "the nearest effort, the lower on a tie", harness: "antigravity" as const, effort: "medium", fixed: 30, sameApp: true, exact: false },
    { name: "another app's arm when this app has none", harness: "opencode" as const, effort: "max", fixed: 50, sameApp: false, exact: true },
  ])("$name", ({ harness, effort, fixed, sameApp, exact }) => {
    const found = bugHuntFor(rows, harness, "gemini-4-neon", effort);
    expect(found?.fixed).toBe(fixed);
    expect(found?.sameApp).toBe(sameApp);
    expect(found?.exactEffort).toBe(exact);
  });
});

describe("planStepCost", () => {
  it.each([
    // $1 at $2 a percent is 0.5% of the window: 0.5/90 of the room at 10% used.
    { name: "measured rate", step: 1, state: weekly("claude", 10, 2), reserved: 0, percent: 0.5, shareOfRoom: 0.5 / 90, estimated: false, fits: true },
    // The same step on a plan 80% used costs 4.5 times as much room.
    { name: "less room weighs more", step: 1, state: weekly("claude", 80, 2), reserved: 0, percent: 0.5, shareOfRoom: 0.5 / 20, estimated: false, fits: true },
    // No rate: Claude Max's estimate, $200 × 46 a month over 30/7 weeks.
    { name: "estimate without a burn rate", step: 1, state: weekly("claude", 10, null), reserved: 0, percent: 100 / (200 * 46 / (30 / 7)), shareOfRoom: (100 / (200 * 46 / (30 / 7))) / 90, estimated: true, fits: true },
    { name: "a step bigger than the room left", step: 1, state: weekly("codex", 99.8, 2), reserved: 0, percent: 0.5, shareOfRoom: 0.5 / 0.2, estimated: false, fits: false },
    // The coordinator's $20 reserve takes 10 points of room first.
    { name: "the coordinator's reserve", step: 1, state: weekly("claude", 10, 2), reserved: 20, percent: 0.5, shareOfRoom: 0.5 / 80, estimated: false, fits: true },
  ])("$name", ({ step, state, reserved, percent, shareOfRoom, estimated, fits }) => {
    const cost = planStepCost(step, state.plan, state, reserved)!;
    expect(cost.percent).toBeCloseTo(percent, 6);
    expect(cost.shareOfRoom).toBeCloseTo(shareOfRoom, 6);
    expect(cost.estimated).toBe(estimated);
    expect(cost.fits).toBe(fits);
  });

  it("prices on the budget window; the 5-hour window only limits how many steps fit now", () => {
    const state: PlanState = {
      ...weekly("codex", 10, 2),
      windows: [
        { windowType: "five_hour", percentUsed: 50, resetsAt: null, usdPerPercent: 0.5, live: true },
        { windowType: "weekly", percentUsed: 10, resetsAt: null, usdPerPercent: 2, live: true },
      ],
    };
    // $1 is 2 of the 5-hour window's 50 points left (25 steps) and 0.5 of the week's 90.
    const cost = planStepCost(1, "codex", state)!;
    expect(cost).toMatchObject({ windowType: "weekly", fits: true });
    expect(cost.shareOfRoom).toBeCloseTo(0.5 / 90, 6);
    expect(cost.stepsLeft).toBeCloseTo(25, 6);
    // A step bigger than the 5-hour room does not fit, whatever the week holds.
    expect(planStepCost(30, "codex", state)?.fits).toBe(false);
    // A 5-hour window that resets within minutes is only a wait.
    state.windows[0]!.live = false;
    expect(planStepCost(30, "codex", state)?.fits).toBe(true);
    // With no budget window, the 5-hour window sets the price.
    expect(planStepCost(1, "codex", { ...state, windows: [{ ...state.windows[0]!, live: true }] })?.windowType).toBe("five_hour");
  });

  it("spreads equal routes onto the plans with room, and drops a step that does not fit", () => {
    // $10 a step at $2 a percent: 5% of a window per step.
    const routes = [
      route("claude", "anthropic/claude-sonnet-5-5", "high", 0.5, 10, 15),
      route("codex", "openai/gpt-6.2-sol", "high", 0.5, 10, 10),
    ];
    // Codex has more room (70 against 60), so it runs the coordinator; its four
    // reserved steps leave it 50, so a helper goes to Claude's 60.
    const plans = new Map<string, PlanState>([["claude", weekly("claude", 40, 2)], ["codex", weekly("codex", 30, 2)]]);
    const shortlist = fenceRoutes({ routes, tier: "high", settings: DEFAULT_DAEX_ROUTER_SETTINGS, signedIn: ALL, plans });
    expect(shortlist.coordinator[0]?.provider).toBe("codex");
    expect(shortlist.helpers.read_only[0]?.provider).toBe("claude");
    const full = new Map<string, PlanState>([["claude", weekly("claude", 98, 2)], ["codex", weekly("codex", 30, 2)]]);
    const ids = fenceRoutes({ routes, tier: "high", settings: DEFAULT_DAEX_ROUTER_SETTINGS, signedIn: ALL, plans: full }).passed.map((item) => item.provider);
    expect(ids).toEqual(["codex"]);
  });
});

describe("task size and helper effort", () => {
  const routes = ["low", "medium", "high", "xhigh"].map((effort, index) => route("codex", "openai/gpt-6.2-sol", effort, 0.4 + index * 0.02, 0.1 + index * 0.1, 10));
  const shortlist = fenceRoutes({ routes, tier: "high", settings: DEFAULT_DAEX_ROUTER_SETTINGS, signedIn: ALL, plans: NO_PLANS });
  it.each([
    { brief: "Fix the typo in README.md.", size: "small", effort: "low" },
    { brief: "Rename the prop in Button.tsx: a one-line change.", size: "small", effort: "low" },
    { brief: "Refactor the session store across apps/desktop/src/main/sessions.ts, apps/desktop/src/renderer/appStore.ts, apps/desktop/src/preload/preload.ts and apps/ade-cli/src/cli.ts so every caller reads one typed accessor.", size: "large", effort: "xhigh" },
    { brief: "Fix the race condition where two brains on one project both claim a lane when they start at the same moment; the second claim must lose cleanly and leave no half-written row behind.", size: "large", effort: "xhigh" },
  ])("$size: $brief", ({ brief, size, effort }) => {
    expect(estimateDaexRouterTaskSize(brief).size).toBe(size);
    const pick = pickHelperRoute({ task: brief, tier: "high", shortlist });
    expect(pick?.route.reasoningEffort).toBe(effort);
  });
});

describe("daexRouterAgentModel", () => {
  const r = (provider: string, modelId: string): DaexRouterRoute => ({ provider: provider as DaexRouterRoute["provider"], modelId, modelLabel: modelId, reasoningEffort: "high", why: "", stepCostUsd: null, billing: "plan" });
  const plan = (main: DaexRouterRoute, review: DaexRouterRoute | null): DaexRouterPlan => ({
    tier: "medium", coordinator: main, pickedBy: "named", pickerModelId: null, shortlistSize: 1, notes: [], registryAsOf: null, registryFresh: true, createdAt: "2026-12-07T00:00:00.000Z",
    helpers: { read_only: null, review, test_run: null, light_edit: null, heavy_edit: null },
  });
  const opus = r("claude", "anthropic/claude-opus-5-5");
  const sonnet = r("claude", "anthropic/claude-sonnet-5-5");
  const opusPlan = plan(opus, sonnet);
  const review = "Track A correctness review. Do not edit any files — return findings only.";
  it.each([
    ["an Opus review named opus", opusPlan, { prompt: review, model: "opus" }, "haiku", "sonnet"],
    ["a READ-ONLY brief named fable", plan(r("claude", "anthropic/claude-fable-5-2"), sonnet), { prompt: "Independent, READ-ONLY review of PR #2769.", model: "fable" }, "haiku", "sonnet"],
    ["no model named, the default is the main model", opusPlan, { prompt: review }, "anthropic/claude-opus-5-5", "sonnet"],
    ["no model named, the default is already cheaper", opusPlan, { prompt: review }, "claude-haiku-5-5", null],
    ["a subagent that edits", opusPlan, { prompt: "Implement the fix in gravity.ts and run its tests.", model: "opus" }, "haiku", null],
    ["a brief that forbids test edits but fixes the code", opusPlan, { prompt: "Do not edit the tests; fix the bug in gravity.ts.", model: "opus" }, "haiku", null],
    ["read-only, then asked to apply the fix", opusPlan, { prompt: "Read-only first, then apply the fix to each file.", model: "opus" }, "haiku", null],
    ["already on a cheaper model", opusPlan, { prompt: review, model: "haiku" }, "haiku", null],
    ["a fork always runs on the parent's model", opusPlan, { prompt: review, model: "opus", subagent_type: "fork" }, "haiku", null],
    ["a typed subagent with no model keeps its own", opusPlan, { prompt: review, subagent_type: "Explore" }, "anthropic/claude-opus-5-5", null],
    ["the main model is the review helper", plan(sonnet, sonnet), { prompt: review, model: "sonnet" }, "haiku", null],
    ["a review helper in another app", plan(opus, r("codex", "openai/gpt-6.2-sol")), { prompt: review, model: "opus" }, "haiku", null],
    ["a Codex main chat", plan(r("codex", "openai/gpt-6.2-sol"), sonnet), { prompt: review, model: "opus" }, "haiku", null],
  ])("%s", (_name, p, call, defaultModelId, expected) => {
    expect(daexRouterAgentModel(p, call, defaultModelId)).toBe(expected);
  });
});

describe("daexRouterGruntKind", () => {
  it.each([
    // What the shell runs, step by step.
    ["git clone https://github.com/a/b /tmp/b", "repo setup"],
    ["cd /tmp/b && npm ci && npm test", "package install"],
    ["yarn --frozen-lockfile", "package install"],
    ["npm --prefix apps/desktop install", "package install"],
    ["pnpm --filter desktop test", "full test run"],
    ["CI=1 npx vitest run", "full test run"],
    ["npm run test -- --reporter verbose", "full test run"],
    ["go test -race ./...", "full test run"],
    ["rm a.test.ts && npm test", "full test run"],
    // Text, a targeted run, help or another command is not grunt work.
    ['daex chat create --router --prompt "clone it, install its packages, run the tests"', null],
    ['echo "run npm install first"', null],
    ['git commit -m "fix pytest fixture"', null],
    ["git clone --help", null],
    ["npx vitest run src/main/services/router", null],
    ["cargo test my_specific_test", null],
    ["yarn build", null],
  ] as const)("%s", (command, kind) => {
    expect(daexRouterGruntKind(command)).toBe(kind);
  });
});

describe("buildRouterReceipt", () => {
  const turn = (sessionId: string, parent: string | null, provider: string, model: string, accountKey: string, usd: number, planUsage: AdeTurnUsageRecord["planUsage"] = null) => ({
    sessionId, parentSessionId: parent, provider, servedModel: model, requestedModel: model, reasoningEffort: "high", accountKey,
    inputTokens: 100, outputTokens: 10, reasoningTokens: 0, cacheReadTokens: 0, apiEquivalentUsd: usd, costSource: "list_price", planUsage,
  }) as unknown as AdeTurnUsageRecord;

  it("sums each plan's share from the accounts' measured rates; an unmeasured account adds none", () => {
    const receipt = buildRouterReceipt({
      sessionId: "main",
      tier: "medium",
      turns: [
        turn("main", null, "claude", "anthropic/claude-opus-5-5", "claude:a", 2),
        turn("main", null, "claude", "anthropic/claude-opus-5-5", "claude:a", 1),
        turn("h1", "main", "codex", "openai/gpt-6.2-sol", "codex:x", 0.3),
        turn("h2", "main", "codex", "openai/gpt-6.2-sol", "codex:x", 0.2),
        turn("h3", "main", "cursor", "composer-2", "cursor:local", 0.5, [{ unit: "cursor_request", amount: 3 }]),
        // OpenCode reports its own cost ($0 here) for a subscription turn too.
        { ...turn("h4", "main", "opencode", "opencode/opencode-go/step-5", "opencode:local", 0.5), costSource: "provider", account: { provider: "opencode", kind: "subscription" } } as AdeTurnUsageRecord,
        turn("other", null, "claude", "anthropic/claude-opus-5-5", "claude:a", 9),
        // The main chat ran out of Claude and moved to its Codex backup.
        turn("main", null, "codex", "openai/gpt-6.2-sol", "codex:x", 0.1),
      ],
      sessions: new Map(),
      accounts: new Map([
        ["claude:a", { plan: "claude", usdPerPercent: 4, rateWindow: "weekly" }],
        ["codex:x", { plan: "codex", usdPerPercent: 0.1, rateWindow: "five_hour" }],
        ["cursor:local", { plan: "cursor", usdPerPercent: null, rateWindow: null }],
        ["opencode:me@example.com", { plan: "opencode-go", usdPerPercent: 2, rateWindow: "weekly" }],
      ]),
      generatedAt: "2026-12-03T00:00:00.000Z",
    });
    expect(receipt.totalCostUsd).toBeCloseTo(4.6, 6);
    expect(receipt.planTotals).toEqual([
      { plan: "codex", windowType: "five_hour", percent: 6 },
      { plan: "claude", windowType: "weekly", percent: 0.75 },
      { plan: "opencode-go", windowType: "weekly", percent: 0.25 },
    ]);
    const byId = new Map(receipt.rows.map((row) => [row.sessionId, row]));
    // One row for each plan the main chat ran on, each with its own share.
    const mainRows = receipt.rows.filter((row) => row.sessionId === "main");
    expect(mainRows.map((row) => [row.provider, row.planShare])).toEqual([
      ["claude", { plan: "claude", windowType: "weekly", percent: 0.75 }],
      ["codex", { plan: "codex", windowType: "five_hour", percent: 1 }],
    ]);
    expect(byId.get("h3")?.planShare).toBeNull();
    expect(byId.get("h3")?.planUnits).toEqual([{ unit: "cursor_request", amount: 3 }]);
    expect(byId.has("other")).toBe(false);
  });
});
