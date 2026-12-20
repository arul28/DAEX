import type * as PdfjsModule from "pdfjs-dist";
import type { PDFDocumentProxy, PDFWorker } from "pdfjs-dist";
import { retryableLoad } from "../../../../lib/retryableLoad";
import { captureError } from "../../../../../shared/sentry/capture";

/**
 * Lazy pdf.js loader with worker wiring (mirrors the Monaco loader pattern).
 * The worker is a Vite `?worker` bundle, so it resolves to a same-origin script
 * under Electron CSP. pdf.js renders to a canvas, which is compatible with
 * `object-src 'none'` (no `<embed>`/plugin needed).
 *
 * The loader owns the one `PDFWorker` every document uses. Left to pdf.js,
 * documents share a worker wrapper that the first one closed tears down, which
 * breaks any other document still opening ("the worker is being destroyed").
 *
 * pdf.js treats a supplied port as ready at once and never watches it, so a
 * worker that fails to start or dies would leave every open waiting forever.
 * The worker's `error` / `messageerror` end the opens waiting on it, and the
 * next open starts a fresh worker; a failed import is not kept either.
 */
type PdfRuntime = { pdfjs: typeof PdfjsModule; pdfWorker: PDFWorker; workerFailed: Promise<never> };

const runtime = retryableLoad(async (): Promise<PdfRuntime> => {
  const pdfjs = await import("pdfjs-dist");
  const { default: PdfWorker } = await import("pdfjs-dist/build/pdf.worker.min.mjs?worker");
  const worker = new PdfWorker();
  const pdfWorker: PDFWorker = pdfjs.PDFWorker.fromPort({ port: worker });
  const workerFailed = new Promise<never>((_, reject) => {
    let failed = false;
    const fail = (message: string) => {
      if (failed) return;
      failed = true;
      runtime.forget();
      pdfWorker.destroy();
      worker.terminate();
      const error = new Error(message);
      // Reported here: a worker that dies between opens fails no open to show it.
      captureError(error, {
        fingerprint: ["files-pdf", "worker-failed"],
        tags: { area: "files_pdf_viewer" },
        level: "warning",
        handled: true,
      });
      reject(error);
    };
    worker.addEventListener("error", (event) => {
      event.preventDefault();
      fail(event.message ? `The PDF reader stopped: ${event.message}` : "The PDF reader stopped.");
    });
    worker.addEventListener("messageerror", () => fail("The PDF reader sent a reply that could not be read."));
  });
  workerFailed.catch(() => {});
  return { pdfjs, pdfWorker, workerFailed };
});

/** Start loading pdf.js now, so a later open does not wait for it. */
export function preloadPdfjs(): void {
  void runtime.get().catch(() => {});
}

/** Close a document; the worker stays up for the next one. */
export function destroyPdfDocument(doc: PDFDocumentProxy): void {
  void doc.destroy().catch(() => {});
}

export async function openPdfDocument(bytes: Uint8Array<ArrayBuffer>): Promise<PDFDocumentProxy> {
  const { pdfjs, pdfWorker, workerFailed } = await runtime.get();
  const task = pdfjs.getDocument({ data: bytes, worker: pdfWorker });
  try {
    return await Promise.race([task.promise, workerFailed]);
  } catch (error) {
    void task.destroy().catch(() => {});
    throw error;
  }
}
