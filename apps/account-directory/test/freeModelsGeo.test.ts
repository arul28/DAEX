import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOUD_FREE_MODELS_TERMS_VERSION, CLOUD_KNOWN_FREE_MODELS_QUERY, CLOUD_MODELS_FREE_QUERY, CLOUD_PATHS, type CloudAccountState, type CloudModelCatalog } from "../src/cloud/contract";
import { FREE_MODELS_UNASKED_VERSION } from "../src/cloud/freeModelsConsent";
import type { GravityEnv } from "../src/cloud/gravity";
import { handleCloudRequest } from "../src/cloud/routes";
import { ISSUER, jwksEndpoint, mintToken, OAUTH_CLIENT_ID } from "./jwks";
import { sqliteD1 } from "./sqliteD1";

const sentryMessage = vi.hoisted(() => vi.fn());
vi.mock("@sentry/cloudflare", () => ({
  captureMessage: sentryMessage,
  captureException: vi.fn(),
}));

const NOW = Date.UTC(2026, 11, 16, 14, 0, 0);
const KEY = "gr_inf_key";
const OWNER = "user_free_geo";
const PERSON_IP = "198.51.100.42";
const MACHINE_IP = "203.0.113.9";
const DEVICE = { type: "desktop", os: "macos" };
const ALL_MODELS = [
  "glm-5.3-flash",
  "deepseek-v4.1-flash-1214",
  "deepseek-v4.1-flash",
  "muse-ember-1.1",
  "minimax-m3.1-flash",
  "gpt-6-luna",
  "claude-haiku-5-5",
  "particle-1",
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
  let clerkUser: () => Response;

  const setSetting = (key: string, value: string) =>
    db.exec("insert or replace into cloud_settings (key, value, updated_at) values (?, ?, ?)", key, value, NOW);

  const sendAsPerson = (method: string, path: string, body?: Record<string, unknown>, cf: Record<string, unknown> = { country: "GB" }, headers: Record<string, string> = {}) => {
    const req = new Request(`https://directory.test${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "cf-connecting-ip": PERSON_IP,
        "user-agent": "ADE/1",
        ...headers,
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
    clerkUser = () => Response.json({ id: OWNER, primary_email_address_id: "em_1", email_addresses: [{ id: "em_1", email_address: "Person@Example.com" }] });
    const innerFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("https://inference.trygravity.ai/")) {
        inferenceCalls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return gravity();
      }
      if (url.startsWith("https://api.clerk.com/v1/users/")) return clerkUser();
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
      GRAVITY_INFERENCE_KEY: KEY,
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

  const watch = (country = "US") => {
    db.exec(
      "insert into cloud_free_model_consent (user_id, consent, email_hash, decided_at, country, terms_version) values (?, 'granted', ?, ?, ?, ?)",
      OWNER, "e".repeat(64), NOW, country, CLOUD_FREE_MODELS_TERMS_VERSION,
    );
    db.exec(
      "insert into cloud_free_model_viewers (user_id, chat_id, ip, ua, device_type, os, country, seen_at) values (?, ?, ?, 'ADE/1', 'desktop', 'macos', ?, ?)",
      OWNER, "chat-geo-1", PERSON_IP, country, NOW,
    );
  };
  const stateOf = async (country = "US") =>
    ((await (await sendAsPerson("GET", CLOUD_PATHS.account, undefined, { country })).json()) as CloudAccountState).freeModels!;
  const ids = (aliases: string[]) => aliases.map((alias) => `opencode/ade-free/${alias}`);
  const today = new Date(NOW).toISOString().slice(0, 10);
  const spend = (micros: number) => db.exec("insert or replace into cloud_free_model_spend (day, user_id, micros, calls) values (?, ?, ?, 1)", today, OWNER, micros);

  it("state exposes hosted coverage only where available, and revoking consent forgets all viewers", async () => {
    watch();
    setSetting("free_models_fallback", "off");
    const modelIds = ids(ALL_MODELS.slice(0, 3));
    expect(await stateOf()).toEqual({
      modelIds, noBarModelIds: modelIds, available: true, consent: "granted", format: "below_reply", test: false,
      usage: { leftPercent: 100, resetsAt: Date.UTC(2026, 11, 17) },
    });
    const outside = await stateOf("BR");
    expect(outside).toMatchObject({ available: false, reason: "country" });
    expect(outside.noBarModelIds).toBeUndefined();
    expect((await sendAsPerson("PUT", CLOUD_PATHS.freeModelsConsent, { consent: "declined" })).status).toBe(200);
    expect(db.rows("select consent, email_hash from cloud_free_model_consent where user_id = ?", OWNER)).toEqual([{ consent: "declined", email_hash: null }]);
    expect(db.rows("select * from cloud_free_model_viewers")).toEqual([]);
    expect((await stateOf()).consent).toBe("declined");
    expect(await errorCode(await chat())).toBe("free_models_consent");
    delete env.GRAVITY_INFERENCE_KEY;
    expect(await stateOf()).toBeUndefined();
    expect(inferenceCalls).toEqual([]);
  });

  it.each<[string, number, Record<string, string>, number, string]>([
    ["Gravity's retry-safe busy answer stays a 429", 429, { code: "provider_rate_limited", message: "busy" }, 429, "provider_rate_limited"],
    ["the person's limit at Gravity is a 4xx OpenCode doesn't retry", 429, { code: "rate_limit_error", message: "limit" }, 403, "free_models_limit"],
    ["a context too long becomes OpenAI's code, for OpenCode to compact", 400, { code: "context_length_exceeded", message: "prompt is too long" }, 400, "context_length_exceeded"],
    ["a refused key is unavailable, with nothing of Gravity's words", 401, { code: "invalid_api_key", message: `Invalid key ${KEY}` }, 424, "free_models_unavailable"],
    ["a provider name in a parameter error stays private", 400, { code: "bad_parameter", message: "Gravity declined this schema" }, 400, "free_models_unavailable"],
    ["Gravity failing is unavailable, never a 5xx", 503, { code: "upstream_error", message: "down" }, 424, "free_models_unavailable"],
  ])("%s", async (_label, gravityStatus, error, status, code) => {
    watch();
    setSetting("free_models_fallback", "off");
    gravity = () => Response.json({ error }, { status: gravityStatus });
    const response = await chat();
    const text = await response.text();
    expect([response.status, (JSON.parse(text) as { error: { code: string } }).error.code]).toEqual([status, code]);
    expect(text).not.toContain(KEY);
    expect(text).not.toMatch(/Gravity|OpenRouter/i);
  });

  it.each([180_000, 190_000])("waits through slow start and falls back only at the deadline (%i ms)", async (delay) => {
    watch();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      gravity = () => new Response(new ReadableStream({
        pull(controller) {
          vi.advanceTimersByTime(delay);
          if (delay === 190_000) return new Promise<void>(() => undefined);
          controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          controller.close();
        },
      }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } });
      const res = await chat();
      await res.text();
      expect([res.status, inferenceCalls.length, openRouterCalls.length]).toEqual([200, 1, delay === 180_000 ? 0 : 1]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["GB", "AU"])("routes %s directly to hosted inference even with fallback disabled", async (country) => {
    watch(country);
    setSetting("free_models_fallback", "off");
    gravity = openRouterStream;
    expect((await stateOf(country)).noBarModelIds).toEqual(ids(ALL_MODELS.slice(0, 3)));
    const res = await chat();
    await res.text();
    expect([res.status, inferenceCalls.length, openRouterCalls.length]).toEqual([200, 1, 0]);
  });

  it("enforces Free, paid and gifted plans on both inference routes while keeping upgrade descriptors", async () => {
    watch();
    const aliases = async () => ((await (await sendAsPerson("GET", CLOUD_PATHS.freeModelsModels)).json()) as { data: { id: string }[] }).data.map((m) => m.id);
    const paidOnly = ALL_MODELS.slice(-3);
    spend(3_000_000);
    expect(await stateOf()).toMatchObject({ modelIds: ids(ALL_MODELS), usage: { leftPercent: 50 } });
    expect((await stateOf()).upgradeModelIds).toBeUndefined();
    expect(await aliases()).toEqual(ALL_MODELS);
    db.exec("update cloud_accounts set stripe_status = 'past_due', free_github_exempt = 1");
    expect(await stateOf()).toMatchObject({ modelIds: ids(ALL_MODELS.slice(0, -3)), upgradeModelIds: ids(paidOnly), usage: { leftPercent: 0 } });
    expect(await aliases()).toEqual(ALL_MODELS.slice(0, -3));
    const catalog = await sendAsPerson("GET", "/cloud/models?freeModels=1&knownFreeModels=" + ALL_MODELS.join(","));
    const { providers } = await catalog.json() as { providers: { models: { id: string }[] }[] };
    expect(providers.flatMap((p) => p.models.map((m) => m.id))).toEqual(expect.arrayContaining(ids(paidOnly)));
    for (const model of ids(paidOnly)) {
      const res = await chat({ model });
      expect([res.status, await errorCode(res)]).toEqual([403, "free_models_plan_required"]);
    }
    expect(openRouterCalls).toHaveLength(0);
    db.exec("update cloud_accounts set comp_plan = 'plus'");
    expect((await stateOf()).usage?.leftPercent).toBe(50);
    const restored = await chat({ model: "particle-1" });
    await restored.text();
    expect([restored.status, openRouterCalls.length]).toEqual([200, 1]);
  });

  it("an empty bar allows only zero-weight hosted calls until the hosted cap, never paid fallback", async () => {
    watch();
    spend(6_000_000);
    expect((await stateOf()).noBarModelIds).toEqual(ids(ALL_MODELS.slice(0, 3)));
    const limited = await chat({ model: "muse-ember-1.1" });
    expect(limited.status).toBe(403);
    expect(await limited.json()).toMatchObject({ error: { code: "free_models_limit", message: expect.stringContaining("DeepSeek") } });
    gravity = () => new Response("{}", { status: 503 });
    expect((await chat()).status).toBe(424);
    db.exec("update cloud_sponsored_days set count = 2899 where user_id = ? and kind = 'fm_gravity'", OWNER);
    db.exec("update cloud_free_model_chats set fallback_since = ?", NOW);
    gravity = openRouterStream;
    const last = await chat();
    await last.text();
    expect(last.status).toBe(200);
    expect((await stateOf()).noBarModelIds).toBeUndefined();
    const exhausted = await chat();
    expect([exhausted.status, await errorCode(exhausted), inferenceCalls.length, openRouterCalls.length]).toEqual([403, "free_models_limit", 2, 0]);
  });

  it("Haiku compacts at 80K estimated tokens and reserves long-context rates for possible 100K+ inputs", async () => {
    watch();
    const haiku = (bytes: number) => chat({ model: "claude-haiku-5-5", messages: [{ role: "user", content: "a".repeat(bytes) }] });
    // $0.05 left covers either shorter call at standard prices, but not the 5x tier.
    db.exec("insert into cloud_free_model_spend (day, user_id, micros, calls) values (?, '*', 39950000, 1)", today);
    const tooLong = await haiku(240_000);
    expect([tooLong.status, await errorCode(tooLong), openRouterCalls.length, db.rows("select * from cloud_free_model_holds")])
      .toEqual([400, "context_length_exceeded", 0, []]);
    const expensive = await haiku(120_000);
    expect([expensive.status, await errorCode(expensive), openRouterCalls.length, db.rows("select * from cloud_free_model_holds")])
      .toEqual([403, "free_models_limit", 0, []]);
    const fits = await haiku(90_000);
    await fits.text();
    expect(fits.status).toBe(200);
    expect(openRouterCalls[0]).toMatchObject({ model: "anthropic/claude-haiku-5.5:floor", provider: { max_price: { prompt: 0.12, completion: 0.55 } } });
  });

  it("only a running turn slows in the background, without paying for fallback, and a fresh look restores speed", async () => {
    watch();
    gravity = openRouterStream;
    await (await chat()).text();
    db.exec("update cloud_free_model_viewers set seen_at = ?", NOW - 16 * 60_000);
    db.exec("update cloud_free_model_chats set fallback_since = ?", NOW);
    expect(await stateOf()).toMatchObject({ throttle: "slowed", throttleReason: "background" });
    for (let i = 0; i < 2; i++) expect((await chat()).status).toBe(200);
    const slowed = await chat();
    expect([slowed.status, slowed.headers.get("retry-after"), await errorCode(slowed), openRouterCalls.length]).toEqual([429, "60", "free_models_not_watched", 0]);
    db.exec("update cloud_free_model_viewers set seen_at = ?", NOW);
    expect((await stateOf()).throttle).toBeUndefined();
    expect((await chat()).status).toBe(200);
    for (const [seen, last] of [[181, 1], [16, 11]] as const) {
      db.exec("update cloud_free_model_viewers set seen_at = ?", NOW - seen * 60_000);
      db.exec("update cloud_free_model_chats set last_at = ?", NOW - last * 60_000);
      const refused = await chat();
      expect([refused.status, await errorCode(refused)]).toEqual([403, "free_models_not_watched"]);
    }
  });

  it("per-user and content restrictions never route to the paid key or contribute to an outage", async () => {
    watch();
    sentryMessage.mockClear();
    const cases: [number, string, Record<string, string>, number, string, string | null][] = [
      [429, "user_slowed", { "Retry-After": "123" }, 429, "free_models_limit", "123"],
      [429, "", { "X-Gravity-Limit": "user_slowed", "Retry-After": new Date(NOW + 72_000).toUTCString() }, 429, "free_models_limit", "72"],
      [429, "provider_rate_limited", { "X-Gravity-Limit": "user_slowed" }, 429, "free_models_limit", "60"],
      [429, "user_slowed", { "Retry-After": "0" }, 429, "free_models_limit", "1"],
      [429, "user_slowed", { "Retry-After": "3600" }, 429, "free_models_limit", "600"],
      [403, "gravity_user_suspended", {}, 403, "free_models_unavailable", null],
      [400, "gravity_content_policy", {}, 400, "free_models_unavailable", null],
    ];
    for (const [status, code, headers, expectedStatus, expectedCode, wait] of cases) {
      // Both account restrictions can arrive after a long diagnostic in valid JSON.
      const message = code === "gravity_user_suspended" || code === "user_slowed" ? "Gravity OpenRouter".repeat(300) : "Gravity OpenRouter";
      gravity = () => Response.json({ error: { message, code } }, { status, headers });
      const res = await chat();
      const error = ((await res.json()) as { error: { code: string; message: string } }).error;
      expect([res.status, error.code, res.headers.get("retry-after")]).toEqual([expectedStatus, expectedCode, wait]);
      expect(error.message).not.toMatch(/gravity|openrouter/i);
      if (code === "gravity_user_suspended") expect(error.message).toBe("Free model access is paused for your account. Please contact support.");
      if (status === 400) expect(error.message).toBe("We can't help with this request.");
    }
    expect([inferenceCalls.length, openRouterCalls.length]).toEqual([cases.length, 0]);
    expect(db.rows("select key from cloud_settings where key like 'free_models_gravity_%'")).toEqual([]);
    expect(sentryMessage).not.toHaveBeenCalled();
    setSetting("free_models_fallback", "off");
    gravity = () => new Response(null, { status: 429, headers: { "Retry-After": "21" } });
    const limited = await chat();
    expect([limited.status, limited.headers.get("retry-after")]).toEqual([429, "21"]);
  });

  const askAd = (turnId: string, options: Record<string, unknown> = {}) => sendAsPerson("POST", CLOUD_PATHS.sponsoredAd, {
    chatId: "chat-geo-1", turnId, device: DEVICE, messages: [{ role: "user", content: "hi" }], ...options,
  }, { country: "US", asn: 7922 });

  it("the blocker probe reaches the ad route without spending a request or changing any stored state", async () => {
    watch();
    const probe = await askAd("probe:adblock", { phase: "send" });
    expect([probe.status, await probe.json()]).toEqual([200, { ad: null, reason: "no_fill" }]);
    expect(db.writes).toEqual([]);
    expect(adCalls).toEqual([]);
  });

  it("keeps a first Send dismissal across reloads and credits only the computer verified at reply end", async () => {
    watch();
    env.PRICING_V3 = "all";
    setSetting("pricing_v3", "all");
    const instanceId = "computer-1";
    db.insert("cloud_computers", {
      user_id: OWNER, instance_id: instanceId, type: "default", cpu: 2, memory_gb: 4, disk_gb: 8, multiplier_milli: 1000,
      status: "running", status_changed_at: NOW, created_at: NOW,
    });
    const send = { instanceId, phase: "send", displayNow: true };
    expect(await (await askAd("first", send)).json()).toMatchObject({ ad: { brand: "Neon" } });
    expect(db.rows("select turn_id from cloud_ad_proofs where instance_id is not null or phone_id is not null")).toEqual([]);
    const hide = await sendAsPerson("POST", CLOUD_PATHS.sponsoredHide, { chatId: "chat-geo-1", turnId: "first" });
    expect(await hide.json()).toMatchObject({ counted: true });
    gravity = openRouterStream;
    await (await chat()).text();
    db.insert("cloud_chat_copies", { user_id: OWNER, machine_key: "mk-1", chat_id: "chat-geo-1", instance_id: instanceId, r2_key: "chat", updated_at: NOW });
    // Another placement reading a deferred Send row before the owner confirms must not write a targetless proof.
    expect(await (await askAd("first", { instanceId, device: { type: "mobile", os: "ios" } })).json()).toEqual({ ad: null, reason: "no_fill" });
    expect(db.rows("select turn_id from cloud_ad_proofs where turn_id = 'first'")).toEqual([]);
    for (const options of [send, { instanceId }, { instanceId }]) {
      expect(await (await askAd("first", options)).json()).toEqual({ ad: null, reason: "no_fill" });
    }
    expect(adCalls).toHaveLength(1);
    expect(db.rows("select instance_id from cloud_ad_proofs where turn_id = 'first'")).toEqual([{ instance_id: instanceId }]);
    expect(db.row("select fm_proof_at from cloud_ad_targets where target = ?", instanceId).fm_proof_at).toBe(NOW);

    // An unshown prefetched row cannot be hidden or mint Pricing v3 proof without claiming display ownership.
    expect(await (await askAd("prefetched-turn", { instanceId, phase: "prefetch" })).json()).toMatchObject({ ad: { brand: "Neon" } });
    const hideUnshown = await sendAsPerson("POST", CLOUD_PATHS.sponsoredHide, { chatId: "chat-geo-1", turnId: "prefetched-turn" });
    expect(await hideUnshown.json()).toMatchObject({ counted: false });
    db.exec("update cloud_sponsored_turns set hidden_at = ? where turn_id = 'prefetched-turn'", NOW);
    expect(await (await askAd("prefetched-turn", { instanceId })).json()).toEqual({ ad: null, reason: "no_fill" });
    expect(db.rows("select turn_id from cloud_ad_proofs where turn_id = 'prefetched-turn'")).toEqual([]);

    // A real Send mark that names a different machine must never be treated as missing.
    await askAd("second", send);
    expect(db.row("select instance_id from cloud_ad_proofs where turn_id = 'ask:second'").instance_id).toBe(instanceId);
    db.exec("update cloud_computers set instance_id = 'computer-2'");
    db.exec("update cloud_chat_copies set instance_id = 'computer-2'");
    await askAd("second", { instanceId: "computer-2" });
    expect(db.row("select instance_id from cloud_ad_proofs where turn_id = 'second'").instance_id).toBeNull();
  });

  it("ends timed card eligibility at reply end even with Pricing v3 off", async () => {
    watch();
    env.PRICING_V3 = "all";
    setSetting("pricing_v3", "off");
    const encoder = new TextEncoder();
    let emitChunk!: (chunk: string) => void;
    let finishStream!: () => void;
    gravity = () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`data: {"id":"g-1","choices":[{"index":0,"delta":{"content":"Hi"}}]}\n\n`));
        emitChunk = (chunk) => controller.enqueue(encoder.encode(chunk));
        finishStream = () => controller.close();
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } });
    const streamRes = await chat();
    const reader = streamRes.body!.getReader();
    await reader.read();
    const ask = async (phase?: string, turnId = "running") => (await askAd(turnId, { phase })).json();
    expect(await ask("send")).toMatchObject({ ad: { brand: "Neon" } });
    // Deployment-level `GRAVITY_CARDS` hard stop still blocks Free Models timed cards when unset or off.
    vi.mocked(Date.now).mockReturnValue(NOW + 20 * 60_000);
    expect(await ask("timed")).toEqual({ ad: null, reason: "off" });
    env.GRAVITY_CARDS = "all";
    expect(await ask("timed")).toMatchObject({ ad: { brand: "Neon" } });
    // Long hosted stream past 45 min refreshes this chat's `last_at` while chunks arrive.
    vi.mocked(Date.now).mockReturnValue(NOW + 50 * 60_000);
    emitChunk(`data: {"id":"g-1","choices":[{"index":0,"delta":{"content":" more"}}]}\n\n`);
    await reader.read();
    expect(await ask("timed")).toMatchObject({ ad: { brand: "Neon" } });
    emitChunk(`data: {"id":"g-1","choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20}}\n\ndata: [DONE]\n\n`);
    finishStream();
    while (!(await reader.read()).done) { /* drain stream */ }
    expect(await ask()).toMatchObject({ ad: { brand: "Neon" } });
    vi.mocked(Date.now).mockReturnValue(NOW + 70 * 60_000);
    expect(await ask("timed")).toEqual({ ad: null, reason: "no_turn" });
    // Another chat's open own-key hold must not keep an abandoned chat eligible past 45 min.
    expect(await ask("send", "abandoned")).toMatchObject({ ad: { brand: "Neon" } });
    db.insert("cloud_free_model_holds", { id: "hold-other-chat", user_id: OWNER, day: today, micros: 1000, created_at: NOW + 70 * 60_000, stopped_at: null });
    vi.mocked(Date.now).mockReturnValue(NOW + 125 * 60_000);
    expect(await ask("timed", "abandoned")).toEqual({ ad: null, reason: "no_turn" });
    expect(adCalls).toHaveLength(4);
    expect(db.rows("select turn_id from cloud_ad_proofs where turn_id not like 'fmr:%'")).toEqual([]);
  });

  it("reports invalid viewer IP forwarding as a server failure", async () => {
    // The isolate reports each failure event once per hour. Use a fresh window after the refused-key cases.
    const later = NOW + 3_600_001;
    vi.mocked(Date.now).mockReturnValue(later);
    watch();
    db.exec("update cloud_free_model_viewers set seen_at = ?", later);
    sentryMessage.mockClear();
    gravity = () => Response.json({ error: { code: "invalid_user_ip" } }, { status: 400 });
    const invalidIp = await chat();
    expect([invalidIp.status, await errorCode(invalidIp)]).toEqual([424, "free_models_unavailable"]);
    expect(sentryMessage).toHaveBeenCalledWith("cloud.free_models.gravity_refused", expect.objectContaining({
      tags: expect.objectContaining({ failure_code: "invalid_user_ip" }),
    }));
  });

  it("Gravity down three calls in a row: for a minute every chat goes to OpenRouter without waiting on Gravity, and Sentry hears of the outage once", async () => {
    sentryMessage.mockClear();
    watch();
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
    expect(sentryMessage).not.toHaveBeenCalled();
    // Back up: an answer ends the streak, so two later failures pause nothing.
    gravity = openRouterStream;
    expect(await at(124)).toEqual([200, 5, 7]);
    gravity = () => new Response("{}", { status: 502 });
    expect([await at(125), await at(126)]).toEqual([[200, 6, 8], [200, 7, 9]]);
    // Five failures within five minutes are an outage; the sixth is the same one.
    expect(sentryMessage.mock.calls).toEqual([["cloud.free_models.gravity_refused", expect.objectContaining({
      tags: expect.objectContaining({ failure_code: "http_502", provider: "gravity" }),
    })]]);
  });

  it("a narrower inference override sends GB and AU strictly via OpenRouter and serves Gravity ads to reset the meter", async () => {
    env.GRAVITY_INFERENCE_COUNTRIES = "US,CA";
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
      expect(state?.noBarModelIds).toBeUndefined();
      expect(state?.modelIds.map((id) => id.split("/").pop())).toEqual(ALL_MODELS);

      const consented = await sendAsPerson("PUT", CLOUD_PATHS.freeModelsConsent, { consent: "granted", termsVersion: CLOUD_FREE_MODELS_TERMS_VERSION }, { country });
      expect(consented.status).toBe(200);
      db.exec("update cloud_free_model_consent set email_hash = ? where user_id = ?", "e".repeat(64), OWNER);
      db.exec(
        "insert into cloud_free_model_viewers (user_id, chat_id, ip, ua, device_type, os, country, seen_at) values (?, ?, ?, 'ADE/1', 'desktop', 'macos', ?, ?)",
        OWNER, "chat-geo-1", PERSON_IP, country, NOW,
      );

      for (const alias of ALL_MODELS) {
        const res = await chat({ model: `ade-free/${alias}` });
        expect([country, alias, res.status]).toEqual([country, alias, 200]);
        await res.text();
      }
      expect([country, inferenceCalls.length, openRouterCalls.length]).toEqual([country, 0, ALL_MODELS.length]);
      expect(db.rows("select calls from cloud_free_model_meters where user_id = ?", OWNER)[0]?.calls).toBe(ALL_MODELS.length);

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
    env.GRAVITY_INFERENCE_COUNTRIES = "US,CA";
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
    env.GRAVITY_INFERENCE_COUNTRIES = "US,CA";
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

  it("clears noBarModelIds on forced fallback, withholds own-key models on v1 consent in /cloud/models, and isolates launch:* from unrelated cloud chats", async () => {
    db.exec("update cloud_accounts set plan = 'free' where user_id = ?", OWNER);
    db.exec(
      "insert into cloud_free_model_consent (user_id, consent, email_hash, decided_at, country, terms_version) values (?, 'granted', ?, ?, 'US', 1)",
      OWNER, "e".repeat(64), NOW,
    );
    const v1ModelsRes = await sendAsPerson(
      "GET",
      `${CLOUD_PATHS.models}?${CLOUD_MODELS_FREE_QUERY}=1&${CLOUD_KNOWN_FREE_MODELS_QUERY}=${ALL_MODELS.join(",")}`,
      undefined,
      { country: "US" },
    );
    const v1Catalog = (await v1ModelsRes.json()) as CloudModelCatalog;
    const v1FreeIds = v1Catalog.providers.flatMap((p) => p.models.map((m) => m.id)).filter((id) => id.includes("ade-free/"));
    expect(v1FreeIds.some((id) => id.endsWith("/glm-5.3-flash"))).toBe(true);
    expect(v1FreeIds.some((id) => id.endsWith("/muse-ember-1.1") || id.endsWith("/gpt-6.2-sol"))).toBe(false);
    // OpenAI-compatible `/cloud/free-models/v1/models` also withholds own-key models under legacy v1 consent.
    const v1Aliases = ((await (await sendAsPerson("GET", CLOUD_PATHS.freeModelsModels, undefined, { country: "US" })).json()) as { data: { id: string }[] }).data.map((m) => m.id);
    expect(v1Aliases).toEqual(["glm-5.3-flash", "deepseek-v4.1-flash-1214", "deepseek-v4.1-flash"]);

    db.exec("update cloud_free_model_consent set terms_version = ? where user_id = ?", CLOUD_FREE_MODELS_TERMS_VERSION, OWNER);
    env.FREE_MODELS_FALLBACK = "only";
    setSetting("free_models_fallback", "only");
    const forced = ((await (await sendAsPerson("GET", CLOUD_PATHS.account, undefined, { country: "US" })).json()) as CloudAccountState).freeModels;
    expect(forced?.noBarModelIds ?? []).toEqual([]);
    // Empty bar under forced fallback agrees with empty `noBarModelIds`: hosted calls are refused too.
    db.exec(
      "insert into cloud_free_model_viewers (user_id, chat_id, ip, ua, device_type, os, country, seen_at) values (?, 'chat-geo-1', ?, 'ADE/1', 'desktop', 'macos', 'US', ?)",
      OWNER, PERSON_IP, NOW,
    );
    db.exec("insert or replace into cloud_free_model_spend (day, user_id, micros, calls) values (?, ?, ?, 1)", new Date(NOW).toISOString().slice(0, 10), OWNER, 3_000_000);
    const forcedRefused = await chat();
    expect([forcedRefused.status, await errorCode(forcedRefused), inferenceCalls.length, openRouterCalls.length]).toEqual([403, "free_models_limit", 0, 0]);

    // A pending Free Models launch must never hijack an unrelated cloud chat's Send ad — neither on another computer nor on the same computer.
    db.exec(
      "insert into cloud_free_model_viewers (user_id, chat_id, ip, ua, device_type, os, country, seen_at) values (?, 'launch:launch-free-1', ?, 'ADE/1', 'desktop', 'macos', 'US', ?)",
      OWNER, PERSON_IP, NOW,
    );
    db.exec(
      "insert into cloud_launches (launch_id, user_id, state, instance_id, created_at, updated_at, expires_at) values ('launch-free-1', ?, 'running', 'inst-free-1', ?, ?, ?)",
      OWNER, NOW, NOW, NOW + 3_600_000,
    );
    db.exec(
      "insert into cloud_computers (instance_id, user_id, machine_key, name, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at) values ('inst-other-1', ?, 'mk-other-1', 'Other', 'box', 2, 4, 20, 1000, 'running', ?, ?), ('inst-free-1', ?, 'mk-free-1', 'Free', 'box', 2, 4, 20, 1000, 'running', ?, ?)",
      OWNER, NOW, NOW, OWNER, NOW, NOW,
    );
    for (const [instanceId, chatId, turnId] of [
      ["inst-other-1", "chat-unrelated-1", "turn-unrelated-1"],
      ["inst-free-1", "chat-unrelated-same-box", "turn-unrelated-same-box"],
    ] as const) {
      const unrelated = await sendAsPerson("POST", CLOUD_PATHS.sponsoredAd, {
        instanceId,
        chatId,
        turnId,
        phase: "send",
        displayNow: true,
        messages: [{ role: "user", content: "hello" }],
        device: DEVICE,
      }, { country: "US" });
      const unrelatedBody = (await unrelated.json()) as { ad: unknown; reason?: string };
      // Went through the ordinary cloud path (`off`), never inheriting Free Models' `launch:*` stand-in.
      expect([unrelatedBody.ad, unrelatedBody.reason, adCalls.length]).toEqual([null, "off", 0]);
    }
  });

  describe("where they start on with nobody asked", () => {
    const TEXAS = { country: "US", regionCode: "TX" };
    const CALIFORNIA = { country: "US", regionCode: "CA" };
    const UK = { country: "GB" };
    const GPC = { "sec-gpc": "1" };
    const EMAIL_HASH = createHash("sha256").update("person@example.com").digest("hex");
    const answers = () => db.rows("select consent, email_hash, region, terms_version from cloud_free_model_consent where user_id = ?", OWNER);
    const shown = async (cf: Record<string, unknown>, headers?: Record<string, string>) =>
      ((await (await sendAsPerson("GET", CLOUD_PATHS.account, undefined, cf, headers)).json()) as CloudAccountState).freeModels!.consent;
    const seen = async (cf: Record<string, unknown>, headers?: Record<string, string>) =>
      ((await (await sendAsPerson("POST", CLOUD_PATHS.freeModelsSeen, { chatId: "chat-geo-1", device: DEVICE }, cf, headers)).json()) as { ok: boolean }).ok;
    const answer = (consent: "granted" | "declined", cf: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      sendAsPerson("PUT", CLOUD_PATHS.freeModelsConsent, { consent, termsVersion: CLOUD_FREE_MODELS_TERMS_VERSION, ...extra }, cf);

    beforeEach(() => {
      env.CLERK_SECRET_KEY = "sk_test_clerk";
      gravity = openRouterStream;
    });

    it("saves the yes at the first use, not at a read, and sends Gravity the account's hashed email", async () => {
      expect(await shown(TEXAS)).toBe("granted");
      expect(answers()).toEqual([]);
      // The email can't be read: nothing is saved, and the next look tries again.
      const reads = clerkUser;
      clerkUser = () => new Response("{}", { status: 500 });
      expect([await seen(TEXAS), answers()]).toEqual([false, []]);
      clerkUser = reads;
      expect(await seen(TEXAS)).toBe(true);
      expect(answers()).toEqual([{ consent: "granted", email_hash: EMAIL_HASH, region: "TX", terms_version: FREE_MODELS_UNASKED_VERSION }]);
      const res = await chat();
      await res.text();
      expect([res.status, inferenceCalls.length]).toEqual([200, 1]);
      expect(JSON.stringify(inferenceCalls[0])).toContain(EMAIL_HASH);
    });

    it.each<[string, Record<string, unknown>, Record<string, string>]>([
      ["California", CALIFORNIA, {}],
      ["an unknown US state", { country: "US" }, {}],
      ["the UK", UK, {}],
      ["Australia", { country: "AU" }, {}],
      ["a US browser with Global Privacy Control", TEXAS, GPC],
    ])("asks first in %s, and nothing runs before the answer", async (_label, cf, headers) => {
      expect(await shown(cf, headers)).toBeNull();
      expect(await seen(cf, headers)).toBe(false);
      expect(db.rows("select * from cloud_free_model_viewers")).toEqual([]);
      expect(await errorCode(await chat())).toBe("free_models_consent");
      expect(inferenceCalls).toEqual([]);
    });

    it("never starts over a no, and a yes nobody was asked for doesn't travel", async () => {
      expect(await seen(TEXAS)).toBe(true);
      for (const cf of [CALIFORNIA, UK]) {
        // The look from there ends the record made in Texas, so a chat still open stops too.
        expect(await seen(TEXAS)).toBe(true);
        expect([await shown(cf), await seen(cf)]).toEqual([null, false]);
        expect(db.rows("select * from cloud_free_model_viewers")).toEqual([]);
        expect((await chat()).status).toBe(403);
      }
      // Even a viewer record from there doesn't carry it.
      expect(await seen(TEXAS)).toBe(true);
      db.exec("update cloud_free_model_viewers set region = 'CA'");
      expect(await errorCode(await chat())).toBe("free_models_consent");
      expect(inferenceCalls).toEqual([]);
      // A thumbs up on a card already shown in the chat stays here from abroad, and after a no with other ads still on.
      Object.assign(env, { GRAVITY_ADS: "all" });
      setSetting("gravity_ads", "all");
      db.exec("insert or replace into cloud_free_model_chats (user_id, chat_id, first_at, last_at, requests) values (?, 'chat-geo-1', ?, ?, 1)", OWNER, NOW, NOW);
      db.exec("insert into cloud_sponsored_turns (user_id, chat_id, turn_id, ad_json, reason, created_at, format, placement_id, shown_by) values (?, 'chat-geo-1', 'turn-1', ?, 'prefetched:||1', ?, 'below_reply', 'p', '')",
        OWNER, JSON.stringify({ impUrl: "https://api.trygravity.ai/ack?p=1" }), NOW);
      const thumbsUp = async (cf: Record<string, unknown>) =>
        (await sendAsPerson("POST", "/cloud/sponsored/feedback", { chatId: "chat-geo-1", turnId: "turn-1", sentiment: "thumbs_up" }, cf)).json();
      expect((await answer("granted", TEXAS)).status).toBe(200);
      expect(await thumbsUp({ country: "DE" })).toEqual({ ok: true, recorded: false });
      expect((await answer("declined", TEXAS)).status).toBe(200);
      expect([await shown(TEXAS), await seen(TEXAS)]).toEqual(["declined", false]);
      expect(await thumbsUp(TEXAS)).toEqual({ ok: true, recorded: false });
      expect(answers()).toMatchObject([{ consent: "declined", email_hash: null, terms_version: CLOUD_FREE_MODELS_TERMS_VERSION }]);
    });

    it("the person's own yes wins over one saved unasked meanwhile, and a missing email is read at the next look", async () => {
      const reads = clerkUser;
      clerkUser = () => {
        // Another device's first use lands while the answer's email is read, and that read fails.
        db.exec("insert into cloud_free_model_consent (user_id, consent, email_hash, decided_at, country, region, gpc, terms_version) values (?, 'granted', 'other', 1, 'US', 'TX', 0, ?)", OWNER, FREE_MODELS_UNASKED_VERSION);
        return new Response("{}", { status: 500 });
      };
      expect((await answer("granted", CALIFORNIA)).status).toBe(200);
      expect(answers()).toEqual([{ consent: "granted", email_hash: null, region: "CA", terms_version: CLOUD_FREE_MODELS_TERMS_VERSION }]);
      clerkUser = reads;
      expect(await seen(CALIFORNIA)).toBe(true);
      expect(answers()).toMatchObject([{ consent: "granted", email_hash: EMAIL_HASH }]);
    });

    it("a no while a request is out stops what would follow it, whatever other ads allow", async () => {
      Object.assign(env, { GRAVITY_ADS: "all" });
      setSetting("gravity_ads", "all");
      const card = (phase: Record<string, unknown>) => sendAsPerson("POST", CLOUD_PATHS.sponsoredAd, {
        chatId: "chat-geo-1", turnId: "turn-1", freeModels: true, messages: [{ role: "user", content: "secret" }], device: DEVICE, ...phase,
      }, TEXAS).then((res) => res.json());
      expect(await seen(TEXAS)).toBe(true);
      expect(await card({ phase: "send", displayNow: true })).toMatchObject({ ad: { title: "Neon" } });
      expect(adCalls).toHaveLength(1);
      db.exec("update cloud_sponsored_turns set ad_json = ? where turn_id = 'turn-1'", JSON.stringify({ impUrl: "https://api.trygravity.ai/ack?p=1" }));
      // Gravity fails the chat's first call after the no: the message goes to no other provider.
      gravity = () => {
        db.exec("update cloud_free_model_consent set consent = 'declined', email_hash = null, terms_version = 1");
        db.exec("delete from cloud_free_model_viewers");
        return new Response("{}", { status: 500 });
      };
      expect(await errorCode(await chat())).toBe("free_models_consent");
      expect([inferenceCalls.length, openRouterCalls.length]).toEqual([1, 0]);
      // The no before any model call: no record says what the chat runs, only the app and the card's own row.
      db.exec("delete from cloud_free_model_chats");
      expect(await card({ turnId: "turn-2", phase: "send" })).toEqual({ ad: null, reason: "consent" });
      expect(await (await sendAsPerson("POST", "/cloud/sponsored/feedback", { chatId: "chat-geo-1", turnId: "turn-1", sentiment: "thumbs_up" }, TEXAS)).json()).toEqual({ ok: true, recorded: false });
      expect(adCalls).toHaveLength(1);
      // The same chat's ordinary card follows the ordinary answer.
      db.exec("update cloud_sponsored_turns set reason = null, feedback = null where turn_id = 'turn-1'");
      expect(await (await sendAsPerson("POST", "/cloud/sponsored/feedback", { chatId: "chat-geo-1", turnId: "turn-1", sentiment: "thumbs_up" }, TEXAS)).json()).toEqual({ ok: true, recorded: true });
    });

    it("Global Privacy Control on one device stops them starting on at the others, and the person is asked", async () => {
      expect(await shown(TEXAS, GPC)).toBeNull();
      expect([await shown(TEXAS), await seen(TEXAS)]).toEqual([null, false]);
      expect(answers()).toMatchObject([{ consent: "declined", email_hash: null, terms_version: FREE_MODELS_UNASKED_VERSION }]);
      // Their own yes still counts, there and in the UK.
      expect((await answer("granted", TEXAS)).status).toBe(200);
      expect([await shown(TEXAS), await seen(TEXAS), await shown(UK)]).toEqual(["granted", true, "granted"]);
    });

    it("a signal over a yes nobody was asked for clears its records", async () => {
      expect(await seen(TEXAS)).toBe(true);
      expect(await shown(TEXAS, GPC)).toBeNull();
      expect(db.rows("select * from cloud_free_model_viewers")).toEqual([]);
      expect(answers()).toMatchObject([{ consent: "declined", email_hash: null, terms_version: FREE_MODELS_UNASKED_VERSION }]);
      expect(await errorCode(await chat())).toBe("free_models_consent");
    });
  });
});
