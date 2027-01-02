/**
 * What is around DAEX Verify in the browser preview (`?mockVerify=`, see `browserMockVerify.ts`): the
 * computer that has the repositories, their secrets, the chats of a review, and Verify's own comments
 * and check on every pull request.
 */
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
    // The last one is on no computer, so turning it on has to say what is missing.
    return { ...project, copies: index === repos.length - 1 ? [] : [{ projectId: project.id, machineKey: "mock-machine", checkoutId: `mock-${name}`, rootPath: `/Users/demo/Projects/${name}`, isMain: true, lastSeenAt: Date.now() }] };
  });
  ade.project.accountList = async () => ({ state: "ready", projects });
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
      sessionId: args.sessionId, verifyRunId: String(args.sessionId).replace(/-[a-z]+$/, ""), laneId: "lane-main", provider: "claude", model: "sonnet", modelId: "anthropic/claude-sonnet-5-6", status: "ended",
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
    // Somebody who copies the marker stays a comment like any other.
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
  chats(ade);
  ade.projectSecrets = { ...ade.projectSecrets, list: async () => ({ secrets: ["DEMO_API_KEY", "TEST_DATABASE_URL", "STRIPE_TEST_KEY"].map((name) => ({ name, createdAt: at(9_000), updatedAt: at(900), valueLength: 24, storage: "account" })) }) };
  if (review) pullRequests(ade, review.run, review.findings);
}
