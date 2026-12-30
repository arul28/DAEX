import { LEGACY_MAX_CHAT_ATTACHMENT_BYTES } from "../../../shared/chatAttachmentLimits";
import { sniffImageMimeType } from "../../../shared/imageSniff";
import { base64ToBytes, bytesToBase64 } from "../../lib/base64";
import { CHUNKED_ATTACHMENT_BYTES } from "./chunkedAttachmentUpload";
import type { AdapterInfra } from "./types";

type AttachmentChunk = {
  offset: number;
  byteLength: number;
  totalBytes: number;
  base64: string;
  eof: boolean;
};

// The image reader accepts 10 MiB, but the base64 reply can exceed the sync
// limit. Only the host's managed attachment directory supports bounded reads.
export async function readStagedImageInChunks(
  commands: AdapterInfra["commands"],
  path: string,
  checkTarget: () => void,
): Promise<{ dataUrl: string }> {
  let image: Uint8Array | undefined;
  let offset = 0;
  const invalid = () => new Error("The image download was incomplete.");
  for (;;) {
    checkTarget();
    const chunk = await commands.call<AttachmentChunk>("chat.getAttachmentChunk", {
      path, offset, length: CHUNKED_ATTACHMENT_BYTES,
    }, { authoritative: true, retainLastRead: false, fallback: () => { throw invalid(); } });
    checkTarget();
    if (chunk.offset !== offset || !Number.isSafeInteger(chunk.totalBytes)
      || chunk.totalBytes > LEGACY_MAX_CHAT_ATTACHMENT_BYTES || chunk.totalBytes <= offset
      || (image && image.length !== chunk.totalBytes)
      || chunk.byteLength !== Math.min(CHUNKED_ATTACHMENT_BYTES, chunk.totalBytes - offset)
      || chunk.eof !== (offset + chunk.byteLength === chunk.totalBytes)) throw invalid();
    const bytes = base64ToBytes(chunk.base64);
    if (bytes.length !== chunk.byteLength) throw invalid();
    image ??= new Uint8Array(chunk.totalBytes);
    image.set(bytes, offset);
    offset += bytes.length;
    if (chunk.eof) break;
  }
  const mime = sniffImageMimeType(image);
  if (!mime || mime === "image/svg+xml") throw new Error("Unsupported image format.");
  return { dataUrl: `data:${mime};base64,${bytesToBase64(image)}` };
}
