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
