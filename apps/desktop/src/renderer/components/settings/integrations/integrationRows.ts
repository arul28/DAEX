/**
 * Pure row-building and filtering model for Settings › Integrations ("Connect apps").
 *
 * Keeps row assembly, status derivation, and scope subtitles out of the React
 * component so `IntegrationsHome.tsx` stays focused on layout and interaction.
 */

import {
  COMPOSIO_CURATED_APPS,
  type ComposioCatalogEntry,
  type ComposioConnectionRecord,
  type ComposioCuratedCategory,
} from "../../../../shared/composioConnections";
import {
  MCP_CATALOGUE,
  matchMcpCatalogue,
  type McpCatalogueEntry,
} from "../../../../shared/mcpCatalogue";
import { mcpRegistryState, type McpRegistryServer } from "../../../../shared/mcpRegistry";
import {
  MAC_APP_IDS,
  MAC_APPS_META,
  macAppNeedsAttention,
  type MacAppId,
} from "../../../../shared/types/macAppsIntegration";
import {
  DEFAULT_PROJECTS_SCOPE,
  DEFAULT_WHERE_SCOPE,
  formatProjectsLabel,
  formatWhereLabel,
  isScopeRestricted,
  normalizeProjectsScope,
  normalizeWhereScope,
  projectsAllowsProject,
  whereAllowsMachine,
  type ProjectsScope,
  type WhereScope,
} from "../../../../shared/whereScope";
import { mcpCatalogueAnchor, settingsEntryById } from "../settingsManifest";
import type { McpRegistryApi } from "../mcp/useMcpRegistry";
import { MCP_STATUS_RANK, mcpServerStatus, mcpServerStatusView, mcpStatusWantsSignIn } from "../mcp/mcpServerStatus";
import { integrationBrand, type IntegrationId } from "./integrationBrand";
import type { IntegrationTone } from "./IntegrationChrome";
import type { IntegrationsPageId } from "./IntegrationsHome";
import type { AllMacAppsState } from "./useAllMacApps";
import type { IntegrationScopesState } from "./useIntegrationScopes";

export type IntegrationSummary = {
  tone: IntegrationTone;
  label: string;
};

export type CategoryTabId =
  | "popular"
  | "all"
  | "mac"
  | "connected"
  | "google"
  | "microsoft"
  | "communication"
  | "social"
  | "productivity"
  | "dev"
  | "data"
  | "design"
  | "crm"
  | "finance";

export const CATEGORY_LABELS: Record<CategoryTabId, string> = {
  popular: "Popular",
  all: "All",
  connected: "Connected",
  mac: "Apple apps",
  communication: "Communication",
  productivity: "Productivity",
  dev: "Developer tools",
  google: "Google",
  microsoft: "Microsoft",
  social: "Social",
  design: "Design & files",
  data: "Data",
  crm: "CRM & marketing",
  finance: "Finance",
};

export const PRIMARY_TABS: readonly CategoryTabId[] = ["popular", "all", "mac", "communication", "productivity", "dev"];
export const MORE_TABS: readonly CategoryTabId[] = ["google", "microsoft", "social", "design", "data", "crm", "finance"];
export const GROUP_ORDER: readonly CategoryTabId[] = ["mac", "communication", "productivity", "dev", ...MORE_TABS];

/** Each built-in integration's row: its line, its tab, and whether it follows the open project. */
export const BUILT_IN_ROWS: Record<IntegrationId, { description: string; category: CategoryTabId; popular: boolean; perProject: boolean }> = {
  github: { description: "PRs, reviews, checks, and repository issues.", category: "dev", popular: true, perProject: false },
  linear: { description: "Issues, projects, and lane links.", category: "productivity", popular: true, perProject: true },
  jira: { description: "Jira Cloud issues tied to your projects.", category: "productivity", popular: false, perProject: true },
  appstore: { description: "TestFlight, App Store releases, and signing.", category: "mac", popular: true, perProject: false },
};

const POPULAR_VENDOR_IDS = new Set([
  "notion",
  "stripe",
  "sentry",
  "supabase",
  "posthog",
  "cloudflare",
  "trello",
  "neon",
  "playwright",
]);

export function mapMcpCategory(category: McpCatalogueEntry["category"]): CategoryTabId {
  switch (category) {
    case "dev":
    case "observability":
    case "browser":
    case "reference":
      return "dev";
    case "data":
    case "search":
      return "data";
    case "design":
      return "design";
    case "payments":
      return "finance";
    case "docs":
    case "productivity":
    default:
      return "productivity";
  }
}

export function matchesIntegrationQuery(query: string, ...fields: Array<string | undefined>): boolean {
  if (!query) return true;
  return fields.some((field) => field?.toLowerCase().includes(query));
}

/**
 * `on`: set up and switched on, but not something DAEX can test (a command
 * server, or a list read from the web where nothing is checked). Shown
 * without a check mark: only a real handshake earns "Connected".
 */
export type RowStatusKind = "connected" | "attention" | "waiting" | "unavailable" | "on" | "off" | "idle";

export type UnifiedRowIcon =
  | { kind: "builtin"; id: IntegrationId }
  | { kind: "mac"; id: MacAppId }
  | { kind: "composio"; slug: string; name: string }
  | { kind: "vendor"; entry?: McpCatalogueEntry; server?: McpRegistryServer };

export type UnifiedRow = {
  key: string;
  kind: "builtin" | "mac" | "composio" | "vendor";
  name: string;
  description: string;
  category: CategoryTabId;
  popular: boolean;
  statusKind: RowStatusKind;
  statusLabel?: string;
  /** True when this connection is active on this computer + currently open project (for the Connected "Here" filter). */
  activeHere: boolean;
  anchor?: string;
  testId?: string;
  icon: UnifiedRowIcon;
  target: { page: IntegrationsPageId; server?: string } | null;
  disabled?: boolean;
  /** A registry server the person can sign in to from the grid, with its own Sign in button. */
  signIn?: McpRegistryServer;
};

/** Summarize the narrowest non-default scope of one or more accounts for a quiet 2nd line on a row. */
export function summarizeAccountsSubtitle(
  items: ReadonlyArray<{ label: string; where: WhereScope; projects: ProjectsScope }>,
  scopes: IntegrationScopesState,
): string | null {
  if (items.length === 0) return null;
  if (items.length > 1) {
    const names = items.map((item) => item.label.trim()).filter(Boolean);
    if (names.length > 0) return [...new Set(names)].slice(0, 3).join(" · ");
    return `${items.length} accounts`;
  }
  const only = items[0]!;
  if (!isScopeRestricted(only.where, only.projects)) return null;
  const parts: string[] = [];
  if (only.projects.mode !== "all" || only.projects.personalChats === false) {
    parts.push(formatProjectsLabel(only.projects, scopes.projects));
  }
  if (only.where.mode !== "everywhere" && (only.where.mode === "only" || only.where.machines.length > 0)) {
    parts.push(formatWhereLabel(only.where, scopes.machines));
  }
  return parts.join(" · ") || null;
}

export function isScopeActiveHere(
  where: WhereScope,
  projects: ProjectsScope,
  scopes: IntegrationScopesState,
): boolean {
  if (!scopes.thisMachineKey) return false;
  const machineOk = whereAllowsMachine(where, scopes.thisMachineKey, false, scopes.thisComputerKeptSeparate);
  if (!machineOk) return false;
  if (scopes.currentProjectKeys.length > 0) {
    return projectsAllowsProject(projects, scopes.currentProjectKeys, false);
  }
  return true;
}

export type BuildUnifiedRowsArgs = {
  integrations: readonly IntegrationId[];
  summaries: Record<IntegrationId, IntegrationSummary>;
  showMacTab: boolean;
  macApps: AllMacAppsState;
  composioBySlug: ReadonlyMap<string, readonly ComposioConnectionRecord[]>;
  remoteCatalog: readonly ComposioCatalogEntry[];
  searching: boolean;
  vendorServersByEntry: ReadonlyMap<string, readonly McpRegistryServer[]>;
  isWeb: boolean;
  servers: readonly McpRegistryServer[];
  registry: Pick<McpRegistryApi, "phase" | "check" | "off" | "connections" | "checking" | "context">;
  scopes: IntegrationScopesState;
};

/** The grid's status for one or more registry servers that are on, from what this computer checked. */
function registryRowStatus(
  enabled: readonly McpRegistryServer[],
  registry: Pick<McpRegistryApi, "phase" | "check" | "connections" | "checking">,
  isWeb: boolean,
): { statusKind: RowStatusKind; statusLabel?: string; signIn?: McpRegistryServer } {
  if (!enabled.length) return { statusKind: "idle" };
  // The web client checks nothing; it can only say the server is set up.
  if (isWeb) return { statusKind: "on", statusLabel: "On your computers" };
  const statuses = enabled
    .map((server) => ({ server, status: mcpServerStatus(server, registry) }))
    .sort((a, b) => MCP_STATUS_RANK[a.status.kind] - MCP_STATUS_RANK[b.status.kind]);
  const [first] = statuses;
  if (!first) return { statusKind: "idle" };
  const worst = first.status;
  // When several accounts are available, the account page names each one.
  const signIn = statuses.length === 1 && mcpStatusWantsSignIn(worst) ? first.server : undefined;
  const many = enabled.length > 1 ? `${enabled.length} accounts` : null;
  switch (worst.kind) {
    case "connected":
      return { statusKind: "connected", statusLabel: many ?? "Connected" };
    case "on":
      return { statusKind: "on", statusLabel: many ?? "On" };
    case "checking":
      return { statusKind: "waiting", statusLabel: "Checking…" };
    default:
      return { statusKind: "attention", statusLabel: mcpServerStatusView(worst).label, signIn };
  }
}

export function buildUnifiedIntegrationRows({
  integrations,
  summaries,
  showMacTab,
  macApps,
  composioBySlug,
  remoteCatalog,
  searching,
  vendorServersByEntry,
  isWeb,
  servers,
  registry,
  scopes,
}: BuildUnifiedRowsArgs): UnifiedRow[] {
  const rows: UnifiedRow[] = [];

  // 1. Built into DAEX (GitHub, Linear, Jira, App Store Connect)
  for (const id of integrations) {
    const summary = summaries[id];
    const statusKind: RowStatusKind = summary.tone === "warn"
      ? "attention"
      : summary.tone === "ok"
        ? "connected"
        : "idle";
    const meta = BUILT_IN_ROWS[id];
    const subtitle = statusKind === "connected"
      && meta.perProject
      && scopes.currentProject
      && !summary.label.toLowerCase().includes(scopes.currentProject.name.toLowerCase())
      ? `${summary.label} · ${scopes.currentProject.name}`
      : statusKind === "connected" && summary.label !== "Connected"
        ? summary.label
        : meta.description;
    rows.push({
      key: `builtin:${id}`,
      kind: "builtin",
      name: integrationBrand(id).label,
      description: subtitle,
      category: meta.category,
      popular: meta.popular,
      statusKind,
      statusLabel: statusKind === "attention" ? "Needs attention" : statusKind === "connected" ? "Connected" : undefined,
      activeHere: statusKind === "connected" || statusKind === "attention",
      anchor: settingsEntryById(`integrations.${id}`)?.anchor,
      testId: `integration-tile-${id}`,
      icon: { kind: "builtin", id },
      target: { page: id },
    });
  }

  // 2. All 7 Mac native apps (shown whenever the account has >=1 Mac, on any OS)
  if (showMacTab) {
    const hostCount = macApps.hosts.length;
    const singleHost = hostCount === 1 ? macApps.hosts[0]! : null;
    const anyReadyHost = macApps.hosts.some((h) => h.phase === "ready");
    const anyUpdateHost = macApps.hosts.some((h) => h.phase === "needs_update");
    const allOffline = macApps.hosts.length > 0 && macApps.hosts.every((h) => h.phase === "offline");
    const allUnsupported = macApps.hosts.length > 0 && macApps.hosts.every((h) => h.phase === "unsupported");

    for (const id of MAC_APP_IDS) {
      const meta = MAC_APPS_META[id];
      const connectedHosts = macApps.hosts.filter((h) => h.statuses.find((s) => s.id === id)?.connected);
      const attentionHosts = connectedHosts.filter((h) => macAppNeedsAttention(h.statuses.find((s) => s.id === id)));
      const statusKind: RowStatusKind = attentionHosts.length > 0
        ? "attention"
        : connectedHosts.length > 0
          ? "connected"
          : !anyReadyHost && (anyUpdateHost || allOffline || allUnsupported)
            ? "unavailable"
            : "idle";

      let description = meta.description;
      if (attentionHosts.length > 0) {
        description = `Needs attention on ${attentionHosts[0]!.name}`;
      } else if (connectedHosts.length === 1) {
        const host = connectedHosts[0]!;
        description = host.isThisMachine ? "On this Mac" : `On ${host.name}`;
      } else if (connectedHosts.length > 1) {
        description = `On ${connectedHosts.length} Macs (${connectedHosts.map((h) => h.name).slice(0, 2).join(", ")})`;
      } else if (!anyReadyHost && anyUpdateHost && singleHost) {
        description = `${singleHost.name} needs an update`;
      } else if (!anyReadyHost && allOffline && singleHost) {
        description = `${singleHost.name} is offline`;
      } else if (singleHost && !singleHost.isThisMachine && searching) {
        description = `Set up on ${singleHost.name}`;
      } else if (hostCount > 1) {
        description = `Set up on ${hostCount} Macs`;
      }

      const statusLabel = attentionHosts.length > 0
        ? "Needs attention"
        : connectedHosts.length > 1
          ? `${connectedHosts.length} Macs`
          : connectedHosts.length === 1
            ? (connectedHosts[0]!.isThisMachine ? "On this Mac" : `On ${connectedHosts[0]!.name}`)
            : !anyReadyHost && anyUpdateHost
              ? "Update needed"
              : !anyReadyHost && allOffline
                ? "Offline"
                : !anyReadyHost && allUnsupported
                  ? "On your Mac"
                  : undefined;

      rows.push({
        key: `mac:${id}`,
        kind: "mac",
        name: meta.name,
        description,
        category: "mac",
        popular: id === "messages" || id === "contacts",
        statusKind,
        statusLabel,
        activeHere: connectedHosts.some((h) => h.isThisMachine),
        testId: `integration-mac-${id}`,
        icon: { kind: "mac", id },
        target: { page: `mac-${id}` },
      });
    }
  }

  // Helper for Composio rows (curated + remote catalog)
  const buildComposioRow = (
    slug: string,
    name: string,
    defaultDesc: string,
    category: CategoryTabId,
    popular: boolean,
  ): UnifiedRow => {
    const list = composioBySlug.get(slug) ?? [];
    const active = list.filter((c) => c.status === "active");
    const problem = list.filter((c) => c.status === "expired" || c.status === "error");
    const waiting = list.filter((c) => c.status === "initializing");

    const statusKind: RowStatusKind = problem.length > 0
      ? "attention"
      : active.length > 0
        ? "connected"
        : waiting.length > 0
          ? "waiting"
          : "idle";

    const statusLabel = statusKind === "attention"
      ? "Needs attention"
      : statusKind === "waiting"
        ? "Waiting…"
        : active.length > 1
          ? `${active.length} accounts`
          : active.length === 1
            ? "Connected"
            : undefined;

    const scopeSubtitle = active.length > 0
      ? summarizeAccountsSubtitle(
          active.map((c) => ({
            label: c.label || c.accountHint || "",
            where: normalizeWhereScope(c.where),
            projects: normalizeProjectsScope(c.projects),
          })),
          scopes,
        )
      : null;

    const activeHere = active.some((c) =>
      isScopeActiveHere(normalizeWhereScope(c.where), normalizeProjectsScope(c.projects), scopes),
    );

    return {
      key: `composio:${slug}`,
      kind: "composio",
      name,
      description: scopeSubtitle ?? defaultDesc,
      category,
      popular,
      statusKind,
      statusLabel,
      activeHere,
      testId: `integrations-app-${slug}`,
      icon: { kind: "composio", slug, name },
      target: { page: `app-${slug}` },
    };
  };

  // 3. Curated ~65 plug-and-play Composio OAuth apps
  const curatedSlugs = new Set<string>();
  for (const app of COMPOSIO_CURATED_APPS) {
    curatedSlugs.add(app.slug);
    rows.push(buildComposioRow(app.slug, app.name, app.description, app.category as ComposioCuratedCategory, Boolean(app.popular)));
  }

  // 3b. Extra Composio apps from live catalog (shown on search or if connected)
  for (const item of remoteCatalog) {
    if (curatedSlugs.has(item.slug)) continue;
    const list = composioBySlug.get(item.slug) ?? [];
    if (!searching && list.length === 0) continue;
    rows.push(buildComposioRow(item.slug, item.name, item.description || `Connect your ${item.name} account.`, "productivity", false));
  }

  // Use the same selection as chat launch, before ranking account health.
  const activeMcp = (server: McpRegistryServer) => mcpRegistryState(server, registry.off, {
    machineKey: registry.context.machineKey ?? scopes.thisMachineKey,
    isCloud: registry.context.isCloud,
    projectKeys: registry.context.projectKeys ?? scopes.currentProjectKeys,
    projectAccess: registry.context.projectAccess,
  }) === "on";
  const mcpStatus = (all: readonly McpRegistryServer[], here: readonly McpRegistryServer[]): ReturnType<typeof registryRowStatus> => {
    // Web can't test this computer's access, so it goes by the account switch.
    const shown = isWeb ? all.filter((s) => s.enabled) : here;
    if (shown.length || !all.length) return registryRowStatus(shown, registry, isWeb);
    // Keep saved connections discoverable without counting disabled ones as ready.
    return all.some((s) => s.enabled)
      ? { statusKind: "on", statusLabel: "Off here" }
      : { statusKind: "off", statusLabel: "Turned off" };
  };

  // 4. Direct vendor connections (Sentry, Supabase, Stripe, Notion, Trello, …)
  for (const entry of MCP_CATALOGUE) {
    if (entry.native) continue;
    const list = vendorServersByEntry.get(entry.id) ?? [];
    if (isWeb && list.length === 0) continue;

    const enabledList = list.filter(activeMcp);
    const { statusKind, statusLabel, signIn } = mcpStatus(list, enabledList);

    const scopeSubtitle = enabledList.length > 0
      ? summarizeAccountsSubtitle(
          enabledList.map((s) => ({
            label: s.label || (s.name === entry.id ? "" : s.name),
            where: normalizeWhereScope(s.where ?? DEFAULT_WHERE_SCOPE),
            projects: normalizeProjectsScope(s.projects ?? DEFAULT_PROJECTS_SCOPE),
          })),
          scopes,
        )
      : null;

    const activeHere = enabledList.length > 0;
    const [only] = enabledList;
    const hereName = list.length > 1 && enabledList.length === 1 && only
      ? `Here · ${only.label || only.name}` : null;

    rows.push({
      key: `vendor:${entry.id}`,
      kind: "vendor",
      name: entry.name,
      description: hereName ?? scopeSubtitle ?? (isWeb && enabledList.length > 0 ? "Managed on your computers" : entry.description),
      category: mapMcpCategory(entry.category),
      popular: POPULAR_VENDOR_IDS.has(entry.id),
      statusKind,
      statusLabel,
      activeHere,
      anchor: mcpCatalogueAnchor(entry.id),
      testId: `integrations-catalogue-${entry.id}`,
      icon: { kind: "vendor", entry },
      target: { page: `vendor-${entry.id}` },
      signIn,
    });
  }

  // 5. Custom user-added servers not in the catalogue
  for (const server of servers) {
    const catalogue = matchMcpCatalogue(server);
    if (catalogue && !catalogue.native) continue;
    const where = normalizeWhereScope(server.where ?? DEFAULT_WHERE_SCOPE);
    const projects = normalizeProjectsScope(server.projects ?? DEFAULT_PROJECTS_SCOPE);
    const activeHere = activeMcp(server);
    const { statusKind, statusLabel, signIn } = mcpStatus([server], activeHere ? [server] : []);
    const scopeSubtitle = server.enabled
      ? summarizeAccountsSubtitle([{ label: server.label || server.name, where, projects }], scopes)
      : null;
    rows.push({
      key: `custom:${server.name}`,
      kind: "vendor",
      name: server.label || server.name,
      description: scopeSubtitle ?? (isWeb ? "Managed on your computers" : "Custom connector"),
      category: "dev",
      popular: false,
      statusKind,
      statusLabel,
      signIn,
      activeHere,
      testId: `integrations-connected-mcp-${server.name}`,
      icon: { kind: "vendor", server },
      target: { page: `custom-${server.name}` },
    });
  }

  return rows;
}
