import {
  VIDEO_RECORD_FLAG_KEYFRAME,
  VIDEO_RECORD_HEADER_BYTES,
  VIDEO_RECORD_MAGIC,
} from "../../../shared/types/videoRecords";

/**
 * A record larger than this is not something the helper sends. Refusing it
 * stops a desynchronised reader from allocating on a length it misread — the
 * same ceiling the renderer's parser applies.
 */
const MAX_RECORD_BYTES = 16 * 1024 * 1024;

const EMPTY_BYTES = new Uint8Array(0);

export type AppleStreamRecord = {
  type: number;
  keyframe: boolean;
  /** Header AND payload, exactly as it arrived. */
  bytes: Uint8Array;
};

/**
 * Split a byte stream into whole records, exported for the relay's tests and
 * for anything else that needs the boundaries without a decoder.
 *
 * Returns the records it could complete plus whatever tail did not fit, which
 * the caller feeds back in with the next chunk.
 */
export function splitAppleStreamRecords(
  buffer: Uint8Array,
): { records: AppleStreamRecord[]; rest: Uint8Array } {
  const records: AppleStreamRecord[] = [];
  let offset = 0;
  const totalBytes = buffer.byteLength;
  const view = totalBytes >= VIDEO_RECORD_HEADER_BYTES
    ? new DataView(buffer.buffer, buffer.byteOffset, totalBytes)
    : null;
  while (view && totalBytes - offset >= VIDEO_RECORD_HEADER_BYTES) {
    if (view.getUint32(offset, false) !== VIDEO_RECORD_MAGIC) {
      throw new Error("The Apple device stream is not framed as expected.");
    }
    const type = view.getUint8(offset + 4);
    const flags = view.getUint8(offset + 5);
    const length = view.getUint32(offset + 8, false);
    if (length > MAX_RECORD_BYTES) {
      throw new Error(`The Apple device stream declared a ${length} byte record.`);
    }
    const end = offset + VIDEO_RECORD_HEADER_BYTES + length;
    if (totalBytes < end) break;
    // Fast path: a single-record chunk with no trailing tail owns its buffer
    // slice directly without copying. Multi-record chunks slice out owned views
    // so retaining one keyframe does not pin the entire incoming slab.
    const bytes = offset === 0 && end === totalBytes
      ? buffer
      : buffer.subarray(offset, end).slice();
    records.push({
      type,
      keyframe: (flags & VIDEO_RECORD_FLAG_KEYFRAME) !== 0,
      bytes,
    });
    offset = end;
  }
  const rest = offset === 0
    ? buffer
    : offset === totalBytes
      ? EMPTY_BYTES
      : buffer.subarray(offset).slice();
  return { records, rest };
}
