// ---------------------------------------------------------------------------
// OpenCode sign-in and provider credentials (OpenCode 2.0)
//
// Sign-in methods and OAuth logins go through OpenCode's integration API on the
// shared ADE server (`integration.*`, `credential.*`); the credential lands in
// ADE's owned store, where every ADE chat reads it.
//
// API keys are different: ADE's encrypted key store is their one source of
// truth. `buildOpenCodeConfig` puts every stored key into the server config,
// which OpenCode hot-reloads, so saving a key never writes a second copy into
// OpenCode's credential table. Removing a provider clears both: ADE's key and
// any OpenCode credential (an OAuth login) for that integration.
// ---------------------------------------------------------------------------

import type { OpenCodeClient } from "@opencode/client";
import type { Logger } from "../logging/logger";
import type { EffectiveProjectConfig, ProjectConfigFile } from "../../../shared/types";
import type {
  OpenCodeAccountActionResult,
  OpenCodeOAuthStartResult,
  OpenCodeOAuthStatusEvent,
  OpenCodeProviderAuthMethods,
} from "../../../shared/types/config";
import { isOpenCodeHouseProvider } from "../../../shared/opencodeProviders";
import { isOpenCodeApiConnectionProviderId } from "../../../shared/apiConnections";
import { isSafeIdentifier } from "../../../shared/safeIdentifier";
import { isAllowedOpenCodeOAuthUrl } from "../../../shared/opencodeOAuth";
import { scrubString } from "../../../shared/sentry/scrub";
import { deleteApiKey as deleteStoredApiKey, storeApiKey as storeStoredApiKey } from "../ai/apiKeyStore";
import { noteProviderModelsChanged } from "../ai/providerLoginChanged";
import {
  mapOpenCodeIntegrationAuthMethods,
  openCodeAuthMethodsFromIntegrations,
  openCodeMethodFormAnswer,
} from "./openCodeAuthMethods";
import { buildOpenCodeConfig, sharedOpenCodeProfileFor } from "./openCodeConfig";
import { bumpOpenCodeCredentialsGeneration, readOpenCodeCredentials, removeOpenCodeCredentialHere } from "./openCodeCredentials";
import { reserveOpenCodeAccountChange, type OpenCodeAccountGuardDeps } from "./openCodeAccountGuard";
import { forgetRouteSecretsForSource } from "../chat/harnessPresetConfigHomes";
import {
  clearOpenCodeInventoryCache,
  lastOpenCodeDiscoveredLocalModels,
  peekOpenCodeAuthMethods,
  peekOpenCodeInventoryCache,
  probeOpenCodeProviderInventory,
} from "./openCodeInventory";
import { acquireOpenCodeServer, peekOpenCodeServerUrl, waitForOpenCodeCatalog, type OpenCodeServerLease } from "./openCodeServer";
import { BRAND } from "../../../shared/brand";

/** Which OpenCode credential is in use changed: drop every cached "who pays" and every route's copied token. */
export function credentialsChanged(providerId: string): void {
  bumpOpenCodeCredentialsGeneration();
  clearOpenCodeInventoryCache();
  noteProviderModelsChanged("opencode");
  // Routes into other harnesses copied the in-use login's token; the next
  // launch must read the login that is in use now.
  for (const sourceKey of providerId === "opencode" ? ["opencode", "opencode-go"] : [providerId]) {
    forgetRouteSecretsForSource(sourceKey);
  }
}

/** OAuth completion poll cadence. */
const POLL_INTERVAL_MS = 2_000;
/** Bound each status request so a stalled server cannot wedge polling. */
const POLL_REQUEST_TIMEOUT_MS = 10_000;
/** Used only when OpenCode does not say when its attempt expires. */
const DEFAULT_OAUTH_TIMEOUT_MS = 5 * 60 * 1000;
const CANCEL_FAILED = "OpenCode could not confirm cancellation. Wait for sign-in to finish or try cancelling again.";
const SERVER_STOPPED = "The OpenCode server stopped during sign-in. Start sign-in again.";

export type OpenCodeAuthDeps = OpenCodeAccountGuardDeps & {
  projectRoot: string;
  projectConfig: ProjectConfigFile | EffectiveProjectConfig;
  logger: Logger;
  /** A sync controller can manage only providers offered by this host. */
  requireCatalogKeyProvider?: boolean;
};

function errorMessage(error: unknown): string {
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    if (typeof record.message === "string" && record.message.trim()) return record.message.trim();
    if (typeof record._tag === "string") return record._tag;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * A lease on the shared server. By default its config only seeds a server that
 * is starting, so taking it never rewrites the config a running chat uses.
 */
export async function acquireAuthLease(
  deps: OpenCodeAuthDeps,
  configMode: "if-starting" | "providers" = "if-starting",
): Promise<OpenCodeServerLease> {
  return await acquireOpenCodeServer({
    profile: sharedOpenCodeProfileFor(deps.projectConfig),
    configMode,
    config: buildOpenCodeConfig({
      projectConfig: deps.projectConfig,
      discoveredLocalModels: lastOpenCodeDiscoveredLocalModels(),
    }),
    ownerKind: "auth",
    ownerId: deps.projectRoot,
    logger: deps.logger,
  });
}

/**
 * Rewrite the running shared server's config after a key change, so the key
 * applies without a restart. This is the one lease that replaces the config.
 * No server is started for it: the next one reads the key store when it starts.
 */
async function refreshRunningServerConfig(deps: OpenCodeAuthDeps): Promise<void> {
  if (!peekOpenCodeServerUrl(sharedOpenCodeProfileFor(deps.projectConfig))) return;
  const lease = await acquireAuthLease(deps, "providers");
  lease.release();
}

type StatusListener = (event: OpenCodeOAuthStatusEvent) => void;
const statusListeners = new Set<StatusListener>();

/** The sync host owns one map per controller on a runtime. Map identity
 * also scopes cancellation. Keep links, attempt ids and provider errors
 * out of both polling replies and the desktop event feed. */
export type OpenCodeOAuthPollScope = Map<string, OpenCodeOAuthStatusEvent>;

type ActiveFlow = {
  scope?: OpenCodeOAuthPollScope;
  releaseReservation: () => void;
  lease: OpenCodeServerLease;
  exited: Promise<never>;
  location: { directory: string };
  integrationId: string;
  attemptId: string;
  timer: ReturnType<typeof setTimeout> | null;
  requestController: AbortController | null;
};
const activeFlows = new Map<string, ActiveFlow>();
const startingFlows = new Map<string, {
  start: AbortController;
  scope?: OpenCodeOAuthPollScope;
  settled: Promise<boolean>;
}>();

/**
 * Subscribe a sink to OAuth status transitions. Multiple sinks may coexist so
 * the same transition can fan out to renderer windows (desktop) and the runtime
 * event buffer (remote/web clients). Returns an unsubscribe function.
 */
export function addOpenCodeOAuthStatusListener(listener: StatusListener): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

function emit(event: OpenCodeOAuthStatusEvent, scope?: OpenCodeOAuthPollScope): void {
  if (scope) {
    const { providerId, state } = event;
    scope.set(providerId, { providerId, state });
    return;
  }
  for (const listener of statusListeners) {
    try {
      listener(event);
    } catch {
      // A broken sink must not break the flow or starve other listeners.
    }
  }
}

// A lease exit, a status reply and a cancellation can race. Only the owner
// can release this reservation or publish a final state for this attempt.
function closeFlow(
  providerId: string, flow: ActiveFlow, state: OpenCodeOAuthStatusEvent["state"], error?: string,
): void {
  if (activeFlows.get(providerId) !== flow) return;
  activeFlows.delete(providerId);
  if (flow.timer) clearTimeout(flow.timer);
  flow.requestController?.abort(new Error("OpenCode OAuth polling stopped."));
  flow.releaseReservation();
  flow.lease.release();
  emit({ providerId, state, ...(error ? { error } : {}) }, flow.scope);
}

function flowIsLive(providerId: string, flow: ActiveFlow): boolean {
  if (activeFlows.get(providerId) !== flow) return false;
  if (flow.lease.isAlive()) return true;
  closeFlow(providerId, flow, "failed", SERVER_STOPPED);
  return false;
}

async function finishFlow(
  providerId: string, reason: "cancelled" | "deadline" | "connected" | "failed" | "timeout", error?: string,
): Promise<void> {
  const flow = activeFlows.get(providerId);
  if (!flow || !flowIsLive(providerId, flow)) return;
  if (reason !== "connected") {
    try {
      await Promise.race([
        flow.lease.client.integration.oauth.cancel(
          { integrationID: flow.integrationId, attemptID: flow.attemptId, location: flow.location },
          { signal: AbortSignal.timeout(POLL_REQUEST_TIMEOUT_MS) },
        ),
        flow.exited,
      ]);
    } catch {
      if (!flowIsLive(providerId, flow)) return;
      // A live, unconfirmed attempt can still be approved in the browser.
      // Cleanup after a terminal failure or expiry is best effort.
      if (reason === "cancelled" || reason === "deadline") {
        if (flow.scope) emit({ providerId, state: "pending" }, flow.scope);
        throw new Error(CANCEL_FAILED);
      }
    }
  }
  closeFlow(providerId, flow, reason === "deadline" ? "timeout" : reason, error);
}

/**
 * The sign-in methods per provider. A list the last inventory probe saw is
 * answered without any server; otherwise the shared server is asked.
 */
export async function listAuthMethods(deps: OpenCodeAuthDeps): Promise<{ methods: OpenCodeProviderAuthMethods }> {
  const cached = peekOpenCodeAuthMethods(deps.projectRoot);
  if (cached) {
    // A persisted inventory may predate Console-key-only billing.
    return { methods: Object.fromEntries(Object.entries(cached).filter(([id]) => !isOpenCodeHouseProvider(id.trim().toLowerCase()))) };
  }
  const lease = await acquireAuthLease(deps);
  try {
    const location = { directory: deps.projectRoot };
    await waitForOpenCodeCatalog(lease.client, location);
    const listed = await lease.client.integration.list({ location });
    return { methods: openCodeAuthMethodsFromIntegrations(listed.data) };
  } finally {
    lease.release();
  }
}

async function pollStatus(
  providerId: string,
  flow: ActiveFlow,
  deps: OpenCodeAuthDeps,
  deadline: number,
): Promise<void> {
  if (!flowIsLive(providerId, flow)) return;
  if (Date.now() >= deadline) {
    try {
      await finishFlow(providerId, "deadline");
      return;
    } catch {
      // Our local deadline does not prove the server expired this attempt.
      // Keep polling a live lease and retry cancellation after a request window.
      if (!flowIsLive(providerId, flow)) return;
      deadline = Date.now() + POLL_REQUEST_TIMEOUT_MS;
    }
  }
  const controller = new AbortController();
  flow.requestController = controller;
  const requestTimeout = setTimeout(
    () => controller.abort(new Error("OpenCode sign-in status request timed out.")),
    Math.min(POLL_REQUEST_TIMEOUT_MS, Math.max(1, deadline - Date.now())),
  );
  if (requestTimeout.unref) requestTimeout.unref();
  try {
    const status = await flow.lease.client.integration.oauth.status(
      { integrationID: flow.integrationId, attemptID: flow.attemptId, location: flow.location },
      { signal: controller.signal },
    );
    if (!flowIsLive(providerId, flow)) return;
    const state = status.data;
    if (state.status === "complete") {
      // The new login is now the provider's login in use.
      credentialsChanged(providerId);
      await finishFlow(providerId, "connected");
      void probeOpenCodeProviderInventory({
        projectRoot: deps.projectRoot,
        projectConfig: deps.projectConfig,
        logger: deps.logger,
        force: true,
        discoveredLocalModels: lastOpenCodeDiscoveredLocalModels(),
      }).catch((err) => {
        deps.logger.warn("opencode.oauth_post_connect_probe_failed", { providerId, error: errorMessage(err) });
      });
      return;
    }
    if (state.status === "failed") {
      await finishFlow(providerId, "failed", state.message || "Sign-in failed.");
      return;
    }
    if (state.status === "expired") {
      await finishFlow(providerId, "timeout");
      return;
    }
  } catch (err) {
    if (!flowIsLive(providerId, flow)) return;
    deps.logger.warn("opencode.oauth_poll_failed", { providerId, error: errorMessage(err) });
  } finally {
    clearTimeout(requestTimeout);
    if (activeFlows.get(providerId) === flow) flow.requestController = null;
  }
  if (activeFlows.get(providerId) !== flow) return;
  flow.timer = setTimeout(() => void pollStatus(providerId, flow, deps, deadline), POLL_INTERVAL_MS);
  if (flow.timer.unref) flow.timer.unref();
}

/** Keep OAuth state and the PKCE challenge intact. A link containing credentials
 * cannot safely be returned to a controller or repaired by redacting it. */
function isSignInLink(value: string): boolean {
  if (!isAllowedOpenCodeOAuthUrl(value)) return false;
  const url = new URL(value);
  if (url.username || url.password) return false;
  for (const params of [url.searchParams, new URLSearchParams(url.hash.slice(1))]) {
    for (const key of params.keys()) {
      if (/^(?:api_?key|(?:access_|refresh_|id_)?token|client_secret|code_verifier|password)$/i.test(key)) return false;
    }
  }
  return true;
}

/**
 * Start an OAuth login: create the attempt, return its safe URL, then poll
 * until OpenCode reports it complete, failed, or expired. Only one flow per
 * provider may be active. The same reservation covers activation and removal.
 */
export async function startOAuth(
  deps: OpenCodeAuthDeps,
  args: { providerId: string; methodIndex: number; inputs?: Record<string, string> },
  scope?: OpenCodeOAuthPollScope,
): Promise<OpenCodeOAuthStartResult> {
  const { methodIndex, inputs } = args;
  const providerId = args.providerId.trim();
  if (isOpenCodeHouseProvider(providerId.toLowerCase())) {
    throw new Error("Add an OpenCode Console key to use this provider.");
  }
  const refused = { url: "", method: "auto" as const, instructions: "" };
  const reservation = reserveOpenCodeAccountChange(deps, providerId);
  if (!reservation.ok) return { ...refused, ...reservation };
  const start = new AbortController();
  let settle!: (confirmed: boolean) => void;
  const settled = new Promise<boolean>((resolve) => { settle = resolve; });
  scope?.delete(providerId);
  startingFlows.set(providerId, { start, scope, settled });
  const location = { directory: deps.projectRoot };
  let acquired: OpenCodeServerLease | undefined;
  let handedOff: ActiveFlow | undefined;
  try {
    const lease = await acquireAuthLease(deps);
    acquired = lease;
    start.signal.throwIfAborted();
    if (!lease.isAlive()) throw new Error(SERVER_STOPPED);
    // An RPC may never answer after exit. Race startup and cancellation
    // against the same lease notification. release() removes this listener.
    const exited = new Promise<never>((_, reject) => {
      lease.listen({
        onEvent() {},
        onServerExit() {
          if (handedOff) closeFlow(providerId, handedOff, "failed", SERVER_STOPPED);
          reject(new Error(SERVER_STOPPED));
        },
      });
    });
    // Just after a start the integrations of plugins that have not loaded
    // yet are missing, and `integration.list` stopped waiting for them in
    // 2.2.7, so the location's plugins settle first.
    await Promise.race([waitForOpenCodeCatalog(lease.client, location), exited]);
    start.signal.throwIfAborted();
    const listed = await Promise.race([lease.client.integration.list({ location }), exited]);
    const integration = listed.data.find((entry) => entry.id === providerId);
    if (!integration) throw new Error(`OpenCode does not offer a sign-in for ${providerId}.`);
    const selected = mapOpenCodeIntegrationAuthMethods(integration)[methodIndex];
    if (!selected || selected.source.type !== "oauth" || selected.method.type !== "oauth") {
      throw new Error("That sign-in method is no longer offered by OpenCode. Reopen the provider and try again.");
    }
    const answer = openCodeMethodFormAnswer(selected.source, inputs);
    start.signal.throwIfAborted();
    if (!lease.isAlive()) throw new Error(SERVER_STOPPED);
    const blocked = reservation.recheck();
    if (blocked) return { ...refused, ...blocked };
    const attempt = (await Promise.race([lease.client.integration.oauth.connect({
      integrationID: providerId,
      methodID: selected.source.id,
      location,
      ...(answer ? { answer } : {}),
    }), exited])).data;
    if (!lease.isAlive()) throw new Error(SERVER_STOPPED);
    const expires = attempt.time?.expires;
    const deadline = typeof expires === "number" && expires > Date.now() ? expires : Date.now() + DEFAULT_OAUTH_TIMEOUT_MS;
    const flow: ActiveFlow = {
      scope,
      releaseReservation: reservation.release,
      lease,
      exited,
      location,
      integrationId: providerId,
      attemptId: attempt.attemptID,
      timer: null,
      requestController: null,
    };
    activeFlows.set(providerId, flow);
    flow.timer = setTimeout(() => void pollStatus(providerId, flow, deps, deadline), POLL_INTERVAL_MS);
    if (flow.timer.unref) flow.timer.unref();
    handedOff = flow;
    // Even a rejected attempt owns the payer until OpenCode confirms its end.
    if (start.signal.aborted || (attempt.url && !isSignInLink(attempt.url)) || attempt.mode === "code") {
      await finishFlow(providerId, "cancelled");
      start.signal.throwIfAborted();
      if (attempt.mode === "code") {
        throw new Error(`This sign-in method needs a pasted authorization code, which ${BRAND.NAME} does not support. Use another method or an API key.`);
      }
      throw new Error("OpenCode returned an unsafe OAuth URL.");
    }
    emit({ providerId, state: "pending" }, scope);
    return { url: attempt.url, method: "auto", instructions: scrubString(attempt.instructions ?? "") };
  } catch (err) {
    if (!handedOff) emit({ providerId, state: start.signal.aborted ? "cancelled" : "failed", error: errorMessage(err) }, scope);
    throw err instanceof Error ? err : new Error(errorMessage(err));
  } finally {
    if (startingFlows.get(providerId)?.start === start) startingFlows.delete(providerId);
    settle(!handedOff || activeFlows.get(providerId) !== handedOff);
    if (!handedOff) {
      reservation.release();
      acquired?.release();
    }
  }
}

/** Cancel an in-flight OAuth flow (if any), stopping the poller and emitting `cancelled`. */
export async function cancelOAuth(args: { providerId: string }, scope?: OpenCodeOAuthPollScope): Promise<void> {
  const providerId = args.providerId.trim();
  const starting = startingFlows.get(providerId);
  const current = activeFlows.get(providerId) ?? starting;
  if (current?.scope !== scope) return;
  if (starting) {
    // A connect request already sent can still return an approvable attempt.
    // Let startOAuth cancel that exact attempt before acknowledging the cancel.
    starting.start.abort(new Error("OpenCode sign-in was cancelled."));
    if (!await starting.settled) throw new Error(CANCEL_FAILED);
    return;
  }
  await finishFlow(providerId, "cancelled");
}

// Settings' built-in key rows are available even before the first inventory
// probe. Other integrations must be known to this host, never just the wire.
const builtInKeyProviders = new Set([
  "anthropic", "openai", "google", "mistral", "deepseek", "xai", "groq", "together", "openrouter", "moonshotai", "kimi-for-coding",
]);

function providerKeyRefusal(
  deps: OpenCodeAuthDeps, providerId: string, action: "set" | "clear",
): OpenCodeAccountActionResult | null {
  const id = providerId.toLowerCase();
  if (isOpenCodeHouseProvider(id.replace(/^daex-retired-/, ""))) {
    return { ok: false, error: "Manage your OpenCode Console key in Settings → API keys." };
  }
  if (isOpenCodeApiConnectionProviderId(id)) {
    return { ok: false, error: "Manage this connection in Settings → API keys." };
  }
  if (!isSafeIdentifier(id)) return { ok: false, error: "Invalid OpenCode provider." };
  if (!deps.requireCatalogKeyProvider) return null;
  const provider = peekOpenCodeInventoryCache(deps)?.providers.find(row => row.id === providerId);
  if (provider?.credentialSource || hasProjectProviderKey(deps, id)) {
    return { ok: false, error: "This key is managed by the project or the computer’s environment." };
  }
  if (builtInKeyProviders.has(providerId)) return null;
  const methods = peekOpenCodeAuthMethods(deps.projectRoot)?.[providerId];
  if (action === "clear") {
    if (provider || Array.isArray(methods) || readOpenCodeCredentials().some(row => row.integrationId === providerId)) return null;
  } else if (provider?.envVars?.length || (Array.isArray(methods) && methods.some(method => method.type === "api"))) {
    return null;
  }
  return { ok: false, error: "Refresh OpenCode providers and choose an available integration." };
}

/**
 * Save a provider API key in ADE's key store.
 * The shared server, when running, reloads its config with the key.
 */
export async function setProviderKey(
  deps: OpenCodeAuthDeps,
  args: { providerId: string; key: string },
): Promise<OpenCodeAccountActionResult> {
  const providerId = args.providerId.trim();
  const key = args.key.trim();
  if (!providerId) return { ok: false, error: "Provider ID is required." };
  const refusal = providerKeyRefusal(deps, providerId, "set");
  if (refusal) return refusal;
  if (!key) return { ok: false, error: "Provider key is required." };
  const reservation = reserveOpenCodeAccountChange(deps, providerId);
  if (!reservation.ok) return reservation;
  try {
    try {
      storeStoredApiKey(providerId, key);
    } catch {
      deps.logger.warn("opencode.provider_key_store_failed", { providerId });
      return { ok: false, error: `${BRAND.NAME} could not store the key. Check secure storage on this computer.` };
    }
    credentialsChanged(providerId);
    try {
      await refreshRunningServerConfig(deps);
    } catch {
      // The key is saved; the next server start reads it.
      deps.logger.warn("opencode.provider_key_config_refresh_failed", { providerId });
    }
    // List the provider's models now, as a sign-in does: a key's route needs them.
    void probeOpenCodeProviderInventory({
      projectRoot: deps.projectRoot,
      projectConfig: deps.projectConfig,
      logger: deps.logger,
      force: true,
      discoveredLocalModels: lastOpenCodeDiscoveredLocalModels(),
    }).catch(() => {
      deps.logger.warn("opencode.provider_key_probe_failed", { providerId });
    });
    return { ok: true };
  } finally {
    reservation.release();
  }
}

async function removeCredentials(client: OpenCodeClient, credentialIds: readonly string[]): Promise<void> {
  for (const credentialID of credentialIds) {
    await removeOpenCodeCredentialHere(client, credentialID);
  }
}

export function hasProjectProviderKey(deps: OpenCodeAuthDeps, providerId: string): boolean {
  const provider = providerId.trim().toLowerCase();
  return Object.entries(deps.projectConfig.ai?.apiKeys ?? {}).some(([id, key]) =>
    id.trim().toLowerCase() === provider && typeof key === "string" && key.trim().length > 0);
}

/**
 * Disconnect a provider: remove ADE's stored key and every OpenCode credential
 * for the integration. The store is read first, so a provider with no
 * OpenCode credential never starts a server.
 */
export async function clearProviderKey(
  deps: OpenCodeAuthDeps,
  args: { providerId: string },
): Promise<OpenCodeAccountActionResult> {
  const providerId = args.providerId.trim();
  if (!providerId) return { ok: false, error: "Provider ID is required." };
  const refusal = providerKeyRefusal(deps, providerId, "clear");
  if (refusal) return refusal;
  const reservation = reserveOpenCodeAccountChange(deps, providerId);
  if (!reservation.ok) return reservation;
  let lease: OpenCodeServerLease | undefined;
  try {
    if (hasProjectProviderKey(deps, providerId)) {
      return { ok: false, error: "Remove the project’s API key before disconnecting this provider to avoid switching billing." };
    }
    const credentialIds = readOpenCodeCredentials()
      .filter((credential) => credential.integrationId === providerId)
      .map((credential) => credential.id);
    if (credentialIds.length) lease = await acquireAuthLease(deps);
    const blocked = reservation.recheck();
    if (blocked) return blocked;
    try {
      deleteStoredApiKey(providerId);
    } catch {
      deps.logger.warn("opencode.provider_key_delete_failed", { providerId });
      return { ok: false, error: `${BRAND.NAME} could not delete its stored key. Check secure storage on this computer.` };
    }
    try {
      // Remove the active row last. A partial failure must not promote a backup.
      if (lease) await removeCredentials(lease.client, credentialIds.reverse());
    } finally {
      credentialsChanged(providerId);
      await refreshRunningServerConfig(deps);
    }
    return { ok: true };
  } catch {
    return { ok: false, error: "OpenCode could not disconnect this provider. Check the accounts on this computer." };
  } finally {
    lease?.release();
    reservation.release();
  }
}
