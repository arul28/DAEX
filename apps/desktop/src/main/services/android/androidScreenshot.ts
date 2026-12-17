import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PNG } from "pngjs";
import type { AndroidScreenshot } from "../../../shared/types/androidEmulator";
import { isPathInside } from "../shared/pathCompare";
import { isPathEscapeError, resolvePathWithinRoot } from "../shared/utils";
import { jpegDimensions } from "../shared/imageDimensions";
import { recordCuaFallback } from "../analytics/cuaProductAnalytics";
import { runAdb } from "./adb";
import { AndroidEmulatorFailure } from "./androidEmulatorErrors";
import { BRAND } from "../../../shared/brand";

/*
 * Use JPEG for unnamed preview frames when supported. Keep PNG for
 * proof and any file the caller named.
 */

const SCREENSHOT_TIMEOUT_MS = 5_000;
// A raw 1080p frame is over 8 MB. On a slow adb link, let the device
// compress subsequent captures instead of paying for two transfers each time.
const rawRetryAfter = new WeakMap<AbortSignal, Map<string, number>>();
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** One raw capture: RGBA pixels, row by row. */
export type RawFrame = { width: number; height: number; rgba: Buffer };

/**
 * Parses `screencap`'s raw output: width, height, format (and, from Android
 * 9, a colour space), then RGBA_8888 pixels. The header size is what is left
 * after the pixels.
 */
export function parseRawScreencap(data: Buffer): RawFrame {
  if (data.length < 12) throw new Error("The emulator returned no screen capture.");
  const width = data.readUInt32LE(0);
  const height = data.readUInt32LE(4);
  const format = data.readUInt32LE(8);
  const pixels = width * height * 4;
  const header = data.length - pixels;
  if (!width || !height || (header !== 12 && header !== 16)) {
    throw new Error(`The emulator's screen capture has an unexpected size (${width}x${height}, ${data.length} bytes).`);
  }
  if (format !== 1 && format !== 2) throw new Error(`The emulator's screen capture is in pixel format ${format}, not RGBA.`);
  return { width, height, rgba: data.subarray(header, header + pixels) };
}

/**
 * Hashes a raw `screencap` frame after masking out the top status-bar band
 * (default 6% of height: clock, battery, signal) so status-bar clock ticks
 * never produce false-positive screen-change observations.
 */
export function hashAndroidRawFrame(data: Buffer, maskTopFraction = 0.06): string {
  const { width, height, rgba } = parseRawScreencap(data);
  const skipRows = height >= 100 ? Math.min(height - 1, Math.ceil(height * maskTopFraction)) : 0;
  const startByte = skipRows * width * 4;
  return createHash("sha256")
    .update(`${width}x${height}:${skipRows}:`)
    .update(rgba.subarray(startByte))
    .digest("hex");
}

// Proof and named PNGs need the physical display. scrcpy normally carries
// a downscaled, lossy image. Move PNG compression off the emulator instead.
async function encodeScreenshot(data: Buffer): Promise<Buffer> {
  const { width, height, rgba } = parseRawScreencap(data);
  if (data.readUInt32LE(8) !== 1 || (data.length - rgba.length === 16 && data.readUInt32LE(12) > 1)) {
    throw new Error("Use device PNG encoding for this color format");
  }
  const png = new PNG({ width, height, filterType: 0, deflateLevel: 1, deflateStrategy: 0 });
  png.data = rgba;
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    png.on("data", (chunk: Buffer) => chunks.push(chunk));
    png.once("error", reject);
    png.once("end", () => resolve(Buffer.concat(chunks)));
    png.pack();
  });
}

/** Width and height from a PNG's IHDR chunk (bytes 16–23), or null for anything else. */
function readPngSize(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (buffer.toString("ascii", 12, 16) !== "IHDR") return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

/** A lane id as a folder or file name under ADE's data folder. */
export function androidLaneFolderName(laneId: string): string {
  return laneId.replace(/[^A-Za-z0-9_-]+/gu, "_") || "lane";
}

/**
 * Where an agent's file may go or come from: inside the lane's worktree.
 * `outPath` comes from agents and other machines, so an unchecked one could
 * overwrite or read any file the brain can.
 *
 * When the worktree exists, the real paths of both sides decide: a symlink
 * inside the worktree can point anywhere, and one path can have two spellings
 * (macOS `/tmp` is `/private/tmp`, a worktree can sit behind a linked
 * folder). Only a worktree that is not on disk falls back to the lexical
 * check.
 */
export function containAndroidOutPath(outPath: string, root: string, platform: NodeJS.Platform): string {
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, outPath);
  const outside = () => new AndroidEmulatorFailure(
    "ANDROID_PATH_OUTSIDE_LANE",
    `${target} is outside the lane's worktree (${resolvedRoot}). Pick a path inside it, or leave the path out.`,
  );
  if (!fs.existsSync(resolvedRoot)) {
    if (!isPathInside(target, resolvedRoot, platform)) throw outside();
    return target;
  }
  try {
    resolvePathWithinRoot(resolvedRoot, target, { allowMissing: true });
  } catch (error) {
    throw isPathEscapeError(error) ? outside() : error;
  }
  return target;
}

/**
 * Writes a file without following a link at its path. `O_NOFOLLOW` refuses a
 * link on macOS and Linux; Windows has no such flag, so a link found by
 * `lstat` refuses first on every host.
 */
export function writeAndroidFileNoFollow(target: string, data: string | Uint8Array): void {
  let isLink = false;
  try {
    isLink = fs.lstatSync(target).isSymbolicLink();
  } catch {
    // Missing: the open below makes it.
  }
  if (isLink) {
    throw new AndroidEmulatorFailure("ANDROID_PATH_OUTSIDE_LANE", `${target} is a link. ${BRAND.NAME} does not write through a link; pick another path.`);
  }
  const handle = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0), 0o644);
  try {
    if (typeof data === "string") fs.writeSync(handle, data);
    else fs.writeSync(handle, data);
  } finally {
    fs.closeSync(handle);
  }
}

export type AndroidPreviewFrameMeta = {
  buffer: Buffer;
  frameSeq: number;
  capturedAtMs: number;
  frameAgeMs: number;
};

export type AndroidScreenshotWithMeta = AndroidScreenshot & {
  frameSeq?: number;
  capturedAtMs?: number;
  frameAgeMs?: number;
};

type TakeAndroidScreenshotInput = {
  preferJpeg?: boolean;
  previewFrame?: () => Promise<Buffer | null>;
  previewFrameWithMeta?: () => Promise<AndroidPreviewFrameMeta | null>;
  laneId: string;
  /** The path the caller named, or null for a file under `dataDir`. */
  outPath: string | null;
  /** The lane's folder, read only when `outPath` is named. */
  laneRoot: () => string | null;
  /** The lane is a chat's work copy: its refusal names the copy. */
  workCopy: boolean;
  /** The lane's booted emulator, or the service's refusal. */
  requireBooted: () => Promise<{ serial: string; adbPath: string }>;
  dataDir: string;
  platform: NodeJS.Platform;
  signal: AbortSignal;
  now: () => Date;
};

/**
 * Captures the lane's screen. A named path is checked before the capture and
 * again right before the write, and the file is opened without following a
 * link.
 */
export async function takeAndroidScreenshot(input: TakeAndroidScreenshotInput): Promise<AndroidScreenshotWithMeta> {
  const laneGone = () => new AndroidEmulatorFailure(
    "ANDROID_PATH_OUTSIDE_LANE",
    input.workCopy
      ? `This chat's code on this machine is gone, so ${BRAND.NAME} will not write a screenshot to a chosen path. Leave the path out.`
      : `${BRAND.NAME} cannot find this lane's worktree, so it will not write a screenshot to a chosen path. Leave the path out.`,
  );
  let outPath: string | null = null;
  let outRoot: string | null = null;
  if (input.outPath) {
    const root = input.laneRoot();
    if (!root) throw laneGone();
    outPath = containAndroidOutPath(input.outPath, root, input.platform);
    outRoot = root;
  }
  // The lane stream already owns a verified running serial. Only the
  // screencap fallback needs SDK discovery and a boot probe.
  let device: Awaited<ReturnType<TakeAndroidScreenshotInput["requireBooted"]>> | undefined;
  const capture = async (jpeg: boolean) => {
    const { serial, adbPath } = device ??= await input.requireBooted();
    const retryAt = rawRetryAfter.get(input.signal)?.get(serial) ?? 0;
    if (!jpeg && serial.startsWith("emulator-") && Date.now() >= retryAt) {
      try {
        const raw = await runAdb(adbPath, ["exec-out", "screencap 2>/dev/null"], {
          serial, timeoutMs: 500, signal: input.signal,
        });
        const bytes = await encodeScreenshot(raw.stdout);
        return { bytes, size: readPngSize(bytes)!, extension: "png" };
      } catch {
        // A fold, wide-gamut display or older image can use device encoding.
        input.signal.throwIfAborted();
        const cooldowns = rawRetryAfter.get(input.signal) ?? new Map<string, number>();
        cooldowns.set(serial, Date.now() + 30_000);
        rawRetryAfter.set(input.signal, cooldowns);
      }
    }
    const result = await runAdb(adbPath, ["exec-out", "screencap", jpeg ? "--jpeg" : "-p"], {
      serial, timeoutMs: jpeg ? 2_500 : SCREENSHOT_TIMEOUT_MS, signal: input.signal, allowFailure: jpeg,
    });
    // Foldables can prepend a multiple-display warning on the same stream.
    const start = result.stdout.indexOf(jpeg ? Buffer.from([0xff, 0xd8, 0xff]) : PNG_SIGNATURE);
    const bytes = start > 0 ? result.stdout.subarray(start) : result.stdout;
    const size = jpeg ? jpegDimensions(bytes) : readPngSize(bytes);
    return size && { bytes, size, extension: jpeg ? "jpg" : "png" };
  };
  // Older images print usage instead of JPEG. Fall back without ever
  // putting JPEG data in a caller's named PNG.
  const wantsJpegPath = !outPath || /\.jpe?g$/iu.test(outPath);
  const scratch = input.preferJpeg && wantsJpegPath;
  const liveMeta = scratch && input.previewFrameWithMeta
    ? await input.previewFrameWithMeta().catch(() => null)
    : null;
  const live = liveMeta?.buffer ?? (scratch && !input.previewFrameWithMeta ? await input.previewFrame?.().catch(() => null) : null);
  input.signal.throwIfAborted();
  const dimensions = live && jpegDimensions(live);
  const preview = live && dimensions
    ? {
      bytes: live,
      size: dimensions,
      extension: "jpg",
      meta: liveMeta ? { frameSeq: liveMeta.frameSeq, capturedAtMs: liveMeta.capturedAtMs, frameAgeMs: liveMeta.frameAgeMs } : null,
    }
    : scratch ? await capture(true).catch(() => null) : null;
  input.signal.throwIfAborted();
  if (scratch && !preview) recordCuaFallback({ surface: "android", backend: "screenshot", kind: "capture", reason: "cua_preview_failed" });
  const image = preview ?? await capture(false);
  input.signal.throwIfAborted();
  if (!image) throw new Error("The emulator did not return a PNG.");
  const { bytes, size } = image;
  const meta = "meta" in image ? image.meta : null;
  const capturedAt = input.now();
  const target = outPath
    ?? path.join(input.dataDir, "screenshots", `${androidLaneFolderName(input.laneId)}-${capturedAt.toISOString().replace(/[:.]/gu, "-")}.${image.extension}`);
  if (outPath && outRoot) {
    // Checked again before any folder is made: the lane's folder may be gone
    // or moved, or a link swapped in, during the capture.
    const rootNow = input.laneRoot();
    if (!rootNow || path.resolve(rootNow) !== path.resolve(outRoot)) throw laneGone();
    containAndroidOutPath(outPath, outRoot, input.platform);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  writeAndroidFileNoFollow(target, bytes);
  return {
    path: target,
    width: size.width,
    height: size.height,
    bytes: bytes.length,
    capturedAt: capturedAt.toISOString(),
    ...(meta ? meta : {}),
  };
}
