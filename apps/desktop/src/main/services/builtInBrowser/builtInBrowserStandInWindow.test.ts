import type { BrowserWindow, WebContentsView } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type HostState = { children: unknown[]; opacity?: number; shown: boolean };

const fakes = vi.hoisted(() => {
  const state = { appHidden: false, open: [] as HostState[] };
  const contentView = (children: unknown[]) => ({
    children,
    addChildView: (view: unknown): void => { children.push(view); },
    removeChildView: (view: unknown): void => { children.splice(children.indexOf(view), 1); },
  });
  class BaseWindow {
    private readonly host: HostState;
    readonly contentView: ReturnType<typeof contentView>;
    constructor(options: { opacity?: number }) {
      this.host = { children: [], opacity: options.opacity, shown: false };
      this.contentView = contentView(this.host.children);
      state.open.push(this.host);
    }
    isDestroyed = (): boolean => !state.open.includes(this.host);
    destroy = (): void => { state.open.splice(state.open.indexOf(this.host), 1); };
    showInactive = (): void => { this.host.shown = true; };
    setIgnoreMouseEvents = (): void => {};
    setHiddenInMissionControl = (): void => {};
  }
  return { state, contentView, BaseWindow };
});

vi.mock("electron", () => ({
  BaseWindow: fakes.BaseWindow,
  app: { isHidden: () => fakes.state.appHidden },
  screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) },
}));

import { createStandInWindow } from "./builtInBrowserStandInWindow";

describe("the window that draws browser pages while the DAEX window can't", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const size = { width: 640, height: 480 };
  const setup = () => {
    const page = { setBounds: vi.fn() } as unknown as WebContentsView;
    const daexWindow = { contentView: fakes.contentView([page]) } as unknown as BrowserWindow;
    const onError = vi.fn();
    const standIn = createStandInWindow(onError);
    return { page, daexWindow, standIn, onError };
  };

  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    Object.assign(fakes.state, { appHidden: false, open: [] });
  });
  afterEach(() => { Object.defineProperty(process, "platform", platform); });

  it("takes the page into a transparent window and closes it when the page leaves", () => {
    const { page, daexWindow, standIn, onError } = setup();
    expect(standIn.place(page, daexWindow, size)).toBe(true);
    expect(fakes.state.open).toEqual([{ children: [page], opacity: 0, shown: true }]);
    expect(daexWindow.contentView.children).toEqual([]);

    standIn.remove(page);
    // A window left open keeps the app from quitting with its last real one.
    expect(fakes.state.open).toEqual([]);
    expect(onError).not.toHaveBeenCalled();
  });

  it("never shows a window while the app is hidden: that would bring the app back on screen", () => {
    fakes.state.appHidden = true;
    const { page, daexWindow, standIn } = setup();
    expect(standIn.place(page, daexWindow, size)).toBe(true);
    expect(fakes.state.open).toEqual([{ children: [page], opacity: 0, shown: false }]);
  });

  it("asks for a new window when the app is hidden after the window was shown", () => {
    const { page, daexWindow, standIn } = setup();
    standIn.place(page, daexWindow, size);
    expect(standIn.stale()).toBe(false);

    fakes.state.appHidden = true;
    expect(standIn.stale()).toBe(true);
    standIn.place(page, daexWindow, size);
    expect(fakes.state.open).toEqual([{ children: [page], opacity: 0, shown: false }]);
    expect(standIn.stale()).toBe(false);
  });
});
