import React, { useCallback, useEffect, useRef } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { ModernPage, SettingsColumn } from "./primitives";
import { useMcpRegistry } from "./mcp/useMcpRegistry";
import { MCP_CATALOGUE_SETTINGS_INDEX } from "../../../shared/mcpCatalogueIndex";
import { Banner } from "../ui/notice";
import { isSettingsProviderId } from "./providers/providerLabels";
import { useHasActiveSignIn } from "./providers/signInTransport";
import { GeneralPage } from "./general/GeneralPage";
import {
  MachineRouted,
  MachineUnavailableNotice,
  machineRouteNeedsUpdate,
  machineSectionAvailable,
  routedPageFor,
  type MachineSectionKind,
  type PickableSectionKind,
  type SettingsMachinePage,
} from "./SettingsMachinesNav";
import type { MachineScopeLaterDomain } from "../../../shared/machineScope";
import { SettingsScopePill, WebSettingsSection } from "./WebScopePill";
import { settingsRouteFor } from "./settingsManifest";
import type { IntegrationsPageId } from "./integrations/IntegrationsHome";
import { useComposioConnections } from "./integrations/useComposioConnections";
import { useAllMacApps } from "./integrations/useAllMacApps";
import { mcpIntegrationScopes, useIntegrationScopes } from "./integrations/useIntegrationScopes";
import { MAC_APP_IDS, type MacAppId } from "../../../shared/types/macAppsIntegration";
import { isIntegrationId } from "./integrations/integrationBrand";

// Each non-default Settings tab loads on demand (wrapped in `startTransition`
// on tab switches so the previous tab stays painted with no blank flash).
// Keeping `ChatPage` (ChatAppearancePreview -> ChatMarkdown), `ProvidersSection`,
// `IntegrationsHome` (132 KB MCP catalogue), `LanesPage`, etc. lazy
// drops Settings -> General from ~2.5 MB+ of JS down to a fraction of that.
const AppearanceSection = React.lazy(() => import("./AppearanceSection").then((m) => ({ default: m.AppearanceSection })));
const RepairPage = React.lazy(() => import("./repair/RepairPage").then((m) => ({ default: m.RepairPage })));
const BrowserPage = React.lazy(() => import("./browser/BrowserPage").then((m) => ({ default: m.BrowserPage })));
const SimulatorsPage = React.lazy(() => import("./simulators/SimulatorsPage").then((m) => ({ default: m.SimulatorsPage })));
const AppleDevicesSection = React.lazy(() => import("./AppleDevicesSection").then((m) => ({ default: m.AppleDevicesSection })));
const AndroidDevicesSection = React.lazy(() => import("./AndroidDevicesSection").then((m) => ({ default: m.AndroidDevicesSection })));
const ChatPage = React.lazy(() => import("./chat/ChatPage").then((m) => ({ default: m.ChatPage })));
const VoiceSettingsSection = React.lazy(() => import("./VoiceSettingsSection").then((m) => ({ default: m.VoiceSettingsSection })));
const KeyboardPage = React.lazy(() => import("./keyboard/KeyboardPage").then((m) => ({ default: m.KeyboardPage })));
const BudgetCapSettings = React.lazy(() => import("./BudgetCapEditor").then((m) => ({ default: m.BudgetCapSettings })));
const AdeUsageSection = React.lazy(() => import("./AdeUsageSection").then((m) => ({ default: m.AdeUsageSection })));
const AdeMcpPage = React.lazy(() => import("./AdeMcpPage").then((m) => ({ default: m.AdeMcpPage })));
const SharingSettingsPage = React.lazy(() => import("../laneShare/SharingSettingsPage").then((m) => ({ default: m.SharingSettingsPage })));
const ProjectsSettingsPage = React.lazy(() => import("./projects/ProjectsSettingsPage").then((m) => ({ default: m.ProjectsSettingsPage })));
const CloudSection = React.lazy(() => import("./CloudSection").then((m) => ({ default: m.CloudSection })));
const NotificationsPage = React.lazy(() => import("./notifications/NotificationsPage").then((m) => ({ default: m.NotificationsPage })));
const McpServersSection = React.lazy(() => import("./mcp/McpServersSection").then((m) => ({ default: m.McpServersSection })));
const ProvidersSection = React.lazy(() => import("./ProvidersSection").then((m) => ({ default: m.ProvidersSection })));
const UnreachableProviderGrid = React.lazy(() => import("./providers/ProviderList").then((m) => ({ default: m.UnreachableProviderGrid })));
const AccountCloudProvidersPanel = React.lazy(() => import("./providers/cloud/AccountCloudProvidersPanel").then((m) => ({ default: m.AccountCloudProvidersPanel })));
const AccountApiConnections = React.lazy(() => import("./providers/connections/AccountApiConnections").then(m => ({ default: m.AccountApiConnections })));
const WebMcpServersCard = React.lazy(() => import("./WebAccountCloudCards").then((m) => ({ default: m.WebMcpServersCard })));
const WebSignInSharingCard = React.lazy(() => import("./WebAccountCloudCards").then((m) => ({ default: m.WebSignInSharingCard })));
const ProviderAccountsPanel = React.lazy(() => import("./providers/accounts/ProviderAccountsPanel").then((m) => ({ default: m.ProviderAccountsPanel })));
const PasswordsSection = React.lazy(() => import("./passwords/PasswordsSection").then((m) => ({ default: m.PasswordsSection })));
const MachinesPage = React.lazy(() => import("./machines/MachinesPage").then((m) => ({ default: m.MachinesPage })));
const DeletedArchivedPage = React.lazy(() => import("./lanes/DeletedArchivedPage").then((m) => ({ default: m.DeletedArchivedPage })));
const LanesPage = React.lazy(() => import("./lanes/LanesPage").then((m) => ({ default: m.LanesPage })));
const LanesAccountPage = React.lazy(() => import("./lanes/LanesPage").then((m) => ({ default: m.LanesAccountPage })));
const DiskSpacePage = React.lazy(() => import("./storage/DiskSpacePage").then((m) => ({ default: m.DiskSpacePage })));
const DesktopDiskSpacePage = React.lazy(() => import("./storage/DiskSpacePage").then((m) => ({ default: m.DesktopDiskSpacePage })));
const LocationPage = React.lazy(() => import("./location/LocationPage").then((m) => ({ default: m.LocationPage })));
const LocationAccountRows = React.lazy(() => import("./location/LocationPage").then((m) => ({ default: m.LocationAccountRows })));
const IntegrationsHome = React.lazy(() => import("./integrations/IntegrationsHome").then((m) => ({ default: m.IntegrationsHome })));
const ComposioAppPage = React.lazy(() => import("./integrations/ComposioAppPage").then((m) => ({ default: m.ComposioAppPage })));
const VendorMcpAppPageById = React.lazy(() => import("./integrations/VendorMcpAppPage").then((m) => ({ default: m.VendorMcpAppPageById })));
const CustomMcpAppPage = React.lazy(() => import("./integrations/CustomMcpAppPage").then((m) => ({ default: m.CustomMcpAppPage })));
const MacAppDetailPage = React.lazy(() => import("./integrations/MacAppDetailPage").then((m) => ({ default: m.MacAppDetailPage })));
const UnifiedGitHubPage = React.lazy(() => import("./integrations/UnifiedBuiltInPages").then((m) => ({ default: m.UnifiedGitHubPage })));
const AppStoreConnectSection = React.lazy(() => import("./AppStoreConnectSection").then((m) => ({ default: m.AppStoreConnectSection })));
const UnifiedProjectTrackerPage = React.lazy(() => import("./integrations/UnifiedBuiltInPages").then((m) => ({ default: m.UnifiedProjectTrackerPage })));
import { PROVIDER_COMPUTER_PARAM, openProviderOn, useProvidersPlace } from "./SettingsMachineScope";
import { NoProjectCopyNotice } from "./ProjectComputersNotice";
import { ProjectCopyBar, ProjectCopyScopeProvider, settingsCopyScope, useAccountProjectPage, useProjectCopyPage } from "./ProjectCopyScope";
import {
  SETTINGS_ENTRIES,
  SETTINGS_TAB_IDS,
  isEveryCopySettingsTab,
  isProjectSettingsTab,
  mcpCatalogueIdFromAnchor,
  sectionHasAvailableEntries,
  type SettingsTabId,
} from "./settingsManifest";
import { isWebClientMode } from "../../lib/webClientMode";
import { decodeSettingsHash } from "./settingsHash";
import { useAccountProvidersInSettings, useOwnComputerOnline } from "./useAccountProviders";
import { ADE_CLOUD_NAME } from "../remoteTargets/cloudBrand";
import "./integrations/integrationStyles";

/**
 * What each Settings tab renders: its sections as data (`TAB_SECTIONS`), the
 * Providers sub-view router, and `TabContent`, which lays a tab out for one
 * machine. The page around it (`app/SettingsPage.tsx`) owns the nav, search,
 * routing and the machine scope; this file decides nothing about them.
 */

/**
 * Every setting on a tab, unreachable ones included. `WebSettingsSection` needs
 * the full list to tell "this section has nowhere to write" apart from "this
 * section was handed no ids".
 */
function settingsEntryIdsForTab(tab: SettingsTabId): string[] {
  return SETTINGS_ENTRIES.filter((entry) => entry.tab === tab).map((entry) => entry.id);
}

// Re-exported: the settings page and older imports read it from here.
export { decodeSettingsHash } from "./settingsHash";

/** `#ai-provider-<id>` — the deeplink form of one provider's page. */
const PROVIDER_ANCHOR_PREFIX = "ai-provider-";

/** `#ai-harnesses` — the deeplink form of the harnesses page. */
const HARNESSES_ANCHOR = "ai-harnesses";

export function providerIdFromHash(hash: string): string | null {
  const raw = decodeSettingsHash(hash);
  if (!raw.startsWith(PROVIDER_ANCHOR_PREFIX)) return null;
  return raw.slice(PROVIDER_ANCHOR_PREFIX.length) || null;
}

/** Cloud links to the account-wide Providers page even before the first computer exists. */
function AdeCloudSettingsPage() {
  const navigate = useNavigate();
  const ownOnline = useOwnComputerOnline();
  const computed = useAccountProvidersInSettings() && !ownOnline;
  const hasActiveSignIn = useHasActiveSignIn();
  const lockedRef = useRef(computed);
  // Hold the account providers panel while a sign-in sheet is actively running so a brief own-computer reconnect cannot unmount it.
  if (!hasActiveSignIn) lockedRef.current = computed;
  const accountProviders = hasActiveSignIn ? lockedRef.current : computed;
  return (
    <SettingsColumn wide>
      <CloudSection />
      {accountProviders ? (
        <div className="mt-8">
          <button className="kit-btn" type="button" onClick={() => navigate(settingsRouteFor("agents.api-connections"))}>
            Manage providers and API keys
          </button>
        </div>
      ) : null}
      {accountProviders ? (
        <div className="mt-8 adecd-pair">
          <WebSignInSharingCard />
          <WebMcpServersCard />
        </div>
      ) : null}
    </SettingsColumn>
  );
}

/**
 * Agents & Models. One provider's page is a sub-view of this tab rather than a
 * route of its own: `?provider=<id>`, with `#ai-provider-<id>` accepted so the
 * manifest entry for each provider deeplinks straight to it. While a provider
 * is open the tab shows only that page — the budget cap below the provider
 * list is not part of the provider you drilled into. Dictation lives
 * on the chat tab; scheduled work lives on notifications.
 */
function AgentsTabContent({ machine }: { machine: SettingsMachinePage | null }) {
  const accountProviders = useAccountProvidersInSettings();
  const place = useProvidersPlace();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const requested = searchParams.get("provider")?.trim() || providerIdFromHash(location.hash);
  const providerId = requested && isSettingsProviderId(requested) ? requested : null;
  const harnessesOpen =
    searchParams.get("harnesses") === "1" || decodeSettingsHash(location.hash) === HARNESSES_ANCHOR;

  const handleProviderChange = useCallback((next: string | null) => {
    const nextParams = new URLSearchParams(searchParams);
    if (next) nextParams.set("provider", next);
    else nextParams.delete("provider");
    nextParams.delete("harnesses");
    // A tool picked in a computer's own list is the provider's one page with
    // that computer picked; Back returns to the list.
    const machine = nextParams.get("machine");
    if (next && place === "computer" && machine) {
      openProviderOn(nextParams, machine, "tools");
    } else {
      nextParams.delete("from");
      if (!next) nextParams.delete(PROVIDER_COMPUTER_PARAM);
    }
    navigate(
      {
        pathname: location.pathname,
        search: `?${nextParams.toString()}`,
        hash: next ? `#${PROVIDER_ANCHOR_PREFIX}${next}` : "",
      },
      { replace: true },
    );
  }, [location.pathname, navigate, place, searchParams]);

  const hasActiveSignIn = useHasActiveSignIn();
  const machineId = machine?.machineId ?? null;
  const machineOnline = Boolean(machine?.online);
  const mountedOnlineMachineIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (machineOnline && machineId) mountedOnlineMachineIdRef.current = machineId;
    else if (!machineId) mountedOnlineMachineIdRef.current = null;
  }, [machineId, machineOnline]);
  // One computer's providers are its "AI tools" everywhere else.
  const titles = [place === "computer" ? "AI tools" : "Providers"];
  const onMachine = (content: React.ReactNode) => {
    if (!machine) return content;
    const held = !machineOnline && hasActiveSignIn && mountedOnlineMachineIdRef.current === machineId;
    const reachable = machineSectionAvailable(AGENTS_TAB_KIND, machine) && (hasActiveSignIn || routedPageFor(machine) !== null);
    if (held || reachable) {
      return <MachineRouted page={machine} titles={titles} holdWhileActiveSignIn={hasActiveSignIn}>{content}</MachineRouted>;
    }
    return (
      <>
        <MachineUnavailableNotice machine={machine} unavailableTitles={titles} needsUpdate={machineRouteNeedsUpdate(machine)} />
        {providerId ? null : <UnreachableProviderGrid offline={!machineOnline} onOpen={handleProviderChange} />}
      </>
    );
  };

  // The account editor stays mounted across reconnects and opens directly
  // from both the provider tile and the model picker's Settings shortcut.
  if (decodeSettingsHash(location.hash) === "api-connections") {
    return <ModernPage><AccountApiConnections /></ModernPage>;
  }

  if (providerId === "claude") {
    return onMachine(<ProvidersSection providerParam={providerId} onProviderChange={handleProviderChange} />);
  }

  if (isWebClientMode()) {
    // One page whether or not a computer is connected. Only the URL picks what
    // it shows, so a reconnect can't swap out an open editor or sign-in.
    const codexOpen = providerId === "codex";
    return (
      <ModernPage>
        {codexOpen ? (
          <WebCodexAccounts connected={!accountProviders} onBack={() => handleProviderChange(null)} />
        ) : (
          <div id="ai-accounts" data-settings-anchor="ai-accounts">
            <AccountCloudProvidersPanel
              onOpenAccounts={accountProviders ? undefined : handleProviderChange}
              openCodeOnly={providerId === "opencode"}
              onOpenCode={() => handleProviderChange("opencode")}
            />
          </div>
        )}
      </ModernPage>
    );
  }

  if (providerId) {
    return (
      <>
        {providerId === "opencode" && <button className="kit-btn mb-4" type="button" onClick={() => navigate(settingsRouteFor("agents.api-connections"))}>Manage API keys</button>}
        {onMachine(<ProvidersSection providerParam={providerId} onProviderChange={handleProviderChange} />)}
      </>
    );
  }

  return (
    <ModernPage>
      {onMachine(
        <ProvidersSection
          providerParam={null}
          onProviderChange={handleProviderChange}
          // `#ai-harnesses` deeplinks scroll to the Custom section of this page.
          harnessesParam={harnessesOpen}
        />,
      )}
    </ModernPage>
  );
}

const MAC_PAGE_PREFIX = "mac-";
const COMPOSIO_PAGE_PREFIX = "app-";
const VENDOR_PAGE_PREFIX = "vendor-";
const CUSTOM_PAGE_PREFIX = "custom-";

function isMacAppPageId(value: string | null | undefined): value is `mac-${MacAppId}` {
  if (!value || !value.startsWith(MAC_PAGE_PREFIX)) return false;
  return (MAC_APP_IDS as readonly string[]).includes(value.slice(MAC_PAGE_PREFIX.length));
}

function isComposioAppPageId(value: string | null | undefined): value is `app-${string}` {
  return Boolean(value && value.startsWith(COMPOSIO_PAGE_PREFIX) && value.length > COMPOSIO_PAGE_PREFIX.length);
}

const VENDOR_MCP_IDS: ReadonlySet<string> = new Set(MCP_CATALOGUE_SETTINGS_INDEX.map(([id]) => id));

function isVendorMcpPageId(value: string | null | undefined): value is `vendor-${string}` {
  if (!value || !value.startsWith(VENDOR_PAGE_PREFIX) || value.length <= VENDOR_PAGE_PREFIX.length) return false;
  return VENDOR_MCP_IDS.has(value.slice(VENDOR_PAGE_PREFIX.length));
}

function isCustomMcpPageId(value: string | null | undefined): value is `custom-${string}` {
  return Boolean(value && value.startsWith(CUSTOM_PAGE_PREFIX) && value.length > CUSTOM_PAGE_PREFIX.length);
}

function IntegrationRoute({ children }: { children: React.ReactNode }) {
  return (
    <SettingsColumn wide>
      <div className="ade-ig-route">{children}</div>
    </SettingsColumn>
  );
}

function isIntegrationsPageId(value: string | null | undefined): value is IntegrationsPageId {
  return (
    value === "mcp"
    || isIntegrationId(value)
    || isMacAppPageId(value)
    || isComposioAppPageId(value)
    || isVendorMcpPageId(value)
    || isCustomMcpPageId(value)
  );
}

/**
 * The Integrations page a settings anchor or `#hash` deeplink belongs to:
 * exact app anchors (`app-<slug>`, `vendor-<id>`, `custom-<name>`, `mac-<id>`),
 * integration anchors (`github-connection`, `jira-projects`, `#github`), and `mcp`.
 */
export function integrationPageForAnchor(anchorOrHash: string): IntegrationsPageId | null {
  const decoded = decodeSettingsHash(anchorOrHash);
  if (/^custom-.+/i.test(decoded)) {
    return `${CUSTOM_PAGE_PREFIX}${decoded.slice(CUSTOM_PAGE_PREFIX.length)}`;
  }
  const lower = decoded.toLowerCase();
  if (isIntegrationsPageId(lower)) return lower;
  const head = lower.split("-")[0] ?? "";
  return isIntegrationsPageId(head) ? head : null;
}

/**
 * The Integrations page the URL has open, or null for the home grid. A hash
 * wins: a settings search result keeps the query string, so a stale
 * `integration=` from the page open before it must not override its target.
 *
 * The MCP servers page is empty on the web, so its old links open the home
 * there, and `useSettingsLinkNotice` says where to change the servers.
 */
export function openIntegrationFromUrl(searchParams: URLSearchParams, hash: string): IntegrationsPageId | null {
  const page = namedIntegration(searchParams, hash);
  return page === "mcp" && !sectionHasAvailableEntries(["mcp.servers"]) ? null : page;
}

function namedIntegration(searchParams: URLSearchParams, hash: string): IntegrationsPageId | null {
  const decoded = decodeSettingsHash(hash);
  if (decoded.toLowerCase() === "connect-apps") return null;
  const catalogueId = mcpCatalogueIdFromAnchor(decoded)?.toLowerCase() ?? null;
  if (catalogueId) {
    return VENDOR_MCP_IDS.has(catalogueId) ? `${VENDOR_PAGE_PREFIX}${catalogueId}` : null;
  }
  const fromHash = integrationPageForAnchor(hash);
  if (fromHash) return fromHash;
  const rawParam = searchParams.get("integration")?.trim() ?? "";
  if (/^custom-.+/i.test(rawParam)) {
    return `${CUSTOM_PAGE_PREFIX}${rawParam.slice(CUSTOM_PAGE_PREFIX.length)}`;
  }
  const param = rawParam.toLowerCase();
  return isIntegrationsPageId(param) ? param : null;
}

/** Load each set of connections on the first page that uses it. Keeping the
 * state while navigating back avoids restarting catalog sync and Mac probes. */
function useVisitedIntegrationPage(active: boolean) {
  const [visited, setVisited] = React.useState(active);
  useEffect(() => {
    if (active) setVisited(true);
  }, [active]);
  return active || visited;
}

/**
 * Integrations. Unified account-wide "Connect apps" home with zero top-level
 * machine switcher. Sub-views route off `?integration=<id>` (built-in,
 * `app-<slug>`, `vendor-<id>`, `mac-<id>`, `mcp`).
 */
function IntegrationsTabContent({
  standalone,
}: {
  standalone: boolean;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const requested = openIntegrationFromUrl(searchParams, location.hash);
  const home = requested == null;
  const mcpPage = home || requested === "mcp" || isVendorMcpPageId(requested) || isCustomMcpPageId(requested);
  const needsApps = useVisitedIntegrationPage(home || isComposioAppPageId(requested));
  const needsMacs = useVisitedIntegrationPage(home || isMacAppPageId(requested));
  const copy = useProjectCopyPage(settingsCopyScope("integrations"), home && !standalone);
  const accountPage = useAccountProjectPage(home && !standalone && !copy.page);
  const connectionsPage = copy.page ?? accountPage;
  const composio = useComposioConnections(needsApps);
  const directory = useIntegrationScopes({ enabled: mcpPage || needsApps || needsMacs });
  const macApps = useAllMacApps(directory.machines, needsMacs);
  const registry = useMcpRegistry(requested, directory.currentProjectKeys, mcpPage);
  const scopes = React.useMemo(() => mcpPage
    ? mcpIntegrationScopes(directory, registry.context.projectKeys ?? [])
    : directory, [directory, mcpPage, registry.context.projectKeys]);

  const open = useCallback((next: IntegrationsPageId | null, server?: string) => {
    const nextParams = new URLSearchParams(searchParams);
    if (next) nextParams.set("integration", next);
    else nextParams.delete("integration");
    if (server) nextParams.set("mcpServer", server);
    else nextParams.delete("mcpServer");
    navigate({ pathname: location.pathname, search: `?${nextParams.toString()}`, hash: "" }, { replace: true });
  }, [location.pathname, navigate, searchParams]);

  const onBack = useCallback(() => open(null), [open]);

  if (requested && isComposioAppPageId(requested)) {
    return (
      <IntegrationRoute>
        <ComposioAppPage slug={requested.slice(COMPOSIO_PAGE_PREFIX.length)} state={composio} scopes={scopes} />
      </IntegrationRoute>
    );
  }

  if (requested && isVendorMcpPageId(requested)) {
    const entryId = requested.slice(VENDOR_PAGE_PREFIX.length);
    return (
      <IntegrationRoute>
        <VendorMcpAppPageById
          key={entryId}
          entryId={entryId}
          registry={registry}
          scopes={scopes}
          onOpenAdvanced={() => open("mcp")}
        />
      </IntegrationRoute>
    );
  }

  if (requested && isCustomMcpPageId(requested)) {
    return (
      <IntegrationRoute>
        <CustomMcpAppPage
          key={requested}
          serverName={requested.slice(CUSTOM_PAGE_PREFIX.length)}
          registry={registry}
          scopes={scopes}
          onRemoved={onBack}
          onOpenAllMcp={() => open("mcp")}
          onOpenAccount={(name) => open(`custom-${name}`)}
        />
      </IntegrationRoute>
    );
  }

  if (requested && isMacAppPageId(requested)) {
    return (
      <IntegrationRoute>
        <MacAppDetailPage id={requested.slice(MAC_PAGE_PREFIX.length) as MacAppId} state={macApps} />
      </IntegrationRoute>
    );
  }

  const builtInSection = requested
    ? TAB_SECTIONS.integrations?.find((section) => section.page === requested)
    : undefined;
  if (builtInSection) {
    const entryIds = builtInSection.entryIds === "tab"
      ? settingsEntryIdsForTab("integrations")
      : builtInSection.entryIds;
    return (
      <IntegrationRoute>
        <WebSettingsSection entryIds={builtInSection.noWebScope || standalone ? [] : entryIds}>
          {builtInSection.render({
            standalone,
            mcp: requested === "mcp" ? { registry, scopes, onOpenServer: open } : undefined,
          })}
        </WebSettingsSection>
      </IntegrationRoute>
    );
  }

  return (
    <SettingsColumn wide>
      <IntegrationsHome
        pin={connectionsPage?.pin ?? null}
        machineOnline={standalone || Boolean(connectionsPage?.online)}
        integrations={standalone ? ["github"] : undefined}
        composio={composio}
        macApps={macApps}
        registry={registry}
        scopes={scopes}
        onOpen={open}
      />
    </SettingsColumn>
  );
}

/** Codex's accounts on the web: the connected computer's own, with the way back when none is connected. */
function WebCodexAccounts({ connected, onBack }: { connected: boolean; onBack: () => void }) {
  return (
    <div id="ai-provider-codex" data-settings-anchor="ai-provider-codex">
      {connected ? (
        <>
          <SettingsScopePill scope="machine" />
          <ProviderAccountsPanel provider="codex" providerLabel="Codex" />
        </>
      ) : (
        <Banner
          layout="inline"
          model={{
            id: "web-codex-accounts-no-computer",
            tone: "neutral",
            title: "Connect to a project on your computer to manage its Codex accounts",
            detail: `For ${ADE_CLOUD_NAME} chats, add an OpenAI API key from all providers.`,
            actions: [{ label: "All providers", onClick: onBack }],
          }}
        />
      )}
    </div>
  );
}

/**
 * One rendered section of a tab, and the manifest settings it holds.
 *
 * `"tab"` means "every entry on this tab", which is what a section that IS the
 * whole tab wants; naming them again would be a second list to keep in sync.
 */
type TabSection = {
  entryIds: readonly string[] | "tab";
  render: (ctx?: {
    standalone?: boolean;
    mcp?: {
      registry: ReturnType<typeof useMcpRegistry>;
      scopes: ReturnType<typeof useIntegrationScopes>;
      onOpenServer: (page: IntegrationsPageId, server?: string) => void;
    };
  }) => React.ReactNode;
  /** For pages under Machines: how the section reaches its machine. */
  machine?: MachineSectionKind;
  /**
   * A `machine` section's domain on the machine route when it came after the
   * route's first version: a machine whose ADE predates it is reached through
   * its copy of this repository, or says to update ADE there.
   */
  machineDomain?: MachineScopeLaterDomain;
  /** How the section is named in "not available here" notes. */
  title?: string;
  /** The Integrations page it is (`?integration=`). */
  page?: IntegrationsPageId;
  /** A page where each part saves somewhere else, or that says itself where it saves: no scope line. */
  noWebScope?: true;
};

/**
 * What each tab renders, as data.
 *
 * `entryIds` beside each section is the part that matters: on the desktop
 * `WebSettingsSection` is a passthrough, and in the browser it uses those ids
 * to drop sections the manifest marks unreachable and head the rest with their
 * scope.
 *
 * `agents` is absent because it is a sub-view router, not a list of sections;
 * `TabContent` handles it directly.
 */
const TAB_SECTIONS: Partial<Record<SettingsTabId, readonly TabSection[]>> = {
  // Settings opens here: you, the five things people look for, and updates for
  // every computer. Another computer's own settings are on its page.
  general: [{ entryIds: "tab", noWebScope: true, render: () => <SettingsColumn wide><GeneralPage /></SettingsColumn> }],
  // Plain IPC to the main process DAEX runs in, so always This computer.
  advanced: [{ entryIds: "tab", render: () => <SettingsColumn wide><RepairPage /></SettingsColumn>, machine: "local" }],
  browser: [{ entryIds: "tab", render: () => <SettingsColumn wide><BrowserPage /></SettingsColumn>, machine: "local" }],
  appearance: [{ entryIds: "tab", render: () => <SettingsColumn wide><AppearanceSection /></SettingsColumn> }],
  // The recording choices and the SDK are the computer's: the machine route,
  // so the page shows for every online computer and never waits on a
  // project's drive.
  simulators: [{ entryIds: "tab", render: () => <SettingsColumn wide><SimulatorsPage /></SettingsColumn>, machine: "machine", machineDomain: "android_emulator", title: "Simulators" }],
  apple: [{ entryIds: "tab", render: () => <SettingsColumn wide><AppleDevicesSection /></SettingsColumn> }],
  android: [{ entryIds: "tab", render: () => <SettingsColumn wide><AndroidDevicesSection /></SettingsColumn>, machine: "machine", machineDomain: "android_emulator", title: "Android devices" }],
  chat: [
    {
      entryIds: "tab",
      render: () => <SettingsColumn wide><ChatPage /></SettingsColumn>,
    },
  ],
  voice: [
    {
      entryIds: "tab",
      render: () => <SettingsColumn wide><VoiceSettingsSection /></SettingsColumn>,
    },
  ],
  keyboard: [
    {
      entryIds: "tab",
      render: () => <SettingsColumn wide><KeyboardPage /></SettingsColumn>,
      machine: "local",
    },
  ],
  // Project → Lanes, Disk space and Agents act on the copy picked on the page
  // (its pin); every section in them reads that pin.
  "lanes-git": [
    { entryIds: "tab", render: () => <SettingsColumn wide><LanesPage /></SettingsColumn>, machine: "routed", title: "Lanes" },
  ],
  // Deleted & Archived lists every computer's copy at once, so it has no copy
  // picker: each row carries the address of the machine it came from.
  deleted: [
    { entryIds: "tab", render: () => <SettingsColumn wide><DeletedArchivedPage /></SettingsColumn>, title: "Deleted & Archived" },
  ],
  storage: [
    { entryIds: "tab", render: () => <SettingsColumn wide><DiskSpacePage /></SettingsColumn>, machine: "routed", title: "Disk space" },
  ],
  // Project → Location: where the picked copy lives (the move runs in this
  // computer's main process, and says so for a copy on another one) and
  // the project's checks, read through the copy's pin.
  location: [
    { entryIds: "tab", render: () => <SettingsColumn wide><LocationPage /></SettingsColumn>, machine: "routed", title: "Location" },
  ],
  // Integrations is an account-wide sub-view router (`IntegrationsTabContent`),
  // kept in `TAB_SECTIONS` so `STANDALONE_TAB_IDS` and search entries resolve.
  integrations: [
    { entryIds: ["integrations.github", "integrations.github-issues-top-bar"], render: () => <UnifiedGitHubPage />, title: "GitHub", page: "github" },
    { entryIds: ["integrations.linear", "integrations.linear-top-bar"], render: (ctx) => <UnifiedProjectTrackerPage kind="linear" standalone={ctx?.standalone ?? false} />, title: "Linear", page: "linear", noWebScope: true },
    { entryIds: ["integrations.jira", "integrations.jira-projects", "integrations.jira-top-bar"], render: (ctx) => <UnifiedProjectTrackerPage kind="jira" standalone={ctx?.standalone ?? false} />, title: "Jira", page: "jira", noWebScope: true },
    // Account-wide: always this computer's brain, with or without a project.
    { entryIds: ["integrations.appstore"], render: () => <AppStoreConnectSection />, title: "App Store Connect", page: "appstore" },
    {
      entryIds: ["mcp.servers", "mcp.found"],
      render: (ctx) => (ctx?.mcp ? <McpServersSection {...ctx.mcp} /> : null),
      title: "MCP servers",
      page: "mcp",
    },
  ],
  // Account-wide: the plan, hours and computers are the account's, so the page
  // asks this desktop's own main process with no pin and carries no machine kind.
  "ade-cloud": [{ entryIds: "tab", render: () => <AdeCloudSettingsPage />, title: ADE_CLOUD_NAME }],
  notifications: [{ entryIds: "tab", render: () => <SettingsColumn wide><NotificationsPage /></SettingsColumn> }],
  // Account-wide: the on/off switch, the computers and the connections live in
  // the account (settings store and vault), so the page asks this desktop's own
  // brain with no pin and carries no machine kind. Any brain on the account
  // answers for all of them; only the Activity log is this computer's.
  "ade-mcp": [{ entryIds: "tab", render: () => <SettingsColumn wide><AdeMcpPage /></SettingsColumn> }],
  // Account-wide lists read through the tab's bound runtime (it asks the
  // account directory); edits of a share go to the machine that holds it.
  sharing: [{ entryIds: "tab", render: () => <SettingsColumn wide><SharingSettingsPage /></SettingsColumn> }],
  // The account's projects. The list is the account's (no pin); each copy's
  // size is read through that copy's own pin (`ProjectsSettingsPage`).
  projects: [{ entryIds: "tab", render: () => <SettingsColumn wide><ProjectsSettingsPage /></SettingsColumn> }],
  // Passwords & Secrets is the account's, read on this computer: its brain
  // answers through `passwords.call`, with or without a project open, and
  // whichever machine the project tab is bound to.
  passwords: [{ entryIds: "tab", render: () => <SettingsColumn wide><PasswordsSection /></SettingsColumn>, machine: "local", title: "Passwords & Secrets" }],
  stats: [
    { entryIds: ["stats.usage"], noWebScope: true, render: () => <AdeUsageSection />, title: "Usage" },
    // The spend cap follows the account per repository (every computer, the
    // web and the phone); a folder with no GitHub repository keeps its
    // computer's cap.
    { entryIds: ["agents.budget"], render: () => <BudgetCapSettings />, title: "Spend cap" },
  ],
};

/**
 * Providers is about the computer, not the project: every runtime call, the
 * key store, provider accounts, login terminals and auth-status feeds take the
 * machine's pin, which is the copy of this repository on it when there is one
 * and the machine route otherwise (`routedPageFor`). What stays on This
 * computer (opening a config file in the OS) is disabled in place.
 */
const AGENTS_TAB_KIND = "machine" satisfies PickableSectionKind;

/** How a tab whose title picks its machine (Android, Apple devices) reaches one. */
export function settingsTabPickerKind(tab: SettingsTabId): PickableSectionKind {
  const kind = TAB_SECTIONS[tab]?.[0]?.machine;
  return kind === "machine" ? kind : "routed";
}

/**
 * A section that loads with no project: this desktop's own, the account's, or
 * a computer's own settings (the machine route needs no project).
 */
function standaloneSection(section: TabSection): boolean {
  return section.machine === undefined || section.machine === "local" || section.machine === "machine";
}

/**
 * The tabs that still have something to show with no project open.
 *
 * Standalone Settings (the new-project screen's own entry) can reach only the
 * sections that talk straight to this desktop — `machine: "local"`. A tab whose
 * sections all need a project binding (`routed`) would render nothing
 * but a "not available here" notice, so it is left out of the nav entirely.
 * Account-style pages carry no machine kind and always render.
 */
export const STANDALONE_TAB_IDS: ReadonlySet<SettingsTabId> = new Set(
  SETTINGS_TAB_IDS.filter((tab) => {
    const sections = TAB_SECTIONS[tab];
    // A sub-view router (Providers, Your computers): the account's and the computers' own.
    return !sections || sections.some(standaloneSection);
  }),
);

export function TabContent({
  tab,
  machine,
  standalone = false,
}: {
  tab: SettingsTabId;
  /** The machine the page (or the open project) is on. Null for pages with none. */
  machine: SettingsMachinePage | null;
  /** Standalone Settings (no project) also drops sections with nothing to show. */
  standalone?: boolean;
}) {
  // Disk space can also show this computer when it has no project copy.
  if (tab === "storage" && !isWebClientMode()) {
    return <SettingsColumn wide><DesktopDiskSpacePage /></SettingsColumn>;
  }
  // Deleted & Archived reads every online copy itself: no picker, no one copy.
  if (!standalone && isEveryCopySettingsTab(tab)) return <MachineTabContent tab={tab} machine={null} standalone={false} />;
  // A project page reads one copy of the project, picked on the page.
  if (!standalone && isProjectSettingsTab(tab)) return <ProjectCopyTabContent tab={tab} />;
  return <MachineTabContent tab={tab} machine={machine} standalone={standalone} />;
}

/**
 * Settings › Project: the page names the computer whose copy it reads and
 * offers the other online copies. Every section reads the copy's pin. With no
 * copy online the page says so, calls no computer, and keeps the rows that the
 * account holds.
 */
function ProjectCopyTabContent({ tab }: { tab: SettingsTabId }) {
  const copy = useProjectCopyPage(settingsCopyScope(tab));
  // On the web the account answers the project's reads, not its settings.
  const accountRows = tab === "location" || (tab === "lanes-git" && !isWebClientMode());
  const accountPage = useAccountProjectPage(accountRows && !copy.page);
  if (!copy.page) {
    if (tab === "lanes-git" && accountPage) {
      return (
        <ProjectCopyScopeProvider page={accountPage}>
          <SettingsColumn wide><LanesAccountPage /></SettingsColumn>
        </ProjectCopyScopeProvider>
      );
    }
    if (tab !== "location") {
      return (
        <SettingsColumn wide>
          <NoProjectCopyNotice what={tab === "storage" ? "The sizes of its lanes, chats and files" : undefined} />
        </SettingsColumn>
      );
    }
    return (
      <SettingsColumn wide>
        <div className="ade-settings-stack">
          <NoProjectCopyNotice what="The project's checks, folder and files" />
          <WebSettingsSection entryIds={["location.project-name", "location.copies"]}>
            <LocationAccountRows page={accountPage} />
          </WebSettingsSection>
        </div>
      </SettingsColumn>
    );
  }
  return (
    <ProjectCopyScopeProvider page={copy.page}>
      {/* Not a SettingsColumn: its bottom padding would push the page down. */}
      <div className="ade-settings-column ade-settings-column--wide ade-copy-scope-column">
        <ProjectCopyBar copy={copy} subject="settings" />
      </div>
      <MachineTabContent tab={tab} machine={copy.page} standalone={false} />
    </ProjectCopyScopeProvider>
  );
}

function MachineTabContent({
  tab,
  machine,
  standalone,
}: {
  tab: SettingsTabId;
  machine: SettingsMachinePage | null;
  standalone: boolean;
}) {
  // A machine's own page lists every machine, offline ones included, and says
  // so itself.
  if (tab === "machines") return <SettingsColumn wide><MachinesPage machine={machine} /></SettingsColumn>;
  // Integrations is account-wide and routes between its home and one app's
  // page off `?integration=`. It never waits on a machine picker.
  if (tab === "integrations") return <IntegrationsTabContent standalone={standalone} />;
  // Providers is the one tab that is not a list of sections: it routes between
  // the grid and one provider's page off `?provider=`, and it says itself when
  // its computer can't be reached.
  if (tab === "agents") {
    return (
      <SettingsColumn wide>
        <AgentsTabContent machine={machine} />
      </SettingsColumn>
    );
  }
  if (machine && !machine.online) return <MachineUnavailableNotice machine={machine} />;
  const sections = TAB_SECTIONS[tab];
  if (!sections) return null;
  const shown = (machine
    ? sections.filter((section) => !section.machine || machineSectionAvailable(section.machine, machine))
    : sections
  // Standalone Settings has no project, so a section whose settings are all
  // project-scoped would render an empty card that never loads. Drop it.
  // The web client hides sections the same way: a heading with no card is noise.
  ).filter((section) => !(standalone || isWebClientMode()) || sectionHasAvailableEntries(
    section.entryIds === "tab" ? settingsEntryIdsForTab(tab) : section.entryIds,
  ));
  // Sections that cannot reach this machine are simply not there: another
  // machine's own settings are on its Machines page, never a note saying
  // "open ADE over there".
  const items = shown.map((section) => {
    const entryIds = section.entryIds === "tab" ? settingsEntryIdsForTab(tab) : section.entryIds;
    return {
      section,
      entryIds,
      node: (
        <WebSettingsSection key={entryIds.join(",")} entryIds={section.noWebScope ? [] : entryIds}>
          {section.machine === "machine" && machine ? (
            <MachineRouted page={machine} domain={section.machineDomain} titles={[section.title ?? "These settings"]}>
              {section.render()}
            </MachineRouted>
          ) : section.render()}
        </WebSettingsSection>
      ),
    };
  });
  // A tab whose one section is the whole page lays itself out.
  if (items.length === 1 && TAB_SECTIONS[tab]!.length === 1) {
    return <>{items[0]!.node}</>;
  }
  return (
    <SettingsColumn wide>
      <div className="ade-settings-stack">{items.map((item) => item.node)}</div>
    </SettingsColumn>
  );
}
