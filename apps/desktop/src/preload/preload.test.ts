import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../shared/ipc";
import {
  LOCAL_RUNTIME_EVENT_KEEPALIVE_POLL_MS,
  REMOTE_RUNTIME_EVENT_IDLE_POLL_MS,
} from "./pinnedRuntimeEvents";

describe("preload OAuth bridge", () => {
  beforeEach(() => {
    vi.resetModules();
    delete (globalThis as any).__adeBridge;
  });

  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("electron");
    delete (globalThis as any).__adeBridge;
  });

  /**
   * The window-capture bridge is GONE, not inert.
   *
   * `getSimulatorWindowState`, `listSimulatorWindowSources`,
   * `retainWindowParking`, `releaseWindowParking`, `revealSimulator` and
   * `openSystemSettings` described a picture of Simulator.app — which window,
   * whether it was minimized, which macOS privacy grant was missing. The
   * helper reads the framebuffer, so there is no window and no grant. The
   * three tests that lived here pinned the inert shims' return values; this
   * one pins their absence, which is the invariant that is left.
   */

describe("preload Apple device input routing", () => {
  beforeEach(() => {
    vi.resetModules();
    delete (globalThis as any).__adeBridge;
  });

  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("electron");
  });

  const mountBridge = async (invoke: ReturnType<typeof vi.fn>) => {
    const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
      (globalThis as any).__bridgeName = name;
      (globalThis as any).__adeBridge = value;
    });
    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on: vi.fn(), removeListener: vi.fn() },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));
    await import("./preload");
    return (globalThis as any).__adeBridge;
  };

  it("stamps every input this window sends as a person's", async () => {
    // Round 3, A2. Agents never come through the preload, so this is where a
    // human's tap stops looking like an agent's verification run — and stops
    // silently starting an MP4 nobody asked for.
    const actions: Array<{ action?: string; args?: Record<string, unknown> }> = [];
    const invoke = vi.fn(async (channel: string, arg?: unknown) => {
      if (channel === IPC.appGetWindowSession) {
        return {
          windowId: 1,
          project: { rootPath: "/repo", displayName: "Repo", baseRef: "main" },
          binding: { kind: "local", key: "local:/repo", rootPath: "/repo", displayName: "Repo" },
        };
      }
      if (channel === IPC.localRuntimeCallAction) {
        const request = (arg as { request?: { action?: string; args?: Record<string, unknown> } }).request;
        actions.push({ action: request?.action, args: request?.args });
        return { result: { ok: true } };
      }
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const bridge = await mountBridge(invoke);

    await bridge.iosSimulator.tap({ deviceUdid: "device-1", x: 10, y: 20 });
    await bridge.iosSimulator.typeText({ deviceUdid: "device-1", text: "hi" });
    await bridge.iosSimulator.drag({ deviceUdid: "device-1", startX: 1, startY: 2, endX: 3, endY: 4 });

    expect(actions.map((entry) => entry.action)).toEqual(["tap", "typeText", "drag"]);
    expect(actions.every((entry) => entry.args?.source === "user")).toBe(true);
  });

  it.each([true, false])("guards binding-callback mutations until a project switch settles (success=%s)", async (success) => {
    const binding = { kind: "local", key: "local:/original", rootPath: "/original", displayName: "Original" };
    let finishSwitch!: (result: unknown) => void;
    let failSwitch!: (error: Error) => void;
    const switchResult = new Promise((resolve, reject) => { finishSwitch = resolve; failSwitch = reject; });
    const mutations: string[] = [];
    const invoke = vi.fn(async (channel: string, payload?: any) => {
      if (channel === IPC.appGetWindowSession) return { windowId: 1, binding };
      if (channel === IPC.projectSwitchToPath) return switchResult;
      if (channel === IPC.localRuntimeCallAction) {
        mutations.push(payload.rootPath);
        return { result: { released: true } };
      }
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const bridge = await mountBridge(invoke);
    await bridge.app.getWindowSession();
    const callbackResults: Promise<unknown>[] = [];
    const unsubscribe = bridge.app.onProjectBindingChanged(() => {
      callbackResults.push(bridge.iosSimulator.shutdown({ laneId: "lane-1" }).catch((error: unknown) => error));
    });
    const switching = bridge.project.switchToPath("/next").catch((error: unknown) => error);
    expect(callbackResults).toHaveLength(1);
    expect(await callbackResults[0]).toBeInstanceOf(Error);
    expect(mutations).toEqual([]);
    if (success) finishSwitch({ rootPath: "/next", displayName: "Next", baseRef: "main" });
    else failSwitch(new Error("Open failed"));
    await switching;
    for (const result of callbackResults) expect(await result).toBeInstanceOf(Error);
    expect(mutations).toEqual([]);
    unsubscribe();
    // The guard is released after both a successful open and a rollback.
    await bridge.iosSimulator.shutdown({ laneId: "lane-1" });
    expect(mutations).toEqual([success ? "/next" : "/original"]);
  });
});

  it("rejects lane folder opens for remote project bindings before local lane IPC", async () => {
    const binding = {
      kind: "remote",
      key: "remote:target-1:project-1",
      targetId: "target-1",
      runtimeName: "Remote",
      projectId: "project-1",
      rootPath: "/remote/project",
      displayName: "Project",
    };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === IPC.appGetWindowSession) {
        return { windowId: 1, project: null, binding };
      }
      return undefined;
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
      (globalThis as any).__bridgeName = name;
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");

    const bridge = (globalThis as any).__adeBridge;
    await expect(bridge.lanes.openFolder({ laneId: "lane-1" })).rejects.toThrow(/remote lane folders/i);

    expect(invoke).toHaveBeenCalledWith(IPC.appGetWindowSession);
    expect(invoke).not.toHaveBeenCalledWith(IPC.lanesOpenFolder, { laneId: "lane-1" });
  });

  it("rejects local desktop path actions for remote project bindings before local IPC", async () => {
    const binding = {
      kind: "remote",
      key: "remote:target-1:project-1",
      targetId: "target-1",
      runtimeName: "Remote",
      projectId: "project-1",
      rootPath: "/remote/project",
      displayName: "Project",
    };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === IPC.appGetWindowSession) {
        return { windowId: 1, project: null, binding };
      }
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
      (globalThis as any).__bridgeName = name;
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");

    const bridge = (globalThis as any).__adeBridge;
    await expect(bridge.app.revealPath("/remote/project/file.txt")).rejects.toThrow(/remote project paths/i);
    await expect(bridge.app.openPath("/remote/project/file.txt")).rejects.toThrow(/remote project paths/i);
    await expect(bridge.app.getImageDataUrl("/remote/project/image.png")).rejects.toThrow(/remote project paths/i);
    await expect(bridge.app.writeClipboardImage("/remote/project/image.png")).rejects.toThrow(/remote project paths/i);
    await expect(
      bridge.app.openPathInEditor({
        rootPath: "/remote/project",
        relativePath: "file.txt",
        target: "cursor",
      }),
    ).rejects.toThrow(/remote project paths/i);

    expect(invoke).toHaveBeenCalledWith(IPC.appGetWindowSession);
    expect(invoke).not.toHaveBeenCalledWith(IPC.appRevealPath, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(IPC.appOpenPath, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(IPC.appGetImageDataUrl, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(IPC.appWriteClipboardImage, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(IPC.appOpenPathInEditor, expect.anything());
  });

  // Passwords & Secrets is the account's vault, read on the computer the
  // person is using: a window bound to another machine's project must not
  // send its reads, saves, imports or exports there.
  it("keeps Passwords & Secrets on this computer while a remote project is bound", async () => {
    const binding = {
      kind: "remote",
      key: "remote:target-1:project-1",
      targetId: "target-1",
      runtimeName: "Remote Mac",
      projectId: "project-1",
      rootPath: "/remote/project",
      displayName: "Project",
    };
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === IPC.appGetWindowSession) return { windowId: 1, project: null, binding };
      if (channel === IPC.passwordsCall) return { action: (payload as { action: string }).action };
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const exposeInMainWorld = vi.fn((_name: string, value: unknown) => {
      (globalThis as any).__adeBridge = value;
    });
    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on: vi.fn(), removeListener: vi.fn() },
      webFrame: { getZoomLevel: vi.fn(() => 0), setZoomLevel: vi.fn(), getZoomFactor: vi.fn(() => 1) },
    }));

    await import("./preload");
    const passwords = (globalThis as any).__adeBridge.passwords;
    await passwords.list({});
    await passwords.saveSecret({ name: "API_KEY", value: "local-value", projectScope: null });
    await passwords.importSecrets({ projectScope: null, entries: [{ name: "API_KEY", value: "local-value" }] });
    await passwords.exportSecrets({ projectScope: null });

    expect(invoke.mock.calls.filter(([channel]) => channel === IPC.passwordsCall).map(([, payload]) => (payload as { action: string }).action))
      .toEqual(["list", "saveSecret", "importSecrets", "exportSecrets"]);
    expect(invoke).not.toHaveBeenCalledWith(IPC.remoteRuntimeCallAction, expect.anything());
  });

  it.each([["local", "git"], ["remote", "git"], ["local", "file"], ["remote", "file"]])("drops a late %s %s read after switching projects", async (kind, domain) => {
    const binding = kind === "local"
      ? { kind: "local", key: "local:/a", rootPath: "/a", displayName: "A" }
      : { kind: "remote", key: "remote:target:project-a", rootPath: "/a", displayName: "A", targetId: "target", projectId: "project-a", runtimeName: "Remote" };
    const actionChannel = kind === "local" ? IPC.localRuntimeCallAction : IPC.remoteRuntimeCallAction;
    let resolveRead!: (value: unknown) => void;
    let readStarted!: () => void;
    const started = new Promise<void>((resolve) => { readStarted = resolve; });
    const response = new Promise((resolve) => { resolveRead = resolve; });
    const invoke = vi.fn(async (channel: string, _args?: unknown) => {
      if (channel === IPC.appGetWindowSession) return { binding };
      if (channel === actionChannel) { readStarted(); return response; }
      return undefined;
    });
    const on = vi.fn();
    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld: (_name: string, value: unknown) => { (globalThis as any).__adeBridge = value; } },
      ipcRenderer: { invoke, on, removeListener: vi.fn() },
      webFrame: { getZoomLevel: () => 0, setZoomLevel: vi.fn(), getZoomFactor: () => 1 },
    }));
    await import("./preload");
    const bridge = (globalThis as any).__adeBridge;
    bridge.app.onProjectBindingChanged(vi.fn());
    const read = domain === "file"
      ? bridge.files.quickOpen({ query: "src" })
      : bridge.git.getSyncStatus({ laneId: "lane-a" });
    const rejected = expect(read).rejects.toThrow(/Project is switching/);
    await started;
    const bindingListener = on.mock.calls.find(([channel]) => channel === IPC.appProjectBindingChanged)?.[1];
    bindingListener({}, { kind: "local", key: "local:/b", rootPath: "/b", displayName: "B" });
    resolveRead({ result: { laneId: "lane-a" } });
    await rejected;
    expect(invoke.mock.calls.filter(([channel]) => channel === actionChannel).map(([, args]) => kind === "local" ? (args as any).rootPath : (args as any).projectId)).toEqual([kind === "local" ? "/a" : "project-a"]);
  });

  it("does not let stale window-session refreshes overwrite a newer project binding", async () => {
    const oldLocalBinding = {
      kind: "local",
      key: "local:/old",
      rootPath: "/old",
      displayName: "Old",
    };
    const newerRemoteBinding = {
      kind: "remote",
      key: "remote:target-1:project-1",
      targetId: "target-1",
      runtimeName: "Remote",
      projectId: "project-1",
      rootPath: "/remote/project",
      displayName: "Project",
    };
    let resolveSession: (value: unknown) => void = () => {};
    const sessionPromise = new Promise((resolve) => {
      resolveSession = resolve;
    });
    const invoke = vi.fn(async (channel: string) => {
      if (channel === IPC.appGetWindowSession) return sessionPromise;
      if (channel === IPC.lanesOpenFolder) throw new Error("stale local IPC should not run");
      return undefined;
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
      (globalThis as any).__bridgeName = name;
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");

    const bridge = (globalThis as any).__adeBridge;
    bridge.app.onProjectBindingChanged(vi.fn());
    const openFolder = bridge.lanes.openFolder({ laneId: "lane-1" });

    expect(invoke).toHaveBeenCalledWith(IPC.appGetWindowSession);

    const bindingListener = on.mock.calls.find(([channel]) => channel === IPC.appProjectBindingChanged)?.[1];
    expect(typeof bindingListener).toBe("function");
    bindingListener({}, newerRemoteBinding);
    resolveSession({ windowId: 1, project: { rootPath: "/old", displayName: "Old" }, binding: oldLocalBinding });

    await expect(openFolder).rejects.toThrow(/remote lane folders/i);
    expect(invoke).not.toHaveBeenCalledWith(IPC.lanesOpenFolder, { laneId: "lane-1" });
  });

  it("surfaces local runtime action failures instead of falling back to in-process IPC", async () => {
    const binding = {
      kind: "local",
      key: "local:/repo",
      rootPath: "/repo",
      displayName: "Project",
    };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === IPC.appGetWindowSession) {
        return { windowId: 1, project: { rootPath: "/repo", displayName: "Project" }, binding };
      }
      if (channel === IPC.localRuntimeCallAction) {
        throw new Error(
          "Error invoking remote method 'ade.localRuntime.callAction': Error: IPC handler for 'ade.localRuntime.callAction' timed out after 30000ms (callId=286)",
        );
      }
      if (channel === IPC.lanesList) return [];
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
      (globalThis as any).__bridgeName = name;
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");

    const bridge = (globalThis as any).__adeBridge;
    await expect(bridge.lanes.list()).rejects.toThrow(/timed out after 30000ms/);

    expect(invoke).toHaveBeenCalledWith(IPC.localRuntimeCallAction, {
      rootPath: "/repo",
      request: { domain: "lane", action: "list", args: {} },
    });
    expect(invoke).not.toHaveBeenCalledWith(IPC.lanesList, {});
  });

  it("does not fall back chat create when local runtime callAction times out", async () => {
    const binding = {
      kind: "local",
      key: "local:/repo",
      rootPath: "/repo",
      displayName: "Project",
    };
    const created = { id: "chat-1", laneId: "lane-1", provider: "cursor", model: "composer-2.5-fast", modelId: "cursor/composer-2.5-fast" };
    const invoke = vi.fn(async (channel: string, arg?: unknown) => {
      if (channel === IPC.appGetWindowSession) {
        return { windowId: 1, project: { rootPath: "/repo", displayName: "Project" }, binding };
      }
      if (channel === IPC.localRuntimeCallAction) {
        const request = (arg as { request?: { domain?: string; action?: string } } | undefined)?.request;
        if (request?.domain === "chat" && request.action === "createSession") {
          throw new Error(
            "Error invoking remote method 'ade.localRuntime.callAction': Error: IPC handler for 'ade.localRuntime.callAction' timed out after 30000ms (callId=286)",
          );
        }
      }
      if (channel === IPC.agentChatCreate) return created;
      throw new Error(`unexpected IPC: ${channel} ${JSON.stringify(arg)}`);
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
      (globalThis as any).__bridgeName = name;
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");

    const bridge = (globalThis as any).__adeBridge;
    await expect(bridge.agentChat.create({
      laneId: "lane-1",
      provider: "cursor",
      model: "composer-2.5-fast",
      modelId: "cursor/composer-2.5-fast",
    })).rejects.toThrow(/timed out after 30000ms/);

    expect(invoke).toHaveBeenCalledWith(IPC.localRuntimeCallAction, {
      rootPath: "/repo",
      request: {
        domain: "chat",
        action: "createSession",
        args: expect.objectContaining({ laneId: "lane-1" }),
      },
    });
    expect(invoke).not.toHaveBeenCalledWith(IPC.agentChatCreate, expect.objectContaining({
      laneId: "lane-1",
      provider: "cursor",
    }));
  });

  it("does not fall back when the local runtime does not expose a new action yet", async () => {
    const binding = {
      kind: "local",
      key: "local:/repo",
      rootPath: "/repo",
      displayName: "Project",
    };
    const catalog = {
      generatedAt: "2026-05-18T18:00:00.000Z",
      stale: false,
      availableModelIds: [],
      models: [],
      providers: [],
      groups: [],
    };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === IPC.appGetWindowSession) {
        return { windowId: 1, project: { rootPath: "/repo", displayName: "Project" }, binding };
      }
      if (channel === IPC.localRuntimeCallAction) {
        throw new Error("Action 'chat.modelCatalog' is not callable.");
      }
      if (channel === IPC.agentChatModelCatalog) return catalog;
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
      (globalThis as any).__bridgeName = name;
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");

    const bridge = (globalThis as any).__adeBridge;
    await expect(bridge.agentChat.modelCatalog({ mode: "cached" })).rejects.toThrow(/not callable/);

    expect(invoke).toHaveBeenCalledWith(IPC.localRuntimeCallAction, {
      rootPath: "/repo",
      request: { domain: "chat", action: "modelCatalog", args: { mode: "cached" } },
    });
    expect(invoke).not.toHaveBeenCalledWith(IPC.agentChatModelCatalog, { mode: "cached" });
  });

  it("does not fall through to in-process PR branch import IPC when a bound local runtime action is missing", async () => {
    const binding = {
      kind: "local",
      key: "local:/repo",
      rootPath: "/repo",
      displayName: "Project",
    };
    const invoke = vi.fn(async (channel: string, arg?: unknown) => {
      if (channel === IPC.appGetWindowSession) {
        return { windowId: 1, project: { rootPath: "/repo", displayName: "Project" }, binding };
      }
      if (channel === IPC.localRuntimeCallAction) {
        const request = (arg as { request?: { domain?: string; action?: string } } | undefined)?.request;
        throw new Error(`Action '${request?.domain}.${request?.action}' is not callable.`);
      }
      if (channel === IPC.prsPreflightCreateLaneFromPrBranch || channel === IPC.prsCreateLaneFromPrBranch) {
        throw new Error("runtime-bound PR branch import should not call desktop PR IPC");
      }
      throw new Error(`unexpected IPC: ${channel} ${JSON.stringify(arg)}`);
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
      (globalThis as any).__bridgeName = name;
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");

    const bridge = (globalThis as any).__adeBridge;
    const args = { repoOwner: "owner", repoName: "repo", githubPrNumber: 12 };

    await expect(bridge.prs.preflightCreateLaneFromPrBranch(args)).rejects.toThrow("not callable");
    await expect(bridge.prs.createLaneFromPrBranch(args)).rejects.toThrow("not callable");

    expect(invoke).toHaveBeenCalledWith(IPC.localRuntimeCallAction, {
      rootPath: "/repo",
      request: { domain: "pr", action: "preflightCreateLaneFromPrBranch", args },
    });
    expect(invoke).toHaveBeenCalledWith(IPC.localRuntimeCallAction, {
      rootPath: "/repo",
      request: { domain: "pr", action: "createLaneFromPrBranch", args },
    });
    expect(invoke).not.toHaveBeenCalledWith(IPC.prsPreflightCreateLaneFromPrBranch, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(IPC.prsCreateLaneFromPrBranch, expect.anything());
  });

  it("drops an unknown-category event that arrives in a polled batch", async () => {
    // The polled path casts the batch rather than normalizing it, so the guard
    // on the PUSHED path does not cover it. Without the same filter here, the
    // poller simply walks around the door the push path closes.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-10T12:00:00.000Z"));
    try {
      const binding = {
        kind: "local",
        key: "local:/repo",
        rootPath: "/repo",
        displayName: "Project",
      };
      const conflictEvent = { type: "rebase-started", laneId: "lane-1", timestamp: "now" };
      const batch = {
        events: [
          {
            id: 1,
            timestamp: "2026-05-10T12:00:01.000Z",
            category: "not_a_category",
            payload: { type: "conflict_event", event: conflictEvent },
          },
          {
            id: 2,
            timestamp: "2026-05-10T12:00:02.000Z",
            category: "dag_mutation",
            payload: { type: "conflict_event", event: conflictEvent },
          },
        ],
        nextCursor: 2,
        hasMore: false,
        eventEpoch: "epoch-1",
      };
      let served = false;
      const invoke = vi.fn(async (channel: string) => {
        if (channel === IPC.appGetWindowSession) {
          return { windowId: 1, project: { rootPath: "/repo", displayName: "Project" }, binding };
        }
        if (channel === IPC.localRuntimeStreamEvents) {
          if (served) return { ...batch, events: [] };
          served = true;
          return batch;
        }
        throw new Error(`unexpected IPC: ${channel}`);
      });
      const exposeInMainWorld = vi.fn((_name: string, value: unknown) => {
        (globalThis as any).__adeBridge = value;
      });
      vi.doMock("electron", () => ({
        contextBridge: { exposeInMainWorld },
        ipcRenderer: { invoke, on: vi.fn(), removeListener: vi.fn() },
        webFrame: {
          getZoomLevel: vi.fn(() => 0),
          setZoomLevel: vi.fn(),
          getZoomFactor: vi.fn(() => 1),
        },
      }));

      await import("./preload");
      const bridge = (globalThis as any).__adeBridge;
      const conflicts = vi.fn();
      const stopConflicts = bridge.conflicts.onEvent(conflicts);
      // Subscribing to project state is what starts the poller.
      const stopPolling = bridge.project.onStateEvent(vi.fn());
      await vi.advanceTimersByTimeAsync(2_000);

      // The `dag_mutation` twin proves the batch was processed at all; the
      // unknown one carries the identical payload and must not arrive.
      expect(conflicts).toHaveBeenCalledTimes(1);
      expect(conflicts).toHaveBeenCalledWith(conflictEvent);
      stopConflicts();
      stopPolling();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps polling local runtime events after a stream timeout", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const binding = {
        kind: "local",
        key: "local:/repo",
        rootPath: "/repo",
        displayName: "Project",
      };
      const invoke = vi.fn(async (channel: string) => {
        if (channel === IPC.appGetWindowSession) {
          return { windowId: 1, project: { rootPath: "/repo", displayName: "Project" }, binding };
        }
        if (channel === IPC.localRuntimeStreamEvents) {
          throw new Error("Timed out waiting for remote ADE service method ade/actions/call.");
        }
        throw new Error(`unexpected IPC: ${channel}`);
      });
      const on = vi.fn();
      const removeListener = vi.fn();
      const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
        (globalThis as any).__bridgeName = name;
        (globalThis as any).__adeBridge = value;
      });

      vi.doMock("electron", () => ({
        contextBridge: { exposeInMainWorld },
        ipcRenderer: { invoke, on, removeListener },
        webFrame: {
          getZoomLevel: vi.fn(() => 0),
          setZoomLevel: vi.fn(),
          getZoomFactor: vi.fn(() => 1),
        },
      }));

      await import("./preload");

      const bridge = (globalThis as any).__adeBridge;
      const unsubscribe = bridge.project.onStateEvent(vi.fn());
      await vi.advanceTimersByTimeAsync(0);

      const streamCallCount = () =>
        invoke.mock.calls.filter(([channel]) => channel === IPC.localRuntimeStreamEvents).length;
      expect(streamCallCount()).toBe(1);
      expect(warn).toHaveBeenCalledWith(
        "ADE runtime event polling failed",
        expect.any(Error),
      );

      await vi.advanceTimersByTimeAsync(2_000);
      expect(streamCallCount()).toBe(2);

      unsubscribe();
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("switches event polling to the new runtime binding", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const localBinding = {
        kind: "local",
        key: "local:/repo",
        rootPath: "/repo",
        displayName: "Project",
      };
      const remoteBinding = {
        kind: "remote",
        key: "remote:target-1:project-1",
        targetId: "target-1",
        runtimeName: "Remote",
        projectId: "project-1",
        rootPath: "/remote/repo",
        displayName: "Project",
      };
      let binding: typeof localBinding | typeof remoteBinding = localBinding;
      const invoke = vi.fn(async (channel: string) => {
        if (channel === IPC.appGetWindowSession) {
          return { windowId: 1, project: { rootPath: "/repo", displayName: "Project" }, binding };
        }
        if (channel === IPC.localRuntimeStreamEvents) {
          throw new Error("Timed out waiting for remote ADE service method ade/actions/call.");
        }
        if (channel === IPC.remoteRuntimeStreamEvents) {
          return { events: [], nextCursor: 0, hasMore: false };
        }
        if (channel === IPC.remoteRuntimeGetConnectionSnapshot) {
          return { connections: [], connectedCount: 0, updatedAt: 1 };
        }
        throw new Error(`unexpected IPC: ${channel}`);
      });
      const on = vi.fn();
      const removeListener = vi.fn();
      const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
        (globalThis as any).__bridgeName = name;
        (globalThis as any).__adeBridge = value;
      });

      vi.doMock("electron", () => ({
        contextBridge: { exposeInMainWorld },
        ipcRenderer: { invoke, on, removeListener },
        webFrame: {
          getZoomLevel: vi.fn(() => 0),
          setZoomLevel: vi.fn(),
          getZoomFactor: vi.fn(() => 1),
        },
      }));

      await import("./preload");

      const bridge = (globalThis as any).__adeBridge;
      const unsubscribeState = bridge.project.onStateEvent(vi.fn());
      const unsubscribeBinding = bridge.app.onProjectBindingChanged(vi.fn());
      await vi.advanceTimersByTimeAsync(0);

      const localStreamCallCount = () =>
        invoke.mock.calls.filter(([channel]) => channel === IPC.localRuntimeStreamEvents).length;
      const remoteStreamCallCount = () =>
        invoke.mock.calls.filter(([channel]) => channel === IPC.remoteRuntimeStreamEvents).length;
      expect(localStreamCallCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(localStreamCallCount()).toBe(2);
      expect(remoteStreamCallCount()).toBe(0);

      const bindingListener = on.mock.calls.find(([channel]) => channel === IPC.appProjectBindingChanged)?.[1];
      expect(typeof bindingListener).toBe("function");
      binding = remoteBinding;
      bindingListener({}, remoteBinding);
      await vi.advanceTimersByTimeAsync(0);

      expect(remoteStreamCallCount()).toBe(1);

      unsubscribeBinding();
      unsubscribeState();
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("ignores stale stream errors after switching event polling bindings", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const localBinding = {
        kind: "local",
        key: "local:/repo",
        rootPath: "/repo",
        displayName: "Project",
      };
      const remoteBinding = {
        kind: "remote",
        key: "remote:target-1:project-1",
        targetId: "target-1",
        runtimeName: "Remote",
        projectId: "project-1",
        rootPath: "/remote/repo",
        displayName: "Project",
      };
      let binding: typeof localBinding | typeof remoteBinding = localBinding;
      let rejectLocalStream = (_error: Error): void => {
        throw new Error("local stream was not started");
      };
      const invoke = vi.fn(async (channel: string) => {
        if (channel === IPC.appGetWindowSession) {
          return { windowId: 1, project: { rootPath: "/repo", displayName: "Project" }, binding };
        }
        if (channel === IPC.localRuntimeStreamEvents) {
          return await new Promise((_resolve, reject) => {
            rejectLocalStream = reject;
          });
        }
        if (channel === IPC.remoteRuntimeStreamEvents) {
          return { events: [], nextCursor: 0, hasMore: false };
        }
        if (channel === IPC.remoteRuntimeGetConnectionSnapshot) {
          return { connections: [], connectedCount: 0, updatedAt: 1 };
        }
        throw new Error(`unexpected IPC: ${channel}`);
      });
      const on = vi.fn();
      const removeListener = vi.fn();
      const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
        (globalThis as any).__bridgeName = name;
        (globalThis as any).__adeBridge = value;
      });

      vi.doMock("electron", () => ({
        contextBridge: { exposeInMainWorld },
        ipcRenderer: { invoke, on, removeListener },
        webFrame: {
          getZoomLevel: vi.fn(() => 0),
          setZoomLevel: vi.fn(),
          getZoomFactor: vi.fn(() => 1),
        },
      }));

      await import("./preload");

      const bridge = (globalThis as any).__adeBridge;
      const unsubscribeState = bridge.project.onStateEvent(vi.fn());
      const unsubscribeBinding = bridge.app.onProjectBindingChanged(vi.fn());
      await vi.advanceTimersByTimeAsync(0);

      const localStreamCallCount = () =>
        invoke.mock.calls.filter(([channel]) => channel === IPC.localRuntimeStreamEvents).length;
      const remoteStreamCallCount = () =>
        invoke.mock.calls.filter(([channel]) => channel === IPC.remoteRuntimeStreamEvents).length;
      expect(localStreamCallCount()).toBe(1);
      expect(remoteStreamCallCount()).toBe(0);

      const bindingListener = on.mock.calls.find(([channel]) => channel === IPC.appProjectBindingChanged)?.[1];
      expect(typeof bindingListener).toBe("function");
      binding = remoteBinding;
      bindingListener({}, remoteBinding);
      rejectLocalStream?.(new Error("Local runtime project is not available for this window."));
      await vi.advanceTimersByTimeAsync(0);

      expect(warn).not.toHaveBeenCalled();
      expect(remoteStreamCallCount()).toBe(1);

      unsubscribeBinding();
      unsubscribeState();
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not fall back to local slash commands after a remote empty result", async () => {
    const binding = {
      kind: "remote",
      key: "remote:target-1:project-1",
      targetId: "target-1",
      runtimeName: "Remote",
      projectId: "project-1",
      rootPath: "/remote/project",
      displayName: "Project",
    };
    const input = { laneId: "lane-1", provider: "codex" };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === IPC.appGetWindowSession) {
        return { windowId: 1, project: null, binding };
      }
      if (channel === IPC.remoteRuntimeCallAction) {
        return { ok: true, domain: "chat", action: "getSlashCommands", result: [], statusHints: {} };
      }
      return undefined;
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
      (globalThis as any).__bridgeName = name;
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");

    const bridge = (globalThis as any).__adeBridge;
    await expect(bridge.agentChat.slashCommands(input)).resolves.toEqual([]);

    expect(invoke).toHaveBeenCalledWith(IPC.remoteRuntimeCallAction, {
      id: "target-1",
      projectId: "project-1",
      request: {
        domain: "chat",
        action: "getSlashCommands",
        args: input,
      },
    });
    expect(invoke).not.toHaveBeenCalledWith(IPC.agentChatSlashCommands, input);
  });

  it("does not fall back to a local PR lookup when remote open-in-GitHub misses", async () => {
    const binding = {
      kind: "remote",
      key: "remote:target-1:project-1",
      targetId: "target-1",
      runtimeName: "Remote",
      projectId: "project-1",
      rootPath: "/remote/project",
      displayName: "Project",
    };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === IPC.appGetWindowSession) {
        return { windowId: 1, project: null, binding };
      }
      if (channel === IPC.remoteRuntimeCallAction) {
        return { ok: true, domain: "pr", action: "listAll", result: [], statusHints: {} };
      }
      return undefined;
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
      (globalThis as any).__bridgeName = name;
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");

    const bridge = (globalThis as any).__adeBridge;
    await expect(bridge.prs.openInGitHub("pr-404")).rejects.toThrow(/Remote PR pr-404/);

    expect(invoke).toHaveBeenCalledWith(IPC.remoteRuntimeCallAction, {
      id: "target-1",
      projectId: "project-1",
      request: {
        domain: "pr",
        action: "listAll",
        args: {},
      },
    });
    expect(invoke).not.toHaveBeenCalledWith(IPC.prsOpenInGitHub, { prId: "pr-404" });
    expect(invoke).not.toHaveBeenCalledWith(IPC.appOpenExternal, expect.anything());
  });

  it("starts remote runtime event subscriptions without replaying buffered history", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-10T12:00:00.000Z"));
    try {
      const binding = {
        kind: "remote",
        key: "remote:target-1:project-1",
        targetId: "target-1",
        runtimeName: "Remote",
        projectId: "project-1",
        rootPath: "/remote/project",
        displayName: "Project",
      };
      const projectEvent = {
        type: "config-changed",
        at: "2026-05-10T11:55:00.000Z",
        filePath: "/remote/project/.ade/ade.yaml",
      };
      const invoke = vi.fn(async (channel: string) => {
        if (channel === IPC.appGetWindowSession) {
          return { windowId: 1, project: null, binding };
        }
        if (channel === IPC.remoteRuntimeStreamEvents) {
          return {
            events: [],
            nextCursor: 0,
            hasMore: false,
          };
        }
        return undefined;
      });
      const on = vi.fn();
      const removeListener = vi.fn();
      const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
        (globalThis as any).__bridgeName = name;
        (globalThis as any).__adeBridge = value;
      });

      vi.doMock("electron", () => ({
        contextBridge: { exposeInMainWorld },
        ipcRenderer: { invoke, on, removeListener },
        webFrame: {
          getZoomLevel: vi.fn(() => 0),
          setZoomLevel: vi.fn(),
          getZoomFactor: vi.fn(() => 1),
        },
      }));

      await import("./preload");

      const bridge = (globalThis as any).__adeBridge;
      const callback = vi.fn();
      const unsubscribe = bridge.project.onStateEvent(callback);

      await vi.advanceTimersByTimeAsync(0);

      expect(invoke).toHaveBeenCalledWith(IPC.remoteRuntimeStreamEvents, {
        id: "target-1",
        projectId: "project-1",
        request: { cursor: 0, limit: 100, replay: false },
      });
      expect(callback).not.toHaveBeenCalledWith(projectEvent);

      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
	  });

  /**
   * Every rebind performed in here — the lazy session read, a project switch, a
   * remote open, a disconnect — used to mutate the module's binding silently.
   * That binding decides which usage feed this window accepts and which runtime
   * answers its reads, so a renderer that was never told kept rendering the
   * previous runtime's answer until main happened to push a binding of its own,
   * which it does not do for the bindings established in here. It is published
   * once per logical rebind: main's push for the binding we already adopted is
   * not a second one.
   */
  it("publishes an in-preload rebind once and does not repeat it for main's push", async () => {
    const binding = {
      kind: "local",
      key: "local:/repo",
      rootPath: "/repo",
      displayName: "Project",
    };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === IPC.appGetWindowSession) {
        return { windowId: 1, project: { rootPath: "/repo", displayName: "Project" }, binding };
      }
      return undefined;
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
      (globalThis as any).__bridgeName = name;
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");

    const bridge = (globalThis as any).__adeBridge;
    const bindingChanged = vi.fn();
    const unsubscribeBinding = bridge.app.onProjectBindingChanged(bindingChanged);

    // The lazy in-preload path: nothing in main pushed anything, the window
    // simply read its own session.
    await bridge.app.getWindowSession();
    expect(bindingChanged).toHaveBeenCalledTimes(1);
    expect(bindingChanged).toHaveBeenCalledWith(binding);

    // Main publishes the same binding for the same rebind: already adopted.
    const bindingListener = on.mock.calls.find(
      ([channel]) => channel === IPC.appProjectBindingChanged,
    )?.[1];
    expect(typeof bindingListener).toBe("function");
    bindingListener({}, { ...binding });
    expect(bindingChanged).toHaveBeenCalledTimes(1);

    // A binding that really is different still gets through, exactly once.
    bindingListener({}, null);
    expect(bindingChanged).toHaveBeenCalledTimes(2);
    expect(bindingChanged).toHaveBeenLastCalledWith(null);

    unsubscribeBinding();
  });

  it("does not notify project binding listeners for same-binding event polling gaps", async () => {
    vi.useFakeTimers();
    try {
      const binding = {
        kind: "remote",
        key: "remote:target-1:project-1",
        targetId: "target-1",
        runtimeName: "Remote",
        projectId: "project-1",
        rootPath: "/remote/project",
        displayName: "Project",
      };
      const invoke = vi.fn(async (channel: string) => {
        if (channel === IPC.appGetWindowSession) {
          return { windowId: 1, project: null, binding };
        }
        if (channel === IPC.remoteRuntimeStreamEvents) {
          return {
            events: [],
            nextCursor: 42,
            hasMore: false,
            gap: true,
            eventEpoch: "epoch-a",
          };
        }
        return undefined;
      });
      const on = vi.fn();
      const removeListener = vi.fn();
      const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
        (globalThis as any).__bridgeName = name;
        (globalThis as any).__adeBridge = value;
      });

      vi.doMock("electron", () => ({
        contextBridge: { exposeInMainWorld },
        ipcRenderer: { invoke, on, removeListener },
        webFrame: {
          getZoomLevel: vi.fn(() => 0),
          setZoomLevel: vi.fn(),
          getZoomFactor: vi.fn(() => 1),
        },
      }));

      await import("./preload");

      const bridge = (globalThis as any).__adeBridge;
      const bindingChanged = vi.fn();
      const unsubscribeBinding = bridge.app.onProjectBindingChanged(bindingChanged);
      const unsubscribeEvents = bridge.project.onStateEvent(vi.fn());

      await vi.advanceTimersByTimeAsync(0);

      // The lazy session read discovers the binding this window was opened on,
      // and that IS a change from "unbound" — it is published exactly once.
      // What must not produce a second notification is the polling gap below:
      // the binding never moved, only the event cursor did.
      expect(bindingChanged).toHaveBeenCalledTimes(1);
      expect(bindingChanged).toHaveBeenCalledWith(binding);
      expect(invoke).toHaveBeenCalledWith(IPC.remoteRuntimeStreamEvents, {
        id: "target-1",
        projectId: "project-1",
        request: { cursor: 0, limit: 100, replay: false },
      });

      await vi.advanceTimersByTimeAsync(10_000);
      expect(bindingChanged).toHaveBeenCalledTimes(1);

      unsubscribeEvents();
      unsubscribeBinding();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops remote event polling after disconnecting the active remote target", async () => {
    vi.useFakeTimers();
    try {
      const binding = {
        kind: "remote",
        key: "remote:target-1:project-1",
        targetId: "target-1",
        runtimeName: "Remote",
        projectId: "project-1",
        rootPath: "/remote/project",
        displayName: "Project",
      };
      const streamRequests: unknown[] = [];
      const invoke = vi.fn(async (channel: string, arg?: unknown) => {
        if (channel === IPC.appGetWindowSession) {
          return { windowId: 1, project: null, binding };
        }
        if (channel === IPC.remoteRuntimeStreamEvents) {
          streamRequests.push(arg);
          return {
            events: [],
            nextCursor: 0,
            hasMore: false,
            eventEpoch: "epoch-a",
          };
        }
        if (channel === IPC.remoteRuntimeDisconnect) {
          return { disconnected: true };
        }
        return undefined;
      });
      const on = vi.fn();
      const removeListener = vi.fn();
      const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
        (globalThis as any).__bridgeName = name;
        (globalThis as any).__adeBridge = value;
      });

      vi.doMock("electron", () => ({
        contextBridge: { exposeInMainWorld },
        ipcRenderer: { invoke, on, removeListener },
        webFrame: {
          getZoomLevel: vi.fn(() => 0),
          setZoomLevel: vi.fn(),
          getZoomFactor: vi.fn(() => 1),
        },
      }));

      await import("./preload");

      const bridge = (globalThis as any).__adeBridge;
      const unsubscribe = bridge.project.onStateEvent(vi.fn());

      await vi.advanceTimersByTimeAsync(0);
      expect(streamRequests).toHaveLength(1);

      await expect(bridge.remoteRuntime.disconnect("target-1")).resolves.toEqual({
        disconnected: true,
      });
      expect(invoke).toHaveBeenCalledWith(IPC.remoteRuntimeDisconnect, {
        id: "target-1",
        manual: true,
      });

      await vi.advanceTimersByTimeAsync(20_000);
      expect(streamRequests).toHaveLength(1);

      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends nothing to a machine main reports as disconnected, and resumes when it connects", async () => {
    vi.useFakeTimers();
    try {
      const binding = {
        kind: "remote",
        key: "remote:target-1:project-1",
        targetId: "target-1",
        runtimeName: "Remote",
        projectId: "project-1",
        rootPath: "/remote/project",
        displayName: "Project",
      };
      const snapshot = (disconnected: boolean, updatedAt: number) => ({
        connections: [{ target: { id: "target-1" }, reconnectBlocked: disconnected ? "disconnected" : null }],
        connectedCount: 0,
        updatedAt,
      });
      const invoke = vi.fn(async (channel: string) => {
        if (channel === IPC.appGetWindowSession) return { windowId: 1, project: null, binding };
        if (channel === IPC.remoteRuntimeGetConnectionSnapshot) return snapshot(true, 1);
        if (channel === IPC.remoteRuntimeStreamEvents) return { events: [], nextCursor: 0, hasMore: false };
        if (channel === IPC.remoteRuntimeCallAction) return { result: "ok" };
        return undefined;
      });
      const on = vi.fn();
      vi.doMock("electron", () => ({
        contextBridge: {
          exposeInMainWorld: vi.fn((_name: string, value: unknown) => {
            (globalThis as any).__adeBridge = value;
          }),
        },
        ipcRenderer: { invoke, on, removeListener: vi.fn() },
        webFrame: { getZoomLevel: vi.fn(() => 0), setZoomLevel: vi.fn(), getZoomFactor: vi.fn(() => 1) },
      }));

      await import("./preload");
      const bridge = (globalThis as any).__adeBridge;
      const remoteCalls = () => invoke.mock.calls.filter(([channel]) =>
        channel === IPC.remoteRuntimeStreamEvents || channel === IPC.remoteRuntimeCallAction).length;
      const unsubscribe = bridge.project.onStateEvent(vi.fn());
      await vi.advanceTimersByTimeAsync(20_000);

      // Disconnected: the bound pump parks and a direct call is refused in
      // main's own words, without reaching main.
      await expect(
        bridge.remoteRuntime.callAction("target-1", "project-1", { domain: "project_config", action: "get" }),
      ).rejects.toThrow(
        "Error invoking remote method 'ade.remoteRuntime.callAction': Error: Remote machine was manually disconnected.",
      );
      expect(remoteCalls()).toBe(0);

      const pushSnapshot = on.mock.calls.find(([channel]) => channel === IPC.remoteRuntimeConnectionSnapshotChanged)?.[1];
      expect(typeof pushSnapshot).toBe("function");
      pushSnapshot({}, snapshot(false, 2));
      await vi.advanceTimersByTimeAsync(0);
      expect(invoke.mock.calls.some(([channel]) => channel === IPC.remoteRuntimeStreamEvents)).toBe(true);

      // An older snapshot that arrives late does not undo the newer one.
      pushSnapshot({}, snapshot(true, 1));
      await expect(
        bridge.remoteRuntime.callAction("target-1", "project-1", { domain: "project_config", action: "get" }),
      ).resolves.toEqual({ result: "ok" });

      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops stale remote runtime catch-up when the project binding changes mid-poll", async () => {
    vi.useFakeTimers();
    try {
      const firstBinding = {
        kind: "remote",
        key: "remote:target-1:project-1",
        targetId: "target-1",
        runtimeName: "Remote",
        projectId: "project-1",
        rootPath: "/remote/project",
        displayName: "Project",
      };
      const secondBinding = {
        kind: "remote",
        key: "remote:target-2:project-2",
        targetId: "target-2",
        runtimeName: "Studio",
        projectId: "project-2",
        rootPath: "/studio/project",
        displayName: "Studio project",
      };
      let binding = firstBinding;
      let resolveFirstStream!: (value: {
        events: unknown[];
        nextCursor: number;
        hasMore: boolean;
        eventEpoch: string;
      }) => void;
      const firstStream = new Promise<{
        events: unknown[];
        nextCursor: number;
        hasMore: boolean;
        eventEpoch: string;
      }>((resolve) => {
        resolveFirstStream = resolve;
      });
      const projectEvent = {
        type: "config-changed",
        at: "2026-05-10T11:55:00.000Z",
        filePath: "/remote/project/.ade/ade.yaml",
      };
      const streamRequests: unknown[] = [];
      const invoke = vi.fn(async (channel: string, arg?: unknown) => {
        if (channel === IPC.appGetWindowSession) {
          return { windowId: 1, project: null, binding };
        }
        if (channel === IPC.remoteRuntimeStreamEvents) {
          streamRequests.push(arg);
          if (streamRequests.length === 1) return firstStream;
          return { events: [], nextCursor: 0, hasMore: false, eventEpoch: "epoch-2" };
        }
        return undefined;
      });
      const on = vi.fn();
      const removeListener = vi.fn();
      const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
        (globalThis as any).__bridgeName = name;
        (globalThis as any).__adeBridge = value;
      });

      vi.doMock("electron", () => ({
        contextBridge: { exposeInMainWorld },
        ipcRenderer: { invoke, on, removeListener },
        webFrame: {
          getZoomLevel: vi.fn(() => 0),
          setZoomLevel: vi.fn(),
          getZoomFactor: vi.fn(() => 1),
        },
      }));

      await import("./preload");

      const bridge = (globalThis as any).__adeBridge;
      const callback = vi.fn();
      const unsubscribe = bridge.project.onStateEvent(callback);
      const unsubscribeBinding = bridge.app.onProjectBindingChanged(vi.fn());
      await vi.advanceTimersByTimeAsync(0);

      expect(streamRequests).toHaveLength(1);
      const bindingListener = on.mock.calls.find(
        ([channel]) => channel === IPC.appProjectBindingChanged,
      )?.[1];
      expect(typeof bindingListener).toBe("function");
      binding = secondBinding;
      bindingListener({}, secondBinding);
      resolveFirstStream({
        events: [
          {
            id: 1,
            timestamp: "2026-05-10T11:55:00.000Z",
            category: "runtime",
            payload: { type: "project_state_event", event: projectEvent },
          },
        ],
        nextCursor: 1,
        hasMore: false,
        eventEpoch: "epoch-1",
      });
      await vi.runOnlyPendingTimersAsync();

      expect(callback).not.toHaveBeenCalled();
      expect(streamRequests).toHaveLength(2);
      expect(streamRequests[1]).toEqual({
        id: "target-2",
        projectId: "project-2",
        request: { cursor: 0, limit: 100, replay: false },
      });

      unsubscribeBinding();
      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets the remote runtime event cursor when the runtime event epoch changes", async () => {
    vi.useFakeTimers();
    try {
      const binding = {
        kind: "remote",
        key: "remote:target-1:project-1",
        targetId: "target-1",
        runtimeName: "Remote",
        projectId: "project-1",
        rootPath: "/remote/project",
        displayName: "Project",
      };
      const oldEvent = {
        type: "config-changed",
        at: "2026-05-10T11:55:00.000Z",
        filePath: "/remote/project/.ade/ade.yaml",
      };
      const newEvent = {
        type: "config-changed",
        at: "2026-05-10T12:05:00.000Z",
        filePath: "/remote/project/.ade/local.yaml",
      };
      const streamRequests: unknown[] = [];
      const invoke = vi.fn(async (channel: string, arg?: unknown) => {
        if (channel === IPC.appGetWindowSession) {
          return { windowId: 1, project: null, binding };
        }
        if (channel === IPC.remoteRuntimeStreamEvents) {
          streamRequests.push(arg);
          if (streamRequests.length === 1) {
            return {
              events: [
                {
                  id: 12,
                  timestamp: "2026-05-10T11:55:00.000Z",
                  category: "runtime",
                  payload: { type: "project_state_event", event: oldEvent },
                },
              ],
              nextCursor: 12,
              hasMore: false,
              eventEpoch: "epoch-a",
            };
          }
          if (streamRequests.length === 2) {
            return {
              events: [],
              nextCursor: 12,
              hasMore: false,
              eventEpoch: "epoch-b",
            };
          }
          return {
            events: [
              {
                id: 1,
                timestamp: "2026-05-10T12:05:00.000Z",
                category: "runtime",
                payload: { type: "project_state_event", event: newEvent },
              },
            ],
            nextCursor: 1,
            hasMore: false,
            eventEpoch: "epoch-b",
          };
        }
        return undefined;
      });
      const on = vi.fn();
      const removeListener = vi.fn();
      const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
        (globalThis as any).__bridgeName = name;
        (globalThis as any).__adeBridge = value;
      });

      vi.doMock("electron", () => ({
        contextBridge: { exposeInMainWorld },
        ipcRenderer: { invoke, on, removeListener },
        webFrame: {
          getZoomLevel: vi.fn(() => 0),
          setZoomLevel: vi.fn(),
          getZoomFactor: vi.fn(() => 1),
        },
      }));

      await import("./preload");

      const bridge = (globalThis as any).__adeBridge;
      const callback = vi.fn();
      const unsubscribe = bridge.project.onStateEvent(callback);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(750);
      await vi.runOnlyPendingTimersAsync();

      expect(streamRequests).toEqual([
        {
          id: "target-1",
          projectId: "project-1",
          request: { cursor: 0, limit: 100, replay: false },
        },
        {
          id: "target-1",
          projectId: "project-1",
          request: { cursor: 12, limit: 100 },
        },
        {
          id: "target-1",
          projectId: "project-1",
          request: { cursor: 0, limit: 100, replay: false },
        },
      ]);
      expect(callback).toHaveBeenCalledWith(oldEvent);
      expect(callback).toHaveBeenCalledWith(newEvent);

      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets a stale nonzero cursor when a runtime first reports an event epoch", async () => {
    vi.useFakeTimers();
    try {
      const binding = {
        kind: "remote",
        key: "remote:target-1:project-1",
        targetId: "target-1",
        runtimeName: "Remote",
        projectId: "project-1",
        rootPath: "/remote/project",
        displayName: "Project",
      };
      const oldEvent = {
        type: "config-changed",
        at: "2026-05-10T11:55:00.000Z",
        filePath: "/remote/project/.ade/ade.yaml",
      };
      const newEvent = {
        type: "config-changed",
        at: "2026-05-10T12:05:00.000Z",
        filePath: "/remote/project/.ade/local.yaml",
      };
      const streamRequests: unknown[] = [];
      const invoke = vi.fn(async (channel: string, arg?: unknown) => {
        if (channel === IPC.appGetWindowSession) {
          return { windowId: 1, project: null, binding };
        }
        if (channel === IPC.remoteRuntimeStreamEvents) {
          streamRequests.push(arg);
          if (streamRequests.length === 1) {
            return {
              events: [
                {
                  id: 12,
                  timestamp: "2026-05-10T11:55:00.000Z",
                  category: "runtime",
                  payload: { type: "project_state_event", event: oldEvent },
                },
              ],
              nextCursor: 12,
              hasMore: false,
            };
          }
          if (streamRequests.length === 2) {
            return {
              events: [],
              nextCursor: 12,
              hasMore: false,
              eventEpoch: "epoch-a",
            };
          }
          return {
            events: [
              {
                id: 1,
                timestamp: "2026-05-10T12:05:00.000Z",
                category: "runtime",
                payload: { type: "project_state_event", event: newEvent },
              },
            ],
            nextCursor: 1,
            hasMore: false,
            eventEpoch: "epoch-a",
          };
        }
        return undefined;
      });
      const on = vi.fn();
      const removeListener = vi.fn();
      const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
        (globalThis as any).__bridgeName = name;
        (globalThis as any).__adeBridge = value;
      });

      vi.doMock("electron", () => ({
        contextBridge: { exposeInMainWorld },
        ipcRenderer: { invoke, on, removeListener },
        webFrame: {
          getZoomLevel: vi.fn(() => 0),
          setZoomLevel: vi.fn(),
          getZoomFactor: vi.fn(() => 1),
        },
      }));

      await import("./preload");

      const bridge = (globalThis as any).__adeBridge;
      const callback = vi.fn();
      const unsubscribe = bridge.project.onStateEvent(callback);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(750);
      await vi.runOnlyPendingTimersAsync();

      expect(streamRequests).toEqual([
        {
          id: "target-1",
          projectId: "project-1",
          request: { cursor: 0, limit: 100, replay: false },
        },
        {
          id: "target-1",
          projectId: "project-1",
          request: { cursor: 12, limit: 100 },
        },
        {
          id: "target-1",
          projectId: "project-1",
          request: { cursor: 0, limit: 100, replay: false },
        },
      ]);
      expect(callback).toHaveBeenCalledWith(oldEvent);
      expect(callback).toHaveBeenCalledWith(newEvent);

      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  it("blocks chat actions while a project switch is in flight", async () => {
    let resolveSwitch!: (project: unknown) => void;
    const switchPromise = new Promise((resolve) => {
      resolveSwitch = resolve;
    });
    const invoke = vi.fn(async (channel: string) => {
      if (channel === IPC.projectSwitchToPath) {
        return switchPromise;
      }
      if (channel === IPC.appGetWindowSession) {
        return {
          windowId: 1,
          project: { rootPath: "/old", displayName: "Old", baseRef: "main" },
          binding: {
            kind: "local",
            key: "local:/old",
            rootPath: "/old",
            displayName: "Old",
          },
        };
      }
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
      (globalThis as any).__bridgeName = name;
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");

    const bridge = (globalThis as any).__adeBridge;
    const pendingSwitch = bridge.project.switchToPath("/next");
    await expect(
      bridge.agentChat.send({ sessionId: "session-1", text: "hello" }),
    ).rejects.toThrow(/Project is switching/i);
    await expect(
      bridge.agentChat.createScheduledWork({
        sessionId: "session-1",
        prompt: "Post the status update",
        cron: "0 9 * * 1-5",
      }),
    ).rejects.toThrow(/Project is switching/i);
    await expect(
      bridge.agentChat.setScheduledWorkPaused({
        sessionId: "session-1",
        paused: true,
      }),
    ).rejects.toThrow(/Project is switching/i);
    await expect(
      bridge.agentChat.restoreCancelledQueue({
        sessionId: "session-1",
        recoveryId: "recovery-1",
      }),
    ).rejects.toThrow(/Project is switching/i);

    expect(invoke).toHaveBeenCalledWith(IPC.projectSwitchToPath, { rootPath: "/next" });
    expect(invoke).not.toHaveBeenCalledWith(IPC.appGetWindowSession);
    expect(invoke).not.toHaveBeenCalledWith(IPC.agentChatSend, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(IPC.agentChatCreateScheduledWork, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(IPC.agentChatSetScheduledWorkPaused, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(IPC.agentChatRestoreCancelledQueue, expect.anything());

    resolveSwitch({ rootPath: "/next", displayName: "Next", baseRef: "main" });
    await pendingSwitch;
  });

  it("reports chat history as unavailable instead of asking the local service for a remote session", async () => {
    const remoteBinding = {
      kind: "remote",
      key: "remote:target-1:project-2",
      targetId: "target-1",
      runtimeName: "Remote",
      projectId: "project-2",
      rootPath: "/remote/repo",
      displayName: "Remote Project",
    };
    let resolveOpen!: (binding: unknown) => void;
    const openPromise = new Promise((resolve) => {
      resolveOpen = resolve;
    });
    let resolveClose!: () => void;
    const closePromise = new Promise<void>((resolve) => {
      resolveClose = resolve;
    });
    const invoke = vi.fn(async (channel: string) => {
      if (channel === IPC.remoteRuntimeOpenProject) return openPromise;
      if (channel === IPC.projectCloseCurrent) return closePromise;
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
      (globalThis as any).__bridgeName = name;
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");

    const bridge = (globalThis as any).__adeBridge;

    // Switching TO a remote project: the binding is transiently null, so the
    // in-flight remote open is what identifies the runtime as remote.
    const pendingOpen = bridge.remoteRuntime.openProject("target-1", "project-2");
    await expect(
      bridge.agentChat.getEventHistory({ sessionId: "remote-session" }),
    ).resolves.toEqual({
      sessionId: "remote-session",
      events: [],
      truncated: false,
      transcriptTruncated: false,
      windowTruncated: false,
      sessionFound: false,
      hasOlderHistory: false,
      unavailable: true,
    });
    await expect(
      bridge.agentChat.getEventHistoryPage({
        sessionId: "remote-session",
        beforeOffset: 4_096,
      }),
    ).resolves.toEqual({
      sessionId: "remote-session",
      events: [],
      startOffset: 4_096,
      hasMore: false,
      sessionFound: false,
      unavailable: true,
    });

    resolveOpen(remoteBinding);
    await pendingOpen;

    // Switching AWAY from a remote project: the binding is nulled before the
    // transition starts, so the remembered binding kind is the only signal.
    const pendingClose = bridge.project.closeCurrent();
    const snapshot = await bridge.agentChat.getEventHistory({
      sessionId: "remote-session",
    });
    expect(snapshot.unavailable).toBe(true);
    expect(snapshot.sessionFound).toBe(false);

    expect(invoke).not.toHaveBeenCalledWith(
      IPC.agentChatGetEventHistory,
      expect.anything(),
    );
    expect(invoke).not.toHaveBeenCalledWith(
      IPC.agentChatGetEventHistoryPage,
      expect.anything(),
    );

    resolveClose();
    await pendingClose;
  });

  it("stops reporting chat history as unavailable once the remote project has been closed", async () => {
    // Regression: the remembered runtime kind used to be sticky to the last
    // NON-NULL binding, so a window that had closed a remote project kept
    // answering "remote" forever. Every later local transition then reported
    // `unavailable: true` for projectless/machine-tab chats the local service
    // can legitimately serve.
    const remoteBinding = {
      kind: "remote",
      key: "remote:target-1:project-2",
      targetId: "target-1",
      runtimeName: "Remote",
      projectId: "project-2",
      rootPath: "/remote/repo",
      displayName: "Remote Project",
    };
    const localSnapshot = {
      sessionId: "local-session",
      events: [],
      truncated: false,
      sessionFound: false,
    };
    let resolveOpenRepo!: (project: unknown) => void;
    const openRepoPromise = new Promise((resolve) => {
      resolveOpenRepo = resolve;
    });
    const invoke = vi.fn(async (channel: string) => {
      if (channel === IPC.remoteRuntimeOpenProject) return remoteBinding;
      if (channel === IPC.projectCloseCurrent) return undefined;
      if (channel === IPC.projectOpenRepo) return openRepoPromise;
      if (channel === IPC.agentChatGetEventHistory) return localSnapshot;
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
      (globalThis as any).__bridgeName = name;
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");

    const bridge = (globalThis as any).__adeBridge;
    await bridge.remoteRuntime.openProject("target-1", "project-2");
    await bridge.project.closeCurrent();

    // The window is projectless now. Opening a LOCAL repo must not inherit the
    // closed remote runtime: the local service is the right answer here.
    const pendingOpenRepo = bridge.project.openRepo({ rootPath: "/local/repo" });
    await expect(
      bridge.agentChat.getEventHistory({ sessionId: "local-session" }),
    ).resolves.toEqual(localSnapshot);
    expect(invoke).toHaveBeenCalledWith(IPC.agentChatGetEventHistory, {
      sessionId: "local-session",
    });

    resolveOpenRepo({ rootPath: "/local/repo", displayName: "Repo", baseRef: "main" });
    await pendingOpenRepo;
  });

  it("still falls back to the local chat history service during a local project switch", async () => {
    const localSnapshot = {
      sessionId: "local-session",
      events: [],
      truncated: false,
      sessionFound: false,
    };
    let resolveSwitch!: (project: unknown) => void;
    const switchPromise = new Promise((resolve) => {
      resolveSwitch = resolve;
    });
    const invoke = vi.fn(async (channel: string) => {
      if (channel === IPC.projectSwitchToPath) return switchPromise;
      if (channel === IPC.agentChatGetEventHistory) return localSnapshot;
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
      (globalThis as any).__bridgeName = name;
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");

    const bridge = (globalThis as any).__adeBridge;
    const pendingSwitch = bridge.project.switchToPath("/next");
    await expect(
      bridge.agentChat.getEventHistory({ sessionId: "local-session" }),
    ).resolves.toEqual(localSnapshot);
    expect(invoke).toHaveBeenCalledWith(IPC.agentChatGetEventHistory, {
      sessionId: "local-session",
    });

    resolveSwitch({ rootPath: "/next", displayName: "Next", baseRef: "main" });
    await pendingSwitch;
  });

  it("blocks mutating local file actions while a project switch is in flight", async () => {
    let resolveSwitch!: (project: unknown) => void;
    const switchPromise = new Promise((resolve) => {
      resolveSwitch = resolve;
    });
    const invoke = vi.fn(async (channel: string) => {
      if (channel === IPC.projectSwitchToPath) {
        return switchPromise;
      }
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
      (globalThis as any).__bridgeName = name;
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");

    const bridge = (globalThis as any).__adeBridge;
    const pendingSwitch = bridge.project.switchToPath("/next");

    await expect(
      bridge.files.writeText({ workspaceId: "primary", path: "src/app.ts", text: "next" }),
    ).rejects.toThrow(/Project is switching/i);

    expect(invoke).toHaveBeenCalledWith(IPC.projectSwitchToPath, { rootPath: "/next" });
    expect(invoke).not.toHaveBeenCalledWith(IPC.filesWriteText, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(IPC.localRuntimeCallAction, expect.anything());

    resolveSwitch({ rootPath: "/next", displayName: "Next", baseRef: "main" });
    await pendingSwitch;
  });

  it("holds a private drafts read until a project switch ends, and refuses draft writes during it", async () => {
    let resolveSwitch!: (project: unknown) => void;
    const switchPromise = new Promise((resolve) => {
      resolveSwitch = resolve;
    });
    const runtimeCalls: Array<{ rootPath?: string; action?: string }> = [];
    const invoke = vi.fn(async (channel: string, arg?: unknown) => {
      if (channel === IPC.projectSwitchToPath) return switchPromise;
      if (channel === IPC.localRuntimeCallAction) {
        const request = arg as { rootPath?: string; request?: { action?: string } };
        runtimeCalls.push({ rootPath: request.rootPath, action: request.request?.action });
        return { result: [] };
      }
      if (channel === IPC.appGetWindowSession) {
        return {
          windowId: 1,
          project: { rootPath: "/next", displayName: "Next", baseRef: "main" },
          binding: { kind: "local", key: "local:/next", rootPath: "/next", displayName: "Next" },
        };
      }
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
      (globalThis as any).__bridgeName = name;
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");

    const bridge = (globalThis as any).__adeBridge;
    const pendingSwitch = bridge.project.switchToPath("/next");

    let listSettled = false;
    const pendingList = bridge.agentChat.drafts.list().finally(() => {
      listSettled = true;
    });
    await expect(bridge.agentChat.drafts.create({ text: "Keep this private" })).rejects.toThrow(/Project is switching/i);
    await expect(bridge.agentChat.drafts.delete({ id: "stash-1" })).rejects.toThrow(/Project is switching/i);
    expect(listSettled).toBe(false);
    expect(runtimeCalls).toEqual([]);
    // Never the window's own process database: drafts belong to the chat's host.
    expect(invoke).not.toHaveBeenCalledWith(IPC.agentChatDraftsList);
    expect(invoke).not.toHaveBeenCalledWith(IPC.agentChatDraftsCreate, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(IPC.agentChatDraftsDelete, expect.anything());

    resolveSwitch({ rootPath: "/next", displayName: "Next", baseRef: "main" });
    await pendingSwitch;
    await expect(pendingList).resolves.toEqual([]);
    expect(runtimeCalls).toEqual([{ rootPath: "/next", action: "listDrafts" }]);
    expect(invoke).not.toHaveBeenCalledWith(IPC.agentChatDraftsList);
  });

  it("fails a private drafts read with the switching error when a project switch never ends", async () => {
    vi.useFakeTimers();
    try {
      const invoke = vi.fn(async (channel: string) => {
        // A switch that hangs: the read must not wait on it forever.
        if (channel === IPC.projectSwitchToPath) return new Promise(() => {});
        throw new Error(`unexpected IPC: ${channel}`);
      });
      const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
        (globalThis as any).__bridgeName = name;
        (globalThis as any).__adeBridge = value;
      });
      vi.doMock("electron", () => ({
        contextBridge: { exposeInMainWorld },
        ipcRenderer: { invoke, on: vi.fn(), removeListener: vi.fn() },
        webFrame: {
          getZoomLevel: vi.fn(() => 0),
          setZoomLevel: vi.fn(),
          getZoomFactor: vi.fn(() => 1),
        },
      }));

      await import("./preload");
      const bridge = (globalThis as any).__adeBridge;
      void bridge.project.switchToPath("/next");

      const pendingList = bridge.agentChat.drafts.list();
      const outcome = expect(pendingList).rejects.toThrow(/Project is switching.*reading project state/i);
      await vi.advanceTimersByTimeAsync(59_000);
      let settled = false;
      void pendingList.then(() => { settled = true; }, () => { settled = true; });
      await Promise.resolve();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      await outcome;
      expect(invoke).not.toHaveBeenCalledWith(IPC.agentChatDraftsList);
    } finally {
      vi.useRealTimers();
    }
  });

  it("routes local runtime reads to the target project while a project switch is in flight", async () => {
    let resolveSwitch!: (project: unknown) => void;
    const switchPromise = new Promise((resolve) => {
      resolveSwitch = resolve;
    });
    const localRuntimeRoots: string[] = [];
    const localRuntimeRequests: Array<{ domain?: string; action?: string }> = [];
    const invoke = vi.fn(async (channel: string, arg?: unknown) => {
      if (channel === IPC.projectSwitchToPath) {
        return switchPromise;
      }
      if (channel === IPC.localRuntimeCallAction) {
        const request = arg as {
          rootPath?: string;
          request?: { domain?: string; action?: string };
        };
        localRuntimeRoots.push(request.rootPath ?? "");
        localRuntimeRequests.push({
          domain: request.request?.domain,
          action: request.request?.action,
        });
        return { result: [] };
      }
      if (channel === IPC.appGetWindowSession) {
        return {
          windowId: 1,
          project: { rootPath: "/old", displayName: "Old", baseRef: "main" },
          binding: {
            kind: "local",
            key: "local:/old",
            rootPath: "/old",
            displayName: "Old",
          },
        };
      }
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
      (globalThis as any).__bridgeName = name;
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");

    const bridge = (globalThis as any).__adeBridge;
    const pendingSwitch = bridge.project.switchToPath("/next");

    await expect(bridge.lanes.list()).resolves.toEqual([]);
    await expect(bridge.iosSimulator.resolvePreviewMatch({ projectRoot: "/next" })).resolves.toEqual([]);
    // A read whose name says nothing about reading: the simulator picker's list.
    await expect(bridge.iosSimulator.deviceList({ installed: true })).resolves.toEqual([]);
    expect(invoke).not.toHaveBeenCalledWith(IPC.lanesList, expect.anything());
    expect(localRuntimeRoots).toEqual(["/next", "/next", "/next"]);
    expect(localRuntimeRequests).toEqual([
      { domain: "lane", action: "list" },
      { domain: "ios_simulator", action: "resolvePreviewMatch" },
      { domain: "ios_simulator", action: "deviceList" },
    ]);

    resolveSwitch({ rootPath: "/next", displayName: "Next", baseRef: "main" });
    await pendingSwitch;

    await expect(bridge.lanes.list()).resolves.toEqual([]);
    expect(localRuntimeRoots).toEqual(["/next", "/next", "/next", "/next"]);
  });

  it("rejects empty project switch paths before updating local runtime binding", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === IPC.appGetWindowSession) {
        return {
          windowId: 1,
          project: { rootPath: "/old", displayName: "Old", baseRef: "main" },
          binding: {
            kind: "local",
            key: "local:/old",
            rootPath: "/old",
            displayName: "Old",
          },
        };
      }
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
      (globalThis as any).__bridgeName = name;
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");

    const bridge = (globalThis as any).__adeBridge;
    await expect(bridge.project.switchToPath("   ")).rejects.toThrow(/required/i);

    expect(invoke).not.toHaveBeenCalledWith(IPC.projectSwitchToPath, expect.anything());
  });

  it("falls through read-only chat actions to IPC while a project switch is in flight", async () => {
    let resolveSwitch!: (project: unknown) => void;
    const switchPromise = new Promise((resolve) => {
      resolveSwitch = resolve;
    });
    const listResult = [{ id: "summary-1" }];
    const invoke = vi.fn(async (channel: string) => {
      if (channel === IPC.projectSwitchToPath) {
        return switchPromise;
      }
      if (channel === IPC.agentChatList) {
        return listResult;
      }
      if (channel === IPC.appGetWindowSession) {
        return {
          windowId: 1,
          project: { rootPath: "/old", displayName: "Old", baseRef: "main" },
          binding: {
            kind: "local",
            key: "local:/old",
            rootPath: "/old",
            displayName: "Old",
          },
        };
      }
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((name: string, value: unknown) => {
      (globalThis as any).__bridgeName = name;
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");

    const bridge = (globalThis as any).__adeBridge;
    const pendingSwitch = bridge.project.switchToPath("/next");
    // Read-only chat call must fall through to the IPC-backed read API
    // instead of rejecting because a project transition is in flight.
    await expect(
      bridge.agentChat.list({ laneId: "lane-1" }),
    ).resolves.toEqual(listResult);

    expect(invoke).toHaveBeenCalledWith(IPC.agentChatList, { laneId: "lane-1" });

    resolveSwitch({ rootPath: "/next", displayName: "Next", baseRef: "main" });
    await pendingSwitch;
  });
});

describe("preload openRepo binding", () => {
  beforeEach(() => {
    vi.resetModules();
    delete (globalThis as any).__adeBridge;
  });

  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("electron");
    delete (globalThis as any).__adeBridge;
  });

  it("restores the previous binding when openRepo is cancelled", async () => {
    const remoteRuntimeProjects: string[] = [];
    const invoke = vi.fn(async (channel: string, arg?: unknown) => {
      if (channel === IPC.projectOpenRepo) {
        return null;
      }
      if (channel === IPC.remoteRuntimeCallAction) {
        const request = (arg as { projectId?: string; request?: { domain?: string; action?: string } }).request;
        remoteRuntimeProjects.push((arg as { projectId?: string }).projectId ?? "");
        return {
          ok: true,
          domain: request?.domain,
          action: request?.action,
          result: [],
          statusHints: {},
        };
      }
      if (channel === IPC.appGetWindowSession) {
        return {
          windowId: 1,
          project: null,
          binding: {
            kind: "remote",
            key: "remote:target-1:project-1",
            targetId: "target-1",
            runtimeName: "Remote",
            projectId: "project-1",
            rootPath: "/remote/project",
            displayName: "Project",
          },
        };
      }
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((_name: string, value: unknown) => {
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");
    const bridge = (globalThis as any).__adeBridge;

    await expect(bridge.lanes.list()).resolves.toEqual([]);
    await expect(bridge.project.openRepo()).resolves.toBeNull();
    await expect(bridge.lanes.list()).resolves.toEqual([]);
    expect(remoteRuntimeProjects).toEqual(["project-1", "project-1"]);
  });
});

describe("preload remote project binding", () => {
  beforeEach(() => {
    vi.resetModules();
    delete (globalThis as any).__adeBridge;
  });

  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("electron");
    delete (globalThis as any).__adeBridge;
  });

  it("keeps the latest remote project binding when openProject calls overlap", async () => {
    const bindingA = {
      kind: "remote",
      key: "remote:target-1:project-a",
      targetId: "target-1",
      runtimeName: "Remote",
      projectId: "project-a",
      rootPath: "/remote/a",
      displayName: "Project A",
    };
    const bindingB = {
      kind: "remote",
      key: "remote:target-1:project-b",
      targetId: "target-1",
      runtimeName: "Remote",
      projectId: "project-b",
      rootPath: "/remote/b",
      displayName: "Project B",
    };
    let resolveSlowOpen: (value: typeof bindingA) => void = () => {};
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === IPC.appGetWindowSession) {
        return { windowId: 1, project: null, binding: null };
      }
      if (channel === IPC.remoteRuntimeOpenProject) {
        const projectId = (payload as { projectId?: string } | undefined)?.projectId;
        if (projectId === "project-a") {
          return await new Promise<typeof bindingA>((resolve) => {
            resolveSlowOpen = resolve as (value: typeof bindingA) => void;
          });
        }
        if (projectId === "project-b") {
          return bindingB;
        }
      }
      if (channel === IPC.remoteRuntimeCallSync) {
        return { ok: true };
      }
      if (channel === IPC.syncGetLocalStatus) {
        return { machine: "local" };
      }
      if (channel === IPC.remoteRuntimeCallAction) {
        return { result: [{ id: "lane-b" }] };
      }
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((_name: string, value: unknown) => {
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");
    const bridge = (globalThis as any).__adeBridge;

    const slowOpen = bridge.remoteRuntime.openProject("target-1", "project-a");
    await bridge.remoteRuntime.openProject("target-1", "project-b");
    await expect(bridge.lanes.list()).resolves.toEqual([{ id: "lane-b" }]);
    expect(invoke).toHaveBeenCalledWith(IPC.remoteRuntimeCallAction, {
      id: "target-1",
      projectId: "project-b",
      request: { domain: "lane", action: "list", args: {} },
    });
    resolveSlowOpen(bindingA);
    await slowOpen;

    await bridge.sync.getStatus();
    expect(invoke).toHaveBeenCalledWith(IPC.remoteRuntimeCallSync, {
      id: "target-1",
      projectId: "project-b",
      method: "sync.getStatus",
      params: {},
    });
    await expect(bridge.sync.getLocalStatus({ includeTransferReadiness: true }))
      .resolves.toEqual({ machine: "local" });
    expect(invoke).toHaveBeenCalledWith(IPC.syncGetLocalStatus, {
      includeTransferReadiness: true,
    });
  });

  it("waits for remote project open before routing read-only project calls", async () => {
    const binding = {
      kind: "remote",
      key: "remote:target-1:project-1",
      targetId: "target-1",
      runtimeName: "Remote",
      projectId: "project-1",
      rootPath: "/remote/project",
      displayName: "Project",
    };
    let resolveOpen: (value: typeof binding) => void = () => {};
    const remoteRuntimeProjects: string[] = [];
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === IPC.appGetWindowSession) {
        return { windowId: 1, project: null, binding: null };
      }
      if (channel === IPC.remoteRuntimeOpenProject) {
        return await new Promise<typeof binding>((resolve) => {
          resolveOpen = resolve as (value: typeof binding) => void;
        });
      }
      if (channel === IPC.remoteRuntimeCallAction) {
        remoteRuntimeProjects.push(
          (payload as { projectId?: string } | undefined)?.projectId ?? "",
        );
        return { result: [{ id: "lane-remote" }] };
      }
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((_name: string, value: unknown) => {
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");
    const bridge = (globalThis as any).__adeBridge;

    const pendingOpen = bridge.remoteRuntime.openProject("target-1", "project-1");
    const pendingLaneList = bridge.lanes.list();
    await Promise.resolve();

    expect(invoke).not.toHaveBeenCalledWith(
      IPC.remoteRuntimeCallAction,
      expect.anything(),
    );
    expect(invoke.mock.calls.some(([channel]) => channel === IPC.lanesList))
      .toBe(false);

    resolveOpen(binding);
    await pendingOpen;
    await expect(pendingLaneList).resolves.toEqual([{ id: "lane-remote" }]);
    expect(remoteRuntimeProjects).toEqual(["project-1"]);
  });

  it("falls back to main IPC when a local isolated runtime has no sync service", async () => {
    const binding = {
      kind: "local",
      key: "local:/repo",
      rootPath: "/repo",
      displayName: "Repo",
    };
    const status = { mode: "standalone", role: "brain" };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === IPC.appGetWindowSession) {
        return { windowId: 1, project: { rootPath: "/repo", displayName: "Repo" }, binding };
      }
      if (channel === IPC.localRuntimeCallSync) {
        throw new Error("Sync service is not available.");
      }
      if (channel === IPC.syncGetStatus) return status;
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const exposeInMainWorld = vi.fn((_name: string, value: unknown) => {
      (globalThis as any).__adeBridge = value;
    });
    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on: vi.fn(), removeListener: vi.fn() },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");
    const bridge = (globalThis as any).__adeBridge;
    await expect(bridge.sync.getStatus()).resolves.toBe(status);
    expect(invoke).toHaveBeenCalledWith(IPC.localRuntimeCallSync, {
      rootPath: "/repo",
      method: "sync.getStatus",
      params: {},
    });
    expect(invoke).toHaveBeenCalledWith(IPC.syncGetStatus, undefined);

    // A pin on this computer keeps the same fallback.
    invoke.mockClear();
    await expect(bridge.sync.getStatus(undefined, binding)).resolves.toBe(status);
    expect(invoke).toHaveBeenCalledWith(IPC.localRuntimeCallSync, {
      rootPath: "/repo",
      method: "sync.getStatus",
      params: {},
    });
    expect(invoke).toHaveBeenCalledWith(IPC.syncGetStatus, undefined);
  });

  it("blocks mutating sync calls while a remote project switch is in flight", async () => {
    let resolveOpen: (value: unknown) => void = () => {};
    const binding = {
      kind: "remote",
      key: "remote:target-1:project-1",
      targetId: "target-1",
      runtimeName: "Remote",
      projectId: "project-1",
      rootPath: "/remote/project",
      displayName: "Project",
    };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === IPC.appGetWindowSession) {
        return { windowId: 1, project: null, binding };
      }
      if (channel === IPC.remoteRuntimeOpenProject) {
        return await new Promise((resolve) => {
          resolveOpen = resolve as (value: unknown) => void;
        });
      }
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((_name: string, value: unknown) => {
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");
    const bridge = (globalThis as any).__adeBridge;

    const pendingOpen = bridge.remoteRuntime.openProject("target-1", "project-2");
    await expect(bridge.sync.setPin({ pin: "123456" })).rejects.toThrow(
      /Project is switching/i,
    );
    expect(invoke).not.toHaveBeenCalledWith(
      IPC.remoteRuntimeCallSync,
      expect.objectContaining({ method: "sync.setPin" }),
    );

    resolveOpen(binding);
    await pendingOpen;
  });

  it("blocks file mutations while a remote project switch is in flight", async () => {
    let resolveOpen: (value: unknown) => void = () => {};
    const binding = {
      kind: "remote",
      key: "remote:target-1:project-1",
      targetId: "target-1",
      runtimeName: "Remote",
      projectId: "project-1",
      rootPath: "/remote/project",
      displayName: "Project",
    };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === IPC.appGetWindowSession) {
        return { windowId: 1, project: null, binding };
      }
      if (channel === IPC.remoteRuntimeOpenProject) {
        return await new Promise((resolve) => {
          resolveOpen = resolve as (value: unknown) => void;
        });
      }
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((_name: string, value: unknown) => {
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");
    const bridge = (globalThis as any).__adeBridge;

    const pendingOpen = bridge.remoteRuntime.openProject("target-1", "project-2");
    await expect(
      bridge.files.writeText({
        workspaceId: "workspace-1",
        path: "README.md",
        text: "updated",
      }),
    ).rejects.toThrow(/Project is switching/i);
    expect(invoke).not.toHaveBeenCalledWith(
      IPC.remoteRuntimeCallAction,
      expect.objectContaining({
        request: expect.objectContaining({
          domain: "file",
          action: "writeWorkspaceText",
        }),
      }),
    );

    resolveOpen(binding);
    await pendingOpen;
  });

  it("blocks lane port lease allocation while a remote project switch is in flight", async () => {
    let resolveOpen: (value: unknown) => void = () => {};
    const binding = {
      kind: "remote",
      key: "remote:target-1:project-1",
      targetId: "target-1",
      runtimeName: "Remote",
      projectId: "project-1",
      rootPath: "/remote/project",
      displayName: "Project",
    };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === IPC.appGetWindowSession) {
        return { windowId: 1, project: null, binding };
      }
      if (channel === IPC.remoteRuntimeOpenProject) {
        return await new Promise((resolve) => {
          resolveOpen = resolve as (value: unknown) => void;
        });
      }
      throw new Error(`unexpected IPC: ${channel}`);
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    const exposeInMainWorld = vi.fn((_name: string, value: unknown) => {
      (globalThis as any).__adeBridge = value;
    });

    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");
    const bridge = (globalThis as any).__adeBridge;

    const pendingOpen = bridge.remoteRuntime.openProject("target-1", "project-2");
    await expect(bridge.lanes.portGetLease({ laneId: "lane-1", port: 5173 }))
      .rejects.toThrow(/Project is switching/i);
    expect(invoke).not.toHaveBeenCalledWith(
      IPC.remoteRuntimeCallAction,
      expect.objectContaining({
        request: expect.objectContaining({
          domain: "lane",
          action: "portGetLease",
        }),
      }),
    );

    resolveOpen(binding);
    await pendingOpen;
  });
});

// Which tab is in front after binding changes interleave: where the window's
// unpinned calls go, the failed front the renderer is told about, and what main
// holds. A wrong answer sends a tab's calls to another machine's copy.
describe("preload window binding interleavings", () => {
  beforeEach(() => {
    vi.resetModules();
    delete (globalThis as any).__adeBridge;
  });

  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("electron");
    delete (globalThis as any).__adeBridge;
  });

  const local = (rootPath: string) => ({ kind: "local", key: `local:${rootPath}`, rootPath, displayName: rootPath });
  const remote = (projectId: string) => ({
    kind: "remote",
    key: `remote:mac:${projectId}`,
    targetId: "mac",
    runtimeName: "Mac",
    projectId,
    rootPath: `/remote/${projectId}`,
    displayName: projectId,
  });
  type Step =
    | ["open", string, "warm" | "cold"]
    | ["switch", string]
    | ["close"]
    | ["read"]
    | ["write"]
    | ["cancel"]
    // Main binds this open now; its answer is still on its way to the window.
    | ["mainBinds", string]
    | ["answer", string, "ok" | "fail"];

  // `calls`: where each read and write made during the steps went, in order; a refused write goes nowhere.
  it.each<{ name: string; steps: Step[]; front: string | null; failed: string | null; main: string | null; calls?: string[] }>([
    {
      name: "a warm tab whose open fails stays in front, failed",
      steps: [["open", "b", "warm"], ["answer", "open:b", "fail"]],
      front: "b", failed: "remote:mac:b", main: "local:/a",
    },
    {
      // Main still holds the first tab when x fails: a stale failure that took
      // main's binding would send the read in between there instead of to y.
      name: "a superseded open that fails while the newer one is on its way: reads wait for the newer one",
      steps: [["open", "x", "cold"], ["open", "y", "cold"], ["answer", "open:x", "fail"], ["read"], ["answer", "open:y", "ok"]],
      front: "y", failed: null, main: "remote:mac:y", calls: ["y"],
    },
    {
      // A press during a cold open to a stalled machine supersedes it: once
      // the newer open lands, the window's writes go through at once instead
      // of being refused until the stalled open gives up.
      name: "a press during a cold remote open supersedes it",
      steps: [["open", "x", "cold"], ["open", "y", "cold"], ["answer", "open:y", "ok"], ["write"], ["answer", "open:x", "fail"]],
      front: "y", failed: null, main: "remote:mac:y", calls: ["y"],
    },
    {
      // Main bound x just before y's request reached it, then y failed: main
      // keeps x, which the window abandoned, so the window takes main back to
      // the tab it shows.
      name: "an abandoned open main bound before a newer open that fails: the window takes main back",
      steps: [["open", "x", "cold"], ["open", "y", "cold"], ["mainBinds", "x"], ["answer", "open:x", "ok"], ["answer", "open:y", "fail"], ["answer", "switch:/a", "ok"]],
      front: "/a", failed: null, main: "local:/a",
    },
    {
      // The take-back from x waits for y; x pressed again lands before y
      // settles, so main holding x is what the window wants: no second open.
      name: "an abandoned open pressed again before the newer open settles: no extra open",
      steps: [["open", "x", "cold"], ["open", "y", "cold"], ["mainBinds", "x"], ["answer", "open:x", "ok"], ["open", "x", "cold"], ["answer", "open:x", "ok"], ["answer", "open:y", "fail"]],
      front: "x", failed: null, main: "remote:mac:x",
    },
    {
      // The take-back reopens the remote tab in front (a); a press of y during
      // that reopen supersedes it instead of waiting behind it.
      name: "a press during a take-back's reopen of a remote front is not held behind it",
      steps: [["open", "a", "cold"], ["answer", "open:a", "ok"], ["open", "x", "cold"], ["cancel"], ["answer", "open:x", "ok"], ["open", "y", "cold"], ["answer", "open:y", "ok"], ["answer", "open:a", "ok"]],
      front: "y", failed: null, main: "remote:mac:y",
    },
    {
      // Main keeps x after y fails; the take-back reopens a, whose machine is
      // down too: a stays the window's binding, as the failed front.
      name: "a take-back's reopen of a remote front that fails leaves that tab as the failed front",
      steps: [["open", "a", "cold"], ["answer", "open:a", "ok"], ["open", "x", "cold"], ["open", "y", "cold"], ["mainBinds", "x"], ["answer", "open:x", "ok"], ["answer", "open:y", "fail"], ["answer", "open:a", "fail"]],
      front: "a", failed: "remote:mac:a", main: "remote:mac:x",
    },
    {
      name: "a cancelled open that main binds later: the window takes main back",
      steps: [["open", "x", "cold"], ["cancel"], ["answer", "open:x", "ok"], ["answer", "switch:/a", "ok"]],
      front: "/a", failed: null, main: "local:/a",
    },
    {
      name: "a late success of a superseded open leaves the newer open in front",
      steps: [["open", "x", "cold"], ["open", "y", "cold"], ["answer", "open:y", "ok"], ["answer", "open:x", "ok"]],
      front: "y", failed: null, main: "remote:mac:y",
    },
    {
      name: "two folder switches that fail in order leave what main holds",
      steps: [["switch", "/p1"], ["switch", "/p2"], ["answer", "switch:/p1", "fail"], ["answer", "switch:/p2", "fail"]],
      front: "/a", failed: null, main: "local:/a",
    },
    {
      name: "a folder press during a hanging open that main binds later: the window takes main back",
      steps: [["open", "r", "cold"], ["switch", "/f"], ["answer", "switch:/f", "ok"], ["answer", "open:r", "ok"], ["answer", "switch:/f", "ok"]],
      front: "/f", failed: null, main: "local:/f",
    },
    {
      name: "a folder press during a hanging open that fails later",
      steps: [["open", "r", "cold"], ["switch", "/f"], ["answer", "switch:/f", "ok"], ["answer", "open:r", "fail"]],
      front: "/f", failed: null, main: "local:/f",
    },
    {
      name: "a close during a hanging open that main binds later: the window closes main again",
      steps: [["open", "r", "cold"], ["close"], ["answer", "open:r", "ok"]],
      front: null, failed: null, main: null,
    },
    {
      name: "warm B, then cold D that fails: B opens again and lands",
      steps: [["open", "b", "warm"], ["open", "d", "cold"], ["answer", "open:d", "fail"], ["answer", "open:b", "ok"], ["answer", "open:b", "ok"]],
      front: "b", failed: null, main: "remote:mac:b",
    },
    {
      name: "warm B, then cold D that fails: B opens again and fails, so B is the failed front",
      steps: [["open", "b", "warm"], ["open", "d", "cold"], ["answer", "open:d", "fail"], ["answer", "open:b", "fail"], ["answer", "open:b", "fail"]],
      front: "b", failed: "remote:mac:b", main: "local:/a",
    },
    {
      name: "a cold open over a failed front that fails keeps the failed front",
      steps: [["open", "b", "warm"], ["answer", "open:b", "fail"], ["open", "d", "cold"], ["answer", "open:d", "fail"]],
      front: "b", failed: "remote:mac:b", main: "local:/a",
    },
  ])("$name", async ({ steps, front, failed, main: mainKey, calls = [] }) => {
    // Main: binds the window to one copy, the last bind winning; of remote
    // opens only the newest binds. Each switch and open waits for the test.
    const main: { binding: Record<string, unknown> | null; newestOpen: number } = { binding: local("/a"), newestOpen: 0 };
    const waiting = new Map<string, Array<{ ok: () => void; fail: (error: Error) => void }>>();
    const answerFor = (key: string) => new Promise<void>((ok, fail) => {
      waiting.set(key, [...(waiting.get(key) ?? []), { ok, fail }]);
    });
    const routes: Array<string | null> = [];
    const invoke = vi.fn(async (channel: string, payload?: any) => {
      if (channel === IPC.appGetWindowSession) return { windowId: 1, project: null, binding: main.binding };
      if (channel === IPC.projectSwitchToPath) {
        await answerFor(`switch:${payload.rootPath}`);
        main.binding = local(payload.rootPath);
        return { rootPath: payload.rootPath, displayName: payload.rootPath, baseRef: "main" };
      }
      if (channel === IPC.remoteRuntimeOpenProject) {
        const seq = ++main.newestOpen;
        await answerFor(`open:${payload.projectId}`);
        if (seq === main.newestOpen) main.binding = remote(payload.projectId);
        return remote(payload.projectId);
      }
      if (channel === IPC.projectCloseCurrent) {
        main.binding = null;
        return undefined;
      }
      if (channel === IPC.localRuntimeCallAction) {
        routes.push(payload.rootPath);
        return { result: { released: true } };
      }
      if (channel === IPC.remoteRuntimeCallAction) {
        routes.push(payload.projectId);
        return { result: { released: true } };
      }
      // No binding: the call goes to main's own handler.
      if (channel === IPC.iosSimulatorShutdown) {
        routes.push("main");
        return { released: true };
      }
      throw new Error(`unexpected IPC: ${channel}`);
    });
    // Lets the preload finish what the answers started (a reopen it runs on its own).
    const settle = async () => {
      for (let turn = 0; turn < 20; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    };
    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld: (_name: string, value: unknown) => { (globalThis as any).__adeBridge = value; } },
      ipcRenderer: { invoke, on: vi.fn(), removeListener: vi.fn() },
      webFrame: { getZoomLevel: vi.fn(() => 0), setZoomLevel: vi.fn(), getZoomFactor: vi.fn(() => 1) },
    }));
    await import("./preload");
    const bridge = (globalThis as any).__adeBridge;
    await bridge.app.getWindowSession();

    const presses: Promise<unknown>[] = [];
    for (const step of steps) {
      if (step[0] === "open") {
        const [, projectId, kind] = step;
        const options = kind === "warm" ? { frontOnFailure: remote(projectId) } : undefined;
        presses.push(bridge.remoteRuntime.openProject("mac", projectId, null, options).catch(() => undefined));
      } else if (step[0] === "switch") {
        presses.push(bridge.project.switchToPath(step[1]).catch(() => undefined));
      } else if (step[0] === "close") {
        presses.push(bridge.project.closeCurrent().catch(() => undefined));
      } else if (step[0] === "read") {
        // An unpinned read made now: it goes where the window's front is.
        presses.push(bridge.lanes.list().catch(() => undefined));
      } else if (step[0] === "cancel") {
        bridge.remoteRuntime.cancelOpen();
      } else if (step[0] === "mainBinds") {
        main.binding = remote(step[1]);
      } else if (step[0] === "write") {
        // An unpinned write made now: refused while a switch is on its way.
        await bridge.iosSimulator.shutdown({ laneId: "probe" }).catch(() => undefined);
      } else {
        const [, key, outcome] = step;
        // The request reaches main only after the changes queued before it.
        await vi.waitFor(() => expect(waiting.get(key)?.length ?? 0).toBeGreaterThan(0));
        const [first, ...rest] = waiting.get(key)!;
        waiting.set(key, rest);
        if (outcome === "ok") first!.ok();
        else first!.fail(new Error(`${key} failed`));
        await settle();
      }
    }
    await Promise.all(presses);
    await settle();
    const unanswered = [...waiting.entries()].filter(([, list]) => list.length > 0).map(([key]) => key);
    expect(unanswered, "every request main got was answered").toEqual([]);
    expect((main.binding as { key?: string } | null)?.key ?? null).toBe(mainKey);

    expect(bridge.remoteRuntime.failedFront()?.bindingKey ?? null).toBe(failed);
    await bridge.iosSimulator.shutdown({ laneId: "probe" });
    expect(routes).toEqual([...calls, front ?? "main"]);
  });
});

describe("per-chat runtime routing", () => {
  beforeEach(() => {
    vi.resetModules();
    delete (globalThis as any).__adeBridge;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllTimers();
    vi.resetModules();
    vi.doUnmock("electron");
    delete (globalThis as any).__adeBridge;
  });

  const machineA = {
    kind: "local" as const,
    key: "local:/repo-a",
    rootPath: "/repo-a",
    displayName: "Machine A",
  };
  const machineB = {
    kind: "remote" as const,
    key: "remote:target-b:project-b",
    targetId: "target-b",
    runtimeName: "machine-b",
    projectId: "project-b",
    rootPath: "/repo-b",
    displayName: "Machine B",
  };

  async function mountBridge(
    activeBinding: typeof machineA | typeof machineB = machineA,
    runtimeAction?: (request: {
      domain?: string;
      action?: string;
      args?: unknown;
      arg?: unknown;
    }) => unknown | Promise<unknown>,
  ) {
    const invoke = vi.fn(async (channel: string, arg?: unknown): Promise<unknown> => {
      if (channel === IPC.appGetWindowSession) {
        return {
          windowId: 1,
          project: { rootPath: activeBinding.rootPath, displayName: activeBinding.displayName },
          binding: activeBinding,
        };
      }
      if (channel === IPC.localRuntimeCallAction || channel === IPC.remoteRuntimeCallAction) {
        const request = (arg as {
          request?: { domain?: string; action?: string; args?: unknown; arg?: unknown };
        } | undefined)?.request;
        if (runtimeAction) return { result: await runtimeAction(request ?? {}) };
        if (request?.domain === "external-sessions" && request.action === "list") {
          return { result: [] };
        }
        if (request?.domain === "external-sessions" && request.action === "import") {
          return { result: { kind: "cli", sessionId: "imported", ptyId: "pty-1", laneId: "lane-1" } };
        }
        if (request?.domain === "external-sessions" && request.action === "getDetail") {
          return { result: { provider: "codex", id: "session-1", messages: [], watchable: false } };
        }
        return { result: undefined };
      }
      if (channel === IPC.externalSessionsList) return [];
      if (channel === IPC.externalSessionsImport) {
        return { kind: "cli", sessionId: "imported", ptyId: "pty-1", laneId: "lane-1" };
      }
      if (channel === IPC.externalSessionsGetDetail) {
        return { provider: "codex", id: "session-1", messages: [], watchable: false };
      }
      if (channel === IPC.agentChatDraftsList) return [];
      if (channel === IPC.agentChatDraftsCreate) {
        return {
          id: "stash-1",
          text: (arg as { text?: string } | undefined)?.text ?? "",
          createdAt: "2026-08-17T12:00:00.000Z",
        };
      }
      if (channel === IPC.agentChatDraftsDelete) return true;
      throw new Error(`unexpected IPC: ${channel} ${JSON.stringify(arg)}`);
    });
    const exposeInMainWorld = vi.fn((_name: string, value: unknown) => {
      (globalThis as any).__adeBridge = value;
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));
    await import("./preload");
    return {
      bridge: (globalThis as any).__adeBridge,
      invoke,
      on,
      removeListener,
    };
  }

  it("surfaces PR runtime outages instead of treating them as missing actions", async () => {
    const { bridge, invoke } = await mountBridge(machineB, async (request) => {
      if (request.action === "getDetailBundle") {
        throw new Error("Sync service is not available.");
      }
      throw new Error(`unexpected fallback action: ${request.domain}.${request.action}`);
    });

    await expect(bridge.prs.getDetailBundle("pr-1")).rejects.toThrow("Sync service is not available");

    expect(invoke).not.toHaveBeenCalledWith(IPC.prsGetStatus, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(IPC.prsGetChecks, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(IPC.prsGetReviews, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(IPC.prsGetComments, expect.anything());
  });

  it("surfaces sync-status runtime outages instead of treating them as missing actions", async () => {
    const { bridge, invoke } = await mountBridge(machineB, async (request) => {
      if (request.action === "getSyncStatuses") {
        throw new Error("Sync service is not available.");
      }
      throw new Error(`unexpected fallback action: ${request.domain}.${request.action}`);
    });

    await expect(bridge.git.getSyncStatuses({ laneIds: ["lane-1"] })).rejects.toThrow("Sync service is not available");
    expect(invoke).not.toHaveBeenCalledWith(IPC.gitGetSyncStatus, expect.anything());
  });

  it("force-pins a retained chat even when its binding is currently active", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-27T18:02:00.500Z"));
    try {
      const { bridge, invoke, on } = await mountBridge(machineA);
      const envelope = {
        sessionId: "retained-chat-on-a",
        timestamp: "2026-07-27T18:02:00.500Z",
        event: { type: "text", text: "still from captured project" },
      };
      invoke.mockImplementation(async (channel: string, arg?: unknown) => {
        if (channel === IPC.appGetWindowSession) {
          return {
            windowId: 1,
            project: { rootPath: machineA.rootPath, displayName: machineA.displayName },
            binding: machineA,
          };
        }
        if (channel === IPC.localRuntimeStreamEvents) {
          return {
            events: [{
              id: 1,
              timestamp: envelope.timestamp,
              category: "runtime",
              payload: envelope,
            }],
            nextCursor: 1,
            hasMore: false,
            eventEpoch: "local-epoch-a",
          };
        }
        throw new Error(`unexpected IPC: ${channel} ${JSON.stringify(arg)}`);
      });

      await bridge.app.getWindowSession();
      const callback = vi.fn();
      const unsubscribe = bridge.agentChat.onEvent(
        callback,
        machineA,
        { forcePinned: true },
      );
      await vi.advanceTimersByTimeAsync(0);

      expect(invoke).toHaveBeenCalledWith(IPC.localRuntimeStreamEvents, {
        rootPath: "/repo-a",
        request: { cursor: 0, limit: 200 },
      });
      expect(callback).toHaveBeenCalledWith(envelope);
      expect(on.mock.calls.some(([channel]) => channel === IPC.agentChatEvent)).toBe(false);

      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  it("backs off repeated pinned chat poll failures and resets after success", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { bridge, invoke } = await mountBridge(machineB);
      let streamAttempt = 0;
      invoke.mockImplementation(async (channel: string, arg?: unknown) => {
        if (channel !== IPC.localRuntimeStreamEvents) {
          throw new Error(`unexpected IPC: ${channel} ${JSON.stringify(arg)}`);
        }
        streamAttempt += 1;
        if (streamAttempt <= 6 || streamAttempt === 8) {
          throw new Error(`offline ${streamAttempt}`);
        }
        return {
          events: [],
          nextCursor: 0,
          hasMore: false,
          eventEpoch: "local-epoch-a",
        };
      });

      const unsubscribe = bridge.agentChat.onEvent(vi.fn(), machineA);
      await vi.advanceTimersByTimeAsync(0);
      expect(streamAttempt).toBe(1);

      for (const [delay, expectedAttempts] of [
        [2_000, 2],
        [4_000, 3],
        [8_000, 4],
        [16_000, 5],
        [30_000, 6],
        [30_000, 7],
      ] as const) {
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(streamAttempt).toBe(expectedAttempts - 1);
        await vi.advanceTimersByTimeAsync(1);
        expect(streamAttempt).toBe(expectedAttempts);
      }

      // A healthy poll on this computer's runtime is a keep-alive now: the
      // events arrive by push, and the poll only renews main's subscription
      // (whose idle expiry is 180 s). A failure still backs off from the base.
      await vi.advanceTimersByTimeAsync(LOCAL_RUNTIME_EVENT_KEEPALIVE_POLL_MS - 1);
      expect(streamAttempt).toBe(7);
      await vi.advanceTimersByTimeAsync(1);
      expect(streamAttempt).toBe(8);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(streamAttempt).toBe(8);
      await vi.advanceTimersByTimeAsync(1);
      expect(streamAttempt).toBe(9);

      unsubscribe();
      await vi.runOnlyPendingTimersAsync();
      expect(streamAttempt).toBe(9);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("drops the duplicate copy when a binding is covered by two runtime event subscriptions", async () => {
    // Main holds one subscription per (sender, requestKey), so a window running
    // the active `*` pump and a pinned `pty` pump over the same binding receives
    // each event twice. Every consumer dedups on event.id, so it stays harmless.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-28T12:00:00.500Z"));
    try {
      const { bridge, invoke, on } = await mountBridge(machineA);
      await bridge.app.getWindowSession();
      invoke.mockImplementation(async (channel: string, arg?: unknown) => {
        if (channel === IPC.localRuntimeStreamEvents) {
          return {
            events: [],
            nextCursor: 0,
            hasMore: false,
            eventEpoch: "shared-epoch",
          };
        }
        throw new Error(`unexpected IPC: ${channel} ${JSON.stringify(arg)}`);
      });

      const onActive = vi.fn();
      const onPinned = vi.fn();
      const removeActive = bridge.pty.onData(onActive);
      const removePinned = bridge.pty.onData(onPinned, machineA);
      await vi.advanceTimersByTimeAsync(0);

      const runtimeListener = on.mock.calls.find(
        ([channel]) => channel === IPC.runtimeEvent,
      )?.[1];
      const notification = {
        bindingKey: machineA.key,
        eventEpoch: "shared-epoch",
        event: {
          id: 21,
          timestamp: "2026-07-28T12:00:01.000Z",
          category: "pty",
          payload: {
            type: "pty_data",
            event: { ptyId: "pty-a", sessionId: "session-a", data: "once" },
          },
        },
      };
      runtimeListener({}, notification);
      runtimeListener({}, notification);

      expect(onPinned).toHaveBeenCalledTimes(1);
      expect(onActive).toHaveBeenCalledTimes(1);

      removeActive();
      removePinned();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a terminal on its own copy after the window binds to another copy", async () => {
    // A terminal opened on the tab's copy subscribes with that copy's pin, which
    // shares the active stream. The active stream follows the window, so after a
    // rebind the terminal must still hear its own copy, and not the new one.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-28T12:00:00.500Z"));
    try {
      const { bridge, invoke, on } = await mountBridge(machineA);
      await bridge.app.getWindowSession();
      const base = invoke.getMockImplementation();
      invoke.mockImplementation(async (channel: string, arg?: unknown) => {
        if (channel === IPC.ptyDataSubscriptions) return undefined;
        if (channel === IPC.localRuntimeStreamEvents || channel === IPC.remoteRuntimeStreamEvents) {
          return { events: [], nextCursor: 0, hasMore: false, eventEpoch: "epoch" };
        }
        return base?.(channel, arg);
      });

      // The renderer always follows the binding, as the app store does.
      const unsubscribeBinding = bridge.app.onProjectBindingChanged(vi.fn());
      const onData = vi.fn();
      const removeData = bridge.pty.onData(onData, machineA);
      await bridge.pty.setDataSubscriptions({ ptyIds: ["pty-a"] }, machineA);
      await vi.advanceTimersByTimeAsync(0);

      const bindingListener = on.mock.calls.find(
        ([channel]) => channel === IPC.appProjectBindingChanged,
      )?.[1];
      expect(bindingListener).toBeTypeOf("function");
      bindingListener({}, machineB);
      await vi.advanceTimersByTimeAsync(0);

      const runtimeListener = on.mock.calls.find(
        ([channel]) => channel === IPC.runtimeEvent,
      )?.[1];
      const emitData = (bindingKey: string, id: number, data: string) => runtimeListener({}, {
        bindingKey,
        eventEpoch: "epoch",
        event: {
          id,
          timestamp: "2026-07-28T12:00:01.000Z",
          category: "pty",
          payload: { type: "pty_data", event: { ptyId: "pty-a", sessionId: "session-a", data } },
        },
      });
      emitData(machineB.key, 1, "the new copy's pty-a");
      emitData(machineA.key, 2, "its own copy");

      expect(onData).toHaveBeenCalledTimes(1);
      expect(onData).toHaveBeenCalledWith(expect.objectContaining({ data: "its own copy" }));
      expect(onData).not.toHaveBeenCalledWith(expect.objectContaining({ data: "the new copy's pty-a" }));
      removeData();
      unsubscribeBinding();
    } finally {
      vi.useRealTimers();
    }
  });

  it("isolates PTY data filters per pin and updates the sender filter before polling", async () => {
    vi.useFakeTimers();
    try {
      const machineC = {
        kind: "remote" as const,
        key: "remote:target-c:project-c",
        targetId: "target-c",
        runtimeName: "machine-c",
        projectId: "project-c",
        rootPath: "/repo-c",
        displayName: "Machine C",
      };
      const { bridge, invoke, on } = await mountBridge(machineA);
      await bridge.app.getWindowSession();
      invoke.mockImplementation(async (channel: string, arg?: unknown) => {
        if (channel === IPC.ptyDataSubscriptions) return undefined;
        if (channel === IPC.remoteRuntimeStreamEvents) {
          return {
            events: [],
            nextCursor: 0,
            hasMore: false,
            eventEpoch: "pinned-epoch",
          };
        }
        throw new Error(`unexpected IPC: ${channel} ${JSON.stringify(arg)}`);
      });

      await bridge.pty.setDataSubscriptions({ ptyIds: ["pty-a"] });
      const onDataB = vi.fn();
      const onDataC = vi.fn();
      const removeB = bridge.pty.onData(onDataB, machineB);
      const removeC = bridge.pty.onData(onDataC, machineC);

      // The active sender filter is already narrow, so merely subscribing must
      // not start a pump that would discard the first foreign PTY chunks.
      await vi.advanceTimersByTimeAsync(0);
      expect(invoke).not.toHaveBeenCalledWith(
        IPC.remoteRuntimeStreamEvents,
        expect.anything(),
      );

      await bridge.pty.setDataSubscriptions({ ptyIds: ["pty-b"] }, machineB);
      await bridge.pty.setDataSubscriptions({ ptyIds: ["pty-c"] }, machineC);
      expect(
        invoke.mock.calls
          .filter(([channel]) => channel === IPC.ptyDataSubscriptions)
          .map(([, arg]) => arg),
      ).toEqual([
        { ptyIds: ["pty-a"] },
        // A pin on another machine waits for that machine to take the list.
        { ptyIds: ["pty-a", "pty-b"], settleBindingKey: "remote:target-b:project-b" },
        { ptyIds: ["pty-a", "pty-b", "pty-c"], settleBindingKey: "remote:target-c:project-c" },
      ]);

      await vi.advanceTimersByTimeAsync(0);
      const streamTargets = invoke.mock.calls
        .filter(([channel]) => channel === IPC.remoteRuntimeStreamEvents)
        .map(([, arg]) => (arg as { id: string }).id)
        .sort();
      expect(streamTargets).toEqual(["target-b", "target-c"]);

      const runtimeListener = on.mock.calls.find(
        ([channel]) => channel === IPC.runtimeEvent,
      )?.[1];
      expect(runtimeListener).toBeTypeOf("function");
      const emitData = (
        bindingKey: string,
        id: number,
        ptyId: string,
        data: string,
      ) => runtimeListener({}, {
        bindingKey,
        eventEpoch: "pinned-epoch",
        event: {
          id,
          timestamp: "2026-07-28T12:00:01.000Z",
          category: "pty",
          payload: {
            type: "pty_data",
            event: { ptyId, sessionId: `session-${ptyId}`, data },
          },
        },
      });
      // Reusing ids across runtimes also proves their dedup state is isolated.
      emitData(machineB.key, 1, "pty-c", "wrong for B");
      emitData(machineB.key, 2, "pty-b", "right for B");
      emitData(machineC.key, 1, "pty-b", "wrong for C");
      emitData(machineC.key, 2, "pty-c", "right for C");

      expect(onDataB).toHaveBeenCalledTimes(1);
      expect(onDataB).toHaveBeenCalledWith(
        expect.objectContaining({ ptyId: "pty-b", data: "right for B" }),
      );
      expect(onDataC).toHaveBeenCalledTimes(1);
      expect(onDataC).toHaveBeenCalledWith(
        expect.objectContaining({ ptyId: "pty-c", data: "right for C" }),
      );

      removeB();
      removeC();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the epoch rewind when a pinned PTY poll is in flight across it", async () => {
    vi.useFakeTimers();
    try {
      const { bridge, invoke, on } = await mountBridge(machineA);
      await bridge.app.getWindowSession();
      const streamRequests: Array<Record<string, unknown>> = [];
      const pendingStreamPolls: Array<(batch: unknown) => void> = [];
      const releaseStream = (batch: unknown): void => {
        const resolve = pendingStreamPolls.shift();
        expect(resolve).toBeTypeOf("function");
        resolve?.(batch);
      };
      invoke.mockImplementation(async (channel: string, arg?: unknown) => {
        if (channel === IPC.remoteRuntimeStreamEvents) {
          streamRequests.push(
            (arg as { request: Record<string, unknown> }).request,
          );
          return await new Promise((resolve) => {
            pendingStreamPolls.push(resolve as (batch: unknown) => void);
          });
        }
        throw new Error(`unexpected IPC: ${channel} ${JSON.stringify(arg)}`);
      });

      const onData = vi.fn();
      const removeData = bridge.pty.onData(onData, machineB);
      await vi.advanceTimersByTimeAsync(0);
      expect(streamRequests).toHaveLength(1);
      releaseStream({
        events: [],
        nextCursor: 10,
        hasMore: false,
        eventEpoch: "epoch-1",
      });
      await vi.advanceTimersByTimeAsync(0);

      // Second poll leaves with the epoch-1 cursor and is still in flight when
      // the runtime restarts.
      await vi.advanceTimersByTimeAsync(REMOTE_RUNTIME_EVENT_IDLE_POLL_MS);
      expect(streamRequests).toHaveLength(2);
      expect(streamRequests[1]).toMatchObject({ cursor: 10 });

      const runtimeListener = on.mock.calls.find(
        ([channel]) => channel === IPC.runtimeEvent,
      )?.[1];
      runtimeListener({}, {
        bindingKey: machineB.key,
        eventEpoch: "epoch-2",
        event: {
          id: 3,
          timestamp: "2026-07-28T12:00:01.000Z",
          category: "pty",
          payload: {
            type: "pty_data",
            event: { ptyId: "pty-b", sessionId: "session-b", data: "reborn" },
          },
        },
      });
      // The push announced the new epoch, so it is replayed by the pump rather
      // than dispatched here.
      expect(onData).not.toHaveBeenCalled();

      // The in-flight batch predates the rewind: applying its cursor would skip
      // events 4..10 of the new epoch.
      releaseStream({
        events: [],
        nextCursor: 10,
        hasMore: false,
        eventEpoch: "epoch-2",
      });
      // The fixed pump re-polls immediately; without the guard it waits out the
      // idle delay and re-polls from the restored cursor 10.
      await vi.advanceTimersByTimeAsync(REMOTE_RUNTIME_EVENT_IDLE_POLL_MS);

      expect(streamRequests).toHaveLength(3);
      expect(streamRequests[2]).toMatchObject({ cursor: 0, replay: false });

      removeData();
    } finally {
      vi.useRealTimers();
    }
  });

  it("replays a restarted pinned PTY epoch instead of dispatching the push that announced it", async () => {
    vi.useFakeTimers();
    try {
      const { bridge, invoke, on } = await mountBridge(machineA);
      await bridge.app.getWindowSession();
      const ptyEvent = (id: number, data: string) => ({
        id,
        timestamp: `2026-07-28T12:00:0${id}.000Z`,
        category: "pty" as const,
        payload: {
          type: "pty_data",
          event: { ptyId: "pty-b", sessionId: "session-b", data },
        },
      });
      const streamRequests: Array<Record<string, unknown>> = [];
      invoke.mockImplementation(async (channel: string, arg?: unknown) => {
        if (channel === IPC.runtimeEventsRelease) return { released: 0 };
        if (channel === IPC.remoteRuntimeStreamEvents) {
          streamRequests.push(
            (arg as { request: Record<string, unknown> }).request,
          );
          if (streamRequests.length === 1) {
            return {
              events: [],
              nextCursor: 4,
              hasMore: false,
              eventEpoch: "epoch-1",
            };
          }
          return {
            events: [ptyEvent(1, "first of new epoch"), ptyEvent(2, "reborn")],
            nextCursor: 2,
            hasMore: false,
            eventEpoch: "epoch-2",
          };
        }
        throw new Error(`unexpected IPC: ${channel} ${JSON.stringify(arg)}`);
      });

      const onData = vi.fn();
      const removeData = bridge.pty.onData(onData, machineB);
      await vi.advanceTimersByTimeAsync(0);
      expect(streamRequests).toHaveLength(1);

      const runtimeListener = on.mock.calls.find(
        ([channel]) => channel === IPC.runtimeEvent,
      )?.[1];
      runtimeListener({}, {
        bindingKey: machineB.key,
        eventEpoch: "epoch-2",
        event: ptyEvent(2, "reborn"),
      });

      // Dispatching the pushed event would drag the cursor to 2 and strand
      // event 1 of the restarted buffer, so the pump replays the epoch instead.
      expect(onData).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(0);
      expect(streamRequests).toHaveLength(2);
      expect(streamRequests[1]).toMatchObject({ cursor: 0, replay: false });
      expect(
        onData.mock.calls.map(([payload]) => (payload as { data: string }).data),
      ).toEqual(["first of new epoch", "reborn"]);

      // A push on the epoch the pump already tracks still dispatches directly.
      runtimeListener({}, {
        bindingKey: machineB.key,
        eventEpoch: "epoch-2",
        event: ptyEvent(3, "live"),
      });
      expect(onData).toHaveBeenCalledTimes(3);
      expect(onData.mock.calls.at(-1)?.[0]).toMatchObject({ data: "live" });

      removeData();
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases a pinned pump's main-side subscription on teardown instead of waiting for idle expiry", async () => {
    vi.useFakeTimers();
    try {
      const { bridge, invoke } = await mountBridge(machineA);
      await bridge.app.getWindowSession();
      invoke.mockImplementation(async (channel: string, arg?: unknown) => {
        if (channel === IPC.runtimeEventsRelease) return { released: 1 };
        if (channel === IPC.remoteRuntimeStreamEvents) {
          return {
            events: [],
            nextCursor: 0,
            hasMore: false,
            eventEpoch: "machine-b-epoch",
          };
        }
        throw new Error(`unexpected IPC: ${channel} ${JSON.stringify(arg)}`);
      });

      const removeData = bridge.pty.onData(vi.fn(), machineB);
      const removeExit = bridge.pty.onExit(vi.fn(), machineB);
      const removeChat = bridge.agentChat.onEvent(vi.fn(), machineB);
      await vi.advanceTimersByTimeAsync(0);

      const releaseCalls = () =>
        invoke.mock.calls
          .filter(([channel]) => channel === IPC.runtimeEventsRelease)
          .map(([, payload]) => payload);
      expect(releaseCalls()).toEqual([]);

      // Both PTY listeners share one pump, so only the last one releases it.
      removeData();
      expect(releaseCalls()).toEqual([]);
      removeExit();
      await Promise.resolve();
      expect(releaseCalls()).toEqual([
        { id: "target-b", projectId: "project-b", category: "pty" },
      ]);

      removeChat();
      expect(releaseCalls()).toEqual([
        { id: "target-b", projectId: "project-b", category: "pty" },
        { id: "target-b", projectId: "project-b" },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retain a pinned PTY subscription when its filter is set before any listener subscribes", async () => {
    vi.useFakeTimers();
    try {
      const { bridge, invoke } = await mountBridge(machineA);
      await bridge.app.getWindowSession();
      invoke.mockImplementation(async (channel: string, arg?: unknown) => {
        if (channel === IPC.ptyDataSubscriptions) return undefined;
        if (channel === IPC.runtimeEventsRelease) return { released: 1 };
        if (channel === IPC.remoteRuntimeStreamEvents) {
          return {
            events: [],
            nextCursor: 0,
            hasMore: false,
            eventEpoch: "machine-b-epoch",
          };
        }
        throw new Error(`unexpected IPC: ${channel} ${JSON.stringify(arg)}`);
      });

      const releaseCalls = () =>
        invoke.mock.calls
          .filter(([channel]) => channel === IPC.runtimeEventsRelease)
          .map(([, payload]) => payload);

      await bridge.pty.setDataSubscriptions({ ptyIds: ["pty-b"] }, machineB);
      await Promise.resolve();
      expect(releaseCalls()).toEqual([
        { id: "target-b", projectId: "project-b", category: "pty" },
      ]);

      const removeData = bridge.pty.onData(vi.fn(), machineB);
      await vi.advanceTimersByTimeAsync(0);
      removeData();
      await Promise.resolve();

      // The filter-only state released its retain, so this real listener owns a
      // fresh ref and its teardown reaches main immediately as well.
      expect(releaseCalls()).toEqual([
        { id: "target-b", projectId: "project-b", category: "pty" },
        { id: "target-b", projectId: "project-b", category: "pty" },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases the previous binding's subscription when the active pump switches machines", async () => {
    vi.useFakeTimers();
    try {
      let activeBinding: typeof machineA | typeof machineB = machineA;
      const { bridge, invoke } = await mountBridge(machineA);
      invoke.mockImplementation(async (channel: string, arg?: unknown) => {
        if (channel === IPC.appGetWindowSession) {
          return {
            windowId: 1,
            project: {
              rootPath: activeBinding.rootPath,
              displayName: activeBinding.displayName,
            },
            binding: activeBinding,
          };
        }
        if (channel === IPC.runtimeEventsRelease) return { released: 1 };
        if (
          channel === IPC.localRuntimeStreamEvents ||
          channel === IPC.remoteRuntimeStreamEvents
        ) {
          return { events: [], nextCursor: 0, hasMore: false };
        }
        throw new Error(`unexpected IPC: ${channel} ${JSON.stringify(arg)}`);
      });

      const unsubscribe = bridge.automations.onEvent(vi.fn());
      await vi.advanceTimersByTimeAsync(0);
      const releaseCalls = () =>
        invoke.mock.calls
          .filter(([channel]) => channel === IPC.runtimeEventsRelease)
          .map(([, payload]) => payload);
      expect(releaseCalls()).toEqual([]);

      activeBinding = machineB;
      await bridge.app.getWindowSession();
      await vi.advanceTimersByTimeAsync(750);

      expect(releaseCalls()).toEqual([{ rootPath: "/repo-a" }]);

      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  it("tears down a pinned PTY pump and frees its sender-filter state after the last listener", async () => {
    vi.useFakeTimers();
    try {
      const { bridge, invoke, on } = await mountBridge(machineA);
      await bridge.app.getWindowSession();
      let streamCalls = 0;
      invoke.mockImplementation(async (channel: string, arg?: unknown) => {
        if (channel === IPC.ptyDataSubscriptions) return undefined;
        if (channel === IPC.remoteRuntimeStreamEvents) {
          if ((arg as { id?: string } | undefined)?.id === machineB.targetId) streamCalls += 1;
          return {
            events: [],
            nextCursor: 0,
            hasMore: false,
            eventEpoch: "machine-b-epoch",
          };
        }
        throw new Error(`unexpected IPC: ${channel} ${JSON.stringify(arg)}`);
      });

      await bridge.pty.setDataSubscriptions({ ptyIds: ["pty-a"] });
      const onData = vi.fn();
      const onExit = vi.fn();
      const removeData = bridge.pty.onData(onData, machineB);
      const removeExit = bridge.pty.onExit(onExit, machineB);
      await bridge.pty.setDataSubscriptions({ ptyIds: ["pty-b"] }, machineB);
      await vi.advanceTimersByTimeAsync(0);
      expect(streamCalls).toBe(1);

      removeData();
      // The exit listener still owns the pump after the last data listener
      // leaves, so it must poll again at the remote keepalive cadence.
      await vi.advanceTimersByTimeAsync(REMOTE_RUNTIME_EVENT_IDLE_POLL_MS);
      expect(streamCalls).toBeGreaterThan(1);
      const callsBeforeLastListenerLeaves = streamCalls;
      removeExit();
      await Promise.resolve();
      // The last listener releases the pump. Its later timer ticks cannot
      // issue another read for this pinned runtime.
      expect(
        invoke.mock.calls
          .filter(([channel]) => channel === IPC.ptyDataSubscriptions)
          .at(-1)?.[1],
      ).toEqual({ ptyIds: ["pty-a"] });

      const runtimeListener = on.mock.calls.find(
        ([channel]) => channel === IPC.runtimeEvent,
      )?.[1];
      runtimeListener({}, {
        bindingKey: machineB.key,
        eventEpoch: "machine-b-epoch",
        event: {
          id: 1,
          timestamp: "2026-07-28T12:00:01.000Z",
          category: "pty",
          payload: {
            type: "pty_data",
            event: { ptyId: "pty-b", sessionId: "session-b", data: "late" },
          },
        },
      });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(onData).not.toHaveBeenCalled();
      expect(onExit).not.toHaveBeenCalled();
      expect(streamCalls).toBe(callsBeforeLastListenerLeaves);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets a pinned chat event cursor when the remote runtime epoch changes", async () => {
    vi.useFakeTimers();
    try {
      const { bridge, invoke } = await mountBridge();
      const oldEnvelope = {
        sessionId: "chat-on-b",
        timestamp: "2026-07-27T18:00:00.000Z",
        event: { type: "text", text: "before restart" },
      };
      const newEnvelope = {
        sessionId: "chat-on-b",
        timestamp: "2026-07-27T18:01:00.000Z",
        event: { type: "text", text: "after restart" },
      };
      const streamRequests: unknown[] = [];
      invoke.mockImplementation(async (channel: string, arg?: unknown) => {
        if (channel !== IPC.remoteRuntimeStreamEvents) {
          throw new Error(`unexpected IPC: ${channel} ${JSON.stringify(arg)}`);
        }
        streamRequests.push(arg);
        if (streamRequests.length === 1) {
          return {
            events: [{
              id: 12,
              timestamp: oldEnvelope.timestamp,
              category: "chat",
              payload: oldEnvelope,
            }],
            nextCursor: 12,
            hasMore: false,
            eventEpoch: "epoch-a",
          };
        }
        if (streamRequests.length === 2) {
          return {
            events: [],
            nextCursor: 12,
            hasMore: false,
            eventEpoch: "epoch-b",
          };
        }
        return {
          events: [{
            id: 1,
            timestamp: newEnvelope.timestamp,
            category: "chat",
            payload: newEnvelope,
          }],
          nextCursor: 1,
          hasMore: false,
          eventEpoch: "epoch-b",
        };
      });

      const callback = vi.fn();
      const unsubscribe = bridge.agentChat.onEvent(callback, machineB);
      await vi.advanceTimersByTimeAsync(750);
      await vi.runOnlyPendingTimersAsync();

      expect(streamRequests.slice(0, 3)).toEqual([
        {
          id: "target-b",
          projectId: "project-b",
          projectRootPath: "/repo-b",
          request: { cursor: 0, limit: 200, replay: false },
        },
        {
          id: "target-b",
          projectId: "project-b",
          projectRootPath: "/repo-b",
          request: { cursor: 12, limit: 200 },
        },
        {
          id: "target-b",
          projectId: "project-b",
          projectRootPath: "/repo-b",
          request: { cursor: 0, limit: 200, replay: false },
        },
      ]);
      expect(callback).toHaveBeenCalledWith(oldEnvelope);
      expect(callback).toHaveBeenCalledWith(newEnvelope);

      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads a sleeping cloud chat's stream again as soon as its computer connects", async () => {
    vi.useFakeTimers();
    try {
      const { bridge, invoke, on } = await mountBridge();
      const snapshot = (updatedAt: number, connection: Record<string, unknown>) => ({
        connections: [{ target: { id: "target-b" }, reconnectBlocked: null, ...connection }],
        connectedCount: connection.state === "connected" ? 1 : 0,
        updatedAt,
      });
      const streamRequests: unknown[] = [];
      let reachable = false;
      invoke.mockImplementation(async (channel: string, arg?: unknown) => {
        if (channel === IPC.remoteRuntimeGetConnectionSnapshot) {
          return snapshot(1, { state: "idle", cloudResting: true });
        }
        if (channel !== IPC.remoteRuntimeStreamEvents) {
          throw new Error(`unexpected IPC: ${channel} ${JSON.stringify(arg)}`);
        }
        if (!reachable) throw new Error("the computer is asleep");
        streamRequests.push(arg);
        return { events: [], nextCursor: 0, hasMore: false, eventEpoch: "epoch-a" };
      });
      const push = (value: unknown) =>
        on.mock.calls.find(([channel]) => channel === IPC.remoteRuntimeConnectionSnapshotChanged)?.[1]({}, value);

      bridge.adeCloud.setRestingTargets([{ targetId: "target-b", machineKey: "machine-b", origin: null }]);
      const onResync = vi.fn();
      const unsubscribe = bridge.agentChat.onEvent(vi.fn(), machineB, { onResync });
      await vi.advanceTimersByTimeAsync(0);
      expect(streamRequests).toHaveLength(0);

      // A message asks for a wake: main ends the rest at once, while the
      // window lists the computer as resting until it is connected here.
      push(snapshot(2, { state: "idle" }));
      await vi.advanceTimersByTimeAsync(5_000);

      reachable = true;
      push(snapshot(3, { state: "connected", connectedAt: 100 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(streamRequests).toHaveLength(1);
      expect(onResync).toHaveBeenCalledTimes(1);

      // The window's own list follows a moment later, and changes nothing.
      bridge.adeCloud.setRestingTargets([]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(streamRequests).toHaveLength(1);

      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  it("delivers a remote pinned chat's pushed events at once, once, and re-polls on a restarted runtime's push", async () => {
    vi.useFakeTimers();
    try {
      const { bridge, invoke, on } = await mountBridge();
      const envelope = (text: string) => ({
        sessionId: "chat-on-b",
        timestamp: "2026-07-27T18:00:00.000Z",
        event: { type: "text", text },
      });
      const pushed = envelope("pushed");
      const streamRequests: Array<{ request: Record<string, unknown> }> = [];
      invoke.mockImplementation(async (channel: string, arg?: unknown) => {
        if (channel !== IPC.remoteRuntimeStreamEvents) {
          throw new Error(`unexpected IPC: ${channel} ${JSON.stringify(arg)}`);
        }
        streamRequests.push(arg as { request: Record<string, unknown> });
        if (streamRequests.length === 1) {
          return { events: [], nextCursor: 6, hasMore: false, eventEpoch: "epoch-a" };
        }
        if (streamRequests.length === 2) {
          // The poll returns the event the push already delivered.
          return {
            events: [{ id: 7, timestamp: pushed.timestamp, category: "runtime", payload: pushed }],
            nextCursor: 7,
            hasMore: false,
            eventEpoch: "epoch-a",
          };
        }
        return { events: [], nextCursor: 0, hasMore: false, eventEpoch: "epoch-b" };
      });

      const callback = vi.fn();
      const unsubscribe = bridge.agentChat.onEvent(callback, machineB);
      await vi.advanceTimersByTimeAsync(0);
      expect(streamRequests).toHaveLength(1);
      const runtimeListener = on.mock.calls.find(([channel]) => channel === IPC.runtimeEvent)?.[1];
      expect(runtimeListener).toBeTypeOf("function");

      // Pushed while the pump idles: delivered now, not at the next poll.
      runtimeListener({}, {
        bindingKey: machineB.key,
        eventEpoch: "epoch-a",
        event: { id: 7, timestamp: pushed.timestamp, category: "runtime", payload: pushed },
      });
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith(pushed);

      // The next keepalive poll carries the cursor already advanced by the push
      // (7, not 6), and any duplicate event is not delivered twice.
      await vi.advanceTimersByTimeAsync(REMOTE_RUNTIME_EVENT_IDLE_POLL_MS);
      expect(streamRequests).toHaveLength(2);
      expect(streamRequests[1].request).toEqual({ cursor: 7, limit: 200 });
      expect(callback).toHaveBeenCalledTimes(1);

      // A push from a restarted runtime is not dispatched; the pump re-polls
      // at once to re-anchor instead of waiting out its idle delay.
      runtimeListener({}, {
        bindingKey: machineB.key,
        eventEpoch: "epoch-b",
        event: { id: 1, timestamp: pushed.timestamp, category: "runtime", payload: envelope("after restart") },
      });
      expect(callback).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(streamRequests.length).toBeGreaterThanOrEqual(3);
      expect(streamRequests[2].request).toEqual({ cursor: 7, limit: 200 });

      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("preload built-in browser loopback tunneling", () => {
  const REMOTE_PIN = {
    kind: "remote" as const,
    key: "remote:target-studio:project-a",
    targetId: "target-studio",
    runtimeName: "Mac Studio",
    projectId: "project-a",
    rootPath: "/remote/repo-a",
    displayName: "repo-a",
  };

  beforeEach(() => {
    vi.resetModules();
    delete (globalThis as any).__adeBridge;
  });

  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("electron");
    delete (globalThis as any).__adeBridge;
  });

  async function loadBridge(options: { holdForwards?: boolean } = {}) {
    let forwardCalls = 0;
    let localPort = 52413;
    const releaseForward: (() => void)[] = [];
    const listeners = new Map<string, ((event: unknown, payload: unknown) => void)[]>();
    const invoke = vi.fn(async (channel: string, arg: unknown) => {
      if (channel === IPC.remoteRuntimeEnsurePortForward) {
        forwardCalls += 1;
        const request = (arg as { request: { remotePort: number } }).request;
        const port = localPort;
        if (options.holdForwards) {
          await new Promise<void>((resolve) => releaseForward.push(resolve));
        }
        return {
          targetId: "target-studio",
          remoteHost: "127.0.0.1",
          remotePort: request.remotePort,
          localHost: "127.0.0.1",
          localPort: port,
          localUrl: `http://127.0.0.1:${port}`,
          label: null,
          createdAt: 0,
          lastUsedAt: 0,
        };
      }
      return { ok: true };
    });
    vi.doMock("electron", () => ({
      contextBridge: {
        exposeInMainWorld: vi.fn((_name: string, value: unknown) => {
          (globalThis as any).__adeBridge = value;
        }),
      },
      ipcRenderer: {
        invoke,
        on: vi.fn((channel: string, listener: (event: unknown, payload: unknown) => void) => {
          const existing = listeners.get(channel) ?? [];
          existing.push(listener);
          listeners.set(channel, existing);
        }),
        removeListener: vi.fn(),
      },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));
    await import("./preload");
    return {
      bridge: (globalThis as any).__adeBridge,
      invoke,
      forwardCalls: () => forwardCalls,
      setLocalPort: (port: number) => {
        localPort = port;
      },
      releaseForwards: () => {
        for (const resolve of releaseForward.splice(0)) resolve();
      },
      emitMain: (channel: string, payload: unknown) => {
        for (const listener of listeners.get(channel) ?? []) listener({}, payload);
      },
    };
  }

  it("shares one in-flight forward request between concurrent navigations", async () => {
    const { bridge, forwardCalls, releaseForwards } = await loadBridge({ holdForwards: true });

    const navigations = Promise.all([
      bridge.builtInBrowser.navigate({ url: "http://localhost:3000/a" }, REMOTE_PIN),
      bridge.builtInBrowser.navigate({ url: "http://127.0.0.1:3000/b" }, REMOTE_PIN),
      bridge.builtInBrowser.createTab({ url: "http://[::1]:3000/c" }, REMOTE_PIN),
    ]);
    await Promise.resolve();
    releaseForwards();
    await navigations;

    // Three simultaneous navigations must not race to create three forwards.
    expect(forwardCalls()).toBe(1);
  });

  it("re-asks main for a forward instead of reusing a resolved one", async () => {
    // The resolved forward used to be memoized for the life of the window with
    // no invalidation. A forward's local listener dies with its transport and
    // the OS re-assigns that port, so the cached entry either pointed at
    // nothing (ERR_CONNECTION_REFUSED after a reconnect) or at some unrelated
    // local server shown under a remote origin badge. Main is the authority
    // and answers from its own map, so asking every time is the validation.
    const { bridge, forwardCalls, setLocalPort } = await loadBridge();

    await bridge.builtInBrowser.navigate({ url: "http://localhost:3000/a" }, REMOTE_PIN);
    setLocalPort(52999);
    const localized = await bridge.builtInBrowser.localizeRemoteUrl(
      { url: "http://localhost:3000/a" },
      REMOTE_PIN,
    );

    expect(forwardCalls()).toBe(2);
    expect(localized.url).toBe("http://127.0.0.1:52999/a");
  });

  it("drops an in-flight forward when main reports the target's forwards torn down", async () => {
    const { bridge, forwardCalls, releaseForwards, emitMain } = await loadBridge({
      holdForwards: true,
    });

    const first = bridge.builtInBrowser.navigate({ url: "http://localhost:3000/a" }, REMOTE_PIN);
    await Promise.resolve();
    // The transport died while that request was in flight; it was issued
    // against a connection that no longer exists.
    emitMain(IPC.remoteRuntimePortForwardsInvalidated, { targetId: "target-studio" });
    const second = bridge.builtInBrowser.navigate({ url: "http://localhost:3000/b" }, REMOTE_PIN);
    await Promise.resolve();
    releaseForwards();
    await Promise.all([first, second]);

    expect(forwardCalls()).toBe(2);
  });
});

describe("preload provider API credential bridge", () => {
  beforeEach(() => {
    vi.resetModules();
    delete (globalThis as any).__adeBridge;
  });

  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("electron");
    delete (globalThis as any).__adeBridge;
  });

  const summary = {
    provider: "anthropic",
    credentialId: "default",
    label: "Anthropic",
    envVar: "ANTHROPIC_API_KEY",
    source: "store",
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    maskedTail: "••••3c1x",
  };

  function mockElectron(invoke: ReturnType<typeof vi.fn>) {
    vi.doMock("electron", () => ({
      contextBridge: {
        exposeInMainWorld: vi.fn((_name: string, value: unknown) => {
          (globalThis as any).__adeBridge = value;
        }),
      },
      ipcRenderer: { invoke, on: vi.fn(), removeListener: vi.fn() },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));
  }

  it("routes every call at local IPC, and never at a remote runtime", async () => {
    // The store desktop main writes is THIS machine's Electron safeStorage, so
    // a key filed through a remote runtime would land on a computer the harness
    // does not run on.
    const invoke = vi.fn(async (channel: string) => {
      if (channel === IPC.appGetWindowSession) {
        return {
          windowId: 1,
          project: { rootPath: "/repo", displayName: "Project" },
          binding: { kind: "remote", key: "remote:host/repo", rootPath: "/repo", displayName: "Project" },
        };
      }
      if (channel === IPC.apiCredentialsList) return [summary];
      if (channel === IPC.apiCredentialsGet) return summary;
      if (channel === IPC.apiCredentialsStore) return summary;
      if (channel === IPC.apiCredentialsRemove) return undefined;
      throw new Error(`unexpected IPC: ${channel}`);
    });
    mockElectron(invoke);
    await import("./preload");
    const bridge = (globalThis as any).__adeBridge;

    await expect(bridge.apiCredentials.list()).resolves.toEqual([summary]);
    await expect(bridge.apiCredentials.get({ provider: "anthropic" })).resolves.toEqual(summary);
    await expect(
      bridge.apiCredentials.store({ provider: "anthropic", label: "Anthropic", key: "sk-1" }),
    ).resolves.toEqual(summary);
    await expect(
      bridge.apiCredentials.remove({ provider: "anthropic", credentialId: "default" }),
    ).resolves.toBeUndefined();

    expect(invoke).toHaveBeenCalledWith(IPC.apiCredentialsList, {});
    expect(invoke).toHaveBeenCalledWith(IPC.apiCredentialsGet, { provider: "anthropic" });
    expect(invoke).toHaveBeenCalledWith(IPC.apiCredentialsStore, {
      provider: "anthropic",
      label: "Anthropic",
      key: "sk-1",
    });
    expect(invoke).toHaveBeenCalledWith(IPC.apiCredentialsRemove, {
      provider: "anthropic",
      credentialId: "default",
    });
    expect(invoke).not.toHaveBeenCalledWith(IPC.remoteRuntimeCallAction, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(IPC.localRuntimeCallAction, expect.anything());
  });

  it("keeps builtInBrowser.onRemoteCall alive via pinned pump after switching away from the remote project", async () => {
    const remoteBinding = {
      kind: "remote" as const,
      key: "remote:mac-studio/repo",
      targetId: "mac-studio",
      rootPath: "/Users/studio/repo",
      displayName: "Repo (Mac Studio)",
    };
    const localBinding = {
      kind: "local" as const,
      key: "local:/Users/macbook/other",
      rootPath: "/Users/macbook/other",
      displayName: "Other",
    };
    const deliveredCall = {
      requestId: "req-after-switch",
      method: "click",
      input: { selector: "button" },
      chatSessionId: "chat-studio-1",
      laneId: "lane-studio-1",
      targetClientId: "desktop-mbp",
      collection: "project",
    };
    let pinnedStreamPolls = 0;
    const invoke = vi.fn(async (channel: string, arg?: unknown) => {
      if (channel === IPC.appGetWindowSession) {
        return { windowId: 1, project: { rootPath: remoteBinding.rootPath, displayName: remoteBinding.displayName }, binding: remoteBinding };
      }
      if (channel === IPC.remoteRuntimeStreamEvents) {
        const req = arg as { id?: string; projectRootPath?: string } | undefined;
        if (req?.id === remoteBinding.targetId && req?.projectRootPath === remoteBinding.rootPath) {
          pinnedStreamPolls += 1;
          return { cursor: 1, nextCursor: 1, hasMore: false, eventEpoch: "epoch-1", events: [] };
        }
        return { cursor: 0, nextCursor: 0, hasMore: false, eventEpoch: "epoch-0", events: [] };
      }
      if (channel === IPC.runtimeEventsRelease) return { ok: true };
      return null;
    });
    const on = vi.fn();
    const removeListener = vi.fn();
    vi.doMock("electron", () => ({
      contextBridge: {
        exposeInMainWorld: (_name: string, value: unknown) => {
          (globalThis as any).__adeBridge = value;
        },
      },
      ipcRenderer: { invoke, on, removeListener },
      webFrame: {
        getZoomLevel: vi.fn(() => 0),
        setZoomLevel: vi.fn(),
        getZoomFactor: vi.fn(() => 1),
      },
    }));

    await import("./preload");
    const bridge = (globalThis as any).__adeBridge;
    const offBinding = bridge.app.onProjectBindingChanged(() => {});
    // Settle initial active binding to remoteBinding.
    await bridge.app.getWindowSession();

    const received: unknown[] = [];
    const unsubscribe = bridge.builtInBrowser.onRemoteCall((call: unknown) => {
      received.push(call);
    }, remoteBinding);

    // Switch window away from Mac Studio to a local MacBook project.
    const bindingListener = on.mock.calls.find(([channel]) => channel === IPC.appProjectBindingChanged)?.[1];
    expect(typeof bindingListener).toBe("function");
    bindingListener({}, localBinding);

    // The listener must upgrade to a pinned pump for Mac Studio automatically.
    await vi.waitFor(() => {
      expect(pinnedStreamPolls).toBeGreaterThanOrEqual(1);
    });

    // Main pushes a built_in_browser_remote_call from Mac Studio while we're on the local tab.
    const pushListener = on.mock.calls.find(([channel]) => channel === IPC.runtimeEvent)?.[1];
    expect(typeof pushListener).toBe("function");
    pushListener({}, {
      bindingKey: remoteBinding.key,
      eventEpoch: "epoch-1",
      event: {
        id: 2,
        category: "runtime",
        timestamp: new Date().toISOString(),
        payload: { type: "built_in_browser_remote_call", event: deliveredCall },
      },
    });

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ requestId: "req-after-switch", method: "click" });
    unsubscribe();
    offBinding();
  });
});
