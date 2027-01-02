import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOUD_FREE_MODELS_TERMS_VERSION, CLOUD_PRICING_HEADER, CLOUD_PRICING_VERSION } from "../src/cloud/contract";
import { askFreeModelCoverage } from "../src/cloud/gravity";
import { handleCloudRequest } from "../src/cloud/routes";
import { readCloudSettings } from "../src/cloud/settings";
import { pruneSponsored } from "../src/cloud/sponsoredReport";
import {
  buildCloudHarness, DAY, HOUR, INSTANCE, NOW, OWNER, seedAccount, seedComputer,
  type Harness, type Row,
} from "./cloudAccountHarness";
import { mintToken } from "./jwks";

describe("unshown saved-ad 55-minute expiry (Gravity 1-hour impression limit)", () => {
  const messages = [{ role: "user", content: "set up a database" }];
  const device = { type: "desktop", os: "macos", osVersion: "15.1", ua: "ADE/1.2.154" };
  let clock = NOW;
  let harness: Harness;
  let token: string;
  let fill = true;
  let gravityCalls = 0;

  const setting = (key: string, value: string) => harness.insert("cloud_settings", { key, value, updated_at: NOW - DAY });
  const request = (method: string, path: string, body?: Row) => {
    const req = new Request(`https://directory.test${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.7",
        [CLOUD_PRICING_HEADER]: CLOUD_PRICING_VERSION,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    Object.defineProperty(req, "cf", { value: { country: "US", regionCode: "TX", asn: 7922 } });
    return handleCloudRequest(req, harness.env);
  };
  const ask = async (body: Row) => (await request("POST", "/cloud/sponsored/ad", {
    instanceId: INSTANCE, chatId: "chat-1", turnId: "turn-1", device, messages, ...body,
  })).json() as Promise<{ ad: Row | null; reason?: string; key?: string }>;
  const sendAsk = (body: Row) => ask({ phase: "send", ...body });

  beforeEach(async () => {
    clock = NOW;
    fill = true;
    gravityCalls = 0;
    token = await mintToken({ sub: OWNER });
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    harness = buildCloudHarness({ getToken: () => token, getClock: () => clock });
    Object.assign(harness.env, { GRAVITY_API_KEY: "gravity-key", GRAVITY_ADS: "all", PRICING_V3: "all", GRAVITY_CARDS: "all" });
    harness.env.CLOUD_CHAT_MASTER_KEY = Buffer.alloc(32, 9).toString("base64");
    setting("gravity_ads", "all");
    setting("pricing_v3", "all");
    seedAccount(harness, OWNER);
    seedComputer(harness, { instance_id: INSTANCE });
    harness.insert("cloud_sponsored_consent", { user_id: OWNER, consent: "granted", email_hash: "e".repeat(64), decided_at: NOW - DAY, notice_seen_at: NOW - DAY });
    harness.insert("cloud_chat_copies", { user_id: OWNER, machine_key: "mk-1", chat_id: "chat-1", instance_id: INSTANCE, r2_key: "chats/1", updated_at: NOW });
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!/trygravity\./.test(url)) return inner(input as RequestInfo, init);
      gravityCalls += 1;
      const callNum = gravityCalls;
      if (!fill) return new Response(null, { status: 204 });
      return Response.json([{
        adText: `Serverless Postgres #${callNum}`,
        title: `Neon #${callNum}`,
        brandName: "Neon",
        clickUrl: `https://api.trygravity.ai/click/${callNum}`,
        impUrl: `https://api.trygravity.ai/imp/${callNum}`,
        url: "https://neon.tech",
      }]);
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reuses unshown prefetches under 55 minutes, refetches expired ones past 55 minutes, and keeps shown and no-fill rows for 24 hours", async () => {
    const t0 = clock;
    expect((await ask({ turnId: "t-fresh", phase: "prefetch" })).ad).toMatchObject({ brand: "Neon" });
    expect((await ask({ turnId: "t-stale", phase: "prefetch" })).ad).toMatchObject({ brand: "Neon" });
    harness.insert("cloud_chat_copies", { user_id: OWNER, machine_key: "mk-1", chat_id: "chat-latest", instance_id: INSTANCE, r2_key: "chats/l", updated_at: clock });
    expect((await ask({ chatId: "chat-latest", turnId: "latest", phase: "prefetch" })).ad).toMatchObject({ brand: "Neon" });
    fill = false;
    expect((await ask({ turnId: "t-nofill" })).ad).toBeNull();
    fill = true;
    expect((await ask({ turnId: "t-shown" })).ad).toMatchObject({ brand: "Neon" });
    const afterSeed = gravityCalls;

    // 50 minutes (< 55 min): unshown prefetch still hits D1 with zero new Gravity call and claims `shown_by`.
    clock = t0 + 50 * 60_000;
    expect((await ask({ turnId: "t-fresh" })).ad).toMatchObject({ brand: "Neon" });
    expect(gravityCalls).toBe(afterSeed);
    expect(harness.row("select shown_by from cloud_sponsored_turns where user_id = ? and turn_id = 't-fresh'", OWNER).shown_by).toBe("ade-desktop-below");

    // 56 minutes (> 55 min): expired unshown prefetch is discarded and replaced via a fresh Gravity call.
    clock = t0 + 56 * 60_000;
    expect((await ask({ turnId: "t-stale" })).ad).toMatchObject({ brand: "Neon", title: `Neon #${afterSeed + 1}` });
    expect(gravityCalls).toBe(afterSeed + 1);
    expect(harness.row("select shown_by, created_at from cloud_sponsored_turns where user_id = ? and turn_id = 't-stale'", OWNER))
      .toEqual({ shown_by: "ade-desktop-below", created_at: clock });

    // Expired `prefetch:latest` is not promoted on visible open and not reused by a fresh warm-up.
    expect((await ask({ chatId: "chat-latest", turnId: "t-after-expiry" })).ad).toMatchObject({ title: `Neon #${afterSeed + 2}` });
    expect(gravityCalls).toBe(afterSeed + 2);
    expect((await ask({ chatId: "chat-latest", turnId: "latest", phase: "prefetch" })).ad).toMatchObject({ title: `Neon #${afterSeed + 3}` });
    expect(gravityCalls).toBe(afterSeed + 3);
    expect(harness.row("select created_at, shown_by from cloud_sponsored_turns where user_id = ? and chat_id = 'chat-latest' and turn_id = 'prefetch:latest'", OWNER))
      .toEqual({ created_at: clock, shown_by: "" });

    // Past 2 hours: already-shown card and `no_fill` dedupe row are still preserved (zero new Gravity call).
    clock = t0 + 2 * HOUR;
    const beforeReload = gravityCalls;
    expect((await ask({ turnId: "t-shown" })).ad).toMatchObject({ brand: "Neon" });
    expect((await ask({ turnId: "t-nofill" })).ad).toBeNull();
    expect(gravityCalls).toBe(beforeReload);
  });

  it("coalesces concurrent visible opens after expiry onto one fresh Gravity call and lets askFreeModelCoverage replace expired prefetch:latest", async () => {
    expect((await ask({ turnId: "t-race", phase: "prefetch" })).ad).toMatchObject({ brand: "Neon" });
    harness.insert("cloud_chat_copies", { user_id: OWNER, machine_key: "mk-1", chat_id: "chat-cover", instance_id: INSTANCE, r2_key: "chats/c", updated_at: clock });
    expect((await ask({ chatId: "chat-cover", turnId: "latest", phase: "prefetch" })).ad).toMatchObject({ brand: "Neon" });

    clock += 56 * 60_000;
    const beforeRace = gravityCalls;
    const [r1, r2] = await Promise.all([ask({ turnId: "t-race" }), ask({ turnId: "t-race" })]);
    expect(gravityCalls).toBe(beforeRace + 1);
    expect([r1.ad?.brand ?? null, r2.ad?.brand ?? null]).toEqual(["Neon", "Neon"]);

    const beforeCover = gravityCalls;
    const settings = await readCloudSettings(harness.env);
    const covered = await askFreeModelCoverage(harness.env, {
      userId: OWNER,
      chatId: "chat-cover",
      watcher: { ip: "203.0.113.7", ua: "ADE/1.2.154", os: "macos", country: "US", tracking: null },
      emailHash: "e".repeat(64),
      text: "continue fixing the checkout bug",
      live: false,
      settings, stillYes: async () => true,
    }, clock);
    expect(covered).toBe(true);
    expect(gravityCalls).toBe(beforeCover + 1);
    expect(harness.row("select created_at, shown_by from cloud_sponsored_turns where user_id = ? and chat_id = 'chat-cover' and turn_id = 'prefetch:latest'", OWNER))
      .toEqual({ created_at: clock, shown_by: "" });
  });

  it("suppresses stale unshown legacy send ads past 55 minutes without re-asking Gravity and prunes only expired prefetches in pruneSponsored", async () => {
    const t0 = clock;
    expect((await sendAsk({ turnId: "t-send" })).ad).toMatchObject({ brand: "Neon" });
    expect((await ask({ turnId: "t-shown" })).ad).toMatchObject({ brand: "Neon" });
    harness.insert("cloud_chat_copies", { user_id: OWNER, machine_key: "mk-1", chat_id: "chat-prune", instance_id: INSTANCE, r2_key: "chats/p", updated_at: clock });
    expect((await ask({ chatId: "chat-prune", turnId: "latest", phase: "prefetch" })).ad).toMatchObject({ brand: "Neon" });
    fill = false;
    expect((await ask({ turnId: "t-nofill" })).ad).toBeNull();
    fill = true;
    const afterSeed = gravityCalls;

    clock = t0 + 56 * 60_000;
    expect((await ask({ turnId: "t-send" })).ad).toBeNull();
    expect(gravityCalls).toBe(afterSeed);
    expect(harness.rows("select turn_id from cloud_ad_proofs where user_id = ? and turn_id = 't-send'", OWNER)).toHaveLength(1);

    // Expired deferred-target Send card read by an incompatible placement (`inline`) preserves `shownElsewhere`
    // so the non-owning placement does not consume the turn's single billing proof before the owning surface reads it.
    Object.assign(harness.env, { GRAVITY_INFERENCE_KEY: "gr_inf_test", GRAVITY_INFERENCE: "all" });
    setting("gravity_inference", "testers");
    harness.insert("cloud_sponsored_testers", { user_id: OWNER, added_at: t0 });
    harness.insert("cloud_free_model_consent", { user_id: OWNER, consent: "granted", email_hash: "f".repeat(64), decided_at: t0, country: "US", terms_version: CLOUD_FREE_MODELS_TERMS_VERSION });
    harness.insert("cloud_free_model_chats", { user_id: OWNER, chat_id: "chat-fm-deferred", first_at: clock, last_at: clock, requests: 1 });
    harness.insert("cloud_chat_copies", { user_id: OWNER, machine_key: "mk-1", chat_id: "chat-fm-deferred", instance_id: INSTANCE, r2_key: "chats/fm", updated_at: clock });
    harness.insert("cloud_sponsored_turns", {
      user_id: OWNER, chat_id: "chat-fm-deferred", turn_id: "t-deferred-send",
      ad_json: JSON.stringify({ brand: "Neon", title: "Neon", body: "Postgres", clickUrl: "https://api.trygravity.ai/click/d", impUrl: "https://api.trygravity.ai/imp/d", url: "https://neon.tech" }),
      reason: "send_deferred_targets", created_at: t0, format: "below_reply", placement_id: "ade-desktop-below", shown_by: "", hidden_at: null,
    });
    expect(await ask({ chatId: "chat-fm-deferred", turnId: "t-deferred-send", format: "inline", instanceId: null, freeModels: true })).toEqual({ ad: null, reason: "no_fill" });
    expect(harness.rows("select turn_id from cloud_ad_proofs where user_id = ? and turn_id = 't-deferred-send'", OWNER)).toEqual([]);
    expect(await ask({ chatId: "chat-fm-deferred", turnId: "t-deferred-send", format: "below_reply", freeModels: true })).toEqual({ ad: null, reason: "no_fill" });
    expect(harness.rows("select turn_id, instance_id from cloud_ad_proofs where user_id = ? and turn_id = 't-deferred-send'", OWNER))
      .toEqual([{ turn_id: "t-deferred-send", instance_id: INSTANCE }]);

    const pruneAt = new Date(t0 + 2 * HOUR);
    pruneAt.setUTCMinutes(23, 0, 0);
    await pruneSponsored(harness.env, pruneAt.getTime());
    expect(harness.rows("select turn_id from cloud_sponsored_turns where user_id = ? and chat_id = 'chat-prune' and turn_id = 'prefetch:latest'", OWNER)).toEqual([]);
    expect(harness.rows("select turn_id from cloud_sponsored_turns where user_id = ? and turn_id = 't-shown'", OWNER)).toHaveLength(1);
    expect(harness.rows("select turn_id from cloud_sponsored_turns where user_id = ? and turn_id = 't-send'", OWNER)).toHaveLength(1);
    expect(harness.rows("select turn_id from cloud_sponsored_turns where user_id = ? and turn_id = 't-nofill'", OWNER)).toHaveLength(1);
  });
});
