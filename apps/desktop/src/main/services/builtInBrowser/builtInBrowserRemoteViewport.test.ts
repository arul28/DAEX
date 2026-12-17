import { describe, expect, it, vi } from "vitest";
import { createRemoteViewport } from "./builtInBrowserRemoteViewport";
import { normalizeBuiltInBrowserRemoteViewport } from "../../../shared/builtInBrowserEmulation";
import type { BrowserTabState } from "./builtInBrowserService";
import type { BuiltInBrowserEmulationState } from "../../../shared/types/builtInBrowser";

function createFakeTab(overrides: Partial<BrowserTabState> = {}): BrowserTabState {
  return {
    id: "tab-1",
    emulation: null,
    recording: false,
    recordingStarting: false,
    devToolsMode: null,
    handoff: null,
    debuggerHolds: new Set(),
    webContents: {
      isDestroyed: () => false,
    },
    ...overrides,
  } as unknown as BrowserTabState;
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe("builtInBrowserRemoteViewport", () => {
  it("switches a watched tab between Phone and Desktop layouts immediately via mobile: false", async () => {
    const tab = createFakeTab();
    const sent: Array<BuiltInBrowserEmulationState | null> = [];
    const layoutChanges: string[] = [];

    const rv = createRemoteViewport({
      logger: () => null,
      tabById: (id) => (id === tab.id ? tab : null),
      isWatched: () => true,
      acquireDebuggerHold: vi.fn(async () => {}),
      releaseDebuggerHold: vi.fn(),
      sendEmulationCommands: vi.fn(async (_tab, next) => {
        sent.push(next);
      }),
      reapplyTabEmulation: vi.fn(),
      onLayoutChanged: (t) => layoutChanges.push(t.id),
    });

    // 1. Apply Phone viewport
    const phoneReq = normalizeBuiltInBrowserRemoteViewport({
      width: 390,
      height: 740,
      deviceScaleFactor: 2,
      mobile: true,
    });
    expect(phoneReq).toEqual({ width: 390, height: 740, deviceScaleFactor: 2 });

    const firstPhone = rv.sync(tab, phoneReq);
    expect(firstPhone).toEqual({ viewportApplied: false, viewportNote: null });
    await flushMicrotasks();

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      width: 390,
      height: 740,
      mobile: true,
      hasTouch: true,
    });
    expect(sent[0]?.userAgent).toContain("iPhone");
    expect(rv.sync(tab, phoneReq)).toEqual({ viewportApplied: true, viewportNote: null });

    // 2. Switch directly to Desktop viewport (mobile: false) — no 2s hold delay
    const desktopReq = normalizeBuiltInBrowserRemoteViewport({
      width: 1280,
      height: 840,
      deviceScaleFactor: 1,
      mobile: false,
    });
    expect(desktopReq).toEqual({
      width: 1280,
      height: 840,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const firstDesktop = rv.sync(tab, desktopReq);
    expect(firstDesktop).toEqual({ viewportApplied: false, viewportNote: null });
    await flushMicrotasks();

    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      width: 1280,
      height: 840,
      mobile: false,
      hasTouch: false,
      userAgent: null,
    });
    expect(rv.sync(tab, desktopReq)).toEqual({ viewportApplied: true, viewportNote: null });
    expect(layoutChanges).toEqual(["tab-1", "tab-1"]);
  });

  it("protects active agent browsing from remote viewport changes unless user took control", async () => {
    const tab = createFakeTab();
    let agentUsing = true;
    const releaseDebuggerHold = vi.fn();
    const sendEmulationCommands = vi.fn(async () => {});

    const rv = createRemoteViewport({
      logger: () => null,
      tabById: (id) => (id === tab.id ? tab : null),
      isWatched: () => true,
      isAgentUsingTab: (id) => id === tab.id && agentUsing,
      acquireDebuggerHold: vi.fn(async () => {}),
      releaseDebuggerHold,
      sendEmulationCommands,
      reapplyTabEmulation: vi.fn(),
      onLayoutChanged: vi.fn(),
    });

    // Watching without control must be blocked with an actionable reason and never mutate emulation.
    const watchReq = normalizeBuiltInBrowserRemoteViewport({
      width: 390,
      height: 740,
      deviceScaleFactor: 2,
    });
    const blocked = rv.sync(tab, watchReq);
    expect(blocked.viewportApplied).toBe(false);
    expect(blocked.viewportNote).toBeTruthy();
    await flushMicrotasks();
    expect(sendEmulationCommands).not.toHaveBeenCalled();

    // Controller who explicitly took over (`userControlled: true`) can switch layout.
    const controlledReq = normalizeBuiltInBrowserRemoteViewport({
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
      userControlled: true,
    });
    expect(controlledReq?.userControlled).toBe(true);
    rv.sync(tab, controlledReq);
    await flushMicrotasks();
    expect(sendEmulationCommands).toHaveBeenCalledTimes(1);
    expect(rv.sync(tab, controlledReq)).toEqual({ viewportApplied: true, viewportNote: null });

    // A passive viewer must not tear down the layout the agent observed.
    const observed = tab.emulation;
    const afterRelease = rv.sync(tab, watchReq);
    expect(afterRelease.viewportApplied).toBe(false);
    expect(afterRelease.viewportNote).toBe(blocked.viewportNote);
    await flushMicrotasks();
    expect(tab.emulation).toBe(observed);
    expect(sendEmulationCommands).toHaveBeenCalledTimes(1);

    // When agent is no longer browsing, normal controller watch can apply layout again.
    agentUsing = false;
    rv.sync(tab, watchReq);
    await flushMicrotasks();
    expect(rv.sync(tab, watchReq)).toEqual({ viewportApplied: true, viewportNote: null });

    // Agent starts on Phone layout between reads. A queued resize and a
    // subsequent passive poll must both leave it intact until watch expiry.
    const phone = tab.emulation;
    rv.sync(tab, { ...controlledReq!, userControlled: false });
    agentUsing = true;
    rv.sync(tab, watchReq);
    await flushMicrotasks();
    expect(tab.emulation).toBe(phone);
    expect(sendEmulationCommands).toHaveBeenCalledTimes(2);
    expect(releaseDebuggerHold).not.toHaveBeenCalled();
    // A size-less poll can already have queued a conditional clear when
    // the last watch ends. Expiry must still release the debugger override.
    agentUsing = false;
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_000);
    try {
      rv.sync(tab, null);
    } finally {
      now.mockRestore();
    }
    agentUsing = true;
    rv.end(tab.id);
    await flushMicrotasks();
    expect(tab.emulation).toBeNull();
    expect(sendEmulationCommands).toHaveBeenCalledTimes(3);
    expect(sendEmulationCommands).toHaveBeenLastCalledWith(tab, null);
    expect(releaseDebuggerHold).toHaveBeenCalledTimes(1);
    expect(releaseDebuggerHold).toHaveBeenCalledWith(tab, "emulation");
  });

  it("restores the desktop layout when the tab comes on screen during agent activity", async () => {
    const tab = createFakeTab();
    let onScreen = false;
    let agentUsing = false;
    const releaseDebuggerHold = vi.fn();
    const sendEmulationCommands = vi.fn(async () => {});
    const rv = createRemoteViewport({
      logger: () => null,
      tabById: (id) => (id === tab.id ? tab : null),
      isWatched: () => true,
      isTabOnScreen: (id) => id === tab.id && onScreen,
      isAgentUsingTab: (id) => id === tab.id && agentUsing,
      acquireDebuggerHold: vi.fn(async () => {}),
      releaseDebuggerHold,
      sendEmulationCommands,
      reapplyTabEmulation: vi.fn(),
      onLayoutChanged: vi.fn(),
    });

    const phoneReq = normalizeBuiltInBrowserRemoteViewport({
      width: 390,
      height: 740,
      deviceScaleFactor: 2,
      mobile: true,
    });
    const desktopReq = normalizeBuiltInBrowserRemoteViewport({
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });

    // Apply Phone viewport, then both an agent starts using the tab and the
    // desktop user opens it. Even a size-less read must release Phone layout.
    rv.sync(tab, phoneReq);
    await flushMicrotasks();
    expect(tab.emulation).not.toBeNull();

    agentUsing = true;
    onScreen = true;
    expect(rv.sync(tab, null)).toEqual({});
    await flushMicrotasks();
    expect(tab.emulation).toBeNull();
    expect(sendEmulationCommands).toHaveBeenLastCalledWith(tab, null);
    expect(releaseDebuggerHold).toHaveBeenCalledWith(tab, "emulation");

    // Desktop blocker also takes priority over the agent note on sized reads.
    const answer = rv.sync(tab, desktopReq);
    expect(answer.viewportApplied).toBe(false);
    expect(answer.viewportNote).toBeTruthy();
    agentUsing = false;
    expect(rv.sync(tab, desktopReq)).toEqual(answer);
  });

  it("upgrades queued userControlled flag and settles on final target during rapid Phone/Desktop toggle", async () => {
    const tab = createFakeTab();
    let agentUsing = false;
    const sent: Array<BuiltInBrowserEmulationState | null> = [];

    const rv = createRemoteViewport({
      logger: () => null,
      tabById: (id) => (id === tab.id ? tab : null),
      isWatched: () => true,
      isAgentUsingTab: (id) => id === tab.id && agentUsing,
      acquireDebuggerHold: vi.fn(async () => {}),
      releaseDebuggerHold: vi.fn(),
      sendEmulationCommands: vi.fn(async (_tab, next) => {
        sent.push(next);
      }),
      reapplyTabEmulation: vi.fn(),
      onLayoutChanged: vi.fn(),
    });

    const phoneReq = normalizeBuiltInBrowserRemoteViewport({
      width: 390,
      height: 740,
      deviceScaleFactor: 2,
      mobile: true,
    });
    const desktopReq = normalizeBuiltInBrowserRemoteViewport({
      width: 1280,
      height: 1600,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const desktopControlled = normalizeBuiltInBrowserRemoteViewport({
      width: 1280,
      height: 1600,
      deviceScaleFactor: 1,
      mobile: false,
      userControlled: true,
    });

    // Rapid Phone -> Desktop -> Phone -> Desktop before microtask drains,
    // plus agent starting right before user takes over for the same target.
    rv.sync(tab, phoneReq);
    rv.sync(tab, desktopReq);
    agentUsing = true;
    rv.sync(tab, desktopControlled);
    await flushMicrotasks();

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ width: 1280, height: 1600, mobile: false, hasTouch: false });
    expect(rv.sync(tab, desktopControlled)).toEqual({ viewportApplied: true, viewportNote: null });
  });
});
