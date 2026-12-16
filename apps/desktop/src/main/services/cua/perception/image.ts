import { open } from "node:fs/promises";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import { isEmbeddedAdeRuntime } from "../../shared/processExecution";
import type { CropMeta, JevImage, PerceptionInput } from "../../../../shared/types/cuaPerception";
import { imageDimensions, jpegDimensions, webpDimensions } from "../../shared/imageDimensions";

export type Frame = { bytes: Uint8Array; width: number; height: number; raw: boolean };
export type Region = { centerX: number; centerY: number; targetW: number; targetH: number };
type OutputSize = { width: number; height: number; x: number; y: number; drawW: number; drawH: number };
export type JpegPlan = { crop: CropMeta; sizes: OutputSize[] };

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
    return { bytes: rgba, width, height, raw: true };
  } else {
    bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  const size = imageDimensions(bytes) ?? webpDimensions(bytes);
  if (!size?.width || !size.height || size.width * size.height > PIXEL_LIMIT ||
      bytes.length > PIXEL_LIMIT * 4) throw new Error("invalid_image");
  return { bytes, ...size, raw: false };
}

function side(value: number): number {
  if (!Number.isFinite(value)) throw new Error("invalid_dimension");
  return Math.max(280, Math.min(1568, Math.round(value)));
}

/** Jev box coordinates are fractions of the encoded image, not pixel indices. */
export function mapCropPointToOriginal(crop: CropMeta, normX: number, normY: number) {
  const c = crop.content;
  const x = c ? (normX * c.jpegW - c.x) / c.width : normX;
  const y = c ? (normY * c.jpegH - c.y) / c.height : normY;
  return {
    x: crop.clipX + Math.min(1, Math.max(0, x)) * crop.clipW,
    y: crop.clipY + Math.min(1, Math.max(0, y)) * crop.clipH,
  };
}

/** Plan the source rectangle and each q82 retry once for all encoders. */
export function planJpeg(frame: Frame, maxSide: number, region?: Region): JpegPlan {
  if (region && ![region.centerX, region.centerY].every(Number.isFinite)) throw new Error("invalid_center");
  const { width: origW, height: origH } = frame;
  const clipW = region ? Math.min(origW, side(region.targetW)) : origW;
  const clipH = region ? Math.min(origH, side(region.targetH)) : origH;
  const clipX = Math.max(0, Math.min(origW - clipW, Math.round((region?.centerX ?? 0) - clipW / 2)));
  const clipY = Math.max(0, Math.min(origH - clipH, Math.round((region?.centerY ?? 0) - clipH / 2)));
  const long = Math.max(clipW, clipH);
  const sizes = [];
  let edge = Math.min(side(maxSide), Math.max(long, Math.ceil(280 * long / Math.min(clipW, clipH))));
  for (;;) {
    const drawW = Math.max(1, Math.round(clipW * edge / long));
    const drawH = Math.max(1, Math.round(clipH * edge / long));
    const width = side(drawW), height = side(drawH);
    sizes.push({ width, height, drawW, drawH, x: Math.floor((width - drawW) / 2), y: Math.floor((height - drawH) / 2) });
    if (edge === 280) break;
    edge = Math.max(280, Math.floor(edge * 0.75));
  }
  return { crop: { origW, origH, clipX, clipY, clipW, clipH }, sizes };
}

export function checkedJpeg(plan: JpegPlan, jpegBuffer: Buffer, start: number): JevImage | null {
  const size = jpegDimensions(jpegBuffer);
  if (!size || jpegBuffer.length >= 512_000) return null;
  const target = plan.sizes.find(s => s.width === size.width && s.height === size.height);
  if (!target) return null;
  const { x, y, drawW, drawH, width, height } = target;
  const content = drawW === width && drawH === height ? undefined
    : { x, y, width: drawW, height: drawH, jpegW: width, jpegH: height };
  return { ...plan.crop, ...size, content, jpegBuffer, cropMs: performance.now() - start };
}

// Self-contained so a worker can run it without a TS loader or app bootstrap.
async function encodeFrame(frame: Frame, plan: JpegPlan, jpeg: typeof import("jpeg-js"), png: typeof import("pngjs")) {
  const { bytes } = frame;
  const { origW, clipX, clipY, clipW, clipH } = plan.crop;
  const isPng = !frame.raw && bytes[0] === 0x89;
  // pngjs has no bounded inflater for interlaced PNGs.
  if (isPng && bytes[28] !== 0) throw new Error("invalid_image");
  const data = frame.raw ? bytes : isPng ? png.PNG.sync.read(Buffer.from(bytes)).data
    : jpeg.decode(bytes, { useTArray: true, maxResolutionInMP: 25, maxMemoryUsageInMB: 1024 }).data;
  for (const { width, height, x: left, y: top, drawW, drawH } of plan.sizes) {
    await new Promise<void>(resolve => setImmediate(resolve));
    const pixels = Buffer.alloc(width * height * 4, 255);
    for (let y = 0; y < drawH; y++) {
      const row = (clipY + Math.floor((y + 0.5) * clipH / drawH)) * origW;
      for (let x = 0; x < drawW; x++) {
        const src = (row + clipX + Math.floor((x + 0.5) * clipW / drawW)) * 4;
        const dst = ((top + y) * width + left + x) * 4;
        const alpha = data[src + 3] / 255;
        for (let k = 0; k < 3; k++) pixels[dst + k] = Math.round(255 + (data[src + k] - 255) * alpha);
        pixels[dst + 3] = 255;
      }
    }
    const jpegBuffer = jpeg.encode({ data: pixels, width, height }, 82).data;
    if (jpegBuffer.length < 512_000) return jpegBuffer;
  }
  throw new Error("invalid_image");
}

// Resolve relative to this installation. Never load a codec from the caller's cwd.
function installedCodecs() {
  if (isEmbeddedAdeRuntime()) return null;
  try {
    const local = createRequire(typeof __filename === "string" ? __filename : import.meta.url);
    return { jpeg: local.resolve("jpeg-js"), png: local.resolve("pngjs") };
  } catch {
    return null;
  }
}

async function encodePortable(frame: Frame, plan: JpegPlan): Promise<Buffer> {
  const codecs = installedCodecs();
  if (!codecs) {
    // A standalone single-executable brain has only inlined dependencies.
    return encodeFrame(frame, plan, await import("jpeg-js"), await import("pngjs"));
  }
  const source = `
    const { parentPort, workerData } = require("node:worker_threads");
    const { frame, plan, jpeg, png } = workerData;
    (${encodeFrame.toString()})(frame, plan, require(jpeg), require(png))
      .then(bytes => parentPort.postMessage(bytes));
  `;
  return new Promise((resolve, reject) => {
    const worker = new Worker(source, { eval: true, workerData: { frame, plan, ...codecs } });
    const failed = () => reject(new Error("crop_failed"));
    worker.once("message", (bytes: Uint8Array) => resolve(Buffer.from(bytes)));
    worker.once("error", failed);
    worker.once("exit", failed);
  });
}

// Limit fallback decoding to one large bitmap at a time.
let pending = Promise.resolve();
export function portableJpeg(frame: Frame, plan: JpegPlan): Promise<Buffer> {
  const result = pending.then(() => encodePortable(frame, plan));
  pending = result.then(() => {}, () => {});
  return result;
}
