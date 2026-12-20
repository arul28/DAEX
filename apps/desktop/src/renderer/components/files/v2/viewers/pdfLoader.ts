import type * as PdfjsModule from "pdfjs-dist";
import type { PDFDocumentProxy } from "pdfjs-dist";

/**
 * Lazy pdf.js loader with worker wiring (mirrors the Monaco loader pattern). The
 * worker is set via `workerPort` from a Vite `?worker` import so it resolves to
 * a same-origin worker bundle under Electron CSP. pdf.js renders to a canvas,
 * which is compatible with `object-src 'none'` (no `<embed>`/plugin needed).
 *
 * pdf.js treats a supplied port as ready at once and never watches it, so a
 * worker that fails to start or dies would leave every open waiting forever.
 * The worker's `error` / `messageerror` end the opens waiting on it, and the
 * next open starts a fresh worker; a failed import is not kept either, so one
 * bad load never breaks every later PDF until a restart.
 */
type PdfRuntime = { pdfjs: typeof PdfjsModule; workerFailed: Promise<never> };

let pdfjsInit: Promise<PdfRuntime> | null = null;

function loadPdfRuntime(): Promise<PdfRuntime> {
  if (!pdfjsInit) {
    const init = (async (): Promise<PdfRuntime> => {
      const pdfjs = await import("pdfjs-dist");
      const { default: PdfWorker } = await import("pdfjs-dist/build/pdf.worker.min.mjs?worker");
      const worker = new PdfWorker();
      const workerFailed = new Promise<never>((_, reject) => {
        const fail = (message: string) => {
          if (pdfjsInit === init) pdfjsInit = null;
          worker.terminate();
          reject(new Error(message));
        };
        worker.addEventListener("error", (event) => {
          event.preventDefault();
          fail(event.message ? `The PDF reader stopped: ${event.message}` : "The PDF reader stopped.");
        });
        worker.addEventListener("messageerror", () => fail("The PDF reader sent a reply that could not be read."));
      });
      workerFailed.catch(() => {});
      pdfjs.GlobalWorkerOptions.workerPort = worker;
      return { pdfjs, workerFailed };
    })();
    pdfjsInit = init;
    init.catch(() => {
      if (pdfjsInit === init) pdfjsInit = null;
    });
  }
  return pdfjsInit;
}

export async function loadPdfjs(): Promise<typeof PdfjsModule> {
  return (await loadPdfRuntime()).pdfjs;
}

/**
 * Every document shares the one worker port, and pdf.js refuses to open on a
 * port whose previous document is still being destroyed ("the worker is being
 * destroyed"). Destroys are chained here and each open waits for them, so a
 * fast switch between two PDFs cannot fail.
 */
let pendingDestroys: Promise<void> = Promise.resolve();

export function destroyPdfDocument(doc: PDFDocumentProxy): void {
  pendingDestroys = pendingDestroys.then(() => doc.destroy()).catch(() => {});
}

export async function openPdfDocument(bytes: Uint8Array<ArrayBuffer>): Promise<PDFDocumentProxy> {
  const { pdfjs, workerFailed } = await loadPdfRuntime();
  await pendingDestroys;
  const task = pdfjs.getDocument({ data: bytes });
  try {
    return await Promise.race([task.promise, workerFailed]);
  } catch (error) {
    void task.destroy().catch(() => {});
    throw error;
  }
}
