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
import {
  MCP_SECRET_VAULT_KIND,
  MCP_SERVERS_SETTING_KEY,
  carriesMcpSignIn,
  isValidMcpFieldName,
  isValidMcpRegistryName,
  mcpOAuthRequiredVaultKey,
  mcpOAuthTokenState,
  mcpOAuthVaultKey,
  mcpRegistryState,
  sameMcpServerUrl,
  mcpSecretVaultKey,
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
  whereAllowsMachine,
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
  CredentialRenewalLockTimeoutError,
  credentialRenewalLockFileName,
  withCredentialRenewalLock,
} from "../account/credentialRenewalLock";
import {
  ROTATING_OWNER_RELEASED,
  decideRotatingRenewal,
  type RotatingCredentialVault,
} from "../account/rotatingCredentialOwner";
import { safeVault } from "../account/accountVaultRead";
import { describeVaultFailure } from "../account/vaultWrite";
import { scanProviderMcpConfigs, toFoundServers, type ProviderMcpScan } from "./mcpProviderConfigScan";
import { createMcpOAuthSignIns, probeMcpAuth, refreshMcpOAuthToken, type McpFetch } from "./mcpOAuth";
import { clearMcpTurnedAway, wasMcpTurnedAway } from "./mcpTurnedAway";
import { checkMcpConnection } from "./mcpConnectionCheck";
import type { AccountSettingsSyncService } from "../account/accountSettingsSync";
import type { McpConnectionCheck, McpRemoteTransport } from "../../../shared/types/mcpRegistry";
import { BRAND } from "../../../shared/brand";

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

/**
 * Renew a sign-in this close to running out, or after it has, when the server
 * gave a refresh token. Many servers issue one-hour tokens, so this is what
 * keeps agents signed in.
 */
const REFRESH_WITHIN_MS = 15 * 60 * 1000;
/** How often this computer looks for sign-ins to renew while ADE runs. */
const RENEW_EVERY_MS = 5 * 60 * 1000;
/** How long one "does this server want a sign-in" answer is reused. */
const PROBE_TTL_MS = 10 * 60 * 1000;
/** The refresh call times out at 10 s; a lock older than this is a crashed holder's. */
const RENEW_LOCK_STALE_MS = 60 * 1000;
const RENEW_LOCK_TIMEOUT_MS = 20 * 1000;
const renewingMcpOAuthTokens = new Map<string, Promise<McpOAuthToken>>();

/** Where one sign-in lives: read and write its value, and (optionally) ask the vault who renews it. */
type McpTokenStore = {
  read: (key: string) => Promise<string | null>;
  write: (key: string, value: string, refreshOwner: string | null) => Promise<boolean>;
  vault: RotatingCredentialVault | null;
};

function mcpTokenDue(token: McpOAuthToken): boolean {
  return Boolean(token.refreshToken && token.expiresAt && Date.parse(token.expiresAt) - Date.now() < REFRESH_WITHIN_MS);
}

/**
 * Renew one due sign-in, if this machine is the one that renews it.
 *
 * One owner renews, everyone else reads (see rotatingCredentialOwner.ts). A
 * machine that is not the owner returns whatever the vault holds now, which is
 * the owner's latest token once it has published. On the owner, the desktop
 * app and the brain take a file lock, and whoever gets it second finds the
 * token already renewed and uses it.
 */
async function renewDueMcpToken(args: {
  key: string;
  raw: string;
  token: McpOAuthToken;
  store: McpTokenStore;
  adeHome: string;
  fetchImpl: McpFetch;
  logger?: { warn: (event: string, meta?: Record<string, unknown>) => void; info?: (event: string, meta?: Record<string, unknown>) => void } | null;
  server: string;
}): Promise<McpOAuthToken> {
  const { key, token, store } = args;
  if (!mcpTokenDue(token)) return token;
  const existing = renewingMcpOAuthTokens.get(key);
  if (existing) return await existing;
  const deviceId = readLocalDeviceId(args.adeHome);
  const readLatest = async (): Promise<{ raw: string | null; token: McpOAuthToken | null }> => {
    const raw = await store.read(key);
    return { raw, token: parseMcpOAuthToken(raw) };
  };
  const pending = (async (): Promise<McpOAuthToken> => {
    const verdict = await decideRotatingRenewal({
      vault: store.vault,
      deviceId,
      ref: { scope: ACCOUNT_SCOPE_ALL, kind: MCP_SECRET_VAULT_KIND, key },
      expiresAtMs: token.expiresAt ? Date.parse(token.expiresAt) : null,
      currentValue: args.raw,
      logger: args.logger,
      logContext: { source: "mcp_oauth", server: args.server },
    });
    if (!verdict.renew) {
      // Another machine renews this one. Its latest token, when it has published.
      const latest = await readLatest();
      return latest.token ?? token;
    }
    const renewUnderLock = async (): Promise<McpOAuthToken> => {
      const latest = await readLatest();
      // A sibling process on this machine renewed while this one waited.
      if (latest.raw !== args.raw) return latest.token ?? token;
      const renewed = await refreshMcpOAuthToken(token, args.fetchImpl);
      // The sign-in keeps working until it runs out, and the row then asks for
      // a new one, so a failed renewal is logged rather than shown.
      if (typeof renewed === "string") {
        args.logger?.warn("mcp_registry.oauth_refresh_failed", { reason: renewed });
        return token;
      }
      if (await store.write(key, JSON.stringify(renewed), deviceId)) return renewed;
      args.logger?.warn("mcp_registry.oauth_refresh_not_saved", { server: args.server });
      return token;
    };
    try {
      return await withCredentialRenewalLock(
        path.join(args.adeHome, "secrets"),
        credentialRenewalLockFileName("mcp-oauth-renew", key),
        renewUnderLock,
        { timeoutMs: RENEW_LOCK_TIMEOUT_MS, staleMs: RENEW_LOCK_STALE_MS },
      );
    } catch (error) {
      if (!(error instanceof CredentialRenewalLockTimeoutError)) throw error;
      // Another process on this machine is still renewing; use what is stored.
      return (await readLatest()).token ?? token;
    }
  })().finally(() => renewingMcpOAuthTokens.delete(key));
  renewingMcpOAuthTokens.set(key, pending);
  return await pending;
}

/**
 * What the registry holds for a server URL a provider wants a sign-in for.
 * `serverName` is the registry's name for it (the provider may call it
 * something else); `off` means it is switched off here, so no token is handed over.
 */
export type McpRegistryAuthLookup = {
  accessToken?: string;
  expiresIn?: number;
  registryConfigured: boolean;
  serverName?: string;
  off?: boolean;
};

export type McpRegistryAuthLookupContext = {
  serverName?: string | null;
  projectRoot?: string | null;
  isPersonalChat?: boolean;
};

export function createMcpRegistryAuthTokenResolver(args: {
  adeHome: string;
  readSecret: (key: string) => string | null | Promise<string | null>;
  /** `refreshOwner` is this machine's device id when it renewed the token. */
  writeSecret: (key: string, value: string, refreshOwner: string | null) => boolean | Promise<boolean>;
  /**
   * The account vault, for who-renews. Without it this resolver renews as a
   * single machine would (still under the machine-local lock).
   */
  getVault?: () => RotatingCredentialVault | null | undefined;
  logger?: { warn: (event: string, meta?: Record<string, unknown>) => void } | null;
  fetch?: McpFetch;
}): (serverUrl: string, lookupContext?: McpRegistryAuthLookupContext) => Promise<McpRegistryAuthLookup> {
  const fetchImpl = args.fetch ?? fetch;
  const resolveVault = (): RotatingCredentialVault | null => safeVault(args.getVault, (error) => {
    args.logger?.warn("mcp_registry.account_vault_unavailable", { error: describeVaultFailure(error) });
  });
  return async (serverUrl, lookupContext) => {
    const url = serverUrl.trim();
    if (!url) return { registryConfigured: false };
    try {
      const projectRoot = lookupContext?.projectRoot?.trim() || null;
      const context = readCachedMcpRegistry(args.adeHome, projectRoot);
      const { cached } = context;
      if (!cached) return { registryConfigured: false };
      const allMatches = cached.servers.filter((candidate) => sameMcpServerUrl(candidate.url, url));
      if (!allMatches.length) return { registryConfigured: false };
      // Prefer an exact serverName match when the provider named the server
      // (avoids handing account A's token to account B on the same vendor URL).
      const requestedName = lookupContext?.serverName?.trim() || null;
      const exactMatch = requestedName ? allMatches.find((candidate) => candidate.name === requestedName) : null;
      const matches = exactMatch ? [exactMatch] : allMatches;
      const scope = {
        machineKey: context.machineKey ?? null,
        isCloud: context.isCloud === true,
        ...(projectRoot || lookupContext?.isPersonalChat
          ? {
              projectKeys: context.projectKeys ?? [],
              isPersonalChat: lookupContext?.isPersonalChat === true,
            }
          : {}),
      };
      const activeMatches = matches.filter(
        (candidate) => mcpRegistryState(candidate, { machine: cached.off.machine, project: cached.off.project }, scope) === "on",
      );
      if (!activeMatches.length) {
        return { registryConfigured: true, serverName: matches[0]!.name, off: true };
      }
      // Multiple accounts can share one vendor URL (e.g. `sentry` and `sentry-personal`).
      // Prefer the first active match that already holds an OAuth token for this URL.
      let server = activeMatches[0]!;
      let raw: string | null = null;
      let token: McpOAuthToken | null = null;
      for (const candidate of activeMatches) {
        const candidateRaw = await args.readSecret(mcpOAuthVaultKey(candidate.name));
        const candidateToken = parseMcpOAuthToken(candidateRaw);
        if (candidateToken && mcpOAuthTokenState(candidateToken, candidate) !== "none") {
          server = candidate;
          raw = candidateRaw;
          token = candidateToken;
          break;
        }
      }
      const key = mcpOAuthVaultKey(server.name);
      // A provider's runtime met this server's sign-in challenge: the account
      // now knows it wants one, so the next launch on any computer holds it
      // back until it is signed in rather than handing over its bare URL.
      const markRequired = async () => {
        const requiredKey = mcpOAuthRequiredVaultKey(server.name);
        if (!server.url || sameMcpServerUrl(await args.readSecret(requiredKey), server.url)) return;
        if (!(await args.writeSecret(requiredKey, server.url, null))) {
          args.logger?.warn("mcp_registry.oauth_required_not_saved", { server: server.name });
        }
      };
      if (!token || mcpOAuthTokenState(token, server) === "none") {
        await markRequired();
        return { registryConfigured: true, serverName: server.name };
      }
      const current = raw ? await renewDueMcpToken({
        key,
        raw,
        token,
        store: {
          read: async (readKey) => await args.readSecret(readKey),
          write: async (writeKey, value, refreshOwner) => await args.writeSecret(writeKey, value, refreshOwner),
          vault: resolveVault(),
        },
        adeHome: args.adeHome,
        fetchImpl,
        logger: args.logger,
        server: server.name,
      }) : token;
      if (mcpOAuthTokenState(current, server) !== "valid") {
        await markRequired();
        return { registryConfigured: true, serverName: server.name };
      }
      const expiresIn = current.expiresAt
        ? Math.max(0, Math.ceil((Date.parse(current.expiresAt) - Date.now()) / 1000))
        : 3600;
      return { accessToken: current.accessToken, expiresIn, registryConfigured: true };
    } catch (error) {
      args.logger?.warn("mcp_registry.oauth_chat_lookup_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return { registryConfigured: false };
    }
  };
}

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

function secretKey(ref: McpRegistrySecretRef | null | undefined): string | null {
  if (!ref || typeof ref.server !== "string" || typeof ref.name !== "string") return null;
  if (ref.field !== "env" && ref.field !== "header") return null;
  if (!isValidMcpRegistryName(ref.server) || !isValidMcpFieldName(ref.name)) return null;
  return mcpSecretVaultKey(ref.server, ref.field, ref.name);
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
    const key = mcpOAuthRequiredVaultKey(server.name);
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
    const key = mcpOAuthVaultKey(server.name);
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
    const required = await syncSignInRequired({ ...server, url }, await needsSignIn(url));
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
      const value = await vault.get(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, mcpSecretVaultKey(server.name, "header", name));
      if (!value.ok) return value;
      if (value.value) headers[name] = value.value;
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
      if (entry.name !== server.name || entry.transport !== server.transport || !sameMcpServerUrl(entry.url, server.url ?? "")) return entry;
      changed = true;
      return { ...entry, transport };
    });
    if (!changed) return false;
    // The store has no compare-and-set: read again right before the write and
    // give up if anything moved, so an edit saved meanwhile is never undone
    // (the next check repairs it then).
    const again = await settings.get(ACCOUNT_SCOPE_ALL, MCP_SERVERS_SETTING_KEY);
    if (!again.ok || JSON.stringify(again.value) !== JSON.stringify(before)) {
      options.logger?.info?.("mcp_registry.transport_repair_deferred", { server: server.name });
      return false;
    }
    const written = await settings.set(ACCOUNT_SCOPE_ALL, MCP_SERVERS_SETTING_KEY, next, { expectedAccountUserId: accountUserId });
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
    const key = `${server.url}\n${auth.value.fingerprint}`;
    // A tool call turned away on this computer is newer than any cached
    // handshake, so it is read every time, not cached with it. It counts only
    // for a server that offers the sign-in DAEX's Sign in button does.
    const withTurnedAway = (result: McpServerConnection): McpServerConnection =>
      result.state === "connected" && result.signInOffered
        ? { ...result, turnedAway: wasMcpTurnedAway(options.adeHome, server.name, server.url) }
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
      if (auth.value.authenticated && check.state === "connected") clearMcpTurnedAway(options.adeHome, server.name, options.logger);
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
  const removeServerSecrets = async (server: string, keep: readonly string[] = []): Promise<McpRegistryResult<null>> => {
    if (!isValidMcpRegistryName(server)) return INVALID_SECRET;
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
    /** Where this computer and this project keep their "switched off here" lists. */
    context(projectRoot: string | null | undefined): McpRegistryContext {
      return readCachedMcpRegistry(options.adeHome, projectRoot?.trim() || null);
    },

    /** What this computer holds and can start, for the servers given. */
    async check(rawServers: unknown): Promise<McpRegistryResult<McpRegistryCheck>> {
      const servers = normalizeMcpRegistry(rawServers);
      const heldSecretKeys: string[] = [];
      for (const key of servers.flatMap(mcpSecretVaultKeys)) {
        const value = await vault.get(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, key);
        // No brain to ask is "cannot say", which must not read as "missing".
        if (!value.ok) return value;
        if (value.value != null && value.value.length > 0) heldSecretKeys.push(key);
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
          && !whereAllowsMachine(normalizeWhereScope(server.where), localMachineKey, localIsCloud)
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
      const outcome = await signIns.signIn({ name: server.name, url: server.url });
      if (!outcome.ok) {
        return outcome.cancelled
          ? { ok: false, rejected: true, cancelled: true, message: outcome.message }
          : { ok: false, rejected: true, message: outcome.message };
      }
      // Use the brain's freshest saved `where` scope when available so a stale
      // renderer snapshot can never widen an already-restricted server.
      const cachedServer = readCachedMcpRegistry(options.adeHome, null).cached?.servers
        .find((entry) => entry.name === server.name);
      const effectiveWhere = cachedServer?.where ?? server.where;
      const where = vaultWhereFor(effectiveWhere);
      // This machine owns renewal when it is allowed by `where`; if the user
      // signed in here for an excluded scope (e.g. "Only DAEX Cloud"), release
      // ownership immediately so an in-scope machine claims and renews it.
      const deviceId = readLocalDeviceId(options.adeHome);
      const allowedHere = whereAllowsMachine(normalizeWhereScope(effectiveWhere), readLocalMachineKey(options.adeHome), isAdeCloudComputer());
      const refreshOwner = allowedHere ? (deviceId ?? undefined) : ROTATING_OWNER_RELEASED;
      const saved = await vault.set(
        ACCOUNT_SCOPE_ALL,
        MCP_SECRET_VAULT_KIND,
        mcpOAuthVaultKey(server.name),
        JSON.stringify(outcome.token),
        {
          ...(refreshOwner ? { refreshOwner } : {}),
          where,
        },
      );
      if (!saved.ok) return saved;
      probes.delete(server.url);
      connectionCache.delete(server.name);
      clearMcpTurnedAway(options.adeHome, server.name, options.logger);
      return { ok: true, value: { server: server.name, state: "valid", expiresAt: outcome.token.expiresAt } };
    },

    cancelSignIn(server: string): boolean {
      return signIns.cancel(server);
    },

    async signOut(server: string): Promise<McpRegistryResult<null>> {
      if (!isValidMcpRegistryName(server)) return INVALID_SECRET;
      connectionCache.delete(server);
      return await vault.remove(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, mcpOAuthVaultKey(server));
    },

    /**
     * Renews due sign-ins while ADE runs, so agents stay signed in without the
     * settings page being open. Chats on other computers read the renewed
     * token from the account vault. Returns the stop function.
     */
    startRenewal(): () => void {
      const renewDue = async () => {
        const context = readCachedMcpRegistry(options.adeHome, null);
        const servers = context.cached?.servers ?? [];
        for (const server of servers) {
          if (server.transport === "stdio" || !server.url || !server.enabled) continue;
          if (!whereAllowsMachine(normalizeWhereScope(server.where), context.machineKey ?? null, context.isCloud === true)) continue;
          const url = server.url;
          const current = await currentSignIn(server).catch((error: unknown) => {
            options.logger?.warn("mcp_registry.oauth_renewal_failed", { reason: error instanceof Error ? error.message : String(error) });
            return null;
          });
          const checkedKey = `${server.name}\n${url}`;
          if (!current?.ok || backgroundChecked.has(checkedKey)) continue;
          backgroundChecked.add(checkedKey);
          // One real handshake per server per run: it keeps the sign-in mark
          // in step (a server added on another computer is held back here too)
          // and corrects a server saved with the wrong transport (an HTTP
          // server saved as SSE fails in every agent), without the settings
          // page being opened.
          await checkServer({ ...server, url }, false).catch((error: unknown) => {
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
      return await vault.set(
        ACCOUNT_SCOPE_ALL,
        MCP_SECRET_VAULT_KIND,
        key,
        value,
        writeOptions?.where !== undefined ? { where: vaultWhereFor(writeOptions.where) } : undefined,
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
    async syncWhere(server: string, where: WhereScope | null | undefined): Promise<McpRegistryResult<null>> {
      if (!isValidMcpRegistryName(server)) return INVALID_SECRET;
      if (!vault.setWhere) return { ok: true, value: null };
      // Pull latest keys from the relay first so credentials written on another
      // computer (or currently withheld from this computer) are included.
      if (vault.sync) {
        await vault.sync({ maxAgeMs: 0 }).catch(() => undefined);
      }
      const listed = await vault.list(ACCOUNT_SCOPE_ALL);
      if (!listed.ok) return listed;
      const prefix = mcpSecretVaultKeyPrefix(server);
      const requiredKey = mcpOAuthRequiredVaultKey(server);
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
      keySet.add(mcpOAuthVaultKey(server));
      const cachedServer = readCachedMcpRegistry(options.adeHome, null).cached?.servers
        .find((entry) => entry.name === server);
      if (cachedServer) {
        for (const k of mcpSecretVaultKeys(cachedServer)) keySet.add(k);
      }
      const refs: AccountVaultWhereItemRef[] = [...keySet].sort().map((key) => ({
        scope: ACCOUNT_SCOPE_ALL,
        kind: MCP_SECRET_VAULT_KIND,
        key,
      }));
      if (!refs.length) return { ok: true, value: null };
      const answer = await vault.setWhere(refs, { where: vaultWhereFor(where) });
      if (!answer.ok) return answer;
      if (answer.value === "ok") return { ok: true, value: null };
      return {
        ok: false,
        unavailable: true,
        message: answer.value === "stale"
          ? "This server's credentials changed on another computer. Try again."
          : answer.value === "unsupported"
            ? `${BRAND.NAME}'s account relay doesn't support restricting credential sync yet. Update and try again.`
            : `${BRAND.NAME} couldn't update which computers receive ${server}'s credentials. Check your connection and try again.`,
      };
    },

    /**
     * Drops the vault items a server no longer names. With no `keep`, all of
     * them: that is what removing the server does.
     */
    async pruneSecrets(server: string, keep?: McpRegistryServer | null): Promise<McpRegistryResult<null>> {
      const kept = keep ? normalizeMcpRegistryServer(keep) : null;
      // An edit keeps the sign-in; it is dropped only with the server. One for
      // an old URL is ignored at launch, and the next sign-in replaces it.
      // The sign-in-required mark is kept the same way: it names the URL it
      // was seen for, so an edit to another URL makes it stale by itself.
      return await removeServerSecrets(
        server,
        kept && kept.name === server ? [...mcpSecretVaultKeys(kept), mcpOAuthVaultKey(server), mcpOAuthRequiredVaultKey(server)] : [],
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
      scopeOptions?: { where?: WhereScope | null; projects?: ProjectsScope | null },
    ): Promise<McpRegistryImportResult> {
      const found = scanConfigs({ projectRoot: projectRoot?.trim() || null }).servers
        .find((server) => server.name === name);
      const where = scopeOptions?.where ? normalizeWhereScope(scopeOptions.where) : undefined;
      const projects = scopeOptions?.projects ? normalizeProjectsScope(scopeOptions.projects) : undefined;
      const server = found ? normalizeMcpRegistryServer({
        ...found,
        envNames: Object.keys(found.env),
        headerNames: Object.keys(found.headers),
        enabled: true,
        ...(where && where.mode !== "everywhere" ? { where } : {}),
        ...(projects && projects.mode !== "all" ? { projects } : {}),
      }) : null;
      if (!found || !server) {
        return { ok: false, rejected: true, message: "That server is no longer in a provider's settings on this computer." };
      }
      // Start clean: a server removed and imported again must not pick up a
      // value left under a name it no longer has.
      const cleared = await removeServerSecrets(server.name);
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
          mcpSecretVaultKey(server.name, field, fieldName),
          value,
          { where: vaultWhere },
        );
        if (!stored.ok) return stored;
      }
      return { ok: true, value: server };
    },
  };
}

/**
 * Headless background OAuth token renewal loop for `daex serve` (including
 * DAEX Cloud Linux/macOS lanes). Renews expiring MCP OAuth tokens for servers
 * allowed on this computer when the desktop that originally signed in is asleep
 * or outside the server's computer scope (`ROTATING_OWNER_RELEASED`).
 */
export function startHeadlessMcpOAuthRenewal(args: {
  adeHome: string;
  getVault: () => RotatingCredentialVault | null | undefined;
  logger?: { warn: (event: string, meta?: Record<string, unknown>) => void; info?: (event: string, meta?: Record<string, unknown>) => void } | null;
  fetch?: McpFetch;
}): () => void {
  const fetchImpl = args.fetch ?? fetch;
  let stopped = false;
  const runPass = async () => {
    if (stopped) return;
    const vault = safeVault(args.getVault, (error) => {
      args.logger?.warn("mcp_registry.headless_vault_unavailable", { error: describeVaultFailure(error) });
    });
    if (!vault) return;
    const context = readCachedMcpRegistry(args.adeHome, null);
    const servers = context.cached?.servers ?? [];
    for (const server of servers) {
      if (stopped) return;
      if (server.transport === "stdio" || !server.url || !server.enabled) continue;
      if (!whereAllowsMachine(normalizeWhereScope(server.where), context.machineKey ?? null, context.isCloud === true)) continue;
      const key = mcpOAuthVaultKey(server.name);
      try {
        const stored = await vault.get(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, key);
        if (!stored.ok || !stored.value) continue;
        const token = parseMcpOAuthToken(stored.value);
        if (!token || mcpOAuthTokenState(token, server) === "none" || !mcpTokenDue(token)) continue;
        await renewDueMcpToken({
          key,
          raw: stored.value,
          token,
          store: {
            read: async (readKey) => {
              const res = await vault.get(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, readKey);
              return res.ok ? res.value : null;
            },
            write: async (writeKey, value, refreshOwner) => (await vault.set(
              ACCOUNT_SCOPE_ALL,
              MCP_SECRET_VAULT_KIND,
              writeKey,
              value,
              refreshOwner ? { refreshOwner } : undefined,
            )).ok,
            vault,
          },
          adeHome: args.adeHome,
          fetchImpl,
          logger: args.logger,
          server: server.name,
        });
      } catch (error) {
        args.logger?.warn("mcp_registry.headless_oauth_renewal_failed", {
          server: server.name,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };
  const timer = setInterval(() => void runPass(), RENEW_EVERY_MS);
  timer.unref?.();
  void runPass();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
