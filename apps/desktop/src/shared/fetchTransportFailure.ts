/**
 * Reading a `fetch()` that never got an HTTP answer.
 *
 * undici rejects every transport failure with the same `TypeError: fetch
 * failed` and keeps the reason (`ECONNRESET`, `ENOTFOUND`, a TLS handshake cut
 * short, `UND_ERR_CONNECT_TIMEOUT`) only in its `cause` chain. That chain does
 * not survive JSON-RPC or Electron IPC, so a caller that rethrows the raw error
 * hands the user, and the logs, nothing but "fetch failed". These helpers pull
 * the reason out while the chain is still attached, so the boundary can say
 * which network failure it was.
 */

import { isErrnoLikeCode, stripErrorTransportWrapper } from "./codedError";
import { isLoopbackHostname } from "./remoteLoopbackUrl";

const MAX_CAUSE_DEPTH = 8;

/** An errno or Node code (see `isErrnoLikeCode`), or one of undici's own `UND_ERR_*`. */
function codeOf(value: object): string | null {
  const code = (value as { code?: unknown }).code;
  if (typeof code !== "string") return null;
  const trimmed = code.trim();
  return isErrnoLikeCode(trimmed) || /^UND_ERR_[A-Z0-9_]+$/.test(trimmed) ? trimmed : null;
}

/**
 * The first transport code anywhere under `error` (itself, its `cause` chain,
 * and an AggregateError's members), or null. Bounded, so a cyclic or huge chain
 * cannot loop.
 */
export function fetchTransportFailureCode(error: unknown): string | null {
  const seen = new Set<unknown>();
  const pending: unknown[] = [error];
  while (pending.length > 0 && seen.size < MAX_CAUSE_DEPTH) {
    const next = pending.shift();
    if (!next || typeof next !== "object" || seen.has(next)) continue;
    seen.add(next);
    const code = codeOf(next);
    if (code) return code;
    pending.push((next as { cause?: unknown }).cause);
    const errors = (next as { errors?: unknown }).errors;
    if (Array.isArray(errors)) pending.push(...errors.slice(0, MAX_CAUSE_DEPTH));
  }
  return null;
}

/** Node's text for a TLS handshake the network cut off; its code is a bare ECONNRESET. */
const TLS_HANDSHAKE_CUT = /Client network socket disconnected before secure TLS connection was established/;

/**
 * The reason to name in a "can't reach" message: "TLS handshake cut off" when
 * that is what happened (its code alone, ECONNRESET, reads like any reset),
 * otherwise the transport code, or null when undici named nothing. Sentry's
 * expected-outcome list keys on these words, since the cause chain they come
 * from does not cross RPC.
 */
export function describeFetchTransportFailure(error: unknown): string | null {
  const seen = new Set<unknown>();
  const pending: unknown[] = [error];
  while (pending.length > 0 && seen.size < MAX_CAUSE_DEPTH) {
    const next = pending.shift();
    if (!next || typeof next !== "object" || seen.has(next)) continue;
    seen.add(next);
    const message = (next as { message?: unknown }).message;
    if (typeof message === "string" && TLS_HANDSHAKE_CUT.test(message)) return "TLS handshake cut off";
    pending.push((next as { cause?: unknown }).cause);
  }
  return fetchTransportFailureCode(error);
}

/**
 * Whether `error` is a request that never reached an HTTP answer: undici's
 * `fetch failed`, or anything whose chain carries a transport code. Aborts and
 * timeouts are the caller's own decision and are not included; callers that
 * set a deadline know when it fired.
 */
export function isFetchTransportFailure(error: unknown): boolean {
  if (error instanceof TypeError && error.message === "fetch failed") return true;
  return fetchTransportFailureCode(error) !== null;
}

export type RemoteUpdateTransportFailureKind = "transient_network" | "tls_verification";

const REMOTE_TLS_VERIFICATION_CODE_LIST = [
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "ERR_TLS_CERT_SIGNATURE_ALGORITHM_UNSUPPORTED",
] as const;

const REMOTE_TLS_VERIFICATION_MESSAGE_ONLY_CODES = [
  "ERR_CERT_COMMON_NAME_INVALID",
  "ERR_CERT_AUTHORITY_INVALID",
  "ERR_CERT_DATE_INVALID",
] as const;

const REMOTE_TLS_VERIFICATION_CODES = new Set<string>(REMOTE_TLS_VERIFICATION_CODE_LIST);

const REMOTE_TLS_VERIFICATION_MESSAGE = new RegExp(
  `\\b(?:${[...REMOTE_TLS_VERIFICATION_CODE_LIST, ...REMOTE_TLS_VERIFICATION_MESSAGE_ONLY_CODES].join("|")})\\b|Hostname\\/IP does not match certificate's altnames`,
  "i",
);

const REMOTE_TRANSIENT_NETWORK_CODE_LIST = [
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EPIPE",
  "ECONNABORTED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ERR_CONNECTION_TIMED_OUT",
  "ERR_NETWORK_IO_SUSPENDED",
  "ERR_SSL_PROTOCOL_ERROR",
  "ERR_SSL_VERSION_OR_CIPHER_MISMATCH",
  "ERR_SSL_HANDSHAKE_NOT_COMPLETED",
  "ERR_SSL_CLOSED_WITHOUT_NOTICE",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "ERR_SSL_UNEXPECTED_EOF_WHILE_READING",
  "ERR_SSL_BAD_RECORD_MAC",
  "ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC",
  "ERR_SSL_PACKET_LENGTH_TOO_LONG",
  "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE",
  "ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR",
  "ERR_SSL_EOF_IN_VIOLATION_OF_PROTOCOL",
] as const;

const REMOTE_TRANSIENT_NETWORK_MESSAGE_ONLY_CODES = [
  "ERR_NETWORK_CHANGED",
  "ERR_CONNECTION_RESET",
  "ERR_TIMED_OUT",
  "ERR_CONNECTION_CLOSED",
  "ERR_CONNECTION_REFUSED",
  "ERR_NAME_NOT_RESOLVED",
  "ERR_INTERNET_DISCONNECTED",
  "ERR_ADDRESS_UNREACHABLE",
  "ERR_SOCKET_NOT_CONNECTED",
  "ERR_CONNECTION_ABORTED",
] as const;

const REMOTE_TRANSIENT_NETWORK_CODES = new Set<string>(REMOTE_TRANSIENT_NETWORK_CODE_LIST);

const REMOTE_TRANSIENT_NETWORK_MESSAGE = new RegExp(
  `\\b(?:${[...REMOTE_TRANSIENT_NETWORK_CODE_LIST, ...REMOTE_TRANSIENT_NETWORK_MESSAGE_ONLY_CODES].join("|")})\\b`,
  "i",
);

/** OpenSSL handshake/transport failure text when the connection drops or speaks non-TLS mid-handshake. */
const REMOTE_SSL_HANDSHAKE_MESSAGE =
  /\bSSL routines:[^:\n]*:(?:wrong version number|unexpected eof while reading|bad record mac|decryption failed or bad record mac|packet length too long|sslv3 alert handshake failure|tlsv1 alert internal error|tlsv1 alert protocol version|eof in violation of protocol|handshake failure)\b/i;

/**
 * Plain timeout messages from `electron-updater`'s `HttpExecutor` (`new Error("Request timed out")`)
 * and `releaseAssets.ts` (`Timed out downloading <url>`). Strictly gated against HTTP status
 * errors below so an HTTP 504/5xx body quoting "Request timed out" still alerts Sentry.
 */
const REMOTE_REQUEST_TIMEOUT_MESSAGE = /\bRequest timed out\b|^Timed out downloading\b/i;

const HTTP_ERROR_STATUS_IN_MESSAGE = /\b(?:HTTP\s+[45]\d\d|status(?:\s+code)?\s*[=:]?\s*[45]\d\d|answered\s+[45]\d\d)\b/i;

/**
 * IPC strips custom `Error.status`/`Error.code` fields, keeping only the class
 * prefix in `Error.message` (`Error invoking remote method '...': ComposioAccountError: ...`).
 * Every `ComposioAccountError` is an auth/config/HTTP 4xx/5xx error; `CloudApiError`
 * carries transport text only for its `status === 0` network/timeout variants.
 */
const IPC_COMPOSIO_ERROR_MESSAGE = /\bComposioAccountError\s*:/;
const IPC_CLOUD_API_ERROR_MESSAGE = /\bCloudApiError\s*:/;
const IPC_CLOUD_API_TRANSPORT_MESSAGE = /\bCloudApiError\s*:[^\n]*(?:did not answer in time|can't be reached)/i;
const IPC_WRAPPER_MESSAGE = /^(?:Error invoking remote method '[^']+':|Remote (?:ADE|DAEX) service method \S+ failed(?:\s*\(code -?\d+\))?:)/i;
const CODED_PREFIX_PATTERN = /^([a-z][a-z0-9_]*):/;
const CODED_HTTP_ERROR_PATTERN = /^http_[45]\d\d$/;
const CODED_TRANSIENT_CODES = new Set(["network", "timeout", "unavailable"]);

function isIpcHttpClientErrorText(text: string): boolean {
  return IPC_COMPOSIO_ERROR_MESSAGE.test(text)
    || (IPC_CLOUD_API_ERROR_MESSAGE.test(text) && !IPC_CLOUD_API_TRANSPORT_MESSAGE.test(text));
}

function codedErrorCodeOfText(text: string): string | null {
  const stripped = stripErrorTransportWrapper(text);
  return CODED_PREFIX_PATTERN.exec(stripped)?.[1] ?? null;
}

const LOOPBACK_IN_MESSAGE = /(?:https?:\/\/|[\s(\['",]|^)(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0\.0\.0\.0|(?:[a-z0-9-]+\.)*localhost\.?|\[::1\]|::1)(?::\d+)?(?=[/\s)\]'":.,;]|$)|\\\\\.\\pipe\\|\S+\.sock\b/i;

function isLoopbackUrl(targetUrl: string | null | undefined): boolean {
  if (!targetUrl || typeof targetUrl !== "string") return false;
  const trimmed = targetUrl.trim();
  if (!trimmed) return false;
  try {
    return isLoopbackHostname(new URL(trimmed).hostname);
  } catch {
    return LOOPBACK_IN_MESSAGE.test(trimmed);
  }
}

function isTransientTransportText(text: string): boolean {
  return TLS_HANDSHAKE_CUT.test(text)
    || REMOTE_TRANSIENT_NETWORK_MESSAGE.test(text)
    || REMOTE_SSL_HANDSHAKE_MESSAGE.test(text)
    || REMOTE_REQUEST_TIMEOUT_MESSAGE.test(text);
}

function isHttpErrorRecord(record: { name?: unknown; status?: unknown; statusCode?: unknown }, message: string): boolean {
  return record.name === "HttpError"
    || record.name === "ComposioAccountError"
    || (typeof record.status === "number" && record.status >= 400)
    || (typeof record.statusCode === "number" && record.statusCode >= 400)
    || (Boolean(message) && (HTTP_ERROR_STATUS_IN_MESSAGE.test(message) || isIpcHttpClientErrorText(message)));
}

/**
 * Classifies remote auto-update transport/TLS proxy failures so periodic update
 * polls log them as warnings instead of flooding Sentry error capture.
 *
 * Returns `null` for loopback targets (local test/proxy errors must still
 * alert), HTTP 4xx/5xx responses, malformed manifests, and non-transport bugs.
 */
export function classifyRemoteUpdateTransportFailure(
  error: unknown,
  targetUrl?: string | null,
): RemoteUpdateTransportFailureKind | null {
  if (isLoopbackUrl(targetUrl)) return null;

  const seen = new Set<unknown>();
  const pending: unknown[] = [error];
  let matchedTransientNetwork = false;
  let matchedTlsVerification = false;

  while (pending.length > 0 && seen.size < MAX_CAUSE_DEPTH) {
    const next = pending.shift();
    if (next == null || seen.has(next)) continue;

    if (typeof next === "string") {
      seen.add(next);
      if (!targetUrl && LOOPBACK_IN_MESSAGE.test(next)) return null;
      if (HTTP_ERROR_STATUS_IN_MESSAGE.test(next) || isIpcHttpClientErrorText(next)) return null;
      if (REMOTE_TLS_VERIFICATION_MESSAGE.test(next)) {
        matchedTlsVerification = true;
      } else if (isTransientTransportText(next)) {
        matchedTransientNetwork = true;
      }
      continue;
    }

    if (typeof next !== "object") continue;
    seen.add(next);

    const record = next as {
      code?: unknown;
      name?: unknown;
      message?: unknown;
      status?: unknown;
      statusCode?: unknown;
      cause?: unknown;
      errors?: unknown;
    };
    const rawCode = typeof record.code === "string" ? record.code.trim() : "";
    const message = typeof record.message === "string" ? record.message : "";
    const name = typeof record.name === "string" ? record.name : "";

    // Never classify HTTP 4xx/5xx responses as transient transport failures even
    // if the error text mentions "Request timed out" (e.g. HTTP 504 Gateway Timeout).
    if (isHttpErrorRecord(record, message)) {
      return null;
    }

    // Never classify malformed update manifests or JSON/YAML parse failures as
    // transport errors even if the raw response body quotes "Request timed out"
    // or an errno like ECONNRESET (e.g. electron-updater `ERR_UPDATER_INVALID_UPDATE_INFO`).
    if (
      rawCode === "ERR_UPDATER_INVALID_UPDATE_INFO"
      || name === "YAMLException"
    ) {
      return null;
    }
    if (next instanceof SyntaxError || name === "SyntaxError") {
      if (record.cause !== undefined) pending.push(record.cause);
      continue;
    }

    if (!targetUrl && message && LOOPBACK_IN_MESSAGE.test(message)) return null;

    if (
      (rawCode && REMOTE_TLS_VERIFICATION_CODES.has(rawCode))
      || (message && REMOTE_TLS_VERIFICATION_MESSAGE.test(message))
    ) {
      matchedTlsVerification = true;
    } else if (
      (rawCode && REMOTE_TRANSIENT_NETWORK_CODES.has(rawCode))
      || name === "AbortError"
      || name === "TimeoutError"
      || (message && isTransientTransportText(message))
    ) {
      matchedTransientNetwork = true;
    }

    if (record.cause !== undefined) pending.push(record.cause);
    if (Array.isArray(record.errors)) pending.push(...record.errors.slice(0, MAX_CAUSE_DEPTH));
  }

  if (matchedTlsVerification) return "tls_verification";
  return matchedTransientNetwork ? "transient_network" : null;
}

/**
 * Anchored browser / WebKit / Node `fetch()` transport failure phrasings across
 * Chromium, Safari, Firefox, and undici, allowing Sentry's
 * `enhanceFetchErrorMessages` host suffix (e.g. `Failed to fetch (api.ade-app.dev)`).
 * Anchored so unrelated errors such as `"Texture load failed: bad format"` are
 * never misclassified.
 */
const BROWSER_TRANSIENT_NETWORK_MESSAGE =
  /^(?:failed to fetch|load failed|fetch failed|cancelled|networkerror(?: when attempting to fetch resource\.?)?|network request failed|the internet connection appears to be offline\.?|the network connection was lost\.?|could not connect to the server\.?|a server with the specified hostname could not be found\.?)(?:\s+\([^\s()]+\))?$/i;

/**
 * True when an error from a browser or Node `fetch()` / network call is a
 * transient connectivity failure (offline browser, aborted/timed-out request,
 * or browser/undici transport drop) rather than an HTTP 4xx/5xx, TLS cert
 * verification failure, loopback error, non-network errno, or programming bug.
 */
export function isTransientNetworkError(error: unknown): boolean {
  const seen = new Set<unknown>();
  const pending: unknown[] = [error];
  let matchedTransient = false;
  let allowOfflineFallback = true;

  while (pending.length > 0 && seen.size < MAX_CAUSE_DEPTH) {
    const next = pending.shift();
    if (next == null || seen.has(next)) continue;
    if (typeof next === "string") {
      seen.add(next);
      const trimmed = next.trim();
      const stripped = stripErrorTransportWrapper(trimmed);
      const textCode = codedErrorCodeOfText(trimmed);
      if (
        HTTP_ERROR_STATUS_IN_MESSAGE.test(trimmed)
        || isIpcHttpClientErrorText(trimmed)
        || LOOPBACK_IN_MESSAGE.test(trimmed)
        || REMOTE_TLS_VERIFICATION_MESSAGE.test(trimmed)
        || (textCode != null && CODED_HTTP_ERROR_PATTERN.test(textCode))
      ) {
        return false;
      }
      if (
        IPC_WRAPPER_MESSAGE.test(trimmed)
        || (textCode != null && !CODED_TRANSIENT_CODES.has(textCode))
      ) {
        allowOfflineFallback = false;
      }
      if (
        BROWSER_TRANSIENT_NETWORK_MESSAGE.test(trimmed)
        || BROWSER_TRANSIENT_NETWORK_MESSAGE.test(stripped)
        || isTransientTransportText(trimmed)
        || IPC_CLOUD_API_TRANSPORT_MESSAGE.test(trimmed)
      ) {
        matchedTransient = true;
      }
      continue;
    }
    if (typeof next !== "object") continue;
    seen.add(next);
    const record = next as {
      name?: unknown;
      message?: unknown;
      code?: unknown;
      status?: unknown;
      statusCode?: unknown;
      cause?: unknown;
      errors?: unknown;
    };
    const name = typeof record.name === "string" ? record.name : "";
    const message = typeof record.message === "string" ? record.message.trim() : "";
    const strippedMessage = message ? stripErrorTransportWrapper(message) : "";
    const rawCode = typeof record.code === "string" ? record.code.trim() : "";
    const messageCode = message ? codedErrorCodeOfText(message) : null;

    // Disqualifying signals anywhere in the chain always win: HTTP 4xx/5xx,
    // IPC-wrapped HTTP client errors, loopback failures, TLS cert verification
    // errors, non-network POSIX/Node error codes, and JS programming bugs
    // (including non-fetch TypeErrors even when wrapping a transient cause).
    if (
      isHttpErrorRecord(record, message)
      || (message && LOOPBACK_IN_MESSAGE.test(message))
      || (rawCode && REMOTE_TLS_VERIFICATION_CODES.has(rawCode))
      || (message && REMOTE_TLS_VERIFICATION_MESSAGE.test(message))
      || (rawCode && isErrnoLikeCode(rawCode) && !REMOTE_TRANSIENT_NETWORK_CODES.has(rawCode))
      || (rawCode && CODED_HTTP_ERROR_PATTERN.test(rawCode))
      || (messageCode != null && CODED_HTTP_ERROR_PATTERN.test(messageCode))
      || name === "ReferenceError"
      || name === "SyntaxError"
      || name === "RangeError"
      || name === "EvalError"
      || ((next instanceof TypeError || name === "TypeError")
        && !BROWSER_TRANSIENT_NETWORK_MESSAGE.test(message)
        && !isTransientTransportText(message))
    ) {
      return false;
    }

    const domainCode = rawCode && !isErrnoLikeCode(rawCode) && !/^UND_ERR_/.test(rawCode)
      ? rawCode
      : messageCode;
    if (
      (message && IPC_WRAPPER_MESSAGE.test(message))
      || (domainCode != null && !CODED_TRANSIENT_CODES.has(domainCode))
    ) {
      allowOfflineFallback = false;
    }

    if (
      name === "AbortError"
      || name === "TimeoutError"
      || (rawCode && REMOTE_TRANSIENT_NETWORK_CODES.has(rawCode))
      || (name === "CloudApiError" && record.status === 0 && (rawCode === "timeout" || rawCode === "network"))
      || (message && (
        BROWSER_TRANSIENT_NETWORK_MESSAGE.test(message)
        || BROWSER_TRANSIENT_NETWORK_MESSAGE.test(strippedMessage)
        || isTransientTransportText(message)
        || IPC_CLOUD_API_TRANSPORT_MESSAGE.test(message)
      ))
    ) {
      matchedTransient = true;
    }

    if (record.cause !== undefined) pending.push(record.cause);
    if (Array.isArray(record.errors)) pending.push(...record.errors.slice(0, MAX_CAUSE_DEPTH));
  }

  if (matchedTransient) return true;
  if (!allowOfflineFallback) return false;
  return typeof navigator !== "undefined" && navigator.onLine === false && error != null;
}
