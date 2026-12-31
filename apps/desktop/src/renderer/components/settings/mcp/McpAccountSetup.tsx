import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ArrowSquareOut } from "@phosphor-icons/react";
import { BRAND } from "../../../../shared/brand";
import { mcpCatalogueSecretValue, mcpCatalogueServer, type McpCatalogueEntry } from "../../../../shared/mcpCatalogue";
import { mcpServiceKey } from "../../../../shared/mcpProjectAccess";
import { nextUniqueMcpServerName, type McpRegistryServer } from "../../../../shared/mcpRegistry";
import type { WhereScope, ProjectsScope } from "../../../../shared/whereScope";
import { isImeComposing } from "../../../lib/imeComposition";
import { openExternalUrl } from "../../../lib/openExternal";
import { showToast } from "../../app/toast/toastStore";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/dialog";
import { Banner } from "../../ui/notice";
import { ModernRow, ModernRows } from "../primitives";
import { accountLabelHints, IntegrationScopeRows } from "../integrations/integrationAppShared";
import type { IntegrationScopesState } from "../integrations/useIntegrationScopes";
import { McpProjectExceptions, useMcpAccountChoice } from "./McpConnectionAccess";
import { MCP_CHATS_PICK_UP } from "./mcpChatsPickUp";
import { mcpServerStatus, mcpStatusWantsSignIn } from "./mcpServerStatus";
import type { McpRegistryApi, McpSecretValue } from "./useMcpRegistry";

/**
 * A first connection uses the account defaults. An additional account starts
 * at the current project, with an explicit choice about the other accounts.
 * Custom servers reuse their definition and field names, never saved values.
 */
export function McpAccountSetup({ entry, template, scopes, registry, onClose, onCreated, readOnly = false }: {
  entry?: McpCatalogueEntry;
  template: McpRegistryServer;
  scopes: IntegrationScopesState;
  registry: McpRegistryApi;
  /** Additional accounts are presented in a dismissible dialog. */
  onClose?: () => void;
  onCreated?: (name: string) => void;
  readOnly?: boolean;
}) {
  const additional = Boolean(onClose);
  const service = mcpServiceKey(template);
  const baseName = entry?.id ?? template.groupId ?? template.name;
  const title = entry?.name ?? baseName;
  const accounts = useMemo(() => registry.servers.filter((server) => mcpServiceKey(server) === service), [registry.servers, service]);
  const [accountName, setAccountName] = useState("");
  const [chosenWhere, setWhere] = useState<WhereScope | null>(null);
  const { suggestedPlaceholder, duplicateNameError: duplicate } = accountLabelHints(
    accounts.map((server) => server.label || server.name), accountName,
  );
  const [override, setOverride] = useState<ProjectsScope | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  const where = chosenWhere ?? scopes.defaultWhereForNewConnection();
  const projects = override ?? scopes.defaultProjectsForApp(additional ? "current_project" : "all_projects");
  const label = accountName.trim();
  const command = template.transport === "stdio";
  const specs = entry?.secrets ?? (command ? template.envNames : template.headerNames).map((name) => ({ name, label: name }));
  // A plain URL does not imply OAuth. Follow the original account's
  // sign-in method if known. Otherwise let the new account's own check decide.
  const authorize = entry ? entry.auth === "oauth" : !command && (
    registry.check?.signIns.has(template.name) || mcpStatusWantsSignIn(mcpServerStatus(template, registry))
  );
  const working = pending !== null;
  const locked = readOnly || registry.phase !== "ready" || working;
  const review = useMcpAccountChoice({
    server: template, index: registry.index, scopes, projects, where, disabled: locked, label, title,
  });
  const incomplete = locked || Boolean(duplicate) || (additional && !label) || review.needsConfirmation
    || (where.mode === "only" && !where.machines.length) || (projects.mode === "only" && !projects.projects.length)
    || specs.some((spec) => !values[spec.name]?.trim());

  useEffect(() => () => abort.current?.abort(), []);

  const connect = async () => {
    if (incomplete || abort.current) return;
    const name = nextUniqueMcpServerName(baseName, additional ? label : undefined, registry.servers.map((s) => s.name));
    const server: McpRegistryServer = entry
      ? mcpCatalogueServer(entry, { name, label, where, projects })
      : { ...template, name, label, groupId: baseName, enabled: true, where, projects };
    const secrets: McpSecretValue[] = specs.map((spec) => ({
      name: spec.name, field: command ? "env" : "header",
      value: mcpCatalogueSecretValue(entry ?? null, spec.name, values[spec.name]?.trim() ?? ""),
    }));
    const controller = new AbortController();
    abort.current = controller;
    setPending(name);
    setError(null);
    try {
      const problem = await registry.saveServer(server, secrets, "create", {
        authorize, signal: controller.signal,
        choice: review.choice,
      });
      if (problem) {
        if (!controller.signal.aborted) setError(problem);
        return;
      }
      setValues({});
      showToast({
        tone: "success", title: `Saved ${label || title}`,
        message: command ? MCP_CHATS_PICK_UP : "Check the connection status in Integrations.",
      });
      onCreated?.(name);
      onClose?.();
    } finally {
      abort.current = null;
      setPending(null);
    }
  };

  const cancel = () => {
    if (working && !authorize) return;
    abort.current?.abort();
    onClose?.();
  };
  const action = authorize ? `Continue with ${title}` : `Connect ${title}`;
  const buttons = (
    <>
      {additional || (working && authorize) ? (
        <Button size="md" variant="ghost" casing="sentence" disabled={working && !authorize} onClick={cancel}>
          {working && authorize ? "Cancel sign-in" : "Cancel"}
        </Button>
      ) : null}
      <Button size="md" variant="primary" casing="sentence" disabled={incomplete} onClick={() => void connect()}>
        {working ? authorize ? "Waiting for browser…" : "Saving…" : action}
      </Button>
    </>
  );

  const submitOnEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter" || isImeComposing(event)) return;
    event.preventDefault();
    void connect();
  };

  const form = (
    <div className="ade-app-add-form">
      <ModernRows>
        <ModernRow title="Account name" hint={duplicate || (additional ? "Give this account a distinct name." : "Optional. Helps tell accounts apart.")}
          control={(
            <input type="text" className="kit-input" data-ph-mask="" data-size="sm" maxLength={80} value={accountName}
              placeholder={additional ? suggestedPlaceholder : title} aria-label="Account name"
              aria-invalid={Boolean(duplicate)} disabled={locked} onChange={(event) => setAccountName(event.target.value)} onKeyDown={submitOnEnter} />
          )}
        />
        <IntegrationScopeRows where={where} projects={projects} scopes={scopes} disabled={locked} inDialog={additional}
          hidePersonalChats defaultScopeKind="all_projects" appName={title}
          readOnlyHint={readOnly ? "Set on your computer." : null}
          onChangeWhere={setWhere}
          onChangeProjects={setOverride}
        />
        {!review.choice ? (
          <McpProjectExceptions server={{ ...template, name: baseName, connectionId: "new" }}
            projects={projects} scopes={scopes} index={registry.index} />
        ) : null}
      </ModernRows>
      {review.controls}
      {specs.length && !readOnly ? (
        <ModernRows>
          {specs.map((spec) => (
            <ModernRow key={spec.name} title={spec.label} hint="Saved in your encrypted account vault."
              control={(
                <input type="password" className="kit-input" data-size="sm" autoComplete="off" value={values[spec.name] ?? ""}
                  placeholder={spec.label} aria-label={spec.label} disabled={locked}
                  onChange={(event) => setValues({ ...values, [spec.name]: event.target.value })} onKeyDown={submitOnEnter} />
              )}
            />
          ))}
          {entry?.tokenUrl ? (
            <ModernRow title={`Create a ${title} key`} control={(
              <Button size="sm" variant="ghost" casing="sentence" onClick={() => openExternalUrl(entry.tokenUrl!)}>
                Open <ArrowSquareOut size={12} aria-hidden />
              </Button>
            )} />
          ) : null}
        </ModernRows>
      ) : null}
      {error ? <Banner layout="inline" model={{ id: "mcp-connect-error", tone: "error", title: error }} /> : null}
      <p className="ade-app-overlap-note">
        {authorize && additional ? `Choose the right account in your browser. ${BRAND.NAME} uses your label to identify this connection. ` : ""}
        {additional && command && !specs.length
          ? "This command has no saved variables. It may use the same local login for both accounts. "
          : "Credentials sync to the computers you choose. "}
        Project access controls where {BRAND.NAME} offers the tools.
      </p>
    </div>
  );

  if (additional) {
    return (
      <Dialog open onOpenChange={(open) => { if (!open) cancel(); }} title={`Add another ${title} account`}
        description="Each account has its own credentials and access." size="md" dismissible={!working} footer={buttons}>
        {form}
      </Dialog>
    );
  }
  return (
    <section data-settings-group={`mcp-connect-${baseName}`} className="ade-ap-section">
      {form}
      {!readOnly ? <div className="ade-mcp-access-actions">{buttons}</div> : null}
    </section>
  );
}
