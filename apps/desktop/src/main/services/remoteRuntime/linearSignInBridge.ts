import http from "node:http";
import { pipeline } from "node:stream/promises";
import { BRAND } from "../../../shared/brand";
import { AdeExpectedError } from "../../../shared/expectedError";
import type { CtoStartLinearOAuthResult, RemoteRuntimeLinearSignInArgs } from "../../../shared/types";
import {
  isAddressInUseError,
  LINEAR_OAUTH_CALLBACK_HOST,
  LINEAR_OAUTH_CALLBACK_PATH,
  LINEAR_OAUTH_CALLBACK_PORT,
  LINEAR_OAUTH_SESSION_TTL_MS,
  listenOnLinearCallbackPort,
} from "../cto/linearOAuthCallbackPort";
import type { Logger } from "../logging/logger";

/**
 * Linear's browser sign-in for a project on another computer.
 *
 * Linear sends the browser back to a fixed address on the computer the browser
 * runs on, but the sign-in waits on the project's machine. So this computer
 * listens on that address for as long as the sign-in is open, and passes the
 * one callback request through the machine's port forward. The machine keeps
 * the state, the PKCE verifier and the token: only the callback's own address
 * line crosses, never the browser's cookies.
 *
 * The callback port is one per computer, so one sign-in is open at a time and
 * a new one replaces it.
 */

/** How long a closing sign-in waits for the browser to get its last page. */
const DRAIN_MS = 5_000;
/** How long the machine's sign-in gets to answer the check made before the browser opens. */
const REACH_TIMEOUT_MS = 15_000;
const TEXT = "text/plain; charset=utf-8";

export type LinearSignInMachine = {
  targetId: string;
  name: string;
  /** One runtime action on the project there; answers its result. */
  call(domain: string, action: string, args?: Record<string, unknown>): Promise<unknown>;
};

type Purpose = RemoteRuntimeLinearSignInArgs["purpose"];

/** The action that starts each kind of sign-in. Both make the same kind of session, which one action cancels. */
export const LINEAR_SIGN_IN_START_ACTION = {
  user: { domain: "linear_oauth", action: "startSession" },
  "agent-install": { domain: "linear_agent", action: "startInstall" },
} as const satisfies Record<Purpose, { domain: string; action: string }>;

type OpenSignIn = {
  machine: LinearSignInMachine;
  server: http.Server;
  sessionId: string | null;
  timer: ReturnType<typeof setTimeout> | null;
  closed: Promise<void> | null;
};

export function createLinearSignInBridge(deps: {
  /** The local end of a forward to the machine's callback port; made again when its link came back. */
  ensureForward(targetId: string): Promise<{ localHost: string; localPort: number }>;
  releaseForward(targetId: string): Promise<void>;
  logger?: Pick<Logger, "warn"> | null;
  /** Test seams. Production listens on Linear's port for as long as the sign-in lives. */
  callbackPort?: number;
  ttlMs?: number;
}) {
  const callbackPort = deps.callbackPort ?? LINEAR_OAUTH_CALLBACK_PORT;
  let open: OpenSignIn | null = null;
  let startTail: Promise<unknown> = Promise.resolve();

  // Never logs a request's address: it carries the authorization code.
  const warn = (event: string, signIn: OpenSignIn, error: unknown): void => {
    deps.logger?.warn(`linear_sign_in_bridge.${event}`, {
      targetId: signIn.machine.targetId,
      error: error instanceof Error ? error.message : String(error),
    });
  };

  const cancelOnMachine = (signIn: OpenSignIn, sessionId: string): void => {
    void signIn.machine.call("linear_oauth", "cancelSession", { sessionId })
      .catch((error: unknown) => warn("cancel_failed", signIn, error));
  };

  const close = (signIn: OpenSignIn, options: { cancel?: boolean; force?: boolean } = {}): Promise<void> => {
    if (!signIn.closed) {
      if (signIn.timer) clearTimeout(signIn.timer);
      if (options.cancel && signIn.sessionId) cancelOnMachine(signIn, signIn.sessionId);
      const force = setTimeout(() => signIn.server.closeAllConnections(), DRAIN_MS);
      force.unref?.();
      const drained = new Promise<void>((resolve) => signIn.server.close(() => resolve()));
      signIn.server.closeIdleConnections();
      signIn.closed = drained.then(async () => {
        clearTimeout(force);
        await deps.releaseForward(signIn.machine.targetId)
          .catch((error: unknown) => warn("release_failed", signIn, error));
        if (open === signIn) open = null;
      });
    }
    if (options.force) signIn.server.closeAllConnections();
    return signIn.closed;
  };

  /** One GET to the sign-in on its machine. `onAnswer` settles before this does. */
  const requestMachine = async (
    signIn: OpenSignIn,
    address: string,
    onAnswer: (answer: http.IncomingMessage) => Promise<void>,
    signal: AbortSignal,
  ): Promise<void> => {
    const forward = await deps.ensureForward(signIn.machine.targetId);
    const answer = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http.get({
        host: forward.localHost,
        port: forward.localPort,
        path: address,
        headers: { host: `${LINEAR_OAUTH_CALLBACK_HOST}:${callbackPort}` },
        agent: false,
        signal,
      }, resolve).once("error", reject);
    });
    // The forward's own "nothing is listening there" page; the sign-in never answers 502.
    if (answer.statusCode === 502) {
      answer.resume();
      throw new Error(`The sign-in on ${signIn.machine.name} is not listening.`);
    }
    await onAnswer(answer);
  };

  const passCallback = async (
    signIn: OpenSignIn,
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ): Promise<void> => {
    const address = request.url ?? "";
    if (request.method !== "GET" || address.split("?")[0] !== LINEAR_OAUTH_CALLBACK_PATH) {
      response.writeHead(404, { "content-type": TEXT }).end("Not found.");
      return;
    }
    const browserGone = new AbortController();
    response.once("close", () => browserGone.abort());
    try {
      await requestMachine(signIn, address, async (answer) => {
        response.writeHead(answer.statusCode ?? 500, {
          "content-type": answer.headers["content-type"] ?? TEXT,
          connection: "close",
        });
        await pipeline(answer, response);
        // Signed in: no one needs to ask again before the port is free.
        if (answer.statusCode === 200) void close(signIn);
      }, browserGone.signal);
    } catch (error) {
      if (browserGone.signal.aborted) return;
      warn("callback_failed", signIn, error);
      if (response.headersSent) {
        response.destroy();
        return;
      }
      response.writeHead(502, { "content-type": TEXT })
        .end(`${BRAND.NAME} could not reach ${signIn.machine.name}. Return to ${BRAND.NAME} and start the Linear sign-in again.`);
    }
  };

  const portInUse = (where: string, cause: unknown): Error => new AdeExpectedError(
    `Linear sign-in cannot start because port ${callbackPort} is already in use on ${where}. `
      + "Stop the sign-in or the app that uses it there, then try again.",
    "user",
    { cause },
  );

  const cancelled = (): Error => new AdeExpectedError("The Linear sign-in was cancelled.", "user");

  const startOnce = async (machine: LinearSignInMachine, purpose: Purpose): Promise<CtoStartLinearOAuthResult> => {
    if (open) await close(open, { cancel: true, force: true });
    const signIn: OpenSignIn = {
      machine,
      server: http.createServer((request, response) => void passCallback(signIn, request, response)),
      sessionId: null,
      timer: null,
      closed: null,
    };
    try {
      await listenOnLinearCallbackPort(signIn.server, undefined, callbackPort);
    } catch (error) {
      throw isAddressInUseError(error) ? portInUse("this computer", error) : error;
    }
    open = signIn;
    try {
      const { domain, action } = LINEAR_SIGN_IN_START_ACTION[purpose];
      const session = await machine.call(domain, action).catch((error: unknown) => {
        // The machine's own refusal names only a loopback address, which reads as this computer.
        const message = error instanceof Error ? error.message : "";
        throw message.includes(`port ${LINEAR_OAUTH_CALLBACK_PORT} is already in use`)
          ? portInUse(machine.name, error)
          : error;
      }) as CtoStartLinearOAuthResult;
      signIn.sessionId = session.sessionId;
      // Closed while the machine answered: a local sign-in took the port, or the machine was disconnected.
      if (signIn.closed) {
        cancelOnMachine(signIn, session.sessionId);
        throw cancelled();
      }
      // Before the browser opens: a machine that forwards no ports must fail
      // here, not after the person approved. With no `state` the sign-in
      // refuses the request and stays open.
      await requestMachine(signIn, LINEAR_OAUTH_CALLBACK_PATH, async (answer) => {
        answer.resume();
      }, AbortSignal.timeout(REACH_TIMEOUT_MS)).catch((error: unknown) => {
        throw new AdeExpectedError(
          `This computer cannot reach the Linear sign-in on ${machine.name}. `
            + `Check that ${BRAND.NAME} is up to date there, then try again. `
            + `(${error instanceof Error ? error.message : String(error)})`,
          "environment",
          { cause: error },
        );
      });
      if (signIn.closed) throw cancelled();
      signIn.timer = setTimeout(() => void close(signIn, { cancel: true, force: true }), deps.ttlMs ?? LINEAR_OAUTH_SESSION_TTL_MS);
      signIn.timer.unref?.();
      return session;
    } catch (error) {
      await close(signIn, { cancel: true, force: true });
      throw error;
    }
  };

  return {
    /** Listens here, starts the sign-in on its machine, and answers once a callback can reach it. */
    start(machine: LinearSignInMachine, purpose: Purpose): Promise<CtoStartLinearOAuthResult> {
      const work = startTail.then(() => startOnce(machine, purpose));
      startTail = work.catch(() => undefined);
      return work;
    },
    /** The sign-in ended on its machine. Another session's id changes nothing. */
    async end(sessionId: string): Promise<void> {
      if (open?.sessionId === sessionId) await close(open);
    },
    /** Cancels the open sign-in, when `which` takes its machine. */
    async cancelOpen(which: (targetId: string) => boolean = () => true): Promise<void> {
      if (open && which(open.machine.targetId)) await close(open, { cancel: true, force: true });
    },
  };
}
