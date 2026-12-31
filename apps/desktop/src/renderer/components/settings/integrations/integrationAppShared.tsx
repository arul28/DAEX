/**
 * Shared primitives and hooks used by both `ComposioAppPage` and
 * `VendorMcpAppPage` so pre-connect state, "Add another account" drafts,
 * scope pickers, overlap notes, account headers, and scope toasts have one
 * single implementation.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { BRAND } from "../../../../shared/brand";
import { SettingsToggle } from "../primitives/SettingsControls";
import { PencilSimple } from "@phosphor-icons/react";
import {
  DAEX_CLOUD_WHERE_KEY,
  MAX_MACHINES_IN_LIST,
  whereAllowsMachine,
  findProjectOption,
  type DefaultAppProjectScope,
  type ProjectsScope,
  type WhereScope,
} from "../../../../shared/whereScope";
import { isImeComposing } from "../../../lib/imeComposition";
import { showToast } from "../../app/toast/toastStore";
import { MCP_CHATS_PICK_UP } from "../mcp/mcpChatsPickUp";
import { ModernRow } from "../primitives";
import { WhereScopePicker } from "./WhereScopePicker";
import { ProjectScopePicker } from "./ProjectScopePicker";
import {
  describeScopeOverlap,
  projectsScopeHint,
  whereScopeHint,
  type IntegrationScopesState,
} from "./useIntegrationScopes";

export type IntegrationStatusTone = "ok" | "checking" | "warn" | "neutral";

export function notifyScopeUpdated(): void {
  showToast({
    id: "integration-scope-updated",
    tone: "info",
    title: "Scope updated",
    message: MCP_CHATS_PICK_UP,
  });
}

export type DraftExistingAccount = {
  displayName: string;
  active: boolean;
  where: WhereScope;
  projects: ProjectsScope;
};

/** Use the same naming guidance across direct MCP and connected apps. */
export function accountLabelHints(names: readonly string[], value: string) {
  const existing = new Set(names.map((name) => name.trim().toLowerCase()).filter(Boolean));
  const suggestedPlaceholder = ["Personal", "Work", "Secondary"].find((name) => !existing.has(name.toLowerCase()))
    ?? `Account ${names.length + 1}`;
  const label = value.trim();
  const duplicateNameError = label && existing.has(label.toLowerCase())
    ? `An account named "${label}" already exists.` : null;
  return { suggestedPlaceholder, duplicateNameError };
}

/** Pre-connect and additional account drafts for connected apps. */
export function useNewAccountDraft({
  resetKey,
  appName,
  defaultScopeKind,
  scopes,
  accounts,
}: {
  resetKey: string;
  appName: string;
  defaultScopeKind: DefaultAppProjectScope;
  scopes: IntegrationScopesState;
  accounts: readonly DraftExistingAccount[];
}) {
  const { defaultWhereForNewConnection, defaultProjectsForApp } = scopes;

  const [preWhere, setPreWhereState] = useState<WhereScope>(() => defaultWhereForNewConnection());
  const [preProjects, setPreProjectsState] = useState<ProjectsScope>(() => defaultProjectsForApp(defaultScopeKind));
  const preEditedRef = useRef({ where: false, projects: false });

  useEffect(() => {
    preEditedRef.current = { where: false, projects: false };
    setPreWhereState(defaultWhereForNewConnection());
    setPreProjectsState(defaultProjectsForApp(defaultScopeKind));
    // Intentionally reset pre-connect defaults only when switching apps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey]);

  useEffect(() => {
    if (!preEditedRef.current.where) setPreWhereState(defaultWhereForNewConnection());
  }, [defaultWhereForNewConnection]);

  useEffect(() => {
    if (!preEditedRef.current.projects) setPreProjectsState(defaultProjectsForApp(defaultScopeKind));
  }, [defaultProjectsForApp, defaultScopeKind]);

  const setPreWhere = useCallback((next: WhereScope) => {
    preEditedRef.current.where = true;
    setPreWhereState(next);
  }, []);

  const setPreProjects = useCallback((next: ProjectsScope) => {
    preEditedRef.current.projects = true;
    setPreProjectsState(next);
  }, []);

  const [addOpen, setAddOpen] = useState(false);
  const [addLabel, setAddLabel] = useState("");
  const [addWhere, setAddWhere] = useState<WhereScope>(() => defaultWhereForNewConnection());
  const [addProjects, setAddProjects] = useState<ProjectsScope>(() => defaultProjectsForApp(defaultScopeKind));

  const openAddDialog = useCallback(() => {
    setAddLabel("");
    setAddWhere(defaultWhereForNewConnection());
    setAddProjects(defaultProjectsForApp(defaultScopeKind));
    setAddOpen(true);
  }, [defaultProjectsForApp, defaultScopeKind, defaultWhereForNewConnection]);

  const { suggestedPlaceholder, duplicateNameError } = accountLabelHints(accounts.map((account) => account.displayName), addLabel);

  const overlapNote = useMemo(() => {
    if (!addOpen || accounts.length === 0) return null;
    for (const existing of accounts) {
      if (!existing.active) continue;
      const overlap = describeScopeOverlap(
        { where: existing.where, projects: existing.projects },
        { where: addWhere, projects: addProjects },
        scopes.machines,
        scopes.projects,
      );
      if (overlap) {
        return `Agents see both ${existing.displayName} and this account on ${overlap}.`;
      }
    }
    return null;
  }, [accounts, addOpen, addProjects, addWhere, scopes.machines, scopes.projects]);

  const firstConnectCta = useMemo(() => {
    if (preProjects.mode === "only" && preProjects.projects.length === 1) {
      const target = findProjectOption(scopes.projects, preProjects.projects[0]!);
      if (target) return `Connect ${appName} for ${target.name}`;
    }
    return `Connect ${appName}`;
  }, [appName, preProjects, scopes.projects]);

  return {
    preWhere,
    setPreWhere,
    preProjects,
    setPreProjects,
    addOpen,
    setAddOpen,
    addLabel,
    setAddLabel,
    addWhere,
    setAddWhere,
    addProjects,
    setAddProjects,
    openAddDialog,
    suggestedPlaceholder,
    duplicateNameError,
    overlapNote,
    firstConnectCta,
  };
}

/** Shared Projects `ModernRow` + `ProjectScopePicker` pair reused across pre-connect, add/import dialogs, and detail pages. */
export function ProjectScopeRow({
  projects,
  scopes,
  disabled,
  inDialog = false,
  hidePersonalChats = false,
  defaultScopeKind,
  appName,
  readOnlyHint,
  onChangeProjects,
}: {
  /** Null while the person still has to choose. */
  projects: ProjectsScope | null;
  scopes: IntegrationScopesState;
  disabled?: boolean;
  inDialog?: boolean;
  hidePersonalChats?: boolean;
  defaultScopeKind?: DefaultAppProjectScope;
  appName?: string;
  readOnlyHint?: string | null;
  onChangeProjects: (next: ProjectsScope) => void;
}) {
  return (
    <ModernRow
      title="Projects"
      hint={readOnlyHint ?? (projects ? projectsScopeHint(projects, defaultScopeKind, appName) : "Choose which projects get it.")}
      control={(
        <ProjectScopePicker
          value={projects}
          projects={scopes.projects}
          loading={scopes.projectsLoading}
          error={scopes.projectsError}
          inDialog={inDialog}
          hidePersonalChats={hidePersonalChats}
          disabled={disabled}
          onChange={onChangeProjects}
        />
      )}
    />
  );
}

/** Shared Computers + Projects `ModernRow` pair for account cards, pre-connect, and dialogs. */
export function IntegrationScopeRows({
  where,
  projects,
  scopes,
  disabled,
  inDialog = false,
  hidePersonalChats = false,
  defaultScopeKind,
  appName,
  readOnlyHint,
  onChangeWhere,
  onChangeProjects,
}: {
  where: WhereScope;
  projects: ProjectsScope;
  scopes: IntegrationScopesState;
  disabled?: boolean;
  inDialog?: boolean;
  hidePersonalChats?: boolean;
  defaultScopeKind?: DefaultAppProjectScope;
  appName?: string;
  readOnlyHint?: string | null;
  onChangeWhere: (next: WhereScope) => void;
  onChangeProjects: (next: ProjectsScope) => void;
}) {
  const cloud = whereAllowsMachine(where, null, true);
  const cloudOnly = cloud && where.mode === "only" && where.machines.length === 1;
  const cloudAtLimit = where.machines.length >= MAX_MACHINES_IN_LIST && !where.machines.includes(DAEX_CLOUD_WHERE_KEY);
  const toggleCloud = (include: boolean) => {
    const others = where.machines.filter((key) => key !== DAEX_CLOUD_WHERE_KEY);
    if (where.mode === "only") {
      onChangeWhere({ mode: "only", machines: include ? [...others, DAEX_CLOUD_WHERE_KEY] : others });
    } else {
      const machines = include ? others : [...others, DAEX_CLOUD_WHERE_KEY];
      onChangeWhere({ mode: machines.length ? "except" : "everywhere", machines });
    }
  };
  return (
    <>
      <ModernRow
        title="Computers"
        hint={readOnlyHint ?? whereScopeHint(where)}
        control={(
          <WhereScopePicker
            value={where}
            machines={scopes.machines}
            loading={scopes.machinesLoading}
            error={scopes.machinesError}
            onRetry={scopes.retryMachines}
            inDialog={inDialog}
            disabled={disabled}
            onChange={onChangeWhere}
          />
        )}
      />
      {hidePersonalChats ? (
        <ModernRow
          title={BRAND.CLOUD_NAME}
          hint={readOnlyHint ?? (cloudOnly
            ? "Select another computer before turning this off."
            : cloudAtLimit ? "Remove a computer from the list before changing Cloud access."
            : cloud ? "Cloud agents can use this connection in allowed projects." : "Credentials won’t sync to Cloud computers.")}
          control={(
            <SettingsToggle checked={cloud} disabled={disabled || cloudOnly || cloudAtLimit} label={`Include ${BRAND.CLOUD_NAME}`} onChange={toggleCloud} />
          )}
        />
      ) : null}
      <ProjectScopeRow
        projects={projects}
        scopes={scopes}
        disabled={disabled}
        inDialog={inDialog}
        hidePersonalChats={hidePersonalChats}
        defaultScopeKind={defaultScopeKind}
        appName={appName}
        readOnlyHint={readOnlyHint}
        onChangeProjects={onChangeProjects}
      />
    </>
  );
}

/** Shared account header (editable label + status dot + hint + actions). */
export function IntegrationAccountHeader({
  label,
  placeholder,
  disabled,
  readOnly,
  onChangeLabel,
  onCommitLabel,
  statusTone,
  statusText,
  statusHint,
  actions,
}: {
  label: string;
  placeholder: string;
  disabled?: boolean;
  readOnly?: boolean;
  onChangeLabel: (value: string) => void;
  onCommitLabel: () => void;
  statusTone: IntegrationStatusTone;
  statusText: string;
  statusHint?: string | null;
  actions?: ReactNode;
}) {
  return (
    <header className="ade-app-account-head">
      <label className="ade-app-account-name">
        <input
          type="text"
          value={label}
          placeholder={placeholder}
          aria-label="Account name"
          disabled={disabled || readOnly}
          onChange={(e) => onChangeLabel(e.target.value)}
          onBlur={onCommitLabel}
          onKeyDown={(e) => { if (e.key === "Enter" && !isImeComposing(e)) e.currentTarget.blur(); }}
        />
        {!readOnly ? <PencilSimple size={12} aria-hidden /> : null}
      </label>
      <span className="ade-app-account-status">
        <i className="ade-ig-dot" data-tone={statusTone} aria-hidden />
        {statusText}
        {statusHint ? <span className="ade-app-account-hint">{statusHint}</span> : null}
      </span>
      <div className="ade-app-account-actions">{actions}</div>
    </header>
  );
}
