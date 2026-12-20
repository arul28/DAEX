import Papa from "papaparse";
import { captureError } from "../../../../../shared/sentry/capture";

export type CsvParseRequest = { id: number; text: string; delimiter: string; maxRows: number };
export type CsvParseResponse =
  | { id: number; rows: string[][]; truncated: boolean }
  | { id: number; error: string };
export type CsvParseResult = { rows: string[][]; truncated: boolean };

/**
 * Below this size a parse takes a few milliseconds on the page's thread,
 * which is less than fetching and starting a worker, so small files render on
 * the same tick they arrive.
 */
const INLINE_PARSE_MAX_CHARS = 256 * 1024;

/** Set once a worker fails to start or run; later parses go straight inline. */
let workerUnavailable = false;
let requestSeq = 0;

function parseInline(text: string, delimiter: string, maxRows: number): CsvParseResult {
  const data = Papa.parse<string[]>(text, { delimiter, skipEmptyLines: true }).data;
  return data.length > maxRows ? { rows: data.slice(0, maxRows), truncated: true } : { rows: data, truncated: false };
}

/**
 * The parse of a small input, done now, or null when the input is large
 * enough to belong in a worker. Lets a viewer paint a small table on its
 * first frame instead of flashing a loading state. A parse that throws
 * also returns null, leaving `parseCsv` to report it.
 */
export function parseSmallCsvNow(text: string, delimiter: string, maxRows: number): CsvParseResult | null {
  if (text.length > INLINE_PARSE_MAX_CHARS) return null;
  try {
    return parseInline(text, delimiter, maxRows);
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
async function parseInWorker(text: string, delimiter: string, maxRows: number, signal: AbortSignal): Promise<CsvParseResult> {
  const { default: CsvParseWorker } = await import("./csvParse.worker?worker");
  if (signal.aborted) throw abortError();
  const worker = new CsvParseWorker();
  const id = ++requestSeq;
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
      if (message.id !== id) return;
      finish();
      if ("error" in message) reject(new Error(message.error));
      else resolve({ rows: message.rows, truncated: message.truncated });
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
      worker.postMessage({ id, text, delimiter, maxRows } satisfies CsvParseRequest);
    } catch (error) {
      finish();
      reject(error);
    }
  });
}

/**
 * Parse CSV/TSV text into rows, capped at `maxRows`. Large inputs parse in a
 * worker so the page keeps drawing; if the worker cannot run, the parse falls
 * back to this thread rather than leaving the table waiting. Rejects only with
 * an `AbortError` when `signal` fires.
 */
export async function parseCsv(text: string, delimiter: string, maxRows: number, signal: AbortSignal): Promise<CsvParseResult> {
  if (signal.aborted) throw abortError();
  if (text.length > INLINE_PARSE_MAX_CHARS && canUseWorker()) {
    try {
      return await parseInWorker(text, delimiter, maxRows, signal);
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
  return parseInline(text, delimiter, maxRows);
}
