import { ROUTE_STAGGER_MS } from "./pairedRuntimeRoutes";
import type { AccountMachineAdoptionRoute } from "../../../shared/accountDirectory";

// Only pre-authentication work belongs here. A losing hello could rotate the
// peer's credentials even if the client discarded its reply.
export function raceAdoptionRoutes<T extends { connection: { close(): void } }>(
  routes: readonly AccountMachineAdoptionRoute[],
  signal: AbortSignal | undefined,
  verify: (route: AccountMachineAdoptionRoute, signal: AbortSignal) => Promise<T>,
  failed: (route: AccountMachineAdoptionRoute, error: unknown) => void,
): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    let next = 0;
    let pending = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      controller.abort();
    }
    function cancel() {
      finish();
      reject(signal?.reason);
    }
    function launch() {
      clearTimeout(timer);
      const route = routes[next++];
      if (!route) {
        if (!pending) {
          finish();
          resolve(null);
        }
        return;
      }
      pending++;
      // Allow the relay readiness negotiation before dialing a second relay.
      if (next < routes.length) {
        const anotherRelay = route.kind === "relay" && routes[next].kind === "relay";
        timer = setTimeout(launch, anotherRelay ? 400 : ROUTE_STAGGER_MS);
      }
      void verify(route, controller.signal).then((winner) => {
        if (controller.signal.aborted) {
          winner.connection.close();
          return;
        }
        finish();
        resolve(winner);
      }, (error) => {
        if (controller.signal.aborted) return;
        try {
          failed(route, error);
        } catch (fatal) {
          finish();
          reject(fatal);
          return;
        }
        pending--;
        launch();
      });
    }
    if (signal?.aborted) return cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    launch();
  });
}
