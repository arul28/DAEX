/**
 * Pure-Node streaming reader for `.aderaw` capture files.
 *
 * Never loads multi-GB captures into RAM: inspects a file by reading only its
 * 8-byte magic header, 16-byte little-endian record headers, and (for JPEG)
 * the first frame's dimensions or (for H.264) the JSON config payload, seeking
 * directly over every remaining payload.
 */

import fs from "node:fs";
import {
  DEMO_RAW_KIND_H264_ACCESS_UNIT,
  DEMO_RAW_KIND_H264_CONFIG,
  DEMO_RAW_KIND_JPEG,
  DEMO_RAW_RECORD_HEADER_BYTES,
} from "../../../shared/demoVideo/demoContract";
import { jpegDimensions } from "../shared/imageDimensions";
import {
  DEMO_RAW_MAGIC_BYTES,
  DEMO_RAW_MAX_PAYLOAD_BYTES,
  type DemoRawRecordKind,
} from "./demoRawFormat";

export type DemoRawFrameRecord = {
  kind: DemoRawRecordKind;
  flags: number;
  t: number;
  /** Byte offset of the payload within the `.aderaw` file. */
  offset: number;
  /** Byte length of the payload. */
  length: number;
};

export type DemoRawH264Config = {
  codec?: string;
  width: number;
  height: number;
};

export type DemoRawInspection = {
  kind: "jpeg" | "h264";
  width: number;
  height: number;
  durationSeconds: number;
  frameCount: number;
  timestamps: number[];
  records: DemoRawFrameRecord[];
  h264Config: DemoRawH264Config | null;
};

/** First read size for JPEG SOF header probing before falling back to full payload. */
const JPEG_HEADER_PROBE_BYTES = 64 * 1024;

/** Reads exact `length` bytes at `offset` from an open file handle. */
async function readExact(
  handle: fs.promises.FileHandle,
  buffer: Buffer,
  length: number,
  offset: number,
): Promise<number> {
  let total = 0;
  while (total < length) {
    const { bytesRead } = await handle.read(buffer, total, length - total, offset + total);
    if (bytesRead <= 0) break;
    total += bytesRead;
  }
  return total;
}

/** Reads one record's payload bytes directly from an open `.aderaw` handle. */
export async function readDemoRawPayload(
  handle: fs.promises.FileHandle,
  record: Pick<DemoRawFrameRecord, "offset" | "length">,
): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(record.length);
  const read = await readExact(handle, buffer, record.length, record.offset);
  if (read !== record.length) {
    throw new Error(`Unexpected end of .aderaw file while reading payload at offset ${record.offset} (wanted ${record.length} bytes, got ${read}).`);
  }
  return buffer;
}

/**
 * Inspects an `.aderaw` file and builds a lightweight frame index without
 * loading frame payloads into memory.
 */
export async function inspectDemoRaw(filePath: string): Promise<DemoRawInspection> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(filePath, "r");
    const { size: fileSize } = await handle.stat();
    if (fileSize < DEMO_RAW_MAGIC_BYTES.length) {
      throw new Error("The .aderaw recording is empty or truncated.");
    }

    const magic = Buffer.allocUnsafe(DEMO_RAW_MAGIC_BYTES.length);
    const magicRead = await readExact(handle, magic, magic.length, 0);
    if (magicRead !== magic.length || !magic.equals(DEMO_RAW_MAGIC_BYTES)) {
      throw new Error("The recording does not start with a valid ADERAW1 header.");
    }

    const header = Buffer.allocUnsafe(DEMO_RAW_RECORD_HEADER_BYTES);
    const records: DemoRawFrameRecord[] = [];
    const timestamps: number[] = [];
    let streamKind: "jpeg" | "h264" | null = null;
    let width = 0;
    let height = 0;
    let h264Config: DemoRawH264Config | null = null;

    let pos = DEMO_RAW_MAGIC_BYTES.length;
    while (pos + DEMO_RAW_RECORD_HEADER_BYTES <= fileSize) {
      const headerRead = await readExact(handle, header, DEMO_RAW_RECORD_HEADER_BYTES, pos);
      if (headerRead < DEMO_RAW_RECORD_HEADER_BYTES) break;

      const kind = header.readUInt8(0);
      const flags = header.readUInt8(1);
      const t = header.readDoubleLE(4);
      const payloadLength = header.readUInt32LE(12);
      const payloadOffset = pos + DEMO_RAW_RECORD_HEADER_BYTES;

      if (payloadLength > DEMO_RAW_MAX_PAYLOAD_BYTES) {
        throw new Error(`Corrupt .aderaw record at offset ${pos}: payload length ${payloadLength} exceeds maximum.`);
      }
      if (payloadOffset + payloadLength > fileSize) {
        // Truncated trailing record (e.g., process killed mid-write): keep complete records before it.
        break;
      }

      const safeT = Number.isFinite(t) && t >= 0 ? t : (timestamps.length ? timestamps[timestamps.length - 1]! : 0);

      if (kind === DEMO_RAW_KIND_JPEG) {
        if (streamKind === "h264") {
          throw new Error("Corrupt .aderaw file: mixed JPEG and H.264 records.");
        }
        streamKind = "jpeg";
        if (width === 0 || height === 0) {
          const probeLen = Math.min(payloadLength, JPEG_HEADER_PROBE_BYTES);
          const probeBuf = Buffer.allocUnsafe(probeLen);
          const probeRead = await readExact(handle, probeBuf, probeLen, payloadOffset);
          let dims = jpegDimensions(probeBuf.subarray(0, probeRead));
          if (!dims && probeLen < payloadLength) {
            const fullBuf = await readDemoRawPayload(handle, { offset: payloadOffset, length: payloadLength });
            dims = jpegDimensions(fullBuf);
          }
          if (dims && dims.width > 0 && dims.height > 0) {
            width = dims.width;
            height = dims.height;
          }
        }
        records.push({
          kind: DEMO_RAW_KIND_JPEG,
          flags,
          t: safeT,
          offset: payloadOffset,
          length: payloadLength,
        });
        timestamps.push(safeT);
      } else if (kind === DEMO_RAW_KIND_H264_CONFIG) {
        if (streamKind === "jpeg") {
          throw new Error("Corrupt .aderaw file: mixed JPEG and H.264 records.");
        }
        streamKind = "h264";
        const cfgBuf = await readDemoRawPayload(handle, { offset: payloadOffset, length: payloadLength });
        try {
          const parsed = JSON.parse(cfgBuf.toString("utf8")) as { codec?: unknown; width?: unknown; height?: unknown };
          const cfgW = typeof parsed.width === "number" && parsed.width > 0 ? Math.round(parsed.width) : 0;
          const cfgH = typeof parsed.height === "number" && parsed.height > 0 ? Math.round(parsed.height) : 0;
          if (cfgW > 0 && cfgH > 0) {
            width = cfgW;
            height = cfgH;
            h264Config = {
              ...(typeof parsed.codec === "string" ? { codec: parsed.codec } : {}),
              width: cfgW,
              height: cfgH,
            };
          }
        } catch {
          // Ignore malformed config if another valid config follows or dimensions are set.
        }
      } else if (kind === DEMO_RAW_KIND_H264_ACCESS_UNIT) {
        if (streamKind === "jpeg") {
          throw new Error("Corrupt .aderaw file: mixed JPEG and H.264 records.");
        }
        streamKind = "h264";
        records.push({
          kind: DEMO_RAW_KIND_H264_ACCESS_UNIT,
          flags,
          t: safeT,
          offset: payloadOffset,
          length: payloadLength,
        });
        timestamps.push(safeT);
      } else {
        throw new Error(`Unsupported .aderaw record kind ${kind} at offset ${pos}.`);
      }

      pos = payloadOffset + payloadLength;
    }

    if (!streamKind || records.length === 0) {
      throw new Error("The .aderaw recording contains no complete video frames.");
    }
    if (width <= 0 || height <= 0) {
      throw new Error("Could not determine video dimensions from the .aderaw recording.");
    }

    const durationSeconds = timestamps[timestamps.length - 1] ?? 0;
    return {
      kind: streamKind,
      width,
      height,
      durationSeconds,
      frameCount: records.length,
      timestamps,
      records,
      h264Config,
    };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Binary-searches `records` (ordered by non-decreasing `t`) for the newest
 * record with `record.t <= sourceT`. Clamps to index 0 when `sourceT` is
 * before the first record.
 */
export function findDemoRawRecordIndexAtTime(records: readonly DemoRawFrameRecord[], sourceT: number): number {
  if (records.length <= 1) return 0;
  if (sourceT <= records[0]!.t) return 0;
  let lo = 0;
  let hi = records.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (records[mid]!.t <= sourceT) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
