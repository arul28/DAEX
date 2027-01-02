import type { MutableRefObject, RefObject } from "react";
import { Banner } from "../../ui/notice";
import { CaretRight, Check, Eye, EyeSlash, Plus, X } from "@phosphor-icons/react";
import { isReservedDaexMcpServerName } from "../../../../shared/callerMcpServers";
import { MCP_REGISTRY_LIMITS, MCP_TRANSPORT_LABEL } from "../../../../shared/mcpRegistry";
import type { McpServerDefinition } from "../../../../shared/mcpServerImport";
import { ModernRows, roveButtons } from "../primitives";
import { McpSecretWarnings } from "./McpSecretWarnings";
import { mcpServerTargetLine } from "./mcpServerStatus";
import { countLabel, isMcpServerNameTaken, type FieldRow, type FieldValidationResult } from "./mcpServerForm";

const SNIPPET_PLACEHOLDER = `{
  "mcpServers": {
    "context7": {
      "type": "http",
      "url": "https://mcp.context7.com/mcp"
    }
  }
}`;

function snippetFieldSummary(definition: McpServerDefinition): string | null {
  if (definition.transport === "stdio") {
    const envCount = Object.keys(definition.env).length;
    return envCount > 0 ? countLabel(envCount, "variable", "variables") : null;
  }
  const headerCount = Object.keys(definition.headers).length;
  return headerCount > 0 ? countLabel(headerCount, "header", "headers") : null;
}

export function SnippetImportPanel({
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
        attempted ? <Banner layout="inline" model={{
          id: "mcp-import-invalid", tone: "error", title: "No valid server found in this JSON",
          detail: "Include a server with a url or command field.", report: false,
        }} /> : <p className="ade-mcp-dlg-hint" role="status">Include a server with a <code>url</code> or <code>command</code> field.</p>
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
            {chosenServer.name && isMcpServerNameTaken(chosenServer.name, existingNames) ? (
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
                const nameExists = Boolean(def.name && isMcpServerNameTaken(def.name, existingNames));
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

export function SecretFieldsDisclosure({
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
              disabled={disabled || rows.length >= MCP_REGISTRY_LIMITS.maxFieldNames}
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
