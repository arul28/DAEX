import type {
  SurfaceControlGrant,
  SurfaceControlGrantArgs,
  SurfaceStreamTarget,
  SurfaceStreamTicket,
} from "../../../shared/types/surfaceStream";
import { resolveAppleStreamUrl, withStreamTicketToken } from "./streamTicket";
import type { CommandCaller } from "./infra/commandCaller";
import type { AdeNamespace } from "./types";

/**
 * Live video of the lane's app and of browser tabs for the hosted web client:
 * the same viewers as the desktop, over the sync commands the phone uses. The
 * ticket's path becomes a `ws(s)://` address on this tab's own connection. A
 * scout's tab goes through its home (`scoutAwareToolCommands`), by the `laneId`.
 *
 * A host without the commands rejects, and the viewer shows the
 * picture-by-picture view it always had.
 */
export function createSurfaceStreamMembers(
  commands: Pick<CommandCaller, "call">,
  getEndpoint: () => string | null,
): Required<Pick<AdeNamespace<"workTools">, "surfaceStreamTicket" | "surfaceControlGrant">> {
  const target = (args: SurfaceStreamTarget): Record<string, string> => ({
    ...(args.surface === "browser" ? { tabId: args.tabId } : {}),
    ...(args.laneId ? { laneId: args.laneId } : {}),
  });
  return {
    surfaceStreamTicket: async (args: SurfaceStreamTarget) => {
      const ticket = await commands.call<SurfaceStreamTicket>(
        args.surface === "browser" ? "workTools.browserStreamTicket" : "appControl.streamTicket",
        target(args),
        { idempotent: false },
      );
      const { url } = withStreamTicketToken(resolveAppleStreamUrl(getEndpoint(), ticket.path), ticket);
      return { ...ticket, url };
    },
    surfaceControlGrant: (args: SurfaceControlGrantArgs) => commands.call<SurfaceControlGrant>(
      args.surface === "browser" ? "workTools.browserControlGrant" : "appControl.controlGrant",
      {
        ...target(args),
        viewerId: args.viewerId,
        ...(args.sessionId ? { sessionId: args.sessionId } : {}),
        ...(args.renew ? { renew: true } : {}),
        ...(args.revoke ? { revoke: true } : {}),
      },
      { idempotent: false },
    ),
  };
}
