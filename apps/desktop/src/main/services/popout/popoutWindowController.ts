import {
  POPOUT_BAR_MAX_HEIGHT,
  POPOUT_BAR_SIZE,
  POPOUT_CHAT_SIZE,
  POPOUT_MIN_CHAT_HEIGHT,
  POPOUT_MIN_WIDTH,
  popoutKey,
  type PopoutSize,
  type PopoutTarget,
  type PopoutWindowState,
} from "../../../shared/popout";
import type { ScreenControlEvent } from "../../../shared/types/screenControl";

/**
 * The popped-out chats, without Electron: which windows are open, where each
 * one sits in its two sizes, and when a Scout that takes the person's screen
 * gets its window and DAEX's own windows go out of the way.
 */

export type Rect = { x: number; y: number; width: number; height: number };
export type SizeLimits = { minWidth: number; minHeight: number; maxHeight: number | null };

export type PopoutHandle = {
  readonly windowId: number;
  readonly webContentsId: number;
  isDestroyed(): boolean;
  bounds(): Rect;
  /** `show`: on screen over the other apps; `focus`: with the keyboard too. */
  show(options: { focus: boolean }): void;
  setBounds(bounds: Rect, limits: SizeLimits): void;
  sendState(state: PopoutWindowState): void;
  close(): void;
};

export type PopoutEvents = {
  /** The page is drawn. */
  onReady(zoomFactor: number): void;
  onGone(): void;
};

/** One of DAEX's own project windows, as the tuck needs it. */
export type TuckableWindow = {
  id: number;
  /** On screen, not minimized. */
  onScreen: boolean;
  /** It covers most of its display, so a Scout could not use what is under it. */
  covers: boolean;
  tuck(): void;
  untuck(): void;
};

export type PopoutControllerDeps = {
  create(target: PopoutTarget, bounds: Rect, limits: SizeLimits, events: PopoutEvents): PopoutHandle;
  /** The free part of the display that a window (or, with null, the person) is on. */
  workArea(near: Rect | null): Rect;
  projectWindows(): TuckableWindow[];
  /** A DAEX window has the keyboard. */
  personInDaex(): boolean;
  /** Opens the chat in a project window and brings that forward; false when none took it. */
  openInProjectWindow(target: PopoutTarget): boolean;
  /** The keys of the open windows changed. */
  onOpenKeys(keys: string[]): void;
  log(event: string, fields: Record<string, unknown>): void;
};

type Entry = {
  key: string;
  target: PopoutTarget;
  handle: PopoutHandle;
  size: PopoutSize;
  zoom: number;
  shown: boolean;
  /** Where the conversation was when it collapsed. */
  chatBounds: Rect | null;
  /** The height that the bar's own content asked for, in the page's pixels. */
  barHeight: number;
  /** DAEX's windows go out of the way once this one is on screen, so the person never has neither. */
  tuckWhenShown: boolean;
  /** The person asked for it, also after it began to open by itself. */
  focusWhenShown: boolean;
};

const EDGE = 16;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(Math.max(min, max), value));
}

/** The same window, whole inside `area`. */
export function keepInside(bounds: Rect, area: Rect): Rect {
  const width = Math.min(bounds.width, area.width);
  const height = Math.min(bounds.height, area.height);
  return {
    x: Math.round(clamp(bounds.x, area.x, area.x + area.width - width)),
    y: Math.round(clamp(bounds.y, area.y, area.y + area.height - height)),
    width: Math.round(width),
    height: Math.round(height),
  };
}

/** Where a new window opens: the lower right corner, one step up for each window that is there already. */
export function firstBounds(area: Rect, zoom: number, others: number): Rect {
  const width = POPOUT_CHAT_SIZE.width * zoom;
  const height = POPOUT_CHAT_SIZE.height * zoom;
  const step = (others % 6) * 28;
  return keepInside({
    x: area.x + area.width - width - EDGE - step,
    y: area.y + area.height - height - EDGE - step,
    width,
    height,
  }, area);
}

/** The bar in place of the conversation: the same left edge and width, on the edge that the window is nearer to. */
export function collapsedBounds(
  chat: Rect,
  area: Rect,
  zoom: number,
  barHeight: number,
  low = chat.y + chat.height / 2 > area.y + area.height / 2,
): Rect {
  const height = barHeight * zoom;
  return keepInside({ x: chat.x, y: low ? chat.y + chat.height - height : chat.y, width: chat.width, height }, area);
}

/** The conversation again, at the size it had, from where the bar is now. */
export function expandedBounds(bar: Rect, remembered: Rect | null, area: Rect, zoom: number): Rect {
  const height = remembered?.height ?? POPOUT_CHAT_SIZE.height * zoom;
  const low = bar.y + bar.height / 2 > area.y + area.height / 2;
  return keepInside({ x: bar.x, y: low ? bar.y + bar.height - height : bar.y, width: bar.width, height }, area);
}

export function sizeLimits(size: PopoutSize, zoom: number, barHeight: number): SizeLimits {
  const minWidth = Math.round(POPOUT_MIN_WIDTH * zoom);
  if (size === "chat") return { minWidth, minHeight: Math.round(POPOUT_MIN_CHAT_HEIGHT * zoom), maxHeight: null };
  const height = Math.round(barHeight * zoom);
  return { minWidth, minHeight: height, maxHeight: height };
}

export type PopoutController = ReturnType<typeof createPopoutController>;

export function createPopoutController(deps: PopoutControllerDeps) {
  const entries = new Map<string, Entry>();
  /** The Scouts with a session on the screen, as main heard it last. */
  const inSession = new Set<string>();
  /** DAEX's windows that went out of the way for a Scout. Docking brings them back. */
  let tucked = new Set<number>();

  const keys = (): string[] => [...entries.keys()];
  const ofWebContents = (id: number): Entry | null => [...entries.values()].find((entry) => entry.handle.webContentsId === id) ?? null;

  const tuck = (): void => {
    const windows = deps.projectWindows().filter((win) => win.onScreen);
    for (const win of windows) {
      win.tuck();
      tucked.add(win.id);
    }
    if (windows.length) deps.log("popout.tucked", { windows: windows.length });
  };

  const forget = (entry: Entry): void => {
    if (entries.get(entry.key) !== entry) return;
    entries.delete(entry.key);
    deps.onOpenKeys(keys());
  };

  const place = (entry: Entry, bounds: Rect): void => {
    entry.handle.setBounds(bounds, sizeLimits(entry.size, entry.zoom, entry.barHeight));
  };

  function open(target: PopoutTarget, options: { zoom?: number; focus?: boolean; tuck?: boolean } = {}): "opened" | "focused" {
    const key = popoutKey(target);
    const held = entries.get(key);
    if (held && !held.handle.isDestroyed()) {
      if (held.shown) held.handle.show({ focus: options.focus !== false });
      else if (options.focus !== false) held.focusWhenShown = true;
      if (options.tuck) {
        if (held.shown) tuck();
        else held.tuckWhenShown = true;
      }
      return "focused";
    }
    const zoom = options.zoom && options.zoom > 0 ? options.zoom : 1;
    const bounds = firstBounds(deps.workArea(null), zoom, entries.size);
    const entry: Entry = {
      key, target, size: "chat", zoom, shown: false, chatBounds: null, barHeight: POPOUT_BAR_SIZE.height,
      tuckWhenShown: options.tuck === true,
      focusWhenShown: options.focus !== false,
      handle: null as never,
    };
    entry.handle = deps.create(target, bounds, sizeLimits("chat", zoom, entry.barHeight), {
      onReady: (pageZoom) => {
        if (entry.shown || entries.get(key) !== entry) return;
        if (Number.isFinite(pageZoom) && pageZoom > 0 && Math.abs(pageZoom - entry.zoom) > 0.001) {
          const ratio = pageZoom / entry.zoom;
          entry.zoom = pageZoom;
          const now = entry.handle.bounds();
          const width = now.width * ratio;
          const height = now.height * ratio;
          place(entry, keepInside({ x: now.x + now.width - width, y: now.y + now.height - height, width, height }, deps.workArea(now)));
        }
        entry.shown = true;
        entry.handle.show({ focus: entry.focusWhenShown });
        if (entry.tuckWhenShown) tuck();
        entry.tuckWhenShown = false;
      },
      onGone: () => forget(entry),
    });
    entries.set(key, entry);
    deps.onOpenKeys(keys());
    deps.log("popout.opened", { kind: target.kind, auto: options.tuck === true });
    return "opened";
  }

  function setSize(webContentsId: number, size: PopoutSize): void {
    const entry = ofWebContents(webContentsId);
    if (!entry || entry.size === size) return;
    const now = entry.handle.bounds();
    const area = deps.workArea(now);
    entry.size = size;
    if (size === "bar") {
      entry.chatBounds = now;
      entry.barHeight = POPOUT_BAR_SIZE.height;
      place(entry, collapsedBounds(now, area, entry.zoom, entry.barHeight));
    } else {
      place(entry, expandedBounds(now, entry.chatBounds, area, entry.zoom));
    }
    entry.handle.sendState({ target: entry.target, size });
    deps.log("popout.sized", { size });
  }

  /**
   * The bar's content changed height: more lines, or its menu opened. `up`: the
   * lower edge stays. The page says which, because it draws to that edge.
   */
  function setBarHeight(webContentsId: number, height: number, up: boolean): void {
    const entry = ofWebContents(webContentsId);
    if (!entry || entry.size !== "bar" || !Number.isFinite(height)) return;
    const next = Math.round(clamp(height, POPOUT_BAR_SIZE.height, POPOUT_BAR_MAX_HEIGHT));
    if (next === entry.barHeight) return;
    entry.barHeight = next;
    const now = entry.handle.bounds();
    place(entry, collapsedBounds(now, deps.workArea(now), entry.zoom, next, up));
  }

  /** Closes the window and puts its chat back in DAEX. False: no window took it, and this one stays. */
  function dock(webContentsId: number): boolean {
    const entry = ofWebContents(webContentsId);
    if (!entry) return false;
    const back = tucked;
    // The others first: the one that shows the chat comes last, so it is in front.
    for (const win of deps.projectWindows()) if (back.has(win.id)) win.untuck();
    if (!deps.openInProjectWindow(entry.target)) {
      deps.log("popout.dock_no_window", { kind: entry.target.kind });
      return false;
    }
    tucked = new Set();
    entry.handle.close();
    forget(entry);
    deps.log("popout.docked", { kind: entry.target.kind });
    return true;
  }

  function close(webContentsId: number): void {
    const entry = ofWebContents(webContentsId);
    if (!entry) return;
    entry.handle.close();
    forget(entry);
  }

  /**
   * A Scout of this computer, on the person's screen. Its window opens, and
   * DAEX's windows go out of the way: when the person turns its screen control
   * on, and when a session starts while a DAEX window covers the screen.
   */
  function screenChanged(event: ScreenControlEvent): void {
    const turnedOn = event.turnedOn === true;
    const started = event.state.session != null && !inSession.has(event.botId);
    if (event.state.session) inSession.add(event.botId);
    else inSession.delete(event.botId);
    if (!turnedOn && !started) return;
    if (!turnedOn && !deps.projectWindows().some((win) => win.onScreen && win.covers)) return;
    // Picked in DAEX: the person goes on in the new window. Else they are in another app, and keep its keyboard.
    open({ kind: "scout", botId: event.botId, title: "Scout" }, { focus: turnedOn && deps.personInDaex(), tuck: true });
  }

  return {
    open,
    setSize,
    setBarHeight,
    dock,
    close,
    screenChanged,
    openKeys: keys,
    stateOf: (webContentsId: number): PopoutWindowState | null => {
      const entry = ofWebContents(webContentsId);
      return entry ? { target: entry.target, size: entry.size } : null;
    },
    owns: (webContentsId: number): boolean => ofWebContents(webContentsId) != null,
    dispose: (): void => {
      for (const entry of [...entries.values()]) entry.handle.close();
      entries.clear();
    },
  };
}
