import {
  attachmentMedia,
  mediaAttachedText,
  mediaAttachmentPathHint,
  mediaBytesMatchKind,
  mediaNotSupportedHint,
  MEDIA_KIND_LABEL,
  type AttachmentMedia,
  type AttachmentMediaKind,
} from "../../../shared/attachmentMedia";
import { attachmentAgentPath, attachmentIsReferenceOnly, type AgentChatFileRef } from "../../../shared/types/chat";
import { readFileWithinRootSecure } from "../shared/utils";
import {
  decideMediaInline,
  exceedsInlineFileLimit,
  newInlineMediaBudget,
  spendInlineMediaBudget,
  type InlineMediaBudget,
} from "./attachmentInlineGuard";
import {
  readRetainedPdf,
  retainedBytesForInline,
  type ClaudeRetainedMedia,
  type RetainedPdfSkip,
} from "./claudeInlineDocument";
import type { DroidSdkPdfDocument } from "./droidSdkProtocol";
import { declaredImageMediaType, isProviderImageByteMediaType } from "./providerInlineImage";
import {
  MAX_CHAT_ATTACHMENT_BYTES,
  MAX_PROVIDER_INLINE_FILE_BYTES,
  MAX_PROVIDER_INLINE_IMAGE_BYTES,
  formatAttachmentSize,
} from "../../../shared/chatAttachmentLimits";

/**
 * Which audio, video and PDF attachments a provider gets as native files, and
 * the path hints for the rest. Each function decides only; the caller sends.
 */

type RoutedAttachment = AgentChatFileRef & { _resolvedPath: string; _rootPath: string };

/** Enough leading bytes to tell every supported container apart. */
const MEDIA_SNIFF_BYTES = 4096;

/** The first bytes of a file inside its attachment root, or null when it cannot be read. */
function readHeadWithinRoot(rootPath: string, filePath: string): Buffer | null {
  try {
    return readFileWithinRootSecure(rootPath, filePath, { headBytes: MEDIA_SNIFF_BYTES });
  } catch {
    return null;
  }
}

/** Audio OpenAI's Responses API documents, less WebM: OpenCode reads any WebM file as video. */
const OPENCODE_OPENAI_AUDIO: readonly string[] = ["audio/wav", "audio/mpeg", "audio/mp4", "audio/ogg"];
/** Audio Meta documents for its Muse models. */
const OPENCODE_META_AUDIO: readonly string[] = ["audio/wav", "audio/mpeg"];
/** Audio both Gemini and OpenCode name (`Mime.audioVideo` in OpenCode's core). */
const OPENCODE_GEMINI_AUDIO: readonly string[] = [...OPENCODE_OPENAI_AUDIO, "audio/aac", "audio/aiff", "audio/flac"];

/**
 * The model packages (`package` in OpenCode's `model.list`) whose requests
 * carry the sound itself, and the types each takes. OpenCode blocks audio on
 * every other API, whatever the model lists, and tells the model it cannot
 * read the file (a free model such as MiMo on `openai-compatible` is one); on
 * a generic Responses host it sends audio as a plain document, which hosts
 * refuse. Checked on 2.6.7 on 2026-12-26 with a stand-in server for the
 * `openai` and `google` rows and the two blocked cases; `azure`, `meta` and
 * `google-vertex` from OpenCode's source, which uses the same request code.
 */
const OPENCODE_AUDIO_BY_PACKAGE: Readonly<Record<string, readonly string[]>> = {
  openai: OPENCODE_OPENAI_AUDIO,
  "openai/responses": OPENCODE_OPENAI_AUDIO,
  azure: OPENCODE_OPENAI_AUDIO,
  "azure/responses": OPENCODE_OPENAI_AUDIO,
  meta: OPENCODE_META_AUDIO,
  "meta/responses": OPENCODE_META_AUDIO,
  google: OPENCODE_GEMINI_AUDIO,
  "google/interactions": OPENCODE_GEMINI_AUDIO,
  "google-vertex": OPENCODE_GEMINI_AUDIO,
  "google-vertex/gemini": OPENCODE_GEMINI_AUDIO,
  "google-vertex/interactions": OPENCODE_GEMINI_AUDIO,
};

/**
 * The audio types OpenCode sends as sound for this model; empty when it sends
 * none. OpenCode Zen serves Meta's `muse-` models through the OpenAI package.
 */
export function openCodeAudioTypes(modelPackage: string | null | undefined, modelId?: string): readonly string[] {
  const name = modelPackage?.match(/^@opencode\/ai\/providers\/(.+)$/)?.[1];
  const types = name && Object.hasOwn(OPENCODE_AUDIO_BY_PACKAGE, name) ? OPENCODE_AUDIO_BY_PACKAGE[name]! : [];
  return modelId && /(?:^|\/)muse-/.test(modelId) ? types.filter((type) => OPENCODE_META_AUDIO.includes(type)) : types;
}

/**
 * The audio type OpenCode reads from a file's first bytes, or null when it
 * would not call the file audio. OpenCode trusts the bytes over the name, so
 * an M4A with a plain MP4 brand is video to it, and the model would get an
 * error in place of the sound.
 */
function openCodeAudioTypeOfBytes(bytes: Uint8Array): string | null {
  if (bytes.length < 12) return null;
  const head = asciiHeader(bytes, 0, 4);
  const form = asciiHeader(bytes, 8, 12);
  if (head === "RIFF") return form === "WAVE" ? "audio/wav" : null;
  if (head === "FORM") return form === "AIFF" || form === "AIFC" ? "audio/aiff" : null;
  if (head === "fLaC") return "audio/flac";
  if (head === "OggS") return asciiHeader(bytes, 28, 35) === "\x80theora" ? null : "audio/ogg";
  if (asciiHeader(bytes, 4, 8) === "ftyp") return form === "M4A " ? "audio/mp4" : null;
  if (head.startsWith("ID3")) return "audio/mpeg";
  if (bytes[0] !== 0xFF) return null;
  if ((bytes[1]! & 0xF6) === 0xF0) return "audio/aac";
  return (bytes[1]! & 0xE0) === 0xE0 ? "audio/mpeg" : null;
}

const AUDIO_TYPE_LABEL: Readonly<Record<string, string>> = {
  "audio/wav": "WAV",
  "audio/mpeg": "MP3",
  "audio/mp4": "M4A",
  "audio/ogg": "OGG",
  "audio/aac": "AAC",
  "audio/aiff": "AIFF",
  "audio/flac": "FLAC",
};

/** "WAV, MP3 and OGG" */
function audioTypeList(types: readonly string[]): string {
  const names = types.map((type) => AUDIO_TYPE_LABEL[type] ?? type);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names.join("");
}

/**
 * The attachments OpenCode gets as file parts, which its server reads and
 * sends to the model, and the path hints for the media it does not get. A
 * media file goes as a file part only when the model lists its kind in
 * `mediaInput` (absent: OpenCode was never asked, so OpenCode decides a PDF),
 * it fits the per-file and per-message limits, and its first bytes are that
 * kind. Audio also needs a route that carries it (`audioTypes`,
 * {@link openCodeAudioTypes}). Video never goes as a file part: OpenCode 2.4.3
 * dropped it without a word, and which 2.6 routes send it is not checked.
 * A reference-only attachment gets no file part; its path hint is the caller's.
 */
export function openCodeMediaFiles(args: {
  attachments: readonly RoutedAttachment[];
  mediaInput: readonly AttachmentMediaKind[] | undefined;
  audioTypes?: readonly string[];
  byteSize: (attachment: RoutedAttachment) => number | null;
}): { filePaths: string[]; hints: string[] } {
  const filePaths: string[] = [];
  const hints: string[] = [];
  const budget = newInlineMediaBudget();
  const audioTypes = args.audioTypes ?? [];
  for (const attachment of args.attachments) {
    if (attachmentIsReferenceOnly(attachment)) continue;
    const agentPath = attachmentAgentPath(attachment);
    const media = attachmentMedia(attachment, agentPath);
    if (media) {
      const pathHint = (reason: string) => hints.push(mediaAttachmentPathHint(agentPath, media.type, reason));
      if (args.mediaInput && !args.mediaInput.includes(media.kind)) {
        hints.push(mediaNotSupportedHint(agentPath, media));
        continue;
      }
      if (media.kind === "video" || (media.kind === "audio" && !audioTypes.length)) {
        pathHint(`OpenCode does not pass ${MEDIA_KIND_LABEL[media.kind]} to this model`);
        continue;
      }
      const size = args.byteSize(attachment);
      if (size != null) {
        const head = exceedsInlineFileLimit(size) ? null : readHeadWithinRoot(attachment._rootPath, attachment._resolvedPath);
        // Checked before the budget is spent on a file that stays a path.
        if (media.kind === "audio" && head && mediaBytesMatchKind(head, "audio")) {
          const type = openCodeAudioTypeOfBytes(head);
          if (!type || !audioTypes.includes(type)) {
            pathHint(`OpenCode sends this model ${audioTypeList(audioTypes)} audio only`);
            continue;
          }
        }
        const decision = decideMediaInline({ agentPath, media, byteLength: size, bytes: head, budget });
        if (!decision.inline) {
          hints.push(decision.hint);
          continue;
        }
      }
    }
    filePaths.push(attachment._resolvedPath);
  }
  return { filePaths, hints };
}

/**
 * Whether a Droid model reads a PDF `document` block: Anthropic's Claude
 * models do. A bring-your-own-key `custom:` model may sit behind any proxy,
 * so its name proves nothing.
 */
export function droidModelReadsPdf(modelId: string | null | undefined): boolean {
  const id = modelId?.trim() ?? "";
  return !id.toLowerCase().startsWith("custom:") && /(?:^|[^a-z])claude/i.test(id);
}

/** The words a path hint gives for a PDF that did not fit (`RetainedPdfSkip.reason`). */
function retainedPdfSkipReason(reason: string): string {
  switch (reason) {
    case "not_a_pdf":
      return "its bytes are not a readable PDF file";
    case "pages_unknown":
      return "its pages could not be counted, so it may not fit what this chat can send";
    case "unreadable_or_too_large":
      return `it could not be read, or it is over the ${formatAttachmentSize(MAX_PROVIDER_INLINE_FILE_BYTES)} inline limit`;
    case "over_message_budget":
      return "this message already carries as much inline media as one message may hold";
    default:
      return "this chat already carries as many PDF pages and bytes as it can resend";
  }
}

/**
 * The PDFs Droid sends as native documents. Factory resends a session's
 * history on every turn like Claude Code does, so each PDF must fit the
 * session's retained budget (`readRetainedPdf`), which it then spends. The
 * message's images spend that budget first. It
 * must first fit the message's own inline budget, which the worker holds it
 * to again, so no budget is spent on a PDF the worker would leave out. The
 * rest go as the path hints the prompt text already gives.
 */
export function droidPdfDocuments(args: {
  attachments: readonly RoutedAttachment[];
  modelId: string | null | undefined;
  budget: ClaudeRetainedMedia;
  spent: ClaudeRetainedMedia;
  byteSize: (attachment: RoutedAttachment) => number | null;
  onSkip: (attachment: RoutedAttachment, skip: RetainedPdfSkip) => void;
}): { documents: DroidSdkPdfDocument[]; mediaText: Map<RoutedAttachment, string> } {
  const documents: DroidSdkPdfDocument[] = [];
  const mediaText = new Map<RoutedAttachment, string>();
  if (!droidModelReadsPdf(args.modelId)) return { documents, mediaText };
  // Images go first, as on Claude: they go inline and stay in the history
  // too, so a PDF only gets the bytes they leave. The worker fits each image
  // to the inline image limit, so that limit bounds what it adds. A type the
  // worker never sends inline (TIFF, HEIC, SVG) costs nothing. An image the
  // worker then cannot fit still counts, which only errs toward a PDF path.
  for (const attachment of args.attachments) {
    if (attachment.type !== "image" || attachmentIsReferenceOnly(attachment)) continue;
    const declared = declaredImageMediaType(attachment._resolvedPath, attachment.mimeType);
    if (declared && !isProviderImageByteMediaType(declared)) continue;
    const size = args.byteSize(attachment);
    if (size == null) continue;
    const retained = retainedBytesForInline(Math.min(size, MAX_PROVIDER_INLINE_IMAGE_BYTES));
    args.budget.bytes += retained;
    args.spent.bytes += retained;
  }
  const messageBudget = newInlineMediaBudget();
  for (const attachment of args.attachments) {
    if (attachmentIsReferenceOnly(attachment) || !attachment._rootPath?.trim()) continue;
    const agentPath = attachmentAgentPath(attachment);
    if (attachmentMedia(attachment, agentPath)?.kind !== "pdf") continue;
    const skip = (skipped: RetainedPdfSkip) => {
      args.onSkip(attachment, skipped);
      mediaText.set(attachment, mediaAttachmentPathHint(agentPath, "application/pdf", retainedPdfSkipReason(skipped.reason)));
    };
    // Tried on a copy: the message budget is spent only once the session's is.
    const size = args.byteSize(attachment);
    const afterThis = { ...messageBudget };
    if (size == null || !spendInlineMediaBudget(afterThis, size)) {
      skip({ reason: size == null ? "unreadable_or_too_large" : "over_message_budget", detail: { size } });
      continue;
    }
    const read = readRetainedPdf({
      rootPath: attachment._rootPath,
      filePath: attachment._resolvedPath,
      budget: args.budget,
      spent: args.spent,
      maxFileBytes: MAX_PROVIDER_INLINE_FILE_BYTES,
    });
    if (!read.ok) {
      skip(read);
      continue;
    }
    messageBudget.remainingBytes = afterThis.remainingBytes;
    documents.push({ path: attachment._resolvedPath, rootPath: attachment._rootPath, pages: read.pages });
    mediaText.set(attachment, mediaAttachedText(agentPath, "application/pdf"));
  }
  return { documents, mediaText };
}

/**
 * The audio types OpenAI models read, with the extension Codex `localAudio`
 * wants for each (`codex-rs/user-input/src/local_media.rs`). Copilot's runtime
 * takes the same five ({@link copilotAudioDecision}). Codex checks `path.extension()` and rejects anything outside these five, and
 * rejects any audio input over `MAX_PROMPT_AUDIO_INPUT_BYTES` (50 MiB).
 */
const OPENAI_AUDIO_EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
  "audio/wav": ".wav",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/ogg": ".ogg",
  "audio/webm": ".webm",
};

const OPENAI_AUDIO_READS = "reads WAV, MP3, M4A, OGG and WebM audio inline";

function asciiHeader(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

/** Verify the leading container signature matches the exact audio extension. */
function bytesMatchOpenAiAudioExtension(bytes: Uint8Array, extension: string): boolean {
  if (bytes.length < 12) return false;
  switch (extension) {
    case ".wav":
      return asciiHeader(bytes, 0, 4) === "RIFF" && asciiHeader(bytes, 8, 12) === "WAVE";
    case ".mp3":
      return asciiHeader(bytes, 0, 3) === "ID3" || (bytes[0] === 0xFF && (bytes[1]! & 0xE0) === 0xE0 && (bytes[1]! & 0x06) !== 0x00);
    case ".m4a":
      return asciiHeader(bytes, 4, 8) === "ftyp" && mediaBytesMatchKind(bytes, "audio");
    case ".ogg":
      return asciiHeader(bytes, 0, 4) === "OggS";
    case ".webm":
      return bytes[0] === 0x1A && bytes[1] === 0x45 && bytes[2] === 0xDF && bytes[3] === 0xA3;
    default:
      return false;
  }
}

export type CodexAudioSkipReason = "unsupported_model" | "unsupported_format" | "too_large" | "invalid_bytes";

export type CodexAudioAttachmentDecision =
  | { inline: true; media: AttachmentMedia; extension: string; pathText: string; bytes: Uint8Array }
  | { inline: false; media: AttachmentMedia; reason: CodexAudioSkipReason; hint: string };

function codexAudioTooLargeDecision(agentPath: string, media: AttachmentMedia, byteLength: number): CodexAudioAttachmentDecision {
  return {
    inline: false,
    media,
    reason: "too_large",
    hint: mediaAttachmentPathHint(
      agentPath,
      media.type,
      `it is ${formatAttachmentSize(byteLength)}, over the ${formatAttachmentSize(MAX_CHAT_ATTACHMENT_BYTES)} inline limit`,
    ),
  };
}

/**
 * Whether a Codex attachment is an audio file that can go as `localAudio`, or
 * needs a path hint instead. Returns null for non-audio attachments.
 * Checks model capability, format, and disk size before invoking `readBytes`.
 */
export async function codexAudioAttachmentDecision(args: {
  attachment: { type: string; mimeType?: string | null };
  agentPath: string;
  supportsAudioInput: boolean;
  readBytes?: () => Promise<Uint8Array | null> | Uint8Array | null;
  byteLength?: number | null;
}): Promise<CodexAudioAttachmentDecision | null> {
  const media = attachmentMedia(args.attachment, args.agentPath);
  if (!media || media.kind !== "audio") return null;
  if (!args.supportsAudioInput) {
    return { inline: false, media, reason: "unsupported_model", hint: mediaNotSupportedHint(args.agentPath, media) };
  }
  const extension = OPENAI_AUDIO_EXTENSION_BY_MIME[media.type];
  if (!extension) {
    return {
      inline: false,
      media,
      reason: "unsupported_format",
      hint: mediaAttachmentPathHint(args.agentPath, media.type, `Codex ${OPENAI_AUDIO_READS}`),
    };
  }
  if (args.byteLength != null && args.byteLength > MAX_CHAT_ATTACHMENT_BYTES) {
    return codexAudioTooLargeDecision(args.agentPath, media, args.byteLength);
  }
  const bytes = (await args.readBytes?.()) ?? null;
  const resolvedLength = bytes?.byteLength ?? args.byteLength ?? null;
  if (resolvedLength != null && resolvedLength > MAX_CHAT_ATTACHMENT_BYTES) {
    return codexAudioTooLargeDecision(args.agentPath, media, resolvedLength);
  }
  if (!bytes || !bytesMatchOpenAiAudioExtension(bytes, extension)) {
    return {
      inline: false,
      media,
      reason: "invalid_bytes",
      hint: mediaAttachmentPathHint(args.agentPath, media.type, "its bytes are not a readable audio file"),
    };
  }
  return {
    inline: true,
    media,
    extension,
    pathText: mediaAttachedText(args.agentPath, media.type),
    bytes,
  };
}

/**
 * Whether an audio attachment goes to Copilot as sound, with the note that
 * goes with it either way. Copilot reports no audio flag for a model; its
 * runtime (SDK 2.0.15+) knows which model and API take audio, which also
 * covers Auto. Given sound for any other model it sends none of it and says so
 * in the request (checked on 2.0.16 with a stand-in server), so DAEX hands it
 * every file in a format it reads, and the note keeps the path for the rest.
 */
export async function copilotAudioDecision(args: {
  media: AttachmentMedia;
  agentPath: string;
  byteLength: number | null;
  readBytes: () => Promise<Uint8Array>;
  budget: InlineMediaBudget;
}): Promise<{ bytes: Uint8Array | null; note: string }> {
  const extension = OPENAI_AUDIO_EXTENSION_BY_MIME[args.media.type];
  if (!extension) {
    return { bytes: null, note: mediaAttachmentPathHint(args.agentPath, args.media.type, `Copilot ${OPENAI_AUDIO_READS}`) };
  }
  const tooLarge = args.byteLength != null && exceedsInlineFileLimit(args.byteLength);
  const read = tooLarge ? null : await args.readBytes().catch(() => null);
  const bytes = read && bytesMatchOpenAiAudioExtension(read, extension) ? read : null;
  const decision = decideMediaInline({
    agentPath: args.agentPath,
    media: args.media,
    byteLength: read?.byteLength ?? args.byteLength ?? 0,
    bytes,
    budget: args.budget,
  });
  if (!decision.inline) return { bytes: null, note: decision.hint };
  return {
    bytes,
    note: `${mediaAttachedText(args.agentPath, args.media.type)} If you did not get its sound, open it from that path with your tools.`,
  };
}
