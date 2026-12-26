/**
 * The model list of a custom provider's server, for Settings › "Load models".
 *
 * The computer that runs the chats asks, not the window, so an address only
 * that computer reaches (localhost, a private gateway) works. It asks the
 * typed address and no other: `<endpoint>/models`, with redirects refused, as
 * the harness itself calls `<endpoint>/chat/completions`. So a list that loads
 * also says the endpoint is written the way chats need it.
 *
 * A key goes only to that address. An answer names the host and a status at
 * most, never the key, the server's own text (a gateway can echo a key back)
 * or the raw network error (it can quote a header).
 */
import type { AiProviderModelListArgs, AiProviderModelListResult } from "../../../shared/types/config";
import { BRAND } from "../../../shared/brand";
import { compareTextNatural } from "../../../shared/formatting";

const TIMEOUT_MS = 15_000;
/** OpenRouter's list of several hundred models is under 2 MB. */
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_MODELS = 5_000;
const MAX_MODEL_ID_CHARS = 200;

export type ProviderModelListDeps = {
  /** The key saved for a provider id, or null. */
  getSavedKey: (provider: string) => string | null;
  /** The addresses that key belongs to. */
  savedEndpoints: (provider: string) => readonly (string | null | undefined)[];
  fetch?: typeof fetch;
  timeoutMs?: number;
};

const refuse = (message: string): AiProviderModelListResult => ({ ok: false, message });

function parseEndpoint(value: unknown): URL | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value.trim());
    return (url.protocol === "http:" || url.protocol === "https:") && url.host ? url : null;
  } catch {
    return null;
  }
}

function modelsUrl(endpoint: URL, protocol?: AiProviderModelListArgs["protocol"]): URL {
  const url = new URL(endpoint);
  url.hash = "";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/models`;
  // Anthropic's list comes in pages of 20 unless asked for more.
  if (protocol === "anthropic") url.searchParams.set("limit", "1000");
  return url;
}

async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

/** `{ data: [{ id }] }` (OpenAI, OpenRouter, LiteLLM, Anthropic), `{ models: [...] }` or a plain array. Null = not a list. */
function modelIds(body: unknown): string[] | null {
  const record = body && typeof body === "object" ? body as { data?: unknown; models?: unknown } : {};
  const rows = [body, record.data, record.models].find(Array.isArray) as unknown[] | undefined;
  if (!rows) return null;
  const ids = new Set<string>();
  for (const row of rows) {
    const id = typeof row === "string" ? row : (row as { id?: unknown } | null)?.id;
    const trimmed = typeof id === "string" ? id.trim() : "";
    // The form keeps names as comma-separated text.
    if (!trimmed || trimmed.length > MAX_MODEL_ID_CHARS || /[\p{Cc},]/u.test(trimmed)) continue;
    ids.add(trimmed);
    if (ids.size >= MAX_MODELS) break;
  }
  return [...ids].sort(compareTextNatural);
}

export async function loadProviderModelList(
  args: AiProviderModelListArgs,
  deps: ProviderModelListDeps,
): Promise<AiProviderModelListResult> {
  const endpoint = parseEndpoint(args?.baseUrl);
  if (!endpoint) return refuse("The endpoint needs to be a full URL, like https://api.example.com/v1.");
  if (endpoint.username || endpoint.password) {
    return refuse("Take the name and password out of the endpoint, and put the key in the Key field.");
  }
  const { host } = endpoint;

  let key = typeof args.apiKey === "string" ? args.apiKey.trim() : "";
  const provider = typeof args.provider === "string" ? args.provider.trim() : "";
  if (!key && provider) {
    const saved = deps.getSavedKey(provider)?.trim() ?? "";
    if (saved) {
      // The whole address, not only the host: a gateway can serve one tenant per path.
      const known = deps.savedEndpoints(provider).some((entry) => {
        const saved = parseEndpoint(entry);
        return saved && modelsUrl(saved).href === modelsUrl(endpoint).href;
      });
      if (!known) return refuse(`The saved key was added for another address. Type the key to load models from ${host}.`);
      key = saved;
    }
  }
  if (key && !/^[\x21-\x7e]+$/.test(key)) return refuse("The key has a space or a character no key has. Paste it again.");

  const signal = AbortSignal.timeout(deps.timeoutMs ?? TIMEOUT_MS);
  let response: Response;
  let body: unknown = null;
  try {
    response = await (deps.fetch ?? fetch)(modelsUrl(endpoint, args.protocol), {
      redirect: "manual",
      signal,
      headers: {
        accept: "application/json",
        ...(args.protocol === "anthropic"
          ? { "anthropic-version": "2023-06-01", ...(key ? { "x-api-key": key } : {}) }
          : key ? { authorization: `Bearer ${key}` } : {}),
      },
    });
    if (response.ok) body = await readJson(response);
    else await response.body?.cancel().catch(() => {});
  } catch {
    return refuse(signal.aborted
      ? `${host} did not answer in time. Check the endpoint and try again.`
      : `${BRAND.NAME} could not reach ${host}. Check the endpoint and try again.`);
  }

  const { status } = response;
  if (status === 401 || status === 403) {
    return refuse(key
      ? `${host} refused the key. Check the key and try again.`
      : `${host} needs a key. Type the key and try again.`);
  }
  if (status >= 300 && status < 400) {
    return refuse(`${host} sends this address on to another one. Type the final address as the endpoint.`);
  }
  if (status === 429 || status >= 500) {
    return refuse(`${host} could not answer now (error ${status}). Try again in a moment.`);
  }
  const models = response.ok ? modelIds(body) : null;
  if (!models) {
    return refuse(/\/v\d+\w*\/*$/.test(endpoint.pathname)
      ? `${host} has no model list at this address. Check the endpoint, or type the model names.`
      : `${host} has no model list at this address. Most endpoints end in /v1. You can also type the model names.`);
  }
  if (models.length === 0) return refuse(`${host} lists no models. Type the model names.`);
  return { ok: true, models };
}
