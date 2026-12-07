/**
 * What a chat's running agent was started with, per registry server: what
 * each server reaches and with which credential, and the names the provider
 * knows them by. The chat service keeps one record per runtime and compares
 * it with the registry now (the "Refresh chat" and "needs sign-in" chips).
 * Values stay in memory; a credential is only a short fingerprint.
 */

import { createHash } from "node:crypto";

import type { CallerMcpServers } from "../../../shared/callerMcpServers";
import { isMcpAuthHeaderName } from "../../../shared/mcpRegistry";

export type McpLaunchTarget = {
  /** Compares equal exactly when the server reaches the same place with the same credential. */
  key: string;
  /** A remote server's URL; null for a command server. */
  url: string | null;
  /** A fingerprint of the credential headers it carries; null for none. */
  credential: string | null;
};

function credentialFingerprint(headers: Readonly<Record<string, string>> | undefined): string | null {
  const credentials = Object.entries(headers ?? {})
    .filter(([name]) => isMcpAuthHeaderName(name))
    .sort(([a], [b]) => a.localeCompare(b));
  return credentials.length ? createHash("sha256").update(JSON.stringify(credentials)).digest("hex").slice(0, 16) : null;
}

/**
 * What a registry server reaches (its URL, or its command line), never its
 * env or header values. A sign-in, or a new token after one was refused,
 * changes the key, so the chat picks it up.
 */
export function mcpLaunchTarget(server: CallerMcpServers[string]): McpLaunchTarget {
  if (server.type === "stdio") {
    return { key: JSON.stringify([server.type, server.command, server.args ?? []]), url: null, credential: null };
  }
  const credential = credentialFingerprint(server.headers);
  return { key: JSON.stringify([server.type, server.url, credential]), url: server.url, credential };
}

/**
 * The registry server a tool result came from: by the server name the
 * provider reports, else by the `mcp__<name>__` tool prefix. `knownAs` maps
 * the names the provider runs servers under (a registry name, or the user's
 * own name Claude runs a registry server under) to registry names.
 */
export function registryServerOfTool(
  knownAs: ReadonlyMap<string, string>,
  call: { tool: string; mcp?: { server?: string } | null },
): string | null {
  const named = call.mcp?.server;
  if (named && knownAs.has(named)) return knownAs.get(named)!;
  for (const [name, registryName] of knownAs) {
    if (call.tool.startsWith(`mcp__${name}__`)) return registryName;
  }
  return null;
}
