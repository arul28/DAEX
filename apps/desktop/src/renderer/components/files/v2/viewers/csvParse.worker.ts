/**
 * Parses a CSV/TSV off the page's thread, run as a Vite `?worker` by
 * `csvParse.ts`. One request, one answer, and every failure is an answer:
 * the page must never wait on a parse that died.
 *
 * The bundle is a classic script built strict (see `vite.workerOptions.ts`).
 * Never papaparse's `worker: true`: that builds a blob worker from minified
 * function source, which runs as a sloppy script the minifier did not
 * compile for.
 */
import { parseCsvRows, type CsvParseRequest, type CsvParseResponse } from "./csvRows";

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<CsvParseRequest>) => void) | null;
  postMessage(message: CsvParseResponse): void;
};

scope.onmessage = (event: MessageEvent<CsvParseRequest>) => {
  try {
    scope.postMessage(parseCsvRows(event.data));
  } catch (error) {
    scope.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
