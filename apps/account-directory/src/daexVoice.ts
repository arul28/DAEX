import * as Sentry from "@sentry/cloudflare";
import { authenticate, type CallerTokenEnv, type CallerTokenFailureReason } from "./callerToken";
import { captureDaexVoice, type CloudWaitUntil } from "./cloud/analytics";
import type { CloudPlanId } from "./cloud/contract";
import { limitsPlanIdOf, type AccountRow } from "./cloud/store";
import { logDaexVoiceRequest } from "./logging";
import { refuseSignedOutMachine } from "./machineGrants";
import { dailyLimitVar, readBoundedJson, secondsUntilNextUtcDay, utcDayKey } from "./sinkUtils";

/**
 * DAEX Voice (`gemini-live-1`, Google Live Interactions API).
 *
 * Paid DAEX plans (plus, pro, max) get DAEX Voice included without shipping
 * `GEMINI_API_KEY` in the app or proxying audio through Cloudflare:
 * - `GET  /voice/status`: eligibility (`eligible`, `planId`, `configured`, `capped`).
 * - `POST /voice/session`: validates paid plan + hidden daily safety caps,
 *   creates a `store: false` Live Interaction on Google's `v1beta` endpoint,
 *   mints a short-lived interaction-scoped auth token (`auth_tokens/...`), and
 *   returns `{ interactionId, authToken, expiresAt, planId, model }`.
 * - `POST /voice/usage`: settles call duration and reported token usage into
 *   `voice_usage_days` (user + `__all__` fleet row) and computes estimated
 *   Gemini spend in micro-dollars for safety caps and `costReport.ts`.
 * - `POST /voice/revoke`: best-effort revokes an ephemeral auth token on hangup.
 * - `POST /voice/sample`: synthesizes a short preview clip for Settings → Voice.
 *
 * Silent safety caps (`DAEX_VOICE_DAILY_*`) protect against runaway loops or
 * abuse without exposing quota meters in the product UI. Nothing from system
 * instructions, transcripts, or tool schemas is stored or logged.
 */

export const DAEX_VOICE_PREFIX = "/voice";
const STATUS_PATH = "/voice/status";
const SESSION_PATH = "/voice/session";
const USAGE_PATH = "/voice/usage";
const REVOKE_PATH = "/voice/revoke";
const SAMPLE_PATH = "/voice/sample";

const DEFAULT_VOICE_MODEL = "gemini-live-1";
const DEFAULT_TTS_MODEL = "gemini-2.5-flash-preview-tts";
const DEFAULT_GEMINI_API_BASE = "https://generativelanguage.googleapis.com";
const UPSTREAM_TIMEOUT_MS = 15_000;
const AUTH_TOKEN_TTL_SECONDS = 30 * 60;

// Silent safety caps (env-configurable, never surfaced as numeric meters in UI).
const DEFAULT_USER_DAILY_CALL_CAP = 120;
const DEFAULT_FLEET_DAILY_CALL_CAP = 2_000;
const DEFAULT_USER_DAILY_USD_CAP = 5;
const DEFAULT_FLEET_DAILY_USD_CAP = 100;
const DEFAULT_SAMPLE_DAILY_CAP = 40;

const MAX_SESSION_BODY_BYTES = 180_000;
const MAX_USAGE_BODY_BYTES = 8_192;
const MAX_REVOKE_BODY_BYTES = 4_096;
const MAX_SAMPLE_BODY_BYTES = 4_096;
const MAX_SYSTEM_INSTRUCTION_CHARS = 32_000;
const MAX_HISTORY_ITEMS = 16;
const MAX_HISTORY_ITEM_CHARS = 2_000;
const MAX_TOOLS = 24;
const MAX_DURATION_SECONDS = 4 * 60 * 60;
const MAX_TOKEN_COUNT = 50_000_000;

/** Fleet-wide aggregate row in `voice_usage_days`; Clerk user ids never collide with this. */
export const VOICE_FLEET_ROW = "__all__";
const KEEP_DAYS = 45;

// Published Gemini Live 1 paid pricing (micro-dollars per 1M tokens):
// Input: text $0.75, audio $3.00, video/image $1.00.
// Cached input (95% discount): text $0.0375, audio $0.15, video/image $0.05.
// Output (incl. thinking): text $4.50, audio $12.00.
const MICROS_PER_M_INPUT_TEXT = 750_000;
const MICROS_PER_M_INPUT_AUDIO = 3_000_000;
const MICROS_PER_M_INPUT_VIDEO = 1_000_000;
const MICROS_PER_M_CACHED_INPUT = 150_000; // conservative cached audio rate when aggregate
const MICROS_PER_M_OUTPUT_TEXT = 4_500_000;
const MICROS_PER_M_OUTPUT_AUDIO = 12_000_000;
// Conservative floor ($0.005/min audio in) if a call disconnects before usage_update arrives.
const FALLBACK_MICROS_PER_SECOND = 84;

const PREBUILT_VOICES = new Set([
  "Fola", "Zephyr", "Puck", "Charon", "Kore", "Fenrir", "Leda", "Orus", "Aoede",
  "Callirrhoe", "Autonoe", "Enceladus", "Iapetus", "Umbriel", "Algieba", "Despina",
  "Erinome", "Algenib", "Rasalgethi", "Laomedeia", "Achernar", "Alnilam", "Schedar",
  "Gacrux", "Pulcherrima", "Achird", "Zubenelgenubi", "Vindemiatrix", "Sadachbia",
  "Sadaltager", "Sulafat",
]);
const TTS_FALLBACK_VOICE = "Aoede";
const SAFE_INTERACTION_ID = /^[A-Za-z0-9._-]{4,128}$/;
const SAFE_AUTH_TOKEN_SUFFIX = /^[0-9a-f]{32,128}$/i;

export type DaexVoiceEnv = CallerTokenEnv & {
  DB: D1Database;
  /** Google Gemini API key. Secret only, never a var. */
  GEMINI_API_KEY?: string;
  /** Defaults to `gemini-live-1`. */
  DAEX_VOICE_MODEL?: string;
  /** Optional test/override base URL for Google's Generative Language API. */
  GEMINI_API_BASE_URL?: string;
  /** Silent daily per-user cap in whole USD (default 5). `0` pauses new sessions. */
  DAEX_VOICE_DAILY_USER_CAP_USD?: string;
  /** Silent daily fleet cap in whole USD (default 100). `0` pauses new sessions. */
  DAEX_VOICE_DAILY_FLEET_CAP_USD?: string;
  /** Silent daily per-user session count cap (default 120). */
  DAEX_VOICE_DAILY_USER_CALL_CAP?: string;
  /** Silent daily fleet session count cap (default 2000). */
  DAEX_VOICE_DAILY_FLEET_CALL_CAP?: string;
  POSTHOG_PROJECT_TOKEN?: string;
  POSTHOG_HOST?: string;
};

export const DAEX_VOICE_ERRORS = {
  notConfigured: "voice_not_configured",
  requiresPaidPlan: "voice_requires_paid_plan",
  safetyCap: "voice_safety_cap",
  methodNotAllowed: "voice_method_not_allowed",
  badRequest: "voice_bad_request",
  upstreamFailed: "voice_upstream_failed",
  notFound: "voice_not_found",
} as const;

export type DaexVoiceUsagePayload = {
  durationSeconds: number;
  inputAudioTokens: number;
  inputVideoTokens: number;
  inputTextTokens: number;
  cachedInputTokens: number;
  outputAudioTokens: number;
  outputTextTokens: number;
};

type VoiceReason =
  | CallerTokenFailureReason
  | "machine_signed_out"
  | "method_not_allowed"
  | "not_found"
  | "not_configured"
  | "requires_paid_plan"
  | "bad_request"
  | "user_call_cap"
  | "fleet_call_cap"
  | "user_spend_cap"
  | "fleet_spend_cap"
  | "budget_unavailable"
  | "upstream_unreachable"
  | "upstream_key_refused"
  | "upstream_rate_limited"
  | "upstream_rejected"
  | "upstream_failed";

const REPORTED_REASONS: Partial<Record<VoiceReason, "warning" | "error">> = {
  not_configured: "error",
  upstream_key_refused: "error",
  upstream_rate_limited: "warning",
  upstream_failed: "error",
  upstream_unreachable: "warning",
  budget_unavailable: "error",
  fleet_call_cap: "warning",
  fleet_spend_cap: "warning",
};

export function isDaexVoiceRequest(url: URL): boolean {
  const pathname = url.pathname.replace(/\/+$/, "");
  return pathname === STATUS_PATH
    || pathname === SESSION_PATH
    || pathname === USAGE_PATH
    || pathname === REVOKE_PATH
    || pathname === SAMPLE_PATH;
}

const json = (body: unknown, status: number, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });

function apiBaseOf(env: DaexVoiceEnv): string {
  return (env.GEMINI_API_BASE_URL?.trim() || DEFAULT_GEMINI_API_BASE).replace(/\/+$/, "");
}

function clampInt(value: unknown, max: number): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(max, Math.floor(num));
}

/**
 * Estimates Gemini Live 1 cost in micro-dollars from reported token counts and
 * call duration. Falls back to a conservative duration-based audio-in floor
 * when no token counts were received before disconnect.
 */
export function estimateGeminiLiveCostMicros(usage: DaexVoiceUsagePayload): number {
  const totalTokens =
    usage.inputAudioTokens
    + usage.inputVideoTokens
    + usage.inputTextTokens
    + usage.cachedInputTokens
    + usage.outputAudioTokens
    + usage.outputTextTokens;
  if (totalTokens === 0) {
    return Math.round(usage.durationSeconds * FALLBACK_MICROS_PER_SECOND);
  }
  const tokenCost =
    (usage.inputTextTokens * MICROS_PER_M_INPUT_TEXT) / 1_000_000
    + (usage.inputAudioTokens * MICROS_PER_M_INPUT_AUDIO) / 1_000_000
    + (usage.inputVideoTokens * MICROS_PER_M_INPUT_VIDEO) / 1_000_000
    + (usage.cachedInputTokens * MICROS_PER_M_CACHED_INPUT) / 1_000_000
    + (usage.outputTextTokens * MICROS_PER_M_OUTPUT_TEXT) / 1_000_000
    + (usage.outputAudioTokens * MICROS_PER_M_OUTPUT_AUDIO) / 1_000_000;
  return Math.max(0, Math.round(tokenCost));
}

async function planOf(env: DaexVoiceEnv, userId: string): Promise<CloudPlanId> {
  const account = await env.DB.prepare(
    "select plan, paid_plan, stripe_status, test_plan, test_computers, test_hours_milli from cloud_accounts where user_id = ?",
  ).bind(userId).first<Pick<AccountRow, "plan" | "paid_plan" | "stripe_status" | "test_plan" | "test_computers" | "test_hours_milli">>();
  return account ? limitsPlanIdOf(account) : "free";
}

function capsOf(env: DaexVoiceEnv) {
  return {
    userCallCap: dailyLimitVar(env.DAEX_VOICE_DAILY_USER_CALL_CAP, DEFAULT_USER_DAILY_CALL_CAP),
    fleetCallCap: dailyLimitVar(env.DAEX_VOICE_DAILY_FLEET_CALL_CAP, DEFAULT_FLEET_DAILY_CALL_CAP),
    userSpendCapMicros: dailyLimitVar(env.DAEX_VOICE_DAILY_USER_CAP_USD, DEFAULT_USER_DAILY_USD_CAP) * 1_000_000,
    fleetSpendCapMicros: dailyLimitVar(env.DAEX_VOICE_DAILY_FLEET_CAP_USD, DEFAULT_FLEET_DAILY_USD_CAP) * 1_000_000,
  };
}

type DayUsageRow = { calls: number; estimated_cost_micros: number };

async function readDayUsage(env: DaexVoiceEnv, day: string, row: string): Promise<DayUsageRow> {
  const result = await env.DB.prepare(
    "select calls, estimated_cost_micros from voice_usage_days where day = ? and user_id = ?",
  ).bind(day, row).first<DayUsageRow>();
  return {
    calls: Number(result?.calls ?? 0) || 0,
    estimated_cost_micros: Number(result?.estimated_cost_micros ?? 0) || 0,
  };
}

async function claimCallSlot(
  env: DaexVoiceEnv,
  day: string,
  row: string,
  callCap: number,
  spendCapMicros: number,
  nowMs: number,
): Promise<boolean> {
  if (callCap <= 0 || spendCapMicros <= 0) return false;
  const result = await env.DB.prepare(`
    insert into voice_usage_days (day, user_id, calls, updated_at)
    values (?, ?, 1, ?)
    on conflict(day, user_id) do update set
      calls = calls + 1,
      updated_at = excluded.updated_at
    where calls < ? and estimated_cost_micros < ?
  `).bind(day, row, nowMs, callCap, spendCapMicros).run();
  return (result.meta?.changes ?? 0) === 1;
}

async function refundCallSlot(env: DaexVoiceEnv, day: string, row: string, nowMs: number): Promise<void> {
  try {
    await env.DB.prepare(
      "update voice_usage_days set calls = max(0, calls - 1), updated_at = ? where day = ? and user_id = ?",
    ).bind(nowMs, day, row).run();
  } catch {
    // Losing one slot is the safe direction.
  }
}

async function recordUsageRow(
  env: DaexVoiceEnv,
  day: string,
  row: string,
  usage: DaexVoiceUsagePayload,
  costMicros: number,
  nowMs: number,
): Promise<void> {
  await env.DB.prepare(`
    insert into voice_usage_days (
      day, user_id, calls, duration_seconds,
      input_audio_tokens, input_video_tokens, input_text_tokens,
      cached_input_tokens, output_audio_tokens, output_text_tokens,
      estimated_cost_micros, updated_at
    )
    values (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict(day, user_id) do update set
      duration_seconds = duration_seconds + excluded.duration_seconds,
      input_audio_tokens = input_audio_tokens + excluded.input_audio_tokens,
      input_video_tokens = input_video_tokens + excluded.input_video_tokens,
      input_text_tokens = input_text_tokens + excluded.input_text_tokens,
      cached_input_tokens = cached_input_tokens + excluded.cached_input_tokens,
      output_audio_tokens = output_audio_tokens + excluded.output_audio_tokens,
      output_text_tokens = output_text_tokens + excluded.output_text_tokens,
      estimated_cost_micros = estimated_cost_micros + excluded.estimated_cost_micros,
      updated_at = excluded.updated_at
  `).bind(
    day,
    row,
    usage.durationSeconds,
    usage.inputAudioTokens,
    usage.inputVideoTokens,
    usage.inputTextTokens,
    usage.cachedInputTokens,
    usage.outputAudioTokens,
    usage.outputTextTokens,
    costMicros,
    nowMs,
  ).run();
}

function reportVoiceProblem(
  route: string,
  reason: VoiceReason | undefined,
  status: number,
  upstreamStatus: number | undefined,
): void {
  if (!reason) return;
  const level = REPORTED_REASONS[reason];
  if (!level) return;
  Sentry.captureMessage(`daex_voice: ${reason}`, {
    level,
    fingerprint: ["daex_voice", route, reason],
    tags: {
      "voice.route": route,
      "voice.reason": reason,
      "voice.status": String(status),
      ...(upstreamStatus != null ? { "voice.upstream_status": String(upstreamStatus) } : {}),
    },
  });
}

function sanitizeVoiceName(raw: unknown): string {
  if (typeof raw !== "string") return "Fola";
  const trimmed = raw.trim();
  return PREBUILT_VOICES.has(trimmed) ? trimmed : "Fola";
}

function sanitizeSessionPayload(body: Record<string, unknown>, model: string): Record<string, unknown> | null {
  const systemInstruction = typeof body.systemInstruction === "string"
    ? body.systemInstruction.trim().slice(0, MAX_SYSTEM_INSTRUCTION_CHARS)
    : "";
  const voice = sanitizeVoiceName(body.voice);
  const language = typeof body.language === "string" ? body.language.trim().slice(0, 32) : "";

  const tools: unknown[] = [];
  if (Array.isArray(body.tools)) {
    for (const rawTool of body.tools.slice(0, MAX_TOOLS)) {
      if (!rawTool || typeof rawTool !== "object" || Array.isArray(rawTool)) continue;
      const entry = rawTool as Record<string, unknown>;
      if (entry.type === "google_search") {
        tools.push({ type: "google_search" });
      } else if (entry.type === "function" && typeof entry.name === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(entry.name)) {
        tools.push({
          type: "function",
          name: entry.name,
          ...(typeof entry.description === "string" ? { description: entry.description.slice(0, 1_000) } : {}),
          ...(entry.parameters && typeof entry.parameters === "object" && !Array.isArray(entry.parameters)
            ? { parameters: entry.parameters }
            : {}),
        });
      }
    }
  }

  const historySteps: Array<{ type: "user_input" | "model_output"; content: Array<{ type: "text"; text: string }> }> = [];
  if (Array.isArray(body.history)) {
    for (const item of body.history.slice(-MAX_HISTORY_ITEMS)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const record = item as Record<string, unknown>;
      const stepType = record.role === "assistant" || record.role === "model"
        ? "model_output"
        : record.role === "user"
          ? "user_input"
          : null;
      const text = typeof record.text === "string" ? record.text.trim().slice(0, MAX_HISTORY_ITEM_CHARS) : "";
      if (!stepType || !text) continue;
      historySteps.push({ type: stepType, content: [{ type: "text", text }] });
    }
  }

  const speechConfig: Record<string, unknown> = { voice };
  if (language) speechConfig.language = language;

  const payload: Record<string, unknown> = {
    model,
    store: false,
    ...(systemInstruction ? { system_instruction: systemInstruction } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    generation_config: {
      thinking_level: "minimal",
      speech_config: [speechConfig],
      audio_config: {
        start_of_speech_sensitivity: "high",
        end_of_speech_sensitivity: "high",
        silence_duration_ms: 400,
        prefix_padding_ms: 150,
      },
    },
  };
  if (historySteps.length > 0) {
    payload.input = historySteps;
    payload.input_mode = "silent";
  }
  return payload;
}

function mapUpstreamStatus(status: number): { status: number; code: string; reason: VoiceReason } {
  if (status === 401 || status === 403) {
    return { status: 503, code: DAEX_VOICE_ERRORS.notConfigured, reason: "upstream_key_refused" };
  }
  if (status === 429) {
    return { status: 429, code: DAEX_VOICE_ERRORS.safetyCap, reason: "upstream_rate_limited" };
  }
  if (status === 400 || status === 413 || status === 422) {
    return { status: 400, code: DAEX_VOICE_ERRORS.badRequest, reason: "upstream_rejected" };
  }
  return { status: 502, code: DAEX_VOICE_ERRORS.upstreamFailed, reason: "upstream_failed" };
}

/** Encodes raw 16-bit mono PCM bytes into a playable WAV container. */
function pcm16ToWavBase64(pcmBase64: string, sampleRate = 24_000): string {
  const binary = atob(pcmBase64);
  const pcmLen = binary.length;
  const wav = new Uint8Array(44 + pcmLen);
  const view = new DataView(wav.buffer);
  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) wav[offset + i] = str.charCodeAt(i);
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + pcmLen, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM subchunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, "data");
  view.setUint32(40, pcmLen, true);
  for (let i = 0; i < pcmLen; i += 1) wav[44 + i] = binary.charCodeAt(i);
  let out = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < wav.length; i += chunkSize) {
    out += String.fromCharCode(...wav.subarray(i, i + chunkSize));
  }
  return btoa(out);
}

/** Synthesizes a 1-sentence sample clip via Gemini TTS; returns base64 WAV/audio. */
async function synthesizeSample(
  env: DaexVoiceEnv,
  apiKey: string,
  voiceName: string,
): Promise<{ ok: true; audioBase64: string; mimeType: string; upstreamStatus: number } | { ok: false; upstreamStatus?: number; reason: VoiceReason }> {
  const callTts = async (voice: string): Promise<Response | null> => {
    try {
      return await fetch(`${apiBaseOf(env)}/v1beta/models/${DEFAULT_TTS_MODEL}:generateContent`, {
        method: "POST",
        headers: { "x-goog-api-key": apiKey, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: "Say naturally: Hey, ready whenever you are." }] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: voice },
              },
            },
          },
        }),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    } catch {
      return null;
    }
  };

  // `Fola` is a Live Interactions voice not yet listed on `gemini-2.5-flash-preview-tts`;
  // skip the guaranteed 400 round-trip and use its closest preview voice directly.
  const upstream = await callTts(voiceName === "Fola" ? TTS_FALLBACK_VOICE : voiceName);
  if (!upstream) return { ok: false, reason: "upstream_unreachable" };
  if (!upstream.ok) {
    return { ok: false, upstreamStatus: upstream.status, reason: mapUpstreamStatus(upstream.status).reason };
  }
  const payload = await upstream.json().catch(() => null) as {
    candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { mimeType?: unknown; data?: unknown } }> } }>;
  } | null;
  const inline = payload?.candidates?.[0]?.content?.parts?.[0]?.inlineData;
  const rawData = typeof inline?.data === "string" ? inline.data : "";
  const rawMime = typeof inline?.mimeType === "string" ? inline.mimeType : "";
  if (!rawData) return { ok: false, upstreamStatus: upstream.status, reason: "upstream_failed" };
  if (/pcm|audio\/l16/i.test(rawMime)) {
    const rateMatch = /rate=(\d+)/i.exec(rawMime);
    const rate = rateMatch ? Number(rateMatch[1]) || 24_000 : 24_000;
    return { ok: true, audioBase64: pcm16ToWavBase64(rawData, rate), mimeType: "audio/wav", upstreamStatus: upstream.status };
  }
  return { ok: true, audioBase64: rawData, mimeType: rawMime || "audio/wav", upstreamStatus: upstream.status };
}

export async function handleDaexVoiceRequest(
  request: Request,
  env: DaexVoiceEnv,
  nowMs: number = Date.now(),
  waitUntil?: CloudWaitUntil,
): Promise<Response> {
  const startedAt = performance.now();
  const pathname = new URL(request.url).pathname.replace(/\/+$/, "");
  const routeName = pathname.slice(DAEX_VOICE_PREFIX.length + 1) || "unknown";
  let caller: string | null = null;
  let plan: CloudPlanId | undefined;
  let upstreamStatus: number | undefined;
  let usageForLog: { durationSeconds?: number; estimatedCostMicros?: number } = {};

  const finish = (response: Response, reason?: VoiceReason): Response => {
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
    logDaexVoiceRequest({
      route: routeName,
      status: response.status,
      reason,
      plan,
      upstreamStatus,
      durationSeconds: usageForLog.durationSeconds,
      estimatedCostMicros: usageForLog.estimatedCostMicros,
      durationMs,
    });
    reportVoiceProblem(routeName, reason, response.status, upstreamStatus);
    if (caller && (routeName === "session" || routeName === "usage")) {
      captureDaexVoice(env, waitUntil, caller, {
        route: routeName,
        status: response.status,
        reason,
        plan,
        durationSeconds: usageForLog.durationSeconds,
        estimatedCostMicros: usageForLog.estimatedCostMicros,
        latencyMs: durationMs,
      }, nowMs);
    }
    return response;
  };

  const authentication = await authenticate(request, env);
  if (!authentication.ok) {
    const status = authentication.reason === "authentication unavailable" ? 503 : 401;
    return finish(json({ error: authentication.reason }, status), authentication.reason);
  }
  caller = authentication.userId;
  const signedOut = await refuseSignedOutMachine(request, caller, env);
  if (signedOut) return finish(signedOut, "machine_signed_out");

  const apiKey = env.GEMINI_API_KEY?.trim() ?? "";
  const day = utcDayKey(nowMs);
  const caps = capsOf(env);

  if (pathname === STATUS_PATH) {
    if (request.method !== "GET") {
      return finish(json({ error: DAEX_VOICE_ERRORS.methodNotAllowed }, 405, { allow: "GET" }), "method_not_allowed");
    }
    plan = await planOf(env, caller);
    const configured = Boolean(apiKey);
    const eligible = plan !== "free";
    let capped = false;
    if (eligible && configured) {
      try {
        const [userDay, fleetDay] = await Promise.all([
          readDayUsage(env, day, caller),
          readDayUsage(env, day, VOICE_FLEET_ROW),
        ]);
        capped =
          caps.userCallCap <= 0
          || caps.fleetCallCap <= 0
          || caps.userSpendCapMicros <= 0
          || caps.fleetSpendCapMicros <= 0
          || userDay.calls >= caps.userCallCap
          || fleetDay.calls >= caps.fleetCallCap
          || userDay.estimated_cost_micros >= caps.userSpendCapMicros
          || fleetDay.estimated_cost_micros >= caps.fleetSpendCapMicros;
      } catch {
        capped = false;
      }
    }
    return finish(json({
      eligible,
      planId: plan,
      configured,
      capped,
      model: env.DAEX_VOICE_MODEL?.trim() || DEFAULT_VOICE_MODEL,
    }, 200));
  }

  if (request.method !== "POST") {
    return finish(json({ error: DAEX_VOICE_ERRORS.methodNotAllowed }, 405, { allow: "POST" }), "method_not_allowed");
  }

  if (pathname === USAGE_PATH) {
    const body = await readBoundedJson(request, MAX_USAGE_BODY_BYTES);
    if (!body) return finish(json({ error: DAEX_VOICE_ERRORS.badRequest }, 400), "bad_request");
    plan = await planOf(env, caller);
    const usage: DaexVoiceUsagePayload = {
      durationSeconds: clampInt(body.durationSeconds, MAX_DURATION_SECONDS),
      inputAudioTokens: clampInt(body.inputAudioTokens, MAX_TOKEN_COUNT),
      inputVideoTokens: clampInt(body.inputVideoTokens, MAX_TOKEN_COUNT),
      inputTextTokens: clampInt(body.inputTextTokens, MAX_TOKEN_COUNT),
      cachedInputTokens: clampInt(body.cachedInputTokens, MAX_TOKEN_COUNT),
      outputAudioTokens: clampInt(body.outputAudioTokens, MAX_TOKEN_COUNT),
      outputTextTokens: clampInt(body.outputTextTokens, MAX_TOKEN_COUNT),
    };
    const estimatedCostMicros = estimateGeminiLiveCostMicros(usage);
    usageForLog = { durationSeconds: usage.durationSeconds, estimatedCostMicros };
    try {
      await Promise.all([
        recordUsageRow(env, day, caller, usage, estimatedCostMicros, nowMs),
        recordUsageRow(env, day, VOICE_FLEET_ROW, usage, estimatedCostMicros, nowMs),
      ]);
    } catch {
      return finish(json({ error: DAEX_VOICE_ERRORS.upstreamFailed }, 503), "budget_unavailable");
    }
    return finish(json({ ok: true, estimatedCostMicros }, 200));
  }

  if (!apiKey) {
    return finish(json({ error: DAEX_VOICE_ERRORS.notConfigured }, 503), "not_configured");
  }

  if (pathname === REVOKE_PATH) {
    const body = await readBoundedJson(request, MAX_REVOKE_BODY_BYTES);
    const interactionId = typeof body?.interactionId === "string" ? body.interactionId.trim() : "";
    const authToken = typeof body?.authToken === "string" ? body.authToken.trim() : "";
    const suffix = authToken.startsWith("auth_tokens/") ? authToken.slice("auth_tokens/".length) : authToken;
    if (!SAFE_INTERACTION_ID.test(interactionId) || !SAFE_AUTH_TOKEN_SUFFIX.test(suffix)) {
      return finish(json({ error: DAEX_VOICE_ERRORS.badRequest }, 400), "bad_request");
    }
    try {
      const response = await fetch(
        `${apiBaseOf(env)}/v1beta/interactions/${encodeURIComponent(interactionId)}/auth_tokens/${encodeURIComponent(suffix)}`,
        {
          method: "DELETE",
          headers: { "x-goog-api-key": apiKey },
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        },
      );
      upstreamStatus = response.status;
    } catch {
      // Best effort: token naturally expires in 30 minutes.
    }
    return finish(json({ ok: true }, 200));
  }

  plan = await planOf(env, caller);
  if (plan === "free") {
    return finish(json({ error: DAEX_VOICE_ERRORS.requiresPaidPlan, planId: plan }, 403), "requires_paid_plan");
  }

  if (pathname === SAMPLE_PATH) {
    const body = await readBoundedJson(request, MAX_SAMPLE_BODY_BYTES);
    if (!body) return finish(json({ error: DAEX_VOICE_ERRORS.badRequest }, 400), "bad_request");
    const voice = sanitizeVoiceName(body.voice);
    // Reuse a modest daily sample limit keyed separately so previewing voices never eats call slots.
    const sampleRow = `sample:${caller}`;
    try {
      const ok = await claimCallSlot(env, day, sampleRow, DEFAULT_SAMPLE_DAILY_CAP, 1_000_000, nowMs);
      if (!ok) {
        return finish(json({ error: DAEX_VOICE_ERRORS.safetyCap }, 429, {
          "retry-after": String(secondsUntilNextUtcDay(nowMs)),
        }), "user_call_cap");
      }
    } catch {
      return finish(json({ error: DAEX_VOICE_ERRORS.upstreamFailed }, 503), "budget_unavailable");
    }
    const result = await synthesizeSample(env, apiKey, voice);
    upstreamStatus = result.upstreamStatus;
    if (!result.ok) {
      await refundCallSlot(env, day, sampleRow, nowMs);
      const mapped = result.upstreamStatus ? mapUpstreamStatus(result.upstreamStatus) : { status: 502, code: DAEX_VOICE_ERRORS.upstreamFailed, reason: result.reason };
      return finish(json({ error: mapped.code }, mapped.status), result.reason);
    }
    return finish(json({ audioBase64: result.audioBase64, mimeType: result.mimeType, voice }, 200));
  }

  if (pathname !== SESSION_PATH) {
    return finish(json({ error: DAEX_VOICE_ERRORS.notFound }, 404), "not_found");
  }

  const body = await readBoundedJson(request, MAX_SESSION_BODY_BYTES);
  if (!body) return finish(json({ error: DAEX_VOICE_ERRORS.badRequest }, 400), "bad_request");
  const model = env.DAEX_VOICE_MODEL?.trim() || DEFAULT_VOICE_MODEL;
  const createPayload = sanitizeSessionPayload(body, model);
  if (!createPayload) return finish(json({ error: DAEX_VOICE_ERRORS.badRequest }, 400), "bad_request");

  // Atomically check silent daily user & fleet safety caps before minting.
  const claimedRows: string[] = [];
  const rollbackSlots = async () => {
    for (const row of claimedRows) await refundCallSlot(env, day, row, nowMs);
  };
  try {
    const [userUsage, fleetUsage] = await Promise.all([
      readDayUsage(env, day, caller),
      readDayUsage(env, day, VOICE_FLEET_ROW),
    ]);
    if (caps.userSpendCapMicros <= 0 || userUsage.estimated_cost_micros >= caps.userSpendCapMicros) {
      return finish(json({ error: DAEX_VOICE_ERRORS.safetyCap }, 429, { "retry-after": String(secondsUntilNextUtcDay(nowMs)) }), "user_spend_cap");
    }
    if (caps.fleetSpendCapMicros <= 0 || fleetUsage.estimated_cost_micros >= caps.fleetSpendCapMicros) {
      return finish(json({ error: DAEX_VOICE_ERRORS.safetyCap }, 429, { "retry-after": String(secondsUntilNextUtcDay(nowMs)) }), "fleet_spend_cap");
    }
    const userOk = await claimCallSlot(env, day, caller, caps.userCallCap, caps.userSpendCapMicros, nowMs);
    if (!userOk) {
      return finish(json({ error: DAEX_VOICE_ERRORS.safetyCap }, 429, { "retry-after": String(secondsUntilNextUtcDay(nowMs)) }), "user_call_cap");
    }
    claimedRows.push(caller);
    const fleetOk = await claimCallSlot(env, day, VOICE_FLEET_ROW, caps.fleetCallCap, caps.fleetSpendCapMicros, nowMs);
    if (!fleetOk) {
      await rollbackSlots();
      return finish(json({ error: DAEX_VOICE_ERRORS.safetyCap }, 429, { "retry-after": String(secondsUntilNextUtcDay(nowMs)) }), "fleet_call_cap");
    }
    claimedRows.push(VOICE_FLEET_ROW);
  } catch {
    await rollbackSlots();
    return finish(json({ error: DAEX_VOICE_ERRORS.upstreamFailed }, 503), "budget_unavailable");
  }

  // Step 1: Create Live Interaction on Google's v1beta endpoint.
  const base = apiBaseOf(env);
  let interactionResponse: Response;
  try {
    interactionResponse = await fetch(`${base}/v1beta/interactions`, {
      method: "POST",
      headers: { "x-goog-api-key": apiKey, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(createPayload),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch {
    await rollbackSlots();
    return finish(json({ error: DAEX_VOICE_ERRORS.upstreamFailed }, 502), "upstream_unreachable");
  }
  upstreamStatus = interactionResponse.status;
  if (!interactionResponse.ok) {
    await rollbackSlots();
    const mapped = mapUpstreamStatus(interactionResponse.status);
    return finish(json({ error: mapped.code }, mapped.status), mapped.reason);
  }
  const interactionBody = await interactionResponse.json().catch(() => null) as { id?: unknown } | null;
  const interactionId = typeof interactionBody?.id === "string" ? interactionBody.id.trim() : "";
  if (!interactionId) {
    await rollbackSlots();
    return finish(json({ error: DAEX_VOICE_ERRORS.upstreamFailed }, 502), "upstream_failed");
  }

  // Step 2: Mint short-lived interaction-scoped ephemeral token (`auth_tokens/...`).
  const expireTime = new Date(nowMs + AUTH_TOKEN_TTL_SECONDS * 1000).toISOString();
  let tokenResponse: Response;
  try {
    tokenResponse = await fetch(`${base}/v1beta/interactions/${encodeURIComponent(interactionId)}/auth_tokens`, {
      method: "POST",
      headers: { "x-goog-api-key": apiKey, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ expire_time: expireTime }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch {
    await rollbackSlots();
    return finish(json({ error: DAEX_VOICE_ERRORS.upstreamFailed }, 502), "upstream_unreachable");
  }
  upstreamStatus = tokenResponse.status;
  if (!tokenResponse.ok) {
    await rollbackSlots();
    const mapped = mapUpstreamStatus(tokenResponse.status);
    return finish(json({ error: mapped.code }, mapped.status), mapped.reason);
  }
  const tokenBody = await tokenResponse.json().catch(() => null) as { auth_token?: unknown; expires_at?: unknown } | null;
  const authToken = typeof tokenBody?.auth_token === "string" ? tokenBody.auth_token.trim() : "";
  if (!authToken) {
    await rollbackSlots();
    return finish(json({ error: DAEX_VOICE_ERRORS.upstreamFailed }, 502), "upstream_failed");
  }
  const expiresAt = typeof tokenBody?.expires_at === "string" ? tokenBody.expires_at : expireTime;
  return finish(json({
    interactionId,
    authToken,
    expiresAt,
    planId: plan,
    model,
  }, 200));
}

/**
 * One line for the owner's daily cost report (`costReport.ts`): month-to-date
 * DAEX Voice calls, active minutes, and estimated Gemini spend. Null when no
 * voice calls ran this month.
 */
export async function voiceReportLine(
  env: { DB: D1Database },
  monthStart: string,
  day: string,
): Promise<string | null> {
  const row = await env.DB.prepare(`
    select coalesce(sum(calls), 0) as calls,
      coalesce(sum(duration_seconds), 0) as duration_seconds,
      coalesce(sum(estimated_cost_micros), 0) as cost_micros
    from voice_usage_days
    where user_id = ? and day >= ? and day <= ?
  `).bind(VOICE_FLEET_ROW, monthStart, day).first<{
    calls: number;
    duration_seconds: number;
    cost_micros: number;
  }>();
  const calls = Number(row?.calls ?? 0) || 0;
  const durationSeconds = Number(row?.duration_seconds ?? 0) || 0;
  const costMicros = Number(row?.cost_micros ?? 0) || 0;
  if (calls === 0 && durationSeconds === 0 && costMicros === 0) return null;
  const minutes = Math.round(durationSeconds / 60);
  const usd = `$${(costMicros / 1_000_000).toFixed(2)}`;
  return `DAEX Voice this month through ${day}: ${calls} ${calls === 1 ? "call" : "calls"}, ${minutes} ${minutes === 1 ? "minute" : "minutes"}, ${usd} estimated Gemini spend.`;
}

/** Cron: prune rows older than 45 days (keeps full current + previous month for cost reports). */
export async function cleanupVoiceUsageDays(env: { DB: D1Database }, nowMs: number = Date.now()): Promise<void> {
  const cutoff = utcDayKey(nowMs - KEEP_DAYS * 24 * 60 * 60 * 1000);
  await env.DB.prepare("delete from voice_usage_days where day < ?").bind(cutoff).run();
}
