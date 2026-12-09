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
  attachmentMediaType,
  mediaAttachmentPathHint,
  mediaKindOfType,
  mediaNotSupportedReason,
  type AttachmentMediaKind,
} from "../../../../shared/attachmentMedia";
import { hasNullByte } from "../../shared/utils";
import {
  decideMediaInline,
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
import type { AcpImagePromptBehavior } from "./acpHostTypes";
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

function attachmentUnavailableText(attachment: AcpResolvedAttachment): AcpTextBlock {
  return textBlock(`\nAttachment unavailable: ${attachment.path}`);
}

/** The audio, video and PDF bytes an agent takes inline. */
export type AcpInlineMedia = {
  /** `promptCapabilities.audio`: audio goes as an `audio` block. */
  readonly audio: boolean;
  /** Kinds that go as an embedded `resource` blob (`AcpDialect.embeddedMediaKinds`). */
  readonly resourceKinds: ReadonlySet<AttachmentMediaKind>;
};

/** What the agent advertised at `initialize`, plus what its dialect adds. */
export function acpInlineMedia(
  promptCapabilities: AcpPromptCapabilities | null | undefined,
  embeddedMediaKinds: ((capabilities: AcpPromptCapabilities) => readonly AttachmentMediaKind[]) | undefined,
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
  /** Absent or null: every audio, video and PDF file goes as a path hint. */
  inlineMedia?: AcpInlineMedia | null;
};

/** True when a block carries audio, video or PDF bytes (an `audio` block or a resource blob). */
export function isAcpInlineMediaBlock(block: AcpContentBlock): boolean {
  return block.type === "audio" || (block.type === "resource" && typeof block.resource.blob === "string");
}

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
        blocks.push(attachmentUnavailableText(attachment));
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
        blocks.push(textBlock(`\n${imageNotInlinedText(url, "this model cannot take images inline")}`));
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
    const mediaType = attachment.type === "file" ? attachmentMediaType(agentPath, attachment.mimeType) : null;
    const mediaKind = mediaKindOfType(mediaType);
    const asAudioBlock = mediaKind === "audio" && args.inlineMedia?.audio === true;
    if (mediaType && mediaKind && !asAudioBlock && args.inlineMedia?.resourceKinds.has(mediaKind) !== true) {
      blocks.push(textBlock(`\n${mediaAttachmentPathHint(agentPath, mediaType, mediaNotSupportedReason(mediaKind))}`));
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
          blocks.push(textBlock(`\n${imageNotInlinedText(attachmentAgentPath(attachment), "this model cannot take images inline")}`));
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

      if (mediaType && mediaKind) {
        const decision = decideMediaInline({
          agentPath,
          mimeType: mediaType,
          kind: mediaKind,
          bytes,
          modelTakesKind: true,
          budget: mediaBudget,
        });
        if (!decision.inline) {
          blocks.push(textBlock(`\n${decision.hint}`));
        } else if (asAudioBlock) {
          blocks.push({ type: "audio", data: bytes.toString("base64"), mimeType: mediaType });
        } else {
          blocks.push({
            type: "resource",
            resource: { uri: pathToFileURL(agentPath).href, mimeType: mediaType, blob: bytes.toString("base64") },
          });
        }
        continue;
      }

      if (bytes.byteLength > MAX_INLINE_TEXT_BYTES) {
        blocks.push(inlineAttachmentHintPart(attachment.path, bytes.byteLength, MAX_INLINE_TEXT_BYTES));
      } else if (hasNullByte(bytes)) {
        // A binary file: the agent opens it from the path with its own tools.
        blocks.push(textBlock(`\n${attachmentPathHint(attachment)} Binary file: open it from that path with your tools if you need it.`));
      } else {
        blocks.push(textBlock(`\n[File: ${attachment.path}]\n${bytes.toString("utf8")}`));
      }
    } catch {
      blocks.push(attachmentUnavailableText(attachment));
    }
  }

  return blocks;
}
