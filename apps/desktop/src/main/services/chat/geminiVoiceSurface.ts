// ---------------------------------------------------------------------------
// On-demand visual surface inspection for DAEX Voice (`look_at_surface`).
//
// Captures a single bounded frame (plus DOM/UI summary when available) from an
// active lane surface (DAEX Browser, App Control, iOS Simulator, or Android
// Emulator) without clicking or typing.
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import fs from "node:fs";
import type { AgentChatGeminiVoiceToolResult, VoiceSurfaceKind } from "../../../shared/types";
import { expectedErrorKind } from "../../../shared/expectedError";
import { captureError } from "../../../shared/sentry/capture";
import type { AdeActionDomain } from "../adeActions/domains";
import type { Logger } from "../logging/logger";
import { scrubVoiceTraceText } from "./voiceLiveTrace";

const MAX_VIDEO_FRAME_RAW_BYTES = 44 * 1024;
/** Max raw PNG/JPEG forwarded from a headless Node brain for renderer canvas compression. */
const MAX_PASSTHROUGH_IMAGE_BYTES = 6 * 1024 * 1024;
/** Max file read size on Electron main before `nativeImage` downscales to <=44 KiB JPEG. */
const MAX_SOURCE_IMAGE_READ_BYTES = 20 * 1024 * 1024;

const SURFACE_ORDER: readonly VoiceSurfaceKind[] = ["browser", "app_control", "ios", "android"];

const SURFACE_LABELS: Record<VoiceSurfaceKind, string> = {
  browser: "DAEX Browser",
  app_control: "App Control",
  ios: "iOS Simulator",
  android: "Android Emulator",
};

const EXPECTED_SURFACE_ERROR_PATTERN =
  /no active|no app control session|has no browser tab|needs a lane|not open|not running|is off|no available ios|no simulator|no booted|unavailable on this host|not available on|only available on macos/i;

export type SurfaceCallDomain = (
  domain: AdeActionDomain,
  action: string,
  ...callArgs: unknown[]
) => Promise<unknown>;

export type SurfaceWrapFn = (
  ok: boolean,
  label: string,
  detail: string | undefined,
  result: Record<string, unknown>,
  extra?: {
    videoFrame?: { mimeType: "image/jpeg" | "image/png"; dataBase64: string; surfaceLabel: string };
  },
) => AgentChatGeminiVoiceToolResult;

type SurfaceLookContext = {
  sessionId: string;
  laneId: string | null;
  logger?: Pick<Logger, "warn">;
};

type SurfaceAttempt =
  | { kind: "matched"; result: AgentChatGeminiVoiceToolResult }
  | { kind: "empty"; detail: string; error: string }
  | { kind: "skip" };

function asString(value: unknown, maxLen = 400): string {
  return typeof value === "string" ? value.trim().slice(0, maxLen) : "";
}

function isVoiceSurfaceKind(value: string): value is VoiceSurfaceKind {
  return (SURFACE_ORDER as readonly string[]).includes(value);
}

function isExpectedSurfaceError(error: unknown): boolean {
  if (expectedErrorKind(error) !== null) return true;
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return EXPECTED_SURFACE_ERROR_PATTERN.test(msg);
}

function reportSurfaceFailure(
  ctx: SurfaceLookContext,
  surface: VoiceSurfaceKind,
  requested: string,
  stage: "status" | "capture" | "read_file",
  error: unknown,
): string {
  const raw = error instanceof Error ? error.message : String(error ?? "Unknown error");
  const scrubbed = scrubVoiceTraceText(raw, 200) || `Could not inspect ${SURFACE_LABELS[surface]}.`;
  if (!isExpectedSurfaceError(error)) {
    ctx.logger?.warn("daex_voice.surface_probe_failed", {
      surface,
      requested,
      stage,
      error: scrubbed,
    });
    captureError(error, {
      fingerprint: ["daex_voice", "tool_failed", "look_at_surface", surface, stage],
      tags: { area: "daex_voice", tool: "look_at_surface", surface },
      extra: { requested, stage },
      handled: true,
    });
  }
  return scrubbed;
}

/**
 * Prepares an image for the WebRTC DataChannel. When running inside Electron
 * main, downscales to <=44 KiB JPEG immediately; when running in a headless
 * Node brain (`apps/ade-cli`), returns a bounded PNG/JPEG payload that the
 * renderer compresses via `OffscreenCanvas`/`<canvas>` before sending.
 */
export function prepareFrameForVoice(
  base64OrDataUrl: string,
): { mimeType: "image/jpeg" | "image/png"; dataBase64: string } | null {
  const cleaned = base64OrDataUrl.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "").trim();
  if (!cleaned) return null;
  const rawBuf = Buffer.from(cleaned, "base64");
  if (rawBuf.length === 0) return null;
  const isJpeg = rawBuf[0] === 0xff && rawBuf[1] === 0xd8;
  const isPng = rawBuf.length >= 8 && rawBuf[0] === 0x89 && rawBuf[1] === 0x50 && rawBuf[2] === 0x4e && rawBuf[3] === 0x47;
  if (isJpeg && rawBuf.length <= MAX_VIDEO_FRAME_RAW_BYTES) {
    return { mimeType: "image/jpeg", dataBase64: cleaned };
  }
  try {
    // Electron `nativeImage` is available in Electron main; absent in headless Node brains.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require("electron") as {
      nativeImage?: {
        createFromBuffer: (buf: Buffer) => {
          isEmpty: () => boolean;
          getSize: () => { width: number; height: number };
          resize: (opts: { width: number }) => { toJPEG: (q: number) => Buffer };
          toJPEG: (q: number) => Buffer;
        };
      };
    };
    const nativeImage = electron?.nativeImage;
    if (nativeImage) {
      const img = nativeImage.createFromBuffer(rawBuf);
      if (!img.isEmpty()) {
        const size = img.getSize();
        for (const [maxW, quality] of [[1024, 72], [768, 65], [640, 55], [480, 48]] as const) {
          const target = size.width > maxW ? img.resize({ width: maxW }) : img;
          const jpeg = target.toJPEG(quality);
          if (jpeg.length > 0 && jpeg.length <= MAX_VIDEO_FRAME_RAW_BYTES) {
            return { mimeType: "image/jpeg", dataBase64: jpeg.toString("base64") };
          }
        }
      }
    }
  } catch {
    // Headless Node brain: hand bounded raw image to renderer for canvas compression.
  }
  if ((isJpeg || isPng) && rawBuf.length <= MAX_PASSTHROUGH_IMAGE_BYTES) {
    return { mimeType: isJpeg ? "image/jpeg" : "image/png", dataBase64: cleaned };
  }
  return null;
}

function summarizeDomOrText(obs: Record<string, unknown> | null): string {
  if (!obs) return "";
  if (typeof obs.text === "string" && obs.text.trim()) return scrubVoiceTraceText(obs.text, 1_600);
  if (typeof obs.domSummary === "string" && obs.domSummary.trim()) return scrubVoiceTraceText(obs.domSummary, 1_600);
  if (typeof obs.summary === "string" && obs.summary.trim()) return scrubVoiceTraceText(obs.summary, 1_600);
  const dom = obs.dom as Record<string, unknown> | undefined;
  if (dom && typeof dom === "object") {
    const parts: string[] = [];
    if (typeof dom.text === "string" && dom.text.trim()) parts.push(dom.text.trim());
    if (Array.isArray(dom.elements)) {
      const labels = dom.elements
        .slice(0, 30)
        .map((el) => {
          if (!el || typeof el !== "object") return "";
          const rec = el as Record<string, unknown>;
          return [rec.role, rec.label ?? rec.text ?? rec.name].filter(Boolean).join(": ");
        })
        .filter(Boolean);
      if (labels.length > 0) parts.push(labels.join(" | "));
    }
    if (parts.length > 0) return scrubVoiceTraceText(parts.join(" — "), 1_600);
  }
  return "";
}

async function extractRawImage(
  obs: Record<string, unknown> | null,
  ctx: SurfaceLookContext,
  surface: VoiceSurfaceKind,
  requested: string,
): Promise<string> {
  if (!obs) return "";
  const inline = obs.dataUrl
    ?? obs.screenshotDataUrl
    ?? obs.base64
    ?? (obs.screenshot as { dataUrl?: unknown; base64?: unknown } | undefined)?.dataUrl
    ?? (obs.screenshot as { base64?: unknown } | undefined)?.base64;
  if (typeof inline === "string" && inline.trim()) return inline.trim();
  const filePath = asString(obs.filePath, 4_096) || asString(obs.path, 4_096);
  if (!filePath) return "";
  try {
    const stat = await fs.promises.stat(filePath);
    if (stat.isFile() && stat.size > 0 && stat.size <= MAX_SOURCE_IMAGE_READ_BYTES) {
      return (await fs.promises.readFile(filePath)).toString("base64");
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      reportSurfaceFailure(ctx, surface, requested, "read_file", error);
    }
  }
  return "";
}

async function inspectObserveSurface(
  surface: "browser" | "app_control",
  ctx: SurfaceLookContext,
  services: Partial<Record<AdeActionDomain, Record<string, unknown> | null | undefined>> | null,
  callDomain: SurfaceCallDomain,
  requested: string,
  wrap: SurfaceWrapFn,
  includeDom: boolean,
): Promise<SurfaceAttempt> {
  const domain: AdeActionDomain = surface === "browser" ? "built_in_browser" : "app_control";
  if (!services?.[domain]) return { kind: "skip" };
  const label = SURFACE_LABELS[surface];
  if (surface === "app_control" && !ctx.laneId) {
    return requested === "auto"
      ? { kind: "skip" }
      : { kind: "empty", detail: "no lane", error: "App Control requires an attached lane." };
  }
  const obs = await callDomain(domain, "observe", {
    ...(surface === "browser" ? { chatSessionId: ctx.sessionId } : {}),
    ...(ctx.laneId ? { laneId: ctx.laneId } : {}),
    includeScreenshot: true,
    includeDataUrl: true,
    includeDom,
    includeDiagnostics: false,
    // A saved observation would push out the ones the agent is working from.
    ephemeral: true,
  }) as Record<string, unknown> | null;
  if (!obs || obs.ok === false) {
    return {
      kind: "empty",
      detail: "not open",
      error: asString(obs?.error) || `No active ${label} session is open right now.`,
    };
  }
  const frame = prepareFrameForVoice(await extractRawImage(obs, ctx, surface, requested));
  const summary = summarizeDomOrText(obs);
  const title = asString(obs.title, 120) || (surface === "browser" ? asString(obs.url, 120) : "");
  if (!frame && !summary && !title) {
    return {
      kind: "empty",
      detail: "no content",
      error: `${label} did not return a frame or UI summary.`,
    };
  }
  const detail = surface === "browser"
    ? (title || label).slice(0, 48)
    : (frame ? "frame sent" : "summary");
  const payload = surface === "browser"
    ? {
        surface,
        url: obs.url ?? null,
        title: obs.title ?? null,
        frameAttached: Boolean(frame),
        textSummary: summary,
      }
    : {
        surface,
        title: obs.title ?? null,
        frameAttached: Boolean(frame),
        summary,
      };
  return {
    kind: "matched",
    result: wrap(
      true,
      `Looking at ${label}`,
      detail,
      payload,
      frame ? { videoFrame: { ...frame, surfaceLabel: label } } : undefined,
    ),
  };
}

type IosStatusShape = {
  activeSession?: { deviceUdid?: unknown } | null;
  deviceSession?: { deviceUdid?: unknown } | null;
  stream?: { running?: unknown; deviceUdid?: unknown } | null;
  laneDevice?: { udid?: unknown } | null;
  activeDevice?: { udid?: unknown; state?: unknown } | null;
};

async function inspectDeviceSurface(
  surface: "ios" | "android",
  ctx: SurfaceLookContext,
  services: Partial<Record<AdeActionDomain, Record<string, unknown> | null | undefined>> | null,
  callDomain: SurfaceCallDomain,
  requested: string,
  /** Only one that is open in this lane: a named one is captured without that check. */
  onlyOpen: boolean,
  wrap: SurfaceWrapFn,
): Promise<SurfaceAttempt> {
  const domain: AdeActionDomain = surface === "ios" ? "ios_simulator" : "android_emulator";
  const svc = services?.[domain];
  if (!svc || !ctx.laneId) return { kind: "skip" };
  const label = SURFACE_LABELS[surface];
  let deviceUdid: string | undefined;

  if (surface === "ios" && typeof svc.getStatus === "function") {
    let status: IosStatusShape | null = null;
    try {
      status = await callDomain(domain, "getStatus", { laneId: ctx.laneId }) as IosStatusShape | null;
    } catch (error) {
      const msg = reportSurfaceFailure(ctx, surface, requested, "status", error);
      if (requested !== "auto") return { kind: "empty", detail: "unavailable", error: msg };
      return { kind: "skip" };
    }
    const laneUdid = asString(status?.laneDevice?.udid, 120);
    const activeUdid = asString(status?.activeDevice?.udid, 120);
    const activeBooted = status?.activeDevice?.state === "Booted";
    // Allow an app session, hub device session, live pane stream, or booted lane-owned
    // simulator — while still excluding unrelated booted simulators on the Mac.
    const hasOpenLaneSimulator = Boolean(
      status?.activeSession
      || status?.deviceSession
      || status?.stream?.running === true
      || (laneUdid && activeUdid === laneUdid && activeBooted),
    );
    if (onlyOpen && !hasOpenLaneSimulator) {
      return { kind: "skip" };
    }
    deviceUdid =
      asString(status?.activeSession?.deviceUdid, 120)
      || asString(status?.deviceSession?.deviceUdid, 120)
      || (status?.stream?.running === true ? asString(status?.stream?.deviceUdid, 120) : "")
      || laneUdid
      || undefined;
  }

  if (surface === "android" && onlyOpen && typeof svc.getStatus === "function") {
    try {
      const status = await callDomain(domain, "getStatus", { laneId: ctx.laneId }) as {
        lane?: { state?: unknown } | null;
      } | null;
      if (status?.lane?.state !== "booted") {
        return { kind: "skip" };
      }
    } catch (error) {
      reportSurfaceFailure(ctx, surface, requested, "status", error);
      return { kind: "skip" };
    }
  }

  const shot = await callDomain(domain, "screenshot", {
    laneId: ctx.laneId,
    ...(deviceUdid ? { deviceUdid } : {}),
    proof: false,
  }) as Record<string, unknown> | null;
  const frame = shot && shot.ok !== false
    ? prepareFrameForVoice(await extractRawImage(shot, ctx, surface, requested))
    : null;
  if (!frame) {
    return {
      kind: "empty",
      detail: "no frame",
      error: asString(shot?.error) || `No active ${label} frame could be captured right now.`,
    };
  }
  return {
    kind: "matched",
    result: wrap(
      true,
      `Looking at ${label}`,
      "frame sent",
      { surface, frameAttached: true },
      { videoFrame: { ...frame, surfaceLabel: label } },
    ),
  };
}

/**
 * A watch asks every second and names the frame it has, so a still screen costs
 * no image. A client that names none always gets the image.
 */
function watchTickResult(
  result: AgentChatGeminiVoiceToolResult,
  knownFrameId: unknown,
): AgentChatGeminiVoiceToolResult {
  if (!result.videoFrame) return result;
  const frameId = createHash("sha1").update(result.videoFrame.dataBase64).digest("hex");
  return frameId === knownFrameId
    ? { ...result, videoFrame: undefined, result: { ...result.result, frameId, unchanged: true } }
    : { ...result, result: { ...result.result, frameId } };
}

export async function handleLookAtSurface(
  ctx: SurfaceLookContext,
  services: Partial<Record<AdeActionDomain, Record<string, unknown> | null | undefined>> | null,
  callDomain: SurfaceCallDomain,
  params: Record<string, unknown>,
  wrap: SurfaceWrapFn,
): Promise<AgentChatGeminiVoiceToolResult> {
  const rawSurface = asString(params.surface) || "auto";
  if (rawSurface !== "auto" && !isVoiceSurfaceKind(rawSurface)) {
    return wrap(false, "Surface look", "invalid surface", {
      error: `Unknown surface "${rawSurface}". Choose auto, browser, app_control, ios, or android.`,
    });
  }
  const requested: "auto" | VoiceSurfaceKind = rawSurface === "auto" ? "auto" : rawSurface;
  // A watch uses only the image, and asks for the preview it started on, again and again, also after that one closed.
  const watchTick = params.liveWatchTick === true;
  const onlyOpen = requested === "auto" || watchTick;
  const candidates: readonly VoiceSurfaceKind[] = requested === "auto" ? SURFACE_ORDER : [requested];

  for (const surface of candidates) {
    const label = SURFACE_LABELS[surface];
    if (surface === "ios" && process.platform !== "darwin") {
      if (requested === "ios") {
        return wrap(false, label, "macOS only", {
          error: "Local iOS Simulator inspection is only available on macOS. Browser, App Control, and Android work on Windows and Linux.",
        });
      }
      continue;
    }
    try {
      const attempt = surface === "browser" || surface === "app_control"
        ? await inspectObserveSurface(surface, ctx, services, callDomain, requested, wrap, !watchTick)
        : await inspectDeviceSurface(surface, ctx, services, callDomain, requested, onlyOpen, wrap);
      if (attempt.kind === "matched") {
        return watchTick ? watchTickResult(attempt.result, params.knownFrameId) : attempt.result;
      }
      if (attempt.kind === "empty" && requested !== "auto") {
        return wrap(false, `Look at ${label}`, attempt.detail, { error: attempt.error });
      }
      if (requested !== "auto") return wrap(false, `Look at ${label}`, "not open", { error: `No active ${label} is open right now.` });
    } catch (error) {
      const msg = reportSurfaceFailure(ctx, surface, requested, "capture", error);
      if (requested !== "auto") {
        return wrap(false, `Look at ${label}`, isExpectedSurfaceError(error) ? "not open" : "failed", { error: msg });
      }
    }
  }
  return wrap(false, "Surface look", "none open", {
    error: "No inspectable Browser, App Control, Simulator, or Android Emulator surface is currently open.",
  });
}
