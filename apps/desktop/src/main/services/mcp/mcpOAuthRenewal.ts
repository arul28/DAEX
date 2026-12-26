/**
 * MCP OAuth token renewal and runtime auth lookup shared by the desktop app
 * (`mcpRegistryService.startRenewal`) and the long-lived headless brain
 * (`daex serve`, including DAEX Cloud Linux/macOS computers).
 */

import path from "node:path";

import { ACCOUNT_SCOPE_ALL } from "../../../shared/accountSettingsScope";
import {
  MCP_SECRET_VAULT_KIND,
  mcpOAuthRequiredVaultKey,
  mcpOAuthTokenState,
  mcpOAuthVaultKey,
  mcpRegistryState,
  mcpServerAllowedOnMachine,
  parseMcpOAuthToken,
  sameMcpServerUrl,
  type McpOAuthToken,
  type McpRegistryServer,
} from "../../../shared/mcpRegistry";
import {
  CredentialRenewalLockTimeoutError,
  credentialRenewalLockFileName,
  withCredentialRenewalLock,
} from "../account/credentialRenewalLock";
import {
  decideRotatingRenewal,
  type RotatingCredentialVault,
} from "../account/rotatingCredentialOwner";
import { safeVault } from "../account/accountVaultRead";
import { describeVaultFailure } from "../account/vaultWrite";
import { readCachedMcpRegistry, readLocalDeviceId } from "./mcpRegistryCache";
import { readScopedMcpRegistry } from "./mcpRegistryScope";
import type { McpLaunchBinding } from "./mcpLaunchRecord";
import type { McpRegistryContext } from "../../../shared/types/mcpRegistry";
import { refreshMcpOAuthToken, type McpFetch } from "./mcpOAuth";

/**
 * Renew a sign-in this close to running out, or after it has, when the server
 * gave a refresh token. Many servers issue one-hour tokens, so this is what
 * keeps agents signed in.
 */
export const REFRESH_WITHIN_MS = 15 * 60 * 1000;
/** How often this computer looks for sign-ins to renew while DAEX runs. */
export const RENEW_EVERY_MS = 5 * 60 * 1000;
/** The refresh call times out at 10 s; a lock older than this is a crashed holder's. */
const RENEW_LOCK_STALE_MS = 60 * 1000;
const RENEW_LOCK_TIMEOUT_MS = 20 * 1000;
const SHUTDOWN_RENEW_DRAIN_MS = 8 * 1000;
const renewingMcpOAuthTokens = new Map<string, Promise<McpOAuthToken | null>>();

export type McpTokenStore = {
  read: (key: string) => Promise<string | null>;
  write: (key: string, value: string, refreshOwner: string | null) => Promise<boolean>;
  vault: RotatingCredentialVault | null;
};

export type McpRenewalLogger = {
  warn: (event: string, meta?: Record<string, unknown>) => void;
  info?: (event: string, meta?: Record<string, unknown>) => void;
};

export function mcpTokenDue(token: McpOAuthToken): boolean {
  return Boolean(token.refreshToken && token.expiresAt && Date.parse(token.expiresAt) - Date.now() < REFRESH_WITHIN_MS);
}

/**
 * Enabled remote (`http`/`sse`) registry servers that are allowed to run on
 * this computer, shared by both desktop and headless renewal loops.
 */
export function renewableServersHere(context: McpRegistryContext): Array<McpRegistryServer & { url: string }> {
  const servers = context.cached?.servers ?? [];
  const scope = { machineKey: context.machineKey ?? null, isCloud: context.isCloud === true };
  const out: Array<McpRegistryServer & { url: string }> = [];
  for (const server of servers) {
    if (server.transport === "stdio" || !server.url || !server.enabled) continue;
    if (!mcpServerAllowedOnMachine(server, scope)) continue;
    out.push({ ...server, url: server.url });
  }
  return out;
}

/**
 * Renew one due sign-in, if this machine is the one that renews it.
 *
 * One owner renews, everyone else reads (see `rotatingCredentialOwner.ts`). A
 * machine that is not the owner returns whatever the vault holds now, which is
 * the owner's latest token once it has published. On the owner, the desktop
 * app and the brain take a file lock, and whoever gets it second finds the
 * token already renewed and uses it.
 */
export async function renewDueMcpToken(args: {
  key: string;
  raw: string;
  token: McpOAuthToken;
  store: McpTokenStore;
  adeHome: string;
  fetchImpl: McpFetch;
  logger?: McpRenewalLogger | null;
  server: string;
}): Promise<McpOAuthToken | null> {
  const { key, token, store } = args;
  if (!mcpTokenDue(token)) return token;
  const existing = renewingMcpOAuthTokens.get(key);
  if (existing) return await existing;
  const deviceId = readLocalDeviceId(args.adeHome);
  // Distinguish a confirmed missing/withheld vault row (`confirmedMissing: true`)
  // from a transient vault read failure so a scope narrowing that withholds a
  // credential from this computer never falls back to returning the stale token,
  // while transient errors still keep the current token.
  const readLatest = async (): Promise<{
    raw: string | null;
    token: McpOAuthToken | null;
    confirmedMissing: boolean;
  }> => {
    if (store.vault) {
      const res = await store.vault.get(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, key);
      if (!res.ok) return { raw: null, token: null, confirmedMissing: false };
      if (res.value === null) return { raw: null, token: null, confirmedMissing: true };
      return { raw: res.value, token: parseMcpOAuthToken(res.value), confirmedMissing: false };
    }
    const raw = await store.read(key);
    return { raw, token: parseMcpOAuthToken(raw), confirmedMissing: raw === null };
  };
  const resolveAfterRead = (
    latest: { raw: string | null; token: McpOAuthToken | null; confirmedMissing: boolean },
  ): McpOAuthToken | null => {
    if (latest.confirmedMissing) return null;
    return latest.token ?? token;
  };
  const pending = (async (): Promise<McpOAuthToken | null> => {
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
      // Another machine renews this one. Its latest token, or null if withheld/removed.
      return resolveAfterRead(await readLatest());
    }
    const renewUnderLock = async (): Promise<McpOAuthToken | null> => {
      const latest = await readLatest();
      if (latest.confirmedMissing) return null;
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
      return resolveAfterRead(await readLatest());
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
  /** A provider copy or an ambiguous endpoint is never a login choice. */
  unmatched?: boolean;
};

export type McpRegistryAuthLookupContext = {
  /** Runtime challenges must stay bound to the account that launched the server. */
  expected?: McpLaunchBinding;
  serverName?: string | null;
  projectRoot?: string | null;
  isPersonalChat?: boolean;
  scoutBotId?: string | null;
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
      const expected = lookupContext?.expected;
      const lookup = (): { server: McpRegistryServer } | { refused: McpRegistryAuthLookup } => {
        const { cached, launchScope, off, accountUserId } = readScopedMcpRegistry({
          adeHome: args.adeHome, projectRoot, scoutBotId: lookupContext?.scoutBotId, isPersonalChat: lookupContext?.isPersonalChat,
        });
        if (!cached || !off) return { refused: { registryConfigured: false } };
        const allMatches = cached.servers.filter((candidate) => sameMcpServerUrl(candidate.url, url));
        if (!allMatches.length) return { refused: { registryConfigured: false } };
        const requestedName = lookupContext?.serverName?.trim() || null;
        // Even a match on both name and URL can be a different registration.
        const server = requestedName
          ? allMatches.find((candidate) => candidate.name === requestedName)
          : allMatches.length === 1 ? allMatches[0] : undefined;
        if (!server || (expected && (!requestedName || expected.accountUserId !== accountUserId || expected.connectionId !== server.connectionId))) {
          return { refused: { registryConfigured: true, unmatched: true } };
        }
        // A provider's own personal-chat server has no DAEX launch binding.
        // Only a bound registration or a scoped Scout can use a saved sign-in,
        // and the connection must still allow that context.
        const unboundPersonal = lookupContext?.isPersonalChat && !lookupContext.scoutBotId && !expected;
        if (unboundPersonal || mcpRegistryState(server, off, launchScope) !== "on") {
          return { refused: { registryConfigured: true, serverName: server.name, off: true } };
        }
        return { server };
      };
      const initial = lookup();
      if ("refused" in initial) return initial.refused;
      const { server } = initial;
      const key = mcpOAuthVaultKey(server);
      const raw = await args.readSecret(key);
      const token = parseMcpOAuthToken(raw);
      const markRequired = async () => {
        const requiredKey = mcpOAuthRequiredVaultKey(server);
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
      if (!current || mcpOAuthTokenState(current, server) !== "valid") {
        if (current) await markRequired();
        return { registryConfigured: true, serverName: server.name };
      }
      const expiresIn = current.expiresAt
        ? Math.max(0, Math.ceil((Date.parse(current.expiresAt) - Date.now()) / 1000))
        : 3600;
      // A refresh may have crossed an account switch or project access edit.
      if (expected) {
        const latest = lookup();
        if ("refused" in latest) return latest.refused;
      }
      return { accessToken: current.accessToken, expiresIn, registryConfigured: true };
    } catch (error) {
      args.logger?.warn("mcp_registry.oauth_chat_lookup_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return { registryConfigured: false };
    }
  };
}

let activeHeadlessRenew: (() => Promise<void>) | null = null;

/** Kick the brain's background MCP OAuth renewal loop now (e.g. right after waking from sleep). */
export function triggerHeadlessMcpOAuthRenewal(): Promise<void> {
  return activeHeadlessRenew ? activeHeadlessRenew() : Promise.resolve();
}

/**
 * Headless background OAuth token renewal loop for the long-lived brain
 * (`daex serve`, including DAEX Cloud Linux/macOS computers). Started once per
 * brain process — never inside one-shot CLI fallback commands or per-project
 * runtimes — so rotating refresh tokens are never cut off mid-exchange.
 */
export function startHeadlessMcpOAuthRenewal(args: {
  adeHome: string;
  getVault: () => RotatingCredentialVault | null | undefined;
  logger?: McpRenewalLogger | null;
  fetch?: McpFetch;
}): (maxWaitMs?: number) => Promise<void> {
  const fetchImpl = args.fetch ?? fetch;
  let stopped = false;
  let inFlightPass: Promise<void> | null = null;
  const runPass = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (inFlightPass) return inFlightPass;
    const pass = (async () => {
      const vault = safeVault(args.getVault, (error) => {
        args.logger?.warn("mcp_registry.headless_vault_unavailable", { error: describeVaultFailure(error) });
      });
      if (!vault) return;
      const context = readCachedMcpRegistry(args.adeHome, null);
      for (const server of renewableServersHere(context)) {
        if (stopped) return;
        const key = mcpOAuthVaultKey(server);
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
    })().finally(() => {
      if (inFlightPass === pass) inFlightPass = null;
    });
    inFlightPass = pass;
    return pass;
  };
  activeHeadlessRenew = runPass;
  const timer = setInterval(() => void runPass(), RENEW_EVERY_MS);
  timer.unref?.();
  void runPass();
  return async (maxWaitMs = SHUTDOWN_RENEW_DRAIN_MS): Promise<void> => {
    stopped = true;
    if (activeHeadlessRenew === runPass) activeHeadlessRenew = null;
    clearInterval(timer);
    if (!inFlightPass) return;
    let drainTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        inFlightPass.catch(() => undefined),
        new Promise<void>((resolve) => {
          drainTimer = setTimeout(resolve, maxWaitMs);
          drainTimer.unref?.();
        }),
      ]);
    } finally {
      if (drainTimer) clearTimeout(drainTimer);
    }
  };
}
