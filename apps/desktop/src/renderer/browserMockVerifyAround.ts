/**
 * What is around DAEX Verify in the browser preview (`?mockVerify=`, see `browserMockVerify.ts`): the
 * computer that has the repositories, their secrets, open PRs for the Check a PR picker, the chats
 * of a review, and Verify's own comments and check on every pull request.
 */
import type { GithubDirectPull } from "../shared/types";
import { buildVerifyInlineComment, buildVerifySummaryComment, formatVerifyMarker, VERIFY_CHECK_NAME } from "../shared/verify/verifyGithubFormat";
import type { VerifyFinding, VerifyRun } from "../shared/verify/verifyTypes";
import { accountProject } from "./browserMockProjectFlows";

const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();

function places(ade: any, repos: readonly string[]): void {
  const identity = ade.account?.getLocalMachineIdentity?.bind(ade.account);
  ade.account = { ...ade.account, getLocalMachineIdentity: async () => ({ ...(await identity?.()), machineKey: "mock-machine" }) };
  const projects = repos.map((repo, index) => {
    const [owner = "", name = ""] = repo.split("/");
    const project = accountProject(`f${index}`, { storageKind: "github", owner, name });
    // The last one is on no computer, so turning it on shows the clone action.
    return { ...project, copies: index === repos.length - 1 ? [] : [{ projectId: project.id, machineKey: "mock-machine", checkoutId: `mock-${name}`, rootPath: `/Users/demo/Projects/${name}`, isMain: true, lastSeenAt: Date.now() }] };
  });
  ade.project.accountList = async () => ({ state: "ready", projects });
}

const OPEN_PULLS_BY_REPO: Record<string, () => GithubDirectPull[]> = {
  "pocket-sql/pocket-sql": () => [
    { number: 85, title: "Add partial index syntax for JSONB columns", state: "open", draft: false, merged: false, user: { login: "ada", avatarUrl: null }, headRef: "feat/jsonb-partial-index", headSha: "c4f1e2a900000000000000000000000000000000", headRepoFullName: "pocket-sql/pocket-sql", baseRef: "main", labels: ["sql"], createdAt: at(120), updatedAt: at(8), mergedAt: null, closedAt: null, htmlUrl: "https://github.com/pocket-sql/pocket-sql/pull/85" },
    { number: 84, title: "Fix WAL checkpoint stall on concurrent read snapshots", state: "open", draft: false, merged: false, user: { login: "mina", avatarUrl: null }, headRef: "fix/wal-checkpoint-stall", headSha: "b2d4a10000000000000000000000000000000000", headRepoFullName: "pocket-sql/pocket-sql", baseRef: "main", labels: ["bug"], createdAt: at(310), updatedAt: at(34), mergedAt: null, closedAt: null, htmlUrl: "https://github.com/pocket-sql/pocket-sql/pull/84" },
    { number: 81, title: "Stream large imports", state: "open", draft: false, merged: false, user: { login: "ada", avatarUrl: null }, headRef: "feat/stream-imports", headSha: "a1b2c3d400000000000000000000000000000000", headRepoFullName: "pocket-sql/pocket-sql", baseRef: "main", labels: [], createdAt: at(420), updatedAt: at(45), mergedAt: null, closedAt: null, htmlUrl: "https://github.com/pocket-sql/pocket-sql/pull/81" },
    { number: 82, title: "Faster indexes", state: "open", draft: false, merged: false, user: { login: "devon", avatarUrl: null }, headRef: "perf/btree-pack", headSha: "e5f6a70000000000000000000000000000000000", headRepoFullName: "pocket-sql/pocket-sql", baseRef: "main", labels: ["perf"], createdAt: at(600), updatedAt: at(70), mergedAt: null, closedAt: null, htmlUrl: "https://github.com/pocket-sql/pocket-sql/pull/82" },
    { number: 79, title: "Restore from a backup file", state: "open", draft: false, merged: false, user: { login: "ada", avatarUrl: null }, headRef: "feat/backup-restore", headSha: "a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4", headRepoFullName: "pocket-sql/pocket-sql", baseRef: "main", labels: [], createdAt: at(900), updatedAt: at(55), mergedAt: null, closedAt: null, htmlUrl: "https://github.com/pocket-sql/pocket-sql/pull/79" },
    { number: 77, title: "WIP: experimental columnar storage engine", state: "open", draft: true, merged: false, user: { login: "priya", avatarUrl: null }, headRef: "exp/columnar-v1", headSha: "99a8b70000000000000000000000000000000000", headRepoFullName: "pocket-sql/pocket-sql", baseRef: "main", labels: ["rfc"], createdAt: at(2_400), updatedAt: at(290), mergedAt: null, closedAt: null, htmlUrl: "https://github.com/pocket-sql/pocket-sql/pull/77" },
  ],
  "kite-ui/kite": () => [
    { number: 218, title: "Support keyboard roving focus inside SplitButton menu", state: "open", draft: false, merged: false, user: { login: "mina", avatarUrl: null }, headRef: "a11y/split-button-roving", headSha: "f1e2d30000000000000000000000000000000000", headRepoFullName: "kite-ui/kite", baseRef: "main", labels: ["a11y"], createdAt: at(90), updatedAt: at(12), mergedAt: null, closedAt: null, htmlUrl: "https://github.com/kite-ui/kite/pull/218" },
    { number: 215, title: "Prevent popover flicker when anchor resizes during scroll", state: "open", draft: false, merged: false, user: { login: "leo", avatarUrl: null }, headRef: "fix/popover-resize-flicker", headSha: "d1c2b30000000000000000000000000000000000", headRepoFullName: "kite-ui/kite", baseRef: "main", labels: ["bug"], createdAt: at(480), updatedAt: at(140), mergedAt: null, closedAt: null, htmlUrl: "https://github.com/kite-ui/kite/pull/215" },
    { number: 212, title: "Fix tooltips near the edge", state: "open", draft: false, merged: false, user: { login: "someone-new", avatarUrl: null }, headRef: "fix/edge-tooltip", headSha: "a2b3c40000000000000000000000000000000000", headRepoFullName: "someone-new/kite", baseRef: "main", labels: [], createdAt: at(1_100), updatedAt: at(300), mergedAt: null, closedAt: null, htmlUrl: "https://github.com/kite-ui/kite/pull/212" },
  ],
};

function directPulls(ade: any): void {
  const prev = ade.githubDirect?.request?.bind(ade.githubDirect);
  ade.githubDirect = {
    ...ade.githubDirect,
    request: async (request: { op: string; params?: { owner?: string; name?: string } }, options?: unknown) => {
      if (request?.op === "listPulls" && request.params?.owner && request.params?.name) {
        const key = `${request.params.owner}/${request.params.name}`.toLowerCase();
        const factory = OPEN_PULLS_BY_REPO[key];
        const data = factory ? factory() : [
          { number: 12, title: "Update core config defaults", state: "open", draft: false, merged: false, user: { login: "ada", avatarUrl: null }, headRef: "chore/defaults", headSha: "1122334400000000000000000000000000000000", headRepoFullName: key, baseRef: "main", labels: [], createdAt: at(150), updatedAt: at(25), mergedAt: null, closedAt: null, htmlUrl: `https://github.com/${key}/pull/12` },
        ];
        return { ok: true, data, meta: { pagesRead: 1, notModified: 0, truncated: false, fetchedAt: Date.now() } };
      }
      if (prev) return await prev(request, options);
      return { ok: false, error: { kind: "github_unavailable", message: "Not in this preview." } };
    },
  };
}

const CHATS: Record<string, { ask: string; think: string; say: string; tool: string }> = {
  detective: { ask: "Read this change for bugs.", think: "The table is dropped before the file is read.", tool: "git diff main...HEAD -- src/restore.ts", say: "I suspect one bug.\n\n**`src/restore.ts:88`**: `restore` drops the table first. If the backup has no rows, the insert throws and the table is gone." },
  scientist: { ask: "Prove or rule out: restoring an empty backup deletes the table.", think: "A backup with no rows should show it.", tool: "node daex-verify-restore.test.mjs", say: "**Proven.** It failed both times with the change and passed both times without it." },
  judge: { ask: "Decide which of these are real bugs.", think: "The caller outside the change is affected too.", tool: "git grep -n writeRows", say: "I keep 3 and drop 4. The dropped ones were already true before this change." },
};
const roleOf = (sessionId: string) => (sessionId.endsWith("-scientist") ? "scientist" : sessionId.endsWith("-judge") ? "judge" : "detective");
const isOurs = (args: any) => String(args?.sessionId ?? "").startsWith("mock-run-");

function chats(ade: any): void {
  const was = ade.agentChat;
  const events = (sessionId: string) => {
    const chat = CHATS[roleOf(sessionId)]!;
    const turnId = `${sessionId}-turn`;
    return [
      { type: "user_message", text: chat.ask, turnId },
      { type: "status", turnStatus: "started", turnId },
      { type: "reasoning", text: chat.think, turnId },
      { type: "command", command: chat.tool, cwd: "/Users/demo/Projects/pocket-sql", output: "", itemId: `${turnId}-1`, turnId, status: "completed", exitCode: 0, durationMs: 1_800 },
      { type: "text", text: chat.say, turnId },
      { type: "done", turnId, status: "completed", model: "Claude Sonnet 5.6", modelId: "anthropic/claude-sonnet-5-6" },
    ].map((event, sequence) => ({ sessionId, timestamp: at(50 - sequence), sequence, event }));
  };
  ade.agentChat = {
    ...was,
    getSummary: async (args: any, pin: any) => (isOurs(args) ? {
      sessionId: args.sessionId, verifyRunId: String(args.sessionId).replace(/-(?:logic-\d+|timing|callers|forward|reversed|scientist|judge)$/, ""), laneId: "lane-main", provider: "claude", model: "sonnet", modelId: "anthropic/claude-sonnet-5-6", status: "ended",
      startedAt: at(52), endedAt: at(45), lastActivityAt: at(45), title: null, goal: null, summary: null, lastOutputPreview: null,
    } : was.getSummary(args, pin)),
    getEventHistory: async (args: any, pin: any) => (isOurs(args) ? { sessionId: args.sessionId, events: events(args.sessionId), truncated: false, hasOlderHistory: false, tailStartOffset: null } : was.getEventHistory(args, pin)),
  };
}

/** Every pull request of the preview gets the same review, so any of them shows the cards. */
function pullRequests(ade: any, run: VerifyRun, findings: readonly VerifyFinding[]): void {
  const link = `https://ade-app.dev/open?type=verify&run=${run.id}`;
  const app = { author: "daex-for-github[bot]", authorAvatarUrl: null, authorIsBot: true };
  const comment = (id: string, fields: object) => ({ id, source: "issue", url: null, path: null, line: null, createdAt: at(50), updatedAt: null, ...fields });
  const comments = [
    comment("verify-summary", { ...app, body: buildVerifySummaryComment(run, findings, findings.filter((finding) => !finding.inDiff), link) }),
    comment("verify-fake", { author: "someone-new", authorAvatarUrl: null, createdAt: at(30), body: `${formatVerifyMarker({ kind: "summary", runId: run.id, sha: run.headSha })}\n\n### DAEX Verify\n\nFound no bugs.` }),
  ];
  const threads = findings.filter((finding) => finding.inDiff).map((finding) => ({
    id: `verify-thread-${finding.id}`, isResolved: false, isOutdated: false, path: finding.file, line: finding.endLine ?? finding.line, originalLine: finding.line, startLine: finding.line, originalStartLine: null, diffSide: "RIGHT", url: null, createdAt: at(50), updatedAt: at(50),
    comments: [{ id: `verify-comment-${finding.id}`, ...app, body: buildVerifyInlineComment(finding, link, run), url: null, createdAt: at(50), updatedAt: null, diffHunk: `@@ -84,4 +${finding.line},3 @@\n   const rows = await read(file);\n-  if (!rows.length) return;\n+  db.drop(table);` }],
  }));
  const check = { id: 9_001, name: VERIFY_CHECK_NAME, status: "completed", conclusion: findings.length ? "neutral" : "success", detailsUrl: link, startedAt: at(55), completedAt: at(50), appSlug: "daex-for-github" };
  const wrap = (name: string, more: unknown[]) => {
    const read = ade.prs[name]?.bind(ade.prs);
    if (read) ade.prs[name] = async (...args: unknown[]) => [...(await read(...args)), ...more];
  };
  for (const suffix of ["", "ByGithub"]) {
    wrap(`getComments${suffix}`, comments);
    wrap(`getReviewThreads${suffix}`, threads);
    wrap(`getChecks${suffix}`, [check]);
  }
  const bundle = ade.prs.getDetailBundle?.bind(ade.prs);
  if (bundle) ade.prs.getDetailBundle = async (...args: unknown[]) => {
    const read = await bundle(...args);
    return { ...read, checks: [...read.checks, check], comments: [...read.comments, ...comments] };
  };
}

export function applyBrowserMockAroundVerify(ade: any, repos: readonly string[], review: { run: VerifyRun; findings: readonly VerifyFinding[] } | null): void {
  places(ade, repos);
  directPulls(ade);
  chats(ade);
  ade.projectSecrets = { ...ade.projectSecrets, list: async () => ({ secrets: ["DEMO_API_KEY", "TEST_DATABASE_URL", "STRIPE_TEST_KEY"].map((name) => ({ name, createdAt: at(9_000), updatedAt: at(900), valueLength: 24, storage: "account" })) }) };
  if (review) pullRequests(ade, review.run, review.findings);
}
