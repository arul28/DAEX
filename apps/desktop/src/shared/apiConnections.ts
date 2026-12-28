import { MAX_MACHINES_IN_LIST, whereAllowsMachine, type WhereScope } from "./whereScope";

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

// OpenCode 2.6.7's Responses adapter requires a nonempty apiKey before it
// constructs a request, including for localhost and header-only gateways.
export const responsesKeyRequired = "OpenAI Responses requires an API key. Enter it in the API key field.";

export type ConnectionDetails = {
  name: string;
  format: ApiFormat;
  baseUrl: string;
  where: WhereScope;
};

// No secrets in the list, even when the viewer can edit this connection.
type ConnectionModels = {
  models: string[];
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
  | { action: "models"; draft: ConnectionDraft }
  | { action: "test"; draft: ConnectionDraft; model: string }
  | ({ action: "save"; draft: ConnectionDraft; revision?: string } & ConnectionModels)
  | { action: "remove"; id: string; revision: string };

export type ApiConnectionResult = {
  connections?: ApiConnection[];
  connection?: ApiConnection;
  models?: string[];
  ok?: boolean;
};

export const apiConnectionPrefix = "api-connection/";
export const apiConnectionPath = "/cloud/api-connections";
export const apiConnectionId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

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
  return !!row.testedModel && !!("key" in row ? row.key : row.keyTail);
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

function textField(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && !/[\p{Cc}]/u.test(value);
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
  const { id, name, format, baseUrl, key, headers } = input;
  const where = connectionWhere(input.where, stored);
  if (id !== undefined && (!textField(id, 36) || !apiConnectionId.test(id))) return null;
  if (!where || !textField(name, 100) || !name.trim() || !textField(format, 32) || !Object.hasOwn(API_FORMATS, format)) return null;
  if (!textField(baseUrl, 1024) || !textField(key, 8192) || !Array.isArray(headers) || headers.length > 16) return null;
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
  return { id, name: name.trim(), format: format as ApiFormat, baseUrl: address.origin + connectionBasePath(address.pathname, format as ApiFormat), key: key.trim(), where, headers: parsed };
}

export function validConnectionModel(id: unknown): id is string {
  if (!textField(id, 200) || !id || id.trim() !== id || ["__proto__", "constructor", "prototype"].includes(id)
    || /(^|\/)\.{1,2}(\/|$)|[?#\\]/.test(id)) return false;
  // Cloud launch accepts 300 ASCII characters including opencode/daex-<uuid>/.
  try { return encodeURIComponent(id).length <= 300 - "opencode/daex-".length - 36 - 1; }
  catch { return false; }
}

/** The only projection exposed by the account service. Never spread a stored record into a reply. */
export function apiConnectionSummary(row: StoredApiConnection, revision: string): ApiConnection {
  const { id, name, baseUrl, format, where, models, testedModel, key, headers, modelNicknames } = row;
  return {
    id, name, baseUrl, format, where, models, testedModel, revision, modelNicknames,
    keyTail: key ? (key.length > 8 ? key.slice(-4) : "••••") : undefined,
    headerNames: headers.map(h => h.name),
  };
}

export function parseStoredApiConnection(value: string): StoredApiConnection | null {
  if (!value || value.length > 64_000) return null;
  try {
    const raw: unknown = JSON.parse(value);
    const draft = parseConnectionDraft(raw, true);
    if (!draft?.id || !object(raw) || !Array.isArray(raw.models) || !raw.models.length || raw.models.length > 5000) return null;
    if (!raw.models.every(validConnectionModel) || draft.headers.some(h => !h.value.trim())) return null;
    if (!draft.key && draft.format === "responses") return null;
    if (!draft.key && !draft.headers.length && !isLoopback(new URL(draft.baseUrl))) return null;
    const selected = new Set<string>(raw.models);
    const models = [...selected];
    const names: [string, string][] = [];
    if (raw.modelNicknames !== undefined) {
      if (!object(raw.modelNicknames)) return null;
      for (const [model, nickname] of Object.entries(raw.modelNicknames)) {
        if (!selected.has(model)) continue;
        if (!textField(nickname, 80)) return null;
        if (nickname.trim()) names.push([model, nickname.trim()]);
      }
    }
    const testedModel = typeof raw.testedModel === "string" && models.includes(raw.testedModel) ? raw.testedModel : undefined;
    return { ...draft, id: draft.id, models, testedModel, ...(names.length ? { modelNicknames: Object.fromEntries(names) } : {}) };
  } catch { return null; }
}
