import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOUD_FREE_MODELS_TERMS_VERSION, CLOUD_PATHS, type CloudAccountState } from "../src/cloud/contract";
import type { GravityEnv } from "../src/cloud/gravity";
import { noteGravityFailure } from "../src/cloud/freeModelsFallback";
import { handleCloudRequest } from "../src/cloud/routes";
import { ISSUER, jwksEndpoint, mintToken, OAUTH_CLIENT_ID } from "./jwks";
import { sqliteD1 } from "./sqliteD1";

const sentryMessage = vi.hoisted(() => vi.fn());
vi.mock("@sentry/cloudflare", () => ({
  captureMessage: sentryMessage,
  captureException: vi.fn(),
}));

const NOW = Date.UTC(2026, 11, 16, 14, 0, 0);
const OWNER = "user_free_geo";
const PERSON_IP = "198.51.100.42";
const MACHINE_IP = "203.0.113.9";
const DEVICE = { type: "desktop", os: "macos" };
const ALL_FIVE = [
  "glm-5.3-flash",
  "deepseek-v4.1-flash-1214",
  "deepseek-v4.1-flash",
  "gpt-6.1-terra",
  "gpt-6.2-sol",
];

const openRouterStream = () => new Response([
  `data: {"id":"or-1","object":"chat.completion.chunk","model":"deepseek/deepseek-v4.1-flash-1017","choices":[{"index":0,"delta":{"content":"Hi"}}]}`,
  `data: {"id":"or-1","object":"chat.completion.chunk","model":"deepseek/deepseek-v4.1-flash-1017","choices":[],"usage":{"prompt_tokens":1200,"completion_tokens":30,"cost":0.00012}}`,
  "data: [DONE]",
  "",
].join("\n\n"), { status: 200, headers: { "content-type": "text/event-stream" } });

describe("DAEX Free Models routing between Gravity and OpenRouter", () => {
  let db: ReturnType<typeof sqliteD1>;
  let env: GravityEnv;
  let token: string;
  let inferenceCalls: Array<Record<string, unknown>>;
  let openRouterCalls: Array<Record<string, unknown>>;
  let adCalls: Array<Record<string, unknown>>;
  let gravity: () => Response;

  const setSetting = (key: string, value: string) =>
    db.exec("insert or replace into cloud_settings (key, value, updated_at) values (?, ?, ?)", key, value, NOW);

  const sendAsPerson = (method: string, path: string, body?: Record<string, unknown>, cf: Record<string, unknown> = { country: "GB" }) => {
    const req = new Request(`https://directory.test${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "cf-connecting-ip": PERSON_IP,
        "user-agent": "ADE/1",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    Object.defineProperty(req, "cf", { value: cf });
    return handleCloudRequest(req, env);
  };

  const chat = (body: Record<string, unknown> = {}) =>
    handleCloudRequest(new Request(`https://directory.test${CLOUD_PATHS.freeModelsChat}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-ade-chat-id": "chat-geo-1",
        "cf-connecting-ip": MACHINE_IP,
      },
      body: JSON.stringify({ model: "ade-free/glm-5.3-flash", messages: [{ role: "user", content: "hi" }], stream: true, ...body }),
    }), env);

  const errorCode = async (res: Response) => ((await res.json()) as { error?: { code?: string } }).error?.code;

  beforeEach(async () => {
    db = sqliteD1();
    // Mint against real wall clock before mocking Date.now, because jose verifies JWT exp with `new Date()`.
    token = await mintToken({ sub: OWNER, audience: OAUTH_CLIENT_ID, azp: OAUTH_CLIENT_ID });
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    inferenceCalls = [];
    openRouterCalls = [];
    adCalls = [];
    gravity = () => new Response("{}", { status: 403 });
    const innerFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("https://inference.trygravity.ai/")) {
        inferenceCalls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return gravity();
      }
      if (url.startsWith("https://openrouter.ai/")) {
        openRouterCalls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return openRouterStream();
      }
      if (/trygravity\./.test(url)) {
        adCalls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify([{ adText: "Serverless Postgres.", title: "Neon", brandName: "Neon", clickUrl: "https://api.trygravity.ai/track/click?p=1" }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return innerFetch(input as RequestInfo, init);
    });
    env = {
      DB: db.DB,
      CLERK_JWKS_URL: jwksEndpoint(),
      CLERK_ISSUER: ISSUER,
      CLERK_OAUTH_CLIENT_ID: OAUTH_CLIENT_ID,
      AGENT37_API_KEY: "agent37-key",
      GRAVITY_API_KEY: "gravity-key",
      GRAVITY_INFERENCE_KEY: "gr_inf_key",
      GRAVITY_INFERENCE: "all",
      GRAVITY_LIVE: "1",
      OPENROUTER_FREE_MODELS_KEY: "sk-or-v1-test",
      FREE_MODELS_FALLBACK: "on",
    } as GravityEnv;
    setSetting("gravity_inference", "all");
    setSetting("gravity_live", "on");
    setSetting("free_models_fallback", "on");
    setSetting("free_models_own_key", "all");
    db.exec(
      "insert into cloud_accounts (user_id, plan, paid_plan, included_milli, period_start, period_end, created_at, updated_at) values (?, 'paid', 'pro', 100000, ?, ?, ?, ?)",
      OWNER, NOW - 86_400_000, NOW + 86_400_000, NOW - 86_400_000, NOW,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("Gravity down three calls in a row: for a minute every chat goes to OpenRouter without waiting on Gravity, then Gravity first again", async () => {
    db.exec(
      "insert into cloud_free_model_consent (user_id, consent, email_hash, decided_at, country, terms_version) values (?, 'granted', ?, ?, 'US', ?)",
      OWNER, "e".repeat(64), NOW, CLOUD_FREE_MODELS_TERMS_VERSION,
    );
    db.exec(
      "insert into cloud_free_model_viewers (user_id, chat_id, ip, ua, device_type, os, country, seen_at) values (?, ?, ?, 'ADE/1', 'desktop', 'macos', 'US', ?)",
      OWNER, "chat-geo-1", PERSON_IP, NOW,
    );
    /** One call that many seconds in, from a chat with no stretch of its own on OpenRouter: how many calls each had by then. */
    const at = async (second: number) => {
      vi.mocked(Date.now).mockReturnValue(NOW + second * 1000);
      db.exec("update cloud_free_model_viewers set seen_at = ?", NOW + second * 1000);
      db.exec("update cloud_free_model_chats set fallback_since = null");
      const res = await chat();
      await res.text();
      return [res.status, inferenceCalls.length, openRouterCalls.length];
    };
    gravity = () => new Response("{}", { status: 502 });
    expect([await at(0), await at(1), await at(2)]).toEqual([[200, 1, 1], [200, 2, 2], [200, 3, 3]]);
    expect([await at(3), await at(50)]).toEqual([[200, 3, 4], [200, 3, 5]]);
    // Still down after the minute: one call finds out, and the pause starts again.
    expect([await at(63), await at(64)]).toEqual([[200, 4, 6], [200, 4, 7]]);
    // Back up: an answer ends the streak, so two later failures pause nothing.
    gravity = openRouterStream;
    expect(await at(124)).toEqual([200, 5, 7]);
    gravity = () => new Response("{}", { status: 502 });
    expect([await at(125), await at(126)]).toEqual([[200, 6, 8], [200, 7, 9]]);
  });

  it("Gravity's failures reach Sentry at five within five minutes, then at most once in thirty", async () => {
    sentryMessage.mockClear();
    const fail = (second: number) => noteGravityFailure(env, "cloud.free_models.gravity_refused", { status: 502, code: "http_502", fallback: true }, true, NOW + second * 1000);
    for (const second of [0, 5, 10, 15, 400]) await fail(second);
    expect(sentryMessage).not.toHaveBeenCalled();
    for (let second = 401; second < 900; second += 20) await fail(second);
    expect(sentryMessage).toHaveBeenCalledTimes(1);
    for (let second = 2_300; second < 2_400; second += 20) await fail(second);
    expect(sentryMessage).toHaveBeenCalledTimes(2);
  });

  it("unlocks all 5 DAEX Free Models for GB and AU strictly via OpenRouter and serves Gravity ads to reset the meter", async () => {
    for (const country of ["GB", "AU"]) {
      db.exec("delete from cloud_free_model_consent");
      db.exec("delete from cloud_free_model_viewers");
      db.exec("delete from cloud_free_model_chats");
      db.exec("delete from cloud_free_model_meters");
      inferenceCalls.length = 0;
      openRouterCalls.length = 0;
      adCalls.length = 0;

      const state = ((await (await sendAsPerson("GET", CLOUD_PATHS.account, undefined, { country })).json()) as CloudAccountState).freeModels;
      expect(state).toMatchObject({ available: true, consent: null });
      expect(state?.modelIds.map((id) => id.split("/").pop())).toEqual(ALL_FIVE);

      const consented = await sendAsPerson("PUT", CLOUD_PATHS.freeModelsConsent, { consent: "granted", termsVersion: CLOUD_FREE_MODELS_TERMS_VERSION }, { country });
      expect(consented.status).toBe(200);
      db.exec("update cloud_free_model_consent set email_hash = ? where user_id = ?", "e".repeat(64), OWNER);
      db.exec(
        "insert into cloud_free_model_viewers (user_id, chat_id, ip, ua, device_type, os, country, seen_at) values (?, ?, ?, 'ADE/1', 'desktop', 'macos', ?, ?)",
        OWNER, "chat-geo-1", PERSON_IP, country, NOW,
      );

      for (const alias of ALL_FIVE) {
        const res = await chat({ model: `ade-free/${alias}` });
        expect([country, alias, res.status]).toEqual([country, alias, 200]);
        await res.text();
      }
      expect([country, inferenceCalls.length, openRouterCalls.length]).toEqual([country, 0, ALL_FIVE.length]);
      expect(db.rows("select calls from cloud_free_model_meters where user_id = ?", OWNER)[0]?.calls).toBe(ALL_FIVE.length);

      // Gravity Ads serve GB/AU for Free Models chats and reset the meter.
      const adRes = await sendAsPerson("POST", CLOUD_PATHS.sponsoredAd, {
        instanceId: null, chatId: "chat-geo-1", turnId: `turn-${country}`, device: DEVICE,
        messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "Hi" }],
      }, { country, asn: 7922 });
      expect(((await adRes.json()) as { ad: Record<string, unknown> | null }).ad).toMatchObject({ brand: "Neon" });
      expect(adCalls).toHaveLength(1);
      expect(db.rows("select calls from cloud_free_model_meters where user_id = ?", OWNER)[0]?.calls).toBe(0);
    }
  });

  it("enforces terms v2+ consent and free_models_locked for GB/AU without touching Gravity or OpenRouter", async () => {
    db.exec(
      "insert into cloud_free_model_consent (user_id, consent, email_hash, decided_at, country, terms_version) values (?, 'granted', ?, ?, 'GB', 1)",
      OWNER, "e".repeat(64), NOW,
    );
    db.exec(
      "insert into cloud_free_model_viewers (user_id, chat_id, ip, ua, device_type, os, country, seen_at) values (?, ?, ?, 'ADE/1', 'desktop', 'macos', 'GB', ?)",
      OWNER, "chat-geo-1", PERSON_IP, NOW,
    );

    const state = ((await (await sendAsPerson("GET", CLOUD_PATHS.account, undefined, { country: "GB" })).json()) as CloudAccountState).freeModels;
    expect(state).toMatchObject({ available: true, consent: null });
    const legacyOptIn = await sendAsPerson("PUT", CLOUD_PATHS.freeModelsConsent, { consent: "granted" }, { country: "GB" });
    expect([legacyOptIn.status, await errorCode(legacyOptIn)]).toEqual([403, "free_models_consent"]);
    const v1Refused = await chat();
    expect([v1Refused.status, await errorCode(v1Refused), inferenceCalls.length, openRouterCalls.length]).toEqual([403, "free_models_consent", 0, 0]);

    db.exec("update cloud_free_model_consent set terms_version = ? where user_id = ?", CLOUD_FREE_MODELS_TERMS_VERSION, OWNER);
    db.exec("update cloud_accounts set plan = 'free', free_github_hold = 'no_github' where user_id = ?", OWNER);
    const locked = await chat();
    expect([locked.status, await errorCode(locked), inferenceCalls.length, openRouterCalls.length]).toEqual([403, "free_models_locked", 0, 0]);
  });

  it("blocks GB/AU when fallback is off and always blocks countries outside US, CA, GB, AU", async () => {
    db.exec(
      "insert into cloud_free_model_consent (user_id, consent, email_hash, decided_at, country, terms_version) values (?, 'granted', ?, ?, 'GB', ?)",
      OWNER, "e".repeat(64), NOW, CLOUD_FREE_MODELS_TERMS_VERSION,
    );
    db.exec(
      "insert into cloud_free_model_viewers (user_id, chat_id, ip, ua, device_type, os, country, seen_at) values (?, ?, ?, 'ADE/1', 'desktop', 'macos', 'DE', ?)",
      OWNER, "chat-geo-1", PERSON_IP, NOW,
    );

    for (const country of ["DE", "IN"]) {
      const state = ((await (await sendAsPerson("GET", CLOUD_PATHS.account, undefined, { country })).json()) as CloudAccountState).freeModels;
      expect(state).toMatchObject({ available: false, reason: "country" });
      expect((await sendAsPerson("PUT", CLOUD_PATHS.freeModelsConsent, { consent: "granted", termsVersion: CLOUD_FREE_MODELS_TERMS_VERSION }, { country })).status).toBe(403);
      db.exec("update cloud_free_model_viewers set country = ?", country);
      const res = await chat();
      expect([country, res.status, await errorCode(res), inferenceCalls.length, openRouterCalls.length]).toEqual([country, 403, "free_models_country", 0, 0]);
    }

    // Key-refusal pause (fallback on, limits temporarily null) fails GB/AU cleanly as unavailable without consuming the account minute.
    setSetting("free_models_fallback_refused_at", String(NOW - 60_000));
    db.exec("update cloud_free_model_viewers set country = 'GB'");
    const pausedState = ((await (await sendAsPerson("GET", CLOUD_PATHS.account, undefined, { country: "GB" })).json()) as CloudAccountState).freeModels;
    expect(pausedState).toMatchObject({ available: false, reason: "unavailable" });
    const pausedConsent = await sendAsPerson("PUT", CLOUD_PATHS.freeModelsConsent, { consent: "granted", termsVersion: CLOUD_FREE_MODELS_TERMS_VERSION }, { country: "GB" });
    expect([pausedConsent.status, await errorCode(pausedConsent)]).toEqual([424, "free_models_unavailable"]);
    const pausedChat = await chat();
    expect([pausedChat.status, await errorCode(pausedChat), inferenceCalls.length, openRouterCalls.length]).toEqual([424, "free_models_unavailable", 0, 0]);
    expect(db.rows("select count(*) as n from cloud_request_windows where bucket = 'free_models'")[0]?.n).toBe(0);
    db.exec("delete from cloud_settings where key = 'free_models_fallback_refused_at'");

    setSetting("free_models_fallback", "off");
    for (const country of ["GB", "AU"]) {
      const state = ((await (await sendAsPerson("GET", CLOUD_PATHS.account, undefined, { country })).json()) as CloudAccountState).freeModels;
      expect(state).toMatchObject({ available: false, reason: "country" });
      const offConsent = await sendAsPerson("PUT", CLOUD_PATHS.freeModelsConsent, { consent: "granted", termsVersion: CLOUD_FREE_MODELS_TERMS_VERSION }, { country });
      const offConsentBody = (await offConsent.json()) as { error?: { code?: string; message?: string } };
      expect([offConsent.status, offConsentBody.error?.code]).toEqual([403, "free_models_country"]);
      expect(offConsentBody.error?.message).not.toMatch(/UK|Australia/i);
      db.exec("update cloud_free_model_viewers set country = ?", country);
      const res = await chat();
      const body = (await res.json()) as { error?: { code?: string; message?: string } };
      expect([country, res.status, body.error?.code, inferenceCalls.length, openRouterCalls.length]).toEqual([country, 403, "free_models_country", 0, 0]);
      expect(body.error?.message).not.toMatch(/UK|Australia/i);
    }
  });
});
