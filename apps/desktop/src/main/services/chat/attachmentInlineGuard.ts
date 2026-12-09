import {
  MAX_PROVIDER_INLINE_FILE_BYTES,
  MAX_PROVIDER_INLINE_MEDIA_TOTAL_BYTES,
  formatAttachmentSize,
} from "../../../shared/chatAttachmentLimits";
import {
  mediaAttachmentPathHint,
  mediaBytesMatchKind,
  mediaNotSupportedReason,
  type AttachmentMediaKind,
} from "../../../shared/attachmentMedia";

/**
 * The attachment cap and the provider inline caps are different numbers on
 * purpose. A staged attachment may be up to `MAX_CHAT_ATTACHMENT_BYTES`,
 * because most providers receive a *path*: Codex gets a staged copy, Cursor,
 * Pi and Droid get path-shaped worker IPC, OpenCode gets `file://` parts its
 * server reads, Claude gets `[File attached: ...]` for non-images. Those paths
 * do not care how big the file is.
 *
 * The call sites that base64 bytes into the model request itself do care:
 * Claude images and PDFs (`buildClaudeV2MessageAsync`), ACP prompt blocks
 * (`buildAcpPromptBlocks`), the Cursor/Pi/Droid workers
 * (`materializeWorkerImages`, `materializeWorkerPdfDocuments`), and the
 * AI-SDK content builder `buildStreamingUserContent` (test harness only).
 * Images there go through `fitImageForProviderInline`, which downscales them
 * to the provider limits. Audio, video and PDF go through
 * {@link decideMediaInline}, held to {@link MAX_PROVIDER_INLINE_FILE_BYTES}
 * per file and `MAX_PROVIDER_INLINE_MEDIA_TOTAL_BYTES` per message. ACP and
 * the worker prompt text (`buildAgentPromptTextBlocks`) inline non-image text
 * only up to a 512 KB limit of their own. Whatever does not fit falls back to
 * a text hint naming the path, which every provider can still act on.
 */
export function exceedsInlineFileLimit(byteLength: number): boolean {
  return byteLength > MAX_PROVIDER_INLINE_FILE_BYTES;
}

/**
 * The stand-in a provider sees instead of inlined bytes. Names the path so the
 * agent can read the file itself with its own tools, and says why — an
 * unexplained omission reads as a bug to the model and to the user.
 */
export function attachmentTooLargeToInlineText(displayPath: string, byteLength: number, limitBytes: number): string {
  return `[Attachment not inlined: ${displayPath} is ${formatAttachmentSize(byteLength)}, over the ${formatAttachmentSize(limitBytes)} inline limit. Read it from that path if you need its contents.]`;
}

/**
 * The hint as a content part, ready to push. The content-part call sites take
 * the whole part from here so the wording and spacing live in one place. The
 * worker sites join their hints into the prompt with `withOmittedImageHints`
 * instead. The `limitBytes` is the limit that call site actually enforced, so
 * the hint never names a different number from the one that rejected the file.
 */
export function inlineAttachmentHintPart(
  displayPath: string,
  byteLength: number,
  limitBytes: number,
): { type: "text"; text: string } {
  return { type: "text", text: `\n${attachmentTooLargeToInlineText(displayPath, byteLength, limitBytes)}` };
}

/** The stand-in for an image `fitImageForProviderInline` could not fit. */
export function imageNotInlinedText(displayPath: string, reason: string): string {
  return `[Image not inlined: ${displayPath} (${reason}). Read it from that path if you need to see it.]`;
}

/** Shared reference used when an image format must stay as a readable file. */
export function imageAttachmentReferenceText(displayPath: string, mediaType: string): string {
  return `[Image attached (${mediaType}): ${displayPath}]`;
}

/** {@link imageNotInlinedText} as a content part, ready to push. */
export function imageNotInlinedHintPart(
  displayPath: string,
  reason: string,
): { type: "text"; text: string } {
  return { type: "text", text: `\n${imageNotInlinedText(displayPath, reason)}` };
}

/**
 * The inline budget one message spends on audio, video and PDF bytes. Make one
 * per message and pass it to every {@link decideMediaInline} call for it.
 */
export type InlineMediaBudget = { remainingBytes: number };

export function newInlineMediaBudget(): InlineMediaBudget {
  return { remainingBytes: MAX_PROVIDER_INLINE_MEDIA_TOTAL_BYTES };
}

export type MediaInlineDecision =
  | { inline: true }
  | { inline: false; hint: string };

/**
 * Whether an audio, video or PDF file goes inline, or as a path hint that says
 * why not. The file goes inline only when the model takes this kind, the bytes
 * really are this kind, the file fits {@link MAX_PROVIDER_INLINE_FILE_BYTES},
 * and the message's budget still has room. An inline file spends the budget.
 */
export function decideMediaInline(args: {
  agentPath: string;
  mimeType: string;
  kind: AttachmentMediaKind;
  bytes: Uint8Array;
  modelTakesKind: boolean;
  budget: InlineMediaBudget;
  /** The per-file limit this call site enforces; defaults to the shared one. */
  maxFileBytes?: number;
}): MediaInlineDecision {
  const pathHint = (reason: string): MediaInlineDecision => ({
    inline: false,
    hint: mediaAttachmentPathHint(args.agentPath, args.mimeType, reason),
  });
  if (!args.modelTakesKind) return pathHint(mediaNotSupportedReason(args.kind));
  const maxFileBytes = args.maxFileBytes ?? MAX_PROVIDER_INLINE_FILE_BYTES;
  if (args.bytes.byteLength > maxFileBytes) {
    return pathHint(`it is ${formatAttachmentSize(args.bytes.byteLength)}, over the ${formatAttachmentSize(maxFileBytes)} inline limit`);
  }
  if (!mediaBytesMatchKind(args.bytes, args.kind)) {
    return pathHint(`its bytes are not a readable ${args.kind === "pdf" ? "PDF" : args.kind} file`);
  }
  if (args.bytes.byteLength > args.budget.remainingBytes) {
    return pathHint(`this message already carries the ${formatAttachmentSize(MAX_PROVIDER_INLINE_MEDIA_TOTAL_BYTES)} of inline media one message may hold`);
  }
  args.budget.remainingBytes -= args.bytes.byteLength;
  return { inline: true };
}
