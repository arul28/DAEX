import { afterEach, beforeEach, expect, it, vi } from "vitest";
const sentry = vi.hoisted(() => vi.fn());
vi.mock("@sentry/cloudflare", async (original) => ({ ...(await original<typeof import("@sentry/cloudflare")>()), captureMessage: sentry }));
import { sendCloudEmail } from "../src/cloud/email";
import { warnHours } from "../src/cloud/hoursWarnings";
import { loadAccount, type CloudEnv } from "../src/cloud/store";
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
/** What Resend answers next instead, in order. */
let answers: Array<() => Response>;

beforeEach(() => {
  // Only the date: campaign emails wait for real between two sends.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(AFTERNOON);
  sentry.mockReset();
  resend = { day: new Date(AFTERNOON).toISOString().slice(0, 10), used: 0 };
  asked = [];
  answers = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    if (String(url).startsWith("https://api.clerk.com/v1/users/")) {
      return Response.json({ primary_email_address_id: "e1", email_addresses: [{ id: "e1", email_address: `${String(url).split("/").pop()}@person.test` }] });
    }
    if (String(url) !== "https://api.resend.com/emails") return Response.json({});
    asked.push({ to: String(JSON.parse(String(init.body)).to[0]).split("@")[0]!, key: new Headers(init.headers).get("idempotency-key") });
    const planned = answers.shift();
    if (planned) return planned();
    const today = new Date().toISOString().slice(0, 10);
    if (resend.day !== today) resend = { day: today, used: 0 };
    if (resend.used >= 100) return Response.json({ name: "daily_quota_exceeded", message: "You have reached your daily email sending quota." }, { status: 429 });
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
    welcomeRows: () => data.rows("select user_id, attempts, claimed_at, outcome from welcome_emails order by user_id"),
    critical: () => sendCloudEmail(env, { userId: "critical", subject: "Your computer is deleted tomorrow", text: "Open it to keep it.", failure: { event: "cloud.idle_cleanup_email_failed" } }),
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
  resend.used = 70;
  await t.critical();
  t.welcomeDue("w5", MIDNIGHT);
  await t.welcomeAt(MIDNIGHT + 14 * MINUTE);
  expect(t.welcomeRows()[4]).toEqual(waiting("w5"));
  t.exec("insert into cloud_settings (key, value, updated_at) values ('resend_daily_soft_cap', 'off', 1)");
  await t.welcomeAt(MIDNIGHT + 24 * MINUTE);
  expect(t.welcomeRows()[4]).toMatchObject({ outcome: "sent" });
  expect(reports()).toEqual([]);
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
  expect(asked).toHaveLength(3);
  expect(reports()).toEqual(["cloud.email_quota_spent"]);

  await t.welcomeAt(MIDNIGHT + 4 * MINUTE);
  expect(t.welcomeRows().map((row) => [row.attempts, row.outcome])).toEqual([[1, "sent"], [1, "sent"], [1, "sent"]]);
  // A failure of any other kind is each sender's own to report.
  answers.push(() => Response.json({ name: "internal_server_error" }, { status: 500 }));
  await t.critical();
  expect(reports()).toEqual(["cloud.email_quota_spent", "cloud.idle_cleanup_email_failed"]);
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

it("a credits warning that didn't go out is tried again until it does, a few times an hour, and is then sent once", async () => {
  const t = setup();
  await loadAccount(t.env, "critical", AFTERNOON);
  const warnAt = async (at: number) => {
    vi.setSystemTime(at);
    await warnHours(t.env, await loadAccount(t.env, "critical", at), "zero", 0, at, false);
    return t.row("select warned_zero_at from cloud_accounts where user_id = 'critical'").warned_zero_at;
  };
  const busy = () => Response.json({ name: "internal_server_error" }, { status: 500 });

  answers.push(busy);
  expect(await warnAt(AFTERNOON)).toBeNull();
  expect(await warnAt(AFTERNOON + MINUTE)).toBe(AFTERNOON + MINUTE);
  await warnAt(AFTERNOON + 2 * MINUTE);
  expect(asked).toHaveLength(2);
  // One email to Resend, so a try whose answer was lost never makes a second.
  expect(new Set(asked.map((email) => email.key)).size).toBe(1);
  expect(asked[0]!.key).toMatch(/^credits-zero\/[0-9a-f]{32}$/);

  // An address Resend always refuses: a few tries an hour, not one a minute.
  t.exec("update cloud_accounts set warned_zero_at = null");
  asked = [];
  answers = Array.from({ length: 120 }, () => busy);
  const hour = AFTERNOON - 4 * MINUTE + HOUR;
  for (let minute = 0; minute < 60; minute += 1) await warnAt(hour + minute * MINUTE);
  expect(asked).toHaveLength(4);
  await warnAt(hour + HOUR);
  expect(asked).toHaveLength(5);
});

it("an owner alert that didn't go out is sent at the next check, not two days later", async () => {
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
