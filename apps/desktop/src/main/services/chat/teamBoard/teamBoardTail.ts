import fs from "node:fs";

import { clipText, isEnoentError } from "../../shared/utils";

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
    // A path whose folder is a file (ENOTDIR) is as missing as one that is not there.
    if (isEnoentError(error) || (error as NodeJS.ErrnoException | null)?.code === "ENOTDIR") return null;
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

/** A file's size and mtime; null when it cannot be read. */
async function fileSignature(file: string): Promise<string | null> {
  try {
    const stat = await fs.promises.stat(file);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return null;
  }
}

/**
 * A value derived from a file, kept until the file's signature (by default
 * its size and mtime) moves. The board is polled every 2 s while open;
 * rosters, plans, task files and a member's state change far less often.
 * A null value (a read that failed, a log busy for the moment) is not kept,
 * so the next poll reads again.
 */
export function createFileCache<T>(options: {
  limit?: number;
  signature?: (file: string) => Promise<string | null>;
} = {}) {
  const limit = options.limit ?? 512;
  const signatureOf = options.signature ?? fileSignature;
  const entries = new Map<string, { signature: string; value: T }>();
  return async (file: string, read: () => Promise<T | null>, missing: T): Promise<T> => {
    const signature = await signatureOf(file);
    if (signature == null) {
      entries.delete(file);
      return missing;
    }
    const hit = entries.get(file);
    if (hit?.signature === signature) return hit.value;
    const value = await read();
    entries.delete(file);
    if (value == null) return missing;
    entries.set(file, { signature, value });
    if (entries.size > limit) entries.delete(entries.keys().next().value!);
    return value;
  };
}

const jsonCache = createFileCache<Record<string, unknown> | null>();

/** `readSmallJsonObject`, read again only after the file changed. */
export function readSmallJsonObjectCached(file: string, maxBytes: number): Promise<Record<string, unknown> | null> {
  return jsonCache(file, () => readSmallJsonObject(file, maxBytes), null);
}

/** A decoded board cursor: the team it was read for, and each feed's byte offset. */
export type TeamBoardCursor = { team: string; files: Record<string, number> };

/** A v2 cursor; any other shape, a v1 cursor included, reads as no cursor (a fresh read). */
export function decodeTeamBoardCursor(cursor: string | null | undefined): TeamBoardCursor | null {
  if (!cursor) return null;
  try {
    const value = JSON.parse(cursor) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const { v, team, files } = value as { v?: unknown; team?: unknown; files?: unknown };
    if (v !== 2 || typeof team !== "string" || !files || typeof files !== "object" || Array.isArray(files)) return null;
    const out: Record<string, number> = {};
    for (const [key, offset] of Object.entries(files)) {
      if (typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0) out[key] = offset;
    }
    return { team, files: out };
  } catch {
    return null;
  }
}

export function encodeTeamBoardCursor(team: string, files: Record<string, number>): string {
  return JSON.stringify({ v: 2, team, files });
}

/**
 * The offsets to read on from: the cursor's, when it was read for this team.
 * A chat that starts another team reads that team fresh, from its newest posts.
 */
export function cursorOffsetsFor(cursor: TeamBoardCursor | null, team: string): Record<string, number> | null {
  return cursor?.team === team ? cursor.files : null;
}

/** A trimmed string field of a JSON record; "" for anything else. */
export function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** A string field of a JSON record, trimmed and clipped to `limit` characters; "" for anything else. */
export function textField(value: unknown, limit: number): string {
  return typeof value === "string" ? clipText(value, limit) : "";
}
