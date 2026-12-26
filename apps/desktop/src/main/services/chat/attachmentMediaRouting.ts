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
import { decideMediaInline, exceedsInlineFileLimit, newInlineMediaBudget, spendInlineMediaBudget } from "./attachmentInlineGuard";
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

/**
 * OpenCode's server dropped an audio or video file part before the request,
 * with no note to the model, whatever the model lists: checked on 2.4.3 on
 * 2026-12-10 through `session.prompt` for the openai-compatible, openrouter and
 * google providers (a PDF and an image went; an mp4 and an mp3 did not). 2.6.0's
 * notes say several providers now send both inline; not checked per provider,
 * so such a file still goes as a path hint, and the agent knows of it.
 */
const OPENCODE_DROPS_MEDIA: ReadonlySet<AttachmentMediaKind> = new Set(["audio", "video"]);

/**
 * The attachments OpenCode gets as file parts, which its server reads and
 * sends to the model, and the path hints for the media it does not get. A
 * media file goes as a file part only when the model lists its kind in
 * `mediaInput` (absent: OpenCode was never asked, so OpenCode decides), it
 * fits the per-file and per-message limits, and its first bytes are that kind.
 * Audio and video never go as a file part (`OPENCODE_DROPS_MEDIA`).
 * A reference-only attachment gets no file part; its path hint is the caller's.
 */
export function openCodeMediaFiles(args: {
  attachments: readonly RoutedAttachment[];
  mediaInput: readonly AttachmentMediaKind[] | undefined;
  byteSize: (attachment: RoutedAttachment) => number | null;
}): { filePaths: string[]; hints: string[] } {
  const filePaths: string[] = [];
  const hints: string[] = [];
  const budget = newInlineMediaBudget();
  for (const attachment of args.attachments) {
    if (attachmentIsReferenceOnly(attachment)) continue;
    const agentPath = attachmentAgentPath(attachment);
    const media = attachmentMedia(attachment, agentPath);
    if (media) {
      if (OPENCODE_DROPS_MEDIA.has(media.kind)) {
        hints.push(mediaAttachmentPathHint(agentPath, media.type, `OpenCode does not pass ${MEDIA_KIND_LABEL[media.kind]} to the model`));
        continue;
      }
      if (args.mediaInput && !args.mediaInput.includes(media.kind)) {
        hints.push(mediaNotSupportedHint(agentPath, media));
        continue;
      }
      const size = args.byteSize(attachment);
      if (size != null) {
        const tooLarge = exceedsInlineFileLimit(size);
        const decision = decideMediaInline({
          agentPath,
          media,
          byteLength: size,
          bytes: tooLarge ? null : readHeadWithinRoot(attachment._rootPath, attachment._resolvedPath),
          budget,
        });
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
 * Extensions Codex `localAudio` accepts (`codex-rs/user-input/src/local_media.rs`).
 * Codex checks `path.extension()` and rejects anything outside these five, and
 * rejects any audio input over `MAX_PROMPT_AUDIO_INPUT_BYTES` (50 MiB).
 */
const CODEX_LOCAL_AUDIO_EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
  "audio/wav": ".wav",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/ogg": ".ogg",
  "audio/webm": ".webm",
};

function asciiHeader(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

/** Verify the leading container signature matches the exact Codex audio extension. */
function bytesMatchCodexAudioExtension(bytes: Uint8Array, extension: string): boolean {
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
  const extension = CODEX_LOCAL_AUDIO_EXTENSION_BY_MIME[media.type];
  if (!extension) {
    return {
      inline: false,
      media,
      reason: "unsupported_format",
      hint: mediaAttachmentPathHint(args.agentPath, media.type, "Codex reads WAV, MP3, M4A, OGG and WebM audio inline"),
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
  if (!bytes || !bytesMatchCodexAudioExtension(bytes, extension)) {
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
