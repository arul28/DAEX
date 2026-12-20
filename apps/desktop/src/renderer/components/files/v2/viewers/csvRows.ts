import Papa from "papaparse";

export type CsvParseResult = { rows: string[][]; truncated: boolean };
export type CsvParseRequest = {
  text: string;
  delimiter: string;
  maxRows: number;
  /** The text stops at a byte cap, so its last row may be cut short. */
  cutAtCap?: boolean;
};
export type CsvParseResponse = CsvParseResult | { error: string };

/** Rows of CSV/TSV text, capped at `maxRows`. Shared by the page and the parse worker. */
export function parseCsvRows({ text, delimiter, maxRows, cutAtCap }: CsvParseRequest): CsvParseResult {
  const { data, errors } = Papa.parse<string[]>(text, { delimiter, skipEmptyLines: true });
  // A cap that falls inside a quoted field leaves that quote open: the last
  // row then runs to the cut and is a fragment, not a record.
  if (cutAtCap && errors.some((error) => error.code === "MissingQuotes")) data.pop();
  return data.length > maxRows ? { rows: data.slice(0, maxRows), truncated: true } : { rows: data, truncated: false };
}
