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
    const sendEmulationCommands = vi.fn(async () => {});

    const rv = createRemoteViewport({
      logger: () => null,
      tabById: (id) => (id === tab.id ? tab : null),
      isWatched: () => true,
      isAgentUsingTab: (id) => id === tab.id && agentUsing,
      acquireDebuggerHold: vi.fn(async () => {}),
      releaseDebuggerHold: vi.fn(),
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
    expect(blocked.viewportNote).toContain("Take over");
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

    // Once user releases control while agent is still browsing, remote override is cleared cleanly.
    const afterRelease = rv.sync(tab, watchReq);
    expect(afterRelease.viewportApplied).toBe(false);
    expect(afterRelease.viewportNote).toContain("Take over");
    await flushMicrotasks();
    expect(tab.emulation).toBeNull();

    // When agent is no longer browsing, normal controller watch can apply layout again.
    agentUsing = false;
    rv.sync(tab, watchReq);
    await flushMicrotasks();
    expect(rv.sync(tab, watchReq)).toEqual({ viewportApplied: true, viewportNote: null });
  });

  it("reports actionable blocker reason when desktop tab is on screen or has its own emulation", async () => {
    const tab = createFakeTab();
    const rv = createRemoteViewport({
      logger: () => null,
      tabById: (id) => (id === tab.id ? tab : null),
      isWatched: () => true,
      isTabOnScreen: () => true,
      acquireDebuggerHold: vi.fn(async () => {}),
      releaseDebuggerHold: vi.fn(),
      sendEmulationCommands: vi.fn(async () => {}),
      reapplyTabEmulation: vi.fn(),
      onLayoutChanged: vi.fn(),
    });

    const desktopReq = normalizeBuiltInBrowserRemoteViewport({
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const answer = rv.sync(tab, desktopReq);
    expect(answer.viewportApplied).toBe(false);
    expect(answer.viewportNote).toBe("Someone is looking at this tab on the desktop, so it keeps the desktop's size.");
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
