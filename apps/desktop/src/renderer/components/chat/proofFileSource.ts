import type { ComputerUseArtifactView } from "../../../shared/types";
import { BRAND } from "../../../shared/brand";
import { canCopyFile, type CopyFileSource } from "../files/v2/fileTransfer";
import { dataUrlBytes, mediaFileName } from "../ui/MediaLightbox";
import { useChatPaneScope } from "./agentChatApi";
import { withChatPin } from "./chatMachinePin";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { externalArtifactUrl, isBrokenArtifact, isImageArtifact, isVideoArtifact } from "./useArtifactPreview";

export type ProofFileSource = (signal: AbortSignal) => Promise<CopyFileSource>;

/**
 * Reads one proof's original file for Copy file, or null where that cannot
 * work: the web client, a proof at its source, one with no stored file, or a
 * chat whose computer is not known.
 *
 * A scout's proof streams from its home. Every other proof comes from the
 * bounded preview read on the chat's own computer, which refuses a file over
 * 10 MB; the page cannot read main's media server, so a longer recording can
 * only be downloaded.
 */
export function useProofFileSource(artifact: ComputerUseArtifactView): ProofFileSource | null {
  const { pin } = useChatRuntimeScope();
  const paneScope = useChatPaneScope();
  const ownProof = paneScope?.kind === "bot" ? paneScope.proof ?? null : undefined;
  if (
    !canCopyFile()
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
  return async () => {
    const dataUrl = await withChatPin(pin, (chatPin) =>
      window.ade.computerUse.readArtifactPreview({ uri: artifact.uri }, chatPin));
    if (!dataUrl) {
      throw new Error(`${BRAND.NAME} couldn't read this file to copy it. A file over 10 MB can only be downloaded.`);
    }
    return { bytes: dataUrlBytes(dataUrl), fileName };
  };
}
