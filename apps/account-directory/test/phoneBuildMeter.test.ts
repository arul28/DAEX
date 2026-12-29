import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { liveUsedWithPhones } from "../src/cloud/credits";
import { loadAccount } from "../src/cloud/store";
import { deleteAccountPhone } from "../src/cloud/phones";
import { recordRevylDayCosts } from "../src/cloud/phoneRevyl";
import { unverifiedSummary } from "../src/cloud/unverifiedBackstop";
import { mintToken } from "./jwks";
import { buildCloudHarness, DAY, HOUR, MINUTE, NOW, OWNER, seedAccount, type Harness, type Row } from "./cloudAccountHarness";

const sentry = vi.hoisted(() => vi.fn());
vi.mock("@sentry/cloudflare", async (o) => ({ ...(await o<typeof import("@sentry/cloudflare")>()), captureMessage: sentry }));

const APP = "11111111-1111-4111-8111-111111111111";
const PERIOD = NOW - 8 * DAY;
const SECOND_MS = 1000;
const source = { source_key: `org/x/build-sources/${APP}/a.tar.gz`, cache_key: "proj-1" };

let clock = NOW;
let token: string;
let harness: Harness;
/** Revyl: what its next status answers, the usage it bills by day, and what it was asked. */
let revyl: { start: number; status: Record<string, unknown>; bill: Record<string, number>; calls: string[]; onStart?: () => Promise<void> };
let events: Row[];

const setting = (key: string, value: string) => harness.insert("cloud_settings", { key, value, updated_at: NOW - DAY });
const account = () => harness.row("select * from cloud_accounts where user_id = ?", OWNER) as { used_milli: number; period_end: number; phone_allowance_gen: number };
const build = () => harness.row("select * from cloud_phone_builds order by started_at desc limit 1") as Row & { id: string; job: string };
const call = (action: string, body: Row, extra: Row = {}) =>
  harness.send(OWNER, "POST", "/cloud/phone/call", { action, body, providers: ["nomac", "revyl"], builds: ["expo"], buildCredits: true, ...extra });
const start = (extra: Row = {}) => call("build.start", source, extra);
const status = () => call("build.status", { job: build().job });
const codeOf = async (answer: Response) => [answer.status, ((await answer.json()) as { error?: { code: string } }).error?.code];
const running = (seconds: number) => { revyl.status = { status: "running", duration_ms: seconds * SECOND_MS }; };
const ended = (seconds: number | null, word = "success") => { revyl.status = { status: word, duration_ms: seconds == null ? null : seconds * SECOND_MS }; };

function seed(plan: "free" | "plus" | "pro", overrides: Row = {}) {
  seedAccount(harness, OWNER, {
    ...(plan === "free" ? { plan: "free" } : { plan: "paid", paid_plan: plan, stripe_status: "active", stripe_customer_id: "cus_1", stripe_subscription_id: "sub_1" }),
    period_start: PERIOD, included_milli: 100_000, used_milli: 0, extra_enabled: 0, ...overrides,
  });
}

beforeEach(async () => {
  clock = NOW;
  token = await mintToken({ sub: OWNER });
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  harness = buildCloudHarness({ getToken: () => token, getClock: () => clock });
  Object.assign(harness.env, { NOMAC_API_KEY: "nmk_test", REVYL_PARTNER_API_KEY: "rvl_test", CLOUD_PHONE_ACCESS: "all", CLOUD_PHONE_REVYL: "on", PRICING_V3: "all" });
  setting("free_github_gate", "open");
  setting("pricing_v3", "all");
  harness.insert("cloud_phone_revyl", { user_id: OWNER, external_id: `ade-${OWNER}`, app_id: APP, created_at: clock, updated_at: clock });
  revyl = { start: 200, status: { status: "queued" }, bill: {}, calls: [] };
  events = [];
  const network = harness.net.fetchStub;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (/posthog/.test(url)) {
      const body = JSON.parse(String(init?.body)) as Row;
      events.push(...((body.batch as Row[] | undefined) ?? [body]));
      return Response.json({ status: 1 });
    }
    if (!url.startsWith("https://backend.revyl.ai/")) return network(input, init);
    const path = new URL(url).pathname.replace("/api/v1", "");
    if (path.endsWith("/session-credentials")) return Response.json({ credential: { secret: "rvs_test" } }, { status: 201 });
    if (path === "/partner/usage") return Response.json({ meters: [{ meter: "ios_build_seconds", unit_price_usd: 0.001 }] });
    if (path.endsWith("/usage")) return Response.json({ usage: [{ feature: "ios_build_seconds", seconds: revyl.bill[new URL(url).searchParams.get("from")!.slice(0, 10)] ?? 0 }] });
    revyl.calls.push(`${init?.method ?? "GET"} ${path}`);
    if (path === "/apps/remote") {
      await revyl.onStart?.();
      return Response.json(revyl.start < 300 ? { build_job_id: crypto.randomUUID() } : { detail: "no" }, { status: revyl.start });
    }
    if (path.endsWith("/status")) return Response.json(revyl.status);
    if (init?.method === "DELETE" && path.startsWith("/apps/remote/")) return Response.json({ cancelled: true });
    return Response.json({ detail: "Not Found" }, { status: 404 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Simulator builds use credits by the second", () => {
  it.each([{ plan: "free" as const }, { plan: "pro" as const }])("a 60 s build charges 5 credits on $plan, once, however often its end is read", async ({ plan }) => {
    seed(plan);
    expect((await start()).status).toBe(200);
    // Three minutes in the queue are free.
    clock += 3 * MINUTE;
    await status();
    await harness.tick();
    expect(account().used_milli).toBe(0);
    running(0);
    await status();
    clock += 60 * SECOND_MS;
    ended(60);
    await Promise.all([status(), status(), harness.tick()]);
    await status();
    await harness.tick();
    expect(account().used_milli).toBe(500);
    expect(build()).toMatchObject({ kind: "simulator", status: "success", metered_seconds: 60, credited_milli: 500, rate_milli: 500 });
  });

  it("a minute an ad covers charges 4 credits, before any phone exists", async () => {
    Object.assign(harness.env, { GRAVITY_API_KEY: "gravity-key", GRAVITY_ADS: "all", GRAVITY_CARDS: "all" });
    setting("gravity_ads", "all");
    seed("pro");
    harness.insert("cloud_sponsored_consent", { user_id: OWNER, consent: "granted", email_hash: "e".repeat(64), decided_at: NOW - DAY, notice_seen_at: NOW - DAY });
    expect((await start({ chatId: "chat-1" })).status).toBe(200);
    expect(harness.rows("select chat_id from cloud_phone_chats where phone_id = ?", `build:${build().id}`)).toEqual([{ chat_id: "chat-1" }]);
    harness.insert("cloud_ad_targets", { target: `phone:build:${build().id}`, user_id: OWNER, proof_at: clock, updated_at: clock });
    running(0);
    await status();
    clock += 60 * SECOND_MS;
    ended(60);
    await status();
    expect(account().used_milli).toBe(400);
    expect(harness.rows("select phone_id from cloud_phones")).toEqual([]);
  });

  it.each([
    { name: "a failed build charges what it ran", end: "failed", ran: 90, charged: 750 },
    { name: "a cancelled build charges what it ran", end: "cancelled", ran: 90, charged: 750 },
    { name: "a build cancelled in the queue charges nothing", end: "cancelled", ran: 0, charged: 0 },
    { name: "a build that failed with no run time, and was never seen running, charges nothing", end: "failed", ran: null, charged: 0 },
    { name: "a build that worked with no run time, and was never seen running, charges no queue time", end: "success", ran: null, charged: 0 },
  ])("$name", async ({ end, ran, charged }) => {
    seed("pro");
    await start();
    clock += 2 * MINUTE;
    ended(ran, end);
    await status();
    expect(account().used_milli).toBe(charged);
  });

  it("a start Revyl refuses, and one from a DAEX that can't ask first, charge nothing and leave no claim", async () => {
    seed("pro");
    expect(await codeOf(await start({ buildCredits: undefined }))).toEqual([409, "phone_needs_update"]);
    expect(revyl.calls).toEqual([]);
    revyl.start = 400;
    expect((await start()).status).toBe(400);
    expect(harness.rows("select id from cloud_phone_builds")).toEqual([]);
    expect(account().used_milli).toBe(0);
    // An older DAEX still follows a build that runs.
    revyl.start = 200;
    await start();
    expect((await call("build.status", { job: build().job }, { buildCredits: undefined })).status).toBe(200);
  });

  it("a Stop ends the account's own simulator build and charges what it ran, and never touches a release", async () => {
    seed("pro");
    await start();
    running(0);
    await status();
    clock += 90 * SECOND_MS;
    ended(90, "cancelled");
    const cancel = (job: string) => call("build.cancel", { job });
    expect(await (await cancel(crypto.randomUUID())).json()).toEqual({ cancelled: false });
    const { job } = build();
    harness.exec("update cloud_phone_builds set kind = 'release'");
    expect(await (await cancel(job)).json()).toEqual({ cancelled: false });
    expect(revyl.calls.filter((made) => made.startsWith("DELETE"))).toEqual([]);
    harness.exec("update cloud_phone_builds set kind = 'simulator'");
    expect(await (await cancel(job)).json()).toEqual({ cancelled: true });
    await cancel(job);
    expect(revyl.calls.filter((made) => made.startsWith("DELETE"))).toEqual([`DELETE /apps/remote/${job}`]);
    expect(build()).toMatchObject({ status: "cancelled", credited_milli: 750 });
    expect(account().used_milli).toBe(750);
  });

  it("a build nobody follows is charged and ended by the minute tick, never past its grant", async () => {
    // Three minutes of credits are left.
    seed("pro", { used_milli: 98_500 });
    await start();
    expect(build()).toMatchObject({ reserved_seconds: 180 });
    running(0);
    await harness.tick();
    clock += 10 * MINUTE;
    ended(400);
    await harness.tick();
    expect(build()).toMatchObject({ status: "success", metered_seconds: 180, seconds: 400 });
    expect(account().used_milli).toBe(100_000);
  });

  it("a build that runs through the period's turn charges each period its own part", async () => {
    const periodEnd = Date.UTC(2026, 11, 1);
    seed("free", { period_start: Date.UTC(2026, 10, 1), period_end: periodEnd });
    clock = periodEnd - 2 * MINUTE;
    await start();
    running(0);
    await status();
    clock += 3 * MINUTE;
    await loadAccount(harness.env, OWNER, clock);
    // The turn charged the ending period its three minutes; the new one starts at nothing.
    expect(account().period_end).toBeGreaterThan(periodEnd);
    expect(build()).toMatchObject({ credited_milli: 1500 });
    clock += MINUTE;
    // Its time since the turn counts in the balance before it is charged.
    expect(await liveUsedWithPhones(harness.env, await loadAccount(harness.env, OWNER, clock), clock)).toBe(500);
    const seen = await (await harness.send(OWNER, "GET", "/cloud/phone?providers=nomac,revyl")).json() as { minutes: { left: number } };
    expect(seen.minutes.left).toBe(Math.floor((account() as unknown as { included_milli: number }).included_milli / 500) - 1);
    ended(240);
    await status();
    await harness.tick();
    expect(account().used_milli).toBe(500);
    expect(build()).toMatchObject({ metered_seconds: 240, credited_milli: 2000 });
  });

  it("two starts at once make one build, and a phone that changed the account's credits meanwhile is counted", async () => {
    seed("pro", { used_milli: 99_000 });
    let second: Response | undefined;
    revyl.onStart = async () => { second = await start(); };
    expect((await start()).status).toBe(200);
    expect(second!.status).toBe(409);
    expect(harness.rows("select id from cloud_phone_builds")).toHaveLength(1);
    expect(build()).toMatchObject({ reserved_seconds: 120 });
  });

  it("a run time from before the claim never charges more than the time since the claim", async () => {
    seed("pro");
    await start();
    clock += SECOND_MS;
    running(120);
    await status();
    expect(build()).toMatchObject({ run_started_at: clock - SECOND_MS });
  });

  it("blocking the account stops its build at the next minute tick", async () => {
    seed("pro");
    await start();
    running(0);
    await status();
    harness.insert("cloud_blocks", { user_id: OWNER, reason: "abuse", created_at: clock });
    clock += MINUTE;
    await harness.tick();
    expect(revyl.calls).toContain(`DELETE /apps/remote/${build().job}`);
  });

  it("deleting the account settles its open build before it goes", async () => {
    seed("pro");
    await start();
    running(0);
    await status();
    clock += 2 * MINUTE;
    ended(120);
    // NoMac's cleanup has no stand-in here and fails: the build is settled before it.
    await deleteAccountPhone(harness.env, OWNER).catch(() => undefined);
    expect(build()).toMatchObject({ status: "success", credited_milli: 1000 });
  });
});

describe("The allowance of install links and TestFlight builds", () => {
  it("runs out on its own: said calmly and told once, while simulator builds and phones go on", async () => {
    Object.assign(harness.env, { POSTHOG_PROJECT_TOKEN: "phc_test" });
    seed("plus");
    const past = (id: string, kind: string | null, seconds: number) =>
      harness.insert("cloud_phone_builds", { id, user_id: OWNER, provider: "revyl", started_at: PERIOD + HOUR, ended_at: PERIOD + 2 * HOUR, seconds, kind });
    // Simulator builds, rows from before builds had a kind, and phones never touch it.
    past("sim", "simulator", 50_000);
    past("old", null, 50_000);
    harness.insert("cloud_phones", { phone_id: "rv", user_id: OWNER, device: "iphone", state: "ended", created_at: PERIOD + HOUR, ended_at: PERIOD + 2 * HOUR, updated_at: PERIOD, provider: "revyl", cost_micros: 90_000_000 });
    expect((await call("build.unsigned_ipa", source)).status).toBe(200);
    expect(build()).toMatchObject({ kind: "unsigned_ipa", credits: 0, reserved_seconds: 1800 });
    ended(60);
    await status();
    expect(account().used_milli).toBe(0);

    past("ipa", "unsigned_ipa", 9_900);
    sentry.mockClear();
    events = [];
    const refused = await call("build.unsigned_ipa", source);
    expect(refused.status).toBe(503);
    const { error } = await refused.json() as { error: { code: string; message: string } };
    expect(error.code).toBe("phone_busy");
    expect(error.message).toBe("DAEX Cloud is seeing heavy usage right now, so cloud install-link and TestFlight builds are temporarily unavailable. Try again later, or build on a Mac. Your Cloud iPhone and chats still work.");
    await call("build.upload_url", { file_size: 100, unsigned_ipa: true });
    await vi.waitFor(() => expect(events.filter((event) => event.event === "cloud_build_allowance_hit").length).toBeGreaterThan(0));
    const hits = events.filter((event) => event.event === "cloud_build_allowance_hit");
    // A repeat of the attempt carries the same id, so it counts once.
    expect(new Set(hits.map((event) => event.uuid)).size).toBe(1);
    expect(hits[0]!.properties).toMatchObject({ plan: "plus", kind: "unsigned_ipa", free: false, stage: "start", allowance_micros: 10_000_000, spent_micros: 9_960_000, reserved_micros: 0 });
    expect(sentry.mock.calls.filter(([name]) => name === "cloud_build_allowance_hit")).toHaveLength(1);
    expect((await start()).status).toBe(200);
  });

  it("waits for an open build that holds the rest, and tells nobody", async () => {
    Object.assign(harness.env, { POSTHOG_PROJECT_TOKEN: "phc_test" });
    seed("plus");
    harness.insert("cloud_phone_builds", { id: "past", user_id: OWNER, provider: "revyl", started_at: PERIOD + HOUR, ended_at: PERIOD + 2 * HOUR, seconds: 9_800, kind: "release" });
    await call("build.unsigned_ipa", source);
    sentry.mockClear();
    expect(await codeOf(await call("build.unsigned_ipa", source))).toEqual([409, "build_running"]);
    expect(sentry).not.toHaveBeenCalled();
    expect(events.filter((event) => event.event === "cloud_build_allowance_hit")).toEqual([]);
  });
});

describe("A build's cost on the unverified total", () => {
  it("counts as it runs, on the day it ran, and Revyl's own bill adds only what is above it", async () => {
    seed("free");
    // Ten minutes before midnight UTC.
    clock = Date.UTC(2026, 10, 9, 23, 50);
    await start();
    running(0);
    await status();
    clock += 5 * MINUTE;
    running(300);
    await harness.tick();
    const total = async () => (await unverifiedSummary(harness.env, clock)).breakdown.revyl;
    expect(await total()).toBe(300_000);
    clock += 10 * MINUTE;
    ended(900);
    await harness.tick();
    expect(await total()).toBe(900_000);
    expect(harness.rows("select source, micros from cloud_unverified_meters where kind = 'revyl' order by source")).toEqual([
      { source: "workspace:2026-11-09", micros: 600_000 }, { source: "workspace:2026-11-10", micros: 300_000 },
    ]);
    // The bill: the same seconds the first day, 20 more the second.
    revyl.bill = { "2026-11-09": 600, "2026-11-10": 320 };
    clock = Date.UTC(2026, 10, 10, 2, 5);
    await recordRevylDayCosts(harness.env, ["2026-11-09", "2026-11-10"], clock);
    await recordRevylDayCosts(harness.env, ["2026-11-09", "2026-11-10"], clock);
    expect(await total()).toBe(920_000);
  });
});
