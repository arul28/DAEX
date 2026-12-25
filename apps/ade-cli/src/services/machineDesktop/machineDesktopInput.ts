/** Validation and coordinate conversion for the machine desktop wire protocol. */
import { MACHINE_DESKTOP_ERROR_CODES as CODES, type MachineDesktopInputKind, type MachineDesktopKind } from "../../../../desktop/src/shared/types/machineDesktop";
import { MachineDesktopError } from "./machineDesktopError";

const LABEL_MAX = 64;
const TOKEN_MAX = 128;
const TEXT_MAX_BYTES = 4 * 1024;
const KEY_MAX = 64;
const MODIFIERS = new Set(["cmd", "command", "ctrl", "control", "alt", "opt", "option", "shift", "win", "super", "fn"]);
const SCROLL_DIRECTIONS = new Set(["up", "down", "left", "right"]);
/** The seat's held-press modifier names (`MacDesktopModifier`). */
const HELD_MODIFIERS: Record<string, "cmd" | "shift" | "option" | "control"> = {
  cmd: "cmd", command: "cmd", win: "cmd", super: "cmd",
  ctrl: "control", control: "control", alt: "option", opt: "option", option: "option", shift: "shift",
};

/** Who is asking, as the sync host knows it (never the wire's claim). */
export type MachineDesktopCaller = {
  /** The socket's host-assigned stable id. */
  connectionId: string;
  /** The paired device's id from its verified hello, for `startedByYou`. */
  deviceId: string | null;
  /**
   * The ingress found this peer may see this computer's own screen (the
   * owner's iPhone or iPad app, `machineDesktopPhysicalAllowed`). Absent: never.
   */
  physicalScreen?: boolean;
  /** Verified owner of an account pairing. Manual pairings leave this empty. */
  accountOwnerUserId?: string | null;
  /** The ingress found this peer may send a file here (the owner's iPhone or iPad app). Absent: never. */
  sendFile?: boolean;
};

type InputSession = {
  kind: MachineDesktopKind;
  display: { width: number; height: number; origin: { x: number; y: number } } | null;
};

export function fail(code: string, message: string): never {
  throw new MachineDesktopError(code, message);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function cleanLabel(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, LABEL_MAX) : null;
}

export function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** The lease holder id for a caller's token on its socket. */
export function machineDesktopHolderId(caller: MachineDesktopCaller, token: unknown): string {
  const connectionId = text(caller.connectionId);
  if (!connectionId) fail(CODES.invalidArgs, "This needs a live sync connection.");
  const value = text(token);
  if (!value || value.length > TOKEN_MAX) fail(CODES.invalidArgs, "controllerId must be a token of at most 128 characters.");
  return `machine:${connectionId}:${value}`;
}

export function holderPrefix(connectionId: string): string {
  return `machine:${connectionId}:`;
}

/** Session-local point → the seat's global point, or a refusal. */
const globalPoint = (session: InputSession, value: unknown, name: string): { x: number; y: number } => {
  const display = session.display;
  if (!display) fail(CODES.sessionNotFound, "That desktop has no screen right now.");
  if (!isRecord(value)) fail(CODES.invalidArgs, `${name} needs x and y.`);
  const x = finite(value.x);
  const y = finite(value.y);
  if (x === null || y === null) fail(CODES.invalidArgs, `${name} needs x and y.`);
  if (x < 0 || y < 0 || x > display.width || y > display.height) {
    fail(CODES.pointOutside, `That point is outside the desktop (0–${display.width} × 0–${display.height}).`);
  }
  return { x: display.origin.x + x, y: display.origin.y + y };
};

const modifiersOf = (value: unknown, physicalPress = false): string[] | undefined => {
  if (value == null) return undefined;
  if (!Array.isArray(value) || value.length > 6) fail(CODES.invalidArgs, "modifiers must be a short list.");
  return value.map((entry) => {
    const name = typeof entry === "string" ? entry.trim().toLowerCase() : "";
    if (physicalPress && name === "meta") return name;
    if (!MODIFIERS.has(name)) fail(CODES.invalidArgs, `Unknown modifier '${String(entry)}'.`);
    return name;
  });
};

/** A click count of 1 to 3 (a triple click selects a line); anything else is 1. */
const clickCount = (raw: Record<string, unknown>): 1 | 2 | 3 => {
  const value = raw.count ?? raw.clickCount;
  return value === 2 || value === 3 ? value : 1;
};

/** Only these fields of a call ever reach the seat. */
export const inputArgs = (session: InputSession, kind: MachineDesktopInputKind, raw: Record<string, unknown>): Record<string, unknown> => {
  switch (kind) {
    case "click": {
      const point = globalPoint(session, raw, "click");
      const button = raw.button === "right" ? "right" : "left";
      return { ...point, button, count: clickCount(raw), mode: "real" };
    }
    case "mouseDown":
    case "mouseUp": {
      const point = globalPoint(session, raw, kind);
      const modifiers = modifiersOf(raw.modifiers)?.map((name) =>
        HELD_MODIFIERS[name] ?? fail(CODES.invalidArgs, `This desktop cannot hold '${name}' with a mouse button.`));
      return {
        ...point,
        button: raw.button === "right" ? "right" : "left",
        ...(modifiers?.length ? { modifiers: [...new Set(modifiers)] } : {}),
        state: kind === "mouseDown" ? "down" : "up",
      };
    }
    case "move":
      return { ...globalPoint(session, raw, "move"), mode: "real" };
    case "scroll": {
      const point = globalPoint(session, raw, "scroll");
      const direction = typeof raw.direction === "string" ? raw.direction : "";
      if (!SCROLL_DIRECTIONS.has(direction)) fail(CODES.invalidArgs, "scroll needs direction up, down, left or right.");
      const amount = finite(raw.amount);
      return { ...point, direction, ...(amount !== null ? { amount: Math.max(1, Math.min(50, Math.round(amount))) } : {}), mode: "real" };
    }
    case "type": {
      const value = raw.text;
      if (typeof value !== "string" || !value.length) fail(CODES.invalidArgs, "type needs text.");
      if (Buffer.byteLength(value, "utf8") > TEXT_MAX_BYTES) fail(CODES.invalidArgs, "type text is limited to 4 KiB per call.");
      return { text: value, ...(raw.submit === true ? { submit: true } : {}), mode: "real" };
    }
    case "press": {
      const key = text(raw.key);
      if (!key || key.length > KEY_MAX) fail(CODES.invalidArgs, "press needs key.");
      const modifiers = modifiersOf(raw.modifiers, session.kind === "physical");
      return { key, ...(modifiers?.length ? { modifiers } : {}), mode: "real" };
    }
    case "drag": {
      const from = globalPoint(session, raw.from, "drag.from");
      const to = globalPoint(session, raw.to, "drag.to");
      const durationMs = finite(raw.durationMs);
      return { from, to, ...(durationMs !== null ? { durationMs: Math.max(0, Math.min(5000, Math.round(durationMs))) } : {}), mode: "real" };
    }
    case "releaseInput":
      return raw.button === "right" ? { button: "right" } : {};
  }
};
