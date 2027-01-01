/* eslint-disable @typescript-eslint/no-explicit-any */
import type { LaneDeleteRisk } from "../shared/types";

/**
 * `?mockDeleteUx=1`: synthetic, disposable fixture for visually verifying all
 * lane, multi-lane, and Lead deletion surfaces in standalone Vite preview
 * without touching any real user database, chats, lanes, or branches.
 */
export function applyBrowserMockDeleteUx(
  ade: any,
  store?: { lanes: any[]; sessions: any[] },
): void {
  if (typeof window === "undefined") return;
  const params = new URLSearchParams(window.location.search);
  if (params.get("mockDeleteUx") !== "1") return;

  const now = Date.now();
  const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();

  const leadId = "mock-del-lead";
  const lanes: any[] = [
    {
      id: "lane-primary",
      name: "Primary",
      description: null,
      laneType: "primary",
      baseRef: "main",
      branchRef: "refs/heads/main",
      worktreePath: "/demo/acme-web",
      attachedRootPath: null,
      isEditProtected: false,
      status: { dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false },
      color: null,
      icon: null,
      emoji: null,
      tags: [],
      folder: null,
      createdAt: iso(600),
      archivedAt: null,
    },
    {
      id: "lead-checkout-lane",
      name: "checkout-relaunch",
      description: null,
      laneType: "worktree",
      baseRef: "main",
      branchRef: "refs/heads/daex/checkout-relaunch",
      worktreePath: "/demo/acme-web/.ade/worktrees/checkout-relaunch",
      attachedRootPath: null,
      isEditProtected: false,
      status: { dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false },
      color: "#8b5cf6",
      icon: null,
      emoji: "🚀",
      tags: [],
      folder: null,
      createdAt: iso(260),
      archivedAt: null,
    },
    {
      id: "clean-proof-lane",
      name: "clean-proof-lane",
      description: null,
      laneType: "worktree",
      baseRef: "main",
      branchRef: "refs/heads/daex/clean-proof-lane",
      worktreePath: "/demo/acme-web/.ade/worktrees/clean-proof-lane",
      attachedRootPath: null,
      isEditProtected: false,
      status: { dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false },
      color: "#22c55e",
      icon: null,
      emoji: null,
      tags: [],
      folder: null,
      createdAt: iso(220),
      archivedAt: null,
    },
    {
      id: "dirty-billing-lane",
      name: "dirty-billing-lane",
      description: null,
      laneType: "worktree",
      baseRef: "main",
      branchRef: "refs/heads/daex/dirty-billing-lane",
      worktreePath: "/demo/acme-web/.ade/worktrees/dirty-billing-lane",
      attachedRootPath: null,
      isEditProtected: false,
      status: { dirty: true, ahead: 2, behind: 0, remoteBehind: 0, rebaseInProgress: false },
      color: "#f59e0b",
      icon: null,
      emoji: null,
      tags: [],
      folder: null,
      createdAt: iso(180),
      archivedAt: null,
    },
    {
      id: "branch-mismatch-lane",
      name: "branch-mismatch-lane",
      description: null,
      laneType: "worktree",
      baseRef: "main",
      branchRef: "refs/heads/daex/branch-mismatch-lane",
      worktreePath: "/demo/acme-web/.ade/worktrees/branch-mismatch-lane",
      attachedRootPath: null,
      isEditProtected: false,
      status: { dirty: true, ahead: 1, behind: 0, remoteBehind: 0, rebaseInProgress: false },
      color: "#ef4444",
      icon: null,
      emoji: null,
      tags: [],
      folder: null,
      createdAt: iso(150),
      archivedAt: null,
    },
    {
      id: "flaky-partial-lane",
      name: "flaky-partial-lane",
      description: null,
      laneType: "worktree",
      baseRef: "main",
      branchRef: "refs/heads/daex/flaky-partial-lane",
      worktreePath: "/demo/acme-web/.ade/worktrees/flaky-partial-lane",
      attachedRootPath: null,
      isEditProtected: false,
      status: { dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false },
      color: "#3b82f6",
      icon: null,
      emoji: null,
      tags: [],
      folder: null,
      createdAt: iso(120),
      archivedAt: null,
    },
  ];

  const makeChat = (opts: {
    id: string;
    laneId: string;
    laneName: string;
    laneType?: string;
    title: string;
    toolType?: string;
    status?: string;
    minutesAgo?: number;
    parentId?: string;
    lead?: any;
  }) => ({
    id: opts.id,
    laneId: opts.laneId,
    laneName: opts.laneName,
    laneType: opts.laneType ?? "worktree",
    ptyId: null,
    tracked: true,
    pinned: false,
    manuallyNamed: false,
    goal: opts.title,
    toolType: opts.toolType ?? "claude-chat",
    title: opts.title,
    status: opts.status ?? "idle",
    startedAt: iso((opts.minutesAgo ?? 30) + 15),
    endedAt: opts.status === "running" ? null : iso(opts.minutesAgo ?? 10),
    lastActivityAt: iso(opts.minutesAgo ?? 10),
    archivedAt: null,
    exitCode: null,
    transcriptPath: `.ade/transcripts/${opts.id}.chat.jsonl`,
    headShaStart: null,
    headShaEnd: null,
    lastOutputPreview: opts.status === "running" ? "Running checks…" : "Done.",
    summary: null,
    runtimeState: opts.status === "running" ? "running" : "idle",
    resumeCommand: null,
    resumeMetadata: { provider: "claude", targetKind: "session", targetId: opts.id, launch: {} },
    ...(opts.parentId ? { spawnKind: "subagent", orchestrationParentSessionId: opts.parentId } : {}),
    ...(opts.lead ? { lead: opts.lead } : {}),
  });

  const primaryHelperTitles = [
    "Audit checkout validation paths",
    "Verify coupon stack edge cases",
    "Check Stripe webhook idempotency",
    "Review tax calculation rounding",
    "Inspect mobile viewport overflow",
    "Draft release checklist notes",
    "Compare cart persistence keys",
    "Profile payment form render cost",
    "Check keyboard focus trap order",
    "Verify retry backoff limits",
    "Check invoice PDF line wrapping",
    "Confirm refund partial capture",
    "Check error toast copy length",
    "Review empty cart state copy",
    "Inspect currency formatting locales",
    "Check dark mode border contrast",
    "Verify offline retry banner",
    "Tidy unused feature flag hooks",
  ];

  const sessions: any[] = [
    makeChat({
      id: leadId,
      laneId: "lead-checkout-lane",
      laneName: "checkout-relaunch",
      laneType: "worktree",
      title: "Checkout relaunch",
      minutesAgo: 5,
      lead: {
        v: 1,
        promotedAt: iso(240),
        avatar: { definition: null, color: "#8b5cf6", material: "flat" },
        quietBackgroundWakes: true,
        childReportMode: "on_milestone",
      },
    }),
    ...primaryHelperTitles.map((title, index) => makeChat({
      id: `mock-del-main-${index + 1}`,
      laneId: "lead-checkout-lane",
      laneName: "checkout-relaunch",
      laneType: "worktree",
      title,
      toolType: index % 3 === 1 ? "codex-chat" : index % 3 === 2 ? "grok-chat" : "claude-chat",
      minutesAgo: 15 + index * 4,
      parentId: leadId,
    })),
    makeChat({
      id: "mock-del-clean-1",
      laneId: "clean-proof-lane",
      laneName: "clean-proof-lane",
      title: "Verify clean lane tear-down",
      parentId: leadId,
    }),
    makeChat({
      id: "mock-del-clean-2",
      laneId: "clean-proof-lane",
      laneName: "clean-proof-lane",
      title: "Run clean smoke suite",
      toolType: "codex-chat",
      parentId: leadId,
    }),
    makeChat({
      id: "mock-del-dirty-1",
      laneId: "dirty-billing-lane",
      laneName: "dirty-billing-lane",
      title: "Fix EU VAT rounding in invoiceCalc",
      status: "running",
      minutesAgo: 2,
      parentId: leadId,
    }),
    makeChat({
      id: "mock-del-dirty-2",
      laneId: "dirty-billing-lane",
      laneName: "dirty-billing-lane",
      title: "Add unit tests for tax brackets",
      toolType: "codex-chat",
      parentId: leadId,
    }),
    makeChat({
      id: "mock-del-mismatch-1",
      laneId: "branch-mismatch-lane",
      laneName: "branch-mismatch-lane",
      title: "Check checkout totals branch",
      parentId: leadId,
    }),
    makeChat({
      id: "mock-del-mismatch-2",
      laneId: "branch-mismatch-lane",
      laneName: "branch-mismatch-lane",
      title: "Compare shipping rate table",
      toolType: "codex-chat",
      parentId: leadId,
    }),
    makeChat({
      id: "mock-del-mismatch-stranger",
      laneId: "branch-mismatch-lane",
      laneName: "branch-mismatch-lane",
      title: "Separate ad-hoc experiment",
      toolType: "grok-chat",
    }),
    makeChat({
      id: "mock-del-flaky-1",
      laneId: "flaky-partial-lane",
      laneName: "flaky-partial-lane",
      title: "Clean up stale test watcher",
      parentId: leadId,
    }),
  ];

  const deletedChatRows: any[] = [];
  let flakyFailedOnce = false;

  const repoGithubUrl = "https://github.com/acme/acme-web";
  const riskByLaneId: Record<string, LaneDeleteRisk> = {
    "lead-checkout-lane": {
      laneId: "lead-checkout-lane",
      branchRef: "refs/heads/daex/checkout-relaunch",
      checkedOutBranchRef: "daex/checkout-relaunch",
      branchMismatch: false,
      repoGithubUrl,
      relatedBranches: [
        {
          name: "daex/checkout-relaunch",
          isLaneBranch: true,
          isCheckedOut: true,
          existsLocal: true,
          existsRemote: true,
          otherLaneNames: [],
          githubUrl: `${repoGithubUrl}/tree/daex/checkout-relaunch`,
        },
      ],
      dirty: false,
      changedFileCount: 0,
      hasUnpushedCommits: false,
      unpushedCommitCount: 0,
      remoteBranchExists: true,
      activeChatCount: 0,
      activePtyCount: 0,
      activeWatcherCount: 0,
      envInitialized: false,
      canKeepChats: true,
      canBindBranch: true,
      canBindSessions: true,
    },
    "clean-proof-lane": {
      laneId: "clean-proof-lane",
      branchRef: "refs/heads/daex/clean-proof-lane",
      checkedOutBranchRef: "daex/clean-proof-lane",
      branchMismatch: false,
      repoGithubUrl,
      relatedBranches: [
        {
          name: "daex/clean-proof-lane",
          isLaneBranch: true,
          isCheckedOut: true,
          existsLocal: true,
          existsRemote: true,
          otherLaneNames: [],
          githubUrl: `${repoGithubUrl}/tree/daex/clean-proof-lane`,
        },
      ],
      dirty: false,
      changedFileCount: 0,
      hasUnpushedCommits: false,
      unpushedCommitCount: 0,
      remoteBranchExists: true,
      activeChatCount: 0,
      activePtyCount: 0,
      activeWatcherCount: 0,
      envInitialized: false,
      canKeepChats: true,
      canBindBranch: true,
      canBindSessions: true,
    },
    "dirty-billing-lane": {
      laneId: "dirty-billing-lane",
      branchRef: "refs/heads/daex/dirty-billing-lane",
      checkedOutBranchRef: "daex/dirty-billing-lane",
      branchMismatch: false,
      repoGithubUrl,
      relatedBranches: [
        {
          name: "daex/dirty-billing-lane",
          isLaneBranch: true,
          isCheckedOut: true,
          existsLocal: true,
          existsRemote: true,
          otherLaneNames: [],
          githubUrl: `${repoGithubUrl}/tree/daex/dirty-billing-lane`,
        },
        {
          name: "daex/vat-rounding-spike",
          existsLocal: true,
          existsRemote: true,
          otherLaneNames: [],
          githubUrl: `${repoGithubUrl}/tree/daex/vat-rounding-spike`,
        },
        {
          name: "daex/shared-invoice-types",
          existsLocal: true,
          existsRemote: true,
          otherLaneNames: ["iphone-leads"],
          githubUrl: `${repoGithubUrl}/tree/daex/shared-invoice-types`,
        },
      ],
      dirty: true,
      changedFileCount: 2,
      changedFiles: ["src/billing/invoiceCalc.ts", "src/billing/invoiceCalc.test.ts"],
      hasUnpushedCommits: true,
      unpushedCommitCount: 2,
      remoteBranchExists: true,
      activeChatCount: 1,
      activePtyCount: 0,
      activeWatcherCount: 0,
      envInitialized: false,
      canKeepChats: true,
      canBindBranch: true,
      canBindSessions: true,
    },
    "branch-mismatch-lane": {
      laneId: "branch-mismatch-lane",
      branchRef: "refs/heads/daex/branch-mismatch-lane",
      checkedOutBranchRef: "feature/checkout-totals-v2",
      branchMismatch: true,
      repoGithubUrl,
      relatedBranches: [
        {
          name: "feature/checkout-totals-v2",
          isCheckedOut: true,
          existsLocal: true,
          existsRemote: true,
          otherLaneNames: [],
          githubUrl: `${repoGithubUrl}/tree/feature/checkout-totals-v2`,
        },
        {
          name: "daex/branch-mismatch-lane",
          isLaneBranch: true,
          existsLocal: true,
          existsRemote: true,
          otherLaneNames: [],
          githubUrl: `${repoGithubUrl}/tree/daex/branch-mismatch-lane`,
        },
        {
          name: "daex/shared-shipping-api",
          existsLocal: true,
          existsRemote: true,
          otherLaneNames: ["iphone-leads"],
          githubUrl: `${repoGithubUrl}/tree/daex/shared-shipping-api`,
        },
      ],
      dirty: true,
      changedFileCount: 1,
      changedFiles: ["src/checkout/totals.ts"],
      hasUnpushedCommits: true,
      unpushedCommitCount: 1,
      remoteBranchExists: true,
      activeChatCount: 0,
      activePtyCount: 0,
      activeWatcherCount: 0,
      envInitialized: false,
      canKeepChats: true,
      canBindBranch: true,
      canBindSessions: true,
    },
    "flaky-partial-lane": {
      laneId: "flaky-partial-lane",
      branchRef: "refs/heads/daex/flaky-partial-lane",
      checkedOutBranchRef: "daex/flaky-partial-lane",
      branchMismatch: false,
      repoGithubUrl,
      relatedBranches: [
        {
          name: "daex/flaky-partial-lane",
          isLaneBranch: true,
          isCheckedOut: true,
          existsLocal: true,
          existsRemote: false,
          otherLaneNames: [],
        },
      ],
      dirty: false,
      changedFileCount: 0,
      hasUnpushedCommits: false,
      unpushedCommitCount: 0,
      remoteBranchExists: false,
      activeChatCount: 0,
      activePtyCount: 0,
      activeWatcherCount: 0,
      envInitialized: false,
      canKeepChats: true,
      canBindBranch: true,
      canBindSessions: true,
    },
  };

  if (store) {
    store.lanes.splice(0, store.lanes.length, ...lanes);
    store.sessions.splice(0, store.sessions.length, ...sessions);
  }
  const activeLanes = store ? store.lanes : lanes;
  const activeSessions = store ? store.sessions : sessions;

  ade.lanes.list = async () => [...activeLanes];
  ade.lanes.listSnapshots = async () => activeLanes.map((lane) => {
    const laneSessions = activeSessions.filter((s) => s.laneId === lane.id);
    const runningCount = laneSessions.filter((s) => s.status === "running").length;
    return {
      lane: { ...lane },
      runtime: {
        bucket: runningCount > 0 ? "running" : laneSessions.length > 0 ? "ended" : "none",
        runningCount,
        awaitingInputCount: 0,
        pendingInputCount: 0,
        endedCount: laneSessions.length - runningCount,
        sessionCount: laneSessions.length,
      },
      conflictStatus: null,
      stateSnapshot: null,
      adoptableAttached: false,
    };
  });
  const mockHostParam = params.get("mockHost");
  const mockRemoteHostKind =
    mockHostParam === "daex" || mockHostParam === "local" || mockHostParam === "other_git" || mockHostParam === "github"
      ? mockHostParam
      : "github";

  ade.lanes.getDeleteRisk = async (args: { laneId: string }) => {
    const found = riskByLaneId[args.laneId];
    if (found) {
      if (mockRemoteHostKind === "local") {
        return {
          ...found,
          remoteHostKind: "local" as const,
          repoGithubUrl: null,
          remoteBranchExists: false,
          relatedBranches: found.relatedBranches?.map((branch) => ({
            ...branch,
            existsRemote: false,
            githubUrl: null,
          })),
        };
      }
      if (mockRemoteHostKind === "daex") {
        return {
          ...found,
          remoteHostKind: "daex" as const,
          repoGithubUrl: null,
          relatedBranches: found.relatedBranches?.map((branch) => ({
            ...branch,
            githubUrl: null,
          })),
        };
      }
      return { ...found, remoteHostKind: mockRemoteHostKind };
    }
    const lane = activeLanes.find((l) => l.id === args.laneId);
    return {
      laneId: args.laneId,
      branchRef: lane?.branchRef ?? null,
      checkedOutBranchRef: lane?.branchRef?.replace(/^refs\/heads\//, "") ?? null,
      branchMismatch: false,
      remoteHostKind: mockRemoteHostKind,
      dirty: Boolean(lane?.status?.dirty),
      changedFileCount: lane?.status?.dirty ? 1 : 0,
      hasUnpushedCommits: false,
      unpushedCommitCount: 0,
      remoteBranchExists: false,
      activeChatCount: 0,
      activePtyCount: 0,
      activeWatcherCount: 0,
      envInitialized: false,
      canKeepChats: true,
      canBindBranch: true,
      canBindSessions: true,
    };
  };
  ade.lanes.getReclaimRisk = async (args: { laneId: string }) => ({
    laneId: args.laneId,
    reclaimableBytes: args.laneId === "dirty-billing-lane" ? 186_000_000 : 94_000_000,
    dirty: args.laneId === "dirty-billing-lane" || args.laneId === "branch-mismatch-lane",
    blockedReasons: [],
    ignoredFilesReview: { files: [], totalBytes: 0, truncated: false },
  });
  ade.lanes.delete = async (args: any) => {
    const laneId = args.checkedLeadLaneId ?? args.checkedLaneId ?? args.laneId;
    if (laneId === "flaky-partial-lane" && !flakyFailedOnce) {
      flakyFailedOnce = true;
      throw new Error("A running build watcher held the worktree lock.");
    }
    const idx = activeLanes.findIndex((l) => l.id === laneId);
    if (idx >= 0) activeLanes.splice(idx, 1);
    const removedChats = activeSessions.filter((s) => s.laneId === laneId);
    let keptChats: { reopened: string[]; failed: number } | undefined;
    if (args.keepChats) {
      const reopened: string[] = [];
      for (const chat of removedChats) {
        chat.laneId = "lane-primary";
        chat.laneName = "Primary";
        chat.laneType = "primary";
        delete chat.spawnKind;
        delete chat.orchestrationParentSessionId;
        reopened.push(chat.id);
      }
      keptChats = { reopened, failed: 0 };
    } else {
      for (let i = activeSessions.length - 1; i >= 0; i--) {
        if (activeSessions[i].laneId === laneId) {
          deletedChatRows.push({
            id: activeSessions[i].id,
            title: activeSessions[i].title,
            provider: "claude",
            sourceProvider: "claude",
            modelId: null,
            laneId,
            laneName: activeSessions[i].laneName,
            laneColor: null,
            laneExists: false,
            createdAt: activeSessions[i].startedAt,
            lastActiveAt: activeSessions[i].lastActivityAt,
            deletedAt: new Date().toISOString(),
          });
          activeSessions.splice(i, 1);
        }
      }
    }
    return {
      leftoverWorktree: null,
      savedWork: riskByLaneId[laneId]?.dirty ? { id: `saved-${laneId}`, laneId, laneName: laneId } : null,
      ...(keptChats ? { keptChats } : {}),
    };
  };

  const baseGetDeletedDetail = typeof ade.agentChat.getDeletedDetail === "function" ? ade.agentChat.getDeletedDetail.bind(ade.agentChat) : null;
  const baseReopenDeleted = typeof ade.agentChat.reopenDeleted === "function" ? ade.agentChat.reopenDeleted.bind(ade.agentChat) : null;
  const baseRemoveDeleted = typeof ade.agentChat.removeDeleted === "function" ? ade.agentChat.removeDeleted.bind(ade.agentChat) : null;

  ade.sessions.list = async () => [...activeSessions];
  ade.agentChat.listDeleted = async () => ({ chats: [...deletedChatRows] });
  ade.agentChat.getDeletedDetail = async (args: { id: string }) => {
    const found = deletedChatRows.find((row) => row.id === args.id);
    if (found) {
      return {
        chat: found,
        messages: [],
      };
    }
    return baseGetDeletedDetail ? baseGetDeletedDetail(args) : { chat: null, messages: [] };
  };
  ade.agentChat.reopenDeleted = async (args: { id: string }) => {
    const idx = deletedChatRows.findIndex((row) => row.id === args.id);
    if (idx >= 0) {
      const [restored] = deletedChatRows.splice(idx, 1);
      activeSessions.push({
        id: restored.id,
        title: restored.title,
        toolType: "claude-chat",
        laneId: restored.laneExists ? restored.laneId : "lane-primary",
        laneName: restored.laneExists ? restored.laneName : "Primary",
        laneType: restored.laneExists ? "worktree" : "primary",
        status: "idle",
        runtimeState: "idle",
        startedAt: restored.createdAt,
        lastActivityAt: restored.lastActiveAt,
      });
      return { sessionId: restored.id, laneId: restored.laneExists ? restored.laneId : "lane-primary" };
    }
    return baseReopenDeleted ? baseReopenDeleted(args) : { sessionId: args.id, laneId: "lane-primary" };
  };
  ade.agentChat.removeDeleted = async (args: { id: string }) => {
    const idx = deletedChatRows.findIndex((row) => row.id === args.id);
    if (idx >= 0) {
      deletedChatRows.splice(idx, 1);
      return { ok: true };
    }
    return baseRemoveDeleted ? baseRemoveDeleted(args) : { ok: true };
  };
  const deleteChatHandler = async (args: { sessionId: string }) => {
    const idx = activeSessions.findIndex((s) => s.id === args.sessionId);
    if (idx >= 0) {
      const [removed] = activeSessions.splice(idx, 1);
      deletedChatRows.push({
        id: removed.id,
        title: removed.title,
        provider: "claude",
        sourceProvider: "claude",
        modelId: null,
        laneId: removed.laneId,
        laneName: removed.laneName,
        laneColor: null,
        laneExists: true,
        createdAt: removed.startedAt,
        lastActiveAt: removed.lastActivityAt,
        deletedAt: new Date().toISOString(),
      });
    }
    return { ok: true };
  };
  ade.agentChat.delete = deleteChatHandler;
  ade.agentChat.deleteSession = deleteChatHandler;
  ade.agentChat.updateSession = async (args: { sessionId: string; spawnKind?: string; orchestrationParentSessionId?: string | null }) => {
    const found = activeSessions.find((s) => s.id === args.sessionId);
    if (found) {
      if (args.spawnKind) found.spawnKind = args.spawnKind;
      if ("orchestrationParentSessionId" in args) found.orchestrationParentSessionId = args.orchestrationParentSessionId;
    }
    return { ok: true };
  };
}
