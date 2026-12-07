import fs from "node:fs";

const STREAM_YIELD_LINE_INTERVAL = 1_024;
const STREAM_YIELD_BUDGET_MS = 8;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Stream a UTF-8 line-delimited text file in 64 KB chunks without `node:readline`,
 * stripping optional trailing `\r` and yielding periodically to keep the brain
 * event loop responsive. Stops early and returns `true` as soon as `onLine`
 * returns `true`; otherwise returns `false`.
 */
export async function scanTextLinesAsync(
  filePath: string,
  onLine: (line: string) => boolean,
): Promise<boolean> {
  let linesSinceYield = 0;
  let lastYieldAt = Date.now();
  const stream = fs.createReadStream(filePath, { encoding: "utf8", highWaterMark: 64 * 1024 });
  let carry = "";
  try {
    for await (const chunk of stream) {
      const data = carry + (typeof chunk === "string" ? chunk : chunk.toString("utf8"));
      let start = 0;
      let newlineIndex = data.indexOf("\n", start);
      while (newlineIndex !== -1) {
        const lineEnd = newlineIndex > start && data.charCodeAt(newlineIndex - 1) === 13
          ? newlineIndex - 1
          : newlineIndex;
        if (onLine(data.slice(start, lineEnd))) return true;
        start = newlineIndex + 1;
        linesSinceYield += 1;
        if (linesSinceYield >= STREAM_YIELD_LINE_INTERVAL) {
          linesSinceYield = 0;
          const now = Date.now();
          if (now - lastYieldAt >= STREAM_YIELD_BUDGET_MS) {
            await yieldToEventLoop();
            lastYieldAt = Date.now();
          }
        }
        newlineIndex = data.indexOf("\n", start);
      }
      carry = data.slice(start);
    }
    if (carry.length > 0) {
      const finalLine = carry.endsWith("\r") ? carry.slice(0, -1) : carry;
      if (onLine(finalLine)) return true;
    }
    return false;
  } finally {
    stream.destroy();
  }
}
