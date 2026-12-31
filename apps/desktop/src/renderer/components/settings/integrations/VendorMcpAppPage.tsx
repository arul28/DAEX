/**
 * Multi-account detail page for any direct vendor MCP server in DAEX's
 * catalogue (Sentry, Supabase, Stripe, Notion, PostHog, Cloudflare, Trello, …).
 *
 * Uses the same account setup and access controls as custom MCP servers.
 */

import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ArrowsClockwise, Plus } from "@phosphor-icons/react";
import {
  matchMcpCatalogue, mcpCatalogueEntry, mcpCatalogueServer, type McpCatalogueEntry,
} from "../../../../shared/mcpCatalogue";
import { mcpRegistryState, type McpRegistryServer } from "../../../../shared/mcpRegistry";
import { mcpConnectionId } from "../../../../shared/mcpProjectAccess";
import { BRAND } from "../../../../shared/brand";
import { isWebClientMode } from "../../../lib/webClientMode";
import { openExternalUrl } from "../../../lib/openExternal";
import { showToast } from "../../app/toast/toastStore";
import { Button } from "../../ui/Button";
import { confirmDialog } from "../../ui/dialog";
import { Banner } from "../../ui/notice";
import { ModernRow, ModernRows, SettingsSubPageHeader } from "../primitives";
import { SolidLogo } from "../providers/ProviderHero";
import { mcpCatalogueBrand } from "../mcp/mcpCatalogueBrand";
import { McpAccountSetup } from "../mcp/McpAccountSetup";
import { McpAccessEditor } from "../mcp/McpConnectionAccess";
import { McpRegistryUnavailableBanner } from "../mcp/McpRegistryUnavailableBanner";
import { McpServerDialog } from "../mcp/McpServerDialog";
import { useMcpSignIn } from "../mcp/mcpSignIn";
import { launchScopeFromContext, type McpRegistryApi } from "../mcp/useMcpRegistry";
import { MCP_CHATS_PICK_UP } from "../mcp/mcpChatsPickUp";
import { mcpServerStatus, mcpAccountStatus, mcpStatusWantsSignIn } from "../mcp/mcpServerStatus";
import type { IntegrationScopesState } from "./useIntegrationScopes";
import "./integrationPage.css";
import "./connectApps.css";
import "../mcp/mcpServers.css";
import {
  IntegrationAccountHeader,
} from "./integrationAppShared";

function VendorAccountCard({
  entry,
  server,
  registry,
  scopes,
  isWeb,
}: {
  entry: McpCatalogueEntry;
  server: McpRegistryServer;
  registry: McpRegistryApi;
  scopes: IntegrationScopesState;
  isWeb: boolean;
}) {
  const shownLabel = server.label || (server.name === entry.id ? entry.name : server.name);
  const [label, setLabel] = useState(shownLabel);
  const [busy, setBusy] = useState(false);
  const [editingAccess, setEditingAccess] = useState(false);
  const [editing, setEditing] = useState<McpRegistryServer | null>(null);
  const { signingIn: signingInName, signIn: signInWithToast } = useMcpSignIn({ signIn: registry.signIn });
  const signingIn = signingInName === server.name;

  useEffect(() => {
    setLabel(shownLabel);
  }, [shownLabel]);

  const state = mcpRegistryState(server, registry.off, launchScopeFromContext(registry.context));

  // "Connected" only after a real handshake (`mcpServerStatus`); a command server is "On".
  const status = mcpServerStatus(server, registry);
  const wantsSignIn = mcpStatusWantsSignIn(status);
  const statusView = mcpAccountStatus(state, status, signingIn, isWeb, scopes.currentProject?.name);

  const savePatch = async (patch: Partial<McpRegistryServer>) => {
    setBusy(true);
    try {
      const next: McpRegistryServer = {
        ...server,
        ...patch,
        catalogueId: server.catalogueId ?? entry.id,
      };
      const err = await registry.saveServer(next, [], "edit", { original: server });
      if (err) {
        showToast({ tone: "error", title: `Couldn't update ${entry.name}`, message: err });
        setLabel(shownLabel);
      }
    } finally {
      setBusy(false);
    }
  };

  const commitLabel = () => {
    const trimmed = label.trim();
    if (!trimmed || trimmed === shownLabel) { setLabel(shownLabel); return; }
    void savePatch({ label: trimmed });
  };

  const handleSignOut = async () => {
    setBusy(true);
    try {
      const error = await registry.signOut(server.name);
      showToast(error
        ? { tone: "error", title: `Couldn't sign out of ${shownLabel}`, message: error }
        : { tone: "success", title: `Signed out of ${shownLabel}`, message: MCP_CHATS_PICK_UP });
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    const displayName = server.label || server.name;
    const ok = await confirmDialog({
      title: `Disconnect ${displayName}?`,
      message: `Removes this ${entry.name} connection and its saved credentials from your ${BRAND.NAME} account.`,
      confirmLabel: "Disconnect",
      destructive: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      const err = await registry.removeServer(server.name);
      if (err) showToast({ tone: "error", title: `Couldn't disconnect ${entry.name}`, message: err });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="ade-app-account">
      <IntegrationAccountHeader
        label={label}
        placeholder={entry.name}
        disabled={editingAccess || busy || signingIn || registry.phase !== "ready"}
        readOnly={isWeb}
        onChangeLabel={setLabel}
        onCommitLabel={commitLabel}
        statusTone={statusView.tone}
        statusText={statusView.text}
        statusHint={server.name !== entry.id ? server.name : null}
        actions={(
          <>
            {signingIn ? (
              <Button size="sm" variant="ghost" casing="sentence" onClick={() => registry.cancelSignIn(server.name)}>
                Cancel sign-in
              </Button>
            ) : !isWeb && state === "on" && wantsSignIn ? (
              <Button
                size="sm"
                variant="outline"
                casing="sentence"
                disabled={busy || signingIn || registry.phase !== "ready"}
                onClick={() => void signInWithToast(server)}
              >
                {status.kind === "sign-in-expired" ? "Sign in again" : "Sign in"}
              </Button>
            ) : null}
            {!isWeb && !signingIn && registry.check?.signIns.get(server.name)?.state === "valid" ? (
              <Button size="sm" variant="ghost" casing="sentence" disabled={editingAccess || busy || registry.phase !== "ready"}
                onClick={() => void handleSignOut()}>Sign out</Button>
            ) : null}
            {!isWeb && state === "on" && server.transport !== "stdio" && (status.kind === "failed" || status.kind === "connected") ? (
              <Button
                size="sm"
                variant="ghost"
                casing="sentence"
                disabled={busy}
                onClick={() => void registry.recheck(server.name)}
              >
                {status.kind === "failed" ? "Retry" : "Check again"}
              </Button>
            ) : null}
            {!isWeb ? (
              <Button size="sm" variant="outline" casing="sentence" disabled={editingAccess || busy || signingIn || registry.phase !== "ready"}
                onClick={() => setEditing(server)}>Edit connection</Button>
            ) : null}
            {!isWeb ? (
              <Button
                size="sm"
                variant="danger"
                casing="sentence"
                disabled={editingAccess || busy || signingIn || registry.phase !== "ready"}
                onClick={() => void handleDisconnect()}
              >
                Disconnect
              </Button>
            ) : null}
          </>
        )}
      />

      {!isWeb && state === "on" && (status.kind === "missing-key" || status.kind === "command-missing") ? (
        <p className="ade-mcp-dlg-hint">{status.kind === "missing-key"
          ? "Choose Edit connection to add the missing key. Chats skip this server until you do."
          : "Install the command on this computer or choose Edit connection to correct its path."}</p>
      ) : null}
      <ModernRows>
        <McpAccessEditor server={server} onDraftChange={setEditingAccess} registry={registry} scopes={scopes} disabled={busy || signingIn} readOnly={isWeb} />
        <ModernRow
          title="Permissions"
          hint={`Direct ${entry.publisher} connector.`}
          control={<span className="ade-app-default">Follows chat access level</span>}
        />
      </ModernRows>
      {editing ? (
        <McpServerDialog editing={editing} existingNames={registry.servers.map((s) => s.name)}
          heldSecretKeys={registry.check?.heldSecretKeys ?? null} scopes={scopes}
          onClose={() => setEditing(null)}
          onSave={async (next, secrets) => {
            const err = await registry.saveServer(next, secrets, "edit", { original: editing });
            if (err) return err;
            showToast({ tone: "success", title: `Saved ${next.label || next.name}`, message: MCP_CHATS_PICK_UP });
            setEditing(null);
            return null;
          }} />
      ) : null}
    </section>
  );
}

export function VendorMcpAppPage({
  entry,
  registry,
  scopes,
  onOpenAdvanced,
}: {
  entry: McpCatalogueEntry;
  registry: McpRegistryApi;
  scopes: IntegrationScopesState;
  onOpenAdvanced: () => void;
}) {
  const isWeb = isWebClientMode();
  const brand = mcpCatalogueBrand(entry);
  const [searchParams] = useSearchParams();
  const focusAccount = searchParams.get("mcpServer");
  const accounts = useMemo(() => {
    const list = registry.servers.filter((server) => matchMcpCatalogue(server)?.id === entry.id);
    // Open the requested account first when following Manage from a project
    // or the server list. Preserve the order of every other account.
    const at = focusAccount ? list.findIndex((server) => server.name === focusAccount) : -1;
    if (at > 0) list.unshift(...list.splice(at, 1));
    return list;
  }, [entry.id, focusAccount, registry.servers]);
  const [adding, setAdding] = useState(false);
  const template = useMemo(() => mcpCatalogueServer(entry), [entry]);

  return (
    <div className="ade-ig-page ade-app-page">
      <SettingsSubPageHeader
        icon={(
          <span className="ade-ca-mark" style={{ ...brand.banner, width: 28, height: 28 }} aria-hidden>
            <SolidLogo spec={{ ...brand.logo, size: 16 }} straight />
          </span>
        )}
        iconKey={entry.id}
        title={entry.name}
        subtitle={entry.description}
        backLabel="Back to Integrations"
        actions={accounts.length > 0 && !isWeb ? (
          <Button size="md" variant="outline" casing="sentence" disabled={registry.phase !== "ready"}
            onClick={() => setAdding(true)}>
            <Plus size={13} weight="bold" /> Add another account
          </Button>
        ) : null}
      />

      {isWeb ? (
        <Banner
          layout="inline"
          model={{
            id: `vendor-web-${entry.id}`,
            tone: "neutral",
            title: `Add or change ${entry.name} on your computer.`,
            detail: `Direct connectors store credentials in your ${BRAND.NAME} vault.`,
          }}
        />
      ) : null}

      <McpRegistryUnavailableBanner registry={registry} />
      {registry.phase === "loading" && !accounts.length ? (
        <p role="status">Loading connections…</p>
      ) : accounts.length ? (
        accounts.map((server) => (
          <VendorAccountCard key={mcpConnectionId(server)} entry={entry} server={server}
            registry={registry} scopes={scopes} isWeb={isWeb} />
        ))
      ) : (
        <McpAccountSetup key={entry.id} entry={entry} template={template} registry={registry} scopes={scopes} readOnly={isWeb} />
      )}

      <div className="ade-app-footer-row">
        <p className="ade-app-trust-line">
          By {entry.publisher}.{" "}
          {entry.docsUrl ? (
            <button
              type="button"
              className="ade-app-inline-link"
              onClick={() => openExternalUrl(entry.docsUrl)}
            >
              Docs
            </button>
          ) : null}
        </p>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 14 }}>
          {accounts.length > 0 ? (
            <button type="button" className="ade-app-inline-link" onClick={() => void registry.reload(true)}>
              <ArrowsClockwise size={12} aria-hidden /> Refresh
            </button>
          ) : null}
          {!isWeb ? (
            <button type="button" className="ade-app-inline-link" onClick={onOpenAdvanced}>
              All MCP servers &amp; import
            </button>
          ) : null}
        </div>
      </div>

      {adding ? (
        <McpAccountSetup key={entry.id} entry={entry} template={template} registry={registry} scopes={scopes} onClose={() => setAdding(false)} />
      ) : null}
    </div>
  );
}

/** Looks up the full catalogue entry inside this lazy chunk so `settingsTabContent` stays off `mcpCatalogueEntries`. */
export function VendorMcpAppPageById({
  entryId,
  registry,
  scopes,
  onOpenAdvanced,
}: {
  entryId: string;
  registry: McpRegistryApi;
  scopes: IntegrationScopesState;
  onOpenAdvanced: () => void;
}) {
  const entry = mcpCatalogueEntry(entryId);
  if (!entry) return null;
  return (
    <VendorMcpAppPage
      entry={entry}
      registry={registry}
      scopes={scopes}
      onOpenAdvanced={onOpenAdvanced}
    />
  );
}
