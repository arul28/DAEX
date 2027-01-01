import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Logger } from "../logging/logger";
import { CdpClient } from "../shared/cdpClient";
import { createUserBrowserAttachService } from "./userBrowserAttachService";

/**
 * The browser's end of the DevTools socket: one page target the user is
 * looking at. `CdpClient.connect` is the WebSocket to the user's browser, the
 * only boundary faked here; discovery reads a real DevToolsActivePort file.
 */
function fakeBrowserConnection(tab: { targetId: string; title: string; url: string }) {
  let closed = false;
  const send = async (method: string): Promise<unknown> => {
    if (closed) throw new Error("CDP connection closed.");
    if (method === "Target.getTargets") return { targetInfos: [{ type: "page", ...tab }] };
    if (method === "Target.attachToTarget") return { sessionId: `session-${tab.targetId}` };
    if (method === "Page.captureScreenshot") return { data: "iVBORw0KGgo=" };
    if (method === "Runtime.evaluate") return { result: { value: { visible: true, focused: true } } };
    return {};
  };
  const channel = { send, on: () => () => {} };
  const client = {
    ...channel,
    session: () => channel,
    onClose: () => () => {},
    isClosed: () => closed,
    close: async () => { closed = true; },
  };
  return { client: client as unknown as CdpClient, isClosed: () => closed };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const tempDirs: string[] = [];

function chromeProfileWithDebugging(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-user-browser-"));
  tempDirs.push(dir);
  fs.writeFileSync(path.join(dir, "DevToolsActivePort"), "9222\n/devtools/browser/abc-123\n");
  return dir;
}

function createService(projectRoot = os.tmpdir()) {
  return createUserBrowserAttachService({
    projectRoot,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger,
    machineName: () => "Test Mac",
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("userBrowserAttachService attach lifecycle", () => {
  it.each(["session", "cache"])("does not prune another project's observations through a linked %s", async (link) => {
    const userDataDir = chromeProfileWithDebugging();
    const projectRoot = path.join(userDataDir, "project");
    fs.mkdirSync(projectRoot);
    const browser = fakeBrowserConnection({ targetId: "t-1", title: "Docs", url: "https://docs.test/" });
    vi.spyOn(CdpClient, "connect").mockResolvedValue(browser.client);
    const service = createService(projectRoot);
    const observe = () => service.dispatch("observe", { chatSessionId: "chat-1", includeDom: false, keepCount: 1 });
    try {
      await service.attach({ chatSessionId: "chat-1", userDataDir });
      const first = await observe() as { filePath: string };
      const dir = path.dirname(first.filePath);
      const redirected = link === "session" ? dir : path.dirname(dir);
      const outside = path.join(userDataDir, "outside");
      fs.renameSync(redirected, outside);
      fs.symlinkSync(outside, redirected, "junction");
      await observe();
      expect(fs.existsSync(first.filePath)).toBe(true);
    } finally {
      service.dispose();
    }
  });

  it.each([
    ["a detach", async (service: ReturnType<typeof createService>) => {
      expect((await service.detach({ chatSessionId: "chat-1" })).detached).toBe(true);
    }],
    ["disposing the service", async (service: ReturnType<typeof createService>) => {
      service.dispose();
    }],
  ])("%s while the attach waits on the browser's prompt leaves the chat on ADE's browser", async (_label, cancel) => {
    const userDataDir = chromeProfileWithDebugging();
    const connected = deferred<CdpClient>();
    const connect = vi.spyOn(CdpClient, "connect").mockReturnValue(connected.promise);
    const service = createService();

    const attaching = service.attach({ chatSessionId: "chat-1", userDataDir });
    await vi.waitFor(() => expect(connect).toHaveBeenCalledWith("ws://127.0.0.1:9222/devtools/browser/abc-123", expect.anything()));

    await cancel(service);
    // Cancelling ends the handshake, which is what takes Chrome's prompt down.
    const connectOptions = connect.mock.calls[0]?.[1] as { signal?: AbortSignal } | undefined;
    expect(connectOptions?.signal?.aborted).toBe(true);

    // The user clicks Allow only after the chat gave up.
    const browser = fakeBrowserConnection({ targetId: "t-1", title: "Inbox", url: "https://mail.test/" });
    connected.resolve(browser.client);
    await expect(attaching).rejects.toThrow(/cancelled/i);

    expect(service.routes("chat-1", "navigate")).toBe(false);
    expect((await service.status({ chatSessionId: "chat-1" })).attached).toBe(false);
    expect(browser.isClosed()).toBe(true);
  });

  it("a newer attach supersedes an older one that is still waiting", async () => {
    const userDataDir = chromeProfileWithDebugging();
    const first = deferred<CdpClient>();
    const second = deferred<CdpClient>();
    vi.spyOn(CdpClient, "connect").mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const service = createService();

    const older = service.attach({ chatSessionId: "chat-1", userDataDir });
    await vi.waitFor(() => expect(CdpClient.connect).toHaveBeenCalledTimes(1));
    const newer = service.attach({ chatSessionId: "chat-1", userDataDir });
    await vi.waitFor(() => expect(CdpClient.connect).toHaveBeenCalledTimes(2));
    const signals = vi.mocked(CdpClient.connect).mock.calls.map((call) => (call[1] as { signal?: AbortSignal }).signal);
    expect(signals.map((signal) => signal?.aborted)).toEqual([true, false]);

    const newerBrowser = fakeBrowserConnection({ targetId: "t-new", title: "Docs", url: "https://docs.test/" });
    second.resolve(newerBrowser.client);
    await expect(newer).resolves.toMatchObject({ attached: true, tab: { targetId: "t-new" } });

    const olderBrowser = fakeBrowserConnection({ targetId: "t-old", title: "Inbox", url: "https://mail.test/" });
    first.resolve(olderBrowser.client);
    await expect(older).rejects.toThrow(/cancelled/i);

    // The newer attachment survives the older one's late answer.
    expect(olderBrowser.isClosed()).toBe(true);
    expect(newerBrowser.isClosed()).toBe(false);
    expect(service.routes("chat-1", "navigate")).toBe(true);
    expect((await service.status({ chatSessionId: "chat-1" })).tab?.targetId).toBe("t-new");
    service.dispose();
  });
});

describe("userBrowserAttachService scroll", () => {
  it("turns the wheel at the middle of the view with no point, and refuses half a point", async () => {
    const browser = fakeBrowserConnection({ targetId: "t-1", title: "Docs", url: "https://docs.test/" });
    const page = browser.client.session("session-t-1");
    const answer = page.send.bind(page);
    const wheels: unknown[] = [];
    vi.spyOn(page, "send").mockImplementation((async (method: string, params?: { type?: string; x?: number; y?: number; deltaY?: number }) => {
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 801, clientHeight: 600 } };
      if (method === "Input.dispatchMouseEvent" && params?.type === "mouseWheel") wheels.push([params.x, params.y, params.deltaY]);
      return await answer(method);
    }) as typeof page.send);
    vi.spyOn(CdpClient, "connect").mockResolvedValue(browser.client);
    const service = createService();
    await service.attach({ chatSessionId: "chat-1", userDataDir: chromeProfileWithDebugging() });
    const scroll = (point: { x?: number; y?: number }) => service.dispatch("scroll", { chatSessionId: "chat-1", deltaY: 90, ...point });

    for (const half of [{ x: 120 }, { y: 120 }]) await expect(scroll(half)).rejects.toThrow(/both x and y/);
    expect(wheels).toEqual([]);
    await scroll({});
    await scroll({ x: 120, y: 40 });
    expect(wheels).toEqual([[401, 300, 90], [120, 40, 90]]);
    service.dispose();
  });
});

describe("userBrowserAttachService lane screen takeover", () => {
  it("holds page-changing commands while a person drives the lane screen, even for an attach by directory", async () => {
    const userDataDir = chromeProfileWithDebugging();
    vi.spyOn(CdpClient, "connect").mockResolvedValue(
      fakeBrowserConnection({ targetId: "t-1", title: "Shop", url: "https://shop.test/" }).client,
    );
    let holder: string | null = null;
    const service = createUserBrowserAttachService({
      projectRoot: os.tmpdir(),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger,
      machineName: () => "Test Linux",
      laneScreenHeldBy: (laneId) => (laneId === "lane-a" ? holder : null),
      laneScreenOfProfile: (dir) => (path.resolve(dir) === path.resolve(userDataDir) ? "lane-a" : null),
    });
    // No laneScreenLaneId: the caller names only the lane screen's profile.
    await service.attach({ chatSessionId: "chat-1", userDataDir });

    holder = "Arul is driving this lane's screen right now.";
    for (const method of ["click", "navigate", "typeText"]) {
      await expect(service.dispatch(method, { chatSessionId: "chat-1", x: 1, y: 1, url: "https://x.test/", text: "a" }))
        .rejects.toThrow(holder);
    }
    expect(service.routes("chat-1", "click")).toBe(true);

    holder = null;
    const afterRelease = await service.dispatch("click", { chatSessionId: "chat-1", x: 1, y: 1 }).then(
      () => "ran",
      (error: Error) => error.message,
    );
    expect(afterRelease).not.toMatch(/driving this lane's screen/);
    service.dispose();
  });

  it("handles owned headless redirects, disconnects, sibling .ade links, and Desktop-only errors", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ade-owned-headless-"));
    tempDirs.push(base);
    const projectRoot = path.join(base, "project");
    fs.mkdirSync(path.join(projectRoot, ".daex"), { recursive: true });
    fs.symlinkSync(".daex", path.join(projectRoot, ".ade"), "junction");

    let closed = false;
    const listeners = new Map<string, Set<(params: unknown) => void>>();
    const closeListeners = new Set<() => void>();
    const emit = (method: string, params: unknown) => {
      for (const fn of listeners.get(method) ?? []) fn(params);
    };
    let navigateMode: "redirect" | "disconnect" = "redirect";
    const send = async (method: string): Promise<unknown> => {
      if (closed) throw new Error("CDP connection closed.");
      if (method === "Target.getTargets") return { targetInfos: [{ type: "page", targetId: "t-owned", title: "App", url: "https://app.test/" }] };
      if (method === "Target.attachToTarget") return { sessionId: "session-t-owned" };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame-1", loaderId: "L0" } } };
      if (method === "Page.navigate") {
        if (navigateMode === "redirect") {
          queueMicrotask(() => {
            emit("Page.frameNavigated", { frame: { id: "frame-1", loaderId: "L2" } });
            emit("Page.lifecycleEvent", { frameId: "frame-1", name: "DOMContentLoaded", loaderId: "L2" });
          });
        } else {
          queueMicrotask(() => {
            closed = true;
            for (const fn of [...closeListeners]) fn();
          });
        }
        return { frameId: "frame-1", loaderId: "L1" };
      }
      if (method === "Page.captureScreenshot") return { data: "iVBORw0KGgo=" };
      if (method === "Runtime.evaluate") return { result: { value: { visible: true, focused: true } } };
      return {};
    };
    const channel = {
      send,
      on: (method: string, fn: (params: unknown) => void) => {
        const set = listeners.get(method) ?? new Set();
        set.add(fn);
        listeners.set(method, set);
        return () => set.delete(fn);
      },
    };
    const client = {
      ...channel,
      session: () => channel,
      onClose: (fn: () => void) => { closeListeners.add(fn); return () => closeListeners.delete(fn); },
      isClosed: () => closed,
      close: async () => { closed = true; },
    } as unknown as CdpClient;

    const service = createService(projectRoot);
    const onLost = vi.fn();
    try {
      await service.attachOwned(client, "chat-owned", "lane-1", onLost);
      // Sibling .ade -> .daex link is allowed; unsupported commands name DAEX Desktop (not detach/screen).
      const obs = await service.dispatch("observe", { chatSessionId: "chat-owned", includeDom: false }) as { filePath: string };
      expect(fs.existsSync(obs.filePath)).toBe(true);
      for (const method of ["setEmulation", "startHandoff", "signin"]) {
        await expect(service.dispatch(method, { chatSessionId: "chat-owned" })).rejects.toThrow(/DAEX Desktop/);
      }
      // Client-side redirect (L1 -> L2) resolves cleanly without waiting out the 15s navigation timeout.
      await expect(service.dispatch("navigate", { chatSessionId: "chat-owned", url: "https://app.test/next" }))
        .resolves.toMatchObject({ targetTabId: "t-owned" });
      // Mid-navigation disconnect fails fast instead of hanging 15s.
      navigateMode = "disconnect";
      await expect(service.dispatch("navigate", { chatSessionId: "chat-owned", url: "https://app.test/drop" }))
        .rejects.toThrow(/disconnected|closed/i);
      expect(onLost).toHaveBeenCalledTimes(1);
    } finally {
      service.dispose();
    }
  });
});
