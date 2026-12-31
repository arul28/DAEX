import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  BracketsCurly,
  CaretRight,
  CheckCircle,
  Globe,
  Plugs,
  Terminal,
  WarningCircle,
} from "@phosphor-icons/react";
import {
  MCP_REGISTRY_LIMITS,
  MCP_TRANSPORT_LABEL,
  mcpSecretVaultKey,
  normalizeMcpRegistryServer,
  sameMcpServerTarget,
  type McpRegistryServer,
  type McpRegistryTransport,
  type McpSecretField,
} from "../../../../shared/mcpRegistry";
import { parseMcpServerSnippet, type McpServerDefinition } from "../../../../shared/mcpServerImport";
import {
  DEFAULT_PROJECTS_SCOPE,
  formatProjectsLabel,
  formatWhereLabel,
  whereAllowsMachine,
  normalizeProjectsScope,
  normalizeWhereScope,
  type ProjectsScope,
  type WhereScope,
} from "../../../../shared/whereScope";
import { BRAND } from "../../../../shared/brand";
import { isImeComposing } from "../../../lib/imeComposition";
import { plainErrorText } from "../../../lib/plainError";
import { Dialog } from "../../ui/dialog";
import { Banner, noticeKindModel } from "../../ui/notice";
import { ModernRows, roveButtons, SettingsSegmented } from "../primitives";
import { IntegrationScopeRows } from "../integrations/integrationAppShared";
import type { IntegrationScopesState } from "../integrations/useIntegrationScopes";
import { McpProjectExceptions, useMcpAccountChoice } from "./McpConnectionAccess";
import { mcpDestinationChanged, mcpDestinationEditError, type McpAccountChoice } from "../../../../shared/mcpRegistration";
import type { McpSettingsIndex } from "./mcpProjectSettings";
import { mcpLocalAddressHint } from "./mcpChatsPickUp";
import { McpSecretWarnings } from "./McpSecretWarnings";
import type { McpSecretValue } from "./useMcpRegistry";
import { captureProblem } from "../../../../shared/sentry/capture";
import { SecretFieldsDisclosure, SnippetImportPanel } from "./McpServerFields";
import {
  EMPTY_TOUCHED, URL_TRANSPORTS, canOfferCommandSplit, countLabel, createEmptyFieldRow, fieldRows,
  formFromServer, preserveEditingMetadata, validateServerForm, validateServerName,
  type DialogMode, type FieldRow, type FormState, type ImportFeedback, type PendingFocusTarget,
  type ServerKind, type TouchedFields,
} from "./mcpServerForm";
// The dialog also opens from callers that may not load these stylesheets first.
import "../integrations/connectApps.css";
import "./mcpServers.css";

/**
 * Add or edit one custom MCP server.
 *
 * Keeps URL, Command, and Paste JSON drafts independent so switching modes
 * never discards typed values. Values of headers and environment variables go
 * to the account vault while the server list keeps only their names; on edit,
 * saved values stay masked behind a placeholder and leaving a box empty keeps
 * the saved value.
 */
export function McpServerDialog({
  index,
  editing,
  existingNames,
  heldSecretKeys,
  scopes,
  onClose,
  onSave,
}: {
  index?: McpSettingsIndex;
  /** The server being edited, or null to add one. */
  editing: McpRegistryServer | null;
  existingNames: readonly string[];
  /** Vault keys this computer holds, so an edit can say which values are saved. Null when unknown. */
  heldSecretKeys: ReadonlySet<string> | null;
  /** Account computers and projects, so new servers pick where they run before saving secrets. */
  scopes: IntegrationScopesState;
  onClose: () => void;
  /** Resolves to null when saved, or a sentence to show in the dialog. */
  onSave: (server: McpRegistryServer, secrets: McpSecretValue[], choice?: McpAccountChoice) => Promise<string | null>;
}) {
  const isEditing = editing !== null;
  const { defaultWhereForNewConnection, defaultProjectsForApp } = scopes;

  const [form, setForm] = useState<FormState>(() => formFromServer(editing));
  const [mode, setMode] = useState<DialogMode>(() => (editing?.transport === "stdio" ? "command" : "url"));
  const [where, setWhereState] = useState<WhereScope>(() =>
    editing?.where ? normalizeWhereScope(editing.where) : defaultWhereForNewConnection(),
  );
  const [projects, setProjectsState] = useState<ProjectsScope>(() =>
    editing
      ? normalizeProjectsScope(editing.projects ?? DEFAULT_PROJECTS_SCOPE)
      : defaultProjectsForApp("all_projects"),
  );
  const scopeEditedRef = useRef({ where: false, projects: false });

  useEffect(() => {
    if (!isEditing && !scopeEditedRef.current.where) {
      setWhereState(defaultWhereForNewConnection());
    }
  }, [defaultWhereForNewConnection, isEditing]);

  useEffect(() => {
    if (!isEditing && !scopeEditedRef.current.projects) {
      setProjectsState(defaultProjectsForApp("all_projects"));
    }
  }, [defaultProjectsForApp, isEditing]);

  // Collapsible optional sections: closed when empty/default, open when populated.
  const [headersOpen, setHeadersOpen] = useState(() => (editing?.headerNames.length ?? 0) > 0);
  const [protocolOpen, setProtocolOpen] = useState(() => editing?.transport === "sse");
  const [envOpen, setEnvOpen] = useState(() => (editing?.envNames.length ?? 0) > 0);
  const [revealedFieldIds, setRevealedFieldIds] = useState<ReadonlySet<number>>(() => new Set());

  // Paste JSON state (kept intact across mode switches).
  const [snippet, setSnippet] = useState("");
  const [snippetChoice, setSnippetChoice] = useState<{ text: string; index: number } | null>(null);
  const [jsonAttempted, setJsonAttempted] = useState(false);
  const [importFeedback, setImportFeedback] = useState<ImportFeedback | null>(null);

  // Validation & submission state.
  const [touched, setTouched] = useState<TouchedFields>(EMPTY_TOUCHED);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  // Focus refs for initial focus, newly added secret rows, JSON apply, and validation jumps.
  const accessRef = useRef<HTMLDivElement>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const commandInputRef = useRef<HTMLInputElement | null>(null);
  const argsInputRef = useRef<HTMLTextAreaElement | null>(null);
  const snippetInputRef = useRef<HTMLTextAreaElement | null>(null);
  const firstSnippetOptionRef = useRef<HTMLButtonElement | null>(null);
  const fieldNameRefs = useRef(new Map<number, HTMLInputElement>());
  const pendingFocusRef = useRef<PendingFocusTarget>(null);

  const idPrefix = useId();
  const nameId = `${idPrefix}-name`;
  const urlId = `${idPrefix}-url`;
  const commandId = `${idPrefix}-command`;
  const argsId = `${idPrefix}-args`;
  const snippetId = `${idPrefix}-json`;
  const headersPanelId = `${idPrefix}-headers-panel`;
  const protocolPanelId = `${idPrefix}-protocol-panel`;
  const envPanelId = `${idPrefix}-env-panel`;
  const formPanelId = `${idPrefix}-panel`;

  useEffect(() => {
    const target = pendingFocusRef.current;
    if (!target) return;
    let element: HTMLElement | null = null;
    if (target === "name") element = nameInputRef.current;
    else if (target === "url") element = urlInputRef.current;
    else if (target === "command") element = commandInputRef.current;
    else element = fieldNameRefs.current.get(target.fieldId) ?? null;
    if (element) {
      pendingFocusRef.current = null;
      element.focus();
    }
  });

  const isJsonMode = !isEditing && mode === "json";
  const isCommand = form.kind === "command";
  const activeTransport: McpRegistryTransport = isCommand ? "stdio" : form.urlTransport;
  const secretField: McpSecretField = isCommand ? "env" : "header";
  const activeFieldRows = isCommand ? form.envVars : form.headers;

  const trimmedName = form.name.trim();
  const argList = useMemo(
    () => form.argsText.split("\n").map((arg) => arg.trim()).filter(Boolean),
    [form.argsText],
  );

  const preview = useMemo(() => ({
    name: trimmedName, transport: activeTransport, command: form.command.trim(), args: argList, url: form.url.trim(),
    envNames: [], headerNames: [], enabled: true,
  }), [activeTransport, argList, form.command, form.url, trimmedName]);
  const other = !editing ? index?.servers.find((s) => sameMcpServerTarget(s, preview)) : null;
  const proposed = { ...preview, groupId: other?.groupId ?? other?.name };
  const review = useMcpAccountChoice({
    server: editing ? null : proposed, index, scopes, projects, where, disabled: saving, label: trimmedName,
  });
  // A blank value normally keeps the saved credential. Changing the
  // destination needs a separate decision, even on a computer where the
  // selected fields are withheld and we can't inspect their presence.
  const [approvedDestination, setApprovedDestination] = useState<string | null>(null);
  const previousFields = isCommand ? editing?.envNames : editing?.headerNames;
  const changedDestination = editing && mcpDestinationChanged(editing, preview);
  const reusedFields = changedDestination
    ? activeFieldRows.filter((row) => !row.value && previousFields?.includes(row.name.trim())).map((row) => row.name.trim())
    : [];
  const replacingValues = changedDestination && activeFieldRows.some((row) => row.value.length > 0);
  const destination = !replacingValues && reusedFields.length
    ? JSON.stringify([isCommand ? [preview.command, ...argList] : preview.url, reusedFields])
    : null;
  const needsDestinationApproval = destination != null && approvedDestination !== destination;
  const confirmRequired = review.needsConfirmation || needsDestinationApproval;
  const parsedServers = useMemo(() => parseMcpServerSnippet(snippet), [snippet]);
  const selectedSnippetIndex = snippetChoice && snippetChoice.text === snippet && snippetChoice.index < parsedServers.length
    ? snippetChoice.index
    : null;
  const chosenSnippetServer = parsedServers.length === 1
    ? (parsedServers[0] ?? null)
    : selectedSnippetIndex !== null
      ? (parsedServers[selectedSnippetIndex] ?? null)
      : null;

  const patch = (next: Partial<FormState>) => {
    setForm((prev) => ({ ...prev, ...next }));
    setSubmitError(null);
  };

  const markTouched = (key: keyof TouchedFields) => {
    setTouched((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
  };

  const savedHere = (kind: ServerKind, fieldName: string): boolean => {
    if (!editing || !fieldName) return false;
    const editingIsCommand = editing.transport === "stdio";
    if (editingIsCommand !== (kind === "command")) return false;
    const existingFieldNames = editingIsCommand ? editing.envNames : editing.headerNames;
    const field: McpSecretField = editingIsCommand ? "env" : "header";
    return existingFieldNames.includes(fieldName)
      && heldSecretKeys?.has(mcpSecretVaultKey(editing, field, fieldName)) === true;
  };

  const { nameError, urlError, commandError, argsError, fieldValidation, firstFormProblem } = useMemo(
    () => validateServerForm(form, argList, existingNames, isEditing),
    [form, argList, existingNames, isEditing],
  );
  const editProblem = editing && changedDestination && !firstFormProblem
    ? mcpDestinationEditError(editing, {
        ...editing, ...preview,
        [isCommand ? "envNames" : "headerNames"]: activeFieldRows.map((row) => row.name.trim()).filter(Boolean),
      }, activeFieldRows.filter((row) => row.value).map((row) => row.name.trim()))
    : null;
  const jsonProblem = useMemo((): string | null => {
    if (!snippet.trim()) return "Paste a JSON snippet from the server's setup docs.";
    if (parsedServers.length === 0) return "No server definition found in that JSON.";
    if (parsedServers.length > 1 && selectedSnippetIndex === null) {
      return `Choose one of the ${parsedServers.length} servers above to fill the form.`;
    }
    return null;
  }, [parsedServers.length, selectedSnippetIndex, snippet]);

  const showNameError = Boolean(nameError && (touched.name || submitAttempted));
  const showUrlError = Boolean(urlError && (touched.url || submitAttempted));
  const showCommandError = Boolean(commandError && (touched.command || submitAttempted));
  const showArgsError = Boolean(argsError && (touched.args || submitAttempted));
  const fieldsTouched = isCommand ? touched.envVars : touched.headers;
  const showFieldsError = Boolean(fieldValidation.sectionError && (fieldsTouched || submitAttempted));

  const switchMode = (next: DialogMode) => {
    if (next === mode) return;
    pendingFocusRef.current = null;
    setMode(next);
    if (next === "url" || next === "command") {
      setForm((prev) => (prev.kind === next ? prev : { ...prev, kind: next }));
    }
    setSubmitError(null);
    setSubmitAttempted(false);
    if (next === "json") setJsonAttempted(false);
  };

  const applySnippetDefinition = (definition: McpServerDefinition, totalInSnippet: number) => {
    const nextKind: ServerKind = definition.transport === "stdio" ? "command" : "url";
    const nextRows = fieldRows(nextKind === "command" ? definition.env : definition.headers);
    const nextName = definition.name || form.name;
    const needsNameAttention = Boolean(validateServerName(nextName.trim(), existingNames));

    setForm((prev) => ({
      ...prev,
      name: definition.name || prev.name,
      kind: nextKind,
      ...(nextKind === "command"
        ? {
            command: definition.command ?? "",
            argsText: (definition.args ?? []).join("\n"),
            envVars: nextRows,
          }
        : {
            urlTransport: definition.transport === "sse" ? "sse" : "http",
            url: definition.url ?? "",
            headers: nextRows,
          }),
    }));
    if (nextKind === "command") {
      setEnvOpen(nextRows.length > 0);
    } else {
      setHeadersOpen(nextRows.length > 0);
      setProtocolOpen(definition.transport === "sse");
    }
    pendingFocusRef.current = needsNameAttention ? "name" : nextKind;
    setMode(nextKind);
    setImportFeedback({
      name: definition.name,
      unnamed: !definition.name,
      kind: nextKind,
      totalInSnippet,
    });
    setJsonAttempted(false);
    setSubmitAttempted(false);
    setTouched({ ...EMPTY_TOUCHED, name: needsNameAttention && nextName.trim().length > 0 });
    setSubmitError(null);
  };

  const handleApplyJson = () => {
    setJsonAttempted(true);
    if (!chosenSnippetServer) {
      if (parsedServers.length > 1) {
        firstSnippetOptionRef.current?.focus();
      } else {
        snippetInputRef.current?.focus();
      }
      return;
    }
    applySnippetDefinition(chosenSnippetServer, parsedServers.length);
  };

  const toggleFieldsDisclosure = () => {
    const nextOpen = isCommand ? !envOpen : !headersOpen;
    if (!nextOpen) pendingFocusRef.current = null;
    if (isCommand) {
      setEnvOpen(nextOpen);
      if (nextOpen && form.envVars.length === 0) {
        const row = createEmptyFieldRow();
        pendingFocusRef.current = { fieldId: row.id };
        patch({ envVars: [row] });
      }
    } else {
      setHeadersOpen(nextOpen);
      if (nextOpen && form.headers.length === 0) {
        const row = createEmptyFieldRow();
        pendingFocusRef.current = { fieldId: row.id };
        patch({ headers: [row] });
      }
    }
  };

  const addFieldRow = () => {
    const row = createEmptyFieldRow();
    pendingFocusRef.current = { fieldId: row.id };
    if (isCommand) {
      setEnvOpen(true);
      patch({ envVars: [...form.envVars, row] });
    } else {
      setHeadersOpen(true);
      patch({ headers: [...form.headers, row] });
    }
  };

  const updateFieldRow = (id: number, key: "name" | "value", value: string) => {
    const mapRows = (rows: readonly FieldRow[]) =>
      rows.map((entry) => (entry.id === id ? { ...entry, [key]: value } : entry));
    if (isCommand) patch({ envVars: mapRows(form.envVars) });
    else patch({ headers: mapRows(form.headers) });
  };

  const removeFieldRow = (id: number) => {
    setRevealedFieldIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    if (isCommand) patch({ envVars: form.envVars.filter((entry) => entry.id !== id) });
    else patch({ headers: form.headers.filter((entry) => entry.id !== id) });
  };

  const toggleRevealField = (id: number) => {
    setRevealedFieldIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const splitCommandIntoArgs = () => {
    const parts = form.command.trim().split(/\s+/).filter(Boolean);
    if (parts.length < 2) return;
    patch({
      command: parts[0] ?? "",
      argsText: parts.slice(1).join("\n"),
    });
    argsInputRef.current?.focus();
  };

  const focusInvalidField = (field: "name" | "url" | "command" | "args" | "fields") => {
    if (field === "name") {
      nameInputRef.current?.focus();
      return;
    }
    if (field === "url") {
      urlInputRef.current?.focus();
      return;
    }
    if (field === "command") {
      commandInputRef.current?.focus();
      return;
    }
    if (field === "args") {
      argsInputRef.current?.focus();
      return;
    }
    const mounted = fieldValidation.firstBadRowId !== null
      ? fieldNameRefs.current.get(fieldValidation.firstBadRowId)
      : null;
    if (mounted) {
      mounted.focus();
      return;
    }
    if (isCommand) setEnvOpen(true);
    else setHeadersOpen(true);
    if (fieldValidation.firstBadRowId !== null) {
      pendingFocusRef.current = { fieldId: fieldValidation.firstBadRowId };
    }
  };

  const save = async () => {
    if (saving) return;
    setSubmitAttempted(true);
    setSubmitError(null);
    if (firstFormProblem) {
      focusInvalidField(firstFormProblem.field);
      return;
    }
    if (editProblem) return;
    const namedFields = activeFieldRows
      .map((field) => ({ ...field, name: field.name.trim() }))
      .filter((field) => field.name.length > 0);

    // The footer already says which choice is missing.
    if (confirmRequired) return;
    const editingMetadata = preserveEditingMetadata(editing);
    const includeWhere = !isEditing && where.mode !== "everywhere";
    const includeProjects = !isEditing && (projects.mode !== "all" || projects.personalChats === false);

    const server = normalizeMcpRegistryServer({
      ...editingMetadata,
      ...(other ? { groupId: other.groupId ?? other.name } : {}),
      name: editing ? editing.name : trimmedName,
      ...(includeWhere ? { where } : {}),
      ...(includeProjects ? { projects } : {}),
      transport: activeTransport,
      ...(isCommand
        ? {
            command: form.command.trim(),
            ...(argList.length ? { args: argList } : {}),
            envNames: namedFields.map((field) => field.name),
            headerNames: [],
          }
        : {
            url: form.url.trim(),
            envNames: [],
            headerNames: namedFields.map((field) => field.name),
          }),
      enabled: editing?.enabled ?? true,
    });

    if (!server) {
      setSubmitError(`${BRAND.NAME} can't save that server. Check its name and its command or URL.`);
      return;
    }

    setSaving(true);
    try {
      const outcome = await onSave(
        server,
        namedFields.map((field) => ({ field: secretField, name: field.name, value: field.value })),
        review.choice,
      );
      if (outcome) setSubmitError(outcome);
    } catch (err) {
      // Expected validation failures are returned by onSave. Keep the
      // unexpected exception's potentially sensitive text on the device.
      captureProblem("mcp_dialog_save_failed", { fingerprint: ["mcp_registry", "dialog_save"] });
      setSubmitError(plainErrorText(err, `${BRAND.NAME} couldn't save this MCP server.`));
    } finally {
      setSaving(false);
    }
  };

  const handlePrimaryAction = () => {
    if (isJsonMode) {
      handleApplyJson();
      return;
    }
    void save();
  };

  const namedFieldCount = useMemo(
    () => activeFieldRows.filter((row) => row.name.trim().length > 0).length,
    [activeFieldRows],
  );

  // Live summary kept pinned in the dialog footer so it stays visible on short screens.
  const footerSummary = useMemo((): string => {
    if (isJsonMode) {
      if (!snippet.trim()) return "Paste JSON from a server's setup page.";
      if (parsedServers.length === 0) return "No server definition found yet.";
      if (parsedServers.length === 1) {
        const only = parsedServers[0]!;
        return `Ready: ${only.name || "Unnamed server"} (${MCP_TRANSPORT_LABEL[only.transport]})`;
      }
      if (chosenSnippetServer && selectedSnippetIndex !== null) {
        const label = chosenSnippetServer.name || `Server ${selectedSnippetIndex + 1}`;
        return `Selected: ${label} (${MCP_TRANSPORT_LABEL[chosenSnippetServer.transport]})`;
      }
      return `Found ${parsedServers.length} servers · choose one above`;
    }
    const parts: string[] = [MCP_TRANSPORT_LABEL[activeTransport]];
    if (namedFieldCount > 0) {
      parts.push(countLabel(namedFieldCount, isCommand ? "variable" : "header", isCommand ? "variables" : "headers"));
    }
    if (!isEditing) {
      const computers = formatWhereLabel(where, scopes.machines);
      const cloud = whereAllowsMachine(where, null, true);
      parts.push(computers.includes(BRAND.CLOUD_NAME) ? computers
        : where.mode === "everywhere" ? `All computers including ${BRAND.CLOUD_NAME}`
          : `${computers} · ${cloud ? BRAND.CLOUD_NAME : "Cloud off"}`);
      const displayProjects: ProjectsScope = {
        ...projects,
        personalChats: projects.mode !== "only",
      };
      parts.push(formatProjectsLabel(displayProjects, scopes.projects));
    }
    return parts.join(" · ");
  }, [
    activeTransport,
    chosenSnippetServer,
    isCommand,
    isEditing,
    isJsonMode,
    namedFieldCount,
    parsedServers,
    projects,
    scopes.machines,
    scopes.projects,
    selectedSnippetIndex,
    snippet,
    where,
  ]);

  const footerValidationHint = isJsonMode
    ? (jsonAttempted ? jsonProblem : null)
    : editProblem
      ?? (submitAttempted && firstFormProblem ? firstFormProblem.message : null)
      ?? (firstFormProblem || !confirmRequired ? null
        : needsDestinationApproval ? "Confirm above where the saved values go."
          : "Choose above how to use this account with your other accounts.");

  const primaryActionLabel = isJsonMode
    ? (parsedServers.length > 1 && selectedSnippetIndex !== null ? "Use selected" : "Fill form")
    : isEditing
      ? (saving ? "Saving…" : "Save")
      : (saving ? "Adding…" : "Add");

  const primaryActionDisabled = saving || Boolean(editProblem) || (isJsonMode ? !snippet.trim() : confirmRequired);

  const modeTabs: ReadonlyArray<{ id: DialogMode; label: string; icon: typeof Globe }> = isEditing
    ? [
        { id: "url", label: "URL", icon: Globe },
        { id: "command", label: "Command", icon: Terminal },
      ]
    : [
        { id: "url", label: "URL", icon: Globe },
        { id: "command", label: "Command", icon: Terminal },
        { id: "json", label: "Paste JSON", icon: BracketsCurly },
      ];

  const showImportFeedback = Boolean(importFeedback && importFeedback.kind === form.kind);
  const showCommandSplitHint = isCommand && !showCommandError && canOfferCommandSplit(form.command, form.argsText);
  const initialFocusRef = isEditing ? (isCommand ? commandInputRef : urlInputRef) : nameInputRef;

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !saving) onClose();
      }}
      title={editing ? `Edit ${editing.name}` : "Add an MCP server"}
      description={editing
        ? `Update how ${BRAND.NAME} connects to ${editing.name}. Saved secret values stay in your vault.`
        : `Connect a remote URL or local command for your ${BRAND.NAME} agents.`}
      icon={<Plugs size={16} weight="duotone" />}
      tone="accent"
      width={560}
      maxHeight="min(880px, calc(100vh - 32px))"
      panelClassName="ade-mcp-dlg"
      bodyStyle={{ marginTop: 8, paddingTop: 6, paddingBottom: 14 }}
      dismissible={!saving}
      initialFocusRef={initialFocusRef}
      onEscapeKeyDown={(event) => {
        const panel = event.currentTarget instanceof HTMLElement
          ? event.currentTarget
          : document.querySelector('[data-testid="mcp-server-dialog"]');
        if (panel?.querySelector(".ade-where-menu")) {
          event.preventDefault();
        }
      }}
      testId="mcp-server-dialog"
      footerStart={submitError ? (
        <Banner
          layout="inline"
          style={{ minWidth: 0 }}
          model={{
            id: "mcp-server-dialog-error",
            ...noticeKindModel("failure", { surface: "mcp_server_save" }),
            title: submitError,
            dismiss: { onDismiss: () => setSubmitError(null) },
          }}
        />
      ) : footerValidationHint ? (
        <div className="ade-mcp-dlg-footer-status" data-tone="warn" role="status" aria-live="polite">
          <WarningCircle size={14} weight="fill" aria-hidden />
          <span>{footerValidationHint}</span>
        </div>
      ) : !isEditing && !isJsonMode ? (
        <button type="button" className="ade-mcp-dlg-review" title="Review computers and projects" data-ph-mask=""
          aria-label={`Review access. ${footerSummary}`}
          onClick={() => {
            accessRef.current?.scrollIntoView({ block: "start" });
            accessRef.current?.querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true });
          }}>
          <span className="ade-mcp-dlg-summary" aria-live="polite">{footerSummary}</span>
          <CaretRight size={12} aria-hidden />
        </button>
      ) : (
        <div className="ade-mcp-dlg-summary" data-ph-mask="" title={footerSummary} aria-live="polite">
          {footerSummary}
        </div>
      )}
      actions={[
        {
          label: primaryActionLabel,
          variant: "solid",
          onClick: handlePrimaryAction,
          busy: saving,
          disabled: primaryActionDisabled,
        },
        { label: "Cancel", variant: "secondary", onClick: onClose, disabled: saving },
      ]}
    >
      <form
        className="ade-mcp-dlg-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          handlePrimaryAction();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && isImeComposing(event)) {
            event.preventDefault();
          }
        }}
      >
        <div
          className="ade-mcp-dlg-tabs"
          data-cols={modeTabs.length}
          role="tablist"
          aria-label="Setup method"
          onKeyDown={(event) => roveButtons(event, "tab")}
        >
          {modeTabs.map((tab) => {
            const Icon = tab.icon;
            const active = mode === tab.id;
            return (
              <button
                key={tab.id}
                id={`${idPrefix}-tab-${tab.id}`}
                type="button"
                role="tab"
                aria-selected={active}
                aria-controls={formPanelId}
                tabIndex={active ? 0 : -1}
                disabled={saving}
                className="ade-mcp-dlg-tab"
                onClick={() => switchMode(tab.id)}
              >
                <Icon size={13} weight={active ? "bold" : "regular"} aria-hidden />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        <div
          id={formPanelId}
          role="tabpanel"
          aria-labelledby={`${idPrefix}-tab-${mode}`}
          className="ade-mcp-dlg-panel"
        >
          {isJsonMode ? (
            <SnippetImportPanel
              idPrefix={idPrefix}
              snippetId={snippetId}
              snippet={snippet}
              parsedServers={parsedServers}
              selectedIndex={selectedSnippetIndex}
              chosenServer={chosenSnippetServer}
              existingNames={existingNames}
              attempted={jsonAttempted}
              disabled={saving}
              textareaRef={snippetInputRef}
              firstOptionRef={firstSnippetOptionRef}
              onChangeSnippet={(value) => {
                setSnippet(value);
                setJsonAttempted(false);
                setSubmitError(null);
              }}
              onClear={() => {
                setSnippet("");
                setSnippetChoice(null);
                setJsonAttempted(false);
                snippetInputRef.current?.focus();
              }}
              onSelectIndex={(index) => {
                setSnippetChoice({ text: snippet, index });
                setJsonAttempted(false);
                setSubmitError(null);
              }}
              onApplyDefinition={applySnippetDefinition}
            />
          ) : (
            <div className="ade-mcp-dlg-stack">
              {showImportFeedback && importFeedback ? (
                <div className="ade-mcp-dlg-import-bar" role="status">
                  <CheckCircle size={14} weight="fill" aria-hidden />
                  <span className="ade-mcp-dlg-import-bar-text">
                    {importFeedback.unnamed
                      ? "Filled from JSON. Give this server a name before adding."
                      : `Filled ${importFeedback.name} from JSON. Review the details below before adding.`}
                  </span>
                  {importFeedback.totalInSnippet > 1 ? (
                    <button
                      type="button"
                      className="ade-modern-btn"
                      data-variant="link"
                      disabled={saving}
                      onClick={() => switchMode("json")}
                    >
                      Choose another
                    </button>
                  ) : null}
                </div>
              ) : null}

              <div className="ade-mcp-dlg-field">
                <div className="ade-mcp-dlg-label-row">
                  <label htmlFor={nameId}>Name</label>
                  {isEditing ? <span className="ade-mcp-dlg-optional">Can&apos;t be changed</span> : null}
                </div>
                <input
                  id={nameId}
                  ref={nameInputRef}
                  className="kit-input ade-mcp-dlg-mono"
                  value={form.name}
                  disabled={isEditing || saving}
                  placeholder="context7"
                  maxLength={MCP_REGISTRY_LIMITS.maxNameLength}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  aria-invalid={showNameError || undefined}
                  aria-describedby={showNameError ? `${nameId}-error` : `${nameId}-hint`}
                  onChange={(event) => patch({ name: event.target.value })}
                  onBlur={() => markTouched("name")}
                />
                {showNameError ? (
                  <p id={`${nameId}-error`} className="ade-mcp-dlg-field-error" role="alert">{nameError}</p>
                ) : (
                  <p id={`${nameId}-hint`} className="ade-mcp-dlg-hint">
                    {isEditing
                      ? "This tool name is fixed. You can change the account label on the connection page."
                      : "Agents see its tools under this name. It can't be changed later."}
                  </p>
                )}
              </div>

              {isCommand ? (
                <>
                  <div className="ade-mcp-dlg-field">
                    <label htmlFor={commandId}>Command</label>
                    <input
                      id={commandId}
                      ref={commandInputRef}
                      className="kit-input ade-mcp-dlg-mono"
                      value={form.command}
                      disabled={saving}
                      placeholder="npx"
                      spellCheck={false}
                      autoCapitalize="off"
                      autoCorrect="off"
                      aria-invalid={showCommandError || undefined}
                      aria-describedby={showCommandError ? `${commandId}-error` : `${commandId}-hint`}
                      onChange={(event) => patch({ command: event.target.value })}
                      onBlur={() => markTouched("command")}
                    />
                    {showCommandError ? (
                      <p id={`${commandId}-error`} className="ade-mcp-dlg-field-error" role="alert">{commandError}</p>
                    ) : showCommandSplitHint ? (
                      <div id={`${commandId}-hint`} className="ade-mcp-dlg-inline-hint">
                        <span>Looks like arguments are in the command box.</span>
                        <button
                          type="button"
                          className="ade-modern-btn"
                          data-size="sm"
                          disabled={saving}
                          onClick={splitCommandIntoArgs}
                        >
                          Move to arguments
                        </button>
                      </div>
                    ) : (
                      <p id={`${commandId}-hint`} className="ade-mcp-dlg-hint">
                        A program each selected computer needs, like <code>npx</code> or <code>uvx</code>.
                      </p>
                    )}
                  </div>

                  <div className="ade-mcp-dlg-field">
                    <div className="ade-mcp-dlg-label-row">
                      <label htmlFor={argsId}>Arguments</label>
                      <span className="ade-mcp-dlg-optional">Optional · one per line</span>
                    </div>
                    <textarea
                      id={argsId}
                      ref={argsInputRef}
                      className="kit-input ade-mcp-dlg-mono ade-mcp-dlg-textarea"
                      rows={3}
                      spellCheck={false}
                      disabled={saving}
                      placeholder={"-y\n@upstash/context7-mcp"}
                      aria-invalid={showArgsError || undefined}
                      aria-describedby={showArgsError ? `${argsId}-error` : undefined}
                      value={form.argsText}
                      onChange={(event) => patch({ argsText: event.target.value })}
                      onBlur={() => markTouched("args")}
                    />
                    {showArgsError ? (
                      <p id={`${argsId}-error`} className="ade-mcp-dlg-field-error" role="alert">{argsError}</p>
                    ) : null}
                    <McpSecretWarnings server={{ transport: "stdio", args: argList }} where="args" />
                  </div>
                </>
              ) : (
                <div className="ade-mcp-dlg-field">
                  <label htmlFor={urlId}>Server URL</label>
                  <input
                    id={urlId}
                    ref={urlInputRef}
                    type="url"
                    className="kit-input ade-mcp-dlg-mono"
                    value={form.url}
                    disabled={saving}
                    placeholder="https://mcp.example.com/mcp"
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    aria-invalid={showUrlError || undefined}
                    aria-describedby={showUrlError ? `${urlId}-error` : `${urlId}-hint`}
                    onChange={(event) => patch({ url: event.target.value })}
                    onBlur={() => markTouched("url")}
                  />
                  {showUrlError ? (
                    <p id={`${urlId}-error`} className="ade-mcp-dlg-field-error" role="alert">{urlError}</p>
                  ) : (
                    <p id={`${urlId}-hint`} className="ade-mcp-dlg-hint">
                      {mcpLocalAddressHint(form.url) ?? (editing ? "Changing the URL may require you to sign in again."
                        : "If this server needs a browser sign-in, you can sign in after adding it.")}
                    </p>
                  )}
                  <McpSecretWarnings server={{ transport: form.urlTransport, url: form.url }} where="url" />
                </div>
              )}

              {destination && !editProblem ? (
                <label className="ade-mcp-share-confirm">
                  <input type="checkbox" checked={!needsDestinationApproval} disabled={saving}
                    onChange={(event) => {
                      setApprovedDestination(event.target.checked ? destination : null);
                      setSubmitError(null);
                    }} />
                  {isCommand
                    ? "Allow the new command to use saved environment variables. Remove or replace any values it shouldn’t receive."
                    : "Send saved headers to the new URL. Remove or replace any values it shouldn’t receive."}
                </label>
              ) : null}
              <ModernRows>
                <SecretFieldsDisclosure
                  idPrefix={idPrefix}
                  panelId={isCommand ? envPanelId : headersPanelId}
                  isCommand={isCommand}
                  isEditing={isEditing}
                  open={isCommand ? envOpen : headersOpen}
                  rows={activeFieldRows}
                  validation={fieldValidation}
                  showErrors={showFieldsError}
                  disabled={saving}
                  revealedIds={revealedFieldIds}
                  fieldNameRefs={fieldNameRefs}
                  isSavedField={(fieldName) => savedHere(form.kind, fieldName)}
                  onToggleOpen={toggleFieldsDisclosure}
                  onAddRow={addFieldRow}
                  onUpdateRow={updateFieldRow}
                  onRemoveRow={removeFieldRow}
                  onToggleReveal={toggleRevealField}
                  onBlurField={() => markTouched(isCommand ? "envVars" : "headers")}
                />

                {!isCommand ? (
                  <div className="ade-mcp-dlg-disclosure" data-open={protocolOpen ? "true" : undefined}>
                    <button
                      type="button"
                      className="ade-mcp-dlg-disclosure-trigger"
                      aria-expanded={protocolOpen}
                      aria-controls={protocolPanelId}
                      disabled={saving}
                      onClick={() => setProtocolOpen((prev) => !prev)}
                    >
                      <CaretRight size={12} weight="bold" className="ade-mcp-dlg-disclosure-caret" aria-hidden />
                      <span className="ade-mcp-dlg-disclosure-title">Connection type</span>
                      <span className="ade-mcp-dlg-disclosure-meta">
                        {form.urlTransport === "sse" ? "SSE" : "HTTP (auto)"}
                      </span>
                    </button>

                    {protocolOpen ? (
                      <div id={protocolPanelId} className="ade-mcp-dlg-disclosure-body">
                        <div>
                          <SettingsSegmented
                            ariaLabel="Connection type"
                            value={form.urlTransport}
                            options={URL_TRANSPORTS}
                            disabled={saving}
                            onChange={(urlTransport) => patch({ urlTransport })}
                          />
                        </div>
                        <p className="ade-mcp-dlg-hint">
                          Not sure? Leave HTTP. {BRAND.NAME} connects after you save and switches to SSE automatically if the server speaks it.
                        </p>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </ModernRows>

              {!isEditing ? (
                <div className="ade-mcp-dlg-scope" ref={accessRef}>
                  <span className="ade-mcp-dlg-section-label">Where it runs</span>
                  <ModernRows>
                    <IntegrationScopeRows
                      where={where}
                      projects={projects}
                      scopes={scopes}
                      inDialog
                      hidePersonalChats
                      defaultScopeKind="all_projects"
                      disabled={saving}
                      onChangeWhere={(next) => {
                        scopeEditedRef.current.where = true;
                        setWhereState(next);
                        setSubmitError(null);
                      }}
                      onChangeProjects={(next) => {
                        scopeEditedRef.current.projects = true;
                        setProjectsState(next);
                        setSubmitError(null);
                      }}
                    />
                    {!review.choice ? <McpProjectExceptions server={proposed}
                      projects={projects} scopes={scopes} index={index} /> : null}
                  </ModernRows>
                  {review.controls}
                </div>
              ) : null}
            </div>
          )}
        </div>

        {/* Allows pressing Return inside text inputs to run the primary action. */}
        <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
      </form>
    </Dialog>
  );
}
