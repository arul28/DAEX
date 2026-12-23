/**
 * The live view of an App Control app or a browser tab: one binary video
 * socket that also carries a controller's live input.
 *
 * The socket is the device viewers' own (`/apple/stream/<ticket>`, 12-byte
 * records from `videoRecords.ts`, `ack` / `visible` / `hidden` / `keyframe`
 * from the viewer), so a phone, a web tab and a desktop on another machine
 * all reach it the way they reach a simulator. What differs is the codec
 * (`jpeg` where no encoder runs) and the input messages below.
 */

import { VIDEO_RECORD_HEADER_BYTES, VIDEO_RECORD_TYPE_CONFIG } from "./videoRecords";

/** Config record `codec` when every access unit is one whole JPEG picture. */
export const SURFACE_STREAM_JPEG_CODEC = "jpeg";

export type SurfaceStreamKind = "app-control" | "browser";
export type SurfaceStreamCodec = "h264" | "jpeg";

/** The JSON of a config record. A new one replaces the picture's size and geometry. */
export type SurfaceStreamConfig = {
  codec: string;
  width: number;
  height: number;
  annexB: boolean;
  /** The page's own size in CSS px: what the host places live input with, and a viewer a hit test. App Control only. */
  viewportWidth?: number;
  viewportHeight?: number;
};

/** What a config record says, or null for any other record. Its fields are as the sender wrote them. */
export function readSurfaceConfigRecord(record: Uint8Array): Partial<SurfaceStreamConfig> | null {
  if (record.byteLength <= VIDEO_RECORD_HEADER_BYTES || record[4] !== VIDEO_RECORD_TYPE_CONFIG) return null;
  try {
    const value = JSON.parse(new TextDecoder().decode(record.subarray(VIDEO_RECORD_HEADER_BYTES))) as unknown;
    return value && typeof value === "object" ? value as Partial<SurfaceStreamConfig> : null;
  } catch {
    return null;
  }
}

/** The answer to `appControl.streamTicket` and `workTools.browserStreamTicket`. */
export type SurfaceStreamTicket = {
  /** Absolute only for a desktop viewer, whose socket is this machine's own. Others dial `path` on the host they are on. */
  url: string | null;
  path: string;
  token: string;
  ticket: string;
  viewerId: string;
  expiresAt: string;
  /** What it was opened as. The config record says what it is. */
  codec: SurfaceStreamCodec;
  /** App Control: the app session the picture is of. */
  sessionId?: string | null;
};

/** What a desktop or web viewer watches (`work_tools.surfaceStreamTicket`). */
export type SurfaceStreamTarget =
  | { surface: "browser"; tabId: string }
  | { surface: "app-control"; laneId: string };
/** `sessionId`: App Control's, from the ticket. A grant is for one app session. */
export type SurfaceControlGrantArgs = SurfaceStreamTarget & {
  viewerId: string;
  sessionId?: string;
  renew?: boolean;
  revoke?: boolean;
};

/** The answer to `appControl.controlGrant` and `workTools.browserControlGrant`. */
export type SurfaceControlGrant = { ok: true; expiresInMs: number };
/** A grant ends this long after it was given or renewed. A viewer in control renews well before. */
export const SURFACE_CONTROL_GRANT_TTL_MS = 30_000;
/**
 * A viewer drops input that waited longer than this for its grant: it would
 * land on another picture. The iPhone app has the same limit
 * (`waitingInputAge`), so the host must answer a grant well within it.
 */
export const SURFACE_WAITING_INPUT_MAX_AGE_MS = 1_500;

/**
 * The host's `{t:"control"}` note: this viewer no longer drives the surface.
 * `taken`: another device took control, so stop asking. `ended`: the grant ran
 * out or the surface changed, so a viewer still in control may ask again.
 */
export type SurfaceControlNote = { t: "control"; state: "taken" | "ended" };

/** This host has no live video for that surface: use the picture-by-picture path. */
export const SURFACE_STREAM_UNAVAILABLE_CODE = "SURFACE_STREAM_UNAVAILABLE";
/** The app is not connected, or the tab is not open. Nothing to show on any path. */
export const SURFACE_STREAM_NOT_RUNNING_CODE = "SURFACE_STREAM_NOT_RUNNING";
/** The video did not start this time. Worth asking again. */
export const SURFACE_STREAM_FAILED_CODE = "SURFACE_STREAM_FAILED";
/** One code for "no such viewer", "another surface's" and "another device's": it says nothing about the id. */
export const SURFACE_STREAM_VIEWER_UNKNOWN_CODE = "SURFACE_STREAM_VIEWER_UNKNOWN";
export const SURFACE_CONTROL_TAKEN_CODE = "SURFACE_CONTROL_TAKEN";

export const SURFACE_INPUT_BUTTONS = ["left", "right", "middle"] as const;
export type SurfaceInputButton = (typeof SURFACE_INPUT_BUTTONS)[number];
export const SURFACE_INPUT_MODIFIERS = ["Control", "Meta", "Alt", "Shift"] as const;
export type SurfaceInputModifier = (typeof SURFACE_INPUT_MODIFIERS)[number];

/** Longest text one message types. */
export const SURFACE_INPUT_TEXT_MAX_CHARS = 2_000;
/** Longest message the host reads. */
export const SURFACE_INPUT_MESSAGE_MAX_BYTES = 12 * 1024;
/** One wheel message moves at most this many pictures. */
export const SURFACE_WHEEL_MAX_PICTURES = 4;

/**
 * One live input. Points and wheel distances are fractions of the picture, so
 * the viewer's size never matters: the page moves under the finger one to one.
 */
export type SurfaceInputEvent =
  | { t: "ptr"; p: "move"; x: number; y: number; m?: SurfaceInputModifier[] }
  | { t: "ptr"; p: "down"; x: number; y: number; b?: SurfaceInputButton; c?: number; m?: SurfaceInputModifier[] }
  | { t: "ptr"; p: "up"; x: number; y: number }
  | { t: "ptr"; p: "cancel" }
  | { t: "wheel"; x: number; y: number; dx: number; dy: number; m?: SurfaceInputModifier[] }
  | { t: "key"; k: string; m?: SurfaceInputModifier[] }
  | { t: "text"; s: string };

export function isSurfaceInputMessage(message: Record<string, unknown>): boolean {
  return message.t === "ptr" || message.t === "wheel" || message.t === "key" || message.t === "text";
}

function fraction(value: unknown): number | null {
  return typeof value === "number" && value >= 0 && value <= 1 ? value : null;
}

function wheelDistance(value: unknown): number | null {
  if (value == null) return 0;
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(-SURFACE_WHEEL_MAX_PICTURES, Math.min(SURFACE_WHEEL_MAX_PICTURES, value));
}

/** Null when the list names something that is not a modifier. */
export function readSurfaceModifiers(value: unknown): SurfaceInputModifier[] | null {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > SURFACE_INPUT_MODIFIERS.length) return null;
  const modifiers: SurfaceInputModifier[] = [];
  for (const raw of value) {
    const modifier = SURFACE_INPUT_MODIFIERS.find((allowed) => allowed === raw);
    if (!modifier) return null;
    if (!modifiers.includes(modifier)) modifiers.push(modifier);
  }
  return modifiers;
}

/** Characters no typed text may carry. Tab and line feed are typing. */
export function hasControlCharacters(text: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u0008\u000b-\u001f\u007f]/.test(text);
}

/** The event off the wire, rebuilt from the allowed fields only. Null for anything else. */
export function readSurfaceInputEvent(message: Record<string, unknown>): SurfaceInputEvent | null {
  if (message.t === "text") {
    const s = message.s;
    if (typeof s !== "string" || !s || s.length > SURFACE_INPUT_TEXT_MAX_CHARS) return null;
    return hasControlCharacters(s) ? null : { t: "text", s };
  }
  const modifiers = readSurfaceModifiers(message.m);
  if (!modifiers) return null;
  const m = modifiers.length ? { m: modifiers } : {};
  if (message.t === "key") {
    const k = message.k;
    return typeof k === "string" && k.length > 0 && k.length <= 32 ? { t: "key", k, ...m } : null;
  }
  if (message.t === "ptr" && message.p === "cancel") return { t: "ptr", p: "cancel" };
  const x = fraction(message.x);
  const y = fraction(message.y);
  if (x == null || y == null) return null;
  if (message.t === "wheel") {
    const dx = wheelDistance(message.dx);
    const dy = wheelDistance(message.dy);
    return dx == null || dy == null || (dx === 0 && dy === 0) ? null : { t: "wheel", x, y, dx, dy, ...m };
  }
  if (message.t !== "ptr") return null;
  if (message.p === "move") return { t: "ptr", p: "move", x, y, ...m };
  if (message.p === "up") return { t: "ptr", p: "up", x, y };
  if (message.p !== "down") return null;
  const b = message.b == null ? "left" : SURFACE_INPUT_BUTTONS.find((allowed) => allowed === message.b);
  const c = message.c == null ? 1 : message.c;
  if (!b || (c !== 1 && c !== 2 && c !== 3)) return null;
  return { t: "ptr", p: "down", x, y, b, c, ...m };
}
