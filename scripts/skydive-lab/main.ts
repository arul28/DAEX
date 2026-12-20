import { app, BrowserWindow, desktopCapturer, globalShortcut, ipcMain, nativeImage, screen, session } from "electron";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { createScreenControlService, invalidateActiveScreenControlForChat } from "../../apps/desktop/src/main/services/cua/screenControl/screenControlService";
import { LocalPerceptionService } from "../../apps/desktop/src/main/services/cua/perception/localPerceptionService";
import { formatWindowsSummary, type FastCuaTraceEvent } from "../../apps/desktop/src/main/services/cua/live/fastCuaLoop";
import type { HybridCuaExecutionMode } from "../../apps/desktop/src/main/services/cua/live/cuaHybridOrchestrator";
import { LiveControlSession, type LiveTaskResultPayload } from "../../apps/desktop/src/main/services/cua/live/liveControlSession";
import { encodeFloat32PcmToWav, prewarmGeminiDecision } from "../../apps/desktop/src/main/services/cua/live/geminiDecisionClient";
import { createPersistentTranscriber, type PersistentWorkerConfig } from "../../apps/desktop/src/main/services/transcription/persistentTranscriber";
import {
  authorizedMotorModeForRoute,
  CUA_ESCALATION_FALLBACK_BY_PRIMARY,
  CUA_VISION_HELPER_CATALOG,
  listAvailableCuaMotorOptions,
  resolveCuaMotorRoute,
  type CuaMotorPickerMode,
  type ResolvedCuaMotorRoute,
} from "../../apps/desktop/src/main/services/cua/live/cuaMotorPolicy";
import { createCuaMotorClient, type CuaMotorClient } from "../../apps/desktop/src/main/services/cua/live/cuaMotorClients";
import type { ImageEncodeOptions } from "../../apps/desktop/src/main/services/cua/live/setOfMarks";
import { VOICE_FAST_SYSTEM_PROMPT, VOICE_FAST_TOOLS } from "../../apps/desktop/src/main/services/cua/live/voiceFastTools";
import type { ScreenControlLook, ScreenControlLookScope } from "../../apps/desktop/src/shared/types/cuaScreenControl";

const DEFAULT_LAB_DIR = fs.existsSync("/Volumes/Dev")
  ? "/Volumes/Dev/scratch/skydive-lab"
  : path.join(process.cwd(), ".skydive-lab-out");
const LAB_DIR = process.env.SKYDIVE_LAB_OUT_DIR?.trim() || DEFAULT_LAB_DIR;
const TRACE_PATH = path.join(LAB_DIR, "trace.jsonl");
const LAB_CHAT_ID = "skydive-lab-local";
const PILL_HTML = path.resolve(process.env.SKYDIVE_LAB_DIR || path.join(process.cwd(), "scripts/skydive-lab"), "pill.html");
const PRELOAD_CJS = path.resolve(process.env.SKYDIVE_LAB_DIR || path.join(process.cwd(), "scripts/skydive-lab"), "preload.cjs");
const CAPTURE_HELPER =
  [
    "/Applications/ADE.app/Contents/Resources/native/ade-capture-helper",
    "/Applications/DAEX.app/Contents/Resources/native/ade-capture-helper",
  ].find((p) => fs.existsSync(p)) || "/Applications/ADE.app/Contents/Resources/native/ade-capture-helper";

fs.mkdirSync(LAB_DIR, { recursive: true });

let pillWin: BrowserWindow | null = null;
let copilotStarted = false;
let currentMode: "drive" | "assist" | "teach" = "drive";
let currentModel = "motor-only";
let execStrategy: HybridCuaExecutionMode = "motor-only";
let pickerMode: CuaMotorPickerMode = "same_provider";
let chatProvider = process.env.SKYDIVE_CHAT_PROVIDER?.trim() || "antigravity";
let pinnedCatalogId = process.env.SKYDIVE_MOTOR_ID?.trim() || "antigravity/gemini-helium-low";
let currentVoiceEngine = process.env.SKYDIVE_VOICE_ENGINE || "local:parakeet";
let quietMode = true;
let confirmExternalSends = true;
let sttReady = false;

// ── DAEX Local Persistent Parakeet STT (~100ms on Metal, $0 API keys, zero talking back!) ──
function resolveLocalSttConfig(): PersistentWorkerConfig | null {
  const binCandidates = [
    "/Applications/ADE.app/Contents/Resources/whisper/transcribe-cli",
    "/Applications/DAEX.app/Contents/Resources/whisper/transcribe-cli",
    path.join(process.cwd(), "apps/desktop/resources/whisper/transcribe-cli"),
  ];
  const binaryPath = binCandidates.find((p) => fs.existsSync(p));
  if (!binaryPath) return null;
  const home = os.homedir();
  const modelCandidates = [
    path.join(LAB_DIR, "parakeet-ultra-Q4_K_M.gguf"),
    path.join(home, "Library/Application Support/ade-desktop/whisper/parakeet-ultra-Q4_K_M.gguf"),
    path.join(home, "Library/Application Support/ADE/whisper/parakeet-ultra-Q4_K_M.gguf"),
    path.join(home, "Library/Application Support/DAEX/whisper/parakeet-ultra-Q4_K_M.gguf"),
  ];
  const modelPath = modelCandidates.find((p) => fs.existsSync(p));
  if (!modelPath) return null;
  return {
    binaryPath,
    modelPath,
    threads: Math.max(4, Math.min(8, os.cpus().length)),
  };
}

const localSttConfig = resolveLocalSttConfig();
const noopLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
} as never;
const localTranscriber = createPersistentTranscriber({
  logger: noopLogger,
  idleUnloadMs: 15 * 60_000,
  loadTimeoutMs: 25_000,
  failureCooldownMs: 10_000,
});

// ── CoreGraphics Set-of-Marks Vision Helper (draws crisp cyan [N] AX badges in ~15ms) ──
type LabVisionWorker = {
  encodeImage(filePath: string, maxWidth?: number, options?: ImageEncodeOptions): Promise<{ mimeType: string; base64: string }>;
  dispose(): void;
};

function startLabVisionWorker(): LabVisionWorker | null {
  const candidates = [
    path.join(LAB_DIR, "vision-helper"),
    "/Volumes/Dev/scratch/cua-bench/bench-vision-helper-local",
  ];
  const binPath = candidates.find((p) => fs.existsSync(p));
  if (!binPath) return null;
  let child: ChildProcess | null = null;
  let nextId = 0;
  const waiting = new Map<string, (msg: Record<string, unknown>) => void>();

  const ensureChild = () => {
    if (child && child.exitCode == null && !child.killed) return child;
    const c = spawn(binPath, [], { stdio: ["pipe", "pipe", "pipe"] });
    c.stderr.resume();
    c.stdin.on("error", () => {});
    readline.createInterface({ input: c.stdout }).on("line", (line) => {
      try {
        const msg = JSON.parse(line) as Record<string, unknown>;
        const fn = waiting.get(String(msg.id ?? ""));
        if (fn) {
          waiting.delete(String(msg.id ?? ""));
          fn(msg);
        }
      } catch {
        // ignore
      }
    });
    c.once("close", () => {
      if (child === c) child = null;
      for (const fn of [...waiting.values()]) fn({ ok: false, reason: "closed" });
      waiting.clear();
    });
    child = c;
    return c;
  };

  return {
    async encodeImage(filePath: string, maxWidth = 1280, options?: ImageEncodeOptions) {
      const c = ensureChild();
      const id = `som_${++nextId}`;
      const reply = await new Promise<Record<string, unknown>>((resolve) => {
        const timer = setTimeout(() => {
          waiting.delete(id);
          resolve({ ok: false, reason: "timeout" });
        }, 8_000);
        waiting.set(id, (m) => {
          clearTimeout(timer);
          resolve(m);
        });
        c.stdin!.write(
          `${JSON.stringify({
            id,
            op: "jpeg",
            path: filePath,
            maxWidth,
            quality: 0.72,
            ...(options?.marks?.length ? { marks: options.marks } : {}),
            ...(options?.crop ? { crop: options.crop } : {}),
          })}\n`,
        );
      });
      if (reply.ok && typeof reply.base64 === "string" && reply.base64.length > 0) {
        return { mimeType: String(reply.mimeType || "image/jpeg"), base64: reply.base64 };
      }
      const img = nativeImage.createFromPath(filePath);
      const sz = img.getSize();
      const out = maxWidth && sz.width > maxWidth ? img.resize({ width: maxWidth, quality: "good" }) : img;
      return { mimeType: "image/jpeg", base64: out.toJPEG(68).toString("base64") };
    },
    dispose() {
      const c = child;
      child = null;
      if (!c) return;
      try { c.stdin?.end(); } catch { /* ignore */ }
      setTimeout(() => {
        try { if (c.exitCode == null) c.kill("SIGKILL"); } catch { /* ignore */ }
      }, 300).unref();
    },
  };
}

let labVisionWorker: LabVisionWorker | null = null;

async function encodeLabFrame(
  filePath: string,
  maxWidth = 1280,
  options?: ImageEncodeOptions,
): Promise<{ mimeType: string; base64: string }> {
  if (!labVisionWorker) labVisionWorker = startLabVisionWorker();
  if (labVisionWorker) {
    try {
      return await labVisionWorker.encodeImage(filePath, maxWidth, options);
    } catch {
      // fall back to nativeImage
    }
  }
  const img = nativeImage.createFromPath(filePath);
  const sz = img.getSize();
  const out = maxWidth && sz.width > maxWidth ? img.resize({ width: maxWidth, quality: "good" }) : img;
  return { mimeType: "image/jpeg", base64: out.toJPEG(68).toString("base64") };
}

// ── Zero-Proxy Warm Official Motor Cortex + 3-Mode Model Picker ──
function detectSignedInProviders(): string[] {
  const checks: Array<[string, string]> = [
    ["claude", "claude"],
    ["codex", "codex"],
    ["antigravity", "agy"],
    ["opencode", "opencode"],
    ["copilot", "copilot"],
  ];
  const found: string[] = [];
  for (const [provider, bin] of checks) {
    try {
      execFileSync("/bin/zsh", ["-lc", `command -v ${bin} >/dev/null 2>&1`], { timeout: 2_000, stdio: "ignore" });
      found.push(provider);
    } catch {
      // binary not installed
    }
  }
  return found.length ? found : ["claude"];
}

const signedInProviders: string[] = detectSignedInProviders();
if (!signedInProviders.includes(chatProvider)) {
  chatProvider = signedInProviders[0] || "claude";
}
let activeMotorClient: CuaMotorClient | null = null;
let fallbackEscalationClient: CuaMotorClient | null = null;
let activeMotorCatalogId = "";
let activeMotorWarming = false;
let activeMotorReady = false;
let activeMotorRoute: ResolvedCuaMotorRoute = resolveCuaMotorRoute({
  mode: pickerMode,
  chatProvider,
  chatOpenCodeUpstream: "opencode-go",
  signedInProviders,
  pinnedCatalogId,
  allowGeminiApiFallback: false,
});

function getMotorStatusPayload() {
  return {
    execStrategy,
    pickerMode,
    chatProvider,
    pinnedCatalogId,
    signedInProviders,
    route: activeMotorRoute,
    warming: activeMotorWarming,
    ready: activeMotorReady,
    label:
      activeMotorRoute.kind === "sidecar"
        ? activeMotorRoute.entry.label
        : activeMotorRoute.kind === "gemini_rest"
          ? activeMotorRoute.entry.label
          : "Backing chat (send_to_chat)",
    catalog: listAvailableCuaMotorOptions(signedInProviders, true).map((e) => ({
      id: e.id,
      provider: e.provider,
      label: e.label,
      benchSummary: e.benchSummary,
      transport: e.transport,
    })),
  };
}

function disposeActiveMotor() {
  if (activeMotorClient) {
    try { activeMotorClient.dispose(); } catch { /* ignore */ }
    activeMotorClient = null;
  }
  if (fallbackEscalationClient) {
    try { fallbackEscalationClient.dispose(); } catch { /* ignore */ }
    fallbackEscalationClient = null;
  }
  activeMotorCatalogId = "";
  activeMotorWarming = false;
  activeMotorReady = false;
}

function getLazyFallbackMotorClient(): CuaMotorClient | null {
  // Data-driven passive stall-escalation client per primary motor (e.g. Helium Low -> Helium Medium, Haiku -> Sonnet).
  // Zero processes spawned until a real 2-turn stall or audit rejection happens!
  const fallbackId = CUA_ESCALATION_FALLBACK_BY_PRIMARY[activeMotorCatalogId];
  if (!fallbackId) return null;
  if (!fallbackEscalationClient || fallbackEscalationClient.id !== fallbackId) {
    try { fallbackEscalationClient?.dispose(); } catch { /* ignore */ }
    fallbackEscalationClient = null;
    const fbEntry = CUA_VISION_HELPER_CATALOG.find((e) => e.id === fallbackId);
    if (fbEntry) {
      fallbackEscalationClient = createCuaMotorClient(fbEntry);
    }
  }
  return fallbackEscalationClient;
}

function syncMotorClient(prewarm = true) {
  const allowGemini = pickerMode === "pinned" && pinnedCatalogId.startsWith("gemini/");
  activeMotorRoute = resolveCuaMotorRoute({
    mode: pickerMode,
    chatProvider,
    chatOpenCodeUpstream: "opencode-go",
    signedInProviders,
    pinnedCatalogId,
    allowGeminiApiFallback: allowGemini,
  });

  if (activeMotorRoute.kind !== "sidecar") {
    disposeActiveMotor();
    sendPill({ type: "motor_status", ...getMotorStatusPayload() });
    return;
  }

  const entry = activeMotorRoute.entry;
  if (activeMotorClient && activeMotorCatalogId === entry.id) {
    sendPill({ type: "motor_status", ...getMotorStatusPayload() });
    return;
  }

  disposeActiveMotor();
  const client = createCuaMotorClient(entry);
  activeMotorClient = client;
  activeMotorCatalogId = entry.id;
  activeMotorReady = false;
  activeMotorWarming = Boolean(client && prewarm);
  sendPill({ type: "motor_status", ...getMotorStatusPayload() });

  if (client && prewarm) {
    void client
      .warmUp()
      .then(() => {
        if (activeMotorClient === client) {
          activeMotorWarming = false;
          activeMotorReady = true;
          appendTrace({ ts: new Date().toISOString(), runId: "motor", kind: "step", data: { event: "motor_warmed", id: entry.id, label: entry.label } });
          sendPill({ type: "motor_status", ...getMotorStatusPayload() });
        }
      })
      .catch((err) => {
        if (activeMotorClient === client) {
          activeMotorWarming = false;
          appendTrace({ ts: new Date().toISOString(), runId: "motor", kind: "error", data: { event: "motor_warmup_failed", id: entry.id, error: String(err) } });
          sendPill({ type: "motor_status", ...getMotorStatusPayload() });
        }
      });
  }
}
let voiceLiveActive = false;
let voiceTransport: "webrtc" | "ws" = "ws";
let liveStreamTimer: ReturnType<typeof setInterval> | null = null;
let liveStreamBusy = false;
let lastStreamHash = "";
let lastPushedWindowsSig = "";
const GEMINI_API_BASE = "https://generativelanguage.googleapis.com";
const GEMINI_WS_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const GEMINI_LIVE_MODEL = process.env.SKYDIVE_VOICE_MODEL || "gemini-live-1";

// Main-process WebSocket Voice session (keeps GEMINI_API_KEY 100% out of renderer & unlocks high-res vision!)
let wsVoice: WebSocket | null = null;
let wsVoiceReady = false;
let wsVoiceModel = "gemini-4-live";
let wsUserTurnSeq = 0;
let wsInUserUtterance = false;
let wsUserTranscriptBuf = "";
let wsAssistantTranscriptBuf = "";
let wsLastUserUtterance = "";
let wsToolCalledForUserTurn = false;
const IS_HEADLESS = process.env.SKYDIVE_LAB_HEADLESS === "1";

function encodeSmallJpegFromFile(filePath: string | undefined, maxWidth = 768, quality = 52, maxBytes = 28 * 1024): string | null {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const img = nativeImage.createFromPath(filePath);
    if (img.isEmpty()) return null;
    const sz = img.getSize();
    let width = Math.min(sz.width, maxWidth);
    const qualities = maxBytes > 64 * 1024 ? [quality, 62, 50, 38] : [quality, 40, 30, 22, 16];
    for (const q of qualities) {
      const resized = sz.width > width ? img.resize({ width, quality: "good" }) : img;
      const buf = resized.toJPEG(q);
      if (buf.length <= maxBytes) return buf.toString("base64");
      width = Math.max(400, Math.round(width * 0.8));
    }
    const tiny = img.resize({ width: Math.min(width, 640), quality: "good" }).toJPEG(maxBytes > 64 * 1024 ? 42 : 16);
    return tiny.length <= Math.round(maxBytes * 1.15) ? tiny.toString("base64") : null;
  } catch {
    return null;
  }
}

/**
 * Perceptual 320x180 RGBA bitmap diff (<4ms): ignores 1-2px blinking cursors while reliably catching
 * even small 20x20px checkboxes/toggles, button fills, tab closes, and window transitions.
 * Accepts pre-read `beforeBytes` so mid-batch PNG rotation in screenControlService never causes false positives!
 */
async function imagesDifferPerceptually(beforePath: string, afterPath: string, beforeBytes?: Buffer): Promise<boolean> {
  try {
    const a = beforeBytes && beforeBytes.length > 0
      ? nativeImage.createFromBuffer(beforeBytes)
      : nativeImage.createFromPath(beforePath);
    const b = nativeImage.createFromPath(afterPath);
    if (a.isEmpty() || b.isEmpty()) return true;
    const szA = a.getSize();
    const szB = b.getSize();
    if (Math.abs(szA.width - szB.width) > 4 || Math.abs(szA.height - szB.height) > 4) return true;
    const bufA = a.resize({ width: 320, height: 180, quality: "good" }).toBitmap();
    const bufB = b.resize({ width: 320, height: 180, quality: "good" }).toBitmap();
    if (bufA.length !== bufB.length) return true;
    let changedPixels = 0;
    for (let i = 0; i < bufA.length; i += 4) {
      const diff = Math.abs(bufA[i]! - bufB[i]!) + Math.abs(bufA[i + 1]! - bufB[i + 1]!) + Math.abs(bufA[i + 2]! - bufB[i + 2]!);
      if (diff > 30) {
        changedPixels += 1;
        if (changedPixels >= 5) return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

function aspectThumbSize(maxWidth: number): { width: number; height: number } {
  try {
    const sz = screen.getPrimaryDisplay().size;
    if (sz.width > 0 && sz.height > 0) {
      const w = Math.min(maxWidth, sz.width);
      const h = Math.max(120, Math.round((w * sz.height) / sz.width));
      return { width: w, height: h };
    }
  } catch {
    // fallback if screen isn't ready yet
  }
  return { width: maxWidth, height: Math.round(maxWidth * 0.35) };
}

async function captureDesktopJpegForVoice(maxWidth = 1152, maxBytes = 28 * 1024): Promise<string | null> {
  try {
    const thumbSz = aspectThumbSize(maxWidth);
    const sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: thumbSz,
    });
    const primary = sources[0];
    if (!primary || primary.thumbnail.isEmpty()) return null;
    let width = thumbSz.width;
    const qualities = maxBytes > 64 * 1024 ? [72, 60, 48, 36] : [50, 38, 28, 20, 15];
    for (const q of qualities) {
      const img = width < thumbSz.width ? primary.thumbnail.resize({ width, quality: "good" }) : primary.thumbnail;
      const buf = img.toJPEG(q);
      if (buf.length <= maxBytes) return buf.toString("base64");
      width = Math.max(512, Math.round(width * 0.8));
    }
    const tiny = primary.thumbnail.resize({ width: Math.min(width, 640), quality: "good" }).toJPEG(maxBytes > 64 * 1024 ? 42 : 16);
    return tiny.length <= Math.round(maxBytes * 1.15) ? tiny.toString("base64") : null;
  } catch {
    return null;
  }
}

function sendWsJson(obj: Record<string, unknown>): boolean {
  if (!wsVoice || !wsVoiceReady || wsVoice.readyState !== WebSocket.OPEN) return false;
  try {
    wsVoice.send(JSON.stringify(obj));
    return true;
  } catch (err) {
    appendTrace({ ts: new Date().toISOString(), runId: "voice_ws", kind: "error", data: { wsSendError: String(err) } });
    return false;
  }
}

function pushDesktopStateToVoice(windowsSummary: string) {
  if (!windowsSummary) return;
  if (voiceTransport === "ws" && wsVoiceReady) {
    sendWsJson({
      clientContent: {
        turns: [{ role: "user", parts: [{ text: `[DESKTOP_STATE]\nWINDOWS_NOW:\n${windowsSummary}` }] }],
        turnComplete: false,
      },
    });
  } else {
    sendPill({ type: "voice_desktop_state", windowsSummary });
  }
}

async function pushLiveWatcherFrame(force = false) {
  if (!voiceLiveActive || liveSession.isExecuting() || liveStreamBusy) return;
  liveStreamBusy = true;
  try {
    const isWs = voiceTransport === "ws" && wsVoiceReady;
    const thumbSz = aspectThumbSize(isWs ? 1280 : 960);
    const sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: thumbSz,
    });
    // Re-check after async capture so we never push a stale frame once an action starts or voice stops!
    if (!voiceLiveActive || liveSession.isExecuting()) return;
    const primary = sources[0];
    if (!primary || primary.thumbnail.isEmpty()) return;
    let jpg: Buffer;
    if (isWs) {
      jpg = primary.thumbnail.toJPEG(66);
      if (jpg.length > 180 * 1024) jpg = primary.thumbnail.toJPEG(50);
    } else {
      jpg = primary.thumbnail.toJPEG(40);
      if (jpg.length > 28 * 1024) jpg = primary.thumbnail.toJPEG(26);
      if (jpg.length > 28 * 1024) jpg = primary.thumbnail.resize({ width: 640, quality: "good" }).toJPEG(22);
      if (jpg.length > 32 * 1024) return;
    }
    const hash = createHash("sha256").update(jpg).digest("hex");
    if (!force && hash === lastStreamHash) return;
    lastStreamHash = hash;
    const b64 = jpg.toString("base64");
    if (isWs) {
      sendWsJson({ realtimeInput: { video: { mimeType: "image/jpeg", data: b64 } } });
    } else {
      sendPill({ type: "voice_video_frame", mimeType: "image/jpeg", data: b64 });
    }
  } catch {
    // ignore transient screen-capture errors
  } finally {
    liveStreamBusy = false;
  }
}

function setLiveStreamRunning(active: boolean, transport: "webrtc" | "ws" = voiceTransport) {
  voiceLiveActive = active;
  voiceTransport = transport;
  if (liveStreamTimer) {
    clearInterval(liveStreamTimer);
    liveStreamTimer = null;
  }
  if (active) {
    lastStreamHash = "";
    lastPushedWindowsSig = "";
    void pushLiveWatcherFrame(true);
    // Warm the local look cache + send initial WINDOWS_NOW silently so even the very first voice command is fast & windowId-aware!
    void (async () => {
      try {
        await ensureStarted(currentMode, false);
        const look = await copilot.look(callCtx, { scope: "auto" });
        liveSession.setCachedLook(look);
        const summary = formatWindowsSummary(look);
        if (voiceLiveActive && summary && summary !== lastPushedWindowsSig) {
          lastPushedWindowsSig = summary;
          pushDesktopStateToVoice(summary);
        }
      } catch {
        // non-fatal warm-up
      }
    })();
    liveStreamTimer = setInterval(() => {
      void pushLiveWatcherFrame(false);
    }, 2_000);
    liveStreamTimer.unref?.();
  }
}

function sendPill(payload: Record<string, unknown>) {
  if (pillWin && !pillWin.isDestroyed()) {
    pillWin.webContents.send("lab:event", payload);
  }
}

function appendTrace(ev: FastCuaTraceEvent | Record<string, unknown>) {
  try {
    fs.appendFileSync(TRACE_PATH, JSON.stringify(ev) + "\n", "utf8");
  } catch {
    // ignore disk log errors
  }
  sendPill({ type: "trace", event: ev });
}

// Local Perception Service (DAEX's real macOS Vision OCR worker)
const perception = new LocalPerceptionService({
  surface: "own_screen",
  ...(fs.existsSync(CAPTURE_HELPER) ? { helperPath: CAPTURE_HELPER } : {}),
});

// Minimal in-memory ToolHold stub wired straight into the lab UI for takeover visibility
const activeHolds = new Map<string, { holdId: string; chatSessionId: string }>();
let holdCounter = 1;

const copilot = createScreenControlService({
  cloud: false,
  skipReview: true, // Lab mode: no amber countdown popups while evaluating raw speed & accuracy
  isScout: (id) => id === LAB_CHAT_ID,
  inputOrigin: (id) => (id === LAB_CHAT_ID ? { source: "desktop", local: true, at: Date.now() } : null),
  ocr: (file) => perception.ocr(file),
  holds: {
    takeOver: ({ chatSessionId }) => {
      const holdId = `hold_${holdCounter++}`;
      activeHolds.set(holdId, { holdId, chatSessionId });
      const wasRunning = liveSession.isExecuting();
      liveSession.onHumanTakeover("physical_input");
      if (wasRunning && voiceTransport === "ws" && wsVoiceReady) {
        sendWsJson({
          clientContent: {
            turns: [{ role: "user", parts: [{ text: "[STATE] User moved mouse/keyboard; active action stopped and held." }] }],
            turnComplete: false,
          },
        });
      }
      sendPill({ type: "takeover", wasRunning });
      return { holdId, chatSessionId, kind: "screen", laneId: null, startedAt: new Date().toISOString() } as never;
    },
    handBack: ({ holdId }) => {
      activeHolds.delete(holdId);
      return { holdId, endedAt: new Date().toISOString() } as never;
    },
    list: ({ chatSessionId }) =>
      [...activeHolds.values()].filter((h) => h.chatSessionId === chatSessionId) as never,
  },
  telemetry: {
    session: (d) => appendTrace({ ts: new Date().toISOString(), runId: "copilot", kind: "step", data: { event: "session", ...d } }),
    brake: (d) => appendTrace({ ts: new Date().toISOString(), runId: "brake", kind: "aborted", data: d }),
    annotation: () => undefined,
    review: (mode, allowed) => appendTrace({ ts: new Date().toISOString(), runId: "review", kind: "step", data: { mode, allowed } }),
  },
});

const callCtx = { chatSessionId: LAB_CHAT_ID };

async function ensureStarted(mode: "drive" | "assist" | "teach" = currentMode, clearUserHold = false) {
  // Never mutate `currentMode` here and NEVER clear human holds silently unless explicitly authorized!
  if (clearUserHold) {
    for (const h of [...activeHolds.values()]) activeHolds.delete(h.holdId);
  }
  copilot.noteTurnStarted(LAB_CHAT_ID);
  const st = copilot.status(callCtx);
  if (!st.active || st.mode !== mode) {
    const started = await copilot.start(callCtx, { mode });
    copilotStarted = true;
    appendTrace({
      ts: new Date().toISOString(),
      runId: "provenance",
      kind: "step",
      data: {
        helperPath: started.helperPath ?? null,
        helperSha256: started.helperSha256 ?? null,
        mode: started.mode,
      },
    });
  }
}

let latestObservedLook: ScreenControlLook | null = null;

function batchMayOverlapPill(args: Parameters<typeof copilot.batch>[1]): boolean {
  if (!pillWin || pillWin.isDestroyed() || !pillWin.isVisible()) return false;
  const steps = args.steps ?? [];
  const pointerSteps = steps.filter((s) => s.op === "click" || s.op === "hover" || s.op === "drag" || s.op === "scroll");
  if (pointerSteps.length === 0) return false;

  const pb = pillWin.getBounds();
  const pad = 64;
  const px0 = pb.x - pad;
  const py0 = pb.y - pad;
  const px1 = pb.x + pb.width + pad;
  const py1 = pb.y + pb.height + pad;
  const look = latestObservedLook ?? liveSession.getCachedLook(30_000);
  const focusedWin =
    (look?.windowId != null ? look.windows?.find((w) => w.windowId === look.windowId) : undefined) ??
    look?.windows?.find((w) => w.focused);
  const frame =
    look?.frameRect ??
    (look?.scope === "display" ? look.display : focusedWin ? { x: focusedWin.x, y: focusedWin.y, width: focusedWin.width, height: focusedWin.height } : look?.display);
  const scaleX = frame && look && look.width > 0 ? frame.width / look.width : 1;
  const scaleY = frame && look && look.height > 0 ? frame.height / look.height : 1;
  const originX = frame?.x ?? 0;
  const originY = frame?.y ?? 0;

  const ptHitsPill = (xPx: number, yPx: number) => {
    const gx = originX + xPx * scaleX;
    const gy = originY + yPx * scaleY;
    return gx >= px0 && gx <= px1 && gy >= py0 && gy <= py1;
  };

  for (const s of pointerSteps) {
    if (s.op === "drag" && Array.isArray(s.points)) {
      if (s.points.some((p) => ptHitsPill(p.x, p.y))) return true;
      continue;
    }
    const t = "target" in s ? (s.target as { x?: number; y?: number; ref?: number; text?: string } | undefined) : undefined;
    if (!t) {
      // Unspecified scroll/pointer target: dodge if pill overlaps the active frame
      if (!frame || (frame.x < px1 && frame.x + frame.width > px0 && frame.y < py1 && frame.y + frame.height > py0)) {
        return true;
      }
      continue;
    }
    if (typeof t.x === "number" && typeof t.y === "number") {
      if (ptHitsPill(t.x, t.y)) return true;
    } else if (typeof t.ref === "number" && look?.elements?.[t.ref]) {
      const el = look.elements[t.ref]!;
      if (ptHitsPill(el.x, el.y)) return true;
    } else {
      // Text-resolved or unmapped ref click: dodge if pill overlaps active frame at all
      if (!frame || (frame.x < px1 && frame.x + frame.width > px0 && frame.y < py1 && frame.y + frame.height > py0)) {
        return true;
      }
    }
  }
  return false;
}

const liveSession = new LiveControlSession({
  copilot: {
    look: async (input) => {
      const res = await copilot.look(callCtx, input);
      latestObservedLook = res;
      return res;
    },
    batch: async (args) => {
      // Auto-dodge the floating pill & reply card whenever a click/hover/drag lands under its screen bounds!
      // Prevents `screen_control_target_changed: com.github.Electron holds the target` (Run 12/13 Restream GO LIVE bug)
      // while restoring via `showInactive()` so macOS focus NEVER leaves the target app!
      const shouldDodge = batchMayOverlapPill(args);
      let didHide = false;
      if (shouldDodge && pillWin && !pillWin.isDestroyed()) {
        pillWin.hide();
        didHide = true;
        await new Promise((r) => setTimeout(r, 90));
      }
      try {
        let res = await copilot.batch(callCtx, args);
        if (res.look) latestObservedLook = res.look;
        // 1-shot safety net: if macOS WindowServer STILL reported our own lab Electron PID holding the click target,
        // force-hide the pill for 110ms and retry that exact batch ONCE so our own pill can NEVER block a click!
        const blockedByOwnPill =
          !res.ok &&
          res.results.some((r) => !r.ok && typeof r.error === "string" && r.error.includes(`pid=${process.pid}`));
        if (blockedByOwnPill && pillWin && !pillWin.isDestroyed()) {
          if (!didHide) {
            pillWin.hide();
            didHide = true;
          }
          await new Promise((r) => setTimeout(r, 110));
          res = await copilot.batch(callCtx, args);
          if (res.look) latestObservedLook = res.look;
        }
        return res;
      } finally {
        if (didHide && pillWin && !pillWin.isDestroyed()) {
          pillWin.showInactive();
        }
      }
    },
    clearOverlays: () => {
      copilot.clear(callCtx, {});
    },
    ensureStarted: (mode, clearHold) => ensureStarted(mode, clearHold === true),
    invalidateActive: () => {
      invalidateActiveScreenControlForChat(LAB_CHAT_ID);
    },
  },
  getMode: () => currentMode,
  getStrategy: () => execStrategy,
  getGeminiApiKey: () => process.env.GEMINI_API_KEY?.trim() || "",
  getMotorClient: () => {
    if (activeMotorRoute.kind === "sidecar" && !activeMotorClient) {
      syncMotorClient(false);
    }
    return activeMotorRoute.kind === "sidecar" ? activeMotorClient : null;
  },
  getFallbackMotorClient: () => getLazyFallbackMotorClient(),
  getAuthorizedMotorMode: () => authorizedMotorModeForRoute(activeMotorRoute),
  isMotorGeminiRest: () => activeMotorRoute.kind === "gemini_rest",
  isQuietMode: () => quietMode,
  isConfirmExternalSendsEnabled: () => confirmExternalSends,
  isSystem1Enabled: () => Boolean(process.env.GEMINI_API_KEY?.trim()),
  encodeImage: (filePath, maxWidth, encodeOpts) => encodeLabFrame(filePath, maxWidth, encodeOpts),
  imagesDiffer: imagesDifferPerceptually,
  captureVoiceFrame: async (maxW, maxB, fallbackPath) => {
    const isWs = maxB > 64 * 1024;
    return (
      (await captureDesktopJpegForVoice(maxW, maxB)) ??
      encodeSmallJpegFromFile(fallbackPath, isWs ? 1280 : 768, isWs ? 72 : 52, maxB)
    );
  },
  sendToChatFallback: async (fallbackGoal, context) => {
    const msg = `[T2 send_to_chat] Provider "${chatProvider}" has no verified fast vision sidecar in "${pickerMode}" mode; would delegate to owning chat thread: "${fallbackGoal}"`;
    appendTrace({ ts: new Date().toISOString(), runId: "tier2", kind: "done", ms: 0, data: { tier: "T2-CHAT", ok: false, summary: msg, context } });
    return { ok: false, summary: msg };
  },
  onStateChange: ({ pillState, detail }) => {
    sendPill({ type: "state", state: pillState, detail });
  },
  onConfirmChange: (confirm) => {
    sendPill({ type: "confirm", confirm });
  },
  onReplyCard: (card) => {
    sendPill({ type: "reply_card", card });
  },
  onTaskResult: (payload) => {
    lastStreamHash = "";
    sendTaskResultToVoice(payload);
  },
  onTrace: (ev) => appendTrace(ev),
});

function stopCurrentRun(reason = "user_stop") {
  liveSession.stop(reason, "user_stop");
}

const PILL_COLLAPSED_W = 340;
const PILL_COLLAPSED_H = 44;
const PILL_EXPANDED_W = 440;
const PILL_EXPANDED_H = 400;

function createPillWindow() {
  const display = screen.getPrimaryDisplay();
  const { width, x, y } = display.workArea;
  const pillW = PILL_COLLAPSED_W;
  const pillH = PILL_COLLAPSED_H;

  pillWin = new BrowserWindow({
    title: "Skydive Lab Pill",
    show: !IS_HEADLESS,
    x: Math.round(x + (width - pillW) / 2),
    y: y + 10,
    width: pillW,
    height: pillH,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    resizable: false,
    hasShadow: true,
    alwaysOnTop: true,
    webPreferences: {
      preload: PRELOAD_CJS,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  pillWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  pillWin.setAlwaysOnTop(true, "floating");
  // Hide the floating pill + reply card from ScreenCaptureKit captures (Benson-style) while staying 100% visible to the user!
  pillWin.setContentProtection(true);
  pillWin.loadFile(PILL_HTML);
}

// IPC Handlers
ipcMain.handle("lab:status", () => ({
  hasGeminiKey: Boolean(process.env.GEMINI_API_KEY?.trim()),
  hasLocalStt: Boolean(localSttConfig),
  sttReady,
  model: currentModel,
  mode: currentMode,
  voiceEngine: currentVoiceEngine,
  quietMode,
  confirmExternalSends,
  motor: getMotorStatusPayload(),
  copilot: copilot.status(callCtx),
  tracePath: TRACE_PATH,
}));

ipcMain.handle("lab:expand", (_e, expanded: boolean | number | { width?: number; height?: number }) => {
  if (!pillWin || pillWin.isDestroyed()) return;
  const cur = pillWin.getBounds();
  let nextW = cur.width;
  let nextH = cur.height;
  if (typeof expanded === "object" && expanded !== null) {
    if (typeof expanded.width === "number" && Number.isFinite(expanded.width)) nextW = Math.round(expanded.width);
    if (typeof expanded.height === "number" && Number.isFinite(expanded.height)) nextH = Math.round(expanded.height);
  } else if (typeof expanded === "number" && Number.isFinite(expanded)) {
    nextH = Math.round(expanded);
  } else {
    nextW = expanded ? PILL_EXPANDED_W : PILL_COLLAPSED_W;
    nextH = expanded ? PILL_EXPANDED_H : PILL_COLLAPSED_H;
  }
  nextW = Math.max(240, nextW);
  nextH = Math.max(40, nextH);
  if (nextW === cur.width && nextH === cur.height) return;
  if (nextW !== cur.width) {
    const wa = screen.getDisplayMatching(cur).workArea;
    const centeredX = Math.round(cur.x + (cur.width - nextW) / 2);
    const nextX = Math.max(wa.x + 8, Math.min(wa.x + wa.width - nextW - 8, centeredX));
    pillWin.setBounds({ x: nextX, y: cur.y, width: nextW, height: nextH }, false);
  } else {
    pillWin.setBounds({ x: cur.x, y: cur.y, width: nextW, height: nextH }, false);
  }
  if (process.platform === "darwin") pillWin.invalidateShadow();
});

ipcMain.handle(
  "lab:setConfig",
  (
    _e,
    cfg: {
      model?: string;
      execStrategy?: HybridCuaExecutionMode;
      pickerMode?: CuaMotorPickerMode;
      chatProvider?: string;
      pinnedCatalogId?: string;
      mode?: "drive" | "assist" | "teach";
      voiceEngine?: string;
      quietMode?: boolean;
    },
  ) => {
    let motorChanged = false;
    if (cfg.model) currentModel = cfg.model;
    if (cfg.execStrategy && (cfg.execStrategy === "hybrid" || cfg.execStrategy === "tier0-only" || cfg.execStrategy === "motor-only")) {
      execStrategy = cfg.execStrategy;
      currentModel = cfg.execStrategy;
    }
    if (cfg.pickerMode && (cfg.pickerMode === "same_provider" || cfg.pickerMode === "fastest_across_accounts" || cfg.pickerMode === "pinned")) {
      pickerMode = cfg.pickerMode;
      motorChanged = true;
    }
    if (typeof cfg.chatProvider === "string" && cfg.chatProvider.trim()) {
      chatProvider = cfg.chatProvider.trim().toLowerCase();
      motorChanged = true;
    }
    if (typeof cfg.pinnedCatalogId === "string" && CUA_VISION_HELPER_CATALOG.some((e) => e.id === cfg.pinnedCatalogId)) {
      pinnedCatalogId = cfg.pinnedCatalogId;
      motorChanged = true;
    }
    if (cfg.mode) currentMode = cfg.mode;
    if (cfg.voiceEngine) currentVoiceEngine = cfg.voiceEngine;
    if (typeof cfg.quietMode === "boolean") quietMode = cfg.quietMode;
    if (motorChanged) syncMotorClient(!IS_HEADLESS);
    return {
      model: currentModel,
      mode: currentMode,
      voiceEngine: currentVoiceEngine,
      quietMode,
      motor: getMotorStatusPayload(),
    };
  },
);

ipcMain.handle("lab:stop", () => {
  stopCurrentRun("pill_stop");
  return { ok: true };
});

ipcMain.handle("lab:clearDrawings", async () => {
  try {
    copilot.clear(callCtx, {});
  } catch {
    // ignore if not started
  }
  return { ok: true };
});

ipcMain.handle("lab:look", async (_e, scope: ScreenControlLookScope = "auto") => {
  try {
    await ensureStarted(currentMode);
    const t0 = Date.now();
    const res = await copilot.look(callCtx, { scope });
    const ms = Date.now() - t0;
    appendTrace({
      ts: new Date().toISOString(),
      runId: "manual_look",
      kind: "look",
      ms,
      data: {
        scope: res.scope,
        size: `${res.width}x${res.height}`,
        owner: res.owner,
        windowTitle: res.windowTitle,
        elements: res.elements.length,
        texts: res.texts.length,
        textsRead: res.textsRead,
        timingMs: res.timingMs,
        sampleElements: res.elements.slice(0, 10).map((e, i) => `#${i} ${e.role.replace(/^AX/, "")}:${e.label.slice(0, 32)}`),
        sampleTexts: res.texts.slice(0, 12).map((t) => t.text.slice(0, 32)),
      },
    });
    return {
      ok: true,
      ms,
      scope: res.scope,
      size: `${res.width}x${res.height}`,
      owner: res.owner,
      windowTitle: res.windowTitle,
      elementsCount: res.elements.length,
      textsCount: res.texts.length,
      textsRead: res.textsRead,
      timingMs: res.timingMs,
      sampleElements: res.elements.slice(0, 12).map((e, i) => `#${i} ${e.role.replace(/^AX/, "")} "${e.label.slice(0, 36)}"`),
      sampleTexts: res.texts.slice(0, 15).map((t) => t.text.slice(0, 40)),
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

function resolveExecutionStrategy(sel?: string): HybridCuaExecutionMode {
  if (sel === "tier0-only" || sel === "motor-only" || sel === "hybrid") return sel;
  return execStrategy;
}

function sendTaskResultToVoice(payload: LiveTaskResultPayload) {
  if (voiceTransport === "ws" && wsVoiceReady) {
    const parts: Array<Record<string, unknown>> = [];
    if (payload.videoFrameBase64) {
      parts.push({
        inlineData: {
          mimeType: payload.videoMimeType || "image/jpeg",
          data: payload.videoFrameBase64,
        },
      });
    }
    const fails = payload.postCheckFailures?.length
      ? `\npostCheckFailures=${JSON.stringify(payload.postCheckFailures)}`
      : "";
    const wins = payload.windowsSummary ? `\nWINDOWS_NOW:\n${payload.windowsSummary}` : "";
    const tabs = payload.browserTabsSummary ? `\nBROWSER_TABS_NOW:\n${payload.browserTabsSummary}` : "";
    parts.push({
      text: `[SCREEN_TASK_RESULT]\nok=${Boolean(payload.ok)} verified=${Boolean(payload.verified ?? payload.ok)} elapsed=${((payload.totalMs || 0) / 1000).toFixed(1)}s\nsummary=${JSON.stringify(payload.summary || "")}${wins}${tabs}${fails}`,
    });
    sendWsJson({
      clientContent: {
        turns: [{ role: "user", parts }],
        turnComplete: !quietMode,
      },
    });
    return;
  }
  sendPill({ type: "voice_task_result", ...payload });
}

ipcMain.handle("lab:runGoal", async (_e, { goal, model, mode }: { goal: string; model?: string; mode?: "drive" | "assist" | "teach" }) => {
  return await liveSession.runDirectGoal(goal, {
    strategy: resolveExecutionStrategy(model || currentModel),
    mode: mode || currentMode,
    clearHold: true,
  });
});

ipcMain.handle("lab:transcribeAudio", async (_e, rawBuf: ArrayBuffer | Uint8Array) => {
  if (!localSttConfig) {
    return { ok: false, error: "Local Parakeet STT model/binary not found." };
  }
  const t0 = Date.now();
  try {
    const u8 = rawBuf instanceof Uint8Array ? rawBuf : new Uint8Array(rawBuf);
    const aligned = u8.byteOffset % 4 === 0 ? u8 : u8.slice();
    const samples = new Float32Array(aligned.buffer, aligned.byteOffset, Math.floor(aligned.byteLength / 4));
    if (samples.length < 1_600) {
      return { ok: true, text: "", ms: Date.now() - t0 };
    }
    const text = (await localTranscriber.run(localSttConfig, samples, 10_000)).trim();
    const ms = Date.now() - t0;
    sttReady = true;
    appendTrace({ ts: new Date().toISOString(), runId: "stt", kind: "step", ms, data: { event_type: "local_stt", text, samples: samples.length } });
    return { ok: true, text, ms };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    appendTrace({ ts: new Date().toISOString(), runId: "stt", kind: "error", ms: Date.now() - t0, data: { error: msg } });
    return { ok: false, error: msg };
  }
});

ipcMain.handle("lab:prewarmLook", () => {
  void liveSession.prewarmLook(1_200);
  return { ok: true };
});

ipcMain.handle(
  "lab:spokenCommand",
  async (
    _e,
    payload: string | { text: string; audioPcm?: ArrayBuffer | Uint8Array; forceComplete?: boolean },
  ) => {
    const clean = typeof payload === "string" ? payload.trim() : String(payload?.text || "").trim();
    if (!clean) return { ok: false, summary: "Empty command." };
    const forceComplete = typeof payload !== "string" && payload?.forceComplete === true;
    let audioWav: Buffer | null = null;
    if (typeof payload !== "string" && payload?.audioPcm) {
      try {
        const u8 = payload.audioPcm instanceof Uint8Array ? payload.audioPcm : new Uint8Array(payload.audioPcm);
        const aligned = u8.byteOffset % 4 === 0 ? u8 : u8.slice();
        const samples = new Float32Array(aligned.buffer, aligned.byteOffset, Math.floor(aligned.byteLength / 4));
        if (samples.length >= 1_600) {
          audioWav = encodeFloat32PcmToWav(samples, 16_000);
        }
      } catch {
        audioWav = null;
      }
    }
    appendTrace({
      ts: new Date().toISOString(),
      runId: "voice_local",
      kind: "step",
      data: { event_type: "spoken_command", text: clean, forceComplete, hasAudio: Boolean(audioWav) },
    });
    return await liveSession.handleSpokenCommand(clean, {
      strategy: execStrategy,
      mode: currentMode,
      forceComplete,
      audioWav,
    });
  },
);

ipcMain.handle("lab:confirmPending", async () => {
  return await liveSession.confirmPending();
});

ipcMain.handle("lab:cancelPending", () => {
  return { ok: liveSession.cancelPending() };
});

// ── Legacy WebRTC Gemini Live Voice (`gemini-live-1`) ──

ipcMain.handle("lab:mintLive", async () => {
  liveSession.resetTransportCounters();
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return { ok: false, error: "GEMINI_API_KEY missing." };

  const body = {
    model: GEMINI_LIVE_MODEL,
    store: false,
    system_instruction: VOICE_FAST_SYSTEM_PROMPT,
    tools: VOICE_FAST_TOOLS,
    generation_config: {
      thinking_level: "minimal",
      speech_config: [{ voice: "Puck" }],
      audio_config: {
        start_of_speech_sensitivity: "high",
        end_of_speech_sensitivity: "high",
        silence_duration_ms: 360,
        prefix_padding_ms: 140,
      },
    },
  };

  const r1 = await fetch(`${GEMINI_API_BASE}/v1beta/interactions`, {
    method: "POST",
    headers: { "x-goog-api-key": apiKey, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!r1.ok) {
    return { ok: false, error: `Live create HTTP ${r1.status}: ${(await r1.text().catch(() => "")).slice(0, 200)}` };
  }
  const created = await r1.json() as { id?: string };
  if (!created.id) return { ok: false, error: "No interaction id" };

  const r2 = await fetch(`${GEMINI_API_BASE}/v1beta/interactions/${encodeURIComponent(created.id)}/auth_tokens`, {
    method: "POST",
    headers: { "x-goog-api-key": apiKey, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ expire_time: new Date(Date.now() + 25 * 60_000).toISOString() }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!r2.ok) {
    return { ok: false, error: `Live token HTTP ${r2.status}: ${(await r2.text().catch(() => "")).slice(0, 200)}` };
  }
  const tok = await r2.json() as { auth_token?: string };
  return { ok: true, interactionId: created.id, authToken: tok.auth_token, model: GEMINI_LIVE_MODEL };
});

ipcMain.handle("lab:exchangeSdp", async (_e, { interactionId, authToken, offerSdp }: { interactionId: string; authToken: string; offerSdp: string }) => {
  const url = `${GEMINI_API_BASE}/v1beta/interactions/${encodeURIComponent(interactionId)}:webrtc`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "x-goog-api-key": authToken, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ offer_sdp: offerSdp }),
    signal: AbortSignal.timeout(15_000),
  });
  return { status: res.status, body: await res.text() };
});

ipcMain.handle("lab:logVoiceEvent", (_e, ev: Record<string, unknown>) => {
  appendTrace({ ts: new Date().toISOString(), runId: "voice_dc", kind: "step", data: ev });
  return { ok: true };
});

ipcMain.handle("lab:setVoiceActive", (_e, active: boolean) => {
  setLiveStreamRunning(Boolean(active), "webrtc");
  return { ok: true };
});

ipcMain.handle("lab:execLiveTool", async (_e, { name, arguments: args, userTurnSeq }: { name: string; arguments: Record<string, unknown>; userTurnSeq?: number }) => {
  return await liveSession.handleVoiceToolCall({ name, arguments: args || {}, userTurnSeq, transport: "webrtc" });
});

// ── High-Res WebSocket Voice (`gemini-3.8-live` / `gemini-4-live` over BidiGenerateContent) ──

function closeWsVoice(reason?: string) {
  const cur = wsVoice;
  wsVoice = null;
  wsVoiceReady = false;
  wsInUserUtterance = false;
  wsUserTranscriptBuf = "";
  wsAssistantTranscriptBuf = "";
  wsLastUserUtterance = "";
  wsToolCalledForUserTurn = false;
  if (reason) liveSession.onTransportClosed(reason);
  if (voiceTransport === "ws") setLiveStreamRunning(false, "ws");
  if (cur) {
    try { cur.close(); } catch { /* ignore */ }
  }
  if (reason) sendPill({ type: "ws_closed", reason });
}

function flushWsTranscript(role: "user" | "assistant"): string {
  const text = (role === "user" ? wsUserTranscriptBuf : wsAssistantTranscriptBuf).trim();
  if (role === "user") {
    wsUserTranscriptBuf = "";
    if (text) wsLastUserUtterance = text;
  } else {
    wsAssistantTranscriptBuf = "";
  }
  if (!text) return "";
  sendPill({ type: "ws_transcript", role, text, final: true });
  appendTrace({ ts: new Date().toISOString(), runId: "voice_ws", kind: "step", data: { event_type: "transcript", role, text, model: wsVoiceModel } });
  return text;
}

ipcMain.handle("lab:wsVoiceStart", async (_e, opts?: { model?: string }) => {
  closeWsVoice();
  wsUserTurnSeq = 0;
  liveSession.resetTransportCounters();

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return { ok: false, error: "GEMINI_API_KEY missing." };

  const requested = String(opts?.model || "gemini-3.8-live").replace(/^ws:/, "").trim();
  wsVoiceModel = requested === "gemini-4-live" ? "gemini-4-live" : "gemini-3.8-live";
  const t0 = Date.now();
  const url = `${GEMINI_WS_URL}?key=${encodeURIComponent(apiKey)}`;

  return await new Promise<{ ok: boolean; model?: string; connectMs?: number; error?: string }>((resolve) => {
    let settled = false;
    const finish = (val: { ok: boolean; model?: string; connectMs?: number; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(setupTimer);
      resolve(val);
    };

    const ws = new WebSocket(url);
    wsVoice = ws;
    const setupTimer = setTimeout(() => {
      if (wsVoice === ws) closeWsVoice("WebSocket setup timeout");
      finish({ ok: false, error: "WebSocket setup timed out (12s)" });
    }, 12_000);

    ws.onopen = () => {
      if (wsVoice !== ws) return;
      const functionDeclarations = VOICE_FAST_TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
      const generationConfig: Record<string, unknown> = {
        responseModalities: ["AUDIO"],
        mediaResolution: "MEDIA_RESOLUTION_HIGH",
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Puck" } } },
      };
      // `gemini-4-live` supports MINIMAL thinking level for ultra-fast audio/tool turn-around;
      // `gemini-3.8-live` rejects thinkingConfig and runs low-latency natively.
      if (wsVoiceModel === "gemini-4-live") {
        generationConfig.thinkingConfig = { thinkingLevel: "MINIMAL" };
      }
      ws.send(
        JSON.stringify({
          setup: {
            model: `models/${wsVoiceModel}`,
            generationConfig,
            systemInstruction: { parts: [{ text: VOICE_FAST_SYSTEM_PROMPT }] },
            tools: [{ functionDeclarations }],
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            contextWindowCompression: { triggerTokens: "25000", slidingWindow: { targetTokens: "12000" } },
            realtimeInputConfig: {
              automaticActivityDetection: {
                disabled: false,
                startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
                endOfSpeechSensitivity: "END_SENSITIVITY_HIGH",
                prefixPaddingMs: 140,
                silenceDurationMs: 360,
              },
            },
          },
        }),
      );
    };

    ws.onmessage = async (ev) => {
      if (wsVoice !== ws) return;
      try {
        const raw =
          typeof ev.data === "string"
            ? ev.data
            : ev.data instanceof Blob
              ? await ev.data.text()
              : Buffer.from(ev.data as ArrayBuffer).toString("utf8");
        const msg = JSON.parse(raw) as Record<string, unknown>;

        if (msg.setupComplete) {
          wsVoiceReady = true;
          const connectMs = Date.now() - t0;
          setLiveStreamRunning(true, "ws");
          appendTrace({ ts: new Date().toISOString(), runId: "voice_ws", kind: "step", ms: connectMs, data: { event_type: "ws_connected", model: wsVoiceModel, mediaResolution: "HIGH" } });
          finish({ ok: true, model: wsVoiceModel, connectMs });
          return;
        }

        const sc = msg.serverContent as Record<string, unknown> | undefined;
        if (sc) {
          const inTr = (sc.inputTranscription as { text?: string } | undefined)?.text;
          if (inTr) {
            if (!wsInUserUtterance) {
              wsInUserUtterance = true;
              wsUserTurnSeq += 1;
              wsToolCalledForUserTurn = false;
              wsLastUserUtterance = "";
              flushWsTranscript("assistant");
            }
            wsUserTranscriptBuf += inTr;
            sendPill({ type: "ws_transcript", role: "user", text: wsUserTranscriptBuf.trim(), final: false });
          }

          const outTr = (sc.outputTranscription as { text?: string } | undefined)?.text;
          if (outTr) {
            if (wsInUserUtterance) {
              wsInUserUtterance = false;
              flushWsTranscript("user");
            }
            wsAssistantTranscriptBuf += outTr;
            sendPill({ type: "ws_transcript", role: "assistant", text: wsAssistantTranscriptBuf.trim(), final: false });
          }

          const modelTurn = sc.modelTurn as { parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> } | undefined;
          if (modelTurn?.parts?.length && !quietMode) {
            for (const part of modelTurn.parts) {
              const mime = part.inlineData?.mimeType || "";
              const data = part.inlineData?.data;
              if (data && mime.startsWith("audio/pcm")) {
                const rateMatch = /rate=(\d+)/.exec(mime);
                sendPill({ type: "ws_audio_out", data, sampleRate: rateMatch ? Number(rateMatch[1]) : 24_000 });
              }
            }
          }

          if (sc.interrupted) {
            flushWsTranscript("assistant");
            sendPill({ type: "ws_interrupted" });
          }

          if (sc.turnComplete) {
            wsInUserUtterance = false;
            flushWsTranscript("user");
            flushWsTranscript("assistant");
            // Authoritative utterance classification in LiveControlSession (NO synthetic emptyPromiseNudge!).
            const spoken = wsLastUserUtterance.trim();
            if (spoken) {
              liveSession.onUserUtterance(spoken, wsUserTurnSeq, { toolAlreadyCalled: wsToolCalledForUserTurn });
            }
            wsLastUserUtterance = "";
            sendPill({ type: "ws_turn_complete" });
          }
        }

        const tc = msg.toolCall as { functionCalls?: Array<{ id?: string; name?: string; args?: Record<string, unknown> }> } | undefined;
        if (tc?.functionCalls?.length) {
          let flushedUserText = wsLastUserUtterance;
          if (wsInUserUtterance) {
            wsInUserUtterance = false;
            flushedUserText = flushWsTranscript("user") || flushedUserText;
          } else if (wsUserTurnSeq === 0) {
            wsUserTurnSeq = 1;
          }
          wsToolCalledForUserTurn = true;
          const batchTurnSeq = wsUserTurnSeq;
          const calls = tc.functionCalls;
          void (async () => {
            const functionResponses: Array<Record<string, unknown>> = [];
            let latestFrameB64: string | null = null;
            for (const fc of calls) {
              const name = String(fc.name || "");
              const args = fc.args && typeof fc.args === "object" ? fc.args : {};
              const id = fc.id || `fc_${Date.now()}`;
              if (!name) continue;
              sendPill({ type: "ws_tool_call", name, args });
              appendTrace({ ts: new Date().toISOString(), runId: "voice_ws", kind: "step", data: { event_type: "function_call", name, args, userTurnSeq: batchTurnSeq, model: wsVoiceModel } });
              const outcome = await liveSession.handleVoiceToolCall({
                id,
                name,
                arguments: args,
                userTurnSeq: batchTurnSeq,
                transport: "ws",
                latestUserText: flushedUserText || undefined,
              });
              if (outcome.videoFrameBase64) latestFrameB64 = outcome.videoFrameBase64;
              functionResponses.push({
                id,
                name,
                response: outcome.isError ? { error: outcome.result } : outcome.result,
              });
            }
            if (wsVoice !== ws || !wsVoiceReady) return;
            if (latestFrameB64) {
              // Send via BOTH realtimeInput.video (for live audio context) AND silent inlineData clientContent
              // (proven by our 3-engine Voice A/B to guarantee crisp 1280px screen reading across turns!).
              sendWsJson({ realtimeInput: { video: { mimeType: "image/jpeg", data: latestFrameB64 } } });
              sendWsJson({
                clientContent: {
                  turns: [{ role: "user", parts: [{ inlineData: { mimeType: "image/jpeg", data: latestFrameB64 } }] }],
                  turnComplete: false,
                },
              });
            }
            sendWsJson({ toolResponse: { functionResponses } });
          })();
        }

        const cancel = msg.toolCallCancellation as { ids?: string[] } | undefined;
        if (cancel?.ids?.length) {
          appendTrace({ ts: new Date().toISOString(), runId: "voice_ws", kind: "step", data: { event_type: "tool_call_cancelled", ids: cancel.ids } });
          liveSession.onToolCallCancellation(cancel.ids);
        }
      } catch (err) {
        appendTrace({ ts: new Date().toISOString(), runId: "voice_ws", kind: "error", data: { wsParseError: String(err) } });
      }
    };

    ws.onerror = () => {
      appendTrace({ ts: new Date().toISOString(), runId: "voice_ws", kind: "error", data: { event_type: "ws_error", model: wsVoiceModel } });
    };

    ws.onclose = (ev) => {
      const reason = ev.reason || `WebSocket closed (${ev.code})`;
      appendTrace({ ts: new Date().toISOString(), runId: "voice_ws", kind: "step", data: { event_type: "ws_closed", code: ev.code, reason } });
      if (wsVoice === ws) closeWsVoice(reason);
      finish({ ok: false, error: reason });
    };
  });
});

ipcMain.handle("lab:wsVoiceStop", () => {
  closeWsVoice();
  return { ok: true };
});

ipcMain.on("lab:wsVoiceAudio", (_e, base64Pcm16: string) => {
  if (!base64Pcm16 || !wsVoiceReady) return;
  sendWsJson({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: base64Pcm16 } } });
});

ipcMain.handle("lab:wsVoiceText", (_e, text: string) => {
  const clean = String(text || "").trim();
  if (!clean || !wsVoiceReady) return { ok: false, error: "WebSocket voice not connected" };
  wsUserTurnSeq += 1;
  wsInUserUtterance = false;
  wsToolCalledForUserTurn = false;
  wsLastUserUtterance = clean;
  sendPill({ type: "ws_transcript", role: "user", text: clean, final: true });
  appendTrace({ ts: new Date().toISOString(), runId: "voice_ws", kind: "step", data: { event_type: "transcript", role: "user", text: clean, via: "text" } });
  const ok = sendWsJson({
    clientContent: {
      turns: [{ role: "user", parts: [{ text: clean }] }],
      turnComplete: true,
    },
  });
  return { ok };
});

app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(["media", "audioCapture"].includes(permission));
  });
  createPillWindow();
  // Pre-warm System-1 Decision 2 HTTP/2 connection, resolved official Motor sidecar, AND local Parakeet Metal STT!
  if (!IS_HEADLESS && process.env.GEMINI_API_KEY?.trim()) {
    void prewarmGeminiDecision(process.env.GEMINI_API_KEY.trim());
  }
  syncMotorClient(!IS_HEADLESS);
  if (!IS_HEADLESS && localSttConfig) {
    const tStt = Date.now();
    void localTranscriber
      .ensureReady(localSttConfig)
      .then(() => {
        sttReady = true;
        appendTrace({ ts: new Date().toISOString(), runId: "stt", kind: "step", ms: Date.now() - tStt, data: { event: "stt_warmed", model: path.basename(localSttConfig.modelPath) } });
        sendPill({ type: "stt_ready", ready: true });
      })
      .catch((err) => {
        appendTrace({ ts: new Date().toISOString(), runId: "stt", kind: "error", data: { event: "stt_warmup_failed", error: String(err) } });
      });
  }
  if (!IS_HEADLESS) {
    globalShortcut.register("CommandOrControl+Shift+Space", () => {
      if (!pillWin || pillWin.isDestroyed()) return;
      pillWin.show();
      pillWin.focus();
      sendPill({ type: "focus_input" });
    });
  }
});

app.on("before-quit", () => {
  closeWsVoice();
  setLiveStreamRunning(false);
  globalShortcut.unregisterAll();
  stopCurrentRun("quit");
  disposeActiveMotor();
  localTranscriber.dispose();
  labVisionWorker?.dispose();
  labVisionWorker = null;
  if (copilotStarted) {
    try { copilot.stop(callCtx, { person: true }); } catch { /* ignore */ }
  }
  copilot.dispose();
  perception.dispose();
});

app.on("window-all-closed", () => app.quit());
