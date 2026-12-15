import type { JevImage, LocalOcrResult, OcrBox, PerceptionInput } from "../../../../shared/types/cuaPerception";
import type { CuaSurface } from "../../../../shared/types/cuaTelemetry";
import { recordCuaError, recordCuaFallback } from "../../analytics/cuaProductAnalytics";
import { nativeJpeg, portableJpeg, readFrame, side } from "./image";
import { PerceptionWorker, type Region } from "./worker";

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
    this.surface = options.surface ?? (process.platform === "darwin" ? "mac_desktop"
      : process.platform === "win32" ? "windows_desktop" : "linux_desktop");
  }

  dispose(): void {
    this.worker.dispose();
  }

  async capabilities(): Promise<{ available: boolean }> {
    return { available: (await this.worker.send({ op: "probe" })).ok === true };
  }

  private failure(reason: Failure["reason"]): Failure {
    const fact = { surface: this.surface, backend: "ocr" } as const;
    if (reason !== "unavailable") recordCuaError({ ...fact, errorCode: "ocr_" + reason });
    recordCuaFallback({ ...fact, kind: "tree", reason: "ocr_" + reason });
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
    if (typeof imgW !== "number" || typeof imgH !== "number" || typeof ocrMs !== "number"
      || !Array.isArray(boxes) || !boxes.every(isBox)) return this.failure("ocr_failed");
    return { ok: true, available: true, imgW, imgH, ocrMs, boxes };
  }

  prepareImageForJevVision(input: PerceptionInput, maxSide = 1568): Promise<JevImage> {
    return this.jpeg(input, maxSide);
  }

  cropZoomRegion(input: PerceptionInput, centerX: number, centerY: number, targetW = 360, targetH = 280): Promise<JevImage> {
    return this.jpeg(input, 1568, { centerX, centerY, targetW, targetH });
  }

  private async jpeg(input: PerceptionInput, maxSide: number, region?: Region): Promise<JevImage> {
    const start = performance.now();
    const fact = { surface: this.surface, backend: "screenshot" } as const;
    try {
      maxSide = side(maxSide);
      if (region) {
        if (![region.centerX, region.centerY].every(Number.isFinite)) throw new Error("invalid_center");
        region.targetW = side(region.targetW);
        region.targetH = side(region.targetH);
      }
      const frame = await readFrame(input);
      if (process.platform === "darwin") {
        const reply = await this.worker.send({ op: "jpeg", maxSide, ...region }, frame);
        if (reply.ok) return { ...nativeJpeg(reply), cropMs: performance.now() - start };
        recordCuaFallback({ ...fact, kind: "capture", reason: "crop_helper_failed" });
      }
      return { ...await portableJpeg(frame, maxSide, region), cropMs: performance.now() - start };
    } catch {
      recordCuaError({ ...fact, errorCode: "crop_failed" });
      throw new Error("crop_failed");
    }
  }
}

export const localPerceptionService = new LocalPerceptionService();
export const prepareImageForJevVision = localPerceptionService.prepareImageForJevVision.bind(localPerceptionService);
export const cropZoomRegion = localPerceptionService.cropZoomRegion.bind(localPerceptionService);
