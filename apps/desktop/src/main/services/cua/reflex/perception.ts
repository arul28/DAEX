import type { ReflexPerceptionAdapter, ReflexRect } from "../../../../shared/types/cuaReflex";
import { cropZoomRegion, localPerceptionService, mapCropPointToOriginal, prepareImageForJevVision } from "../perception";

export const reflexPerception: ReflexPerceptionAdapter = {
  async ocr(frame) {
    const result = await localPerceptionService.ocr(frame.bytes);
    if (!result.ok || result.imgW !== frame.width || result.imgH !== frame.height) return [];
    const { imgW, imgH } = result;
    return result.boxes.map(({ text, cx, cy, w, h, confidence }) => {
      const x = Math.max(0, (cx - w / 2) / imgW);
      const y = Math.max(0, (cy - h / 2) / imgH);
      const bounds: ReflexRect = {
        x, y, width: Math.min(1, (cx + w / 2) / imgW) - x, height: Math.min(1, (cy + h / 2) / imgH) - y,
      };
      // Unscored WinRT labels still inform the safety check, never a confident click.
      return { text, cx, cy, bounds, confidence: confidence ?? 0 };
    });
  },
  async cropZoomRegion(frame, region) {
    const { x, y, width, height } = region;
    const image = width === frame.width && height === frame.height
      ? await prepareImageForJevVision(frame.bytes)
      : await cropZoomRegion(frame.bytes, x + width / 2, y + height / 2, width, height);
    const start = mapCropPointToOriginal(image, 0, 0);
    const end = mapCropPointToOriginal(image, 1, 1);
    if (image.content || image.origW !== frame.width || image.origH !== frame.height ||
        start.x !== x || start.y !== y || end.x !== x + width || end.y !== y + height) return null;
    return { bytes: image.jpegBuffer, width: image.width, height: image.height };
  },
};
