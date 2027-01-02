import assert from "node:assert/strict";
import test from "node:test";

import {
  fetchGraphqlChecks,
  formatText,
  normalizeRestChecks,
  parseArgs,
  parseGreptileOutsideDiffFindings,
  parseOutsideDiffFindings,
  parsePrRef,
  summarizePoll,
} from "./ship-poll.mjs";

// A CodeRabbit review body as GitHub returns it, cut to the finding it carries.
const CODERABBIT_REVIEW_BODY = [
  "**Actionable comments posted: 1**",
  "",
  "> [!CAUTION]",
  "> Some comments are outside the diff and can’t be posted inline due to GitHub limitations.",
  "> ",
  "> **⚠️ Outside diff range comments (1)**",
  "> ",
  "> <details>",
  "> <summary><em>🟡 Minor</em> · Invalidate the PR summary cache when a PR changes during a pass. · <code>searchService.ts:948</code></summary><blockquote>",
  "> ",
  "> `apps/desktop/src/main/services/search/searchService.ts:948`",
  "> _🎯 Functional Correctness_ | _🟡 Minor_ | _⚡ Quick win_",
  "> ",
  "> **Invalidate the PR summary cache when a PR changes during a pass.**",
  "> ",
  "> If a pass has read the PR list and a later queued PR changes, `processPr` can index that PR from the old list.",
  "> ",
  "> <details>",
  "> <summary>🤖 Prompt for AI Agents</summary>",
  "> ",
  "> ```",
  "> Review comment at @apps/desktop/src/main/services/search/searchService.ts at",
  "> line 948:",
  "> ```",
  "> ",
  "> </details>",
  "> ",
  "> <!-- cr-comment:v1:f1685e92a4e564f3b6f98c88 -->",
  "> ",
  "> </blockquote></details>",
  "",
  "---",
  "",
  "**Included review availability:** This review used your included allowance. Your plan provides up to 2 included reviews per hour; 0 remain after this review.",
].join("\n");

const PUSHED_AT = "2026-10-05T17:30:00Z";
const CI_PASS = { name: "ci-pass", state: "SUCCESS", bucket: "pass", app: "github-actions", suiteId: 100 };
const CI_PASS_FAILED = { name: "ci-pass", state: "FAILURE", bucket: "fail" };

function poll(overrides = {}) {
  return summarizePoll({
    pr: { state: "OPEN", isDraft: false, mergeStateStatus: "CLEAN", headRefOid: "abc1234567", baseRefName: "main" },
    checks: [CI_PASS, { name: "test-desktop (1)", state: "SUCCESS", bucket: "pass" }],
    issueComments: [],
    reviews: [],
    threads: [],
    behindBy: 0,
    localAhead: false,
    state: { lastPushAt: PUSHED_AT, addressedCommentIds: [], addressedReviewFindings: [] },
    ...overrides,
  });
}

const thread = (commentId, isResolved = false) => ({
  id: `PRRT_${commentId}`,
  isResolved,
  isOutdated: true,
  comments: { nodes: [{ databaseId: commentId, author: { login: "coderabbitai" }, path: "a.ts" }] },
});

test("reads a finding a bot could only put in its review body", () => {
  const [finding, ...rest] = parseOutsideDiffFindings(CODERABBIT_REVIEW_BODY, 5417808988);
  assert.equal(rest.length, 0);
  assert.equal(finding.key, "cr:f1685e92a4e564f3b6f98c88");
  assert.equal(finding.path, "apps/desktop/src/main/services/search/searchService.ts");
  assert.equal(finding.line, 948);
  assert.equal(finding.title, "Invalidate the PR summary cache when a PR changes during a pass.");
  assert.deepEqual(parseOutsideDiffFindings("**Actionable comments posted: 2**", 1), []);

  // Other nested blocks inside a finding are part of it, not findings of their own.
  const withChain = CODERABBIT_REVIEW_BODY.replace(
    "> <details>\n> <summary>🤖 Prompt",
    "> <details>\n> <summary>🧩 Analysis chain</summary>\n> </details>\n> <details>\n> <summary>🤖 Prompt",
  );
  assert.equal(parseOutsideDiffFindings(withChain, 1).length, 1);
});

test("a review-body finding is fix work until it is recorded as handled, whatever its age", () => {
  // The review predates the last push, as one does when it lands while CI runs.
  const review = {
    id: 5417808988,
    user: { login: "coderabbitai[bot]" },
    state: "COMMENTED",
    submitted_at: "2026-10-05T16:42:07Z",
    body: CODERABBIT_REVIEW_BODY,
  };
  // A later review repeats the same finding; it is one item of work.
  const repeated = { ...review, id: 5418258614, submitted_at: "2026-10-05T17:24:40Z" };
  const open = poll({ reviews: [review, repeated] });
  assert.equal(open.next, "fix");
  assert.equal(open.reviewFindings.length, 1);
  assert.match(open.botNotices[0].notice, /0 remain/);

  // A bot that could not run, then reviewed, has no standing notice.
  const ranLater = poll({
    issueComments: [{ id: 8, user: { login: "cursor[bot]" }, created_at: "2026-10-05T16:00:00Z", body: "Bugbot couldn't run - usage limit reached" }],
    reviews: [{ id: 9, user: { login: "cursor[bot]" }, state: "COMMENTED", submitted_at: "2026-10-05T17:00:00Z", body: "Bugbot reviewed your changes and found no bugs." }],
  });
  assert.deepEqual(ranLater.botNotices, []);

  const handled = poll({
    reviews: [review],
    state: { lastPushAt: PUSHED_AT, addressedReviewFindings: ["cr:f1685e92a4e564f3b6f98c88"] },
  });
  assert.equal(handled.reviewFindings.length, 0);
  assert.equal(handled.next, "merge");
});

test("routes the loop from every surface, never from CI alone", () => {
  const cases = [
    ["an open thread from before the last push is fix work", { threads: [thread(41)] }, "fix"],
    [
      "a thread fixed in code still blocks merge until it is answered and resolved",
      { threads: [thread(41)], state: { lastPushAt: PUSHED_AT, addressedCommentIds: [41] } },
      "resolve-threads",
    ],
    ["a resolved thread is done", { threads: [thread(41, true)] }, "merge"],
    [
      "a review bot still running holds the loop",
      { checks: [CI_PASS, { name: "CodeRabbit", state: "PENDING", bucket: "pending" }] },
      "wait",
    ],
    [
      "a CI run GitHub queued before any job started holds the loop",
      { workflowRuns: [{ name: "CI", status: "queued" }] },
      "wait",
    ],
    ["a CI run that passed does not hold the loop", { workflowRuns: [{ name: "CI", status: "completed", conclusion: "success" }] }, "merge"],
    [
      "a CI run that failed before any job started is fix work",
      { workflowRuns: [{ name: "CI", status: "completed", conclusion: "startup_failure" }] },
      "fix",
    ],
    [
      "a rerun that passed replaces the failed attempt",
      {
        workflowRuns: [
          { name: "CI", status: "completed", conclusion: "success", createdAt: "2026-10-05T17:50:00Z" },
          { name: "CI", status: "completed", conclusion: "failure", createdAt: "2026-10-05T17:35:00Z" },
        ],
      },
      "merge",
    ],
    [
      "a failed CI job is fix work",
      { checks: [CI_PASS_FAILED, { name: "windows-foundation", state: "FAILURE", bucket: "fail" }] },
      "fix",
    ],
    ["a new head with no CI run or check yet is never merge-ready", { checks: [], workflowRuns: [] }, "wait"],
    ["a skipped gate never proves success", { checks: [{ name: "ci-pass", state: "SKIPPED" }] }, "wait"],
    ["a status with the same name cannot stand in for the job", {
      checks: normalizeRestChecks([], [{context: "ci-pass", state: "success"}]),
    }, "wait"],
    ["an old suite cannot establish a new run's gate", {
      checks: [{ ...CI_PASS, suiteId: 100 }], workflowRuns: [{ name: "CI", suiteId: 101, status: "completed", conclusion: "success" }],
    }, "wait"],
    ["a completed workflow without its gate is insufficient", {
      checks: [], workflowRuns: [{ name: "CI", status: "completed", conclusion: "success" }],
    }, "wait"],
    [
      "checks other than CI's (a bot, a docs deploy) are not evidence that CI ran",
      {
        checks: [
          { name: "CodeRabbit", state: "SUCCESS", bucket: "pass" },
          { name: "Mintlify Deployment", state: "SUCCESS", bucket: "pass" },
        ],
      },
      "wait",
    ],
    [
      "a cancelled CI job is a rerun, though it failed ci-pass",
      { checks: [CI_PASS_FAILED, { name: "test-desktop (2)", state: "CANCELLED", bucket: "cancel" }] },
      "rerun",
    ],
    [
      "a timed-out CI run is a rerun, not fix work",
      { checks: [], workflowRuns: [{ id: 9, name: "CI", status: "completed", conclusion: "timed_out", attempt: 1 }] },
      "rerun",
    ],
    [
      "a job that stops again after its rerun is fix work",
      {
        checks: [CI_PASS_FAILED, { name: "test-desktop (2)", state: "TIMED_OUT", bucket: "fail", link: "https://github.com/o/r/actions/runs/9/job/1" }],
        workflowRuns: [{ id: 9, name: "CI", status: "completed", conclusion: "failure", attempt: 2 }],
      },
      "fix",
    ],
    [
      "a real failure beside a cancelled sibling is fix work",
      {
        checks: [
          CI_PASS_FAILED,
          { name: "test-desktop (1)", state: "FAILURE", bucket: "fail" },
          { name: "test-desktop (2)", state: "CANCELLED", bucket: "cancel" },
        ],
      },
      "fix",
    ],
    [
      "a stacked PR with no CI run is told to start one",
      {
        checks: [],
        pr: { state: "OPEN", isDraft: false, mergeStateStatus: "CLEAN", headRefOid: "abc1234567", headRefName: "fix(ci)-it's", baseRefName: "layer-1" },
      },
      "dispatch-ci",
    ],
    ["a base that moved without conflicts needs no rebase", { behindBy: 1 }, "merge"],
    [
      "a branch GitHub reports behind its base still merges",
      { pr: { state: "OPEN", isDraft: false, mergeStateStatus: "BEHIND", headRefOid: "abc1234567", baseRefName: "main" } },
      "merge",
    ],
    [
      "a conflict with the base needs a rebase first",
      { pr: { state: "OPEN", isDraft: false, mergeStateStatus: "DIRTY", headRefOid: "abc1234567", baseRefName: "main" }, threads: [thread(41)] },
      "rebase",
    ],
    ["held local commits are fix work", { localAhead: true }, "fix"],
    [
      "a person's comment since the last push is fix work",
      { issueComments: [{ id: 7, user: { login: "arul28" }, created_at: "2026-10-05T17:40:00Z", body: "also check X" }] },
      "fix",
    ],
    [
      "a bot that could not run is a notice, not fix work",
      { issueComments: [{ id: 8, user: { login: "cursor[bot]" }, created_at: "2026-10-05T17:40:00Z", body: "<h3>Bugbot couldn't run - usage limit reached</h3>" }] },
      "merge",
    ],
  ];
  for (const [label, overrides, expected] of cases) {
    assert.equal(poll(overrides).next, expected, label);
  }
  // The dispatch command is one shell word whatever the branch is called.
  const stacked = cases.find(([label]) => label.startsWith("a stacked PR"))[1];
  assert.equal(poll(stacked).ciDispatch, "gh workflow run ci.yml --ref 'fix(ci)-it'\\''s'");
});

test("the GraphQL fallback verifies the head, Actions app and CI suite across every page", () => {
  const sha = "abc1234567";
  const workflowRuns = [{ name: "CI", status: "completed", conclusion: "success", suiteId: 100 }];
  const gate = {
    __typename: "CheckRun", name: "ci-pass", id: 1, status: "COMPLETED", conclusion: "SUCCESS",
    check_suite: { id: 100, app: { slug: "github-actions" } },
  };
  const status = { __typename: "StatusContext", context: "docs", state: "SUCCESS" };
  function read(last, oid = sha, errors = []) {
    const checks = fetchGraphqlChecks("o", "r", sha, workflowRuns, (_, args) => {
      assert.ok(args.includes(`oid=${sha}`));
      const first = !args.includes("after=next");
      const contexts = {
        pageInfo: { hasNextPage: first, endCursor: "next" },
        nodes: first ? [status] : [last],
      };
      return JSON.stringify({ errors, data: { repository: { object: { oid, statusCheckRollup: { contexts } } } } });
    });
    return poll({ workflowRuns, checks });
  }
  assert.equal(read(gate).next, "merge");
  assert.equal(read({ ...gate, check_suite: { ...gate.check_suite, id: 101 } }).next, "wait");
  assert.equal(read({ ...gate, check_suite: { id: 100, app: { slug: "another-app" } } }).next, "wait");
  assert.equal(read({ ...status, context: gate.name }).next, "wait");
  assert.equal(read({ ...gate, status: "QUEUED", conclusion: null }).next, "wait");
  assert.equal(read({ ...gate, conclusion: "FAILURE" }).next, "fix");
  assert.throws(() => read(gate, "stale"), /verify the commit/);
  assert.throws(() => read(gate, sha, [{ message: "incomplete" }]), /verify the commit/);
});

test("only active optional reviews hold shipping, and a newer quota notice retires an old start", () => {
  const bot = { name: "CodeRabbit", state: "PENDING", bucket: "pending", updatedAt: "2026-10-05T17:31:00Z" };
  const active = { ...bot, description: "Review in progress" };
  const limited = { user: { login: "coderabbitai[bot]" }, created_at: "2026-10-05T17:32:00Z", body: "Review limit reached" };
  const run = (check, extra = {}) => poll({ checks: [CI_PASS, check], requiredChecks: [CI_PASS], ...extra });
  for (const check of [
    bot, { ...bot, state: "QUEUED" }, { ...bot, state: "STALE" },
    { ...bot, description: "Review rate limited" }, { ...bot, state: "IN_PROGRESS", description: "Review skipped" },
  ]) {
    assert.equal(run(check).next, "merge");
    assert.equal(run(check, { requiredChecks: [CI_PASS, check] }).next, "wait");
  }
  assert.equal(run(active).next, "wait");
  assert.equal(run(active, { issueComments: [limited] }).next, "merge");
  assert.equal(run(active, { issueComments: [limited], requiredChecks: null }).next, "wait");
  assert.equal(run(active, { issueComments: [{ ...limited, body: "0 remain after this review." }] }).next, "wait");
  assert.equal(run(active, { issueComments: [limited], threads: [thread(51)] }).next, "fix");
  assert.equal(run({ ...active, updatedAt: "2026-10-05T17:33:00Z" }, { issueComments: [limited] }).next, "wait");
  assert.equal(run({ ...bot, description: "Review paused" }).currentHeadBotNotices.length, 1);
});

test("Greptile start notices wait, and only a verified optional review can supersede a lagging check", () => {
  const user = { login: "greptile-apps[bot]" };
  const start = { user, created_at: "2026-10-05T17:31:00Z", body: "Greptile is reviewing this PR" };
  const review = { user, commit_id: "abc1234567", submitted_at: "2026-10-05T17:35:00Z", body: "Confidence Score: 5/5", state: "COMMENTED" };
  assert.equal(poll({ issueComments: [start] }).next, "wait");
  assert.equal(poll({ issueComments: [start], state: { lastPushAt: "2026-10-05T17:31:00.001Z" } }).next, "wait");
  for (const bucket of ["fail", "cancel", "skipping"]) {
    const blocked = poll({ requiredChecks: [CI_PASS, { name: "Greptile Review", bucket }] });
    assert.equal(blocked.next, "fix");
    assert.match(blocked.ciFailed[0].name, /Greptile Review/);
  }
  const preliminary = { ...review, body: start.body, submitted_at: start.created_at };
  assert.equal(poll({ reviews: [preliminary] }).next, "wait");
  assert.equal(poll({ reviews: [preliminary, review] }).next, "merge");
  assert.equal(poll({ reviews: [{ ...preliminary, commit_id: "prior" }] }).next, "merge");
  assert.equal(poll({ issueComments: [start], reviews: [review] }).next, "merge");
  assert.equal(poll({ issueComments: [start], reviews: [{ ...review, body: start.body }] }).next, "wait");
  assert.equal(poll({ issueComments: [start, { ...start, body: "Review limit reached", created_at: review.submitted_at }] }).next, "merge");
  assert.equal(poll({ issueComments: [start], requiredChecks: [CI_PASS], checks: [
    CI_PASS, { name: "Greptile Review", state: "PENDING", description: "Review paused", updatedAt: review.submitted_at },
  ] }).next, "merge");
  assert.equal(poll({ checks: [CI_PASS, { name: "Greptile Review", state: "FAILURE", bucket: "fail" }] }).next, "wait");
  assert.equal(poll({ checks: [CI_PASS, { name: "Greptile Review", state: "FAILURE", bucket: "fail" }], requiredChecks: [] }).next, "wait");
  const skipped = { name: "Greptile Review", state: "SKIPPED", bucket: "skipping" };
  assert.equal(poll({ checks: [CI_PASS, skipped], requiredChecks: null }).next, "wait");
  assert.equal(poll({ checks: [CI_PASS, skipped], requiredChecks: [] }).next, "merge");
  assert.equal(poll({ checks: [CI_PASS, skipped], requiredChecks: [CI_PASS, skipped] }).next, "fix");
  const [check] = normalizeRestChecks([{ app: { slug: "greptile-apps" }, name: "Greptile Review", started_at: start.created_at, status: "in_progress" }]);
  const data = { checks: [CI_PASS, check], reviews: [review], requiredChecks: [CI_PASS], nowMs: Date.parse(review.submitted_at) + 60_000 };
  assert.equal(poll({ ...data, nowMs: data.nowMs - 1 }).next, "wait");
  assert.equal(poll(data).next, "merge");
  assert.equal(poll({ ...data, requiredChecks: null }).next, "wait");
  assert.equal(poll({ ...data, requiredChecks: [CI_PASS, check] }).next, "wait");
  assert.equal(poll({ ...data, threads: [thread(81)] }).next, "fix");
  const failed = { ...data, checks: [CI_PASS_FAILED, check] };
  const interrupted = { ...data, checks: [{ ...CI_PASS, state: "CANCELLED", bucket: "cancel" }, check] };
  for (const requiredChecks of [null, [], [CI_PASS_FAILED, check]]) {
    assert.equal(poll({ ...failed, requiredChecks }).next, "wait");
    assert.equal(poll({ ...interrupted, requiredChecks }).next, "wait");
  }
  assert.equal(poll({ ...failed, requiredChecks: [CI_PASS_FAILED] }).next, "fix");
  assert.equal(poll({ ...interrupted, requiredChecks: [interrupted.checks[0]] }).next, "rerun");
  assert.equal(poll({ ...data, reviews: [{ ...review, commit_id: "older" }] }).next, "wait");
  assert.equal(poll({ ...data, checks: [CI_PASS, { ...check, startedAt: "2026-10-05T17:40:00Z" }] }).next, "wait");
  const sha = "a".repeat(40);
  const pr = { state: "OPEN", headRefOid: sha, baseRefName: "main",
    body: `<!-- greptile_comment --><!-- greptile_confidence_score:5 -->Last reviewed commit: [subject](https://github.com/o/r/commit/${sha})<!-- /greptile_comment -->` };
  assert.equal(poll({ ...data, pr, reviews: [] }).next, "wait");
  for (const body of ["", start.body + "\nConfidence Score: 5/5", "Confidence Score: 4/5"]) {
    assert.equal(poll({ ...data, pr, reviews: [{ ...review, body, commit_id: sha }] }).next, "wait");
  }
  assert.equal(poll({ ...data, pr, reviews: [{ ...review, commit_id: sha }] }).next, "merge");
});

test("a cancelled or timed-out job is reported apart from failures, with one rerun command per run", () => {
  const summary = poll({
    checks: [
      CI_PASS_FAILED,
      { name: "windows-foundation (ade-cli)", state: "TIMED_OUT", bucket: "fail", link: "https://github.com/o/r/actions/runs/123/job/456" },
      { name: "windows-foundation (desktop-sync)", state: "CANCELLED", bucket: "cancel", link: "https://github.com/o/r/actions/runs/123/job/457" },
    ],
  });
  assert.equal(summary.next, "rerun");
  assert.deepEqual(summary.ciFailed, []);
  assert.deepEqual(summary.ciInterrupted.map((entry) => entry.name), [
    "windows-foundation (ade-cli) (timed_out)",
    "windows-foundation (desktop-sync) (cancelled)",
  ]);
  assert.deepEqual(summary.ciReruns, ["gh run rerun 123 --failed"]);
});

const CODERABBIT_ARCH_REVIEW_BODY = [
  "<!-- coderabbit-ai-generated:v1 -->",
  "<!-- actionable-findings-layout:v1 -->",
  "",
  "## Review comments",
  "",
  "#### Architecture Findings",
  "",
  "<details>",
  "<summary>Major · The atomic lane writer hands a path to the search index…</summary>",
  "<!-- actionable-architecture-row:start -->",
  "<!-- severity:major -->",
  "<div><div class=\"badge\">Major</div>The atomic lane writer hands a path to the search index after its checked write has finished. A symlink replacement can escape the workspace.</div>",
  "<!-- actionable-architecture-row:end -->",
  "</details>",
  "",
  "<details>",
  "<summary>Trivial · Cold chat origin hint…</summary>",
  "<!-- actionable-architecture-row:start -->",
  "<!-- severity:trivial -->",
  "<div>Cold chat origin hint may warm asynchronously.</div>",
  "<!-- actionable-architecture-row:end -->",
  "</details>",
].join("\n");

test("parses CodeRabbit Architecture Findings rows with deterministic keys and dedupes across reviews", () => {
  const findings = parseOutsideDiffFindings(CODERABBIT_ARCH_REVIEW_BODY, 6423111874);
  assert.equal(findings.length, 2);
  assert.match(findings[0].key, /^cr-arch:[0-9a-f]{12}$/);
  assert.equal(findings[0].kind, "architecture");
  assert.equal(findings[0].severity, "major");
  assert.match(findings[0].title, /atomic lane writer/i);
  assert.equal(findings[1].severity, "trivial");

  // Repeat review on a newer commit produces the exact same key and dedupes cleanly.
  const first = {
    id: 6423020589,
    commit_id: "old0000001",
    user: { login: "coderabbitai[bot]" },
    state: "COMMENTED",
    submitted_at: "2026-10-05T17:10:00Z",
    body: CODERABBIT_ARCH_REVIEW_BODY,
  };
  const repeat = {
    ...first,
    id: 6423111874,
    commit_id: "abc1234567",
    submitted_at: "2026-10-05T17:40:00Z",
  };
  const open = poll({ reviews: [first, repeat] });
  assert.equal(open.next, "fix");
  assert.equal(open.reviewFindings.length, 2);
  assert.match(formatText(open), /\[architecture\/major\]/);

  // Marking both deterministic keys addressed clears fix work.
  const handled = poll({
    reviews: [first, repeat],
    state: { lastPushAt: PUSHED_AT, addressedReviewFindings: findings.map((f) => f.key) },
  });
  assert.equal(handled.reviewFindings.length, 0);
  assert.equal(handled.next, "merge");
});

test("separates current-head bot notices from historical notices in JSON and text output", () => {
  const summary = poll({
    reviews: [
      {
        id: 100,
        commit_id: "old0000001",
        user: { login: "coderabbitai[bot]" },
        state: "COMMENTED",
        submitted_at: "2026-10-05T17:00:00Z",
        body: "Your plan provides up to 2 included reviews per hour; 0 remain after this review.",
      },
      {
        id: 101,
        commit_id: "abc1234567",
        user: { login: "greptile-apps[bot]" },
        state: "COMMENTED",
        submitted_at: "2026-10-05T17:35:00Z",
        body: "Reviews paused on this PR.",
      },
    ],
    issueComments: [
      {
        id: 200,
        user: { login: "cursor[bot]" },
        created_at: "2026-10-05T17:05:00Z",
        body: "Bugbot couldn't run - usage limit reached",
      },
      {
        id: 201,
        user: { login: "devin-ai-integration[bot]" },
        created_at: "2026-10-05T17:40:00Z",
        body: [
          "<!-- This is an auto-generated comment: rate limited by devin -->",
          "> [!WARNING]",
          "> ## Review limit reached",
        ].join("\n"),
      },
    ],
  });
  assert.equal(summary.currentHeadBotNotices.length, 2);
  assert.deepEqual(
    summary.currentHeadBotNotices.map((n) => n.bot).sort(),
    ["devin-ai-integration[bot]", "greptile-apps[bot]"],
  );
  const devinNotice = summary.currentHeadBotNotices.find((n) => n.bot === "devin-ai-integration[bot]");
  assert.equal(devinNotice?.notice, "Review limit reached");
  assert.equal(summary.historicalBotNotices.length, 2);
  assert.deepEqual(
    summary.historicalBotNotices.map((n) => n.bot).sort(),
    ["coderabbitai[bot]", "cursor[bot]"],
  );
  const text = formatText(summary);
  assert.match(text, /bot notices \(current head\): 2/);
  assert.match(text, /bot notices \(historical\): 2/);
  assert.match(text, /coderabbitai\[bot\] \(old0000\)/);
});

test("parseArgs and parsePrRef validate PR selectors without guessing repo or branch numbers", () => {
  assert.deepEqual(parseArgs(["3497", "--json"]), { pr: "3497", statePath: null, text: false, help: false });
  assert.deepEqual(parseArgs(["#3497", "--text"]), { pr: "3497", statePath: null, text: true, help: false });
  assert.deepEqual(parseArgs(["--pr", "#3497"]), { pr: "3497", statePath: null, text: false, help: false });
  assert.deepEqual(parseArgs(["https://github.com/other/repo/pull/3497/files"]), {
    pr: "https://github.com/other/repo/pull/3497/files",
    statePath: null,
    text: false,
    help: false,
  });
  assert.equal(parseArgs(["--help"]).help, true);
  assert.throws(() => parseArgs(["--bogus"]), /Unknown option: --bogus/);
  assert.throws(() => parseArgs(["--pr"]), /--pr requires a value/);
  assert.throws(() => parseArgs(["--pr", "#"]), /--pr requires a PR number/);
  assert.throws(() => parseArgs(["--pr", "   "]), /--pr requires a value/);
  assert.throws(() => parseArgs(["--pr", "--text"]), /--pr requires a value/);
  assert.throws(() => parseArgs(["--state"]), /--state requires a value/);
  assert.throws(() => parseArgs(["3497", "--pr", "9"]), /PR specified more than once/);

  assert.deepEqual(parsePrRef("https://github.com/other/repo/pull/42/files"), {
    kind: "url",
    owner: "other",
    repo: "repo",
    number: "42",
  });
  assert.deepEqual(parsePrRef("#3497"), { kind: "number", number: "3497" });
  assert.deepEqual(parsePrRef("feat-v2"), { kind: "other", raw: "feat-v2" });
  assert.deepEqual(parsePrRef(null), { kind: "branch" });
});

const GREPTILE_OUTSIDE_DIFF_COMMENT = [
  "<!-- greptile_outside_diff -->",
  "",
  "<h3>Comments Outside Diff</h3>",
  "",
  "These findings could not be posted inline.",
  "",
  '- <img alt="P2" src="https://greptile-static-assets.s3.amazonaws.com/badges/p2.svg?v=9" align="top">&nbsp;**Cross\\-project writes lose coverage** `apps/desktop/src/renderer/state/appStore.test.ts:1358` <a href="https://github.com/arul28/ade/blob/1496ed3c/apps/desktop/src/renderer/state/appStore.test.ts#L1355-L1358">▶</a>',
  "",
  "  Deleting this test removes coverage.",
].join("\n");

test("parses Greptile outside-diff issue comments as fix work and clears when resolved", () => {
  const findings = parseGreptileOutsideDiffFindings(GREPTILE_OUTSIDE_DIFF_COMMENT, 6902865353);
  assert.equal(findings.length, 1);
  assert.match(findings[0].key, /^greptile-out:[0-9a-f]{12}$/);
  assert.equal(findings[0].severity, "p2");
  assert.equal(findings[0].title, "Cross-project writes lose coverage");
  assert.equal(findings[0].path, "apps/desktop/src/renderer/state/appStore.test.ts");
  assert.equal(findings[0].line, 1358);

  const open = poll({
    issueComments: [{
      id: 6902865353,
      user: { login: "greptile-apps[bot]" },
      created_at: "2026-10-05T17:00:00Z",
      updated_at: "2026-10-05T17:40:00Z",
      body: GREPTILE_OUTSIDE_DIFF_COMMENT,
    }],
  });
  assert.equal(open.next, "fix");
  assert.equal(open.reviewFindings.length, 1);

  const handled = poll({
    issueComments: [{
      id: 6902865353,
      user: { login: "greptile-apps[bot]" },
      created_at: "2026-10-05T17:00:00Z",
      body: GREPTILE_OUTSIDE_DIFF_COMMENT,
    }],
    state: { lastPushAt: PUSHED_AT, addressedReviewFindings: [findings[0].key] },
  });
  assert.equal(handled.reviewFindings.length, 0);
  assert.equal(handled.next, "merge");

  const cleared = parseGreptileOutsideDiffFindings(
    "<!-- greptile_outside_diff -->\n\n<h3>Comments Outside Diff</h3>\n\nNo findings outside the diff remain.",
    6902865353,
  );
  assert.deepEqual(cleared, []);

  // Adversarial cases: fenced code diff lines AND `# heading` inside fenced code,
  // two same-title findings in one file, quoting the resolved sentence,
  // host:port in title, shifting line numbers, and non-Greptile / human authors.
  const tricky = [
    "<!-- greptile_outside_diff -->",
    "<h3>Comments Outside Diff</h3>",
    '- <img alt="P1" src="x">&nbsp;**UI logs `127.0.0.1:18765` and "No findings outside the diff remain." too early** `scripts/ship-poll.mjs:153` <a href="https://github.com/arul28/DAEX/blob/abcdef0/scripts/ship-poll.mjs#L153">▶</a>',
    "  First location leaks token.",
    "  ```bash",
    "  ~~~",
    "  # Validate the input",
    "  - const oldLine = true;",
    "  ````",
    '- <img alt="P2" src="x">&nbsp;**UI logs `127.0.0.1:18765` and "No findings outside the diff remain." too early** `scripts/ship-poll.mjs:290` <a href="https://github.com/arul28/DAEX/blob/abcdef0/scripts/ship-poll.mjs#L290">▶</a>',
    "  Second distinct location drops retry.",
    "  ~~~yaml",
    "  ```",
    "  - nested: true",
    "  ~~~",
    "## Unrelated Footer",
    "- Footnote bullet",
  ].join("\n");
  const parsedTricky = parseGreptileOutsideDiffFindings(tricky, 999);
  assert.equal(parsedTricky.length, 2);
  assert.equal(parsedTricky[0].path, "scripts/ship-poll.mjs");
  assert.equal(parsedTricky[0].line, 153);
  assert.equal(parsedTricky[0].severity, "p1");
  assert.equal(parsedTricky[1].line, 290);
  assert.notEqual(parsedTricky[0].key, parsedTricky[1].key);
  // Shifting line number keeps the same deterministic key.
  const shifted = parseGreptileOutsideDiffFindings(tricky.replaceAll("153", "160"), 999);
  assert.equal(shifted[0].key, parsedTricky[0].key);
  // Non-Greptile bots and human accounts named `greptile-*` cannot inject Greptile findings,
  // while genuine `greptile-apps[bot]` review bodies ARE parsed.
  const nonGreptile = poll({
    reviews: [{ id: 55, user: { login: "coderabbitai[bot]" }, state: "COMMENTED", submitted_at: "2026-10-05T17:40:00Z", body: tricky }],
    issueComments: [
      { id: 56, user: { login: "coderabbitai[bot]" }, created_at: "2026-10-05T17:40:00Z", body: tricky },
      { id: 57, user: { login: "greptile-helper" }, created_at: "2026-10-05T17:20:00Z", body: tricky },
    ],
  });
  assert.equal(nonGreptile.reviewFindings.length, 0);
  const greptileReview = poll({
    reviews: [{ id: 58, user: { login: "greptile-apps[bot]" }, state: "COMMENTED", submitted_at: "2026-10-05T17:40:00Z", body: tricky }],
  });
  assert.equal(greptileReview.reviewFindings.length, 2);
  // Identical findings at different lines across comments stay distinct,
  // while same-line duplicates dedupe even when one comment has 2 bullets and another has 1.
  const crossComment = poll({
    issueComments: [
      { id: 59, user: { login: "greptile-apps[bot]" }, created_at: "2026-10-05T17:35:00Z", body: "<!-- greptile_outside_diff -->\n- **Missing guard** `src/a.ts:10`\n- **Missing guard** `src/a.ts:80`" },
      { id: 60, user: { login: "greptile-apps[bot]" }, created_at: "2026-10-05T17:36:00Z", body: "<!-- greptile_outside_diff -->\n- **Missing guard** `src/a.ts:10`" },
    ],
  });
  assert.equal(crossComment.reviewFindings.length, 2);
  assert.notEqual(crossComment.reviewFindings[0].key, crossComment.reviewFindings[1].key);
  assert.match(formatText(open), /\[outside-diff\/p2\]/);
});

test("surfaces degraded review-bot check notices cleanly while avoiding false positives and walkthrough clobbering", () => {
  const summary = poll({
    checks: [
      CI_PASS,
      { name: "CodeRabbit", state: "SUCCESS", bucket: "pass", description: "Review rate limited", updatedAt: "2026-10-05T17:41:00Z" },
      { name: "Greptile Review", state: "SUCCESS", bucket: "pass", description: "Reviewed rate limit handling — 10 remaining tasks; 12 files reviewed." },
      { name: "Codex", state: "SUCCESS", bucket: "pass", description: "Review skipped: 153 files exceed the limit of 100" },
      { name: "Cursor Bugbot", state: "SUCCESS", bucket: "pass", description: "Bugbot couldn't run - usage limit reached" },
      { name: "Devin Review", state: "SUCCESS", bucket: "pass", description: "Review limit reached" },
    ],
    issueComments: [
      { id: 301, user: { login: "cursor[bot]" }, created_at: "2026-10-05T17:39:00Z", body: "Bugbot couldn't run - usage limit reached" },
      { id: 302, user: { login: "my-codex-helper[bot]" }, created_at: "2026-10-05T17:39:00Z", body: "rate-limit notice from custom helper" },
      { id: 303, user: { login: "devin-ai-integration[bot]" }, created_at: "2026-10-05T17:39:00Z", body: "Review limit reached" },
    ],
  });
  assert.equal(summary.next, "merge");
  // Cursor Bugbot & Devin Review checks dedupe against cursor[bot] & devin-ai-integration[bot],
  // Greptile normal text is ignored, and custom my-codex-helper[bot] does not suppress Codex.
  assert.deepEqual(
    summary.currentHeadBotNotices.map((n) => n.bot).sort(),
    ["CodeRabbit", "Codex", "cursor[bot]", "devin-ai-integration[bot]", "my-codex-helper[bot]"],
  );
  const cr = summary.currentHeadBotNotices.find((n) => n.bot === "CodeRabbit");
  assert.equal(cr?.source, "check");
  assert.equal(cr?.at, "2026-10-05T17:41:00Z");
  assert.equal(cr?.commitId, "abc1234567");
  assert.match(formatText(summary), /CodeRabbit \[check: SUCCESS\]: Review rate limited/);

  // CodeRabbit editing its walkthrough after a review must NOT hide the review's notice.
  const withWalkthroughEdit = poll({
    reviews: [{
      id: 400,
      commit_id: "abc1234567",
      user: { login: "coderabbitai[bot]" },
      state: "COMMENTED",
      submitted_at: "2026-10-05T17:35:00Z",
      body: "Your plan provides up to 2 included reviews per hour; 0 remain after this review.",
    }],
    issueComments: [{
      id: 401,
      user: { login: "coderabbitai[bot]" },
      created_at: "2026-10-05T17:31:00Z",
      updated_at: "2026-10-05T17:45:00Z",
      body: "<!-- walkthrough_start -->\nSummary of changes",
    }],
  });
  assert.equal(withWalkthroughEdit.currentHeadBotNotices.length, 1);
  assert.match(withWalkthroughEdit.currentHeadBotNotices[0].notice, /0 remain/);

  // CodeRabbit's sticky comment carrying BOTH summarize and rate-limited/skip markers stays visible
  // even when skip-review prose does not match BOT_NOTICE keywords.
  const combinedRateLimited = poll({
    issueComments: [{
      id: 404,
      user: { login: "coderabbitai[bot]" },
      created_at: "2026-10-05T17:31:00Z",
      updated_at: "2026-10-05T17:46:00Z",
      body: "<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\n<!-- This is an auto-generated comment: skip review by coderabbit.ai -->\n> Skipped by configuration.",
    }],
  });
  assert.equal(combinedRateLimited.currentHeadBotNotices.length, 1);
  assert.match(combinedRateLimited.currentHeadBotNotices[0].notice, /Skipped by configuration/);

  // A later skip notice is NOT suppressed by an earlier clean review on the same head.
  const laterNoticeAfterClean = poll({
    reviews: [{
      id: 405,
      commit_id: "abc1234567",
      user: { login: "cursor[bot]" },
      state: "COMMENTED",
      submitted_at: "2026-10-05T17:36:00Z",
      body: "Bugbot reviewed your changes and found no bugs.",
    }],
    issueComments: [{
      id: 406,
      user: { login: "cursor[bot]" },
      created_at: "2026-10-05T17:42:00Z",
      body: "Bugbot couldn't run - usage limit reached",
    }],
  });
  assert.equal(laterNoticeAfterClean.currentHeadBotNotices.length, 1);

  // Editing an old pre-push failure comment after a clean current-head review does not resurrect it.
  const notResurrected = poll({
    reviews: [{
      id: 402,
      commit_id: "abc1234567",
      user: { login: "cursor[bot]" },
      state: "COMMENTED",
      submitted_at: "2026-10-05T17:36:00Z",
      body: "Bugbot reviewed your changes and found no bugs.",
    }],
    issueComments: [{
      id: 403,
      user: { login: "cursor[bot]" },
      created_at: "2026-10-05T16:00:00Z",
      updated_at: "2026-10-05T17:45:00Z",
      body: "Bugbot couldn't run - usage limit reached",
    }],
  });
  assert.deepEqual(notResurrected.currentHeadBotNotices, []);
});

test("normalizeRestChecks preserves independent same-named checks and queued reruns; UNKNOWN mergeability waits", () => {
  const checks = normalizeRestChecks([
    { id: 10, name: "External", status: "completed", conclusion: "failure", started_at: "2026-10-05T17:31:00Z", app: { id: 1 }, check_suite: { id: 100 } },
    { id: 11, name: "External", status: "completed", conclusion: "success", started_at: "2026-10-05T17:32:00Z", app: { id: 2 }, check_suite: { id: 101 } },
    { id: 20, name: "test-desktop (1)", status: "completed", conclusion: "failure", started_at: "2026-10-05T17:31:00Z", app: { id: 9 }, check_suite: { id: 200 } },
    { id: 25, name: "test-desktop (1)", status: "queued", conclusion: null, started_at: null, app: { id: 9 }, check_suite: { id: 200 } },
  ], [
    { context: "ci-pass", state: "success", description: "all green" },
  ]);
  assert.equal(checks.filter((c) => c.name === "External").length, 2);
  const rerun = checks.find((c) => c.name === "test-desktop (1)");
  assert.equal(rerun?.bucket, "pending");
  const polled = poll({ checks });
  assert.equal(polled.next, "wait");
  assert.equal(polled.ciFailed.some((c) => c.name === "External"), true);

  // UNKNOWN mergeability or mergeable: null defers merge and mark-ready.
  const unknownOpen = poll({
    pr: { state: "OPEN", isDraft: false, mergeable: null, mergeStateStatus: "UNKNOWN", headRefOid: "abc1234567", baseRefName: "main" },
  });
  assert.equal(unknownOpen.next, "wait");
  assert.match(formatText(unknownOpen), /mergeability computing/);
  const unknownDraft = poll({
    pr: { state: "OPEN", isDraft: true, mergeable: null, mergeStateStatus: "UNKNOWN", headRefOid: "abc1234567", baseRefName: "main" },
  });
  assert.equal(unknownDraft.next, "wait");

  // Stale completed check runs stay pending (matching `gh pr checks`) so they never trigger merge.
  const staleChecks = normalizeRestChecks([
    { id: 30, name: "ci-pass", status: "completed", conclusion: "success", started_at: "2026-10-05T17:31:00Z", app: { id: 9 }, check_suite: { id: 300 } },
    { id: 31, name: "test-desktop (2)", status: "completed", conclusion: "stale", started_at: "2026-10-05T17:31:00Z", app: { id: 9 }, check_suite: { id: 300 } },
  ], []);
  assert.equal(staleChecks.find((c) => c.name === "test-desktop (2)")?.bucket, "pending");
  assert.equal(poll({ checks: staleChecks }).next, "wait");

  // Replaced workflow suite supersedes older failed suite of the SAME workflow_id,
  // while two distinct workflows sharing display name "CI" keep independent failures
  // and an independent running review-bot suite stays visible.
  const suiteChecks = normalizeRestChecks(
    [
      { id: 40, name: "ci-pass", status: "completed", conclusion: "failure", app: { id: 9 }, check_suite: { id: 401 } },
      { id: 41, name: "ci-pass", status: "completed", conclusion: "success", app: { id: 9 }, check_suite: { id: 402 } },
      { id: 44, name: "ci-pass", status: "completed", conclusion: "failure", app: { id: 9 }, check_suite: { id: 403 } },
      { id: 42, name: "Greptile Review", status: "in_progress", conclusion: null, app: { id: 77 }, check_suite: { id: 501 } },
      { id: 43, name: "Greptile Review", status: "completed", conclusion: "success", app: { id: 77 }, check_suite: { id: 502 } },
      {
        id: 45,
        name: "CodeRabbit",
        status: "completed",
        conclusion: "success",
        app: { id: 88 },
        check_suite: { id: 601 },
        output: { title: "A".repeat(310), summary: `${"x".repeat(210)} Review rate limited on this head` },
      },
    ],
    [],
    [
      { id: 1, workflowId: 10, name: "CI", suiteId: 401, status: "completed", conclusion: "failure", createdAt: "2026-10-05T17:30:00Z" },
      { id: 2, workflowId: 10, name: "CI", suiteId: 402, status: "completed", conclusion: "success", createdAt: "2026-10-05T17:40:00Z" },
      { id: 3, workflowId: 20, name: "CI", suiteId: 403, status: "completed", conclusion: "failure", createdAt: "2026-10-05T17:35:00Z" },
    ],
  );
  const suitePoll = poll({ checks: suiteChecks });
  assert.equal(suitePoll.ciFailed.length, 1);
  assert.deepEqual(suitePoll.pendingReviewBots, ["Greptile Review"]);
  assert.equal(suitePoll.currentHeadBotNotices.some((n) => n.bot === "CodeRabbit" && /Review rate limited/.test(n.notice)), true);
  assert.equal(suitePoll.next, "wait");

  // Merged PRs do not print "(mergeability computing)".
  const mergedUnknown = poll({
    pr: { state: "MERGED", isDraft: false, mergeable: null, mergeStateStatus: "UNKNOWN", headRefOid: "abc1234567", baseRefName: "main" },
  });
  assert.equal(mergedUnknown.next, "merged");
  assert.doesNotMatch(formatText(mergedUnknown), /mergeability computing/);

  // BLOCKED exposes mergeStateStatus explicitly for branch-protection policy.
  const blocked = poll({
    pr: { state: "OPEN", isDraft: false, mergeable: true, mergeStateStatus: "BLOCKED", headRefOid: "abc1234567", baseRefName: "main" },
  });
  assert.equal(blocked.mergeStateStatus, "BLOCKED");
  assert.equal(blocked.next, "merge");
  assert.match(formatText(blocked), /blocked by branch protection/);

  // Conflicting prints "(conflicts with base)" rather than "(behind base)".
  const dirty = poll({
    pr: { state: "OPEN", isDraft: false, mergeable: false, mergeStateStatus: "DIRTY", headRefOid: "abc1234567", baseRefName: "main" },
  });
  assert.equal(dirty.next, "rebase");
  assert.match(formatText(dirty), /\(conflicts with base\)/);
  assert.doesNotMatch(formatText(dirty), /\(behind base\)/);

  const behind = poll({
    pr: { state: "OPEN", isDraft: false, mergeable: true, mergeStateStatus: "BEHIND", headRefOid: "abc1234567", baseRefName: "main" },
  });
  assert.match(formatText(behind), /\(behind base\)/);
});
