/**
 * The framing every device video stream writes and the renderer reads: the
 * iOS simulator, Mac Desktop, and the Android emulator.
 *
 * A chunked HTTP body has no message boundaries, so every record carries a
 * fixed 12-byte header. The constants live here, in one module both
 * processes import, because two independent copies of a binary contract
 * desynchronise at runtime instead of failing to compile.
 */
export const VIDEO_RECORD_MAGIC = 0xade1f00d;
export const VIDEO_RECORD_HEADER_BYTES = 12;
export const VIDEO_RECORD_TYPE_CONFIG = 1;
export const VIDEO_RECORD_TYPE_ACCESS_UNIT = 2;
/** Private physical helper pipe only, never forwarded to video readers. */
export const VIDEO_RECORD_TYPE_SYSTEM_AUDIO = 3;
export const VIDEO_RECORD_FLAG_KEYFRAME = 1;
/**
 * Bit 1 of header byte 5: bytes 6..7 carry per-frame display metadata stamped
 * at capture time so viewers never pair Frame N with Posture N-1.
 *   byte 6: clockwise rotation quarter-turns to display upright (0..3)
 *   byte 7: screen / display id (0 = unknown, 1 = Duo cover, 3 = Duo inner, or monitor index)
 * Backwards-compatible: older readers ignore bytes 6..7 and mask bit 0 for keyframes.
 */
export const VIDEO_RECORD_FLAG_HAS_META = 1 << 1;

/**
 * A record with its header written and `payloadBytes` of room after it, for a
 * writer that copies the payload in itself.
 */
export function allocateVideoRecord(type: number, payloadBytes: number, options: { keyframe?: boolean } = {}): Uint8Array {
  const record = new Uint8Array(VIDEO_RECORD_HEADER_BYTES + payloadBytes);
  const view = new DataView(record.buffer);
  view.setUint32(0, VIDEO_RECORD_MAGIC, false);
  view.setUint8(4, type);
  view.setUint8(5, options.keyframe ? VIDEO_RECORD_FLAG_KEYFRAME : 0);
  view.setUint16(6, 0, false);
  view.setUint32(8, payloadBytes, false);
  return record;
}

/**
 * Builds one framed record. The reader needs the length before the payload
 * because a chunked HTTP body has no message boundaries of its own.
 */
export function encodeVideoRecord(type: number, payload: Uint8Array, options: { keyframe?: boolean } = {}): Uint8Array {
  const record = allocateVideoRecord(type, payload.byteLength, options);
  record.set(payload, VIDEO_RECORD_HEADER_BYTES);
  return record;
}

/** True when a framed video record buffer begins with a keyframe access unit header. */
export function isVideoRecordKeyframePacket(bytes: Uint8Array): boolean {
  return bytes.byteLength >= VIDEO_RECORD_HEADER_BYTES
    && bytes[4] === VIDEO_RECORD_TYPE_ACCESS_UNIT
    && (bytes[5]! & VIDEO_RECORD_FLAG_KEYFRAME) !== 0;
}
