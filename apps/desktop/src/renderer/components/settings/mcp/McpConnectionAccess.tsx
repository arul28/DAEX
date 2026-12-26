import { useEffect, useId, useMemo, useState } from "react";
import type { McpRegistryServer } from "../../../../shared/mcpRegistry";
import type { McpAccountChoice } from "../../../../shared/mcpRegistration";
import { mcpAccessRow, mcpProjectAccountId, mcpProjectAllowsConnection, mcpServiceKey } from "../../../../shared/mcpProjectAccess";
import {
  findProjectOption, formatProjectsLabel, formatWhereLabel, normalizeProjectsScope, normalizeWhereScope, projectsAllowsProject,
  type ProjectsScope, type WhereScope,
} from "../../../../shared/whereScope";
import { BRAND } from "../../../../shared/brand";
import { Banner } from "../../ui/notice";
import { Button } from "../../ui/Button";
import { showToast } from "../../app/toast/toastStore";
import { ModernRow } from "../primitives";
import { SettingsToggle } from "../primitives/SettingsControls";
import { IntegrationScopeRows, notifyScopeUpdated } from "../integrations/integrationAppShared";
import type { IntegrationScopesState } from "../integrations/useIntegrationScopes";
import type { McpRegistryApi } from "./useMcpRegistry";
import type { McpSettingsIndex } from "./mcpProjectSettings";

/** Show the same replace-or-keep choice for catalog, command, URL, JSON
 * and imports. A change of destination invalidates any earlier consent. */
export function useMcpAccountChoice({
  server, index, scopes, projects, where, disabled, label, title,
}: {
  server: McpRegistryServer | null;
  index?: McpSettingsIndex;
  scopes: IntegrationScopesState;
  projects: ProjectsScope;
  where: WhereScope;
  disabled: boolean;
  label: string;
  title?: string;
}) {
  const name = useId();
  const [accepted, setAccepted] = useState<{ decision: string; mode: "replace" | "alongside" | "share" } | null>(null);
  const service = server ? mcpServiceKey(server) : null;
  useEffect(() => { if (!service) setAccepted(null); }, [service]);
  const accounts = index?.servers.filter((s) => mcpServiceKey(s) === service) ?? [];
  const [first] = projects.projects;
  const single = projects.mode === "only" && projects.projects.length === 1 && first
    ? findProjectOption(scopes.projects, first) : null;
  const project = single && mcpAccessRow(single.key) ? single : null;
  const keys = project ? [project.key, ...(project.aliases ?? [])] : [];
  const previous = project && index?.access(keys);
  const hasChoice = service && previous?.selections[service] !== undefined;
  if (!server || !index || (!accounts.length && !hasChoice)) {
    return { choice: undefined, needsConfirmation: false, controls: null };
  }

  // Renaming the draft cannot turn "alongside" into a replacement. Only
  // a different set of accounts or access rules requires a new decision.
  const off = project ? index.off(keys) : [];
  const decision = JSON.stringify([service, accounts, project?.key, where, projects, previous, off]);
  const current = accepted?.decision === decision ? accepted.mode : null;
  const account = label || "this account";
  if (project && previous) {
    const selected = accounts.filter((s) => mcpProjectAllowsConnection(s, keys, previous) && !off.includes(s.name));
    const labels = selected.map((s) => s.label || s.name).join(", ");
    const alongside = current === "alongside";
    const changed = selected.length > 0 && accepted != null && !current;
    const choice: McpAccountChoice = {
      projectKey: project.key, aliases: project.aliases, previous, keep: alongside ? selected.map(mcpProjectAccountId) : [],
    };
    return {
      choice, needsConfirmation: changed,
      controls: (
        <fieldset className="ade-mcp-account-choice" disabled={disabled} data-ph-mask="">
          <legend>{project.name}</legend>
          {changed ? <p role="status">Access changed. Choose which accounts to use again.</p> : null}
          {selected.length ? (
            <>
              <label><input type="radio" name={name} checked={!changed && !alongside} onChange={() => setAccepted({ decision, mode: "replace" })} />
                Use {account} instead of {labels}</label>
              <label><input type="radio" name={name} checked={alongside} onChange={() => setAccepted({ decision, mode: "alongside" })} />
                Use {account} alongside {labels}</label>
            </>
          ) : <p>Use only {account} for this service in this project.</p>}
          <p>Other projects keep their current accounts. Computer restrictions still apply.</p>
        </fieldset>
      ),
    };
  }
  return {
    choice: undefined, needsConfirmation: current !== "share",
    controls: (
      <label className="ade-mcp-share-confirm" data-ph-mask="">
        <input type="checkbox" checked={current === "share"} disabled={disabled}
          onChange={(event) => setAccepted(event.target.checked ? { decision, mode: "share" } : null)} />
        Allow agents to use multiple {title || "matching"} accounts where access overlaps. Projects with their own choices keep them.
      </label>
    ),
  };
}

/** Only account data is used here. A project preview must never start a remote machine. */
export function McpProjectExceptions({
  server, projects, scopes, index,
}: {
  server?: McpRegistryServer;
  projects: ProjectsScope;
  scopes: IntegrationScopesState;
  index?: McpSettingsIndex;
}) {
  const result = useMemo(() => {
    if (!index || scopes.projectsLoading || scopes.projectsError) return null;
    const excluded: string[] = [];
    let available = 0;
    const service = server ? mcpServiceKey(server) : null;
    for (const project of scopes.projects) {
      const keys = [project.key, ...project.aliases ?? []];
      if (!projectsAllowsProject(projects, keys, false)) continue;
      const rule = index.access(keys);
      const selected = service && rule.selections[service];
      const blocked = server && selected
        ? !mcpProjectAllowsConnection({ ...server, projects }, keys, rule)
        : rule.mode === "only" && projects.mode !== "only";
      if (blocked || (server && index.off(keys).includes(server.name))) excluded.push(project.name);
      else available++;
    }
    return { available, excluded };
  }, [index, projects, scopes.projects, scopes.projectsError, scopes.projectsLoading, server]);
  if (!result || !result.excluded.length) return null;
  return (
    <details className="ade-mcp-exceptions">
      <summary>
        {result.available} {result.available === 1 ? "project allows" : "projects allow"} this connection.
        {" "}{result.excluded.length} {result.excluded.length === 1 ? "has" : "have"} restrictions.
      </summary>
      <p>{result.excluded.join(", ")}. Change these choices in Settings → Your projects.</p>
    </details>
  );
}

type Draft = { original: McpRegistryServer; where: WhereScope; projects: ProjectsScope; enabled: boolean };

/** Keep an entire access change local until Apply, including its original snapshot. */
export function McpAccessEditor({ server, registry, scopes, disabled, readOnly, onDraftChange }: {
  onDraftChange: (dirty: boolean) => void;
  server: McpRegistryServer;
  registry: McpRegistryApi;
  scopes: IntegrationScopesState;
  disabled: boolean;
  readOnly: boolean;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  // Editing the connection and editing access both save the complete row.
  // Keep the other editor closed until Apply or Cancel.
  useEffect(() => () => onDraftChange(false), [onDraftChange]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { where, projects, enabled } = draft ?? {
    where: normalizeWhereScope(server.where), projects: normalizeProjectsScope(server.projects), enabled: server.enabled,
  };
  const update = (patch: Partial<Omit<Draft, "original">>) => {
    setError(null);
    onDraftChange(true);
    setDraft((current) => ({ ...(current ?? { original: server, where, projects, enabled }), ...patch }));
  };
  const apply = async () => {
    if (!draft || saving) return;
    setSaving(true);
    try {
      const result = await registry.saveServer({ ...draft.original, where, projects, enabled }, [], "edit", { original: draft.original });
      if (result) setError(result);
      else {
        setDraft(null);
        onDraftChange(false);
        setError(null);
        notifyScopeUpdated();
      }
    } finally {
      setSaving(false);
    }
  };
  const locked = disabled || saving || readOnly || registry.phase !== "ready";
  const legacy = registry.off.machine.includes(server.name) ? "machine"
    : registry.off.project.includes(server.name) ? "project" : null;
  const clearLegacy = async () => {
    if (!legacy || locked || draft) return;
    setSaving(true);
    try {
      const message = await registry.setLevel(server.name, legacy, true);
      if (message) showToast({ tone: "error", title: `Couldn’t update ${server.label || server.name}`, message });
      else notifyScopeUpdated();
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
      <ModernRow
        title="Enabled"
        hint={enabled ? "Available to agents where allowed below." : "Paused across your account. Saved credentials are kept."}
        control={<SettingsToggle label={`Enable ${server.label || server.name}`} checked={enabled} disabled={locked}
          onChange={(next) => update({ enabled: next })} />}
      />
      {legacy && server.enabled && !readOnly ? (
        <ModernRow title={legacy === "machine" ? "Turned off on this computer" : "Turned off in the open project"}
          hint={`An earlier version of ${BRAND.NAME} saved this exception. Remove it to follow the access settings below.`}
          control={<Button size="sm" casing="sentence" variant="outline" disabled={locked || Boolean(draft)}
            onClick={() => void clearLegacy()}>Remove exception</Button>} />
      ) : null}
      <IntegrationScopeRows
        where={where} projects={projects} scopes={scopes} disabled={locked} hidePersonalChats
        readOnlyHint={readOnly ? "Set on your computer." : null}
        onChangeWhere={(next) => update({ where: next })}
        onChangeProjects={(next) => update({ projects: next })}
      />
      <McpProjectExceptions server={server} projects={projects} scopes={scopes} index={registry.index} />
      {draft ? (
        <div className="ade-mcp-access-actions">
          {error ? <Banner layout="inline" model={{ id: "mcp-access-save", tone: "error", title: error }} />
            : <span role="status">{enabled
            ? `${formatProjectsLabel(projects, scopes.projects)} · ${formatWhereLabel(where, scopes.machines)}`
            : `Off in every ${BRAND.NAME} project`}</span>}
          <Button size="sm" variant="ghost" casing="sentence" disabled={saving}
            onClick={() => { onDraftChange(false); setDraft(null); setError(null); }}>Cancel</Button>
          <Button size="sm" variant="primary" casing="sentence" disabled={locked}
            onClick={() => void apply()}>{saving ? "Saving…" : "Apply changes"}</Button>
        </div>
      ) : null}
    </>
  );
}
