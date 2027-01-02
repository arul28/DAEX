import assert from "node:assert/strict";
import { test } from "node:test";

import { dashboardSpec } from "./dashboard-spec.mjs";
import {
  PostHogApi,
  configFromEnv,
  provisionDashboards,
  validateDashboardSpec,
} from "./provision.mjs";

function response(status, body) {
  return new Response(body === undefined ? undefined : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function findInsight(key) {
  for (const dashboard of dashboardSpec.dashboards) {
    const insight = dashboard.insights.find((candidate) => candidate.key === key);
    if (insight) return insight;
  }
  throw new Error(`Missing insight ${key}`);
}

// What a first run must create: every dashboard plus every insight in the spec.
const SPEC_INSIGHTS = dashboardSpec.dashboards.reduce((total, dashboard) => total + dashboard.insights.length, 0);
const SPEC_OBJECTS = dashboardSpec.dashboards.length + SPEC_INSIGHTS;
// Internal traffic is filtered on the event and on the person (an install can
// predate its account being marked internal).
const NOT_INTERNAL = [
  { key: "is_internal", value: ["true"], operator: "is_not", type: "event" },
  { key: "is_internal", value: ["true"], operator: "is_not", type: "person" },
  { key: "review_context", value: ["app_review"], operator: "is_not", type: "event" },
  { key: "environment", value: ["ci"], operator: "is_not", type: "event" },
];

test("dashboard spec is valid and excludes replay queries", () => {
  assert.deepEqual(validateDashboardSpec(), { dashboards: dashboardSpec.dashboards.length, insights: SPEC_INSIGHTS });
  assert.doesNotMatch(JSON.stringify(dashboardSpec), /\$snapshot|session replay|recording_property/i);
});

test("every managed card applies the project's test account filters except ingested volume", () => {
  for (const item of dashboardSpec.dashboards.flatMap((dashboard) => dashboard.insights)) {
    const source = item.query.source;
    const applied = source.filterTestAccounts ?? source.filters?.filterTestAccounts;
    assert.equal(applied, !item.key.startsWith("monthly-analytics-volume"), item.key);
  }
});

test("dashboard queries match the bounded instrumentation semantics", () => {
  const surface = findInsight("active-installations-by-surface");
  assert.equal(surface.name, "Feature-active installations by surface");
  assert.equal(surface.query.source.series[0].event, "ade_feature_used");
  assert.equal(surface.query.source.breakdownFilter.breakdown, "surface");

  const errors = findInsight("unrecoverable-errors");
  assert.equal(errors.query.source.series[0].event, "ade_error");
  assert.ok(errors.query.source.breakdownFilter.breakdowns.some((breakdown) => breakdown.property === "action"));

  const outcomes = findInsight("work-session-outcomes");
  assert.equal(outcomes.name, "First agent-turn outcomes");
  assert.equal(outcomes.query.source.series[0].event, "ade_work_session_completed");
  assert.equal(outcomes.query.source.breakdownFilter.breakdown, "outcome");

  const provider = findInsight("provider-adoption");
  assert.deepEqual(provider.query.source.properties, [{ key: "summary_kind", value: "provider", operator: "exact", type: "event" }, ...NOT_INTERNAL]);
  const model = findInsight("model-family-adoption");
  assert.deepEqual(model.query.source.properties, [{ key: "summary_kind", value: "model", operator: "exact", type: "event" }, ...NOT_INTERNAL]);

  const budget = findInsight("analytics-sent-vs-dropped");
  assert.match(budget.description, /accepted means admitted.+not confirmed delivered/i);

  const firstValue = findInsight("first-value-funnel");
  assert.equal(firstValue.name, "Install to activation funnel");
  assert.deepEqual(
    firstValue.query.source.series.map((series) => series.event),
    ["ade_app_installed", "ade_project_opened", "ade_activated"],
  );

  const marketingFunnel = findInsight("homepage-get-started-funnel");
  assert.deepEqual(
    marketingFunnel.query.source.series.map((series) => series.event),
    ["ade_marketing_app_opened", "ade_marketing_screen_viewed", "ade_marketing_cta_clicked"],
  );
  assert.deepEqual(marketingFunnel.query.source.series[1].properties, [
    { key: "screen", value: "home", operator: "exact", type: "event" },
  ]);
  const productDashboardEvents = dashboardSpec.dashboards
    .filter((dashboard) => ["growth-retention", "surface-feature-adoption"].includes(dashboard.key))
    .flatMap((dashboard) => dashboard.insights)
    .flatMap((managedInsight) => managedInsight.query.source.series ?? [])
    .map((series) => series.event);
  assert.equal(productDashboardEvents.some((event) => event.startsWith("ade_marketing_")), false);
  assert.equal(productDashboardEvents.some((event) => event.startsWith("ade_mobile_")), false);

  const ingestedVolume = findInsight("monthly-analytics-volume");
  assert.equal(ingestedVolume.name, "30-day ingested analytics volume · events 1–26");
  assert.equal(ingestedVolume.query.source.series.length, 26);
  assert.equal(ingestedVolume.query.source.trendsFilter.formula, "A+B+C+D+E+F+G+H+I+J+K+L+M+N+O+P+Q+R+S+T+U+V+W+X+Y+Z");
  const volumeCards = dashboardSpec.dashboards
    .flatMap((dashboard) => dashboard.insights)
    .filter((managedInsight) => managedInsight.key.startsWith("monthly-analytics-volume"));
  assert.equal(volumeCards.at(-1).query.source.series.at(-1).event, "$identify");
  const allVolumeEvents = volumeCards.flatMap((card) => card.query.source.series.map((series) => series.event));
  assert.equal(allVolumeEvents.includes("$anomaly_score"), false);

  const mauCard = findInsight("mau-goal-active-users");
  const mauHogql = mauCard.query.source.series[0].properties
    .filter((prop) => prop.type === "hogql")
    .map((prop) => prop.key)
    .join(" AND ");
  assert.match(mauHogql, /'\$anomaly_score'/);
  assert.match(mauHogql, /distinct_id not like 'ade_user_%'/);
  assert.match(mauHogql, /'ade_work_session_completed'/);
  assert.match(mauHogql, /'ade_error'/);

  // Internal PostHog events like `$anomaly_score` are allowed in HogQL filters
  // (already validated above) but rejected as EventsNode series events.
  assert.throws(
    () => validateDashboardSpec({
      version: 1,
      tag: dashboardSpec.tag,
      dashboards: [{
        key: "bad",
        name: "Bad",
        description: "Bad",
        insights: [{
          key: "bad-series",
          name: "Bad series",
          description: "Bad",
          query: {
            kind: "InsightVizNode",
            source: {
              kind: "TrendsQuery",
              filterTestAccounts: true,
              series: [{ kind: "EventsNode", event: "$anomaly_score", name: "Anomaly" }],
            },
          },
        }],
      }],
    }),
    /\$anomaly_score/,
  );
});

test("config requires HTTPS and a numeric project ID", () => {
  assert.throws(
    () => configFromEnv({ POSTHOG_PERSONAL_API_KEY: "phx_test", POSTHOG_PROJECT_ID: "abc" }),
    /numeric project ID/,
  );
  assert.throws(
    () =>
      configFromEnv({
        POSTHOG_PERSONAL_API_KEY: "phx_test",
        POSTHOG_PROJECT_ID: "42",
        POSTHOG_HOST: "http://example.com",
      }),
    /must use HTTPS/,
  );
  assert.throws(
    () => configFromEnv({ POSTHOG_PERSONAL_API_KEY: "phc_public", POSTHOG_PROJECT_ID: "42" }),
    /personal phx_ API key/,
  );
});

test("API requests use a bounded AbortSignal", async () => {
  let requestSignal;
  const api = new PostHogApi({
    host: new URL("https://us.posthog.com"),
    projectId: "42",
    apiKey: "phx_secret-key",
    requestTimeoutMs: 5,
    fetchImpl: async (_url, options) => {
      requestSignal = options.signal;
      return await new Promise((_resolve, reject) => {
        options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
  });

  await assert.rejects(api.request("dashboards/"), /timed out after 5ms/);
  assert.equal(requestSignal instanceof AbortSignal, true);
  assert.equal(requestSignal.aborted, true);
});

test("API refuses cross-origin pagination before forwarding credentials", async () => {
  const calls = [];
  const api = new PostHogApi({
    host: new URL("https://us.posthog.com"),
    projectId: "42",
    apiKey: "secret-key",
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), authorization: options.headers.Authorization });
      return response(200, { results: [], next: "https://attacker.invalid/next" });
    },
  });

  await assert.rejects(api.list("dashboards/"), /cross-origin/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].authorization, "Bearer secret-key");
});

test("API errors redact the personal key", async () => {
  const api = new PostHogApi({
    host: new URL("https://us.posthog.com"),
    projectId: "42",
    apiKey: "secret-key",
    fetchImpl: async () => new Response("request rejected for secret-key", { status: 400 }),
  });

  await assert.rejects(
    api.request("dashboards/"),
    (error) => error instanceof Error && !error.message.includes("secret-key") && error.message.includes("[REDACTED]"),
  );
});

test("dry run plans every object without issuing writes", async () => {
  const writes = [];
  const api = {
    async list() {
      return [];
    },
    async request(path, options = {}) {
      if (options.method && options.method !== "GET") writes.push({ path, options });
      return null;
    },
  };
  let output = "";
  const summary = await provisionDashboards({
    api,
    dryRun: true,
    output: { write(chunk) { output += chunk; } },
  });

  assert.deepEqual(summary, { created: SPEC_OBJECTS, updated: 0, unchanged: 0 });
  assert.equal(writes.length, 0);
  assert.match(output, /would create dashboard: ADE · Growth and retention/);
  assert.match(output, /would create dashboard: ADE · Marketing acquisition/);
  assert.match(output, /would create dashboard: ADE · Native mobile engagement/);
  assert.match(output, /would create insight: 30-day ingested analytics volume · events 1–26/);
});

test("managed objects that already match are not rewritten", async () => {
  const writes = [];
  const dashboardsByTag = new Map();
  const insightsByTag = new Map();
  let nextDashboardId = 1;
  let nextInsightId = 100;

  const api = {
    async list(path, params) {
      if (path === "dashboards/") {
        const dashboard = dashboardsByTag.get(params.search);
        if (dashboard) return [dashboard];
        return [...dashboardsByTag.values()].filter((item) => item.name === params.search);
      }
      const requestedTags = params.tags ? JSON.parse(params.tags) : [];
      if (requestedTags.length > 0) {
        const insight = insightsByTag.get(requestedTags[0]);
        return insight ? [insight] : [];
      }
      return [...insightsByTag.values()].filter((item) => item.name === params.search);
    },
    async request(path, options = {}) {
      if (!options.method || options.method === "GET") {
        const id = Number(path.match(/insights\/(\d+)/)?.[1]);
        return [...insightsByTag.values()].find((item) => item.id === id);
      }
      writes.push({ path, options });
      if (path === "dashboards/") {
        const item = { id: nextDashboardId++, ...options.body };
        for (const tag of item.tags) if (tag.startsWith("ade-dashboard:")) dashboardsByTag.set(tag, item);
        return item;
      }
      if (path === "insights/") {
        const item = {
          id: nextInsightId++,
          ...options.body,
          dashboard_tiles: options.body.dashboards.map((dashboard_id) => ({ dashboard_id, deleted: false })),
        };
        for (const tag of item.tags) if (tag.startsWith("ade-insight:")) insightsByTag.set(tag, item);
        return item;
      }
      throw new Error(`Unexpected write ${path}`);
    },
  };

  const first = await provisionDashboards({ api, output: { write() {} } });
  assert.deepEqual(first, { created: SPEC_OBJECTS, updated: 0, unchanged: 0 });
  assert.equal(writes.length, SPEC_OBJECTS);

  writes.length = 0;
  const second = await provisionDashboards({ api, output: { write() {} } });
  assert.deepEqual(second, { created: 0, updated: 0, unchanged: SPEC_OBJECTS });
  assert.equal(writes.length, 0);
});

test("ADE · Money, Free Models hotspots, and ADE · Growth satisfy ownership, dedup, and model-catalog contracts", () => {
  const money = dashboardSpec.dashboards.find((d) => d.key === "money");
  assert.ok(money, "ADE · Money dashboard exists");
  assert.equal(money.name, "ADE · Money");
  assert.match(money.description, /UTC days/i);
  assert.match(money.description, /never sum/i);
  for (const key of [
    "money-daily-income-vs-spend-net",
    "money-daily-spend-by-provider",
    "money-stripe-cash-income",
    "money-gravity-income-vs-ad-spend",
    "money-cost-by-account-type",
    "money-fixed-costs",
    "money-latest-partner-balances",
    "money-idle-failed-save-backlog",
    "money-source-gaps-by-day",
  ]) {
    const tile = findInsight(key);
    assert.match(tile.query.source.query, /GROUP BY day/i, `${key} deduplicates by activity_day`);
    assert.match(tile.query.source.query, /argMax\(/i, `${key} uses argMax`);
  }
  // Partner balance tile reads latest single snapshot, never SUM().
  const balancesTile = findInsight("money-latest-partner-balances");
  assert.match(balancesTile.query.source.query, /LIMIT 1/i);
  assert.doesNotMatch(balancesTile.query.source.query, /\bsum\(/i);

  // Free Models dashboard includes deepseek-v4.1-flash-1017 in HOSTED_MODELS and splits real failures vs intentional gates.
  const fmByModel = findInsight("free-models-turns-and-users-by-model");
  assert.match(fmByModel.query.source.query, /opencode\/ade-free\/deepseek-v4\.1-flash-1017/);
  const fmRates = findInsight("free-models-real-failure-vs-gate-by-model");
  assert.match(fmRates.query.source.query, /properties\.trigger = 'user'/);
  assert.match(fmRates.query.source.query, /properties\.outcome != 'cancelled'/);
  assert.match(fmRates.query.source.query, /real_failure_pct/);
  assert.match(fmRates.query.source.query, /intentional_gate_pct/);
  const fmVsZen = findInsight("free-models-daex-vs-zen-free");
  assert.match(fmVsZen.query.source.query, /opencode_zen_free/);

  // ADE · Growth references DAEX CMO's canonical MAU tile and defines NO competing monthly_active series.
  const growth = dashboardSpec.dashboards.find((d) => d.key === "growth");
  assert.ok(growth, "ADE · Growth dashboard exists");
  assert.equal(growth.name, "ADE · Growth");
  assert.match(growth.description, /DAEX CMO owns MAU/i);
  assert.match(growth.description, /13445242/);
  for (const item of growth.insights) {
    assert.doesNotMatch(JSON.stringify(item.query), /monthly_active/, `${item.key} must not define a second MAU series`);
  }
});
