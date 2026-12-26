import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openFreshKvDb } from "../../../test/freshKvDb";
import { createChatEventWaitRegistry, type ChatEventWaitRegistry } from "./chatEventWaitRegistry";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const input = { sessionId: "chat", event: "github.pr_merged", numbers: [3608, 3610], targetBranch: "main" };
const repo = "example/project";
const merge = (number: number) => ({ event: input.event, repo, number, at: new Date().toISOString(), targetBranch: "main" });

describe("one-shot chat event delivery", () => {
  let dir: string;
  let db: Awaited<ReturnType<typeof openFreshKvDb>>;
  let registry: ChatEventWaitRegistry;
  const deliver = vi.fn(async () => "delivered" as "deferred" | "delivered" | "pending");
  function start() {
    registry = createChatEventWaitRegistry({ db, projectId: "project", logger, changed() {}, deliver });
    registry.start(null);
  }

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-waits-"));
    db = await openFreshKvDb(path.join(dir, "project.db"), logger);
    vi.useFakeTimers();
    deliver.mockClear();
    start();
  });
  afterEach(() => {
    registry?.dispose();
    vi.useRealTimers();
    db?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("shares arm reads and survives idle time, replay, restart and a busy owner without polling or re-waking", async () => {
    const readPr = vi.fn(async () => ({ merged: false, closed: false }));
    const arms = await Promise.all(Array.from({ length: 20 }, () => registry.arm(input, { repo, readPr })));
    expect(new Set(arms.map(w => w.id)).size).toBe(1);
    registry.signal({ ...merge(3608), repo: "elsewhere/project" });
    registry.signal({ ...merge(3608), targetBranch: "release" });
    registry.signal({ ...merge(3608), event: "github.pr_closed" });
    registry.signal(merge(9999));
    expect(registry.list()[0].matched).toEqual([]);
    registry.signal(merge(3610));
    registry.signal(merge(3610));
    registry.dispose();
    start();
    await vi.advanceTimersByTimeAsync(86_400_000);
    expect(readPr).toHaveBeenCalledTimes(2);
    expect(deliver).not.toHaveBeenCalled();
    expect(registry.filters()).toMatchObject([{ repo, numbers: [3608], targetBranch: "main" }]);
    deliver.mockResolvedValueOnce("deferred");
    registry.signal(merge(3608));
    await vi.advanceTimersByTimeAsync(0);
    expect(registry.list()[0].status).toBe("ready");
    registry.signal(merge(3608));
    registry.onTurnFinished(input.sessionId);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(registry.list()).toEqual([]);
    expect(registry.list({ includeHistory: true })[0].status).toBe("delivered");
    await expect(registry.arm({ ...input, prompt: "repeat" }, { repo, readPr })).rejects.toThrow();
    expect(readPr).toHaveBeenCalledTimes(2);
  });

  it.each(["during dispatch", "during login"])("keeps recovery across a deferred handoff after a crash %s", async (stage) => {
    await registry.arm({ ...input, numbers: [3608] }, { repo });
    deliver.mockImplementationOnce(async () => {
      if (stage === "during login") return "pending";
      registry.dispose(); // Exit before the original owner can commit delivery.
      return "delivered";
    });
    registry.signal(merge(3608));
    await vi.advanceTimersByTimeAsync(0);
    if (stage === "during login") {
      expect(registry.list()[0]?.status).toBe("delivering");
      registry.dispose(); // Exit before the transcript receipt.
    }
    start();
    deliver.mockResolvedValueOnce("deferred");
    await vi.advanceTimersByTimeAsync(240_000);
    expect(deliver).toHaveBeenNthCalledWith(3, expect.objectContaining({ sessionId: input.sessionId }), true);
    expect(registry.list()).toEqual([]);
  });

  it("keeps a Linear match during setup and checks the event deadline across a restart", async () => {
    const event = "linear.comment_created";
    const at = new Date().toISOString();
    registry.bindLinear({
      prepare: async () => {},
      activate: () => {},
      resolveIssue: async () => {
        registry.signal({ event, at, issue: "different" });
        registry.signal({ event, at, issue: "resolved" });
        return "resolved";
      },
    });
    const armed = await registry.arm({ sessionId: "chat", event, issue: "ENG-123" }, {});
    expect(armed.status).toBe("ready");
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledTimes(1);
    const wait = await registry.arm({ sessionId: "chat", event, timeoutSeconds: 10 }, {});
    registry.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    start();
    const brief = await registry.arm({ sessionId: "another", event, timeoutSeconds: 1 }, {});
    await vi.advanceTimersByTimeAsync(1_000);
    expect(registry.list({ sessionId: brief.sessionId })).toEqual([]);
    expect(registry.signal({ event, at: wait.expiresAt })).toBe(false);
    expect(registry.signal({ event, at })).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it.each([10_001, 60_000])("keeps both pages of a pre-deadline merge after a %i ms freeze", async (freezeMs) => {
    const wait = await registry.arm({ ...input, timeoutSeconds: 10 }, { repo });
    const first = merge(3608);
    const second = merge(3610);
    // The relay beats both the frozen timeout and the host wake notification.
    vi.setSystemTime(Date.now() + freezeMs);
    expect(registry.signal(first)).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(registry.list()[0]?.matched).toEqual([3608]);
    registry.rearmAfterFreeze();
    expect(registry.signal({ ...second, at: wait.expiresAt })).toBe(false);
    expect(registry.signal(second)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("counts a merge racing the initial state read only once", async () => {
    const wait = await registry.arm(input, { repo, readPr: async number => {
      registry.signal(merge(3608));
      return { merged: number === 3610, closed: true, targetBranch: "main" };
    } });
    expect(wait.matched).toEqual([3608, 3610]);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("repairs only waits that predate the retained history of a numeric cursor", async () => {
    registry.dispose();
    const recoverPr = vi.fn(async () => ({ closed: true, merged: true, targetBranch: "main" }));
    registry = createChatEventWaitRegistry({ db, projectId: "project", logger, changed() {}, deliver, recoverPr });
    registry.start(null);
    await registry.arm({ ...input, numbers: [1] }, { repo });
    await vi.advanceTimersByTimeAsync(2 * 86_400_000);
    await registry.arm({ ...input, numbers: [2] }, { repo });
    await registry.reconcile(repo, "seq:9", Date.now() - 86_400_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(recoverPr.mock.calls).toEqual([[repo, 1]]);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(registry.filters()).toMatchObject([{ numbers: [2] }]);
  });

  it("repairs a cursor gap without dropping a matched closure while its chat is busy", async () => {
    registry.dispose();
    const recoverPr = vi.fn(async () => ({ closed: true, merged: false, targetBranch: "main" }));
    registry = createChatEventWaitRegistry({ db, projectId: "project", logger, changed() {}, deliver, recoverPr });
    registry.start(null);
    const close = { ...input, numbers: [1], event: "github.pr_closed", timeoutSeconds: 1 };
    await registry.arm(close, { repo });
    deliver.mockResolvedValueOnce("deferred");
    recoverPr.mockRejectedValueOnce(new Error("GitHub unavailable"));
    await expect(registry.reconcile(repo)).rejects.toThrow("GitHub unavailable");
    await registry.reconcile(repo);
    await vi.advanceTimersByTimeAsync(65_000);
    expect(registry.list({ includeHistory: true })[0].status).toBe("delivered");
    await expect(registry.arm(close, { repo, readPr: recoverPr })).rejects.toThrow();
    expect(recoverPr).toHaveBeenCalledTimes(2);
  });

  it("repairs other candidates before retrying only missing PRs on a relay gap", async () => {
    registry.dispose();
    const recoverPr = vi.fn(async (_repo: string, number: number) => {
      if (number === 1) throw new Error("offline");
      return { closed: number === 2, merged: number === 2, targetBranch: "main" };
    });
    registry = createChatEventWaitRegistry({ db, projectId: "project", logger, changed() {}, deliver, recoverPr });
    registry.start(null);
    await registry.arm({ ...input, match: "any", numbers: [1, 2] }, { repo });
    await registry.arm({ ...input, numbers: [1, 3] }, { repo });
    await expect(registry.reconcile(repo)).rejects.toThrow("offline");
    await expect(registry.reconcile(repo)).rejects.toThrow("offline");
    await registry.reconcile(repo);
    await vi.advanceTimersByTimeAsync(0);
    expect(recoverPr).toHaveBeenCalledTimes(5);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(registry.list()).toHaveLength(0);
  });

  it("isolates private callbacks, removes expired endpoints and refuses cancellation by another chat", async () => {
    const retireEndpoint = vi.fn(async () => true);
    registry.start({ createEndpoint: async () => ({
      hookId: "hook", url: "https://example.test/private", route: null, localUrl: null, ownedHere: true,
      setupError: null, createdAt: null, rotatedAt: null, lastDeliveryAt: null,
    }), retireEndpoint });
    const wait = await registry.arm({ sessionId: "owner", event: "webhook", timeoutSeconds: 10 }, {});
    expect(wait.webhookUrl).toBeTruthy();
    expect(JSON.stringify(registry.list())).not.toContain("/private");
    expect(() => registry.cancel({ id: wait.id, sessionId: "another" })).toThrow();
    expect(registry.signal({ event: "webhook", at: wait.createdAt, hookId: "other" })).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(retireEndpoint.mock.calls).toEqual([["hook"]]);
    expect(registry.list()).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("matches github.workflow_run_completed by runId/workflow/branch/sha, blocks fork/skipped/duplicate attempts, and reconciles gaps", async () => {
    const fullSha = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
    const bigRunId = "51820141613";
    // Validation contracts: requires >=1 selector and forbids PR numbers.
    await expect(registry.arm({ sessionId: "chat", event: "github.workflow_run_completed" }, { repo })).rejects.toThrow(/requires at least one/i);
    await expect(registry.arm({ sessionId: "chat", event: "github.workflow_run_completed", numbers: [12] }, { repo })).rejects.toThrow(/--run-id/i);

    // 404 on explicit runId fails fast; transient 503 keeps the healthy relay wait armed.
    await expect(registry.arm(
      { sessionId: "chat", event: "github.workflow_run_completed", runId: bigRunId },
      { repo, readWorkflowRuns: async () => { throw Object.assign(new Error("Not Found"), { status: 404 }); } },
    )).rejects.toThrow(/not found/i);

    const transientWait = await registry.arm(
      { sessionId: "chat", event: "github.workflow_run_completed", runId: bigRunId },
      { repo, readWorkflowRuns: async () => { throw Object.assign(new Error("Service Unavailable"), { status: 503 }); } },
    );
    expect(transientWait.status).toBe("waiting");
    expect(registry.filters()).toEqual([expect.objectContaining({ type: "github.workflow_run_completed", runId: bigRunId })]);

    // Wrong runId does not match; matching runId (even skipped when explicitly targeted) wakes once.
    const nowIso = new Date().toISOString();
    expect(registry.signal({
      event: "github.workflow_run_completed", at: nowIso, repo, headRepo: repo,
      runId: "99999999999", runAttempt: 1, workflowName: "CI", workflowPath: ".github/workflows/ci.yml",
      branch: "main", sha: fullSha, conclusion: "success",
    })).toBe(false);
    expect(registry.signal({
      event: "github.workflow_run_completed", at: nowIso, repo, headRepo: repo,
      runId: bigRunId, runAttempt: 1, workflowName: "CI", workflowPath: ".github/workflows/ci.yml",
      branch: "main", sha: fullSha, conclusion: "skipped", htmlUrl: "https://github.com/example/project/actions/runs/51820141613",
    })).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledTimes(1);

    // Re-arming the exact same already-delivered (runId, attempt 1) fails fast, whereas a rerun (attempt 2) wakes cleanly.
    await expect(registry.arm(
      { sessionId: "chat", event: "github.workflow_run_completed", runId: bigRunId },
      {
        repo,
        readWorkflowRuns: async () => [{
          runId: bigRunId, runAttempt: 1, status: "completed", conclusion: "skipped",
          workflowName: "CI", workflowPath: ".github/workflows/ci.yml", branch: "main", sha: fullSha,
          repo, headRepo: repo, updatedAt: nowIso,
        }],
      },
    )).rejects.toThrow(/already woke this chat/i);

    const rerunWait = await registry.arm(
      { sessionId: "chat", event: "github.workflow_run_completed", runId: bigRunId },
      {
        repo,
        readWorkflowRuns: async () => [{
          runId: bigRunId, runAttempt: 2, status: "in_progress", conclusion: null,
          workflowName: "CI", workflowPath: ".github/workflows/ci.yml", branch: "main", sha: fullSha,
          repo, headRepo: repo, updatedAt: nowIso,
        }],
      },
    );
    expect(rerunWait.status).toBe("waiting");
    // Stale relay duplicate of attempt 1 is rejected; attempt 2 wakes.
    expect(registry.signal({
      event: "github.workflow_run_completed", at: nowIso, repo, headRepo: repo,
      runId: bigRunId, runAttempt: 1, workflowName: "CI", conclusion: "skipped",
    })).toBe(false);
    expect(registry.signal({
      event: "github.workflow_run_completed", at: nowIso, repo, headRepo: repo,
      runId: bigRunId, runAttempt: 2, workflowName: "CI", conclusion: "success",
    })).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledTimes(2);

    // Short SHA resolves to full 40-char SHA; workflow selector matches Windows paths & @ref; blocks fork/skipped/wrong-case branch.
    const wfWait = await registry.arm(
      { sessionId: "chat", event: "github.workflow_run_completed", workflow: ".github\\workflows\\ci.yml", branch: "main", sha: "A1B2C3D" },
      { repo, resolveCommitSha: async () => fullSha },
    );
    expect(wfWait.sha).toBe(fullSha);
    expect(registry.signal({
      event: "github.workflow_run_completed", at: nowIso, repo, headRepo: "fork/project",
      runId: "51820141614", runAttempt: 1, workflowName: "CI", workflowPath: ".github/workflows/ci.yml@refs/heads/main",
      branch: "main", sha: fullSha, conclusion: "success",
    })).toBe(false);
    expect(registry.signal({
      event: "github.workflow_run_completed", at: nowIso, repo, headRepo: repo,
      runId: "51820141615", runAttempt: 1, workflowName: "CI", workflowPath: ".github/workflows/ci.yml",
      branch: "Main", sha: fullSha, conclusion: "success",
    })).toBe(false);
    expect(registry.signal({
      event: "github.workflow_run_completed", at: nowIso, repo, headRepo: repo,
      runId: "51820141616", runAttempt: 1, workflowName: "CI", workflowPath: ".github/workflows/ci.yml",
      branch: "main", sha: fullSha, conclusion: "skipped",
    })).toBe(false);
    expect(registry.signal({
      event: "github.workflow_run_completed", at: nowIso, repo, headRepo: repo,
      runId: "51820141617", runAttempt: 1, workflowName: "CI", workflowPath: ".github/workflows/ci.yml@refs/heads/main",
      branch: "main", sha: fullSha, conclusion: "failure",
    })).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledTimes(3);

    // Relay gap reconciliation recovers missed completed workflow runs within deadline.
    registry.dispose();
    const recoverWorkflowRuns = vi.fn(async () => [{
      runId: "51820141699", runAttempt: 1, status: "completed", conclusion: "success",
      workflowName: "Release", workflowPath: ".github/workflows/release.yml",
      branch: "main", sha: fullSha, repo, headRepo: repo,
      updatedAt: new Date(Date.now() + 5_000).toISOString(),
    }]);
    registry = createChatEventWaitRegistry({ db, projectId: "project", logger, changed() {}, deliver, recoverWorkflowRuns });
    registry.start(null);
    await registry.arm({ sessionId: "chat", event: "github.workflow_run_completed", workflow: "release.yml", branch: "main" }, { repo });
    await registry.reconcile(repo);
    await vi.advanceTimersByTimeAsync(0);
    expect(recoverWorkflowRuns).toHaveBeenCalledWith(repo, expect.objectContaining({ branch: "main", workflow: "release.yml" }));
    expect(deliver).toHaveBeenCalledTimes(4);

    // Delayed attempt 1 cannot consume a wait armed while attempt 2 is in progress (even if chat never waited on attempt 1).
    const activeRerun = await registry.arm(
      { sessionId: "chat2", event: "github.workflow_run_completed", runId: "51820141700" },
      {
        repo,
        readWorkflowRuns: async () => [{
          runId: "51820141700", runAttempt: 2, status: "in_progress", conclusion: null,
          workflowName: "CI", workflowPath: ".github/workflows/ci.yml", branch: "main", sha: fullSha,
          repo, headRepo: repo, updatedAt: new Date().toISOString(),
        }],
      },
    );
    expect(activeRerun.minRunAttempt).toBe(2);
    expect(registry.filters()).toEqual([expect.objectContaining({ type: "github.workflow_run_completed", runId: "51820141700", minRunAttempt: 2 })]);
    expect(registry.signal({
      event: "github.workflow_run_completed", at: new Date().toISOString(), repo, headRepo: repo,
      runId: "51820141700", runAttempt: 1, workflowName: "CI", conclusion: "failure",
    })).toBe(false);
    expect(registry.signal({
      event: "github.workflow_run_completed", at: new Date().toISOString(), repo, headRepo: repo,
      runId: "51820141700", runAttempt: 2, workflowName: "CI", conclusion: "success",
    })).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledTimes(5);

    // Contradictory explicit runId + branch fails fast; renamed repo REST snapshot matches cleanly; display name with '@' matches literally.
    await expect(registry.arm(
      { sessionId: "chat2", event: "github.workflow_run_completed", runId: "51820141701", branch: "main" },
      {
        repo,
        readWorkflowRuns: async () => [{
          runId: "51820141701", runAttempt: 1, status: "in_progress", conclusion: null,
          workflowName: "CI", workflowPath: ".github/workflows/ci.yml", branch: "release", sha: fullSha,
          repo, headRepo: repo, updatedAt: new Date().toISOString(),
        }],
      },
    )).rejects.toThrow(/does not match/i);

    const renamedWait = await registry.arm(
      { sessionId: "chat2", event: "github.workflow_run_completed", workflow: "Publish @daex-dev/sdk", branch: "main", sha: fullSha },
      {
        repo: "org/old-name",
        readWorkflowRuns: async () => [{
          runId: "51820141702", runAttempt: 1, status: "completed", conclusion: "success",
          workflowName: "Publish @daex-dev/sdk", workflowPath: ".github/workflows/publish.yml",
          branch: "main", sha: fullSha, repo: "org/new-name", headRepo: "org/new-name",
          updatedAt: new Date(Date.now() + 60_000).toISOString(),
        }],
      },
    );
    expect(renamedWait.status).toBe("ready");
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledTimes(6);

    // Two concurrent sibling waits in the same chat both fire on one completion; SHA-only fork is rejected;
    // non-workflow stale event 4s before createdAt is still rejected.
    await registry.arm({ sessionId: "chat3", event: "github.workflow_run_completed", sha: fullSha, prompt: "first" }, { repo });
    await registry.arm({ sessionId: "chat3", event: "github.workflow_run_completed", sha: fullSha, prompt: "second" }, { repo });
    expect(registry.signal({
      event: "github.workflow_run_completed", at: new Date().toISOString(), repo, headRepo: "fork/project",
      runId: "51820141703", runAttempt: 1, workflowName: "CI", sha: fullSha, conclusion: "success",
    })).toBe(false);
    expect(registry.signal({
      event: "github.workflow_run_completed", at: new Date().toISOString(), repo, headRepo: repo,
      runId: "51820141704", runAttempt: 1, workflowName: "CI", sha: fullSha, conclusion: "success",
    })).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledTimes(7);
    // Second sibling wait is queued as ready and delivers when the chat finishes its turn.
    registry.onTurnFinished("chat3");
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledTimes(8);

    const commentWait = await registry.arm({ sessionId: "chat3", event: "github.pr_commented", numbers: [1] }, { repo });
    expect(registry.signal({
      event: "github.pr_commented", repo, number: 1,
      at: new Date(Date.parse(commentWait.createdAt) - 4_000).toISOString(),
    })).toBe(false);

    // Workflow reconcile holds cursor across transient errors and marks wait failed on 3rd consecutive failure.
    registry.dispose();
    const failingRecover = vi.fn(async () => { throw new Error("GitHub 503"); });
    registry = createChatEventWaitRegistry({ db, projectId: "project", logger, changed() {}, deliver, recoverWorkflowRuns: failingRecover });
    registry.start(null);
    await registry.arm({ sessionId: "chat4", event: "github.workflow_run_completed", workflow: "ci.yml", branch: "main" }, { repo });
    await expect(registry.reconcile(repo, "cursor-1")).rejects.toThrow("GitHub 503");
    await expect(registry.reconcile(repo, "cursor-1")).rejects.toThrow("GitHub 503");
    await registry.reconcile(repo, "cursor-1");
    expect(failingRecover).toHaveBeenCalledTimes(3);
    expect(registry.list({ sessionId: "chat4", includeHistory: true })[0]?.status).toBe("failed");

    // Transient 503 during arming rejects historical buffered attempt-1 completions, keeps warning, and clears warning on live match.
    const staleAt = new Date(Date.now() - 86_400_000).toISOString();
    const waitWith503 = await registry.arm(
      { sessionId: "chat5", event: "github.workflow_run_completed", runId: "51820141750" },
      {
        repo,
        readWorkflowRuns: async () => {
          // 300 unrelated completions must not crowd out the target runId buffer, and stale attempt 1 must be ignored.
          for (let i = 0; i < 300; i += 1) {
            registry.signal({ event: "github.workflow_run_completed", at: new Date().toISOString(), repo, headRepo: repo, runId: String(900000 + i), runAttempt: 1 });
          }
          registry.signal({ event: "github.workflow_run_completed", at: staleAt, repo, headRepo: repo, runId: "51820141750", runAttempt: 1, conclusion: "failure" });
          throw Object.assign(new Error("GitHub 503"), { status: 503 });
        },
      },
    );
    expect(waitWith503.status).toBe("waiting");
    expect(waitWith503.warning).toMatch(/Initial GitHub check failed/i);
    expect(registry.signal({
      event: "github.workflow_run_completed", at: new Date().toISOString(), repo, headRepo: repo,
      runId: "51820141750", runAttempt: 2, conclusion: "success",
    })).toBe(true);
    expect(registry.list({ sessionId: "chat5" })[0]?.warning).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);

    // Racing 404 does not discard a matching live completion buffered during the initial check;
    // fork claiming the old name after a rename is rejected.
    const buffered404 = await registry.arm(
      { sessionId: "chat6", event: "github.workflow_run_completed", runId: "51820141751" },
      {
        repo,
        readWorkflowRuns: async () => {
          registry.signal({ event: "github.workflow_run_completed", at: new Date().toISOString(), repo, headRepo: repo, runId: "51820141751", runAttempt: 1, conclusion: "success" });
          throw Object.assign(new Error("Not Found"), { status: 404 });
        },
      },
    );
    expect(buffered404.status).toBe("ready");
    await expect(registry.arm(
      { sessionId: "chat6", event: "github.workflow_run_completed", runId: "51820141752", branch: "main" },
      {
        repo: "org/old-name",
        readWorkflowRuns: async () => [{
          runId: "51820141752", runAttempt: 1, status: "completed", conclusion: "success",
          workflowName: "CI", branch: "main", sha: fullSha,
          repo: "org/new-name", headRepo: "org/old-name", updatedAt: new Date().toISOString(),
        }],
      },
    )).rejects.toThrow(/does not match/i);

    // Slow initial REST read crossing wait deadline does not backdate a provably post-deadline completion.
    const slowDeadlineWait = await registry.arm(
      { sessionId: "chat7", event: "github.workflow_run_completed", runId: "51820141753", timeoutSeconds: 1 },
      {
        repo,
        readWorkflowRuns: async () => {
          vi.setSystemTime(Date.now() + 3_000);
          return [{
            runId: "51820141753", runAttempt: 1, status: "completed", conclusion: "success",
            workflowName: "CI", branch: "main", sha: fullSha,
            repo, headRepo: repo, updatedAt: new Date(Date.now() - 500).toISOString(),
          }];
        },
      },
    );
    expect(slowDeadlineWait.status).toBe("waiting");

    // Mixed stale+fresh buffer during failed initial read rejects stale attempt 1 and matches fresh attempt 2;
    // post-503 late stale attempt 1 is also rejected; post-deadline buffered event does not mask a 404.
    const mixedBufferWait = await registry.arm(
      { sessionId: "chat8", event: "github.workflow_run_completed", runId: "51820141760" },
      {
        repo,
        readWorkflowRuns: async () => {
          registry.signal({
            event: "github.workflow_run_completed", at: new Date(Date.now() - 86_400_000).toISOString(),
            repo, headRepo: repo, runId: "51820141760", runAttempt: 1, conclusion: "failure",
          });
          registry.signal({
            event: "github.workflow_run_completed", at: new Date().toISOString(),
            repo, headRepo: repo, runId: "51820141760", runAttempt: 2, conclusion: "success",
          });
          throw Object.assign(new Error("GitHub 503"), { status: 503 });
        },
      },
    );
    expect(mixedBufferWait.status).toBe("ready");
    expect(mixedBufferWait.matchedRun?.runAttempt).toBe(2);
    expect(mixedBufferWait.matchedRun?.conclusion).toBe("success");

    const post503Wait = await registry.arm(
      { sessionId: "chat8", event: "github.workflow_run_completed", runId: "51820141761" },
      {
        repo,
        readWorkflowRuns: async () => { throw Object.assign(new Error("GitHub 503"), { status: 503 }); },
      },
    );
    expect(post503Wait.status).toBe("waiting");
    expect(registry.signal({
      event: "github.workflow_run_completed", at: new Date(Date.now() - 86_400_000).toISOString(),
      repo, headRepo: repo, runId: "51820141761", runAttempt: 1, conclusion: "failure",
    })).toBe(false);

    await expect(registry.arm(
      { sessionId: "chat8", event: "github.workflow_run_completed", runId: "51820141762", timeoutSeconds: 1 },
      {
        repo,
        readWorkflowRuns: async () => {
          registry.signal({
            event: "github.workflow_run_completed", at: new Date(Date.now() + 1_100).toISOString(),
            repo, headRepo: repo, runId: "51820141762", runAttempt: 1, conclusion: "success",
          });
          throw Object.assign(new Error("Not Found"), { status: 404 });
        },
      },
    )).rejects.toThrow(/was not found/i);

    // Same-millisecond sibling waits both match via their pre-arm delivery snapshot even when the first delivers before the second REST finishes.
    let resolveSecondSibling!: (result: { runs: Array<{
      runId: string; runAttempt: number; status: string; conclusion: string;
      workflowName: string; branch: string; sha: string; repo: string; headRepo: string; updatedAt: string;
    }> }) => void;
    const siblingSnapshot = {
      runId: "51820141763", runAttempt: 1, status: "completed", conclusion: "success",
      workflowName: "CI", branch: "main", sha: fullSha, repo, headRepo: repo, updatedAt: new Date().toISOString(),
    };
    const sibling1Promise = registry.arm(
      { sessionId: "chat9", event: "github.workflow_run_completed", runId: "51820141763", prompt: "sib-1" },
      { repo, readWorkflowRuns: async () => ({ runs: [siblingSnapshot] }) },
    );
    const sibling2Promise = registry.arm(
      { sessionId: "chat9", event: "github.workflow_run_completed", runId: "51820141763", prompt: "sib-2" },
      { repo, readWorkflowRuns: () => new Promise(resolve => { resolveSecondSibling = resolve; }) },
    );
    const sibling1 = await sibling1Promise;
    expect(sibling1.status).toBe("ready");
    await vi.advanceTimersByTimeAsync(0); // Deliver sibling1 within the same frozen millisecond.
    resolveSecondSibling({ runs: [siblingSnapshot] });
    const sibling2 = await sibling2Promise;
    expect(sibling2.status).toBe("ready");

    // Slow SHA initial lookup defers expiry while in flight (preserving the original updatedAt deadline),
    // reads past the named file when another workflow has that name, and surfaces truncation warnings.
    const slowShaStart = Date.now();
    let resolveSlowSha!: (result: { runs: Array<{
      runId: string; runAttempt: number; status: string; conclusion: string;
      workflowName: string; workflowPath: string; branch: string; sha: string; repo: string; headRepo: string; updatedAt: string;
    }>; nameMatchesAnotherWorkflow?: boolean; truncated?: boolean }) => void;
    const shaCalls: Array<{ skipWorkflowFileQuery?: boolean }> = [];
    const slowShaPromise = registry.arm(
      { sessionId: "chat10", event: "github.workflow_run_completed", sha: fullSha, workflow: "CI.yml", timeoutSeconds: 1 },
      {
        repo,
        readWorkflowRuns: async (q) => {
          shaCalls.push({ skipWorkflowFileQuery: q.skipWorkflowFileQuery });
          if (!q.skipWorkflowFileQuery) {
            return await new Promise(resolve => { resolveSlowSha = resolve; });
          }
          return {
            runs: [{
              runId: "51820141765", runAttempt: 1, status: "completed", conclusion: "success",
              workflowName: "CI.yml", workflowPath: ".github/workflows/deploy.yml", branch: "main", sha: fullSha,
              repo, headRepo: repo, updatedAt: new Date(slowShaStart + 500).toISOString(),
            }],
          };
        },
      },
    );
    await vi.advanceTimersByTimeAsync(1_200);
    resolveSlowSha({
      runs: [{
        runId: "51820141764", runAttempt: 1, status: "completed", conclusion: "skipped",
        workflowName: "CI", workflowPath: ".github/workflows/CI.yml", branch: "main", sha: fullSha,
        repo, headRepo: repo, updatedAt: new Date(slowShaStart + 400).toISOString(),
      }],
      nameMatchesAnotherWorkflow: true,
    });
    const slowShaWait = await slowShaPromise;
    expect(shaCalls).toEqual([{ skipWorkflowFileQuery: undefined }, { skipWorkflowFileQuery: true }]);
    expect(slowShaWait.status).toBe("ready");
    expect(slowShaWait.matchedRun?.runId).toBe("51820141765");

    const truncatedShaWait = await registry.arm(
      { sessionId: "chat11", event: "github.workflow_run_completed", sha: fullSha },
      { repo, readWorkflowRuns: async () => ({ runs: [], truncated: true }) },
    );
    expect(truncatedShaWait.status).toBe("waiting");
    expect(truncatedShaWait.warning).toMatch(/1,000 workflow runs/i);

    // Reconcile warns whenever GitHub had more runs than it lists: a rerun of an old run is as new as its last attempt.
    // A complete listing of the named file needs no second look, so it takes no warning from a repo-wide one.
    registry.dispose();
    registry = createChatEventWaitRegistry({
      db, projectId: "project", logger, changed() {}, deliver,
      recoverWorkflowRuns: async (_repo, q) => ({ runs: [], truncated: Boolean(q.skipWorkflowFileQuery) || !q.workflow }),
    });
    registry.start(null);
    const branchWait = await registry.arm({ sessionId: "chat12", event: "github.workflow_run_completed", branch: "main" }, { repo });
    const filenameWait = await registry.arm({ sessionId: "chat12", event: "github.workflow_run_completed", workflow: "deploy.yml", branch: "main" }, { repo });
    await registry.reconcile(repo, "cursor-2");
    expect(registry.list({ sessionId: "chat12" }).find(w => w.id === branchWait.id)?.warning).toMatch(/1,000 workflow runs/i);
    expect(registry.list({ sessionId: "chat12" }).find(w => w.id === filenameWait.id)?.warning).toBeUndefined();

    // Unmatched overdue SHA lookup returns expired synchronously; resume catch-up still protects a wait
    // when the clock jumped (simulated sleep) before the overdue timer fired; overlapping SHA grace never busy-spins.
    let resolveOverdue!: (v: { runs: never[] }) => void;
    const overduePromise = registry.arm(
      { sessionId: "chat13", event: "github.workflow_run_completed", sha: fullSha, timeoutSeconds: 1 },
      { repo, readWorkflowRuns: () => new Promise(r => { resolveOverdue = r; }) },
    );
    await vi.advanceTimersByTimeAsync(1_200);
    resolveOverdue({ runs: [] });
    expect((await overduePromise).status).toBe("expired");

    const freezeStart = Date.now();
    let resolveAfterFreeze!: (v: { runs: never[] }) => void;
    const freezePromise = registry.arm(
      { sessionId: "chat13b", event: "github.workflow_run_completed", sha: fullSha, timeoutSeconds: 1 },
      { repo, readWorkflowRuns: () => new Promise(r => { resolveAfterFreeze = r; }) },
    );
    // Simulate OS suspension: advance wall clock 10s without firing timers before REST resolves.
    vi.setSystemTime(freezeStart + 10_000);
    resolveAfterFreeze({ runs: [] });
    const freezeWait = await freezePromise;
    expect(freezeWait.status).toBe("waiting");
    expect(registry.signal({
      event: "github.workflow_run_completed", at: new Date(freezeStart + 500).toISOString(),
      repo, headRepo: repo, runId: "51820141770", runAttempt: 1, workflowName: "CI", sha: fullSha, conclusion: "success",
    })).toBe(true);

    const dbGetSpy = vi.spyOn(db, "get");
    let resolveHung1!: (v: { runs: never[] }) => void;
    let resolveHung2!: (v: { runs: never[] }) => void;
    const hung1 = registry.arm(
      { sessionId: "chat14", event: "github.workflow_run_completed", sha: fullSha, prompt: "h1", timeoutSeconds: 1 },
      { repo, readWorkflowRuns: () => new Promise(r => { resolveHung1 = r; }) },
    );
    const hung2 = registry.arm(
      { sessionId: "chat14", event: "github.workflow_run_completed", sha: fullSha, prompt: "h2", timeoutSeconds: 30 },
      { repo, readWorkflowRuns: () => new Promise(r => { resolveHung2 = r; }) },
    );
    dbGetSpy.mockClear();
    await vi.advanceTimersByTimeAsync(122_000);
    expect(dbGetSpy.mock.calls.length).toBeLessThan(20);
    dbGetSpy.mockRestore();
    expect(registry.list({ sessionId: "chat14", includeHistory: true }).find(w => w.prompt === "h1")?.status).toBe("expired");
    expect(registry.list({ sessionId: "chat14", includeHistory: true }).find(w => w.prompt === "h2")?.status).toBe("waiting");
    resolveHung1({ runs: [] });
    resolveHung2({ runs: [] });
    await Promise.all([hung1, hung2]);
  });

  describe("workflow run waits", () => {
    const event = "github.workflow_run_completed";
    const sha = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
    const completed = (runId: string, runAttempt = 1, at = new Date().toISOString()) => ({
      event, at, repo, headRepo: repo, runId, runAttempt, workflowName: "CI", branch: "main", sha, conclusion: "success",
    });
    const snapshot = (runId: string, runAttempt = 1, updatedAt = new Date().toISOString()) => ({
      runId, runAttempt, status: "completed", conclusion: "success", workflowName: "CI",
      branch: "main", sha, repo, headRepo: repo, updatedAt,
    });
    const restartWith = (recoverWorkflowRuns: NonNullable<Parameters<typeof createChatEventWaitRegistry>[0]["recoverWorkflowRuns"]>) => {
      registry.dispose();
      registry = createChatEventWaitRegistry({ db, projectId: "project", logger, changed() {}, deliver, recoverWorkflowRuns });
      registry.start(null);
    };

    it("never wakes for a pull_request_target run unless its own run ID was asked for", async () => {
      // A fork names its branch "main"; the run is still reported on the base repository.
      const spoofed = { ...completed("701"), workflowEvent: "pull_request_target" };
      await registry.arm({ sessionId: "chat", event, branch: "main" }, { repo });
      expect(registry.signal(spoofed)).toBe(false);
      expect(registry.signal({ ...completed("702"), workflowEvent: "push" })).toBe(true);
      await registry.arm({ sessionId: "other", event, runId: "701" }, { repo });
      expect(registry.signal(spoofed)).toBe(true);
    });

    it("suppresses a run attempt that woke this chat before the wait was armed, and no other", async () => {
      // The first wake is still being delivered when its turn arms the next wait.
      deliver.mockResolvedValueOnce("pending");
      await registry.arm({ sessionId: "chat", event, branch: "main", prompt: "first" }, { repo });
      expect(registry.signal(completed("711"))).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      const next = await registry.arm({ sessionId: "chat", event, branch: "main", prompt: "next" }, { repo });
      expect(registry.signal(completed("711"))).toBe(false);
      expect(registry.signal(completed("711", 2))).toBe(true);
      expect(registry.list({ sessionId: "chat" }).find(w => w.id === next.id)?.matchedRun?.runAttempt).toBe(2);

      // Two waits of one millisecond: the first one's delivery does not use up the second's run.
      await registry.arm({ sessionId: "twins", event, runId: "712", prompt: "a" }, { repo, readWorkflowRuns: async () => [snapshot("712")] });
      const twin = await registry.arm({ sessionId: "twins", event, branch: "main", prompt: "b" }, { repo });
      await vi.advanceTimersByTimeAsync(0);
      expect(registry.list({ sessionId: "twins", includeHistory: true }).map(w => w.status).sort()).toEqual(["delivered", "waiting"]);
      expect(registry.signal(completed("712"))).toBe(true);
      expect(registry.list({ sessionId: "twins", includeHistory: true }).find(w => w.id === twin.id)?.status).toBe("ready");

      // A wait saved before this list existed still goes by time.
      const legacy = await registry.arm({ sessionId: "twins", event, branch: "main", prompt: "old build" }, { repo });
      const { suppressedRunAttempts: _saved, ...oldRow } = legacy;
      db.run("update chat_event_waits set payload=? where id=?", [JSON.stringify(oldRow), legacy.id]);
      expect(registry.signal(completed("712"))).toBe(false);

      // If an in-flight delivery later fails, a wait armed while it was delivering stops suppressing that run attempt.
      deliver.mockResolvedValueOnce("pending");
      const firstFail = await registry.arm({ sessionId: "fail-deliver", event, branch: "main", prompt: "first" }, { repo });
      expect(registry.signal(completed("713"))).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      const afterDelivering = await registry.arm({ sessionId: "fail-deliver", event, branch: "main", prompt: "second" }, { repo });
      expect(registry.signal(completed("713"))).toBe(false);
      registry.dispatchFailed(firstFail.id);
      expect(registry.signal(completed("713"))).toBe(true);
      expect(registry.list({ sessionId: "fail-deliver" }).find(w => w.id === afterDelivering.id)?.status).toBe("ready");
    });

    it("takes a rerun that finished during the first read over GitHub's older answer", async () => {
      await registry.arm({ sessionId: "chat", event, runId: "721", prompt: "first" }, { repo });
      registry.signal(completed("721"));
      await vi.advanceTimersByTimeAsync(0);
      const wait = await registry.arm({ sessionId: "chat", event, runId: "721", prompt: "rerun" }, {
        repo,
        readWorkflowRuns: async () => {
          registry.signal(completed("721", 2));
          return [snapshot("721")];
        },
      });
      expect(wait).toMatchObject({ status: "ready", matchedRun: { runAttempt: 2 } });
    });

    it("recovers a run that finished in time while a relay drain still holds the wait's expiry", async () => {
      const wait = await registry.arm({ sessionId: "chat", event, branch: "main", timeoutSeconds: 1 }, { repo });
      const inTime = new Date(Date.parse(wait.expiresAt) - 100).toISOString();
      const recover = vi.fn(async () => [snapshot("731", 1, inTime)]);
      restartWith(recover);
      vi.setSystemTime(Date.parse(wait.expiresAt) + 200);
      await registry.reconcile(repo);
      expect(recover).not.toHaveBeenCalled();
      const endDrain = registry.beginGithubDrain();
      await registry.reconcile(repo);
      endDrain();
      expect(registry.list({ sessionId: "chat" })).toEqual([expect.objectContaining({ id: wait.id, status: "ready" })]);
    });

    it("keeps a wait whose second look by display name fails, and stops paging once every wait has its run", async () => {
      const reads: Array<{ skip: boolean; stopsAt: string | undefined }> = [];
      restartWith(async (_repo, query) => {
        const runs = [snapshot("740"), snapshot("741"), snapshot("742")].map(run => ({ ...run, branch: run.runId === "741" ? "release" : "other" }));
        reads.push({ skip: Boolean(query.skipWorkflowFileQuery), stopsAt: runs.find(run => query.matchesSnapshot?.(run))?.runId });
        if (query.skipWorkflowFileQuery) throw new Error("GitHub 503");
        return { runs: query.workflow ? [] : runs, nameMatchesAnotherWorkflow: Boolean(query.workflow) };
      });
      const named = await registry.arm({ sessionId: "chat", event, workflow: "ci.yml" }, { repo });
      for (let attempt = 0; attempt < 3; attempt += 1) await registry.reconcile(repo, "cursor");
      expect(registry.list({ sessionId: "chat" })).toEqual([expect.objectContaining({ id: named.id, status: "waiting" })]);
      expect(reads.filter(({ skip }) => skip)).toHaveLength(3);

      registry.cancel({ sessionId: "chat", id: named.id });
      reads.length = 0;
      for (const prompt of ["a", "b"]) await registry.arm({ sessionId: "chat", event, branch: "release", prompt }, { repo });
      await registry.reconcile(repo, "cursor-2");
      expect(reads).toEqual([{ skip: false, stopsAt: "741" }]);
      expect(registry.list({ sessionId: "chat" }).map(w => w.matchedRun?.runId)).toEqual(["741", "741"]);
    });

    it("leaves the database alone when the project closes during the first commit read", async () => {
      let answer!: (value: { runs: never[]; truncated: boolean }) => void;
      const arming = registry.arm({ sessionId: "chat", event, sha }, { repo, readWorkflowRuns: () => new Promise((resolve) => { answer = resolve; }) });
      await vi.advanceTimersByTimeAsync(0);
      registry.dispose();
      const writes = vi.spyOn(db, "runChanged");
      const reads = vi.spyOn(db, "get");
      answer({ runs: [], truncated: true });
      expect((await arming).status).toBe("waiting");
      expect([writes.mock.calls.length, reads.mock.calls.length]).toEqual([0, 0]);
    });
  });
});
