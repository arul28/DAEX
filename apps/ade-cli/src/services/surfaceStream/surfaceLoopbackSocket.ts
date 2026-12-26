import type { Server } from "node:http";
import { WebSocketServer } from "ws";
import { bindLoopbackServer } from "../../../../desktop/src/main/services/media/loopbackTokenServer";
import { SURFACE_INPUT_MESSAGE_MAX_BYTES } from "../../../../desktop/src/shared/types/surfaceStream";
import { tryRouteAppleStreamSocket, type AppleStreamSocketRouter } from "../sync/appleStreamListenerRoute";

/**
 * The live view's socket for this machine's own desktop windows. They reach
 * the brain over a pipe, which carries no binary video, so a ticket names a
 * loopback port that takes nothing but a ticketed upgrade. Opened on first use.
 */
export function createSurfaceLoopbackSocket(router: AppleStreamSocketRouter) {
  let bound: Promise<{ server: Server; port: number }> | null = null;

  const open = async (): Promise<{ server: Server; port: number }> => {
    const listening = await bindLoopbackServer((_request, response) => {
      response.writeHead(404).end();
    }, { bindErrorMessage: "The live view could not open a loopback port." });
    const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: SURFACE_INPUT_MESSAGE_MAX_BYTES });
    listening.server.on("upgrade", (request, socket, head) => {
      const ticket = router.ticketFromUrl(request.url ?? null);
      if (!ticket || !router.hasTicket?.(ticket)) {
        socket.destroy();
        return;
      }
      sockets.handleUpgrade(request, socket, head, (ws) => {
        tryRouteAppleStreamSocket(ws as unknown as Parameters<typeof tryRouteAppleStreamSocket>[0], request, router);
      });
    });
    listening.server.unref();
    return listening;
  };

  return {
    async port(): Promise<number> {
      bound ??= open();
      bound.catch(() => {
        bound = null;
      });
      return (await bound).port;
    },
    close(): void {
      void bound?.then(({ server }) => server.close(), () => {});
    },
  };
}
