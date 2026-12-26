import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../../../shared/ipc";
import type { LocalRuntimeStatus, QuitPromptRequest, UpdateInstallImpact, UpdateInterruptedChat } from "../../../shared/types";

/**
 * Quitting ADE and stopping its background service, through the real IPC
 * handlers. Electron is faked at its boundary: the window, its webContents,
 * the native message box, and `ipcMain`.
 */
const electron = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  listeners: new Map<string, (event: unknown, ...args: unknown[]) => void>(),
  showMessageBox: vi.fn(),
  windows: [] as unknown[],
}));

vi.mock("electron", () => ({
  app: { isPackaged: false },
  BrowserWindow: {
    fromWebContents: (wc: { window?: unknown }) => wc.window ?? null,
    getFocusedWindow: () => electron.windows[0] ?? null,
    getAllWindows: () => electron.windows,
  },
  dialog: { showMessageBox: electron.showMessageBox },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => electron.handlers.set(channel, fn),
    on: (channel: string, fn: (event: unknown, ...args: unknown[]) => void) => electron.listeners.set(channel, fn),
  },
}));

const { createQuitPrompt } = await import("./quitPrompt");
const { registerBackgroundServiceControls } = await import("./backgroundServiceControls");
const { createDesktopRecordings } = await import("./desktopRecordings");

const RENDERER_URL = "http://localhost:5199/work";
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

function fakeWindow() {
  const contents = Object.assign(new EventEmitter(), {
    id: 7,
    send: vi.fn(),
    isLoading: () => false,
    isCrashed: () => false,
    isDestroyed: () => false,
    getURL: () => RENDERER_URL,
    window: undefined as unknown,
  });
  const win = Object.assign(new EventEmitter(), {
    webContents: contents,
    isDestroyed: () => false,
    isMinimized: () => false,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
  });
  contents.window = win;
  electron.windows = [win];
  const event = { sender: contents, senderFrame: { url: RENDERER_URL } };
  return { win, contents, event };
}

const status = (mode: LocalRuntimeStatus["runtimeMode"]): LocalRuntimeStatus =>
  ({ runtimeMode: mode, appFallback: mode === "app_fallback" ? { reason: "service_not_running", since: "t" } : null }) as LocalRuntimeStatus;

const chat = (sessionId: string): UpdateInterruptedChat => ({ sessionId, title: sessionId, projectName: "ADE" });

/** Lets the prompt's awaited probes settle; no wall-clock wait. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

let dir = "";
let statePath = "";

beforeEach(() => {
  vi.stubEnv("VITE_DEV_SERVER_URL", "http://localhost:5199");
  electron.handlers.clear();
  electron.listeners.clear();
  electron.showMessageBox.mockReset();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-quit-prompt-"));
  statePath = path.join(dir, "ade-state.json");
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("quit prompt", () => {
  function setup(overrides: Partial<Parameters<typeof createQuitPrompt>[0]> = {}) {
    let mode: LocalRuntimeStatus["runtimeMode"] = "primary";
    const restartService = vi.fn(async () => { mode = "primary"; });
    const armResume = vi.fn(async (chats: readonly UpdateInterruptedChat[]) => [...chats]);
    const deps = {
      logger,
      globalStatePath: statePath,
      getRuntimeStatus: () => status(mode),
      collectImpact: async (): Promise<UpdateInstallImpact> => ({
        checked: true, chats: [chat("a")], cliSessions: 0, terminals: 0, connectedPhones: [],
      }),
      collectLiveChats: vi.fn(async (): Promise<UpdateInterruptedChat[] | null> => []),
      restartService,
      armResume,
      ...overrides,
    };
    const prompt = createQuitPrompt(deps);
    return { prompt, restartService, armResume, setMode: (next: LocalRuntimeStatus["runtimeMode"]) => { mode = next; } };
  }

  async function ask(prompt: ReturnType<typeof createQuitPrompt>, relaunch = false) {
    const { win, contents, event } = fakeWindow();
    const confirming = prompt.confirm(win as never, relaunch);
    await settle();
    const request = contents.send.mock.calls.find(([channel]) => channel === IPC.appQuitPrompt)?.[1] as QuitPromptRequest;
    expect(request, "the window was asked").toBeDefined();
    electron.listeners.get(IPC.appQuitPromptShown)?.(event, request.requestId);
    const answer = (choice: string, dontAskAgain = false) =>
      electron.handlers.get(IPC.appAnswerQuitPrompt)?.(event, { requestId: request.requestId, choice, dontAskAgain });
    return { confirming, request, answer, contents, event };
  }

  it("asks in the window, honours the answer, and only that window may answer", async () => {
    const { prompt } = setup();
    const { confirming, request, answer, event } = await ask(prompt);
    expect(request).toMatchObject({ relaunch: false, runningAgents: 1, appOwnedService: null });
    const stranger = { ...event, senderFrame: { url: "https://example.com/" } };
    expect(await electron.handlers.get(IPC.appAnswerQuitPrompt)?.(stranger, { requestId: request.requestId, choice: "quit" })).toBeNull();
    await answer("keep");
    expect(await confirming).toBe(false);
    expect(electron.showMessageBox).not.toHaveBeenCalled();
  });

  it.each([
    { name: "counts the chats when ADE could check", impact: { checked: true, chats: [chat("a"), chat("b")] }, runningAgents: 2 },
    { name: "is unknown, not zero, when the probe did not answer", impact: { checked: false, chats: [] }, runningAgents: null },
    {
      name: "is unknown when an older brain only knows something unnamed is running",
      impact: { checked: true, chats: [], busyWithoutDetail: true },
      runningAgents: null,
    },
  ])("the running-agent count $name", async ({ impact, runningAgents }) => {
    const { prompt, setMode } = setup({
      collectImpact: async () => ({ cliSessions: 0, terminals: 0, connectedPhones: [], ...impact }),
    });
    setMode("app_fallback");
    const { confirming, request, answer } = await ask(prompt);
    expect(request.runningAgents).toBe(runningAgents);
    expect(request.appOwnedService).toEqual({ repair: "restart" });
    await answer("keep");
    expect(await confirming).toBe(false);
  });

  it("falls back to the native box when the window reloads mid-question, and Don't ask again then skips it", async () => {
    const { prompt } = setup();
    electron.showMessageBox.mockResolvedValue({ response: 1, checkboxChecked: true });
    const { confirming, contents, request } = await ask(prompt);
    contents.emit("did-start-loading");
    expect(await confirming).toBe(true);
    expect(contents.send).toHaveBeenCalledWith(IPC.appQuitPromptDismiss, request.requestId);
    const options = electron.showMessageBox.mock.calls[0]?.at(-1) as Electron.MessageBoxOptions;
    expect(options.buttons).toEqual(["Keep DAEX open", "Quit DAEX"]);
    expect(options).toMatchObject({ defaultId: 1, cancelId: 0, checkboxChecked: false });
    expect(JSON.parse(fs.readFileSync(statePath, "utf8"))).toMatchObject({ askBeforeQuit: false });

    const { win, contents: next } = fakeWindow();
    expect(await prompt.confirm(win as never, false)).toBe(true);
    expect(next.send).not.toHaveBeenCalled();
  });

  it("always asks when quitting would stop agents, even after Don't ask again", async () => {
    fs.writeFileSync(statePath, JSON.stringify({ askBeforeQuit: false, lastProjectRoot: "/keep/me" }));
    const { prompt, setMode } = setup();
    setMode("app_fallback");
    const { confirming, request, answer } = await ask(prompt);
    expect(request.appOwnedService).toEqual({ repair: "restart" });
    await answer("quit", true);
    expect(await confirming).toBe(true);
    // The owned prompt offers no Don't ask again, and the rest of the file survives.
    expect(JSON.parse(fs.readFileSync(statePath, "utf8"))).toEqual({ askBeforeQuit: false, lastProjectRoot: "/keep/me" });
  });

  it.each([
    {
      name: "a confirmed handover resumes only the chats that stopped",
      live: [[chat("a"), chat("b")], [chat("b")]],
      restart: "ok",
      expected: { repaired: true, resumedChats: 1 },
      armed: [chat("a")],
    },
    {
      name: "an unknown read after the restart resumes nothing",
      live: [[chat("a")], null],
      restart: "ok",
      expected: { repaired: true, resumedChats: 0 },
      armed: null,
    },
    {
      name: "a failed restart resumes nothing",
      live: [[chat("a")], []],
      restart: "throws",
      expected: { repaired: false, resumedChats: 0 },
      armed: null,
    },
    {
      name: "a restart that leaves the desktop on its own brain resumes nothing",
      live: [[chat("a")], []],
      restart: "stays_fallback",
      expected: { repaired: false, resumedChats: 0 },
      armed: null,
    },
  ])("Repair service: $name", async ({ live, restart, expected, armed }) => {
    const collectLiveChats = vi.fn(async (): Promise<UpdateInterruptedChat[] | null> => null);
    for (const read of live) collectLiveChats.mockResolvedValueOnce(read);
    const { prompt, restartService, armResume, setMode } = setup({ collectLiveChats });
    setMode("app_fallback");
    restartService.mockImplementation(async () => {
      if (restart === "throws") throw new Error("service did not come back");
      if (restart === "ok") setMode("primary");
    });
    const { confirming, answer } = await ask(prompt);
    const repairing = answer("repair");
    expect(prompt.isRepairing()).toBe(true);
    expect(await repairing).toEqual(expected);
    expect(await confirming).toBe(false);
    expect(prompt.isRepairing()).toBe(false);
    if (armed) expect(armResume).toHaveBeenCalledWith(armed);
    else expect(armResume).not.toHaveBeenCalled();
  });

  it("prompts about unsaved Monaco editors even when askBeforeQuit is disabled and nothing else is running", async () => {
    const { prompt } = setup({
      getUnsavedEditorCount: () => 2,
      collectImpact: async () => ({
        checked: true,
        chats: [],
        cliSessions: 0,
        terminals: 0,
        unsavedEditors: 2,
        connectedPhones: [],
      }),
    });
    prompt.setAskBeforeQuit(false);

    const { confirming, request, answer } = await ask(prompt);
    expect(request.unsavedEditors).toBe(2);
    await answer("keep", false);
    expect(await confirming).toBe(false);
  });
});

describe("recordings that end with the desktop", () => {
  const idleImpact = async (): Promise<UpdateInstallImpact> => ({
    checked: true, chats: [], cliSessions: 0, terminals: 0, connectedPhones: [],
  });

  function setup() {
    let browserRecording = false;
    const recordings = createDesktopRecordings({
      hasBrowserRecording: () => browserRecording,
      hasInProcessRecording: () => false,
    });
    const prompt = createQuitPrompt({
      logger,
      globalStatePath: statePath,
      getRuntimeStatus: () => status("primary"),
      collectImpact: idleImpact,
      collectLiveChats: async () => [],
      restartService: async () => {},
      armResume: async () => [],
      getActiveRecording: recordings.state,
    });
    const { win, contents, event } = fakeWindow();
    const requests = () => contents.send.mock.calls
      .filter(([channel]) => channel === IPC.appQuitPrompt)
      .map(([, request]) => request as QuitPromptRequest);
    const answer = async (choice: string, dontAskAgain = false) => {
      const { requestId } = requests().at(-1)!;
      electron.listeners.get(IPC.appQuitPromptShown)?.(event, requestId);
      await electron.handlers.get(IPC.appAnswerQuitPrompt)?.(event, { requestId, choice, dontAskAgain });
      await settle();
    };
    return {
      recordings, prompt, requests, answer,
      confirm: () => prompt.confirm(win as never, false),
      setBrowserRecording: (on: boolean) => { browserRecording = on; },
    };
  }

  it("asks through Don't ask again until an App Control recording is stopped and its video made", async () => {
    const { recordings, prompt, requests, answer, confirm } = setup();
    prompt.setAskBeforeQuit(false);
    const recorder = recordings.trackRecorder({
      start: vi.fn<[unknown], Promise<{ filePath: string }>>().mockResolvedValueOnce({ filePath: "a" }).mockRejectedValueOnce(new Error("already running")),
      pushFrame: () => {},
      stop: async (_key: string) => ({ filePath: "a" }) as never,
    });
    const start = { key: "lane", filePath: "a", fps: 10, keepIdle: true };
    await recorder.start(start);
    await expect(recorder.start(start)).rejects.toThrow("already running");

    const running = confirm();
    await settle();
    expect(requests().at(-1)).toMatchObject({ recording: "recording" });
    await answer("keep");
    expect(await running).toBe(false);

    await recorder.stop("lane");
    let finishVideo: () => void = () => {};
    const engine = recordings.trackDemoEngine({
      id: "chromium",
      canRead: () => true,
      analyze: async () => ({}) as never,
      render: (_request) => new Promise((resolve) => { finishVideo = () => resolve({} as never); }),
    });
    const rendering = engine.render({} as never);
    const saving = confirm();
    await settle();
    expect(requests().at(-1)).toMatchObject({ recording: "saving" });
    await answer("keep");
    expect(await saving).toBe(false);

    finishVideo();
    await rendering;
    expect(await confirm()).toBe(true);
    expect(requests()).toHaveLength(2);
  });

  it("asks again when a recording starts while the quit question is open", async () => {
    const { requests, answer, confirm, setBrowserRecording, recordings } = setup();
    const finish = recordings.trackDemoEngine({
      id: "chromium", canRead: () => true, analyze: async () => ({}) as never, render: (_request) => new Promise(() => {}),
    });
    void finish.render({} as never);
    const confirming = confirm();
    await settle();
    setBrowserRecording(true);
    await answer("quit", true);
    expect(requests().map((request) => request.recording)).toEqual(["saving", "recording"]);
    await answer("quit", true);
    expect(await confirming).toBe(true);
    // Agreeing to lose this recording is not "never ask".
    expect(fs.existsSync(statePath)).toBe(false);
  });

  it("holds only the window whose tab records, and any window while a start has no tab yet", () => {
    const { recordings, setBrowserRecording } = setup();
    const event = (tabId: string, on: boolean) => ({
      type: "recording" as const, tabId, recording: on ? { startedAt: "t", fps: 30 } : null, frameCount: 0, updatedAt: "t",
    });
    expect(recordings.windowHasRecording(1)).toBe(false);
    setBrowserRecording(true);
    expect(recordings.windowHasRecording(1)).toBe(true);
    recordings.noteBrowserEvent(event("a", true), 1);
    recordings.noteBrowserEvent(event("b", true), 2);
    expect([1, 2, 3].map((id) => recordings.windowHasRecording(id))).toEqual([true, true, false]);
    recordings.noteBrowserEvent(event("a", false), 1);
    expect([1, 2].map((id) => recordings.windowHasRecording(id))).toEqual([false, true]);
  });
});

describe("Settings → Stop and quit ADE", () => {
  function setup(overrides: Record<string, unknown> = {}) {
    const order: string[] = [];
    let releaseInstall: () => void = () => {};
    const pool = {
      getStatus: () => status("primary"),
      activitySummary: vi.fn(async () => ({ activeAgentTurns: 1, activeWorkSessions: 0, idle: false })),
      beginUpdateWindow: vi.fn(() => { order.push("hold"); }),
      endUpdateWindow: vi.fn(() => { order.push("release"); }),
      waitForServiceInstall: vi.fn(() => new Promise<void>((resolve) => {
        releaseInstall = () => { order.push("install_settled"); resolve(); };
      })),
      uninstallServiceBestEffort: vi.fn(async () => { order.push("uninstall"); }),
    };
    const deps = {
      logger,
      analytics: null,
      manageService: true,
      pool,
      collectLiveChats: vi.fn(async (): Promise<UpdateInterruptedChat[] | null> => [chat("a")]),
      getRunningLaneDeleteLabels: vi.fn(async () => [] as string[]),
      hasDesktopRecording: () => false,
      isRepairing: () => false,
      isShuttingDown: () => false,
      shutdown: vi.fn(() => { order.push("shutdown"); }),
      ...overrides,
    };
    registerBackgroundServiceControls(deps as never);
    const { event } = fakeWindow();
    const stop = (request: unknown) => electron.handlers.get(IPC.appStopBackgroundServiceAndQuit)?.(event, request);
    return { deps, pool, order, stop, releaseInstall: () => releaseInstall() };
  }

  const confirmedA = { confirmedSessionIds: ["a"], confirmedOtherProjectsBusy: false };

  it.each([
    { name: "the running chats cannot be read", overrides: { collectLiveChats: async () => null }, request: confirmedA },
    { name: "the machine-wide activity cannot be read", overrides: {}, failActivity: true, request: confirmedA },
    { name: "an agent started after the confirmation", overrides: { collectLiveChats: async () => [chat("a"), chat("b")] }, request: confirmedA },
    { name: "a project that isn't open became busy", overrides: {}, busyProjects: 2, request: confirmedA },
    { name: "a lane delete is running", overrides: { getRunningLaneDeleteLabels: async () => ["ADE"] }, request: confirmedA },
    { name: "a repair is running", overrides: { isRepairing: () => true }, request: confirmedA },
    { name: "a recording is running or saving", overrides: { hasDesktopRecording: () => true }, request: confirmedA },
    { name: "ADE is already quitting", overrides: { isShuttingDown: () => true }, request: confirmedA },
    { name: "the request is malformed", overrides: {}, request: { confirmedSessionIds: "a" } },
  ])("refuses and stops nothing when $name", async ({ overrides, failActivity, busyProjects, request }) => {
    const { pool, deps, stop } = setup(overrides);
    if (failActivity) pool.activitySummary.mockRejectedValue(new Error("timed out"));
    if (busyProjects) pool.activitySummary.mockResolvedValue({ activeAgentTurns: busyProjects, activeWorkSessions: 0, idle: false });
    const result = (await stop(request)) as { ok: boolean; message?: string };
    expect(result.ok).toBe(false);
    expect(result.message).toBeTruthy();
    expect(pool.uninstallServiceBestEffort).not.toHaveBeenCalled();
    expect(pool.beginUpdateWindow).not.toHaveBeenCalled();
    expect(deps.shutdown).not.toHaveBeenCalled();
  });

  it("holds repairs, waits out an in-flight install, removes the service, then quits", async () => {
    const { stop, order, releaseInstall, pool } = setup();
    const stopping = stop(confirmedA);
    await settle();
    expect(order).toEqual(["hold"]);
    expect(pool.uninstallServiceBestEffort).not.toHaveBeenCalled();
    releaseInstall();
    expect(await stopping).toEqual({ ok: true });
    expect(order).toEqual(["hold", "install_settled", "uninstall", "shutdown"]);
  });

  it("releases the hold and stays open when removing the service fails", async () => {
    const { stop, order, releaseInstall, pool, deps } = setup();
    pool.uninstallServiceBestEffort.mockRejectedValue(new Error("launchctl failed"));
    const stopping = stop(confirmedA);
    await settle();
    releaseInstall();
    expect(await stopping).toEqual({ ok: false, message: "launchctl failed" });
    expect(order).toEqual(["hold", "install_settled", "release"]);
    expect(deps.shutdown).not.toHaveBeenCalled();
  });
});
