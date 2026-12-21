import type * as PdfjsModule from "pdfjs-dist";
import type { PDFDocumentProxy, PDFWorker } from "pdfjs-dist";
import { retryableLoad } from "../../../../lib/retryableLoad";
import { captureError } from "../../../../../shared/sentry/capture";
import { attachWorkerErrorHandlers } from "../../../../lib/workerErrors";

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
type PdfRuntime = {
  pdfjs: typeof PdfjsModule;
  pdfWorker: PDFWorker;
  /**
   * Calls `listener` when the worker fails (at once if it already has) and
   * returns the call that stops watching. An open watches only while it is
   * pending, so a healthy worker holds no settled open.
   */
  onWorkerFailed: (listener: (error: Error) => void) => () => void;
};

const runtime = retryableLoad(async (): Promise<PdfRuntime> => {
  const pdfjs = await import("pdfjs-dist");
  const { default: PdfWorker } = await import("pdfjs-dist/build/pdf.worker.min.mjs?worker");
  const worker = new PdfWorker();
  const pdfWorker: PDFWorker = pdfjs.PDFWorker.fromPort({ port: worker });
  const listeners = new Set<(error: Error) => void>();
  let failure: Error | null = null;
  const fail = (message: string) => {
    if (failure) return;
    runtime.forget();
    pdfWorker.destroy();
    worker.terminate();
    failure = new Error(message);
    // Reported here: a worker that dies between opens fails no open to show it.
    captureError(failure, {
      fingerprint: ["files-pdf", "worker-failed"],
      tags: { area: "files_pdf_viewer" },
      level: "warning",
      handled: true,
    });
    for (const listener of listeners) listener(failure);
    listeners.clear();
  };
  attachWorkerErrorHandlers(worker, "The PDF reader", (error, kind) => {
    fail(
      kind === "messageerror"
        ? "The PDF reader sent a reply that could not be read."
        : error.message
          ? `The PDF reader stopped: ${error.message}`
          : "The PDF reader stopped.",
    );
  });
  const onWorkerFailed = (listener: (error: Error) => void) => {
    if (failure) {
      listener(failure);
      return () => {};
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  return { pdfjs, pdfWorker, onWorkerFailed };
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
  const { pdfjs, pdfWorker, onWorkerFailed } = await runtime.get();
  const task = pdfjs.getDocument({ data: bytes, worker: pdfWorker });
  let stopWatching = () => {};
  try {
    return await new Promise<PDFDocumentProxy>((resolve, reject) => {
      stopWatching = onWorkerFailed(reject);
      task.promise.then(resolve, reject);
    });
  } catch (error) {
    void task.destroy().catch(() => {});
    throw error;
  } finally {
    stopWatching();
  }
}
