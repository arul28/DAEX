/**
 * The record framing both loopback video servers speak.
 *
 * Layout, big-endian: u32 magic, u8 type, u8 flags, u16 reserved, u32 payload
 * length. The renderer's reader (`videoRecordParser.ts`) is the only consumer,
 * and it is the same code for the simulator and for a lane's macOS display, so
 * the writer and the splitter live together here rather than once per server.
 *
 * The `config` payload is JSON — `{codec, width, height, annexB}` — not a bare
 * codec string. The Swift driver writes the bare string on its own socket, and
 * the Mac Desktop server rewrites it on the way out precisely because this is
 * the contract the renderer parses.
 */

import {
  VIDEO_RECORD_FLAG_KEYFRAME,
  VIDEO_RECORD_HEADER_BYTES,
  VIDEO_RECORD_MAGIC,
} from "../../../shared/types/videoRecords";

/** A record larger than this is not something either server sends. */
export const MAX_VIDEO_RECORD_BYTES = 16 * 1024 * 1024;

export class VideoRecordFramingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VideoRecordFramingError";
  }
}

/**
 * Builds one framed record. The reader needs the length before the payload
 * because a chunked HTTP body has no message boundaries of its own.
 */
export function encodeVideoRecord(
  type: number,
  payload: Uint8Array,
  options: { keyframe?: boolean } = {},
): Uint8Array {
  const record = new Uint8Array(VIDEO_RECORD_HEADER_BYTES + payload.byteLength);
  const view = new DataView(record.buffer);
  view.setUint32(0, VIDEO_RECORD_MAGIC, false);
  view.setUint8(4, type);
  view.setUint8(5, options.keyframe ? VIDEO_RECORD_FLAG_KEYFRAME : 0);
  view.setUint16(6, 0, false);
  view.setUint32(8, payload.byteLength, false);
  record.set(payload, VIDEO_RECORD_HEADER_BYTES);
  return record;
}

export type VideoRecord = {
  type: number;
  flags: number;
  payload: Buffer;
  /** Header and payload together, for a server that forwards untouched. */
  raw: Buffer;
};

function recordSize(bytes: Buffer, offset: number): number {
  if (bytes.readUInt32BE(offset) !== VIDEO_RECORD_MAGIC) {
    throw new VideoRecordFramingError("The video stream is not framed as expected.");
  }
  const length = bytes.readUInt32BE(offset + 8);
  if (length > MAX_VIDEO_RECORD_BYTES) {
    throw new VideoRecordFramingError(`The video stream declared a ${length} byte record.`);
  }
  return VIDEO_RECORD_HEADER_BYTES + length;
}

function unpack(raw: Buffer): VideoRecord {
  return {
    type: raw.readUInt8(4),
    flags: raw.readUInt8(5),
    payload: raw.subarray(VIDEO_RECORD_HEADER_BYTES),
    raw,
  };
}

/**
 * Splits a byte stream into whole records, buffering a partial tail.
 *
 * Throws `VideoRecordFramingError` on a bad magic or an impossible length: a
 * desynchronised reader must stop rather than allocate on a number it misread.
 */
export function createVideoRecordSplitter(): {
  push(chunk: Buffer): VideoRecord[];
  pendingBytes(): number;
} {
  // Complete records are views. For fragmented records grow a private buffer
  // geometrically, without repeatedly copying an entire keyframe prefix or
  // reserving a maximum-size payload for a header alone.
  let partial: Buffer | null = null;
  let used = 0;
  let expected = VIDEO_RECORD_HEADER_BYTES;
  return {
    push(chunk: Buffer): VideoRecord[] {
      const records: VideoRecord[] = [];
      let offset = 0;
      while (offset < chunk.length) {
        if (!partial) {
          const remaining = chunk.length - offset;
          expected = remaining < VIDEO_RECORD_HEADER_BYTES ? VIDEO_RECORD_HEADER_BYTES : recordSize(chunk, offset);
          if (remaining >= expected) {
            const raw = offset === 0 && remaining === expected ? chunk : chunk.subarray(offset, offset + expected);
            records.push(unpack(raw));
            offset += expected;
            continue;
          }
          partial = Buffer.allocUnsafe(Math.min(expected, Math.max(VIDEO_RECORD_HEADER_BYTES, remaining * 2)));
        }
        const count = Math.min(expected - used, chunk.length - offset);
        if (used + count > partial.length) {
          const grown = Buffer.allocUnsafe(Math.min(expected, Math.max(used + count, partial.length * 2)));
          partial.copy(grown, 0, 0, used);
          partial = grown;
        }
        chunk.copy(partial, used, offset, offset + count);
        used += count;
        offset += count;
        if (used === VIDEO_RECORD_HEADER_BYTES && expected === VIDEO_RECORD_HEADER_BYTES) {
          expected = recordSize(partial, 0);
        }
        if (used === expected) {
          records.push(unpack(partial));
          partial = null;
          used = 0;
        }
      }
      return records;
    },
    pendingBytes(): number {
      return used;
    },
  };
}
