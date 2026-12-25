import assert from "node:assert/strict";
import test from "node:test";

import {
  resolveDeployWebBase,
  selectLatestSuccessfulRun,
} from "./resolve-deploy-web-base.mjs";

const SHA_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SHA_C = "cccccccccccccccccccccccccccccccccccccccc";
const SHA_HEAD = "dddddddddddddddddddddddddddddddddddddddd";

function makeRun(overrides = {}) {
  return {
    id: 100,
    event: "push",
    status: "completed",
    conclusion: "success",
    head_branch: "main",
    head_sha: SHA_B,
    created_at: "2026-12-25T18:00:00Z",
    run_started_at: "2026-12-25T18:00:00Z",
    updated_at: "2026-12-25T18:05:00Z",
    ...overrides,
  };
}

function okFetch(runs) {
  return async () => ({
    ok: true,
    status: 200,
    json: async () => ({ workflow_runs: runs }),
  });
}

test("workflow_dispatch always deploys all surfaces without calling GitHub API", async () => {
  let called = false;
  const result = await resolveDeployWebBase({
    eventName: "workflow_dispatch",
    repository: "arul28/DAEX",
    runId: "200",
    headSha: SHA_HEAD,
    token: "tok",
    fetchImpl: async () => {
      called = true;
      throw new Error("should not call API");
    },
  });
  assert.equal(called, false);
  assert.deepEqual(result, {
    deployAll: true,
    sha: "",
    reason: "workflow_dispatch",
    runId: null,
  });
});

test("selects latest completed successful main run excluding current run, non-main branches, and failed/cancelled runs", () => {
  const selected = selectLatestSuccessfulRun(
    [
      makeRun({ id: 200, head_sha: SHA_HEAD, run_started_at: "2026-12-25T19:00:00Z" }), // current run -> excluded
      makeRun({ id: 199, conclusion: "cancelled", head_sha: SHA_C, run_started_at: "2026-12-25T18:55:00Z" }),
      makeRun({ id: 198, conclusion: "failure", head_sha: SHA_C, run_started_at: "2026-12-25T18:50:00Z" }),
      makeRun({ id: 197, head_branch: "feature/test", head_sha: SHA_C, run_started_at: "2026-12-25T18:45:00Z" }),
      makeRun({ id: 196, event: "pull_request", head_sha: SHA_C, run_started_at: "2026-12-25T18:40:00Z" }),
      makeRun({ id: 190, head_sha: SHA_A, run_started_at: "2026-12-25T18:10:00Z" }),
      // Re-run of older run id 185 started AFTER 190 -> reflects latest deployed state.
      makeRun({ id: 185, event: "workflow_dispatch", head_sha: SHA_B, run_started_at: "2026-12-25T18:30:00Z" }),
    ],
    { branch: "main", currentRunId: "200" },
  );
  assert.equal(selected?.id, 185);
  assert.equal(selected?.head_sha, SHA_B);
});

test("resolves verified ancestor SHA in lowercase for push runs and recognizes already-deployed HEAD", async () => {
  const upperSha = SHA_A.toUpperCase();
  const resolved = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "200",
    headSha: SHA_HEAD,
    token: "tok",
    fetchImpl: okFetch([makeRun({ id: 150, head_sha: upperSha })]),
    isAncestor: (base, head) => base === SHA_A && head === SHA_HEAD,
  });
  assert.deepEqual(resolved, {
    deployAll: false,
    sha: SHA_A,
    reason: "resolved",
    runId: 150,
  });

  // When a different prior run (e.g. workflow_dispatch) already deployed HEAD, diff is HEAD..HEAD (0 changes).
  const alreadyDeployed = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "201",
    headSha: SHA_HEAD,
    token: "tok",
    fetchImpl: okFetch([makeRun({ id: 200, event: "workflow_dispatch", head_sha: SHA_HEAD })]),
    isAncestor: (base, head) => base === SHA_HEAD && head === SHA_HEAD,
  });
  assert.deepEqual(alreadyDeployed, {
    deployAll: false,
    sha: SHA_HEAD,
    reason: "already_deployed",
    runId: 200,
  });
});

test("fails open (deployAll=true) when base is not an ancestor, API fails, or no prior success exists", async () => {
  // Non-ancestor (e.g. rewritten history) must deploy all, never fall back to an older run.
  const nonAncestor = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "200",
    headSha: SHA_HEAD,
    token: "tok",
    fetchImpl: okFetch([
      makeRun({ id: 190, head_sha: SHA_C, run_started_at: "2026-12-25T18:30:00Z" }),
      makeRun({ id: 180, head_sha: SHA_A, run_started_at: "2026-12-25T18:00:00Z" }),
    ]),
    isAncestor: (base) => base === SHA_A,
  });
  assert.deepEqual(nonAncestor, {
    deployAll: true,
    sha: "",
    reason: "base_not_ancestor",
    runId: 190,
  });

  // No prior successful runs.
  const noPrior = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "200",
    headSha: SHA_HEAD,
    token: "tok",
    fetchImpl: okFetch([]),
  });
  assert.equal(noPrior.deployAll, true);
  assert.equal(noPrior.reason, "no_prior_success");

  // Missing token.
  const missingToken = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "200",
    headSha: SHA_HEAD,
    token: "",
  });
  assert.equal(missingToken.deployAll, true);
  assert.equal(missingToken.reason, "missing_env");

  // Transient 503 retries once and succeeds; persistent 503 fails open.
  let attempts = 0;
  const recovered = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "200",
    headSha: SHA_HEAD,
    token: "tok",
    sleep: async () => {},
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ workflow_runs: [makeRun({ id: 170, head_sha: SHA_B })] }) };
    },
    isAncestor: () => true,
  });
  assert.equal(attempts, 2);
  assert.equal(recovered.deployAll, false);
  assert.equal(recovered.sha, SHA_B);

  const persistentFail = await resolveDeployWebBase({
    eventName: "push",
    repository: "arul28/DAEX",
    runId: "200",
    headSha: SHA_HEAD,
    token: "tok",
    sleep: async () => {},
    fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
  });
  assert.equal(persistentFail.deployAll, true);
  assert.equal(persistentFail.reason, "api_http_503");
});
