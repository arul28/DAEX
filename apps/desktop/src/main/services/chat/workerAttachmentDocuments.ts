import { MAX_PROVIDER_INLINE_FILE_BYTES } from "../../../shared/chatAttachmentLimits";
import { FileTooLargeError, readFileWithinRootSecure } from "../shared/utils";
import { attachmentUnavailableText, decideMediaInline, newInlineMediaBudget } from "./attachmentInlineGuard";
import type { DroidSdkPdfDocument } from "./droidSdkProtocol";
import { countPdfPages, isPdfBytes } from "./claudeInlineDocument";
import { mediaAttachmentPathHint } from "../../../shared/attachmentMedia";

const PDF = { type: "application/pdf", kind: "pdf" } as const;

/**
 * Reads PDFs for a worker whose SDK takes base64 `application/pdf` documents
 * (Droid's `files`). The main process already checked them against the
 * session's retained budget; here each is held to the inline limits once
 * more, from the bytes the worker actually sends. A PDF that cannot be read,
 * is not a PDF, or does not fit becomes a path hint in `omittedHints`, and
 * `failures` says why for the worker's log.
 */
export function materializeWorkerPdfDocuments(
  documents: readonly DroidSdkPdfDocument[] | undefined,
): {
  documents: Array<{ data: string; mediaType: "application/pdf" }>;
  omittedHints: string[];
  failures: Array<{ path: string; error: string }>;
} {
  const out: Array<{ data: string; mediaType: "application/pdf" }> = [];
  const omittedHints: string[] = [];
  const failures: Array<{ path: string; error: string }> = [];
  const budget = newInlineMediaBudget();
  for (const document of documents ?? []) {
    let bytes: Buffer;
    try {
      bytes = readFileWithinRootSecure(document.rootPath, document.path, { maxBytes: MAX_PROVIDER_INLINE_FILE_BYTES });
    } catch (error) {
      if (error instanceof FileTooLargeError) {
        const tooLarge = decideMediaInline({ agentPath: document.path, media: PDF, byteLength: error.size, bytes: null, budget });
        if (!tooLarge.inline) omittedHints.push(tooLarge.hint);
      } else {
        omittedHints.push(attachmentUnavailableText(document.path));
        failures.push({ path: document.path, error: error instanceof Error ? error.message : String(error) });
      }
      continue;
    }
    // The file was counted when the main process checked it; one that changed
    // since could carry pages the chat's budget never saw.
    if (isPdfBytes(bytes) && countPdfPages(bytes) !== document.pages) {
      omittedHints.push(mediaAttachmentPathHint(document.path, PDF.type, "it changed after it was checked"));
      continue;
    }
    const decision = decideMediaInline({ agentPath: document.path, media: PDF, byteLength: bytes.byteLength, bytes, budget });
    if (!decision.inline) {
      omittedHints.push(decision.hint);
      continue;
    }
    out.push({ data: bytes.toString("base64"), mediaType: "application/pdf" });
  }
  return { documents: out, omittedHints, failures };
}
