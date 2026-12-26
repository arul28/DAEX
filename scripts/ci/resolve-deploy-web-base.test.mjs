import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  resolveDeployWebBase,
  selectLatestSuccessfulRun,
} from "./resolve-deploy-web-base.mjs";

const SCRIPT_PATH = fileURLToPath(new URL("./resolve-deploy-web-base.mjs", import.meta.url));
const SHA_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SHA_C = "cccccccccccccccccccccccccccccccccccccccc";
const SHA_HEAD = "dddddddddddddddddddddddddddddddddddddddd";
const LINEAR_ORDER = [SHA_A, SHA_B, SHA_C, SHA_HEAD];

function isLinearAncestor(ancestor, descendant) {
  const ai = LINEAR_ORDER.indexOf(ancestor);
  const di = LINEAR_ORDER.indexOf(descendant);
  return ai >= 0 && di >= 0 && ai <= di;
}

function makeRun(overrides = {}) {
  return {
    id: 100,
    event: "push",
    status: "completed",
    conclusion: "success",
    run_attempt: 1,
    head_branch: "main",
    head_sha: SHA_B,
    created_at: "2026-12-25T18:00:00Z",
    run_started_at: "2026-12-25T18:00:00Z",
    updated_at: "2026-12-25T18:05:00Z",
    ...overrides,
  };
}

function routedFetch(runs, jobsByRunId = {}, seenUrls = []) {
  return async (url) => {
    const parsed = String(url);
    seenUrls.push(parsed);
    const jobsMatch = /\/actions\/runs\/([^/]+)\/jobs\b/.exec(parsed);
    if (jobsMatch) {
      const entry = jobsByRunId[jobsMatch[1]] ?? { total_count: 0, jobs: [] };
      if (entry instanceof Error) throw entry;
      if (typeof entry.status === "number") return entry;
      return { ok: true, status: 200, json: async () => entry };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ workflow_runs: runs }),
    };
  };
}

test("workflow_dispatch deploys all on attempt 1 without API calls and guards attempt > 1 against rollbacks", async () => {
  let called = false;
  const fresh = await resolveDeployWebBase({
    eventName: "workflow_dispatch",
    repository: "arul28/DAEX",
    runId: "200",
    runAttempt: "1",
    headSha: SHA_HEAD,
    token: "tok",
    fetchImpl: async () => {
      called = true;
      throw new Error("should not call API");
    },
  });
  assert.equal(called, false);
  assert.deepEqual(fresh, {
    deployAll: true,
    sha: "",
    reason: "workflow_dispatch",
    runId: null,
  });

  // Re-running an old workflow_dispatch (attempt 2) aborts as superseded.
  const staleRerun = await resolveDeployWebBase({
    eventName: "workflow_dispatch",
    repository: "arul28/DAEX",
    runId: "150",
    runAttempt: "2",
    headSha: SHA_A,
    token: "tok",
    fetchImpl: routedFetch([makeRun({ id: 190, head_sha: SHA_HEAD })]),
    isAncestor: isLinearAncestor,
  });
  assert.deepEqual(staleRerun, {
    deployAll: false,
    sha: SHA_A,
    reason: "superseded",
    runId: 190,
  });

  // Re-running the latest workflow_dispatch at HEAD still deploys all surfaces.
  const currentRerun = await resolveDeployWebBase({
    eventName: "workflow_dispatch",
    repository: "arul28/DAEX",
    runId: "200",
    runAttempt: "2",
    headSha: SHA_HEAD,
    token: "tok",
    fetchImpl: routedFetch([makeRun({ id: 190, head_sha: SHA_C })]),
    isAncestor: isLinearAncestor,
  });
  assert.deepEqual(currentRerun, {
    deployAll: true,
    sha: "",
    reason: "workflow_dispatch",
    runId: null,
  });
});

test("selects latest completed successful main run excluding current run, non-main branches, and failed/cancelled runs", () => {
  const selected = selectLatestSuccessfulRun(
    [
      makeRun({ id: 200, head_sha: SHA_HEAD, run_started_at: "2026-12-25T19:00:00Z" }),
      makeRun({ id: 199, conclusion: "cancelled", head_sha: SHA_C, run_started_at: "2026-12-25T18:55:00Z" }),
      makeRun({ id: 198, conclusion: "failure", head_sha: SHA_C, run_started_at: "2026-12-25T18:50:00Z" }),
      makeRun({ id: 197, head_branch: "feature/test", head_sha: SHA_C, run_started_at: "2026-12-25T18:45:00Z" }),
      makeRun({ id: 196, event: "pull_request", head_sha: SHA_C, run_started_at: "2026-12-25T18:40:00Z" }),
      makeRun({ id: 190, head_sha: SHA_A, run_started_at: "2026-12-25T18:10:00Z" }),
      makeRun({ id: 185, event: "workflow_dispatch", head_sha: SHA_B, run_started_at: "2026-12-25T18:30:00Z" }),
    ],
    { branch: "main", currentRunId: "200" },
  );
  assert.equal(selected?.id, 185);
  assert.equal(selected?.head_sha, SHA_B);
});

test("resolves verified ancestor across queue-cancelled pushes (using filter=all) and recognizes already-deployed HEAD", async () => {
  const seenUrls = [];
  const resolved = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "200",
    headSha: SHA_HEAD,
    token: "tok",
    fetchImpl: routedFetch(
      [
        makeRun({ id: 195, conclusion: "cancelled", head_sha: SHA_C, run_started_at: "2026-12-25T18:20:00Z" }),
        makeRun({ id: 150, head_sha: SHA_A.toUpperCase(), run_started_at: "2026-12-25T18:00:00Z" }),
      ],
      { 195: { total_count: 0, jobs: [] } },
      seenUrls,
    ),
    isAncestor: isLinearAncestor,
    hasResolverInTree: () => true,
  });
  assert.deepEqual(resolved, {
    deployAll: false,
    sha: SHA_A,
    reason: "resolved",
    runId: 150,
  });
  assert.ok(seenUrls.some((u) => u.includes("/actions/runs/195/jobs?filter=all&per_page=1")));

  const alreadyDeployed = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "201",
    headSha: SHA_HEAD,
    token: "tok",
    fetchImpl: routedFetch([makeRun({ id: 200, event: "workflow_dispatch", head_sha: SHA_HEAD })]),
    isAncestor: isLinearAncestor,
    hasResolverInTree: () => false, // workflow_dispatch always deployed all surfaces
  });
  assert.deepEqual(alreadyDeployed, {
    deployAll: false,
    sha: SHA_HEAD,
    reason: "already_deployed",
    runId: 200,
  });
});

test("fails open on partial-failure revert, mid-run/bounded/uncheckable cancelled pushes, cancelled dispatch, rerun base, and pre-fix push base", async () => {
  const afterFailure = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "200",
    headSha: SHA_HEAD,
    token: "tok",
    fetchImpl: routedFetch([
      makeRun({ id: 190, conclusion: "failure", head_sha: SHA_C, run_started_at: "2026-12-25T18:20:00Z" }),
      makeRun({ id: 180, head_sha: SHA_A, run_started_at: "2026-12-25T18:00:00Z" }),
    ]),
    isAncestor: isLinearAncestor,
    hasResolverInTree: () => true,
  });
  assert.deepEqual(afterFailure, {
    deployAll: true,
    sha: "",
    reason: "prior_failed_run_since_base",
    runId: 190,
  });

  const midRunCancel = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "200",
    headSha: SHA_HEAD,
    token: "tok",
    fetchImpl: routedFetch(
      [
        makeRun({ id: 191, conclusion: "cancelled", head_sha: SHA_C, run_started_at: "2026-12-25T18:20:00Z" }),
        makeRun({ id: 180, head_sha: SHA_A, run_started_at: "2026-12-25T18:00:00Z" }),
      ],
      { 191: { total_count: 2, jobs: [{ name: "website" }] } },
    ),
    isAncestor: isLinearAncestor,
    hasResolverInTree: () => true,
  });
  assert.equal(midRunCancel.deployAll, true);
  assert.equal(midRunCancel.reason, "cancelled_running_push_since_base");

  // Uncheckable jobs endpoint and >15 consecutive cancelled pushes both fail open.
  const jobsCheckFailed = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "200",
    headSha: SHA_HEAD,
    token: "tok",
    fetchImpl: routedFetch(
      [
        makeRun({ id: 191, conclusion: "cancelled", head_sha: SHA_C, run_started_at: "2026-12-25T18:20:00Z" }),
        makeRun({ id: 180, head_sha: SHA_A, run_started_at: "2026-12-25T18:00:00Z" }),
      ],
      { 191: { ok: false, status: 403, json: async () => ({}) } },
    ),
    isAncestor: isLinearAncestor,
    hasResolverInTree: () => true,
  });
  assert.equal(jobsCheckFailed.deployAll, true);
  assert.equal(jobsCheckFailed.reason, "cancelled_run_jobs_check_failed");

  const manyCancelled = Array.from({ length: 16 }, (_, idx) =>
    makeRun({
      id: 300 + idx,
      conclusion: "cancelled",
      head_sha: SHA_C,
      run_started_at: `2026-12-25T18:${String(10 + idx).padStart(2, "0")}:00Z`,
    }),
  );
  const tooMany = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "400",
    headSha: SHA_HEAD,
    token: "tok",
    fetchImpl: routedFetch([...manyCancelled, makeRun({ id: 180, head_sha: SHA_A })]),
    isAncestor: isLinearAncestor,
    hasResolverInTree: () => true,
  });
  assert.equal(tooMany.deployAll, true);
  assert.equal(tooMany.reason, "too_many_cancelled_pushes");

  const cancelledDispatch = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "200",
    headSha: SHA_HEAD,
    token: "tok",
    fetchImpl: routedFetch([
      makeRun({ id: 192, event: "workflow_dispatch", conclusion: "cancelled", head_sha: SHA_C, run_started_at: "2026-12-25T18:20:00Z" }),
      makeRun({ id: 180, head_sha: SHA_A, run_started_at: "2026-12-25T18:00:00Z" }),
    ]),
    isAncestor: isLinearAncestor,
    hasResolverInTree: () => true,
  });
  assert.equal(cancelledDispatch.deployAll, true);
  assert.equal(cancelledDispatch.reason, "cancelled_dispatch_since_base");

  // "Re-run failed jobs" (run_attempt > 1) reconciles all surfaces on the next push.
  const rerunBase = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "200",
    headSha: SHA_HEAD,
    token: "tok",
    fetchImpl: routedFetch([
      makeRun({ id: 185, run_attempt: 2, head_sha: SHA_B, run_started_at: "2026-12-25T18:20:00Z" }),
      makeRun({ id: 180, run_attempt: 1, head_sha: SHA_C, run_started_at: "2026-12-25T18:00:00Z" }),
    ]),
    isAncestor: isLinearAncestor,
    hasResolverInTree: () => true,
  });
  assert.equal(rerunBase.deployAll, true);
  assert.equal(rerunBase.reason, "rerun_base");

  const preFixPush = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "200",
    headSha: SHA_HEAD,
    token: "tok",
    fetchImpl: routedFetch([makeRun({ id: 180, event: "push", head_sha: SHA_A })]),
    isAncestor: isLinearAncestor,
    hasResolverInTree: () => false,
  });
  assert.equal(preFixPush.deployAll, true);
  assert.equal(preFixPush.reason, "pre_fix_push_base");
});

test("blocks rollbacks across sequential reruns, rerun bases, and newer failed runs", async () => {
  // C live -> rerun A fails as superseded -> rerun B still sees C and is also superseded.
  const rerunA = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "110",
    runAttempt: "2",
    headSha: SHA_A,
    token: "tok",
    fetchImpl: routedFetch([makeRun({ id: 190, head_sha: SHA_C })]),
    isAncestor: isLinearAncestor,
    hasResolverInTree: () => true,
  });
  assert.deepEqual(rerunA, { deployAll: false, sha: SHA_A, reason: "superseded", runId: 190 });

  const rerunB = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "120",
    runAttempt: "2",
    headSha: SHA_B,
    token: "tok",
    fetchImpl: routedFetch([
      // Rerun A exited non-zero so GitHub recorded conclusion=failure (not success).
      makeRun({ id: 110, conclusion: "failure", run_attempt: 2, head_sha: SHA_A, run_started_at: "2026-12-25T18:30:00Z" }),
      makeRun({ id: 190, conclusion: "success", head_sha: SHA_C, run_started_at: "2026-12-25T18:00:00Z" }),
    ]),
    isAncestor: isLinearAncestor,
    hasResolverInTree: () => true,
  });
  assert.deepEqual(rerunB, { deployAll: false, sha: SHA_B, reason: "superseded", runId: 190 });

  // Rerunning B after a newer C failed partway must not overwrite C with B.
  const rerunBAfterFailedC = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "120",
    runAttempt: "2",
    headSha: SHA_B,
    token: "tok",
    fetchImpl: routedFetch([
      makeRun({ id: 195, conclusion: "failure", head_sha: SHA_C, run_started_at: "2026-12-25T18:20:00Z" }),
      makeRun({ id: 180, conclusion: "success", head_sha: SHA_A, run_started_at: "2026-12-25T18:00:00Z" }),
    ]),
    isAncestor: isLinearAncestor,
    hasResolverInTree: () => true,
  });
  assert.deepEqual(rerunBAfterFailedC, { deployAll: false, sha: SHA_B, reason: "superseded", runId: 195 });

  // Even if "Re-run failed jobs" made B (attempt 2) the newest success, rerunning B still sees C and aborts.
  const rerunBAgainstRerunBase = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "121",
    runAttempt: "2",
    headSha: SHA_B,
    token: "tok",
    fetchImpl: routedFetch([
      makeRun({ id: 120, run_attempt: 2, head_sha: SHA_B, run_started_at: "2026-12-25T18:20:00Z" }),
      makeRun({ id: 190, run_attempt: 1, head_sha: SHA_C, run_started_at: "2026-12-25T18:00:00Z" }),
    ]),
    isAncestor: isLinearAncestor,
    hasResolverInTree: () => true,
  });
  assert.deepEqual(rerunBAgainstRerunBase, { deployAll: false, sha: SHA_B, reason: "superseded", runId: 190 });
});

test("a cancelled newer run stops an older deploy when it may have deployed, and only then", async () => {
  const started = { total_count: 9, jobs: [{ id: 1, name: "website", conclusion: "success" }] };
  const inQueue = { total_count: 0, jobs: [] };
  const refused = { ok: false, status: 403, json: async () => ({}) };
  const base = makeRun({ id: 100, head_sha: SHA_A, run_started_at: "2026-12-25T18:00:00Z" });
  const cancelled = (overrides) =>
    makeRun({ id: 102, conclusion: "cancelled", head_sha: SHA_C, run_started_at: "2026-12-25T18:10:00Z", ...overrides });
  const resolve = (eventName, headSha, runs, jobs, runAttempt = "2") =>
    resolveDeployWebBase({
      eventName,
      repository: "arul28/DAEX",
      runId: "99",
      runAttempt,
      headSha,
      token: "tok",
      fetchImpl: routedFetch(runs, { 102: jobs }),
      isAncestor: isLinearAncestor,
      hasResolverInTree: () => true,
    });

  for (const event of ["push", "workflow_dispatch"]) {
    const newer = cancelled({ event });
    for (const jobs of [started, refused]) {
      const superseded = { deployAll: false, reason: "superseded", runId: 102 };
      assert.deepEqual(await resolve("push", SHA_B, [newer, base], jobs), { ...superseded, sha: SHA_B });
      assert.deepEqual(await resolve("workflow_dispatch", SHA_A, [newer, base], jobs), { ...superseded, sha: SHA_A });
      // No successful run in the list, and one of a commit that main no longer has.
      assert.deepEqual(await resolve("push", SHA_B, [newer], jobs), { ...superseded, sha: SHA_B });
      const foreign = makeRun({ id: 101, head_sha: "e".repeat(40) });
      assert.deepEqual(await resolve("push", SHA_B, [newer, foreign], jobs), { ...superseded, sha: SHA_B });
      // The newer run is older than the last success when only a rerun of B deployed since.
      const rerunOfB = makeRun({ id: 103, run_attempt: 2, head_sha: SHA_B, run_started_at: "2026-12-25T18:20:00Z" });
      assert.deepEqual(await resolve("push", SHA_B, [rerunOfB, newer, base], jobs), { ...superseded, sha: SHA_B });
    }
  }

  // A first attempt needs proof: a newer run was most likely still in the queue, and a failed read must not stop a deploy.
  for (const [event, reason] of [["push", "cancelled_run_jobs_check_failed"], ["workflow_dispatch", "cancelled_dispatch_since_base"]]) {
    const newer = cancelled({ event });
    assert.equal((await resolve("push", SHA_B, [newer, base], started, "1")).reason, "superseded");
    assert.deepEqual(await resolve("push", SHA_B, [newer, base], refused, "1"), { deployAll: true, sha: "", reason, runId: 102 });
  }

  // A rerun that cannot read the list of runs may be stale, so it stops too.
  for (const eventName of ["push", "workflow_dispatch"]) {
    const { deployAll, reason } = await resolveDeployWebBase({
      eventName, repository: "arul28/DAEX", runId: "99", runAttempt: "2", headSha: SHA_B, token: "tok", fetchImpl: async () => refused,
    });
    assert.deepEqual({ deployAll, reason }, { deployAll: false, reason: "unverified_rerun" });
  }

  // A run cancelled in the queue deployed nothing, so what it would have replaced still deploys.
  assert.deepEqual(await resolve("push", SHA_B, [cancelled(), base], inQueue), {
    deployAll: false, sha: SHA_A, reason: "resolved", runId: 100,
  });
  assert.deepEqual(await resolve("push", SHA_B, [cancelled({ event: "workflow_dispatch" }), base], inQueue, "1"), {
    deployAll: true, sha: "", reason: "cancelled_dispatch_since_base", runId: 102,
  });
  assert.equal((await resolve("workflow_dispatch", SHA_A, [cancelled(), base], inQueue)).reason, "workflow_dispatch");
  // A partial deploy of the same commit or of an older one is no reason to stop.
  for (const head_sha of [SHA_B, SHA_C]) {
    assert.deepEqual(await resolve("push", SHA_C, [cancelled({ head_sha }), base], started), {
      deployAll: true, sha: "", reason: "cancelled_running_push_since_base", runId: 102,
    });
  }
});

test("fails open across ancestry failures, HTTP 4xx/5xx, timeouts, network throws, and malformed payloads", async () => {
  const diverged = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "200",
    headSha: SHA_HEAD,
    token: "tok",
    fetchImpl: routedFetch([
      makeRun({ id: 190, head_sha: SHA_C, run_started_at: "2026-12-25T18:30:00Z" }),
      makeRun({ id: 180, head_sha: SHA_A, run_started_at: "2026-12-25T18:00:00Z" }),
    ]),
    isAncestor: (base) => base === SHA_A,
    hasResolverInTree: () => true,
  });
  assert.deepEqual(diverged, { deployAll: true, sha: "", reason: "base_not_ancestor", runId: 190 });

  const throwingAncestor = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "200",
    headSha: SHA_HEAD,
    token: "tok",
    fetchImpl: routedFetch([makeRun({ id: 190, head_sha: SHA_A })]),
    isAncestor: () => { throw new Error("git missing"); },
  });
  assert.equal(throwingAncestor.deployAll, true);
  assert.equal(throwingAncestor.reason, "base_not_ancestor");

  let sleeps = 0;
  let calls = 0;
  const forbidden = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "200",
    headSha: SHA_HEAD,
    token: "tok",
    sleep: async () => { sleeps += 1; },
    fetchImpl: async () => { calls += 1; return { ok: false, status: 403, json: async () => ({}) }; },
  });
  assert.equal(calls, 1);
  assert.equal(sleeps, 0);
  assert.equal(forbidden.deployAll, true);
  assert.equal(forbidden.reason, "api_http_403");

  let retryCalls = 0;
  const recovered = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "200",
    headSha: SHA_HEAD,
    token: "tok",
    sleep: async () => {},
    fetchImpl: async () => {
      retryCalls += 1;
      if (retryCalls === 1) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ workflow_runs: [makeRun({ id: 170, head_sha: SHA_B })] }) };
    },
    isAncestor: () => true,
    hasResolverInTree: () => true,
  });
  assert.equal(retryCalls, 2);
  assert.equal(recovered.deployAll, false);
  assert.equal(recovered.sha, SHA_B);

  const timedOut = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "200",
    headSha: SHA_HEAD,
    token: "tok",
    sleep: async () => {},
    fetchImpl: async () => { throw Object.assign(new Error("timed out"), { name: "TimeoutError" }); },
  });
  assert.equal(timedOut.deployAll, true);
  assert.equal(timedOut.reason, "api_timeout");

  const networkErr = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "200",
    headSha: SHA_HEAD,
    token: "tok",
    sleep: async () => {},
    fetchImpl: async () => { throw new TypeError("fetch failed"); },
  });
  assert.equal(networkErr.deployAll, true);
  assert.equal(networkErr.reason, "api_network_error");

  let badJsonCalls = 0;
  const badJson = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "200",
    headSha: SHA_HEAD,
    token: "tok",
    fetchImpl: async () => {
      badJsonCalls += 1;
      return { ok: true, status: 200, json: async () => { throw new SyntaxError("bad json"); } };
    },
  });
  assert.equal(badJsonCalls, 1);
  assert.equal(badJson.deployAll, true);
  assert.equal(badJson.reason, "api_invalid_payload");

  const missingArray = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "200",
    headSha: SHA_HEAD,
    token: "tok",
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  });
  assert.equal(missingArray.deployAll, true);
  assert.equal(missingArray.reason, "api_invalid_payload");
});

test("CLI entrypoint writes GITHUB_OUTPUT via symlink and exits non-zero on superseded reruns", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-web-base-cli-"));
  const repoDir = path.join(dir, "repo");
  fs.mkdirSync(repoDir);
  const git = (args) => execFileSync("git", args, {
    cwd: repoDir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
  git(["init", "-q"]);
  git(["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-q", "-m", "first"]);
  const parentSha = git(["rev-parse", "HEAD"]);
  git(["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-q", "-m", "second"]);
  const headSha = git(["rev-parse", "HEAD"]);

  const outputPath = path.join(dir, "github_output");
  // Windows makes a link to a folder (a junction) without administrator rights, but not one to a file.
  fs.symlinkSync(path.dirname(SCRIPT_PATH), path.join(dir, "linked"), "junction");
  const symlinkPath = path.join(dir, "linked", path.basename(SCRIPT_PATH));

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
    res.end(JSON.stringify({ workflow_runs: [makeRun({ id: 999, head_sha: headSha })] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    execFileSync(process.execPath, [symlinkPath], {
      cwd: repoDir,
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: "workflow_dispatch",
        // Not the attempt of the CI run this test is in: a rerun would read as a stale deploy.
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_OUTPUT: outputPath,
      },
      stdio: "pipe",
    });
    assert.equal(
      fs.readFileSync(outputPath, "utf8"),
      "sha=\ndeploy_all=true\nreason=workflow_dispatch\n",
    );

    const supersededOut = path.join(dir, "superseded_output");
    const rerun = (args) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [symlinkPath, ...args], {
        cwd: repoDir,
        env: {
          ...process.env,
          GITHUB_EVENT_NAME: "push",
          GITHUB_REPOSITORY: "arul28/DAEX",
          GITHUB_RUN_ID: "500",
          GITHUB_RUN_ATTEMPT: "2",
          GITHUB_SHA: parentSha,
          GITHUB_TOKEN: "tok",
          GITHUB_API_URL: `http://127.0.0.1:${port}`,
          GITHUB_OUTPUT: supersededOut,
        },
        stdio: "ignore",
      });
      child.on("error", reject);
      child.on("exit", (code) => resolve(code));
    });
    // Each deploy job of a rerun runs `--check`, which must not add outputs to the job.
    assert.equal(await rerun(["--check"]), 1);
    assert.equal(fs.existsSync(supersededOut), false);
    assert.equal(await rerun([]), 1);
    assert.equal(
      fs.readFileSync(supersededOut, "utf8"),
      `sha=${parentSha}\ndeploy_all=false\nreason=superseded\n`,
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
