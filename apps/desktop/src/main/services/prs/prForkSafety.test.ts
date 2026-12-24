import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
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

import { fetchRemoteTrackingBranch } from "../shared/remoteTrackingBranch";
import { createPrService } from "./prService";

const LANE_ID = "lane-42";
const REPO = { owner: "test-owner", name: "test-repo" };

const makeLogger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) as any;

function makeMockDb() {
  return {
    get: vi.fn(() => null),
    all: vi.fn(() => []),
    run: vi.fn(),
    getJson: vi.fn(() => null),
    setJson: vi.fn(),
    sync: { getSiteId: vi.fn(), getDbVersion: vi.fn(), exportChangesSince: vi.fn(), applyChanges: vi.fn(), discardUnpublishedChangesForTables: vi.fn() },
    flushNow: vi.fn(),
    close: vi.fn(),
  } as any;
}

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

function makePrRow(overrides?: Partial<Record<string, unknown>>) {
  return {
    id: "pr-row-1",
    lane_id: LANE_ID,
    project_id: "proj-1",
    repo_owner: REPO.owner,
    repo_name: REPO.name,
    github_pr_number: 90,
    github_url: "https://github.com/test-owner/test-repo/pull/90",
    github_node_id: "PR_node90",
    title: "Linked PR",
    state: "open",
    base_branch: "main",
    head_branch: "my-feature",
    checks_status: "none",
    review_status: "none",
    additions: 1,
    deletions: 1,
    merge_conflicts: null,
    behind_base_by: null,
    last_synced_at: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
    merged_at: null,
    creation_strategy: "pr_target",
    ...overrides,
  };
}

function makeGitHubPull(overrides?: Partial<Record<string, unknown>>) {
  return {
    node_id: "PR_node_1",
    number: 1,
    html_url: "https://github.com/test-owner/test-repo/pull/1",
    title: "Cached PR",
    state: "open",
    draft: false,
    base: { ref: "main", repo: { owner: { login: REPO.owner }, name: REPO.name } },
    head: { ref: "feature/cached" },
    user: { login: "octocat", type: "User" },
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    labels: [],
    comments: 0,
    ...overrides,
  };
}

function makeGithubService(overrides?: Record<string, unknown>) {
  const getTokenOrThrow = (overrides?.getTokenOrThrow as (() => string) | undefined) ?? vi.fn(() => "ghp_mock");
  const apiRequestOverride = overrides?.apiRequest as ((args: { path: string; [key: string]: unknown }) => unknown) | undefined;
  const { apiRequest: _apiRequest, ...rest } = overrides ?? {};
  return {
    getRepoOrThrow: vi.fn(async () => REPO),
    apiRequest: vi.fn(async (args: { path: string; [key: string]: unknown }) => {
      if (args.method === "GET" && args.path === `/repos/${REPO.owner}/${REPO.name}/stacks`) {
        return { data: [], linkHeader: null };
      }
      return await apiRequestOverride?.(args);
    }),
    parseNextLink: vi.fn(() => null),
    createSecretGist: vi.fn(),
    getStatus: vi.fn(),
    setToken: vi.fn(),
    clearToken: vi.fn(),
    getTokenOrThrow,
    getTokenOrThrowAsync: vi.fn(async () => getTokenOrThrow()),
    getReadTokenOrThrowAsync: vi.fn(async () => getTokenOrThrow()),
    getGitTransportTokenOrThrowAsync: vi.fn(async () => getTokenOrThrow()),
    requestRawWithCredentialFallback: vi.fn(),
    ...rest,
  } as any;
}

function installPullRequestRowStore(db: ReturnType<typeof makeMockDb>, initialRows: any[] = []) {
  const rows = [...initialRows];
  const liveOnly = (text: string) => text.includes("detached_at is null");
  const matchesLiveness = (row: any, text: string) => !liveOnly(text) || !row.detached_at;

  db.get.mockImplementation((sql: string, params: unknown[] = []) => {
    const text = String(sql);
    if (!text.includes("from pull_requests")) return null;
    if (text.includes("where id = ?")) return rows.find((row) => row.id === params[0] && row.project_id === params[1]) ?? null;
    if (text.includes("lower(repo_owner)") && text.includes("github_pr_number")) {
      const [projectIdParam, owner, name, prNumber] = params;
      return rows.find((row) =>
        row.project_id === projectIdParam
        && String(row.repo_owner).toLowerCase() === String(owner).toLowerCase()
        && String(row.repo_name).toLowerCase() === String(name).toLowerCase()
        && Number(row.github_pr_number) === Number(prNumber)
        && matchesLiveness(row, text)) ?? null;
    }
    if (text.includes("where lane_id = ?")) return rows.find((row) => row.lane_id === params[0] && row.project_id === params[1] && matchesLiveness(row, text)) ?? null;
    return null;
  });

  db.all.mockImplementation((sql: string, params: unknown[] = []) => {
    const text = String(sql);
    if (!text.includes("from pull_requests")) return [];
    if (text.includes("where lane_id = ?")) return rows.filter((row) => row.lane_id === params[0] && row.project_id === params[1] && matchesLiveness(row, text));
    if (text.includes("where project_id = ?")) return rows.filter((row) => row.project_id === params[0] && matchesLiveness(row, text));
    return rows;
  });
}

function makeLaneService(lanes?: unknown[]) {
  return {
    list: vi.fn(async () => lanes ?? [makeFakeLane()]),
    getLaneBaseAndBranch: vi.fn(),
    getCompareBase: vi.fn(() => "main"),
    updateBranchRef: vi.fn(),
    delete: vi.fn(async () => undefined),
  } as any;
}

function buildService(opts: { db?: any; githubService?: any; laneService?: any } = {}) {
  const db = opts.db ?? makeMockDb();
  const githubService = opts.githubService ?? makeGithubService();
  const laneService = opts.laneService ?? makeLaneService();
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
    if (command === "rev-parse" && args[1] === "--verify" && String(args[2] ?? "").startsWith("refs/heads/")) return { exitCode: 1, stdout: "", stderr: "" };
    if (command === "rev-parse" && args[1] === "HEAD") return { exitCode: 0, stdout: "head-sha-unmapped\n", stderr: "" };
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
    projectConfigService: { getEffective: vi.fn(() => ({})) } as any,
    openExternal: vi.fn(async () => undefined),
  });
  return { service, db, githubService, laneService };
}

function githubWithPull(pull: Record<string, unknown> | null) {
  return makeGithubService({
    apiRequest: vi.fn(async (args: { method: string; path: string }) => {
      if (args.method === "GET" && args.path.endsWith("/pulls/404")) {
        if (!pull) throw Object.assign(new Error("unavailable"), { status: 500 });
        return { data: pull };
      }
      if (args.method === "DELETE") return { data: {} };
      if (args.method === "PUT") return { data: { merged: true, sha: "merge-sha" } };
      return { data: {} };
    }),
  });
}

describe("fork PR safety and linking", () => {
  const head = (owner: string, name = REPO.name) => ({ ref: "patch-1", sha: "head-1", repo: { owner: { login: owner }, name } });

  function mapped(pull: Record<string, unknown> | null, state: string) {
    const db = makeMockDb();
    installPullRequestRowStore(db, [makePrRow({ id: "pr-mapped", github_pr_number: 404, head_branch: "patch-1", state })]);
    const githubService = githubWithPull(pull);
    const { service } = buildService({ db, githubService });
    mockGit.runGit.mockClear();
    const deleted = () => ({
      onGitHub: githubService.apiRequest.mock.calls.flatMap(([call]: [{ method: string; path: string }]) => (call.method === "DELETE" ? [call.path] : [])),
      withGit: mockGit.runGit.mock.calls.map((call) => call[0] as string[]).filter((args) => args[0] === "branch" || args[0] === "push"),
    });
    return { service, deleted };
  }

  // Data loss: a lane's row keeps the head branch's name but not its repository, and the base repository
  // can have its own branch of that name. An unreadable PR counts as one from a fork.
  it("never deletes the base repository branch for a mapped fork, null-repo, or unreadable PR", async () => {
    vi.mocked(fetchRemoteTrackingBranch).mockResolvedValue(false);
    const open = { number: 404, mergeable: true, mergeable_state: "clean" };
    const merged = { number: 404, state: "closed", merged_at: "2026-01-02T00:00:00Z" };
    const nothing = { onGitHub: [], withGit: [] };

    const landed = mapped(makeGitHubPull({ ...open, head: head("a-stranger") }), "open");
    await expect(landed.service.land({ prId: "pr-mapped", method: "squash", deleteRemoteBranch: true })).resolves.toMatchObject({ success: true, branchDeleted: false });
    expect(landed.deleted()).toEqual(nothing);

    for (const pull of [makeGitHubPull({ ...merged, head: head("a-stranger") }), makeGitHubPull({ ...merged, head: { ref: "patch-1", repo: null } }), null]) {
      const tidied = mapped(pull, "merged");
      await expect(tidied.service.runPostMergeCleanup({ prId: "pr-mapped", deleteRemoteBranch: true })).resolves.toMatchObject({ branchDeleted: false });
      await expect(tidied.service.cleanupBranch({ prId: "pr-mapped", deleteRemoteBranch: true })).rejects.toThrow(/fork|couldn't read/i);
      expect(tidied.deleted()).toEqual(nothing);
    }
  });

  it("still deletes the branch for a mapped same-repository PR, including after a repository rename", async () => {
    vi.mocked(fetchRemoteTrackingBranch).mockResolvedValue(false);
    const merged = { number: 404, state: "closed", merged_at: "2026-01-02T00:00:00Z" };
    const renamed = { owner: { login: "new-owner" }, name: "new-name" };
    for (const pull of [
      makeGitHubPull({ ...merged, head: head(REPO.owner) }),
      makeGitHubPull({ ...merged, base: { ref: "main", repo: renamed }, head: head("new-owner", "new-name") }),
    ]) {
      const own = mapped(pull, "merged");
      await expect(own.service.runPostMergeCleanup({ prId: "pr-mapped", deleteRemoteBranch: true })).resolves.toMatchObject({ branchDeleted: true });
      expect(own.deleted().onGitHub).toEqual([`/repos/${REPO.owner}/${REPO.name}/git/refs/heads/patch-1`]);
      await expect(own.service.cleanupBranch({ prId: "pr-mapped" })).resolves.toMatchObject({ branchName: "patch-1" });
    }
  });

  // A merge names any PR, also a stranger's whose fork has a branch with the lane's name: linked, that PR would
  // show in the chat and be saved to the account as the lane's work.
  it("links a fork PR only on create and reads it back with its chat and head repository", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-pr-fork-link-"));
    const db = await openFreshKvDb(path.join(tmpDir, "ade.db"), makeLogger());
    try {
      const now = "2026-12-24T00:00:00Z";
      db.run("insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values (?, ?, ?, 'main', ?, ?)", ["proj-1", tmpDir, "widgets", now, now]);
      db.run("insert into lanes(id, project_id, name, base_ref, branch_ref, worktree_path, status, created_at) values ('lane-1', 'proj-1', 'lane-1', 'main', 'fix-1', ?, 'active', ?)", [path.join(tmpDir, "lane-1"), now]);
      db.run("insert into terminal_sessions(id, lane_id, title, started_at, transcript_path, status, tool_type) values ('chat-1', 'lane-1', 'fixer', ?, '', 'running', 'claude-chat')", [now]);
      const pull = (number: number, extra: object = {}) => makeGitHubPull({
        number, title: `Fix ${number}`, head: { ref: "fix-1", sha: `sha-${number}`, repo: { owner: { login: "helper" }, name: "widgets-fork" } }, ...extra,
      });
      const pulls: Record<string, unknown> = {
        50: pull(50),
        51: pull(51, { base: { ref: "main", repo: { owner: { login: "elsewhere" }, name: "other" } } }),
        52: pull(52, { head: { ref: "another-branch", sha: "sha-52", repo: { owner: { login: "helper" }, name: "widgets-fork" } } }),
      };
      const githubService = makeGithubService({
        apiRequest: vi.fn(async (args: { method: string; path: string }) => ({ data: pulls[/\/pulls\/(\d+)$/.exec(args.path)?.[1] ?? ""] ?? {} })),
      });
      const { service } = buildService({
        db: db as never,
        githubService,
        laneService: makeLaneService([makeFakeLane({ id: "lane-1", branchRef: "refs/heads/fix-1" })]),
      });
      const run = (kind: "create" | "merge", prNumber: number) => service.linkShellPrAction({ sessionId: "chat-1", kind, repoOwner: null, repoName: null, prNumber });

      await expect(run("merge", 50)).resolves.toEqual({ status: "skipped", reason: "fork_head" });
      await expect(run("create", 51)).resolves.toEqual({ status: "skipped", reason: "other_repo" });
      await expect(run("create", 52)).resolves.toEqual({ status: "skipped", reason: "head_not_lane_branch" });
      expect(service.listForLanes(["lane-1"]).get("lane-1")).toEqual([]);

      await expect(run("create", 50)).resolves.toMatchObject({ status: "linked" });
      const read = () => service.listForLanes(["lane-1", "lane-gone"]);
      expect(read().get("lane-gone")).toEqual([]);
      expect(read().get("lane-1")).toMatchObject([{ githubPrNumber: 50, title: "Fix 50", headBranch: "fix-1", chatSessionIds: ["chat-1"], headRepoFullName: null }]);
      db.run(
        `insert into github_pr_projections(project_id, repo_owner, repo_name, github_pr_number, title, state, head_branch, head_repo_owner, head_repo_name, created_at, updated_at, synced_at, last_event_name)
         values ('proj-1', ?, ?, 50, 'Fix 50', 'open', 'fix-1', 'helper', 'widgets-fork', ?, ?, ?, 'snapshot')`,
        [REPO.owner, REPO.name, now, now, now],
      );
      expect(read().get("lane-1")).toMatchObject([{ githubPrNumber: 50, headRepoFullName: "helper/widgets-fork" }]);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
