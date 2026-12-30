/**
 * The cloud iPhones this desktop shows through their page.
 *
 * NoMac's control link opens a page that paints the running phone into one
 * canvas and takes mouse input. This host keeps one page per open view, on
 * either surface (`cloudPhoneNomacSurface.ts`): over the pane's flat screen, or
 * painted offscreen for the 3D body. It takes control, watches for the phone's
 * end, and for the offscreen one finds the canvas and passes input on. DAEX's
 * own viewer page (`/cloud/phone/viewer`, the same canvas, "Home" button and
 * "not running" text) works here too, for a stream the pane cannot play itself.
 *
 * The canvas is measured, never assumed: the page moves its phone up once the
 * viewer takes control. Input for the offscreen page travels in DEVICE POINTS
 * (the phone's own coordinate space) and is mapped through the current rect.
 * Links carry a viewer token and are credentials: none is ever logged.
 */

import { randomUUID } from "node:crypto";
import { app, type WebContents } from "electron";

import { IPC } from "../../../shared/ipc";
import type {
  CloudPhoneViewBounds,
  CloudPhoneViewDeviceFamily,
  CloudPhoneViewInputArgs,
  CloudPhoneViewKeyArgs,
  CloudPhoneViewOpenArgs,
  CloudPhoneViewOpenResult,
  CloudPhoneViewScrollArgs,
  CloudPhoneViewState,
  CloudPhoneViewStateEvent,
} from "../../../shared/types/cloudPhoneView";
import { isCloudPhonePage, readCloudPhoneViewUrl } from "../../../shared/cloudPhoneViewer";
import { CLOUD_PHONE_MODELS } from "../../../shared/cloudPhone";
import { BRAND } from "../../../shared/brand";
import type { Logger } from "../logging/logger";
import {
  createNativePhoneSurface,
  createTexturePhoneSurface,
  forgetCloudPhonePages,
  type CloudPhoneSurface,
} from "./cloudPhoneNomacSurface";

type Point = { width: number; height: number };

/** The canvas's CSS rect, plus the viewport it was measured in. */
type CanvasMeasure = {
  x: number;
  y: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
};

type View = {
  id: string;
  surface: CloudPhoneSurface;
  /** The renderer that opened this view; frames and states go only to it. */
  sender: WebContents;
  /** Undoes the listeners on `sender`, so re-opening views does not stack them. */
  releaseSender: () => void;
  /** The screen in points, which input arrives in. */
  points: Point;
  /** True when showing NoMac's own control page, which scrolls via pointer drags rather than DOM wheel events. */
  isNomac: boolean;
  /** Input goes through the page's own debugger (`Input.dispatch*`, CSS pixels) once it is attached. */
  debuggerAttached: boolean;
  /** A press is down: moves carry the left button. */
  pressed: boolean;
  /** Active coalesced pointer-drag gesture synthesized from wheel events on NoMac's page. */
  wheelDrag: { x: number; y: number; timer: NodeJS.Timeout | null } | null;
  /** Sub-pixel wheel deltas accumulated before reaching 1 px of movement (avoids phantom taps without dropping slow trackpad scrolls). */
  wheelPending: { dx: number; dy: number; timer: NodeJS.Timeout | null } | null;
  /** Null until the page's canvas has been measured. */
  canvas: CanvasMeasure | null;
  /** When the canvas was first seen, and whether the page has drawn the phone in it. */
  canvasSince: number | null;
  drew: boolean;
  /** `texture`: a frame has reached the pane. */
  sentFrame: boolean;
  probing: boolean;
  hidden: boolean;
  closed: boolean;
  state: CloudPhoneViewState | null;
  lastActivityAt: number;
  timers: Set<NodeJS.Timeout>;
};

export type CloudPhoneViewHost = {
  open: (args: CloudPhoneViewOpenArgs & { sender: WebContents }) => CloudPhoneViewOpenResult;
  close: (args: { viewId: string }) => void;
  input: (args: CloudPhoneViewInputArgs) => void;
  scroll: (args: CloudPhoneViewScrollArgs) => void;
  key: (args: CloudPhoneViewKeyArgs) => void;
  home: (args: { viewId: string }) => void;
  setHidden: (args: { viewId: string; hidden: boolean }) => void;
  setBounds: (args: { viewId: string; bounds: CloudPhoneViewBounds }) => void;
  still: (args: { viewId: string }) => Promise<string | null>;
  /** The renderer a view belongs to: no other one may drive it. */
  owns: (sender: WebContents, viewId: string) => boolean;
  /** App quit: no page outlives DAEX. */
  closeAll: () => void;
};

/** The phone's own coordinate space when the opener names none (`CLOUD_PHONE_MODELS`). */
const DEVICE_POINTS: Record<CloudPhoneViewDeviceFamily, Point> = {
  iphone: CLOUD_PHONE_MODELS.iphone.points,
  ipad: CLOUD_PHONE_MODELS.ipad.points,
};

const CONTROL_RETRY_MS = 500;
const CONTROL_ATTEMPTS = 20;
/** The page is read often until the phone shows, then to follow its layout and see the phone end. */
const PROBE_LOADING_MS = 250;
const PROBE_LIVE_MS = 2_000;
/** A page whose canvas is there this long is shown as it is: it may be saying why there is no picture. */
const DRAW_WAIT_MS = 8_000;
const ACTIVITY_EVERY_MS = 1_000;

/** One read of the page: where the phone is, whether it is drawn, and whether it ended. */
const PROBE_JS = `(() => {
  const canvas = document.querySelector("canvas");
  const video = document.querySelector("video");
  const status = document.querySelector("[role=status]");
  const rect = canvas ? canvas.getBoundingClientRect() : null;
  const blank = !canvas || canvas.width <= 1 || (canvas.width === 300 && canvas.height === 150);
  return {
    ended: /not running|ended|stopped/i.test(document.body ? document.body.innerText : ""),
    drew: video ? video.readyState >= 2 && video.videoWidth > 0 : !blank && !(status && status.textContent.trim()),
    canvas: rect && rect.width > 0 && rect.height > 0 ? {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    } : null,
  };
})()`;

/** Clicks the control button, or reports that the viewer already has control. */
const TAKE_CONTROL_JS = `(() => {
  const buttons = Array.from(document.querySelectorAll("button"));
  const text = (button) => (button.textContent || "").trim().toLowerCase();
  const control = buttons.find((button) => text(button) === "take control");
  if (control) { control.click(); return "clicked"; }
  if (buttons.some((button) => text(button) === "let go")) return "controlled";
  return "missing";
})()`;

const PRESS_HOME_JS = `(() => {
  const button = Array.from(document.querySelectorAll("button"))
    .find((element) => (element.textContent || "").trim().toLowerCase() === "home");
  if (!button) return false;
  button.click();
  return true;
})()`;

/** A swipe up from the bottom edge, for a page with no Home button: where, as a fraction of the screen, and when. */
const HOME_SWIPE = { fromY: 0.995, toY: 0.45, steps: 8, stepMs: 16 } as const;

/** NoMac's bare phone, with no page around it (`embed=1`), as DAEX Web frames it. DAEX's own page is bare already. */
function barePageUrl(url: string): string {
  const parsed = new URL(url);
  if (parsed.hostname !== "nomac.app") return url;
  parsed.searchParams.set("embed", "1");
  return parsed.toString();
}

/** A point size the renderer sent, when it is a sane one. */
function readPoints(raw: unknown): Point | null {
  if (!raw || typeof raw !== "object") return null;
  const { width, height } = raw as Record<string, unknown>;
  return typeof width === "number" && typeof height === "number" && width >= 100 && width <= 4000 && height >= 100 && height <= 4000
    ? { width, height }
    : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function readMeasure(raw: unknown): CanvasMeasure | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const numbers = ["x", "y", "width", "height", "viewportWidth", "viewportHeight"] as const;
  for (const key of numbers) {
    if (typeof record[key] !== "number" || !Number.isFinite(record[key])) return null;
  }
  const measure = record as CanvasMeasure;
  return measure.width > 0 && measure.height > 0 && measure.viewportWidth > 0 && measure.viewportHeight > 0
    ? measure
    : null;
}

/** The canvas as fractions of the painted page, cut to what was painted. Null when none of it was. */
export function canvasCrop(measure: CanvasMeasure): { x: number; y: number; width: number; height: number } | null {
  const left = clamp(measure.x / measure.viewportWidth, 0, 1);
  const top = clamp(measure.y / measure.viewportHeight, 0, 1);
  const right = clamp((measure.x + measure.width) / measure.viewportWidth, 0, 1);
  const bottom = clamp((measure.y + measure.height) / measure.viewportHeight, 0, 1);
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
}

export function createCloudPhoneViewHost(args: { logger: Logger }): CloudPhoneViewHost {
  const { logger } = args;
  const views = new Map<string, View>();
  const pageRules = () => ({ allowLoopback: !app.isPackaged });

  const alive = (view: View): boolean => !view.closed && !view.surface.contents.isDestroyed();
  /** Not yet ended or failed: only then is its page worth reading, or showing. */
  const running = (view: View): boolean => view.state === "loading" || view.state === "live";
  const liveView = (viewId: string): View | null => {
    const view = views.get(viewId);
    return view && alive(view) ? view : null;
  };

  const clearTimers = (view: View): void => {
    for (const timer of view.timers) clearTimeout(timer);
    view.timers.clear();
    view.wheelDrag = null;
    view.wheelPending = null;
  };

  const schedule = (view: View, run: () => void, delayMs: number): NodeJS.Timeout => {
    const timer = setTimeout(() => {
      view.timers.delete(timer);
      if (alive(view)) run();
    }, delayMs);
    view.timers.add(timer);
    return timer;
  };

  const toSender = (view: View, channel: string, payload: unknown): void => {
    if (view.closed || view.sender.isDestroyed()) return;
    try {
      view.sender.send(channel, payload);
    } catch {
      // The renderer went away between the check and the send.
    }
  };

  const emitState = (view: View, state: CloudPhoneViewState, message?: string): void => {
    if (view.closed || view.state === state) return;
    view.state = state;
    const event: CloudPhoneViewStateEvent = { viewId: view.id, state, ...(message ? { message } : {}) };
    toSender(view, IPC.cloudPhoneViewState, event);
  };

  const dispose = (view: View): void => {
    if (view.closed) return;
    view.closed = true;
    clearTimers(view);
    views.delete(view.id);
    const { contents } = view.surface;
    if (view.debuggerAttached && !contents.isDestroyed()) {
      try { contents.debugger.detach(); } catch { /* already gone */ }
    }
    view.releaseSender();
    view.surface.destroy();
    if (views.size === 0) forgetCloudPhonePages();
  };

  const finish = (view: View, state: "ended" | "error" | "no_gpu_frames", message?: string): void => {
    if (view.closed || view.state === "error" || view.state === "ended" || view.state === "no_gpu_frames") return;
    if (state !== "ended") logger.warn("cloud.phone_view_failed", { viewId: view.id, surface: view.surface.kind, state, reason: message });
    emitState(view, state, message);
    clearTimers(view);
    view.surface.setHidden(true);
  };

  const settleLive = (view: View): void => {
    if (view.state !== "loading") return;
    const shown = view.drew || (view.canvasSince !== null && Date.now() - view.canvasSince >= DRAW_WAIT_MS);
    if (!shown || (view.surface.kind === "texture" && !view.sentFrame)) return;
    view.surface.reveal();
    emitState(view, "live");
  };

  /** Read the page, act on it, and read it again later. */
  const probe = (view: View): void => {
    if (!alive(view) || view.probing) return;
    view.probing = true;
    void view.surface.contents
      .executeJavaScript(PROBE_JS, false)
      .then((raw: unknown) => {
        if (!alive(view) || !raw || typeof raw !== "object") return;
        const read = raw as { ended?: unknown; drew?: unknown; canvas?: unknown };
        if (read.ended === true) {
          // NoMac's page says "The phone is not running any more" (also "ended" / "stopped" in other states).
          finish(view, "ended");
          return;
        }
        const canvas = readMeasure(read.canvas);
        if (canvas) {
          view.canvas = canvas;
          view.canvasSince ??= Date.now();
          view.drew ||= read.drew === true;
          const crop = canvasCrop(canvas);
          if (crop && (view.drew || Date.now() - view.canvasSince >= DRAW_WAIT_MS)) view.surface.setCrop(crop);
        }
        settleLive(view);
      })
      .catch(() => {
        // The page is between documents: the next read finds it.
      })
      .finally(() => {
        view.probing = false;
        if (running(view)) {
          schedule(view, () => probe(view), view.state === "live" ? PROBE_LIVE_MS : PROBE_LOADING_MS);
        }
      });
  };

  /**
   * Click "Take control" once the page has one. The button is not always there
   * immediately, and it says "Let go" when this viewer already has control, so
   * the script reports either state and a miss is retried briefly.
   */
  const takeControl = (view: View, attempt = 0): void => {
    if (!alive(view) || !running(view)) return;
    void view.surface.contents
      .executeJavaScript(TAKE_CONTROL_JS, true)
      .then((result: unknown) => {
        if (result === "clicked" || result === "controlled" || attempt >= CONTROL_ATTEMPTS || !running(view)) return;
        schedule(view, () => takeControl(view, attempt + 1), CONTROL_RETRY_MS);
      })
      .catch(() => {});
  };

  /** A point of the phone, given as 0..1 fractions, in the page's CSS pixels. */
  const pagePoint = (view: View, fractionX: number, fractionY: number): { x: number; y: number } | null => {
    const rect = view.canvas;
    if (!rect || !Number.isFinite(fractionX) || !Number.isFinite(fractionY)) return null;
    return {
      x: Math.round(rect.x + clamp(fractionX, 0, 1) * rect.width),
      y: Math.round(rect.y + clamp(fractionY, 0, 1) * rect.height),
    };
  };

  const mapPoint = (view: View, x: number, y: number) => pagePoint(view, x / view.points.width, y / view.points.height);

  /** Follow the renderer that asked: when it goes, reloads or crashes, its phone goes too. */
  const watchSender = (sender: WebContents, gone: () => void): (() => void) => {
    const onNavigation = (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
      if (details.isMainFrame && !details.isSameDocument) gone();
    };
    sender.once("destroyed", gone);
    sender.on("render-process-gone", gone);
    sender.on("did-start-navigation", onNavigation);
    return () => {
      if (sender.isDestroyed()) return;
      sender.removeListener("destroyed", gone);
      sender.removeListener("render-process-gone", gone);
      sender.removeListener("did-start-navigation", onNavigation);
    };
  };

  const open = (openArgs: CloudPhoneViewOpenArgs & { sender: WebContents }): CloudPhoneViewOpenResult => {
    const url = readCloudPhoneViewUrl(openArgs.url, pageRules());
    if (!url) throw new Error(`That link isn't a ${BRAND.CLOUD_NAME} iPhone view link.`);
    if (openArgs.deviceFamily !== "iphone" && openArgs.deviceFamily !== "ipad") {
      throw new Error("That device type can't be shown here.");
    }
    const { sender } = openArgs;
    const id = randomUUID();
    const withView = (run: (view: View) => void) => () => {
      const view = views.get(id);
      if (view) run(view);
    };
    const points = readPoints(openArgs.pointSize) ?? DEVICE_POINTS[openArgs.deviceFamily];
    const surface = openArgs.surface === "native"
      ? createNativePhoneSurface({
          sender,
          points,
          onActivity: withView((view) => {
            const now = Date.now();
            if (now - view.lastActivityAt < ACTIVITY_EVERY_MS) return;
            view.lastActivityAt = now;
            toSender(view, IPC.cloudPhoneViewActivity, { viewId: id });
          }),
        })
      : createTexturePhoneSurface({
          viewId: id,
          sender,
          deviceFamily: openArgs.deviceFamily,
          onFirstFrame: withView((view) => {
            view.sentFrame = true;
            settleLive(view);
          }),
          onUnavailable: withView((view) => finish(view, "no_gpu_frames")),
        });
    if (!surface) {
      if (openArgs.surface === "native") throw new Error("This window can't show the phone.");
      logger.info("cloud.phone_view_no_gpu_frames", {});
      return { viewId: null };
    }

    const view: View = {
      id,
      surface,
      sender,
      releaseSender: watchSender(sender, withView(dispose)),
      points,
      isNomac: new URL(url).hostname === "nomac.app",
      debuggerAttached: false,
      pressed: false,
      wheelDrag: null,
      wheelPending: null,
      canvas: null,
      canvasSince: null,
      drew: false,
      sentFrame: false,
      probing: false,
      hidden: false,
      closed: false,
      state: null,
      lastActivityAt: 0,
      timers: new Set(),
    };
    views.set(id, view);

    const { contents } = surface;
    if (surface.kind === "texture") {
      // `sendInputEvent` on an offscreen window lands off target on a scaled
      // display (measured: aimed at 294,469, arrived at 447,544). The page's own
      // debugger takes CSS pixels, the space the canvas is measured in.
      try {
        contents.debugger.attach("1.3");
        view.debuggerAttached = true;
      } catch (error) {
        logger.warn("cloud.phone_view_debugger_unavailable", { viewId: id, error: error instanceof Error ? error.message : String(error) });
      }
    }
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    const stayOnPhonePages = (event: { preventDefault: () => void }, next: string) => {
      if (!isCloudPhonePage(next, pageRules())) event.preventDefault();
    };
    contents.on("will-navigate", stayOnPhonePages);
    contents.on("will-redirect", stayOnPhonePages);
    contents.on("dom-ready", () => {
      probe(view);
      takeControl(view);
    });
    contents.on("did-fail-load", (_event, errorCode, description, _validatedUrl, isMainFrame) => {
      // -3 is ERR_ABORTED, which a close or a redirect produces.
      if (!isMainFrame || errorCode === -3) return;
      finish(view, "error", description || "The phone's page didn't load.");
    });
    contents.on("render-process-gone", (_event, details) => {
      finish(view, "error", `The phone's page stopped (${details.reason}).`);
    });
    contents.once("destroyed", () => dispose(view));

    emitState(view, "loading");
    logger.info("cloud.phone_view_opened", { viewId: id, surface: surface.kind, deviceFamily: openArgs.deviceFamily });
    void contents.loadURL(surface.kind === "native" ? barePageUrl(url) : url).catch(() => {
      finish(view, "error", "The phone's page didn't open.");
    });
    return { viewId: id };
  };

  /** One debugger command; without a debugger the page gets the event directly. */
  const dispatch = (view: View, method: string, params: Record<string, unknown>, fallback: () => void): void => {
    if (!view.debuggerAttached) {
      fallback();
      return;
    }
    void view.surface.contents.debugger.sendCommand(method, params).catch((error: unknown) => {
      logger.warn("cloud.phone_view_input_failed", { viewId: view.id, method, error: error instanceof Error ? error.message : String(error) });
    });
  };

  const mouse = (view: View, phase: CloudPhoneViewInputArgs["phase"], point: { x: number; y: number }): void => {
    const { contents } = view.surface;
    if (phase === "begin") {
      view.pressed = true;
      dispatch(view, "Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", buttons: 1, clickCount: 1 },
        () => contents.sendInputEvent({ type: "mouseDown", ...point, button: "left", clickCount: 1 }));
    } else if (phase === "move") {
      dispatch(view, "Input.dispatchMouseEvent", { type: "mouseMoved", ...point, button: view.pressed ? "left" : "none", buttons: view.pressed ? 1 : 0 },
        () => contents.sendInputEvent({ type: "mouseMove", ...point, button: "left" }));
    } else {
      view.pressed = false;
      dispatch(view, "Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", buttons: 0, clickCount: 1 },
        () => contents.sendInputEvent({ type: "mouseUp", ...point, button: "left", clickCount: 1 }));
    }
  };

  const clearWheelPending = (view: View): void => {
    const pending = view.wheelPending;
    if (!pending) return;
    if (pending.timer) {
      clearTimeout(pending.timer);
      view.timers.delete(pending.timer);
    }
    view.wheelPending = null;
  };

  const endWheelDrag = (view: View): void => {
    clearWheelPending(view);
    const drag = view.wheelDrag;
    if (!drag) return;
    if (drag.timer) {
      clearTimeout(drag.timer);
      view.timers.delete(drag.timer);
    }
    view.wheelDrag = null;
    if (alive(view)) mouse(view, "end", { x: Math.round(drag.x), y: Math.round(drag.y) });
  };

  const input = (inputArgs: CloudPhoneViewInputArgs): void => {
    const view = liveView(inputArgs.viewId);
    const point = view && mapPoint(view, inputArgs.x, inputArgs.y);
    if (!view || !point) return;
    endWheelDrag(view);
    mouse(view, inputArgs.phase, point);
  };

  const scroll = (scrollArgs: CloudPhoneViewScrollArgs): void => {
    const view = liveView(scrollArgs.viewId);
    const point = view && mapPoint(view, scrollArgs.x, scrollArgs.y);
    if (!view || !point) return;
    if (view.isNomac && view.canvas) {
      // Ignore zero-delta wheel events so they never synthesize a phantom tap.
      if (scrollArgs.deltaX === 0 && scrollArgs.deltaY === 0) return;
      // NoMac's control page ignores DOM wheel events and scrolls only on pointer drags.
      if (view.pressed && !view.wheelDrag) return;
      const { x: cx, y: cy, width: cw, height: ch } = view.canvas;
      const margin = Math.min(24, Math.max(4, Math.floor(Math.min(cw, ch) * 0.08)));
      const minX = cx + margin;
      const maxX = Math.max(minX, cx + cw - margin);
      const minY = cy + margin;
      const maxY = Math.max(minY, cy + ch - margin);
      const clampX = (v: number) => Math.max(minX, Math.min(maxX, v));
      const clampY = (v: number) => Math.max(minY, Math.min(maxY, v));
      let drag = view.wheelDrag;
      let deltaX = scrollArgs.deltaX;
      let deltaY = scrollArgs.deltaY;
      if (!drag) {
        const start = { x: clampX(point.x), y: clampY(point.y) };
        const accX = (view.wheelPending?.dx ?? 0) + deltaX;
        const accY = (view.wheelPending?.dy ?? 0) + deltaY;
        const nextX = clampX(start.x - accX);
        const nextY = clampY(start.y - accY);
        // Never begin a press until accumulated movement changes at least 1 rounded pixel
        // (preserves slow fractional trackpad scrolls while preventing stationary edge/sub-pixel taps).
        if (Math.round(nextX) === Math.round(start.x) && Math.round(nextY) === Math.round(start.y)) {
          clearWheelPending(view);
          // Only retain sub-pixel remainder along axes not already clamped against an edge.
          const keepX = (nextX > minX && nextX < maxX) ? accX : 0;
          const keepY = (nextY > minY && nextY < maxY) ? accY : 0;
          if (keepX !== 0 || keepY !== 0) {
            const timer = schedule(view, () => { view.wheelPending = null; }, 80);
            view.wheelPending = { dx: keepX, dy: keepY, timer };
          }
          return;
        }
        clearWheelPending(view);
        deltaX = accX;
        deltaY = accY;
        mouse(view, "begin", { x: Math.round(start.x), y: Math.round(start.y) });
        drag = { x: start.x, y: start.y, timer: null };
        view.wheelDrag = drag;
      } else if (drag.timer) {
        clearTimeout(drag.timer);
        view.timers.delete(drag.timer);
        drag.timer = null;
      }
      const nx = clampX(drag.x - deltaX);
      const ny = clampY(drag.y - deltaY);
      const hitX = deltaX !== 0 && (nx <= minX || nx >= maxX);
      const hitY = deltaY !== 0 && (ny <= minY || ny >= maxY);
      if (hitX || hitY) {
        // Release cleanly at the edge and defer starting any new drag until the next wheel event
        // so an edge-reaching final event never leaves a stationary press that turns into a tap.
        mouse(view, "move", { x: Math.round(nx), y: Math.round(ny) });
        mouse(view, "end", { x: Math.round(nx), y: Math.round(ny) });
        view.wheelDrag = null;
      } else {
        drag.x = nx;
        drag.y = ny;
        mouse(view, "move", { x: Math.round(nx), y: Math.round(ny) });
        drag.timer = schedule(view, () => endWheelDrag(view), 80);
      }
      return;
    }
    const deltaX = Math.round(scrollArgs.deltaX);
    const deltaY = Math.round(scrollArgs.deltaY);
    dispatch(view, "Input.dispatchMouseEvent", { type: "mouseWheel", ...point, deltaX, deltaY },
      () => view.surface.contents.sendInputEvent({ type: "mouseWheel", ...point, deltaX, deltaY, canScroll: true }));
  };

  const key = (keyArgs: CloudPhoneViewKeyArgs): void => {
    const view = liveView(keyArgs.viewId);
    if (!view) return;
    const { contents } = view.surface;
    const named = NAMED_KEYS.get(keyArgs.key);
    if (named) {
      const vk = VIRTUAL_KEY_CODES.get(named) ?? 0;
      dispatch(view, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: keyArgs.key, windowsVirtualKeyCode: vk, ...(named === "Enter" ? { text: String.fromCharCode(13) } : {}) },
        () => contents.sendInputEvent({ type: "keyDown", keyCode: named }));
      dispatch(view, "Input.dispatchKeyEvent", { type: "keyUp", key: keyArgs.key, windowsVirtualKeyCode: vk }, () => contents.sendInputEvent({ type: "keyUp", keyCode: named }));
      return;
    }
    // One printable character (a surrogate pair is still one character).
    if (Array.from(keyArgs.key).length !== 1) return;
    dispatch(view, "Input.dispatchKeyEvent", { type: "keyDown", key: keyArgs.key, text: keyArgs.key }, () => {
      contents.sendInputEvent({ type: "keyDown", keyCode: keyArgs.key });
      contents.sendInputEvent({ type: "char", keyCode: keyArgs.key });
    });
    dispatch(view, "Input.dispatchKeyEvent", { type: "keyUp", key: keyArgs.key }, () => contents.sendInputEvent({ type: "keyUp", keyCode: keyArgs.key }));
  };

  const swipeHome = (view: View): void => {
    const { fromY, toY, steps, stepMs } = HOME_SWIPE;
    const at = (step: number) => pagePoint(view, 0.5, fromY + ((toY - fromY) * step) / steps);
    const start = at(0);
    if (!start) return;
    mouse(view, "begin", start);
    for (let step = 1; step <= steps; step += 1) {
      schedule(view, () => {
        const point = at(step);
        if (!point) return;
        mouse(view, "move", point);
        if (step === steps) mouse(view, "end", point);
      }, step * stepMs);
    }
  };

  const home = (homeArgs: { viewId: string }): void => {
    const view = liveView(homeArgs.viewId);
    if (!view) return;
    void view.surface.contents.executeJavaScript(PRESS_HOME_JS, true)
      .then((pressed: unknown) => {
        if (pressed !== true && alive(view)) swipeHome(view);
      })
      .catch(() => {});
  };

  return {
    open,
    close: (closeArgs) => {
      const view = views.get(closeArgs.viewId);
      if (view) dispose(view);
    },
    input,
    scroll,
    key,
    home,
    setHidden: ({ viewId, hidden }) => {
      const view = liveView(viewId);
      if (!view || view.hidden === hidden) return;
      view.hidden = hidden;
      if (running(view)) view.surface.setHidden(hidden);
    },
    setBounds: ({ viewId, bounds }) => liveView(viewId)?.surface.setBounds(bounds),
    still: async ({ viewId }) => {
      const view = liveView(viewId);
      if (!view || view.surface.kind !== "native" || view.state !== "live") return null;
      try {
        const image = await view.surface.contents.capturePage();
        return image.isEmpty() ? null : image.toDataURL();
      } catch {
        return null;
      }
    },
    owns: (sender, viewId) => views.get(viewId)?.sender === sender,
    closeAll: () => {
      for (const view of [...views.values()]) dispose(view);
    },
  };
}

/**
 * Electron's names for the keys the 3D surface forwards. Arrow keys arrive as
 * "ArrowUp" and friends from the DOM; both spellings are accepted.
 *
 * A Map, not an object literal: a key named `constructor` would otherwise find
 * `Object.prototype.constructor` and send a function as Electron's keyCode.
 */
const NAMED_KEYS = new Map<string, string>([
  ["Enter", "Enter"],
  ["Backspace", "Backspace"],
  ["Escape", "Escape"],
  ["Tab", "Tab"],
  ["ArrowUp", "Up"],
  ["ArrowDown", "Down"],
  ["ArrowLeft", "Left"],
  ["ArrowRight", "Right"],
  ["Up", "Up"],
  ["Down", "Down"],
  ["Left", "Left"],
  ["Right", "Right"],
]);

/** Windows virtual-key codes the debugger's key events carry for the named keys. */
const VIRTUAL_KEY_CODES = new Map<string, number>([
  ["Enter", 13], ["Backspace", 8], ["Escape", 27], ["Tab", 9], ["Up", 38], ["Down", 40], ["Left", 37], ["Right", 39],
]);
