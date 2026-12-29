import { runInNewContext } from "node:vm";
import { phoneViewerPage } from "../src/cloud/phoneViewerPage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOUD_PHONE_ABILITIES } from "../src/cloud/contract";
import { enforcePhoneAllowance, stopPhonesDue } from "../src/cloud/phones";
import { revylRecipe, revylToolchainOf } from "../src/cloud/phoneRevylBuild";
import { unsignedIpaCommand } from "../src/cloud/phoneRevylUnsignedIpa";
import { loadAccount } from "../src/cloud/store";
import { mintToken } from "./jwks";
import { buildCloudHarness, DAY, HOUR, NEWCOMER, NOW, OTHER, OWNER, seedAccount, type Harness, type Row } from "./cloudAccountHarness";

const BUILD_APP = "11111111-1111-4111-8111-111111111111";
const BUILD_JOB = "22222222-2222-4222-8222-222222222222";
const PERIOD = NOW - 8 * DAY;

let clock = NOW;
let tokens: Record<string, string> = {};
let harness: Harness;
const originalFetch = globalThis.fetch;

const errorCode = async (answer: Response) => ((await answer.json()) as { error: { code: string } }).error.code;

function seedPhoneAccount(overrides: Row = {}): void {
  harness.env.NOMAC_API_KEY = "nmk_test";
  harness.env.CLOUD_PHONE_ACCESS = "all";
  seedAccount(harness, OWNER, {
    plan: "paid",
    paid_plan: "pro",
    stripe_status: "active",
    stripe_customer_id: "cus_1",
    stripe_subscription_id: "sub_1",
    period_start: PERIOD,
    ...overrides,
  });
}

function seedPhone(id: string, minutes: number, startedAt = PERIOD + HOUR, state = "ended", credits = true, overrides: Row = {}): void {
  harness.insert("cloud_phones", {
    phone_id: id,
    user_id: OWNER,
    device: "iphone",
    state,
    created_at: startedAt,
    ready_at: startedAt,
    ended_at: state === "ended" ? startedAt + minutes * 60_000 : null,
    billed_seconds: minutes * 60,
    cost_micros: minutes * 15_000,
    free: 0,
    updated_at: startedAt,
    credits: credits ? 1 : 0,
    credited_milli: credits ? minutes * 1000 : 0,
    ...overrides,
  });
}

function seedPhoneTester(pick: "nomac" | "revyl" | "auto" | "none", revylSwitch: "on" | "off", { free = false }: { free?: boolean } = {}): void {
  seedPhoneAccount(free ? { plan: "free", stripe_status: null, stripe_subscription_id: null } : {});
  harness.env.CLOUD_PHONE_ACCESS = "beta";
  harness.env.REVYL_PARTNER_API_KEY = "rvl_test";
  harness.env.CLOUD_PHONE_REVYL = revylSwitch;
  if (pick !== "none") harness.insert("cloud_phone_beta", { user_id: OWNER, email: "tester@example.com", added_at: clock, provider: pick === "auto" ? null : pick });
}

const buildCall = (action: string, body: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  harness.send(OWNER, "POST", "/cloud/phone/call", { action, body, buildCredits: true, providers: ["nomac", "revyl"], ...extra });

const source = { source_key: `org/x/build-sources/${BUILD_APP}/a.tar.gz`, cache_key: "proj-1" };
const revylOnly = { providers: ["revyl"], builds: ["expo"], buildCredits: true };
const startPhone = () => harness.send(OWNER, "POST", "/cloud/phone", revylOnly);
const phoneDetails = (status = "running") => ({
  id: "rev_1", status, workflow_run_id: "wf_1", device_model: "iPhone 18 Pro",
  created_at: new Date(clock).toISOString(), started_at: new Date(clock).toISOString(),
});

function revylNetwork(answer: (path: string, method: string) => Response | Promise<Response>) {
  harness.insert("cloud_phone_revyl", { user_id: OWNER, external_id: `ade-${OWNER}`, app_id: BUILD_APP, created_at: clock, updated_at: clock });
  const paths: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname.replace(/^\/api\/v1/, "");
    if (path.endsWith("/session-credentials")) {
      return Response.json({ credential: { secret: "rev_sess_secret", expires_at: new Date(clock + HOUR).toISOString() } }, { status: 201 });
    }
    if (!/^\/(execution|apps)\//.test(path)) return harness.net.fetchStub(input, init);
    paths.push(path);
    return answer(path, init?.method ?? "GET");
  });
  return paths;
}

/** Credits left for this many seconds of one phone or one build (one credit a minute: Pricing v3 is off). */
function seedCreditSecondsLeft(seconds: number) {
  seedPhoneTester("auto", "on");
  harness.exec("update cloud_accounts set paid_plan = 'plus', included_milli = 200000, used_milli = ?, extra_enabled = 0 where user_id = ?", 200_000 - Math.ceil((seconds * 1000) / 60), OWNER);
}

beforeEach(async () => {
  clock = NOW;
  tokens = Object.fromEntries(await Promise.all([OWNER, OTHER, NEWCOMER].map(async (sub) => [sub, await mintToken({ sub })])));
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  harness = buildCloudHarness({ getToken: (caller) => tokens[caller], getClock: () => clock });
  harness.insert("cloud_settings", { key: "free_github_gate", value: "open", updated_at: clock });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  globalThis.fetch = originalFetch;
});

describe("ADE Cloud iPhone hardening & provider contracts", () => {
  it("mid-session build swap refuses before stopping the live phone or burning unverified quota on freeCap, unsure start, or daily cap", async () => {
    seedPhoneTester("auto", "on", { free: true });
    seedPhone("ses_keep", 5, clock - 5 * 60_000, "live", true, { provider: "nomac" });
    let stopCalls = 0;
    const inner = harness.net.fetchStub;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/simulator/sessions/ses_keep") && method === "GET") {
        return Response.json({ session: { id: "ses_keep", state: "ready", device: "iphone", created_at: new Date(clock - 5 * 60_000).toISOString(), ready_at: new Date(clock - 5 * 60_000).toISOString() } });
      }
      if (url.endsWith("/simulator/sessions/ses_keep") && method === "DELETE") {
        stopCalls += 1;
        return Response.json({ ok: true });
      }
      return inner(input, init);
    });

    harness.insert("cloud_settings", { key: "owner_cost_limit_usd", value: "10", updated_at: clock });
    harness.insert("cloud_settings", { key: "free_cost_mtd_micros", value: "10000000", updated_at: clock });
    const headers = { "cf-connecting-ip": "198.51.100.42" };
    const freeCapRefused = await harness.send(OWNER, "POST", "/cloud/phone", { providers: ["nomac", "revyl"], builds: ["expo"] }, headers);
    expect(freeCapRefused.status).toBe(503);
    expect(stopCalls).toBe(0);
    expect(harness.row("select state from cloud_phones where phone_id = 'ses_keep'")).toEqual({ state: "live" });
    expect(harness.rows("select * from cloud_unverified_ip_windows")).toEqual([]);

    harness.exec("update cloud_accounts set plan = 'paid', paid_plan = 'pro', stripe_status = 'active', phone_start_unsure = 'nomac', phone_start_unsure_at = ? where user_id = ?", clock, OWNER);
    const unsureRefused = await harness.send(OWNER, "POST", "/cloud/phone", { providers: ["nomac", "revyl"], builds: ["expo"] }, headers);
    expect(unsureRefused.status).toBe(503);
    expect(stopCalls).toBe(0);
    expect(harness.row("select state from cloud_phones where phone_id = 'ses_keep'")).toEqual({ state: "live" });

    harness.exec("update cloud_accounts set phone_start_unsure = null, phone_start_unsure_at = null where user_id = ?", OWNER);
    const capRefused = await harness.send(OWNER, "POST", "/cloud/phone", { providers: ["nomac", "revyl"], builds: ["expo"], dailyCapMinutes: 5 }, headers);
    expect(capRefused.status).toBe(402);
    expect(await errorCode(capRefused)).toBe("spend_cap_reached");
    expect(stopCalls).toBe(0);
    expect(harness.row("select state from cloud_phones where phone_id = 'ses_keep'")).toEqual({ state: "live" });

    // Finding 2: if another build holds `phone_start_claim`, swap refuses 409 phone_starting before stopping `ses_keep`.
    harness.exec("update cloud_accounts set phone_start_claim = ? where user_id = ?", clock, OWNER);
    const busyRefused = await harness.send(OWNER, "POST", "/cloud/phone", { providers: ["nomac", "revyl"], builds: ["expo"] }, headers);
    expect([busyRefused.status, await errorCode(busyRefused)]).toEqual([409, "phone_starting"]);
    expect(stopCalls).toBe(0);
    expect(harness.row("select state from cloud_phones where phone_id = 'ses_keep'")).toEqual({ state: "live" });

    // Finding 1: with a sibling live slot and only 1.5 phone-minutes left across 2 equal-rate phones (extra credits off),
    // swap preflights sharedAllowedMinutes and refuses 402 phone_credits_out before stopping `ses_keep`, releasing the claim.
    harness.exec("update cloud_accounts set phone_start_claim = null, included_milli = 6500, used_milli = 5000, extra_enabled = 0 where user_id = ?", OWNER);
    harness.exec("update cloud_phone_beta set max_phones = 2 where user_id = ?", OWNER);
    seedPhone("ses_sibling", 0, clock, "live", true, { provider: "nomac", slot: "two" });
    const sharedCreditsRefused = await harness.send(OWNER, "POST", "/cloud/phone", { providers: ["nomac", "revyl"], builds: ["expo"] }, headers);
    expect([sharedCreditsRefused.status, await errorCode(sharedCreditsRefused)]).toEqual([402, "phone_credits_out"]);
    expect(stopCalls).toBe(0);
    expect(harness.row("select state from cloud_phones where phone_id = 'ses_keep'")).toEqual({ state: "live" });
    expect(harness.row("select phone_start_claim from cloud_accounts where user_id = ?", OWNER)).toEqual({ phone_start_claim: null });
  });

  it("build.start still enforces pause and shares the credits left with the live phone it runs beside", async () => {
    seedCreditSecondsLeft(256);
    harness.insert("cloud_phone_revyl", { user_id: OWNER, external_id: `ade-${OWNER}`, app_id: BUILD_APP, created_at: clock, updated_at: clock });
    seedPhone("rev_live", 0, clock, "live", true, { provider: "revyl", provider_ref: "wf_live" });

    let capturedTimeout: number | null = null;
    const inner = harness.net.fetchStub;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/partner/connections/") && url.includes("/session-credentials")) {
        return Response.json({ credential: { secret: "rev_sess_secret", expires_at: new Date(clock + 3_600_000).toISOString() } }, { status: 201 });
      }
      if (url.endsWith("/execution/device-sessions/rev_live")) {
        return Response.json({ id: "rev_live", status: "running", device_model: "iPhone 18 Pro", workflow_run_id: "wf_live", duration_seconds: 1, created_at: new Date(clock).toISOString(), started_at: new Date(clock).toISOString() });
      }
      if (url.endsWith("/apps/remote")) {
        capturedTimeout = (JSON.parse(String(init?.body ?? "{}")) as { timeout_seconds?: number }).timeout_seconds ?? null;
        return Response.json({ build_job_id: BUILD_JOB }, { status: 200 });
      }
      return inner(input, init);
    });

    harness.env.CLOUD_PHONES_PAUSED = "1";
    const pausedRes = await buildCall("build.start", { source_key: `org/x/build-sources/${BUILD_APP}/a.tar.gz`, cache_key: "proj-1" }, { phoneId: "rev_live" });
    expect([pausedRes.status, await errorCode(pausedRes)]).toEqual([503, "phone_paused"]);
    delete harness.env.CLOUD_PHONES_PAUSED;

    const clampedRes = await buildCall("build.start", { source_key: `org/x/build-sources/${BUILD_APP}/a.tar.gz`, cache_key: "proj-1" }, { phoneId: "rev_live" });
    expect(clampedRes.status).toBe(200);
    expect(capturedTimeout).toBe(127);
    expect(harness.row("select stop_at from cloud_phones where phone_id = 'rev_live'")).toEqual({ stop_at: clock + 128_000 });
    expect(harness.row("select reserved_seconds, seconds, metered_seconds, credited_milli from cloud_phone_builds where job = ?", BUILD_JOB))
      .toEqual({ reserved_seconds: 127, seconds: 0, metered_seconds: 0, credited_milli: 0 });

    // Under a minute each: the build is refused before Revyl hears of it.
    harness.exec("update cloud_phone_builds set ended_at = ?, status = 'success' where job = ?", clock, BUILD_JOB);
    harness.exec("update cloud_accounts set used_milli = 200000 - 1900 where user_id = ?", OWNER);
    const refusedRes = await buildCall("build.start", { source_key: `org/x/build-sources/${BUILD_APP}/a.tar.gz`, cache_key: "proj-1" }, { phoneId: "rev_live" });
    expect([refusedRes.status, await errorCode(refusedRes)]).toEqual([402, "phone_credits_out"]);
  });

  it("period rollover tightens stop_at on live credits phones atomically so stopPhonesDue stops them immediately", async () => {
    seedPhoneTester("revyl", "on");
    harness.insert("cloud_phone_revyl", { user_id: OWNER, external_id: `ade-${OWNER}`, app_id: BUILD_APP, created_at: clock, updated_at: clock });
    seedPhone("rev_cross", 10, clock - 10 * 60_000, "live", false, { provider: "revyl", provider_ref: "wf_cross" });
    harness.exec("update cloud_phones set stop_at = ? where phone_id = 'rev_cross'", clock + 60 * 60_000);

    let stoppedCross = false;
    const inner = harness.net.fetchStub;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/partner/connections/") && url.includes("/session-credentials")) {
        return Response.json({ credential: { secret: "rev_sess_secret", expires_at: new Date(clock + 3_600_000).toISOString() } }, { status: 201 });
      }
      if (url.endsWith("/execution/device-sessions/rev_cross")) {
        return Response.json({ id: "rev_cross", status: stoppedCross ? "stopped" : "running", device_model: "iPhone 18 Pro", workflow_run_id: "wf_cross", duration_seconds: 600, created_at: new Date(clock - 10 * 60_000).toISOString(), started_at: new Date(clock - 10 * 60_000).toISOString() });
      }
      if (url.endsWith("/execution/device/sessions/rev_cross/stop")) {
        stoppedCross = true;
        return Response.json({ ok: true, status: "stopped" }, { status: 200 });
      }
      return inner(input, init);
    });

    const accountBefore = harness.row("select period_end from cloud_accounts where user_id = ?", OWNER) as { period_end: number };
    clock = accountBefore.period_end + 1_000;
    await loadAccount(harness.env, OWNER, clock);

    const afterRoll = harness.row("select stop_at from cloud_phones where phone_id = 'rev_cross'") as { stop_at: number | null };
    expect(afterRoll.stop_at).not.toBeNull();
    expect(afterRoll.stop_at!).toBeLessThanOrEqual(clock);

    await stopPhonesDue(harness.env, clock);
    expect(stoppedCross).toBe(true);
    expect(harness.row("select state from cloud_phones where phone_id = 'rev_cross'")).toEqual({ state: "ended" });
  });

  it("revylToolchainOf maps Xcode 26.6 to iOS 26.5, and Revyl start forwards initialLocale & skips redundant calls", async () => {
    seedPhoneTester("auto", "on");
    expect(revylToolchainOf("ios-macos-26-xcode-26.6")).toEqual({ xcode: "26.6", sdk: "iOS 26.5" });
    expect(revylToolchainOf("ios-macos-26-xcode-27.2")).toEqual({ xcode: "27.2", sdk: "iOS 27.2" });

    const simRecipe = revylRecipe(BUILD_APP, {
      sub: ".",
      scheme: null,
      configuration: "Debug",
      clean: false,
      prebuilt: false,
      expo: true,
      image: "ios-macos-26-xcode-27.2",
      cacheKey: "sim-1",
      lockfiles: ["package-lock.json", "ios/Podfile.lock"],
    }) as { build_steps: Array<{ command: string }>; caches: Array<{ key: string; paths: string[] }> };
    expect(simRecipe.build_steps[0]!.command).toContain("COMPILER_INDEX_STORE_ENABLE=NO DEBUG_INFORMATION_FORMAT=dwarf");
    expect(simRecipe.build_steps[0]!.command).toContain("pod install --no-repo-update || pod install");
    expect(simRecipe.caches.find((c) => c.key === "pods-sim-1")?.paths).toContain("~/Library/Caches/CocoaPods");
    const ipaCmd = unsignedIpaCommand({ sub: ".", scheme: "App", configuration: "Release", clean: false, expo: false });
    expect(ipaCmd).not.toContain("DEBUG_INFORMATION_FORMAT=dwarf");

    harness.exec("update cloud_phone_beta set provider = 'revyl' where user_id = ?", OWNER);
    harness.insert("cloud_phone_revyl", { user_id: OWNER, external_id: `ade-${OWNER}`, app_id: BUILD_APP, created_at: clock, updated_at: clock });
    const revylCalls: string[] = [];
    let startPayload: Record<string, unknown> | null = null;
    const inner = harness.net.fetchStub;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/partner/connections/") && url.includes("/session-credentials")) {
        return Response.json({ credential: { secret: "rev_sess_secret", expires_at: new Date(clock + 3_600_000).toISOString() } }, { status: 201 });
      }
      if (url.includes("/execution/")) {
        revylCalls.push(new URL(url).pathname);
      }
      if (url.endsWith("/execution/device-sessions/active")) return Response.json({ sessions: [] });
      if (url.endsWith("/execution/start_device")) {
        startPayload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return Response.json({ session_id: "rev_fast_1", workflow_run_id: "wf_fast_1", status: "starting", device_model: "iPad Pro 13-inch (M4)" }, { status: 200 });
      }
      return inner(input, init);
    });
    const fastStart = await harness.send(OWNER, "POST", "/cloud/phone", { providers: ["revyl"], device: "ipad", initialLocale: "ja_JP" });
    expect(fastStart.status).toBe(200);
    expect(startPayload).toMatchObject({
      device_model: "iPad Pro 13-inch (M4)",
      os_version: "iOS 27.0",
      run_config: { diagnostics_mode: "standard", execution_mode: { initial_locale: "ja_JP" } },
    });
    expect(revylCalls).toEqual(["/api/v1/execution/device-sessions/active", "/api/v1/execution/start_device"]);
  });
});

describe("Every plan has every ability", () => {
  it("a free plan is offered each ability with none held for paid plans, and a start that needs one runs on Revyl", async () => {
    seedPhoneTester("auto", "on", { free: true });
    harness.env.NOMAC_API_KEY = "nmk_test";
    const state = await (await harness.send(OWNER, "GET", "/cloud/phone?providers=nomac,revyl")).json() as { abilities?: string[]; onRequest?: string[]; lacks?: string[]; paidOnly?: string[] };
    expect(state.paidOnly ?? []).toEqual([]);
    expect(state.lacks ?? []).toEqual([]);
    expect(new Set([...(state.abilities ?? []), ...(state.onRequest ?? [])])).toEqual(new Set(CLOUD_PHONE_ABILITIES));
    const paths = revylNetwork((path) => Response.json(path.endsWith("/active") ? { sessions: [] } : { ...phoneDetails(), session_id: "rev_1" }));
    const needs = ["perf", "shake", "orientation", "pinch", "network", "a11yAudit", "a11ySettings", "deviceState"];
    const started = await harness.send(OWNER, "POST", "/cloud/phone", { providers: ["nomac", "revyl"], needs });
    expect(started.status).toBe(200);
    expect(await started.json()).toMatchObject({ provider: "revyl" });
    expect(paths).toContain("/execution/start_device");
  });

  it.each([
    { name: "a need NoMac can't do runs on Revyl", body: { needs: ["shake"] }, status: 200 },
    { name: "an app NoMac can't build runs on Revyl", body: { builds: ["expo"] }, status: 200 },
    { name: "a start NoMac could do is busy, never Revyl's", body: { device: "iphone" }, status: 503 },
  ])("a free plan's start while NoMac can't start phones: $name", async ({ body, status }) => {
    seedPhoneTester("auto", "on", { free: true });
    delete harness.env.NOMAC_API_KEY;
    const paths = revylNetwork((path) => Response.json(path.endsWith("/active") ? { sessions: [] } : { ...phoneDetails(), session_id: "rev_1" }));
    const started = await harness.send(OWNER, "POST", "/cloud/phone", { providers: ["nomac", "revyl"], ...body });
    expect(started.status).toBe(status);
    if (status === 503) {
      expect(await errorCode(started)).toBe("phone_busy");
      expect(paths).toEqual([]);
    }
  });
});

describe("Revyl session admission and views", () => {
  it("adopts an untracked live session on a clean start without dispatching a second phone", async () => {
    seedPhoneTester("revyl", "on");
    const paths = revylNetwork((path) => path.endsWith("/active")
      ? Response.json({ sessions: [{ platform: "ios", id: "rev_1" }] })
      : Response.json(phoneDetails()));
    const response = await startPhone();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ reused: true });
    expect(paths).toEqual(["/execution/device-sessions/active", "/execution/device-sessions/rev_1"]);
    expect(harness.row("select phone_id, state from cloud_phones")).toEqual({ phone_id: "rev_1", state: "live" });
  });

  it.each([
    { status: "failed", model: "iphone", expected: 502 },
    { status: "stopped", model: "iphone", expected: 502 },
    { status: "mystery", model: "iphone", expected: 502 },
    { status: "running", model: "unrecognized", expected: 502 },
    { status: "running", model: "ipad", expected: 409 },
    { status: undefined, model: "iphone", expected: 502 },
    { status: "running", model: undefined, expected: 409 },
  ])("stops and settles a rejected start with status $status and model $model", async ({ status, model, expected }) => {
    seedPhoneTester("revyl", "on");
    let stopped = false;
    const paths = revylNetwork((path) => {
      if (path.endsWith("/active")) return Response.json({ sessions: [] });
      if (path.endsWith("/start_device")) return Response.json({ session_id: "rev_1", workflow_run_id: "wf_1", status, device_model: model });
      if (path.endsWith("/stop")) {
        stopped = true;
        return Response.json({ ok: true });
      }
      if (stopped) return Response.json({ ...phoneDetails("stopped"), duration_seconds: 3 });
      return Response.json({ ...phoneDetails(status ?? "failed"), device_model: model ?? "ipad" });
    });
    expect((await startPhone()).status).toBe(expected);
    if (!status || !model) expect(paths[2]).toBe("/execution/device-sessions/rev_1");
    expect(paths).toContain("/execution/device/sessions/rev_1/stop");
    expect(harness.row("select state, billed_seconds from cloud_phones")).toEqual({ state: "ended", billed_seconds: 3 });
    expect(harness.rows("select * from cloud_phone_start_reservations")).toEqual([]);
    expect(harness.row("select phone_start_unsure, phone_start_claim from cloud_accounts where user_id = ?", OWNER))
      .toEqual({ phone_start_unsure: null, phone_start_claim: null });
  });

  it("keeps an immediately due cleanup row if stopping a rejected start fails", async () => {
    seedPhoneTester("revyl", "on");
    let stops = 0;
    revylNetwork((path) => {
      if (path.endsWith("/active")) return Response.json({ sessions: [] });
      if (path.endsWith("/start_device")) return Response.json({ ...phoneDetails(), session_id: "rev_1", device_model: "ipad" });
      if (path.endsWith("/stop")) return Response.json({}, { status: ++stops === 1 ? 503 : 200 });
      return Response.json(phoneDetails(stops === 2 ? "stopped" : "running"));
    });
    expect((await startPhone()).status).toBe(409);
    expect(harness.row("select state, stop_at, max_end_at from cloud_phones")).toEqual({ state: "live", stop_at: clock, max_end_at: clock });
    await stopPhonesDue(harness.env, clock);
    expect(stops).toBe(2);
    expect(harness.row("select state from cloud_phones")).toEqual({ state: "ended" });
  });

  it.each(["stop_at", "max_end_at", "provider", "missing_ref", "during_view"])("blocks stale controls at %s and never records a person", async (reason) => {
    seedPhoneTester("revyl", "on");
    seedPhone("rev_1", 0, clock, "live", false, {
      provider: "revyl", provider_ref: reason === "missing_ref" ? null : "wf_1",
      stop_at: reason === "stop_at" ? clock : clock + HOUR,
      max_end_at: reason === "max_end_at" ? clock : clock + HOUR,
    });
    let stopped = reason === "provider" || reason === "missing_ref";
    const paths = revylNetwork((path) => {
      if (path.includes("worker-connection")) {
        harness.exec("update cloud_phones set state = 'ended' where phone_id = 'rev_1'");
        return Response.json({ whep_url: "https://stream.example/view" });
      }
      if (path.endsWith("/stop")) stopped = true;
      return Response.json(phoneDetails(stopped ? "stopped" : "running"));
    });
    const response = await harness.send(OWNER, "POST", "/cloud/phone/view", { phoneId: "rev_1" });
    expect([response.status, await errorCode(response)]).toEqual([409, "phone_not_running"]);
    expect(paths.some((path) => path.includes("worker-connection"))).toBe(reason === "during_view");
    expect(harness.row("select state, person_at from cloud_phones")).toEqual({ state: "ended", person_at: null });
  });

  it("reads a live phone before opening its controls and records the viewer", async () => {
    seedPhoneTester("revyl", "on");
    seedPhone("rev_1", 0, clock, "live", false, { provider: "revyl", provider_ref: "wf_1", stop_at: clock + HOUR });
    const paths = revylNetwork((path) => Response.json(path.includes("worker-connection") ? { whep_url: "https://stream.example/view" } : phoneDetails()));
    expect((await harness.send(OWNER, "POST", "/cloud/phone/view", {})).status).toBe(200);
    expect(paths).toEqual(["/execution/device-sessions/rev_1", "/execution/streaming/worker-connection/wf_1"]);
    expect(harness.row("select person_at from cloud_phones")).toEqual({ person_at: clock });
  });
});

describe("Credits of phones and builds together", () => {
  it.each(["phone", "build"])("admits only the first consumer of the last minute when the %s starts first", async (first) => {
    seedCreditSecondsLeft(60);
    const build = () => buildCall("build.start", source, revylOnly);
    let concurrent: Response | undefined;
    const paths = revylNetwork(async (path) => {
      if (path.endsWith("/active")) return Response.json({ sessions: [] });
      if (path.endsWith("/start_device")) {
        concurrent = await build();
        return Response.json({ ...phoneDetails(), session_id: "rev_1" });
      }
      if (path.endsWith("/remote")) {
        concurrent = await startPhone();
        return Response.json({ build_job_id: BUILD_JOB });
      }
      return Response.json(phoneDetails());
    });
    const winner = await (first === "phone" ? startPhone() : build());
    expect(winner.status).toBe(200);
    expect(concurrent?.status).toBe(409);
    expect(harness.row("select phone_start_claim from cloud_accounts where user_id = ?", OWNER)).toEqual({ phone_start_claim: null });
    // Shared with what runs, less than a minute is left for the other.
    const retry = await (first === "phone" ? build() : startPhone());
    expect([retry.status, await errorCode(retry)]).toEqual([402, "phone_credits_out"]);
    expect(paths.filter((path) => path.endsWith("/start_device") || path.endsWith("/remote"))).toHaveLength(1);
    if (first === "phone") expect(harness.row("select stop_at from cloud_phones where state = 'live'")).toEqual({ stop_at: clock + 60_000 });
    else expect(harness.row("select reserved_seconds from cloud_phone_builds")).toEqual({ reserved_seconds: 60 });
  });

  it("holds back the credits an open build was granted before it grants a phone its time", async () => {
    seedCreditSecondsLeft(300);
    harness.insert("cloud_phone_builds", { id: "running", user_id: OWNER, provider: "revyl", started_at: clock, kind: "simulator", credits: 1, reserved_seconds: 180 });
    revylNetwork((path) => Response.json(path.endsWith("/active") ? { sessions: [] } : { ...phoneDetails(), session_id: "rev_1" }));
    expect((await startPhone()).status).toBe(200);
    expect(harness.row("select stop_at from cloud_phones where state = 'live'")).toEqual({ stop_at: clock + 120_000 });
  });

  it("keeps a phone and a build beside it within the daily cap after the credits are counted again", async () => {
    seedCreditSecondsLeft(6 * 3600);
    let refused = false;
    const createdAt = clock;
    const paths = revylNetwork((path) => {
      if (path.endsWith("/active")) return Response.json({ sessions: [] });
      if (path.endsWith("/remote")) return Response.json(refused ? { detail: "no" } : { build_job_id: BUILD_JOB }, { status: refused ? 400 : 200 });
      if (path.endsWith(`${BUILD_JOB}/status`)) return Response.json({ status: "success", duration_ms: 120_000 });
      const stopped = paths.some((made) => made.endsWith("/stop"));
      return Response.json({ ...phoneDetails(stopped ? "stopped" : "running"), created_at: new Date(createdAt).toISOString(), started_at: new Date(createdAt).toISOString(), session_id: "rev_1" });
    });
    const capped = { ...revylOnly, dailyCapMinutes: 40 };
    expect((await harness.send(OWNER, "POST", "/cloud/phone", capped)).status).toBe(200);
    const stopAt = () => (harness.row("select stop_at from cloud_phones where state = 'live'") as { stop_at: number }).stop_at;
    expect(stopAt()).toBe(clock + 40 * 60_000);
    // A start Revyl refuses holds nothing.
    refused = true;
    expect((await buildCall("build.start", source, capped)).status).toBe(400);
    expect(stopAt()).toBe(clock + 40 * 60_000);
    refused = false;
    expect((await buildCall("build.start", source, capped)).status).toBe(200);
    expect(harness.row("select reserved_seconds from cloud_phone_builds")).toEqual({ reserved_seconds: 20 * 60 });
    await enforcePhoneAllowance(harness.env, OWNER, clock);
    expect(stopAt()).toBe(clock + 20 * 60_000);
    // The build used 2 of its 20 minutes: the phone gets the other 18 back, and stops there.
    clock += 2 * 60_000;
    await buildCall("build.status", { job: BUILD_JOB });
    expect(stopAt()).toBe(createdAt + 38 * 60_000);
    // Revyl answers the next start with that same job: nothing ran, so the phone keeps its time.
    expect((await buildCall("build.start", source, capped)).status).toBe(200);
    expect(harness.row("select count(*) as n from cloud_phone_builds where status = 'reused'")).toEqual({ n: 1 });
    expect(stopAt()).toBe(createdAt + 38 * 60_000);
    clock = createdAt + 38 * 60_000;
    await stopPhonesDue(harness.env, clock);
    expect(harness.row("select state from cloud_phones")).toEqual({ state: "ended" });
  });

  it("rejects malformed source, path and size before settling a free computer or counting the network", async () => {
    seedPhoneTester("revyl", "on", { free: true });
    const paths = revylNetwork(() => Response.json({ build_job_id: BUILD_JOB }));
    const headers = { "cf-connecting-ip": "192.0.2.77", "x-ade-computer": "9".repeat(64) };
    for (const body of [{}, { ...source, source_key: "another/app" }, { ...source, path: "../" }, { ...source, file_size: -1 }]) {
      const answer = await harness.send(OWNER, "POST", "/cloud/phone/call", { action: "build.start", body, ...revylOnly }, headers);
      expect(answer.status).toBe(400);
    }
    for (const [action, body] of [
      ["build.unsigned_ipa", {}],
      ["build.unsigned_ipa", { ...source, source_key: "org/x/build-sources/99999999-9999-4999-8999-999999999999/a.tar.gz" }],
      ["build.unsigned_ipa", { ...source, prebuilt: true }],
      ["build.release", {}],
      ["build.release", { ...source, path: "../" }],
      ["build.release", { ...source, team: "bad team!" }],
    ] as const) {
      const answer = await harness.send(OWNER, "POST", "/cloud/phone/call", { action, body }, headers);
      expect(answer.status).toBe(400);
    }
    expect(paths).toEqual([]);
    expect(harness.rows("select * from cloud_free_plan_claims")).toEqual([]);
    expect(harness.rows("select * from cloud_unverified_ip_windows")).toEqual([]);
    expect(harness.rows("select * from cloud_phone_builds")).toEqual([]);
  });

  it("refuses a build with no credits left, before it is claimed", async () => {
    seedCreditSecondsLeft(0);
    const paths = revylNetwork(() => Response.json({ build_job_id: BUILD_JOB }));
    expect(await errorCode(await buildCall("build.start", source, revylOnly))).toBe("phone_credits_out");
    expect(paths).toEqual([]);
    expect(harness.rows("select * from cloud_phone_builds")).toEqual([]);
  });

  it("returns 409 phone_builds_on_phone when the account routes to NoMac", async () => {
    harness.env.NOMAC_API_KEY = "nomac-key";
    seedCreditSecondsLeft(600);
    harness.insert("cloud_phone_revyl", { user_id: OWNER, external_id: `ade-${OWNER}`, app_id: BUILD_APP, created_at: clock, updated_at: clock });
    const answer = await buildCall("build.start", source, { providers: ["nomac", "revyl"] });
    expect(answer.status).toBe(409);
    expect(await errorCode(answer)).toBe("phone_builds_on_phone");
    expect(harness.rows("select * from cloud_phone_builds")).toEqual([]);
  });
});

describe("Revyl build recipes and stream negotiation", () => {
  it.each([true, false])("keys and validates Pods against both the Podfile and its lock (Expo %s)", (expo) => {
    const folder = expo ? "apps/demo/ios" : "apps/demo";
    const recipe = revylRecipe(BUILD_APP, {
      sub: "apps/demo", scheme: "App", configuration: "Debug", clean: false, prebuilt: false, expo,
      image: "ios-macos-26-xcode-27.2", cacheKey: "demo", lockfiles: [`${folder}/Podfile.lock`],
    }) as { caches: Array<{ key: string; hash: string[] }>; build_steps: Array<{ command: string }> };
    expect(recipe.caches.find((cache) => cache.key === "pods-demo")?.hash).toEqual([`${folder}/Podfile.lock`, `${folder}/Podfile`]);
    const command = recipe.build_steps[0]!.command;
    expect(command).toContain("! cmp -s Podfile.lock Pods/Manifest.lock || ! cmp -s Podfile Pods/.ade-Podfile");
    expect(command).toContain("pod install --no-repo-update || pod install; cp Podfile Pods/.ade-Podfile");
  });

  it("keeps cached node_modules on lockfile hits while still running incremental install scripts", () => {
    const recipe = revylRecipe(BUILD_APP, {
      sub: ".", scheme: "App", configuration: "Debug", clean: false, prebuilt: false, expo: true,
      image: "ios-macos-26-xcode-27.2", cacheKey: "demo", lockfiles: ["package-lock.json"],
    }) as { setup_steps: Array<{ command: string }> };
    const setup = recipe.setup_steps[0]!.command;
    expect(setup).toContain("cmp -s \"$LOCK\" node_modules/.ade-lockfile");
    expect(setup).toContain("npm install --prefer-offline --no-audit --no-fund");
    expect(setup).not.toContain("skipping install");
  });

  it("waits for non-host ICE candidates before starting grace and finishes immediately on completion", async () => {
    // Exercise the emitted ICE promise, including template escaping, without a browser or real timers.
    const page = await phoneViewerPage().text();
    const gather = page.match(/await (new Promise\(function\(resolve\)\{[\s\S]*?\n    \}\));/)![1]!;
    const timers = new Map<number, () => void>();
    const listeners: Record<string, (event?: unknown) => void> = {};
    const pc = {
      iceGatheringState: "gathering",
      addEventListener: (event: string, handle: () => void) => { listeners[event] = handle; },
    };
    const done = runInNewContext(gather, {
      pc, ice: [{ urls: "turn:relay.example" }],
      setTimeout: (handle: () => void, ms: number) => { timers.set(ms, handle); return ms; },
      clearTimeout: (ms: number) => timers.delete(ms),
    });
    const candidate = (type: string) => listeners.icecandidate!({ candidate: { candidate: `candidate:1 1 UDP 1 192.0.2.1 443 typ ${type}` } });
    candidate("host");
    expect([...timers.keys()]).toEqual([2000]);
    candidate("srflx");
    expect([...timers.keys()]).toEqual([2000, 250]);
    const grace = timers.get(250);
    candidate("relay");
    expect(timers.get(250)).toBe(grace);
    pc.iceGatheringState = "complete";
    listeners.icegatheringstatechange!();
    expect(timers.size).toBe(0);
    await done;
  });
});
