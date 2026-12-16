/* @vitest-environment jsdom */

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkLiveCornerCard } from "./WorkLiveCornerCard";
import { NativeToolFeedsProvider } from "../terminals/NativeToolFeedsContext";
import { useAppStore } from "../../state/appStore";
import type { BuiltInBrowserStatus, OpenProjectBinding } from "../../../shared/types";
import type { MacDesktopDisplay, MacDesktopEventPayload, MacDesktopStatus, MacDesktopStreamStatus } from "../../../shared/types/macDesktop";
import {
  makeBuiltInBrowserStatus,
  makeBuiltInBrowserTab,
} from "../chat/__fixtures__/builtInBrowserStatus";
import { laneOnMachineKey } from "../../lib/chatMachineRouting";
import { resetMacDesktopFrames, setMacDesktopFrame } from "../chat/macDesktopFrameStore";
import { resetMacDesktopLiveViewLeasesForTests } from "../chat/macDesktopLiveViewLease";
import { resetMacDesktopSupportCache } from "../terminals/useMacDesktopSupport";
import { grantMacDesktopCardForChat, resetMacDesktopCardGrantsForTests } from "./macDesktopCardGrants";
import { resetChatCompanionUiStateCacheForTests } from "../chat/chatCompanionUiState";

type BrowserEventListener = (event: unknown) => void;

const browserListeners = new Set<BrowserEventListener>();
const appControlListeners = new Set<BrowserEventListener>();
const macDesktopListeners = new Set<(event: MacDesktopEventPayload) => void>();
const startPreviewStream = vi.fn(async () => ({ tabId: "tab-1", fps: 12, maxWidth: 480, subscribers: 1 }));
const stopPreviewStream = vi.fn(async () => ({ tabId: "tab-1", fps: 12, maxWidth: 480, subscribers: 0 }));

function makeStreamStatus(overrides: Partial<MacDesktopStreamStatus> = {}): MacDesktopStreamStatus {
  return {
    laneId: "lane-1",
    running: false,
    fps: 0,
    idle: false,
    bitrateKbps: null,
    transport: null,
    lastError: null,
    clients: 0,
    viewerChatSessionIds: [],
    ...overrides,
  };
}

const macDesktopStartStream = vi.fn(async () => makeStreamStatus({
  running: true,
  transport: {
    url: "http://127.0.0.1:9/mac-desktop-video?lane=lane-1&token=t",
    port: 9,
    token: "t",
    codec: "avc1.640032",
    width: 1920,
    height: 1080,
  },
}));
const macDesktopStopStream = vi.fn(async () => makeStreamStatus());
const macDesktopGetStreamStatus = vi.fn(async () => makeStreamStatus());
const macDesktopGetStatus = vi.fn(async (): Promise<Partial<MacDesktopStatus> & Pick<MacDesktopStatus, "platform" | "supported">> => ({
  supported: true,
  platform: "darwin",
  display: null,
  lease: null,
  windows: [],
  recording: null,
}));
const macDesktopOnEvent = vi.fn((
  cb: (event: MacDesktopEventPayload) => void,
  _pin?: OpenProjectBinding | null,
) => {
  macDesktopListeners.add(cb);
  return () => macDesktopListeners.delete(cb);
});

const BROWSER_STATUS: BuiltInBrowserStatus = makeBuiltInBrowserStatus({
  visible: false,
  activeTabId: "tab-1",
  tabs: [
    makeBuiltInBrowserTab({
      id: "tab-1",
      url: "https://example.test/login",
      title: "Sign in",
      ownerChatSessionId: "chat-1",
    }),
  ],
});

function emitBrowserEvent(event: unknown): void {
  act(() => {
    for (const listener of browserListeners) listener(event);
  });
}

beforeEach(() => {
  browserListeners.clear();
  appControlListeners.clear();
  macDesktopListeners.clear();
  startPreviewStream.mockClear();
  stopPreviewStream.mockClear();
  macDesktopStartStream.mockClear();
  macDesktopStopStream.mockClear();
  macDesktopGetStreamStatus.mockReset();
  macDesktopGetStreamStatus.mockResolvedValue(makeStreamStatus());
  macDesktopGetStatus.mockClear();
  macDesktopOnEvent.mockClear();
  resetMacDesktopSupportCache();
  resetMacDesktopLiveViewLeasesForTests();
  resetMacDesktopFrames();
  window.localStorage.clear();
  resetChatCompanionUiStateCacheForTests();
  // jsdom has no ResizeObserver; the card sizes itself from one.
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    constructor(private readonly callback: (entries: unknown[], observer: unknown) => void) {}
    observe(target: Element): void {
      // motion's drag-constraint observer reads `entries`, so a callback with
      // no arguments blows up inside framer-motion rather than in our code.
      this.callback([{ target, contentRect: { width: 900, height: 600 } }], this);
    }
    unobserve(): void {}
    disconnect(): void {}
  };
  // A host big enough for the card to decide it fits.
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, value: 900 });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, value: 600 });
  (window as unknown as { ade: unknown }).ade = {
    builtInBrowser: {
      getStatus: vi.fn(async () => BROWSER_STATUS),
      onEvent: (cb: BrowserEventListener) => {
        browserListeners.add(cb);
        return () => browserListeners.delete(cb);
      },
      startPreviewStream,
      stopPreviewStream,
    },
    appControl: {
      getStatus: vi.fn(async () => ({ activeSession: null })),
      onEvent: (cb: BrowserEventListener) => {
        appControlListeners.add(cb);
        return () => appControlListeners.delete(cb);
      },
      getTrace: vi.fn(async () => ({ entries: [] })),
    },
    iosSimulator: { getStatus: vi.fn(async () => ({ activeSession: null })), onEvent: () => () => {} },
    macDesktop: {
      getStatus: macDesktopGetStatus,
      getStreamStatus: macDesktopGetStreamStatus,
      startStream: macDesktopStartStream,
      stopStream: macDesktopStopStream,
      resolveStreamUrl: vi.fn(async (url: string) => ({ url, forwarded: false, error: null })),
      onEvent: macDesktopOnEvent,
    },
  };
  useAppStore.setState({ projectBinding: null });
});

afterEach(() => {
  cleanup();
  resetMacDesktopCardGrantsForTests();
  window.localStorage.clear();
  resetChatCompanionUiStateCacheForTests();
  resetMacDesktopLiveViewLeasesForTests();
  resetMacDesktopFrames();
  resetMacDesktopSupportCache();
  vi.restoreAllMocks();
});

function renderCard(overrides: Partial<Parameters<typeof WorkLiveCornerCard>[0]> = {}) {
  const onPick = vi.fn();
  const props = {
    active: true,
    laneId: "lane-1" as string | null,
    activeTool: "git" as Parameters<typeof WorkLiveCornerCard>[0]["activeTool"],
    chatSessionId: "chat-1" as string | null,
    runtimePin: null,
    closedTools: [],
    onToolEnded: vi.fn(),
    onPick,
    ...overrides,
  };
  // The feeds come from the page's provider in production; the card opens no
  // subscriptions of its own, so the test has to supply the same owner.
  const view = render(
    <NativeToolFeedsProvider active={props.active} runtimePin={props.runtimePin}>
      <WorkLiveCornerCard {...props} />
    </NativeToolFeedsProvider>,
  );
  return { ...view, onPick };
}

describe("WorkLiveCornerCard", () => {
  it("does not show a tab owned by a different chat", async () => {
    renderCard({ chatSessionId: "chat-2" });
    await waitFor(() => expect(browserListeners.size).toBeGreaterThan(0));
    emitBrowserEvent({ type: "status", status: BROWSER_STATUS });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(screen.queryByLabelText("Browser live preview")).toBeNull();
    expect(startPreviewStream).not.toHaveBeenCalled();
  });

});

/* ── D1/D2: activity seeding and the shared live-view lease ─────────────── */

function macDesktopFrame() {
  return {
    laneId: "lane-1",
    key: laneOnMachineKey(null, null, "lane-1"),
    dataUrl: "data:image/jpeg;base64,ZnJhbWU=",
    width: 1920,
    height: 1080,
    at: Date.now(),
    caption: null,
  };
}

function macDesktopDisplay(overrides: Partial<MacDesktopDisplay> = {}): MacDesktopDisplay {
  return {
    laneId: "lane-1",
    displayId: 31,
    name: "ADE · mac-desktop",
    mode: "virtual",
    width: 2560,
    height: 1440,
    scale: 1,
    origin: { x: 0, y: 0 },
    createdAt: "2026-09-18T19:00:00.000Z",
    windowCount: 1,
    lastActivityAt: "2026-09-18T19:00:00.000Z",
    ...overrides,
  };
}

/** The floating Mac Desktop, found only while it is in view (`hidden` hides it from roles). */
function macPlayer(): HTMLElement | null {
  return screen.queryByRole("group", { name: "Mac Desktop, floating" });
}

describe("Mac Desktop floated by the chat's agent", () => {
  /** No tab and no viewer entry: only the agent's activity can authorize. */
  function withLaneDisplay() {
    (window.ade.builtInBrowser.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeBuiltInBrowserStatus({ visible: false, activeTabId: null, tabs: [] }),
    );
    macDesktopGetStatus.mockResolvedValue({
      supported: true,
      platform: "darwin",
      display: macDesktopDisplay(),
      lease: null,
      windows: [],
      recording: null,
    });
  }

  it("authorizes nothing for another chat, even on the same lane", async () => {
    withLaneDisplay();
    grantMacDesktopCardForChat("lane-1", "chat-other");
    setMacDesktopFrame(macDesktopFrame());
    renderCard({ activeTool: "browser" });
    await waitFor(() => expect(macDesktopGetStatus).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(macPlayer()).toBeNull();
    expect(macDesktopStartStream).not.toHaveBeenCalled();
  });
});
