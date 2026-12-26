/**
 * The project side of direct MCP. A connection may be shared by default, but
 * "use Personal here" must survive a third account, a sign-out or a deletion.
 * Store just the person's choices, once per project, independently of secrets.
 */
import { mcpCatalogueIdentity } from "./mcpServiceIdentity";
import type { McpRegistryServer } from "./mcpRegistry";
import { isRecord } from "./guards";
import { normalizeProjectScopeKey, projectsAllowsProject } from "./whereScope";

export const MCP_PROJECT_ACCESS_KEY = "mcp.access";

export type McpProjectAccess = {
  version: 1;
  /** In only mode, new shared connections need an explicit selection. */
  mode: "all" | "only";
  /** Missing means follow the project rule, [] means off for this service. */
  selections: Record<string, string[]>;
};

export const DEFAULT_MCP_PROJECT_ACCESS: McpProjectAccess = { version: 1, mode: "all", selections: {} };

export type McpAccessRow = { scope: string; key: string };

/** Remote projects follow proved repository aliases. Local projects have no
 * remote scope, so use their account-directory machine and checkout identity. */
export function mcpAccessRow(projectKey: string): McpAccessRow | null {
  const normalized = normalizeProjectScopeKey(projectKey);
  if (normalized.startsWith("repo:") && normalized.length > 5) {
    return { scope: normalized, key: MCP_PROJECT_ACCESS_KEY };
  }
  const local = /^local:([a-z0-9_-]+):(project_[a-z0-9_-]+)$/.exec(normalized);
  return local ? { scope: "all", key: `${MCP_PROJECT_ACCESS_KEY}.${local[1]}.${local[2]}` } : null;
}

/** A name identifies a pre-migration connection. New registrations carry an
 * incarnation id so recreating a deleted tool name never restores old grants. */
export function mcpConnectionId(server: McpRegistryServer): string {
  return server.connectionId ?? `legacy:${server.name}`;
}

/** The choice follows the edited account, even when new credentials require
 * a fresh vault slot. Removing and adding an account always creates a new ID. */
export function mcpProjectAccountId(server: McpRegistryServer): string {
  return server.projectAccountId ?? mcpConnectionId(server);
}

/** Only the service is inferred from catalogue metadata. Never select an
 * account, a credential or a replacement by comparing endpoints. */
export function mcpServiceKey(server: McpRegistryServer): string {
  const entry = mcpCatalogueIdentity(server);
  return entry && !entry.native ? `vendor.${entry.id}` : `server.${server.groupId ?? server.name}`;
}

export function normalizeMcpProjectAccess(raw: unknown): McpProjectAccess {
  if (raw == null) return DEFAULT_MCP_PROJECT_ACCESS;
  // An unfamiliar rule is not consent to turn shared services back on.
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.selections)) {
    return { version: 1, mode: "only", selections: {} };
  }
  const selections: Record<string, string[]> = {};
  for (const [service, ids] of Object.entries(raw.selections)) {
    if (!/^(vendor|server)\.[a-z0-9_-]{1,64}$/i.test(service)) continue;
    selections[service] = Array.isArray(ids)
      ? [...new Set(ids.filter((id): id is string => typeof id === "string" && /^(legacy:)?[a-z0-9_-]{1,64}$/i.test(id)))]
      : [];
  }
  return { version: 1, mode: raw.mode === "all" ? "all" : "only", selections };
}

export function selectMcpAccounts(
  access: McpProjectAccess,
  service: string,
  ids: readonly string[] | null,
): McpProjectAccess {
  const selections = { ...access.selections };
  if (ids === null) delete selections[service];
  else selections[service] = [...new Set(ids)];
  return { ...access, selections };
}

/** Match the selection before checking machine, credentials or health. A
 * missing selection stays unavailable. No other account can take its place. */
export function mcpProjectAllowsConnection(
  server: McpRegistryServer,
  projectKeys: readonly string[] | undefined,
  access?: McpProjectAccess | null,
  isPersonalChat = false,
): boolean {
  if (server.projects && !projectsAllowsProject(server.projects, projectKeys, isPersonalChat)) return false;
  if (isPersonalChat || !access) return true;
  const choice = access.selections[mcpServiceKey(server)];
  if (choice) return choice.includes(mcpProjectAccountId(server));
  // Explicitly choosing "Only these projects" during setup is itself a grant.
  return access.mode === "all" || server.projects?.mode === "only";
}

/** Read a rule saved under the current address first, then proved aliases.
 * A stale alias may narrow access, but can never supply a new explicit grant. */
export function readMcpProjectAccess(
  get: (scope: string, key: string) => unknown,
  projectKeys: readonly string[],
  unproven: readonly string[] = [],
): McpProjectAccess | undefined {
  for (const key of projectKeys) {
    const row = mcpAccessRow(key);
    if (!row) continue;
    const raw = get(row.scope, row.key);
    if (raw != null) return normalizeMcpProjectAccess(raw);
  }
  for (const key of unproven) {
    const row = mcpAccessRow(key);
    if (!row) continue;
    const raw = get(row.scope, row.key);
    if (raw == null) continue;
    const prior = normalizeMcpProjectAccess(raw);
    return { ...prior, selections: Object.fromEntries(Object.keys(prior.selections).map((service) => [service, []])) };
  }
  return undefined;
}
