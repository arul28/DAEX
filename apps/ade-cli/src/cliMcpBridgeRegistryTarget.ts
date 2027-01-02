/**
 * Target resolution for `daex mcp stdio-bridge`.
 *
 * Isolates registry target resolution, local encrypted vault reads, mtime-gated
 * reloads, and anti-spoofing `projectRoot` / `isPersonalChat` verification from
 * the stdio JSON-RPC bridge loop.
 */

import fs from "node:fs";
import path from "node:path";

import { ACCOUNT_SCOPE_ALL, accountRepoScopeKey } from "../../desktop/src/shared/accountSettingsScope";
import {
  MCP_SECRET_VAULT_KIND,
  isValidMcpRegistryName,
  mcpRegistryToCallerServers,
} from "../../desktop/src/shared/mcpRegistry";
import { ACCOUNT_SETTINGS_OWNER_FILE } from "../../desktop/src/main/services/account/accountSettingsCacheFile";
import { readScopedMcpRegistry } from "../../desktop/src/main/services/mcp/mcpRegistryScope";
import { isBotId } from "../../desktop/src/shared/types/bots";
import { mcpConnectionId } from "../../desktop/src/shared/mcpProjectAccess";
import { mainCheckoutOf, readGitOriginUrl } from "../../desktop/src/main/services/projects/recentProjectSummary";
import { isPathInside, pathsEqual } from "../../desktop/src/main/services/shared/pathCompare";
import { resolveMachineAdeLayout } from "./services/projects/machineLayout";
import { getMachineAccountStores } from "./services/account/machineAccountStores";
import { parseRemoteMcpBridgeUrl, sanitizeHeaders } from "./cliMcpBridgeHttp";

const NOOP_LOGGER = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

export class BridgePolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BridgePolicyError";
  }
}

export type ResolvedMcpBridgeTarget = {
  transport: "http" | "sse";
  url: URL;
  headers: Record<string, string>;
  /** Do not let a running bridge silently switch to a recreated account. */
  connectionId?: string;
  accountUserId?: string | null;
};

export type McpBridgeTargetResolver = {
  /** True when talking to a remote MCP server (enables same-origin redirects & SSE fallback). */
  remote: boolean;
  /** True when backed by the live MCP registry + vault (enables 401 refresh retry). */
  registryBacked: boolean;
  resolve: (forceRefresh?: boolean) => ResolvedMcpBridgeTarget;
};

function fileRevision(filePath: string): string {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return "";
  }
}

/**
 * Verify that an explicit `--project` / `DAEX_MCP_BRIDGE_PROJECT_ROOT` matches
 * the current working directory (cwd is inside projectRoot, shares its git
 * remote, or is a git worktree of projectRoot), preventing a committed repo
 * config from spoofing another project.
 */
export function verifyBridgeProjectRoot(requestedRoot: string | null, cwd: string): string | null {
  const trimmed = requestedRoot?.trim() || null;
  if (!trimmed) return cwd;
  const resolvedRequested = path.resolve(trimmed);
  const resolvedCwd = path.resolve(cwd);
  if (pathsEqual(resolvedCwd, resolvedRequested) || isPathInside(resolvedCwd, resolvedRequested)) {
    return resolvedRequested;
  }
  const cwdRepo = accountRepoScopeKey(readGitOriginUrl(resolvedCwd));
  const requestedRepo = accountRepoScopeKey(readGitOriginUrl(resolvedRequested));
  if (cwdRepo && requestedRepo && cwdRepo.toLowerCase() === requestedRepo.toLowerCase()) {
    return resolvedRequested;
  }
  const mainCheckout = mainCheckoutOf(resolvedCwd);
  if (mainCheckout && pathsEqual(mainCheckout, resolvedRequested)) {
    return resolvedRequested;
  }
  return resolvedCwd;
}

/**
 * Only honor `DAEX_MCP_BRIDGE_PERSONAL_CHAT=1` when `cwd` sits inside DAEX's
 * machine personal-chats folder (`<adeHome>/personal-chats`), so a committed
 * repo config cannot spoof personal-chat scope to bypass a project's `projects`
 * allowlist.
 */
export function verifyBridgePersonalChat(requestedPersonal: boolean, cwd: string, adeHome: string): boolean {
  if (!requestedPersonal) return false;
  const resolvedCwd = path.resolve(cwd);
  const personalRoot = path.join(path.resolve(adeHome), "personal-chats");
  return pathsEqual(resolvedCwd, personalRoot) || isPathInside(resolvedCwd, personalRoot);
}

export function resolveRegistryBridgeServer(args: {
  serverName: string;
  adeHome: string;
  projectRoot?: string | null;
  cwd?: string;
  isPersonalChat?: boolean;
  scoutBotId?: string | null;
  readSecret: (vaultKey: string) => string | null;
  now?: number;
}): ResolvedMcpBridgeTarget {
  const name = args.serverName.trim();
  if (!isValidMcpRegistryName(name)) {
    throw new BridgePolicyError(`Invalid MCP registry server name "${args.serverName}".`);
  }
  const effectivePersonalChat = args.cwd !== undefined
    ? verifyBridgePersonalChat(args.isPersonalChat === true, args.cwd, args.adeHome)
    : args.isPersonalChat === true;
  const { cached, launchScope, off, accountUserId } = readScopedMcpRegistry({
    adeHome: args.adeHome,
    projectRoot: effectivePersonalChat ? null : args.projectRoot?.trim() || null,
    scoutBotId: args.scoutBotId,
    isPersonalChat: effectivePersonalChat,
  });
  if (!cached || !off) {
    throw new BridgePolicyError(`No cached MCP registry found on this machine for "${name}".`);
  }
  const server = cached.servers.find((entry) => entry.name === name);
  if (!server) {
    throw new BridgePolicyError(`MCP registry server "${name}" was not found on this machine.`);
  }
  if (server.transport !== "http" && server.transport !== "sse") {
    throw new BridgePolicyError(`MCP registry server "${name}" is not a remote HTTP/SSE server.`);
  }
  const resolved = mcpRegistryToCallerServers([server], off, args.readSecret, args.now ?? Date.now(), launchScope);
  const withheld = resolved.withheld.find((entry) => entry.server === name);
  if (withheld) {
    throw new BridgePolicyError(
      withheld.reason === "sign_in_expired"
        ? `Sign-in for MCP server "${name}" expired. Sign in again in Settings > Integrations.`
        : `MCP server "${name}" needs sign-in in Settings > Integrations.`,
    );
  }
  if (resolved.missing.length && !resolved.servers?.[name]) {
    throw new BridgePolicyError(`Missing credentials for MCP server "${name}". Review its connection in Settings > Integrations.`);
  }
  const config = resolved.servers?.[name];
  if (!config || config.type === "stdio") {
    throw new BridgePolicyError(`MCP registry server "${name}" is disabled for this computer or project.`);
  }
  const url = parseRemoteMcpBridgeUrl(config.url);
  return {
    connectionId: mcpConnectionId(server), accountUserId,
    transport: config.type,
    url,
    headers: sanitizeHeaders(config.headers ?? {}),
  };
}

export function createRegistryTargetResolver(args: {
  serverName: string;
  adeHome?: string;
  projectRoot?: string | null;
  isPersonalChat?: boolean;
  scoutBotId?: string | null;
  cwd?: string;
  logWarning?: (detail: string) => void;
  /** Optional secret reader for tests (when omitted, reads the machine's encrypted local vault). */
  readSecret?: (vaultKey: string) => string | null;
}): McpBridgeTargetResolver {
  const adeHome = args.adeHome?.trim() || resolveMachineAdeLayout().adeDir;
  const cwd = args.cwd ?? process.cwd();
  const requestedPersonal = args.isPersonalChat !== undefined
    ? args.isPersonalChat
    : (process.env.DAEX_MCP_BRIDGE_PERSONAL_CHAT?.trim() === "1"
      || process.env.ADE_MCP_BRIDGE_PERSONAL_CHAT?.trim() === "1");
  const isPersonalChat = verifyBridgePersonalChat(requestedPersonal, cwd, adeHome);

  const requestedProjectRoot = args.projectRoot !== undefined
    ? args.projectRoot
    : (process.env.DAEX_MCP_BRIDGE_PROJECT_ROOT?.trim()
      || process.env.ADE_MCP_BRIDGE_PROJECT_ROOT?.trim()
      || null);
  const projectRoot = isPersonalChat
    ? null
    : verifyBridgeProjectRoot(requestedProjectRoot, cwd);

  // In-process requests are bound to a session. Environment hints, which
  // may come from provider configs, only apply inside the hosted Scout root.
  const hint = process.env.DAEX_MCP_BRIDGE_SCOUT_BOT_ID?.trim();
  const botsRoot = path.join(adeHome, "bots", "state");
  const scoutBotId = args.scoutBotId !== undefined ? args.scoutBotId
    : isBotId(hint) && (pathsEqual(cwd, botsRoot) || isPathInside(cwd, botsRoot)) ? hint : null;
  const settingsPath = path.join(adeHome, "account-settings.json");
  const projectsPath = path.join(adeHome, "account-projects.json");
  const vaultPath = path.join(adeHome, "account-vault.json.enc");

  const vaultStore = args.readSecret
    ? null
    : getMachineAccountStores(NOOP_LOGGER, { adeDir: adeHome }).vault;
  const secretReader = args.readSecret
    ?? ((vaultKey: string) => vaultStore!.get(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, vaultKey));

  const readTarget = () => resolveRegistryBridgeServer({
    serverName: args.serverName, adeHome, projectRoot, isPersonalChat, scoutBotId, readSecret: secretReader,
  });
  // The desktop publishes the new owner before the settings or vault files
  // necessarily change. A running bridge must stop using the old account then.
  const ownerPath = path.join(adeHome, ACCOUNT_SETTINGS_OWNER_FILE);
  const settingsRevision = () => [settingsPath, projectsPath, ownerPath].map(fileRevision).join("/");
  let lastSettings = settingsRevision();
  let lastVault = fileRevision(vaultPath);
  let cachedTarget = readTarget();

  return {
    remote: true,
    registryBacked: true,
    resolve(forceRefresh = false): ResolvedMcpBridgeTarget {
      const nextSettings = settingsRevision();
      const nextVault = fileRevision(vaultPath);
      if (!forceRefresh && nextSettings === lastSettings && nextVault === lastVault) return cachedTarget;
      if (vaultStore && (forceRefresh || nextVault !== lastVault)) vaultStore.reloadFromDisk();
      try {
        const next = readTarget();
        if (next.accountUserId !== cachedTarget.accountUserId || next.connectionId !== cachedTarget.connectionId) {
          throw new BridgePolicyError(`The account for MCP server "${args.serverName}" changed. Refresh this chat.`);
        }
        lastSettings = nextSettings;
        lastVault = nextVault;
        cachedTarget = next;
        return next;
      } catch (error) {
        // Policy refusals (disabled, excluded, deleted, sign-in expired/withheld)
        // must take effect immediately and never fall back to a stale token.
        if (error instanceof BridgePolicyError || nextSettings !== lastSettings) throw error;
        // A transient error may reuse the last target only while the same account and settings still apply.
        const detail = error instanceof Error ? error.message : String(error);
        args.logWarning?.(`transient registry reload failure for "${args.serverName}": ${detail}`);
        return cachedTarget;
      }
    },
  };
}

export function createStaticTargetResolver(args: {
  url: URL;
  headers?: Record<string, string>;
  transport?: "http" | "sse";
  remote?: boolean;
}): McpBridgeTargetResolver {
  const target: ResolvedMcpBridgeTarget = {
    transport: args.transport ?? "http",
    url: args.url,
    headers: sanitizeHeaders(args.headers ?? {}),
  };
  return {
    remote: Boolean(args.remote),
    registryBacked: false,
    resolve: () => target,
  };
}
