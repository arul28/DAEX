/**
 * The messages of a DAEX Free Models call (OpenAI chat completions shape), as
 * the account server reads and changes them: which parts are attachments
 * (an image, a PDF), short text notes in their place, and the person's text.
 * Gravity reads images and PDFs; its paid fallback reads text only, and the
 * models only DAEX's key runs read images (`freeModelsFallback.ts`), and Gravity has a size limit (`freeModels.ts`).
 */

type Row = Record<string, unknown>;

const isRow = (value: unknown): value is Row => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** A message's content parts, or null for string or missing content. */
const partsOf = (message: unknown): unknown[] | null => (isRow(message) && Array.isArray(message.content) ? message.content : null);

/** Whether a content part is an attachment: anything but text. */
const isAttachmentPart = (part: unknown): boolean => isRow(part) && part.type !== "text";

/** Whether every message is readable and has no attachment. */
export function textOnly(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  return messages.every((message) => {
    if (!isRow(message)) return false;
    if (message.content == null || typeof message.content === "string") return true;
    return Array.isArray(message.content) && message.content.every((part) => isRow(part) && part.type === "text");
  });
}

const isImagePart = (part: unknown): boolean => isRow(part) && part.type === "image_url";

/** Whether every message is readable and its only attachments are images. */
export function imagesOnly(messages: unknown): boolean {
  return Array.isArray(messages) && messages.every((message) => isRow(message)
    && (message.content == null || typeof message.content === "string"
      || (Array.isArray(message.content) && message.content.every((part) => isRow(part) && (part.type === "text" || isImagePart(part))))));
}

/** The attachments among the messages: how many, and the bytes they take (base64 is ASCII: a character is a byte). */
function attachmentSize(messages: unknown): { count: number; bytes: number } {
  const attached = (Array.isArray(messages) ? messages : []).flatMap((message) => (partsOf(message) ?? []).filter(isAttachmentPart));
  return { count: attached.length, bytes: attached.reduce<number>((sum, part) => sum + JSON.stringify(part).length, 0) };
}

/** For a call whose tokens nobody counted: bytes of text a token takes (English and code take about four), and the tokens a usual image takes. */
export const BYTES_PER_TOKEN = 3;
const IMAGE_TOKENS = 1_600;
/** The most one image can take: OpenAI refuses one of more than 30,000 patches, at 1.2 tokens each (its "Images and vision" guide, 2026-12-25). */
const MAX_IMAGE_TOKENS = 36_000;

/** The most tokens a request of `bytes`, with these messages in it, can take: a token is never less than one byte of text. */
export function maxInputTokens(bytes: number, messages: unknown): number {
  const attached = attachmentSize(messages);
  return bytes - attached.bytes + attached.count * MAX_IMAGE_TOKENS;
}

/** The tokens a request of `bytes`, with these messages in it, likely takes. Unusual text or a large image can take more (`maxInputTokens`). */
export function estimatedInputTokens(bytes: number, messages: unknown): number {
  const attached = attachmentSize(messages);
  return Math.ceil((bytes - attached.bytes) / BYTES_PER_TOKEN) + attached.count * IMAGE_TOKENS;
}

/** What an attachment part is, for the note that stands in for it. */
function attachmentKind(part: unknown): string {
  const record = isRow(part) ? part : {};
  if (record.type === "image_url") return "image";
  if (record.type === "video_url") return "video";
  if (record.type === "input_audio" || record.type === "audio_url") return "audio";
  if (record.type === "file") {
    const file = isRow(record.file) ? record.file : {};
    return String(file.file_data ?? "").startsWith("data:application/pdf") ? "PDF" : "file";
  }
  return "attachment";
}

/** A short text part in place of an attachment part, saying why it is not there. */
const attachmentNote = (part: unknown, why: string): { type: "text"; text: string } =>
  ({ type: "text", text: `[An attached ${attachmentKind(part)} is not shown here: ${why}.]` });

/**
 * Puts a note in place of each attachment part, oldest first, in place, until
 * `done` says to stop (checked after each one). True when `done` was met.
 */
function noteAttachments(messages: unknown[], why: string, done: (replaced: { before: unknown; note: unknown }) => boolean, keep: (part: unknown) => boolean = () => false): boolean {
  for (const message of messages) {
    const parts = partsOf(message);
    if (!parts) continue;
    for (let index = 0; index < parts.length; index += 1) {
      if (!isAttachmentPart(parts[index]) || keep(parts[index])) continue;
      const before = parts[index];
      parts[index] = attachmentNote(before, why);
      if (done({ before, note: parts[index] })) return true;
    }
  }
  return false;
}

/**
 * A copy of the messages with a note in place of each attachment, for the
 * text-only fallback after Gravity failed: a chat with an image anywhere in
 * it stays answerable. `keepImages`: the model reads images, so only the rest
 * (PDFs, files) become notes. Null when a message isn't readable.
 */
export function withAttachmentNotes(messages: unknown, keepImages = false): unknown[] | null {
  if (!Array.isArray(messages) || !messages.every(isRow)) return null;
  const copy = messages.map((message) => (Array.isArray(message.content) ? { ...message, content: [...message.content] } : message));
  if (copy.some((message) => message.content != null && typeof message.content !== "string" && !Array.isArray(message.content))) return null;
  noteAttachments(
    copy,
    keepImages ? "this model can't read this kind of file here, so tell the person you could not see it" : "this answer comes from a text-only model, so tell the person you could not see it",
    () => false,
    keepImages ? isImagePart : undefined,
  );
  return copy;
}

/**
 * Fits a call's body within `limitBytes`, in place. OpenCode sends every
 * earlier image and PDF again with each call, so a chat with a few large
 * screenshots would pass the limit on every call after them. Its attachments
 * become notes, oldest first, until it fits. False when it can't fit: its
 * text alone is past the limit.
 */
export function fitAttachments(body: Row, limitBytes: number): boolean {
  const sizeOf = () => new TextEncoder().encode(JSON.stringify(body)).byteLength;
  let size = sizeOf();
  if (size <= limitBytes) return true;
  if (!Array.isArray(body.messages)) return false;
  const fitted = noteAttachments(body.messages, "it was left out to keep this request within the size limit", ({ before, note }) => {
    // Base64 and the note are ASCII: a part's length is its bytes, near enough until the exact count.
    size -= JSON.stringify(before).length - JSON.stringify(note).length;
    if (size > limitBytes) return false;
    size = sizeOf();
    return size <= limitBytes;
  });
  // The estimate runs high for a part with other characters: the exact count has the last word.
  return fitted || sizeOf() <= limitBytes;
}

/**
 * What the person typed in the call's last user message: its string content,
 * or its first text part. Never the other text parts, which hold what the
 * agent added (file contents, reminders, notes).
 */
export function lastUserText(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!isRow(message) || message.role !== "user") continue;
    if (typeof message.content === "string") return message.content;
    const first = partsOf(message)?.find((part) => isRow(part) && part.type === "text" && typeof part.text === "string");
    return isRow(first) ? String(first.text) : "";
  }
  return "";
}
