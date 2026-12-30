import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openFreshKvDb } from "../../../test/freshKvDb";

const mockChildProcess = vi.hoisted(() => ({
  spawn: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: (...args: unknown[]) => mockChildProcess.spawn(...args),
}));

vi.mock("../git/gitWorktreeRoot", () => ({ isGitWorktreeRoot: vi.fn(async () => true) }));
vi.mock("../shared/offThreadSpawn", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../shared/offThreadSpawn")>()),
  offThreadSpawnEnabled: () => false,
}));
vi.mock("../ai/utils", () => ({ extractFirstJsonObject: vi.fn(() => null) }));
vi.mock("../shared/remoteTrackingBranch", () => ({ fetchRemoteTrackingBranch: vi.fn(async () => undefined) }));

import { createPrService } from "./prService";

const REPO = { owner: "test-owner", name: "test-repo" };
const LANE_ID = "lane-bypass";
const makeLogger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) as any;

function makeFakeGhChild(exitCode = 0) {
  return {
    stdout: { on: vi.fn() },
    stderr: { on: vi.fn() },
    on(event: string, cb: (...args: unknown[]) => void) {
      if (event === "close") cb(exitCode);
      return this;
    },
  };
}

function makePull(overrides: Record<string, unknown> = {}) {
  return {
    number: 95,
    html_url: "https://github.com/test-owner/test-repo/pull/95",
    title: "Test PR",
    state: "open",
    draft: false,
    merged: false,
    merged_at: null,
    mergeable: true,
    mergeable_state: "blocked",
    additions: 5,
    deletions: 1,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T01:00:00Z",
    head: { ref: "feat/test", sha: "headsha123", repo: { full_name: "test-owner/test-repo", owner: { login: "test-owner" } } },
    base: { ref: "main", sha: "basesha123", repo: { full_name: "test-owner/test-repo", owner: { login: "test-owner" } } },
    ...overrides,
  };
}

const cleanups: Array<() => void> = [];

async function setupService(opts: {
  apiRequest: (args: any) => Promise<any>;
  worktreePath?: string | null;
  refreshDefaultBranchAfterMerge?: (baseBranch: string) => Promise<void>;
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-pr-bypass-"));
  const db = await openFreshKvDb(path.join(tmpDir, "ade.db"), makeLogger());
  const now = "2026-12-01T00:00:00Z";
  db.run(
    "insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values ('proj-1', ?, 'test-repo', 'main', ?, ?)",
    [tmpDir, now, now],
  );
  db.run(
    "insert into lanes(id, project_id, name, base_ref, branch_ref, worktree_path, status, created_at) values (?, 'proj-1', 'feat', 'main', 'feat/test', ?, 'active', ?)",
    [LANE_ID, opts.worktreePath ?? tmpDir, now],
  );
  db.run(
    `insert into pull_requests(
      id, project_id, lane_id, repo_owner, repo_name, github_pr_number, github_url,
      title, state, base_branch, head_branch, checks_status, review_status,
      additions, deletions, created_at, updated_at
    ) values ('pr-95', 'proj-1', ?, 'test-owner', 'test-repo', 95, 'https://github.com/test-owner/test-repo/pull/95',
      'Test PR', 'open', 'main', 'feat/test', 'passing', 'none', 5, 1, ?, ?)`,
    [LANE_ID, now, now],
  );
  cleanups.push(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  const githubService = {
    getRepoOrThrow: vi.fn(async () => REPO),
    apiRequest: vi.fn(opts.apiRequest),
    parseNextLink: vi.fn(() => null),
    getTokenOrThrow: vi.fn(() => "ghp_test"),
    getTokenOrThrowAsync: vi.fn(async () => "ghp_test"),
    getReadTokenOrThrowAsync: vi.fn(async () => "ghp_test"),
    getGitTransportTokenOrThrowAsync: vi.fn(async () => "ghp_test"),
    getStatus: vi.fn(),
  } as any;
  const laneService = {
    list: vi.fn(async () => []),
    getLaneBaseAndBranch: vi.fn(() => ({ worktreePath: opts.worktreePath ?? null })),
    getCompareBase: vi.fn(() => "main"),
    invalidateCache: vi.fn(),
    archive: vi.fn(async () => undefined),
  } as any;
  const operationService = {
    start: vi.fn(() => ({ id: "op-1" })),
    finish: vi.fn(),
    fail: vi.fn(),
  } as any;
  const service = createPrService({
    db,
    projectId: "proj-1",
    projectRoot: tmpDir,
    githubService,
    laneService,
    operationService,
    projectConfigService: { get: vi.fn(() => ({ effective: {} })) } as any,
    openExternal: vi.fn(),
    logger: makeLogger(),
    refreshDefaultBranchAfterMerge: opts.refreshDefaultBranchAfterMerge,
  });
  return { service, db, githubService, laneService };
}

describe("PR ruleset bypass, 405 error preservation, and external merge wake sync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
  });

  it("bypasses GitHub rulesets via GraphQL mergePullRequest without spawning gh and retries credentials on 405", async () => {
    const apiCalls: Array<{ method: string; path: string; retryOnStatuses?: readonly number[] }> = [];
    const { service } = await setupService({
      worktreePath: null,
      apiRequest: async (args) => {
        apiCalls.push({ method: args.method, path: args.path, retryOnStatuses: args.retryOnStatuses });
        if (args.method === "GET" && args.path === "/repos/test-owner/test-repo/pulls/95") {
          return { data: makePull({ node_id: "PR_kwDORuleset95" }) };
        }
        if (args.method === "PUT" && args.path === "/repos/test-owner/test-repo/pulls/95/merge") {
          throw new Error("405 Repository rule violations found: At least 1 approving review is required.");
        }
        if (args.method === "POST" && args.path === "/graphql") {
          return {
            data: {
              data: {
                mergePullRequest: {
                  pullRequest: { merged: true, mergeCommit: { oid: "merged-gql-sha" } },
                },
              },
            },
          };
        }
        throw new Error(`Unexpected API call: ${args.method} ${args.path}`);
      },
    });

    const result = await service.land({ prId: "pr-95", method: "squash", bypassRules: true });

    expect(result.success, result.error ?? undefined).toBe(true);
    expect(result.mergeCommitSha).toBe("merged-gql-sha");
    expect(mockChildProcess.spawn).not.toHaveBeenCalled();
    expect(apiCalls.find((c) => c.method === "PUT")?.retryOnStatuses).toEqual([405]);
  });

  it("preserves specific GitHub 405 errors instead of overwriting them with a generic branch-protection message, and never retries credentials on non-bypass 405", async () => {
    const putCalls: Array<{ retryOnStatuses?: readonly number[] }> = [];
    const { service } = await setupService({
      apiRequest: async (args) => {
        if (args.method === "GET" && args.path === "/repos/test-owner/test-repo/pulls/95") {
          return { data: makePull({ mergeable_state: "clean" }) };
        }
        if (args.method === "PUT") {
          putCalls.push({ retryOnStatuses: args.retryOnStatuses });
          throw new Error("GitHub API error 405: Squash merges are not allowed on this repository.");
        }
        throw new Error(`Unexpected API call: ${args.method} ${args.path}`);
      },
    });

    const result = await service.land({ prId: "pr-95", method: "squash", bypassRules: false });

    expect(result.success).toBe(false);
    expect(result.error).toContain("Squash merges are not allowed on this repository.");
    expect(putCalls[0]?.retryOnStatuses).toBeUndefined();
  });

  it("runs gh admin-merge fallback even when the lane worktree is missing", async () => {
    mockChildProcess.spawn.mockImplementation(() => makeFakeGhChild(0));
    const { service } = await setupService({
      worktreePath: null,
      apiRequest: async (args) => {
        if (args.method === "GET" && args.path === "/repos/test-owner/test-repo/pulls/95") {
          return { data: makePull() };
        }
        if (args.method === "PUT") {
          throw new Error("405 Repository rule violations found");
        }
        throw new Error(`Unexpected API call: ${args.method} ${args.path}`);
      },
    });

    const result = await service.land({ prId: "pr-95", method: "squash", bypassRules: true });

    expect(result.success, result.error ?? undefined).toBe(true);
    expect(mockChildProcess.spawn).toHaveBeenCalledWith(
      "gh",
      expect.arrayContaining(["pr", "merge", "95", "--admin"]),
      expect.any(Object),
    );
  });

  it("refreshes the local base branch and lane cache when refresh observes an external merge on wake", async () => {
    const refreshDefaultBranchAfterMerge = vi.fn(async () => undefined);
    const { service, laneService } = await setupService({
      refreshDefaultBranchAfterMerge,
      apiRequest: async (args) => {
        if (args.method === "GET" && args.path === "/repos/test-owner/test-repo/pulls/95") {
          return {
            data: makePull({
              state: "closed",
              merged: true,
              merged_at: "2026-12-01T02:00:00Z",
              updated_at: "2026-12-01T02:00:00Z",
            }),
          };
        }
        if (args.path.endsWith("/status")) return { data: { state: "success", statuses: [] } };
        if (args.path.endsWith("/check-runs")) return { data: { check_runs: [] } };
        if (args.path.endsWith("/reviews")) return { data: [] };
        if (args.path.includes("/compare/")) return { data: { behind_by: 0 } };
        if (args.path === "/graphql") return { data: { data: {} } };
        return { data: [] };
      },
    });

    const refreshed = await service.refresh({ prIds: ["pr-95"] });

    expect(refreshed[0]?.state).toBe("merged");
    expect(laneService.invalidateCache).toHaveBeenCalled();
    expect(refreshDefaultBranchAfterMerge).toHaveBeenCalledWith("main");
  });
});
