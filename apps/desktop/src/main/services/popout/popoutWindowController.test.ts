import { beforeEach, describe, expect, it } from "vitest";
import { popoutDockOpen, type PopoutTarget } from "../../../shared/popout";
import type { BotId } from "../../../shared/types/bots";
import type { ScreenControlMode, ScreenControlState } from "../../../shared/types/screenControl";
import { createPopoutController, type PopoutController, type PopoutEvents, type Rect } from "./popoutWindowController";

/** The windows of a 1440x900 display with a 25 px menu bar. */
const AREA: Rect = { x: 0, y: 25, width: 1440, height: 875 };
const SCOUT = "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa" as BotId;
const chat = (sessionId: string): PopoutTarget => ({
  kind: "chat", sessionId, laneId: "lane-1", provider: "claude", title: "A chat",
  pin: { kind: "local", key: "local:/p", rootPath: "/p", displayName: "p" },
} as PopoutTarget);

type FakeWindow = { id: number; target: PopoutTarget; bounds: Rect; log: string[]; gone: boolean; events: PopoutEvents };
type MainWindow = { id: number; onScreen: boolean; covers: boolean };

let windows: FakeWindow[];
let main: MainWindow[];
let opened: PopoutTarget[];
let takesChat: boolean;
let personInDaex: boolean;
let controller: PopoutController;

beforeEach(() => {
  windows = [];
  main = [{ id: 1, onScreen: true, covers: true }];
  opened = [];
  takesChat = true;
  personInDaex = true;
  controller = createPopoutController({
    create: (target, bounds, _limits, events) => {
      const win: FakeWindow = { id: 100 + windows.length, target, bounds, log: [], gone: false, events };
      windows.push(win);
      return {
        windowId: win.id,
        webContentsId: win.id,
        isDestroyed: () => win.gone,
        bounds: () => win.bounds,
        show: ({ focus }) => void win.log.push(focus ? "focus" : "show"),
        setBounds: (next) => {
          win.bounds = next;
        },
        sendState: () => undefined,
        close: () => {
          win.gone = true;
          events.onGone();
        },
      };
    },
    workArea: () => AREA,
    projectWindows: () => main.map((win) => ({
      ...win,
      tuck: () => void (win.onScreen = false),
      untuck: () => void (win.onScreen = true),
    })),
    personInDaex: () => personInDaex,
    openInProjectWindow: (target) => {
      if (takesChat) opened.push(target);
      return takesChat;
    },
    onOpenKeys: () => undefined,
    log: () => undefined,
  });
});

const screen = (mode: ScreenControlMode, session = false): ScreenControlState => ({
  supported: true, choice: mode, session: session && mode !== "off" ? mode : null, phase: null, problem: null, modes: ["teach", "assist", "drive"],
});
const inside = (bounds: Rect) => bounds.x >= AREA.x && bounds.y >= AREA.y
  && bounds.x + bounds.width <= AREA.x + AREA.width && bounds.y + bounds.height <= AREA.y + AREA.height;

describe("popped-out chat windows", () => {
  it("gives a chat one window, and brings that one forward the second time", () => {
    expect(controller.open(chat("a"))).toBe("opened");
    windows[0]!.events.onReady(1);
    expect(controller.open(chat("a"))).toBe("focused");
    expect(controller.open(chat("b"))).toBe("opened");
    expect(controller.openKeys()).toEqual(["chat:a", "chat:b"]);
    expect(windows[0]!.log).toEqual(["focus", "focus"]);
  });

  it("collapses to the bar and back to the same place, on screen at each edge and zoom", () => {
    for (const zoom of [1, 1.25]) {
      for (const y of [25, 300, 420]) {
        controller.open(chat(`${zoom}-${y}`), { zoom });
        const win = windows.at(-1)!;
        win.events.onReady(zoom);
        const before = { x: 900, y, width: 420 * zoom, height: 360 * zoom };
        win.bounds = before;
        controller.setSize(win.id, "bar");
        expect(win.bounds).toMatchObject({ x: 900, width: before.width, height: 84 * zoom });
        expect(inside(win.bounds)).toBe(true);
        // The bar grows for its own menu, and stays on screen.
        controller.setBarHeight(win.id, 320);
        expect(win.bounds.height).toBe(320 * zoom);
        expect(inside(win.bounds)).toBe(true);
        controller.setBarHeight(win.id, 84);
        controller.setSize(win.id, "chat");
        expect(win.bounds).toEqual(before);
      }
    }
  });

  it("docks on the exact chat and closes; with no window to take it, it stays", () => {
    controller.open(chat("a"));
    const win = windows[0]!;
    takesChat = false;
    expect(controller.dock(win.id)).toBe(false);
    expect(win.gone).toBe(false);
    takesChat = true;
    expect(controller.dock(win.id)).toBe(true);
    expect(win.gone).toBe(true);
    expect(controller.openKeys()).toEqual([]);
    expect(popoutDockOpen(opened[0]!)).toMatchObject({ kind: "chat", sessionId: "a", laneId: "lane-1", projectKey: "local:/p" });
  });
});

describe("a Scout that takes the person's screen", () => {
  it("pops out, and moves DAEX out of the way only after its window shows", () => {
    // A brain that kept the pick over a restart of DAEX: the person turned nothing on now.
    controller.screenChanged({ botId: SCOUT, state: screen("drive") });
    expect(windows).toHaveLength(0);
    controller.screenChanged({ botId: SCOUT, state: screen("drive"), turnedOn: true });
    expect(windows[0]!.target).toMatchObject({ kind: "scout", botId: SCOUT });
    expect(main[0]!.onScreen).toBe(true);
    windows[0]!.events.onReady(1);
    expect(windows[0]!.log).toEqual(["focus"]);
    expect(main[0]!.onScreen).toBe(false);
    // Another mode is not another start: a DAEX window that the person opened again stays.
    main[0]!.onScreen = true;
    controller.screenChanged({ botId: SCOUT, state: screen("teach", true) });
    controller.screenChanged({ botId: SCOUT, state: screen("assist", true) });
    expect(windows).toHaveLength(1);
  });

  it("brings back on dock the windows that it moved, and no window that the person minimized", () => {
    main.push({ id: 2, onScreen: false, covers: false });
    controller.screenChanged({ botId: SCOUT, state: screen("assist"), turnedOn: true });
    windows[0]!.events.onReady(1);
    expect(controller.dock(windows[0]!.id)).toBe(true);
    expect(main.map((win) => win.onScreen)).toEqual([true, false]);
    expect(popoutDockOpen(opened[0]!)).toMatchObject({ kind: "route", route: `/bots/${SCOUT}` });
  });

  it("leaves the keyboard with the app that the person types in", () => {
    personInDaex = false;
    controller.screenChanged({ botId: SCOUT, state: { ...screen("off", false), choice: null, session: "teach" } });
    windows[0]!.events.onReady(1);
    expect(windows[0]!.log).toEqual(["show"]);
  });
});
