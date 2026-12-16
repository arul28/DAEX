import type { ReflexFrame } from "../../../../shared/types/cuaReflex";
import { imageDimensions, webpDimensions } from "../../shared/imageDimensions";
import { prepareImageForJevVision } from "../perception";

const MAX_EDGE = 1568;
const MIN_EDGE = 280;

/** Scale the entire image without padding. Jev's normalized edges still map
 * to the original frame (or crop), regardless of the encoded resolution. */
export async function fitVisionFrame(frame: ReflexFrame, maxBytes: number): Promise<Buffer | null> {
  const { bytes, width, height } = frame;
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = imageDimensions(data) ?? webpDimensions(data);
  if (!size || size.width !== width || size.height !== height || maxBytes <= 0) return null;
  const short = Math.min(width, height);
  const long = Math.max(width, height);
  if (short < MIN_EDGE || long / short > MAX_EDGE / MIN_EDGE) return null;
  if (data[0] === 0x52) {
    const converted = await prepareImageForJevVision(data);
    if (converted.content) return null;
    return fitVisionFrame({ ...converted, bytes: converted.jpegBuffer }, maxBytes);
  }
  if (long <= MAX_EDGE && data.length <= maxBytes) return data;

  const png = data[0] === 0x89;
  const codec = await import("../../chat/providerInlineImageCodec");
  if (width * height > codec.MAX_DECODE_PIXELS || (png && data[28] === 1)) return null;
  const worker = await import("../../chat/providerInlineImageWorkerPool");
  const pause = () => new Promise<void>((resolve) => setImmediate(resolve));
  // Flat UI screenshots often compress better as PNG. The standard image
  // fitter preserves transparency and targets 1568px, even for 4K screens.
  if (long > MAX_EDGE && data.length <= maxBytes) {
    const job = await worker.fitDecodableImageOffThread(data, png);
    if (job && !job.ok) return null;
    const fit = job ? job.result : await codec.fitDecodableImage(data, png, pause);
    if (fit.kind === "fitted" && fit.data.length <= maxBytes && Math.max(fit.width, fit.height) <= MAX_EDGE
      && Math.min(fit.width, fit.height) >= MIN_EDGE) return fit.data;
  }
  // Bound retries and use the original pixels for each encode.
  const minLong = Math.ceil(MIN_EDGE * long / short);
  let edge = Math.min(MAX_EDGE, long);
  for (const quality of [78, 62, 48]) {
    const job = await worker.encodeDisplayCopyOffThread(data, png, edge, quality);
    if (job && !job.ok) return null;
    const copy = job ? job.result : await codec.encodeDisplayCopy(data, png, edge, quality, pause);
    if (copy && copy.data.length <= maxBytes && Math.min(copy.width, copy.height) >= MIN_EDGE) return copy.data;
    edge = Math.max(minLong, Math.floor(edge * 0.7));
  }
  return null;
}
