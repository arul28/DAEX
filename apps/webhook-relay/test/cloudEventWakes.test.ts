import { afterEach, describe, expect, it, vi } from "vitest";
import type { RelayEnv } from "../src/shared";
import { customHookFacts, githubEventFacts, linearEventFacts, wakeCloudComputersForTopics } from "../src/cloudEventWakes";
import {
  ROUTINE_EVENT_NUMBERS_MAX,
  clipRoutineEventFacts,
  normalizeRoutineEventFilter,
  routineEventFiltersMatch,
  type RoutineEventFilter,
} from "../../desktop/src/shared/routineEventFilter";

it("narrows sparse Linear updates and nested comments before waking a paid computer", () => {
  const data = { id: "uuid", identifier: "ENG-8", assigneeId: "person", state: { name: "Done" } };
  const facts = linearEventFacts("Issue", "update", { data, updatedFrom: { stateId: "old" } }, "changed");
  const filter = { type: "linear.issue_status_changed" as const, waitUntil: "2099-01-01T00:00:00Z", linearIssue: "eng-8", linearState: "Done" };
  const matches = (condition: RoutineEventFilter) => facts.some(fact => routineEventFiltersMatch([condition], fact));
  expect(matches({ type: filter.type, team: "Other" })).toBe(false);
  expect(matches({ type: "linear.issue_assigned", waitUntil: filter.waitUntil })).toBe(false);
  expect(matches(filter)).toBe(true);
  expect(matches({ ...filter, linearIssue: "ENG-9" })).toBe(false);
  expect(matches({ ...filter, linearState: "Open" })).toBe(false);
  expect(matches({ ...filter, waitUntil: "2020-01-01T00:00:00Z" })).toBe(false);
  const hexTeam = linearEventFacts("Issue", "create", { data: { ...data, identifier: "DEADBEEF-8" } }, "created");
  expect(hexTeam.some(fact => routineEventFiltersMatch([{
    type: "linear.issue_created", linearIssue: "DEADBEEF-8", waitUntil: filter.waitUntil,
  }], fact))).toBe(true);
  const comment = linearEventFacts("Comment", "create", { data: { user: { name: "person" }, issue: data } }, "comment");
  expect(comment[0]).toMatchObject({ type: "linear.comment_created", linearIdentifier: "ENG-8" });
  // Removed issues still include the previous state and (possibly) assignee.
  for (const assigneeId of [undefined, "person"]) {
    const removed = linearEventFacts("Issue", "remove", { data: { ...data, assigneeId } }, "removed");
    const type = assigneeId ? "linear.issue_assigned" : "linear.issue_updated";
    expect(removed.some(fact => routineEventFiltersMatch([{ type, waitUntil: filter.waitUntil }], fact))).toBe(false);
    expect(removed.some(fact => routineEventFiltersMatch([{ type }], fact))).toBe(true);
  }
});

it("a new wait can wake during a quiet burst of raw GitHub activity", async () => {
  const topic = "github-repo:acme/quiet";
  const checks: string[] = [];
  const env = {
    CLOUD_EVENT_WAKE_SECRET: "test",
    ACCOUNT_DIRECTORY: { fetch: async (_url: string, init: RequestInit) => {
      checks.push(JSON.parse(String(init.body)).facts.type);
      return Response.json({ subscribed: checks.length > 1 });
    } },
  } as unknown as RelayEnv;
  const raw = { topic, facts: { type: "github-webhook", eventName: "check_run" } };
  await wakeCloudComputersForTopics(env, [raw], 1000);
  await wakeCloudComputersForTopics(env, [raw], 2000);
  await wakeCloudComputersForTopics(env, [{ topic, facts: { type: "github.pr_merged", number: 12 } }], 3000);
  expect(checks).toEqual(["github-webhook", "github.pr_merged"]);
});

afterEach(() => { vi.useRealTimers(); });

it.each<[string, string, () => Response, number]>([
  ["fails throughout", "github.pr_merged", () => new Response("{}", { status: 500 }), 3],
  ["has a database that fails for a moment", "github.pr_merged", () => new Response("{}", { status: 503, headers: { "retry-after": "5" } }), 3],
  ["has no wake secret", "github.pr_merged", () => new Response("{}", { status: 503 }), 1],
  ["fails on an event no chat can wait for", "github-webhook", () => new Response("{}", { status: 500 }), 1],
])("asks a directory again a fixed number of times when it %s", async (label, type, answer, asked) => {
  vi.useFakeTimers();
  let calls = 0;
  const env = {
    CLOUD_EVENT_WAKE_SECRET: "test",
    ACCOUNT_DIRECTORY: { fetch: async () => { calls += 1; return answer(); } },
  } as unknown as RelayEnv;
  const done = wakeCloudComputersForTopics(env, [{ topic: `github-repo:acme/${label.replaceAll(" ", "-")}`, facts: { type, number: 12 } }]);
  await vi.advanceTimersByTimeAsync(60_000);
  await done;
  expect(calls).toBe(asked);
});

it("stops asking once the directory answers", async () => {
  vi.useFakeTimers();
  const answers = [() => { throw new TypeError("network"); }, () => Response.json({ subscribed: true, woken: 1 })];
  let calls = 0;
  const env = {
    CLOUD_EVENT_WAKE_SECRET: "test",
    ACCOUNT_DIRECTORY: { fetch: async () => answers[calls++]!() },
  } as unknown as RelayEnv;
  const done = wakeCloudComputersForTopics(env, [{ topic: "github-repo:acme/recovers", facts: { type: "github.pr_merged", number: 12 } }]);
  await vi.advanceTimersByTimeAsync(60_000);
  await done;
  expect(calls).toBe(2);
});

it("routes only the owning callback after clipping oversized webhook metadata", () => {
  const facts = clipRoutineEventFacts(customHookFacts("wh-a", { note: "x".repeat(20_000) }, "", "ok", "utf8"));
  const wakes = (hookId: string) => routineEventFiltersMatch([{
    type: "webhook", webhook: { hookId }, waitUntil: "2099-01-01T00:00:00Z",
  }], facts);
  expect(wakes("wh-a")).toBe(true);
  expect(wakes("wh-b")).toBe(false);
});

describe("githubEventFacts + routineEventFiltersMatch number/targetBranch precision", () => {
  const prPayload = (overrides: Record<string, unknown> = {}) => ({
    action: "closed",
    repository: { full_name: "Acme/Widgets" },
    sender: { login: "alice" },
    pull_request: {
      number: 42,
      title: "Ship wait filters",
      body: "Details",
      merged: true,
      draft: false,
      user: { login: "alice" },
      head: { ref: "feat/waits" },
      base: { ref: "main" },
      labels: [],
      ...overrides,
    },
  });

  it("emits PR/issue numbers on typed and raw GitHub facts and matches only targeted waits", () => {
    const wait: RoutineEventFilter = {
      type: "github.pr_merged",
      repo: "acme/widgets",
      targetBranch: "main",
      numbers: [42, 43],
    };

    const matchFacts = githubEventFacts("pull_request", prPayload());
    expect(matchFacts).toEqual([
      expect.objectContaining({ type: "github-webhook", eventName: "pull_request", repo: "Acme/Widgets", number: 42 }),
      expect.objectContaining({ type: "github.pr_merged", repo: "Acme/Widgets", targetBranch: "main", number: 42 }),
    ]);
    expect(matchFacts.some((fact) => routineEventFiltersMatch([wait], clipRoutineEventFacts(fact)))).toBe(true);

    // Unrelated PR number never matches.
    const wrongNumber = githubEventFacts("pull_request", prPayload({ number: 99 }));
    expect(wrongNumber.some((fact) => routineEventFiltersMatch([wait], fact))).toBe(false);

    // Wrong target branch never matches.
    const wrongBase = githubEventFacts("pull_request", prPayload({ base: { ref: "develop" } }));
    expect(wrongBase.some((fact) => routineEventFiltersMatch([wait], fact))).toBe(false);

    // Closed without merge never matches pr_merged.
    const closedUnmerged = githubEventFacts("pull_request", prPayload({ merged: false }));
    expect(closedUnmerged.some((fact) => routineEventFiltersMatch([wait], fact))).toBe(false);

    // Non-PR push carries number: null and never wakes a numbered webhook wait.
    const pushFacts = githubEventFacts("push", { repository: { full_name: "Acme/Widgets" } });
    expect(pushFacts).toEqual([{ type: "github-webhook", eventName: "push", repo: "Acme/Widgets", number: null }]);
    expect(pushFacts.some((fact) => routineEventFiltersMatch([{ type: "github-webhook", repo: "acme/widgets", numbers: [42] }], fact))).toBe(false);
  });

  it("matches targetBranch on non-merge PR events and PR/issue numbers on comments and issues", () => {
    const openWait: RoutineEventFilter = { waitUntil: "2099-01-01T00:00:00Z", type: "github.pr_opened", repo: "acme/widgets", targetBranch: "main" };
    const openedMain = githubEventFacts("pull_request", { ...prPayload({ merged: false }), action: "opened" });
    const openedDev = githubEventFacts("pull_request", { ...prPayload({ merged: false, base: { ref: "dev" } }), action: "opened" });
    expect(openedMain.some((fact) => routineEventFiltersMatch([openWait], fact))).toBe(true);
    const saved: RoutineEventFilter = { type: "github.pr_opened", targetBranch: "main" };
    expect(openedDev.some((fact) => routineEventFiltersMatch([saved], fact))).toBe(true);
    expect(openedDev.some((fact) => routineEventFiltersMatch([openWait], fact))).toBe(false);

    const prComment = githubEventFacts("issue_comment", {
      action: "created",
      repository: { full_name: "Acme/Widgets" },
      issue: { number: 42, title: "PR", pull_request: { url: "https://api.github.com/repos/Acme/Widgets/pulls/42" }, labels: [] },
      comment: { body: "LGTM", user: { login: "bob" } },
    });
    expect(prComment.some((fact) => routineEventFiltersMatch([{ type: "github.pr_commented", repo: "acme/widgets", numbers: [42] }], fact))).toBe(true);
    expect(prComment.some((fact) => routineEventFiltersMatch([{ type: "github.pr_commented", repo: "acme/widgets", numbers: [99] }], fact))).toBe(false);

    const issueClosed = githubEventFacts("issues", {
      action: "closed",
      repository: { full_name: "Acme/Widgets" },
      issue: { number: 7, title: "Bug", labels: [] },
    });
    expect(issueClosed.some((fact) => routineEventFiltersMatch([{ type: "github.issue_closed", repo: "acme/widgets", numbers: [7] }], fact))).toBe(true);
    expect(issueClosed.some((fact) => routineEventFiltersMatch([{ type: "github.issue_closed", repo: "acme/widgets", numbers: [8] }], fact))).toBe(false);
  });

  it("normalizes numbers deterministically and rejects malformed or over-cap number lists", () => {
    expect(normalizeRoutineEventFilter({ type: "github.pr_merged", repo: "acme/widgets", numbers: [9, 2, 9] }))
      .toEqual({ type: "github.pr_merged", repo: "acme/widgets", numbers: [2, 9] });
    expect(normalizeRoutineEventFilter({ type: "github.pr_merged", repo: "acme/widgets", numbers: [0] })).toBeNull();
    expect(normalizeRoutineEventFilter({ type: "github.pr_merged", repo: "acme/widgets", numbers: [-3] })).toBeNull();
    expect(normalizeRoutineEventFilter({ type: "github.pr_merged", repo: "acme/widgets", numbers: [1.5] })).toBeNull();
    expect(normalizeRoutineEventFilter({ type: "github.pr_merged", repo: "acme/widgets", numbers: "42" })).toBeNull();
    expect(normalizeRoutineEventFilter({
      type: "github.pr_merged",
      repo: "acme/widgets",
      numbers: Array.from({ length: ROUTINE_EVENT_NUMBERS_MAX + 1 }, (_, index) => index + 1),
    })).toBeNull();
  });

  it("emits github.workflow_run_completed only on completed runs and enforces fork/skipped/branch precision", () => {
    const fullSha = "0123456789abcdef0123456789abcdef01234567";
    const workflowPayload = (overrides: Record<string, unknown> = {}, action = "completed") => ({
      action,
      repository: { full_name: "Acme/Widgets" },
      workflow_run: {
        id: 51820141613,
        run_attempt: 2,
        name: "CI",
        path: ".github/workflows/ci.yml",
        head_branch: "main",
        head_sha: fullSha,
        conclusion: "success",
        html_url: "https://github.com/Acme/Widgets/actions/runs/51820141613",
        head_repository: { full_name: "Acme/Widgets" },
        pull_requests: [{ number: 42 }],
        ...overrides,
      },
    });

    // requested and in_progress emit only raw github-webhook so sleeping Cloud computers stay quiet.
    expect(githubEventFacts("workflow_run", workflowPayload({}, "requested"))).toHaveLength(1);
    expect(githubEventFacts("workflow_run", workflowPayload({}, "in_progress"))).toHaveLength(1);

    const completed = githubEventFacts("workflow_run", workflowPayload());
    expect(completed).toHaveLength(2);
    expect(completed[1]).toMatchObject({
      type: "github.workflow_run_completed",
      repo: "Acme/Widgets",
      runId: "51820141613",
      runAttempt: 2,
      workflowName: "CI",
      workflowPath: ".github/workflows/ci.yml",
      branch: "main",
      sha: fullSha,
      conclusion: "success",
      headRepo: "Acme/Widgets",
    });
    expect(completed[1]!.number).toBeUndefined();

    const wait: RoutineEventFilter = {
      type: "github.workflow_run_completed",
      repo: "acme/widgets",
      workflow: "ci.yml",
      branch: "main",
      sha: fullSha,
      waitUntil: "2099-01-01T00:00:00Z",
    };
    expect(completed.some((fact) => routineEventFiltersMatch([wait], clipRoutineEventFacts(fact)))).toBe(true);
    // Fork PR cannot spoof branch: main, SHA-only, or runId+branch.
    const fork = githubEventFacts("workflow_run", workflowPayload({ head_repository: { full_name: "evil/Widgets" } }));
    expect(fork.some((fact) => routineEventFiltersMatch([wait], fact))).toBe(false);
    expect(fork.some((fact) => routineEventFiltersMatch([{ type: "github.workflow_run_completed", repo: "acme/widgets", sha: fullSha, waitUntil: wait.waitUntil }], fact))).toBe(false);
    expect(fork.some((fact) => routineEventFiltersMatch([{ ...wait, runId: "51820141613" }], fact))).toBe(false);
    // Display names containing '@' compare literally (never stripping '@...' from names).
    const scopedName = githubEventFacts("workflow_run", workflowPayload({ name: "Publish @daex-dev/sdk", path: ".github/workflows/publish.yml" }));
    expect(scopedName.some((fact) => routineEventFiltersMatch([{ type: "github.workflow_run_completed", workflow: "Publish @daex-dev/sdk", waitUntil: wait.waitUntil }], fact))).toBe(true);
    const plainName = githubEventFacts("workflow_run", workflowPayload({ name: "Publish", path: ".github/workflows/other.yml" }));
    expect(plainName.some((fact) => routineEventFiltersMatch([{ type: "github.workflow_run_completed", workflow: "Publish @daex-dev/sdk", waitUntil: wait.waitUntil }], fact))).toBe(false);
    // minRunAttempt blocks delayed older attempts before waking Cloud.
    expect(completed.some((fact) => routineEventFiltersMatch([{ ...wait, minRunAttempt: 3 }], fact))).toBe(false);
    expect(completed.some((fact) => routineEventFiltersMatch([{ ...wait, minRunAttempt: 2 }], fact))).toBe(true);
    // Skipped runs are ignored unless explicitly targeted by runId.
    const skipped = githubEventFacts("workflow_run", workflowPayload({ conclusion: "skipped" }));
    expect(skipped.some((fact) => routineEventFiltersMatch([wait], fact))).toBe(false);
    expect(skipped.some((fact) => routineEventFiltersMatch([{ ...wait, runId: "51820141613" }], fact))).toBe(true);
    // Missing head_branch (tag/detached) never matches a branch wait.
    const detached = githubEventFacts("workflow_run", workflowPayload({ head_branch: null }));
    expect(detached.some((fact) => routineEventFiltersMatch([wait], fact))).toBe(false);
    // Selector-less workflow_run_completed filters normalize to null (cannot broaden into wildcard).
    expect(normalizeRoutineEventFilter({ type: "github.workflow_run_completed", waitUntil: "2099-01-01T00:00:00Z" })).toBeNull();
  });
});
