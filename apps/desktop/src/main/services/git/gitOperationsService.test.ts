import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Git from "./git";

const mockGit = vi.hoisted(() => ({
  runGit: vi.fn(),
  runGitOrThrow: vi.fn(),
  getHeadSha: vi.fn(),
}));

afterEach(() => {
  mockGit.runGit.mockReset();
  mockGit.runGitOrThrow.mockReset();
  mockGit.getHeadSha.mockReset();
});

vi.mock("./git", async () => ({
  ...await vi.importActual<typeof Git>("./git"),
  runGit: (...args: unknown[]) => mockGit.runGit(...args),
  runGitOrThrow: (...args: unknown[]) => mockGit.runGitOrThrow(...args),
  getHeadSha: (...args: unknown[]) => mockGit.getHeadSha(...args),
  // No refs identity: listBranches reads through runGitOrThrow, as these tests mock.
  gitBranchRefsIdentity: async () => null,
  // No kept answers: every lane check runs the mocked git, as these tests expect.
  gitWorktreeRootCached: (_worktreePath: string, check: () => Promise<boolean>) => check(),
  // Uncached: a cached read goes to the same mocked git these tests answer.
  runGitRepoCached: async (args: unknown[], opts: unknown) => ({ exitCode: 0, stdout: await mockGit.runGitOrThrow(args, opts), stderr: "" }),
  gitStdoutOrThrow: (res: { stdout: string }) => res.stdout,
}));

import { createGitOperationsService } from "./gitOperationsService";

const STASH_LIST_FORMAT = "--format=%H%x1f%gd%x1f%cI%x1f%gs";

function createTestGitOperationsService(
  branchRef = "feature/stash-test",
  overrides: {
    worktreePath?: string;
    listBranchOwners?: () => Array<{ id: string; name: string; branchRef: string }>;
  } = {},
) {
  const mockStart = vi.fn().mockReturnValue({ operationId: "op-1" });
  const mockFinish = vi.fn();
  const mockList = vi.fn().mockReturnValue([]);
  const mockListHeadChanges = vi.fn().mockReturnValue([]);
  const mockInvalidateListCache = vi.fn();
  const mockLogger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };

  const service = createGitOperationsService({
    laneService: {
      getLaneBaseAndBranch: vi.fn().mockReturnValue({
        baseRef: "main",
        branchRef,
        worktreePath: overrides.worktreePath ?? "/tmp/ade-lane",
        laneType: "worktree",
      }),
      invalidateListCache: mockInvalidateListCache,
      listBranchOwners: overrides.listBranchOwners ?? vi.fn().mockReturnValue([]),
    } as any,
    operationService: {
      start: mockStart,
      finish: mockFinish,
      list: mockList,
      listHeadChanges: mockListHeadChanges,
    } as any,
    logger: mockLogger as any,
  });

  return {
    service,
    mockStart,
    mockFinish,
    mockList,
    mockListHeadChanges,
    mockInvalidateListCache,
    mockLogger,
  };
}

describe("gitOperationsService lane worktree guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    mockGit.runGit.mockReset();
  });

  it("rejects mutating actions when a stale lane path resolves to the main worktree", async () => {
    mockGit.runGit.mockImplementation(async (args: string[]) => {
      if (args[0] === "rev-parse" && args[1] === "--path-format=absolute" && args[2] === "--show-toplevel") {
        return { exitCode: 0, stdout: "/tmp/main\n", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: `unexpected git command: ${args.join(" ")}` };
    });
    const { service, mockStart } = createTestGitOperationsService("feature/stale", {
      worktreePath: "/tmp/main/.ade/worktrees/feature-stale-12345678",
    });

    await expect(service.stageAll({ laneId: "lane-1", paths: [".ade/cto/identity.yaml"] })).rejects.toThrow(
      "Lane worktree is missing. Restore or recreate the lane worktree at /tmp/main/.ade/worktrees/feature-stale-12345678 before viewing history.",
    );

    expect(mockGit.getHeadSha).not.toHaveBeenCalled();
    expect(mockGit.runGitOrThrow).not.toHaveBeenCalled();
    expect(mockStart).not.toHaveBeenCalled();
  });
});

describe("gitOperationsService.stashClear", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("drops only stashes saved for the lane branch", async () => {
    mockGit.getHeadSha.mockResolvedValue("abc123");
    mockGit.runGitOrThrow.mockImplementation(async (args: string[]) => {
      if (args[0] === "stash" && args[1] === "list") {
        return [
          "oid-0\u001fstash@{0}\u001f2026-05-12T02:09:32-04:00\u001fOn feature/stash-test: keep for this lane",
          "oid-other\u001fstash@{1}\u001f2026-05-12T02:08:32-04:00\u001fOn other-branch: leave alone",
          "oid-2\u001fstash@{2}\u001f2026-05-12T02:07:32-04:00\u001fWIP on feature/stash-test: abc123 work",
        ].join("\n");
      }
      if (args[0] === "rev-parse" && args[1] === "--verify") {
        if (args[2] === "stash@{2}") return "oid-2\n";
        if (args[2] === "stash@{0}") return "oid-0\n";
      }
      return undefined;
    });
    const { service, mockStart, mockFinish, mockInvalidateListCache } = createTestGitOperationsService();

    const result = await service.stashClear({ laneId: "lane-1" });

    expect(mockGit.runGitOrThrow).toHaveBeenNthCalledWith(
      1,
      ["stash", "list", STASH_LIST_FORMAT],
      { cwd: "/tmp/ade-lane", timeoutMs: 15_000 },
    );
    expect(mockGit.runGitOrThrow).toHaveBeenNthCalledWith(
      2,
      ["stash", "list", STASH_LIST_FORMAT],
      { cwd: "/tmp/ade-lane", timeoutMs: 15_000 },
    );
    expect(mockGit.runGitOrThrow).toHaveBeenNthCalledWith(
      3,
      ["rev-parse", "--verify", "stash@{2}"],
      { cwd: "/tmp/ade-lane", timeoutMs: 8_000 },
    );
    expect(mockGit.runGitOrThrow).toHaveBeenNthCalledWith(
      4,
      ["stash", "drop", "stash@{2}"],
      { cwd: "/tmp/ade-lane", timeoutMs: 30_000 },
    );
    expect(mockGit.runGitOrThrow).toHaveBeenNthCalledWith(
      5,
      ["stash", "list", STASH_LIST_FORMAT],
      { cwd: "/tmp/ade-lane", timeoutMs: 15_000 },
    );
    expect(mockGit.runGitOrThrow).toHaveBeenNthCalledWith(
      6,
      ["rev-parse", "--verify", "stash@{0}"],
      { cwd: "/tmp/ade-lane", timeoutMs: 8_000 },
    );
    expect(mockGit.runGitOrThrow).toHaveBeenNthCalledWith(
      7,
      ["stash", "drop", "stash@{0}"],
      { cwd: "/tmp/ade-lane", timeoutMs: 30_000 },
    );
    expect(result).toEqual({
      operationId: "op-1",
      preHeadSha: "abc123",
      postHeadSha: "abc123",
    });
    expect(mockStart).toHaveBeenCalledWith(
      expect.objectContaining({
        laneId: "lane-1",
        kind: "git_stash_clear",
      }),
    );
    expect(mockFinish).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: "op-1",
        status: "succeeded",
      }),
    );
    expect(mockInvalidateListCache).toHaveBeenCalledTimes(1);
  });

  it("re-resolves stash refs by oid before each clear drop when ordinals shift", async () => {
    mockGit.getHeadSha.mockResolvedValue("abc123");
    const initial = "oid-lane\u001fstash@{2}\u001f2026-05-12T02:07:32-04:00\u001fOn feature/stash-test: shifted";
    const shifted = "oid-lane\u001fstash@{1}\u001f2026-05-12T02:07:32-04:00\u001fOn feature/stash-test: shifted";
    let listCalls = 0;
    mockGit.runGitOrThrow.mockImplementation(async (args: string[]) => {
      if (args[0] === "stash" && args[1] === "list") {
        listCalls += 1;
        return listCalls === 1 ? initial : shifted;
      }
      if (args[0] === "rev-parse" && args[1] === "--verify") return "oid-lane\n";
      return undefined;
    });
    const { service } = createTestGitOperationsService();

    await service.stashClear({ laneId: "lane-1" });

    expect(mockGit.runGitOrThrow).toHaveBeenNthCalledWith(
      3,
      ["rev-parse", "--verify", "stash@{1}"],
      { cwd: "/tmp/ade-lane", timeoutMs: 8_000 },
    );
    expect(mockGit.runGitOrThrow).toHaveBeenNthCalledWith(
      4,
      ["stash", "drop", "stash@{1}"],
      { cwd: "/tmp/ade-lane", timeoutMs: 30_000 },
    );
  });
});

describe("gitOperationsService.pull", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("serializes pulls for the same lane until the active pull completes", async () => {
    mockGit.getHeadSha.mockResolvedValue("abc123");
    mockGit.runGit.mockImplementation(async (args: string[]) => ({
      exitCode: 0,
      stdout: args.includes("@{upstream}") ? "origin/feature" : "",
      stderr: "",
    }));
    let finishFirstPull = () => {};
    mockGit.runGitOrThrow
      .mockImplementationOnce(() => new Promise<void>((resolve) => {
        finishFirstPull = resolve;
      }))
      .mockResolvedValue(undefined);
    const { service } = createTestGitOperationsService();

    const firstPull = service.pull({ laneId: "lane-1" });
    await vi.waitFor(() => expect(mockGit.runGitOrThrow).toHaveBeenCalledTimes(1));

    const secondPull = service.pull({ laneId: "lane-1", mode: "ff-only" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mockGit.runGitOrThrow).toHaveBeenCalledTimes(1);

    finishFirstPull();
    await Promise.all([firstPull, secondPull]);

    expect(mockGit.runGitOrThrow).toHaveBeenCalledTimes(2);
  });
});

describe("gitOperationsService undo and redo head changes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("undoes the latest recorded head-changing operation with a guarded hard reset", async () => {
    mockGit.getHeadSha
      .mockResolvedValueOnce("after")
      .mockResolvedValueOnce("after")
      .mockResolvedValueOnce("before");
    mockGit.runGitOrThrow.mockResolvedValue(undefined);
    const { service, mockStart, mockList, mockListHeadChanges } = createTestGitOperationsService();
    mockListHeadChanges.mockReturnValue([
      {
        id: "op-pick",
        laneId: "lane-1",
        laneName: "Lane",
        kind: "git_cherry_pick",
        startedAt: "2026-05-22T00:00:00.000Z",
        endedAt: "2026-05-22T00:00:01.000Z",
        status: "succeeded",
        preHeadSha: "before",
        postHeadSha: "after",
        metadataJson: JSON.stringify({ branchRef: "feature/stash-test" }),
      },
    ]);

    await service.undoLastHeadChange({ laneId: "lane-1" });

    expect(mockListHeadChanges).toHaveBeenCalledWith({ laneId: "lane-1", limit: 100 });
    expect(mockList).not.toHaveBeenCalled();
    expect(mockGit.runGitOrThrow).toHaveBeenCalledWith(
      ["reset", "--hard", "before"],
      { cwd: "/tmp/ade-lane", timeoutMs: 60_000 },
    );
    expect(mockStart).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "git_undo_head_change",
        metadata: expect.objectContaining({
          undoneOperationId: "op-pick",
          redoHeadSha: "after",
          targetHeadSha: "before",
        }),
      }),
    );
  });

  it("does not undo an already-undone head change through the undo command", async () => {
    const { service, mockListHeadChanges, mockStart } = createTestGitOperationsService();
    mockListHeadChanges.mockReturnValue([
      {
        id: "op-undo",
        laneId: "lane-1",
        laneName: "Lane",
        kind: "git_undo_head_change",
        startedAt: "2026-05-22T00:00:00.000Z",
        endedAt: "2026-05-22T00:00:01.000Z",
        status: "succeeded",
        preHeadSha: "after",
        postHeadSha: "before",
        metadataJson: JSON.stringify({ redoHeadSha: "after" }),
      },
    ]);

    await expect(service.undoLastHeadChange({ laneId: "lane-1" }))
      .rejects.toThrow("Latest head change is already an undo.");
    expect(mockGit.runGitOrThrow).not.toHaveBeenCalled();
    expect(mockStart).not.toHaveBeenCalled();
  });

  it("does not look past an undo boundary into an older head change", async () => {
    const { service, mockListHeadChanges, mockStart } = createTestGitOperationsService();
    mockListHeadChanges.mockReturnValue([
      {
        id: "op-undo",
        laneId: "lane-1",
        laneName: "Lane",
        kind: "git_undo_head_change",
        startedAt: "2026-05-22T00:00:02.000Z",
        endedAt: "2026-05-22T00:00:03.000Z",
        status: "succeeded",
        preHeadSha: "after",
        postHeadSha: "before",
        metadataJson: JSON.stringify({ redoHeadSha: "after" }),
      },
      {
        id: "op-pick",
        laneId: "lane-1",
        laneName: "Lane",
        kind: "git_cherry_pick",
        startedAt: "2026-05-22T00:00:00.000Z",
        endedAt: "2026-05-22T00:00:01.000Z",
        status: "succeeded",
        preHeadSha: "before",
        postHeadSha: "after",
        metadataJson: JSON.stringify({ branchRef: "feature/stash-test" }),
      },
    ]);

    await expect(service.undoLastHeadChange({ laneId: "lane-1" }))
      .rejects.toThrow("Latest head change is already an undo.");
    expect(mockGit.runGitOrThrow).not.toHaveBeenCalled();
    expect(mockStart).not.toHaveBeenCalled();
  });

  it("does not look past branch checkout into another branch when undoing", async () => {
    const { service, mockListHeadChanges } = createTestGitOperationsService();
    mockListHeadChanges.mockReturnValue([
      {
        id: "op-checkout",
        laneId: "lane-1",
        laneName: "Lane",
        kind: "git_checkout_branch",
        startedAt: "2026-05-22T00:00:02.000Z",
        endedAt: "2026-05-22T00:00:03.000Z",
        status: "succeeded",
        preHeadSha: "before",
        postHeadSha: "after",
        metadataJson: JSON.stringify({ branchRef: "feature/old" }),
      },
      {
        id: "op-pick",
        laneId: "lane-1",
        laneName: "Lane",
        kind: "git_cherry_pick",
        startedAt: "2026-05-22T00:00:00.000Z",
        endedAt: "2026-05-22T00:00:01.000Z",
        status: "succeeded",
        preHeadSha: "before",
        postHeadSha: "after",
        metadataJson: JSON.stringify({ branchRef: "feature/old" }),
      },
    ]);

    await expect(service.undoLastHeadChange({ laneId: "lane-1" }))
      .rejects.toThrow("No undoable head-changing git operation found for this branch.");

    expect(mockGit.runGitOrThrow).not.toHaveBeenCalled();
    expect(mockListHeadChanges).toHaveBeenCalledWith({ laneId: "lane-1", limit: 100 });
  });
});

describe("gitOperationsService stash item commands", () => {
  const branchStashList = [
    "oid-0\u001fstash@{0}\u001f2026-05-12T02:09:32-04:00\u001fOn feature/stash-test: first",
    "oid-1\u001fstash@{1}\u001f2026-05-12T02:08:32-04:00\u001fWIP on feature/stash-test: abc123 work",
    "oid-2\u001fstash@{2}\u001f2026-05-12T02:07:32-04:00\u001fOn other-branch: hidden",
  ].join("\n");
  const resolveStashOid = (stashRef: string | undefined): string | undefined => {
    if (stashRef === "stash@{0}") return "oid-0\n";
    if (stashRef === "stash@{1}") return "oid-1\n";
    if (stashRef === "stash@{2}") return "oid-2\n";
    return undefined;
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps the stash when restore apply fails", async () => {
    mockGit.getHeadSha.mockResolvedValue("abc123");
    mockGit.runGitOrThrow.mockImplementation(async (args: string[]) => {
      if (args[0] === "stash" && args[1] === "list") return branchStashList;
      if (args[0] === "rev-parse" && args[1] === "--verify") return resolveStashOid(args[2]);
      if (args[0] === "stash" && args[1] === "apply") throw new Error("apply failed");
      return undefined;
    });
    const { service } = createTestGitOperationsService();

    await expect(service.stashPop({ laneId: "lane-1", stashRef: "stash@{1}", stashOid: "oid-1" })).rejects.toThrow("apply failed");

    expect(mockGit.runGitOrThrow).toHaveBeenCalledTimes(4);
    expect(mockGit.runGitOrThrow).toHaveBeenNthCalledWith(
      4,
      ["stash", "apply", "stash@{1}"],
      { cwd: "/tmp/ade-lane", timeoutMs: 30_000 },
    );
  });

  it("calls git stash drop with the lane worktree path and stash ref", async () => {
    mockGit.getHeadSha.mockResolvedValue("abc123");
    mockGit.runGitOrThrow.mockImplementation(async (args: string[]) => {
      if (args[0] === "stash" && args[1] === "list") return branchStashList;
      if (args[0] === "rev-parse" && args[1] === "--verify") return resolveStashOid(args[2]);
      return undefined;
    });
    const { service, mockStart, mockFinish } = createTestGitOperationsService();

    const result = await service.stashDrop({ laneId: "lane-1", stashRef: "stash@{0}", stashOid: "oid-0" });

    expect(mockGit.runGitOrThrow).toHaveBeenNthCalledWith(
      1,
      ["stash", "list", STASH_LIST_FORMAT],
      { cwd: "/tmp/ade-lane", timeoutMs: 15_000 },
    );
    expect(mockGit.runGitOrThrow).toHaveBeenNthCalledWith(
      2,
      ["stash", "list", STASH_LIST_FORMAT],
      { cwd: "/tmp/ade-lane", timeoutMs: 15_000 },
    );
    expect(mockGit.runGitOrThrow).toHaveBeenNthCalledWith(
      3,
      ["rev-parse", "--verify", "stash@{0}"],
      { cwd: "/tmp/ade-lane", timeoutMs: 8_000 },
    );
    expect(mockGit.runGitOrThrow).toHaveBeenNthCalledWith(
      4,
      ["stash", "drop", "stash@{0}"],
      { cwd: "/tmp/ade-lane", timeoutMs: 30_000 },
    );
    expect(result).toEqual({
      operationId: "op-1",
      preHeadSha: "abc123",
      postHeadSha: "abc123",
    });
    expect(mockStart).toHaveBeenCalledWith(
      expect.objectContaining({
        laneId: "lane-1",
        kind: "git_stash_drop",
        metadata: expect.objectContaining({ stashRef: "stash@{0}", stashOid: "oid-0" }),
      }),
    );
    expect(mockFinish).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: "op-1",
        status: "succeeded",
      }),
    );
  });

  it("uses stash oid when the selected ordinal shifted before dropping it", async () => {
    mockGit.getHeadSha.mockResolvedValue("abc123");
    mockGit.runGitOrThrow.mockImplementation(async (args: string[]) => {
      if (args[0] === "stash" && args[1] === "list") {
        return [
          "oid-new\u001fstash@{0}\u001f2026-05-12T02:10:32-04:00\u001fOn feature/stash-test: newer",
          "oid-0\u001fstash@{1}\u001f2026-05-12T02:09:32-04:00\u001fOn feature/stash-test: shifted",
        ].join("\n");
      }
      if (args[0] === "rev-parse" && args[1] === "--verify") {
        if (args[2] === "stash@{0}") return "oid-new\n";
        if (args[2] === "stash@{1}") return "oid-0\n";
      }
      return undefined;
    });
    const { service, mockStart } = createTestGitOperationsService();

    await service.stashDrop({ laneId: "lane-1", stashRef: "stash@{0}", stashOid: "oid-0" });

    expect(mockGit.runGitOrThrow).toHaveBeenNthCalledWith(
      3,
      ["rev-parse", "--verify", "stash@{1}"],
      { cwd: "/tmp/ade-lane", timeoutMs: 8_000 },
    );
    expect(mockGit.runGitOrThrow).toHaveBeenNthCalledWith(
      4,
      ["stash", "drop", "stash@{1}"],
      { cwd: "/tmp/ade-lane", timeoutMs: 30_000 },
    );
    expect(mockStart).toHaveBeenCalledWith(
      expect.objectContaining({
        laneId: "lane-1",
        kind: "git_stash_drop",
        metadata: expect.objectContaining({ stashRef: "stash@{0}", stashOid: "oid-0" }),
      }),
    );
  });

  it("requires a stash oid before destructive stash actions", async () => {
    const { service } = createTestGitOperationsService();

    await expect(service.stashPop({ laneId: "lane-1", stashRef: "stash@{0}" }))
      .rejects.toThrow("stashOid is required to pop a saved stash");
    await expect(service.stashDrop({ laneId: "lane-1", stashRef: "stash@{0}" }))
      .rejects.toThrow("stashOid is required to drop a saved stash");
    expect(mockGit.runGitOrThrow).not.toHaveBeenCalled();
  });

  it("does not apply a stash from another branch", async () => {
    mockGit.getHeadSha.mockResolvedValue("abc123");
    mockGit.runGitOrThrow.mockImplementation(async (args: string[]) =>
      args[0] === "stash" && args[1] === "list" ? branchStashList : undefined
    );
    const { service } = createTestGitOperationsService();

    await expect(service.stashApply({ laneId: "lane-1", stashRef: "stash@{2}" }))
      .rejects.toThrow("Stash stash@{2} is not saved for branch feature/stash-test.");
    expect(mockGit.runGitOrThrow).toHaveBeenCalledTimes(1);
  });
});

describe("gitOperationsService commit graph actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects empty or option-like tag names", async () => {
    const { service } = createTestGitOperationsService();

    await expect(service.createTag({
      laneId: "lane-1",
      commitSha: "abc123",
      tagName: "  ",
    })).rejects.toThrow("Tag name is required");
    await expect(service.createTag({
      laneId: "lane-1",
      commitSha: "abc123",
      tagName: "-bad",
    })).rejects.toThrow("Invalid tag name");
  });
});

describe("gitOperationsService commitSha option-injection guard", () => {
  const VALID_SHA = "a".repeat(40);
  const MALICIOUS_SHAS = ["--output=/tmp/x", "-foo", "abc 123", "abc\0def", "   "];

  beforeEach(() => {
    vi.clearAllMocks();
    // Let the worktree-root assertion pass so we exercise the commitSha guard,
    // not the missing-worktree path.
    mockGit.runGit.mockImplementation(async (args: string[]) => {
      if (args[0] === "rev-parse" && args[1] === "--path-format=absolute" && args[2] === "--show-toplevel") {
        return { exitCode: 0, stdout: "/tmp/ade-lane\n", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: `unexpected git command: ${args.join(" ")}` };
    });
    mockGit.getHeadSha.mockResolvedValue("head");
    mockGit.runGitOrThrow.mockResolvedValue("");
  });

  const invoke = (
    service: ReturnType<typeof createTestGitOperationsService>["service"],
    method: string,
    commitSha: string,
  ): Promise<unknown> => {
    switch (method) {
      case "listCommitFiles":
        return service.listCommitFiles({ laneId: "lane-1", commitSha });
      case "getCommitMessage":
        return service.getCommitMessage({ laneId: "lane-1", commitSha });
      case "revertCommit":
        return service.revertCommit({ laneId: "lane-1", commitSha });
      case "cherryPickCommit":
        return service.cherryPickCommit({ laneId: "lane-1", commitSha });
      case "createTag":
        return service.createTag({ laneId: "lane-1", commitSha, tagName: "v1.0.0" });
      case "resetToCommit":
        return service.resetToCommit({ laneId: "lane-1", commitSha, mode: "hard" });
      default:
        throw new Error(`unknown method ${method}`);
    }
  };

  // A lane share guest's read (`onlyLaneHistory`): lanes share one object
  // store, so a commit HEAD of the lane does not reach is refused before any read.
  it.each<[string, number, boolean]>([
    ["listCommitFiles", 1, false],
    ["getCommitMessage", 1, false],
    ["listCommitFiles", 0, true],
    ["getCommitMessage", 0, true],
  ])("%s with onlyLaneHistory: merge-base exit %d reads the commit: %s", async (method, exitCode, reads) => {
    mockGit.runGit.mockImplementation(async (args: string[]) => {
      if (args[0] === "rev-parse" && args[2] === "--show-toplevel") return { exitCode: 0, stdout: "/tmp/ade-lane\n", stderr: "" };
      if (args[0] === "merge-base" && args[1] === "--is-ancestor" && args[3] === "HEAD") return { exitCode, stdout: "", stderr: "" };
      return { exitCode: 1, stdout: "", stderr: `unexpected git command: ${args.join(" ")}` };
    });
    const { service } = createTestGitOperationsService();
    const call = method === "listCommitFiles"
      ? service.listCommitFiles({ laneId: "lane-1", commitSha: VALID_SHA, onlyLaneHistory: true })
      : service.getCommitMessage({ laneId: "lane-1", commitSha: VALID_SHA, onlyLaneHistory: true });
    if (reads) await expect(call).resolves.toBeDefined();
    else await expect(call).rejects.toThrow("not in this lane's history");
    expect(mockGit.runGitOrThrow.mock.calls.length > 0).toBe(reads);
  });

  for (const method of [
    "listCommitFiles",
    "getCommitMessage",
    "revertCommit",
    "cherryPickCommit",
    "createTag",
    "resetToCommit",
  ]) {
    it(`${method} rejects option-like and malformed commit shas without invoking git`, async () => {
      const { service } = createTestGitOperationsService();

      for (const commitSha of MALICIOUS_SHAS) {
        await expect(invoke(service, method, commitSha)).rejects.toThrow(/Invalid commit SHA|Commit SHA is required/);
      }

      // The dangerous sha must never reach a git invocation that uses it.
      expect(mockGit.runGitOrThrow).not.toHaveBeenCalled();
    });

    it(`${method} accepts a valid 40-hex commit sha`, async () => {
      const { service } = createTestGitOperationsService();

      await expect(invoke(service, method, VALID_SHA)).resolves.toBeDefined();
      expect(mockGit.runGitOrThrow).toHaveBeenCalled();
      const usedShaInGit = mockGit.runGitOrThrow.mock.calls.some((call) =>
        Array.isArray(call[0]) && (call[0] as string[]).includes(VALID_SHA),
      );
      expect(usedShaInGit).toBe(true);
    });
  }
});

describe("gitOperationsService cached lane reads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does not read main history when a stale lane path resolves to the main worktree", async () => {
    mockGit.runGit.mockImplementation(async (args: string[]) => {
      if (args[0] === "rev-parse" && args[1] === "--path-format=absolute" && args[2] === "--show-toplevel") {
        return { exitCode: 0, stdout: "/tmp/main\n", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: `unexpected git command: ${args.join(" ")}` };
    });

    const { service } = createTestGitOperationsService("feature/stale", {
      worktreePath: "/tmp/main/.ade/worktrees/feature-stale-12345678",
    });

    await expect(service.listRecentCommits({ laneId: "lane-1", limit: 20 })).rejects.toThrow(
      "Lane worktree is missing. Restore or recreate the lane worktree at /tmp/main/.ade/worktrees/feature-stale-12345678 before viewing history.",
    );
    expect(mockGit.runGitOrThrow).not.toHaveBeenCalled();
  });

});

describe("gitOperationsService repository operations", () => {
  const originalEnv = process.env;
  let tmpDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-sync-statuses-"));
  });

  afterEach(() => {
    process.env = originalEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeRepoWithWorktrees(options: { worktreeConfig?: boolean } = {}) {
    const repo = path.join(tmpDir, "repo");
    const gitDir = path.join(repo, ".git");
    fs.mkdirSync(path.join(gitDir, "worktrees"), { recursive: true });
    fs.writeFileSync(
      path.join(gitDir, "config"),
      options.worktreeConfig ? "[extensions]\n\tworktreeConfig = true\n" : "[core]\n\trepositoryformatversion = 0\n",
      "utf8",
    );
    fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n", "utf8");

    const addWorktree = (name: string, headContent: string) => {
      const wtPath = path.join(tmpDir, name);
      const wtGitDir = path.join(gitDir, "worktrees", name);
      fs.mkdirSync(wtPath, { recursive: true });
      fs.mkdirSync(wtGitDir, { recursive: true });
      fs.writeFileSync(path.join(wtPath, ".git"), `gitdir: ${wtGitDir}\n`, "utf8");
      fs.writeFileSync(path.join(wtGitDir, "commondir"), "../..\n", "utf8");
      fs.writeFileSync(path.join(wtGitDir, "HEAD"), `${headContent}\n`, "utf8");
      return wtPath;
    };

    return { repo, addWorktree };
  }

  function createBatchSyncService(
    laneMap: Map<string, { baseRef: string; branchRef: string; worktreePath: string; laneType: "primary" | "worktree" }>,
    callbacks: {
      onWorktreeChanged?: Parameters<typeof createGitOperationsService>[0]["onWorktreeChanged"];
      onHeadChanged?: Parameters<typeof createGitOperationsService>[0]["onHeadChanged"];
    } = {},
  ) {
    return createGitOperationsService({
      laneService: {
        getLaneBaseAndBranch: (id: string) => {
          const lane = laneMap.get(id);
          if (!lane) throw new Error(`Missing lane ${id}`);
          return lane;
        },
        invalidateListCache: vi.fn(),
        listBranchOwners: () => [],
      } as unknown as Parameters<typeof createGitOperationsService>[0]["laneService"],
      operationService: {
        start: vi.fn().mockReturnValue({ operationId: "op-1" }),
        finish: vi.fn(),
        list: vi.fn(),
        listHeadChanges: vi.fn(),
      } as unknown as Parameters<typeof createGitOperationsService>[0]["operationService"],
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        debug: vi.fn(),
        error: vi.fn(),
      } as unknown as Parameters<typeof createGitOperationsService>[0]["logger"],
      ...callbacks,
    });
  }

  it("resolves all worktree lanes with a single git for-each-ref and falls back only for detached HEAD", async () => {
    const { repo, addWorktree } = makeRepoWithWorktrees();
    const wtAhead = addWorktree("wt-ahead", "ref: refs/heads/feat/ahead");
    const wtGone = addWorktree("wt-gone", "ref: refs/heads/feat/gone");
    const wtNone = addWorktree("wt-none", "ref: refs/heads/feat/none");
    const wtDetached = addWorktree("wt-detached", "a".repeat(40));

    const laneMap = new Map([
      ["lane-main", { baseRef: "main", branchRef: "main", worktreePath: repo, laneType: "primary" as const }],
      ["lane-ahead", { baseRef: "main", branchRef: "feat/ahead", worktreePath: wtAhead, laneType: "worktree" as const }],
      ["lane-gone", { baseRef: "main", branchRef: "feat/gone", worktreePath: wtGone, laneType: "worktree" as const }],
      ["lane-none", { baseRef: "main", branchRef: "feat/none", worktreePath: wtNone, laneType: "worktree" as const }],
      ["lane-detached", { baseRef: "main", branchRef: "HEAD", worktreePath: wtDetached, laneType: "worktree" as const }],
    ]);

    mockGit.runGit.mockImplementation(async (args: string[], opts: { cwd: string }) => {
      if (args[0] === "for-each-ref") {
        return {
          exitCode: 0,
          stdout: [
            "main\u001forigin/main\u001f\u001forigin\u001frefs/heads/main",
            "feat/ahead\u001forigin/feat/ahead\u001f[ahead 2]\u001forigin\u001frefs/heads/feat/ahead",
            "feat/gone\u001forigin/feat/gone\u001f[gone]\u001forigin\u001frefs/heads/feat/gone",
            "feat/none\u001f\u001f\u001f\u001f",
          ].join("\n"),
          stderr: "",
        };
      }
      if (args[0] === "rev-parse" && args.includes("--show-toplevel")) {
        return { exitCode: 0, stdout: `${opts.cwd}\n`, stderr: "" };
      }
      if (args[0] === "rev-parse" && args.includes("@{upstream}")) {
        return { exitCode: 128, stdout: "", stderr: "fatal: HEAD does not point to a branch" };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    });

    const service = createBatchSyncService(laneMap);

    const statuses = await service.getSyncStatuses({
      laneIds: ["lane-main", "lane-ahead", "lane-gone", "lane-none", "lane-detached"],
      skipRecommendation: true,
    });

    expect(statuses["lane-main"]).toEqual({
      hasUpstream: true, upstreamState: "tracking", upstreamRef: "origin/main",
      ahead: 0, behind: 0, diverged: false, recommendedAction: "none",
    });
    expect(statuses["lane-ahead"]).toEqual({
      hasUpstream: true, upstreamState: "tracking", upstreamRef: "origin/feat/ahead",
      ahead: 2, behind: 0, diverged: false, recommendedAction: "push",
    });
    expect(statuses["lane-gone"]).toEqual({
      hasUpstream: false, upstreamState: "missing", upstreamRef: "origin/feat/gone",
      ahead: 0, behind: 0, diverged: false, recommendedAction: "push",
    });
    expect(statuses["lane-none"]).toEqual({
      hasUpstream: false, upstreamState: "none", upstreamRef: null,
      ahead: 0, behind: 0, diverged: false, recommendedAction: "push",
    });
    expect(statuses["lane-detached"]).toEqual({
      hasUpstream: false, upstreamState: "none", upstreamRef: null,
      ahead: 0, behind: 0, diverged: false, recommendedAction: "push",
    });

    const forEachCalls = mockGit.runGit.mock.calls.filter((call) => (call[0] as string[])[0] === "for-each-ref");
    expect(forEachCalls).toHaveLength(1);
    expect((forEachCalls[0]![0] as string[])[1]).toContain("%(refname:lstrip=2)");
    const upstreamCalls = mockGit.runGit.mock.calls.filter((call) => (call[0] as string[]).includes("@{upstream}"));
    // Only detached HEAD fell back to per-lane rev-parse @{upstream}.
    expect(upstreamCalls).toHaveLength(1);
  });

  it("falls back to per-lane sync checks when extensions.worktreeConfig is enabled", async () => {
    const { repo, addWorktree } = makeRepoWithWorktrees({ worktreeConfig: true });
    const wt1 = addWorktree("wt-1", "ref: refs/heads/feat/one");
    const laneMap = new Map([
      ["lane-main", { baseRef: "main", branchRef: "main", worktreePath: repo, laneType: "primary" as const }],
      ["lane-1", { baseRef: "main", branchRef: "feat/one", worktreePath: wt1, laneType: "worktree" as const }],
    ]);

    mockGit.runGit.mockImplementation(async (args: string[], opts: { cwd: string }) => {
      if (args[0] === "rev-parse" && args.includes("--show-toplevel")) {
        return { exitCode: 0, stdout: `${opts.cwd}\n`, stderr: "" };
      }
      if (args[0] === "rev-parse" && args.includes("@{upstream}")) {
        return { exitCode: 0, stdout: "origin/main\n", stderr: "" };
      }
      if (args[0] === "rev-list") {
        return { exitCode: 0, stdout: "0\t1\n", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    });

    const service = createBatchSyncService(laneMap);

    const statuses = await service.getSyncStatuses({ laneIds: ["lane-main", "lane-1"], skipRecommendation: true });
    expect(statuses["lane-main"]?.ahead).toBe(1);
    expect(statuses["lane-1"]?.ahead).toBe(1);
    expect(mockGit.runGit.mock.calls.some((call) => (call[0] as string[])[0] === "for-each-ref")).toBe(false);
  });

  it("rejects missing laneId or args in getCommit with an expected user error instead of TypeError", async () => {
    const { expectedErrorKind } = await import("../../../shared/expectedError");
    const service = createBatchSyncService(new Map());
    const missingArgsErr = await service.getCommit(undefined as never).catch((e: unknown) => e);
    expect(missingArgsErr).toBeInstanceOf(Error);
    expect((missingArgsErr as Error).name).not.toBe("TypeError");
    expect(expectedErrorKind(missingArgsErr)).toBe("user");

    const missingLaneErr = await service.getCommit({ laneId: undefined as never, commitSha: "abc1234" }).catch((e: unknown) => e);
    expect(expectedErrorKind(missingLaneErr)).toBe("user");

    const missingShaErr = await service.getCommit({ laneId: "lane-1", commitSha: undefined as never }).catch((e: unknown) => e);
    expect(expectedErrorKind(missingShaErr)).toBe("user");
  });

  it.each([
    [" file.txt", "file.txt"],
    ["file[1].txt", "file1.txt"],
    ...(process.platform === "win32" ? [] : [["dir\\file.txt", "dir/file.txt"]]),
  ])("stages and discards only the selected file %s, preserving edits to %s", async (selected, neighbor) => {
    // A hook can export an absolute GIT_INDEX_FILE. Keep every Git child on the fixture's index and config.
    process.env = {
      ...Object.fromEntries(Object.entries(originalEnv).filter(([key]) => !/^GIT_/i.test(key))),
      GIT_CEILING_DIRECTORIES: path.dirname(tmpDir),
      GIT_CONFIG_GLOBAL: path.join(tmpDir, "empty.gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      ADE_DISABLE_OFF_THREAD_SPAWN: "1", // An existing Windows worker retains its original environment.
    };
    const realGit = await vi.importActual<typeof Git>("./git");
    mockGit.runGit.mockImplementation(realGit.runGit);
    mockGit.runGitOrThrow.mockImplementation(realGit.runGitOrThrow);
    mockGit.getHeadSha.mockImplementation(realGit.getHeadSha);
    const git = (...args: string[]) => realGit.runGitOrThrow(args, { cwd: tmpDir });
    const file = path.join(tmpDir, selected);
    const other = path.join(tmpDir, neighbor);
    await git("init", "-q", "-b", "main");
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.writeFileSync(file, "original");
    fs.writeFileSync(other, "original");
    await git("add", "-A");
    await git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--no-gpg-sign", "-qm", "base");
    fs.writeFileSync(file, "selected edit");
    fs.writeFileSync(other, "keep this edit");

    const { service } = createTestGitOperationsService("main", { worktreePath: fs.realpathSync(tmpDir) });
    const target = { laneId: "lane-1", path: selected };
    await service.stageFile(target);
    expect(await git("diff", "--cached", "--name-only", "-z")).toBe(selected + "\0");
    await git("add", "-A");
    await service.unstageFile(target);
    expect(await git("diff", "--cached", "--name-only", "-z")).toBe(neighbor + "\0");
    fs.writeFileSync(other, "newer unstaged edit");
    await service.discardFile(target);
    expect(fs.readFileSync(file, "utf8")).toBe("original");
    expect(fs.readFileSync(other, "utf8")).toBe("newer unstaged edit");
  });

  it.each(["a/..", "a/../b", "..", "C:foo.txt", ":(top)secret.txt", ":!excluded", "./:(glob)**"])(
    "rejects traversal, drive-relative, and pathspec-magic path %s",
    async (badPath) => {
      const { repo } = makeRepoWithWorktrees();
      const laneMap = new Map([
        ["lane-1", { baseRef: "main", branchRef: "main", worktreePath: repo, laneType: "primary" as const }],
      ]);
      const service = createBatchSyncService(laneMap);
      await expect(service.stageFile({ laneId: "lane-1", path: badPath })).rejects.toThrow(
        /escapes lane root|repo-relative|pathspec magic/i,
      );
    },
  );

  it("surfaces unresolved conflicts as a failure in git sync and still notifies worktree and head listeners", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ade-git-sync-conflict-"));
    const gitDir = path.join(tmp, ".git");
    fs.mkdirSync(path.join(gitDir, "rebase-merge"), { recursive: true });
    try {
      const laneMap = new Map([
        ["lane-1", { baseRef: "main", branchRef: "feat/conflict", worktreePath: tmp, laneType: "worktree" as const }],
      ]);
      const onWorktreeChanged = vi.fn();
      const onHeadChanged = vi.fn();
      const service = createBatchSyncService(laneMap, { onWorktreeChanged, onHeadChanged });
      mockGit.getHeadSha.mockResolvedValueOnce("sha-before").mockResolvedValueOnce("sha-conflict");
      mockGit.runGit.mockImplementation(async (args: string[]) => {
        if (args[0] === "status") return { exitCode: 0, stdout: "", stderr: "" };
        if (args[0] === "fetch") return { exitCode: 0, stdout: "", stderr: "" };
        if (args[0] === "rev-list") return { exitCode: 0, stdout: "0 0\n", stderr: "" };
        if (args[0] === "rev-parse" && args.includes("--absolute-git-dir")) return { exitCode: 0, stdout: `${gitDir}\n`, stderr: "" };
        if (args[0] === "rev-parse" && args.includes("--verify")) return { exitCode: 0, stdout: "abc123\n", stderr: "" };
        if (args[0] === "rebase") return { exitCode: 1, stdout: "", stderr: "CONFLICT (content): Merge conflict in a.ts" };
        if (args[0] === "diff" && args.includes("--diff-filter=U")) return { exitCode: 0, stdout: "a.ts\0b.ts\0", stderr: "" };
        return { exitCode: 0, stdout: "", stderr: "" };
      });

      await expect(service.sync({ laneId: "lane-1", mode: "rebase", failOnConflict: true })).rejects.toMatchObject({
        code: "git_rebase_conflict",
        conflictKind: "rebase",
        conflictedFiles: ["a.ts", "b.ts"],
      });
      expect(onWorktreeChanged).toHaveBeenCalledWith(expect.objectContaining({
        laneId: "lane-1",
        preHeadSha: "sha-before",
        postHeadSha: "sha-conflict",
      }));
      expect(onHeadChanged).toHaveBeenCalledWith(expect.objectContaining({
        laneId: "lane-1",
        preHeadSha: "sha-before",
        postHeadSha: "sha-conflict",
      }));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("pushes with -u origin <branch> when upstream tracks a base branch like origin/main", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ade-git-push-upstream-"));
    try {
      const laneMap = new Map([
        ["lane-1", { baseRef: "main", branchRef: "feat/my-branch", worktreePath: tmp, laneType: "worktree" as const }],
      ]);
      const service = createBatchSyncService(laneMap);
      const pushCommands: string[][] = [];
      mockGit.runGit.mockImplementation(async (args: string[]) => {
        if (args[0] === "rev-parse" && args.includes("@{upstream}")) {
          return { exitCode: 0, stdout: "refs/remotes/origin/main\n", stderr: "" };
        }
        if (args[0] === "symbolic-ref" && args.includes("HEAD")) {
          return { exitCode: 0, stdout: "refs/heads/feat/my-branch\n", stderr: "" };
        }
        if (args[0] === "push") {
          pushCommands.push(args);
          return { exitCode: 0, stdout: "To https://github.com/acme/repo.git\n*\trefs/heads/feat/my-branch:refs/heads/feat/my-branch\t[new branch]\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      });

      await service.push({ laneId: "lane-1" });
      expect(pushCommands).toEqual([["push", "--porcelain", "-u", "origin", "feat/my-branch"]]);

      // Intentional custom/non-origin tracking (e.g. fork/review) must preserve plain `git push`.
      pushCommands.length = 0;
      mockGit.runGit.mockImplementation(async (args: string[]) => {
        if (args[0] === "rev-parse" && args.includes("@{upstream}")) {
          return { exitCode: 0, stdout: "refs/remotes/fork/review\n", stderr: "" };
        }
        if (args[0] === "symbolic-ref" && args.includes("HEAD")) {
          return { exitCode: 0, stdout: "refs/heads/feat/my-branch\n", stderr: "" };
        }
        if (args[0] === "push") {
          pushCommands.push(args);
          return { exitCode: 0, stdout: "To https://github.com/fork/repo.git\n \trefs/heads/feat/my-branch:refs/heads/review\tabc..def\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      });
      await service.push({ laneId: "lane-1" });
      expect(pushCommands).toEqual([["push", "--porcelain"]]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
