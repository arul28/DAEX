import assert from "node:assert/strict";
import test from "node:test";

import { formatText, parseArgs, parseGreptileOutsideDiffFindings, parseOutsideDiffFindings, summarizePoll } from "./ship-poll.mjs";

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
const CI_PASS = { name: "ci-pass", state: "SUCCESS", bucket: "pass" };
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

test("parseArgs accepts --json, positional PR refs, and --help while rejecting unknown flags", () => {
  assert.deepEqual(parseArgs(["3497", "--json"]), { pr: "3497", statePath: null, text: false, help: false });
  assert.deepEqual(parseArgs(["#3497", "--text"]), { pr: "3497", statePath: null, text: true, help: false });
  assert.deepEqual(parseArgs(["https://github.com/arul28/ADE/pull/3497"]), {
    pr: "https://github.com/arul28/ADE/pull/3497",
    statePath: null,
    text: false,
    help: false,
  });
  assert.equal(parseArgs(["--help"]).help, true);
  assert.throws(() => parseArgs(["--bogus"]), /Unknown option: --bogus/);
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
});

test("surfaces green review-bot check statuses whose description says rate limited or skipped", () => {
  const summary = poll({
    checks: [
      CI_PASS,
      { name: "CodeRabbit", state: "SUCCESS", bucket: "pass", description: "Review rate limited" },
      { name: "Greptile Review", state: "SUCCESS", bucket: "pass", description: "Base review — 12 files reviewed, 0 comments added." },
    ],
  });
  assert.equal(summary.next, "merge");
  assert.equal(summary.currentHeadBotNotices.length, 1);
  assert.equal(summary.currentHeadBotNotices[0].bot, "CodeRabbit");
  assert.equal(summary.currentHeadBotNotices[0].source, "check");
  assert.match(summary.currentHeadBotNotices[0].notice, /Review rate limited/);
  assert.match(formatText(summary), /bot notices \(current head\): 1[\s\S]*CodeRabbit: Review rate limited/);
});
