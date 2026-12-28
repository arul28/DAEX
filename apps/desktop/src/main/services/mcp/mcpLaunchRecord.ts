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

/** The exact registration and account at launch. Kept outside provider configs. */
export type McpLaunchBinding = {
  accountUserId: string | null;
  /** Older registrations are identified by their tool name until removed. */
  connectionId?: string;
};

export type McpLaunchTarget = {
  binding?: McpLaunchBinding;
  /** Compares the registration, destination and credential fingerprint. */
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
export function mcpLaunchTarget(server: CallerMcpServers[string], binding?: McpLaunchBinding): McpLaunchTarget {
  if (server.type === "stdio") {
    return { binding, key: JSON.stringify([binding, server.type, server.command, server.args ?? []]), url: null, credential: null };
  }
  const credential = credentialFingerprint(server.headers);
  return { binding, key: JSON.stringify([binding, server.type, server.url, credential]), url: server.url, credential };
}

/** What one runtime of a chat was started with. */
export type McpLaunchRecord = {
  /** The runtime epoch it was read in: a teardown bumps it, and the next launch records afresh. */
  epoch: number;
  targets: ReadonlyMap<string, McpLaunchTarget>;
  /** The ones ADE handed to the provider (not left to its own config): what a removal takes away on refresh. */
  passed: ReadonlySet<string>;
  /**
   * The provider's own servers it was kept from starting, because the registry
   * had them off here: switching one back on is a change too.
   */
  blocked: ReadonlySet<string>;
  /** The provider's own servers its config had turned off: it started none of them either way. */
  disabled: ReadonlySet<string>;
  /**
   * The names the provider runs registry servers under: each registry name,
   * and the user's own name where Claude runs a registry server in place of
   * the user's copy (`producthunt` for the registry's `ProductHunt`).
   */
  knownAs: ReadonlyMap<string, string>;
};

export function mcpLaunchRecord(
  epoch: number,
  servers: CallerMcpServers,
  passed: Iterable<string>,
  native: { blocked?: Iterable<string>; disabled?: Iterable<string>; bindings?: ReadonlyMap<string, McpLaunchBinding> } = {},
): McpLaunchRecord {
  return {
    epoch,
    targets: new Map(Object.entries(servers).map(([name, server]) => [name, mcpLaunchTarget(server, native.bindings?.get(name))])),
    passed: new Set(passed),
    blocked: new Set(native.blocked),
    disabled: new Set(native.disabled),
    knownAs: new Map(Object.keys(servers).map((name) => [name, name])),
  };
}

/** Adds the user's names Claude runs registry servers under (`chatUserMcp.applyClaude`'s stand-ins). */
export function withStandIns(record: McpLaunchRecord, standIns: ReadonlyMap<string, string>): McpLaunchRecord {
  return standIns.size ? { ...record, knownAs: new Map([...record.knownAs, ...standIns]) } : record;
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
  const direct = call.mcp?.server ? knownAs.get(call.mcp.server) : undefined;
  if (direct) return direct;
  for (const [name, registryName] of knownAs) {
    if (call.tool.startsWith(`mcp__${name}__`)) return registryName;
  }
  return null;
}
