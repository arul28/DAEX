import type { SyncRemoteCommandAction, SyncRemoteCommandPolicy } from "../../../../desktop/src/shared/types/sync";
import type { SurfaceStreamService } from "./surfaceStreamService";

type Handler = (payload: Record<string, unknown>, context: { peerId: string | null }) => Promise<unknown>;
type Entry = { action: SyncRemoteCommandAction; policy: SyncRemoteCommandPolicy; handler: Handler };

/** Watching is a viewer's. */
const WATCH: SyncRemoteCommandPolicy = { viewerAllowed: true, queueable: false };
/**
 * Driving is a controller's, like the input commands the socket stands in for.
 * Never queued: a grant replayed later would open control nobody asks for any more.
 */
const DRIVE: SyncRemoteCommandPolicy = { viewerAllowed: false, controllerAllowed: true, queueable: false };

function text(payload: Record<string, unknown>, field: string, action: string): string {
  const value = payload[field];
  if (typeof value === "string" && value.trim() && value.length <= 256) return value.trim();
  throw new Error(`${action} requires ${field}.`);
}

/** Live video and live input for App Control apps and browser tabs. */
export function createSurfaceStreamRemoteCommandHandlers(service: SurfaceStreamService): Entry[] {
  const grantArgs = (payload: Record<string, unknown>, action: string, peerId: string | null) => ({
    viewerId: text(payload, "viewerId", action),
    peerId,
    renew: payload.renew === true,
    revoke: payload.revoke === true,
  });
  return [
    {
      action: "appControl.streamTicket",
      policy: WATCH,
      handler: async (payload, { peerId }) => service.appControlTicket({
        laneId: text(payload, "laneId", "appControl.streamTicket"),
        maxLongEdge: payload.maxLongEdge,
        peerId,
      }),
    },
    {
      action: "appControl.controlGrant",
      policy: DRIVE,
      handler: async (payload, { peerId }) => service.appControlGrant({
        laneId: text(payload, "laneId", "appControl.controlGrant"),
        sessionId: payload.revoke === true ? "" : text(payload, "sessionId", "appControl.controlGrant"),
        ...grantArgs(payload, "appControl.controlGrant", peerId),
      }),
    },
    {
      action: "workTools.browserStreamTicket",
      policy: WATCH,
      handler: async (payload, { peerId }) => service.browserTicket({
        tabId: text(payload, "tabId", "workTools.browserStreamTicket"),
        maxLongEdge: payload.maxLongEdge,
        peerId,
      }),
    },
    {
      action: "workTools.browserControlGrant",
      policy: DRIVE,
      handler: async (payload, { peerId }) => service.browserGrant({
        tabId: text(payload, "tabId", "workTools.browserControlGrant"),
        ...grantArgs(payload, "workTools.browserControlGrant", peerId),
      }),
    },
  ];
}
