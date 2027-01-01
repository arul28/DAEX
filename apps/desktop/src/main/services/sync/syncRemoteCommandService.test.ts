import { describe, expect, it, vi, beforeEach } from "vitest";
import { createSyncRemoteCommandService, isLiveSessionCommand } from "./syncRemoteCommandService";
import type { SyncCommandPayload, SyncRemoteCommandAction } from "../../../shared/types";
import {
  MOBILE_SYNC_OPTIONAL_REMOTE_COMMAND_ACTIONS,
  MOBILE_SYNC_REQUIRED_FILE_REQUEST_ACTIONS,
  MOBILE_SYNC_REQUIRED_REMOTE_COMMAND_ACTIONS,
} from "../../../shared/syncMobileCompatibility";

function createLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function createMockLaneService() {
  return {
    list: vi.fn().mockResolvedValue([]),
    getSummary: vi.fn().mockResolvedValue(null),
    refreshSnapshots: vi.fn().mockResolvedValue({ lanes: [] }),
    create: vi.fn().mockResolvedValue({ id: "lane-1" }),
    importBranch: vi.fn().mockResolvedValue({ id: "imported-1" }),
    previewBranchSwitch: vi.fn().mockResolvedValue({
      laneId: "lane-1",
      currentBranchRef: "main",
      targetBranchRef: "feature/foo",
      mode: "existing",
      dirty: false,
      duplicateLaneId: null,
      duplicateLaneName: null,
      activeWork: [],
      targetProfile: null,
    }),
    attach: vi.fn().mockResolvedValue({ id: "attached-1" }),
    listUnregisteredWorktrees: vi.fn().mockResolvedValue([
      { path: "/repo/.ade/unregistered-lanes/feature-one", branch: "feature/one" },
    ]),
    adoptAttached: vi.fn().mockResolvedValue({ ok: true }),
    rename: vi.fn(),
    updateAppearance: vi.fn(),
    archive: vi.fn().mockResolvedValue(undefined),
    unarchive: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue({ savedWork: null }),
    rebaseStart: vi.fn().mockResolvedValue({ runId: "run-1" }),
    rebasePush: vi.fn().mockResolvedValue({ ok: true }),
    rebaseRollback: vi.fn().mockResolvedValue({ ok: true }),
    rebaseAbort: vi.fn().mockResolvedValue({ ok: true }),
    listStateSnapshots: vi.fn().mockResolvedValue([]),
    getStateSnapshot: vi.fn().mockResolvedValue(null),
  } as any;
}

function createMockPrService() {
  return {
    listAll: vi.fn().mockResolvedValue([]),
    getForLane: vi.fn().mockReturnValue(null),
    refresh: vi.fn().mockResolvedValue(undefined),
    listSnapshots: vi.fn().mockReturnValue([]),
    getDetail: vi.fn().mockResolvedValue({}),
    getDetailBundle: vi.fn().mockResolvedValue({ status: null, checks: [], reviews: [], comments: [] }),
    getStatus: vi.fn().mockResolvedValue({}),
    getChecks: vi.fn().mockResolvedValue([]),
    getReviews: vi.fn().mockResolvedValue([]),
    getComments: vi.fn().mockResolvedValue([]),
    getFiles: vi.fn().mockResolvedValue([]),
    createFromLane: vi.fn().mockResolvedValue({ prId: "pr-1" }),
    land: vi.fn().mockResolvedValue({ ok: true }),
    closePr: vi.fn().mockResolvedValue(undefined),
    reopenPr: vi.fn().mockResolvedValue(undefined),
    requestReviewers: vi.fn().mockResolvedValue(undefined),
    rerunChecks: vi.fn().mockResolvedValue(undefined),
    addComment: vi.fn().mockResolvedValue({ id: "comment-1", body: "Looks good" }),
    updateTitle: vi.fn().mockResolvedValue(undefined),
    updateBody: vi.fn().mockResolvedValue(undefined),
    setLabels: vi.fn().mockResolvedValue(undefined),
    submitReview: vi.fn().mockResolvedValue(undefined),
    replyToReviewThread: vi.fn().mockResolvedValue({ id: "comment-2" }),
    setReviewThreadResolved: vi.fn().mockResolvedValue({ threadId: "thread-1", isResolved: true }),
    reactToComment: vi.fn().mockResolvedValue(undefined),
    getGithubSnapshot: vi.fn().mockResolvedValue({ generatedAt: "2026-04-01T00:00:00Z", repoPullRequests: [], externalPullRequests: [], live: true }),
    getReviewThreads: vi.fn().mockResolvedValue([]),
    getActionRuns: vi.fn().mockResolvedValue([]),
    getActivity: vi.fn().mockResolvedValue([]),
    getDeployments: vi.fn().mockResolvedValue([]),
    getMobileSnapshot: vi.fn().mockResolvedValue({
      generatedAt: "2026-04-01T00:00:00Z",
      prs: [],
      stacks: [],
      capabilities: {},
      createCapabilities: { canCreateAny: false, defaultBaseBranch: null, lanes: [] },
      live: true,
    }),
  } as any;
}

function createMockPtyService() {
  return {
    create: vi.fn().mockResolvedValue({ sessionId: "pty-1", ptyId: "pty-proc" }),
    sendToSession: vi.fn().mockResolvedValue({
      sessionId: "pty-1",
      ptyId: "pty-proc",
      pid: 123,
      session: null,
      resumed: true,
      reusedExistingRuntime: false,
    }),
    writeBySessionId: vi.fn().mockReturnValue(true),
    dispose: vi.fn().mockResolvedValue(undefined),
    enrichSessions: vi.fn((sessions) => sessions),
  } as any;
}

function createMockSessionService() {
  return {
    list: vi.fn().mockReturnValue([]),
    get: vi.fn().mockReturnValue(null),
    updateMeta: vi.fn(),
  } as any;
}

function createMockFileService() {
  return {
    writeTextAtomic: vi.fn(),
  } as any;
}

function createMockGitService() {
  return {
    stageFile: vi.fn().mockResolvedValue(undefined),
    stageAll: vi.fn().mockResolvedValue(undefined),
    unstageFile: vi.fn().mockResolvedValue(undefined),
    unstageAll: vi.fn().mockResolvedValue(undefined),
    discardFile: vi.fn().mockResolvedValue(undefined),
    restoreStagedFile: vi.fn().mockResolvedValue(undefined),
    commit: vi.fn().mockResolvedValue({ sha: "abc123" }),
    listRecentCommits: vi.fn().mockResolvedValue([]),
    listCommitFiles: vi.fn().mockResolvedValue([]),
    getFileHistory: vi.fn().mockResolvedValue([]),
    getCommitMessage: vi.fn().mockResolvedValue({ message: "msg" }),
    isCommitInLaneHistory: vi.fn().mockResolvedValue(true),
    revertCommit: vi.fn().mockResolvedValue(undefined),
    cherryPickCommit: vi.fn().mockResolvedValue(undefined),
    createTag: vi.fn().mockResolvedValue(undefined),
    resetToCommit: vi.fn().mockResolvedValue(undefined),
    stashPush: vi.fn().mockResolvedValue(undefined),
    listStashes: vi.fn().mockResolvedValue([]),
    stashApply: vi.fn().mockResolvedValue(undefined),
    stashPop: vi.fn().mockResolvedValue(undefined),
    stashDrop: vi.fn().mockResolvedValue(undefined),
    fetch: vi.fn().mockResolvedValue(undefined),
    pull: vi.fn().mockResolvedValue(undefined),
    undoLastHeadChange: vi.fn().mockResolvedValue(undefined),
    redoLastHeadChange: vi.fn().mockResolvedValue(undefined),
    getSyncStatus: vi.fn().mockResolvedValue(null),
    getSyncStatuses: vi.fn().mockResolvedValue({}),
    sync: vi.fn().mockResolvedValue(undefined),
    push: vi.fn().mockResolvedValue(undefined),
    getConflictState: vi.fn().mockResolvedValue(null),
    rebaseContinue: vi.fn().mockResolvedValue(undefined),
    rebaseAbort: vi.fn().mockResolvedValue(undefined),
    mergeContinue: vi.fn().mockResolvedValue(undefined),
    mergeAbort: vi.fn().mockResolvedValue(undefined),
    listBranches: vi.fn().mockResolvedValue([]),
    checkoutBranch: vi.fn().mockResolvedValue(undefined),
  } as any;
}

function createMockDiffService() {
  return {
    getChanges: vi.fn().mockResolvedValue([]),
    getFileDiff: vi.fn().mockResolvedValue({}),
  } as any;
}

function createMockAgentChatService() {
  return {
    getSessionCapabilities: vi.fn().mockResolvedValue({ handoffConnectionSupport: 1, supportsReviewMode: false }),
    handoffSession: vi.fn().mockResolvedValue({ session: { id: "child" } }),
    // null: no balanced account is picked, so the CLI runs on the machine's own login.
    pickNewCliSessionAccount: vi.fn().mockReturnValue(null),
    listSessions: vi.fn().mockResolvedValue([]),
    getSessionSummary: vi.fn().mockResolvedValue({
      sessionId: "chat-1",
      laneId: "lane-1",
      provider: "codex",
      model: "gpt-4",
      status: "idle",
      startedAt: "2026-01-01T00:00:00.000Z",
      endedAt: null,
      lastActivityAt: "2026-01-01T00:00:00.000Z",
      lastOutputPreview: null,
      summary: null,
    }),
    getChatTranscript: vi.fn().mockResolvedValue([]),
    getCtoAttention: vi.fn().mockResolvedValue({
      status: "awaiting-input",
      awaitingInput: true,
      since: "2026-01-01T00:00:00.000Z",
    }),
    createSession: vi.fn().mockResolvedValue({
      id: "chat-1",
      laneId: "lane-1",
      provider: "codex",
      model: "gpt-4",
      status: "idle",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastActivityAt: "2026-01-01T00:00:00.000Z",
    }),
    launchHeadless: vi.fn().mockResolvedValue({
      id: "chat-1",
      laneId: "lane-1",
      provider: "codex",
      model: "gpt-4",
      status: "idle",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastActivityAt: "2026-01-01T00:00:00.000Z",
    }),
    sendMessage: vi.fn().mockResolvedValue(undefined),
    interrupt: vi.fn().mockResolvedValue(undefined),
    restoreCancelledQueue: vi.fn().mockResolvedValue({ restored: false, restoredCount: 0 }),
    steer: vi.fn().mockResolvedValue(undefined),
    steerUserMessage: vi.fn().mockResolvedValue(undefined),
    cancelSteer: vi.fn().mockResolvedValue(undefined),
    editSteer: vi.fn().mockResolvedValue(undefined),
    approveToolUse: vi.fn().mockResolvedValue(undefined),
    respondToInput: vi.fn().mockResolvedValue(undefined),
    resumeSession: vi.fn().mockResolvedValue(undefined),
    updateSession: vi.fn().mockResolvedValue(undefined),
    setSpawnKind: vi.fn().mockResolvedValue({ id: "sess-1", spawnKind: "peer" }),
    dismissSubagentTakeoverPrompt: vi.fn().mockResolvedValue({ id: "sess-1" }),
    getCodexGoal: vi.fn().mockResolvedValue({ objective: "Ship it", status: "active", tokenBudget: null }),
    setCodexGoal: vi.fn().mockResolvedValue({ objective: "Ship it", status: "active", tokenBudget: null }),
    setCodexGoalStatus: vi.fn().mockResolvedValue({ objective: "Ship it", status: "paused", tokenBudget: null }),
    clearCodexGoal: vi.fn().mockResolvedValue(null),
    cancelScheduledWork: vi.fn().mockResolvedValue({
      schedule: {
        id: "wake-1",
        sessionId: "sess-1",
        kind: "wakeup",
        status: "cancelled",
        title: "Check CI",
        prompt: "Check CI",
        createdAt: "2026-01-01T00:00:00.000Z",
        durable: true,
        cancellable: true,
      },
      providerCancellationRequested: false,
      providerCancellationConfirmed: true,
    }),
    dispose: vi.fn().mockResolvedValue(undefined),
    getAvailableModels: vi.fn().mockResolvedValue([{ id: "model-1", modelId: "m1" }]),
    getModelCatalog: vi.fn().mockResolvedValue({ groups: [], fetchedAt: "2026-01-01T00:00:00.000Z" }),
    ensureIdentitySession: vi.fn().mockResolvedValue({
      id: "chat-identity-1",
      laneId: "lane-1",
      provider: "codex",
      model: "gpt-4",
      status: "idle",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastActivityAt: "2026-01-01T00:00:00.000Z",
    }),
  } as any;
}

function createMockConflictService() {
  return {
    getLaneStatus: vi.fn().mockResolvedValue(null),
    listOverlaps: vi.fn().mockResolvedValue([]),
    getBatchAssessment: vi.fn().mockResolvedValue({ lanes: [] }),
  } as any;
}

function createMockLinearIssueTracker() {
  return {
    listProjects: vi.fn().mockResolvedValue([{ id: "project-1", name: "Mobile", slug: "MOB" }]),
    listUsers: vi.fn().mockResolvedValue([{ id: "user-1", name: "Ada" }]),
    listWorkflowStates: vi.fn().mockResolvedValue([{ id: "state-1", name: "Todo", type: "todo" }]),
    getIssuePickerData: vi.fn().mockResolvedValue({
      projects: [{ id: "project-1", name: "Mobile", slug: "MOB" }],
      users: [{ id: "user-1", name: "Ada" }],
      states: [{ id: "state-1", name: "Todo", type: "todo" }],
      labels: [],
    }),
    searchIssues: vi.fn().mockResolvedValue({
      issues: [{ id: "issue-1", identifier: "ADE-42", title: "Mobile parity" }],
      pageInfo: { hasNextPage: false, endCursor: null },
    }),
    fetchIssueComments: vi.fn().mockResolvedValue([{ id: "comment-1", body: "Needs mobile", createdAt: "2026-05-28T00:00:00.000Z" }]),
    getConnectionStatus: vi.fn().mockResolvedValue({ connected: true, viewerId: "user-1", viewerName: "Ada", message: null }),
    getQuickView: vi.fn().mockResolvedValue({
      connection: { connected: true, viewerId: "user-1", viewerName: "Ada" },
      organization: null,
      viewer: { id: "user-1", name: "Ada", displayName: "Ada", email: null, avatarUrl: null, admin: null, guest: null, url: null },
      projects: [],
      teams: [],
      assignedIssues: [{ id: "issue-1", identifier: "ADE-42", title: "Mobile parity" }],
      recentIssues: [{ id: "issue-2", identifier: "ADE-43", title: "Recent parity" }],
      fetchedAt: "2026-05-28T00:00:00.000Z",
      sdk: { packageName: "@linear/sdk", surfaces: ["assignedIssues", "recentIssues"] },
    }),
  } as any;
}

function createMockLinearCredentialService() {
  return {
    getStatus: vi.fn().mockReturnValue({
      tokenStored: true,
      authMode: "oauth",
      tokenExpiresAt: null,
      oauthConfigured: true,
    }),
  } as any;
}

function makePayload(action: string, args: Record<string, unknown> = {}): SyncCommandPayload {
  return { commandId: `cmd-${Date.now()}`, action: action as any, args };
}

const CTO_MEMORY_SNAPSHOT = {
  memory: "# CTO Durable Memory\n\n## Facts\n\n- A durable fact.",
  updatedAt: "2026-07-04T09:00:00.000Z",
};

describe("createSyncRemoteCommandService", () => {
  let laneService: ReturnType<typeof createMockLaneService>;
  let prService: ReturnType<typeof createMockPrService>;
  let ptyService: ReturnType<typeof createMockPtyService>;
  let sessionService: ReturnType<typeof createMockSessionService>;
  let fileService: ReturnType<typeof createMockFileService>;
  let gitService: ReturnType<typeof createMockGitService>;
  let diffService: ReturnType<typeof createMockDiffService>;
  let agentChatService: ReturnType<typeof createMockAgentChatService>;
  let linearIssueTracker: ReturnType<typeof createMockLinearIssueTracker>;
  let linearCredentialService: ReturnType<typeof createMockLinearCredentialService>;
  let conflictService: ReturnType<typeof createMockConflictService>;
  let service: ReturnType<typeof createSyncRemoteCommandService>;

  beforeEach(() => {
    laneService = createMockLaneService();
    prService = createMockPrService();
    ptyService = createMockPtyService();
    sessionService = createMockSessionService();
    fileService = createMockFileService();
    gitService = createMockGitService();
    diffService = createMockDiffService();
    agentChatService = createMockAgentChatService();
    linearIssueTracker = createMockLinearIssueTracker();
    linearCredentialService = createMockLinearCredentialService();
    conflictService = createMockConflictService();
    service = createSyncRemoteCommandService({
      laneService,
      prService,
      ptyService,
      sessionService,
      fileService,
      gitService,
      diffService,
      agentChatService,
      linearCredentialService,
      getLinearIssueTracker: () => linearIssueTracker,
      conflictService,
      ctoMemoryService: {
        getSnapshot: () => CTO_MEMORY_SNAPSHOT,
        getReconciledSnapshot: async () => CTO_MEMORY_SNAPSHOT,
      } as any,
      logger: createLogger() as any,
    });
  });

  // ---------------------------------------------------------------
  // Introspection: getSupportedActions / getDescriptors / getPolicy
  // ---------------------------------------------------------------

  describe("getSupportedActions", () => {

    it("keeps iOS remote command names shared and registered", () => {
      const registeredActions = new Set<SyncRemoteCommandAction | string>([
        ...service.getSupportedActions(),
        "lanes.presence.announce",
        "lanes.presence.release",
      ]);
      for (const action of MOBILE_SYNC_REQUIRED_REMOTE_COMMAND_ACTIONS) {
        expect(registeredActions.has(action)).toBe(true);
      }
      for (const action of [
        "ai.opencodeAuthMethods", "ai.opencodeAccounts", "ai.opencodeAccountActivate", "ai.opencodeAccountRename",
        "ai.opencodeAccountRemove", "ai.opencodeCloudConnect", "ai.opencodeOAuthStart", "ai.opencodeOAuthCancel",
        "ai.opencodeOAuthStatus", "ai.setOpencodeProviderKey", "ai.clearOpencodeProviderKey",
      ]) {
        expect(MOBILE_SYNC_OPTIONAL_REMOTE_COMMAND_ACTIONS).toContain(action);
        expect(MOBILE_SYNC_REQUIRED_REMOTE_COMMAND_ACTIONS).not.toContain(action);
        expect(service.getDescriptor(action)).toMatchObject({
          scope: "runtime", policy: { viewerAllowed: false, controllerAllowed: true, queueable: false },
        });
        expect(isLiveSessionCommand(action)).toBe(true);
      }
      expect(MOBILE_SYNC_REQUIRED_FILE_REQUEST_ACTIONS).toEqual([
        "listWorkspaces",
        "readFile",
        "writeText",
        "createFile",
        "createDirectory",
        "rename",
        "deletePath",
        "quickOpen",
        "searchText",
        "listTree",
        "readArtifact",
      ]);
    });
  });

  describe("getDescriptors", () => {
    it("returns descriptors with action and policy for every registered command", () => {
      const descriptors = service.getDescriptors();
      const actions = service.getSupportedActions();
      expect(descriptors).toHaveLength(actions.length);
      for (const desc of descriptors) {
        expect(desc).toHaveProperty("action");
        expect(["project", "runtime"]).toContain(desc.scope);
        expect(desc).toHaveProperty("policy");
        expect(desc.policy).toHaveProperty("viewerAllowed");
      }
    });

  });

  describe("getPolicy", () => {

    it("returns policy with queueable flag for mutating actions", () => {
      const policy = service.getPolicy("lanes.create");
      expect(policy).not.toBeNull();
      expect(policy!.queueable).toBe(true);
    });

    it("returns null for an unknown action", () => {
      const policy = service.getPolicy("totally.unknown.action");
      expect(policy).toBeNull();
    });
  });

  describe("getDescriptor", () => {
    it("returns scope and policy for a known action", () => {
      const descriptor = service.getDescriptor("lanes.list");
      expect(descriptor).toEqual(expect.objectContaining({
        action: "lanes.list",
        scope: "project",
        policy: expect.objectContaining({ viewerAllowed: true }),
      }));
    });

    it("returns null for an unknown action", () => {
      expect(service.getDescriptor("totally.unknown.action")).toBeNull();
    });
  });

  // ---------------------------------------------------------------
  // execute: unknown action
  // ---------------------------------------------------------------

  describe("execute — unknown action", () => {
    it("throws for an unregistered action", async () => {
      await expect(service.execute(makePayload("bogus.action")))
        .rejects.toThrow("Unsupported remote command: bogus.action");
    });
  });

  // ---------------------------------------------------------------
  // execute: deeplink commands
  // ---------------------------------------------------------------

  describe("execute — deeplinks.open", () => {
    function createServiceWithDispatch(dispatchDeeplinkUrl: (url: string) => Promise<{ ok: boolean; message?: string }>) {
      return createSyncRemoteCommandService({
        laneService,
        prService,
        ptyService,
        sessionService,
        fileService,
        gitService,
        diffService,
        agentChatService,
        conflictService,
        dispatchDeeplinkUrl,
        logger: createLogger() as any,
      });
    }

    it("routes canonical ADE HTTPS links to the desktop deeplink dispatcher", async () => {
      const dispatch = vi.fn(async () => ({ ok: true }));
      const svc = createServiceWithDispatch(dispatch);
      const url = "https://ade-app.dev/open?type=pr&repo=arul/ADE&number=42";

      await expect(svc.execute(makePayload("deeplinks.open", { url }))).resolves.toEqual({ ok: true });

      expect(dispatch).toHaveBeenCalledWith(url);
    });

    it("keeps accepting legacy ADE HTTPS links from older mobile shares", async () => {
      const dispatch = vi.fn(async () => ({ ok: true }));
      const svc = createServiceWithDispatch(dispatch);
      const url = "https://ade.app/open?type=pr&repo=arul/ADE&number=42";

      await expect(svc.execute(makePayload("deeplinks.open", { url }))).resolves.toEqual({ ok: true });

      expect(dispatch).toHaveBeenCalledWith(url);
    });
  });

  // ---------------------------------------------------------------
  // execute: lane commands
  // ---------------------------------------------------------------

  describe("execute — lane commands", () => {

    // This is the emitter phones actually read. Shipped iOS builds decode
    // LaneListSnapshot with `adoptableAttached` as a non-optional Bool, and the
    // host always updates before the phone does, so an emitter that stops
    // sending the KEY blanks the lane list on every not-yet-updated device.
    // The field is REQUIRED on `LaneListSnapshot` on purpose, so a dropped
    // assignment fails typecheck — but nothing in TypeScript reads it, so a
    // cleanup pass could delete it from the type and every emitter in one green
    // step. Asserting on the serialized payload, by literal key name, is what
    // makes that show up as a failing test instead of a silent wire break.
    it("lanes.refreshSnapshots still emits the deprecated adoptableAttached key", async () => {
      laneService.refreshSnapshots.mockResolvedValue({ lanes: [{ id: "lane-1", name: "Lane one" }] });

      const result = await service.execute(makePayload("lanes.refreshSnapshots", {})) as {
        snapshots: unknown[];
      };

      const wire = JSON.parse(JSON.stringify(result.snapshots[0]));
      expect(Object.keys(wire)).toContain("adoptableAttached");
      expect(wire.adoptableAttached).toBe(false);
    });

    // Every git worktree is a lane on sight, so there is nothing left to select
    // or attach — but these three must stay registered (they are in
    // MOBILE_SYNC_REQUIRED_REMOTE_COMMAND_ACTIONS, and dropping them would flip
    // a healthy host into "limited" mode for every connected phone).
    it("lanes.attach and lanes.adoptAttached fail as unsupported", async () => {
      await expect(service.execute(makePayload("lanes.attach", {
        name: "wt",
        attachedPath: "/repo/wt",
      }))).rejects.toThrow(/no longer supported/i);
      await expect(service.execute(makePayload("lanes.adoptAttached", { laneId: "lane-1" })))
        .rejects.toThrow(/no longer supported/i);
      expect(laneService.attach).not.toHaveBeenCalled();
      expect(laneService.adoptAttached).not.toHaveBeenCalled();
    });

    it("lanes.delete runs env teardown and releases the port lease", async () => {
      const lane = {
        id: "lane-1",
        name: "Lane one",
        laneType: "feature",
        worktreePath: "/repo/.ade/worktrees/lane-1",
      };
      // This one has a compose stack to bring down.
      const envInitConfig = {
        dependencies: ["npm install"],
        docker: { composePath: "docker-compose.yml" },
      };
      const cleanupLaneEnvironment = vi.fn(async () => undefined);
      const release = vi.fn();
      laneService.list.mockResolvedValue([lane]);
      laneService.delete.mockImplementation(async (_args: unknown, opts?: { teardownEnv?: () => Promise<void> }) => {
        await opts?.teardownEnv?.();
        return { savedWork: null };
      });
      const withRuntimeCleanup = createSyncRemoteCommandService({
        laneService,
        prService,
        ptyService,
        sessionService,
        fileService,
        gitService,
        diffService,
        agentChatService,
        conflictService,
        projectConfigService: {
          getEffective: vi.fn(() => ({
            laneEnvInit: null,
            laneOverlayPolicies: [],
          })),
        } as any,
        laneEnvironmentService: {
          resolveEnvInitConfig: vi.fn(() => envInitConfig),
          cleanupLaneEnvironment,
        } as any,
        portAllocationService: {
          getLease: vi.fn(() => null),
          release,
        } as any,
        logger: createLogger() as any,
      });

      await withRuntimeCleanup.execute(makePayload("lanes.delete", {
        laneId: "lane-1",
        force: true,
        deleteBranch: false,
      }));

      expect(laneService.list).toHaveBeenCalledWith({ includeStatus: false, includeArchived: true });
      expect(laneService.delete).toHaveBeenCalledWith(
        { laneId: "lane-1", force: true, deleteBranch: false, deleteRemoteBranch: undefined },
        { teardownEnv: expect.any(Function) },
      );
      expect(cleanupLaneEnvironment).toHaveBeenCalledWith(lane, envInitConfig);
      expect(release).toHaveBeenCalledWith("lane-1");

      const checked = { checkedLaneId: "lane-1", keepChats: true, deleteRemoteBranch: true };
      await expect(withRuntimeCleanup.execute(makePayload("lanes.delete", checked))).rejects.toThrow(/confirmed branch/);
      await withRuntimeCleanup.execute(makePayload("lanes.delete", { ...checked, expectedBranchRef: "feature/a" }));
      expect(laneService.delete).toHaveBeenCalledTimes(2);
      expect(laneService.delete).toHaveBeenLastCalledWith(
        expect.objectContaining({ laneId: "lane-1", expectedBranchRef: "feature/a", keepChats: true, deleteRemoteBranch: true }),
        { teardownEnv: expect.any(Function) },
      );

      // Whole-lane Delete Lead requests bind expectedSessionIds strictly through checkedLeadLaneId.
      await expect(withRuntimeCleanup.execute(makePayload("lanes.delete", {
        checkedLaneId: "lane-1", expectedBranchRef: "feature/a", expectedSessionIds: ["s-1"],
      }))).rejects.toThrow(/checkedLeadLaneId/);
      await expect(withRuntimeCleanup.execute(makePayload("lanes.delete", {
        checkedLeadLaneId: "lane-1", laneId: "lane-1", expectedBranchRef: "feature/a", expectedSessionIds: ["s-1"],
      }))).rejects.toThrow(/one laneId/);
      await expect(withRuntimeCleanup.execute(makePayload("lanes.delete", {
        checkedLeadLaneId: "lane-1", expectedBranchRef: "feature/a", expectedSessionIds: ["s-1", ""],
      }))).rejects.toThrow(/valid session IDs/);
      expect(laneService.delete).toHaveBeenCalledTimes(2);

      // A list can remove vanished lanes before the host checks the confirmed roster.
      laneService.list.mockClear();
      laneService.getSummary.mockResolvedValue(lane);
      await withRuntimeCleanup.execute(makePayload("lanes.delete", {
        checkedLeadLaneId: "lane-1", expectedBranchRef: "feature/a", expectedSessionIds: [], keepChats: true,
      }));
      expect(laneService.list).not.toHaveBeenCalled();
      expect(laneService.getSummary).toHaveBeenCalledWith("lane-1", { includeStatus: false });
      expect(laneService.delete).toHaveBeenCalledTimes(3);
      expect(laneService.delete).toHaveBeenLastCalledWith(
        expect.objectContaining({ laneId: "lane-1", expectedBranchRef: "feature/a", expectedSessionIds: [], keepChats: true }),
        { teardownEnv: expect.any(Function) },
      );
      expect(laneService.delete.mock.calls[2]![0]).not.toHaveProperty("checkedLeadLaneId");

      // Multi-branch & branch-mismatch delete args forward cleanly across mobile/web sync RPC.
      await withRuntimeCleanup.execute(makePayload("lanes.delete", {
        laneId: "lane-1",
        allowBranchMismatch: true,
        extraLocalBranches: ["feat/hotfix", "  ", 42],
        extraRemoteBranches: ["feat/hotfix"],
      }));
      expect(laneService.delete).toHaveBeenLastCalledWith(
        expect.objectContaining({
          laneId: "lane-1",
          allowBranchMismatch: true,
          extraLocalBranches: ["feat/hotfix"],
          extraRemoteBranches: ["feat/hotfix"],
        }),
        { teardownEnv: expect.any(Function) },
      );
    });
  });

  // ---------------------------------------------------------------
  // execute: PR commands
  // ---------------------------------------------------------------

  describe("execute — PR commands", () => {

    it.each([
      ["actionJobIds", [101, "bad"]],
      ["checkRunIds", [101, "bad"]],
    ] as const)("prs.rerunChecks rejects invalid %s", async (key, value) => {
      await expect(service.execute(makePayload("prs.rerunChecks", {
        prId: "pr-1",
        [key]: value,
      }))).rejects.toThrow(`prs.rerunChecks requires ${key} to be an array of numbers when provided.`);
    });

    it("prs.getMobileSnapshot is viewer-allowed and returns the aggregated payload", async () => {
      const policy = service.getPolicy("prs.getMobileSnapshot");
      expect(policy).not.toBeNull();
      expect(policy!.viewerAllowed).toBe(true);

      const result = await service.execute(makePayload("prs.getMobileSnapshot")) as Record<string, unknown>;
      expect(prService.getMobileSnapshot).toHaveBeenCalledTimes(1);
      expect(result).toHaveProperty("prs");
      expect(result).toHaveProperty("stacks");
      expect(result).toHaveProperty("capabilities");
      expect(result).toHaveProperty("createCapabilities");
      expect(result).toHaveProperty("live", true);
    });
  });

  // ---------------------------------------------------------------
  // execute: deeplink commands
  // ---------------------------------------------------------------

  describe("execute — deeplink commands", () => {
    function createServiceWithDeeplinkDispatch(
      dispatchDeeplinkUrl?: (url: string) => Promise<{ ok: boolean; message?: string }>,
    ): ReturnType<typeof createSyncRemoteCommandService> {
      return createSyncRemoteCommandService({
        laneService,
        prService,
        ptyService,
        sessionService,
        fileService,
        gitService,
        diffService,
        agentChatService,
        conflictService,
        logger: createLogger() as any,
        dispatchDeeplinkUrl,
      });
    }

    it("deeplinks.open accepts https://ade.app/open URLs and dispatches the original URL", async () => {
      const dispatchDeeplinkUrl = vi.fn(async () => ({ ok: true }));
      const withDispatch = createServiceWithDeeplinkDispatch(dispatchDeeplinkUrl);
      const url = "https://ade.app/open?type=pr&repo=arul28/ADE&number=383";

      const result = await withDispatch.execute(makePayload("deeplinks.open", { url }));

      expect(dispatchDeeplinkUrl).toHaveBeenCalledWith(url);
      expect(result).toEqual({ ok: true });
    });

    it("deeplinks.open rejects unsupported URLs before dispatching", async () => {
      const dispatchDeeplinkUrl = vi.fn(async () => ({ ok: true }));
      const withDispatch = createServiceWithDeeplinkDispatch(dispatchDeeplinkUrl);

      await expect(withDispatch.execute(makePayload("deeplinks.open", {
        url: "https://example.com/open?type=pr&repo=arul28/ADE&number=383",
      }))).rejects.toThrow("Invalid deeplink: unsupported host 'example.com'");

      await expect(withDispatch.execute(makePayload("deeplinks.open", {
        url: "ftp://ade.app/open?type=pr&repo=arul28/ADE&number=383",
      }))).rejects.toThrow("Invalid deeplink: unsupported scheme 'ftp'");

      expect(dispatchDeeplinkUrl).not.toHaveBeenCalled();
    });
  });

  it("rejects an invalid selection before staging or unstaging any part of it", async () => {
    for (const action of ["git.stageAll", "git.unstageAll"]) {
      await expect(service.execute(makePayload(action, {
        laneId: "lane-1",
        paths: ["valid.ts", " "],
      }))).rejects.toThrow(/paths/);
    }
    expect(gitService.stageAll).not.toHaveBeenCalled();
    expect(gitService.unstageAll).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------
  // execute: chat commands
  // ---------------------------------------------------------------

  describe("execute — chat commands", () => {
    it("only lets the live owner continue a kept CLI without replacing its launch settings", async () => {
      const resumeCloudCliSignIn = vi.fn().mockRejectedValue(new Error("Not waiting for sign-in"));
      const commands = createSyncRemoteCommandService({
        laneService, prService, ptyService, sessionService, fileService, gitService, diffService,
        agentChatService, conflictService, logger: createLogger() as any,
        chatLaunchService: { resumeCloudCliSignIn } as any,
      });
      const action = "chat.resumeCloudCliSignIn";
      const ids = { launchId: "launch", laneId: "lane", instanceId: "computer" };
      const owner = { controller: true };
      expect(commands.getPolicy(action)).toMatchObject({ queueable: false, viewerAllowed: false, controllerAllowed: true });
      for (const peer of [
        {}, { ...owner, readOnly: true },
        { ...owner, machineDesktopPeer: { pairingRecord: null, deviceId: null, laneShareGuest: true } },
      ]) {
        await expect(commands.execute(makePayload(action, ids), peer)).rejects.toThrow();
      }
      for (const patch of [{ laneId: " " }, { instanceId: null }, { prompt: "replace" }, { credentialId: "default" }]) {
        await expect(commands.execute(makePayload(action, { ...ids, ...patch }), owner)).rejects.toThrow();
      }
      expect(resumeCloudCliSignIn).not.toHaveBeenCalled();
      await expect(commands.execute(makePayload(action, ids), owner)).rejects.toThrow("Not waiting for sign-in");
      expect(resumeCloudCliSignIn.mock.calls).toEqual([[ids]]);
    });

    it("keeps a CLI handoff's exact payer owner-only, including the capability check", async () => {
      const capabilities = makePayload("chat.getSessionCapabilities", { sessionId: "cli" });
      expect(service.getPolicy("chat.handoff")?.queueable).toBe(false);
      const owner = { controller: true };
      const args = {
        handoffRequestId: "12345678-1234-4321-8910-abcdef012345",
        sourceSessionId: "cli", mode: "fork", targetModelId: "openai/gpt-5.5",
        targetConnection: { harness: "codex", source: "openai", id: "key:openai:default", keyVersion: "a".repeat(32) },
      };
      for (const peer of [{}, { controller: true, readOnly: true }]) {
        await expect(service.execute(capabilities, peer)).resolves.not.toHaveProperty("handoffConnectionSupport");
        await expect(service.execute(makePayload("chat.handoff", args), peer)).rejects.toThrow(/owner/);
      }
      await expect(service.execute(capabilities, owner)).resolves.toMatchObject({ handoffConnectionSupport: 1 });
      for (const extra of [
        { handoffRequestId: undefined }, { handoffRequestId: "not-a-uuid" },
        { targetModelId: " openai/gpt-5.5" }, { credentialId: "default" }, { runtimeActor: { kind: "agent" } },
        { targetPresetId: "connection.invalid" }, { targetConnection: { ...args.targetConnection, keyVersion: undefined } },
      ]) {
        await expect(service.execute(makePayload("chat.handoff", { ...args, ...extra }), owner)).rejects.toThrow();
      }
      expect(agentChatService.handoffSession).not.toHaveBeenCalled();
      await service.execute(makePayload("chat.handoff", args), owner);
      expect(agentChatService.handoffSession).toHaveBeenCalledWith(args);
    });

    it("chat.interruptWithQueueMode preserves the selected stop mode and recovery result", async () => {
      agentChatService.interrupt.mockResolvedValueOnce({
        mode: "stop_and_clear",
        cancelledQueuedCount: 2,
        recoveryId: "recovery-1",
        recoveryExpiresAt: "2026-07-27T12:00:08.000Z",
      });

      const result = await service.execute(makePayload("chat.interruptWithQueueMode", {
        sessionId: "sess-1",
        mode: "stop_and_clear",
      }));

      expect(agentChatService.interrupt).toHaveBeenCalledWith({
        sessionId: "sess-1",
        mode: "stop_and_clear",
      });
      expect(result).toEqual({
        ok: true,
        mode: "stop_and_clear",
        cancelledQueuedCount: 2,
        recoveryId: "recovery-1",
        recoveryExpiresAt: "2026-07-27T12:00:08.000Z",
      });
    });

    it("chat.restoreCancelledQueue validates recovery ids and returns the restore result", async () => {
      agentChatService.restoreCancelledQueue.mockResolvedValueOnce({
        restored: true,
        restoredCount: 2,
      });

      const result = await service.execute(makePayload("chat.restoreCancelledQueue", {
        sessionId: "sess-1",
        recoveryId: "recovery-1",
      }));

      expect(agentChatService.restoreCancelledQueue).toHaveBeenCalledWith({
        sessionId: "sess-1",
        recoveryId: "recovery-1",
      });
      expect(result).toEqual({ ok: true, restored: true, restoredCount: 2 });
      await expect(service.execute(makePayload("chat.restoreCancelledQueue", {
        sessionId: "sess-1",
      }))).rejects.toThrow("chat.restoreCancelledQueue requires recoveryId.");
    });

    it("keeps an OpenCode switch bound to the owner's exact integration, plan and key revision", async () => {
      const owner = { controller: true };
      const update = (args: Record<string, unknown>) => makePayload("chat.updateSession", args);
      const uuid = "12345678-1234-4123-8123-123456789abc";
      const keyVersion = "vault:revision-1";
      const plan = { source: "opencode-go", id: `api:${uuid}`, keyVersion };
      const pick = {
        sessionId: "chat-1", modelId: "opencode/opencode-go/kimi-k2", presetId: null,
        openCodeSelection: plan, connectionKeyVersion: keyVersion,
      };
      const login = {
        sessionId: pick.sessionId, modelId: "opencode/anthropic/claude-sonnet",
        openCodeSelection: { source: "anthropic", id: "account:work" },
      };
      const saved = { sessionId: pick.sessionId, modelId: `opencode/daex-${uuid}/kimi-k2`, connectionKeyVersion: keyVersion };
      for (const peer of [
        {}, { controller: true, readOnly: true },
        { controller: true, machineDesktopPeer: { pairingRecord: null, deviceId: null, laneShareGuest: true } },
      ]) {
        await expect(service.execute(update({ ...login, controller: true }), peer)).rejects.toThrow(/owner/);
      }
      for (const extra of [
        { modelId: undefined }, { modelId: "opencode/opencode/kimi-k2" }, { modelId: ` ${pick.modelId}` },
        { openCodeSelection: undefined }, { connectionKeyVersion: undefined }, { connectionKeyVersion: "vault:revision-2" },
        { connection: { id: "account:work" } }, { presetId: "another" }, { credentialId: "work" },
        { cloudApiKey: "codex" }, { instanceId: "account" }, { model: pick.modelId }, { runtimeActor: { kind: "agent" } },
        { modelId: saved.modelId }, { ...login, connectionKeyVersion: keyVersion },
      ]) {
        await expect(service.execute(update({ ...pick, ...extra }), owner)).rejects.toThrow();
      }
      expect(agentChatService.updateSession).not.toHaveBeenCalled();
      for (const choice of [pick, login, saved]) {
        await service.execute(update(choice), owner);
        expect(agentChatService.updateSession).toHaveBeenLastCalledWith(choice);
      }
    });

    it("preserves the chosen Cloud key revision from model switch through first send", async () => {
      const pick = { sessionId: "chat-1", modelId: "openai/gpt-6.3-astra", presetId: null, cloudApiKey: "codex" };
      const cloudKeyVersion = "vault:" + "a".repeat(64);
      await expect(service.execute(makePayload("chat.updateSession", pick))).rejects.toThrow(/Cloud API key/);
      expect(agentChatService.updateSession).not.toHaveBeenCalled();
      await service.execute(makePayload("chat.updateSession", { ...pick, cloudKeyVersion }));
      expect(agentChatService.updateSession).toHaveBeenCalledWith(expect.objectContaining({ ...pick, cloudKeyVersion }));
      const send = { sessionId: pick.sessionId, text: "Continue", cloudKeyVersion };
      await expect(service.execute(makePayload("chat.send", { ...send, cloudKeyVersion: "" }))).rejects.toThrow(/Cloud API key/);
      expect(agentChatService.sendMessage).not.toHaveBeenCalled();
      await service.execute(makePayload("chat.send", send));
      expect(agentChatService.sendMessage.mock.calls[0]?.[0]).toMatchObject(send);
    });

  });

  // ---------------------------------------------------------------
  // execute: work (session) commands
  // ---------------------------------------------------------------

  describe("execute — work commands", () => {

    it.each([
      {
        name: "keeps the startup command of a shell",
        args: { laneId: "lane-1", title: "Claude login", startupCommand: "claude auth login", toolType: "shell" },
        expected: { laneId: "lane-1", title: "Claude login", startupCommand: "claude auth login", tracked: true, toolType: "shell" },
      },
      {
        name: "allows a shell without a startup command",
        args: { laneId: "lane-1", title: "shell session", toolType: "shell" },
        expected: { laneId: "lane-1", title: "shell session", tracked: true, toolType: "shell" },
      },
    ])("work.runQuickCommand $name", async ({ args, expected }) => {
      await service.execute(makePayload("work.runQuickCommand", args));
      expect(ptyService.create).toHaveBeenCalledWith(expect.objectContaining(expected));
    });

    it("work.runShellBlock starts the chat's terminal with the script as one untouched argument, and validates the rest", async () => {
      const script = "  cat <<'EOF'\n$HOME stays literal\nEOF\n";
      await service.execute(makePayload("work.runShellBlock", {
        laneId: "lane-1",
        chatSessionId: "chat-1",
        title: "cat <<'EOF'",
        command: "bash",
        args: ["-c", script],
      }));
      expect(ptyService.create).toHaveBeenCalledWith(expect.objectContaining({
        laneId: "lane-1",
        chatSessionId: "chat-1",
        command: "bash",
        args: ["-c", script],
        // Pagers off: `git log` must not stop at a prompt nobody sees.
        env: expect.objectContaining({ PAGER: "cat", GIT_PAGER: "cat" }),
        tracked: true,
        toolType: "shell",
      }));

      for (const bad of [
        { args: "-c ls" },
        { args: ["-c", 3] },
        { chatSessionId: undefined },
        // The chat must be in the lane the run's folder comes from.
        { laneId: "lane-2" },
        { args: ["-c", "x".repeat(130_000)] },
        // The cap is bytes: 50,000 three-byte characters are 150,000.
        { args: ["-c", "界".repeat(50_000)] },
      ]) {
        await expect(service.execute(makePayload("work.runShellBlock", {
          laneId: "lane-1", chatSessionId: "chat-1", title: "t", command: "bash", args: ["-c", "ls"], ...bad,
        }))).rejects.toThrow(/work\.runShellBlock/);
      }
      expect(ptyService.create).toHaveBeenCalledTimes(1);
    });

    it("work.startCliSession builds allowlisted provider launch commands", async () => {
      sessionService.get.mockReturnValue({
        id: "pty-1",
        laneId: "lane-1",
        laneName: "Lane",
        ptyId: "pty-1",
        tracked: true,
        pinned: false,
        goal: null,
        toolType: "codex",
        title: "Codex",
        status: "running",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: null,
        exitCode: null,
        transcriptPath: "",
        headShaStart: null,
        headShaEnd: null,
        lastOutputPreview: null,
        summary: null,
        runtimeState: "running",
        resumeCommand: null,
      });
      const result = await service.execute(makePayload("work.startCliSession", {
        laneId: "lane-1",
        provider: "codex",
        permissionMode: "edit",
        initialInput: "fix the tests",
        modelId: "openai/gpt-5.5",
        reasoningEffort: "xhigh",
        fastMode: false,
        cols: 70,
        rows: 24,
      }));
      expect(ptyService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          laneId: "lane-1",
          title: "Fix the tests",
          tracked: true,
          toolType: "codex",
          cols: 70,
          rows: 24,
          command: "codex",
          startupCommand: expect.stringContaining("codex"),
        }),
        { connectionAdmission: expect.objectContaining({ beforeSpawn: expect.any(Function) }) },
      );
      const createCall = ptyService.create.mock.calls.at(-1)?.[0];
      expect(createCall?.args).toEqual(expect.arrayContaining(["--model", "gpt-5.5", "-c", "model_reasoning_effort=\"xhigh\"", "-c", "service_tier=\"default\""]));
      expect(createCall?.args).not.toContain(expect.stringContaining("fix the tests"));
      expect(createCall?.initialInput).toContain("fix the tests");
      expect(createCall?.initialInputDelayMs).toBe(750);
      expect(createCall).not.toHaveProperty("awaitInitialInput");
      expect(ptyService.writeBySessionId).not.toHaveBeenCalled();
      expect(sessionService.updateMeta).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: "pty-1",
        goal: "fix the tests",
        title: "Fix the tests",
      }));
      expect(result).toEqual(expect.objectContaining({
        sessionId: "pty-1",
        ptyId: "pty-proc",
        session: expect.objectContaining({ id: "pty-1" }),
      }));
    });

    // The provider's own mode starts the CLI and rides its resume metadata, so
    // a resumed CLI keeps it. A mode named for another provider is dropped and
    // the start goes on. Devin's Normal beside `plan` starts Normal, with no
    // `/plan` first line.
    // Droid's launch line is sh or PowerShell by OS, so its row checks the
    // settings the create carries, not the line text.
    // Claude's and Muse's prompt rides in argv only off Windows
    // (`promptRidesInArgv`), so their rows match the mode, not the prompt.
    it.each([
      { name: "Droid AGI", start: { provider: "droid", permissionMode: "default", droidPermissionMode: "agi" }, command: null, droidSettings: { interactionMode: "agi", autonomyLevel: "off" }, modes: { droidPermissionMode: "agi" } },
      { name: "Devin Normal beside plan", start: { provider: "devin", permissionMode: "plan", devinPermissionMode: "normal" }, command: /--permission-mode normal -- go$/, droidSettings: null, modes: { devinPermissionMode: "normal" } },
      { name: "Muse read-only beside full-auto", start: { provider: "muse", permissionMode: "full-auto", musePermissionMode: "denyUnmatched" }, command: /--permission-profile :read-only(?:\s|$)/, droidSettings: null, modes: { musePermissionMode: "denyUnmatched" } },
      { name: "a Devin mode on a Claude start", start: { provider: "claude", permissionMode: "default", devinPermissionMode: "bypass" }, command: /--permission-mode default(?:\s|$)/, droidSettings: null, modes: {} },
    ])("work.startCliSession starts and resumes with the provider's own mode: $name", async ({ start, command, droidSettings, modes }) => {
      await service.execute(makePayload("work.startCliSession", {
        laneId: "lane-1",
        initialInput: "go",
        // Resume metadata is kept for a launch that names its account or preset.
        presetId: "preset-1",
        ...start,
      }));

      const call = ptyService.create.mock.calls.at(-1)?.[0];
      if (droidSettings) {
        // The settings ride the create as data, whatever shell the line is for.
        expect(call?.droidSettings).toMatchObject({ sessionDefaultSettings: droidSettings });
      }
      if (command) expect(call?.startupCommand).toMatch(command);
      const launch = call?.resumeMetadata?.launch ?? {};
      const kept = Object.fromEntries(["droidPermissionMode", "musePermissionMode", "devinPermissionMode"]
        .filter((key) => key in launch).map((key) => [key, launch[key]]));
      expect(kept).toEqual(modes);
      expect(launch.permissionMode).toBe(start.permissionMode);
    });

    it("work.startCliSession opens a shell without accepting arbitrary startup commands", async () => {
      const previousShell = process.env.SHELL;
      process.env.SHELL = "/bin/zsh";
      try {
        await service.execute(makePayload("work.startCliSession", {
          laneId: "lane-1",
          provider: "shell",
          startupCommand: "rm -rf nope",
          initialInput: "rm -rf also-nope",
        }));
      } finally {
        if (previousShell == null) delete process.env.SHELL;
        else process.env.SHELL = previousShell;
      }
      expect(ptyService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          laneId: "lane-1",
          title: "Shell",
          toolType: "shell",
        }),
        { connectionAdmission: undefined },
      );
      const call = ptyService.create.mock.calls.at(-1)?.[0];
      expect(call?.command).toBeTruthy();
      expect(call?.args).toEqual(expect.any(Array));
      if (process.platform === "win32") {
        // Windows ignores $SHELL: a PowerShell without the person's profile.
        expect(call?.args).toContain("-NoProfile");
      } else {
        expect(call?.env).toEqual(expect.objectContaining({
          ZDOTDIR: "/var/empty",
        }));
      }
      expect(call).not.toHaveProperty("startupCommand");
      expect(ptyService.writeBySessionId).not.toHaveBeenCalled();
    });

    it("work.startCliSession rejects unknown providers", async () => {
      await expect(service.execute(makePayload("work.startCliSession", {
        laneId: "lane-1",
        provider: "node -e nope",
      }))).rejects.toThrow("work.startCliSession requires provider.");
    });

    it("work.startCliSession rejects unsupported permission/provider combinations", async () => {
      await expect(service.execute(makePayload("work.startCliSession", {
        laneId: "lane-1",
        provider: "claude",
        permissionMode: "config-toml",
      }))).rejects.toThrow("config-toml is only supported for Codex");
      expect(ptyService.create).not.toHaveBeenCalled();
    });

    it("work.startCliSession preserves Claude auto permission mode from mobile", async () => {
      await service.execute(makePayload("work.startCliSession", {
        laneId: "lane-1",
        provider: "claude",
        permissionMode: "auto",
      }));
      const call = ptyService.create.mock.calls.at(-1)?.[0];
      expect(call?.args).toEqual(expect.arrayContaining(["--permission-mode", "auto"]));
      expect(call?.startupCommand).toContain("--permission-mode auto");
    });

    it("preserves remote disableAutomaticApiKey and validates key versions for Grok Build CLI launches", async () => {
      const cloudKeyVersion = "vault:" + "a".repeat(64);
      laneService.getLaneWorktreePath = vi.fn().mockReturnValue("/repo/lane-1");
      agentChatService.reserveNewCliSessionAccount = vi.fn().mockReturnValue({ instanceId: undefined, release: vi.fn() });
      await service.execute(makePayload("work.startCliSession", {
        laneId: "lane-1",
        provider: "grok",
        disableAutomaticApiKey: true,
      }));
      expect(ptyService.create.mock.calls.at(-1)?.[0]?.resumeMetadata).toMatchObject({
        provider: "grok",
        launch: expect.objectContaining({ disableAutomaticApiKey: true }),
      });

      await service.execute(makePayload("chat.launchCli", {
        laneId: "lane-1",
        provider: "grok",
        kickoffPrompt: "Inspect auth",
        disableAutomaticApiKey: true,
      }));
      expect(ptyService.create.mock.calls.at(-1)?.[0]?.resumeMetadata).toMatchObject({
        provider: "grok",
        launch: expect.objectContaining({ disableAutomaticApiKey: true }),
      });

      await expect(service.execute(makePayload("work.startCliSession", {
        laneId: "lane-1",
        provider: "grok",
        disableAutomaticApiKey: true,
        credentialId: "default",
      }))).rejects.toThrow(/Grok Build sign-in or an API key/);
      await expect(service.execute(makePayload("chat.launchCli", {
        laneId: "lane-1",
        provider: "grok",
        kickoffPrompt: "Inspect auth",
        disableAutomaticApiKey: true,
        credentialId: "default",
      }))).rejects.toThrow(/Grok Build sign-in or an API key/);

      await expect(service.execute(makePayload("work.startCliSession", {
        laneId: "lane-1",
        provider: "grok",
        credentialId: "default",
        cloudKeyVersion: "not-a-cloud-version",
      }))).rejects.toThrow(/Cloud API key/);
      await expect(service.execute(makePayload("chat.launchCli", {
        laneId: "lane-1",
        provider: "grok",
        kickoffPrompt: "Inspect auth",
        credentialId: "default",
        cloudKeyVersion: "not-a-cloud-version",
      }))).rejects.toThrow(/Cloud API key/);
      const ptyCallsBeforeMismatch = ptyService.create.mock.calls.length;
      await expect(service.execute(makePayload("chat.launchCli", {
        laneId: "lane-1",
        provider: "grok",
        kickoffPrompt: "Inspect auth",
        credentialId: "default",
        cloudKeyVersion,
      }))).rejects.toThrow(/API key|key/i);
      expect(ptyService.create.mock.calls.length).toBe(ptyCallsBeforeMismatch);

      // Remote CLI parity: signed-out personal Mac adopts saved xAI fallback for owner launches,
      // respects disableAutomaticApiKey and lane .env custom endpoints, and rechecks useWhenSignedOut.
      const apiKeyStore = await import("../ai/apiKeyStore");
      const fallbackVersion = "d".repeat(32);
      let useWhenSignedOut = true;
      const prevCloudId = process.env.DAEX_CLOUD_INSTANCE_ID;
      const prevHostId = process.env.ADE_HOST_INSTANCE_ID;
      const prevGrokHome = process.env.GROK_HOME;
      const prevXai = process.env.XAI_API_KEY;
      const prevCodeXai = process.env.GROK_CODE_XAI_API_KEY;
      const prevGrokAuth = process.env.GROK_AUTH;
      const prevCursorAuth = process.env.CURSOR_AUTH_TOKEN;
      const prevBase = process.env.GROK_XAI_API_BASE_URL;
      process.env.DAEX_CLOUD_INSTANCE_ID = "";
      process.env.ADE_HOST_INSTANCE_ID = "";
      process.env.GROK_HOME = "/tmp/nonexistent-grok-home-parity-test";
      process.env.XAI_API_KEY = "";
      process.env.GROK_CODE_XAI_API_KEY = "";
      process.env.GROK_AUTH = "";
      process.env.CURSOR_AUTH_TOKEN = "";
      process.env.GROK_XAI_API_BASE_URL = "";
      const summarySpy = vi.spyOn(apiKeyStore, "getApiCredentialSummary").mockImplementation((provider) => (
        provider === "xai"
          ? {
              provider: "xai", credentialId: "default", source: "store" as const, label: "xAI",
              createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
              keyVersion: fallbackVersion, useWhenSignedOut,
            }
          : null
      ));
      const keySpy = vi.spyOn(apiKeyStore, "getApiCredentialKey").mockImplementation((provider) => (
        provider === "xai" ? "xai-dummy-remote-key" : null
      ));
      let laneEnv: Record<string, string> = {};
      ptyService.getLaneRuntimeEnv = vi.fn(async () => laneEnv);
      try {
        await service.execute(makePayload("work.startCliSession", {
          laneId: "lane-1",
          provider: "grok",
        }));
        const remoteFallbackCall = ptyService.create.mock.calls.at(-1);
        expect(remoteFallbackCall?.[0]?.resumeMetadata).toMatchObject({ provider: "grok", credentialId: "default" });
        expect(remoteFallbackCall?.[0]?.env?.XAI_API_KEY).toBe("xai-dummy-remote-key");
        expect(remoteFallbackCall?.[1]?.connectionAdmission?.nativeKey).toEqual({
          provider: "grok", credentialId: "default", connectionKeyVersion: fallbackVersion,
        });
        useWhenSignedOut = false;
        expect(() => remoteFallbackCall?.[1]?.connectionAdmission?.recheck()).toThrow(/Automatic use of the xAI key was turned off/);
        useWhenSignedOut = true;

        // Explicit disableAutomaticApiKey never adopts fallback.
        await service.execute(makePayload("work.startCliSession", {
          laneId: "lane-1",
          provider: "grok",
          disableAutomaticApiKey: true,
        }));
        expect(ptyService.create.mock.calls.at(-1)?.[0]?.env?.XAI_API_KEY).toBeUndefined();

        // Lane .env custom endpoint suppresses fallback.
        laneEnv = { GROK_XAI_API_BASE_URL: "https://lane-custom-remote.invalid" };
        await service.execute(makePayload("work.startCliSession", {
          laneId: "lane-1",
          provider: "grok",
        }));
        expect(ptyService.create.mock.calls.at(-1)?.[0]?.env?.XAI_API_KEY).toBeUndefined();
        laneEnv = {};

        // chat.launchCli adopts fallback for person launches and skips for agent launches.
        await service.execute(makePayload("chat.launchCli", {
          laneId: "lane-1",
          provider: "grok",
          kickoffPrompt: "Run check",
        }));
        expect(ptyService.create.mock.calls.at(-1)?.[0]?.env?.XAI_API_KEY).toBe("xai-dummy-remote-key");
      } finally {
        summarySpy.mockRestore();
        keySpy.mockRestore();
        const restore = (k: string, v: string | undefined) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
        restore("DAEX_CLOUD_INSTANCE_ID", prevCloudId);
        restore("ADE_HOST_INSTANCE_ID", prevHostId);
        restore("GROK_HOME", prevGrokHome);
        restore("XAI_API_KEY", prevXai);
        restore("GROK_CODE_XAI_API_KEY", prevCodeXai);
        restore("GROK_AUTH", prevGrokAuth);
        restore("CURSOR_AUTH_TOKEN", prevCursorAuth);
        restore("GROK_XAI_API_BASE_URL", prevBase);
      }
    });

    it("work.stopRuntime disposes pty if session has a ptyId", async () => {
      sessionService.get.mockReturnValue({ ptyId: "pty-42" });
      const result = await service.execute(makePayload("work.stopRuntime", {
        sessionId: "sess-1",
      }));
      expect(sessionService.get).toHaveBeenCalledWith("sess-1");
      expect(ptyService.dispose).toHaveBeenCalledWith({ ptyId: "pty-42", sessionId: "sess-1" });
      expect(result).toEqual({ ok: true });
    });

  });

  // ---------------------------------------------------------------
  // execute: conflict commands
  // ---------------------------------------------------------------

  // ---------------------------------------------------------------
  // execute: args edge cases / parse helpers via execute
  // ---------------------------------------------------------------

  // ---------------------------------------------------------------
  // execute: cto commands
  // ---------------------------------------------------------------

  describe("execute — cto commands", () => {
    it("cto.ensureSession delegates to agentChatService with identityKey=cto", async () => {
      laneService.list.mockResolvedValueOnce([
        { id: "lane-primary", laneType: "primary" },
      ]);
      const result = await service.execute(makePayload("cto.ensureSession", {
        modelId: "claude-opus-4",
        reasoningEffort: "high",
      })) as Record<string, unknown>;
      expect(agentChatService.ensureIdentitySession).toHaveBeenCalledWith({
        identityKey: "cto",
        laneId: "lane-primary",
        modelId: "claude-opus-4",
        reasoningEffort: "high",
        permissionMode: "full-auto",
      });
      expect(agentChatService.getSessionSummary).toHaveBeenCalledWith("chat-identity-1");
      expect(result).toEqual(expect.objectContaining({ sessionId: "chat-1" }));
    });

    it("cto.ensureSession ignores requested lane overrides and still uses primary", async () => {
      laneService.list.mockResolvedValueOnce([
        { id: "lane-primary", laneType: "primary" },
      ]);
      await service.execute(makePayload("cto.ensureSession", { laneId: "lane-explicit" }));
      expect(agentChatService.ensureIdentitySession).toHaveBeenCalledWith({
        identityKey: "cto",
        laneId: "lane-primary",
        modelId: null,
        reasoningEffort: null,
        permissionMode: "full-auto",
      });
    });

    it("cto.ensureSession throws when no lane is available", async () => {
      laneService.list.mockResolvedValueOnce([]);
      await expect(service.execute(makePayload("cto.ensureSession", {})))
        .rejects.toThrow("No primary lane is available to host the CTO chat session.");
    });

    it("cto.ensureSession refuses to fall back to lanes[0] when no primary exists", async () => {
      // Only non-primary lanes are available; identity-pinned sessions must
      // not silently land on a foreign lane via the lanes[0] fallback.
      laneService.list.mockResolvedValueOnce([
        { id: "lane-feature", laneType: "feature" },
        { id: "lane-scratch", laneType: "feature" },
      ]);
      await expect(service.execute(makePayload("cto.ensureSession", {})))
        .rejects.toThrow("No primary lane is available to host the CTO chat session.");
      expect(agentChatService.ensureIdentitySession).not.toHaveBeenCalled();
    });

  });

  // ---------------------------------------------------------------
  // execute: git.getFile (compound parse)
  // ---------------------------------------------------------------

  // ---------------------------------------------------------------
  // execute: prs.refresh
  // ---------------------------------------------------------------

  // ---------------------------------------------------------------
  // execute: lanes.rebase* commands
  // ---------------------------------------------------------------

  // ---------------------------------------------------------------
  // execute: git stash commands
  // ---------------------------------------------------------------

  // ---------------------------------------------------------------
  // execute: chat.approve / chat.respondToInput
  // ---------------------------------------------------------------

  describe("execute — chat approval and input commands", () => {
    it("chat.approve parses sessionId + itemId + decision", async () => {
      const result = await service.execute(makePayload("chat.approve", {
        sessionId: "s1",
        itemId: "item-1",
        decision: "allow",
      }));
      expect(agentChatService.approveToolUse).toHaveBeenCalledWith({
        sessionId: "s1",
        itemId: "item-1",
        decision: "allow",
      });
      expect(result).toEqual({ ok: true });
    });

    it("chat.respondToInput parses sessionId + itemId + answers", async () => {
      const result = await service.execute(makePayload("chat.respondToInput", {
        sessionId: "s1",
        itemId: "item-1",
        answers: { key1: "val1" },
        decision: "submit",
      }));
      expect(agentChatService.respondToInput).toHaveBeenCalledWith({
        sessionId: "s1",
        itemId: "item-1",
        answers: { key1: "val1" },
        decision: "submit",
      });
      expect(result).toEqual({ ok: true });
    });
  });
});
