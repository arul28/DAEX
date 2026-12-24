import { editableFocus } from "./webInput";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BuiltInBrowserEventPayload } from "../../../shared/types";
import {
  BUILT_IN_BROWSER_PARKED_PREVIEW_MARGIN,
} from "../../../shared/types";
import {
  createBuiltInBrowserService,
} from "./builtInBrowserService";
import { builtInBrowserAgentPresence } from "./builtInBrowserPresence";

// jsdom ships no type declarations; this is the slice the inspect-script test uses.
type PageDom = { window: { document: Document; eval: (code: string) => unknown } };
const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { runScripts: "outside-only"; url: string }) => PageDom;
};

const fakes = vi.hoisted(() => {
  type DebuggerHandler = (...args: unknown[]) => void;
  type WindowOpenHandlerResponse = {
    action: "allow" | "deny";
    createWindow?: (options: Record<string, unknown>) => FakeWebContents;
  };
  type WindowOpenDetails = {
    url: string;
    disposition?: "background-tab" | "foreground-tab" | "new-window";
    referrer?: { url: string; policy: string };
    postBody?: {
      boundary?: string;
      contentType: string;
      data: Array<Record<string, unknown>>;
    };
  };
  type WindowOpenHandler = (details: WindowOpenDetails) => WindowOpenHandlerResponse;
  type BeforeSendHeadersHandler = (
    details: { requestHeaders: Record<string, string | string[] | undefined> },
    callback: (response: { requestHeaders: Record<string, string | string[] | undefined> }) => void,
  ) => void;
  type BeforeRequestHandler = (
    details: Record<string, unknown>,
    callback?: (response: { cancel?: boolean }) => void,
  ) => void;
  type RequestFinishedHandler = (details: Record<string, unknown>) => void;
  type PermissionCheckHandler = (
    webContents: FakeWebContents | null,
    permission: string,
    requestingOrigin: string,
    details: { requestingUrl?: string; embeddingOrigin?: string; securityOrigin?: string; isMainFrame: boolean },
  ) => boolean;
  type PermissionRequestHandler = (
    webContents: FakeWebContents,
    permission: string,
    callback: (granted: boolean) => void,
    details: { requestingUrl: string; isMainFrame: boolean; requestingOrigin?: string },
  ) => void;
  type DownloadDoneHandler = (_event: unknown, state: "completed" | "cancelled" | "interrupted") => void;
  type FakeDownloadItem = {
    getFilename: () => string;
    getURL: () => string;
    setSavePath: (path: string) => void;
    once: (event: "done", handler: DownloadDoneHandler) => void;
  };

  class FakeDebugger {
    attached = false;
    sendCommandImpl: (method: string, params?: Record<string, unknown>) => Promise<unknown> = async () => ({});
    sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown> {
      return this.sendCommandImpl(method, params);
    }
    private listeners: Record<string, DebuggerHandler[]> = {};
    attach = (): void => {
      this.attached = true;
    };
    detach = (): void => {
      this.attached = false;
    };
    isAttached = (): boolean => this.attached;
    on = (event: string, fn: DebuggerHandler): void => {
      (this.listeners[event] ??= []).push(fn);
    };
    off = (event: string, fn: DebuggerHandler): void => {
      const list = this.listeners[event];
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    };
    emit = (event: string, ...args: unknown[]): void => {
      for (const listener of [...(this.listeners[event] ?? [])]) {
        listener(...args);
      }
    };
    listenerCount = (event: string): number => (this.listeners[event] ?? []).length;
  }

  class FakeWebContents {
    id = Math.floor(Math.random() * 1_000_000);
    debugger = new FakeDebugger();
    session: unknown = null;
    audioMutedCalls: boolean[] = [];
    backgroundThrottlingCalls: boolean[] = [];
    userAgentCalls: string[] = [];
    loadURLCalls: Array<{ url: string; options?: Record<string, unknown> }> = [];
    currentUrl = "";
    currentTitle = "";
    private listeners: Record<string, Array<(...args: unknown[]) => void>> = {};
    private windowOpenHandler: WindowOpenHandler | null = null;
    loadURL = async (url: string, options?: Record<string, unknown>): Promise<void> => {
      this.loadURLCalls.push({ url, options });
      const event = { preventDefault: vi.fn() };
      this.emit("will-navigate", event, url);
      if (event.preventDefault.mock.calls.length === 0) {
        this.currentUrl = url;
        this.emit("did-navigate", {}, url);
      }
    };
    reload = (): void => undefined;
    goBack = (): void => undefined;
    goForward = (): void => undefined;
    stop = (): void => undefined;
    isLoading = (): boolean => false;
    canGoBack = (): boolean => false;
    canGoForward = (): boolean => false;
    capturePageCalls: { stayHidden: boolean | undefined }[] = [];
    beginFrameSubscriptionCalls: boolean[] = [];
    endFrameSubscriptionCalls = 0;
    frameSubscriptionActive = false;
    beginFrameSubscription = (onlyDirty: boolean, _callback: unknown): void => {
      this.beginFrameSubscriptionCalls.push(onlyDirty);
      this.frameSubscriptionActive = true;
    };
    endFrameSubscription = (): void => {
      this.endFrameSubscriptionCalls += 1;
      this.frameSubscriptionActive = false;
    };
    /** Set by the tests that model a view with no compositor surface at all. */
    captureAlwaysEmpty = false;
    capturePage = async (
      _rect?: unknown,
      opts?: { stayHidden?: boolean },
    ): Promise<{
      isEmpty: () => boolean;
      toDataURL: () => string;
      getSize: () => { width: number; height: number };
      resize: (options: { width: number }) => unknown;
      toJPEG: (quality: number) => Buffer;
    }> => {
      this.capturePageCalls.push({ stayHidden: opts?.stayHidden });
      // Models the rule the corner card was broken by: Chromium can only hand
      // back a frame for a view that HAS a compositor surface, and `stayHidden`
      // is a promise not to create one. A tab the panel has never shown — the
      // exact tab the card exists to picture — therefore answers an empty image
      // to every `stayHidden` capture, forever, without ever erroring.
      const empty = this.captureAlwaysEmpty || opts?.stayHidden === true;
      const image = {
        isEmpty: () => empty,
        toDataURL: () => "data:image/png;base64,dGVzdA==",
        getSize: () => ({ width: 320, height: 180 }),
        resize: (): unknown => image,
        toJPEG: (): Buffer => Buffer.from("jpeg-bytes"),
      };
      return image;
    };
    isDestroyed = (): boolean => false;
    getURL = (): string => this.currentUrl;
    getTitle = (): string => this.currentTitle;
    isCurrentlyAudible = (): boolean => false;
    setBackgroundThrottling = (allowed: boolean): void => {
      this.backgroundThrottlingCalls.push(allowed);
    };
    close = (): void => undefined;
    setAudioMuted = (muted: boolean): void => {
      this.audioMutedCalls.push(muted);
    };
    isAudioMuted = (): boolean => this.audioMutedCalls.at(-1) ?? false;
    setUserAgent = (userAgent: string): void => {
      this.userAgentCalls.push(userAgent);
    };
    setWindowOpenHandler = (handler: WindowOpenHandler): void => {
      this.windowOpenHandler = handler;
    };
    openWindow = (url: string, details: Partial<WindowOpenDetails> = {}): WindowOpenHandlerResponse | null => this.windowOpenHandler?.({ ...details, url }) ?? null;
    on = (event: string, fn: (...args: unknown[]) => void): void => {
      (this.listeners[event] ??= []).push(fn);
    };
    once = (event: string, fn: (...args: unknown[]) => void): void => {
      this.on(event, fn);
    };
    removeListener = (event: string, fn: (...args: unknown[]) => void): void => {
      this.listeners[event] = this.listeners[event]?.filter((listener) => listener !== fn) ?? [];
    };
    emit = (event: string, ...args: unknown[]): void => {
      for (const listener of this.listeners[event] ?? []) {
        listener(...args);
      }
    };
  }

  class FakeWebContentsView {
    webContents: FakeWebContents;
    webPreferences: unknown;
    backgroundColor: string | null = null;
    constructor(options?: { webPreferences?: unknown; webContents?: FakeWebContents }) {
      this.webContents = options?.webContents ?? new FakeWebContents();
      this.webPreferences = options?.webPreferences;
    }
    setBackgroundColor = (color: string): void => {
      this.backgroundColor = color;
    };
    boundsCalls: { x: number; y: number; width: number; height: number }[] = [];
    visibleCalls: boolean[] = [];
    setBounds = (rect: { x: number; y: number; width: number; height: number }): void => {
      this.boundsCalls.push({ ...rect });
    };
    setVisible = (visible: boolean): void => {
      this.visibleCalls.push(visible);
    };
    borderRadiusCalls: number[] = [];
    setBorderRadius = (radius: number): void => {
      this.borderRadiusCalls.push(radius);
    };
  }

  // Track the most recently constructed FakeDebugger so tests can wire sendCommand impls.
  /**
   * A `screen` that a test can reshape and fire events from — the two things
   * the parked-preview geometry depends on and neither of which a static stub
   * can express.
   */
  const screenListeners: { event: string; handler: (...args: unknown[]) => void }[] = [];
  let displays: { bounds: { x: number; y: number; width: number; height: number } }[] = [
    { bounds: { x: 0, y: 0, width: 1280, height: 720 } },
  ];
  const fakeScreen = {
    getCursorScreenPoint: vi.fn(() => ({ x: 0, y: 0 })),
    getAllDisplays: () => displays,
    setDisplays: (next: { bounds: { x: number; y: number; width: number; height: number } }[]): void => {
      displays = next;
    },
    on: (event: string, handler: (...args: unknown[]) => void): void => {
      screenListeners.push({ event, handler });
    },
    removeListener: (event: string, handler: (...args: unknown[]) => void): void => {
      const index = screenListeners.findIndex((entry) => entry.event === event && entry.handler === handler);
      if (index >= 0) screenListeners.splice(index, 1);
    },
    emit: (event: string): void => {
      for (const entry of [...screenListeners]) {
        if (entry.event === event) entry.handler();
      }
    },
    listenerCount: (event: string): number => screenListeners.filter((entry) => entry.event === event).length,
    clearListeners: (): void => {
      screenListeners.length = 0;
    },
  };

  const debuggerInstances: FakeDebugger[] = [];
  const webContentsInstances: FakeWebContents[] = [];
  const webContentsViewInstances: FakeWebContentsView[] = [];
  const partitionCalls: string[] = [];
  const beforeSendHeadersHandlers: BeforeSendHeadersHandler[] = [];
  type FilteredBeforeSendHeaders = (
    details: { requestHeaders: Record<string, string> },
    callback: (response: { requestHeaders?: Record<string, string> }) => void,
  ) => void;
  const filteredBeforeSendHeaders: Array<{ urls: string[]; listener: FilteredBeforeSendHeaders }> = [];
  const beforeRequestHandlers: BeforeRequestHandler[] = [];
  const requestCompletedHandlers: RequestFinishedHandler[] = [];
  const requestErrorHandlers: RequestFinishedHandler[] = [];
  const sessionEventHandlers: Array<{ session: FakeSession; event: string; handler: (...args: unknown[]) => void }> = [];
  const appGetPath = vi.fn((name: string): string => name === "downloads" ? "/Users/test/Downloads" : "/tmp");
  const appIsReady = vi.fn(() => false);
  const permissionPrompt = vi.fn(async () => ({ response: 1, checkboxChecked: false }));
  let permissionCheckHandler: PermissionCheckHandler | null = null;
  let permissionRequestHandler: PermissionRequestHandler | null = null;
  type FakeSession = {
    cookies: {
      flushStore: () => Promise<void>;
      get: () => Promise<Array<{ domain?: string; expirationDate?: number }>>;
    };
    flushStorageData: () => void;
    clearStorageData: () => Promise<void>;
    clearCache: () => Promise<void>;
    getCacheSize: () => Promise<number>;
    webRequest: {
      onBeforeSendHeaders: (filterOrHandler: unknown, listener?: unknown) => void;
      onBeforeRequest: (handler: unknown) => void;
      onCompleted: (handler: unknown) => void;
      onErrorOccurred: (handler: unknown) => void;
    };
    on: (event: string, handler: (...args: unknown[]) => void) => void;
    off: (event: string, handler: (...args: unknown[]) => void) => void;
    removeListener: (event: string, handler: (...args: unknown[]) => void) => void;
    setPermissionCheckHandler: (handler: unknown) => void;
    setPermissionRequestHandler: (handler: unknown) => void;
  };
  const flushCookieStore = vi.fn(async (): Promise<void> => undefined);
  const getCookies = vi.fn(async (): Promise<Array<{ domain?: string; expirationDate?: number }>> => []);
  const getCacheSize = vi.fn(async (): Promise<number> => 0);
  const flushStorageData = vi.fn((): void => undefined);
  /** Electron's storage wipe, recorded per partition so a test can hold it open. */
  const clearStorageData = vi.fn(async (_partition: string): Promise<void> => undefined);
  const sessionsByPartition = new Map<string, FakeSession>();
  const sessionForPartition = (partition: string): FakeSession => {
    const existing = sessionsByPartition.get(partition);
    if (existing) return existing;
    const nextSession: FakeSession = {
      cookies: {
        flushStore: flushCookieStore,
        get: getCookies,
      },
      flushStorageData,
      clearStorageData: () => clearStorageData(partition),
      clearCache: async () => undefined,
      getCacheSize,
      webRequest: {
        onBeforeSendHeaders: (filterOrHandler: unknown, listener?: unknown) => {
          if (listener) {
            filteredBeforeSendHeaders.push({ urls: (filterOrHandler as { urls: string[] }).urls, listener: listener as FilteredBeforeSendHeaders });
            return;
          }
          beforeSendHeadersHandlers.push(filterOrHandler as Parameters<typeof beforeSendHeadersHandlers.push>[0]);
        },
        onBeforeRequest: (handler: unknown) => {
          beforeRequestHandlers.push(handler as Parameters<typeof beforeRequestHandlers.push>[0]);
        },
        onCompleted: (handler: unknown) => {
          requestCompletedHandlers.push(handler as Parameters<typeof requestCompletedHandlers.push>[0]);
        },
        onErrorOccurred: (handler: unknown) => {
          requestErrorHandlers.push(handler as Parameters<typeof requestErrorHandlers.push>[0]);
        },
      },
      on: (event: string, handler: (...args: unknown[]) => void) => {
        sessionEventHandlers.push({ session: nextSession, event, handler });
      },
      off: (event: string, handler: (...args: unknown[]) => void) => {
        const index = sessionEventHandlers.findIndex((entry) => (
          entry.session === nextSession
          && entry.event === event
          && entry.handler === handler
        ));
        if (index >= 0) sessionEventHandlers.splice(index, 1);
      },
      removeListener: (event: string, handler: (...args: unknown[]) => void) => {
        const index = sessionEventHandlers.findIndex((entry) => (
          entry.session === nextSession
          && entry.event === event
          && entry.handler === handler
        ));
        if (index >= 0) sessionEventHandlers.splice(index, 1);
      },
      setPermissionCheckHandler: (handler: unknown) => {
        permissionCheckHandler = handler as PermissionCheckHandler;
      },
      setPermissionRequestHandler: (handler: unknown) => {
        permissionRequestHandler = handler as PermissionRequestHandler;
      },
    };
    sessionsByPartition.set(partition, nextSession);
    return nextSession;
  };
  const OriginalFakeDebugger = FakeDebugger;
  class TrackedFakeDebugger extends OriginalFakeDebugger {
    constructor() {
      super();
      debuggerInstances.push(this);
    }
  }
  const onWebContentsCreated = vi.fn((_wc: FakeWebContents): void => undefined);
  // Replace FakeWebContents.debugger with the tracked variant.
  class TrackedFakeWebContents extends FakeWebContents {
    constructor() {
      super();
      this.debugger = new TrackedFakeDebugger();
      webContentsInstances.push(this);
      onWebContentsCreated(this);
    }
  }
  class TrackedFakeWebContentsView extends FakeWebContentsView {
    constructor(options?: { webPreferences?: unknown; webContents?: FakeWebContents }) {
      super(options);
      if (!options?.webContents) {
        this.webContents = new TrackedFakeWebContents();
        const partition = (options?.webPreferences as { partition?: string } | undefined)?.partition ?? "persist:ade-browser";
        this.webContents.session = sessionForPartition(partition);
      }
      webContentsViewInstances.push(this);
    }
  }

  let activeImpl: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<unknown> = async () => ({});
  // Override sendCommand on the prototype to delegate to the shared activeImpl, so future
  // instances pick it up automatically without per-instance patching races.
  OriginalFakeDebugger.prototype.sendCommand = function (method: string, params?: Record<string, unknown>, sessionId?: string) {
    return activeImpl(method, params, sessionId);
  };

  return {
    fakeScreen,
    WebContentsView: TrackedFakeWebContentsView,
    WebContents: TrackedFakeWebContents,
    debuggerInstances,
    webContentsInstances,
    webContentsViewInstances,
    partitionCalls,
    clearStorageData,
    openExternal: vi.fn(async (_url: string) => undefined),
    screen: fakeScreen,
    beforeSendHeadersHandlers,
    filteredBeforeSendHeaders,
    beforeRequestHandlers,
    requestCompletedHandlers,
    requestErrorHandlers,
    dispatchBeforeSendHeaders: (
      requestHeaders: Record<string, string | string[] | undefined>,
    ): { requestHeaders: Record<string, string | string[] | undefined> } | null => {
      let response: { requestHeaders: Record<string, string | string[] | undefined> } | null = null;
      const handler = beforeSendHeadersHandlers.at(-1);
      handler?.({ requestHeaders }, (next) => {
        response = next;
      });
      return response as { requestHeaders: Record<string, string | string[] | undefined> } | null;
    },
    dispatchBeforeRequest: (details: Record<string, unknown>): { cancel?: boolean } | null => {
      let response: { cancel?: boolean } | null = null;
      const handler = beforeRequestHandlers.at(-1);
      handler?.(details, (next) => {
        response = next;
      });
      return response;
    },
    dispatchRequestCompleted: (details: Record<string, unknown>) => {
      requestCompletedHandlers.at(-1)?.(details);
    },
    dispatchRequestError: (details: Record<string, unknown>) => {
      requestErrorHandlers.at(-1)?.(details);
    },
    setSendCommand: (impl: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<unknown>) => {
      activeImpl = impl;
    },
    resetSendCommand: () => {
      activeImpl = async () => ({});
    },
    clearDebuggerInstances: () => {
      debuggerInstances.length = 0;
    },
    clearWebContentsInstances: () => {
      webContentsInstances.length = 0;
      webContentsViewInstances.length = 0;
      partitionCalls.length = 0;
      sessionsByPartition.clear();
    },
    clearBeforeSendHeadersHandlers: () => {
      beforeSendHeadersHandlers.length = 0;
      filteredBeforeSendHeaders.length = 0;
      beforeRequestHandlers.length = 0;
      requestCompletedHandlers.length = 0;
      requestErrorHandlers.length = 0;
    },
    clearSessionEventHandlers: () => {
      sessionEventHandlers.length = 0;
    },
    flushCookieStore,
    getCookies,
    getCacheSize,
    flushStorageData,
    sessionEventHandlers,
    appGetPath,
    appIsReady,
    onWebContentsCreated,
    dispatchWillDownload: (
      item: FakeDownloadItem,
      downloadWebContents: FakeWebContents | null = webContentsInstances[0] ?? null,
    ): { preventDefault: ReturnType<typeof vi.fn> } => {
      const event = { preventDefault: vi.fn() };
      const downloadSession = downloadWebContents?.session as FakeSession | null | undefined;
      const handlers = sessionEventHandlers.filter((entry) => (
        entry.session === downloadSession
        && entry.event === "will-download"
      ));
      for (const { handler } of handlers) {
        handler(event, item, downloadWebContents);
      }
      return event;
    },
    setPermissionCheckHandler: (handler: PermissionCheckHandler | null) => {
      permissionCheckHandler = handler;
    },
    setPermissionRequestHandler: (handler: PermissionRequestHandler | null) => {
      permissionRequestHandler = handler;
    },
    dispatchPermissionCheck: (
      permission: string,
      requestingOrigin: string,
      details: { requestingUrl?: string; embeddingOrigin?: string; securityOrigin?: string; isMainFrame?: boolean } = {},
    ): boolean | null => {
      return permissionCheckHandler?.(webContentsInstances[0] ?? null, permission, requestingOrigin, {
        isMainFrame: details.isMainFrame ?? true,
        requestingUrl: details.requestingUrl,
        embeddingOrigin: details.embeddingOrigin,
        securityOrigin: details.securityOrigin,
      }) ?? null;
    },
    dispatchPermissionRequest: (
      permission: string,
      details: { requestingUrl: string; isMainFrame?: boolean; requestingOrigin?: string },
    ): Promise<boolean | null> => {
      const wc = webContentsInstances[0];
      if (!wc || !permissionRequestHandler) return Promise.resolve(null);
      return new Promise((resolve) => {
        permissionRequestHandler?.(wc, permission, resolve, {
          requestingUrl: details.requestingUrl,
          isMainFrame: details.isMainFrame ?? true,
          requestingOrigin: details.requestingOrigin,
        });
      });
    },
    clearPermissionHandlers: () => {
      permissionCheckHandler = null;
      permissionRequestHandler = null;
    },
    sessionForPartition,
    permissionPrompt,
  };
});

vi.mock("electron", () => ({
  WebContentsView: fakes.WebContentsView,
  app: { getPath: fakes.appGetPath, isReady: fakes.appIsReady },
  dialog: { showMessageBox: fakes.permissionPrompt },
  nativeImage: { createFromDataURL: () => ({ getSize: () => ({ width: 0, height: 0 }) }) },
  screen: fakes.screen,
  session: {
    fromPartition: (partition: string) => {
      fakes.partitionCalls.push(partition);
      return fakes.sessionForPartition(partition);
    },
  },
  shell: { openExternal: fakes.openExternal },
  webContents: {
    fromId: (id: number) => fakes.webContentsInstances.find((wc) => wc.id === id) ?? null,
  },
}));

function captureStatusEvents(): {
  events: BuiltInBrowserEventPayload[];
  onEvent: (payload: BuiltInBrowserEventPayload) => void;
} {
  const events: BuiltInBrowserEventPayload[] = [];
  return {
    events,
    onEvent: (payload) => {
      events.push(payload);
    },
  };
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

let fakeWindowId = 1;

function fakeBrowserWindow() {
  const children: unknown[] = [];
  const addChildViewCalls: unknown[] = [];
  const removeChildViewCalls: unknown[] = [];
  // Real listener bookkeeping, not `vi.fn()`: the service now registers window
  // geometry watchers whose whole job is to fire, and a spy cannot be fired.
  const listeners: { event: string; handler: (...args: unknown[]) => void }[] = [];
  const hostListeners: { event: string; handler: (...args: unknown[]) => void }[] = [];
  const webContents = {
    isDestroyed: () => false,
    focusCalls: 0,
    focus() {
      webContents.focusCalls += 1;
    },
    on: (event: string, handler: (...args: unknown[]) => void) => {
      hostListeners.push({ event, handler });
    },
    once: (event: string, handler: (...args: unknown[]) => void) => {
      hostListeners.push({ event, handler });
    },
    removeListener: (event: string, handler: (...args: unknown[]) => void) => {
      const index = hostListeners.findIndex((entry) => entry.event === event && entry.handler === handler);
      if (index >= 0) hostListeners.splice(index, 1);
    },
    emit: (event: string) => {
      for (const entry of [...hostListeners]) {
        if (entry.event === event) entry.handler();
      }
    },
    listenerCount: (event: string) => hostListeners.filter((entry) => entry.event === event).length,
  };
  let contentBounds = { x: 0, y: 0, width: 1280, height: 720 };
  let focused = true;
  let visibleOnScreen = false;
  return {
    id: fakeWindowId++,
    isDestroyed: () => false,
    // The preview loop pauses on a window nobody can see, which is what keeps
    // a stream a test forgot to stop from capturing against these stubs. The
    // preview tests opt in explicitly with `setVisibleOnScreen(true)`.
    isVisible: () => visibleOnScreen,
    setVisibleOnScreen: (next: boolean): void => {
      visibleOnScreen = next;
    },
    isMinimized: () => false,
    // Focused by default: handing the keyboard back is guarded on it, and the
    // sequences these tests drive are all ones the user just clicked through.
    isFocused: () => focused,
    setFocused: (next: boolean): void => {
      focused = next;
    },
    getContentBounds: () => contentBounds,
    setContentBounds: (next: { x: number; y: number; width: number; height: number }) => {
      contentBounds = next;
    },
    webContents,
    addChildViewCalls,
    removeChildViewCalls,
    contentView: {
      children,
      addChildView: (view: unknown) => {
        addChildViewCalls.push(view);
        if (!children.includes(view)) children.push(view);
      },
      removeChildView: (view: unknown) => {
        removeChildViewCalls.push(view);
        const index = children.indexOf(view);
        if (index >= 0) children.splice(index, 1);
      },
    },
    on: (event: string, handler: (...args: unknown[]) => void) => {
      listeners.push({ event, handler });
    },
    once: (event: string, handler: (...args: unknown[]) => void) => {
      listeners.push({ event, handler });
    },
    removeListener: (event: string, handler: (...args: unknown[]) => void) => {
      const index = listeners.findIndex((entry) => entry.event === event && entry.handler === handler);
      if (index >= 0) listeners.splice(index, 1);
    },
    emit: (event: string) => {
      for (const entry of [...listeners]) {
        if (entry.event === event) entry.handler();
      }
    },
    listenerCount: (event: string) => listeners.filter((entry) => entry.event === event).length,
  };
}

/** The `BrowserWindow` shape the service's public methods take. */
type ServiceBrowserWindow = Parameters<
  ReturnType<typeof createBuiltInBrowserService>["attachToWindow"]
>[0];

/**
 * A service wired for project-scoped routing, plus the two registries it reads.
 *
 * Six tests built this by hand, each repeating the same `as unknown as
 * Parameters<…>[0]` double cast — the kind of cast that quietly stops matching
 * the signature it names. One place to fix when the signature moves.
 */
function projectScopedService(onEvent?: Parameters<typeof createBuiltInBrowserService>[0]["onEvent"]) {
  const projectRootByWindow = new Map<number, string>();
  const windowsByProjectRoot = new Map<string, ReturnType<typeof fakeBrowserWindow>>();
  const service = createBuiltInBrowserService({
    onEvent,
    getProjectRootForWindow: (win) => projectRootByWindow.get(win.id) ?? null,
    getWindowForProjectRoot: (projectRoot) =>
      (windowsByProjectRoot.get(projectRoot) as unknown as ServiceBrowserWindow | undefined) ?? null,
  });
  /** Mints a window, registers it in both directions, and returns both shapes. */
  const openWindow = (projectRoot?: string | null) => {
    const win = fakeBrowserWindow();
    if (projectRoot) {
      projectRootByWindow.set(win.id, projectRoot);
      windowsByProjectRoot.set(projectRoot, win);
    }
    return { win, browserWin: win as unknown as ServiceBrowserWindow };
  };
  /** The window's own project changed (the human switched project tabs). */
  const setWindowProject = (
    win: ReturnType<typeof fakeBrowserWindow>,
    projectRoot: string,
  ): void => {
    projectRootByWindow.set(win.id, projectRoot);
  };
  /** A project the window merely has OPEN, without being its current one. */
  const serveProjectFromWindow = (
    projectRoot: string,
    win: ReturnType<typeof fakeBrowserWindow>,
  ): void => {
    windowsByProjectRoot.set(projectRoot, win);
  };
  return { service, projectRootByWindow, openWindow, setWindowProject, serveProjectFromWindow };
}

describe("createBuiltInBrowserService — bounds and status dedupe", () => {
  let collector: ReturnType<typeof captureStatusEvents>;

  beforeEach(() => {
    collector = captureStatusEvents();
    fakeWindowId = 1;
    fakes.resetSendCommand();
    fakes.clearDebuggerInstances();
    fakes.clearWebContentsInstances();
    fakes.clearBeforeSendHeadersHandlers();
    fakes.clearSessionEventHandlers();
    fakes.clearPermissionHandlers();
    fakes.flushCookieStore.mockClear();
    fakes.getCookies.mockReset();
    fakes.getCookies.mockResolvedValue([]);
    fakes.getCacheSize.mockReset();
    fakes.getCacheSize.mockResolvedValue(0);
    fakes.flushStorageData.mockClear();
    fakes.clearStorageData.mockReset();
    fakes.clearStorageData.mockResolvedValue(undefined);
    fakes.openExternal.mockClear();
    fakes.appGetPath.mockClear();
    fakes.appIsReady.mockReset();
    fakes.appIsReady.mockReturnValue(false);
    fakes.permissionPrompt.mockClear();
    fakes.permissionPrompt.mockResolvedValue({ response: 0, checkboxChecked: false });
    fakes.appGetPath.mockImplementation((name: string) => name === "downloads" ? "/Users/test/Downloads" : "/tmp");
    fakes.fakeScreen.setDisplays([{ bounds: { x: 0, y: 0, width: 1280, height: 720 } }]);
    // `screen` is a process singleton, so a service from an earlier test that
    // was never detached leaves its watchers behind.
    fakes.fakeScreen.clearListeners();
  });

  it("reports non-secret global profile diagnostics", async () => {
    fakes.getCookies.mockResolvedValue([
      { domain: ".github.com", expirationDate: 1_900_000_000 },
      { domain: "github.com" },
      { domain: ".console.aws.amazon.com", expirationDate: 1_900_000_000 },
    ]);
    fakes.getCacheSize.mockResolvedValue(12_345);
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });

    await expect(service.getProfileDiagnostics()).resolves.toEqual({
      partition: "persist:ade-browser",
      storageProfileKey: "global",
      persistentProfile: true,
      cookieCount: 3,
      persistentCookieCount: 2,
      sessionCookieCount: 1,
      cookieDomains: ["console.aws.amazon.com", "github.com"],
      cacheSizeBytes: 12_345,
      persistedPermissionDecisionCount: 0,
      tabRestorationEnabled: false,
      lastStorageFlushAt: null,
    });

    await service.flushStorage();
    expect((await service.getProfileDiagnostics()).lastStorageFlushAt).toEqual(expect.any(String));
  });

  it("awaits cookie and DOM storage flushes for the global profile", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });

    await service.flushStorage();

    expect(fakes.flushCookieStore).toHaveBeenCalledTimes(1);
    expect(fakes.flushStorageData).toHaveBeenCalledTimes(1);
    expect(fakes.partitionCalls).toEqual(["persist:ade-browser"]);
  });

  it("still attempts the DOM storage flush when the cookie flush fails", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    fakes.flushCookieStore.mockRejectedValueOnce(new Error("cookie flush failed"));

    await expect(service.flushStorage()).rejects.toThrow("Failed to flush DAEX browser storage");

    expect(fakes.flushCookieStore).toHaveBeenCalledTimes(1);
    expect(fakes.flushStorageData).toHaveBeenCalledTimes(1);
  });

  /**
   * A tab the panel showed at each of `panels` in turn, then hid. Every size
   * but the last settles (the pane stopped there); the last one is passed
   * through on the way to closed, as a closing pane's frames are.
   */
  const parkedTabFixture = async (
    collectorArg: ReturnType<typeof captureStatusEvents>,
    panel: { width: number; height: number } | null,
    unsettled: { width: number; height: number } | null = null,
  ) => {
    const service = createBuiltInBrowserService({ onEvent: collectorArg.onEvent });
    const win = fakeBrowserWindow();
    service.attachToWindow(win as unknown as Parameters<typeof service.attachToWindow>[0]);
    await service.createTab({ url: "https://example.test", activate: true });
    const view = fakes.webContentsViewInstances.at(-1)!;
    if (panel) {
      vi.useFakeTimers();
      try {
        await service.setBounds({ x: 12, y: 24, width: panel.width, height: panel.height, visible: true });
        await vi.advanceTimersByTimeAsync(300);
      } finally {
        vi.useRealTimers();
      }
    }
    if (unsettled) {
      await service.setBounds({ x: 12, y: 24, width: unsettled.width, height: unsettled.height, visible: true });
    }
    const tabId = service.getStatus().activeTabId!;
    service.startPreviewStream({ tabId });
    await service.setBounds({ x: 12, y: 24, width: 0, height: 0, visible: false });
    return { service, win, view, tabId };
  };

  it.each([
    ["a focused window with an attended page", true, true, 1],
    ["a background window with an attended page", false, true, 0],
    ["a focused window with no attended page", true, false, 0],
  ] as const)("returns keyboard focus only from an attended page in %s", async (_label, focused, attended, focusCalls) => {
    vi.useFakeTimers();
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    const win = fakeBrowserWindow();
    try {
      win.setFocused(focused);
      service.attachToWindow(win as unknown as Parameters<typeof service.attachToWindow>[0]);
      await service.createTab({ url: "https://example.test", activate: true });
      if (attended) await service.setBounds({ x: 12, y: 24, width: 480, height: 640, visible: true });
      const tabId = service.getStatus().activeTabId!;

      // The product hides the panel before the preview card subscribes.
      await service.setBounds({ x: 12, y: 24, width: 0, height: 0, visible: false });
      expect(win.webContents.focusCalls).toBe(focusCalls);
      service.startPreviewStream({ tabId });
      expect(win.webContents.focusCalls).toBe(focusCalls);
      service.stopPreviewStream({ tabId });
      await vi.advanceTimersByTimeAsync(60_100);
      expect(win.contentView.children).toHaveLength(0);
      expect(win.webContents.focusCalls).toBe(focusCalls);
    } finally {
      service.dispose();
      vi.useRealTimers();
    }
  });

  it.each([
    // Parking never resizes the page: it keeps the size the pane stopped at,
    // however narrow, so closing and reopening the pane fires no `resize`.
    { name: "a wide pane", panel: { width: 1100, height: 700 }, unsettled: null, parked: { width: 1100, height: 700 } },
    { name: "a narrow pane", panel: { width: 480, height: 640 }, unsettled: null, parked: { width: 480, height: 640 } },
    // A closing pane passes through slivers; the last one must not stick.
    { name: "a pane that closed through a sliver", panel: { width: 1100, height: 700 }, unsettled: { width: 57, height: 696 }, parked: { width: 1100, height: 700 } },
    // No rect to reuse, and a zero-sized view captures nothing.
    { name: "a tab the pane never showed", panel: null, unsettled: null, parked: { width: 960, height: 600 } },
  ])("parks $name at the size the pane settled at", async ({ panel, unsettled, parked }) => {
    fakes.fakeScreen.setDisplays([{ bounds: { x: 0, y: 0, width: 1280, height: 720 } }]);
    const { service, view, tabId } = await parkedTabFixture(collector, panel, unsettled);
    expect(view.boundsCalls.at(-1)).toMatchObject({
      x: 1280 + BUILT_IN_BROWSER_PARKED_PREVIEW_MARGIN,
      y: 720 + BUILT_IN_BROWSER_PARKED_PREVIEW_MARGIN,
      ...parked,
    });
    service.stopPreviewStream({ tabId });
    service.dispose();
  });

  it("scopes browser tabs and commands to the sender window", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    const winA = fakeBrowserWindow();
    const winB = fakeBrowserWindow();
    const browserWinA = winA as unknown as Parameters<typeof service.attachToWindow>[0];
    const browserWinB = winB as unknown as Parameters<typeof service.attachToWindow>[0];

    service.attachToWindow(browserWinA);
    await service.createTab({ url: "https://a.example.test", activate: true }, browserWinA);
    service.attachToWindow(browserWinB);
    await service.createTab({ url: "https://b.example.test", activate: true }, browserWinB);

    expect(service.getStatus(browserWinA).tabs).toHaveLength(1);
    expect(service.getStatus(browserWinA).url).toBe("https://a.example.test/");
    expect(service.getStatus(browserWinB).tabs).toHaveLength(1);
    expect(service.getStatus(browserWinB).url).toBe("https://b.example.test/");

    await service.navigate({ url: "https://b-2.example.test" }, browserWinB);

    expect(service.getStatus(browserWinA).url).toBe("https://a.example.test/");
    expect(service.getStatus(browserWinB).url).toBe("https://b-2.example.test/");
  });

  it("uses one global persistent profile while keeping project and window tab collections independent", async () => {
    const projectRootByWindow = new Map<number, string>();
    const service = createBuiltInBrowserService({
      onEvent: collector.onEvent,
      getProjectRootForWindow: (win) => projectRootByWindow.get(win.id) ?? null,
    });
    const winA = fakeBrowserWindow();
    const winB = fakeBrowserWindow();
    const winC = fakeBrowserWindow();
    projectRootByWindow.set(winA.id, "/Users/ade/project-alpha");
    projectRootByWindow.set(winB.id, "/Users/ade/project-alpha");
    projectRootByWindow.set(winC.id, "/Users/ade/project-beta");
    const browserWinA = winA as unknown as Parameters<typeof service.attachToWindow>[0];
    const browserWinB = winB as unknown as Parameters<typeof service.attachToWindow>[0];
    const browserWinC = winC as unknown as Parameters<typeof service.attachToWindow>[0];

    await service.createTab({ url: "https://example.test", activate: true }, browserWinA);
    await service.createTab({ url: "https://example.test", activate: true }, browserWinB);
    await service.createTab({ url: "https://example.test", activate: true }, browserWinC);

    const partitionA = service.getStatus(browserWinA).partition;
    const partitionB = service.getStatus(browserWinB).partition;
    const partitionC = service.getStatus(browserWinC).partition;
    expect(partitionA).toBe("persist:ade-browser");
    expect(partitionB).toBe(partitionA);
    expect(partitionC).toBe(partitionA);
    expect(service.getStatus(browserWinA).collectionProjectRoot).toBe("/Users/ade/project-alpha");
    expect(service.getStatus(browserWinC).collectionProjectRoot).toBe("/Users/ade/project-beta");
    expect(service.getStatus(browserWinA).collectionKey).toBe(service.getStatus(browserWinB).collectionKey);
    expect(service.getStatus(browserWinC).collectionKey).not.toBe(service.getStatus(browserWinA).collectionKey);
    expect(service.getStatus(browserWinA).persistentProfile).toBe(true);

    const viewPartitions = fakes.webContentsViewInstances.map((view) => (
      view.webPreferences as { partition?: string } | undefined
    )?.partition);
    expect(viewPartitions).toEqual([partitionA, partitionA, partitionC]);
    expect(fakes.partitionCalls).toEqual([partitionA, partitionA, partitionC]);
  });

  it("keeps personal tabs separate from project tabs without partitioning authentication storage", async () => {
    const projectRootByWindow = new Map<number, string>();
    const service = createBuiltInBrowserService({
      onEvent: collector.onEvent,
      getProjectRootForWindow: (win) => projectRootByWindow.get(win.id) ?? null,
    });
    const win = fakeBrowserWindow();
    projectRootByWindow.set(win.id, "/Users/ade/project-alpha");
    const browserWin = win as unknown as Parameters<typeof service.attachToWindow>[0];

    service.attachToWindow(browserWin);
    await service.createTab({ url: "https://project.example.test", activate: true }, browserWin);
    await service.createTab({
      tabCollection: "personal",
      url: "https://personal.example.test",
      activate: true,
    }, browserWin);

    expect(service.getStatus({ projectRoot: "/Users/ade/project-alpha" }, browserWin)).toMatchObject({
      partition: "persist:ade-browser",
      collectionProjectRoot: "/Users/ade/project-alpha",
      url: "https://project.example.test/",
    });
    expect(service.getStatus({ tabCollection: "personal" }, browserWin)).toMatchObject({
      partition: "persist:ade-browser",
      storageProfileKey: "global",
      collectionKey: "personal",
      collectionProjectRoot: null,
      url: "https://personal.example.test/",
    });
    expect(service.getStatus({ tabCollection: "personal" }, browserWin).partition)
      .toBe(service.getStatus({ projectRoot: "/Users/ade/project-alpha" }, browserWin).partition);
    expect(service.getStatus({ tabCollection: "personal" }, browserWin).collectionKey)
      .not.toBe(service.getStatus({ projectRoot: "/Users/ade/project-alpha" }, browserWin).collectionKey);
  });

  it("does not detach the visible browser view when another collection hides or stops inspect", async () => {
    const projectRootByWindow = new Map<number, string>();
    const service = createBuiltInBrowserService({
      onEvent: collector.onEvent,
      getProjectRootForWindow: (win) => projectRootByWindow.get(win.id) ?? null,
    });
    const win = fakeBrowserWindow();
    projectRootByWindow.set(win.id, "/Users/ade/project-alpha");
    const browserWin = win as unknown as Parameters<typeof service.attachToWindow>[0];

    service.attachToWindow(browserWin);
    await service.createTab({ projectRoot: "/Users/ade/project-alpha", url: "https://alpha.example.test", activate: true }, browserWin);
    await service.setBounds({
      projectRoot: "/Users/ade/project-alpha",
      x: 10,
      y: 20,
      width: 800,
      height: 600,
      visible: true,
    }, browserWin);
    expect(win.contentView.children.length).toBe(1);
    const activeView = win.contentView.children[0];

    // Another project tab (or personal collection) hiding or stopping inspect in
    // the same window must never steal active ownership and rip the visible view off.
    await service.stopInspect({ projectRoot: "/Users/ade/project-beta" }, browserWin);
    await service.setBounds({
      projectRoot: "/Users/ade/project-beta",
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      visible: false,
    }, browserWin);
    await service.setBounds({
      tabCollection: "personal",
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      visible: false,
    }, browserWin);

    expect(win.contentView.children).toContain(activeView);
    expect(service.getStatus({ projectRoot: "/Users/ade/project-alpha" }, browserWin).visible).toBe(true);
  });

  it("restores the user's tabs with their ids, and drops an agent's tabs nobody kept", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-browser-restore-"));
    const stateFilePath = path.join(tempDir, "browser-state.json");
    try {
      fakes.permissionPrompt.mockResolvedValue({ response: 0, checkboxChecked: false });
      const projectRootByWindow = new Map<number, string>();
      const win = fakeBrowserWindow();
      projectRootByWindow.set(win.id, "/Users/ade/project-alpha");
      const browserWin = win as unknown as Parameters<ReturnType<typeof createBuiltInBrowserService>["attachToWindow"]>[0];
      const firstService = createBuiltInBrowserService({
        stateFilePath,
        getProjectRootForWindow: (candidate) => projectRootByWindow.get(candidate.id) ?? null,
      });
      // An agent's tab for one task: it does not come back after a restart.
      await firstService.createTab({
        url: "https://github.com/login",
        activate: true,
        laneId: "lane-1",
        chatSessionId: "chat-1",
      }, browserWin);
      // An agent's tab the user then navigated by hand: theirs now, it comes back.
      const kept = await firstService.createTab({
        url: "https://github.com/agent-start",
        activate: true,
        laneId: "lane-1",
        chatSessionId: "chat-1",
      }, browserWin);
      const keptTabId = kept.targetTabId ?? "";
      await firstService.navigate({ url: "https://github.com/kept", tabId: keptTabId }, browserWin);
      const human = await firstService.createTab({ url: "https://console.aws.amazon.com/", activate: true }, browserWin);
      const humanTabId = human.targetTabId ?? "";
      expect(keptTabId).not.toBe("");
      expect(humanTabId).not.toBe("");
      // An isolated sign-in lives only in memory; restoring its URL would
      // reopen it in the user's own profile, so it is never saved.
      await firstService.createTab({
        url: "https://app.test/login",
        activate: false,
        profile: "viewer",
        laneId: "lane-1",
        chatSessionId: "chat-1",
      }, browserWin);
      await firstService.flushStorage();
      firstService.dispose();

      const restoredWin = fakeBrowserWindow();
      projectRootByWindow.set(restoredWin.id, "/Users/ade/project-alpha");
      const restoredBrowserWin = restoredWin as unknown as Parameters<ReturnType<typeof createBuiltInBrowserService>["attachToWindow"]>[0];
      const restoredService = createBuiltInBrowserService({
        stateFilePath,
        getProjectRootForWindow: (candidate) => projectRootByWindow.get(candidate.id) ?? null,
      });
      restoredService.attachToWindow(restoredBrowserWin);
      await vi.waitFor(() => {
        expect(restoredService.getStatus(restoredBrowserWin).tabs.map((tab) => tab.url)).toEqual([
          "https://github.com/kept",
          "https://console.aws.amazon.com/",
        ]);
      });
      const status = restoredService.getStatus(restoredBrowserWin);
      expect(status.url).toBe("https://console.aws.amazon.com/");
      // The same ids, so an id saved before the restart still names the tab.
      expect(status.tabs.map((tab) => tab.id)).toEqual([keptTabId, humanTabId]);
      expect(status.tabs.map((tab) => tab.openedBy)).toEqual(["chat", "human"]);
      expect(status.tabs.every((tab) => (
        tab.ownerLaneId === null
        && tab.ownerChatSessionId === null
        && tab.ownerLeaseExpiresAt === null
      ))).toBe(true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  function savedTabUrls(stateFilePath: string): string[] {
    const persisted = JSON.parse(fs.readFileSync(stateFilePath, "utf8")) as {
      collections: Record<string, { tabs: Array<{ url: string }> }>;
    };
    return Object.values(persisted.collections).flatMap((col) => col.tabs.map((tab) => tab.url));
  }

  it("keeps a restored tab's saved URL persisted when initial load pauses on HTTP sign-in", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-browser-restore-auth-"));
    const stateFilePath = path.join(tempDir, "browser-state.json");
    try {
      fakes.appIsReady.mockReturnValue(true);
      fakes.appGetPath.mockImplementation((name: string) => (
        name === "downloads" ? "/Users/test/Downloads" : tempDir
      ));
      const projectRootByWindow = new Map<number, string>();
      const firstWin = fakeBrowserWindow();
      projectRootByWindow.set(firstWin.id, "/Users/ade/project-alpha");
      const firstBrowserWin = firstWin as unknown as Parameters<ReturnType<typeof createBuiltInBrowserService>["attachToWindow"]>[0];
      const firstService = createBuiltInBrowserService({
        stateFilePath,
        getProjectRootForWindow: (candidate) => projectRootByWindow.get(candidate.id) ?? null,
      });
      await firstService.createTab({ url: "https://auth-restore.test/protected", activate: true }, firstBrowserWin);
      await firstService.flushStorage();
      firstService.dispose();

      fakes.clearWebContentsInstances();
      const restoredWin = fakeBrowserWindow();
      projectRootByWindow.set(restoredWin.id, "/Users/ade/project-alpha");
      const restoredBrowserWin = restoredWin as unknown as Parameters<ReturnType<typeof createBuiltInBrowserService>["attachToWindow"]>[0];
      // Simulate a restored page that pauses on HTTP Basic Auth before committing a URL.
      fakes.onWebContentsCreated.mockImplementation((wc) => {
        wc.loadURL = vi.fn().mockImplementation((url: string) => {
          wc.emit(
            "login",
            { preventDefault: vi.fn() },
            { url },
            { isProxy: false, scheme: "basic", host: "auth-restore.test", port: 443, realm: "Protected" },
            vi.fn(),
          );
          return new Promise<void>(() => undefined);
        });
      });
      const restoredService = createBuiltInBrowserService({
        stateFilePath,
        getProjectRootForWindow: (candidate) => projectRootByWindow.get(candidate.id) ?? null,
      });
      restoredService.attachToWindow(restoredBrowserWin);
      const status = await restoredService.setBounds({
        x: 0,
        y: 0,
        width: 800,
        height: 600,
        visible: false,
      }, restoredBrowserWin);

      expect(status.tabs.map((tab) => tab.url)).toEqual(["https://auth-restore.test/protected"]);
      expect(status.tabs[0]?.pendingHttpAuth?.host).toBe("auth-restore.test");
      await restoredService.flushStorage();
      expect(savedTabUrls(stateFilePath)).toEqual(["https://auth-restore.test/protected"]);
      restoredService.dispose();
    } finally {
      fakes.onWebContentsCreated.mockReset();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("does not resurrect restored browser views after the service is disposed", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-browser-disposed-restore-"));
    const stateFilePath = path.join(tempDir, "browser-state.json");
    try {
      fakes.appIsReady.mockReturnValue(true);
      fakes.appGetPath.mockImplementation((name: string) => (
        name === "downloads" ? "/Users/test/Downloads" : tempDir
      ));
      const projectRootByWindow = new Map<number, string>();
      const firstWin = fakeBrowserWindow();
      projectRootByWindow.set(firstWin.id, "/Users/ade/project-alpha");
      const firstBrowserWin = firstWin as unknown as Parameters<ReturnType<typeof createBuiltInBrowserService>["attachToWindow"]>[0];
      const firstService = createBuiltInBrowserService({
        stateFilePath,
        getProjectRootForWindow: (candidate) => projectRootByWindow.get(candidate.id) ?? null,
      });
      await firstService.createTab({ url: "https://disposed-restore.test", activate: true }, firstBrowserWin);
      await firstService.flushStorage();
      firstService.dispose();

      fakes.clearWebContentsInstances();
      const migrationStarted = createDeferred<void>();
      const migrationCookies = createDeferred<Array<{ domain?: string; expirationDate?: number }>>();
      fakes.getCookies.mockImplementation(() => {
        migrationStarted.resolve();
        return migrationCookies.promise;
      });
      // An old per-project profile is what makes this launch's profile
      // migration read the shared cookie store; with none, the shared session
      // is not opened at all and there is nothing to wait for.
      fs.mkdirSync(path.join(tempDir, "Partitions", "ade-browser-project-0123456789abcdef"), { recursive: true });
      const restoredWin = fakeBrowserWindow();
      projectRootByWindow.set(restoredWin.id, "/Users/ade/project-alpha");
      const restoredBrowserWin = restoredWin as unknown as Parameters<ReturnType<typeof createBuiltInBrowserService>["attachToWindow"]>[0];
      const restoredService = createBuiltInBrowserService({
        stateFilePath,
        getProjectRootForWindow: (candidate) => projectRootByWindow.get(candidate.id) ?? null,
      });
      restoredService.attachToWindow(restoredBrowserWin);
      const boundsPromise = restoredService.setBounds({
        x: 0,
        y: 0,
        width: 800,
        height: 600,
        visible: true,
      }, restoredBrowserWin);

      await migrationStarted.promise;
      restoredService.dispose();
      migrationCookies.resolve([]);

      await expect(boundsPromise).resolves.toMatchObject({ tabs: [], activeTabId: null });
      expect(fakes.webContentsViewInstances).toHaveLength(0);
      // Drain both writers before removing the profile. Neither shutdown
      // should persist the emptied in-memory tab list over the saved session.
      await firstService.flushStorage();
      await restoredService.flushStorage();
      expect(savedTabUrls(stateFilePath)).toEqual(["https://disposed-restore.test/"]);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("clears a two-collection window's tabs in one event", async () => {
    // A window holds one service per collection — its project and, once the
    // user opens it, the personal one. Clearing per service put the six-events
    // problem back a level up: two broadcasts on the way out, the first of them
    // describing a window that was already half torn down.
    const seen: Array<{ windowId: number | null; payload: BuiltInBrowserEventPayload }> = [];
    const scoped = projectScopedService((payload, targetWindow) => {
      seen.push({ windowId: targetWindow?.id ?? null, payload });
    });
    const service = scoped.service;
    const { win, browserWin } = scoped.openWindow("/Users/ade/project-alpha");
    // A second window that stays open, so the broadcast has somewhere to land
    // and the count is the number of clears rather than a race with teardown.
    const { win: betaWin, browserWin: betaBrowserWin } = scoped.openWindow("/Users/ade/project-beta");
    service.attachToWindow(betaBrowserWin);
    await service.createTab({ url: "https://beta.example.test", activate: true }, betaBrowserWin);
    service.attachToWindow(browserWin);
    const projectStatus = await service.createTab(
      { url: "https://alpha.example.test", activate: true },
      browserWin,
    );
    const personalStatus = await service.createTab(
      { tabCollection: "personal", url: "https://personal.example.test", activate: true },
      browserWin,
    );
    const projectTabId = projectStatus.activeTabId as string;
    const personalTabId = personalStatus.activeTabId as string;
    expect(projectTabId).toBeTruthy();
    expect(personalTabId).toBeTruthy();
    expect(personalTabId).not.toBe(projectTabId);

    try {
      builtInBrowserAgentPresence.touch({
        chatSessionId: "chat-alpha",
        projectRoot: "/Users/ade/project-alpha",
        tabId: projectTabId,
      });
      builtInBrowserAgentPresence.touch({
        chatSessionId: "chat-personal",
        tabId: personalTabId,
      });
      expect(builtInBrowserAgentPresence.list()).toHaveLength(2);

      seen.length = 0;
      win.emit("closed");
      expect(builtInBrowserAgentPresence.list()).toHaveLength(0);
      // One clear, so one presence broadcast to the window still listening.
      const presenceEvents = seen.filter(
        (entry) => entry.payload.type === "agent-presence" && entry.windowId === betaWin.id,
      );
      expect(presenceEvents).toHaveLength(1);
    } finally {
      builtInBrowserAgentPresence.clearForChatSession("chat-alpha");
      builtInBrowserAgentPresence.clearForChatSession("chat-personal");
    }
  });

  it("revokes a project preview when the owning tab closes", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "browser-preview-tab-"));
    const { service, openWindow } = projectScopedService(collector.onEvent);
    try {
      const localFile = path.join(projectRoot, "index.html");
      fs.writeFileSync(localFile, "preview");
      service.attachToWindow(openWindow(projectRoot).browserWin);
      const { url, targetTabId } = await service.navigate({ projectRoot, localFile, url: "about:blank", newTab: true });
      expect(await (await fetch(url!)).text()).toBe("preview");
      await service.closeTab({ projectRoot, tabId: targetTabId! });
      await expect(fetch(url!)).rejects.toThrow();
    } finally {
      service.dispose();
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("routes project-scoped bridge calls to the matching project window", async () => {
    const scoped = projectScopedService(collector.onEvent);
    const service = scoped.service;
    const { browserWin: browserWinA } = scoped.openWindow("/Users/ade/project-alpha");
    const { browserWin: browserWinB } = scoped.openWindow("/Users/ade/project-beta");

    service.attachToWindow(browserWinA);
    await service.createTab({ url: "https://alpha.example.test", activate: true }, browserWinA);
    service.attachToWindow(browserWinB);
    await service.createTab({ url: "https://beta.example.test", activate: true }, browserWinB);

    await service.navigate({
      projectRoot: "/Users/ade/project-alpha",
      url: "https://alpha-two.example.test",
      newTab: true,
    });

    expect(service.getStatus({ projectRoot: "/Users/ade/project-alpha" }).tabs).toHaveLength(2);
    expect(service.getStatus({ projectRoot: "/Users/ade/project-alpha" }).url).toBe("https://alpha-two.example.test/");
    expect(service.getStatus({ projectRoot: "/Users/ade/project-beta" }).tabs).toHaveLength(1);
    expect(service.getStatus({ projectRoot: "/Users/ade/project-beta" }).url).toBe("https://beta.example.test/");
  });

  it("answers getStatusForProjectScope from the asking project, not the frontmost window", async () => {
    // The runtime daemon is project-scoped and the desktop bridge socket is
    // machine-wide, so an unscoped answer here showed project B's phone the
    // tabs of whichever window happened to be frontmost — hiding its own and
    // leaking another project's titles and URLs.
    const scoped = projectScopedService(collector.onEvent);
    const service = scoped.service;
    const { browserWin: browserWinA } = scoped.openWindow("/Users/ade/project-alpha");
    const { browserWin: browserWinB } = scoped.openWindow("/Users/ade/project-beta");

    service.attachToWindow(browserWinB);
    await service.createTab({ url: "https://beta.example.test", activate: true }, browserWinB);
    // Alpha is the frontmost window from here on.
    service.attachToWindow(browserWinA);
    await service.createTab({ url: "https://alpha.example.test", activate: true }, browserWinA);

    const beta = service.getStatusForProjectScope("/Users/ade/project-beta");
    expect(beta?.tabs.map((tab) => tab.url)).toEqual(["https://beta.example.test/"]);
    const alpha = service.getStatusForProjectScope("/Users/ade/project-alpha");
    expect(alpha?.tabs.map((tab) => tab.url)).toEqual(["https://alpha.example.test/"]);
    // Alpha is still the active window: a background status poll must not have
    // moved the pane the human is looking at.
    expect(service.getStatus().tabs.map((tab) => tab.url)).toEqual(["https://alpha.example.test/"]);
  });

  it("returns null from getStatusForProjectScope when no window serves the project", async () => {
    const projectRootByWindow = new Map<number, string>();
    const service = createBuiltInBrowserService({
      onEvent: collector.onEvent,
      getProjectRootForWindow: (win) => projectRootByWindow.get(win.id) ?? null,
    });
    const win = fakeBrowserWindow();
    projectRootByWindow.set(win.id, "/Users/ade/project-beta");
    const browserWin = win as unknown as Parameters<typeof service.attachToWindow>[0];
    service.attachToWindow(browserWin);
    await service.createTab({ url: "https://beta.example.test", activate: true }, browserWin);

    // `null`, not beta's tabs: the daemon renders its own "not open here" state
    // rather than another project's browsing.
    expect(service.getStatusForProjectScope("/Users/ade/project-alpha")).toBeNull();
    // A project-less daemon keeps the frontmost-window behaviour.
    expect(service.getStatusForProjectScope(null)?.tabs).toHaveLength(1);
  });

  it("hosts an unbound project in the caller window without claiming it is already attached", async () => {
    const projectRootByWindow = new Map<number, string>();
    const fallback = vi.fn(() => null);
    const service = createBuiltInBrowserService({
      onEvent: collector.onEvent,
      getProjectRootForWindow: (win) => projectRootByWindow.get(win.id) ?? null,
      getWindowForProjectRoot: () => null,
      getFallbackWindowForProjectRoot: fallback,
    });
    const win = fakeBrowserWindow();
    const browserWin = win as unknown as Parameters<typeof service.attachToWindow>[0];
    projectRootByWindow.set(win.id, "/Users/ade/project-current-tab");

    expect(service.hasWindowForProjectScope("/Users/ade/project-unbound")).toBe(false);
    await service.createTab({
      projectRoot: "/Users/ade/project-unbound",
      url: "https://unbound.example.test",
      activate: true,
    }, browserWin);
    await service.setBounds({
      projectRoot: "/Users/ade/project-unbound",
      x: 12,
      y: 24,
      width: 640,
      height: 360,
      visible: true,
    }, browserWin);

    expect(win.contentView.children).toHaveLength(1);
    expect(service.getStatus({ projectRoot: "/Users/ade/project-unbound" }, browserWin)).toMatchObject({
      attached: true,
      collectionProjectRoot: "/Users/ade/project-unbound",
      url: "https://unbound.example.test/",
    });
    expect(service.hasWindowForProjectScope("/Users/ade/project-unbound")).toBe(true);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("does not materialize a project's browser collection to answer a status poll", async () => {
    // The Work-tools mirror polls this on a timer, once per project, for a phone
    // that may not be looking. Constructing the collection here would restore
    // and `loadURL` every persisted tab of a background project in the shared
    // authenticated profile — for a pane nobody opened.
    const scoped = projectScopedService(collector.onEvent);
    const service = scoped.service;
    const { browserWin } = scoped.openWindow("/Users/ade/project-alpha");
    const { win: betaWin } = scoped.openWindow("/Users/ade/project-beta");

    service.attachToWindow(browserWin);
    await service.createTab({ url: "https://alpha.example.test", activate: true }, browserWin);
    const viewsBefore = fakes.webContentsViewInstances.length;

    // Beta has a window open for it, but its Browser pane has never been used.
    expect(betaWin.contentView.children).toHaveLength(0);
    expect(service.getStatusForProjectScope("/Users/ade/project-beta")).toBeNull();
    // No collection was built, so no persisted tab was restored or loaded.
    expect(fakes.webContentsViewInstances).toHaveLength(viewsBefore);
    // And the frontmost project is untouched.
    expect(service.getStatus().collectionProjectRoot).toBe("/Users/ade/project-alpha");
  });

  it("targets browser events to the owning ADE window", async () => {
    const targetedEvents: Array<{ payload: BuiltInBrowserEventPayload; targetWindow: unknown }> = [];
    const service = createBuiltInBrowserService({
      onEvent: (payload, targetWindow) => targetedEvents.push({ payload, targetWindow }),
    });
    const winA = fakeBrowserWindow();
    const winB = fakeBrowserWindow();
    const browserWinA = winA as unknown as Parameters<typeof service.attachToWindow>[0];
    const browserWinB = winB as unknown as Parameters<typeof service.attachToWindow>[0];

    service.attachToWindow(browserWinA);
    targetedEvents.length = 0;
    await service.createTab({ url: "https://a.example.test", activate: true }, browserWinA);

    expect(targetedEvents.length).toBeGreaterThan(0);
    expect(targetedEvents.every((event) => event.targetWindow === browserWinA)).toBe(true);

    service.attachToWindow(browserWinB);
    targetedEvents.length = 0;
    await service.createTab({ url: "https://b.example.test", activate: true }, browserWinB);

    expect(targetedEvents.length).toBeGreaterThan(0);
    expect(targetedEvents.every((event) => event.targetWindow === browserWinB)).toBe(true);
  });

  it("keeps Google account sign-in inside ADE browser tabs", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    const googleAuthUrl = "https://accounts.google.com/o/oauth2/v2/auth?client_id=test";

    await service.navigate({ url: googleAuthUrl, newTab: true });

    expect(fakes.openExternal).not.toHaveBeenCalled();
    expect(service.getStatus().tabs).toHaveLength(1);
    expect(service.getStatus().url).toBe(googleAuthUrl);
  });

  it("allows in-page Google sign-in navigations", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    service.attachToWindow(fakeBrowserWindow() as unknown as Parameters<typeof service.attachToWindow>[0]);
    await service.createTab({ url: "https://example.test", activate: true });
    fakes.openExternal.mockClear();

    const googleSignInUrl = "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fexample.test";
    const event = { preventDefault: vi.fn() };
    const wc = fakes.webContentsInstances[0];
    wc?.emit("will-navigate", event, googleSignInUrl);

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(fakes.openExternal).not.toHaveBeenCalled();
  });

  it("recovers crashed browser renderers to a blank tab with an error event", async () => {
    const logger = {
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
    };
    let resolveRecovery: () => void = () => undefined;
    const recovered = new Promise<void>((resolve) => {
      resolveRecovery = resolve;
    });
    const service = createBuiltInBrowserService({
      getLogger: () => logger,
      onEvent: (event) => {
        collector.onEvent(event);
        if (
          event.type === "error"
          && event.message.includes("renderer exited (crashed, exit code 133)")
          && event.message.includes("Recovered the tab to a blank page")
        ) {
          resolveRecovery();
        }
      },
    });
    service.attachToWindow(fakeBrowserWindow() as unknown as Parameters<typeof service.attachToWindow>[0]);
    await service.createTab({ url: "https://linear.app/integrations/agents?code=secret", activate: true });
    collector.events.length = 0;

    const wc = fakes.webContentsInstances[0];
    expect(wc, "browser tab webContents exists").toBeTruthy();
    const originalLoadURL = wc.loadURL;
    wc.loadURL = vi.fn(async (url: string) => {
      await originalLoadURL(url);
    });

    wc.emit("render-process-gone", {}, {
      reason: "crashed",
      exitCode: 133,
    });
    await recovered;

    expect(service.getStatus().url).toBe("about:blank");
    expect(service.getStatus().tabs[0]).toMatchObject({
      url: "about:blank",
      isLoading: false,
    });
    expect(collector.events.some((event) => (
      event.type === "error"
      && event.message.includes("renderer exited (crashed, exit code 133)")
      && event.message.includes("Recovered the tab to a blank page")
    ))).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith("built_in_browser.render_process_gone", expect.objectContaining({
      reason: "crashed",
      exitCode: 133,
      url: "https://linear.app",
    }));
  });

  it("introduces every tab request as Chrome: no Electron or app token, Chrome's client hints", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    await service.createTab({ url: "https://example.test", activate: true });

    const [identity] = fakes.filteredBeforeSendHeaders;
    expect(identity?.urls).toEqual(["<all_urls>"]);
    const send = (url: string, requestHeaders: Record<string, string>) => {
      let response: { requestHeaders?: Record<string, string> } | undefined;
      identity?.listener({ url, requestHeaders } as never, (next) => { response = next; });
      return response?.requestHeaders;
    };

    const secure = send("https://accounts.google.com/", {
      "User-Agent": "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) ade-desktop/1.2.3 Chrome/152.0.7977.169 Electron/44.10.1 Safari/537.36",
    });
    // Chrome's reduced UA; the full build goes only in the full-version hint.
    expect(secure?.["User-Agent"]).toBe("Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36");
    expect(secure?.["sec-ch-ua"]).toContain("\"Google Chrome\"");
    expect(secure?.["sec-ch-ua-mobile"]).toBe("?0");

    // A hint the page already sends gains the brand rather than a second header.
    const hinted = send("https://example.test/", { "Sec-CH-UA": "\"Chromium\";v=\"152\", \"Not?A_Brand\";v=\"24\"" });
    expect(Object.keys(hinted ?? {}).filter((key) => key.toLowerCase() === "sec-ch-ua")).toEqual(["Sec-CH-UA"]);
    expect(hinted?.["Sec-CH-UA"]).toContain("\"Google Chrome\"");

    // Hints only go to secure contexts, as in Chrome; a clean request passes through untouched.
    expect(send("http://example.test/", { "User-Agent": "Mozilla/5.0 Chrome/152.0 Safari/537.36" })).toBeUndefined();
    // A UA set on purpose (a device preset or a custom one) is what the page reads from script too: kept as it is.
    const preset = "Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.7444.101 Mobile Safari/537.36";
    expect(send("http://example.test/", { "User-Agent": preset })).toBeUndefined();
  });

  it("allows only narrow Google account auth permissions", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    await service.createTab({ url: "https://example.test", activate: true });

    expect(fakes.dispatchPermissionCheck("storage-access", "https://accounts.google.com")).toBe(true);
    expect(fakes.dispatchPermissionCheck("top-level-storage-access", "https://accounts.google.com")).toBe(true);
    expect(fakes.dispatchPermissionCheck("hid", "https://accounts.google.com")).toBe(false);
    expect(fakes.dispatchPermissionCheck("usb", "https://accounts.google.com")).toBe(false);
    expect(fakes.dispatchPermissionCheck("serial", "https://accounts.google.com")).toBe(false);

    expect(fakes.dispatchPermissionCheck("storage-access", "https://example.test")).toBe(false);
    expect(fakes.dispatchPermissionCheck("media", "https://accounts.google.com")).toBe(false);

    await expect(fakes.dispatchPermissionRequest("storage-access", {
      requestingUrl: "https://accounts.google.com/v3/signin/identifier",
    })).resolves.toBe(true);
    await expect(fakes.dispatchPermissionRequest("top-level-storage-access", {
      requestingUrl: "https://accounts.google.com/v3/signin/identifier",
    })).resolves.toBe(true);
    fakes.permissionPrompt.mockResolvedValue({ response: 1, checkboxChecked: false });
    await expect(fakes.dispatchPermissionRequest("media", {
      requestingUrl: "https://accounts.google.com/v3/signin/identifier",
    })).resolves.toBe(false);
    await expect(fakes.dispatchPermissionRequest("storage-access", {
      requestingUrl: "https://example.test/login",
    })).resolves.toBe(false);
  });

  it("lists and clears remembered browser permissions through the service", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-browser-permissions-service-"));
    const permissionFilePath = path.join(tempDir, "permissions.json");
    try {
      fakes.permissionPrompt.mockResolvedValue({ response: 0, checkboxChecked: true });
      const service = createBuiltInBrowserService({
        onEvent: collector.onEvent,
        permissionFilePath,
      });
      await service.createTab({ url: "https://example.test", activate: true });
      await expect(fakes.dispatchPermissionRequest("geolocation", {
        requestingUrl: "https://example.test/maps",
      })).resolves.toBe(true);

      expect(service.listPermissions()).toMatchObject({
        permissions: [{
          permission: "geolocation",
          origin: "https://example.test",
          decision: "allow",
        }],
      });
      await expect(service.clearPermissions({ origin: "https://example.test" })).resolves.toEqual({
        removed: 1,
        permissions: [],
      });
      await expect(service.clearPermissions({ origin: "not a URL" })).rejects.toThrow(/Invalid permission origin/);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("revokes managed permission status when a browser tab closes", async () => {
    fakes.permissionPrompt.mockResolvedValue({ response: 0, checkboxChecked: true });
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    await service.createTab({ url: "https://example.test", activate: true });
    const tabId = service.getStatus().activeTabId;
    await service.closeTab({ tabId: tabId ?? "" });

    await expect(fakes.dispatchPermissionRequest("notifications", {
      requestingUrl: "https://example.test/alerts",
    })).resolves.toBe(false);
    expect(fakes.permissionPrompt).not.toHaveBeenCalled();
  });

  it("closes exactly the tabs asked for when closes run at the same time", async () => {
    // The cleanup sweep and a chat group's "Close tabs" start several closes
    // at once. Each one awaits before it removes its tab, so a close that
    // remembered a position from before the await removed whichever tab had
    // shifted into it: a tab nobody asked to close.
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    await service.createTab({ url: "https://a.example.test", activate: true });
    await service.createTab({ url: "https://b.example.test", activate: true });
    await service.createTab({ url: "https://c.example.test", activate: true });
    const byHost = (host: string) => service.getStatus().tabs.find((tab) => tab.url?.includes(host))?.id ?? "";
    const [a, b, c] = [byHost("a.example"), byHost("b.example"), byHost("c.example")];
    expect([a, b, c].every(Boolean), "three tabs open").toBe(true);

    await Promise.all([service.closeTab({ tabId: a }), service.closeTab({ tabId: b })]);

    const left = service.getStatus().tabs.map((tab) => tab.id);
    expect(left).toContain(c);
    expect(left).not.toContain(a);
    expect(left).not.toContain(b);
  });

  it("stops a chat's close pass when the chat goes back to work mid-pass", async () => {
    // A close pass awaits each close before the next. A newer lifecycle word
    // for the chat (a turn starting) must stop it there, or the rest of the
    // chat's tabs close in the middle of that turn.
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    const first = await service.createTab({ url: "https://one.example.test", activate: false, laneId: "lane-1", chatSessionId: "chat-1" });
    const second = await service.createTab({ url: "https://two.example.test", activate: false, laneId: "lane-1", chatSessionId: "chat-1" });
    const firstId = first.targetTabId ?? "";
    const secondId = second.targetTabId ?? "";
    expect(firstId && secondId, "two agent tabs open").toBeTruthy();

    expect(service.chatBrowserLifecycle({ chatSessionId: "chat-1", state: "ended" }).tabs).toBe(2);
    // Same tick: the pass is awaiting its first close.
    service.chatBrowserLifecycle({ chatSessionId: "chat-1", state: "running" });

    await vi.waitFor(() => expect(service.getStatus().tabs.map((tab) => tab.id)).not.toContain(firstId));
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    const left = service.getStatus().tabs.map((tab) => tab.id);
    expect(left).toContain(secondId);
    expect(left).not.toContain(firstId);
  });

  /**
   * A service in "Chats I approve" whose open prompts are answered with
   * whatever `answer.next` holds when they appear.
   */
  function createChatApprovingService() {
    const answer: { next: "chat" | "block" } = { next: "chat" };
    const asked: string[] = [];
    let service: ReturnType<typeof createBuiltInBrowserService> | null = null;
    service = createBuiltInBrowserService({
      onEvent: collector.onEvent,
      agentAccessInitialMode: "chats",
      onAgentAccessChange: (snapshot) => {
        for (const prompt of snapshot.prompts) {
          if (asked.includes(prompt.id)) continue;
          asked.push(prompt.id);
          const reply = answer.next;
          queueMicrotask(() => service?.answerAgentAccessPrompt(prompt.id, reply));
        }
      },
    });
    return { service, answer, asked };
  }

  it("blocks agent-triggered popups once the chat is no longer allowed", async () => {
    const { service } = createChatApprovingService();
    await service.createTab({
      url: "https://example.test",
      activate: true,
      laneId: "lane-1",
      chatSessionId: "chat-1",
    });
    service.revokeAgentAccess({ kind: "chat", chatSessionId: "chat-1" });

    const response = fakes.webContentsInstances[0]?.openWindow(
      "https://accounts.google.com/gsi/select",
    );

    expect(response?.action).toBe("deny");
    expect(collector.events.at(-1)).toMatchObject({
      type: "error",
      message: expect.stringContaining("has not allowed this agent to use the DAEX browser"),
    });
  });

  it("asks once per chat before an agent navigates, and keeps the tab leased to it", async () => {
    const { service, asked } = createChatApprovingService();

    await service.navigate({
      url: "https://github.com/settings/tokens",
      newTab: true,
      laneId: "lane-1",
      chatSessionId: "chat-1",
    });
    const tabId = service.getStatus().activeTabId ?? "";
    expect(asked).toHaveLength(1);
    expect(service.getStatus({ tabId, laneId: "lane-1", chatSessionId: "chat-1" }).url)
      .toBe("https://github.com/settings/tokens");
    expect(() => service.getStatus({ tabId, laneId: "lane-2", chatSessionId: "chat-2" }))
      .toThrow(/held by chat chat-1/);
  });

  it("moves a tab lease to the receiving chat or drops it for a new chat", async () => {
    const { service } = createChatApprovingService();
    await service.navigate({
      url: "https://attach.test",
      activate: true,
      newTab: true,
      laneId: "lane-1",
      chatSessionId: "chat-old",
    });
    const tabId = service.getStatus().activeTabId ?? "";

    service.handTabToChat({ tabId, laneId: "lane-2", chatSessionId: "chat-new" });
    expect(service.getStatus()).toMatchObject({
      activeTabId: tabId,
      ownerLaneId: "lane-2",
      ownerChatSessionId: "chat-new",
    });

    service.handTabToChat({ tabId, chatSessionId: null });
    expect(service.getStatus().ownerChatSessionId).toBeNull();
  });

  it("holds and then blocks an agent-triggered redirect once the chat is no longer allowed", async () => {
    const { service, answer, asked } = createChatApprovingService();
    await service.createTab({
      url: "http://localhost:5173",
      activate: true,
      laneId: "lane-1",
      chatSessionId: "chat-1",
    });
    const tabId = service.getStatus().activeTabId ?? "";
    await service.click({
      tabId,
      x: 10,
      y: 20,
      laneId: "lane-1",
      chatSessionId: "chat-1",
      observe: false,
    });
    service.revokeAgentAccess({ kind: "chat", chatSessionId: "chat-1" });
    answer.next = "block";

    const wc = fakes.webContentsInstances[0];
    const loadCountBeforeRedirect = wc?.loadURLCalls.length ?? 0;
    const redirectEvent = { preventDefault: vi.fn() };
    wc?.emit("will-redirect", redirectEvent, "https://console.aws.amazon.com/");
    expect(redirectEvent.preventDefault).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    expect(wc?.getURL()).toBe("http://localhost:5173/");
    expect(wc?.loadURLCalls).toHaveLength(loadCountBeforeRedirect);
    await vi.waitFor(() => expect(collector.events.at(-1)).toMatchObject({
      type: "error",
      message: expect.stringContaining("Blocked agent-triggered redirect"),
    }));
  });

  it("keeps delayed agent redirects and popups behind the approval boundary", async () => {
    const realDateNow = Date.now.bind(Date);
    let dateNow: { mockRestore(): void } | null = null;
    try {
      const { service, answer, asked } = createChatApprovingService();
      await service.createTab({
        url: "http://localhost:5173",
        activate: true,
        laneId: "lane-1",
        chatSessionId: "chat-1",
      });
      const tabId = service.getStatus().activeTabId ?? "";
      await service.click({
        tabId,
        x: 10,
        y: 20,
        laneId: "lane-1",
        chatSessionId: "chat-1",
        observe: false,
      });
      service.revokeAgentAccess({ kind: "chat", chatSessionId: "chat-1" });
      answer.next = "block";
      dateNow = vi.spyOn(Date, "now").mockImplementation(() => realDateNow() + 60_000);

      expect(fakes.webContentsInstances[0]?.openWindow("https://accounts.google.com/gsi/select")?.action)
        .toBe("deny");
      const redirectEvent = { preventDefault: vi.fn() };
      fakes.webContentsInstances[0]?.emit(
        "will-redirect",
        redirectEvent,
        "https://console.aws.amazon.com/",
      );

      expect(redirectEvent.preventDefault).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(asked).toHaveLength(2));
    } finally {
      dateNow?.mockRestore();
    }
  });

  it("clears the persistent agent navigation guard on explicit human navigation", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    const agentStatus = await service.createTab({
      url: "http://localhost:5173",
      activate: true,
      laneId: "lane-1",
      chatSessionId: "chat-1",
    });
    const tabId = agentStatus.activeTabId ?? "";
    await service.click({
      tabId,
      x: 10,
      y: 20,
      laneId: "lane-1",
      chatSessionId: "chat-1",
      observe: false,
    });

    await service.navigate({ tabId, url: "http://localhost:5174/human" });

    expect(service.getStatus()).toMatchObject({
      ownerLaneId: null,
      ownerChatSessionId: null,
      ownerLeaseExpiresAt: null,
    });
    expect(service.getStatus().tabs.find((tab) => tab.id === tabId)?.groupLaneId).toBe("lane-1");
    const popup = fakes.webContentsInstances[0]?.openWindow("https://example.test/human-popup");
    expect(popup?.action).toBe("allow");
  });

  it("assigns ADE browser downloads to the user's Downloads folder", async () => {
    const logger = {
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
    };
    const service = createBuiltInBrowserService({ getLogger: () => logger, onEvent: collector.onEvent });
    await service.createTab({ url: "https://example.test", activate: true });
    const doneHandlers: Array<(_event: unknown, state: "completed" | "cancelled" | "interrupted") => void> = [];
    const item = {
      getFilename: vi.fn(() => "report?:final.zip"),
      getURL: vi.fn(() => "https://example.test/report.zip?token=secret"),
      setSavePath: vi.fn(),
      once: vi.fn((event: "done", handler: (_event: unknown, state: "completed" | "cancelled" | "interrupted") => void) => {
        if (event === "done") doneHandlers.push(handler);
      }),
    };

    const event = fakes.dispatchWillDownload(item);

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(item.setSavePath).toHaveBeenCalledWith(path.join("/Users/test/Downloads", "report__final.zip"));
    expect(item.once).toHaveBeenCalledWith("done", expect.any(Function));

    doneHandlers[0]?.({}, "completed");

    const tab = service.getStatus().tabs[0];
    expect(tab?.id).toEqual(expect.any(String));
    expect(collector.events.at(-1)).toMatchObject({ type: "status" });
    expect(logger.info).toHaveBeenCalledWith("built_in_browser.download_started", expect.objectContaining({
      fileName: "report__final.zip",
      tabId: tab?.id,
      urlOrigin: "https://example.test",
    }));
    const logPayload = JSON.stringify(logger.info.mock.calls);
    expect(logPayload).not.toContain("token=secret");
    expect(logPayload).not.toContain("/Users/test/Downloads");
  });

  it("uses a unique filename when a browser download would overwrite an existing file", async () => {
    const downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-browser-download-"));
    try {
      fs.writeFileSync(path.join(downloadDir, "report.zip"), "");
      fs.writeFileSync(path.join(downloadDir, "report (1).zip"), "");
      fakes.appGetPath.mockImplementationOnce(() => downloadDir);
      const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
      await service.createTab({ url: "https://example.test", activate: true });
      const doneHandlers: Array<(_event: unknown, state: "completed" | "cancelled" | "interrupted") => void> = [];
      const item = {
        getFilename: vi.fn(() => "report.zip"),
        getURL: vi.fn(() => "https://example.test/report.zip"),
        setSavePath: vi.fn(),
        once: vi.fn((event: "done", handler: (_event: unknown, state: "completed" | "cancelled" | "interrupted") => void) => {
          if (event === "done") doneHandlers.push(handler);
        }),
      };

      fakes.dispatchWillDownload(item);

      expect(item.setSavePath).toHaveBeenCalledWith(path.join(downloadDir, "report (2).zip"));
      doneHandlers[0]?.({}, "completed");
    } finally {
      fs.rmSync(downloadDir, { recursive: true, force: true });
    }
  });

  it("reserves in-flight browser download filenames until the download completes", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    await service.createTab({ url: "https://example.test", activate: true });
    const doneHandlers: Array<Array<(_event: unknown, state: "completed" | "cancelled" | "interrupted") => void>> = [];
    const itemFor = (index: number) => {
      doneHandlers[index] = [];
      return {
        getFilename: vi.fn(() => "report.zip"),
        getURL: vi.fn(() => "https://example.test/report.zip"),
        setSavePath: vi.fn(),
        once: vi.fn((event: "done", handler: (_event: unknown, state: "completed" | "cancelled" | "interrupted") => void) => {
          if (event === "done") doneHandlers[index]?.push(handler);
        }),
      };
    };

    const first = itemFor(0);
    const second = itemFor(1);
    const third = itemFor(2);

    fakes.dispatchWillDownload(first);
    fakes.dispatchWillDownload(second);

    expect(first.setSavePath).toHaveBeenCalledWith(path.join("/Users/test/Downloads", "report.zip"));
    expect(second.setSavePath).toHaveBeenCalledWith(path.join("/Users/test/Downloads", "report (1).zip"));

    doneHandlers[0]?.[0]?.({}, "completed");
    fakes.dispatchWillDownload(third);

    expect(third.setSavePath).toHaveBeenCalledWith(path.join("/Users/test/Downloads", "report.zip"));
    doneHandlers[1]?.[0]?.({}, "completed");
    doneHandlers[2]?.[0]?.({}, "completed");
  });

  it("reserves in-flight browser download filenames across project tab collections", async () => {
    const projectRootByWindow = new Map<number, string>();
    const service = createBuiltInBrowserService({
      getProjectRootForWindow: (win) => projectRootByWindow.get(win.id) ?? null,
      onEvent: collector.onEvent,
    });
    const winA = fakeBrowserWindow();
    const winB = fakeBrowserWindow();
    projectRootByWindow.set(winA.id, "/Users/ade/project-alpha");
    projectRootByWindow.set(winB.id, "/Users/ade/project-beta");
    const browserWinA = winA as unknown as Parameters<typeof service.attachToWindow>[0];
    const browserWinB = winB as unknown as Parameters<typeof service.attachToWindow>[0];
    service.attachToWindow(browserWinA);
    service.attachToWindow(browserWinB);
    await service.createTab({ url: "https://alpha.example.test", activate: true }, browserWinA);
    await service.createTab({ url: "https://beta.example.test", activate: true }, browserWinB);
    const doneHandlers: Array<Array<(_event: unknown, state: "completed" | "cancelled" | "interrupted") => void>> = [];
    const itemFor = (index: number) => {
      doneHandlers[index] = [];
      return {
        getFilename: vi.fn(() => "report.zip"),
        getURL: vi.fn(() => "https://example.test/report.zip"),
        setSavePath: vi.fn(),
        once: vi.fn((event: "done", handler: (_event: unknown, state: "completed" | "cancelled" | "interrupted") => void) => {
          if (event === "done") doneHandlers[index]?.push(handler);
        }),
      };
    };
    const first = itemFor(0);
    const second = itemFor(1);

    fakes.dispatchWillDownload(first, fakes.webContentsInstances[0] ?? null);
    fakes.dispatchWillDownload(second, fakes.webContentsInstances[1] ?? null);

    expect(first.setSavePath).toHaveBeenCalledWith(path.join("/Users/test/Downloads", "report.zip"));
    expect(second.setSavePath).toHaveBeenCalledWith(path.join("/Users/test/Downloads", "report (1).zip"));

    doneHandlers[0]?.[0]?.({}, "completed");
    doneHandlers[1]?.[0]?.({}, "completed");
  });

  it("treats in-flight download reservations as case-insensitive on case-insensitive platforms", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    await service.createTab({ url: "https://example.test", activate: true });
    const doneHandlers: Array<Array<(_event: unknown, state: "completed" | "cancelled" | "interrupted") => void>> = [];
    const itemFor = (index: number, filename: string) => {
      doneHandlers[index] = [];
      return {
        getFilename: vi.fn(() => filename),
        getURL: vi.fn(() => `https://example.test/${filename}`),
        setSavePath: vi.fn(),
        once: vi.fn((event: "done", handler: (_event: unknown, state: "completed" | "cancelled" | "interrupted") => void) => {
          if (event === "done") doneHandlers[index]?.push(handler);
        }),
      };
    };
    const first = itemFor(0, "Report.zip");
    const second = itemFor(1, "report.zip");

    fakes.dispatchWillDownload(first);
    fakes.dispatchWillDownload(second);

    expect(first.setSavePath).toHaveBeenCalledWith(path.join("/Users/test/Downloads", "Report.zip"));
    const expectedSecondPath = process.platform === "darwin" || process.platform === "win32"
      ? path.join("/Users/test/Downloads", "report (1).zip")
      : path.join("/Users/test/Downloads", "report.zip");
    expect(second.setSavePath).toHaveBeenCalledWith(expectedSecondPath);

    doneHandlers[0]?.[0]?.({}, "completed");
    doneHandlers[1]?.[0]?.({}, "completed");
  });

  it("blocks a download that cannot be mapped to a managed browser tab", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    await service.createTab({ url: "https://example.test", activate: true });
    const managedWebContents = fakes.webContentsInstances[0];
    const unmanagedWebContents = { session: managedWebContents?.session ?? null } as typeof managedWebContents;
    const item = {
      getFilename: vi.fn(() => "report.zip"),
      getURL: vi.fn(() => "https://example.test/report.zip"),
      setSavePath: vi.fn(),
      once: vi.fn(),
    };

    const event = fakes.dispatchWillDownload(item, unmanagedWebContents);

    expect(event.preventDefault).toHaveBeenCalled();
    expect(item.setSavePath).not.toHaveBeenCalled();
    expect(collector.events.at(-1)).toMatchObject({
      type: "error",
      message: expect.stringContaining("unmanaged webContents"),
    });
  });

  it("cancels a download when no unique filename is available", async () => {
    const downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-browser-download-full-"));
    try {
      fs.writeFileSync(path.join(downloadDir, "report.zip"), "");
      for (let index = 1; index < 1_000; index += 1) {
        fs.writeFileSync(path.join(downloadDir, `report (${index}).zip`), "");
      }
      fakes.appGetPath.mockImplementationOnce(() => downloadDir);
      const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
      await service.createTab({ url: "https://example.test", activate: true });
      const item = {
        getFilename: vi.fn(() => "report.zip"),
        getURL: vi.fn(() => "https://example.test/report.zip"),
        setSavePath: vi.fn(),
        once: vi.fn(),
      };

      const event = fakes.dispatchWillDownload(item);

      expect(event.preventDefault).toHaveBeenCalled();
      expect(item.setSavePath).not.toHaveBeenCalled();
      expect(collector.events.at(-1)).toMatchObject({
        type: "error",
        message: expect.stringContaining("Could not find an unused download filename"),
      });
    } finally {
      fs.rmSync(downloadDir, { recursive: true, force: true });
    }
  });

  it("cancels a download instead of letting setup errors escape the session handler", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    await service.createTab({ url: "https://example.test", activate: true });
    fakes.appGetPath.mockImplementationOnce(() => {
      throw new Error("Downloads folder unavailable");
    });
    const item = {
      getFilename: vi.fn(() => "report.zip"),
      getURL: vi.fn(() => "https://example.test/report.zip"),
      setSavePath: vi.fn(),
      once: vi.fn(),
    };

    const event = fakes.dispatchWillDownload(item);

    expect(event.preventDefault).toHaveBeenCalled();
    expect(item.setSavePath).not.toHaveBeenCalled();
    expect(collector.events.at(-1)).toMatchObject({
      type: "error",
      message: expect.stringContaining("Could not start DAEX browser download"),
    });
  });

  it("tracks explicit lane claims instead of inferring Browser ownership from the visible sidebar", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });

    expect(service.getStatus()).toMatchObject({
      ownerLaneId: null,
      ownerChatSessionId: null,
      ownerClaimedAt: null,
    });

    await service.createTab({
      url: "https://example.test",
      activate: true,
      openPanel: true,
      laneId: "lane-1",
      chatSessionId: "chat-1",
    });

    const status = service.getStatus();
    expect(status.ownerLaneId).toBe("lane-1");
    expect(status.ownerChatSessionId).toBe("chat-1");
    expect(status.ownerClaimedAt).toEqual(expect.any(String));
    expect(status.tabs[0]).toMatchObject({
      ownerLaneId: "lane-1",
      ownerChatSessionId: "chat-1",
      ownerClaimedAt: expect.any(String),
    });
    const openEvent = collector.events.findLast((event) => event.type === "open-request");
    expect(openEvent).toMatchObject({
      type: "open-request",
      status: {
        ownerLaneId: "lane-1",
        ownerChatSessionId: "chat-1",
      },
    });
  });

  it("tracks browser ownership per tab and keeps the active owner as a compatibility alias", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });

    await service.createTab({
      url: "http://localhost:4201/first",
      activate: true,
      laneId: "lane-1",
      chatSessionId: "chat-1",
    });
    const firstTabId = service.getStatus().activeTabId;

    await service.createTab({
      url: "http://localhost:4202/second",
      activate: true,
      laneId: "lane-2",
      chatSessionId: "chat-2",
    });
    const secondTabId = service.getStatus().activeTabId;

    expect(firstTabId).toEqual(expect.any(String));
    expect(secondTabId).toEqual(expect.any(String));
    expect(secondTabId).not.toBe(firstTabId);

    let status = service.getStatus();
    expect(status.ownerLaneId).toBe("lane-2");
    expect(status.tabs.find((tab) => tab.id === firstTabId)).toMatchObject({
      ownerLaneId: "lane-1",
      ownerChatSessionId: "chat-1",
    });
    expect(status.tabs.find((tab) => tab.id === secondTabId)).toMatchObject({
      ownerLaneId: "lane-2",
      ownerChatSessionId: "chat-2",
    });

    service.claim({ tabId: firstTabId, laneId: "lane-3", chatSessionId: "chat-3", force: true });
    status = service.getStatus();
    expect(status.activeTabId).toBe(secondTabId);
    expect(status.ownerLaneId).toBe("lane-2");
    expect(status.tabs.find((tab) => tab.id === firstTabId)).toMatchObject({
      ownerLaneId: "lane-3",
      ownerChatSessionId: "chat-3",
    });

    await service.switchTab({ tabId: firstTabId ?? "" });
    status = service.getStatus();
    expect(status.activeTabId).toBe(firstTabId);
    expect(status.ownerLaneId).toBe("lane-3");
    expect(status.ownerChatSessionId).toBe("chat-3");
  });

  describe("isolated sign-ins", () => {
    /** The partition the most recently created tab view was given. */
    const newestPartition = (): string | undefined => (
      fakes.webContentsViewInstances.at(-1)?.webPreferences as { partition?: string } | undefined
    )?.partition;
    const chat = (chatSessionId: string) => ({ laneId: "lane-1", chatSessionId });

    it("gives each chat and profile its own in-memory sign-in, apart from the user's", async () => {
      const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
      const open = async (input: Record<string, unknown>) => {
        const status = await service.navigate({ url: "https://app.test/login", newTab: true, ...input });
        return { tabId: status.targetTabId, partition: newestPartition() };
      };

      const shared = await open({});
      const viewer = await open({ profile: "viewer", ...chat("chat-1") });
      const viewerAgain = await open({ profile: "viewer", ...chat("chat-1") });
      const owner = await open({ profile: "owner", ...chat("chat-1") });
      const otherChatViewer = await open({ profile: "viewer", ...chat("chat-2") });
      const unnamed = await open({ isolated: true, ...chat("chat-1") });

      expect(shared.partition).toBe("persist:ade-browser");
      const isolated = [viewer, owner, otherChatViewer, unnamed].map((entry) => entry.partition);
      expect(isolated.every((partition) => partition && !partition.startsWith("persist:"))).toBe(true);
      expect(new Set(isolated).size).toBe(4);
      expect(viewerAgain.partition).toBe(viewer.partition);
      const profileOf = (tabId: string | null | undefined) => (
        service.getStatus().tabs.find((tab) => tab.id === tabId)?.isolatedProfile ?? null
      );
      expect([shared, viewer, owner, otherChatViewer, unnamed].map((entry) => profileOf(entry.tabId)))
        .toEqual([null, "viewer", "owner", "viewer", "default"]);
    });

    it("reuses only a tab in the sign-in the open asked for", async () => {
      const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
      const reuse = (input: Record<string, unknown>) => service.navigate({
        url: "https://app.test/",
        reuseOwnedTab: true,
        ...chat("chat-1"),
        ...input,
      });

      const viewer = await reuse({ profile: "viewer" });
      const shared = await reuse({});
      expect(shared.targetTabCreated).toBe(true);
      expect(shared.targetTabId).not.toBe(viewer.targetTabId);

      const viewerAgain = await reuse({ profile: "viewer" });
      expect(viewerAgain).toMatchObject({ targetTabId: viewer.targetTabId, targetTabCreated: false });
      const sharedAgain = await reuse({});
      expect(sharedAgain).toMatchObject({ targetTabId: shared.targetTabId, targetTabCreated: false });

      await expect(service.navigate({
        url: "https://app.test/",
        tabId: shared.targetTabId,
        profile: "viewer",
        ...chat("chat-1"),
      })).rejects.toThrow(/not in the isolated profile "viewer"/);
      expect(service.getStatus().tabs).toHaveLength(2);
    });

    it.each([
      ["a space", "bad name"],
      ["a path", "../viewer"],
      ["41 characters", "a".repeat(41)],
      ["punctuation", "viewer!"],
    ])("refuses a profile name with %s before opening anything", async (_label, profile) => {
      const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
      await expect(service.createTab({ url: "https://app.test/", profile, ...chat("chat-1") }))
        .rejects.toThrow(/profile name/);
      await expect(service.navigate({ url: "https://app.test/", profile, ...chat("chat-1") }))
        .rejects.toThrow(/profile name/);
      expect(service.getStatus().tabs).toHaveLength(0);
      expect(fakes.webContentsViewInstances).toHaveLength(0);
    });

    it("wipes a sign-in when its last tab closes, and a new tab waits for the wipe", async () => {
      const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
      const first = await service.navigate({ url: "https://app.test/", newTab: true, profile: "viewer", ...chat("chat-1") });
      const partition = newestPartition();
      const second = await service.navigate({ url: "https://app.test/", newTab: true, profile: "viewer", ...chat("chat-1") });

      await service.closeTab({ tabId: first.targetTabId ?? "" });
      expect(fakes.clearStorageData).not.toHaveBeenCalled();

      const wipe = createDeferred<void>();
      fakes.clearStorageData.mockReturnValueOnce(wipe.promise);
      await service.closeTab({ tabId: second.targetTabId ?? "" });
      expect(fakes.clearStorageData).toHaveBeenCalledWith(partition);

      const viewsBefore = fakes.webContentsViewInstances.length;
      let reopened = false;
      const reopen = service
        .navigate({ url: "https://app.test/", newTab: true, profile: "viewer", ...chat("chat-1") })
        .then((status) => { reopened = true; return status; });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(reopened).toBe(false);
      expect(fakes.webContentsViewInstances).toHaveLength(viewsBefore);

      wipe.resolve();
      await reopen;
      expect(newestPartition()).toBe(partition);
    });

    it("opens a popup in its opener's sign-in", async () => {
      const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
      await service.navigate({ url: "https://app.test/", newTab: true, profile: "viewer", ...chat("chat-1") });
      const partition = newestPartition();
      const opener = fakes.webContentsInstances.at(-1);

      const response = opener?.openWindow("https://app.test/share");
      expect(response?.action).toBe("allow");
      response?.createWindow?.({});

      expect(newestPartition()).toBe(partition);
      expect(service.getStatus().tabs.at(-1)?.isolatedProfile).toBe("viewer");
    });
  });

  it("reuses the current chat's owned tab for agent browser opens", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });

    await service.createTab({
      url: "https://first.test",
      activate: true,
      laneId: "lane-1",
      chatSessionId: "chat-1",
    });
    const firstTabId = service.getStatus().activeTabId;

    await service.createTab({
      url: "https://second.test",
      activate: true,
      laneId: "lane-2",
      chatSessionId: "chat-2",
    });
    const secondTabId = service.getStatus().activeTabId;

    let status = await service.navigate({
      url: "https://reused.test",
      laneId: "lane-1",
      chatSessionId: "chat-1",
      reuseOwnedTab: true,
      openPanel: true,
    });

    expect(status.tabs).toHaveLength(2);
    expect(status.activeTabId).toBe(firstTabId);
    expect(status.url).toBe("https://reused.test/");
    expect(status.tabs.find((tab) => tab.id === firstTabId)).toMatchObject({
      url: "https://reused.test/",
      ownerLaneId: "lane-1",
      ownerChatSessionId: "chat-1",
    });
    // The other chat's tab is listed, marked as held, and was not reused.
    expect(status.tabs.find((tab) => tab.id === secondTabId)).toMatchObject({
      url: "https://second.test/",
      heldByOtherChat: true,
    });

    status = await service.navigate({
      url: "https://fresh.test",
      laneId: "lane-3",
      chatSessionId: "chat-3",
      reuseOwnedTab: true,
    });

    expect(status.tabs).toHaveLength(3);
    expect(status.url).toBe("https://fresh.test/");
    expect(status.tabs.at(-1)).toMatchObject({
      url: "https://fresh.test/",
      ownerLaneId: "lane-3",
      ownerChatSessionId: "chat-3",
    });
    expect(service.getStatus().tabs).toHaveLength(3);
  });

  // An agent with no tab of its own must name one. Falling back to the tab in
  // front ran its reads and clicks in the user's page and claimed it.
  it("refuses a chat's command with no tab named when the chat owns no tab", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    await service.createTab({ url: "https://mail.example", activate: true });
    const usersTabId = service.getStatus().activeTabId ?? "";
    const agent = { laneId: "lane-1", chatSessionId: "chat-1" };

    await expect(service.reload(agent)).rejects.toThrow(/This chat has no browser tab here/);
    expect(() => service.getTrace(agent)).toThrow(/This chat has no browser tab here/);
    // Asking to use the browser does not claim the tab in front either.
    await service.requestOriginAccess(agent);
    expect(service.getStatus().tabs.find((tab) => tab.id === usersTabId)).toMatchObject({
      ownerChatSessionId: null,
      ownerLaneId: null,
    });

    // With a tab of its own, the same command runs there, not in the user's.
    const own = await service.createTab({ url: "https://own.example", activate: false, ...agent });
    await service.reload(agent);
    expect(service.getTrace(agent).tabId).toBe(own.targetTabId);
    expect(service.getStatus().activeTabId).toBe(usersTabId);
  });

  it("does not reuse a same-lane tab owned by another chat when chat identity is missing", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });

    await service.createTab({
      url: "https://chat-owned.test",
      activate: true,
      laneId: "lane-1",
      chatSessionId: "chat-1",
    });
    const firstTabId = service.getStatus().activeTabId;

    const status = await service.navigate({
      url: "https://lane-only.test",
      laneId: "lane-1",
      reuseOwnedTab: true,
    });

    // A lane-only caller sees its lane's chat-owned tab (so it can tell why the
    // browser is full) but must not reuse it: the open landed in a new tab.
    expect(status.tabs).toHaveLength(2);
    expect(status.activeTabId).not.toBe(firstTabId);
    expect(status.tabs.find((tab) => tab.id === firstTabId)).toMatchObject({
      url: "https://chat-owned.test/",
      ownerChatSessionId: "chat-1",
    });
    expect(service.getStatus().tabs.find((tab) => tab.id === firstTabId)).toMatchObject({
      url: "https://chat-owned.test/",
      ownerChatSessionId: "chat-1",
    });
    expect(status.tabs.at(-1)).toMatchObject({
      url: "https://lane-only.test/",
      ownerLaneId: "lane-1",
      ownerChatSessionId: null,
    });
  });

  it("navigates and drives an owned browser tab in the background", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });

    await service.createTab({
      url: "https://owned.test",
      activate: true,
      laneId: "lane-1",
      chatSessionId: "chat-1",
    });
    const ownedTabId = service.getStatus().activeTabId;

    await service.createTab({
      url: "https://visible.test",
      activate: true,
      laneId: "lane-2",
      chatSessionId: "chat-2",
    });
    const visibleTabId = service.getStatus().activeTabId;

    let status = await service.navigate({
      url: "https://background.test",
      laneId: "lane-1",
      chatSessionId: "chat-1",
      reuseOwnedTab: true,
      activate: false,
      openPanel: false,
    });

    expect(status.tabs).toHaveLength(2);
    expect(status.activeTabId).toBeNull();
    expect(status.tabs.find((tab) => tab.id === ownedTabId)).toMatchObject({
      url: "https://background.test/",
      ownerLaneId: "lane-1",
      ownerChatSessionId: "chat-1",
    });

    const clickResult = await service.click({
      x: 10,
      y: 20,
      laneId: "lane-1",
      chatSessionId: "chat-1",
      observe: false,
    });
    const screenshot = await service.captureScreenshot({
      laneId: "lane-1",
      chatSessionId: "chat-1",
    });

    status = service.getStatus();
    expect(status.activeTabId).toBe(visibleTabId);
    expect(clickResult.trace).toMatchObject({
      tabId: ownedTabId,
      status: "ok",
    });
    expect(screenshot).toMatchObject({
      width: 320,
      height: 180,
    });
  });

  it("captures a non-active tab by id without switching the visible tab", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });

    await service.createTab({ url: "https://first.test", activate: true, laneId: "lane-1" });
    const firstTabId = service.getStatus().activeTabId;
    await service.createTab({ url: "https://second.test", activate: true, laneId: "lane-2" });
    const activeBeforeCapture = service.getStatus().activeTabId;

    const screenshot = await service.captureScreenshot({ tabId: firstTabId });

    expect(screenshot).toMatchObject({
      width: 320,
      height: 180,
      dataUrl: "data:image/png;base64,dGVzdA==",
    });
    expect(service.getStatus().activeTabId).toBe(activeBeforeCapture);
  });

  it("a remote viewer answers a tab's HTTP sign-in by its id, and a stale id is refused", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    try {
      await service.createTab({ url: "https://intranet.test/", activate: true });
      const tabId = service.getStatus().activeTabId!;
      const wc = fakes.webContentsInstances.at(-1)!;
      const callback = vi.fn();
      wc.emit(
        "login",
        { preventDefault: vi.fn() },
        { url: "https://intranet.test/", pid: 1, isRequestForNavigation: true, firstAuthAttempt: true },
        { isProxy: false, scheme: "basic", host: "intranet.test", port: 443, realm: "Staff" },
        callback,
      );
      const pending = service.getStatus().tabs[0]!.pendingHttpAuth!;
      expect(pending).toMatchObject({ origin: "https://intranet.test", realm: "Staff", isProxy: false });
      expect(service.captureTabFrameForRuntime({ tabId })?.pendingHttpAuth).toMatchObject({ id: pending.id });

      await expect(service.sendTabInputForRuntime({
        tabId,
        event: { type: "httpAuth", challengeId: "stale", username: "a", password: "b" },
      })).resolves.toEqual({ ok: false });
      expect(callback).not.toHaveBeenCalled();

      await expect(service.sendTabInputForRuntime({
        tabId,
        event: { type: "httpAuth", challengeId: pending.id, username: "alice", password: "pw" },
      })).resolves.toEqual({ ok: true });
      expect(callback).toHaveBeenCalledWith("alice", "pw");
      expect(service.getStatus().tabs[0]!.pendingHttpAuth).toBeNull();
    } finally {
      service.dispose();
    }
  });

  it("limits phone navigation to a live, explicitly selected web tab", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    try {
      await service.createTab({ url: "https://first.test/", activate: true });
      const tabId = service.getStatus().activeTabId!;
      await service.createTab({ url: "https://second.test/", activate: true });
      const secondId = service.getStatus().activeTabId!;
      const navigate = (id: string, url: string) => service.sendTabInputForRuntime({
        tabId: id, event: { type: "navigate", url },
      });
      for (const address of ["file:///private", "about:blank", "https://alice@example.test/"]) {
        await expect(navigate(tabId, address)).resolves.toEqual({ ok: false });
      }
      await expect(navigate("gone", "https://other.test/")).resolves.toEqual({ ok: false });
      await expect(navigate(tabId, "https://first.test/detail")).resolves.toEqual({ ok: true });
      const status = service.getStatus();
      expect(status.activeTabId).toBe(secondId);
      expect(status.tabs.find(tab => tab.id === secondId)?.url).toBe("https://second.test/");
      expect(status.tabs.find(tab => tab.id === tabId)?.url).toBe("https://first.test/detail");
    } finally {
      service.dispose();
    }
  });

  it("an agent's navigation and actions stop waiting when the page asks for an HTTP sign-in", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    try {
      await service.createTab({ url: "https://start.test/", activate: true });
      const tabId = service.getStatus().activeTabId!;
      const wc = fakes.webContentsInstances.at(-1)!;
      const challenge = (host: string, callback: ReturnType<typeof vi.fn>) => wc.emit(
        "login",
        { preventDefault: vi.fn() },
        { url: `https://${host}/`, pid: 1, isRequestForNavigation: true, firstAuthAttempt: true },
        { isProxy: false, scheme: "basic", host, port: 443, realm: "Private" },
        callback,
      );
      // Chromium holds the load until someone answers the sign-in.
      const pageCallback = vi.fn();
      wc.loadURL = vi.fn(() => {
        challenge("private.test", pageCallback);
        return new Promise<void>(() => {});
      });

      const status = await service.navigate({ url: "https://private.test/", tabId });
      expect(status.tabs.find((tab) => tab.id === tabId)?.pendingHttpAuth).toMatchObject({ host: "private.test" });

      // Moving the tab on cancels it.
      wc.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false, url: "https://elsewhere.test/" });
      expect(pageCallback).toHaveBeenCalledWith();
      expect(service.getStatus().tabs[0]!.pendingHttpAuth).toBeNull();

      // A click whose page then asks for a sign-in fails with what to do, not a hang.
      fakes.setSendCommand(async (method) => {
        if (method === "Input.dispatchMouseEvent") {
          challenge("click.test", vi.fn());
          return new Promise(() => {});
        }
        return {};
      });
      await expect(service.click({ tabId, x: 5, y: 5, observe: false })).rejects.toThrow(
        /https:\/\/click\.test \(realm "Private"\) asks for an HTTP sign-in .*Only a person can sign in/,
      );
      expect(service.getStatus().tabs[0]!.pendingHttpAuth).toMatchObject({ host: "click.test" });
    } finally {
      service.dispose();
    }
  });

  it("a remote viewer's typing reaches the cross-site frame that holds an unfocused tab's focus", async () => {
    const commands: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
    fakes.setSendCommand(async (method, params, sessionId) => {
      commands.push({ method, params, sessionId });
      const expression = typeof params?.expression === "string" ? params.expression : "";
      if (method === "Runtime.evaluate" && expression.includes("contentDocument") && expression.startsWith("(() =>")) {
        return sessionId ? { result: { type: "object" } } : { result: { objectId: "focused-iframe" } };
      }
      if (method === "DOM.describeNode") return { node: { frameId: "SSO-FRAME" } };
      if (method === "Target.attachToTarget") return { sessionId: "SSO-SESSION" };
      return {};
    });
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    try {
      await service.createTab({ url: "https://checkout.test/", activate: true });
      const tabId = service.getStatus().activeTabId!;
      const wc = fakes.webContentsInstances.at(-1)! as unknown as { insertText: ReturnType<typeof vi.fn>; sendInputEvent: ReturnType<typeof vi.fn> };
      wc.insertText = vi.fn();
      wc.sendInputEvent = vi.fn();

      await expect(service.sendTabInputForRuntime({ tabId, event: { type: "text", text: "4242" } })).resolves.toEqual({ ok: true });
      await expect(service.sendTabInputForRuntime({ tabId, event: { type: "key", key: "Up" } })).resolves.toEqual({ ok: true });

      expect(commands.filter((command) => command.method.startsWith("Input.")).map((command) => [
        command.method,
        command.sessionId,
        command.params?.text ?? command.params?.key,
      ])).toEqual([
        ["Input.insertText", "SSO-SESSION", "4242"],
        ["Input.dispatchKeyEvent", "SSO-SESSION", "ArrowUp"],
        ["Input.dispatchKeyEvent", "SSO-SESSION", "ArrowUp"],
      ]);
      expect(wc.insertText).not.toHaveBeenCalled();
      expect(wc.sendInputEvent).not.toHaveBeenCalled();
    } finally {
      service.dispose();
    }
  });

  it("an agent's and a remote viewer's clicks over a cross-site frame of an unfocused tab go to that frame, at its own pixels", async () => {
    const commands: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
    fakes.setSendCommand(async (method, params, sessionId) => {
      commands.push({ method, params, sessionId });
      // The top document's point lands on a card <iframe> drawn at (40, 80); inside it, a field.
      if (method === "DOM.getNodeForLocation") return { backendNodeId: 9 };
      if (method === "DOM.describeNode") {
        return sessionId ? { node: { nodeName: "INPUT" } } : { node: { nodeName: "IFRAME", frameId: "CARD-FRAME" } };
      }
      if (method === "DOM.getBoxModel") return { model: { content: [40, 80, 440, 80, 440, 240, 40, 240], width: 400, height: 160 } };
      if (method === "Target.attachToTarget") return { sessionId: "CARD-SESSION" };
      return {};
    });
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    try {
      await service.createTab({ url: "https://checkout.test/", activate: true });
      const tabId = service.getStatus().activeTabId!;
      const wc = fakes.webContentsInstances.at(-1)! as unknown as {
        sendInputEvent: ReturnType<typeof vi.fn>;
        executeJavaScript: (code: string) => Promise<unknown>;
      };
      wc.sendInputEvent = vi.fn();
      wc.executeJavaScript = async () => [1000, 500];
      const frameClicks = () => commands
        .filter((command) => command.method === "Input.dispatchMouseEvent")
        .map((command) => [command.sessionId, command.params?.type, command.params?.x, command.params?.y]);

      await service.click({ tabId, x: 100, y: 120, observe: false });
      expect(frameClicks()).toEqual([
        ["CARD-SESSION", "mouseMoved", 60, 40],
        ["CARD-SESSION", "mousePressed", 60, 40],
        ["CARD-SESSION", "mouseReleased", 60, 40],
      ]);

      commands.length = 0;
      // A tenth across and a quarter down a 1000x500 page: (100, 125).
      await expect(service.sendTabInputForRuntime({ tabId, event: { type: "click", x: 0.1, y: 0.25 } })).resolves.toEqual({ ok: true });
      expect(frameClicks()).toEqual([
        ["CARD-SESSION", "mouseMoved", 60, 45],
        ["CARD-SESSION", "mousePressed", 60, 45],
        ["CARD-SESSION", "mouseReleased", 60, 45],
      ]);
      // Nothing reached the outer page.
      expect(wc.sendInputEvent).not.toHaveBeenCalled();
      expect(commands.filter((command) => command.method === "Target.detachFromTarget")).toHaveLength(1);
    } finally {
      service.dispose();
    }
  });

  it("a remote viewer's fast typing into a cross-site frame lands in order, with the debugger attached throughout", async () => {
    let wc: { debugger: { isAttached: () => boolean } } | null = null;
    const steps: string[] = [];
    let releaseFirst: () => void = () => {};
    fakes.setSendCommand(async (method, params, sessionId) => {
      const expression = typeof params?.expression === "string" ? params.expression : "";
      if (method === "Runtime.evaluate" && expression.includes("contentDocument") && expression.startsWith("(() =>")) {
        return sessionId ? { result: { type: "object" } } : { result: { objectId: "focused-iframe" } };
      }
      if (method === "DOM.describeNode") return { node: { frameId: "CARD-FRAME" } };
      if (method === "Target.attachToTarget") return { sessionId: "CARD-SESSION" };
      if (method === "Input.insertText") {
        steps.push(`send ${String(params?.text)}${wc?.debugger.isAttached() ? "" : " (detached)"}`);
        // The first keystroke is slow to land; the second arrives meanwhile.
        if (params?.text === "4") {
          return new Promise((resolve) => {
            releaseFirst = () => {
              steps.push("landed 4");
              resolve({});
            };
          });
        }
      }
      return {};
    });
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    try {
      await service.createTab({ url: "https://checkout.test/", activate: true });
      const tabId = service.getStatus().activeTabId!;
      wc = fakes.webContentsInstances.at(-1)! as unknown as { debugger: { isAttached: () => boolean } };

      const first = service.sendTabInputForRuntime({ tabId, event: { type: "text", text: "4" } });
      const second = service.sendTabInputForRuntime({ tabId, event: { type: "text", text: "2" } });
      await vi.waitFor(() => expect(steps).toContain("send 4"));
      // A turn of the event loop: room for the second keystroke to overtake, if it could.
      await new Promise((resolve) => setImmediate(resolve));
      releaseFirst();

      await expect(Promise.all([first, second])).resolves.toEqual([{ ok: true }, { ok: true }]);
      expect(steps).toEqual(["send 4", "landed 4", "send 2"]);
      // The last borrow let the debugger go.
      expect(wc.debugger.isAttached()).toBe(false);
    } finally {
      service.dispose();
    }
  });

  it("blocks another lane from driving a leased tab unless forced", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    await service.createTab({ url: "https://lease.test", activate: true, laneId: "lane-1" });
    const tabId = service.getStatus().activeTabId ?? "";
    expect(service.getStatus().ownerLeaseExpiresAt).toEqual(expect.any(String));

    expect(() => service.startSession({ tabId, laneId: "lane-2" })).toThrow(/held by lane lane-1/);

    await expect(
      service.click({ tabId, x: 10, y: 20, laneId: "lane-2", observe: false }),
    ).rejects.toThrow(/held by lane lane-1/);
    expect(service.getTrace({ tabId }).entries.at(-1)).toMatchObject({
      action: "click",
      status: "error",
      error: expect.stringContaining("held by lane lane-1"),
    });

    await expect(
      service.click({ tabId, x: 10, y: 20, laneId: "lane-2", force: true, observe: false }),
    ).resolves.toMatchObject({ ok: true });
    expect(service.getStatus().ownerLaneId).toBe("lane-2");
  });

  it("blocks another chat in the same lane from driving a leased tab unless forced", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    await service.createTab({
      url: "https://chat-lease.test",
      activate: true,
      laneId: "lane-1",
      chatSessionId: "chat-1",
    });
    const tabId = service.getStatus().activeTabId ?? "";

    expect(() => service.startSession({ tabId, laneId: "lane-1", chatSessionId: "chat-2" }))
      .toThrow(/held by chat chat-1 in lane lane-1/);

    await expect(
      service.click({ tabId, x: 10, y: 20, laneId: "lane-1", chatSessionId: "chat-2", observe: false }),
    ).rejects.toThrow(/held by chat chat-1 in lane lane-1/);
    expect(service.getTrace({ tabId }).entries.at(-1)).toMatchObject({
      action: "click",
      status: "error",
      error: expect.stringContaining("held by chat chat-1 in lane lane-1"),
    });

    await expect(
      service.click({ tabId, x: 10, y: 20, laneId: "lane-1", chatSessionId: "chat-2", force: true, observe: false }),
    ).resolves.toMatchObject({ ok: true });
    expect(service.getStatus()).toMatchObject({
      ownerLaneId: "lane-1",
      ownerChatSessionId: "chat-2",
    });
  });

  it("enforces tab leases for browser reads, screenshots, traces, and navigation controls", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    await service.createTab({
      url: "https://sensitive-session.test",
      activate: true,
      laneId: "lane-1",
      chatSessionId: "chat-1",
    });
    const tabId = service.getStatus().activeTabId ?? "";
    const otherOwner = { tabId, laneId: "lane-1", chatSessionId: "chat-2" };
    const ownedSession = service.startSession({ tabId, laneId: "lane-1", chatSessionId: "chat-1" }).session;

    expect(() => service.getStatus(otherOwner)).toThrow(/held by chat chat-1/);
    await expect(service.captureScreenshot(otherOwner)).rejects.toThrow(/held by chat chat-1/);
    await expect(service.observe({ ...otherOwner, includeDom: false })).rejects.toThrow(/held by chat chat-1/);
    expect(() => service.getTrace(otherOwner)).toThrow(/held by chat chat-1/);
    await expect(service.reload(otherOwner)).rejects.toThrow(/held by chat chat-1/);
    await expect(service.selectPoint({ ...otherOwner, x: 10, y: 20 })).rejects.toThrow(/held by chat chat-1/);
    expect(service.listSessions({ laneId: "lane-1", chatSessionId: "chat-2" }).sessions).toEqual([]);
    expect(() => service.endSession({
      sessionId: ownedSession.id,
      laneId: "lane-1",
      chatSessionId: "chat-2",
    })).toThrow(/held by chat chat-1/);

    await expect(service.captureScreenshot({ ...otherOwner, force: true })).resolves.toMatchObject({
      width: 320,
      height: 180,
    });
    expect(service.getStatus()).toMatchObject({
      ownerLaneId: "lane-1",
      ownerChatSessionId: "chat-2",
    });
  });

  it("authorizes selected browser context against the tab that created it", async () => {
    fakes.setSendCommand(async (method) => {
      switch (method) {
        case "DOM.getNodeForLocation":
          return { backendNodeId: 42 };
        case "DOM.resolveNode":
          return { object: { objectId: "selection-owner" } };
        case "Runtime.callFunctionOn":
          return {
            result: {
              value: {
                tagName: "button",
                selector: "button#private",
                testId: null,
                frame: { x: 0, y: 0, width: 10, height: 10 },
                pixelRatio: 1,
                url: "http://localhost/private",
                title: "private",
                metadata: { viewport: { width: 100, height: 100 } },
              },
            },
          };
        default:
          return {};
      }
    });

    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    await service.createTab({
      url: "http://localhost/first",
      activate: true,
      laneId: "lane-1",
      chatSessionId: "chat-1",
    });
    const selectionTabId = service.getStatus().activeTabId ?? "";
    await service.createTab({
      url: "http://localhost/second",
      activate: true,
      laneId: "lane-1",
      chatSessionId: "chat-2",
    });
    const activeTabId = service.getStatus().activeTabId ?? "";
    await service.selectPoint({
      tabId: selectionTabId,
      x: 10,
      y: 20,
      includeScreenshot: false,
      laneId: "lane-1",
      chatSessionId: "chat-1",
    });

    await expect(service.selectCurrent({
      tabId: activeTabId,
      laneId: "lane-1",
      chatSessionId: "chat-2",
    })).rejects.toThrow(/held by chat chat-1/);
    await expect(service.clearSelection({
      tabId: activeTabId,
      laneId: "lane-1",
      chatSessionId: "chat-2",
    })).rejects.toThrow(/held by chat chat-1/);
    expect(service.getStatus().hasSelection).toBe(true);

    await expect(service.selectCurrent({
      tabId: selectionTabId,
      laneId: "lane-1",
      chatSessionId: "chat-1",
    })).resolves.toMatchObject({ item: { componentId: "button#private" } });
    await service.clearSelection({
      tabId: selectionTabId,
      laneId: "lane-1",
      chatSessionId: "chat-1",
    });
    expect(service.getStatus().hasSelection).toBe(false);
  });

  it("rejects leased tab switching before mutating the active tab", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    await service.createTab({ url: "https://first-lease.test", activate: true, laneId: "lane-1" });
    const firstTabId = service.getStatus().activeTabId ?? "";
    await service.createTab({ url: "https://second-lease.test", activate: true, laneId: "lane-2" });
    const activeBefore = service.getStatus().activeTabId;

    await expect(
      service.switchTab({ tabId: firstTabId, laneId: "lane-2" }),
    ).rejects.toThrow(/held by lane lane-1/);

    expect(service.getStatus().activeTabId).toBe(activeBefore);
  });

  it.each([
    ["a load superseded by a redirect or a newer navigation", "ERR_ABORTED (-3) loading 'https://x.test/'", true],
    ["a load that failed (the tab records the error)", "ERR_NAME_NOT_RESOLVED (-105) loading 'https://x.test/'", true],
    ["a broken call such as a destroyed tab", "Object has been destroyed", false],
  ])("navigate answers instead of throwing for %s", async (_label, message, resolves) => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    await service.createTab({ url: "https://first.test", activate: true });
    const wc = fakes.webContentsInstances[0];
    expect(wc, "browser tab webContents exists").toBeTruthy();
    wc.loadURL = vi.fn(async () => {
      throw new Error(message);
    });

    const navigation = service.navigate({ url: "https://x.test" });
    if (resolves) await expect(navigation).resolves.toMatchObject({ activeTabId: service.getStatus().activeTabId });
    else await expect(navigation).rejects.toThrow(message);
    expect(wc.loadURL).toHaveBeenCalledWith("https://x.test/");
  });
});

describe("createBuiltInBrowserService — switchTab and navigate inspect/selection invariants", () => {
  let collector: ReturnType<typeof captureStatusEvents>;

  beforeEach(() => {
    collector = captureStatusEvents();
    fakes.resetSendCommand();
    fakes.clearDebuggerInstances();
    fakes.clearWebContentsInstances();
    fakes.clearBeforeSendHeadersHandlers();
    fakes.clearSessionEventHandlers();
    fakes.clearPermissionHandlers();
    fakes.openExternal.mockClear();
    fakes.appGetPath.mockClear();
    fakes.appGetPath.mockImplementation((name: string) => name === "downloads" ? "/Users/test/Downloads" : "/tmp");
  });

  it("runs the inspect page script so field values and secret attributes never reach the agent, and React dev source fills the item", async () => {
    const dom = new JSDOM(`<!doctype html><body>
      <form id="login" data-auth-token="tok-123" class="card">
        <input type="hidden" name="csrf" value="csrf-secret">
        <input id="email" type="email" value="me@example.com">
        <input type="submit" value="Sign in">
        <textarea>private note</textarea>
        <script>window.__SECRET = "s3";</script>
      </form></body>`, { runScripts: "outside-only", url: "https://example.test/login" });
    const form = dom.window.document.getElementById("login");
    expect(form, "fixture form").toBeTruthy();
    // React dev builds hang the fiber on the DOM node; _debugSource is where the JSX was written.
    Object.assign(form as object, {
      __reactFiber$test: {
        type: "form",
        _debugSource: { fileName: "/repo/src/auth/LoginForm.tsx", lineNumber: 42, columnNumber: 7 },
        return: { type: function LoginForm() {}, return: null },
      },
    });
    fakes.setSendCommand(async (method, params) => {
      switch (method) {
        case "DOM.getNodeForLocation":
          return { backendNodeId: 7 };
        case "DOM.resolveNode":
          return { object: { objectId: "login-form" } };
        case "Runtime.callFunctionOn": {
          // Run the exact script the service sends over CDP, in a real DOM.
          const pageFunction = dom.window.eval(`(${String(params?.functionDeclaration)})`) as (this: Element) => unknown;
          return { result: { value: pageFunction.call(form as Element) } };
        }
        default:
          return {};
      }
    });

    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    await service.navigate({ url: "https://example.test/login", newTab: true });
    const result = await service.selectPoint({ x: 10, y: 10, includeScreenshot: false });
    const item = result.item;
    expect(item, "selection item").toBeTruthy();
    const metadata = item?.metadata as Record<string, unknown>;
    const html = String(metadata.html);
    const prompt = JSON.stringify(item);

    for (const secret of ["tok-123", "csrf-secret", "me@example.com", "private note", "__SECRET"]) {
      expect(prompt).not.toContain(secret);
    }
    expect(html).toContain("<form");
    expect(html).toContain('value="Sign in"');
    expect(metadata.attributes).toMatchObject({ "data-auth-token": "[redacted]", class: "card" });
    expect(item).toMatchObject({ sourceFile: "/repo/src/auth/LoginForm.tsx", sourceLine: 42 });
    expect(metadata.frameworkSource).toMatchObject({ framework: "react", confidence: "exact", componentStack: ["LoginForm"] });
  });
});

describe("createBuiltInBrowserService — runaway tab flood isolation & backpressure", () => {
  let collector: ReturnType<typeof captureStatusEvents>;

  beforeEach(() => {
    vi.useRealTimers();
    collector = captureStatusEvents();
    fakes.resetSendCommand();
    fakes.clearDebuggerInstances();
    fakes.clearWebContentsInstances();
    fakes.clearBeforeSendHeadersHandlers();
    fakes.clearSessionEventHandlers();
    fakes.clearPermissionHandlers();
    fakes.openExternal.mockClear();
    fakes.appIsReady.mockReset();
    fakes.appIsReady.mockReturnValue(false);
    fakes.appGetPath.mockClear();
    fakes.appGetPath.mockImplementation((name: string) => name === "downloads" ? "/Users/test/Downloads" : "/tmp");
  });

  it("bounds memory, suppresses floods, and coalesces IPC under 10,000 console errors + 10,000 network failures", async () => {
    vi.useFakeTimers();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-browser-flood-"));
    fakes.appIsReady.mockReturnValue(true);
    fakes.appGetPath.mockImplementation((name: string) => (
      name === "downloads" ? "/Users/test/Downloads" : tempDir
    ));
    const warnCalls: Array<{ event: string; meta: Record<string, unknown> | undefined }> = [];
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn((event: string, meta?: Record<string, unknown>) => {
        warnCalls.push({ event, meta });
      }),
      error: vi.fn(),
    };
    const service = createBuiltInBrowserService({
      onEvent: collector.onEvent,
      getLogger: () => logger as never,
    });
    try {
      await service.createTab({ url: "http://localhost:5173/work", activate: true });
      const wc = fakes.webContentsInstances[0]!;
      collector.events.length = 0;

      for (let i = 0; i < 10_000; i += 1) {
        wc.emit("console-message", {}, 3, `Unhandled rejection #${i}`, i + 1, "http://localhost:5173/app.js");
      }
      for (let i = 0; i < 10_000; i += 1) {
        const reqId = `req-${i}`;
        fakes.dispatchBeforeRequest({
          id: reqId,
          webContentsId: wc.id,
          url: `http://localhost:5173/api/loop/${i}`,
          method: "GET",
          resourceType: "xhr",
        });
        fakes.dispatchRequestError({
          id: reqId,
          webContentsId: wc.id,
          url: `http://localhost:5173/api/loop/${i}`,
          method: "GET",
          resourceType: "xhr",
          error: "net::ERR_CONNECTION_REFUSED",
        });
      }
      // Also open 1,000 never-finishing requests to verify pendingNetworkRequests cap.
      for (let i = 0; i < 1_000; i += 1) {
        fakes.dispatchBeforeRequest({
          id: `stuck-${i}`,
          webContentsId: wc.id,
          url: `http://localhost:5173/api/stream/${i}`,
          method: "GET",
          resourceType: "xhr",
        });
      }

      // During the synchronous storm, diagnostics IPC has not flooded.
      const diagnosticsBeforeTick = collector.events.filter((event) => event.type === "diagnostics");
      expect(diagnosticsBeforeTick).toHaveLength(0);

      // One trailing coalesced diagnostics publish lands after 250ms with full counts.
      vi.advanceTimersByTime(300);
      const diagnosticsAfterTick = collector.events.filter((event) => event.type === "diagnostics");
      expect(diagnosticsAfterTick).toHaveLength(1);
      expect(diagnosticsAfterTick[0]).toMatchObject({
        type: "diagnostics",
        consoleErrorCount: 10_000,
        failedRequestCount: 10_000,
      });

      // Flood warnings were throttled to once per channel, never 10,000 times.
      const floodWarnings = warnCalls.filter((entry) => entry.event === "built_in_browser.diagnostic_flood_suppressed");
      expect(floodWarnings).toHaveLength(2);
      expect(floodWarnings.map((entry) => entry.meta?.channel).sort()).toEqual(["console", "network"]);
      expect(floodWarnings.every((entry) => entry.meta?.urlOrigin === "http://localhost:5173")).toBe(true);

      // Observe snapshot stays strictly bounded and carries the suppressed summary lines.
      const observeOnce = async () => {
        const pending = service.observe({ includeDom: false });
        await vi.advanceTimersByTimeAsync(2_000);
        return pending;
      };
      const observation = await observeOnce();
      const diagnostics = observation.diagnostics;
      expect(diagnostics, "observation diagnostics").toBeTruthy();
      expect(diagnostics!.console.length).toBeLessThanOrEqual(40);
      expect(diagnostics!.network.length).toBeLessThanOrEqual(80);
      expect(diagnostics!.pendingRequestCount).toBeLessThanOrEqual(256);
      expect(diagnostics!.console.at(-1)?.message).toContain("Suppressed 9940 rapid console messages");
      expect(diagnostics!.network.at(-1)?.error).toContain("Suppressed 9940 rapid network diagnostics");

      // Navigating to a fresh page resets counters and flood suppression.
      await service.navigate({ url: "http://localhost:5173/clean" });
      // High-volume debug/info chatter must NOT suppress genuine console errors.
      for (let i = 0; i < 100; i += 1) {
        wc.emit("console-message", {}, 1, `Noisy info #${i}`, i + 1, "http://localhost:5173/clean.js");
      }
      wc.emit("console-message", {}, 3, "Critical error after chatter", 99, "http://localhost:5173/clean.js");
      vi.advanceTimersByTime(300);
      const afterReset = await observeOnce();
      expect(afterReset.diagnostics?.console.some((entry) => entry.message === "Critical error after chatter")).toBe(true);

      // Disposing while a diagnostics timer is pending emits nothing afterward.
      collector.events.length = 0;
      wc.emit("console-message", {}, 3, "Pending before dispose", 1, "http://localhost:5173/clean.js");
      service.dispose();
      vi.advanceTimersByTime(1_000);
      expect(collector.events.filter((event) => event.type === "diagnostics")).toHaveLength(0);
    } finally {
      service.dispose();
      fakes.appIsReady.mockReturnValue(false);
      vi.useRealTimers();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("coalesces rapid page-title-updated and did-navigate-in-page storms into bounded status IPC events", async () => {
    vi.useFakeTimers();
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    try {
      await service.createTab({ url: "http://localhost:5173/app", activate: true });
      const wc = fakes.webContentsInstances[0]!;
      // Advance past the initial createTab emit window so the first event exercises the leading edge.
      vi.advanceTimersByTime(500);
      collector.events.length = 0;

      for (let i = 0; i < 5_000; i += 1) {
        wc.currentTitle = `Spinning ${i}`;
        wc.emit("page-title-updated", {}, wc.currentTitle);
        wc.emit("did-navigate-in-page", {}, `http://localhost:5173/app#${i}`, true);
        wc.emit("page-favicon-updated", {}, [i % 2 === 0 ? "http://localhost:5173/a.ico" : "http://localhost:5173/b.ico"]);
      }

      const immediateStatuses = collector.events.filter((event) => event.type === "status");
      expect(immediateStatuses).toHaveLength(1);

      vi.advanceTimersByTime(300);
      const totalStatuses = collector.events.filter((event) => event.type === "status");
      expect(totalStatuses).toHaveLength(2);
      const latest = totalStatuses.at(-1);
      expect(latest && latest.type === "status" ? latest.status.tabs[0]?.title : null).toBe("Spinning 4999");
    } finally {
      service.dispose();
      vi.useRealTimers();
    }
  });

  it("bounds CDP Network.* storms, isolates temporary debugger detaches across tabs, and throttles unresponsive background tabs", async () => {
    vi.useFakeTimers();
    const warnCalls: Array<{ event: string; meta: Record<string, unknown> | undefined }> = [];
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn((event: string, meta?: Record<string, unknown>) => {
        warnCalls.push({ event, meta });
      }),
      error: vi.fn(),
    };
    const service = createBuiltInBrowserService({
      onEvent: collector.onEvent,
      getLogger: () => logger as never,
    });
    try {
      const tabA = await service.createTab({ url: "https://tab-a.test/", activate: true });
      const tabB = await service.createTab({ url: "https://tab-b.test/", activate: false });
      const wcA = fakes.webContentsInstances[0]!;
      const wcB = fakes.webContentsInstances[1]!;

      // 1. CDP Network.* storm stays bounded and cleans up on debugger detach.
      await service.setNetworkLogging({ tabId: tabB.targetTabId, enabled: true });
      for (let i = 0; i < 1_000; i += 1) {
        wcB.debugger.emit("message", {}, "Network.requestWillBeSent", {
          requestId: `cdp-req-${i}`,
          type: "Fetch",
          request: {
            url: `https://tab-b.test/api?token=secret-${i}&n=${i}`,
            method: "GET",
            headers: { Authorization: "Bearer super-secret" },
          },
        });
      }
      const log = await service.getNetworkLog({ tabId: tabB.targetTabId, limit: 500 });
      expect(log.recordedCount).toBeLessThanOrEqual(500);
      expect(log.droppedCount).toBeGreaterThan(0);
      expect(warnCalls.filter((w) => w.event === "built_in_browser.diagnostic_flood_suppressed" && w.meta?.channel === "cdp_network")).toHaveLength(1);

      // External Chromium detach clears networkLogging state and tab CDP listeners.
      wcB.debugger.emit("detach", {}, "target_closed");
      wcB.debugger.attached = false;
      expect(wcB.debugger.listenerCount("message")).toBe(0);
      expect(wcB.debugger.listenerCount("detach")).toBe(0);
      expect((await service.getNetworkLog({ tabId: tabB.targetTabId })).enabled).toBe(false);

      // 2. Inspecting Tab A must NOT leak a temporary debugger borrow attached on Tab B,
      //    and stopping inspect while a debugger hold (e.g. networkLogging) is active on Tab A
      //    must keep the debugger attached for that hold.
      await service.startInspect({ tabId: tabA.targetTabId });
      expect(wcA.debugger.isAttached()).toBe(true);
      await service.selectPoint({ tabId: tabB.targetTabId, x: 10, y: 10, includeScreenshot: false });
      expect(wcB.debugger.isAttached()).toBe(false);
      await service.setNetworkLogging({ tabId: tabA.targetTabId, enabled: true });
      await service.stopInspect();
      expect(wcA.debugger.isAttached()).toBe(true);
      expect((await service.getNetworkLog({ tabId: tabA.targetTabId })).enabled).toBe(true);
      await service.setNetworkLogging({ tabId: tabA.targetTabId, enabled: false });
      expect(wcA.debugger.isAttached()).toBe(false);

      // 3. Unresponsive event on a background tab detaches an idle debugger,
      //    enforces background throttling, throttles warning logs, and restores
      //    throttling policy on recovery (`responsive`).
      service.claim({ tabId: tabB.targetTabId, laneId: "lane-agent", chatSessionId: "chat-agent" });
      wcB.debugger.attach();
      expect(wcB.debugger.isAttached()).toBe(true);
      wcB.emit("unresponsive");
      wcB.emit("unresponsive");
      expect(wcB.debugger.isAttached()).toBe(false);
      expect(wcB.backgroundThrottlingCalls.at(-1)).toBe(true);
      expect(warnCalls.filter((w) => w.event === "built_in_browser.tab_unresponsive")).toHaveLength(1);
      wcB.emit("responsive");
      expect(wcB.backgroundThrottlingCalls.at(-1)).toBe(false);
    } finally {
      service.dispose();
      vi.useRealTimers();
    }
  });

  it("restores inactive persisted tabs asleep without eager loadURL until activated", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-browser-lazy-restore-"));
    const stateFilePath = path.join(tempDir, "browser-state.json");
    try {
      fakes.appIsReady.mockReturnValue(true);
      fakes.appGetPath.mockImplementation((name: string) => (
        name === "downloads" ? "/Users/test/Downloads" : tempDir
      ));
      const projectRootByWindow = new Map<number, string>();
      const firstWin = fakeBrowserWindow();
      projectRootByWindow.set(firstWin.id, "/Users/ade/project-lazy");
      const firstBrowserWin = firstWin as unknown as Parameters<ReturnType<typeof createBuiltInBrowserService>["attachToWindow"]>[0];
      const firstService = createBuiltInBrowserService({
        stateFilePath,
        getProjectRootForWindow: (candidate) => projectRootByWindow.get(candidate.id) ?? null,
      });
      await firstService.createTab({ url: "https://bg-one.test/dashboard", activate: true }, firstBrowserWin);
      await firstService.createTab({ url: "https://bg-two.test/runaway", activate: true }, firstBrowserWin);
      await firstService.createTab({ url: "https://active.test/home", activate: true }, firstBrowserWin);
      await firstService.flushStorage();
      firstService.dispose();

      fakes.clearWebContentsInstances();
      // The active tab's page never finishes: the other tabs must not wait for it.
      fakes.onWebContentsCreated.mockImplementation((wc) => {
        const load = wc.loadURL;
        wc.loadURL = (url) => load(url).then(() => (url.includes("active.test") ? new Promise<void>(() => undefined) : undefined));
      });
      const restoredWin = fakeBrowserWindow();
      projectRootByWindow.set(restoredWin.id, "/Users/ade/project-lazy");
      const restoredBrowserWin = restoredWin as unknown as Parameters<ReturnType<typeof createBuiltInBrowserService>["attachToWindow"]>[0];
      const restoredService = createBuiltInBrowserService({
        stateFilePath,
        getProjectRootForWindow: (candidate) => projectRootByWindow.get(candidate.id) ?? null,
      });
      restoredService.attachToWindow(restoredBrowserWin);
      await vi.waitFor(() => {
        expect(restoredService.getStatus(restoredBrowserWin).tabs).toHaveLength(3);
      });

      const status = restoredService.getStatus(restoredBrowserWin);
      expect(status.tabs.map((tab) => ({ url: tab.url, sleeping: tab.sleeping }))).toEqual([
        { url: "https://bg-one.test/dashboard", sleeping: true },
        { url: "https://bg-two.test/runaway", sleeping: true },
        { url: "https://active.test/home", sleeping: false },
      ]);
      // Only the active tab eagerly loaded at boot; inactive tabs did not spin up loads.
      expect(fakes.webContentsInstances[0]?.loadURLCalls).toHaveLength(0);
      expect(fakes.webContentsInstances[1]?.loadURLCalls).toHaveLength(0);
      expect(fakes.webContentsInstances[2]?.loadURLCalls.map((call) => call.url)).toEqual([
        "https://active.test/home",
      ]);

      // Switching to a sleeping restored tab wakes and loads it on demand.
      const firstTabId = status.tabs[0]!.id;
      const secondTabId = status.tabs[1]!.id;
      await restoredService.switchTab({ tabId: firstTabId }, restoredBrowserWin);
      expect(fakes.webContentsInstances[0]?.loadURLCalls.map((call) => call.url)).toEqual([
        "https://bg-one.test/dashboard",
      ]);
      expect(restoredService.getStatus(restoredBrowserWin).tabs[0]?.sleeping).toBe(false);

      // Navigating a sleeping tab directly loads only the new URL without waking the old URL first.
      await restoredService.navigate({ tabId: secondTabId, url: "https://fresh.test/page" }, restoredBrowserWin);
      expect(fakes.webContentsInstances[1]?.loadURLCalls.map((call) => call.url)).toEqual([
        "https://fresh.test/page",
      ]);
      expect(restoredService.getStatus(restoredBrowserWin).tabs[1]?.sleeping).toBe(false);
      // A change made while a restored page still loads is saved too.
      await restoredService.flushStorage();
      expect(fs.readFileSync(stateFilePath, "utf8")).toContain("https://fresh.test/page");
      restoredService.dispose();
    } finally {
      fakes.onWebContentsCreated.mockReset();
      fakes.appIsReady.mockReturnValue(false);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("follows an agent opening a tab in a visible idle pane and respects input on that page", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    const win = fakeBrowserWindow();
    win.setFocused(true);
    service.attachToWindow(win as unknown as Parameters<typeof service.attachToWindow>[0]);
    try {
      await service.createTab({ url: "https://start.test" });
      await service.setBounds({ x: 0, y: 0, width: 640, height: 480, visible: true });
      const agent = { laneId: "lane-1", chatSessionId: "chat-1", activate: false };
      const first = await service.navigate({ ...agent, newTab: true, url: "https://first.test" });
      expect(service.getStatus().activeTabId).toBe(first.targetTabId);
      fakes.webContentsViewInstances.at(-1)!.webContents.emit("before-mouse-event", {}, { type: "mouseDown" });
      const second = await service.createTab({ ...agent, url: "https://second.test" });
      expect(second.targetTabId).not.toBe(first.targetTabId);
      expect(service.getStatus().activeTabId).toBe(first.targetTabId);
    } finally {
      service.dispose();
    }
  });

  it("reports a popup closing during touch release without waiting for a CDP reply", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    try {
      const { targetTabId: tabId } = await service.navigate({ url: "https://login.test", newTab: true });
      await service.setEmulation({ tabId, width: 375, height: 812, mobile: true });
      const wc = fakes.webContentsViewInstances.at(-1)!.webContents;
      const touches: unknown[] = [];
      fakes.setSendCommand(async (method, params) => {
        if (method === "Input.dispatchTouchEvent") {
          touches.push(params?.type);
          if (params?.type === "touchEnd") {
            wc.isDestroyed = () => true;
            wc.emit("destroyed");
            return new Promise(() => {});
          }
        }
        return {};
      });
      const result = await service.click({ tabId, x: 30, y: 50 });
      expect(touches).toEqual(["touchStart", "touchEnd"]);
      expect(result).toMatchObject({ ok: true, observation: null, effect: { status: "observed" } });
    } finally {
      service.dispose();
    }
  });

  it("refuses a saved link that changed or became covered before the click", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-browser-target-"));
    const url = "https://docs.test/";
    const link = {
      index: 1, tagName: "a", selector: "nav > a", label: "Drafts", href: url + "drafts",
      frame: { x: 20, y: 40, width: 240, height: 32 },
    };
    let reachable = true;
    let presses = 0;
    fakes.setSendCommand(async (method, params) => {
      if (method === "Input.dispatchMouseEvent" && params?.type === "mousePressed") presses++;
      if (method !== "Runtime.evaluate") return {};
      return { result: { value: {
        snapshot: { url, elements: [{ ...link }] }, target: { ...link }, targetReachable: reachable,
      } } };
    });
    fakes.appIsReady.mockReturnValue(true);
    fakes.appGetPath.mockReturnValue(tempDir);
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    try {
      const opened = await service.navigate({ url, newTab: true, isolated: true });
      const tabId = opened.targetTabId!;
      const snapshot = await service.observe({ tabId });
      const handle = snapshot.dom!.elements[0]!.handle!;
      const click = () => service.click({ tabId, handle, observe: false, waitAfterMs: 0 });
      link.href = url + "publish";
      await expect(click()).rejects.toThrow(/changed/);
      link.href = url + "drafts";
      reachable = false;
      await expect(click()).rejects.toThrow(/covered/);
      expect(presses).toBe(0);
      reachable = true;
      link.frame.x += 100;
      for (let look = 0; look < 20; look += 1) await service.observe({ tabId, ephemeral: true }); // More than disk or memory keeps.
      expect(fs.existsSync(snapshot.filePath!)).toBe(true);
      await click();
      expect(presses).toBe(1);
    } finally {
      service.dispose();
      fakes.appIsReady.mockReturnValue(false);
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("rejects recycled-row handles on click and fill, blocks covered non-handle clicks, and guards window-close keystrokes", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-browser-l01-"));
    const url = "https://app.test/invoices";
    let docTimeOrigin = 1000;
    let rowContext = "Invoice #1042 $450";
    let reachable = true;
    let blocker: string | null = null;
    let presses = 0;
    let inserts = 0;
    let keysDispatched = 0;
    let clearCalls = 0;
    const targetEl = () => ({
      index: 1,
      tagName: "input",
      role: "textbox",
      selector: "tr:nth-of-type(1) > td > input",
      label: "Amount",
      text: null,
      context: rowContext,
      frame: { x: 20, y: 40, width: 120, height: 28 },
    });
    fakes.setSendCommand(async (method, params) => {
      if (method === "Input.dispatchMouseEvent" && params?.type === "mousePressed") presses += 1;
      if (method === "Input.insertText") inserts += 1;
      if (method === "Input.dispatchKeyEvent") keysDispatched += 1;
      if (method !== "Runtime.evaluate") return {};
      const expr = String(params?.expression ?? "");
      if (expr.includes('el.localName === "textarea"')) return { result: { value: true } };
      // Mirror AGENT_DOM_COLLECTOR_FUNCTION's atomic pre-clear expectedTarget guard.
      const payloadMatch = expr.match(/\)\((\{[\s\S]*\})\)$/);
      const payload = payloadMatch ? (JSON.parse(payloadMatch[1]!) as { clear?: boolean; expectedTarget?: { context?: string | null; timeOrigin?: number | null } }) : {};
      const exp = payload.expectedTarget;
      const current = targetEl();
      if (exp && typeof exp.timeOrigin === "number" && exp.timeOrigin !== docTimeOrigin) {
        return { result: { value: { snapshot: { url, timeOrigin: docTimeOrigin, viewport: { x: 0, y: 0, width: 800, height: 600 }, elements: [current] }, target: current, error: "The observed document reloaded since this handle was captured. Observe again before acting." } } };
      }
      if (exp && (exp.context ?? null) !== (current.context ?? null)) {
        return { result: { value: { snapshot: { url, timeOrigin: docTimeOrigin, viewport: { x: 0, y: 0, width: 800, height: 600 }, elements: [current] }, target: current, error: "The observed control's row or container context changed (recycled or reordered item). Observe again before acting." } } };
      }
      if (payload.clear) clearCalls += 1;
      return {
        result: {
          value: {
            snapshot: { url, timeOrigin: docTimeOrigin, viewport: { x: 0, y: 0, width: 800, height: 600 }, elements: [current] },
            viewportMetrics: { width: 800, devicePixelRatio: 2 },
            target: current,
            targetReachable: reachable,
            targetBlocker: blocker,
          },
        },
      };
    });
    fakes.appIsReady.mockReturnValue(true);
    fakes.appGetPath.mockReturnValue(tempDir);
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    try {
      const opened = await service.navigate({ url, newTab: true, isolated: true });
      const tabId = opened.targetTabId!;
      const obs = await service.observe({ tabId, includeScreenshot: false });
      const handle = obs.dom!.elements[0]!.handle!;

      // 1. Recycled row context rejects handle click AND handle fill before clearing or typing.
      rowContext = "Invoice #1043 $900";
      await expect(service.click({ tabId, handle, observe: false, waitAfterMs: 0 })).rejects.toThrow(/context changed/);
      await expect(service.fill({ tabId, handle, value: "999", observe: false, waitAfterMs: 0 })).rejects.toThrow(/context changed/);
      expect(presses).toBe(0);
      expect(clearCalls).toBe(0);
      expect(inserts).toBe(0);

      // 2. Document reload (timeOrigin change) rejects handle even when row context matches.
      rowContext = "Invoice #1042 $450";
      docTimeOrigin = 2000;
      await expect(service.fill({ tabId, handle, value: "999", observe: false, waitAfterMs: 0 })).rejects.toThrow(/reloaded/);
      expect(clearCalls).toBe(0);

      // 3. Non-handle click blocked when target is covered by an overlay.
      docTimeOrigin = 1000;
      reachable = false;
      blocker = 'dialog "Confirm" (div#modal)';
      await expect(service.click({ tabId, selector: "tr:nth-of-type(1) > td > input", observe: false, waitAfterMs: 0 }))
        .rejects.toThrow(/covered by dialog "Confirm"/);
      expect(presses).toBe(0);

      // 4. Cmd+W / Meta+w / Control+w refused in dispatchKey; valid shortcut Meta+k allowed.
      await expect(service.dispatchKey({ tabId, key: "Meta+w", observe: false, waitAfterMs: 0 })).rejects.toThrow(/close-tab\/window/);
      await expect(service.dispatchKey({ tabId, key: "Control+w", observe: false, waitAfterMs: 0 })).rejects.toThrow(/close-tab\/window/);
      expect(keysDispatched).toBe(0);
      await service.dispatchKey({ tabId, key: "Meta+k", observe: false, waitAfterMs: 0 });
      expect(keysDispatched).toBe(2);
    } finally {
      service.dispose();
      fakes.appIsReady.mockReturnValue(false);
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("idle-follows reused owned tabs unless --background or recent chrome interaction, and avoids redundant Runtime.enable", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-browser-o16-l05-"));
    let runtimeEnableCount = 0;
    fakes.setSendCommand(async (method) => {
      if (method === "Runtime.enable") runtimeEnableCount += 1;
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: {
              snapshot: { url: "https://agent.test/", viewport: { x: 0, y: 0, width: 800, height: 600 }, elements: [] },
              viewportMetrics: { width: 800, devicePixelRatio: 2 },
            },
          },
        };
      }
      return {};
    });
    fakes.appIsReady.mockReturnValue(true);
    fakes.appGetPath.mockReturnValue(tempDir);
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    const win = fakeBrowserWindow();
    win.setFocused(true);
    service.attachToWindow(win as unknown as Parameters<typeof service.attachToWindow>[0]);
    try {
      const userTab = await service.createTab({ url: "https://user.test" });
      await service.setBounds({ x: 0, y: 0, width: 800, height: 600, visible: true });
      const agent = { laneId: "lane-1", chatSessionId: "chat-1", reuseOwnedTab: true, activate: false };
      const owned = await service.navigate({ ...agent, url: "https://agent.test/1" });
      expect(service.getStatus().activeTabId).toBe(owned.targetTabId);

      // User switches back to their tab (bumps lastBrowserInput via human chrome action).
      await service.switchTab({ tabId: userTab.targetTabId! });
      expect(service.getStatus().activeTabId).toBe(userTab.targetTabId);

      // Agent reuses its owned tab while user was just active -> does NOT steal focus.
      await service.navigate({ ...agent, url: "https://agent.test/2" });
      expect(service.getStatus().activeTabId).toBe(userTab.targetTabId);

      // With --background: never follows even when idle.
      await service.navigate({ ...agent, background: true, url: "https://agent.test/3" } as Parameters<typeof service.navigate>[0]);
      expect(service.getStatus().activeTabId).toBe(userTab.targetTabId);

      // Warm CDP caches Runtime.enable across sequential observes on the same tab.
      runtimeEnableCount = 0;
      await service.observe({ tabId: owned.targetTabId!, includeScreenshot: false });
      await service.observe({ tabId: owned.targetTabId!, includeScreenshot: false });
      expect(runtimeEnableCount).toBe(1);
    } finally {
      service.dispose();
      fakes.appIsReady.mockReturnValue(false);
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("confirms redacted password text input in an isolated tab via private before/after equality without leaking the value", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-browser-private-input-"));
    const typedValue = "example-password-one";
    let fieldValue = "";
    let acceptTyping = true;
    let editing = false;
    const seenSalts: string[] = [];

    const makeSnapshot = () => ({
      url: "https://auth.test/login",
      title: "Sign in",
      capturedAt: "2026-12-12T00:00:00.000Z",
      viewport: { x: 0, y: 0, width: 1280, height: 800 },
      scroll: { x: 0, y: 0 },
      elementCount: 1,
      elements: [{
        index: 1,
        tagName: "input",
        role: "textbox",
        label: "Password",
        text: null,
        value: null,
        placeholder: null,
        selector: "input#password",
        testId: null,
        href: null,
        disabled: false,
        frame: { x: 20, y: 40, width: 240, height: 32 },
        center: { x: 140, y: 56 },
      }],
      focusKey: "input|textbox|password|Password|input#password",
      textKey: "abcdef01:7",
    });

    fakes.setSendCommand(async (method, params) => {
      if (method === "Runtime.evaluate" && params?.expression === editableFocus) {
        return { result: { value: editing } };
      }
      if (method === "Runtime.evaluate" && typeof params?.expression === "string" && params.expression.includes('return "insert_text"')) {
        return { result: { value: editing ? "insert_text" : "not_editable" } };
      }
      if (method === "Input.insertText" && acceptTyping && typeof params?.text === "string") {
        fieldValue += params.text;
        return {};
      }
      if (method === "Runtime.evaluate" && typeof params?.expression === "string") {
        const match = /\)\((\{[\s\S]*\})\)$/.exec(params.expression);
        if (match) {
          const payload = JSON.parse(match[1]!) as { inputProbeSalt?: string; clear?: boolean; locate?: unknown };
          if (payload.inputProbeSalt) seenSalts.push(payload.inputProbeSalt);
          const beforeVal = fieldValue;
          if (payload.clear) fieldValue = "";
          const digest = payload.inputProbeSalt
            ? `${payload.inputProbeSalt}:${beforeVal.length}:${Buffer.from(beforeVal).toString("hex")}`
            : undefined;
          const snap = makeSnapshot();
          return {
            result: {
              value: {
                readyState: "complete",
                snapshot: snap,
                target: payload.locate ? snap.elements[0] : null,
                focusKeyAfterLocate: payload.locate ? snap.focusKey : undefined,
                scrolledIntoView: false,
                targetReachable: true,
                ...(payload.inputProbeSalt
                  ? { inputState: { elementKey: snap.focusKey, valueDigest: digest } }
                  : {}),
                error: null,
              },
            },
          };
        }
      }
      return {};
    });

    fakes.appIsReady.mockReturnValue(true);
    fakes.appGetPath.mockImplementation((name: string) => (
      name === "downloads" ? "/Users/test/Downloads" : tempDir
    ));
    const service = createBuiltInBrowserService({
      onEvent: collector.onEvent,
    });
    try {
      const opened = await service.navigate({
        url: "https://auth.test/login",
        newTab: true,
        isolated: true,
        profile: "auth-check",
        laneId: "lane-1",
        chatSessionId: "chat-1",
      });
      const tabId = opened.targetTabId!;

      await expect(service.typeText({
        tabId, laneId: "lane-1", chatSessionId: "chat-1", text: "misdirected", waitAfterMs: 0,
      })).rejects.toThrow(/focus/);
      expect(fieldValue).toBe("");
      seenSalts.length = 0;
      editing = true;
      const typed = await service.typeText({
        tabId,
        laneId: "lane-1",
        chatSessionId: "chat-1",
        text: typedValue,
        waitAfterMs: 0,
      });

      expect(typed.effect).toEqual({ status: "observed", reason: "the input value changed" });
      // Baseline and post-action observe shared one ephemeral per-action salt.
      expect(seenSalts).toHaveLength(2);
      expect(seenSalts[0]).toBe(seenSalts[1]);
      // Neither the returned payload nor the persisted observation JSON leaks the typed value or digest.
      expect(JSON.stringify(typed)).not.toContain(typedValue);
      expect(JSON.stringify(typed)).not.toContain("valueDigest");
      expect(JSON.stringify(typed)).not.toContain("inputState");
      const jsonPath = typed.observation?.filePath?.replace(/\.png$/, ".json");
      expect(jsonPath).toBeTruthy();
      const persisted = fs.readFileSync(jsonPath!, "utf8");
      expect(persisted).not.toContain(typedValue);
      expect(persisted).not.toContain("valueDigest");
      expect(persisted).not.toContain("inputState");

      // `fill` on the redacted password input compares the pre-clear value against the post-fill value.
      const replacementValue = "example-password-two";
      const filled = await service.fill({
        tabId,
        laneId: "lane-1",
        chatSessionId: "chat-1",
        selector: "input#password",
        value: replacementValue,
        waitAfterMs: 0,
      });
      expect(filled.effect).toEqual({ status: "observed", reason: "the input value changed" });
      expect(JSON.stringify(filled)).not.toContain(replacementValue);

      // When typing is dropped (no value change), effect stays unconfirmed.
      acceptTyping = false;
      const dropped = await service.typeText({
        tabId,
        laneId: "lane-1",
        chatSessionId: "chat-1",
        text: "ignored-keystrokes",
        waitAfterMs: 0,
      });
      expect(dropped.effect).toEqual({ status: "unconfirmed", reason: "nothing on screen changed" });
      expect(seenSalts).toHaveLength(6);
      expect(seenSalts[4]).toBe(seenSalts[5]);
      expect(seenSalts[4]).not.toBe(seenSalts[0]);
    } finally {
      service.dispose();
      fakes.appIsReady.mockReturnValue(false);
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("supports backwards-compatible conditional remote browser frame polling with fresh metadata on unchanged replies", async () => {
    vi.useFakeTimers();
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    try {
      await service.createTab({ url: "https://app.test/home", activate: true });
      const tabId = service.getStatus().activeTabId!;
      const wc = fakes.webContentsInstances.at(-1)!;
      let jpegBody = "frame-v1";
      let loading = false;
      let back = false;
      let forward = false;
      wc.isLoading = () => loading;
      wc.canGoBack = () => back;
      wc.canGoForward = () => forward;
      wc.capturePage = async () => {
        const body = jpegBody;
        const image = {
          isEmpty: () => false,
          toDataURL: () => "data:image/png;base64,dGVzdA==",
          getSize: () => ({ width: 1000, height: 1500 }),
          resize: (): unknown => image,
          toJPEG: (): Buffer => Buffer.from(body),
        };
        return image;
      };

      // Warmup read (no frame captured yet): never reports `unchanged: true` even if a token was sent.
      const warmup = service.captureTabFrameForRuntime({
        tabId,
        maxWidth: 1000,
        ifNoneMatchCapturedAt: "2026-12-16T00:00:00.000Z",
      });
      expect(warmup).toMatchObject({
        tabId,
        frame: null,
        url: "https://app.test/home",
        navigation: { back: false, forward: false },
      });
      expect(warmup?.unchanged).toBeUndefined();

      // Advance one 4 fps tick (250 ms) so the first frame lands.
      await vi.advanceTimersByTimeAsync(260);
      const first = service.captureTabFrameForRuntime({ tabId, maxWidth: 1000 });
      expect(first?.frame?.dataUrl).toContain(Buffer.from("frame-v1").toString("base64"));
      expect(first?.unchanged).toBeUndefined();
      const firstToken = first!.frame!.capturedAt;

      // Mutate live tab metadata without repainting the pixels.
      wc.currentUrl = "https://app.test/settings";
      wc.currentTitle = "Settings";
      loading = true;
      back = true;
      forward = false;

      // Conditional read matching `firstToken` omits `frame`, sets `unchanged: true`,
      // and returns fresh metadata including `navigation`.
      const unchanged = service.captureTabFrameForRuntime({
        tabId,
        maxWidth: 1000,
        ifNoneMatchCapturedAt: firstToken,
      });
      expect(unchanged).toMatchObject({
        tabId,
        url: "https://app.test/settings",
        title: "Settings",
        isLoading: true,
        navigation: { back: true, forward: false },
        frame: null,
        unchanged: true,
        frameCapturedAt: firstToken,
      });

      // Legacy callers omitting `ifNoneMatchCapturedAt` still receive the full frame.
      const legacy = service.captureTabFrameForRuntime({ tabId, maxWidth: 1000 });
      expect(legacy?.frame?.capturedAt).toBe(firstToken);
      expect(legacy?.unchanged).toBeUndefined();

      // Once pixels change, the next conditional read with the old token receives the full new frame.
      jpegBody = "frame-v2";
      await vi.advanceTimersByTimeAsync(260);
      const updated = service.captureTabFrameForRuntime({
        tabId,
        maxWidth: 1000,
        ifNoneMatchCapturedAt: firstToken,
      });
      expect(updated?.unchanged).toBeUndefined();
      expect(updated?.frame?.dataUrl).toContain(Buffer.from("frame-v2").toString("base64"));
      expect(updated?.frame?.capturedAt).not.toBe(firstToken);
    } finally {
      service.dispose();
      vi.useRealTimers();
    }
  });

  it("upgrades and downgrades remote browser maxWidth and local/remote preview fps without lease lock-in", async () => {
    vi.useFakeTimers();
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    try {
      await service.createTab({ url: "https://wide.test/", activate: true });
      const tabId = service.getStatus().activeTabId!;
      const wc = fakes.webContentsInstances.at(-1)!;
      const resizeWidths: number[] = [];
      let captureTick = 0;
      wc.capturePage = async () => {
        captureTick += 1;
        const makeImage = (width: number) => ({
          isEmpty: () => false,
          toDataURL: () => "data:image/png;base64,dGVzdA==",
          getSize: () => ({ width, height: 1000 }),
          resize: (opts: { width: number }) => {
            resizeWidths.push(opts.width);
            return makeImage(opts.width);
          },
          toJPEG: (): Buffer => Buffer.from(`w${width}`),
        });
        return makeImage(2000);
      };

      // Phone starts watching at maxWidth=1000.
      service.captureTabFrameForRuntime({ tabId, maxWidth: 1000 });
      await vi.advanceTimersByTimeAsync(260);
      expect(resizeWidths.at(-1)).toBe(1000);
      const phoneFrame = service.captureTabFrameForRuntime({ tabId, maxWidth: 1000 });
      expect(phoneFrame?.frame?.width).toBe(1000);

      // Wider desktop viewer joins at maxWidth=1440 (clamped to preview max 1280) -> upgrades immediately even on static pixels.
      service.captureTabFrameForRuntime({ tabId, maxWidth: 1440 });
      await vi.advanceTimersByTimeAsync(260);
      expect(resizeWidths.at(-1)).toBe(1280);
      const desktopFrame = service.captureTabFrameForRuntime({ tabId, maxWidth: 1440 });
      expect(desktopFrame?.frame?.width).toBe(1280);

      // Desktop stops polling while phone keeps polling every 500 ms -> after the 6s lease window,
      // the remote stream steps back down to maxWidth=1000 without dropping the watch.
      for (let elapsed = 0; elapsed < 6_500; elapsed += 500) {
        await vi.advanceTimersByTimeAsync(500);
        service.captureTabFrameForRuntime({ tabId, maxWidth: 1000 });
      }
      await vi.advanceTimersByTimeAsync(260);
      expect(resizeWidths.at(-1)).toBe(1000);
      const downgradedFrame = service.captureTabFrameForRuntime({ tabId, maxWidth: 1000 });
      expect(downgradedFrame?.frame?.width).toBe(1000);

      // A high-FPS local preview card joins at 12 fps, then stops -> capture rate steps back down to 4 fps.
      const localStarted = service.startPreviewStream({ tabId, fps: 12, maxWidth: 640 });
      expect(localStarted.fps).toBe(12);
      const beforeLocal = captureTick;
      await vi.advanceTimersByTimeAsync(500);
      const capturesAt12Fps = captureTick - beforeLocal;
      expect(capturesAt12Fps).toBeGreaterThanOrEqual(5);

      const localStopped = service.stopPreviewStream({ tabId });
      expect(localStopped.fps).toBe(4);
      expect(localStopped.maxWidth).toBe(1000);
      const beforeRemoteOnly = captureTick;
      await vi.advanceTimersByTimeAsync(1_000);
      const capturesAt4Fps = captureTick - beforeRemoteOnly;
      expect(capturesAt4Fps).toBeLessThanOrEqual(5);

      // Once all viewers stop for > 6s, remote lease expires and captures stop completely.
      await vi.advanceTimersByTimeAsync(6_500);
      const afterLease = captureTick;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(captureTick).toBe(afterLease);
    } finally {
      service.dispose();
      vi.useRealTimers();
    }
  });

  it("refcounts Windows frame subscriptions across overlapping actions, mid-action tab switches, and failures, and skips off win32", async () => {
    const service = createBuiltInBrowserService({ onEvent: collector.onEvent });
    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    const setPlatform = (platform: NodeJS.Platform) => {
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
    };
    try {
      const win = fakeBrowserWindow();
      service.attachToWindow(win as unknown as Parameters<typeof service.attachToWindow>[0]);
      await service.createTab({ url: "https://framesub.test/", activate: true });
      const tabId = service.getStatus().activeTabId!;
      const wc = fakes.webContentsInstances.at(-1)!;
      await service.setBounds({ x: 0, y: 0, width: 1000, height: 700, visible: true });

      // Gate two overlapping Input.dispatchMouseEvent calls to prove refcounting and mid-action parking.
      const gates: Array<() => void> = [];
      let failNextMouse = false;
      wc.debugger.sendCommand = async (method: string) => {
        if (method === "Input.dispatchMouseEvent") {
          if (failNextMouse) {
            failNextMouse = false;
            throw new Error("simulated CDP input failure");
          }
          await new Promise<void>((resolve) => {
            gates.push(resolve);
          });
        }
        return {};
      };

      // 1) On win32: even starting on an attended tab, overlapping actions refcount the subscription,
      // keep it active if the panel hides mid-action, and end it only after both finish.
      setPlatform("win32");
      const first = service.hover({ tabId, x: 40, y: 40, observe: false });
      const second = service.hover({ tabId, x: 80, y: 80, observe: false });
      await vi.waitFor(() => {
        expect(gates.length).toBe(2);
      });
      expect(wc.beginFrameSubscriptionCalls).toEqual([true]);
      expect(wc.frameSubscriptionActive).toBe(true);

      // User hides the panel mid-action so the capture hold parks the tab off-screen.
      await service.setBounds({ x: 0, y: 0, width: 0, height: 0, visible: false });

      // Resolve first action: subscription must stay active until the second action also finishes.
      gates.shift()!();
      await first;
      expect(wc.endFrameSubscriptionCalls).toBe(0);
      expect(wc.frameSubscriptionActive).toBe(true);

      // Resolve second action: subscription ends cleanly.
      gates.shift()!();
      await second;
      expect(wc.endFrameSubscriptionCalls).toBe(1);
      expect(wc.frameSubscriptionActive).toBe(false);

      // 2) On win32: failure mid-action still cleans up the subscription with no leak.
      failNextMouse = true;
      await expect(service.hover({ tabId, x: 50, y: 50, observe: false })).rejects.toThrow("simulated CDP input failure");
      expect(wc.beginFrameSubscriptionCalls).toEqual([true, true]);
      expect(wc.endFrameSubscriptionCalls).toBe(2);
      expect(wc.frameSubscriptionActive).toBe(false);

      // 3) Off win32: frame subscription is never started.
      setPlatform("darwin");
      const macHover = service.hover({ tabId, x: 60, y: 60, observe: false });
      await vi.waitFor(() => {
        expect(gates.length).toBe(1);
      });
      gates.shift()!();
      await macHover;
      expect(wc.beginFrameSubscriptionCalls).toEqual([true, true]);
      expect(wc.endFrameSubscriptionCalls).toBe(2);
    } finally {
      if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
      service.dispose();
    }
  });
});
