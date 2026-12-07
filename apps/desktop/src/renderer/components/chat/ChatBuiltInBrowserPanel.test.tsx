/* @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatBuiltInBrowserPanel } from "./ChatBuiltInBrowserPanel";

import {
  resetAppMenuCommandsForTests,
} from "../../lib/appMenuCommands";

import type { BuiltInBrowserStatus } from "../../../shared/types/builtInBrowser";

import { makeBuiltInBrowserStatus } from "./__fixtures__/builtInBrowserStatus";

import { dismissToast, getToasts } from "../app/toast/toastStore";

import { useAppStore } from "../../state/appStore";

import {
  holdRemoteBrowserOpen,
  resetRemoteBrowserOpensForTests,
} from "../../lib/pendingRemoteBrowserOpens";

const browserStatus: BuiltInBrowserStatus = makeBuiltInBrowserStatus();

/**
 * A ResizeObserver the test can actually resize.
 *
 * The toolbar decides what it can afford from its own measured width, so a
 * stub that never fires would test every layout at "unmeasured" — which is the
 * one width that was never broken.
 */

const resizeObservers: MockResizeObserver[] = [];

class MockResizeObserver {
  callback: ResizeObserverCallback;
  targets: Element[] = [];
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    resizeObservers.push(this);
  }
  observe = (target: Element) => {
    this.targets.push(target);
  };
  unobserve = vi.fn();
  disconnect = () => {
    const index = resizeObservers.indexOf(this);
    if (index >= 0) resizeObservers.splice(index, 1);
  };
}

/** Drag the pane to `width` and let the toolbar re-decide. */

let nextFrameId = 0;

let nextFrameNow = 0;

const frameTimers = new Map<number, ReturnType<typeof setTimeout>>();

/** A chat on this computer: settings and port probes go to it. */

const REMOTE_PIN = {
  kind: "remote",
  key: "remote:target-studio:project-a",
  targetId: "target-studio",
  runtimeName: "Mac Studio",
  projectId: "project-a",
  rootPath: "/remote/repo-a",
  displayName: "repo-a",
} as const;

/** The mounted status, with the fields a test needs to vary. */

function installBrowserApi() {
  // Several parts of the panel listen (the panel, the key button), as in the preload.
  const eventListeners = new Set<(event: unknown) => void>();
  let remoteRequestListener: ((event: unknown) => void) | null = null;
  const api = {
    getStatus: vi.fn().mockResolvedValue(browserStatus),
    getProfileDiagnostics: vi.fn().mockResolvedValue({
      partition: "persist:ade-browser",
      storageProfileKey: "global",
      persistentProfile: true,
      cookieCount: 4,
      persistentCookieCount: 3,
      sessionCookieCount: 1,
      cookieDomains: ["github.com", "aws.amazon.com"],
      cacheSizeBytes: 2048,
      persistedPermissionDecisionCount: 1,
      tabRestorationEnabled: true,
      lastStorageFlushAt: "2026-05-12T00:00:00.000Z",
    }),
    listPermissions: vi.fn().mockResolvedValue({
      permissions: [{
        permission: "geolocation",
        origin: "https://example.test",
        embeddingOrigin: null,
        decision: "block",
        updatedAt: "2026-05-12T00:00:00.000Z",
      }],
    }),
    clearPermissions: vi.fn().mockResolvedValue({ removed: 1, permissions: [] }),
    setBounds: vi.fn().mockResolvedValue(browserStatus),
    navigate: vi.fn().mockResolvedValue(browserStatus),
    createTab: vi.fn().mockResolvedValue(browserStatus),
    switchTab: vi.fn().mockResolvedValue(browserStatus),
    closeTab: vi.fn().mockResolvedValue(browserStatus),
    reload: vi.fn().mockResolvedValue(browserStatus),
    goBack: vi.fn().mockResolvedValue(browserStatus),
    goForward: vi.fn().mockResolvedValue(browserStatus),
    stop: vi.fn().mockResolvedValue(browserStatus),
    startInspect: vi.fn().mockResolvedValue(browserStatus),
    stopInspect: vi.fn().mockResolvedValue(browserStatus),
    captureScreenshot: vi.fn().mockResolvedValue({
      dataUrl: "data:image/png;base64,underlay",
      width: 640,
      height: 360,
      capturedAt: "2026-09-07T00:00:00.000Z",
    }),
    selectPoint: vi.fn(),
    selectCurrent: vi.fn(),
    clearSelection: vi.fn().mockResolvedValue(undefined),
    setEmulation: vi.fn().mockResolvedValue({
      tabId: "tab-1",
      emulation: null,
      presets: [],
      status: browserStatus,
    }),
    setZoom: vi.fn().mockResolvedValue({ tabId: "tab-1", zoomFactor: 1.1, status: browserStatus }),
    findInPage: vi.fn().mockResolvedValue({
      tabId: "tab-1",
      text: "widget",
      requestId: 1,
      activeMatchOrdinal: 1,
      matches: 12,
      finalUpdate: false,
      status: browserStatus,
    }),
    stopFindInPage: vi.fn().mockResolvedValue({ tabId: "tab-1", stopped: true, status: browserStatus }),
    // Opening the find bar asks main to move the OS keyboard off the page's
    // WebContentsView; the claim decides which window answers a forwarded open.
    focusHost: vi.fn().mockResolvedValue({ focused: true }),
    claimRemoteRequest: vi.fn().mockResolvedValue({ claimed: true }),
    setDevTools: vi.fn().mockResolvedValue({
      tabId: "tab-1",
      devToolsOpen: true,
      mode: "right",
      status: browserStatus,
    }),
    setNetworkLogging: vi.fn().mockResolvedValue({
      tabId: "tab-1",
      enabled: true,
      entryCount: 0,
      status: browserStatus,
    }),
    // `{ servers }`, which is what `DevServersResult` declares and what the
    // service actually returns — the mock used to hand back a bare array and
    // only passed because the normalizer accepted either.
    getDevServers: vi.fn().mockResolvedValue({
      servers: [{ url: "http://localhost:5173", port: 5173, command: "npm run dev" }],
    }),
    exportHar: vi.fn(),
    startRecording: vi.fn(),
    stopRecording: vi.fn().mockResolvedValue({
      tabId: "tab-1",
      path: "/tmp/ade/browser-recording-1.mp4",
      relativePath: ".ade/artifacts/browser-recording-1.mp4",
      durationMs: 42_000,
      fps: 60,
      frameCount: 2520,
      format: "mp4",
      mimeType: "video/mp4",
      caption: null,
      manifestPath: null,
      status: browserStatus,
    }),
    loginImport: {
      capabilities: vi.fn(),
      listSources: vi.fn().mockResolvedValue({
        platform: "darwin",
        sources: [
          {
            id: "chrome:default",
            browserId: "chrome",
            browserName: "Chrome",
            engine: "chromium",
            profileId: "Default",
            profileName: "Default",
            status: "ready",
            reason: null,
            settingsPaneId: null,
          },
          {
            id: "safari:main",
            browserId: "safari",
            browserName: "Safari",
            engine: "safari",
            profileId: "main",
            profileName: "Main",
            status: "needs_full_disk_access",
            reason: "Let ADE read Safari's cookies by granting Full Disk Access.",
            settingsPaneId: "macos-full-disk-access",
          },
        ],
        capabilities: { platform: "darwin", anySupported: true, browsers: [] },
      }),
      listDomains: vi.fn().mockResolvedValue({
        ok: true,
        sourceId: "chrome:default",
        domains: [{ domain: "github.com", cookieCount: 12, expiredCount: 0, sessionCookieCount: 2 }],
        unreadableCount: 0,
      }),
      import: vi.fn(),
    },
    onEvent: vi.fn((listener: (event: unknown) => void) => {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    }),
    localizeRemoteUrl: vi.fn(async ({ url }: { url: string }) => ({
      url: url.replace(/\/\/[^/]+/, "//127.0.0.1:52413"),
      forward: {
        machineKey: "target-studio",
        machineLabel: "Mac Studio",
        remotePort: Number(new URL(url).port),
        remoteOrigin: new URL(url).origin,
        localPort: 52413,
        localOrigin: "http://127.0.0.1:52413",
      },
    })),
    acknowledgeRemoteRequest: vi.fn().mockResolvedValue({ ok: true }),
    onRemoteRequest: vi.fn((listener: (event: unknown) => void) => {
      remoteRequestListener = listener;
      return () => {
        remoteRequestListener = null;
      };
    }),
    emitRemoteRequest: (event: unknown) => remoteRequestListener?.(event),
  };
  Object.defineProperty(window, "ade", {
    configurable: true,
    value: {
      builtInBrowser: api,
      zoom: {
        getFactor: vi.fn(() => 1),
      },
      agentChat: {
        saveTempAttachment: vi.fn(),
      },
      app: {
        openExternal: vi.fn().mockResolvedValue(undefined),
        openSystemSettingsPane: vi.fn().mockResolvedValue({ opened: true }),
        revealPath: vi.fn().mockResolvedValue(undefined),
        readClipboardText: vi.fn().mockResolvedValue(""),
      },
      projectConfig: {
        get: vi.fn().mockResolvedValue({
          shared: {},
          local: {},
          effective: { browser: { linkOpenMode: "in-app" } },
        }),
        save: vi.fn().mockResolvedValue(undefined),
      },
      iosSimulator: {
        getStatus: vi.fn().mockResolvedValue({
          platform: "darwin",
          supported: true,
          tools: [],
          activeDevice: {
            udid: "sim-1",
            name: "iPhone 17 Pro",
            runtime: "iOS 19.0",
            state: "Booted",
            isAvailable: true,
          },
          activeSession: null,
        }),
      },
      localhost: {
        probePort: vi.fn().mockResolvedValue(false),
      },
    },
  });
  return {
    api,
    emit: (event: unknown) => {
      for (const listener of [...eventListeners]) listener(event);
    },
  };
}

/** Radix opens menus on pointerdown, and jsdom has none of the pointer plumbing. */

function installRadixDomShims(): void {
  const proto = window.HTMLElement.prototype as unknown as Record<string, unknown>;
  proto.hasPointerCapture = vi.fn(() => false);
  proto.setPointerCapture = vi.fn();
  proto.releasePointerCapture = vi.fn();
  proto.scrollIntoView = vi.fn();
}

/**
 * Open a Radix dropdown by its trigger's accessible name.
 *
 * Keyboard rather than pointer: jsdom has no PointerEvent, so Radix's
 * `button === 0` guard on pointerdown never passes there.
 */

async function openMenu(label: string): Promise<void> {
  fireEvent.keyDown(await screen.findByLabelText(label), { key: "Enter" });
}

beforeEach(() => {
  resizeObservers.length = 0;
  nextFrameId = 0;
  nextFrameNow = 0;
  installRadixDomShims();
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const id = ++nextFrameId;
    const timer = setTimeout(() => {
      frameTimers.delete(id);
      nextFrameNow += 100;
      callback(nextFrameNow);
    }, 0);
    frameTimers.set(id, timer);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    const timer = frameTimers.get(id);
    if (timer) clearTimeout(timer);
    frameTimers.delete(id);
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
    x: 10,
    y: 20,
    left: 10,
    top: 20,
    right: 650,
    bottom: 380,
    width: 640,
    height: 360,
    toJSON: () => ({}),
  } as DOMRect));
});

afterEach(() => {
  cleanup();
  // Tunnels a case saved for its tabs must not describe the next case's tabs.
  window.localStorage.removeItem("ade.browser.tabTunnels.v1");
  // Claim registries are module state: a panel that unmounted without its
  // effect cleanup running would answer the next case's command.
  resetAppMenuCommandsForTests();
  /*
    Radix marks `document.body` inert while a modal menu is up and does not
    always take it off again once the tree the menu belonged to is unmounted.
    `<body inert>` never happens in the app, but left standing here it makes
    every later case look like a hidden pane to the two claims that (rightly)
    refuse to answer inside one.
  */
  document.body.removeAttribute("inert");
  // The toast store is module state, so a toast raised by one case is visible
  // to the next one's assertions unless it is cleared here.
  for (const toast of getToasts()) dismissToast(toast.id);
  for (const timer of frameTimers.values()) clearTimeout(timer);
  frameTimers.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useAppStore.setState({ projectBinding: null } as never);
  resetRemoteBrowserOpensForTests();
  delete (window as unknown as { ade?: unknown }).ade;
});

describe("ChatBuiltInBrowserPanel", () => {
  it("exposes global profile diagnostics and permission removal only through the trusted renderer", async () => {
    const { api } = installBrowserApi();
    render(<ChatBuiltInBrowserPanel sessionId="chat-1" />);

    await openMenu("More browser options");
    fireEvent.click(await screen.findByText("Profile…"));

    expect(await screen.findByText("Global authenticated profile")).toBeTruthy();
    expect(await screen.findByText(/4 cookies · 3 persistent · 1 session/)).toBeTruthy();
    expect(screen.getByText(/github\.com, aws\.amazon\.com/)).toBeTruthy();
    expect(screen.getByText(/https:\/\/example\.test · geolocation/)).toBeTruthy();

    fireEvent.click(screen.getByText("Remove"));

    await waitFor(() => {
      expect(api.clearPermissions).toHaveBeenCalledWith({
        origin: "https://example.test",
        permission: "geolocation",
      });
    });
    expect(await screen.findByText("No remembered allow or block decisions.")).toBeTruthy();
  });

  it("keeps tab webContents owned by the main browser service across panel mounts", async () => {
    const { api } = installBrowserApi();

    const firstMount = render(<ChatBuiltInBrowserPanel sessionId="chat-1" />);

    await waitFor(() => expect(api.getStatus).toHaveBeenCalled());
    firstMount.unmount();

    render(<ChatBuiltInBrowserPanel sessionId="chat-1" />);

    await waitFor(() => expect(api.getStatus).toHaveBeenCalledTimes(2));

    expect(api.createTab).not.toHaveBeenCalled();
    // Tabs are the main service's WebContentsViews, never renderer <webview>
    // nodes — a remount must not build a second, renderer-owned browser.
    expect(document.querySelector("webview")).toBeNull();
  });

  it("drains a remote open held while the Browser pane was unmounted", async () => {
    const { api } = installBrowserApi();
    holdRemoteBrowserOpen(REMOTE_PIN, {
      requestId: "bbr-held",
      url: "http://127.0.0.1:8080/admin",
      laneId: "lane-1",
      chatSessionId: "chat-1",
      openPanel: true,
      requestedAt: "2026-09-07T00:00:00.000Z",
    });

    render(<ChatBuiltInBrowserPanel sessionId="chat-1" runtimePin={REMOTE_PIN} />);

    fireEvent.click(await screen.findByText("Allow once"));

    await waitFor(() => {
      expect(api.navigate).toHaveBeenCalledWith(
        expect.objectContaining({ url: "http://127.0.0.1:8080/admin" }),
        REMOTE_PIN,
      );
    });
    await waitFor(() => {
      expect(api.acknowledgeRemoteRequest).toHaveBeenCalledWith(
        expect.objectContaining({ requestId: "bbr-held", accepted: true }),
        REMOTE_PIN,
      );
    });
  });

  it("drains two held remote opens one grant at a time", async () => {
    const { api } = installBrowserApi();
    holdRemoteBrowserOpen(REMOTE_PIN, {
      requestId: "bbr-held-1",
      url: "http://127.0.0.1:8080/admin",
      laneId: "lane-1",
      chatSessionId: "chat-1",
      openPanel: true,
      requestedAt: "2026-09-07T00:00:00.000Z",
    });
    holdRemoteBrowserOpen(REMOTE_PIN, {
      requestId: "bbr-held-2",
      url: "http://127.0.0.1:9999/",
      laneId: "lane-1",
      chatSessionId: "chat-1",
      openPanel: true,
      requestedAt: "2026-09-07T00:00:01.000Z",
    });

    render(<ChatBuiltInBrowserPanel sessionId="chat-1" runtimePin={REMOTE_PIN} />);

    expect(await screen.findByText("Agent wants to reach port 8080 on Mac Studio")).toBeTruthy();
    expect(screen.queryByText("Agent wants to reach port 9999 on Mac Studio")).toBeNull();
    fireEvent.click(screen.getByText("Allow once"));

    await waitFor(() => {
      expect(api.navigate).toHaveBeenCalledWith(
        expect.objectContaining({ url: "http://127.0.0.1:8080/admin" }),
        REMOTE_PIN,
      );
    });

    expect(await screen.findByText("Agent wants to reach port 9999 on Mac Studio")).toBeTruthy();
    fireEvent.click(screen.getByText("Allow once"));

    await waitFor(() => {
      expect(api.navigate).toHaveBeenCalledWith(
        expect.objectContaining({ url: "http://127.0.0.1:9999/" }),
        REMOTE_PIN,
      );
    });
  });

  it("asks for a human grant before an agent's forwarded open reaches a new port", async () => {
    const { api } = installBrowserApi();

    render(<ChatBuiltInBrowserPanel sessionId="chat-1" runtimePin={REMOTE_PIN} />);
    await waitFor(() => expect(api.onRemoteRequest).toHaveBeenCalled());

    api.emitRemoteRequest({
      requestId: "bbr-1",
      url: "http://127.0.0.1:8080/admin",
      laneId: "lane-1",
      chatSessionId: "chat-1",
      openPanel: true,
      requestedAt: "2026-09-07T00:00:00.000Z",
    });

    expect(await screen.findByText("Agent wants to reach port 8080 on Mac Studio")).toBeTruthy();
    // Nothing loads and no forward opens until a person answers.
    expect(api.navigate).not.toHaveBeenCalled();
    expect(api.localizeRemoteUrl).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("Allow once"));

    await waitFor(() => {
      expect(api.navigate).toHaveBeenCalledWith(
        expect.objectContaining({ url: "http://127.0.0.1:8080/admin" }),
        REMOTE_PIN,
      );
    });
    await waitFor(() => {
      expect(api.acknowledgeRemoteRequest).toHaveBeenCalledWith(
        expect.objectContaining({ requestId: "bbr-1", accepted: true }),
        REMOTE_PIN,
      );
    });

    // An address on one of this window's own forwards loads the remote port
    // behind it, so that port is the one a person is asked about, never the
    // meaningless forward port.
    (api as unknown as { describeOwnForward: unknown }).describeOwnForward = vi.fn(async ({ url }: { url: string }) => (
      new URL(url).port === "52413"
        ? { machineKey: "target-studio", machineLabel: "Mac Studio", remotePort: 3000, remoteOrigin: "http://localhost:3000", localPort: 52413, localOrigin: "http://127.0.0.1:52413" }
        : null
    ));
    api.emitRemoteRequest({
      requestId: "bbr-forward",
      url: "http://127.0.0.1:52413/settings",
      laneId: "lane-1",
      chatSessionId: "chat-1",
      openPanel: true,
      requestedAt: "2026-09-07T00:00:01.000Z",
    });
    expect(await screen.findByText("Agent wants to reach port 3000 on Mac Studio")).toBeTruthy();
    expect(screen.queryByText("Agent wants to reach port 52413 on Mac Studio")).toBeNull();
  });

  it("ignores a forwarded open addressed to a different chat", async () => {
    // The preload fanout now delivers to every panel mounted for this pin, so
    // two panels would both navigate and both ack the same request. A request
    // that names a chat belongs to the panel that IS that chat.
    const { api } = installBrowserApi();

    render(<ChatBuiltInBrowserPanel sessionId="chat-1" runtimePin={REMOTE_PIN} />);
    await waitFor(() => expect(api.onRemoteRequest).toHaveBeenCalled());

    api.emitRemoteRequest({
      requestId: "bbr-other",
      url: "http://127.0.0.1:8080/admin",
      laneId: "lane-1",
      chatSessionId: "chat-2",
      openPanel: true,
      requestedAt: "2026-09-07T00:00:00.000Z",
    });

    await Promise.resolve();
    expect(api.navigate).not.toHaveBeenCalled();
    expect(api.acknowledgeRemoteRequest).not.toHaveBeenCalled();
    expect(screen.queryByText("Allow once")).toBeNull();
  });

  it("still answers a forwarded open that names no chat of its own", async () => {
    // A request from outside any chat is the project-level pane's to answer;
    // dropping it would make `ade browser open` silently do nothing.
    const { api } = installBrowserApi();

    render(<ChatBuiltInBrowserPanel sessionId="chat-1" runtimePin={REMOTE_PIN} />);
    await waitFor(() => expect(api.onRemoteRequest).toHaveBeenCalled());

    api.emitRemoteRequest({
      requestId: "bbr-bare",
      url: "http://127.0.0.1:8080/admin",
      openPanel: true,
      requestedAt: "2026-09-07T00:00:00.000Z",
    });

    expect(await screen.findByText("Agent wants to reach port 8080 on Mac Studio")).toBeTruthy();
    // Even the panel that takes it asks first: the windows that race for an
    // unaddressed request are in different renderers, so main is the only place
    // the tie can be broken.
    expect(api.claimRemoteRequest).toHaveBeenCalledWith({ requestId: "bbr-bare" });
  });

  it("stands down from a forwarded open another window already claimed", async () => {
    /*
      The reported duplicate: two ADE windows on Work, both showing the Browser
      tool for the same pinned machine, both passing the lane/chat filters
      because the request names neither. Both used to navigate and both used to
      ack. Main hands the request to exactly one of them.
    */
    const { api } = installBrowserApi();
    api.claimRemoteRequest.mockResolvedValue({ claimed: false });

    render(<ChatBuiltInBrowserPanel sessionId="chat-1" runtimePin={REMOTE_PIN} />);
    await waitFor(() => expect(api.onRemoteRequest).toHaveBeenCalled());

    api.emitRemoteRequest({
      requestId: "bbr-bare",
      url: "http://127.0.0.1:8080/admin",
      openPanel: true,
      requestedAt: "2026-09-07T00:00:00.000Z",
    });

    await waitFor(() => expect(api.claimRemoteRequest).toHaveBeenCalled());
    expect(screen.queryByText("Agent wants to reach port 8080 on Mac Studio")).toBeNull();
    expect(api.navigate).not.toHaveBeenCalled();
    expect(api.acknowledgeRemoteRequest).not.toHaveBeenCalled();
  });

  it("answers a forwarded open on a build whose main cannot arbitrate", async () => {
    // An older main process has no claim route. Refusing to act would make
    // `ade browser open` do nothing at all, which is worse than a duplicate.
    const { api } = installBrowserApi();
    api.claimRemoteRequest.mockRejectedValue(new Error("No handler registered"));

    render(<ChatBuiltInBrowserPanel sessionId="chat-1" runtimePin={REMOTE_PIN} />);
    await waitFor(() => expect(api.onRemoteRequest).toHaveBeenCalled());

    api.emitRemoteRequest({
      requestId: "bbr-bare",
      url: "http://127.0.0.1:8080/admin",
      openPanel: true,
      requestedAt: "2026-09-07T00:00:00.000Z",
    });

    expect(await screen.findByText("Agent wants to reach port 8080 on Mac Studio")).toBeTruthy();
  });

  it("acknowledges the moment the bar goes up, so the 5s CLI wait does not lapse", async () => {
    const { api } = installBrowserApi();

    render(<ChatBuiltInBrowserPanel sessionId="chat-1" runtimePin={REMOTE_PIN} />);
    await waitFor(() => expect(api.onRemoteRequest).toHaveBeenCalled());

    api.emitRemoteRequest({
      requestId: "bbr-3",
      url: "http://127.0.0.1:9999/",
      laneId: "lane-1",
      chatSessionId: "chat-1",
      openPanel: true,
      requestedAt: "2026-09-07T00:00:00.000Z",
    });

    expect(await screen.findByText("Agent wants to reach port 9999 on Mac Studio")).toBeTruthy();
    // Nobody answers an approval bar inside the requester's 5s ack window, so
    // the desktop says "taken, a person is deciding" and the CLI exits 0.
    await waitFor(() => {
      expect(api.acknowledgeRemoteRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: "bbr-3",
          accepted: true,
          awaitingApproval: true,
        }),
        REMOTE_PIN,
      );
    });
    expect(api.navigate).not.toHaveBeenCalled();
  });

  it("acknowledges a refusal so the waiting CLI stops guessing", async () => {
    const { api } = installBrowserApi();

    render(<ChatBuiltInBrowserPanel sessionId="chat-1" runtimePin={REMOTE_PIN} />);
    await waitFor(() => expect(api.onRemoteRequest).toHaveBeenCalled());

    api.emitRemoteRequest({
      requestId: "bbr-2",
      url: "http://localhost:5432/",
      laneId: null,
      chatSessionId: null,
      openPanel: true,
      requestedAt: "2026-09-07T00:00:00.000Z",
    });

    fireEvent.click(await screen.findByText("Deny"));

    await waitFor(() => {
      expect(api.acknowledgeRemoteRequest).toHaveBeenCalledWith(
        expect.objectContaining({ requestId: "bbr-2", accepted: false }),
        REMOTE_PIN,
      );
    });
    expect(api.navigate).not.toHaveBeenCalled();
  });

  /**
   * The strip was a row of buttons with no tab semantics at all: a screen
   * reader announced N unrelated buttons instead of "tab 2 of 3, selected",
   * and Tab walked into every one of them. The fix is a real tablist with
   * roving tabIndex, so these assert the three parts a reader depends on —
   * container role, per-tab selection state, and arrow-key movement that also
   * switches the tab.
   */

  /**
   * A shell session has no chat, draft or agent CLI behind the pane, so
   * `onAddContext` is absent. Everything that ends in an insert is REMOVED —
   * not disabled with a tooltip, because there is no state here that will ever
   * change into one.
   */
});
