import { beforeEach, describe, expect, it } from "vitest";
import type { PopoutTarget } from "../../../shared/popout";
import type { BotId } from "../../../shared/types/bots";
import type { ScreenControlMode, ScreenControlState } from "../../../shared/types/screenControl";
import { createPopoutController, type PopoutController, type PopoutEvents, type Rect } from "./popoutWindowController";

/** The windows of a 1440x900 display with a 25 px menu bar. */
const AREA: Rect = { x: 0, y: 25, width: 1440, height: 875 };
const SCOUT = "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa" as BotId;

type FakeWindow = { id: number; target: PopoutTarget; bounds: Rect; gone: boolean; events: PopoutEvents };
type MainWindow = { id: number; onScreen: boolean; covers: boolean };

let windows: FakeWindow[];
let main: MainWindow[];
let takesChat: boolean;
let controller: PopoutController;

beforeEach(() => {
  windows = [];
  main = [{ id: 1, onScreen: true, covers: true }];
  takesChat = true;
  controller = createPopoutController({
    create: (target, bounds, _limits, events) => {
      const win: FakeWindow = { id: 100 + windows.length, target, bounds, gone: false, events };
      windows.push(win);
      return {
        windowId: win.id,
        webContentsId: win.id,
        isDestroyed: () => win.gone,
        bounds: () => win.bounds,
        show: () => undefined,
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
    personInDaex: () => true,
    openInProjectWindow: () => takesChat,
    onOpenKeys: () => undefined,
    log: () => undefined,
  });
});

const screen = (mode: ScreenControlMode): ScreenControlState => ({
  supported: true, choice: mode, session: null, phase: null, problem: null, modes: ["teach", "assist", "drive"],
});

describe("a Scout that takes the person's screen", () => {
  it("moves DAEX out of the way only after its window shows, and brings back only what it moved", () => {
    main.push({ id: 2, onScreen: false, covers: false });
    // A brain that kept the pick over a restart of DAEX: the person turned nothing on now.
    controller.screenChanged({ botId: SCOUT, state: screen("drive") });
    expect(windows).toHaveLength(0);
    controller.screenChanged({ botId: SCOUT, state: screen("drive"), turnedOn: true });
    expect(windows[0]!.target).toMatchObject({ kind: "scout", botId: SCOUT });
    expect(main[0]!.onScreen).toBe(true);
    windows[0]!.events.onReady(1);
    expect(main[0]!.onScreen).toBe(false);
    // With no window to take the chat, it stays open.
    takesChat = false;
    expect(controller.dock(windows[0]!.id)).toBe(false);
    expect(windows[0]!.gone).toBe(false);
    takesChat = true;
    expect(controller.dock(windows[0]!.id)).toBe(true);
    expect(windows[0]!.gone).toBe(true);
    // The person minimized the second one: it stays so.
    expect(main.map((win) => win.onScreen)).toEqual([true, false]);
  });
});
