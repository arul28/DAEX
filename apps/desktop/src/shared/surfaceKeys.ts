import { keyEventsForAgentInput } from "./agentObservation";
import { SURFACE_INPUT_MODIFIERS, type SurfaceInputButton, type SurfaceInputModifier } from "./types/surfaceStream";

/**
 * On a Mac host, edit shortcuts work through the app's Edit menu, which a CDP
 * key event does not reach. Chromium runs the editing command when it rides
 * with the keyDown, the way a real ⌘C does.
 */
const MAC_EDIT_COMMANDS: Readonly<Record<string, string>> = {
  "Meta+a": "selectAll",
  "Meta+c": "copy",
  "Meta+x": "cut",
  "Meta+v": "paste",
  "Meta+z": "undo",
  "Meta+Shift+z": "redo",
};

/** The wire's arrow names are the ones `sendInputEvent` takes; DevTools has its own. */
const ARROW_KEYS: Readonly<Record<string, string>> = {
  Up: "ArrowUp",
  Down: "ArrowDown",
  Left: "ArrowLeft",
  Right: "ArrowRight",
};

/** The CDP `Input.dispatchKeyEvent` pair for one key press a viewer sent. Throws for a key it does not know. */
export function surfaceKeyEvents(
  key: string,
  modifiers: readonly SurfaceInputModifier[] | undefined,
  platform: NodeJS.Platform,
): { down: Record<string, unknown>; up: Record<string, unknown> } {
  const held = SURFACE_INPUT_MODIFIERS.filter((modifier) => modifiers?.includes(modifier));
  // A letter with a modifier is a shortcut: its case is Shift's business.
  const name = key === "Space"
    ? "space"
    : held.length && [...key].length === 1 ? key.toLowerCase() : ARROW_KEYS[key] ?? key;
  const combo = [...held, name].join("+");
  const { down, up } = keyEventsForAgentInput(combo);
  const command = platform === "darwin" ? MAC_EDIT_COMMANDS[combo] : undefined;
  return { down: command ? { ...down, commands: [command] } : down, up };
}

/** CDP `modifiers` bits for a pointer or wheel event. */
export function surfaceModifierBits(modifiers: readonly SurfaceInputModifier[] | undefined): number {
  let bits = 0;
  if (modifiers?.includes("Alt")) bits |= 1;
  if (modifiers?.includes("Control")) bits |= 2;
  if (modifiers?.includes("Meta")) bits |= 4;
  if (modifiers?.includes("Shift")) bits |= 8;
  return bits;
}

/** CDP `buttons` bits while a button is held. */
const SURFACE_BUTTON_BITS = { left: 1, right: 2, middle: 4 } as const;

/** A press the page has not had the release of. */
export type SurfaceGesture = { button: SurfaceInputButton; clickCount: number; modifiers: number };

/** The CDP `Input.dispatchMouseEvent` parameters for one step of a held press. */
export function surfaceMouseEvent(
  gesture: SurfaceGesture,
  type: "mousePressed" | "mouseMoved" | "mouseReleased",
  at: { x: number; y: number },
): { type: string; x: number; y: number } & Record<string, unknown> {
  return {
    type,
    ...at,
    button: gesture.button,
    buttons: type === "mouseReleased" ? 0 : SURFACE_BUTTON_BITS[gesture.button],
    modifiers: gesture.modifiers,
    ...(type === "mouseMoved" ? {} : { clickCount: gesture.clickCount }),
  };
}

/**
 * Where a press nobody meant to let go of ends (the viewer left, or lost
 * control). One that never moved ends off the page, or it would count as a click.
 */
export function surfaceAbandonPoint(gesture: { moved: boolean }, last: { x: number; y: number } | undefined): { x: number; y: number } {
  return gesture.moved && last ? last : { x: -1, y: -1 };
}
