import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { BRAND } from "../../../../shared/brand";
import { getModelById, resolveChatProviderForDescriptor } from "../../../../shared/modelRegistry";
import { botColorById, type BotId, type BotSummary } from "../../../../shared/types/bots";
import { foldCtoPreferenceProvider, type CtoIdentity, type CtoOpenWorkItem } from "../../../../shared/types/cto";
import type {
  LiveScreenActionArgs,
  LiveScreenConfirm,
  LiveScreenPhase,
  LiveScreenState,
  ScreenControlState,
} from "../../../../shared/types/screenControl";
import { getApiKey } from "../../ai/apiKeyStore";
import { detectCliAuthStatuses } from "../../ai/authDetector";
import { resolveExecutableFromKnownLocations } from "../../ai/cliExecutableResolver";
import type { AgentChatService } from "../../chat/agentChatService";
import type { BotServiceSet } from "../../cto/botServices";
import type { CtoMemoryService } from "../../cto/ctoMemoryService";
import { redactSecrets } from "../../shared/utils";
import { localPerceptionService } from "../perception";
import type { ScreenControl } from "../screenControl/screenControl";
import { ScreenControlError } from "../screenControl/screenControlErrors";
import { invalidateActiveScreenControlForChat } from "../screenControl/screenControlService";
import { createCuaMotorClient, type CuaMotorClient } from "./cuaMotorClients";
import {
  CUA_ESCALATION_FALLBACK_BY_PRIMARY,
  CUA_VISION_HELPER_CATALOG,
  resolveCuaMotorRoute,
  type CuaMotorCatalogEntry,
  type CuaMotorProviderId,
} from "./cuaMotorPolicy";
import type { PendingConfirmAction } from "./fastCuaLoop";
import { LiveControlSession, type LiveControlSessionConfig } from "./liveControlSession";
import { buildScoutLiveBrief } from "./scoutBrief";
import type { ImageEncodeOptions, SetOfMarkBadge } from "./setOfMarks";

export type ScoutLiveScreenLogger = {
  info?: (event: string, meta?: Record<string, unknown>) => void;
  warn: (event: string, meta?: Record<string, unknown>) => void;
};

export type DetectedMotorProviders = {
  signedInProviders: string[];
  bins: Partial<Record<CuaMotorProviderId, string>>;
};

export type ScoutLiveScreenChatPort = Pick<
  AgentChatService,
  "readTranscript" | "getSessionSummary" | "sendMessage" | "recordSystemNotice" | "queueAgentNote"
>;

export type ScoutLiveScreenActionInput = {
  botId: BotId;
  chatSessionId: string | null;
  action: LiveScreenActionArgs;
  inputOrigin?: unknown;
  botSummary?: BotSummary | null;
  botServices?: Partial<Pick<BotServiceSet, "state" | "memory">> | null;
  chat?: Partial<ScoutLiveScreenChatPort> | null;
};

export type ScoutLiveScreenDeps = {
  screenControl: ScreenControl;
  cloud?: boolean;
  platform?: NodeJS.Platform;
  logger?: ScoutLiveScreenLogger | null;
  /** Optional observer called on every LiveScreenState transition (in addition to `screenControl.setLiveState`). */
  onStateChanged?: (botId: BotId, state: LiveScreenState) => void;
  /** Optional Gemini API key reader strictly for optional System-1 (`Gemini Decision 2`). Never used as System-2 motor. */
  getGeminiApiKey?: () => string;
  /** Optional override for signed-in CLI provider & binary detection (useful for tests). */
  detectProviders?: () => Promise<DetectedMotorProviders>;
  /** Optional override for motor client construction (useful for tests). */
  createMotorClient?: (
    entry: CuaMotorCatalogEntry,
    bins?: Partial<Record<CuaMotorProviderId, string>>,
  ) => CuaMotorClient | null;
  /** Optional override for sending handoffs into the Scout's Layer-3 chat. */
  sendToScoutChat?: (args: {
    botId: BotId;
    chatSessionId: string;
    text: string;
    chat: Partial<ScoutLiveScreenChatPort> | null;
  }) => Promise<void>;
  /** Optional override for appending concise 1-line completion receipts into the Scout's chat. */
  appendReceipt?: (args: {
    botId: BotId;
    chatSessionId: string;
    line: string;
    chat: Partial<ScoutLiveScreenChatPort> | null;
  }) => void;
  /** Optional override for image encoding / diffing (defaults to local perception + pure-JS SoM/crop). */
  encodeImage?: LiveControlSessionConfig["encodeImage"];
  imagesDiffer?: LiveControlSessionConfig["imagesDiffer"];
};

export type ScoutLiveScreenService = ReturnType<typeof createScoutLiveScreenService>;

type ActiveDesktopLiveSession = {
  owner: object;
  botId: BotId;
  stop: () => void;
};

/** At most ONE active Live Screen session exists on this physical desktop across all runtimes. */
let activeDesktopLive: ActiveDesktopLiveSession | null = null;

const OFF_LIVE_STATE: LiveScreenState = {
  active: false,
  phase: "off",
  muted: false,
  statusText: "",
};

const VALID_ACTIONS = new Set([
  "start",
  "stop",
  "mute",
  "unmute",
  "stop_action",
  "confirm",
  "cancel",
  "resume",
  "utterance",
]);

/** Validates wire args for `bots.call({ method: "liveScreenAction" })`. Returns null if invalid. */
export function parseLiveScreenActionArgs(raw: unknown): LiveScreenActionArgs | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const action = typeof rec.action === "string" ? rec.action.trim() : "";
  if (!VALID_ACTIONS.has(action)) return null;
  if (action === "utterance") {
    const text = typeof rec.text === "string" ? rec.text.trim() : "";
    if (!text) return null;
    const audioBase64 = typeof rec.audioBase64 === "string" && rec.audioBase64.trim() ? rec.audioBase64.trim() : undefined;
    return { action: "utterance", text, ...(audioBase64 ? { audioBase64 } : {}) };
  }
  return { action } as LiveScreenActionArgs;
}

function defaultResolveGeminiApiKey(): string {
  let fromStore = "";
  try {
    fromStore = getApiKey("gemini") || getApiKey("google") || "";
  } catch {
    fromStore = "";
  }
  const fromEnv = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "";
  return (fromStore || fromEnv).trim();
}

async function defaultDetectProviders(): Promise<DetectedMotorProviders> {
  const signedIn = new Set<string>();
  const bins: Partial<Record<CuaMotorProviderId, string>> = {};

  try {
    const statuses = await detectCliAuthStatuses({ skipAuthProbe: true });
    for (const s of statuses) {
      if (s.cli !== "claude" && s.cli !== "codex" && s.cli !== "antigravity") continue;
      if (s.authenticated) {
        signedIn.add(s.cli);
      }
      if (s.path) {
        bins[s.cli] = s.path;
      }
    }
  } catch {
    // Fall back to known binary lookup below if auth probe is unavailable.
  }

  const binFallbacks: Array<{ provider: CuaMotorProviderId; cmd: string }> = [
    { provider: "claude", cmd: "claude" },
    { provider: "codex", cmd: "codex" },
    { provider: "antigravity", cmd: "agy" },
    { provider: "opencode", cmd: "opencode" },
  ];
  for (const { provider, cmd } of binFallbacks) {
    if (!bins[provider]) {
      const resolved = resolveExecutableFromKnownLocations(cmd)?.path;
      if (resolved) {
        bins[provider] = resolved;
        if (provider === "opencode") signedIn.add("opencode");
      }
    }
  }

  return { signedInProviders: [...signedIn], bins };
}

async function resolveScoutProviderFamily(args: {
  identity: CtoIdentity | null;
  botSummary: BotSummary | null | undefined;
  chat: Partial<ScoutLiveScreenChatPort> | null | undefined;
  chatSessionId: string;
}): Promise<string> {
  const prefs = args.identity?.modelPreferences ?? null;
  const fromPref = foldCtoPreferenceProvider(prefs?.provider);
  if (fromPref) return fromPref;
  const modelIdCandidates = [prefs?.modelId, args.botSummary?.brain?.modelId];
  for (const modelId of modelIdCandidates) {
    if (!modelId) continue;
    const desc = getModelById(modelId);
    const resolved = desc ? resolveChatProviderForDescriptor(desc) : null;
    if (resolved?.provider) return resolved.provider;
  }
  if (args.chat?.getSessionSummary) {
    try {
      const summary = await args.chat.getSessionSummary(args.chatSessionId);
      if (summary?.provider) return summary.provider;
      if (summary?.modelId) {
        const desc = getModelById(summary.modelId);
        const resolved = desc ? resolveChatProviderForDescriptor(desc) : null;
        if (resolved?.provider) return resolved.provider;
      }
    } catch {
      // Best-effort session summary read.
    }
  }
  return "";
}

function resolveScoutTheme(
  botSummary: BotSummary | null | undefined,
  identity: CtoIdentity | null,
): { scoutName: string; accentHex: string } {
  const scoutName = botSummary?.name?.trim() || identity?.name?.trim() || "Scout";
  const accentHex = botSummary?.look?.color
    ? botColorById(botSummary.look.color).dark
    : identity?.avatar?.color && /^#[0-9a-f]{6}$/i.test(identity.avatar.color)
      ? identity.avatar.color
      : botColorById("indigo").dark;
  return { scoutName, accentHex };
}

function formatOpenWorkSummary(items: ReadonlyArray<CtoOpenWorkItem> | null | undefined): string {
  if (!items?.length) return "";
  const open = items.filter((item) => !item.doneAt).slice(0, 8);
  if (!open.length) return "";
  return open
    .map((item) => {
      const ownerTag = item.owner === "user" ? "[waiting on user]" : "[tracking]";
      const label = item.title ? `${item.title}: ${item.text}` : item.text;
      return `- ${ownerTag} ${label}`;
    })
    .join("\n");
}

const STOP_WORDS = new Set([
  "what", "where", "when", "who", "why", "how", "which", "that", "this", "these", "those",
  "with", "from", "about", "into", "onto", "your", "their", "have", "does", "did", "was",
  "were", "been", "being", "will", "would", "could", "should", "there", "here", "just",
  "the", "and", "for", "are", "but", "not", "you", "all", "can", "had", "her", "his",
  "one", "our", "out", "has", "its",
]);

function extractSearchKeywords(question: string): string[] {
  const tokens = question
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, " ")
    .split(/\s+/)
    .filter((tok) => tok.length >= 3 && !STOP_WORDS.has(tok));
  return [...new Set(tokens)].slice(0, 6);
}

/** Fail-safe Layer-3 memory + archive lookup for `ask_scout`. */
function queryScoutMemory(memory: CtoMemoryService | null | undefined, question: string): string {
  if (!memory) return "Scout memory is unavailable in this session.";
  const cleanQuestion = question.trim();
  if (!cleanQuestion) return "No question provided.";

  const keywords = extractSearchKeywords(cleanQuestion);
  const hits: string[] = [];
  const seen = new Set<string>();
  const addHit = (source: string, text: string): void => {
    const clean = redactSecrets(text.replace(/\s+/g, " ").trim());
    if (!clean) return;
    const key = clean.toLowerCase().slice(0, 96);
    if (seen.has(key)) return;
    seen.add(key);
    hits.push(`[${source}] ${clean.slice(0, 220)}`);
  };

  // 1. Search pinned notes, user notes, rules, and open work for keyword matches.
  if (keywords.length > 0) {
    const scanLines = (source: string, raw: string | null | undefined): void => {
      if (!raw) return;
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.replace(/^[-*]\s+/, "").trim();
        if (!trimmed) continue;
        const lower = trimmed.toLowerCase();
        if (keywords.some((kw) => lower.includes(kw))) {
          addHit(source, trimmed);
        }
      }
    };
    try {
      scanLines("memory", memory.readNotes("project"));
      scanLines("about-you", memory.readNotes("user"));
      scanLines("rules", memory.readRules());
      for (const item of memory.readOpenWork()) {
        if (item.doneAt) continue;
        const text = item.title ? `${item.title}: ${item.text}` : item.text;
        const lower = text.toLowerCase();
        if (keywords.some((kw) => lower.includes(kw))) {
          addHit("open-work", text);
        }
      }
    } catch {
      // Best-effort pinned-note scan.
    }
  }

  // 2. Query the Scout's SQLite archive (full query first, then top keywords if empty).
  try {
    const primaryQuery = keywords.length > 0 ? keywords.slice(0, 3).join(" ") : cleanQuestion.slice(0, 120);
    let page = memory.searchArchive({ query: primaryQuery, limit: 6 });
    if (page.entries.length === 0 && keywords.length > 1) {
      for (const kw of keywords.slice(0, 3)) {
        page = memory.searchArchive({ query: kw, limit: 4 });
        if (page.entries.length > 0) break;
      }
    }
    for (const entry of page.entries.slice(0, 6)) {
      addHit(`archive:${entry.kind}`, entry.text);
    }
  } catch {
    // Best-effort archive search.
  }

  if (hits.length === 0) {
    return "No matching note or archived fact found in Scout memory.";
  }
  const joined = hits.slice(0, 6).join("\n");
  return joined.length <= 750 ? joined : `${joined.slice(0, 749).trimEnd()}…`;
}

// ── Cross-platform image encoding (native perception + pure-JS crop & Set-of-Marks) ──

// Compact 3x5 pixel bitmap glyphs for digits 0-9 (used for Set-of-Marks `[N]` badges on macOS & Windows).
const DIGIT_GLYPHS_3X5: Readonly<Record<string, readonly string[]>> = {
  "0": ["111", "101", "101", "101", "111"],
  "1": ["010", "110", "010", "010", "111"],
  "2": ["111", "001", "111", "100", "111"],
  "3": ["111", "001", "111", "001", "111"],
  "4": ["101", "101", "111", "001", "001"],
  "5": ["111", "100", "111", "001", "111"],
  "6": ["111", "100", "111", "101", "111"],
  "7": ["111", "001", "010", "010", "010"],
  "8": ["111", "101", "111", "101", "111"],
  "9": ["111", "101", "111", "001", "111"],
};

function setPixel(buf: Buffer, w: number, h: number, x: number, y: number, r: number, g: number, b: number): void {
  if (x < 0 || y < 0 || x >= w || y >= h) return;
  const idx = (y * w + x) * 4;
  buf[idx] = r;
  buf[idx + 1] = g;
  buf[idx + 2] = b;
  buf[idx + 3] = 255;
}

function drawSetOfMarkBadges(buf: Buffer, width: number, height: number, marks: ReadonlyArray<SetOfMarkBadge>): void {
  const scale = width >= 900 ? 2 : 1;
  for (const m of marks) {
    const digits = String(m.ref);
    const glyphW = 3 * scale;
    const glyphH = 5 * scale;
    const gap = scale;
    const padX = 2 * scale;
    const padY = 2 * scale;
    const boxW = digits.length * glyphW + Math.max(0, digits.length - 1) * gap + padX * 2;
    const boxH = glyphH + padY * 2;
    const cx = Math.round((m.x / 1000) * width);
    const cy = Math.round((m.y / 1000) * height);
    const bx = Math.max(0, Math.min(width - boxW, cx - Math.floor(boxW / 2)));
    const by = Math.max(0, Math.min(height - boxH, cy - Math.floor(boxH / 2)));

    // Cyan badge fill with crisp dark border so numbered refs read cleanly on both dark & light UIs.
    for (let dy = 0; dy < boxH; dy++) {
      for (let dx = 0; dx < boxW; dx++) {
        const border = dx === 0 || dy === 0 || dx === boxW - 1 || dy === boxH - 1;
        setPixel(buf, width, height, bx + dx, by + dy, border ? 10 : 0, border ? 24 : 212, border ? 32 : 255);
      }
    }
    for (let di = 0; di < digits.length; di++) {
      const glyph = DIGIT_GLYPHS_3X5[digits[di]!];
      if (!glyph) continue;
      const ox = bx + padX + di * (glyphW + gap);
      const oy = by + padY;
      for (let row = 0; row < 5; row++) {
        const bits = glyph[row]!;
        for (let col = 0; col < 3; col++) {
          if (bits[col] !== "1") continue;
          for (let sy = 0; sy < scale; sy++) {
            for (let sx = 0; sx < scale; sx++) {
              setPixel(buf, width, height, ox + col * scale + sx, oy + row * scale + sy, 8, 12, 18);
            }
          }
        }
      }
    }
  }
}

async function decodeRgba(bytes: Buffer): Promise<{ data: Uint8Array; width: number; height: number } | null> {
  try {
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
      const pngMod = await import("pngjs");
      const PNG = pngMod.PNG ?? (pngMod as unknown as { default?: { PNG?: typeof pngMod.PNG } }).default?.PNG;
      if (!PNG) return null;
      const decoded = PNG.sync.read(bytes);
      return { data: decoded.data, width: decoded.width, height: decoded.height };
    }
    const jpegMod = await import("jpeg-js");
    const decode = jpegMod.decode ?? (jpegMod as unknown as { default?: { decode?: typeof jpegMod.decode } }).default?.decode;
    if (!decode) return null;
    const decoded = decode(bytes, { useTArray: true, maxResolutionInMP: 25, maxMemoryUsageInMB: 1024 });
    return { data: decoded.data, width: decoded.width, height: decoded.height };
  } catch {
    return null;
  }
}

async function defaultEncodeImage(
  filePath: string,
  maxWidth = 1280,
  options?: ImageEncodeOptions,
): Promise<{ mimeType: string; base64: string }> {
  const needsCrop = Boolean(options?.crop);
  const needsMarks = Boolean(options?.marks && options.marks.length > 0);

  if (!needsCrop && !needsMarks) {
    try {
      const img = await localPerceptionService.prepareImageForJevVision(filePath, maxWidth);
      return { mimeType: "image/jpeg", base64: img.jpegBuffer.toString("base64") };
    } catch {
      const raw = await readFile(filePath);
      return { mimeType: "image/png", base64: raw.toString("base64") };
    }
  }

  try {
    const raw = await readFile(filePath);
    const decoded = await decodeRgba(raw);
    if (!decoded || decoded.width <= 0 || decoded.height <= 0) {
      return { mimeType: "image/png", base64: raw.toString("base64") };
    }
    const crop = options?.crop;
    const sx0 = crop ? Math.max(0, Math.min(decoded.width - 1, Math.floor((crop.x0 / 1000) * decoded.width))) : 0;
    const sy0 = crop ? Math.max(0, Math.min(decoded.height - 1, Math.floor((crop.y0 / 1000) * decoded.height))) : 0;
    const sx1 = crop ? Math.max(sx0 + 1, Math.min(decoded.width, Math.ceil((crop.x1 / 1000) * decoded.width))) : decoded.width;
    const sy1 = crop ? Math.max(sy0 + 1, Math.min(decoded.height, Math.ceil((crop.y1 / 1000) * decoded.height))) : decoded.height;
    const srcW = sx1 - sx0;
    const srcH = sy1 - sy0;

    const scale = srcW > maxWidth ? maxWidth / srcW : 1;
    const outW = Math.max(1, Math.round(srcW * scale));
    const outH = Math.max(1, Math.round(srcH * scale));
    const out = Buffer.alloc(outW * outH * 4, 255);
    const src = decoded.data;
    for (let y = 0; y < outH; y++) {
      const srcY = sy0 + Math.min(srcH - 1, Math.floor(((y + 0.5) * srcH) / outH));
      const rowOff = srcY * decoded.width;
      for (let x = 0; x < outW; x++) {
        const srcX = sx0 + Math.min(srcW - 1, Math.floor(((x + 0.5) * srcW) / outW));
        const sIdx = (rowOff + srcX) * 4;
        const dIdx = (y * outW + x) * 4;
        out[dIdx] = src[sIdx]!;
        out[dIdx + 1] = src[sIdx + 1]!;
        out[dIdx + 2] = src[sIdx + 2]!;
        out[dIdx + 3] = 255;
      }
    }

    if (needsMarks && options?.marks) {
      drawSetOfMarkBadges(out, outW, outH, options.marks);
    }

    const jpegMod = await import("jpeg-js");
    const encode = jpegMod.encode ?? (jpegMod as unknown as { default?: { encode?: typeof jpegMod.encode } }).default?.encode;
    if (encode) {
      const encoded = encode({ data: out, width: outW, height: outH }, 80);
      return { mimeType: "image/jpeg", base64: Buffer.from(encoded.data).toString("base64") };
    }
    return { mimeType: "image/png", base64: raw.toString("base64") };
  } catch {
    try {
      const img = await localPerceptionService.prepareImageForJevVision(filePath, maxWidth);
      return { mimeType: "image/jpeg", base64: img.jpegBuffer.toString("base64") };
    } catch {
      const raw = await readFile(filePath);
      return { mimeType: "image/png", base64: raw.toString("base64") };
    }
  }
}

async function defaultImagesDiffer(beforePath: string, afterPath: string, beforeBytes?: Buffer): Promise<boolean> {
  try {
    const [aBytes, bBytes] = await Promise.all([
      beforeBytes && beforeBytes.length > 0 ? Promise.resolve(beforeBytes) : readFile(beforePath),
      readFile(afterPath),
    ]);
    if (aBytes.length === bBytes.length && aBytes.equals(bBytes)) return false;
    const [a, b] = await Promise.all([decodeRgba(aBytes), decodeRgba(bBytes)]);
    if (!a || !b) {
      const ha = createHash("sha256").update(aBytes).digest("hex");
      const hb = createHash("sha256").update(bBytes).digest("hex");
      return ha !== hb;
    }
    if (a.width !== b.width || a.height !== b.height) return true;
    // Strided perceptual sampling ignores single-pixel cursor blinks while catching real UI updates.
    const step = Math.max(2, Math.floor(Math.sqrt((a.width * a.height) / 48_000)));
    let changed = 0;
    for (let y = 0; y < a.height; y += step) {
      const row = y * a.width;
      for (let x = 0; x < a.width; x += step) {
        const i = (row + x) * 4;
        const dr = Math.abs(a.data[i]! - b.data[i]!);
        const dg = Math.abs(a.data[i + 1]! - b.data[i + 1]!);
        const db = Math.abs(a.data[i + 2]! - b.data[i + 2]!);
        if (Math.max(dr, dg, db) > 24) {
          changed += 1;
          if (changed >= 12) return true;
        }
      }
    }
    return false;
  } catch {
    return true;
  }
}

type LiveSessionReceipt = {
  utterance: string;
  summary: string;
  ok: boolean;
};

type LiveSessionHandle = {
  generation: number;
  botId: BotId;
  chatSessionId: string;
  scoutName: string;
  accentHex: string;
  motorLabel: string;
  session: LiveControlSession;
  primaryMotor: CuaMotorClient | null;
  getFallbackMotor: () => CuaMotorClient | null;
  disposeFallbackMotor: () => void;
  state: LiveScreenState;
  confirmSeq: number;
  handoffResetTimer: ReturnType<typeof setTimeout> | null;
  recapWindowStart: number;
  receipts: LiveSessionReceipt[];
  chat: Partial<ScoutLiveScreenChatPort> | null;
  unsubscribeTakeover: () => void;
  unsubscribeForceOff: () => void;
};

function formatRecapDuration(ms: number): string {
  const sec = Math.max(1, Math.round(ms / 1_000));
  if (sec < 60) return `${sec}s`;
  const mins = Math.round(sec / 60);
  return `${mins}m`;
}

export function createScoutLiveScreenService(deps: ScoutLiveScreenDeps) {
  const instanceToken = {};
  const platform = deps.platform ?? process.platform;
  const supported = !deps.cloud && (platform === "darwin" || platform === "win32");
  const getGeminiKey = deps.getGeminiApiKey ?? defaultResolveGeminiApiKey;
  const detectProviders = deps.detectProviders ?? defaultDetectProviders;
  const buildMotorClient = deps.createMotorClient ?? createCuaMotorClient;
  const encodeImage = deps.encodeImage ?? defaultEncodeImage;
  const imagesDiffer = deps.imagesDiffer ?? defaultImagesDiffer;

  let active: LiveSessionHandle | null = null;
  let sessionGen = 0;
  let disposed = false;

  const emitState = (botId: BotId, chatSessionId: string | null, next: LiveScreenState): ScreenControlState => {
    const merged = deps.screenControl.setLiveState(botId, chatSessionId, next);
    try {
      deps.onStateChanged?.(botId, next);
    } catch {
      // Observer failures must never break Live Screen state updates.
    }
    return merged;
  };

  const updateActiveState = (
    handle: LiveSessionHandle,
    patch: Partial<LiveScreenState>,
  ): ScreenControlState | null => {
    if (active !== handle || disposed) return null;
    handle.state = { ...handle.state, ...patch };
    return emitState(handle.botId, handle.chatSessionId, handle.state);
  };

  const clearHandoffTimer = (handle: LiveSessionHandle): void => {
    if (handle.handoffResetTimer) {
      clearTimeout(handle.handoffResetTimer);
      handle.handoffResetTimer = null;
    }
  };

  const flushRecapToChat = (handle: LiveSessionHandle): void => {
    if (handle.receipts.length === 0) return;
    const entries = handle.receipts.splice(0, handle.receipts.length);
    const duration = formatRecapDuration(Date.now() - handle.recapWindowStart);
    handle.recapWindowStart = Date.now();
    const count = entries.length;
    const title = `Live Screen · ${count} screen ${count === 1 ? "action" : "actions"} (${duration})`;
    const detail = entries
      .map((entry) => `"${entry.utterance}" → ${entry.ok ? entry.summary : `Failed: ${entry.summary}`}`)
      .join("\n");
    if (deps.appendReceipt) {
      deps.appendReceipt({
        botId: handle.botId,
        chatSessionId: handle.chatSessionId,
        line: `${title}\n${detail}`,
        chat: handle.chat,
      });
      return;
    }
    try {
      handle.chat?.recordSystemNotice?.({
        sessionId: handle.chatSessionId,
        message: title,
        detail,
      });
    } catch {
      // Best-effort grouped transcript recap — never throw if chat is busy/unmanaged.
    }
  };

  const stopActive = (reason: string): ScreenControlState | null => {
    const current = active;
    if (!current) return null;
    active = null;
    clearHandoffTimer(current);
    flushRecapToChat(current);
    if (activeDesktopLive?.owner === instanceToken) {
      activeDesktopLive = null;
    }
    try {
      current.unsubscribeTakeover();
    } catch {
      // Ignore unsubscribe failure during teardown.
    }
    try {
      current.unsubscribeForceOff();
    } catch {
      // Ignore unsubscribe failure during teardown.
    }
    try {
      current.session.stop(reason, null);
    } catch {
      // Ignore stop failure during teardown.
    }
    try {
      current.primaryMotor?.dispose();
    } catch {
      // Ignore motor dispose failure.
    }
    try {
      current.disposeFallbackMotor();
    } catch {
      // Ignore fallback motor dispose failure.
    }
    try {
      deps.screenControl.service.clear({ chatSessionId: current.chatSessionId }, {});
    } catch {
      // Ignore clear failure if native helper already exited.
    }
    try {
      deps.screenControl.endLiveControl({ botId: current.botId, chatSessionId: current.chatSessionId });
    } catch {
      // Ignore endLiveControl failure during teardown.
    }
    return emitState(current.botId, current.chatSessionId, { ...OFF_LIVE_STATE });
  };

  const sendHandoffToChat = async (args: {
    botId: BotId;
    chatSessionId: string;
    text: string;
    chat: Partial<ScoutLiveScreenChatPort> | null;
  }): Promise<void> => {
    if (deps.sendToScoutChat) {
      await deps.sendToScoutChat(args);
      return;
    }
    if (!args.chat?.sendMessage) {
      throw new Error("Scout chat service is not available for handoff.");
    }
    await args.chat.sendMessage(
      { sessionId: args.chatSessionId, text: args.text } as never,
      { routeActiveToSteer: true },
    );
  };

  const queueLiveAgentNote = (args: {
    botId: BotId;
    chatSessionId: string;
    line: string;
    chat: Partial<ScoutLiveScreenChatPort> | null;
  }): void => {
    try {
      args.chat?.queueAgentNote?.({ sessionId: args.chatSessionId, note: args.line });
    } catch {
      // Best-effort next-turn context note — never throw if chat is busy/unmanaged.
    }
  };

  const startSession = async (input: ScoutLiveScreenActionInput): Promise<ScreenControlState> => {
    if (!supported) {
      throw new ScreenControlError(
        "screen_control_unsupported_platform",
        `Live Screen needs ${BRAND.NAME} on a Mac or on Windows.`,
      );
    }
    const { botId, chatSessionId } = input;
    if (!chatSessionId) {
      throw new ScreenControlError("screen_control_not_started", `This ${BRAND.BOT_NOUN} has no chat session yet.`);
    }

    // Idempotent if already active for this same Scout.
    if (active && active.botId === botId && active.state.active) {
      deps.screenControl.refreshLiveInputOrigin(chatSessionId, input.inputOrigin);
      return deps.screenControl.state(botId, chatSessionId);
    }

    // Enforce single active Live Screen session across this desktop (both in this runtime and any sibling runtime).
    if (active) {
      stopActive("switched_scout");
    }
    if (activeDesktopLive && activeDesktopLive.owner !== instanceToken) {
      try {
        activeDesktopLive.stop();
      } catch {
        // Ignore prior runtime stop failure.
      }
      activeDesktopLive = null;
    }

    const myGen = ++sessionGen;
    const identity = (() => {
      try {
        return input.botServices?.state?.getIdentity() ?? null;
      } catch {
        return null;
      }
    })();
    const { scoutName, accentHex } = resolveScoutTheme(input.botSummary, identity);
    const memory = input.botServices?.memory ?? null;
    const chat = input.chat ?? null;

    // Resolve predefined small CLI subscription motor strictly from the Scout's provider family ($0 to DAEX).
    const chatProvider = await resolveScoutProviderFamily({
      identity,
      botSummary: input.botSummary,
      chat,
      chatSessionId,
    });
    const detected = await detectProviders();
    const route = resolveCuaMotorRoute({
      mode: chatProvider ? "same_provider" : "fastest_across_accounts",
      chatProvider,
      signedInProviders: detected.signedInProviders,
      allowGeminiApiFallback: false,
    });
    const motorLabel = route.kind === "sidecar" ? route.entry.label : "Scout thread";

    const startingState: LiveScreenState = {
      active: true,
      phase: "starting",
      muted: false,
      statusText: `Starting Live Screen for ${scoutName}…`,
      motorLabel,
      confirm: null,
      handoffText: null,
      error: null,
    };
    emitState(botId, chatSessionId, startingState);

    // Build prompt-cached Scout brief ONCE for the entire Live Screen session.
    const recentMessages = await (async () => {
      if (!chat?.readTranscript) return [];
      try {
        const entries = await chat.readTranscript(chatSessionId, 16);
        return entries.map((entry) => ({ role: entry.role, text: entry.displayText || entry.text }));
      } catch {
        return [];
      }
    })();
    const storySummary = (() => {
      try {
        return memory?.readStory()?.summary ?? "";
      } catch {
        return "";
      }
    })();
    const openWorkSummary = (() => {
      try {
        return formatOpenWorkSummary(memory?.readOpenWork());
      } catch {
        return "";
      }
    })();
    const scoutBrief = buildScoutLiveBrief({
      scoutName,
      personality: input.botSummary?.personality ?? identity?.personality ?? null,
      persona: identity?.persona ?? null,
      aboutYouText: (() => {
        try {
          return memory?.readNotes("user") ?? "";
        } catch {
          return "";
        }
      })(),
      memoryMarkdown: (() => {
        try {
          return memory?.readNotes("project") ?? "";
        } catch {
          return "";
        }
      })(),
      rulesMarkdown: (() => {
        try {
          return memory?.readRules() ?? "";
        } catch {
          return "";
        }
      })(),
      openWorkSummary,
      storySummary,
      recentMessages,
    });

    // If another start/stop raced while reading transcript/providers, bail cleanly.
    if (disposed || sessionGen !== myGen) {
      return deps.screenControl.state(botId, chatSessionId);
    }

    // Start native screen control in `"drive"` mode and theme the stage with the Scout's color + name.
    try {
      await deps.screenControl.beginLiveControl({
        botId,
        chatSessionId,
        inputOrigin: input.inputOrigin,
      });
      deps.screenControl.service.setTheme({ chatSessionId }, { accentHex, scoutName });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      deps.logger?.warn("live_screen.start_failed", { botId, error: msg });
      return emitState(botId, chatSessionId, {
        active: false,
        phase: "error",
        muted: false,
        statusText: msg,
        motorLabel,
        error: msg,
      });
    }

    if (disposed || sessionGen !== myGen) {
      deps.screenControl.endLiveControl({ botId, chatSessionId });
      return deps.screenControl.state(botId, chatSessionId);
    }

    const primaryMotor = route.kind === "sidecar" ? buildMotorClient(route.entry, detected.bins) : null;
    const fallbackCatalogId = route.kind === "sidecar" ? CUA_ESCALATION_FALLBACK_BY_PRIMARY[route.entry.id] : undefined;
    const fallbackEntry = fallbackCatalogId
      ? CUA_VISION_HELPER_CATALOG.find((entry) => entry.id === fallbackCatalogId) ?? null
      : null;
    let lazyFallbackMotor: CuaMotorClient | null = null;
    const getFallbackMotor = (): CuaMotorClient | null => {
      if (!fallbackEntry) return null;
      if (!lazyFallbackMotor) {
        lazyFallbackMotor = buildMotorClient(fallbackEntry, detected.bins);
      }
      return lazyFallbackMotor;
    };
    const disposeFallbackMotor = (): void => {
      lazyFallbackMotor?.dispose();
      lazyFallbackMotor = null;
    };

    const callCtx = { chatSessionId };
    let handleRef: LiveSessionHandle | null = null;

    const session = new LiveControlSession({
      copilot: {
        look: (lookInput) => deps.screenControl.service.look(callCtx, lookInput),
        batch: (batchArgs) => deps.screenControl.service.batch(callCtx, batchArgs),
        clearOverlays: () => {
          try {
            deps.screenControl.service.clear(callCtx, {});
          } catch {
            // Ignore overlay clear failure if native helper exited.
          }
        },
        ensureStarted: async (_mode, clearHumanHold) => {
          if (clearHumanHold) {
            deps.screenControl.refreshLiveInputOrigin(chatSessionId, input.inputOrigin);
          }
          const st = deps.screenControl.service.status(callCtx);
          if (!st.mine || st.mode !== "drive") {
            await deps.screenControl.beginLiveControl({
              botId,
              chatSessionId,
              inputOrigin: input.inputOrigin,
            });
            deps.screenControl.service.setTheme(callCtx, { accentHex, scoutName });
          }
        },
        invalidateActive: () => {
          invalidateActiveScreenControlForChat(chatSessionId);
        },
      },
      getMode: () => "drive",
      // Locked v1 rule: System 2 is strictly the user's own CLI subscription (`motor-only`), never Gemini REST motor.
      getStrategy: () => "motor-only",
      // Optional System 1 (`Gemini Decision 2`): only enabled when a Gemini API key is configured; skips cleanly otherwise.
      getGeminiApiKey: getGeminiKey,
      isSystem1Enabled: () => Boolean(getGeminiKey().trim()),
      getMotorClient: () => primaryMotor,
      getFallbackMotorClient: getFallbackMotor,
      getAuthorizedMotorMode: () => (primaryMotor ? "client" : "none"),
      isMotorGeminiRest: () => false,
      isConfirmExternalSendsEnabled: () => true,
      encodeImage,
      imagesDiffer,
      scoutBrief,
      enableParamTemplates: true,
      onAskScout: async (question) => queryScoutMemory(memory, question),
      onHandoffScout: async ({ instruction, screenContext }) => {
        const current = handleRef;
        if (current && active === current) {
          flushRecapToChat(current);
          updateActiveState(current, {
            phase: "handoff",
            handoffText: instruction.slice(0, 240),
            statusText: `Handing off to ${scoutName}…`,
            confirm: null,
          });
        }
        const handoffBody = [
          `[Live Screen handoff] ${instruction}`,
          screenContext ? `\nScreen context:\n${screenContext}` : "",
        ]
          .filter(Boolean)
          .join("\n");
        try {
          deps.screenControl.refreshLiveInputOrigin(chatSessionId, input.inputOrigin);
          await sendHandoffToChat({ botId, chatSessionId, text: handoffBody, chat });
          return { accepted: true, summary: `Handed off to ${scoutName}: ${instruction.slice(0, 140)}` };
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          return { accepted: false, summary: `Could not hand off to ${scoutName}: ${msg}` };
        }
      },
      sendToChatFallback: async (goal, context) => {
        const text = [
          `[Live Screen] ${goal}`,
          context ? `\n${context}` : "",
        ]
          .filter(Boolean)
          .join("\n");
        try {
          deps.screenControl.refreshLiveInputOrigin(chatSessionId, input.inputOrigin);
          await sendHandoffToChat({ botId, chatSessionId, text, chat });
          return { ok: true, summary: `Sent to ${scoutName}: ${goal.slice(0, 140)}` };
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          return { ok: false, summary: `Could not reach ${scoutName}: ${msg}` };
        }
      },
      onRunCompleted: ({ utterance, summary, ok, handedOff }) => {
        if (handedOff || !summary.trim()) return;
        const cleanUtterance = redactSecrets(utterance.replace(/\s+/g, " ").trim()).slice(0, 80);
        const cleanSummary = redactSecrets(summary.replace(/\s+/g, " ").trim()).slice(0, 140);
        const line = `[Live Screen] "${cleanUtterance}" → ${ok ? cleanSummary : `Failed: ${cleanSummary}`}`;
        queueLiveAgentNote({ botId, chatSessionId, line, chat });
        const current = handleRef;
        if (current && current.receipts.length < 40) {
          current.receipts.push({ utterance: cleanUtterance, summary: cleanSummary, ok });
        }
      },
      onStateChange: ({ pillState, sessionState, detail }) => {
        const current = handleRef;
        if (!current || active !== current) return;
        let nextPhase: LiveScreenPhase;
        if (sessionState === "HELD") {
          nextPhase = "paused";
        } else if (current.state.confirm) {
          nextPhase = "confirm";
        } else if (current.state.phase === "handoff" && pillState !== "acting") {
          nextPhase = "handoff";
        } else if (pillState === "acting") {
          nextPhase = "acting";
        } else {
          nextPhase = "listening";
        }
        updateActiveState(current, {
          phase: nextPhase,
          statusText: detail || (nextPhase === "listening" ? (current.state.muted ? "Muted" : "Listening…") : ""),
          ...(pillState === "error" && detail ? { error: detail } : pillState === "acting" ? { error: null } : {}),
        });
      },
      onConfirmChange: (pending: PendingConfirmAction | null) => {
        const current = handleRef;
        if (!current || active !== current) return;
        const confirm: LiveScreenConfirm | null = pending
          ? {
              id: `confirm_${++current.confirmSeq}`,
              prompt: pending.prompt,
              summary: pending.summary,
            }
          : null;
        updateActiveState(current, {
          confirm,
          phase: confirm ? "confirm" : current.session.getState() === "HELD" ? "paused" : "listening",
          statusText: confirm ? confirm.prompt : current.state.muted ? "Muted" : "Listening…",
        });
      },
      onReplyCard: (card) => {
        const current = handleRef;
        if (!current || active !== current) return;
        updateActiveState(current, {
          lastReply: card.body,
          ...(!card.ok ? { error: card.body } : { error: null }),
        });
      },
    });

    const unsubscribeTakeover = deps.screenControl.onTakeover(({ cause, latencyUs }) => {
      const current = handleRef;
      if (!current || active !== current) return;
      current.session.onHumanTakeover(cause, latencyUs);
      updateActiveState(current, {
        phase: "paused",
        confirm: null,
        statusText: "Paused — you took over the screen.",
      });
    });

    const unsubscribeForceOff = deps.screenControl.onForceOff((offBotId) => {
      const current = handleRef;
      if (!current || active !== current || current.botId !== offBotId) return;
      stopActive("screen_control_turned_off");
    });

    const handle: LiveSessionHandle = {
      generation: myGen,
      botId,
      chatSessionId,
      scoutName,
      accentHex,
      motorLabel,
      session,
      primaryMotor,
      getFallbackMotor,
      disposeFallbackMotor,
      state: {
        ...startingState,
        statusText: primaryMotor ? `Warming up ${motorLabel}…` : "Listening…",
      },
      confirmSeq: 0,
      handoffResetTimer: null,
      recapWindowStart: Date.now(),
      receipts: [],
      chat,
      unsubscribeTakeover,
      unsubscribeForceOff,
    };
    handleRef = handle;
    active = handle;
    activeDesktopLive = {
      owner: instanceToken,
      botId,
      stop: () => {
        stopActive("preempted_by_other_scout");
      },
    };

    if (!primaryMotor) {
      handle.state = {
        ...handle.state,
        phase: "listening",
        statusText: "Listening…",
      };
      return emitState(botId, chatSessionId, handle.state);
    }

    const currentState = emitState(botId, chatSessionId, handle.state);

    // Warm the CLI motor asynchronously so UI transitions cleanly `starting -> listening` without blocking start IPC.
    void primaryMotor
      .warmUp()
      .catch((error: unknown) => {
        deps.logger?.warn("live_screen.motor_warmup_failed", {
          botId,
          motor: primaryMotor.id,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        if (disposed || active !== handle || handle.generation !== myGen) return;
        if (handle.state.phase === "starting") {
          updateActiveState(handle, {
            phase: "listening",
            statusText: handle.state.muted ? "Muted" : "Listening…",
          });
        }
      });

    return currentState;
  };

  const handleAction = async (input: ScoutLiveScreenActionInput): Promise<ScreenControlState> => {
    const { botId, chatSessionId, action } = input;

    if (action.action === "start") {
      return await startSession(input);
    }

    if (action.action === "stop") {
      if (active && active.botId === botId) {
        return stopActive("user_stopped_live_screen") ?? deps.screenControl.state(botId, chatSessionId);
      }
      return emitState(botId, chatSessionId, { ...OFF_LIVE_STATE });
    }

    const current = active;
    if (!current || current.botId !== botId) {
      return deps.screenControl.state(botId, chatSessionId);
    }

    switch (action.action) {
      case "mute":
        return (
          updateActiveState(current, {
            muted: true,
            ...(current.state.phase === "listening" ? { statusText: "Muted" } : {}),
          }) ?? deps.screenControl.state(botId, current.chatSessionId)
        );

      case "unmute":
        return (
          updateActiveState(current, {
            muted: false,
            ...(current.state.phase === "listening" ? { statusText: "Listening…" } : {}),
          }) ?? deps.screenControl.state(botId, current.chatSessionId)
        );

      case "stop_action":
        clearHandoffTimer(current);
        current.session.stop("user_stop_action", "user_stop");
        return (
          updateActiveState(current, {
            phase: "paused",
            confirm: null,
            statusText: "Paused — say resume or a new command.",
          }) ?? deps.screenControl.state(botId, current.chatSessionId)
        );

      case "confirm": {
        deps.screenControl.refreshLiveInputOrigin(current.chatSessionId, input.inputOrigin);
        const res = await current.session.confirmPending();
        if (active !== current) return deps.screenControl.state(botId, current.chatSessionId);
        return (
          updateActiveState(current, {
            confirm: null,
            phase: current.session.getState() === "HELD" ? "paused" : "listening",
            lastReply: res.summary,
            statusText: res.summary || (current.state.muted ? "Muted" : "Listening…"),
            error: res.ok ? null : res.summary,
          }) ?? deps.screenControl.state(botId, current.chatSessionId)
        );
      }

      case "cancel":
        current.session.cancelPending();
        return (
          updateActiveState(current, {
            confirm: null,
            phase: current.session.getState() === "HELD" ? "paused" : "listening",
            lastReply: "Cancelled — draft left unsent.",
            statusText: current.state.muted ? "Muted" : "Listening…",
          }) ?? deps.screenControl.state(botId, current.chatSessionId)
        );

      case "resume":
        clearHandoffTimer(current);
        deps.screenControl.refreshLiveInputOrigin(current.chatSessionId, input.inputOrigin);
        current.session.resume();
        return (
          updateActiveState(current, {
            phase: "listening",
            confirm: null,
            error: null,
            handoffText: null,
            statusText: current.state.muted ? "Muted" : "Listening…",
          }) ?? deps.screenControl.state(botId, current.chatSessionId)
        );

      case "utterance": {
        clearHandoffTimer(current);
        deps.screenControl.refreshLiveInputOrigin(current.chatSessionId, input.inputOrigin);
        updateActiveState(current, {
          lastUtterance: action.text,
          handoffText: null,
          error: null,
        });
        const audioWav = action.audioBase64 ? Buffer.from(action.audioBase64, "base64") : undefined;
        const res = await current.session.handleSpokenCommand(action.text, { audioWav });
        if (active !== current) {
          return deps.screenControl.state(botId, current.chatSessionId);
        }

        if (res.handedOffToScout) {
          const handoffState =
            updateActiveState(current, {
              phase: "handoff",
              lastReply: res.summary,
              statusText: res.summary,
              confirm: null,
              error: null,
            }) ?? deps.screenControl.state(botId, current.chatSessionId);
          current.handoffResetTimer = setTimeout(() => {
            if (active !== current || current.state.phase !== "handoff") return;
            updateActiveState(current, {
              phase: "listening",
              handoffText: null,
              statusText: current.state.muted ? "Muted" : "Listening…",
            });
          }, 2_500);
          current.handoffResetTimer.unref?.();
          return handoffState;
        }

        if (res.awaitingConfirm) {
          return deps.screenControl.state(botId, current.chatSessionId);
        }

        const nextPhase: LiveScreenPhase =
          current.session.getState() === "HELD" ? "paused" : "listening";
        if (res.ignoredSideChatter || res.incompleteFragment) {
          return (
            updateActiveState(current, {
              phase: nextPhase,
              statusText: nextPhase === "paused" ? "Paused" : current.state.muted ? "Muted" : "Listening…",
            }) ?? deps.screenControl.state(botId, current.chatSessionId)
          );
        }

        return (
          updateActiveState(current, {
            phase: nextPhase,
            ...(res.summary ? { lastReply: res.summary } : {}),
            statusText:
              nextPhase === "paused"
                ? "Paused — say resume or a new command."
                : current.state.muted
                  ? "Muted"
                  : "Listening…",
            error: res.ok || res.aborted ? null : res.summary || null,
          }) ?? deps.screenControl.state(botId, current.chatSessionId)
        );
      }
    }
  };

  return {
    handleAction,
    getActiveBotId: (): BotId | null => active?.botId ?? null,
    getState: (botId: BotId): LiveScreenState => (active && active.botId === botId ? active.state : { ...OFF_LIVE_STATE }),
    stop: (reason = "service_stop"): void => {
      stopActive(reason);
    },
    dispose(): void {
      disposed = true;
      stopActive("runtime_disposed");
    },
  };
}
