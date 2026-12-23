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
