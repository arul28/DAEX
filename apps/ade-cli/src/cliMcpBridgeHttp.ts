/**
 * HTTP/SSE transport primitives for `daex mcp stdio-bridge`.
 *
 * Keeps URL/header validation, incremental CRLF-safe SSE parsing, bounded
 * streaming body reads, and same-origin/upgrade-only redirect checks isolated
 * from the JSON-RPC stdio session loop.
 */

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const MAX_SAME_ORIGIN_REDIRECTS = 3;
const HEADER_CONTROL_CHARS = /[\r\n\u0000]/;

export const MAX_RESPONSE_BODY_BYTES = 16 * 1024 * 1024;

export type ParsedSseEvent = { event: string; data: string };

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

export function parseLoopbackMcpBridgeUrl(rawUrl: string | undefined): URL {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) {
    throw new Error("Missing ADE_MCP_BRIDGE_URL environment variable for daex mcp stdio-bridge.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid ADE_MCP_BRIDGE_URL for daex mcp stdio-bridge.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported protocol "${parsed.protocol}" for daex mcp stdio-bridge.`);
  }
  if (!isLoopbackHost(parsed.hostname)) {
    throw new Error(`Refusing non-loopback host "${parsed.hostname}" for daex mcp stdio-bridge.`);
  }
  return parsed;
}

export function parseRemoteMcpBridgeUrl(rawUrl: string | undefined): URL {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) {
    throw new Error("Missing remote URL for daex mcp stdio-bridge.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid remote URL for daex mcp stdio-bridge.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported protocol "${parsed.protocol}" for daex mcp stdio-bridge.`);
  }
  return parsed;
}

export function parseMcpBridgeHeaders(rawJson: string | undefined): Record<string, string> {
  const trimmed = (rawJson ?? "").trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error("Invalid ADE_MCP_BRIDGE_HEADERS_JSON for daex mcp stdio-bridge.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("ADE_MCP_BRIDGE_HEADERS_JSON must be a JSON object.");
  }
  const headers: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(parsed as Record<string, unknown>)) {
    const key = rawKey.trim();
    if (!key || typeof value !== "string") continue;
    if (HEADER_CONTROL_CHARS.test(key) || HEADER_CONTROL_CHARS.test(value)) {
      throw new Error("Invalid control character in ADE_MCP_BRIDGE_HEADERS_JSON.");
    }
    headers[key] = value;
  }
  return headers;
}

export function sanitizeHeaders(raw: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(raw)) {
    const key = rawKey.trim();
    if (!key || typeof value !== "string") continue;
    if (HEADER_CONTROL_CHARS.test(key) || HEADER_CONTROL_CHARS.test(value)) continue;
    headers[key] = value;
  }
  return headers;
}

export function parseSseEventBlock(rawBlock: string): ParsedSseEvent | null {
  let eventName = "message";
  const dataLines: string[] = [];
  for (const line of rawBlock.split("\n")) {
    if (line.startsWith(":")) continue;
    if (line.startsWith("event:")) {
      const value = line.slice(6).trim();
      if (value) eventName = value;
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (!dataLines.length) return null;
  return { event: eventName, data: dataLines.join("\n") };
}

/**
 * Incremental SSE event-block parser that safely handles `\r\n` split across
 * chunk boundaries so CRLF servers never emit false event boundaries.
 */
export function createSseChunkParser(
  onEvent: (event: ParsedSseEvent) => void,
  maxFrameBytes: number = MAX_RESPONSE_BODY_BYTES,
): {
  push: (chunk: string) => void;
  flush: () => void;
} {
  let buffer = "";
  let pendingCr = false;

  const drainBlocks = () => {
    let boundary = buffer.indexOf("\n\n");
    while (boundary >= 0) {
      const rawBlock = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const parsed = parseSseEventBlock(rawBlock);
      if (parsed) onEvent(parsed);
      boundary = buffer.indexOf("\n\n");
    }
    if (buffer.length > maxFrameBytes) {
      buffer = "";
      throw new Error(`MCP SSE frame exceeded ${Math.round(maxFrameBytes / (1024 * 1024))} MiB limit.`);
    }
  };

  return {
    push(chunk: string) {
      if (!chunk) return;
      let text = chunk;
      if (pendingCr) {
        pendingCr = false;
        if (text.startsWith("\n")) {
          buffer += "\n";
          text = text.slice(1);
        } else {
          buffer += "\n";
        }
      }
      if (text.endsWith("\r")) {
        pendingCr = true;
        text = text.slice(0, -1);
      }
      if (text) {
        buffer += text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      }
      drainBlocks();
    },
    flush() {
      if (pendingCr) {
        pendingCr = false;
        buffer += "\n";
      }
      if (buffer.trim()) {
        const parsed = parseSseEventBlock(buffer);
        buffer = "";
        if (parsed) onEvent(parsed);
      } else {
        buffer = "";
      }
    },
  };
}

export function isAllowedRedirectTarget(current: URL, next: URL): boolean {
  if (next.origin === current.origin) return true;
  // Allow same-host http -> https upgrade; refuse cross-host and https -> http downgrades.
  return (
    current.protocol === "http:"
    && next.protocol === "https:"
    && current.hostname.toLowerCase() === next.hostname.toLowerCase()
    && (!current.port || current.port === "80")
    && (!next.port || next.port === "443")
  );
}

/**
 * Fetch wrapper that refuses cross-origin and protocol-downgrade redirects so
 * Authorization headers and API keys are never forwarded to another host.
 * Allows same-origin redirects and same-host http -> https upgrades, and
 * follows HTTP 303 by switching to GET with no body.
 */
export async function safeSameOriginFetch(
  fetchImpl: typeof fetch,
  targetUrl: string,
  init: RequestInit,
  allowSameOriginRedirects: boolean,
): Promise<Response> {
  if (!allowSameOriginRedirects) {
    return await fetchImpl(targetUrl, { ...init, redirect: "error" });
  }
  let current = new URL(targetUrl);
  let currentInit: RequestInit = { ...init, redirect: "manual" };
  for (let hop = 0; hop <= MAX_SAME_ORIGIN_REDIRECTS; hop += 1) {
    const response = await fetchImpl(current.toString(), currentInit);
    if (response.status < 300 || response.status >= 400) return response;
    const location = response.headers.get("location")?.trim();
    if (!location) return response;
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new Error("MCP server returned an invalid redirect location.");
    }
    if (!isAllowedRedirectTarget(current, next)) {
      throw new Error(`Refusing cross-origin redirect from ${current.origin} to ${next.origin}.`);
    }
    if (hop === MAX_SAME_ORIGIN_REDIRECTS) {
      throw new Error("MCP server exceeded maximum same-origin redirects.");
    }
    if (
      response.status === 303
      && currentInit.method
      && currentInit.method.toUpperCase() !== "GET"
      && currentInit.method.toUpperCase() !== "HEAD"
    ) {
      const headers = new Headers(currentInit.headers);
      headers.delete("content-type");
      currentInit = { ...currentInit, method: "GET", body: undefined, headers, redirect: "manual" };
    }
    current = next;
  }
  throw new Error("MCP server exceeded maximum same-origin redirects.");
}

export async function readResponseTextCapped(response: Response, maxBytes = MAX_RESPONSE_BODY_BYTES): Promise<string> {
  if (!response.body) return await response.text();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`MCP server response exceeded ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    reader.releaseLock();
  }
}

/**
 * Stream an SSE `Response` incrementally into `onEvent`, enforcing `maxBytes`
 * when finite (bounded HTTP SSE responses pass `MAX_RESPONSE_BODY_BYTES`;
 * long-lived legacy SSE streams pass `null`).
 */
export async function pumpSseResponse(
  response: Response,
  onEvent: (event: ParsedSseEvent) => void,
  maxBytes: number | null = MAX_RESPONSE_BODY_BYTES,
  onActivity?: () => void,
): Promise<void> {
  const parser = createSseChunkParser(onEvent);
  if (!response.body) {
    const bodyText = await response.text();
    if (!bodyText.trim()) return;
    parser.push(bodyText);
    parser.flush();
    return;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      onActivity?.();
      if (maxBytes !== null) {
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`MCP SSE response exceeded ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`);
        }
      }
      try {
        parser.push(decoder.decode(value, { stream: true }));
      } catch (error) {
        await reader.cancel().catch(() => undefined);
        throw error;
      }
    }
    const tail = decoder.decode();
    if (tail) parser.push(tail);
    parser.flush();
  } finally {
    reader.releaseLock();
  }
}

const MAX_ERROR_DIAGNOSTIC_BYTES = 4096;

export async function httpErrorDetail(response: Response): Promise<string> {
  if (!response.body) {
    const text = (await response.text().catch(() => "")).trim();
    return text ? `HTTP ${response.status}: ${text.slice(0, 400)}` : `HTTP ${response.status}`;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (bytes < MAX_ERROR_DIAGNOSTIC_BYTES) {
      const { value, done } = await reader.read();
      if (done) break;
      const remaining = MAX_ERROR_DIAGNOSTIC_BYTES - bytes;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      bytes += slice.byteLength;
      text += decoder.decode(slice, { stream: true });
      if (bytes >= MAX_ERROR_DIAGNOSTIC_BYTES) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
    text += decoder.decode();
  } catch {
    await reader.cancel().catch(() => undefined);
  } finally {
    reader.releaseLock();
  }
  const trimmed = text.trim();
  return trimmed ? `HTTP ${response.status}: ${trimmed.slice(0, 400)}` : `HTTP ${response.status}`;
}

export function authorizationHeaderValue(headers: Record<string, string>): string | null {
  return new Headers(headers).get("authorization");
}
