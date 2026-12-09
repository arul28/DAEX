/**
 * The MCP registry as one chat launch sees it on this machine.
 *
 * Read off the account settings cache at launch, so a server added in Settings
 * reaches the next chat with no restart and no network round trip, and a chat
 * launched offline still gets the servers this machine already knows about.
 */

import { registryMcpSupport, type CallerMcpServers } from "../../../shared/callerMcpServers";
import { BRAND } from "../../../shared/brand";
import {
  mcpOwnAuthHeaderHeld,
  mcpRegistryToCallerServers,
  type McpLaunchScope,
  type McpRegistryWithheld,
} from "../../../shared/mcpRegistry";
import type { AgentChatProvider } from "../../../shared/types/chat";
import { readCachedMcpRegistry } from "../mcp/mcpRegistryCache";
import { hasActiveComposioApps } from "../composio/composioAppsCache";

/** Secret-free stdio MCP bridge for Composio-connected apps (works on all 13 providers). */
export const DAEX_APPS_MCP_SERVER_NAME = "daex-apps" as const;

/** Non-secret runtime context env keys safe to pass into DAEX's own stdio bridge. */
export const NON_SECRET_MCP_BRIDGE_ENV_KEYS: ReadonlySet<string> = new Set([
  "ADE_HOME",
  "DAEX_HOME",
  "ADE_CLOUD_INSTANCE_ID",
  "DAEX_MCP_BRIDGE_PROJECT_ROOT",
  "ADE_MCP_BRIDGE_PROJECT_ROOT",
  "ELECTRON_RUN_AS_NODE",
]);

export function resolveDaexCliCommand(cliCommand?: string | null): string {
  // Canonical ADE_CLI_PATH: envAliasesInit folds DAEX_CLI_PATH into ADE_CLI_PATH at startup.
  return cliCommand?.trim() || process.env.ADE_CLI_PATH?.trim() || process.env.DAEX_CLI_PATH?.trim() || "daex";
}

/**
 * Windows & raw-JS safe spawn wrapper for the DAEX CLI:
 * - `.js` / `.mjs` / `.cjs` scripts run under `process.execPath` (`node`), adding
 *   `ELECTRON_RUN_AS_NODE=1` when invoked from packaged Electron so `ADE.exe`
 *   never launches a second GUI window.
 * - Windows `.cmd` / `.bat` shims run under `cmd.exe /d /s /c` so callers that
 *   spawn stdio MCP servers with `shell: false` never hit EINVAL.
 */
export function resolveDaexCliSpawn(
  cliCommand?: string | null,
  platform: NodeJS.Platform = process.platform,
): { command: string; prefixArgs: string[]; extraEnv?: Record<string, string> } {
  const cli = resolveDaexCliCommand(cliCommand);
  if (/\.(?:c|m)?js$/i.test(cli)) {
    const extraEnv = process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : undefined;
    return { command: process.execPath, prefixArgs: [cli], ...(extraEnv ? { extraEnv } : {}) };
  }
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(cli)) {
    return { command: process.env.ComSpec?.trim() || "cmd.exe", prefixArgs: ["/d", "/s", "/c", cli] };
  }
  return { command: cli, prefixArgs: [] };
}

/**
 * Non-secret env context carried into `daex mcp stdio-bridge registry <name>`
 * so providers that drop parent env (notably Codex) still resolve the active
 * `ADE_HOME`, DAEX Cloud identity, and launch `projectRoot`.
 */
export function buildRegistryBridgeContextEnv(args?: {
  adeHome?: string | null;
  projectRoot?: string | null;
}): Record<string, string> {
  const env: Record<string, string> = {};
  const adeHome = args?.adeHome?.trim() || process.env.ADE_HOME?.trim() || process.env.DAEX_HOME?.trim() || "";
  if (adeHome) env.ADE_HOME = adeHome;
  const cloudInstance = process.env.ADE_CLOUD_INSTANCE_ID?.trim() || "";
  if (cloudInstance) env.ADE_CLOUD_INSTANCE_ID = cloudInstance;
  const projectRoot = args?.projectRoot?.trim() || "";
  if (projectRoot) env.DAEX_MCP_BRIDGE_PROJECT_ROOT = projectRoot;
  return env;
}

/**
 * Secret-free stdio MCP bridge for one remote (`http` or `sse`) server from
 * DAEX's MCP registry (`daex mcp stdio-bridge registry <serverName>`).
 *
 * Positional arguments only — no secrets on argv, no secrets in workspace
 * files. The bridge reads the server URL from the machine's cached MCP
 * registry and its headers / OAuth Bearer token directly from the local
 * encrypted account vault at runtime.
 */
export function mcpRegistryBridgeServer(args: {
  serverName: string;
  cliCommand?: string | null;
  adeHome?: string | null;
  projectRoot?: string | null;
  allowedTools?: readonly string[];
  disallowedTools?: readonly string[];
}): Extract<CallerMcpServers[string], { type: "stdio" }> {
  const spawn = resolveDaexCliSpawn(args.cliCommand);
  const env = {
    ...buildRegistryBridgeContextEnv({
      adeHome: args.adeHome,
      projectRoot: args.projectRoot,
    }),
    ...(spawn.extraEnv ?? {}),
  };
  return {
    type: "stdio",
    command: spawn.command,
    args: [...spawn.prefixArgs, "mcp", "stdio-bridge", "registry", args.serverName],
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(args.allowedTools?.length ? { allowedTools: [...args.allowedTools] } : {}),
    ...(args.disallowedTools?.length ? { disallowedTools: [...args.disallowedTools] } : {}),
  };
}

/** True when `args` are DAEX's own secret-free registry stdio bridge args (direct or launcher-wrapped). */
export function isDaexMcpRegistryBridgeArgs(args: readonly string[] | null | undefined): boolean {
  if (!Array.isArray(args) || args.length < 4) return false;
  const tail = args.slice(-4);
  return tail[0] === "mcp"
    && tail[1] === "stdio-bridge"
    && tail[2] === "registry"
    && typeof tail[3] === "string"
    && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(tail[3]);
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

export function daexAppsBridgeServer(
  cliCommand?: string | null,
  scope?: { projectKeys?: readonly string[]; isPersonalChat?: boolean },
): CallerMcpServers[string] {
  const cli = resolveDaexCliCommand(cliCommand);
  const env: Record<string, string> = {};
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
  return {
    type: "stdio",
    command: cli,
    args: ["apps", "mcp"],
    ...(Object.keys(env).length > 0 ? { env } : {}),
  };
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
}): McpRegistryLaunch {
  const support = registryMcpSupport(args.provider);
  // A provider with no MCP surface gets nothing, silently: the registry is
  // "every agent that can", not a reason to refuse a chat.
  if (!support) return NONE;
  const context = readCachedMcpRegistry(args.adeHome, args.projectRoot);
  const { cached } = context;
  const launchScope: McpLaunchScope = {
    machineKey: context.machineKey ?? null,
    isCloud: context.isCloud === true,
    projectKeys: context.projectKeys ?? [],
    isPersonalChat: args.isPersonalChat === true,
  };
  const includeDaexApps =
    hasActiveComposioApps(args.adeHome, launchScope) && !support.unsupportedTransports.includes("stdio");
  const bridgeScope = {
    projectKeys: launchScope.projectKeys,
    isPersonalChat: launchScope.isPersonalChat,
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
  const { servers: all, off } = cached;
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
