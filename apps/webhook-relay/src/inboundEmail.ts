// Inbound email doorbell: mail to `<hookId>.<token>@<INBOUND_EMAIL_DOMAIN>`
// becomes one held custom-hook delivery, the same as a POST to
// `/hooks/<hookId>/<token>`. The relay turns the message into a small JSON
// body ({ from, to, subject, date, messageId, text }) so the automation's
// filters and prompt read `body.subject` like any other webhook field.
//
// Needs a one-time account step no deploy can do: Cloudflare Email Routing on
// the domain, with a catch-all rule that sends to this Worker, and the
// `INBOUND_EMAIL_DOMAIN` var set to that domain (README, "Inbound email").

/** The body text kept per message; the rest is cut with a marker. */
export const MAX_EMAIL_TEXT_CHARS = 20_000;

export type ParsedInboundEmail = {
  from: string;
  to: string;
  subject: string;
  date: string | null;
  messageId: string | null;
  text: string;
  textTruncated: boolean;
};

/** `wh-<id>.<hex token>@domain` → its hook and token; null for anything else. */
export function parseHookEmailAddress(address: string, domain: string): { hookId: string; token: string } | null {
  const trimmed = address.trim().replace(/^<|>$/g, "").toLowerCase();
  const at = trimmed.lastIndexOf("@");
  if (at <= 0) return null;
  if (trimmed.slice(at + 1) !== domain.trim().toLowerCase()) return null;
  const local = trimmed.slice(0, at);
  const dot = local.indexOf(".");
  if (dot <= 0) return null;
  const hookId = local.slice(0, dot);
  const token = local.slice(dot + 1);
  if (!/^wh-[0-9a-f]{18}$/.test(hookId) || !/^[0-9a-f]{32,64}$/.test(token)) return null;
  return { hookId, token };
}

/**
 * The message is read as a byte string (one char per byte, `bytesToBinary`),
 * so each part keeps its own bytes until it is decoded with its own charset:
 * an ISO-8859-1 `8bit` body is not lost to a UTF-8 read of the whole message.
 */
type MimePart = { headers: Map<string, string>; body: string };

/** Raw bytes as a string of char codes 0..255. */
export function bytesToBinary(bytes: Uint8Array): string {
  let out = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    out += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return out;
}

function binaryToBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) out[index] = text.charCodeAt(index) & 0xff;
  return out;
}

/**
 * Space and tab only: on a byte string `.trim()` also strips 0xA0, which is
 * the last byte of many UTF-8 characters (`だ` is E3 81 A0).
 */
function trimAscii(text: string): string {
  // Two end scans, not a regex: `[ \t]+$` rescans a long run of spaces from every position.
  const blank = (code: number) => code === 0x20 || code === 0x09;
  let start = 0;
  let end = text.length;
  while (start < end && blank(text.charCodeAt(start))) start += 1;
  while (end > start && blank(text.charCodeAt(end - 1))) end -= 1;
  return text.slice(start, end);
}

/**
 * The parts of a multipart body: the text between delimiter lines
 * (`--boundary`, closed by `--boundary--`). A `--boundary` inside a line is text.
 */
function multipartChunks(body: string, boundary: string): string[] {
  const delimiter = `--${boundary}`;
  const chunks: string[] = [];
  let current: string[] | null = null;
  for (const line of body.split("\n")) {
    if (line.startsWith(delimiter)) {
      const rest = trimAscii(line.slice(delimiter.length));
      if (rest === "" || rest === "--") {
        if (current) chunks.push(current.join("\n"));
        if (rest === "--") return chunks;
        current = [];
        continue;
      }
    }
    current?.push(line);
  }
  if (current) chunks.push(current.join("\n"));
  return chunks;
}

function splitHeaders(raw: string): MimePart {
  const normalized = raw.replace(/\r\n/g, "\n");
  const end = normalized.indexOf("\n\n");
  const head = end >= 0 ? normalized.slice(0, end) : normalized;
  const body = end >= 0 ? normalized.slice(end + 2) : "";
  const headers = new Map<string, string>();
  // The header folded lines continue; null after one that was not kept.
  let current: string | null = null;
  for (const line of head.split("\n")) {
    if (/^[ \t]/.test(line)) {
      if (current) headers.set(current, `${headers.get(current) ?? ""} ${trimAscii(line)}`);
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) {
      current = null;
      continue;
    }
    const name = line.slice(0, colon).trim().toLowerCase();
    // The first of a repeated header wins (Received: lines are not read), folded lines and all.
    if (headers.has(name)) {
      current = null;
      continue;
    }
    current = name;
    headers.set(name, trimAscii(line.slice(colon + 1)));
  }
  return { headers, body };
}

function headerParam(value: string, name: string): string | null {
  const match = new RegExp(`(?:^|;)\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]*))`, "i").exec(value);
  return match ? (match[1] ?? match[2] ?? null) : null;
}

function decodeBytes(bytes: Uint8Array, charset: string | null): string {
  try {
    return new TextDecoder(charset?.trim() || "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

function base64Bytes(text: string): Uint8Array {
  const clean = text.replace(/[^A-Za-z0-9+/=]/g, "");
  try {
    const binary = atob(clean);
    const out = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
    return out;
  } catch {
    return new TextEncoder().encode(text);
  }
}

function quotedPrintableBytes(text: string, underscoreIsSpace = false): Uint8Array {
  const source = text.replace(/=\r?\n/g, "");
  const out: number[] = [];
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    if (char === "=" && /^[0-9A-Fa-f]{2}$/.test(source.slice(index + 1, index + 3))) {
      out.push(Number.parseInt(source.slice(index + 1, index + 3), 16));
      index += 2;
    } else if (underscoreIsSpace && char === "_") {
      out.push(0x20);
    } else {
      out.push(char.charCodeAt(0) & 0xff);
    }
  }
  return new Uint8Array(out);
}

/** `=?utf-8?B?…?=` / `=?utf-8?Q?…?=` words in a header, decoded. */
export function decodeEncodedWords(value: string): string {
  return value
    .replace(/\?=\s+=\?/g, "?==?")
    .replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_match, charset: string, encoding: string, data: string) =>
      decodeBytes(encoding.toUpperCase() === "B" ? base64Bytes(data) : quotedPrintableBytes(data, true), charset));
}

function decodePartBody(part: MimePart): string {
  const transfer = (part.headers.get("content-transfer-encoding") ?? "").trim().toLowerCase();
  const charset = headerParam(part.headers.get("content-type") ?? "", "charset");
  if (transfer === "base64") return decodeBytes(base64Bytes(part.body), charset);
  if (transfer === "quoted-printable") return decodeBytes(quotedPrintableBytes(part.body), charset);
  return decodeBytes(binaryToBytes(part.body), charset);
}

const BLOCK_END_TAGS = new Set(["p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6"]);

/**
 * HTML to plain text in one pass: every search moves forward, so a message of
 * a megabyte of `<` costs one scan, not one per character (no backtracking regex).
 */
export function htmlToText(html: string): string {
  // ASCII only: Unicode lowercasing can change the length (`İ` is 2 units
  // lowercased), and every offset found in `lower` is used in `html`.
  const lower = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  let out = "";
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open < 0) {
      out += html.slice(at);
      break;
    }
    out += html.slice(at, open);
    const close = html.indexOf(">", open + 1);
    // No `>` after it: no tag follows anywhere, so the rest is text.
    if (close < 0) {
      out += html.slice(open);
      break;
    }
    const name = /^\/?([a-z0-9]+)/.exec(lower.slice(open + 1, Math.min(close, open + 12)))?.[1] ?? "";
    const closing = lower[open + 1] === "/";
    at = close + 1;
    if (!closing && (name === "script" || name === "style")) {
      const end = lower.indexOf(`</${name}`, at);
      if (end < 0) break;
      const endClose = html.indexOf(">", end);
      at = endClose < 0 ? html.length : endClose + 1;
      continue;
    }
    if (name === "br" || (closing && BLOCK_END_TAGS.has(name))) out += "\n";
  }
  return out
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** The readable text of a part: its text/plain, else its text/html without tags. Depth-limited. */
function partText(part: MimePart, depth = 0): { plain: string | null; html: string | null } {
  const type = (part.headers.get("content-type") ?? "text/plain").toLowerCase();
  // An attachment is never the body, even a multipart one (a forwarded message).
  const disposition = (part.headers.get("content-disposition") ?? "").toLowerCase();
  if (disposition.startsWith("attachment")) return { plain: null, html: null };
  if (type.startsWith("multipart/") && depth < 4) {
    const boundary = headerParam(part.headers.get("content-type") ?? "", "boundary");
    if (!boundary) return { plain: null, html: null };
    let plain: string | null = null;
    let html: string | null = null;
    for (const chunk of multipartChunks(part.body, boundary)) {
      const child = partText(splitHeaders(chunk), depth + 1);
      plain ??= child.plain;
      html ??= child.html;
      if (plain) break;
    }
    return { plain, html };
  }
  if (type.startsWith("text/html")) return { plain: null, html: decodePartBody(part) };
  // Only text/plain is the body: a text/calendar or text/x-vcard part is not.
  if (type.startsWith("text/plain")) return { plain: decodePartBody(part), html: null };
  return { plain: null, html: null };
}

/** A raw RFC 5322 message, as a byte string (`bytesToBinary`) → the fields an automation reads. Never throws. */
export function parseInboundEmail(raw: string, envelope: { from: string; to: string }): ParsedInboundEmail {
  const message = splitHeaders(raw);
  const header = (name: string) => {
    const value = message.headers.get(name);
    // Raw 8-bit header bytes are UTF-8 (RFC 6532); encoded words carry their own charset.
    return value ? decodeEncodedWords(decodeBytes(binaryToBytes(value), "utf-8")).trim() : null;
  };
  const found = partText(message);
  const body = (found.plain ?? (found.html != null ? htmlToText(found.html) : "")).replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  const textTruncated = body.length > MAX_EMAIL_TEXT_CHARS;
  return {
    from: header("from") ?? envelope.from,
    to: envelope.to,
    subject: header("subject") ?? "",
    date: header("date"),
    messageId: header("message-id"),
    text: textTruncated ? `${body.slice(0, MAX_EMAIL_TEXT_CHARS)}\n[…cut]` : body,
    textTruncated,
  };
}
