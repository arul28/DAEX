import http from "node:http";
import { randomUUID } from "node:crypto";
import { URL } from "node:url";
import type {
  CtoGetLinearOAuthSessionResult,
  CtoStartLinearOAuthResult,
} from "../../../shared/types";
import type { Logger } from "../logging/logger";
import { markFeatureFound } from "../onboarding/featureFound";
import type { LinearCredentialService } from "./linearCredentialService";
import { createPkcePair } from "../shared/utils";
import { isAddressInUseError, listenOnLoopbackPort } from "../shared/loopbackPort";
import { BRAND } from "../../../shared/brand";
import { SIGN_IN_RETURN_HEADERS, signInReturnPage } from "../shared/signInReturnPage";

const LINEAR_AUTHORIZE_URL = "https://linear.app/oauth/authorize";
const LINEAR_TOKEN_URL = "https://api.linear.app/oauth/token";
const EXTERNAL_SESSION_TTL_MS = 5 * 60 * 1000;
/**
 * Where Linear sends the browser back after a sign-in. The address is on file
 * with Linear, so it is fixed. When the browser is on another computer, that
 * computer's desktop app listens on it too and passes the request on
 * (`remoteRuntime/signInCallbackBridge.ts`).
 */
const LINEAR_OAUTH_CALLBACK_HOST = "127.0.0.1";
const LINEAR_OAUTH_CALLBACK_PORT = 19836;
const LINEAR_OAUTH_CALLBACK_PATH = "/oauth/callback";
/** How long a sign-in waits for the browser to come back. */
const LINEAR_OAUTH_SESSION_TTL_MS = 10 * 60 * 1000;

export const LINEAR_MOBILE_OAUTH_REDIRECT_URI =
  "https://ade-github-webhook-relay.arulsharma1028.workers.dev/linear/oauth/callback";

/**
 * `user`: connect Linear as the person (the normal sign-in).
 * `agent-install`: install the ADE agent in the workspace (`actor=app`); the
 * token goes to the relay through the agent token handler, never into this
 * machine's Linear credential.
 */
export type LinearOAuthPurpose = "user" | "agent-install";

export type LinearAgentTokenHandler = (token: {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: string | null;
}) => Promise<void>;

type LinearOAuthSessionState = {
  id: string;
  purpose: LinearOAuthPurpose;
  state: string;
  redirectUri: string;
  authUrl: string;
  codeVerifier: string | null;
  createdAt: number;
  /** `getDisconnects()` at the start. */
  disconnects: number;
  status: CtoGetLinearOAuthSessionResult["status"];
  error: string | null;
  callbackClaimed: boolean;
  /** Linear gave the token and it is being saved: too late to cancel. */
  saving: boolean;
  server: http.Server;
  abortController: AbortController;
  closePromise: Promise<void> | null;
};

type LinearExternalOAuthSessionState = {
  id: string;
  state: string;
  redirectUri: string;
  authorizeUrl: string;
  codeVerifier: string;
  createdAt: number;
  /** `getDisconnects()` at the start. */
  disconnects: number;
  expiresAt: string;
  completionInFlight: Promise<LinearExternalOAuthCompleteResult> | null;
  /** The token is saved. Kept until the session ends, so a client that lost the answer can ask again. */
  completed: boolean;
};

export type LinearExternalOAuthStartResult = {
  sessionId: string;
  authorizeUrl: string;
  expiresAt: string;
};

export type LinearExternalOAuthCompleteResult =
  | { ok: true }
  | { ok: false; message: string };

function createOAuthPortInUseError(): Error {
  const error = new Error(
    `Linear OAuth cannot start because callback port ${LINEAR_OAUTH_CALLBACK_PORT} is already in use on ${LINEAR_OAUTH_CALLBACK_HOST}. ` +
    `Stop the other ${BRAND.NAME} process or local app using that port, then try Sign in with Linear again.`,
  ) as Error & { code?: string };
  error.code = "EADDRINUSE";
  return error;
}

function closeServerAndWait(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

function writeResponse(
  response: http.ServerResponse,
  status: number,
  page: { title: string; detail: string },
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      response.off("finish", finish);
      response.off("close", finish);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    response.once("finish", finish);
    response.once("close", finish);
    try {
      response.writeHead(status, SIGN_IN_RETURN_HEADERS);
      response.end(signInReturnPage(page));
    } catch (error) {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    }
  });
}

export function createLinearOAuthService(args: {
  credentials: Pick<LinearCredentialService, "getOAuthClientCredentials" | "getOAuthClientSource"> & {
    setOAuthToken(...token: Parameters<LinearCredentialService["setOAuthToken"]>): void | Promise<void>;
    getDisconnects?: LinearCredentialService["getDisconnects"];
  };
  logger?: Logger | null;
  fetchImpl?: typeof fetch;
}) {
  const fetchImpl = args.fetchImpl ?? fetch;
  const sessions = new Map<string, LinearOAuthSessionState>();
  const externalSessions = new Map<string, LinearExternalOAuthSessionState>();
  let disposed = false;
  let startingServer: http.Server | null = null;
  let agentTokenHandler: LinearAgentTokenHandler | null = null;
  let disposeInFlight: Promise<void> | null = null;

  const disconnectsNow = (): number => args.credentials.getDisconnects?.() ?? 0;
  /** A person who disconnects also ends the sign-ins that wait, in any window and on any device: a late approval connects nothing. */
  const assertNotDisconnected = (session: { purpose?: LinearOAuthPurpose; disconnects: number }): void => {
    if (session.purpose !== "agent-install" && session.disconnects !== disconnectsNow()) {
      throw new Error("Linear was disconnected after this sign-in started. Start it again to connect.");
    }
  };

  const assertActive = (): void => {
    if (disposed) throw new Error("Linear OAuth service is no longer active.");
  };

  const markSessionTerminal = (session: LinearOAuthSessionState, patch: {
    status: LinearOAuthSessionState["status"];
    error?: string | null;
  }): void => {
    session.status = patch.status;
    session.error = patch.error ?? null;
    session.abortController.abort();
  };

  const beginServerClose = (session: LinearOAuthSessionState): Promise<void> => {
    const closed = closeServerAndWait(session.server);
    session.server.closeIdleConnections();
    return closed;
  };

  const closeSessionServer = (session: LinearOAuthSessionState): Promise<void> => {
    if (!session.closePromise) session.closePromise = beginServerClose(session);
    return session.closePromise;
  };

  const forceCloseSessionServer = (session: LinearOAuthSessionState): Promise<void> => {
    const closed = closeSessionServer(session);
    session.server.closeAllConnections();
    return closed;
  };

  const finalizeSession = (session: LinearOAuthSessionState, patch: {
    status: LinearOAuthSessionState["status"];
    error?: string | null;
  }): Promise<void> => {
    markSessionTerminal(session, patch);
    return patch.status === "expired"
      ? forceCloseSessionServer(session)
      : closeSessionServer(session);
  };

  const respondAndFinalizeSession = (
    session: LinearOAuthSessionState,
    patch: {
      status: LinearOAuthSessionState["status"];
      error?: string | null;
    },
    response: http.ServerResponse,
    reply: {
      status: number;
      title: string;
      detail: string;
    },
  ): Promise<void> => {
    markSessionTerminal(session, patch);
    return writeResponse(response, reply.status, reply)
      .then(() => closeSessionServer(session));
  };

  const respondAlreadyFinished = (response: http.ServerResponse): Promise<void> => (
    writeResponse(
      response,
      409,
      { title: "This Linear sign-in has already finished", detail: `Go back to ${BRAND.NAME} to continue.` },
    )
  );

  const respondAlreadyFinishedAndClose = async (
    session: LinearOAuthSessionState,
    response: http.ServerResponse,
  ): Promise<void> => {
    try {
      await respondAlreadyFinished(response);
    } catch (error) {
      args.logger?.warn("linear_sync.oauth_callback_fallback_response_failed", {
        sessionId: session.id,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      await forceCloseSessionServer(session);
    }
  };

  const respondCallbackInProgress = (response: http.ServerResponse): Promise<void> => (
    writeResponse(
      response,
      409,
      { title: "This Linear sign-in is already being completed", detail: `Go back to ${BRAND.NAME} to continue.` },
    )
  );

  const pruneExpiredSessions = () => {
    const now = Date.now();
    for (const session of sessions.values()) {
      if (session.status === "pending" && now - session.createdAt > LINEAR_OAUTH_SESSION_TTL_MS) {
        void finalizeSession(session, {
          status: "expired",
          error: "Linear OAuth session expired before the callback completed.",
        });
      }
      if (session.status !== "pending" && now - session.createdAt > LINEAR_OAUTH_SESSION_TTL_MS * 2) {
        sessions.delete(session.id);
      }
    }
  };

  const pruneExpiredExternalSessions = () => {
    const now = Date.now();
    for (const session of externalSessions.values()) {
      if (now - session.createdAt >= EXTERNAL_SESSION_TTL_MS) {
        externalSessions.delete(session.id);
      }
    }
  };

  const buildAuthorizeUrl = (input: {
    clientId: string;
    redirectUri: string;
    state: string;
    codeChallenge?: string | null;
    purpose?: LinearOAuthPurpose;
  }): string => {
    const authorizeUrl = new URL(LINEAR_AUTHORIZE_URL);
    authorizeUrl.searchParams.set("client_id", input.clientId);
    authorizeUrl.searchParams.set("redirect_uri", input.redirectUri);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("state", input.state);
    // The ADE app's data-change webhooks only deliver for a workspace whose
    // authorization carries the admin scope (Linear's OAuth-app webhook rule).
    // Custom OAuth clients keep the narrower grant.
    if (input.purpose === "agent-install") {
      // Installs the ADE agent: an app actor that can be delegated issues and
      // mentioned. Linear refuses `admin` for app actors and asks a workspace
      // admin to approve this grant.
      authorizeUrl.searchParams.set("scope", "read,write,app:assignable,app:mentionable");
      authorizeUrl.searchParams.set("actor", "app");
    } else {
      authorizeUrl.searchParams.set(
        "scope",
        args.credentials.getOAuthClientSource() === "ade-app" ? "read,write,admin" : "read,write",
      );
      // Keep authorization user-scoped. This is Linear's default, but making it
      // explicit keeps the desktop and mobile authorize URLs byte-for-byte aligned.
      authorizeUrl.searchParams.set("actor", "user");
    }
    // Ask Linear for a consent screen; Linear still resolves the workspace
    // from the user's active browser session/workspace switcher.
    authorizeUrl.searchParams.set("prompt", "consent");
    if (input.codeChallenge) {
      authorizeUrl.searchParams.set("code_challenge_method", "S256");
      authorizeUrl.searchParams.set("code_challenge", input.codeChallenge);
    }
    return authorizeUrl.toString();
  };

  const exchangeCode = async (
    session: Pick<LinearOAuthSessionState, "redirectUri" | "codeVerifier" | "disconnects"> & { purpose?: LinearOAuthPurpose; saving?: boolean },
    code: string,
    signal?: AbortSignal,
  ): Promise<void> => {
    const oauthClient = args.credentials.getOAuthClientCredentials();
    if (!oauthClient) {
      throw new Error("Linear OAuth is not configured. Configure it in Settings > Linear.");
    }
    assertNotDisconnected(session);

    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: session.redirectUri,
      client_id: oauthClient.clientId,
    });
    if (oauthClient.clientSecret?.trim()) {
      body.set("client_secret", oauthClient.clientSecret.trim());
    }
    if (session.codeVerifier) {
      body.set("code_verifier", session.codeVerifier);
    }

    const response = await fetchImpl(LINEAR_TOKEN_URL, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
      signal,
    });

    const payload = await response.json().catch(() => ({})) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error("Linear OAuth session was cancelled.");
    }

    if (!response.ok || typeof payload.access_token !== "string" || !payload.access_token.trim()) {
      throw new Error(payload.error_description ?? payload.error ?? `Linear OAuth token exchange failed (HTTP ${response.status}).`);
    }

    const expiresAt =
      typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in)
        ? new Date(Date.now() + payload.expires_in * 1000).toISOString()
        : null;

    const token = {
      accessToken: payload.access_token.trim(),
      refreshToken: typeof payload.refresh_token === "string" ? payload.refresh_token.trim() : null,
      expiresAt,
    };
    if (session.purpose === "agent-install") {
      if (!agentTokenHandler) throw new Error(`The ${BRAND.NAME} agent cannot be installed from this runtime.`);
      session.saving = true;
      await agentTokenHandler(token);
      return;
    }
    assertNotDisconnected(session);
    // The code exchange with this client went through: the grant is proven to be its.
    session.saving = true;
    await args.credentials.setOAuthToken({ ...token, clientId: oauthClient.clientId });
    markFeatureFound("issues");
  };

  const startSessionOnce = async (purpose: LinearOAuthPurpose): Promise<CtoStartLinearOAuthResult> => {
    assertActive();
    if (purpose === "agent-install" && args.credentials.getOAuthClientSource() !== "ade-app") {
      // The relay refreshes the app token with ADE's own OAuth app; a token
      // from a custom client could never be refreshed and would stop working.
      throw new Error(`The ${BRAND.NAME} agent installs only through ${BRAND.NAME}'s own Linear app. Remove the custom OAuth client in Settings → Integrations → Linear, then try again.`);
    }
    pruneExpiredSessions();
    // Close any leftover pending sessions so the fixed port is available.
    // This handles the case where the user closed the browser tab without
    // completing or cancelling the previous OAuth flow.
    const supersededSessions: Promise<void>[] = [];
    for (const prev of sessions.values()) {
      if (prev.status === "pending") {
        supersededSessions.push(finalizeSession(prev, {
          status: "expired",
          error: "Superseded by a new OAuth attempt.",
        }));
      } else if (prev.closePromise) {
        supersededSessions.push(prev.closePromise);
      }
    }
    await Promise.all(supersededSessions);
    assertActive();
    const oauthClient = args.credentials.getOAuthClientCredentials();
    if (!oauthClient) {
      throw new Error("Linear OAuth is not configured. Configure it in Settings > Linear.");
    }

    const sessionId = `linear-oauth-${randomUUID()}`;
    const state = randomUUID();
    const pkce = oauthClient.clientSecret?.trim().length ? null : createPkcePair();

    let session: LinearOAuthSessionState | null = null;
    const server = http.createServer(async (req, res) => {
      if (!session) {
        await writeResponse(res, 503, {
          title: "This sign-in isn't ready yet",
          detail: `Go back to ${BRAND.NAME} and start it again.`,
        }).catch(() => undefined);
        return;
      }

      try {
        const requestUrl = new URL(req.url ?? LINEAR_OAUTH_CALLBACK_PATH, session.redirectUri);
        const returnedState = requestUrl.searchParams.get("state");
        const code = requestUrl.searchParams.get("code");
        const error = requestUrl.searchParams.get("error");
        const errorDescription = requestUrl.searchParams.get("error_description");

        if (returnedState !== session.state) {
          args.logger?.warn("linear_sync.oauth_callback_state_mismatch", {
            sessionId: session.id,
            hasReturnedState: returnedState != null,
          });
          await writeResponse(res, 400, {
            title: "This Linear sign-in is no longer active",
            detail: `Go back to ${BRAND.NAME} and start the sign-in again.`,
          });
          return;
        }

        if (session.status !== "pending") {
          await respondAlreadyFinished(res);
          return;
        }
        if (session.callbackClaimed) {
          await respondCallbackInProgress(res);
          return;
        }
        // Authorization codes are single-use. Claim the callback synchronously
        // before the token exchange yields so a duplicate request cannot race
        // the owning callback or change its terminal outcome.
        session.callbackClaimed = true;

        if (error) {
          const refused = error === "access_denied";
          await respondAndFinalizeSession(
            session,
            {
              status: "failed",
              error: refused ? "The sign-in was refused in Linear. Nothing changed." : errorDescription ?? error,
            },
            res,
            {
              status: 400,
              title: "Linear wasn't connected",
              detail: refused
                ? `The sign-in was refused in Linear. You can start it again in ${BRAND.NAME}.`
                : `Linear answered with an error. Go back to ${BRAND.NAME} to see why.`,
            },
          );
          return;
        }

        if (!code) {
          await respondAndFinalizeSession(
            session,
            {
              status: "failed",
              error: "Linear OAuth callback did not include an authorization code.",
            },
            res,
            {
              status: 400,
              title: "Linear wasn't connected",
              detail: `Linear sent no code. Go back to ${BRAND.NAME} and start the sign-in again.`,
            },
          );
          return;
        }

        await exchangeCode(session, code, session.abortController.signal);
        if (session.status !== "pending") {
          await respondAlreadyFinishedAndClose(session, res);
          return;
        }
        await respondAndFinalizeSession(
          session,
          { status: "completed" },
          res,
          {
            status: 200,
            title: session.purpose === "agent-install" ? `${BRAND.NAME} was added to Linear` : "Linear is connected",
            detail: `You can close this tab and go back to ${BRAND.NAME}.`,
          },
        );
      } catch (error) {
        if (session.status !== "pending") {
          await respondAlreadyFinishedAndClose(session, res);
          return;
        }
        const message = error instanceof Error ? error.message : "OAuth callback failed.";
        args.logger?.warn("linear_sync.oauth_callback_failed", {
          error: message,
        });
        await respondAndFinalizeSession(
          session,
          { status: "failed", error: message },
          res,
          {
            status: 500,
            title: "The Linear sign-in did not finish",
            detail: `Go back to ${BRAND.NAME} to see why.`,
          },
        );
      }
    });
    startingServer = server;

    try {
      await listenOnLoopbackPort(server, LINEAR_OAUTH_CALLBACK_HOST, LINEAR_OAUTH_CALLBACK_PORT, () => disposed);
    } catch (error) {
      if (startingServer === server) startingServer = null;
      try {
        server.close();
      } catch {
        // best effort
      }

      if (disposed) assertActive();

      if (isAddressInUseError(error)) {
        args.logger?.warn("linear_sync.oauth_callback_port_in_use", {
          host: LINEAR_OAUTH_CALLBACK_HOST,
          port: LINEAR_OAUTH_CALLBACK_PORT,
          error: error instanceof Error ? error.message : String(error),
        });
        throw createOAuthPortInUseError();
      }
      throw error;
    }
    if (disposed) {
      if (startingServer === server) startingServer = null;
      const closed = closeServerAndWait(server);
      server.closeAllConnections();
      await closed;
      assertActive();
    }

    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("Failed to allocate a loopback port for Linear OAuth.");
    }

    const redirectUri = `http://127.0.0.1:${address.port}${LINEAR_OAUTH_CALLBACK_PATH}`;
    const authUrl = buildAuthorizeUrl({
      clientId: oauthClient.clientId,
      redirectUri,
      state,
      codeChallenge: pkce?.challenge,
      purpose,
    });

    session = {
      id: sessionId,
      purpose,
      state,
      redirectUri,
      authUrl,
      codeVerifier: pkce?.verifier ?? null,
      createdAt: Date.now(),
      disconnects: disconnectsNow(),
      status: "pending",
      error: null,
      callbackClaimed: false,
      saving: false,
      server,
      abortController: new AbortController(),
      closePromise: null,
    };
    sessions.set(sessionId, session);
    if (startingServer === server) startingServer = null;

    return {
      sessionId,
      authUrl: session.authUrl,
      redirectUri,
    };
  };

  let startSessionInFlight: Promise<CtoStartLinearOAuthResult> | null = null;
  let startSessionInFlightPurpose: LinearOAuthPurpose | null = null;
  const startSession = (options?: { purpose?: LinearOAuthPurpose }): Promise<CtoStartLinearOAuthResult> => {
    if (disposed) return Promise.reject(new Error("Linear OAuth service is no longer active."));
    const purpose = options?.purpose ?? "user";
    if (startSessionInFlight && startSessionInFlightPurpose === purpose) return startSessionInFlight;
    const previous = startSessionInFlight;
    startSessionInFlightPurpose = purpose;
    // One loopback port: a start for the other purpose waits for the running
    // start, then supersedes its pending session.
    const work = (previous ? previous.catch(() => undefined).then(() => startSessionOnce(purpose)) : startSessionOnce(purpose)).finally(() => {
      if (startSessionInFlight === work) {
        startSessionInFlight = null;
        startSessionInFlightPurpose = null;
      }
    });
    startSessionInFlight = work;
    return work;
  };

  const getSession = (sessionId: string): CtoGetLinearOAuthSessionResult => {
    pruneExpiredSessions();
    const session = sessions.get(sessionId);
    if (!session) {
      return {
        status: "expired",
        error: "Linear OAuth session not found or already expired.",
      };
    }
    return {
      status: session.status,
      error: session.error,
    };
  };

  /**
   * Stops a sign-in that waits for the browser. Its port is free again, a late
   * approval reaches nothing, and a code exchange that runs is aborted before
   * it saves. A session whose token is already being saved keeps its own end,
   * so the answer is the session as it is after the call.
   */
  const cancelSession = async (sessionId: string): Promise<CtoGetLinearOAuthSessionResult> => {
    pruneExpiredSessions();
    const session = sessions.get(sessionId);
    if (session?.status === "pending" && !session.saving) {
      await finalizeSession(session, { status: "expired", error: "The Linear sign-in was cancelled." });
    }
    return getSession(sessionId);
  };

  const startExternalSession = async (input: {
    redirectUri: string;
    /** Tells the relay where to send the browser (`shared/linearWebSignIn.ts`). None: the phone app. */
    stateMark?: string;
  }): Promise<LinearExternalOAuthStartResult> => {
    pruneExpiredExternalSessions();
    const oauthClient = args.credentials.getOAuthClientCredentials();
    if (!oauthClient) {
      throw new Error("Linear OAuth is not configured. Configure it in Settings > Linear.");
    }

    const sessionId = `linear-oauth-${randomUUID()}`;
    const state = input.stateMark ? `${input.stateMark}.${randomUUID()}` : randomUUID();
    const pkce = createPkcePair();
    const createdAt = Date.now();
    const expiresAt = new Date(createdAt + EXTERNAL_SESSION_TTL_MS).toISOString();
    const authorizeUrl = buildAuthorizeUrl({
      clientId: oauthClient.clientId,
      redirectUri: input.redirectUri,
      state,
      codeChallenge: pkce.challenge,
    });

    externalSessions.set(sessionId, {
      id: sessionId,
      state,
      redirectUri: input.redirectUri,
      authorizeUrl,
      codeVerifier: pkce.verifier,
      createdAt,
      disconnects: disconnectsNow(),
      expiresAt,
      completionInFlight: null,
      completed: false,
    });

    return { sessionId, authorizeUrl, expiresAt };
  };

  const completeExternalSession = async (input: {
    sessionId: string;
    code: string;
    state: string;
  }): Promise<LinearExternalOAuthCompleteResult> => {
    pruneExpiredExternalSessions();
    const session = externalSessions.get(input.sessionId);
    if (!session) {
      return {
        ok: false,
        message: "Linear OAuth session was not found or has expired. Start a new sign-in and try again.",
      };
    }
    if (input.state !== session.state) {
      args.logger?.warn("linear_sync.external_oauth_state_mismatch", {
        sessionId: session.id,
        hasReturnedState: input.state.length > 0,
      });
      return {
        ok: false,
        message: "Linear OAuth state did not match the active sign-in. Start a new sign-in and try again.",
      };
    }
    if (session.completed) return { ok: true };
    if (session.completionInFlight) return session.completionInFlight;

    const completion = exchangeCode(session, input.code)
      .then<LinearExternalOAuthCompleteResult>(() => {
        session.completed = true;
        return { ok: true };
      })
      .catch<LinearExternalOAuthCompleteResult>((error: unknown) => {
        const message = error instanceof Error && error.message
          ? error.message
          : "Linear OAuth token exchange failed.";
        args.logger?.warn("linear_sync.external_oauth_exchange_failed", {
          sessionId: session.id,
          error: message,
        });
        return { ok: false, message };
      })
      .finally(() => {
        if (session.completionInFlight === completion) session.completionInFlight = null;
      });
    session.completionInFlight = completion;
    return completion;
  };

  return {
    startSession,
    /** Set by the Linear agent runtime: receives the `actor=app` token of an agent install. */
    setAgentTokenHandler(handler: LinearAgentTokenHandler | null): void {
      agentTokenHandler = handler;
    },
    getSession,
    cancelSession,
    startExternalSession,
    completeExternalSession,
    dispose(): Promise<void> {
      if (disposeInFlight) return disposeInFlight;
      disposed = true;
      const closePromises: Promise<void>[] = [];
      if (startingServer) {
        const server = startingServer;
        startingServer = null;
        closePromises.push(closeServerAndWait(server));
        server.closeAllConnections();
      }
      for (const session of sessions.values()) {
        closePromises.push(finalizeSession(session, {
          status: "expired",
          error: "Linear OAuth service stopped.",
        }));
      }
      sessions.clear();
      externalSessions.clear();
      disposeInFlight = Promise.all(closePromises).then(() => undefined);
      return disposeInFlight;
    },
  };
}

export type LinearOAuthService = ReturnType<typeof createLinearOAuthService>;
