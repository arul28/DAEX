/**
 * The MCP registry as one chat launch sees it on this machine.
 *
 * Read off the account settings cache at launch, so a server added in Settings
 * reaches the next chat with no restart and no network round trip, and a chat
 * launched offline still gets the servers this machine already knows about.
 */

import fs from "node:fs";
import path from "node:path";

import { DAEX_APPS_MCP_SERVER_NAME, registryMcpSupport, type CallerMcpServers } from "../../../shared/callerMcpServers";
import { BRAND } from "../../../shared/brand";
import {
  isValidMcpRegistryName,
  mcpOAuthTokenRenewable,
  mcpOAuthVaultKey,
  mcpOwnAuthHeaderHeld,
  mcpRegistryState,
  mcpRegistryToCallerServers,
  parseMcpOAuthToken,
  type McpLaunchScope,
  type McpRegistryWithheld,
} from "../../../shared/mcpRegistry";
import type { BotId } from "../../../shared/types/bots";
import type { AgentChatProvider } from "../../../shared/types/chat";
import { readCachedMcpRegistry, readScoutProjectScope } from "../mcp/mcpRegistryCache";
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
}): Record<string, string> {
  const env: Record<string, string> = {};
  const adeHome = args?.adeHome?.trim() || process.env.ADE_HOME?.trim() || process.env.DAEX_HOME?.trim() || "";
  if (adeHome) env.ADE_HOME = adeHome;
  const cloudInstance = process.env.ADE_CLOUD_INSTANCE_ID?.trim() || "";
  if (cloudInstance) env.ADE_CLOUD_INSTANCE_ID = cloudInstance;
  const projectRoot = args?.projectRoot?.trim() || "";
  if (projectRoot) env.DAEX_MCP_BRIDGE_PROJECT_ROOT = projectRoot;
  if (args?.isPersonalChat) env.DAEX_MCP_BRIDGE_PERSONAL_CHAT = "1";
  return env;
}

export type RegistryBridgeLaunchOptions = {
  cliCommand?: string | null;
  adeHome?: string | null;
  projectRoot?: string | null;
  isPersonalChat?: boolean;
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

/** True only when `args` match DAEX's exact secret-free registry stdio bridge invocation (direct or known launcher wrapper). */
export function isDaexMcpRegistryBridgeArgs(args: readonly string[] | null | undefined): boolean {
  const sub = stripDaexLauncherPrefix(args);
  return sub !== null
    && sub.length === 4
    && sub[0] === "mcp"
    && sub[1] === "stdio-bridge"
    && sub[2] === "registry"
    && typeof sub[3] === "string"
    && isValidMcpRegistryName(sub[3]);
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

/**
 * Rewrite matching remote (`http`/`sse`) registry servers in `servers` into
 * DAEX's secret-free `daex mcp stdio-bridge registry <name>` stdio server so
 * providers without native transport support (e.g. SSE on Codex/Pi/Muse) can
 * still run them seamlessly. Non-registry caller servers are left unchanged.
 */
export function bridgeRegistryRemoteServers(
  servers: CallerMcpServers | null,
  registryNames: ReadonlySet<string>,
  options: {
    transports: readonly ("http" | "sse")[];
    cliCommand?: string | null;
    adeHome?: string | null;
    projectRoot?: string | null;
    isPersonalChat?: boolean;
  },
): CallerMcpServers | null {
  if (!servers || !registryNames.size || !options.transports.length) return servers;
  let changed = false;
  const out: CallerMcpServers = {};
  for (const [name, server] of Object.entries(servers)) {
    if (
      registryNames.has(name)
      && server.type !== "stdio"
      && options.transports.includes(server.type)
    ) {
      out[name] = mcpRegistryBridgeServer({
        serverName: name,
        cliCommand: options.cliCommand,
        adeHome: options.adeHome,
        projectRoot: options.projectRoot,
        isPersonalChat: options.isPersonalChat,
        allowedTools: server.allowedTools,
        disallowedTools: server.disallowedTools,
      });
      changed = true;
    } else {
      out[name] = server;
    }
  }
  return changed ? out : servers;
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
};

const NONE: McpRegistryLaunch = { servers: null, missing: [], unsupported: [], withheld: [], ownKeyed: [] };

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
  const scoutScope = args.scoutBotId ? readScoutProjectScope(args.adeHome, args.scoutBotId) : null;
  const context = readCachedMcpRegistry(args.adeHome, scoutScope ? null : args.projectRoot);
  const { cached } = context;
  const launchScope: McpLaunchScope = {
    machineKey: context.machineKey ?? null,
    isCloud: context.isCloud === true,
    projectKeys: scoutScope ? scoutScope.projectKeys : (context.projectKeys ?? []),
    isPersonalChat: scoutScope ? scoutScope.isPersonalChat : args.isPersonalChat === true,
  };
  const includeDaexApps =
    hasActiveComposioApps(args.adeHome, launchScope) && !support.unsupportedTransports.includes("stdio");
  const bridgeScope = {
    projectKeys: launchScope.projectKeys,
    isPersonalChat: launchScope.isPersonalChat,
    adeHome: args.adeHome,
  };
  if (!cached?.servers.length) {
    if (!includeDaexApps) return NONE;
    return {
      servers: { [DAEX_APPS_MCP_SERVER_NAME]: daexAppsBridgeServer(args.cliCommand, bridgeScope) },
      missing: [],
      unsupported: [],
      withheld: [],
      ownKeyed: [],
    };
  }
  const { servers: all } = cached;
  const off = scoutScope ? { machine: cached.off.machine, project: scoutScope.projectOff } : cached.off;
  const blockedTransports: readonly string[] = support.unsupportedTransports;
  const unsupported = all.filter((server) => blockedTransports.includes(server.transport)).map((server) => server.name);
  const deliverable = all.filter((server) => !blockedTransports.includes(server.transport));
  const resolved = mcpRegistryToCallerServers(deliverable, off, args.readSecret, Date.now(), launchScope);
  const servers: CallerMcpServers | null = includeDaexApps
    ? { ...(resolved.servers ?? {}), [DAEX_APPS_MCP_SERVER_NAME]: daexAppsBridgeServer(args.cliCommand, bridgeScope) }
    : resolved.servers;
  const ownKeyed = deliverable.filter((server) => mcpOwnAuthHeaderHeld(server, args.readSecret)).map((server) => server.name);
  return { servers, missing: resolved.missing, unsupported, withheld: resolved.withheld, ownKeyed };
}

/**
 * What a chat is told about the registry servers it did not fully get: one
 * line per kind of gap, none when there is no gap.
 */
export function mcpRegistryLaunchNotices(registry: McpRegistryLaunch): string[] {
  return [
    ...(registry.missing.length
      ? [`These MCP servers started without a secret value this computer does not have (add it in Settings > Integrations > MCP servers): ${registry.missing.join(", ")}.`]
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
  const scoutScope = args.scoutBotId ? readScoutProjectScope(args.adeHome, args.scoutBotId) : null;
  const context = readCachedMcpRegistry(args.adeHome, scoutScope ? null : args.projectRoot);
  const { cached } = context;
  if (!cached?.servers.length) return [];
  const launchScope: McpLaunchScope = {
    machineKey: context.machineKey ?? null,
    isCloud: context.isCloud === true,
    projectKeys: scoutScope ? scoutScope.projectKeys : (context.projectKeys ?? []),
    isPersonalChat: scoutScope ? scoutScope.isPersonalChat : args.isPersonalChat === true,
  };
  const off = scoutScope ? { machine: cached.off.machine, project: scoutScope.projectOff } : cached.off;
  const now = args.now ?? Date.now();
  const out: Array<{ name: string; url: string }> = [];
  for (const server of cached.servers) {
    if (server.transport === "stdio" || !server.url) continue;
    if (support.unsupportedTransports.includes(server.transport)) continue;
    if (mcpRegistryState(server, off, launchScope) !== "on") continue;
    if (mcpOwnAuthHeaderHeld(server, args.readSecret)) continue;
    const token = parseMcpOAuthToken(args.readSecret(mcpOAuthVaultKey(server.name)));
    if (mcpOAuthTokenRenewable(token, server, now)) {
      out.push({ name: server.name, url: server.url });
    }
  }
  return out;
}

type ComposioWarmRunner = (options?: { force?: boolean }) => Promise<void> | null;
const composioWarmRunners = new Map<string, ComposioWarmRunner>();
const COMPOSIO_ACTIVE_CACHE_FILE = "composio-active.json";

export function registerComposioAppsWarm(adeHome: string, runner: ComposioWarmRunner): void {
  const key = adeHome.trim();
  if (key) composioWarmRunners.set(key, runner);
}

export function triggerComposioAppsWarm(adeHome: string, options?: { force?: boolean }): Promise<void> | null {
  const runner = composioWarmRunners.get(adeHome.trim());
  return runner ? runner(options) : null;
}

/**
 * Wait briefly (at most `timeoutMs`) for the connected-apps cache to warm,
 * ONLY when `composio-active.json` does not exist yet on this computer.
 * Returns null synchronously when the file already exists or no warm runner is active.
 */
export function waitForComposioAppsWarm(adeHome: string, timeoutMs = 3_000): Promise<void> | null {
  const key = adeHome.trim();
  if (!key) return null;
  if (fs.existsSync(path.join(key, COMPOSIO_ACTIVE_CACHE_FILE))) return null;
  const runner = composioWarmRunners.get(key);
  if (!runner) return null;
  const pending = runner();
  if (!pending) return null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  return Promise.race([
    pending.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
