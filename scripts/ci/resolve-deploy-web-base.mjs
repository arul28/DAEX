#!/usr/bin/env node
/**
 * Resolves the git diff base commit for `.github/workflows/deploy-web.yml` so
 * GitHub Actions concurrency cancellations can never silently skip deploying
 * merged commits.
 *
 * With `concurrency: { group: deploy-web, cancel-in-progress: false }`, GitHub
 * keeps at most one running and one pending run: rapid merges cancel middle
 * queued runs, and `dorny/paths-filter`'s default push diff (`before..HEAD`)
 * only inspects the last push. Querying the latest completed `success` run on
 * `main` (excluding the current run) gives the true last-deployed commit, so
 * every intermediate cancelled or failed commit is included in the diff.
 *
 * Fail-open contract: whenever the base commit cannot be resolved or verified
 * as an ancestor of `HEAD`, outputs `deploy_all=true` and an empty `sha` so all
 * seven web surfaces deploy rather than risking a silent skip.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const SHA_RE = /^[0-9a-f]{40}$/i;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ALLOWED_EVENTS = new Set(["push", "workflow_dispatch"]);
const DEFAULT_WORKFLOW = "deploy-web.yml";
const DEFAULT_BRANCH = "main";
const DEFAULT_API_URL = "https://api.github.com";
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_RETRY_DELAY_MS = 2_000;

function runTimestampMs(run) {
  for (const field of ["run_started_at", "updated_at", "created_at"]) {
    const raw = run?.[field];
    if (typeof raw === "string" && raw) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return 0;
}

/**
 * Selects the most recently executed completed successful run on `branch`
 * (excluding `currentRunId`) from a GitHub Actions workflow runs list.
 */
export function selectLatestSuccessfulRun(runs, { branch = DEFAULT_BRANCH, currentRunId = "" } = {}) {
  if (!Array.isArray(runs)) return null;
  const selfId = String(currentRunId ?? "").trim();
  const candidates = runs.filter((run) => {
    if (!run || typeof run !== "object") return false;
    if (selfId && String(run.id ?? "") === selfId) return false;
    if (run.status !== "completed" || run.conclusion !== "success") return false;
    if (run.head_branch !== branch) return false;
    if (!ALLOWED_EVENTS.has(run.event)) return false;
    return typeof run.head_sha === "string" && SHA_RE.test(run.head_sha);
  });
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const timeDiff = runTimestampMs(b) - runTimestampMs(a);
    if (timeDiff !== 0) return timeDiff;
    return (Number(b.id) || 0) - (Number(a.id) || 0);
  });
  return candidates[0];
}

function defaultIsAncestor(baseSha, headSha) {
  try {
    execFileSync("git", ["cat-file", "-e", `${baseSha}^{commit}`], { stdio: "ignore" });
    execFileSync("git", ["merge-base", "--is-ancestor", baseSha, headSha], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function fetchWorkflowRunsWithRetry({
  url,
  token,
  fetchImpl,
  timeoutMs,
  retryDelayMs,
  sleep,
}) {
  let lastReason = "api_error";
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) {
        const body = await response.json();
        if (!body || !Array.isArray(body.workflow_runs)) {
          return { ok: false, reason: "api_invalid_payload" };
        }
        return { ok: true, runs: body.workflow_runs };
      }
      lastReason = `api_http_${response.status}`;
      const retryable = response.status >= 500 && response.status < 600;
      if (!retryable || attempt === 2) return { ok: false, reason: lastReason };
    } catch (error) {
      const name = error instanceof Error ? error.name : "Error";
      lastReason = name === "TimeoutError" || name === "AbortError" ? "api_timeout" : "api_network_error";
      if (attempt === 2) return { ok: false, reason: lastReason };
    }
    await sleep(retryDelayMs);
  }
  return { ok: false, reason: lastReason };
}

/**
 * Resolves `{ deployAll, sha, reason, runId }` for the current workflow run.
 * Never throws; any lookup or ancestry failure returns `deployAll: true`.
 */
export async function resolveDeployWebBase({
  eventName = "",
  repository = "",
  runId = "",
  headSha = "",
  token = "",
  workflow = DEFAULT_WORKFLOW,
  branch = DEFAULT_BRANCH,
  apiUrl = DEFAULT_API_URL,
  fetchImpl = globalThis.fetch,
  isAncestor = defaultIsAncestor,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (eventName === "workflow_dispatch") {
    return { deployAll: true, sha: "", reason: "workflow_dispatch", runId: null };
  }
  if (eventName !== "push") {
    return { deployAll: true, sha: "", reason: "non_push_event", runId: null };
  }
  const normalizedHead = String(headSha ?? "").trim().toLowerCase();
  const normalizedRepo = String(repository ?? "").trim();
  const normalizedToken = String(token ?? "").trim();
  if (!SHA_RE.test(normalizedHead) || !REPO_RE.test(normalizedRepo) || !normalizedToken) {
    return { deployAll: true, sha: "", reason: "missing_env", runId: null };
  }
  if (typeof fetchImpl !== "function") {
    return { deployAll: true, sha: "", reason: "missing_fetch", runId: null };
  }

  const baseApi = String(apiUrl || DEFAULT_API_URL).replace(/\/+$/, "");
  const query = new URLSearchParams({ branch, status: "success", per_page: "30" });
  const url = `${baseApi}/repos/${normalizedRepo}/actions/workflows/${encodeURIComponent(workflow)}/runs?${query}`;
  const fetched = await fetchWorkflowRunsWithRetry({
    url,
    token: normalizedToken,
    fetchImpl,
    timeoutMs,
    retryDelayMs,
    sleep,
  });
  if (!fetched.ok) {
    return { deployAll: true, sha: "", reason: fetched.reason, runId: null };
  }

  const latest = selectLatestSuccessfulRun(fetched.runs, { branch, currentRunId: runId });
  if (!latest) {
    return { deployAll: true, sha: "", reason: "no_prior_success", runId: null };
  }

  const baseSha = latest.head_sha.toLowerCase();
  let ancestor = false;
  try {
    ancestor = Boolean(isAncestor(baseSha, normalizedHead));
  } catch {
    ancestor = false;
  }
  if (!ancestor) {
    return { deployAll: true, sha: "", reason: "base_not_ancestor", runId: latest.id ?? null };
  }

  return {
    deployAll: false,
    sha: baseSha,
    reason: baseSha === normalizedHead ? "already_deployed" : "resolved",
    runId: latest.id ?? null,
  };
}

function writeOutputs(outputFile, result) {
  const lines = [
    `sha=${result.sha}`,
    `deploy_all=${result.deployAll ? "true" : "false"}`,
    `reason=${result.reason}`,
  ].join("\n") + "\n";
  if (outputFile) {
    fs.appendFileSync(outputFile, lines, "utf8");
  }
}

async function main() {
  let result;
  try {
    result = await resolveDeployWebBase({
      eventName: process.env.GITHUB_EVENT_NAME ?? "",
      repository: process.env.GITHUB_REPOSITORY ?? "",
      runId: process.env.GITHUB_RUN_ID ?? "",
      headSha: process.env.GITHUB_SHA ?? "",
      token: process.env.GITHUB_TOKEN ?? "",
      workflow: process.env.DEPLOY_WEB_WORKFLOW || DEFAULT_WORKFLOW,
      branch: process.env.DEPLOY_WEB_BRANCH || DEFAULT_BRANCH,
      apiUrl: process.env.GITHUB_API_URL || DEFAULT_API_URL,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(`::warning::Failed to resolve last deployed commit (${message}); falling back to deploying all web surfaces.`);
    result = { deployAll: true, sha: "", reason: "unexpected_error", runId: null };
  }

  writeOutputs(process.env.GITHUB_OUTPUT, result);

  if (result.deployAll) {
    if (result.reason === "workflow_dispatch") {
      console.log("workflow_dispatch: deploying all web surfaces.");
    } else {
      console.log(
        `::warning::Could not verify last deployed commit (reason=${result.reason}${result.runId ? `, run=${result.runId}` : ""}); failing safe by deploying all web surfaces.`,
      );
    }
    return;
  }
  console.log(
    `Diff base resolved from last successful deploy run ${result.runId ?? "unknown"}: ${result.sha} (reason=${result.reason}).`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
