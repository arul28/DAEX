import { captureError } from "../../../../../shared/sentry/capture";
import { parseCsvRows, type CsvParseRequest, type CsvParseResponse, type CsvParseResult } from "./csvRows";

export type { CsvParseResult } from "./csvRows";

/**
 * Below this size a parse takes a few milliseconds on the page's thread,
 * which is less than fetching and starting a worker, so small files render on
 * the same tick they arrive.
 */
const INLINE_PARSE_MAX_CHARS = 256 * 1024;

/**
 * Set once a worker fails to load or run; later parses go straight inline.
 * A posted error counts: papaparse reports bad CSV in its result rather than
 * throwing, so an error from the worker means the worker itself is broken.
 */
let workerUnavailable = false;

/**
 * The parse of a small input, done now, or null when the input is large
 * enough to belong in a worker. Lets a viewer paint a small table on its
 * first frame instead of flashing a loading state. A parse that throws
 * also returns null, leaving `parseCsv` to report it.
 */
export function parseSmallCsvNow(text: string, delimiter: string, maxRows: number): CsvParseResult | null {
  if (text.length > INLINE_PARSE_MAX_CHARS) return null;
  try {
    return parseCsvRows({ text, delimiter, maxRows });
  } catch {
    return null;
  }
}

function abortError(): DOMException {
  return new DOMException("The CSV parse was cancelled.", "AbortError");
}

function canUseWorker(): boolean {
  return !workerUnavailable && import.meta.env.MODE !== "test" && typeof Worker !== "undefined";
}

/**
 * One worker per parse, terminated as soon as it answers or the parse is
 * cancelled, so switching away from a large file stops its CPU at once and an
 * idle viewer holds no worker. Every outcome settles the promise: an answer,
 * a posted error, a worker that fails to load (`error`), or a reply that
 * cannot be read (`messageerror`).
 */
async function parseInWorker(request: CsvParseRequest, signal: AbortSignal): Promise<CsvParseResult> {
  const { default: CsvParseWorker } = await import("./csvParse.worker?worker");
  if (signal.aborted) throw abortError();
  const worker = new CsvParseWorker();
  return new Promise<CsvParseResult>((resolve, reject) => {
    const finish = () => {
      signal.removeEventListener("abort", onAbort);
      worker.terminate();
    };
    const onAbort = () => {
      finish();
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    worker.onmessage = (event: MessageEvent<CsvParseResponse>) => {
      const message = event.data;
      finish();
      if ("error" in message) reject(new Error(message.error));
      else resolve(message);
    };
    worker.onerror = (event: ErrorEvent) => {
      event.preventDefault();
      finish();
      reject(event.error ?? new Error(event.message || "The CSV worker failed to start."));
    };
    worker.onmessageerror = () => {
      finish();
      reject(new Error("The CSV worker's reply could not be read."));
    };
    try {
      worker.postMessage(request);
    } catch (error) {
      finish();
      reject(error);
    }
  });
}

/**
 * Parse CSV/TSV text into rows, capped at `maxRows`. Large inputs parse in a
 * worker so the page keeps drawing; if the worker fails in any way, the parse
 * falls back to this thread rather than leaving the table waiting. Rejects
 * with an `AbortError` when `signal` fires, or with the error of an inline
 * parse that throws.
 */
export async function parseCsv(request: CsvParseRequest, signal: AbortSignal): Promise<CsvParseResult> {
  if (signal.aborted) throw abortError();
  if (request.text.length > INLINE_PARSE_MAX_CHARS && canUseWorker()) {
    try {
      return await parseInWorker(request, signal);
    } catch (error) {
      if (signal.aborted) throw abortError();
      workerUnavailable = true;
      captureError(error, {
        fingerprint: ["files-csv-viewer", "worker-parse"],
        tags: { area: "files_csv_viewer" },
        level: "warning",
        handled: true,
      });
    }
  }
  return parseCsvRows(request);
}
