import type http from "node:http";

/**
 * Where Linear sends the browser back after a sign-in. The address is on file
 * with Linear, so it is fixed. The machine that runs the sign-in listens on it
 * (`linearOAuthService.ts`). When the browser is on another computer, that
 * computer's desktop app listens on it too and passes the request on
 * (`remoteRuntime/linearSignInBridge.ts`).
 */
export const LINEAR_OAUTH_CALLBACK_HOST = "127.0.0.1";
export const LINEAR_OAUTH_CALLBACK_PORT = 19836;
export const LINEAR_OAUTH_CALLBACK_PATH = "/oauth/callback";
/** How long a sign-in waits for the browser to come back. */
export const LINEAR_OAUTH_SESSION_TTL_MS = 10 * 60 * 1000;

const CALLBACK_PORT_WAIT_MS = 500;
const CALLBACK_PORT_RETRY_MS = 25;

export function isAddressInUseError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ("code" in error && error.code === "EADDRINUSE") return true;
  return error instanceof Error && (
    error.message.includes("EADDRINUSE") || error.message.includes("address already in use")
  );
}

function listenOnce(server: http.Server, port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      server.off("listening", onListening);
      server.off("error", onError);
      server.off("close", onClose);
    };
    const onListening = () => {
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Linear OAuth callback server closed before it started."));
    };
    server.once("error", onError);
    server.once("close", onClose);
    // Not `listen`'s callback: a try that fails would leave it on the server for the next try.
    server.once("listening", onListening);
    server.listen(port, LINEAR_OAUTH_CALLBACK_HOST);
  });
}

/**
 * Listens on the fixed callback port. The system can hold the port for a moment
 * after the last sign-in's listener closed, so a port in use is asked for again
 * for a short time before it counts as another app's.
 */
export async function listenOnLinearCallbackPort(
  server: http.Server,
  stopped: () => boolean = () => false,
  port: number = LINEAR_OAUTH_CALLBACK_PORT,
): Promise<void> {
  const deadline = Date.now() + CALLBACK_PORT_WAIT_MS;
  for (;;) {
    try {
      return await listenOnce(server, port);
    } catch (error) {
      if (!isAddressInUseError(error) || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, CALLBACK_PORT_RETRY_MS));
      if (stopped()) throw error;
    }
  }
}
