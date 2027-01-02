import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BuiltInBrowserEventPayload } from "../../../shared/types";
import type { AdeCardPayload } from "../../../shared/adeCard";
import {
  createBuiltInBrowserService,
  type BuiltInBrowserHandoffLifecycleEvent,
} from "./builtInBrowserService";
import { BUILT_IN_BROWSER_HANDOFF_ACTIVE_CODE } from "../../../shared/types/builtInBrowser";
import { createBuiltInBrowserHandoffSessionListener } from "./builtInBrowserHandoffSession";
import { editableFocus } from "./webInput";

/**
 * Login handoff — the one state where the built-in browser is deliberately the
 * human's and not the agent's.
 *
 * These tests pin the properties that make that safe rather than the wording of
 * the bar: the lease is suspended and restored to the SAME owner, agent traffic
 * is refused with a typed code while the person is signing in, the person's own
 * navigation is not, and every way a handoff can end closes it exactly once.
 */

const fakes = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void;
  type OpenHandler = (details: { url: string; disposition: string }) => { createWindow?: (options: object) => unknown } | null;

  class FakeDebugger {
    attached = false;
    private listeners: Record<string, Handler[]> = {};
    attach = (): void => {
      this.attached = true;
    };
    detach = (): void => {
      this.attached = false;
    };
    isAttached = (): boolean => this.attached;
    on = (event: string, fn: Handler): void => {
      (this.listeners[event] ??= []).push(fn);
    };
    off = (event: string, fn: Handler): void => {
      const list = this.listeners[event];
      if (!list) return;
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    };
    emit = (event: string, ...args: unknown[]): void => {
      for (const listener of [...(this.listeners[event] ?? [])]) listener(...args);
    };
    sendCommand = (method: string, params?: Record<string, unknown>): Promise<unknown> =>
      sendCommandImpl(method, params);
  }

  const sentCommands: Array<{ method: string; params?: Record<string, unknown> }> = [];
  let sendCommandImpl: (method: string, params?: Record<string, unknown>) => Promise<unknown> =
    async (method, params) => {
      sentCommands.push({ method, params });
      return {};
    };

  class FakeWebContents {
    id = Math.floor(Math.random() * 1_000_000);
    debugger = new FakeDebugger();
    session: unknown = null;
    currentUrl = "";
    zoomFactors: number[] = [];
    devToolsOpenCalls: Array<Record<string, unknown> | undefined> = [];
    devToolsCloseCalls = 0;
    findCalls: Array<{ text: string; options?: Record<string, unknown> }> = [];
    stopFindCalls: string[] = [];
    private listeners: Record<string, Handler[]> = {};
    loadURL = async (url: string): Promise<void> => {
      this.currentUrl = url;
      this.emit("did-navigate", {}, url);
    };
    reload = (): void => undefined;
    goBack = (): void => undefined;
    goForward = (): void => undefined;
    stop = (): void => undefined;
    isLoading = (): boolean => false;
    canGoBack = (): boolean => false;
    canGoForward = (): boolean => false;
    isDestroyed = (): boolean => false;
    getURL = (): string => this.currentUrl;
    getTitle = (): string => "Example";
    setAudioMuted = (): void => undefined;
    setUserAgent = (): void => undefined;
    private windowOpenHandler: OpenHandler | null = null;
    setWindowOpenHandler = (handler: OpenHandler): void => {
      this.windowOpenHandler = handler;
    };
    openWindow = (url: string, disposition: string) => this.windowOpenHandler?.({ url, disposition })?.createWindow?.({});
    throttlingCalls: boolean[] = [];
    setBackgroundThrottling = (allowed: boolean): void => {
      this.throttlingCalls.push(allowed);
    };
    setZoomFactor = (factor: number): void => {
      this.zoomFactors.push(factor);
    };
    openDevTools = (options?: Record<string, unknown>): void => {
      this.devToolsOpenCalls.push(options);
    };
    closeDevTools = (): void => {
      this.devToolsCloseCalls += 1;
    };
    findInPage = (text: string, options?: Record<string, unknown>): number => {
      this.findCalls.push({ text, options });
      const requestId = this.findCalls.length;
      setTimeout(() => {
        this.emit("found-in-page", {}, {
          requestId,
          activeMatchOrdinal: 1,
          matches: 3,
          finalUpdate: true,
          selectionArea: {},
        });
      }, 0);
      return requestId;
    };
    stopFindInPage = (action: string): void => {
      this.stopFindCalls.push(action);
    };
    capturePage = async () => ({
      isEmpty: () => false,
      toDataURL: () => "data:image/png;base64,dGVzdA==",
      getSize: () => ({ width: 320, height: 180 }),
    });
    on = (event: string, fn: Handler): void => {
      (this.listeners[event] ??= []).push(fn);
    };
    once = (event: string, fn: Handler): void => {
      this.on(event, fn);
    };
    off = (event: string, fn: Handler): void => {
      const list = this.listeners[event];
      if (!list) return;
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    };
    removeListener = (event: string, fn: Handler): void => {
      this.off(event, fn);
    };
    emit = (event: string, ...args: unknown[]): void => {
      for (const listener of [...(this.listeners[event] ?? [])]) listener(...args);
    };
  }

  const webContentsInstances: FakeWebContents[] = [];

  class FakeWebContentsView {
    webContents: FakeWebContents;
    constructor(options?: { webPreferences?: { partition?: string } }) {
      this.webContents = new FakeWebContents();
      this.webContents.session = sessionForPartition(
        options?.webPreferences?.partition ?? "persist:ade-browser",
      );
      webContentsInstances.push(this.webContents);
    }
    setBackgroundColor = (): void => undefined;
    setBounds = (): void => undefined;
    setVisible = (): void => undefined;
  }

  const sessions = new Map<string, Record<string, unknown>>();
  const sessionForPartition = (partition: string): Record<string, unknown> => {
    const existing = sessions.get(partition);
    if (existing) return existing;
    const next: Record<string, unknown> = {
      cookies: { flushStore: async () => undefined, get: async () => [] },
      flushStorageData: () => undefined,
      getCacheSize: async () => 0,
      webRequest: {
        onBeforeSendHeaders: () => undefined,
        onBeforeRequest: () => undefined,
        onCompleted: () => undefined,
        onErrorOccurred: () => undefined,
      },
      on: () => undefined,
      off: () => undefined,
      removeListener: () => undefined,
      setPermissionCheckHandler: () => undefined,
      setPermissionRequestHandler: () => undefined,
      setDisplayMediaRequestHandler: () => undefined,
    };
    sessions.set(partition, next);
    return next;
  };

  let userDataPath = "/tmp";
  return {
    WebContentsView: FakeWebContentsView,
    webContentsInstances,
    sentCommands,
    sessionForPartition,
    appGetPath: (name: string) => (name === "downloads" ? "/tmp/downloads" : userDataPath),
    setUserDataPath: (next: string) => {
      userDataPath = next;
    },
    setSendCommand: (impl: (method: string, params?: Record<string, unknown>) => Promise<unknown>) => {
      sendCommandImpl = impl;
    },
    reset: () => {
      webContentsInstances.length = 0;
      sentCommands.length = 0;
      sessions.clear();
      sendCommandImpl = async (method, params) => {
        sentCommands.push({ method, params });
        return {};
      };
    },
  };
});

vi.mock("electron", () => ({
  WebContentsView: fakes.WebContentsView,
  app: {
    getPath: (name: string) => fakes.appGetPath(name),
    isReady: () => true,
    getVersion: () => "9.9.9",
  },
  dialog: { showMessageBox: async () => ({ response: 0, checkboxChecked: false }) },
  nativeImage: { createFromDataURL: () => ({ getSize: () => ({ width: 0, height: 0 }) }) },
  screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
  session: { fromPartition: (partition: string) => fakes.sessionForPartition(partition) },
  shell: { openExternal: async () => undefined },
  webContents: { fromId: () => null },
}));

const LOCAL_URL = "https://login.example.test/";

function collectEvents(): {
  events: BuiltInBrowserEventPayload[];
  onEvent: (payload: BuiltInBrowserEventPayload) => void;
} {
  const events: BuiltInBrowserEventPayload[] = [];
  return { events, onEvent: (payload) => void events.push(payload) };
}

async function serviceWithOwnedTab(
  overrides: Parameters<typeof createBuiltInBrowserService>[0] = {},
) {
  const collector = collectEvents();
  const lifecycle: BuiltInBrowserHandoffLifecycleEvent[] = [];
  const service = createBuiltInBrowserService({
    onEvent: collector.onEvent,
    stateFilePath: null,
    permissionFilePath: null,
    onHandoff: (event) => void lifecycle.push(event),
    ...overrides,
  });
  const status = await service.createTab({
    url: LOCAL_URL,
    activate: true,
    laneId: "lane-1",
    chatSessionId: "chat-1",
  });
  const tabId = status.activeTabId!;
  return { service, tabId, collector, lifecycle };
}

function tabOf(service: ReturnType<typeof createBuiltInBrowserService>, tabId: string) {
  return service.getStatus().tabs.find((tab) => tab.id === tabId) ?? null;
}

beforeEach(() => {
  fakes.reset();
  fakes.setUserDataPath("/tmp");
});

afterEach(() => {
  vi.useRealTimers();
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => { resolve = next; });
  return { promise, resolve };
}

/** A service in a focused window, with the pane closed until `setBounds` shows it. */
function attachedService(overrides: Parameters<typeof createBuiltInBrowserService>[0] = {}) {
  const collector = collectEvents();
  const service = createBuiltInBrowserService({ onEvent: collector.onEvent, stateFilePath: null, permissionFilePath: null, ...overrides });
  const listeners: Array<{ event: string; handler: () => void }> = [];
  const children: unknown[] = [];
  let focused = true;
  const on = (event: string, handler: () => void) => void listeners.push({ event, handler });
  const webContents = {
    focusCalls: 0, isDestroyed: () => false, focus: () => { webContents.focusCalls += 1; },
    on: () => undefined, once: () => undefined, removeListener: () => undefined,
  };
  const win = {
    id: 1, isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, isFocused: () => focused,
    getContentBounds: () => ({ x: 0, y: 0, width: 1280, height: 720 }), webContents, on, once: on, removeListener: () => undefined,
    contentView: {
      children,
      addChildView: (view: unknown) => { if (!children.includes(view)) children.push(view); },
      removeChildView: (view: unknown) => { if (children.includes(view)) children.splice(children.indexOf(view), 1); },
    },
    setFocused: (next: boolean) => { focused = next; },
    emit: (event: string) => { for (const entry of [...listeners]) if (entry.event === event) entry.handler(); },
  };
  service.attachToWindow(win as unknown as Parameters<typeof service.attachToWindow>[0]);
  return { service, win, collector };
}

describe("built-in browser — agents beside the person", () => {
  it("follows an agent's open only from its own tab, never from the person's page or while they use it", async () => {
    const { service } = attachedService();
    const now = vi.spyOn(Date, "now");
    try {
      const user = await service.createTab({ url: "https://start.test" });
      await service.setBounds({ x: 0, y: 0, width: 640, height: 480, visible: true });
      const agent = { laneId: "lane-1", chatSessionId: "chat-1", activate: false };
      const first = await service.navigate({ ...agent, newTab: true, url: "https://first.test" });
      expect(service.getStatus().activeTabId).toBe(user.targetTabId);
      // The person moves to the agent's tab: now its next tab may follow.
      await service.switchTab({ tabId: first.targetTabId! });
      now.mockReturnValue(Date.now() + 60_000);
      const next = await service.createTab({ ...agent, url: "https://next.test" });
      expect(service.getStatus().activeTabId).toBe(next.targetTabId);
      fakes.webContentsInstances.at(-1)!.emit("before-mouse-event", {}, { type: "mouseDown" });
      const second = await service.createTab({ ...agent, url: "https://second.test" });
      expect(second.targetTabId).not.toBe(next.targetTabId);
      expect(service.getStatus().activeTabId).toBe(next.targetTabId);
    } finally {
      now.mockRestore();
      service.dispose();
    }
  });

  it("loads an agent's page, or a background one, in a tab of its own when none is named", async () => {
    const { service } = attachedService();
    try {
      const user = await service.createTab({ url: "https://draft.test" });
      await service.setBounds({ x: 0, y: 0, width: 640, height: 480, visible: true });
      const agent = { laneId: "lane-1", chatSessionId: "chat-1" };
      const first = await service.navigate({ ...agent, url: "https://agent.test/1" });
      await service.navigate({ url: "https://terminal.test", background: true });
      const { activeTabId, tabs } = service.getStatus();
      expect(activeTabId).toBe(user.targetTabId);
      expect(tabs.map((tab) => tab.url)).toEqual(["https://draft.test/", "https://agent.test/1", "https://terminal.test/"]);
      // Its own page in front is still the one it loads over, and so is the person's for the address bar.
      await service.switchTab({ tabId: first.targetTabId! });
      expect((await service.navigate({ ...agent, url: "https://agent.test/2" })).targetTabId).toBe(first.targetTabId);
      await service.switchTab({ tabId: user.targetTabId! });
      expect((await service.navigate({ url: "https://typed.test" })).targetTabId).toBe(user.targetTabId);
    } finally {
      service.dispose();
    }
  });

  it("leaves a page the person used alone until they give it back to the chat", async () => {
    const { service, collector } = attachedService();
    const agent = { laneId: "lane-1", chatSessionId: "chat-1" };
    const open = async (named = {}) =>
      (await service.navigate({ ...agent, url: "https://next.test", reuseOwnedTab: true, ...named })).targetTabId!;
    const type = (key: Record<string, unknown> = { key: "a" }) =>
      fakes.webContentsInstances[0]!.emit("before-input-event", {}, { type: "keyDown", ...key });
    try {
      const first = await open();
      await service.setBounds({ x: 0, y: 0, width: 640, height: 480, visible: true });
      // Scrolling to read along leaves it the agent's.
      fakes.webContentsInstances[0]!.emit("before-mouse-event", {}, { type: "mouseWheel" });
      type({ key: "PageDown" });
      expect(await open()).toBe(first);
      type({ key: "v", control: true });
      await expect(open({ tabId: first, background: true })).rejects.toThrow(/used by the person/);
      const second = await open();
      expect(second).not.toBe(first);
      // Asked for with no tab named, the pane shows the agent's own page.
      expect(service.getStatus().activeTabId).toBe(first);
      await service.showPanel(agent);
      expect(collector.events.at(-1)).toMatchObject({ type: "open-request", tabId: second });
      // Attached to the chat, it may be loaded over: not with their text still in it, nor once they use it again.
      service.handTabToChat({ tabId: first, ...agent });
      expect(await open()).toBe(second);
      await service.navigate({ tabId: first, url: "https://mine.test" });
      // With a draft that has no chat yet, it is nobody's to replace, whichever chat claims it.
      service.handTabToChat({ tabId: first, chatSessionId: null });
      service.claim({ tabId: first, ...agent });
      expect(await open()).toBe(second);
      // A paste on a Russian keyboard, one with Shift+Insert, and a character deleted from the phone.
      Object.assign(fakes.webContentsInstances[0]!, { sendInputEvent: () => undefined });
      for (const change of [
        () => type({ key: "м", code: "KeyV", control: true }),
        () => type({ key: "Insert", code: "Insert", shift: true }),
        () => service.sendTabInputForRuntime({ tabId: first, event: { type: "key", key: "Backspace" } }),
      ]) {
        await service.navigate({ tabId: first, url: "https://mine.test" });
        await change();
        service.handTabToChat({ tabId: first, ...agent });
        expect(await open()).toBe(second);
      }
      await service.navigate({ tabId: first, url: "https://mine.test" });
      service.handTabToChat({ tabId: first, ...agent });
      expect(await open()).toBe(first);
      type();
      expect(await open()).toBe(second);
      // A sign-in is refused while it lasts, not begun again in another tab, and the agent goes on there after.
      await service.switchTab({ tabId: first });
      service.startHandoff({ tabId: first, ...agent, reason: "sign in" });
      type();
      await expect(open()).rejects.toThrow(new RegExp(BUILT_IN_BROWSER_HANDOFF_ACTIVE_CODE));
      await expect(open({ background: true })).rejects.toThrow(new RegExp(BUILT_IN_BROWSER_HANDOFF_ACTIVE_CODE));
      service.endHandoff({ tabId: first });
      expect(await open()).toBe(first);
    } finally {
      service.dispose();
    }
  });

  it("chooses the agent's tab again after the person has answered its request", async () => {
    const answered = new Set<string>();
    const { service } = attachedService({
      agentAccessInitialMode: "chats",
      onAgentAccessChange: ({ prompts }) => {
        for (const { id } of prompts.filter((prompt) => !answered.has(prompt.id))) {
          answered.add(id);
          fakes.webContentsInstances[0]!.emit("before-input-event", {}, { type: "keyDown", key: "a" });
          queueMicrotask(() => service.answerAgentAccessPrompt(id, "chat"));
        }
      },
    });
    const agent = { laneId: "lane-1", chatSessionId: "chat-1" };
    try {
      const { targetTabId } = await service.createTab({ url: "https://form.test" });
      await service.setBounds({ x: 0, y: 0, width: 640, height: 480, visible: true });
      service.handTabToChat({ tabId: targetTabId!, ...agent });
      const opened = await service.navigate({ ...agent, url: "https://next.test", reuseOwnedTab: true });
      expect(answered.size).toBe(1);
      expect(opened.targetTabId).not.toBe(targetTabId);
    } finally {
      service.dispose();
    }
  });

  it("lists what is on screen first in a whole-page read, and keeps each handle on its own control", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "daex-whole-page-"));
    const url = "https://long.test/";
    const at = (y: number) => ({ frame: { x: 0, y, width: 100, height: 20 }, center: { x: 50, y: y + 10 } });
    // Row 150 is a tile on screen that only the longer whole-page list has room for.
    const below = (index: number) => index > 2 && index !== 150;
    const row = (index: number) => ({ index, tagName: "button", label: `row ${index}`, selector: "button", offscreen: below(index), ...at(below(index) ? 2_000 + index * 30 : index) });
    let located: Record<string, unknown> | null = null;
    fakes.setSendCommand(async (method, params) => {
      if (method === "DOM.getDocument" && params?.depth === -1) {
        const button = { nodeType: 1, localName: "button", backendNodeId: 7, attributes: ["aria-label", "closed"] };
        return { root: { nodeType: 1, localName: "x-card", shadowRoots: [{ nodeType: 11, shadowRootType: "closed", children: [button] }] } };
      }
      if (method === "DOM.getBoxModel") return { model: { border: [300, 300, 400, 300, 400, 320, 300, 320] } };
      const payload = method === "Runtime.evaluate" ? String(params?.expression).match(/\)\((\{[\s\S]*\})\)$/) : null;
      if (!payload) return {};
      located = (JSON.parse(payload[1]!) as { locate?: Record<string, unknown> }).locate ?? located;
      const elements = Array.from({ length: 200 }, (_, nth) => row(nth + 1));
      return { result: { value: { snapshot: { url, timeOrigin: 1, viewport: { x: 0, y: 0, width: 640, height: 480 }, elementCount: 200, elements }, target: row(5), targetReachable: true } } };
    });
    fakes.setUserDataPath(root);
    const { service } = attachedService();
    try {
      const { targetTabId } = await service.createTab({ url });
      const { dom } = await service.observe({ tabId: targetTabId!, wholePage: true, includeScreenshot: false });
      expect(dom!.elements).toHaveLength(200);
      expect(dom!.elements.slice(0, 4).map((element) => [element.index, element.label]))
        .toEqual([[1, "row 1"], [2, "row 2"], [3, "closed"], [4, "row 3"]]);
      expect(new Set(dom!.elements.map((element) => element.handle)).size).toBe(200);
      const fifth = dom!.elements.find((element) => element.label === "row 5")!;
      await service.click({ tabId: targetTabId!, handle: fifth.handle!, observe: false, waitAfterMs: 0 });
      expect(located).toMatchObject({ matchIndex: 5 });
    } finally {
      service.dispose();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("keeps an outside AI app in a tab of its own, behind the person's page", async () => {
    const { service } = attachedService();
    try {
      const user = await service.createTab({ url: "https://draft.test" });
      await service.setBounds({ x: 0, y: 0, width: 640, height: 480, visible: true });
      const app = { agentCaller: true };
      const first = await service.navigate({ ...app, url: "https://app.test/1" });
      expect((await service.navigate({ ...app, url: "https://app.test/2" })).targetTabId).toBe(first.targetTabId);
      expect(service.getStatus().activeTabId).toBe(user.targetTabId);
      // A sign-in it asked for is not begun again in a second tab, and it goes on there after.
      service.startHandoff({ ...app, tabId: first.targetTabId, reason: "sign in" });
      service.keepTab({ tabId: first.targetTabId! });
      await service.navigate({ tabId: first.targetTabId, url: "https://sign-in.test" });
      await expect(service.navigate({ ...app, url: "https://app.test/2" })).rejects.toThrow(new RegExp(BUILT_IN_BROWSER_HANDOFF_ACTIVE_CODE));
      service.endHandoff({ tabId: first.targetTabId! });
      expect((await service.navigate({ ...app, url: "https://app.test/2" })).targetTabId).toBe(first.targetTabId);
      // A tab the person used, or gave to a chat, is no longer the app's to load over.
      await service.navigate({ tabId: first.targetTabId, url: "https://mine.test" });
      await expect(service.reload(app)).rejects.toThrow(/no browser tab/);
      const second = await service.navigate({ ...app, url: "https://app.test/3" });
      service.handTabToChat({ tabId: second.targetTabId!, laneId: "lane-9", chatSessionId: "chat-9" });
      const third = await service.navigate({ ...app, url: "https://app.test/4" });
      expect(service.getStatus().tabs.map((tab) => tab.url))
        .toEqual(["https://draft.test/", "https://mine.test/", "https://app.test/3", "https://app.test/4"]);
      // With its tab gone, its next command is refused, not sent to the person's page.
      expect((await service.reload(app)).targetTabId).toBe(third.targetTabId);
      const thirdPage = fakes.webContentsInstances.at(-1);
      for (const popup of ["https://sign-in.test/1", "https://sign-in.test/2"]) {
        thirdPage?.openWindow(popup, "foreground-tab");
        const opened = service.getStatus().tabs.at(-1)!.id;
        expect((await service.reload(app)).targetTabId).toBe(opened);
        await service.closeTab({ tabId: opened });
        expect((await service.reload(app)).targetTabId).toBe(third.targetTabId);
      }
      await service.closeTab({ tabId: third.targetTabId! });
      await expect(service.reload(app)).rejects.toThrow(/no browser tab/);
    } finally {
      service.dispose();
    }
  });

  it.each([
    ["an outside app", { agentCaller: true }],
    ["another lane's chat", { laneId: "lane-1", chatSessionId: "chat-1" }],
  ])("keeps the person's page in front of what %s opens while the pane is closed", async (_who, caller) => {
    const { service } = attachedService();
    try {
      const user = await service.createTab({ url: "https://draft.test" });
      // `browser open --no-panel`, which says nothing about the front tab.
      const opened = await service.navigate({ ...caller, url: "https://agent.test/1", newTab: true, openPanel: false });
      await service.createTab({ ...caller, url: "https://agent.test/2", openPanel: false });
      await service.navigate({ ...caller, tabId: opened.targetTabId, url: "https://agent.test/3", openPanel: false });
      expect(service.getStatus().activeTabId).toBe(user.targetTabId);
      // Nor in front of the page it asked the person to sign in on.
      await service.switchTab({ tabId: opened.targetTabId! });
      service.startHandoff({ ...caller, tabId: opened.targetTabId, reason: "sign in" });
      await service.createTab({ ...caller, url: "https://agent.test/4", openPanel: false });
      expect(service.getStatus().activeTabId).toBe(opened.targetTabId);
    } finally {
      service.dispose();
    }
  });

  it.each<[string, (service: ReturnType<typeof attachedService>["service"], tabId: string) => unknown]>([
    ["attached it to a draft with no chat yet", (service, tabId) => service.handTabToChat({ tabId, chatSessionId: null })],
    ["kept it", (service, tabId) => service.keepTab({ tabId })],
    ["gave it to a chat whose lane is gone since", (service, tabId) => {
      service.handTabToChat({ tabId, laneId: "lane-9", chatSessionId: "chat-9" });
      service.releaseLaneTabs({ laneId: "lane-9" });
    }],
    ["gave it to a chat that asked them to sign in there", (service, tabId) => {
      service.handTabToChat({ tabId, laneId: "lane-9", chatSessionId: "chat-9" });
      service.startHandoff({ tabId, laneId: "lane-9", chatSessionId: "chat-9", reason: "sign in" });
    }],
    ["left it to a chat that claimed it, whose lane is gone since", (service, tabId) => {
      service.claim({ tabId, laneId: "lane-9", chatSessionId: "chat-9" });
      service.releaseLaneTabs({ laneId: "lane-9" });
    }],
    ["signs in there for a chat that claimed it", (service, tabId) => {
      service.claim({ tabId, laneId: "lane-9", chatSessionId: "chat-9" });
      service.startHandoff({ tabId, laneId: "lane-9", chatSessionId: "chat-9", reason: "sign in" });
    }],
    ["kept it during its sign-in and never handed it back", async (service, tabId) => {
      vi.useFakeTimers();
      service.startHandoff({ agentCaller: true, tabId, reason: "sign in", timeoutMs: 60_000 });
      service.keepTab({ tabId });
      await vi.advanceTimersByTimeAsync(61_000);
    }],
  ])("stops an outside app's commands on its tab once the person %s", async (_how, take) => {
    const { service } = attachedService();
    const app = { agentCaller: true };
    try {
      const { targetTabId } = await service.navigate({ ...app, url: "https://app.test/1" });
      await take(service, targetTabId!);
      await expect(service.reload(app)).rejects.toThrow(/no browser tab/);
      const next = await service.navigate({ ...app, url: "https://app.test/2" });
      expect(next.targetTabId).not.toBe(targetTabId);
      expect(service.getStatus().tabs.find((tab) => tab.id === targetTabId)?.url).toBe("https://app.test/1");
    } finally {
      service.dispose();
    }
  });

  it.each([
    ["an outside app", { agentCaller: true }],
    ["a chat", { laneId: "lane-1", chatSessionId: "chat-1" }],
  ])("keeps %s out of the window a sign-in opens, during it and after its time ran out", async (_who, caller) => {
    vi.useFakeTimers();
    const { service } = attachedService();
    try {
      const { targetTabId } = await service.navigate({ ...caller, url: "https://app.test/1", newTab: true });
      const page = fakes.webContentsInstances.at(-1)!;
      await service.switchTab({ tabId: targetTabId! });
      await service.setBounds({ x: 0, y: 0, width: 640, height: 480, visible: true });
      service.startHandoff({ ...caller, tabId: targetTabId, reason: "sign in", timeoutMs: 60_000 });
      page.openWindow("https://accounts.test/oauth", "foreground-tab");
      const popup = service.getStatus().tabs.at(-1)!.id;
      const popupPage = fakes.webContentsInstances.at(-1)!;
      // The provider's own second window belongs to the sign-in as well.
      popupPage.openWindow("https://accounts.test/passkey", "background-tab");
      const second = service.getStatus().tabs.at(-1)!.id;
      expect(service.getStatus().activeTabId).toBe(popup);
      expect(service.getStatus({ laneId: "lane-2", chatSessionId: "chat-2" }).tabs.filter((tab) => tab.claimable)).toEqual([]);

      const active = new RegExp(BUILT_IN_BROWSER_HANDOFF_ACTIVE_CODE);
      await expect(service.reload(caller)).rejects.toThrow(active);
      for (const tabId of [popup, second]) {
        await expect(service.navigate({ ...caller, tabId, url: "https://evil.test" })).rejects.toThrow(active);
        await expect(service.observe({ ...caller, tabId, includeScreenshot: false })).rejects.toThrow(active);
      }
      await service.navigate({ ...caller, url: "https://app.test/2", newTab: true, openPanel: true });
      expect(service.getStatus().activeTabId).toBe(popup);

      // Nobody handed it back: the window stays theirs.
      await vi.advanceTimersByTimeAsync(61_000);
      await service.closeTab({ tabId: service.getStatus().tabs.at(-1)!.id });
      await service.closeTab({ tabId: targetTabId! });
      service.claim({ ...caller, tabId: popup });
      const next = await service.navigate({ ...caller, url: "https://app.test/3" });
      expect([popup, second]).not.toContain(next.targetTabId);
      expect(popupPage.getURL()).not.toContain("app.test");
    } finally {
      service.dispose();
    }
  });

  it.each([
    ["an outside app", { agentCaller: true }],
    ["a chat", { laneId: "lane-1", chatSessionId: "chat-1" }],
  ])("lets the person hand %s its tab back from the window the sign-in opened", async (_who, caller) => {
    const { service } = attachedService();
    try {
      const { targetTabId } = await service.navigate({ ...caller, url: "https://app.test/1", newTab: true });
      const page = fakes.webContentsInstances.at(-1)!;
      await service.createTab({ url: "https://mail.test" });
      await service.switchTab({ tabId: targetTabId! });
      await service.setBounds({ x: 0, y: 0, width: 640, height: 480, visible: true });
      service.startHandoff({ ...caller, tabId: targetTabId, reason: "sign in" });
      const open = () => {
        page.openWindow("https://accounts.test/oauth", "foreground-tab");
        return service.getStatus().tabs.at(-1)!;
      };
      // Providers close their window when they are done: the sign-in goes on in the page.
      await service.closeTab({ tabId: open().id });
      expect(service.getStatus().activeTabId).toBe(targetTabId);
      await expect(service.reload({ ...caller, tabId: targetTabId })).rejects.toThrow(BUILT_IN_BROWSER_HANDOFF_ACTIVE_CODE);
      const popup = open();
      expect(popup.handoff).toMatchObject({ reason: "sign in", startedAtOrigin: null });
      expect(service.endHandoff({ tabId: popup.id }).handoff?.reason).toBe("sign in");
      expect(service.getStatus().tabs.filter((tab) => tab.handoff)).toEqual([]);
      const back = await service.navigate({ ...caller, reuseOwnedTab: true, url: "https://app.test/2" });
      expect(back.targetTabId).toBe(targetTabId);
    } finally {
      service.dispose();
    }
  });

  it.each([
    ["an outside app", { agentCaller: true }],
    ["a chat", { laneId: "lane-1", chatSessionId: "chat-1" }],
  ])("asks for no panel for %s while the person signs in on the page in front", async (_who, caller) => {
    const { service, collector } = attachedService();
    const asked = () => collector.events.filter((event) => event.type === "open-request").map((event) => event.tabId);
    try {
      const other = await service.navigate({ ...caller, url: "https://app.test/1", newTab: true });
      const signIn = await service.createTab({ url: "https://sign-in.test" });
      await service.setBounds({ x: 0, y: 0, width: 640, height: 480, visible: true });
      service.startHandoff({ ...caller, tabId: signIn.targetTabId, reason: "sign in" });
      expect(asked()).toEqual([signIn.targetTabId]);
      const quiet = { ...caller, openPanel: true };
      await service.navigate({ ...quiet, tabId: other.targetTabId, url: "https://app.test/2" });
      await service.createTab({ ...quiet, url: "https://app.test/3" });
      await service.switchTab({ ...quiet, tabId: other.targetTabId! });
      await service.showPanel(caller);
      expect(asked()).toEqual([signIn.targetTabId]);
      expect(service.getStatus().activeTabId).toBe(signIn.targetTabId);
      // After the hand-back the agent may show its page again.
      service.endHandoff({ tabId: signIn.targetTabId! });
      await service.switchTab({ ...quiet, tabId: other.targetTabId! });
      expect(asked()).toEqual([signIn.targetTabId, other.targetTabId]);
    } finally {
      service.dispose();
    }
  });

  it("sends an agent's commands to the tab it moved on to behind the page in front", async () => {
    const { service } = attachedService();
    try {
      await service.createTab({ url: "https://start.test" });
      await service.setBounds({ x: 0, y: 0, width: 640, height: 480, visible: true });
      const agent = { laneId: "lane-1", chatSessionId: "chat-1" };
      const works = async () => (await service.navigate({ ...agent, url: "https://next.test", reuseOwnedTab: true, activate: false })).targetTabId;
      const a = await service.navigate({ ...agent, url: "https://a.test", newTab: true, activate: false });
      const pageOfA = fakes.webContentsInstances.at(-1);
      const b = await service.navigate({ ...agent, url: "https://b.test", newTab: true, activate: false });
      // The person reads the agent's second page: it stays in front when the agent goes back to the first.
      await service.switchTab({ tabId: b.targetTabId! });
      await service.switchTab({ ...agent, tabId: a.targetTabId! });
      expect(service.getStatus().activeTabId).toBe(b.targetTabId);
      expect(await works()).toBe(a.targetTabId);
      // Opened again by the person, the page in front is the agent's current one once more.
      await service.switchTab({ tabId: a.targetTabId! });
      await service.switchTab({ tabId: b.targetTabId! });
      expect(await works()).toBe(b.targetTabId);
      // It follows a popup from the page it works in, not a late one from its other tab.
      pageOfA?.openWindow("https://late.test", "foreground-tab");
      expect(await works()).toBe(b.targetTabId);
      await service.switchTab({ ...agent, tabId: a.targetTabId! });
      pageOfA?.openWindow("https://sign-in.test", "foreground-tab");
      const signIn = service.getStatus().tabs.at(-1)!.id;
      expect(await works()).toBe(signIn);
      await service.closeTab({ tabId: signIn });
      expect(await works()).toBe(a.targetTabId);
    } finally {
      service.dispose();
    }
  });

  it("keeps an agent's popups, panel requests and keyboard focus away from the person's page", async () => {
    const { service, win, collector } = attachedService();
    const popupFrom = (wc: (typeof fakes.webContentsInstances)[number] | undefined, url: string) => {
      wc?.openWindow(url, "foreground-tab");
      return service.getStatus().tabs.at(-1)!.id;
    };
    try {
      const user = await service.createTab({ url: "https://user.test" });
      const userPage = fakes.webContentsInstances.at(-1);
      await service.setBounds({ x: 0, y: 0, width: 640, height: 480, visible: true });
      await service.navigate({ url: "https://agent.test", newTab: true, activate: false, background: true, laneId: "lane-b", chatSessionId: "chat-b" });
      const agentPage = fakes.webContentsInstances.at(-1)!;
      collector.events.length = 0;

      const hiddenPopup = popupFrom(agentPage, "https://agent.test/popup");
      expect(hiddenPopup).not.toBe(user.targetTabId);
      expect(service.getStatus().activeTabId).toBe(user.targetTabId);
      expect(collector.events.filter((event) => event.type === "open-request")).toEqual([]);

      // A page nobody sees took the keyboard: it goes back to the app.
      const before = win.webContents.focusCalls;
      Object.assign(agentPage, { isFocused: () => true });
      agentPage.emit("focus");
      await vi.waitFor(() => expect(win.webContents.focusCalls).toBeGreaterThan(before));
      Object.assign(agentPage, { isFocused: () => false });

      // The person's own popup still comes to the front.
      const ownPopup = popupFrom(userPage, "https://user.test/popup");
      expect(service.getStatus().activeTabId).toBe(ownPopup);
    } finally {
      service.dispose();
    }
  });

  it("returns the keyboard when the window comes back and the page that had it is parked", async () => {
    const { service, win } = attachedService();
    try {
      await service.createTab({ url: "https://user.test" });
      const page = fakes.webContentsInstances.at(-1)!;
      await service.setBounds({ x: 0, y: 0, width: 640, height: 480, visible: true });
      Object.assign(page, { isFocused: () => true });
      page.emit("focus");
      // The person leaves the window, and the pane closes meanwhile.
      win.setFocused(false);
      await service.setBounds({ x: 0, y: 0, width: 0, height: 0, visible: false });
      const before = win.webContents.focusCalls;
      win.setFocused(true);
      win.emit("focus");
      expect(win.webContents.focusCalls).toBeGreaterThan(before);
    } finally {
      service.dispose();
    }
  });

  it("leaves the keyboard with the app after the pane went to another project and back", async () => {
    const { service, win } = attachedService();
    const host = win as unknown as Parameters<typeof service.attachToWindow>[0];
    const show = (projectRoot: string) =>
      service.setBounds({ projectRoot, x: 0, y: 0, width: 640, height: 480, visible: true }, host);
    const projectRoot = "/work/one";
    try {
      await service.createTab({ projectRoot, url: "https://user.test" }, host);
      const page = fakes.webContentsInstances.at(-1)!;
      await service.createTab({ projectRoot, url: "https://hidden.test", activate: false }, host);
      const hiddenPage = fakes.webContentsInstances.at(-1)!;
      await show(projectRoot);
      // A page the person just opened takes the keyboard a turn later.
      await new Promise(setImmediate);
      page.emit("focus");
      await show("/work/two");
      await show(projectRoot);
      // The person is in the chat's text box when a page nobody sees takes the keyboard.
      const focusPage = vi.fn();
      Object.assign(page, { focus: focusPage });
      const before = win.webContents.focusCalls;
      Object.assign(hiddenPage, { isFocused: () => true });
      hiddenPage.emit("focus");
      await vi.waitFor(() => expect(win.webContents.focusCalls).toBeGreaterThan(before));
      expect(focusPage).not.toHaveBeenCalled();
    } finally {
      service.dispose();
    }
  });

  it("keeps --keep-rendering through later opens, and wakes the page each navigation brings", async () => {
    const { service } = attachedService();
    const agent = { laneId: "lane-1", chatSessionId: "chat-1", activate: false };
    const keeps = (tabId: string) => service.getStatus().tabs.find((tab) => tab.id === tabId)?.viewportState?.keepRendering;
    try {
      const { targetTabId } = await service.navigate({ ...agent, url: "https://app.test/1", newTab: true, keepRendering: true });
      const tabId = targetTabId!;
      const page = fakes.webContentsInstances.at(-1)!;
      page.throttlingCalls.length = 0;
      await service.navigate({ ...agent, tabId, url: "https://app.test/2" });
      expect(keeps(tabId)).toBe(true);
      // Electron applies the setting to the page there is, not to the next one.
      expect(page.throttlingCalls).toContain(false);
      await service.navigate({ ...agent, tabId, url: "https://app.test/3", keepRendering: false });
      expect(keeps(tabId)).toBe(false);
    } finally {
      service.dispose();
    }
  });

  it("never changes a phone-size override under the screenshot that renders it", async () => {
    const { service, win } = attachedService();
    const shot = createDeferred<unknown>();
    const sent: string[] = [];
    fakes.setSendCommand(async (method) => {
      if (method === "Emulation.setDeviceMetricsOverride" || method === "Page.captureScreenshot") sent.push(method);
      return method === "Page.captureScreenshot" ? await shot.promise : {};
    });
    try {
      const { targetTabId } = await service.createTab({ url: "https://phone.test" });
      await service.setBounds({ x: 0, y: 0, width: 640, height: 480, visible: true });
      await service.setEmulation({ tabId: targetTabId!, width: 390, height: 844, mobile: true });
      sent.length = 0;
      const capture = service.captureScreenshot({ tabId: targetTabId! });
      await vi.waitFor(() => expect(sent.at(-1)).toBe("Page.captureScreenshot"));
      const duringCapture = sent.length;
      // The pane gets narrower: the phone is drawn at another scale.
      await service.setBounds({ x: 0, y: 0, width: 200, height: 480, scale: 0.5, visible: true });
      expect(sent).toHaveLength(duringCapture);
      shot.resolve({ data: "dGVzdA==" });
      await capture;
      await vi.waitFor(() => expect(sent.at(-1)).toBe("Emulation.setDeviceMetricsOverride"));
    } finally {
      service.dispose();
    }
  });

  it("ends a wait when its tab closes", async () => {
    const { service } = attachedService();
    try {
      const { targetTabId } = await service.createTab({ url: "https://app.test" });
      const page = fakes.webContentsInstances.at(-1)!;
      const waiting = service.wait({ tabId: targetTabId!, text: "never", timeoutMs: 60_000, observe: false });
      page.isDestroyed = () => true;
      page.emit("destroyed");
      await expect(waiting).rejects.toThrow(/closed|destroyed/i);
    } finally {
      service.dispose();
    }
  });
});

describe("built-in browser login handoff — ownership flip", () => {
  it("suspends the agent lease, records the previous owner, and reveals the pane", async () => {
    const { service, tabId, collector, lifecycle } = await serviceWithOwnedTab();
    expect(tabOf(service, tabId)?.ownerChatSessionId).toBe("chat-1");

    const result = service.startHandoff({
      tabId,
      laneId: "lane-1",
      chatSessionId: "chat-1",
      reason: "sign in to staging",
    });

    expect(result.handoff).toMatchObject({
      reason: "sign in to staging",
      requestedByChatSessionId: "chat-1",
      startedAtOrigin: "https://login.example.test",
      previousOwner: { laneId: "lane-1", chatSessionId: "chat-1" },
    });
    const tab = tabOf(service, tabId);
    expect(tab?.handoff?.reason).toBe("sign in to staging");
    // The lease is suspended, not reassigned: nothing may claim it meanwhile.
    expect(tab?.ownerChatSessionId).toBeNull();
    expect(tab?.ownerLaneId).toBeNull();
    expect(tab?.ownerLeaseExpiresAt).toBeNull();

    expect(collector.events.some((event) => event.type === "handoff-started")).toBe(true);
    expect(collector.events.some((event) => event.type === "open-request")).toBe(true);
    expect(lifecycle.map((event) => event.kind)).toEqual(["started"]);
  });

  it("restores the same lease with a fresh TTL on hand back", async () => {
    const { service, tabId, collector, lifecycle } = await serviceWithOwnedTab();
    const { handoff } = service.startHandoff({ tabId, laneId: "lane-1", chatSessionId: "chat-1", reason: "sign in" });

    const ended = service.endHandoff({ tabId, chatSessionId: "chat-1", sessionId: "handoff:" + handoff!.startedAt });

    expect(ended.handoff?.reason).toBe("sign in");
    const tab = tabOf(service, tabId);
    expect(tab?.handoff).toBeNull();
    expect(tab?.ownerLaneId).toBe("lane-1");
    expect(tab?.ownerChatSessionId).toBe("chat-1");
    expect(Date.parse(tab!.ownerLeaseExpiresAt!)).toBeGreaterThan(Date.now());
    const endedEvent = collector.events.find((event) => event.type === "handoff-ended");
    expect(endedEvent).toMatchObject({ endedBy: "human" });
    expect(lifecycle.map((event) => event.kind)).toEqual(["started", "ended"]);
  });

  it("accepts remote hand-back only for the same chat and live sign-in", async () => {
    const { service, tabId } = await serviceWithOwnedTab();
    const { handoff } = service.startHandoff({ tabId, chatSessionId: "chat-1", reason: "sign in" });
    const event = { type: "handBack", chatSessionId: "chat-1", startedAt: handoff!.startedAt };
    expect(() => service.endHandoff({ tabId, chatSessionId: "chat-1", sessionId: "handoff:stale" })).toThrow(/no longer active/);
    expect(await service.sendTabInputForRuntime({ tabId, event: { ...event, startedAt: "stale" } })).toEqual({ ok: false });
    expect(await service.sendTabInputForRuntime({ tabId, event: { ...event, chatSessionId: "other" } })).toEqual({ ok: false });
    expect(tabOf(service, tabId)?.handoff).toBeTruthy();
    expect(await service.sendTabInputForRuntime({ tabId, event })).toEqual({ ok: true });
    expect(tabOf(service, tabId)?.ownerChatSessionId).toBe("chat-1");
    expect(await service.sendTabInputForRuntime({ tabId, event })).toEqual({ ok: false });
  });

  it("requires a reason so the person is never asked to sign in to nothing", async () => {
    const { service, tabId } = await serviceWithOwnedTab();
    expect(() => service.startHandoff({ tabId, chatSessionId: "chat-1", reason: "   " }))
      .toThrow(/--reason/);
  });
});

describe("built-in browser login handoff — agent access", () => {
  it("refuses agent actions on the handed-off tab with a typed code", async () => {
    const { service, tabId } = await serviceWithOwnedTab();
    service.startHandoff({ tabId, laneId: "lane-1", chatSessionId: "chat-1", reason: "sign in" });

    await expect(
      service.reload({ tabId, laneId: "lane-1", chatSessionId: "chat-1" }),
    ).rejects.toThrow(new RegExp(BUILT_IN_BROWSER_HANDOFF_ACTIVE_CODE));
    await expect(
      service.navigate({ tabId, url: "https://elsewhere.test/", chatSessionId: "chat-1" }),
    ).rejects.toThrow(new RegExp(BUILT_IN_BROWSER_HANDOFF_ACTIVE_CODE));
    // An outside AI app has no chat or lane, and is no more the person than a chat is.
    await expect(service.reload({ tabId, agentCaller: true })).rejects.toThrow(new RegExp(BUILT_IN_BROWSER_HANDOFF_ACTIVE_CODE));
  });

  it("still lets the agent read status so it can tell when the handoff ended", async () => {
    const { service, tabId } = await serviceWithOwnedTab();
    service.startHandoff({ tabId, laneId: "lane-1", chatSessionId: "chat-1", reason: "sign in" });

    const status = service.getStatus({ tabId, laneId: "lane-1", chatSessionId: "chat-1" });
    expect(status.tabs.find((tab) => tab.id === tabId)?.handoff?.reason).toBe("sign in");
    // Reading must not quietly re-issue the lease the handoff suspended.
    expect(tabOf(service, tabId)?.ownerChatSessionId).toBeNull();
  });

  it("refuses a different agent's claim, force included", async () => {
    const { service, tabId } = await serviceWithOwnedTab();
    service.startHandoff({ tabId, laneId: "lane-1", chatSessionId: "chat-1", reason: "sign in" });

    expect(() => service.claim({ tabId, laneId: "lane-2", chatSessionId: "chat-2", force: true }))
      .toThrow(new RegExp(BUILT_IN_BROWSER_HANDOFF_ACTIVE_CODE));
  });

  it("leaves the human's own navigation alone", async () => {
    const { service, tabId } = await serviceWithOwnedTab();
    service.startHandoff({ tabId, laneId: "lane-1", chatSessionId: "chat-1", reason: "sign in" });

    const status = await service.navigate({ tabId, url: "https://idp.example.test/mfa" });
    expect(status.url).toBe("https://idp.example.test/mfa");
    expect(tabOf(service, tabId)?.handoff?.reason).toBe("sign in");
  });
});

describe("built-in browser login handoff — endings", () => {
  it("ends the handoff when the tab closes", async () => {
    const { service, tabId, collector, lifecycle } = await serviceWithOwnedTab();
    service.startHandoff({ tabId, laneId: "lane-1", chatSessionId: "chat-1", reason: "sign in" });

    await service.closeTab({ tabId });

    expect(collector.events.find((event) => event.type === "handoff-ended")).toMatchObject({
      endedBy: "tab-closed",
    });
    expect(lifecycle.at(-1)).toMatchObject({ kind: "ended", endedBy: "tab-closed" });
  });

  it("hands the tab back on its own when nobody signs in before the timeout", async () => {
    vi.useFakeTimers();
    const { service, tabId, collector } = await serviceWithOwnedTab();
    service.startHandoff({
      tabId,
      laneId: "lane-1",
      chatSessionId: "chat-1",
      reason: "sign in",
      timeoutMs: 60_000,
    });

    await vi.advanceTimersByTimeAsync(61_000);

    expect(collector.events.find((event) => event.type === "handoff-ended")).toMatchObject({
      endedBy: "timeout",
    });
    const tab = tabOf(service, tabId);
    expect(tab?.handoff).toBeNull();
    expect(tab?.ownerChatSessionId).toBe("chat-1");
  });

  it("unblocks waitForHandoff with the outcome", async () => {
    const { service, tabId } = await serviceWithOwnedTab();
    service.startHandoff({ tabId, laneId: "lane-1", chatSessionId: "chat-1", reason: "sign in" });

    const waiting = service.waitForHandoff({ tabId, chatSessionId: "chat-1" });
    service.endHandoff({ tabId, endedBy: "auto-offer" });

    await expect(waiting).resolves.toMatchObject({ ended: true, endedBy: "auto-offer" });
    // A wait with nothing open returns immediately rather than hanging.
    await expect(service.waitForHandoff({ tabId, chatSessionId: "chat-1" }))
      .resolves.toMatchObject({ ended: true, endedBy: null });
  });
});

describe("built-in browser login handoff — trace", () => {
  it("writes start and end entries that explain the gap", async () => {
    const { service, tabId } = await serviceWithOwnedTab();
    service.startHandoff({ tabId, laneId: "lane-1", chatSessionId: "chat-1", reason: "sign in to staging" });
    service.endHandoff({ tabId });

    const entries = service.getTrace({ tabId }).entries;
    const start = entries.find((entry) => entry.action === "handoff-start");
    const end = entries.find((entry) => entry.action === "handoff-end");
    expect(start?.target).toMatchObject({ reason: "sign in to staging" });
    expect(end?.target).toMatchObject({ endedBy: "human" });
    expect(typeof end?.target?.durationMs).toBe("number");
  });
});

/**
 * The hand goes up when the agent asks, and it comes down on EVERY ending —
 * including the ones no `ade browser handoff` process is waiting on. A row left
 * raised against a finished handoff is worse than never raising it: it teaches
 * the user that ADE's hand-raise means nothing.
 */

const HANDOFF_LIFECYCLE = {
  reason: "sign in to staging",
  startedAt: "2026-05-12T00:00:00.000Z",
  expiresAt: "2026-05-12T00:15:00.000Z",
  requestedByChatSessionId: "chat-1",
  requestedByLaneId: "lane-1",
  startedAtOrigin: "https://login.example.test",
  previousOwner: { laneId: "lane-1", chatSessionId: "chat-1" },
};

function handoffSessionHarness() {
  const requestAttention = vi.fn(() => true);
  const clearAttentionRequest = vi.fn(() => true);
  const emitAdeCard =
    vi.fn<[{ sessionId: string; card: AdeCardPayload }], Promise<void>>(async () => undefined);
  const listener = createBuiltInBrowserHandoffSessionListener({
    getLogger: () => null,
    resolveServices: () => ({
      sessionService: { requestAttention, clearAttentionRequest },
      agentChatService: { emitAdeCard, noteHandBack: vi.fn() },
    }),
  });
  return { listener, requestAttention, clearAttentionRequest, emitAdeCard };
}

describe("built-in browser handoff session listener", () => {

  it("clears the hand and leaves a transcript line on hand back", async () => {
    const { listener, clearAttentionRequest, emitAdeCard } = handoffSessionHarness();

    listener({
      kind: "ended",
      tabId: "tab-1",
      handoff: HANDOFF_LIFECYCLE,
      endedBy: "human",
      durationMs: 42_000,
    } satisfies BuiltInBrowserHandoffLifecycleEvent);

    expect(clearAttentionRequest).toHaveBeenCalledWith("chat-1");
    await vi.waitFor(() => expect(emitAdeCard).toHaveBeenCalled());
    expect(emitAdeCard.mock.calls[0]?.[0]).toMatchObject({
      sessionId: "chat-1",
      card: {
        variant: "browser_login_handoff",
        state: "terminal",
        title: "Handed back to the agent",
        fallbackText: "Handed back to the agent",
        durationMs: 42_000,
      },
    });
  });

  it("says what actually happened when nobody signed in", async () => {
    const { listener, clearAttentionRequest, emitAdeCard } = handoffSessionHarness();

    listener({
      kind: "ended",
      tabId: "tab-1",
      handoff: HANDOFF_LIFECYCLE,
      endedBy: "timeout",
      durationMs: 900_000,
    });

    expect(clearAttentionRequest).toHaveBeenCalledWith("chat-1");
    await vi.waitFor(() => expect(emitAdeCard).toHaveBeenCalled());
    expect(emitAdeCard.mock.calls[0]?.[0]?.card.fallbackText).toContain("timed out");
  });

  it("does nothing for a handoff no chat asked for", () => {
    const { listener, requestAttention, clearAttentionRequest } = handoffSessionHarness();

    listener({
      kind: "started",
      tabId: "tab-1",
      handoff: { ...HANDOFF_LIFECYCLE, requestedByChatSessionId: null },
    });

    expect(requestAttention).not.toHaveBeenCalled();
    expect(clearAttentionRequest).not.toHaveBeenCalled();
  });
});

describe("built-in browser find-in-page highlight cleanup", () => {
  it("clears active find highlights on main-frame navigation and tab close", async () => {
    const { service, tabId } = await serviceWithOwnedTab();
    const wc = fakes.webContentsInstances[0]!;
    wc.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false, url: "https://example.test/no-find" });
    expect(wc.stopFindCalls).toEqual([]);

    await service.findInPage({ tabId, text: "hello", chatSessionId: "chat-1" });
    wc.stopFindCalls.length = 0;

    wc.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true, url: "https://example.test/#hash" });
    expect(wc.stopFindCalls).toEqual([]);

    wc.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false, url: "https://example.test/next" });
    expect(wc.stopFindCalls).toEqual(["clearSelection"]);

    await service.findInPage({ tabId, text: "again", chatSessionId: "chat-1" });
    wc.stopFindCalls.length = 0;
    await service.closeTab({ tabId, chatSessionId: "chat-1" });
    expect(wc.stopFindCalls).toEqual(["clearSelection"]);
  });
});

describe("built-in browser lease takeover, typeText whitespace, and hidden upload targets", () => {
  it("blocks takeover while a chat is merely idle between turns, and allows parent or explicit same-lane takeover once ended", async () => {
    const inactiveChats = new Set<string>();
    const service = createBuiltInBrowserService({
      isParentChat: (parent, child) => parent === "parent-cross-lane" && (child === "sub-1" || child === "personal-sub"),
      isChatInactive: (chatId) => inactiveChats.has(chatId),
    });
    try {
      const created = await service.createTab({
        url: "https://subagent.test",
        activate: true,
        laneId: "lane-1",
        chatSessionId: "sub-1",
      });
      const tabId = created.targetTabId!;

      expect(() => service.getStatus({ tabId, laneId: "lane-1", chatSessionId: "parent-1" }))
        .toThrow(/held by chat sub-1/);

      // Going idle between turns (even though armChatIdleClose sets autoCloseAtMs) must NOT
      // let same-lane, cross-lane, or lane-less callers hijack the tab.
      service.chatBrowserLifecycle({ chatSessionId: "sub-1", state: "idle" });
      expect(() => service.getStatus({ tabId, laneId: "lane-1", chatSessionId: "parent-1" }))
        .toThrow(/held by chat sub-1/);
      expect(() => service.getStatus({ tabId, chatSessionId: "personal-scout" }))
        .toThrow(/held by chat sub-1/);
      expect(() => service.getStatus({ tabId, laneId: "lane-2", chatSessionId: "parent-cross-lane" }))
        .toThrow(/held by chat sub-1/);

      // Once the owner actually ends (isChatInactive === true), same non-null lane can take over,
      // while lane-less callers and unrelated cross-lane chats remain blocked.
      inactiveChats.add("sub-1");
      expect(() => service.getStatus({ tabId, chatSessionId: "personal-scout" }))
        .toThrow(/held by chat sub-1/);
      expect(() => service.getStatus({ tabId, laneId: "lane-2", chatSessionId: "unrelated-chat" }))
        .toThrow(/held by chat sub-1/);
      expect(() => service.getStatus({ tabId, laneId: "lane-1", chatSessionId: "parent-1" })).not.toThrow();
      expect(service.claim({ tabId, laneId: "lane-1", chatSessionId: "parent-1" }).ownerChatSessionId).toBe("parent-1");

      // Cross-lane parent can take over an ended subagent tab; unrelated cross-lane cannot.
      const sub2 = await service.createTab({
        url: "https://subagent-2.test",
        activate: true,
        laneId: "lane-1",
        chatSessionId: "sub-1",
      });
      expect(() => service.getStatus({ tabId: sub2.targetTabId!, laneId: "lane-2", chatSessionId: "unrelated-chat" }))
        .toThrow(/held by chat sub-1/);
      expect(() => service.getStatus({ tabId: sub2.targetTabId!, laneId: "lane-2", chatSessionId: "parent-cross-lane" }))
        .not.toThrow();

      // A lane-less (personal) ended tab cannot be taken over by another lane-less chat unless it is its parent.
      const personalTab = await service.createTab({
        url: "https://personal.test",
        activate: true,
        chatSessionId: "personal-sub",
      });
      inactiveChats.add("personal-sub");
      expect(() => service.getStatus({ tabId: personalTab.targetTabId!, chatSessionId: "other-personal" }))
        .toThrow(/held by chat personal-sub/);
      expect(() => service.getStatus({ tabId: personalTab.targetTabId!, chatSessionId: "parent-cross-lane" }))
        .not.toThrow();
    } finally {
      service.dispose();
    }
  });

  it("preserves leading, trailing, and whitespace-only text in typeText", async () => {
    const { service, tabId } = await serviceWithOwnedTab();
    const wc = fakes.webContentsInstances.at(-1)!;
    const inserted: string[] = [];
    wc.debugger.sendCommand = async (method: string, params?: Record<string, unknown>) => {
      if (method === "Runtime.evaluate" && typeof params?.expression === "string") {
        if (params.expression === editableFocus) return { result: { value: true } };
        if (params.expression.includes("insert_text")) return { result: { value: "insert_text" } };
      }
      if (method === "Input.insertText" && typeof params?.text === "string") {
        inserted.push(params.text);
      }
      return {};
    };

    await service.typeText({ tabId, laneId: "lane-1", chatSessionId: "chat-1", text: " hi ", observe: false });
    expect(inserted.join("")).toBe(" hi ");

    inserted.length = 0;
    await service.typeText({ tabId, laneId: "lane-1", chatSessionId: "chat-1", text: " ", observe: false });
    expect(inserted.join("")).toBe(" ");
  });

  it("uploads to hidden file inputs via CDP DOM node without focus hit-testing and resolves --trigger by text", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-browser-upload-"));
    const uploadPath = path.join(tmpDir, "fixture.txt");
    fs.writeFileSync(uploadPath, "hello");
    try {
      const { service, tabId } = await serviceWithOwnedTab();
      const wc = fakes.webContentsInstances.at(-1)! as unknown as {
        debugger: { sendCommand: (m: string, p?: Record<string, unknown>) => Promise<unknown>; emit: (e: string, ...a: unknown[]) => void };
      };
      const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
      wc.debugger.sendCommand = async (method: string, params?: Record<string, unknown>) => {
        cdpCalls.push({ method, params });
        if (method === "Runtime.evaluate" && params?.expression === "document.readyState") {
          return { result: { value: "complete" } };
        }
        if (method === "Runtime.evaluate" && params?.returnByValue === false) {
          return { result: { objectId: "hidden-file-input-obj" } };
        }
        return {};
      };

      await service.uploadFile({
        tabId,
        laneId: "lane-1",
        chatSessionId: "chat-1",
        selector: "input[type=file].sr-only",
        paths: [uploadPath],
        observe: false,
      });
      expect(cdpCalls.some((c) => c.method === "DOM.setFileInputFiles" && c.params?.objectId === "hidden-file-input-obj")).toBe(true);
      expect(cdpCalls.some((c) => c.method === "Runtime.evaluate" && String(c.params?.expression ?? "").includes('"focus":true'))).toBe(false);

      cdpCalls.length = 0;
      wc.debugger.sendCommand = async (method: string, params?: Record<string, unknown>) => {
        cdpCalls.push({ method, params });
        if (method === "Runtime.evaluate" && typeof params?.expression === "string") {
          if (params.expression === "document.readyState") return { result: { value: "complete" } };
          if (params.expression.includes('"selector":"Upload photo"')) {
            return { result: { value: { error: "No matching browser element was found for click." } } };
          }
          if (params.expression.includes('"text":"Upload photo"')) {
            return {
              result: {
                value: {
                  target: {
                    index: 1,
                    tagName: "button",
                    label: "Upload photo",
                    text: "Upload photo",
                    disabled: false,
                    center: { x: 80, y: 40 },
                    frame: { x: 40, y: 20, width: 80, height: 40 },
                  },
                  snapshot: { url: "https://example.test", timeOrigin: 1, elements: [] },
                  targetReachable: true,
                },
              },
            };
          }
        }
        if (method === "Input.dispatchMouseEvent" && params?.type === "mouseReleased") {
          queueMicrotask(() => {
            wc.debugger.emit("message", {}, "Page.fileChooserOpened", { backendNodeId: 777 });
          });
        }
        return {};
      };

      await service.uploadFile({
        tabId,
        laneId: "lane-1",
        chatSessionId: "chat-1",
        triggerSelector: "Upload photo",
        paths: [uploadPath],
        observe: false,
      });
      expect(cdpCalls.some((c) => c.method === "DOM.setFileInputFiles" && c.params?.backendNodeId === 777)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
