/**
 * One registration path for Settings, imports and chat approval. Reserve a
 * disabled name before putting anything in its vault slot. Only the same
 * registration can complete or undo that reservation. A crashed setup stays
 * disabled, and becomes visible for removal once the sign-in window expires.
 */
import {
  addMcpRegistryServer,
  MCP_SERVERS_SETTING_KEY,
  normalizeMcpRegistry,
  normalizeMcpRegistryServer,
  type McpRegistryServer,
} from "./mcpRegistry";
import {
  mcpAccessRow,
  mcpConnectionId,
  mcpServiceKey,
  DEFAULT_MCP_PROJECT_ACCESS,
  normalizeMcpProjectAccess,
  readMcpProjectAccess,
  selectMcpAccounts,
  type McpAccessRow,
  type McpProjectAccess,
} from "./mcpProjectAccess";

export type McpAccountChoice = {
  projectKey: string;
  aliases?: readonly string[];
  unproven?: readonly string[];
  /** Other explicitly selected accounts. Empty replaces the current selection. */
  keep: string[];
  /** What the user was shown before deciding, including a proved alias. */
  previous: McpProjectAccess;
};

type RegistrationStore = {
  get: (row: McpAccessRow) => Promise<unknown>;
  /** Throws if the write failed, including an intervening edit. */
  set: (row: McpAccessRow, value: unknown, expectedValue: unknown) => Promise<void>;
  remove: (row: McpAccessRow, expectedValue: unknown) => Promise<void>;
};

const registryRow = { scope: "all", key: MCP_SERVERS_SETTING_KEY };
export const MCP_EDIT_CONFLICT = "Connections changed while you were editing. Review the latest settings and try again.";

export function isPendingMcpRegistration(server: McpRegistryServer): boolean {
  return !server.enabled && server.pendingSince != null && Date.now() - server.pendingSince < 6 * 60_000;
}

export function checkMcpSettingSize(value: unknown): void {
  // Same limit as the settings relay. Reject before changing credentials.
  if (JSON.stringify(value).length > 16_000) {
    throw new Error("These connections exceed the account settings limit. Reduce the configuration and try again.");
  }
}

export async function registerMcpConnection(args: {
  store: RegistrationStore;
  server: McpRegistryServer;
  /** The accounts shown when the caller decided to share or replace. */
  reviewedServers?: readonly McpRegistryServer[];
  /** A host-generated ID already bound to a pending approval card. */
  reservationId?: string;
  choice?: McpAccountChoice;
  /** Save credentials or authorize this name while it is still disabled. */
  prepare?: (server: McpRegistryServer) => Promise<void>;
  /** Only called with the name still reserved by this attempt. */
  discard?: (server: McpRegistryServer) => Promise<void>;
}): Promise<McpRegistryServer> {
  const { store, choice } = args;
  const server = { ...args.server, connectionId: args.reservationId ?? crypto.randomUUID() };
  const initial = await store.get(registryRow);
  const current = normalizeMcpRegistry(initial);
  const service = mcpServiceKey(server);
  // Other services can change without invalidating this choice. Count
  // in-flight registrations too, and recheck after the browser returns.
  const siblings = (servers: readonly McpRegistryServer[]) =>
    JSON.stringify(servers.filter((s) => mcpServiceKey(s) === service));
  const reviewed = siblings(args.reviewedServers ?? current);
  if (siblings(current) !== reviewed) throw new Error(MCP_EDIT_CONFLICT);
  const next = addMcpRegistryServer(current, server);
  if (typeof next === "string") throw new Error(next);
  checkMcpSettingSize(next);
  if (!args.prepare && !choice) {
    await store.set(registryRow, next, initial ?? null);
    return server;
  }

  const reserved = { ...server, enabled: false, pendingSince: Date.now() };
  const pending = [...current, reserved];
  checkMcpSettingSize(pending);
  await store.set(registryRow, pending, initial ?? null);

  const finish = async (activate: boolean) => {
    const raw = await store.get(registryRow);
    const latest = normalizeMcpRegistry(raw);
    const own = latest.find((item) => item.name === server.name);
    if (!own || JSON.stringify(own) !== JSON.stringify(normalizeMcpRegistryServer(reserved))) {
      throw new Error(MCP_EDIT_CONFLICT);
    }
    if (activate && siblings(latest.filter((item) => item !== own)) !== reviewed) {
      throw new Error(MCP_EDIT_CONFLICT);
    }
    if (!activate) await args.discard?.(server);
    await store.set(registryRow, activate
      ? latest.map((item) => item === own ? server : item)
      : latest.filter((item) => item !== own), raw);
  };

  let rollback: (() => Promise<void>) | undefined;
  try {
    await args.prepare?.(server);
    if (choice) {
      const row = mcpAccessRow(choice.projectKey);
      if (!row) throw new Error("Select a project that is on your account.");
      const raw = await store.get(row);
      // A reset while the card or browser was open invalidates the
      // old choice. Only a still-present inherited rule may replace it.
      let previous = normalizeMcpProjectAccess(raw);
      if (raw == null) {
        const aliases = choice.aliases ?? [];
        const unproven = choice.unproven ?? [];
        const inherited = new Map<string, unknown>();
        for (const key of [...aliases, ...unproven]) {
          const alias = mcpAccessRow(key);
          if (!alias) continue;
          const value = await store.get(alias);
          if (value != null) {
            inherited.set(`${alias.scope}\0${alias.key}`, value);
            break;
          }
        }
        previous = readMcpProjectAccess((scope, key) => inherited.get(`${scope}\0${key}`), aliases, unproven)
          ?? DEFAULT_MCP_PROJECT_ACCESS;
      }
      if (JSON.stringify(previous) !== JSON.stringify(choice.previous)) throw new Error(MCP_EDIT_CONFLICT);
      const access = selectMcpAccounts(previous, service, [...choice.keep, mcpConnectionId(server)]);
      checkMcpSettingSize(access);
      // A replacement must take effect before the new name can launch. If
      // interrupted here, the old account stays off rather than both working.
      await store.set(row, access, raw ?? null);
      // Inherited rules belong to the alias. Copying its effective value here
      // would mask later changes, especially while a rename is unconfirmed.
      rollback = () => raw == null ? store.remove(row, access) : store.set(row, raw, access);
    }
    await finish(true);
    return server;
  } catch (error) {
    // Never restore the old selection if the enabling write might have won.
    try {
      await finish(false);
      await rollback?.();
    } catch {
      throw new Error("Setup was interrupted. Check the connection and project access in Settings before retrying.", { cause: error });
    }
    throw error;
  }
}
