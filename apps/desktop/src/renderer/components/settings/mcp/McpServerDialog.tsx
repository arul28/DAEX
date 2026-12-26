import { useEffect, useId, useMemo, useRef, useState, type MutableRefObject, type RefObject } from "react";
import {
  BracketsCurly,
  CaretRight,
  Check,
  CheckCircle,
  Eye,
  EyeSlash,
  Globe,
  Plugs,
  Plus,
  Terminal,
  WarningCircle,
  X,
} from "@phosphor-icons/react";
import { isReservedDaexMcpServerName } from "../../../../shared/callerMcpServers";
import {
  MCP_TRANSPORT_LABEL,
  isValidMcpFieldName,
  isValidMcpRegistryName,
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
import type { McpAccountChoice } from "../../../../shared/mcpRegistration";
import type { McpSettingsIndex } from "./mcpProjectSettings";
import { McpSecretWarnings } from "./McpSecretWarnings";
import { mcpServerTargetLine } from "./mcpServerStatus";
import type { McpSecretValue } from "./useMcpRegistry";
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

type FieldRow = { id: number; name: string; value: string };
type ServerKind = "url" | "command";
type DialogMode = ServerKind | "json";
type UrlTransport = Exclude<McpRegistryTransport, "stdio">;
type PendingFocusTarget = "name" | "url" | "command" | { fieldId: number } | null;

type FormState = {
  name: string;
  kind: ServerKind;
  urlTransport: UrlTransport;
  url: string;
  headers: FieldRow[];
  command: string;
  /** One argument per line so arguments containing spaces stay unambiguous. */
  argsText: string;
  envVars: FieldRow[];
};

type TouchedFields = {
  name: boolean;
  url: boolean;
  command: boolean;
  args: boolean;
  headers: boolean;
  envVars: boolean;
};

type ImportFeedback = {
  name: string;
  unnamed: boolean;
  kind: ServerKind;
  totalInSnippet: number;
};

type FieldValidationResult = {
  rowErrors: Map<number, string>;
  sectionError: string | null;
  firstBadRowId: number | null;
};

const EMPTY_TOUCHED: TouchedFields = {
  name: false,
  url: false,
  command: false,
  args: false,
  headers: false,
  envVars: false,
};

const MAX_NAME_LENGTH = 64;
const MAX_FIELD_NAME_LENGTH = 128;
const MAX_STRING_LENGTH = 2_000;
const MAX_ARGS = 64;
const MAX_FIELD_ROWS = 32;

const SPLITTABLE_COMMAND = /^(npx|uvx|node|python3?|bunx?|deno|docker|pnpm|yarn|npm)\s+\S+/i;

/**
 * HTTP is Streamable HTTP, what MCP servers speak today; SSE is the older
 * transport. After saving, DAEX connects and repairs the saved choice if the
 * server speaks the other protocol (`mcpRegistry.connections`).
 */
const URL_TRANSPORTS: ReadonlyArray<{ value: UrlTransport; label: string }> = [
  { value: "http", label: "HTTP (most servers)" },
  { value: "sse", label: "SSE (older servers)" },
];

const SNIPPET_PLACEHOLDER = `{
  "mcpServers": {
    "context7": {
      "type": "http",
      "url": "https://mcp.context7.com/mcp"
    }
  }
}`;

let nextFieldId = 1;

function createEmptyFieldRow(): FieldRow {
  return { id: nextFieldId++, name: "", value: "" };
}

function fieldRows(values: Record<string, string>): FieldRow[] {
  return Object.entries(values).map(([name, value]) => ({ id: nextFieldId++, name, value }));
}

function formFromServer(server: McpRegistryServer | null): FormState {
  if (!server) {
    return {
      name: "",
      kind: "url",
      urlTransport: "http",
      url: "",
      headers: [],
      command: "",
      argsText: "",
      envVars: [],
    };
  }
  const isCommand = server.transport === "stdio";
  return {
    name: server.name,
    kind: isCommand ? "command" : "url",
    urlTransport: server.transport === "sse" ? "sse" : "http",
    url: server.url ?? "",
    headers: server.headerNames.map((name) => ({ id: nextFieldId++, name, value: "" })),
    command: server.command ?? "",
    argsText: (server.args ?? []).join("\n"),
    envVars: server.envNames.map((name) => ({ id: nextFieldId++, name, value: "" })),
  };
}

/**
 * Preserve every identity, grouping, scope, enabled, and future metadata field
 * on edit while stripping transport-specific fields so switching between URL
 * and Command never carries stale URLs, commands, arguments, or field lists.
 */
function preserveEditingMetadata(editing: McpRegistryServer | null): Partial<McpRegistryServer> {
  if (!editing) return {};
  const {
    transport: _transport,
    command: _command,
    args: _args,
    url: _url,
    envNames: _envNames,
    headerNames: _headerNames,
    ...rest
  } = editing;
  return rest;
}

function isValidHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!/^https?:\/\/\S+$/i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

function validateFieldRows(rows: readonly FieldRow[], isCommand: boolean): FieldValidationResult {
  const kindWord = isCommand ? "variable" : "header";
  const rowErrors = new Map<number, string>();
  const seen = new Set<string>();
  let namedCount = 0;
  let firstBadRowId: number | null = null;
  const mark = (id: number, message: string) => {
    if (!rowErrors.has(id)) {
      rowErrors.set(id, message);
      if (firstBadRowId === null) firstBadRowId = id;
    }
  };

  for (const row of rows) {
    const trimmedName = row.name.trim();
    if (!trimmedName) {
      if (row.value.length > 0) {
        mark(row.id, `Enter a ${kindWord} name for this value, or remove the row.`);
      }
      continue;
    }
    namedCount += 1;
    if (trimmedName.length > MAX_FIELD_NAME_LENGTH) {
      mark(row.id, `Use ${MAX_FIELD_NAME_LENGTH} characters or fewer for this ${kindWord} name.`);
      continue;
    }
    if (!isValidMcpFieldName(trimmedName)) {
      mark(row.id, `"${trimmedName}" can use letters, numbers, - and _ only.`);
      continue;
    }
    const dedupeKey = isCommand ? trimmedName : trimmedName.toLowerCase();
    if (seen.has(dedupeKey)) {
      mark(row.id, `Duplicate ${kindWord} name "${trimmedName}".`);
      continue;
    }
    seen.add(dedupeKey);
  }

  let sectionError: string | null = null;
  if (namedCount > MAX_FIELD_ROWS) {
    sectionError = `Use up to ${MAX_FIELD_ROWS} ${isCommand ? "environment variables" : "headers"}.`;
  } else if (firstBadRowId !== null) {
    sectionError = rowErrors.get(firstBadRowId) ?? null;
  }
  return { rowErrors, sectionError, firstBadRowId };
}

function canOfferCommandSplit(command: string, argsText: string): boolean {
  if (argsText.trim().length > 0) return false;
  const trimmed = command.trim();
  return SPLITTABLE_COMMAND.test(trimmed) && !/["'`\\]/.test(trimmed);
}

function countLabel(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function snippetFieldSummary(definition: McpServerDefinition): string | null {
  if (definition.transport === "stdio") {
    const envCount = Object.keys(definition.env).length;
    return envCount > 0 ? countLabel(envCount, "variable", "variables") : null;
  }
  const headerCount = Object.keys(definition.headers).length;
  return headerCount > 0 ? countLabel(headerCount, "header", "headers") : null;
}

function SnippetImportPanel({
  idPrefix,
  snippetId,
  snippet,
  parsedServers,
  selectedIndex,
  chosenServer,
  existingNames,
  attempted,
  disabled,
  textareaRef,
  firstOptionRef,
  onChangeSnippet,
  onClear,
  onSelectIndex,
  onApplyDefinition,
}: {
  idPrefix: string;
  snippetId: string;
  snippet: string;
  parsedServers: readonly McpServerDefinition[];
  selectedIndex: number | null;
  chosenServer: McpServerDefinition | null;
  existingNames: readonly string[];
  attempted: boolean;
  disabled: boolean;
  textareaRef: RefObject<HTMLTextAreaElement>;
  firstOptionRef: RefObject<HTMLButtonElement>;
  onChangeSnippet: (value: string) => void;
  onClear: () => void;
  onSelectIndex: (index: number) => void;
  onApplyDefinition: (definition: McpServerDefinition, total: number) => void;
}) {
  const hasText = snippet.trim().length > 0;
  return (
    <div className="ade-mcp-dlg-stack">
      <div className="ade-mcp-dlg-field">
        <div className="ade-mcp-dlg-label-row">
          <label htmlFor={snippetId}>Server JSON</label>
          {hasText ? (
            <button
              type="button"
              className="ade-modern-btn"
              data-variant="link"
              disabled={disabled}
              onClick={onClear}
            >
              Clear
            </button>
          ) : null}
        </div>
        <textarea
          id={snippetId}
          ref={textareaRef}
          className="kit-input ade-mcp-dlg-mono ade-mcp-dlg-textarea ade-mcp-dlg-json"
          rows={6}
          spellCheck={false}
          disabled={disabled}
          placeholder={SNIPPET_PLACEHOLDER}
          aria-invalid={Boolean(attempted && parsedServers.length === 0) || undefined}
          aria-describedby={`${snippetId}-hint`}
          value={snippet}
          onChange={(event) => onChangeSnippet(event.target.value)}
        />
        <p id={`${snippetId}-hint`} className="ade-mcp-dlg-hint">
          Accepts <code>mcpServers</code>, <code>mcp</code>, <code>servers</code>, or a single server object. Comments and trailing commas work.
        </p>
      </div>

      {hasText && parsedServers.length === 0 ? (
        <div
          className="ade-mcp-dlg-parse-msg"
          data-tone={attempted ? "error" : "muted"}
          role={attempted ? "alert" : "status"}
        >
          <WarningCircle size={14} weight="fill" aria-hidden />
          <span>
            No valid server found in this JSON. Include an entry with a <code>url</code> or <code>command</code> field.
          </span>
        </div>
      ) : null}

      {parsedServers.length === 1 && chosenServer ? (
        <div className="ade-mcp-dlg-preview">
          <div className="ade-mcp-dlg-preview-head">
            <span className="ade-mcp-dlg-preview-name" data-unnamed={!chosenServer.name ? "true" : undefined}>
              {chosenServer.name || "Unnamed server"}
            </span>
            <span className="kit-tag">{MCP_TRANSPORT_LABEL[chosenServer.transport]}</span>
            {snippetFieldSummary(chosenServer) ? (
              <span className="kit-tag">{snippetFieldSummary(chosenServer)}</span>
            ) : null}
            {chosenServer.name && existingNames.includes(chosenServer.name) ? (
              <span className="kit-tag" data-tone="warn">Already exists</span>
            ) : null}
            {chosenServer.name && isReservedDaexMcpServerName(chosenServer.name) ? (
              <span className="kit-tag" data-tone="warn">Reserved name</span>
            ) : null}
          </div>
          <div className="ade-mcp-dlg-preview-target" title={mcpServerTargetLine(chosenServer)}>
            {mcpServerTargetLine(chosenServer)}
          </div>
          {!chosenServer.name ? (
            <p className="ade-mcp-dlg-hint">You&apos;ll give it a name in the next step.</p>
          ) : null}
          <McpSecretWarnings server={chosenServer} compact />
        </div>
      ) : null}

      {parsedServers.length > 1 ? (
        <div className="ade-mcp-dlg-chooser">
          <div className="ade-mcp-dlg-label-row">
            <span id={`${idPrefix}-chooser-label`} className="ade-mcp-dlg-section-label">
              Found {parsedServers.length} servers
            </span>
            <span className="ade-mcp-dlg-hint">Choose one to load into the form</span>
          </div>
          <ModernRows>
            <div
              role="radiogroup"
              aria-labelledby={`${idPrefix}-chooser-label`}
              className="ade-mcp-dlg-pick-list"
              onKeyDown={(event) => roveButtons(event, "radio")}
            >
              {parsedServers.map((def, index) => {
                const checked = selectedIndex === index;
                const target = mcpServerTargetLine(def);
                const fieldMeta = snippetFieldSummary(def);
                const nameExists = Boolean(def.name && existingNames.includes(def.name));
                const nameReserved = Boolean(def.name && isReservedDaexMcpServerName(def.name));
                return (
                  <button
                    key={`${index}:${def.name}`}
                    ref={index === 0 ? firstOptionRef : undefined}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    tabIndex={checked || (selectedIndex === null && index === 0) ? 0 : -1}
                    disabled={disabled}
                    className="ade-mcp-dlg-pick-row"
                    onClick={() => onSelectIndex(index)}
                    onDoubleClick={() => {
                      if (!disabled) onApplyDefinition(def, parsedServers.length);
                    }}
                  >
                    <span className="ade-mcp-dlg-radio" data-checked={checked ? "true" : undefined} aria-hidden>
                      {checked ? <Check size={10} weight="bold" /> : null}
                    </span>
                    <span className="ade-mcp-dlg-pick-body">
                      <span className="ade-mcp-dlg-pick-head">
                        <span className="ade-mcp-dlg-preview-name" data-unnamed={!def.name ? "true" : undefined}>
                          {def.name || `Server ${index + 1}`}
                        </span>
                        <span className="kit-tag">{MCP_TRANSPORT_LABEL[def.transport]}</span>
                        {fieldMeta ? <span className="kit-tag">{fieldMeta}</span> : null}
                        {nameExists ? <span className="kit-tag" data-tone="warn">Already exists</span> : null}
                        {nameReserved ? <span className="kit-tag" data-tone="warn">Reserved name</span> : null}
                      </span>
                      <span className="ade-mcp-dlg-preview-target" title={target}>{target}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </ModernRows>
          {attempted && selectedIndex === null ? (
            <p className="ade-mcp-dlg-field-error" role="alert">
              Choose one of the {parsedServers.length} servers above to fill the form.
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function SecretFieldsDisclosure({
  idPrefix,
  panelId,
  isCommand,
  isEditing,
  open,
  rows,
  validation,
  showErrors,
  disabled,
  revealedIds,
  fieldNameRefs,
  isSavedField,
  onToggleOpen,
  onAddRow,
  onUpdateRow,
  onRemoveRow,
  onToggleReveal,
  onBlurField,
}: {
  idPrefix: string;
  panelId: string;
  isCommand: boolean;
  isEditing: boolean;
  open: boolean;
  rows: readonly FieldRow[];
  validation: FieldValidationResult;
  showErrors: boolean;
  disabled: boolean;
  revealedIds: ReadonlySet<number>;
  fieldNameRefs: MutableRefObject<Map<number, HTMLInputElement>>;
  isSavedField: (fieldName: string) => boolean;
  onToggleOpen: () => void;
  onAddRow: () => void;
  onUpdateRow: (id: number, key: "name" | "value", value: string) => void;
  onRemoveRow: (id: number) => void;
  onToggleReveal: (id: number) => void;
  onBlurField: () => void;
}) {
  const namedCount = rows.filter((row) => row.name.trim().length > 0).length;
  const title = isCommand ? "Environment variables" : "Headers";
  const meta = showErrors
    ? "Check entries"
    : namedCount > 0
      ? countLabel(namedCount, isCommand ? "variable" : "header", isCommand ? "variables" : "headers")
      : "Optional";

  return (
    <div className="ade-mcp-dlg-disclosure" data-open={open ? "true" : undefined}>
      <button
        type="button"
        className="ade-mcp-dlg-disclosure-trigger"
        aria-expanded={open}
        aria-controls={panelId}
        disabled={disabled}
        onClick={onToggleOpen}
      >
        <CaretRight size={12} weight="bold" className="ade-mcp-dlg-disclosure-caret" aria-hidden />
        <span className="ade-mcp-dlg-disclosure-title">{title}</span>
        <span className="ade-mcp-dlg-disclosure-meta" data-tone={showErrors ? "warn" : undefined}>
          {meta}
        </span>
      </button>

      {open ? (
        <div id={panelId} className="ade-mcp-dlg-disclosure-body">
          <p className="ade-mcp-dlg-hint">
            {isEditing
              ? "Stored encrypted in your account vault, never in the plain list. Leave a saved value empty to keep it."
              : "Stored encrypted in your account vault, never in the plain server list."}
          </p>

          {rows.map((field) => {
            const trimmedFieldName = field.name.trim();
            const rowError = validation.rowErrors.get(field.id) ?? null;
            const showRowError = Boolean(rowError && showErrors);
            const isSaved = isSavedField(trimmedFieldName);
            const revealed = revealedIds.has(field.id);
            const rowErrorId = `${idPrefix}-field-err-${field.id}`;
            return (
              <div key={field.id} className="ade-mcp-dlg-pair-wrap">
                <div className="ade-mcp-dlg-pair">
                  <input
                    ref={(node) => {
                      if (node) fieldNameRefs.current.set(field.id, node);
                      else fieldNameRefs.current.delete(field.id);
                    }}
                    className="kit-input ade-mcp-dlg-mono"
                    aria-label={isCommand ? "Variable name" : "Header name"}
                    aria-invalid={showRowError || undefined}
                    aria-describedby={showRowError ? rowErrorId : undefined}
                    placeholder={isCommand ? "API_KEY" : "Authorization"}
                    value={field.name}
                    disabled={disabled}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    onChange={(event) => onUpdateRow(field.id, "name", event.target.value)}
                    onBlur={onBlurField}
                  />
                  <div className="ade-mcp-dlg-secret-input">
                    <input
                      className="kit-input ade-mcp-dlg-mono"
                      type={revealed ? "text" : "password"}
                      autoComplete="off"
                      aria-label={`Value for ${trimmedFieldName || (isCommand ? "variable" : "header")}`}
                      placeholder={isSaved ? "Saved (leave empty to keep)" : "Value"}
                      value={field.value}
                      disabled={disabled}
                      spellCheck={false}
                      autoCapitalize="off"
                      autoCorrect="off"
                      onChange={(event) => onUpdateRow(field.id, "value", event.target.value)}
                      onBlur={onBlurField}
                    />
                    {field.value.length > 0 ? (
                      <button
                        type="button"
                        className="ade-mcp-dlg-reveal"
                        aria-label={revealed ? "Hide value" : "Show value"}
                        aria-pressed={revealed}
                        disabled={disabled}
                        onClick={() => onToggleReveal(field.id)}
                      >
                        {revealed ? <EyeSlash size={13} aria-hidden /> : <Eye size={13} aria-hidden />}
                      </button>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    className="ade-modern-btn ade-mcp-dlg-remove"
                    data-variant="ghost"
                    data-icon="true"
                    aria-label={`Remove ${trimmedFieldName || (isCommand ? "variable" : "header")}`}
                    title="Remove"
                    disabled={disabled}
                    onClick={() => onRemoveRow(field.id)}
                  >
                    <X size={12} weight="bold" aria-hidden />
                  </button>
                </div>
                {showRowError ? (
                  <p id={rowErrorId} className="ade-mcp-dlg-field-error" role="alert">{rowError}</p>
                ) : null}
              </div>
            );
          })}

          {showErrors && validation.firstBadRowId === null && validation.sectionError ? (
            <p className="ade-mcp-dlg-field-error" role="alert">{validation.sectionError}</p>
          ) : null}

          <div>
            <button
              type="button"
              className="ade-modern-btn"
              data-size="sm"
              disabled={disabled || rows.length >= MAX_FIELD_ROWS}
              onClick={onAddRow}
            >
              <Plus size={12} weight="bold" aria-hidden />
              {isCommand ? "Add variable" : "Add header"}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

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
  const reusedFields = editing && !sameMcpServerTarget(editing, preview)
    ? activeFieldRows.filter((row) => !row.value && previousFields?.includes(row.name.trim())).map((row) => row.name.trim())
    : [];
  const destination = reusedFields.length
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

  // Per-field validation (friendly copy matching registry + caller contracts).
  const nameError = useMemo((): string | null => {
    if (isEditing) return null;
    if (!trimmedName) return "Give this server a name.";
    if (trimmedName.length > MAX_NAME_LENGTH) return `Use ${MAX_NAME_LENGTH} characters or fewer.`;
    if (!isValidMcpRegistryName(trimmedName)) {
      return "Start with a letter or number, and use only letters, numbers, - and _.";
    }
    if (isReservedDaexMcpServerName(trimmedName)) return `${BRAND.NAME} uses that name itself. Pick another.`;
    if (existingNames.includes(trimmedName)) return `You already have a server named "${trimmedName}".`;
    return null;
  }, [existingNames, isEditing, trimmedName]);

  const urlError = useMemo((): string | null => {
    const trimmed = form.url.trim();
    if (!trimmed) return "Enter the server's URL.";
    if (trimmed.length > MAX_STRING_LENGTH) return `That URL is too long (maximum ${MAX_STRING_LENGTH.toLocaleString()} characters).`;
    if (!/^https?:\/\//i.test(trimmed)) return "Start the URL with https:// or http://.";
    if (!isValidHttpUrl(trimmed)) return "Enter a valid http:// or https:// URL without spaces.";
    return null;
  }, [form.url]);

  const commandError = useMemo((): string | null => {
    const trimmed = form.command.trim();
    if (!trimmed) return "Enter the command that starts it (for example npx or uvx).";
    if (trimmed.length > MAX_STRING_LENGTH) return `That command is too long (maximum ${MAX_STRING_LENGTH.toLocaleString()} characters).`;
    return null;
  }, [form.command]);

  const argsError = useMemo((): string | null => {
    if (argList.length > MAX_ARGS) return `Use up to ${MAX_ARGS} arguments.`;
    if (argList.some((arg) => arg.length > MAX_STRING_LENGTH)) {
      return `Each argument can be up to ${MAX_STRING_LENGTH.toLocaleString()} characters.`;
    }
    return null;
  }, [argList]);

  const fieldValidation = useMemo(
    () => validateFieldRows(activeFieldRows, isCommand),
    [activeFieldRows, isCommand],
  );

  const firstFormProblem = useMemo((): { field: "name" | "url" | "command" | "args" | "fields"; message: string } | null => {
    if (nameError) return { field: "name", message: nameError };
    if (!isCommand && urlError) return { field: "url", message: urlError };
    if (isCommand && commandError) return { field: "command", message: commandError };
    if (isCommand && argsError) return { field: "args", message: argsError };
    if (fieldValidation.sectionError) return { field: "fields", message: fieldValidation.sectionError };
    return null;
  }, [argsError, commandError, fieldValidation.sectionError, isCommand, nameError, urlError]);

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
    const needsNameAttention = !nextName.trim()
      || !isValidMcpRegistryName(nextName.trim())
      || isReservedDaexMcpServerName(nextName.trim())
      || existingNames.includes(nextName.trim());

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
    const namedFields = activeFieldRows
      .map((field) => ({ ...field, name: field.name.trim() }))
      .filter((field) => field.name.length > 0);

    if (confirmRequired) {
      setSubmitError(needsDestinationApproval ? "Review where the saved values will be sent."
        : "Review the other connection before adding this account.");
      return;
    }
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
    : (submitAttempted && firstFormProblem ? firstFormProblem.message : null);

  const primaryActionLabel = isJsonMode
    ? (parsedServers.length > 1 && selectedSnippetIndex !== null ? "Use selected" : "Fill form")
    : isEditing
      ? (saving ? "Saving…" : "Save")
      : (saving ? "Adding…" : "Add");

  const primaryActionDisabled = saving || (isJsonMode ? !snippet.trim() : confirmRequired);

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
      bodyStyle={{ paddingBottom: 14 }}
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
                  maxLength={MAX_NAME_LENGTH}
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
                        A program this computer starts, like <code>npx</code> or <code>uvx</code>.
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
                      {editing ? "Changing the URL may require you to sign in again."
                        : "If this server needs a browser sign-in, you can sign in after adding it."}
                    </p>
                  )}
                  <McpSecretWarnings server={{ transport: form.urlTransport, url: form.url }} where="url" />
                </div>
              )}

              {destination ? (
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
