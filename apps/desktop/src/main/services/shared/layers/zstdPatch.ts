import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

import { retryWindowsSyncLock } from "./layerFileIo";
import { normalizeSafeLayerRelativePath } from "./layerVerifier";

/**
 * Fast-layer archive codec: `zstd` full archives and dictionary delta patches
 * (`zstd --patch-from=<base.tar>`) plus a strict, minimal POSIX tar reader.
 *
 * Pure Node built-ins only (`node:zlib` zstd, `node:crypto`, `node:fs`): zero
 * external `zstd` or `tar` binaries, so `@daex-dev/updater` can reuse it.
 *
 * Tar safety: only regular files and directories are accepted. Symlinks, hard
 * links, device nodes, FIFOs, absolute paths, `..`, backslashes, drive
 * prefixes and duplicate paths are refused, and entry count plus byte totals
 * are capped before a single byte is written.
 */

export const DEFAULT_ZSTD_WINDOW_LOG_MAX = 31;
export const DEFAULT_MAX_TAR_BYTES = 768 * 1024 * 1024;
export const DEFAULT_MAX_TAR_ENTRY_BYTES = 256 * 1024 * 1024;
export const DEFAULT_MAX_TAR_ENTRIES = 50_000;
const TAR_BLOCK = 512;
const MAX_PAX_HEADER_BYTES = 64 * 1024;

export type TarLimits = {
  maxTotalBytes?: number;
  maxEntryBytes?: number;
  maxEntries?: number;
};

export type TarEntry = {
  /** Normalized forward-slash relative path. */
  path: string;
  type: "file" | "directory";
  /** POSIX mode bits from the header (permission bits only). */
  mode: number;
  /** Offset of the file data inside the tar buffer. */
  dataOffset: number;
  size: number;
};

export type TarRefusalReason =
  | "symlink_refused"
  | "hardlink_refused"
  | "device_refused"
  | "unsupported_entry"
  | "path_traversal_refused"
  | "duplicate_entry"
  | "entry_too_large"
  | "archive_too_large"
  | "too_many_entries"
  | "corrupt_archive";

export class TarRefusedError extends Error {
  readonly reason: TarRefusalReason;
  constructor(reason: TarRefusalReason, message: string) {
    super(message);
    this.name = "TarRefusedError";
    this.reason = reason;
  }
}

export class ZstdUnavailableError extends Error {
  constructor() {
    super("node:zlib zstd with dictionary support is unavailable in this runtime.");
    this.name = "ZstdUnavailableError";
  }
}

export function sha256Hex(bytes: Buffer | Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

/** True when this runtime exposes `node:zlib` zstd (Node >= 24.6 for dictionaries). */
export function isZstdAvailable(): boolean {
  return typeof (zlib as { zstdDecompressSync?: unknown }).zstdDecompressSync === "function"
    && typeof zlib.constants?.ZSTD_d_windowLogMax === "number";
}

/**
 * Decompresses a full `.tar.zst` archive, or a dictionary delta patch when
 * `dictionary` (the uncompressed base tar) is given. Output is capped at
 * `maxOutputBytes`; a wrong base dictionary fails with zstd corruption.
 */
export function zstdDecompress(
  compressed: Buffer,
  options: { dictionary?: Buffer | null; maxOutputBytes?: number; windowLogMax?: number } = {},
): Buffer {
  if (!isZstdAvailable()) throw new ZstdUnavailableError();
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_TAR_BYTES;
  return zlib.zstdDecompressSync(compressed, {
    maxOutputLength: maxOutputBytes,
    params: { [zlib.constants.ZSTD_d_windowLogMax]: options.windowLogMax ?? DEFAULT_ZSTD_WINDOW_LOG_MAX },
    ...(options.dictionary ? { dictionary: options.dictionary } : {}),
  });
}

/**
 * Builds a `zstd` frame. With `dictionary` (the previous release's tar) this is
 * the client-compatible equivalent of `zstd --patch-from`. Exposed for CI
 * builders and contract tests; clients only decompress.
 */
export function zstdCompress(
  input: Buffer,
  options: { dictionary?: Buffer | null; level?: number; windowLog?: number } = {},
): Buffer {
  if (!isZstdAvailable()) throw new ZstdUnavailableError();
  const windowLog = options.windowLog
    ?? Math.min(DEFAULT_ZSTD_WINDOW_LOG_MAX, Math.max(20, Math.ceil(Math.log2(Math.max(input.length, options.dictionary?.length ?? 0, 1))) + 1));
  return zlib.zstdCompressSync(input, {
    params: {
      [zlib.constants.ZSTD_c_compressionLevel]: options.level ?? 19,
      [zlib.constants.ZSTD_c_windowLog]: windowLog,
      [zlib.constants.ZSTD_c_enableLongDistanceMatching]: 1,
      // A content checksum lets a wrong base dictionary fail loudly on decode;
      // callers still verify the rebuilt tar's signed SHA-256.
      [zlib.constants.ZSTD_c_checksumFlag]: 1,
    },
    ...(options.dictionary ? { dictionary: options.dictionary } : {}),
  });
}

function readNulTerminated(block: Buffer, start: number, length: number): string {
  const slice = block.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString("utf8");
}

function parseOctal(block: Buffer, start: number, length: number): number | null {
  const field = block.subarray(start, start + length);
  // Base-256 (high bit set) encodes sizes > 8 GiB; never legitimate for layers.
  if (field[0] !== undefined && (field[0] & 0x80) !== 0) return null;
  const text = field.toString("ascii").replace(/\0.*$/s, "").trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) return null;
  const value = Number.parseInt(text, 8);
  return Number.isSafeInteger(value) ? value : null;
}

function headerChecksumValid(block: Buffer): boolean {
  const stored = parseOctal(block, 148, 8);
  if (stored === null) return false;
  let sum = 0;
  for (let i = 0; i < TAR_BLOCK; i += 1) {
    sum += i >= 148 && i < 156 ? 0x20 : block[i]!;
  }
  return sum === stored;
}

function isZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function parsePaxPath(data: Buffer): string | null {
  let offset = 0;
  let pathValue: string | null = null;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const recordLength = Number.parseInt(data.subarray(offset, space).toString("ascii"), 10);
    if (!Number.isSafeInteger(recordLength) || recordLength <= 0 || offset + recordLength > data.length) {
      throw new TarRefusedError("corrupt_archive", "Malformed PAX extended header.");
    }
    const record = data.subarray(space + 1, offset + recordLength - 1).toString("utf8");
    const eq = record.indexOf("=");
    if (eq > 0) {
      const key = record.slice(0, eq);
      const value = record.slice(eq + 1);
      if (key === "path") pathValue = value;
      if (key === "linkpath" && value) {
        throw new TarRefusedError("symlink_refused", "PAX linkpath refused in layer archive.");
      }
    }
    offset += recordLength;
  }
  return pathValue;
}

function normalizeTarPath(rawPath: string): { path: string; isDir: boolean } {
  let candidate = rawPath;
  if (candidate.startsWith("./")) candidate = candidate.slice(2);
  const isDir = candidate.endsWith("/");
  if (isDir) candidate = candidate.replace(/\/+$/, "");
  if (candidate === "" || candidate === ".") return { path: "", isDir: true };
  const normalized = normalizeSafeLayerRelativePath(candidate);
  if (!normalized) {
    throw new TarRefusedError("path_traversal_refused", "Unsafe path refused in layer archive.");
  }
  return { path: normalized, isDir };
}

/**
 * Parses and validates every tar header without writing anything. Throws
 * `TarRefusedError` on the first unsafe or malformed entry.
 */
export function parseTarArchive(tar: Buffer, limits: TarLimits = {}): TarEntry[] {
  const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_MAX_TAR_BYTES;
  const maxEntryBytes = limits.maxEntryBytes ?? DEFAULT_MAX_TAR_ENTRY_BYTES;
  const maxEntries = limits.maxEntries ?? DEFAULT_MAX_TAR_ENTRIES;
  if (tar.length > maxTotalBytes + TAR_BLOCK * 4) {
    throw new TarRefusedError("archive_too_large", "Layer archive exceeds the byte cap.");
  }
  const entries: TarEntry[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  let offset = 0;
  let pendingPath: string | null = null;
  while (offset + TAR_BLOCK <= tar.length) {
    const block = tar.subarray(offset, offset + TAR_BLOCK);
    if (isZeroBlock(block)) break;
    if (!headerChecksumValid(block)) {
      throw new TarRefusedError("corrupt_archive", "Tar header checksum mismatch.");
    }
    const size = parseOctal(block, 124, 12);
    if (size === null) throw new TarRefusedError("corrupt_archive", "Invalid tar entry size.");
    const typeflag = String.fromCharCode(block[156] ?? 0);
    const dataOffset = offset + TAR_BLOCK;
    const paddedSize = Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
    if (dataOffset + size > tar.length) {
      throw new TarRefusedError("corrupt_archive", "Tar entry data runs past the archive end.");
    }
    offset = dataOffset + paddedSize;

    if (typeflag === "x" || typeflag === "L") {
      if (size > MAX_PAX_HEADER_BYTES) throw new TarRefusedError("corrupt_archive", "Extended header too large.");
      const data = tar.subarray(dataOffset, dataOffset + size);
      pendingPath = typeflag === "x" ? parsePaxPath(data) ?? pendingPath : readNulTerminated(data, 0, data.length);
      continue;
    }
    if (typeflag === "g") continue;
    if (typeflag === "2") throw new TarRefusedError("symlink_refused", "Symlink refused in layer archive.");
    if (typeflag === "1") throw new TarRefusedError("hardlink_refused", "Hard link refused in layer archive.");
    if (typeflag === "3" || typeflag === "4" || typeflag === "6") {
      throw new TarRefusedError("device_refused", "Device or FIFO entry refused in layer archive.");
    }
    const isFileFlag = typeflag === "0" || typeflag === "\0" || typeflag === "7";
    const isDirFlag = typeflag === "5";
    if (!isFileFlag && !isDirFlag) {
      throw new TarRefusedError("unsupported_entry", "Unsupported tar entry type in layer archive.");
    }

    const name = readNulTerminated(block, 0, 100);
    const magic = block.subarray(257, 262).toString("ascii");
    const prefix = magic === "ustar" ? readNulTerminated(block, 345, 155) : "";
    const rawPath = pendingPath ?? (prefix ? `${prefix}/${name}` : name);
    pendingPath = null;
    const normalized = normalizeTarPath(rawPath);
    const mode = (parseOctal(block, 100, 8) ?? 0o644) & 0o777;

    if (isDirFlag || normalized.isDir) {
      if (size !== 0) throw new TarRefusedError("corrupt_archive", "Directory entry carries data.");
      if (normalized.path) entries.push({ path: normalized.path, type: "directory", mode, dataOffset, size: 0 });
      if (entries.length > maxEntries) throw new TarRefusedError("too_many_entries", "Too many entries in layer archive.");
      continue;
    }
    if (size > maxEntryBytes) throw new TarRefusedError("entry_too_large", "Layer archive entry exceeds the byte cap.");
    totalBytes += size;
    if (totalBytes > maxTotalBytes) throw new TarRefusedError("archive_too_large", "Layer archive exceeds the byte cap.");
    const key = normalized.path.toLowerCase();
    if (seen.has(key)) throw new TarRefusedError("duplicate_entry", "Duplicate path in layer archive.");
    seen.add(key);
    entries.push({ path: normalized.path, type: "file", mode, dataOffset, size });
    if (entries.length > maxEntries) throw new TarRefusedError("too_many_entries", "Too many entries in layer archive.");
  }
  return entries;
}

export function writeTarEntriesToDirectory(
  tar: Buffer,
  entries: readonly TarEntry[],
  destDir: string,
  options: { existingPaths?: Set<string>; skip?: (relPath: string) => boolean } = {},
): { files: string[]; totalBytes: number } {
  const filtered = options.skip ? entries.filter((entry) => !options.skip?.(entry.path)) : entries;
  const existing = options.existingPaths;
  for (const entry of filtered) {
    if (entry.type === "file" && existing?.has(entry.path.toLowerCase())) {
      throw new TarRefusedError("duplicate_entry", "Archive overlaps a path from another layer archive.");
    }
  }
  retryWindowsSyncLock(() => fs.mkdirSync(destDir, { recursive: true }));
  const rootStat = retryWindowsSyncLock(() => fs.lstatSync(destDir));
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new TarRefusedError("symlink_refused", "Extraction root is not a real directory.");
  }
  const shouldFsync = process.platform !== "win32";
  const files: string[] = [];
  let totalBytes = 0;
  for (const entry of filtered) {
    const target = path.join(destDir, ...entry.path.split("/"));
    if (entry.type === "directory") {
      retryWindowsSyncLock(() => fs.mkdirSync(target, { recursive: true }));
      continue;
    }
    retryWindowsSyncLock(() => fs.mkdirSync(path.dirname(target), { recursive: true }));
    const mode = (entry.mode & 0o111) !== 0 ? 0o755 : 0o644;
    const fd = retryWindowsSyncLock(() => fs.openSync(target, "wx", mode));
    try {
      let written = 0;
      while (written < entry.size) {
        written += fs.writeSync(fd, tar, entry.dataOffset + written, entry.size - written);
      }
      if (shouldFsync) fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    files.push(entry.path);
    existing?.add(entry.path.toLowerCase());
    totalBytes += entry.size;
  }
  return { files, totalBytes };
}

/**
 * Extracts a validated tar into `destDir`. Every header is validated first, so
 * an unsafe archive writes nothing. Files are created with `wx` (never
 * following or overwriting an existing path), so merging two archives into
 * one directory refuses any overlap.
 */
export function extractTarToDirectory(
  tar: Buffer,
  destDir: string,
  limits: TarLimits & { existingPaths?: Set<string>; skip?: (relPath: string) => boolean } = {},
): { files: string[]; totalBytes: number } {
  const entries = parseTarArchive(tar, limits);
  return writeTarEntriesToDirectory(tar, entries, destDir, limits);
}

function writeOctal(block: Buffer, value: number, start: number, length: number): void {
  const text = value.toString(8).padStart(length - 1, "0");
  block.write(`${text}\0`, start, length, "ascii");
}

/**
 * Builds a deterministic ustar archive (regular files only, mtime 0). Used by
 * the CI layer builder contract and tests; long names use a PAX `path` record.
 */
export function buildUstarArchive(entries: ReadonlyArray<{ path: string; data: Buffer; mode?: number }>): Buffer {
  const chunks: Buffer[] = [];
  const pushHeader = (name: string, size: number, typeflag: string, mode: number): void => {
    const block = Buffer.alloc(TAR_BLOCK, 0);
    block.write(name, 0, 100, "utf8");
    writeOctal(block, mode, 100, 8);
    writeOctal(block, 0, 108, 8);
    writeOctal(block, 0, 116, 8);
    writeOctal(block, size, 124, 12);
    writeOctal(block, 0, 136, 12);
    block.fill(0x20, 148, 156);
    block.write(typeflag, 156, 1, "ascii");
    block.write("ustar\0", 257, 6, "ascii");
    block.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < TAR_BLOCK; i += 1) sum += block[i]!;
    block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    chunks.push(block);
  };
  const pushData = (data: Buffer): void => {
    chunks.push(data);
    const pad = (TAR_BLOCK - (data.length % TAR_BLOCK)) % TAR_BLOCK;
    if (pad) chunks.push(Buffer.alloc(pad, 0));
  };
  for (const entry of entries) {
    const nameBytes = Buffer.byteLength(entry.path, "utf8");
    if (nameBytes >= 100) {
      const body = ` path=${entry.path}\n`;
      const bodyBytes = Buffer.byteLength(body, "utf8");
      let length = bodyBytes + 1;
      while (bodyBytes + String(length).length !== length) length = bodyBytes + String(length).length;
      const record = Buffer.from(`${length}${body}`, "utf8");
      pushHeader("PaxHeader", record.length, "x", 0o644);
      pushData(record);
      pushHeader(entry.path.slice(-99), entry.data.length, "0", entry.mode ?? 0o644);
    } else {
      pushHeader(entry.path, entry.data.length, "0", entry.mode ?? 0o644);
    }
    pushData(entry.data);
  }
  chunks.push(Buffer.alloc(TAR_BLOCK * 2, 0));
  return Buffer.concat(chunks);
}
