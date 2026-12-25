/**
 * `-c mcp_servers.<name>.enabled=false` for every server in the config.toml
 * files a Codex with this env reads in `cwd` (its `CODEX_HOME` and the
 * project's, `codexProjectConfigTexts`), for a Codex run that needs none of the
 * user's servers (a background utility, a fork, a voice call).
 *
 * `-c mcp_servers={}` does not do this: Codex merges an override table into
 * config.toml, so an empty one changes nothing and every server still starts
 * (measured on Codex 0.162: `codex exec` and `app-server` threads both
 * started `npx @playwright/mcp`). Servers a Codex plugin adds are not in the
 * files and still start.
 */

import os from "node:os";
import path from "node:path";

import { codexConfiguredMcpServerNames } from "../../../shared/callerMcpServers";
import { codexProjectConfigTexts, codexServerTransports, readText } from "./mcpProviderConfigScan";

/** The config home a Codex with this env reads: `CODEX_HOME`, else `~/.codex`. */
export function codexHomeDir(env: NodeJS.ProcessEnv | Record<string, string | undefined>): string {
  return env.CODEX_HOME?.trim() ? path.resolve(env.CODEX_HOME.trim()) : path.join(os.homedir(), ".codex");
}

/**
 * Every server in the config.toml files a Codex with this home reads in `cwd`,
 * with what to say beside `enabled=false` to turn it off. Codex refuses to
 * start on an override that is only `enabled=false` for a server its config
 * does not have ("invalid transport"), and it does not have a project's
 * servers until the person trusts that project. So those name the command or
 * URL the project gives them; the home's own need nothing more (measured on
 * Codex 0.163). One whose command or URL cannot be read here gets the bare
 * override: Codex then refuses to start, which is safer than the server running.
 */
export function codexConfiguredMcpServers(codexHome: string, cwd?: string | null): Map<string, { command?: string; url?: string }> {
  const servers = new Map<string, { command?: string; url?: string }>();
  const home = readText(path.join(codexHome, "config.toml"));
  for (const name of home == null ? [] : codexConfiguredMcpServerNames(home)) servers.set(name, {});
  const ofHome = new Set(servers.keys());
  for (const project of codexProjectConfigTexts(cwd)) {
    const transports = codexServerTransports(project);
    for (const name of codexConfiguredMcpServerNames(project)) {
      // A nearer file may only switch a server that a folder above defines.
      if (!ofHome.has(name) && !Object.keys(servers.get(name) ?? {}).length) servers.set(name, transports.get(name) ?? {});
    }
  }
  return servers;
}

export function codexDisableConfiguredMcpArgs(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> | undefined,
  cwd?: string | null,
): string[] {
  const codexHome = env?.CODEX_HOME?.trim() || process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
  // A bare key where TOML allows one; otherwise a basic-string key. These are
  // argv entries handed straight to Codex's own executable, not a shell line.
  return [...codexConfiguredMcpServers(codexHome, cwd)].flatMap(([name, transport]) => {
    const table = `mcp_servers.${/^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name)}`;
    return [
      ...Object.entries(transport).flatMap(([key, value]) => ["-c", `${table}.${key}=${JSON.stringify(value)}`]),
      "-c", `${table}.enabled=false`,
    ];
  });
}
