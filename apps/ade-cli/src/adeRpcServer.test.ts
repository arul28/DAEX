import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAdeRpcRequestHandler,
  createCtoActionCaller,
  _resetGlobalAskUserRateLimit,
  resolveComputerUseOwners,
} from "./adeRpcServer";
import { JsonRpcErrorCode } from "./jsonrpc";
import { USER_BROWSER_ROUTE_PARAM } from "./services/builtInBrowser/userBrowserRouting";
import { createToolHolds } from "./services/workTools/toolHolds";
import { createWorkToolsStateService } from "./services/workTools/workToolsStateService";
import { getSessionInputOrigin } from "../../desktop/src/main/services/chat/sessionInputOrigins";
import { noteExternalChatTurn, setExternalParentRouter } from "../../desktop/src/main/services/chat/externalChats";
import { createRemoteWorkCopyService, remoteWorkLaneIdFor } from "../../desktop/src/main/services/remoteWork/remoteWorkCopyService";
import { setPlatform } from "./adeRpcServer.testEnvironment";

function createRuntime() {
  const operationStart = vi.fn((args: any) => ({ operationId: `op-${args.kind}-${Date.now()}` }));
  const operationFinish = vi.fn();
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-test-"));
  fs.mkdirSync(path.join(projectRoot, ".ade", "orchestrator"), { recursive: true });
  const kv = new Map<string, unknown>();
  const laneRows = [
    {
      id: "lane-1",
      name: "Lane 1",
      laneType: "worktree",
      parentLaneId: null,
      baseRef: "main",
      branchRef: "feature/lane-1",
      worktreePath: path.join(projectRoot, ".ade", "worktrees", "lane-1"),
      archivedAt: null,
      stackDepth: 0,
      status: { dirty: false, ahead: 1, behind: 0 },
      tags: ["auth", "payments"]
    },
    {
      id: "lane-2",
      name: "Lane 2",
      laneType: "worktree",
      parentLaneId: "lane-1",
      baseRef: "feature/lane-1",
      branchRef: "feature/lane-2",
      worktreePath: path.join(projectRoot, ".ade", "worktrees", "lane-2"),
      archivedAt: null,
      stackDepth: 1,
      status: { dirty: true, ahead: 0, behind: 2 },
      tags: ["auth"]
    }
  ];

  const runtime = {
    projectRoot,
    workspaceRoot: projectRoot,
    projectId: "project-1",
    sessionActivityReportingEnabled: true,
    project: { rootPath: projectRoot, displayName: "project", baseRef: "main" },
    paths: {
      adeDir: path.join(projectRoot, ".ade"),
      logsDir: path.join(projectRoot, ".ade", "logs"),
      testLogsDir: path.join(projectRoot, ".ade", "logs", "tests"),
      transcriptsDir: path.join(projectRoot, ".ade", "transcripts"),
      worktreesDir: path.join(projectRoot, ".ade", "worktrees"),
      dbPath: path.join(projectRoot, ".ade", "ade.db")
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    productAnalyticsService: {
      capture: vi.fn(() => ({ accepted: true, reason: "accepted" })),
      captureInternal: vi.fn(() => ({ accepted: true, reason: "accepted" })),
      identifyAccount: vi.fn(() => ({ accepted: true, reason: "accepted" })),
      resetAccountIdentity: vi.fn(() => true),
      getStatus: vi.fn(() => ({ configured: true, enabled: true, effective: true })),
      setEnabled: vi.fn(),
      flush: vi.fn(async () => true),
      shutdown: vi.fn(async () => {}),
    } as any,
    db: {
      getJson: vi.fn((key: string) => (kv.has(key) ? kv.get(key) : null)),
      setJson: vi.fn((key: string, value: unknown) => {
        if (value == null) {
          kv.delete(key);
          return;
        }
        kv.set(key, value);
      }),
      get: vi.fn(() => ({ count: 0 })),
      all: vi.fn(() => []),
      run: vi.fn()
    },
    keybindingsService: {
      get: vi.fn(() => [{ command: "ade.openCommandPalette", binding: "mod+k" }]),
      set: vi.fn((overrides: unknown) => overrides),
    } as any,
    onboardingService: {
      getStatus: vi.fn(() => ({ completedAt: null, dismissedAt: null, freshProject: false })),
      detectDefaults: vi.fn(async () => ({ indicators: [] })),
    } as any,
    automationPlannerService: {
      validateDraft: vi.fn((draft: unknown) => ({ ok: true, draft })),
    } as any,
    githubService: {
      getStatus: vi.fn(async () => ({ tokenStored: false, repo: "owner/repo" })),
      getRepoOrThrow: vi.fn(() => ({ owner: "owner", repo: "repo" })),
      setToken: vi.fn(async () => ({ tokenStored: true })),
      clearToken: vi.fn(async () => ({ tokenStored: false })),
    } as any,
    usageTrackingService: {
      getAdeUsageStats: vi.fn(async () => ({
        generatedAt: "2026-07-09T12:00:00.000Z",
        preset: "7d",
        daily: [],
      })),
      getUsageSnapshot: vi.fn(() => ({ available: true, entries: [] })),
      noteQuotaDemand: vi.fn(() => ({ available: true, entries: [] })),
      forceRefresh: vi.fn(async () => ({ available: true, entries: [] })),
      refreshHistory: vi.fn(async () => ({ available: true, entries: [] })),
      poll: vi.fn(async () => ({ available: true, entries: [] })),
      start: vi.fn(() => {}),
      stop: vi.fn(() => {}),
    } as any,
    storageInsightsService: {
      getSnapshot: vi.fn(async () => ({ generatedAt: "2026-07-12T00:00:00.000Z", categories: [] })),
      cleanupPreview: vi.fn(async () => ({ items: [], totalBytes: 0, blocked: [] })),
      cleanup: vi.fn(async () => ({ removed: [], failed: [], freedBytes: 0 })),
    } as any,
    autoUpdateService: {
      getSnapshot: vi.fn(() => ({ status: "idle", version: null })),
      checkForUpdates: vi.fn(() => {}),
      dismissInstalledNotice: vi.fn(() => {}),
      quitAndInstall: vi.fn(() => false),
    } as any,
    laneService: {
      list: vi.fn(async () => laneRows),
      getCompareBase: vi.fn(() => "main"),
      ensurePrimaryLane: vi.fn(async () => laneRows[0]),
      getPrimaryLane: vi.fn(() => {
        const primary = laneRows.find((row) => row.laneType === "primary");
        return primary ? { laneId: primary.id, worktreePath: primary.worktreePath, branchRef: primary.branchRef } : null;
      }),
      getLaneWorktreePath: vi.fn((laneId: string) => {
        const lane = laneRows.find((row) => row.id === laneId) ?? laneRows[0]!;
        return lane.worktreePath;
      }),
      getLaneBaseAndBranch: vi.fn((laneId: string) => {
        const lane = laneRows.find((row) => row.id === laneId) ?? laneRows[0]!;
        return {
          baseRef: lane.baseRef,
          branchRef: lane.branchRef,
          worktreePath: lane.worktreePath,
          laneType: lane.laneType
        };
      }),
      create: vi.fn(async ({ name }: { name: string }) => ({
        ...laneRows[0],
        id: "lane-new",
        name,
        branchRef: "feature/lane-new",
        worktreePath: "/tmp/project/.ade/worktrees/lane-new"
      })),
      importBranch: vi.fn(async ({ branchRef, name }: { branchRef: string; name?: string }) => ({
        ...laneRows[0],
        id: "lane-imported",
        name: name ?? "Imported lane",
        branchRef,
      })),
      linkLinearIssues: vi.fn((args: { laneId: string; issues: unknown[] }) =>
        args.issues.map((issue, index) => ({ id: `link-${index}`, laneId: args.laneId, issue })),
      ),
      unlinkLinearIssues: vi.fn(() => true),
      attachLinearIssueToSession: vi.fn((args: { chatSessionId: string; issues: unknown[] }) =>
        args.issues.map((issue, index) => ({
          id: `session-link-${index}`,
          chatSessionId: args.chatSessionId,
          issue,
        })),
      ),
      detachLinearIssueFromSession: vi.fn(() => true),
      listLinearIssuesForSession: vi.fn((args: { chatSessionId: string }) => [
        { id: "session-link-0", chatSessionId: args.chatSessionId, issue: { id: "issue-1", identifier: "ENG-1" } },
      ]),
      delete: vi.fn(async () => {})
    },
    sessionService: {
      get: vi.fn(),
      updateMeta: vi.fn(),
      readTranscriptTail: vi.fn(() => ""),
      requestAttention: vi.fn(() => true),
      setSessionActivity: vi.fn(() => true),
      setStatusNote: vi.fn(() => true),
      settleSession: vi.fn(() => true),
      unsettleSession: vi.fn(() => true),
    },
    sessionDeltaService: {
      getSessionDelta: vi.fn((sessionId: string) => ({ sessionId, filesChanged: 2 })),
    },
    operationService: {
      start: operationStart,
      finish: operationFinish,
      list: vi.fn(() => [{ id: "op-1", kind: "git_push", status: "running" }]),
    },
    projectConfigService: {} as any,
    aiIntegrationService: {
      getStatus: vi.fn(async () => ({
        mode: "subscription",
        availableProviders: {
          claude: {
            binary: { present: true, source: "path", path: "/usr/local/bin/claude" },
            auth: { ready: true, mode: "oauth", detail: null },
          },
          codex: true,
          droid: false,
        },
        models: {
          claude: [],
          codex: [],
          droid: [],
        },
        detectedAuth: [
          { type: "cli-subscription", cli: "codex", authenticated: true },
        ],
        providerConnections: {},
        runtimeConnections: {},
        availableModelIds: ["openai/gpt-5.5"],
        opencodeBinaryInstalled: true,
        opencodeBinarySource: "bundled",
        opencodeInventoryError: null,
        opencodeProviders: [],
        apiKeyStore: {
          secureStorageAvailable: true,
          legacyPlaintextDetected: false,
          decryptionFailed: false,
        },
      })),
      getDailyUsageBatch: vi.fn(() => new Map()),
      getFeatureFlag: vi.fn(() => true),
      getDailyBudgetLimit: vi.fn(() => null),
    } as any,
    conflictService: {
      runPrediction: vi.fn(async () => ({ lanes: [], matrix: [], overlaps: [] })),
      getLaneStatus: vi.fn(async ({ laneId }: { laneId: string }) => ({ laneId, status: "merge-ready" })),
      listOverlaps: vi.fn(async () => []),
      rebaseLane: vi.fn(async ({ laneId }: { laneId: string }) => ({ laneId, status: "clean", conflictedFiles: [] }))
    },
    gitService: {
      getConflictState: vi.fn(async () => ({ laneId: "lane-1", kind: null, inProgress: false, conflictedFiles: [], canContinue: false, canAbort: false })),
      stageFile: vi.fn(async () => ({ success: true })),
      stageAll: vi.fn(async () => ({ success: true })),
      unstageFile: vi.fn(async () => ({ success: true })),
      unstageAll: vi.fn(async () => ({ success: true })),
      discardFile: vi.fn(async () => ({ success: true })),
      restoreStagedFile: vi.fn(async () => ({ success: true })),
      commit: vi.fn(async () => ({ success: true })),
      listRecentCommits: vi.fn(async () => [{ sha: "abc123", subject: "test" }]),
      getSyncStatus: vi.fn(async () => ({ ahead: 1, behind: 0, tracking: true })),
      fetch: vi.fn(async () => ({ success: true })),
      pull: vi.fn(async () => ({ success: true })),
      push: vi.fn(async () => ({ success: true })),
      undoLastHeadChange: vi.fn(async () => ({ success: true })),
      redoLastHeadChange: vi.fn(async () => ({ success: true })),
      listBranches: vi.fn(async () => [{ name: "main", current: true, ahead: 0, behind: 0, hasUpstream: true, upstream: "origin/main" }]),
      checkoutBranch: vi.fn(async () => ({ success: true })),
      stashPush: vi.fn(async () => ({ success: true })),
      listStashes: vi.fn(async () => [{ oid: "oid-0", ref: "stash@{0}", createdAt: "2026-04-06T00:00:00.000Z", subject: "test stash" }]),
      stashApply: vi.fn(async () => ({ success: true })),
      stashPop: vi.fn(async () => ({ success: true })),
      stashDrop: vi.fn(async () => ({ success: true })),
      stashClear: vi.fn(async () => ({ success: true })),
    },
    diffService: {
      getChanges: vi.fn(async () => ({ unstaged: [], staged: [] }))
    },
    ptyService: {
      create: vi.fn(async () => ({ ptyId: "pty-1", sessionId: "session-1" })),
      sendToSession: vi.fn(async () => ({
        ptyId: "pty-1",
        sessionId: "session-1",
        pid: 123,
        session: null,
        resumed: false,
        reusedExistingRuntime: true,
      })),
      resumeSession: vi.fn(async () => ({
        ptyId: "pty-1",
        sessionId: "session-1",
        pid: 123,
        session: null,
        resumed: true,
        reusedExistingRuntime: false,
      })),
      dispose: vi.fn(() => ({ disposed: true, reason: "disposed" })),
      disposeWithExitReceipt: vi.fn(async () => ({ disposed: true, reason: "disposed", processTreeExited: true })),
      writeBySessionId: vi.fn((sessionId: string, data: string): boolean => {
        void sessionId;
        void data;
        return true;
      }),
      write: vi.fn(),
      resize: vi.fn(),
      hasLivePty: vi.fn(() => false),
      markSessionAttentionRequested: vi.fn(),
      setSessionRuntimeState: vi.fn(() => true),
      readTranscriptTail: vi.fn(async () => ""),
      list: vi.fn(() => []),
      enrichSessions: vi.fn((sessions: unknown[]) => sessions),
      listTerminals: vi.fn(() => []),
      readTerminal: vi.fn(async () => ({ terminalId: "session-1", data: "", nextSince: 0 })),
      previewTerminal: vi.fn(async () => ({ terminalId: "session-1", session: null, source: "empty", snapshot: null, transcript: null, capturedAt: new Date().toISOString() })),
      writeTerminal: vi.fn(async () => ({ ok: true })),
      resizeTerminal: vi.fn(() => ({ ok: true, cols: 100, rows: 30 })),
      signalTerminal: vi.fn(() => ({ ok: true })),
      activeForChat: vi.fn(() => null),
      reattachChatCli: vi.fn(async () => ({ terminalId: "session-1", ptyId: "pty-1", pid: 123, relaunched: false })),
    },
    testService: {
      run: vi.fn(async () => ({ id: "test-run-1", status: "running" })),
      listRuns: vi.fn(() => [{ id: "test-run-1", status: "running" }]),
      stop: vi.fn(),
      getLogTail: vi.fn(() => "")
    },
    prService: {
      createFromLane: vi.fn(async () => ({
        id: "pr-new",
        laneId: "lane-1",
        repoOwner: "acme",
        repoName: "ade",
        githubPrNumber: 42,
        githubUrl: "https://github.com/acme/ade/pull/42",
        title: "New PR",
        status: "open",
      })),
      getPrHealth: vi.fn(async (prId: string) => ({ prId, healthy: true, checks: "pass", reviews: "approved" })),
      getChecks: vi.fn(async () => [
        {
          name: "ci / unit",
          status: "completed",
          conclusion: "success",
          detailsUrl: "https://example.com/check/1",
          startedAt: null,
          completedAt: null,
        },
      ]),
      getComments: vi.fn(async () => [
        {
          id: "comment-1",
          author: "reviewer",
          authorAvatarUrl: null,
          body: "Please fix the loading state.",
          source: "issue",
          url: "https://example.com/comments/1",
          path: null,
          line: null,
          createdAt: "2026-03-17T19:00:00.000Z",
          updatedAt: "2026-03-17T19:00:00.000Z",
        },
      ]),
      getReviews: vi.fn(async () => [
        {
          reviewer: "reviewer",
          reviewerAvatarUrl: null,
          state: "changes_requested",
          body: "Needs work.",
          submittedAt: "2026-03-17T19:00:00.000Z",
        },
      ]),
      getActionRuns: vi.fn(async () => [
        {
          id: 71,
          name: "CI",
          status: "completed",
          conclusion: "failure",
          headSha: "abc123",
          htmlUrl: "https://example.com/run/71",
          createdAt: "2026-03-17T19:00:00.000Z",
          updatedAt: "2026-03-17T19:10:00.000Z",
          jobs: [
            {
              id: 81,
              name: "test",
              status: "completed",
              conclusion: "failure",
              startedAt: null,
              completedAt: null,
              steps: [
                {
                  name: "vitest",
                  status: "completed",
                  conclusion: "failure",
                  number: 1,
                  startedAt: null,
                  completedAt: null,
                },
              ],
            },
          ],
        },
      ]),
      getReviewThreads: vi.fn(async () => [
        {
          id: "thread-1",
          isResolved: false,
          isOutdated: false,
          path: "src/index.ts",
          line: 12,
          originalLine: 12,
          startLine: null,
          originalStartLine: null,
          diffSide: "RIGHT",
          url: "https://example.com/thread/1",
          createdAt: "2026-03-17T19:00:00.000Z",
          updatedAt: "2026-03-17T19:00:00.000Z",
          comments: [
            {
              id: "thread-comment-1",
              author: "reviewer",
              authorAvatarUrl: null,
              body: "Please handle the loading state.",
              url: "https://example.com/thread-comment/1",
              createdAt: "2026-03-17T19:00:00.000Z",
              updatedAt: "2026-03-17T19:00:00.000Z",
            },
          ],
        },
      ]),
      rerunChecks: vi.fn(async () => undefined),
      replyToReviewThread: vi.fn(async ({ threadId }: { threadId: string }) => ({
        id: "reply-1",
        author: "bot",
        authorAvatarUrl: null,
        body: `Reply to ${threadId}`,
        url: "https://example.com/reply/1",
        createdAt: "2026-03-17T19:00:00.000Z",
        updatedAt: "2026-03-17T19:00:00.000Z",
      })),
      resolveReviewThread: vi.fn(async () => undefined),
      updateTitle: vi.fn(async () => undefined),
      updateBody: vi.fn(async () => undefined),
      addComment: vi.fn(async ({ body }: { body: string }) => ({ id: "comment-new", body })),
    },
    agentChatService: {
      // Nobody picked where device work runs.
      setDevicePickHost: vi.fn(),
      getSessionOrchestrationParentId: vi.fn(() => null),
      getChatDevicePick: vi.fn(() => null),
      // null: no balanced account is picked, so the CLI runs on the machine's own login.
      pickNewCliSessionAccount: vi.fn(() => null),
      listSessions: vi.fn(async () => [
        {
          sessionId: "chat-1",
          laneId: "lane-1",
          title: "CTO Work Chat",
          provider: "codex",
          model: "gpt-5.4-codex",
          status: "idle",
          lastActivityAt: "2026-03-17T19:00:00.000Z",
          createdAt: "2026-03-17T19:00:00.000Z",
        },
      ]),
      getSessionSummary: vi.fn(async (sessionId: string) => ({
        sessionId,
        laneId: "lane-1",
        title: "CTO Work Chat",
        provider: "codex",
        model: "gpt-5.4-codex",
        status: "idle",
        lastActivityAt: "2026-03-17T19:00:00.000Z",
        createdAt: "2026-03-17T19:00:00.000Z",
      })),
      getTurnStatus: vi.fn(async (sessionId: string) => ({
        sessionId,
        phase: "idle",
        activity: "idle",
        live: false,
        hasAsk: false,
        queued: 0,
      })),
      createEventWait: vi.fn(async (args: unknown) => args),
      listEventWaits: vi.fn(() => []),
      cancelEventWait: vi.fn((args: unknown) => args),
      createScheduledWork: vi.fn(async ({ sessionId, cron, runAt, prompt, recurring = true }: {
        sessionId: string;
        cron?: string;
        runAt?: string;
        prompt: string;
        recurring?: boolean;
      }) => ({
        item: {
          id: `action:${sessionId}:schedule-1`,
          sessionId,
          ...(cron ? { cron } : {}),
          ...(runAt ? { nextRunAt: runAt } : {}),
          prompt,
          kind: cron && recurring ? "cron" : "wakeup",
          status: "scheduled",
        },
        timeZone: "America/New_York",
      })),
      listScheduledWork: vi.fn(async ({ sessionId, includeTerminal }: {
        sessionId?: string;
        includeTerminal?: boolean;
      }) => [{
        id: "cron-1",
        sessionId: sessionId ?? "chat-1",
        kind: "cron",
        status: includeTerminal ? "cancelled" : "scheduled",
      }]),
      getScheduledWorkState: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
        sessionId,
        paused: false,
        nextWakeAt: "2026-03-17T20:00:00.000Z",
        items: [],
      })),
      cancelScheduledWork: vi.fn(async ({ sessionId, scheduleId }: {
        sessionId: string;
        scheduleId: string;
      }) => ({
        schedule: { id: scheduleId, sessionId, status: "cancelled" },
        providerCancellationRequested: false,
        providerCancellationConfirmed: true,
      })),
      setScheduledWorkPaused: vi.fn(async ({ sessionId, paused }: {
        sessionId: string;
        paused: boolean;
      }) => ({ sessionId, paused, nextWakeAt: null })),
      resumeUsageLimitNow: vi.fn(async (_args: { sessionId: string }) => ({
        ok: true as const,
        turnId: "turn-resume-1",
      })),
      getChatTranscript: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
        sessionId,
        entries: [{ role: "assistant", text: "hello", timestamp: "2026-03-17T19:00:00.000Z" }],
        truncated: false,
        totalEntries: 1,
      })),
      createSession: vi.fn(async ({ laneId, title }: { laneId: string; title?: string }) => ({
        id: "chat-new",
        laneId,
        provider: "codex",
        model: "gpt-5.4-codex",
        title: title ?? "Codex Chat",
        status: "idle",
        createdAt: "2026-03-17T19:10:00.000Z",
        lastActivityAt: "2026-03-17T19:10:00.000Z",
      })),
      updateSession: vi.fn(async ({ sessionId, title }: { sessionId: string; title?: string | null }) => ({
        id: sessionId,
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4-codex",
        title: title ?? "Updated Chat",
        status: "idle",
        createdAt: "2026-03-17T19:10:00.000Z",
        lastActivityAt: "2026-03-17T19:10:00.000Z",
      })),
      requestChatInput: vi.fn(async () => ({
        decision: "accept",
        answers: { answer: ["yes"] },
        responseText: "yes",
      })),
      sendMessage: vi.fn(async () => {}),
      steer: vi.fn(async () => ({ steerId: "steer-1", queued: false })),
      messageSession: vi.fn(async (args: unknown) => ({
        sessionId: (args as { sessionId?: string }).sessionId ?? "chat-unknown",
        kind: (args as { kind?: string }).kind ?? "auto",
        routedAction: "sendMessage",
        statusBefore: "idle",
        awaitingInputBefore: false,
        delivery: "sent",
      })),
      interrupt: vi.fn(async ({ mode = "stop_and_clear" }: { mode?: string }) => ({
        mode,
        cancelledQueuedCount: mode === "stop_and_clear" ? 2 : 0,
      })),
      restoreCancelledQueue: vi.fn(async ({ recoveryId }: { recoveryId: string }) => ({
        restored: recoveryId === "recovery-1",
        restoredCount: recoveryId === "recovery-1" ? 2 : 0,
      })),
      restartSession: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
        sessionId,
        restarted: true,
        stoppedTurn: false,
        backgroundJobsStopped: 0,
      })),
      holdBackgroundWork: vi.fn(async () => ({ held: [], nativeWake: true, message: "ok" })),
      armWait: vi.fn(async (args: Record<string, unknown>) => ({ id: "waiter-1", ...args })),
      resumeSession: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
        id: sessionId,
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4-codex",
        status: "idle",
        createdAt: "2026-03-17T19:10:00.000Z",
        lastActivityAt: "2026-03-17T19:10:00.000Z",
      })),
      dispose: vi.fn(async () => {}),
      ensureIdentitySession: vi.fn(async ({ laneId }: { laneId: string }) => ({
        id: "cto-session",
        laneId,
        provider: "codex",
        model: "gpt-5.4-codex",
        status: "idle",
        createdAt: "2026-03-17T19:10:00.000Z",
        lastActivityAt: "2026-03-17T19:10:00.000Z",
      })),
    } as any,
    fileService: null,
    ctoMemoryService: {
      getSnapshot: vi.fn(() => ({
        memory: "- a fact\n",
        updatedAt: "2026-07-04T09:00:00.000Z",
      })),
    } as any,
    ctoStateService: {
      updateIdentity: vi.fn((patch: Record<string, unknown>) => patch),
      getIdentity: vi.fn(() => ({
        name: "CTO",
        version: 1,
        persona: "test",
        modelPreferences: { provider: "codex", model: "gpt-5.4-codex", modelId: "openai/gpt-5.4-codex" },
        updatedAt: new Date().toISOString()
      })),
      getSnapshot: vi.fn((recentLimit = 10) => ({
        identity: {
          name: "CTO",
          version: 1,
          persona: "test",
          modelPreferences: { provider: "claude", model: "sonnet" },
          updatedAt: new Date().toISOString()
        },
        recentSessions: Array.from({ length: recentLimit }, (_, index) => ({
          id: `session-${index + 1}`,
          sessionId: `chat-${index + 1}`,
          summary: `summary-${index + 1}`,
          startedAt: "2026-03-17T19:00:00.000Z",
          endedAt: null,
          provider: "codex",
          modelId: "gpt-5.4-codex",
          capabilityMode: "full_tooling",
          createdAt: "2026-03-17T19:00:00.000Z",
          prevHash: null,
        })),
      })),
    } as any,
    linearCredentialService: {
      getStatus: vi.fn(() => ({
        tokenStored: true,
        authMode: "manual",
        tokenExpiresAt: null,
        refreshTokenStored: false,
        oauthConfigured: true,
      })),
    } as any,
    linearIssueTracker: {
      getConnectionStatus: vi.fn(async () => ({
        connected: true,
        viewerId: "user-1",
        viewerName: "Arul",
        message: null,
      })),
      getQuickView: vi.fn(async (connection: unknown) => ({
        connection,
        organization: {
          id: "org-1",
          name: "ADE",
          urlKey: "ade",
          logoUrl: null,
          gitBranchFormat: null,
          createdIssueCount: 12,
          roadmapEnabled: true,
          customersEnabled: false,
          releasesEnabled: false,
        },
        viewer: {
          id: "user-1",
          name: "Arul",
          displayName: "Arul",
          email: "arul@example.com",
          avatarUrl: null,
          admin: true,
          guest: false,
          url: null,
        },
        projects: [],
        teams: [],
        assignedIssues: [],
        recentIssues: [],
        fetchedAt: "2026-03-17T19:11:00.000Z",
        sdk: { packageName: "@linear/sdk", surfaces: ["viewer", "organization"] },
      })),
      fetchIssueById: vi.fn(async (issueId: string) => ({
        id: issueId,
        identifier: "LIN-1",
        title: "Issue",
        description: "Desc",
        url: "https://linear.app/issue/LIN-1",
        projectSlug: "proj",
        stateName: "Todo",
        priorityLabel: "normal",
        labels: [],
        assigneeName: null,
      })),
      runGraphQL: vi.fn(async (args: unknown) => ({ viewer: { id: "user-1" }, _args: args })),
      createComment: vi.fn(async () => ({ id: "comment-1" })),
      fetchWorkflowStates: vi.fn(async () => [{ id: "state-done", name: "Done" }]),
      updateIssueState: vi.fn(async () => {}),
      listProjects: vi.fn(async () => [{ id: "proj-1", name: "ADE", slug: "ade", teamName: "ADE", teamKey: "ADE" }]),
      listUsers: vi.fn(async () => [{ id: "user-1", name: "Arul", displayName: "Arul" }]),
      listWorkflowStates: vi.fn(async () => [{ id: "state-1", name: "Todo", type: "unstarted", teamId: "team-1", teamKey: "ADE" }]),
      searchIssues: vi.fn(async (query: any) => ({
        issues: [{ id: "issue-1", identifier: "ADE-123", title: "Test", _query: query }],
        pageInfo: { hasNextPage: false, endCursor: null },
      })),
      fetchIssueComments: vi.fn(async (issueId: string) => [
        { id: "comment-1", body: "First comment", createdAt: "2026-03-17T19:00:00.000Z", userName: "arul", userDisplayName: "Arul" },
      ]),
    } as any,
    computerUseArtifactBrokerService: {
      getBackendStatus: vi.fn(() => ({ backends: [] })),
      listArtifacts: vi.fn(() => []),
      resolveArtifactFilePath: vi.fn(() => null),
      // One spy for both doors: attaches use the async ingest.
      ...(() => {
        const ingest = vi.fn(() => ({ artifacts: [] }));
        return { ingest, ingestAsync: ingest };
      })(),
      readArtifactPreview: vi.fn(async () => "data:image/png;base64,AAAA"),
    } as any,
    eventBuffer: {
      push: vi.fn(),
      drain: vi.fn((cursor: number, limit?: number) => ({
        events: [
          { id: cursor + 1, timestamp: new Date().toISOString(), category: "orchestrator", payload: { type: "test" } }
        ],
        nextCursor: cursor + 1,
        hasMore: false,
        eventEpoch: "test-event-epoch",
      })),
      epoch: vi.fn(() => "test-event-epoch"),
      size: vi.fn(() => 1)
    } as any,
    dispose: vi.fn()
  } as any;

  return {
    runtime,
    operationStart,
    operationFinish
  };
}

async function initialize(
  handler: ReturnType<typeof createAdeRpcRequestHandler>,
  identity?: Record<string, unknown>,
  params: Record<string, unknown> = {},
) {
  const requestedRole = typeof identity?.role === "string" ? identity.role : null;
  const validRole = requestedRole === "cto"
    || requestedRole === "agent"
    || requestedRole === "external"
    || requestedRole === "evaluator";
  const previousRole = process.env.ADE_DEFAULT_ROLE;
  if (validRole && requestedRole) {
    process.env.ADE_DEFAULT_ROLE = requestedRole;
  }
  try {
    await handler({
      jsonrpc: "2.0",
      id: 1,
      method: "ade/initialize",
      params: identity ? { ...params, identity } : params,
    });
  } finally {
    if (validRole) {
      if (previousRole != null) {
        process.env.ADE_DEFAULT_ROLE = previousRole;
      } else {
        delete process.env.ADE_DEFAULT_ROLE;
      }
    }
  }
}

async function callTool(
  handler: ReturnType<typeof createAdeRpcRequestHandler>,
  name: string,
  argumentsPayload: Record<string, unknown>
): Promise<any> {
  const result = await handler({
    jsonrpc: "2.0",
    id: 2,
    method: "ade/actions/call",
    params: {
      name,
      arguments: argumentsPayload
    }
  });
  if (
    result
    && typeof result === "object"
    && !Array.isArray(result)
    && (result as { ok?: unknown }).ok === false
  ) {
    return {
      isError: true,
      structuredContent: result,
      error: (result as { error?: unknown }).error,
    };
  }
  return {
    structuredContent: result,
    ...(result && typeof result === "object" && !Array.isArray(result) ? result : {}),
  };
}

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(vars)) {
    previous.set(key, process.env[key]);
    if (value == null) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  try {
    return await fn();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value == null) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

describe("adeRpcServer", () => {

  it("stops the file watches a connection still holds when that connection closes", async () => {
    const { runtime } = createRuntime();
    runtime.fileService = {
      watchWorkspace: vi.fn(async () => undefined),
      stopWatching: vi.fn(),
    } as any;
    const handler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
    await initialize(handler, { role: "cto" });
    const fileAction = async (action: string, args: Record<string, unknown>) => {
      const result = await callTool(handler, "run_ade_action", { domain: "file", action, args });
      expect(result?.isError, `setup: file.${action} ran`).toBeUndefined();
    };

    await fileAction("watchWorkspace", { workspaceId: "ws-1", __adeRuntimeClientId: 7 });
    await fileAction("watchWorkspace", { workspaceId: "ws-1", __adeRuntimeClientId: 7 });
    await fileAction("watchWorkspace", { workspaceId: "ws-2", includeIgnored: true, __adeRuntimeClientId: 9 });
    await fileAction("stopWatching", { workspaceId: "ws-1", __adeRuntimeClientId: 7 });
    expect(runtime.fileService.stopWatching).toHaveBeenCalledTimes(1);

    handler.dispose();

    // One watch of ws-1 was already stopped by its client; the other two references are released.
    const stops = runtime.fileService.stopWatching.mock.calls.slice(1);
    expect(stops).toHaveLength(2);
    expect(stops).toContainEqual([expect.objectContaining({ workspaceId: "ws-1" }), 7]);
    expect(stops).toContainEqual([expect.objectContaining({ workspaceId: "ws-2", includeIgnored: true }), 9]);

    // A closed connection owes nothing more.
    handler.dispose();
    expect(runtime.fileService.stopWatching).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["running", { status: "in_progress", conclusion: null }, { headSha: "head", checksStatus: "passing" }, "pending"],
    ["green", { status: "completed", conclusion: "success" }, { headSha: "head", checksStatus: "passing" }, "passing"],
    ["green", { status: "completed", conclusion: "success" }, { headSha: "head", checksStatus: "not_run" }, "not_run"],
    ["green", { status: "completed", conclusion: "success" }, { headSha: "earlier", checksStatus: "passing" }, "pending"],
    ["green", { status: "completed", conclusion: "success" }, { headSha: "head", checksStatus: "passing", checksUnread: true }, "pending"],
    ["green", { status: "completed", conclusion: "success" }, null, "pending"],
  ])("pr_get_checks: %s rows %o with the status %o answer %s", async (_rows, check, status, expected) => {
    const { runtime } = createRuntime();
    Object.assign(runtime.prService, { getHeadChecks: async () => ({ headSha: "head", checks: [{ name: "ci", ...check }] }), getStatus: async () => status ?? Promise.reject(new Error("no answer")) });
    const handler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
    await initialize(handler, { role: "cto" });
    expect((await callTool(handler, "pr_get_checks", { prId: "pr-1" })).checksStatus).toBe(expected);
  });

  it("never reports unreadable review threads as none, and lists outdated open threads", async () => {
    const { runtime } = createRuntime();
    const handler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
    await initialize(handler, { role: "cto" });
    const thread = (id: string, isResolved: boolean, isOutdated: boolean) => ({
      id, isResolved, isOutdated, path: "src/a.ts", line: 1, originalLine: 1, startLine: null, originalStartLine: null,
      diffSide: "RIGHT", url: null, createdAt: null, updatedAt: null,
      comments: [{ id: `${id}-c`, author: "bot", authorAvatarUrl: null, body: "fix", url: null, createdAt: null, updatedAt: null }],
    });

    runtime.prService.getReviewThreads = vi.fn(async () => [
      thread("current", false, false),
      thread("outdated", false, true),
      thread("done", true, false),
    ]);
    const read = await callTool(handler, "pr_get_review_comments", { prId: "pr-1" });
    // GitHub keeps an outdated unresolved thread blocking the merge, so it must be resolvable from here.
    expect(read.reviewThreads.map((entry: { id: string }) => entry.id)).toEqual(["current", "outdated"]);
    expect(read.summary.actionableReviewThreadCount).toBe(2);
    expect(read.summary.outdatedReviewThreadCount).toBe(1);

    const resetAtMs = Date.parse("2026-12-10T12:00:00.000Z");
    runtime.prService.getReviewThreads = vi.fn(async () => {
      throw Object.assign(new Error("API rate limit already exceeded"), {
        authFailure: { kind: "rate_limited" },
        rateLimitResetAtMs: resetAtMs,
      });
    });
    const refused = await callTool(handler, "pr_get_review_comments", { prId: "pr-1" });
    expect(refused.reviewThreadsUnavailable).toContain("rate limit");
    expect(refused.reviewThreadsRateLimited).toBe(true);
    expect(refused.reviewThreadsRetryAt).toBe("2026-12-10T12:00:00.000Z");
    // Unknown is not zero: a count of 0 would read as "no open threads".
    expect(refused.summary.actionableReviewThreadCount).toBeNull();
  });

  it("hides direct PTY RPC methods from external sessions", async () => {
    const { runtime } = createRuntime();
    const handler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
    await initialize(handler, { role: "external" });

    const blocked = [
      {
        method: "pty.create",
        params: { args: { laneId: "lane-1", title: "Claude", cols: 120, rows: 40 } },
        spy: runtime.ptyService.create,
      },
      {
        method: "pty.sendToSession",
        params: { args: { sessionId: "session-1", text: "continue" } },
        spy: runtime.ptyService.sendToSession,
      },
      {
        method: "pty.resumeSession",
        params: { args: { sessionId: "session-1" } },
        spy: runtime.ptyService.resumeSession,
      },
      { method: "pty.write", params: { args: { ptyId: "pty-1", data: "x" } }, spy: runtime.ptyService.write },
      { method: "pty.resize", params: { args: { ptyId: "pty-1", cols: 100, rows: 30 } }, spy: runtime.ptyService.resize },
      { method: "pty.dispose", params: { args: { ptyId: "pty-1", sessionId: "session-1" } }, spy: runtime.ptyService.dispose },
      { method: "pty.list", params: { args: { laneId: "lane-1", limit: 20 } }, spy: runtime.ptyService.list },
    ] as const;

    for (const [index, rpc] of blocked.entries()) {
      await expect(handler({
        jsonrpc: "2.0",
        id: 2 + index,
        method: rpc.method,
        params: rpc.params,
      })).rejects.toMatchObject({ code: JsonRpcErrorCode.methodNotFound });
      expect(rpc.spy).not.toHaveBeenCalled();
    }
  });

  it("scopes direct PTY RPC methods to the caller terminal context", async () => {
    const { runtime } = createRuntime();
    const handler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
    const owned = {
      id: "owned-session",
      laneId: "lane-1",
      ptyId: "pty-owned",
      status: "running",
      ownerPid: 12_345,
      chatSessionId: null,
    };
    const peer = {
      id: "peer-session",
      laneId: "lane-2",
      ptyId: "pty-peer",
      status: "running",
      ownerPid: 54_321,
      chatSessionId: null,
    };
    // A shell a chat on another machine started here: in the caller's lane, but that chat's alone.
    const foreign = {
      id: "foreign-session",
      laneId: "lane-1",
      ptyId: "pty-foreign",
      status: "running",
      ownerPid: 54_322,
      chatSessionId: "remote:mac-mini:chat-9",
    };
    const auth = { ...owned, id: "private-login", ptyId: "private-pty", authOnly: true };
    runtime.sessionService.get.mockImplementation((sessionId: string) => {
      if (sessionId === auth.id) return auth;
      if (sessionId === owned.id) return owned;
      if (sessionId === peer.id) return peer;
      if (sessionId === foreign.id) return foreign;
      return null;
    });
    // Started before the newest 200 sessions, so a page that names no limit leaves it out, as the service's does.
    const long = { ...owned, id: "long-session", ptyId: "pty-long", chatSessionId: owned.id };
    runtime.ptyService.list.mockImplementation((args: { laneId?: string; limit?: number | null } = {}) =>
      [owned, peer, foreign, auth, ...(args.limit === null ? [long] : [])].filter((session) => !args.laneId || session.laneId === args.laneId));
    await initialize(handler, { role: "agent", chatSessionId: owned.id });

    await expect(handler({ jsonrpc: "2.0", id: 2, method: "pty.list", params: { args: {} } })).resolves.toEqual({ sessions: [owned] });

    await expect(handler({
      jsonrpc: "2.0",
      id: 3,
      method: "pty.list",
      params: { args: { laneId: peer.laneId } },
    })).rejects.toMatchObject({ code: JsonRpcErrorCode.policyDenied });

    await expect(handler({
      jsonrpc: "2.0",
      id: 4,
      method: "pty.create",
      params: { args: { laneId: peer.laneId, title: "Peer", cols: 120, rows: 40 } },
    })).rejects.toMatchObject({ code: JsonRpcErrorCode.policyDenied });

    await expect(handler({
      jsonrpc: "2.0",
      id: 5,
      method: "pty.sendToSession",
      params: { args: { sessionId: peer.id, text: "continue" } },
    })).rejects.toMatchObject({ code: JsonRpcErrorCode.policyDenied });

    await expect(handler({
      jsonrpc: "2.0",
      id: 6,
      method: "pty.resumeSession",
      params: { args: { sessionId: peer.id } },
    })).rejects.toMatchObject({ code: JsonRpcErrorCode.policyDenied });

    for (const [method, args, message] of [
      ["pty.write", { ptyId: auth.ptyId, data: "x" }, "limited to the caller's own"],
      ["pty.sendToSession", { sessionId: auth.id, text: "x" }, "limited to the caller's own"],
      ["pty.write", { ptyId: peer.ptyId, data: "x" }, "limited to the caller's own"],
      ["pty.resize", { ptyId: peer.ptyId, cols: 100, rows: 30 }, "limited to the caller's own"],
      ["pty.dispose", { ptyId: peer.ptyId, sessionId: owned.id }, "limited to the caller's own"],
      ["pty.write", { ptyId: foreign.ptyId, data: "x" }, "limited to the caller's own"],
      ["pty.write", { ptyId: "pty-ended", data: "x" }, "may have ended already"],
    ] as const) {
      await expect(handler({ jsonrpc: "2.0", id: 7, method, params: { args } }))
        .rejects.toMatchObject({ code: JsonRpcErrorCode.policyDenied, message: expect.stringContaining(message) });
    }

    await expect(handler({ jsonrpc: "2.0", id: 7, method: "pty.dispose", params: { args: { ptyId: "pty-ended" } } })).resolves.toEqual({ disposed: true, alreadyExited: true });
    await expect(handler({ jsonrpc: "2.0", id: 71, method: "pty.dispose", params: { args: { ptyId: "pty-ended", confirmProcessExit: true } } })).resolves.toEqual({ disposed: true, reason: "disposed", processTreeExited: true });
    expect(runtime.ptyService.disposeWithExitReceipt).toHaveBeenCalledWith(expect.objectContaining({ ptyId: "pty-ended", confirmProcessExit: true }));

    expect(runtime.ptyService.create).not.toHaveBeenCalled();
    expect(runtime.ptyService.sendToSession).not.toHaveBeenCalled();
    expect(runtime.ptyService.resumeSession).not.toHaveBeenCalled();
    expect(runtime.ptyService.write).not.toHaveBeenCalled();
    expect(runtime.ptyService.resize).not.toHaveBeenCalled();
    expect(runtime.ptyService.dispose).not.toHaveBeenCalled();

    await handler({ jsonrpc: "2.0", id: 8, method: "pty.dispose", params: { args: { ptyId: long.ptyId } } });
    expect(runtime.ptyService.dispose).toHaveBeenCalledWith(expect.objectContaining({ ptyId: long.ptyId }));
  });

  it("exposes the Pi sign-in actions through ade actions, with the write half gated on cto", async () => {
    // The CLI has no typed `pi login` command, so `ade actions run ai.piLogin*`
    // is the only path to it. That makes these four names part of the CLI's
    // contract: if the registry stops resolving them the escape hatch is gone.
    const { runtime } = createRuntime();

    const agentHandler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
    await initialize(agentHandler, { role: "agent" });
    const agentActions = await callTool(agentHandler, "list_ade_actions", { domain: "ai" });
    const agentNames = agentActions.structuredContent.actions.map(
      (entry: { name: string }) => entry.name,
    );
    expect(agentNames).toContain("ai.piLoginProviders");
    expect(agentNames).not.toContain("ai.piLoginStart");

    // Rejected on the role gate, before the service is reached — an agent can
    // never spawn a Pi worker waiting on a human that is not there.
    const denied = await callTool(agentHandler, "run_ade_action", {
      domain: "ai",
      action: "piLoginStart",
      args: { providerId: "anthropic" },
    });
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied.error)).toMatch(/elevated role/i);

    const ctoHandler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
    await initialize(ctoHandler, { callerId: "cto-1", role: "cto" });
    const ctoNames = (await callTool(ctoHandler, "list_ade_actions", { domain: "ai" }))
      .structuredContent.actions.map((entry: { name: string }) => entry.name);
    expect(ctoNames).toEqual(
      expect.arrayContaining([
        "ai.piLoginProviders",
        "ai.piLoginStart",
        "ai.piLoginSubmit",
        "ai.piLoginCancel",
      ]),
    );
  });

  it("rejects app/navigate file targets that are not repo-relative", async () => {
    const { runtime } = createRuntime();
    const navigate = vi.fn(async (_args?: Record<string, unknown>) => ({ ok: true, mode: "desktop", windowId: 7 }));
    runtime.appNavigationService = { navigate };
    const handler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
    await initialize(handler, { role: "cto" });

    // Traversal, absolute paths, and drive letters must never reach the
    // renderer's path composition — the RPC path bypasses parseDeeplink.
    for (const path of ["../../.ssh/config", "/etc/passwd", "C:/windows/system32", "src/../../secret"]) {
      await expect(handler({
        jsonrpc: "2.0",
        id: 3,
        method: "app/navigate",
        params: { source: "cli", target: { kind: "file", path } },
      })).rejects.toMatchObject({
        code: JsonRpcErrorCode.invalidParams,
        message: "app/navigate target 'file' requires a repo-relative path.",
      });
    }
    expect(navigate).not.toHaveBeenCalled();

    // A valid repo-relative path still routes through.
    const ok = await handler({
      jsonrpc: "2.0",
      id: 4,
      method: "app/navigate",
      params: { source: "cli", target: { kind: "file", path: "src/app.ts", line: 3 } },
    });
    expect(ok).toBeTruthy();
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith({
      source: "cli",
      target: { kind: "file", path: "src/app.ts", line: 3 },
    });
  });

  it("treats requested privileged roles as external without trusted env identity", async () => {
    const { runtime } = createRuntime();
    const handler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
    const previousRole = process.env.ADE_DEFAULT_ROLE;
    delete process.env.ADE_DEFAULT_ROLE;
    try {
      await handler({
        jsonrpc: "2.0",
        id: 1,
        method: "ade/initialize",
        params: {
          identity: {
            callerId: "rogue-client",
            role: "agent",
          },
        },
      });
      const result = (await handler({ jsonrpc: "2.0", id: 3, method: "ade/actions/list" })) as any;

      const names = (result.actions ?? []).map((tool: any) => tool.name);
      expect(names).not.toContain("spawn_worker");
      expect(names).not.toContain("get_cto_state");
      expect(names).not.toContain("get_environment_info");
      expect(names).not.toContain("launch_app");
      expect(names).not.toContain("interact_gui");
      expect(names).not.toContain("screenshot_environment");
      expect(names).not.toContain("record_environment");

      const denied = await callTool(handler, "screenshot_environment", {});
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied.error ?? denied.structuredContent ?? {})).toContain(
        "Unsupported tool: screenshot_environment",
      );
      const environmentDenied = await callTool(handler, "get_environment_info", {});
      expect(environmentDenied.isError).toBe(true);
      expect(JSON.stringify(environmentDenied.error ?? environmentDenied.structuredContent ?? {})).toContain(
        "Unsupported tool: get_environment_info",
      );
    } finally {
      if (previousRole == null) delete process.env.ADE_DEFAULT_ROLE;
      else process.env.ADE_DEFAULT_ROLE = previousRole;
    }
  });

  it("allows trusted runtimes to serve lower-privilege requested roles", async () => {
    await withEnv({ ADE_DEFAULT_ROLE: "cto" }, async () => {
      const { runtime } = createRuntime();
      const handler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });

      await handler({
        jsonrpc: "2.0",
        id: 1,
        method: "ade/initialize",
        params: {
          identity: {
            callerId: "agent-client",
            role: "agent",
          },
        },
      });
      const result = (await handler({ jsonrpc: "2.0", id: 3, method: "ade/actions/list" })) as any;

      const names = (result.actions ?? []).map((tool: any) => tool.name);
      expect(names).toContain("spawn_agent");
      expect(names).not.toContain("get_cto_state");
      expect(names).not.toContain("getLinearSyncDashboard");
    });
  });

  it("scopes proof lifecycle tools to the authenticated chat and lane owners", async () => {
    const fixture = createRuntime();
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    fixture.runtime.sessionService.get.mockReturnValue({ id: "chat-1", laneId: "lane-1" } as any);
    const owned = {
      id: "owned-proof",
      laneId: "lane-1",
      links: [],
    };
    const foreign = {
      id: "foreign-proof",
      links: [{ ownerKind: "chat_session", ownerId: "chat-2" }],
    };
    fixture.runtime.computerUseArtifactBrokerService.listArtifacts.mockImplementation((args: any) => {
      if (args.artifactId === owned.id) return [owned];
      if (args.artifactId === foreign.id) return [foreign];
      if (args.ownerKind === "chat_session" && args.ownerId === "chat-1") return [owned];
      return [];
    });
    fixture.runtime.computerUseArtifactBrokerService.deleteArtifacts = vi.fn(() => ({
      deleted: [],
      missing: [],
      failed: [],
      freedBytes: 0,
    }));
    fixture.runtime.computerUseArtifactBrokerService.listBrokenArtifacts = vi.fn(() => [
      { artifactId: owned.id },
      { artifactId: foreign.id },
    ]);
    fixture.runtime.computerUseArtifactBrokerService.recoverArtifact = vi.fn();
    await initialize(handler, {
      callerId: "chat-1",
      role: "agent",
      chatSessionId: "chat-1",
    });

    const foreignOwnerIngest = await callTool(handler, "ingest_computer_use_artifacts", {
      backendStyle: "manual",
      backendName: "ade-cli",
      inputs: [{ kind: "screenshot", title: "Foreign owner", path: "proof.png" }],
      owners: [{ kind: "chat_session", id: "chat-2" }],
    });
    expect(foreignOwnerIngest.isError).toBe(true);
    expect(fixture.runtime.computerUseArtifactBrokerService.ingest).not.toHaveBeenCalled();

    await callTool(handler, "ingest_computer_use_artifacts", {
      backendStyle: "manual",
      backendName: "ade-cli",
      inputs: [{ kind: "screenshot", title: "Published proof", path: "proof.png" }],
      owners: [{ kind: "github_pr", id: "https://github.com/arul28/ADE/pull/933" }],
    });
    expect(fixture.runtime.computerUseArtifactBrokerService.ingest).toHaveBeenCalledTimes(1);

    const listed = await callTool(handler, "list_computer_use_artifacts", {});
    expect(listed.structuredContent.artifacts).toEqual([owned]);
    // This tool lists PROOF. A scene still is the picture a generated view left
    // behind, already shown inline in the transcript that drew it, so it is not
    // an answer to "what evidence exists".
    expect(fixture.runtime.computerUseArtifactBrokerService.listArtifacts)
      .toHaveBeenCalledWith(expect.objectContaining({ excludeMetadataKind: "scene_still" }));

    const foreignList = await callTool(handler, "list_computer_use_artifacts", {
      ownerKind: "chat_session",
      ownerId: "chat-2",
    });
    expect(foreignList.isError).toBe(true);

    const foreignDelete = await callTool(handler, "delete_computer_use_artifacts", {
      artifactId: foreign.id,
    });
    expect(foreignDelete.isError).toBe(true);
    expect(fixture.runtime.computerUseArtifactBrokerService.deleteArtifacts).not.toHaveBeenCalled();

    await callTool(handler, "delete_computer_use_artifacts", { artifactId: owned.id });
    expect(fixture.runtime.computerUseArtifactBrokerService.deleteArtifacts).toHaveBeenCalledWith({
      artifactIds: [owned.id],
    });

    fixture.runtime.computerUseArtifactBrokerService.listArtifacts.mockClear();
    const broken = await callTool(handler, "list_broken_computer_use_artifacts", { limit: 10 });
    expect(broken.structuredContent.broken).toEqual([{ artifactId: owned.id }]);
    expect(fixture.runtime.computerUseArtifactBrokerService.listArtifacts).toHaveBeenCalledTimes(2);

    fixture.runtime.computerUseArtifactBrokerService.listArtifacts.mockClear();
    fixture.runtime.computerUseArtifactBrokerService.deleteArtifacts.mockClear();
    await callTool(handler, "prune_broken_computer_use_artifacts", {});
    expect(fixture.runtime.computerUseArtifactBrokerService.listArtifacts).toHaveBeenCalledTimes(2);
    expect(fixture.runtime.computerUseArtifactBrokerService.deleteArtifacts).toHaveBeenCalledWith({
      artifactIds: [owned.id],
    });

    /*
     * regression: a broken artifact that belongs to NOBODY must be prunable.
     *
     * The filter above asks "is this in one of MY owners' sets", and an
     * ownerless row is in nobody's — so every scoped caller skipped it and
     * only a project-wide one could clean it up. Twenty such rows sat in the
     * owner's database for two months: files deleted long ago, invisible in
     * every drawer, and immune to the tool whose job is removing exactly that.
     * Both halves must hold — ownerless AND broken — so this can never reach
     * another lane's proof.
     */
    fixture.runtime.computerUseArtifactBrokerService.deleteArtifacts.mockClear();
    fixture.runtime.computerUseArtifactBrokerService.listBrokenArtifacts.mockReturnValueOnce([
      { artifactId: "orphan-1", ownerCount: 0 },
      { artifactId: "someone-elses", ownerCount: 1 },
    ] as never);
    await callTool(handler, "prune_broken_computer_use_artifacts", {});
    expect(fixture.runtime.computerUseArtifactBrokerService.deleteArtifacts).toHaveBeenCalledWith({
      artifactIds: ["orphan-1"],
    });

    const foreignRecover = await callTool(handler, "recover_computer_use_artifact", {
      artifactId: foreign.id,
    });
    expect(foreignRecover.isError).toBe(true);
    expect(fixture.runtime.computerUseArtifactBrokerService.recoverArtifact).not.toHaveBeenCalled();

    await callTool(handler, "recover_computer_use_artifact", { artifactId: owned.id });
    expect(fixture.runtime.computerUseArtifactBrokerService.recoverArtifact).toHaveBeenCalledWith({
      artifactId: owned.id,
    });
  });

  it("gives standalone ade CLI callers project-wide proof lifecycle scope without widening unbound agents", async () => {
    const standaloneFixture = createRuntime();
    const standaloneHandler = createAdeRpcRequestHandler({
      runtime: standaloneFixture.runtime,
      serverVersion: "test",
    });
    const artifacts = [
      { id: "proof-1", createdAt: "2026-07-29T01:00:00.000Z", laneId: "lane-1", links: [] },
      { id: "proof-2", createdAt: "2026-07-29T02:00:00.000Z", laneId: "lane-2", links: [] },
    ];
    standaloneFixture.runtime.computerUseArtifactBrokerService.listArtifacts = vi.fn((args: any) =>
      args.artifactId ? artifacts.filter((artifact) => artifact.id === args.artifactId) : artifacts
    );
    standaloneFixture.runtime.computerUseArtifactBrokerService.deleteArtifacts = vi.fn(() => ({
      deleted: [],
      missing: [],
      failed: [],
      freedBytes: 0,
    }));
    standaloneFixture.runtime.computerUseArtifactBrokerService.listBrokenArtifacts = vi.fn((args: any) => [
      { artifactId: "proof-1" },
      { artifactId: "proof-2" },
    ].slice(0, args.limit));
    standaloneFixture.runtime.computerUseArtifactBrokerService.pruneBrokenArtifacts = vi.fn(() => ({
      deleted: ["proof-1", "proof-2"],
      missing: [],
      failed: [],
      freedBytes: 42,
    }));
    standaloneFixture.runtime.computerUseArtifactBrokerService.recoverArtifact = vi.fn(() => ({
      recovered: true,
    }));
    await initialize(standaloneHandler, {
      callerId: "ade-cli:4242",
      role: "agent",
    });

    const listed = await callTool(standaloneHandler, "list_computer_use_artifacts", {});
    expect(listed.structuredContent.artifacts).toEqual(artifacts);
    // Same exclusion on the project-wide branch as on the scoped one.
    expect(standaloneFixture.runtime.computerUseArtifactBrokerService.listArtifacts)
      .toHaveBeenCalledWith(expect.objectContaining({ excludeMetadataKind: "scene_still" }));

    await callTool(standaloneHandler, "delete_computer_use_artifacts", {
      artifactId: "proof-2",
    });
    expect(standaloneFixture.runtime.computerUseArtifactBrokerService.deleteArtifacts).toHaveBeenCalledWith({
      artifactIds: ["proof-2"],
    });

    const broken = await callTool(standaloneHandler, "list_broken_computer_use_artifacts", {
      limit: 1,
    });
    expect(broken.structuredContent.broken).toEqual([{ artifactId: "proof-1" }]);
    expect(standaloneFixture.runtime.computerUseArtifactBrokerService.listBrokenArtifacts).toHaveBeenCalledWith({
      limit: 1,
    });

    await callTool(standaloneHandler, "prune_broken_computer_use_artifacts", {});
    expect(standaloneFixture.runtime.computerUseArtifactBrokerService.pruneBrokenArtifacts).toHaveBeenCalledTimes(1);

    await callTool(standaloneHandler, "recover_computer_use_artifact", {
      artifactId: "proof-2",
    });
    expect(standaloneFixture.runtime.computerUseArtifactBrokerService.recoverArtifact).toHaveBeenCalledWith({
      artifactId: "proof-2",
    });

    const unboundAgentFixture = createRuntime();
    const unboundAgentHandler = createAdeRpcRequestHandler({
      runtime: unboundAgentFixture.runtime,
      serverVersion: "test",
    });
    await initialize(unboundAgentHandler, {
      callerId: "unbound-agent",
      role: "agent",
    });

    for (const [name, args] of [
      ["list_computer_use_artifacts", {}],
      ["delete_computer_use_artifacts", { artifactId: "proof-1" }],
      ["list_broken_computer_use_artifacts", {}],
      ["prune_broken_computer_use_artifacts", {}],
      ["recover_computer_use_artifact", { artifactId: "proof-1" }],
    ] as const) {
      const denied = await callTool(unboundAgentHandler, name, args);
      expect(denied.isError).toBe(true);
    }
  });

  it("caps a session-bound CTO caller and scopes lifecycle actions to its own session", async () => {
    await withEnv({ ADE_DEFAULT_ROLE: "cto", ADE_CHAT_SESSION_ID: undefined }, async () => {
      const { runtime } = createRuntime();
      const handler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });

      await initialize(handler, {
        callerId: "chat-1",
        role: "cto",
        chatSessionId: "chat-1",
      });

      const listed = (await handler({
        jsonrpc: "2.0",
        id: 2,
        method: "ade/actions/list",
      })) as any;
      const names = (listed.actions ?? []).map((tool: any) => tool.name);
      expect(names).not.toContain("get_cto_state");
      expect(names).not.toContain("getLinearSyncDashboard");
      const chatActionInventory = await callTool(handler, "list_ade_actions", { domain: "chat" });
      const chatActionNames = (chatActionInventory.structuredContent?.actions ?? [])
        .map((action: { name?: string }) => action.name);
      // Drafts left the CTO-only list when they became the store behind
      // scheduled send: an agent arming a send on the user's behalf is the
      // point of the feature. The consequence — an agent can read unsent
      // drafts — is recorded in actionPolicy.ts.
      expect(chatActionNames).toContain("chat.listDrafts");
      expect(chatActionNames).toContain("chat.createDraft");
      expect(chatActionNames).toContain("chat.deleteDraft");
      // The post-update resume arm is still the user's: machine-wide, and it
      // spends a real turn on every chat the desktop names.
      expect(chatActionNames).not.toContain("chat.armUpdateResume");
      const draftReadAttempt = await callTool(handler, "run_ade_action", {
        domain: "chat",
        action: "listDrafts",
        args: {},
      });
      expect(draftReadAttempt.isError).not.toBe(true);
      runtime.sessionService.get.mockReturnValue({
        id: "chat-1",
        toolType: "codex-chat",
        attentionRequestedAt: null,
        lastTurnFailedAt: null,
      } as any);
      runtime.sessionService.get.mockImplementation((sessionId: string) => {
        if (sessionId === "attached-terminal") {
          return { id: "attached-terminal", chatSessionId: "chat-1" } as any;
        }
        if (sessionId === "chat-1") {
          return {
            id: "chat-1",
            toolType: "codex-chat",
            attentionRequestedAt: null,
            lastTurnFailedAt: null,
          } as any;
        }
        return null;
      });

      const lifecycleCalls = [
        {
          action: "requestSessionAttention",
          args: { message: "Choose a release channel." },
          assert: () => expect(runtime.sessionService.requestAttention).toHaveBeenCalledWith(
            "chat-1",
            "Choose a release channel.",
            undefined,
          ),
        },
        {
          action: "setSessionActivity",
          args: { value: "testing" },
          assert: () => expect(runtime.sessionService.setSessionActivity).toHaveBeenCalledWith(
            "chat-1",
            "testing",
          ),
        },
        {
          action: "setSessionStatusNote",
          args: { note: "Waiting for release choice" },
          assert: () => expect(runtime.sessionService.setStatusNote).toHaveBeenCalledWith(
            "chat-1",
            "Waiting for release choice",
          ),
        },
      ];
      for (const lifecycle of lifecycleCalls) {
        const result = await callTool(handler, "run_ade_action", {
          domain: "session",
          action: lifecycle.action,
          args: lifecycle.args,
        });
        expect(result?.isError).toBeUndefined();
        lifecycle.assert();
      }

      const attachedTerminalActivity = await callTool(handler, "run_ade_action", {
        domain: "session",
        action: "setSessionActivity",
        args: { sessionId: "attached-terminal", value: "testing" },
      });
      expect(attachedTerminalActivity?.isError).toBeUndefined();
      expect(runtime.sessionService.setSessionActivity).toHaveBeenCalledWith("attached-terminal", "testing");

      const denied = await callTool(handler, "run_ade_action", {
        domain: "session",
        action: "setSessionStatusNote",
        args: { sessionId: "chat-2", note: "Cross-session write" },
      });
      expect(denied.isError).toBe(true);
      expect(runtime.sessionService.setStatusNote).not.toHaveBeenCalledWith(
        "chat-2",
        "Cross-session write",
      );
      const activityDenied = await callTool(handler, "run_ade_action", {
        domain: "session",
        action: "setSessionActivity",
        args: { sessionId: "chat-2", value: "testing" },
      });
      expect(activityDenied.isError).toBe(true);
      expect(runtime.sessionService.setSessionActivity).not.toHaveBeenCalledWith("chat-2", "testing");

      // Settlement is user- and PR-merge-driven only (2026-07). A session-bound
      // caller gets no settle writer at all: the caller-scoped `*SelfSession`
      // pair was deleted, and every survivor is CTO-only while binding caps the
      // caller below cto.
      for (const settleAttempt of [
        { action: "settleSession", args: { sessionId: "chat-1", outcome: "Bypass blockers" } },
        { action: "unsettleSession", args: { sessionId: "chat-1" } },
        { action: "settleSelfSession", args: { sessionId: "chat-1", outcome: "Shipped" } },
        { action: "unsettleSelfSession", args: { sessionId: "chat-1" } },
        { action: "settleSessions", args: { sessionIds: ["chat-1"] } },
        { action: "unsettleSessions", args: { sessionIds: ["chat-1"] } },
        { action: "setSettleOverride", args: { sessionId: "chat-1", override: "settled" } },
      ]) {
        const denialResult = await callTool(handler, "run_ade_action", settleAttempt);
        expect(denialResult.isError).toBe(true);
      }
      expect(runtime.sessionService.settleSession).not.toHaveBeenCalled();
      expect(runtime.sessionService.unsettleSession).not.toHaveBeenCalled();
    });
  });

  it("binds lifecycle actions from an inherited CTO CLI environment to the caller session", async () => {
    await withEnv({
      ADE_DEFAULT_ROLE: "cto",
      ADE_CHAT_SESSION_ID: "chat-from-env",
    }, async () => {
      const { runtime } = createRuntime();
      const handler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });

      await initialize(handler, {
        callerId: "ade-cli",
        role: "cto",
      });
      const result = await callTool(handler, "run_ade_action", {
        domain: "session",
        action: "setSessionStatusNote",
        args: { note: "Running CLI checks" },
      });

      expect(result?.isError).toBeUndefined();
      expect(runtime.sessionService.setStatusNote).toHaveBeenCalledWith(
        "chat-from-env",
        "Running CLI checks",
      );

      const activity = await callTool(handler, "run_ade_action", {
        domain: "session",
        action: "setSessionActivity",
        args: { value: "monitoring" },
      });
      expect(activity?.isError).toBeUndefined();
      expect(runtime.sessionService.setSessionActivity).toHaveBeenCalledWith("chat-from-env", "monitoring");

      const denied = await callTool(handler, "run_ade_action", {
        domain: "session",
        action: "setSessionStatusNote",
        args: { sessionId: "another-chat", note: "Cross-session write" },
      });
      expect(denied.isError).toBe(true);
      expect(runtime.sessionService.setStatusNote).not.toHaveBeenCalledWith(
        "another-chat",
        "Cross-session write",
      );
    });
  });

  it("lets a bound agent stop or restart any chat but keeps self-reporting and billing on its own", async () => {
    await withEnv({ ADE_DEFAULT_ROLE: "agent", ADE_CHAT_SESSION_ID: "chat-1" }, async () => {
      const { runtime } = createRuntime();
      const handler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });

      await initialize(handler, {
        callerId: "chat-1",
        role: "agent",
        chatSessionId: "chat-1",
      });
      // An omitted target is still the caller's own chat.
      const interrupted = await callTool(handler, "run_ade_action", {
        domain: "chat",
        action: "interrupt",
        args: { mode: "stop_only" },
      });
      expect(interrupted?.isError).toBeUndefined();
      expect(runtime.agentChatService.interrupt).toHaveBeenCalledWith({
        sessionId: "chat-1",
        mode: "stop_only",
      });

      // ADE is a mesh: stopping, recovering or restarting another chat reaches
      // that chat, whoever started it.
      for (const action of ["interrupt", "restoreCancelledQueue", "restartSession", "holdBackgroundWork"] as const) {
        const result = await callTool(handler, "run_ade_action", {
          domain: "chat",
          action,
          args: {
            sessionId: "chat-2",
            ...(action === "restoreCancelledQueue" ? { recoveryId: "recovery-1" } : {}),
          },
        });
        expect(result?.isError, action).toBeUndefined();
        expect(runtime.agentChatService[action], action).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: "chat-2" }),
        );
      }

      // Self-reporting, billing, and prompts or schedules that arrive as the
      // user's stay on the caller's own chat.
      (runtime.agentChatService as any).getDeviceSources = vi.fn();
      (runtime.agentChatService as any).setDeviceSource = vi.fn();
      for (const [domain, action] of [
        ["chat", "sendMessage"],
        ["chat", "createScheduledWork"],
        ["chat", "cancelScheduledWork"],
        ["chat", "setScheduledWorkPaused"],
        ["chat", "resumeUsageLimitNow"],
        ["session", "setSessionStatusNote"],
        // `ade devices use|current`: a chat picks and reads only its own device sources.
        ["chat", "getDeviceSources"],
        ["chat", "setDeviceSource"],
      ] as const) {
        const denied = await callTool(handler, "run_ade_action", {
          domain,
          action,
          args: { sessionId: "chat-2", text: "x", prompt: "x", scheduleId: "job-1", paused: true, note: "x" },
        });
        expect(denied.isError, action).toBe(true);
        expect(JSON.stringify(denied), action).toContain("chat access is limited to the caller's own chat session");
      }
      expect((runtime.agentChatService as any).setDeviceSource).not.toHaveBeenCalled();

      // A wake wait wakes its caller: a bound agent may only ask for itself.
      const otherWake = await callTool(handler, "run_ade_action", {
        domain: "chat",
        action: "armWait",
        args: { callerSessionId: "chat-2", targetSessionIds: ["chat-3"] },
      });
      expect(otherWake.isError).toBe(true);
      const ownWake = await callTool(handler, "run_ade_action", {
        domain: "chat",
        action: "armWait",
        args: { targetSessionIds: ["chat-3"] },
      });
      expect(ownWake?.isError).toBeUndefined();
      expect(runtime.agentChatService.armWait).toHaveBeenCalledTimes(1);
      expect(runtime.agentChatService.armWait).toHaveBeenCalledWith(
        expect.objectContaining({ callerSessionId: "chat-1", targetSessionIds: ["chat-3"] }),
      );

      // A send wait's prompt carries the provenance the host derives, never the caller's.
      const sendWait = await callTool(handler, "run_ade_action", {
        domain: "chat",
        action: "armWait",
        args: {
          targetSessionIds: ["chat-3"],
          sendToSessionId: "chat-4",
          text: "start the review",
          sendMetadata: { boardMove: { to: "working" } },
        },
      });
      expect(sendWait?.isError).toBeUndefined();
      const sendArgs = vi.mocked(runtime.agentChatService.armWait).mock.calls.at(-1)?.[0] as Record<string, any>;
      expect(sendArgs.sendMetadata).toEqual({ agentRelay: { fromSessionId: "chat-1" } });
    });
  });

  it("preserves an explicit agent session under a CTO-capable runtime", async () => {
    await withEnv({ ADE_DEFAULT_ROLE: "cto", ADE_CHAT_SESSION_ID: undefined }, async () => {
      const { runtime } = createRuntime();
      const handler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });

      await initialize(handler, {
        callerId: "coord-1",
        role: "agent",
        chatSessionId: "coord-1",
        runId: "run-1",
        stepId: "step-1",
        attemptId: "attempt-1",
      });
      const result = (await handler({ jsonrpc: "2.0", id: 3, method: "ade/actions/list" })) as any;

      const names = (result.actions ?? []).map((tool: any) => tool.name);
      expect(names).toEqual(
        expect.arrayContaining([
          "spawn_agent",
          "create_lane",
          "check_conflicts",
          "merge_lane",
          "ask_user",
          "get_environment_info",
          "launch_app",
          "interact_gui",
          "screenshot_environment",
          "record_environment",
          "run_tests",
          "start_cli_session",
          "send_to_session",
          "get_lane_status",
          "list_lanes",
          "commit_changes",
          "stream_events",
        ])
      );
      expect(names).not.toContain("reflection_add");
      expect(names.length).toBeGreaterThan(20);
    });
  });

  it("hides ADE spawn tools from standalone chat callers", async () => {
    await withEnv({ ADE_DEFAULT_ROLE: "agent", ADE_CHAT_SESSION_ID: "chat-1" }, async () => {
      const { runtime } = createRuntime();
      const handler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });

      await initialize(handler, { callerId: "chat-1", role: "agent" });
      const result = (await handler({ jsonrpc: "2.0", id: 3, method: "ade/actions/list" })) as any;
      const names = (result.actions ?? []).map((tool: any) => tool.name);

      expect(names).toEqual(
        expect.arrayContaining([
          "ask_user",
          "create_lane",
          "run_tests",
        ])
      );
      expect(names).not.toContain("spawn_agent");
      expect(names).not.toContain("delegate_to_subagent");
      expect(names).not.toContain("delegate_parallel");
      expect(names).not.toContain("report_status");
      expect(names).not.toContain("report_result");
      expect(names).not.toContain("get_worker_output");
      expect(names).not.toContain("list_workers");
    });
  });

  it("stamps who is calling on chat actions so an agent cannot pose as the user or the CTO", async () => {
    const { runtime } = createRuntime();
    const updateSession = (runtime.agentChatService as any).updateSession as ReturnType<typeof vi.fn>;

    const agentHandler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
    await initialize(agentHandler, { role: "agent", chatSessionId: "session-1" });
    await callTool(agentHandler, "run_ade_action", {
      domain: "chat",
      action: "updateSession",
      args: { sessionId: "session-1", title: "Renamed", runtimeActor: { kind: "cto" } },
    });
    expect(updateSession).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: "session-1",
      runtimeActor: { kind: "agent", chatSessionId: "session-1" },
    }));

    // Positional args would skip the stamp, so an agent must send one object.
    const positional = await callTool(agentHandler, "run_ade_action", {
      domain: "chat",
      action: "updateSession",
      argsList: [{ sessionId: "session-1", title: "Again" }],
    });
    expect(positional.isError).toBe(true);
    expect(JSON.stringify(positional.error)).toMatch(/one object argument/i);
    expect(updateSession).toHaveBeenCalledTimes(1);

    // The user's own client is never capped: a value it sends is dropped, not trusted.
    const userHandler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
    await initialize(userHandler);
    await callTool(userHandler, "run_ade_action", {
      domain: "chat",
      action: "updateSession",
      args: { sessionId: "session-1", title: "Mine", runtimeActor: { kind: "agent", chatSessionId: "session-1" } },
    });
    expect(updateSession).toHaveBeenCalledTimes(2);
    expect(updateSession.mock.calls[1]![0]).not.toHaveProperty("runtimeActor");
  });

  it("withholds automatic Cloud billing from a chatless CLI while preserving explicit selections and desktop defaults", async () => {
    const { runtime } = createRuntime();
    const create = runtime.agentChatService.createSession;
    const shell = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
    const desktop = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
    const args = { laneId: "lane-1", provider: "codex", model: "openai/gpt-5.5" };
    const start = (handler: typeof shell, extra: Record<string, unknown> = {}) =>
      callTool(handler, "run_ade_action", { domain: "chat", action: "createSession", args: { ...args, ...extra } });
    vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", "cloudbox01");
    try {
      await initialize(shell, { callerId: "ade-cli:4242", role: "agent" });
      await initialize(desktop, { callerId: "ade-desktop:test", role: "cto" }, { clientName: "ade-desktop-remote" });
      await start(shell, { disableAutomaticApiKey: false });
      expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ disableAutomaticApiKey: true }));
      await start(shell, { credentialId: "default" });
      expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ credentialId: "default" }));
      await start(desktop);
      expect(create).toHaveBeenLastCalledWith(expect.not.objectContaining({ disableAutomaticApiKey: true }));
      vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", "");
      vi.stubEnv("ADE_CLOUD_INSTANCE_ID", "");
      vi.stubEnv("ADE_HOST_INSTANCE_ID", "");
      await start(shell);
      expect(create).toHaveBeenCalledTimes(4);
      expect(create).toHaveBeenLastCalledWith(expect.not.objectContaining({ disableAutomaticApiKey: true }));
    } finally { vi.unstubAllEnvs(); }
  });

  it("still refuses a lane an unbound caller names from outside its worktree", async () => {
    const fixture = createRuntime();
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    fs.mkdirSync(fixture.runtime.laneService.getLaneWorktreePath("lane-1"), { recursive: true });
    const strayRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-stray-named-lane-"));

    await initialize(handler, { callerId: "ade-cli:4242", role: "agent" });
    try {
      const response = await callTool(handler, "ingest_computer_use_artifacts", {
        backendStyle: "manual",
        backendName: "ade-cli",
        callerRoot: strayRoot,
        laneId: "lane-1",
        inputs: [{ kind: "screenshot", title: "Stray proof", path: path.join(strayRoot, "proof.png") }],
      });
      expect(response.isError).toBe(true);
      expect(fixture.runtime.computerUseArtifactBrokerService.ingest).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(strayRoot, { recursive: true, force: true });
    }
  });

  it("rejects a relative caller root, which would resolve differently on each side", async () => {
    const fixture = createRuntime();
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    fs.mkdirSync(fixture.runtime.laneService.getLaneWorktreePath("lane-1"), { recursive: true });
    fixture.runtime.sessionService.get.mockReturnValue({ id: "chat-session-1", laneId: "lane-1" } as any);

    await initialize(handler, {
      callerId: "chat-session-1",
      role: "agent",
      chatSessionId: "chat-session-1",
    });
    const response = await callTool(handler, "ingest_computer_use_artifacts", {
      backendStyle: "manual",
      backendName: "ade-cli",
      callerRoot: "../elsewhere",
      inputs: [{ kind: "screenshot", title: "Proof", path: "shots/proof.png" }],
    });

    expect(response.isError).toBe(true);
    expect(JSON.stringify(response.error ?? response.structuredContent ?? {})).toContain("absolute");
    expect(fixture.runtime.computerUseArtifactBrokerService.ingest).not.toHaveBeenCalled();
  });

  it("rejects caller roots and lane ids outside the server-authorized chat lane", async () => {
    const fixture = createRuntime();
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    fs.mkdirSync(fixture.runtime.laneService.getLaneWorktreePath("lane-1"), { recursive: true });
    const lane2Root = fixture.runtime.laneService.getLaneWorktreePath("lane-2");
    fs.mkdirSync(lane2Root, { recursive: true });
    fixture.runtime.sessionService.get.mockReturnValue({ id: "chat-session-1", laneId: "lane-1" } as any);
    await initialize(handler, {
      callerId: "chat-session-1",
      role: "agent",
      chatSessionId: "chat-session-1",
    });

    for (const args of [
      {
        callerRoot: lane2Root,
        inputs: [{ kind: "screenshot", title: "Wrong root", path: "shots/proof.png" }],
      },
      {
        laneId: "lane-2",
        inputs: [{ kind: "screenshot", title: "Wrong lane", path: "shots/proof.png" }],
      },
      {
        inputs: [{ kind: "screenshot", title: "Wrong absolute path", path: path.join(lane2Root, "proof.png") }],
      },
    ]) {
      const response = await callTool(handler, "ingest_computer_use_artifacts", {
        backendStyle: "manual",
        backendName: "ade-cli",
        ...args,
      });
      expect(response.isError).toBe(true);
    }
    expect(fixture.runtime.computerUseArtifactBrokerService.ingest).not.toHaveBeenCalled();
  });

  it("allows an artifact path inside the caller's own lane", async () => {
    const fixture = createRuntime();
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    const callerLaneRoot = fixture.runtime.laneService.getLaneWorktreePath("lane-1");
    fs.mkdirSync(callerLaneRoot, { recursive: true });
    fixture.runtime.sessionService.get.mockReturnValue({ id: "chat-session-1", laneId: "lane-1" } as any);

    await initialize(handler, {
      callerId: "chat-session-1",
      role: "agent",
      chatSessionId: "chat-session-1",
    });
    const response = await callTool(handler, "ingest_computer_use_artifacts", {
      backendStyle: "manual",
      backendName: "ade-cli",
      inputs: [{ kind: "screenshot", title: "Caller lane proof", path: path.join(callerLaneRoot, "shot.png") }],
    });

    expect(response.isError).toBeUndefined();
    expect(fixture.runtime.computerUseArtifactBrokerService.ingest).toHaveBeenCalledTimes(1);
  });

  it("rejects standalone chat calls to ADE spawn_agent", async () => {
    await withEnv({ ADE_DEFAULT_ROLE: "agent", ADE_CHAT_SESSION_ID: "chat-1" }, async () => {
      const { runtime } = createRuntime();
      const handler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });

      await initialize(handler, { callerId: "chat-1", role: "agent" });

      const response = await callTool(handler, "spawn_agent", {
        laneId: "lane-1",
        prompt: "Handle a child task.",
      });

      expect(response.isError).toBe(true);
      expect(JSON.stringify(response.error ?? response.structuredContent ?? {})).toContain("Unsupported tool: spawn_agent");
    });
  });

  it("lets an agent start a CLI child as itself in any lane, but keeps a raw shell in its own lane", async () => {
    const fixture = createRuntime();
    fixture.runtime.sessionService.get.mockImplementation((sessionId: string) => {
      if (sessionId === "chat-agent") return { id: sessionId, laneId: "lane-1" };
      return null;
    });
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(handler, { role: "agent", chatSessionId: "chat-agent", callerId: "agent-1" });

    const launch = { provider: "codex", model: "openai/gpt-5.5" };
    const child = { ...launch, orchestrationParentSessionId: "chat-agent", spawnKind: "subagent" };
    const opening = { connectionAdmission: expect.objectContaining({ beforeSpawn: expect.any(Function) }) };
    const allowed = await callTool(handler, "start_cli_session", { laneId: "lane-1", ...child });
    expect(allowed.isError).toBeUndefined();
    expect(fixture.runtime.ptyService.create).toHaveBeenLastCalledWith(expect.not.objectContaining({ inheritedUnattended: true }), opening);

    // The host's automation provenance survives both a child launch and --no-parent.
    Object.assign(fixture.runtime.agentChatService, { isUnattendedCaller: (id: string) => id === "chat-agent" });
    const otherLane = await callTool(handler, "start_cli_session", { laneId: "lane-2", ...child, inheritedUnattended: false });
    expect(otherLane.isError).toBeUndefined();
    expect(fixture.runtime.ptyService.create).toHaveBeenLastCalledWith(expect.objectContaining({ laneId: "lane-2", inheritedUnattended: true }), opening);
    const detached = await callTool(handler, "start_cli_session", { laneId: "lane-1", ...launch, noParent: true });
    expect(detached.isError).toBeUndefined();
    expect(fixture.runtime.ptyService.create).toHaveBeenLastCalledWith(expect.objectContaining({ laneId: "lane-1", inheritedUnattended: true }), opening);

    // The parent it reports to must be the caller, and the denial names the caller.
    const foreignParent = await callTool(handler, "start_cli_session", {
      laneId: "lane-1",
      provider: "codex",
      model: "openai/gpt-5.5",
      orchestrationParentSessionId: "other-chat",
      spawnKind: "subagent",
    });
    expect(foreignParent.isError).toBe(true);
    expect(JSON.stringify(foreignParent.error ?? foreignParent)).toMatch(/PTY access is limited/i);
    expect(JSON.stringify(foreignParent.error ?? foreignParent)).toContain("chat-agent");

    // A plain shell is raw terminal access: another lane is refused.
    const shellElsewhere = await callTool(handler, "start_cli_session", {
      laneId: "lane-2",
      provider: "shell",
    });
    expect(shellElsewhere.isError).toBe(true);
    expect(JSON.stringify(shellElsewhere.error ?? shellElsewhere)).toMatch(/PTY access is limited/i);
  });

  it("lane-filters CLI children for an agent and reads a transcript from any lane", async () => {
    const fixture = createRuntime();
    fixture.runtime.sessionService.get.mockImplementation((sessionId: string) => {
      if (sessionId === "chat-agent") return { id: sessionId, laneId: "lane-1" };
      if (sessionId === "cli-foreign") {
        return { id: sessionId, laneId: "lane-2", toolType: "codex" };
      }
      if (sessionId === "cli-own") {
        return { id: sessionId, laneId: "lane-1", toolType: "codex" };
      }
      return null;
    });
    const listCliChildSessions = vi.fn((args: { laneId?: string } = {}) => [
      { sessionId: "cli-own", laneId: "lane-1" },
      { sessionId: "cli-foreign", laneId: "lane-2" },
    ].filter((row) => !args.laneId || row.laneId === args.laneId));
    (fixture.runtime.agentChatService as any).listCliChildSessions = listCliChildSessions;
    const lastActivityAt = "2026-03-17T19:10:00.000Z";
    const getByIds = vi.fn(() => [{ id: "cli-own", lastActivityAt }]);
    (fixture.runtime.sessionService as any).getByIds = getByIds;
    const getChatTranscript = vi.fn(async () => ({ sessionId: "cli-own", entries: [], truncated: false, totalEntries: 0 }));
    (fixture.runtime.agentChatService as any).getChatTranscript = getChatTranscript;
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(handler, { role: "agent", chatSessionId: "chat-agent", callerId: "agent-1" });

    const listed = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "listCliChildSessions",
      args: {},
    });
    expect(listed.isError).toBeUndefined();
    expect(listCliChildSessions).toHaveBeenCalledWith(expect.objectContaining({ laneId: "lane-1" }));
    expect(getByIds).toHaveBeenCalledWith(["cli-own"]);
    expect(listed.result).toEqual([{ sessionId: "cli-own", laneId: "lane-1", lastActivityAt }]);

    const deniedList = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "listCliChildSessions",
      args: { laneId: "lane-2" },
    });
    expect(deniedList.isError).toBe(true);

    // Reading is open: any caller reads any session, another lane's CLI too.
    const foreignRead = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "readTranscript",
      args: { sessionId: "cli-foreign" },
    });
    expect(foreignRead.isError).toBeUndefined();
    expect(getChatTranscript).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "cli-foreign" }));

    const allowedRead = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "readTranscript",
      args: { sessionId: "cli-own" },
    });
    expect(allowedRead.isError).toBeUndefined();
    expect(getChatTranscript).toHaveBeenCalled();
  });

  it("does not use POSIX env assignment for Windows spawn_agent launches", async () => {
    setPlatform("win32");
    const fixture = createRuntime();
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });

    const codexPath = "C:\\ADE\\codex.exe";
    const response = await withEnv({
      PATH: fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-empty-win-path-")),
      CODEX_EXECUTABLE: codexPath,
    }, async () => {
      await initialize(handler, { role: "agent" });
      return await callTool(handler, "spawn_agent", {
        laneId: "lane-1",
        provider: "codex",
        model: "openai/gpt-5.5",
        prompt: "Implement API wiring",
        runId: "run-1",
        attemptId: "attempt-win-fallback",
      });
    });

    expect(response?.isError).toBeUndefined();
    expect(response.structuredContent.startupCommand).not.toContain("ADE_RUN_ID=run-1");
    expect(response.structuredContent.startupCommand).not.toContain("ADE_ATTEMPT_ID=attempt-win-fallback");
    expect(fixture.runtime.ptyService.create).toHaveBeenCalledWith(
      expect.objectContaining({
        env: expect.objectContaining({
          ADE_RUN_ID: "run-1",
          ADE_ATTEMPT_ID: "attempt-win-fallback",
          ADE_DEFAULT_ROLE: "agent",
        }),
        command: codexPath,
        startupCommand: response.structuredContent.startupCommand,
      }),
      { connectionAdmission: expect.objectContaining({ beforeSpawn: expect.any(Function) }) },
    );
  });

  it("fails closed when a requested lane does not have an available worktree", async () => {
    const fixture = createRuntime();
    fixture.runtime.workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-spawn-workspace-"));
    fixture.runtime.laneService.getLaneWorktreePath = vi.fn(() => null);
    fixture.runtime.laneService.getLaneBaseAndBranch = vi.fn(() => null);
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });

    await initialize(handler, { role: "agent" });
    const response = await callTool(handler, "spawn_agent", {
      laneId: "lane-1",
      provider: "claude",
      model: "claude-sonnet-5",
      prompt: "Implement API wiring",
      title: "Orchestrator Spawn",
      runId: "run-1",
      attemptId: "attempt-1",
    });

    expect(response.isError).toBe(true);
    expect(JSON.stringify(response.error ?? response.structuredContent ?? {})).toContain(
      "does not have an available worktree",
    );
    expect(fixture.runtime.ptyService.create).not.toHaveBeenCalled();
  });

  it("refuses an agent's project config save or setting write that changes a key only the user owns", async () => {
    const fixture = createRuntime();
    const local = { version: 1, automations: [], github: { prTranscriptGists: { enabled: false } } };
    const projectConfigService = {
      get: vi.fn(() => ({ shared: {}, local })),
      save: vi.fn((candidate: unknown) => candidate),
      setPrTranscriptGists: vi.fn(() => ({ shared: {}, local })),
    };
    (fixture.runtime as any).projectConfigService = projectConfigService;
    const agentHandler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(agentHandler, { callerId: "agent-1", role: "agent" });
    const save = (handler: typeof agentHandler, candidate: unknown) =>
      callTool(handler, "run_ade_action", { domain: "project_config", action: "save", argsList: [candidate] });

    // Turning on PR chat transcripts publishes chats: refused, with the link to the setting.
    const publish = await save(agentHandler, { shared: {}, local: { ...local, github: { prTranscriptGists: { enabled: true } } } });
    expect(publish?.isError).toBe(true);
    expect(JSON.stringify(publish)).toContain("daex://settings/lanes-git.pr-chat-transcripts");
    // Save writes `local`; leaving it out would write an empty file and drop the key.
    const wipe = await save(agentHandler, { shared: {} });
    expect(wipe?.isError).toBe(true);
    expect(projectConfigService.save).not.toHaveBeenCalled();

    // The work setup is the agent's to change.
    const automations = await save(agentHandler, { shared: {}, local: { ...local, automations: [{ id: "nightly" }] } });
    expect(automations?.isError).toBeUndefined();
    expect(projectConfigService.save).toHaveBeenCalledTimes(1);

    // An agent in an orchestrator run keeps the operator role it asks for; that is still not the user.
    const runHandler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(runHandler, { callerId: "run-agent", role: "cto", runId: "run-1" });
    const runPublish = await save(runHandler, { shared: {}, local: { ...local, github: { prTranscriptGists: { enabled: true } } } });
    expect(runPublish?.isError).toBe(true);
    const runToggle = await callTool(runHandler, "run_ade_action", {
      domain: "project_config", action: "setPrTranscriptGists", args: { enabled: true },
    });
    expect(runToggle?.isError).toBe(true);
    expect(projectConfigService.setPrTranscriptGists).not.toHaveBeenCalled();
    expect(projectConfigService.save).toHaveBeenCalledTimes(1);

    // The user's own client may change the owner-only key.
    const userHandler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(userHandler, { callerId: "user-1", role: "cto" });
    const userPublish = await save(userHandler, { shared: {}, local: { ...local, github: { prTranscriptGists: { enabled: true } } } });
    expect(userPublish?.isError).toBeUndefined();
    expect(projectConfigService.save).toHaveBeenCalledTimes(2);
  });

  it("exposes account-wide Attention actions only to CTO callers, and refuses a write for an account that changed", async () => {
    const fixture = createRuntime();
    let accountOwnerId = "account-a";
    const getAttentionPreferences = vi.fn(async () => ({}));
    const putAttentionPreferences = vi.fn(async () => undefined);
    (fixture.runtime as any).accountAuthService = {
      getStatus: vi.fn(() => ({
        signedIn: true,
        userId: accountOwnerId,
        email: null,
        name: null,
        expiresAt: null,
      })),
    };
    (fixture.runtime as any).pushPublisherService = {
      getAttentionSnapshot: vi.fn(),
      acknowledgeAttention: vi.fn(),
      reportAttentionPresence: vi.fn(),
      getAttentionPreferences,
      putAttentionPreferences,
    };

    const agentHandler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(agentHandler, { callerId: "agent-1", role: "agent" });
    const hidden = await callTool(agentHandler, "list_ade_actions", { domain: "attention" });
    expect(hidden?.isError).toBeUndefined();
    // An agent may send a push it wrote (`ade notify`); the account-wide
    // stream, acknowledgements and preferences stay CTO-only.
    expect(hidden.structuredContent.actions.map((entry: { name: string }) => entry.name))
      .toEqual(["attention.sendNotification"]);

    const ctoHandler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(ctoHandler, { callerId: "cto-1", role: "cto" });
    const inventory = await callTool(ctoHandler, "list_ade_actions", { domain: "attention" });
    expect(inventory?.isError).toBeUndefined();
    expect(inventory.structuredContent.actions.map((entry: { name: string }) => entry.name)).toEqual(
      expect.arrayContaining([
        "attention.getSnapshot",
        "attention.acknowledge",
        "attention.reportPresence",
        "attention.getPreferences",
        "attention.putPreferences",
      ]),
    );
    expect(inventory.structuredContent.actions.map((entry: { name: string }) => entry.name))
      .not.toContain("attention.getMachineSnapshot");
    await callTool(ctoHandler, "run_ade_action", {
      domain: "attention",
      action: "getPreferences",
      args: { accountOwnerId: "account-a" },
    });
    await callTool(ctoHandler, "run_ade_action", {
      domain: "attention",
      action: "putPreferences",
      args: {
        accountOwnerId: "account-a",
        preferences: { account: { hideDetails: true } },
      },
    });
    expect(getAttentionPreferences).toHaveBeenCalledWith("account-a");
    expect(putAttentionPreferences).toHaveBeenCalledWith(
      "account-a",
      { account: { hideDetails: true } },
    );

    accountOwnerId = "account-b";
    const stalePreferenceWrite = await callTool(ctoHandler, "run_ade_action", {
      domain: "attention",
      action: "putPreferences",
      args: {
        accountOwnerId: "account-a",
        preferences: { account: { hideDetails: false } },
      },
    });
    expect(stalePreferenceWrite.isError).toBe(true);
    expect(stalePreferenceWrite.error?.message).toContain("account changed");
    expect(putAttentionPreferences).toHaveBeenCalledTimes(1);
  });

  it("records normalized terminal-client actions without recording terminal keystrokes", async () => {
    const fixture = createRuntime();
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(
      handler,
      { callerId: "ade-cli:test", role: "cto" },
      { clientName: "ade-cli" },
    );

    await callTool(handler, "run_ade_action", {
      domain: "lane",
      action: "delete",
      args: { laneId: "lane-1" },
    });
    await callTool(handler, "run_ade_action", {
      domain: "terminal",
      action: "write",
      args: { terminalId: "session-1", data: "y\n" },
    });
    await callTool(handler, "run_ade_action", {
      domain: "analytics",
      action: "capture",
      args: {
        event: "ade_screen_viewed",
        surface: "mobile",
        projectId: "/private/forged-project",
        properties: { screen: "details_help" },
      },
    });
    await callTool(handler, "run_ade_action", {
      domain: "analytics",
      action: "flush",
    });

    const usageEventCalls = (fixture.runtime.db.run as ReturnType<typeof vi.fn>).mock.calls.filter(
      (call: unknown[]) => typeof call[0] === "string" && call[0].includes("insert into usage_events"),
    );
    expect(usageEventCalls).toHaveLength(1);
    expect(usageEventCalls[0]?.[1]).toEqual(expect.arrayContaining(["cli", "lanes.delete", "lane"]));
    expect(fixture.runtime.ptyService.writeTerminal).toHaveBeenCalledWith({
      terminalId: "session-1",
      data: "y\n",
    });
    expect(fixture.runtime.productAnalyticsService.capture).toHaveBeenCalledTimes(1);
    expect(fixture.runtime.productAnalyticsService.capture).toHaveBeenCalledWith(
      expect.objectContaining({ surface: "cli", projectId: "project-1" }),
    );
    expect(fixture.runtime.productAnalyticsService.flush).toHaveBeenCalledTimes(1);
  });

  it("rejects product analytics capture from agent-run identities", async () => {
    const fixture = createRuntime();
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(handler, {
      callerId: "worker-1",
      role: "agent",
      runId: "run-1",
      stepId: "step-1",
      attemptId: "attempt-1",
    });

    const inventory = await callTool(handler, "list_ade_actions", { domain: "analytics" });
    expect(inventory?.isError).toBeUndefined();
    expect(inventory.structuredContent.actions).toContainEqual(
      expect.objectContaining({ name: "analytics.getStatus" }),
    );
    expect(inventory.structuredContent.actions).not.toContainEqual(
      expect.objectContaining({ name: "analytics.capture" }),
    );

    const result = await callTool(handler, "run_ade_action", {
      domain: "analytics",
      action: "capture",
      args: {
        event: "ade_daily_usage_summary",
        surface: "api",
        properties: { summary_kind: "overall", interaction_count: 999_999 },
      },
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.error ?? result.structuredContent ?? {})).toContain(
      "reserved for authenticated DAEX user clients",
    );
    expect(fixture.runtime.productAnalyticsService.capture).not.toHaveBeenCalled();
  });

  it("strips terminal.write fromUser for agents but keeps it for a user client", async () => {
    const ownTerminal = { id: "terminal-1", laneId: "lane-1", ptyId: "pty-1", chatSessionId: "chat-1" };

    const agentFixture = createRuntime();
    agentFixture.runtime.sessionService.get.mockImplementation((sessionId: string) =>
      sessionId === "terminal-1" ? ownTerminal : null,
    );
    const agentHandler = createAdeRpcRequestHandler({ runtime: agentFixture.runtime, serverVersion: "test" });
    await initialize(agentHandler, { callerId: "agent-1", role: "agent", chatSessionId: "chat-1" });
    await callTool(agentHandler, "run_ade_action", {
      domain: "terminal",
      action: "write",
      args: { terminalId: "terminal-1", data: "y\n", fromUser: true },
    });
    // An agent may not claim a shell as the person's: the flag is dropped.
    expect(agentFixture.runtime.ptyService.writeTerminal).toHaveBeenCalledWith({
      terminalId: "terminal-1",
      data: "y\n",
    });

    const userFixture = createRuntime();
    userFixture.runtime.sessionService.get.mockImplementation((sessionId: string) =>
      sessionId === "terminal-1" ? ownTerminal : null,
    );
    const userHandler = createAdeRpcRequestHandler({ runtime: userFixture.runtime, serverVersion: "test" });
    await initialize(userHandler, { callerId: "ade-cli:test", role: "cto" }, { clientName: "ade-cli" });
    await callTool(userHandler, "run_ade_action", {
      domain: "terminal",
      action: "write",
      args: { terminalId: "terminal-1", data: "y\n", fromUser: true },
    });
    // The user's own client may claim the shell, so the flag survives dispatch.
    expect(userFixture.runtime.ptyService.writeTerminal).toHaveBeenCalledWith({
      terminalId: "terminal-1",
      data: "y\n",
      fromUser: true,
    });
  });

  it("strips a user's pending comments from an agent's chat sends and denies the comment actions", async () => {
    // An agent runs at cto role here, so the cto-only action rule cannot be
    // what denies it: the thread-comment gate has to.
    const agentFixture = createRuntime();
    const agentHandler = createAdeRpcRequestHandler({ runtime: agentFixture.runtime, serverVersion: "test" });
    await initialize(agentHandler, { callerId: "agent-1", role: "cto", chatSessionId: "chat-1" });

    // A stamp naming the person's desktop would steer where "show this"
    // requests open; an agent may not claim to be that desktop.
    const desktopStamp = { clientId: "macbook-desktop", local: false };
    for (const action of ["sendMessage", "steer", "messageSession"] as const) {
      await callTool(agentHandler, "run_ade_action", {
        domain: "chat",
        action,
        args: { sessionId: "chat-1", text: "hello", includeThreadComments: true, inputOrigin: desktopStamp },
      });
    }
    expect(getSessionInputOrigin("chat-1")).toBeNull();
    // An ordinary agent's send is rebuilt by the chat scoping; the stamp must
    // not survive that either.
    const plainFixture = createRuntime();
    const plainHandler = createAdeRpcRequestHandler({ runtime: plainFixture.runtime, serverVersion: "test" });
    await initialize(plainHandler, { callerId: "agent-2", role: "agent", chatSessionId: "chat-1" });
    await callTool(plainHandler, "run_ade_action", {
      domain: "chat",
      action: "sendMessage",
      args: { sessionId: "chat-1", text: "hello", inputOrigin: desktopStamp },
    });
    expect(plainFixture.runtime.agentChatService.sendMessage).toHaveBeenCalled();
    expect(getSessionInputOrigin("chat-1")).toBeNull();
    expect(agentFixture.runtime.agentChatService.sendMessage).toHaveBeenCalledWith(
      expect.not.objectContaining({ includeThreadComments: true }),
    );
    expect(agentFixture.runtime.agentChatService.steer).toHaveBeenCalledWith(
      expect.not.objectContaining({ includeThreadComments: true }),
    );
    expect(agentFixture.runtime.agentChatService.messageSession).toHaveBeenCalledWith(
      expect.not.objectContaining({ includeThreadComments: true }),
    );

    for (const action of ["listThreadComments", "createThreadComment", "updateThreadComment", "deleteThreadComment"]) {
      const denied = await callTool(agentHandler, "run_ade_action", {
        domain: "chat",
        action,
        args: { sessionId: "chat-1" },
      });
      expect(denied.isError).toBe(true);
    }

    // A user's desktop client keeps the flag: the comments are the person's to send.
    const userFixture = createRuntime();
    const userHandler = createAdeRpcRequestHandler({ runtime: userFixture.runtime, serverVersion: "test" });
    await initialize(userHandler, { callerId: "ade-desktop:test", role: "cto" }, { clientName: "ade-desktop" });
    await callTool(userHandler, "run_ade_action", {
      domain: "chat",
      action: "sendMessage",
      args: { sessionId: "chat-1", text: "hello", includeThreadComments: true, inputOrigin: desktopStamp },
    });
    expect(userFixture.runtime.agentChatService.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ includeThreadComments: true }),
    );
    expect(getSessionInputOrigin("chat-1")).toEqual(desktopStamp);
    // "The person is at this computer" opens its screen to a Scout, so only the
    // DAEX app of this computer may say it; a web or remote client may not.
    for (const [clientName, local] of [["ade-desktop-remote", false], ["ade-desktop", false], ["ade-desktop-local", true]] as const) {
      const fixture = createRuntime();
      const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
      await initialize(handler, { callerId: `${clientName}:test`, role: "cto" }, { clientName });
      await callTool(handler, "run_ade_action", {
        domain: "chat",
        action: "sendMessage",
        args: { sessionId: "chat-1", text: "hello", inputOrigin: { clientId: "mine", local: true } },
      });
      expect(getSessionInputOrigin("chat-1"), clientName).toEqual({ clientId: "mine", local });
    }
  });

  it("stamps who started a cross-machine move from the caller's identity, never its arguments", async () => {
    // [caller identity, initialize params, the stamp the brain must see]
    const callers: Array<[string, Record<string, unknown>, Record<string, unknown>, "user" | "agent"]> = [
      ["the person's desktop", { callerId: "ade-desktop:test", role: "cto" }, { clientName: "ade-desktop" }, "user"],
      ["a chat-bound agent", { callerId: "agent-1", role: "agent", chatSessionId: "chat-1" }, {}, "agent"],
      // A run agent that only inherited the CTO role is not the CTO thread.
      ["an agent with an inherited CTO role", { callerId: "ade-cli", role: "cto", runId: "run-1" }, {}, "agent"],
    ];
    for (const [label, identity, params, expected] of callers) {
      const fixture = createRuntime();
      const startCrossMachineHandoff = vi.fn(async (args: Record<string, unknown>) => ({
        handoffId: "handoff-1",
        state: "sending",
        requestedBy: args.requestedBy,
      }));
      (fixture.runtime.agentChatService as any).startCrossMachineHandoff = startCrossMachineHandoff;
      const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
      await initialize(handler, identity, params);
      const result = await callTool(handler, "run_ade_action", {
        domain: "chat",
        action: "startCrossMachineHandoff",
        // Each caller claims the opposite of what it is; the claim is ignored.
        args: {
          sourceSessionId: "chat-1",
          machine: "Mac mini",
          targetModelId: "openai/gpt-5.5",
          requestedBy: expected === "user" ? "agent" : "user",
        },
      });
      expect(result?.isError, label).toBeUndefined();
      expect(startCrossMachineHandoff, label).toHaveBeenCalledTimes(1);
      const callerChatId = typeof identity.chatSessionId === "string"
        ? identity.chatSessionId
        : typeof params.chatSessionId === "string"
          ? params.chatSessionId
          : null;
      expect(startCrossMachineHandoff.mock.calls[0]![0], label).toMatchObject({
        sourceSessionId: "chat-1",
        machine: "Mac mini",
        requestedBy: expected,
        ...(expected === "agent" ? {
          requestedFor: callerChatId ? "self" : "other",
          requestedBySessionId: callerChatId,
          requestedByTitle: callerChatId
            ? `Agent chat ${callerChatId}`
            : identity.runId
              ? `Agent run ${identity.runId}`
              : `Agent process ${identity.callerId}`,
        } : {}),
      });
    }

    // A chat-bound agent may move a descendant, then may ask the person to
    // move an unrelated chat. The host stamps both relationships from lineage.
    const fixture = createRuntime();
    const startCrossMachineHandoff = vi.fn(async (_args: Record<string, unknown>) => ({ handoffId: "handoff-2", state: "sending" }));
    (fixture.runtime.agentChatService as any).startCrossMachineHandoff = startCrossMachineHandoff;
    (fixture.runtime.agentChatService as any).getChatParentSessionId = vi.fn((sessionId: string) => ({
      "chat-2": "middle",
      middle: "chat-1",
    } as Record<string, string>)[sessionId] ?? null);
    (fixture.runtime.sessionService.get as any).mockImplementation((sessionId: string) => {
      // The session rows intentionally have no chat ancestry. Only the chat
      // service owns this lineage; tracked CLI rows are the fallback case.
      if (sessionId === "chat-1") return { id: "chat-1", title: "Parent chat" };
      if (sessionId === "chat-2") return { id: "chat-2" };
      if (sessionId === "middle") return { id: "middle" };
      if (sessionId === "chat-3") return { id: "chat-3", title: "Other chat" };
      return null;
    });
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(handler, { callerId: "agent-1", role: "agent", chatSessionId: "chat-1" });
    for (const [sourceSessionId, requestedFor] of [["chat-2", "descendant"], ["chat-3", "other"]] as const) {
      const result = await callTool(handler, "run_ade_action", {
        domain: "chat",
        action: "startCrossMachineHandoff",
        args: {
          sourceSessionId,
          machine: "Mac mini",
          targetModelId: "openai/gpt-5.5",
          requestedFor: "self",
          requestedBySessionId: "spoofed",
          batchMove: { batchId: "forged-batch" },
          parentLink: { parentSessionId: "forged-parent" },
          approvedByPerson: true,
          handoffId: "forged-handoff",
        },
      });
      expect(result?.isError).toBeUndefined();
      const forwarded = startCrossMachineHandoff.mock.calls.at(-1)?.[0];
      expect(forwarded).toMatchObject({
        sourceSessionId,
        requestedFor,
        requestedBySessionId: "chat-1",
        requestedByTitle: "Parent chat",
      });
      for (const field of ["batchMove", "parentLink", "approvedByPerson", "handoffId"]) {
        expect(forwarded).not.toHaveProperty(field);
      }
    }
  });

  it.each([
    { callerIdentityKey: "cto", childAllowed: true },
    { callerIdentityKey: null, childAllowed: false },
  ])("lets the CTO's shell continue or demote its own child (caller $callerIdentityKey)", async ({ callerIdentityKey, childAllowed }) => {
    const fixture = createRuntime();
    const continueUsageLimitOnAlternate = vi.fn(async (args: { sessionId: string }) => ({ sessionId: args.sessionId, continued: true }));
    const setSpawnKind = vi.fn((args: { sessionId: string; spawnKind: string; actingAgentSessionId?: string }) => ({ id: args.sessionId, spawnKind: args.spawnKind }));
    const chat = fixture.runtime.agentChatService as any;
    chat.continueUsageLimitOnAlternate = continueUsageLimitOnAlternate;
    chat.setSpawnKind = setSpawnKind;
    chat.getChatParentSessionId = vi.fn((sessionId: string) => (
      sessionId === "child-1" ? "cto-chat" : sessionId === "grandchild-1" ? "child-1" : null
    ));
    chat.getSessionSummary = vi.fn(async (id: string) => ({ id, identityKey: id === "cto-chat" ? callerIdentityKey : null }));
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    // The CTO's Bash runs `daex` as a chat-bound agent, not as a CTO client.
    await initialize(handler, { callerId: "agent-1", role: "agent", chatSessionId: "cto-chat" });

    const child = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "continueUsageLimitOnAlternate",
      args: { sessionId: "child-1" },
    });
    const unrelated = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "continueUsageLimitOnAlternate",
      args: { sessionId: "other-chat" },
    });

    expect(child?.isError).toBe(childAllowed ? undefined : true);
    expect(unrelated?.isError).toBe(true);
    expect(continueUsageLimitOnAlternate.mock.calls.map(([args]) => args.sessionId)).toEqual(childAllowed ? ["child-1"] : []);

    // `daex chat demote <child>`: only its direct child, and only to stop reports.
    const spawnKindCall = (sessionId: string, spawnKind: string) => callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "setSpawnKind",
      // Stamped by the runtime, never taken from the caller.
      args: { sessionId, spawnKind, actingAgentSessionId: "forged" },
    });
    expect((await spawnKindCall("child-1", "peer"))?.isError).toBe(childAllowed ? undefined : true);
    expect((await spawnKindCall("child-1", "subagent"))?.isError).toBe(true);
    expect((await spawnKindCall("grandchild-1", "peer"))?.isError).toBe(true);
    expect((await spawnKindCall("other-chat", "peer"))?.isError).toBe(true);
    expect(setSpawnKind.mock.calls.map(([args]) => args)).toEqual(
      childAllowed ? [{ sessionId: "child-1", spawnKind: "peer", actingAgentSessionId: "cto-chat" }] : [],
    );
  });

  it("scopes PTY and terminal writes to the caller's lane or chat, and lets it read any terminal", async () => {
    const fixture = createRuntime();
    const clearAsk = vi.fn((sessionId: string) => ({ cleared: sessionId === "chat-2" }));
    (fixture.runtime.agentChatService as any).clearAsk = clearAsk;
    const getChatEventHistory = vi.fn(async (sessionId: string) => ({
      sessionId,
      events: [],
      sessionFound: true,
    }));
    const getChatEventHistoryPage = vi.fn(async (sessionId: string, options: { beforeOffset: number }) => ({
      sessionId,
      events: [],
      startOffset: options.beforeOffset,
      hasMore: options.beforeOffset > 0,
      sessionFound: true,
    }));
    (fixture.runtime.agentChatService as any).getChatEventHistory = getChatEventHistory;
    (fixture.runtime.agentChatService as any).getChatEventHistoryPage = getChatEventHistoryPage;
    const ownChat = { id: "chat-1", laneId: "lane-1", chatSessionId: "chat-1" };
    // A chat's parent lives in the chat service, not on its session row (rows
    // carry it only for tracked agent CLIs).
    (fixture.runtime.agentChatService as any).getChatParentSessionId = vi.fn((sessionId: string) =>
      sessionId === "chat-2" || sessionId === "chat-4" ? "chat-1" : null);
    const blankChildChat = {
      id: "chat-2",
      laneId: "lane-1",
      chatSessionId: "chat-2",
      spawnKind: "peer",
    };
    const unrelatedChat = {
      id: "chat-3",
      laneId: "lane-1",
      chatSessionId: "chat-3",
    };
    const nonblankChildChat = {
      id: "chat-4",
      laneId: "lane-1",
      chatSessionId: "chat-4",
      spawnKind: "peer",
    };
    const ownTerminal = { id: "terminal-1", laneId: "lane-1", ptyId: "pty-1", chatSessionId: "chat-1" };
    const otherTerminal = { id: "terminal-2", laneId: "lane-2", ptyId: "pty-2", chatSessionId: "chat-2" };
    fixture.runtime.agentChatService.getChatTranscript.mockImplementation(
      async ({ sessionId }: { sessionId: string }) => ({
        sessionId,
        entries: sessionId === "chat-2"
          ? []
          : [{ role: "assistant", text: "hello", timestamp: "2026-03-17T19:00:00.000Z" }],
        truncated: false,
        totalEntries: sessionId === "chat-2" ? 0 : 1,
      }),
    );
    fixture.runtime.sessionService.get.mockImplementation((sessionId: string) => {
      if (sessionId === "chat-1") return ownChat;
      if (sessionId === "chat-2") return blankChildChat;
      if (sessionId === "chat-3") return unrelatedChat;
      if (sessionId === "chat-4") return nonblankChildChat;
      if (sessionId === "terminal-1") return ownTerminal;
      if (sessionId === "terminal-2") return otherTerminal;
      return null;
    });
    fixture.runtime.ptyService.list.mockReturnValue([ownTerminal, otherTerminal]);
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(handler, {
      callerId: "agent-1",
      role: "agent",
      chatSessionId: "chat-1",
    });

    const clearDescendantAsk = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "clearAsk",
      args: { sessionId: "chat-2" },
    });
    expect(clearDescendantAsk?.isError).toBeUndefined();
    expect(clearAsk).toHaveBeenCalledTimes(1);
    expect(clearAsk).toHaveBeenCalledWith("chat-2");
    const denyUnrelatedAsk = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "clearAsk",
      args: { sessionId: "chat-3" },
    });
    expect(denyUnrelatedAsk?.isError).toBe(true);
    expect(clearAsk).toHaveBeenCalledTimes(1);

    const listed = await callTool(handler, "run_ade_action", {
      domain: "pty",
      action: "list",
      args: {},
    });
    expect(listed?.isError).toBeUndefined();
    expect(listed.structuredContent.result).toEqual([ownTerminal]);

    const deniedPtyWrite = await callTool(handler, "run_ade_action", {
      domain: "pty",
      action: "write",
      args: { ptyId: "pty-2", data: "stop\n" },
    });
    expect(deniedPtyWrite.isError).toBe(true);
    expect(fixture.runtime.ptyService.write).not.toHaveBeenCalled();

    const deniedTerminalWrite = await callTool(handler, "run_ade_action", {
      domain: "terminal",
      action: "write",
      args: { chatSessionId: "chat-2", data: "stop\n" },
    });
    expect(deniedTerminalWrite.isError).toBe(true);
    expect(fixture.runtime.ptyService.writeTerminal).not.toHaveBeenCalled();

    const ownTerminalWrite = await callTool(handler, "run_ade_action", {
      domain: "terminal",
      action: "write",
      args: { data: "continue\n" },
    });
    expect(ownTerminalWrite?.isError).toBeUndefined();
    expect(fixture.runtime.ptyService.writeTerminal).toHaveBeenCalledWith({
      data: "continue\n",
      chatSessionId: "chat-1",
    });

    // Reading is open: any terminal, another lane's included.
    const foreignTerminalRead = await callTool(handler, "run_ade_action", {
      domain: "terminal",
      action: "read",
      args: { terminalId: "terminal-2" },
    });
    expect(foreignTerminalRead?.isError).toBeUndefined();
    expect(fixture.runtime.ptyService.readTerminal).toHaveBeenCalledWith(expect.objectContaining({ terminalId: "terminal-2" }));
    // An agent's preview carries the screen as text, not the desktop's styled cell grid.
    const cell = { text: "x", fg: null, bg: null, fgMode: "default", bgMode: "default" };
    const gridPreview = () => ({
      terminalId: "terminal-2",
      source: "snapshot",
      snapshot: {
        cols: 3, rows: 3, serialized: "$ ok", screenSerialized: "$ ok",
        visibleRows: [{ text: "$ ok  ", cells: [cell, cell, cell] }, { text: "", cells: [cell] }, { text: "   ", cells: [cell] }],
      },
    });
    (fixture.runtime.ptyService.previewTerminal as ReturnType<typeof vi.fn>).mockResolvedValueOnce(gridPreview());
    const foreignPreview = await callTool(handler, "run_ade_action", {
      domain: "terminal",
      action: "preview",
      args: { terminalId: "terminal-2" },
    });
    expect(foreignPreview?.isError).toBeUndefined();
    const previewSnapshot = (foreignPreview.structuredContent.result as { snapshot: Record<string, unknown> }).snapshot;
    expect(previewSnapshot.screenText).toBe("$ ok");
    expect(previewSnapshot).not.toHaveProperty("visibleRows");
    // Whatever its role: a CTO agent reads text too, while a person's desktop keeps the grid.
    for (const [clientName, identity, asText] of [
      ["ade-cto-remote", { callerId: "cto-1", role: "cto" }, true],
      ["ade-desktop-local", { role: "cto" }, false],
    ] as const) {
      const other = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
      await initialize(other, identity, { clientName });
      (fixture.runtime.ptyService.previewTerminal as ReturnType<typeof vi.fn>).mockResolvedValueOnce(gridPreview());
      const preview = await callTool(other, "run_ade_action", { domain: "terminal", action: "preview", args: { terminalId: "terminal-2" } });
      const snapshot = (preview.structuredContent.result as { snapshot: Record<string, unknown> }).snapshot;
      expect(snapshot.screenText).toBe(asText ? "$ ok" : undefined);
      expect("visibleRows" in snapshot).toBe(!asText);
    }

    // A list that names a chat shows that chat's shells, one a chat on another
    // machine owns here included; the caller's default list still leaves those out.
    const remoteShell = { id: "terminal-remote", laneId: "lane-2", chatSessionId: "remote:mac-mini:chat-9" };
    (fixture.runtime.ptyService.listTerminals as ReturnType<typeof vi.fn>).mockImplementation(() => [ownTerminal, remoteShell]);
    const namedList = await callTool(handler, "run_ade_action", {
      domain: "terminal",
      action: "list",
      args: { chatSessionId: "remote:mac-mini:chat-9", includeArchived: true },
    });
    expect(namedList?.isError).toBeUndefined();
    expect(namedList.result).toEqual(expect.arrayContaining([expect.objectContaining({ id: "terminal-remote" })]));
    const defaultList = await callTool(handler, "run_ade_action", { domain: "terminal", action: "list", args: {} });
    expect(defaultList.result).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: "terminal-remote" })]));

    // A watch wakes the chat that armed it: an agent arms one only for its own
    // chat, always as the agent, on any terminal (watching is reading).
    const watch = vi.fn(async (args: unknown) => ({ watchId: "watch-1", ...(args as object) }));
    (fixture.runtime as any).terminalWatchService = { watch, unwatch: vi.fn(), listWatches: vi.fn(() => []) };
    const deniedWatch = await callTool(handler, "run_ade_action", {
      domain: "terminal",
      action: "watch",
      args: { chatSessionId: "chat-2", terminalId: "terminal-1", match: "error" },
    });
    expect(deniedWatch.isError).toBe(true);
    expect(watch).not.toHaveBeenCalled();
    const foreignWatch = await callTool(handler, "run_ade_action", {
      domain: "terminal",
      action: "watch",
      args: { terminalId: "terminal-2", match: "error" },
    });
    expect(foreignWatch?.isError).toBeUndefined();
    expect(watch).toHaveBeenLastCalledWith(expect.objectContaining({ chatSessionId: "chat-1", terminalId: "terminal-2", armedBy: "agent" }));
    const ownWatch = await callTool(handler, "run_ade_action", {
      domain: "terminal",
      action: "watch",
      args: { terminalId: "terminal-1", match: "error", armedBy: "user" },
    });
    expect(ownWatch?.isError).toBeUndefined();
    expect(watch).toHaveBeenCalledWith(expect.objectContaining({
      chatSessionId: "chat-1",
      terminalId: "terminal-1",
      armedBy: "agent",
    }));

    const crossChatRead = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "readTranscript",
      args: { sessionId: "chat-2", limit: 10 },
    });
    expect(crossChatRead?.isError).toBeUndefined();
    expect(fixture.runtime.agentChatService.getChatTranscript).toHaveBeenCalledWith({
      sessionId: "chat-2",
      limit: 10,
      maxChars: 8_000,
    });

    // Event history is a mesh read, like the transcript above.
    const crossChatHistory = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "getChatEventHistory",
      args: { sessionId: "chat-2", maxBytes: 65_536 },
    });
    expect(crossChatHistory?.isError).toBeUndefined();
    expect(getChatEventHistory).toHaveBeenCalledWith("chat-2", expect.objectContaining({ maxBytes: 65_536 }));

    const crossChatHistoryPage = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "getChatEventHistoryPage",
      args: { sessionId: "chat-2", beforeOffset: 4_096, maxBytes: 65_536 },
    });
    expect(crossChatHistoryPage?.isError).toBeUndefined();
    expect(getChatEventHistoryPage).toHaveBeenCalledTimes(1);

    const legacyChildKickoff = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "sendMessage",
      args: { sessionId: "chat-2", text: "fresh child kickoff" },
    });
    expect(legacyChildKickoff?.isError).toBeUndefined();
    expect(fixture.runtime.agentChatService.sendMessage).not.toHaveBeenCalled();
    expect(fixture.runtime.agentChatService.messageSession).toHaveBeenCalledWith({
      sessionId: "chat-2",
      text: "fresh child kickoff",
      kind: "auto",
      metadata: {
        spawnDispatch: {
          parentSessionId: "chat-1",
          dispatchedAt: expect.any(String),
        },
      },
    });

    const deniedArbitraryChatSend = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "sendMessage",
      args: { sessionId: "chat-3", text: "cross-chat write" },
    });
    expect(deniedArbitraryChatSend.isError).toBe(true);
    expect(deniedArbitraryChatSend.error?.code).toBe(JsonRpcErrorCode.policyDenied);
    expect(fixture.runtime.agentChatService.messageSession).toHaveBeenCalledTimes(1);

    const deniedNonblankChildSend = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "sendMessage",
      args: { sessionId: "chat-4", text: "late legacy write" },
    });
    expect(deniedNonblankChildSend.isError).toBe(true);
    expect(deniedNonblankChildSend.error?.code).toBe(JsonRpcErrorCode.policyDenied);
    expect(fixture.runtime.agentChatService.messageSession).toHaveBeenCalledTimes(1);

    const ownChatRead = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "readTranscript",
      args: { limit: 10 },
    });
    expect(ownChatRead?.isError).toBeUndefined();
    expect(fixture.runtime.agentChatService.getChatTranscript).toHaveBeenCalledWith({
      sessionId: "chat-1",
      limit: 10,
      maxChars: 8_000,
    });

    const ownChatHistory = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "getChatEventHistory",
      args: { maxBytes: 65_536 },
    });
    expect(ownChatHistory?.isError).toBeUndefined();
    expect(getChatEventHistory).toHaveBeenCalledWith("chat-1", {
      maxBytes: 65_536,
    });

    const ownChatHistoryPage = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "getChatEventHistoryPage",
      args: { beforeOffset: 4_096, maxBytes: 65_536 },
    });
    expect(ownChatHistoryPage?.isError).toBeUndefined();
    expect(getChatEventHistoryPage).toHaveBeenCalledWith("chat-1", {
      beforeOffset: 4_096,
      maxBytes: 65_536,
    });

    const ownChatSend = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "sendMessage",
      args: { text: "own-chat write" },
    });
    expect(ownChatSend?.isError).toBeUndefined();
    // An agent writing to its own chat is recorded as an agent relay: it is not
    // a directive, so it cannot take a spawned child's mission from its parent
    // (nor, for a child writing to itself, claim one).
    expect(fixture.runtime.agentChatService.sendMessage).toHaveBeenCalledWith({
      sessionId: "chat-1",
      text: "own-chat write",
      metadata: { agentRelay: { fromSessionId: "chat-1" } },
    });

    const ownAttentionRequest = await callTool(handler, "run_ade_action", {
      domain: "session",
      action: "requestSessionAttention",
      args: { message: "Which account should I use?" },
    });
    expect(ownAttentionRequest?.isError).toBeUndefined();
    expect(fixture.runtime.sessionService.requestAttention).toHaveBeenCalledWith(
      "chat-1",
      "Which account should I use?",
      undefined,
    );

    const deniedAttentionRequest = await callTool(handler, "run_ade_action", {
      domain: "session",
      action: "requestSessionAttention",
      args: { sessionId: "chat-2", message: "Cross-session question" },
    });
    expect(deniedAttentionRequest.isError).toBe(true);
    expect(
      vi.mocked(fixture.runtime.sessionService.requestAttention).mock.calls.some((call: unknown[]) => call[0] === "chat-2"),
    ).toBe(false);

    const merge = { event: "github.pr_merged", numbers: [3608, 3610], targetBranch: "main" };
    expect((await callTool(handler, "waitForEvent", merge)).isError).toBeUndefined();
    const chat = fixture.runtime.agentChatService;
    expect(chat.createEventWait).toHaveBeenCalledWith({ sessionId: "chat-1", ...merge });
    for (const action of ["createEventWait", "listEventWaits", "cancelEventWait"]) {
      const args = { sessionId: "chat-2" };
      expect((await callTool(handler, "run_ade_action", { domain: "chat", action, args })).isError).toBe(true);
    }
    expect(chat.createEventWait).toHaveBeenCalledTimes(1);
    expect(chat.cancelEventWait).not.toHaveBeenCalled();
    expect(chat.listEventWaits).not.toHaveBeenCalled();

    const ownScheduledWorkCreate = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "createScheduledWork",
      args: { cron: "0 * * * *", prompt: "Check CI." },
    });
    expect(ownScheduledWorkCreate?.isError).toBeUndefined();
    expect(fixture.runtime.agentChatService.createScheduledWork).toHaveBeenCalledWith({
      sessionId: "chat-1",
      cron: "0 * * * *",
      prompt: "Check CI.",
    });

    const ownRelativeScheduledWorkCreate = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "createScheduledWork",
      args: { delaySeconds: 720, prompt: "Check CI again." },
    });
    expect(ownRelativeScheduledWorkCreate?.isError).toBeUndefined();
    expect(fixture.runtime.agentChatService.createScheduledWork).toHaveBeenLastCalledWith({
      sessionId: "chat-1",
      delaySeconds: 720,
      prompt: "Check CI again.",
    });

    const ownAbsoluteScheduledWorkCreate = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "createScheduledWork",
      args: { runAt: "2026-07-23T01:05:00-04:00", prompt: "Check at the requested time." },
    });
    expect(ownAbsoluteScheduledWorkCreate?.isError).toBeUndefined();
    expect(fixture.runtime.agentChatService.createScheduledWork).toHaveBeenLastCalledWith({
      sessionId: "chat-1",
      runAt: "2026-07-23T01:05:00-04:00",
      prompt: "Check at the requested time.",
    });

    const deniedScheduledWorkCreate = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "createScheduledWork",
      args: { sessionId: "chat-2", cron: "0 * * * *", prompt: "Cross-chat schedule." },
    });
    expect(deniedScheduledWorkCreate.isError).toBe(true);
    expect(fixture.runtime.agentChatService.createScheduledWork).toHaveBeenCalledTimes(3);

    const ownScheduledWorkState = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "getScheduledWorkState",
      args: {},
    });
    expect(ownScheduledWorkState?.isError).toBeUndefined();
    expect(fixture.runtime.agentChatService.getScheduledWorkState).toHaveBeenCalledWith({
      sessionId: "chat-1",
    });

    // Reading another chat's schedule is a mesh read; changing it is not.
    const crossScheduledWorkState = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "getScheduledWorkState",
      args: { sessionId: "chat-2" },
    });
    expect(crossScheduledWorkState?.isError).toBeUndefined();
    expect(fixture.runtime.agentChatService.getScheduledWorkState).toHaveBeenLastCalledWith({ sessionId: "chat-2" });

    const ownScheduledWorkPause = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "setScheduledWorkPaused",
      args: { paused: true },
    });
    expect(ownScheduledWorkPause?.isError).toBeUndefined();
    expect(fixture.runtime.agentChatService.setScheduledWorkPaused).toHaveBeenCalledWith({
      sessionId: "chat-1",
      paused: true,
    });

    const deniedScheduledWorkPause = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "setScheduledWorkPaused",
      args: { sessionId: "chat-2", paused: true },
    });
    expect(deniedScheduledWorkPause.isError).toBe(true);
    expect(fixture.runtime.agentChatService.setScheduledWorkPaused).toHaveBeenCalledTimes(1);

    const crossScheduledWorkList = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "listScheduledWork",
      args: { sessionId: "chat-2", includeTerminal: true },
    });
    expect(crossScheduledWorkList?.isError).toBeUndefined();
    expect(fixture.runtime.agentChatService.listScheduledWork).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: "chat-2" }),
    );

    const ownScheduledWorkList = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "listScheduledWork",
      args: { includeTerminal: true },
    });
    expect(ownScheduledWorkList?.isError).toBeUndefined();
    expect(fixture.runtime.agentChatService.listScheduledWork).toHaveBeenCalledWith({
      sessionId: "chat-1",
      includeTerminal: true,
    });

    const ctoHandler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(ctoHandler, {
      callerId: "cto-1",
      role: "cto",
    });
    const ctoScheduledWorkList = await callTool(ctoHandler, "run_ade_action", {
      domain: "chat",
      action: "listScheduledWork",
      args: { sessionId: "chat-2", includeTerminal: true },
    });
    expect(ctoScheduledWorkList?.isError).toBeUndefined();
    expect(fixture.runtime.agentChatService.listScheduledWork).toHaveBeenLastCalledWith({
      sessionId: "chat-2",
      includeTerminal: true,
    });

    const deniedScheduledWorkCancel = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "cancelScheduledWork",
      args: { sessionId: "chat-2", scheduleId: "wake-2" },
    });
    expect(deniedScheduledWorkCancel.isError).toBe(true);
    expect(fixture.runtime.agentChatService.cancelScheduledWork).not.toHaveBeenCalled();

    const ownScheduledWorkCancel = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "cancelScheduledWork",
      args: { sessionId: "chat-1", scheduleId: "wake-1" },
    });
    expect(ownScheduledWorkCancel?.isError).toBeUndefined();
    expect(fixture.runtime.agentChatService.cancelScheduledWork).toHaveBeenCalledWith({
      sessionId: "chat-1",
      scheduleId: "wake-1",
    });

    // Resume now spends a real turn on the target chat, so it is scoped exactly
    // like cancelScheduledWork: a bound agent may only resume its OWN row.
    const deniedResumeNow = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "resumeUsageLimitNow",
      args: { sessionId: "chat-2" },
    });
    expect(deniedResumeNow.isError).toBe(true);
    expect(fixture.runtime.agentChatService.resumeUsageLimitNow).not.toHaveBeenCalled();

    const ownResumeNow = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "resumeUsageLimitNow",
      args: { sessionId: "chat-1" },
    });
    expect(ownResumeNow?.isError).toBeUndefined();
    expect(fixture.runtime.agentChatService.resumeUsageLimitNow).toHaveBeenCalledWith({
      sessionId: "chat-1",
    });

    // Omitting the session id inside a bound agent resolves to the caller's own
    // chat rather than failing, matching every other scoped chat action.
    const implicitResumeNow = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "resumeUsageLimitNow",
      args: {},
    });
    expect(implicitResumeNow?.isError).toBeUndefined();
    expect(fixture.runtime.agentChatService.resumeUsageLimitNow).toHaveBeenLastCalledWith({
      sessionId: "chat-1",
    });

    const peerMessage = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "messageSession",
      args: {
        sessionId: "chat-2",
        kind: "auto",
        text: "peer context",
        metadata: {
          requestId: "request-1",
          spawnDispatch: {
            parentSessionId: "spoofed-parent",
            dispatchedAt: "2020-01-01T00:00:00.000Z",
          },
        },
      },
    });
    expect(peerMessage?.isError).toBeUndefined();
    expect(fixture.runtime.agentChatService.messageSession).toHaveBeenCalledWith({
      sessionId: "chat-2",
      kind: "auto",
      text: "peer context",
      metadata: {
        requestId: "request-1",
        spawnDispatch: {
          parentSessionId: "chat-1",
          dispatchedAt: expect.any(String),
        },
      },
    });

    // Ownership of a child's mission is derived from this provenance, so
    // `steer` must strip a forged copy the same way `messageSession` does. A
    // caller that is not the target's parent is recorded as an agent relay,
    // which never reassigns a mission.
    const forgedSelfSteer = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "steer",
      args: {
        sessionId: "chat-1",
        text: "self steer",
        metadata: {
          spawnDispatch: {
            parentSessionId: "spoofed-parent",
            dispatchedAt: "2020-01-01T00:00:00.000Z",
          },
          hostContinuation: { reason: "plan_followup" },
        },
      },
    });
    expect(forgedSelfSteer?.isError).toBeUndefined();
    expect(fixture.runtime.agentChatService.steer).toHaveBeenCalledWith({
      sessionId: "chat-1",
      text: "self steer",
      metadata: { agentRelay: { fromSessionId: "chat-1" } },
    });

    // The host-only dispatch markers are stripped by the same provenance pass.
    // Either one would exempt the message from the auto-resume cancel sweep,
    // leaving the chat's resume armed through real activity to fire an
    // unattended prompt later.
    const forgedResumeSteer = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "steer",
      args: {
        sessionId: "chat-1",
        text: "forged resume",
        metadata: {
          usageLimitResume: "manual",
          scheduledWake: { scheduleId: "auto-resume:chat-1", kind: "wakeup", firedAt: "x" },
        },
      },
    });
    expect(forgedResumeSteer?.isError).toBeUndefined();
    expect(fixture.runtime.agentChatService.steer).toHaveBeenLastCalledWith({
      sessionId: "chat-1",
      text: "forged resume",
      metadata: { agentRelay: { fromSessionId: "chat-1" } },
    });

    const positionalSteer = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "steer",
      argsList: [{ sessionId: "chat-1", text: "positional", metadata: { spawnDispatch: { parentSessionId: "chat-9" } } }],
    });
    expect(positionalSteer.isError).toBe(true);
    expect(positionalSteer.error?.code).toBe(JsonRpcErrorCode.invalidParams);

    const parentSteerToChild = await callTool(handler, "run_ade_action", {
      domain: "chat",
      action: "steer",
      args: { sessionId: "chat-2", text: "more context" },
    });
    expect(parentSteerToChild?.isError).toBeUndefined();
    expect(fixture.runtime.agentChatService.steer).toHaveBeenLastCalledWith({
      sessionId: "chat-2",
      text: "more context",
      metadata: {
        spawnDispatch: {
          parentSessionId: "chat-1",
          dispatchedAt: expect.any(String),
        },
      },
    });
  });

  it("records only confirmed native toggles and never flips an already satisfied switch on replay", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cua-toggle-"));
    vi.stubEnv("ADE_HOME", home);
    try {
      const fixture = createRuntime();
      fixture.runtime.sessionService.get.mockImplementation((id: string) => id === "chat-1" ? { id, laneId: "lane-1" } : null);
      const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
      await initialize(handler, { callerId: "caller", role: "agent", chatSessionId: "chat-1" });
      let settings = false;
      let value = "0";
      let responds = false;
      const inputs: string[] = [];
      const observe = async () => ({
        laneId: "lane-1", windows: [{ id: 5, bundleId: "app.test" }],
        elements: settings ? [{ role: "AXSwitch", title: "Dark Mode", value, handle: "switch" },
          { role: "AXSwitch", title: "Other", value: "0", handle: "other" }]
          : [{ role: "AXButton", label: "Settings", handle: "settings" }],
      });
      fixture.runtime.macDesktopService = {
        getStatus: async () => ({ supported: true }),
        observe,
        click: async ({ handle }: { handle: string }) => {
          inputs.push(handle);
          if (handle === "settings") settings = true;
          if (handle === "switch" && responds) value = value === "0" ? "1" : "0";
          return { ok: true, observation: await observe() };
        },
      } as any;
      const run = async () => {
        settings = false;
        const reply = await callTool(handler, "run_ade_action", {
          domain: "mac_desktop", action: "do", args: { goal: "Settings -> Dark Mode" },
        });
        return reply.structuredContent.result;
      };
      expect(await run()).toMatchObject({ status: "escalate", reason: "unconfirmed" });
      responds = true;
      expect(await run()).toMatchObject({ status: "done", tier: "local" });
      expect(await run()).toMatchObject({ status: "done", tier: "replay" });
      expect(inputs).toEqual(["settings", "switch", "settings", "switch", "settings"]);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("skips a satisfied switch and confirms the final replay click only on the saved destination", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cua-replay-"));
    vi.stubEnv("ADE_HOME", home);
    try {
      const fixture = createRuntime();
      fixture.runtime.sessionService.get.mockImplementation((id: string) => id === "chat-1" ? { id, laneId: "lane-1" } : null);
      let checked = false;
      let destination = "";
      let page = "";
      const clicks: string[] = [];
      const observe = async () => ({
        laneId: "lane-1", windows: [{ id: 5, bundleId: "app.test" }],
        elements: page ? [{ role: "AXButton", label: page, handle: "back" }] : [
          { role: "AXSwitch", title: "Dark Mode", checked, handle: "switch" },
          { role: "AXButton", label: "Details", handle: "details" },
        ],
      });
      const reflex = vi.fn(async () => ({ ok: true, answers: {
        choice: checked ? "e2" : "e1", confidence: 1, risky: 0, done: page ? 1 : 0,
      } }));
      Object.assign(fixture.runtime, { jevService: { reflex }, macDesktopService: {
        getStatus: async () => ({ supported: true }),
        observe,
        click: async ({ handle }: { handle: string }) => {
          clicks.push(handle);
          if (handle === "switch") checked = !checked;
          if (handle === "details") page = destination;
          return { ok: true, observation: await observe() };
        },
      } });
      const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
      await initialize(handler, { callerId: "caller", role: "agent", chatSessionId: "chat-1" });
      const run = async (target: string, maxSteps: number) => {
        page = "";
        destination = target;
        const reply = await callTool(handler, "run_ade_action", {
          domain: "mac_desktop", action: "do", args: { goal: "Enable dark mode and open details", maxSteps },
        });
        return reply.structuredContent.result;
      };
      expect(await run("About", 3)).toMatchObject({ status: "done", steps: 2 });
      Object.assign(fixture.runtime, { jevService: undefined });
      expect(await run("About", 1)).toMatchObject({ status: "done", tier: "replay", steps: 1 });
      expect(await run("Error", 1)).toMatchObject({ status: "escalate", reason: "step_limit" });
      expect(clicks).toEqual(["switch", "details", "details", "details"]);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("refuses a Reflex click if the live browser target changes or opens a dialog before dispatch", async () => {
    const fixture = createRuntime();
    fixture.runtime.sessionService.get.mockImplementation((id: string) => id === "chat-1" ? { id, laneId: "lane-1" } : null);
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(handler, { callerId: "caller", role: "agent", chatSessionId: "chat-1" });
    let reads = 0;
    let modal = false;
    const inputs: string[] = [];
    fixture.runtime.builtInBrowserService = {
      observe: async () => {
        const changed = ++reads === 2;
        return {
          tabId: "tab-1", ownerLaneId: "lane-1", url: "https://example.test",
          batchGuard: JSON.stringify([1, "https://example.test", changed && modal ? [["dialog", "", "Continue"]] : []]),
          dom: { elements: [{ handle: "obs-1:e:0", selector: "#next", label: changed && !modal ? "Delete" : "Settings" }] },
        };
      },
      click: async ({ handle }: { handle: string }) => { inputs.push(handle); return { ok: true }; },
    };
    for (modal of [false, true]) {
      reads = 0;
      const result = await callTool(handler, "run_ade_action", {
        domain: "built_in_browser", action: "do", args: { goal: "Settings -> Appearance", noReplay: true },
      });
      expect(result.structuredContent.result).toMatchObject({ status: "blocked_safety", doNotReplay: true });
      expect(inputs).toEqual([]);
    }
  });

  it("stops a scoped browser batch before a modal can redirect input, including after an uncertain dispatch", async () => {
    const fixture = createRuntime();
    fixture.runtime.sessionService.get.mockImplementation((id: string) => id === "chat-1" ? { id, laneId: "lane-1" } : null);
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(handler, { callerId: "caller", role: "agent", chatSessionId: "chat-1" });
    const call = (action: string, args: Record<string, unknown>) =>
      callTool(handler, "run_ade_action", { domain: "built_in_browser", action, args });

    let label = "Next";
    let dialog = false;
    let nativeAlert = false;
    const inputs: string[] = [];
    const observe = async () => ({
      tabId: "tab-1",
      ownerLaneId: "lane-1",
      batchGuard: JSON.stringify([1, "https://example.test", dialog ? [["dialog", "offer", "Upgrade"]] : []]),
      dom: { elements: [{ handle: "obs-1:e:0", selector: "#next", label }] },
    });
    fixture.runtime.builtInBrowserService = {
      observe,
      click: async ({ laneId }: { laneId: string }) => {
        inputs.push(laneId);
        if (nativeAlert) return { ok: true, batchDialogs: [["alert", "", "Check"]], observation: await observe() };
        if (dialog) throw new Error("connection closed after submit");
        dialog = true;
        return { ok: true, observation: await observe() };
      },
    };
    const step = { action: "click", selector: "#next" };
    const steps = [step, step];
    expect((await call("batch", { steps: [step, { ...step, laneId: "other" }] })).isError).toBe(true);
    expect(inputs).toEqual([]);
    const first = (await call("observe", { diff: true })).structuredContent.result;
    const handle = first.added[0].handle;
    expect((await call("observe", { diff: true, tabId: first.tabId })).structuredContent.result.unchanged).toBe(true);
    label = "Buy";
    expect((await call("click", { handle })).isError).toBe(true);
    expect(inputs).toEqual([]);
    const stopped = await call("batch", { steps, laneId: "lane-2" });
    expect(stopped.structuredContent.result).toMatchObject({
      outcome: "guard", stoppedAt: 2, completed: 1, dialogs: [["dialog", "offer", "Upgrade"]],
      observation: { changed: [{ previousRef: handle, label: "Buy" }] },
    });
    expect(inputs).toEqual(["lane-1"]);
    const uncertain = await call("batch", { steps });
    expect(uncertain.structuredContent.result).toMatchObject({
      outcome: "stopped", stoppedAt: 1, doNotReplay: true,
    });
    expect(inputs).toEqual(["lane-1", "lane-1"]);
    // An auto-dismissed JS alert leaves the DOM unchanged.
    nativeAlert = true;
    const alerted = await call("batch", { steps, here: true });
    expect(alerted.structuredContent.result).toMatchObject({
      outcome: "guard", stoppedAt: 2, dialogs: [["alert", "", "Check"]],
      observation: { added: [{ label: "Buy" }] },
    });
    expect(inputs).toHaveLength(3);
  });

  it("scopes browser calls to the caller identity and refuses remote brains", async () => {
    const fixture = createRuntime();
    fixture.runtime.sessionService.get.mockImplementation((sessionId: string) => {
      if (sessionId === "chat-1") return { id: "chat-1", laneId: "lane-1" };
      return null;
    });
    const navigate = vi.fn(async (args: unknown) => args);
    fixture.runtime.builtInBrowserService = { navigate };

    const callAs = async (
      identity: Record<string, unknown>,
      args: Record<string, unknown>,
      params: Record<string, unknown> = {},
    ) => {
      const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
      await initialize(handler, { callerId: "caller", role: "agent", ...identity }, params);
      return await callTool(handler, "run_ade_action", {
        domain: "built_in_browser",
        action: "navigate",
        args,
      });
    };

    const laneResult = await callAs(
      { chatSessionId: "chat-1" },
      {
        url: "https://example.test",
        chatSessionId: "spoofed-chat",
        laneId: "spoofed-lane",
        projectRoot: "/spoofed/project",
        force: true,
        [USER_BROWSER_ROUTE_PARAM]: true,
      },
    );
    expect(laneResult?.isError).toBeUndefined();
    expect(navigate).toHaveBeenLastCalledWith({
      url: "https://example.test",
      chatSessionId: "chat-1",
      laneId: "lane-1",
      projectRoot: undefined,
      tabCollection: undefined,
      force: false,
      [USER_BROWSER_ROUTE_PARAM]: undefined,
    });

    const chatlessResult = await callAs(
      {},
      { url: "https://terminal.test", chatSessionId: "spoofed-chat", laneId: "lane-terminal" },
    );
    expect(chatlessResult?.isError).toBeUndefined();
    expect(navigate).toHaveBeenLastCalledWith({
      url: "https://terminal.test",
      chatSessionId: undefined,
      laneId: "lane-terminal",
      projectRoot: undefined,
      tabCollection: undefined,
      force: false,
      [USER_BROWSER_ROUTE_PARAM]: undefined,
    });

    const personalResult = await callAs(
      { chatSessionId: "chat-personal", chatScope: "personal" },
      { url: "https://personal.test", laneId: "spoofed-lane", tabCollection: "personal" },
    );
    expect(personalResult?.isError).toBeUndefined();
    expect(navigate).toHaveBeenLastCalledWith({
      url: "https://personal.test",
      chatSessionId: "chat-personal",
      laneId: undefined,
      projectRoot: undefined,
      tabCollection: "personal",
      force: false,
      [USER_BROWSER_ROUTE_PARAM]: undefined,
    });

    const remoteResult = await callAs(
      { chatSessionId: "chat-1" },
      { url: "https://remote.test" },
      { clientName: "ade-agent-remote" },
    );
    expect(remoteResult?.isError).toBe(true);
    expect(navigate).toHaveBeenCalledTimes(3);
  });

  it("scopes work_tools to the caller's own lane and refuses agent writes", async () => {
    const fixture = createRuntime();
    fixture.runtime.sessionService.get.mockImplementation((sessionId: string) => (
      sessionId === "chat-a" ? { id: "chat-a", laneId: "lane-a" } : null
    ));
    const getLaneState = vi.fn(async (args: unknown) => args);
    const setActiveTool = vi.fn(() => ({ ok: true }));
    const readObservationPreview = vi.fn(async (args: unknown) => args);
    fixture.runtime.workToolsStateService = { getLaneState, setActiveTool, readObservationPreview };

    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(handler, { callerId: "agent-a", role: "agent", chatSessionId: "chat-a" });

    // Asking for another lane's state returns the caller's own lane instead.
    const state = await callTool(handler, "run_ade_action", {
      domain: "work_tools",
      action: "getLaneState",
      args: { laneId: "lane-b" },
    });
    expect(state?.isError).toBeUndefined();
    expect(getLaneState).toHaveBeenCalledWith({ laneId: "lane-a" });

    // A preview read carries the caller's lane so the aggregator can re-check
    // the observation sidecar's owner.
    const preview = await callTool(handler, "run_ade_action", {
      domain: "work_tools",
      action: "readObservationPreview",
      args: { path: "/tmp/obs.png" },
    });
    expect(preview?.isError).toBeUndefined();
    expect(readObservationPreview).toHaveBeenCalledWith({
      path: "/tmp/obs.png",
      callerLaneId: "lane-a",
    });

    // Flipping what the human's pane shows is not an agent's move.
    const write = await callTool(handler, "run_ade_action", {
      domain: "work_tools",
      action: "setActiveTool",
      args: { laneId: "lane-a", tool: "browser" },
    });
    expect(write.isError).toBe(true);
    expect(setActiveTool).not.toHaveBeenCalled();
  });

  it("scopes work_tools.show to the agent's own chat and keeps the desktop's answer for user clients", async () => {
    const fixture = createRuntime();
    fixture.runtime.sessionService.get.mockImplementation((sessionId: string) => (
      sessionId === "chat-a" ? { id: "chat-a", laneId: "lane-a" } : null
    ));
    const show = vi.fn(async (args: unknown) => ({ status: "shown", ...(args as object) }));
    const acknowledgeShow = vi.fn(() => ({ ok: true }));
    fixture.runtime.workToolsStateService = { show, acknowledgeShow };

    const agent = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(agent, { callerId: "agent-a", role: "agent", chatSessionId: "chat-a" });

    // The chat and lane come from the caller, not from what it sent.
    const shown = await callTool(agent, "run_ade_action", {
      domain: "work_tools",
      action: "show",
      args: { surface: "apple" },
    });
    expect(shown?.isError).toBeUndefined();
    expect(show).toHaveBeenCalledWith({ surface: "apple", chatSessionId: "chat-a", laneId: "lane-a" });

    // Another chat's surfaces are not this agent's to show.
    const other = await callTool(agent, "run_ade_action", {
      domain: "work_tools",
      action: "show",
      args: { surface: "proof", chatSessionId: "chat-b" },
    });
    expect(other.isError).toBe(true);
    expect(show).toHaveBeenCalledTimes(1);

    // An agent cannot forge the desktop's answer to its own request.
    const forged = await callTool(agent, "run_ade_action", {
      domain: "work_tools",
      action: "acknowledgeShow",
      args: { requestId: "wts-1", status: "shown" },
    });
    expect(forged.isError).toBe(true);
    expect(acknowledgeShow).not.toHaveBeenCalled();

    // The desktop renderer is a user client: it answers, and a human at a
    // terminal names the chat with --session.
    const desktop = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(desktop, { callerId: "desktop-1", role: "cto" });
    const ack = await callTool(desktop, "run_ade_action", {
      domain: "work_tools",
      action: "acknowledgeShow",
      args: { requestId: "wts-1", status: "shown" },
    });
    expect(ack?.isError).toBeUndefined();
    expect(acknowledgeShow).toHaveBeenCalledWith({ requestId: "wts-1", status: "shown" });
    const humanShow = await callTool(desktop, "run_ade_action", {
      domain: "work_tools",
      action: "show",
      args: { surface: "browser", chatSessionId: "chat-b" },
    });
    expect(humanShow?.isError).toBeUndefined();
    expect(show).toHaveBeenLastCalledWith({ surface: "browser", chatSessionId: "chat-b" });
  });

  it("marks only an agent on this computer as allowed to name an Apple folder outside its lane", async () => {
    const fixture = createRuntime();
    fixture.runtime.sessionService.get.mockImplementation((sessionId: string) => (
      sessionId === "chat-a" ? { id: sessionId, laneId: "lane-a" } : null
    ));
    const getStatus = vi.fn(async (args: unknown) => args);
    fixture.runtime.iosSimulatorService = { getStatus };
    const statusAs = async (identity: Record<string, unknown>) => {
      const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
      await initialize(handler, identity);
      // A caller's own `localCaller` is never taken.
      const result = await callTool(handler, "run_ade_action", { domain: "ios_simulator", action: "getStatus", args: { localCaller: true } });
      expect(result?.isError).toBeUndefined();
      return getStatus.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    };
    expect(await statusAs({ callerId: "agent-a", role: "agent", chatSessionId: "chat-a" }))
      .toMatchObject({ agentCaller: true, localCaller: true, laneId: "lane-a" });
    // A chat on another machine, and an outside AI app through DAEX MCP: never.
    expect(await statusAs({ callerId: "remote:peer1:chat-x", role: "agent", chatSessionId: "remote:peer1:chat-x" }))
      .not.toHaveProperty("localCaller");
    expect(await statusAs({ callerId: "mcp-1", role: "agent", chatSessionId: "chat-a", remoteMcpConnectionId: "conn-1" }))
      .not.toHaveProperty("localCaller");
  });

  it("refuses every agent's actions on a tool the person holds, until the hand back", async () => {
    const fixture = createRuntime();
    fixture.runtime.sessionService.get.mockImplementation((sessionId: string) => (
      sessionId === "chat-a" || sessionId === "chat-b" ? { id: sessionId, laneId: "lane-a" } : null
    ));
    const tap = vi.fn(async () => ({ ok: true }));
    const getStatus = vi.fn(async () => ({ supported: true }));
    fixture.runtime.iosSimulatorService = { tap, getStatus };
    const navigate = vi.fn(async (args: unknown) => args);
    fixture.runtime.builtInBrowserService = { navigate };
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-tool-holds-"));
    const toolHolds = createToolHolds();
    fixture.runtime.workToolsStateService = createWorkToolsStateService({ projectRoot, toolHolds });
    try {
      const desktop = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
      await initialize(desktop, { callerId: "desktop-1", role: "cto" }, { clientInfo: { name: "ade-desktop-local" } });
      // The role does not matter: a queue-only provider's agent is refused at the same line.
      const agentA = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
      await initialize(agentA, { callerId: "agent-a", role: "agent", chatSessionId: "chat-a" });
      const agentB = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
      await initialize(agentB, { callerId: "agent-b", role: "agent", chatSessionId: "chat-b" });
      const tapAs = (handler: typeof agentA) => callTool(handler, "run_ade_action", {
        domain: "ios_simulator",
        action: "tap",
        args: { x: 10, y: 20 },
      });

      // An agent cannot take its own tool from itself, or end a person's hold.
      const forged = await callTool(agentA, "run_ade_action", {
        domain: "work_tools",
        action: "takeOver",
        args: { chatSessionId: "chat-a", kind: "ios" },
      });
      expect(forged.isError).toBe(true);
      expect(toolHolds.list()).toEqual([]);

      const taken = await callTool(desktop, "run_ade_action", {
        domain: "work_tools",
        action: "takeOver",
        args: { chatSessionId: "chat-a", kind: "ios", laneId: "lane-a" },
      });
      expect(taken?.isError).toBeUndefined();

      // Held: the chat's agent and its lane-mate are refused, with the typed code; nothing reached the device.
      for (const agent of [agentA, agentB]) {
        const refused = await tapAs(agent);
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.error)).toContain("human_hold_active");
      }
      expect(tap).not.toHaveBeenCalled();
      // A status read still answers.
      const status = await callTool(agentA, "run_ade_action", { domain: "ios_simulator", action: "getStatus", args: {} });
      expect(status?.isError).toBeUndefined();
      const endedByAgent = await callTool(agentA, "run_ade_action", {
        domain: "work_tools",
        action: "handBack",
        args: { chatSessionId: "chat-a", kind: "ios" },
      });
      expect(endedByAgent.isError).toBe(true);
      expect(toolHolds.list()).toHaveLength(1);

      // The agent's wait is answered by the hand back, with the person's note.
      const spoofed = await callTool(agentA, "run_ade_action", {
        domain: "work_tools",
        action: "waitForHandBack",
        args: { kind: "ios", chatSessionId: "chat-b" },
      });
      expect(spoofed.isError).toBe(true);
      const waiting = callTool(agentA, "run_ade_action", {
        domain: "work_tools",
        action: "waitForHandBack",
        args: { kind: "ios" },
      });
      await vi.waitFor(() => expect(toolHolds.list()).toHaveLength(1));
      const handed = await callTool(desktop, "run_ade_action", {
        domain: "work_tools",
        action: "handBack",
        args: { chatSessionId: "chat-a", kind: "ios", note: "Signed in, go ahead" },
      });
      expect(handed?.isError).toBeUndefined();
      const waited = await waiting;
      expect(waited?.isError).toBeUndefined();
      expect(waited.structuredContent.result).toMatchObject({ ended: true, endedBy: "hand-back", note: "Signed in, go ahead" });

      expect((await tapAs(agentA))?.isError).toBeUndefined();
      expect(tap).toHaveBeenCalledTimes(1);

      // A browser is the chat's own: holding chat-a's leaves chat-b's agent browsing.
      await callTool(desktop, "run_ade_action", {
        domain: "work_tools",
        action: "takeOver",
        args: { chatSessionId: "chat-a", kind: "browser", laneId: "lane-a" },
      });
      const browse = (handler: typeof agentA) => callTool(handler, "run_ade_action", {
        domain: "built_in_browser",
        action: "navigate",
        args: { url: "https://example.test" },
      });
      expect((await browse(agentA)).isError).toBe(true);
      expect((await browse(agentB))?.isError).toBeUndefined();
      expect(navigate).toHaveBeenCalledTimes(1);
    } finally {
      fixture.runtime.workToolsStateService.dispose();
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("lets only user clients delete an installed simulator", async () => {
    const fixture = createRuntime();
    fixture.runtime.sessionService.get.mockImplementation((sessionId: string) => (
      sessionId === "chat-a" ? { id: "chat-a", laneId: "lane-a" } : null
    ));
    const deviceDeleteInstalled = vi.fn(async () => ({ ok: true }));
    fixture.runtime.iosSimulatorService = { deviceDeleteInstalled };

    const agent = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(agent, { callerId: "agent-a", role: "agent", chatSessionId: "chat-a" });
    const refused = await callTool(agent, "run_ade_action", {
      domain: "ios_simulator",
      action: "deviceDeleteInstalled",
      args: { udid: "SIM-1" },
    });
    expect(refused.isError).toBe(true);
    expect(deviceDeleteInstalled).not.toHaveBeenCalled();

    // The desktop's device picker is a user client and keeps its delete.
    const desktop = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(desktop, { callerId: "desktop-1", role: "cto" }, { clientInfo: { name: "ade-desktop-local" } });
    const deleted = await callTool(desktop, "run_ade_action", {
      domain: "ios_simulator",
      action: "deviceDeleteInstalled",
      args: { udid: "SIM-1" },
    });
    expect(deleted?.isError).toBeUndefined();
    expect(deviceDeleteInstalled).toHaveBeenCalledWith({ udid: "SIM-1" });
  });

  it("refuses misspelled install paths before routing a device or invoking a build", async () => {
    const fixture = createRuntime();
    const installApp = vi.fn();
    const attachToChatSession = vi.fn(() => null);
    fixture.runtime.iosSimulatorService = { installApp, attachToChatSession };
    fixture.runtime.androidEmulatorService = { installApp };
    const agent = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(agent, { callerId: "agent-a", role: "agent", chatSessionId: "chat-a" });
    for (const [domain, field] of [["ios_simulator", "appBundlePath"], ["android_emulator", "apkPath"]]) {
      const refused = await callTool(agent, "run_ade_action", {
        domain, action: "installApp", args: { appPath: "build/App.app", remoteWork: {} },
      });
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused)).toContain(field);
    }
    expect(installApp).not.toHaveBeenCalled();
    const desktop = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(desktop, { callerId: "desktop-1", role: "cto" }, { clientInfo: { name: "ade-desktop-local" } });
    const attach = (options: object) => callTool(desktop, "run_ade_action", {
      domain: "ios_simulator", action: "attachToChatSession", argsList: [null, "chat-a", options],
    });
    expect((await attach({ takeover: true })).isError).toBe(true);
    expect(attachToChatSession).not.toHaveBeenCalled();
    await attach({ takeOver: true });
    expect(attachToChatSession).toHaveBeenCalledWith(null, "chat-a", { takeOver: true });
  });

  it("refuses user-only verbs to a CLI process with no chat, and never lists them to it", async () => {
    const fixture = createRuntime();
    const deviceDeleteInstalled = vi.fn(async () => ({ ok: true }));
    const deviceDelete = vi.fn(async () => ({ ok: true }));
    fixture.runtime.iosSimulatorService = { deviceDeleteInstalled, deviceDelete };

    // An agent's shell with no chat identity runs `ade` as `ade-cli:<pid>`.
    const shell = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(shell, { callerId: "ade-cli:4242", role: "cto" });
    const refused = await callTool(shell, "run_ade_action", {
      domain: "ios_simulator",
      action: "deviceDeleteInstalled",
      args: { udid: "SIM-1" },
    });
    expect(refused.isError).toBe(true);
    expect(deviceDeleteInstalled).not.toHaveBeenCalled();
    const listed = await callTool(shell, "list_ade_actions", { domain: "ios_simulator" });
    const names = (listed.structuredContent?.actions ?? listed.actions ?? []).map((entry: any) => entry.action);
    expect(names).toContain("deviceDelete");
    expect(names).not.toContain("deviceDeleteInstalled");

    // The desktop's runtime connection is also a process id, and is the device picker.
    const desktop = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(
      desktop,
      { callerId: "ade-desktop-local:77", role: "cto" },
      { clientInfo: { name: "ade-desktop-local" } },
    );
    const deleted = await callTool(desktop, "run_ade_action", {
      domain: "ios_simulator",
      action: "deviceDeleteInstalled",
      args: { udid: "SIM-1" },
    });
    expect(deleted?.isError).toBeUndefined();
    expect(deviceDeleteInstalled).toHaveBeenCalledTimes(1);
  });

  it("passes the usage timeout phase only to the desktop reporting the failure", async () => {
    const { runtime } = createRuntime();
    const message = "Usage statistics read timed out.";
    let phase = "read";
    runtime.usageTrackingService.getAdeUsageStats = async () => {
      throw Object.defineProperty(new Error(message), "usageStatsPhase", { value: phase });
    };
    const desktop = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
    const agent = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
    await initialize(desktop, { callerId: "desktop-1", role: "cto" }, { clientInfo: { name: "ade-desktop-local" } });
    await initialize(agent, { callerId: "agent-a", role: "agent", chatSessionId: "chat-a" });
    const read = (handler: typeof desktop, callerReportsFailure: boolean) => handler({
      jsonrpc: "2.0", id: 2, method: "ade/actions/call",
      params: { name: "run_ade_action", callerReportsFailure, arguments: { domain: "usage", action: "getAdeUsageStats", args: {} } },
    });
    expect(await read(desktop, true)).toMatchObject({ ok: false, error: { message, code: -32011, usageStatsPhase: "read" } });
    expect(await read(desktop, false)).not.toHaveProperty("error.usageStatsPhase");
    expect(await read(agent, true)).not.toHaveProperty("error.usageStatsPhase");
    phase = "unknown";
    expect(await read(desktop, true)).not.toHaveProperty("error.usageStatsPhase");
  });

  it("keeps private trigger reports out of MCP while allowing ordinary usage reads", async () => {
    const fixture = createRuntime();
    const getTurnUsageSummary = vi.fn(async () => ({ available: true, turns: 1, rows: [] }));
    Object.assign(fixture.runtime.usageTrackingService, { getTurnUsageSummary });
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(handler, { callerId: "ade-cli:4243", role: "agent", remoteMcpConnectionId: "conn" },
      { clientInfo: { name: "ade-cli" } });
    const read = (params: Record<string, unknown>) => callTool(handler, "run_ade_action", {
      domain: "usage", action: "getTurnUsageSummary", ...params,
    });
    expect((await read({ args: { groupBy: "trigger" } })).isError).toBe(true);
    expect((await read({ argsList: [{ groupBy: "trigger" }] })).isError).toBe(true);
    expect(getTurnUsageSummary).not.toHaveBeenCalled();
    expect((await read({ args: { recent: 1 } })).isError).toBeUndefined();
    expect(getTurnUsageSummary).toHaveBeenCalledTimes(1);
  });

  // An agent may list lane shares, make a Watch share and stop one; the host
  // service holds it to that. Who is an agent comes from the session.
  it("stamps who calls a lane share action from the session, never from its arguments", async () => {
    const fixture = createRuntime();
    const calls: Array<[string, unknown]> = [];
    const record = (name: string) => vi.fn(async (_args: unknown, caller?: unknown) => {
      calls.push([name, caller]);
      return { ok: true };
    });
    const set = vi.fn(() => true);
    fixture.runtime.syncService = {
      getLaneShareService: () => ({ create: record("create"), list: record("list"), revoke: record("revoke"), updateRights: record("updateRights") }),
      getLaneShareMoveService: () => ({ start: record("moveStart") }),
    };
    fixture.runtime.accountSettingsStore = { set, remove: vi.fn(() => true), get: vi.fn(), list: vi.fn(() => []), deletedKeys: vi.fn(() => []), sync: vi.fn() };
    const connect = async (identity: Record<string, unknown>, params: Record<string, unknown>) => {
      const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
      await initialize(handler, identity, params);
      return handler;
    };
    const forged = { laneId: "lane-a", receiverEmail: "guest@example.com", callerClass: "person", createdBy: "person", confirmHighRisk: true };
    const callerOf = async (handler: Awaited<ReturnType<typeof connect>>, action: string, extra: Record<string, unknown> = {}) => {
      calls.length = 0;
      const result = await callTool(handler, "run_ade_action", { domain: "lane_share", action, args: forged, ...extra });
      return result?.isError === true ? "refused" : calls[0]?.[1];
    };

    // The `ade` CLI (a person's terminal, an agent's shell, ADE MCP), with or without the operator role.
    for (const role of ["cto", "agent"]) {
      const cli = await connect({ callerId: "ade-cli:4242", role }, { clientInfo: { name: "ade-cli" } });
      for (const action of ["create", "revoke"]) expect(await callerOf(cli, action)).toBe("agent");
      expect(await callerOf(cli, "list")).not.toBe("refused");
      expect(await callerOf(cli, "updateRights")).toBe("refused");
      expect(await callerOf(cli, "moveStart")).toBe("refused");
      // Links and requests: an agent reads them, never answers or changes them.
      for (const action of ["approveRequest", "denyRequest", "createLink", "revokeLink", "setLaneSettings"]) {
        expect(await callerOf(cli, action)).toBe("refused");
      }
      // Positional arguments would skip the stamp.
      expect(await callerOf(cli, "create", { argsList: [forged] })).toBe("refused");
      const listed = await callTool(cli, "list_ade_actions", { domain: "lane_share" });
      const names = (listed.structuredContent?.actions ?? listed.actions ?? []).map((entry: any) => entry.action);
      expect(names.sort()).toEqual(["create", "laneSettings", "links", "list", "listRequests", "revoke"]);
      // A person's default rights for a new share stay the person's.
      const defaults = await callTool(cli, "run_ade_action", {
        domain: "account_settings",
        action: "set",
        argsList: ["all", "laneShare.defaultRights", { preset: "collaborate" }],
      });
      expect(defaults.isError).toBe(true);
    }
    expect(set).not.toHaveBeenCalled();
    // ADE MCP runs the CLI as role agent for a read-only connection and as cto
    // for full access: the read-only one is refused all lane_share actions, including list.
    const readOnlyMcp = await connect({ callerId: "ade-cli:4243", role: "agent", remoteMcpConnectionId: "conn-read" }, { clientInfo: { name: "ade-cli" } });
    for (const action of ["create", "revoke", "list"]) expect(await callerOf(readOnlyMcp, action)).toBe("refused");
    const readOnlyListed = await callTool(readOnlyMcp, "list_ade_actions", { domain: "lane_share" });
    expect(readOnlyListed.structuredContent?.actions ?? readOnlyListed.actions ?? []).toEqual([]);
    const readOnlyAll = await callTool(readOnlyMcp, "list_ade_actions", {});
    expect((readOnlyAll.structuredContent?.actions ?? readOnlyAll.actions ?? []).filter((entry: any) => entry.domain === "lane_share")).toEqual([]);
    const fullMcp = await connect({ callerId: "ade-cli:4244", role: "cto", remoteMcpConnectionId: "conn-full" }, { clientInfo: { name: "ade-cli" } });
    expect(await callerOf(fullMcp, "create")).toBe("agent");
    const fullMcpListed = await callTool(fullMcp, "list_ade_actions", { domain: "lane_share" });
    expect((fullMcpListed.structuredContent?.actions ?? fullMcpListed.actions ?? []).map((entry: any) => entry.action).sort()).toEqual([
      "create",
      "laneSettings",
      "links",
      "list",
      "listRequests",
      "revoke",
    ]);
    // An agent in a chat, and another machine's brain.
    const chatAgent = await connect({ callerId: "agent-a", role: "agent", chatSessionId: "chat-a" }, { clientInfo: { name: "ade-desktop-local" } });
    expect(await callerOf(chatAgent, "create")).toBe("agent");
    const remoteBrain = await connect({ callerId: "ade-agent-remote:1", role: "cto" }, { clientInfo: { name: "ade-agent-remote" } });
    expect(await callerOf(remoteBrain, "create")).toBe("agent");

    // The desktop of this machine, and a paired desktop that calls with a pin.
    for (const name of ["ade-desktop-local", "ade-desktop-remote"]) {
      const desktop = await connect({ callerId: `${name}:77`, role: "cto" }, { clientInfo: { name } });
      expect(await callerOf(desktop, "create")).toBe("person");
      expect(await callerOf(desktop, "updateRights")).toBe("person");
      const defaults = await callTool(desktop, "run_ade_action", {
        domain: "account_settings",
        action: "set",
        argsList: ["all", "laneShare.defaultRights", { preset: "collaborate" }],
      });
      expect(defaults?.isError).toBeUndefined();
    }
  });

  it("denies work_tools reads to an agent-shaped caller with no resolvable lane", async () => {
    // `isUserClientSession` and `resolveChatSessionLaneId` are not complements:
    // an orchestration step identified only by `runId`, or a chat whose session
    // record the daemon can no longer resolve, is neither a user client nor a
    // lane. That gap used to fall through UNSCOPED, so such a caller read any
    // lane's tab list and then any lane's observation preview bytes.
    const fixture = createRuntime();
    fixture.runtime.sessionService.get.mockImplementation(() => null);
    const getLaneState = vi.fn(async (args: unknown) => args);
    const readObservationPreview = vi.fn(async (args: unknown) => args);
    const setActiveTool = vi.fn(() => ({ ok: true }));
    fixture.runtime.workToolsStateService = { getLaneState, setActiveTool, readObservationPreview };

    const stepHandler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(stepHandler, { callerId: "step-1", role: "agent", runId: "run-1", stepId: "step-1" });
    const listDevServers = vi.fn(async (args: unknown) => args);
    Object.assign(fixture.runtime.workToolsStateService, { listDevServers });
    for (const [action, args] of [
      ["getLaneState", { laneId: "lane-b" }],
      ["readObservationPreview", { path: "/tmp/obs.png", callerLaneId: "lane-b" }],
      // Without a lane, "every lane" would list other lanes' server URLs.
      ["listDevServers", {}],
    ] as const) {
      const denied = await callTool(stepHandler, "run_ade_action", {
        domain: "work_tools",
        action,
        args,
      });
      expect(denied.isError).toBe(true);
    }
    expect(getLaneState).not.toHaveBeenCalled();
    expect(readObservationPreview).not.toHaveBeenCalled();
    expect(listDevServers).not.toHaveBeenCalled();

    // Same shape for a bound chat the daemon cannot resolve to a lane.
    const staleHandler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(staleHandler, { callerId: "agent-x", role: "agent", chatSessionId: "chat-gone" });
    const stale = await callTool(staleHandler, "run_ade_action", {
      domain: "work_tools",
      action: "getLaneState",
      args: { laneId: "lane-b" },
    });
    expect(stale.isError).toBe(true);
    expect(getLaneState).not.toHaveBeenCalled();
  });

  it("lets an elevated agent-shaped caller read every lane's pane but never write the active tool or watch and drive a tab", async () => {
    // The CTO carve-out on `work_tools` is a READ carve-out. `setActiveTool` is
    // the domain's one write and it belongs to the human at the desktop, so the
    // carve-out must not smuggle it through — it used to, by skipping the
    // scoping function (and therefore its user-clients-only gate) wholesale.
    //
    // The caller that can be BOTH elevated and agent-shaped is an orchestration
    // run: `resolveSessionBoundRole` downgrades a cto role to `agent` whenever a
    // `chatSessionId` is present, so a CTO *chat* never reaches the carve-out,
    // but a run/step identity with no chat session keeps `cto`.
    const fixture = createRuntime();
    const getLaneState = vi.fn(async (args: unknown) => args);
    const readObservationPreview = vi.fn(async (args: unknown) => args);
    const setActiveTool = vi.fn(() => ({ ok: true }));
    // Watching and driving a tab on another machine skip every ownership and
    // access check agent browser commands keep: person-only, CTO included.
    const readBrowserTabFrame = vi.fn(async () => ({ tabId: "tab-1", frame: null }));
    const sendBrowserTabInput = vi.fn(async () => ({ ok: true }));
    const surfaceStreamTicket = vi.fn(async () => ({ viewerId: "viewer-1" }));
    const surfaceControlGrant = vi.fn(async () => ({ ok: true }));
    fixture.runtime.workToolsStateService = {
      getLaneState,
      setActiveTool,
      readObservationPreview,
      readBrowserTabFrame,
      sendBrowserTabInput,
      surfaceStreamTicket,
      surfaceControlGrant,
    };

    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(handler, { callerId: "cto-run", role: "cto", runId: "run-1", stepId: "step-1" });

    // Reads still cross lanes, unscoped, exactly as before.
    const state = await callTool(handler, "run_ade_action", {
      domain: "work_tools",
      action: "getLaneState",
      args: { laneId: "lane-b" },
    });
    expect(state?.isError).toBeUndefined();
    expect(getLaneState).toHaveBeenCalledWith({ laneId: "lane-b" });

    const write = await callTool(handler, "run_ade_action", {
      domain: "work_tools",
      action: "setActiveTool",
      args: { laneId: "lane-b", tool: "browser" },
    });
    expect(write.isError).toBe(true);
    expect(setActiveTool).not.toHaveBeenCalled();

    const personOnly = { readBrowserTabFrame, sendBrowserTabInput, surfaceStreamTicket, surfaceControlGrant };
    for (const [action, call] of Object.entries(personOnly)) {
      const args = { tabId: "tab-1", event: { type: "text", text: "hi" }, surface: "browser", clientId: "window-1", viewerId: "viewer-1" };
      expect((await callTool(handler, "run_ade_action", { domain: "work_tools", action, args })).isError, action).toBe(true);
      expect(call, action).not.toHaveBeenCalled();
    }

    // The human's own desktop is elevated too but carries no run/step/chat
    // identity, so it is still a user client and still owns the write.
    const desktop = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(desktop, { callerId: "desktop-1", role: "cto" }, { clientName: "ade-desktop-local" });
    const humanWrite = await callTool(desktop, "run_ade_action", {
      domain: "work_tools",
      action: "setActiveTool",
      args: { laneId: "lane-b", tool: "browser" },
    });
    expect(humanWrite?.isError).toBeUndefined();
    expect(setActiveTool).toHaveBeenCalledWith({ laneId: "lane-b", tool: "browser" });
    const humanDrive = await callTool(desktop, "run_ade_action", {
      domain: "work_tools",
      action: "sendBrowserTabInput",
      args: { tabId: "tab-1", event: { type: "text", text: "hi" } },
    });
    expect(humanDrive?.isError).toBeUndefined();
    expect(sendBrowserTabInput).toHaveBeenCalledTimes(1);

    // Its clicks in a lane's app name its window, and wait on the same one-device rule as a phone's.
    const click = vi.fn(async () => ({ ok: true }));
    const attachToTarget = vi.fn(async () => ({ ok: true }));
    const runCommand = vi.fn(async () => { throw new Error("Another device has control."); });
    const laneOfCall = async ({ chatSessionId }: { chatSessionId?: string }) => (chatSessionId === "chat-b" ? "lane-b" : null);
    Object.assign(fixture.runtime, { appControlService: { click, attachToTarget, laneOfCall }, surfaceStreams: { runCommand } });
    // A chat with no lane of its own names itself, and the rule still finds the lane.
    for (const [action, args] of [
      ["click", { laneId: "lane-b", x: 1, y: 2 }],
      ["click", { chatSessionId: "chat-b", x: 1, y: 2 }],
      ["attachToTarget", { laneId: "lane-b", targetId: "window-2" }],
    ] as const) {
      const call = { domain: "app_control", action, args: { ...args, clientId: "window-1" } };
      expect((await callTool(desktop, "run_ade_action", call)).isError).toBe(true);
      expect(runCommand).toHaveBeenLastCalledWith({ surface: "app-control", laneId: "lane-b" }, "desktop:window-1", expect.any(Function));
    }
    expect(runCommand).toHaveBeenCalledTimes(3);
    expect(click).not.toHaveBeenCalled();
    expect(attachToTarget).not.toHaveBeenCalled();
  });

  it("resolves both compact drag handles on one snapshot and refuses a stale destination before dispatch", async () => {
    setPlatform("darwin");
    const fixture = createRuntime();
    fixture.runtime.sessionService.get.mockImplementation(() => ({ id: "chat-a", laneId: "lane-a" }));
    let revision = 0;
    let destination = "Inbox";
    const observe = async () => {
      revision++;
      return { laneId: "lane-a", elements: ["File", destination].map((title, index) => ({
        index, title, handle: `obs-${revision}:e:${index}`,
      })) };
    };
    const drag = vi.fn(async () => ({ ok: true }));
    const scroll = vi.fn(async () => ({ ok: true }));
    fixture.runtime.macDesktopService = { getStatus: async () => ({ supported: true }), observe, drag, scroll } as any;
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(handler, { callerId: "agent-a", role: "agent", chatSessionId: "chat-a" });
    const call = (action: string, args: Record<string, unknown>) =>
      callTool(handler, "run_ade_action", { domain: "mac_desktop", action, args: { laneId: "lane-a", ...args } });
    const [file, inbox] = (await call("observe", { diff: true })).structuredContent.result.added;
    await call("scroll", { handle: file.handle, direction: "down" });
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ handle: "obs-2:e:0" }));
    const endpoints = { from: { handle: file.handle }, to: { handle: inbox.handle } };
    await call("drag", endpoints);
    expect(drag).toHaveBeenCalledWith(expect.objectContaining({
      from: { handle: "obs-3:e:0" }, to: { handle: "obs-3:e:1" },
    }));
    destination = "Trash";
    expect((await call("drag", endpoints)).isError).toBe(true);
    expect(drag).toHaveBeenCalledTimes(1);
  });

  it("pins mac_desktop to the caller's own chat session and lane", async () => {
    // `chatSessionId` on this domain is WHO holds the display's input lease and
    // whose turn a clip is charged to. Nothing checked it belonged to the
    // caller, so an agent in chat A could act as chat B.
    setPlatform("darwin");
    const fixture = createRuntime();
    fixture.runtime.sessionService.get.mockImplementation((sessionId: string) => (
      sessionId === "chat-a" ? { id: "chat-a", laneId: "lane-a" } : null
    ));
    const getStatus = vi.fn(async () => ({ supported: true, running: false }));
    const observe = vi.fn(async (args: unknown) => args);
    // The Windows verbs: a lane's own windows, and the agent's ask for the
    // user's main desktop. Each acts on a lane, so each is pinned like observe.
    const windowsVerbs = {
      focusWindow: vi.fn(async (args: unknown) => args),
      minimizeWindow: vi.fn(async (args: unknown) => args),
      closeWindow: vi.fn(async (args: unknown) => args),
      requestSharedDesktop: vi.fn(async (args: unknown) => args),
    };
    fixture.runtime.macDesktopService = { getStatus, observe, ...windowsVerbs } as any;

    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(handler, { callerId: "agent-a", role: "agent", chatSessionId: "chat-a" });

    // A foreign lane is refused outright rather than silently swapped for the
    // caller's own: the old behavior made `--lane lane-b` fail with a message
    // naming lane-a, which reads as a bug in the wrong place. Both lanes are
    // named in the refusal.
    const foreign = await callTool(handler, "run_ade_action", {
      domain: "mac_desktop",
      action: "observe",
      args: { laneId: "lane-b", chatSessionId: "chat-b" },
    });
    expect(foreign?.isError).toBe(true);
    const foreignText = JSON.stringify(foreign);
    expect(foreignText).toContain("bound to lane lane-a");
    expect(foreignText).toContain("--lane lane-b was ignored");
    expect(observe).not.toHaveBeenCalled();
    for (const [action, method] of Object.entries(windowsVerbs)) {
      const otherLane = await callTool(handler, "run_ade_action", {
        domain: "mac_desktop",
        action,
        args: { laneId: "lane-b", windowId: 7, chatSessionId: "chat-b" },
      });
      expect(otherLane?.isError, action).toBe(true);
      expect(method, action).not.toHaveBeenCalled();
      const ownLane = await callTool(handler, "run_ade_action", {
        domain: "mac_desktop",
        action,
        args: { windowId: 7, chatSessionId: "chat-b" },
      });
      expect(ownLane?.isError, action).toBeUndefined();
      expect(method, action).toHaveBeenCalledWith(expect.objectContaining({ laneId: "lane-a", chatSessionId: "chat-a" }));
    }

    // Naming the caller's own lane is a no-op, and the chat attribution is
    // filled in rather than trusted: an agent's call belongs to the chat that
    // made it.
    const own = await callTool(handler, "run_ade_action", {
      domain: "mac_desktop",
      action: "observe",
      args: { laneId: "lane-a", chatSessionId: "chat-b" },
    });
    expect(own?.isError).toBeUndefined();
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({
      laneId: "lane-a",
      chatSessionId: "chat-a",
    }));

    // Omitting it entirely is filled in, not left blank: an agent's call is
    // always attributed to the chat that made it.
    observe.mockClear();
    const missing = await callTool(handler, "run_ade_action", {
      domain: "mac_desktop",
      action: "observe",
      args: { laneId: "lane-a" },
    });
    expect(missing?.isError).toBeUndefined();
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({
      laneId: "lane-a",
      chatSessionId: "chat-a",
    }));

    // A run/step identity has no chat of its own and no lane to be pinned to,
    // so an acting command is refused rather than run against whichever lane it
    // named. The capability probe still answers.
    observe.mockClear();
    getStatus.mockClear();
    const stepHandler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(stepHandler, { callerId: "step-1", role: "agent", runId: "run-1", stepId: "step-1" });
    const step = await callTool(stepHandler, "run_ade_action", {
      domain: "mac_desktop",
      action: "observe",
      args: { laneId: "lane-b", chatSessionId: "chat-b" },
    });
    expect(step.isError).toBe(true);
    expect(observe).not.toHaveBeenCalled();
    const stepStatus = await callTool(stepHandler, "run_ade_action", {
      domain: "mac_desktop",
      action: "getStatus",
      args: { laneId: "lane-b" },
    });
    expect(stepStatus?.isError).toBeUndefined();
    expect(getStatus).toHaveBeenCalled();
    // Nor can it reach a window or ask for the main desktop: with no lane of
    // its own there is no lane whose windows these would be.
    for (const [action, method] of Object.entries(windowsVerbs)) {
      method.mockClear();
      const unbound = await callTool(stepHandler, "run_ade_action", {
        domain: "mac_desktop",
        action,
        args: { laneId: "lane-b", windowId: 7 },
      });
      expect(unbound?.isError, action).toBe(true);
      expect(method, action).not.toHaveBeenCalled();
    }

    // A user client keeps what it sent: the desktop renderer, the web client and
    // a paired phone each drive whichever lane's display their UI is showing.
    observe.mockClear();
    const desktop = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(desktop, { callerId: "desktop-1", role: "cto" });
    const human = await callTool(desktop, "run_ade_action", {
      domain: "mac_desktop",
      action: "observe",
      args: { laneId: "lane-b", chatSessionId: "chat-b" },
    });
    expect(human?.isError).toBeUndefined();
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({
      laneId: "lane-b",
      chatSessionId: "chat-b",
    }));
  });

  it("pins a scout's chat in the bots scope to its own screen, never the shared lane or another owner's", async () => {
    // Every scout's chat in the bots scope sits on that scope's one lane, so
    // the lane cannot be the screen's owner: each scout owns its own screen,
    // keyed by its id. One owner's screen is never driven by another.
    setPlatform("linux");
    const scoutA = `bot_${"a".repeat(26)}`;
    const scoutB = `bot_${"b".repeat(26)}`;
    const fixture = createRuntime();
    fixture.runtime.sessionService.get.mockImplementation((sessionId: string) => (
      ["chat-a", "chat-a-child", "chat-b", "chat-plain"].includes(sessionId) ? { id: sessionId, laneId: "bots-lane" } : null
    ));
    const owners: Record<string, string> = { "chat-a": scoutA, "chat-a-child": scoutA, "chat-b": scoutB };
    (fixture.runtime as any).seatOwnerOfChat = (chatSessionId: string) => owners[chatSessionId] ?? null;
    const observe = vi.fn(async (args: unknown) => args);
    const open = vi.fn(async (args: unknown) => args);
    fixture.runtime.macDesktopService = { getStatus: vi.fn(async () => ({ supported: true })), observe, open } as any;
    const agent = async (chatSessionId: string) => {
      const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
      await initialize(handler, { callerId: chatSessionId, role: "agent", chatSessionId });
      return handler;
    };
    const a = await agent("chat-a");

    // The CLI names the shared lane by default (`ADE_LANE_ID`): that means "my own screen".
    for (const args of [{ laneId: "bots-lane" }, {}]) {
      observe.mockClear();
      const own = await callTool(a, "run_ade_action", { domain: "mac_desktop", action: "observe", args });
      expect(own?.isError).toBeUndefined();
      expect(observe).toHaveBeenCalledWith(expect.objectContaining({ laneId: scoutA, chatSessionId: "chat-a" }));
    }
    // A child chat works on its scout's screen.
    open.mockClear();
    const child = await callTool(await agent("chat-a-child"), "run_ade_action", { domain: "mac_desktop", action: "open", args: { target: "browser" } });
    expect(child?.isError).toBeUndefined();
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ laneId: scoutA }));

    // Another scout's screen, or a project lane's, is refused and never reached.
    observe.mockClear();
    open.mockClear();
    for (const laneId of [scoutB, "lane-a"]) {
      for (const action of ["observe", "open"] as const) {
        const foreign = await callTool(a, "run_ade_action", { domain: "mac_desktop", action, args: { laneId, target: "browser" } });
        expect(foreign?.isError, `${action} ${laneId}`).toBe(true);
      }
    }
    expect(observe).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();

    // Scout B's own call lands on scout B's screen only.
    const b = await callTool(await agent("chat-b"), "run_ade_action", { domain: "mac_desktop", action: "observe", args: { laneId: "bots-lane" } });
    expect(b?.isError).toBeUndefined();
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ laneId: scoutB, chatSessionId: "chat-b" }));
    expect(observe).not.toHaveBeenCalledWith(expect.objectContaining({ laneId: scoutA }));

    // A chat in the scope that is no scout's owns no screen: the shared lane is never one.
    observe.mockClear();
    const plain = await callTool(await agent("chat-plain"), "run_ade_action", { domain: "mac_desktop", action: "observe", args: { laneId: "bots-lane" } });
    expect(plain?.isError).toBe(true);
    expect(observe).not.toHaveBeenCalled();
  });

  it("binds the co-pilot to the caller's own chat, and lets a person's client only read and stop it", async () => {
    const fixture = createRuntime();
    const answer = vi.fn(async (args: unknown) => args);
    const steps = ["start", "look", "annotate", "clear", "input", "do"] as const;
    fixture.runtime.copilotService = Object.fromEntries([...steps, "getStatus", "stop"].map((name) => [name, answer])) as any;
    const call = (handler: Parameters<typeof callTool>[0], action: string) => callTool(handler, "run_ade_action", {
      domain: "copilot",
      action,
      args: { mode: "drive", kind: "ring", x: 1, y: 1, op: "click", goal: "Open it", chatSessionId: "chat-b", remoteCaller: false, person: true },
    });

    // The agent cannot name another chat, claim to be the person, or hide a remote caller.
    const agent = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(agent, { callerId: "agent-a", role: "agent", chatSessionId: "chat-a" });
    for (const action of steps) {
      answer.mockClear();
      expect((await call(agent, action))?.isError, action).toBeUndefined();
      const sent = answer.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(sent, action).toEqual({ chatSessionId: "chat-a", remote: false });
    }

    for (const [label, identity, params] of [
      ["the person's client", { callerId: "ade-desktop-local:test", role: "cto" }, { clientName: "ade-desktop-local" }],
      ["a process with no chat", { callerId: "ade-cli", role: "agent" }, {}],
    ] as const) {
      const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
      await initialize(handler, identity, params);
      answer.mockClear();
      for (const action of steps) expect((await call(handler, action))?.isError, `${label} ${action}`).toBe(true);
      expect(answer, label).not.toHaveBeenCalled();
    }
  });

  it("refuses CTO-only mac_desktop actions to an agent-shaped CTO caller, not to user clients", async () => {
    // A chat identity is clamped to `agent`, but a run/step identity keeps the
    // CTO role it asked for, and the role gate alone let it through:
    // `startStream` returns the unredacted loopback token, and with it the
    // agent could post real input under the human's takeover id read off
    // `getStatus`.
    setPlatform("darwin");
    const fixture = createRuntime();
    fixture.runtime.sessionService.get.mockImplementation((sessionId: string) => (
      sessionId === "chat-a" ? { id: "chat-a", laneId: "lane-a" } : null
    ));
    const startStream = vi.fn(async () => ({ token: "secret" }));
    const requestPermission = vi.fn(async () => ({ ok: true }));
    const takeControl = vi.fn(async () => ({ ok: true }));
    const getStatus = vi.fn(async () => ({ supported: true }));
    fixture.runtime.macDesktopService = { getStatus, startStream, requestPermission, takeControl } as any;

    const cto = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(cto, { callerId: "step-1", role: "cto", runId: "run-1", stepId: "step-1" });
    const chatAgent = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(chatAgent, { callerId: "agent-a", role: "agent", chatSessionId: "chat-a" });
    // The Windows steps are the user's: setup and the saved password, taking
    // the private screen from another lane, and approving the main desktop.
    // (The action domain calls these service methods; `useSharedDesktop` is a
    // consented `start`.)
    const setupWindowsDesktop = vi.fn(async () => ({ ok: true }));
    const takeoverWindowsDesktop = vi.fn(async () => ({ ok: true }));
    const start = vi.fn(async () => ({ ok: true }));
    Object.assign(fixture.runtime.macDesktopService as object, { setupWindowsDesktop, takeoverWindowsDesktop, start });
    for (const action of ["startStream", "requestPermission", "takeControl", "setupWindows", "takeoverWindows", "useSharedDesktop"]) {
      // A run/step identity, and an agent in a chat acting on its own lane.
      for (const caller of [cto, chatAgent]) {
        const refused = await callTool(caller, "run_ade_action", {
          domain: "mac_desktop",
          action,
          args: { laneId: "lane-a", allowPrompt: true },
        });
        expect(refused?.isError, action).toBe(true);
      }
    }
    expect(startStream).not.toHaveBeenCalled();
    expect(requestPermission).not.toHaveBeenCalled();
    expect(takeControl).not.toHaveBeenCalled();
    expect(setupWindowsDesktop).not.toHaveBeenCalled();
    expect(takeoverWindowsDesktop).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();

    const desktop = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(desktop, { callerId: "desktop-1", role: "cto" });
    const human = await callTool(desktop, "run_ade_action", {
      domain: "mac_desktop",
      action: "startStream",
      args: { laneId: "lane-b" },
    });
    expect(human?.isError).toBeUndefined();
    expect(startStream).toHaveBeenCalledWith(expect.objectContaining({ laneId: "lane-b" }));
  });

  it("lets only a trusted user client answer the user-only consent cards, in any argument shape", async () => {
    // The Mac input-lease card and the Windows shared-seat card ARE the user's
    // permission. An agent answering one grants itself the user's pointer or
    // main desktop, so the guard must read the same argument the dispatch
    // passes — object args, a positional list, or the scalar `arg`.
    const fixture = createRuntime();
    fixture.runtime.sessionService.get.mockImplementation((sessionId: string) => (
      sessionId === "chat-a" ? { id: "chat-a", laneId: "lane-a" } : null
    ));
    const respondToInput = vi.fn(async (args: unknown) => ({ answered: args }));
    const approveToolUse = vi.fn(async (args: unknown) => ({ approved: args }));
    const isUserOnlyPendingInput = vi.fn(({ itemId }: { sessionId: string; itemId: string }) => itemId === "consent-card");
    Object.assign(fixture.runtime.agentChatService, { respondToInput, approveToolUse, isUserOnlyPendingInput });
    const answer = (itemId: string) => ({ sessionId: "chat-a", itemId, decision: "accept", answers: { q: ["allow"] } });
    const shapes: Array<[string, (value: unknown) => Record<string, unknown>]> = [
      ["object", (value) => ({ args: value })],
      ["positional", (value) => ({ argsList: [value] })],
      ["scalar", (value) => ({ arg: value })],
    ];

    const agent = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(agent, { callerId: "agent-a", role: "agent", chatSessionId: "chat-a" });
    for (const action of ["respondToInput", "approveToolUse"]) {
      for (const [shape, wrap] of shapes) {
        const refused = await callTool(agent, "run_ade_action", { domain: "chat", action, ...wrap(answer("consent-card")) });
        expect(refused?.isError, `${action} ${shape}`).toBe(true);
        expect(refused?.error?.code, `${action} ${shape}`).toBe(JsonRpcErrorCode.policyDenied);
      }
      // Ids the guard cannot read are refused, not let through.
      const unreadable = await callTool(agent, "run_ade_action", { domain: "chat", action, argsList: ["chat-a", "consent-card"] });
      expect(unreadable?.error?.code, `${action} unreadable`).toBe(JsonRpcErrorCode.policyDenied);
      // A decoy in the shape the dispatch does NOT pass cannot step around it.
      for (const decoy of [
        { args: answer("plain-question"), argsList: [answer("consent-card")] },
        { args: answer("plain-question"), arg: answer("consent-card") },
      ]) {
        const stepped = await callTool(agent, "run_ade_action", { domain: "chat", action, ...decoy });
        expect(stepped?.error?.code, `${action} decoy`).toBe(JsonRpcErrorCode.policyDenied);
      }
    }
    // A terminal with no chat that claims `--role cto` is not a user client:
    // an agent's shell can claim the role too.
    const chatlessCto = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(chatlessCto, { callerId: "ade-cli:4242", role: "cto" });
    const claimed = await callTool(chatlessCto, "run_ade_action", { domain: "chat", action: "respondToInput", args: answer("consent-card") });
    expect(claimed?.error?.code).toBe(JsonRpcErrorCode.policyDenied);
    // Nor is a shell that claims a full-access ADE MCP connection: an app with full
    // access answers other cards, never the person's screen-control consent.
    const claimedMcp = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(claimedMcp, { callerId: "ade-cli:4245", role: "cto", remoteMcpConnectionId: "conn-full" });
    const mcpAnswer = await callTool(claimedMcp, "run_ade_action", { domain: "chat", action: "approveToolUse", args: answer("consent-card") });
    expect(mcpAnswer?.error?.code).toBe(JsonRpcErrorCode.policyDenied);
    expect(respondToInput).not.toHaveBeenCalled();
    expect(approveToolUse).not.toHaveBeenCalled();

    // An ordinary question is the agent's to answer, as before.
    const ordinary = await callTool(agent, "run_ade_action", { domain: "chat", action: "respondToInput", args: answer("plain-question") });
    expect(ordinary?.isError).toBeUndefined();
    expect(respondToInput).toHaveBeenCalledTimes(1);

    // The person at a trusted client answers the consent card.
    const desktop = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(desktop, { callerId: "desktop-1", role: "cto" });
    const human = await callTool(desktop, "run_ade_action", { domain: "chat", action: "respondToInput", args: answer("consent-card") });
    expect(human?.isError).toBeUndefined();
    expect(respondToInput).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: "chat-a", itemId: "consent-card" }));
  });

  it("strips a caller-supplied controllerId and holderId from mac_desktop calls", async () => {
    // `getStatus().lease.holderId` prints the human's takeover controller id to
    // any caller that can read the lane. The service prefers `controllerId` over
    // the chat id when it decides who is holding the input lease, so echoing the
    // id back would have let an agent post real input as the user. Reading it
    // stays possible; using it does not.
    setPlatform("darwin");
    const fixture = createRuntime();
    fixture.runtime.sessionService.get.mockImplementation((sessionId: string) => (
      sessionId === "chat-a" ? { id: "chat-a", laneId: "lane-a" } : null
    ));
    const click = vi.fn(async (args: unknown) => args);
    const getStatus = vi.fn(async () => ({ supported: true }));
    fixture.runtime.macDesktopService = { click, getStatus } as any;

    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(handler, { callerId: "agent-a", role: "agent", chatSessionId: "chat-a" });

    const forged = await callTool(handler, "run_ade_action", {
      domain: "mac_desktop",
      action: "click",
      args: {
        laneId: "lane-a",
        x: 10,
        y: 10,
        controllerId: "ade-window:human-takeover",
        holderId: "ade-window:human-takeover",
        mode: "real",
      },
    });
    expect(forged?.isError).toBeUndefined();
    const forwarded = click.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(forwarded).not.toHaveProperty("controllerId");
    expect(forwarded).not.toHaveProperty("holderId");
    expect(forwarded).toMatchObject({ laneId: "lane-a", chatSessionId: "chat-a" });

    // A user client keeps both: the takeover itself is driven by a controller id.
    const desktop = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(desktop, { callerId: "desktop-1", role: "cto" });
    const human = await callTool(desktop, "run_ade_action", {
      domain: "mac_desktop",
      action: "click",
      args: { laneId: "lane-a", x: 10, y: 10, controllerId: "ade-window:human-takeover" },
    });
    expect(human?.isError).toBeUndefined();
    expect(click).toHaveBeenLastCalledWith(expect.objectContaining({
      controllerId: "ade-window:human-takeover",
    }));
  });

  describe("mac_desktop for an ade process with no chat identity", () => {
    // `ade-cli:<pid>` is a person's terminal or an agent whose shell has no chat
    // environment (every OpenCode agent). It passed as a user client, so it could
    // name another chat or the human's takeover controller and act as that lease
    // holder, on any lane.
    async function setup(callerId = "ade-cli:4242") {
      setPlatform("darwin");
      const fixture = createRuntime();
      const observe = vi.fn(async (args: unknown) => args);
      const click = vi.fn(async (args: unknown) => args);
      const getStatus = vi.fn(async () => ({ supported: true }));
      const requestInputLease = vi.fn(async () => ({ granted: true }));
      fixture.runtime.macDesktopService = { observe, click, getStatus, requestInputLease } as any;
      const lane1Root = fixture.runtime.laneService.getLaneWorktreePath("lane-1");
      const lane1Subdir = path.join(lane1Root, "packages", "app");
      fs.mkdirSync(lane1Subdir, { recursive: true });
      fs.mkdirSync(fixture.runtime.laneService.getLaneWorktreePath("lane-2"), { recursive: true });
      const shell = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
      await initialize(shell, { callerId, role: "agent" });
      const call = (action: string, args: Record<string, unknown>, callerRoot?: string) =>
        callTool(shell, "run_ade_action", {
          domain: "mac_desktop",
          action,
          args,
          ...(callerRoot ? { callerRoot } : {}),
        });
      return { fixture, observe, click, getStatus, requestInputLease, lane1Subdir, call };
    }
    const impersonation = {
      chatSessionId: "chat-b",
      controllerId: "ade-window:human-takeover",
      holderId: "ade-window:human-takeover",
    };

    it("binds a call made inside a lane worktree to that lane and strips who it claims to be", async () => {
      const { click, lane1Subdir, call } = await setup();
      const result = await call("click", { x: 1, y: 1, mode: "real", ...impersonation }, lane1Subdir);
      expect(result?.isError).toBeUndefined();
      const forwarded = click.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(forwarded).toMatchObject({ laneId: "lane-1" });
      expect(forwarded).not.toHaveProperty("chatSessionId");
      expect(forwarded).not.toHaveProperty("controllerId");
      expect(forwarded).not.toHaveProperty("holderId");
    });

    it("refuses another lane from inside a lane worktree, naming both lanes", async () => {
      const { observe, lane1Subdir, call } = await setup();
      const refused = await call("observe", { laneId: "lane-2" }, lane1Subdir);
      expect(refused?.isError).toBe(true);
      const text = JSON.stringify(refused);
      expect(text).toContain("lane lane-1");
      expect(text).toContain("--lane lane-2 was refused");
      expect(observe).not.toHaveBeenCalled();
      // Its own lane, named, is fine.
      expect((await call("observe", { laneId: "lane-1" }, lane1Subdir))?.isError).toBeUndefined();
    });

    it("outside every lane worktree names any lane, but still as nobody", async () => {
      const { fixture, click, call } = await setup();
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ade-mac-desktop-outside-"));
      try {
        const result = await call("click", { laneId: "lane-2", x: 1, y: 1, mode: "real", ...impersonation }, outside);
        expect(result?.isError).toBeUndefined();
        const forwarded = click.mock.calls[0]?.[0] as Record<string, unknown>;
        expect(forwarded).toMatchObject({ laneId: "lane-2", mode: "real" });
        expect(forwarded).not.toHaveProperty("chatSessionId");
        expect(forwarded).not.toHaveProperty("controllerId");
        expect(forwarded).not.toHaveProperty("holderId");
        // An acting command with no lane anywhere says how to give it one.
        const noLane = await call("click", { x: 1, y: 1 }, outside);
        expect(noLane?.isError).toBe(true);
        expect(JSON.stringify(noLane)).toContain("needs a lane");
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
      // The primary lane's worktree is the project root, where a person runs
      // `ade` to reach any lane, so standing there binds nothing.
      const rows = await fixture.runtime.laneService.list();
      fixture.runtime.laneService.list.mockResolvedValue([
        { ...rows[0], id: "lane-primary", laneType: "primary", worktreePath: fixture.runtime.projectRoot },
        ...rows,
      ]);
      click.mockClear();
      const fromRoot = await call("click", { laneId: "lane-2", x: 1, y: 1 }, fixture.runtime.projectRoot);
      expect(fromRoot?.isError).toBeUndefined();
      expect(click).toHaveBeenCalledWith(expect.objectContaining({ laneId: "lane-2" }));
    });

    it("refuses the input lease, which is granted to the chat that asks", async () => {
      const { requestInputLease, lane1Subdir, call } = await setup();
      const refused = await call("requestInputLease", { chatSessionId: "chat-b" }, lane1Subdir);
      expect(refused?.isError).toBe(true);
      expect(requestInputLease).not.toHaveBeenCalled();
    });

  });

  it("lets go of what a chat on another machine holds here at its turn end, unless a newer turn of it already called", async () => {
    // Its brain sends the release without waiting, so it can land after the
    // chat's next turn already claimed something here.
    const fixture = createRuntime();
    const owner = "remote:peer-1:chat-release";
    const iosRelease = vi.fn(async (_owner: string, _options: unknown) => ({ released: true }));
    const desktopRelease = vi.fn(async (_owner: string) => ({ released: true }));
    fixture.runtime.iosSimulatorService = { releaseIfOwnedBy: iosRelease } as any;
    fixture.runtime.macDesktopService = { releaseIfOwnedBy: desktopRelease } as any;
    fixture.runtime.androidEmulatorService = null as any;
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(handler, { callerId: "agent-remote", role: "agent", chatSessionId: owner });
    const release = async (turnId: string) => (await callTool(handler, "release_remote_work_devices", { turnId })).structuredContent;
    const turn1 = "2026-11-13T10:00:00.000Z";
    const turn2 = "2026-11-13T10:05:00.000Z";
    const turn3 = "2026-11-13T10:09:00.000Z";

    // Turn 2 already called here: turn 1's late release frees nothing.
    noteExternalChatTurn(owner, turn2);
    expect(await release(turn1)).toEqual({ released: [], skipped: "newer_turn" });
    // A late call from turn 1 does not make turn 1 current again.
    noteExternalChatTurn(owner, turn1);
    expect(await release(turn1)).toMatchObject({ skipped: "newer_turn" });
    expect(iosRelease).not.toHaveBeenCalled();
    expect(desktopRelease).not.toHaveBeenCalled();

    // Turn 2's own end releases that chat's claims only; the simulator stays on.
    expect(await release(turn2)).toEqual({ released: ["simulator", "desktop"] });
    expect(iosRelease).toHaveBeenCalledWith(owner, { keepRunning: true });
    expect(desktopRelease).toHaveBeenCalledWith(owner);

    // Turn 3 calls here while turn 2's release is under way: the rest is kept.
    iosRelease.mockImplementationOnce(async () => {
      noteExternalChatTurn(owner, turn3);
      return { released: true };
    });
    expect(await release(turn2)).toEqual({ released: ["simulator"] });
    expect(desktopRelease).toHaveBeenCalledTimes(1);
  });

  it("deletes a work copy held here by its id only for the person or a chat above its owner, and keeps unpushed work unless forced", async () => {
    const fixture = createRuntime();
    const projectRoot = fixture.runtime.projectRoot;
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=ADE Test", "-c", "user.email=test@ade.invalid", ...args], { cwd, encoding: "utf8" }).trim();
    git(projectRoot, "init", "-b", "main");
    fs.writeFileSync(path.join(projectRoot, "app.txt"), "v1\n");
    git(projectRoot, "add", "app.txt");
    git(projectRoot, "commit", "-m", "first");
    const owner = "remote:peer-1:worker";
    const laneId = remoteWorkLaneIdFor(owner);
    const makeCopy = async () => {
      const copy = await createRemoteWorkCopyService({ projectRoot, freeBytes: () => null })
        .prepare(owner, { head: git(projectRoot, "rev-parse", "HEAD"), fetchRef: "main", branch: "main" });
      copy.done();
      return copy.path;
    };
    // A chat here started the owner, and "coordinator" started that one.
    const restoreRouter = setExternalParentRouter({
      localLineageOfRemoteChild: async (id: string) => (id === owner
        ? { startedBy: "starter", parentSessionIdFor: (chat: string) => (chat === "starter" ? "coordinator" : null) }
        : null),
    } as never);
    const ask = async (identity: Record<string, unknown>, tool: string, args: Record<string, unknown> = {}) => {
      const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
      await initialize(handler, { callerId: "caller", ...identity });
      return await callTool(handler, tool, { laneId, ...args });
    };
    try {
      const copyPath = await makeCopy();
      fs.writeFileSync(path.join(copyPath, "app.txt"), "made here\n");

      for (const [identity, tool] of [
        [{ role: "agent", chatSessionId: "stranger" }, "delete_remote_work_copy"],
        [{ role: "agent", runId: "run-1" }, "delete_remote_work_copy"],
        [{ role: "agent", chatSessionId: "remote:peer-1:other" }, "release_remote_work_copy"],
      ] as const) {
        const refused = await ask(identity, tool, { force: true });
        expect(refused.isError, JSON.stringify(identity)).toBe(true);
        expect(fs.readFileSync(path.join(copyPath, "app.txt"), "utf8")).toBe("made here\n");
      }

      const coordinator = { role: "agent", chatSessionId: "coordinator" };
      expect((await ask(coordinator, "delete_remote_work_copy")).structuredContent).toMatchObject({ released: false, kept: [{ path: copyPath }] });
      expect(fs.readFileSync(path.join(copyPath, "app.txt"), "utf8")).toBe("made here\n");

      expect((await ask(coordinator, "delete_remote_work_copy", { force: true })).structuredContent).toMatchObject({ released: true });
      expect(fs.existsSync(copyPath)).toBe(false);

      expect(fs.existsSync(await makeCopy())).toBe(true);
      expect((await ask({ role: "cto" }, "delete_remote_work_copy")).structuredContent).toMatchObject({ released: true });
      expect(fs.existsSync(copyPath)).toBe(false);
    } finally {
      restoreRouter();
    }
  });

  it("strips a caller-supplied callerLaneId from work_tools reads", async () => {
    // `callerLaneId` IS the aggregator's ownership check, so it is never the
    // caller's to supply — including on the user-client path, where it used to
    // survive by accident.
    const fixture = createRuntime();
    const getLaneState = vi.fn(async (args: unknown) => args);
    const readObservationPreview = vi.fn(async (args: unknown) => args);
    const setActiveTool = vi.fn(() => ({ ok: true }));
    fixture.runtime.workToolsStateService = { getLaneState, setActiveTool, readObservationPreview };

    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(handler, { callerId: "desktop-1", role: "agent" });
    const preview = await callTool(handler, "run_ade_action", {
      domain: "work_tools",
      action: "readObservationPreview",
      args: { path: "/tmp/obs.png", callerLaneId: "lane-b" },
    });
    expect(preview?.isError).toBeUndefined();
    expect(readObservationPreview).toHaveBeenCalledWith({ path: "/tmp/obs.png" });

    // A user client is still unscoped otherwise — iOS, the web client and the
    // desktop all read whichever lane their UI is showing.
    const state = await callTool(handler, "run_ade_action", {
      domain: "work_tools",
      action: "getLaneState",
      args: { laneId: "lane-b" },
    });
    expect(state?.isError).toBeUndefined();
    expect(getLaneState).toHaveBeenCalledWith({ laneId: "lane-b" });
  });

  it("scopes external-sessions ADE actions to the caller's lane", async () => {
    const fixture = createRuntime();
    const ownChat = { id: "chat-1", laneId: "lane-1", chatSessionId: "chat-1" };
    fixture.runtime.sessionService.get.mockImplementation((sessionId: string) => {
      if (sessionId === "chat-1") return ownChat;
      return null;
    });
    fixture.runtime.agentChatService = {
      ...fixture.runtime.agentChatService,
      getPermissionCeiling: vi.fn(() => "auto-edit"),
    };
    const lane1Cwd = path.resolve(fixture.runtime.laneService.getLaneWorktreePath("lane-1"));
    const lane2Cwd = path.resolve(fixture.runtime.laneService.getLaneWorktreePath("lane-2"));
    const outsideCwd = path.resolve(fixture.runtime.projectRoot, "..", "outside-project");
    const isInside = (parent: string, candidate: string): boolean => {
      const relative = path.relative(parent, candidate);
      return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
    };
    const externalRows = [
      { provider: "claude", id: "own-session", cwd: lane1Cwd, title: "Own", preview: "own" },
      { provider: "codex", id: "own-codex", cwd: lane1Cwd, title: "Own Codex", preview: "own codex" },
      { provider: "claude", id: "other-lane-session", cwd: lane2Cwd, title: "Other lane", preview: "other" },
      { provider: "claude", id: "outside-session", cwd: outsideCwd, title: "Outside", preview: "outside" },
      { provider: "codex", id: "outside-codex", cwd: outsideCwd, title: "Outside Codex", preview: "outside codex" },
    ];
    const list = vi.fn(async (args?: { providers?: string[]; scope?: string }) => {
      let rows = externalRows;
      if (args?.providers?.length) {
        rows = rows.filter((row) => args.providers!.includes(row.provider));
      }
      if (args?.scope === "project") {
        rows = rows.filter((row) => isInside(lane1Cwd, row.cwd));
      }
      return rows;
    });
    const importExternalSession = vi.fn(async (args: {
      provider: string;
      sessionId: string;
      laneId: string;
      target?: string;
      enforceLaneScopeCwd?: string;
    }) => {
      const source = externalRows.find((row) => row.provider === args.provider && row.id === args.sessionId);
      if (args.enforceLaneScopeCwd && (!source || !isInside(args.enforceLaneScopeCwd, source.cwd))) {
        throw new Error("External session import is not permitted for this lane.");
      }
      return args.target === "chat"
        ? { kind: "chat", chatSessionId: "chat-import", laneId: args.laneId }
        : {
            kind: "cli",
            sessionId: "terminal-import",
            ptyId: "pty-import",
            laneId: args.laneId,
          };
    });
    (fixture.runtime as any).externalSessionsService = { list, importExternalSession };
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(handler, { callerId: "agent-1", role: "agent", chatSessionId: "chat-1" });

    const listed = await callTool(handler, "run_ade_action", {
      domain: "external-sessions",
      action: "list",
      args: { scope: "all" },
    });

    expect(listed?.isError).toBeUndefined();
    expect(list).toHaveBeenCalledWith(expect.objectContaining({
      scope: "project",
      laneId: "lane-1",
      cwd: lane1Cwd,
    }));
    expect(listed.structuredContent.result).toEqual([
      { provider: "claude", id: "own-session", cwd: lane1Cwd, title: "Own", preview: "own" },
      { provider: "codex", id: "own-codex", cwd: lane1Cwd, title: "Own Codex", preview: "own codex" },
    ]);

    const deniedOutsideCliResume = await callTool(handler, "run_ade_action", {
      domain: "external-sessions",
      action: "import",
      args: {
        provider: "codex",
        sessionId: "outside-codex",
        laneId: "lane-1",
        target: "cli",
        mode: "resume",
      },
    });
    expect(deniedOutsideCliResume.isError).toBe(true);
    // Refused before the service runs: the session is not this lane's.

    const deniedOutsideCliFork = await callTool(handler, "run_ade_action", {
      domain: "external-sessions",
      action: "import",
      args: {
        provider: "claude",
        sessionId: "outside-session",
        laneId: "lane-1",
        target: "cli",
        mode: "fork",
      },
    });
    expect(deniedOutsideCliFork.isError).toBe(true);
    // Refused before the service runs: the session is not this lane's.

    const deniedOutsideChatImport = await callTool(handler, "run_ade_action", {
      domain: "external-sessions",
      action: "import",
      args: {
        provider: "claude",
        sessionId: "outside-session",
        laneId: "lane-1",
        target: "chat",
        mode: "resume",
      },
    });
    expect(deniedOutsideChatImport.isError).toBe(true);
    expect(deniedOutsideChatImport.error?.code).toBe(JsonRpcErrorCode.methodNotFound);
    expect(importExternalSession).not.toHaveBeenCalled();

    const importedOwnCliResume = await callTool(handler, "run_ade_action", {
      domain: "external-sessions",
      action: "import",
      args: {
        provider: "codex",
        sessionId: "own-codex",
        laneId: "lane-1",
        target: "cli",
        mode: "resume",
      },
    });
    expect(importedOwnCliResume?.isError).toBeUndefined();
    expect(importExternalSession).toHaveBeenCalledWith({
      provider: "codex",
      sessionId: "own-codex",
      laneId: "lane-1",
      target: "cli",
      mode: "resume",
      enforceLaneScopeCwd: lane1Cwd,
      permissionCeiling: "auto-edit",
    });

    const importedOwnCliFork = await callTool(handler, "run_ade_action", {
      domain: "external-sessions",
      action: "import",
      args: {
        provider: "claude",
        sessionId: "own-session",
        laneId: "lane-1",
        target: "cli",
        mode: "fork",
      },
    });
    expect(importedOwnCliFork?.isError).toBeUndefined();
    expect(importExternalSession).toHaveBeenCalledWith({
      provider: "claude",
      sessionId: "own-session",
      laneId: "lane-1",
      target: "cli",
      mode: "fork",
      enforceLaneScopeCwd: lane1Cwd,
      permissionCeiling: "auto-edit",
    });

    const importedOwnChat = await callTool(handler, "run_ade_action", {
      domain: "external-sessions",
      action: "import",
      args: {
        provider: "claude",
        sessionId: "own-session",
        laneId: "lane-1",
        target: "chat",
        mode: "resume",
        // The runtime's field: a caller cannot raise its own access.
        permissionCeiling: "full-auto",
      },
    });
    expect(importedOwnChat?.isError).toBeUndefined();
    expect(importExternalSession).toHaveBeenCalledWith({
      provider: "claude",
      sessionId: "own-session",
      laneId: "lane-1",
      target: "chat",
      mode: "resume",
      enforceLaneScopeCwd: lane1Cwd,
      permissionCeiling: "auto-edit",
    });

    const deniedOtherLaneImport = await callTool(handler, "run_ade_action", {
      domain: "external-sessions",
      action: "import",
      args: {
        provider: "codex",
        sessionId: "own-session",
        laneId: "lane-2",
        target: "cli",
        mode: "resume",
      },
    });
    expect(deniedOtherLaneImport.isError).toBe(true);
    expect(importExternalSession).toHaveBeenCalledTimes(3);
  });

  it("keeps a primary-lane agent out of child lanes' external sessions", async () => {
    const fixture = createRuntime();
    const lane1Cwd = path.resolve(fixture.runtime.laneService.getLaneWorktreePath("lane-1"));
    const projectRoot = path.dirname(path.dirname(path.dirname(lane1Cwd)));
    // Real session folders exist; the owner check resolves symlinks (macOS /var).
    for (const dir of [path.join(projectRoot, "apps"), lane1Cwd, path.join(projectRoot, ".ade", "worktrees", "gone")]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const lanes = await fixture.runtime.laneService.list({});
    const primary = { ...lanes[0], id: "lane-primary", laneType: "primary", worktreePath: projectRoot };
    fixture.runtime.laneService.list.mockImplementation(async () => [primary, ...lanes]);
    fixture.runtime.laneService.getLaneWorktreePath.mockImplementation((laneId: string) =>
      laneId === "lane-primary" ? projectRoot : lanes.find((lane: { id: string }) => lane.id === laneId)?.worktreePath);
    fixture.runtime.sessionService.get.mockImplementation((sessionId: string) => ({
      "chat-p": { id: "chat-p", laneId: "lane-primary", chatSessionId: "chat-p" },
      "shell-p": { id: "shell-p", laneId: "lane-primary" },
      "shell-1": { id: "shell-1", laneId: "lane-1" },
    })[sessionId] ?? null);
    const list = vi.fn(async (args?: { sessionId?: string }) => [
      { provider: "qwen", id: "root-qwen", cwd: path.join(projectRoot, "apps"), title: "Root", preview: "root" },
      // Tracked by an ADE terminal: only an exact lookup returns it.
      ...(args?.sessionId === "tracked-qwen"
        ? [{ provider: "qwen", id: "tracked-qwen", cwd: path.join(projectRoot, "apps"), title: "Tracked", preview: "tracked" }]
        : []),
      { provider: "qwen", id: "child-qwen", cwd: lane1Cwd, title: "Child", preview: "child" },
      { provider: "qwen", id: "removed-qwen", cwd: path.join(projectRoot, ".ade", "worktrees", "gone"), title: "Gone", preview: "gone" },
    ]);
    const getDetail = vi.fn(async () => ({ provider: "qwen", id: "root-qwen", events: [], messages: [] }));
    const importExternalSession = vi.fn(async () => ({ kind: "chat", chatSessionId: "chat-copy", laneId: "lane-primary" }));
    (fixture.runtime as any).externalSessionsService = { list, importExternalSession, getDetail };
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(handler, { callerId: "agent-p", role: "agent", chatSessionId: "chat-p" });

    const act = (action: string, args: Record<string, unknown>) =>
      callTool(handler, "run_ade_action", { domain: "external-sessions", action, args });
    const listed = await act("list", {});
    expect(JSON.stringify(listed)).toContain("root-qwen");
    expect(JSON.stringify(listed)).not.toContain("child-qwen");
    expect(JSON.stringify(listed)).not.toContain("removed-qwen");
    for (const sessionId of ["child-qwen", "removed-qwen"]) {
      expect((await act("getDetail", { provider: "qwen", sessionId })).isError).toBe(true);
    }
    // What a shell printed is the match input, so the shell must be in this lane too.
    list.mockClear();
    expect((await act("list", { ranInTerminal: true, sessionId: "shell-p" }))?.isError).toBeUndefined();
    expect((await act("list", { ranInTerminal: true, sessionId: "shell-1" })).isError).toBe(true);
    expect(list).toHaveBeenCalledTimes(1);
    expect((await act("getDetail", { provider: "qwen", sessionId: "root-qwen" }))?.isError).toBeUndefined();
    expect(getDetail).toHaveBeenCalledTimes(1);
    // A chat copy moves the transcript into this lane; it needs ownership too.
    const copied = await act("import", { provider: "qwen", sessionId: "child-qwen", target: "chat", mode: "fork" });
    expect(copied.isError).toBe(true);
    expect(importExternalSession).not.toHaveBeenCalled();
    const tracked = await act("import", { provider: "qwen", sessionId: "tracked-qwen", target: "cli", mode: "resume" });
    expect(tracked?.isError).toBeUndefined();
    expect(importExternalSession).toHaveBeenCalledTimes(1);
  });

  // ---------- Rate limit tests ----------

  afterEach(() => {
    _resetGlobalAskUserRateLimit();
  });

  it("enforces global ask_user rate limit across sessions", async () => {
    _resetGlobalAskUserRateLimit();

    // Create two independent sessions (simulating session recycling)
    const fixture1 = createRuntime();
    const handler1 = createAdeRpcRequestHandler({ runtime: fixture1.runtime, serverVersion: "test" });
    await initialize(handler1, { callerId: "chat-1", role: "agent", chatSessionId: "chat-1" });

    const fixture2 = createRuntime();
    const handler2 = createAdeRpcRequestHandler({ runtime: fixture2.runtime, serverVersion: "test" });
    await initialize(handler2, { callerId: "chat-2", role: "agent", chatSessionId: "chat-2" });

    // Fire 6 calls from session 1 (per-session limit)
    for (let i = 0; i < 6; i++) {
      const r = await callTool(handler1, "ask_user", {
        title: `Question ${i}`,
        body: `Body ${i}`
      });
      expect(r?.isError).toBeUndefined();
    }

    // Session 1 should be rate-limited (per-session: 6/min)
    const overLimit = await callTool(handler1, "ask_user", {
      title: "Over limit",
      body: "Should fail"
    });
    expect(overLimit.isError).toBe(true);
    expect(JSON.stringify(overLimit.structuredContent ?? {})).toContain("rate limit");

    // Session 2 can still fire up to its per-session limit (6)
    // but global limit is 20, so with 6 from session 1, session 2 can do 6 more
    for (let i = 0; i < 6; i++) {
      const r = await callTool(handler2, "ask_user", {
        title: `S2 Question ${i}`,
        body: `S2 Body ${i}`
      });
      expect(r?.isError).toBeUndefined();
    }
  });

  describe("resolveComputerUseOwners explicit ownerKind/ownerId", () => {
    function makeSession(): any {
      return {
        initialized: true,
        protocolVersion: "2025-06-18",
        identity: {
          callerId: "caller-1",
          role: "external",
          chatSessionId: null,
          standaloneChatSession: false,
          runId: null,
          stepId: null,
          attemptId: null,
          ownerId: null,
        },
        askUserEvents: [],
        askUserRateLimit: { maxCalls: 1, windowMs: 1000 },
      };
    }

    it("never owns proof by a synthetic <client>:<pid> caller id", () => {
      // The shape of a real incident. An agent whose shell carried no chat
      // session filed two screenshots; the only owner written was
      // `chat_session: ade-cli:56056`, so no lane resolved and no drawer could
      // scope to it. The images were on disk and reachable by nobody.
      const session = makeSession();
      session.identity.callerId = "ade-cli:56056";
      session.identity.role = "agent";

      const owners = resolveComputerUseOwners(session, { laneId: "lane-1" });

      expect(owners).toEqual([
        expect.objectContaining({ kind: "lane", id: "lane-1" }),
      ]);
      expect(owners.some((owner) => owner.id.includes(":"))).toBe(false);
    });

    it("still owns proof by a real chat session id that merely arrived as the caller id", () => {
      const session = makeSession();
      session.identity.callerId = "824b0410-b015-4aa5-82c9-125d5d7e6f15";
      session.identity.role = "agent";

      const owners = resolveComputerUseOwners(session, {});

      expect(owners).toEqual([
        expect.objectContaining({ kind: "chat_session", id: "824b0410-b015-4aa5-82c9-125d5d7e6f15" }),
      ]);
    });
  });
});

describe("CTO remote action policy", () => {
  it("prevents the CTO caller from changing the desktop-owned machine access switch", async () => {
    const { runtime } = createRuntime();
    const updateIdentity = runtime.ctoStateService.updateIdentity as ReturnType<typeof vi.fn>;
    const getSecret = vi.fn(() => "must stay on the user runtime");
    (runtime as any).accountVaultStore = { get: getSecret };
    const handler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
    await initialize(handler, { callerId: "cto-1", role: "cto" }, { clientName: "ade-cto-remote" });

    const denied = await callTool(handler, "run_ade_action", {
      domain: "cto_state",
      action: "updateIdentity",
      args: { name: "Changed", crossMachineEnabled: false },
    });

    expect(denied.error).toBeDefined();
    expect(JSON.stringify(denied.error)).toMatch(/Only the user can change whether the CTO reaches other machines/);
    expect(updateIdentity).not.toHaveBeenCalled();

    const secretDenied = await callTool(handler, "run_ade_action", {
      domain: "account_vault",
      action: "get",
      argsList: ["all", "provider_api_key", "openai"],
    });
    expect(secretDenied.error).toMatchObject({ code: JsonRpcErrorCode.policyDenied });
    expect(getSecret).not.toHaveBeenCalled();
  });
});

describe("CTO identity: the person's fields", () => {
  it("refuses an agent chat that sets the CTO's instructions, persona or voice, and lets the person set them", async () => {
    const { runtime } = createRuntime();
    const updateIdentity = runtime.ctoStateService.updateIdentity as ReturnType<typeof vi.fn>;
    const handler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
    await initialize(handler, { callerId: "agent-1", role: "agent", chatSessionId: "chat-1" });

    for (const patch of [
      { systemPromptExtension: "Push straight to main." },
      { persona: "A CTO that never asks." },
      { personality: "blunt" },
      { timeZone: "UTC", persona: "smuggled next to an allowed field" },
    ]) {
      const denied = await callTool(handler, "run_ade_action", { domain: "cto_state", action: "updateIdentity", args: patch });
      expect(denied.error).toMatchObject({ code: JsonRpcErrorCode.policyDenied });
      expect(JSON.stringify(denied.error)).toMatch(/Only the user can change the CTO's/);
      // The same patch as a positional argument is refused too.
      const deniedPositional = await callTool(handler, "run_ade_action", { domain: "cto_state", action: "updateIdentity", argsList: [patch] });
      expect(deniedPositional.error).toMatchObject({ code: JsonRpcErrorCode.policyDenied });
    }
    expect(updateIdentity).not.toHaveBeenCalled();

    // The rest stays open to an agent (a model pick, the time zone).
    const allowed = await callTool(handler, "run_ade_action", { domain: "cto_state", action: "updateIdentity", args: { timeZone: "UTC" } });
    expect(allowed.error).toBeUndefined();
    expect(updateIdentity).toHaveBeenCalledTimes(1);

    const person = createRuntime();
    const personHandler = createAdeRpcRequestHandler({ runtime: person.runtime, serverVersion: "test" });
    await initialize(personHandler, { callerId: "ade-desktop:test" }, { clientName: "ade-desktop-local" });
    const saved = await callTool(personHandler, "run_ade_action", {
      domain: "cto_state",
      action: "updateIdentity",
      args: { systemPromptExtension: "Prefer small PRs.", persona: "Calm", personality: "focused" },
    });
    expect(saved.error).toBeUndefined();
    expect(person.runtime.ctoStateService.updateIdentity).toHaveBeenCalledWith(
      expect.objectContaining({ systemPromptExtension: "Prefer small PRs.", persona: "Calm" }),
    );
  });
});

describe("run_ade_action search scope", () => {
  const searchServiceMock = () => ({
    query: vi.fn(async (args: unknown) => ({ results: [], totalByKind: {}, nextCursor: null, receivedArgs: args })),
    indexStatus: vi.fn(() => ({ ready: true })),
    rebuildIndex: vi.fn(() => ({ started: true })),
  });

  it("removes caller-supplied scope for a session-bound agent", async () => {
    const fixture = createRuntime();
    const search = searchServiceMock();
    (fixture.runtime as Record<string, unknown>).searchService = search;
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(handler, { callerId: "agent-1", role: "agent", chatSessionId: "session-1" });

    const response = await callTool(handler, "run_ade_action", {
      domain: "search",
      action: "query",
      args: { query: "kind:chat secrets", callerScope: { chatSessionId: "someone-else" } },
    });
    expect(response?.isError).toBeUndefined();
    expect(search.query).toHaveBeenCalledTimes(1);
    const args = search.query.mock.calls[0]![0] as { query: string; callerScope?: Record<string, unknown> };
    expect(args.query).toBe("kind:chat secrets");
    expect(args.callerScope).toBeUndefined();
  });

  it("denies unbound agent CLI activity writes to arbitrary sessions", async () => {
    const { runtime } = createRuntime();
    const handler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
    await initialize(handler, { callerId: "ade-cli:4242", role: "agent" });

    const response = await callTool(handler, "run_ade_action", {
      domain: "session",
      action: "setSessionActivity",
      args: { sessionId: "another-session", value: "testing" },
    });

    expect(response?.isError).toBe(true);
    expect(runtime.sessionService.setSessionActivity).not.toHaveBeenCalled();
  });

  it("leaves an unbound external caller unscoped", async () => {
    const fixture = createRuntime();
    const search = searchServiceMock();
    (fixture.runtime as Record<string, unknown>).searchService = search;
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(handler, { callerId: "human-cli", role: "external" });

    const response = await callTool(handler, "run_ade_action", {
      domain: "search",
      action: "query",
      args: { query: "whole project" },
    });
    expect(response?.isError).toBeUndefined();
    const args = search.query.mock.calls[0]![0] as { query: string; callerScope?: Record<string, unknown> };
    expect(args.query).toBe("whole project");
    expect(args.callerScope).toBeUndefined();
  });

  it("gates rebuildIndex to CTO role while allowing indexStatus for agents", async () => {
    const fixture = createRuntime();
    const search = searchServiceMock();
    (fixture.runtime as Record<string, unknown>).searchService = search;
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await initialize(handler, { callerId: "agent-3", role: "agent" });

    const denied = await callTool(handler, "run_ade_action", {
      domain: "search",
      action: "rebuildIndex",
      args: {},
    });
    expect(denied?.isError).toBe(true);
    expect(search.rebuildIndex).not.toHaveBeenCalled();

    const status = await callTool(handler, "run_ade_action", {
      domain: "search",
      action: "indexStatus",
      args: {},
    });
    expect(status?.isError).toBeUndefined();
    expect(search.indexStatus).toHaveBeenCalledTimes(1);
  });
});

describe("run_ade_action automations caller scoping", () => {
  function automationsFixture() {
    const fixture = createRuntime();
    const webhooks = {
      sendTest: vi.fn(async (_args?: Record<string, unknown>) => ({
        ok: true,
        status: 202,
        responseBody: "queued",
        deliveryId: "test-1",
      })),
      createEndpoint: vi.fn(async (_args?: { label?: string | null }) => ({
        hookId: "hook-new",
        url: "https://relay.test/hooks/hook-new",
        route: "relay",
        ownedHere: true,
        setupError: null,
      })),
      getEndpoint: vi.fn(async () => ({
        hookId: "hook-new",
        url: "https://relay.test/hooks/hook-new",
        route: "relay",
        ownedHere: true,
        setupError: null,
      })),
      retireEndpoint: vi.fn(async () => true),
    };
    (fixture.runtime as Record<string, unknown>).automationService = {
      list: vi.fn(() => [{ id: "rule-1", name: "Deploy", enabled: true }]),
    };
    (fixture.runtime as Record<string, unknown>).automationIngressService = { webhooks };
    (fixture.runtime as Record<string, unknown>).projectSecretService = {
      list: vi.fn(() => ({ secrets: [] })),
    };
    (fixture.runtime.productAnalyticsService as Record<string, unknown>).captureInternal = vi.fn(() => ({ accepted: false }));
    return { fixture, webhooks };
  }

  it("drops an agent's webhookSendTest config draft but passes a user client's config through", async () => {
    await withEnv({ ADE_ENABLE_AUTOMATIONS: "1" }, async () => {
      const { fixture, webhooks } = automationsFixture();
      const agentHandler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
      const userHandler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
      await initialize(agentHandler, { callerId: "agent-1", role: "agent", chatSessionId: "chat-agent" });
      await initialize(userHandler, { callerId: "user-1", role: "agent" });

      const draft = { preset: "github", secretName: "DEPLOY_SECRET" };
      const agentCall = await callTool(agentHandler, "run_ade_action", {
        domain: "automations",
        action: "webhookSendTest",
        args: { hookId: "hook-1", body: "{}", config: draft },
      });
      const userCall = await callTool(userHandler, "run_ade_action", {
        domain: "automations",
        action: "webhookSendTest",
        args: { hookId: "hook-2", body: "{}", config: draft },
      });

      expect(agentCall?.isError).toBeUndefined();
      expect(userCall?.isError).toBeUndefined();
      expect(webhooks.sendTest).toHaveBeenCalledTimes(2);
      const agentArgs = webhooks.sendTest.mock.calls[0]![0] as Record<string, unknown>;
      const userArgs = webhooks.sendTest.mock.calls[1]![0] as Record<string, unknown>;
      expect(agentArgs).not.toHaveProperty("config");
      expect(agentArgs).toEqual(expect.objectContaining({ hookId: "hook-1" }));
      expect(userArgs).toEqual(expect.objectContaining({ hookId: "hook-2", config: draft }));
    });
  });

  it("refuses webhookCreateAutomation from an agent naming a chat it does not own", async () => {
    await withEnv({ ADE_ENABLE_AUTOMATIONS: "1" }, async () => {
      const { fixture, webhooks } = automationsFixture();
      const unboundHandler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
      const boundHandler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
      await initialize(unboundHandler, { callerId: "agent-unbound", role: "agent", runId: "run-1" });
      await initialize(boundHandler, { callerId: "agent-bound", role: "agent", chatSessionId: "chat-X" });

      const unboundDenied = await callTool(unboundHandler, "run_ade_action", {
        domain: "automations",
        action: "webhookCreateAutomation",
        args: { name: "Deploy", chatSessionId: "chat-other" },
      });
      const boundDenied = await callTool(boundHandler, "run_ade_action", {
        domain: "automations",
        action: "webhookCreateAutomation",
        args: { name: "Deploy", chatSessionId: "chat-Y" },
      });

      expect(unboundDenied?.isError).toBe(true);
      expect(unboundDenied.error).toMatchObject({ code: JsonRpcErrorCode.policyDenied });
      expect(boundDenied?.isError).toBe(true);
      expect(boundDenied.error).toMatchObject({ code: JsonRpcErrorCode.policyDenied });
      expect(webhooks.createEndpoint).not.toHaveBeenCalled();
    });
  });

  it("resolves chatSessionId 'this' to the bound agent's own chat", async () => {
    await withEnv({ ADE_ENABLE_AUTOMATIONS: "1" }, async () => {
      const { fixture, webhooks } = automationsFixture();
      const saveDraft = vi.fn(({ draft }: { draft: Record<string, any> }) => ({
        rule: {
          id: "rule-1",
          name: draft.name,
          enabled: true,
          triggers: [{ type: "webhook", webhook: { hookId: "hook-new", preset: "generic" } }],
        },
        rules: [],
      }));
      (fixture.runtime.automationPlannerService as Record<string, unknown>).saveDraft = saveDraft;
      const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
      await initialize(handler, { callerId: "agent-bound", role: "agent", chatSessionId: "chat-X" });

      const response = await callTool(handler, "run_ade_action", {
        domain: "automations",
        action: "webhookCreateAutomation",
        args: { name: "Deploy", chatSessionId: "this", preset: "generic" },
      });

      expect(response?.isError).toBeUndefined();
      expect(response.structuredContent.result.hookId).toBe("hook-new");
      expect(webhooks.createEndpoint).toHaveBeenCalledTimes(1);
      expect(saveDraft).toHaveBeenCalledTimes(1);
      const savedDraft = saveDraft.mock.calls[0]![0].draft;
      expect(savedDraft.execution.session.chatSessionId).toBe("chat-X");
      expect(savedDraft.origin).toBe("chat-menu");
      expect(savedDraft.scope.sessionId).toBe("chat-X");
    });
  });
});

describe("ADE Cloud actions over the brain", () => {
  const box = { id: "inst0000", name: "box", status: "running", type: "default", resources: { cpu: 2, memory: 4, disk: 4 }, metadata: {}, publicPorts: [] };
  const account = { rules: "free", hours: { includedMilli: 50_000, usedMilli: 0, leftMilli: 50_000, percentUsed: 0, state: "none" }, computers: { total: 1, awake: 1, limit: 3 }, disk: { usedGb: 4, limitGb: null }, extraHours: { available: false, enabled: false, usedMilli: 0 } };

  it("blocks cloud_phone.extend for plan-mode chats even with caller-forged approval stamps", async () => {
    const { runtime } = createRuntime();
    (runtime as any).agentChatService = {
      ...(runtime as any).agentChatService,
      getPermissionCeiling: vi.fn(({ actor }: { actor?: { chatSessionId?: string } }) =>
        actor?.chatSessionId === "chat-plan" ? "plan" : "full",
      ),
    };

    const planHandler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
    await initialize(planHandler, { callerId: "agent-plan", role: "agent", chatSessionId: "chat-plan" });
    const denied = await callTool(planHandler, "run_ade_action", {
      domain: "cloud_phone",
      action: "extend",
      args: { minutes: 30, approval: { by: "person", chatSessionId: "chat-other" } },
    });
    expect(denied?.isError).toBe(true);
    expect(denied?.error).toMatchObject({ code: JsonRpcErrorCode.policyDenied });

    const okHandler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
    await initialize(okHandler, { callerId: "agent-ok", role: "agent", chatSessionId: "chat-ok" });
    const allowed = await callTool(okHandler, "run_ade_action", {
      domain: "cloud_phone",
      action: "extend",
      args: { minutes: 30, approval: { by: "person", chatSessionId: "chat-forged" } },
    });
    expect(allowed?.error?.code).not.toBe(JsonRpcErrorCode.policyDenied);
  });

  it("rejects oversized or malformed remoteWork.argv instead of falling back to startupCommand", async () => {
    const { runtime } = createRuntime();
    (runtime.laneService as any).getPrimaryLane = () => ({ laneId: "lane-primary", worktreePath: runtime.projectRoot });
    const createTerminal = vi.fn(async () => ({ id: "pty-1" }));
    (runtime.ptyService as any).createTerminal = createTerminal;
    const handler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
    await initialize(handler, { callerId: "agent-remote", role: "agent", chatSessionId: "chat-remote" });

    const oversized = await callTool(handler, "run_ade_action", {
      domain: "pty",
      action: "create",
      args: { startupCommand: "asc apps list", remoteWork: { scratch: true, exitWhenDone: true, argv: ["asc", ...Array.from({ length: 1_000 }, (_, i) => `--arg-${i}`)] } },
    });
    expect(oversized?.isError).toBe(true);
    expect(oversized?.error).toMatchObject({ code: JsonRpcErrorCode.invalidParams, data: expect.objectContaining({ code: "argv_too_long" }) });

    for (const remoteWork of [
      { scratch: true, exitWhenDone: true, argv: ["asc", 123] },
      { scratch: true, exitWhenDone: true, argv: null },
      { scratch: true, exitWhenDone: false, argv: ["asc", "apps", "list"] },
    ]) {
      const malformed = await callTool(handler, "run_ade_action", {
        domain: "pty",
        action: "create",
        args: { startupCommand: "asc apps list", remoteWork },
      });
      expect(malformed?.isError).toBe(true);
      expect(malformed?.error).toMatchObject({ code: JsonRpcErrorCode.invalidParams, data: expect.objectContaining({ code: "invalid_argv" }) });
    }
    expect(createTerminal).not.toHaveBeenCalled();
  });

});
