import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { ArrowClockwise, CaretLeft, CaretRight, MagnifyingGlass, Plugs, Plus } from "@phosphor-icons/react";
import { REGISTRY_MCP_PROVIDER_IDS, registryMcpSupport } from "../../../../shared/callerMcpServers";
import { matchMcpCatalogue } from "../../../../shared/mcpCatalogue";
import {
  MCP_TRANSPORT_LABEL,
  mcpRegistryState,
  type McpRegistryServer,
  type McpRegistryState,
} from "../../../../shared/mcpRegistry";
import {
  DEFAULT_PROJECTS_SCOPE,
  DEFAULT_WHERE_SCOPE,
  formatProjectsLabel,
  formatWhereLabel,
  normalizeProjectsScope,
  normalizeWhereScope,
  type ProjectsScope,
  type WhereScope,
} from "../../../../shared/whereScope";
import type { McpConfigProvider, McpFoundServer } from "../../../../shared/types/mcpRegistry";
import { BRAND } from "../../../../shared/brand";
import { flashRowHighlight } from "../../../lib/flashRowHighlight";
import { plainErrorText } from "../../../lib/plainError";
import { showToast } from "../../app/toast/toastStore";
import { ProviderLogo } from "../../shared/ProviderLogos";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/dialog";
import { Banner } from "../../ui/notice";
import { ModernPage, ModernRow, ModernRows, ModernSection } from "../primitives/SettingsModern";
import { SolidLogo } from "../providers/ProviderHero";
import { ProjectScopePicker } from "../integrations/ProjectScopePicker";
import type { IntegrationsPageId } from "../integrations/IntegrationsHome";
import {
  projectsScopeHint,
  useIntegrationScopes,
  type IntegrationScopesState,
} from "../integrations/useIntegrationScopes";
import { mcpCatalogueBrand } from "./mcpCatalogueBrand";
import { McpComputersGrid } from "./McpComputersGrid";
import { McpSecretWarnings, mcpServerHoldsPlainSecret } from "./McpSecretWarnings";
import { McpServerDialog } from "./McpServerDialog";
import { useMcpSignIn } from "./mcpSignIn";
import { useMcpRegistry, type McpRegistryApi } from "./useMcpRegistry";
import { mcpServerStatus, mcpServerStatusView, mcpStatusWantsSignIn } from "./mcpServerStatus";
import "./mcpServers.css";
import "../integrations/integrationPage.css";
import "../integrations/connectApps.css";

/**
 * Settings › Integrations › MCP servers.
 *
 * Compact list of every MCP server in the account (clicking any row opens its
 * unified detail page with Computers + Projects pickers and credentials), plus
 * the filtered "Found on this computer" import flow and "Who gets them".
 */

const STATE_LABEL: Record<McpRegistryState, string> = {
  on: "On",
  "off-account": "Turned off",
  "off-machine": "Off on this computer",
  "off-project": "Off in this project",
};

const PROVIDER_NAME: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  droid: "Droid",
  opencode: "OpenCode",
  pi: "Pi",
  kimi: "Kimi",
  copilot: "Copilot",
  muse: "Muse",
  qwen: "Qwen",
  grok: "Grok",
  devin: "Devin",
  antigravity: "Antigravity",
};

function providerName(id: string): string {
  return PROVIDER_NAME[id] ?? id;
}

function list(names: readonly string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function targetLine(server: Pick<McpRegistryServer, "transport" | "command" | "args" | "url">): string {
  if (server.transport !== "stdio") return server.url ?? "";
  return [server.command ?? "", ...(server.args ?? [])].join(" ");
}

function compactTarget(server: Pick<McpRegistryServer, "transport" | "command" | "args" | "url">): string {
  if (server.transport !== "stdio" && server.url) {
    try {
      return new URL(server.url).host;
    } catch {
      return server.url;
    }
  }
  return targetLine(server);
}

const MCP_PAGE_SIZE = 10;

function matchesQuery(needle: string, server: Pick<McpRegistryServer, "name" | "transport" | "command" | "args" | "url"> & { label?: string }): boolean {
  if (!needle) return true;
  return (
    server.name.toLowerCase().includes(needle)
    || (server.label?.toLowerCase().includes(needle) ?? false)
    || targetLine(server).toLowerCase().includes(needle)
  );
}

function pageOf<T>(items: readonly T[], page: number): { rows: T[]; page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(items.length / MCP_PAGE_SIZE));
  const current = Math.min(Math.max(0, page), pages - 1);
  return { rows: items.slice(current * MCP_PAGE_SIZE, (current + 1) * MCP_PAGE_SIZE), page: current, pages };
}

function McpPager({ total, page, pages, onPage, label }: {
  total: number;
  page: number;
  pages: number;
  onPage: (page: number) => void;
  label: string;
}) {
  if (pages <= 1) return null;
  const first = page * MCP_PAGE_SIZE + 1;
  const last = Math.min(total, (page + 1) * MCP_PAGE_SIZE);
  return (
    <div className="ade-mcp-pager" role="navigation" aria-label={label}>
      <span className="ade-modern-muted">{first}–{last} of {total}</span>
      <button type="button" className="ade-modern-btn" data-variant="ghost" data-icon="true" aria-label="Previous page" disabled={page === 0} onClick={() => onPage(page - 1)}>
        <CaretLeft size={12} weight="bold" />
      </button>
      <button type="button" className="ade-modern-btn" data-variant="ghost" data-icon="true" aria-label="Next page" disabled={page >= pages - 1} onClick={() => onPage(page + 1)}>
        <CaretRight size={12} weight="bold" />
      </button>
    </div>
  );
}

export function McpServersSection(props: {
  registry?: McpRegistryApi;
  scopes?: IntegrationScopesState;
  onOpenServer?: (page: IntegrationsPageId) => void;
} = {}) {
  if (props.registry && props.scopes && props.onOpenServer) {
    return <McpServersView registry={props.registry} scopes={props.scopes} onOpenServer={props.onOpenServer} />;
  }
  return <McpServersStandalone />;
}

function McpServersStandalone() {
  const registry = useMcpRegistry();
  const scopes = useIntegrationScopes();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const onOpenServer = useCallback((page: IntegrationsPageId) => {
    const next = new URLSearchParams(searchParams);
    next.set("integration", page);
    next.delete("mcpServer");
    navigate({ pathname: location.pathname, search: `?${next.toString()}`, hash: "" }, { replace: true });
  }, [location.pathname, navigate, searchParams]);
  return <McpServersView registry={registry} scopes={scopes} onOpenServer={onOpenServer} />;
}

function McpServersView({
  registry,
  scopes,
  onOpenServer,
}: {
  registry: McpRegistryApi;
  scopes: IntegrationScopesState;
  onOpenServer: (page: IntegrationsPageId) => void;
}) {
  const [searchParams] = useSearchParams();
  const focusServer = searchParams.get("mcpServer")?.trim() ?? "";
  const focusRequest = useRef<{ name: string; pageSelected: boolean; highlighted: boolean } | null>(null);
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState<McpFoundServer | null>(null);
  const [importWhere, setImportWhere] = useState<WhereScope>(DEFAULT_WHERE_SCOPE);
  const [importProjects, setImportProjects] = useState<ProjectsScope>(DEFAULT_PROJECTS_SCOPE);
  const [importBusy, setImportBusy] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const { signingIn, signIn: handleSignIn } = useMcpSignIn({ signIn: registry.signIn });
  const ready = registry.phase === "ready";
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const [serverPage, setServerPage] = useState(0);
  const [foundPage, setFoundPage] = useState(0);
  const filteredServers = useMemo(() => registry.servers.filter((server) => matchesQuery(needle, server)), [needle, registry.servers]);
  const filteredFound = useMemo(() => registry.found.filter((server) => matchesQuery(needle, server)), [needle, registry.found]);

  useEffect(() => {
    setServerPage(0);
    setFoundPage(0);
  }, [needle]);

  const serversShown = pageOf(filteredServers, serverPage);
  const foundShown = pageOf(filteredFound, foundPage);

  useEffect(() => {
    if (focusRequest.current?.name !== focusServer) {
      focusRequest.current = focusServer ? { name: focusServer, pageSelected: false, highlighted: false } : null;
    }
    const request = focusRequest.current;
    if (!request || !ready || request.highlighted) return;
    if (!request.pageSelected) {
      const index = filteredServers.findIndex((server) => server.name === request.name);
      if (index < 0) return;
      request.pageSelected = true;
      const targetPage = Math.floor(index / MCP_PAGE_SIZE);
      setServerPage(targetPage);
      if (targetPage !== serverPage) return;
    }
    const row = document.querySelector<HTMLElement>(`[data-mcp-server="${CSS.escape(request.name)}"]`);
    if (!row) return;
    request.highlighted = true;
    return flashRowHighlight(row);
  }, [filteredServers, focusServer, ready, serverPage]);

  const openImportDialog = (server: McpFoundServer) => {
    setImportError(null);
    setImportWhere(scopes.defaultWhereForNewConnection());
    setImportProjects(DEFAULT_PROJECTS_SCOPE);
    setImporting(server);
  };

  const confirmImport = async () => {
    if (!importing || importBusy) return;
    setImportBusy(true);
    setImportError(null);
    const err = await registry.importFound(importing.name, {
      where: importWhere,
      projects: importProjects,
    });
    setImportBusy(false);
    if (err) {
      setImportError(err);
      return;
    }
    const importedServer = importing;
    setImporting(null);
    showToast(mcpServerHoldsPlainSecret(importedServer)
      ? {
          tone: "warning",
          title: `Imported ${importedServer.name}`,
          message: "Its arguments or URL look like they hold a secret. That part syncs as plain text. Edit it to move the secret.",
          durationMs: 18_000,
        }
      : { tone: "success", title: `Imported ${importedServer.name}`, message: "New chats get it within the scope you chose." });
  };

  return (
    <>
      <ModernPage>
        {registry.phase === "unavailable" ? (
          <Banner
            layout="inline"
            model={{
              id: "mcp-registry-unavailable",
              tone: "warning",
              title: "MCP servers can't be changed right now",
              detail: `${plainErrorText(registry.message, `${BRAND.NAME}'s background service did not answer.`)} The list below is the copy saved on this computer.`,
              actions: [{
                label: registry.reloading ? "Trying again…" : "Try again",
                busy: registry.reloading,
                onClick: () => void registry.reload(true),
              }],
            }}
          />
        ) : null}

        <ModernSection
          group="In your account"
          anchor="mcp-servers"
          title="MCP servers"
          hint={`Saved to your ${BRAND.NAME} account. Select any server to manage computers, projects, and credentials.`}
          actions={(
            <span className="ade-mcp-head-actions">
              {registry.servers.length > 0 || registry.found.length > 0 || needle ? (
                <label className="ade-ix-search">
                  <MagnifyingGlass size={13} />
                  <input
                    type="search"
                    value={query}
                    placeholder="Search servers"
                    aria-label="Search MCP servers"
                    data-mcp-search=""
                    onChange={(event) => setQuery(event.target.value)}
                  />
                </label>
              ) : null}
              <button
                type="button"
                className="ade-modern-btn"
                data-tone="primary"
                disabled={!ready}
                onClick={() => setAdding(true)}
                data-mcp-add=""
              >
                <Plus size={12} weight="bold" /> Add
              </button>
            </span>
          )}
        >
          {registry.servers.length > 0 && filteredServers.length === 0 ? (
            <div className="ade-mcp-empty" data-mcp-search-empty="">No server matches &ldquo;{query.trim()}&rdquo;.</div>
          ) : registry.servers.length === 0 ? (
            <div className="ade-mcp-empty" data-mcp-empty="">
              {registry.phase === "loading"
                ? "Loading…"
                : ready
                  ? "No servers yet. Add one, or import one this computer already has."
                  : `Your servers will show here once ${BRAND.NAME} can read them.`}
            </div>
          ) : (
            <div className="ade-modern-rows" data-mcp-server-list="">
              {serversShown.rows.map((server) => (
                <CompactServerRow
                  key={server.name}
                  server={server}
                  registry={registry}
                  scopes={scopes}
                  readOnly={!ready}
                  signingIn={signingIn === server.name}
                  onOpen={() => {
                    const catalogue = matchMcpCatalogue(server);
                    onOpenServer(catalogue ? `vendor-${catalogue.id}` : `custom-${server.name}`);
                  }}
                  onSignIn={() => void handleSignIn(server)}
                />
              ))}
            </div>
          )}
          <McpPager total={filteredServers.length} page={serversShown.page} pages={serversShown.pages} onPage={setServerPage} label="Servers in your account" />
        </ModernSection>

        <ModernSection
          group="Found on this computer"
          anchor="mcp-found"
          title={`Found on this computer, not in ${BRAND.NAME}`}
          hint="From your provider tools' own settings. Choose which computers get each server when importing."
          actions={(
            <button type="button" className="ade-modern-btn" data-variant="ghost" disabled={registry.phase === "loading"} onClick={() => void registry.reload()}>
              <ArrowClockwise size={13} /> Check again
            </button>
          )}
        >
          {filteredFound.length === 0 ? (
            <div className="ade-mcp-empty" data-mcp-found-empty="">
              {registry.phase === "loading"
                ? "Loading…"
                : registry.found.length > 0
                  ? <>Nothing found here matches &ldquo;{query.trim()}&rdquo;.</>
                  : `Nothing here that ${BRAND.NAME} does not already have.`}
            </div>
          ) : (
            <div className="ade-modern-rows" data-mcp-found-list="">
              {foundShown.rows.map((server) => (
                <div key={server.name} className="ade-mcp-found-row" data-mcp-found={server.name}>
                  <div className="ade-mcp-found-main">
                    <div className="ade-mcp-head">
                      <span className="ade-mcp-name">{server.name}</span>
                      <span className="kit-tag">{MCP_TRANSPORT_LABEL[server.transport]}</span>
                      <span className="ade-mcp-head-end">
                        <FoundFrom providers={server.providers} />
                        <button
                          type="button"
                          className="ade-modern-btn"
                          disabled={!ready}
                          aria-label={`Import ${server.name}`}
                          onClick={() => openImportDialog(server)}
                        >
                          Import
                        </button>
                      </span>
                    </div>
                    <div className="ade-mcp-target" title={targetLine(server)}>{targetLine(server)}</div>
                    <McpSecretWarnings server={server} compact />
                  </div>
                </div>
              ))}
            </div>
          )}
          <McpPager total={filteredFound.length} page={foundShown.page} pages={foundShown.pages} onPage={setFoundPage} label="Servers found on this computer" />
          {registry.skipped.length > 0 ? (
            <p className="ade-modern-muted">
              Not offered, because {BRAND.NAME} can&apos;t hold a server with this name or shape: {list(registry.skipped)}.
            </p>
          ) : null}
        </ModernSection>

        <WhoGetsThem />
      </ModernPage>

      {adding ? (
        <McpServerDialog
          editing={null}
          existingNames={registry.servers.map((server) => server.name)}
          heldSecretKeys={registry.check?.heldSecretKeys ?? null}
          scopes={scopes}
          onClose={() => setAdding(false)}
          onSave={async (server, secrets) => {
            const error = await registry.saveServer(server, secrets, "create");
            if (error) return error;
            showToast({
              tone: "success",
              title: `Added ${server.name}`,
              message: "New chats get it within the scope you chose.",
            });
            setAdding(false);
            return null;
          }}
        />
      ) : null}

      <Dialog
        open={Boolean(importing)}
        onOpenChange={(next) => {
          if (!next && !importBusy) setImporting(null);
        }}
        title={importing ? `Import ${importing.name}` : "Import MCP server"}
        description={importing ? `Choose which computers and projects should receive ${importing.name} and its credentials.` : undefined}
        size="sm"
        dismissible={!importBusy}
        testId="mcp-import-dialog"
        footer={(
          <>
            <Button size="md" variant="ghost" casing="sentence" disabled={importBusy} onClick={() => setImporting(null)}>
              Cancel
            </Button>
            <Button size="md" variant="primary" casing="sentence" disabled={importBusy || !importing} onClick={() => void confirmImport()}>
              {importBusy ? "Importing…" : "Import"}
            </Button>
          </>
        )}
      >
        {importing ? (
          <div className="ade-mcp-form">
            <div className="ade-mcp-import-summary">
              <div className="ade-mcp-head">
                <span className="ade-mcp-name">{importing.name}</span>
                <span className="kit-tag">{MCP_TRANSPORT_LABEL[importing.transport]}</span>
                <span className="ade-mcp-head-end">
                  <FoundFrom providers={importing.providers} />
                </span>
              </div>
              <div className="ade-mcp-target" title={targetLine(importing)}>{targetLine(importing)}</div>
              <McpSecretWarnings server={importing} compact />
            </div>

            <McpComputersGrid
              value={importWhere}
              machines={scopes.machines}
              loading={scopes.machinesLoading}
              disabled={importBusy}
              onChange={setImportWhere}
            />

            <ModernRows>
              <ModernRow
                title="Projects"
                hint={projectsScopeHint(importProjects)}
                control={(
                  <ProjectScopePicker
                    value={importProjects}
                    projects={scopes.projects}
                    loading={scopes.projectsLoading}
                    error={scopes.projectsError}
                    inDialog
                    hidePersonalChats
                    disabled={importBusy}
                    onChange={setImportProjects}
                  />
                )}
              />
            </ModernRows>

            {importError ? (
              <Banner layout="inline" model={{ id: "mcp-import-error", tone: "error", title: importError }} />
            ) : null}
          </div>
        ) : null}
      </Dialog>
    </>
  );
}

function FoundFrom({ providers }: { providers: readonly McpConfigProvider[] }) {
  return (
    <span className="ade-mcp-from" title={`In ${list(providers.map(providerName))}`}>
      {providers.map((provider) => <ProviderLogo key={provider} family={provider} size={14} />)}
      {list(providers.map(providerName))}
    </span>
  );
}

function CompactServerRow({
  server,
  registry,
  scopes,
  readOnly,
  signingIn,
  onOpen,
  onSignIn,
}: {
  server: McpRegistryServer;
  registry: McpRegistryApi;
  scopes: IntegrationScopesState;
  readOnly: boolean;
  signingIn: boolean;
  onOpen: () => void;
  onSignIn: () => void;
}) {
  const catalogue = matchMcpCatalogue(server);
  const brand = catalogue ? mcpCatalogueBrand(catalogue) : null;
  const where = normalizeWhereScope(server.where ?? DEFAULT_WHERE_SCOPE);
  const projects = normalizeProjectsScope(server.projects ?? DEFAULT_PROJECTS_SCOPE);

  const state = mcpRegistryState(server, registry.off, {
    ...(registry.context.machineKey || registry.context.isCloud
      ? { machineKey: registry.context.machineKey ?? null, isCloud: registry.context.isCloud === true }
      : {}),
    ...(registry.context.projectKeys?.length ? { projectKeys: registry.context.projectKeys } : {}),
  });
  const remote = server.transport !== "stdio";
  const status = mcpServerStatus(server, registry);
  const statusView = mcpServerStatusView(status);
  const wantsSignIn = state === "on" && mcpStatusWantsSignIn(status);

  const badge = useMemo(() => {
    if (signingIn) return { tone: "checking" as const, label: "Waiting for sign-in…" };
    if (state !== "on") return { tone: state === "off-account" ? "warn" as const : "neutral" as const, label: STATE_LABEL[state] };
    if (remote && status.kind !== "missing-key") {
      return { tone: status.kind === "checking" ? "checking" as const : statusView.tone, label: statusView.label };
    }
    return { tone: "ok" as const, label: STATE_LABEL.on };
  }, [remote, signingIn, state, status.kind, statusView.label, statusView.tone]);

  const scopeSummary = useMemo(() => {
    const parts: string[] = [compactTarget(server)];
    parts.push(formatWhereLabel(where, scopes.machines));
    if (projects.mode !== "all") {
      parts.push(formatProjectsLabel(projects, scopes.projects));
    }
    return parts.filter(Boolean).join(" · ");
  }, [projects, scopes.machines, scopes.projects, server, where]);

  return (
    <div
      className="ade-mcp-list-row"
      data-mcp-server={server.name}
      data-state={state === "on" ? "on" : "off"}
      data-mcp-status={status.kind}
    >
      <button type="button" className="ade-mcp-list-hit" onClick={onOpen}>
        {brand ? (
          <span className="ade-ca-mark ade-mcp-list-icon" style={{ ...brand.banner, width: 32, height: 32 }} aria-hidden>
            <SolidLogo spec={{ ...brand.logo, size: 18 }} straight />
          </span>
        ) : (
          <span className="ade-ca-mark ade-mcp-list-icon" data-plain="true" style={{ width: 32, height: 32 }} aria-hidden>
            <Plugs size={16} weight="duotone" />
          </span>
        )}
        <span className="ade-mcp-list-text">
          <span className="ade-mcp-list-title">
            <span className="ade-mcp-name">{server.label || server.name}</span>
            <span className="kit-tag">{MCP_TRANSPORT_LABEL[server.transport]}</span>
          </span>
          <span className="ade-mcp-list-sub" title={scopeSummary}>{scopeSummary}</span>
        </span>
        <span className="ade-mcp-list-status" data-tone={badge.tone}>
          <i className="ade-ig-dot" data-tone={badge.tone} aria-hidden />
          <span>{badge.label}</span>
        </span>
      </button>
      {wantsSignIn ? (
        <button
          type="button"
          className="ade-modern-btn ade-mcp-list-signin"
          data-tone="primary"
          disabled={readOnly || signingIn}
          onClick={onSignIn}
        >
          {signingIn ? "Waiting…" : "Sign in"}
        </button>
      ) : null}
      <button type="button" className="ade-mcp-list-open-caret" aria-label={`Open ${server.label || server.name}`} onClick={onOpen}>
        <CaretRight size={13} className="ade-mcp-list-caret" aria-hidden />
      </button>
    </div>
  );
}

/**
 * The agents DAEX does not hand registry servers to yet. Written by hand: it
 * is the one row here that `REGISTRY_MCP_PROVIDER_IDS` does not drive, so it changes
 * only when someone edits it.
 */
const NOT_SERVED_YET = "Devin Cloud chats and personal chats";

function WhoGetsThem() {
  const groups = useMemo(() => {
    const all: string[] = [];
    const partial: Array<{ id: string; transports: string[] }> = [];
    const none: string[] = [];
    for (const id of REGISTRY_MCP_PROVIDER_IDS) {
      const support = registryMcpSupport(id);
      const blocked: readonly string[] = support?.unsupportedTransports ?? [];
      if (!support) none.push(id);
      else if (blocked.length) partial.push({ id, transports: blocked.map((transport) => transport.toUpperCase()) });
      else all.push(id);
    }
    return { all, partial, none };
  }, []);

  const logos = (ids: readonly string[]) => (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
      <span style={{ display: "inline-flex", gap: 4 }}>
        {ids.map((id) => <ProviderLogo key={id} family={id} size={14} />)}
      </span>
      {list(ids.map(providerName))}
    </span>
  );

  return (
    <ModernSection group="In your account" title="Who gets them" hint="Chats started after a change. A chat that is already running keeps what it started with.">
      <ModernRows>
        {groups.all.length ? <ModernRow title={logos(groups.all)} hint="Every server that is on (stdio, HTTP, and SSE, including signed-in servers)." /> : null}
        {groups.partial.map((entry) => (
          <ModernRow
            key={entry.id}
            title={logos([entry.id])}
            hint={`Every server that is on, except ${list(entry.transports)} ones. ${providerName(entry.id)} can't connect to those.`}
          />
        ))}
        {groups.none.map((id) => (
          <ModernRow key={id} title={logos([id])} hint={`None. ${providerName(id)} can't use MCP servers.`} />
        ))}
        <ModernRow title={NOT_SERVED_YET} hint="Not yet." />
      </ModernRows>
    </ModernSection>
  );
}
