import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openFreshKvDb } from "../../../test/freshKvDb";

const mockGit = vi.hoisted(() => ({
  runGit: vi.fn(),
  runGitOrThrow: vi.fn(),
  runGitMergeTree: vi.fn(),
}));

vi.mock("../git/git", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../git/git")>()),
  runGit: (...args: unknown[]) => mockGit.runGit(...args),
  runGitOrThrow: (...args: unknown[]) => mockGit.runGitOrThrow(...args),
  runGitMergeTree: (...args: unknown[]) => mockGit.runGitMergeTree(...args),
}));

vi.mock("../git/gitWorktreeRoot", () => ({ isGitWorktreeRoot: vi.fn(async () => true) }));
vi.mock("../shared/offThreadSpawn", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../shared/offThreadSpawn")>()),
  offThreadSpawnEnabled: () => false,
}));
vi.mock("../ai/utils", () => ({ extractFirstJsonObject: vi.fn(() => null) }));
vi.mock("../shared/remoteTrackingBranch", () => ({ fetchRemoteTrackingBranch: vi.fn() }));

import { createPrService } from "./prService";
import { createPrChatWatchStore, prChatWatchSummary } from "./prChatWatchStore";
import { createPrWatchService } from "./prWatchService";
import { createPrCommentMutations } from "./prCommentMutations";
import { classifyPrAuthor } from "../../../shared/prBotIdentity";
import { evaluatePrWatch, holdPrWatchChanges, initialPrWatchState, type PrWatchRemark } from "../../../shared/prWatch";

const LANE_ID = "lane-contracts";
const REPO = { owner: "test-owner", name: "test-repo" };

const makeLogger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) as any;

function makeFakeLane(overrides?: Partial<Record<string, unknown>>) {
  return {
    id: LANE_ID,
    name: "my-feature",
    laneType: "worktree",
    baseRef: "refs/heads/main",
    branchRef: "refs/heads/my-feature",
    worktreePath: "/tmp/lane-wt",
    parentLaneId: null,
    childCount: 0,
    stackDepth: 0,
    parentStatus: null,
    isEditProtected: false,
    status: { dirty: false },
    color: null,
    icon: null,
    tags: [],
    createdAt: "2026-01-01T00:00:00Z",
    archivedAt: null,
    ...overrides,
  };
}

function makeGithubService(apiRequestImpl: (args: any) => Promise<any>) {
  return {
    getRepoOrThrow: vi.fn(async () => REPO),
    apiRequest: vi.fn(async (args: any) => {
      if (args.method === "GET" && args.path === `/repos/${REPO.owner}/${REPO.name}/stacks`) {
        return { data: [], linkHeader: null };
      }
      return await apiRequestImpl(args);
    }),
    parseNextLink: vi.fn(() => null),
    createSecretGist: vi.fn(),
    getStatus: vi.fn(),
    setToken: vi.fn(),
    clearToken: vi.fn(),
    getTokenOrThrow: vi.fn(() => "ghp_mock"),
    getTokenOrThrowAsync: vi.fn(async () => "ghp_mock"),
    getReadTokenOrThrowAsync: vi.fn(async () => "ghp_mock"),
    getGitTransportTokenOrThrowAsync: vi.fn(async () => "ghp_mock"),
    requestRawWithCredentialFallback: vi.fn(),
  } as any;
}

async function buildService(opts: {
  apiRequest: (args: any) => Promise<any>;
  lanes?: unknown[];
  githubIssuesForLane?: Array<{
    issue: { id: string; owner: string; repo: string; number: number; title: string; url: string };
    includeInPr: boolean;
    closeOnMerge: boolean;
  }>;
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-pr-contracts-"));
  const db = await openFreshKvDb(path.join(tmpDir, "ade.db"), makeLogger());
  const now = "2026-12-24T00:00:00Z";
  db.run(
    "insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values ('proj-1', ?, 'test-repo', 'main', ?, ?)",
    [tmpDir, now, now],
  );
  db.run(
    "insert into lanes(id, project_id, name, base_ref, branch_ref, worktree_path, status, created_at) values (?, 'proj-1', 'my-feature', 'main', 'my-feature', '/tmp/lane-wt', 'active', ?)",
    [LANE_ID, now],
  );
  const cleanup = () => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };
  const githubService = makeGithubService(opts.apiRequest);
  const laneService = {
    list: vi.fn(async () => opts.lanes ?? [makeFakeLane()]),
    getLaneBaseAndBranch: vi.fn(),
    getCompareBase: vi.fn(() => "main"),
    updateBranchRef: vi.fn(),
    delete: vi.fn(async () => undefined),
    listGitHubIssuesForLaneSessions: vi.fn(() => opts.githubIssuesForLane ?? []),
    listLinearIssuesForLaneSessions: vi.fn(() => []),
    listJiraIssuesForLaneSessions: vi.fn(() => []),
  } as any;
  mockGit.runGit.mockImplementation(async (args: unknown[], options?: { cwd?: string }) => {
    const command = Array.isArray(args) ? args[0] : null;
    if (command === "rev-parse" && args[1] === "--symbolic-full-name" && args[2] === "HEAD") {
      const lanes: Array<{ worktreePath?: string; branchRef?: string }> = await laneService.list();
      const recorded = lanes.find((lane) => lane.worktreePath === options?.cwd)?.branchRef ?? "";
      const branch = recorded.replace(/^refs\/heads\//, "");
      return { exitCode: 0, stdout: branch && branch !== "HEAD" ? `refs/heads/${branch}\n` : "HEAD\n", stderr: "" };
    }
    if (command === "rev-list") return { exitCode: 0, stdout: "0\t1\n", stderr: "" };
    if (command === "for-each-ref") return { exitCode: 0, stdout: "", stderr: "" };
    if (command === "fetch" || command === "push") return { exitCode: 0, stdout: "", stderr: "" };
    return { exitCode: 0, stdout: "origin/my-feature", stderr: "" };
  });
  mockGit.runGitOrThrow.mockResolvedValue(undefined);
  const service = createPrService({
    db,
    logger: makeLogger(),
    projectId: "proj-1",
    projectRoot: "/tmp/test-project",
    laneService,
    operationService: { start: vi.fn(() => ({ operationId: "op-1" })), finish: vi.fn() } as any,
    githubService,
    openExternal: vi.fn(),
    projectConfigService: { getEffective: vi.fn(() => ({})), get: vi.fn(() => ({ effective: {} })) } as any,
  });
  return { service, db, cleanup, githubService, laneService };
}

describe("prService create & review reply contracts", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("serializes parallel review thread replies on the same PR so concurrent calls never overlap", async () => {
    let activeReplies = 0;
    let maxConcurrentReplies = 0;
    const resolvers: Array<() => void> = [];

    const { service, cleanup } = await buildService({
      apiRequest: async (args) => {
        if (args.path !== "/graphql") throw new Error(`Unexpected path: ${args.path}`);
        const query = String(args.body?.query ?? "");
        if (query.includes("query AdeReviewThreadOwner")) {
          return {
            data: {
              data: {
                node: { pullRequest: { number: 77, repository: { name: REPO.name, owner: { login: REPO.owner } } } },
              },
            },
          };
        }
        if (query.includes("addPullRequestReviewThreadReply")) {
          activeReplies += 1;
          maxConcurrentReplies = Math.max(maxConcurrentReplies, activeReplies);
          const threadId = String(args.body?.variables?.threadId ?? "");
          await new Promise<void>((resolve) => {
            resolvers.push(resolve);
            if (resolvers.length === 1) queueMicrotask(resolve);
          });
          activeReplies -= 1;
          return {
            data: {
              data: {
                addPullRequestReviewThreadReply: {
                  comment: {
                    id: `PRRC_${threadId}`,
                    databaseId: threadId === "t1" ? 101 : 102,
                    body: args.body?.variables?.body,
                    author: { login: "octocat" },
                    pullRequestReview: {
                      id: `PRR_${threadId}`,
                      state: "COMMENTED",
                      submittedAt: "2026-12-24T10:00:00Z",
                      body: "",
                      comments: { totalCount: 1 },
                      author: { login: "octocat" },
                    },
                  },
                },
              },
            },
          };
        }
        throw new Error(`Unexpected GraphQL query: ${query}`);
      },
    });

    try {
      const prId = `gh:${REPO.owner}/${REPO.name}#77`;
      const p1 = service.replyToReviewThread({ prId, threadId: "t1", body: "first" });
      const p2 = service.replyToReviewThread({ prId, threadId: "t2", body: "second" });
      await p1;
      // Release the second reply once it enters the serialized critical section.
      await vi.waitFor(() => expect(resolvers.length).toBe(2));
      resolvers[1]!();
      const second = await p2;

      expect(maxConcurrentReplies).toBe(1);
      expect(second.githubId).toBe(102);
    } finally {
      cleanup();
    }
  });

  it("auto-submits a single-reply PENDING review and deletes/rejects when a reply lands in a pre-existing draft review", async () => {
    const submittedReviews: string[] = [];
    const deletedComments: string[] = [];
    const { service, cleanup } = await buildService({
      apiRequest: async (args) => {
        const query = String(args.body?.query ?? "");
        if (query.includes("query AdeReviewThreadOwner")) {
          return {
            data: {
              data: {
                node: { pullRequest: { number: 88, repository: { name: REPO.name, owner: { login: REPO.owner } } } },
              },
            },
          };
        }
        if (query.includes("addPullRequestReviewThreadReply")) {
          const threadId = String(args.body?.variables?.threadId ?? "");
          const isSingleAutoPending = threadId === "thread-single-pending";
          return {
            data: {
              data: {
                addPullRequestReviewThreadReply: {
                  comment: {
                    id: `PRRC_${threadId}`,
                    databaseId: isSingleAutoPending ? 201 : 202,
                    body: args.body?.variables?.body,
                    author: { login: "octocat" },
                    pullRequestReview: {
                      id: isSingleAutoPending ? "PRR_auto_pending" : "PRR_user_draft",
                      state: "PENDING",
                      submittedAt: null,
                      body: "",
                      comments: { totalCount: isSingleAutoPending ? 1 : 2 },
                      author: { login: "octocat" },
                    },
                  },
                },
              },
            },
          };
        }
        if (query.includes("submitPullRequestReview")) {
          const reviewId = String(args.body?.variables?.reviewId ?? "");
          submittedReviews.push(reviewId);
          return {
            data: {
              data: {
                submitPullRequestReview: {
                  pullRequestReview: {
                    id: reviewId,
                    state: "COMMENTED",
                    submittedAt: "2026-12-24T10:05:00Z",
                    author: { login: "octocat" },
                  },
                },
              },
            },
          };
        }
        if (query.includes("deletePullRequestReviewComment")) {
          const commentId = String(args.body?.variables?.commentId ?? "");
          deletedComments.push(commentId);
          return { data: { data: { deletePullRequestReviewComment: { pullRequestReview: { id: "PRR_user_draft" } } } } };
        }
        throw new Error(`Unexpected GraphQL query: ${query}`);
      },
    });

    try {
      const prId = `gh:${REPO.owner}/${REPO.name}#88`;
      const published = await service.replyToReviewThread({ prId, threadId: "thread-single-pending", body: "Fixed" });
      expect(published.githubId).toBe(201);
      expect(submittedReviews).toEqual(["PRR_auto_pending"]);

      // A pre-existing multi-comment draft review must never be auto-submitted or silently reported as posted,
      // and the temporary reply is removed from the draft before throwing.
      await expect(
        service.replyToReviewThread({ prId, threadId: "thread-user-draft", body: "Fixed too" }),
      ).rejects.toThrow("unsubmitted pending review");
      expect(submittedReviews).toEqual(["PRR_auto_pending"]);
      expect(deletedComments).toEqual(["PRRC_thread-user-draft"]);
    } finally {
      cleanup();
    }
  });

  it("retries transient 404 read-after-write lag until refreshOne succeeds and falls back to saved row on persistent 404", async () => {
    vi.useFakeTimers();
    let getPullCalls = 0;
    let failAllGets = false;
    const { service, cleanup } = await buildService({
      apiRequest: async (args) => {
        if (args.method === "POST" && args.path.endsWith("/pulls")) {
          const prNum = failAllGets ? 110 : 109;
          return {
            data: {
              number: prNum,
              html_url: `https://github.com/test-owner/test-repo/pull/${prNum}`,
              node_id: `PR_node${prNum}`,
              title: "Create with lag",
              state: "open",
              draft: false,
              merged_at: null,
              body: args.body.body,
              head: { ref: "my-feature" },
              base: { ref: "main" },
              additions: 4,
              deletions: 1,
            },
            response: { status: 201, headers: new Headers() },
          };
        }
        if (args.method === "PATCH" && /\/pulls\/1(09|10)$/.test(args.path)) {
          return { data: {}, response: { status: 200, headers: new Headers() } };
        }
        if (args.method === "GET" && /\/pulls\/1(09|10)$/.test(args.path)) {
          getPullCalls += 1;
          if (failAllGets || getPullCalls === 1) {
            const err = new Error("Not Found") as Error & { status?: number };
            err.status = 404;
            throw err;
          }
          return {
            data: {
              number: 109,
              html_url: "https://github.com/test-owner/test-repo/pull/109",
              title: "Create with lag (refreshed)",
              state: "open",
              draft: false,
              merged_at: null,
              mergeable: true,
              mergeable_state: "clean",
              head: { ref: "my-feature", sha: "abc" },
              base: { ref: "main", sha: "def" },
            },
            response: { status: 200, headers: new Headers() },
          };
        }
        if (args.path.endsWith("/commits/abc/status")) return { data: { state: "success", statuses: [] } };
        if (args.path.endsWith("/commits/abc/check-runs")) return { data: { check_runs: [] } };
        if (args.path.endsWith("/pulls/109/reviews")) return { data: [] };
        if (args.path.includes("/compare/")) return { data: { behind_by: 0 } };
        return { data: [], response: { status: 200, headers: new Headers() } };
      },
    });

    try {
      // Transient 404: 1st GET returns 404, 2nd succeeds and returns refreshed title.
      const transientPending = service.createFromLane({
        laneId: LANE_ID,
        title: "Create with lag",
        body: "body",
        draft: false,
        allowDirtyWorktree: true,
        includeAdeLink: false,
      });
      await vi.runAllTimersAsync();
      const transientSummary = await transientPending;
      expect(transientSummary.githubPrNumber).toBe(109);
      expect(transientSummary.title).toBe("Create with lag (refreshed)");
      expect(getPullCalls).toBe(2);

      // Persistent 404: retries twice then falls back cleanly to saved row.
      getPullCalls = 0;
      failAllGets = true;
      const persistentPending = service.createFromLane({
        laneId: LANE_ID,
        title: "Create with lag",
        body: "body",
        draft: false,
        allowDirtyWorktree: true,
        includeAdeLink: false,
      });
      await vi.runAllTimersAsync();
      const persistentSummary = await persistentPending;
      expect(persistentSummary.githubPrNumber).toBe(110);
      expect(getPullCalls).toBe(3);
    } finally {
      cleanup();
    }
  });

  it("preserves same-repo Fixes #N, qualifies cross-repo issues, and omits ade:github-links with --no-daex-link", async () => {
    const postedBodies: string[] = [];
    const patchedBodies: string[] = [];
    const { service, cleanup } = await buildService({
      githubIssuesForLane: [
        {
          issue: {
            id: "issue-18",
            owner: REPO.owner,
            repo: REPO.name,
            number: 18,
            title: "Bad grading system",
            url: `https://github.com/${REPO.owner}/${REPO.name}/issues/18`,
          },
          includeInPr: true,
          closeOnMerge: true,
        },
        {
          issue: {
            id: "issue-other-18",
            owner: "other-owner",
            repo: "other-repo",
            number: 18,
            title: "Cross-repo issue",
            url: "https://github.com/other-owner/other-repo/issues/18",
          },
          includeInPr: true,
          closeOnMerge: true,
        },
      ],
      apiRequest: async (args) => {
        if (args.method === "POST" && args.path.endsWith("/pulls")) {
          postedBodies.push(String(args.body.body ?? ""));
          return {
            data: {
              number: 120,
              html_url: "https://github.com/test-owner/test-repo/pull/120",
              node_id: "PR_node120",
              title: "Fix #18",
              state: "open",
              draft: false,
              merged_at: null,
              body: args.body.body,
              head: { ref: "my-feature" },
              base: { ref: "main" },
              additions: 3,
              deletions: 1,
            },
            response: { status: 201, headers: new Headers() },
          };
        }
        if (args.method === "PATCH" && args.path.endsWith("/pulls/120")) {
          patchedBodies.push(String(args.body.body ?? ""));
          return { data: {}, response: { status: 200, headers: new Headers() } };
        }
        if (args.method === "GET" && args.path.endsWith("/pulls/120")) {
          return {
            data: {
              number: 120,
              html_url: "https://github.com/test-owner/test-repo/pull/120",
              title: "Fix #18",
              state: "open",
              draft: false,
              merged_at: null,
              mergeable: true,
              mergeable_state: "clean",
              head: { ref: "my-feature", sha: "abc" },
              base: { ref: "main", sha: "def" },
            },
            response: { status: 200, headers: new Headers() },
          };
        }
        if (args.path.endsWith("/commits/abc/status")) return { data: { state: "success", statuses: [] } };
        if (args.path.endsWith("/commits/abc/check-runs")) return { data: { check_runs: [] } };
        if (args.path.endsWith("/pulls/120/reviews")) return { data: [] };
        if (args.path.includes("/compare/")) return { data: { behind_by: 0 } };
        return { data: [] };
      },
    });

    try {
      await service.createFromLane({
        laneId: LANE_ID,
        title: "Fix #18",
        body: "Fixes #18\n\nSmall focused fix.",
        draft: false,
        allowDirtyWorktree: true,
        includeAdeLink: false,
      });

      // Same-repo `Fixes #18` stays untouched; cross-repo issue is qualified with
      // `Closes other-owner/other-repo#18`; no ADE link sections or footer added.
      expect(postedBodies).toEqual([
        "Closes other-owner/other-repo#18\n\nFixes #18\n\nSmall focused fix.",
      ]);
      expect(patchedBodies).toEqual([]);
      expect(postedBodies[0]).not.toContain("Closes test-owner/test-repo#18");
      expect(postedBodies[0]).not.toContain("ade:github-links");
      expect(postedBodies[0]).not.toContain("Open in DAEX");
    } finally {
      cleanup();
    }
  });

  it("handles unlisted review bots, outdated-unresolved bot threads, pending review-bot check settlement, held terminal stops, empty COMMENTED reviews, prefixed comment IDs, stop() held cleanup, and projectPrCoords retry", async () => {
    // 1. Bot classification for heydeer & cursor/bugbot.
    expect(classifyPrAuthor("heydeer[bot]", true)).toMatchObject({ kind: "heydeer", role: "agent-reviewer" });
    expect(classifyPrAuthor("cursor[bot]", true)).toMatchObject({ kind: "cursor", role: "agent-reviewer" });
    expect(classifyPrAuthor("bugbot[bot]", true)).toMatchObject({ kind: "cursor", role: "agent-reviewer" });

    // 2. Unlisted bot inline review_comment (even outdated & unresolved) is never dropped.
    const T0 = "2026-12-28T00:00:00.000Z";
    const at = (iso: string) => Date.parse(iso);
    const pr = (headSha: string, checksStatus: "pending" | "passing" = "pending") => ({
      githubPrNumber: 1,
      githubUrl: "https://github.com/acme/widgets/pull/1",
      baseBranch: "main",
      state: "open" as const,
      headSha,
      checksStatus,
    });
    const ci = (done: boolean) => ({
      name: "ci-pass",
      status: done ? "completed" as const : "in_progress" as const,
      conclusion: done ? "success" as const : null,
      detailsUrl: null,
      startedAt: null,
      completedAt: null,
      appSlug: "github-actions",
    });
    const unlistedInline: PrWatchRemark = {
      id: "review:unlisted-1",
      author: "brand-new-reviewer[bot]",
      authorIsBot: true,
      body: "Missing null check",
      path: "src/app.ts",
      line: 12,
      createdAt: "2026-12-28T00:01:00.000Z",
      kind: "review_comment",
      isResolved: false,
      isOutdated: true,
    };
    const inlineRes = evaluatePrWatch({
      mode: "watch",
      state: initialPrWatchState(T0, "head-1"),
      pr: pr("head-1"),
      checks: [ci(false)],
      remarks: [unlistedInline],
      nowMs: at("2026-12-28T00:01:30.000Z"),
    });
    expect(inlineRes.changes).toEqual([{ kind: "remarks", remarks: [unlistedInline] }]);

    // 3. Pending non-required review-bot check settling clean after ci-pass wakes once.
    const bugbotPending = { name: "Cursor Bugbot", status: "in_progress" as const, conclusion: null, detailsUrl: null, startedAt: null, completedAt: null, appSlug: "cursor" };
    const bugbotDone = { ...bugbotPending, status: "completed" as const, conclusion: "success" as const };
    const pass1 = evaluatePrWatch({
      mode: "watch",
      state: initialPrWatchState(T0, "head-1"),
      pr: pr("head-1", "passing"),
      checks: [ci(true), bugbotPending],
      remarks: [],
      nowMs: at("2026-12-28T00:02:00.000Z"),
    });
    expect(pass1.changes).toEqual([{ kind: "checks_passed" }]);
    expect(pass1.next.pendingReviewBotChecks).toEqual(["Cursor Bugbot"]);

    const pass2 = evaluatePrWatch({
      mode: "watch",
      state: pass1.next,
      pr: pr("head-1", "passing"),
      checks: [ci(true), bugbotDone],
      remarks: [],
      nowMs: at("2026-12-28T00:03:00.000Z"),
    });
    expect(pass2.changes).toEqual([{ kind: "checks_passed" }]);
    expect(pass2.next.pendingReviewBotChecks).toBeUndefined();

    const pass3 = evaluatePrWatch({
      mode: "watch",
      state: pass2.next,
      pr: pr("head-1", "passing"),
      checks: [ci(true), bugbotDone],
      remarks: [],
      nowMs: at("2026-12-28T00:04:00.000Z"),
    });
    expect(pass3.changes).toEqual([]);

    // 4. Terminal merged stop is held while busy instead of queueing wakes mid-turn.
    const mergedEval = evaluatePrWatch({
      mode: "watch",
      state: pass3.next,
      pr: { ...pr("head-1", "passing"), state: "merged" },
      checks: null,
      remarks: [],
      nowMs: at("2026-12-28T00:05:00.000Z"),
    });
    expect(mergedEval.stop).toBe("merged");
    const heldMerged = holdPrWatchChanges(mergedEval, pass3.next);
    expect(heldMerged.changes).toEqual([]);
    expect(heldMerged.stop).toBeNull();

    // 5. stop() clears state.held so unwatch never reports holding: true, and empty COMMENTED reviews are skipped.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-pr-watch-contracts-"));
    const db = await openFreshKvDb(path.join(tmpDir, "ade.db"), makeLogger());
    try {
      db.run("insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values ('proj-1', ?, 'widgets', 'main', '2026-12-20T00:00:00Z', '2026-12-20T00:00:00Z')", [tmpDir]);
      const store = createPrChatWatchStore({ db, projectId: "proj-1", logger: makeLogger() });
      const armed = store.arm({ prId: "pr-5", sessionId: "chat-1", mode: "ship", armedBy: "agent", headSha: "head-1" });
      store.commitPass({
        watchId: armed.id,
        expectedStartedAt: armed.startedAt,
        expectedPassSeq: 0,
        state: { ...armed.state, held: [{ kind: "checks_passed" }] },
      });
      const stopped = store.stop(armed.id, "unwatched")!;
      expect(stopped.state.held).toEqual([]);
      expect(prChatWatchSummary(stopped, { githubPrNumber: 5 }).holding).toBe(false);

      const w2 = store.arm({ prId: "pr-6", sessionId: "chat-2", mode: "watch", armedBy: "agent", headSha: "head-1" });
      const posted = new Date(Date.parse(w2.startedAt) + 5_000).toISOString();
      const messageSession = vi.fn(async () => {});
      const watcher = createPrWatchService({
        logger: makeLogger(),
        sessionService: { get: () => ({ toolType: "claude-chat" }) },
        prService: {
          chatWatchStore: store,
          listAll: () => [{ id: "pr-6", githubPrNumber: 6, githubUrl: "https://github.com/acme/widgets/pull/6", title: "W", laneId: "lane-1", repoOwner: "acme", repoName: "widgets", state: "open", baseBranch: "main", headBranch: "feat", headSha: "head-1", checksStatus: "pending" }] as never,
          refresh: async () => [{ id: "pr-6", githubPrNumber: 6, githubUrl: "https://github.com/acme/widgets/pull/6", title: "W", laneId: "lane-1", repoOwner: "acme", repoName: "widgets", state: "open", baseBranch: "main", headBranch: "feat", headSha: "head-1", checksStatus: "pending" }] as never,
          getHeadChecks: async () => ({ headSha: "head-1", checks: [], complete: true, source: "rest", mergeConflicts: null }),
          readComments: async () => ({ comments: [], complete: true }),
          getReviews: async () => [{ reviewer: "coderabbitai[bot]", reviewerIsBot: true, reviewerAvatarUrl: null, state: "commented", body: "   ", submittedAt: posted }],
          getReviewThreadStates: async () => [],
        },
        messageSession,
        emitPrEvent: () => {},
      });
      try {
        await watcher.evaluate({ force: true });
        expect(messageSession).not.toHaveBeenCalled();
      } finally {
        watcher.dispose();
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 6. Prefixed GraphQL comment IDs (`review:` / `issue:`) are stripped before validation.
    const commentApi = vi.fn(async (req: { method?: string; path: string }) => {
      if (req.path === "/graphql") {
        return { data: { data: { node: { __typename: "PullRequestReviewComment", databaseId: 777 } } } };
      }
      return {
        data: {
          id: 777,
          pull_request_url: "https://api.github.com/repos/test-owner/test-repo/pulls/90",
          user: { login: "octocat" },
        },
      };
    });
    const { updateGithubCommentByCoords } = createPrCommentMutations({
      githubService: { apiRequest: commentApi as never },
      resolveWriteViewerLogin: async () => "octocat",
      forgetActivityInputs: () => {},
    });
    await updateGithubCommentByCoords({
      repoOwner: REPO.owner,
      repoName: REPO.name,
      prNumber: 90,
      commentId: "review:PRRC_kwDOabc",
      body: "Updated",
      source: "issue",
    });
    expect(commentApi).toHaveBeenCalledWith(expect.objectContaining({
      method: "POST",
      path: "/graphql",
      body: expect.objectContaining({ variables: { id: "PRRC_kwDOabc" } }),
    }));
    expect(commentApi).toHaveBeenCalledWith(expect.objectContaining({
      method: "PATCH",
      path: "/repos/test-owner/test-repo/pulls/comments/777",
    }));

    // 7. projectPrCoords retries once on transient getRepoOrThrow failure and surfaces real error on persistent failure.
    const { service, githubService, cleanup } = await buildService({
      apiRequest: async (args) => {
        if (args.method === "GET" && args.path.endsWith("/pulls/404")) {
          return {
            data: {
              number: 404,
              html_url: "https://github.com/test-owner/test-repo/pull/404",
              title: "Retried",
              body: "Retried",
              state: "open",
              draft: false,
              merged_at: null,
              mergeable: true,
              mergeable_state: "clean",
              head: { ref: "feat", sha: "abc" },
              base: { ref: "main", sha: "def" },
            },
          };
        }
        return { data: [] };
      },
    });
    try {
      githubService.getRepoOrThrow
        .mockRejectedValueOnce(new Error("transient git lock"))
        .mockResolvedValueOnce(REPO);
      await expect(service.getDetail("404")).resolves.toMatchObject({ body: "Retried" });
      expect(githubService.getRepoOrThrow).toHaveBeenCalledTimes(2);

      githubService.getRepoOrThrow.mockReset();
      githubService.getRepoOrThrow.mockRejectedValue(new Error("git origin unreadable"));
      await expect(service.getDetail("404")).rejects.toThrow(/git origin unreadable/);
      expect(githubService.getRepoOrThrow).toHaveBeenCalledTimes(2);
    } finally {
      cleanup();
    }
  });

  it("drops held closed/unreadable terminal stops when a PR reopens or recovers readability before the chat goes idle", () => {
    const t0Iso = "2026-12-28T00:00:00.000Z";
    const t0 = Date.parse(t0Iso);
    const pr = {
      githubPrNumber: 9,
      githubUrl: "https://github.com/o/r/pull/9",
      state: "open" as const,
      isDraft: false,
      headSha: "head-1",
      baseBranch: "main",
      checksStatus: "pending" as const,
      mergeConflicts: false,
    };
    const start = initialPrWatchState(t0Iso, "head-1");

    const closedEval = evaluatePrWatch({
      mode: "watch", state: start, pr: { ...pr, state: "closed" }, checks: [], remarks: [], nowMs: t0 + 60_000,
    });
    expect(closedEval.stop).toBe("closed");
    const heldClosed = holdPrWatchChanges(closedEval, start);
    expect(heldClosed.stop).toBeNull();
    const reopenedEval = evaluatePrWatch({
      mode: "watch", state: heldClosed.next, pr, checks: [], remarks: [], nowMs: t0 + 120_000,
    });
    expect(reopenedEval.changes).toEqual([]);
    expect(reopenedEval.stop).toBeNull();
    expect(reopenedEval.next.held).toEqual([]);

    const firstUnreadable = evaluatePrWatch({
      mode: "watch", state: start, pr, checks: null, remarks: null, permanentlyUnreadable: true, nowMs: t0 + 60_000,
    });
    const terminalUnreadable = evaluatePrWatch({
      mode: "watch", state: firstUnreadable.next, pr, checks: null, remarks: null, permanentlyUnreadable: true, nowMs: t0 + 35 * 60_000,
    });
    expect(terminalUnreadable.stop).toBe("unreadable");
    const heldUnreadable = holdPrWatchChanges(terminalUnreadable, firstUnreadable.next);
    const recoveredEval = evaluatePrWatch({
      mode: "watch", state: heldUnreadable.next, pr, checks: [], remarks: [], permanentlyUnreadable: false, nowMs: t0 + 36 * 60_000,
    });
    expect(recoveredEval.changes).toEqual([]);
    expect(recoveredEval.stop).toBeNull();
    expect(recoveredEval.next.held).toEqual([]);

    const stillUnreadable = evaluatePrWatch({
      mode: "watch", state: heldUnreadable.next, pr, checks: null, remarks: null, permanentlyUnreadable: true, nowMs: t0 + 36 * 60_000,
    });
    expect(stillUnreadable.stop).toBe("unreadable");
    expect(stillUnreadable.changes.map((c) => c.kind)).toEqual(["unreadable"]);
  });
});
