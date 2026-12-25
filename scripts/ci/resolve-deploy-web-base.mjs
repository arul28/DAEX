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
 * - If `HEAD` is strictly older than the commit of any completed run on `main`
 *   that may have deployed, returns `reason: "superseded"` and exits non-zero so
 *   re-running an old push or `workflow_dispatch` neither rolls production back
 *   nor records a green run that would poison the next diff base. A cancelled
 *   run counts when it started a job; a rerun also stops when GitHub does not
 *   say whether it did.
 * - A newer failed/timed-out run, a cancelled `workflow_dispatch`, a rerun
 *   baseline (`run_attempt > 1`), or a push run cancelled after starting jobs
 *   (`filter=all`, `total_count > 0`) fails open to `deploy_all=true` so
 *   partial deploys, reverts, "Re-run failed jobs", and manual reconciles are
 *   never silently dropped.
 * - A pre-fix `push` baseline (whose commit tree does not yet include this
 *   resolver) fails open once so the first run after cutover reconciles any
 *   surfaces skipped under the old per-push diff.
 * - A rerun (attempt > 1) that cannot read the deploy history stops with
 *   `reason: "unverified_rerun"`, because it may be stale. A new manual run
 *   deploys everything without that history.
 *
 * `--check` only stops a stale rerun and writes no outputs. Every deploy job
 * runs it (`.github/actions/stop-stale-deploy`), because "Re-run failed jobs"
 * reuses the outputs of the first attempt.
 *
 * Fail-open contract: unless one of the two stops above applies, a base commit
 * that cannot be resolved or verified as an ancestor of `HEAD` outputs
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
const MAX_CANCELLED_RUN_JOB_CHECKS = 15;
const STOP_REASONS = new Set(["superseded", "unverified_rerun"]);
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

/** The answer when the deploy history is unreadable: a first attempt deploys everything, a rerun may be stale and stops. */
function withoutHistory(attempt, headSha, cause) {
  return attempt > 1
    ? { deployAll: false, sha: headSha, reason: "unverified_rerun", runId: null, cause }
    : { deployAll: true, sha: "", reason: cause, runId: null };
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
    return withoutHistory(attempt, normalizedHead, "missing_env");
  }
  if (typeof fetchImpl !== "function") {
    return withoutHistory(attempt, normalizedHead, "missing_fetch");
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
    return withoutHistory(attempt, normalizedHead, fetched.reason);
  }
  if (!fetched.body || !Array.isArray(fetched.body.workflow_runs)) {
    return withoutHistory(attempt, normalizedHead, "api_invalid_payload");
  }

  const sorted = filterAndSortCompletedRuns(fetched.body.workflow_runs, { branch, currentRunId: runId });

  // A run cancelled in the queue has no jobs in any attempt (`filter=all`); one
  // cancelled later may have deployed some surfaces.
  const cancelledJobs = new Map();
  const readCancelledJobs = async (run) => {
    if (cancelledJobs.has(run.id)) return cancelledJobs.get(run.id);
    if (cancelledJobs.size >= MAX_CANCELLED_RUN_JOB_CHECKS) return "over_limit";
    const { ok, body } = await fetchJsonWithRetry({
      url: `${baseApi}/repos/${normalizedRepo}/actions/runs/${encodeURIComponent(String(run.id))}/jobs?filter=all&per_page=1`,
      token: normalizedToken,
      fetchImpl,
      timeoutMs,
      retryDelayMs,
      sleep,
    });
    let jobs = "unknown";
    if (ok && typeof body?.total_count === "number") {
      jobs = body.total_count > 0 || (Array.isArray(body.jobs) && body.jobs.length > 0) ? "started" : "none";
    }
    cancelledJobs.set(run.id, jobs);
    return jobs;
  };

  const newerCommits = new Map([[normalizedHead, false]]);
  const hasNewerCommit = (run) => {
    const sha = run.head_sha.toLowerCase();
    if (!newerCommits.has(sha)) newerCommits.set(sha, safeBool(() => isAncestor(normalizedHead, sha)));
    return newerCommits.get(sha);
  };
  const superseded = (run) => ({ deployAll: false, sha: normalizedHead, reason: "superseded", runId: run.id ?? null });
  /** The answer when one of `runs` may have deployed a strict descendant of `HEAD`, else null. */
  const supersededBy = async (runs) => {
    const executed = runs.find((run) => run.conclusion !== "cancelled" && hasNewerCommit(run));
    if (executed) return superseded(executed);
    // One deploy runs at a time, so what a first attempt sees cancelled behind it
    // was still in the queue. The loop over `newerRuns` below looks for proof of
    // the opposite.
    if (attempt <= 1) return null;
    for (const run of runs) {
      if (run.conclusion === "cancelled" && hasNewerCommit(run) && (await readCancelledJobs(run)) !== "none") return superseded(run);
    }
    return null;
  };

  // Rerunning an older `workflow_dispatch` (attempt > 1) must not roll
  // production back if a newer commit has already been deployed on main.
  if (isDispatch) {
    return (await supersededBy(sorted))
      ?? { deployAll: true, sha: "", reason: "workflow_dispatch", runId: null };
  }

  const latestSuccessIndex = sorted.findIndex((run) => run.conclusion === "success");
  if (latestSuccessIndex < 0) {
    return (await supersededBy(sorted))
      ?? { deployAll: true, sha: "", reason: "no_recent_success", runId: null };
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
    return (await supersededBy(sorted))
      ?? { deployAll: true, sha: "", reason: "base_not_ancestor", runId: latestSuccess.id ?? null };
  }

  // On the common fast path (attempt 1 push, attempt 1 base, no newer runs),
  // `baseIsAncestor` is already proven and no extra git checks are needed.
  // Runs older than the base matter only when re-running or after a rerun base.
  const stop = await supersededBy(attempt > 1 || baseRunAttempt > 1 ? sorted : newerRuns);
  if (stop) return stop;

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
  // - A cancelled run that did start on a newer commit supersedes `HEAD`.
  const failOpen = (reason, run) => ({ deployAll: true, sha: "", reason, runId: run.id ?? null });
  for (const newer of newerRuns) {
    if (newer.conclusion !== "cancelled") return failOpen("prior_failed_run_since_base", newer);
    const jobs = await readCancelledJobs(newer);
    if (jobs === "started" && hasNewerCommit(newer)) return superseded(newer);
    if (newer.event === "workflow_dispatch") return failOpen("cancelled_dispatch_since_base", newer);
    if (jobs === "over_limit") return failOpen("too_many_cancelled_pushes", newer);
    if (jobs === "unknown") return failOpen("cancelled_run_jobs_check_failed", newer);
    if (jobs === "started") return failOpen("cancelled_running_push_since_base", newer);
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
  const checkOnly = process.argv.includes("--check");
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
    console.log(`::warning::Failed to resolve last deployed commit (${message}).`);
    result = withoutHistory(parseRunAttempt(process.env.GITHUB_RUN_ATTEMPT), process.env.GITHUB_SHA ?? "", "unexpected_error");
  }

  if (!checkOnly) writeOutputs(process.env.GITHUB_OUTPUT, result);

  if (STOP_REASONS.has(result.reason)) {
    // Exit non-zero so downstream deploy jobs skip AND this stale rerun ends
    // with conclusion=failure instead of becoming the next diff base.
    console.log(result.reason === "superseded"
      ? `::error::Commit ${result.sha} is superseded by newer run ${result.runId ?? "unknown"}; aborting rollback deploy.`
      : `::error::GitHub did not give the deploy history (${result.cause}), so this rerun could undo a newer deploy. Try again later, or start a new manual run on main.`);
    process.exitCode = 1;
    return;
  }
  if (checkOnly) {
    console.log("No newer commit was deployed. This rerun may continue.");
    return;
  }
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
