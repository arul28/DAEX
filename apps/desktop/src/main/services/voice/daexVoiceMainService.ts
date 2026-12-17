// ---------------------------------------------------------------------------
// Desktop Main DAEX Voice service (`gemini-live-1`).
//
// Owns credentials, ephemeral token minting, BYO Gemini API key storage
// (via `apiKeyStore` — Keychain on macOS, DPAPI on Windows, libsecret on Linux),
// voice preview sample synthesis, usage reporting, and telemetry.
//
// Neither `GEMINI_API_KEY` (Worker) nor the user's BYO Gemini key ever leaves
// the trusted main/worker process: the renderer receives only a short-lived
// interaction-scoped `auth_tokens/...` token for direct WebRTC to Google.
// ---------------------------------------------------------------------------

import fs from "node:fs";
import path from "node:path";
import { parseTrustedAccountDirectoryBaseUrl } from "../../../shared/accountDirectory";
import type {
  DaexVoiceMintSessionArgs,
  DaexVoiceMintSessionResult,
  DaexVoiceSampleResult,
  DaexVoiceStatusResult,
  DaexVoiceUsageReportArgs,
} from "../../../shared/types";
import { DEFAULT_GEMINI_VOICE_NAME, isGeminiVoiceName } from "../../../shared/codexVoice";
import { captureError, captureProblem } from "../../../shared/sentry/capture";
import { captureFeatureUsedAnalytics, type FeatureAnalytics } from "../analytics/featureProductAnalytics";
import type { Logger } from "../logging/logger";
import {
  getApiCredentialKey,
  getApiCredentialSummary,
  removeApiCredential,
  storeApiCredential,
} from "../ai/apiKeyStore";

const BYO_PROVIDER = "google";
const BYO_CREDENTIAL_ID = "daex-voice";
const DEFAULT_VOICE_MODEL = "gemini-live-1";
const DEFAULT_TTS_MODEL = "gemini-2.5-flash-preview-tts";
const GEMINI_API_BASE = "https://generativelanguage.googleapis.com";
const HTTP_TIMEOUT_MS = 15_000;
const AUTH_TOKEN_TTL_SECONDS = 30 * 60;
const STATUS_CACHE_TTL_MS = 30_000;

export type DaexVoiceMainDeps = {
  getDirectoryBaseUrl: () => string | null;
  getAccountToken: () => Promise<string | null>;
  isSignedIn: () => boolean;
  getMachineKey: () => string | null;
  sampleCacheDir?: string | null;
  logger: Pick<Logger, "info" | "warn" | "error">;
  analytics?: FeatureAnalytics | null;
  fetchImpl?: typeof fetch;
};

function pcm16ToWavBase64(pcmBase64: string, sampleRate = 24_000): string {
  const pcm = Buffer.from(pcmBase64, "base64");
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]).toString("base64");
}

function buildGoogleCreateBody(args: DaexVoiceMintSessionArgs): Record<string, unknown> {
  const voice = isGeminiVoiceName(args.voice) ? args.voice : DEFAULT_GEMINI_VOICE_NAME;
  const language = typeof args.language === "string" ? args.language.trim().slice(0, 32) : "";
  const speechConfig: Record<string, unknown> = { voice };
  if (language) speechConfig.language = language;

  const historySteps = (args.history ?? [])
    .slice(-16)
    .filter((entry) => entry && typeof entry.text === "string" && entry.text.trim().length > 0)
    .map((entry) => ({
      type: entry.role === "assistant" ? "model_output" : "user_input",
      content: [{ type: "text", text: entry.text.trim().slice(0, 2_000) }],
    }));

  const body: Record<string, unknown> = {
    model: DEFAULT_VOICE_MODEL,
    store: false,
    ...(args.systemInstruction.trim() ? { system_instruction: args.systemInstruction.trim() } : {}),
    ...(args.tools?.length ? { tools: args.tools } : {}),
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
    body.input = historySteps;
    body.input_mode = "silent";
  }
  return body;
}

export function createDaexVoiceMainService(deps: DaexVoiceMainDeps) {
  const fetchFn = deps.fetchImpl ?? fetch;
  let cachedWorkerStatus: { fetchedAt: number; data: Omit<DaexVoiceStatusResult, "hasByoKey" | "byoKeyHint"> } | null = null;
  const sampleCache = new Map<string, DaexVoiceSampleResult>();
  const sampleInflight = new Map<string, Promise<DaexVoiceSampleResult>>();

  const sampleDiskPath = (voice: string): string | null => {
    const dir = deps.sampleCacheDir?.trim();
    if (!dir || !/^[A-Za-z0-9_-]{1,32}$/.test(voice)) return null;
    return path.join(dir, `${voice}.wav`);
  };

  const readDiskSample = (voice: string): DaexVoiceSampleResult | null => {
    const file = sampleDiskPath(voice);
    if (!file) return null;
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size < 44 || stat.size > 4 * 1024 * 1024) return null;
      const audioBase64 = fs.readFileSync(file).toString("base64");
      return { audioBase64, mimeType: "audio/wav", voice };
    } catch {
      return null;
    }
  };

  const writeDiskSample = (voice: string, result: DaexVoiceSampleResult): void => {
    const file = sampleDiskPath(voice);
    if (!file || result.mimeType !== "audio/wav") return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(result.audioBase64, "base64"));
    } catch {
      // Cache write is best-effort.
    }
  };

  const directoryBase = (): string | null => {
    const raw = deps.getDirectoryBaseUrl();
    return raw ? parseTrustedAccountDirectoryBaseUrl(raw)?.replace(/\/+$/, "") ?? null : null;
  };

  const readByoMeta = (): { hasByoKey: boolean; byoKeyHint: string | null } => {
    try {
      const summary = getApiCredentialSummary(BYO_PROVIDER, BYO_CREDENTIAL_ID);
      if (summary) {
        return {
          hasByoKey: true,
          byoKeyHint: summary.maskedTail ? `••••${summary.maskedTail}` : "Saved",
        };
      }
      const key = getApiCredentialKey(BYO_PROVIDER, BYO_CREDENTIAL_ID);
      if (key) {
        const hint = key.length >= 8 ? `${key.slice(0, 4)}…${key.slice(-4)}` : "Saved";
        return { hasByoKey: true, byoKeyHint: hint };
      }
    } catch {
      // Safe storage unavailable or locked; treat as not saved.
    }
    return { hasByoKey: false, byoKeyHint: null };
  };

  const authHeaders = async (): Promise<Record<string, string> | null> => {
    if (!deps.isSignedIn()) return null;
    const token = (await deps.getAccountToken().catch(() => null))?.trim();
    if (!token) return null;
    const machineKey = deps.getMachineKey()?.trim();
    return {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      ...(machineKey ? { "x-ade-machine-key": machineKey } : {}),
    };
  };

  const getStatus = async (options?: { forceRefresh?: boolean }): Promise<DaexVoiceStatusResult> => {
    const byo = readByoMeta();
    const signedIn = deps.isSignedIn();
    if (!signedIn) {
      cachedWorkerStatus = null;
      return {
        signedIn: false,
        eligible: false,
        planId: "free",
        configured: false,
        capped: false,
        ...byo,
        model: DEFAULT_VOICE_MODEL,
      };
    }
    if (!options?.forceRefresh && cachedWorkerStatus && Date.now() - cachedWorkerStatus.fetchedAt < STATUS_CACHE_TTL_MS) {
      return { ...cachedWorkerStatus.data, ...byo };
    }
    const base = directoryBase();
    const headers = await authHeaders();
    if (!base || !headers) {
      return {
        signedIn,
        eligible: false,
        planId: "free",
        configured: false,
        capped: false,
        ...byo,
        model: DEFAULT_VOICE_MODEL,
      };
    }
    try {
      const response = await fetchFn(`${base}/voice/status`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (!response.ok) {
        return {
          signedIn,
          eligible: false,
          planId: "free",
          configured: false,
          capped: false,
          ...byo,
          model: DEFAULT_VOICE_MODEL,
        };
      }
      const data = await response.json() as Partial<DaexVoiceStatusResult>;
      const normalized = {
        signedIn: true,
        eligible: Boolean(data.eligible),
        planId: (data.planId === "plus" || data.planId === "pro" || data.planId === "max" ? data.planId : "free") as DaexVoiceStatusResult["planId"],
        configured: Boolean(data.configured),
        capped: Boolean(data.capped),
        model: typeof data.model === "string" && data.model.trim() ? data.model.trim() : DEFAULT_VOICE_MODEL,
      };
      cachedWorkerStatus = { fetchedAt: Date.now(), data: normalized };
      return { ...normalized, ...byo };
    } catch (error) {
      deps.logger.warn("daex_voice.status_fetch_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        signedIn,
        eligible: false,
        planId: "free",
        configured: false,
        capped: false,
        ...byo,
        model: DEFAULT_VOICE_MODEL,
      };
    }
  };

  const extractGoogleError = async (res: Response): Promise<string> => {
    try {
      const body = await res.json() as { error?: { message?: unknown; status?: unknown } };
      const raw = typeof body?.error?.message === "string" ? body.error.message.trim() : "";
      if (raw) return raw.replace(/AIza[0-9A-Za-z_-]{20,}/g, "[redacted]").slice(0, 240);
    } catch {
      // Non-JSON body
    }
    return "";
  };

  /** Verifies a Gemini API key against Google's lightweight model metadata endpoint (zero token cost). */
  const verifyGeminiApiKey = async (apiKey: string): Promise<void> => {
    let res: Response;
    try {
      res = await fetchFn(`${GEMINI_API_BASE}/v1beta/models/${DEFAULT_VOICE_MODEL}`, {
        method: "GET",
        headers: { "x-goog-api-key": apiKey, accept: "application/json" },
        signal: AbortSignal.timeout(8_000),
      });
    } catch (error) {
      throw new Error(
        error instanceof Error && error.name === "TimeoutError"
          ? "Could not reach Google Gemini to verify this key (timed out)."
          : "Could not reach Google Gemini to verify this key. Check your internet connection.",
      );
    }
    if (res.ok) return;
    const detail = await extractGoogleError(res);
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      throw new Error(detail ? `Key rejected by Google: ${detail}` : "Google rejected this Gemini API key. Check that it's active in Google AI Studio.");
    }
    // Fallback check on /v1beta/models if gemini-live-1 metadata returns 404 for a specific key tier.
    if (res.status === 404) {
      const fallback = await fetchFn(`${GEMINI_API_BASE}/v1beta/models?pageSize=1`, {
        method: "GET",
        headers: { "x-goog-api-key": apiKey, accept: "application/json" },
        signal: AbortSignal.timeout(8_000),
      }).catch(() => null);
      if (fallback?.ok) return;
      throw new Error("Google rejected this Gemini API key or does not enable Gemini Live 1 on this project.");
    }
    throw new Error(detail ? `Google returned HTTP ${res.status}: ${detail}` : `Google returned HTTP ${res.status} while verifying this key.`);
  };

  const saveByoKey = async (rawKey: string): Promise<{ hasByoKey: boolean; byoKeyHint: string | null }> => {
    const trimmed = rawKey.trim();
    if (!trimmed || trimmed.length < 10) {
      throw new Error("Enter a valid Gemini API key.");
    }
    await verifyGeminiApiKey(trimmed);
    storeApiCredential({
      provider: BYO_PROVIDER,
      credentialId: BYO_CREDENTIAL_ID,
      label: "DAEX Voice (Gemini)",
      key: trimmed,
    });
    cachedWorkerStatus = null;
    sampleCache.clear();
    deps.logger.info("daex_voice.byo_key_saved");
    return readByoMeta();
  };

  const removeByoKey = async (): Promise<{ hasByoKey: boolean; byoKeyHint: string | null }> => {
    removeApiCredential(BYO_PROVIDER, BYO_CREDENTIAL_ID);
    cachedWorkerStatus = null;
    sampleCache.clear();
    deps.logger.info("daex_voice.byo_key_removed");
    return readByoMeta();
  };

  const verifyByoKey = async (): Promise<{ ok: true; model: string } | { ok: false; message: string }> => {
    const byoKey = getApiCredentialKey(BYO_PROVIDER, BYO_CREDENTIAL_ID)?.trim();
    if (!byoKey) {
      return { ok: false, message: "No Gemini API key is saved." };
    }
    try {
      await verifyGeminiApiKey(byoKey);
      return { ok: true, model: DEFAULT_VOICE_MODEL };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : "Could not verify Gemini API key." };
    }
  };

  /** Mints a `gemini-live-1` interaction + ephemeral token directly with the user's BYO Gemini key. */
  const mintWithByoKey = async (
    apiKey: string,
    args: DaexVoiceMintSessionArgs,
  ): Promise<DaexVoiceMintSessionResult> => {
    try {
      const createRes = await fetchFn(`${GEMINI_API_BASE}/v1beta/interactions`, {
        method: "POST",
        headers: { "x-goog-api-key": apiKey, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(buildGoogleCreateBody(args)),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (!createRes.ok) {
        const detail = await extractGoogleError(createRes);
        deps.logger.warn("daex_voice.byo_create_failed", { status: createRes.status, detail });
        const msg = createRes.status === 401 || createRes.status === 403
          ? "Your Gemini API key was rejected. Check it in Settings → Voice."
          : detail
            ? `Gemini returned HTTP ${createRes.status}: ${detail}`
            : `Gemini returned HTTP ${createRes.status}.`;
        return { ok: false, code: "upstream_failed", message: msg };
      }
      const created = await createRes.json() as { id?: unknown };
      const interactionId = typeof created?.id === "string" ? created.id.trim() : "";
      if (!interactionId) {
        deps.logger.warn("daex_voice.byo_create_missing_id");
        return { ok: false, code: "upstream_failed", message: "Gemini did not return an interaction id." };
      }

      const expireTime = new Date(Date.now() + AUTH_TOKEN_TTL_SECONDS * 1000).toISOString();
      const tokenRes = await fetchFn(
        `${GEMINI_API_BASE}/v1beta/interactions/${encodeURIComponent(interactionId)}/auth_tokens`,
        {
          method: "POST",
          headers: { "x-goog-api-key": apiKey, "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ expire_time: expireTime }),
          signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        },
      );
      if (!tokenRes.ok) {
        const detail = await extractGoogleError(tokenRes);
        deps.logger.warn("daex_voice.byo_auth_token_failed", { status: tokenRes.status, detail });
        return {
          ok: false,
          code: "upstream_failed",
          message: detail
            ? `Gemini auth token error (${tokenRes.status}): ${detail}`
            : `Gemini auth token request returned HTTP ${tokenRes.status}.`,
        };
      }
      const tokenBody = await tokenRes.json() as { auth_token?: unknown; expires_at?: unknown };
      const authToken = typeof tokenBody?.auth_token === "string" ? tokenBody.auth_token.trim() : "";
      if (!authToken) {
        return { ok: false, code: "upstream_failed", message: "Gemini did not return an ephemeral auth token." };
      }
      deps.logger.info("daex_voice.byo_session_minted", { model: DEFAULT_VOICE_MODEL });
      return {
        ok: true,
        interactionId,
        authToken,
        expiresAt: typeof tokenBody?.expires_at === "string" ? tokenBody.expires_at : expireTime,
        source: "byo",
        model: DEFAULT_VOICE_MODEL,
      };
    } catch (error) {
      deps.logger.warn("daex_voice.byo_mint_exception", { error: error instanceof Error ? error.message : String(error) });
      captureError(error, { tags: { area: "daex_voice", source: "byo" }, handled: true });
      return {
        ok: false,
        code: "upstream_failed",
        message: error instanceof Error ? error.message : "Could not reach Google Gemini.",
      };
    }
  };

  /**
   * Mints a Live Interactions session: prefers the user's BYO Gemini key if
   * configured, otherwise calls `account-directory` `POST /voice/session`.
   */
  const mintSession = async (args: DaexVoiceMintSessionArgs): Promise<DaexVoiceMintSessionResult> => {
    const byoKey = getApiCredentialKey(BYO_PROVIDER, BYO_CREDENTIAL_ID)?.trim();
    if (byoKey) {
      return await mintWithByoKey(byoKey, args);
    }

    const base = directoryBase();
    const headers = await authHeaders();
    if (!base || !headers) {
      return {
        ok: false,
        code: "signed_out",
        message: "Sign in to DAEX or add your own Gemini API key in Settings → Voice.",
      };
    }

    try {
      const response = await fetchFn(`${base}/voice/session`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      const body = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!response.ok) {
        const code = typeof body?.error === "string" ? body.error : "upstream_failed";
        const planId = (body?.planId === "plus" || body?.planId === "pro" || body?.planId === "max" ? body.planId : "free") as DaexVoiceStatusResult["planId"];
        if (code === "voice_requires_paid_plan") {
          return {
            ok: false,
            code: "requires_paid_plan",
            planId,
            message: "DAEX Voice is included on Plus, Pro, and Max plans, or with your own Gemini API key.",
          };
        }
        if (code === "voice_safety_cap") {
          cachedWorkerStatus = null;
          return {
            ok: false,
            code: "safety_cap",
            message: "DAEX Voice is temporarily busy. Using Codex Voice or your own Gemini key instead.",
          };
        }
        if (code === "voice_not_configured") {
          captureProblem("daex_voice_worker_not_configured", { tags: { area: "daex_voice" }, level: "warning" });
          return { ok: false, code: "not_configured", message: "DAEX Voice isn't configured on this server yet." };
        }
        return {
          ok: false,
          code: "upstream_failed",
          message: `DAEX Voice couldn't start (HTTP ${response.status}).`,
        };
      }
      const interactionId = typeof body?.interactionId === "string" ? body.interactionId : "";
      const authToken = typeof body?.authToken === "string" ? body.authToken : "";
      const expiresAt = typeof body?.expiresAt === "string" ? body.expiresAt : "";
      if (!interactionId || !authToken) {
        return { ok: false, code: "upstream_failed", message: "DAEX Voice returned an incomplete session." };
      }
      return {
        ok: true,
        interactionId,
        authToken,
        expiresAt,
        source: "daex",
        planId: (body?.planId === "plus" || body?.planId === "pro" || body?.planId === "max" ? body.planId : undefined),
        model: typeof body?.model === "string" ? body.model : DEFAULT_VOICE_MODEL,
      };
    } catch (error) {
      captureError(error, { tags: { area: "daex_voice", source: "daex" }, handled: true });
      return {
        ok: false,
        code: "upstream_failed",
        message: "Couldn't reach DAEX Voice right now. Check your connection.",
      };
    }
  };

  /**
   * Exchanges a WebRTC SDP offer/answer with Google's Live Interactions
   * `:webrtc` endpoint from Desktop Main so the renderer's locked-down CSP
   * never needs external HTTPS origins or CORS exemptions.
   */
  const exchangeWebRtcSdp = async (args: {
    interactionId: string;
    authToken: string;
    offerSdp: string;
  }): Promise<{ status: number; body: string }> => {
    const interactionId = typeof args?.interactionId === "string" ? args.interactionId.trim() : "";
    const authToken = typeof args?.authToken === "string" ? args.authToken.trim() : "";
    const offerSdp = typeof args?.offerSdp === "string" ? args.offerSdp : "";
    if (!interactionId || !authToken || !offerSdp) {
      return { status: 400, body: JSON.stringify({ error: { message: "Missing WebRTC signaling parameters." } }) };
    }
    const url = `${GEMINI_API_BASE}/v1beta/interactions/${encodeURIComponent(interactionId)}:webrtc`;
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        "x-goog-api-key": authToken,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ offer_sdp: offerSdp }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    const body = await res.text();
    if (!res.ok) {
      deps.logger.warn("daex_voice.webrtc_sdp_failed", { status: res.status, body: body.slice(0, 240) });
    }
    return { status: res.status, body };
  };

  const revokeToken = async (args: { interactionId: string; authToken: string; source: "daex" | "byo" }): Promise<void> => {
    const suffix = args.authToken.startsWith("auth_tokens/")
      ? args.authToken.slice("auth_tokens/".length)
      : args.authToken;
    if (!args.interactionId || !suffix) return;
    if (args.source === "byo") {
      const apiKey = getApiCredentialKey(BYO_PROVIDER, BYO_CREDENTIAL_ID)?.trim();
      if (!apiKey) return;
      await fetchFn(
        `${GEMINI_API_BASE}/v1beta/interactions/${encodeURIComponent(args.interactionId)}/auth_tokens/${encodeURIComponent(suffix)}`,
        { method: "DELETE", headers: { "x-goog-api-key": apiKey }, signal: AbortSignal.timeout(5_000) },
      ).catch(() => {});
      return;
    }
    const base = directoryBase();
    const headers = await authHeaders();
    if (!base || !headers) return;
    await fetchFn(`${base}/voice/revoke`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ interactionId: args.interactionId, authToken: args.authToken }),
      signal: AbortSignal.timeout(5_000),
    }).catch(() => {});
  };

  const reportUsage = async (args: DaexVoiceUsageReportArgs): Promise<void> => {
    // Emit structured product analytics for both DAEX Voice & Codex Voice calls.
    captureFeatureUsedAnalytics({
      analytics: deps.analytics,
      surface: "desktop",
      feature: "chat",
      action: "voice_conversation_ended",
      outcome: args.endReason === "error" ? "failed" : "completed",
      provider: args.provider,
      sessionId: args.sessionId,
      extraProperties: {
        mode: args.engine === "daex" ? (args.source === "byo" ? "daex_voice_byo" : "daex_voice") : "codex_voice",
        ...(args.endReason ? { reason: args.endReason } : {}),
        ...(args.fallbackFrom ? { cause: `fallback_from_${args.fallbackFrom}` } : {}),
        duration_ms: Math.max(0, Math.round(args.durationSeconds * 1000)),
        call_count: Math.max(0, Math.floor(args.lookupCount)),
        interaction_count: Math.max(0, Math.floor(args.handoffCount)),
        input_token_count: Math.max(0, Math.floor(args.inputAudioTokens + args.inputVideoTokens + args.inputTextTokens + args.cachedInputTokens)),
        output_token_count: Math.max(0, Math.floor(args.outputAudioTokens + args.outputTextTokens)),
      },
    });

    if (args.source !== "daex") return;
    const base = directoryBase();
    const headers = await authHeaders();
    if (!base || !headers) return;
    await fetchFn(`${base}/voice/usage`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        durationSeconds: args.durationSeconds,
        inputAudioTokens: args.inputAudioTokens,
        inputVideoTokens: args.inputVideoTokens,
        inputTextTokens: args.inputTextTokens,
        cachedInputTokens: args.cachedInputTokens,
        outputAudioTokens: args.outputAudioTokens,
        outputTextTokens: args.outputTextTokens,
      }),
      signal: AbortSignal.timeout(10_000),
    }).catch((error) => {
      deps.logger.warn("daex_voice.usage_report_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };

  /** Synthesizes (and caches in memory + disk) a crisp sample clip for a Gemini voice. */
  const sampleVoice = async (rawVoice: string): Promise<DaexVoiceSampleResult> => {
    const voice = isGeminiVoiceName(rawVoice) ? rawVoice : DEFAULT_GEMINI_VOICE_NAME;
    const cached = sampleCache.get(voice);
    if (cached) return cached;
    const disk = readDiskSample(voice);
    if (disk) {
      sampleCache.set(voice, disk);
      return disk;
    }
    const existing = sampleInflight.get(voice);
    if (existing) return existing;

    const task = (async (): Promise<DaexVoiceSampleResult> => {
      const byoKey = getApiCredentialKey(BYO_PROVIDER, BYO_CREDENTIAL_ID)?.trim();
      if (byoKey) {
        const synthesizeDirect = async (targetVoice: string) =>
          fetchFn(`${GEMINI_API_BASE}/v1beta/models/${DEFAULT_TTS_MODEL}:generateContent`, {
            method: "POST",
            headers: { "x-goog-api-key": byoKey, "content-type": "application/json", accept: "application/json" },
            body: JSON.stringify({
              contents: [{ parts: [{ text: "Say naturally: Hey, ready whenever you are." }] }],
              generationConfig: {
                responseModalities: ["AUDIO"],
                speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: targetVoice } } },
              },
            }),
            signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
          });
        // `gemini-2.5-flash-preview-tts` doesn't expose `Fola` yet; map straight to `Aoede`
        // to skip a wasted 400 round-trip while keeping real `Fola` on live WebRTC calls.
        const initialTtsVoice = voice === "Fola" ? "Aoede" : voice;
        const res = await synthesizeDirect(initialTtsVoice);
        if (!res.ok) {
          const detail = await extractGoogleError(res);
          throw new Error(detail ? `Voice sample unavailable: ${detail}` : `Voice sample unavailable (HTTP ${res.status}).`);
        }
        const body = await res.json() as {
          candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { mimeType?: unknown; data?: unknown } }> } }>;
        };
        const inline = body?.candidates?.[0]?.content?.parts?.[0]?.inlineData;
        const rawData = typeof inline?.data === "string" ? inline.data : "";
        const rawMime = typeof inline?.mimeType === "string" ? inline.mimeType : "";
        if (!rawData) throw new Error("No audio returned for voice sample.");
        const result: DaexVoiceSampleResult = /pcm|audio\/l16/i.test(rawMime)
          ? { audioBase64: pcm16ToWavBase64(rawData, Number(/rate=(\d+)/i.exec(rawMime)?.[1] ?? 24_000)), mimeType: "audio/wav", voice }
          : { audioBase64: rawData, mimeType: rawMime || "audio/wav", voice };
        sampleCache.set(voice, result);
        writeDiskSample(voice, result);
        return result;
      }

      const base = directoryBase();
      const headers = await authHeaders();
      if (!base || !headers) {
        throw new Error("Sign in to DAEX or add a Gemini API key to preview voices.");
      }
      const response = await fetchFn(`${base}/voice/sample`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ voice }),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      const body = await response.json().catch(() => null) as { audioBase64?: unknown; mimeType?: unknown; error?: unknown } | null;
      if (!response.ok || typeof body?.audioBase64 !== "string") {
        throw new Error(typeof body?.error === "string" ? `Voice sample unavailable (${body.error}).` : "Voice sample unavailable.");
      }
      const result: DaexVoiceSampleResult = {
        audioBase64: body.audioBase64,
        mimeType: typeof body.mimeType === "string" ? body.mimeType : "audio/wav",
        voice,
      };
      sampleCache.set(voice, result);
      writeDiskSample(voice, result);
      return result;
    })();

    sampleInflight.set(voice, task);
    try {
      return await task;
    } finally {
      if (sampleInflight.get(voice) === task) sampleInflight.delete(voice);
    }
  };

  return {
    getStatus,
    saveByoKey,
    removeByoKey,
    verifyByoKey,
    mintSession,
    exchangeWebRtcSdp,
    revokeToken,
    reportUsage,
    sampleVoice,
  };
}
