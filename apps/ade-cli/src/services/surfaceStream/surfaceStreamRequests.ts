import type { SurfaceStreamKind, SurfaceStreamTarget } from "../../../../desktop/src/shared/types/surfaceStream";

/** What a ticket or grant call carries, read once for the phone, the web client and the desktops. */

const ID_MAX_CHARS = 256;

function optionalText(payload: Record<string, unknown>, field: string): string | null {
  const value = payload[field];
  return typeof value === "string" && value.trim() && value.length <= ID_MAX_CHARS ? value.trim() : null;
}

export function requiredText(payload: Record<string, unknown>, field: string): string {
  const value = optionalText(payload, field);
  if (value == null) throw new Error(`The live view needs ${field}.`);
  return value;
}

/** A desktop window as a peer. It tells one window's viewer from another's, so a renewal never takes control back from it. */
export function desktopPeerId(payload: Record<string, unknown>): string {
  return `desktop:${requiredText(payload, "clientId")}`;
}

/** The `app_control` actions with which a desktop window without live video drives the lane's app. */
const DESKTOP_APP_INPUT_ACTIONS = new Set(["click", "typeText", "scroll", "dispatchKey", "switchWindow", "attachToTarget"]);

/**
 * A desktop window's own input to the lane's app (`app_control`), which names
 * the window as its live view does. Null for every other call: an agent's, a
 * terminal's, or an action that is no input. A chat with no lane of its own
 * names only itself, and `laneOf` finds the lane App Control would use.
 */
export async function readDesktopAppInput(
  action: string,
  input: Record<string, unknown>,
  laneOf: (ref: Record<string, unknown>) => Promise<string | null>,
): Promise<{
  target: SurfaceStreamTarget;
  peerId: string;
  args: Record<string, unknown>;
} | null> {
  if (!DESKTOP_APP_INPUT_ACTIONS.has(action) || !optionalText(input, "clientId")) return null;
  const { clientId: _window, ...args } = input;
  const laneId = optionalText(input, "laneId") ?? await laneOf(args);
  if (!laneId) return null;
  return { target: { surface: "app-control", laneId }, peerId: desktopPeerId(input), args: { ...args, laneId } };
}

/**
 * The device in a peer id. A sync client's is `[scope, device, account]` as
 * JSON, and one phone can come through two scopes. Any other id is whole.
 */
export function peerDevice(peerId: string | null): string | null {
  if (!peerId?.startsWith("[")) return peerId;
  try {
    const device = (JSON.parse(peerId) as unknown[])[1];
    return typeof device === "string" && device ? device : null;
  } catch {
    return null;
  }
}

export function readSurfaceTarget(surface: SurfaceStreamKind, payload: Record<string, unknown>): SurfaceStreamTarget {
  return surface === "browser"
    ? { surface, tabId: requiredText(payload, "tabId") }
    : { surface, laneId: requiredText(payload, "laneId") };
}

export type SurfaceGrantRequest = {
  viewerId: string;
  /** App Control's, from the ticket. */
  sessionId: string | null;
  renew: boolean;
  revoke: boolean;
};

export function readSurfaceGrantRequest(payload: Record<string, unknown>): SurfaceGrantRequest {
  return {
    viewerId: requiredText(payload, "viewerId"),
    sessionId: optionalText(payload, "sessionId"),
    renew: payload.renew === true,
    revoke: payload.revoke === true,
  };
}
