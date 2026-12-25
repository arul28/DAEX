/**
 * Resolves the git diff base commit for `.github/workflows/deploy-web.yml` so
 * GitHub Actions concurrency cancellations can never silently skip deploying
 * merged commits.
 *
 * With `concurrency: { group: deploy-web, cancel-in-progress: false }`, GitHub
 * keeps at most one running and one pending run: rapid merges cancel middle
 * queued runs, and `dorny/paths-filter`'s default push diff (`before..HEAD`)
 * only inspects the last push. Querying completed runs on `main` (excluding
 * the current run) finds the true last-deployed commit and checks every newer
 * completed run since then:
 * - If `HEAD` is strictly older than any completed non-cancelled run on `main`,
 *   returns `reason: "superseded"` and exits non-zero so re-running an old push
 *   or `workflow_dispatch` neither rolls production back nor records a green
 *   run that would poison the next diff base.
 * - A newer failed/timed-out run, a cancelled `workflow_dispatch`, a rerun
 *   baseline (`run_attempt > 1`), or a push run cancelled after starting jobs
 *   (`filter=all`, `total_count > 0`) fails open to `deploy_all=true` so
 *   partial deploys, reverts, "Re-run failed jobs", and manual reconciles are
 *   never silently dropped.
 * - A pre-fix `push` baseline (whose commit tree does not yet include this
 *   resolver) fails open once so the first run after cutover reconciles any
 *   surfaces skipped under the old per-push diff.
 *
 * Fail-open contract: whenever the base commit cannot be resolved or verified
 * as an ancestor of `HEAD` (and `HEAD` is not superseded), outputs
 * `deploy_all=true` and an empty `sha` so all seven web surfaces deploy rather
 * than risking a silent skip.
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
const MAX_CANCELLED_PUSH_JOB_CHECKS = 15;
const RESOLVER_REPO_PATH = "scripts/ci/resolve-deploy-web-base.mjs";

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
 * Filters and sorts completed `deploy-web.yml` runs on `branch` newest-first
 * by execution start time (excluding `currentRunId`).
 */
export function filterAndSortCompletedRuns(runs, { branch = DEFAULT_BRANCH, currentRunId = "" } = {}) {
  if (!Array.isArray(runs)) return [];
  const selfId = String(currentRunId ?? "").trim();
  const candidates = runs.filter((run) => {
    if (!run || typeof run !== "object") return false;
    if (selfId && String(run.id ?? "") === selfId) return false;
    if (run.status !== "completed") return false;
    if (run.head_branch !== branch) return false;
    if (!ALLOWED_EVENTS.has(run.event)) return false;
    return typeof run.head_sha === "string" && SHA_RE.test(run.head_sha);
  });
  candidates.sort((a, b) => {
    const timeDiff = runTimestampMs(b) - runTimestampMs(a);
    if (timeDiff !== 0) return timeDiff;
    return (Number(b.id) || 0) - (Number(a.id) || 0);
  });
  return candidates;
}

/**
 * Selects the most recently executed completed successful run on `branch`
 * (excluding `currentRunId`) from a GitHub Actions workflow runs list.
 */
export function selectLatestSuccessfulRun(runs, options = {}) {
  return filterAndSortCompletedRuns(runs, options).find((run) => run.conclusion === "success") ?? null;
}

function defaultIsAncestor(ancestorSha, descendantSha) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestorSha, descendantSha], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Pure tree check (blobless-clone safe): true if `sha` already contains this resolver. */
function defaultHasResolverInTree(sha) {
  try {
    const out = execFileSync("git", ["ls-tree", "-r", "--name-only", sha, "--", RESOLVER_REPO_PATH], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

function safeBool(fn) {
  try {
    return Boolean(fn());
  } catch {
    return false;
  }
}

function parseRunAttempt(raw) {
  const parsed = Number.parseInt(String(raw ?? "1"), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

/**
 * Returns the first completed non-cancelled run whose `head_sha` is a strict
 * descendant of `normalizedHead` (meaning `HEAD` has already been superseded
 * on `main` and deploying it would roll production backwards).
 */
function findSupersedingRun(runs, normalizedHead, isAncestor, skipShas = new Set()) {
  const checkedShas = new Set([normalizedHead, ...skipShas]);
  for (const run of runs) {
    if (run.conclusion === "cancelled") continue;
    const sha = run.head_sha.toLowerCase();
    if (checkedShas.has(sha)) continue;
    checkedShas.add(sha);
    if (safeBool(() => isAncestor(normalizedHead, sha))) {
      return run;
    }
  }
  return null;
}

async function fetchJsonWithRetry({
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
      const signal = typeof AbortSignal?.timeout === "function"
        ? AbortSignal.timeout(timeoutMs)
        : undefined;
      const response = await fetchImpl(url, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
        },
        ...(signal ? { signal } : {}),
      });
      if (response.ok) {
        try {
          const body = await response.json();
          return { ok: true, body };
        } catch {
          return { ok: false, reason: "api_invalid_payload" };
        }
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
 * Never throws; any lookup or ambiguity failure returns `deployAll: true`
 * (except when `HEAD` is strictly older than an already-run commit on `main`).
 */
export async function resolveDeployWebBase({
  eventName = "",
  repository = "",
  runId = "",
  runAttempt = "1",
  headSha = "",
  token = "",
  workflow = DEFAULT_WORKFLOW,
  branch = DEFAULT_BRANCH,
  apiUrl = DEFAULT_API_URL,
  fetchImpl = globalThis.fetch,
  isAncestor = defaultIsAncestor,
  hasResolverInTree = defaultHasResolverInTree,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const attempt = parseRunAttempt(runAttempt);
  const isDispatch = eventName === "workflow_dispatch";
  // A fresh manual dispatch always reconciles all seven surfaces with zero
  // GitHub API dependency so emergency full reconciles never fail on API blips.
  if (isDispatch && attempt <= 1) {
    return { deployAll: true, sha: "", reason: "workflow_dispatch", runId: null };
  }
  if (!isDispatch && eventName !== "push") {
    return { deployAll: true, sha: "", reason: "non_push_event", runId: null };
  }
  const normalizedHead = String(headSha ?? "").trim().toLowerCase();
  const normalizedRepo = String(repository ?? "").trim();
  const normalizedToken = String(token ?? "").trim();
  if (!SHA_RE.test(normalizedHead) || !REPO_RE.test(normalizedRepo) || !normalizedToken) {
    return { deployAll: true, sha: "", reason: isDispatch ? "workflow_dispatch" : "missing_env", runId: null };
  }
  if (typeof fetchImpl !== "function") {
    return { deployAll: true, sha: "", reason: isDispatch ? "workflow_dispatch" : "missing_fetch", runId: null };
  }

  const baseApi = String(apiUrl || DEFAULT_API_URL).replace(/\/+$/, "");
  const query = new URLSearchParams({ branch, status: "completed", per_page: "100" });
  const runsUrl = `${baseApi}/repos/${normalizedRepo}/actions/workflows/${encodeURIComponent(workflow)}/runs?${query}`;
  const fetched = await fetchJsonWithRetry({
    url: runsUrl,
    token: normalizedToken,
    fetchImpl,
    timeoutMs,
    retryDelayMs,
    sleep,
  });
  if (!fetched.ok) {
    return { deployAll: true, sha: "", reason: isDispatch ? "workflow_dispatch" : fetched.reason, runId: null };
  }
  if (!fetched.body || !Array.isArray(fetched.body.workflow_runs)) {
    return { deployAll: true, sha: "", reason: isDispatch ? "workflow_dispatch" : "api_invalid_payload", runId: null };
  }

  const sorted = filterAndSortCompletedRuns(fetched.body.workflow_runs, { branch, currentRunId: runId });

  // Rerunning an older `workflow_dispatch` (attempt > 1) must not roll
  // production back if a newer non-cancelled run has already executed on main.
  if (isDispatch) {
    const superseding = findSupersedingRun(sorted, normalizedHead, isAncestor);
    if (superseding) {
      return {
        deployAll: false,
        sha: normalizedHead,
        reason: "superseded",
        runId: superseding.id ?? null,
      };
    }
    return { deployAll: true, sha: "", reason: "workflow_dispatch", runId: null };
  }

  const latestSuccessIndex = sorted.findIndex((run) => run.conclusion === "success");
  if (latestSuccessIndex < 0) {
    const superseding = findSupersedingRun(sorted, normalizedHead, isAncestor);
    if (superseding) {
      return {
        deployAll: false,
        sha: normalizedHead,
        reason: "superseded",
        runId: superseding.id ?? null,
      };
    }
    return { deployAll: true, sha: "", reason: "no_recent_success", runId: null };
  }

  const latestSuccess = sorted[latestSuccessIndex];
  const baseSha = latestSuccess.head_sha.toLowerCase();
  const baseRunAttempt = parseRunAttempt(latestSuccess.run_attempt);
  const newerRuns = sorted.slice(0, latestSuccessIndex);

  // Check commit ancestry before anything else so re-running an older commit
  // never rolls production backwards to stale code — even when a newer run
  // failed partway or a prior "Re-run failed jobs" recorded an older base.
  const baseIsAncestor = safeBool(() => isAncestor(baseSha, normalizedHead));
  if (!baseIsAncestor) {
    if (baseSha !== normalizedHead && safeBool(() => isAncestor(normalizedHead, baseSha))) {
      return {
        deployAll: false,
        sha: normalizedHead,
        reason: "superseded",
        runId: latestSuccess.id ?? null,
      };
    }
    const superseding = findSupersedingRun(sorted, normalizedHead, isAncestor, new Set([baseSha]));
    if (superseding) {
      return {
        deployAll: false,
        sha: normalizedHead,
        reason: "superseded",
        runId: superseding.id ?? null,
      };
    }
    return { deployAll: true, sha: "", reason: "base_not_ancestor", runId: latestSuccess.id ?? null };
  }

  // On the common fast path (attempt 1 push, attempt 1 base, no newer runs),
  // `baseIsAncestor` is already proven and no extra git checks are needed.
  // When re-running, after a rerun base, or when newer non-cancelled runs
  // exist, verify HEAD is not strictly older than any completed non-cancelled run.
  const hasNewerNonCancelled = newerRuns.some((run) => run.conclusion !== "cancelled");
  if (attempt > 1 || baseRunAttempt > 1 || hasNewerNonCancelled) {
    const scope = attempt > 1 || baseRunAttempt > 1 ? sorted : newerRuns;
    const superseding = findSupersedingRun(scope, normalizedHead, isAncestor, new Set([baseSha]));
    if (superseding) {
      return {
        deployAll: false,
        sha: normalizedHead,
        reason: "superseded",
        runId: superseding.id ?? null,
      };
    }
  }

  // "Re-run failed jobs" on an older failed run skips `changes` (reusing old
  // outputs) and records `run_attempt > 1` on success. Fail open once so the
  // next push reconciles all seven surfaces to HEAD.
  if (baseRunAttempt > 1) {
    return { deployAll: true, sha: "", reason: "rerun_base", runId: latestSuccess.id ?? null };
  }

  // A `push` run that succeeded before this resolver existed used single-push
  // `before..HEAD` diffing and may have missed earlier cancelled commits. Fail
  // open once to establish a complete baseline; a prior `workflow_dispatch`
  // already deployed all seven surfaces.
  if (latestSuccess.event === "push" && !safeBool(() => hasResolverInTree(baseSha))) {
    return { deployAll: true, sha: "", reason: "pre_fix_push_base", runId: latestSuccess.id ?? null };
  }

  // Inspect every completed run executed after `latestSuccess`:
  // - Any non-cancelled failure/timeout may have deployed some surfaces before
  //   failing, which would hide a subsequent revert under `base..HEAD`.
  // - A cancelled `workflow_dispatch` means a requested full reconcile was
  //   superseded by a push and must not be silently dropped.
  // - A cancelled `push` is safe to skip ONLY when it never started jobs across
  //   any attempt (`filter=all`, `total_count === 0`).
  let checkedCancelledPushes = 0;
  for (const newer of newerRuns) {
    if (newer.conclusion !== "cancelled") {
      return {
        deployAll: true,
        sha: "",
        reason: "prior_failed_run_since_base",
        runId: newer.id ?? null,
      };
    }
    if (newer.event === "workflow_dispatch") {
      return {
        deployAll: true,
        sha: "",
        reason: "cancelled_dispatch_since_base",
        runId: newer.id ?? null,
      };
    }
    checkedCancelledPushes += 1;
    if (checkedCancelledPushes > MAX_CANCELLED_PUSH_JOB_CHECKS) {
      return {
        deployAll: true,
        sha: "",
        reason: "too_many_cancelled_pushes",
        runId: newer.id ?? null,
      };
    }
    const jobsUrl = `${baseApi}/repos/${normalizedRepo}/actions/runs/${encodeURIComponent(String(newer.id))}/jobs?filter=all&per_page=1`;
    const jobsResult = await fetchJsonWithRetry({
      url: jobsUrl,
      token: normalizedToken,
      fetchImpl,
      timeoutMs,
      retryDelayMs,
      sleep,
    });
    if (!jobsResult.ok || !jobsResult.body || typeof jobsResult.body.total_count !== "number") {
      return {
        deployAll: true,
        sha: "",
        reason: "cancelled_run_jobs_check_failed",
        runId: newer.id ?? null,
      };
    }
    if (jobsResult.body.total_count > 0 || (Array.isArray(jobsResult.body.jobs) && jobsResult.body.jobs.length > 0)) {
      return {
        deployAll: true,
        sha: "",
        reason: "cancelled_running_push_since_base",
        runId: newer.id ?? null,
      };
    }
  }

  return {
    deployAll: false,
    sha: baseSha,
    reason: baseSha === normalizedHead ? "already_deployed" : "resolved",
    runId: latestSuccess.id ?? null,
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
      runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? "1",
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
        `::warning::Deploying all web surfaces (reason=${result.reason}${result.runId ? `, run=${result.runId}` : ""}).`,
      );
    }
    return;
  }
  if (result.reason === "superseded") {
    // Exit non-zero so downstream deploy jobs skip AND this stale rerun ends
    // with conclusion=failure instead of becoming the next diff base.
    console.log(
      `::error::Commit ${result.sha} is superseded by newer run ${result.runId ?? "unknown"}; aborting rollback deploy.`,
    );
    process.exitCode = 1;
    return;
  }
  console.log(
    `Diff base resolved from last successful deploy run ${result.runId ?? "unknown"}: ${result.sha} (reason=${result.reason}).`,
  );
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
})();

if (isDirectRun) {
  await main();
}
