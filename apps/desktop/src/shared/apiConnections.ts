import { apiConnectionId, connectionTextField as textField, validConnectionModel } from "./connectionRoute";
import type { ModelsByHarness } from "./connectionCompatibility";
import {
  CONNECTION_HARNESSES, isConnectionHarness, type ConnectionChange, type ConnectionHarness, type ConnectionPreferences,
} from "./connectionPreferences";
import { nativeKeyEndpoint, parseNativeKeyRef, type NativeKeyRef, type NativeKeySource } from "./nativeKeyLink";
import { decodeOpenCodeRegistryId, encodeOpenCodeRegistryId, isOpenCodeHouseProvider, isOpenCodeZenFreeModel, type OpenCodeHouseProviderId } from "./opencodeProviders";
import { nativeKeyProvider } from "./types/apiCredentials";
import { MAX_MACHINES_IN_LIST, whereAllowsMachine, type WhereScope } from "./whereScope";

export type { ModelsByHarness };

// Presets describe the address a person enters. The runtime selects the adapter.
export const API_FORMATS = {
  chat: { label: "OpenAI-compatible · Chat Completions", example: "https://api.example.com/v1" },
  responses: { label: "OpenAI · Responses", example: "https://api.openai.com/v1" },
  anthropic: { label: "Anthropic · Messages", example: "https://api.anthropic.com/v1" },
  gemini: { label: "Google Gemini", example: "https://generativelanguage.googleapis.com/v1beta" },
  "azure-chat": { label: "Azure OpenAI · Chat Completions", example: "https://your-resource.openai.azure.com/openai/v1" },
  "azure-responses": { label: "Azure OpenAI · Responses", example: "https://your-resource.openai.azure.com/openai/v1" },
  ollama: { label: "Ollama", example: "http://localhost:11434/v1" },
  lmstudio: { label: "LM Studio", example: "http://localhost:1234/v1" },
} as const;

export type ApiFormat = keyof typeof API_FORMATS;
export const OPEN_CODE_CONSOLE_BASE_URL = "https://opencode.ai/inference/openai/v1";

// OpenCode 2.6.7's Responses adapter requires a nonempty apiKey before it
// constructs a request, including for localhost and header-only gateways.
export const responsesKeyRequired = "OpenAI Responses requires an API key. Enter it in the API key field.";

export type ConnectionDetails = {
  name: string;
  format: ApiFormat;
  baseUrl: string;
  where: WhereScope;
  /** Missing on legacy OpenCode connections. An explicit empty list enables no harness. */
  harnesses?: ConnectionHarness[];
  /** An explicit link to an existing account key. No key or headers are stored on the link. */
  nativeKeyRef?: NativeKeyRef;
  /** One explicit Console key for selected native paid Zen and Go registry IDs. */
  openCodeConsole?: true;
};

// No secrets in the list, even when the viewer can edit this connection.
type ConnectionModels = {
  models: string[];
  /** Compatibility hints only. [] means no selected matches, and omission means unknown. */
  modelsByHarness?: ModelsByHarness;
  /** Display only. Model IDs stay unchanged for tests, launches, recents and saved chats. */
  modelNicknames?: Record<string, string>;
  testedModel?: string;
};

export type ApiConnection = ConnectionDetails & ConnectionModels & {
  id: string;
  revision?: string;
  keyTail?: string;
  headerNames: string[];
};

export type ConnectionDraft = ConnectionDetails & {
  id?: string;
  key: string;
  headers: { name: string; value: string }[];
};

export type StoredApiConnection = ConnectionDraft & ConnectionModels & { id: string };
export type ApiConnectionOperation =
  | { action: "list" }
  | { action: "preferences" }
  | { action: "changePreference"; change: ConnectionChange; revision: string }
  | { action: "models"; draft: ConnectionDraft }
  | { action: "test"; draft: ConnectionDraft; model: string }
  | ({ action: "save"; draft: ConnectionDraft; revision?: string } & ConnectionModels)
  | { action: "remove"; id: string; revision: string };

export type ApiConnectionResult = {
  connections?: ApiConnection[];
  nativeKeys?: NativeKeySource[];
  connection?: ApiConnection;
  preferences?: ConnectionPreferences;
  /** "absent" until the first change is saved. */
  preferencesRevision?: string;
  models?: string[];
  modelsByHarness?: ModelsByHarness;
  ok?: boolean;
};

export const apiConnectionPrefix = "api-connection/";
export const connectionPreferencesVaultKey = "connection-preferences-v1";
export const apiConnectionPath = "/cloud/api-connections";
export const connectionPreferencesPath = apiConnectionPath + "/preferences";
export { apiConnectionId, validConnectionModel };

export const OPENCODE_API_CONNECTION_PROVIDER_PREFIX = "daex-";

/** Metadata for the picker only. It never grants access to a model or a computer. */
export type ApiModelMetadata = { apiConnectionName?: string; apiKeyTested?: boolean };

export function apiModelMetadata(model: ApiModelMetadata): ApiModelMetadata {
  return model.apiConnectionName ? { apiConnectionName: model.apiConnectionName, apiKeyTested: model.apiKeyTested === true } : {};
}

export function connectionModelName(row: Pick<ApiConnection, "name" | "modelNicknames">, model: string): string {
  return row.modelNicknames && Object.hasOwn(row.modelNicknames, model)
    ? row.modelNicknames[model]!
    : row.name + " · " + model;
}

export function hasTestedApiKey(row: ApiConnection | StoredApiConnection): boolean {
  return !row.openCodeConsole && !!row.testedModel && !!("key" in row ? row.key : row.keyTail);
}

export function isOpenCodeApiConnectionProviderId(providerId: string | null | undefined): boolean {
  if (!providerId?.startsWith(OPENCODE_API_CONNECTION_PROVIDER_PREFIX)) return false;
  return apiConnectionId.test(providerId.slice(OPENCODE_API_CONNECTION_PROVIDER_PREFIX.length));
}

export function isLoopback(url: URL): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

export function apiBase(value: string): URL | null {
  if (!value || value.length > 1024 || /[?#\\\s]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password || /\/(chat\/completions|responses|messages|models)\/?$/i.test(url.pathname)) return null;
    if (isLoopback(url)) return ["http:", "https:"].includes(url.protocol) ? url : null;
    // Public DNS names only. Require private or internal addresses to stay off the account service.
    if (url.protocol !== "https:" || !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]+$/i.test(url.hostname)) return null;
    if (/(^|\.)(localhost|local|internal|intranet|lan|home|arpa|localdomain|onion|invalid)$/i.test(url.hostname)) return null;
    return url;
  } catch { return null; }
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** A missing payer revision is a stale choice, including when the OpenCode
 * selection parser would otherwise reject it before the vault lookup. */
export function apiDefaultMissingRevision(change: unknown): boolean {
  if (!object(change) || change.kind !== "default" || change.forNewChats !== true || !object(change.selection)) return false;
  const { id, keyVersion } = change.selection;
  return typeof id === "string" && id.startsWith("api:") && apiConnectionId.test(id.slice(4))
    && (keyVersion == null || keyVersion === "");
}

export function connectionWhere(raw: unknown, stored = false): WhereScope | null {
  if (!object(raw) || !Array.isArray(raw.machines) || raw.machines.length > MAX_MACHINES_IN_LIST) return null;
  const { mode, machines } = raw;
  if (mode !== "everywhere" && mode !== "except" && mode !== "only") return null;
  // Removing the last allowed computer can leave a saved, fully withheld row.
  if (mode === "everywhere" ? machines.length : !machines.length && !(stored && mode === "only")) return null;
  if (machines.some(key => !textField(key, 128) || !key || key.trim() !== key)) return null;
  return { mode, machines: [...new Set<string>(machines)] };
}

const reservedHeaders = new Set([
  "host", "connection", "content-length", "transfer-encoding", "upgrade", "te", "proxy-authorization",
  "proxy-connection", "keep-alive", "trailer", "content-type", "cookie", "origin", "forwarded", "expect",
  "__proto__", "prototype", "constructor",
]);
export function validApiHeader(name: string): boolean {
  return /^[a-z0-9_-]+$/i.test(name) && !reservedHeaders.has(name.toLowerCase())
    && !/^(cf-|x-forwarded-|proxy-|x-ade-|x-daex-|sec-)/i.test(name);
}

/** Use the same base path for a connection test and a later OpenCode chat. */
export function connectionBasePath(path: string, format: ApiFormat): string {
  const root = path.replace(/\/+$/, "");
  if (format === "anthropic" || format === "gemini") {
    return /\/v\d+[a-z0-9]*$/i.test(root) ? root : root + (format === "gemini" ? "/v1beta" : "/v1");
  }
  if (format === "azure-chat" || format === "azure-responses") {
    if (!root) return "/openai/v1";
    if (/\/openai$/i.test(root)) return root + "/v1";
  }
  return root || "/v1";
}

export function parseConnectionDraft(input: unknown, stored = false): ConnectionDraft | null {
  if (!object(input)) return null;
  const { id, name, format, baseUrl, key, headers, harnesses } = input;
  if (harnesses !== undefined && (!Array.isArray(harnesses) || harnesses.length > CONNECTION_HARNESSES.length
    || !harnesses.every(isConnectionHarness) || new Set(harnesses).size !== harnesses.length)) return null;
  const where = connectionWhere(input.where, stored);
  if (id !== undefined && (!textField(id, 36) || !apiConnectionId.test(id))) return null;
  if (!where || !textField(name, 100) || !name.trim() || !textField(format, 32) || !Object.hasOwn(API_FORMATS, format)) return null;
  if (!textField(baseUrl, 1024) || !textField(key, 8192) || !Array.isArray(headers) || headers.length > 16) return null;
  if (input.openCodeConsole !== undefined) {
    // Compare the submitted address verbatim. An ordinary connection to this
    // same URL stays ordinary. Only an edit can retain an existing Console key.
    if (input.openCodeConsole !== true || baseUrl !== OPEN_CODE_CONSOLE_BASE_URL || format !== "chat"
      || input.nativeKeyRef !== undefined || headers.length || harnesses?.length !== 1 || harnesses[0] !== "opencode"
      || (!key.trim() && (stored || !id)) || (key.trim() && !/^[\x21-\x7e]+$/.test(key.trim()))) return null;
    return { id, name: name.trim(), format, baseUrl, key: key.trim(), where, headers: [], harnesses, openCodeConsole: true };
  }
  if (input.nativeKeyRef !== undefined) {
    const nativeKeyRef = parseNativeKeyRef(input.nativeKeyRef);
    if (!nativeKeyRef || key !== "" || headers.length || !harnesses) return null;
    const endpoint = nativeKeyEndpoint(nativeKeyRef.provider);
    // Compare the submitted address verbatim, before URL normalization. The
    // provider's own harness must keep its native billing and selection path.
    if (baseUrl !== endpoint.baseUrl || format !== endpoint.format
      || harnesses.some(harness => nativeKeyProvider(harness) === nativeKeyRef.provider)) return null;
    return { id, name: name.trim(), ...endpoint, key: "", headers: [], nativeKeyRef, where, harnesses };
  }
  const address = apiBase(baseUrl);
  if (!address || /\/models\/[^/]+:(?:stream)?generateContent\/?$/i.test(address.pathname) || (isLoopback(address) && whereAllowsMachine(where, null, true))) return null;
  if (key.trim() && !/^[\x21-\x7e]+$/.test(key.trim())) return null;
  const parsed: ConnectionDraft["headers"] = [];
  const names = new Set<string>();
  for (const header of headers) {
    if (!object(header) || !textField(header.name, 100) || !textField(header.value, 4096)) return null;
    const lower = header.name.toLowerCase();
    if (!validApiHeader(lower) || names.has(lower) || /[^\x20-\x7e]/.test(header.value)) return null;
    names.add(lower);
    parsed.push({ name: header.name, value: header.value });
  }
  return {
    id, name: name.trim(), format: format as ApiFormat, baseUrl: address.origin + connectionBasePath(address.pathname, format as ApiFormat),
    key: key.trim(), where, headers: parsed, ...(harnesses !== undefined ? { harnesses } : {}),
  };
}

/** Classify a canonical, selected model ID. This says nothing about a key's
 * entitlement to use either service, even when both list the same raw model. */
export function openCodeConsoleModelSource(id: string): OpenCodeHouseProviderId | null {
  if (typeof id !== "string" || id.length > 300) return null;
  const model = decodeOpenCodeRegistryId(id);
  if (!model) return null;
  const { openCodeProviderId: source, openCodeModelId: raw } = model;
  if (!isOpenCodeHouseProvider(source) || !validConnectionModel(raw)
    || encodeOpenCodeRegistryId(source, raw) !== id
    || (source === "opencode" && isOpenCodeZenFreeModel(raw))) return null;
  return source;
}

/** A native plan must be explicitly selected on a Console row. Neither its
 * endpoint nor the presence of the other plan makes a key eligible. */
export function matchesConsoleSource(row: ApiConnection, harness: ConnectionHarness, source: string): boolean {
  if (!row.openCodeConsole) return !isOpenCodeHouseProvider(source);
  return harness === "opencode" && row.harnesses?.length === 1 && row.harnesses[0] === "opencode"
    && row.models.some(model => openCodeConsoleModelSource(model) === source);
}

/** The only projection exposed by the account service. Never spread a stored record into a reply. */
export function apiConnectionSummary(row: StoredApiConnection, revision: string): ApiConnection {
  const { id, name, baseUrl, format, where, models, testedModel, key, headers, modelNicknames } = row;
  return {
    id, name, baseUrl, format, where, models, testedModel, revision, modelNicknames,
    ...(row.modelsByHarness ? { modelsByHarness: row.modelsByHarness } : {}),
    ...(row.harnesses !== undefined ? { harnesses: row.harnesses } : {}),
    ...(row.nativeKeyRef ? { nativeKeyRef: row.nativeKeyRef } : {}),
    ...(row.openCodeConsole ? { openCodeConsole: true } : {}),
    keyTail: row.nativeKeyRef ? "••••" : key ? (key.length > 8 ? key.slice(-4) : "••••") : undefined,
    headerNames: headers.map(h => h.name),
  };
}

const maxStoredConnectionLength = 64_000;
const scopedConnectionVersion = 2;

/** A legacy runtime ignores new fields on a flat record and registers the
 * credential as a generic OpenCode provider. Keep every required field inside
 * the envelope, including for [] and explicit OpenCode-only selections.
 * Console keys and native links always require an explicit harness list. */
export function serializeStoredApiConnection(row: StoredApiConnection): string | null {
  const scoped = row.harnesses !== undefined || row.openCodeConsole === true || row.nativeKeyRef !== undefined;
  const value = JSON.stringify(scoped ? { version: scopedConnectionVersion, connection: row } : row);
  return value.length <= maxStoredConnectionLength ? value : null;
}

export function parseStoredApiConnection(value: string): StoredApiConnection | null {
  if (!value || value.length > maxStoredConnectionLength) return null;
  try {
    const payload: unknown = JSON.parse(value);
    if (!object(payload)) return null;
    let raw = payload;
    // A damaged or future envelope must never fall through to the flat
    // reader. Flat records remain valid for existing rows and editor DTOs.
    if (Object.hasOwn(payload, "version") || Object.hasOwn(payload, "connection")) {
      if (payload.version !== scopedConnectionVersion || Object.keys(payload).length !== 2
        || !object(payload.connection) || !Array.isArray(payload.connection.harnesses)
        || Object.hasOwn(payload.connection, "version") || Object.hasOwn(payload.connection, "connection")) return null;
      raw = payload.connection;
    }
    const draft = parseConnectionDraft(raw, true);
    if (!draft?.id || !Array.isArray(raw.models) || !raw.models.length || raw.models.length > 5000) return null;
    if (draft.openCodeConsole) {
      if (raw.modelsByHarness !== undefined || !raw.models.every(id => openCodeConsoleModelSource(id))) return null;
    } else if (!raw.models.every(validConnectionModel)) return null;
    if (draft.headers.some(h => !h.value.trim())) return null;
    if (!draft.nativeKeyRef && !draft.key && (draft.format === "responses"
      || (!draft.headers.length && !isLoopback(new URL(draft.baseUrl))))) return null;
    const selected = new Set<string>(raw.models);
    const models = [...selected];
    const modelsByHarness: ModelsByHarness = {};
    if (raw.modelsByHarness !== undefined) {
      if (!object(raw.modelsByHarness)) return null;
      for (const [harness, ids] of Object.entries(raw.modelsByHarness)) {
        if ((harness !== "codex" && harness !== "claude") || !Array.isArray(ids)
          || ids.length > 5000 || !ids.every(validConnectionModel)) return null;
        // Preserve [] even when none of this client's models were selected.
        modelsByHarness[harness] = [...new Set(ids.filter(id => selected.has(id)))];
      }
    }
    const names: [string, string][] = [];
    if (raw.modelNicknames !== undefined) {
      if (!object(raw.modelNicknames)) return null;
      for (const [model, nickname] of Object.entries(raw.modelNicknames)) {
        if (!selected.has(model)) continue;
        if (!textField(nickname, 80)) return null;
        if (nickname.trim()) names.push([model, nickname.trim()]);
      }
    }
    const testedModel = !draft.nativeKeyRef && !draft.openCodeConsole && typeof raw.testedModel === "string" && models.includes(raw.testedModel)
      ? raw.testedModel : undefined;
    return {
      ...draft, id: draft.id, models, testedModel,
      ...(Object.keys(modelsByHarness).length ? { modelsByHarness } : {}),
      ...(names.length ? { modelNicknames: Object.fromEntries(names) } : {}),
    };
  } catch { return null; }
}
