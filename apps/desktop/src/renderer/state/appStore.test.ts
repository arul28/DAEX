import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionItem, AttentionSnapshot, LaneSummary, ProjectInfo } from "../../shared/types";
import { activityStore } from "./activityStore";
import {
  activityBadgeCount,
  summarizeActivity,
  summarizeActivityHeaderMeta,
} from "../components/activity/activityPriority";

// ---------------------------------------------------------------------------
// Mock window.localStorage and window.ade before importing the store
// ---------------------------------------------------------------------------
const mockStorage = new Map<string, string>();

const mockLocalStorage = {
  getItem: vi.fn((key: string) => mockStorage.get(key) ?? null),
  setItem: vi.fn((key: string, value: string) => { mockStorage.set(key, value); }),
  removeItem: vi.fn((key: string) => { mockStorage.delete(key); }),
  clear: vi.fn(() => { mockStorage.clear(); }),
  get length() { return mockStorage.size; },
  key: vi.fn(() => null),
};

// Must be set before the module is imported so readInitialTheme() works.
vi.stubGlobal("window", {
  localStorage: mockLocalStorage,
  setTimeout: (...args: Parameters<typeof globalThis.setTimeout>) => globalThis.setTimeout(...args),
  clearTimeout: (...args: Parameters<typeof globalThis.clearTimeout>) => globalThis.clearTimeout(...args),
  ade: {
    app: { getProject: vi.fn(async () => null) },
    lanes: { list: vi.fn(async () => []), listSnapshots: vi.fn(async () => []) },
    projectConfig: { get: vi.fn(async () => ({ effective: {} })) },
    ai: { getStatus: vi.fn(async () => null) },
    keybindings: { get: vi.fn(async () => null) },
    project: {
      openRepo: vi.fn(async () => null),
      // openRepo picks a folder, then runs the worktree gate. inspectPath is
      // deliberately left unmocked here so the gate falls through (its catch)
      // to a normal open — the gate itself is covered in appStoreWorktreeGate.test.ts.
      chooseDirectory: vi.fn(async () => "/p/picked"),
      listRecent: vi.fn(async () => []),
      switchToPath: vi.fn(async () => null),
      closeCurrent: vi.fn(async () => {}),
    },
    remoteRuntime: {
      openProject: vi.fn(async () => ({
        kind: "remote",
        key: "remote:target-1:project-1",
        targetId: "target-1",
        runtimeName: "Remote",
        projectId: "project-1",
        rootPath: "/remote/one",
        displayName: "Remote One",
      })),
    },
  },
});
afterAll(() => { vi.unstubAllGlobals(); });

// Import after window is set up
import { createProjectAppStore, flushWorkViewStatePersistForTests, registerProjectSurfaceStore, releaseProjectAppStore, retainProjectAppStoreState, selectLanesLoadError, useAppStore, DEFAULT_TERMINAL_PREFERENCES, DEFAULT_CHAT_FONT_SIZE_PX } from "./appStore";
import { LOCAL_RUNTIME_ROOT_REFUSED_MESSAGE } from "../../shared/localRuntimeRootRefusal";
import { DEFAULT_APPLE_DEVICE_PREFERENCES } from "../../shared/appleDeviceSettings";
import { publishAccountStatus } from "../lib/account";
import { accountScope } from "./accountScopedStorage";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Binds the tab to its project's copy on this computer, as opening a project does. */

/** The tab's copy: the machine a lane refresh reads. */

/** Reset store to initial state between tests */
function resetStore() {
  useAppStore.setState({
    project: null,
    projectBinding: null,
    projectHydrated: false,
    showWelcome: true,
    projectTransition: null,
    projectTransitionError: null,
    isNewTabOpen: false,
    standaloneSettingsOpen: false,
    personalChatsTabOpen: false,
    laneSnapshots: [],
    lanes: [],
    lanesLoading: false,
    laneDeleteProgressByLaneId: {},
    selectedLaneId: null,
    focusedSessionId: null,
    theme: "dark",
    terminalPreferences: { ...DEFAULT_TERMINAL_PREFERENCES },
    codeBlockCopyButtonPosition: "top" as const,
    agentTurnCompletionSound: "off" as const,
    chatFontSizePx: DEFAULT_CHAT_FONT_SIZE_PX,
    chatUserMinimapEnabled: true,
    chatTranscriptDensity: "comfortable",
    chatChromeTint: "colored",
    chatShellGeometry: "default",
    smartTooltipsEnabled: true,
    promptClipboardCopyEnabled: true,
    launchPromptClipboardNoticeEnabled: true,
    draftsButtonEnabled: true,
    appleDevice: { ...DEFAULT_APPLE_DEVICE_PREFERENCES },
    laneInspectorTabs: {},
    workViewByProject: {},
    laneWorkViewByScope: {},
    laneSelectionByProject: {},
    laneCacheByProject: {},
    sessionsCacheByProject: {},
    dismissedMissingAiBannerRoots: {},
    dismissedGithubBannerRoots: {},
    openRemoteProjectTabs: [],
    openProjectTabRoots: [],
    projectInfoByRoot: {},
  });
}

function laneCacheKey(projectRoot: string): string {
  return `ade.laneCache.v1:${encodeURIComponent(projectRoot)}`;
}

describe("appStore", () => {
  beforeEach(() => {
    // A test's debounced work-view write (a real 300 ms timer) must not land in
    // the next test: on a slow runner it fired mid-way through one and wrote
    // its stale project over that test's state.
    flushWorkViewStatePersistForTests();
    mockStorage.clear();
    vi.clearAllMocks();
    resetStore();
  });

  // ─────────────────────────────────────────────────────────────
  // Simple setters
  // ─────────────────────────────────────────────────────────────

  describe("simple state setters", () => {

    it("mergeCrossMachineLanes publishes accountMachineKey updates even when lanes, sessions, and prs are unchanged", () => {
      const lanes = [{ id: "lane-1", name: "Lane 1" }] as any[];
      const sessions = [{ id: "chat-1", laneId: "lane-1" }] as any[];
      useAppStore.setState({ crossMachineLanesByMachineId: {} });
      useAppStore.getState().mergeCrossMachineLanes({
        machineId: "env-target-1",
        machineName: "DAEX Cloud",
        targetId: "env-target-1",
        projectId: "proj-1",
        online: false,
        lanes,
        sessions,
        prs: [],
      });
      expect(useAppStore.getState().crossMachineLanesByMachineId["env-target-1"]?.accountMachineKey).toBeUndefined();

      useAppStore.getState().mergeCrossMachineLanes({
        machineId: "env-target-1",
        machineName: "DAEX Cloud",
        targetId: "env-target-1",
        accountMachineKey: "mk-cloud-1",
        projectId: "proj-1",
        online: false,
        lanes,
        sessions,
        prs: [],
      });
      expect(useAppStore.getState().crossMachineLanesByMachineId["env-target-1"]?.accountMachineKey).toBe("mk-cloud-1");
    });

    it("refreshLanes drops a remote lane read that lands after another account signed in", async () => {
      // Another machine's lane list is account data: a read asked for account A
      // that answers once B is signed in is neither shown nor saved for B, and
      // the lists A left in memory go too.
      const remoteBinding = {
        kind: "remote" as const,
        key: "remote:target-late:project-late",
        targetId: "target-late",
        runtimeName: "Studio",
        projectId: "project-late",
        rootPath: "/remote/late",
        displayName: "Late",
      };
      const otherRemoteKey = "remote:target-other:project-other";
      useAppStore.getState().setProjectBinding(remoteBinding);
      useAppStore.getState().setProject({
        id: "p-late",
        name: "Late",
        rootPath: remoteBinding.rootPath,
        gitRemoteUrl: null,
        gitDefaultBranch: "main",
        createdAt: "",
      } as any);
      // Opening the tab started following the account; A is signed in.
      publishAccountStatus({ signedIn: true, userId: "user-a" } as any);
      useAppStore.setState((prev) => ({
        laneCacheByProject: {
          ...prev.laneCacheByProject,
          [otherRemoteKey]: { lanes: [{ id: "lane-a-other", name: "A's other lane" }] as any[], laneSnapshots: [], readFor: null },
        },
      }));
      const read: { answer: ((rows: unknown[]) => void) | null } = { answer: null };
      (window.ade.lanes.listSnapshots as any).mockImplementationOnce(
        () => new Promise((resolve) => { read.answer = resolve; }),
      );
      const refresh = useAppStore.getState().refreshLanes();
      await vi.waitFor(() => expect(read.answer).not.toBeNull());

      publishAccountStatus({ signedIn: true, userId: "user-b" } as any);
      read.answer?.([{
        lane: { id: "lane-of-a", name: "A's lane" },
        runtime: { bucket: "idle", runningCount: 0, awaitingInputCount: 0, endedCount: 0, sessionCount: 0 },
        conflictStatus: null,
        stateSnapshot: null,
      }]);
      await refresh;

      expect(useAppStore.getState().lanes).toEqual([]);
      expect(mockStorage.has(laneCacheKey(remoteBinding.key))).toBe(false);
      expect(useAppStore.getState().laneCacheByProject[otherRemoteKey]).toBeUndefined();
    });

    it("an account change clears another machine's lane list on screen, and retaining its surface saves none of it", async () => {
      // Account A's remote tab shows A's lanes; B signs in; later the tab's
      // surface leaves the warm set. Nothing of A's may stay on screen or be
      // saved for B's next launch.
      const binding = {
        kind: "remote" as const,
        key: "remote:target-acct:project-acct",
        targetId: "target-acct",
        runtimeName: "Studio",
        projectId: "project-acct",
        rootPath: "/remote/acct",
        displayName: "Acct",
      };
      const project = { rootPath: binding.rootPath, displayName: binding.displayName, baseRef: "main" } as any;
      // The window follows the account status from load (in the app the store's import starts it).
      accountScope();
      publishAccountStatus({ signedIn: true, userId: "user-a" } as any);
      const projectStore = createProjectAppStore(project, binding);
      registerProjectSurfaceStore(binding.key, projectStore);
      const laneRow = (id: string) => ({
        lane: { id, name: id },
        runtime: { bucket: "idle", runningCount: 0, awaitingInputCount: 0, endedCount: 0, sessionCount: 0 },
        conflictStatus: null,
        stateSnapshot: null,
      });
      // This copy's reads, in order (other stores' reads answer nothing): A's
      // list, then a read of A's still on its way when B signs in, then B's.
      const readOfA: { answer: ((rows: unknown[]) => void) | null } = { answer: null };
      const answers: Array<() => Promise<unknown[]>> = [
        async () => [laneRow("lane-of-a")],
        () => new Promise((resolve) => { readOfA.answer = resolve; }),
        async () => [laneRow("lane-of-b")],
      ];
      (window.ade.lanes.listSnapshots as any).mockImplementation(async (_args: unknown, pin?: { key?: string }) =>
        pin?.key === binding.key ? (answers.shift() ?? (async () => []))() : []);
      await projectStore.getState().refreshLanes();
      expect(projectStore.getState().lanes.map((lane) => lane.id)).toEqual(["lane-of-a"]);
      // A's own saved copy goes with the account change (accountOwnedCaches.test.ts).
      mockStorage.delete(laneCacheKey(binding.key));
      // Work's rows of that copy, read under A, in the surface and the root store.
      const rowsOfA = { [binding.key]: [{ id: "session-of-a", laneId: "lane-of-a" }] as any[] };
      projectStore.setState({ sessionsCacheByProject: rowsOfA });
      useAppStore.setState((prev) => ({ sessionsCacheByProject: { ...prev.sessionsCacheByProject, ...rowsOfA } }));
      // Another read of A's lanes is on its way when B signs in.
      const readStillOut = projectStore.getState().refreshLanes();
      await vi.waitFor(() => expect(readOfA.answer).not.toBeNull());

      publishAccountStatus({ signedIn: true, userId: "user-b" } as any);
      expect(projectStore.getState().lanes).toEqual([]);
      expect(projectStore.getState().sessionsCacheByProject[binding.key]).toBeUndefined();
      expect(useAppStore.getState().sessionsCacheByProject[binding.key]).toBeUndefined();

      retainProjectAppStoreState(projectStore, binding);
      expect(mockStorage.get(laneCacheKey(binding.key)) ?? "").not.toContain("lane-of-a");
      expect(useAppStore.getState().laneCacheByProject[binding.key]?.lanes ?? []).toEqual([]);

      // A's read lands and is dropped; B's own read was made, and its lanes show.
      readOfA.answer?.([laneRow("lane-of-a")]);
      await readStillOut;
      await vi.waitFor(() => expect(projectStore.getState().lanes.map((lane) => lane.id)).toEqual(["lane-of-b"]));
      releaseProjectAppStore(projectStore, binding);
      (window.ade.lanes.listSnapshots as any).mockImplementation(async () => []);
    });

  });

  // ─────────────────────────────────────────────────────────────
  // Work view state (project-level)
  // ─────────────────────────────────────────────────────────────

  // ─────────────────────────────────────────────────────────────
  // Lane work view state (project + lane scoped)
  // ─────────────────────────────────────────────────────────────

  describe("project transitions", () => {

    it("isolates remote projects with the same root path by target and project identity", async () => {
      const bindingA = {
        kind: "remote" as const,
        key: "remote:target-a:project-1",
        targetId: "target-a",
        runtimeName: "Studio A",
        projectId: "project-1",
        rootPath: "/srv/shared",
        displayName: "Shared A",
      };
      const bindingB = {
        ...bindingA,
        key: "remote:target-b:project-1",
        targetId: "target-b",
        runtimeName: "Studio B",
        displayName: "Shared B",
      };
      const workState = useAppStore.getState().getWorkViewState(bindingA.key);
      useAppStore.setState({
        workViewByProject: {
          [bindingA.key]: { ...workState, openItemIds: ["session-a"], activeItemId: "session-a" },
          [bindingB.key]: { ...workState, openItemIds: ["session-b"], activeItemId: "session-b" },
          "/srv/shared": { ...workState, openItemIds: ["local-session"], activeItemId: "local-session" },
        },
        laneSelectionByProject: {
          [bindingA.key]: { laneId: "lane-a", sessionId: "session-a" },
          [bindingB.key]: { laneId: "lane-b", sessionId: "session-b" },
          "/srv/shared": { laneId: "local-lane", sessionId: "local-session" },
        },
        laneCacheByProject: {
          [bindingA.key]: { lanes: [{ id: "lane-a", name: "Lane A" }] as any[], laneSnapshots: [] },
          [bindingB.key]: { lanes: [{ id: "lane-b", name: "Lane B" }] as any[], laneSnapshots: [] },
          "/srv/shared": { lanes: [{ id: "local-lane", name: "Local lane" }] as any[], laneSnapshots: [] },
        },
        sessionsCacheByProject: {
          [bindingA.key]: [{ id: "session-a" }],
          [bindingB.key]: [{ id: "session-b" }],
          "/srv/shared": [{ id: "local-session" }],
        },
      } as any);
      (window.ade.remoteRuntime.openProject as any)
        .mockResolvedValueOnce(bindingA)
        .mockResolvedValueOnce(bindingB)
        .mockResolvedValueOnce(bindingA);

      await useAppStore.getState().switchRemoteProject(bindingA.targetId, bindingA.projectId);
      expect(useAppStore.getState().selectedLaneId).toBe("lane-a");
      await useAppStore.getState().switchRemoteProject(bindingB.targetId, bindingB.projectId);
      expect(useAppStore.getState().selectedLaneId).toBe("lane-b");
      await useAppStore.getState().switchRemoteProject(bindingA.targetId, bindingA.projectId);

      const state = useAppStore.getState();
      expect(state.selectedLaneId).toBe("lane-a");
      expect(state.focusedSessionId).toBe("session-a");
      expect(state.workViewByProject[bindingA.key]?.openItemIds).toEqual(["session-a"]);
      expect(state.workViewByProject[bindingB.key]?.openItemIds).toEqual(["session-b"]);
      expect(state.workViewByProject["/srv/shared"]?.openItemIds).toEqual(["local-session"]);
      expect(state.openRemoteProjectTabs.map((entry) => entry.key)).toEqual([
        bindingA.key,
        bindingB.key,
      ]);
    });

    it("keeps the project in front with its tab when the open reports the same copy in a new folder", async () => {
      // A copy under a moved data folder (`~/.ade` to `~/.daex`) keeps its id. The
      // app shows a project whose folder is not its tab's as a folder of this computer.
      const saved = {
        kind: "remote" as const,
        key: "remote:target-1:project-a",
        targetId: "target-1",
        runtimeName: "Studio",
        projectId: "project-a",
        rootPath: "/Users/me/.ade/a",
        displayName: "Project A",
      };
      const moved = { ...saved, rootPath: "/Users/me/.daex/a" };
      const surface = createProjectAppStore({ rootPath: saved.rootPath, displayName: saved.displayName, baseRef: "main" }, saved);
      useAppStore.setState({ openRemoteProjectTabs: [saved] } as any);
      (window.ade.remoteRuntime.openProject as any).mockResolvedValueOnce(moved);

      await useAppStore.getState().switchRemoteProject(saved.targetId, saved.projectId);
      const state = useAppStore.getState();
      releaseProjectAppStore(surface, moved);

      expect(state.projectBinding?.rootPath).toBe(moved.rootPath);
      expect(state.project?.rootPath).toBe(moved.rootPath);
    });

    it("awaits in-flight local switch across surface stores without sticking lanesLoadError and strips Electron IPC wrapper on real errors", async () => {
      const repoB: ProjectInfo = { rootPath: "/local/repo-b", displayName: "Repo B", baseRef: "main" };
      const surfaceRoot = `${repoB.rootPath}/`;
      const bindingB = { kind: "local" as const, key: `local:${surfaceRoot}`, rootPath: surfaceRoot, displayName: repoB.displayName };
      const surface = createProjectAppStore({ ...repoB, rootPath: surfaceRoot }, bindingB);
      try {
        surface.setState({ lanes: [], laneSnapshots: [], lanesLoadError: { projectKey: surfaceRoot, message: LOCAL_RUNTIME_ROOT_REFUSED_MESSAGE } });
        useAppStore.setState({
          openProjectTabRoots: [repoB.rootPath],
          projectInfoByRoot: { [repoB.rootPath]: repoB },
          lanes: [],
          laneSnapshots: [],
          lanesLoadError: null,
        });

        let resolveSwitch!: (project: ProjectInfo) => void;
        const switchDeferred = new Promise<ProjectInfo>((resolve) => { resolveSwitch = resolve; });
        vi.mocked(window.ade.project.switchToPath).mockReturnValueOnce(switchDeferred);

        // 1) Starting a warm local tab switch on rootAppStore clears stale refusal lanesLoadError on matching surface store.
        const switching = useAppStore.getState().switchProjectToPath(repoB.rootPath, { skipWorktreeGate: true });
        expect(useAppStore.getState().projectTransition).toBeNull();
        expect(selectLanesLoadError(surface.getState())).toBeNull();

        // 2) Surface refreshLanes hitting a transient refusal during the switch awaits switch settlement in-loop,
        // keeping lanesLoading: true (no false empty state) and lanesLoadError: null.
        const laneB1 = { id: "lane-b1", name: "main" } as LaneSummary;
        vi.mocked(window.ade.lanes.list)
          .mockImplementationOnce(async () => {
            throw new Error(`Error invoking remote method 'ade.localRuntime.callAction': Error: ${LOCAL_RUNTIME_ROOT_REFUSED_MESSAGE}`);
          })
          .mockResolvedValue([laneB1]);

        let surfaceSettled = false;
        const surfaceRefresh = surface.getState().refreshLanes({ includeStatus: false }).finally(() => {
          surfaceSettled = true;
        });
        await vi.waitFor(() => expect(vi.mocked(window.ade.lanes.list)).toHaveBeenCalledTimes(1));
        await Promise.resolve();
        await Promise.resolve();
        expect(surfaceSettled).toBe(false);
        expect(surface.getState().lanesLoading).toBe(true);
        expect(selectLanesLoadError(surface.getState())).toBeNull();

        // 3) Once switchToPath settles, the surface's in-loop retry completes and populates lanes cleanly.
        resolveSwitch(repoB);
        await Promise.all([switching, surfaceRefresh]);
        expect(surface.getState().lanes.map((lane) => lane.id)).toEqual(["lane-b1"]);
        expect(selectLanesLoadError(surface.getState())).toBeNull();

        // 4) A genuine error outside a local switch strips Electron's IPC wrapper in lanesLoadError.
        surface.setState({ lanes: [], laneSnapshots: [], lanesLoadError: null });
        vi.mocked(window.ade.lanes.list).mockRejectedValueOnce(
          new Error("Error invoking remote method 'ade.localRuntime.callAction': Error: Disk I/O failed."),
        );
        await expect(surface.getState().refreshLanes({ includeStatus: false })).rejects.toThrow(/Disk I\/O failed/);
        expect(selectLanesLoadError(surface.getState())).toBe("Disk I/O failed.");
      } finally {
        releaseProjectAppStore(surface, bindingB);
        vi.mocked(window.ade.lanes.list).mockResolvedValue([]);
      }
    });

    it("keeps the stale remote surface intact when a reconnect fails", async () => {
      const binding = {
        kind: "remote" as const,
        key: "remote:target-1:project-a",
        targetId: "target-1",
        runtimeName: "Remote",
        projectId: "project-a",
        rootPath: "/remote/a",
        displayName: "Project A",
      };
      const workState = useAppStore.getState().getWorkViewState(binding.key);
      useAppStore.setState({
        project: {
          rootPath: binding.rootPath,
          displayName: binding.displayName,
          baseRef: "main",
        } as any,
        projectBinding: binding,
        openRemoteProjectTabs: [binding],
        selectedLaneId: "remote-lane",
        focusedSessionId: "remote-session",
        workViewByProject: {
          [binding.key]: {
            ...workState,
            openItemIds: ["remote-session"],
            activeItemId: "remote-session",
          },
        },
      } as any);
      (window.ade.remoteRuntime.openProject as any).mockRejectedValueOnce(
        new Error("remote unavailable"),
      );

      await expect(
        useAppStore.getState().switchRemoteProject(
          binding.targetId,
          binding.projectId,
        ),
      ).rejects.toThrow("remote unavailable");

      const state = useAppStore.getState();
      expect(state.projectBinding).toEqual(binding);
      expect(state.project?.rootPath).toBe(binding.rootPath);
      expect(state.selectedLaneId).toBe("remote-lane");
      expect(state.focusedSessionId).toBe("remote-session");
      expect(state.workViewByProject[binding.key]?.openItemIds).toEqual([
        "remote-session",
      ]);
      expect(state.projectTransition).toBeNull();
      expect(state.projectTransitionError?.message).toContain(
        "remote unavailable",
      );
    });
  });

  describe("activityStore presence stability & activityPriority equivalence", () => {
    const makeAttentionItem = (overrides: Partial<AttentionItem> & { id: string }): AttentionItem => ({
      revision: 1,
      kind: "agent",
      boardColumn: "needs_you",
      phase: "needs_you",
      activityTier: "active",
      priority: 1,
      urgency: "high",
      title: `Item ${overrides.id}`,
      createdAt: "2026-12-19T16:00:00.000Z",
      updatedAt: "2026-12-19T16:05:00.000Z",
      seenAt: null,
      dismissedAt: null,
      expiresAt: null,
      machine: {
        machineKey: "mk-1",
        name: "MacBook",
        online: true,
        lastSeenAt: "2026-12-19T17:00:00.000Z",
      },
      ...overrides,
    } as AttentionItem);

    it("keeps itemsById reference identity on online heartbeats while updating immediately on offline transitions", () => {
      activityStore.getState().resetStream();
      activityStore.getState().applySnapshot({
        scope: "account",
        streamId: "s1",
        revision: 1,
        generatedAt: "2026-12-19T17:00:00.000Z",
        availability: { state: "ready" },
        machines: [{ machineKey: "mk-1", name: "MacBook", online: true, lastSeenAt: "2026-12-19T17:00:00.000Z" }],
        items: [makeAttentionItem({ id: "a1" })],
        tombstones: [],
      } as unknown as AttentionSnapshot);

      const beforeHeartbeat = activityStore.getState().itemsById;
      activityStore.getState().applySnapshot({
        scope: "account",
        streamId: "s1",
        revision: 2,
        generatedAt: "2026-12-19T17:01:00.000Z",
        availability: { state: "ready" },
        machines: [{ machineKey: "mk-1", name: "MacBook", online: true, lastSeenAt: "2026-12-19T17:01:00.000Z" }],
        items: [],
        tombstones: [],
      } as unknown as AttentionSnapshot);
      expect(activityStore.getState().itemsById).toBe(beforeHeartbeat);

      activityStore.getState().applySnapshot({
        scope: "account",
        streamId: "s1",
        revision: 3,
        generatedAt: "2026-12-19T17:02:00.000Z",
        availability: { state: "ready" },
        machines: [{ machineKey: "mk-1", name: "MacBook", online: false, lastSeenAt: "2026-12-19T17:02:00.000Z" }],
        items: [],
        tombstones: [],
      } as unknown as AttentionSnapshot);
      const afterOffline = activityStore.getState().itemsById;
      expect(afterOffline).not.toBe(beforeHeartbeat);
      expect(afterOffline.a1?.machine.online).toBe(false);
      expect(afterOffline.a1?.machine.lastSeenAt).toBe("2026-12-19T17:02:00.000Z");
    });

    it("keeps activityBadgeCount and summarizeActivityHeaderMeta identical to summarizeActivity", () => {
      const now = Date.parse("2026-12-19T17:00:00.000Z");
      const items: Record<string, AttentionItem> = {
        need1: makeAttentionItem({ id: "need1", boardColumn: "needs_you", phase: "needs_you" }),
        needFail: makeAttentionItem({ id: "needFail", boardColumn: "needs_you", phase: "failed" }),
        working1: makeAttentionItem({ id: "working1", boardColumn: "working", phase: "running" }),
        waiting1: makeAttentionItem({ id: "waiting1", boardColumn: "waiting", phase: "completed" }),
        done1: makeAttentionItem({ id: "done1", boardColumn: "done", phase: "completed" }),
        dismissed: makeAttentionItem({ id: "dismissed", boardColumn: "needs_you", dismissedAt: "2026-12-19T16:59:00.000Z" }),
        expired: makeAttentionItem({ id: "expired", boardColumn: "needs_you", expiresAt: "2026-12-19T16:59:59.000Z" }),
        offlinePr: makeAttentionItem({
          id: "offlinePr",
          kind: "pull_request",
          boardColumn: undefined,
          machine: { machineKey: "mk-2", name: "LinuxBox", online: false, lastSeenAt: "2026-12-19T16:30:00.000Z" },
        }),
      };

      const full = summarizeActivity(items, now);
      const meta = summarizeActivityHeaderMeta(items, now);
      expect(activityBadgeCount(items, now)).toBe(full.needsYouCount);
      expect(meta.counts).toEqual(full.counts);
      expect(meta.needsYouCount).toBe(full.needsYouCount);
      expect(meta.workingCount).toBe(full.workingCount);
      expect(meta.waitingCount).toBe(full.waitingCount);
      expect(meta.doneCount).toBe(full.doneCount);
      expect(meta.trackedCount).toBe(full.trackedCount);
      expect(meta.tone).toBe(full.tone);
      expect(meta.headline).toBe(full.headline);
      expect(full.failedCount).toBe(1);
      expect(full.machinesTotal).toBe(2);
      expect(full.machinesOnline).toBe(1);
      expect(full.offlineMachines).toHaveLength(1);
      expect(full.staleMachineCount).toBe(1);
    });

    it("propagates computerGone onto crossMachinePrsByMachineId so deleted cloud computers stay filtered", () => {
      useAppStore.getState().mergeCrossMachineLanes({
        machineId: "cloud-gone-1",
        machineName: "Deleted Cloud",
        targetId: "cloud-gone-1",
        projectId: "proj-1",
        online: false,
        computerGone: true,
        lanes: [],
        sessions: [],
        prs: [],
      });
      expect(useAppStore.getState().crossMachinePrsByMachineId["cloud-gone-1"]?.computerGone).toBe(true);
      expect(useAppStore.getState().crossMachineLaneCatalogByMachineId["cloud-gone-1"]?.computerGone).toBe(true);
      expect(useAppStore.getState().crossMachineMetaByMachineId["cloud-gone-1"]?.computerGone).toBe(true);
    });

    it("preserves strictest pending lane status threshold across park and blocks late status-less reads after suspend or release", async () => {
      vi.useFakeTimers();
      const origSnapshots = window.ade.lanes.listSnapshots;
      const origList = window.ade.lanes.list;
      try {
        const binding = {
          kind: "remote" as const,
          key: "remote:target-a:project-lane-status",
          targetId: "target-a",
          runtimeName: "Studio A",
          projectId: "project-lane-status",
          rootPath: "/srv/lane-status",
          displayName: "Lane Status",
        };
        const store = createProjectAppStore(
          { rootPath: binding.rootPath, displayName: binding.displayName, baseRef: "main" },
          binding,
        );
        const makeSnap = (id: string) => ({
          lane: { id, name: id, branch: id, aheadCount: 0, behindCount: 0, uncommittedChanges: 0 },
          runtime: { bucket: "idle", runningCount: 0, awaitingInputCount: 0, endedCount: 0, sessionCount: 0 },
          conflictStatus: null,
          stateSnapshot: null,
        });

        let statusCalls = 0;
        let pendingStatuslessResolve: ((rows: unknown[]) => void) | null = null;
        let phase: "initial" | "new-lane" | "late-suspended" | "late-released" = "initial";
        (window.ade.lanes.listSnapshots as any) = vi.fn(async (args: { includeStatus?: boolean }) => {
          if (args?.includeStatus) {
            statusCalls += 1;
            return phase === "initial" ? [makeSnap("lane-1")] : [makeSnap("lane-1"), makeSnap("lane-2")];
          }
          return [makeSnap("lane-1")];
        });
        (window.ade.lanes.list as any) = vi.fn(async (args: { includeStatus?: boolean }) => {
          if (args?.includeStatus) {
            statusCalls += 1;
            return [makeSnap("lane-1").lane, makeSnap("lane-2").lane];
          }
          if (phase === "new-lane") {
            return [makeSnap("lane-1").lane, makeSnap("lane-2").lane];
          }
          if (phase === "late-suspended" || phase === "late-released") {
            return new Promise((resolve) => {
              pendingStatuslessResolve = resolve;
            });
          }
          return [makeSnap("lane-1").lane];
        });

        // 1. Fresh measured read stamps laneStatusReadAt (< 30 s old).
        await store.getState().refreshLanes({ includeStatus: true });
        expect(statusCalls).toBe(1);

        // 2. Status-less read discovers a brand-new lane -> schedules maxAgeMs: 0.
        phase = "new-lane";
        await store.getState().refreshLanes({ includeStatus: false });
        // Park before the 1.2 s timer fires.
        expect(store.getState().cancelPendingLaneStatusRead({ suspend: true })).toBe(true);
        expect(store.getState().cancelPendingLaneStatusRead({ suspend: true })).toBe(false);
        await vi.advanceTimersByTimeAsync(5_000);
        // Suspended: nothing fired while parked.
        expect(statusCalls).toBe(1);

        // 3. Return within 5 s (status is still < 30 s old): strictest maxAgeMs: 0 is preserved!
        store.getState().resumeLaneStatusReads();
        // A looser request (default 30 s) must not weaken the preserved 0 ms threshold.
        store.getState().requestLaneStatusRead();
        await vi.advanceTimersByTimeAsync(1_500);
        expect(statusCalls).toBe(2);

        // 4. Late status-less response lands AFTER park: must NOT schedule while suspended,
        //    but must record the 0 ms threshold and fire once resumed.
        phase = "late-suspended";
        const suspendedRefresh = store.getState().refreshLanes({ includeStatus: false, fresh: true });
        await Promise.resolve();
        expect(pendingStatuslessResolve).not.toBeNull();
        store.getState().cancelPendingLaneStatusRead({ suspend: true });
        const resolveSuspended = pendingStatuslessResolve!;
        pendingStatuslessResolve = null;
        resolveSuspended([makeSnap("lane-1").lane, makeSnap("lane-2").lane, makeSnap("lane-3").lane]);
        await suspendedRefresh;
        await vi.advanceTimersByTimeAsync(5_000);
        expect(statusCalls).toBe(2);
        store.getState().resumeLaneStatusReads();
        await vi.advanceTimersByTimeAsync(1_500);
        expect(statusCalls).toBe(3);

        // 5. Status read queued behind a slow status-less read (1.2 s timer
        //    fired before park), then parked BEFORE the slow read settles:
        //    queued status read must NOT run while parked, and must resume once
        //    shown again.
        phase = "late-suspended";
        const queuedParkRefresh = store.getState().refreshLanes({ includeStatus: false, fresh: true });
        await Promise.resolve();
        expect(pendingStatuslessResolve).not.toBeNull();
        store.getState().requestLaneStatusRead({ maxAgeMs: 0 });
        await vi.advanceTimersByTimeAsync(1_500);
        // Timer fired while status-less read was in flight -> queued behind it.
        expect(statusCalls).toBe(3);
        expect(store.getState().cancelPendingLaneStatusRead({ suspend: true })).toBe(true);
        const resolveQueuedPark = pendingStatuslessResolve!;
        pendingStatuslessResolve = null;
        resolveQueuedPark([makeSnap("lane-1").lane, makeSnap("lane-2").lane, makeSnap("lane-3").lane]);
        await queuedParkRefresh;
        await vi.advanceTimersByTimeAsync(5_000);
        expect(statusCalls).toBe(3);
        store.getState().resumeLaneStatusReads();
        await vi.advanceTimersByTimeAsync(1_500);
        expect(statusCalls).toBe(4);

        // 6. Status read queued behind a slow status-less read, then surface is
        //    released BEFORE the slow read settles: must run NOTHING.
        phase = "late-released";
        const releasedRefresh = store.getState().refreshLanes({ includeStatus: false, fresh: true });
        await Promise.resolve();
        expect(pendingStatuslessResolve).not.toBeNull();
        store.getState().requestLaneStatusRead({ maxAgeMs: 0 });
        await vi.advanceTimersByTimeAsync(1_500);
        releaseProjectAppStore(store, binding);
        const resolveReleased = pendingStatuslessResolve!;
        pendingStatuslessResolve = null;
        resolveReleased([makeSnap("lane-1").lane, makeSnap("lane-2").lane, makeSnap("lane-3").lane, makeSnap("lane-4").lane]);
        await releasedRefresh;
        await vi.advanceTimersByTimeAsync(5_000);
        expect(statusCalls).toBe(4);
      } finally {
        window.ade.lanes.listSnapshots = origSnapshots;
        window.ade.lanes.list = origList;
        vi.useRealTimers();
      }
    });
  });
});
