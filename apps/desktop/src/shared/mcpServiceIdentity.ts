import { MCP_CATALOGUE_TARGETS } from "./mcpCatalogueTargets.generated";
import { normalizedUrl, runnerPackage } from "./mcpCatalogueTarget";
import type { McpRegistryServer } from "./mcpRegistry";

type Identity = { id: string; native: boolean; oauth: boolean };
const byId = new Map<string, Identity>();
const byTarget = new Map<string, Identity>();
for (const [id, target, native, oauth] of MCP_CATALOGUE_TARGETS) {
  const identity = { id, native, oauth };
  byId.set(id, identity);
  if (target && !byTarget.has(target)) byTarget.set(target, identity);
}

/** Keep brand assets and form definitions out of the launch path. Matching a
 * service answers only how to group accounts, never which credentials to use. */
export function mcpCatalogueIdentity(
  server: Pick<McpRegistryServer, "transport" | "url" | "command" | "args" | "catalogueId">,
): Identity | null {
  const known = server.catalogueId && byId.get(server.catalogueId.trim().toLowerCase());
  if (known) return known;
  const target = server.transport === "stdio" ? runnerPackage(server.command, server.args) : normalizedUrl(server.url);
  return target ? byTarget.get(target) ?? null : null;
}
