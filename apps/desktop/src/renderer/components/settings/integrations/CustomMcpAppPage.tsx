/**
 * Unified detail page for a custom user-added MCP server.
 *
 * Uses the same layout, hero, Computers + Projects pickers, status header,
 * and action controls as `VendorMcpAppPage` and `ComposioAppPage` — replacing
 * the legacy inline 3-toggle card row.
 */

import { useEffect, useMemo, useState } from "react";
import { CheckCircle, Key, PencilSimple, Plugs, Trash, Warning } from "@phosphor-icons/react";
import {
  MCP_TRANSPORT_LABEL,
  mcpRegistryState,
  mcpSecretVaultKey,
  type McpRegistryServer,
  type McpSecretField,
} from "../../../../shared/mcpRegistry";
import {
  DEFAULT_WHERE_SCOPE,
  normalizeWhereScope,
  type WhereScope,
} from "../../../../shared/whereScope";
import { BRAND } from "../../../../shared/brand";
import { isWebClientMode } from "../../../lib/webClientMode";
import { isImeComposing } from "../../../lib/imeComposition";
import { showToast } from "../../app/toast/toastStore";
import { Button } from "../../ui/Button";
import { confirmDialog } from "../../ui/dialog";
import { Banner } from "../../ui/notice";
import { ModernRow, ModernRows, ModernSection } from "../primitives";
import { McpAccessEditor } from "../mcp/McpConnectionAccess";
import { McpAccountSetup } from "../mcp/McpAccountSetup";
import { McpSecretWarnings } from "../mcp/McpSecretWarnings";
import { McpServerDialog } from "../mcp/McpServerDialog";
import { useMcpSignIn } from "../mcp/mcpSignIn";
import { launchScopeFromContext, missingMcpSecrets, type McpRegistryApi } from "../mcp/useMcpRegistry";
import {
  mcpServerStatus,
  mcpServerStatusView,
  mcpServerTargetLine,
  mcpStatusWantsSignIn,
  type McpSignInStatus,
} from "../mcp/mcpServerStatus";
import type { IntegrationScopesState } from "./useIntegrationScopes";
import {
  IntegrationAccountHeader,
  type IntegrationStatusTone,
} from "./integrationAppShared";
import "./integrationPage.css";
import "./connectApps.css";
import "../mcp/mcpServers.css";

function expiresLine(expiresAt: string | null, where: WhereScope): string {
  const scopeText = where.mode === "everywhere"
    ? `Available in allowed ${BRAND.NAME} projects across your computers.`
    : `Available in allowed ${BRAND.NAME} projects on the selected computers.`;
  if (!expiresAt) return scopeText;
  const ms = Date.parse(expiresAt) - Date.now();
  const days = Math.floor(ms / 86_400_000);
  const when = days >= 2 ? `in ${days} days` : ms > 3_600_000 ? `in ${Math.round(ms / 3_600_000)} hours` : "soon";
  return `${scopeText} Runs out ${when}.`;
}

function signInAsk(name: string, status: McpSignInStatus, where: WhereScope): string {
  const scopeText = where.mode === "everywhere"
    ? `Your sign-in follows this connection’s ${BRAND.NAME} project and computer settings.`
    : `Sign in once here for the computers selected above.`;
  switch (status.kind) {
    case "sign-in-expired":
      return `Your sign-in to ${name} ran out, so it is held back from agents until you sign in again.`;
    case "sign-in-to-use": {
      let open = "";
      if (status.openTools === 0) open = " None of them work without it.";
      else if (status.openTools != null) open = ` ${status.openTools} of its ${status.toolCount} tools work without it.`;
      return `${name} answers, but its tools need you to sign in.${open} ${scopeText}`;
    }
    case "needs-sign-in":
      return status.heldBack
        ? `${name} needs you to sign in. Until you do, it is held back from agents. ${scopeText}`
        : `An agent's tool call to ${name} was turned away because nobody has signed in. ${scopeText}`;
  }
}

function SecretValueRow({
  field,
  name,
  saved,
  disabled,
  onSave,
}: {
  field: McpSecretField;
  name: string;
  saved: boolean;
  disabled: boolean;
  onSave: (value: string) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(!saved);
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setEditing(!saved);
  }, [saved]);

  const submit = async () => {
    if (!value || disabled || saving) return;
    setSaving(true);
    const ok = await onSave(value);
    setSaving(false);
    if (ok) {
      setValue("");
      setEditing(false);
    }
  };

  return (
    <ModernRow
      title={<span className="ade-modern-code">{name}</span>}
      hint={saved
        ? `Saved encrypted in your ${BRAND.NAME} vault.`
        : `Missing on this computer. ${field === "header" ? "Header" : "Variable"} will be omitted until saved.`}
      control={editing ? (
        <div className="ade-mcp-secret">
          <input
            className="kit-input"
            data-size="sm"
            type="password"
            autoComplete="off"
            aria-label={`Value of ${name}`}
            placeholder={saved ? "New value" : "Enter value"}
            value={value}
            disabled={disabled || saving}
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={(event) => {
              if (isImeComposing(event)) return;
              if (event.key === "Enter") void submit();
            }}
          />
          <Button size="sm" variant="primary" casing="sentence" disabled={disabled || saving || !value} onClick={() => void submit()}>
            Save
          </Button>
          {saved ? (
            <Button size="sm" variant="ghost" casing="sentence" disabled={saving} onClick={() => { setValue(""); setEditing(false); }}>
              Cancel
            </Button>
          ) : null}
        </div>
      ) : (
        <div className="ade-mcp-inline-actions">
          <span className="kit-tag" data-tone="ok">Saved</span>
          {!disabled ? (
            <Button size="sm" variant="ghost" casing="sentence" onClick={() => setEditing(true)}>
              Replace
            </Button>
          ) : null}
        </div>
      )}
    />
  );
}

export function CustomMcpAppPage({
  serverName,
  registry,
  scopes,
  onRemoved,
  onOpenAllMcp,
  onOpenAccount,
}: {
  serverName: string;
  registry: McpRegistryApi;
  scopes: IntegrationScopesState;
  onRemoved: () => void;
  onOpenAllMcp: () => void;
  onOpenAccount: (name: string) => void;
}) {
  const isWeb = isWebClientMode();
  const server = useMemo(
    () =>
      registry.servers.find((entry) => entry.name === serverName)
      ?? registry.servers.find((entry) => entry.name.toLowerCase() === serverName.toLowerCase())
      ?? null,
    [registry.servers, serverName],
  );

  const [label, setLabel] = useState(server?.label || server?.name || serverName);
  const [busy, setBusy] = useState(false);
  const [editingDialog, setEditingDialog] = useState<McpRegistryServer | null>(null);
  const [adding, setAdding] = useState(false);
  const { signingIn: signingInName, signIn: signInWithToast } = useMcpSignIn({ signIn: registry.signIn });

  useEffect(() => {
    if (server) setLabel(server.label || server.name);
  }, [server]);

  const where = normalizeWhereScope(server?.where ?? DEFAULT_WHERE_SCOPE);

  const state = useMemo(() => {
    if (!server) return "off-account" as const;
    return mcpRegistryState(server, registry.off, launchScopeFromContext(registry.context));
  }, [registry.context, registry.off, server]);

  const status = useMemo(
    () => (server ? mcpServerStatus(server, registry) : null),
    [registry, server],
  );
  const signingIn = Boolean(server && signingInName === server.name);
  const signIn = server ? (registry.check?.signIns.get(server.name) ?? null) : null;
  const wantsSignIn = Boolean(status && mcpStatusWantsSignIn(status));
  const commandMissing = Boolean(server && registry.check?.missingCommands.has(server.name));
  const missingSecrets = useMemo(
    () => (server && registry.check ? missingMcpSecrets(server, registry.check.heldSecretKeys) : []),
    [registry.check, server],
  );

  const statusView = useMemo((): { tone: IntegrationStatusTone; text: string } => {
    if (!server) return { tone: "neutral", text: "Not found" };
    if (!server.enabled) return { tone: "warn", text: "Turned off" };
    if (state === "off-machine") return { tone: "neutral", text: "Off on this computer" };
    if (state === "off-project") return { tone: "neutral", text: scopes.currentProject ? `Off in ${scopes.currentProject.name}` : "Limited to selected projects" };
    if (signingIn) return { tone: "checking", text: "Waiting for sign-in…" };
    if (isWeb) return { tone: "neutral", text: "On your computers" };
    if (!status) return { tone: "neutral", text: "On" };
    const view = mcpServerStatusView(status);
    return {
      tone: status.kind === "checking" ? "checking" : view.tone,
      text: view.detail ? `${view.label}: ${view.detail}` : view.label,
    };
  }, [isWeb, scopes.currentProject, server, signingIn, state, status]);

  if (!server) {
    return (
      <div className="ade-ig-page ade-app-page">
        <div className="ade-mcp-empty">
          {registry.phase === "loading"
            ? "Loading…"
            : `No MCP server named "${serverName}" was found in your account.`}
        </div>
        <div className="ade-app-footer-row">
          <button type="button" className="ade-app-inline-link" onClick={onOpenAllMcp}>
            All MCP servers &amp; import
          </button>
        </div>
      </div>
    );
  }

  const ready = !isWeb && registry.phase === "ready";
  const remote = server.transport !== "stdio";
  const target = mcpServerTargetLine(server);

  const savePatch = async (patch: Partial<McpRegistryServer>) => {
    setBusy(true);
    try {
      const next: McpRegistryServer = { ...server, ...patch };
      const err = await registry.saveServer(next, [], "edit", { original: server });
      if (err) {
        showToast({ tone: "error", title: `Couldn't update ${server.label || server.name}`, message: err });
        return;
      }
    } finally {
      setBusy(false);
    }
  };

  const commitLabel = () => {
    const trimmed = label.trim();
    const current = server.label || server.name;
    if (!trimmed || trimmed === current) {
      setLabel(current);
      return;
    }
    void savePatch({ label: trimmed === server.name ? undefined : trimmed });
  };

  const handleRemove = async () => {
    const displayName = server.label || server.name;
    const confirmed = await confirmDialog({
      title: `Remove ${displayName}?`,
      message: `Removes ${displayName} and its saved credentials from your ${BRAND.NAME} account on every computer. Running chats keep it.`,
      confirmLabel: "Remove",
      destructive: true,
    });
    if (!confirmed) return;
    setBusy(true);
    try {
      const err = await registry.removeServer(server.name);
      if (err) {
        showToast({ tone: "error", title: `Couldn't remove ${displayName}`, message: err });
        return;
      }
      showToast({ tone: "success", title: `Removed ${displayName}` });
      onRemoved();
    } finally {
      setBusy(false);
    }
  };

  const handleSignOut = async () => {
    setBusy(true);
    try {
      const err = await registry.signOut(server.name);
      if (err) {
        showToast({ tone: "error", title: `Couldn't sign out of ${server.name}`, message: err });
        return;
      }
      showToast({
        tone: "success",
        title: `Signed out of ${server.name}`,
        message: "New chats start it signed out. Revoke the token on the server's site to end it there too.",
      });
    } finally {
      setBusy(false);
    }
  };

  const secretFields: Array<{ field: McpSecretField; name: string }> = [
    ...server.headerNames.map((name) => ({ field: "header" as const, name })),
    ...server.envNames.map((name) => ({ field: "env" as const, name })),
  ];
  const showSignInSection =
    !isWeb
    && remote
    && server.enabled
    && (signingIn || signIn?.state === "valid" || wantsSignIn || state === "off-machine");

  return (
    <div className="ade-ig-page ade-app-page" data-testid={`custom-mcp-page-${server.name}`}>
      <header className="ade-app-hero">
        <span className="ade-ca-mark" data-plain="true" style={{ width: 56, height: 56 }} aria-hidden>
          <Plugs size={28} weight="duotone" />
        </span>
        <div className="ade-app-hero-text">
          <div className="ade-mcp-hero-heading">
            <h2>{server.label || server.name}</h2>
            <span className="kit-tag">{MCP_TRANSPORT_LABEL[server.transport]}</span>
          </div>
          <p className="ade-mcp-hero-target" title={target}>{target}</p>
        </div>
        <div className="ade-app-hero-actions">
          {!isWeb && (remote || server.envNames.length > 0) ? (
            <Button size="md" variant="outline" casing="sentence" disabled={busy || !ready || signingIn}
              onClick={() => setAdding(true)}>Add another account</Button>
          ) : null}
          {!isWeb ? (
            <Button
              size="md"
              variant="outline"
              casing="sentence"
              disabled={busy || !ready}
              onClick={() => setEditingDialog(server)}
            >
              <PencilSimple size={13} weight="bold" />
              Edit
            </Button>
          ) : null}
          {!isWeb ? (
            <Button
              size="md"
              variant="danger"
              casing="sentence"
              disabled={busy || !ready}
              onClick={() => void handleRemove()}
            >
              <Trash size={13} />
              Remove
            </Button>
          ) : null}
        </div>
      </header>

      {isWeb ? (
        <Banner
          layout="inline"
          model={{
            id: `custom-mcp-web-${server.name}`,
            tone: "neutral",
            title: `Edit ${server.label || server.name} on your computer.`,
            detail: `Custom MCP connectors store credentials in your ${BRAND.NAME} vault.`,
          }}
        />
      ) : null}

      {state === "on" && status?.kind === "failed" ? (
        <Banner
          layout="inline"
          testId={`mcp-connection-failed-${server.name}`}
          model={{
            id: `mcp-connection-failed-${server.name}`,
            tone: "warning",
            title: "Can't connect",
            detail: status.reason,
            report: false,
            actions: [
              { label: "Retry", onClick: () => void registry.recheck(server.name) },
              ...(!isWeb ? [{ label: "Edit", onClick: () => setEditingDialog(server), disabled: !ready }] : []),
            ],
          }}
        />
      ) : null}

      {commandMissing ? (
        <Banner
          layout="inline"
          model={{
            id: `mcp-command-missing-${server.name}`,
            tone: "warning",
            title: `${server.command} was not found on this computer`,
            detail: "Install it on this computer, or restrict Computers below so it only runs where installed.",
            report: false,
          }}
        />
      ) : null}

      <section className="ade-app-account">
        <IntegrationAccountHeader
          label={label}
          placeholder={server.name}
          disabled={busy || !ready}
          readOnly={isWeb}
          onChangeLabel={setLabel}
          onCommitLabel={commitLabel}
          statusTone={statusView.tone}
          statusText={statusView.text}
          statusHint={server.label && server.label !== server.name ? server.name : null}
          actions={(
            <>
              {signingIn ? (
                <Button size="sm" variant="ghost" casing="sentence" onClick={() => registry.cancelSignIn(server.name)}>
                  Cancel sign-in
                </Button>
              ) : !isWeb && server.enabled && state === "on" && wantsSignIn ? (
                <Button
                  size="sm"
                  variant="primary"
                  casing="sentence"
                  disabled={busy || signingIn || !ready}
                  onClick={() => void signInWithToast(server)}
                >
                  {status?.kind === "sign-in-expired" ? "Sign in again" : "Sign in"}
                </Button>
              ) : null}
              {!isWeb && server.enabled && remote && (status?.kind === "failed" || status?.kind === "connected") ? (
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
            </>
          )}
        />

        <ModernRows>
          <McpAccessEditor server={server} registry={registry} scopes={scopes} disabled={busy || signingIn} readOnly={isWeb} />
          <ModernRow
            title="Permissions"
            hint="Direct MCP connector."
            control={<span className="ade-app-default">Follows chat access level</span>}
          />
        </ModernRows>
      </section>

      {showSignInSection || secretFields.length > 0 ? (
        <ModernSection
          group={`custom-mcp-auth-${server.name}`}
          title="Sign-in & credentials"
          hint={where.mode === "everywhere"
            ? `Stored encrypted in your ${BRAND.NAME} vault and synced to all your computers.`
            : `Stored encrypted in your ${BRAND.NAME} vault and synced only to the computers selected above.`}
        >
          {showSignInSection ? (
            signingIn ? (
              <div className="ade-modern-note" data-mcp-sign-in="waiting">
                <Key size={14} weight="fill" />
                <div className="ade-modern-note-body">
                  <span>Finish signing in to {server.label || server.name} in your browser. {BRAND.NAME} is waiting for it.</span>
                  <div className="ade-mcp-secret">
                    <Button size="sm" variant="ghost" casing="sentence" onClick={() => registry.cancelSignIn(server.name)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              </div>
            ) : signIn?.state === "valid" ? (
              <div className="ade-modern-note" data-tone="ok" data-mcp-sign-in="valid">
                <CheckCircle size={14} weight="fill" />
                <div className="ade-modern-note-body">
                  <span>{expiresLine(signIn.expiresAt, where)}</span>
                  <div className="ade-mcp-secret">
                    <Button size="sm" variant="outline" casing="sentence" disabled={busy || !ready} onClick={() => void signInWithToast(server)}>
                      Sign in again
                    </Button>
                    <Button size="sm" variant="ghost" casing="sentence" disabled={busy || !ready} onClick={() => void handleSignOut()}>
                      Sign out
                    </Button>
                  </div>
                </div>
              </div>
            ) : status && mcpStatusWantsSignIn(status) ? (
              <div className="ade-modern-note" data-tone="warn" data-mcp-sign-in={status.kind === "sign-in-expired" ? "expired" : status.kind}>
                <Warning size={14} weight="fill" />
                <div className="ade-modern-note-body">
                  <span>{signInAsk(server.label || server.name, status as McpSignInStatus, where)}</span>
                  <div className="ade-mcp-secret">
                    <Button size="sm" variant="primary" casing="sentence" disabled={busy || !ready} onClick={() => void signInWithToast(server)}>
                      Sign in
                    </Button>
                  </div>
                </div>
              </div>
            ) : null
          ) : null}

          {secretFields.length > 0 ? (
            <ModernRows>
              {secretFields.map(({ field, name }) => {
                const held = registry.check
                  ? registry.check.heldSecretKeys.has(mcpSecretVaultKey(server, field, name))
                  : !missingSecrets.some((m) => m.field === field && m.name === name);
                return (
                  <SecretValueRow
                    key={`${field}:${name}`}
                    field={field}
                    name={name}
                    saved={held}
                    disabled={busy || !ready}
                    onSave={async (val) => {
                      const err = await registry.setSecret(server.name, field, name, val);
                      if (err) {
                        showToast({ tone: "error", title: `Couldn't save ${name}`, message: err });
                        return false;
                      }
                      showToast({ tone: "success", title: `Saved ${name}` });
                      return true;
                    }}
                  />
                );
              })}
            </ModernRows>
          ) : null}
        </ModernSection>
      ) : null}

      <ModernSection group={`custom-mcp-conn-${server.name}`} title="Connection">
        <ModernRows>
          <ModernRow
            title="Server ID"
            hint="Tools appear to agents under this name."
            control={<span className="ade-modern-code">{server.name}</span>}
          />
          <ModernRow
            title="Transport"
            control={<span className="kit-tag">{MCP_TRANSPORT_LABEL[server.transport]}</span>}
          />
          <ModernRow
            title={remote ? "Endpoint URL" : "Command"}
            hint={<span className="ade-modern-code" title={target}>{target}</span>}
          />
        </ModernRows>
        <McpSecretWarnings server={server} />
      </ModernSection>

      <div className="ade-app-footer-row">
        <p className="ade-app-trust-line">
          Custom MCP server in your {BRAND.NAME} account.
        </p>
        <button type="button" className="ade-app-inline-link" onClick={onOpenAllMcp}>
          All MCP servers &amp; import
        </button>
      </div>

      {adding ? (
        <McpAccountSetup template={server} registry={registry} scopes={scopes}
          onClose={() => setAdding(false)} onCreated={onOpenAccount} />
      ) : null}
      {editingDialog ? (
        <McpServerDialog
          editing={editingDialog}
          existingNames={registry.servers.map((entry) => entry.name)}
          heldSecretKeys={registry.check?.heldSecretKeys ?? null}
          scopes={scopes}
          onClose={() => setEditingDialog(null)}
          onSave={async (nextServer, secrets) => {
            const err = await registry.saveServer(nextServer, secrets, "edit", { original: editingDialog });
            if (err) return err;
            showToast({ tone: "success", title: `Saved ${nextServer.label || nextServer.name}`, message: "New chats pick this up automatically." });
            setEditingDialog(null);
            return null;
          }}
        />
      ) : null}
    </div>
  );
}
