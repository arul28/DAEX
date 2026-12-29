import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({
  views: [] as any[],
  windows: [] as any[],
  owner: null as any,
  accelerated: true,
  send: null as any,
  imported: [] as any[],
  storageCleared: 0,
}));

vi.mock("electron", async () => {
  const { EventEmitter: Emitter } = await import("node:events");
  class Contents extends Emitter {
    destroyed = false;
    loaded: string[] = [];
    page: Record<string, unknown> = { ended: false, drew: false, canvas: null };
    openHandler: (() => unknown) | null = null;
    debugger = { attach: vi.fn(), detach: vi.fn(), sendCommand: vi.fn(async () => {}) };
    isDestroyed = () => this.destroyed;
    isFocused = () => false;
    setFrameRate = vi.fn();
    stopPainting = vi.fn();
    startPainting = vi.fn();
    invalidate = vi.fn();
    sendInputEvent = vi.fn();
    setWindowOpenHandler = (handler: () => unknown) => { this.openHandler = handler; };
    loadURL = async (url: string) => { this.loaded.push(url); };
    executeJavaScript = async (script: string) => script.includes("ended:") ? this.page : "controlled";
    capturePage = async () => ({ isEmpty: () => false, toDataURL: () => "data:image/png;base64,AA==" });
    close = () => { this.destroyed = true; this.emit("destroyed"); };
  }
  class WebContentsView {
    webContents = new Contents();
    bounds: unknown = null;
    visible = false;
    constructor(readonly options: any) { electron.views.push(this); }
    setBackgroundColor() {}
    setBorderRadius() {}
    setBounds(bounds: unknown) { this.bounds = bounds; }
    setVisible(visible: boolean) { this.visible = visible; }
  }
  class BrowserWindow {
    static fromWebContents = () => electron.owner;
    webContents = new Contents();
    constructor(readonly options: any) { electron.windows.push(this); }
    isDestroyed = () => this.webContents.destroyed;
    destroy = () => this.webContents.close();
  }
  return {
    app: { isPackaged: true, isHardwareAccelerationEnabled: () => electron.accelerated },
    session: { fromPartition: () => ({
      setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, on() {},
      clearStorageData: async () => { electron.storageCleared += 1; },
    }) },
    sharedTexture: {
      importSharedTexture: (args: any) => {
        const texture = { release: vi.fn(() => args.allReferencesReleased()) };
        electron.imported.push(texture);
        return texture;
      },
      sendSharedTexture: (...args: any[]) => electron.send(...args),
    },
    BrowserWindow,
    WebContentsView,
  };
});

import { canvasCrop, createCloudPhoneViewHost } from "./cloudPhoneViewHost";

const URL_WITH_TOKEN = "https://nomac.app/simulator-use/view/SECRET1?token=SECRET2#visitor=SECRET3";
const CANVAS = { x: 100, y: 250, width: 400, height: 500, viewportWidth: 800, viewportHeight: 1_000 };

function makeSender() {
  return Object.assign(new EventEmitter(), {
    isDestroyed: () => false, send: vi.fn(), focus: vi.fn(), mainFrame: {},
  });
}

function setup() {
  const logged: unknown[] = [];
  const log = (...args: unknown[]) => { logged.push(args); };
  const host = createCloudPhoneViewHost({ logger: { info: log, warn: log, error: log, debug: log } as never });
  const sender = makeSender();
  const open = (surface: "native" | "texture") =>
    host.open({ url: URL_WITH_TOKEN, surface, deviceFamily: "iphone", sender: sender as never }).viewId;
  const states = () => sender.send.mock.calls.filter(([channel]) => String(channel).endsWith("state")).map(([, event]) => event.state);
  return { host, sender, open, states, logged };
}

function paint(window: any) {
  const texture = { textureInfo: {}, release: vi.fn() };
  window.webContents.emit("paint", { texture });
  return texture;
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(electron, { views: [], windows: [], imported: [], accelerated: true, storageCleared: 0 });
  electron.send = vi.fn(async () => {});
  electron.owner = {
    isDestroyed: () => false,
    getContentSize: () => [1_000, 700],
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
  };
});
afterEach(() => { vi.useRealTimers(); });

describe("a phone's page over the flat screen", () => {
  it("stays past the window's corner until the phone is drawn, then sits exactly where it is told", async () => {
    const { host, open, states } = setup();
    const viewId = open("native")!;
    const view = electron.views[0];
    const at = { x: 700, y: 100, width: 402, height: 874, visible: true };
    host.setBounds({ viewId, bounds: at });
    expect(view.bounds).toMatchObject({ x: 998, y: 698 });
    view.webContents.page = { ended: false, drew: true, canvas: CANVAS };
    view.webContents.emit("dom-ready");
    await vi.advanceTimersByTimeAsync(300);
    expect(states()).toEqual(["loading", "live"]);
    // Cut to the window, never past it.
    expect(view.bounds).toEqual({ x: 700, y: 100, width: 300, height: 600 });
    host.setBounds({ viewId, bounds: { ...at, visible: false } });
    expect(view.bounds).toMatchObject({ x: 998, y: 698 });
    host.setHidden({ viewId, hidden: true });
    expect(view.visible).toBe(false);
  });

  it("isolates the page: sandboxed, no new windows, no way off the phone's pages", () => {
    const { open } = setup();
    open("native");
    const { options, webContents } = electron.views[0];
    expect(options.webPreferences).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true });
    expect(webContents.openHandler()).toEqual({ action: "deny" });
    for (const [next, refused] of [["https://evil.example/", true], ["https://nomac.app/simulator-use/view/2", false]] as const) {
      const event = { preventDefault: vi.fn() };
      webContents.emit("will-navigate", event, next);
      webContents.emit("will-redirect", event, next);
      expect(event.preventDefault).toHaveBeenCalledTimes(refused ? 2 : 0);
    }
  });

  it("goes with its owner: closed, reloaded or crashed, no page or listener is left", () => {
    for (const leave of [
      (sender: EventEmitter) => sender.emit("destroyed"),
      (sender: EventEmitter) => sender.emit("render-process-gone"),
      (sender: EventEmitter) => sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false }),
    ]) {
      const { host, sender, open } = setup();
      const viewId = open("native")!;
      const view = electron.views.at(-1);
      sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
      expect(host.owns(sender as never, viewId)).toBe(true);
      leave(sender);
      expect(view.webContents.isDestroyed()).toBe(true);
      expect(host.owns(sender as never, viewId)).toBe(false);
      expect(sender.eventNames()).toEqual([]);
    }
    expect(electron.storageCleared).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a phone's page as GPU frames", () => {
  const drawn = async (open: (surface: "texture") => string | null) => {
    const viewId = open("texture")!;
    const window = electron.windows[0];
    window.webContents.page = { ended: false, drew: true, canvas: CANVAS };
    window.webContents.emit("dom-ready");
    await vi.advanceTimersByTimeAsync(10);
    return { viewId, window };
  };

  it("sends a texture with the phone's place in it, and gives every texture back", async () => {
    const { open, states } = setup();
    const { viewId, window } = await drawn(open);
    const texture = paint(window);
    await vi.advanceTimersByTimeAsync(0);
    expect(electron.send).toHaveBeenCalledWith(expect.anything(), { viewId, crop: { x: 0.125, y: 0.25, width: 0.5, height: 0.5 } });
    expect(texture.release).toHaveBeenCalledTimes(1);
    expect(states()).toEqual(["loading", "live"]);
  });

  it("skips frames the pane has no room for instead of queueing them", async () => {
    const { open } = setup();
    const { window } = await drawn(open);
    electron.send = vi.fn(() => new Promise(() => {}));
    const textures = Array.from({ length: 5 }, () => paint(window));
    expect(electron.send).toHaveBeenCalledTimes(2);
    expect(textures.map((texture) => texture.release.mock.calls.length)).toEqual([0, 0, 1, 1, 1]);
  });

  it("says when there are no GPU frames, and never paints another way", async () => {
    const { host, open, states } = setup();
    electron.accelerated = false;
    expect(open("texture")).toBeNull();
    expect(electron.windows).toHaveLength(0);
    electron.accelerated = true;
    const { window } = await drawn(open);
    for (let index = 0; index < 5; index += 1) window.webContents.emit("paint", { texture: undefined });
    expect(states()).toEqual(["loading", "no_gpu_frames"]);
    host.closeAll();
    expect(window.isDestroyed()).toBe(true);
  });

  it("maps a device point through the canvas's place, by the page's debugger", async () => {
    const { host, open } = setup();
    const { viewId, window } = await drawn(open);
    host.input({ viewId, phase: "begin", x: 201, y: 437 });
    expect(window.webContents.debugger.sendCommand).toHaveBeenCalledWith("Input.dispatchMouseEvent", expect.objectContaining({
      type: "mousePressed", x: 300, y: 500,
    }));
  });

  it("turns wheel scrolling on NoMac's page into a coalesced pointer drag without premature release or edge phantom taps", async () => {
    const { host, open } = setup();
    const { viewId, window } = await drawn(open);
    window.webContents.debugger.sendCommand.mockClear();
    host.scroll({ viewId, x: 201, y: 437, deltaX: 0, deltaY: 0 });
    expect(window.webContents.debugger.sendCommand).not.toHaveBeenCalled();
    host.scroll({ viewId, x: 201, y: 437, deltaX: 0, deltaY: 40 });
    await vi.advanceTimersByTimeAsync(50);
    host.scroll({ viewId, x: 201, y: 437, deltaX: 0, deltaY: 30 });
    await vi.advanceTimersByTimeAsync(50);
    // Still inside the second event's 80ms window (100ms after the first): must not have released early.
    const midEvents = window.webContents.debugger.sendCommand.mock.calls.map(
      (call: unknown[]) => call[1] as { type?: string; x?: number; y?: number },
    );
    expect(midEvents.map((e: { type?: string }) => e.type)).toEqual(["mousePressed", "mouseMoved", "mouseMoved"]);
    await vi.advanceTimersByTimeAsync(50);
    const events = window.webContents.debugger.sendCommand.mock.calls.map(
      (call: unknown[]) => call[1] as { type?: string; x?: number; y?: number },
    );
    expect(events.map((e: { type?: string }) => e.type)).toEqual(["mousePressed", "mouseMoved", "mouseMoved", "mouseReleased"]);
    expect(events[0]).toMatchObject({ x: 300, y: 500 });
    expect(events[1]).toMatchObject({ x: 300, y: 460 });
    expect(events[2]).toMatchObject({ x: 300, y: 430 });
    expect(events[3]).toMatchObject({ x: 300, y: 430 });
    // Reaching an edge releases cleanly without starting a stationary press that becomes a tap.
    window.webContents.debugger.sendCommand.mockClear();
    host.scroll({ viewId, x: 201, y: 437, deltaX: 0, deltaY: 900 });
    await vi.advanceTimersByTimeAsync(120);
    const edgeEvents = window.webContents.debugger.sendCommand.mock.calls.map(
      (call: unknown[]) => call[1] as { type?: string },
    );
    expect(edgeEvents.map((e: { type?: string }) => e.type)).toEqual(["mousePressed", "mouseMoved", "mouseReleased"]);
  });

  it("crops to what was painted, and to nothing when the canvas is off the page", () => {
    expect(canvasCrop({ ...CANVAS, y: 600 })).toEqual({ x: 0.125, y: 0.6, width: 0.5, height: 0.4 });
    expect(canvasCrop({ ...CANVAS, y: 1_200 })).toBeNull();
  });
});

describe("a phone link is a credential", () => {
  it("is in no log and no message, whatever goes wrong", async () => {
    const { host, sender, open, logged } = setup();
    const texture = open("texture")!;
    electron.windows[0].webContents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", URL_WITH_TOKEN, true);
    open("native");
    electron.views[0].webContents.emit("render-process-gone", {}, { reason: "crashed" });
    host.close({ viewId: texture });
    expect(() => host.open({ url: `${URL_WITH_TOKEN}`.replace("nomac.app", "evil.example"), surface: "native", deviceFamily: "iphone", sender: sender as never }))
      .toThrow(/^(?!.*SECRET)/);
    const said = JSON.stringify([logged, sender.send.mock.calls]);
    expect(said).toContain("cloud.phone_view_failed");
    expect(said).not.toContain("SECRET");
  });
});
