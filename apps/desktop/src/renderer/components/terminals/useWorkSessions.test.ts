/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { WorkChatSessionCreatedDetail } from "../../lib/chatSessionEvents";
import { createDefaultWorkProjectViewState } from "../../state/appStore";

// ---------------------------------------------------------------------------
// Spies used across all tests
// ---------------------------------------------------------------------------
const focusSessionSpy = vi.fn();
const selectLaneSpy = vi.fn();
const setWorkViewStateSpy = vi.fn();
const refreshLanesSpy = vi.fn();
const navigateSpy = vi.fn();
let fakeAppStoreState: Record<string, unknown>;
const routerLocation = {
  pathname: "/work",
  search: "",
  hash: "",
};

const FAKE_TAB_BINDING = {
  kind: "local" as const,
  key: "local:/fake/project",
  rootPath: "/fake/project",
  displayName: "project",
};

function resetFakeAppStoreState() {
  fakeAppStoreState = {
    project: { rootPath: "/fake/project" },
    // Work sits under an open project; its calls go to that copy.
    projectBinding: FAKE_TAB_BINDING,
    lanes: [{ id: "lane-1", name: "Lane 1" }],
    focusSession: focusSessionSpy,
    focusedSessionId: null,
    selectLane: selectLaneSpy,
    refreshLanes: refreshLanesSpy.mockResolvedValue(undefined),
    workViewByProject: {},
    setWorkViewState: setWorkViewStateSpy,
    sessionsCacheByProject: {},
    crossMachineLanesByMachineId: {},
    crossMachineLaneIntendedMachineIds: null,
  };
  routerLocation.pathname = "/work";
  routerLocation.search = "";
  routerLocation.hash = "";
}

// ---------------------------------------------------------------------------
// Module-level mocks (hoisted by vitest)
// ---------------------------------------------------------------------------

const { listSessionsCachedMock, useSearchParamsMock, workChatSessionCreatedListeners } = vi.hoisted(() => ({
  listSessionsCachedMock: vi.fn().mockResolvedValue([]),
  useSearchParamsMock: vi.fn(() => [new URLSearchParams(), vi.fn()]),
  workChatSessionCreatedListeners: new Set<(detail: WorkChatSessionCreatedDetail) => void>(),
}));

vi.mock("../../lib/sessionListCache", () => ({
  listSessionsCached: (...args: unknown[]) => listSessionsCachedMock(...args),
  invalidateSessionListCache: vi.fn(),
}));

vi.mock("../../lib/chatSessionEvents", () => ({
  shouldRefreshSessionListForChatEvent: vi.fn(() => false),
  subscribeWorkChatSessionCreated: vi.fn((listener: (detail: WorkChatSessionCreatedDetail) => void) => {
    workChatSessionCreatedListeners.add(listener);
    return () => workChatSessionCreatedListeners.delete(listener);
  }),
}));

vi.mock("../../lib/terminalAttention", async () => {
  const actual = await vi.importActual<typeof ModTerminalAttention>("../../lib/terminalAttention");
  return actual;
});

vi.mock("../../lib/sessions", () => ({
  buildOptimisticChatSessionSummary: vi.fn((args: { session: { id: string; laneId: string }; laneName?: string | null }) => ({
    id: args.session.id,
    laneId: args.session.laneId,
    laneName: args.laneName ?? args.session.laneId,
    ptyId: null,
    tracked: true,
    pinned: false,
    goal: null,
    toolType: "claude-chat",
    title: "Claude chat",
    status: "running",
    startedAt: "2026-04-01T12:00:00.000Z",
    endedAt: null,
    exitCode: null,
    transcriptPath: "",
    headShaStart: null,
    headShaEnd: null,
    lastOutputPreview: null,
    summary: null,
    runtimeState: "idle",
    resumeCommand: null,
  })),
  isChatToolType: vi.fn(() => false),
  chatToolTypeForProvider: vi.fn(() => "claude-chat"),
}));

vi.mock("../../state/crossMachineLanes", async (importOriginal) => {
  const actual = await importOriginal<typeof ModCrossMachineLanes>();
  return {
    ...actual,
    seedCrossMachineOptimisticSession: vi.fn(),
  };
});

vi.mock("react-router-dom", () => ({
  useNavigate: vi.fn(() => navigateSpy),
  useLocation: vi.fn(() => routerLocation),
  useSearchParams: useSearchParamsMock,
}));

vi.mock("../../state/appStore", async (importOriginal) => {
  const actual = await importOriginal<typeof ModAppStore>();
  const useAppStore = vi.fn((selector: (state: Record<string, unknown>) => unknown) => {
    return selector(fakeAppStoreState);
  }) as unknown as {
    (selector: (state: Record<string, unknown>) => unknown): unknown;
    getState: () => Record<string, unknown>;
    setState: (
      partial:
        | Record<string, unknown>
        | ((prev: Record<string, unknown>) => Record<string, unknown>),
    ) => void;
  };
  useAppStore.getState = () => fakeAppStoreState;
  useAppStore.setState = (partial) => {
    const next = typeof partial === "function" ? partial(fakeAppStoreState) : partial;
    Object.assign(fakeAppStoreState, next);
  };
  const appStoreApi = {
    getState: useAppStore.getState,
    setState: useAppStore.setState,
    subscribe: vi.fn(() => () => {}),
  };
  const useAppStoreApi = () => appStoreApi;
  const selectActiveProjectRoot = (state: Record<string, unknown>) => {
    const binding = state.projectBinding as { kind?: string; rootPath?: string | null } | null | undefined;
    if (binding?.kind === "remote") return binding.rootPath?.trim() || null;
    const project = state.project as { rootPath?: string | null } | null | undefined;
    return project?.rootPath?.trim() || null;
  };
  const selectActiveProjectStateKey = (state: Record<string, unknown>) => {
    const binding = state.projectBinding as { kind?: string; key?: string | null } | null | undefined;
    if (binding?.kind === "remote") return binding.key?.trim() || null;
    return selectActiveProjectRoot(state);
  };
  return {
    createDefaultWorkProjectViewState: actual.createDefaultWorkProjectViewState,
    selectActiveProjectRoot,
    selectActiveProjectStateKey,
    useAppStore,
    useAppStoreApi,
    useRootAppStore: useAppStore,
    // One fake store stands for the surface and the root.
    rootAppStoreApi: appStoreApi,
  };
});

// ---------------------------------------------------------------------------
// Import the hook under test (after mocks are declared)
// ---------------------------------------------------------------------------
import { useWorkSessions } from "./useWorkSessions";
import { resetProjectOriginMemory } from "../lanes/laneMachines";
import { resetCrossMachineLaneSyncForTest } from "../../state/crossMachineLanes";
import type * as ModTerminalAttention from "../../lib/terminalAttention";
import type * as ModCrossMachineLanes from "../../state/crossMachineLanes";
import type * as ModAppStore from "../../state/appStore";

// ---------------------------------------------------------------------------
// window.ade stubs
// ---------------------------------------------------------------------------

function installWindowAde() {
  (window as any).ade = {
    sessions: {
      onChanged: vi.fn(() => () => {}),
    },
    pty: {
      create: vi.fn().mockResolvedValue({ sessionId: "new-pty-session", ptyId: "pty-1" }),
      onExit: vi.fn(() => () => {}),
      dispose: vi.fn().mockResolvedValue(undefined),
    },
    agentChat: {
      onEvent: vi.fn(() => () => {}),
      resume: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn().mockResolvedValue(undefined),
    },
  };
}

function makeSession(id: string, laneId: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    laneId,
    laneName: laneId,
    ptyId: null,
    tracked: true,
    pinned: false,
    goal: null,
    toolType: "claude-chat" as const,
    title: id,
    status: "running" as const,
    startedAt: "2026-04-01T12:00:00.000Z",
    endedAt: null,
    exitCode: null,
    transcriptPath: "",
    headShaStart: null,
    headShaEnd: null,
    lastOutputPreview: null,
    summary: null,
    runtimeState: "running" as const,
    resumeCommand: null,
    ...overrides,
  };
}

function setDocumentVisibility(value: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value,
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("useWorkSessions — refresh-before-focus ordering", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFakeAppStoreState();
    resetProjectOriginMemory();
    resetCrossMachineLaneSyncForTest();
    installWindowAde();
    listSessionsCachedMock.mockResolvedValue([]);
    useSearchParamsMock.mockReturnValue([new URLSearchParams(), vi.fn()]);
    setDocumentVisibility("visible");
  });

  afterEach(() => {
    cleanup();
    setDocumentVisibility("visible");
    delete (window as any).ade;
  });

  // -----------------------------------------------------------------------
  // launchPtySession: focus/open immediately; refresh reconciles in background.
  // -----------------------------------------------------------------------

  it("routes provider launch intent for the runtime host to materialize", async () => {
    const { result } = renderHook(() => useWorkSessions());

    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    await act(async () => {
      await result.current.launchPtySession({
        laneId: "lane-1",
        profile: "droid",
        runtimeCliLaunch: {
          provider: "droid",
          permissionMode: "full-auto",
          initialPrompt: "Inspect the remote lane.",
          model: "droid/model-a",
        },
      });
    });

    expect((window as any).ade.pty.create).toHaveBeenCalledWith(expect.objectContaining({
      laneId: "lane-1",
      toolType: "droid",
      runtimeCliLaunch: expect.objectContaining({
        provider: "droid",
        initialPrompt: "Inspect the remote lane.",
      }),
    }), FAKE_TAB_BINDING);
    const createArgs = (window as any).ade.pty.create.mock.calls.at(-1)?.[0];
    expect(createArgs).not.toHaveProperty("command");
    expect(createArgs).not.toHaveProperty("startupCommand");
    expect(createArgs).not.toHaveProperty("env");
  });

  it("keeps a stopped runtime closed when a stale refresh returns the old running row", async () => {
    const staleRunningSession = makeSession("session-stop", "lane-1", {
      ptyId: "pty-stop",
      toolType: "codex",
      runtimeState: "running",
    });
    listSessionsCachedMock.mockResolvedValue([staleRunningSession]);

    const { result } = renderHook(() => useWorkSessions());

    await waitFor(() => {
      expect(result.current.sessions[0]?.id).toBe("session-stop");
    });

    listSessionsCachedMock.mockClear();
    listSessionsCachedMock.mockResolvedValue([staleRunningSession]);

    await act(async () => {
      await result.current.stopRuntime("pty-stop", "session-stop");
    });

    await waitFor(() => {
      expect(listSessionsCachedMock).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 500, includeArchived: false, excludeSettledSubagents: true }),
      { force: true },
      FAKE_TAB_BINDING,
    );
    });
    expect((window as any).ade.pty.dispose).toHaveBeenCalledWith({
      ptyId: "pty-stop",
      sessionId: "session-stop",
    }, FAKE_TAB_BINDING);
    expect(result.current.sessions[0]).toMatchObject({
      id: "session-stop",
      ptyId: null,
      status: "disposed",
      runtimeState: "killed",
      exitCode: null,
    });
  });

  it("restores a runtime row when dispose reports that a peer still owns it", async () => {
    const peerOwnedSession = makeSession("session-peer", "lane-1", {
      ptyId: "pty-peer",
      toolType: "codex",
      runtimeState: "running",
    });
    listSessionsCachedMock.mockResolvedValue([peerOwnedSession]);
    (window as any).ade.pty.dispose.mockResolvedValueOnce({
      disposed: false,
      reason: "owned-by-peer",
    });

    const { result } = renderHook(() => useWorkSessions());

    await waitFor(() => {
      expect(result.current.sessions[0]?.id).toBe("session-peer");
    });

    listSessionsCachedMock.mockClear();
    listSessionsCachedMock.mockRejectedValueOnce(new Error("refresh failed"));

    await act(async () => {
      await result.current.stopRuntime("pty-peer", "session-peer");
    });

    await waitFor(() => {
      expect(result.current.sessions[0]).toMatchObject({
        id: "session-peer",
        ptyId: "pty-peer",
        status: "running",
        runtimeState: "running",
      });
    });
    expect(listSessionsCachedMock).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 500, includeArchived: false, excludeSettledSubagents: true }),
      { force: true },
      FAKE_TAB_BINDING,
    );
  });

  it("keeps a runtime row stopped when dispose reports the pty is already gone", async () => {
    const missingPtySession = makeSession("session-missing", "lane-1", {
      ptyId: "pty-missing",
      toolType: "codex",
      runtimeState: "running",
    });
    listSessionsCachedMock.mockResolvedValue([missingPtySession]);
    (window as any).ade.pty.dispose.mockResolvedValueOnce({
      disposed: false,
      reason: "missing",
    });

    const { result } = renderHook(() => useWorkSessions());

    await waitFor(() => {
      expect(result.current.sessions[0]?.id).toBe("session-missing");
    });

    listSessionsCachedMock.mockClear();
    listSessionsCachedMock.mockRejectedValueOnce(new Error("refresh failed"));

    await act(async () => {
      await result.current.stopRuntime("pty-missing", "session-missing");
    });

    await waitFor(() => {
      expect(result.current.sessions[0]).toMatchObject({
        id: "session-missing",
        ptyId: null,
        status: "disposed",
        runtimeState: "killed",
        exitCode: null,
      });
    });
    expect(listSessionsCachedMock).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 500, includeArchived: false, excludeSettledSubagents: true }),
      { force: true },
      FAKE_TAB_BINDING,
    );
  });

  it("restores a runtime row when dispose reports a session mismatch", async () => {
    const stalePtySession = makeSession("session-mismatch", "lane-1", {
      ptyId: "pty-stale",
      toolType: "codex",
      runtimeState: "running",
    });
    listSessionsCachedMock.mockResolvedValue([stalePtySession]);
    (window as any).ade.pty.dispose.mockResolvedValueOnce({
      disposed: false,
      reason: "session-mismatch",
    });

    const { result } = renderHook(() => useWorkSessions());

    await waitFor(() => {
      expect(result.current.sessions[0]?.id).toBe("session-mismatch");
    });

    listSessionsCachedMock.mockClear();
    listSessionsCachedMock.mockRejectedValueOnce(new Error("refresh failed"));

    await act(async () => {
      await result.current.stopRuntime("pty-stale", "session-mismatch");
    });

    await waitFor(() => {
      expect(result.current.sessions[0]).toMatchObject({
        id: "session-mismatch",
        ptyId: "pty-stale",
        status: "running",
        runtimeState: "running",
      });
    });
    expect(listSessionsCachedMock).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 500, includeArchived: false, excludeSettledSubagents: true }),
      { force: true },
      FAKE_TAB_BINDING,
    );
  });

  it("retains a slow machine's sessions and runtime pin through repeated A-only refill applies", async () => {
    const foreignA = makeSession("foreign-a", "lane-a");
    const foreignB = makeSession("foreign-b", "lane-b");
    const bindingA = {
      kind: "remote",
      key: "remote:target-a:project-a",
      targetId: "target-a",
      runtimeName: "Machine A",
      projectId: "project-a",
      rootPath: "/repo-a",
      displayName: "Repo A",
    } as const;
    const bindingB = {
      kind: "remote",
      key: "remote:target-b:project-b",
      targetId: "target-b",
      runtimeName: "Machine B",
      projectId: "project-b",
      rootPath: "/repo-b",
      displayName: "Repo B",
    } as const;
    const workState = {
      openItemIds: [foreignA.id, foreignB.id],
      activeItemId: foreignB.id,
      selectedItemId: foreignB.id,
      gridSets: [{ id: "grid-1", layoutId: "layout-grid-1", sessionIds: [foreignA.id, foreignB.id] }],
      activeGridSetId: null,
      draftKind: "chat" as const,
      draftLaneId: null,
      laneFilter: "all",
      search: "",
      sessionListOrganization: "by-lane" as const,
      workCollapsedLaneIds: [],
      workCollapsedSectionIds: [],
      workCollapsedTabGroupIds: [],
      workSidebarOpen: false,
      // From the real default rather than by hand: the by-hand copies drifted
      // when `workSidebarTab` was renamed and kept a key the type no longer has.
      workSidebarTool: createDefaultWorkProjectViewState().workSidebarTool,
      workSidebarWidthPct: 36,
      laneSessionOrder: {},
      pinnedSessionIds: [],
    };
    fakeAppStoreState = {
      ...fakeAppStoreState,
      workViewByProject: { "/fake/project": workState },
      crossMachineLaneIntendedMachineIds: ["target-a", "target-b"],
      crossMachineLanesByMachineId: {
        "target-a": {
          machineId: "target-a",
          machineName: "Machine A",
          binding: bindingA,
          lanes: [{ id: "lane-a" }],
          sessions: [foreignA],
          prs: [],
        },
        "target-b": {
          machineId: "target-b",
          machineName: "Machine B",
          binding: bindingB,
          lanes: [{ id: "lane-b" }],
          sessions: [foreignB],
          prs: [],
        },
      },
    };

    const { result, rerender } = renderHook(() => useWorkSessions());
    await waitFor(() => expect(result.current.sessionsById.get(foreignB.id)).toBe(foreignB));

    // applyCrossMachineLaneScope clears the replacement map before reads settle.
    fakeAppStoreState = {
      ...fakeAppStoreState,
      crossMachineLanesByMachineId: {},
    };
    rerender();

    expect(result.current.sessionsById.get(foreignA.id)).toBe(foreignA);
    expect(result.current.sessionsById.get(foreignB.id)).toBe(foreignB);

    // Machine A resolves first. Its slice is authoritative for A only; B remains
    // visible and its grid membership stays valid while B's read is still pending.
    fakeAppStoreState = {
      ...fakeAppStoreState,
      crossMachineLanesByMachineId: {
        "target-a": {
          machineId: "target-a",
          machineName: "Machine A",
          binding: bindingA,
          lanes: [{ id: "lane-a" }],
          sessions: [{ ...foreignA, lastOutputPreview: "fresh-a" }],
          prs: [],
        },
      },
    };
    rerender();

    expect(result.current.sessionsById.get(foreignA.id)?.lastOutputPreview).toBe("fresh-a");
    expect(result.current.sessionsById.get(foreignB.id)).toBe(foreignB);
    expect(result.current.resolveSessionRuntimePin(foreignB)?.key).toBe(bindingB.key);
    expect(result.current.visibleSessions).toContainEqual(foreignB);
    expect(result.current.gridSets[0]?.sessionIds).toEqual([foreignA.id, foreignB.id]);

    // Another A-only apply is a new slice result, not completion of the whole
    // scope. B remains retained because membership still says it is intended.
    fakeAppStoreState = {
      ...fakeAppStoreState,
      crossMachineLanesByMachineId: {
        "target-a": {
          machineId: "target-a",
          machineName: "Machine A",
          binding: bindingA,
          lanes: [{ id: "lane-a" }],
          sessions: [{ ...foreignA, lastOutputPreview: "fresher-a" }],
          prs: [],
        },
      },
    };
    rerender();

    expect(result.current.sessionsById.get(foreignA.id)?.lastOutputPreview).toBe("fresher-a");
    expect(result.current.sessionsById.get(foreignB.id)).toBe(foreignB);
    expect(result.current.resolveSessionRuntimePin(foreignB)?.key).toBe(bindingB.key);
  });

  it("prunes retained sessions, tabs, and pins when a machine is removed mid-refill", async () => {
    const foreignA = makeSession("scope-a", "lane-a");
    const foreignB = makeSession("scope-b", "lane-b");
    const bindingA = {
      kind: "remote",
      key: "remote:target-a:project-a",
      targetId: "target-a",
      runtimeName: "Machine A",
      projectId: "project-a",
      rootPath: "/repo-a",
      displayName: "Repo A",
    } as const;
    const bindingB = {
      kind: "remote",
      key: "remote:target-b:project-b",
      targetId: "target-b",
      runtimeName: "Machine B",
      projectId: "project-b",
      rootPath: "/repo-b",
      displayName: "Repo B",
    } as const;
    const workState = {
      ...createDefaultWorkProjectViewState(),
      openItemIds: [foreignA.id, foreignB.id],
      activeItemId: foreignB.id,
      selectedItemId: foreignB.id,
      gridSets: [{
        id: "grid-1",
        layoutId: "layout-grid-1",
        sessionIds: [foreignA.id, foreignB.id],
      }],
    };
    fakeAppStoreState = {
      ...fakeAppStoreState,
      workViewByProject: { "/fake/project": workState },
      crossMachineLaneIntendedMachineIds: ["target-a", "target-b"],
      crossMachineLanesByMachineId: {
        "target-a": {
          machineId: "target-a",
          machineName: "Machine A",
          binding: bindingA,
          lanes: [{ id: "lane-a" }],
          sessions: [foreignA],
          prs: [],
        },
        "target-b": {
          machineId: "target-b",
          machineName: "Machine B",
          binding: bindingB,
          lanes: [{ id: "lane-b" }],
          sessions: [foreignB],
          prs: [],
        },
      },
    };

    const { result, rerender } = renderHook(() => useWorkSessions());
    await waitFor(() => expect(result.current.sessionsById.has(foreignB.id)).toBe(true));
    expect(result.current.resolveSessionRuntimePin(foreignB)?.key).toBe(bindingB.key);

    // The wholesale clear starts the refill; both machines are still intended.
    fakeAppStoreState = {
      ...fakeAppStoreState,
      crossMachineLanesByMachineId: {},
    };
    rerender();
    expect(result.current.sessionsById.has(foreignB.id)).toBe(true);
    expect(result.current.resolveSessionRuntimePin(foreignB)?.key).toBe(bindingB.key);

    setWorkViewStateSpy.mockClear();
    // B is deliberately forgotten before its slice arrives. Scope intent is
    // authoritative even though the arriving record only contains A.
    fakeAppStoreState = {
      ...fakeAppStoreState,
      crossMachineLaneIntendedMachineIds: ["target-a"],
      crossMachineLanesByMachineId: {
        "target-a": {
          machineId: "target-a",
          machineName: "Machine A",
          binding: bindingA,
          lanes: [{ id: "lane-a" }],
          sessions: [foreignA],
          prs: [],
        },
      },
    };
    rerender();

    expect(result.current.sessionsById.has(foreignA.id)).toBe(true);
    expect(result.current.sessionsById.has(foreignB.id)).toBe(false);
    expect(result.current.visibleSessions).not.toContainEqual(foreignB);
    expect(result.current.resolveSessionRuntimePin(foreignB)).toBeNull();

    await waitFor(() => expect(setWorkViewStateSpy).toHaveBeenCalled());
    const pruneUpdate = [...setWorkViewStateSpy.mock.calls]
      .reverse()
      .map((call) => call[1])
      .find((next) => typeof next === "function");
    expect(typeof pruneUpdate).toBe("function");
    expect((pruneUpdate as (prev: typeof workState) => typeof workState)(workState)).toMatchObject({
      openItemIds: [foreignA.id],
      activeItemId: foreignA.id,
      selectedItemId: foreignA.id,
    });
  });

  it("removes a foreign union member when its present machine slice no longer reports it", async () => {
    const foreign = makeSession("foreign-removed", "foreign-lane");
    fakeAppStoreState = {
      ...fakeAppStoreState,
      crossMachineLanesByMachineId: {
        "target-b": {
          machineId: "target-b",
          machineName: "Machine B",
          lanes: [{ id: "foreign-lane" }],
          sessions: [foreign],
          prs: [],
        },
      },
    };

    const { result, rerender } = renderHook(() => useWorkSessions());
    await waitFor(() => expect(result.current.sessionsById.has(foreign.id)).toBe(true));

    fakeAppStoreState = {
      ...fakeAppStoreState,
      crossMachineLanesByMachineId: {
        "target-b": {
          machineId: "target-b",
          machineName: "Machine B",
          lanes: [{ id: "foreign-lane" }],
          sessions: [],
          prs: [],
        },
      },
    };
    rerender();

    expect(result.current.sessionsById.has(foreign.id)).toBe(false);
    expect(result.current.visibleSessions).not.toContainEqual(foreign);
    expect(result.current.runningSessions).not.toContainEqual(foreign);
  });

  it("launchPtySession carries its project pin into stopRuntime", async () => {
    const pin = {
      kind: "local",
      key: "local:/origin/project",
      rootPath: "/origin/project",
      displayName: "Origin",
    } as const;
    fakeAppStoreState = {
      ...fakeAppStoreState,
      projectBinding: {
        kind: "local",
        key: "local:/fake/project",
        rootPath: "/fake/project",
        displayName: "Fake",
      },
      openProjectTabRoots: [pin.rootPath],
    };
    (window as any).ade.pty.create.mockResolvedValueOnce({
      sessionId: "pinned-pty-session",
      ptyId: "pinned-pty",
      pid: 1234,
    });
    listSessionsCachedMock.mockResolvedValue([]);

    const { result } = renderHook(() => useWorkSessions());

    await waitFor(() => {
      expect(listSessionsCachedMock).toHaveBeenCalled();
    });

    await act(async () => {
      await result.current.launchPtySession({
        laneId: "lane-1",
        profile: "codex",
        title: "Pinned prompt",
        pin,
      });
    });

    expect((window as any).ade.pty.create).toHaveBeenLastCalledWith(expect.objectContaining({
      laneId: "lane-1",
      title: "Pinned prompt",
    }), pin);

    await act(async () => {
      await result.current.stopRuntime("pinned-pty", "pinned-pty-session");
    });

    expect((window as any).ade.pty.dispose).toHaveBeenLastCalledWith({
      ptyId: "pinned-pty",
      sessionId: "pinned-pty-session",
    }, pin);
  });

  it("stops a restored foreign session on its owning binding without a launch-registry entry", async () => {
    const foreignBinding = {
      kind: "remote",
      key: "remote:target-b:project-b",
      targetId: "target-b",
      runtimeName: "Machine B",
      projectId: "project-b",
      rootPath: "/repo-b",
      displayName: "Repo B",
    } as const;
    const foreignSession = makeSession("restored-foreign", "lane-b", {
      ptyId: "pty-restored-foreign",
      toolType: "codex",
    });
    fakeAppStoreState = {
      ...fakeAppStoreState,
      projectBinding: {
        kind: "local",
        key: "local:/fake/project",
        rootPath: "/fake/project",
        displayName: "Fake",
      },
      openRemoteProjectTabs: [foreignBinding],
      crossMachineLanesByMachineId: {
        "target-b": {
          binding: foreignBinding,
          lanes: [{ id: "lane-b" }],
          sessions: [foreignSession],
          prs: [],
        },
      },
    };

    const { result } = renderHook(() => useWorkSessions());
    await waitFor(() => expect(listSessionsCachedMock).toHaveBeenCalled());

    await act(async () => {
      await result.current.stopRuntime("pty-restored-foreign", "restored-foreign");
    });

    expect((window as any).ade.pty.dispose).toHaveBeenLastCalledWith({
      ptyId: "pty-restored-foreign",
      sessionId: "restored-foreign",
    }, foreignBinding);
  });

  it("stopAllRuntimes stops each PTY on its own copy", async () => {
    const foreignBinding = {
      kind: "remote",
      key: "remote:target-b:project-b",
      targetId: "target-b",
      runtimeName: "Machine B",
      projectId: "project-b",
      rootPath: "/repo-b",
      displayName: "Repo B",
    } as const;
    const localSession = makeSession("stop-all-local", "lane-1", {
      ptyId: "pty-stop-all-local",
      toolType: "codex",
    });
    const foreignSession = makeSession("stop-all-foreign", "lane-b", {
      ptyId: "pty-stop-all-foreign",
      toolType: "codex",
    });
    fakeAppStoreState = {
      ...fakeAppStoreState,
      projectBinding: {
        kind: "local",
        key: "local:/fake/project",
        rootPath: "/fake/project",
        displayName: "Fake",
      },
      openRemoteProjectTabs: [foreignBinding],
      crossMachineLanesByMachineId: {
        "target-b": {
          binding: foreignBinding,
          lanes: [{ id: "lane-b" }],
          sessions: [foreignSession],
          prs: [],
        },
      },
    };
    listSessionsCachedMock.mockResolvedValue([localSession]);

    const { result } = renderHook(() => useWorkSessions());
    await waitFor(() => expect(result.current.runningSessions).toHaveLength(2));

    await act(async () => {
      await result.current.stopAllRuntimes();
    });

    expect((window as any).ade.pty.dispose).toHaveBeenCalledWith({
      ptyId: "pty-stop-all-local",
      sessionId: "stop-all-local",
    }, expect.objectContaining({ key: "local:/fake/project" }));
    expect((window as any).ade.pty.dispose).toHaveBeenCalledWith({
      ptyId: "pty-stop-all-foreign",
      sessionId: "stop-all-foreign",
    }, foreignBinding);
  });

  it("keeps routing and stop callback identities stable across session refreshes", async () => {
    const first = makeSession("identity-stable", "lane-1", {
      ptyId: "pty-identity-stable",
      toolType: "codex",
      lastOutputPreview: "before",
    });
    const refreshed = { ...first, lastOutputPreview: "after" };
    listSessionsCachedMock.mockResolvedValue([first]);

    const { result } = renderHook(() => useWorkSessions());
    await waitFor(() => expect(result.current.sessions).toContainEqual(first));
    const initialResolver = result.current.resolveSessionRuntimePin;
    const initialStopRuntime = result.current.stopRuntime;
    const initialStopAllRuntimes = result.current.stopAllRuntimes;

    listSessionsCachedMock.mockResolvedValue([refreshed]);
    await act(async () => {
      await result.current.refresh({ force: true });
    });
    await waitFor(() => expect(result.current.sessions).toContainEqual(refreshed));

    expect(result.current.resolveSessionRuntimePin).toBe(initialResolver);
    expect(result.current.stopRuntime).toBe(initialStopRuntime);
    expect(result.current.stopAllRuntimes).toBe(initialStopAllRuntimes);
  });

  it("launchPtySession preserves the live optimistic pty id when a stale row has the same session id", async () => {
    const workState = {
      openItemIds: [] as string[],
      activeItemId: null as string | null,
      selectedItemId: null as string | null,
      draftKind: "cli" as const,
      laneFilter: "all",
      search: "",
      sessionListOrganization: "by-lane" as const,
      workCollapsedLaneIds: [] as string[],
      workCollapsedTabGroupIds: [] as string[],
    };
    fakeAppStoreState = {
      ...fakeAppStoreState,
      workViewByProject: { "/fake/project": workState },
    };
    setWorkViewStateSpy.mockImplementation((_projectRoot: string, next: any) => {
      const resolved = typeof next === "function" ? next(workState) : { ...workState, ...next };
      Object.assign(workState, resolved);
    });
    listSessionsCachedMock.mockResolvedValue([]);
    (window as any).ade.pty.create.mockResolvedValueOnce({
      sessionId: "new-pty-session",
      ptyId: "pty-1",
      pid: 1234,
    });

    const { result } = renderHook(() => useWorkSessions());

    await waitFor(() => {
      expect(listSessionsCachedMock).toHaveBeenCalled();
    });
    listSessionsCachedMock.mockClear();
    listSessionsCachedMock.mockResolvedValueOnce([
      makeSession("new-pty-session", "lane-1", {
        ptyId: null,
        title: "Persisted row before pty id backfill",
        toolType: null,
        runtimeState: null,
      }),
    ]);

    await act(async () => {
      await result.current.launchPtySession({
        laneId: "lane-1",
        profile: "codex",
        title: "Dina prompt",
      });
    });

    expect(result.current.sessions).toEqual([
      expect.objectContaining({
        id: "new-pty-session",
        ptyId: "pty-1",
        title: "Persisted row before pty id backfill",
        toolType: "codex",
        runtimeState: "running",
        status: "running",
      }),
    ]);
    await waitFor(() => {
      expect(workState.openItemIds).toContain("new-pty-session");
    });
    expect(workState.activeItemId).toBe("new-pty-session");
  });

  // Regression: "Until I'm asked" snooze hid an explicitly raised hand.

  it("drops a session read of one copy that lands after the tab moved to another copy at the same path", async () => {
    // One repository open at the same path on two machines: a read asked of
    // the first copy must never fill the second copy's list.
    const copyA = {
      kind: "remote" as const,
      key: "remote:target-a:project-a",
      targetId: "target-a",
      runtimeName: "Studio",
      projectId: "project-a",
      rootPath: "/fake/project",
      displayName: "Repo",
    };
    const copyB = { ...copyA, key: "remote:target-b:project-b", targetId: "target-b", projectId: "project-b", runtimeName: "MacBook" };
    fakeAppStoreState = { ...fakeAppStoreState, projectBinding: copyA };
    const readOfA: { answer: ((rows: unknown[]) => void) | null } = { answer: null };
    listSessionsCachedMock
      .mockImplementationOnce(() => new Promise((resolve) => { readOfA.answer = resolve; }))
      // Copy B's own read is still on its way.
      .mockImplementationOnce(() => new Promise(() => {}));

    const { result, rerender } = renderHook(() => useWorkSessions());
    await waitFor(() => expect(readOfA.answer).not.toBeNull());

    fakeAppStoreState = { ...fakeAppStoreState, projectBinding: copyB };
    act(() => {
      rerender();
    });
    await act(async () => {
      readOfA.answer?.([makeSession("session-of-a", "lane-1")]);
    });
    await waitFor(() => expect(listSessionsCachedMock).toHaveBeenCalledTimes(2));

    expect(result.current.sessions.map((session) => session.id)).not.toContain("session-of-a");
  });

});

// ---------------------------------------------------------------------------
// Chip filters and lane ordering
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Kanban board bucketing (U7)
// ---------------------------------------------------------------------------
