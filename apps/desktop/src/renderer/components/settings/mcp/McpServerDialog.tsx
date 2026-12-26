import React, { useMemo, useState } from "react";
import { Plus, X } from "@phosphor-icons/react";
import { ADE_RESERVED_MCP_SERVER_NAMES } from "../../../../shared/callerMcpServers";
import {
  isValidMcpFieldName,
  isValidMcpRegistryName,
  mcpSecretVaultKey,
  normalizeMcpRegistryServer,
  type McpRegistryServer,
  type McpRegistryTransport,
  type McpSecretField,
} from "../../../../shared/mcpRegistry";
import { parseMcpServerSnippet, type McpServerDefinition } from "../../../../shared/mcpServerImport";
import {
  DEFAULT_PROJECTS_SCOPE,
  normalizeProjectsScope,
  normalizeWhereScope,
  type ProjectsScope,
  type WhereScope,
} from "../../../../shared/whereScope";
import { Dialog } from "../../ui/dialog";
import { Banner, noticeKindModel, type NoticeKind } from "../../ui/notice";
import { ModernRows } from "../primitives";
import { SettingsSegmented } from "../primitives/SettingsControls";
import { ProjectScopeRow } from "../integrations/integrationAppShared";
import type { IntegrationScopesState } from "../integrations/useIntegrationScopes";
import { McpComputersGrid } from "./McpComputersGrid";
import { McpSecretWarnings } from "./McpSecretWarnings";
import type { McpSecretValue } from "./useMcpRegistry";
import { BRAND } from "../../../../shared/brand";
// The dialog also opens from the Integrations home, which does not load this.
import "./mcpServers.css";

/**
 * Add or edit one MCP server.
 *
 * A server is a name plus either a command (with arguments and env variables)
 * or a URL (with headers). The values of those variables and headers are
 * secrets: this form sends them to the vault and the list only ever keeps their
 * names, so an edit shows a saved value as "Saved", never as text. Leaving a
 * saved value's box empty keeps it.
 *
 * The name is the key everything else hangs off (the vault items, the "off
 * here" lists, the tool names agents see), so it is set once and not edited.
 */

type FieldRow = { id: number; name: string; value: string };

type FormState = {
  name: string;
  transport: McpRegistryTransport;
  command: string;
  /** One argument per line: an argument may hold spaces, a line cannot be misread. */
  argsText: string;
  url: string;
  fields: FieldRow[];
};

type ServerKind = "url" | "command";

const KINDS: ReadonlyArray<{ value: ServerKind; label: string }> = [
  { value: "url", label: "URL" },
  { value: "command", label: "Command" },
];

/**
 * HTTP is Streamable HTTP, what MCP servers speak today; SSE is the older
 * transport. Not a guess the person has to get right: after a save DAEX
 * connects to the server and corrects the saved choice if the server answers
 * the other way (`mcpRegistry.connections`).
 */
const URL_TRANSPORTS: ReadonlyArray<{ value: Exclude<McpRegistryTransport, "stdio">; label: string }> = [
  { value: "http", label: "HTTP (most servers)" },
  { value: "sse", label: "SSE (older servers)" },
];

const SNIPPET_PLACEHOLDER = '{ "mcpServers": { "context7": { "type": "http", "url": "https://mcp.context7.com/mcp" } } }';

let nextFieldId = 1;

function fieldRows(values: Record<string, string>): FieldRow[] {
  return Object.entries(values).map(([name, value]) => ({ id: nextFieldId++, name, value }));
}

function formFromDefinition(definition: McpServerDefinition): FormState {
  return {
    name: definition.name,
    transport: definition.transport,
    command: definition.command ?? "",
    argsText: (definition.args ?? []).join("\n"),
    url: definition.url ?? "",
    fields: fieldRows(definition.transport === "stdio" ? definition.env : definition.headers),
  };
}

function formFromServer(server: McpRegistryServer | null): FormState {
  // Most servers people add by hand are remote, and most remote ones speak HTTP.
  if (!server) return { name: "", transport: "http", command: "", argsText: "", url: "", fields: [] };
  const names = server.transport === "stdio" ? server.envNames : server.headerNames;
  return {
    name: server.name,
    transport: server.transport,
    command: server.command ?? "",
    argsText: (server.args ?? []).join("\n"),
    url: server.url ?? "",
    fields: names.map((name) => ({ id: nextFieldId++, name, value: "" })),
  };
}

export function McpServerDialog({
  editing,
  existingNames,
  heldSecretKeys,
  scopes,
  onClose,
  onSave,
}: {
  /** The server being edited, or null to add one. */
  editing: McpRegistryServer | null;
  existingNames: readonly string[];
  /** Vault keys this computer holds, so an edit can say which values are saved. Null when unknown. */
  heldSecretKeys: ReadonlySet<string> | null;
  /** Account computers and projects, so new servers pick where they run before saving secrets. */
  scopes: IntegrationScopesState;
  onClose: () => void;
  /** Resolves to null when saved, or a sentence to show in the dialog. */
  onSave: (server: McpRegistryServer, secrets: McpSecretValue[]) => Promise<string | null>;
}) {
  const [form, setForm] = useState<FormState>(() => formFromServer(editing));
  const [where, setWhere] = useState<WhereScope>(() =>
    editing?.where
      ? normalizeWhereScope(editing.where)
      : scopes.defaultWhereForNewConnection(),
  );
  // A new server goes to the open project until the person picks something
  // else. Worked out on each render, not once at mount: the project list loads
  // after the dialog opens. With no project open there is no safe guess, so
  // it stays null and the person has to choose.
  const [pickedProjects, setPickedProjects] = useState<ProjectsScope | null>(() =>
    editing ? normalizeProjectsScope(editing.projects ?? DEFAULT_PROJECTS_SCOPE) : null,
  );
  const projects = pickedProjects ?? (scopes.currentProject ? scopes.defaultProjectsForApp("current_project") : null);
  const [snippetOpen, setSnippetOpen] = useState(false);
  const [snippet, setSnippet] = useState("");
  const [snippetNote, setSnippetNote] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [error, setError] = useState<{ message: string; kind: NoticeKind } | null>(null);

  const patch = (next: Partial<FormState>) => {
    setForm((prev) => ({ ...prev, ...next }));
    setError(null);
  };
  const isCommand = form.transport === "stdio";
  const secretField: McpSecretField = isCommand ? "env" : "header";
  const name = form.name.trim();
  const argList = useMemo(
    () => form.argsText.split("\n").map((arg) => arg.trim()).filter(Boolean),
    [form.argsText],
  );

  const savedHere = (fieldName: string): boolean =>
    editing != null
    && (editing.transport === "stdio") === isCommand
    && (isCommand ? editing.envNames : editing.headerNames).includes(fieldName)
    && heldSecretKeys?.has(mcpSecretVaultKey(editing.name, secretField, fieldName)) === true;

  const problem = useMemo((): string | null => {
    if (!name) return "Give it a name.";
    if (!isValidMcpRegistryName(name)) return "The name can use letters, numbers, - and _.";
    if (ADE_RESERVED_MCP_SERVER_NAMES.includes(name)) return `${BRAND.NAME} uses that name itself. Pick another.`;
    if (!editing && existingNames.includes(name)) return `You already have a server named ${name}.`;
    if (isCommand && !form.command.trim()) return "Enter the command that starts it.";
    if (!isCommand && !/^https?:\/\/\S+$/i.test(form.url.trim())) return "Enter a URL that starts with http:// or https://.";
    const names = form.fields.map((field) => field.name.trim()).filter(Boolean);
    const bad = names.find((entry) => !isValidMcpFieldName(entry));
    if (bad) return `${bad} can use letters, numbers, - and _ only.`;
    if (new Set(names).size !== names.length) return "Two values have the same name.";
    if (!projects) return "Choose which projects get it.";
    return null;
  }, [editing, existingNames, form.command, form.fields, form.url, isCommand, name, projects]);

  const fillFromSnippet = () => {
    const servers = parseMcpServerSnippet(snippet);
    const first = servers[0];
    if (!first) {
      setSnippetNote("No server found in that. Paste the JSON a server's own page gives you.");
      return;
    }
    setForm(formFromDefinition(first));
    setError(null);
    setSnippetNote(servers.length > 1 ? `That has ${servers.length} servers. This is the first, ${first.name}.` : null);
    setSnippetOpen(false);
  };

  const save = async () => {
    if (problem || saving || !projects) {
      setError(problem ? { message: problem, kind: "hint" } : null);
      return;
    }
    const fields = form.fields.map((field) => ({ ...field, name: field.name.trim() })).filter((field) => field.name);
    const server = normalizeMcpRegistryServer({
      name,
      ...(editing?.label ? { label: editing.label } : {}),
      ...(editing?.catalogueId ? { catalogueId: editing.catalogueId } : {}),
      ...(where.mode !== "everywhere" ? { where } : {}),
      ...(projects.mode !== "all" || projects.personalChats === false ? { projects } : {}),
      transport: form.transport,
      command: form.command,
      args: argList,
      url: form.url,
      envNames: isCommand ? fields.map((field) => field.name) : [],
      headerNames: isCommand ? [] : fields.map((field) => field.name),
      enabled: editing?.enabled ?? true,
    });
    if (!server) {
      setError({ message: `${BRAND.NAME} can't save that server. Check its name and its command or URL.`, kind: "hint" });
      return;
    }
    setSaving(true);
    const outcome = await onSave(server, fields.map((field) => ({ field: secretField, name: field.name, value: field.value })));
    setSaving(false);
    if (outcome) setError({ message: outcome, kind: "failure" });
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={editing ? `Edit ${editing.name}` : "Add an MCP server"}
      size="md"
      maxHeight="min(720px, calc(100vh - 48px))"
      dismissible={!saving}
      testId="mcp-server-dialog"
      footerStart={error ? (
        <Banner
          layout="inline"
          style={{ minWidth: 0 }}
          model={{
            id: "mcp-server-dialog-error",
            ...noticeKindModel(error.kind, error.kind === "failure" ? { surface: "mcp_server_save" } : undefined),
            title: error.message,
            dismiss: { onDismiss: () => setError(null) },
          }}
        />
      ) : null}
      actions={[
        { label: editing ? "Save" : "Add", onClick: () => void save(), busy: saving, disabled: saving },
        { label: "Cancel", onClick: onClose, disabled: saving },
      ]}
    >
      <div className="ade-mcp-form">
        {!editing ? (
          <div className="ade-ap-field">
            <div>
              <button type="button" className="ade-modern-btn" data-variant="link" onClick={() => setSnippetOpen((prev) => !prev)}>
                {snippetOpen ? "Fill it in by hand" : "Paste JSON instead"}
              </button>
            </div>
            {snippetOpen ? (
              <>
                <textarea
                  className="ade-modern-field"
                  aria-label="MCP server JSON"
                  rows={6}
                  spellCheck={false}
                  placeholder={SNIPPET_PLACEHOLDER}
                  value={snippet}
                  onChange={(event) => setSnippet(event.target.value)}
                />
                <div>
                  <button type="button" className="ade-modern-btn" onClick={fillFromSnippet} disabled={!snippet.trim()}>
                    Fill the form
                  </button>
                </div>
              </>
            ) : null}
            {snippetNote ? <p className="ade-modern-muted">{snippetNote}</p> : null}
          </div>
        ) : null}

        <div className="ade-ap-field">
          <label htmlFor="mcp-server-name">Name</label>
          <input
            id="mcp-server-name"
            className="ade-modern-field"
            data-mono="true"
            value={form.name}
            disabled={editing != null}
            placeholder="context7"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            onChange={(event) => patch({ name: event.target.value })}
          />
          <p className="ade-modern-muted">
            {editing
              ? "The name can't be changed. To rename it, remove the server and add it again."
              : "Agents see its tools under this name. It can't be changed later."}
          </p>
        </div>

        <div className="ade-ap-field">
          <span className="ade-mcp-label">How {BRAND.NAME} reaches it</span>
          <div>
            <SettingsSegmented
              ariaLabel={`How ${BRAND.NAME} reaches it`}
              value={isCommand ? "command" : "url"}
              options={KINDS}
              onChange={(kind) => {
                if ((kind === "command") === isCommand) return;
                // Env variables and headers are different things: switching
                // between a command and a URL starts their list again.
                patch({ transport: kind === "command" ? "stdio" : "http", fields: [] });
              }}
            />
          </div>
          <p className="ade-modern-muted">
            {isCommand
              ? "A program this computer starts, like npx or uvx."
              : "A server on the internet (or your network) at a web address."}
          </p>
        </div>

        {isCommand ? (
          <>
            <div className="ade-ap-field">
              <label htmlFor="mcp-server-command">Command</label>
              <input
                id="mcp-server-command"
                className="ade-modern-field"
                data-mono="true"
                value={form.command}
                placeholder="npx"
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                onChange={(event) => patch({ command: event.target.value })}
              />
            </div>
            <div className="ade-ap-field">
              <label htmlFor="mcp-server-args">Arguments, one per line</label>
              <textarea
                id="mcp-server-args"
                className="ade-modern-field"
                rows={3}
                spellCheck={false}
                placeholder={"-y\n@upstash/context7-mcp"}
                value={form.argsText}
                onChange={(event) => patch({ argsText: event.target.value })}
              />
              <McpSecretWarnings server={{ transport: "stdio", args: argList }} where="args" />
            </div>
          </>
        ) : (
          <div className="ade-ap-field">
            <label htmlFor="mcp-server-url">URL</label>
            <input
              id="mcp-server-url"
              className="ade-modern-field"
              data-mono="true"
              value={form.url}
              placeholder="https://mcp.example.com/mcp"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              onChange={(event) => patch({ url: event.target.value })}
            />
            <p className="ade-modern-muted">
              If it asks you to sign in with a browser, {BRAND.NAME} shows a Sign in button on its row once it&apos;s added. {BRAND.NAME} signs in once for every agent.
            </p>
            <McpSecretWarnings server={{ transport: form.transport, url: form.url }} where="url" />
          </div>
        )}

        {!isCommand ? (
          <div className="ade-ap-field">
            <span className="ade-mcp-label">Connection type</span>
            <div>
              <SettingsSegmented
                ariaLabel="Connection type"
                value={form.transport === "sse" ? "sse" : "http"}
                options={URL_TRANSPORTS}
                onChange={(transport) => patch({ transport })}
              />
            </div>
            <p className="ade-modern-muted">
              Not sure? Leave HTTP. {BRAND.NAME} connects to the server after you save and switches to SSE by itself if that&apos;s what it speaks.
            </p>
          </div>
        ) : null}

        <div className="ade-ap-field">
          <span className="ade-mcp-label">{isCommand ? "Environment variables" : "Headers"}</span>
          <p className="ade-modern-muted">
            Values are kept in your account vault, not in the list. Leave a saved one empty to keep it.
          </p>
          {form.fields.map((field) => (
            <div key={field.id} className="ade-mcp-pair">
              <input
                className="ade-modern-field"
                data-mono="true"
                aria-label={isCommand ? "Variable name" : "Header name"}
                placeholder={isCommand ? "API_KEY" : "Authorization"}
                value={field.name}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                onChange={(event) => patch({
                  fields: form.fields.map((entry) => (entry.id === field.id ? { ...entry, name: event.target.value } : entry)),
                })}
              />
              <input
                className="ade-modern-field"
                data-mono="true"
                type="password"
                autoComplete="off"
                aria-label={`Value of ${field.name || "this one"}`}
                placeholder={savedHere(field.name.trim()) ? "Saved" : "Value"}
                value={field.value}
                onChange={(event) => patch({
                  fields: form.fields.map((entry) => (entry.id === field.id ? { ...entry, value: event.target.value } : entry)),
                })}
              />
              <button
                type="button"
                className="ade-modern-btn"
                data-variant="ghost"
                data-icon="true"
                aria-label={`Remove ${field.name || "this one"}`}
                title="Remove"
                onClick={() => patch({ fields: form.fields.filter((entry) => entry.id !== field.id) })}
              >
                <X size={12} weight="bold" />
              </button>
            </div>
          ))}
          <div>
            <button
              type="button"
              className="ade-modern-btn"
              onClick={() => patch({ fields: [...form.fields, { id: nextFieldId++, name: "", value: "" }] })}
            >
              <Plus size={12} weight="bold" /> {isCommand ? "Add a variable" : "Add a header"}
            </button>
          </div>
        </div>

        {!editing ? (
          <div className="ade-ap-field ade-mcp-dialog-scope">
            <McpComputersGrid
              value={where}
              machines={scopes.machines}
              loading={scopes.machinesLoading}
              disabled={saving}
              onChange={setWhere}
            />
            <ModernRows>
              <ProjectScopeRow
                projects={projects}
                scopes={scopes}
                inDialog
                hidePersonalChats
                disabled={saving}
                onChangeProjects={(next) => {
                  setPickedProjects(next);
                  setError(null);
                }}
              />
            </ModernRows>
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}
