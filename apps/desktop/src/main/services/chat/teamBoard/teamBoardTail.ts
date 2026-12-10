import { createHash } from "node:crypto";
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
 * - A rewritten file (shorter than the offset, or a first line other than
 *   the one the position saw): read as with no offset, and `reset` says the
 *   lines held before no longer apply. The first line catches a rewrite that
 *   grew past the old offset before this read.
 * - A last line with no newline yet is left for a later read, so a line agy
 *   or Claude is still writing is never read torn.
 * - One line longer than `maxBytes` is skipped, so it cannot stop the feed.
 */

/**
 * Where a read of a feed ended: the byte offset, and a short hash of the
 * file's first line (null while that line is not complete yet).
 */
export type FilePosition = { offset: number; head: string | null };

export type JsonlDelta = {
  lines: string[];
  next: FilePosition;
  truncatedBefore: boolean;
  reset: boolean;
};

const NEWLINE = 0x0a;
/** Bytes of a file's first line that its head hash covers. */
const HEAD_BYTES = 256;

function shortHash(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

/** The hash of a file's first line, or of its first `HEAD_BYTES` when that line is longer; null while it is still being written. */
async function headOf(handle: fs.promises.FileHandle, size: number): Promise<string | null> {
  const buffer = Buffer.alloc(Math.min(size, HEAD_BYTES));
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
  const bytes = buffer.subarray(0, bytesRead);
  const newline = bytes.indexOf(NEWLINE);
  if (newline >= 0) return shortHash(bytes.subarray(0, newline));
  return bytesRead >= HEAD_BYTES ? shortHash(bytes) : null;
}

function splitLines(bytes: Buffer): string[] {
  return bytes.toString("utf8").split("\n").filter((line) => line.trim().length > 0);
}

/** Null when the file does not exist. */
export async function readJsonlDelta(
  file: string,
  from: { offset: number; head?: string | null } | null | undefined,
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
    const head = size > 0 ? await headOf(handle, size) : null;
    const fromOffset = from?.offset;
    const hasOffset = typeof fromOffset === "number" && Number.isSafeInteger(fromOffset) && fromOffset >= 0;
    const reset = hasOffset && (fromOffset > size || (from?.head != null && from.head !== head));
    const fromTail = !hasOffset || reset;
    const start = fromTail ? Math.max(0, size - options.initialBytes) : fromOffset;
    const at = (offset: number): FilePosition => ({ offset, head });
    if (start >= size) return { lines: [], next: at(size), truncatedBefore: false, reset };

    // A window that starts inside the file also reads the byte before it, to
    // tell a window that starts on a line (keep it) from one inside a line.
    const readStart = fromTail && start > 0 ? start - 1 : start;
    const end = Math.min(size, start + Math.max(1, fromTail ? options.initialBytes : options.maxBytes));
    const buffer = Buffer.alloc(end - readStart);
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, readStart + filled);
      if (bytesRead <= 0) break;
      filled += bytesRead;
    }
    let body = buffer.subarray(0, filled);
    let bodyStart = readStart;
    if (readStart < start) {
      // Drop through the first newline: the byte before the window when the
      // window starts on a line, else the rest of the line it starts inside.
      const firstNewline = body.indexOf(NEWLINE);
      if (firstNewline < 0) return { lines: [], next: at(readStart + filled), truncatedBefore: true, reset };
      body = body.subarray(firstNewline + 1);
      bodyStart = readStart + firstNewline + 1;
    }
    const lastNewline = body.lastIndexOf(NEWLINE);
    if (lastNewline < 0) {
      // No complete line yet. A line that alone fills the read is skipped.
      const full = filled >= options.maxBytes && !fromTail;
      return { lines: [], next: at(full ? start + filled : bodyStart), truncatedBefore: fromTail && start > 0, reset };
    }
    return {
      lines: splitLines(body.subarray(0, lastNewline)),
      next: at(bodyStart + lastNewline + 1),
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

/**
 * A decoded board cursor: the team it was read for (as a hash, so the cursor
 * carries no team name to redact) and where each feed's read ended.
 */
export type TeamBoardCursor = { team: string; files: Record<string, FilePosition> };

/** A v3 cursor; any other shape, an older cursor included, reads as no cursor (a fresh read). */
export function decodeTeamBoardCursor(cursor: string | null | undefined): TeamBoardCursor | null {
  if (!cursor) return null;
  try {
    const value = JSON.parse(cursor) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const { v, team, files } = value as { v?: unknown; team?: unknown; files?: unknown };
    if (v !== 3 || typeof team !== "string" || !files || typeof files !== "object" || Array.isArray(files)) return null;
    const out: Record<string, FilePosition> = {};
    for (const [key, position] of Object.entries(files)) {
      if (!Array.isArray(position)) continue;
      const [offset, head] = position as unknown[];
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) continue;
      out[key] = { offset, head: typeof head === "string" ? head : null };
    }
    return { team, files: out };
  } catch {
    return null;
  }
}

export function encodeTeamBoardCursor(team: string, files: Record<string, FilePosition>): string {
  const positions = Object.fromEntries(Object.entries(files).map(([key, { offset, head }]) => [key, [offset, head]]));
  return JSON.stringify({ v: 3, team: shortHash(team), files: positions });
}

/**
 * The positions to read on from: the cursor's, when it was read for this
 * team. A chat that starts another team reads that team fresh, from its newest posts.
 */
export function cursorFilesFor(cursor: TeamBoardCursor | null, team: string): Record<string, FilePosition> | null {
  return cursor?.team === shortHash(team) ? cursor.files : null;
}

/**
 * The members a post names, as agy's board/mentions.go reads them (the Claude
 * board reads a message's text the same way): "@" at a word start, then the name
 * (or "<prefix>" for a "<prefix>-<N>" copy), then a non-name rune or the end.
 */
const NAME_RUNE = /[\p{L}\p{Nd}_-]/u;

function namedToken(lowerText: string, lowerName: string): boolean {
  if (!lowerName) return false;
  for (let i = lowerText.indexOf("@"); i >= 0; i = lowerText.indexOf("@", i + 1)) {
    if (i > 0) {
      const before = [...lowerText.slice(Math.max(0, i - 2), i)].pop() ?? "";
      if (NAME_RUNE.test(before)) continue;
    }
    if (!lowerText.startsWith(lowerName, i + 1)) continue;
    const after = i + 1 + lowerName.length;
    if (after >= lowerText.length) return true;
    if (!NAME_RUNE.test(String.fromCodePoint(lowerText.codePointAt(after) ?? 0))) return true;
  }
  return false;
}

function named(lowerText: string, lowerName: string): boolean {
  if (namedToken(lowerText, lowerName)) return true;
  const copy = lowerName.match(/^(.+)-\d+$/);
  return copy ? namedToken(lowerText, copy[1]!) : false;
}

export function boardMentionsOf(text: string, names: readonly string[]): { mentions: string[]; all: boolean } {
  const lower = text.toLowerCase();
  return {
    mentions: names.filter((name) => named(lower, name.toLowerCase())),
    all: named(lower, "all"),
  };
}

/** A trimmed string field of a JSON record; "" for anything else. */
export function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** A string field of a JSON record, trimmed and clipped to `limit` characters; "" for anything else. */
export function textField(value: unknown, limit: number): string {
  return typeof value === "string" ? clipText(value, limit) : "";
}
