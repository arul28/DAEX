import { BrowserWindow, app, ipcMain, screen, type BrowserWindowConstructorOptions, type IpcMainEvent, type IpcMainInvokeEvent, type WebPreferences } from "electron";
import { IPC } from "../../../shared/ipc";
import { popoutDockOpen, readPopoutTarget, type PopoutTarget, type PopoutWindowState } from "../../../shared/popout";
import { readQuickPromptOpenInMain } from "../../../shared/quickPrompt";
import type { ScreenControlEvent } from "../../../shared/types/screenControl";
import { createTrustedIpcHandle } from "../ipc/trustedRendererSender";
import type { Logger } from "../logging/logger";
import type { ProjectWindowOpener } from "../quickPrompt/projectWindowOpener";
import { createPopoutWindow } from "./popoutWindow";
import { createPopoutController, type TuckableWindow } from "./popoutWindowController";

/** A window over this part of its display hides what a Scout would work on. */
const COVERS_PART = 0.5;

/** The full-screen windows on their way out, to minimize after it. */
const leavingFullScreen = new WeakMap<BrowserWindow, () => void>();

/** A project window that a Scout's session can put out of the way and bring back. */
function tuckable(win: BrowserWindow): TuckableWindow {
  const onScreen = win.isVisible() && !win.isMinimized();
  const bounds = win.getBounds();
  const { workArea } = screen.getDisplayMatching(bounds);
  return {
    id: win.id,
    onScreen,
    covers: win.isFullScreen() || (bounds.width * bounds.height) / Math.max(1, workArea.width * workArea.height) >= COVERS_PART,
    tuck: () => {
      // A full-screen window on a Mac cannot minimize.
      if (process.platform === "darwin" && win.isFullScreen()) {
        const minimize = () => {
          leavingFullScreen.delete(win);
          if (!win.isDestroyed()) win.minimize();
        };
        leavingFullScreen.set(win, minimize);
        win.once("leave-full-screen", minimize);
        win.setFullScreen(false);
        return;
      }
      win.minimize();
    },
    untuck: () => {
      if (win.isDestroyed()) return;
      const minimize = leavingFullScreen.get(win);
      if (minimize) {
        leavingFullScreen.delete(win);
        win.removeListener("leave-full-screen", minimize);
      }
      if (win.isMinimized()) win.restore();
    },
  };
}

/**
 * Pop-out chats in main: the windows, what a project window and a popped-out
 * one may ask, and a Scout's screen control. Nothing exists before the first
 * one opens.
 */
export function registerPopout(args: {
  logger: Logger;
  url: () => string;
  webPreferences: () => WebPreferences;
  icon: () => BrowserWindowConstructorOptions["icon"];
  decorate: (win: BrowserWindow) => void;
  projectWindows: () => BrowserWindow[];
  /** The window's session becomes a copy of the project window's that shows this project, else of the one in use. */
  bindSession: (windowId: number, projectKey: string | null) => void;
  releaseSession: (windowId: number) => void;
  opener: ProjectWindowOpener;
}): { screenChanged: (event: ScreenControlEvent) => void } {
  const { logger } = args;
  const log = (event: string, fields: Record<string, unknown>): void => logger.info(event, fields);

  const sendKeys = (keys: string[]): void => {
    for (const win of args.projectWindows()) {
      try {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(IPC.popoutOpenKeys, keys);
      } catch {
        // A closing window has nothing to show it in.
      }
    }
  };

  const openInProjectWindow = (target: PopoutTarget): boolean => {
    const open = popoutDockOpen(target);
    const projectOf = (key: string) => (target.kind === "chat" && target.pin.key === key ? target.pin : null);
    return args.opener.open(open, projectOf);
  };

  const controller = createPopoutController({
    create: (target, bounds, limits, events) => {
      const handle = createPopoutWindow({
        platform: process.platform,
        url: args.url(),
        webPreferences: args.webPreferences(),
        icon: args.icon(),
        bounds,
        limits,
        decorate: args.decorate,
        logger,
        events: {
          onGone: () => {
            args.releaseSession(handle.windowId);
            readyBy.delete(handle.webContentsId);
            events.onGone();
          },
        },
      });
      readyBy.set(handle.webContentsId, events.onReady);
      args.bindSession(handle.windowId, target.kind === "chat" ? target.pin.key : null);
      return handle;
    },
    workArea: (near) => (near ? screen.getDisplayMatching(near) : screen.getDisplayNearestPoint(screen.getCursorScreenPoint())).workArea,
    projectWindows: () => args.projectWindows().filter((win) => !win.isDestroyed()).map(tuckable),
    personInDaex: () => BrowserWindow.getFocusedWindow() != null,
    openInProjectWindow,
    onOpenKeys: sendKeys,
    log,
  });
  const readyBy = new Map<number, (zoomFactor: number) => void>();

  // They go with the last project window, as the quick prompt does.
  app.on("browser-window-created", (_event, win) => {
    win.once("closed", () => setImmediate(() => {
      if (args.projectWindows().length === 0) controller.dispose();
    }));
  });

  // ── IPC: DAEX's own windows.
  const trustedHandle = createTrustedIpcHandle(logger);
  trustedHandle(IPC.popoutOpen, (_event, input: unknown) => {
    const raw = input && typeof input === "object" ? input as { target?: unknown; zoomFactor?: unknown } : {};
    const target = readPopoutTarget(raw.target);
    if (!target) return { ok: false };
    controller.open(target, { zoom: typeof raw.zoomFactor === "number" ? raw.zoomFactor : 1 });
    return { ok: true };
  });
  trustedHandle(IPC.popoutGetOpenKeys, () => controller.openKeys());

  // ── IPC: a popped-out window's own page, about itself.
  const fromPopout = (event: Pick<IpcMainInvokeEvent | IpcMainEvent, "sender">, channel: string): boolean => {
    if (controller.owns(event.sender.id)) return true;
    logger.warn("ipc.untrusted_sender", { channel });
    return false;
  };
  const popoutOn = (channel: string, listener: (webContentsId: number, input: unknown, more: unknown) => void): void => {
    ipcMain.on(channel, (event, input: unknown, more: unknown) => {
      if (fromPopout(event, channel)) listener(event.sender.id, input, more);
    });
  };
  ipcMain.handle(IPC.popoutGetState, (event): PopoutWindowState | null => controller.stateOf(event.sender.id));
  popoutOn(IPC.popoutReady, (id, zoomFactor) => readyBy.get(id)?.(typeof zoomFactor === "number" ? zoomFactor : 1));
  popoutOn(IPC.popoutSetSize, (id, size) => {
    if (size === "chat" || size === "bar") controller.setSize(id, size);
  });
  popoutOn(IPC.popoutSetBarHeight, (id, height, up) => {
    if (typeof height === "number") controller.setBarHeight(id, height, up === true);
  });
  popoutOn(IPC.popoutClose, (id) => controller.close(id));
  ipcMain.handle(IPC.popoutDock, (event) => ({ ok: fromPopout(event, IPC.popoutDock) && controller.dock(event.sender.id) }));
  ipcMain.handle(IPC.popoutOpenInMain, (event, input: unknown) => {
    if (!fromPopout(event, IPC.popoutOpenInMain)) throw new Error("Only a popped-out chat may ask.");
    const open = readQuickPromptOpenInMain(input);
    const target = controller.stateOf(event.sender.id)?.target;
    if (!open) return { ok: false };
    return { ok: args.opener.open(open, (key) => (target?.kind === "chat" && target.pin.key === key ? target.pin : null)) };
  });

  app.once("will-quit", () => controller.dispose());
  return { screenChanged: controller.screenChanged };
}
