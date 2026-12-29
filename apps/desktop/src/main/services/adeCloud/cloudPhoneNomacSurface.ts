/**
 * The two ways this desktop shows a cloud iPhone that only has a web page
 * (NoMac's control page; `cloudPhoneView.ts` names them):
 *
 * - native: the page in a view of its own, laid exactly over the pane's flat
 *   screen. Chromium draws it and gives it the person's touches and keys.
 * - texture: the page in a hidden window that paints into GPU textures. Each
 *   one is lent to the pane's renderer as a `VideoFrame`, so a frame is never
 *   read back to memory, compressed or sent as bytes.
 *
 * Both pages are strangers: sandboxed, in memory only, no permissions, no
 * downloads, no new windows. Their URL is a credential and is never logged.
 */

import {
  app,
  BrowserWindow,
  session,
  sharedTexture,
  WebContentsView,
  type OffscreenSharedTexture,
  type Session,
  type WebContents,
} from "electron";

import type { CloudPhoneFrameCrop, CloudPhoneViewBounds, CloudPhoneViewDeviceFamily } from "../../../shared/types/cloudPhoneView";

export type CloudPhoneSurface = {
  kind: "native" | "texture";
  contents: WebContents;
  setHidden: (hidden: boolean) => void;
  /** `native` only: the phone is drawn, so the page may be seen. */
  reveal: () => void;
  /** `native` only. */
  setBounds: (bounds: CloudPhoneViewBounds) => void;
  /** `texture` only: where the phone is in the page. No frame goes out before the first one. */
  setCrop: (crop: CloudPhoneFrameCrop) => void;
  destroy: () => void;
};

/** In memory (no `persist:`): a viewer token is a credential, and nothing about the page may outlive the view. */
const PARTITION = "cloud-phone-view";

let hardened: Session | null = null;
function phoneSession(): Session {
  const current = session.fromPartition(PARTITION);
  if (hardened !== current) {
    hardened = current;
    // Electron grants whatever a page asks for unless someone answers.
    const allowed = (permission: string) => permission === "clipboard-sanitized-write";
    current.setPermissionRequestHandler((_contents, permission, answer) => answer(allowed(permission)));
    current.setPermissionCheckHandler((_contents, permission) => allowed(permission));
    current.on("will-download", (event) => event.preventDefault());
  }
  return current;
}

let forgetting: Promise<void> = Promise.resolve();
/** The last view closed: the pages' cookies and storage go now, not when the app quits. */
export function forgetCloudPhonePages(): void {
  if (hardened) forgetting = hardened.clearStorageData().catch(() => {});
}

/** The next view opens after this, so what it stores is not cleared with the last one's. */
export function cloudPhonePagesForgotten(): Promise<void> {
  return forgetting;
}

function pagePreferences() {
  return {
    session: phoneSession(),
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    webSecurity: true,
  } as const;
}

/** The hidden windows that paint phones: never a DAEX window. */
const phoneWindows = new WeakSet<BrowserWindow>();

/**
 * True for a window that only paints a cloud iPhone offscreen. `main.ts`
 * leaves these out wherever it counts or picks DAEX's own windows.
 */
export function isCloudPhoneViewWindow(win: BrowserWindow): boolean {
  return phoneWindows.has(win);
}

/** The flat screen's corner, as the pane draws it for every other device. */
const SCREEN_CORNER_RADIUS = 10;
/**
 * How much of a waiting view stays inside the window's bottom right corner.
 * Chromium hides a page with nothing inside, and a hidden page stops drawing.
 * This much is cut away by the view's own rounded corner, so nobody sees it.
 */
const PARKED_PIXELS = 2;

/** `bounds` cut to the window's content area; null when nothing is left to show. */
export function clampSurfaceBounds(
  bounds: CloudPhoneViewBounds,
  content: { width: number; height: number },
): { x: number; y: number; width: number; height: number } | null {
  const left = Math.max(0, Math.round(bounds.x));
  const top = Math.max(0, Math.round(bounds.y));
  const right = Math.min(content.width, Math.round(bounds.x + bounds.width));
  const bottom = Math.min(content.height, Math.round(bounds.y + bounds.height));
  return right - left >= 1 && bottom - top >= 1 ? { x: left, y: top, width: right - left, height: bottom - top } : null;
}

/**
 * The page over the pane, in the window of the renderer that asked. Null when
 * that renderer has no window.
 *
 * While the page loads, or a menu covers the screen, the view waits past the
 * window's corner (`PARKED_PIXELS`) instead of being hidden, because only a
 * page that draws can say it is ready, or give the still a menu opens over. A
 * pane nobody sees does hide it, to stop its work: the page keeps its picture
 * and draws again as soon as it is shown.
 */
export function createNativePhoneSurface(args: {
  sender: WebContents;
  /** The view's size until the pane says where it goes. */
  points: { width: number; height: number };
  onActivity: () => void;
}): CloudPhoneSurface | null {
  const owner = BrowserWindow.fromWebContents(args.sender);
  if (!owner || owner.isDestroyed()) return null;
  const view = new WebContentsView({ webPreferences: pagePreferences() });
  view.setBackgroundColor("#000000");
  view.setBorderRadius(SCREEN_CORNER_RADIUS);
  view.setVisible(false);
  owner.contentView.addChildView(view);
  const contents = view.webContents;
  let hidden = false;
  let revealed = false;
  let wanted: CloudPhoneViewBounds | null = null;
  let destroyed = false;

  contents.on("input-event", (_event, input) => {
    if (input.type === "mouseDown" || input.type === "mouseWheel" || input.type === "rawKeyDown" || input.type === "touchStart") {
      args.onActivity();
    }
  });

  const place = () => {
    if (destroyed || owner.isDestroyed() || contents.isDestroyed()) return;
    const [width = 0, height = 0] = owner.getContentSize();
    const rect = revealed && !hidden && wanted?.visible ? clampSurfaceBounds(wanted, { width, height }) : null;
    // Keys must not go on to a page nobody sees.
    if (!rect && contents.isFocused() && !args.sender.isDestroyed()) args.sender.focus();
    const size = wanted && wanted.width >= 1 && wanted.height >= 1 ? wanted : args.points;
    view.setBounds(rect ?? { x: width - PARKED_PIXELS, y: height - PARKED_PIXELS, width: Math.round(size.width), height: Math.round(size.height) });
    view.setVisible(!hidden);
  };
  place();

  return {
    kind: "native",
    contents,
    setHidden(next) {
      hidden = next;
      place();
    },
    reveal() {
      revealed = true;
      place();
    },
    setBounds(bounds) {
      wanted = bounds;
      place();
    },
    setCrop: () => {},
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (!owner.isDestroyed()) {
        if (!contents.isDestroyed() && contents.isFocused() && !args.sender.isDestroyed()) args.sender.focus();
        owner.contentView.removeChildView(view);
      }
      // A view's page does not close with its window or its view.
      if (!contents.isDestroyed()) contents.close();
    },
  };
}

/**
 * The hidden page's layout in CSS pixels, painted at `PAINT_SCALE`. Chromium
 * may make the window shorter than this to fit the display, so nothing here
 * assumes the size: the crop is a fraction of whatever was painted.
 */
const PAGE_SIZE: Record<CloudPhoneViewDeviceFamily, { width: number; height: number }> = {
  iphone: { width: 603, height: 1311 },
  ipad: { width: 1001, height: 1452 },
};
const PAINT_SCALE = 2;
const PAINT_FPS = 60;
/** Frames on their way to the pane at once. Newer ones are skipped, not queued. */
const MAX_SENDING = 2;
/** Textures the pane still holds. The painter has only a few, and stalls without a free one. */
const MAX_HELD = 4;
/** Paints or sends in a row that failed before the pane is told to stop waiting for GPU frames. */
const FAILURES_BEFORE_UNAVAILABLE = 5;

export function createTexturePhoneSurface(args: {
  viewId: string;
  sender: WebContents;
  deviceFamily: CloudPhoneViewDeviceFamily;
  onFirstFrame: () => void;
  /** This computer paints no GPU frames, or they cannot reach the pane. */
  onUnavailable: () => void;
}): CloudPhoneSurface | null {
  if (!app.isHardwareAccelerationEnabled()) return null;
  const { sender } = args;
  const window = new BrowserWindow({
    show: false,
    frame: false,
    ...PAGE_SIZE[args.deviceFamily],
    webPreferences: { ...pagePreferences(), offscreen: { useSharedTexture: true, deviceScaleFactor: PAINT_SCALE } },
  });
  phoneWindows.add(window);
  const contents = window.webContents;
  contents.setFrameRate(PAINT_FPS);
  let crop: CloudPhoneFrameCrop | null = null;
  let hidden = false;
  let destroyed = false;
  let sending = 0;
  let held = 0;
  let failures = 0;
  let sentOne = false;

  const failed = () => {
    failures += 1;
    if (failures === FAILURES_BEFORE_UNAVAILABLE && !destroyed) args.onUnavailable();
  };

  const lend = async (texture: OffscreenSharedTexture): Promise<void> => {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      held -= 1;
      texture.release();
    };
    held += 1;
    let imported: ReturnType<typeof sharedTexture.importSharedTexture>;
    try {
      // The whole texture, never a `visibleRect`: one that reaches past the
      // painted size crashes the renderer it is sent to. The pane crops.
      imported = sharedTexture.importSharedTexture({ textureInfo: texture.textureInfo, allReferencesReleased: release });
    } catch {
      release();
      failed();
      return;
    }
    sending += 1;
    try {
      await sharedTexture.sendSharedTexture({ frame: sender.mainFrame, importedSharedTexture: imported }, { viewId: args.viewId, crop });
      failures = 0;
      if (!sentOne && !destroyed) {
        sentOne = true;
        args.onFirstFrame();
      }
    } catch {
      failed();
    } finally {
      sending -= 1;
      imported.release();
    }
  };

  contents.on("paint", (details) => {
    const texture = details.texture;
    if (!texture) {
      // Painted in memory: there is no GPU to share a frame of.
      failed();
      return;
    }
    if (destroyed || hidden || !crop || sending >= MAX_SENDING || held >= MAX_HELD || sender.isDestroyed()) {
      texture.release();
      return;
    }
    void lend(texture);
  });

  return {
    kind: "texture",
    contents,
    setHidden(next) {
      if (hidden === next || destroyed || contents.isDestroyed()) return;
      hidden = next;
      if (next) contents.stopPainting();
      else {
        contents.startPainting();
        contents.invalidate();
      }
    },
    reveal: () => {},
    setBounds: () => {},
    setCrop(next) {
      const first = crop === null;
      crop = next;
      // A still page paints nothing by itself: ask for the first frame.
      if (first && !destroyed && !contents.isDestroyed()) contents.invalidate();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (!window.isDestroyed()) window.destroy();
    },
  };
}
