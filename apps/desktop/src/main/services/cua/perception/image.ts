import { open } from "node:fs/promises";
import type { CropMeta, JevImage, PerceptionInput } from "../../../../shared/types/cuaPerception";
import { imageDimensions, jpegDimensions } from "../../shared/imageDimensions";
import type { Frame, Region } from "./worker";

const PIXEL_LIMIT = 25_000_000;

export async function readFrame(input: PerceptionInput): Promise<Frame> {
  let bytes: Buffer;
  if (typeof input === "string") {
    const handle = await open(input, "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > PIXEL_LIMIT * 4) throw new Error("invalid_image");
      bytes = await handle.readFile();
    } finally {
      await handle.close();
    }
  } else if ("rgba" in input) {
    const { rgba, width, height } = input;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 ||
        width * height > PIXEL_LIMIT || rgba.byteLength !== width * height * 4) throw new Error("invalid_image");
    return { bytes: rgba, width, height };
  } else {
    bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  const size = imageDimensions(bytes);
  if (!size?.width || !size.height || size.width * size.height > PIXEL_LIMIT ||
      bytes.length > PIXEL_LIMIT * 4) throw new Error("invalid_image");
  return { bytes };
}

export function side(value: number): number {
  if (!Number.isFinite(value)) throw new Error("invalid_dimension");
  return Math.max(280, Math.min(1568, Math.round(value)));
}

/** Jev box coordinates are fractions of the encoded image, not pixel indices. */
export function mapCropPointToOriginal(crop: CropMeta, normX: number, normY: number) {
  return { x: crop.clipX + normX * crop.clipW, y: crop.clipY + normY * crop.clipH };
}

export function nativeJpeg(reply: Record<string, unknown>): Omit<JevImage, "cropMs"> {
  const { jpeg, clipX, clipY, clipW, clipH, origW, origH } = reply;
  const jpegBuffer = Buffer.from(typeof jpeg === "string" ? jpeg : "", "base64");
  const size = jpegDimensions(jpegBuffer);
  if (!size || size.width !== side(size.width) || size.height !== side(size.height) || jpegBuffer.length >= 512_000 ||
      ![clipX, clipY, clipW, clipH, origW, origH].every(Number.isSafeInteger)) throw new Error("invalid_image");
  return { ...size, jpegBuffer, clipX, clipY, clipW, clipH, origW, origH } as Omit<JevImage, "cropMs">;
}

/** Standalone hosts without the Mac helper use the brain's bundled codecs. */
export async function portableJpeg(frame: Frame, maxSide: number, region?: Region): Promise<Omit<JevImage, "cropMs">> {
  const { decode, encode } = await import("jpeg-js");
  const { bytes } = frame;
  function raw() {
    return { width: frame.width!, height: frame.height!, data: bytes };
  }
  async function png() {
    // pngjs has no bounded inflater for interlaced PNGs.
    if (bytes[28] !== 0) throw new Error("invalid_image");
    return (await import("pngjs")).PNG.sync.read(Buffer.from(bytes));
  }
  const image = frame.width ? raw() : bytes[0] === 0x89 ? await png()
    : decode(bytes, { useTArray: true, maxResolutionInMP: PIXEL_LIMIT / 1e6 });
  const { width: origW, height: origH, data } = image;
  const clipW = Math.min(origW, region?.targetW ?? origW);
  const clipH = Math.min(origH, region?.targetH ?? origH);
  const clipX = Math.max(0, Math.min(origW - clipW, Math.round((region?.centerX ?? 0) - clipW / 2)));
  const clipY = Math.max(0, Math.min(origH - clipH, Math.round((region?.centerY ?? 0) - clipH / 2)));
  const long = Math.max(clipW, clipH);
  let edge = Math.min(maxSide, Math.max(long, Math.ceil(280 * long / Math.min(clipW, clipH))));
  for (;;) {
    const width = side(clipW * edge / long);
    const height = side(clipH * edge / long);
    const pixels = Buffer.alloc(width * height * 4);
    for (let y = 0; y < height; y++) {
      const row = (clipY + Math.floor((y + 0.5) * clipH / height)) * origW;
      for (let x = 0; x < width; x++) {
        const src = (row + clipX + Math.floor((x + 0.5) * clipW / width)) * 4;
        const dst = (y * width + x) * 4;
        const alpha = data[src + 3] / 255;
        for (let k = 0; k < 3; k++) pixels[dst + k] = Math.round(255 + (data[src + k] - 255) * alpha);
        pixels[dst + 3] = 255;
      }
    }
    const jpegBuffer = encode({ data: pixels, width, height }, 82).data;
    if (jpegBuffer.length < 512_000) return { jpegBuffer, width, height, origW, origH, clipX, clipY, clipW, clipH };
    if (edge === 280) throw new Error("invalid_image");
    edge = Math.max(280, Math.floor(edge * 0.75));
  }
}
