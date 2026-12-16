import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildHogqlQueryBody,
  configFromEnv,
  formatResultTable,
  parseArgs,
  runHogqlQuery,
} from "./query.mjs";

test("configFromEnv rejects phc_ tokens, non-numeric project IDs, and insecure HTTP", () => {
  assert.throws(
    () => configFromEnv({ POSTHOG_PERSONAL_API_KEY: "phc_public", POSTHOG_PROJECT_ID: "42" }),
    /personal phx_ API key/,
  );
  assert.throws(
    () => configFromEnv({ ADE_POSTHOG_FULL_ACCESS_ACCOUNT_TOKEN: "phc_public", POSTHOG_PROJECT_ID: "42" }),
    /personal phx_ API key/,
  );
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
});

test("configFromEnv falls back to ADE_POSTHOG_FULL_ACCESS_ACCOUNT_TOKEN", () => {
  const fromFallback = configFromEnv({
    ADE_POSTHOG_FULL_ACCESS_ACCOUNT_TOKEN: "phx_fallback_token",
    POSTHOG_PROJECT_ID: "42",
  });
  assert.equal(fromFallback.apiKey, "phx_fallback_token");
  assert.equal(fromFallback.projectId, "42");
  assert.equal(fromFallback.host.origin, "https://us.posthog.com");

  const primaryWins = configFromEnv({
    POSTHOG_PERSONAL_API_KEY: "phx_primary_token",
    ADE_POSTHOG_FULL_ACCESS_ACCOUNT_TOKEN: "phx_fallback_token",
    POSTHOG_PROJECT_ID: "42",
  });
  assert.equal(primaryWins.apiKey, "phx_primary_token");
});

test("default query enforces {filters} placeholder and sends filterTestAccounts: true", () => {
  assert.throws(
    () => buildHogqlQueryBody("SELECT count() FROM events"),
    /\{filters\}.*--include-internal/s,
  );

  const body = buildHogqlQueryBody("SELECT count() FROM events WHERE {filters}");
  assert.deepEqual(body, {
    query: {
      kind: "HogQLQuery",
      query: "SELECT count() FROM events WHERE {filters}",
      filters: { filterTestAccounts: true },
    },
  });
});

test("--include-internal opts out of test-account filtering", () => {
  const parsed = parseArgs(["--include-internal", "--json", "SELECT count() FROM events"]);
  assert.equal(parsed.includeInternal, true);
  assert.equal(parsed.format, "json");
  assert.equal(parsed.query, "SELECT count() FROM events");

  const body = buildHogqlQueryBody(parsed.query, { includeInternal: parsed.includeInternal });
  assert.deepEqual(body, {
    query: {
      kind: "HogQLQuery",
      query: "SELECT count() FROM events",
    },
  });
});

test("runHogqlQuery posts to PostHog query API, redacts key on error, and formats table", async () => {
  const calls = [];
  const data = await runHogqlQuery({
    host: new URL("https://us.posthog.com"),
    projectId: "42",
    apiKey: "phx_secret_key",
    sql: "SELECT event, count() AS n FROM events WHERE {filters} GROUP BY event",
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), method: options.method, body: JSON.parse(options.body), auth: options.headers.Authorization });
      return new Response(JSON.stringify({ columns: ["event", "n"], results: [["ade_app_opened", 7]] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://us.posthog.com/api/projects/42/query/");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].auth, "Bearer phx_secret_key");
  assert.equal(calls[0].body.query.filters.filterTestAccounts, true);
  assert.match(formatResultTable(data), /ade_app_opened\s+7/);

  await assert.rejects(
    runHogqlQuery({
      host: new URL("https://us.posthog.com"),
      projectId: "42",
      apiKey: "phx_secret_key",
      sql: "SELECT count() FROM events WHERE {filters}",
      fetchImpl: async () => new Response("rejected phx_secret_key", { status: 400 }),
    }),
    (error) => error instanceof Error && !error.message.includes("phx_secret_key") && error.message.includes("[REDACTED]"),
  );
});
