/* @vitest-environment jsdom */

import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentChatSession,
  LaneSummary,
  OpenProjectBinding,
  TerminalSessionSummary,
  TerminalToolType,
} from "../../../shared/types";
import type { AgentChatSessionCreatedOptions } from "../chat/AgentChatPane";
import { TerminalsPage } from "./TerminalsPage";
import { confirmDialog } from "../ui/dialog/confirm";

vi.mock("../ui/dialog/confirm", async (importOriginal) => ({
  ...(await importOriginal<typeof ModConfirm>()),
  confirmDialog: vi.fn(async () => false),
}));
import {
  forgetWorkPtyLaunchPin,
  workPtyLaunchPinFor,
} from "./cliLaunch";
import { resetRemoteBrowserOpensForTests } from "../../lib/pendingRemoteBrowserOpens";
import type { WorkToolShowRequest } from "../../../shared/types/workToolShow";
import {
  answerWorkToolShowRequest,
  resetWorkToolShowRequestsForTests,
} from "../../lib/workToolShowRequests";
import { resetWorkToolOnScreenForTests } from "../../lib/workToolOnScreen";
import { macDesktopCardGrantedAt, resetMacDesktopCardGrantsForTests } from "../work/macDesktopCardGrants";
import { resetAppControlCardGrantsForTests } from "../work/appControlCardGrants";
import { resetChatCompanionUiStateCacheForTests } from "../chat/chatCompanionUiState";
import type * as ModConfirm from "../ui/dialog/confirm";
import type * as ModCrossMachineLanes from "../../state/crossMachineLanes";
import type * as ModUseWorkMachineRouter from "./useWorkMachineRouter";
import type * as ModAppleMiniPlayerStore from "../apple/appleMiniPlayerStore";

const crossMachineMocks = vi.hoisted(() => ({
  cancelOptimistic: vi.fn(),
  seedOptimistic: vi.fn(),
}));

vi.mock("../../state/crossMachineLanes", async () => ({
  ...(await vi.importActual<typeof ModCrossMachineLanes>(
    "../../state/crossMachineLanes",
  )),
  cancelCrossMachineOptimisticChatSession: crossMachineMocks.cancelOptimistic,
  seedCrossMachineOptimisticChatSession: crossMachineMocks.seedOptimistic,
}));

const workMocks = vi.hoisted(() => {
  const makeChatSession = (id: string, laneId: string): AgentChatSession => ({
    id,
    laneId,
    provider: "codex",
    model: "gpt-5.4",
    modelId: "openai/gpt-5.4",
    status: "idle",
    sessionProfile: "workflow",
    reasoningEffort: "xhigh",
    executionMode: "focused",
    createdAt: "2026-05-14T18:00:00.000Z",
    lastActivityAt: "2026-05-14T18:00:00.000Z",
  });
  const makeTerminalSession = (
    id: string,
    laneId: string,
    toolType: TerminalToolType,
    overrides: Partial<TerminalSessionSummary> = {},
  ): TerminalSessionSummary => ({
    id,
    laneId,
    laneName: laneId === "lane-primary" ? "Primary" : "Background lane",
    ptyId: toolType === "codex-chat" ? null : `pty-${id}`,
    tracked: true,
    pinned: false,
    goal: null,
    toolType,
    title: id,
    status: "running",
    startedAt: "2026-05-14T18:00:00.000Z",
    endedAt: null,
    exitCode: null,
    transcriptPath: "/tmp/transcript",
    headShaStart: null,
    headShaEnd: null,
    lastOutputPreview: null,
    summary: null,
    runtimeState: "running",
    resumeCommand: null,
    ...overrides,
  });
  const laneStatus = { dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false };
  const makeLane = (id: string, name: string, laneType: LaneSummary["laneType"] = "worktree"): LaneSummary => ({
    id,
    name,
    description: null,
    laneType,
    baseRef: "main",
    branchRef: id === "lane-primary" ? "main" : `ade/${id}`,
    worktreePath: `/tmp/${id}`,
    attachedRootPath: null,
    isEditProtected: false,
    color: null,
    icon: null,
    tags: [],
    folder: null,
    status: laneStatus,
    createdAt: "2026-05-14T18:00:00.000Z",
    archivedAt: null,
    activeBranchProfile: null,
    linearIssue: null,
  });

  const fns = {
    selectLane: vi.fn(),
    focusSession: vi.fn(),
    openSessionTab: vi.fn(),
    upsertOptimisticChatSession: vi.fn(),
    refresh: vi.fn().mockResolvedValue(undefined),
    refreshLanes: vi.fn().mockResolvedValue(undefined),
    switchRemoteProject: vi.fn().mockResolvedValue(undefined),
    switchProjectToPath: vi.fn().mockResolvedValue(undefined),
    setWorkViewState: vi.fn(),
    setLaneWorkViewState: vi.fn(),
    setWorkViewMode: vi.fn(),
  };

  const baseWork = {
    lanes: [
      makeLane("lane-primary", "Primary", "primary"),
      makeLane("lane-background", "Background lane"),
    ],
    sessions: [],
    visibleSessions: [],
    tabGroups: [],
    runningFiltered: [],
    awaitingInputFiltered: [],
    endedFiltered: [],
    settledFiltered: [],
    runningSessions: [],
    filtered: [],
    sessionsGroupedByLane: [],
    loading: false,
    canPruneSessionIndex: () => true,
    gridLayoutId: "work-grid",
    gridSets: [],
    setGridSets: vi.fn(),
    activeItemId: null,
    selectedSessionId: null,
    draftKind: "chat",
    draftLaneId: null,
    filterLaneId: "all",
    q: "",
    sessionListOrganization: "by-lane",
    workViewMode: "list",
    workBoardBuckets: {
      needs_you: [], working: [], waiting: [], done: [],
    },
    workBoardWaitingReasons: new Map(),
    workCollapsedLaneIds: [],
    workCollapsedSectionIds: [],
    workSidebarOpen: false,
    workSidebarWidthPct: 36,
    pinnedSessionIds: [],
    closingPtyIds: new Set<string>(),
    setSelectedSessionId: vi.fn(),
    setActiveItemId: vi.fn(),
    closeTab: vi.fn(),
    launchPtySession: vi.fn(),
    setDraftLaneId: vi.fn(),
    showDraftKind: vi.fn(),
    toggleWorkTabGroupCollapsed: vi.fn(),
    setFilterLaneId: vi.fn(),
    setQ: vi.fn(),
    setSessionListOrganization: vi.fn(),
    toggleWorkLaneCollapsed: vi.fn(),
    toggleWorkSectionCollapsed: vi.fn(),
    stopRuntime: vi.fn().mockResolvedValue(undefined),
    ensureSessionLoaded: vi.fn().mockResolvedValue(null),
    removeSessionFromList: vi.fn(),
    setWorkSidebarOpen: vi.fn(),
    setWorkSidebarWidthPct: vi.fn(),
    reorderLaneSessions: vi.fn(),
    togglePinnedSession: vi.fn(),
    ...fns,
  };

  return {
    backgroundSession: makeChatSession("chat-background", "lane-background"),
    foregroundSession: makeChatSession("chat-foreground", "lane-primary"),
    baseWork,
    currentWork: baseWork as any,
    projectRoot: null as string | null,
    projectBinding: null as OpenProjectBinding | null,
    handoffLaunchJobsByScope: {} as Record<string, unknown[]>,
    laneWorkViewByScope: {} as Record<string, unknown>,
    workViewByProject: {} as Record<string, unknown>,
    /** Bindings this window has open besides the active one (per-session pin targets). */
    openRemoteProjectTabs: [] as OpenProjectBinding[],
    /** Cross-machine union slices — lane ownership for `useWorkMachineRouter`. */
    crossMachineLanesByMachineId: {} as Record<string, {
      machineId: string;
      machineName: string;
      targetId: string | null;
      projectId: string | null;
      binding?: OpenProjectBinding | null;
      lanes: LaneSummary[];
      sessions: TerminalSessionSummary[];
      online: boolean;
    }>,
    crossMachineLaneIntendedMachineIds: null as string[] | null,
    fns,
    makeTerminalSession,
  };
});

const sidebarProps = vi.hoisted(() => ({
  latest: null as null | {
    laneId: string | null;
    activeSession: TerminalSessionSummary | null;
    contextTarget: unknown;
    contextDisabledReason: string | null;
  },
}));

type MockSessionListPaneProps = {
  boardHost?: HTMLElement | null;
  runningFiltered: TerminalSessionSummary[];
  awaitingInputFiltered: TerminalSessionSummary[];
  endedFiltered: TerminalSessionSummary[];
  onSelectSession: (id: string, event: React.MouseEvent, visibleSessionIds: string[]) => void;
  onSelectForeignRuntimeSession?: (
    session: TerminalSessionSummary,
    binding: OpenProjectBinding,
    event: React.MouseEvent,
    visibleSessionIds: string[],
  ) => void;
  onBulkDelete?: () => void;
  onBulkStopAndDelete?: () => void;
  onRefreshOrphanSessions?: () => void;
  onContextMenu: (
    session: TerminalSessionSummary,
    event: React.MouseEvent,
    binding?: OpenProjectBinding | null,
    machineName?: string | null,
  ) => void;
};

const sessionListPaneProps = vi.hoisted(() => ({
  latest: null as null | MockSessionListPaneProps,
}));

const workViewAreaProps = vi.hoisted(() => ({
  latest: null as null | {
    resolveSessionRuntimePin?: (session: TerminalSessionSummary) => OpenProjectBinding | null;
  },
}));

vi.mock("../../state/appStore", () => ({
  // The real key builder: the pane's lane scope key is the store's own storage
  // layout, and a mock that reimplemented it would test the mock.
  laneWorkViewScopeKey: (projectRoot: string | null | undefined, laneId: string | null | undefined) => {
    const project = typeof projectRoot === "string" ? projectRoot.trim() : "";
    const lane = typeof laneId === "string" ? laneId.trim() : "";
    return project && lane ? `${project}::${lane}` : "";
  },
  // Same shape the real selectors return: the stored slice, or an empty one.
  // The corner card reads its position/dismissals through these rather than
  // reaching into the maps, so the mock has to answer them.
  selectWorkViewState: (projectKey: string | null | undefined) =>
    (state: { workViewByProject?: Record<string, unknown> }) =>
      (projectKey ? state.workViewByProject?.[projectKey] : null) ?? {},
  selectLaneWorkViewState: (projectKey: string | null | undefined, laneId: string | null | undefined) =>
    (state: { laneWorkViewByScope?: Record<string, unknown> }) => {
      const project = typeof projectKey === "string" ? projectKey.trim() : "";
      const lane = typeof laneId === "string" ? laneId.trim() : "";
      const key = project && lane ? `${project}::${lane}` : "";
      return (key ? state.laneWorkViewByScope?.[key] : null) ?? {};
    },
  selectActiveProjectRoot: (state: {
    projectBinding?: { kind?: string; rootPath?: string | null } | null;
    project?: { rootPath?: string | null } | null;
  }) => {
    if (state.projectBinding?.kind === "remote") return state.projectBinding.rootPath?.trim() || null;
    return state.project?.rootPath?.trim() || null;
  },
  projectStateKeyForBinding: (
    binding: { kind?: string; key?: string | null; rootPath?: string | null } | null | undefined,
    fallbackRoot?: string | null,
  ) => {
    if (binding?.kind === "remote") return (binding.key ?? "").trim();
    return (binding?.rootPath ?? fallbackRoot ?? "").trim();
  },
  selectActiveProjectStateKey: (state: {
    projectBinding?: { kind?: string; key?: string | null } | null;
    project?: { rootPath?: string | null } | null;
  }) => {
    if (state.projectBinding?.kind === "remote") return state.projectBinding.key?.trim() || null;
    return state.project?.rootPath?.trim() || null;
  },
  useAppStore: <T,>(selector: (state: {
    selectedLaneId: string;
    project: { rootPath: string } | null;
    projectBinding: typeof workMocks.projectBinding;
    laneDeleteProgressByLaneId: Record<string, never>;
    switchRemoteProject: typeof workMocks.fns.switchRemoteProject;
    refreshLanes: typeof workMocks.fns.refreshLanes;
    switchProjectToPath: typeof workMocks.fns.switchProjectToPath;
    selectLane: typeof workMocks.fns.selectLane;
    focusSession: typeof workMocks.fns.focusSession;
    setWorkViewState: typeof workMocks.fns.setWorkViewState;
    setLaneWorkViewState: typeof workMocks.fns.setLaneWorkViewState;
    laneWorkViewByScope: Record<string, unknown>;
    workViewByProject: Record<string, unknown>;
    /** Read by `useLanesForPin`, which the page uses to resolve a pinned lane's worktree. */
    laneCacheByProject: Record<string, unknown>;
    lanes: LaneSummary[];
    openRemoteProjectTabs: OpenProjectBinding[];
    openProjectTabRoots: string[];
  }) => T): T =>
    selector({
      selectedLaneId: "lane-primary",
      laneDeleteProgressByLaneId: {},
      projectBinding: workMocks.projectBinding,
      lanes: workMocks.currentWork.lanes,
      openRemoteProjectTabs: workMocks.openRemoteProjectTabs,
      openProjectTabRoots: [],
      switchRemoteProject: workMocks.fns.switchRemoteProject,
      refreshLanes: workMocks.fns.refreshLanes,
      switchProjectToPath: workMocks.fns.switchProjectToPath,
      selectLane: workMocks.fns.selectLane,
      focusSession: workMocks.fns.focusSession,
      setWorkViewState: workMocks.fns.setWorkViewState,
      setLaneWorkViewState: workMocks.fns.setLaneWorkViewState,
      laneWorkViewByScope: workMocks.laneWorkViewByScope,
      workViewByProject: workMocks.workViewByProject,
      laneCacheByProject: {},
      project: workMocks.projectRoot
        ? { rootPath: workMocks.projectRoot }
        : null,
    }),
  useRootAppStore: <T,>(selector: (state: {
    handoffLaunchJobsByScope: typeof workMocks.handoffLaunchJobsByScope;
    crossMachineLanesByMachineId: typeof workMocks.crossMachineLanesByMachineId;
    crossMachineLaneIntendedMachineIds: typeof workMocks.crossMachineLaneIntendedMachineIds;
  }) => T): T =>
    selector({
      handoffLaunchJobsByScope: workMocks.handoffLaunchJobsByScope,
      crossMachineLanesByMachineId: workMocks.crossMachineLanesByMachineId,
      crossMachineLaneIntendedMachineIds: workMocks.crossMachineLaneIntendedMachineIds,
    }),
}));

vi.mock("./useWorkSessions", async () => {
  const { useWorkMachineRouter } = await vi.importActual<typeof ModUseWorkMachineRouter>(
    "./useWorkMachineRouter",
  );
  const { useRetainedCrossMachineSlices } = await vi.importActual<
    typeof ModCrossMachineLanes
  >("../../state/crossMachineLanes");
  return {
    useWorkSessions: () => {
      const retainedCrossMachineSlices = useRetainedCrossMachineSlices();
      const machineRouter = useWorkMachineRouter(retainedCrossMachineSlices);
      const sessionsById = workMocks.currentWork.sessionsById
        ?? new Map<string, TerminalSessionSummary>([
          ...workMocks.currentWork.sessions.map((session: TerminalSessionSummary) => [session.id, session] as const),
          ...retainedCrossMachineSlices
            .flatMap((machine) => machine.sessions)
            .map((session) => [session.id, session] as const),
        ]);
      return {
        ...workMocks.currentWork,
        sessionsById,
        machineRouter,
        resolveSessionRuntimePin: machineRouter.pinForSession,
      };
    },
  };
});

vi.mock("./useWorkLaneDeleteProgress", () => ({
  useWorkLaneDeleteProgress: () => undefined,
}));

vi.mock("./SessionListPane", () => ({
  SessionListPane: (props: MockSessionListPaneProps) => {
    sessionListPaneProps.latest = props;
    const visibleSessions = [
      ...props.runningFiltered,
      ...props.awaitingInputFiltered,
      ...props.endedFiltered,
    ];
    const visibleSessionIds = visibleSessions.map((session) => session.id);
    return (
      <div data-testid="session-list-pane">
        {visibleSessions.map((session) => (
          <React.Fragment key={session.id}>
            <button
              type="button"
              onClick={(event) => props.onSelectSession(session.id, event, visibleSessionIds)}
            >
              select {session.id}
            </button>
            <button
              type="button"
              onClick={(event) => props.onContextMenu(session, event)}
            >
              context menu {session.id}
            </button>
          </React.Fragment>
        ))}
        <button type="button" onClick={() => props.onBulkDelete?.()}>
          bulk delete
        </button>
        <button type="button" onClick={() => props.onBulkStopAndDelete?.()}>
          bulk stop and delete
        </button>
        <button
          type="button"
          onClick={() => props.onRefreshOrphanSessions?.()}
        >
          refresh orphaned records
        </button>
      </div>
    );
  },
}));

vi.mock("./WorkSidebar", () => ({
  WorkSidebar: (props: {
    laneId: string | null;
    activeSession: TerminalSessionSummary | null;
    contextTarget: unknown;
    contextDisabledReason: string | null;
  }) => {
    sidebarProps.latest = props;
    return <div data-testid="work-sidebar" />;
  },
}));

vi.mock("./SessionContextMenu", () => ({
  SessionContextMenu: (props: {
    menu: {
      session: TerminalSessionSummary;
      binding?: OpenProjectBinding | null;
    } | null;
    onStopAndDelete: (
      session: TerminalSessionSummary,
      binding?: OpenProjectBinding | null,
    ) => void;
    onDeleteChat: (
      session: TerminalSessionSummary,
      binding?: OpenProjectBinding | null,
    ) => void;
    onOpenChatHandoff: (
      session: TerminalSessionSummary,
      intent: "local" | "remote",
      binding?: OpenProjectBinding | null,
    ) => void;
    onClose: () => void;
  }) => {
    if (!props.menu) return null;
    const session = props.menu.session;
    return (
      <>
        <button
          type="button"
          onClick={() => {
            props.onStopAndDelete(session, props.menu?.binding);
            props.onClose();
          }}
        >
          context stop and delete {session.id}
        </button>
        <button
          type="button"
          onClick={() => props.onDeleteChat(session, props.menu?.binding)}
        >
          context delete chat {session.id}
        </button>
        <button
          type="button"
          onClick={() => {
            props.onOpenChatHandoff(session, "local", props.menu?.binding);
            props.onClose();
          }}
        >
          context handoff local {session.id}
        </button>
      </>
    );
  },
}));

/**
 * The floating device's own tests own its visibility rule; here the question
 * is only what surface the page hands it.
 */
const miniPlayerProps = vi.hoisted(() => ({
  latest: undefined as undefined | { surface?: unknown },
}));

const floatMocks = vi.hoisted(() => ({
  floatAppleMiniPlayerForChat: vi.fn(async () => true),
}));

vi.mock("../apple/appleMiniPlayerStore", async () => ({
  ...(await vi.importActual<typeof ModAppleMiniPlayerStore>("../apple/appleMiniPlayerStore")),
  floatAppleMiniPlayerForChat: floatMocks.floatAppleMiniPlayerForChat,
  // A device is floating, so the Work page's floating-device host renders the
  // player this file mocks. Whether a player exists at all is the device's own
  // test's question.
  useAppleMiniPlayerTarget: () => ({ laneId: "lane-1", chatSessionId: null, deviceUdid: "udid-mini" }),
}));

vi.mock("../apple/AppleDeviceMiniPlayer", () => ({
  AppleDeviceMiniPlayer: (props: { surface?: unknown }) => {
    miniPlayerProps.latest = props;
    return null;
  },
}));

vi.mock("./SessionInfoPopover", () => ({
  SessionInfoPopover: () => null,
}));

vi.mock("./WorkViewArea", () => ({
  WorkViewArea: (props: {
    onOpenChatSession: (
      session: AgentChatSession,
      options?: AgentChatSessionCreatedOptions,
    ) => void | Promise<void>;
    onToggleTerminalPane?: () => void;
    onOpenTerminalPane?: () => void;
    terminalPaneOpen?: boolean;
    resolveSessionRuntimePin?: (session: TerminalSessionSummary) => OpenProjectBinding | null;
  }) => {
    workViewAreaProps.latest = props;
    return (
    <div data-testid="work-view-area">
      <button
        type="button"
        onClick={() => props.onOpenChatSession(workMocks.backgroundSession, { activate: false, source: "draft-launch" })}
      >
        create background chat
      </button>
      <button
        type="button"
        onClick={() => props.onOpenChatSession(workMocks.foregroundSession, { activate: true, source: "draft-launch" })}
      >
        create foreground chat
      </button>
      <button
        type="button"
        onClick={() => props.onOpenChatSession(workMocks.foregroundSession, {
          activate: true,
          source: "draft-launch",
          laneName: "Primary",
          runtimePin: {
            kind: "remote",
            key: "remote:target-other:project-other",
            targetId: "target-other",
            runtimeName: "Other Mac",
            projectId: "project-other",
            rootPath: "/repo-other",
            displayName: "Other repo",
          },
        })}
      >
        create foreign chat
      </button>
      <button
        type="button"
        data-terminal-open={props.terminalPaneOpen ? "true" : "false"}
        onClick={() => props.onToggleTerminalPane?.()}
      >
        toggle terminal pane
      </button>
      <button
        type="button"
        onClick={() => props.onOpenTerminalPane?.()}
      >
        open terminal pane
      </button>
    </div>
    );
  },
}));

const STUDIO_BINDING: OpenProjectBinding = {
  kind: "remote",
  key: "remote:target-studio:project-a",
  targetId: "target-studio",
  runtimeName: "Mac Studio",
  projectId: "project-a",
  rootPath: "/remote/repo-a",
  displayName: "repo-a",
};

/** The Mac Studio's cross-machine slice: one lane holding `sessions`. */
function studioMachine(laneId: string, sessions: TerminalSessionSummary[]) {
  return {
    machineId: "target-studio",
    machineName: "Mac Studio",
    targetId: "target-studio",
    projectId: "project-a",
    binding: STUDIO_BINDING,
    lanes: [{ ...workMocks.baseWork.lanes[1] as LaneSummary, id: laneId }],
    sessions,
    online: true,
  };
}

/** The tab's copy, on this computer: its own rows act there. */
const TAB_PIN: OpenProjectBinding = { kind: "local", key: "local:/repo", rootPath: "/repo", displayName: "repo" };
function bindTabCopy() {
  workMocks.projectRoot = "/repo";
  workMocks.projectBinding = TAB_PIN;
}

describe("TerminalsPage chat session activation", () => {
  afterEach(() => {
    cleanup();
    vi.mocked(confirmDialog).mockResolvedValue(false);
    workMocks.currentWork = { ...workMocks.baseWork, closingPtyIds: new Set<string>() };
    workMocks.projectRoot = null;
    workMocks.projectBinding = null;
    workMocks.handoffLaunchJobsByScope = {};
    workMocks.openRemoteProjectTabs = [];
    workMocks.crossMachineLanesByMachineId = {};
    workMocks.crossMachineLaneIntendedMachineIds = null;
    workMocks.laneWorkViewByScope = {};
    workMocks.workViewByProject = {};
    sidebarProps.latest = null;
    sessionListPaneProps.latest = null;
    workViewAreaProps.latest = null;
    miniPlayerProps.latest = undefined;
    forgetWorkPtyLaunchPin({ sessionId: "shell-foreign", ptyId: "pty-shell-foreign" });
    forgetWorkPtyLaunchPin({ sessionId: "shell-now-active", ptyId: "pty-shell-now-active" });
    forgetWorkPtyLaunchPin({ sessionId: "chat-foreign" });
    resetRemoteBrowserOpensForTests();
    resetWorkToolShowRequestsForTests();
    resetWorkToolOnScreenForTests();
    vi.clearAllMocks();
  });

  function mockBrowserEvents() {
    Object.defineProperty(window, "ade", {
      configurable: true,
      value: { builtInBrowser: { onEvent: vi.fn(() => vi.fn()) }, iosSimulator: { onEvent: vi.fn(() => vi.fn()) } },
    });
  }

  it("keeps B's runtime pin through an A-before-B scope refill without a launch-registry entry", async () => {
    const studioBinding = STUDIO_BINDING;
    const session = workMocks.makeTerminalSession("shell-foreign", "lane-foreign", "shell");
    const machineABinding: OpenProjectBinding = {
      kind: "remote",
      key: "remote:target-a:project-a",
      targetId: "target-a",
      runtimeName: "Machine A",
      projectId: "project-a",
      rootPath: "/remote/repo-a-copy",
      displayName: "repo-a-copy",
    };
    const machineASession = workMocks.makeTerminalSession("shell-a", "lane-a", "shell");
    // This binding is discoverable only through the replace-on-refresh
    // cross-machine scope, matching the production flap.
    workMocks.openRemoteProjectTabs = [];
    workMocks.crossMachineLaneIntendedMachineIds = ["target-a", "target-studio"];
    workMocks.crossMachineLanesByMachineId = {
      "target-a": {
        machineId: "target-a",
        machineName: "Machine A",
        targetId: "target-a",
        projectId: "project-a",
        binding: machineABinding,
        lanes: [{ ...workMocks.baseWork.lanes[1] as LaneSummary, id: "lane-a" }],
        sessions: [machineASession],
        online: true,
      },
      "target-studio": studioMachine("lane-foreign", [session]),
    };
    mockBrowserEvents();
    const rendered = render(<TerminalsPage />);
    await screen.findByTestId("session-list-pane");

    expect(workPtyLaunchPinFor(session)).toBeNull();
    expect(workViewAreaProps.latest?.resolveSessionRuntimePin?.(session)?.key).toBe(studioBinding.key);

    workMocks.crossMachineLanesByMachineId = {};
    rendered.rerender(<TerminalsPage />);
    expect(workViewAreaProps.latest?.resolveSessionRuntimePin?.(session)?.key).toBe(studioBinding.key);

    // A arrives first. B's retained complete slice still owns the restored
    // terminal's session and lane indexes, so hydration/input cannot fall back
    // to the active machine while B remains intended.
    workMocks.crossMachineLanesByMachineId = {
      "target-a": {
        machineId: "target-a",
        machineName: "Machine A",
        targetId: "target-a",
        projectId: "project-a",
        binding: machineABinding,
        lanes: [{ ...workMocks.baseWork.lanes[1] as LaneSummary, id: "lane-a" }],
        sessions: [{ ...machineASession, lastOutputPreview: "fresh-a" }],
        online: true,
      },
    };
    rendered.rerender(<TerminalsPage />);

    expect(workPtyLaunchPinFor(session)).toBeNull();
    expect(workViewAreaProps.latest?.resolveSessionRuntimePin?.(session)?.key).toBe(studioBinding.key);
  });

  /*
   * The owner's 2026-09-23 report: a lane's simulator floated over the
   * new-chat screen. That screen resolves `activeLaneId` to the composer's
   * draft lane, so a surface built from it would call the new chat "the same
   * lane" — the surface must come from the session in front, and there is none.
   */

  /*
   * `ade ui show` and the floating device an agent's work brings up. The page
   * takes requests only for the session in front: another lane's chat and the
   * new-chat screen get nothing, and a request for a chat in the background is
   * held for when the user opens it.
   */
  describe("show requests", () => {
    let nextRequest = 1;
    const showRequest = (overrides: Partial<WorkToolShowRequest>): WorkToolShowRequest => ({
      requestId: `wts-${nextRequest++}`,
      surface: "apple",
      chatSessionId: "chat-1",
      laneId: "lane-background",
      auto: false,
      requestedAt: new Date(0).toISOString(),
      ...overrides,
    });
    const renderWithChatInFront = async (overrides: Record<string, unknown> = {}) => {
      mockBrowserEvents();
      workMocks.projectRoot = "/repo";
      const chatSession = workMocks.makeTerminalSession("chat-1", "lane-background", "codex-chat");
      workMocks.currentWork = {
        ...workMocks.baseWork,
        sessions: [chatSession],
        visibleSessions: [chatSession],
        activeItemId: "chat-1",
        closingPtyIds: new Set<string>(),
        ...overrides,
      };
      render(<TerminalsPage />);
      await screen.findByTestId("work-view-area");
    };

    /*
     * A float these requests take writes real module state — the card grants
     * and the chat's companion-UI marker — and the Mac Desktop suite below
     * reads it. A leftover grant would let its first assertion pass for
     * nothing, so the same resets it uses run here too.
     */
    afterEach(() => {
      resetMacDesktopCardGrantsForTests();
      resetAppControlCardGrantsForTests();
      resetChatCompanionUiStateCacheForTests();
      window.localStorage.clear();
    });

    /*
     * The browser keeps opening the pane, closed or not: `ade browser handoff`
     * is an agent saying it cannot get past a page and the person has to act
     * there, and there is no floating player for a page.
     */

    /*
     * A screen, app or device show with the pane CLOSED is answered by the
     * lane's floating player. Whether the pane is open is the person's own
     * preference, and the surface an agent drives continuously re-opening it
     * every time they close it is what the owner reported on 2026-10-14.
     */

    /*
     * App Control has no session in this harness, so its card never reaches the
     * screen. The answer is the spent `held` — never a pane, and never a
     * promise that the surface will turn up on its own later.
     */

    /*
     * Regression, 2026-09-23 (chat 13d65dd4): `apple show` printed "shown"
     * while only the floating player was on screen. The answer must describe
     * what is really on screen — which is now either the pane the user has
     * open (this test) or the floating surface the ack names (`shownAs`), never
     * a pane that stayed shut.
     */

    describe("Mac Desktop", () => {
      afterEach(() => {
        resetMacDesktopCardGrantsForTests();
        window.localStorage.clear();
        resetChatCompanionUiStateCacheForTests();
      });

      /*
       * Accessibility-mode input takes no lease and nothing watches yet, so the
       * card never appeared for the chat whose agent drove the display. The
       * agent's activity now authorizes the card, for that chat on that lane.
       */
      it("authorizes the floating card for the chat whose agent drives the display, and no other", async () => {
        await renderWithChatInFront();
        await answerWorkToolShowRequest(showRequest({ surface: "floating-mac-desktop", auto: true }));
        expect(macDesktopCardGrantedAt("lane-background", "chat-1")).not.toBeNull();

        await expect(answerWorkToolShowRequest(showRequest({
          surface: "floating-mac-desktop",
          auto: true,
          chatSessionId: "chat-other",
          laneId: "lane-other",
        }))).resolves.toBeNull();
        expect(macDesktopCardGrantedAt("lane-other", "chat-other")).toBeNull();
        expect(macDesktopCardGrantedAt("lane-background", "chat-other")).toBeNull();
      });

    });
  });

  it("prunes a retained grid and runtime pin when scope intent removes a pending machine", async () => {
    const bindingA: OpenProjectBinding = {
      kind: "remote",
      key: "remote:target-a:project-a",
      targetId: "target-a",
      runtimeName: "Machine A",
      projectId: "project-a",
      rootPath: "/repo-a",
      displayName: "Repo A",
    };
    const bindingB: OpenProjectBinding = {
      kind: "remote",
      key: "remote:target-b:project-b",
      targetId: "target-b",
      runtimeName: "Machine B",
      projectId: "project-b",
      rootPath: "/repo-b",
      displayName: "Repo B",
    };
    const sessionA = workMocks.makeTerminalSession("term-a", "lane-a", "codex");
    const sessionB = workMocks.makeTerminalSession("term-b", "lane-b", "codex");
    const machineA = {
      machineId: "target-a",
      machineName: "Machine A",
      targetId: "target-a",
      projectId: "project-a",
      binding: bindingA,
      lanes: [{ ...workMocks.baseWork.lanes[1] as LaneSummary, id: "lane-a" }],
      sessions: [sessionA],
      online: true,
    };
    const machineB = {
      machineId: "target-b",
      machineName: "Machine B",
      targetId: "target-b",
      projectId: "project-b",
      binding: bindingB,
      lanes: [{ ...workMocks.baseWork.lanes[1] as LaneSummary, id: "lane-b" }],
      sessions: [sessionB],
      online: true,
    };
    const gridSets = [{
      id: "grid-1",
      layoutId: "layout-grid-1",
      sessionIds: [sessionA.id, sessionB.id],
    }];
    const setGridSets = vi.fn();
    workMocks.crossMachineLaneIntendedMachineIds = ["target-a", "target-b"];
    workMocks.crossMachineLanesByMachineId = {
      "target-a": machineA,
      "target-b": machineB,
    };
    workMocks.currentWork = {
      ...workMocks.baseWork,
      gridSets,
      setGridSets,
      closingPtyIds: new Set<string>(),
    };
    mockBrowserEvents();

    const rendered = render(<TerminalsPage />);
    await waitFor(() => expect(setGridSets).toHaveBeenCalled());
    expect(workViewAreaProps.latest?.resolveSessionRuntimePin?.(sessionB)?.key).toBe(bindingB.key);

    workMocks.crossMachineLanesByMachineId = {};
    rendered.rerender(<TerminalsPage />);
    workMocks.crossMachineLanesByMachineId = { "target-a": machineA };
    rendered.rerender(<TerminalsPage />);
    expect(workViewAreaProps.latest?.resolveSessionRuntimePin?.(sessionB)?.key).toBe(bindingB.key);

    setGridSets.mockClear();
    workMocks.crossMachineLaneIntendedMachineIds = ["target-a"];
    rendered.rerender(<TerminalsPage />);

    expect(workViewAreaProps.latest?.resolveSessionRuntimePin?.(sessionB)).toBeNull();
    await waitFor(() => expect(setGridSets).toHaveBeenCalledTimes(1));
    const update = setGridSets.mock.calls[0]?.[0];
    expect(typeof update).toBe("function");
    expect(update(gridSets)).toEqual([]);
  });

  it("bulk deletes selected running chat sessions from the session list", async () => {
    bindTabCopy();
    const runningCodexChat = workMocks.makeTerminalSession("chat-running-codex", "lane-primary", "codex-chat");
    const runningClaudeChat = workMocks.makeTerminalSession("chat-running-claude", "lane-primary", "claude-chat", {
      ptyId: null,
    });
    const runningShell = workMocks.makeTerminalSession("shell-running", "lane-primary", "shell");
    const agentChatDelete = vi.fn().mockResolvedValue(undefined);
    const sessionDelete = vi.fn().mockResolvedValue(undefined);
    const confirmSpy = vi.mocked(confirmDialog).mockResolvedValue(true);

    Object.defineProperty(window, "ade", {
      configurable: true,
      value: {
        agentChat: { delete: agentChatDelete },
        builtInBrowser: { onEvent: vi.fn(() => vi.fn()) },
        lanes: { onLifecycleEvent: vi.fn(() => vi.fn()) },
        sessions: { delete: sessionDelete },
      },
    });
    workMocks.currentWork = {
      ...workMocks.baseWork,
      sessions: [runningCodexChat, runningClaudeChat, runningShell],
      visibleSessions: [runningCodexChat, runningClaudeChat, runningShell],
      runningFiltered: [runningCodexChat, runningClaudeChat, runningShell],
      runningSessions: [runningCodexChat, runningClaudeChat, runningShell],
      filtered: [runningCodexChat, runningClaudeChat, runningShell],
      sessionsGroupedByLane: new Map([["lane-primary", [runningCodexChat, runningClaudeChat, runningShell]]]),
      closingPtyIds: new Set<string>(),
    };

    render(<TerminalsPage />);

    fireEvent.click(await screen.findByRole("button", { name: "select chat-running-codex" }), { metaKey: true });
    fireEvent.click(await screen.findByRole("button", { name: "select chat-running-claude" }), { metaKey: true });
    fireEvent.click(await screen.findByRole("button", { name: "select shell-running" }), { metaKey: true });
    fireEvent.click(await screen.findByRole("button", { name: "bulk delete" }));

    await waitFor(() => {
      expect(agentChatDelete).toHaveBeenCalledTimes(2);
      expect(agentChatDelete).toHaveBeenCalledWith({ sessionId: "chat-running-codex" }, TAB_PIN);
      expect(agentChatDelete).toHaveBeenCalledWith({ sessionId: "chat-running-claude" }, TAB_PIN);
      expect(workMocks.currentWork.removeSessionFromList).toHaveBeenCalledWith("chat-running-codex");
      expect(workMocks.currentWork.removeSessionFromList).toHaveBeenCalledWith("chat-running-claude");
    });
    expect(sessionDelete).not.toHaveBeenCalled();
    expect(workMocks.currentWork.removeSessionFromList).not.toHaveBeenCalledWith("shell-running");
    expect(confirmSpy).toHaveBeenCalledWith(expect.objectContaining({ title: "Delete 2 selected sessions?" }));
    confirmSpy.mockResolvedValue(false);
  });

  it("stops and deletes a single running CLI session via the context menu", async () => {
    bindTabCopy();
    const runningCli = workMocks.makeTerminalSession("cli-single", "lane-primary", "codex");
    const sessionDelete = vi.fn().mockResolvedValue(undefined);
    const agentChatDelete = vi.fn().mockResolvedValue(undefined);
    const confirmSpy = vi.mocked(confirmDialog).mockClear().mockResolvedValue(true);

    Object.defineProperty(window, "ade", {
      configurable: true,
      value: {
        agentChat: { delete: agentChatDelete },
        builtInBrowser: { onEvent: vi.fn(() => vi.fn()) },
        lanes: { onLifecycleEvent: vi.fn(() => vi.fn()) },
        sessions: { delete: sessionDelete },
      },
    });
    workMocks.currentWork = {
      ...workMocks.baseWork,
      sessions: [runningCli],
      visibleSessions: [runningCli],
      runningFiltered: [runningCli],
      runningSessions: [runningCli],
      filtered: [runningCli],
      sessionsGroupedByLane: new Map([["lane-primary", [runningCli]]]),
      closingPtyIds: new Set<string>(),
    };

    render(<TerminalsPage />);

    // Open the context menu for the session, then trigger stop-and-delete.
    fireEvent.click(await screen.findByRole("button", { name: "context menu cli-single" }));
    fireEvent.click(await screen.findByRole("button", { name: "context stop and delete cli-single" }));

    // The styled confirmation dialog must gate the destructive single-session action.
    expect(confirmSpy).toHaveBeenCalledWith(expect.objectContaining({
      title: "Stop and delete session",
      confirmLabel: "Stop & delete",
      destructive: true,
    }));

    await waitFor(() => {
      // An agent CLI is deleted through the chat delete, which stops it and
      // keeps it in Recently deleted; the raw terminal delete would lose it.
      expect(agentChatDelete).toHaveBeenCalledWith({ sessionId: "cli-single" }, TAB_PIN);
      expect(workMocks.currentWork.removeSessionFromList).toHaveBeenCalledWith("cli-single");
      expect(workMocks.currentWork.closeTab).toHaveBeenCalledWith("cli-single");
    });
    expect(sessionDelete).not.toHaveBeenCalled();
  });

  it("keeps a foreign runtime pin after the context menu closes, and falls back on an older machine", async () => {
    const runningCli = workMocks.makeTerminalSession("cli-studio", "lane-primary", "codex");
    const sessionDelete = vi.fn().mockResolvedValue(undefined);
    // An older ADE on that machine has no chat delete for a CLI.
    const agentChatDelete = vi.fn().mockRejectedValue(new Error("Session 'cli-studio' is not an agent chat session."));
    vi.mocked(confirmDialog).mockResolvedValue(true);
    const binding: OpenProjectBinding = {
      kind: "remote",
      key: "remote:studio:ade",
      targetId: "studio",
      projectId: "ade",
      rootPath: "/Users/studio/ADE",
      displayName: "ADE",
      runtimeName: "Studio",
      hostname: "studio.local",
    };
    Object.defineProperty(window, "ade", {
      configurable: true,
      value: {
        agentChat: { delete: agentChatDelete },
        builtInBrowser: { onEvent: vi.fn(() => vi.fn()) },
        lanes: { onLifecycleEvent: vi.fn(() => vi.fn()) },
        sessions: { delete: sessionDelete },
      },
    });
    workMocks.currentWork = {
      ...workMocks.baseWork,
      sessions: [runningCli],
      visibleSessions: [runningCli],
      runningFiltered: [runningCli],
      runningSessions: [runningCli],
      filtered: [runningCli],
      sessionsGroupedByLane: new Map([["lane-primary", [runningCli]]]),
      closingPtyIds: new Set<string>(),
    };

    render(<TerminalsPage />);
    act(() => {
      sessionListPaneProps.latest?.onContextMenu(
        runningCli,
        { clientX: 10, clientY: 20 } as React.MouseEvent,
        binding,
        "Studio",
      );
    });
    fireEvent.click(await screen.findByRole("button", {
      name: "context stop and delete cli-studio",
    }));

    await waitFor(() => {
      expect(agentChatDelete).toHaveBeenCalledWith({ sessionId: "cli-studio" }, binding);
      expect(sessionDelete).toHaveBeenCalledWith(
        { sessionId: "cli-studio" },
        binding,
      );
    });
  });

  it("clears a foreign optimistic chat after its pinned delete succeeds", async () => {
    const foreignChat = workMocks.makeTerminalSession(
      "chat-studio",
      "lane-primary",
      "codex-chat",
      { ptyId: null },
    );
    const binding: OpenProjectBinding = {
      kind: "remote",
      key: "remote:studio:ade",
      targetId: "studio",
      projectId: "ade",
      rootPath: "/Users/studio/ADE",
      displayName: "ADE",
      runtimeName: "Studio",
      hostname: "studio.local",
    };
    const agentChatDelete = vi.fn().mockResolvedValue(undefined);
    vi.mocked(confirmDialog).mockResolvedValue(true);
    Object.defineProperty(window, "ade", {
      configurable: true,
      value: {
        agentChat: { delete: agentChatDelete },
        builtInBrowser: { onEvent: vi.fn(() => vi.fn()) },
        lanes: { onLifecycleEvent: vi.fn(() => vi.fn()) },
      },
    });
    workMocks.currentWork = {
      ...workMocks.baseWork,
      sessions: [foreignChat],
      visibleSessions: [foreignChat],
      runningFiltered: [foreignChat],
      runningSessions: [foreignChat],
      filtered: [foreignChat],
      sessionsGroupedByLane: new Map([["lane-primary", [foreignChat]]]),
      closingPtyIds: new Set<string>(),
    };

    render(<TerminalsPage />);
    act(() => {
      sessionListPaneProps.latest?.onContextMenu(
        foreignChat,
        { clientX: 10, clientY: 20 } as React.MouseEvent,
        binding,
        "Studio",
      );
    });
    fireEvent.click(await screen.findByRole("button", {
      name: "context delete chat chat-studio",
    }));

    await waitFor(() => {
      expect(agentChatDelete).toHaveBeenCalledWith({ sessionId: "chat-studio" }, binding);
      expect(crossMachineMocks.cancelOptimistic).toHaveBeenCalledWith(binding, "chat-studio");
      expect(workMocks.currentWork.removeSessionFromList).toHaveBeenCalledWith("chat-studio");
    });
  });

  it("does not delete when the stop-and-delete confirmation is dismissed", async () => {
    const runningCli = workMocks.makeTerminalSession("cli-cancel", "lane-primary", "codex");
    const sessionDelete = vi.fn().mockResolvedValue(undefined);
    let resolveConfirm: (accepted: boolean) => void = () => {};
    const confirmation = new Promise<boolean>((resolve) => {
      resolveConfirm = resolve;
    });
    const confirmSpy = vi.mocked(confirmDialog).mockClear().mockReturnValueOnce(confirmation);

    Object.defineProperty(window, "ade", {
      configurable: true,
      value: {
        agentChat: { delete: vi.fn() },
        builtInBrowser: { onEvent: vi.fn(() => vi.fn()) },
        lanes: { onLifecycleEvent: vi.fn(() => vi.fn()) },
        sessions: { delete: sessionDelete },
      },
    });
    workMocks.currentWork = {
      ...workMocks.baseWork,
      sessions: [runningCli],
      visibleSessions: [runningCli],
      runningFiltered: [runningCli],
      runningSessions: [runningCli],
      filtered: [runningCli],
      sessionsGroupedByLane: new Map([["lane-primary", [runningCli]]]),
      closingPtyIds: new Set<string>(),
    };

    render(<TerminalsPage />);

    fireEvent.click(await screen.findByRole("button", { name: "context menu cli-cancel" }));
    fireEvent.click(await screen.findByRole("button", { name: "context stop and delete cli-cancel" }));

    // Declined (the mock resolves false): nothing is stopped or deleted.
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Stop and delete session" }),
    ));
    await act(async () => {
      resolveConfirm(false);
      await expect(confirmation).resolves.toBe(false);
    });
    expect(sessionDelete).not.toHaveBeenCalled();
    expect(workMocks.currentWork.removeSessionFromList).not.toHaveBeenCalled();
  });

  it("stops and deletes a mixed selection of running CLI and chat sessions", async () => {
    bindTabCopy();
    const runningCli = workMocks.makeTerminalSession("cli-running", "lane-primary", "codex");
    const runningChat = workMocks.makeTerminalSession("chat-running", "lane-primary", "codex-chat", {
      ptyId: null,
    });
    const agentChatDelete = vi.fn().mockResolvedValue(undefined);
    const sessionDelete = vi.fn().mockResolvedValue(undefined);
    const confirmSpy = vi.mocked(confirmDialog).mockClear().mockResolvedValue(true);

    Object.defineProperty(window, "ade", {
      configurable: true,
      value: {
        agentChat: { delete: agentChatDelete },
        builtInBrowser: { onEvent: vi.fn(() => vi.fn()) },
        lanes: { onLifecycleEvent: vi.fn(() => vi.fn()) },
        sessions: { delete: sessionDelete },
      },
    });
    workMocks.currentWork = {
      ...workMocks.baseWork,
      sessions: [runningCli, runningChat],
      visibleSessions: [runningCli, runningChat],
      runningFiltered: [runningCli, runningChat],
      runningSessions: [runningCli, runningChat],
      filtered: [runningCli, runningChat],
      sessionsGroupedByLane: new Map([["lane-primary", [runningCli, runningChat]]]),
      closingPtyIds: new Set<string>(),
    };

    render(<TerminalsPage />);

    fireEvent.click(await screen.findByRole("button", { name: "select cli-running" }), { metaKey: true });
    fireEvent.click(await screen.findByRole("button", { name: "select chat-running" }), { metaKey: true });
    fireEvent.click(await screen.findByRole("button", { name: "bulk stop and delete" }));

    // The styled confirmation dialog gates the destructive action.
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledWith(expect.objectContaining({
      title: "Stop and delete sessions",
      confirmLabel: "Stop & delete",
    })));

    await waitFor(() => {
      // The running CLI session is stopped+deleted via the session-delete service,
      // and the chat is removed via the chat delete flow — both in one action.
      expect(agentChatDelete).toHaveBeenCalledWith({ sessionId: "cli-running" }, TAB_PIN);
      expect(agentChatDelete).toHaveBeenCalledWith({ sessionId: "chat-running" }, TAB_PIN);
      expect(workMocks.currentWork.removeSessionFromList).toHaveBeenCalledWith("cli-running");
      expect(workMocks.currentWork.removeSessionFromList).toHaveBeenCalledWith("chat-running");
    });
  });

  const studioBindingForDelete = STUDIO_BINDING;

  const mountForeignMachine = (sessions: TerminalSessionSummary[]) => {
    workMocks.openRemoteProjectTabs = [studioBindingForDelete];
    workMocks.crossMachineLanesByMachineId = {
      "target-studio": {
        machineId: "target-studio",
        machineName: "Mac Studio",
        targetId: "target-studio",
        projectId: "project-a",
        binding: studioBindingForDelete,
        lanes: [{ ...workMocks.baseWork.lanes[1] as LaneSummary, id: "lane-foreign" }],
        sessions,
        online: true,
      },
    };
  };

  it("routes a delete to the machine that owns the session, not the bound one", async () => {
    // The row carries no binding — exactly what the info popover passes, and what
    // a stale row sitting in the active roster looks like. Ownership still has to
    // come from the session→machine router, or the call lands on the bound
    // machine and comes back "Session '…' was not found."
    const foreignChat = workMocks.makeTerminalSession("chat-foreign-delete", "lane-foreign", "codex-chat", {
      ptyId: null,
    });
    const agentChatDelete = vi.fn().mockResolvedValue(undefined);
    const confirmSpy = vi.mocked(confirmDialog).mockResolvedValue(true);
    mountForeignMachine([foreignChat]);
    Object.defineProperty(window, "ade", {
      configurable: true,
      value: {
        agentChat: { delete: agentChatDelete },
        builtInBrowser: { onEvent: vi.fn(() => vi.fn()) },
        lanes: { onLifecycleEvent: vi.fn(() => vi.fn()) },
        sessions: { delete: vi.fn() },
      },
    });

    render(<TerminalsPage />);
    await screen.findByTestId("session-list-pane");

    const event = { shiftKey: false, metaKey: false, ctrlKey: false } as React.MouseEvent;
    act(() => {
      sessionListPaneProps.latest?.onContextMenu(foreignChat, event);
    });
    fireEvent.click(await screen.findByRole("button", { name: "context delete chat chat-foreign-delete" }));

    await waitFor(() => {
      expect(agentChatDelete).toHaveBeenCalledWith(
        { sessionId: "chat-foreign-delete" },
        expect.objectContaining({ key: studioBindingForDelete.key }),
      );
    });
    confirmSpy.mockResolvedValue(false);
  });

  it("mass-deletes selected rows that live on another machine", async () => {
    // Bulk selection used to be resolved against the active binding's roster
    // alone, so a selection of foreign rows produced an empty deletable set and
    // the header's Delete button did nothing at all.
    const foreignShell = workMocks.makeTerminalSession("shell-foreign-bulk", "lane-foreign", "shell", {
      status: "completed",
      runtimeState: "exited",
    });
    const sessionDelete = vi.fn().mockResolvedValue(undefined);
    const confirmSpy = vi.mocked(confirmDialog).mockResolvedValue(true);
    mountForeignMachine([foreignShell]);
    Object.defineProperty(window, "ade", {
      configurable: true,
      value: {
        agentChat: { delete: vi.fn() },
        builtInBrowser: { onEvent: vi.fn(() => vi.fn()) },
        lanes: { onLifecycleEvent: vi.fn(() => vi.fn()) },
        sessions: { delete: sessionDelete },
      },
    });

    render(<TerminalsPage />);
    await screen.findByTestId("session-list-pane");

    const event = { shiftKey: false, metaKey: true, ctrlKey: false } as React.MouseEvent;
    act(() => {
      sessionListPaneProps.latest?.onSelectForeignRuntimeSession?.(
        foreignShell,
        studioBindingForDelete,
        event,
        [foreignShell.id],
      );
    });
    fireEvent.click(await screen.findByRole("button", { name: "bulk delete" }));

    await waitFor(() => {
      expect(sessionDelete).toHaveBeenCalledWith(
        { sessionId: "shell-foreign-bulk" },
        expect.objectContaining({ key: studioBindingForDelete.key }),
      );
      expect(workMocks.currentWork.removeSessionFromList).toHaveBeenCalledWith("shell-foreign-bulk");
    });
    confirmSpy.mockResolvedValue(false);
  });

  it("finishes a bulk delete past a row that fails, and never shows the IPC channel", async () => {
    bindTabCopy();
    const failing = workMocks.makeTerminalSession("chat-stale", "lane-primary", "codex-chat", { ptyId: null });
    const healthy = workMocks.makeTerminalSession("chat-live", "lane-primary", "codex-chat", { ptyId: null });
    const agentChatDelete = vi.fn(async ({ sessionId }: { sessionId: string }) => {
      if (sessionId === "chat-stale") {
        throw new Error(
          "Error invoking remote method 'ade.localRuntime.callAction': Error: Session 'chat-stale' was not found.",
        );
      }
    });
    const confirmSpy = vi.mocked(confirmDialog).mockResolvedValue(true);
    Object.defineProperty(window, "ade", {
      configurable: true,
      value: {
        agentChat: { delete: agentChatDelete },
        builtInBrowser: { onEvent: vi.fn(() => vi.fn()) },
        lanes: { onLifecycleEvent: vi.fn(() => vi.fn()) },
        sessions: { delete: vi.fn() },
      },
    });
    workMocks.currentWork = {
      ...workMocks.baseWork,
      sessions: [failing, healthy],
      visibleSessions: [failing, healthy],
      runningFiltered: [failing, healthy],
      runningSessions: [failing, healthy],
      filtered: [failing, healthy],
      sessionsGroupedByLane: new Map([["lane-primary", [failing, healthy]]]),
      closingPtyIds: new Set<string>(),
    };

    render(<TerminalsPage />);

    fireEvent.click(await screen.findByRole("button", { name: "select chat-stale" }), { metaKey: true });
    fireEvent.click(await screen.findByRole("button", { name: "select chat-live" }), { metaKey: true });
    fireEvent.click(await screen.findByRole("button", { name: "bulk delete" }));

    await waitFor(() => {
      // One bad row must not abort the batch.
      expect(agentChatDelete).toHaveBeenCalledTimes(2);
      expect(workMocks.currentWork.removeSessionFromList).toHaveBeenCalledWith("chat-live");
    });
    expect(workMocks.currentWork.removeSessionFromList).not.toHaveBeenCalledWith("chat-stale");
    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toContain("1 of 2 deleted");
    expect(banner.textContent).not.toContain("Error invoking remote method");
    expect(banner.textContent).toContain("Refresh the list");
    confirmSpy.mockResolvedValue(false);
  });

});
