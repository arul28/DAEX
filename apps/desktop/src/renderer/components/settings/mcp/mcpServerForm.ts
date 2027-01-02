import { BRAND } from "../../../../shared/brand";
import { isReservedDaexMcpServerName } from "../../../../shared/callerMcpServers";
import {
  MCP_REGISTRY_LIMITS, isValidMcpFieldName, isValidMcpRegistryName, type McpRegistryServer, type McpRegistryTransport,
} from "../../../../shared/mcpRegistry";

export type FieldRow = { id: number; name: string; value: string };
export type ServerKind = "url" | "command";
export type DialogMode = ServerKind | "json";
type UrlTransport = Exclude<McpRegistryTransport, "stdio">;
export type PendingFocusTarget = "name" | "url" | "command" | { fieldId: number } | null;

export type FormState = {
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

export type TouchedFields = {
  name: boolean;
  url: boolean;
  command: boolean;
  args: boolean;
  headers: boolean;
  envVars: boolean;
};

export type ImportFeedback = {
  name: string;
  unnamed: boolean;
  kind: ServerKind;
  totalInSnippet: number;
};

export type FieldValidationResult = {
  rowErrors: Map<number, string>;
  sectionError: string | null;
  firstBadRowId: number | null;
};

export const EMPTY_TOUCHED: TouchedFields = {
  name: false,
  url: false,
  command: false,
  args: false,
  headers: false,
  envVars: false,
};

const SPLITTABLE_COMMAND = /^(npx|uvx|node|python3?|bunx?|deno|docker|pnpm|yarn|npm)\s+\S+/i;

/**
 * HTTP is Streamable HTTP, what MCP servers speak today; SSE is the older
 * transport. After saving, DAEX connects and repairs the saved choice if the
 * server speaks the other protocol (`mcpRegistry.connections`).
 */
export const URL_TRANSPORTS: ReadonlyArray<{ value: UrlTransport; label: string }> = [
  { value: "http", label: "HTTP (most servers)" },
  { value: "sse", label: "SSE (older servers)" },
];

let nextFieldId = 1;

export function createEmptyFieldRow(): FieldRow {
  return { id: nextFieldId++, name: "", value: "" };
}

export function fieldRows(values: Record<string, string>): FieldRow[] {
  return Object.entries(values).map(([name, value]) => ({ id: nextFieldId++, name, value }));
}

export function formFromServer(server: McpRegistryServer | null): FormState {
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
export function preserveEditingMetadata(editing: McpRegistryServer | null): Partial<McpRegistryServer> {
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
    if (trimmedName.length > MCP_REGISTRY_LIMITS.maxFieldNameLength) {
      mark(row.id, `Use ${MCP_REGISTRY_LIMITS.maxFieldNameLength} characters or fewer for this ${kindWord} name.`);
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
  if (namedCount > MCP_REGISTRY_LIMITS.maxFieldNames) {
    sectionError = `Use up to ${MCP_REGISTRY_LIMITS.maxFieldNames} ${isCommand ? "environment variables" : "headers"}.`;
  } else if (firstBadRowId !== null) {
    sectionError = rowErrors.get(firstBadRowId) ?? null;
  }
  return { rowErrors, sectionError, firstBadRowId };
}

export function canOfferCommandSplit(command: string, argsText: string): boolean {
  if (argsText.trim().length > 0) return false;
  const trimmed = command.trim();
  return SPLITTABLE_COMMAND.test(trimmed) && !/["'`\\]/.test(trimmed);
}

export function countLabel(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/** Names match without regard to case: agents see them as tool prefixes, where "Sentry" and "sentry" read as one server. */
export function isMcpServerNameTaken(name: string, existingNames: readonly string[]): boolean {
  const key = name.trim().toLowerCase();
  return existingNames.some((existing) => existing.toLowerCase() === key);
}

export function validateServerName(trimmedName: string, existingNames: readonly string[]): string | null {
  if (!trimmedName) return "Give this server a name.";
  if (trimmedName.length > MCP_REGISTRY_LIMITS.maxNameLength) return `Use ${MCP_REGISTRY_LIMITS.maxNameLength} characters or fewer.`;
  if (!isValidMcpRegistryName(trimmedName)) {
    return "Start with a letter or number, and use only letters, numbers, - and _.";
  }
  if (isReservedDaexMcpServerName(trimmedName)) return `${BRAND.NAME} uses that name itself. Pick another.`;
  if (isMcpServerNameTaken(trimmedName, existingNames)) return `You already have a server named "${trimmedName}".`;
  return null;
}

function validateUrl(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed) return "Enter the server's URL.";
  if (trimmed.length > MCP_REGISTRY_LIMITS.maxStringLength) return `That URL is too long (maximum ${MCP_REGISTRY_LIMITS.maxStringLength.toLocaleString()} characters).`;
  if (!/^https?:\/\//i.test(trimmed)) return "Start the URL with https:// or http://.";
  if (!isValidHttpUrl(trimmed)) return "Enter a valid http:// or https:// URL without spaces.";
  return null;
}

function validateCommand(command: string): string | null {
  const trimmed = command.trim();
  if (!trimmed) return "Enter the command that starts it (for example npx or uvx).";
  if (trimmed.length > MCP_REGISTRY_LIMITS.maxStringLength) return `That command is too long (maximum ${MCP_REGISTRY_LIMITS.maxStringLength.toLocaleString()} characters).`;
  return null;
}

function validateArgs(argList: readonly string[]): string | null {
  if (argList.length > MCP_REGISTRY_LIMITS.maxArgs) return `Use up to ${MCP_REGISTRY_LIMITS.maxArgs} arguments.`;
  if (argList.some((arg) => arg.length > MCP_REGISTRY_LIMITS.maxStringLength)) {
    return `Each argument can be up to ${MCP_REGISTRY_LIMITS.maxStringLength.toLocaleString()} characters.`;
  }
  return null;
}

export function validateServerForm(
  form: FormState, argList: readonly string[], existingNames: readonly string[], editing: boolean,
) {
  const command = form.kind === "command";
  const nameError = editing ? null : validateServerName(form.name.trim(), existingNames);
  const urlError = command ? null : validateUrl(form.url);
  const commandError = command ? validateCommand(form.command) : null;
  const argsError = command ? validateArgs(argList) : null;
  const fieldValidation = validateFieldRows(command ? form.envVars : form.headers, command);
  const errors = {
    name: nameError, url: urlError, command: commandError, args: argsError, fields: fieldValidation.sectionError,
  };
  const firstError = () => {
    for (const field of ["name", "url", "command", "args", "fields"] as const) {
      const message = errors[field];
      if (message) return { field, message };
    }
    return null;
  };
  return { nameError, urlError, commandError, argsError, fieldValidation, firstFormProblem: firstError() };
}
