import { matchTrustedWebClientOrigin, type WebClientOriginEnv } from "./trustedOrigin";
import * as Sentry from "@sentry/cloudflare";
import { VOICE_CALL_LIMIT_MS } from "../../desktop/src/shared/codexVoice";
import {
  buildGeminiLiveInteractionBody,
  buildGeminiTtsSampleBody,
  DAEX_VOICE_AUTH_TOKEN_TTL_SECONDS,
  DAEX_VOICE_DEFAULT_MODEL,
  DAEX_VOICE_MAX_OFFER_SDP_CHARS,
  DAEX_VOICE_DEFAULT_TTS_MODEL,
  decodeGeminiTtsAudioResponse,
  SAFE_VOICE_AUTH_TOKEN_SUFFIX,
  SAFE_VOICE_INTERACTION_ID,
  sanitizeGeminiVoiceName,
  stripVoiceAuthTokenPrefix,
} from "../../desktop/src/shared/daexVoiceProtocol";
import { authenticate, type CallerTokenEnv, type CallerTokenFailureReason } from "./callerToken";
import { captureDaexVoice, type CloudWaitUntil } from "./cloud/analytics";
import type { CloudPlanId } from "./cloud/contract";
import { isCompAccount, limitsPlanIdOf, type AccountRow } from "./cloud/store";
import { logDaexVoiceRequest } from "./logging";
import { refuseSignedOutMachine } from "./machineGrants";
import { sha256Hex } from "../../worker-common/src/crypto";
import { dailyLimitVar, readBoundedBody, readBoundedJson, secondsUntilNextUtcDay, utcDayKey } from "./sinkUtils";

/**
 * DAEX Voice (`gemini-live-1`, Google Live Interactions API).
 *
 * Paid DAEX plans (plus, pro, max) get DAEX Voice included without shipping
 * `GEMINI_API_KEY` in the app or proxying audio through Cloudflare:
 * - `GET  /voice/status`: eligibility (`eligible`, `planId`, `configured`, `capped`).
 * - `POST /voice/session`: validates paid plan + hidden daily safety caps,
 *   creates a `store: false` Live Interaction on Google's `v1beta` endpoint,
 *   mints a short-lived interaction-scoped auth token (`auth_tokens/...`),
 *   records ownership in `voice_sessions`, and returns `{ interactionId,
 *   authToken, expiresAt, planId, model }`.
 * - `POST /voice/usage`: validates minted `voice_sessions` ownership (settled at
 *   most once per `interactionId`), bounds client-reported duration & estimated
 *   spend, and updates `voice_usage_days` (user + `__all__` fleet).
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
const WEBRTC_PATH = "/voice/webrtc";
const SAMPLE_PATH = "/voice/sample";

const DEFAULT_GEMINI_API_BASE = "https://generativelanguage.googleapis.com";
const UPSTREAM_TIMEOUT_MS = 15_000;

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
// The token is dead after this, so no call ran longer.
const MAX_DURATION_SECONDS = DAEX_VOICE_AUTH_TOKEN_TTL_SECONDS;
const MAX_TOKEN_COUNT = 50_000_000;
// About one search every three seconds of a full call.
const MAX_GROUNDED_SEARCHES = 200;
// Upper sanity bound on client-reported spend per second of active call ($0.90/min,
// ~6x Gemini Live 1's typical audio+video spend) so a forged usage body cannot
// exhaust the shared fleet cap.
const MAX_MICROS_PER_SECOND = 15_000;
const MIN_SESSION_COST_CEILING_MICROS = 50_000;
// Bounded per-call spend hold at admission ($0.25, about 10 minutes of audio both
// ways, the longest call), tracked separately from settled `estimated_cost_micros`
// in `voice_usage_days.reserved_cost_micros`.
// Daily USD limits (`DAEX_VOICE_DAILY_*_CAP_USD`) act as admission thresholds
// (settled spend is recorded truthfully once a live call ends, and blocks new
// calls once `estimated + reserved + hold > threshold`). Google's Live
// Interactions `auth_tokens` enforce `expire_time` as a hard deadline ("messages
// rejected after this time"), so a hold expires 5 minutes after its token. A
// client reports at hangup and retries for about a minute at most.
const DEFAULT_RESERVED_CALL_SPEND_MICROS = 250_000;
const VOICE_FLOOR_WINDOW_SECONDS = Math.max(1, Math.floor(VOICE_CALL_LIMIT_MS / 1_000));
const EXPIRED_HOLD_MS = (DAEX_VOICE_AUTH_TOKEN_TTL_SECONDS + 5 * 60) * 1000;
const SESSION_RETENTION_MS = 2 * 24 * 60 * 60 * 1000;
const REVOKE_DB_RETRY_DELAYS_MS = [50, 150] as const;

// Initial admission hold for a session row (legacy rows minted before migration
// 0156 have initial_hold_micros = 0 and fall back to reserved/provisional).
const SQL_INITIAL_HOLD = "case when initial_hold_micros > 0 then initial_hold_micros else max(reserved_cost_micros, provisional_cost_micros) end";
// Minimum spend floor (micro-dollars) for a token confirmed revoked at
// `revokedExpr`: pro-rated across the 10-minute call window, capped at the
// admission hold. Same-second cancel (<1s) floors to 0; >=10m floors to full hold.
const sqlRevokedFloor = (revokedExpr: string): string =>
  `((${SQL_INITIAL_HOLD} * min(${VOICE_FLOOR_WINDOW_SECONDS}, max(0, (${revokedExpr} - created_at) / 1000)) + ${Math.floor(VOICE_FLOOR_WINDOW_SECONDS / 2)}) / ${VOICE_FLOOR_WINDOW_SECONDS})`;
// Effective settled spend for `/voice/usage` (binds: reported, tokenExpiryCutoffMs, reported, reported):
// - Confirmed revoked: at least the pro-rated floor for how long the token lived.
// - Unrevoked after hold/token expiry: at least the full admission hold (never erases provisional spend).
// - Unrevoked while token is still active: reported spend now; residual hold stays locked until revoke or cron.
const SQL_USAGE_EFFECTIVE_COST = `case
  when revoked_at is not null then max(?, ${sqlRevokedFloor("revoked_at")})
  when provisional_cost_micros > 0 or created_at <= ? then max(?, ${SQL_INITIAL_HOLD})
  else ?
end`;
// Portion of `reserved_cost_micros` released by `/voice/usage` (binds: tokenExpiryCutoffMs, reported):
// Full release only once the token is confirmed dead or expired; otherwise keep the residual hold.
const SQL_USAGE_RESERVED_RELEASE = `case
  when revoked_at is not null or provisional_cost_micros > 0 or created_at <= ? then reserved_cost_micros
  else min(reserved_cost_micros, ?)
end`;

/** Fleet-wide aggregate row in `voice_usage_days`; Clerk user ids never collide with this. */
export const VOICE_FLEET_ROW = "__all__";
const KEEP_DAYS = 45;

/** Synthetic `voice_usage_days.user_id` row key for voice preview rate limits. */
export function voiceSampleRowKey(userId: string): string {
  return `sample:${userId}`;
}

// Published Gemini Live 1 paid pricing (micro-dollars per 1M tokens):
// Input: text $0.75, audio $3.00, video/image $1.00.
// Cached input (95% discount): text $0.0375, audio $0.15, video/image $0.05.
// Output (incl. thinking): text $4.50, audio $12.00.
const MICROS_PER_M_INPUT_TEXT = 750_000;
const MICROS_PER_M_INPUT_AUDIO = 3_000_000;
const MICROS_PER_M_INPUT_VIDEO = 1_000_000;
const MICROS_PER_M_CACHED_INPUT = 150_000;
const MICROS_PER_M_OUTPUT_TEXT = 4_500_000;
const MICROS_PER_M_OUTPUT_AUDIO = 12_000_000;
// Google Search: $14 per 1,000 queries. The free monthly allowance is shared by
// the whole Google project, so every search counts as paid.
const MICROS_PER_GROUNDED_SEARCH = 14_000;
// Conservative floor ($0.005/min audio in) if a call disconnects before usage_update arrives.
const FALLBACK_MICROS_PER_SECOND = 84;

export type DaexVoiceEnv = CallerTokenEnv & WebClientOriginEnv & {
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
  groundedSearches: number;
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
  upstream_rejected: "error",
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
    || pathname === WEBRTC_PATH
    || pathname === SAMPLE_PATH;
}

const json = (body: unknown, status: number, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });

function apiBaseOf(env: DaexVoiceEnv): string | null {
  const raw = env.GEMINI_API_BASE_URL?.trim();
  if (!raw) return DEFAULT_GEMINI_API_BASE;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    return null;
  }
  return parsed.toString().replace(/\/+$/, "");
}

function clampInt(value: unknown, max: number): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(max, Math.floor(num));
}

/**
 * Estimates Gemini Live 1 cost in micro-dollars from reported token counts,
 * Google searches and call duration. Falls back to a conservative duration-based
 * audio-in floor when no token counts were received before disconnect.
 */
export function estimateGeminiLiveCostMicros(usage: DaexVoiceUsagePayload): number {
  const searchCost = usage.groundedSearches * MICROS_PER_GROUNDED_SEARCH;
  const totalTokens =
    usage.inputAudioTokens
    + usage.inputVideoTokens
    + usage.inputTextTokens
    + usage.cachedInputTokens
    + usage.outputAudioTokens
    + usage.outputTextTokens;
  if (totalTokens === 0) {
    return Math.round(usage.durationSeconds * FALLBACK_MICROS_PER_SECOND) + searchCost;
  }
  // Google's input counts include the cached part, so take it out before the full
  // rates apply. Clients send no split; cheapest first keeps the estimate high.
  let cachedLeft = usage.cachedInputTokens;
  const uncached = (tokens: number): number => {
    const cached = Math.min(tokens, cachedLeft);
    cachedLeft -= cached;
    return tokens - cached;
  };
  const inputTextTokens = uncached(usage.inputTextTokens);
  const inputVideoTokens = uncached(usage.inputVideoTokens);
  const inputAudioTokens = uncached(usage.inputAudioTokens);
  const tokenCost =
    (inputTextTokens * MICROS_PER_M_INPUT_TEXT) / 1_000_000
    + (inputAudioTokens * MICROS_PER_M_INPUT_AUDIO) / 1_000_000
    + (inputVideoTokens * MICROS_PER_M_INPUT_VIDEO) / 1_000_000
    + (usage.cachedInputTokens * MICROS_PER_M_CACHED_INPUT) / 1_000_000
    + (usage.outputTextTokens * MICROS_PER_M_OUTPUT_TEXT) / 1_000_000
    + (usage.outputAudioTokens * MICROS_PER_M_OUTPUT_AUDIO) / 1_000_000;
  return Math.max(0, Math.round(tokenCost)) + searchCost;
}

async function planOf(env: DaexVoiceEnv, userId: string): Promise<{ plan: CloudPlanId; comp: boolean }> {
  const account = await env.DB.prepare(
    "select plan, paid_plan, stripe_status, comp_plan, test_plan, test_computers, test_hours_milli from cloud_accounts where user_id = ?",
  ).bind(userId).first<Pick<AccountRow, "plan" | "paid_plan" | "stripe_status" | "comp_plan" | "test_plan" | "test_computers" | "test_hours_milli">>();
  return account ? { plan: limitsPlanIdOf(account), comp: isCompAccount(account) } : { plan: "free", comp: false };
}

function capsOf(env: DaexVoiceEnv) {
  return {
    userCallCap: dailyLimitVar(env.DAEX_VOICE_DAILY_USER_CALL_CAP, DEFAULT_USER_DAILY_CALL_CAP),
    fleetCallCap: dailyLimitVar(env.DAEX_VOICE_DAILY_FLEET_CALL_CAP, DEFAULT_FLEET_DAILY_CALL_CAP),
    userSpendCapMicros: dailyLimitVar(env.DAEX_VOICE_DAILY_USER_CAP_USD, DEFAULT_USER_DAILY_USD_CAP) * 1_000_000,
    fleetSpendCapMicros: dailyLimitVar(env.DAEX_VOICE_DAILY_FLEET_CAP_USD, DEFAULT_FLEET_DAILY_USD_CAP) * 1_000_000,
  };
}

type DayUsageRow = { calls: number; estimated_cost_micros: number; reserved_cost_micros: number };

async function readDayUsage(env: DaexVoiceEnv, day: string, row: string): Promise<DayUsageRow> {
  const result = await env.DB.prepare(
    "select calls, estimated_cost_micros, reserved_cost_micros from voice_usage_days where day = ? and user_id = ?",
  ).bind(day, row).first<DayUsageRow>();
  return {
    calls: Number(result?.calls ?? 0) || 0,
    estimated_cost_micros: Number(result?.estimated_cost_micros ?? 0) || 0,
    reserved_cost_micros: Number(result?.reserved_cost_micros ?? 0) || 0,
  };
}

async function claimCallSlot(
  env: DaexVoiceEnv,
  day: string,
  row: string,
  callCap: number,
  spendCapMicros: number,
  reservedMicros: number,
  nowMs: number,
): Promise<boolean> {
  if (callCap <= 0 || spendCapMicros <= 0) return false;
  const reserve = Math.max(0, Math.floor(reservedMicros));
  if (reserve > spendCapMicros) return false;
  const result = await env.DB.prepare(
    reserve > 0
      ? `
        insert into voice_usage_days (day, user_id, calls, reserved_cost_micros, updated_at)
        values (?, ?, 1, ?, ?)
        on conflict(day, user_id) do update set
          calls = calls + 1,
          reserved_cost_micros = reserved_cost_micros + excluded.reserved_cost_micros,
          updated_at = excluded.updated_at
        where calls < ? and estimated_cost_micros + reserved_cost_micros + excluded.reserved_cost_micros <= ?
      `
      : `
        insert into voice_usage_days (day, user_id, calls, reserved_cost_micros, updated_at)
        values (?, ?, 1, 0, ?)
        on conflict(day, user_id) do update set
          calls = calls + 1,
          updated_at = excluded.updated_at
        where calls < ? and estimated_cost_micros + reserved_cost_micros < ?
      `,
  ).bind(...(reserve > 0 ? [day, row, reserve, nowMs, callCap, spendCapMicros] : [day, row, nowMs, callCap, spendCapMicros])).run();
  return (result.meta?.changes ?? 0) === 1;
}

async function refundCallSlot(
  env: DaexVoiceEnv,
  day: string,
  row: string,
  reservedMicros: number,
  nowMs: number,
): Promise<void> {
  const reserve = Math.max(0, Math.floor(reservedMicros));
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await env.DB.prepare(
        "update voice_usage_days set calls = max(0, calls - 1), reserved_cost_micros = max(0, reserved_cost_micros - ?), updated_at = ? where day = ? and user_id = ?",
      ).bind(reserve, nowMs, day, row).run();
      return;
    } catch (error) {
      lastError = error;
    }
  }
  Sentry.captureException(lastError, {
    level: "warning",
    fingerprint: ["daex_voice", "refund_slot_failed"],
    tags: { "voice.route": "session" },
  });
}

/**
 * Conditionally upserts settled usage and reconciles the session's admission
 * hold (`reserved_cost_micros`) and any expired `provisional_cost_micros`:
 * - When the token was already confirmed revoked (`/voice/revoke`), enforces
 *   the pro-rated lifetime floor and releases the entire residual hold at once.
 * - When the token was never revoked and has already expired (or cron already
 *   booked `provisional_cost_micros`), enforces the full admission hold so a
 *   late zero-usage report can never erase provisional spend.
 * - When the token is still unrevoked and active, releases ONLY `min(hold,
 *   reported)` and keeps any residual hold locked until `/voice/revoke` or the
 *   expiry cron reconciles it.
 */
function prepareConditionalUsageStmt(
  env: DaexVoiceEnv,
  day: string,
  row: string,
  interactionId: string,
  ownerUserId: string,
  usage: DaexVoiceUsagePayload,
  reportedCostMicros: number,
  tokenExpiryCutoffMs: number,
  nowMs: number,
): D1PreparedStatement {
  const reported = Math.max(0, Math.floor(reportedCostMicros));
  return env.DB.prepare(`
    insert into voice_usage_days (
      day, user_id, calls, duration_seconds,
      input_audio_tokens, input_video_tokens, input_text_tokens,
      cached_input_tokens, output_audio_tokens, output_text_tokens, grounded_searches,
      estimated_cost_micros, reserved_cost_micros, updated_at
    )
    select ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?,
      ${SQL_USAGE_EFFECTIVE_COST},
      0, ?
    from voice_sessions
    where interaction_id = ? and user_id = ? and settled_at is null
    on conflict(day, user_id) do update set
      duration_seconds = duration_seconds + excluded.duration_seconds,
      input_audio_tokens = input_audio_tokens + excluded.input_audio_tokens,
      input_video_tokens = input_video_tokens + excluded.input_video_tokens,
      input_text_tokens = input_text_tokens + excluded.input_text_tokens,
      cached_input_tokens = cached_input_tokens + excluded.cached_input_tokens,
      output_audio_tokens = output_audio_tokens + excluded.output_audio_tokens,
      output_text_tokens = output_text_tokens + excluded.output_text_tokens,
      grounded_searches = grounded_searches + excluded.grounded_searches,
      estimated_cost_micros = max(
        0,
        estimated_cost_micros - coalesce(
          (select provisional_cost_micros from voice_sessions where interaction_id = ? and user_id = ? and settled_at is null),
          0
        )
      ) + excluded.estimated_cost_micros,
      reserved_cost_micros = max(
        0,
        reserved_cost_micros - coalesce(
          (select ${SQL_USAGE_RESERVED_RELEASE} from voice_sessions where interaction_id = ? and user_id = ? and settled_at is null),
          0
        )
      ),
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
    usage.groundedSearches,
    reported,
    tokenExpiryCutoffMs,
    reported,
    reported,
    nowMs,
    interactionId,
    ownerUserId,
    interactionId,
    ownerUserId,
    tokenExpiryCutoffMs,
    reported,
    interactionId,
    ownerUserId,
  );
}

async function revokeUpstreamToken(
  env: DaexVoiceEnv,
  apiKey: string,
  interactionId: string,
  authToken: string,
): Promise<number | undefined> {
  const base = apiBaseOf(env);
  if (!base) return undefined;
  const suffix = stripVoiceAuthTokenPrefix(authToken);
  if (!SAFE_VOICE_INTERACTION_ID.test(interactionId) || !SAFE_VOICE_AUTH_TOKEN_SUFFIX.test(suffix)) {
    return undefined;
  }
  try {
    const response = await fetch(
      `${base}/v1beta/interactions/${encodeURIComponent(interactionId)}/auth_tokens/${encodeURIComponent(suffix)}`,
      {
        method: "DELETE",
        headers: { "x-goog-api-key": apiKey },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        redirect: "manual",
      },
    );
    return response.status;
  } catch {
    return undefined;
  }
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

/** Synthesizes a 1-sentence sample clip via Gemini TTS; returns base64 WAV/audio. */
async function synthesizeSample(
  env: DaexVoiceEnv,
  apiKey: string,
  voiceName: string,
): Promise<{ ok: true; audioBase64: string; mimeType: string; upstreamStatus: number } | { ok: false; upstreamStatus?: number; reason: VoiceReason }> {
  const base = apiBaseOf(env);
  if (!base) return { ok: false, reason: "not_configured" };
  let upstream: Response;
  try {
    upstream = await fetch(`${base}/v1beta/models/${DAEX_VOICE_DEFAULT_TTS_MODEL}:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": apiKey, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(buildGeminiTtsSampleBody(voiceName)),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      redirect: "manual",
    });
  } catch {
    return { ok: false, reason: "upstream_unreachable" };
  }
  if (!upstream.ok) {
    return { ok: false, upstreamStatus: upstream.status, reason: mapUpstreamStatus(upstream.status).reason };
  }
  const payload = await upstream.json().catch(() => null);
  const decoded = decodeGeminiTtsAudioResponse(payload);
  if (!decoded) return { ok: false, upstreamStatus: upstream.status, reason: "upstream_failed" };
  return { ok: true, audioBase64: decoded.audioBase64, mimeType: decoded.mimeType, upstreamStatus: upstream.status };
}

export function voiceResponse(request: Request, env: WebClientOriginEnv, response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  headers.append("vary", "Origin");
  const origin = matchTrustedWebClientOrigin(request.headers.get("origin"), env);
  if (origin) {
    headers.set("access-control-allow-origin", origin);
    headers.set("access-control-expose-headers", "Retry-After");
    if (request.method === "OPTIONS") {
      headers.set("access-control-allow-methods", "GET, POST, OPTIONS");
      headers.set("access-control-allow-headers", "Authorization, Content-Type");
    }
  }
  return new Response(response.body, { status: response.status, headers });
}

export async function handleDaexVoiceRequest(
  request: Request,
  env: DaexVoiceEnv,
  nowMs: number | (() => number) = Date.now,
  waitUntil?: CloudWaitUntil,
): Promise<Response> {
  const readNow = typeof nowMs === "function" ? nowMs : () => nowMs;
  const requestStartMs = readNow();
  const origin = request.headers.get("origin");
  if (origin !== null && !matchTrustedWebClientOrigin(origin, env)) {
    return voiceResponse(request, env, json({ error: "forbidden_origin" }, 403));
  }
  if (request.method === "OPTIONS") return voiceResponse(request, env, new Response(null, { status: 204 }));
  const startedAt = performance.now();
  const pathname = new URL(request.url).pathname.replace(/\/+$/, "");
  const routeName = pathname.slice(DAEX_VOICE_PREFIX.length + 1) || "unknown";
  let caller: string | null = null;
  let plan: CloudPlanId | undefined;
  let comp = false;
  let upstreamStatus: number | undefined;
  let usageForLog: { durationSeconds?: number; elapsedSeconds?: number; estimatedCostMicros?: number } = {};
  let analyticsSeedKey: string | undefined;
  let skipAnalytics = false;

  const finish = (response: Response, reason?: VoiceReason): Response => {
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
    logDaexVoiceRequest({
      route: routeName,
      status: response.status,
      reason,
      plan,
      upstreamStatus,
      durationSeconds: usageForLog.durationSeconds,
      elapsedSeconds: usageForLog.elapsedSeconds,
      estimatedCostMicros: usageForLog.estimatedCostMicros,
      durationMs,
    });
    reportVoiceProblem(routeName, reason, response.status, upstreamStatus);
    if (!skipAnalytics && caller
      && (routeName === "session" || routeName === "usage" || (routeName === "webrtc" && reason))) {
      captureDaexVoice(env, waitUntil, caller, {
        route: routeName,
        status: response.status,
        reason,
        plan,
        ...(comp ? { comp: true } : {}),
        durationSeconds: usageForLog.durationSeconds,
        estimatedCostMicros: usageForLog.estimatedCostMicros,
        latencyMs: durationMs,
        seedKey: analyticsSeedKey,
      }, readNow());
    }
    return voiceResponse(request, env, response);
  };

  const authentication = await authenticate(request, env);
  if (!authentication.ok) {
    const status = authentication.reason === "authentication unavailable" ? 503 : 401;
    return finish(json({ error: authentication.reason }, status), authentication.reason);
  }
  caller = authentication.userId;
  const signedOut = await refuseSignedOutMachine(request, caller, env, {
    tokenIssuedAtMs: authentication.tokenIssuedAtMs,
  });
  if (signedOut) return finish(signedOut, "machine_signed_out");

  const apiKey = env.GEMINI_API_KEY?.trim() ?? "";
  // Browser signaling has one fixed credential destination. Never mint for
  // another backend and then present that token to Google (or vice versa).
  const configuredBase = apiBaseOf(env);
  const browserRoute = request.headers.has("origin") || pathname === WEBRTC_PATH;
  const apiBase = browserRoute && configuredBase !== DEFAULT_GEMINI_API_BASE ? null : configuredBase;
  const day = utcDayKey(requestStartMs);
  const caps = capsOf(env);

  if (pathname === STATUS_PATH) {
    if (request.method !== "GET") {
      return finish(json({ error: DAEX_VOICE_ERRORS.methodNotAllowed }, 405, { allow: "GET" }), "method_not_allowed");
    }
    ({ plan, comp } = await planOf(env, caller));
    const configured = Boolean(apiKey && apiBase);
    const eligible = plan !== "free";
    let capped = false;
    if (eligible && configured) {
      try {
        const [userDay, fleetDay] = await Promise.all([
          readDayUsage(env, day, caller),
          readDayUsage(env, day, VOICE_FLEET_ROW),
        ]);
        const reservedMicros = Math.min(
          DEFAULT_RESERVED_CALL_SPEND_MICROS,
          Math.max(0, caps.userSpendCapMicros),
          Math.max(0, caps.fleetSpendCapMicros),
        );
        capped =
          caps.userCallCap <= 0
          || caps.fleetCallCap <= 0
          || caps.userSpendCapMicros <= 0
          || caps.fleetSpendCapMicros <= 0
          || userDay.calls >= caps.userCallCap
          || fleetDay.calls >= caps.fleetCallCap
          || userDay.estimated_cost_micros + userDay.reserved_cost_micros + reservedMicros > caps.userSpendCapMicros
          || fleetDay.estimated_cost_micros + fleetDay.reserved_cost_micros + reservedMicros > caps.fleetSpendCapMicros;
      } catch (error) {
        Sentry.captureException(error, {
          level: "warning",
          fingerprint: ["daex_voice", "status_budget_read_failed"],
          tags: { "voice.route": "status" },
        });
        capped = false;
      }
    }
    return finish(json({
      eligible,
      planId: plan,
      configured,
      capped,
      model: env.DAEX_VOICE_MODEL?.trim() || DAEX_VOICE_DEFAULT_MODEL,
    }, 200));
  }

  if (request.method !== "POST") {
    return finish(json({ error: DAEX_VOICE_ERRORS.methodNotAllowed }, 405, { allow: "POST" }), "method_not_allowed");
  }

  if (pathname === WEBRTC_PATH) {
    if (!apiBase) return finish(json({ error: DAEX_VOICE_ERRORS.notConfigured }, 503), "not_configured");
    const input = await readBoundedJson(request, 132_000);
    const { interactionId, authToken, offerSdp } = input ?? {};
    if (!input || Object.keys(input).length !== 3
      || typeof interactionId !== "string" || !SAFE_VOICE_INTERACTION_ID.test(interactionId)
      || typeof authToken !== "string" || !authToken.startsWith("auth_tokens/")
      || !SAFE_VOICE_AUTH_TOKEN_SUFFIX.test(authToken.slice("auth_tokens/".length))
      || typeof offerSdp !== "string" || !offerSdp.trim() || offerSdp.length > DAEX_VOICE_MAX_OFFER_SDP_CHARS) {
      return finish(json({ error: DAEX_VOICE_ERRORS.badRequest }, 400), "bad_request");
    }
    try {
      const signalNowMs = readNow();
      const owned = await env.DB.prepare(
        "select day from voice_sessions where interaction_id = ? and user_id = ? and settled_at is null and revoked_at is null and created_at > ?",
      ).bind(interactionId, caller, signalNowMs - DAEX_VOICE_AUTH_TOKEN_TTL_SECONDS * 1000).first<{ day: string }>();
      if (!owned) return finish(json({ error: DAEX_VOICE_ERRORS.notFound }, 404), "not_found");
      // Atomic across isolates. The mint day keeps midnight from resetting the reconnect limit.
      if (!await claimCallSlot(env, owned.day, `__webrtc__:${interactionId}`, 6, 1, 0, signalNowMs)) {
        return finish(json({ error: DAEX_VOICE_ERRORS.safetyCap }, 429), "user_call_cap");
      }
    } catch {
      return finish(json({ error: DAEX_VOICE_ERRORS.upstreamFailed }, 503), "budget_unavailable");
    }
    try {
      const upstream = await fetch(`${DEFAULT_GEMINI_API_BASE}/v1beta/interactions/${encodeURIComponent(interactionId)}:webrtc`, {
        method: "POST",
        headers: { "x-goog-api-key": authToken, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ offer_sdp: offerSdp }),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        redirect: "error",
      });
      upstreamStatus = upstream.status;
      if (upstreamStatus >= 300 && upstreamStatus < 400) throw new Error("Unexpected redirect");
      const result = await readBoundedBody(new Request(request.url, {
        method: "POST", body: upstream.body, headers: upstream.headers, duplex: "half",
      } as RequestInit), 128_000);
      if (!result.ok) throw new Error("Invalid signaling response");
      return finish(
        json({ status: upstream.status, body: result.text }, 200),
        upstream.status >= 400 ? mapUpstreamStatus(upstream.status).reason : undefined,
      );
    } catch {
      return finish(json({ error: DAEX_VOICE_ERRORS.upstreamFailed }, 502), "upstream_failed");
    }
  }

  if (pathname === REVOKE_PATH) {
    if (!apiKey || !apiBase) {
      return finish(json({ error: DAEX_VOICE_ERRORS.notConfigured }, 503), "not_configured");
    }
    const body = await readBoundedJson(request, MAX_REVOKE_BODY_BYTES);
    const interactionId = typeof body?.interactionId === "string" ? body.interactionId.trim() : "";
    const suffix = stripVoiceAuthTokenPrefix(body?.authToken);
    if (!SAFE_VOICE_INTERACTION_ID.test(interactionId) || !SAFE_VOICE_AUTH_TOKEN_SUFFIX.test(suffix)) {
      return finish(json({ error: DAEX_VOICE_ERRORS.badRequest }, 400), "bad_request");
    }
    // Verify the caller owns this minted session and presented its exact minted
    // token hash before forwarding DELETE to Google or marking `revoked_at`.
    let owned: { day: string; auth_token_hash: string | null; revoked_at: number | null } | null;
    try {
      owned = await env.DB.prepare(
        "select day, auth_token_hash, revoked_at from voice_sessions where interaction_id = ? and user_id = ?",
      ).bind(interactionId, caller).first<{ day: string; auth_token_hash: string | null; revoked_at: number | null }>();
      if (!owned) {
        return finish(json({ ok: true }, 200));
      }
    } catch {
      return finish(json({ ok: true }, 200), "budget_unavailable");
    }
    const tokenHash = await sha256Hex(suffix);
    if (owned.auth_token_hash && owned.auth_token_hash !== tokenHash) {
      return finish(json({ error: DAEX_VOICE_ERRORS.badRequest }, 400), "bad_request");
    }
    if (owned.revoked_at != null) {
      return finish(json({ ok: true }, 200));
    }
    upstreamStatus = await revokeUpstreamToken(env, apiKey, interactionId, String(body?.authToken ?? ""));
    // 2xx always confirms deletion. 404 also confirms the token is gone only when
    // `auth_token_hash` verified this is the exact minted token (not a spoofed suffix).
    const confirmedRevoked = upstreamStatus !== undefined && (
      (upstreamStatus >= 200 && upstreamStatus < 300)
      || (upstreamStatus === 404 && owned.auth_token_hash === tokenHash)
    );
    if (confirmedRevoked) {
      // Sample the clock AFTER Google confirms deletion so a caller cannot hold
      // an open request body to freeze an early `revoked_at` timestamp.
      const revokedAtMs = readNow();
      const revokedFloor = sqlRevokedFloor("?");
      // Legacy rows already settled before migration 0156 have `initial_hold_micros = 0`
      // and no recorded `settled_cost_micros`; release their residual hold without double-charging.
      const extraCharge = `case
        when initial_hold_micros > 0 then min(reserved_cost_micros, max(0, (${revokedFloor}) - settled_cost_micros))
        else 0
      end`;
      const persistRevocation = () => env.DB.batch([
        // If `/voice/usage` already settled while the token was still unrevoked,
        // finalize the residual hold now: release it and book any floor shortfall.
        env.DB.prepare(`
          update voice_usage_days
          set reserved_cost_micros = max(
            0,
            reserved_cost_micros - coalesce(
              (select reserved_cost_micros from voice_sessions
               where interaction_id = ? and user_id = ? and revoked_at is null and settled_at is not null and reserved_cost_micros > 0),
              0
            )
          ),
          estimated_cost_micros = estimated_cost_micros + coalesce(
            (select ${extraCharge} from voice_sessions
             where interaction_id = ? and user_id = ? and revoked_at is null and settled_at is not null and reserved_cost_micros > 0),
            0
          ),
          updated_at = ?
          where day = ? and user_id in (?, ?)
        `).bind(interactionId, caller, revokedAtMs, interactionId, caller, revokedAtMs, owned.day, caller, VOICE_FLEET_ROW),
        env.DB.prepare(`
          update voice_sessions
          set revoked_at = ?,
            settled_cost_micros = case
              when settled_at is not null and reserved_cost_micros > 0 then settled_cost_micros + ${extraCharge}
              else settled_cost_micros
            end,
            reserved_cost_micros = case when settled_at is not null then 0 else reserved_cost_micros end
          where interaction_id = ? and user_id = ? and revoked_at is null
        `).bind(revokedAtMs, revokedAtMs, interactionId, caller),
      ]);
      // Google already deleted the token; retry transient D1 errors in-request
      // so shipped clients that do not retry `/voice/revoke` still persist `revoked_at`.
      let persisted = false;
      for (let attempt = 0; ; attempt += 1) {
        try {
          await persistRevocation();
          persisted = true;
          break;
        } catch {
          const delayMs = REVOKE_DB_RETRY_DELAYS_MS[attempt];
          if (delayMs === undefined) break;
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }
      if (!persisted) {
        // Return 503 so clients that retry `/voice/revoke` know persistence failed.
        return finish(json({ error: DAEX_VOICE_ERRORS.upstreamFailed }, 503), "budget_unavailable");
      }
    }
    // Upstream non-2xx/non-404 still returns `ok` (reason makes the failure visible);
    // 404 means the token is already gone.
    const failure: VoiceReason | undefined = upstreamStatus === undefined
      ? "upstream_unreachable"
      : upstreamStatus >= 300 && upstreamStatus !== 404 ? mapUpstreamStatus(upstreamStatus).reason : undefined;
    return finish(json({ ok: true }, 200), failure);
  }

  // Before the plan gate: a call minted on a paid plan settles even if the plan
  // lapsed during it. The plan is read for the log and analytics only.
  if (pathname === USAGE_PATH) {
    ({ plan, comp } = await planOf(env, caller).catch(() => ({ plan: undefined, comp: false })));
    const body = await readBoundedJson(request, MAX_USAGE_BODY_BYTES);
    if (!body) return finish(json({ error: DAEX_VOICE_ERRORS.badRequest }, 400), "bad_request");
    const interactionId = typeof body.interactionId === "string" ? body.interactionId.trim() : "";
    if (!SAFE_VOICE_INTERACTION_ID.test(interactionId)) {
      return finish(json({ error: DAEX_VOICE_ERRORS.badRequest }, 400), "bad_request");
    }
    let sessionRow: { day: string; reserved_cost_micros: number; created_at: number; settled_at: number | null } | null;
    try {
      sessionRow = await env.DB.prepare(
        "select day, reserved_cost_micros, created_at, settled_at from voice_sessions where interaction_id = ? and user_id = ?",
      ).bind(interactionId, caller).first<{ day: string; reserved_cost_micros: number; created_at: number; settled_at: number | null }>();
    } catch {
      return finish(json({ error: DAEX_VOICE_ERRORS.upstreamFailed }, 503), "budget_unavailable");
    }
    if (!sessionRow) {
      return finish(json({ error: DAEX_VOICE_ERRORS.notFound }, 404), "not_found");
    }
    if (sessionRow.settled_at != null) {
      skipAnalytics = true;
      return finish(json({ ok: true, duplicate: true }, 200));
    }

    const settledAtMs = readNow();
    const elapsedSeconds = Math.max(0, Math.ceil((settledAtMs - Number(sessionRow.created_at || settledAtMs)) / 1000));
    const maxAllowedDuration = Math.min(MAX_DURATION_SECONDS, elapsedSeconds + 30);
    const usage: DaexVoiceUsagePayload = {
      durationSeconds: Math.min(maxAllowedDuration, clampInt(body.durationSeconds, MAX_DURATION_SECONDS)),
      inputAudioTokens: clampInt(body.inputAudioTokens, MAX_TOKEN_COUNT),
      inputVideoTokens: clampInt(body.inputVideoTokens, MAX_TOKEN_COUNT),
      inputTextTokens: clampInt(body.inputTextTokens, MAX_TOKEN_COUNT),
      cachedInputTokens: clampInt(body.cachedInputTokens, MAX_TOKEN_COUNT),
      outputAudioTokens: clampInt(body.outputAudioTokens, MAX_TOKEN_COUNT),
      outputTextTokens: clampInt(body.outputTextTokens, MAX_TOKEN_COUNT),
      // Older clients send no count.
      groundedSearches: clampInt(body.groundedSearches, MAX_GROUNDED_SEARCHES),
    };
    const rawEstimatedCostMicros = estimateGeminiLiveCostMicros(usage);
    const perSessionCeiling = Math.max(
      MIN_SESSION_COST_CEILING_MICROS,
      Math.max(1, usage.durationSeconds) * MAX_MICROS_PER_SECOND,
    );
    const boundedCeiling = caps.userSpendCapMicros > 0
      ? Math.min(perSessionCeiling, caps.userSpendCapMicros)
      : perSessionCeiling;
    const reportedCostMicros = Math.min(rawEstimatedCostMicros, boundedCeiling);
    const settlementDay = sessionRow.day || day;
    const tokenExpiryCutoffMs = settledAtMs - DAEX_VOICE_AUTH_TOKEN_TTL_SECONDS * 1000;
    analyticsSeedKey = `usage:${interactionId}`;

    // Commit both aggregate updates and the settled marker inside one atomic D1
    // transaction so retries never observe `duplicate: true` without settled totals.
    // Spend is floored by token lifetime (when confirmed revoked) or the full
    // admission hold (once expired unrevoked); while unrevoked and still within
    // the token window, any residual hold stays locked until revoke or cron.
    let estimatedCostMicros = reportedCostMicros;
    try {
      const results = await env.DB.batch([
        prepareConditionalUsageStmt(
          env,
          settlementDay,
          caller,
          interactionId,
          caller,
          usage,
          reportedCostMicros,
          tokenExpiryCutoffMs,
          settledAtMs,
        ),
        prepareConditionalUsageStmt(
          env,
          settlementDay,
          VOICE_FLEET_ROW,
          interactionId,
          caller,
          usage,
          reportedCostMicros,
          tokenExpiryCutoffMs,
          settledAtMs,
        ),
        env.DB.prepare(`
          update voice_sessions
          set settled_at = ?,
            initial_hold_micros = ${SQL_INITIAL_HOLD},
            settled_cost_micros = ${SQL_USAGE_EFFECTIVE_COST},
            provisional_cost_micros = 0,
            reserved_cost_micros = max(0, reserved_cost_micros - (${SQL_USAGE_RESERVED_RELEASE}))
          where interaction_id = ? and user_id = ? and settled_at is null
        `).bind(
          settledAtMs,
          reportedCostMicros,
          tokenExpiryCutoffMs,
          reportedCostMicros,
          reportedCostMicros,
          tokenExpiryCutoffMs,
          reportedCostMicros,
          interactionId,
          caller,
        ),
        env.DB.prepare(
          "select settled_cost_micros from voice_sessions where interaction_id = ? and user_id = ?",
        ).bind(interactionId, caller),
      ]);
      if ((results[2]?.meta?.changes ?? 0) !== 1) {
        skipAnalytics = true;
        return finish(json({ ok: true, duplicate: true }, 200));
      }
      const committed = (results[3]?.results?.[0] as { settled_cost_micros?: number } | undefined)?.settled_cost_micros;
      if (typeof committed === "number" && Number.isFinite(committed)) {
        estimatedCostMicros = committed;
      }
    } catch {
      return finish(json({ error: DAEX_VOICE_ERRORS.upstreamFailed }, 503), "budget_unavailable");
    }
    usageForLog = { durationSeconds: usage.durationSeconds, elapsedSeconds, estimatedCostMicros };
    skipAnalytics = body.skipAnalytics === true && usage.durationSeconds === 0 && reportedCostMicros === 0;
    return finish(json({ ok: true, estimatedCostMicros }, 200));
  }

  ({ plan, comp } = await planOf(env, caller));
  if (plan === "free") {
    return finish(json({ error: DAEX_VOICE_ERRORS.requiresPaidPlan, planId: plan }, 403), "requires_paid_plan");
  }

  if (!apiKey || !apiBase) {
    return finish(json({ error: DAEX_VOICE_ERRORS.notConfigured }, 503), "not_configured");
  }

  if (pathname === SAMPLE_PATH) {
    const body = await readBoundedJson(request, MAX_SAMPLE_BODY_BYTES);
    if (!body) return finish(json({ error: DAEX_VOICE_ERRORS.badRequest }, 400), "bad_request");
    const voice = sanitizeGeminiVoiceName(body.voice);
    // Reuse a modest daily sample limit keyed separately so previewing voices never eats call slots.
    const sampleRow = voiceSampleRowKey(caller);
    try {
      const ok = await claimCallSlot(env, day, sampleRow, DEFAULT_SAMPLE_DAILY_CAP, 1_000_000, 0, requestStartMs);
      if (!ok) {
        return finish(json({ error: DAEX_VOICE_ERRORS.safetyCap }, 429, {
          "retry-after": String(secondsUntilNextUtcDay(requestStartMs)),
        }), "user_call_cap");
      }
    } catch {
      return finish(json({ error: DAEX_VOICE_ERRORS.upstreamFailed }, 503), "budget_unavailable");
    }
    const result = await synthesizeSample(env, apiKey, voice);
    upstreamStatus = result.upstreamStatus;
    if (!result.ok) {
      await refundCallSlot(env, day, sampleRow, 0, requestStartMs);
      const mapped = result.upstreamStatus
        ? mapUpstreamStatus(result.upstreamStatus)
        : { status: 502, code: DAEX_VOICE_ERRORS.upstreamFailed, reason: result.reason };
      return finish(json({ error: mapped.code }, mapped.status), result.reason);
    }
    return finish(json({ audioBase64: result.audioBase64, mimeType: result.mimeType, voice }, 200));
  }

  if (pathname !== SESSION_PATH) {
    return finish(json({ error: DAEX_VOICE_ERRORS.notFound }, 404), "not_found");
  }

  const body = await readBoundedJson(request, MAX_SESSION_BODY_BYTES);
  if (!body) return finish(json({ error: DAEX_VOICE_ERRORS.badRequest }, 400), "bad_request");
  const model = env.DAEX_VOICE_MODEL?.trim() || DAEX_VOICE_DEFAULT_MODEL;
  const createPayload = buildGeminiLiveInteractionBody({
    systemInstruction: body.systemInstruction,
    tools: body.tools,
    voice: body.voice,
    language: body.language,
    model,
  });

  // Atomically check silent daily user & fleet safety caps and reserve bounded
  // per-call spend before minting so concurrent calls near the ceiling cannot overshoot.
  const reservedMicros = Math.min(
    DEFAULT_RESERVED_CALL_SPEND_MICROS,
    Math.max(0, caps.userSpendCapMicros),
    Math.max(0, caps.fleetSpendCapMicros),
  );
  const claimedRows: string[] = [];
  const rollbackSlots = async () => {
    for (const row of claimedRows) await refundCallSlot(env, day, row, reservedMicros, requestStartMs);
  };
  try {
    const [userUsage, fleetUsage] = await Promise.all([
      readDayUsage(env, day, caller),
      readDayUsage(env, day, VOICE_FLEET_ROW),
    ]);
    if (caps.userSpendCapMicros <= 0 || userUsage.estimated_cost_micros + userUsage.reserved_cost_micros + reservedMicros > caps.userSpendCapMicros) {
      return finish(json({ error: DAEX_VOICE_ERRORS.safetyCap }, 429, { "retry-after": String(secondsUntilNextUtcDay(requestStartMs)) }), "user_spend_cap");
    }
    if (caps.fleetSpendCapMicros <= 0 || fleetUsage.estimated_cost_micros + fleetUsage.reserved_cost_micros + reservedMicros > caps.fleetSpendCapMicros) {
      return finish(json({ error: DAEX_VOICE_ERRORS.safetyCap }, 429, { "retry-after": String(secondsUntilNextUtcDay(requestStartMs)) }), "fleet_spend_cap");
    }
    const userOk = await claimCallSlot(env, day, caller, caps.userCallCap, caps.userSpendCapMicros, reservedMicros, requestStartMs);
    if (!userOk) {
      const latest = await readDayUsage(env, day, caller).catch(() => userUsage);
      const capReason: VoiceReason = latest.estimated_cost_micros + latest.reserved_cost_micros + reservedMicros > caps.userSpendCapMicros ? "user_spend_cap" : "user_call_cap";
      return finish(json({ error: DAEX_VOICE_ERRORS.safetyCap }, 429, { "retry-after": String(secondsUntilNextUtcDay(requestStartMs)) }), capReason);
    }
    claimedRows.push(caller);
    const fleetOk = await claimCallSlot(env, day, VOICE_FLEET_ROW, caps.fleetCallCap, caps.fleetSpendCapMicros, reservedMicros, requestStartMs);
    if (!fleetOk) {
      await rollbackSlots();
      const latest = await readDayUsage(env, day, VOICE_FLEET_ROW).catch(() => fleetUsage);
      const capReason: VoiceReason = latest.estimated_cost_micros + latest.reserved_cost_micros + reservedMicros > caps.fleetSpendCapMicros ? "fleet_spend_cap" : "fleet_call_cap";
      return finish(json({ error: DAEX_VOICE_ERRORS.safetyCap }, 429, { "retry-after": String(secondsUntilNextUtcDay(requestStartMs)) }), capReason);
    }
    claimedRows.push(VOICE_FLEET_ROW);
  } catch {
    await rollbackSlots();
    return finish(json({ error: DAEX_VOICE_ERRORS.upstreamFailed }, 503), "budget_unavailable");
  }

  // Step 1: Create Live Interaction on Google's v1beta endpoint.
  const base = apiBase;
  let interactionResponse: Response;
  try {
    interactionResponse = await fetch(`${base}/v1beta/interactions`, {
      method: "POST",
      headers: { "x-goog-api-key": apiKey, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(createPayload),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      redirect: "manual",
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
  if (!interactionId || !SAFE_VOICE_INTERACTION_ID.test(interactionId)) {
    await rollbackSlots();
    return finish(json({ error: DAEX_VOICE_ERRORS.upstreamFailed }, 502), "upstream_failed");
  }

  // Step 2: Mint short-lived interaction-scoped ephemeral token (`auth_tokens/...`).
  const expireTime = new Date(requestStartMs + DAEX_VOICE_AUTH_TOKEN_TTL_SECONDS * 1000).toISOString();
  let tokenResponse: Response;
  try {
    tokenResponse = await fetch(`${base}/v1beta/interactions/${encodeURIComponent(interactionId)}/auth_tokens`, {
      method: "POST",
      headers: { "x-goog-api-key": apiKey, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ expire_time: expireTime }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      redirect: "manual",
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

  // Require ownership write before releasing the token so `/voice/usage` and
  // `/voice/revoke` can always account for and revoke the minted interaction.
  const authTokenHash = await sha256Hex(stripVoiceAuthTokenPrefix(authToken));
  try {
    await env.DB.prepare(`
      insert or replace into voice_sessions (
        interaction_id, user_id, day, reserved_cost_micros, initial_hold_micros,
        provisional_cost_micros, settled_cost_micros, created_at, settled_at, revoked_at, auth_token_hash
      ) values (?, ?, ?, ?, ?, 0, 0, ?, null, null, ?)
    `).bind(interactionId, caller, day, reservedMicros, reservedMicros, requestStartMs, authTokenHash).run();
  } catch (error) {
    Sentry.captureException(error, {
      level: "error",
      fingerprint: ["daex_voice", "record_session_failed"],
      tags: { "voice.route": "session" },
    });
    await revokeUpstreamToken(env, apiKey, interactionId, authToken);
    await rollbackSlots();
    return finish(json({ error: DAEX_VOICE_ERRORS.upstreamFailed }, 503), "budget_unavailable");
  }

  analyticsSeedKey = `session:${interactionId}`;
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
 * DAEX Voice calls, active minutes, Google searches, and estimated Gemini
 * spend. Null when no voice calls ran this month.
 */
export async function voiceReportLine(
  env: { DB: D1Database },
  monthStart: string,
  day: string,
): Promise<string | null> {
  const row = await env.DB.prepare(`
    select coalesce(sum(calls), 0) as calls,
      coalesce(sum(duration_seconds), 0) as duration_seconds,
      coalesce(sum(grounded_searches), 0) as grounded_searches,
      coalesce(sum(estimated_cost_micros), 0) as cost_micros
    from voice_usage_days
    where user_id = ? and day >= ? and day <= ?
  `).bind(VOICE_FLEET_ROW, monthStart, day).first<{
    calls: number;
    duration_seconds: number;
    grounded_searches: number;
    cost_micros: number;
  }>();
  const calls = Number(row?.calls ?? 0) || 0;
  const durationSeconds = Number(row?.duration_seconds ?? 0) || 0;
  const costMicros = Number(row?.cost_micros ?? 0) || 0;
  if (calls === 0 && durationSeconds === 0 && costMicros === 0) return null;
  const minutes = Math.round(durationSeconds / 60);
  const usd = `$${(costMicros / 1_000_000).toFixed(2)}`;
  const searches = Number(row?.grounded_searches ?? 0) || 0;
  const searchPart = searches > 0 ? ` including ${searches} Google ${searches === 1 ? "search" : "searches"}` : "";
  return `DAEX Voice this month through ${day}: ${calls} ${calls === 1 ? "call" : "calls"}, ${minutes} ${minutes === 1 ? "minute" : "minutes"}, ${usd} estimated Gemini spend${searchPart}.`;
}

/**
 * Cron: close expired admission holds (sessions past `EXPIRED_HOLD_MS`; an
 * unreported call's hold counts as spend) and prune usage rows older than 45
 * days and session records older than 2 days.
 */
export async function cleanupVoiceUsageDays(env: { DB: D1Database }, nowMs: number = Date.now()): Promise<void> {
  const holdCutoffMs = nowMs - EXPIRED_HOLD_MS;
  const expired = await env.DB.prepare(
    "select interaction_id, user_id, day, reserved_cost_micros from voice_sessions where reserved_cost_micros > 0 and created_at < ? limit 100",
  ).bind(holdCutoffMs).all<{ interaction_id: string; user_id: string; day: string; reserved_cost_micros: number }>();
  const expiredCharge = `case
    when settled_at is null then reserved_cost_micros
    when initial_hold_micros = 0 then 0
    when revoked_at is null then reserved_cost_micros
    else min(reserved_cost_micros, max(0, (${sqlRevokedFloor("revoked_at")}) - settled_cost_micros))
  end`;
  for (const row of expired.results ?? []) {
    // Any expired hold that was never settled OR never confirmed revoked at
    // Google becomes spend: an unrevoked token stayed usable for its full TTL.
    // The live hold, `settled_at`, and `revoked_at` are read inside the
    // transaction so a concurrent settlement/revoke is never double-counted, and
    // an unsettled row keeps `settled_at` null so a delayed `/voice/usage` still
    // reconciles against the floor.
    await env.DB.batch([
      env.DB.prepare(`
        update voice_usage_days
        set reserved_cost_micros = max(
          0,
          reserved_cost_micros - coalesce(
            (select reserved_cost_micros from voice_sessions where interaction_id = ?),
            0
          )
        ),
        estimated_cost_micros = estimated_cost_micros + coalesce(
          (select ${expiredCharge} from voice_sessions where interaction_id = ? and reserved_cost_micros > 0),
          0
        ),
        updated_at = ?
        where day = ? and user_id in (?, ?)
      `).bind(row.interaction_id, row.interaction_id, nowMs, row.day, row.user_id, VOICE_FLEET_ROW),
      env.DB.prepare(`
        update voice_sessions
        set provisional_cost_micros = case when settled_at is null then reserved_cost_micros else provisional_cost_micros end,
          settled_cost_micros = case when settled_at is not null then settled_cost_micros + ${expiredCharge} else settled_cost_micros end,
          reserved_cost_micros = 0
        where interaction_id = ? and reserved_cost_micros > 0
      `).bind(row.interaction_id),
    ]);
  }
  const cutoffDay = utcDayKey(nowMs - KEEP_DAYS * 24 * 60 * 60 * 1000);
  const sessionCutoffMs = nowMs - SESSION_RETENTION_MS;
  await env.DB.batch([
    env.DB.prepare("delete from voice_usage_days where day < ?").bind(cutoffDay),
    env.DB.prepare("delete from voice_sessions where created_at < ?").bind(sessionCutoffMs),
  ]);
}
