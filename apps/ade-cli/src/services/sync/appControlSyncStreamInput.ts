/**
 * Input for `appControlSyncStream`: which events a controller may send, the
 * check of an event off the wire, and its delivery to App Control.
 */

import type { AppControlDispatchKeyArgs, AppControlScreencastFrame } from "../../../../desktop/src/shared/types/appControl";
import { keyEventsForAgentInput } from "../../../../desktop/src/shared/agentObservation";
import {
  SYNC_APP_CONTROL_INPUT_CHORD_CHARACTERS,
  SYNC_APP_CONTROL_INPUT_DRAG_MAX_POINTS,
  SYNC_APP_CONTROL_INPUT_KEYS,
  SYNC_APP_CONTROL_INPUT_MODIFIERS,
  SYNC_APP_CONTROL_INPUT_MORE_KEYS,
} from "../../../../desktop/src/shared/types/sync";
import type {
  SyncAppControlControlCapabilities,
  SyncAppControlInputEvent,
  SyncAppControlInputModifier,
} from "../../../../desktop/src/shared/types/sync";
import {
  APP_CONTROL_INPUT_INVALID_CODE,
  AppControlSyncStreamError,
  type AppControlSyncSource,
  type FrameView,
} from "./appControlSyncStreamTypes";

const APP_CONTROL_INPUT_TEXT_MAX_BYTES = 4 * 1024;
/** CSS px one scroll call may travel on an axis. */
const APP_CONTROL_INPUT_SCROLL_MAX = 4_000;

export function frameView(frame: AppControlScreencastFrame): FrameView {
  return {
    sessionId: frame.sessionId,
    cdpTargetId: frame.cdpTargetId ?? null,
    width: frame.viewportWidth ?? 0,
    height: frame.viewportHeight ?? 0,
  };
}

export function sameView(a: FrameView, b: FrameView): boolean {
  return a.sessionId === b.sessionId
    && a.cdpTargetId === b.cdpTargetId
    && a.width === b.width
    && a.height === b.height;
}

export function invalidInput(message: string): AppControlSyncStreamError {
  return new AppControlSyncStreamError(APP_CONTROL_INPUT_INVALID_CODE, `appControl.input ${message}`);
}

const NAMED_INPUT_KEYS: readonly string[] = [...SYNC_APP_CONTROL_INPUT_KEYS, ...SYNC_APP_CONTROL_INPUT_MORE_KEYS];

export function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** What this host's input takes beyond the original four kinds, for the subscribe reply. */
export function controlCapabilities(source: AppControlSyncSource): SyncAppControlControlCapabilities {
  return {
    kinds: source.pointer
      ? ["tap", "doubleTap", "secondaryTap", "drag", "scroll", "text", "key"]
      : ["tap", "scroll", "text", "key"],
    keys: [...NAMED_INPUT_KEYS],
    modifiers: [...SYNC_APP_CONTROL_INPUT_MODIFIERS],
    chordCharacters: SYNC_APP_CONTROL_INPUT_CHORD_CHARACTERS,
    maxDragPoints: SYNC_APP_CONTROL_INPUT_DRAG_MAX_POINTS,
  };
}

/** The event off the wire, rebuilt from the allowed fields only. */
export function parseInputEvent(value: unknown, view: FrameView, options: { pointer: boolean }): SyncAppControlInputEvent {
  const event = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const numberIn = (record: Record<string, unknown>, key: string): number => {
    const candidate = record[key];
    if (typeof candidate !== "number" || !Number.isFinite(candidate)) throw invalidInput(`requires a numeric ${key}.`);
    return candidate;
  };
  const number = (key: string): number => numberIn(event, key);
  const pointIn = (record: Record<string, unknown>): { x: number; y: number } => {
    const x = numberIn(record, "x");
    const y = numberIn(record, "y");
    if (x < 0 || y < 0 || x >= view.width || y >= view.height) throw invalidInput("point is outside the app.");
    return { x, y };
  };
  const point = (): { x: number; y: number } => pointIn(event);
  const requirePointer = (): void => {
    if (!options.pointer) throw invalidInput("does not support that kind.");
  };
  switch (event.kind) {
    case "tap":
      return { kind: "tap", ...point() };
    case "doubleTap":
      requirePointer();
      return { kind: "doubleTap", ...point() };
    case "secondaryTap":
      requirePointer();
      return { kind: "secondaryTap", ...point() };
    case "drag": {
      requirePointer();
      const raw = event.points;
      if (!Array.isArray(raw) || raw.length < 2 || raw.length > SYNC_APP_CONTROL_INPUT_DRAG_MAX_POINTS) {
        throw invalidInput(`drag needs 2 to ${SYNC_APP_CONTROL_INPUT_DRAG_MAX_POINTS} points.`);
      }
      const points = raw.map((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw invalidInput("drag point is not a point.");
        return pointIn(entry as Record<string, unknown>);
      });
      return { kind: "drag", points };
    }
    case "scroll": {
      const deltaX = number("deltaX");
      const deltaY = number("deltaY");
      if (Math.max(Math.abs(deltaX), Math.abs(deltaY)) > APP_CONTROL_INPUT_SCROLL_MAX) throw invalidInput("scroll is too long.");
      return { kind: "scroll", ...point(), deltaX, deltaY };
    }
    case "text": {
      const text = event.text;
      if (typeof text !== "string" || !text) throw invalidInput("text requires text.");
      if (Buffer.byteLength(text, "utf8") > APP_CONTROL_INPUT_TEXT_MAX_BYTES) throw invalidInput("text is limited to 4 KiB per call.");
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(text)) throw invalidInput("text has control characters.");
      return { kind: "text", text };
    }
    case "key": {
      const rawModifiers = event.modifiers ?? [];
      if (!Array.isArray(rawModifiers) || rawModifiers.length > SYNC_APP_CONTROL_INPUT_MODIFIERS.length) {
        throw invalidInput("modifiers must be a short list.");
      }
      const modifiers: SyncAppControlInputModifier[] = [];
      for (const raw of rawModifiers) {
        const modifier = SYNC_APP_CONTROL_INPUT_MODIFIERS.find((allowed) => allowed === raw);
        if (!modifier) throw invalidInput("does not support that modifier.");
        if (!modifiers.includes(modifier)) modifiers.push(modifier);
      }
      const named = NAMED_INPUT_KEYS.find((allowed) => allowed === event.key);
      // A character only as a shortcut: plain characters are typed as text.
      const shortcut = modifiers.some((modifier) => modifier !== "Shift");
      const character = shortcut
        && typeof event.key === "string"
        && [...event.key].length === 1
        && SYNC_APP_CONTROL_INPUT_CHORD_CHARACTERS.includes(event.key.toLowerCase())
        ? event.key.toLowerCase()
        : null;
      const key = named ?? character;
      if (!key) throw invalidInput("does not support that key.");
      return modifiers.length ? { kind: "key", key, modifiers } : { kind: "key", key };
    }
    default:
      throw invalidInput("does not support that kind.");
  }
}

/** `Meta+Shift+k` for the shared key-event builder, modifiers in a fixed order. */
function keyCombo(event: Extract<SyncAppControlInputEvent, { kind: "key" }>): string {
  const key = event.key === "Space" ? "space" : event.key;
  const modifiers = SYNC_APP_CONTROL_INPUT_MODIFIERS.filter((modifier) => event.modifiers?.includes(modifier));
  return [...modifiers, key].join("+");
}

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

/** The source methods one input can reach, read from the source before any await. */
type InputHandlers =
  & Required<Pick<AppControlSyncSource, "click" | "scroll" | "typeText" | "dispatchKey">>
  & Pick<AppControlSyncSource, "pointer">;

/** Sends one parsed event to the app. `parseInputEvent` refuses pointer kinds when there is no `pointer`. */
export async function dispatchInputEvent(
  handlers: InputHandlers,
  target: { laneId: string; sessionId: string },
  event: SyncAppControlInputEvent,
): Promise<void> {
  const { click, scroll, typeText, dispatchKey, pointer } = handlers;
  switch (event.kind) {
    case "tap":
      await click({ ...target, x: event.x, y: event.y, coordinateSpace: "viewport" });
      break;
    case "doubleTap":
      await pointer!({ ...target, kind: "click", x: event.x, y: event.y, clickCount: 2 });
      break;
    case "secondaryTap":
      await pointer!({ ...target, kind: "click", x: event.x, y: event.y, button: "right" });
      break;
    case "drag":
      await pointer!({ ...target, kind: "drag", path: event.points });
      break;
    case "scroll":
      await scroll({
        ...target,
        x: event.x,
        y: event.y,
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        coordinateSpace: "viewport",
      });
      break;
    case "text":
      await typeText({ ...target, text: event.text });
      break;
    case "key": {
      const combo = keyCombo(event);
      const { down, up } = keyEventsForAgentInput(combo);
      const command = process.platform === "darwin" ? MAC_EDIT_COMMANDS[combo] : undefined;
      await dispatchKey({ ...down, ...(command ? { commands: [command] } : {}), ...target } as AppControlDispatchKeyArgs);
      await dispatchKey({ ...up, ...target } as AppControlDispatchKeyArgs);
      break;
    }
  }
}
