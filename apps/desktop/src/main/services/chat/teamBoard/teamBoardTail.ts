import fs from "node:fs";

/**
 * Reads the complete lines an append-only JSONL file gained since a byte
 * offset (the Team Board's feeds: Antigravity's `board.jsonl`, Claude
 * transcripts). The caller keeps the returned offset, so each read costs only
 * what the file gained, at most `maxBytes`.
 *
 * - No offset: the newest `initialBytes`, from the first line that starts
 *   inside that window; `truncatedBefore` says older lines exist.
 * - An offset past the end (the file was rewritten shorter): read as with no
 *   offset, and `reset` says the lines held before no longer apply.
 * - A last line with no newline yet is left for a later read, so a line agy
 *   or Claude is still writing is never read torn.
 * - One line longer than `maxBytes` is skipped, so it cannot stop the feed.
 */

export type JsonlDelta = {
  lines: string[];
  nextOffset: number;
  truncatedBefore: boolean;
  reset: boolean;
};

const NEWLINE = 0x0a;

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function splitLines(bytes: Buffer): string[] {
  return bytes.toString("utf8").split("\n").filter((line) => line.trim().length > 0);
}

/** Null when the file does not exist. */
export async function readJsonlDelta(
  file: string,
  fromOffset: number | null | undefined,
  options: { initialBytes: number; maxBytes: number },
): Promise<JsonlDelta | null> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(file, "r");
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  try {
    const { size } = await handle.stat();
    const hasOffset = typeof fromOffset === "number" && Number.isSafeInteger(fromOffset) && fromOffset >= 0;
    const reset = hasOffset && fromOffset > size;
    const fromTail = !hasOffset || reset;
    const start = fromTail ? Math.max(0, size - options.initialBytes) : fromOffset;
    if (start >= size) return { lines: [], nextOffset: size, truncatedBefore: false, reset };

    const end = Math.min(size, start + Math.max(1, fromTail ? options.initialBytes : options.maxBytes));
    const buffer = Buffer.alloc(end - start);
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, start + filled);
      if (bytesRead <= 0) break;
      filled += bytesRead;
    }
    let body = buffer.subarray(0, filled);
    let bodyStart = start;
    if (fromTail && start > 0) {
      // The window starts inside a line: drop up to the first newline.
      const firstNewline = body.indexOf(NEWLINE);
      if (firstNewline < 0) return { lines: [], nextOffset: start + filled, truncatedBefore: true, reset };
      body = body.subarray(firstNewline + 1);
      bodyStart = start + firstNewline + 1;
    }
    const lastNewline = body.lastIndexOf(NEWLINE);
    if (lastNewline < 0) {
      // No complete line yet. A line that alone fills the read is skipped.
      const full = filled >= options.maxBytes && !fromTail;
      return { lines: [], nextOffset: full ? start + filled : bodyStart, truncatedBefore: fromTail && start > 0, reset };
    }
    return {
      lines: splitLines(body.subarray(0, lastNewline)),
      nextOffset: bodyStart + lastNewline + 1,
      truncatedBefore: fromTail && start > 0,
      reset,
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Reads at most `maxBytes` of a small JSON file; null when missing, too large or not an object. */
export async function readSmallJsonObject(file: string, maxBytes: number): Promise<Record<string, unknown> | null> {
  try {
    const stat = await fs.promises.stat(file);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const value = JSON.parse(await fs.promises.readFile(file, "utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    // Missing, or caught mid-rewrite: the next poll reads it again.
    return null;
  }
}

/** The per-file offsets a Team Board cursor carries. Unknown shapes read as no cursor. */
export function decodeTeamBoardCursor(cursor: string | null | undefined): Record<string, number> | null {
  if (!cursor) return null;
  try {
    const value = JSON.parse(cursor) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const files = (value as { v?: unknown; files?: unknown }).files;
    if ((value as { v?: unknown }).v !== 1 || !files || typeof files !== "object" || Array.isArray(files)) return null;
    const out: Record<string, number> = {};
    for (const [key, offset] of Object.entries(files)) {
      if (typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0) out[key] = offset;
    }
    return out;
  } catch {
    return null;
  }
}

export function encodeTeamBoardCursor(files: Record<string, number>): string {
  return JSON.stringify({ v: 1, files });
}

export function textField(value: unknown, limit: number): string {
  if (typeof value !== "string") return "";
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}
