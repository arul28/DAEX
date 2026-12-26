import type http from "node:http";
import { listenOnLoopbackPort } from "../shared/loopbackPort";

/**
 * Where Linear sends the browser back after a sign-in. The address is on file
 * with Linear, so it is fixed. The machine that runs the sign-in listens on it
 * (`linearOAuthService.ts`). When the browser is on another computer, that
 * computer's desktop app listens on it too and passes the request on
 * (`remoteRuntime/signInCallbackBridge.ts`).
 */
export const LINEAR_OAUTH_CALLBACK_HOST = "127.0.0.1";
export const LINEAR_OAUTH_CALLBACK_PORT = 19836;
export const LINEAR_OAUTH_CALLBACK_PATH = "/oauth/callback";
/** How long a sign-in waits for the browser to come back. */
export const LINEAR_OAUTH_SESSION_TTL_MS = 10 * 60 * 1000;

export function listenOnLinearCallbackPort(
  server: http.Server,
  stopped: () => boolean = () => false,
  port: number = LINEAR_OAUTH_CALLBACK_PORT,
): Promise<void> {
  return listenOnLoopbackPort(server, LINEAR_OAUTH_CALLBACK_HOST, port, stopped);
}
