/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { TopBar } from "./TopBar";
import { confirmDialog } from "../ui/dialog/confirm";
import { resetAppZoomCacheForTests } from "../../lib/appZoom";
import { openConnectionsPanel } from "../../lib/connectionsPanel";
import { ADE_CLOUD_MACHINE_ID } from "../../../shared/adeCloud/binding";
import { useAppStore } from "../../state/appStore";
import { resetActivityStoreForTests } from "../../state/activityStore";
import { publishAccountStatus, SIGNED_OUT_ACCOUNT } from "../../lib/account";
import type * as ModConfirm from "../ui/dialog/confirm";

vi.mock("../settings/SyncDevicesSection", () => ({
  useSyncConnections: () => ({ loading: false, status: null, devices: [], busy: false }),
  ThisMacCard: () => <div data-testid="this-mac-card">This computer</div>,
  ThisComputerPairingCode: () => null,
  canShowPairingCode: () => false,
  PhoneConnectionsTab: () => (
    <section data-testid="sync-devices-section" data-variant="phone">
      Phone connections
    </section>
  ),
  WebConnectionsTab: () => (
    <section data-testid="sync-devices-section" data-variant="web">
      Web connections
      <details>
        <summary>Web clients summary</summary>
        <button type="button">Hidden revoke</button>
      </details>
    </section>
  ),
}));

vi.mock("../ui/dialog/confirm", async (importOriginal) => ({
  ...(await importOriginal<typeof ModConfirm>()),
  confirmDialog: vi.fn(async () => false),
  // Closing a project tab asks through the one-time close notice; answer it "no"
  // here too, so a test that presses a local tab's × never mounts a real dialog.
  checkboxConfirmDialog: vi.fn(async () => ({ confirmed: false, checked: {} })),
}));

vi.mock("./AutoUpdateControl", () => ({
  AutoUpdateControl: () => null,
}));

vi.mock("../usage/HeaderUsageControl", () => ({
  HeaderUsageControl: () => null,
}));

vi.mock("../../lib/sessions", () => ({
}));

vi.mock("../../lib/zoom", () => ({
  ZOOM_LEVEL_KEY: "ade.zoomLevel",
  MIN_ZOOM_LEVEL: 50,
  MAX_ZOOM_LEVEL: 200,
  DEFAULT_ZOOM: 100,
  ZOOM_STEP: 10,
  displayZoomToLevel: (value: number) => value,
  getStoredZoomLevel: () => 100,
  applyShellHeaderInset: vi.fn(),
}));

function makeSyncSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    mode: "standalone",
    role: "brain",
    localDevice: {
      deviceId: "desktop-1",
      siteId: "site-1",
      name: "ADE Desktop",
      platform: "macOS",
      deviceType: "desktop",
      createdAt: "2026-04-22T00:00:00.000Z",
      updatedAt: "2026-04-22T00:00:00.000Z",
      lastSeenAt: "2026-04-22T00:00:00.000Z",
      lastHost: null,
      lastPort: null,
      tailscaleIp: null,
      ipAddresses: [],
      metadata: {},
    },
    projectHydrated: true,
    showWelcome: false,
    currentBrain: null,
    clusterState: null,
    bootstrapToken: "bootstrap-token",
    pairingPin: null,
    pairingPinConfigured: false,
    pairingConnectInfo: null,
    connectedPeers: [
      { deviceId: "phone-1", deviceName: "Arul iPhone", platform: "iOS", deviceType: "phone" },
    ],
    tailnetDiscovery: {
      state: "disabled",
      serviceName: "svc:ade-sync",
      servicePort: 8787,
      target: null,
      updatedAt: null,
      error: null,
      stderr: null,
    },
    client: { state: "disconnected" },
    transferReadiness: { ready: true, blockers: [], survivableState: [] },
    survivableStateText: "",
    blockingStateText: "",
    ...overrides,
  };
}

function makeRemoteConnectionSnapshot(
  targetId: string,
  name = "Mac Studio",
  overrides: Record<string, unknown> = {},
) {
  const state = overrides.state ?? "connected";
  return {
    connections: [
      {
        target: {
          id: targetId,
          name,
          hostname: "studio.local",
          sshUser: "admin",
          port: 22,
          sshKeyPath: null,
          routes: [],
          lastSeenArch: "darwin-arm64",
          runtimeBinaryVersion: "1.0.0-beta.1",
          lastConnectedAt: 1_700_000_000,
        },
        state,
        arch: "darwin-arm64",
        version: "1.0.0-beta.1",
        projects: (overrides.projects as unknown[]) ?? [],
        lastError: overrides.lastError ?? null,
        lastAttemptedAt: overrides.lastAttemptedAt ?? null,
        connectedAt: state === "connected" ? 1_700_000_000 : null,
      },
    ],
    connectedCount: state === "connected" ? 1 : 0,
    updatedAt: 1_700_000_000,
  };
}

function resetStore() {
  useAppStore.setState({
    project: { rootPath: "/Users/arul/ADE", name: "ADE" } as any,
    // Set every flag the project surface reads, so no test depends on what an
    // earlier test left in the shared store (the Linear button needs both).
    projectHydrated: true,
    showWelcome: false,
    projectBinding: {
      kind: "local",
      key: "local:/Users/arul/ADE",
      rootPath: "/Users/arul/ADE",
      displayName: "ADE",
    },
    terminalAttention: {
      runningCount: 0,
      activeCount: 0,
      needsAttentionCount: 0,
      indicator: "none",
    },
    closeProject: vi.fn(async () => undefined),
    openRepo: vi.fn(async () => ({ rootPath: "/Users/arul/ADE", name: "ADE" })),
    isNewTabOpen: false,
    standaloneSettingsOpen: false,
    openNewTab: vi.fn(),
    cancelNewTab: vi.fn(),
    botsTabOpen: false,
    setBotsTabOpen: vi.fn(),
    closeBotsTab: vi.fn(),
    projectTransition: null,
    projectTransitionError: null,
    openRemoteProjectTabs: [],
    openProjectTabRoots: [],
    projectInfoByRoot: {},
    clearProjectTransitionError: vi.fn(),
    switchProjectToPath: vi.fn(async () => undefined),
    switchRemoteProject: vi.fn(async (targetId: string, projectId: string) => ({
      kind: "remote",
      key: `remote:${targetId}:${projectId}`,
      targetId,
      runtimeName: "Mac Studio",
      projectId,
      rootPath: "/srv/ade/remote-app",
      displayName: "Remote App",
    })),
  } as any);
}

/** A project tab by its key: a local tab's folder, a remote tab's binding key. */
function projectTab(key: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-project-tab-key=${JSON.stringify(key)}]`);
}

async function findProjectTab(key: string): Promise<HTMLElement> {
  return await waitFor(() => {
    const tab = projectTab(key);
    expect(tab).toBeTruthy();
    return tab!;
  });
}

const resourceUsageMock = vi.fn();

function renderTopBarWithRouter() {
  return render(
    <MemoryRouter>
      <TopBar />
    </MemoryRouter>,
  );
}

describe("TopBar", () => {
  const originalAde = globalThis.window.ade;
  const originalWebClientMode = globalThis.window.__adeWebClient;

  beforeEach(() => {
    delete globalThis.window.__adeWebClient;
    resetStore();
    resourceUsageMock.mockReset();
    resourceUsageMock.mockResolvedValue({
      sampledAt: "2026-04-22T00:00:00.000Z",
      processCount: 2,
      cpuPercent: 1,
      mainCpuPercent: 0.5,
      rendererCpuPercent: 0.5,
      memoryMB: 240,
      mainMemoryMB: 80,
      rendererMemoryMB: 160,
      activePtyCount: 0,
      ptyProcessCount: 0,
      ptyCpuPercent: 0,
      ptyMemoryMB: 0,
      freeMemoryMB: 12_000,
      totalMemoryMB: 16_000,
    });
    globalThis.window.ade = {
      app: {
        getWindowSession: vi.fn(async () => ({ windowId: 1, project: useAppStore.getState().project, openProjectTabs: [] })),
        setWindowProjectTabs: vi.fn(async () => ({ openProjectTabs: [] })),
        newWindow: vi.fn(async () => ({ windowId: 2 })),
        openProjectInNewWindow: vi.fn(async (rootPath: string) => ({
          windowId: 2,
          project: { rootPath, name: rootPath.split("/").pop() ?? rootPath },
        })),
        closeWindow: vi.fn(async () => ({ closed: true })),
        getResourceUsage: resourceUsageMock,
      },
      storage: {
        getPressure: vi.fn(async () => ({
          state: "normal",
          freeBytes: 100 * 1024 ** 3,
          totalBytes: 500 * 1024 ** 3,
          freeFraction: 0.2,
          perRoot: [],
          sampledAt: "2026-04-22T00:00:00.000Z",
        })),
      },
      project: {
        listRecent: vi.fn(async () => [
          {
            rootPath: "/Users/arul/ADE",
            displayName: "ADE",
            exists: true,
            lastOpenedAt: "2026-04-22T00:00:00.000Z",
            laneCount: 3,
          },
        ]),
        onMissing: vi.fn(() => () => {}),
        forgetRecent: vi.fn(async () => []),
        reorderRecent: vi.fn(async () => undefined),
        resolveIcon: vi.fn(async () => ({ dataUrl: null, sourcePath: null, mimeType: null })),
        chooseIcon: vi.fn(async () => null),
        removeIcon: vi.fn(async () => ({ dataUrl: null, sourcePath: null, mimeType: null })),
      },
      sync: {
        getStatus: vi.fn(async () => makeSyncSnapshot()),
        onEvent: vi.fn(() => () => {}),
      },
      remoteRuntime: {
        getConnectionSnapshot: vi.fn(async () => ({
          connections: [],
          connectedCount: 0,
          updatedAt: Date.now(),
        })),
        onConnectionSnapshotChanged: vi.fn(() => () => {}),
        listTargets: vi.fn(async () => []),
        listDiscoveredMachines: vi.fn(async () => ({
          machines: [],
          diagnostics: [],
        })),
      },
      github: {
        getStatus: vi.fn(async () => ({
          tokenStored: false,
          patTokenStored: false,
          tokenDecryptionFailed: false,
          storageScope: "app",
          authSource: "none",
          repo: { owner: "acme", name: "ade", url: "https://github.com/acme/ade" },
          hasOrigin: true,
          userLogin: null,
          scopes: [],
          ghCliPath: null,
          ghAuthError: null,
          checkedAt: "2026-04-22T00:00:00.000Z",
          repoAccessOk: true,
          repoAccessError: null,
          connected: false,
        })),
        getRemoteStatus: vi.fn(async () => ({
          repo: { owner: "acme", name: "ade" },
          hasOrigin: true,
        })),
        onStatusChanged: vi.fn(() => () => {}),
      },
      zoom: {
        setLevel: vi.fn(),
        onCommand: vi.fn(() => () => {}),
      },
      lanes: { list: vi.fn(async () => []) },
      sessions: { list: vi.fn(async () => []) },
      agentChat: {
        list: vi.fn(async () => []),
        onEvent: vi.fn(() => () => {}),
      },
    } as any;
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    globalThis.window.localStorage.clear();
    // The window's tab strip memory lives in sessionStorage; one test's tabs
    // must not restore into the next.
    globalThis.window.sessionStorage.clear();
    if (originalAde === undefined) {
      delete (globalThis.window as any).ade;
    } else {
      globalThis.window.ade = originalAde;
    }
    if (originalWebClientMode === undefined) {
      delete globalThis.window.__adeWebClient;
    } else {
      globalThis.window.__adeWebClient = originalWebClientMode;
    }
    resetActivityStoreForTests();
    resetAppZoomCacheForTests();
    publishAccountStatus(SIGNED_OUT_ACCOUNT);
  });

  it("restores hosted project bindings before persisting the tab list", async () => {
    globalThis.window.__adeWebClient = true;
    const binding = {
      kind: "remote" as const,
      key: "remote:studio:project-1",
      targetId: "studio",
      runtimeName: "Mac Studio",
      projectId: "project-1",
      rootPath: "/srv/ade",
      displayName: "ADE",
    };
    let resolveSession!: (session: {
      windowId: number | null;
      project: null;
      binding: null;
      openProjectTabs: [];
      openProjectBindings: [typeof binding];
    }) => void;
    globalThis.window.ade.app.getWindowSession = vi.fn(() => new Promise((resolve) => {
      resolveSession = resolve;
    }));
    const persistBindings = vi.fn(async () => ({ openProjectBindings: [binding] }));
    globalThis.window.ade.app.setWindowProjectBindings = persistBindings;

    render(<TopBar hubRouteActive={true} />);

    expect(persistBindings).not.toHaveBeenCalled();
    await act(async () => {
      resolveSession({
        windowId: null,
        project: null,
        binding: null,
        openProjectTabs: [],
        openProjectBindings: [binding],
      });
    });

    await waitFor(() => {
      expect(useAppStore.getState().openRemoteProjectTabs).toEqual([binding]);
      expect(persistBindings).toHaveBeenCalledWith([binding]);
    });
  });

  it("evicts an active remote tab only after its fallback project opens", async () => {
    const binding = {
      kind: "remote" as const,
      key: "remote:studio:project-1",
      targetId: "studio",
      runtimeName: "Mac Studio",
      projectId: "project-1",
      rootPath: "/srv/ade/remote-app",
      displayName: "Remote App",
    };
    let resolveSwitch: () => void = () => {};
    const switchPending = new Promise<void>((resolve) => {
      resolveSwitch = resolve;
    });
    const switchProjectToPath = vi.fn(() => switchPending);
    (globalThis.window.ade.remoteRuntime.getConnectionSnapshot as any)
      .mockResolvedValue(makeRemoteConnectionSnapshot("studio"));
    useAppStore.setState({
      project: {
        rootPath: binding.rootPath,
        displayName: binding.displayName,
        baseRef: "main",
      },
      projectBinding: binding,
      projectHydrated: true,
      showWelcome: false,
      openRemoteProjectTabs: [binding],
      openProjectTabRoots: ["/Users/arul/ADE"],
      laneSelectionByProject: {
        [binding.key]: {
          laneId: "lane-1",
          sessionId: "session-1",
        },
      },
      switchProjectToPath,
    } as any);
    window.localStorage.setItem(
      `ade:project-route:${binding.key}`,
      "/work?sessionId=session-1",
    );

    render(<TopBar />);
    const remoteTab = await findProjectTab("remote:studio:project-1");
    fireEvent.click(within(remoteTab).getByTitle("Close project"));

    expect(switchProjectToPath).toHaveBeenCalledWith("/Users/arul/ADE");
    expect(
      useAppStore.getState().openRemoteProjectTabs.map((entry) => entry.key),
    ).toContain(binding.key);
    expect(
      useAppStore.getState().laneSelectionByProject[binding.key],
    ).toBeDefined();

    await act(async () => {
      resolveSwitch();
      await switchPending;
    });

    await waitFor(() => {
      expect(
        useAppStore.getState().openRemoteProjectTabs.map((entry) => entry.key),
      ).not.toContain(binding.key);
      expect(
        useAppStore.getState().laneSelectionByProject[binding.key],
      ).toBeUndefined();
    });
    expect(
      window.localStorage.getItem(`ade:project-route:${binding.key}`),
    ).toBeNull();
  });

  it("cancels target disconnect when the active tab cannot switch to its fallback", async () => {
    const binding = {
      kind: "remote" as const,
      key: "remote:studio:project-1",
      targetId: "studio",
      runtimeName: "Mac Studio",
      projectId: "project-1",
      rootPath: "/srv/ade/remote-app",
      displayName: "Remote App",
    };
    const snapshot = makeRemoteConnectionSnapshot("studio");
    const switchProjectToPath = vi.fn(async () => {
      throw new Error("fallback unavailable");
    });
    const disconnect = vi.fn(async () => undefined);
    (globalThis.window.ade.remoteRuntime.getConnectionSnapshot as any)
      .mockResolvedValue(snapshot);
    (globalThis.window.ade.remoteRuntime.listTargets as any)
      .mockResolvedValue([snapshot.connections[0]!.target]);
    globalThis.window.ade.remoteRuntime.disconnect = disconnect as any;
    useAppStore.setState({
      project: {
        rootPath: binding.rootPath,
        displayName: binding.displayName,
        baseRef: "main",
      },
      projectBinding: binding,
      projectHydrated: true,
      showWelcome: false,
      openRemoteProjectTabs: [binding],
      openProjectTabRoots: ["/Users/arul/ADE"],
      laneSelectionByProject: {
        [binding.key]: {
          laneId: "lane-1",
          sessionId: "session-1",
        },
      },
      switchProjectToPath,
    } as any);

    const confirm = vi.mocked(confirmDialog).mockResolvedValueOnce(true);

    renderTopBarWithRouter();
    act(() => openConnectionsPanel("machines"));
    // Disconnect lives in the connected machine's ⋯ menu.
    fireEvent.click(await screen.findByRole("button", { name: /^Actions for / }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Disconnect" }));

    await waitFor(() => {
      expect(switchProjectToPath).toHaveBeenCalledWith("/Users/arul/ADE");
    });
    expect(confirm).toHaveBeenLastCalledWith(expect.objectContaining({
      confirmLabel: "DISCONNECT",
      destructive: true,
    }));
    expect(disconnect).not.toHaveBeenCalled();
    expect(
      useAppStore.getState().openRemoteProjectTabs.map((entry) => entry.key),
    ).toContain(binding.key);
    expect(
      useAppStore.getState().laneSelectionByProject[binding.key],
    ).toBeDefined();
  });

  it("does not render the active remote project as a local project tab", async () => {
    const remoteBinding = {
      kind: "remote" as const,
      key: "remote:target-1:project-a",
      targetId: "target-1",
      runtimeName: "Mac Studio",
      projectId: "project-a",
      rootPath: "/Users/admin/Projects/perf pass",
      displayName: "perf pass",
    };
    (globalThis.window.ade.remoteRuntime.getConnectionSnapshot as any)
      .mockResolvedValue(makeRemoteConnectionSnapshot("target-1"));
    useAppStore.setState({
      project: {
        rootPath: remoteBinding.rootPath,
        displayName: remoteBinding.displayName,
        baseRef: "main",
      } as any,
      projectBinding: remoteBinding,
      openProjectTabRoots: [remoteBinding.rootPath],
    } as any);
    (globalThis.window.ade.app.getWindowSession as any).mockResolvedValueOnce({
      windowId: 1,
      project: null,
      binding: remoteBinding,
      openProjectTabs: [],
    });

    render(<TopBar />);

    await waitFor(() => {
      expect(projectTab("remote:target-1:project-a")).toBeTruthy();
      expect(projectTab("/Users/admin/Projects/perf pass")).toBeNull();
      expect(useAppStore.getState().openProjectTabRoots).toEqual([]);
    });
  });

  it("keeps a known local tab when a remote project has the same root path", async () => {
    const remoteBinding = {
      kind: "remote" as const,
      key: "remote:target-1:project-a",
      targetId: "target-1",
      runtimeName: "Mac Studio",
      projectId: "project-a",
      rootPath: "/Users/arul/Projects/perf pass",
      displayName: "perf pass",
    };
    (globalThis.window.ade.remoteRuntime.getConnectionSnapshot as any)
      .mockResolvedValue(makeRemoteConnectionSnapshot("target-1"));
    useAppStore.setState({
      project: {
        rootPath: remoteBinding.rootPath,
        displayName: remoteBinding.displayName,
        baseRef: "main",
      } as any,
      projectBinding: remoteBinding,
      projectInfoByRoot: {
        [remoteBinding.rootPath]: {
          rootPath: remoteBinding.rootPath,
          displayName: "Local perf pass",
          baseRef: "main",
        },
      },
      openProjectTabRoots: [remoteBinding.rootPath],
    } as any);

    render(<TopBar />);

    expect(
      await findProjectTab("remote:target-1:project-a"),
    ).toBeTruthy();
    expect(projectTab("/Users/arul/Projects/perf pass")).toBeTruthy();
    expect(useAppStore.getState().openProjectTabRoots).toEqual([
      remoteBinding.rootPath,
    ]);
  });

  it("keeps a different-path local tab when the project briefly goes null during a remote bind", async () => {
    // Repro of the disappearing-local-tab bug: binding a window to a remote
    // project emits projectChanged(null) and projectBindingChanged(remote) as
    // two separate IPC messages, so the renderer momentarily sees
    // project==null && !remoteBinding && showWelcome==true with no transition
    // in flight. That transient must NOT wipe the (different-path) local tab.
    (globalThis.window.ade.remoteRuntime.getConnectionSnapshot as any)
      .mockResolvedValue(makeRemoteConnectionSnapshot("target-1"));

    render(<TopBar />);

    // The active local project becomes a tab on mount.
    expect(await findProjectTab("/Users/arul/ADE")).toBeTruthy();
    expect(useAppStore.getState().openProjectTabRoots).toEqual(["/Users/arul/ADE"]);

    // Step 1: the transient projectChanged(null) lands (no transition).
    await act(async () => {
      useAppStore.setState({
        project: null,
        projectBinding: null,
        showWelcome: true,
        projectTransition: null,
      } as any);
    });
    expect(useAppStore.getState().openProjectTabRoots).toEqual(["/Users/arul/ADE"]);

    // Step 2: the remote binding (a DIFFERENT path) lands.
    const remoteBinding = {
      kind: "remote" as const,
      key: "remote:target-1:project-a",
      targetId: "target-1",
      runtimeName: "Mac Studio",
      projectId: "project-a",
      rootPath: "/srv/ade/remote-app",
      displayName: "Remote App",
    };
    await act(async () => {
      useAppStore.setState({
        project: {
          rootPath: remoteBinding.rootPath,
          displayName: remoteBinding.displayName,
          baseRef: "main",
        },
        projectBinding: remoteBinding,
        showWelcome: false,
      } as any);
    });

    // The different-path local tab survives, and the remote tab renders.
    expect(useAppStore.getState().openProjectTabRoots).toEqual(["/Users/arul/ADE"]);
    expect(projectTab("/Users/arul/ADE")).toBeTruthy();
    expect(
      await findProjectTab("remote:target-1:project-a"),
    ).toBeTruthy();
  });

  it("keeps existing local tabs when a remote-bound window restores with an empty tab snapshot", async () => {
    // Reload variant: a remote-bound window's main-process tab snapshot can be
    // momentarily empty (projectsForWindowTabs drops idle/evicted roots). The
    // restore must merge, not wipe, so a different-path local tab is preserved.
    const remoteBinding = {
      kind: "remote" as const,
      key: "remote:target-1:project-a",
      targetId: "target-1",
      runtimeName: "Mac Studio",
      projectId: "project-a",
      rootPath: "/srv/ade/remote-app",
      displayName: "Remote App",
    };
    (globalThis.window.ade.remoteRuntime.getConnectionSnapshot as any)
      .mockResolvedValue(makeRemoteConnectionSnapshot("target-1"));
    useAppStore.setState({
      project: {
        rootPath: remoteBinding.rootPath,
        displayName: remoteBinding.displayName,
        baseRef: "main",
      } as any,
      projectBinding: remoteBinding,
      projectInfoByRoot: {
        "/Users/arul/ADE": {
          rootPath: "/Users/arul/ADE",
          displayName: "ADE",
          baseRef: "main",
        },
      },
      openProjectTabRoots: ["/Users/arul/ADE"],
    } as any);
    (globalThis.window.ade.app.getWindowSession as any).mockResolvedValueOnce({
      windowId: 1,
      project: null,
      binding: remoteBinding,
      openProjectTabs: [],
    });

    render(<TopBar />);

    await waitFor(() => {
      expect(useAppStore.getState().openProjectTabRoots).toEqual(["/Users/arul/ADE"]);
    });
    expect(projectTab("/Users/arul/ADE")).toBeTruthy();
  });

  it("restores a local tab whose project was unloaded while the window sat on another machine", async () => {
    // The window's tab set keeps every root; only loaded projects come back in
    // `openProjectTabs`. A fresh renderer knows no local roots of its own.
    const remoteBinding = {
      kind: "remote" as const,
      key: "remote:target-1:project-a",
      targetId: "target-1",
      runtimeName: "Mac Studio",
      projectId: "project-a",
      rootPath: "/srv/ade/remote-app",
      displayName: "Remote App",
    };
    (globalThis.window.ade.remoteRuntime.getConnectionSnapshot as any)
      .mockResolvedValue(makeRemoteConnectionSnapshot("target-1"));
    useAppStore.setState({
      project: { rootPath: remoteBinding.rootPath, displayName: remoteBinding.displayName, baseRef: "main" } as any,
      projectBinding: remoteBinding,
      openProjectTabRoots: [],
    } as any);
    (globalThis.window.ade.app.getWindowSession as any).mockResolvedValueOnce({
      windowId: 1,
      project: null,
      binding: remoteBinding,
      openProjectTabs: [{ rootPath: "/Users/arul/Loaded", displayName: "Loaded", baseRef: "main" }],
      openProjectTabRoots: ["/Users/arul/Idle", "/Users/arul/Loaded"],
    });

    render(<TopBar />);

    await waitFor(() => {
      expect(useAppStore.getState().openProjectTabRoots).toEqual(["/Users/arul/Idle", "/Users/arul/Loaded"]);
    });
    expect(projectTab("/Users/arul/Idle")).toBeTruthy();
    expect(projectTab("/Users/arul/Loaded")).toBeTruthy();
  });

  it("ADE Web: a stopped computer's tab in front moves to ADE Cloud only when the open that held the front fails", async () => {
    (window as unknown as { __adeWebClient?: boolean }).__adeWebClient = true;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const solo = {
        projectId: "solo-s",
        rootPath: "/srv/solo",
        displayName: "solo",
        gitOriginUrl: "https://github.com/acme/solo",
        exists: true,
        catalogVisibility: "recent",
        lastOpenedAt: 1_700_000_000,
      };
      const studio = makeRemoteConnectionSnapshot("studio", "Mac Studio", { projects: [solo] }).connections[0]!;
      const studioAway = { ...studio, state: "connecting" };
      let emit: ((snapshot: unknown) => void) | null = null;
      (globalThis.window.ade.remoteRuntime.getConnectionSnapshot as any).mockResolvedValue({
        connections: [studio],
        connectedCount: 1,
        updatedAt: 1_700_000_000,
      });
      globalThis.window.ade.remoteRuntime.onConnectionSnapshotChanged = vi.fn((callback: (snapshot: unknown) => void) => {
        emit = callback;
        return () => {};
      }) as any;
      const soloOnStudio = {
        kind: "remote" as const,
        key: "remote:studio:solo-s",
        targetId: "studio",
        runtimeName: "Mac Studio",
        projectId: "solo-s",
        rootPath: "/srv/solo",
        displayName: "solo",
        gitOriginUrl: "https://github.com/acme/solo",
      };
      const switchRemoteProject = vi.fn(async (): Promise<unknown> => undefined);
      useAppStore.setState({
        project: { rootPath: soloOnStudio.rootPath, displayName: "solo", baseRef: "main" },
        projectBinding: soloOnStudio,
        openRemoteProjectTabs: [soloOnStudio],
        openProjectTabRoots: [],
        switchRemoteProject,
      } as any);

      renderTopBarWithRouter();
      await waitFor(() => expect(screen.getAllByText("solo").length).toBeGreaterThan(0));
      await waitFor(() => expect(emit).not.toBeNull());

      // Another project open is on its way when the computer stops.
      act(() => {
        useAppStore.setState({ projectTransition: { kind: "switching", rootPath: null, startedAtMs: Date.now() } } as any);
      });
      await act(async () => {
        emit!({ connections: [studioAway], connectedCount: 0, updatedAt: 1_700_000_001 });
      });
      await act(async () => {
        vi.advanceTimersByTime(3_500);
      });
      // The open in flight holds the front: the tab does not move yet.
      expect(switchRemoteProject).not.toHaveBeenCalled();

      // That open fails: the project in front is still the stopped one, so it comes forward on ADE Cloud.
      act(() => {
        useAppStore.setState({ projectTransition: null } as any);
      });
      await waitFor(() =>
        expect(switchRemoteProject).toHaveBeenCalledWith(
          ADE_CLOUD_MACHINE_ID,
          expect.any(String),
          { adeCloudProject: expect.objectContaining({ displayName: "solo", gitOriginUrl: "https://github.com/acme/solo" }) },
        ),
      );
    } finally {
      vi.useRealTimers();
      delete (window as unknown as { __adeWebClient?: boolean }).__adeWebClient;
    }
  });
});
