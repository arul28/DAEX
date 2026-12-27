import type { ComputerUseArtifactView, OpenProjectBinding } from "../../../shared/types";
import { BRAND } from "../../../shared/brand";
import { base64ToBytes } from "../../lib/base64";
import { canCopyFile, type CopyFileSource } from "../files/v2/fileTransfer";
import { dataUrlBytes, mediaFileName } from "../ui/MediaLightbox";
import { useChatPaneScope } from "./agentChatApi";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { externalArtifactUrl, isBrokenArtifact, isImageArtifact, isVideoArtifact } from "./useArtifactPreview";

export type ProofFileSource = (signal: AbortSignal) => Promise<CopyFileSource>;

/** Small enough for one reply on a slow link; the same size a file download reads. */
const PROOF_CHUNK_BYTES = 512 * 1024;

/**
 * One stored proof's original file from the computer `pin` names, read a slice
 * at a time as the copy is written, so a long recording is never held whole.
 *
 * A computer on an older version has no slice read. It gets the whole-file
 * preview read instead, which refuses a file over 10 MB.
 */
export async function readStoredProof(
  uri: string,
  fileName: string,
  pin: OpenProjectBinding,
  signal: AbortSignal,
): Promise<CopyFileSource> {
  const { readArtifactRange, readArtifactPreview } = window.ade.computerUse;
  const readSlice = async (offset: number, expectedSize?: number) => {
    if (!readArtifactRange) throw new Error(`${BRAND.NAME} couldn't read this file to copy it.`);
    const slice = await readArtifactRange({ uri, offset, length: PROOF_CHUNK_BYTES }, pin);
    const bytes = base64ToBytes(slice.data);
    const end = offset + bytes.byteLength;
    if (
      slice.offset !== offset
      || (expectedSize !== undefined && slice.totalSize !== expectedSize)
      || end > slice.totalSize
      || (bytes.byteLength === 0 && end < slice.totalSize)
    ) throw new Error("The file changed or ended early while it was copied. Try again.");
    return { bytes, totalSize: slice.totalSize };
  };

  let first: Awaited<ReturnType<typeof readSlice>>;
  try {
    first = await readSlice(0);
  } catch (error) {
    signal.throwIfAborted();
    const dataUrl = await readArtifactPreview({ uri }, pin).catch(() => null);
    if (!dataUrl) throw error;
    return { bytes: dataUrlBytes(dataUrl), fileName };
  }

  const { totalSize } = first;
  let next: Uint8Array | null = first.bytes;
  let offset = 0;
  let canceled = false;
  return {
    fileName,
    totalSize,
    stream: new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (offset >= totalSize) {
          controller.close();
          return;
        }
        const bytes = next ?? (await readSlice(offset, totalSize)).bytes;
        next = null;
        if (canceled) return;
        offset += bytes.byteLength;
        controller.enqueue(bytes);
      },
      cancel: () => {
        canceled = true;
        next = null;
      },
    }, { highWaterMark: 0 }),
  };
}

/**
 * Reads one proof's original file for Copy file, or null where that cannot
 * work: the web client, a proof at its source, one with no stored file, or a
 * chat whose computer is not known.
 *
 * A scout's proof streams from its home, and every other proof from the chat's
 * own computer (`readStoredProof`).
 */
export function useProofFileSource(artifact: ComputerUseArtifactView): ProofFileSource | null {
  const { pin, online, machineRests, computerGone } = useChatRuntimeScope();
  const paneScope = useChatPaneScope();
  const ownProof = paneScope?.kind === "bot" ? paneScope.proof ?? null : undefined;
  if (
    computerGone
    || machineRests
    || !online
    || !canCopyFile()
    || !artifact.uri
    || externalArtifactUrl(artifact.uri)
    || isBrokenArtifact(artifact)
    || (!isImageArtifact(artifact) && !isVideoArtifact(artifact))
  ) return null;
  const extension = /\.[a-z0-9]+$/i.exec(artifact.uri.split(/[?#]/, 1)[0] ?? "")?.[0]
    ?? (isVideoArtifact(artifact) ? ".mp4" : ".png");
  const fileName = mediaFileName(artifact.title, extension);
  if (ownProof !== undefined) {
    return ownProof ? async () => ({ stream: ownProof.stream(artifact), fileName }) : null;
  }
  if (!pin) return null;
  return (signal) => readStoredProof(artifact.uri, fileName, pin, signal);
}
