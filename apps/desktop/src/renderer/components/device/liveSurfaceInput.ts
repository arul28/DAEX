import type { SurfaceInputButton, SurfaceInputEvent, SurfaceInputModifier } from "../../../shared/types/surfaceStream";
import { listenForComposedText } from "./composedText";

/**
 * A person's mouse, touch, wheel and keyboard on a live picture, as the events
 * its socket carries. Points and distances are fractions of the picture, so
 * the page moves under the pointer one to one at any size.
 */

const BUTTONS: Record<number, SurfaceInputButton | undefined> = { 0: "left", 1: "middle", 2: "right" };
/** A press this soon and this near the last one is its second or third click. */
const MULTI_CLICK_MS = 500;
const MULTI_CLICK_PX = 5;
/** A finger that moves further than this scrolls instead of pressing. */
const TOUCH_SLOP_PX = 8;
const WHEEL_LINE_PX = 16;
/** Characters one text message carries, under the host's own limit even for emoji. */
const TEXT_CHUNK = 800;

const NAMED_KEYS: Readonly<Record<string, string>> = {
  Enter: "Enter", Backspace: "Backspace", Tab: "Tab", Delete: "Delete", Escape: "Escape",
  ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right",
  Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown",
};
/** Editing shortcuts the page gets. The rest stay this window's own. */
const SHORTCUT_LETTERS = new Set(["a", "c", "x", "z", "y"]);

type Modified = Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "altKey" | "shiftKey">;

function modifiersOf(event: Modified): { m?: SurfaceInputModifier[] } {
  const m: SurfaceInputModifier[] = [];
  if (event.ctrlKey) m.push("Control");
  if (event.metaKey) m.push("Meta");
  if (event.altKey) m.push("Alt");
  if (event.shiftKey) m.push("Shift");
  return m.length ? { m } : {};
}

/** What a key press sends, or null for one this window keeps (its own shortcuts, a bare modifier). */
function surfaceKeyInput(event: Modified & Pick<KeyboardEvent, "key" | "isComposing">): SurfaceInputEvent | null {
  if (event.isComposing) return null;
  const named = NAMED_KEYS[event.key];
  const shortcut = event.ctrlKey || event.metaKey;
  if (named) return { t: "key", k: named, ...modifiersOf(event) };
  if ([...event.key].length !== 1) return null;
  // AltGr reports Control and Alt together, and types a character.
  if (shortcut && !(event.ctrlKey && event.altKey)) {
    const letter = event.key.toLowerCase();
    return SHORTCUT_LETTERS.has(letter) ? { t: "key", k: letter, ...modifiersOf(event) } : null;
  }
  return { t: "text", s: event.key };
}

export type LiveSurfaceInputDeps = {
  /** The element whose box is the picture. */
  picture: () => Element | null;
  /** Read for each event, so a mode change needs no new listeners. */
  enabled: () => boolean;
  send: (event: SurfaceInputEvent) => boolean;
  /**
   * Send keys as soon as `node` has focus. Otherwise only after a press, or
   * Enter: a person tabbing through the window must not get stuck in the page.
   */
  keysOnFocus?: boolean;
  /** A key the viewer keeps for itself. Return true to swallow it. */
  onKey?: (event: KeyboardEvent) => boolean;
  /** Where a press landed, 0–1 each way. */
  onPress?: (at: { x: number; y: number }) => void;
};

/** Listens on `node` (focusable, for keys) until the returned function is called. */
export function attachLiveSurfaceInput(node: HTMLElement, deps: LiveSurfaceInputDeps): () => void {
  let press: { pointerId: number; touch: boolean; startX: number; startY: number; lastX: number; lastY: number; scrolling: boolean } | null = null;
  let lastPress = { at: 0, x: 0, y: 0, button: "left" as SurfaceInputButton, count: 0 };
  let wheel: { x: number; y: number; dx: number; dy: number; m?: SurfaceInputModifier[] } | null = null;
  let wheelFrame: number | null = null;
  let typing = false;

  const box = (): DOMRect | null => {
    const rect = deps.picture()?.getBoundingClientRect() ?? null;
    return rect && rect.width > 0 && rect.height > 0 ? rect : null;
  };
  const clamp = (value: number): number => Math.min(1, Math.max(0, value));
  const at = (event: { clientX: number; clientY: number }, rect: DOMRect) => ({
    x: clamp((event.clientX - rect.left) / rect.width),
    y: clamp((event.clientY - rect.top) / rect.height),
  });
  const inside = (event: { clientX: number; clientY: number }, rect: DOMRect): boolean =>
    event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom;

  const flushWheel = (): void => {
    wheelFrame = null;
    const turned = wheel;
    wheel = null;
    if (turned) deps.send({ t: "wheel", ...turned });
  };
  /** Turns within one frame go out as one. */
  const turnWheel = (turn: NonNullable<typeof wheel>): void => {
    wheel = wheel ? { ...turn, dx: wheel.dx + turn.dx, dy: wheel.dy + turn.dy } : turn;
    wheelFrame ??= window.requestAnimationFrame(flushWheel);
  };

  const sendPress = (event: PointerEvent, point: { x: number; y: number }, button: SurfaceInputButton): void => {
    const now = performance.now();
    const again = button === lastPress.button
      && now - lastPress.at <= MULTI_CLICK_MS
      && Math.hypot(event.clientX - lastPress.x, event.clientY - lastPress.y) <= MULTI_CLICK_PX;
    lastPress = { at: now, x: event.clientX, y: event.clientY, button, count: again ? (lastPress.count % 3) + 1 : 1 };
    deps.send({ t: "ptr", p: "down", ...point, b: button, c: lastPress.count, ...modifiersOf(event) });
    deps.onPress?.(point);
  };

  const onPointerDown = (event: PointerEvent): void => {
    const button = BUTTONS[event.button];
    const rect = box();
    if (!deps.enabled() || press || !button || !rect || !inside(event, rect)) return;
    event.preventDefault();
    // A finger's press is not a wish to type: no on-screen keyboard over the picture.
    node.inputMode = event.pointerType === "touch" ? "none" : "";
    node.focus({ preventScroll: true });
    composed.moveTo({ x: event.clientX, y: event.clientY });
    typing = true;
    try {
      node.setPointerCapture(event.pointerId);
    } catch {
      // The pointer is already up. Its own up event ends the press.
    }
    press = {
      pointerId: event.pointerId,
      touch: event.pointerType === "touch",
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      scrolling: false,
    };
    // A finger may still be about to scroll, so its press waits for the lift.
    if (!press.touch) sendPress(event, at(event, rect), button);
  };

  const onPointerMove = (event: PointerEvent): void => {
    const rect = box();
    if (!rect || !deps.enabled()) return;
    if (!press) {
      if (event.pointerType !== "touch" && inside(event, rect)) deps.send({ t: "ptr", p: "move", ...at(event, rect), ...modifiersOf(event) });
      return;
    }
    if (event.pointerId !== press.pointerId) return;
    if (!press.touch) {
      deps.send({ t: "ptr", p: "move", ...at(event, rect), ...modifiersOf(event) });
      return;
    }
    press.scrolling ||= Math.hypot(event.clientX - press.startX, event.clientY - press.startY) > TOUCH_SLOP_PX;
    if (!press.scrolling) return;
    const start = at({ clientX: press.startX, clientY: press.startY }, rect);
    turnWheel({
      ...start,
      dx: (press.lastX - event.clientX) / rect.width,
      dy: (press.lastY - event.clientY) / rect.height,
    });
    press.lastX = event.clientX;
    press.lastY = event.clientY;
  };

  const onPointerUp = (event: PointerEvent): void => {
    if (!press || event.pointerId !== press.pointerId) return;
    const ended = press;
    press = null;
    const rect = box();
    if (!rect || !deps.enabled()) {
      if (!ended.touch) deps.send({ t: "ptr", p: "cancel" });
      return;
    }
    const point = at(event, rect);
    if (ended.touch) {
      if (ended.scrolling) return;
      sendPress(event, point, "left");
    }
    deps.send({ t: "ptr", p: "up", ...point });
  };

  /** The press ended without a release here: the window lost it. */
  const onPointerLost = (event: PointerEvent): void => {
    if (!press || event.pointerId !== press.pointerId) return;
    const { touch } = press;
    press = null;
    if (!touch) deps.send({ t: "ptr", p: "cancel" });
  };

  const onWheel = (event: WheelEvent): void => {
    const rect = box();
    if (!deps.enabled() || !rect || !inside(event, rect)) return;
    event.preventDefault();
    const [unitX, unitY] = event.deltaMode === WheelEvent.DOM_DELTA_PIXEL
      ? [1, 1]
      : event.deltaMode === WheelEvent.DOM_DELTA_LINE ? [WHEEL_LINE_PX, WHEEL_LINE_PX] : [rect.width, rect.height];
    turnWheel({
      ...at(event, rect),
      dx: (event.deltaX * unitX) / rect.width,
      dy: (event.deltaY * unitY) / rect.height,
      ...modifiersOf(event),
    });
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (!deps.enabled()) return;
    if (deps.onKey?.(event)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (!typing && !deps.keysOnFocus) {
      if (event.key !== "Enter") return;
      typing = true;
      event.preventDefault();
      return;
    }
    const input = surfaceKeyInput(event);
    if (!input || !deps.send(input)) return;
    event.preventDefault();
    event.stopPropagation();
  };

  const onBlur = (): void => {
    typing = false;
  };

  const sendText = (text: string): void => {
    const characters = [...text.replace(/\r\n?/g, "\n")];
    for (let start = 0; start < characters.length; start += TEXT_CHUNK) {
      deps.send({ t: "text", s: characters.slice(start, start + TEXT_CHUNK).join("") });
    }
  };
  const composed = listenForComposedText(node, (text) => {
    if (deps.enabled() && (typing || deps.keysOnFocus)) sendText(text);
  });

  const onPaste = (event: ClipboardEvent): void => {
    const text = event.clipboardData?.getData("text/plain");
    if (!deps.enabled() || !text) return;
    event.preventDefault();
    sendText(text);
  };

  const onContextMenu = (event: MouseEvent): void => {
    if (deps.enabled()) event.preventDefault();
  };

  // Or the window takes a finger's drag for its own scrolling and ends the touch.
  const { touchAction } = node.style;
  node.style.touchAction = "none";
  node.addEventListener("pointerdown", onPointerDown);
  node.addEventListener("pointermove", onPointerMove);
  node.addEventListener("pointerup", onPointerUp);
  node.addEventListener("pointercancel", onPointerLost);
  node.addEventListener("lostpointercapture", onPointerLost);
  node.addEventListener("wheel", onWheel, { passive: false });
  node.addEventListener("keydown", onKeyDown);
  node.addEventListener("blur", onBlur);
  node.addEventListener("paste", onPaste);
  node.addEventListener("contextmenu", onContextMenu);
  return () => {
    if (wheelFrame != null) window.cancelAnimationFrame(wheelFrame);
    if (press && !press.touch) deps.send({ t: "ptr", p: "cancel" });
    press = null;
    composed.detach();
    node.inputMode = "";
    node.style.touchAction = touchAction;
    node.removeEventListener("pointerdown", onPointerDown);
    node.removeEventListener("pointermove", onPointerMove);
    node.removeEventListener("pointerup", onPointerUp);
    node.removeEventListener("pointercancel", onPointerLost);
    node.removeEventListener("lostpointercapture", onPointerLost);
    node.removeEventListener("wheel", onWheel);
    node.removeEventListener("keydown", onKeyDown);
    node.removeEventListener("blur", onBlur);
    node.removeEventListener("paste", onPaste);
    node.removeEventListener("contextmenu", onContextMenu);
  };
}
