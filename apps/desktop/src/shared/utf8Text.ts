import { cutTextAtCodePoint, tailTextAtCodePoint } from "./codePointText";

/** Take the longest prefix or suffix that fits without decoding a partial character. */
export function sliceUtf8(value: string, maxBytes: number, side: "start" | "end"): string {
  if (maxBytes <= 0) return "";
  const take = side === "start" ? cutTextAtCodePoint : tailTextAtCodePoint;
  // A UTF-16 code unit costs at least one byte. Only measure the preview,
  // even when the original command output is many megabytes long.
  let high = Math.min(value.length, maxBytes);
  const candidate = take(value, high);
  if (Buffer.byteLength(candidate, "utf8") <= maxBytes) return candidate;

  let low = 0;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(take(value, mid), "utf8") <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return take(value, low);
}
