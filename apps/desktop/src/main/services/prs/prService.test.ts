import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPrChatWatchStore } from "./prChatWatchStore";
import { createPrWatchService } from "./prWatchService";
import { openFreshKvDb } from "../../../test/freshKvDb";

// ---------------------------------------------------------------------------
// vi.hoisted mock state
// ---------------------------------------------------------------------------
const mockGit = vi.hoisted(() => ({
  runGit: vi.fn(),
  runGitOrThrow: vi.fn(),
  runGitMergeTree: vi.fn(),
}));

const mockChildProcess = vi.hoisted(() => ({
  spawn: vi.fn(),
}));

// ---------------------------------------------------------------------------
// vi.mock — external dependencies
// ---------------------------------------------------------------------------

vi.mock("../git/git", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../git/git")>()),
  runGit: (...args: unknown[]) => mockGit.runGit(...args),
  runGitOrThrow: (...args: unknown[]) => mockGit.runGitOrThrow(...args),
  runGitMergeTree: (...args: unknown[]) => mockGit.runGitMergeTree(...args),
}));

// The worktree check runs git in a real folder; these lanes have none.
vi.mock("../git/gitWorktreeRoot", () => ({ isGitWorktreeRoot: vi.fn(async () => true) }));

// Exercise the mocked child process on Windows as well as Unix. The worker
// would spawn a real gh outside Vitest's module mocks.
vi.mock("../shared/offThreadSpawn", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../shared/offThreadSpawn")>()),
  offThreadSpawnEnabled: () => false,
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: (...args: unknown[]) => mockChildProcess.spawn(...args),
}));

vi.mock("../ai/utils", () => ({
  extractFirstJsonObject: vi.fn(() => null),
}));

vi.mock("../shared/remoteTrackingBranch", () => ({
  fetchRemoteTrackingBranch: vi.fn(),
}));

import { githubReadFailureBackoffMs } from "./githubReadBackoff";
import { fetchRemoteTrackingBranch } from "../shared/remoteTrackingBranch";
import { GitHubRateLimitError } from "../github/githubRateLimit";
import { recordGithubCredentialSuccess, recordGithubOperationFailure } from "../github/githubCredentialHealth";
import {
  createPrService,
  GITHUB_SNAPSHOT_TTL_MS as GITHUB_SNAPSHOT_TTL_MS_FOR_TEST,
} from "./prService";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as any;
}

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

const LANE_ID = "lane-42";
const REPO = { owner: "test-owner", name: "test-repo" };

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

function makeGithubProjectionRow(overrides?: Partial<Record<string, unknown>>) {
  return {
    project_id: "proj-1",
    repo_owner: REPO.owner,
    repo_name: REPO.name,
    github_pr_number: 404,
    github_node_id: "PR_node404",
    github_url: "https://github.com/test-owner/test-repo/pull/404",
    title: "External PR",
    state: "open",
    is_draft: 0,
    base_branch: "main",
    head_branch: "my-feature",
    head_repo_owner: REPO.owner,
    head_repo_name: REPO.name,
    head_sha: "head-sha-404",
    base_sha: "base-sha-404",
    author: "octocat",
    labels_json: "[]",
    is_bot: 0,
    comment_count: 0,
    created_at: "2026-01-03T00:00:00Z",
    updated_at: "2026-01-04T00:00:00Z",
    synced_at: "2026-01-04T00:01:00Z",
    last_event_name: "snapshot",
    last_delivery_id: null,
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
    base: {
      ref: "main",
      repo: {
        owner: { login: REPO.owner },
        name: REPO.name,
      },
    },
    head: { ref: "feature/cached" },
    user: { login: "octocat", type: "User" },
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    labels: [],
    comments: 0,
    ...overrides,
  };
}

function makeUnmappedBranchPull(overrides?: Partial<Record<string, unknown>>) {
  return makeGitHubPull({
    node_id: "PR_node_unmapped",
    number: 404,
    html_url: "https://github.com/test-owner/test-repo/pull/404",
    title: "Unmapped branch PR",
    base: {
      ref: "main",
      repo: {
        owner: { login: REPO.owner },
        name: REPO.name,
      },
    },
    head: {
      ref: "feature/unmapped",
      sha: "head-sha-unmapped",
      user: { login: REPO.owner },
      repo: {
        owner: { login: REPO.owner },
        name: REPO.name,
      },
    },
    ...overrides,
  });
}

function makeGithubService(overrides?: Record<string, unknown>) {
  const getTokenOrThrow = (overrides?.getTokenOrThrow as (() => string) | undefined)
    ?? vi.fn(() => "ghp_mock");
  const apiRequestOverride = overrides?.apiRequest as
    | ((args: { path: string; [key: string]: unknown }) => unknown)
    | undefined;
  const stackApiRequestOverride = overrides?.stackApiRequest as
    | ((args: { path: string; [key: string]: unknown }) => unknown)
    | undefined;
  const {
    apiRequest: _apiRequest,
    stackApiRequest: _stackApiRequest,
    ...remainingOverrides
  } = overrides ?? {};
  return {
    getRepoOrThrow: vi.fn(async () => REPO),
    apiRequest: vi.fn(async (args: { path: string; [key: string]: unknown }) => {
      if (
        args.method === "GET"
        && args.path === `/repos/${REPO.owner}/${REPO.name}/stacks`
      ) {
        if (stackApiRequestOverride) return await stackApiRequestOverride(args);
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
    ...remainingOverrides,
  } as any;
}

function makeGithubStatus(overrides?: Record<string, unknown>) {
  return {
    tokenStored: true,
    patTokenStored: true,
    tokenDecryptionFailed: false,
    storageScope: "app",
    authSource: "pat",
    writeAuthSource: "pat",
    tokenType: "classic",
    connected: true,
    repo: REPO,
    hasOrigin: true,
    userLogin: "octocat",
    scopes: ["repo", "workflow"],
    ghCliPath: null,
    ghAuthError: null,
    checkedAt: "2026-05-10T00:00:00.000Z",
    repoAccessOk: null,
    repoAccessError: null,
    ...overrides,
  };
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

function makeOperationService() {
  return {
    start: vi.fn(() => ({ operationId: "op-1" })),
    finish: vi.fn(),
  } as any;
}

async function flushMicrotasks(times = 10): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await Promise.resolve();
  }
}

function makeProjectConfigService() {
  return {
    get: vi.fn(() => ({ effective: { ai: {} } })),
  } as any;
}

interface BuildServiceOpts {
  githubService?: any;
  laneService?: any;
  db?: any;
  conflictService?: any;
  refreshDefaultBranchAfterMerge?: (baseBranch: string) => Promise<void>;
  projectConfigService?: any;
  onHotRefreshChanged?: () => void;
  operationService?: any;
  /**
   * What `git for-each-ref refs/remotes/` reports. Branch names mean "these are
   * pushed"; `"unavailable"` makes the probe fail. Default is an empty listing,
   * which the unpublished-branch skip reads as "cannot tell" and keeps every
   * targeted lane lookup — the behavior the rest of this file was written
   * against.
   */
  remoteTrackingRefs?: string[] | "unavailable";
  /**
   * The branch a lane's worktree reports from `git rev-parse
   * --symbolic-full-name HEAD`. Default: the branch ADE's lane record names.
   */
  checkedOutBranch?: string;
}

function buildService(opts: BuildServiceOpts = {}) {
  const db = opts.db ?? makeMockDb();
  const githubService = opts.githubService ?? makeGithubService();
  const laneService = opts.laneService ?? makeLaneService();
  const logger = makeLogger();

  mockGit.runGit.mockImplementation(async (args: unknown[], options?: { cwd?: string }) => {
    const command = Array.isArray(args) ? args[0] : null;
    if (command === "rev-parse" && args[1] === "--symbolic-full-name" && args[2] === "HEAD") {
      const lanes: Array<{ worktreePath?: string; branchRef?: string }> = await laneService.list();
      const recorded = lanes.find((lane) => lane.worktreePath === options?.cwd)?.branchRef ?? "";
      const branch = opts.checkedOutBranch ?? recorded.replace(/^refs\/heads\//, "");
      // Git prints `HEAD`, not a ref, for a detached or unborn HEAD.
      return { exitCode: 0, stdout: branch && branch !== "HEAD" ? `refs/heads/${branch}\n` : "HEAD\n", stderr: "" };
    }
    if (command === "rev-list") {
      return { exitCode: 0, stdout: "0\t1\n", stderr: "" };
    }
    if (command === "for-each-ref") {
      const refs = opts.remoteTrackingRefs ?? [];
      if (refs === "unavailable") {
        return { exitCode: 128, stdout: "", stderr: "not a git repository" };
      }
      return { exitCode: 0, stdout: refs.length ? `${refs.join("\n")}\n` : "", stderr: "" };
    }
    if (command === "fetch" || command === "push") {
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (command === "ls-remote") {
      const branch = String(args[3] ?? "feature/unmapped");
      return { exitCode: 0, stdout: `head-sha-unmapped\trefs/heads/${branch}\n`, stderr: "" };
    }
    if (command === "rev-parse" && args[1] === "--verify" && String(args[2] ?? "").startsWith("refs/heads/")) {
      return { exitCode: 1, stdout: "", stderr: "" };
    }
    if (command === "rev-parse" && args[1] === "HEAD") {
      return { exitCode: 0, stdout: "head-sha-unmapped\n", stderr: "" };
    }
    // Make runGit succeed for upstream check (returns exitCode 0 → push path)
    return { exitCode: 0, stdout: "origin/my-feature", stderr: "" };
  });
  // Make push succeed
  mockGit.runGitOrThrow.mockResolvedValue(undefined);

  const service = createPrService({
    db,
    logger,
    projectId: "proj-1",
    projectRoot: "/tmp/test-project",
    laneService,
    operationService: opts.operationService ?? makeOperationService(),
    githubService,
    conflictService: opts.conflictService,
    projectConfigService: opts.projectConfigService ?? makeProjectConfigService(),
    refreshDefaultBranchAfterMerge: opts.refreshDefaultBranchAfterMerge,
    onHotRefreshChanged: opts.onHotRefreshChanged,
    openExternal: vi.fn(async () => {}),
  });

  return { service, db, githubService, laneService, logger };
}

function serviceWithPrBranchActions(service: ReturnType<typeof buildService>["service"]) {
  return service as typeof service & {
    preflightCreateLaneFromPrBranch: (args: { prUrlOrNumber: string; laneName?: string }) => Promise<any>;
    createLaneFromPrBranch: (args: { prUrlOrNumber: string; laneName?: string }) => Promise<any>;
  };
}

function preflightDisposition(preflight: any): string {
  if (typeof preflight?.status === "string") return preflight.status;
  if (typeof preflight?.state === "string") return preflight.state;
  if (typeof preflight?.ok === "boolean") return preflight.ok ? "ready" : "blocked";
  if (typeof preflight?.blocked === "boolean") return preflight.blocked ? "blocked" : "ready";
  return "";
}

function preflightConflicts(preflight: any): unknown[] {
  if (Array.isArray(preflight?.blockingConflicts)) return preflight.blockingConflicts;
  if (Array.isArray(preflight?.conflicts)) return preflight.conflicts;
  if (Array.isArray(preflight?.blockers)) return preflight.blockers;
  if (preflight?.blockingConflict) return [preflight.blockingConflict];
  return [];
}

function installPullRequestRowStore(db: ReturnType<typeof makeMockDb>, initialRows: any[] = []) {
  const rows = [...initialRows];

  // Lane-scoped and ownership lookups carry `detached_at is null`; identity lookups
  // (by row id) deliberately do not. Honouring that here keeps the store faithful to
  // the real queries — without it a detached row looks live to every lookup and the
  // detach behaviour cannot be exercised.
  const liveOnly = (text: string) => text.includes("detached_at is null");
  const matchesLiveness = (row: any, text: string) => !liveOnly(text) || !row.detached_at;

  db.get.mockImplementation((sql: string, params: unknown[] = []) => {
    const text = String(sql);
    if (!text.includes("from pull_requests")) return null;
    if (text.includes("where id = ?")) {
      return rows.find((row) => row.id === params[0] && row.project_id === params[1]) ?? null;
    }
    if (text.includes("lower(repo_owner)") && text.includes("github_pr_number")) {
      const [projectIdParam, owner, name, prNumber] = params;
      return rows.find((row) =>
        row.project_id === projectIdParam
        && String(row.repo_owner).toLowerCase() === String(owner).toLowerCase()
        && String(row.repo_name).toLowerCase() === String(name).toLowerCase()
        && Number(row.github_pr_number) === Number(prNumber)
        && matchesLiveness(row, text)
      ) ?? null;
    }
    if (text.includes("where lane_id = ?")) {
      return rows.find((row) =>
        row.lane_id === params[0] && row.project_id === params[1] && matchesLiveness(row, text)
      ) ?? null;
    }
    return null;
  });

  db.all.mockImplementation((sql: string, params: unknown[] = []) => {
    const text = String(sql);
    if (!text.includes("from pull_requests")) return [];
    if (text.includes("where lane_id = ?")) {
      return rows.filter((row) =>
        row.lane_id === params[0] && row.project_id === params[1] && matchesLiveness(row, text)
      );
    }
    if (text.includes("where project_id = ?")) {
      return rows.filter((row) => row.project_id === params[0] && matchesLiveness(row, text));
    }
    return rows;
  });

  db.run.mockImplementation((sql: string, params: unknown[] = []) => {
    const text = String(sql);
    // Matches ONLY the projection update in `applyProjectionToLinkedPrRows`
    // (its params end `… head_sha, id, project_id`). The substring used to be
    // the bare "update pull_requests", which also matched `upsertRow`'s much
    // longer UPDATE and then read two arbitrary columns as the id/project id —
    // silently finding no row instead of failing loudly.
    if (text.includes("update pull_requests") && text.includes("head_sha = coalesce(?, head_sha)")) {
      const prId = params[12];
      const projectIdParam = params[13];
      const row = rows.find((entry) => entry.id === prId && entry.project_id === projectIdParam);
      if (row) {
        row.repo_owner = params[0];
        row.repo_name = params[1];
        row.github_pr_number = params[2];
        row.github_url = params[3];
        row.github_node_id = params[4];
        row.title = params[5];
        row.state = params[6];
        row.base_branch = params[7] ?? row.base_branch;
        row.head_branch = params[8] ?? row.head_branch;
        row.last_synced_at = params[9];
        row.updated_at = params[10];
        row.head_sha = params[11] ?? row.head_sha ?? null;
      }
      return undefined;
    }
    if (text.includes("update pull_requests") && text.includes("deeplink_footer_opted_out = ?")) {
      const row = rows.find((entry) => entry.id === params[1] && entry.project_id === params[2]);
      if (row) row.deeplink_footer_opted_out = params[0];
      return undefined;
    }
    if (!text.includes("insert into pull_requests(")) return undefined;
    rows.push({
      id: params[0],
      project_id: params[1],
      lane_id: params[2],
      repo_owner: params[3],
      repo_name: params[4],
      github_pr_number: params[5],
      github_url: params[6],
      github_node_id: params[7],
      title: params[8],
      state: params[9],
      base_branch: params[10],
      head_branch: params[11],
      checks_status: params[12],
      review_status: params[13],
      additions: params[14],
      deletions: params[15],
      last_synced_at: params[16],
      created_at: params[17],
      updated_at: params[18],
      merged_at: params[19] ?? null,
      creation_strategy: params[20] ?? null,
      merge_conflicts: params[21] ?? null,
      behind_base_by: params[22] ?? null,
    });
    return undefined;
  });

  return rows;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const VISIBILITY_NOTHING_HIDDEN = {
  data: { data: { repository: { pullRequest: { reviewDecision: null, comments: { nodes: [] }, reviews: { nodes: [] } } } } },
};

describe("prService.getForLane", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function buildGetForLaneService(
    laneOrLanes: ReturnType<typeof makeFakeLane> | ReturnType<typeof makeFakeLane>[],
    rows: Array<ReturnType<typeof makePrRow>>,
    projectionRows: Array<ReturnType<typeof makeGithubProjectionRow>> = [],
    stackRows: Array<Record<string, unknown>> = [],
    stackEntryRows: Array<Record<string, unknown>> = [],
  ) {
    const lanes = Array.isArray(laneOrLanes) ? laneOrLanes : [laneOrLanes];
    const db = makeMockDb();
    db.get.mockImplementation((sql: string, params: unknown[] = []) => {
      if (String(sql).includes("from lanes")) {
        const lane = lanes.find((candidate) => candidate.id === params[0]);
        if (!lane) return null;
        return {
          lane_type: lane.laneType,
          branch_ref: lane.branchRef,
          base_ref: lane.baseRef,
          archived_at: lane.archivedAt ?? null,
        };
      }
      return null;
    });
    db.all.mockImplementation((sql: string, params: unknown[] = []) => {
      const text = String(sql);
      if (text.includes("from github_pr_stack_entries")) {
        return stackEntryRows;
      }
      if (text.includes("from github_pr_stacks")) {
        return stackRows;
      }
      const prKey = (row: Record<string, unknown>) =>
        `${String(row.repo_owner).toLowerCase()}/${String(row.repo_name).toLowerCase()}#${Number(row.github_pr_number)}`;
      if (text.includes("from github_pr_projections")) {
        return projectionRows
          .filter((row) => row.project_id === params[0])
          .map((row) => ({ ...row, mapped_key: prKey(row) }));
      }
      if (text.includes("from pull_requests") && text.includes("as key")) {
        return rows
          .filter((row) => row.project_id === params[0] && (row as Record<string, unknown>).detached_at == null)
          .map((row) => ({ key: prKey(row) }));
      }
      if (text.includes("from pull_requests")) {
        if (text.includes("where lane_id = ?")) {
          return rows.filter((row) => row.lane_id === params[0] && row.project_id === params[1]);
        }
        if (text.includes("where project_id = ?")) {
          return rows.filter((row) => row.project_id === params[0]);
        }
        return rows;
      }
      return [];
    });
    return buildService({ db, laneService: makeLaneService(lanes) }).service;
  }

  it("includes native GitHub stack membership in lane and list summaries", async () => {
    const lane = makeFakeLane({ branchRef: "refs/heads/stack-ui" });
    const service = buildGetForLaneService(
      lane,
      [makePrRow({
        lane_id: lane.id,
        github_pr_number: 91,
        head_branch: "stack-ui",
      })],
      [],
      [{
        project_id: "proj-1",
        repo_owner: REPO.owner,
        repo_name: REPO.name,
        github_stack_number: 18,
        github_stack_id: "5018",
        github_node_id: "STACK_node18",
        base_branch: "main",
        is_open: 1,
        created_at: "2026-07-30T10:00:00Z",
        synced_at: "2026-07-30T10:01:00Z",
        last_error: null,
      }],
      [
        {
          project_id: "proj-1",
          repo_owner: REPO.owner,
          repo_name: REPO.name,
          github_stack_number: 18,
          github_pr_number: 90,
          position: 1,
          state: "open",
          is_draft: 0,
          merged_at: null,
          head_branch: "stack-core",
          head_sha: "sha-core",
        },
        {
          project_id: "proj-1",
          repo_owner: REPO.owner,
          repo_name: REPO.name,
          github_stack_number: 18,
          github_pr_number: 91,
          position: 2,
          state: "open",
          is_draft: 0,
          merged_at: null,
          head_branch: "stack-ui",
          head_sha: "sha-ui",
        },
      ],
    );

    const expectedStack = {
      id: "5018",
      number: 18,
      size: 2,
      position: 2,
      baseBranch: "main",
      // #91 merges together with the open #90 below it.
      openThroughHere: 2,
    };
    expect(service.getForLane(lane.id)?.stack).toEqual(expectedStack);
    expect(service.listAll()[0]?.stack).toEqual(expectedStack);
    await expect(service.listPrsByLane()).resolves.toEqual([
      expect.objectContaining({
        laneId: lane.id,
        number: 91,
        stack: expectedStack,
      }),
    ]);
  });

  it("prefers the PR whose head matches the current lane branch", () => {
    const lane = makeFakeLane({
      branchRef: "refs/heads/current-feature",
    });
    const service = buildGetForLaneService(lane, [
      makePrRow({
        id: "stale-pr",
        lane_id: lane.id,
        github_pr_number: 91,
        head_branch: "old-feature",
        updated_at: "2026-01-03T00:00:00Z",
      }),
      makePrRow({
        id: "current-pr",
        lane_id: lane.id,
        github_pr_number: 92,
        head_branch: "current-feature",
        updated_at: "2026-01-02T00:00:00Z",
      }),
    ]);

    expect(service.getForLane(lane.id)?.githubPrNumber).toBe(92);
  });

});

describe("prService repository-scoped GraphQL mutations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("passes the owning repository for every node-only review mutation", async () => {
    const row = makePrRow();
    const db = makeMockDb();
    installPullRequestRowStore(db, [row]);
    const githubService = makeGithubService({
      apiRequest: vi.fn(async (args: { path: string; body?: unknown }) => {
        if (args.path !== "/graphql") throw new Error(`Unexpected GitHub API path: ${args.path}`);
        const query = String((args.body as { query?: unknown } | undefined)?.query ?? "");
        if (query.includes("query AdeReviewThreadOwner")) {
          const threadId = (args.body as { variables?: { threadId?: string } }).variables?.threadId;
          // thread-2 sits on another PR of the same repository.
          const number = threadId === "thread-1" ? row.github_pr_number : threadId === "thread-2" ? 4242 : null;
          return {
            data: {
              data: {
                node: number == null ? null : {
                  pullRequest: { number, repository: { name: REPO.name, owner: { login: REPO.owner } } },
                },
              },
            },
          };
        }
        if (query.includes("addPullRequestReviewThreadReply")) {
          return {
            data: {
              data: {
                addPullRequestReviewThreadReply: {
                  comment: { id: "PRRC_comment-1", databaseId: 777, body: "reply", author: { login: "octocat" } },
                },
              },
            },
          };
        }
        if (query.includes("resolveReviewThread")) {
          return {
            data: {
              data: { resolveReviewThread: { thread: { id: "thread-1", isResolved: true } } },
            },
          };
        }
        if (query.includes("addReaction")) {
          return {
            data: { data: { addReaction: { reaction: { id: "reaction-1", content: "THUMBS_UP" } } } },
          };
        }
        throw new Error("Unexpected GraphQL operation");
      }),
    });
    const { service } = buildService({ db, githubService });
    const syntheticPrId = `gh:${REPO.owner}/${REPO.name}#${row.github_pr_number}`;

    // The reply carries the REST id that the comment edit endpoint takes.
    const reply = await service.replyToReviewThread({ prId: syntheticPrId, threadId: "thread-1", body: "reply" });
    expect(reply).toEqual(expect.objectContaining({ id: "PRRC_comment-1", githubId: 777 }));
    await service.resolveReviewThread({ prId: syntheticPrId, threadId: "thread-1" });
    // A thread of another PR, or no thread at all, is refused before any write.
    await expect(service.replyToReviewThread({ prId: row.id, threadId: "thread-2", body: "reply" }))
      .rejects.toThrow("does not belong");
    await expect(service.resolveReviewThread({ prId: row.id, threadId: "missing" }))
      .rejects.toThrow("does not belong");
    await service.postReviewComment({ prId: row.id, threadId: "thread-1", body: "reply" });
    await service.setReviewThreadResolved({ prId: row.id, threadId: "thread-1", resolved: true });
    await service.reactToComment({ prId: row.id, commentId: "comment-1", content: "+1" });

    const mutationCalls = githubService.apiRequest.mock.calls
      .map(([args]: [{ body?: unknown }]) => args)
      .filter((args: { body?: unknown }) => /^\s*mutation\b/i.test(
        String((args.body as { query?: unknown } | undefined)?.query ?? ""),
      ));
    expect(mutationCalls).toHaveLength(5);
    for (const call of mutationCalls) {
      expect(call).toEqual(expect.objectContaining({
        capability: "write",
        repo: REPO,
      }));
    }
  });

});

describe("GitHub read failure backoff", () => {
  const START_MS = Date.parse("2026-01-01T00:00:00Z");

  beforeEach(() => {
    vi.clearAllMocks();
  });

  // One restore point for the whole block. A forgotten `finally` would leak a
  // stubbed Date.now into the 6,000 lines of tests that follow. Not
  // restoreAllMocks: on Vitest 0.34 that also wipes the vi.mock factories.
  afterEach(() => {
    vi.spyOn(Date, "now").mockRestore();
  });

  /**
   * Drives the service to the state every snapshot-backoff test starts from:
   * one good snapshot cached, the cache gone stale, and one failed
   * revalidation that armed the ladder.
   */
  async function withArmedSnapshotLadder(opts: BuildServiceOpts = {}) {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(START_MS);
    const githubService = opts.githubService ?? makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus()),
      apiRequest: vi.fn()
        .mockResolvedValueOnce({ data: [makeGitHubPull({ title: "Cached PR" })] })
        .mockRejectedValue(new Error("GitHub API rate limit reached")),
    });
    const { service } = buildService({
      laneService: makeLaneService([]),
      ...opts,
      githubService,
    });

    await service.getGithubSnapshot();
    nowSpy.mockReturnValue(START_MS + GITHUB_SNAPSHOT_TTL_MS_FOR_TEST + 1);
    await service.getGithubSnapshot();
    await flushMicrotasks(30);

    return {
      service,
      githubService,
      nowSpy,
      callCount: () => githubService.apiRequest.mock.calls.length,
      /** Advance to just past the first rung of the armed ladder. */
      advancePastLadder: () => nowSpy.mockReturnValue(
        START_MS + GITHUB_SNAPSHOT_TTL_MS_FOR_TEST + 1
          + githubReadFailureBackoffMs(1, GITHUB_SNAPSHOT_TTL_MS_FOR_TEST) + 1,
      ),
    };
  }

  it("stops re-fetching a stale snapshot while GitHub keeps failing", async () => {
    const armed = await withArmedSnapshotLadder();
    const armedCallCount = armed.callCount();
    expect(armedCallCount).toBe(2);

    // Before the negative cache these reads each re-armed the fetch, because
    // nothing republished the snapshot timestamp on failure.
    for (let i = 0; i < 5; i += 1) {
      const stale = await armed.service.getGithubSnapshot();
      expect(stale.repoPullRequests[0]?.title).toBe("Cached PR");
    }
    await flushMicrotasks(30);
    expect(armed.callCount()).toBe(armedCallCount);

    armed.advancePastLadder();
    await armed.service.getGithubSnapshot();
    await flushMicrotasks(30);
    expect(armed.callCount()).toBe(armedCallCount + 1);
  });

  it("lets a user-initiated refresh through the failure backoff", async () => {
    const armed = await withArmedSnapshotLadder();
    const quietCallCount = armed.callCount();

    await armed.service.getGithubSnapshot();
    await flushMicrotasks(30);
    expect(armed.callCount()).toBe(quietCallCount);

    await expect(armed.service.getGithubSnapshot({ force: true })).rejects.toThrow();
    expect(armed.callCount()).toBeGreaterThan(quietCallCount);
  });

  // `force` means "skip the projection/TTL cache". Focus reconcile and the
  // poller's lane discovery both need that and are not a user retrying a
  // throttled API, so `force` alone must not reopen the tap.
  it("recovers immediately once GitHub answers again", async () => {
    const githubService = makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus()),
      apiRequest: vi.fn()
        .mockResolvedValueOnce({ data: [makeGitHubPull({ title: "Cached PR" })] })
        .mockRejectedValueOnce(new Error("GitHub API rate limit reached"))
        .mockResolvedValue({ data: [makeGitHubPull({ title: "Recovered PR" })] }),
    });
    const armed = await withArmedSnapshotLadder({ githubService });
    await armed.service.getGithubSnapshot({ force: true });
    await flushMicrotasks(30);
    const recoveredCallCount = armed.callCount();

    // A success clears the ladder, so the next stale read revalidates rather
    // than sitting behind a cooldown that no longer describes anything.
    armed.nowSpy.mockReturnValue(START_MS + (GITHUB_SNAPSHOT_TTL_MS_FOR_TEST * 2) + 2);
    await armed.service.getGithubSnapshot();
    await flushMicrotasks(30);
    expect(armed.callCount()).toBeGreaterThan(recoveredCallCount);
  });

  // A snapshot rebuild also reads lanes and SQLite. Arming the GitHub ladder on
  // one of those would silence GitHub for minutes and show the UI a lane error
  // where a GitHub error belongs.
  it("does not replay one repo's failure against a different repo", async () => {
    let repo = { owner: "test-owner", name: "test-repo" };
    const githubService = makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus({ repo })),
      apiRequest: vi.fn()
        .mockResolvedValueOnce({ data: [makeGitHubPull({ title: "Cached PR" })] })
        .mockRejectedValue(new Error("GitHub API rate limit reached")),
    });
    const armed = await withArmedSnapshotLadder({ githubService });
    try {
      const quietCallCount = armed.callCount();
      repo = { owner: "test-owner", name: "other-repo" };

      // Re-pointing the project invalidates the snapshot cache; the old repo's
      // rate-limit error must not become the new repo's answer.
      await armed.service.getGithubSnapshot().catch(() => undefined);
      await flushMicrotasks(30);
      expect(armed.callCount()).toBeGreaterThan(quietCallCount);
    } finally {
      armed.nowSpy.mockRestore();
    }
  });
});

describe("targeted lane branch lookups", () => {
  const START_MS = Date.parse("2026-01-01T00:00:00Z");

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.spyOn(Date, "now").mockRestore();
  });

  it("keeps every targeted lookup when the remote-tracking probe fails", async () => {
    const githubService = makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus()),
      apiRequest: vi.fn(async () => ({ data: [] })),
    });
    const { service } = buildService({
      githubService,
      remoteTrackingRefs: "unavailable",
      laneService: makeLaneService([
        makeFakeLane({ id: "lane-local", branchRef: "refs/heads/feature/never-pushed" }),
      ]),
    });

    await service.getGithubSnapshot({ force: true });

    // Hiding a PR badge is worse than spending one call, so an unusable probe
    // must not be read as "this branch was never pushed".
    expect(githubService.apiRequest).toHaveBeenCalledWith(expect.objectContaining({
      query: expect.objectContaining({ head: `${REPO.owner}:feature/never-pushed` }),
    }));
  });

  // The history sweep exists to recover a merged PR sitting past the fetched
  // page window — and GitHub deletes the head branch on merge, so exactly those
  // branches have no remote-tracking ref left. Applying the skip there would
  // defeat the sweep's whole purpose.
  // A failed branch lookup must arm the ladder rather than fold into the
  // snapshot as a confirmed-empty result, or the next rebuild asks again.
  it("backs a failed lane branch lookup off without starving healthy branches", async () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(START_MS);
    const githubService = makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus()),
      apiRequest: vi.fn(async (args: { query?: Record<string, unknown> }) => {
        if (args.query?.head === `${REPO.owner}:feature/flaky`) {
          throw new Error("temporary GitHub failure");
        }
        return { data: [] };
      }),
    });
    const { service } = buildService({
      githubService,
      laneService: makeLaneService([
        makeFakeLane({ id: "lane-flaky", branchRef: "refs/heads/feature/flaky" }),
        makeFakeLane({ id: "lane-ok", branchRef: "refs/heads/feature/ok" }),
      ]),
    });

    try {
      const callsFor = (branch: string) => githubService.apiRequest.mock.calls.filter(
        ([args]: [any]) => args?.query?.head === `${REPO.owner}:${branch}`,
      ).length;

      await service.getGithubSnapshot({ force: true });
      expect(callsFor("feature/flaky")).toBe(1);
      expect(callsFor("feature/ok")).toBe(1);

      await service.getGithubSnapshot({ force: true });
      expect(callsFor("feature/flaky")).toBe(1);
      expect(callsFor("feature/ok")).toBe(2);

      nowSpy.mockReturnValue(
        START_MS + githubReadFailureBackoffMs(1, GITHUB_SNAPSHOT_TTL_MS_FOR_TEST) + 1,
      );
      await service.getGithubSnapshot({ force: true });
      expect(callsFor("feature/flaky")).toBe(2);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe("prService.getGithubSnapshot", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("allows read-only GitHub App snapshots without a write credential", async () => {
    const githubService = makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus({
        authSource: "app",
        writeAuthSource: "none",
        patTokenStored: false,
        connected: true,
        repoAccessOk: true,
      })),
      getTokenOrThrow: vi.fn(() => {
        throw new Error("GitHub auth missing");
      }),
      apiRequest: vi.fn(async () => ({ data: [] })),
    });
    const { service } = buildService({ githubService, laneService: makeLaneService([]) });

    await expect(service.getGithubSnapshot({ force: true })).resolves.toMatchObject({
      repo: REPO,
      viewerLogin: "octocat",
      repoPullRequests: [],
    });
    expect(githubService.apiRequest).toHaveBeenCalled();
  });

  it("retries a projected snapshot invalidated while exact state totals are loading", async () => {
    let resolveStaleCounts!: (value: unknown) => void;
    const staleCounts = new Promise<unknown>((resolve) => {
      resolveStaleCounts = resolve;
    });
    let resolveFreshCounts!: (value: unknown) => void;
    const freshCounts = new Promise<unknown>((resolve) => {
      resolveFreshCounts = resolve;
    });
    let countRequests = 0;
    const githubService = makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus()),
      apiRequest: vi.fn(async (args: { path: string }) => {
        if (args.path === "/graphql") {
          countRequests += 1;
          return countRequests === 1 ? staleCounts : freshCounts;
        }
        throw new Error(`Unexpected GitHub API path: ${args.path}`);
      }),
    });
    const db = makeMockDb();
    db.all.mockImplementation((sql: string) =>
      String(sql).includes("from github_pr_projections") ? [makeGithubProjectionRow()] : []);
    const { service } = buildService({ db, githubService, laneService: makeLaneService([]) });

    const staleRequest = service.getGithubSnapshot({ includeStateCounts: true, revalidate: false });
    await flushMicrotasks();
    service.invalidateGithubSnapshot();
    const freshRequest = service.getGithubSnapshot({ includeStateCounts: true, revalidate: false });
    await flushMicrotasks();

    resolveFreshCounts({
      data: { data: { repository: {
        open: { totalCount: 2 }, merged: { totalCount: 20 }, closed: { totalCount: 3 },
      } } },
    });
    await expect(freshRequest).resolves.toMatchObject({
      history: { repoPullRequestCounts: { open: 2, merged: 20, closed: 3 } },
    });

    resolveStaleCounts({
      data: { data: { repository: {
        open: { totalCount: 1 }, merged: { totalCount: 10 }, closed: { totalCount: 1 },
      } } },
    });
    await expect(staleRequest).resolves.toMatchObject({
      history: { repoPullRequestCounts: { open: 2, merged: 20, closed: 3 } },
    });
    await expect(service.getGithubSnapshot({ includeStateCounts: true, revalidate: false })).resolves.toMatchObject({
      history: { repoPullRequestCounts: { open: 2, merged: 20, closed: 3 } },
    });
    expect(countRequests).toBe(2);
  });

  it("serves a webhook projection before live GitHub revalidation", async () => {
    const githubService = makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus()),
      apiRequest: vi.fn(async () => ({ data: [] })),
    });
    const projectionRow = {
      project_id: "proj-1",
      repo_owner: REPO.owner,
      repo_name: REPO.name,
      github_pr_number: 222,
      github_node_id: "PR_projection_222",
      github_url: "https://github.com/test-owner/test-repo/pull/222",
      title: "Webhook projected PR",
      state: "open",
      is_draft: 0,
      base_branch: "main",
      head_branch: "feature/webhook",
      head_repo_owner: REPO.owner,
      head_repo_name: REPO.name,
      head_sha: "webhook-head",
      base_sha: "base-sha",
      author: "octocat",
      labels_json: JSON.stringify([{ name: "webhook", color: "4f46e5", description: null }]),
      is_bot: 0,
      comment_count: 3,
      created_at: "2026-05-01T00:00:00Z",
      updated_at: "2026-05-02T00:00:00Z",
      synced_at: "2026-05-02T00:00:01Z",
      last_event_name: "pull_request",
      last_delivery_id: "delivery-projection",
    };
    const db = makeMockDb();
    db.all.mockImplementation((sql: string) => {
      const text = String(sql);
      if (text.includes("from github_pr_projections")) return [projectionRow];
      return [];
    });
    db.get.mockImplementation((sql: string) => {
      const text = String(sql);
      if (text.includes("open_count")) {
        return { open_count: 1, closed_count: 2, merged_count: 3 };
      }
      return null;
    });
    const { service } = buildService({ db, githubService, laneService: makeLaneService([]) });

    const snapshot = await service.getGithubSnapshot();

    expect(snapshot.repoPullRequests).toEqual([
      expect.objectContaining({
        githubPrNumber: 222,
        title: "Webhook projected PR",
        headBranch: "feature/webhook",
        labels: [expect.objectContaining({ name: "webhook" })],
        commentCount: 3,
      }),
    ]);
    expect(snapshot.history?.repoPullRequestCounts).toEqual({
      open: 1,
      closed: 2,
      merged: 3,
    });
    await flushMicrotasks();
    expect(githubService.apiRequest).toHaveBeenCalledWith(expect.objectContaining({
      path: `/repos/${REPO.owner}/${REPO.name}/pulls`,
    }));
  });

  it("keeps one row per PR when its repository was renamed since the projection was kept", async () => {
    // The remote still names the old repository; GitHub answers under the new
    // one. The PR's node id is the same under both names.
    const githubService = makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus()),
      apiRequest: vi.fn(async () => ({
        data: [makeGitHubPull({
          number: 404,
          node_id: "PR_node404",
          title: "Live under the new name",
          updated_at: "2026-05-03T00:00:00Z",
          base: { ref: "main", repo: { owner: { login: REPO.owner }, name: "renamed-repo" } },
        })],
      })),
    });
    const db = makeMockDb();
    db.all.mockImplementation((sql: string) =>
      String(sql).includes("from github_pr_projections") ? [makeGithubProjectionRow({ title: "Kept under the old name" })] : []);
    const { service } = buildService({ db, githubService, laneService: makeLaneService([]) });

    const snapshot = await service.getGithubSnapshot({ force: true });

    expect(snapshot.repoPullRequests.map((item) => [item.id, item.repoName, item.title])).toEqual([
      ["PR_node404", "renamed-repo", "Live under the new name"],
    ]);
  });

  it("settles merged PRs once and clears stale old-name rows after a GitHub repo rename (#2719)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-pr-rename-"));
    const db = await openFreshKvDb(path.join(tmpDir, "ade.db"), makeLogger() as never);
    try {
      const now = "2026-05-03T00:00:00Z";
      db.run(
        "insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values (?, ?, ?, 'main', ?, ?)",
        ["proj-1", tmpDir, "widgets", now, now],
      );
      const seedProjection = (repoName: string, number: number, state: string, updatedAt: string) => {
        db.run(
          `insert into github_pr_projections(
             project_id, repo_owner, repo_name, github_pr_number, github_node_id,
             github_url, title, state, is_draft, base_branch, head_branch,
             head_repo_owner, head_repo_name, head_sha, base_sha, author,
             labels_json, is_bot, comment_count, created_at, updated_at,
             synced_at, last_event_name, last_delivery_id
           ) values (?, ?, ?, ?, ?, ?, ?, ?, 0, 'main', ?, ?, ?, 'abc', 'def', 'alice', '[]', 0, 0, ?, ?, ?, 'snapshot', null)`,
          [
            "proj-1", REPO.owner, repoName, number, `PR_node_${number}`,
            `https://github.com/${REPO.owner}/${repoName}/pull/${number}`,
            `PR #${number}`, state, `feat/${number}`, REPO.owner, repoName,
            "2026-05-01T00:00:00Z", updatedAt, now,
          ],
        );
      };
      // #100 already has both an old open row and a settled canonical merged row.
      seedProjection(REPO.name, 100, "open", "2026-05-01T00:00:00Z");
      seedProjection("renamed-repo", 100, "merged", "2026-05-02T00:00:00Z");
      // #101 was open before the rename and merged on GitHub since.
      seedProjection(REPO.name, 101, "open", "2026-05-01T00:00:00Z");
      // #102 was open before the rename and is still open under the new name.
      seedProjection(REPO.name, 102, "open", "2026-05-01T00:00:00Z");

      const apiRequest = vi.fn(async (req: { path: string }) => {
        if (req.path === `/repos/${REPO.owner}/${REPO.name}/pulls`) {
          return {
            data: [makeGitHubPull({
              number: 102,
              node_id: "PR_node_102",
              title: "Still open under new name",
              state: "open",
              updated_at: "2026-05-03T01:00:00Z",
              base: { ref: "main", repo: { owner: { login: REPO.owner }, name: "renamed-repo" } },
              head: { ref: "feat/102", sha: "abc", repo: { owner: { login: REPO.owner }, name: "renamed-repo" } },
            })],
          };
        }
        if (req.path === `/repos/${REPO.owner}/renamed-repo/pulls/101` || req.path === `/repos/${REPO.owner}/${REPO.name}/pulls/101`) {
          return {
            data: makeGitHubPull({
              number: 101,
              node_id: "PR_node_101",
              title: "Merged after rename",
              state: "closed",
              merged_at: "2026-05-02T12:00:00Z",
              updated_at: "2026-05-02T12:00:00Z",
              base: { ref: "main", repo: { owner: { login: REPO.owner }, name: "renamed-repo" } },
              head: { ref: "feat/101", sha: "abc", repo: { owner: { login: REPO.owner }, name: "renamed-repo" } },
            }),
          };
        }
        throw new Error(`Unexpected GitHub request: ${req.path}`);
      });
      const githubService = makeGithubService({
        getStatus: vi.fn(async () => makeGithubStatus()),
        apiRequest,
      });
      const { service } = buildService({ db: db as never, githubService, laneService: makeLaneService([]) });

      const first = await service.getGithubSnapshot({ force: true });
      expect(first.repo).toEqual({ owner: REPO.owner, name: "renamed-repo" });
      expect(first.repoPullRequests.map((item) => [item.githubPrNumber, item.repoName, item.state])).toEqual([
        [102, "renamed-repo", "open"],
      ]);
      expect(service.listOpenRepoPullRequests().map((item) => [item.number, item.repoName])).toEqual([
        [102, "renamed-repo"],
      ]);
      expect(service.getRepoPullRequestState(101)).toBe("merged");
      expect(service.getRepoPullRequestState(100)).toBe("merged");

      const singlePullCallsAfterFirst = apiRequest.mock.calls
        .map(([req]: [{ path: string }]) => req.path)
        .filter((reqPath) => /\/pulls\/\d+$/.test(reqPath));
      expect(singlePullCallsAfterFirst).toEqual([`/repos/${REPO.owner}/renamed-repo/pulls/101`]);

      // Second complete open sweep must not re-read #100 or #101.
      const second = await service.getGithubSnapshot({ force: true });
      expect(second.repoPullRequests.map((item) => item.githubPrNumber)).toEqual([102]);
      const singlePullCallsAfterSecond = apiRequest.mock.calls
        .map(([req]: [{ path: string }]) => req.path)
        .filter((reqPath) => /\/pulls\/\d+$/.test(reqPath));
      expect(singlePullCallsAfterSecond).toEqual([`/repos/${REPO.owner}/renamed-repo/pulls/101`]);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("caps initial closed-history fetches and reports when more history may exist", async () => {
    const githubService = makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus()),
      apiRequest: vi.fn(async (args: { query?: { page?: number } }) => {
        const page = Number(args.query?.page ?? 1);
        return {
          data: Array.from({ length: 100 }, (_value, index) => makeGitHubPull({
            number: (page - 1) * 100 + index + 1,
            title: `History PR ${(page - 1) * 100 + index + 1}`,
            state: "closed",
            merged_at: index % 2 === 0 ? "2026-05-01T00:00:00Z" : null,
          })),
        };
      }),
    });
    const { service } = buildService({ githubService, laneService: makeLaneService([]) });

    const snapshot = await service.getGithubSnapshot({ force: true, includeExternalClosed: true });

    const repoCalls = githubService.apiRequest.mock.calls.filter(([args]: [{ path?: string }]) =>
      args.path === `/repos/${REPO.owner}/${REPO.name}/pulls`,
    );
    expect(repoCalls).toHaveLength(2);
    expect(repoCalls[0]?.[0]).toEqual(expect.objectContaining({
      query: expect.objectContaining({ state: "all", page: 1 }),
    }));
    expect(repoCalls[1]?.[0]).toEqual(expect.objectContaining({
      query: expect.objectContaining({ state: "all", page: 2 }),
    }));
    expect(snapshot.repoPullRequests).toHaveLength(200);
    expect(snapshot.history).toEqual(expect.objectContaining({
      includeExternalClosed: true,
      pageLimit: 2,
      repoPullRequestsLoaded: 200,
      repoPullRequestsMayHaveMore: true,
    }));
  });

  it("does not inspect repository data when the token is missing", async () => {
    const githubService = makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus({
        tokenStored: false,
        connected: false,
        userLogin: null,
      })),
      apiRequest: vi.fn(async () => ({ data: [makeGitHubPull({ title: "Private live PR" })] })),
    });
    const db = makeMockDb();
    db.all.mockImplementation(() => {
      throw new Error("Repository state should not be inspected without usable GitHub auth.");
    });
    const { service } = buildService({ db, githubService });

    await expect(service.getGithubSnapshot()).rejects.toThrow("GitHub auth missing");
    expect(db.all).not.toHaveBeenCalled();
    expect(githubService.apiRequest).not.toHaveBeenCalled();
  });

  // A GitHub 5xx used to fall through to "GitHub auth is invalid or missing
  // required access. Update it in Settings" — telling the user to replace a
  // credential that was never broken, on the surface they act from most.
  // ADE renewing its own App authorization is not a credential problem, so the
  // snapshot error must not send the user to Settings to replace anything.
  // Corroboration is attached to `unknown` failures too (GitHub answered with
  // something we could not classify). A confirmed incident is positive evidence
  // regardless of how the response itself was classified.
  it("does not return an in-memory GitHub snapshot when token status is invalid", async () => {
    const githubService = makeGithubService({
      getStatus: vi.fn()
        .mockResolvedValueOnce(makeGithubStatus())
        .mockResolvedValueOnce(makeGithubStatus({
          connected: false,
          repoAccessError: "403: Resource not accessible by token",
        })),
      apiRequest: vi.fn(async () => ({ data: [makeGitHubPull({ title: "Private cached PR" })] })),
    });
    const { service } = buildService({ githubService, laneService: makeLaneService([]) });

    const cached = await service.getGithubSnapshot({ force: true });
    expect(cached.repoPullRequests[0]?.title).toBe("Private cached PR");
    githubService.apiRequest.mockClear();

    await expect(service.getGithubSnapshot()).rejects.toThrow("GitHub auth cannot access test-owner/test-repo");
    expect(githubService.apiRequest).not.toHaveBeenCalled();
  });

  it("does not auto-link same-owner fork PRs to matching local lanes", async () => {
    const githubService = makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus()),
      apiRequest: vi.fn(async (args: { path: string }) => {
        if (args.path !== `/repos/${REPO.owner}/${REPO.name}/pulls`) {
          throw new Error(`Unexpected GitHub API path: ${args.path}`);
        }
        return {
          data: [
            makeGitHubPull({
              number: 655,
              title: "Same owner fork PR",
              head: {
                ref: "feature/missed",
                user: { login: REPO.owner },
                repo: { owner: { login: REPO.owner }, name: "fork-repo" },
              },
            }),
          ],
        };
      }),
    });
    const db = makeMockDb();
    const laneService = makeLaneService([
      makeFakeLane({ id: "lane-missed", branchRef: "refs/heads/feature/missed" }),
    ]);
    const { service } = buildService({ db, githubService, laneService });

    const snapshot = await service.getGithubSnapshot({ force: true });

    expect(snapshot.repoPullRequests[0]).toEqual(expect.objectContaining({
      githubPrNumber: 655,
      linkedPrId: null,
      headRepoOwner: REPO.owner,
      headRepoName: "fork-repo",
    }));
    expect(db.run.mock.calls.some(([sql]: [unknown]) => String(sql).includes("insert into pull_requests("))).toBe(false);
  });

  it("keeps GitHub tab snapshots scoped to the current repo", async () => {
    const githubService = makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus()),
      apiRequest: vi.fn(async (args: { path: string }) => ({
        data: args.path === "/search/issues" ? { items: [] } : [],
      })),
    });
    const { service } = buildService({ githubService, laneService: makeLaneService([]) });

    const defaultSnapshot = await service.getGithubSnapshot({ force: true });
    expect(defaultSnapshot.externalPullRequests).toEqual([]);
    expect(githubService.apiRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ path: "/search/issues" }),
    );

    githubService.apiRequest.mockClear();
    const fullHistorySnapshot = await service.getGithubSnapshot({ force: true, includeExternalClosed: true });
    expect(fullHistorySnapshot.externalPullRequests).toEqual([]);
    expect(githubService.apiRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ path: "/search/issues" }),
    );
  });

  it("does not let a superseded open-only snapshot overwrite a fresher cache", async () => {
    let resolveStaleRepo!: (value: unknown) => void;
    const staleRepoRequest = new Promise<unknown>((resolve) => {
      resolveStaleRepo = resolve;
    });
    let resolveFreshRepo!: (value: unknown) => void;
    const freshRepoRequest = new Promise<unknown>((resolve) => {
      resolveFreshRepo = resolve;
    });
    let repoCalls = 0;
    const githubService = makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus()),
      apiRequest: vi.fn(async (args: { path: string }) => {
        if (args.path === `/repos/${REPO.owner}/${REPO.name}/pulls`) {
          repoCalls += 1;
          if (repoCalls === 1) return staleRepoRequest;
          return freshRepoRequest;
        }
        return { data: { items: [] } };
      }),
    });
    const { service } = buildService({ githubService, laneService: makeLaneService([]) });

    const staleRequest = service.getGithubSnapshot({ force: true });
    await flushMicrotasks();
    const freshRequest = service.getGithubSnapshot({ force: true });
    await flushMicrotasks();

    resolveFreshRepo({ data: [makeGitHubPull({ number: 2, title: "Fresh open-only PR" })] });
    await expect(freshRequest).resolves.toEqual(expect.objectContaining({
      repoPullRequests: [expect.objectContaining({ title: "Fresh open-only PR" })],
    }));

    resolveStaleRepo({ data: [makeGitHubPull({ number: 1, title: "Stale open-only PR" })] });
    await expect(staleRequest).resolves.toEqual(expect.objectContaining({
      repoPullRequests: [expect.objectContaining({ title: "Stale open-only PR" })],
    }));

    const cachedSnapshot = await service.getGithubSnapshot();
    expect(cachedSnapshot.repoPullRequests[0]?.title).toBe("Fresh open-only PR");
    expect(repoCalls).toBe(2);
  });

  it("does not let an invalidated in-flight snapshot repopulate an empty cache", async () => {
    let resolveStaleRepo!: (value: unknown) => void;
    const staleRepoRequest = new Promise<unknown>((resolve) => {
      resolveStaleRepo = resolve;
    });
    let resolveFreshRepo!: (value: unknown) => void;
    const freshRepoRequest = new Promise<unknown>((resolve) => {
      resolveFreshRepo = resolve;
    });
    let repoCalls = 0;
    const githubService = makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus()),
      apiRequest: vi.fn(async (args: { path: string }) => {
        if (args.path === `/repos/${REPO.owner}/${REPO.name}/pulls`) {
          repoCalls += 1;
          if (repoCalls === 1) return staleRepoRequest;
          return freshRepoRequest;
        }
        throw new Error(`Unexpected GitHub API path: ${args.path}`);
      }),
    });
    const { service } = buildService({ githubService, laneService: makeLaneService([]) });

    const staleRequest = service.getGithubSnapshot({ force: true });
    await flushMicrotasks();
    service.invalidateGithubSnapshot();

    resolveStaleRepo({ data: [makeGitHubPull({ number: 1, title: "Invalidated PR" })] });
    await expect(staleRequest).resolves.toEqual(expect.objectContaining({
      repoPullRequests: [expect.objectContaining({ title: "Invalidated PR" })],
    }));

    const freshRequest = service.getGithubSnapshot();
    await flushMicrotasks();
    resolveFreshRepo({ data: [makeGitHubPull({ number: 2, title: "Fresh after invalidation" })] });
    await expect(freshRequest).resolves.toEqual(expect.objectContaining({
      repoPullRequests: [expect.objectContaining({ title: "Fresh after invalidation" })],
    }));
    expect(repoCalls).toBe(2);
  });

  it("fetches a targeted same-repo lane branch PR when the repo snapshot window misses it", async () => {
    const githubService = makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus()),
      apiRequest: vi.fn(async (args: { path: string; query?: Record<string, unknown> }) => {
        if (args.path !== `/repos/${REPO.owner}/${REPO.name}/pulls`) {
          throw new Error(`Unexpected GitHub API path: ${args.path}`);
        }
        if (args.query?.head === `${REPO.owner}:feature/missed`) {
          return {
            data: [
              makeGitHubPull({
                number: 222,
                title: "Missed branch PR",
                state: "closed",
                merged_at: null,
                head: {
                  ref: "feature/missed",
                  user: { login: REPO.owner },
                  repo: { owner: { login: REPO.owner }, name: REPO.name },
                },
              }),
            ],
          };
        }
        return {
          data: [
            makeGitHubPull({
              number: 111,
              title: "Recent unrelated PR",
              head: {
                ref: "feature/recent",
                user: { login: REPO.owner },
                repo: { owner: { login: REPO.owner }, name: REPO.name },
              },
            }),
          ],
        };
      }),
    });
    const lane = makeFakeLane({ branchRef: "refs/heads/feature/missed" });
    const db = makeMockDb();
    const { service } = buildService({ db, githubService, laneService: makeLaneService([lane]) });

    const snapshot = await service.getGithubSnapshot({ force: true });

    expect(githubService.apiRequest).toHaveBeenCalledWith(expect.objectContaining({
      query: expect.objectContaining({ head: `${REPO.owner}:feature/missed` }),
    }));
    expect(snapshot.repoPullRequests).toEqual(expect.arrayContaining([
      expect.objectContaining({
        githubPrNumber: 222,
        title: "Missed branch PR",
        state: "closed",
        headRepoOwner: REPO.owner,
        headRepoName: REPO.name,
      }),
    ]));
    expect(db.run).toHaveBeenCalledWith(
      expect.stringContaining("insert into pull_requests("),
      expect.arrayContaining([LANE_ID, REPO.owner, REPO.name, 222, "Missed branch PR", "closed", "main", "feature/missed"]),
    );
  });

  it("continues targeted lane branch PR lookups after one branch lookup fails", async () => {
    const githubService = makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus()),
      apiRequest: vi.fn(async (args: { path: string; query?: Record<string, unknown> }) => {
        if (args.path !== `/repos/${REPO.owner}/${REPO.name}/pulls`) {
          throw new Error(`Unexpected GitHub API path: ${args.path}`);
        }
        if (args.query?.head === `${REPO.owner}:feature/flaky`) {
          throw new Error("temporary GitHub failure");
        }
        if (args.query?.head === `${REPO.owner}:feature/missed`) {
          return {
            data: [
              makeGitHubPull({
                number: 222,
                title: "Missed branch PR",
                state: "closed",
                merged_at: null,
                head: {
                  ref: "feature/missed",
                  user: { login: REPO.owner },
                  repo: { owner: { login: REPO.owner }, name: REPO.name },
                },
              }),
            ],
          };
        }
        return {
          data: [
            makeGitHubPull({
              number: 111,
              title: "Recent unrelated PR",
              head: {
                ref: "feature/recent",
                user: { login: REPO.owner },
                repo: { owner: { login: REPO.owner }, name: REPO.name },
              },
            }),
          ],
        };
      }),
    });
    const db = makeMockDb();
    const laneService = makeLaneService([
      makeFakeLane({ id: "lane-flaky", branchRef: "refs/heads/feature/flaky" }),
      makeFakeLane({ branchRef: "refs/heads/feature/missed" }),
    ]);
    const { service } = buildService({ db, githubService, laneService });

    const snapshot = await service.getGithubSnapshot({ force: true });

    expect(githubService.apiRequest).toHaveBeenCalledWith(expect.objectContaining({
      query: expect.objectContaining({ head: `${REPO.owner}:feature/flaky` }),
    }));
    expect(githubService.apiRequest).toHaveBeenCalledWith(expect.objectContaining({
      query: expect.objectContaining({ head: `${REPO.owner}:feature/missed` }),
    }));
    expect(snapshot.repoPullRequests).toEqual(expect.arrayContaining([
      expect.objectContaining({
        githubPrNumber: 222,
        title: "Missed branch PR",
      }),
    ]));
    expect(db.run).toHaveBeenCalledWith(
      expect.stringContaining("insert into pull_requests("),
      expect.arrayContaining([LANE_ID, REPO.owner, REPO.name, 222, "Missed branch PR", "closed", "main", "feature/missed"]),
    );
  });

  it("updates an existing repo PR row during lane PR backfill instead of duplicating it", async () => {
    const githubService = makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus()),
      apiRequest: vi.fn()
        .mockResolvedValueOnce({
          data: [
            makeGitHubPull({
              number: 134,
              title: "QA pass",
              head: {
                ref: "feature/cached",
                user: { login: REPO.owner },
                repo: { owner: { login: REPO.owner }, name: REPO.name },
              },
            }),
          ],
        })
        .mockResolvedValueOnce({ data: { items: [] } }),
    });
    const db = makeMockDb();
    const existing = makePrRow({
      id: "existing-pr",
      lane_id: LANE_ID,
      github_pr_number: 134,
      head_branch: "old-feature",
      checks_status: "passing",
      checks_reason: "required checks passed",
      review_status: "requested",
      last_synced_at: "2026-01-02T00:00:00.000Z",
    });
    db.get.mockImplementation((sql: string, params: unknown[]) => {
      const text = String(sql);
      if (text.includes("github_pr_number") && params[0] === "proj-1" && params[3] === 134) {
        return existing;
      }
      return null;
    });
    const lane = makeFakeLane({ branchRef: "refs/heads/feature/cached" });
    const { service } = buildService({ db, githubService, laneService: makeLaneService([lane]) });

    await service.getGithubSnapshot({ force: true });

    expect(db.run).toHaveBeenCalledWith(
      expect.stringContaining("update pull_requests"),
      expect.arrayContaining(["existing-pr", "proj-1"]),
    );
    // The pull list only carries state and branch. Mapping its row onto an
    // already-tracked PR must keep the live verdicts; resetting them to "none"
    // is what re-announced the same review request on every poll.
    const update = db.run.mock.calls.find(
      ([sql, params]: [unknown, unknown[]]) =>
        String(sql).includes("update pull_requests") && params.includes("existing-pr"),
    );
    expect(update?.[1]).toEqual(expect.arrayContaining(["passing", "requested"]));
    expect(db.run).not.toHaveBeenCalledWith(
      expect.stringContaining("insert into pull_requests("),
      expect.anything(),
    );
  });
});

describe("prService.ingestGithubWebhook", () => {
  // Several tests fake timers to flush the coalesced `prs-updated`. A failed
  // assertion must not leave fake timers on for the tests after it.
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("deduplicates GitHub webhook deliveries by delivery id", async () => {
    const db = makeMockDb();
    db.get.mockImplementation((sql: string) => {
      if (String(sql).includes("from github_webhook_deliveries")) {
        return { id: "delivery-row-1", status: "processed" };
      }
      return null;
    });
    const { service } = buildService({ db });

    const result = await service.ingestGithubWebhook({
      eventName: "pull_request",
      deliveryId: "delivery-1",
      payload: { pull_request: makeGitHubPull() },
    });

    expect(result).toEqual(expect.objectContaining({
      processed: false,
      duplicate: true,
      reason: "processed",
    }));
    expect(db.run).not.toHaveBeenCalled();
  });

  it("allows errored GitHub webhook deliveries to retry with the same delivery id", async () => {
    const db = makeMockDb();
    db.get.mockImplementation((sql: string) => {
      if (String(sql).includes("from github_webhook_deliveries")) {
        return { id: "delivery-row-error", status: "error" };
      }
      return null;
    });
    const { service } = buildService({ db });

    const result = await service.ingestGithubWebhook({
      eventName: "ping",
      deliveryId: "delivery-retry",
      payload: {
        repository: {
          full_name: `${REPO.owner}/${REPO.name}`,
          owner: { login: REPO.owner },
          name: REPO.name,
        },
      },
    });

    expect(result).toEqual(expect.objectContaining({
      processed: false,
      duplicate: false,
      repoOwner: REPO.owner,
      repoName: REPO.name,
      reason: "unsupported_event",
    }));
    expect(db.run).toHaveBeenCalledWith(
      expect.stringContaining("update github_webhook_deliveries"),
      expect.arrayContaining(["delivery-retry", "ping", "received", "delivery-row-error", "proj-1"]),
    );
  });

  it("updates the webhook projection, linked PR row, and PR event stream", async () => {
    const db = makeMockDb();
    const rows = installPullRequestRowStore(db, [
      makePrRow({
        github_pr_number: 90,
        title: "Before webhook",
        state: "open",
        head_branch: "my-feature",
      }),
    ]);
    const { service } = buildService({
      db,
      laneService: makeLaneService([makeFakeLane({ branchRef: "refs/heads/my-feature" })]),
    });
    const events: unknown[] = [];
    service.setEventEmitter((event) => events.push(event));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const result = await service.ingestGithubWebhook({
      eventName: "pull_request",
      deliveryId: "delivery-2",
      payload: {
        action: "synchronize",
        repository: {
          full_name: `${REPO.owner}/${REPO.name}`,
          owner: { login: REPO.owner },
          name: REPO.name,
        },
        pull_request: makeGitHubPull({
          number: 90,
          node_id: "PR_webhook_90",
          html_url: "https://github.com/test-owner/test-repo/pull/90",
          title: "After webhook",
          draft: true,
          updated_at: "2026-05-03T00:00:00Z",
          base: {
            ref: "main",
            sha: "base-sha",
            repo: { owner: { login: REPO.owner }, name: REPO.name },
          },
          head: {
            ref: "my-feature",
            sha: "head-sha-webhook",
            user: { login: REPO.owner },
            repo: { owner: { login: REPO.owner }, name: REPO.name },
          },
          labels: [{ name: "webhook", color: "10b981" }],
          comments: 5,
        }),
      },
    });

    expect(result).toEqual(expect.objectContaining({
      processed: true,
      duplicate: false,
      repoOwner: REPO.owner,
      repoName: REPO.name,
      githubPrNumber: 90,
      linkedPrIds: ["pr-row-1"],
      reason: null,
    }));
    expect(rows[0]).toEqual(expect.objectContaining({
      title: "After webhook",
      state: "draft",
      github_node_id: "PR_webhook_90",
      head_sha: "head-sha-webhook",
      last_synced_at: expect.any(String),
    }));
    expect(db.run).toHaveBeenCalledWith(
      expect.stringContaining("insert into github_pr_projections"),
      expect.arrayContaining([REPO.owner, REPO.name, 90, "PR_webhook_90", "After webhook", "draft"]),
    );
    // The event waits for the burst window, then carries the new row.
    expect(events.filter((event: any) => event.type === "prs-updated")).toHaveLength(0);
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    expect(events).toContainEqual(expect.objectContaining({
      type: "prs-updated",
      prs: [expect.objectContaining({ title: "After webhook", state: "draft" })],
    }));
  });

  // After a relay outage, hours of old deliveries arrive at once.
  it.each([
    { name: "keeps a merge when an older open event arrives", saved: "merged", eventAt: "2026-05-01T08:00:00Z", expected: "merged", contradicted: true },
    { name: "keeps a merge when an event with a later time says open", saved: "merged", eventAt: "2026-05-01T12:00:00Z", expected: "merged", contradicted: true },
    { name: "keeps a close when an older open event arrives", saved: "closed", eventAt: "2026-05-01T08:00:00Z", expected: "closed", contradicted: true },
    { name: "keeps a merge when an older close event arrives", saved: "merged", eventAt: "2026-05-01T08:00:00Z", eventState: "closed", expected: "merged", contradicted: true },
    { name: "applies a real reopen", saved: "closed", eventAt: "2026-05-01T12:00:00Z", expected: "open", contradicted: undefined },
  ])("$name", async ({ saved, eventAt, eventState = "open", expected, contradicted }) => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-05-01T18:00:00Z") });
    const db = makeMockDb();
    const rows = installPullRequestRowStore(db, [
      makePrRow({ github_pr_number: 90, state: saved, updated_at: "2026-05-01T10:00:00Z", head_branch: "my-feature" }),
    ]);
    const { service } = buildService({ db });

    const delivery = {
      eventName: "pull_request",
      deliveryId: "delivery-replayed",
      payload: {
        action: "reopened",
        repository: { full_name: `${REPO.owner}/${REPO.name}`, owner: { login: REPO.owner }, name: REPO.name },
        pull_request: makeGitHubPull({ number: 90, updated_at: eventAt, state: eventState }),
      },
    };
    const result = await service.ingestGithubWebhook(delivery);

    expect(rows[0].state).toBe(expected);
    expect(result.contradicted).toBe(contradicted);

    // A brain that restarts half-way gets its saved deliveries again: still not news.
    const readRows = db.get.getMockImplementation()!;
    db.get.mockImplementation((sql: string, params?: unknown[]) =>
      String(sql).includes("from github_webhook_deliveries") ? { id: "saved", status: "processed" } : readRows(sql, params));
    const sentAgain = await service.ingestGithubWebhook(delivery);
    expect(sentAgain.duplicate).toBe(true);
    expect(sentAgain.contradicted).toBe(contradicted);
  });

  /**
   * A CI run delivers dozens of `check_run` webhooks in a few seconds. One
   * full-list `prs-updated` for each put megabytes on the runtime event stream
   * and made a remote desktop's RPC channel close again and again.
   */
  // A burst ends in one event once it goes quiet, but a stream that never goes
  // quiet (a long CI run) must still refresh consumers every 2 s.
  // The coalesced event fires from a timer. The project runtime can close its
  // database inside the window, and a throw from a timer callback exits the
  // brain.
  it("logs, not throws, when the coalesced PR update fires after the database closed", async () => {
    const db = makeMockDb();
    installPullRequestRowStore(db, [makePrRow({ github_pr_number: 90, head_branch: "my-feature" })]);
    const { service, logger } = buildService({ db, laneService: makeLaneService([]) });
    const events: unknown[] = [];
    service.setEventEmitter((event) => events.push(event));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await service.ingestGithubWebhook({
        eventName: "check_run",
        deliveryId: "check-run-closed-db",
        payload: {
          action: "completed",
          repository: { full_name: `${REPO.owner}/${REPO.name}`, owner: { login: REPO.owner }, name: REPO.name },
          check_run: {
            pull_requests: [{
              number: 90,
              head: { ref: "my-feature", repo: { owner: { login: REPO.owner }, name: REPO.name } },
              base: { ref: "main", repo: { owner: { login: REPO.owner }, name: REPO.name } },
            }],
          },
        },
      });
      db.all.mockImplementation(() => {
        throw new Error("database is not open");
      });
      expect(() => vi.runOnlyPendingTimers()).not.toThrow();
      expect(events.filter((event: any) => event.type === "prs-updated")).toHaveLength(0);
      expect(logger.warn).toHaveBeenCalledWith("prs.coalesced_update_failed", { error: "database is not open" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconciles and transactionally replaces the whole GitHub stack after a stacked webhook", async () => {
    const db = makeMockDb();
    const githubService = makeGithubService({
      apiRequest: vi.fn(async (args: { path: string }) => {
        expect(args.path).toBe(`/repos/${REPO.owner}/${REPO.name}/stacks/18`);
        return {
          data: {
            id: 5018,
            number: 18,
            node_id: "STACK_node18",
            base: { ref: "main" },
            open: true,
            created_at: "2026-07-30T10:00:00Z",
            pull_requests: [
              {
                number: 90,
                state: "open",
                draft: false,
                merged_at: null,
                head: { ref: "stack/core", sha: "sha-core" },
              },
              {
                number: 91,
                state: "open",
                draft: true,
                merged_at: null,
                head: { ref: "stack/ui", sha: "sha-ui" },
              },
            ],
          },
        };
      }),
    });
    const { service } = buildService({ db, githubService, laneService: makeLaneService([]) });

    const result = await service.ingestGithubWebhook({
      eventName: "pull_request",
      deliveryId: "delivery-stacked",
      payload: {
        action: "stacked",
        repository: {
          full_name: `${REPO.owner}/${REPO.name}`,
          owner: { login: REPO.owner },
          name: REPO.name,
        },
        stack: {
          id: 5018,
          number: 18,
          size: 2,
          position: 1,
          base: { ref: "main", sha: "sha-main" },
        },
        pull_request: makeGitHubPull({
          number: 90,
          stack: {
            id: 5018,
            number: 18,
            size: 2,
            position: 1,
            base: { ref: "main", sha: "sha-main" },
          },
        }),
      },
    });
    await flushMicrotasks();

    expect(result).toEqual(expect.objectContaining({
      processed: true,
      githubPrNumber: 90,
    }));
    expect(githubService.apiRequest).toHaveBeenCalledTimes(1);
    expect(db.run).toHaveBeenCalledWith("begin immediate");
    expect(db.run).toHaveBeenCalledWith(
      expect.stringContaining("insert into github_pr_stacks"),
      expect.arrayContaining(["proj-1", REPO.owner, REPO.name, 18, "5018", "STACK_node18", "main"]),
    );
    expect(db.run).toHaveBeenCalledWith(
      expect.stringContaining("delete from github_pr_stack_entries"),
      ["proj-1", REPO.owner, REPO.name, 18],
    );
    expect(db.run).toHaveBeenCalledWith(
      expect.stringContaining("github_pr_number = ?"),
      ["proj-1", REPO.owner, REPO.name, 91, 18],
    );
    expect(db.run).toHaveBeenCalledWith(
      expect.stringContaining("insert into github_pr_stack_entries"),
      expect.arrayContaining(["proj-1", REPO.owner, REPO.name, 18, 91, 2, "open", 1]),
    );
    expect(db.run).toHaveBeenCalledWith("commit");
  });

  it("atomically reconciles the repository when a pull request moves between stacks", async () => {
    const db = makeMockDb();
    db.get.mockImplementation((sql: string) => {
      if (String(sql).includes("from github_pr_stack_entries")) {
        return { github_stack_number: 17 };
      }
      return null;
    });
    const githubService = makeGithubService({
      apiRequest: vi.fn(async (args: { path: string }) => {
        throw new Error(`Unexpected item stack read: ${args.path}`);
      }),
      stackApiRequest: vi.fn(async () => ({
        data: [
          {
            id: 5017,
            number: 17,
            base: { ref: "main" },
            open: true,
            created_at: "2026-07-30T09:00:00Z",
            pull_requests: [{
              number: 89,
              state: "open",
              draft: false,
              merged_at: null,
              head: { ref: "stack/remaining", sha: "sha-remaining" },
            }],
          },
          {
            id: 5018,
            number: 18,
            base: { ref: "main" },
            open: true,
            created_at: "2026-07-30T10:00:00Z",
            pull_requests: [{
              number: 90,
              state: "open",
              draft: false,
              merged_at: null,
              head: { ref: "stack/moved", sha: "sha-moved" },
            }],
          },
        ],
        linkHeader: null,
      })),
    });
    const { service } = buildService({ db, githubService, laneService: makeLaneService([]) });

    await service.ingestGithubWebhook({
      eventName: "pull_request",
      deliveryId: "delivery-restacked",
      payload: {
        action: "stacked",
        repository: {
          full_name: `${REPO.owner}/${REPO.name}`,
          owner: { login: REPO.owner },
          name: REPO.name,
        },
        pull_request: makeGitHubPull({
          number: 90,
          stack: {
            id: 5018,
            number: 18,
            size: 1,
            position: 1,
            base: { ref: "main", sha: "sha-main" },
          },
        }),
      },
    });

    expect(githubService.apiRequest).not.toHaveBeenCalledWith(expect.objectContaining({
      path: `/repos/${REPO.owner}/${REPO.name}/stacks/18`,
    }));
    expect(githubService.apiRequest).toHaveBeenCalledWith({
      method: "GET",
      path: `/repos/${REPO.owner}/${REPO.name}/stacks`,
      query: { per_page: 100, page: 1 },
    });
    expect(db.run).toHaveBeenCalledWith(
      expect.stringContaining("delete from github_pr_stacks"),
      ["proj-1", REPO.owner, REPO.name],
    );
    expect(db.run).toHaveBeenCalledWith(
      expect.stringContaining("insert into github_pr_stacks"),
      expect.arrayContaining([17, "5017", "main", 1]),
    );
    expect(db.run).toHaveBeenCalledWith(
      expect.stringContaining("insert into github_pr_stacks"),
      expect.arrayContaining([18, "5018", "main", 1]),
    );
  });

  it("reconciles a previously known stack when a later PR webhook omits stack metadata", async () => {
    const db = makeMockDb();
    db.get.mockImplementation((sql: string) => {
      if (String(sql).includes("from github_pr_stack_entries")) {
        return { github_stack_number: 18 };
      }
      return null;
    });
    const githubService = makeGithubService({
      apiRequest: vi.fn(async () => ({
        data: {
          id: 5018,
          number: 18,
          base: { ref: "main" },
          open: false,
          created_at: "2026-07-30T10:00:00Z",
          pull_requests: [
            {
              number: 90,
              state: "closed",
              draft: false,
              merged_at: "2026-07-30T12:00:00Z",
              head: { ref: "stack/core", sha: "sha-core" },
            },
          ],
        },
      })),
    });
    const { service } = buildService({ db, githubService, laneService: makeLaneService([]) });

    await service.ingestGithubWebhook({
      eventName: "pull_request",
      deliveryId: "delivery-merged",
      payload: {
        action: "closed",
        repository: {
          full_name: `${REPO.owner}/${REPO.name}`,
          owner: { login: REPO.owner },
          name: REPO.name,
        },
        pull_request: makeGitHubPull({
          number: 90,
          state: "closed",
          merged_at: "2026-07-30T12:00:00Z",
        }),
      },
    });
    await flushMicrotasks();

    expect(githubService.apiRequest).toHaveBeenCalledWith({
      method: "GET",
      path: `/repos/${REPO.owner}/${REPO.name}/stacks/18`,
    });
    expect(db.run).toHaveBeenCalledWith(
      expect.stringContaining("insert into github_pr_stacks"),
      expect.arrayContaining([18, "5018", "main", 0]),
    );
  });

  it("falls back to the repository list when a known stack has dissolved", async () => {
    const db = makeMockDb();
    db.get.mockImplementation((sql: string) => {
      if (String(sql).includes("from github_pr_stack_entries")) {
        return { github_stack_number: 18 };
      }
      return null;
    });
    const apiRequest = vi.fn().mockRejectedValueOnce(new Error("Not Found"));
    const stackApiRequest = vi.fn().mockResolvedValueOnce({ data: [], linkHeader: null });
    const githubService = makeGithubService({ apiRequest, stackApiRequest });
    const { service } = buildService({ db, githubService, laneService: makeLaneService([]) });

    const result = await service.ingestGithubWebhook({
      eventName: "pull_request",
      deliveryId: "delivery-unstacked",
      payload: {
        action: "synchronize",
        repository: {
          full_name: `${REPO.owner}/${REPO.name}`,
          owner: { login: REPO.owner },
          name: REPO.name,
        },
        pull_request: makeGitHubPull({ number: 90, stack: null }),
      },
    });

    expect(result.processed).toBe(true);
    expect(githubService.apiRequest).toHaveBeenNthCalledWith(2, {
      method: "GET",
      path: `/repos/${REPO.owner}/${REPO.name}/stacks`,
      query: { per_page: 100, page: 1 },
    });
    expect(stackApiRequest).toHaveBeenCalledWith({
      method: "GET",
      path: `/repos/${REPO.owner}/${REPO.name}/stacks`,
      query: { per_page: 100, page: 1 },
    });
    expect(db.run).toHaveBeenCalledWith("begin immediate");
    expect(db.run).toHaveBeenCalledWith(
      expect.stringContaining("delete from github_pr_stacks"),
      ["proj-1", REPO.owner, REPO.name],
    );
    expect(db.run).toHaveBeenCalledWith("commit");
  });

  it("keeps a webhook processed when both stack reconciliation reads fail", async () => {
    const db = makeMockDb();
    db.get.mockImplementation((sql: string) => {
      if (String(sql).includes("from github_pr_stack_entries")) {
        return { github_stack_number: 18 };
      }
      return null;
    });
    const apiRequest = vi.fn().mockRejectedValueOnce(new Error("Stack read timed out"));
    const stackApiRequest = vi.fn().mockRejectedValueOnce(new Error("Repository stack list timed out"));
    const githubService = makeGithubService({ apiRequest, stackApiRequest });
    const { service } = buildService({ db, githubService, laneService: makeLaneService([]) });

    const result = await service.ingestGithubWebhook({
      eventName: "pull_request",
      deliveryId: "delivery-stack-read-failed",
      payload: {
        action: "synchronize",
        repository: {
          full_name: `${REPO.owner}/${REPO.name}`,
          owner: { login: REPO.owner },
          name: REPO.name,
        },
        pull_request: makeGitHubPull({ number: 90, stack: null }),
      },
    });

    expect(result.processed).toBe(true);
    expect(githubService.apiRequest).toHaveBeenCalledTimes(2);
    expect(apiRequest).toHaveBeenCalledTimes(1);
    expect(stackApiRequest).toHaveBeenCalledTimes(1);
    expect(db.run).toHaveBeenCalledWith(
      expect.stringContaining("raw_payload_json = null"),
      expect.arrayContaining(["processed"]),
    );
  });

});

describe("prService.listWithConflicts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("batches conflict analysis against all active lanes, including non-PR peers", async () => {
    const prLane = makeFakeLane({ id: "lane-pr", name: "PR lane" });
    const peerLane = makeFakeLane({ id: "lane-peer", name: "Peer lane" });
    const db = makeMockDb();
    db.all.mockImplementation((sql: string) => {
      if (String(sql).includes("from pull_requests")) {
        return [makePrRow({ id: "pr-1", lane_id: "lane-pr" })];
      }
      return [];
    });
    const conflictService = {
      getBatchAssessment: vi.fn(async () => ({
        lanes: [
          { laneId: "lane-pr", status: "conflict-predicted", overlappingFileCount: 1 },
          { laneId: "lane-peer", status: "clean", overlappingFileCount: 1 },
        ],
        matrix: [
          { laneAId: "lane-pr", laneBId: "lane-peer", riskLevel: "high", overlapCount: 1 },
        ],
        overlaps: [
          { laneAId: "lane-pr", laneBId: "lane-peer", files: ["src/shared.ts"] },
        ],
      })),
    };
    const laneService = makeLaneService([prLane, peerLane]);
    const { service } = buildService({ db, laneService, conflictService });

    const rows = await service.listWithConflicts({ includeConflictAnalysis: true });

    expect(laneService.list).toHaveBeenCalledWith({ includeArchived: false, includeStatus: false });
    expect(conflictService.getBatchAssessment).toHaveBeenCalledWith({ lanes: [prLane, peerLane] });
    expect(rows[0]?.conflictAnalysis).toEqual(expect.objectContaining({
      prId: "pr-1",
      laneId: "lane-pr",
      riskLevel: "high",
      overlapCount: 1,
      conflictPredicted: true,
      peerConflicts: [
        {
          peerId: "lane-peer",
          peerName: "Peer lane",
          riskLevel: "high",
          overlapFiles: ["src/shared.ts"],
        },
      ],
    }));
  });

});

describe("prService.getStatus", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps the previous checks rollup when the check-runs fetch fails", async () => {
    // ADE-135: `bestEffort` turns a 403/rate-limit on /check-runs into `[]`,
    // which is byte-identical to "this commit has no checks". Recomputing from
    // that flipped a green PR to `not_run` and persisted it — and the row
    // replicates to iOS, so a transient GitHub blip became a durable lie.
    const row = makePrRow({
      id: "pr-fetchfail",
      github_pr_number: 91,
      checks_status: "passing",
      checks_reason: null,
    });
    const db = makeMockDb();
    installPullRequestRowStore(db, [row]);
    let checkRunCalls = 0;
    const githubService = makeGithubService({
      apiRequest: vi.fn(async (args: { method?: string; path: string }) => {
        if (args.path === "/repos/test-owner/test-repo/pulls/91") {
          return {
            data: makeGitHubPull({
              number: 91,
              html_url: row.github_url,
              title: row.title,
              mergeable: true,
              mergeable_state: "clean",
              head: { ref: "my-feature", sha: "head-sha" },
              base: { ref: "main", sha: "base-sha" },
            }),
          };
        }
        if (args.path === "/repos/test-owner/test-repo/commits/head-sha/status") {
          return { data: { state: "", statuses: [] } };
        }
        if (args.path === "/repos/test-owner/test-repo/commits/head-sha/check-runs") {
          checkRunCalls += 1;
          throw new Error("403 rate limit exceeded");
        }
        if (args.path === "/repos/test-owner/test-repo/pulls/91/reviews") return { data: [] };
        if (args.path.includes("/compare/")) return { data: { behind_by: 0 } };
        if (args.path.includes("/rules/branches/")) return { data: [] };
        if (args.path.includes("/protection")) return { data: {} };
        if (args.method === "POST" && args.path === "/graphql") {
          return {
            data: {
              data: {
                repository: {
                  viewerPermission: "WRITE",
                  pullRequest: {
                    mergeable: "MERGEABLE",
                    mergeStateStatus: "CLEAN",
                    reviewDecision: null,
                    headRefOid: "head-sha",
                    baseRef: { branchProtectionRule: null },
                    latestOpinionatedReviews: { nodes: [] },
                  },
                },
              },
            },
          };
        }
        return { data: {} };
      }),
    });
    const { service } = buildService({ db, githubService });

    const status = await service.getStatus("pr-fetchfail");
    // Said in the status: this verdict can be about an earlier commit.
    expect(status.checksUnread).toBe(true);

    expect(checkRunCalls, "check-runs must actually have been attempted").toBe(1);
    expect(status.checksStatus).toBe("passing");
    expect(status.checksStatus).not.toBe("not_run");
  });

  it("maps the authoritative GraphQL merge box into status", async () => {
    const row = makePrRow({ id: "pr-mergebox", github_pr_number: 95 });
    const db = makeMockDb();
    installPullRequestRowStore(db, [row]);
    const githubService = makeGithubService({
      apiRequest: vi.fn(async (args: { method?: string; path: string }) => {
        if (args.path === "/repos/test-owner/test-repo/pulls/95") {
          return {
            data: makeGitHubPull({
              number: 95,
              html_url: row.github_url,
              title: row.title,
              // REST mergeable disagrees; GraphQL merge box should win.
              mergeable: false,
              mergeable_state: "blocked",
              head: { ref: "my-feature", sha: "head-95" },
              base: { ref: "main", sha: "base-95" },
            }),
          };
        }
        if (args.path === "/repos/test-owner/test-repo/commits/head-95/status") {
          return { data: { state: "success", statuses: [] } };
        }
        if (args.path === "/repos/test-owner/test-repo/commits/head-95/check-runs") {
          return { data: { check_runs: [] } };
        }
        if (args.path === "/repos/test-owner/test-repo/pulls/95/reviews") {
          return { data: [] };
        }
        if (args.path === "/repos/test-owner/test-repo/compare/base-95...head-95") {
          return { data: { behind_by: 0 } };
        }
        if (args.method === "POST" && args.path === "/graphql") {
          return {
            data: {
              data: {
                repository: {
                  viewerPermission: "ADMIN",
                  pullRequest: {
                    mergeable: "MERGEABLE",
                    mergeStateStatus: "UNSTABLE",
                    reviewDecision: "APPROVED",
                    headRefOid: "head-95",
                    baseRef: { branchProtectionRule: { requiredApprovingReviewCount: 1 } },
                    latestOpinionatedReviews: {
                      nodes: [{ state: "APPROVED" }, { state: "COMMENTED" }],
                    },
                  },
                },
              },
            },
          };
        }
        throw new Error(`Unexpected GitHub API path: ${args.path}`);
      }),
    });
    const { service } = buildService({ db, githubService });

    const status = await service.getStatus("pr-mergebox");

    expect(status).toEqual(expect.objectContaining({
      mergeStateStatus: "unstable",
      reviewDecision: "approved",
      approvalsCount: 1,
      requiredApprovals: 1,
      canBypass: true,
      headSha: "head-95",
      mergeabilityComputing: false,
      // `unstable` is mergeable even though REST said blocked/false.
      isMergeable: true,
    }));
  });

  it("uses the ultimate stack base for required approvals", async () => {
    const row = makePrRow({ id: "pr-stacked-mergebox", github_pr_number: 96 });
    const db = makeMockDb();
    installPullRequestRowStore(db, [row]);
    let graphqlCalls = 0;
    const githubService = makeGithubService({
      apiRequest: vi.fn(async (args: { method?: string; path: string; body?: unknown }) => {
        if (args.path === "/repos/test-owner/test-repo/pulls/96") {
          return {
            data: makeGitHubPull({
              number: 96,
              html_url: row.github_url,
              title: row.title,
              mergeable: true,
              mergeable_state: "clean",
              head: { ref: "stack/ui", sha: "head-96" },
              base: { ref: "stack/core", sha: "base-96" },
            }),
          };
        }
        if (args.path === "/repos/test-owner/test-repo/commits/head-96/status") {
          return { data: { state: "success", statuses: [] } };
        }
        if (args.path === "/repos/test-owner/test-repo/commits/head-96/check-runs") {
          return { data: { check_runs: [] } };
        }
        if (args.path === "/repos/test-owner/test-repo/pulls/96/reviews") {
          return { data: [] };
        }
        if (args.path === "/repos/test-owner/test-repo/compare/base-96...head-96") {
          return { data: { behind_by: 0 } };
        }
        if (args.method === "POST" && args.path === "/graphql") {
          if (String((args.body as { query?: unknown } | undefined)?.query ?? "").includes("AdePullRequestVisibility")) {
            return VISIBILITY_NOTHING_HIDDEN;
          }
          graphqlCalls += 1;
          if (graphqlCalls === 1) {
            return {
              data: {
                data: {
                  repository: {
                    viewerPermission: "WRITE",
                    pullRequest: {
                      mergeable: "MERGEABLE",
                      mergeStateStatus: "CLEAN",
                      reviewDecision: null,
                      headRefOid: "head-96",
                      baseRefName: "stack/core",
                      baseRef: { branchProtectionRule: { requiredApprovingReviewCount: 0 } },
                      stack: { baseRefName: "main" },
                      latestOpinionatedReviews: { nodes: [] },
                    },
                  },
                },
              },
            };
          }
          expect(args.body).toEqual(expect.objectContaining({
            variables: expect.objectContaining({
              qualifiedName: "refs/heads/main",
            }),
          }));
          return {
            data: {
              data: {
                repository: {
                  ref: {
                    branchProtectionRule: { requiredApprovingReviewCount: 2 },
                  },
                },
              },
            },
          };
        }
        throw new Error(`Unexpected GitHub API path: ${args.path}`);
      }),
    });
    const { service } = buildService({ db, githubService });

    const status = await service.getStatus("pr-stacked-mergebox");

    expect(graphqlCalls).toBe(2);
    expect(status.requiredApprovals).toBe(2);
  });

  it("keeps behindBaseBy unknown when GitHub compare fails", async () => {
    const row = makePrRow({ id: "pr-status-compare-failed", github_pr_number: 91 });
    const db = makeMockDb();
    installPullRequestRowStore(db, [row]);
    const githubService = makeGithubService({
      apiRequest: vi.fn(async (args: { path: string }) => {
        if (args.path === "/repos/test-owner/test-repo/pulls/91") {
          return {
            data: makeGitHubPull({
              number: 91,
              html_url: row.github_url,
              title: row.title,
              mergeable: true,
              mergeable_state: "clean",
              head: { ref: "my-feature", sha: "head-sha" },
              base: { ref: "main", sha: "base-sha" },
            }),
          };
        }
        if (args.path === "/repos/test-owner/test-repo/commits/head-sha/status") {
          return { data: { state: "success", statuses: [] } };
        }
        if (args.path === "/repos/test-owner/test-repo/commits/head-sha/check-runs") {
          return { data: { check_runs: [] } };
        }
        if (args.path === "/repos/test-owner/test-repo/pulls/91/reviews") {
          return { data: [] };
        }
        if (args.path === "/repos/test-owner/test-repo/compare/base-sha...head-sha") {
          throw new Error("compare unavailable");
        }
        throw new Error(`Unexpected GitHub API path: ${args.path}`);
      }),
    });
    const { service } = buildService({ db, githubService });

    const status = await service.getStatus("pr-status-compare-failed");

    expect(status.behindBaseBy).toBeNull();
    const updateCall = db.run.mock.calls.find(([sql]: [unknown]) =>
      String(sql).includes("update pull_requests")
      && String(sql).includes("behind_base_by")
    );
    const updateParams = updateCall?.[1] as unknown[] | undefined;
    expect(updateParams?.slice(-4, -2)).toEqual([1, null]);
  });
});

describe("prService.getStatus superseded cancelled checks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /**
   * T3's fixture: a head can carry check runs from a workflow run that a newer
   * run of the same workflow superseded. The older run's CANCELLED check runs
   * stay in the check-runs payload beside the replacement run's passes, so a
   * read that trusts every row reports a false failure. GitHub re-runs CI on
   * an unchanged head for ready_for_review, a label, or a force-push back to
   * an earlier SHA.
   */
  const SUPERSEDED_CHECK_RUNS = [
    {
      id: 1001,
      name: "check",
      status: "completed",
      conclusion: "cancelled",
      app: { slug: "github-actions" },
      check_suite: { id: 900 },
      started_at: "2026-01-02T00:00:00Z",
      completed_at: "2026-01-02T00:04:00Z",
    },
    {
      id: 1002,
      name: "web browser tests (runner ${{ matrix.slice }} of 6)",
      status: "completed",
      conclusion: "cancelled",
      app: { slug: "github-actions" },
      check_suite: { id: 900 },
      started_at: "2026-01-02T00:00:00Z",
      completed_at: "2026-01-02T00:04:00Z",
    },
    {
      id: 1003,
      name: "check",
      status: "completed",
      conclusion: "success",
      app: { slug: "github-actions" },
      check_suite: { id: 901 },
      started_at: "2026-01-02T00:05:00Z",
      completed_at: "2026-01-02T00:06:00Z",
    },
    {
      id: 1004,
      name: "web browser tests (runner 1 of 6)",
      status: "completed",
      conclusion: "success",
      app: { slug: "github-actions" },
      check_suite: { id: 901 },
      started_at: "2026-01-02T00:05:00Z",
      completed_at: "2026-01-02T00:06:00Z",
    },
  ];

  const SUPERSEDED_WORKFLOW_RUNS = [
    { workflow_id: 1, event: "pull_request", run_number: 41, check_suite_id: 900 },
    { workflow_id: 1, event: "pull_request", run_number: 42, check_suite_id: 901 },
  ];

  function buildSupersededChecksService(opts: {
    checkRuns?: any[];
    workflowRuns?: any[] | "throws";
    requiredContexts?: string[];
  } = {}) {
    const row = makePrRow({ id: "pr-superseded", github_pr_number: 90 });
    const db = makeMockDb();
    installPullRequestRowStore(db, [row]);
    const githubService = makeGithubService({
      apiRequest: vi.fn(async (args: { method?: string; path: string }) => {
        if (args.path === "/repos/test-owner/test-repo/pulls/90") {
          return {
            data: makeGitHubPull({
              number: 90,
              html_url: row.github_url,
              title: row.title,
              mergeable: true,
              mergeable_state: "clean",
              head: { ref: "my-feature", sha: "head-sha" },
              base: { ref: "main", sha: "base-sha" },
            }),
          };
        }
        if (args.path === "/repos/test-owner/test-repo/commits/head-sha/status") {
          return { data: { state: "success", statuses: [] } };
        }
        if (args.path === "/repos/test-owner/test-repo/commits/head-sha/check-runs") {
          return { data: { check_runs: opts.checkRuns ?? SUPERSEDED_CHECK_RUNS } };
        }
        if (args.path === "/repos/test-owner/test-repo/actions/runs") {
          if (opts.workflowRuns === "throws") throw new Error("GitHub API request failed (HTTP 502)");
          return { data: { workflow_runs: opts.workflowRuns ?? SUPERSEDED_WORKFLOW_RUNS } };
        }
        if (args.path === "/repos/test-owner/test-repo/pulls/90/reviews") return { data: [] };
        if (args.path.includes("/compare/")) return { data: { behind_by: 0 } };
        if (args.path === "/repos/test-owner/test-repo/rules/branches/main") {
          return {
            data: (opts.requiredContexts ?? []).map((context) => ({
              type: "required_status_checks",
              parameters: { required_status_checks: [{ context }] },
            })),
          };
        }
        if (args.path === "/repos/test-owner/test-repo/branches/main/protection") return { data: {} };
        if (args.method === "POST" && args.path === "/graphql") {
          return {
            data: {
              data: {
                repository: {
                  viewerPermission: "WRITE",
                  pullRequest: {
                    mergeable: "MERGEABLE",
                    mergeStateStatus: "CLEAN",
                    reviewDecision: null,
                    headRefOid: "head-sha",
                    baseRef: { branchProtectionRule: null },
                    latestOpinionatedReviews: { nodes: [] },
                  },
                },
              },
            },
          };
        }
        throw new Error(`Unexpected GitHub API path: ${args.path}`);
      }),
    });
    return buildService({ db, githubService });
  }

  const GH_ACTIONS = { slug: "github-actions" };
  const cancelledCheck = (id: number, name: string, suiteId: number) => ({
    id,
    name,
    status: "completed",
    conclusion: "cancelled",
    app: GH_ACTIONS,
    check_suite: { id: suiteId },
    started_at: "2026-01-02T00:00:00Z",
    completed_at: "2026-01-02T00:04:00Z",
  });
  const passedCheck = (id: number, name: string, suiteId: number) => ({
    id,
    name,
    status: "completed",
    conclusion: "success",
    app: GH_ACTIONS,
    check_suite: { id: suiteId },
    started_at: "2026-01-02T00:05:00Z",
    completed_at: "2026-01-02T00:06:00Z",
  });

  const cases: Array<{
    name: string;
    checkRuns: any[];
    workflowRuns: any[] | "throws";
    requiredContexts?: string[];
    expectedStatus: "passing" | "failing";
    /** Does a cancelled row survive into the Checks list? */
    cancelledRowRemains: boolean;
  }> = [
    {
      name: "does not fail a head whose cancelled check a newer run of the same workflow replaced",
      checkRuns: SUPERSEDED_CHECK_RUNS,
      workflowRuns: SUPERSEDED_WORKFLOW_RUNS,
      expectedStatus: "passing",
      cancelledRowRemains: false,
    },
    {
      // A re-run inside one workflow run keeps `run_number`, so the lineage
      // rule cannot see it; the newest row per name must decide for both the
      // rollup and the Checks list.
      name: "does not fail a head whose same-name check was re-run in the same workflow run",
      checkRuns: [
        cancelledCheck(2401, "build", 950),
        passedCheck(2402, "build", 950),
        passedCheck(2403, "test", 950),
      ],
      workflowRuns: [{ workflow_id: 1, event: "pull_request", run_number: 41, check_suite_id: 950 }],
      expectedStatus: "passing",
      cancelledRowRemains: false,
    },
    {
      name: "keeps a cancelled check that belongs to the newest run of its lineage",
      checkRuns: [cancelledCheck(2001, "check", 910), passedCheck(2002, "build", 910)],
      workflowRuns: [{ workflow_id: 1, event: "pull_request", run_number: 41, check_suite_id: 910 }],
      expectedStatus: "failing",
      cancelledRowRemains: true,
    },
    {
      name: "keeps a cancelled check whose newer run is a different workflow",
      checkRuns: [cancelledCheck(2101, "check", 920), passedCheck(2102, "other-job", 921)],
      workflowRuns: [
        { workflow_id: 1, event: "pull_request", run_number: 41, check_suite_id: 920 },
        { workflow_id: 2, event: "pull_request", run_number: 42, check_suite_id: 921 },
      ],
      expectedStatus: "failing",
      cancelledRowRemains: true,
    },
    {
      name: "keeps a cancelled check whose newer run is a different event",
      checkRuns: [cancelledCheck(2201, "check", 930), passedCheck(2202, "other-job", 931)],
      workflowRuns: [
        { workflow_id: 1, event: "pull_request", run_number: 41, check_suite_id: 930 },
        { workflow_id: 1, event: "push", run_number: 42, check_suite_id: 931 },
      ],
      expectedStatus: "failing",
      cancelledRowRemains: true,
    },
    {
      name: "keeps a required cancelled check the newer run does not re-report",
      checkRuns: [cancelledCheck(2301, "required-job", 940), passedCheck(2302, "other-job", 941)],
      workflowRuns: [
        { workflow_id: 1, event: "pull_request", run_number: 41, check_suite_id: 940 },
        { workflow_id: 1, event: "pull_request", run_number: 42, check_suite_id: 941 },
      ],
      requiredContexts: ["required-job"],
      expectedStatus: "failing",
      // The Checks list resolves the same branch protection the rollup does,
      // so it keeps the row too instead of showing an all-green tab.
      cancelledRowRemains: true,
    },
    {
      name: "keeps the first rollup when the workflow runs read fails",
      checkRuns: SUPERSEDED_CHECK_RUNS,
      workflowRuns: "throws",
      expectedStatus: "failing",
      // Without the runs read there is no lineage to judge the matrix row by.
      cancelledRowRemains: true,
    },
  ];

  it.each(cases)("$name", async ({ checkRuns, workflowRuns, requiredContexts, expectedStatus, cancelledRowRemains }) => {
    const { service } = buildSupersededChecksService({ checkRuns, workflowRuns, requiredContexts });

    const status = await service.getStatus("pr-superseded");
    expect(status.checksStatus).toBe(expectedStatus);

    // The Checks tab / activity / prWatch read the same payload through
    // getChecks; the superseded rows must not come back there either.
    const checks = await service.getChecks("pr-superseded");
    expect(checks.some((check) => check.conclusion === "cancelled")).toBe(cancelledRowRemains);
  });

  const failedCheck = (id: number, name: string, suiteId: number) => ({
    ...passedCheck(id, name, suiteId),
    conclusion: "failure",
    started_at: "2026-01-02T00:00:00Z",
    completed_at: "2026-01-02T00:01:00Z",
  });

  it.each([
    {
      name: "keeps a failed job hidden behind a same-named pass from another workflow",
      workflowRuns: [
        { workflow_id: 1, event: "pull_request", run_number: 41, check_suite_id: 960 },
        { workflow_id: 2, event: "pull_request", run_number: 7, check_suite_id: 961 },
      ],
      expectedStatus: "failing" as const,
    },
    {
      name: "lets a newer run of the same workflow replace a same-named failure",
      workflowRuns: [
        { workflow_id: 1, event: "pull_request", run_number: 41, check_suite_id: 960 },
        { workflow_id: 1, event: "pull_request", run_number: 42, check_suite_id: 961 },
      ],
      expectedStatus: "passing" as const,
    },
    {
      name: "keeps a same-named failure when the workflow runs read fails",
      workflowRuns: "throws" as const,
      expectedStatus: "failing" as const,
    },
  ])("$name", async ({ workflowRuns, expectedStatus }) => {
    const { service } = buildSupersededChecksService({
      checkRuns: [failedCheck(2501, "test", 960), passedCheck(2502, "test", 961)],
      workflowRuns,
    });

    const status = await service.getStatus("pr-superseded");
    expect(status.checksStatus).toBe(expectedStatus);
    const checks = await service.getChecks("pr-superseded");
    expect(checks.some((check) => check.conclusion === "failure")).toBe(expectedStatus === "failing");
  });
});

describe("prService.refresh", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function makeRefreshDb(rows: ReturnType<typeof makePrRow>[]) {
    const db = makeMockDb();
    db.get.mockImplementation((sql: string, params: unknown[]) => {
      const text = String(sql);
      if (text.includes("from pull_requests") && text.includes("where id = ?")) {
        return rows.find((row) => row.id === params[0]) ?? null;
      }
      if (text.includes("from pull_requests") && text.includes("where lane_id = ?")) {
        return rows.find((row) =>
          row.lane_id === params[0]
          && row.project_id === params[1]
          && row.head_branch === params[2]
        ) ?? null;
      }
      return null;
    });
    db.all.mockImplementation((sql: string, params: unknown[]) => {
      if (String(sql).includes("from pull_requests") && String(sql).includes("where project_id = ?")) {
        return rows.filter((row) => row.project_id === params[0]);
      }
      return [];
    });
    return db;
  }

  function makeRefreshGithubService(failingPrNumbers = new Set<number>()) {
    return makeGithubService({
      apiRequest: vi.fn(async (args: { path: string }) => {
        const path = args.path;
        const prMatch = path.match(/\/pulls\/(\d+)$/);
        if (prMatch) {
          const prNumber = Number(prMatch[1]);
          if (failingPrNumbers.has(prNumber)) {
            throw new Error(`refresh failed for #${prNumber}`);
          }
          return {
            data: makeGitHubPull({
              number: prNumber,
              title: `Fresh #${prNumber}`,
              head: { ref: `feature/pr-${prNumber}`, sha: `sha-${prNumber}` },
              additions: 10,
              deletions: 2,
            }),
          };
        }
        if (/\/commits\/sha-\d+\/status$/.test(path)) {
          return { data: { state: "success", statuses: [] } };
        }
        if (/\/commits\/sha-\d+\/check-runs$/.test(path)) {
          return { data: { check_runs: [] } };
        }
        if (/\/pulls\/\d+\/reviews$/.test(path)) {
          return { data: [] };
        }
        throw new Error(`Unexpected GitHub API path: ${path}`);
      }),
    });
  }

  it("emits and syncs the existing projection only after a material change", async () => {
    const row = makePrRow({
      id: "pr-material",
      github_pr_number: 90,
      created_at: "2026-06-01T00:00:00Z",
    });
    const db = makeRefreshDb([row]);
    let merged = false;
    const githubCreatedAt = "2025-01-02T03:04:05Z";
    const githubService = makeGithubService({
      apiRequest: vi.fn(async (args: { path: string }) => {
        if (args.path === "/repos/test-owner/test-repo/pulls/90") {
          return {
            data: makeGitHubPull({
              number: 90,
              node_id: row.github_node_id,
              html_url: row.github_url,
              title: row.title,
              state: merged ? "closed" : "open",
              merged_at: merged ? "2026-07-15T00:00:00Z" : null,
              head: { ref: row.head_branch, sha: "head-sha-material" },
              base: { ref: row.base_branch },
              additions: row.additions,
              deletions: row.deletions,
              created_at: githubCreatedAt,
              updated_at: row.updated_at,
            }),
          };
        }
        if (args.path === "/repos/test-owner/test-repo/commits/head-sha-material/status") {
          return { data: { state: "", statuses: [] } };
        }
        if (args.path === "/repos/test-owner/test-repo/commits/head-sha-material/check-runs") {
          return { data: { check_runs: [] } };
        }
        if (args.path === "/repos/test-owner/test-repo/pulls/90/reviews") {
          return { data: [] };
        }
        throw new Error(`Unexpected GitHub API path: ${args.path}`);
      }),
    });
    const { service } = buildService({ db, githubService });
    const events: unknown[] = [];
    service.setEventEmitter((event) => events.push(event));

    await service.refresh({ prId: row.id });

    expect(events.filter((event: any) => event.type === "prs-updated")).toHaveLength(0);
    expect(db.run).not.toHaveBeenCalledWith(
      expect.stringContaining("update github_pr_projections"),
      expect.anything(),
    );
    const initialUpsert = db.run.mock.calls.find(([sql]: [unknown]) =>
      String(sql).includes("update pull_requests") && String(sql).includes("created_at = ?")
    );
    // Positional, so it moves whenever upsertRow gains a column. The four
    // ADE-135 checks_reason/checks_missing_required params sit between
    // checks_status and review_status, pushing created_at from 15 to 19.
    expect(initialUpsert?.[1]?.[19]).toBe(githubCreatedAt);

    db.run.mockClear();
    merged = true;
    await service.refresh({ prId: row.id });

    expect(events.filter((event: any) => event.type === "prs-updated")).toHaveLength(1);
    expect(db.run).toHaveBeenCalledWith(
      expect.stringContaining("update github_pr_projections"),
      [
        "merged",
        0,
        row.title,
        row.updated_at,
        expect.any(String),
        "proj-1",
        REPO.owner,
        REPO.name,
        90,
      ],
    );
    expect(db.run).not.toHaveBeenCalledWith(
      expect.stringContaining("insert into github_pr_projections"),
      expect.anything(),
    );
  });

  it("keeps successful explicit PR refreshes when a sibling fails", async () => {
    const okRow = makePrRow({ id: "pr-ok", github_pr_number: 90 });
    const failingRow = makePrRow({ id: "pr-bad", github_pr_number: 91 });
    const { service, logger } = buildService({
      db: makeRefreshDb([okRow, failingRow]),
      githubService: makeRefreshGithubService(new Set([91])),
    });

    const refreshed = await service.refresh({ prIds: ["pr-ok", "pr-bad"] });

    expect(refreshed).toHaveLength(1);
    expect(refreshed[0]).toEqual(expect.objectContaining({
      id: "pr-ok",
      githubPrNumber: 90,
      title: "Fresh #90",
      // PR Watch sees a push by it.
      headSha: "sha-90",
    }));
    expect(logger.warn).toHaveBeenCalledWith("prs.refresh_failed", {
      prId: "pr-bad",
      error: "refresh failed for #91",
    });
  });

  function makeOutageGithubService(message: string) {
    return makeGithubService({
      apiRequest: vi.fn(async () => {
        throw new Error(message);
      }),
    });
  }

  function countPullReads(githubService: ReturnType<typeof makeGithubService>, prNumber: number): number {
    return (githubService.apiRequest as any).mock.calls
      .filter(([args]: [{ path: string }]) => args.path.endsWith(`/pulls/${prNumber}`))
      .length;
  }

  it("stops re-reading a row whose background read keeps failing", async () => {
    const goneRow = makePrRow({ id: "pr-gone", github_pr_number: 91, state: "open" });
    const okRow = makePrRow({ id: "pr-ok", github_pr_number: 90, state: "open" });
    const githubService = makeRefreshGithubService(new Set([91]));
    const { service } = buildService({ db: makeRefreshDb([goneRow, okRow]), githubService });

    await service.refresh({ background: true });
    await service.refresh({ background: true });

    // The permanently failing row is inside its cooldown on the second sweep.
    expect(countPullReads(githubService, 91)).toBe(1);
    // The healthy stale sibling is still read every sweep.
    expect(countPullReads(githubService, 90)).toBe(2);
  });

  it("does not arm the per-row ladder for a rate-limited failure", async () => {
    const row = makePrRow({ id: "pr-limited", github_pr_number: 91, state: "open" });
    const githubService = makeGithubService({
      apiRequest: vi.fn(async () => {
        const error = new Error("rate limited") as Error & { rateLimitResetAtMs?: number };
        error.rateLimitResetAtMs = Date.now() + 60_000;
        throw error;
      }),
    });
    const { service } = buildService({ db: makeRefreshDb([row]), githubService });

    await service.refresh({ background: true });
    await service.refresh({ background: true });

    // Rate limits stay on the global pause machinery, not the per-row ladder.
    expect(countPullReads(githubService, 91)).toBe(2);
  });

  it("still rethrows a GitHub-wide failure from a background sweep", async () => {
    const row = makePrRow({ id: "pr-outage", github_pr_number: 91, state: "open" });
    const { service } = buildService({
      db: makeRefreshDb([row]),
      githubService: makeOutageGithubService("No server is currently available to service your request."),
    });

    await expect(service.refresh({ background: true })).rejects.toThrow(/No server is currently available/);
  });

  it("still rejects explicit single-PR refresh failures", async () => {
    const failingRow = makePrRow({ id: "pr-bad", github_pr_number: 91 });
    const { service, logger } = buildService({
      db: makeRefreshDb([failingRow]),
      githubService: makeRefreshGithubService(new Set([91])),
    });

    await expect(service.refresh({ prId: "pr-bad" })).rejects.toThrow("refresh failed for #91");
    expect(logger.warn).toHaveBeenCalledWith("prs.refresh_failed", {
      prId: "pr-bad",
      error: "refresh failed for #91",
    });
  });
});

describe("prService.linkToLane", () => {
  // "Link a PR by number or URL" exists so a chat can reference a pull request
  // it did not open — including one another lane owns. The row keeps its owning
  // lane (rebase/settle and `selectLanePrs` key on that), so the ONLY thing
  // that makes such a PR visible to this chat is the chat-session edge. A guard
  // that required the row's lane to equal the requesting lane made the whole
  // feature a silent no-op: success returned, no edge written.
  it("links another lane's PR to the requesting chat without stealing the row's lane", async () => {
    const db = makeMockDb();
    const rows = installPullRequestRowStore(db, [
      makePrRow({
        id: "pr-cross-lane",
        lane_id: "lane-owner",
        github_pr_number: 90,
        head_branch: "colleague-branch",
      }),
    ]);
    const pull = makeGitHubPull({
      number: 90,
      node_id: "PR_cross_90",
      html_url: "https://github.com/test-owner/test-repo/pull/90",
      title: "A colleague's PR",
      body: "",
      base: {
        ref: "main",
        repo: { owner: { login: REPO.owner }, name: REPO.name },
      },
      head: { ref: "colleague-branch" },
    });
    const githubService = makeGithubService({
      apiRequest: vi.fn(async (args: { method: string; path: string }) => {
        if (args.method === "GET" && args.path === "/repos/test-owner/test-repo/pulls/90") {
          return { data: { ...pull } };
        }
        if (args.method === "GET" && args.path === "/repos/test-owner/test-repo/pulls/90/reviews") {
          return { data: [] };
        }
        throw new Error(`Unexpected GitHub API request: ${args.method} ${args.path}`);
      }),
    });
    const pullRequestGet = db.get.getMockImplementation();
    db.get.mockImplementation((sql: string, params: unknown[] = []) => {
      if (String(sql).includes("from terminal_sessions")) return { id: params[0] };
      return pullRequestGet?.(sql, params) ?? null;
    });
    const { service } = buildService({ db, githubService });

    await service.linkToLane({ laneId: LANE_ID, prUrlOrNumber: "90", sessionId: "chat-cross" });

    const chatLinkInsert = db.run.mock.calls.find(([sql]: [unknown]) =>
      String(sql).includes("insert into pull_request_chat_sessions")
    );
    expect(chatLinkInsert).toBeTruthy();
    // The EDGE carries the PR's own lane (GitHub stack members may be linked
    // from a chat on another lane)…
    expect(chatLinkInsert?.[1]?.[3]).toBe("lane-owner");
    expect(chatLinkInsert?.[1]?.[4]).toBe("chat-cross");
    // …while the row stays with the lane that opened the PR.
    expect(rows.find((row) => row.id === "pr-cross-lane")?.lane_id).toBe("lane-owner");
  });
});

describe("prService.getChecks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function makeChecksGithubService(fail: { status?: boolean; checkRuns?: boolean }) {
    return makeGithubService({
      apiRequest: vi.fn(async (args: { path: string }) => {
        if (args.path === "/repos/test-owner/test-repo/pulls/90") {
          return { data: makeGitHubPull({ number: 90, head: { ref: "feature", sha: "head-sha" } }) };
        }
        if (args.path === "/repos/test-owner/test-repo/commits/head-sha/status") {
          if (fail.status) throw new Error("GitHub API request failed (HTTP 503)");
          return { data: { state: "success", statuses: [] } };
        }
        if (args.path === "/repos/test-owner/test-repo/commits/head-sha/check-runs") {
          if (fail.checkRuns) throw new Error("GitHub API request failed (HTTP 502)");
          return { data: { check_runs: [] } };
        }
        throw new Error(`Unexpected GitHub API path: ${args.path}`);
      }),
    });
  }

  function buildChecksService(fail: { status?: boolean; checkRuns?: boolean }) {
    const row = makePrRow({ id: "pr-checks", github_pr_number: 90 });
    const db = makeMockDb();
    db.get.mockImplementation((sql: string, params: unknown[]) => (
      String(sql).includes("from pull_requests") && String(sql).includes("where id = ?")
        ? (params[0] === row.id ? row : null)
        : null
    ));
    db.all.mockImplementation(() => []);
    return buildService({ db, githubService: makeChecksGithubService(fail) });
  }

  it("rejects when neither checks source could be read", async () => {
    // A failed fetch used to collapse to `[]`, which is byte-identical to "this
    // commit has no checks yet". The PR detail pane reads exactly that
    // distinction to decide whether CI has settled, so a swallowed failure held
    // its 5-second poll open for the whole 2026-08-17 GitHub outage and burned
    // the account's entire hourly quota. A total failure must be visible.
    const { service } = buildChecksService({ status: true, checkRuns: true });
    await expect(service.getChecks("pr-checks")).rejects.toThrow(/HTTP 50\d/);
  });

  it("reads the head's checks over GraphQL when REST is out of its own quota, and not when a limit covers both", async () => {
    let refusal = "API rate limit exceeded for user ID 1.";
    const graphqlCalls: unknown[] = [];
    const githubService = makeGithubService({
      apiRequest: vi.fn(async (args: { path: string }) => {
        if (args.path !== "/graphql") throw new GitHubRateLimitError(refusal, null);
        graphqlCalls.push(args);
        const run = (databaseId: number, runNumber: number, conclusion: string) => ({
          __typename: "CheckRun", databaseId, name: "unit", status: "COMPLETED", conclusion, detailsUrl: `https://ci.test/${databaseId}`,
          startedAt: "2026-12-20T00:00:00Z", completedAt: "2026-12-20T00:01:00Z",
          checkSuite: { databaseId, app: { slug: "github-actions" }, workflowRun: { runNumber, event: "pull_request", workflow: { databaseId: 7 } } },
        });
        return { data: { data: { repository: { pullRequest: { baseRefName: "main", commits: { nodes: [{ commit: { oid: "head-sha", statusCheckRollup: { contexts: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            run(1, 10, "CANCELLED"), run(2, 11, "SUCCESS"),
            { __typename: "StatusContext", context: "deploy", state: "PENDING", targetUrl: "https://deploy.test", createdAt: "2026-12-20T00:00:00Z" },
            { __typename: "StatusContext", context: "never-reported", state: "EXPECTED", targetUrl: null, createdAt: null },
          ],
        } } } }] } } } } } };
      }),
    });
    const row = makePrRow({ id: "pr-checks", github_pr_number: 90 });
    const db = makeMockDb();
    db.get.mockImplementation((sql: string, params: unknown[]) => (String(sql).includes("from pull_requests") && params[0] === row.id ? row : null));
    db.all.mockImplementation(() => []);
    const { service } = buildService({ db, githubService });
    // The cancelled run a newer run of the same workflow replaced is not a failure.
    expect((await service.getChecks("pr-checks")).map(({ name, status, conclusion, detailsUrl, appSlug }) => ({ name, status, conclusion, detailsUrl, appSlug }))).toEqual([
      { name: "unit", status: "completed", conclusion: "success", detailsUrl: "https://ci.test/2", appSlug: "github-actions" },
      { name: "deploy", status: "in_progress", conclusion: null, detailsUrl: "https://deploy.test", appSlug: "commit_status" },
    ]);
    refusal = "You have exceeded a secondary rate limit.";
    const asked = graphqlCalls.length;
    await expect(service.getChecks("pr-checks")).rejects.toThrow(/secondary rate limit/);
    expect(graphqlCalls).toHaveLength(asked);
  });

});

describe("prService.getCheckLog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("refuses to download a job log that does not belong to the requested PR", async () => {
    const row = makePrRow({ id: "pr-actions", github_pr_number: 90 });
    const db = makeMockDb();
    db.get.mockImplementation((sql: string, params: unknown[]) => {
      const text = String(sql);
      if (text.includes("from pull_requests") && text.includes("where id = ?")) {
        return params[0] === row.id ? row : null;
      }
      return null;
    });
    const githubService = makeGithubService({
      apiRequest: vi.fn(async (args: { path: string }) => {
        if (args.path === "/repos/test-owner/test-repo/pulls/90") {
          return { data: makeGitHubPull({ number: 90, head: { ref: "my-feature", sha: "head-sha" } }) };
        }
        if (args.path === "/repos/test-owner/test-repo/actions/runs") {
          return {
            data: {
              workflow_runs: [{
                id: 7,
                name: "CI",
                status: "completed",
                conclusion: "failure",
                head_sha: "head-sha",
                html_url: "https://github.com/test-owner/test-repo/actions/runs/7",
                created_at: "2026-07-27T11:55:00.000Z",
                updated_at: "2026-07-27T11:59:00.000Z",
              }],
            },
          };
        }
        if (args.path === "/repos/test-owner/test-repo/actions/runs/7/jobs") {
          return {
            data: {
              jobs: [{
                id: 111,
                name: "build",
                status: "completed",
                conclusion: "failure",
                steps: [],
              }],
            },
          };
        }
        throw new Error(`Unexpected GitHub API path: ${args.path}`);
      }),
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { service, logger } = buildService({ db, githubService });

      const excerpt = await service.getCheckLog({ prId: "pr-actions", jobId: 999 });

      expect(excerpt).toMatchObject({ jobId: 999, lines: [], htmlUrl: null });
      // A degraded read must not ship empty *defined* values for facts the
      // caller already holds: the renderer merges with `??` / a length check,
      // so `jobName: ""` and `steps: []` would replace the graph node's real
      // name and step list with nothing.
      expect("jobName" in excerpt).toBe(false);
      expect("steps" in excerpt).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith("prs.check_log_job_outside_pr", {
        prId: "pr-actions",
        jobId: 999,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("downloads the API redirect through credential fallback without authenticating the blob request", async () => {
    const row = makePrRow({ id: "pr-actions", github_pr_number: 90 });
    const db = makeMockDb();
    db.get.mockImplementation((sql: string, params: unknown[]) => {
      const text = String(sql);
      if (text.includes("from pull_requests") && text.includes("where id = ?")) {
        return params[0] === row.id ? row : null;
      }
      return null;
    });
    const redirectResponse = new Response(null, {
      status: 302,
      headers: { location: "https://pipelines.actions.githubusercontent.com/log.txt" },
    });
    const discardRedirectBody = vi.spyOn(redirectResponse, "arrayBuffer");
    const requestRawWithCredentialFallback = vi.fn(async () => redirectResponse);
    const githubService = makeGithubService({
      requestRawWithCredentialFallback,
      apiRequest: vi.fn(async (args: { path: string }) => {
        if (args.path === "/repos/test-owner/test-repo/pulls/90") {
          return { data: makeGitHubPull({ number: 90, head: { ref: "my-feature", sha: "head-sha" } }) };
        }
        if (args.path === "/repos/test-owner/test-repo/actions/runs") {
          return {
            data: {
              workflow_runs: [{
                id: 7,
                name: "CI",
                status: "completed",
                conclusion: "failure",
                head_sha: "head-sha",
                html_url: "https://github.com/test-owner/test-repo/actions/runs/7",
                created_at: "2026-07-27T11:55:00.000Z",
                updated_at: "2026-07-27T11:59:00.000Z",
              }],
            },
          };
        }
        if (args.path === "/repos/test-owner/test-repo/actions/runs/7/jobs") {
          return {
            data: {
              jobs: [{
                id: 111,
                name: "build",
                status: "completed",
                conclusion: "failure",
                steps: [{ number: 1, name: "test", status: "completed", conclusion: "failure" }],
              }],
            },
          };
        }
        throw new Error(`Unexpected GitHub API path: ${args.path}`);
      }),
    });
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response("test failed\n", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { service } = buildService({ db, githubService });

      const excerpt = await service.getCheckLog({ prId: "pr-actions", jobId: 111 });

      expect(excerpt).toMatchObject({ jobId: 111, jobName: "build" });
      expect(requestRawWithCredentialFallback).toHaveBeenCalledWith({
        url: "https://api.github.com/repos/test-owner/test-repo/actions/jobs/111/logs",
        method: "GET",
        headers: { accept: "application/vnd.github+json" },
        redirect: "manual",
        signal: expect.any(AbortSignal),
        capability: "read",
        repo: REPO,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [blobUrl, blobInit] = fetchMock.mock.calls[0] ?? [];
      expect(String(blobUrl)).toBe("https://pipelines.actions.githubusercontent.com/log.txt");
      expect(blobInit).toEqual({
        method: "GET",
        signal: expect.any(AbortSignal),
      });
      expect(discardRedirectBody).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  /**
   * The reported defect, at its source. A job that passed has no failing step,
   * and the parser — given no name and no `##[error]` — used to fall back to the
   * *last* log section, which on a green job is the `Post Run …` cleanup group.
   * So the drawer paid for a redirect plus a multi-megabyte blob download and
   * then showed `git version 2.43.0` under the words "failing step".
   *
   * Most jobs pass, so this is the common case: it must now cost zero log
   * requests, and answer from the step data the run already carried.
   */
});

describe("prService.rerunChecks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("uses the Actions job endpoint for jobs and the Checks endpoint for check runs", async () => {
    const row = makePrRow({ id: "pr-actions", github_pr_number: 90 });
    const db = makeMockDb();
    db.get.mockImplementation((sql: string, params: unknown[]) => {
      const text = String(sql);
      if (text.includes("from pull_requests") && text.includes("where id = ?")) {
        return params[0] === row.id ? row : null;
      }
      return null;
    });
    const githubService = makeGithubService({
      apiRequest: vi.fn(async () => ({ data: {} })),
    });
    const { service } = buildService({ db, githubService });

    await service.rerunChecks({ prId: "pr-actions", actionJobIds: [77] });
    await service.rerunChecks({ prId: "pr-actions", checkRunIds: [88] });

    const rerunCalls = githubService.apiRequest.mock.calls
      .map(([request]: [{ method?: string; path?: string; body?: unknown }]) => request)
      .filter((request: { method?: string; path?: string }) =>
        request.method === "POST" && (request.path?.includes("/rerun") || request.path?.includes("/rerequest"))
      );
    expect(rerunCalls).toEqual([
      {
        method: "POST",
        path: "/repos/test-owner/test-repo/actions/jobs/77/rerun",
        body: {},
      },
      {
        method: "POST",
        path: "/repos/test-owner/test-repo/check-runs/88/rerequest",
        body: {},
      },
    ]);
    expect(rerunCalls.some((request: { path?: string }) => request.path?.includes("check-runs/77"))).toBe(false);
    expect(rerunCalls.some((request: { path?: string }) => request.path?.includes("actions/jobs/88"))).toBe(false);
  });
});

describe("prService coordinate-based detail (unmapped PRs)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("fetches detail / files / commits / action runs purely from GitHub without a DB row", async () => {
    // No row exists for these coordinates — db.get always returns null so any
    // accidental requireRow() call would throw "PR not found".
    const db = makeMockDb();
    db.get.mockImplementation(() => null);
    db.all.mockImplementation(() => []);

    const githubService = makeGithubService({
      apiRequest: vi.fn(async (args: { path: string }) => {
        if (args.path === "/repos/up-owner/up-repo/pulls/77") {
          return {
            data: makeGitHubPull({
              number: 77,
              title: "Outside the loaded history",
              body: "Unmapped body",
              head: { ref: "fork-feature", sha: "head-sha" },
            }),
          };
        }
        if (args.path === "/repos/up-owner/up-repo/pulls/77/files") {
          return { data: [{ filename: "a.ts", status: "modified", additions: 1, deletions: 0 }] };
        }
        if (args.path === "/repos/up-owner/up-repo/pulls/77/commits") {
          // No top-level `author` (email not linked to a GitHub account) → the
          // commit avatar must fall back to a Gravatar identicon from the email.
          return { data: [{ sha: "abcdef1", commit: { message: "fix", author: { email: "Dev@Example.com", date: "2026-01-01T00:00:00Z" } } }] };
        }
        if (args.path === "/repos/up-owner/up-repo/actions/runs") {
          return { data: { workflow_runs: [] } };
        }
        if (/\/commits\/.+\/check-runs/.test(args.path)) {
          return { data: { check_runs: [] } };
        }
        throw new Error(`Unexpected GitHub API path: ${args.path}`);
      }),
    });
    const { service } = buildService({ db, githubService });
    const coords = { repoOwner: "up-owner", repoName: "up-repo", githubPrNumber: 77 };

    const detail = await service.getDetailByGithub(coords);
    expect(detail.title).toBe("Outside the loaded history");
    expect(detail.body).toBe("Unmapped body");
    // Synthetic stable id derived from coordinates.
    expect(detail.prId).toBe("gh:up-owner/up-repo#77");

    const files = await service.getFilesByGithub(coords);
    expect(files).toEqual([
      { filename: "a.ts", status: "modified", additions: 1, deletions: 0, patch: null, previousFilename: null },
    ]);

    const commits = await service.getCommitsByGithub(coords);
    expect(commits).toHaveLength(1);
    expect(commits[0]?.shortSha).toBe("abcdef1");
    // Gravatar identicon fallback, keyed on the lowercased+trimmed email.
    const gravatarHash = createHash("md5").update("dev@example.com").digest("hex");
    expect(commits[0]?.author.avatarUrl).toBe(`https://www.gravatar.com/avatar/${gravatarHash}?d=identicon&s=80`);

    const runs = await service.getActionRunsByGithub(coords);
    expect(runs).toEqual([]);

    // requireRow would have thrown; reaching here proves the row was never required.
  });

  it("sends one GitHub read per PR for a burst of detail reads, and answers a refusal with the last answer", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const db = makeMockDb();
      db.get.mockImplementation(() => null);
      db.all.mockImplementation(() => []);
      let refusing: (path: string) => boolean = () => false;
      let pullHead = "head-sha";
      const calls = new Map<string, number>();
      // Records each answer and refusal against one credential, as the GitHub service does.
      const credential = { source: "pat" as const, token: "burst-read-token", capabilities: ["read" as const], userLogin: "octo" };
      const githubService = makeGithubService({
        apiRequest: vi.fn(async (args: { path: string }) => {
          calls.set(args.path, (calls.get(args.path) ?? 0) + 1);
          if (refusing(args.path)) {
            const message = "API rate limit exceeded for user ID 7.";
            recordGithubOperationFailure(credential, { kind: "rate_limited", message, retryAt: null }, null);
            throw new GitHubRateLimitError(message, null);
          }
          recordGithubCredentialSuccess(credential, new Headers());
          if (args.path === "/repos/up-owner/up-repo/pulls/77") {
            return { data: makeGitHubPull({ number: 77, head: { ref: "f", sha: pullHead }, base: { ref: "main", sha: "base-sha" } }) };
          }
          if (args.path === "/repos/up-owner/up-repo/pulls/77/files") return { data: [{ filename: "a.ts", status: "modified" }] };
          if (args.path === "/repos/up-owner/up-repo/pulls/77/commits") return { data: [{ sha: "c1", commit: { message: "m" } }] };
          if (args.path === "/repos/up-owner/up-repo/actions/runs") return { data: { workflow_runs: [] } };
          if (/\/commits\/.+\/check-runs/.test(args.path)) return { data: { check_runs: [] } };
          throw new Error(`Unexpected GitHub API path: ${args.path}`);
        }),
      });
      const { service } = buildService({ db, githubService });
      const coords = { repoOwner: "up-owner", repoName: "up-repo", githubPrNumber: 77 };
      const open = () => Promise.all([
        service.getFilesByGithub(coords),
        service.getCommitsByGithub(coords),
        service.getActionRunsByGithub(coords),
      ]);

      // A pane that reopened twenty times while the first reads were answering.
      await Promise.all(Array.from({ length: 20 }, open));
      expect(calls.get("/repos/up-owner/up-repo/pulls/77/files")).toBe(1);
      expect(calls.get("/repos/up-owner/up-repo/pulls/77/commits")).toBe(1);
      expect(calls.get("/repos/up-owner/up-repo/actions/runs")).toBe(1);

      // An explicit Refresh of the unmapped PR asks GitHub again at once.
      await expect(service.refresh({ prId: "gh:up-owner/up-repo#77" })).resolves.toEqual([]);
      await open();
      expect(calls.get("/repos/up-owner/up-repo/pulls/77/files")).toBe(2);

      // Later, GitHub refuses for a spent quota: the PR keeps its last answer.
      vi.setSystemTime(Date.now() + 10 * 60_000);
      refusing = () => true;
      const [files, commits] = await open();
      expect(files.map((file) => file.filename)).toEqual(["a.ts"]);
      expect(commits.map((commit) => commit.sha)).toEqual(["c1"]);

      // The PR moves to a new head while its files read is still refused: the
      // old head's files are never handed out as the new head's.
      vi.setSystemTime(Date.now() + 10 * 60_000);
      pullHead = "head-2";
      refusing = (path) => path !== "/repos/up-owner/up-repo/pulls/77";
      await expect(service.getFilesByGithub(coords)).rejects.toThrow(/rate limit/);
      refusing = () => true;

      // ...and a Refresh GitHub refuses says so instead of looking current.
      await service.refresh({ prId: "gh:up-owner/up-repo#77" });
      await expect(service.getFilesByGithub(coords)).rejects.toThrow(/rate limit/);
    } finally {
      vi.useRealTimers();
    }
  });

});

describe("prService.createLaneFromPrBranch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const prUrl = "https://github.com/test-owner/test-repo/pull/404";
  const primaryLane = makeFakeLane({
    id: "lane-primary",
    name: "main",
    laneType: "primary",
    branchRef: "refs/heads/main",
    baseRef: "refs/heads/main",
    worktreePath: "/tmp/test-project",
    parentLaneId: null,
  });

  function makeBranchPrGithubService(overrides?: Record<string, unknown>) {
    return makeGithubService({
      apiRequest: vi.fn(async (args: { path: string }) => {
        if (args.path === `/repos/${REPO.owner}/${REPO.name}/pulls/404`) {
          return {
            data: makeUnmappedBranchPull(),
            response: { status: 200, headers: new Headers() },
          };
        }
        return { data: [], response: { status: 200, headers: new Headers() } };
      }),
      ...overrides,
    });
  }

  it("preflights fork PR branches by fetching the GitHub PR head ref", async () => {
    const githubService = makeBranchPrGithubService({
      apiRequest: vi.fn(async (args: { path: string }) => {
        if (args.path === `/repos/${REPO.owner}/${REPO.name}/pulls/404`) {
          return {
            data: makeUnmappedBranchPull({
              head: {
                ref: "feature/unmapped",
                sha: "head-sha-unmapped",
                user: { login: "fork-owner" },
                repo: {
                  owner: { login: "fork-owner" },
                  name: "fork-repo",
                },
              },
            }),
            response: { status: 200, headers: new Headers() },
          };
        }
        return { data: [], response: { status: 200, headers: new Headers() } };
      }),
    });
    const laneService = {
      ...makeLaneService([primaryLane]),
      importBranch: vi.fn(),
    } as any;
    const db = makeMockDb();
    installPullRequestRowStore(db);
    const { service } = buildService({ db, githubService, laneService });
    mockGit.runGit.mockImplementation(async (args: unknown[]) => {
      const command = Array.isArray(args) ? args[0] : null;
      if (command === "fetch" && Array.isArray(args) && args[2] === "+refs/pull/404/head:refs/remotes/ade-pr-404/feature/unmapped") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (command === "rev-parse" && Array.isArray(args) && args[1] === "--verify" && args[2] === "refs/remotes/ade-pr-404/feature/unmapped") {
        return { exitCode: 0, stdout: "head-sha-unmapped\n", stderr: "" };
      }
      if (command === "rev-parse" && Array.isArray(args) && args[1] === "--verify" && args[2] === "refs/heads/feature/unmapped") {
        return { exitCode: 1, stdout: "", stderr: "" };
      }
      if (command === "worktree") return { exitCode: 0, stdout: "", stderr: "" };
      return { exitCode: 0, stdout: "origin/my-feature", stderr: "" };
    });

    const result = await serviceWithPrBranchActions(service).preflightCreateLaneFromPrBranch({
      prUrlOrNumber: prUrl,
    });

    expect(preflightDisposition(result.preflight)).toBe("ready");
    expect(preflightConflicts(result.preflight)).toEqual([]);
    expect(result.preflight).toEqual(expect.objectContaining({
      headRepoOwner: "fork-owner",
      headRepoName: "fork-repo",
      importBranchRef: "ade-pr-404/feature/unmapped",
      remoteBranch: "refs/pull/404/head (fork-owner/fork-repo:feature/unmapped)",
    }));
    expect(result.lane ?? null).toBeNull();
    expect(laneService.importBranch).not.toHaveBeenCalled();
    expect(mockGit.runGit.mock.calls).toContainEqual([
      ["fetch", "origin", "+refs/pull/404/head:refs/remotes/ade-pr-404/feature/unmapped"],
      expect.objectContaining({ cwd: "/tmp/test-project", timeoutMs: 60_000 }),
    ]);
    expect(mockGit.runGit.mock.calls.some(([args]) => Array.isArray(args) && args[0] === "ls-remote")).toBe(false);
  });

  it("blocks PR branches when GitHub omits the head repository", async () => {
    const githubService = makeBranchPrGithubService({
      apiRequest: vi.fn(async (args: { path: string }) => {
        if (args.path === `/repos/${REPO.owner}/${REPO.name}/pulls/404`) {
          return {
            data: makeUnmappedBranchPull({
              head: {
                ref: "feature/unmapped",
                sha: "head-sha-unmapped",
                user: { login: REPO.owner },
                repo: null,
              },
            }),
            response: { status: 200, headers: new Headers() },
          };
        }
        return { data: [], response: { status: 200, headers: new Headers() } };
      }),
    });
    const laneService = {
      ...makeLaneService([primaryLane]),
      importBranch: vi.fn(),
    } as any;
    const db = makeMockDb();
    installPullRequestRowStore(db);
    const { service } = buildService({ db, githubService, laneService });

    const result = await serviceWithPrBranchActions(service).preflightCreateLaneFromPrBranch({
      prUrlOrNumber: prUrl,
    });

    expect(preflightDisposition(result.preflight)).toBe("blocked");
    expect(preflightConflicts(result.preflight)).toEqual([
      expect.objectContaining({ code: "fork_unavailable" }),
    ]);
    expect(JSON.stringify(preflightConflicts(result.preflight))).toMatch(/fork|head repository/i);
    expect(result.lane ?? null).toBeNull();
    expect(laneService.importBranch).not.toHaveBeenCalled();
    expect(mockGit.runGit.mock.calls.some(([args]) => Array.isArray(args) && args[0] === "fetch")).toBe(false);
  });

  it("creates a lane from a fork PR head ref and maps the PR", async () => {
    const importedLane = makeFakeLane({
      id: "lane-fork-imported",
      name: "Fork branch PR",
      branchRef: "refs/heads/feature/unmapped",
      baseRef: "refs/heads/main",
      worktreePath: "/tmp/test-project/.ade/worktrees/fork-branch",
      parentLaneId: null,
    });
    let branchImported = false;
    const laneService = {
      ...makeLaneService(),
      list: vi.fn(async () => branchImported ? [primaryLane, importedLane] : [primaryLane]),
      importBranch: vi.fn(async () => {
        branchImported = true;
        return importedLane;
      }),
    } as any;
    const githubService = makeBranchPrGithubService({
      apiRequest: vi.fn(async (args: { path: string }) => {
        if (args.path === `/repos/${REPO.owner}/${REPO.name}/pulls/404`) {
          return {
            data: makeUnmappedBranchPull({
              title: "Fork branch PR",
              head: {
                ref: "feature/unmapped",
                sha: "head-sha-unmapped",
                user: { login: "fork-owner" },
                repo: {
                  owner: { login: "fork-owner" },
                  name: "fork-repo",
                },
              },
            }),
            response: { status: 200, headers: new Headers() },
          };
        }
        return { data: [], response: { status: 200, headers: new Headers() } };
      }),
    });
    const db = makeMockDb();
    installPullRequestRowStore(db);
    const { service } = buildService({ db, githubService, laneService });
    mockGit.runGit.mockImplementation(async (args: unknown[]) => {
      const command = Array.isArray(args) ? args[0] : null;
      if (command === "fetch" && Array.isArray(args) && args[2] === "+refs/pull/404/head:refs/remotes/ade-pr-404/feature/unmapped") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (command === "rev-parse" && Array.isArray(args) && args[1] === "--verify" && args[2] === "refs/remotes/ade-pr-404/feature/unmapped") {
        return { exitCode: 0, stdout: "head-sha-unmapped\n", stderr: "" };
      }
      if (command === "rev-parse" && Array.isArray(args) && args[1] === "--verify" && args[2] === "refs/heads/feature/unmapped") {
        return { exitCode: 1, stdout: "", stderr: "" };
      }
      if (command === "rev-parse" && Array.isArray(args) && args[1] === "HEAD") {
        return { exitCode: 0, stdout: "head-sha-unmapped\n", stderr: "" };
      }
      if (command === "worktree") return { exitCode: 0, stdout: "", stderr: "" };
      return { exitCode: 0, stdout: "origin/my-feature", stderr: "" };
    });

    const result = await serviceWithPrBranchActions(service).createLaneFromPrBranch({
      prUrlOrNumber: prUrl,
      laneName: "Fork branch PR",
    });

    expect(laneService.importBranch).toHaveBeenCalledWith(expect.objectContaining({
      branchRef: "ade-pr-404/feature/unmapped",
      name: "Fork branch PR",
      baseBranch: "main",
    }), {});
    expect(db.run).toHaveBeenCalledWith(
      expect.stringContaining("insert into pull_requests("),
      expect.arrayContaining(["lane-fork-imported", REPO.owner, REPO.name, 404, "Fork branch PR", "open", "main", "feature/unmapped"]),
    );
    expect(result.preflight).toEqual(expect.objectContaining({
      importBranchRef: "ade-pr-404/feature/unmapped",
      headRepoOwner: "fork-owner",
      headRepoName: "fork-repo",
    }));
    expect(result.lane.id).toBe("lane-fork-imported");
  });

  it("creates a lane from the PR branch, maps the PR to that lane, and returns lane/pr summaries", async () => {
    const importedLane = makeFakeLane({
      id: "lane-imported",
      name: "Unmapped branch PR",
      branchRef: "refs/heads/feature/unmapped",
      baseRef: "refs/heads/main",
      worktreePath: "/tmp/test-project/.ade/worktrees/feature-unmapped",
      parentLaneId: null,
    });
    let branchImported = false;
    const laneService = {
      ...makeLaneService(),
      list: vi.fn(async () => branchImported ? [primaryLane, importedLane] : [primaryLane]),
      importBranch: vi.fn(async () => {
        branchImported = true;
        return importedLane;
      }),
    } as any;
    const githubService = makeBranchPrGithubService();
    const db = makeMockDb();
    installPullRequestRowStore(db);
    const { service } = buildService({ db, githubService, laneService });

    const result = await serviceWithPrBranchActions(service).createLaneFromPrBranch({
      prUrlOrNumber: prUrl,
      laneName: "Unmapped branch PR",
    });

    expect(laneService.importBranch).toHaveBeenCalledWith(expect.objectContaining({
      name: "Unmapped branch PR",
      baseBranch: "main",
    }), {});
    expect(laneService.importBranch.mock.calls[0]?.[0]?.branchRef).toMatch(/feature\/unmapped$/);
    expect(db.run).toHaveBeenCalledWith(
      expect.stringContaining("insert into pull_requests("),
      expect.arrayContaining(["lane-imported", REPO.owner, REPO.name, 404, "Unmapped branch PR", "open", "main", "feature/unmapped"]),
    );
    expect(result).toEqual(expect.objectContaining({
      preflight: expect.objectContaining({
        githubPrNumber: 404,
        headBranch: "feature/unmapped",
        baseBranch: "main",
      }),
      lane: expect.objectContaining({
        id: "lane-imported",
        branchRef: "refs/heads/feature/unmapped",
      }),
      pr: expect.objectContaining({
        laneId: "lane-imported",
        githubPrNumber: 404,
        headBranch: "feature/unmapped",
        baseBranch: "main",
      }),
    }));
    expect(preflightDisposition(result.preflight)).toBe("ready");
  });

  it("blocks create when the remote branch moves after preflight", async () => {
    const laneService = {
      ...makeLaneService([primaryLane]),
      importBranch: vi.fn(),
    } as any;
    const githubService = makeBranchPrGithubService();
    const db = makeMockDb();
    installPullRequestRowStore(db);
    const { service } = buildService({ db, githubService, laneService });
    let lsRemoteCalls = 0;
    mockGit.runGit.mockImplementation(async (args: unknown[]) => {
      const command = Array.isArray(args) ? args[0] : null;
      if (command === "ls-remote") {
        lsRemoteCalls += 1;
        const sha = lsRemoteCalls === 1 ? "head-sha-unmapped" : "moved-sha";
        return { exitCode: 0, stdout: `${sha}\trefs/heads/feature/unmapped\n`, stderr: "" };
      }
      if (command === "rev-parse" && Array.isArray(args) && args[1] === "--verify") {
        return { exitCode: 1, stdout: "", stderr: "" };
      }
      if (command === "worktree") return { exitCode: 0, stdout: "", stderr: "" };
      if (command === "fetch" || command === "push") return { exitCode: 0, stdout: "", stderr: "" };
      return { exitCode: 0, stdout: "origin/my-feature", stderr: "" };
    });

    await expect(serviceWithPrBranchActions(service).createLaneFromPrBranch({
      prUrlOrNumber: prUrl,
      laneName: "Unmapped branch PR",
    })).rejects.toThrow(/does not match the current PR head/i);

    expect(lsRemoteCalls).toBe(2);
    expect(laneService.importBranch).not.toHaveBeenCalled();
  });

  it("blocks before importing when a stale local branch would shadow the PR head", async () => {
    const laneService = {
      ...makeLaneService([primaryLane]),
      importBranch: vi.fn(),
      delete: vi.fn(async () => undefined),
    } as any;
    const githubService = makeBranchPrGithubService();
    const db = makeMockDb();
    installPullRequestRowStore(db);
    const { service } = buildService({ db, githubService, laneService });
    mockGit.runGit.mockImplementation(async (args: unknown[]) => {
      const command = Array.isArray(args) ? args[0] : null;
      if (command === "ls-remote") {
        return { exitCode: 0, stdout: "head-sha-unmapped\trefs/heads/feature/unmapped\n", stderr: "" };
      }
      if (command === "rev-parse" && Array.isArray(args) && args[1] === "--verify") {
        return { exitCode: 0, stdout: "stale-sha\n", stderr: "" };
      }
      if (command === "worktree") return { exitCode: 0, stdout: "", stderr: "" };
      if (command === "fetch" || command === "push") return { exitCode: 0, stdout: "", stderr: "" };
      return { exitCode: 0, stdout: "origin/my-feature", stderr: "" };
    });

    await expect(serviceWithPrBranchActions(service).createLaneFromPrBranch({
      prUrlOrNumber: prUrl,
      laneName: "Unmapped branch PR",
    })).rejects.toThrow(/Local branch 'feature\/unmapped' is at stale-sha, but PR #404 is at head-sha-unmapped/i);

    expect(laneService.importBranch).not.toHaveBeenCalled();
    expect(laneService.delete).not.toHaveBeenCalled();
  });

  it("cleans up the imported lane when the imported checkout is not at the PR head", async () => {
    const importedLane = makeFakeLane({
      id: "lane-imported",
      name: "Unmapped branch PR",
      branchRef: "refs/heads/feature/unmapped",
      baseRef: "refs/heads/main",
      worktreePath: "/tmp/test-project/.ade/worktrees/feature-unmapped",
      parentLaneId: null,
    });
    let branchImported = false;
    const laneService = {
      ...makeLaneService(),
      list: vi.fn(async () => branchImported ? [primaryLane, importedLane] : [primaryLane]),
      importBranch: vi.fn(async () => {
        branchImported = true;
        return importedLane;
      }),
      delete: vi.fn(async () => undefined),
    } as any;
    const githubService = makeBranchPrGithubService();
    const db = makeMockDb();
    installPullRequestRowStore(db);
    const { service } = buildService({ db, githubService, laneService });
    mockGit.runGit.mockImplementation(async (args: unknown[]) => {
      const command = Array.isArray(args) ? args[0] : null;
      if (command === "ls-remote") {
        return { exitCode: 0, stdout: "head-sha-unmapped\trefs/heads/feature/unmapped\n", stderr: "" };
      }
      if (command === "rev-parse" && Array.isArray(args) && args[1] === "--verify") {
        return { exitCode: 1, stdout: "", stderr: "" };
      }
      if (command === "rev-parse" && Array.isArray(args) && args[1] === "HEAD") {
        return { exitCode: 0, stdout: "stale-sha\n", stderr: "" };
      }
      if (command === "worktree") return { exitCode: 0, stdout: "", stderr: "" };
      if (command === "fetch" || command === "push") return { exitCode: 0, stdout: "", stderr: "" };
      return { exitCode: 0, stdout: "origin/my-feature", stderr: "" };
    });

    await expect(serviceWithPrBranchActions(service).createLaneFromPrBranch({
      prUrlOrNumber: prUrl,
      laneName: "Unmapped branch PR",
    })).rejects.toThrow(/is at stale-sha, but PR #404 is at head-sha-unmapped/i);

    expect(laneService.importBranch).toHaveBeenCalled();
    expect(laneService.delete).toHaveBeenCalledWith({
      laneId: "lane-imported",
      deleteBranch: false,
      deleteRemoteBranch: false,
      force: true,
    });
    expect(db.run).not.toHaveBeenCalledWith(
      expect.stringContaining("insert into pull_requests("),
      expect.anything(),
    );
  });

  it("cleans up the imported lane when PR linking fails", async () => {
    const importedLane = makeFakeLane({
      id: "lane-imported",
      name: "Unmapped branch PR",
      branchRef: "refs/heads/feature/unmapped",
      baseRef: "refs/heads/main",
      worktreePath: "/tmp/test-project/.ade/worktrees/feature-unmapped",
      parentLaneId: null,
    });
    const existingLane = makeFakeLane({
      id: "lane-raced",
      name: "Raced lane",
      branchRef: "refs/heads/feature/raced",
    });
    let branchImported = false;
    const laneService = {
      ...makeLaneService(),
      list: vi.fn(async () => branchImported ? [primaryLane, importedLane, existingLane] : [primaryLane]),
      importBranch: vi.fn(async () => {
        branchImported = true;
        rows.push(makePrRow({
          id: "pr-raced",
          lane_id: "lane-raced",
          github_pr_number: 404,
          head_branch: "feature/unmapped",
        }));
        return importedLane;
      }),
      delete: vi.fn(async () => undefined),
    } as any;
    const githubService = makeBranchPrGithubService();
    const db = makeMockDb();
    const rows = installPullRequestRowStore(db);
    const { service } = buildService({ db, githubService, laneService });

    await expect(serviceWithPrBranchActions(service).createLaneFromPrBranch({
      prUrlOrNumber: prUrl,
      laneName: "Unmapped branch PR",
    })).rejects.toThrow(/already mapped to lane/i);

    expect(laneService.importBranch).toHaveBeenCalled();
    expect(laneService.delete).toHaveBeenCalledWith({
      laneId: "lane-imported",
      deleteBranch: false,
      deleteRemoteBranch: false,
      force: true,
    });
  });

  it("blocks when the GitHub PR is already mapped to an ADE lane", async () => {
    const existingPr = makePrRow({
      id: "pr-existing",
      lane_id: "lane-existing",
      github_pr_number: 404,
      head_branch: "feature/unmapped",
    });
    const existingLane = makeFakeLane({
      id: "lane-existing",
      name: "Existing lane",
      branchRef: "refs/heads/feature/other",
    });
    const laneService = {
      ...makeLaneService([primaryLane, existingLane]),
      importBranch: vi.fn(),
    } as any;
    const db = makeMockDb();
    installPullRequestRowStore(db, [existingPr]);
    const { service } = buildService({
      db,
      githubService: makeBranchPrGithubService(),
      laneService,
    });

    const result = await serviceWithPrBranchActions(service).preflightCreateLaneFromPrBranch({
      prUrlOrNumber: prUrl,
    });

    expect(preflightDisposition(result.preflight)).toBe("blocked");
    expect(JSON.stringify(preflightConflicts(result.preflight))).toMatch(/already|mapped|linked|existing/i);
    expect(result.lane ?? null).toBeNull();
    expect(laneService.importBranch).not.toHaveBeenCalled();
  });

  const OLD_REPO_NAME = { owner: REPO.owner, name: "old-name" };
  const currentRepoName = (renames: Record<string, typeof REPO>) =>
    vi.fn(async (owner: string, name: string) => {
      const current = renames[`${owner}/${name}`] ?? { owner, name };
      return { ...current, fullName: `${current.owner}/${current.name}` };
    });

  it.each([
    {
      label: "a different repo",
      origin: REPO,
      request: { owner: "other-owner", name: "other-repo" },
      getRepository: currentRepoName({}),
      blocked: true,
    },
    {
      label: "names GitHub cannot resolve",
      origin: REPO,
      request: { owner: "other-owner", name: "other-repo" },
      getRepository: vi.fn(async () => { throw new Error("GitHub API 404"); }),
      blocked: true,
    },
    {
      label: "an origin that still names the repo before its rename",
      origin: OLD_REPO_NAME,
      request: REPO,
      getRepository: currentRepoName({ [`${OLD_REPO_NAME.owner}/${OLD_REPO_NAME.name}`]: REPO }),
      blocked: false,
    },
  ])("checks the PR's repo against the project origin: $label", async ({ origin, request, getRepository, blocked }) => {
    const githubService = makeBranchPrGithubService({
      getRepoOrThrow: vi.fn(async () => origin),
      getRepository,
    });
    const laneService = {
      ...makeLaneService([primaryLane]),
      importBranch: vi.fn(),
    } as any;
    const db = makeMockDb();
    installPullRequestRowStore(db);
    const { service } = buildService({ db, githubService, laneService });

    const result = await serviceWithPrBranchActions(service).preflightCreateLaneFromPrBranch({
      repoOwner: request.owner,
      repoName: request.name,
      githubPrNumber: 404,
    });

    expect(laneService.importBranch).not.toHaveBeenCalled();
    if (blocked) {
      expect(preflightDisposition(result.preflight)).toBe("blocked");
      expect(result.preflight.blockingConflict?.code).toBe("project_repo_mismatch");
      expect(githubService.apiRequest).not.toHaveBeenCalled();
    } else {
      expect(preflightDisposition(result.preflight)).toBe("ready");
      expect(result.preflight.headBranch).toBe("feature/unmapped");
      expect(result.preflight.repoName).toBe(REPO.name);
    }
  });

  it("blocks when another ADE lane already owns the PR head branch", async () => {
    const branchOwner = makeFakeLane({
      id: "lane-branch-owner",
      name: "Branch owner",
      branchRef: "refs/heads/feature/unmapped",
    });
    const laneService = {
      ...makeLaneService([primaryLane, branchOwner]),
      importBranch: vi.fn(),
    } as any;
    const db = makeMockDb();
    installPullRequestRowStore(db);
    const { service } = buildService({
      db,
      githubService: makeBranchPrGithubService(),
      laneService,
    });

    const result = await serviceWithPrBranchActions(service).preflightCreateLaneFromPrBranch({
      prUrlOrNumber: prUrl,
    });

    expect(preflightDisposition(result.preflight)).toBe("blocked");
    expect(JSON.stringify(preflightConflicts(result.preflight))).toMatch(/branch owner|feature\/unmapped|owned|already/i);
    expect(result.lane ?? null).toBeNull();
    expect(laneService.importBranch).not.toHaveBeenCalled();
  });
});

describe("prService.delete", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("deletes cached PR children before deleting the PR row", async () => {
    const db = makeMockDb();
    installPullRequestRowStore(db, [makePrRow()]);
    const { service } = buildService({ db });

    await service.delete({ prId: "pr-row-1", closeOnGitHub: false, archiveLane: false });

    const runSql: string[] = db.run.mock.calls.map((call: unknown[]) => String(call[0]));
    const snapshotDeleteIndex = runSql.findIndex((sql: string) => sql.includes("delete from pull_request_snapshots"));
    const prDeleteIndex = runSql.findIndex((sql: string) => sql.includes("delete from pull_requests"));

    expect(snapshotDeleteIndex).toBeGreaterThanOrEqual(0);
    expect(prDeleteIndex).toBeGreaterThanOrEqual(0);
    expect(snapshotDeleteIndex).toBeLessThan(prDeleteIndex);
  });
});

describe("prService.land", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("continues post-merge cleanup when the default-branch refresh rejects", async () => {
    vi.mocked(fetchRemoteTrackingBranch).mockResolvedValue(false);
    const row = makePrRow({ id: "pr-refresh-rejects" });
    const db = makeMockDb();
    installPullRequestRowStore(db, [row]);
    const refreshDefaultBranchAfterMerge = vi.fn(async () => { throw new Error("refresh failed"); });
    const archive = vi.fn(async () => {});
    const laneService = { ...makeLaneService([]), archive } as any;
    const { service } = buildService({ db, laneService, refreshDefaultBranchAfterMerge });

    await expect(service.runPostMergeCleanup({ prId: row.id, archiveLane: true })).resolves.toMatchObject({
      laneArchived: true,
    });

    expect(refreshDefaultBranchAfterMerge).toHaveBeenCalledWith("main");
    expect(archive).toHaveBeenCalledWith({ laneId: row.lane_id });
  });

  /**
   * A stacked PR (#91, position 2 over open #90 in Stack #19) merges through
   * the async merge API. `replies` scripts the PUT, then each poll in order.
   */
  const buildStackLand = (
    replies: Array<{ status?: number; body: unknown }>,
    opts: {
      headSha?: string;
      compare?: unknown;
      baseBranches?: Record<number, string>;
      layered?: boolean;
      restackedContentChanged?: boolean;
      mergedOnRefusal?: boolean;
      lowerLayerMoved?: boolean;
      refreshDefaultBranchAfterMerge?: (baseBranch: string) => Promise<void>;
    } = {},
  ) => {
    const row = makePrRow({ id: "pr-stacked", github_pr_number: 91 });
    const db = makeMockDb();
    installPullRequestRowStore(db, [row]);
    const getPullRequestRow = db.get.getMockImplementation();
    db.get.mockImplementation((sql: string, params: unknown[] = []) => {
      if (String(sql).includes("from github_pr_stack_entries")) return { github_stack_number: 19 };
      return getPullRequestRow?.(sql, params) ?? null;
    });
    let bottomLayerMerged = false;
    let refusedLayerMergedElsewhere: number | null = null;
    const stackPayload = {
      id: 1019, number: 19, node_id: "PRS_19", base: { ref: "main" }, open: true, created_at: "2026-10-01T00:00:00Z",
      pull_requests: [
        { number: 89, state: "closed", draft: false, merged_at: "2026-09-30T00:00:00Z", head: { ref: "s-0", sha: "s0" } },
        { number: 90, state: "open", draft: false, merged_at: null, head: { ref: "s-1", sha: opts.lowerLayerMoved ? "s1-pushed" : "s1" } },
        { number: 91, state: "open", draft: false, merged_at: null, head: { ref: "s-2", sha: "s2" } },
        { number: 92, state: "open", draft: false, merged_at: null, head: { ref: "s-3", sha: "s3" } },
      ],
    };
    const queue = [...replies];
    const asyncCalls: Array<{ method: string; path: string; body?: any }> = [];
    const githubService = makeGithubService({
      apiRequest: vi.fn(async (args: { method: string; path: string; body?: unknown }) => {
        if (args.path === `/repos/${REPO.owner}/${REPO.name}/stacks/19`) {
          if (opts.layered && bottomLayerMerged) {
            stackPayload.pull_requests[1] = {
              ...stackPayload.pull_requests[1]!,
              state: "closed",
              merged_at: "2026-10-08T00:00:00Z",
            };
            stackPayload.pull_requests[2] = {
              ...stackPayload.pull_requests[2]!,
              head: { ref: "s-2", sha: "restacked-s2" },
            };
          }
          return { data: stackPayload };
        }
        if (args.path.includes("/merge-async")) {
          asyncCalls.push(args as any);
          const reply = queue.length > 1 ? queue.shift()! : queue[0]!;
          if (reply.status && reply.status >= 400) {
            const pullNumber = Number(args.path.match(/\/pulls\/(\d+)\//)?.[1]);
            if (opts.mergedOnRefusal) refusedLayerMergedElsewhere = pullNumber;
            throw Object.assign(new Error((reply.body as any)?.details?.message ?? "failed"), {
              status: reply.status,
              responseBody: reply.body,
            });
          }
          if (opts.layered && args.method === "PUT" && args.path.endsWith("/pulls/90/merge-async")) {
            bottomLayerMerged = true;
          }
          return { data: reply.body };
        }
        if (args.method === "GET" && /\/pulls\/\d+$/.test(args.path)) {
          const pullNumber = Number(args.path.split("/").pop());
          return {
            data: {
              state: "open",
              merged_at: pullNumber === refusedLayerMergedElsewhere ? "2026-10-01T00:00:00Z" : null,
              base: { ref: opts.baseBranches?.[pullNumber] ?? "main" },
              ...(opts.layered && bottomLayerMerged && pullNumber === 91
                ? { head: { sha: "restacked-s2" } }
                : opts.headSha ? { head: { sha: opts.headSha } } : {}),
            },
          };
        }
        if (args.method === "GET" && args.path.includes("/compare/")) {
          if (opts.layered && args.path.endsWith("/compare/s1-pushed...s2")) {
            return { data: { status: "diverged", total_commits: 1, commits: [{ commit: { message: "second layer" } }], files: [{ filename: "second.ts", status: "modified", sha: "content-a" }] } };
          }
          if (opts.layered && args.path.endsWith("/compare/s1...s2")) {
            return { data: { status: "ahead", total_commits: 1, commits: [{ commit: { message: "second layer" } }], files: [{ filename: "second.ts", status: "modified", sha: "content-a" }] } };
          }
          if (opts.layered && args.path.endsWith("/compare/main...restacked-s2")) {
            return { data: { total_commits: 1, commits: [{ commit: { message: "second layer" } }], files: [{ filename: "second.ts", status: "modified", sha: opts.restackedContentChanged ? "content-b" : "content-a" }] } };
          }
          if (opts.compare) return { data: opts.compare };
        }
        return { data: {} };
      }),
    });
    const operationService = makeOperationService();
    const { service } = buildService({
      db,
      githubService,
      operationService,
      refreshDefaultBranchAfterMerge: opts.refreshDefaultBranchAfterMerge,
    });
    return { service, asyncCalls, operationService };
  };

  const pending = (uuid = "u-1") => ({ status: "pending", details: { message: "Merge request is in progress.", uuid } });
  const merged = { status: "merged", details: { message: "Pull request was merged.", sha: "merge-sha" } };

  /** Run `land`, stepping the 2 s poll timer until it answers. */
  const landWithTimers = async <T,>(run: () => Promise<T>, maxMs = 60_000): Promise<T> => {
    let settled = false;
    const promise = run().finally(() => { settled = true; });
    for (let elapsed = 0; !settled && elapsed <= maxMs; elapsed += 2_000) {
      await vi.advanceTimersByTimeAsync(2_000);
    }
    return await promise;
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    {
      name: "accepted, then merged",
      replies: [{ status: 202, body: pending() }, { body: pending() }, { body: merged }],
      expected: { success: true, mergeStatus: "merged", mergeCommitSha: "merge-sha", error: null },
      puts: 1,
    },
    {
      name: "already running (409) follows the running merge",
      replies: [{ status: 409, body: { status: "pending", details: { message: "A merge request already exists for this pull request.", uuid: "u-running" } } }, { body: merged }],
      expected: { success: true, mergeStatus: "merged", mergeCommitSha: "merge-sha", error: null },
      puts: 1,
    },
    {
      // Its own options, and no result commit yet: still this merge.
      name: "already running (409) with matching options follows it",
      replies: [{
        status: 409,
        body: { status: "pending", details: { message: "A merge request already exists for this pull request.", uuid: "u-running", sha: null, merge_method: "rebase", expected_head_sha: "s2" } },
      }, { body: merged }],
      expected: { success: true, mergeStatus: "merged", mergeCommitSha: "merge-sha", error: null },
      puts: 1,
    },
    {
      name: "a rule fails during the merge",
      replies: [{ status: 202, body: pending() }, { body: { status: "failed", details: { message: "Required status check \"ci\" is expected." } } }],
      expected: {
        success: false,
        mergeCommitSha: null,
        error: "Required status check \"ci\" is expected. To override, merge again with \"Bypass branch rules\" (needs bypass permission).",
      },
      puts: 1,
    },
    {
      name: "the head moved since the card opened",
      replies: [{ status: 400, body: { status: "failed", details: { message: "Pull request head branch was modified." } } }],
      expected: { success: false, mergeCommitSha: null },
      puts: 1,
    },
    {
      name: "GitHub queued the stack",
      replies: [{ status: 202, body: pending() }, { body: { status: "enqueued", details: { message: "Enqueued.", uuid: "u-1" } } }],
      expected: { success: false, mergeStatus: "enqueued", error: "GitHub added Stack #19 to the merge queue." },
      puts: 1,
    },
  ])("merges a stacked PR with the async merge API: $name", async ({ replies, expected, puts }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { service, asyncCalls } = buildStackLand(replies);

    const result = await landWithTimers(() => service.land({ prId: "pr-stacked", method: "rebase", expectedHeadSha: "s2" }));

    expect(result).toEqual(expect.objectContaining({ ...expected, stackPrNumbers: [90, 91] }));
    const putCalls = asyncCalls.filter((call) => call.method === "PUT");
    expect(putCalls).toHaveLength(puts);
    expect(putCalls[0]).toEqual(expect.objectContaining({
      path: `/repos/${REPO.owner}/${REPO.name}/pulls/91/merge-async`,
      body: expect.objectContaining({ merge_method: "rebase", merge_action: "default", sha: "s2" }),
    }));
    // A 409 polls the merge GitHub already runs, not a new one.
    if (replies[0]!.status === 409) {
      expect(asyncCalls.some((call) => call.method === "GET" && call.path.endsWith("/merge-async/u-running"))).toBe(true);
    }
  });

  it("bypass-merges each covered layer bottom-up with its guarded head SHA", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { service, asyncCalls } = buildStackLand([{ body: merged }, { body: merged }], { layered: true });

    const result = await landWithTimers(() => service.land({ prId: "pr-stacked", method: "squash", bypassRules: true }));

    expect(result).toMatchObject({ success: true, mergeStatus: "merged", stackPrNumbers: [90, 91] });
    expect(asyncCalls.filter((call) => call.method === "PUT")).toEqual([
      expect.objectContaining({
        path: `/repos/${REPO.owner}/${REPO.name}/pulls/90/merge-async`,
        body: expect.objectContaining({ merge_method: "squash", merge_action: "default", bypass_rules: true, sha: "s1" }),
      }),
      expect.objectContaining({
        path: `/repos/${REPO.owner}/${REPO.name}/pulls/91/merge-async`,
        body: expect.objectContaining({ merge_method: "squash", merge_action: "default", bypass_rules: true, sha: "restacked-s2" }),
      }),
    ]);
  });

  it.each([
    { name: "a lower layer inside the confirmed head merges", lowerLayerMoved: false, puts: 2, success: true },
    { name: "a lower layer pushed to after the confirm stops the run", lowerLayerMoved: true, puts: 0, success: false },
  ])("binds a layered bypass to the confirmed top head: $name", async ({ lowerLayerMoved, puts, success }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { service, asyncCalls } = buildStackLand([{ body: merged }, { body: merged }], { layered: true, lowerLayerMoved, headSha: "s2" });

    const result = await landWithTimers(() => service.land({
      prId: "pr-stacked",
      method: "squash",
      bypassRules: true,
      expectedHeadSha: "s2",
    }));

    expect(result.success).toBe(success);
    expect(asyncCalls.filter((call) => call.method === "PUT")).toHaveLength(puts);
    if (!success) expect(result.error).toMatch(/#90 has commits that #91/);
  });

  it.each([
    { name: "another merge method", options: { merge_method: "squash", expected_head_sha: "s2" } },
    { name: "another head", options: { merge_method: "rebase", expected_head_sha: "other-head" } },
  ])("does not adopt a running merge of $name", async ({ options }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { service, asyncCalls } = buildStackLand([
      {
        status: 409,
        body: { status: "pending", details: { message: "A merge request already exists.", uuid: "u-different", ...options } },
      },
    ]);

    const result = await landWithTimers(() => service.land({ prId: "pr-stacked", method: "rebase", expectedHeadSha: "s2" }));

    expect(result.error).toMatch(/another merge of #91 with different options is already running on GitHub/i);
    expect(asyncCalls.some((call) => call.method === "GET" && call.path.endsWith("/merge-async/u-different"))).toBe(false);
  });

  it("leaves a layered operation open when a layer stays pending through the background wait", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const refreshDefaultBranchAfterMerge = vi.fn(async () => {});
    const { service, asyncCalls, operationService } = buildStackLand([
      { body: merged },
      { status: 202, body: pending("u-layer-pending") },
    ], { layered: true, refreshDefaultBranchAfterMerge });

    const result = await landWithTimers(() => service.land({ prId: "pr-stacked", method: "squash", bypassRules: true }));
    // Past the 15-minute background wait.
    await vi.advanceTimersByTimeAsync(16 * 60_000);

    expect(result).toMatchObject({ success: false, mergeStatus: "pending", stackPrNumbers: [90, 91] });
    expect(asyncCalls.filter((call) => call.method === "PUT").map((call) => call.path)).toEqual([
      `/repos/${REPO.owner}/${REPO.name}/pulls/90/merge-async`,
      `/repos/${REPO.owner}/${REPO.name}/pulls/91/merge-async`,
    ]);
    expect(operationService.finish).not.toHaveBeenCalled();
    expect(refreshDefaultBranchAfterMerge).toHaveBeenCalledWith("main");
  });

  it("stops before the higher layer when its restacked changes differ", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { service, asyncCalls } = buildStackLand([{ body: merged }], { layered: true, restackedContentChanged: true });

    const result = await landWithTimers(() => service.land({ prId: "pr-stacked", method: "squash", bypassRules: true }));

    expect(result).toMatchObject({ success: false, stackPrNumbers: [90, 91] });
    expect(result.error).toMatch(/Merged #90\. #91 did not merge:.*changes moved/);
    expect(asyncCalls.filter((call) => call.method === "PUT").map((call) => call.path)).toEqual([
      `/repos/${REPO.owner}/${REPO.name}/pulls/90/merge-async`,
    ]);
  });

  it("does not retry a moved head on the bottom layer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { service, asyncCalls } = buildStackLand([
      { status: 400, body: { details: { message: "Pull request head branch was modified." } } },
    ], { layered: true });

    const result = await landWithTimers(() => service.land({ prId: "pr-stacked", method: "squash", bypassRules: true }));
    await vi.advanceTimersByTimeAsync(40_000);

    expect(result).toMatchObject({ success: false, stackPrNumbers: [90, 91] });
    expect(result.error).toMatch(/#90 did not merge: its head changed/);
    expect(asyncCalls.filter((call) => call.method === "PUT")).toHaveLength(1);
    expect(asyncCalls.find((call) => call.method === "PUT")?.path).toMatch(/\/pulls\/90\/merge-async$/);
  });

  it("refuses auto-merge for a stacked PR", async () => {
    const { service } = buildStackLand([{ body: merged }]);
    await expect(service.setAutoMerge({ prId: "pr-stacked", enabled: true, method: "squash" }))
      .rejects.toThrow(/does not support auto-merge for stacked PRs/);
  });

  describe("when the PR head moved past the SHA the user saw", () => {
    const compare = {
      status: "ahead",
      ahead_by: 2,
      commits: [
        { sha: "new-1", commit: { message: "first new\n\nbody", committer: { date: "2026-10-05T18:20:00Z" } }, author: { login: "alice" } },
        { sha: "new-2", commit: { message: "second new", committer: { date: "2026-10-05T18:20:30Z" } }, author: { login: "bob" } },
      ],
    };

    /**
     * A single PR (#97). `heads` scripts what each fresh read of the PR says
     * its head is; `putError` makes GitHub refuse the merge call.
     */
    const buildSingleLand = (heads: string[], putError?: string) => {
      const row = makePrRow({ id: "pr-moved", github_pr_number: 97 });
      const db = makeMockDb();
      installPullRequestRowStore(db, [row]);
      const queue = [...heads];
      const githubService = makeGithubService({
        apiRequest: vi.fn(async (args: { method: string; path: string }) => {
          if (args.method === "GET" && args.path.endsWith("/pulls/97")) {
            const sha = queue.length > 1 ? queue.shift()! : queue[0]!;
            return { data: makeGitHubPull({ number: 97, mergeable: true, mergeable_state: "clean", head: { ref: "feature", sha } }) };
          }
          if (args.method === "GET" && args.path.includes("/compare/old-head...new-2")) return { data: compare };
          if (args.method === "PUT" && args.path.endsWith("/pulls/97/merge")) {
            if (putError) throw Object.assign(new Error(putError), { status: 409 });
            return { data: { sha: "merge-sha" } };
          }
          return { data: {} };
        }),
      });
      const operationService = makeOperationService();
      const { service } = buildService({ db, githubService, operationService });
      return { service, githubService, operationService };
    };

    const putCalls = (githubService: { apiRequest: ReturnType<typeof vi.fn> }) =>
      githubService.apiRequest.mock.calls.filter(([args]: any[]) => args.method === "PUT");

    it.each([
      { name: "before the merge call", heads: ["new-2"], putError: undefined, puts: 0 },
      {
        name: "between the check and the merge call",
        heads: ["old-head", "new-2"],
        putError: "Head branch was modified. Review and try the merge again.",
        puts: 1,
      },
    ])("single PR, moved $name: nothing merges and the result lists what landed", async ({ heads, putError, puts }) => {
      const { service, githubService, operationService } = buildSingleLand(heads, putError);

      const result = await service.land({ prId: "pr-moved", method: "squash", bypassRules: true, expectedHeadSha: "old-head" });

      expect(result).toMatchObject({ success: false, mergeCommitSha: null });
      expect(result.headChanged).toEqual({
        expectedHeadSha: "old-head",
        currentHeadSha: "new-2",
        history: "appended",
        totalNewCommits: 2,
        newCommits: [
          { sha: "new-1", title: "first new", author: "alice", committedAt: "2026-10-05T18:20:00Z" },
          { sha: "new-2", title: "second new", author: "bob", committedAt: "2026-10-05T18:20:30Z" },
        ],
      });
      expect(putCalls(githubService)).toHaveLength(puts);
      expect(operationService.finish).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }));
      expect(operationService.finish).not.toHaveBeenCalledWith(expect.objectContaining({ status: "succeeded" }));
    });

    it("a stacked PR whose head moved starts no stack merge and reports a force-push", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { service, asyncCalls } = buildStackLand([{ status: 202, body: pending() }], {
        headSha: "s2-rebased",
        compare: { status: "diverged", ahead_by: 1, commits: [{ sha: "s2-rebased", commit: { message: "rebased" } }] },
      });

      const result = await landWithTimers(() => service.land({ prId: "pr-stacked", method: "rebase", expectedHeadSha: "s2" }));

      expect(result).toMatchObject({ success: false, stackPrNumbers: [90, 91] });
      expect(result.headChanged).toMatchObject({ expectedHeadSha: "s2", currentHeadSha: "s2-rebased", history: "rewritten", totalNewCommits: 1 });
      expect(asyncCalls.filter((call) => call.method === "PUT")).toHaveLength(0);
    });
  });

  it("attributes a successful merge to the active write credential", async () => {
    const row = makePrRow({ id: "pr-write-identity", github_pr_number: 95 });
    const db = makeMockDb();
    installPullRequestRowStore(db, [row]);
    const githubService = makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus({
        authSource: "app",
        userLogin: "alice",
        writeAuthSource: "gh",
        writeUserLogin: "bob",
      })),
      apiRequest: vi.fn(async (args: { method: string; path: string }) => {
        if (args.method === "GET" && args.path.endsWith("/pulls/95")) {
          return { data: makeGitHubPull({ number: 95, mergeable: true, mergeable_state: "clean" }) };
        }
        if (args.method === "PUT" && args.path.endsWith("/pulls/95/merge")) {
          return { data: { sha: "merge-sha" } };
        }
        return { data: {} };
      }),
    });
    const { service } = buildService({ db, githubService });

    await expect(service.land({ prId: row.id, method: "squash" })).resolves.toMatchObject({
      success: true,
      mergeCommitSha: "merge-sha",
    });

    const outcomeWrite = db.run.mock.calls.find(([sql]: unknown[]) =>
      String(sql).includes("merged_by_login = coalesce"));
    expect(outcomeWrite?.[1]).toEqual(expect.arrayContaining(["bob"]));
  });

  it("preserves merge attribution from a legacy writable GitHub status", async () => {
    const row = makePrRow({ id: "pr-legacy-write-identity", github_pr_number: 96 });
    const db = makeMockDb();
    installPullRequestRowStore(db, [row]);
    const githubService = makeGithubService({
      getStatus: vi.fn(async () => {
        const status = makeGithubStatus({ authSource: "gh", userLogin: "octocat" });
        return { ...status, writeAuthSource: undefined };
      }),
      apiRequest: vi.fn(async (args: { method: string; path: string }) => {
        if (args.method === "GET" && args.path.endsWith("/pulls/96")) {
          return { data: makeGitHubPull({ number: 96, mergeable: true, mergeable_state: "clean" }) };
        }
        if (args.method === "PUT" && args.path.endsWith("/pulls/96/merge")) {
          return { data: { sha: "legacy-merge-sha" } };
        }
        return { data: {} };
      }),
    });
    const { service } = buildService({ db, githubService });

    await expect(service.land({ prId: row.id, method: "squash" })).resolves.toMatchObject({
      success: true,
      mergeCommitSha: "legacy-merge-sha",
    });

    const outcomeWrite = db.run.mock.calls.find(([sql]: unknown[]) =>
      String(sql).includes("merged_by_login = coalesce"));
    expect(outcomeWrite?.[1]).toEqual(expect.arrayContaining(["octocat"]));
  });

  // Helper: a minimal stand-in for a child_process.ChildProcess that the runGh
  // promise consumes (stdout/stderr `.on`, top-level `.on`, `.kill`).
  function makeFakeGhChild() {
    const stream = { on: vi.fn() };
    const handlers: Record<string, (arg: unknown) => void> = {};
    return {
      stdout: stream,
      stderr: stream,
      kill: vi.fn(),
      on(event: string, cb: (arg: unknown) => void) {
        handlers[event] = cb;
        // Resolve runGh immediately with a successful admin merge exit.
        if (event === "close") cb(0);
        return this;
      },
    };
  }

  // The admin-merge bypass shells out to `gh pr merge --admin`. For PAT-only /
  // packaged users (no `gh auth login`), the spawned gh must inherit the
  // resolved ADE token via GH_TOKEN/GITHUB_TOKEN, otherwise the merge fails.
  function buildAdminMergeScenario(githubServiceOverrides?: Record<string, unknown>) {
    const row = makePrRow({ id: "pr-admin", github_pr_number: 94 });
    const db = makeMockDb();
    installPullRequestRowStore(db, [row]);
    const githubService = makeGithubService({
      apiRequest: vi.fn(async (args: { method: string; path: string }) => {
        if (args.method === "GET" && args.path === "/repos/test-owner/test-repo/pulls/94") {
          return {
            data: makeGitHubPull({
              number: 94,
              draft: false,
              state: "open",
              mergeable: true,
              mergeable_state: "clean",
            }),
          };
        }
        if (args.method === "PUT") {
          // Branch-protection rejection that triggers the admin bypass.
          throw new Error("405 At least 1 approving review is required by reviewers with write access. (branch protection)");
        }
        throw new Error(`Unexpected GitHub API call: ${args.method} ${args.path}`);
      }),
      ...githubServiceOverrides,
    });
    const laneService = makeLaneService();
    laneService.getLaneBaseAndBranch.mockReturnValue({ worktreePath: "/tmp/lane-wt" });
    const { service } = buildService({ db, githubService, laneService });
    return { service };
  }

  it("injects the resolved PAT into the gh admin-merge child env", async () => {
    mockChildProcess.spawn.mockImplementation(() => makeFakeGhChild());
    const { service } = buildAdminMergeScenario({ getTokenOrThrow: vi.fn(() => "ghp_test") });

    const result = await service.land({ prId: "pr-admin", method: "squash", bypassRules: true });

    expect(result.success, result.error ?? undefined).toBe(true);
    expect(mockChildProcess.spawn).toHaveBeenCalledWith(
      "gh",
      expect.arrayContaining(["pr", "merge", "--admin"]),
      expect.objectContaining({
        env: expect.objectContaining({ GH_TOKEN: "ghp_test", GITHUB_TOKEN: "ghp_test" }),
      }),
    );
  });

});

describe("prService.createFromLane", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("defaults omitted PR titles to source lane and target lane names", async () => {
    const ghService = makeGithubService({
      apiRequest: vi.fn().mockRejectedValue(new Error("stop after payload capture")),
    });
    const laneService = makeLaneService([
      makeFakeLane(),
      makeFakeLane({
        id: "lane-primary",
        name: "Primary",
        laneType: "primary",
        baseRef: "refs/heads/main",
        branchRef: "refs/heads/main",
        parentLaneId: null,
      }),
    ]);

    const { service } = buildService({ githubService: ghService, laneService });

    await expect(
      service.createFromLane({
        laneId: LANE_ID,
        body: "description",
        draft: false,
        allowDirtyWorktree: true,
      } as any),
    ).rejects.toThrow('Failed to create pull request for "my-feature" → "main": stop after payload capture');

    expect(ghService.apiRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "POST",
        body: expect.objectContaining({
          title: "my-feature -> Primary",
        }),
      }),
    );
  });

  it("creates secret chat transcript gists and patches PR body when enabled", async () => {
    const db = makeMockDb();
    installPullRequestRowStore(db);
    const createSecretGist = vi.fn(async () => ({
      id: "gist-1",
      htmlUrl: "https://gist.github.com/octocat/gist-1",
    }));
    const apiRequest = vi.fn(async (args: any) => {
      if (args.method === "POST" && args.path.endsWith("/pulls")) {
        return {
          data: {
            number: 99,
            html_url: "https://github.com/test-owner/test-repo/pull/99",
            node_id: "PR_node1",
            title: "My PR",
            state: "open",
            draft: false,
            merged_at: null,
            body: args.body.body,
            head: { ref: "my-feature" },
            base: { ref: "main" },
            additions: 10,
            deletions: 2,
          },
          response: { status: 201, headers: new Headers() },
        };
      }
      if (args.method === "PATCH" && args.path.endsWith("/pulls/99")) {
        return { data: {}, response: { status: 200, headers: new Headers() } };
      }
      if (args.method === "GET" && args.path.endsWith("/pulls/99")) {
        return {
          data: {
            number: 99,
            html_url: "https://github.com/test-owner/test-repo/pull/99",
            title: "My PR",
            state: "open",
            draft: false,
            merged_at: null,
            head: { ref: "my-feature", sha: "abc123" },
            base: { ref: "main", sha: "base123" },
            additions: 10,
            deletions: 2,
          },
          response: { status: 200, headers: new Headers() },
        };
      }
      if (args.path.endsWith("/commits/abc123/status")) {
        return { data: { state: "success", statuses: [] }, response: { status: 200, headers: new Headers() } };
      }
      if (args.path.endsWith("/commits/abc123/check-runs")) {
        return { data: { check_runs: [] }, response: { status: 200, headers: new Headers() } };
      }
      if (args.path.endsWith("/pulls/99/reviews")) {
        return { data: [], response: { status: 200, headers: new Headers() } };
      }
      if (args.path.includes("/compare/")) {
        return { data: { behind_by: 0 }, response: { status: 200, headers: new Headers() } };
      }
      return { data: [], response: { status: 200, headers: new Headers() } };
    });
    const ghService = makeGithubService({ apiRequest, createSecretGist });
    const { service } = buildService({
      db,
      githubService: ghService,
      projectConfigService: {
        get: vi.fn(() => ({ effective: { github: { prTranscriptGists: { enabled: true } } } })),
      },
    });
    service.setAgentChatService({
      listSessions: vi.fn(async () => [{
        sessionId: "chat-1",
        laneId: LANE_ID,
        provider: "codex",
        model: "gpt-5-codex",
        title: "Ship transcript links",
        startedAt: "2026-06-01T10:00:00.000Z",
        lastActivityAt: "2026-06-01T11:00:00.000Z",
      }]),
      readTranscript: vi.fn(async () => [
        { role: "user", text: "Please implement transcript gists.", timestamp: "2026-06-01T10:00:00.000Z" },
        { role: "assistant", text: "Done.", timestamp: "2026-06-01T10:01:00.000Z" },
      ]),
    } as any);

    await service.createFromLane({
      laneId: LANE_ID,
      title: "My PR",
      body: "description",
      draft: false,
      allowDirtyWorktree: true,
    });

    expect(createSecretGist).toHaveBeenCalledWith(expect.objectContaining({
      description: expect.stringContaining("test-owner/test-repo#99"),
      files: {
        "README.md": {
          content: expect.stringContaining("# Ship transcript links"),
        },
      },
    }));
    const patchedBodies = apiRequest.mock.calls
      .map(([call]) => call)
      .filter((call) => call.method === "PATCH" && call.path.endsWith("/pulls/99"))
      .map((call) => call.body.body);
    expect(patchedBodies).toEqual(expect.arrayContaining([
      expect.stringContaining("https://gist.github.com/octocat/gist-1"),
    ]));
    expect(patchedBodies.at(-1)).toContain("DAEX chat transcripts");
  });

  // A spent REST quota retries once over GraphQL. The retry must adopt the
  // open PR this repository already has for the branch, never a fork's PR of
  // the same branch name, and must never make a second PR.
  it.each([
    { name: "adopts the same-repo open PR", nodes: ["fork", "same"], expectMutation: false, expectNumber: 41 },
    { name: "makes the PR when only a fork has one", nodes: ["fork"], expectMutation: true, expectNumber: 77 },
  ])("on a spent REST quota, the GraphQL retry $name", async ({ nodes, expectMutation, expectNumber }) => {
    const db = makeMockDb();
    installPullRequestRowStore(db);
    const spent = () => new GitHubRateLimitError("API rate limit exceeded for user ID 1.", null);
    const pr = (number: number, headRepositoryId: string) => ({
      id: `PR_${number}`, number, url: `https://github.com/test-owner/test-repo/pull/${number}`,
      title: "My PR", body: "description", state: "OPEN", isDraft: false, headRepository: { id: headRepositoryId },
    });
    const apiRequest = vi.fn(async (args: any) => {
      if (args.path !== "/graphql") throw spent();
      const query = String(args.body?.query ?? "");
      if (query.includes("pullRequests(headRefName")) {
        return { data: { data: { repository: {
          id: "R_repo",
          pullRequests: { nodes: nodes.map((kind) => (kind === "same" ? pr(41, "R_repo") : pr(40, "R_fork"))) },
        } } } };
      }
      if (query.includes("createPullRequest")) return { data: { data: { createPullRequest: { pullRequest: pr(77, "R_repo") } } } };
      if (query.includes("pullRequest(number:")) return { data: { data: { repository: { pullRequest: { id: "PR_node" } } } } };
      return { data: { data: {} } };
    });
    const { service } = buildService({ db, githubService: makeGithubService({ apiRequest }) });

    const summary = await service.createFromLane({
      laneId: LANE_ID,
      title: "My PR",
      body: "description",
      draft: false,
      allowDirtyWorktree: true,
    });

    expect(summary.githubPrNumber).toBe(expectNumber);
    const mutations = apiRequest.mock.calls.filter(([call]) => String(call.body?.query ?? "").includes("createPullRequest"));
    expect(mutations).toHaveLength(expectMutation ? 1 : 0);
  });

  it("blocks PR creation when the remote branch has newer commits", async () => {
    const ghService = makeGithubService({
      apiRequest: vi.fn().mockRejectedValue(new Error("should not create")),
    });
    mockGit.runGit
      .mockResolvedValueOnce({ exitCode: 0, stdout: "my-feature\n", stderr: "" })
      .mockResolvedValueOnce({ exitCode: 0, stdout: "refs/remotes/origin/my-feature\n", stderr: "" })
      .mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "" })
      .mockResolvedValueOnce({ exitCode: 0, stdout: "1\t0\n", stderr: "" });

    const { service } = buildService({ githubService: ghService });

    await expect(
      service.createFromLane({
        laneId: LANE_ID,
        title: "My PR",
        body: "",
        draft: false,
        allowDirtyWorktree: true,
      }),
    ).rejects.toThrow('The remote branch "my-feature" has 1 newer commit');

    expect(ghService.apiRequest).not.toHaveBeenCalled();
    expect(mockGit.runGit).toHaveBeenNthCalledWith(
      3,
      ["fetch", "--prune", "origin", "+refs/heads/my-feature:refs/remotes/origin/my-feature"],
      expect.objectContaining({ cwd: "/tmp/lane-wt" }),
    );
    expect(mockGit.runGit).not.toHaveBeenCalledWith(["push"], expect.anything());
    expect(mockGit.runGitOrThrow).not.toHaveBeenCalledWith(["push", "--force-with-lease"], expect.anything());
  });

  it("blocks PR creation when remote status cannot be parsed", async () => {
    const ghService = makeGithubService({
      apiRequest: vi.fn().mockRejectedValue(new Error("should not create")),
    });
    mockGit.runGit
      .mockResolvedValueOnce({ exitCode: 0, stdout: "my-feature\n", stderr: "" })
      .mockResolvedValueOnce({ exitCode: 0, stdout: "refs/remotes/origin/my-feature\n", stderr: "" })
      .mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "" })
      .mockResolvedValueOnce({ exitCode: 0, stdout: "not-a-count\n", stderr: "" });

    const { service } = buildService({ githubService: ghService });

    await expect(
      service.createFromLane({
        laneId: LANE_ID,
        title: "My PR",
        body: "",
        draft: false,
        allowDirtyWorktree: true,
      }),
    ).rejects.toThrow("Could not read the remote status");

    expect(ghService.apiRequest).not.toHaveBeenCalled();
    expect(mockGit.runGit).not.toHaveBeenCalledWith(["push"], expect.anything());
  });

  it("does not force-push when a create-PR push is rejected", async () => {
    const ghService = makeGithubService({
      apiRequest: vi.fn().mockRejectedValue(new Error("should not create")),
    });
    mockGit.runGit
      .mockResolvedValueOnce({ exitCode: 0, stdout: "my-feature\n", stderr: "" })
      .mockResolvedValueOnce({ exitCode: 0, stdout: "refs/remotes/origin/my-feature\n", stderr: "" })
      .mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "" })
      .mockResolvedValueOnce({ exitCode: 0, stdout: "0\t1\n", stderr: "" })
      .mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "! [rejected] my-feature -> my-feature (non-fast-forward)" });

    const { service } = buildService({ githubService: ghService });

    await expect(
      service.createFromLane({
        laneId: LANE_ID,
        title: "My PR",
        body: "",
        draft: false,
        allowDirtyWorktree: true,
      }),
    ).rejects.toThrow("DAEX did not force-push");

    expect(ghService.apiRequest).not.toHaveBeenCalled();
    expect(mockGit.runGitOrThrow).not.toHaveBeenCalledWith(["push", "--force-with-lease"], expect.anything());
  });

  it.each([
    { worktree: "on no branch", checkedOutBranch: undefined },
    { worktree: "detached", checkedOutBranch: "HEAD" },
  ])("throws before pushing or GitHub work when the lane has no branch and its worktree is $worktree", async ({ checkedOutBranch }) => {
    const ghService = makeGithubService({
      apiRequest: vi.fn().mockRejectedValue(new Error("should not create")),
      getRepoOrThrow: vi.fn(async () => REPO),
    });
    const laneService = makeLaneService([
      makeFakeLane({
        branchRef: "",
      }),
    ]);
    const { service } = buildService({ githubService: ghService, laneService, checkedOutBranch });

    await expect(
      service.createFromLane({
        laneId: LANE_ID,
        title: "My PR",
        body: "",
        draft: false,
        allowDirtyWorktree: true,
      }),
    ).rejects.toThrow('Lane "my-feature" has no branch checked out');

    expect(mockGit.runGit.mock.calls.some(([args]) => Array.isArray(args) && args[0] === "push")).toBe(false);
    expect(laneService.updateBranchRef).not.toHaveBeenCalled();
    expect(ghService.getRepoOrThrow).not.toHaveBeenCalled();
    expect(ghService.apiRequest).not.toHaveBeenCalled();
  });

});

describe("prService.updateComment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects a comment that belongs to a different PR without PATCHing", async () => {
    const db = makeMockDb();
    installPullRequestRowStore(db, [makePrRow()]);
    const githubService = makeGithubService({
      apiRequest: vi.fn(async () => ({
        data: {
          id: 555,
          issue_url: "https://api.github.com/repos/test-owner/test-repo/issues/91",
        },
      })),
    });
    const { service } = buildService({ db, githubService });

    await expect(
      service.updateComment({ prId: "pr-row-1", commentId: "555", body: "Edited body" }),
    ).rejects.toThrow("Comment does not belong to the target PR.");
    expect(githubService.apiRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ method: "PATCH" }),
    );
  });

  it("edits a review-thread reply by the GraphQL node id the reply returned", async () => {
    const db = makeMockDb();
    installPullRequestRowStore(db, [makePrRow()]);
    const githubService = makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus({ userLogin: "octocat" })),
      apiRequest: vi.fn(async (request: { method?: string; path: string }) => {
        if (request.path === "/graphql") {
          return { data: { data: { node: { __typename: "PullRequestReviewComment", databaseId: 777 } } } };
        }
        return {
          data: {
            id: 777,
            pull_request_url: "https://api.github.com/repos/test-owner/test-repo/pulls/90",
            user: { login: "octocat" },
          },
        };
      }),
    });
    const { service } = buildService({ db, githubService });

    await service.updateComment({ prId: "pr-row-1", commentId: "PRRC_kwDOabc", body: "Edited body" });
    expect(githubService.apiRequest).toHaveBeenCalledWith(expect.objectContaining({
      method: "PATCH",
      path: "/repos/test-owner/test-repo/pulls/comments/777",
    }));
  });

  it("rejects a comment authored by another GitHub account", async () => {
    const db = makeMockDb();
    installPullRequestRowStore(db, [makePrRow()]);
    const githubService = makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus({ userLogin: "octocat" })),
      apiRequest: vi.fn(async (request: { method?: string }) => ({
        data: request.method === "GET"
          ? {
              id: 555,
              issue_url: "https://api.github.com/repos/test-owner/test-repo/issues/90",
              user: { login: "someone-else" },
            }
          : { id: 555 },
      })),
    });
    const { service } = buildService({ db, githubService });

    await expect(
      service.updateComment({ prId: "pr-row-1", commentId: "555", body: "Edited body" }),
    ).rejects.toThrow("only edit comments authored");
    expect(githubService.apiRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ method: "PATCH" }),
    );
  });

});

describe("prService auto-map by branch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const AUTO_BRANCH = "my-feature";

  // Same-repo open PR whose head branch matches makeFakeLane()'s branch.
  function makeAutoMapPull(overrides?: Partial<Record<string, unknown>>) {
    return makeGitHubPull({
      number: 777,
      title: "Auto-map candidate",
      html_url: "https://github.com/test-owner/test-repo/pull/777",
      head: {
        ref: AUTO_BRANCH,
        user: { login: REPO.owner },
        repo: { owner: { login: REPO.owner }, name: REPO.name },
      },
      ...overrides,
    });
  }

  // GitHub mock that serves the branch lookup (list) and the per-PR fetch +
  // body PATCH that linkToLane performs. `ignoreInserts` controls whether a row
  // already exists for the PR.
  function makeAutoMapGithub(pulls: any[]) {
    return makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus()),
      apiRequest: vi.fn(async (args: { method?: string; path: string }) => {
        const method = args.method ?? "GET";
        if (method === "GET" && /\/pulls\/\d+$/.test(args.path)) {
          const num = Number(args.path.split("/").pop());
          return { data: pulls.find((p) => Number(p.number) === num) ?? makeAutoMapPull() };
        }
        if (method === "GET" && args.path === `/repos/${REPO.owner}/${REPO.name}/pulls`) {
          return { data: pulls };
        }
        if (method === "PATCH") {
          return { data: {} };
        }
        return { data: {} };
      }),
    });
  }

  function autoMapService(service: ReturnType<typeof buildService>["service"]) {
    return service as typeof service & {
      tryAutoMapLaneByBranch: (laneId: string) => Promise<void>;
      setEventEmitter: (emit: (event: unknown) => void) => void;
    };
  }

  it("links on an exact single same-repo branch match, edges the lane's chat, and emits an auto-link event", async () => {
    const db = makeMockDb();
    installPullRequestRowStore(db, []);
    // A PR an agent opened with `gh pr create` from its chat names no chat. The
    // edge to the chat open in the lane is what lets the merge settle it.
    const pullRequestAll = db.all.getMockImplementation();
    db.all.mockImplementation((sql: string, params: unknown[] = []) => {
      if (String(sql).includes("from terminal_sessions")) return [{ id: "chat-lane" }];
      return pullRequestAll?.(sql, params) ?? [];
    });
    const pullRequestGet = db.get.getMockImplementation();
    db.get.mockImplementation((sql: string, params: unknown[] = []) => {
      if (String(sql).includes("from terminal_sessions")) return { id: params[0] };
      return pullRequestGet?.(sql, params) ?? null;
    });
    const githubService = makeAutoMapGithub([makeAutoMapPull()]);
    const laneService = makeLaneService([makeFakeLane()]);
    const { service } = buildService({ db, githubService, laneService });
    const events: any[] = [];
    autoMapService(service).setEventEmitter((e) => events.push(e));

    await autoMapService(service).tryAutoMapLaneByBranch(LANE_ID);

    expect(db.run).toHaveBeenCalledWith(
      expect.stringContaining("insert into pull_requests("),
      expect.arrayContaining([LANE_ID, REPO.owner, REPO.name, 777]),
    );
    const chatEdge = db.run.mock.calls.find(([sql]: [unknown]) =>
      String(sql).includes("insert into pull_request_chat_sessions"));
    expect(chatEdge?.[1]?.[3]).toBe(LANE_ID);
    expect(chatEdge?.[1]?.[4]).toBe("chat-lane");
    expect(events).toEqual([
      expect.objectContaining({
        type: "pr-auto-linked",
        prNumber: 777,
        laneId: LANE_ID,
        laneName: "my-feature",
      }),
    ]);
    // The toast's Undo path keys off prId; it must be the real linked row id,
    // never an empty string (otherwise Undo silently no-ops).
    expect(typeof events[0].prId).toBe("string");
    expect(events[0].prId.length).toBeGreaterThan(0);
  });

  it("skips a fork PR (different head repo)", async () => {
    const db = makeMockDb();
    installPullRequestRowStore(db, []);
    const forkPull = makeAutoMapPull({
      head: {
        ref: AUTO_BRANCH,
        user: { login: "fork-owner" },
        repo: { owner: { login: "fork-owner" }, name: "fork-repo" },
      },
    });
    const githubService = makeAutoMapGithub([forkPull]);
    const laneService = makeLaneService([makeFakeLane()]);
    const { service } = buildService({ db, githubService, laneService });

    await autoMapService(service).tryAutoMapLaneByBranch(LANE_ID);

    expect(db.run.mock.calls.some(([sql]: [unknown]) =>
      String(sql).includes("insert into pull_requests("))).toBe(false);
  });

  it("skips when two lanes match the head branch", async () => {
    const db = makeMockDb();
    installPullRequestRowStore(db, []);
    const githubService = makeAutoMapGithub([makeAutoMapPull()]);
    const laneService = makeLaneService([
      makeFakeLane(),
      makeFakeLane({ id: "lane-dup", name: "dup", branchRef: "refs/heads/my-feature" }),
    ]);
    const { service } = buildService({ db, githubService, laneService });

    await autoMapService(service).tryAutoMapLaneByBranch(LANE_ID);

    expect(db.run.mock.calls.some(([sql]: [unknown]) =>
      String(sql).includes("insert into pull_requests("))).toBe(false);
  });

  it("skips a lane already mapped to a PR", async () => {
    const db = makeMockDb();
    // Existing row on the same lane + branch => lane is already mapped.
    installPullRequestRowStore(db, [
      makePrRow({ id: "pr-existing", github_pr_number: 12, head_branch: AUTO_BRANCH }),
    ]);
    const githubService = makeAutoMapGithub([makeAutoMapPull()]);
    const laneService = makeLaneService([makeFakeLane()]);
    const { service } = buildService({ db, githubService, laneService });

    await autoMapService(service).tryAutoMapLaneByBranch(LANE_ID);

    expect(db.run.mock.calls.some(([sql]: [unknown]) =>
      String(sql).includes("insert into pull_requests("))).toBe(false);
  });

  it("skips a PR already mapped to any lane", async () => {
    const db = makeMockDb();
    // Existing row for PR #777 on a *different* lane => PR already mapped.
    installPullRequestRowStore(db, [
      makePrRow({ id: "pr-777", lane_id: "other-lane", github_pr_number: 777, head_branch: "other" }),
    ]);
    const githubService = makeAutoMapGithub([makeAutoMapPull()]);
    const laneService = makeLaneService([makeFakeLane()]);
    const { service } = buildService({ db, githubService, laneService });

    await autoMapService(service).tryAutoMapLaneByBranch(LANE_ID);

    expect(db.run.mock.calls.some(([sql]: [unknown]) =>
      String(sql).includes("insert into pull_requests("))).toBe(false);
  });

  it("skips a suppressed (previously-unmapped) pair", async () => {
    const db = makeMockDb();
    const rows: any[] = [];
    // Custom store: pull_requests empty; pr_auto_link_ignores has (777, LANE_ID).
    db.get.mockImplementation((sql: string, params: unknown[] = []) => {
      const text = String(sql);
      if (text.includes("from pull_requests")) {
        if (text.includes("lower(repo_owner)") && text.includes("github_pr_number")) {
          const [, owner, name, prNumber] = params;
          return rows.find((r) =>
            String(r.repo_owner).toLowerCase() === String(owner).toLowerCase()
            && String(r.repo_name).toLowerCase() === String(name).toLowerCase()
            && Number(r.github_pr_number) === Number(prNumber)) ?? null;
        }
        return null;
      }
      return null;
    });
    db.all.mockImplementation((sql: string) => {
      const text = String(sql);
      if (text.includes("from pr_auto_link_ignores")) {
        return [{
          project_id: "proj-1",
          repo_owner: REPO.owner,
          repo_name: REPO.name,
          github_pr_number: 777,
          lane_id: LANE_ID,
          head_branch: AUTO_BRANCH,
          created_at: "2026-01-01T00:00:00Z",
        }];
      }
      if (text.includes("from pull_requests")) return rows;
      return [];
    });
    db.run.mockImplementation((sql: string) => {
      if (String(sql).includes("insert into pull_requests(")) rows.push({});
      return undefined;
    });
    const githubService = makeAutoMapGithub([makeAutoMapPull()]);
    const laneService = makeLaneService([makeFakeLane()]);
    const { service } = buildService({ db, githubService, laneService });

    await autoMapService(service).tryAutoMapLaneByBranch(LANE_ID);

    expect(rows.length).toBe(0);
  });

  it("records suppression on local unmap so auto-map will not re-bind", async () => {
    const db = makeMockDb();
    installPullRequestRowStore(db, [
      makePrRow({ id: "pr-row-1", github_pr_number: 777, head_branch: AUTO_BRANCH }),
    ]);
    const { service } = buildService({ db });

    await service.delete({ prId: "pr-row-1", closeOnGitHub: false, archiveLane: false });

    expect(db.run).toHaveBeenCalledWith(
      expect.stringContaining("insert or replace into pr_auto_link_ignores("),
      expect.arrayContaining([REPO.owner, REPO.name, 777, LANE_ID, AUTO_BRANCH]),
    );
  });

  // A lane's worktree can move to a follow-up branch without the lane record
  // changing (that is what branch drift reports). A PR opened from that branch
  // is still the lane's work, and this is the only path that recovers a PR
  // merged between two polls — the open-PR snapshot never sees it.
});

describe("prService detached PR rows", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /**
   * A PR outlives its lane: deleting the lane detaches the row rather than deleting
   * it, so merged history keeps its ADE identity. These tests pin the three ways that
   * previously went wrong.
   */
  function detachedRow(overrides?: Record<string, unknown>) {
    return makePrRow({
      id: "pr-detached",
      github_pr_number: 90,
      detached_at: "2026-07-30T00:00:00Z",
      detached_lane_name: "auto-naming",
      detached_lane_color: "#4ADE80",
      detached_provenance: JSON.stringify({ chats: 3, artifacts: 2, checkpoints: 5 }),
      ...overrides,
    });
  }

  function githubServiceForPr90(row: { github_url: string; title: string }) {
    return makeGithubService({
      apiRequest: vi.fn(async (args: { method?: string; path: string }) => {
        if (args.path === "/repos/test-owner/test-repo/pulls/90") {
          return {
            data: makeGitHubPull({
              number: 90,
              html_url: row.github_url,
              title: row.title,
              state: "closed",
              merged: true,
              merged_at: "2026-07-29T00:00:00Z",
              head: { ref: "my-feature", sha: "head-sha" },
              base: { ref: "main", sha: "base-sha" },
            }),
          };
        }
        if (args.path.includes("/status")) return { data: { state: "success", statuses: [] } };
        if (args.path.includes("/check-runs")) return { data: { check_runs: [] } };
        if (args.path.includes("/reviews")) return { data: [] };
        if (args.path.includes("/compare/")) return { data: { behind_by: 0 } };
        return { data: {} };
      }),
    });
  }

  it("updates a detached row instead of re-inserting its primary key", async () => {
    // The lane-branch lookup is live-only, so it cannot see a detached row. Resolving
    // by identity first is what keeps this an UPDATE — otherwise every merged PR whose
    // lane was deleted would hit a duplicate-primary-key insert on open.
    const row = detachedRow();
    const db = makeMockDb();
    installPullRequestRowStore(db, [row]);
    const { service } = buildService({ db, githubService: githubServiceForPr90(row) });

    await service.getStatus("pr-detached");

    const sqlRun: string[] = db.run.mock.calls.map(([sql]: [unknown]) => String(sql));
    expect(sqlRun.some((sql: string) => sql.includes("update pull_requests"))).toBe(true);
    expect(sqlRun.some((sql: string) => sql.includes("insert into pull_requests"))).toBe(false);
  });

  it("preserves detached pull request history after lane deletion", async () => {
    // A background refresh must never resurrect history. The lane is gone, so nothing
    // can reclaim the row.
    const row = detachedRow();
    const db = makeMockDb();
    installPullRequestRowStore(db, [row]);
    const { service } = buildService({
      db,
      githubService: githubServiceForPr90(row),
      laneService: makeLaneService([]),
    });

    await service.getStatus("pr-detached");

    const clearedDetach = db.run.mock.calls.some(([sql]: [unknown]) =>
      String(sql).includes("set detached_at = null"),
    );
    expect(clearedDetach).toBe(false);
  });

  it("keeps a detached row detached when its lane moved to another branch", async () => {
    // switchBranch/rename detach while the lane lives on. Lane existence alone is not
    // enough to reclaim — the lane must still track this PR's head branch, or a poll
    // would reattach a PR to a lane that has moved on.
    const row = detachedRow();
    const db = makeMockDb();
    installPullRequestRowStore(db, [row]);
    db.get.mockImplementation((sql: string, params: unknown[] = []) => {
      const text = String(sql);
      if (text.includes("from lanes")) return { branch_ref: "refs/heads/some-other-branch" };
      if (!text.includes("from pull_requests")) return null;
      if (text.includes("where id = ?")) {
        return params[0] === row.id ? row : null;
      }
      return null;
    });
    const { service } = buildService({ db, githubService: githubServiceForPr90(row) });

    await service.getStatus("pr-detached");

    const clearedDetach = db.run.mock.calls.some(([sql]: [unknown]) =>
      String(sql).includes("set detached_at = null"),
    );
    expect(clearedDetach).toBe(false);
  });

});

describe("computeStatus merge-box GraphQL brake", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /**
   * A rate-limit rejection as the GitHub service actually throws it: the kind is
   * on the error as data (`GitHubRateLimitError` / `GithubCredentialAttemptError`
   * both carry it), never inferred from the message.
   */
  function rateLimitError(resetAtMs: number | null): Error {
    const error = new Error("API rate limit exceeded (rate limit exceeded; resets at ...)");
    Object.assign(error, {
      authFailure: { kind: "rate_limited", message: error.message, retryAt: null },
      rateLimitResetAtMs: resetAtMs,
    });
    return error;
  }

  /**
   * REST for a status compute: the pull, combined status, check-runs, reviews
   * and compare. All five go through `githubService.apiRequest`, which is where
   * If-None-Match / ETag lives — they are deliberately not stubbed away.
   */
  function restStatusResponse(args: { path: string }): unknown | null {
    if (args.path === "/repos/test-owner/test-repo/pulls/90") {
      return {
        data: makeGitHubPull({
          number: 90,
          mergeable: true,
          mergeable_state: "clean",
          head: { ref: "my-feature", sha: "head-sha" },
          base: { ref: "main", sha: "base-sha" },
        }),
      };
    }
    if (args.path === "/repos/test-owner/test-repo/commits/head-sha/status") {
      return { data: { state: "success", statuses: [] } };
    }
    if (args.path === "/repos/test-owner/test-repo/commits/head-sha/check-runs") {
      return { data: { check_runs: [] } };
    }
    if (args.path === "/repos/test-owner/test-repo/pulls/90/reviews") return { data: [] };
    if (args.path.includes("/compare/")) return { data: { behind_by: 0 } };
    if (args.path.includes("/rules/branches/")) return { data: [] };
    if (args.path.includes("/protection")) return { data: {} };
    return null;
  }

  /** The merge box's own requests; the review-visibility read has its own count. */
  function graphqlCalls(githubService: any): Array<{ query: string }> {
    return allGraphqlCalls(githubService).filter((call) => !call.query.includes("AdePullRequestVisibility"));
  }

  function allGraphqlCalls(githubService: any): Array<{ query: string }> {
    return githubService.apiRequest.mock.calls
      .filter(([args]: [{ method?: string; path: string }]) =>
        args.method === "POST" && args.path === "/graphql")
      .map(([args]: [{ body?: { query?: string } }]) => ({ query: String(args.body?.query ?? "") }));
  }

  it("makes no GraphQL attempt at all until the reset GitHub named, and warns once", async () => {
    // The 2026-08-21 runaway: `getStatus` sits on the detail pane's 2.5s
    // mergeability re-poll, so a rate-limited GraphQL read was retried ~47x/min
    // for a single PR across two hours. The brake has to make the *request
    // count* zero — GitHub asks integrations to stop while limited — not merely
    // stretch the cadence.
    const row = makePrRow({ id: "pr-brake", github_pr_number: 90 });
    const db = makeMockDb();
    installPullRequestRowStore(db, [row]);
    const resetAtMs = Date.now() + 42 * 60_000;
    const githubService = makeGithubService({
      apiRequest: vi.fn(async (args: { method?: string; path: string }) => {
        if (args.method === "POST" && args.path === "/graphql") throw rateLimitError(resetAtMs);
        return restStatusResponse(args) ?? { data: {} };
      }),
    });
    const { service, logger } = buildService({ db, githubService });

    for (let i = 0; i < 25; i += 1) {
      await service.getStatus("pr-brake");
    }

    // One attempt total: the first arms the cooldown, the other 24 never reach
    // GitHub. Without the brake this is 25 attempts (50 with the old fallback).
    // The merge box and the visibility read share the brake, so the first
    // poll's concurrent reads are the only ones that ever reach GitHub.
    expect(allGraphqlCalls(githubService).length).toBeLessThanOrEqual(2);
    const warnEvents: string[] = logger.warn.mock.calls.map(([event]: [string]) => event);
    expect(warnEvents.filter((event) => event === "prs.computeStatus.graphql_rate_limited"))
      .toHaveLength(1);
    expect(warnEvents.filter((event) => event === "prs.computeStatus.graphql_rate_limit_cooldown"))
      .toHaveLength(1);
    // The runaway's two log lines are gone entirely, not merely thinned.
    expect(warnEvents).not.toContain("prs.computeStatus.stack_graphql_fallback");
    expect(warnEvents).not.toContain("prs.computeStatus.graphql_failed");
  });

  it("never spends the stack fallback on a rate limit", async () => {
    // The fallback re-asks the same endpoint without one field. That can only
    // fix schema drift, so on a rate limit it doubled the spend for nothing.
    const row = makePrRow({ id: "pr-brake-fallback", github_pr_number: 90 });
    const db = makeMockDb();
    installPullRequestRowStore(db, [row]);
    const githubService = makeGithubService({
      apiRequest: vi.fn(async (args: { method?: string; path: string }) => {
        if (args.method === "POST" && args.path === "/graphql") throw rateLimitError(null);
        return restStatusResponse(args) ?? { data: {} };
      }),
    });
    const { service } = buildService({ db, githubService });

    await service.getStatus("pr-brake-fallback");

    expect(graphqlCalls(githubService)).toHaveLength(1);
  });

});

describe("reconcile sweep delta pagination", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function pullsCalls(githubService: any): Array<Record<string, unknown>> {
    return githubService.apiRequest.mock.calls
      .filter(([args]: [{ path?: string }]) => args.path === `/repos/${REPO.owner}/${REPO.name}/pulls`)
      .map(([args]: [{ query?: Record<string, unknown> }]) => args.query ?? {});
  }

  /**
   * Two full pages plus an empty third, every row already older than any delta
   * boundary a second sweep could derive. A full walk therefore costs three
   * requests and a delta walk costs one.
   */
  function makeSweptPulls(page: number, count: number, updatedAt: string) {
    return Array.from({ length: count }, (_value, index) => makeGitHubPull({
      number: (page - 1) * 100 + index + 1,
      title: `Swept PR ${(page - 1) * 100 + index + 1}`,
      head: { ref: `feature/swept-${(page - 1) * 100 + index + 1}` },
      updated_at: updatedAt,
    }));
  }

  function makePagedGithubService(updatedAt: string) {
    return makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus()),
      apiRequest: vi.fn(async (args: { query?: { page?: number } }) => {
        const page = Number(args.query?.page ?? 1);
        if (page > 2) return { data: [] };
        return { data: makeSweptPulls(page, 100, updatedAt) };
      }),
    });
  }

  /**
   * Two pages ending in a SHORT one, so the walk completes inside either page
   * budget — the open sweep's 10 and the closed sweep's 2. Tests that need a
   * cursor to exist afterwards have to use this rather than
   * `makePagedGithubService`, whose second full page exhausts the closed
   * budget and therefore (correctly) records no cursor at all.
   */
  function makeCompletingGithubService(updatedAt: string) {
    return makeGithubService({
      getStatus: vi.fn(async () => makeGithubStatus()),
      apiRequest: vi.fn(async (args: { query?: { page?: number } }) => {
        const page = Number(args.query?.page ?? 1);
        if (page > 2) return { data: [] };
        return { data: makeSweptPulls(page, page === 1 ? 100 : 40, updatedAt) };
      }),
    });
  }

  it("walks every page on the first sweep, then stops at the boundary on the next", async () => {
    const githubService = makePagedGithubService(new Date(Date.now() - 60 * 60_000).toISOString());
    const { service } = buildService({ githubService, laneService: makeLaneService([]) });

    await service.getGithubSnapshot({ force: true, automaticRefresh: true });
    const firstSweep = pullsCalls(githubService);
    await service.getGithubSnapshot({ force: true, automaticRefresh: true });
    const secondSweep = pullsCalls(githubService).slice(firstSweep.length);

    // No cursor yet, so the safety-net full walk: two full pages then the empty
    // third that ends it.
    expect(firstSweep.map((query) => query.page)).toEqual([1, 2, 3]);
    // Cursor in hand, page 1 already contains rows older than the boundary, so
    // pages 2 and 3 are never asked for.
    expect(secondSweep.map((query) => query.page)).toEqual([1]);
  });

  it("keeps walking while every listed PR is newer than the boundary", async () => {
    // The delta is an early exit, not a page cap: a repo where everything moved
    // since the last sweep still gets the whole list.
    const githubService = makePagedGithubService(new Date(Date.now() + 60_000).toISOString());
    const { service } = buildService({ githubService, laneService: makeLaneService([]) });

    await service.getGithubSnapshot({ force: true, automaticRefresh: true });
    const firstSweep = pullsCalls(githubService);
    await service.getGithubSnapshot({ force: true, automaticRefresh: true });

    expect(pullsCalls(githubService).slice(firstSweep.length).map((query) => query.page))
      .toEqual([1, 2, 3]);
  });

  it("keeps the open and closed sweep cursors apart", async () => {
    // The open sweep never lists a closed PR, so letting it advance the closed
    // cursor would hide every PR that closed between closed sweeps. The open
    // walk here completes, so it really does record a cursor — the closed sweep
    // that follows must still walk both its pages.
    const githubService = makeCompletingGithubService(new Date(Date.now() - 60 * 60_000).toISOString());
    const { service } = buildService({ githubService, laneService: makeLaneService([]) });

    await service.getGithubSnapshot({ force: true, automaticRefresh: true });
    const openSweep = pullsCalls(githubService);
    await service.getGithubSnapshot({
      force: true,
      automaticRefresh: true,
      includeExternalClosed: true,
    });

    const closedSweep = pullsCalls(githubService).slice(openSweep.length);
    expect(closedSweep.every((query) => query.state === "all")).toBe(true);
    expect(closedSweep.map((query) => query.page)).toEqual([1, 2]);
  });

  it("records no cursor when the page budget cut the walk short", async () => {
    // The cursor claims "everything updated since this instant has been
    // fetched". A walk that stopped with full pages still waiting never
    // established that, and recording it anyway is self-sealing: the next sweep
    // would take it as a boundary, stop on page 1 as soon as the repo went
    // quiet, and never revisit the rows this walk missed. The closed sweep is
    // the reachable case — its budget is two pages, so any repo with more than
    // 200 PRs in `state:all` exhausts it on the very first sweep.
    const githubService = makePagedGithubService(new Date(Date.now() - 60 * 60_000).toISOString());
    const { service } = buildService({ githubService, laneService: makeLaneService([]) });

    await service.getGithubSnapshot({
      force: true,
      automaticRefresh: true,
      includeExternalClosed: true,
    });
    const firstSweep = pullsCalls(githubService);
    await service.getGithubSnapshot({
      force: true,
      automaticRefresh: true,
      includeExternalClosed: true,
    });

    // Both pages full, budget spent: incomplete.
    expect(firstSweep.map((query) => query.page)).toEqual([1, 2]);
    // No cursor was recorded, so this one runs full again rather than stopping
    // on page 1 against a boundary the first walk never earned.
    expect(pullsCalls(githubService).slice(firstSweep.length).map((query) => query.page))
      .toEqual([1, 2]);
  });

});

/**
 * The destructive paths a PR with no local row can now reach.
 *
 * Removing the lane-mapping gate meant `land` and `cleanupBranch` started
 * accepting a synthetic `gh:owner/repo#n` id. That id can name ANY repository
 * and any head, while the local half of a cleanup still runs `git` inside this
 * project and against its `origin` — keyed only on a branch NAME. These pin the
 * two guards that stand between that and deleting the wrong branch, plus the
 * opt-in that was silently dropped for exactly these PRs.
 */
describe("prService.setChatWatch on a PR whose lane is on another machine", () => {
  it("watches it by its gh: id, refuses another repository, and hands the watch to the row once the PR gets a lane here", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-pr-gh-watch-"));
    const db = await openFreshKvDb(path.join(tmpDir, "ade.db"), makeLogger() as never);
    try {
      const now = "2026-12-06T00:00:00Z";
      db.run(
        "insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values (?, ?, ?, 'main', ?, ?)",
        ["proj-1", tmpDir, "widgets", now, now],
      );
      db.run(
        "insert into lanes(id, project_id, name, base_ref, branch_ref, worktree_path, status, created_at) values ('lane-1', 'proj-1', 'lane-1', 'main', 'feat/77', ?, 'active', ?)",
        [path.join(tmpDir, "lane-1"), now],
      );
      db.run(
        "insert into terminal_sessions(id, lane_id, title, started_at, transcript_path, status, tool_type) values ('chat-1', 'lane-1', 'watcher', ?, '', 'running', 'claude-chat')",
        [now],
      );
      const githubService = makeGithubService({
        apiRequest: vi.fn(async (args: { method: string; path: string }) => {
          if (args.method === "GET" && args.path === `/repos/${REPO.owner}/${REPO.name}/pulls/77`) {
            return { data: makeGitHubPull({ number: 77, state: "open", head: { ref: "feat/77", sha: "head-77", repo: { owner: { login: REPO.owner }, name: REPO.name } } }) };
          }
          if (args.method === "POST" && args.path.endsWith("/issues/77/comments")) {
            return { data: { id: 5501, body: "On it.", user: { login: "daex" }, created_at: "2026-12-06T00:01:00Z" } };
          }
          return { data: {} };
        }),
      });
      const { service } = buildService({ db: db as never, githubService, laneService: makeLaneService([]) });
      const ghId = `gh:${REPO.owner}/${REPO.name}#77`;

      const armed = await service.setChatWatch({ prId: "77", sessionId: "chat-1", mode: "watch" });
      expect(armed).toMatchObject({ prId: ghId, githubPrNumber: 77, status: "active" });
      await expect(service.setChatWatch({ prId: "https://github.com/someone-else/other-repo/pull/77", sessionId: "chat-1", mode: "watch" }))
        .rejects.toThrow(/not on this project's repository/);
      // DAEX's own comment on it never wakes the watch.
      await service.addComment({ prId: ghId, body: "On it." });
      expect(service.chatWatchStore.adeCommentIds(ghId).has("5501")).toBe(true);

      // What the gh: watch already told the chat.
      const told = service.chatWatchStore.getForPair(ghId, "chat-1")!;
      db.run(
        "update pull_request_chat_watches set state_json = ?, started_at = ?, last_told_at = ?, last_told_summary = ? where id = ?",
        [JSON.stringify({ ...told.state, remarksThrough: "2026-12-06T00:02:00Z", passed: true, failedChecks: ["lint"] }), "2026-12-06T00:00:30.000Z", "2026-12-06T00:02:00.000Z", "checks passed", told.id],
      );

      // The PR gets a lane here: re-arming by number moves the watch to the row, never a second one.
      db.run(
        "insert into pull_requests(id, project_id, lane_id, repo_owner, repo_name, github_pr_number, github_url, state, base_branch, head_branch, created_at, updated_at) values ('pr-77', 'proj-1', 'lane-1', ?, ?, 77, ?, 'open', 'main', 'feat/77', ?, ?)",
        [REPO.owner, REPO.name, `https://github.com/${REPO.owner}/${REPO.name}/pull/77`, now, now],
      );
      const moved = await service.setChatWatch({ prId: "77", sessionId: "chat-1", mode: "watch" });
      expect(moved).toMatchObject({ prId: "pr-77", status: "active" });
      expect((await service.getChatWatches({ sessionId: "chat-1" })).map((watch) => watch.prId)).toEqual(["pr-77"]);
      // DAEX's comment from before the move is still its own under the row.
      expect(service.chatWatchStore.adeCommentIds("pr-77").has("5501")).toBe(true);
      // ...and the row watch starts from what the gh: watch had told, so nothing is news twice.
      expect(service.chatWatchStore.getForPair("pr-77", "chat-1")).toMatchObject({
        startedAt: "2026-12-06T00:00:30.000Z",
        lastToldAt: "2026-12-06T00:02:00.000Z",
        lastToldSummary: "checks passed",
        state: { passed: true, failedChecks: ["lint"] },
      });

      // Repeated ticks after the move must not spend a turn on an empty
      // review from our reply or a timestamp-only edit to a bot summary.
      const pr = { ...service.listAll().find(row => row.id === "pr-77")!, headSha: "head-77", checksStatus: "pending" as const };
      const posted = "2026-12-06T00:03:00Z";
      const comment = {
        id: "issue:bot", author: "coderabbitai", authorIsBot: true, authorAvatarUrl: null,
        source: "issue" as const, body: "Review in progress", createdAt: posted, updatedAt: posted,
        path: null, line: null, url: null,
      };
      const inline = { ...comment, id: "review:bot", source: "review" as const, body: "Inline finding" };
      const delayed = Promise.withResolvers<typeof pr[]>();
      const refreshing = Promise.withResolvers<void>();
      let first = true;
      service.chatWatchStore.recordAdeComment("pr-77", `reply-review:${posted}:daex`);
      const messageSession = vi.fn(async () => {});
      const watchLogger = makeLogger();
      const onPresence = vi.fn();
      const watcher = createPrWatchService({
        onPresence,
        logger: watchLogger,
        sessionService: { get: () => ({ toolType: "claude-chat" }) },
        prService: {
          chatWatchStore: service.chatWatchStore, listAll: () => [pr],
          refresh: async () => {
            if (!first) return [pr];
            first = false;
            refreshing.resolve();
            return delayed.promise;
          },
          getHeadChecks: async () => ({ headSha: null, checks: [], complete: true, source: "rest", mergeConflicts: null }), readComments: async () => ({ comments: [comment, inline], complete: true }),
          getReviewThreadStates: async () => [],
          getReviews: async () => [{ reviewer: "daex", reviewerAvatarUrl: null, state: "commented", body: null, submittedAt: posted }],
        },
        messageSession, emitPrEvent: () => {},
      });
      try {
        // Both batches captured the upgraded watch. The slower refresh must
        // see the faster batch's committed cursor when it enters the worker.
        const stale = service.chatWatchStore.getForPair("pr-77", "chat-1")!;
        const slow = watcher.evaluate();
        await refreshing.promise;
        expect(onPresence).toHaveBeenCalledWith(true);
        await watcher.evaluate({ force: true });
        delayed.resolve([{ ...pr, headSha: "stale-head", mergeConflicts: true }]);
        await slow;
        expect(service.chatWatchStore.commitPass({
          watchId: stale.id, expectedStartedAt: stale.startedAt, expectedPassSeq: 0, state: stale.state,
        })).toBe(false);
        expect(watchLogger.warn).not.toHaveBeenCalled();
        expect(service.chatWatchStore.getForPair("pr-77", "chat-1")).toMatchObject({
          stoppedAt: null, state: { headSha: "head-77", remarkIds: ["issue:bot", "review:bot"] },
        });
        expect(messageSession).toHaveBeenCalledTimes(1);
        comment.updatedAt = new Date(Date.parse(posted) + 1000).toISOString();
        await watcher.evaluate({ force: true });
        expect(messageSession).toHaveBeenCalledTimes(1);
        comment.body = "New issue with the cache";
        comment.updatedAt = new Date(Date.parse(posted) + 2000).toISOString();
        await watcher.evaluate({ force: true });
        expect(messageSession).toHaveBeenCalledTimes(2);
        pr.headSha = "next-head";
        inline.updatedAt = new Date(Date.parse(posted) + 3000).toISOString();
        await watcher.evaluate({ force: true });
        expect(messageSession).toHaveBeenCalledTimes(2);
        inline.body = "Updated finding";
        inline.updatedAt = new Date(Date.parse(posted) + 4000).toISOString();
        await watcher.evaluate({ force: true });
        expect(messageSession).toHaveBeenCalledTimes(3);
      } finally {
        watcher.dispose();
        expect(onPresence).toHaveBeenLastCalledWith(false);
      }

      // The gh: id the first answer returned still stops it.
      const stopped = await service.setChatWatch({ prId: ghId, sessionId: "chat-1", mode: null });
      expect(stopped).toMatchObject({ prId: "pr-77", status: "stopped" });
      expect(await service.getChatWatches({ sessionId: "chat-1" })).toEqual([]);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("PR Watch news that waited for a busy chat", () => {
  it.each(["watch", "ship"] as const)("%s: tells only what is still true when the turn ends", async (mode) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-pr-held-news-"));
    const db = await openFreshKvDb(path.join(tmpDir, "ade.db"), makeLogger() as never);
    try {
      db.run(
        "insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values ('proj-1', ?, 'widgets', 'main', '2026-12-20T00:00:00Z', '2026-12-20T00:00:00Z')",
        [tmpDir],
      );
      const store = createPrChatWatchStore({ db, projectId: "proj-1", logger: makeLogger() as never });
      let now = Date.parse(store.arm({ prId: "pr-9", sessionId: "chat-1", mode, armedBy: "agent", headSha: "head-1" }).startedAt);

      const pr: Record<string, unknown> = {
        id: "pr-9", githubPrNumber: 9, githubUrl: "https://github.com/acme/widgets/pull/9", title: "Widgets", laneId: "lane-1",
        repoOwner: "acme", repoName: "widgets", state: "open", baseBranch: "main", headBranch: "feat", headSha: "head-1", checksStatus: "failing", mergeConflicts: true,
      };
      const check = (name: string, conclusion: string) => ({ name, status: "completed", conclusion, detailsUrl: null, startedAt: null, completedAt: null, appSlug: "github-actions" });
      let checks = [check("unit", "failure"), check("lint", "failure")];
      const inline = (id: string, author: string, authorIsBot: boolean) => ({
        id: `review:${id}`, author, authorIsBot, authorAvatarUrl: null, source: "review", body: `Finding ${id}`,
        createdAt: new Date(now + 1000).toISOString(), updatedAt: new Date(now + 1000).toISOString(), path: "a.ts", line: 1, url: null,
      });
      let comments = [
        inline("open", "coderabbitai", true), inline("resolved", "coderabbitai", true), inline("moved", "coderabbitai", true),
        inline("handled", "coderabbitai", true), inline("deleted", "coderabbitai", true), inline("person-moved", "teammate", false),
      ];
      let threads: Array<{ isResolved: boolean; isOutdated: boolean; commentNodeIds: string[] }> = [];
      let checksHead = "head-1";
      let githubDown = false;
      let commentsDown = false;
      let busy = true;
      // Each wake's rows, as the chat's card shows them.
      const told: string[][] = [];
      const watcher = createPrWatchService({
        logger: makeLogger() as never,
        sessionService: { get: () => ({ toolType: "claude-chat" }) },
        getChatLiveness: async () => ({ status: busy ? "active" : "idle" }),
        prService: {
          chatWatchStore: store,
          listAll: () => [{ ...pr }] as never,
          refresh: async () => [{ ...pr }] as never,
          getHeadChecks: async () => {
            if (githubDown) throw new Error("GitHub is down");
            return { headSha: checksHead, checks: checks as never, complete: true, source: "rest", mergeConflicts: null };
          },
          readComments: async () => {
            if (githubDown || commentsDown) throw new Error("GitHub is down");
            return { comments: comments as never, complete: true };
          },
          getReviews: async () => [],
          getReviewThreadStates: async () => threads,
          getMergeQueueRemoval: async () => {
            if (githubDown) throw new Error("GitHub is down");
            return { id: "q1", createdAt: new Date(now).toISOString(), reason: "manual" };
          },
        },
        messageSession: async (args) => {
          const { card } = args.metadata!.prWatchWake as { card: { rows: Array<{ text: string; detail?: string | null }> } };
          told.push(card.rows.map((row) => row.detail ?? row.text).sort());
        },
        emitPrEvent: () => {},
        now: () => now,
      });
      const pass = async () => { now += 60_000; await watcher.evaluate({ force: true }); };
      try {
        await pass();
        expect(told).toEqual([]);

        // The agent's own turn fixes most of it before it ends.
        Object.assign(pr, { mergeConflicts: false });
        checks = [check("unit", "success"), check("lint", "failure")];
        comments = comments.filter((comment) => comment.id !== "review:deleted").map((comment) => comment.id === "review:handled"
          ? { ...comment, body: `${comment.body}\n\n✅ Addressed in commit abc1234`, updatedAt: new Date(now + 1000).toISOString() }
          : comment);
        threads = [
          { isResolved: true, isOutdated: false, commentNodeIds: ["resolved"] },
          { isResolved: false, isOutdated: true, commentNodeIds: ["moved"] },
          { isResolved: false, isOutdated: true, commentNodeIds: ["person-moved"] },
        ];
        busy = false;
        githubDown = true;
        await pass();
        // What GitHub can't confirm waits, and a resting Cloud computer stays awake for it.
        expect(told).toEqual([]);
        expect(watcher.nextDeadlineAt()).toBe(now + 60_000);
        githubDown = false;
        await pass();
        expect(told).toEqual([["Finding open", "Finding person-moved", "lint", "someone removed it by hand"]]);
        expect(watcher.nextDeadlineAt()).toBeNull();
        await pass();
        expect(told).toHaveLength(1);

        // Fixed is not forgotten: the same check failing again is news.
        checks = [check("unit", "failure"), check("lint", "failure")];
        await pass();
        expect(told.slice(1)).toEqual([["unit"]]);

        // A push the PR row shows only after its checks do, with an outage between:
        // its failures are told once, and the old commit's "passing" never.
        Object.assign(pr, { checksStatus: "passing" });
        checksHead = "head-2";
        await pass();
        githubDown = true;
        await pass();
        githubDown = false;
        now += 15 * 60_000;
        await pass();
        Object.assign(pr, { headSha: "head-2", checksStatus: "failing" });
        await pass();
        expect(told.slice(2)).toEqual([["lint", "unit"]]);

        // Green, with a comment GitHub won't hand over yet: Ship must not say only "passed".
        checks = [check("unit", "success"), check("lint", "success")];
        pr.checksStatus = "passing";
        comments = [...comments, inline("late", "coderabbitai", true)];
        commentsDown = true;
        await pass();
        expect(told.slice(3)).toEqual(mode === "watch" ? [["All required checks passed"]] : []);
        commentsDown = false;
        await pass();
        expect(told.slice(3).flat().sort()).toEqual(["All required checks passed", "Finding late"]);
      } finally {
        watcher.dispose();
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("prService destructive paths on a PR with no local row", () => {
  const SYNTHETIC = `gh:${REPO.owner}/${REPO.name}#404`;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  function githubWithPull(pull: Record<string, unknown>, extra?: Record<string, unknown>) {
    return makeGithubService({
      apiRequest: vi.fn(async (args: { method: string; path: string }) => {
        if (args.method === "GET" && args.path.endsWith("/pulls/404")) return { data: pull };
        if (args.method === "DELETE") return { data: {} };
        if (args.method === "PUT") return { data: { merged: true, sha: "merge-sha" } };
        return { data: {} };
      }),
      ...extra,
    });
  }

  it("reads unlinked project PRs without writing snapshots and removes only named labels", async () => {
    const db = makeMockDb();
    installPullRequestRowStore(db);
    const apiRequest = vi.fn(async ({ method, path }: { method: string; path: string }) => {
      if (method === "DELETE" && path.endsWith("/gone")) throw Object.assign(new Error("gone"), { status: 404 });
      if (method === "GET" && path.endsWith("/pulls/404")) return { data: makeGitHubPull({ number: 404, body: "Unlinked" }) };
      return { data: [] };
    });
    const { service } = buildService({ db, githubService: makeGithubService({ apiRequest }) });
    const url = `https://github.com/${REPO.owner}/${REPO.name}/pull/404`;
    const foreign = "https://github.com/elsewhere/other/pull/404";
    await expect(service.getDetail(foreign)).rejects.toThrow(/repository/i);
    await expect(service.getComments("gh:elsewhere/other#404")).rejects.toThrow(/repository/i);
    await expect(service.removeLabels({ prId: url, labels: ["bug", "."] })).rejects.toThrow(/dot path/);
    await expect(service.removeLabels({ prId: foreign, labels: ["bug"] })).rejects.toThrow(/repository/i);
    expect(apiRequest).not.toHaveBeenCalled();
    for (const id of ["404", "#404", SYNTHETIC, url]) {
      await expect(service.getDetail(id)).resolves.toMatchObject({ prId: SYNTHETIC, body: "Unlinked" });
    }
    expect(db.run.mock.calls.some(([sql]: [string]) => sql.includes("pull_request_snapshots"))).toBe(false);
    await service.removeLabels({ prId: url, labels: [" gone ", "a/b", "a/b"] });
    expect(apiRequest.mock.calls.filter(([call]) => call.method !== "GET" && call.path !== "/graphql")
      .map(([call]) => [call.method, call.path])).toEqual([
      ["DELETE", "/repos/test-owner/test-repo/issues/404/labels/gone"],
      ["DELETE", "/repos/test-owner/test-repo/issues/404/labels/a%2Fb"],
    ]);
  });

  it("keeps managed text exactly once when both body read and write need GraphQL", async () => {
    const link = "<!-- ade:link v=1 -->\r\n[DAEX](ade://example)\r\n<!-- /ade:link -->";
    const bot = "<!-- greptile_comment -->review<!-- /greptile_comment -->";
    const replacement = `New\n\n${bot}`;
    const updates: string[] = [];
    const apiRequest = vi.fn(async (args: any) => {
      if (args.path !== "/graphql") throw new GitHubRateLimitError("API rate limit exceeded for user ID 1.", null);
      if (args.body.query.includes("updatePullRequest")) updates.push(args.body.variables.body);
      return { data: { data: { repository: { pullRequest: { id: "PR_node", body: `Old\n${link}\n${bot}` } } } } };
    });
    const { service } = buildService({ githubService: makeGithubService({ apiRequest }) });
    await service.updateBody({ prId: SYNTHETIC, body: replacement, preserveManagedBlocks: true });
    await service.updateBody({ prId: SYNTHETIC, body: replacement });
    expect(updates).toEqual([`${replacement}\n\n${link}`, replacement]);
  });

  it("binds unlinked number writes to the project and rejects foreign coordinates before mutation", async () => {
    const db = makeMockDb();
    installPullRequestRowStore(db);
    const githubService = githubWithPull(makeGitHubPull({ number: 404 }));
    const { service } = buildService({ db, githubService });

    await expect(service.closePr({ prId: "gh:elsewhere/other#404" })).rejects.toThrow(/repository/i);
    expect(githubService.apiRequest).not.toHaveBeenCalled();
    await service.closePr({ prId: "404" });
    expect(githubService.apiRequest).toHaveBeenCalledWith(expect.objectContaining({
      method: "PATCH",
      path: `/repos/${REPO.owner}/${REPO.name}/pulls/404`,
      body: { state: "closed" },
    }));
  });

  it("refuses to clean up a fork PR's branch out of this repository", async () => {
    const db = makeMockDb();
    installPullRequestRowStore(db);
    const githubService = githubWithPull(makeGitHubPull({
      number: 404,
      state: "closed",
      merged_at: "2026-01-02T00:00:00Z",
      // Same branch NAME as something that may well exist here; different repo.
      head: { ref: "main-ish", repo: { owner: { login: "a-stranger" }, name: REPO.name } },
    }));
    const { service } = buildService({ db, githubService });

    await expect(service.cleanupBranch({ prId: SYNTHETIC, deleteRemoteBranch: true }))
      .rejects.toThrow(/fork/i);

    const gitCommands = mockGit.runGit.mock.calls.map((call) => (call[0] as unknown[])[0]);
    expect(gitCommands).not.toContain("branch");
    expect(gitCommands).not.toContain("push");
  });

  it("refuses to clean up a branch belonging to a different repository", async () => {
    const db = makeMockDb();
    installPullRequestRowStore(db);
    const githubService = githubWithPull(makeGitHubPull({ number: 404, state: "closed" }));
    const { service } = buildService({ db, githubService });

    await expect(service.cleanupBranch({
      prId: "gh:someone-else/other-repo#404",
      deleteRemoteBranch: true,
    })).rejects.toThrow(/this project's repository/i);

    const gitCommands = mockGit.runGit.mock.calls.map((call) => (call[0] as unknown[])[0]);
    expect(gitCommands).not.toContain("branch");
    expect(gitCommands).not.toContain("push");
    // It must not even read GitHub for a PR it is going to refuse.
    expect(githubService.apiRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("refreshes a pushed fork by exact head coordinates and never caches a propagating old head", async () => {
    const fork = { owner: "contributor", name: "fork" };
    const head = { ref: "topic", repo: { owner: { login: fork.owner }, name: fork.name }, sha: "old" };
    const githubService = githubWithPull(makeGitHubPull({ number: 404, head }));
    const { service } = buildService({ githubService });
    await expect(service.getDetail(SYNTHETIC)).resolves.toMatchObject({ headSha: "old", state: "open" });
    await expect(service.refreshAfterPush(REPO, "topic", "new")).resolves.toBeNull();
    await expect(service.refreshAfterPush(fork, "Topic", "new")).resolves.toBeNull();
    await expect(service.refreshAfterPush(fork, "topic", "new")).resolves.toContain("propagation pending");
    expect(githubService.apiRequest).toHaveBeenCalledTimes(2);
    await expect(service.getDetail(SYNTHETIC)).resolves.toMatchObject({ headSha: "old" });
    githubService.apiRequest.mockResolvedValueOnce({ data: makeGitHubPull({ number: 404, head: { ...head, sha: "new" } }) });
    await expect(service.getDetail(SYNTHETIC)).resolves.toMatchObject({ headSha: "new" });
  });

  it("keeps the branch, and says so, when the merge did not ask for a delete", async () => {
    const db = makeMockDb();
    installPullRequestRowStore(db);
    const githubService = githubWithPull(makeGitHubPull({
      number: 404,
      mergeable: true,
      mergeable_state: "clean",
      head: { ref: "feature/unmapped", repo: { owner: { login: REPO.owner }, name: REPO.name } },
    }));
    const { service } = buildService({ db, githubService });

    githubService.apiRequest.mockRejectedValueOnce(Object.assign(new Error("Bad gateway"), { status: 502 }));
    const result = await service.land({ prId: SYNTHETIC, method: "squash" });

    expect(result.success).toBe(true);
    expect(result.branchDeleted).toBe(false);
    expect(githubService.apiRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  // Data loss: a lane's row keeps the head branch's name but not its repository, and the base repository
  // can have its own branch of that name. An unreadable PR counts as one from a fork.
  it("never deletes this repository's branch for a lane's PR from a fork, and still deletes the lane's own, also after a repository rename", async () => {
    vi.mocked(fetchRemoteTrackingBranch).mockResolvedValue(false);
    const head = (owner: string, name = REPO.name) => ({ ref: "patch-1", sha: "head-1", repo: { owner: { login: owner }, name } });
    const mapped = (pull: Record<string, unknown> | null, state: string) => {
      const db = makeMockDb();
      installPullRequestRowStore(db, [makePrRow({ id: "pr-mapped", github_pr_number: 404, head_branch: "patch-1", state })]);
      const githubService = githubWithPull(pull as never);
      const { service } = buildService({ db, githubService });
      mockGit.runGit.mockClear();
      const deleted = () => ({
        onGitHub: githubService.apiRequest.mock.calls.flatMap(([call]: [{ method: string; path: string }]) => (call.method === "DELETE" ? [call.path] : [])),
        withGit: mockGit.runGit.mock.calls.map((call) => call[0] as string[]).filter((args) => args[0] === "branch" || args[0] === "push"),
      });
      return { service, deleted };
    };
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

  it("does not delete a fork PR's branch even when the merge asked for it", async () => {
    const db = makeMockDb();
    installPullRequestRowStore(db);
    const githubService = githubWithPull(makeGitHubPull({
      number: 404,
      mergeable: true,
      mergeable_state: "clean",
      head: { ref: "patch-1", repo: { owner: { login: "a-stranger" }, name: REPO.name } },
    }));
    const { service } = buildService({ db, githubService });

    const result = await service.land({
      prId: SYNTHETIC,
      method: "squash",
      deleteRemoteBranch: true,
    });

    expect(result.success).toBe(true);
    expect(result.branchDeleted).toBe(false);
    expect(githubService.apiRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ method: "DELETE" }),
    );
  });
});

// A merge names any PR, also a stranger's whose fork has a branch with the lane's name: linked, that PR would
// show in the chat and be saved to the account as the lane's work.
describe("a lane's PR from a fork", () => {
  it("is linked only by the command that created it, and a resting computer reads it with its chat and its head repository", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-pr-fork-link-"));
    const db = await openFreshKvDb(path.join(tmpDir, "ade.db"), makeLogger() as never);
    try {
      const now = "2026-12-24T00:00:00Z";
      db.run(
        "insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values (?, ?, ?, 'main', ?, ?)",
        ["proj-1", tmpDir, "widgets", now, now],
      );
      db.run(
        "insert into lanes(id, project_id, name, base_ref, branch_ref, worktree_path, status, created_at) values ('lane-1', 'proj-1', 'lane-1', 'main', 'fix-1', ?, 'active', ?)",
        [path.join(tmpDir, "lane-1"), now],
      );
      db.run(
        "insert into terminal_sessions(id, lane_id, title, started_at, transcript_path, status, tool_type) values ('chat-1', 'lane-1', 'fixer', ?, '', 'running', 'claude-chat')",
        [now],
      );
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
        db: db as never, githubService,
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

/**
 * A synthetic id is how the GitHub tab keys EVERY row it renders, mapped or
 * not. Resolution therefore has to look the coordinates up locally instead of
 * assuming "gh:" means "ADE holds no row" — otherwise a land issued from that
 * tab silently skips the bookkeeping the same PR gets by row id.
 */
/**
 * `parseSyntheticGithubPrId` is the whole authorization boundary for a `gh:` id:
 * every PR mutation resolves the repository it will call through it.
 */
describe("draft and auto-merge mutations", () => {
  const syntheticId = `gh:${REPO.owner}/${REPO.name}#77`;

  function graphqlService(handle: (query: string, variables: Record<string, unknown>) => unknown) {
    return makeGithubService({
      apiRequest: vi.fn(async (args: { path: string; body?: unknown }) => {
        if (args.path !== "/graphql") return { data: [] };
        const body = (args.body ?? {}) as { query?: string; variables?: Record<string, unknown> };
        const query = String(body.query ?? "");
        if (query.includes("pullRequest(number:$number){ id }")) {
          return { data: { data: { repository: { pullRequest: { id: "PR_node_77" } } } } };
        }
        return { data: handle(query, body.variables ?? {}) };
      }),
    });
  }

  function mutationCalls(githubService: ReturnType<typeof makeGithubService>) {
    return githubService.apiRequest.mock.calls
      .map(([args]: [{ body?: { query?: string; variables?: Record<string, unknown> }; capability?: string; repo?: unknown }]) => args)
      .filter((args: { body?: { query?: string } }) => /^\s*mutation\b/i.test(String(args.body?.query ?? "")));
  }

  it("arms auto-merge on the PR node with the chosen method, as a write on the owning repo", async () => {
    const githubService = graphqlService(() => ({ data: { enablePullRequestAutoMerge: { clientMutationId: null } } }));
    const { service } = buildService({ githubService });
    await service.setAutoMerge({ prId: syntheticId, enabled: true, method: "rebase" });
    const [call] = mutationCalls(githubService);
    expect(call?.body?.query).toContain("enablePullRequestAutoMerge");
    expect(call?.body?.variables).toEqual({ id: "PR_node_77", method: "REBASE" });
    expect(call).toEqual(expect.objectContaining({ capability: "write", repo: REPO }));
  });

});

describe("unlinkChatSession tombstones", () => {
  it("rolls back the edge delete when the dismissal write fails", () => {
    const db = makeMockDb();
    db.get.mockImplementation((sql: string) => {
      const text = String(sql);
      if (text.includes("from pull_requests")) return { id: "pr-1", lane_id: LANE_ID };
      if (text.includes("from terminal_sessions")) return { id: "chat-1", lane_id: LANE_ID };
      if (text.includes("from pull_request_chat_session_dismissals")) return null;
      return null;
    });
    db.run.mockImplementation((sql: string) => {
      const text = String(sql);
      if (text.includes("insert into pull_request_chat_session_dismissals")) {
        throw new Error("UNIQUE constraint failed");
      }
    });
    const { service, logger } = buildService({ db });
    expect(service.unlinkChatSession({ prId: "pr-1", sessionId: "chat-1" })).toEqual({ ok: false });
    expect(db.run).toHaveBeenCalledWith("begin immediate");
    expect(db.run).toHaveBeenCalledWith("rollback");
    expect(db.run).not.toHaveBeenCalledWith("commit");
    expect(logger.warn).toHaveBeenCalledWith(
      "prs.chat_session_unlink_failed",
      expect.objectContaining({ prId: "pr-1", sessionId: "chat-1" }),
    );
  });

  it("rejects missing prId/args in retargetBase, rerunChecks, getWorkflowGraph, and getCheckLog before SQLite lookup", async () => {
    const { expectedErrorKind } = await import("../../../shared/expectedError");
    const db = makeMockDb();
    const { service } = buildService({ db });

    for (const call of [
      () => service.retargetBase(undefined as never, "main"),
      () => service.retargetBase("pr-1", undefined as never),
      () => service.rerunChecks(undefined as never),
      () => service.rerunChecks({ prId: "" }),
      () => service.getWorkflowGraph(undefined as never),
      () => service.getCheckLog(undefined as never),
    ]) {
      const err = await call().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).name).not.toBe("TypeError");
      expect(expectedErrorKind(err)).toBe("user");
    }
    expect(db.get).not.toHaveBeenCalled();
  });
});
