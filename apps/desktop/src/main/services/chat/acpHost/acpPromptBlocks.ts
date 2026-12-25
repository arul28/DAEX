/**
 * Convert ADE attachments into ACP prompt blocks.
 *
 * ACP has no generic file-path block. Images therefore use the dialect's
 * image behavior when both the protocol peer and the dialect support inline
 * images; text files are represented as bounded text with an explicit path
 * label. Audio goes as an `audio` block when the agent advertises
 * `promptCapabilities.audio`; video and PDF go as embedded `resource` blobs
 * only for a dialect that says its agent reads them ({@link AcpInlineMedia}).
 * Every other attachment becomes a path hint the agent can act on, so nothing
 * is recorded in ADE while being absent from the model's request.
 */

import { pathToFileURL } from "node:url";

import {
  attachmentAgentPath,
  attachmentIsReferenceOnly,
  attachmentPathHint,
  type AgentChatFileRef,
} from "../../../../shared/types/chat";
import { labelAttachments } from "../../../../shared/attachmentLabels";
import {
  attachmentMedia,
  mediaAttachedText,
  mediaNotSupportedHint,
} from "../../../../shared/attachmentMedia";
import { hasNullByte } from "../../shared/utils";
import {
  attachmentUnavailableText,
  binaryFileHint,
  decideMediaInline,
  exceedsInlineFileLimit,
  imageAttachmentReferenceText,
  imageNotInlinedHintPart,
  imageNotInlinedText,
  inlineAttachmentHintPart,
  newInlineMediaBudget,
} from "../attachmentInlineGuard";
import {
  fitImageForProviderInline,
  isProviderImageByteMediaType,
  declaredImageMediaType,
} from "../providerInlineImage";
import { sniffImageMimeType } from "../../../../shared/imageSniff";
import type { AcpImagePromptBehavior, AcpResourceMediaKind } from "./acpHostTypes";
import type { AcpContentBlock, AcpPromptCapabilities } from "./acpProtocolTypes";

export type AcpResolvedAttachment = AgentChatFileRef & {
  _resolvedPath: string;
  _rootPath: string;
};

type AcpTextBlock = Extract<AcpContentBlock, { type: "text" }>;

const MAX_INLINE_TEXT_BYTES = 512 * 1024;

function textBlock(text: string): AcpTextBlock {
  return { type: "text", text };
}

function unavailableBlock(attachment: AcpResolvedAttachment): AcpTextBlock {
  return textBlock(`\n${attachmentUnavailableText(attachment.path)}`);
}

const IMAGES_NOT_TAKEN = "this model cannot take images inline";

/** The audio, video and PDF bytes an agent takes inline. */
export type AcpInlineMedia = {
  /** `promptCapabilities.audio`: audio goes as an `audio` block. */
  readonly audio: boolean;
  /** Kinds that go as an embedded `resource` blob (`AcpDialect.embeddedMediaKinds`). */
  readonly resourceKinds: ReadonlySet<AcpResourceMediaKind>;
};

/** What the agent advertised at `initialize`, plus what its dialect adds. */
export function acpInlineMedia(
  promptCapabilities: AcpPromptCapabilities | null | undefined,
  embeddedMediaKinds: ((capabilities: AcpPromptCapabilities) => readonly AcpResourceMediaKind[]) | undefined,
): AcpInlineMedia {
  const capabilities = promptCapabilities ?? {};
  return {
    audio: capabilities.audio === true,
    resourceKinds: new Set(embeddedMediaKinds?.(capabilities) ?? []),
  };
}

export type BuildAcpPromptBlocksArgs = {
  promptText: string;
  attachments: readonly AcpResolvedAttachment[];
  agentSupportsImages: boolean;
  imagePrompt: AcpImagePromptBehavior | null;
  readAttachmentBytes: (attachment: AcpResolvedAttachment) => Promise<Buffer>;
  /**
   * The file's size on disk, or null when unknown. A media file over the
   * inline limit then goes as a path hint without its bytes being read.
   */
  attachmentByteSize?: (attachment: AcpResolvedAttachment) => number | null;
  /** Absent: every audio, video and PDF file goes as a path hint. */
  inlineMedia?: AcpInlineMedia;
  /** Name each text file by its path instead of sending its text. */
  textFilesAsPaths?: boolean;
};

export async function buildAcpPromptBlocks(
  args: BuildAcpPromptBlocksArgs,
): Promise<AcpContentBlock[]> {
  const blocks: AcpContentBlock[] = [textBlock(args.promptText)];
  const labels = labelAttachments(args.attachments);
  const mediaBudget = newInlineMediaBudget();

  for (const [index, attachment] of args.attachments.entries()) {
    // The `[Image #k]` / `[File #k: name]` label goes right before the
    // attachment's own block, so a label in the prompt names this block.
    const token = labels[index]?.token;
    if (token) blocks.push(textBlock(`\n${token}`));
    if (attachment.type === "image-url") {
      const url = attachment.url?.trim();
      if (!url) {
        blocks.push(unavailableBlock(attachment));
      } else if (args.agentSupportsImages && args.imagePrompt) {
        const mimeType = declaredImageMediaType(url);
        if (mimeType && !isProviderImageByteMediaType(mimeType)) {
          blocks.push(textBlock(`\n${imageAttachmentReferenceText(url, mimeType)}`));
          continue;
        }
        // ACP peers can resolve a URI without ADE downloading arbitrary user
        // URLs in the main process. The empty data field is required by the
        // protocol schema; the URI is the actual image source. A URL with no
        // image suffix keeps the PNG hint; the peer reads the real type.
        blocks.push(args.imagePrompt({
          base64Data: "",
          mimeType: mimeType ?? "image/png",
          uri: url,
        }));
      } else {
        blocks.push(textBlock(`\n${imageNotInlinedText(url, IMAGES_NOT_TAKEN)}`));
      }
      continue;
    }

    // `hydrate: false`: the bytes are never read; the agent gets the path.
    if (attachmentIsReferenceOnly(attachment)) {
      blocks.push(textBlock(`\n${attachmentPathHint(attachment)}`));
      continue;
    }

    // TIFF, HEIC, BMP, ICO and SVG are not image bytes any provider accepts:
    // the agent gets the path and opens the file with its own tools.
    const declaredImageMimeType = attachment.type === "image"
      ? declaredImageMediaType(attachmentAgentPath(attachment), attachment.mimeType)
      : null;
    if (declaredImageMimeType && !isProviderImageByteMediaType(declaredImageMimeType)) {
      blocks.push(textBlock(`\n${imageAttachmentReferenceText(attachmentAgentPath(attachment), declaredImageMimeType)}`));
      continue;
    }

    // An audio, video or PDF file the agent cannot take inline goes as a path
    // hint before its bytes are read: a 50 MB video is never loaded for nothing.
    const agentPath = attachmentAgentPath(attachment);
    const media = attachmentMedia(attachment, agentPath);
    const asAudioBlock = media?.kind === "audio" && args.inlineMedia?.audio === true;
    const asResource = media != null && media.kind !== "audio" && args.inlineMedia?.resourceKinds.has(media.kind) === true;
    if (media && !asAudioBlock && !asResource) {
      blocks.push(textBlock(`\n${mediaNotSupportedHint(agentPath, media)}`));
      continue;
    }
    // Over the inline limit by its size on disk: its bytes are never read.
    const knownSize = media ? args.attachmentByteSize?.(attachment) ?? null : null;
    if (media && knownSize != null && exceedsInlineFileLimit(knownSize)) {
      const tooLarge = decideMediaInline({ agentPath, media, byteLength: knownSize, bytes: null, budget: mediaBudget });
      if (!tooLarge.inline) blocks.push(textBlock(`\n${tooLarge.hint}`));
      continue;
    }

    try {
      const bytes = await args.readAttachmentBytes(attachment);
      if (attachment.type === "image") {
        // Once the bytes are read they decide, so a TIFF named `.png` is not
        // inlined as a PNG; the declared type is the fallback when sniffing
        // finds nothing. A type no provider takes stays a path reference.
        const mimeType = sniffImageMimeType(bytes) ?? declaredImageMimeType;
        if (!mimeType || !isProviderImageByteMediaType(mimeType)) {
          blocks.push(textBlock(`\n${imageAttachmentReferenceText(attachmentAgentPath(attachment), mimeType ?? "unknown type")}`));
        } else if (!args.agentSupportsImages || !args.imagePrompt) {
          blocks.push(textBlock(`\n${imageNotInlinedText(attachmentAgentPath(attachment), IMAGES_NOT_TAKEN)}`));
        } else {
          // ACP agents may route to an Anthropic model, which rejects an image
          // over 5 MB of base64, so images are fitted before they are inlined.
          const fitted = await fitImageForProviderInline(bytes, mimeType, { provider: "acp" });
          blocks.push(fitted.kind === "omit"
            ? imageNotInlinedHintPart(attachment.path, fitted.reason)
            : args.imagePrompt({
              base64Data: fitted.data.toString("base64"),
              mimeType: fitted.mediaType,
            }));
        }
        continue;
      }

      if (media) {
        const decision = decideMediaInline({ agentPath, media, byteLength: bytes.byteLength, bytes, budget: mediaBudget });
        if (!decision.inline) {
          blocks.push(textBlock(`\n${decision.hint}`));
        } else if (asAudioBlock) {
          // The path goes with the audio: an agent whose model cannot hear
          // (Qwen transcribes it, or says it is unavailable) can open the file.
          blocks.push(textBlock(`\n${mediaAttachedText(agentPath, media.type)}`));
          blocks.push({ type: "audio", data: bytes.toString("base64"), mimeType: media.type });
        } else {
          blocks.push({
            type: "resource",
            resource: { uri: pathToFileURL(agentPath).href, mimeType: media.type, blob: bytes.toString("base64") },
          });
        }
        continue;
      }

      if (bytes.byteLength > MAX_INLINE_TEXT_BYTES) {
        blocks.push(inlineAttachmentHintPart(attachment.path, bytes.byteLength, MAX_INLINE_TEXT_BYTES));
      } else if (hasNullByte(bytes)) {
        blocks.push(textBlock(`\n${binaryFileHint(attachmentPathHint(attachment))}`));
      } else if (args.textFilesAsPaths) {
        blocks.push(textBlock(`\n${attachmentPathHint(attachment)}`));
      } else {
        blocks.push(textBlock(`\n[File: ${attachment.path}]\n${bytes.toString("utf8")}`));
      }
    } catch {
      blocks.push(unavailableBlock(attachment));
    }
  }

  return blocks;
}

/** The UTF-8 bytes of a prompt's text blocks: what an agent with `promptTextMaxBytes` counts. */
export function acpPromptTextBytes(blocks: readonly AcpContentBlock[]): number {
  return blocks.reduce((total, block) => (block.type === "text" ? total + Buffer.byteLength(block.text, "utf8") : total), 0);
}

/**
 * {@link buildAcpPromptBlocks} for an agent that reads only the first
 * `maxTextBytes` of a prompt's text (`AcpDialect.promptTextMaxBytes`). Text
 * files that push the prompt over it go as paths, which the agent can open.
 * `textBytes` can still be over the limit: the caller then refuses the prompt.
 */
export async function buildAcpPromptBlocksWithin(
  args: BuildAcpPromptBlocksArgs,
  maxTextBytes: number | undefined,
): Promise<{ blocks: AcpContentBlock[]; args: BuildAcpPromptBlocksArgs; textBytes: number }> {
  const build = async (candidate: BuildAcpPromptBlocksArgs) => {
    const blocks = await buildAcpPromptBlocks(candidate);
    if (maxTextBytes === undefined) return { blocks, args: candidate, textBytes: 0 };
    // The retry for an agent that refuses media names each media file by its path, which is more text.
    const retry = candidate.inlineMedia && blocks.some((block) => block.type !== "text")
      ? await buildAcpPromptBlocks({ ...candidate, inlineMedia: undefined })
      : blocks;
    return { blocks, args: candidate, textBytes: Math.max(acpPromptTextBytes(blocks), acpPromptTextBytes(retry)) };
  };
  const inline = await build(args);
  return maxTextBytes === undefined || inline.textBytes <= maxTextBytes
    ? inline
    : build({ ...args, textFilesAsPaths: true });
}
