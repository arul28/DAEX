import { afterEach, beforeEach, expect, it, vi } from "vitest";
const sentry = vi.hoisted(() => vi.fn());
vi.mock("@sentry/cloudflare", async (original) => ({ ...(await original<typeof import("@sentry/cloudflare")>()), captureMessage: sentry }));
import { sendCloudEmail } from "../src/cloud/email";
import { warnHours } from "../src/cloud/hoursWarnings";
import { lowPriorityHold, nonCriticalEmailHold, noteQuotaSpent, noteResendSent } from "../src/cloud/resendBudget";
import { handleResendWebhookRequest } from "../src/resendWebhook";
import { loadAccount, rollPeriodIfDue, type CloudEnv } from "../src/cloud/store";
import { handleOwnerLifecycleRequest, isHeldOut, runLifecycleEmails } from "../src/lifecycleEmail/engine";
import { handleClerkEmailCreated } from "../src/newDeviceEmail";
import { runWelcomeEmails } from "../src/welcomeEmail";
import { buildCloudHarness } from "./cloudAccountHarness";
import { sqliteD1 } from "./sqliteD1";

/**
 * One Resend account behind every email. The fake here is its free plan: 100
 * emails a UTC day whoever sends them, its own count in each answer, and a
 * refusal past that until midnight UTC.
 */

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const MIDNIGHT = Date.UTC(2026, 11, 26);
/** Minute 4 of ten, when the welcome email runs. Campaigns run three minutes later. */
const AFTERNOON = MIDNIGHT - 9 * HOUR + 4 * MINUTE;

/** Resend's day so far, emails sent from outside this Worker included. */
let resend: { day: string; used: number };
/** Every email handed to Resend, by account, taken or not. */
let asked: Array<{ to: string; key: string | null }>;
/** Resend's name for the quota that is used up. */
let quota: string;
/** What Resend answers next instead, in order. */
let answers: Array<() => Response>;

beforeEach(() => {
  // Only the date: campaign emails wait for real between two sends.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(AFTERNOON);
  sentry.mockReset();
  resend = { day: new Date(AFTERNOON).toISOString().slice(0, 10), used: 0 };
  asked = [];
  quota = "daily_quota_exceeded";
  answers = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    if (String(url).startsWith("https://api.clerk.com/v1/users/")) {
      return Response.json({ primary_email_address_id: "e1", email_addresses: [{ id: "e1", email_address: `${String(url).split("/").pop()}@person.test` }] });
    }
    if (String(url).startsWith("https://api.clerk.com/v1/users?")) return Response.json([{ id: "user_l1" }, { id: "user_l2" }]);
    if (String(url) !== "https://api.resend.com/emails") return Response.json({});
    asked.push({ to: String(JSON.parse(String(init.body)).to[0]).split("@")[0]!, key: new Headers(init.headers).get("idempotency-key") });
    const planned = answers.shift();
    if (planned) return planned();
    const today = new Date().toISOString().slice(0, 10);
    if (resend.day !== today) resend = { day: today, used: 0 };
    if (resend.used >= 100) return Response.json({ name: quota, message: "You have reached your daily email sending quota." }, { status: 429 });
    resend.used += 1;
    return Response.json({ id: "email" }, { headers: { "x-resend-daily-quota": String(resend.used), "x-resend-monthly-quota": "900" } });
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup() {
  const data = sqliteD1();
  const env = {
    DB: data.DB,
    RESEND_API_KEY: "re_test",
    CLERK_SECRET_KEY: "sk_test",
    CLOUD_CHAT_MASTER_KEY: "master-key-for-test-0123456789abcdef",
    BILLING_RETURN_ORIGIN: "https://account.ade-app.dev",
    CLOUD_OWNER_TOKEN: "owner-token",
  } as CloudEnv & { CLOUD_OWNER_TOKEN: string };
  const welcomeDue = (userId: string, at = AFTERNOON) =>
    data.exec("insert into welcome_emails (user_id, signed_up_at, due_at) values (?, ?, ?)", userId, at - DAY, at);
  return {
    ...data,
    env,
    welcomeDue,
    welcomeAt: (at: number) => { vi.setSystemTime(at); return runWelcomeEmails(env, at); },
    campaignsAt: (at: number) => { vi.setSystemTime(at); return runLifecycleEmails(env, at); },
    owner: (body: unknown) => handleOwnerLifecycleRequest(new Request("https://account.ade-app.dev/cloud/owner/lifecycle", {
      method: "POST", headers: { authorization: "Bearer owner-token" }, body: JSON.stringify(body),
    }), env),
    setCap: (value: string) => data.exec("insert or replace into cloud_settings (key, value, updated_at) values ('resend_daily_soft_cap', ?, 1)", value),
    welcomeRows: () => data.rows("select user_id, attempts, claimed_at, outcome from welcome_emails order by user_id"),
    critical: (kind = "idle_warning") => sendCloudEmail(env, { userId: "critical", kind, subject: "Your computer is deleted tomorrow", text: "Open it to keep it.", failure: { event: "cloud.idle_cleanup_email_failed" } }),
  };
}

const waiting = (userId: string) => ({ user_id: userId, attempts: 0, claimed_at: null, outcome: null });
const reports = () => sentry.mock.calls.map(([event]) => event);

/** The first accounts the campaign doesn't hold out. */
async function sentTo(campaign: string, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let index = 0; ids.length < count; index += 1) if (!(await isHeldOut(campaign, `user_p${index}`))) ids.push(`user_p${index}`);
  return ids;
}

it("the soft cap counts every email of the UTC day, and past it only the emails that can wait do, at no try spent", async () => {
  const t = setup();
  resend.used = 48; // Sent today from elsewhere: only Resend's own count knows.
  for (const id of ["w1", "w2", "w3", "w4"]) t.welcomeDue(id);

  await t.welcomeAt(AFTERNOON);
  expect(asked.map((email) => email.to)).toEqual(["w1", "w2"]);
  await t.welcomeAt(AFTERNOON + 10 * MINUTE);
  expect(t.welcomeRows().slice(2)).toEqual([waiting("w3"), waiting("w4")]);

  // The owner's own campaign send waits too, and says so.
  const [target] = await sentTo("winback", 1);
  await t.owner({ action: "set", campaign: "winback", enabled: true });
  const refused = await t.owner({ action: "send", campaign: "winback", userIds: [target], confirm: true });
  expect([refused.status, await refused.json()]).toMatchObject([503, { error: { code: "emails_paused" } }]);
  expect(t.rows("select * from lifecycle_email_log")).toEqual([]);
  expect(asked).toHaveLength(2);

  // Past the cap the emails that can't wait still go, all the way to Resend's own limit.
  for (let sent = resend.used; sent < 100; sent += 1) expect(await t.critical()).toBe("sent");

  // The owner can lift the cap at once; a new day lifts it by itself.
  await t.welcomeAt(MIDNIGHT + 4 * MINUTE);
  expect(t.welcomeRows().map((row) => [row.user_id, row.attempts, row.outcome])).toEqual([["w1", 1, "sent"], ["w2", 1, "sent"], ["w3", 1, "sent"], ["w4", 1, "sent"]]);
  // A list the cap stops on the way names the accounts it didn't reach.
  resend.used = 48;
  await t.critical();
  const [first, second, third] = await sentTo("winback", 3);
  const part = await (await t.owner({ action: "send", campaign: "winback", userIds: [first, second, third], confirm: true })).json();
  expect(part).toMatchObject({ paused: "daily_soft_cap", summary: { sent: 1, "retry_later:daily_soft_cap": 2 }, recipients: [{ userId: first }, { userId: second }, { userId: third }] });
  // A campaign that goes through every account asks for the same page again.
  t.setCap("60");
  resend.used = 58;
  await t.critical();
  await t.owner({ action: "set", campaign: "launch_live", enabled: true });
  const page = await (await t.owner({ action: "send", campaign: "launch_live", phLink: "https://www.producthunt.com/posts/daex", confirm: true })).json();
  expect(page).toMatchObject({ paused: "daily_soft_cap", nextOffset: 0, listed: 1, recipients: [{ userId: "user_l1", result: "sent" }] });
  t.setCap("50");
  resend.used = 70;
  await t.critical();
  t.welcomeDue("w5", MIDNIGHT);
  await t.welcomeAt(MIDNIGHT + 14 * MINUTE);
  expect(t.welcomeRows()[4]).toEqual(waiting("w5"));
  t.setCap("off");
  await t.welcomeAt(MIDNIGHT + 24 * MINUTE);
  expect(t.welcomeRows()[4]).toMatchObject({ outcome: "sent" });
  expect(reports()).toEqual([]);
});

it("the day's count takes answers in any order, and one email Resend takes ends a wait that its late reset started", async () => {
  const { env } = setup();
  const took = (at: number, count: number | null) => noteResendSent(env, new Headers(count == null ? {} : { "x-resend-daily-quota": String(count), "x-resend-monthly-quota": "900" }), at);
  const hold = (at: number) => lowPriorityHold(env.DB, at);
  await took(AFTERNOON + 2, 52);
  await took(AFTERNOON + 1, 51); // Asked for first, answered last.
  await took(AFTERNOON - DAY, 99); // Yesterday's.
  expect(await hold(AFTERNOON)).toEqual({ reason: "daily_soft_cap", used: 52, cap: 50 });
  await took(AFTERNOON + 3, null); // An answer without a count adds one.
  expect(await hold(AFTERNOON)).toMatchObject({ used: 53 });

  // Just after midnight Resend still answers for the day before, then starts its new one.
  await noteQuotaSpent(env, { resendError: "daily_quota_exceeded", resendMessage: null }, MIDNIGHT + 1);
  await took(MIDNIGHT, 100);
  expect(await hold(MIDNIGHT + 2)).toEqual({ reason: "daily_quota_spent" });
  await took(MIDNIGHT + MINUTE, 1);
  expect(await hold(MIDNIGHT + MINUTE)).toBeNull();
});

it("a paid Resend plan has no daily quota, so the cap holds nothing on it", async () => {
  const t = setup();
  resend.used = 60;
  await t.critical();
  t.welcomeDue("w1");
  await t.welcomeAt(AFTERNOON);
  expect(t.welcomeRows()).toEqual([waiting("w1")]);
  // Upgraded: Resend's answers stop naming a daily count.
  answers.push(() => Response.json({ id: "email" }, { headers: { "x-resend-monthly-quota": "901" } }));
  await t.critical();
  await t.welcomeAt(AFTERNOON + 10 * MINUTE);
  expect(t.welcomeRows()).toMatchObject([{ outcome: "sent" }]);
});

it("Resend's used-up quota stops the emails that can wait at the first refusal, spends no try, and reaches Sentry once a day from every sender together", async () => {
  const t = setup();
  resend.used = 100;
  for (const id of ["w1", "w2", "w3"]) t.welcomeDue(id);

  await t.welcomeAt(AFTERNOON);
  for (let run = 1; run <= 4; run += 1) await t.welcomeAt(AFTERNOON + run * 10 * MINUTE);
  expect(asked.map((email) => email.to)).toEqual(["w1"]);
  expect(t.welcomeRows()).toEqual([waiting("w1"), waiting("w2"), waiting("w3")]);

  // The emails that can't wait are still tried, and their callers still hear that they failed.
  expect(await t.critical()).toBe("failed");
  const signIn = { slug: "new_device_sign_in", id: "ema_1", user_id: "critical", to_email_address: "critical@person.test", delivered_by_clerk: false, data: { ip_address: "203.0.113.7" } };
  expect((await handleClerkEmailCreated(t.env, signIn, Date.now())).status).toBe(502);
  vi.setSystemTime(AFTERNOON + 4 * HOUR);
  expect(await t.critical()).toBe("failed");
  expect(asked).toHaveLength(4);
  expect(reports()).toEqual(["cloud.email_quota_spent"]);

  await t.welcomeAt(MIDNIGHT + 4 * MINUTE);
  expect(t.welcomeRows().map((row) => [row.attempts, row.outcome])).toEqual([[1, "sent"], [1, "sent"], [1, "sent"]]);
  // Used up again: the new day has its own report, also within an hour of the last one.
  vi.setSystemTime(MIDNIGHT + DAY - MINUTE);
  resend.used = 100;
  await t.critical();
  vi.setSystemTime(MIDNIGHT + DAY + MINUTE);
  resend = { day: new Date().toISOString().slice(0, 10), used: 100 };
  await t.critical("private_kind");
  await t.critical();
  expect(reports()).toEqual(Array(3).fill("cloud.email_quota_spent"));
  expect(sentry.mock.calls.map(([, options]) => [options.tags.failure_kind, options.extra.trackedUsed])).toEqual([
    ["welcome", 0], ["idle_warning", 3], ["other", 0],
  ]);
  expect(JSON.stringify(sentry.mock.calls)).not.toMatch(/private_kind|person\.test|deleted tomorrow/);
  // A failure of any other kind is each sender's own to report.
  answers.push(() => Response.json({ name: "internal_server_error" }, { status: 500 }));
  await t.critical();
  expect(reports().slice(3)).toEqual(["cloud.idle_cleanup_email_failed"]);
});

it("a campaign email the quota refused leaves its account as it was, an earlier failed try included, and goes out the next day", async () => {
  const t = setup();
  const [failedBefore, fresh] = await sentTo("no_computer_day3", 2) as [string, string];
  await t.owner({ action: "set", campaign: "no_computer_day3", enabled: true });
  // Signed up between 3 and 7 days ago with no computer: the campaign's audience.
  t.exec("insert into welcome_emails (user_id, signed_up_at, due_at, finished_at, outcome) values (?, ?, 0, 1, 'failed'), (?, ?, 0, 1, 'failed')", failedBefore, AFTERNOON - 5 * DAY, fresh, AFTERNOON - 4 * DAY);
  t.exec("insert into lifecycle_email_log (user_id, campaign_id, occurrence, outcome, claimed_at, attempts) values (?, 'no_computer_day3', '', 'failed', ?, 2)", failedBefore, AFTERNOON - 25 * HOUR);
  const log = () => t.rows("select user_id, outcome, claimed_at, attempts from lifecycle_email_log order by user_id");
  const before = log();

  resend.used = 100;
  quota = "daily_quota_exceeded";
  await t.campaignsAt(AFTERNOON + 3 * MINUTE);
  expect([asked.map((email) => email.to), log()]).toEqual([[failedBefore], before]);
  // The other account, first in line this time.
  t.exec("delete from cloud_settings where key = 'resend_day'");
  t.exec("update welcome_emails set signed_up_at = ? where user_id = ?", AFTERNOON - 6 * DAY, fresh);
  await t.campaignsAt(AFTERNOON + 13 * MINUTE);
  await t.campaignsAt(AFTERNOON + 23 * MINUTE);
  expect([asked.map((email) => email.to), log()]).toEqual([[failedBefore, fresh], before]);

  await t.campaignsAt(MIDNIGHT + 7 * MINUTE);
  expect(log().map((row) => [row.user_id, row.outcome, row.attempts])).toEqual([[failedBefore, "sent", 3], [fresh, "sent", 1]].sort());
});

it("a credits warning that didn't go out is tried again as the same email, a few times an hour, and credits coming back still count meanwhile", async () => {
  const t = setup();
  await loadAccount(t.env, "critical", AFTERNOON);
  const warnAt = async (at: number, state: "warn80" | "warn95" | "zero" = "zero") => {
    vi.setSystemTime(at);
    await warnHours(t.env, await loadAccount(t.env, "critical", at), state, 0, at, false);
  };
  const busy = () => Response.json({ name: "internal_server_error" }, { status: 500 });

  // An address Resend always refuses: a few more tries an hour, not one a minute.
  answers = Array.from({ length: 120 }, () => busy);
  const hour = AFTERNOON - 4 * MINUTE;
  for (let minute = 0; minute < 60; minute += 1) await warnAt(hour + minute * MINUTE);
  expect(asked).toHaveLength(1 + 4);
  // It goes out in a later hour, once, and to Resend it was one email throughout: a try whose answer was lost never makes a second.
  answers = [];
  await warnAt(hour + HOUR);
  await warnAt(hour + HOUR + MINUTE);
  expect(asked).toHaveLength(6);
  expect(new Set(asked.map((email) => email.key)).size).toBe(1);
  expect(asked[0]!.key).toMatch(/^credits-zero\/[0-9a-f]{32}$/);

  // Out again in the same hour, and credits come back before that email gets through: the idle clock still restarts.
  const creditsBack = async (at: number) => {
    t.exec("update cloud_accounts set included_milli = 1 where user_id = 'critical'"); // Fewer than the free plan's: raised at the next read.
    const account = await rollPeriodIfDue(t.env, await loadAccount(t.env, "critical", at), at);
    expect(account).toMatchObject({ warned_zero_at: null, hours_restored_at: at });
  };
  await creditsBack(hour + HOUR + 2 * MINUTE);
  answers.push(busy);
  await warnAt(hour + HOUR + 3 * MINUTE);
  await creditsBack(hour + HOUR + 4 * MINUTE);
  // Each time out of credits is its own email, however close together.
  await warnAt(hour + HOUR + 5 * MINUTE);
  expect(new Set(asked.map((email) => email.key)).size).toBe(3);

  asked = [];
  for (const state of ["warn80", "warn95"] as const) {
    answers.push(busy);
    for (const minute of [6, 7, 8]) await warnAt(hour + HOUR + minute * MINUTE, state);
  }
  expect(asked.map((email) => email.key?.split("/")[0])).toEqual(["credits-warn80", "credits-warn80", "credits-warn95", "credits-warn95"]);
});

it("an owner alert that didn't go out is sent at the next check, not a day later", async () => {
  vi.useRealTimers();
  let clock = AFTERNOON;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  const harness = buildCloudHarness({ getToken: () => undefined, getClock: () => clock });
  Object.assign(harness.env, { RESEND_API_KEY: "re_test", CLOUD_ALERT_EMAIL: "owner@person.test" });
  const alerts = () => harness.net.calls.filter((call) => call.url === "https://api.resend.com/emails" && String(call.body?.subject).includes("needs attention")).length;
  // More awake than the provider's limit allows for: an alert at every check while it lasts.
  const nearLimit = () => harness.net.once.push({ match: /GET .*\/billing$/, reply: harness.net.reply({ balance_usd: 100, instance_limit: 0, auto_top_up: { enabled: true } }) });
  nearLimit();
  harness.net.once.push({ match: /POST https:\/\/api\.resend\.com\/emails$/, reply: harness.net.reply({ name: "internal_server_error" }, 500) });
  await harness.tick();
  expect(alerts()).toBe(1);
  for (const expected of [2, 2]) {
    clock += 11 * MINUTE;
    nearLimit();
    await harness.tick();
    expect(alerts()).toBe(expected);
  }
});

async function signSvix(secret: string, id: string, timestamp: string, body: string): Promise<string> {
  const raw = Uint8Array.from(atob(secret.replace(/^whsec_/, "")), (ch) => ch.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`));
  let bin = "";
  for (const byte of new Uint8Array(sig)) bin += String.fromCharCode(byte);
  return `v1,${btoa(bin)}`;
}

it("tracks Resend Pro monthly quota, alerts once at 80% and 95%, and reserves the final headroom for owner/security/billing/credits emails", async () => {
  const t = setup();
  Object.assign(t.env, { CLOUD_ALERT_EMAIL: "owner@person.test", RESEND_MONTHLY_QUOTA: "1000" });

  // 80% threshold: triggers one-time Sentry warning + one-time owner alert email.
  answers.push(
    () => Response.json({ id: "e1" }, { headers: { "x-resend-monthly-quota": "800" } }),
    () => Response.json({ id: "owner_80" }, { headers: { "x-resend-monthly-quota": "801" } }),
  );
  expect(await t.critical()).toBe("sent");
  expect(reports()).toEqual(["cloud.email_monthly_quota_near"]);
  expect(asked.map((e) => e.to)).toEqual(["critical", "owner"]);

  // 90% threshold: low-priority welcome/lifecycle wait, while critical/non-critical transactional still send.
  answers.push(() => Response.json({ id: "e2" }, { headers: { "x-resend-monthly-quota": "900" } }));
  expect(await t.critical()).toBe("sent");
  expect(await lowPriorityHold(t.env.DB, AFTERNOON, t.env)).toEqual({ reason: "monthly_soft_cap", used: 900, cap: 900 });
  expect(await nonCriticalEmailHold(t.env, "idle_warning", AFTERNOON)).toBeNull();

  // 95% threshold: triggers one-time 95% alert.
  answers.push(
    () => Response.json({ id: "e3" }, { headers: { "x-resend-monthly-quota": "950" } }),
    () => Response.json({ id: "owner_95" }, { headers: { "x-resend-monthly-quota": "951" } }),
  );
  expect(await t.critical()).toBe("sent");
  expect(reports()).toEqual(["cloud.email_monthly_quota_near", "cloud.email_monthly_quota_near"]);

  // 98% threshold (980 of 1000): non-critical user emails hold, while owner alerts and billing/credits still pass.
  answers.push(() => Response.json({ id: "e4" }, { headers: { "x-resend-monthly-quota": "980" } }));
  expect(await t.critical()).toBe("sent");
  expect(await nonCriticalEmailHold(t.env, "idle_warning", AFTERNOON)).toEqual({ reason: "owner_headroom_reserved", used: 980, cap: 980 });
  expect(await nonCriticalEmailHold(t.env, "owner", AFTERNOON)).toBeNull();
  expect(await nonCriticalEmailHold(t.env, "billing", AFTERNOON)).toBeNull();
  expect(await nonCriticalEmailHold(t.env, "credits_zero", AFTERNOON)).toBeNull();
  expect(await nonCriticalEmailHold(t.env, "new_device", AFTERNOON)).toBeNull();

  const askedBefore = asked.length;
  expect(await t.critical("idle_warning")).toBe("failed");
  expect(asked).toHaveLength(askedBefore); // Held without hitting Resend.
  expect(await sendCloudEmail(t.env, { owner: true, subject: "Abuse alert", text: "Burst detected." })).toBe("sent");
  expect(asked).toHaveLength(askedBefore + 1);
});

it("does not clear daily spent status on a post-quota HTTP 200 unless the daily count actually resets", async () => {
  const { env } = setup();
  await noteResendSent(env, new Headers({ "x-resend-daily-quota": "200" }), AFTERNOON);
  await noteQuotaSpent(env, { resendError: "daily_quota_exceeded", resendMessage: null }, AFTERNOON + 1_000, "idle_warning");
  // Post-quota HTTP 200 glitch at same count (200) must NOT clear `spent`.
  await noteResendSent(env, new Headers({ "x-resend-daily-quota": "200" }), AFTERNOON + 2_000);
  expect(await lowPriorityHold(env.DB, AFTERNOON + 3_000)).toEqual({ reason: "daily_quota_spent" });
  expect(await nonCriticalEmailHold(env, "idle_warning", AFTERNOON + 3_000)).toEqual({ reason: "daily_quota_spent" });
  // Real reset (count drops to 1) clears `spent`.
  await noteResendSent(env, new Headers({ "x-resend-daily-quota": "1" }), AFTERNOON + 4_000);
  expect(await lowPriorityHold(env.DB, AFTERNOON + 5_000)).toBeNull();

  // Boundary refusal with no prior row (`used = 0, spent = 1`) still clears on a real post-reset count (`1`),
  // while a first-ever `monthly_quota_exceeded` upserts `resend_month` and persists across midnight UTC.
  env.DB.prepare("delete from cloud_settings where key in ('resend_day', 'resend_month')").run();
  await noteQuotaSpent(env, { resendError: "daily_quota_exceeded", resendMessage: null }, MIDNIGHT + 1_000, "idle_warning");
  expect(await lowPriorityHold(env.DB, MIDNIGHT + 2_000)).toEqual({ reason: "daily_quota_spent" });
  await noteResendSent(env, new Headers({ "x-resend-daily-quota": "1" }), MIDNIGHT + 3_000);
  expect(await lowPriorityHold(env.DB, MIDNIGHT + 4_000)).toBeNull();

  env.DB.prepare("delete from cloud_settings where key in ('resend_day', 'resend_month')").run();
  await noteQuotaSpent(env, { resendError: "monthly_quota_exceeded", resendMessage: null }, AFTERNOON, "idle_warning");
  expect(await nonCriticalEmailHold(env, "idle_warning", AFTERNOON + 1_000)).toEqual({ reason: "monthly_quota_spent" });
  expect(await lowPriorityHold(env.DB, MIDNIGHT + 1_000)).toEqual({ reason: "monthly_quota_spent" });
});

it("verifies Resend webhooks, reports async failures to Sentry, and suppresses permanently bounced or complained addresses without storing raw email", async () => {
  const t = setup();
  const secret = `whsec_${btoa("resend-webhook-test-secret-012345")}`;
  const webhookEnv = { DB: t.env.DB, CLOUD_CHAT_MASTER_KEY: t.env.CLOUD_CHAT_MASTER_KEY, RESEND_WEBHOOK_SIGNING_SECRET: secret };
  const postWebhook = async (payload: unknown, overrideSecret = secret, overrideSig?: string) => {
    const body = JSON.stringify(payload);
    const id = "msg_1";
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = overrideSig ?? (overrideSecret ? await signSvix(overrideSecret, id, ts, body) : "v1,unused");
    return handleResendWebhookRequest(new Request("https://account.ade-app.dev/webhooks/resend", {
      method: "POST",
      headers: { "svix-id": id, "svix-timestamp": ts, "svix-signature": sig, "content-type": "application/json" },
      body,
    }), { ...webhookEnv, RESEND_WEBHOOK_SIGNING_SECRET: overrideSecret ? secret : undefined });
  };

  // Fails closed when secret is unset, and rejects invalid signature.
  expect((await postWebhook({ type: "email.failed" }, "")).status).toBe(503);
  expect((await postWebhook({ type: "email.failed" }, secret, "v1,invalid")).status).toBe(401);

  // email.failed reports to Sentry with email addresses scrubbed.
  const failedRes = await postWebhook({
    type: "email.failed",
    data: { email_id: "em_fail_1", to: ["victim@person.test"], tags: [{ name: "kind", value: "credits_zero" }], failed: { reason: "quota failed for victim@person.test" } },
  });
  expect(failedRes.status).toBe(200);
  expect(reports()).toEqual(["resend.email_delivery_failed"]);
  expect(JSON.stringify(sentry.mock.calls)).not.toContain("victim@person.test");

  // Transient bounce does NOT suppress.
  expect((await postWebhook({
    type: "email.bounced",
    data: { email_id: "em_soft", to: ["soft@person.test"], bounce: { type: "Transient" } },
  })).status).toBe(200);
  expect(t.rows("select * from email_suppressions")).toEqual([]);

  // Permanent bounce stores ONLY hashed address (no raw email PII) and suppresses welcome + idle emails.
  expect((await postWebhook({
    type: "email.bounced",
    data: { email_id: "em_hard", to: ["bounced@person.test"], bounce: { type: "Permanent", subType: "General" } },
  })).status).toBe(200);
  const stored = t.rows("select email_hash, reason, bounce_type from email_suppressions");
  expect(stored).toHaveLength(1);
  expect(stored[0]).toMatchObject({ reason: "bounced", bounce_type: "Permanent" });
  expect(JSON.stringify(stored)).not.toContain("bounced@person.test");

  t.welcomeDue("bounced");
  await t.welcomeAt(AFTERNOON);
  expect(t.welcomeRows()).toEqual([{ user_id: "bounced", attempts: 1, claimed_at: AFTERNOON, outcome: "skipped_suppressed" }]);
  expect(await sendCloudEmail(t.env, { userId: "bounced", kind: "idle_warning", subject: "s", text: "t" })).toBe("skipped");
  expect(asked).toHaveLength(0);

  // Spam complaint suppresses welcome emails too, reports to Sentry, and does NOT erase hard-bounce suppression for idle mail.
  expect((await postWebhook({
    type: "email.complained",
    data: { email_id: "em_spam", to: ["complained@person.test", "bounced@person.test"] },
  })).status).toBe(200);
  t.welcomeDue("complained");
  await t.welcomeAt(AFTERNOON + 10 * MINUTE);
  expect(t.welcomeRows().find((r) => r.user_id === "complained")?.outcome).toBe("skipped_suppressed");
  expect(await sendCloudEmail(t.env, { userId: "bounced", kind: "idle_warning", subject: "s", text: "t" })).toBe("skipped");
});
