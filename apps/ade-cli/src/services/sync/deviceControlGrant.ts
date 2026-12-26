import type { SyncRemoteCommandAction, SyncRemoteCommandPolicy } from "../../../../desktop/src/shared/types/sync";
import type { AppleStreamTicketIssuer } from "./appleRemoteCommands";

/*
 * `apple.controlGrant` and `android.controlGrant`: let one viewer's stream
 * socket carry live input for a short time, or renew that.
 *
 * The grant stands in for `apple.input` and `android.input`, so it has their
 * policy. It is never queued: one replayed later would open control that nobody
 * asks for any more. Whether this chat may drive this device is the relay's own
 * rule, asked here and again for every message (`appleStreamLiveInput.ts`).
 */
export function controlGrantCommand(deps: {
  action: "apple.controlGrant" | "android.controlGrant";
  streamRelay: AppleStreamTicketIssuer | null | undefined;
  /**
   * The lane, chat and device a grant is for. Not a promise: with a wait here,
   * a revoke sent after the grant could be handled before it, and the late
   * grant would open control again.
   */
  target: (payload: Record<string, unknown>) => { laneId: string; chatSessionId: string | null; deviceUdid: string };
}): {
  action: SyncRemoteCommandAction;
  policy: SyncRemoteCommandPolicy;
  handler: (payload: Record<string, unknown>, context?: { peerId?: string | null }) => Promise<unknown>;
} {
  const { action, streamRelay, target } = deps;
  const named = (payload: Record<string, unknown>, key: string): string => {
    const value = payload[key];
    if (typeof value !== "string" || !value.trim()) throw new Error(`${action} requires ${key}.`);
    return value.trim();
  };
  return {
    action,
    policy: { viewerAllowed: false, controllerAllowed: true, queueable: false },
    handler: async (payload, context) => {
      const viewerId = named(payload, "viewerId");
      const peerId = context?.peerId ?? null;
      if (!streamRelay?.grantControl || !streamRelay.revokeControl) {
        throw new Error("Live input is not available in this runtime.");
      }
      // Giving control back is always allowed, also when another chat has
      // claimed the device since.
      if (payload.revoke === true) {
        return streamRelay.revokeControl({ viewerId, laneId: named(payload, "laneId"), peerId });
      }
      return streamRelay.grantControl({ viewerId, peerId, ...target(payload) });
    },
  };
}

/** Whether the socket behind this ticket can take live input once its viewer holds a grant. */
export function offersLiveInput(ticket: { viewerId?: string }, streamRelay: AppleStreamTicketIssuer): boolean {
  return Boolean(ticket.viewerId && streamRelay.grantControl && streamRelay.liveInputAvailable?.());
}
