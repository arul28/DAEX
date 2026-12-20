/**
 * Parses a CSV/TSV off the page's thread, run as a Vite `?worker` by
 * `csvParse.ts`. One request, one answer, and every failure is an answer:
 * the page must never wait on a parse that died.
 *
 * This is a bundled module worker on purpose. papaparse's own `worker: true`
 * builds a blob worker from its function's source text, and the production
 * minifier rewrites that source for strict mode while the blob runs it as a
 * sloppy classic script, so the worker threw on its first message and the
 * table waited forever.
 */
import Papa from "papaparse";
import type { CsvParseRequest, CsvParseResponse } from "./csvParse";

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<CsvParseRequest>) => void) | null;
  postMessage(message: CsvParseResponse): void;
};

scope.onmessage = (event: MessageEvent<CsvParseRequest>) => {
  const { id, text, delimiter, maxRows } = event.data;
  try {
    const result = Papa.parse<string[]>(text, { delimiter, skipEmptyLines: true });
    const data = result.data;
    const truncated = data.length > maxRows;
    scope.postMessage({ id, rows: truncated ? data.slice(0, maxRows) : data, truncated });
  } catch (error) {
    scope.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
};
