import type { SyncRemoteCommandAction, SyncRemoteCommandPolicy } from "../../../../desktop/src/shared/types/sync";
import type { SurfaceStreamKind } from "../../../../desktop/src/shared/types/surfaceStream";
import { readSurfaceGrantRequest, readSurfaceTarget } from "./surfaceStreamRequests";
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

/** Live video and live input for App Control apps and browser tabs. */
export function createSurfaceStreamRemoteCommandHandlers(service: SurfaceStreamService): Entry[] {
  const ticket = (action: SyncRemoteCommandAction, surface: SurfaceStreamKind): Entry => ({
    action,
    policy: WATCH,
    handler: async (payload, { peerId }) => service.ticket(readSurfaceTarget(surface, payload), { peerId }),
  });
  const grant = (action: SyncRemoteCommandAction, surface: SurfaceStreamKind): Entry => ({
    action,
    policy: DRIVE,
    handler: async (payload, { peerId }) =>
      service.grant(readSurfaceTarget(surface, payload), readSurfaceGrantRequest(payload), peerId),
  });
  return [
    ticket("appControl.streamTicket", "app-control"),
    grant("appControl.controlGrant", "app-control"),
    ticket("workTools.browserStreamTicket", "browser"),
    grant("workTools.browserControlGrant", "browser"),
  ];
}
