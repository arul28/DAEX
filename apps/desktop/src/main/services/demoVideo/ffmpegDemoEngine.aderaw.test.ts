import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import {
  DEMO_MAX_BYTES,
  DEMO_RAW_KIND_JPEG,
  type DemoEngine,
} from "../../../shared/demoVideo/demoContract";
import { resolveExecutableFromKnownLocations } from "../ai/cliExecutableResolver";
import { produceAndroidRecordingVideo } from "../android/androidDemoRecording";
import type { Logger } from "../logging/logger";
import { createDemoEngineSet } from "./demoEngines";
import { createDemoRawWriter } from "./demoRawFormat";
import { findDemoRawRecordIndexAtTime, inspectDemoRaw } from "./demoRawReader";
import { connectSentry, type SentryApi } from "../../../shared/sentry/capture";
import { DemoRawOversizeError, DemoRecordingUnusableError, produceDemoVideo } from "./demoRenderService";
import { createFfmpegDemoEngine, resolveFfmpegTools, type FfmpegTools } from "./ffmpegDemoEngine";

const silentLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as Logger;

function resolveTestFfmpegTools(): FfmpegTools | null {
  const full = resolveFfmpegTools();
  if (full) return full;
  const ffmpeg = resolveExecutableFromKnownLocations("ffmpeg");
  const ffprobe = resolveExecutableFromKnownLocations("ffprobe");
  return ffmpeg && ffprobe ? { ffmpegPath: ffmpeg.path, ffprobePath: ffprobe.path } : null;
}

const fullTools = resolveFfmpegTools();
const tools = resolveTestFfmpegTools();
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function generateJpegFrame(ffmpegPath: string, color: string, width: number, height: number): Buffer {
  const result = spawnSync(
    ffmpegPath,
    [
      "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", `color=c=${color}:s=${width}x${height}:d=0.1`,
      "-frames:v", "1",
      "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
    ],
    { encoding: "buffer", timeout: 15_000, windowsHide: true },
  );
  if (result.status !== 0 || !result.stdout?.length) {
    throw new Error(`Could not generate synthetic JPEG frame: ${result.stderr?.toString("utf8")}`);
  }
  return result.stdout;
}

function probeOutput(ffprobePath: string, filePath: string): { codec: string; width: number; height: number; duration: number } {
  const result = spawnSync(
    ffprobePath,
    [
      "-v", "error",
      "-select_streams", "v:0",
      "-show_entries", "stream=codec_name,width,height:format=duration",
      "-of", "json",
      filePath,
    ],
    { encoding: "utf8", timeout: 15_000, windowsHide: true },
  );
  expect(result.status).toBe(0);
  const parsed = JSON.parse(result.stdout) as {
    streams?: Array<{ codec_name?: string; width?: number; height?: number }>;
    format?: { duration?: string };
  };
  const stream = parsed.streams?.[0];
  return {
    codec: stream?.codec_name ?? "",
    width: stream?.width ?? 0,
    height: stream?.height ?? 0,
    duration: Number(parsed.format?.duration ?? 0),
  };
}

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("demoEngines priority for .aderaw", () => {
  it("keeps Desktop chromium ahead of ffmpeg for .aderaw captures", () => {
    const fakeChromium: DemoEngine = {
      id: "chromium",
      canRead: (filePath) => filePath.endsWith(".aderaw"),
      analyze: vi.fn(),
      render: vi.fn(),
    };
    const set = createDemoEngineSet({
      logger: silentLogger,
      getChromiumDemoEngine: () => fakeChromium,
    });
    const readable = set.engines().filter((engine) => engine.canRead("/tmp/capture.aderaw"));
    expect(readable[0]?.id).toBe("chromium");
    if (fullTools) {
      expect(readable.map((engine) => engine.id)).toEqual(["chromium", "ffmpeg"]);
    }
  });

  it("rejects invalid .aderaw headers and binary-searches frame timestamps accurately", async () => {
    const dir = makeTempDir("ade-raw-invalid-");
    const badPath = path.join(dir, "bad.aderaw");
    fs.writeFileSync(badPath, "NOT_ADERAW");
    await expect(inspectDemoRaw(badPath)).rejects.toThrow(/ADERAW1/i);

    const records = [
      { kind: DEMO_RAW_KIND_JPEG, flags: 0, t: 0.0, offset: 24, length: 10 },
      { kind: DEMO_RAW_KIND_JPEG, flags: 0, t: 1.5, offset: 50, length: 10 },
      { kind: DEMO_RAW_KIND_JPEG, flags: 0, t: 4.0, offset: 76, length: 10 },
    ] as const;
    expect(findDemoRawRecordIndexAtTime(records, -1)).toBe(0);
    expect(findDemoRawRecordIndexAtTime(records, 0.0)).toBe(0);
    expect(findDemoRawRecordIndexAtTime(records, 1.49)).toBe(0);
    expect(findDemoRawRecordIndexAtTime(records, 1.5)).toBe(1);
    expect(findDemoRawRecordIndexAtTime(records, 3.9)).toBe(1);
    expect(findDemoRawRecordIndexAtTime(records, 10.0)).toBe(2);
  });

  const fragmentedMp4 = "\x00\x00\x00\x08moov\x00\x00\x00\x08moof\x00\x00\x00\x00mdat";
  const renderFailure: DemoEngine = {
    id: "swift",
    canRead: () => true,
    async analyze() {
      return { version: 1, width: 640, height: 480, durationSeconds: 4.2, frames: [{ t: 0, changed: 1 }] };
    },
    async render() { throw new Error("decoder stderr /private/client.mov"); },
  };

  it("keeps diagnostic details out of missing-engine and successful plain-retry proof", async () => {
    const dir = makeTempDir("ade-demo-plain-");
    const args = {
      rawPath: path.join(dir, "raw.mp4"), outputPath: path.join(dir, "demo.mp4"),
      track: null, plain: false, logger: silentLogger,
    };
    fs.writeFileSync(args.rawPath, fragmentedMp4);
    const missing = await produceDemoVideo({ ...args, engines: [], missingEngineReason: "socket /private/client.mov" });
    expect(missing.metadata.fallbackReason).toMatch(/no demo engine/);
    expect(JSON.stringify(missing.metadata)).not.toMatch(/socket|client\.mov|private/);

    fs.renameSync(args.outputPath, args.rawPath);
    let attempts = 0;
    const engine: DemoEngine = {
      ...renderFailure,
      async render(request) {
        if (++attempts === 1) return renderFailure.render(request);
        fs.writeFileSync(request.output, "plain");
        return { bytes: 5, durationSeconds: 4.2, frames: 1 };
      },
    };
    const plain = await produceDemoVideo({ ...args, engines: [engine] });
    expect(plain.metadata).toMatchObject({ plain: true, engine: "swift", fallbackReason: expect.stringMatching(/plain/) });
    expect(JSON.stringify(plain.metadata)).not.toMatch(/decoder|stderr|client\.mov|private/);
  });

  it.each(["oversize", "single", "join"])("preserves Android originals without exposing %s diagnostics", async (mode) => {
    const dir = makeTempDir("ade-demo-android-");
    const outputPath = path.join(dir, "demo.mp4");
    const segments = Array.from({ length: mode === "join" ? 2 : 1 }, (_, i) => {
      const file = path.join(dir, `part${i}.mp4`);
      fs.writeFileSync(file, fragmentedMp4);
      if (mode === "oversize") fs.truncateSync(file, DEMO_MAX_BYTES + 1);
      return { path: file, width: 640, height: 480, durationMs: 4200, bytes: fs.statSync(file).size, frames: 1 };
    });
    // Fail engine selection before the join can look for external tools.
    const unavailable = { ...renderFailure, canRead() { throw new Error("probe /private/client.mov"); } };
    const result = await produceAndroidRecordingVideo({
      segments, outputPath, track: null, plain: false, logger: silentLogger,
      engines: [mode === "oversize" ? { ...renderFailure, id: "ffmpeg" } : unavailable],
    });
    expect(result.files.map((file) => file.path)).toEqual(mode === "join" ? segments.map((s) => s.path) : [outputPath]);
    expect(result.files.map((file) => fs.statSync(file.path).size)).toEqual(segments.map((s) => s.bytes));
    expect(result.demo?.fallbackReason).toMatch(mode === "oversize" ? /rendered.*exceeds/ : mode === "join" ? /joined/ : /demo/);
    expect(JSON.stringify(result.demo)).not.toMatch(/probe|decoder|stderr|client\.mov|private/);
  });

  it("attaches only closed Apple domain/code tokens on demo_video.all_engines_failed without leaking filenames", async () => {
    const dir = makeTempDir("ade-demo-swift-telemetry-");
    const rawPath = path.join(dir, "capture.aderaw");
    const outputPath = path.join(dir, "demo.mp4");
    fs.writeFileSync(rawPath, "placeholder");

    const capturedTags: Record<string, string> = {};
    let capturedExtras: Record<string, unknown> = {};
    let capturedCalls = 0;
    connectSentry({
      withScope: (cb) => cb({
        setTag: (key, value) => { capturedTags[key] = value; },
        setExtras: (extras) => { capturedExtras = { ...capturedExtras, ...extras }; },
        setFingerprint: () => {},
        setLevel: () => {},
      }),
      captureException: () => {
        capturedCalls += 1;
        return "evt-swift";
      },
      addBreadcrumb: () => {},
      logger: { warn: () => {}, error: () => {} },
    });

    const failingSwift: DemoEngine = {
      id: "swift",
      canRead: () => true,
      analyze: vi.fn(async () => {
        throw new Error(
          "Could not decode /Users/alice/com.apple.acme-layoffs 2026.mov: The operation could not be completed [AVFoundationErrorDomain -11800] (underlying NSOSStatusErrorDomain -12909)",
        );
      }),
      render: vi.fn(),
    };
    try {
      await expect(produceDemoVideo({
        rawPath,
        outputPath,
        track: null,
        plain: false,
        engines: [failingSwift],
        logger: silentLogger,
      })).rejects.toThrow();
      expect(capturedCalls).toBe(1);
      expect(capturedTags.swift_failure_kind).toBe("media_error");
      expect(capturedTags.swift_error_domain).toBe("AVFoundationErrorDomain");
      expect(capturedTags.swift_error_code).toBe("-11800");
      expect(capturedExtras.swiftErrors).toEqual([
        "AVFoundationErrorDomain -11800",
        "NSOSStatusErrorDomain -12909",
      ]);
      expect(JSON.stringify({ capturedTags, capturedExtras })).not.toContain("acme-layoffs");
      expect(JSON.stringify({ capturedTags, capturedExtras })).not.toContain("/Users/alice");

      // A fragmented movie has no duration our index reader can supply.
      const movie = path.join(dir, "capture.raw.mp4");
      fs.writeFileSync(movie, fragmentedMp4);
      fs.truncateSync(movie, DEMO_MAX_BYTES + 1);
      const produce = () => produceDemoVideo({
        rawPath: movie, outputPath, track: null, plain: false, engines: [failingSwift], logger: silentLogger,
      });
      const failure = await produce().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(DemoRawOversizeError);
      expect(failure).toMatchObject({
        bytes: DEMO_MAX_BYTES + 1, durationSeconds: null,
        fallbackReason: expect.stringMatching(/could not be read/),
      });
      expect((failure as DemoRawOversizeError).fallbackReason).not.toMatch(/alice|acme|AVFoundationErrorDomain/);
      expect(fs.statSync(movie).size).toBe(DEMO_MAX_BYTES + 1);
      expect(capturedCalls).toBe(1); // Same engine set, still deduplicated.

      fs.truncateSync(movie, DEMO_MAX_BYTES);
      const raw = await produce();
      expect(raw).toMatchObject({ path: outputPath, bytes: DEMO_MAX_BYTES, engine: null });
      expect(raw.metadata.fallbackReason).toMatch(/could not be read/);
      expect(JSON.stringify(raw.metadata)).not.toMatch(/alice|acme|AVFoundationErrorDomain|exceeds/);

      // A subsequent read failure must not hide a render failure or discard its measured duration.
      fs.renameSync(outputPath, movie);
      const mixed = () => produceDemoVideo({
        rawPath: movie, outputPath, track: null, plain: false, logger: silentLogger,
        engines: [renderFailure, { ...failingSwift, id: "chromium" }],
      });
      fs.truncateSync(movie, DEMO_MAX_BYTES + 1);
      const oversized = await mixed().catch((error: unknown) => error);
      expect(oversized).toBeInstanceOf(DemoRawOversizeError);
      expect(oversized).toMatchObject({ durationSeconds: 4.2, fallbackReason: expect.stringMatching(/rendered.*exceeds/) });
      expect((oversized as DemoRawOversizeError).fallbackReason).not.toMatch(/alice|acme|private|stderr/);
      fs.truncateSync(movie, DEMO_MAX_BYTES);
      const { metadata } = await mixed();
      expect(metadata).toMatchObject({ sourceSeconds: 4.2, outputSeconds: 4.2, fallbackReason: expect.stringMatching(/rendered/) });
      expect(JSON.stringify(metadata)).not.toMatch(/alice|acme|private|stderr|exceeds/);
      expect(capturedCalls).toBe(2);
      expect(capturedExtras).toMatchObject({ engines: "swift,chromium", stage: "analyze" });

      fs.writeFileSync(movie, "\x00\x00\x00\x00mdat");
      fs.truncateSync(movie, DEMO_MAX_BYTES + 1);
      await expect(produce()).rejects.toBeInstanceOf(DemoRecordingUnusableError);
    } finally {
      connectSentry(null as unknown as SentryApi);
    }
  });
});

describe.skipIf(!tools)("ffmpegDemoEngine native .aderaw pipeline", () => {
  it("inspects, analyzes, and renders a JPEG .aderaw with static holds and idle cuts into an H.264 MP4 under 10 MB", async () => {
    const dir = makeTempDir("ade-ffmpeg-aderaw-");
    const rawPath = path.join(dir, "capture.aderaw");
    const outputPath = path.join(dir, "demo.mp4");

    const frameA = generateJpegFrame(tools!.ffmpegPath, "0x101010", 640, 360);
    const frameB = generateJpegFrame(tools!.ffmpegPath, "0xf0f0f0", 640, 360);
    const frameC = generateJpegFrame(tools!.ffmpegPath, "0x303030", 640, 360);

    const writer = await createDemoRawWriter(rawPath);
    // Active opening (0..1s), 10s static idle stretch (1..11s), active ending (11..12.5s)
    writer.append(DEMO_RAW_KIND_JPEG, 0.0, frameA);
    writer.append(DEMO_RAW_KIND_JPEG, 0.5, frameB);
    writer.append(DEMO_RAW_KIND_JPEG, 1.0, frameB);
    writer.append(DEMO_RAW_KIND_JPEG, 5.0, frameB);
    writer.append(DEMO_RAW_KIND_JPEG, 11.0, frameB);
    writer.append(DEMO_RAW_KIND_JPEG, 11.5, frameC);
    writer.append(DEMO_RAW_KIND_JPEG, 12.5, frameC);
    await writer.close();

    // Append 5 trailing garbage bytes to verify truncated-tail tolerance
    fs.appendFileSync(rawPath, Buffer.from([1, 2, 3, 4, 5]));

    const inspected = await inspectDemoRaw(rawPath);
    expect(inspected.kind).toBe("jpeg");
    expect(inspected.width).toBe(640);
    expect(inspected.height).toBe(360);
    expect(inspected.frameCount).toBe(7);
    expect(inspected.durationSeconds).toBeCloseTo(12.5, 2);

    const engine = createFfmpegDemoEngine({
      resolveTools: async () => tools!,
      logger: silentLogger,
    });
    expect(engine.canRead(rawPath)).toBe(true);

    const analysis = await engine.analyze(rawPath);
    expect(analysis.width).toBe(640);
    expect(analysis.height).toBe(360);
    expect(analysis.durationSeconds).toBeCloseTo(12.5, 1);
    expect(analysis.frames.length).toBe(7);
    expect(analysis.frames[0]!.changed).toBe(1);
    expect(analysis.frames[1]!.changed).toBeGreaterThan(0.5);
    expect(analysis.frames[2]!.changed).toBe(0);
    expect(analysis.frames[5]!.changed).toBeGreaterThan(0.5);

    const produced = await produceDemoVideo({
      rawPath,
      outputPath,
      track: null,
      plain: false,
      engines: [engine],
      logger: silentLogger,
    });

    expect(produced.engine).toBe("ffmpeg");
    expect(produced.bytes).toBeGreaterThan(0);
    expect(produced.bytes).toBeLessThanOrEqual(DEMO_MAX_BYTES);
    expect(fs.existsSync(outputPath)).toBe(true);
    expect(fs.existsSync(rawPath)).toBe(false);

    const probed = probeOutput(tools!.ffprobePath, outputPath);
    expect(probed.codec).toBe("h264");
    expect(probed.width).toBeGreaterThan(0);
    expect(probed.height).toBeGreaterThan(0);
    expect(probed.duration).toBeGreaterThan(0.5);
    expect(probed.duration).toBeLessThan(12.5);
  }, 60_000);
});
