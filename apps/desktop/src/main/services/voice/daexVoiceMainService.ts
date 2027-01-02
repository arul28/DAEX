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

import { randomUUID } from "node:crypto";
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
import {
  buildGeminiLiveInteractionBody,
  buildGeminiTtsSampleBody,
  DAEX_VOICE_AUTH_TOKEN_TTL_SECONDS,
  DAEX_VOICE_DEFAULT_MODEL,
  DAEX_VOICE_DEFAULT_TTS_MODEL,
  DAEX_VOICE_MAX_OFFER_SDP_CHARS,
  decodeGeminiTtsAudioResponse,
  SAFE_VOICE_AUTH_TOKEN_SUFFIX,
  SAFE_VOICE_INTERACTION_ID,
  sanitizeGeminiVoiceName,
  stripVoiceAuthTokenPrefix,
} from "../../../shared/daexVoiceProtocol";
import { AdeExpectedError } from "../../../shared/expectedError";
import { redactSecretTokens } from "../../../shared/secretTokenShapes";
import { captureError, captureProblem } from "../../../shared/sentry/capture";
import { captureFeatureUsedAnalytics, type FeatureAnalytics } from "../analytics/featureProductAnalytics";
import type { Logger } from "../logging/logger";
import { writeFileAtomic } from "../state/durableFile";
import {
  getApiCredentialKey,
  getApiCredentialSummary,
  removeApiCredential,
  storeApiCredential,
} from "../ai/apiKeyStore";

const BYO_PROVIDER = "google";
const BYO_CREDENTIAL_ID = "daex-voice";
const GEMINI_API_BASE = "https://generativelanguage.googleapis.com";
const HTTP_TIMEOUT_MS = 15_000;
// Managed `/voice/session` makes two sequential 15s upstream calls to Google
// plus D1 admission/ownership writes, so give it headroom above 2x15s.
const MANAGED_MINT_TIMEOUT_MS = 35_000;
// Managed `/voice/revoke` waits up to 15s for Google's upstream DELETE plus D1
// persistence; match Web (20s) and iOS (20s) so tail latency does not abort early.
const MANAGED_REVOKE_TIMEOUT_MS = 20_000;
const USAGE_REPORT_RETRY_DELAYS_MS = [500, 1_500] as const;
const STATUS_CACHE_TTL_MS = 30_000;
/** How long a sign-out waits for a live call to hang up and report its usage. */
const SIGN_OUT_SETTLE_MS = 3_000;
const MAX_REMEMBERED_CALLS = 8;

export type DaexVoiceMainDeps = {
  getDirectoryBaseUrl: () => string | null;
  getAccountToken: () => Promise<string | null>;
  /** The signed-in account, or null when signed out. */
  getAccountUserId: () => string | null;
  isSignedIn: () => boolean;
  getMachineKey: () => string | null;
  sampleCacheDir?: string | null;
  logger: Pick<Logger, "info" | "warn" | "error">;
  analytics?: FeatureAnalytics | null;
  fetchImpl?: typeof fetch;
};

function normalizePlanId(value: unknown): DaexVoiceStatusResult["planId"] {
  return value === "plus" || value === "pro" || value === "max" ? value : "free";
}

/** Google answers 400, not 401, for a key that was deleted or expired. */
function isKeyRejection(status: number, detail: string): boolean {
  return status === 401 || status === 403 || (status === 400 && /api key/i.test(detail));
}

/** What to tell a person whose preview request got this HTTP status. */
function sampleRefusalText(status: number): string {
  return status === 429
    ? "Voice previews are busy right now. Try again later."
    : "Voice sample unavailable. Try again in a moment.";
}

/** A call on the DAEX plan whose revoke and usage reports have not both finished yet. */
type IncludedCall = {
  userId: string | null;
  headers: Record<string, string>;
  settled: Promise<void>;
  markSettled: () => void;
  revoked: Promise<void>;
  markRevoked: () => void;
  settledDone: boolean;
  revokedDone: boolean;
  startedAt: number;
};

function unavailableStatus(
  signedIn: boolean,
  byo: { hasByoKey: boolean; byoKeyHint: string | null },
): DaexVoiceStatusResult {
  return {
    signedIn,
    eligible: false,
    planId: "free",
    configured: false,
    capped: false,
    ...byo,
    model: DAEX_VOICE_DEFAULT_MODEL,
  };
}

function isValidWavBuffer(buf: Buffer): boolean {
  return buf.length >= 44
    && buf.length <= 4 * 1024 * 1024
    && buf.toString("ascii", 0, 4) === "RIFF"
    && buf.toString("ascii", 8, 12) === "WAVE";
}

export function createDaexVoiceMainService(deps: DaexVoiceMainDeps) {
  const fetchFn = deps.fetchImpl ?? fetch;
  let cachedWorkerStatus: {
    userId: string | null;
    fetchedAt: number;
    data: Omit<DaexVoiceStatusResult, "hasByoKey" | "byoKeyHint">;
  } | null = null;
  const includedCalls = new Map<string, IncludedCall>();
  /** The key each own-key call started with: it can be changed or removed during the call. */
  const ownKeyCalls = new Map<string, string>();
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
      const buf = fs.readFileSync(file);
      if (!isValidWavBuffer(buf)) return null;
      return { audioBase64: buf.toString("base64"), mimeType: "audio/wav", voice };
    } catch {
      return null;
    }
  };

  const writeDiskSample = (voice: string, result: DaexVoiceSampleResult): void => {
    const file = sampleDiskPath(voice);
    if (!file || result.mimeType !== "audio/wav") return;
    try {
      const buf = Buffer.from(result.audioBase64, "base64");
      if (!isValidWavBuffer(buf)) return;
      writeFileAtomic(file, buf);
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

  const rememberIncludedCall = (interactionId: string, userId: string | null, headers: Record<string, string>): void => {
    if (includedCalls.size >= MAX_REMEMBERED_CALLS) includedCalls.delete(includedCalls.keys().next().value!);
    let markSettled = (): void => {};
    const settled = new Promise<void>((resolve) => { markSettled = resolve; });
    let markRevoked = (): void => {};
    const revoked = new Promise<void>((resolve) => { markRevoked = resolve; });
    includedCalls.set(interactionId, {
      userId,
      headers,
      settled,
      markSettled,
      revoked,
      markRevoked,
      settledDone: false,
      revokedDone: false,
      startedAt: Date.now(),
    });
  };

  const finishIncludedCallStep = (interactionId: string, step: "settled" | "revoked"): void => {
    const call = includedCalls.get(interactionId);
    if (!call) return;
    if (step === "settled") {
      call.settledDone = true;
      call.markSettled();
    } else {
      call.revokedDone = true;
      call.markRevoked();
    }
    if (call.settledDone && call.revokedDone) {
      includedCalls.delete(interactionId);
    }
  };

  /**
   * Only the account that started a call can settle it. While it is signed in
   * its current token is used (the first one can expire during the call); after
   * a sign-out or a change of account, the token the call started with.
   */
  const callAuthHeaders = async (interactionId: string): Promise<Record<string, string> | null> => {
    const call = includedCalls.get(interactionId);
    if (call && call.userId !== deps.getAccountUserId()) return call.headers;
    return await authHeaders() ?? call?.headers ?? null;
  };

  /**
   * Ends live calls while the sign-in that pays for them still works.
   * `hangUp` tells the windows; each then sends its revoke and usage report.
   */
  const endCallsBeforeSignOut = async (hangUp: () => void): Promise<void> => {
    // A call whose window crashed never settles, and can't be live this long after its start.
    const calls = [...includedCalls.values()]
      .filter((call) => Date.now() - call.startedAt < DAEX_VOICE_AUTH_TOKEN_TTL_SECONDS * 1_000);
    hangUp();
    if (calls.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(calls.map((call) => Promise.all([call.settled, call.revoked]))),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, SIGN_OUT_SETTLE_MS); }),
    ]);
    clearTimeout(timer);
  };

  const recordStartAnalytics = (
    args: DaexVoiceMintSessionArgs,
    mode: "daex_voice" | "daex_voice_byo",
    outcome: "completed" | "failed",
    reason?: string,
  ): void => {
    captureFeatureUsedAnalytics({
      analytics: deps.analytics,
      surface: "desktop",
      feature: "chat",
      action: "voice_conversation_started",
      outcome,
      provider: args.provider,
      sessionId: args.sessionId,
      extraProperties: {
        mode,
        ...(reason ? { reason } : {}),
      },
    });
  };

  const getStatus = async (options?: { forceRefresh?: boolean }): Promise<DaexVoiceStatusResult> => {
    const byo = readByoMeta();
    const signedIn = deps.isSignedIn();
    if (!signedIn) {
      cachedWorkerStatus = null;
      return unavailableStatus(false, byo);
    }
    const userId = deps.getAccountUserId();
    if (cachedWorkerStatus?.userId !== userId) cachedWorkerStatus = null;
    if (!options?.forceRefresh && cachedWorkerStatus && Date.now() - cachedWorkerStatus.fetchedAt < STATUS_CACHE_TTL_MS) {
      return { ...cachedWorkerStatus.data, ...byo };
    }
    // A failed check says nothing about the plan: keep this account's last
    // answer, marked unknown so the renderer still schedules retries.
    const uncheckedStatus = (): DaexVoiceStatusResult => {
      const last = cachedWorkerStatus;
      return last?.userId === userId
        ? { ...last.data, ...byo, unknown: true }
        : { ...unavailableStatus(true, byo), unknown: true };
    };
    const base = directoryBase();
    const headers = await authHeaders();
    if (!base || !headers) return uncheckedStatus();
    try {
      const response = await fetchFn(`${base}/voice/status`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (!response.ok) {
        deps.logger.warn("daex_voice.status_http_failed", { status: response.status });
        return uncheckedStatus();
      }
      const data = await response.json() as Partial<DaexVoiceStatusResult>;
      const reason = data.reason === "account_blocked" || data.reason === "plan" ? data.reason : undefined;
      const normalized = {
        signedIn: true,
        eligible: Boolean(data.eligible),
        ...(reason ? { reason } : {}),
        planId: normalizePlanId(data.planId),
        configured: Boolean(data.configured),
        capped: Boolean(data.capped),
        model: typeof data.model === "string" && data.model.trim() ? data.model.trim() : DAEX_VOICE_DEFAULT_MODEL,
      };
      cachedWorkerStatus = { userId, fetchedAt: Date.now(), data: normalized };
      return { ...normalized, ...byo };
    } catch (error) {
      deps.logger.warn("daex_voice.status_fetch_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return uncheckedStatus();
    }
  };

  const extractGoogleError = async (res: Response): Promise<string> => {
    try {
      const body = await res.json() as { error?: { message?: unknown; status?: unknown } };
      const raw = typeof body?.error?.message === "string" ? body.error.message.trim() : "";
      if (raw) return redactSecretTokens(raw, "[redacted]").slice(0, 240);
    } catch {
      // Non-JSON body
    }
    return "";
  };

  /**
   * Verifies a Gemini API key against Google's lightweight model metadata
   * endpoint (zero token cost). Returns whether Live 1 model metadata itself
   * was confirmed (`liveModelConfirmed: true`) or only general Gemini access
   * succeeded after a 404 on `/v1beta/models/gemini-live-1`.
   */
  const verifyGeminiApiKey = async (apiKey: string): Promise<{ liveModelConfirmed: boolean }> => {
    let res: Response;
    try {
      res = await fetchFn(`${GEMINI_API_BASE}/v1beta/models/${DAEX_VOICE_DEFAULT_MODEL}`, {
        method: "GET",
        headers: { "x-goog-api-key": apiKey, accept: "application/json" },
        signal: AbortSignal.timeout(8_000),
        redirect: "manual",
      });
    } catch (error) {
      throw new AdeExpectedError(
        error instanceof Error && error.name === "TimeoutError"
          ? "Could not reach Google Gemini to verify this key (timed out)."
          : "Could not reach Google Gemini to verify this key. Check your internet connection.",
        "network",
        { cause: error },
      );
    }
    if (res.ok) return { liveModelConfirmed: true };
    const detail = await extractGoogleError(res);
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      throw new AdeExpectedError(
        detail ? `Key rejected by Google: ${detail}` : "Google rejected this Gemini API key. Check that it's active in Google AI Studio.",
        "user",
      );
    }
    if (res.status === 404) {
      const fallback = await fetchFn(`${GEMINI_API_BASE}/v1beta/models?pageSize=1`, {
        method: "GET",
        headers: { "x-goog-api-key": apiKey, accept: "application/json" },
        signal: AbortSignal.timeout(8_000),
        redirect: "manual",
      }).catch(() => null);
      if (fallback?.ok) return { liveModelConfirmed: false };
      throw new AdeExpectedError(
        "Google rejected this Gemini API key or does not enable Gemini Live 1 on this project.",
        "user",
      );
    }
    if (res.status === 429 || res.status >= 500) {
      throw new AdeExpectedError(
        detail ? `Google returned HTTP ${res.status}: ${detail}` : `Google returned HTTP ${res.status} while verifying this key.`,
        "network",
      );
    }
    throw new AdeExpectedError(
      detail ? `Google returned HTTP ${res.status}: ${detail}` : `Google returned HTTP ${res.status} while verifying this key.`,
      "user",
    );
  };

  const saveByoKey = async (rawKey: string): Promise<{ hasByoKey: boolean; byoKeyHint: string | null; liveModelConfirmed: boolean }> => {
    const trimmed = rawKey.trim();
    if (!trimmed || trimmed.length < 10) {
      throw new AdeExpectedError("Enter a valid Gemini API key.", "user");
    }
    const { liveModelConfirmed } = await verifyGeminiApiKey(trimmed);
    storeApiCredential({
      provider: BYO_PROVIDER,
      credentialId: BYO_CREDENTIAL_ID,
      label: "DAEX Voice (Gemini)",
      key: trimmed,
    });
    cachedWorkerStatus = null;
    sampleCache.clear();
    deps.logger.info("daex_voice.byo_key_saved", { liveModelConfirmed });
    return { ...readByoMeta(), liveModelConfirmed };
  };

  const removeByoKey = async (): Promise<{ hasByoKey: boolean; byoKeyHint: string | null }> => {
    removeApiCredential(BYO_PROVIDER, BYO_CREDENTIAL_ID);
    cachedWorkerStatus = null;
    sampleCache.clear();
    deps.logger.info("daex_voice.byo_key_removed");
    return readByoMeta();
  };

  const verifyByoKey = async (): Promise<{ ok: true; model: string; liveModelConfirmed: boolean } | { ok: false; message: string }> => {
    const byoKey = getApiCredentialKey(BYO_PROVIDER, BYO_CREDENTIAL_ID)?.trim();
    if (!byoKey) {
      return { ok: false, message: "No Gemini API key is saved." };
    }
    try {
      const { liveModelConfirmed } = await verifyGeminiApiKey(byoKey);
      return { ok: true, model: DAEX_VOICE_DEFAULT_MODEL, liveModelConfirmed };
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
        body: JSON.stringify(buildGeminiLiveInteractionBody({
          systemInstruction: args.systemInstruction,
          tools: args.tools,
          voice: args.voice,
          language: args.language,
        })),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        redirect: "manual",
      });
      if (!createRes.ok) {
        const detail = await extractGoogleError(createRes);
        deps.logger.warn("daex_voice.byo_create_failed", { status: createRes.status, detail });
        if (isKeyRejection(createRes.status, detail)) {
          recordStartAnalytics(args, "daex_voice_byo", "failed", "auth");
          return {
            ok: false,
            code: "byo_key_rejected",
            message: "Your Gemini API key was rejected. Check it in Settings → Voice.",
          };
        }
        if (createRes.status === 400 || createRes.status >= 500) {
          captureProblem("daex_voice_byo_create_failed", {
            level: createRes.status === 400 ? "error" : "warning",
            fingerprint: ["daex_voice", "byo_create_failed", String(createRes.status)],
            tags: { area: "daex_voice", source: "byo", status: String(createRes.status) },
          });
        }
        recordStartAnalytics(args, "daex_voice_byo", "failed", createRes.status === 429 ? "rate_limited" : "unavailable");
        const msg = detail
          ? `Gemini returned HTTP ${createRes.status}: ${detail}`
          : `Gemini returned HTTP ${createRes.status}.`;
        return { ok: false, code: "upstream_failed", message: msg };
      }
      const created = await createRes.json() as { id?: unknown };
      const interactionId = typeof created?.id === "string" ? created.id.trim() : "";
      if (!interactionId || !SAFE_VOICE_INTERACTION_ID.test(interactionId)) {
        deps.logger.warn("daex_voice.byo_create_missing_id");
        captureProblem("daex_voice_byo_missing_interaction_id", {
          level: "error",
          fingerprint: ["daex_voice", "byo_missing_interaction_id"],
          tags: { area: "daex_voice", source: "byo" },
        });
        recordStartAnalytics(args, "daex_voice_byo", "failed", "start_failed");
        return { ok: false, code: "upstream_failed", message: "Gemini did not return an interaction id." };
      }

      const expireTime = new Date(Date.now() + DAEX_VOICE_AUTH_TOKEN_TTL_SECONDS * 1000).toISOString();
      const tokenRes = await fetchFn(
        `${GEMINI_API_BASE}/v1beta/interactions/${encodeURIComponent(interactionId)}/auth_tokens`,
        {
          method: "POST",
          headers: { "x-goog-api-key": apiKey, "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ expire_time: expireTime }),
          signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
          redirect: "manual",
        },
      );
      if (!tokenRes.ok) {
        const detail = await extractGoogleError(tokenRes);
        deps.logger.warn("daex_voice.byo_auth_token_failed", { status: tokenRes.status, detail });
        captureProblem("daex_voice_byo_auth_token_failed", {
          level: "warning",
          fingerprint: ["daex_voice", "byo_auth_token_failed", String(tokenRes.status)],
          tags: { area: "daex_voice", source: "byo", status: String(tokenRes.status) },
        });
        recordStartAnalytics(args, "daex_voice_byo", "failed", "start_failed");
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
        deps.logger.warn("daex_voice.byo_mint_missing_auth_token");
        recordStartAnalytics(args, "daex_voice_byo", "failed", "start_failed");
        return { ok: false, code: "upstream_failed", message: "Gemini did not return an ephemeral auth token." };
      }
      if (ownKeyCalls.size >= MAX_REMEMBERED_CALLS) ownKeyCalls.delete(ownKeyCalls.keys().next().value!);
      ownKeyCalls.set(interactionId, apiKey);
      deps.logger.info("daex_voice.byo_session_minted", { model: DAEX_VOICE_DEFAULT_MODEL });
      recordStartAnalytics(args, "daex_voice_byo", "completed");
      return {
        ok: true,
        interactionId,
        authToken,
        expiresAt: typeof tokenBody?.expires_at === "string" ? tokenBody.expires_at : expireTime,
        source: "byo",
        model: DAEX_VOICE_DEFAULT_MODEL,
      };
    } catch (error) {
      deps.logger.warn("daex_voice.byo_mint_exception", { error: error instanceof Error ? error.message : String(error) });
      captureError(error, {
        fingerprint: ["daex_voice", "byo_mint_exception"],
        tags: { area: "daex_voice", source: "byo" },
        handled: true,
      });
      recordStartAnalytics(args, "daex_voice_byo", "failed", "network");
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
    const userId = deps.getAccountUserId();
    const headers = await authHeaders();
    if (!base || !headers) {
      recordStartAnalytics(args, "daex_voice", "failed", "signed_out");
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
        body: JSON.stringify({
          systemInstruction: args.systemInstruction,
          tools: args.tools,
          voice: args.voice,
          language: args.language,
        }),
        signal: AbortSignal.timeout(MANAGED_MINT_TIMEOUT_MS),
      });
      const body = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!response.ok) {
        const code = typeof body?.error === "string" ? body.error : "upstream_failed";
        const planId = normalizePlanId(body?.planId);
        deps.logger.warn("daex_voice.worker_mint_failed", { status: response.status, code });
        if (code === "account_blocked") {
          cachedWorkerStatus = null;
          recordStartAnalytics(args, "daex_voice", "failed", "refused");
          return {
            ok: false,
            code: "account_blocked",
            planId,
            message: "DAEX Voice is turned off for this account. Contact support.",
          };
        }
        if (code === "voice_requires_paid_plan") {
          recordStartAnalytics(args, "daex_voice", "failed", "refused");
          return {
            ok: false,
            code: "requires_paid_plan",
            planId,
            message: "DAEX Voice is included on Plus, Pro, and Max plans, or with your own Gemini API key.",
          };
        }
        if (code === "voice_safety_cap") {
          cachedWorkerStatus = null;
          recordStartAnalytics(args, "daex_voice", "failed", "rate_limited");
          return {
            ok: false,
            code: "safety_cap",
            message: "DAEX Voice is busy right now. Try again later, or use ChatGPT or your own Gemini key.",
          };
        }
        if (code === "voice_not_configured") {
          captureProblem("daex_voice_worker_not_configured", {
            fingerprint: ["daex_voice", "worker_not_configured"],
            tags: { area: "daex_voice" },
            level: "warning",
          });
          recordStartAnalytics(args, "daex_voice", "failed", "unavailable");
          return { ok: false, code: "not_configured", message: "DAEX Voice isn't configured on this server yet." };
        }
        captureProblem("daex_voice_worker_mint_failed", {
          fingerprint: ["daex_voice", "worker_mint_failed", String(response.status), code],
          tags: { area: "daex_voice", status: String(response.status), code },
          level: response.status >= 500 || response.status === 400 ? "error" : "warning",
        });
        recordStartAnalytics(args, "daex_voice", "failed", "unavailable");
        return {
          ok: false,
          code: "upstream_failed",
          message: `DAEX Voice couldn't start (HTTP ${response.status}).`,
        };
      }
      const interactionId = typeof body?.interactionId === "string" ? body.interactionId.trim() : "";
      const authToken = typeof body?.authToken === "string" ? body.authToken.trim() : "";
      const expiresAt = typeof body?.expiresAt === "string" ? body.expiresAt : "";
      if (!interactionId || !authToken || !SAFE_VOICE_INTERACTION_ID.test(interactionId)) {
        captureProblem("daex_voice_worker_incomplete_session", {
          fingerprint: ["daex_voice", "worker_incomplete_session"],
          tags: { area: "daex_voice" },
          level: "error",
        });
        recordStartAnalytics(args, "daex_voice", "failed", "start_failed");
        return { ok: false, code: "upstream_failed", message: "DAEX Voice returned an incomplete session." };
      }
      rememberIncludedCall(interactionId, userId, headers);
      recordStartAnalytics(args, "daex_voice", "completed");
      return {
        ok: true,
        interactionId,
        authToken,
        expiresAt,
        source: "daex",
        planId: body?.planId === "plus" || body?.planId === "pro" || body?.planId === "max" ? body.planId : undefined,
        model: typeof body?.model === "string" ? body.model : DAEX_VOICE_DEFAULT_MODEL,
      };
    } catch (error) {
      deps.logger.warn("daex_voice.worker_mint_exception", { error: error instanceof Error ? error.message : String(error) });
      captureError(error, {
        fingerprint: ["daex_voice", "worker_mint_exception"],
        tags: { area: "daex_voice", source: "daex" },
        handled: true,
      });
      recordStartAnalytics(args, "daex_voice", "failed", "network");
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
    const suffix = stripVoiceAuthTokenPrefix(authToken);
    const offerSdp = typeof args?.offerSdp === "string" ? args.offerSdp : "";
    if (
      !SAFE_VOICE_INTERACTION_ID.test(interactionId)
      || !SAFE_VOICE_AUTH_TOKEN_SUFFIX.test(suffix)
      || !offerSdp
      || offerSdp.length > DAEX_VOICE_MAX_OFFER_SDP_CHARS
    ) {
      return { status: 400, body: JSON.stringify({ error: { message: "Invalid WebRTC signaling parameters." } }) };
    }
    const url = `${GEMINI_API_BASE}/v1beta/interactions/${encodeURIComponent(interactionId)}:webrtc`;
    let res: Response;
    try {
      res = await fetchFn(url, {
        method: "POST",
        headers: {
          "x-goog-api-key": authToken,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ offer_sdp: offerSdp }),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        redirect: "manual",
      });
    } catch (error) {
      deps.logger.warn("daex_voice.webrtc_sdp_network_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        status: 503,
        body: JSON.stringify({ error: { message: "Couldn't reach Google WebRTC signaling. Check your connection." } }),
      };
    }
    const body = await res.text();
    if (!res.ok) {
      deps.logger.warn("daex_voice.webrtc_sdp_failed", { status: res.status, body: redactSecretTokens(body, "[redacted]").slice(0, 240) });
      captureProblem("daex_voice_webrtc_sdp_failed", {
        fingerprint: ["daex_voice", "webrtc_sdp_failed", String(res.status)],
        tags: { area: "daex_voice", status: String(res.status) },
        level: res.status >= 500 || res.status === 400 ? "error" : "warning",
      });
    }
    return { status: res.status, body };
  };

  type ManagedVoicePostResult =
    | { ok: true }
    | { ok: false; kind: "skipped" }
    | { ok: false; kind: "http"; status: number; attempt: number }
    | { ok: false; kind: "network"; error: string; attempt: number };

  const postManagedVoiceWithRetry = async (
    route: "revoke" | "usage",
    interactionId: string,
    body: Record<string, unknown>,
    opts: { timeoutMs: number; acceptNotFound?: boolean },
  ): Promise<ManagedVoicePostResult> => {
    const base = directoryBase();
    const headers = await callAuthHeaders(interactionId);
    if (!base || !headers) return { ok: false, kind: "skipped" };
    const payload = JSON.stringify(body);
    for (let attempt = 0; ; attempt += 1) {
      const delay = USAGE_REPORT_RETRY_DELAYS_MS[attempt];
      try {
        const res = await fetchFn(`${base}/voice/${route}`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: payload,
          signal: AbortSignal.timeout(opts.timeoutMs),
        });
        if (res.ok || (opts.acceptNotFound && res.status === 404)) return { ok: true };
        const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
        if (!retryable || delay === undefined) {
          return { ok: false, kind: "http", status: res.status, attempt: attempt + 1 };
        }
      } catch (error) {
        if (delay === undefined) {
          return {
            ok: false,
            kind: "network",
            error: error instanceof Error ? error.message : String(error),
            attempt: attempt + 1,
          };
        }
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  };

  const revokeToken = async (args: { interactionId: string; authToken: string; source: "daex" | "byo" }): Promise<void> => {
    const interactionId = typeof args?.interactionId === "string" ? args.interactionId.trim() : "";
    const suffix = stripVoiceAuthTokenPrefix(args?.authToken);
    if (!SAFE_VOICE_INTERACTION_ID.test(interactionId) || !SAFE_VOICE_AUTH_TOKEN_SUFFIX.test(suffix)) return;
    if (args.source === "byo") {
      const apiKey = ownKeyCalls.get(interactionId) ?? getApiCredentialKey(BYO_PROVIDER, BYO_CREDENTIAL_ID)?.trim();
      ownKeyCalls.delete(interactionId);
      if (!apiKey) return;
      try {
        const res = await fetchFn(
          `${GEMINI_API_BASE}/v1beta/interactions/${encodeURIComponent(interactionId)}/auth_tokens/${encodeURIComponent(suffix)}`,
          { method: "DELETE", headers: { "x-goog-api-key": apiKey }, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS), redirect: "manual" },
        );
        if (!res.ok && res.status !== 404) {
          deps.logger.warn("daex_voice.revoke_failed", { source: "byo", status: res.status });
        }
      } catch (error) {
        deps.logger.warn("daex_voice.revoke_failed", {
          source: "byo",
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }
    try {
      const result = await postManagedVoiceWithRetry(
        "revoke",
        interactionId,
        { interactionId, authToken: args.authToken },
        { timeoutMs: MANAGED_REVOKE_TIMEOUT_MS, acceptNotFound: true },
      );
      if (result.ok) return;
      if (result.kind === "skipped") {
        deps.logger.warn("daex_voice.revoke_skipped");
      } else if (result.kind === "http") {
        deps.logger.warn("daex_voice.revoke_failed", { source: "daex", status: result.status, attempt: result.attempt });
        captureProblem("daex_voice_revoke_failed", {
          level: "warning",
          fingerprint: ["daex_voice", "revoke_failed", String(result.status)],
          tags: { area: "daex_voice", source: "daex", status: String(result.status) },
        });
      } else {
        deps.logger.warn("daex_voice.revoke_failed", { source: "daex", error: result.error, attempt: result.attempt });
        captureProblem("daex_voice_revoke_failed", {
          level: "warning",
          fingerprint: ["daex_voice", "revoke_failed", "network"],
          tags: { area: "daex_voice", source: "daex", kind: "network" },
        });
      }
    } finally {
      finishIncludedCallStep(interactionId, "revoked");
    }
  };

  const reportUsage = async (args: DaexVoiceUsageReportArgs): Promise<void> => {
    if (!args.skipAnalytics) {
      const callDedupeId = args.interactionId?.trim() || args.callId?.trim() || randomUUID();
      captureFeatureUsedAnalytics({
        analytics: deps.analytics,
        surface: "desktop",
        feature: "chat",
        action: "voice_conversation_ended",
        outcome: args.endReason === "error" ? "failed" : "completed",
        provider: args.provider,
        sessionId: args.sessionId,
        dedupeSuffix: callDedupeId,
        extraProperties: {
          mode: args.engine === "daex" ? (args.source === "byo" ? "daex_voice_byo" : "daex_voice") : "codex_voice",
          ...(args.endReason ? { reason: args.endReason } : {}),
          ...(args.fallbackFrom ? { cause: `fallback_from_${args.fallbackFrom}` } : {}),
          duration_ms: Math.max(0, Math.round(args.durationSeconds * 1000)),
          call_count: Math.max(0, Math.floor(args.lookupCount)),
          interaction_count: Math.max(0, Math.floor(args.handoffCount)),
          input_token_count: Math.max(0, Math.floor(args.inputAudioTokens + args.inputVideoTokens + args.inputTextTokens)),
          output_token_count: Math.max(0, Math.floor(args.outputAudioTokens + args.outputTextTokens)),
        },
      });
    }

    const interactionId = args.interactionId;
    if (args.source !== "daex" || !interactionId || !SAFE_VOICE_INTERACTION_ID.test(interactionId)) return;
    try {
      await sendUsageReport(interactionId, args);
    } finally {
      finishIncludedCallStep(interactionId, "settled");
    }
  };

  const sendUsageReport = async (interactionId: string, args: DaexVoiceUsageReportArgs): Promise<void> => {
    const result = await postManagedVoiceWithRetry(
      "usage",
      interactionId,
      {
        interactionId,
        durationSeconds: args.durationSeconds,
        inputAudioTokens: args.inputAudioTokens,
        inputVideoTokens: args.inputVideoTokens,
        inputTextTokens: args.inputTextTokens,
        cachedInputTokens: args.cachedInputTokens,
        outputAudioTokens: args.outputAudioTokens,
        outputTextTokens: args.outputTextTokens,
        ...(args.groundedSearches ? { groundedSearches: args.groundedSearches } : {}),
        ...(args.skipAnalytics ? { skipAnalytics: true } : {}),
      },
      { timeoutMs: 10_000 },
    );
    if (result.ok) return;
    if (result.kind === "skipped") deps.logger.warn("daex_voice.usage_report_skipped");
    else if (result.kind === "http") deps.logger.warn("daex_voice.usage_report_http_failed", { status: result.status, attempt: result.attempt });
    else deps.logger.warn("daex_voice.usage_report_failed", { error: result.error, attempt: result.attempt });
  };

  /** Synthesizes (and caches in memory + disk) a crisp sample clip for a Gemini voice. */
  const sampleVoice = async (rawVoice: string): Promise<DaexVoiceSampleResult> => {
    const voice = sanitizeGeminiVoiceName(rawVoice);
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
        let res: Response;
        try {
          res = await fetchFn(`${GEMINI_API_BASE}/v1beta/models/${DAEX_VOICE_DEFAULT_TTS_MODEL}:generateContent`, {
            method: "POST",
            headers: { "x-goog-api-key": byoKey, "content-type": "application/json", accept: "application/json" },
            body: JSON.stringify(buildGeminiTtsSampleBody(voice)),
            signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
            redirect: "manual",
          });
        } catch (error) {
          deps.logger.warn("daex_voice.byo_sample_network_failed", {
            voice,
            error: error instanceof Error ? error.message : String(error),
          });
          throw new AdeExpectedError("Could not reach Google Gemini to preview this voice.", "network", { cause: error });
        }
        if (!res.ok) {
          const detail = await extractGoogleError(res);
          deps.logger.warn("daex_voice.byo_sample_failed", { voice, status: res.status, detail });
          if (isKeyRejection(res.status, detail)) {
            throw new AdeExpectedError("Google rejected your Gemini API key. Check that it is still active.", "user");
          }
          throw new AdeExpectedError(sampleRefusalText(res.status), "network");
        }
        const payload = await res.json().catch(() => null);
        const decoded = decodeGeminiTtsAudioResponse(payload);
        if (!decoded) {
          captureProblem("daex_voice_sample_empty_audio", {
            fingerprint: ["daex_voice", "sample_empty_audio", "byo"],
            tags: { area: "daex_voice", source: "byo" },
            level: "warning",
          });
          throw new AdeExpectedError("No audio returned for voice sample.", "network");
        }
        const result: DaexVoiceSampleResult = { ...decoded, voice };
        sampleCache.set(voice, result);
        writeDiskSample(voice, result);
        return result;
      }

      const base = directoryBase();
      const headers = await authHeaders();
      if (!base || !headers) {
        throw new AdeExpectedError("Sign in to DAEX or add a Gemini API key to preview voices.", "user");
      }
      let response: Response;
      try {
        response = await fetchFn(`${base}/voice/sample`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ voice }),
          signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        });
      } catch (error) {
        deps.logger.warn("daex_voice.worker_sample_network_failed", {
          voice,
          error: error instanceof Error ? error.message : String(error),
        });
        throw new AdeExpectedError("Couldn't reach DAEX Voice to preview this voice.", "network", { cause: error });
      }
      const body = await response.json().catch(() => null) as { audioBase64?: unknown; mimeType?: unknown; error?: unknown } | null;
      if (!response.ok || typeof body?.audioBase64 !== "string") {
        deps.logger.warn("daex_voice.worker_sample_failed", { voice, status: response.status, error: body?.error });
        const kind = response.status === 403 || response.status === 429 ? "user" : "network";
        throw new AdeExpectedError(
          body?.error === "account_blocked"
            ? "DAEX Voice is turned off for this account. Contact support."
            : response.status === 403
              ? "Voice previews are included on Plus, Pro, and Max plans, or with your own Gemini API key."
              : sampleRefusalText(response.status),
          kind,
        );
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
    endCallsBeforeSignOut,
    sampleVoice,
  };
}
