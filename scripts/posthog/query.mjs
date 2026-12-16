#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const API_KEY_ENV = "POSTHOG_PERSONAL_API_KEY";
const FALLBACK_API_KEY_ENV = "ADE_POSTHOG_FULL_ACCESS_ACCOUNT_TOKEN";
const PROJECT_ID_ENV = "POSTHOG_PROJECT_ID";
const HOST_ENV = "POSTHOG_HOST";
const ALLOW_HTTP_ENV = "POSTHOG_ALLOW_INSECURE_HTTP";
const DEFAULT_HOST = "https://us.posthog.com";
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_REQUEST_TIMEOUT_MS = 120_000;

const HOGQL_FILTERS_PLACEHOLDER = /\{\s*filters\s*\}/i;

function usage() {
  process.stdout.write(
    [
      "Usage: node scripts/posthog/query.mjs [options] <hogql-query>",
      "       node scripts/posthog/query.mjs [options] --file <path>",
      "",
      "Runs an ad-hoc PostHog HogQL query with real-user test-account filtering on by default.",
      "",
      "Environment:",
      `  ${API_KEY_ENV} (or ${FALLBACK_API_KEY_ENV})`,
      "                                Personal phx_ API key with query:read scope.",
      `  ${PROJECT_ID_ENV}             Numeric PostHog project ID.`,
      `  ${HOST_ENV}                   PostHog app/API origin (default: ${DEFAULT_HOST}).`,
      `  ${ALLOW_HTTP_ENV}=1    Permit HTTP for a local self-hosted instance only.`,
      "",
      "Options:",
      "  --file <path>         Read the HogQL query from a file.",
      "  --table               Print results as an aligned table (default).",
      "  --json                Print the raw PostHog query response as JSON.",
      "  --include-internal    Include internal/test/app-review traffic (omits filterTestAccounts).",
      `  --timeout-ms <ms>     Request timeout in ms (default: ${DEFAULT_REQUEST_TIMEOUT_MS}, max: ${MAX_REQUEST_TIMEOUT_MS}).`,
      "  --help, -h            Show this help.",
      "",
      "Filtering:",
      "  By default, this script sends filters: { filterTestAccounts: true } on HogQLQuery.",
      "  PostHog applies filterTestAccounts only where {filters} appears in the SQL, so",
      "  include `WHERE {filters}` (or `AND {filters}`), or pass --include-internal to opt out.",
      "",
    ].join("\n"),
  );
}

function fail(message) {
  throw new Error(message);
}

function parseTimeoutMs(raw) {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || Math.floor(parsed) < 1) {
    fail("--timeout-ms must be a positive number.");
  }
  return Math.min(MAX_REQUEST_TIMEOUT_MS, Math.floor(parsed));
}

export function parseArgs(argv) {
  const options = {
    query: null,
    file: null,
    format: "table",
    includeInternal: false,
    timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    help: false,
  };
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      return options;
    }
    if (arg === "--json") {
      options.format = "json";
      continue;
    }
    if (arg === "--table") {
      options.format = "table";
      continue;
    }
    if (arg === "--include-internal") {
      options.includeInternal = true;
      continue;
    }
    if (arg === "--file") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) fail("--file requires a path.");
      options.file = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--file=")) {
      const value = arg.slice("--file=".length);
      if (!value) fail("--file requires a path.");
      options.file = value;
      continue;
    }
    if (arg === "--timeout-ms") {
      options.timeoutMs = parseTimeoutMs(argv[i + 1]);
      i += 1;
      continue;
    }
    if (arg.startsWith("--timeout-ms=")) {
      options.timeoutMs = parseTimeoutMs(arg.slice("--timeout-ms=".length));
      continue;
    }
    if (arg.startsWith("-")) {
      fail(`Unknown option: ${arg}`);
    }
    positionals.push(arg);
  }
  if (options.file && positionals.length > 0) {
    fail("Pass either a positional HogQL query or --file <path>, not both.");
  }
  if (positionals.length > 1) {
    fail("Pass the HogQL query as a single quoted argument.");
  }
  if (positionals.length === 1) {
    options.query = positionals[0];
  }
  return options;
}

function normalizeHost(rawHost, allowInsecureHttp) {
  let url;
  try {
    url = new URL(rawHost);
  } catch {
    fail(`${HOST_ENV} must be a valid absolute URL.`);
  }
  if (url.username || url.password || url.search || url.hash) {
    fail(`${HOST_ENV} must contain only an origin and optional path prefix.`);
  }
  if (url.protocol !== "https:" && !(allowInsecureHttp && url.protocol === "http:")) {
    fail(`${HOST_ENV} must use HTTPS. Set ${ALLOW_HTTP_ENV}=1 only for a trusted local instance.`);
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url;
}

export function configFromEnv(env = process.env) {
  const primary = env[API_KEY_ENV]?.trim();
  const fallback = env[FALLBACK_API_KEY_ENV]?.trim();
  const apiKey = primary || fallback;
  const keyEnvName = primary ? API_KEY_ENV : FALLBACK_API_KEY_ENV;
  const projectId = env[PROJECT_ID_ENV]?.trim();
  if (!apiKey) {
    fail(`Missing ${API_KEY_ENV} (or ${FALLBACK_API_KEY_ENV}).`);
  }
  if (!apiKey.startsWith("phx_")) {
    fail(`${keyEnvName} must be a personal phx_ API key, not a public phc_ project token.`);
  }
  if (!projectId || !/^\d+$/.test(projectId)) {
    fail(`${PROJECT_ID_ENV} must be a numeric project ID.`);
  }
  const allowInsecureHttp = env[ALLOW_HTTP_ENV] === "1";
  const host = normalizeHost(env[HOST_ENV]?.trim() || DEFAULT_HOST, allowInsecureHttp);
  return { apiKey, projectId, host };
}

export function buildHogqlQueryBody(sql, { includeInternal = false } = {}) {
  const trimmed = typeof sql === "string" ? sql.trim() : "";
  if (!trimmed) {
    fail("HogQL query cannot be empty.");
  }
  if (!includeInternal && !HOGQL_FILTERS_PLACEHOLDER.test(trimmed)) {
    fail(
      "Refusing to run an unfiltered HogQL query. PostHog applies filters.filterTestAccounts only where {filters} appears in SQL — add `WHERE {filters}` (or `AND {filters}`) to exclude internal/test/app-review traffic, or pass --include-internal to opt out.",
    );
  }
  return {
    query: {
      kind: "HogQLQuery",
      query: trimmed,
      ...(includeInternal ? {} : { filters: { filterTestAccounts: true } }),
    },
  };
}

function redact(value, secrets) {
  let result = String(value);
  for (const secret of secrets) {
    if (secret) result = result.split(secret).join("[REDACTED]");
  }
  return result;
}

export async function runHogqlQuery({
  host,
  projectId,
  apiKey,
  sql,
  includeInternal = false,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  fetchImpl = fetch,
}) {
  const body = buildHogqlQueryBody(sql, { includeInternal });
  const basePath = host.pathname.replace(/\/+$/, "");
  const url = new URL(`${basePath}/api/projects/${encodeURIComponent(projectId)}/query/`, host.origin);
  const controller = new AbortController();
  const normalizedTimeout = Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : DEFAULT_REQUEST_TIMEOUT_MS;
  const clampedTimeout = Math.max(1, Math.min(MAX_REQUEST_TIMEOUT_MS, normalizedTimeout));
  const timer = setTimeout(() => controller.abort(), clampedTimeout);
  let response;
  let text;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    text = await response.text();
  } catch (error) {
    if (controller.signal.aborted) {
      fail(`PostHog query timed out after ${clampedTimeout}ms.`);
    }
    fail(`PostHog query failed: ${redact(error instanceof Error ? error.message : String(error), [apiKey])}`);
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    fail(`PostHog API ${response.status}: ${redact(text.slice(0, 500), [apiKey])}`);
  }
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    fail(`PostHog returned invalid JSON (${response.status}).`);
  }
}

function formatCell(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value).replace(/\r?\n/g, " ");
}

export function formatResultTable(payload) {
  const columns = Array.isArray(payload?.columns) ? payload.columns.map((col) => String(col)) : [];
  const results = Array.isArray(payload?.results) ? payload.results : [];
  if (columns.length === 0 && results.length === 0) return "(0 rows)\n";
  const rows = results.map((row) =>
    Array.isArray(row) ? row.map(formatCell) : [formatCell(row)],
  );
  let colCount = columns.length;
  for (const row of rows) {
    if (row.length > colCount) colCount = row.length;
  }
  const headers = Array.from({ length: colCount }, (_, index) => columns[index] ?? `col_${index + 1}`);
  const widths = headers.map((header) => header.length);
  for (const row of rows) {
    for (let index = 0; index < colCount; index += 1) {
      const len = (row[index] ?? "").length;
      if (len > widths[index]) widths[index] = len;
    }
  }
  const pad = (cells) => cells.map((cell, index) => (cell ?? "").padEnd(widths[index])).join("  ").trimEnd();
  const lines = [
    pad(headers),
    widths.map((width) => "-".repeat(width)).join("  "),
    ...rows.map(pad),
  ];
  if (rows.length === 0) lines.push("(0 rows)");
  return `${lines.join("\n")}\n`;
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    usage();
    return;
  }
  const sql = options.file ? fs.readFileSync(options.file, "utf8") : options.query;
  if (!sql || !sql.trim()) {
    fail("Provide a HogQL query as a positional argument or with --file <path>. Run with --help for usage.");
  }
  const config = configFromEnv(process.env);
  const result = await runHogqlQuery({
    ...config,
    sql,
    includeInternal: options.includeInternal,
    timeoutMs: options.timeoutMs,
  });
  if (options.format === "json") {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  process.stdout.write(formatResultTable(result));
}

function isDirectCliRun() {
  if (!process.argv[1]) return false;
  const canonical = (target) => {
    const resolved = path.resolve(target);
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  };
  const selfPath = canonical(fileURLToPath(import.meta.url));
  const invokedPath = canonical(process.argv[1]);
  return process.platform === "win32"
    ? selfPath.toLowerCase() === invokedPath.toLowerCase()
    : selfPath === invokedPath;
}

if (isDirectCliRun()) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
