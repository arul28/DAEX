#!/usr/bin/env node
// The release gate for a beta: may it become stable?
//
//   node scripts/release-tools/beta-gate.mjs v1.2.127-beta.4 [--json]
//
// Read-only. Asks Sentry (org ade-app, projects ade-desktop and ade-brain)
// three questions about the build `ade@<version>` since it was published:
//
//   1. Was Sentry receiving errors the whole time for ade-desktop and
//      ade-brain? A project over its error quota drops errors ("rate_limited");
//      then "no errors" means nothing, so the gate fails. (Scoped strictly to
//      ade-desktop and ade-brain so quota drops on ade-web or ade-ios do not
//      falsely fail desktop betas.)
//   2. Did the build run? At least one Sentry Log from it. Builds from
//      1.2.128 on send `app.started` and `brain.started` once per launch;
//      older builds count by any log line.
//   3. Did it bring new or carried-over errors? No unresolved issue occurring
//      in this beta that is absent from the current stable baseline (catches
//      both brand-new issues and regressions first seen in an earlier beta of
//      the same cycle that are still unresolved in this beta), and no
//      error-level log line whose event name the current stable build does
//      not also log. (`window.console` is renderer console noise, never
//      counted.)
//
// Two populations run a beta: machines that installed the full v<version>
// shell, and machines where the signed v<version> JS layers run on an older,
// compatible shell. Both report Sentry release `ade@<version>` (a layer
// process reports its effective version), so every check above covers both;
// the "ran" note splits the launches by the `layerApplied` log attribute
// (`app.started`, main.ts).
//
// Exit 0: PASS. Exit 1: FAIL (the reasons are printed). Exit 2: the gate
// could not run (no token, Sentry unreachable, unknown version): never read
// that as a pass.
//
// The token is SENTRY_AUTH_TOKEN from the environment, else the ADE secret
// SENTRY_AUTH_TOKEN (`ade secrets get`). It needs org:read, project:read and
// event:read.
import { execFileSync } from "node:child_process";
import { isDirectExecution } from "../beta/beta-lib.mjs";

export const ORG = "ade-app";
export const API = "https://us.sentry.io/api/0";
export const PROJECTS = ["ade-desktop", "ade-brain"];
export const NOISE_EVENTS = new Set(["window.console"]);
export const MAX_PAGES = 20;
const STABLE_ISSUE_LOOKBACK_MS = 30 * 24 * 3_600_000;
const STABLE_LOG_LOOKBACK_MS = 14 * 24 * 3_600_000;

export class BetaGateUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = "BetaGateUnavailableError";
  }
}

/**
 * Parses Sentry's RFC 5988 `Link` header and returns the next cursor when
 * `rel="next"` is present with `results="true"`.
 */
export function parseNextCursor(linkHeader) {
  if (!linkHeader || typeof linkHeader !== "string") return null;
  for (const part of linkHeader.split(",")) {
    const trimmed = part.trim();
    if (!/;\s*rel="next"/i.test(trimmed)) continue;
    if (!/;\s*results="true"/i.test(trimmed)) return null;
    const cursorAttr = /;\s*cursor="([^"]+)"/i.exec(trimmed);
    if (cursorAttr?.[1]) return cursorAttr[1];
    const urlMatch = /^<([^>]+)>/.exec(trimmed);
    if (urlMatch?.[1]) {
      try {
        const cursor = new URL(urlMatch[1]).searchParams.get("cursor");
        if (cursor) return cursor;
      } catch {
        // fall through
      }
    }
    return null;
  }
  return null;
}

function issueKey(issue) {
  if (issue?.id != null && String(issue.id).length > 0) return `id:${issue.id}`;
  if (issue?.shortId) return `short:${issue.shortId}`;
  return "";
}

function formatIssue(issue) {
  const firstVersion = typeof issue?.firstRelease === "string"
    ? issue.firstRelease
    : issue?.firstRelease?.version;
  const firstNote = firstVersion ? `, first seen ${firstVersion}` : "";
  return `${issue.shortId} ${issue.title} (${issue.count} events${firstNote})`;
}

function aggregateMessageCounts(rows) {
  const byMessage = new Map();
  for (const row of rows) {
    const message = row?.message;
    if (!message || NOISE_EVENTS.has(message)) continue;
    byMessage.set(message, (byMessage.get(message) ?? 0) + Number(row["count()"] ?? 0));
  }
  return [...byMessage.entries()].map(([message, count]) => ({ message, count }));
}

/**
 * Evaluates the Sentry beta gate for a single beta tag.
 * Pure with respect to I/O via injected `fetchImpl`, `since`, `stable`, `now`.
 */
export async function evaluateBetaGate({
  tag,
  token,
  since,
  stable = "",
  now = Date.now(),
  apiBase = API,
  org = ORG,
  projects = PROJECTS,
  maxPages = MAX_PAGES,
  fetchImpl = fetch,
}) {
  if (!token) {
    throw new BetaGateUnavailableError("no Sentry token (set SENTRY_AUTH_TOKEN or the ADE secret SENTRY_AUTH_TOKEN)");
  }
  if (!since) {
    throw new BetaGateUnavailableError(`no published release timestamp for ${tag}`);
  }
  const version = tag.replace(/^v/, "");
  const normalizedTag = `v${version}`;
  const release = `ade@${version}`;
  const endIso = new Date(now).toISOString();
  const period = { start: since, end: endIso };

  async function getPage(apiPath, params = {}) {
    const url = new URL(`${apiBase}${apiPath}`);
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null) continue;
      for (const item of [value].flat()) url.searchParams.append(key, String(item));
    }
    let response;
    try {
      response = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` } });
    } catch (error) {
      throw new BetaGateUnavailableError(
        `Sentry is unreachable (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    if (!response.ok) {
      throw new BetaGateUnavailableError(`Sentry answered ${response.status} for ${apiPath}`);
    }
    const body = await response.json();
    const linkHeader = typeof response.headers?.get === "function" ? response.headers.get("link") : null;
    return { body, nextCursor: parseNextCursor(linkHeader) };
  }

  async function get(apiPath, params = {}) {
    const { body } = await getPage(apiPath, params);
    return body;
  }

  async function getPaginated(apiPath, params, extractItems = (body) => body) {
    const items = [];
    const seenCursors = new Set();
    let cursor = null;
    for (let page = 0; page < maxPages; page += 1) {
      const pageParams = cursor ? { ...params, cursor } : params;
      const { body, nextCursor } = await getPage(apiPath, pageParams);
      const pageItems = extractItems(body);
      if (!Array.isArray(pageItems)) {
        throw new BetaGateUnavailableError(`Sentry returned unexpected response shape for ${apiPath}`);
      }
      items.push(...pageItems);
      if (!nextCursor || pageItems.length === 0 || seenCursors.has(nextCursor)) {
        return { items, truncated: false };
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    return { items, truncated: true };
  }

  async function projectIds() {
    const allProjects = await get(`/organizations/${org}/projects/`, {});
    const ids = {};
    for (const project of allProjects) {
      if (projects.includes(project.slug)) ids[project.slug] = String(project.id);
    }
    const missing = projects.filter((slug) => !ids[slug]);
    if (missing.length > 0) {
      throw new BetaGateUnavailableError(`Sentry has no project ${missing.join(", ")}`);
    }
    return ids;
  }

  /** Errors Sentry dropped for quota on desktop/brain projects since the beta was published. */
  async function droppedErrors(ids) {
    const targetIds = projects.map((slug) => ids[slug]);
    const allowedIdSet = new Set(targetIds);
    const stats = await get(`/organizations/${org}/stats_v2/`, {
      field: "sum(quantity)",
      groupBy: ["outcome", "reason", "project"],
      category: "error",
      outcome: "rate_limited",
      project: targetIds,
      interval: "1h",
      ...period,
    });
    let dropped = 0;
    const reasons = new Set();
    for (const group of stats.groups ?? []) {
      const groupProject = group.by?.project;
      if (groupProject !== undefined && groupProject !== null && !allowedIdSet.has(String(groupProject))) {
        continue;
      }
      const total = group.totals?.["sum(quantity)"] ?? 0;
      if (total > 0) {
        dropped += total;
        reasons.add(group.by?.reason ?? "unknown");
      }
    }
    return { dropped, reasons: [...reasons] };
  }

  async function logs(ids, query, fields, extra = {}) {
    const targetIds = projects.map((slug) => ids[slug]);
    const { items, truncated } = await getPaginated(
      `/organizations/${org}/events/`,
      {
        dataset: "ourlogs",
        field: fields,
        project: targetIds,
        query,
        per_page: 100,
        ...period,
        ...extra,
      },
      (body) => body?.data ?? [],
    );
    return { rows: items, truncated };
  }

  /** Splits launches into full-shell and layer-applied; a failed split only drops the note. */
  async function launchPopulations(launchCount) {
    try {
      const { rows } = await logs(ids, `release:${release} message:[app.started,brain.started] layerApplied:true`, ["count()"]);
      const layered = Math.min(launchCount, rows.reduce((sum, row) => sum + Number(row["count()"] ?? 0), 0));
      return { layered, note: ` (${launchCount - layered} full-shell, ${layered} layer-applied)` };
    } catch {
      return { layered: null, note: "" };
    }
  }

  async function projectIssues(projectId, query, windowPeriod) {
    const { items, truncated } = await getPaginated(
      `/organizations/${org}/issues/`,
      {
        project: projectId,
        query,
        ...windowPeriod,
        limit: 100,
      },
      (body) => body,
    );
    return { issues: items, truncated };
  }

  const ids = await projectIds();
  const failures = [];
  const notes = [];

  const { dropped, reasons } = await droppedErrors(ids);
  if (dropped > 0) {
    failures.push(
      `Sentry dropped ${dropped} errors for ${projects.join(", ")} since ${normalizedTag} was published (${reasons.join(", ")}), so its error count can't be trusted`,
    );
  }

  const { rows: ran } = await logs(ids, `release:${release}`, ["project", "os.name", "count()"]);
  const { rows: launches } = await logs(ids, `release:${release} message:[app.started,brain.started]`, ["message", "os.name", "count()"]);
  const logLines = ran.reduce((sum, row) => sum + Number(row["count()"] ?? 0), 0);
  const launchCount = launches.reduce((sum, row) => sum + Number(row["count()"] ?? 0), 0);
  const systems = [...new Set([...ran, ...launches].map((row) => row["os.name"]).filter(Boolean))];
  const populations = await launchPopulations(launchCount);
  if (logLines === 0) failures.push(`no machine has run ${normalizedTag} yet (no Sentry logs from it)`);
  else notes.push(`ran: ${launchCount} launch${launchCount === 1 ? "" : "es"} logged, ${logLines} log lines, on ${systems.join(", ") || "unknown systems"}${populations.note}`);

  const regressionIssues = [];
  const knownStableIssues = [];
  const stableIssueWindow = { start: new Date(now - STABLE_ISSUE_LOOKBACK_MS).toISOString(), end: endIso };

  for (const slug of projects) {
    const { issues: betaIssues, truncated: betaIssuesTruncated } = await projectIssues(
      ids[slug],
      `release:${release} is:unresolved`,
      period,
    );
    if (betaIssuesTruncated) {
      throw new BetaGateUnavailableError(
        `Sentry issue query for ${slug} in ${normalizedTag} exceeded ${maxPages}-page cap; refusing incomplete check`,
      );
    }
    if (betaIssues.length === 0) continue;

    const stableIssueKeys = new Set();
    if (stable) {
      const { issues: stableIssues, truncated: stableIssuesTruncated } = await projectIssues(
        ids[slug],
        `release:ade@${stable} is:unresolved`,
        stableIssueWindow,
      );
      if (stableIssuesTruncated) {
        throw new BetaGateUnavailableError(
          `Sentry stable baseline issue query for ${slug} (v${stable}) exceeded ${maxPages}-page cap; refusing incomplete check`,
        );
      }
      for (const issue of stableIssues) {
        const key = issueKey(issue);
        if (key) stableIssueKeys.add(key);
      }
    }

    for (const issue of betaIssues) {
      const key = issueKey(issue);
      const isKnownInStable = Boolean(key && stableIssueKeys.has(key));
      if (isKnownInStable) knownStableIssues.push(formatIssue(issue));
      else regressionIssues.push(formatIssue(issue));
    }
  }

  if (regressionIssues.length > 0) {
    failures.push(
      `${regressionIssues.length} unresolved Sentry issue(s) occurring in ${normalizedTag} (not in ${stable ? `v${stable}` : "stable"}):\n    ${regressionIssues.join("\n    ")}`,
    );
  }
  if (knownStableIssues.length > 0) {
    notes.push(`unresolved issues ${stable ? `v${stable}` : "stable"} also has (not counted): ${knownStableIssues.join(", ")}`);
  }

  const { rows: rawErrorLines, truncated: betaErrorsTruncated } = await logs(
    ids,
    `release:${release} severity:[error,fatal]`,
    ["message", "count()"],
  );
  if (betaErrorsTruncated) {
    throw new BetaGateUnavailableError(
      `Sentry error log query for ${normalizedTag} exceeded ${maxPages}-page cap; refusing incomplete check`,
    );
  }
  const errorLines = aggregateMessageCounts(rawErrorLines);

  const stableErrorEvents = new Set();
  if (stable && errorLines.length > 0) {
    const fortnight = { start: new Date(now - STABLE_LOG_LOOKBACK_MS).toISOString(), end: endIso };
    const { rows: stableRows, truncated: stableErrorsTruncated } = await logs(
      ids,
      `release:ade@${stable} severity:[error,fatal]`,
      ["message", "count()"],
      fortnight,
    );
    if (stableErrorsTruncated) {
      throw new BetaGateUnavailableError(
        `Sentry error log baseline query for v${stable} exceeded ${maxPages}-page cap; refusing incomplete check`,
      );
    }
    for (const row of stableRows) {
      if (row?.message) stableErrorEvents.add(row.message);
    }
  }
  const newErrorLines = errorLines.filter((row) => !stableErrorEvents.has(row.message));
  const knownErrorLines = errorLines.filter((row) => stableErrorEvents.has(row.message));
  if (newErrorLines.length > 0) {
    failures.push(
      `error log lines that ${stable ? `v${stable}` : "stable"} does not have:\n    ${newErrorLines.map((row) => `${row.message} ×${row.count}`).join("\n    ")}`,
    );
  }
  if (knownErrorLines.length > 0) {
    notes.push(`errors stable also has (not counted): ${knownErrorLines.map((row) => `${row.message} ×${row.count}`).join(", ")}`);
  }

  const result = failures.length === 0 ? "pass" : "fail";
  return { tag: normalizedTag, result, since, failures, notes };
}

function readToken() {
  const fromEnv = process.env.SENTRY_AUTH_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  try {
    const bin = process.platform === "win32" ? "ade.cmd" : "ade";
    return execFileSync(bin, ["secrets", "get", "SENTRY_AUTH_TOKEN", "--text"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      shell: process.platform === "win32",
    }).trim();
  } catch {
    return "";
  }
}

function publishedAt(tag, repo) {
  try {
    return execFileSync("gh", ["release", "view", tag, "--repo", repo, "--json", "publishedAt", "--jq", ".publishedAt"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
  } catch {
    return "";
  }
}

function latestStableRelease(repo) {
  return execFileSync("gh", ["release", "view", "--repo", repo, "--json", "tagName", "--jq", ".tagName"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trim().replace(/^v/, "");
}

async function runCli() {
  const repo = process.env.GH_REPO || "arul28/DAEX";
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const tagArg = args.find((arg) => !arg.startsWith("--"));
  if (!tagArg) {
    console.error("usage: beta-gate.mjs <vX.Y.Z-beta.N> [--json]");
    process.exit(2);
  }
  const version = tagArg.replace(/^v/, "");
  const tag = `v${version}`;

  const cannotRun = (message) => {
    if (asJson) console.log(JSON.stringify({ tag, result: "unavailable", reason: message }));
    else console.error(`beta-gate: cannot check ${tag}: ${message}`);
    process.exit(2);
  };

  const token = readToken();
  if (!token) cannotRun("no Sentry token (set SENTRY_AUTH_TOKEN or the ADE secret SENTRY_AUTH_TOKEN)");
  const since = publishedAt(tag, repo);
  if (!since) cannotRun(`no published release ${tag} on ${repo}`);
  let stable = "";
  try {
    stable = latestStableRelease(repo);
  } catch (error) {
    cannotRun(
      `could not read latest stable release on ${repo} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!stable) cannotRun(`latest stable release on ${repo} has an empty tag name`);

  try {
    const outcome = await evaluateBetaGate({ tag, token, since, stable });
    if (asJson) {
      console.log(JSON.stringify(outcome, null, 2));
    } else {
      console.log(`${outcome.tag}: ${outcome.result.toUpperCase()} (published ${outcome.since})`);
      for (const note of outcome.notes) console.log(`  ${note}`);
      for (const failure of outcome.failures) console.log(`  FAIL: ${failure}`);
    }
    process.exit(outcome.result === "pass" ? 0 : 1);
  } catch (error) {
    // Anything unexpected (a reply that is not JSON, a changed response shape)
    // means the gate did not run: exit 2, never the 1 that reads as a real FAIL.
    const message = error instanceof BetaGateUnavailableError
      ? error.message
      : `unexpected error (${error instanceof Error ? error.message : String(error)})`;
    cannotRun(message);
  }
}

if (isDirectExecution(import.meta.url)) {
  await runCli();
}
