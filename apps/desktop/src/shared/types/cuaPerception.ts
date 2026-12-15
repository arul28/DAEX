/** Local path, encoded PNG/JPEG, or tightly packed, top-down RGBA8. */
export type PerceptionInput = string | Uint8Array | { rgba: Uint8Array; width: number; height: number };

/** Centers and extents in original pixels, from the top left. */
export type OcrBox = {
  text: string;
  cx: number;
  cy: number;
  w: number;
  h: number;
  /** WinRT does not supply a recognition score. */
  confidence: number | null;
};

export type LocalOcrResult =
  | { ok: true; available: true; ocrMs: number; imgW: number; imgH: number; boxes: OcrBox[] }
  | { ok: false; available: boolean; reason: "unavailable" | "timeout" | "invalid_image" | "ocr_failed" };

export type CropMeta = {
  origW: number;
  origH: number;
  /** Source rectangle before resizing for the vision model. */
  clipX: number;
  clipY: number;
  clipW: number;
  clipH: number;
  /** Unpadded image area in the encoded JPEG, when padding was needed. */
  content?: { x: number; y: number; width: number; height: number; jpegW: number; jpegH: number };
};

export type JevImage = CropMeta & {
  jpegBuffer: Buffer;
  width: number;
  height: number;
  cropMs: number;
};
