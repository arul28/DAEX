/**
 * The main-process half of Settings > Integrations > MCP servers.
 *
 * The renderer reads and writes the registry's three settings rows itself,
 * through the account settings bridge it already has. This service is the part
 * it cannot do: say where this computer and this project file their rows, look
 * at this computer (is the command installed, is the secret value here, what do
 * the provider CLIs already have), and put secret values in the account vault.
 *
 * The vault path is the narrow one on purpose. It writes and removes only
 * registry secrets (`mcp/<server>/...`, kind `secret`, scope `all`) and it
 * answers "does this computer hold this key" with yes or no. No call here
 * returns a secret value.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { ACCOUNT_SCOPE_ALL } from "../../../shared/accountSettingsScope";
import { MCP_PROJECT_ACCESS_KEY, mcpProjectAccountId } from "../../../shared/mcpProjectAccess";
import {
  MCP_SECRET_VAULT_KIND,
  MCP_SERVERS_SETTING_KEY,
  carriesMcpSignIn,
  expectsMcpBrowserSignIn,
  isValidMcpFieldName,
  isValidMcpRegistryName,
  mcpOAuthRequiredVaultKey,
  mcpOAuthTokenState,
  mcpOAuthVaultKey,
  mcpServerAllowedOnMachine,
  sameMcpServerUrl,
  sameMcpServerTarget,
  mcpSecretVaultKey,
  mcpRegistrationSlot,
  mcpSecretVaultKeyPrefix,
  mcpSecretVaultKeys,
  normalizeMcpRegistry,
  normalizeMcpRegistryServer,
  parseMcpOAuthToken,
  type McpOAuthToken,
  type McpRegistryServer,
} from "../../../shared/mcpRegistry";
import type {
  AccountVaultResult,
  AccountVaultWhereAnswer,
  AccountVaultWhereChange,
  AccountVaultWhereItemRef,
} from "../../../shared/types/accountVault";
import {
  normalizeProjectsScope,
  normalizeWhereScope,
  type ProjectsScope,
  type WhereScope,
} from "../../../shared/whereScope";
import { isAdeCloudComputer } from "../adeCloud/cloudComputerRules";
import type {
  McpRegistryCheck,
  McpRegistryContext,
  McpRegistryImportResult,
  McpRegistryResult,
  McpRegistryScan,
  McpRegistrySecretRef,
  McpRegistrySignInResult,
  McpRegistryConnections,
  McpServerConnection,
  McpServerSignIn,
} from "../../../shared/types/mcpRegistry";
import { resolveExecutableFromKnownLocations } from "../ai/cliExecutableResolver";
import { readCachedMcpRegistry, readLocalDeviceId, readLocalMachineKey } from "./mcpRegistryCache";
import {
  ROTATING_OWNER_RELEASED,
  type RotatingCredentialVault,
} from "../account/rotatingCredentialOwner";
import { scanProviderMcpConfigs, toFoundServers, type ProviderMcpScan } from "./mcpProviderConfigScan";
import { createMcpOAuthSignIns, probeMcpAuth, type McpFetch } from "./mcpOAuth";
import {
  RENEW_EVERY_MS,
  mcpTokenDue,
  renewDueMcpToken,
  renewableServersHere,
  type McpTokenStore,
} from "./mcpOAuthRenewal";
import { clearMcpTurnedAway, wasMcpTurnedAway } from "./mcpTurnedAway";
import { checkMcpConnection } from "./mcpConnectionCheck";
import type { AccountSettingsSyncService } from "../account/accountSettingsSync";
import type { McpConnectionCheck, McpRemoteTransport } from "../../../shared/types/mcpRegistry";
import { BRAND } from "../../../shared/brand";

export {
  createMcpRegistryAuthTokenResolver,
  startHeadlessMcpOAuthRenewal,
  type McpRegistryAuthLookup,
  type McpRegistryAuthLookupContext,
} from "./mcpOAuthRenewal";

/** Classify a committed Settings change here so only the decision reaches analytics.
 * A reservation or its cleanup isn't a new account. */
export function mcpSettingsDecision(
  key: string, before: unknown, after: unknown,
): "account_created" | "run_on_changed" | null {
  if (key === MCP_PROJECT_ACCESS_KEY || key.startsWith(`${MCP_PROJECT_ACCESS_KEY}.`)) return "run_on_changed";
  if (key !== MCP_SERVERS_SETTING_KEY || before === undefined) return null;
  // Moving an existing account to a fresh credential slot is still an edit.
  const previous = new Map(normalizeMcpRegistry(before).map((item) => [mcpProjectAccountId(item), item]));
  for (const item of normalizeMcpRegistry(after)) {
    if (item.pendingSince != null) continue;
    const old = previous.get(mcpProjectAccountId(item));
    if (!old || old.pendingSince != null) return "account_created";
    if (old.enabled !== item.enabled || JSON.stringify(old.projects) !== JSON.stringify(item.projects)
      || JSON.stringify(old.where) !== JSON.stringify(item.where)) return "run_on_changed";
  }
  return null;
}

/** The vault calls this service makes. `createAccountVaultBridge` satisfies it. */
export type McpRegistryVault = RotatingCredentialVault & {
  remove(scope: string, kind: string, key: string): Promise<AccountVaultResult<null>>;
  setWhere?: (
    items: ReadonlyArray<AccountVaultWhereItemRef>,
    change: AccountVaultWhereChange,
  ) => Promise<AccountVaultResult<AccountVaultWhereAnswer>>;
};

/** Normalize a server's `where` into what the vault stores (null = everywhere). */
function vaultWhereFor(where: WhereScope | null | undefined): WhereScope | null {
  if (!where) return null;
  const normalized = normalizeWhereScope(where);
  return normalized.mode === "everywhere" ? null : normalized;
}

export type McpRegistryServiceOptions = {
  vault: McpRegistryVault;
  /** This computer's ADE home (`~/.ade`), where its sync device id is kept. */
  adeHome: string;
  /** Replaceable so a test can scan a made-up home. */
  scan?: (args: { projectRoot: string | null }) => ProviderMcpScan;
  /** Replaceable so a test need not depend on what this computer has installed. */
  commandExists?: (command: string) => boolean;
  /** Opens the browser for a sign-in. On this computer: the loopback redirect is here. */
  openUrl?: (url: string) => Promise<void>;
  fetch?: McpFetch;
  logger?: { warn: (event: string, meta?: Record<string, unknown>) => void; info?: (event: string, meta?: Record<string, unknown>) => void } | null;
  /**
   * The account settings store, to correct a server saved with the wrong
   * transport (an HTTP server saved as SSE). Without it nothing is rewritten.
   */
  settings?: Pick<AccountSettingsSyncService, "get" | "set" | "syncStatus"> | null;
  /** The signed-in account, so a repair never lands in an account that signed in meanwhile. */
  accountUserId?: () => string | null;
  /** Replaceable so a test need not reach a real server. */
  checkConnection?: typeof checkMcpConnection;
};

/** How long one handshake's answer is reused. Retry and any change to the server's headers or sign-in skip it. */
const CONNECTION_TTL_MS = 5 * 60 * 1000;
/** How long one "does this server want a sign-in" answer is reused. */
const PROBE_TTL_MS = 10 * 60 * 1000;

const INVALID_SECRET: McpRegistryResult<null> = {
  ok: false,
  rejected: true,
  message: `That is not a name ${BRAND.NAME} can store a value under.`,
};

/**
 * True when a `stdio` server's program can be started here.
 *
 * A bare name is looked up the way a provider CLI would find it: on PATH and
 * in the usual install folders, with Windows' `PATHEXT` endings. A path is
 * checked as a path.
 */
function defaultCommandExists(command: string): boolean {
  if (path.isAbsolute(command) || /[\\/]/.test(command)) {
    try {
      return fs.statSync(command).isFile();
    } catch {
      return false;
    }
  }
  return resolveExecutableFromKnownLocations(command) != null;
}

function validVaultOwner(name: string, connectionId?: string): boolean {
  return typeof name === "string" && isValidMcpRegistryName(name)
    && (connectionId === undefined || (typeof connectionId === "string" && isValidMcpRegistryName(connectionId)));
}

function secretKey(ref: McpRegistrySecretRef | null | undefined): string | null {
  if (!ref || typeof ref.server !== "string" || typeof ref.name !== "string") return null;
  if (ref.field !== "env" && ref.field !== "header") return null;
  if (!validVaultOwner(ref.server, ref.connectionId) || !isValidMcpFieldName(ref.name)) return null;
  return mcpSecretVaultKey({ name: ref.server, connectionId: ref.connectionId }, ref.field, ref.name);
}

export function createMcpRegistryService(options: McpRegistryServiceOptions) {
  const { vault } = options;
  const scanConfigs = options.scan ?? ((args) => scanProviderMcpConfigs(args));
  const commandExists = options.commandExists ?? defaultCommandExists;
  const fetchImpl = options.fetch ?? fetch;
  const signIns = createMcpOAuthSignIns({
    openUrl: options.openUrl ?? (async () => { throw new Error("No browser is available here."); }),
    fetch: fetchImpl,
  });
  // Keyed by URL: the answer is about the server, not about its name here.
  const probes = new Map<string, { at: number; needsSignIn: boolean }>();
  // URLs the background pass has probed in this run: once each, never a poll.
  const backgroundChecked = new Set<string>();
  const runCheck = options.checkConnection ?? checkMcpConnection;
  // Keyed by server name; `key` is the URL plus a hash of what the agent would send.
  const connectionCache = new Map<string, { key: string; at: number; result: McpServerConnection }>();
  const connectionsInFlight = new Map<string, Promise<McpServerConnection>>();

  /** True, false, or null when the server could not be reached (which is not "needs a sign-in"). */
  const needsSignIn = async (url: string): Promise<boolean | null> => {
    const cached = probes.get(url);
    if (cached && Date.now() - cached.at < PROBE_TTL_MS) return cached.needsSignIn;
    const probe = await probeMcpAuth(url, fetchImpl);
    if (probe.kind === "unknown") return null;
    const answer = probe.kind === "sign-in";
    probes.set(url, { at: Date.now(), needsSignIn: answer });
    return answer;
  };

  /**
   * Keeps the account's sign-in-required mark (`mcpOAuthRequiredVaultKey`) in
   * step with what the server just answered, and says whether the server wants
   * a sign-in. Launches read the mark to hold the server back; a server that
   * stopped asking is handed over again. An unreachable server keeps its mark.
   */
  const syncSignInRequired = async (server: McpRegistryServer & { url: string }, answer: boolean | null): Promise<boolean> => {
    const key = mcpOAuthRequiredVaultKey(server);
    const stored = await vault.get(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, key);
    if (!stored.ok) return answer === true;
    const marked = sameMcpServerUrl(stored.value, server.url);
    if (answer === true && !marked) {
      const saved = await vault.set(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, key, server.url);
      if (!saved.ok) options.logger?.warn("mcp_registry.oauth_required_not_saved", { server: server.name });
    } else if (answer === false && stored.value != null) {
      const removed = await vault.remove(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, key);
      // The stale mark keeps holding the server back on every machine until a clear works.
      if (!removed.ok) options.logger?.warn("mcp_registry.oauth_required_clear_failed", { server: server.name });
    }
    return answer ?? marked;
  };

  const tokenStore: McpTokenStore = {
    read: async (key) => {
      const stored = await vault.get(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, key);
      return stored.ok ? stored.value : null;
    },
    write: async (key, value, refreshOwner) => (await vault.set(
      ACCOUNT_SCOPE_ALL,
      MCP_SECRET_VAULT_KIND,
      key,
      value,
      refreshOwner ? { refreshOwner } : undefined,
    )).ok,
    vault,
  };

  // One renewal per vault key at a time, and on one machine of the account
  // (see renewDueMcpToken). A server that rotates refresh tokens treats a
  // second use of the old one as a replay and can revoke the grant.
  /** The server's stored sign-in, renewed first when it is due. */
  const currentSignIn = async (server: McpRegistryServer): Promise<McpRegistryResult<McpOAuthToken | null>> => {
    const key = mcpOAuthVaultKey(server);
    const stored = await vault.get(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, key);
    if (!stored.ok) return stored;
    const token = parseMcpOAuthToken(stored.value);
    if (!token || !stored.value || mcpOAuthTokenState(token, server) === "none" || !mcpTokenDue(token)) {
      return { ok: true, value: token };
    }
    return {
      ok: true,
      value: await renewDueMcpToken({
        key,
        raw: stored.value,
        token,
        store: tokenStore,
        adeHome: options.adeHome,
        fetchImpl,
        logger: options.logger,
        server: server.name,
      }),
    };
  };

  /** One server's sign-in as the page shows it, renewing it first when it is due. */
  const signInStatus = async (server: McpRegistryServer): Promise<McpRegistryResult<McpServerSignIn | null>> => {
    if (server.transport === "stdio" || !server.url) return { ok: true, value: null };
    const current = await currentSignIn(server);
    if (!current.ok) return current;
    const token = current.value;
    const state = mcpOAuthTokenState(token, server);
    if (state !== "none") return { ok: true, value: { server: server.name, state, expiresAt: token?.expiresAt ?? null } };
    // A server with a header of its own already says how it signs in.
    if (server.headerNames.length) return { ok: true, value: null };
    const url = server.url;
    const required = expectsMcpBrowserSignIn(server) || await syncSignInRequired({ ...server, url }, await needsSignIn(url));
    return { ok: true, value: required ? { server: server.name, state: "needed", expiresAt: null } : null };
  };

  /**
   * The headers an agent gets for this server on this computer: the person's
   * own header values, plus DAEX's sign-in as `Authorization: Bearer` (renewed
   * first when due) unless the person set that header. `fingerprint` changes
   * with any of them, so a cached handshake never outlives a new sign-in.
   */
  const agentHeaders = async (server: McpRegistryServer): Promise<McpRegistryResult<{
    headers: Record<string, string>;
    /** Some header signs in: the person's own key, or DAEX's token. */
    authenticated: boolean;
    /** The sign-in is the person's own header, not DAEX's token. */
    ownCredential: boolean;
    fingerprint: string;
  }>> => {
    const headers: Record<string, string> = {};
    for (const name of server.headerNames) {
      const value = await vault.get(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, mcpSecretVaultKey(server, "header", name));
      if (!value.ok) return value;
      // Even a workspace header can select the account. Never check a
      // different one by sending a partial set of headers.
      if (!value.value) return { ok: false, rejected: true, message: `Enter a value for ${name} before checking this connection.` };
      headers[name] = value.value;
    }
    const ownCredential = carriesMcpSignIn(headers);
    const current = await currentSignIn(server);
    if (!current.ok) return current;
    const token = current.value;
    if (token && mcpOAuthTokenState(token, server) === "valid" && !Object.keys(headers).some((name) => name.toLowerCase() === "authorization")) {
      headers.Authorization = `Bearer ${token.accessToken}`;
    }
    const fingerprint = createHash("sha256")
      .update(JSON.stringify(Object.entries(headers).sort(([a], [b]) => a.localeCompare(b))))
      .digest("hex");
    return { ok: true, value: { headers, authenticated: carriesMcpSignIn(headers), ownCredential, fingerprint } };
  };

  /**
   * Corrects the transport of one saved server, read from the store as it is
   * now: only the entry with this name, URL and old transport changes, so an
   * edit made meanwhile on another computer wins.
   */
  const repairTransport = async (server: McpRegistryServer, transport: McpRemoteTransport): Promise<boolean> => {
    const settings = options.settings;
    if (!settings || server.transport === transport) return false;
    // The whole list is written back, so it must be the account's latest:
    // at startup the local copy may predate another computer's edit.
    const pulled = await settings.syncStatus();
    if (!pulled.ok || pulled.value !== "ready") {
      options.logger?.warn("mcp_registry.transport_repair_skipped", { server: server.name, reason: pulled.ok ? pulled.value ?? "unknown" : pulled.message });
      return false;
    }
    const accountUserId = options.accountUserId?.() ?? null;
    if (!accountUserId) return false;
    const first = await settings.get(ACCOUNT_SCOPE_ALL, MCP_SERVERS_SETTING_KEY);
    if (!first.ok) {
      options.logger?.warn("mcp_registry.transport_repair_failed", { server: server.name, reason: first.message });
      return false;
    }
    const before = first.value;
    let changed = false;
    const next = normalizeMcpRegistry(before).map((entry) => {
      if (entry.name !== server.name || entry.connectionId !== server.connectionId || entry.transport !== server.transport || !sameMcpServerUrl(entry.url, server.url ?? "")) return entry;
      changed = true;
      return { ...entry, transport };
    });
    if (!changed) return false;
    // Older stores lack conditional writes. Recheck immediately before the update too.
    const again = await settings.get(ACCOUNT_SCOPE_ALL, MCP_SERVERS_SETTING_KEY);
    if (!again.ok || JSON.stringify(again.value) !== JSON.stringify(before)) {
      options.logger?.info?.("mcp_registry.transport_repair_deferred", { server: server.name });
      return false;
    }
    const written = await settings.set(ACCOUNT_SCOPE_ALL, MCP_SERVERS_SETTING_KEY, next, { expectedAccountUserId: accountUserId, expectedValue: before });
    if (!written.ok) {
      options.logger?.warn("mcp_registry.transport_repair_failed", { server: server.name });
      return false;
    }
    options.logger?.info?.("mcp_registry.transport_repaired", { server: server.name, from: server.transport, to: transport });
    return true;
  };

  /** One handshake, as the page shows it, with the account's sign-in mark kept in step. */
  const connectionFor = async (server: McpRegistryServer & { url: string }, force: boolean): Promise<McpServerConnection> => {
    const checkedAt = () => new Date().toISOString();
    const auth = await agentHeaders(server);
    if (!auth.ok) return { server: server.name, state: "failed", message: auth.message, checkedAt: checkedAt() };
    const key = `${server.connectionId ?? ""}\n${server.url}\n${auth.value.fingerprint}`;
    // A tool call turned away on this computer is newer than any cached
    // handshake, so it is read every time, not cached with it. It counts only
    // for a server that offers the sign-in DAEX's Sign in button does.
    const withTurnedAway = (result: McpServerConnection): McpServerConnection =>
      result.state === "connected" && result.signInOffered
        ? { ...result, turnedAway: wasMcpTurnedAway(options.adeHome, mcpRegistrationSlot(server), server.url) }
        : result;
    const cached = connectionCache.get(server.name);
    if (!force && cached && cached.key === key && Date.now() - cached.at < CONNECTION_TTL_MS) return withTurnedAway(cached.result);
    const inFlightKey = `${server.name}\n${key}`;
    const running = connectionsInFlight.get(inFlightKey);
    if (running) return withTurnedAway(await running);
    const pending = (async (): Promise<McpServerConnection> => {
      let check: McpConnectionCheck;
      try {
        check = await runCheck({ url: server.url, headers: auth.value.headers, authenticated: auth.value.authenticated, fetch: fetchImpl });
      } catch (error) {
        check = { state: "failed", message: error instanceof Error ? error.message : String(error) };
      }
      // Only an anonymous answer says whether the server itself wants a
      // sign-in. A rejected token says the sign-in needs redoing, which the
      // token's own state covers.
      if (!auth.value.authenticated && check.state !== "failed") {
        probes.set(server.url, { at: Date.now(), needsSignIn: check.state === "needs-sign-in" });
        await syncSignInRequired(server, check.state === "needs-sign-in").catch((error: unknown) => {
          options.logger?.warn("mcp_registry.sign_in_mark_failed", { server: server.name, reason: error instanceof Error ? error.message : String(error) });
          return false;
        });
      }
      // Signed in and through: an earlier refusal on this computer is over.
      if (auth.value.authenticated && check.state === "connected") clearMcpTurnedAway(options.adeHome, mcpRegistrationSlot(server), options.logger);
      // The person's own key turned away is a wrong key, not a sign-in DAEX
      // can do: its OAuth sign-in would start from a server that never offered one.
      if (check.state === "needs-sign-in" && auth.value.ownCredential) {
        check = { state: "failed", message: "The server refused the key in its headers (401). Check the key." };
      }
      const result: McpServerConnection = check.state === "connected"
        ? { ...check, turnedAway: false, server: server.name, checkedAt: checkedAt() }
        : { ...check, server: server.name, checkedAt: checkedAt() };
      connectionCache.set(server.name, { key, at: Date.now(), result });
      return result;
    })().finally(() => connectionsInFlight.delete(inFlightKey));
    connectionsInFlight.set(inFlightKey, pending);
    return withTurnedAway(await pending);
  };

  /**
   * One server's handshake, then its saved transport corrected when a full
   * handshake (not a 401, which says nothing of the transport) answered on
   * the other one.
   */
  const checkServer = async (server: McpRegistryServer & { url: string }, force: boolean): Promise<{ result: McpServerConnection; repaired: boolean }> => {
    const result = await connectionFor(server, force);
    const repaired = result.state === "connected" && await repairTransport(server, result.transport);
    return { result, repaired };
  };

  /** Removes every vault item under one server, except the keys named. */
  const removeServerSecrets = async (server: Pick<McpRegistryServer, "name" | "connectionId">, keep: readonly string[] = []): Promise<McpRegistryResult<null>> => {
    if (!validVaultOwner(server.name, server.connectionId)) return INVALID_SECRET;
    const listed = await vault.list(ACCOUNT_SCOPE_ALL);
    if (!listed.ok) return listed;
    const prefix = mcpSecretVaultKeyPrefix(server);
    for (const item of listed.value) {
      if (item.kind !== MCP_SECRET_VAULT_KIND || item.deleted === true) continue;
      if (!item.key.startsWith(prefix) || keep.includes(item.key)) continue;
      const removed = await vault.remove(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, item.key);
      if (!removed.ok) return removed;
    }
    return { ok: true, value: null };
  };

  return {
    /**
     * Where this computer and this project keep their "switched off here" lists.
     * A project whose checkout is on another computer has no root here;
     * `remoteOrigin`, its git address, names it.
     */
    context(projectRoot: string | null | undefined, remoteOrigin?: string | null): McpRegistryContext {
      return readCachedMcpRegistry(options.adeHome, projectRoot?.trim() || null, remoteOrigin?.trim() || null);
    },

    /** What this computer holds and can start, for the servers given. */
    async check(rawServers: unknown): Promise<McpRegistryResult<McpRegistryCheck>> {
      const servers = normalizeMcpRegistry(rawServers);
      const heldSecretKeys: string[] = [];
      // The list bridge may return metadata without values. Read just these
      // keys in small batches, avoiding both serial IPC and a request per
      // field in flight for a large registry.
      const keys = servers.flatMap(mcpSecretVaultKeys);
      const batchSize = 8;
      for (let start = 0; start < keys.length; start += batchSize) {
        const batch = keys.slice(start, start + batchSize);
        const values = await Promise.all(batch.map(async (key) => ({
          key, value: await vault.get(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, key),
        })));
        for (const { key, value } of values) {
          if (!value.ok) return value;
          if (value.value) heldSecretKeys.push(key);
        }
      }
      const missingCommands = servers
        .filter((server) => server.transport === "stdio" && !commandExists(server.command ?? ""))
        .map((server) => server.name);
      const statuses = await Promise.all(servers.map(signInStatus));
      const failed = statuses.find((status) => !status.ok);
      if (failed && !failed.ok) return failed;
      const signInList = statuses.flatMap((status) => (status.ok && status.value ? [status.value] : []));
      return { ok: true, value: { heldSecretKeys, missingCommands, signIns: signInList } };
    },

    /**
     * A real handshake with each HTTP / SSE server that is on: what decides
     * "Connected", "Needs sign-in" or "Can't connect". A server whose saved
     * transport is not the one that answered is corrected in the account's
     * list (`repaired` names those), so it works without being added again.
     */
    async connections(names: readonly string[], args: { force?: boolean } = {}): Promise<McpRegistryResult<McpRegistryConnections>> {
      // Checks send the account's saved header values, so they go only to a
      // server as the account saved it: each name is looked up in the saved
      // list, never taken from the caller.
      if (!options.settings) return { ok: true, value: { connections: [], repaired: [] } };
      const saved = await options.settings.get(ACCOUNT_SCOPE_ALL, MCP_SERVERS_SETTING_KEY);
      if (!saved.ok) return saved;
      const savedByName = new Map(normalizeMcpRegistry(saved.value).map((server) => [server.name, server]));
      const localMachineKey = readLocalMachineKey(options.adeHome);
      const localIsCloud = isAdeCloudComputer();
      const checked = await Promise.all([...new Set(names)].map(async (name) => {
        const server = savedByName.get(name);
        if (!server) {
          const result: McpServerConnection = { server: name, state: "failed", message: "It isn't in your account's list yet.", checkedAt: new Date().toISOString() };
          return { result, repaired: false };
        }
        if (server.transport === "stdio" || !server.url || !server.enabled) return null;
        if (
          (localMachineKey !== null || localIsCloud)
          && !mcpServerAllowedOnMachine(server, { machineKey: localMachineKey, isCloud: localIsCloud })
        ) {
          return null;
        }
        return await checkServer({ ...server, url: server.url }, args.force === true);
      }));
      const done = checked.filter((entry) => entry != null);
      return {
        ok: true,
        value: {
          connections: done.map((entry) => entry.result),
          repaired: done.filter((entry) => entry.repaired).map((entry) => entry.result.server),
        },
      };
    },

    /**
     * Signs one server in through the browser and keeps the token in the
     * account vault. Resolves when the browser comes back, is cancelled, or
     * times out.
     */
    async signIn(rawServer: unknown): Promise<McpRegistrySignInResult> {
      const server = normalizeMcpRegistryServer(rawServer);
      if (!server || server.transport === "stdio" || !server.url) {
        return { ok: false, rejected: true, message: "Only an HTTP or SSE server can be signed in to." };
      }
      const owner = options.accountUserId?.();
      const changed = { ok: false, rejected: true, message: "The connection changed during sign-in. Review it and sign in again." } as const;
      // A remote approval can precede local sync. Check the registration
      // before opening the browser and again after it returns. A missing
      // entry in a readable registry is a removal, not a new sign-in.
      const readTarget = async () => {
        let servers: McpRegistryServer[] | undefined;
        if (options.settings) {
          const row = await options.settings.get(ACCOUNT_SCOPE_ALL, MCP_SERVERS_SETTING_KEY);
          if (!row.ok) return row;
          servers = normalizeMcpRegistry(row.value);
        } else {
          servers = readCachedMcpRegistry(options.adeHome, null).cached?.servers;
        }
        const current = servers?.find((item) => item.name === server.name);
        if (options.accountUserId?.() !== owner || (servers && (!current
          || current.connectionId !== server.connectionId || current.url !== server.url))) return changed;
        return { ok: true as const, where: (current ?? server).where };
      };
      const before = await readTarget();
      if (!before.ok) return before;
      const outcome = await signIns.signIn({ name: server.name, url: server.url });
      if (!outcome.ok) {
        return outcome.cancelled
          ? { ok: false, rejected: true, cancelled: true, message: outcome.message }
          : { ok: false, rejected: true, message: outcome.message };
      }
      const after = await readTarget();
      if (!after.ok) return after;
      const effectiveWhere = after.where;
      const where = vaultWhereFor(effectiveWhere);
      // If a token row already exists and `where` is null ("everywhere"), omit
      // `where` so a concurrent narrowing edit's tighter vault `where_scope`
      // is preserved instead of being overwritten back to unrestricted.
      const tokenKey = mcpOAuthVaultKey(server);
      const existingToken = where === null
        ? await vault.get(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, tokenKey)
        : null;
      const preserveExistingWhere = where === null && Boolean(existingToken?.ok && existingToken.value);
      // This machine owns renewal when it is allowed by `where`; if the user
      // signed in here for an excluded scope (e.g. "Only DAEX Cloud"), release
      // ownership immediately so an in-scope machine claims and renews it.
      const deviceId = readLocalDeviceId(options.adeHome);
      const allowedHere = mcpServerAllowedOnMachine(
        { where: effectiveWhere },
        { machineKey: readLocalMachineKey(options.adeHome), isCloud: isAdeCloudComputer() },
      );
      const refreshOwner = allowedHere ? (deviceId ?? undefined) : ROTATING_OWNER_RELEASED;
      if (options.accountUserId?.() !== owner) return changed;
      const saved = await vault.set(
        ACCOUNT_SCOPE_ALL,
        MCP_SECRET_VAULT_KIND,
        tokenKey,
        JSON.stringify({ ...outcome.token, connectionId: server.connectionId }),
        {
          ...(refreshOwner ? { refreshOwner } : {}),
          ...(preserveExistingWhere ? {} : { where }),
        },
      );
      if (!saved.ok) return saved;
      probes.delete(server.url);
      connectionCache.delete(server.name);
      clearMcpTurnedAway(options.adeHome, mcpRegistrationSlot(server), options.logger);
      return { ok: true, value: { server: server.name, state: "valid", expiresAt: outcome.token.expiresAt } };
    },

    cancelSignIn(server: string): boolean {
      return signIns.cancel(server);
    },

    async signOut(server: string, connectionId?: string): Promise<McpRegistryResult<null>> {
      if (!validVaultOwner(server, connectionId)) return INVALID_SECRET;
      connectionCache.delete(server);
      return await vault.remove(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, mcpOAuthVaultKey({ name: server, connectionId }));
    },

    /**
     * Renews due sign-ins while ADE runs, so agents stay signed in without the
     * settings page being open. Chats on other computers read the renewed
     * token from the account vault. Returns the stop function.
     */
    startRenewal(): () => void {
      const renewDue = async () => {
        const context = readCachedMcpRegistry(options.adeHome, null);
        for (const server of renewableServersHere(context)) {
          const current = await currentSignIn(server).catch((error: unknown) => {
            options.logger?.warn("mcp_registry.oauth_renewal_failed", { reason: error instanceof Error ? error.message : String(error) });
            return null;
          });
          const checkedKey = `${server.name}\n${server.connectionId ?? ""}\n${server.url}`;
          if (!current?.ok || backgroundChecked.has(checkedKey)) continue;
          backgroundChecked.add(checkedKey);
          // One real handshake per server per run: it keeps the sign-in mark
          // in step (a server added on another computer is held back here too)
          // and corrects a server saved with the wrong transport (an HTTP
          // server saved as SSE fails in every agent), without the settings
          // page being opened.
          await checkServer(server, false).catch((error: unknown) => {
            options.logger?.warn("mcp_registry.background_check_failed", { server: server.name, reason: error instanceof Error ? error.message : String(error) });
          });
        }
      };
      const timer = setInterval(() => void renewDue(), RENEW_EVERY_MS);
      timer.unref?.();
      void renewDue();
      return () => clearInterval(timer);
    },

    dispose(): void {
      signIns.dispose();
    },

    async setSecret(
      ref: McpRegistrySecretRef,
      value: unknown,
      writeOptions?: { where?: WhereScope | null },
    ): Promise<McpRegistryResult<null>> {
      const key = secretKey(ref);
      if (!key || typeof value !== "string" || !value.length) return INVALID_SECRET;
      // Resolve the server's saved `where` from the brain's live settings (or
      // cache when settings isn't wired) when the caller didn't supply one, and
      // fail closed if the registry can't be read so a restricted server never
      // writes an unrestricted secret into the vault.
      let effectiveWhere: WhereScope | null | undefined = writeOptions?.where;
      if (effectiveWhere === undefined) {
        let servers: McpRegistryServer[];
        if (options.settings) {
          const row = await options.settings.get(ACCOUNT_SCOPE_ALL, MCP_SERVERS_SETTING_KEY);
          if (!row.ok) return { ok: false, unavailable: true, message: row.message };
          servers = normalizeMcpRegistry(row.value);
        } else {
          const cached = readCachedMcpRegistry(options.adeHome, null).cached;
          if (!cached) {
            return {
              ok: false, unavailable: true,
              message: `${BRAND.NAME} couldn't read ${ref.server}'s computer scope, so the credential wasn't saved.`,
            };
          }
          servers = cached.servers;
        }
        const serverEntry = servers.find((entry) => entry.name === ref.server);
        if (!serverEntry || serverEntry.connectionId !== ref.connectionId) {
          return { ok: false, rejected: true, message: `${ref.server} was removed or replaced on another computer.` };
        }
        effectiveWhere = serverEntry.where ?? null;
      }
      return await vault.set(
        ACCOUNT_SCOPE_ALL,
        MCP_SECRET_VAULT_KIND,
        key,
        value,
        { where: vaultWhereFor(effectiveWhere) },
      );
    },

    async removeSecret(ref: McpRegistrySecretRef): Promise<McpRegistryResult<null>> {
      const key = secretKey(ref);
      if (!key) return INVALID_SECRET;
      return await vault.remove(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, key);
    },

    /**
     * Propagates a server's computer scope (`where`) to every secret credential
     * stored for it in the account vault (OAuth token, env vars, headers), so
     * excluded computers and DAEX Cloud never receive or retain those secrets.
     */
    async syncWhere(server: string, where: WhereScope | null | undefined, connectionId?: string): Promise<McpRegistryResult<null>> {
      if (!validVaultOwner(server, connectionId)) return INVALID_SECRET;
      const owner = { name: server, connectionId };
      if (!vault.setWhere) return { ok: true, value: null };
      // Pull latest keys from the relay first so credentials written on another
      // computer (or currently withheld from this computer) are included. Fail
      // closed if the pull fails so scope updates never omit unseen credentials.
      if (vault.sync) {
        let syncResult: AccountVaultResult<unknown>;
        try {
          syncResult = await vault.sync({ maxAgeMs: 0 });
        } catch (error) {
          options.logger?.warn("mcp_registry.sync_where_vault_sync_failed", {
            server,
            reason: error instanceof Error ? error.message : String(error),
          });
          return {
            ok: false,
            unavailable: true,
            message: `${BRAND.NAME} couldn't refresh saved credentials for ${server}. Check your connection and try again.`,
          };
        }
        if (!syncResult.ok || (syncResult.value != null && syncResult.value !== "ready")) {
          options.logger?.warn("mcp_registry.sync_where_vault_sync_not_ready", {
            server,
            status: syncResult.ok ? String(syncResult.value) : syncResult.message,
          });
          return {
            ok: false,
            unavailable: true,
            message: !syncResult.ok
              ? syncResult.message
              : `${BRAND.NAME} couldn't refresh saved credentials for ${server}. Check your connection and try again.`,
          };
        }
      }
      const listed = await vault.list(ACCOUNT_SCOPE_ALL);
      if (!listed.ok) return listed;
      const prefix = mcpSecretVaultKeyPrefix(owner);
      const requiredKey = mcpOAuthRequiredVaultKey(owner);
      const keySet = new Set<string>(
        listed.value
          .filter((item) =>
            item.kind === MCP_SECRET_VAULT_KIND
            && item.deleted !== true
            && item.key.startsWith(prefix)
            && item.key !== requiredKey)
          .map((item) => item.key),
      );
      // Include deterministic keys for this server too (the relay skips rows
      // that don't exist, and updates any row that was previously withheld here).
      keySet.add(mcpOAuthVaultKey(owner));
      const cachedServer = readCachedMcpRegistry(options.adeHome, null).cached?.servers
        .find((entry) => entry.name === server && entry.connectionId === connectionId);
      if (cachedServer) {
        for (const k of mcpSecretVaultKeys(cachedServer)) keySet.add(k);
      }
      const refs: AccountVaultWhereItemRef[] = [...keySet].sort().map((key) => ({
        scope: ACCOUNT_SCOPE_ALL,
        kind: MCP_SECRET_VAULT_KIND,
        key,
      }));
      if (!refs.length) return { ok: true, value: null };
      const syncWhereErrors: Record<Exclude<AccountVaultWhereAnswer, "ok">, string> = {
        stale: "This server's credentials changed on another computer. Try again.",
        unsupported: `${BRAND.NAME}'s account relay doesn't support restricting credential sync yet. Update and try again.`,
        unavailable: `${BRAND.NAME} couldn't update which computers receive ${server}'s credentials. Check your connection and try again.`,
      };
      // Chunk to stay under push-relay's MAX_WHERE_ITEMS (50) per request, e.g.
      // when a server with 32 headers replaces all of them in a single edit.
      const MAX_WHERE_BATCH = 50;
      const targetWhere = vaultWhereFor(where);
      for (let offset = 0; offset < refs.length; offset += MAX_WHERE_BATCH) {
        const batch = refs.slice(offset, offset + MAX_WHERE_BATCH);
        const answer = await vault.setWhere(batch, { where: targetWhere });
        if (!answer.ok) return answer;
        if (answer.value !== "ok") {
          return {
            ok: false,
            unavailable: true,
            message: syncWhereErrors[answer.value],
          };
        }
      }
      return { ok: true, value: null };
    },

    /**
     * Drops the vault items a server no longer names. With no `keep`, all of
     * them: that is what removing the server does.
     */
    async pruneSecrets(server: string, keep?: McpRegistryServer | null, connectionId?: string): Promise<McpRegistryResult<null>> {
      const kept = keep ? normalizeMcpRegistryServer(keep) : null;
      const owner = { name: server, connectionId: connectionId ?? kept?.connectionId };
      if (keep && (!kept || kept.name !== server || kept.connectionId !== owner.connectionId)) return INVALID_SECRET;
      // An edit keeps the sign-in; it is dropped only with the server. One for
      // an old URL is ignored at launch, and the next sign-in replaces it.
      // The sign-in-required mark is kept the same way: it names the URL it
      // was seen for, so an edit to another URL makes it stale by itself.
      return await removeServerSecrets(
        owner,
        kept ? [...mcpSecretVaultKeys(kept), mcpOAuthVaultKey(kept), mcpOAuthRequiredVaultKey(kept)] : [],
      );
    },

    /** The servers the provider CLIs have here. Names only. */
    scan(projectRoot: string | null | undefined): McpRegistryScan {
      return toFoundServers(scanConfigs({ projectRoot: projectRoot?.trim() || null }));
    },

    /**
     * Moves one found server's values into the vault and answers with its
     * definition, for the renderer to add to the list. The values go from the
     * provider's file to the vault inside this process.
     */
    async importServer(
      name: string,
      projectRoot: string | null | undefined,
      scopeOptions?: { where?: WhereScope | null; projects?: ProjectsScope | null; expected?: McpRegistryServer; provider?: string },
    ): Promise<McpRegistryImportResult> {
      const provider = scopeOptions?.provider;
      const matches = scanConfigs({ projectRoot: projectRoot?.trim() || null }).servers
        .filter((s) => s.name === name && (!provider || s.providers.some((p) => p === provider)));
      if (matches.length > 1) {
        return { ok: false, rejected: true, message: "Choose which tool to import from in Settings." };
      }
      const found = matches[0];
      const expected = scopeOptions?.expected;
      const where = scopeOptions?.where ? normalizeWhereScope(scopeOptions.where) : undefined;
      const projects = scopeOptions?.projects ? normalizeProjectsScope(scopeOptions.projects) : undefined;
      const server = found ? normalizeMcpRegistryServer({
        ...found,
        name: expected?.name ?? found.name,
        connectionId: expected?.connectionId,
        envNames: Object.keys(found.env),
        headerNames: Object.keys(found.headers),
        enabled: true,
        ...(where && where.mode !== "everywhere" ? { where } : {}),
        ...(projects && (projects.mode !== "all" || projects.personalChats === false) ? { projects } : {}),
      }) : null;
      if (!found || !server) {
        return { ok: false, rejected: true, message: "That server is no longer in a provider's settings on this computer." };
      }
      // Bind both sides before copying any values. In particular a second
      // account must never clear the original provider name in the vault.
      const changed = { ok: false, rejected: true, message: "This configuration changed. Review it and try again." } as const;
      if (expected && (expected.connectionId !== server.connectionId || !sameMcpServerTarget(expected, server) || expected.transport !== server.transport
        || JSON.stringify(expected.headerNames) !== JSON.stringify(server.headerNames)
        || JSON.stringify(expected.envNames) !== JSON.stringify(server.envNames))) return changed;
      if (options.settings) {
        const row = await options.settings.get(ACCOUNT_SCOPE_ALL, MCP_SERVERS_SETTING_KEY);
        if (!row.ok) return row;
        const destination = normalizeMcpRegistry(row.value).find((item) => item.name === server.name);
        if (expected ? !destination || !destination.pendingSince || destination.enabled
          || destination.connectionId !== expected.connectionId || !sameMcpServerTarget(destination, server)
          || JSON.stringify(normalizeWhereScope(destination.where)) !== JSON.stringify(normalizeWhereScope(where))
          : Boolean(destination)) return changed;
      }
      // Start clean: a server removed and imported again must not pick up a
      // value left under a name it no longer has.
      const cleared = await removeServerSecrets(server);
      if (!cleared.ok) return cleared;
      const vaultWhere = vaultWhereFor(server.where);
      const values: Array<[McpRegistrySecretRef["field"], string, string]> = [
        ...server.envNames.map((field): [McpRegistrySecretRef["field"], string, string] => ["env", field, found.env[field] ?? ""]),
        ...server.headerNames.map((field): [McpRegistrySecretRef["field"], string, string] => ["header", field, found.headers[field] ?? ""]),
      ];
      for (const [field, fieldName, value] of values) {
        // An empty value is a variable the provider reads from its own
        // environment. Nothing to store; the page shows it as missing.
        if (!value.length) continue;
        const stored = await vault.set(
          ACCOUNT_SCOPE_ALL,
          MCP_SECRET_VAULT_KIND,
          mcpSecretVaultKey(server, field, fieldName),
          value,
          { where: vaultWhere },
        );
        if (!stored.ok) return stored;
      }
      return { ok: true, value: server };
    },
  };
}
