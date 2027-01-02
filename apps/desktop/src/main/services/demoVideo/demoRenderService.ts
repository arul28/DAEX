/**
 * Turns a finished raw recording into the one file ADE keeps: the demo.
 *
 * measure (engine) → plan (`demoPlanner.ts`) → render (engine) → check the
 * size → delete the raw file.
 *
 * - The first engine that can read the raw file does the work: the Swift
 *   `ade-media` for an MP4/MOV on macOS, the desktop app's Chromium engine for
 *   an `.aderaw` capture, the system's ffmpeg for an MP4 anywhere else. When
 *   one fails, the next that reads the file tries before the raw file is filed.
 * - A render over {@link DEMO_MAX_BYTES} is done again at a fitted bitrate, a
 *   step smaller when needed (see `renderToFit`). No file over the limit is
 *   ever returned.
 * - A demo render that fails is tried once more as a plain render. When that
 *   fails too, a raw MP4 under the limit is filed as it is (the fallback is
 *   recorded in the metadata); a larger one, or a raw `.aderaw` (which cannot
 *   be played), is an error, and the raw file is left for the caller.
 * - The raw file never outlives this call when a file is returned: it is
 *   deleted after a render, or it becomes the output on the fallback. On a
 *   thrown error it is left for the caller, which decides.
 * - A raw MP4 about to be filed as it is is read first: one that holds
 *   nothing to show (empty, never finalised, no frames) throws
 *   {@link DemoRecordingUnusableError} and is never filed as proof; any other
 *   reports the length read from its own index, not zero.
 */

import fs from "node:fs";
import path from "node:path";
import {
  DEMO_MAX_BYTES,
  DEMO_MAX_RENDER_ATTEMPTS,
  type DemoAnalysis,
  type DemoArtifactMetadata,
  type DemoEngine,
  type DemoEngineId,
  type DemoPlan,
  type DemoTrack,
} from "../../../shared/demoVideo/demoContract";
import { captureProblem } from "../../../shared/sentry/capture";
import { linuxHostTags } from "../linuxDesktop/linuxScreenTelemetry";
import { demoMetadataFor, planDemo, planPlainDemo, refitPlanForSize } from "../../../shared/demoVideo/demoPlanner";
import type { Logger } from "../logging/logger";
import { type DemoMp4Inspection, inspectDemoMp4 } from "./demoMp4Source";
import { isStuckMediaProcessError } from "./demoChildStop";

/** The recording holds nothing to show. The caller must not file it as proof. */
export class DemoRecordingUnusableError extends Error {}

type DemoFailureStage = "missing_engine" | "analyze" | "render";

// Proof can leave this machine. Keep the engine's diagnostics in local logs.
function demoFailureReason(stage: DemoFailureStage): string {
  switch (stage) {
    case "missing_engine": return "no demo engine was available";
    case "analyze": return "the recording could not be read for demo editing";
    case "render": return "the demo video could not be rendered";
  }
}

/** The caller can retain the original locally. Only the sanitized reason belongs in proof. */
export class DemoRawOversizeError extends Error {
  readonly fallbackReason: string;
  readonly bytes: number;
  readonly durationSeconds: number | null;

  constructor(reason: string, stage: DemoFailureStage, bytes: number, durationSeconds: number | null) {
    const limitMb = Math.round(DEMO_MAX_BYTES / (1024 * 1024));
    super(`The demo video could not be made (${reason}), and the recording is over ${limitMb} MB as it was recorded.`);
    this.bytes = bytes;
    this.durationSeconds = durationSeconds;
    this.fallbackReason = `${demoFailureReason(stage)} and the raw recording exceeds ${limitMb} MB`;
  }
}

/** A recording's three lengths: the video, the real time it covers, and what was cut. */
export type DemoRecordingLengths = { durationMs: number; wallDurationMs: number; idleCutMs: number };

/** The lengths a filed demo reports. */
export function demoLengths(meta: DemoArtifactMetadata): DemoRecordingLengths {
  const durationMs = Math.round(meta.outputSeconds * 1000);
  const wallDurationMs = Math.round(meta.sourceSeconds * 1000);
  return { durationMs, wallDurationMs, idleCutMs: Math.max(0, wallDurationMs - durationMs) };
}

export type ProducedDemoVideo = {
  path: string;
  bytes: number;
  engine: DemoEngineId | null;
  metadata: DemoArtifactMetadata;
};

const PLAYABLE_RAW = new Set([".mp4", ".mov", ".m4v"]);

/** Engine sets whose total failure was already reported by this process. */
const reportedEngineFailures = new Set<string>();

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Allowlisted Apple/macOS NSError / OSStatus domain names paired with a signed
 * integer error code. Only structured error token forms (`[Domain Code]`,
 * `(underlying Domain Code)`, `Error Domain=Domain Code=Code`, or legacy
 * allowlisted `*ErrorDomain Code` / `kCFErrorDomain* Code`) are matched so raw
 * filenames (e.g. `com.apple.acme-layoffs 2026.mov`) or ffmpeg stderr can never
 * reach Sentry (ADE-BRAIN-AQ).
 */
const ALLOWED_APPLE_ERROR_DOMAIN =
  "(?:AVFoundation|NS[A-Z][A-Za-z0-9]*|Core[A-Z][A-Za-z0-9]*|CM|VT|CV|CG|CF|OSStatus|Mach)[A-Za-z0-9]*ErrorDomain|kCFErrorDomain[A-Za-z0-9]+|com\\.apple\\.(?:avfoundation|coremedia|corevideo|coreaudio|videotoolbox|media(?:[a-z0-9._-]{0,32}))";

const STRUCTURED_MACOS_ERROR_RE = new RegExp(
  `(?:\\[|\\(underlying\\s+)(${ALLOWED_APPLE_ERROR_DOMAIN})\\s+(-?\\d{1,10})(?:\\]|\\))|\\bError\\s+Domain=(${ALLOWED_APPLE_ERROR_DOMAIN})\\s+Code=(-?\\d{1,10})\\b|\\b((?:AVFoundation|NS[A-Z][A-Za-z0-9]*|Core[A-Z][A-Za-z0-9]*|CM|VT|CV|CG|CF|OSStatus|Mach)[A-Za-z0-9]*ErrorDomain|kCFErrorDomain[A-Za-z0-9]+)\\s+(-?\\d{1,10})\\b`,
  "g",
);

type SanitizedMacosErrorCode = {
  domain: string;
  code: number;
};

/** Extracts up to 4 unique sanitized macOS error domain/code pairs from an engine failure message. */
function extractSanitizedMacosErrorCodes(message: string): SanitizedMacosErrorCode[] {
  const seen = new Set<string>();
  const found: SanitizedMacosErrorCode[] = [];
  for (const match of message.matchAll(STRUCTURED_MACOS_ERROR_RE)) {
    const domain = match[1] ?? match[3] ?? match[5];
    const codeText = match[2] ?? match[4] ?? match[6];
    const code = Number(codeText);
    if (!domain || !Number.isSafeInteger(code)) continue;
    const key = `${domain} ${code}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({ domain, code });
    if (found.length >= 4) break;
  }
  return found;
}

type SwiftFailureKind = "spawn_failed" | "timeout" | "killed" | "exit_code" | "media_error" | "unknown";

function classifySwiftFailureKind(message: string, hasErrorCodes: boolean): SwiftFailureKind {
  if (/^Could not start ade-media\b/.test(message)) return "spawn_failed";
  if (/\btimed out after\b/i.test(message)) return "timeout";
  if (/\bwas killed by\b/.test(message)) return "killed";
  if (hasErrorCodes) return "media_error";
  return /\bexited with code\b/.test(message) ? "exit_code" : "unknown";
}

function removeQuietly(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // A leftover temp file is not worth failing a filed demo over.
  }
}

/** A plan whose output is no smaller than the last one's: the ladder is at its bottom. */
function sameOutputSize(a: DemoPlan, b: DemoPlan): boolean {
  return a.output.width === b.output.width && a.output.height === b.output.height && a.output.fps === b.output.fps;
}

/**
 * Renders until the file fits under {@link DEMO_MAX_BYTES}: at a fitted
 * bitrate, then a ladder step smaller each time. After
 * {@link DEMO_MAX_RENDER_ATTEMPTS} renders it keeps going only while a
 * smaller step is left, so a result never goes out over the limit; the
 * bottom step holds a five-minute recording in under 2 MB. When even that is
 * over, it throws, and the caller keeps the raw file.
 */
async function renderToFit(args: {
  engine: DemoEngine;
  rawPath: string;
  outputPath: string;
  plan: DemoPlan;
  logger: Logger;
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
}): Promise<{ plan: DemoPlan; bytes: number }> {
  let plan = args.plan;
  const maxAttempts = DEMO_MAX_RENDER_ATTEMPTS * 2;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    args.signal?.throwIfAborted();
    await args.engine.render(
      { input: args.rawPath, output: args.outputPath, plan },
      {
        signal: args.signal,
        onProgress: args.onProgress
          ? (fraction) => args.onProgress!(Math.min(1, (Math.min(attempt, DEMO_MAX_RENDER_ATTEMPTS) - 1 + fraction) / DEMO_MAX_RENDER_ATTEMPTS))
          : undefined,
      },
    );
    const bytes = fs.statSync(args.outputPath).size;
    if (bytes <= DEMO_MAX_BYTES) return { plan, bytes };
    args.logger.info("demo_video.refit", { attempt, bytes, bitrate: plan.output.bitrate, width: plan.output.width, fps: plan.output.fps });
    const next = refitPlanForSize(plan, bytes, { stepDown: attempt >= 2 });
    if (attempt >= DEMO_MAX_RENDER_ATTEMPTS && sameOutputSize(next, plan)) break;
    plan = next;
  }
  throw new Error(`the video could not be made smaller than ${Math.round(DEMO_MAX_BYTES / (1024 * 1024))} MB`);
}

export async function produceDemoVideo(args: {
  rawPath: string;
  outputPath: string;
  track: DemoTrack | null;
  plain: boolean;
  engines: Array<DemoEngine | null | undefined>;
  /** Why no engine is here, when the caller knows (`DemoEngineSet.missingEngineReason`). */
  missingEngineReason?: string | null;
  logger: Logger;
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
}): Promise<ProducedDemoVideo> {
  const { rawPath, outputPath, logger } = args;
  if (!fs.existsSync(rawPath)) throw new Error("The recording's raw file is gone, so no video can be made.");
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  // Every engine that reads the file, in order. One that fails (the desktop's
  // Chromium engine offered while a bridge probe is still settling, then gone)
  // hands the recording to the next instead of filing it uncut.
  const engines = args.engines.filter((candidate): candidate is DemoEngine => Boolean(candidate?.canRead(rawPath)));
  const rawIsPlayable = PLAYABLE_RAW.has(path.extname(rawPath).toLowerCase());
  const startedAt = Date.now();
  const fileRawAsIs = async (
    reason: string, analysis: DemoAnalysis | null, stage: DemoFailureStage,
  ): Promise<ProducedDemoVideo> => {
    if (!rawIsPlayable) throw new Error(`The demo video could not be made: ${reason}`);
    // The movie's own index: an empty or unfinished one is never proof, and
    // one with no analysis still reports its real length, not zero.
    const inspection: DemoMp4Inspection = await inspectDemoMp4(rawPath);
    if (inspection.status === "unusable") {
      logger.warn("demo_video.unusable_raw", { reason: inspection.reason, rawPath });
      throw new DemoRecordingUnusableError(`The recording was not filed. ${inspection.reason}`);
    }
    // The raw file answers to the same 10 MB limit as a demo. One over it is
    // left for the caller, which keeps it and reports why.
    const bytes = fs.statSync(rawPath).size;
    const duration = analysis?.durationSeconds ?? (inspection.status === "ok" ? inspection.durationSeconds : null);
    if (bytes > DEMO_MAX_BYTES) {
      throw new DemoRawOversizeError(reason, stage, bytes, duration);
    }
    removeQuietly(outputPath);
    if (path.resolve(rawPath) !== path.resolve(outputPath)) fs.renameSync(rawPath, outputPath);
    const seconds = duration ?? 0;
    logger.warn("demo_video.fallback_raw", { reason, rawPath });
    return {
      path: outputPath,
      bytes: fs.statSync(outputPath).size,
      engine: null,
      metadata: {
        plain: true,
        engine: null,
        sourceSeconds: seconds,
        outputSeconds: seconds,
        cutSeconds: 0,
        spedUpSourceSeconds: 0,
        steps: [],
        fallbackReason: demoFailureReason(stage),
      },
    };
  };

  if (!engines.length) {
    const missing = args.missingEngineReason?.trim();
    return await fileRawAsIs(
      missing
        || (rawIsPlayable ? "this machine has no demo engine, so the recording is filed as it was recorded" : "no engine on this machine can read the recording"),
      null,
      "missing_engine",
    );
  }

  let lastAnalysis: DemoAnalysis | null = null;
  let lastReason = "";
  let failedStage: "analyze" | "render" = "analyze";
  // Keep failure kind and extracted domain/code pairs coupled per Swift attempt
  // so telemetry tags never mix codes from an earlier attempt with a later kind.
  const lastSwiftFailure: { current: { kind: SwiftFailureKind; codes: SanitizedMacosErrorCode[] } | null } = { current: null };
  const recordSwiftFailure = (error: unknown): void => {
    const text = errorText(error);
    const codes = extractSanitizedMacosErrorCodes(text);
    lastSwiftFailure.current = {
      kind: classifySwiftFailureKind(text, codes.length > 0),
      codes,
    };
  };
  for (const engine of engines) {
    let analysis: DemoAnalysis;
    try {
      analysis = await engine.analyze(rawPath, { signal: args.signal });
    } catch (error) {
      // A process stuck on the recording's drive: every other engine, and the
      // raw-file fallback, would read the same drive and hang the same way.
      if (args.signal?.aborted || isStuckMediaProcessError(error)) throw error;
      if (engine.id === "swift") recordSwiftFailure(error);
      lastReason = `the recording could not be read (${errorText(error)})`;
      failedStage = "analyze";
      logger.warn("demo_video.analyze_failed", { engine: engine.id, error: errorText(error) });
      continue;
    }
    lastAnalysis = analysis;

    const attempts: Array<{ plain: boolean; plan: () => DemoPlan }> = args.plain
      ? [{ plain: true, plan: () => planPlainDemo(analysis) }]
      : [
        { plain: false, plan: () => planDemo({ track: args.track, analysis, plain: false }) },
        { plain: true, plan: () => planPlainDemo(analysis) },
      ];

    let lastError: unknown = null;
    for (const attempt of attempts) {
      try {
        const { plan, bytes } = await renderToFit({
          engine,
          rawPath,
          outputPath,
          plan: attempt.plan(),
          logger,
          signal: args.signal,
          onProgress: args.onProgress,
        });
        removeQuietly(rawPath);
        const metadata = demoMetadataFor({ plan, analysis, track: args.track, plain: attempt.plain, engine: engine.id });
        if (attempt.plain && !args.plain && lastError) {
          metadata.fallbackReason = "the demo could not be made, so this is the plain recording";
        }
        logger.info("demo_video.produced", {
          engine: engine.id,
          plain: attempt.plain,
          bytes,
          sourceSeconds: metadata.sourceSeconds,
          outputSeconds: metadata.outputSeconds,
          width: plan.output.width,
          fps: plan.output.fps,
          bitrate: plan.output.bitrate,
          elapsedMs: Date.now() - startedAt,
        });
        return { path: outputPath, bytes, engine: engine.id, metadata };
      } catch (error) {
        // Stuck on the drive: no synchronous removal, no plain retry, no other
        // engine and no raw fallback there (a synchronous call would freeze
        // this process with it).
        if (args.signal?.aborted || isStuckMediaProcessError(error)) throw error;
        if (engine.id === "swift") recordSwiftFailure(error);
        lastError = error;
        removeQuietly(outputPath);
        logger.warn("demo_video.render_failed", { engine: engine.id, plain: attempt.plain, error: errorText(error) });
      }
    }
    lastReason = `the video could not be rendered (${errorText(lastError)})`;
    failedStage = "render";
  }
  // Every engine that could read the file failed: the user gets the uncut
  // recording, and nothing else would tell ADE the demo pipeline is broken here.
  // Once per process: a machine that cannot render fails every recording.
  // The stage, not the engines' errors: an ffmpeg error carries its stderr,
  // and terminal output never goes to Sentry (the per-engine warn lines above
  // keep the detail in the local log).
  const engineIds = engines.map((engine) => engine.id).join(",");
  if (!reportedEngineFailures.has(engineIds)) {
    reportedEngineFailures.add(engineIds);
    const stage = failedStage === "render" ? "the video could not be rendered" : "the recording could not be read";
    const swiftFailureKind = lastSwiftFailure.current?.kind ?? null;
    const swiftErrorCodes = lastSwiftFailure.current?.codes ?? [];
    const primarySwiftError = swiftErrorCodes[0] ?? null;
    captureProblem(`demo_video.all_engines_failed: ${stage}`, {
      level: "warning",
      tags: {
        feature: "demo_video",
        platform: process.platform,
        arch: process.arch,
        ...(process.platform === "linux" ? linuxHostTags() : {}),
        ...(swiftFailureKind ? { swift_failure_kind: swiftFailureKind } : {}),
        ...(primarySwiftError ? { swift_error_domain: primarySwiftError.domain, swift_error_code: primarySwiftError.code } : {}),
      },
      extra: {
        engines: engineIds,
        stage: failedStage,
        ...(swiftFailureKind ? { swiftFailureKind } : {}),
        ...(swiftErrorCodes.length > 0 ? { swiftErrors: swiftErrorCodes.map((entry) => `${entry.domain} ${entry.code}`) } : {}),
      },
      fingerprint: ["demo_video", "all_engines_failed", process.platform, engineIds, failedStage],
    });
  }
  // Report the last attempt above. For proof, any successful analysis means
  // we reached rendering, even if a later engine could not read the file.
  return await fileRawAsIs(lastReason, lastAnalysis, lastAnalysis !== null ? "render" : "analyze");
}
