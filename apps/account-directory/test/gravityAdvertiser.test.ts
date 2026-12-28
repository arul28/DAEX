import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeGravityAttribution } from "../../desktop/src/shared/gravityAttribution";
import { deleteGravityAdvertiserAccount, reportGravityConversion, routeFirstAgentRun, runGravityAdvertiserCron, SECOND_DAY_RETURN_MIN_GAP_MS } from "../src/cloud/gravityAdvertiser";
import { handleSignupAnalyticsRequest, type SignupAnalyticsEnv } from "../src/signupAnalytics";
import { sqliteD1 } from "./sqliteD1";

/**
 * DAEX as a Gravity advertiser, through the Clerk webhook and the cron, on the
 * real migrations. What goes to Gravity is personal data shared for ads, so
 * these pin who is reported, what each report carries, and that a retry
 * never counts one conversion twice. Only the network is faked.
 */

const SECRET_BYTES = Buffer.from("test-signing-secret-bytes-0123456789");
const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const USER = "user_gravity";
const GATEWAY = "https://api.trygravity.com/gateway/events";
const CLICK = {
  grclid: "3f2b8c1e-5d4a-4b7e-9c1f-2a6d8e0b7c45",
  grcpid: "camp-1",
  grpuid: "pub-1",
  gradid: "ad-1",
  grsig: "c2lnbmF0dXJl",
  oppref: "op/ref=1",
};

function delivery(body: unknown, id = "msg_1"): Request {
  const text = JSON.stringify(body);
  const timestamp = String(Math.floor(NOW / 1000));
  const signature = createHmac("sha256", SECRET_BYTES).update(`${id}.${timestamp}.${text}`).digest("base64");
  return new Request("https://directory.test/webhooks/clerk", {
    method: "POST",
    headers: { "svix-id": id, "svix-timestamp": timestamp, "svix-signature": `v1,${signature}` },
    body: text,
  });
}

function signup(daexGr?: unknown, extra: Record<string, unknown> = {}) {
  return {
    type: "user.created",
    event_attributes: { http_request: { client_ip: "203.0.113.7", user_agent: "Mozilla/5.0 (Macintosh)" } },
    data: {
      id: USER,
      created_at: NOW - 5_000,
      external_accounts: [{ provider: "oauth_github" }],
      unsafe_metadata: { daex_signup_surface: "web_client", ...(daexGr === undefined ? {} : { daex_gr: daexGr }), ...extra },
    },
  };
}

const kept = (overrides: Record<string, unknown> = {}) => encodeGravityAttribution({
  click: CLICK,
  visitorId: "vis_1",
  sessionId: "gr_sess_1",
  clientContext: { timezone: "America/New_York", screen: { width: 1512, height: 982 } },
  landingUrl: "https://daex.dev/",
  capturedAt: NOW - 60_000,
  ...overrides,
});

describe("Gravity advertiser conversions", () => {
  let d1: ReturnType<typeof sqliteD1>;
  let env: SignupAnalyticsEnv & { DB: D1Database };
  let sent: Array<Record<string, unknown>>;
  let gateway: () => Response;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    d1 = sqliteD1();
    env = {
      DB: d1.DB,
      CLERK_WEBHOOK_SIGNING_SECRET: `whsec_${SECRET_BYTES.toString("base64")}`,
      POSTHOG_PROJECT_TOKEN: "phc_public_project_token",
      CLERK_SECRET_KEY: "sk_test_clerk",
      GRAVITY_ADVERTISER: "on",
      GRAVITY_ADVERTISER_API_KEY: "grav_test_key",
      WEB_CLIENT_ORIGIN: "https://app.ade-app.dev",
    };
    sent = [];
    gateway = () => Response.json({ results: [{ status: "accepted" }] });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      if (url === GATEWAY) {
        expect(new Headers(init.headers).get("x-api-key")).toBe("grav_test_key");
        sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return gateway();
      }
      if (url.startsWith("https://api.clerk.com/v1/users/")) {
        return Response.json({ primary_email_address_id: "e1", email_addresses: [{ id: "e1", email_address: "Person@Example.com" }] });
      }
      return new Response("{}", { status: 200 });
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("reports a sign-up an ad brought once, with every click parameter, email, IP and a one-way id, and nothing else", async () => {
    expect((await handleSignupAnalyticsRequest(delivery(signup(kept())), env)).status).toBe(200);
    // Clerk delivers again: the click and the conversion are kept once.
    expect((await handleSignupAnalyticsRequest(delivery(signup(kept()), "msg_2"), env)).status).toBe(200);

    expect(sent).toHaveLength(1);
    const body = sent[0] as { data: Array<Record<string, unknown>>; test_event_code?: string };
    expect(body.test_event_code).toBeUndefined();
    const [event] = body.data;
    expect(event).toMatchObject({
      event_name: "CompleteRegistration",
      event_time: Math.floor((NOW - 5_000) / 1000),
      action_source: "website",
      client_context: { timezone: "America/New_York", screen: { width: 1512, height: 982 } },
    });
    const userData = event?.user_data as Record<string, unknown>;
    expect(userData).toEqual({
      ...CLICK,
      visitor_id: "vis_1",
      session_id: "gr_sess_1",
      client_ip_address: "203.0.113.7",
      client_user_agent: "Mozilla/5.0 (Macintosh)",
      em: ["Person@Example.com"],
      external_id: [expect.stringMatching(/^[0-9a-f]{32}$/)],
    });
    // The account id never goes out as itself.
    expect(JSON.stringify(event)).not.toContain(USER);
    expect(d1.rows("select last_status, sent_at from ad_conversion_outbox")).toEqual([{ last_status: "accepted", sent_at: NOW }]);
  });

  it("keeps and reports nothing for a sign-up without a valid, fresh click", async () => {
    for (const [index, daexGr] of [undefined, "not-base64!", kept({ click: { oppref: "only" } }), kept({ capturedAt: NOW - 31 * 24 * 3_600_000 })].entries()) {
      expect((await handleSignupAnalyticsRequest(delivery(signup(daexGr), `msg_${index}`), env)).status).toBe(200);
    }
    expect(sent).toHaveLength(0);
    expect(d1.rows("select user_id from ad_attributions")).toEqual([]);
  });

  it("reports a marked sign-up with no usable click without any click data, and an unmarked one not at all", async () => {
    // Marked by the web app (the US or Canada, analytics on, no GPC), with a stale click: reported as organic.
    const stale = kept({ capturedAt: NOW - 31 * 24 * 3_600_000 });
    expect((await handleSignupAnalyticsRequest(delivery(signup(stale, { daex_gm: "1" })), env)).status).toBe(200);
    // Any other value is no mark.
    expect((await handleSignupAnalyticsRequest(delivery((() => { const marked = signup(undefined, { daex_gm: "true" }); return { ...marked, data: { ...marked.data, id: "user_other" } }; })(), "msg_2"), env)).status).toBe(200);

    expect(sent).toHaveLength(1);
    const [event] = (sent[0] as { data: Array<Record<string, unknown>> }).data;
    expect(event).toMatchObject({ event_name: "CompleteRegistration", action_source: "website" });
    expect(event?.client_context).toBeUndefined();
    expect(event?.user_data).toEqual({
      client_ip_address: "203.0.113.7",
      client_user_agent: "Mozilla/5.0 (Macintosh)",
      em: ["Person@Example.com"],
      external_id: [expect.stringMatching(/^[0-9a-f]{32}$/)],
    });
    expect(d1.rows("select user_id, organic from ad_attributions")).toEqual([{ user_id: USER, organic: 1 }]);
  });

  it("reports a one-step sign-up without an address, since the one Clerk saw is this Worker's", async () => {
    const body = signup(kept());
    expect((await handleSignupAnalyticsRequest(delivery({ ...body, data: { ...body.data, external_accounts: [], private_metadata: { daex_signup_method: "github" } } }), env)).status).toBe(200);
    const [event] = (sent[0] as { data: Array<Record<string, unknown>> }).data;
    expect(event?.user_data).toMatchObject(CLICK);
    expect(Object.keys(event?.user_data as object).filter((key) => key.startsWith("client_"))).toEqual([]);
  });

  it("reports only the first paid plan, never after ads are turned off, and retries inside the dedupe window with the same event", async () => {
    gateway = () => new Response("busy", { status: 429, headers: { "retry-after": "120" } });
    await handleSignupAnalyticsRequest(delivery(signup(kept())), env);
    expect(sent).toHaveLength(1);

    // The cron sends it again after Retry-After, unchanged.
    gateway = () => Response.json({ results: [{ status: "accepted" }] });
    await runGravityAdvertiserCron(env, NOW + 60_000, NOW + 60_000);
    expect(sent).toHaveLength(1);
    await runGravityAdvertiserCron(env, NOW + 121_000, NOW + 121_000);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);

    const subscribe = { userId: USER, eventName: "Subscribe" as const, eventKey: "first-paid-plan", eventTimeMs: NOW, value: 20 };
    await reportGravityConversion(env, undefined, subscribe, NOW);
    await reportGravityConversion(env, undefined, { ...subscribe, eventKey: "first-paid-plan-again" }, NOW);
    const subscribes = sent.map((body) => (body.data as Array<Record<string, unknown>>)[0]).filter((event) => event?.event_name === "Subscribe");
    expect(subscribes).toHaveLength(1);
    expect(subscribes[0]?.custom_data).toMatchObject({ value: 20, currency: "USD" });

    // Turning ads off is the account's opt-out: a queued conversion is dropped, not sent.
    d1.exec("update ad_attributions set subscribed_at = null where user_id = ?", USER);
    d1.exec("insert into cloud_sponsored_consent (user_id, consent, decided_at) values (?, 'declined', ?)", USER, NOW);
    await reportGravityConversion(env, undefined, { ...subscribe, eventKey: "after-opt-out" }, NOW);
    expect(sent.filter((body) => (body.data as Array<Record<string, unknown>>)[0]?.event_name === "Subscribe")).toHaveLength(1);
  });

  it("reports an ad-brought account's first agent run once, as an app event, and answers every account the same", async () => {
    const run = (userId: string) => routeFirstAgentRun(new Request("https://directory.test/cloud/first-agent-run", { method: "POST" }), "/cloud/first-agent-run", env, userId, undefined, NOW);
    // An account no ad brought: the same empty 204, and nothing goes out.
    const other = await run("user_organic");
    expect(other?.status).toBe(204);
    expect(await other?.text()).toBe("");
    expect(sent).toHaveLength(0);

    // A run that arrives before the account's sign-up is recorded waits for it, then is reported with its own time.
    expect((await run(USER))?.status).toBe(204);
    expect(sent).toHaveLength(0);
    await handleSignupAnalyticsRequest(delivery(signup(kept())), env);
    // Every computer of the account reports its first run; only the first counts.
    for (let i = 0; i < 3; i += 1) expect((await run(USER))?.status).toBe(204);
    const runs = sent.map((body) => (body.data as Array<Record<string, unknown>>)[0]).filter((event) => event?.event_name === "FirstAgentRun");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ action_source: "app", event_time: Math.floor(NOW / 1000), user_data: { ...CLICK, em: ["Person@Example.com"] } });
    expect(runs[0]).not.toHaveProperty("event_source_url");
    expect(d1.rows("select user_id from ad_first_agent_runs")).toEqual([{ user_id: "user_organic" }]);
  });

  it("reports ReturnedSecondDay once when an attributed account runs an agent 20+ hours after its first run, and respects opt-out", async () => {
    const runAt = (userId: string, atMs: number) =>
      routeFirstAgentRun(new Request("https://directory.test/cloud/first-agent-run", { method: "POST" }), "/cloud/first-agent-run", env, userId, undefined, atMs);

    await handleSignupAnalyticsRequest(delivery(signup(kept())), env);
    expect((await runAt(USER, NOW))?.status).toBe(204);
    // Same day (< 20h after first run): does not report ReturnedSecondDay yet.
    expect((await runAt(USER, NOW + SECOND_DAY_RETURN_MIN_GAP_MS - 60_000))?.status).toBe(204);
    expect(sent.map((body) => (body.data as Array<Record<string, unknown>>)[0]?.event_name)).toEqual([
      "CompleteRegistration",
      "FirstAgentRun",
    ]);

    // 20+ hours later: reports ReturnedSecondDay once, as an app event.
    const day2 = NOW + SECOND_DAY_RETURN_MIN_GAP_MS;
    expect((await runAt(USER, day2))?.status).toBe(204);
    expect((await runAt(USER, day2 + 24 * 3_600_000))?.status).toBe(204);
    const returns = sent.map((body) => (body.data as Array<Record<string, unknown>>)[0]).filter((event) => event?.event_name === "ReturnedSecondDay");
    expect(returns).toHaveLength(1);
    expect(returns[0]).toMatchObject({ action_source: "app", event_time: Math.floor(day2 / 1000), user_data: { ...CLICK, em: ["Person@Example.com"] } });
    expect(returns[0]).not.toHaveProperty("event_source_url");

    // Opted-out account does not queue or send ReturnedSecondDay (tested with a fresh user so outbox dedupe cannot mask it).
    const optedOutUser = "user_gravity_opted_out";
    const optedOutSignup = signup(kept());
    await handleSignupAnalyticsRequest(delivery({ ...optedOutSignup, data: { ...optedOutSignup.data, id: optedOutUser } }, "msg_opted_out"), env);
    expect((await runAt(optedOutUser, NOW))?.status).toBe(204);
    d1.exec("insert into cloud_sponsored_consent (user_id, consent, decided_at) values (?, 'declined', ?)", optedOutUser, NOW + 60_000);
    expect((await runAt(optedOutUser, day2))?.status).toBe(204);
    expect(sent.filter((body) => (body.data as Array<Record<string, unknown>>)[0]?.event_name === "ReturnedSecondDay")).toHaveLength(1);
    expect(d1.rows("select event_key from ad_conversion_outbox where user_id = ? and event_key like 'ReturnedSecondDay:%'", optedOutUser)).toEqual([]);

    // Delayed sign-up webhook arriving after both day-1 and day-2 runs replays both conversions with their original run times.
    const delayedUser = "user_gravity_delayed";
    const delayedDay2 = NOW + SECOND_DAY_RETURN_MIN_GAP_MS + 3_600_000;
    expect((await runAt(delayedUser, NOW))?.status).toBe(204);
    expect((await runAt(delayedUser, delayedDay2))?.status).toBe(204);
    const delayedSignup = signup(kept());
    await handleSignupAnalyticsRequest(delivery({ ...delayedSignup, data: { ...delayedSignup.data, id: delayedUser } }, "msg_delayed"), env);
    const delayedReturns = sent
      .map((body) => (body.data as Array<Record<string, unknown>>)[0])
      .filter((event) => event?.event_name === "ReturnedSecondDay" && event?.event_time === Math.floor(delayedDay2 / 1000));
    expect(delayedReturns).toHaveLength(1);
    expect(d1.rows("select user_id from ad_first_agent_runs where user_id = ?", delayedUser)).toEqual([]);
  });

  it("gives up on an event Gravity rejects, and account deletion removes the click and its reports", async () => {
    gateway = () => new Response("{\"detail\":\"bad\"}", { status: 422 });
    await handleSignupAnalyticsRequest(delivery(signup(kept())), env);
    await runGravityAdvertiserCron(env, NOW + 3_600_000, NOW + 3_600_000);
    expect(sent).toHaveLength(1);
    expect(d1.rows("select last_status, next_attempt_at from ad_conversion_outbox")).toEqual([{ last_status: "rejected_422", next_attempt_at: null }]);

    await deleteGravityAdvertiserAccount(env.DB, USER);
    expect(d1.rows("select user_id from ad_attributions")).toEqual([]);
    expect(d1.rows("select user_id from ad_conversion_outbox")).toEqual([]);
  });
  it("sends nothing Clerk has not confirmed is a real outside account, asks Clerk to redeliver a sign-up it could not save, and reports a purchase made before the sign-up arrived", async () => {
    // Clerk down through the last try: given up, never sent unchecked.
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => (
      url.startsWith("https://api.clerk.com/v1/users/") ? new Response("down", { status: 503 }) : realFetch(url, init))));
    await handleSignupAnalyticsRequest(delivery(signup(kept())), env);
    for (let hours = 1; hours <= 41; hours += 1) await runGravityAdvertiserCron(env, NOW + hours * 3_600_000, NOW + hours * 3_600_000);
    expect(sent).toHaveLength(0);
    expect(String(d1.rows("select last_status from ad_conversion_outbox")[0]?.last_status)).toMatch(/^gave_up:/);
    vi.stubGlobal("fetch", realFetch);

    // A failed save answers 502, so Clerk delivers again; the redelivery reports it once.
    d1.exec("delete from ad_attributions");
    d1.exec("delete from ad_conversion_outbox");
    d1.exec("alter table ad_conversion_outbox rename to outbox_away");
    expect((await handleSignupAnalyticsRequest(delivery(signup(kept()), "msg_2"), env)).status).toBe(502);
    d1.exec("alter table outbox_away rename to ad_conversion_outbox");
    await handleSignupAnalyticsRequest(delivery(signup(kept()), "msg_3"), env);
    await handleSignupAnalyticsRequest(delivery(signup(kept()), "msg_4"), env);
    const names = () => sent.map((body) => (body.data as Array<Record<string, unknown>>)[0]?.event_name);
    expect(names()).toEqual(["CompleteRegistration"]);

    // The account already paid when its sign-up was kept: the cron reports the first paid plan.
    d1.exec(`insert into cloud_accounts (user_id, plan, paid_plan, included_milli, period_start, period_end, created_at, updated_at) values (?, 'paid', 'pro', 0, ?, ?, ?, ?)`, USER, NOW, NOW + 30 * 86_400_000, NOW, NOW);
    await runGravityAdvertiserCron(env, NOW + 60_000, NOW + 60_000);
    await runGravityAdvertiserCron(env, NOW + 120_000, NOW + 120_000);
    expect(names()).toEqual(["CompleteRegistration", "Subscribe"]);
  });
});
