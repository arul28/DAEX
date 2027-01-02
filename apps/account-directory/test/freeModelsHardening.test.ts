import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pruneSignupIps } from "../src/cloud/abuseSignals";
import { CLOUD_FREE_MODELS_TERMS_VERSION, CLOUD_PRICING_HEADER, CLOUD_PRICING_VERSION } from "../src/cloud/contract";
import { DATACENTER_UNVERIFIED_ZERO_FILL_STREAK, GRAVITY_NO_FILL_PAUSE_STREAK, GRAVITY_ZERO_FILL_DAILY_CALLS, GRAVITY_ZERO_FILL_UNVERIFIED_DAILY_CALLS } from "../src/cloud/freeModelsMeter";
import { DATACENTER_AD_PRICE_ZERO_FILL } from "../src/cloud/freeNetworks";
import { rewardReferralIfDue } from "../src/cloud/referrals";
import { handleCloudRequest } from "../src/cloud/routes";
import { handleSignupAnalyticsRequest } from "../src/signupAnalytics";
import { buildCloudHarness, DAY, INSTANCE, MINUTE, NOW, OWNER, provide, seedAccount, seedComputer, type Harness, type Row } from "./cloudAccountHarness";
import { mintToken } from "./jwks";

/**
 * Contract tests for Free Models & Gravity Ads abuse hardening:
 * - progressive no-fill cooldown, concurrent probe gating, no-fill meter reset guard, and cover suppression;
 * - sustained zero-fill daily Gravity cap and crowded unverified network gating across all Free Models;
 * - Gravity request sanitization, extreme context pre-check, expanded context error detection, and privacy-safe 400 logs.
 */

let clock = NOW;
let token = "";
let burst4Token = "";
let harness: Harness;
const originalFetch = globalThis.fetch;

const PERSON_IP = "203.0.113.77";
const DEVICE = { type: "desktop", os: "macos", osVersion: "15.1", ua: "ADE/1.2.160" };
const day = new Date(NOW).toISOString().slice(0, 10);

const sseAnswer = () => new Response([
  'data: {"id":"c1","object":"chat.completion.chunk","model":"@cf/deepseek-ai/deepseek-v4.1-flash-1017","choices":[{"index":0,"delta":{"content":"Hi"}}]}',
  'data: {"id":"c1","object":"chat.completion.chunk","model":"@cf/deepseek-ai/deepseek-v4.1-flash-1017","choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10}}',
  "data: [DONE]",
  "",
].join("\n\n"), { status: 200, headers: { "content-type": "text/event-stream" } });

let adsMode: "fill" | "none" | "down" = "none";
let adCalls = 0;
let inferenceBodies: Row[] = [];
let inferenceReply: (body: Row) => Response = () => sseAnswer();

const setting = (key: string, value: string) =>
  harness.exec("insert or replace into cloud_settings (key, value, updated_at) values (?, ?, ?)", key, value, NOW);

const chat = (body: Row = {}, headers: Record<string, string> = {}) =>
  harness.send(OWNER, "POST", "/cloud/free-models/v1/chat/completions", {
    model: "ade-free/deepseek-v4.1-flash",
    messages: [{ role: "user", content: "hi" }],
    stream: true,
    ...body,
  }, { "x-ade-chat-id": "chat-1", "cf-connecting-ip": "198.51.100.9", ...headers });

const askAd = (turnId: string, extra: Row = {}) => {
  const request = new Request("https://directory.test/cloud/sponsored/ad", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "cf-connecting-ip": PERSON_IP,
      [CLOUD_PRICING_HEADER]: CLOUD_PRICING_VERSION,
    },
    body: JSON.stringify({
      instanceId: null,
      chatId: "chat-1",
      turnId,
      phase: "send",
      device: DEVICE,
      messages: [{ role: "user", content: "hi" }],
      ...extra,
    }),
  });
  Object.defineProperty(request, "cf", { value: { country: "US", regionCode: "TX" } });
  return handleCloudRequest(request, harness.env);
};

beforeEach(async () => {
  clock = NOW;
  adsMode = "none";
  adCalls = 0;
  inferenceBodies = [];
  inferenceReply = () => sseAnswer();
  const tokens = new Map<string, string>([
    [OWNER, await mintToken({ sub: OWNER })],
    ["user_burst_4", await mintToken({ sub: "user_burst_4" })],
    ["user_drip_1", await mintToken({ sub: "user_drip_1" })],
    ["user_normal_open", await mintToken({ sub: "user_normal_open" })],
    ["user_paid_stale", await mintToken({ sub: "user_paid_stale" })],
  ]);
  token = tokens.get(OWNER)!;
  burst4Token = tokens.get("user_burst_4")!;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  harness = buildCloudHarness({ getToken: (caller) => tokens.get(caller) ?? token, getClock: () => clock });
  const inner = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://inference.trygravity.ai/")) {
      const parsed = init?.body ? (JSON.parse(String(init.body)) as Row) : {};
      inferenceBodies.push(parsed);
      return inferenceReply(parsed);
    }
    if (/trygravity\./.test(url)) {
      adCalls += 1;
      if (adsMode === "down") return new Response("{}", { status: 503 });
      if (adsMode === "none") return new Response(null, { status: 204 });
      return Response.json([{ adText: "Serverless Postgres.", title: "Neon", brandName: "Neon", clickUrl: "https://api.trygravity.ai/track/click?p=1" }]);
    }
    return inner(input as RequestInfo, init);
  });
  Object.assign(harness.env, {
    GRAVITY_API_KEY: "gravity-key",
    GRAVITY_INFERENCE_KEY: "gr_inf_secret_key_1",
    GRAVITY_INFERENCE: "all",
    GRAVITY_LIVE: "1",
    OPENROUTER_FREE_MODELS_KEY: "sk-or-v1-test",
    FREE_MODELS_FALLBACK: "on",
  });
  for (const [k, v] of [["gravity_inference", "all"], ["gravity_live", "on"], ["free_models_fallback", "on"], ["free_models_own_key", "all"]]) {
    setting(k!, v!);
  }
  seedAccount(harness, OWNER, { plan: "paid", paid_plan: "pro" });
  harness.insert("cloud_free_model_consent", {
    user_id: OWNER, consent: "granted", email_hash: "e".repeat(64), decided_at: NOW, country: "US", terms_version: CLOUD_FREE_MODELS_TERMS_VERSION,
  });
  harness.insert("cloud_free_model_viewers", {
    user_id: OWNER, chat_id: "chat-1", ip: PERSON_IP, ua: "ADE/1.2.160", device_type: "desktop", os: "macos", country: "US", seen_at: NOW,
  });
  harness.insert("cloud_free_model_chats", {
    user_id: OWNER, chat_id: "chat-1", first_at: NOW, last_at: NOW, requests: 1, last_model: "deepseek-v4.1-flash",
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  globalThis.fetch = originalFetch;
});

describe("Free Models & Gravity Ads hardening", () => {
  it("throttles zero-fill ad spam with progressive cooldowns, blocks no-fill meter resets and cover retries, and recovers immediately on a real ad", async () => {
    harness.insert("cloud_free_model_meters", {
      user_id: OWNER, calls: 350, input_tokens: 0, own_key_micros: 0, no_fill_streak: 11, card_at: NOW - 10 * MINUTE, since_at: NOW - 10 * MINUTE, updated_at: NOW,
    });
    harness.insert("cloud_sponsored_turns", {
      user_id: OWNER, chat_id: "chat-1", turn_id: "prev-no-fill", ad_json: null, reason: "no_fill", placement_id: "ade-desktop-below-reply", format: "below_reply", created_at: NOW - MINUTE,
    });

    // Inside the 5-minute cooldown (streak 11): Gravity is NOT called, meter does NOT reset, suppression is counted.
    const suppressed = await askAd("turn-suppressed-1");
    expect(await suppressed.json()).toEqual({ ad: null, reason: "no_fill" });
    expect(adCalls).toBe(0);
    expect(harness.row("select calls, no_fill_streak from cloud_free_model_meters where user_id = ?", OWNER)).toEqual({ calls: 350, no_fill_streak: 11 });
    expect(harness.row("select count from cloud_sponsored_days where day = ? and user_id = ? and kind = 'fm_ad_suppressed'", day, OWNER).count).toBe(1);

    // Server-side `askFreeModelCoverage` on `gravity_turn_uncovered` is suppressed at streak >= 10 (even at exactly 10).
    harness.exec("update cloud_free_model_meters set no_fill_streak = 10 where user_id = ?", OWNER);
    inferenceReply = () => Response.json({ error: { code: "gravity_turn_uncovered", message: "uncovered" } }, { status: 403 });
    const uncovered = await chat();
    expect([uncovered.status, adCalls]).toEqual([424, 0]);
    harness.exec("update cloud_free_model_meters set no_fill_streak = 11 where user_id = ?", OWNER);
    inferenceReply = () => sseAnswer();

    // Reaching 400 calls while `noAdsHere` + `card_at != null` waits with retryable 429 when
    // the turn's own ad request is still in flight, and refuses with honest 403 `free_models_no_ads` otherwise.
    harness.exec("update cloud_free_model_meters set calls = 400 where user_id = ?", OWNER);
    harness.insert("cloud_sponsored_turns", {
      user_id: OWNER, chat_id: "chat-1", turn_id: "inflight-ad-check", ad_json: null, reason: "pending", placement_id: "ade-desktop-below-reply", format: "below_reply", created_at: clock,
    });
    const waitingForAd = await chat();
    expect([waitingForAd.status, ((await waitingForAd.json()) as { error: Row }).error.code]).toEqual([429, "free_models_no_ads"]);
    expect(waitingForAd.headers.get("retry-after")).toBeTruthy();
    harness.exec("delete from cloud_sponsored_turns where user_id = ? and turn_id = 'inflight-ad-check'", OWNER);
    const zeroFillPaused = await chat();
    expect([zeroFillPaused.status, ((await zeroFillPaused.json()) as { error: Row }).error.code]).toEqual([403, "free_models_no_ads"]);

    // After a quiet-day reset clears `card_at` while keeping `no_fill_streak >= 10`, a suppressed ad ask restores `card_at` without resetting `calls`,
    // so 40 calls stay under the 200/400 thresholds instead of triggering the 15/40 no-card pause.
    harness.exec("update cloud_free_model_meters set calls = 40, card_at = null where user_id = ?", OWNER);
    expect(await (await askAd("turn-quiet-day-ask")).json()).toEqual({ ad: null, reason: "no_fill" });
    expect(harness.row("select calls, card_at from cloud_free_model_meters where user_id = ?", OWNER)).toEqual({ calls: 40, card_at: clock });
    expect((await chat()).status).toBe(200);
    harness.exec("update cloud_free_model_meters set calls = 351 where user_id = ?", OWNER);

    // After 5 minutes elapse, a parallel burst of 4 turns sends AT MOST 1 probe to Gravity (atomic rate bucket),
    // losers on unclaimed turns return retryable `unavailable` (never terminal `no_fill`), and meter still does NOT reset.
    clock += 5 * MINUTE;
    harness.exec("update cloud_free_model_viewers set seen_at = ?", clock);
    Object.assign(harness.env, { PRICING_V3: "all" });
    setting("pricing_v3", "all");
    seedComputer(harness, { status: "running", awake_since: NOW });
    harness.insert("cloud_chat_copies", {
      user_id: OWNER, machine_key: "mk-1", chat_id: "chat-1", instance_id: INSTANCE, r2_key: "chats/1", updated_at: clock,
    });
    const burstResponses = await Promise.all(["burst-1", "burst-2", "burst-3", "burst-4"].map(async (id) => ({
      id,
      body: (await (await askAd(id, { instanceId: INSTANCE })).json()) as { ad: Row | null; reason?: string },
    })));
    expect(adCalls).toBe(1);
    expect(burstResponses.filter((r) => r.body.reason === "unavailable")).toHaveLength(3);
    expect(harness.row("select calls, no_fill_streak from cloud_free_model_meters where user_id = ?", OWNER)).toEqual({ calls: 351, no_fill_streak: 12 });

    // A reply-end ask on the sent `no_fill_send` turn is suppressed from calling Gravity again, yet still writes the Pricing v3 reply proof for the cloud computer without resetting the meter.
    const sentRow = harness.row("select turn_id from cloud_sponsored_turns where user_id = ? and reason in ('no_fill_send', 'no_fill_send_deferred') order by created_at desc limit 1", OWNER);
    expect(sentRow?.turn_id).toBeTruthy();
    const replyEndSuppressed = await askAd(String(sentRow.turn_id), { phase: undefined, instanceId: INSTANCE });
    expect(await replyEndSuppressed.json()).toEqual({ ad: null, reason: "no_fill" });
    expect(adCalls).toBe(1);
    expect(harness.row("select calls from cloud_free_model_meters where user_id = ?", OWNER).calls).toBe(351);
    expect(harness.row("select instance_id from cloud_ad_proofs where user_id = ? and chat_id = 'chat-1' and turn_id = ? and kind = 'reply'", OWNER, String(sentRow.turn_id))).toEqual({ instance_id: INSTANCE });

    // Deferred-target new cloud chat (Send before first inference -> `no_fill_send_deferred` -> inference verifies chat -> suppressed reply-end still backs the cloud computer).
    clock += 6 * MINUTE;
    harness.exec("update cloud_free_model_viewers set seen_at = ?", clock);
    harness.insert("cloud_free_model_viewers", {
      user_id: OWNER, chat_id: "chat-deferred", ip: PERSON_IP, ua: "ADE/1.2.160", device_type: "desktop", os: "macos", country: "US", seen_at: clock,
    });
    const deferredSend = await askAd("turn-deferred", { chatId: "chat-deferred", instanceId: INSTANCE, freeModels: true });
    expect(await deferredSend.json()).toEqual({ ad: null, reason: "no_fill" });
    expect(harness.row("select reason from cloud_sponsored_turns where user_id = ? and chat_id = 'chat-deferred' and turn_id = 'turn-deferred'", OWNER)).toEqual({ reason: "no_fill_send_deferred" });
    harness.insert("cloud_free_model_chats", {
      user_id: OWNER, chat_id: "chat-deferred", first_at: clock, last_at: clock, requests: 1, last_model: "deepseek-v4.1-flash",
    });
    harness.insert("cloud_chat_copies", {
      user_id: OWNER, machine_key: "mk-1", chat_id: "chat-deferred", instance_id: INSTANCE, r2_key: "chats/deferred", updated_at: clock,
    });
    const deferredReply = await askAd("turn-deferred", { chatId: "chat-deferred", phase: undefined, instanceId: INSTANCE, freeModels: true });
    expect(await deferredReply.json()).toEqual({ ad: null, reason: "no_fill" });
    expect(harness.row("select instance_id from cloud_ad_proofs where user_id = ? and chat_id = 'chat-deferred' and turn_id = 'turn-deferred' and kind = 'reply'", OWNER)).toEqual({ instance_id: INSTANCE });

    // Exhausting daily ad quota (`fm_ad` = 400) while `noAdsHere` holds does NOT reset the meter via `DAILY_LIMITED`.
    clock += 6 * MINUTE;
    harness.exec("update cloud_free_model_viewers set seen_at = ?", clock);
    harness.exec("insert or replace into cloud_sponsored_days (day, user_id, kind, count) values (?, ?, 'fm_ad', 400)", day, OWNER);
    expect(await (await askAd("turn-limited")).json()).toEqual({ ad: null, reason: "limit" });
    expect(harness.row("select calls from cloud_free_model_meters where user_id = ?", OWNER).calls).toBe(351);
    harness.exec("delete from cloud_sponsored_days where kind = 'fm_ad'");

    // Once ads start filling again and cooldown elapses, the next probe fills, resets no_fill_streak to 0, and resets the meter immediately.
    clock += 6 * MINUTE;
    harness.exec("update cloud_free_model_viewers set seen_at = ?", clock);
    adsMode = "fill";
    const recovered = await (await askAd("turn-recover")).json() as { ad: Row | null };
    expect(recovered.ad).toMatchObject({ brand: "Neon" });
    expect(harness.row("select calls, no_fill_streak from cloud_free_model_meters where user_id = ?", OWNER)).toEqual({ calls: 0, no_fill_streak: 0 });
  });

  it("caps Gravity-hosted models under sustained zero-fill and gates crowded unverified networks on both inference and ads", async () => {
    // 1. Sustained zero-fill (`no_fill_streak >= 25`) caps Gravity-hosted models at 200/day with a clear non-misleading message.
    harness.insert("cloud_free_model_meters", {
      user_id: OWNER, calls: 0, input_tokens: 0, own_key_micros: 0, no_fill_streak: GRAVITY_NO_FILL_PAUSE_STREAK, card_at: NOW, since_at: NOW, updated_at: NOW,
    });
    harness.exec("insert or replace into cloud_sponsored_days (day, user_id, kind, count) values (?, ?, 'fm_gravity', ?)", day, OWNER, GRAVITY_ZERO_FILL_DAILY_CALLS - 1);
    expect((await chat()).status).toBe(200);
    const paused = await chat();
    const pausedBody = await paused.json() as { error: { code: string; message: string } };
    expect([paused.status, pausedBody.error.code]).toEqual([403, "free_models_no_ads"]);
    expect(pausedBody.error.message.toLowerCase()).not.toContain("switch to another free model");
    expect(pausedBody.error.message.toLowerCase()).toContain("vpn");
    // Own-key models also receive `NO_ADS_ALL_MODELS_MESSAGE` (not "switch to another free model") once Gravity is exhausted.
    const ownKeyPaused = await chat({ model: "ade-free/minimax-m3.1-flash" });
    const ownKeyPausedBody = await ownKeyPaused.json() as { error: { code: string; message: string } };
    expect([ownKeyPaused.status, ownKeyPausedBody.error.code]).toEqual([403, "free_models_no_ads"]);
    expect(ownKeyPausedBody.error.message.toLowerCase()).not.toContain("switch to another free model");

    // 2. Crowded unverified network (20+ unverified Free accounts on one IP in 24h) blocks Gravity Inference AND suppresses Gravity Ads.
    setting("free_github_gate", "open");
    harness.exec("update cloud_accounts set plan = 'free', unverified_admitted_at = ? where user_id = ?", NOW, OWNER);
    harness.exec("delete from cloud_free_model_meters");
    harness.exec("delete from cloud_sponsored_days where kind = 'fm_gravity'");
    // First call seeds this account's `ip_prefix_hash` in `cloud_unverified_ip_accounts`.
    expect((await chat()).status).toBe(200);
    for (let i = 0; i < 20; i += 1) {
      harness.exec("insert into cloud_unverified_ip_accounts select ip_prefix_hash, ?, created_at from cloud_unverified_ip_accounts where user_id = ?", `bot-${i}`, OWNER);
    }
    const netBlocked = await chat();
    expect([netBlocked.status, ((await netBlocked.json()) as { error: Row }).error.code]).toEqual([403, "free_models_connect_github"]);
    adsMode = "fill";
    const adBlocked = await askAd("turn-crowded-net");
    expect(await adBlocked.json()).toEqual({ ad: null, reason: "no_fill" });
    expect(adCalls).toBe(0);
  });

  it("sanitizes Gravity payloads, rejects empty messages and extreme context overflows locally, and logs privacy-safe 400 diagnostics", async () => {
    // 1. Empty messages rejected locally with 400 bad_request before touching Gravity.
    const empty = await chat({ messages: [] });
    expect([empty.status, ((await empty.json()) as { error: Row }).error.code, inferenceBodies.length]).toEqual([400, "bad_request", 0]);

    // 2. Extreme context overflow (> 2x contextWindow = >256k est tokens, ~800 KB text) returns 400 context_length_exceeded locally with 0 Gravity calls.
    const oversized = await chat({ messages: [{ role: "user", content: "a".repeat(820_000) }] });
    expect([oversized.status, ((await oversized.json()) as { error: Row }).error.code, inferenceBodies.length]).toEqual([400, "context_length_exceeded", 0]);

    // 3. `gravityBody` drops unknown fields, strips empty/invalid tools + orphaned tool_choice, and deduplicates max_tokens vs max_completion_tokens.
    const clean = await chat({
      unknown_vendor_flag: "drop-me",
      tools: [{ type: "openrouter:web_search" }, { type: "function", function: { name: "" } }],
      tool_choice: "auto",
      parallel_tool_calls: true,
      max_tokens: 999_999,
      max_completion_tokens: 8_192,
    });
    expect(clean.status).toBe(200);
    await clean.text();
    expect(inferenceBodies).toHaveLength(1);
    const sent = inferenceBodies[0]!;
    expect(sent.unknown_vendor_flag).toBeUndefined();
    expect(sent.tools).toBeUndefined();
    expect(sent.tool_choice).toBeUndefined();
    expect(sent.parallel_tool_calls).toBeUndefined();
    expect(sent.max_completion_tokens).toBe(8_192);
    expect(sent.max_tokens).toBeUndefined();

    // 4. Expanded CONTEXT_ERROR matches vLLM `max_model_len` and top-level `detail`, logging privacy-safe diagnostics without prompt text.
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => { logs.push(String(line)); });
    inferenceReply = () => Response.json({ detail: "This model's max_model_len is 131072 tokens; SECRET_PROMPT_LEAK_CHECK" }, { status: 400 });
    const ctxResp = await chat({ messages: [{ role: "user", content: "SECRET_USER_PROMPT_SHOULD_NEVER_LOG" }] });
    expect([ctxResp.status, ((await ctxResp.json()) as { error: Row }).error.code]).toEqual([400, "context_length_exceeded"]);
    const diagLog = logs.find((entry) => entry.includes("cloud.free_models.upstream_invalid_request"));
    expect(diagLog).toBeDefined();
    expect(diagLog).not.toContain("SECRET_USER_PROMPT_SHOULD_NEVER_LOG");
    expect(diagLog).not.toContain("SECRET_PROMPT_LEAK_CHECK");
    expect(JSON.parse(diagLog!)).toMatchObject({
      kind: "cloud.free_models.upstream_invalid_request",
      upstream: "gravity",
      model: "deepseek-v4.1-flash",
      status: 400,
      reasonClass: "context",
    });
  });

  it("auto-blocks sign-ups from blocked email domains, supports owner domain block/unblock, and auto-holds unverified burst sign-ups", async () => {
    const webhookSecret = Buffer.from("clerk-webhook-secret-for-hardening");
    const masterKey = Buffer.alloc(32, 9).toString("base64");
    Object.assign(harness.env, {
      CLERK_WEBHOOK_SIGNING_SECRET: `whsec_${webhookSecret.toString("base64")}`,
      CLOUD_CHAT_MASTER_KEY: masterKey,
      CLOUD_OWNER_TOKEN: "owner-secret-token",
    });
    const sendSignupWebhook = (userId: string, email: string, clientIp: string, createdAt = clock) => {
      const body = JSON.stringify({
        type: "user.created",
        timestamp: createdAt,
        data: { id: userId, created_at: createdAt, email_addresses: [{ email_address: email }] },
        event_attributes: { http_request: { client_ip: clientIp, user_agent: "Mozilla/5.0" } },
      });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac("sha256", webhookSecret).update(`msg_${userId}.${timestamp}.${body}`).digest("base64");
      return handleSignupAnalyticsRequest(new Request("https://directory.test/webhooks/clerk", {
        method: "POST",
        headers: { "svix-id": `msg_${userId}`, "svix-timestamp": timestamp, "svix-signature": `v1,${signature}` },
        body,
      }), harness.env as never);
    };

    // 1. Default blocked domain (`dzapi.top`) is auto-blocked at `user.created` without email_hash
    // (avoiding per-request Clerk lookups), records `ip_prefix_hash` so switching email providers
    // from the same host is refused, skips welcome email & PostHog signup pollution, and best-effort
    // deletes the spam user in Clerk when `CLERK_SECRET_KEY` is configured.
    const dzRes = await sendSignupWebhook("user_dz_bot_1", "abc@dzapi.top", "203.0.113.200");
    expect(dzRes.status).toBe(200);
    expect(await dzRes.json()).toEqual({ blocked: true });
    const dzBlock = harness.row("select user_id, reason, email_hash, ip_prefix_hash from cloud_blocks where user_id = 'user_dz_bot_1'") as {
      user_id: string; reason: string; email_hash: string | null; ip_prefix_hash: string | null;
    };
    expect(dzBlock.user_id).toBe("user_dz_bot_1");
    expect(dzBlock.reason).toBe("blocked_email_domain:dzapi.top");
    expect(dzBlock.email_hash).toBeNull();
    expect(dzBlock.ip_prefix_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(harness.rows("select * from welcome_emails where user_id = 'user_dz_bot_1'")).toEqual([]);
    // Switching from `dzapi.top` to `gmail.com` on the exact same IP soft-holds unverified Free accounts
    // via `isUnverifiedNetworkFull`, while NEVER hard-blocking paid/verified users sharing that IP.
    const { identityBlocked } = await import("../src/cloud/blocks");
    const { isUnverifiedNetworkFull } = await import("../src/cloud/unverifiedBackstop");
    const switchedReq = new Request("https://directory.test/cloud/free-models/chat", { headers: { "cf-connecting-ip": "203.0.113.200" } });
    expect(await identityBlocked(harness.env, "user_paid_on_shared_ip", switchedReq)).toBe(false);
    seedAccount(harness, "user_dz_switched_gmail", { plan: "free", unverified_admitted_at: clock, included_milli: 50_000 });
    const switchedAcct = harness.row("select * from cloud_accounts where user_id = 'user_dz_switched_gmail'") as never;
    expect(await isUnverifiedNetworkFull(harness.env, switchedReq, switchedAcct, clock)).toBe(true);
    seedAccount(harness, "user_paid_on_shared_ip", { plan: "paid", paid_plan: "plus", stripe_status: "active" });
    const paidAcct = harness.row("select * from cloud_accounts where user_id = 'user_paid_on_shared_ip'") as never;
    expect(await isUnverifiedNetworkFull(harness.env, switchedReq, paidAcct, clock)).toBe(false);

    // 1b. Non-OAuth disposable-Gmail / `+`-alias sign-ups are durably held for GitHub verification,
    // while OAuth sign-ups with dots/aliases are unaffected.
    const sendAliasWebhook = (userId: string, email: string, clientIp: string, externalAccounts: Array<{ provider: string }> = []) => {
      const body = JSON.stringify({
        type: "user.created",
        timestamp: clock,
        data: { id: userId, created_at: clock, email_addresses: [{ email_address: email }], external_accounts: externalAccounts },
        event_attributes: { http_request: { client_ip: clientIp, user_agent: "Mozilla/5.0" } },
      });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac("sha256", webhookSecret).update(`msg_${userId}.${timestamp}.${body}`).digest("base64");
      return handleSignupAnalyticsRequest(new Request("https://directory.test/webhooks/clerk", {
        method: "POST",
        headers: { "svix-id": `msg_${userId}`, "svix-timestamp": timestamp, "svix-signature": `v1,${signature}` },
        body,
      }), harness.env as never);
    };
    await sendAliasWebhook("user_alias_gmail", "a.b.c.d@googlemail.com", "198.51.100.11");
    await sendAliasWebhook("user_alias_plus", "bot+1234567890@outlook.com", "198.51.100.12");
    await sendAliasWebhook("user_alias_oauth", "real.oauth.user+work@gmail.com", "198.51.100.13", [{ provider: "oauth_google" }]);
    expect(harness.row("select user_id from cloud_signup_burst_holds where user_id = 'user_alias_gmail'")).toEqual({ user_id: "user_alias_gmail" });
    expect(harness.row("select user_id from cloud_signup_burst_holds where user_id = 'user_alias_plus'")).toEqual({ user_id: "user_alias_plus" });
    expect(harness.row("select user_id from cloud_signup_burst_holds where user_id = 'user_alias_oauth'")).toBeUndefined();

    // 1c. Canonical Gmail deduplication automatically holds any 2nd account sharing the same Gmail
    // inbox (1-dot/2-dot Emailnator aliases, googlemail, or delete-and-recreate), while leaving
    // the 1st clean 1-dot Gmail user completely untouched.
    seedAccount(harness, "user_gmail_first", { plan: "free", unverified_admitted_at: clock, included_milli: 500_000 });
    await sendAliasWebhook("user_gmail_first", "jane.smith@gmail.com", "198.51.100.14");
    expect(harness.row("select user_id from cloud_signup_burst_holds where user_id = 'user_gmail_first'")).toBeUndefined();
    expect(harness.row("select free_github_hold, included_milli from cloud_accounts where user_id = 'user_gmail_first'")).toEqual({ free_github_hold: null, included_milli: 500_000 });
    seedAccount(harness, "user_gmail_second", { plan: "free", unverified_admitted_at: clock, included_milli: 500_000 });
    await sendAliasWebhook("user_gmail_second", "ja.nesmith@gmail.com", "198.51.100.15");
    expect(harness.row("select user_id from cloud_signup_burst_holds where user_id = 'user_gmail_first'")).toEqual({ user_id: "user_gmail_first" });
    expect(harness.row("select user_id from cloud_signup_burst_holds where user_id = 'user_gmail_second'")).toEqual({ user_id: "user_gmail_second" });
    expect(harness.row("select free_github_hold, included_milli from cloud_accounts where user_id = 'user_gmail_first'")).toEqual({ free_github_hold: "no_github", included_milli: 0 });
    expect(harness.row("select free_github_hold, included_milli from cloud_accounts where user_id = 'user_gmail_second'")).toEqual({ free_github_hold: "no_github", included_milli: 0 });

    // 2. Owner can dynamically block and unblock email domains via `/cloud/owner/block` and `/cloud/owner/unblock`, and `user.updated` catches post-signup domain changes.
    const ownerPost = (path: string, body: Row) => handleCloudRequest(new Request(`https://directory.test${path}`, {
      method: "POST",
      headers: { authorization: "Bearer owner-secret-token", "content-type": "application/json" },
      body: JSON.stringify(body),
    }), harness.env);
    const added = await (await ownerPost("/cloud/owner/block", { emailDomain: "*@throwaway.xyz", reason: "reseller farm" })).json() as { ok: boolean; blockedDomains: string[] };
    expect(added).toMatchObject({ ok: true, blockedDomains: ["dzapi.top", "throwaway.xyz"] });
    await sendSignupWebhook("user_xyz_bot", "bot@sub.throwaway.xyz", "203.0.113.201");
    expect(harness.row("select reason from cloud_blocks where user_id = 'user_xyz_bot'")).toEqual({ reason: "blocked_email_domain:sub.throwaway.xyz" });
    const removed = await (await ownerPost("/cloud/owner/unblock", { emailDomain: "throwaway.xyz" })).json() as { ok: boolean; blockedDomains: string[] };
    expect(removed).toMatchObject({ ok: true, blockedDomains: ["dzapi.top"] });

    // 3. Three sign-ups from one IPv6 `/64` prefix within 15 minutes (even rotating the low 64 bits!) durably auto-hold ALL unverified
    // Free accounts in the burst (stripping Free Models + free credits), while preserving GitHub-verified accounts and existing `github_too_new` holds.
    setting("free_github_gate", "open");
    seedAccount(harness, "user_burst_1", { plan: "free", unverified_admitted_at: clock, included_milli: 500_000 });
    harness.insert("cloud_free_github_claims", { github_user_id: 9001, user_id: "user_burst_1", claimed_at: clock });
    seedAccount(harness, "user_burst_2", { plan: "free", unverified_admitted_at: clock, included_milli: 500_000 });
    seedAccount(harness, "user_burst_3", { plan: "free", unverified_admitted_at: null, included_milli: 500_000 });
    await sendSignupWebhook("user_burst_1", "u1@normaldomain.test", "2001:db8:cafe:1::1", clock + 1_000);
    await sendSignupWebhook("user_burst_2", "u2@normaldomain.test", "2001:db8:cafe:1::2", clock + 2_000);
    // Before #3: unverified burst_2 still has admission and credits.
    expect(harness.row("select free_github_hold, included_milli from cloud_accounts where user_id = 'user_burst_2'")).toEqual({ free_github_hold: null, included_milli: 500_000 });
    // #3 arrives within 15 min on the same IPv6 /64 -> burst triggers and retroactively strips unverified admission + credits from #2 and #3, keeping GitHub-verified #1 intact.
    await sendSignupWebhook("user_burst_3", "u3@normaldomain.test", "2001:db8:cafe:1::3", clock + 3_000);
    expect(harness.row("select free_github_hold, included_milli, unverified_admitted_at from cloud_accounts where user_id = 'user_burst_1'")).toEqual({ free_github_hold: null, included_milli: 500_000, unverified_admitted_at: clock });
    expect(harness.row("select free_github_hold, included_milli, unverified_admitted_at from cloud_accounts where user_id = 'user_burst_2'")).toEqual({ free_github_hold: "no_github", included_milli: 0, unverified_admitted_at: null });
    expect(harness.row("select free_github_hold, included_milli, unverified_admitted_at from cloud_accounts where user_id = 'user_burst_3'")).toEqual({ free_github_hold: "no_github", included_milli: 0, unverified_admitted_at: null });

    // Even 8 days later after `pruneSignupIps` deletes `cloud_signup_ips`, durable `cloud_signup_burst_holds` keeps burst accounts held on settle!
    await sendSignupWebhook("user_burst_4", "u4@normaldomain.test", "2001:db8:cafe:1::4", clock + 4_000);
    await pruneSignupIps(harness.env, clock + 8 * DAY);
    expect(harness.rows("select * from cloud_signup_ips")).toEqual([]);
    seedAccount(harness, "user_burst_4", { plan: "free", unverified_admitted_at: null, included_milli: 500_000 });
    const accountRes = await harness.send("user_burst_4", "GET", "/cloud/account", undefined, { "cf-connecting-ip": "198.51.100.88" });
    expect(accountRes.status).toBe(200);
    expect(harness.row("select free_github_hold, included_milli from cloud_accounts where user_id = 'user_burst_4'")).toEqual({ free_github_hold: "no_github", included_milli: 0 });
  });

  it("blocks scripted ad scrapers, caps synthetic Free /seen chatId rotation, holds slow-drip 24h bursts, tightens datacenter ASNs, and catches canonical Gmail block evasion", async () => {
    harness.exec("update cloud_accounts set plan = 'free' where user_id = ?", OWNER);
    // 1. Scripted UAs (`curl`, bare `node` without app `device.ua`) are refused on `/cloud/free-models/seen` and `/cloud/sponsored/ad`,
    // while legitimate DAEX Desktop (`User-Agent: node` + Chromium/Electron `device.ua`) passes.
    const curlSeen = await harness.send(OWNER, "POST", "/cloud/free-models/seen", { chatId: "chat-curl", device: DEVICE }, {
      "cf-connecting-ip": PERSON_IP,
      "user-agent": "curl/8.7.1",
    });
    expect(await curlSeen.json()).toEqual({ ok: false });

    const headlessSeen = await harness.send(OWNER, "POST", "/cloud/free-models/seen", {
      chatId: "chat-headless",
      device: { type: "desktop", os: "linux", ua: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/154.0.0.0 Safari/537.36" },
    }, {
      "cf-connecting-ip": PERSON_IP,
      "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/154.0.0.0 Safari/537.36",
    });
    expect(await headlessSeen.json()).toEqual({ ok: false });

    const bareNodeSeen = await harness.send(OWNER, "POST", "/cloud/free-models/seen", { chatId: "chat-node", device: { type: "desktop", os: "linux" } }, {
      "cf-connecting-ip": PERSON_IP,
      "user-agent": "node",
    });
    expect(await bareNodeSeen.json()).toEqual({ ok: false });

    const realDesktopSeen = await harness.send(OWNER, "POST", "/cloud/free-models/seen", {
      chatId: "chat-desktop",
      device: { type: "desktop", os: "windows", ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) ade-desktop/1.2.160 Electron/44.10.1" },
    }, {
      "cf-connecting-ip": PERSON_IP,
      "user-agent": "node",
    });
    expect(await realDesktopSeen.json()).toEqual({ ok: true });

    const curlAd = await harness.send(OWNER, "POST", "/cloud/sponsored/ad", {
      instanceId: null, chatId: "chat-1", turnId: "turn-curl", phase: "send", device: DEVICE, messages: [{ role: "user", content: "hi" }],
    }, { "cf-connecting-ip": PERSON_IP, "user-agent": "curl/8.7.1", [CLOUD_PRICING_HEADER]: CLOUD_PRICING_VERSION });
    expect(await curlAd.json()).toEqual({ ad: null, reason: "no_fill" });

    // 2. Cap distinct brand-new Free `/seen` chatIds at 20/hour while allowing existing chat refreshes
    // and ensuring rejected hourly attempts never burn daily quota.
    // `chat-desktop` was new chat #1; add 19 more new ones to reach 20.
    for (let i = 0; i < 19; i += 1) {
      const res = await harness.send(OWNER, "POST", "/cloud/free-models/seen", { chatId: `cards-${i}`, device: DEVICE }, { "cf-connecting-ip": PERSON_IP });
      expect(await res.json()).toEqual({ ok: true });
    }
    const cappedNew = await harness.send(OWNER, "POST", "/cloud/free-models/seen", { chatId: "cards-overflow", device: DEVICE }, { "cf-connecting-ip": PERSON_IP });
    expect(await cappedNew.json()).toEqual({ ok: false });
    // Rejected hourly cap attempts must not increment the daily counter past 20.
    expect(harness.row("select count from cloud_sponsored_days where day = ? and user_id = ? and kind = 'fm_seen_chat'", day, OWNER)).toEqual({ count: 20 });
    // Refreshing an existing chatId still succeeds.
    const refreshExisting = await harness.send(OWNER, "POST", "/cloud/free-models/seen", { chatId: "chat-1", device: DEVICE }, { "cf-connecting-ip": PERSON_IP });
    expect(await refreshExisting.json()).toEqual({ ok: true });

    // 2b. Canonical Gmail block hashing catches dot / `+tag` / `googlemail.com` variants of a banned Gmail address.
    const { blockEmailHash, identityBlocked } = await import("../src/cloud/blocks");
    Object.assign(harness.env, { CLERK_SECRET_KEY: "sk_test_clerk" });
    const prevFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/v1/users/user_gmail_banned")) {
        return Response.json({ id: "user_gmail_banned", email_addresses: [{ id: "e1", email_address: "farmbot@gmail.com", verification: { status: "verified" } }], primary_email_address_id: "e1" });
      }
      if (url.endsWith("/v1/users/user_gmail_evader")) {
        return Response.json({ id: "user_gmail_evader", email_addresses: [{ id: "e2", email_address: "f.a.r.m.b.o.t+alias@googlemail.com", verification: { status: "verified" } }], primary_email_address_id: "e2" });
      }
      return prevFetch(input, init);
    });
    const bannedHash = await blockEmailHash(harness.env, "user_gmail_banned");
    harness.insert("cloud_blocks", { user_id: "user_gmail_banned", reason: "farm", email_hash: bannedHash, created_at: clock });
    expect(await identityBlocked(harness.env, "user_gmail_evader", new Request("https://directory.test/cloud/account"))).toBe(true);
    vi.stubGlobal("fetch", prevFetch);

    // 3. Datacenter ASN tightens unverified Free IP cap from 20/day down to 2/day (allowing 1 solo
    // dev on a cloud workstation, requiring GitHub/card at account #2; never affecting verified users),
    // collapses adjacent datacenter IPv4 hosts into one `/24` bucket, and matches numeric pure-hosting
    // ASNs (e.g. Linode AS63949) while keeping consumer VPN backbones (e.g. Datacamp AS212238) excluded
    // and keeping `effectiveClientPrefixHash` on exact IPv4 `/32` so owner `blockIp` matches `isRequestIpBlocked`.
    const { clientPrefixHash, effectiveClientPrefixHash, isUnverifiedNetworkFull, unverifiedBucketPrefixHash } = await import("../src/cloud/unverifiedBackstop");
    const dcSeedReq = new Request("https://directory.test/cloud/instances", { headers: { "cf-connecting-ip": "198.51.100.222" } });
    Object.defineProperty(dcSeedReq, "cf", { value: { asOrganization: "DigitalOcean, LLC" } });
    const dcPrefix24Hash = (await unverifiedBucketPrefixHash(harness.env, dcSeedReq, true))!;
    expect(await effectiveClientPrefixHash(harness.env, dcSeedReq, true)).toBe(await clientPrefixHash(harness.env, dcSeedReq));
    for (let i = 0; i < 2; i += 1) {
      harness.insert("cloud_unverified_ip_accounts", {
        ip_prefix_hash: dcPrefix24Hash,
        user_id: `user_dc_${i}`,
        created_at: clock,
      });
    }
    const dcReq = new Request("https://directory.test/cloud/instances", { headers: { "cf-connecting-ip": "198.51.100.222" } });
    Object.defineProperty(dcReq, "cf", { value: { asOrganization: "DigitalOcean, LLC" } });
    // Different IP in the exact same datacenter `/24` (.225 vs .222) shares the `/24` bucket.
    const linodeAsnReq = new Request("https://directory.test/cloud/instances", { headers: { "cf-connecting-ip": "198.51.100.225" } });
    Object.defineProperty(linodeAsnReq, "cf", { value: { asn: 63949, asOrganization: "Akamai Technologies, Inc." } });
    // Consumer VPN backbones (e.g. Datacamp AS212238 used by NordVPN/Surfshark) remain excluded.
    const vpnExitReq = new Request("https://directory.test/cloud/instances", { headers: { "cf-connecting-ip": "198.51.100.229" } });
    Object.defineProperty(vpnExitReq, "cf", { value: { asn: 212238, asOrganization: "Datacamp Limited" } });
    const homeReq = new Request("https://directory.test/cloud/instances", { headers: { "cf-connecting-ip": "198.51.100.222" } });
    Object.defineProperty(homeReq, "cf", { value: { asOrganization: "Comcast Cable Communications, LLC" } });
    const ownerAcct = harness.row("select * from cloud_accounts where user_id = ?", OWNER) as never;
    expect(await isUnverifiedNetworkFull(harness.env, dcReq, ownerAcct, clock)).toBe(true);
    expect(await isUnverifiedNetworkFull(harness.env, linodeAsnReq, ownerAcct, clock)).toBe(true);
    expect(await isUnverifiedNetworkFull(harness.env, vpnExitReq, ownerAcct, clock)).toBe(false);
    expect(await isUnverifiedNetworkFull(harness.env, homeReq, ownerAcct, clock)).toBe(false);

    // 4. Slow-drip 6 sign-ups in 24h (spaced 2 hours apart, evading 3/15m and 5/60m) still durably auto-hold unverified accounts.
    const webhookSecret = Buffer.from("anti-farm-slow-drip-secret");
    Object.assign(harness.env, { CLERK_WEBHOOK_SIGNING_SECRET: `whsec_${webhookSecret.toString("base64")}`, CLOUD_CHAT_MASTER_KEY: "m".repeat(32) });
    setting("free_github_gate", "open");
    for (let i = 1; i <= 6; i += 1) {
      const uid = `user_drip_${i}`;
      seedAccount(harness, uid, { plan: "free", unverified_admitted_at: clock, included_milli: 500_000 });
      const createdAt = clock - (6 - i) * 2 * 60 * MINUTE;
      const body = JSON.stringify({
        type: "user.created",
        timestamp: createdAt,
        data: { id: uid, created_at: createdAt, email_addresses: [{ email_address: `${uid}@normaldomain.test` }] },
        event_attributes: { http_request: { client_ip: "203.0.113.240", user_agent: "Mozilla/5.0" } },
      });
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = createHmac("sha256", webhookSecret).update(`msg_${uid}.${ts}.${body}`).digest("base64");
      await handleSignupAnalyticsRequest(new Request("https://directory.test/webhooks/clerk", {
        method: "POST",
        headers: { "svix-id": `msg_${uid}`, "svix-timestamp": ts, "svix-signature": `v1,${sig}` },
        body,
      }), harness.env as never);
    }
    expect(harness.row("select free_github_hold, included_milli from cloud_accounts where user_id = 'user_drip_1'")).toEqual({ free_github_hold: "no_github", included_milli: 0 });
    expect(harness.row("select free_github_hold, included_milli from cloud_accounts where user_id = 'user_drip_6'")).toEqual({ free_github_hold: "no_github", included_milli: 0 });

    // 5. Burst-held Free accounts receive `freeGithubGate: "on"` on GET /cloud/account even while global enrollment is `"open"`,
    // so shipped Desktop/Web/iOS clients immediately show the Connect GitHub UI; normal Free & paid accounts keep `"open"`.
    const heldRes = await harness.send("user_drip_1", "GET", "/cloud/account");
    expect(heldRes.status).toBe(200);
    expect((await heldRes.json() as { freeGithubGate: string; freePlan: { github?: { state: string } } })).toMatchObject({
      freeGithubGate: "on",
      freePlan: { github: { state: "no_github" } },
    });
    seedAccount(harness, "user_normal_open", { plan: "free", unverified_admitted_at: clock, included_milli: 500_000 });
    const openRes = await harness.send("user_normal_open", "GET", "/cloud/account");
    expect(openRes.status).toBe(200);
    expect((await openRes.json() as { freeGithubGate: string }).freeGithubGate).toBe("open");
    // A paid account with a stale `free_github_hold` row must NOT get `freeGithubGate: "on"`.
    seedAccount(harness, "user_paid_stale", { plan: "paid", paid_plan: "plus", stripe_status: "active", free_github_hold: "no_github", included_milli: 5_000_000 });
    const paidRes = await harness.send("user_paid_stale", "GET", "/cloud/account");
    expect(paidRes.status).toBe(200);
    expect((await paidRes.json() as { freeGithubGate: string }).freeGithubGate).toBe("open");

    // 6. VPS/datacenter ASN IPv6 rotation across `/64` subnets inside one `/48` shares a single 2/day unverified bucket
    // and `/48` `blockIp` block, while residential IPv6 keeps per-`/64` granularity.
    const { normalizeIpPrefix48String, unverifiedLimit } = await import("../src/cloud/unverifiedBackstop");
    const { noteFreeNetwork, lastFreeNetwork } = await import("../src/cloud/freeNetworks");
    expect(normalizeIpPrefix48String("2001:49f0:d0b3:ff01::3")).toBe("v6:2001:49f0:d0b3::/48");
    expect(normalizeIpPrefix48String("203.0.113.10")).toBeNull();
    expect(normalizeIpPrefix48String("::ffff:203.0.113.10")).toBeNull();
    const makeV6Req = (ip: string, asOrganization: string) => {
      const req = new Request("https://directory.test/cloud/instances", { headers: { "cf-connecting-ip": ip } });
      Object.defineProperty(req, "cf", { value: { asOrganization } });
      return req;
    };
    for (let i = 0; i < 2; i += 1) {
      const uid = `user_buyvm_${i}`;
      seedAccount(harness, uid, { plan: "free", unverified_admitted_at: clock, included_milli: 500_000 });
      const acct = harness.row("select * from cloud_accounts where user_id = ?", uid) as never;
      const res = await unverifiedLimit(harness.env, makeV6Req(`2001:49f0:d0b3:ff0${i}::${i + 1}`, "FranTech Solutions"), acct, "cloud_create", clock);
      if (i < 1) expect(res.refusal).toBeNull();
      else expect(res.refusal?.status).toBe(429);
    }
    const fifthBuyvm = makeV6Req("2001:49f0:d0b3:ff99::42", "FranTech Solutions");
    expect(await isUnverifiedNetworkFull(harness.env, fifthBuyvm, ownerAcct, clock)).toBe(true);
    // Blocking one BuyVM account with `blockIp` blocks every `/64` inside that `/48` (even without `request.cf`).
    await noteFreeNetwork(harness.env, makeV6Req("2001:49f0:d0b3:ff00::4", "FranTech Solutions"), harness.row("select * from cloud_accounts where user_id = 'user_buyvm_0'") as never, clock);
    const buyvmNetHash = await lastFreeNetwork(harness.env, "user_buyvm_0", "deleted_buyvm_0");
    expect(buyvmNetHash).toBeTruthy();
    harness.insert("cloud_blocks", { user_id: "user_buyvm_0", reason: "vps_farm", ip_prefix_hash: buyvmNetHash, created_at: clock });
    expect(await identityBlocked(harness.env, "user_normal_open", new Request("https://directory.test/cloud/account", { headers: { "cf-connecting-ip": "2001:49f0:d0b3:abcd::9" } }))).toBe(true);
    expect(await identityBlocked(harness.env, "user_normal_open", new Request("https://directory.test/cloud/account", { headers: { "cf-connecting-ip": "2001:49f0:d0b4:ff00::4" } }))).toBe(false);
    // Residential IPv6 on different `/64` subnets inside the same `/48` stays completely separate.
    for (let i = 0; i < 4; i += 1) {
      const uid = `user_home_v6_${i}`;
      seedAccount(harness, uid, { plan: "free", unverified_admitted_at: clock, included_milli: 500_000 });
      const acct = harness.row("select * from cloud_accounts where user_id = ?", uid) as never;
      const res = await unverifiedLimit(harness.env, makeV6Req(`2601:644:8500:000${i}::1`, "Comcast Cable Communications, LLC"), acct, "cloud_create", clock);
      expect(res.refusal).toBeNull();
    }
    expect(await isUnverifiedNetworkFull(harness.env, makeV6Req("2601:644:8500:0099::1", "Comcast Cable Communications, LLC"), ownerAcct, clock)).toBe(false);

    // 7. A single new sign-up from an IP that already had a blocked account in the last 7 days is immediately auto-held on sign-up #1.
    const repeatIp = "203.0.113.241";
    const sendSignup = async (uid: string, createdAt: number) => {
      const body = JSON.stringify({
        type: "user.created",
        timestamp: createdAt,
        data: { id: uid, created_at: createdAt, email_addresses: [{ email_address: `${uid}@normaldomain.test` }] },
        event_attributes: { http_request: { client_ip: repeatIp, user_agent: "Mozilla/5.0" } },
      });
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = createHmac("sha256", webhookSecret).update(`msg_${uid}.${ts}.${body}`).digest("base64");
      await handleSignupAnalyticsRequest(new Request("https://directory.test/webhooks/clerk", {
        method: "POST",
        headers: { "svix-id": `msg_${uid}`, "svix-timestamp": ts, "svix-signature": `v1,${sig}` },
        body,
      }), harness.env as never);
    };
    seedAccount(harness, "user_banned_peer", { plan: "free", unverified_admitted_at: clock, included_milli: 500_000 });
    await sendSignup("user_banned_peer", clock - 60 * MINUTE);
    harness.insert("cloud_blocks", { user_id: "user_banned_peer", reason: "reseller_farm", created_at: clock - 30 * MINUTE });
    seedAccount(harness, "user_repeat_after_ban", { plan: "free", unverified_admitted_at: clock, included_milli: 500_000 });
    await sendSignup("user_repeat_after_ban", clock);
    expect(harness.row("select free_github_hold, included_milli from cloud_accounts where user_id = 'user_repeat_after_ban'")).toEqual({ free_github_hold: "no_github", included_milli: 0 });
  });

  it("rejects UA/OS contradictions while allowing iPadOS Safari, enforces solo datacenter zero-fill and tighter unverified zero-fill caps, and isolates Free Models fill recovery", async () => {
    const { isScriptedAdClient } = await import("../src/cloud/gravity");
    const makeReq = (ua: string) => new Request("https://directory.test/cloud/free-models/seen", { headers: { "user-agent": ua } });

    // Contradictory wire UA vs declared device.os, bare Mozilla/5.0 (wire or device), and spoofed desktop DAEX-iOS are refused.
    expect(isScriptedAdClient(makeReq("Mozilla/5.0"), { type: "desktop", os: "windows", ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158.0.0.0" })).toBe("script_wire_ua");
    expect(isScriptedAdClient(makeReq("node"), { type: "desktop", os: "windows", ua: "Mozilla/5.0" })).toBe("script_device_ua");
    expect(isScriptedAdClient(makeReq("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158.0.0.0"), { type: "mobile", os: "ios", ua: "DAEX-iOS/1.2" })).toBe("ua_os_mismatch");
    expect(isScriptedAdClient(makeReq("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/158.0.0.0"), { type: "desktop", os: "windows", ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158.0.0.0" })).toBe("ua_os_mismatch");
    expect(isScriptedAdClient(makeReq("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/158.0.0.0"), { type: "mobile", os: "ios", ua: "DAEX-iOS/1.2" })).toBe("spoofed_ios_app_ua");
    // Legitimate iPadOS Safari (`Macintosh` wire UA with `os: "ios"`) and real desktop browser pass cleanly.
    expect(isScriptedAdClient(makeReq("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/604.1"), { type: "mobile", os: "ios", ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" })).toBeNull();
    expect(isScriptedAdClient(makeReq("Mozilla/5.0 (Windows NT 10.0; Win64; x64) ade-desktop/1.2.162 Chrome/152.0.0.0"), { type: "desktop", os: "windows", ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) ade-desktop/1.2.162" })).toBeNull();

    // Unverified Free account on a pure datacenter viewer is required to connect GitHub after 5 straight zero-fill ad requests.
    setting("free_github_gate", "open");
    harness.exec("update cloud_accounts set plan = 'free', unverified_admitted_at = ? where user_id = ?", clock, OWNER);
    harness.exec("update cloud_free_model_viewers set datacenter = 1 where user_id = ? and chat_id = 'chat-1'", OWNER);
    harness.insert("cloud_free_model_meters", {
      user_id: OWNER, calls: 0, input_tokens: 0, own_key_micros: 0, no_fill_streak: DATACENTER_UNVERIFIED_ZERO_FILL_STREAK, card_at: clock, since_at: clock, updated_at: clock,
    });
    const dcZeroFill = await chat();
    expect([dcZeroFill.status, ((await dcZeroFill.json()) as { error: Row }).error.code]).toEqual([403, "free_models_connect_github"]);

    // On a residential viewer (`datacenter = 0`), sustained zero-fill (`no_fill_streak >= 25`) caps unverified Free accounts at 40 Gravity calls/day.
    harness.exec("update cloud_free_model_viewers set datacenter = 0 where user_id = ? and chat_id = 'chat-1'", OWNER);
    harness.exec("update cloud_free_model_meters set no_fill_streak = ? where user_id = ?", GRAVITY_NO_FILL_PAUSE_STREAK, OWNER);
    harness.exec("insert or replace into cloud_sponsored_days (day, user_id, kind, count) values (?, ?, 'fm_gravity', ?)", day, OWNER, GRAVITY_ZERO_FILL_UNVERIFIED_DAILY_CALLS);
    const unvZeroFill = await chat();
    expect([unvZeroFill.status, ((await unvZeroFill.json()) as { error: Row }).error.code]).toEqual([403, "free_models_no_ads"]);

    // Server-side `askFreeModelCoverage` `no_fill` increments `no_fill_streak` when the client never asked for a card (`card_at == null`).
    harness.exec("update cloud_free_model_meters set no_fill_streak = 0, card_at = null, calls = 0 where user_id = ?", OWNER);
    harness.exec("delete from cloud_sponsored_days where kind = 'fm_gravity'");
    adsMode = "none";
    inferenceReply = () => Response.json({ error: { code: "gravity_turn_uncovered", message: "uncovered" } }, { status: 403 });
    await chat();
    expect(harness.row("select no_fill_streak from cloud_free_model_meters where user_id = ?", OWNER)).toEqual({ no_fill_streak: 1 });

    // A real ad on a non-Free-Models cloud chat does NOT clear the Free Models `no_fill_streak`,
    // whereas a real ad on a Free Models chat resets `no_fill_streak` to 0 immediately.
    Object.assign(harness.env, { GRAVITY_ADS: "all", PRICING_V3: "all" });
    setting("gravity_ads", "all");
    setting("pricing_v3", "all");
    seedComputer(harness, { status: "running", awake_since: clock });
    harness.insert("cloud_sponsored_consent", {
      user_id: OWNER, consent: "granted", email_hash: "e".repeat(64), decided_at: clock, source: "answer", country: "US", gpc: 0, notice_seen_at: clock,
    });
    harness.insert("cloud_chat_copies", {
      user_id: OWNER, machine_key: "mk-1", chat_id: "chat-non-fm", instance_id: INSTANCE, r2_key: "chats/non-fm", updated_at: clock,
    });
    harness.exec("update cloud_free_model_meters set no_fill_streak = 6, card_at = ? where user_id = ?", clock, OWNER);
    adsMode = "fill";
    const nonFmFill = await (await askAd("turn-non-fm-fill", { chatId: "chat-non-fm", instanceId: INSTANCE })).json() as { ad: Row | null };
    expect(nonFmFill.ad).toMatchObject({ brand: "Neon" });
    expect(harness.row("select no_fill_streak from cloud_free_model_meters where user_id = ?", OWNER)).toEqual({ no_fill_streak: 6 });
    const fmFill = await (await askAd("turn-fm-fill", { chatId: "chat-1", instanceId: null })).json() as { ad: Row | null };
    expect(fmFill.ad).toMatchObject({ brand: "Neon" });
    expect(harness.row("select no_fill_streak from cloud_free_model_meters where user_id = ?", OWNER)).toEqual({ no_fill_streak: 0 });
  });

  it("enforces free_github_hold under open gate, cuts off datacenter zero-fill Small ad windows with fill recovery, and holds 3+ account Free referral rings while paying roommates", async () => {
    Object.assign(harness.env, { GRAVITY_ADS: "all", PRICING_V3: "all", CLOUD_CHAT_MASTER_KEY: "test-master-key" });
    setting("gravity_ads", "all");
    setting("pricing_v3", "all");
    setting("free_github_gate", "open");
    setting("template_version", "ade@3");

    // 1. Active `free_github_hold` (`github_used` / `github_too_new`) is enforced under `free_github_gate = 'open'`
    // even with referral `earned_milli = 200_000`, and a refused manual wake must NOT advance `last_active_at`.
    harness.exec("update cloud_accounts set plan = 'free', free_github_hold = 'github_used', included_milli = 0, earned_granted_milli = 200000 where user_id = ?", OWNER);
    seedComputer(harness, { instance_id: INSTANCE, status: "sleeping", awake_since: null, last_active_at: clock - DAY, multiplier_milli: 500 });
    provide(harness, INSTANCE, "sleeping");
    harness.insert("cloud_sponsored_consent", {
      user_id: OWNER, consent: "granted", email_hash: "e".repeat(64), decided_at: clock, source: "answer", country: "US", gpc: 0, notice_seen_at: clock,
    });
    harness.insert("cloud_chat_copies", {
      user_id: OWNER, machine_key: "mk-1", chat_id: "chat-vm", instance_id: INSTANCE, r2_key: "chats/vm", updated_at: clock,
    });
    const heldCreate = await harness.send(OWNER, "POST", "/cloud/instances", { type: "default", resources: { cpu: 2, memory: 4 } });
    expect([heldCreate.status, ((await heldCreate.json()) as { error: Row }).error.code]).toEqual([403, "free_github_hold"]);
    const heldWake = await harness.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/start`, { wakeReason: "manual_wake" });
    expect([heldWake.status, ((await heldWake.json()) as { error: Row }).error.code]).toEqual([403, "free_github_hold"]);
    expect(harness.row("select last_active_at from cloud_computers where instance_id = ?", INSTANCE).last_active_at).toBe(clock - DAY);
    const heldSent = await harness.send(OWNER, "POST", "/cloud/sponsored/sent", { instanceId: INSTANCE, chatId: "chat-vm", messageId: "m-held-1" }, {
      "cf-connecting-ip": PERSON_IP, [CLOUD_PRICING_HEADER]: CLOUD_PRICING_VERSION,
    });
    expect(await heldSent.json()).toEqual({ counted: false, reason: "ads_off" });

    // 2. GitHub-verified Free account on a pure VPS/datacenter ASN (`Akamai Connected Cloud` / Linode) loses `0 credits/hr`
    // ad-price proofs after 5 consecutive 24h `no_fill` turns (and does NOT clear `cloud_timer_idle`), then recovers immediately
    // once a real live Gravity ad fills.
    harness.exec("update cloud_accounts set free_github_hold = null, included_milli = 50000 where user_id = ?", OWNER);
    harness.insert("cloud_free_github_claims", { github_user_id: 999111, user_id: OWNER, claimed_at: clock - 40 * DAY });
    harness.exec("update cloud_computers set status = 'running', awake_since = ? where instance_id = ?", clock, INSTANCE);
    harness.insert("cloud_timer_idle", { instance_id: INSTANCE, user_id: OWNER, idle_since: clock - 2 * DAY, woke_at: clock - MINUTE });
    for (let i = 0; i < DATACENTER_AD_PRICE_ZERO_FILL; i += 1) {
      harness.insert("cloud_sponsored_turns", {
        user_id: OWNER, chat_id: "chat-vm", turn_id: `dc-nf-${i}`, ad_json: null, reason: "no_fill", created_at: clock - (50 - i) * MINUTE,
      });
    }
    // Neutral `#end:` markers, `limit` rows, partner failures, and `test: true` cards after those 5 misses
    // must NOT displace the 5 qualifying `no_fill` rows out of `adPriceZeroFillReason`.
    for (let i = 0; i < 35; i += 1) {
      harness.insert("cloud_sponsored_turns", {
        user_id: OWNER,
        chat_id: "chat-vm",
        turn_id: i % 4 === 0 ? `#end:t-${i}` : `neutral-${i}`,
        ad_json: i % 4 === 3 ? JSON.stringify({ brand: "Test", test: true }) : null,
        reason: i % 4 === 0 ? null : i % 4 === 1 ? "limit" : i % 4 === 2 ? "partner_unavailable" : null,
        created_at: clock - (40 - i) * MINUTE,
      });
    }
    const dcReq = (path: string, body: Row, method = "POST", extraHeaders: Record<string, string> = {}) => {
      const req = new Request(`https://directory.test${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "cf-connecting-ip": "192.155.98.82",
          [CLOUD_PRICING_HEADER]: CLOUD_PRICING_VERSION,
          ...extraHeaders,
        },
        body: JSON.stringify(body),
      });
      Object.defineProperty(req, "cf", { value: { country: "US", regionCode: "TX", asn: 63949, asOrganization: "Akamai Connected Cloud" } });
      return handleCloudRequest(req, harness.env);
    };
    const dcSentRefused = await dcReq("/cloud/sponsored/sent", { instanceId: INSTANCE, chatId: "chat-vm", messageId: "m-dc-1" });
    expect(await dcSentRefused.json()).toEqual({ counted: false, reason: "no_ads_here" });
    // Legacy (`!knowsPricingV3`) consent PUT under zero-fill must NOT advance `looked_at`.
    harness.exec("update cloud_sponsored_consent set looked_at = null where user_id = ?", OWNER);
    const legacyConsentReq = new Request("https://directory.test/cloud/sponsored/consent", {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "cf-connecting-ip": "192.155.98.82" },
      body: JSON.stringify({ consent: "granted", confirmed: true }),
    });
    Object.defineProperty(legacyConsentReq, "cf", { value: { country: "US", regionCode: "TX", asn: 63949, asOrganization: "Akamai Connected Cloud" } });
    expect((await handleCloudRequest(legacyConsentReq, harness.env)).status).toBe(200);
    expect(harness.row("select looked_at from cloud_sponsored_consent where user_id = ?", OWNER).looked_at).toBeNull();
    // `timerIdle` stays intact (automated VPS zero-fill proof never resets idle cleanup) and IP was recorded in `cloud_free_ip_accounts`.
    expect(harness.rows("select instance_id from cloud_timer_idle where instance_id = ?", INSTANCE)).toHaveLength(1);
    expect(harness.rows("select user_id from cloud_free_ip_accounts where user_id = ?", OWNER)).toHaveLength(1);
    // Real live Gravity fill recovers ad-price proofs immediately on the next message.
    harness.insert("cloud_sponsored_turns", {
      user_id: OWNER, chat_id: "chat-vm", turn_id: "dc-real-fill", ad_json: JSON.stringify({ brand: "Neon", test: false }), reason: null, created_at: clock,
    });
    const dcSentRecovered = await dcReq("/cloud/sponsored/sent", { instanceId: INSTANCE, chatId: "chat-vm", messageId: "m-dc-2" });
    expect(await dcSentRecovered.json()).toEqual({ counted: true });
    expect(harness.rows("select instance_id from cloud_timer_idle where instance_id = ?", INSTANCE)).toEqual([]);

    // 3. GitHub-verified Free referral ring (>= 3 Free accounts on one IP in `cloud_free_ip_accounts` / `cloud_signup_ips.signed_up_at`,
    // or routed-`/48` VPS viewer `datacenter = 2`) is held pending (`same_network = 1`), while 2 roommates sharing home Wi-Fi
    // (even with a 3rd Paid account on that IP) still get paid.
    const setupVerifiedFree = (uid: string, ghId: number) => {
      seedAccount(harness, uid, { plan: "free", included_milli: 50_000, earned_granted_milli: 0 });
      harness.insert("cloud_free_github_claims", { github_user_id: ghId, user_id: uid, claimed_at: clock - 40 * DAY });
    };
    setupVerifiedFree("user_roommate_a", 8001);
    setupVerifiedFree("user_roommate_b", 8002);
    seedAccount(harness, "user_roommate_paid", { plan: "paid", stripe_status: "active", included_milli: 100_000, earned_granted_milli: 0 });
    harness.insert("cloud_signup_ips", { user_id: "user_roommate_a", ip_hash: "home_wifi_hash", signed_up_at: clock - DAY });
    harness.insert("cloud_signup_ips", { user_id: "user_roommate_b", ip_hash: "home_wifi_hash", signed_up_at: clock - DAY });
    harness.insert("cloud_signup_ips", { user_id: "user_roommate_paid", ip_hash: "home_wifi_hash", signed_up_at: clock - DAY });
    harness.insert("cloud_referrals", { friend_user_id: "user_roommate_b", referrer_user_id: "user_roommate_a", entered_at: clock - MINUTE, state: "pending", same_network: 0 });
    expect(await rewardReferralIfDue(harness.env, "user_roommate_b", { now: clock, waitUntil: undefined })).toBe("rewarded");

    setupVerifiedFree("user_vps48_a", 8101);
    setupVerifiedFree("user_vps48_b", 8102);
    harness.insert("cloud_signup_ips", { user_id: "user_vps48_a", ip_hash: "vps48_hash", signed_up_at: clock - DAY });
    harness.insert("cloud_signup_ips", { user_id: "user_vps48_b", ip_hash: "vps48_hash", signed_up_at: clock - DAY });
    harness.insert("cloud_free_model_viewers", { user_id: "user_vps48_b", chat_id: "c-vps", ip: "2a01:4f8::1", datacenter: 2, seen_at: clock - MINUTE });
    harness.insert("cloud_referrals", { friend_user_id: "user_vps48_b", referrer_user_id: "user_vps48_a", entered_at: clock - MINUTE, state: "pending", same_network: 0 });
    expect(await rewardReferralIfDue(harness.env, "user_vps48_b", { now: clock, waitUntil: undefined })).toBe("none");
    expect(harness.row("select state, same_network from cloud_referrals where friend_user_id = 'user_vps48_b'")).toEqual({ state: "pending", same_network: 1 });

    setupVerifiedFree("user_farm_1", 9001);
    setupVerifiedFree("user_farm_2", 9002);
    setupVerifiedFree("user_farm_3", 9003);
    for (const uid of ["user_farm_1", "user_farm_2", "user_farm_3"]) {
      harness.insert("cloud_signup_ips", { user_id: uid, ip_hash: "farm_ip_hash", signed_up_at: clock - DAY });
    }
    harness.insert("cloud_referrals", { friend_user_id: "user_farm_2", referrer_user_id: "user_farm_1", entered_at: clock - MINUTE, state: "pending", same_network: 0 });
    expect(await rewardReferralIfDue(harness.env, "user_farm_2", { now: clock, waitUntil: undefined })).toBe("none");
    expect(harness.row("select state, same_network from cloud_referrals where friend_user_id = 'user_farm_2'")).toEqual({ state: "pending", same_network: 1 });
  });
});
