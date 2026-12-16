import { BrowserWindow, type BrowserWindowConstructorOptions, type WebPreferences } from "electron";
import { BRAND } from "../../../shared/brand";
import type { PopoutWindowState } from "../../../shared/popout";
import { IPC } from "../../../shared/ipc";
import type { Logger } from "../logging/logger";
import type { PopoutEvents, PopoutHandle, Rect, SizeLimits } from "./popoutWindowController";

/**
 * A popped-out chat's window: a DAEX page with its own window session, as the
 * quick prompt's pop-up is. Never a project window (`projectWindows.ts`), so
 * main never picks it to show something in, and it does not keep DAEX running
 * after the last project window closes.
 */
const popoutWindows = new WeakSet<BrowserWindow>();

/** A page that does not answer its close is gone after this. */
const CLOSE_LIMIT_MS = 2_000;
/** The page has drawn its new shape after this. */
const SHAPE_DRAWN_MS = 80;

export function isPopoutWindow(win: BrowserWindow): boolean {
  return popoutWindows.has(win);
}

/**
 * Everything that differs by platform, in one place.
 *
 * - macOS: a panel over every Space, full-screen ones too. A click in it does
 *   not bring DAEX's other windows forward.
 * - Windows and Linux: an ordinary window that stays on top, with its own
 *   taskbar button, so it can be found again.
 *
 * Without a frame and see-through: the page draws the round shape of each
 * size (`popout.css`), and nothing shows outside it. On a Mac the system's
 * shadow follows that shape (`invalidateShadow` after each change of it).
 * Elsewhere the system's shadow and corners follow the window's rectangle, so
 * the window has neither, and the page's hairline is its edge.
 */
export function popoutWindowOptions(platform: NodeJS.Platform): BrowserWindowConstructorOptions {
  return {
    show: false,
    frame: false,
    resizable: true,
    movable: true,
    minimizable: platform !== "darwin",
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    title: BRAND.NAME,
    transparent: true,
    backgroundColor: "#00000000",
    roundedCorners: platform === "darwin",
    hasShadow: platform === "darwin",
    ...(platform === "darwin" ? { type: "panel" } : {}),
  };
}

export function createPopoutWindow(args: {
  platform: NodeJS.Platform;
  url: string;
  webPreferences: WebPreferences;
  icon?: BrowserWindowConstructorOptions["icon"];
  bounds: Rect;
  limits: SizeLimits;
  events: Pick<PopoutEvents, "onGone">;
  decorate?: (win: BrowserWindow) => void;
  logger: Pick<Logger, "info" | "warn">;
}): PopoutHandle & { readonly window: BrowserWindow } {
  const { platform, logger } = args;
  const mac = platform === "darwin";
  const win = new BrowserWindow({
    ...popoutWindowOptions(platform),
    ...(args.icon && !mac ? { icon: args.icon } : {}),
    ...args.bounds,
    minWidth: args.limits.minWidth,
    minHeight: args.limits.minHeight,
    webPreferences: {
      ...args.webPreferences,
      webviewTag: false,
      // A call and a reply go on while another app covers it.
      backgroundThrottling: false,
    },
  });
  popoutWindows.add(win);
  win.setAlwaysOnTop(true, "floating");
  if (mac) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  win.setMenuBarVisibility(false);
  args.decorate?.(win);

  // Its own page only: any other navigation, window or web view is refused.
  const ownPage = args.url.split("#")[0];
  win.webContents.on("will-navigate", (event, url) => {
    if (url.split("#")[0] === ownPage) return;
    event.preventDefault();
    logger.info("popout.navigation_refused", {});
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());

  let gone = false;
  const onGone = (): void => {
    if (gone) return;
    gone = true;
    args.events.onGone();
  };
  win.webContents.on("render-process-gone", (_event, details) => {
    logger.warn("popout.renderer_gone", { reason: details.reason });
    onGone();
    if (!win.isDestroyed()) win.destroy();
  });
  win.once("closed", onGone);
  void win.loadURL(args.url).catch((error: unknown) => {
    logger.warn("popout.load_failed", { error: error instanceof Error ? error.message : String(error) });
    if (!win.isDestroyed()) win.destroy();
  });

  // The shadow is a picture of the last shape until told, and the page draws the next one a moment later.
  const reshape = (): void => {
    if (!mac) return;
    setTimeout(() => {
      if (!win.isDestroyed()) win.invalidateShadow();
    }, SHAPE_DRAWN_MS).unref();
  };
  win.on("resize", reshape);

  const webContentsId = win.webContents.id;
  const windowId = win.id;
  return {
    window: win,
    windowId,
    webContentsId,
    isDestroyed: () => win.isDestroyed() || win.webContents.isDestroyed(),
    bounds: () => win.getBounds(),
    show({ focus }) {
      if (win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      if (mac || !focus) win.showInactive();
      else win.show();
      reshape();
      if (!focus) return;
      win.focus();
      win.webContents.focus();
    },
    setBounds(bounds, limits) {
      if (win.isDestroyed()) return;
      // The old limits go first, or they refuse the new size.
      win.setMinimumSize(1, 1);
      win.setMaximumSize(10_000, 10_000);
      win.setBounds(bounds);
      win.setMinimumSize(limits.minWidth, limits.minHeight);
      if (limits.maxHeight != null) win.setMaximumSize(10_000, limits.maxHeight);
    },
    sendState(state: PopoutWindowState) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(IPC.popoutState, state);
    },
    close() {
      if (win.isDestroyed()) return;
      // A close, not a destroy: the page saves its draft and ends its call on the way out.
      win.close();
      setTimeout(() => {
        if (!win.isDestroyed()) win.destroy();
      }, CLOSE_LIMIT_MS).unref();
    },
  };
}
