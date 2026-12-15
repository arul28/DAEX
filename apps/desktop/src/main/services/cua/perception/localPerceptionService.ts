import type { JevImage, LocalOcrResult, OcrBox, PerceptionInput } from "../../../../shared/types/cuaPerception";
import type { CuaSurface } from "../../../../shared/types/cuaTelemetry";
import { isAdeCloudComputer } from "../../adeCloud/cloudComputerRules";
import { recordCuaError, recordCuaFallback } from "../../analytics/cuaProductAnalytics";
import { checkedJpeg, planJpeg, portableJpeg, readFrame, type Region } from "./image";
import { PerceptionWorker } from "./worker";

export { mapCropPointToOriginal } from "./image";

type Options = { surface?: CuaSurface; helperPath?: string; timeoutMs?: number };
type Failure = Extract<LocalOcrResult, { ok: false }>;

function isBox(box: OcrBox): boolean {
  return !!box && typeof box.text === "string" && [box.cx, box.cy, box.w, box.h].every(Number.isFinite)
    && (box.confidence === null || Number.isFinite(box.confidence));
}

/** Lazily spawns one local worker. No capture, network requests or temporary files. */
export class LocalPerceptionService {
  private readonly worker: PerceptionWorker;
  private readonly surface: CuaSurface;

  constructor(options: Options = {}) {
    this.worker = new PerceptionWorker(options);
    const cloud = isAdeCloudComputer();
    this.surface = options.surface ?? (process.platform === "darwin" ? (cloud ? "cloud_mac" : "mac_desktop")
      : process.platform === "win32" ? "windows_desktop" : (cloud ? "cloud_linux" : "linux_desktop"));
  }

  dispose(): void {
    this.worker.dispose();
  }

  async capabilities(): Promise<{ available: boolean }> {
    return { available: (await this.worker.send({ op: "probe" })).ok === true };
  }

  private failure(reason: Failure["reason"]): Failure {
    const fact = { surface: this.surface, backend: "ocr" } as const;
    if (reason === "timeout" || reason === "ocr_failed") {
      recordCuaError({ ...fact, errorCode: "ocr_" + reason });
    }
    return { ok: false, reason, available: reason === "invalid_image" || reason === "ocr_failed" };
  }

  async ocr(input: PerceptionInput): Promise<LocalOcrResult> {
    if (process.platform !== "darwin" && process.platform !== "win32") return this.failure("unavailable");
    const frame = await readFrame(input).catch(() => null);
    if (!frame) return this.failure("invalid_image");
    const { ok, reason, imgW, imgH, ocrMs, boxes } = await this.worker.send({ op: "ocr" }, frame);
    if (!ok) {
      return this.failure(reason === "timeout" || reason === "invalid_image" || reason === "ocr_failed"
        ? reason : "unavailable");
    }
    if (imgW !== frame.width || imgH !== frame.height || typeof ocrMs !== "number" || !Number.isFinite(ocrMs)
      || !Array.isArray(boxes) || !boxes.every(isBox)) return this.failure("ocr_failed");
    return { ok: true, available: true, imgW, imgH, ocrMs, boxes };
  }

  prepareImageForJevVision(input: PerceptionInput, maxSide = 1568): Promise<JevImage> {
    return this.jpeg(input, maxSide);
  }

  cropZoomRegion(input: PerceptionInput, centerX: number, centerY: number, targetW = 360, targetH = 280): Promise<JevImage> {
    return this.jpeg(input, 1568, { centerX, centerY, targetW, targetH });
  }

  // Use the native worker for the full-resolution decode. Only a small
  // 1:1 crop needs to cross the pipe for comparison, even on a 4K display.
  async compareTarget(before: Uint8Array, after: Uint8Array, x: number, y: number): Promise<"stable" | "changed" | "uncertain"> {
    const region = { centerX: x, centerY: y, targetW: 280, targetH: 280 };
    const a = await this.jpeg(before, 280, region);
    const b = await this.jpeg(after, 280, region);
    if (a.origW !== b.origW || a.origH !== b.origH || a.clipX !== b.clipX || a.clipY !== b.clipY) return "uncertain";
    // The minified CLI can expose this CommonJS codec only under default.
    const jpeg = await import("jpeg-js");
    const decode = jpeg.decode ?? (jpeg as { default?: typeof jpeg }).default?.decode;
    if (!decode) return "uncertain";
    const left = decode(a.jpegBuffer).data;
    const right = decode(b.jpegBuffer).data;
    const box = a.content ?? { x: 0, y: 0, width: a.width, height: a.height };
    const cx = box.x + Math.floor((x - a.clipX) * box.width / a.clipW);
    const cy = box.y + Math.floor((y - a.clipY) * box.height / a.clipH);
    // A tiny difference may block dispatch without being strong enough to
    // confirm an effect. Don't let one noisy pixel prove a canvas changed.
    let total = 0, count = 0, peak = 0, changedPixels = 0;
    for (let row = Math.max(0, cy - 32); row < Math.min(a.height, cy + 32); row++) {
      for (let col = Math.max(0, cx - 32); col < Math.min(a.width, cx + 32); col++) {
        const i = 4 * (row * a.width + col);
        let pixel = 0;
        for (let channel = i; channel < i + 3; channel++) {
          const delta = Math.abs(left[channel] - right[channel]);
          pixel = Math.max(pixel, delta);
          total += delta;
          count++;
        }
        peak = Math.max(peak, pixel);
        if (pixel > 32) changedPixels++;
      }
    }
    if (count > 0 && peak <= 12 && total <= 2 * count) return "stable";
    return changedPixels >= 16 ? "changed" : "uncertain";
  }

  private async jpeg(input: PerceptionInput, maxSide: number, region?: Region): Promise<JevImage> {
    const start = performance.now();
    const fact = { surface: this.surface, backend: "screenshot" } as const;
    const frame = await readFrame(input).catch(() => null);
    if (!frame) throw new Error("invalid_image");
    const plan = planJpeg(frame, maxSide, region);
    try {
      if (process.platform === "darwin" || process.platform === "win32") {
        const reply = await this.worker.send({ op: "jpeg", ...plan }, frame);
        if (reply.ok && typeof reply.jpeg === "string") {
          const jpeg = checkedJpeg(plan, Buffer.from(reply.jpeg, "base64"), start);
          if (jpeg) return jpeg;
        }
        recordCuaFallback({ ...fact, kind: "capture", reason: "crop_helper_failed" });
      }
      const jpeg = checkedJpeg(plan, await portableJpeg(frame, plan), start);
      if (!jpeg) throw new Error("invalid_image");
      return jpeg;
    } catch {
      recordCuaError({ ...fact, errorCode: "crop_failed" });
      throw new Error("crop_failed");
    }
  }
}

export const localPerceptionService = new LocalPerceptionService();
export const prepareImageForJevVision = localPerceptionService.prepareImageForJevVision.bind(localPerceptionService);
export const cropZoomRegion = localPerceptionService.cropZoomRegion.bind(localPerceptionService);
