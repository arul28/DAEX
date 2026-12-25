import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetDeletedAccountComputers } from "../src/cloud/accountDeletion";
import {
  cleanupVoiceUsageDays,
  estimateGeminiLiveCostMicros,
  handleDaexVoiceRequest,
  VOICE_FLEET_ROW,
  voiceReportLine,
  type DaexVoiceEnv,
} from "../src/daexVoice";
import { ISSUER, jwksEndpoint, mintToken, OAUTH_CLIENT_ID } from "./jwks";
import { sqliteD1 } from "./sqliteD1";

const NOW = Date.UTC(2026, 11, 16, 20, 0, 0);
const DAY = "2026-12-16";

type TestEnv = DaexVoiceEnv & {
  setPaidPlan: (userId: string, plan?: "plus" | "pro" | "max") => Promise<void>;
  usageRow: (userId: string, day?: string) => Record<string, unknown> | undefined;
};

function makeEnv(overrides: Partial<DaexVoiceEnv> = {}): TestEnv {
  const db = sqliteD1();
  return {
    CLERK_JWKS_URL: jwksEndpoint(),
    CLERK_ISSUER: ISSUER,
    CLERK_OAUTH_CLIENT_ID: OAUTH_CLIENT_ID,
    DB: db.DB,
    GEMINI_API_KEY: "test-gemini-secret-key",
    setPaidPlan: async (userId: string, plan: "plus" | "pro" | "max" = "plus") => {
      await db.DB.prepare(`
        insert into cloud_accounts (user_id, plan, paid_plan, stripe_status, included_milli, period_start, period_end, created_at, updated_at)
        values (?, 'paid', ?, 'active', 0, 0, 0, ?, ?)
        on conflict(user_id) do update set plan = 'paid', paid_plan = excluded.paid_plan, stripe_status = 'active'
      `).bind(userId, plan, NOW, NOW).run();
    },
    usageRow: (userId: string, day = DAY) =>
      db.rows("select * from voice_usage_days where day = ? and user_id = ?", day, userId)[0],
    ...overrides,
  } as TestEnv;
}

async function callVoice(
  env: DaexVoiceEnv,
  path: string,
  args: { method?: string; body?: unknown; sub?: string; signedIn?: boolean; nowMs?: number | (() => number) } = {},
): Promise<Response> {
  const method = args.method ?? (path === "/voice/status" ? "GET" : "POST");
  const headers: Record<string, string> = {};
  if (method === "POST") headers["content-type"] = "application/json";
  if (args.signedIn !== false) headers.authorization = `Bearer ${await mintToken({ sub: args.sub ?? "user_1" })}`;
  return handleDaexVoiceRequest(
    new Request(`https://directory.test${path}`, {
      method,
      headers,
      body: method === "POST" ? JSON.stringify(args.body ?? {}) : undefined,
    }),
    env,
    args.nowMs ?? NOW,
  );
}

function mockGemini(options: {
  interactionStatus?: number;
  tokenStatus?: number;
  revokeStatus?: number;
  interactionId?: string;
  authToken?: string;
} = {}) {
  const realFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://generativelanguage.googleapis.com/")) return realFetch(input, init);
    calls.push({ url, init });
    if (url.endsWith("/v1beta/interactions")) {
      const status = options.interactionStatus ?? 200;
      return new Response(
        JSON.stringify(status === 200 ? { id: options.interactionId ?? "int_abc123" } : { error: { message: "bad" } }),
        { status, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/auth_tokens") && init?.method === "DELETE") {
      const status = options.revokeStatus ?? 200;
      return new Response(JSON.stringify(status === 200 ? { ok: true } : { error: { message: "revoke failed" } }), {
        status,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/auth_tokens")) {
      const status = options.tokenStatus ?? 200;
      return new Response(
        JSON.stringify(
          status === 200
            ? {
                auth_token: options.authToken ?? `auth_tokens/${"a".repeat(64)}`,
                expires_at: "2026-12-16T20:11:30.000Z",
              }
            : { error: { message: "token failed" } },
        ),
        { status, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  return calls;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("DAEX Voice account-directory routes", () => {
  it("allows exact web origins before authentication and rejects opaque and foreign origins", async () => {
    const origin = "https://app.daex.dev";
    const env = makeEnv({ WEB_CLIENT_ORIGIN: origin });
    const prepare = vi.spyOn(env.DB, "prepare");
    const request = (value: string, method = "OPTIONS") => handleDaexVoiceRequest(
      new Request("https://directory.test/voice/session", { method, headers: { origin: value } }), env, NOW,
    );
    const preflight = await request(origin);
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
    for (const value of ["null", origin + ".example.org"]) {
      expect((await request(value)).status).toBe(403);
      expect((await request(value, "POST")).status).toBe(403);
    }
    expect(prepare).not.toHaveBeenCalled();
    const denied = await request(origin, "POST");
    expect(denied.status).toBe(401);
    expect(denied.headers.get("access-control-allow-origin")).toBe(origin);
    expect(denied.headers.get("vary")).toContain("Origin");
  });

  it("only signals owned, live interactions with the ephemeral credential and bounds reconnects", async () => {
    const env = makeEnv();
    await env.setPaidPlan("user_1");
    const calls = mockGemini();
    const { interactionId, authToken } = await (await callVoice(env, "/voice/session")).json() as Record<string, string>;
    const body = { interactionId, authToken, offerSdp: "v=0" };
    const route = "/voice/webrtc";
    const custom = { ...env, GEMINI_API_BASE_URL: "https://other.example.com" };
    expect((await callVoice(custom, route, { body })).status).toBe(503);
    expect((await callVoice(env, route, { sub: "user_2", body })).status).toBe(404);
    expect((await callVoice(env, route, { nowMs: NOW + 12 * 60_000, body })).status).toBe(404);
    expect((await callVoice(env, route, { body: { ...body, url: "https://example.com" } })).status).toBe(400);
    expect((await callVoice(env, route, { body: { ...body, offerSdp: "a".repeat(64001) } })).status).toBe(400);
    expect(calls).toHaveLength(2);
    for (let i = 0; i < 6; i++) expect((await callVoice(env, route, { body })).status).toBe(200);
    expect(calls[2]?.url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions/int_abc123:webrtc");
    expect(new Headers(calls[2]?.init?.headers).get("x-goog-api-key")).toBe(authToken);
    expect((await callVoice(env, route, { body })).status).toBe(429);
    await callVoice(env, "/voice/revoke", { body: { interactionId, authToken } });
    expect(calls.at(-1)?.init?.method).toBe("DELETE");
    expect((await callVoice(env, "/voice/usage", { body: { interactionId, durationSeconds: 0 } })).status).toBe(200);
    expect((await callVoice(env, route, { body })).status).toBe(404);
  });

  it("refuses unauthenticated callers and free-plan accounts without calling Gemini", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const calls = mockGemini();
    const env = makeEnv();

    expect((await callVoice(env, "/voice/session", { signedIn: false })).status).toBe(401);
    const freeStatus = await callVoice(env, "/voice/status");
    expect(freeStatus.status).toBe(200);
    expect(await freeStatus.json()).toMatchObject({ eligible: false, planId: "free", configured: true, capped: false });

    const freeSession = await callVoice(env, "/voice/session", { body: { voice: "Fola" } });
    expect(freeSession.status).toBe(403);
    expect(await freeSession.json()).toMatchObject({ error: "voice_requires_paid_plan", planId: "free" });

    // Free account cannot submit forged usage or revoke arbitrary tokens upstream.
    const freeUsage = await callVoice(env, "/voice/usage", {
      body: { interactionId: "int_forged", durationSeconds: 3600, outputAudioTokens: 50_000_000 },
    });
    expect(freeUsage.status).toBe(404);
    const unownedRevoke = await callVoice(env, "/voice/revoke", {
      body: { authToken: `auth_tokens/${"b".repeat(64)}`, interactionId: "int_forged" },
    });
    expect(unownedRevoke.status).toBe(200);
    expect(env.usageRow(VOICE_FLEET_ROW)).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it("creates a store:false gemini-live-1 interaction and mints an ephemeral token for paid plans", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const calls = mockGemini();
    const env = makeEnv();
    await env.setPaidPlan("user_1", "pro");

    const response = await callVoice(env, "/voice/session", {
      body: {
        model: "attacker-override-ignored",
        systemInstruction: "Be concise.",
        voice: "Aoede",
        language: "French",
        tools: [
          { type: "google_search" },
          { type: "function", name: "git_read", description: "Read git", parameters: { type: "object" } },
          { type: "function", name: "INVALID NAME!", description: "dropped" },
        ],
      },
    });
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, unknown>;
    expect(body).toEqual({
      interactionId: "int_abc123",
      authToken: `auth_tokens/${"a".repeat(64)}`,
      expiresAt: "2026-12-16T20:11:30.000Z",
      planId: "pro",
      model: "gemini-live-1",
    });

    expect(calls).toHaveLength(2);
    const createPayload = JSON.parse(String(calls[0]!.init!.body)) as Record<string, unknown>;
    expect(createPayload.model).toBe("gemini-live-1");
    expect(createPayload.store).toBe(false);
    expect(Array.isArray(createPayload.tools) && createPayload.tools).toHaveLength(2);
    // The setting is free text; Google's speech setting takes a code.
    expect((createPayload.generation_config as { speech_config: unknown }).speech_config).toEqual([{ voice: "Aoede", language: "fr" }]);
    // The token outlives a full call by little: it is what ends a call no client ends.
    expect(JSON.parse(String(calls[1]!.init!.body))).toEqual({ expire_time: "2026-12-16T20:11:30.000Z" });
    expect((calls[0]!.init!.headers as Record<string, string>)["x-goog-api-key"]).toBe("test-gemini-secret-key");
    expect(calls[0]!.init!.redirect).toBe("manual");
    expect(calls[1]!.init!.redirect).toBe("manual");
    expect(Number(env.usageRow("user_1")?.calls)).toBe(1);
    expect(Number(env.usageRow(VOICE_FLEET_ROW)?.calls)).toBe(1);

    // Reject non-HTTPS GEMINI_API_BASE_URL before attaching x-goog-api-key.
    const insecureEnv = makeEnv({ GEMINI_API_BASE_URL: "http://evil.example.test" });
    await insecureEnv.setPaidPlan("user_1", "pro");
    const fetchBefore = calls.length;
    const insecureRes = await callVoice(insecureEnv, "/voice/session", { body: {} });
    expect(insecureRes.status).toBe(503);
    expect(calls).toHaveLength(fetchBefore);

    // Refuse bearers issued before a local machine removal (`refuseSignedOutMachine` secrets check).
    await env.DB.prepare(
      "insert into revoked_machines (user_id, machine_key, revoked_at, sign_out) values (?, ?, ?, 1)",
    ).bind("user_1", "removed-mac", Date.now() + 60_000).run();
    const staleRes = await callVoice(env, "/voice/session", { body: {} });
    expect(staleRes.status).toBe(401);
    expect(await staleRes.json()).toMatchObject({ code: "account_token_stale" });
  });

  it("enforces silent daily call and spend caps and refunds slots on upstream failure", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const env = makeEnv({
      DAEX_VOICE_DAILY_USER_CALL_CAP: "2",
      DAEX_VOICE_DAILY_USER_CAP_USD: "1",
    });
    await env.setPaidPlan("user_1", "plus");

    // Failed upstream interaction refunds both user & fleet call slots.
    mockGemini({ interactionStatus: 502 });
    const failed = await callVoice(env, "/voice/session", { body: {} });
    expect(failed.status).toBe(502);
    expect(Number(env.usageRow("user_1")?.calls ?? 0)).toBe(0);
    expect(Number(env.usageRow(VOICE_FLEET_ROW)?.calls ?? 0)).toBe(0);

    vi.restoreAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    mockGemini();
    expect((await callVoice(env, "/voice/session", { body: {} })).status).toBe(200);
    expect((await callVoice(env, "/voice/session", { body: {} })).status).toBe(200);

    // 3rd call hits silent daily call cap.
    const capped = await callVoice(env, "/voice/session", { body: {} });
    expect(capped.status).toBe(429);
    expect(await capped.json()).toEqual({ error: "voice_safety_cap" });
    expect(capped.headers.get("retry-after")).toBeTruthy();

    // Status reflects capped without leaking cap numbers.
    const status = await (await callVoice(env, "/voice/status")).json() as Record<string, unknown>;
    expect(status.capped).toBe(true);
    expect(JSON.stringify(status)).not.toContain("2");
  });

  it("computes Gemini Live 1 spend, settles usage rows, formats cost report line, and prunes old days", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const env = makeEnv();
    await env.setPaidPlan("user_1", "max");
    mockGemini();

    // Cached tokens are part of the input counts and come out of text first: 0.2M text + 1M audio in, 0.5M of it
    // cached, leaves 0.7M audio ($2.10) + 0.5M cached ($0.075) + 0.5M audio out ($6.00) = $8.175
    expect(estimateGeminiLiveCostMicros({
      durationSeconds: 300,
      inputAudioTokens: 1_000_000,
      inputVideoTokens: 0,
      inputTextTokens: 200_000,
      cachedInputTokens: 500_000,
      outputAudioTokens: 500_000,
      outputTextTokens: 0,
      groundedSearches: 0,
    })).toBe(8_175_000);

    // Zero-token abrupt disconnect falls back to conservative audio-in duration floor.
    expect(estimateGeminiLiveCostMicros({
      durationSeconds: 60,
      inputAudioTokens: 0,
      inputVideoTokens: 0,
      inputTextTokens: 0,
      cachedInputTokens: 0,
      outputAudioTokens: 0,
      outputTextTokens: 0,
      groundedSearches: 0,
    })).toBe(5_040);

    expect((await callVoice(env, "/voice/session", { body: {} })).status).toBe(200);

    // Pending admission hold lives in `reserved_cost_micros`, never inflating settled `estimated_cost_micros`.
    expect(Number(env.usageRow(VOICE_FLEET_ROW)?.estimated_cost_micros ?? 0)).toBe(0);
    expect(Number(env.usageRow(VOICE_FLEET_ROW)?.reserved_cost_micros ?? 0)).toBe(250_000);
    // Unknown or foreign interactionId is refused without crediting fleet spend.
    expect((await callVoice(env, "/voice/usage", {
      body: { interactionId: "int_unknown", durationSeconds: 180, outputAudioTokens: 50_000_000 },
    })).status).toBe(404);
    expect(Number(env.usageRow(VOICE_FLEET_ROW)?.estimated_cost_micros ?? 0)).toBe(0);
    expect(Number(env.usageRow(VOICE_FLEET_ROW)?.reserved_cost_micros ?? 0)).toBe(250_000);

    const settled = await callVoice(env, "/voice/usage", {
      nowMs: NOW + 180_000,
      body: {
        interactionId: "int_abc123",
        durationSeconds: 180,
        inputAudioTokens: 300_000,
        cachedInputTokens: 200_000,
        outputAudioTokens: 50_000,
        groundedSearches: 20,
      },
    });
    expect(settled.status).toBe(200);
    // (0.3 - 0.2) * 3_000_000 ($0.30) + 0.2 * 150_000 ($0.03) + 0.05 * 12_000_000 ($0.60)
    // + 20 searches * 14_000 ($0.28) = $1.21
    expect(await settled.json()).toEqual({ ok: true, estimatedCostMicros: 1_210_000 });

    // Replaying the same interactionId is idempotent and never double-credits spend.
    expect(Number(env.usageRow(VOICE_FLEET_ROW)?.reserved_cost_micros ?? 0)).toBe(0);
    const replay = await callVoice(env, "/voice/usage", {
      nowMs: NOW + 185_000,
      body: { interactionId: "int_abc123", durationSeconds: 180, outputAudioTokens: 50_000_000 },
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ ok: true, duplicate: true });
    expect(Number(env.usageRow(VOICE_FLEET_ROW)?.estimated_cost_micros)).toBe(1_210_000);

    const line = await voiceReportLine(env, "2026-12-01", DAY);
    expect(line).toBe("DAEX Voice this month through 2026-12-16: 1 call, 3 minutes, $1.21 estimated Gemini spend including 20 Google searches.");

    // Concurrent calls reserve $0.25 each at admission, so a $1 spend cap blocks the 5th concurrent session.
    const capEnv = makeEnv({ DAEX_VOICE_DAILY_USER_CAP_USD: "1", DAEX_VOICE_DAILY_USER_CALL_CAP: "10" });
    await capEnv.setPaidPlan("user_cap", "pro");
    for (let i = 0; i < 4; i += 1) {
      mockGemini({ interactionId: `int_cap_${i}` });
      expect((await callVoice(capEnv, "/voice/session", { sub: "user_cap", body: {} })).status).toBe(200);
      vi.restoreAllMocks();
      vi.spyOn(console, "log").mockImplementation(() => {});
    }
    mockGemini({ interactionId: "int_cap_5" });
    expect((await callVoice(capEnv, "/voice/session", { sub: "user_cap", body: {} })).status).toBe(429);
    // Submitting a zero-usage report early must NOT release the $0.25 admission hold while the token window is active.
    const zeroEarly = await callVoice(capEnv, "/voice/usage", {
      sub: "user_cap",
      nowMs: NOW + 5_000,
      body: { interactionId: "int_cap_1", durationSeconds: 0 },
    });
    expect(zeroEarly.status).toBe(200);
    expect(Number(capEnv.usageRow("user_cap")?.reserved_cost_micros ?? 0)).toBe(1_000_000);
    expect((await callVoice(capEnv, "/voice/session", { sub: "user_cap", body: {} })).status).toBe(429);
    // Cron closes expired holds (5 minutes past the token): every unrevoked call
    // counts as spend (including `int_cap_1` which reported 0 without revoking),
    // once, and unsettled calls keep `settled_at` null so a late report still settles.
    await cleanupVoiceUsageDays(capEnv, NOW + 16 * 60_000);
    expect(capEnv.usageRow("user_cap")).toMatchObject({ reserved_cost_micros: 1_000_000, estimated_cost_micros: 0 });
    await cleanupVoiceUsageDays(capEnv, NOW + 17 * 60_000);
    await cleanupVoiceUsageDays(capEnv, NOW + 18 * 60_000);
    for (const row of ["user_cap", VOICE_FLEET_ROW]) {
      expect(capEnv.usageRow(row)).toMatchObject({ reserved_cost_micros: 0, estimated_cost_micros: 1_000_000 });
    }
    // A plan that lapsed during the call stops new calls, never the settlement of that one.
    await capEnv.DB.prepare("update cloud_accounts set stripe_status = 'past_due' where user_id = 'user_cap'").run();
    expect((await callVoice(capEnv, "/voice/session", { sub: "user_cap", body: {} })).status).toBe(403);
    const lateSettle = await callVoice(capEnv, "/voice/usage", {
      sub: "user_cap",
      nowMs: NOW + 20 * 60_000,
      body: { interactionId: "int_cap_0", durationSeconds: 600, inputAudioTokens: 100_000 },
    });
    expect(lateSettle.status).toBe(200);
    expect(await lateSettle.json()).toEqual({ ok: true, estimatedCostMicros: 300_000 });
    // The higher report replaces the $0.25 counted for that call; the other three stay.
    for (const row of ["user_cap", VOICE_FLEET_ROW]) {
      expect(capEnv.usageRow(row)).toMatchObject({ reserved_cost_micros: 0, estimated_cost_micros: 1_050_000 });
    }
    // A late zero-usage report on an unrevoked expired session MUST NOT erase its $0.25 provisional spend (Path A).
    const lateZeroUnrevoked = await callVoice(capEnv, "/voice/usage", {
      sub: "user_cap",
      nowMs: NOW + 21 * 60_000,
      body: { interactionId: "int_cap_2", durationSeconds: 0 },
    });
    expect(lateZeroUnrevoked.status).toBe(200);
    expect(await lateZeroUnrevoked.json()).toEqual({ ok: true, estimatedCostMicros: 250_000 });
    for (const row of ["user_cap", VOICE_FLEET_ROW]) {
      expect(capEnv.usageRow(row)).toMatchObject({ reserved_cost_micros: 0, estimated_cost_micros: 1_050_000 });
    }
    vi.restoreAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});

    // If recording session ownership fails, revoke the newly minted token, refund slots/reservation, and return 503.
    const failEnv = makeEnv();
    await failEnv.setPaidPlan("user_fail", "pro");
    const calls = mockGemini({ interactionId: "int_fail_own" });
    const origPrepare = failEnv.DB.prepare.bind(failEnv.DB);
    vi.spyOn(failEnv.DB, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("insert or replace into voice_sessions")) {
        return { bind: () => ({ run: async () => { throw new Error("d1 write failed"); } }) } as unknown as D1PreparedStatement;
      }
      return origPrepare(sql);
    });
    const ownFail = await callVoice(failEnv, "/voice/session", { sub: "user_fail", body: {} });
    expect(ownFail.status).toBe(503);
    expect(calls.some((c) => c.init?.method === "DELETE" && c.url.includes("/auth_tokens/"))).toBe(true);
    expect(Number(failEnv.usageRow("user_fail")?.calls ?? 0)).toBe(0);
    expect(Number(failEnv.usageRow("user_fail")?.reserved_cost_micros ?? 0)).toBe(0);

    // Old rows (>45 days) are pruned by cleanupVoiceUsageDays; today's stays.
    await env.DB.prepare("insert into voice_usage_days (day, user_id, calls) values ('2026-10-01', 'user_1', 3)").run();
    await cleanupVoiceUsageDays(env, NOW);
    expect(env.usageRow("user_1", "2026-10-01")).toBeUndefined();
    expect(env.usageRow("user_1", DAY)).toBeDefined();
  });

  it("moves a deleted account's open hold to fleet spend and leaves other accounts' holds", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const env = makeEnv();
    for (const user of ["user_gone", "user_stays"]) {
      await env.setPaidPlan(user);
      mockGemini({ interactionId: `int_${user}` });
      expect((await callVoice(env, "/voice/session", { sub: user, body: {} })).status).toBe(200);
      vi.restoreAllMocks();
      vi.spyOn(console, "log").mockImplementation(() => {});
    }
    // The deletion runs more than once.
    await forgetDeletedAccountComputers(env, "user_gone");
    await forgetDeletedAccountComputers(env, "user_gone");
    expect(env.usageRow("user_gone")).toBeUndefined();
    expect(env.usageRow(VOICE_FLEET_ROW)).toMatchObject({ calls: 2, reserved_cost_micros: 250_000, estimated_cost_micros: 250_000 });

    // An unrevoked session that submitted zero usage before account deletion also counts on the fleet row.
    await env.setPaidPlan("user_zero_del");
    mockGemini({ interactionId: "int_zero_del" });
    expect((await callVoice(env, "/voice/session", { sub: "user_zero_del", body: {} })).status).toBe(200);
    expect((await callVoice(env, "/voice/usage", { sub: "user_zero_del", nowMs: NOW + 5_000, body: { interactionId: "int_zero_del", durationSeconds: 0 } })).status).toBe(200);
    await forgetDeletedAccountComputers(env, "user_zero_del");
    expect(env.usageRow(VOICE_FLEET_ROW)).toMatchObject({ reserved_cost_micros: 250_000, estimated_cost_micros: 500_000 });

    // A settled+revoked rolling-deploy split-brain row transfers only its revoked shortfall to the fleet total on deletion,
    // and a soft-deleted paid/test-plan account cannot mint new sessions against its wiped daily cap.
    await env.setPaidPlan("user_split_del", "pro");
    await env.DB.batch([
      env.DB.prepare("update voice_usage_days set reserved_cost_micros = reserved_cost_micros + 240000 where day = ? and user_id = ?").bind(DAY, VOICE_FLEET_ROW),
      env.DB.prepare(
        "insert into voice_usage_days (day, user_id, calls, estimated_cost_micros, reserved_cost_micros, updated_at) values (?, 'user_split_del', 1, 10000, 240000, ?)",
      ).bind(DAY, NOW),
      env.DB.prepare(
        "insert into voice_sessions (interaction_id, user_id, day, reserved_cost_micros, initial_hold_micros, provisional_cost_micros, settled_cost_micros, created_at, settled_at, revoked_at, auth_token_hash) values ('int_split_del', 'user_split_del', ?, 240000, 250000, 0, 10000, ?, ?, ?, 'hash_split')",
      ).bind(DAY, NOW, NOW + 60_000, NOW + 60_000),
    ]);
    await forgetDeletedAccountComputers(env, "user_split_del");
    // 60s floor is $0.025 (25_000) minus $0.010 already booked = 15_000 shortfall.
    expect(env.usageRow(VOICE_FLEET_ROW)).toMatchObject({ reserved_cost_micros: 250_000, estimated_cost_micros: 515_000 });
    await env.DB.prepare("update cloud_accounts set deleted_at = ?, test_plan = 'pro' where user_id = 'user_split_del'").bind(NOW).run();
    const deletedMint = await callVoice(env, "/voice/session", { sub: "user_split_del", body: {} });
    expect(deletedMint.status).toBe(403);
    expect(await deletedMint.json()).toMatchObject({ error: "voice_requires_paid_plan", planId: "free" });
  });

  it("enforces token-revocation spend floors across revoke/usage orderings and rejects forged revoke tokens", async () => {
    const resetMocks = () => {
      vi.restoreAllMocks();
      vi.spyOn(console, "log").mockImplementation(() => {});
    };
    const freshPaidEnv = async (userId = "user_1") => {
      resetMocks();
      const env = makeEnv();
      await env.setPaidPlan(userId, "pro");
      return env;
    };

    // 1. Pre-live cancel in BOTH orderings (revoke→usage and usage→revoke) releases the $0.25 hold at $0 spend.
    {
      const env = await freshPaidEnv();
      const tok1 = `auth_tokens/${"1".repeat(64)}`;
      const calls = mockGemini({ interactionId: "int_cancel_ru", authToken: tok1 });
      expect((await callVoice(env, "/voice/session", { body: {} })).status).toBe(200);
      // Spoofed authToken on /voice/revoke is rejected without calling Google or marking revoked.
      expect((await callVoice(env, "/voice/revoke", { body: { interactionId: "int_cancel_ru", authToken: `auth_tokens/${"9".repeat(64)}` } })).status).toBe(400);
      expect(calls).toHaveLength(2);
      expect((await callVoice(env, "/voice/revoke", { body: { interactionId: "int_cancel_ru", authToken: tok1 } })).status).toBe(200);
      // Revoking again is idempotent without another upstream call.
      expect((await callVoice(env, "/voice/revoke", { body: { interactionId: "int_cancel_ru", authToken: tok1 } })).status).toBe(200);
      expect(calls).toHaveLength(3);
      expect((await callVoice(env, "/voice/usage", { body: { interactionId: "int_cancel_ru", durationSeconds: 0, skipAnalytics: true } })).status).toBe(200);
      expect(env.usageRow("user_1")).toMatchObject({ reserved_cost_micros: 0, estimated_cost_micros: 0 });
      expect(env.usageRow(VOICE_FLEET_ROW)).toMatchObject({ reserved_cost_micros: 0, estimated_cost_micros: 0 });
    }

    {
      const env = await freshPaidEnv();
      const tok2 = `auth_tokens/${"2".repeat(64)}`;
      mockGemini({ interactionId: "int_cancel_ur", authToken: tok2 });
      expect((await callVoice(env, "/voice/session", { body: {} })).status).toBe(200);
      expect((await callVoice(env, "/voice/usage", { body: { interactionId: "int_cancel_ur", durationSeconds: 0, skipAnalytics: true } })).status).toBe(200);
      // Hold stays locked until Google confirms revoke.
      expect(env.usageRow("user_1")).toMatchObject({ reserved_cost_micros: 250_000, estimated_cost_micros: 0 });
      expect((await callVoice(env, "/voice/revoke", { body: { interactionId: "int_cancel_ur", authToken: tok2 } })).status).toBe(200);
      expect(env.usageRow("user_1")).toMatchObject({ reserved_cost_micros: 0, estimated_cost_micros: 0 });
      expect(env.usageRow(VOICE_FLEET_ROW)).toMatchObject({ reserved_cost_micros: 0, estimated_cost_micros: 0 });
    }

    // 2. Late revoke after 10 minutes with zero usage (both R→U and U→R) books the full $0.25 floor.
    {
      const env = await freshPaidEnv();
      const tok3 = `auth_tokens/${"3".repeat(64)}`;
      mockGemini({ interactionId: "int_late_ru", authToken: tok3 });
      expect((await callVoice(env, "/voice/session", { body: {} })).status).toBe(200);
      expect((await callVoice(env, "/voice/revoke", { nowMs: NOW + 600_000, body: { interactionId: "int_late_ru", authToken: tok3 } })).status).toBe(200);
      const lateRu = await callVoice(env, "/voice/usage", { nowMs: NOW + 601_000, body: { interactionId: "int_late_ru", durationSeconds: 0 } });
      expect(lateRu.status).toBe(200);
      expect(await lateRu.json()).toEqual({ ok: true, estimatedCostMicros: 250_000 });
      expect(env.usageRow("user_1")).toMatchObject({ reserved_cost_micros: 0, estimated_cost_micros: 250_000 });
    }

    {
      const env = await freshPaidEnv();
      const tok4 = `auth_tokens/${"4".repeat(64)}`;
      mockGemini({ interactionId: "int_late_ur", authToken: tok4 });
      expect((await callVoice(env, "/voice/session", { body: {} })).status).toBe(200);
      expect((await callVoice(env, "/voice/usage", { nowMs: NOW + 5_000, body: { interactionId: "int_late_ur", durationSeconds: 0 } })).status).toBe(200);
      expect((await callVoice(env, "/voice/revoke", { nowMs: NOW + 600_000, body: { interactionId: "int_late_ur", authToken: tok4 } })).status).toBe(200);
      expect(env.usageRow("user_1")).toMatchObject({ reserved_cost_micros: 0, estimated_cost_micros: 250_000 });
      expect(env.usageRow(VOICE_FLEET_ROW)).toMatchObject({ reserved_cost_micros: 0, estimated_cost_micros: 250_000 });
    }

    // 3. Prompt revoke at 60s + delayed honest usage ($0.06) after cron expiry adjusts provisional $0.25 down to $0.06.
    {
      const env = await freshPaidEnv();
      const tok5 = `auth_tokens/${"5".repeat(64)}`;
      mockGemini({ interactionId: "int_prompt_late_settle", authToken: tok5 });
      expect((await callVoice(env, "/voice/session", { body: {} })).status).toBe(200);
      expect((await callVoice(env, "/voice/revoke", { nowMs: NOW + 60_000, body: { interactionId: "int_prompt_late_settle", authToken: tok5 } })).status).toBe(200);
      await cleanupVoiceUsageDays(env, NOW + 17 * 60_000);
      expect(env.usageRow("user_1")).toMatchObject({ reserved_cost_micros: 0, estimated_cost_micros: 250_000 });
      // Honest $0.06 report (20_000 uncached audio tokens @ $3/M = $0.06 > $0.025 floor for 60s).
      const delayed = await callVoice(env, "/voice/usage", {
        nowMs: NOW + 20 * 60_000,
        body: { interactionId: "int_prompt_late_settle", durationSeconds: 60, inputAudioTokens: 20_000 },
      });
      expect(delayed.status).toBe(200);
      expect(await delayed.json()).toEqual({ ok: true, estimatedCostMicros: 60_000 });
      expect(env.usageRow("user_1")).toMatchObject({ reserved_cost_micros: 0, estimated_cost_micros: 60_000 });
      expect(env.usageRow(VOICE_FLEET_ROW)).toMatchObject({ reserved_cost_micros: 0, estimated_cost_micros: 60_000 });
    }

    // 4. Slow-body / delayed /voice/revoke uses confirmation time (after upstream DELETE), not request start.
    {
      const env = await freshPaidEnv();
      const tok6 = `auth_tokens/${"6".repeat(64)}`;
      let clockMs = NOW;
      const realFetch = globalThis.fetch;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = String(input instanceof Request ? input.url : input);
        if (!url.startsWith("https://generativelanguage.googleapis.com/")) return realFetch(input, init);
        if (url.endsWith("/v1beta/interactions")) {
          return new Response(JSON.stringify({ id: "int_slow_revoke" }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.includes("/auth_tokens") && init?.method === "POST") {
          return new Response(JSON.stringify({ auth_token: tok6, expires_at: "2026-12-16T20:11:30.000Z" }), { status: 200, headers: { "content-type": "application/json" } });
        }
        // Simulate request body / upstream DELETE completing 10 minutes after request start.
        clockMs = NOW + 600_000;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });
      expect((await callVoice(env, "/voice/session", { nowMs: () => clockMs, body: {} })).status).toBe(200);
      clockMs = NOW + 1_000;
      expect((await callVoice(env, "/voice/revoke", { nowMs: () => clockMs, body: { interactionId: "int_slow_revoke", authToken: tok6 } })).status).toBe(200);
      const slowUsage = await callVoice(env, "/voice/usage", { nowMs: () => clockMs, body: { interactionId: "int_slow_revoke", durationSeconds: 0 } });
      expect(slowUsage.status).toBe(200);
      expect(await slowUsage.json()).toEqual({ ok: true, estimatedCostMicros: 250_000 });
      expect(env.usageRow("user_1")).toMatchObject({ reserved_cost_micros: 0, estimated_cost_micros: 250_000 });
    }

    // 5. Transient D1 write error after confirmed Google DELETE recovers in-request;
    //    persistent D1 failure, D1 read error, and transient upstream DELETE failure return retryable statuses.
    {
      const env = await freshPaidEnv();
      const tok7a = `auth_tokens/${"b".repeat(64)}`;
      mockGemini({ interactionId: "int_revoke_db_transient", authToken: tok7a });
      expect((await callVoice(env, "/voice/session", { body: {} })).status).toBe(200);
      const transientSpy = vi.spyOn(env.DB, "batch").mockRejectedValueOnce(new Error("transient d1 busy"));
      expect((await callVoice(env, "/voice/revoke", { body: { interactionId: "int_revoke_db_transient", authToken: tok7a } })).status).toBe(200);
      transientSpy.mockRestore();
      expect((await callVoice(env, "/voice/usage", { body: { interactionId: "int_revoke_db_transient", durationSeconds: 0 } })).status).toBe(200);
      expect(env.usageRow("user_1")).toMatchObject({ reserved_cost_micros: 0, estimated_cost_micros: 0 });
    }

    {
      const env = await freshPaidEnv();
      const tok7 = `auth_tokens/${"7".repeat(64)}`;
      mockGemini({ interactionId: "int_revoke_db_fail", authToken: tok7, revokeStatus: 503 });
      expect((await callVoice(env, "/voice/session", { body: {} })).status).toBe(200);
      // Transient Google DELETE 503 returns 502 so clients retry instead of dropping revoke.
      expect((await callVoice(env, "/voice/revoke", { body: { interactionId: "int_revoke_db_fail", authToken: tok7 } })).status).toBe(502);
      // Transient D1 read failure on /voice/revoke returns 503.
      const origPrepare = env.DB.prepare.bind(env.DB);
      const readSpy = vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
        if (sql.includes("select day, auth_token_hash, revoked_at")) {
          return { bind: () => ({ first: async () => { throw new Error("d1 overloaded"); } }) } as unknown as D1PreparedStatement;
        }
        return origPrepare(sql);
      });
      expect((await callVoice(env, "/voice/revoke", { body: { interactionId: "int_revoke_db_fail", authToken: tok7 } })).status).toBe(503);
      readSpy.mockRestore();

      resetMocks();
      mockGemini({ interactionId: "int_revoke_db_fail", authToken: tok7 });
      const batchSpy = vi.spyOn(env.DB, "batch").mockRejectedValue(new Error("d1 write failed"));
      expect((await callVoice(env, "/voice/revoke", { body: { interactionId: "int_revoke_db_fail", authToken: tok7 } })).status).toBe(503);
      expect(batchSpy).toHaveBeenCalledTimes(3);
      batchSpy.mockRestore();
      // Client retry succeeds once D1 recovers and releases the hold cleanly.
      expect((await callVoice(env, "/voice/revoke", { body: { interactionId: "int_revoke_db_fail", authToken: tok7 } })).status).toBe(200);
      expect((await callVoice(env, "/voice/usage", { body: { interactionId: "int_revoke_db_fail", durationSeconds: 0 } })).status).toBe(200);
      expect(env.usageRow("user_1")).toMatchObject({ reserved_cost_micros: 0, estimated_cost_micros: 0 });
    }

    // 6. Legacy pre-0157 already-settled (`initial_hold_micros = 0`) and rolling-deploy backfilled (`auth_token_hash = null`)
    //    rows release residual holds cleanly without double-charging, while unsettled rows still book their full hold at expiry.
    {
      const legacyEnv = await freshPaidEnv("user_legacy");
      await legacyEnv.DB.batch([
        legacyEnv.DB.prepare(
          "insert into voice_usage_days (day, user_id, calls, estimated_cost_micros, reserved_cost_micros, updated_at) values (?, ?, 1, 100000, 150000, ?)",
        ).bind(DAY, "user_legacy", NOW),
        legacyEnv.DB.prepare(
          "insert into voice_usage_days (day, user_id, calls, estimated_cost_micros, reserved_cost_micros, updated_at) values (?, ?, 1, 100000, 150000, ?)",
        ).bind(DAY, VOICE_FLEET_ROW, NOW),
        legacyEnv.DB.prepare(
          "insert into voice_sessions (interaction_id, user_id, day, reserved_cost_micros, initial_hold_micros, provisional_cost_micros, settled_cost_micros, created_at, settled_at, revoked_at, auth_token_hash) values ('int_legacy_settled', 'user_legacy', ?, 150000, 0, 0, 0, ?, ?, null, null)",
        ).bind(DAY, NOW, NOW + 60_000),
      ]);
      await cleanupVoiceUsageDays(legacyEnv, NOW + 17 * 60_000);
      for (const row of ["user_legacy", VOICE_FLEET_ROW]) {
        expect(legacyEnv.usageRow(row)).toMatchObject({ reserved_cost_micros: 0, estimated_cost_micros: 100_000 });
      }

      // A pre-0157 backfilled row (`auth_token_hash = null`) settled during the migrate-before-deploy window
      // (where the old Worker could not persist `revoked_at`) releases its residual hold without overcharging $0.25,
      // while an unsettled pre-0157 row still charges its full $0.25 hold at expiry.
      await legacyEnv.DB.batch([
        legacyEnv.DB.prepare(
          "update voice_usage_days set reserved_cost_micros = reserved_cost_micros + 450000 where day = ? and user_id in (?, ?)",
        ).bind(DAY, "user_legacy", VOICE_FLEET_ROW),
        legacyEnv.DB.prepare(
          "insert into voice_sessions (interaction_id, user_id, day, reserved_cost_micros, initial_hold_micros, provisional_cost_micros, settled_cost_micros, created_at, settled_at, revoked_at, auth_token_hash) values ('int_deploy_settled', 'user_legacy', ?, 200000, 250000, 0, 0, ?, ?, null, null)",
        ).bind(DAY, NOW, NOW + 5_000),
        legacyEnv.DB.prepare(
          "insert into voice_sessions (interaction_id, user_id, day, reserved_cost_micros, initial_hold_micros, provisional_cost_micros, settled_cost_micros, created_at, settled_at, revoked_at, auth_token_hash) values ('int_deploy_unsettled', 'user_legacy', ?, 250000, 250000, 0, 0, ?, null, null, null)",
        ).bind(DAY, NOW),
      ]);
      await cleanupVoiceUsageDays(legacyEnv, NOW + 17 * 60_000);
      for (const row of ["user_legacy", VOICE_FLEET_ROW]) {
        expect(legacyEnv.usageRow(row)).toMatchObject({ reserved_cost_micros: 0, estimated_cost_micros: 350_000 });
      }

      // Old-Worker settlement on a backfilled row during the migrate-before-deploy gap
      // (booked $0.025, left $0.225 residual hold, `settled_cost_micros = 0`) must not double-charge on 60s revoke.
      const tokOldSettle = `auth_tokens/${"c".repeat(64)}`;
      mockGemini({ interactionId: "int_old_worker_settle", authToken: tokOldSettle });
      await legacyEnv.DB.batch([
        legacyEnv.DB.prepare(
          "update voice_usage_days set estimated_cost_micros = estimated_cost_micros + 25000, reserved_cost_micros = reserved_cost_micros + 225000 where day = ? and user_id in (?, ?)",
        ).bind(DAY, "user_legacy", VOICE_FLEET_ROW),
        legacyEnv.DB.prepare(
          "insert into voice_sessions (interaction_id, user_id, day, reserved_cost_micros, initial_hold_micros, provisional_cost_micros, settled_cost_micros, created_at, settled_at, revoked_at, auth_token_hash) values ('int_old_worker_settle', 'user_legacy', ?, 225000, 250000, 0, 0, ?, ?, null, null)",
        ).bind(DAY, NOW, NOW + 60_000),
      ]);
      expect((await callVoice(legacyEnv, "/voice/revoke", { sub: "user_legacy", nowMs: NOW + 60_000, body: { interactionId: "int_old_worker_settle", authToken: tokOldSettle } })).status).toBe(200);
      for (const row of ["user_legacy", VOICE_FLEET_ROW]) {
        expect(legacyEnv.usageRow(row)).toMatchObject({ reserved_cost_micros: 0, estimated_cost_micros: 375_000 });
      }
    }
  });
});
