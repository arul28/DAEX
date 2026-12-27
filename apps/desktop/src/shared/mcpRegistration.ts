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
  sameMcpServerTarget,
  type McpRegistryServer,
  type McpSecretField,
} from "./mcpRegistry";
import {
  mcpAccessRow,
  mcpProjectAccountId,
  mcpServiceKey,
  DEFAULT_MCP_PROJECT_ACCESS,
  normalizeMcpProjectAccess,
  readMcpProjectAccess,
  selectMcpAccounts,
  type McpAccessRow,
  type McpProjectAccess,
} from "./mcpProjectAccess";
import { mcpCatalogueIdentity } from "./mcpServiceIdentity";
import type { McpRegistryResult } from "./types/mcpRegistry";
import {
  MAX_MACHINES_IN_LIST, intersectWhereScopes, normalizeProjectsScope, normalizeWhereScope,
  type ProjectsScope, type WhereScope,
} from "./whereScope";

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
  // A template sets up a different account, with no previous project's grants.
  delete server.projectAccountId;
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
      const access = selectMcpAccounts(previous, service, [...choice.keep, mcpProjectAccountId(server)]);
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

type VaultOwner = { server: string; connectionId?: string };
type EnteredValue = { field: McpSecretField; name: string; value: string };
type CredentialWriter = {
  setSecret(args: VaultOwner & EnteredValue & { where: WhereScope | null }): Promise<McpRegistryResult<null>>;
  syncWhere(args: VaultOwner & { where: WhereScope | null }): Promise<McpRegistryResult<null>>;
  pruneSecrets(args: VaultOwner & { keep: McpRegistryServer | null }): Promise<McpRegistryResult<null>>;
};

async function requireVaultWrite(result: Promise<McpRegistryResult<null>>): Promise<void> {
  const answer = await result;
  if (!answer.ok) throw new Error(answer.message);
}

function sameWhereScope(left: WhereScope | null | undefined, right: WhereScope | null | undefined): boolean {
  const a = normalizeWhereScope(left);
  const b = normalizeWhereScope(right);
  if (a.mode !== b.mode || a.machines.length !== b.machines.length) return false;
  const sortedA = [...a.machines].sort();
  const sortedB = [...b.machines].sort();
  return sortedA.every((value, idx) => value === sortedB[idx]);
}

function sameProjectsScope(left: ProjectsScope | undefined, right: ProjectsScope | undefined): boolean {
  const a = normalizeProjectsScope(left);
  const b = normalizeProjectsScope(right);
  if (a.mode !== b.mode || a.personalChats !== b.personalChats || a.projects.length !== b.projects.length) return false;
  const sortedA = [...a.projects].sort();
  const sortedB = [...b.projects].sort();
  return sortedA.every((value, idx) => value === sortedB[idx]);
}

export const MCP_SERVICE_CHANGE = "This is a different service. Add a new connection to keep your current project settings.";
export const MCP_REENTER_VALUES = "Enter every value for this new destination or remove any fields you don’t need.";

/** Editing credentials requires the exact destination, even if an OAuth
 * provider would regard URLs with different trailing slashes as equivalent. */
export function mcpDestinationChanged(before: McpRegistryServer, after: McpRegistryServer): boolean {
  return after.transport === "stdio" ? !sameMcpServerTarget(before, after)
    : before.transport === "stdio" || before.url !== after.url;
}

/** A saved catalogue label is an identity hint. Compare the target itself
 * as well, or changing a named vendor's URL could retain the wrong grants. */
export function mcpDestinationEditError(
  previous: McpRegistryServer,
  server: McpRegistryServer,
  supplied: readonly string[],
): string | null {
  if (!mcpDestinationChanged(previous, server)) return null;
  const inferred = (item: McpRegistryServer) => mcpCatalogueIdentity({ ...item, catalogueId: undefined })?.id;
  if (inferred(previous) !== inferred(server) || mcpServiceKey(previous) !== mcpServiceKey(server)) {
    return MCP_SERVICE_CHANGE;
  }
  const fields = server.transport === "stdio" ? server.envNames : server.headerNames;
  return supplied.length && fields.some((name) => !supplied.includes(name)) ? MCP_REENTER_VALUES : null;
}

/** Save against the exact settings the editor opened. A different destination
 * must never see a mixture of the old and new credentials, even while a
 * second computer receives the vault and settings updates in either order. */
export async function editMcpConnection(args: {
  store: RegistrationStore;
  vault: CredentialWriter;
  original: McpRegistryServer;
  server: McpRegistryServer;
  secrets: readonly EnteredValue[];
}): Promise<void> {
  const { store, vault } = args;
  const raw = await store.get(registryRow);
  const current = normalizeMcpRegistry(raw);
  const previous = current.find((item) => item.name === args.server.name);
  if (!previous || JSON.stringify(previous) !== JSON.stringify(normalizeMcpRegistryServer(args.original))) {
    throw new Error(MCP_EDIT_CONFLICT);
  }

  const server = {
    ...args.server,
    connectionId: previous.connectionId,
    projectAccountId: previous.projectAccountId,
    groupId: previous.groupId,
    catalogueId: previous.catalogueId,
  };
  const service = mcpServiceKey(previous);
  const values = args.secrets.filter((item) => item.value.length);
  const editError = mcpDestinationEditError(previous, server, values.map((item) => item.name));
  if (editError) throw new Error(editError);
  if (server.label && server.label !== previous.label && current.some((other) =>
    other !== previous && mcpServiceKey(other) === service
    && (other.label || other.name).trim().toLowerCase() === server.label!.toLowerCase())) {
    throw new Error("Choose a different name for this account.");
  }

  const field = server.transport === "stdio" ? "env" : "header";
  const fields = field === "env" ? server.envNames : server.headerNames;
  if (values.some((entry) => entry.field !== field || !fields.includes(entry.name))) {
    throw new Error("Every entered credential must match a field on this server.");
  }
  const rotate = mcpDestinationChanged(previous, server) && values.length > 0;
  if (rotate) {
    server.projectAccountId = mcpProjectAccountId(previous);
    server.connectionId = crypto.randomUUID();
  }
  const next = current.map((entry) => entry === previous ? server : entry);
  checkMcpSettingSize(next);

  // Removed computers lose access before the edit. New ones get it only after
  // the conditional write. A refused edit can leave a narrower scope.
  const whereChanged = !sameWhereScope(previous.where, server.where);
  const before = whereChanged ? intersectWhereScopes(previous.where, server.where) : previous.where ?? null;
  if (before?.mode === "except" && before.machines.length > MAX_MACHINES_IN_LIST) {
    throw new Error("Too many excluded computers to update in one step. Pick specific computers instead.");
  }
  const oldSlot = { server: previous.name, connectionId: previous.connectionId };
  const slot = { server: server.name, connectionId: server.connectionId };
  if (whereChanged && !sameWhereScope(previous.where, before)) {
    await requireVaultWrite(vault.syncWhere({ ...oldSlot, where: before }));
  }

  const writeValues = async () => {
    for (const value of values) {
      await requireVaultWrite(vault.setSecret({ ...value, ...slot, where: before }));
    }
  };
  try {
    if (rotate) await writeValues();
    await store.set(registryRow, next, raw);
  } catch (error) {
    if (!rotate) throw error;
    // A lost response may mean the edit landed. Only delete an unused slot.
    const live = normalizeMcpRegistry(await store.get(registryRow));
    const saved = live.find((entry) => entry.connectionId === slot.connectionId);
    if (!saved) {
      await requireVaultWrite(vault.pruneSecrets({ ...slot, keep: null }));
      throw error;
    }
    if (JSON.stringify(saved) !== JSON.stringify(normalizeMcpRegistryServer(server))) throw error;
  }

  // In-place updates must wait for the comparison to succeed too. Otherwise
  // rejecting a stale edit would still replace a live account's values.
  if (!rotate && values.length) await writeValues();
  const fieldsChanged = JSON.stringify([server.headerNames, server.envNames])
    !== JSON.stringify([previous.headerNames, previous.envNames]);
  if (rotate) await requireVaultWrite(vault.pruneSecrets({ ...oldSlot, keep: null }));
  // Changing only projects or the label does not touch the vault. An unchanged
  // retry does reconcile a previously interrupted computer scope update.
  if (whereChanged || fieldsChanged || values.length || (sameProjectsScope(previous.projects, server.projects) && previous.label === server.label)) {
    await requireVaultWrite(vault.syncWhere({ ...slot, where: server.where ?? null }));
  }
  if (!rotate && fieldsChanged) await requireVaultWrite(vault.pruneSecrets({ ...slot, keep: server }));
}
