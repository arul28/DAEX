/**
 * The user's own MCP servers, as one Claude or Codex chat launch should start
 * them. Two jobs, both per launch and both only read the user's files:
 *
 * 1. **Accounts.** An ADE account runs the CLI on its own config home
 *    (`CLAUDE_CONFIG_DIR` / `CODEX_HOME` under `provider-homes/`), and that
 *    home has none of the servers the user configured for their machine login
 *    (`~/.claude.json`, `~/.codex/config.toml`). Those servers are handed to
 *    the launch, except a name the account's own config already has.
 * 2. **npx without npm's launcher** (`npxDirectLaunch.ts`).
 *
 * Both rely on a launch-level server of the same name REPLACING the CLI's own
 * copy rather than adding a second one, which ADE proved for these two CLIs:
 *
 * - Codex: a thread config overlay `mcp_servers.<name>` is merged into the
 *   config.toml table, so an overlay that only sets `command` and `args`
 *   keeps the server's env, tool approvals and timeouts.
 * - Claude: a server in the launch's MCP config (`--mcp-config`, scope
 *   "dynamic") wins over the same name in the user and local scopes; every
 *   other server of the user's still loads.
 *
 * A CLI the user starts in a terminal is unaffected.
 */

import os from "node:os";
import path from "node:path";

import { codexConfiguredMcpServerNames } from "../../../shared/callerMcpServers";
import { carriesMcpSignIn, sameMcpServerTarget, sameMcpServerUrl } from "../../../shared/mcpRegistry";
import { mcpServerDefinitionFromConfig } from "../../../shared/mcpServerImport";
import type { NativeMcpBlock } from "../chat/mcpRegistryLaunch";
import { pathsEqual } from "../shared/pathCompare";
import { codexHomeDir } from "./codexMcpOff";
import { claudeProjectServers, isRecord, parseCodexMcpServers, readJson, readText } from "./mcpProviderConfigScan";
import { serverLaunchEnv, withDirectLaunchEnv, type NpxDirectCommand, type NpxDirectLauncher } from "./npxDirectLaunch";

type StdioCandidate = { command: string; args: string[] };

function stringArray(value: unknown): string[] | null {
  if (value === undefined) return [];
  return Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : null;
}

function stringRecord(value: unknown): Record<string, string> {
  return isRecord(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {};
}

/** One server the CLI's own config gives a launch. */
export type NativeMcpServer = {
  name: string;
  /** In the config home the CLI itself reads. False: only in the machine login's, so it runs only when DAEX hands it over. */
  own: boolean;
  /** Switched off here in the registry (`NativeMcpBlock`), and would start without that. */
  blocked: boolean;
  /** Already off in the CLI's own config, so it does not start and there is nothing to keep out. */
  disabled?: true;
};

function nativeServer(name: string, own: boolean, disabled: boolean, blocked: () => boolean): NativeMcpServer {
  return disabled ? { name, own, blocked: false, disabled: true } : { name, own, blocked: blocked() };
}

/** Does the project's file make `name` another server than the user's entry? Then the user's is not the one that runs. */
function projectRedefines(name: string, userEntry: unknown, projectEntry: unknown): boolean {
  const theirs = mcpServerDefinitionFromConfig(name, projectEntry);
  const own = mcpServerDefinitionFromConfig(name, userEntry);
  return theirs !== null && (own === null || !sameMcpServerTarget(own, theirs));
}

function direct(
  launcher: NpxDirectLauncher,
  candidate: StdioCandidate,
  cwd: string,
  env: NodeJS.ProcessEnv,
): NpxDirectCommand | null {
  return launcher.resolve({ command: candidate.command, args: candidate.args, cwd, env });
}

// ---------------------------------------------------------------------------
// Codex
// ---------------------------------------------------------------------------

function codexServers(home: string): Record<string, Record<string, unknown>> {
  const text = readText(path.join(home, "config.toml"));
  return text ? parseCodexMcpServers(text) : {};
}

function codexStdio(entry: Record<string, unknown>): StdioCandidate | null {
  if (typeof entry.command !== "string" || entry.cwd !== undefined) return null;
  const args = stringArray(entry.args);
  return args ? { command: entry.command, args } : null;
}

export type CodexUserServersArgs = {
  /** The env the chat's Codex runs with (its account's `CODEX_HOME`). */
  env: NodeJS.ProcessEnv;
  /** The env whose `CODEX_HOME` is the machine login's. Defaults to this process's. */
  baseEnv?: NodeJS.ProcessEnv;
  cwd: string;
  /** Names ADE or a caller sets for this thread; theirs win. */
  skipNames?: ReadonlySet<string>;
  /** The machine login's servers that are switched off here: never handed over. */
  blocked?: NativeMcpBlock | null;
};

type CodexPlan = {
  /** The account's own servers: only their process can change. */
  own: Array<{ name: string; stdio: StdioCandidate; env: Record<string, string> }>;
  /** The machine login's servers the account does not have: whole entries. */
  inherited: Array<{ name: string; entry: Record<string, unknown> }>;
};

/** The servers of the Codex config this thread reads, and the machine login's it lacks. */
export function codexNativeServers(args: CodexUserServersArgs): NativeMcpServer[] {
  const accountHome = codexHomeDir(args.env);
  const baseHome = codexHomeDir(args.baseEnv ?? process.env);
  const projectText = readText(path.join(args.cwd, ".codex", "config.toml"));
  const project = projectText ? parseCodexMcpServers(projectText) : {};
  const text = readText(path.join(accountHome, "config.toml")) ?? "";
  const parsed = parseCodexMcpServers(text);
  // `codexConfiguredMcpServerNames` also reads an inline `mcp_servers = {…}`, which has names and no entries here.
  const own = new Set([...Object.keys(parsed), ...codexConfiguredMcpServerNames(text)]);
  const servers = [...own].map((name) => nativeServer(
    name,
    true,
    // Codex merges the project's table over this one, so the project can turn it back on.
    parsed[name]?.enabled === false && project[name]?.enabled !== true,
    () => args.blocked?.(name, parsed[name], own) === true && !projectRedefines(name, parsed[name], project[name]),
  ));
  if (pathsEqual(accountHome, baseHome)) return servers;
  const login = codexServers(baseHome);
  const both = new Set([...own, ...Object.keys(login)]);
  const inherited = Object.entries(login).filter(([name]) => !own.has(name));
  return [...servers, ...inherited.map(([name, entry]) => nativeServer(name, false, entry.enabled === false, () => args.blocked?.(name, entry, both) === true))];
}

function codexPlan(args: CodexUserServersArgs): CodexPlan {
  const skip = new Set(args.skipNames ?? []);
  // A project's own `.codex/config.toml` can redefine a server; an overlay
  // built from the user's definition would replace the project's.
  const projectText = readText(path.join(args.cwd, ".codex", "config.toml"));
  for (const name of Object.keys(projectText ? parseCodexMcpServers(projectText) : {})) skip.add(name);

  const accountHome = codexHomeDir(args.env);
  const own = codexServers(accountHome);
  const plan: CodexPlan = { own: [], inherited: [] };
  for (const [name, entry] of Object.entries(own)) {
    if (skip.has(name) || entry.enabled === false) continue;
    const stdio = codexStdio(entry);
    if (stdio) plan.own.push({ name, stdio, env: stringRecord(entry.env) });
  }
  if (!pathsEqual(accountHome, codexHomeDir(args.baseEnv ?? process.env))) {
    const login = codexServers(codexHomeDir(args.baseEnv ?? process.env));
    const both = new Set([...Object.keys(own), ...Object.keys(login)]);
    for (const [name, entry] of Object.entries(login)) {
      if (skip.has(name) || name in own || entry.enabled === false || args.blocked?.(name, entry, both)) continue;
      plan.inherited.push({ name, entry });
    }
  }
  return plan;
}

/**
 * `mcp_servers` overlay entries for one Codex thread or terminal, from one
 * read of the configs: the registry answers are fetched first, then the
 * same plan is rendered.
 */
export async function resolveCodexUserServers(
  launcher: NpxDirectLauncher,
  args: CodexUserServersArgs,
): Promise<Record<string, Record<string, unknown>>> {
  const plan = codexPlan(args);
  await launcher.prepare([
    ...plan.own.map((server) => server.stdio),
    ...plan.inherited.map((server) => codexStdio(server.entry)).filter((stdio): stdio is StdioCandidate => stdio != null),
  ], { cwd: args.cwd, env: args.env });
  const overlay: Record<string, Record<string, unknown>> = {};
  // Only the process changes: Codex merges this into the server's own table,
  // so its env, tool approvals and timeouts stay; `env` adds npx's PATH.
  for (const { name, stdio, env } of plan.own) {
    const resolved = direct(launcher, stdio, args.cwd, serverLaunchEnv(args.env, env));
    if (resolved) overlay[name] = { command: resolved.command, args: resolved.args, env: withDirectLaunchEnv(env, resolved) };
  }
  for (const { name, entry } of plan.inherited) {
    const stdio = codexStdio(entry);
    const env = stringRecord(entry.env);
    const resolved = stdio ? direct(launcher, stdio, args.cwd, serverLaunchEnv(args.env, env)) : null;
    overlay[name] = resolved
      ? { ...entry, command: resolved.command, args: resolved.args, env: withDirectLaunchEnv(env, resolved) }
      : { ...entry };
  }
  return overlay;
}

// ---------------------------------------------------------------------------
// Claude
// ---------------------------------------------------------------------------

/** The `.claude.json` a Claude CLI with this env reads: `$CLAUDE_CONFIG_DIR/.claude.json`, else the home one. */
function claudeGlobalConfigPath(env: NodeJS.ProcessEnv): string {
  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  return configDir ? path.join(path.resolve(configDir), ".claude.json") : path.join(os.homedir(), ".claude.json");
}

export type ClaudeLaunchServer =
  | { type: "stdio"; command: string; args: string[]; env?: Record<string, string> }
  | { type: "http" | "sse"; url: string; headers?: Record<string, string> };

/** One `.claude.json` server entry as the launch's MCP config takes it, or null for a shape ADE does not pass. */
function claudeLaunchServer(server: unknown): ClaudeLaunchServer | null {
  if (!isRecord(server)) return null;
  const type = server.type ?? "stdio";
  if (type === "stdio") {
    const args = stringArray(server.args);
    if (typeof server.command !== "string" || !args) return null;
    const env = isRecord(server.env) && Object.values(server.env).every((value) => typeof value === "string")
      ? server.env as Record<string, string>
      : undefined;
    return { type: "stdio", command: server.command, args, ...(env && Object.keys(env).length ? { env } : {}) };
  }
  if ((type === "http" || type === "sse") && typeof server.url === "string") {
    const headers = isRecord(server.headers) && Object.values(server.headers).every((value) => typeof value === "string")
      ? server.headers as Record<string, string>
      : undefined;
    return { type, url: server.url, ...(headers && Object.keys(headers).length ? { headers } : {}) };
  }
  return null;
}

/**
 * An own server ADE may re-point at its npx copy: a launch-level entry
 * replaces the whole entry, so one that carries more than a command keeps its
 * own launch (and its env values stay off a command line).
 */
function claudePlainStdio(server: unknown): StdioCandidate | null {
  if (!isRecord(server) || (server.type !== undefined && server.type !== "stdio")) return null;
  if (typeof server.command !== "string" || server.command.includes("${")) return null;
  if (Object.keys(server).some((key) => !["type", "command", "args"].includes(key))) return null;
  const args = stringArray(server.args);
  if (!args || args.some((arg) => arg.includes("${"))) return null;
  return { command: server.command, args };
}

export type ClaudeUserServersArgs = {
  /** The env the chat's Claude runs with (its account's `CLAUDE_CONFIG_DIR`). */
  env: NodeJS.ProcessEnv;
  /** The env whose `.claude.json` is the machine login's. Defaults to this process's. */
  baseEnv?: NodeJS.ProcessEnv;
  cwd: string;
  /** Folders Claude may key this project's local scope by (the main checkout of a worktree). */
  projectRoots?: readonly string[];
  settingSources: readonly string[];
  /** Names ADE or a caller sets for this launch; theirs win. */
  skipNames?: ReadonlySet<string>;
  /**
   * The remote servers ADE itself gives this launch (the MCP registry, with
   * its sign-in as an `Authorization` header). A user server at the same URL
   * under another name would be a second, signed-out copy of it: one the
   * account lacks is not handed over, and one Claude loads from its own
   * config is replaced by ADE's signed-in entry.
   */
  launchServers?: Readonly<Record<string, unknown>>;
  /** Launch servers that keep their own name (a caller's servers): never stood in for. */
  keepNames?: ReadonlySet<string>;
  /** The machine login's servers that are switched off here: never handed over. */
  blocked?: NativeMcpBlock | null;
};

type LaunchMatch = { name: string; server: Extract<ClaudeLaunchServer, { url: string }> };

/** The launch's remote servers at a user server's URL, or null when the user's server is not remote. */
function launchServersAtUrl(args: ClaudeUserServersArgs, raw: unknown): { matches: LaunchMatch[]; userKeyed: boolean } | null {
  if (!isRecord(raw) || (raw.type !== "http" && raw.type !== "sse") || typeof raw.url !== "string") return null;
  const url = raw.url;
  const matches: LaunchMatch[] = [];
  for (const [name, entry] of Object.entries(args.launchServers ?? {})) {
    const launch = claudeLaunchServer(entry);
    if (launch && launch.type !== "stdio" && sameMcpServerUrl(launch.url, url)) matches.push({ name, server: launch });
  }
  return { matches, userKeyed: carriesMcpSignIn(isRecord(raw.headers) ? raw.headers : null) };
}

/**
 * The launch's remote server that stands in for one of the user's at the same
 * URL, with its launch name. One under the user's own name wins; several
 * others with no such name are ambiguous (two accounts of one server), so the
 * user's copy is kept. A user copy that carries its own key (a token in its
 * headers) is also kept when the launch's carries no sign-in: swapping it
 * would trade a working server for a signed-out one. `kept` names launch
 * servers that keep their own name (a stand-in drops it), except the user's.
 */
function launchServerAt(args: ClaudeUserServersArgs, userName: string, raw: unknown, kept: ReadonlySet<string>): LaunchMatch | null {
  const found = launchServersAtUrl(args, raw);
  if (!found) return null;
  const matches = found.matches.filter((match) => match.name === userName || !kept.has(match.name));
  const chosen = matches.find((match) => match.name === userName) ?? (matches.length === 1 ? matches[0] : undefined);
  if (!chosen || (found.userKeyed && !carriesMcpSignIn(chosen.server.headers))) return null;
  return chosen;
}

/**
 * Does the launch already give the machine login's copy's URL? Then a
 * signed-out copy is not handed over (it would be a second, signed-out copy).
 * A copy with its own key is one account's way in: it goes only when the
 * launch gives that same account signed in (an entry under its name, or the
 * only one at its URL); several others at the URL may be other accounts.
 */
function launchCoversUserCopy(args: ClaudeUserServersArgs, userName: string, raw: unknown): boolean {
  const found = launchServersAtUrl(args, raw);
  if (!found?.matches.length) return false;
  if (!found.userKeyed) return true;
  const same = found.matches.find((match) => match.name === userName) ?? (found.matches.length === 1 ? found.matches[0] : undefined);
  return same != null && carriesMcpSignIn(same.server.headers);
}

/** The servers one `.claude.json` gives this folder (local scope over user scope), and the names it switches off here. */
function claudeEffectiveServers(
  config: Record<string, unknown> | null,
  args: ClaudeUserServersArgs,
): { servers: Map<string, unknown>; off: Set<string>; ambiguous: Set<string>; local: Set<string> } {
  const servers = new Map<string, unknown>();
  const off = new Set<string>();
  const ambiguous = new Set<string>();
  const localNames = new Set<string>();
  if (!config) return { servers, off, ambiguous, local: localNames };
  const roots = [args.cwd, ...(args.projectRoots ?? [])];
  // Claude keys a project by its folder as it saw it; casing can differ from
  // ADE's spelling on case-insensitive volumes.
  const projectEntries = isRecord(config.projects)
    ? Object.entries(config.projects)
      .filter(([key, entry]) => isRecord(entry) && roots.some((root) => pathsEqual(key, root)))
      .map(([, entry]) => entry as Record<string, unknown>)
    : [];
  for (const entry of projectEntries) {
    for (const name of stringArray(entry.disabledMcpServers) ?? []) off.add(name);
  }
  if (args.settingSources.includes("user") && isRecord(config.mcpServers)) {
    for (const [name, server] of Object.entries(config.mcpServers)) servers.set(name, server);
  }
  if (args.settingSources.includes("local")) {
    const local = new Map<string, unknown>();
    for (const entry of projectEntries) {
      if (!isRecord(entry.mcpServers)) continue;
      for (const [name, server] of Object.entries(entry.mcpServers)) {
        // The worktree and its main checkout naming the same server
        // differently: which one Claude picks is not ours to guess.
        if (local.has(name) && JSON.stringify(local.get(name)) !== JSON.stringify(server)) ambiguous.add(name);
        local.set(name, server);
      }
    }
    for (const [name, server] of local) {
      servers.set(name, server);
      localNames.add(name);
    }
  }
  return { servers, off, ambiguous, local: localNames };
}

/** The servers of the `.claude.json` this launch reads, and the machine login's it lacks. */
export function claudeNativeServers(args: ClaudeUserServersArgs): NativeMcpServer[] {
  const accountPath = claudeGlobalConfigPath(args.env);
  const basePath = claudeGlobalConfigPath(args.baseEnv ?? process.env);
  const own = claudeEffectiveServers(readJson(accountPath), args);
  // Without the project source Claude does not load `.mcp.json`, so nothing in
  // it outranks a server here. This launch reads the file in its own folder and
  // the approvals of its own account: another login's, or the main checkout's
  // file, says nothing about what it starts.
  const project = args.blocked && args.settingSources.includes("project")
    ? claudeProjectServers({ cwd: args.cwd, env: args.env, baseEnv: args.env, projectRoots: args.projectRoots ?? [], ownFolderOnly: true })
    : {};
  const ownNames = new Set(own.servers.keys());
  const servers = [...own.servers].map(([name, entry]) => nativeServer(
    name,
    true,
    own.off.has(name),
    // An approved `.mcp.json` server outranks the user scope, not the local one.
    () => args.blocked?.(name, entry, ownNames) === true && (own.local.has(name) || !projectRedefines(name, entry, project[name])),
  ));
  if (pathsEqual(accountPath, basePath)) return servers;
  const login = claudeEffectiveServers(readJson(basePath), args);
  const both = new Set([...ownNames, ...login.servers.keys()]);
  const inherited = [...login.servers].filter(([name]) => !ownNames.has(name));
  // The names `claudePlan` never hands over.
  const notHandedOver = new Set([...own.off, ...login.off, ...login.ambiguous]);
  return [...servers, ...inherited.map(([name, entry]) => nativeServer(name, false, notHandedOver.has(name), () => args.blocked?.(name, entry, both) === true))];
}

type ClaudePlan = {
  own: Array<{ name: string; stdio: StdioCandidate }>;
  inherited: Array<{ name: string; server: ClaudeLaunchServer }>;
  /**
   * Own remote servers ADE also gives the launch at the same URL: the user's
   * server `name` runs the launch's server `replaces` instead (its URL and
   * sign-in), under the user's name.
   */
  shadowed: Array<{ name: string; server: ClaudeLaunchServer; replaces: string }>;
};

function claudePlan(args: ClaudeUserServersArgs): ClaudePlan {
  const plan: ClaudePlan = { own: [], inherited: [], shadowed: [] };
  const skip = new Set(args.skipNames ?? []);
  // The project's `.mcp.json` outranks the user scope; a launch entry would
  // replace the project's server.
  const projectNames = new Set<string>();
  for (const root of [args.cwd, ...(args.projectRoots ?? [])]) {
    const projectMcp = readJson(path.join(root, ".mcp.json"));
    if (isRecord(projectMcp?.mcpServers)) for (const name of Object.keys(projectMcp.mcpServers)) projectNames.add(name);
  }
  for (const name of projectNames) skip.add(name);
  const accountPath = claudeGlobalConfigPath(args.env);
  const own = claudeEffectiveServers(readJson(accountPath), args);
  for (const name of [...own.off, ...own.ambiguous]) skip.add(name);
  // A stand-in drops the launch server's own name, so a launch name the
  // user's config also has (or a caller's own server) keeps its name:
  // dropping it would revive the user's copy or hide the caller's tools.
  const keptNames = new Set([...(args.keepNames ?? []), ...own.servers.keys(), ...projectNames]);
  for (const [name, server] of own.servers) {
    if (skip.has(name)) continue;
    const shadow = launchServerAt(args, name, server, keptNames);
    if (shadow) {
      plan.shadowed.push({ name, server: shadow.server, replaces: shadow.name });
      continue;
    }
    const stdio = claudePlainStdio(server);
    if (stdio) plan.own.push({ name, stdio });
  }

  const basePath = claudeGlobalConfigPath(args.baseEnv ?? process.env);
  if (!pathsEqual(accountPath, basePath)) {
    const base = claudeEffectiveServers(readJson(basePath), args);
    for (const name of [...base.off, ...base.ambiguous]) skip.add(name);
    const both = new Set([...own.servers.keys(), ...base.servers.keys()]);
    for (const [name, raw] of base.servers) {
      if (skip.has(name) || own.servers.has(name) || args.blocked?.(name, raw, both) || launchCoversUserCopy(args, name, raw)) continue;
      const server = claudeLaunchServer(raw);
      if (server) plan.inherited.push({ name, server });
    }
  }
  return plan;
}

function claudePlanCandidates(plan: ClaudePlan): StdioCandidate[] {
  return [
    ...plan.own.map((server) => server.stdio),
    ...plan.inherited.flatMap(({ server }) => server.type === "stdio" ? [{ command: server.command, args: server.args }] : []),
  ];
}

function renderClaudePlan(launcher: NpxDirectLauncher, plan: ClaudePlan, args: ClaudeUserServersArgs): Record<string, ClaudeLaunchServer> {
  const servers: Record<string, ClaudeLaunchServer> = {};
  for (const { name, stdio } of plan.own) {
    const resolved = direct(launcher, stdio, args.cwd, args.env);
    if (resolved) servers[name] = { type: "stdio", ...resolved };
  }
  for (const { name, server } of plan.inherited) {
    const resolved = server.type === "stdio"
      ? direct(launcher, server, args.cwd, serverLaunchEnv(args.env, server.env))
      : null;
    servers[name] = resolved && server.type === "stdio"
      ? { ...server, command: resolved.command, args: resolved.args, env: withDirectLaunchEnv(server.env, resolved) }
      : server;
  }
  for (const { name, server } of plan.shadowed) servers[name] = server;
  return servers;
}

/**
 * The registry answers a Claude launch may need. A chat runs this before it
 * builds the query's options (with the superset of setting sources) and
 * `claudeUserServersForLaunch` after, so nothing is awaited in between.
 */
export async function prepareClaudeUserServers(launcher: NpxDirectLauncher, args: ClaudeUserServersArgs): Promise<void> {
  await launcher.prepare(claudePlanCandidates(claudePlan(args)), { cwd: args.cwd, env: args.env });
}

/**
 * The user's servers a Claude launch adds, and `standIns`: a user's server
 * name → the launch server it now runs (merge with `mergeClaudeLaunchServers`).
 */
export type ClaudeUserServers = { servers: Record<string, ClaudeLaunchServer>; standIns: ReadonlyMap<string, string> };

/**
 * The launch's full MCP config: the user's servers, then the launch's own
 * except those now running under a user's name, so Claude runs one copy of a
 * server.
 */
export function mergeClaudeLaunchServers<T>(
  launch: Readonly<Record<string, T>>,
  user: ClaudeUserServers,
): Record<string, T | ClaudeLaunchServer> {
  const replaced = new Set(user.standIns.values());
  return { ...user.servers, ...Object.fromEntries(Object.entries(launch).filter(([name]) => !replaced.has(name))) };
}

function claudeUserServers(launcher: NpxDirectLauncher, plan: ClaudePlan, args: ClaudeUserServersArgs): ClaudeUserServers {
  return {
    servers: renderClaudePlan(launcher, plan, args),
    standIns: new Map(plan.shadowed.map((entry) => [entry.name, entry.replaces])),
  };
}

/** Launch-level servers: the machine login's servers an account lacks, and npx servers re-pointed. */
export function claudeUserServersForLaunch(launcher: NpxDirectLauncher, args: ClaudeUserServersArgs): ClaudeUserServers {
  return claudeUserServers(launcher, claudePlan(args), args);
}

/** Both halves from one read of the configs, for a launch that can wait (a terminal). */
export async function resolveClaudeUserServers(launcher: NpxDirectLauncher, args: ClaudeUserServersArgs): Promise<ClaudeUserServers> {
  const plan = claudePlan(args);
  await launcher.prepare(claudePlanCandidates(plan), { cwd: args.cwd, env: args.env });
  return claudeUserServers(launcher, plan, args);
}

// ---------------------------------------------------------------------------
// Copilot, Cursor, OpenCode
// ---------------------------------------------------------------------------

/**
 * Providers whose launch-level server of a name replaces their own config's
 * server of that name, beyond Claude and Codex: Copilot (probed: one process,
 * the launch's command), Cursor (documented first-match precedence, inline
 * first) and OpenCode (config merged by key into its one shared server).
 * For these, the user's own `npx` servers are re-pointed at the package npx
 * already installed. Only entries that are just a command: the launch entry
 * replaces the whole definition.
 */
export const NPX_DIRECT_OWN_SERVER_PROVIDERS = ["copilot", "cursor", "opencode"] as const;

type JsonSource = { file: string; key: string | null };

function sourceTable(source: JsonSource): Record<string, unknown> | null {
  const json = readJson(source.file);
  if (!json) return null;
  const table = source.key ? json[source.key] : (isRecord(json.mcpServers) ? json.mcpServers : json);
  return isRecord(table) ? table : null;
}

function ancestors(cwd: string): string[] {
  const dirs: string[] = [];
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    dirs.push(dir);
    if (path.dirname(dir) === dir) break;
  }
  return dirs;
}

function providerSources(provider: string, cwd: string, env: NodeJS.ProcessEnv): { own: JsonSource[]; outranking: JsonSource[] } | null {
  const home = os.homedir();
  switch (provider) {
    case "copilot": {
      const copilotHome = env.COPILOT_HOME?.trim() ? path.resolve(env.COPILOT_HOME.trim()) : path.join(home, ".copilot");
      return {
        own: [{ file: path.join(copilotHome, "mcp-config.json"), key: "mcpServers" }],
        // Workspace files from the folder up to the filesystem root, either shape.
        outranking: ancestors(cwd).flatMap((dir) => [
          { file: path.join(dir, ".mcp.json"), key: null },
          { file: path.join(dir, ".github", "mcp.json"), key: null },
        ]),
      };
    }
    case "cursor":
      return {
        own: [{ file: path.join(home, ".cursor", "mcp.json"), key: "mcpServers" }],
        outranking: [{ file: path.join(cwd, ".cursor", "mcp.json"), key: "mcpServers" }],
      };
    case "opencode": {
      const configDir = path.join(env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config"), "opencode");
      return {
        own: ["opencode.json", "opencode.jsonc"].map((file) => ({ file: path.join(configDir, file), key: "mcp" })),
        outranking: ["opencode.json", "opencode.jsonc", path.join(".opencode", "opencode.json")]
          .map((file) => ({ file: path.join(cwd, file), key: "mcp" })),
      };
    }
    default:
      return null;
  }
}

/** A plain command entry in this provider's shape, or null. */
function providerStdio(provider: string, server: unknown): StdioCandidate | null {
  if (!isRecord(server) || server.enabled === false) return null;
  if (provider === "opencode") {
    if (server.type !== "local" || !Array.isArray(server.command)) return null;
    if (Object.keys(server).some((key) => !["type", "command", "enabled"].includes(key))) return null;
    const [command, ...args] = server.command;
    return typeof command === "string" && args.every((arg) => typeof arg === "string") ? { command, args: args as string[] } : null;
  }
  if (typeof server.command !== "string") return null;
  if (Object.keys(server).some((key) => !["type", "command", "args", "tools"].includes(key))) return null;
  // The replacement carries no `tools`, which means "all": only an entry that
  // already allows all can be replaced without widening it.
  if (server.tools !== undefined && !(Array.isArray(server.tools) && server.tools.length === 1 && server.tools[0] === "*")) return null;
  const args = stringArray(server.args);
  if (!args || args.some((arg) => arg.includes("${")) || server.command.includes("${")) return null;
  return { command: server.command, args };
}

function providerCandidates(provider: string, cwd: string, env: NodeJS.ProcessEnv, skipNames: ReadonlySet<string>) {
  const sources = providerSources(provider, cwd, env);
  if (!sources) return [];
  const skip = new Set(skipNames);
  for (const source of sources.outranking) {
    for (const name of Object.keys(sourceTable(source) ?? {})) skip.add(name);
  }
  const candidates: Array<{ name: string; stdio: StdioCandidate }> = [];
  for (const source of sources.own) {
    for (const [name, server] of Object.entries(sourceTable(source) ?? {})) {
      if (skip.has(name) || candidates.some((candidate) => candidate.name === name)) continue;
      const stdio = providerStdio(provider, server);
      if (stdio) candidates.push({ name, stdio });
    }
  }
  return candidates;
}

export async function prepareProviderUserNpxDirect(
  launcher: NpxDirectLauncher,
  args: { provider: string; cwd: string; env?: NodeJS.ProcessEnv },
): Promise<void> {
  const env = args.env ?? process.env;
  await launcher.prepare(providerCandidates(args.provider, args.cwd, env, new Set()).map((candidate) => candidate.stdio), { cwd: args.cwd, env });
}

/** The user's own `npx` servers for a Copilot, Cursor or OpenCode launch, re-pointed; empty for other providers. */
export function providerUserNpxDirectServers(
  launcher: NpxDirectLauncher,
  args: { provider: string; cwd: string; env?: NodeJS.ProcessEnv; skipNames?: ReadonlySet<string> },
): Record<string, { type: "stdio"; command: string; args: string[]; env: Record<string, string> }> {
  const env = args.env ?? process.env;
  const servers: Record<string, { type: "stdio"; command: string; args: string[]; env: Record<string, string> }> = {};
  for (const { name, stdio } of providerCandidates(args.provider, args.cwd, env, args.skipNames ?? new Set())) {
    const resolved = direct(launcher, stdio, args.cwd, env);
    if (resolved) servers[name] = { type: "stdio", ...resolved };
  }
  return servers;
}
