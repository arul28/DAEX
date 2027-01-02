/**
 * Multi-format HTTP model listing and tiny chat-test probe for API connections.
 *
 * Shared by the account-directory Worker (public HTTPS endpoints) and the
 * desktop runtime (localhost / private-network endpoints). Callers own URL and
 * network policy (HTTPS vs loopback, SSRF/IP checks) and credential vault
 * lookup; this module owns protocol framing, base URL normalization, header
 * hygiene, pagination, response size bounds, reply validation, and secret-free
 * error reporting.
 *
 * Web-standard APIs only (no Node-only imports or Buffer) so the exact same
 * module runs in Cloudflare Workers and Electron/Node.
 */

import {
  API_FORMATS,
  connectionBasePath,
  responsesKeyRequired,
  validApiHeader,
  validConnectionModel,
  type ApiFormat,
  type ConnectionDraft,
} from "./apiConnections";
import { isOpenRouterApi, type ModelsByHarness } from "./connectionCompatibility";
import { compareTextNatural } from "./formatting";

export type ApiConnectionProbeResult =
  | { ok: true; models?: string[]; modelsByHarness?: ModelsByHarness }
  | { ok: false; message: string };

export const PROBE_TIMEOUT_MS = 20_000;
export const MAX_MODEL_LIST_BYTES = 4 * 1024 * 1024;
export const MAX_TOTAL_LIST_BYTES = 8 * 1024 * 1024;
export const MAX_CHAT_TEST_BYTES = 512 * 1024;
export const MAX_LIST_PAGES = 10;
export const MAX_MODELS = 5_000;

const MAX_ERROR_BODY_BYTES = 16 * 1024;
const ANTHROPIC_VERSION = "2023-06-01";
const TEST_PROMPT = "Reply with ok.";

const AUTH_HEADER_NAMES: ReadonlySet<string> = new Set([
  "authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
]);

const utf8Decoder = new TextDecoder("utf-8");
const utf8Encoder = new TextEncoder();

type NormalizedBase = {
  host: string;
  basePath: string;
  baseUrl: string;
};

type ProbeSignalState = {
  signal: AbortSignal;
  isCallerAborted: () => boolean;
  isTimedOut: () => boolean;
  dispose: () => void;
};

type ReadTextOutcome =
  | { ok: true; text: string; byteLength: number }
  | { ok: false; reason: "too_large" | "aborted" | "timeout" | "read_error" };

type FetchJsonOutcome =
  | { ok: true; body: unknown; byteLength: number }
  | { ok: false; message: string; status?: number; errorText?: string };

const fail = (message: string): ApiConnectionProbeResult => ({ ok: false, message });

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isAzureFormat(format: ApiFormat): boolean {
  return format === "azure-chat" || format === "azure-responses";
}

function modelTerm(format: ApiFormat): string {
  return isAzureFormat(format) ? "deployment name" : "model ID";
}

function normalizeBaseUrl(
  rawBaseUrl: unknown,
  format: ApiFormat,
): { ok: true; base: NormalizedBase } | { ok: false; message: string } {
  if (typeof rawBaseUrl !== "string" || !rawBaseUrl.trim()) {
    return { ok: false, message: "Enter a full base URL, such as https://api.example.com/v1." };
  }
  let url: URL;
  try {
    url = new URL(rawBaseUrl.trim());
  } catch {
    return { ok: false, message: "Enter a valid HTTP or HTTPS base URL." };
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || !url.host) {
    return { ok: false, message: "Enter a valid HTTP or HTTPS base URL." };
  }
  if (url.username || url.password) {
    return { ok: false, message: "Remove credentials from the base URL and put your key in the API key field." };
  }
  if (url.search || url.hash) {
    return { ok: false, message: "Remove query parameters and fragments from the base URL." };
  }

  const rawPath = url.pathname.replace(/\/+$/, "");
  if (
    /\/(?:chat\/completions|responses|messages|models)$/i.test(rawPath)
    || /\/models\/[^/]+:(?:stream)?generateContent$/i.test(rawPath)
  ) {
    return {
      ok: false,
      message: "Enter the base URL without an endpoint path like /chat/completions, /responses, /messages, or /models.",
    };
  }

  const basePath = connectionBasePath(rawPath, format);
  return {
    ok: true,
    base: {
      host: url.host,
      basePath,
      baseUrl: `${url.origin}${basePath}`,
    },
  };
}

function buildRequestHeaders(
  draft: ConnectionDraft,
  isPost: boolean,
  openRouterList: boolean,
): { ok: true; headers: Record<string, string>; hasAuth: boolean; key: string } | { ok: false; message: string } {
  const key = typeof draft.key === "string" ? draft.key.trim() : "";
  if (key && !/^[\x21-\x7e]+$/.test(key)) {
    return { ok: false, message: "The API key contains spaces or invalid characters. Paste it again." };
  }

  if (draft.format === "responses" && !key) return { ok: false, message: responsesKeyRequired };
  const headerMap = new Map<string, string>();
  headerMap.set("accept", "application/json");

  // OpenRouter's authenticated catalog uses Bearer even for Messages clients.
  switch (openRouterList ? "chat" : draft.format) {
    case "anthropic":
      headerMap.set("anthropic-version", ANTHROPIC_VERSION);
      if (key) headerMap.set("x-api-key", key);
      break;
    case "gemini":
      if (key) headerMap.set("x-goog-api-key", key);
      break;
    case "azure-chat":
    case "azure-responses":
      if (key) headerMap.set("api-key", key);
      break;
    case "chat":
    case "responses":
    case "ollama":
    case "lmstudio":
      if (key) headerMap.set("authorization", `Bearer ${key}`);
      break;
  }

  const seenCustom = new Set<string>();
  const customHeaders = Array.isArray(draft.headers) ? draft.headers : [];
  for (const header of customHeaders) {
    const name = typeof header?.name === "string" ? header.name.trim() : "";
    const lower = name.toLowerCase();
    if (!name || !/^[a-z0-9_-]+$/i.test(name)) {
      return { ok: false, message: "Give each custom header a valid name." };
    }
    if (seenCustom.has(lower)) {
      return { ok: false, message: "Give each custom header a unique name." };
    }
    if (!validApiHeader(name)) {
      return { ok: false, message: "One of the custom headers is managed by the connection and cannot be overridden." };
    }
    const rawValue = typeof header?.value === "string" ? header.value : "";
    const trimmedValue = rawValue.trim();
    if (!trimmedValue) {
      return { ok: false, message: "Enter a value for each custom header." };
    }
    if (!/^[\t\x20-\x7e]+$/.test(rawValue)) {
      return { ok: false, message: "Enter each custom header value on a single line using standard ASCII characters." };
    }
    seenCustom.add(lower);
    headerMap.set(lower, trimmedValue);
  }

  if (isPost) headerMap.set("content-type", "application/json");

  let hasAuth = Boolean(key);
  if (!hasAuth) {
    for (const lower of seenCustom) {
      if (AUTH_HEADER_NAMES.has(lower) || lower.includes("auth") || lower.includes("key") || lower.includes("token")) {
        hasAuth = true;
        break;
      }
    }
    if (!hasAuth && seenCustom.size > 0) hasAuth = true;
  }

  const headers: Record<string, string> = {};
  for (const [k, v] of headerMap) headers[k] = v;
  return { ok: true, headers, hasAuth, key };
}

function isTimeoutReason(reason: unknown): boolean {
  return Boolean(reason && typeof reason === "object" && (reason as { name?: unknown }).name === "TimeoutError");
}

function createProbeSignal(callerSignal: AbortSignal): ProbeSignalState {
  const controller = new AbortController();
  let timedOut = callerSignal.aborted && isTimeoutReason(callerSignal.reason);

  const onCallerAbort = () => {
    if (isTimeoutReason(callerSignal.reason)) timedOut = true;
    controller.abort();
  };
  if (callerSignal.aborted) {
    controller.abort();
  } else {
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }

  const timer = callerSignal.aborted
    ? null
    : setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, PROBE_TIMEOUT_MS);

  return {
    signal: controller.signal,
    isCallerAborted: () => callerSignal.aborted && !timedOut,
    isTimedOut: () => timedOut,
    dispose: () => {
      if (timer !== null) clearTimeout(timer);
      callerSignal.removeEventListener("abort", onCallerAbort);
    },
  };
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore stream cancellation errors.
  }
}

function parseContentLength(response: Response): number | null {
  const raw = response.headers?.get("content-length");
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  probeSignal: ProbeSignalState,
): Promise<ReadTextOutcome> {
  const declared = parseContentLength(response);
  if (declared !== null && declared > maxBytes) {
    await cancelBody(response);
    return { ok: false, reason: "too_large" };
  }

  const body = response.body;
  if (!body || typeof body.getReader !== "function") {
    if (probeSignal.signal.aborted) {
      return { ok: false, reason: probeSignal.isCallerAborted() ? "aborted" : "timeout" };
    }
    try {
      const text = await response.text();
      if (probeSignal.signal.aborted) {
        return { ok: false, reason: probeSignal.isCallerAborted() ? "aborted" : "timeout" };
      }
      // Fast UTF-8 byte-length check before encoding.
      if (text.length > maxBytes) return { ok: false, reason: "too_large" };
      const byteLength = utf8Encoder.encode(text).byteLength;
      if (byteLength > maxBytes) return { ok: false, reason: "too_large" };
      return { ok: true, text, byteLength };
    } catch {
      if (probeSignal.isCallerAborted()) return { ok: false, reason: "aborted" };
      if (probeSignal.isTimedOut()) return { ok: false, reason: "timeout" };
      return { ok: false, reason: "read_error" };
    }
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<{ aborted: true }>((resolve) => {
    onAbort = () => {
      void reader.cancel().catch(() => {});
      resolve({ aborted: true });
    };
    if (probeSignal.signal.aborted) {
      onAbort();
    } else {
      probeSignal.signal.addEventListener("abort", onAbort, { once: true });
    }
  });

  try {
    for (;;) {
      if (probeSignal.signal.aborted) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: probeSignal.isCallerAborted() ? "aborted" : "timeout" };
      }
      const readPromise = reader.read();
      readPromise.catch(() => {});
      const next = await Promise.race([
        readPromise.then((chunk) => ({ aborted: false as const, chunk })),
        abortPromise,
      ]);
      if (next.aborted) {
        return { ok: false, reason: probeSignal.isCallerAborted() ? "aborted" : "timeout" };
      }
      const { done, value } = next.chunk;
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    if (probeSignal.isCallerAborted()) return { ok: false, reason: "aborted" };
    if (probeSignal.isTimedOut()) return { ok: false, reason: "timeout" };
    return { ok: false, reason: "read_error" };
  } finally {
    if (onAbort) probeSignal.signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Lock may already be released after cancel.
    }
  }

  if (chunks.length === 0) return { ok: true, text: "", byteLength: 0 };
  if (chunks.length === 1) {
    return { ok: true, text: utf8Decoder.decode(chunks[0]), byteLength: totalBytes };
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: utf8Decoder.decode(merged), byteLength: totalBytes };
}

function isModelNotFoundErrorText(errorText: string): boolean {
  if (!errorText) return false;
  return (
    /\b(?:model|deployment)\b[^.\n"]{0,80}\b(?:not found|does not exist|not available|unavailable|unknown|invalid)\b/i.test(errorText)
    || /\b(?:invalid|unknown|unsupported)\b[^.\n"]{0,40}\b(?:model|deployment)\b/i.test(errorText)
    || /\b(?:model_not_found|DeploymentNotFound)\b/i.test(errorText)
  );
}

function formatHttpError(args: {
  status: number;
  host: string;
  format: ApiFormat;
  hasAuth: boolean;
  isTest: boolean;
  errorText?: string;
}): string {
  const { status, host, format, hasAuth, isTest, errorText } = args;
  const term = modelTerm(format);

  if (status === 401 || status === 403) {
    return hasAuth
      ? `${host} rejected the credentials (HTTP ${status}). Check your API key and custom headers.`
      : `${host} requires authentication (HTTP ${status}). Add an API key or authentication header.`;
  }
  if (status === 404) {
    if (!isTest) {
      return isAzureFormat(format)
        ? `${host} does not expose a model list at this URL (HTTP 404). Enter your deployment name manually.`
        : `${host} returned HTTP 404 for the model list. Check the base URL and API format, or enter a model ID manually.`;
    }
    if (errorText && isModelNotFoundErrorText(errorText)) {
      return `${host} could not find this ${term} (HTTP 404). Check the ${term} and try again.`;
    }
    return `${host} returned HTTP 404 for the test endpoint. Check the base URL, API format, and ${term}.`;
  }
  if (status === 400 || status === 422) {
    if (!isTest) {
      return `${host} rejected the model list request (HTTP ${status}). Check the base URL and API format.`;
    }
    if (errorText && isModelNotFoundErrorText(errorText)) {
      return `${host} rejected this ${term} (HTTP ${status}). Check that it exists and supports chat.`;
    }
    return `${host} rejected the test request (HTTP ${status}). Check the API format and ${term}.`;
  }
  if (status === 405) {
    return `${host} rejected the request method (HTTP 405). Check the API format and base URL.`;
  }
  if (status === 429) {
    return `${host} rate-limited the request (HTTP 429). Wait a moment and try again.`;
  }
  if (status >= 500 && status < 600) {
    return `${host} returned a server error (HTTP ${status}). Try again in a moment.`;
  }
  return `${host} returned HTTP ${status}. Check the base URL, API format, and credentials.`;
}

async function fetchJson(args: {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  maxBytes: number;
  host: string;
  format: ApiFormat;
  hasAuth: boolean;
  isTest: boolean;
  fetchImpl: typeof fetch;
  probeSignal: ProbeSignalState;
}): Promise<FetchJsonOutcome> {
  const { url, method, headers, body, maxBytes, host, format, hasAuth, isTest, fetchImpl, probeSignal } = args;

  if (probeSignal.signal.aborted) {
    return {
      ok: false,
      message: probeSignal.isCallerAborted()
        ? "Request cancelled."
        : `${host} did not answer in time. Check that the server is reachable and try again.`,
    };
  }

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect: "manual",
      signal: probeSignal.signal,
    });
  } catch (error) {
    if (probeSignal.isCallerAborted()) {
      return { ok: false, message: "Request cancelled." };
    }
    if (probeSignal.isTimedOut() || (error instanceof Error && error.name === "TimeoutError")) {
      return { ok: false, message: `${host} did not answer in time. Check that the server is reachable and try again.` };
    }
    return { ok: false, message: `Could not reach ${host}. Check the base URL and network connection.` };
  }

  const { status } = response;
  if (response.type === "opaqueredirect" || (status >= 300 && status < 400)) {
    await cancelBody(response);
    return {
      ok: false,
      status,
      message: `${host} redirected this request${status ? ` (HTTP ${status})` : ""}. Enter the final base URL directly; redirects are not followed.`,
    };
  }

  if (!response.ok) {
    let errorText: string | undefined;
    if (isTest && (status === 400 || status === 404 || status === 422)) {
      const errRead = await readBoundedText(response, MAX_ERROR_BODY_BYTES, probeSignal);
      if (errRead.ok) errorText = errRead.text;
    } else {
      await cancelBody(response);
    }
    return {
      ok: false,
      status,
      errorText,
      message: formatHttpError({ status, host, format, hasAuth, isTest, errorText }),
    };
  }

  const read = await readBoundedText(response, maxBytes, probeSignal);
  if (!read.ok) {
    if (read.reason === "too_large") {
      return {
        ok: false,
        message: `${host} returned a response larger than allowed. Check that the base URL points to the API endpoint.`,
      };
    }
    if (read.reason === "aborted") return { ok: false, message: "Request cancelled." };
    if (read.reason === "timeout") {
      return { ok: false, message: `${host} did not answer in time. Check that the server is reachable and try again.` };
    }
    return { ok: false, message: `Connection to ${host} was interrupted while reading the response.` };
  }

  if (!read.text.trim()) {
    return {
      ok: false,
      message: `${host} returned an empty response. Check the base URL and API format.`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    return {
      ok: false,
      message: `${host} did not return valid JSON. Check that the base URL points to the API endpoint, not a web page.`,
    };
  }

  return { ok: true, body: parsed, byteLength: read.byteLength };
}

function hasErrorEnvelope(body: unknown): boolean {
  if (!isRecord(body)) return false;
  if (body.error != null && body.error !== false) return true;
  if (body.type === "error") return true;
  return false;
}

function cleanModelId(raw: unknown, credentials: readonly string[]): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!validConnectionModel(trimmed) || trimmed.includes(",")) return null;
  if (credentials.some(secret => secret.length < 6 ? trimmed === secret : trimmed.includes(secret))) return null;
  return trimmed;
}

function extractModelPage(
  format: ApiFormat,
  body: unknown,
  ids: Set<string>,
  credentials: readonly string[],
  limit = MAX_MODELS,
): { recognized: boolean; nextCursor: string | null } {
  if (format === "gemini") {
    if (!isRecord(body) || !Array.isArray(body.models)) {
      return { recognized: false, nextCursor: null };
    }
    for (const row of body.models) {
      if (ids.size >= limit) break;
      if (typeof row === "string") {
        const id = cleanModelId(row.replace(/^models\//, ""), credentials);
        if (id) ids.add(id);
        continue;
      }
      if (!isRecord(row)) continue;
      if (Array.isArray(row.supportedGenerationMethods) && !row.supportedGenerationMethods.includes("generateContent")) {
        continue;
      }
      const rawId = typeof row.name === "string" ? row.name : row.id;
      const id = cleanModelId(typeof rawId === "string" ? rawId.replace(/^models\//, "") : rawId, credentials);
      if (id) ids.add(id);
    }
    const token = typeof body.nextPageToken === "string" ? body.nextPageToken.trim() : "";
    return { recognized: true, nextCursor: token || null };
  }

  const rows = Array.isArray(body)
    ? body
    : isRecord(body) && Array.isArray(body.data)
      ? body.data
      : isRecord(body) && Array.isArray(body.models)
        ? body.models
        : null;

  if (!rows) return { recognized: false, nextCursor: null };

  for (const row of rows) {
    if (ids.size >= limit) break;
    const rawId = typeof row === "string"
      ? row
      : isRecord(row)
        ? (typeof row.id === "string" ? row.id : row.name)
        : null;
    const id = cleanModelId(rawId, credentials);
    if (id) ids.add(id);
  }

  let nextCursor: string | null = null;
  if (isRecord(body) && body.has_more === true && typeof body.last_id === "string" && body.last_id.trim()) {
    nextCursor = body.last_id.trim();
  }
  return { recognized: true, nextCursor };
}

function buildModelListUrl(baseUrl: string, format: ApiFormat, cursor: string | null): string {
  switch (format) {
    case "anthropic":
      return `${baseUrl}/models?limit=1000${cursor ? `&after_id=${encodeURIComponent(cursor)}` : ""}`;
    case "gemini":
      return `${baseUrl}/models?pageSize=1000${cursor ? `&pageToken=${encodeURIComponent(cursor)}` : ""}`;
    case "chat":
    case "responses":
    case "azure-chat":
    case "azure-responses":
    case "ollama":
    case "lmstudio":
      return cursor ? `${baseUrl}/models?after=${encodeURIComponent(cursor)}` : `${baseUrl}/models`;
  }
}

type OpenRouterCatalog = { url: string; harness?: keyof ModelsByHarness };

/** /models/user applies the key's provider, privacy and workspace restrictions.
 * Only Claude Code and Codex have client filters among our harnesses. Without
 * offset or limit OpenRouter returns the complete list in one response. */
function openRouterCatalogs(baseUrl: string, harnesses: ConnectionDraft["harnesses"] = ["opencode"]): OpenRouterCatalog[] {
  const url = `${baseUrl}/models/user`;
  const catalogs: OpenRouterCatalog[] = [];
  if (harnesses.includes("claude")) catalogs.push({ url: `${url}?client=claude_code`, harness: "claude" });
  if (harnesses.includes("codex")) catalogs.push({ url: `${url}?client=codex`, harness: "codex" });
  if (harnesses.includes("opencode") || harnesses.includes("copilot")) catalogs.push({ url });
  return catalogs;
}

async function listModels(args: {
  base: NormalizedBase;
  format: ApiFormat;
  catalogs?: OpenRouterCatalog[];
  headers: Record<string, string>;
  hasAuth: boolean;
  credentials: string[];
  fetchImpl: typeof fetch;
  probeSignal: ProbeSignalState;
}): Promise<ApiConnectionProbeResult> {
  const { base, format, catalogs, headers, hasAuth, credentials, fetchImpl, probeSignal } = args;
  if (catalogs && !headers.authorization) return fail("Enter an OpenRouter API key to list models.");
  if (catalogs?.length === 0) return fail("Choose an agent that can use OpenRouter before listing models.");
  const modelsByHarness: ModelsByHarness = {};
  const ids = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  let totalBytes = 0;

  const pageCount = catalogs?.length ?? MAX_LIST_PAGES;
  for (let page = 0; page < pageCount; page += 1) {
    const remainingBytes = MAX_TOTAL_LIST_BYTES - totalBytes;
    if (remainingBytes <= 0) return fail(`${base.host} returned more model data than allowed. Enter a model ID manually.`);

    const catalog = catalogs?.[page];
    const result = await fetchJson({
      url: catalog?.url ?? buildModelListUrl(base.baseUrl, format, cursor),
      method: "GET",
      headers,
      maxBytes: Math.min(MAX_MODEL_LIST_BYTES, remainingBytes),
      host: base.host,
      format,
      hasAuth,
      isTest: false,
      fetchImpl,
      probeSignal,
    });
    if (!result.ok) return fail(result.message);
    totalBytes += result.byteLength;

    if (hasErrorEnvelope(result.body)) {
      return fail(`${base.host} returned an error payload while listing models. Check the base URL, API format, and credentials.`);
    }

    const pageIds = catalog ? new Set<string>() : ids;
    const extracted = extractModelPage(format, result.body, pageIds, credentials, catalog ? MAX_MODELS + 1 : MAX_MODELS);
    if (!extracted.recognized) {
      if (page === 0 || catalog) {
        return fail(`${base.host} did not return a recognized model list. Check the base URL and API format, or enter a ${modelTerm(format)} manually.`);
      }
      break;
    }

    // Client policies can be disjoint. Keep each filtered list (including [])
    // separate from the union used to choose models for the connection.
    if (catalog) {
      for (const id of pageIds) ids.add(id);
      if (ids.size > MAX_MODELS || (isRecord(result.body) && result.body.has_more === true)) {
        return fail("OpenRouter’s model list is incomplete. Enter a model ID manually.");
      }
      if (catalog.harness) modelsByHarness[catalog.harness] = [...pageIds].sort(compareTextNatural);
      continue;
    }

    if (!extracted.nextCursor || seenCursors.has(extracted.nextCursor) || ids.size >= MAX_MODELS) {
      break;
    }
    seenCursors.add(extracted.nextCursor);
    cursor = extracted.nextCursor;
  }

  const models = [...ids].sort(compareTextNatural);
  if (Object.keys(modelsByHarness).length) return { ok: true, models, modelsByHarness };
  if (ids.size === 0) {
    return fail(`${base.host} returned an empty model list. Enter a ${modelTerm(format)} manually.`);
  }

  return { ok: true, models };
}

function hasNonEmptyText(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function hasNonEmptyContentParts(parts: unknown): boolean {
  if (!Array.isArray(parts)) return false;
  for (const part of parts) {
    if (typeof part === "string" && part.trim().length > 0) return true;
    if (!isRecord(part)) continue;
    if (hasNonEmptyText(part.text) || hasNonEmptyText(part.content) || hasNonEmptyText(part.refusal)) {
      return true;
    }
  }
  return false;
}

function hasValidChatCompletionsReply(body: unknown): boolean {
  if (!isRecord(body) || hasErrorEnvelope(body) || !Array.isArray(body.choices) || body.choices.length === 0) {
    return false;
  }
  for (const choice of body.choices) {
    if (!isRecord(choice)) continue;
    if (hasNonEmptyText(choice.text)) return true;
    const message = choice.message;
    if (!isRecord(message)) continue;
    if (hasNonEmptyText(message.content) || hasNonEmptyContentParts(message.content)) return true;
    if (hasNonEmptyText(message.reasoning_content) || hasNonEmptyText(message.reasoning)) return true;
    if (message.role === "assistant" && choice.finish_reason === "length"
      && isRecord(body.usage) && Number(body.usage.completion_tokens) > 0) return true;
    if (hasNonEmptyText(message.refusal)) return true;
  }
  return false;
}

function hasValidResponsesReply(body: unknown): boolean {
  if (!isRecord(body) || hasErrorEnvelope(body)) return false;
  if (body.status === "failed" || body.status === "cancelled") return false;
  if (hasNonEmptyText(body.output_text)) return true;
  if (!Array.isArray(body.output) || body.output.length === 0) return false;

  const truncatedReasoningAllowed =
    body.object === "response"
    && body.status === "incomplete"
    && isRecord(body.incomplete_details)
    && body.incomplete_details.reason === "max_output_tokens";

  for (const item of body.output) {
    if (!isRecord(item)) continue;
    if (hasNonEmptyContentParts(item.content)) return true;
    if (item.type === "reasoning") {
      if (hasNonEmptyContentParts(item.summary) || hasNonEmptyText(item.text) || truncatedReasoningAllowed) {
        return true;
      }
    }
  }
  return false;
}

function hasValidAnthropicReply(body: unknown): boolean {
  if (!isRecord(body) || hasErrorEnvelope(body) || !Array.isArray(body.content) || body.content.length === 0) {
    return false;
  }
  for (const block of body.content) {
    if (!isRecord(block)) continue;
    if (hasNonEmptyText(block.text)) return true;
    if (block.type === "thinking" && hasNonEmptyText(block.thinking)) return true;
  }
  return false;
}

function hasValidGeminiReply(body: unknown): boolean {
  if (!isRecord(body) || hasErrorEnvelope(body) || !Array.isArray(body.candidates) || body.candidates.length === 0) {
    return false;
  }
  for (const candidate of body.candidates) {
    if (!isRecord(candidate)) continue;
    const content = candidate.content;
    if (candidate.finishReason === "MAX_TOKENS" && isRecord(body.usageMetadata)
      && (Number(body.usageMetadata.thoughtsTokenCount) > 0 || Number(body.usageMetadata.candidatesTokenCount) > 0)) return true;
    if (!isRecord(content) || !Array.isArray(content.parts)) continue;
    for (const part of content.parts) {
      if (isRecord(part) && hasNonEmptyText(part.text)) return true;
    }
  }
  return false;
}

function hasValidTestReply(format: ApiFormat, body: unknown): boolean {
  switch (format) {
    case "chat":
    case "azure-chat":
    case "ollama":
    case "lmstudio":
      return hasValidChatCompletionsReply(body);
    case "responses":
    case "azure-responses":
      return hasValidResponsesReply(body);
    case "anthropic":
      return hasValidAnthropicReply(body);
    case "gemini":
      return hasValidGeminiReply(body);
  }
}

function shouldRetryWithMaxCompletionTokens(
  format: ApiFormat,
  status: number | undefined,
  errorText: string | undefined,
): boolean {
  if (format !== "chat" && format !== "azure-chat") return false;
  if (status !== 400 || !errorText) return false;
  return /\bmax_completion_tokens\b/i.test(errorText) && /\bmax_tokens\b/i.test(errorText);
}

function buildTestRequest(
  baseUrl: string,
  format: ApiFormat,
  model: string,
  useMaxCompletionTokens = false,
): { ok: true; url: string; body: string } | { ok: false; message: string } {
  switch (format) {
    case "chat":
    case "azure-chat":
    case "ollama":
    case "lmstudio":
      return {
        ok: true,
        url: `${baseUrl}/chat/completions`,
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: TEST_PROMPT }],
          ...(useMaxCompletionTokens ? { max_completion_tokens: 64 } : { max_tokens: 16 }),
          stream: false,
        }),
      };
    case "responses":
    case "azure-responses":
      return {
        ok: true,
        url: `${baseUrl}/responses`,
        body: JSON.stringify({
          model,
          input: TEST_PROMPT,
          max_output_tokens: 16,
          stream: false,
        }),
      };
    case "anthropic":
      return {
        ok: true,
        url: `${baseUrl}/messages`,
        body: JSON.stringify({
          model,
          max_tokens: 16,
          messages: [{ role: "user", content: TEST_PROMPT }],
          stream: false,
        }),
      };
    case "gemini": {
      const cleanId = model.replace(/^models\//, "");
      if (!cleanId || cleanId === "." || cleanId === "..") {
        return { ok: false, message: "Enter a valid Gemini model ID to test." };
      }
      return {
        ok: true,
        url: `${baseUrl}/models/${encodeURIComponent(cleanId)}:generateContent`,
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: TEST_PROMPT }] }],
          generationConfig: { maxOutputTokens: 64 },
        }),
      };
    }
  }
}

async function testModel(args: {
  base: NormalizedBase;
  format: ApiFormat;
  model: string;
  headers: Record<string, string>;
  hasAuth: boolean;
  fetchImpl: typeof fetch;
  probeSignal: ProbeSignalState;
}): Promise<ApiConnectionProbeResult> {
  const { base, format, model, headers, hasAuth, fetchImpl, probeSignal } = args;
  const trimmedModel = model.trim();
  if (!validConnectionModel(trimmedModel)) {
    return fail(`Enter a valid ${modelTerm(format)} to test.`);
  }

  const built = buildTestRequest(base.baseUrl, format, trimmedModel, false);
  if (!built.ok) return fail(built.message);

  let result = await fetchJson({
    url: built.url,
    method: "POST",
    headers,
    body: built.body,
    maxBytes: MAX_CHAT_TEST_BYTES,
    host: base.host,
    format,
    hasAuth,
    isTest: true,
    fetchImpl,
    probeSignal,
  });

  if (!result.ok && shouldRetryWithMaxCompletionTokens(format, result.status, result.errorText)) {
    const retryBuilt = buildTestRequest(base.baseUrl, format, trimmedModel, true);
    if (retryBuilt.ok) {
      result = await fetchJson({
        url: retryBuilt.url,
        method: "POST",
        headers,
        body: retryBuilt.body,
        maxBytes: MAX_CHAT_TEST_BYTES,
        host: base.host,
        format,
        hasAuth,
        isTest: true,
        fetchImpl,
        probeSignal,
      });
    }
  }

  if (!result.ok) return fail(result.message);

  if (hasErrorEnvelope(result.body)) {
    return fail(`${base.host} returned an error payload in the response. Check the API format, ${modelTerm(format)}, and credentials.`);
  }

  if (!hasValidTestReply(format, result.body)) {
    return fail(`${base.host} answered HTTP 200, but did not return a valid model reply for this API format. Check the API format and ${modelTerm(format)}.`);
  }

  return { ok: true };
}

/**
 * Probe an API connection to list models (`model === null`) or send a tiny
 * chat test (`model !== null`) and verify a real model reply.
 */
export async function probeApiConnection(
  draft: ConnectionDraft,
  model: string | null,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<ApiConnectionProbeResult> {
  if (!draft || typeof draft.format !== "string" || !Object.hasOwn(API_FORMATS, draft.format)) {
    return fail("Unsupported API format.");
  }

  const normalized = normalizeBaseUrl(draft.baseUrl, draft.format);
  if (!normalized.ok) return fail(normalized.message);

  const openRouterList = model === null && isOpenRouterApi(normalized.base.baseUrl, draft.format);
  const builtHeaders = buildRequestHeaders(draft, model !== null, openRouterList);
  if (!builtHeaders.ok) return fail(builtHeaders.message);

  if (signal.aborted) {
    return fail(
      isTimeoutReason(signal.reason)
        ? `${normalized.base.host} did not answer in time. Check that the server is reachable and try again.`
        : "Request cancelled.",
    );
  }

  const probeSignal = createProbeSignal(signal);
  try {
    if (model === null) {
      return await listModels({
        base: normalized.base,
        format: draft.format,
        catalogs: openRouterList ? openRouterCatalogs(normalized.base.baseUrl, draft.harnesses) : undefined,
        headers: builtHeaders.headers,
        hasAuth: builtHeaders.hasAuth,
        credentials: [builtHeaders.key, ...(draft.headers ?? []).map(h => h.value.trim())].filter(Boolean),
        fetchImpl,
        probeSignal,
      });
    }
    return await testModel({
      base: normalized.base,
      format: draft.format,
      model,
      headers: builtHeaders.headers,
      hasAuth: builtHeaders.hasAuth,
      fetchImpl,
      probeSignal,
    });
  } finally {
    probeSignal.dispose();
  }
}
