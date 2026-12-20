import { isUtf8 } from "node:buffer";
import type { FileTextDecoding } from "../../../shared/types";

/**
 * The byte-order mark a UTF-16 text file starts with, if any. Windows
 * PowerShell 5.1's `>` and `Out-File` write UTF-16LE by default, so such a
 * file is ordinary text there, though its NUL bytes look binary to a sniff.
 */
export function utf16ByteOrder(bytes: Uint8Array): "utf-16le" | "utf-16be" | null {
  if (bytes.length < 2) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  return null;
}

function decodeWith(label: string, bytes: Uint8Array): string | null {
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    // A runtime built without that encoding.
    return null;
  }
}

function decodeUtf16(bytes: Buffer, order: "utf-16le" | "utf-16be"): string {
  if (order === "utf-16le") return new TextDecoder("utf-16le").decode(bytes);
  const direct = decodeWith("utf-16be", bytes);
  if (direct !== null) return direct;
  const even = Buffer.from(bytes.subarray(0, bytes.length - (bytes.length % 2)));
  return new TextDecoder("utf-16le").decode(even.swap16());
}

/**
 * Text for the editor, decoded the way the file was written.
 *
 * UTF-8 (the common case, checked natively) is returned as-is. Anything else
 * used to be read as UTF-8 regardless: a Windows-1252 CSV's accented letters
 * became U+FFFD, the tab stayed editable, and one save wrote the replacement
 * characters into the file for good. Now such text is decoded faithfully and
 * marked with `textDecoding`, which keeps every editor read-only for it, since
 * writing it back as UTF-8 would change bytes the person never touched.
 *
 * Bytes that are mostly UTF-8 (they hold valid multi-byte characters) with a
 * few damaged ones stay a UTF-8 reading, still read-only; text with no valid
 * multi-byte character at all is legacy single-byte text, read as
 * Windows-1252 (a superset of Latin-1 for display).
 */
export function decodeEditorText(bytes: Buffer): { text: string; textDecoding?: FileTextDecoding } {
  const order = utf16ByteOrder(bytes);
  if (order) return { text: decodeUtf16(bytes, order), textDecoding: order };
  if (isUtf8(bytes)) return { text: bytes.toString("utf8") };
  const utf8 = bytes.toString("utf8");
  if (/[^\x00-\x7F�]/.test(utf8)) return { text: utf8, textDecoding: "utf-8-lossy" };
  return { text: decodeWith("windows-1252", bytes) ?? bytes.toString("latin1"), textDecoding: "windows-1252" };
}
