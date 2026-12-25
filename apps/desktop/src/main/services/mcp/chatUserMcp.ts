/**
 * How one ADE chat launch starts the user's MCP servers, for the chat
 * service: the machine login's servers an ADE account lacks, `npx` servers
 * without npm's launcher, and the registry's servers minus the ones a
 * provider would otherwise run twice. The rules live in
 * `mcpUserServersForLaunch.ts` and `npxDirectLaunch.ts`; this is the seam the
 * chat service calls, one function per launch step.
 */

import type { CallerMcpServers } from "../../../shared/callerMcpServers";
import { carriesMcpSignIn, sameMcpServerTarget, sameMcpServerUrl } from "../../../shared/mcpRegistry";
import type { NativeMcpBlock } from "../chat/mcpRegistryLaunch";
import { claudeProjectServerUrls, isRecord, providerLoadedMcpServers, providerOwnMcpServerNames } from "./mcpProviderConfigScan";
import {
  claudeNativeServers,
  claudeUserServersForLaunch,
  codexNativeServers,
  mergeClaudeLaunchServers,
  NPX_DIRECT_OWN_SERVER_PROVIDERS,
  prepareClaudeUserServers,
  prepareProviderUserNpxDirect,
  providerUserNpxDirectServers,
  resolveCodexUserServers,
  type NativeMcpServer,
} from "./mcpUserServersForLaunch";
import { serverLaunchEnv, sharedNpxDirectLauncher, withDirectLaunchEnv } from "./npxDirectLaunch";

type Logger = { info: (event: string, data: Record<string, unknown>) => void; warn: (event: string, data: Record<string, unknown>) => void };

/** The parts of a chat a launch step reads. */
export type ChatMcpLaunchTarget = {
  provider: string;
  /** The chat asked ADE to withhold the user's own MCP config, or runs the light profile. */
  ignoresUserMcp: boolean;
  cwd: string;
  /** The env the provider runs with (its account's config home included). */
  env: NodeJS.ProcessEnv;
  /** Claude and Codex: their own servers this chat keeps from starting, because the registry has them off here. */
  blocked?: NativeMcpBlock | null;
  /** Claude: the config layers this chat's query loads. */
  settingSources?: readonly string[];
};

/** What the registry step reads of a launch. */
type RegistryLaunchTarget = Pick<ChatMcpLaunchTarget, "provider" | "cwd" | "blocked" | "settingSources"> & { env?: NodeJS.ProcessEnv };

/** The Claude query options the Claude step reads and extends. */
export type ClaudeMcpOptions = {
  strictMcpConfig?: boolean;
  settingSources?: readonly string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  mcpServers?: Record<string, unknown>;
  settings?: unknown;
};

function servesOwnServers(provider: string): boolean {
  return (NPX_DIRECT_OWN_SERVER_PROVIDERS as readonly string[]).includes(provider);
}

export function createChatUserMcp(args: { projectRoot: string; logger?: Logger | null }) {
  const launcher = sharedNpxDirectLauncher(args.logger ?? null);

  /**
   * The registry servers this launch leaves to the provider's own config: a
   * name the provider has and cannot drop its own copy of, and a server the
   * provider already starts under another name (same URL, or same command
   * and arguments), which would otherwise run every tool twice. A same-named
   * server is left to the first rule: the launch's copy replaces the
   * provider's where the provider allows it.
   */
  const leftToProvider = (target: RegistryLaunchTarget, registry: CallerMcpServers): Set<string> => {
    const left = new Set<string>();
    const names = Object.keys(registry);
    if (!names.length) return left;
    const ownNames = providerOwnMcpServerNames(target.provider, { cwd: target.cwd });
    const where = { cwd: target.cwd, ...(target.env ? { env: target.env } : {}), projectRoots: [args.projectRoot] };
    let projectServerUrls: string[] | null = null;
    const projectUrls = () => (projectServerUrls ??= claudeProjectServerUrls(where));
    // A copy that does not start is no twin: one this launch keeps out, or one
    // the person turned off in the provider's own config. The same list the
    // launch keeps out, so a project's own server of a switched-off name, which
    // still starts, stays one.
    const notStarted = new Set(nativeServers({ ...target, env: target.env ?? process.env })
      .filter((own) => own.blocked || own.disabled).map((own) => own.name));
    const loaded = providerLoadedMcpServers(target.provider, where).filter((own) => !notStarted.has(own.name));
    for (const [name, server] of Object.entries(registry)) {
      // Claude's launch replaces the user's copy (same name, or same URL under
      // another name) with a signed-in registry server, so that one is not
      // left to the user's signed-out copy (`claudeUserServersForLaunch`). A
      // project `.mcp.json` copy is never replaced, so that one still wins.
      if (
        target.provider === "claude" && server.type !== "stdio" && carriesMcpSignIn(server.headers)
        && !projectUrls().some((url) => sameMcpServerUrl(url, server.url))
      ) continue;
      const twin = loaded.some((own) => own.name !== name && sameMcpServerTarget(own, {
        transport: server.type,
        ...(server.type === "stdio" ? { command: server.command, args: server.args ?? [] } : { url: server.url }),
      }));
      if (ownNames.has(name) || twin) left.add(name);
    }
    return left;
  };

  /** What `mcpUserServersForLaunch` reads of a Claude launch. */
  const claudeArgs = (target: Pick<ChatMcpLaunchTarget, "cwd" | "env" | "blocked">, settingSources: readonly string[] = ["user", "local"]) => ({
    env: target.env,
    cwd: target.cwd,
    projectRoots: [args.projectRoot],
    settingSources,
    blocked: target.blocked ?? null,
  });

  /** The servers in Claude's or Codex's own config for this chat, and which of them it keeps from starting. */
  const nativeServers = (target: Omit<ChatMcpLaunchTarget, "ignoresUserMcp">): NativeMcpServer[] => {
    if (target.provider === "claude") return claudeNativeServers(claudeArgs(target, target.settingSources));
    if (target.provider === "codex") return codexNativeServers({ env: target.env, cwd: target.cwd, blocked: target.blocked ?? null });
    return [];
  };

  return {
    nativeServers,

    /** The registry server names a launch leaves to the provider's own config (see `leftToProvider`). Reads files only. */
    registryServersLeftToProvider: leftToProvider,

    /**
     * The registry's servers as this provider should get them: the ones its
     * own config already starts are left to it (`leftToProvider`; an imported
     * server is a copy, not a move), and `npx` servers start without npm's
     * launcher. ADE hands these over itself, so the rewrite cannot add a copy. Synchronous: a tag npx would check
     * online starts that check and is re-pointed from the next launch on.
     */
    registryServers(target: RegistryLaunchTarget, registry: CallerMcpServers): CallerMcpServers | null {
      const leftOut = leftToProvider(target, registry);
      const servers: CallerMcpServers = {};
      for (const [name, server] of Object.entries(registry)) {
        if (leftOut.has(name)) continue;
        if (server.type !== "stdio") {
          servers[name] = server;
          continue;
        }
        const resolved = launcher.resolve({
          command: server.command,
          args: server.args ?? [],
          cwd: target.cwd,
          env: serverLaunchEnv(process.env, server.env),
        });
        servers[name] = resolved
          ? { ...server, command: resolved.command, args: resolved.args, env: withDirectLaunchEnv(server.env, resolved) }
          : server;
      }
      return Object.keys(servers).length ? servers : null;
    },

    /** Copilot, Cursor, OpenCode: the user's own `npx` servers re-pointed; null for other providers. */
    providerServers(target: ChatMcpLaunchTarget): CallerMcpServers | null {
      if (!servesOwnServers(target.provider) || target.ignoresUserMcp) return null;
      const servers = providerUserNpxDirectServers(launcher, target);
      return Object.keys(servers).length ? servers : null;
    },

    /** The registry answers `providerServers` needs, fetched before the runtime starts. */
    async prepareProviderServers(target: ChatMcpLaunchTarget): Promise<void> {
      if (!servesOwnServers(target.provider) || target.ignoresUserMcp) return;
      await prepareProviderUserNpxDirect(launcher, target);
    },

    /** Codex: the thread config overlay entries for the user's own servers. */
    codexThreadServers(target: Omit<ChatMcpLaunchTarget, "provider">, skipNames: ReadonlySet<string>) {
      if (target.ignoresUserMcp) return Promise.resolve({});
      return resolveCodexUserServers(launcher, { env: target.env, cwd: target.cwd, skipNames, blocked: target.blocked ?? null });
    },

    /**
     * Claude, first half: the registry answers, fetched before the query's
     * options are built (for the superset of setting sources), so nothing is
     * awaited between building them and starting the query.
     */
    prepareClaude(target: Pick<ChatMcpLaunchTarget, "cwd" | "env" | "ignoresUserMcp" | "blocked">): Promise<void> {
      if (target.ignoresUserMcp) return Promise.resolve();
      return prepareClaudeUserServers(launcher, claudeArgs(target));
    },

    /**
     * Claude, second half: add the user's servers to the launch's MCP config.
     * A server named there replaces the same name from `.claude.json`; every
     * other server of the user's still loads. Nothing when the query ignores
     * the user's MCP config. A caller's own servers (`keepNames`) are never
     * stood in for. Answers the user's names that now run a registry server
     * (user name → registry name).
     *
     * Claude would still start the servers in its own config that are switched
     * off here (`blocked`), so the launch's settings deny those by name. That
     * list also covers the launch's own servers, so none of their names go on it.
     */
    applyClaude(options: ClaudeMcpOptions, keepNames: ReadonlySet<string>, blocked: NativeMcpBlock | null = null): ReadonlyMap<string, string> {
      if (options.strictMcpConfig || !options.settingSources?.length || !options.cwd) return new Map();
      const launch = options.mcpServers ?? {};
      const target = claudeArgs({ env: (options.env ?? process.env) as NodeJS.ProcessEnv, cwd: options.cwd, blocked }, options.settingSources);
      const denied = blocked
        ? claudeNativeServers(target).filter((server) => server.own && server.blocked && !Object.hasOwn(launch, server.name)).map((server) => server.name)
        : [];
      if (denied.length) {
        const settings = isRecord(options.settings) ? options.settings : {};
        const already = Array.isArray(settings.deniedMcpServers) ? settings.deniedMcpServers : [];
        options.settings = { ...settings, deniedMcpServers: [...already, ...denied.map((serverName) => ({ serverName }))] };
      }
      const user = claudeUserServersForLaunch(launcher, {
        ...target,
        skipNames: new Set([...Object.keys(launch), ...denied]),
        launchServers: launch,
        keepNames,
      });
      if (Object.keys(user.servers).length) options.mcpServers = mergeClaudeLaunchServers(launch, user);
      return user.standIns;
    },
  };
}
