/**
 * A streamed `.zip` writer in Node alone (no zip tool, the same on macOS,
 * Linux and Windows): each entry keeps its Unix mode in the central
 * directory's external attributes ("made by" Unix), so a reader restores
 * executables and symlinks, as Go's `archive/zip` and Info-ZIP do. A small
 * entry is compressed in memory on the thread pool; a large one streams
 * through deflate with its CRC and sizes in a data descriptor. Plain zip (no
 * zip64): at most 65,535 entries and 4 GB. `cloudPhonePack.ts` packs a
 * Simulator `.app` with it (`packAppZip`).
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { crc32, createDeflateRaw, deflateRaw } from "node:zlib";

const deflateRawAsync = promisify(deflateRaw);
/** Plain zip's limits (no zip64): its entry count, and its sizes and offsets. */
const ZIP_MAX_ENTRIES = 0xffff;
const ZIP_MAX_OFFSET = 0xffffffff;
/** Writes go to disk in pieces this big. */
const ZIP_WRITE_CHUNK = 1024 ** 2;
/** Zip's flags: sizes and CRC in a descriptor after the data (a streamed entry), and UTF-8 names. */
const ZIP_DESCRIPTOR = 0x0008;
const ZIP_UTF8 = 0x0800;
/** "Made by" Unix, zip 2.0: a reader takes each entry's mode (an executable, a symlink) from its external attributes. */
const ZIP_MADE_BY_UNIX = (3 << 8) | 20;

/** A Unix mode's file type bits: a symlink's, a folder's. */
export const ZIP_MODE_SYMLINK = 0o120000;
export const ZIP_MODE_DIRECTORY = 0o040000;
export const ZIP_MODE_FILE = 0o100000;

/** A zip entry's time as MS-DOS keeps it: `[time, date]`, local time, 1980 at the earliest. */
function dosTime(at: Date): [number, number] {
  const year = Math.max(1980, at.getFullYear());
  return [(at.getHours() << 11) | (at.getMinutes() << 5) | Math.floor(at.getSeconds() / 2), ((year - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate()];
}

/** One entry of the central directory, as its local header wrote it. */
type ZipEntry = { name: Buffer; flags: number; method: number; time: [number, number]; crc: number; compressed: number; size: number; mode: number; offset: number };

export type ZipWriter = {
  /** An entry whose bytes are known (a folder, a symlink's target, a small file): `deflate` compresses it, stored when that saves nothing. */
  addKnown: (name: string, mode: number, at: Date, data: Buffer, deflate: boolean) => Promise<void>;
  /** A file of any size, streamed through deflate. */
  addStreamed: (name: string, mode: number, at: Date, file: string) => Promise<void>;
  /** Writes the central directory and closes the file: its size and sha256. */
  finish: () => Promise<{ size: number; sha256: string }>;
  /** Closes the file after a failure (the caller removes it). */
  abort: () => Promise<void>;
};

/** Opens `out` (never an existing file) for a zip; `tooLarge` is thrown past `maxBytes`. */
export async function createZipWriter(out: string, { maxBytes, tooLarge }: { maxBytes: number; tooLarge: () => Error }): Promise<ZipWriter> {
  const handle = await fs.promises.open(out, "wx", 0o600);
  const hash = createHash("sha256");
  const entries: ZipEntry[] = [];
  let offset = 0;
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  const flush = async (): Promise<void> => {
    if (!pendingBytes) return;
    const chunk = pending.length === 1 ? pending[0]! : Buffer.concat(pending, pendingBytes);
    pending = [];
    pendingBytes = 0;
    // A write may take fewer bytes than asked (a full disk, a signal): the rest goes again, never dropped.
    for (let at = 0; at < chunk.length;) {
      const { bytesWritten } = await handle.write(chunk, at, chunk.length - at);
      if (bytesWritten <= 0) throw new Error("Writing the zip stopped before its end.");
      at += bytesWritten;
    }
  };
  const write = async (bytes: Buffer): Promise<void> => {
    hash.update(bytes);
    offset += bytes.length;
    if (offset > Math.min(maxBytes, ZIP_MAX_OFFSET)) throw tooLarge();
    pending.push(bytes);
    pendingBytes += bytes.length;
    if (pendingBytes >= ZIP_WRITE_CHUNK) await flush();
  };
  const begin = async (entry: ZipEntry): Promise<void> => {
    if (entries.length >= ZIP_MAX_ENTRIES) throw tooLarge();
    entries.push(entry);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(entry.flags, 6);
    head.writeUInt16LE(entry.method, 8);
    head.writeUInt16LE(entry.time[0], 10);
    head.writeUInt16LE(entry.time[1], 12);
    // A streamed entry's CRC and sizes follow its data (`ZIP_DESCRIPTOR`): zero here.
    const known = !(entry.flags & ZIP_DESCRIPTOR);
    head.writeUInt32LE(known ? entry.crc >>> 0 : 0, 14);
    head.writeUInt32LE(known ? entry.compressed : 0, 18);
    head.writeUInt32LE(known ? entry.size : 0, 22);
    head.writeUInt16LE(entry.name.length, 26);
    head.writeUInt16LE(0, 28);
    await write(Buffer.concat([head, entry.name]));
  };
  return {
    async addKnown(name, mode, at, data, deflate) {
      const packed = deflate && data.length ? await deflateRawAsync(data) : null;
      const smaller = packed && packed.length < data.length ? packed : null;
      await begin({ name: Buffer.from(name, "utf8"), flags: ZIP_UTF8, method: smaller ? 8 : 0, time: dosTime(at), crc: crc32(data), compressed: (smaller ?? data).length, size: data.length, mode, offset });
      await write(smaller ?? data);
    },
    async addStreamed(name, mode, at, file) {
      const entry: ZipEntry = { name: Buffer.from(name, "utf8"), flags: ZIP_UTF8 | ZIP_DESCRIPTOR, method: 8, time: dosTime(at), crc: 0, compressed: 0, size: 0, mode, offset };
      await begin(entry);
      let crc = 0;
      await pipeline(
        fs.createReadStream(file),
        new Transform({
          transform(chunk: Buffer, _encoding, done) {
            crc = crc32(chunk, crc);
            entry.size += chunk.length;
            done(null, chunk);
          },
        }),
        createDeflateRaw(),
        new Writable({
          write(chunk: Buffer, _encoding, done) {
            entry.compressed += chunk.length;
            write(chunk).then(() => done(), done);
          },
        }),
      );
      entry.crc = crc;
      const descriptor = Buffer.alloc(16);
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(crc >>> 0, 4);
      descriptor.writeUInt32LE(entry.compressed, 8);
      descriptor.writeUInt32LE(entry.size, 12);
      await write(descriptor);
    },
    async finish() {
      const directoryAt = offset;
      for (const entry of entries) {
        const record = Buffer.alloc(46);
        record.writeUInt32LE(0x02014b50, 0);
        record.writeUInt16LE(ZIP_MADE_BY_UNIX, 4);
        record.writeUInt16LE(20, 6);
        record.writeUInt16LE(entry.flags, 8);
        record.writeUInt16LE(entry.method, 10);
        record.writeUInt16LE(entry.time[0], 12);
        record.writeUInt16LE(entry.time[1], 14);
        record.writeUInt32LE(entry.crc >>> 0, 16);
        record.writeUInt32LE(entry.compressed, 20);
        record.writeUInt32LE(entry.size, 24);
        record.writeUInt16LE(entry.name.length, 28);
        // Disk 0, no extra, no comment, no internal attributes (30..37); MS-DOS's folder bit beside the Unix mode.
        record.writeUInt32LE(((entry.mode << 16) | ((entry.mode & 0o170000) === ZIP_MODE_DIRECTORY ? 0x10 : 0)) >>> 0, 38);
        record.writeUInt32LE(entry.offset, 42);
        await write(Buffer.concat([record, entry.name]));
      }
      const end = Buffer.alloc(22);
      end.writeUInt32LE(0x06054b50, 0);
      end.writeUInt16LE(entries.length, 8);
      end.writeUInt16LE(entries.length, 10);
      end.writeUInt32LE(offset - directoryAt, 12);
      end.writeUInt32LE(directoryAt, 16);
      await write(end);
      await flush();
      await handle.close();
      return { size: offset, sha256: hash.digest("hex") };
    },
    abort: () => handle.close().catch(() => undefined),
  };
}
