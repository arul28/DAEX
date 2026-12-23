import { DAEX_VOICE_DEFAULT_MODEL } from "../../../shared/daexVoiceProtocol";
import type { DaexVoiceMintSessionResult, DaexVoiceSampleResult, DaexVoiceStatusResult } from "../../../shared/types/chat";
import type { BrowserAccountClient, BrowserAccountSessionLease } from "../account/client";
import type { AdapterInfra } from "./types";

/** Same waits as the desktop app (`daexVoiceMainService.ts`). */
const USAGE_REPORT_RETRY_DELAYS_MS = [500, 1_500];

type Voice = NonNullable<Window["ade"]["voice"]>;
type Mint = Extract<DaexVoiceMintSessionResult, { ok: true }>;
type Authorization = { lease: BrowserAccountSessionLease; bearer: string };

// The federated surface can change its displayed binding during a call.
const accountSessions = new WeakMap<BrowserAccountClient, Map<string, Authorization>>();
export function createManagedVoice(infra: AdapterInfra, account: BrowserAccountClient): Voice {
  const samples = new Map<string, DaexVoiceSampleResult>();
  const suspend = new Set<Parameters<Voice["onSystemSuspend"]>[0]>();
  // Keep the issuing account for synchronous pagehide settlement, even during sign-out.
  const sessions = accountSessions.get(account) ?? new Map<string, Authorization>();
  accountSessions.set(account, sessions);
  const stop = () => {
    for (const listener of suspend) listener({ reason: "suspend" });
  };
  infra.addDispose(infra.client.subscribe(({ state }) => {
    if (state !== "connected") stop();
  }));
  infra.addDispose(infra.events.on("projectBoundary", stop));
  infra.addDispose(account.onSessionCleared?.(() => {
    samples.clear();
    stop();
    // All pinned adapters must get a chance to flush keepalive requests first.
    queueMicrotask(() => {
      for (const [id, auth] of sessions) {
        if (!account.isSessionLeaseCurrent(auth.lease)) sessions.delete(id);
      }
    });
  }) ?? (() => {}));
  infra.addDispose(() => {
    stop();
    suspend.clear();
    samples.clear();
  });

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
      response = await send(bearer);
    }
    if (!response.ok) throw new VoiceRefusal(response.status);
    const result = await response.json() as T;
    if (!cleanup && route !== "session" && !account.isSessionLeaseCurrent(lease)) throw new Error("Voice account changed.");
    return { result, authorization: { lease, bearer } };
  }

  const desktopOnly = async (): Promise<never> => { throw new Error("Personal voice keys require the desktop app."); };
  return {
    onSystemSuspend(listener) {
      suspend.add(listener);
      return () => { suspend.delete(listener); };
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
          void request("revoke", { interactionId, authToken }, authorization).catch(() => {});
          void request("usage", { interactionId, durationSeconds: 0, skipAnalytics: true }, authorization).catch(() => {});
          throw new Error("Voice account changed.");
        }
        sessions.set(result.interactionId, authorization);
        return { ...result, ok: true, source: "daex" };
      } catch (error) {
        const status = error instanceof VoiceRefusal ? error.status : 0;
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
      if (auth) await request("revoke", { interactionId, authToken }, auth);
    },
    async reportUsage(args) {
      const { interactionId, durationSeconds, inputAudioTokens, inputVideoTokens, inputTextTokens,
        cachedInputTokens, outputAudioTokens, outputTextTokens, skipAnalytics } = args;
      if (!interactionId) return;
      const auth = sessions.get(interactionId);
      if (!auth) return;
      // Removed at once, so a second report cannot run beside the retries.
      sessions.delete(interactionId);
      const usage = { interactionId, durationSeconds, inputAudioTokens, inputVideoTokens,
        inputTextTokens, cachedInputTokens, outputAudioTokens, outputTextTokens, skipAnalytics };
      for (let attempt = 0; ; attempt += 1) {
        try {
          await request("usage", usage, auth);
          return;
        } catch (error) {
          const status = error instanceof VoiceRefusal ? error.status : 0;
          const retryable = status === 0 || status === 408 || status === 429 || status >= 500;
          const delay = USAGE_REPORT_RETRY_DELAYS_MS[attempt];
          if (!retryable || delay === undefined) throw error;
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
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
  constructor(readonly status: number) {
    super("Voice is unavailable. Try again later.");
  }
}
