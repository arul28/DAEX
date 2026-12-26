import type { Rectangle, WebContents } from "electron";
import type { LiveVideoTabLayout } from "../../../shared/liveVideoEncoderProtocol";
import { withDeadline } from "../shared/withTimeout";
import {
  surfaceAbandonPoint,
  surfaceKeyEvents,
  surfaceModifierBits,
  surfaceMouseEvent,
  type SurfaceGesture,
} from "../../../shared/surfaceKeys";
import type { SurfaceInputEvent, SurfaceInputModifier } from "../../../shared/types/surfaceStream";
import type { Logger } from "../logging/logger";
import { errorMessage } from "./builtInBrowserConstants";
import type { BrowserTabState } from "./builtInBrowserService";

/**
 * One tab's live video source and live input, for a person watching it from a
 * phone, the web or another computer (`services/liveVideo`).
 *
 * The brain decides who may send input (`surfaceLiveInput.ts`) and what is
 * released when that ends. This module only knows how to put an allowed event
 * into the page: points arrive as fractions of the picture, and the picture is
 * the page as drawn.
 */

/** What a person did on a tab: typed or clicked in the page, scrolled it, or pressed Keep. */
export type PersonUse = "typed" | "input" | "scroll" | "keep";

/** What a person's key did to the page, wherever they pressed it: here, on the phone, or on a live picture. */
export function personKeyUse(
  press: { key: string; code?: string; control?: boolean; meta?: boolean; alt?: boolean; shift?: boolean },
): PersonUse {
  const { key } = press;
  if (/^(PageUp|PageDown|Shift|Control|Alt|AltGraph|Meta|CapsLock)$/.test(key)) return "scroll";
  if (/^(Process|Backspace|Delete)$/.test(key) || (press.shift && key === "Insert")) return "typed";
  // AltGr arrives as Control+Alt and types a character. Paste, cut, undo and
  // redo change the text too: by the key's place, as its letter differs by layout.
  const typed = press.meta || (press.control && !press.alt)
    ? /^[vxzy]$/i.test(key) || /^Key[VXZY]$/.test(press.code ?? "")
    : /^.$/u.test(key);
  return typed ? "typed" : "input";
}

type Point = { x: number; y: number };
type PointSession = { sessionId: string; point: Point };

/** A page that stops answering costs one event this much, never the rest of the queue. */
const EVENT_TIMEOUT_MS = 2_000;
/** After this long the rest of a batch is old: only its lifts still go. With their time it stays under the caller's own 10 s. */
const BATCH_TIMEOUT_MS = 5_000;

export type BuiltInBrowserLiveTab = {
  webContents: WebContents;
  layout: () => LiveVideoTabLayout;
  release: () => void;
};

function personUseOf(event: SurfaceInputEvent): PersonUse {
  if (event.t === "text") return "typed";
  if (event.t !== "key") return event.t === "wheel" ? "scroll" : "input";
  const held = (modifier: SurfaceInputModifier): boolean => event.m?.includes(modifier) ?? false;
  return personKeyUse({ key: event.k, control: held("Control"), meta: held("Meta"), alt: held("Alt"), shift: held("Shift") });
}

/** One event on its way. `over`: its time ran out, so whatever it still waits for must not reach the page. */
type Attempt = { over: boolean };
/** One person's drive of a tab. `over`: they stopped, so what they still had waiting is nobody's. */
type Drive = { over: boolean };

type Gesture = SurfaceGesture & {
  moved: boolean;
  /** A cross-site frame's own session, with the page point its origin sits at. */
  frame: { sessionId: string; origin: Point } | null;
  /** Ends the frame session. */
  finish: () => void;
};

/** Modifiers as `sendInputEvent` names them. */
function nativeModifiers(modifiers: readonly SurfaceInputModifier[] | undefined): Array<"control" | "meta" | "alt" | "shift"> {
  return (modifiers ?? []).map((modifier) => modifier.toLowerCase() as Lowercase<SurfaceInputModifier>);
}

export function createBuiltInBrowserLiveView(deps: {
  tabById: (tabId: string) => BrowserTabState | null;
  logger: () => Logger | null;
  /** The tab's one queue of remote input: nothing overtakes a keystroke still on its way. */
  queueInput: <T>(tabId: string, send: () => Promise<T>) => Promise<T>;
  /** Keeps the tab drawing, and awake, until the returned function is called. */
  holdCaptureSurface: (tabId: string) => Promise<() => void>;
  /** The scale Chromium draws an emulated or recorded page at, and that page's size. Null for a plain tab. */
  overriddenViewport: (tab: BrowserTabState) => { width: number; height: number; scale: number } | null;
  viewBounds: (tab: BrowserTabState) => Rectangle | null;
  displayScaleFactor: () => number;
  /** The `live-input` hold: attached once per control session, so a press costs no attach. */
  acquireDebuggerHold: (tab: BrowserTabState) => Promise<void>;
  releaseDebuggerHold: (tab: BrowserTabState) => void;
  /** Page points, or those of the frame whose session is given. */
  dispatchPageMouseEvent: (
    tab: BrowserTabState,
    params: { type: string; x: number; y: number } & Record<string, unknown>,
    sessionId?: string,
  ) => Promise<void>;
  /** Runs `use` with the session of the cross-site frame under the point, or null. */
  withPointSession: <T>(wc: WebContents, point: Point, use: (target: PointSession | null) => Promise<T>) => Promise<T>;
  /** Types into the frame that has focus. `tab`: the page itself has it. */
  sendToFocusedFrame: (wc: WebContents, send: (sessionId: string) => Promise<void>) => Promise<"frame" | "tab" | "failed">;
  sendDebuggerCommand: (wc: WebContents, method: string, params: Record<string, unknown>, sessionId?: string) => Promise<unknown>;
  keepTabForPerson: (tab: BrowserTabState, use: PersonUse) => void;
}) {
  const gestures = new Map<string, Gesture>();
  /** The tabs somebody drives. */
  const driven = new Map<string, Drive>();
  /** Where each tab's pointer was last, for a release that names no point. */
  const lastPoint = new Map<string, Point>();

  /**
   * `page`: the point in the page's own pixels, before an override's scale
   * (`dispatchPageMouseEvent` applies it). `drawn`: as the view takes it.
   */
  const placeOnPage = (tab: BrowserTabState, at: Point): { page: Point; drawn: Point; size: { width: number; height: number } } | null => {
    const overridden = deps.overriddenViewport(tab);
    if (overridden) {
      const page = { x: at.x * overridden.width, y: at.y * overridden.height };
      return {
        page,
        drawn: { x: Math.round(page.x * overridden.scale), y: Math.round(page.y * overridden.scale) },
        size: { width: overridden.width * overridden.scale, height: overridden.height * overridden.scale },
      };
    }
    const bounds = deps.viewBounds(tab);
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) return null;
    // A plain tab fills its view, so no page script is needed to read its
    // size: there is nothing to wait for, and nothing a busy page can stall.
    const page = { x: at.x * bounds.width, y: at.y * bounds.height };
    return { page, drawn: { x: Math.round(page.x), y: Math.round(page.y) }, size: bounds };
  };

  /** Holds the debugger for as long as someone drives the tab. False while DevTools has it. */
  const holdDebugger = async (tab: BrowserTabState): Promise<boolean> => {
    // The tab's own set, not a copy: a detach (DevTools, a crash) clears it.
    if (tab.debuggerHolds.has("live-input")) return true;
    try {
      await deps.acquireDebuggerHold(tab);
      // Nobody is left to release a hold that came after the last input.
      if (!driven.has(tab.id)) deps.releaseDebuggerHold(tab);
      return true;
    } catch (error) {
      deps.logger()?.debug("built_in_browser.live_input_without_debugger", { tabId: tab.id, err: errorMessage(error) });
      return false;
    }
  };

  /** The cross-site frame under the point, its session kept open until `finish`. */
  const openFrameSession = async (tab: BrowserTabState, page: Point): Promise<{ frame: Gesture["frame"]; finish: () => void }> => {
    const none = { frame: null, finish: () => {} };
    // A focused page routes its own pointer into frames.
    if (tab.webContents.isFocused()) return none;
    // The lookup reads CSS pixels, which page zoom makes larger than the event's.
    const zoom = tab.webContents.getZoomFactor() || 1;
    return await new Promise((resolve) => {
      let finish = (): void => {};
      const finished = new Promise<void>((done) => {
        finish = done;
      });
      deps.withPointSession(tab.webContents, { x: page.x / zoom, y: page.y / zoom }, async (target) => {
        if (!target) {
          resolve(none);
          return;
        }
        resolve({
          frame: {
            sessionId: target.sessionId,
            origin: { x: page.x - target.point.x * zoom, y: page.y - target.point.y * zoom },
          },
          finish,
        });
        await finished;
      }).catch((error) => {
        deps.logger()?.debug("built_in_browser.live_input_frame_lookup_failed", { tabId: tab.id, err: errorMessage(error) });
        resolve(none);
      });
    });
  };

  const sendMouse = async (
    tab: BrowserTabState,
    gesture: Gesture,
    type: Parameters<typeof surfaceMouseEvent>[1],
    page: Point,
  ): Promise<void> => {
    const at = gesture.frame ? { x: page.x - gesture.frame.origin.x, y: page.y - gesture.frame.origin.y } : page;
    await deps.dispatchPageMouseEvent(tab, surfaceMouseEvent(gesture, type, at), gesture.frame?.sessionId);
  };

  const cancel = async (tab: BrowserTabState): Promise<void> => {
    const gesture = gestures.get(tab.id);
    if (gesture) await release(tab, surfaceAbandonPoint(gesture, lastPoint.get(tab.id)));
  };

  const release = async (tab: BrowserTabState, page: Point): Promise<void> => {
    const gesture = gestures.get(tab.id);
    if (!gesture) return;
    gestures.delete(tab.id);
    try {
      await sendMouse(tab, gesture, "mouseReleased", page);
    } finally {
      gesture.finish();
    }
  };

  const press = async (tab: BrowserTabState, event: Extract<SurfaceInputEvent, { p: "down" }>, attempt: Attempt): Promise<void> => {
    const place = placeOnPage(tab, event);
    if (!place) return;
    await release(tab, lastPoint.get(tab.id) ?? place.page);
    lastPoint.set(tab.id, place.page);
    const button = event.b ?? "left";
    const clickCount = event.c ?? 1;
    const held = await holdDebugger(tab);
    if (attempt.over) return;
    if (!held) {
      // DevTools owns the debugger. The person still gets a click, sent the way the page's own view takes it.
      const native = { ...place.drawn, button, clickCount, modifiers: nativeModifiers(event.m) };
      tab.webContents.sendInputEvent({ type: "mouseDown", ...native });
      tab.webContents.sendInputEvent({ type: "mouseUp", ...native });
      return;
    }
    const gesture: Gesture = {
      button,
      clickCount,
      modifiers: surfaceModifierBits(event.m),
      moved: false,
      ...(await openFrameSession(tab, place.page)),
    };
    if (attempt.over) {
      gesture.finish();
      return;
    }
    gestures.set(tab.id, gesture);
    try {
      await sendMouse(tab, gesture, "mousePressed", place.page);
    } catch (error) {
      gestures.delete(tab.id);
      gesture.finish();
      throw error;
    }
  };

  const pressKey = async (
    tab: BrowserTabState,
    key: string,
    modifiers: SurfaceInputModifier[] | undefined,
    attempt: Attempt,
  ): Promise<void> => {
    const { down, up } = surfaceKeyEvents(key, modifiers, process.platform);
    const send = async (sessionId?: string): Promise<void> => {
      if (attempt.over) return;
      await deps.sendDebuggerCommand(tab.webContents, "Input.dispatchKeyEvent", down, sessionId);
      await deps.sendDebuggerCommand(tab.webContents, "Input.dispatchKeyEvent", up, sessionId);
    };
    if ((await deps.sendToFocusedFrame(tab.webContents, send)) !== "tab") return;
    if (await holdDebugger(tab)) {
      await send();
      return;
    }
    if (attempt.over) return;
    const native = { keyCode: key, modifiers: nativeModifiers(modifiers) };
    tab.webContents.sendInputEvent({ type: "keyDown", ...native });
    tab.webContents.sendInputEvent({ type: "keyUp", ...native });
  };

  const dispatch = async (tab: BrowserTabState, event: SurfaceInputEvent, attempt: Attempt): Promise<void> => {
    const wc = tab.webContents;
    if (event.t === "text") {
      const routed = await deps.sendToFocusedFrame(wc, async (sessionId) => {
        if (!attempt.over) await deps.sendDebuggerCommand(wc, "Input.insertText", { text: event.s }, sessionId);
      });
      if (routed === "tab" && !attempt.over) await wc.insertText(event.s);
      return;
    }
    if (event.t === "key") {
      await pressKey(tab, event.k, event.m, attempt);
      return;
    }
    if (event.t === "ptr" && event.p === "cancel") {
      await cancel(tab);
      return;
    }
    if (event.t === "ptr" && event.p === "down") {
      await press(tab, event, attempt);
      return;
    }
    const place = placeOnPage(tab, event);
    if (!place) return;
    const { x, y } = place.drawn;
    if (event.t === "wheel") {
      // Precise deltas move the page by exactly this much, with no wheel-step
      // animation on top: a finger's scroll stays under the finger.
      wc.sendInputEvent({
        type: "mouseWheel",
        x,
        y,
        deltaX: -event.dx * place.size.width,
        deltaY: -event.dy * place.size.height,
        hasPreciseScrollingDeltas: true,
        canScroll: true,
        modifiers: nativeModifiers(event.m),
      });
      return;
    }
    lastPoint.set(tab.id, place.page);
    if (event.p === "up") {
      await release(tab, place.page);
      return;
    }
    const gesture = gestures.get(tab.id);
    if (gesture) {
      gesture.moved = true;
      await sendMouse(tab, gesture, "mouseMoved", place.page);
    } else wc.sendInputEvent({ type: "mouseMove", x, y });
  };

  return {
    /** The tab as a video source, kept drawing until `release`. Null when it is gone. */
    async open(tabId: string, maxLongEdge: number): Promise<BuiltInBrowserLiveTab | null> {
      if (!deps.tabById(tabId)) return null;
      const releaseSurface = await deps.holdCaptureSurface(tabId);
      const tab = deps.tabById(tabId);
      if (!tab) {
        releaseSurface();
        return null;
      }
      const layout = (): LiveVideoTabLayout => {
        const overridden = deps.overriddenViewport(tab);
        if (overridden) {
          const drawnScale = Math.min(1, overridden.scale);
          const edge = Math.round(maxLongEdge / drawnScale);
          return { maxWidth: edge, maxHeight: edge, drawnScale };
        }
        const bounds = deps.viewBounds(tab);
        const factor = deps.displayScaleFactor();
        return {
          maxWidth: Math.max(2, Math.round((bounds?.width || maxLongEdge) * factor)),
          maxHeight: Math.max(2, Math.round((bounds?.height || maxLongEdge) * factor)),
          drawnScale: 1,
        };
      };
      return { webContents: tab.webContents, layout, release: releaseSurface };
    },

    /** Puts allowed events into the page, in order. */
    input(tabId: string, events: readonly SurfaceInputEvent[]): Promise<{ ok: boolean }> {
      const drive = driven.get(tabId) ?? { over: false };
      driven.set(tabId, drive);
      return deps.queueInput(tabId, async () => {
        const giveUpAt = Date.now() + BATCH_TIMEOUT_MS;
        for (const event of events) {
          const tab = deps.tabById(tabId);
          if (!tab || drive.over) return { ok: false };
          const lifts = event.t === "ptr" && (event.p === "up" || event.p === "cancel");
          if (Date.now() > giveUpAt && !lifts) continue;
          const attempt: Attempt = { over: false };
          try {
            await withDeadline(dispatch(tab, event, attempt), EVENT_TIMEOUT_MS);
          } catch (error) {
            attempt.over = true;
            // A page that navigated mid-press refuses one event, not the rest.
            deps.logger()?.debug("built_in_browser.live_input_failed", { tabId, kind: event.t, err: errorMessage(error) });
            continue;
          }
          if (event.t !== "ptr" || event.p === "down") deps.keepTabForPerson(tab, personUseOf(event));
        }
        return { ok: true };
      });
    },

    /** Nobody drives the tab any more, or it closed: lift what is held and let the debugger go. */
    endInput(tabId: string): Promise<void> {
      // Now, and not in turn: a stopped page can hold a batch for seconds.
      const drive = driven.get(tabId);
      if (drive) drive.over = true;
      driven.delete(tabId);
      return deps.queueInput(tabId, async () => {
        const tab = deps.tabById(tabId);
        if (tab) await withDeadline(cancel(tab), EVENT_TIMEOUT_MS).catch(() => {});
        lastPoint.delete(tabId);
        gestures.get(tabId)?.finish();
        gestures.delete(tabId);
        if (tab?.debuggerHolds.has("live-input")) deps.releaseDebuggerHold(tab);
      });
    },
  };
}
