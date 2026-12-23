import { BaseWindow, app, screen } from "electron";
import type { BrowserWindow, WebContentsView } from "electron";

/**
 * Draws browser pages while the DAEX window can't.
 *
 * A page is drawn by the window that holds it. In a minimized or hidden window it keeps its last picture until it
 * changes size or loads another site; from then on it draws nothing, and every screenshot of an agent that works in
 * the background times out. So a page an agent or a viewer uses moves in here until the DAEX window is back.
 *
 * The window is fully transparent, takes no clicks and no focus, and has no taskbar entry. It exists only while it
 * holds a page: an open window would keep the app from quitting with its last real window (`window-all-closed`).
 */
export type StandInWindow = {
  /** False on Linux: `opacity` does nothing there, so the person would see this window. */
  supported: boolean;
  /** Move `view` from its window in here, at this size. False when that failed: the page is then still where it was. */
  place: (view: WebContentsView, from: BrowserWindow, size: { width: number; height: number }) => boolean;
  holds: (view: WebContentsView | null | undefined) => boolean;
  /** The app was hidden or came back since the last `place`: the pages in here need another one to draw. */
  stale: () => boolean;
  remove: (view: WebContentsView | null | undefined) => void;
  dispose: () => void;
};

export function createStandInWindow(onError: (error: unknown) => void): StandInWindow {
  let host: BaseWindow | null = null;
  let shown = false;

  const live = (): BaseWindow | null => (host && !host.isDestroyed() ? host : null);

  const dispose = (): void => {
    const current = live();
    host = null;
    shown = false;
    if (!current) return;
    // The pages belong to their tabs, not to this window.
    for (const view of [...current.contentView.children]) current.contentView.removeChildView(view);
    current.destroy();
  };

  /**
   * On macOS, showing any window brings a hidden app (Cmd+H) back on screen. There the window is never shown: a page
   * in it draws no animation, but it answers a DevTools screenshot, which one in a hidden window does not.
   */
  const appIsHidden = (): boolean => process.platform === "darwin" && app.isHidden?.() === true;

  const open = (size: { width: number; height: number }): BaseWindow => {
    const hidden = appIsHidden();
    const current = live();
    // Shown once and then hidden with the app: it draws nothing any more, and only a new one does.
    if (current && !(shown && hidden)) return current;
    const views = current ? [...current.contentView.children] : [];
    const { x, y } = screen.getPrimaryDisplay().workArea;
    const next = new BaseWindow({
      x, y, width: size.width, height: size.height,
      show: false, opacity: 0, frame: false, hasShadow: false, focusable: false, skipTaskbar: true,
      resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
    });
    next.setIgnoreMouseEvents(true);
    if (process.platform === "darwin") {
      next.excludedFromShownWindowsMenu = true;
      next.setHiddenInMissionControl(true);
    }
    dispose();
    host = next;
    for (const view of views) next.contentView.addChildView(view);
    return next;
  };

  return {
    supported: process.platform === "darwin" || process.platform === "win32",
    place: (view, from, size) => {
      try {
        const window = open(size);
        if (!window.contentView.children.includes(view)) {
          from.contentView.removeChildView(view);
          window.contentView.addChildView(view);
        }
        view.setBounds({ x: 0, y: 0, width: size.width, height: size.height });
        if (!shown && !appIsHidden()) {
          window.showInactive();
          shown = true;
        }
        return true;
      } catch (error) {
        onError(error);
        return false;
      }
    },
    holds: (view) => Boolean(view && live()?.contentView.children.includes(view)),
    stale: () => live() != null && shown === appIsHidden(),
    remove: (view) => {
      const current = live();
      if (!current || !view || !current.contentView.children.includes(view)) return;
      current.contentView.removeChildView(view);
      if (current.contentView.children.length === 0) dispose();
    },
    dispose,
  };
}
