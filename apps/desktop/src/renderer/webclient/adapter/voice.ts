import { DAEX_VOICE_DEFAULT_MODEL } from "../../../shared/daexVoiceProtocol";
import { forwardSignalToSentry } from "../../../shared/sentry/logBridge";
import type { DaexVoiceMintSessionResult, DaexVoiceSampleResult, DaexVoiceStatusResult } from "../../../shared/types/chat";
import type { BrowserAccountClient, BrowserAccountSessionLease } from "../account/client";
import type { AdapterInfra } from "./types";

/** Same waits as the desktop app (`daexVoiceMainService.ts`). */
const USAGE_REPORT_RETRY_DELAYS_MS = [500, 1_500];

type Voice = NonNullable<Window["ade"]["voice"]>;
type Mint = Extract<DaexVoiceMintSessionResult, { ok: true }>;
type Authorization = { lease: BrowserAccountSessionLease; bearer: string };

type AccountVoice = {
  /** The issuing account of each call, for its synchronous settlement on pagehide and sign-out. */
  sessions: Map<string, Authorization>;
  signOutListeners: Set<Parameters<Voice["onSystemSuspend"]>[0]>;
};

// Shared by the account's adapters. The federated surface can change its
// displayed binding during a call, and a link that drops replaces its adapter.
const accountVoices = new WeakMap<BrowserAccountClient, AccountVoice>();
export function createManagedVoice(infra: AdapterInfra, account: BrowserAccountClient): Voice {
  const samples = new Map<string, DaexVoiceSampleResult>();
  const shared: AccountVoice = accountVoices.get(account) ?? { sessions: new Map(), signOutListeners: new Set() };
  accountVoices.set(account, shared);
  const { sessions, signOutListeners } = shared;
  infra.addDispose(account.onSessionCleared?.(() => {
    samples.clear();
    // Only a sign-out ends a call here. A lost link does not: the audio goes
    // straight to Google, and the call's own sync ends it when the link stays down.
    for (const listener of signOutListeners) listener({ reason: "signed-out" });
    // The calls must get a chance to flush their keepalive requests first.
    queueMicrotask(() => {
      for (const [id, auth] of sessions) {
        if (!account.isSessionLeaseCurrent(auth.lease)) sessions.delete(id);
      }
    });
  }) ?? (() => {}));
  infra.addDispose(() => samples.clear());

  async function request<T>(route: string, body?: object, authorization?: Authorization) {
    const base = account.getDirectoryBaseUrl();
    const lease = authorization?.lease ?? account.captureSessionLease();
    if (!base || !lease) throw new Error("Sign in to use voice calls.");
    const cleanup = route === "usage" || route === "revoke";
    const send = (bearer: string) => fetch(`${base.replace(/\/$/, "")}/voice/${route}`, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${bearer}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      credentials: "omit",
      keepalive: cleanup,
      cache: "no-store",
      referrerPolicy: "no-referrer",
      redirect: "error",
      signal: AbortSignal.timeout(route === "session" ? 35_000 : 20_000),
    });
    let bearer = authorization?.bearer ?? await account.getAccessToken();
    if (!bearer || (!cleanup && !account.isSessionLeaseCurrent(lease))) throw new Error("Voice account changed.");
    let response = await send(bearer);
    if (response.status === 401 && account.isSessionLeaseCurrent(lease)) {
      bearer = await account.getAccessToken({ forceRefresh: true });
      if (!bearer || !account.isSessionLeaseCurrent(lease)) throw new Error("Voice account changed.");
      if (authorization) authorization.bearer = bearer;
      response = await send(bearer);
    }
    if (!response.ok) {
      let code: string | undefined;
      try {
        const errBody = await response.json() as { error?: unknown } | null;
        if (typeof errBody?.error === "string" && errBody.error.trim()) code = errBody.error.trim();
      } catch {
        // Non-JSON response body.
      }
      throw new VoiceRefusal(response.status, code);
    }
    const result = await response.json() as T;
    if (!cleanup && route !== "session" && !account.isSessionLeaseCurrent(lease)) throw new Error("Voice account changed.");
    return { result, authorization: { lease, bearer } };
  }

  async function postWithRetry(route: "revoke" | "usage", body: object, auth: Authorization) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await request(route, body, auth);
        return;
      } catch (error) {
        const status = error instanceof VoiceRefusal ? error.status : 0;
        const retryable = status === 0 || status === 408 || status === 429 || status >= 500;
        const delay = USAGE_REPORT_RETRY_DELAYS_MS[attempt];
        if (!retryable || delay === undefined) {
          forwardSignalToSentry("web.voice_cleanup_failed", { route, status, attempt: attempt + 1 }, `voice_cleanup_failed:${route}`);
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  const desktopOnly = async (): Promise<never> => { throw new Error("Personal voice keys require the desktop app."); };
  return {
    onSystemSuspend(listener) {
      signOutListeners.add(listener);
      return () => { signOutListeners.delete(listener); };
    },
    saveByoKey: desktopOnly,
    removeByoKey: desktopOnly,
    verifyByoKey: desktopOnly,
    async getStatus() {
      const local = { hasByoKey: false, byoKeyHint: null };
      if (!account.captureSessionLease()) {
        return { ...local, signedIn: false, eligible: false, configured: false, capped: false, planId: "free", model: DAEX_VOICE_DEFAULT_MODEL };
      }
      try {
        const { result } = await request<DaexVoiceStatusResult>("status");
        return { ...result, ...local, signedIn: true };
      } catch {
        return { ...local, unknown: true, signedIn: true, eligible: false, configured: false, capped: false, planId: "free", model: DAEX_VOICE_DEFAULT_MODEL };
      }
    },
    async mintSession({ systemInstruction, tools, voice, language }) {
      try {
        const { result, authorization } = await request<Mint>("session", { systemInstruction, tools, voice, language });
        if (!result.interactionId || !result.authToken) throw new Error("Missing voice session.");
        if (!account.isSessionLeaseCurrent(authorization.lease)) {
          const { interactionId, authToken } = result;
          void postWithRetry("revoke", { interactionId, authToken }, authorization).catch(() => {});
          void postWithRetry("usage", { interactionId, durationSeconds: 0, skipAnalytics: true }, authorization).catch(() => {});
          throw new Error("Voice account changed.");
        }
        sessions.set(result.interactionId, authorization);
        return { ...result, ok: true, source: "daex" };
      } catch (error) {
        const status = error instanceof VoiceRefusal ? error.status : 0;
        const refusalCode = error instanceof VoiceRefusal ? error.code : undefined;
        if (refusalCode === "account_blocked") {
          return {
            ok: false,
            code: "account_blocked",
            message: "DAEX Voice is turned off for this account. Contact support.",
          };
        }
        return {
          ok: false,
          code: status === 401 ? "signed_out" : status === 403 ? "requires_paid_plan" : status === 429 ? "safety_cap" : "upstream_failed",
          message: status === 429 ? "Voice is busy. Try again later." : "Could not start voice. Check your account and connection.",
        };
      }
    },
    async exchangeWebRtcSdp({ interactionId, authToken, offerSdp }) {
      const auth = sessions.get(interactionId);
      if (!auth) throw new Error("Voice session ended.");
      return (await request<{ status: number; body: string }>("webrtc", { interactionId, authToken, offerSdp }, auth)).result;
    },
    async revokeToken({ interactionId, authToken }) {
      const auth = sessions.get(interactionId);
      if (auth) await postWithRetry("revoke", { interactionId, authToken }, auth);
    },
    async reportUsage(args) {
      const { interactionId, durationSeconds, inputAudioTokens, inputVideoTokens, inputTextTokens,
        cachedInputTokens, outputAudioTokens, outputTextTokens, groundedSearches, skipAnalytics } = args;
      if (!interactionId) return;
      const auth = sessions.get(interactionId);
      if (!auth) return;
      // Removed at once, so a second report cannot run beside the retries.
      sessions.delete(interactionId);
      const usage = { interactionId, durationSeconds, inputAudioTokens, inputVideoTokens,
        inputTextTokens, cachedInputTokens, outputAudioTokens, outputTextTokens,
        ...(groundedSearches ? { groundedSearches } : {}), skipAnalytics };
      await postWithRetry("usage", usage, auth);
    },
    async sample(voice) {
      const lease = account.captureSessionLease();
      if (!lease) throw new Error("Sign in to preview voices.");
      const key = JSON.stringify([lease.userId, voice]);
      const cached = samples.get(key);
      if (cached) return cached;
      const { result } = await request<DaexVoiceSampleResult>("sample", { voice });
      if (result.audioBase64.length <= 1_000_000) {
        if (samples.size >= 8) samples.delete(samples.keys().next().value!);
        samples.set(key, result);
      }
      return result;
    },
  };
}

class VoiceRefusal extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super(
      code === "account_blocked"
        ? "DAEX Voice is turned off for this account. Contact support."
        : "Voice is unavailable. Try again later.",
    );
  }
}
