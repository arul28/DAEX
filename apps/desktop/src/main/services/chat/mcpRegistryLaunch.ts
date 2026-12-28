/**
 * The MCP registry as one chat launch sees it on this machine.
 *
 * Read off the account settings cache at launch, so a server added in Settings
 * reaches the next chat with no restart and no network round trip, and a chat
 * launched offline still gets the servers this machine already knows about.
 */

import path from "node:path";

import { DAEX_APPS_MCP_SERVER_NAME, registryMcpSupport, type CallerMcpServers } from "../../../shared/callerMcpServers";
import { BRAND } from "../../../shared/brand";
import {
  isValidMcpRegistryName,
  mcpOAuthTokenRenewable,
  mcpOAuthTokenState,
  mcpOAuthVaultKey,
  mcpOwnAuthHeaderHeld,
  mcpRegistryState,
  mcpRegistryToCallerServers,
  parseMcpOAuthToken,
  type McpRegistryWithheld,
  type McpRegistryServer,
  sameMcpServerTarget,
  type McpServerTarget,
} from "../../../shared/mcpRegistry";
import { isRecord } from "../../../shared/guards";
import { mcpServerDefinitionFromConfig, type McpServerDefinition } from "../../../shared/mcpServerImport";
import type { BotId } from "../../../shared/types/bots";
import type { AgentChatProvider } from "../../../shared/types/chat";
import { readScopedMcpRegistry } from "../mcp/mcpRegistryScope";
import type { McpLaunchBinding } from "../mcp/mcpLaunchRecord";
import { hasActiveComposioApps } from "../composio/composioAppsCache";
import { isPathInside, pathsEqual } from "../shared/pathCompare";
import { shouldUseWindowsCmdWrapper } from "../shared/processExecution";

/** Re-exported canonical name of the secret-free stdio MCP bridge for Composio-connected apps. */
export { DAEX_APPS_MCP_SERVER_NAME };

/** Non-secret runtime context env keys safe to pass into DAEX's own stdio bridge. */
export const NON_SECRET_MCP_BRIDGE_ENV_KEYS: ReadonlySet<string> = new Set([
  "ADE_HOME",
  "DAEX_HOME",
  "ADE_CLOUD_INSTANCE_ID",
  "DAEX_MCP_BRIDGE_PROJECT_ROOT",
  "ADE_MCP_BRIDGE_PROJECT_ROOT",
  "DAEX_MCP_BRIDGE_PERSONAL_CHAT",
  "DAEX_MCP_BRIDGE_SCOUT_BOT_ID",
  "ADE_MCP_BRIDGE_PERSONAL_CHAT",
  "ELECTRON_RUN_AS_NODE",
]);

export function resolveDaexCliCommand(cliCommand?: string | null): string {
  // Canonical ADE_CLI_PATH: envAliasesInit folds DAEX_CLI_PATH into ADE_CLI_PATH at startup.
  return cliCommand?.trim() || process.env.ADE_CLI_PATH?.trim() || process.env.DAEX_CLI_PATH?.trim() || "daex";
}

const JS_ENTRY_RE = /\.(?:c|m)?js$/i;

/**
 * Cross-platform safe spawn wrapper for the DAEX CLI:
 * - `.js` / `.mjs` / `.cjs` scripts run under `process.execPath` (`node`), adding
 *   `ELECTRON_RUN_AS_NODE=1` when invoked from packaged Electron so `ADE.exe`
 *   never launches a second GUI window.
 * - On Windows, when `shouldUseWindowsCmdWrapper(cli)` is true (`.cmd`, `.bat`,
 *   or extensionless), prefer `ADE_CLI_ENTRY_PATH` under `process.execPath` so
 *   provider clients never need `cmd.exe` (which cannot receive Node's
 *   `windowsVerbatimArguments` from external clients). Only if no JS entry is
 *   available, fall back to `ComSpec /d /c <cli>` (omitting `/s` so paths with
 *   spaces keep their quotes under cmd's two-quote rule).
 */
export function resolveDaexCliSpawn(
  cliCommand?: string | null,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { command: string; prefixArgs: string[]; extraEnv?: Record<string, string> } {
  const cli = resolveDaexCliCommand(cliCommand);
  const electronEnv = process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : undefined;
  if (JS_ENTRY_RE.test(cli)) {
    return { command: process.execPath, prefixArgs: [cli], ...(electronEnv ? { extraEnv: electronEnv } : {}) };
  }
  if (shouldUseWindowsCmdWrapper(cli, platform)) {
    const cliEntry = env.ADE_CLI_ENTRY_PATH?.trim() || "";
    const envCliPath = env.ADE_CLI_PATH?.trim() || env.DAEX_CLI_PATH?.trim() || "";
    // Only substitute `ADE_CLI_ENTRY_PATH` when it belongs to the selected CLI
    // installation (never hijack an explicitly-selected wrapper from another install).
    const cliMatchesEntryInstall =
      !cliCommand?.trim()
      || (Boolean(envCliPath) && pathsEqual(cli, envCliPath))
      || (Boolean(cliEntry) && (
        isPathInside(path.resolve(cliEntry), path.dirname(path.resolve(cli)))
        || isPathInside(path.resolve(cli), path.dirname(path.resolve(cliEntry)))
      ));
    if (cliEntry && JS_ENTRY_RE.test(cliEntry) && cliMatchesEntryInstall) {
      return {
        command: process.execPath,
        prefixArgs: [cliEntry],
        ...(electronEnv ? { extraEnv: electronEnv } : {}),
      };
    }
    return { command: env.ComSpec?.trim() || "cmd.exe", prefixArgs: ["/d", "/c", cli] };
  }
  return { command: cli, prefixArgs: [] };
}

/**
 * Non-secret env context carried into `daex mcp stdio-bridge registry <name>`
 * so providers that drop parent env (notably Codex) still resolve the active
 * `ADE_HOME`, DAEX Cloud identity, launch `projectRoot`, and personal-chat flag.
 */
export function buildRegistryBridgeContextEnv(args?: {
  adeHome?: string | null;
  projectRoot?: string | null;
  isPersonalChat?: boolean;
  scoutBotId?: BotId | null;
}): Record<string, string> {
  const env: Record<string, string> = {};
  const adeHome = args?.adeHome?.trim() || process.env.ADE_HOME?.trim() || process.env.DAEX_HOME?.trim() || "";
  if (adeHome) env.ADE_HOME = adeHome;
  const cloudInstance = process.env.ADE_CLOUD_INSTANCE_ID?.trim() || "";
  if (cloudInstance) env.ADE_CLOUD_INSTANCE_ID = cloudInstance;
  const projectRoot = args?.projectRoot?.trim() || "";
  if (projectRoot) env.DAEX_MCP_BRIDGE_PROJECT_ROOT = projectRoot;
  if (args?.isPersonalChat) env.DAEX_MCP_BRIDGE_PERSONAL_CHAT = "1";
  else if (args?.scoutBotId) env.DAEX_MCP_BRIDGE_SCOUT_BOT_ID = args.scoutBotId;
  return env;
}

export type RegistryBridgeLaunchOptions = {
  cliCommand?: string | null;
  adeHome?: string | null;
  projectRoot?: string | null;
  isPersonalChat?: boolean;
  scoutBotId?: BotId | null;
  /** Optional extra non-secret env merged alongside the bridge context env. */
  env?: Record<string, string>;
};

export type RegistryBridgeLaunchSpec = {
  command: string;
  args: string[];
  env: Record<string, string>;
};

/**
 * Canonical launch spec for DAEX's secret-free registry stdio bridge
 * (`daex mcp stdio-bridge registry <serverName>`). Every provider adapter
 * (ACP, lane config files, Codex, Pi, Muse) builds its entry from this helper
 * so Windows wrapping, `ELECTRON_RUN_AS_NODE`, and context env never drift.
 */
export function registryBridgeLaunch(
  serverName: string,
  options?: RegistryBridgeLaunchOptions,
): RegistryBridgeLaunchSpec {
  const spawn = resolveDaexCliSpawn(options?.cliCommand);
  const env: Record<string, string> = {
    ...buildRegistryBridgeContextEnv({
      adeHome: options?.adeHome,
      projectRoot: options?.projectRoot,
      isPersonalChat: options?.isPersonalChat,
      scoutBotId: options?.scoutBotId,
    }),
    ...(options?.env ?? {}),
    ...(spawn.extraEnv ?? {}),
  };
  return {
    command: spawn.command,
    args: [...spawn.prefixArgs, "mcp", "stdio-bridge", "registry", serverName],
    env,
  };
}

/**
 * Secret-free stdio MCP bridge for one remote (`http` or `sse`) server from
 * DAEX's MCP registry (`daex mcp stdio-bridge registry <serverName>`).
 */
export function mcpRegistryBridgeServer(args: {
  serverName: string;
  cliCommand?: string | null;
  adeHome?: string | null;
  projectRoot?: string | null;
  isPersonalChat?: boolean;
  allowedTools?: readonly string[];
  disallowedTools?: readonly string[];
}): Extract<CallerMcpServers[string], { type: "stdio" }> {
  const launch = registryBridgeLaunch(args.serverName, {
    cliCommand: args.cliCommand,
    adeHome: args.adeHome,
    projectRoot: args.projectRoot,
    isPersonalChat: args.isPersonalChat,
  });
  return {
    type: "stdio",
    command: launch.command,
    args: launch.args,
    ...(Object.keys(launch.env).length > 0 ? { env: launch.env } : {}),
    ...(args.allowedTools?.length ? { allowedTools: [...args.allowedTools] } : {}),
    ...(args.disallowedTools?.length ? { disallowedTools: [...args.disallowedTools] } : {}),
  };
}

/**
 * Strips the exact known launcher prefixes `resolveDaexCliSpawn` can emit
 * (`[]`, `[<cli.js|mjs|cjs>]`, or Windows `["/d", ["/s",] "/c", <cli>]`) and
 * returns the remaining DAEX subcommand args, or `null` if an unrecognized
 * prefix (such as user flags like `--token <secret>`) precedes the subcommand.
 */
function stripDaexLauncherPrefix(args: readonly string[] | null | undefined): readonly string[] | null {
  if (!Array.isArray(args) || args.length < 2) return null;
  if (args[0] === "mcp" || args[0] === "apps") return args;
  const first = args[0]?.trim() ?? "";
  if (/\.(?:c|m)?js$/iu.test(first) && !first.startsWith("-") && (args[1] === "mcp" || args[1] === "apps")) {
    return args.slice(1);
  }
  const lower = (value: string | undefined) => (value ?? "").toLowerCase();
  if (lower(args[0]) === "/d" && lower(args[1]) === "/c" && args.length >= 5) {
    const cli = args[2]?.trim() ?? "";
    if (cli && !cli.startsWith("-") && (args[3] === "mcp" || args[3] === "apps")) {
      return args.slice(3);
    }
  }
  if (lower(args[0]) === "/d" && lower(args[1]) === "/s" && lower(args[2]) === "/c" && args.length >= 6) {
    const cli = args[3]?.trim() ?? "";
    if (cli && !cli.startsWith("-") && (args[4] === "mcp" || args[4] === "apps")) {
      return args.slice(4);
    }
  }
  return null;
}

/** True when `args` invoke any DAEX stdio bridge (`mcp stdio-bridge ...` or `apps mcp`), direct or known launcher wrapper. */
export function isDaexStdioBridgeArgs(args: readonly string[] | null | undefined): boolean {
  const sub = stripDaexLauncherPrefix(args);
  if (!sub || sub.length < 2) return false;
  return (sub[0] === "mcp" && sub[1] === "stdio-bridge") || (sub[0] === "apps" && sub[1] === "mcp");
}

/**
 * True only when the COMPLETE invocation (executable, wrapper/script prefix,
 * and exact `mcp stdio-bridge registry <name>` tail) matches DAEX's selected
 * registry bridge launch spec, preventing an arbitrary stdio server from
 * bypassing secret scanning.
 */
export function isDaexMcpRegistryBridgeEntry(
  entry: { command?: string | null; args?: readonly string[] | null },
  cliCommand?: string | null,
): boolean {
  const cmd = entry.command?.trim() || "";
  const args = entry.args;
  if (!cmd || !Array.isArray(args) || args.length < 4) return false;
  const tail = args.slice(-4);
  if (
    tail[0] !== "mcp"
    || tail[1] !== "stdio-bridge"
    || tail[2] !== "registry"
    || typeof tail[3] !== "string"
    || !isValidMcpRegistryName(tail[3])
  ) {
    return false;
  }
  const prefix = args.slice(0, -4);
  const expectedSpawn = resolveDaexCliSpawn(cliCommand);
  const matchesInvocation = (expectedCmd: string, expectedPrefix: readonly string[]): boolean =>
    Boolean(expectedCmd)
    && pathsEqual(cmd, expectedCmd)
    && prefix.length === expectedPrefix.length
    && prefix.every((arg, index) => (
      index === expectedPrefix.length - 1
        ? pathsEqual(arg, expectedPrefix[index]!)
        : arg.toLowerCase() === expectedPrefix[index]!.toLowerCase()
    ));
  if (matchesInvocation(expectedSpawn.command, expectedSpawn.prefixArgs)) return true;
  const resolvedCli = resolveDaexCliCommand(cliCommand);
  return matchesInvocation(resolvedCli, []);
}

// Provenance is object identity, never a caller-supplied name or command.
const appsScopes = new WeakMap<CallerMcpServers[string], { projectKeys: string[]; isPersonalChat: boolean }>();
export function daexAppsScope(server: CallerMcpServers[string]) {
  return appsScopes.get(server);
}

export function daexAppsBridgeServer(
  cliCommand?: string | null,
  scope?: { projectKeys?: readonly string[]; isPersonalChat?: boolean; adeHome?: string | null },
): CallerMcpServers[string] {
  const spawn = resolveDaexCliSpawn(cliCommand);
  const env: Record<string, string> = {
    ...(spawn.extraEnv ?? {}),
  };
  const adeHome = scope?.adeHome?.trim() || process.env.ADE_HOME?.trim() || process.env.DAEX_HOME?.trim() || "";
  if (adeHome) env.ADE_HOME = adeHome;
  if (scope?.projectKeys && scope.projectKeys.length > 0) {
    const joined = scope.projectKeys.filter(Boolean).slice(0, 16).join(",");
    env.DAEX_PROJECT_REPO_KEYS = joined;
    // DAEX-WINDOW: keep ADE_ alias while older `daex`/`ade` binaries on PATH may still read ADE_*.
    env.ADE_PROJECT_REPO_KEYS = joined;
  }
  if (scope?.isPersonalChat) {
    env.DAEX_IS_PERSONAL_CHAT = "1";
    // DAEX-WINDOW: keep ADE_ alias while older `daex`/`ade` binaries on PATH may still read ADE_*.
    env.ADE_IS_PERSONAL_CHAT = "1";
  }
  const server: CallerMcpServers[string] = {
    type: "stdio",
    command: spawn.command,
    args: [...spawn.prefixArgs, "apps", "mcp"],
    ...(Object.keys(env).length > 0 ? { env } : {}),
  };
  appsScopes.set(server, {
    projectKeys: scope?.projectKeys?.filter(Boolean).slice(0, 16) ?? [],
    isPersonalChat: scope?.isPersonalChat === true,
  });
  return server;
}

export type McpRegistryLaunch = {
  /** Kept by the running chat so a reused name never redirects a late auth request. */
  bindings?: ReadonlyMap<string, McpLaunchBinding>;
  /** The registry servers this provider can be handed here, or null when there are none. */
  servers: CallerMcpServers | null;
  /** `server: FIELD` for each secret value this machine does not hold. */
  missing: string[];
  /** Servers left out because this provider has no client for their transport. */
  unsupported: string[];
  /**
   * Servers held back because they want a browser sign-in this account does
   * not have (or that ran out): never handed over bare, since some agent CLIs
   * open a browser tab on every 401.
   */
  withheld: McpRegistryWithheld[];
  /**
   * Servers passed with the person's own credential header (its value held
   * here): a refusal there is a wrong key, not a sign-in DAEX can do.
   */
  ownKeyed: string[];
  /**
   * Registry servers switched on for this chat's scope, before credential or
   * transport filtering. Null when the registry cache could not be read (a
   * transient settings blip): a chat then must not mistake an omitted server
   * for a removed one.
   */
  enabled: string[] | null;
};

const NONE: McpRegistryLaunch = { servers: null, missing: [], unsupported: [], withheld: [], ownKeyed: [], enabled: null };

/**
 * The stable identity of the OAuth sign-in `mcpRegistryToCallerServers` injects
 * as an `Authorization` header, or undefined when ADE injected none (a command
 * server, an absent or expired token, or a hand-set Authorization header that
 * wins over the browser sign-in). A token renewal keeps this identity; a new
 * sign-in changes it.
 */
function oauthInjectedSignInKey(
  server: McpRegistryServer,
  readSecret: (vaultKey: string) => string | null,
  now: number,
): string | undefined {
  if (server.transport === "stdio" || !server.url) return undefined;
  if (server.headerNames.some((name) => name.trim().toLowerCase() === "authorization")) return undefined;
  const token = parseMcpOAuthToken(readSecret(mcpOAuthVaultKey(server)));
  if (!token || mcpOAuthTokenState(token, server, now) !== "valid") return undefined;
  return token.signedInAt ?? token.clientId;
}

export function resolveMcpRegistryForLaunch(args: {
  adeHome: string;
  projectRoot: string;
  provider: AgentChatProvider;
  /** Optional resolved DAEX CLI executable path (e.g. from launch env ADE_CLI_PATH). */
  cliCommand?: string | null;
  /** One vault value by key, or null when this machine does not hold it. */
  readSecret: (vaultKey: string) => string | null;
  /** True when launching a projectless personal chat or Scout. */
  isPersonalChat?: boolean;
  /** Scout hosted in botsScope (no project checkout): resolve scope from its registry project note. */
  scoutBotId?: BotId | null;
}): McpRegistryLaunch {
  const support = registryMcpSupport(args.provider);
  // A provider with no MCP surface gets nothing, silently: the registry is
  // "every agent that can", not a reason to refuse a chat.
  if (!support) return NONE;
  const { cached, launchScope, off, accountUserId } = readScopedMcpRegistry(args);
  const includeDaexApps =
    hasActiveComposioApps(args.adeHome, launchScope) && !support.unsupportedTransports.includes("stdio");
  const bridgeScope = {
    projectKeys: launchScope.projectKeys,
    isPersonalChat: launchScope.isPersonalChat,
    adeHome: args.adeHome,
  };
  const registryReadable = Boolean(cached && off);
  if (!cached?.servers.length || !off) {
    const enabled = registryReadable ? [] : null;
    if (!includeDaexApps) return { ...NONE, enabled };
    return {
      servers: { [DAEX_APPS_MCP_SERVER_NAME]: daexAppsBridgeServer(args.cliCommand, bridgeScope) },
      missing: [],
      unsupported: [],
      withheld: [],
      ownKeyed: [],
      enabled,
    };
  }
  const { servers: all } = cached;
  const blockedTransports: readonly string[] = support.unsupportedTransports;
  const active = all.filter((server) => mcpRegistryState(server, off, launchScope) === "on");
  const enabled = active.map((server) => server.name);
  const unsupported = active.filter((server) => blockedTransports.includes(server.transport)).map((server) => server.name);
  const deliverable = active.filter((server) => !blockedTransports.includes(server.transport));
  const now = Date.now();
  const resolved = mcpRegistryToCallerServers(deliverable, off, args.readSecret, now, launchScope);
  const servers: CallerMcpServers | null = includeDaexApps
    ? { ...(resolved.servers ?? {}), [DAEX_APPS_MCP_SERVER_NAME]: daexAppsBridgeServer(args.cliCommand, bridgeScope) }
    : resolved.servers;
  const ownKeyed = deliverable.filter((server) => mcpOwnAuthHeaderHeld(server, args.readSecret)).map((server) => server.name);
  const bindings = new Map<string, McpLaunchBinding>();
  for (const server of deliverable) {
    if (resolved.servers && Object.hasOwn(resolved.servers, server.name)) {
      const signInKey = oauthInjectedSignInKey(server, args.readSecret, now);
      bindings.set(server.name, {
        accountUserId,
        connectionId: server.connectionId,
        ...(signInKey !== undefined ? { signInKey } : {}),
      });
    }
  }
  return { servers, bindings, missing: resolved.missing, unsupported, withheld: resolved.withheld, ownKeyed, enabled };
}

/**
 * Whether the provider's own copy of a server (its name and entry in the
 * CLI's config) must stay out of a launch. `configNames` are all the server
 * names of the config that copy is in.
 */
export type NativeMcpBlock = (name: string, entry: unknown, configNames: ReadonlySet<string>) => boolean;

/** Does this entry of a CLI's config bring values of its own (a key, a token, an account)? */
function bringsOwnValues(entry: unknown, own: McpServerDefinition): boolean {
  if ([...Object.values(own.env), ...Object.values(own.headers)].some((value) => value.trim())) return true;
  if (!isRecord(entry)) return false;
  // Codex names the env variables that hold them, and Claude a command that prints the headers.
  return [entry.bearer_token_env_var, entry.env_http_headers, entry.env_vars, entry.headersHelper]
    .some((value) => (typeof value === "string" ? value.trim() !== "" : isRecord(value) || Array.isArray(value) ? Object.keys(value).length > 0 : false));
}

/**
 * The registry's "off here" for the copies the provider CLIs keep themselves.
 * A server the person switched off for this project, this computer or their
 * account is left out of the launch, and the same server in `~/.claude.json`
 * or `config.toml` would bring it back.
 *
 * The same name is the same server. A copy under another name, matched by what
 * it runs or dials, counts only while that config has no server of the
 * switched-off one's own name and the copy brings no values of its own: with
 * `github-work` off, a `github-personal` with its own token is another account.
 *
 * Caller-owned names remain independent. A selected account takes precedence
 * over unkeyed provider copies. A matching server missing its credentials
 * cannot fall back to the provider's saved sign-in.
 */
export function resolveNativeMcpBlock(args: {
  adeHome: string;
  /** Null for a chat outside any project. */
  projectRoot: string | null;
  isPersonalChat?: boolean;
  scoutBotId?: BotId | null;
  readSecret?: (vaultKey: string) => string | null;
  /** The servers the chat's caller passed (`session.mcpServers`). */
  callerServers?: Readonly<Record<string, unknown>> | null;
}): NativeMcpBlock | null {
  const { cached, launchScope, off } = readScopedMcpRegistry(args);
  if (!cached || !off) return null;
  const blocked: McpRegistryServer[] = [];
  const kept = new Map<string, McpRegistryServer>();
  const callers: McpServerTarget[] = Object.entries(args.callerServers ?? {})
    .flatMap(([name, entry]) => mcpServerDefinitionFromConfig(name, entry) ?? []);
  for (const server of cached.servers) {
    const state = mcpRegistryState(server, off, launchScope);
    // No known project is no reason to remove a user's independently
    // configured server. A projectless personal chat has distinct rules.
    const projectUnknown = state === "off-project" && !launchScope.isPersonalChat
      && !launchScope.projectKeys?.length && !off.project.includes(server.name);
    if (state === "on") kept.set(server.name, server);
    else if (projectUnknown) callers.push(server);
    else blocked.push(server);
  }
  if (!blocked.length && (!kept.size || (
    !args.readSecret && !launchScope.projectAccess && ![...kept.values()].some((server) => server.connectionId)
  ))) return null;
  const blockedNames = new Set(blocked.map((server) => server.name));
  // Check readiness only for a matching provider config. Most chats have no
  // collisions and should not pay for a second read of every credential.
  const unavailable = new Map<string, boolean>();
  function missing(server: McpRegistryServer): boolean {
    if (!args.readSecret || args.isPersonalChat) return false;
    if (!unavailable.has(server.name)) {
      const result = mcpRegistryToCallerServers([server], { machine: [], project: [] }, args.readSecret);
      unavailable.set(server.name, !result.servers?.[server.name]);
    }
    return unavailable.get(server.name)!;
  }
  return (name, entry, configNames) => {
    if (args.callerServers && Object.hasOwn(args.callerServers, name)) return false;
    const exact = kept.get(name);
    if (exact) return missing(exact);
    if (blockedNames.has(name)) return true;
    const own = mcpServerDefinitionFromConfig(name, entry);
    if (!own || bringsOwnValues(entry, own) || callers.some((s) => sameMcpServerTarget(own, s))) return false;
    for (const active of kept.values()) {
      if (!sameMcpServerTarget(own, active)) continue;
      if (missing(active) || launchScope.projectAccess || active.connectionId) return true;
      return false;
    }
    return blocked.some((server) => !configNames.has(server.name) && sameMcpServerTarget(own, server));
  };
}

/**
 * What a chat is told about the registry servers it did not fully get: one
 * line per kind of gap, none when there is no gap.
 */
export function mcpRegistryLaunchNotices(registry: McpRegistryLaunch): string[] {
  return [
    ...(registry.missing.length
      ? [`Servers with missing MCP values are unavailable on this computer. Add them in Settings > Integrations > MCP servers. ${registry.missing.join(", ")}.`]
      : []),
    ...(registry.unsupported.length
      ? [`This provider cannot connect to these MCP servers, so they were left out: ${registry.unsupported.join(", ")}.`]
      : []),
    ...(registry.withheld.length
      ? [`${BRAND.NAME} held these MCP servers back from this chat until you sign in to them (Settings > Integrations > MCP servers): ${registry.withheld.map((entry) => entry.reason === "sign_in_expired" ? `${entry.server} (sign-in ran out)` : entry.server).join(", ")}.`]
      : []),
  ];
}

/**
 * Enabled remote MCP servers for this chat whose OAuth access token expired
 * (e.g. while sleeping) but carry a refresh token that can be renewed now.
 */
export function findRenewableExpiredMcpServers(args: {
  adeHome: string;
  projectRoot: string;
  provider: AgentChatProvider;
  readSecret: (vaultKey: string) => string | null;
  isPersonalChat?: boolean;
  scoutBotId?: BotId | null;
  now?: number;
}): Array<{ name: string; url: string }> {
  const support = registryMcpSupport(args.provider);
  if (!support) return [];
  const { cached, launchScope, off } = readScopedMcpRegistry(args);
  if (!cached?.servers.length || !off) return [];
  const now = args.now ?? Date.now();
  const out: Array<{ name: string; url: string }> = [];
  for (const server of cached.servers) {
    if (server.transport === "stdio" || !server.url) continue;
    if (support.unsupportedTransports.includes(server.transport)) continue;
    if (mcpRegistryState(server, off, launchScope) !== "on") continue;
    if (mcpOwnAuthHeaderHeld(server, args.readSecret)) continue;
    const token = parseMcpOAuthToken(args.readSecret(mcpOAuthVaultKey(server)));
    if (mcpOAuthTokenRenewable(token, server, now)) {
      out.push({ name: server.name, url: server.url });
    }
  }
  return out;
}

/** The longest a chat's start waits for expired MCP sign-ins to renew. */
const MCP_RENEWAL_WAIT_MS = 10_000;
/** After a renewal that failed slowly or gave no answer in time, no start waits for that server again for this long. */
const MCP_RENEWAL_PAUSE_MS = 5 * 60_000;
/** A renewal that fails sooner held nobody up (the network was away for a moment): the next start waits for it again. */
const MCP_RENEWAL_SLOW_MS = 2_000;
/** Backoff belongs to one connection. Accounts may share an endpoint. */
const mcpRenewalPausedUntil = new Map<string, number>();

/**
 * Renews the expired sign-ins a chat's start found (`findRenewableExpiredMcpServers`).
 * Each one is tried at every start, but a start waits only for those not paused:
 * a server that doesn't answer would hold up every start. One that renews ends its pause.
 */
export async function renewMcpSignInsForLaunch(
  servers: ReadonlyArray<{ name: string; url: string }>,
  renew: (server: { name: string; url: string }) => Promise<{ accessToken?: string }>,
): Promise<void> {
  await Promise.all(servers.map((server) => {
    const from = Date.now();
    const key = JSON.stringify([server.name, server.url]);
    const paused = from < (mcpRenewalPausedUntil.get(key) ?? 0);
    const pause = () => {
      if (Date.now() - from >= MCP_RENEWAL_SLOW_MS) mcpRenewalPausedUntil.set(key, Date.now() + MCP_RENEWAL_PAUSE_MS);
    };
    const renewal = renew(server).then((answer) => {
      if (answer.accessToken) mcpRenewalPausedUntil.delete(key);
      else pause();
    }, pause);
    if (paused) return undefined;
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        pause();
        resolve();
      }, MCP_RENEWAL_WAIT_MS);
      timer.unref?.();
      void renewal.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }));
}
