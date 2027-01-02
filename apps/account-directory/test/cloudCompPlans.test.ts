import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleCloudBillingPublicRequest } from "../src/cloud/billing";
import type { CloudAccountState } from "../src/cloud/contract";
import { freeCapRefuses, runDailyCostReport } from "../src/cloud/costReport";
import { expireAccountComps } from "../src/cloud/ownerAccounts";
import { handleCloudRequest } from "../src/cloud/routes";
import { blockAccount } from "../src/cloud/safety";
import { applyCloudPlanChange, type CloudEnv } from "../src/cloud/store";
import { ISSUER, jwksEndpoint, mintToken, OAUTH_CLIENT_ID } from "./jwks";
import { sqliteD1 } from "./sqliteD1";

const NOW = Date.UTC(2026, 6, 15, 12, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const OWNER = "user_comp_owner";
const INSTANCE = "inst123456";
const SECOND = "inst234567";
const THIRD = "inst345678";
const STRIPE = "https://api.stripe.com/v1";
const RESEND = "https://api.resend.com";
const CLERK = "https://api.clerk.com/v1";
const POSTHOG = "https://posthog.test/i/v0/e/";
const WEBHOOK_SECRET = "whsec_comp_test";
const OWNER_TOKEN = "owner-token-test";

type Row = Record<string, unknown>;

function jsonReply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("cloud gifted plans (`comp`) and owner bonus credits (`bonusCredits`)", () => {
  let clock = NOW;
  let db: ReturnType<typeof sqliteD1>;
  let env: CloudEnv;
  let emails: Array<{ subject?: string; text?: string; to?: string[] }>;
  let posthogEvents: Array<{ event: string; properties: Row }>;
  let stripeSub: Row | null;
  let checkoutUrl: string;
  const realFetch = globalThis.fetch;

  beforeEach(async () => {
    clock = NOW;
    vi.useFakeTimers();
    vi.setSystemTime(clock);
    db = sqliteD1();
    emails = [];
    posthogEvents = [];
    stripeSub = null;
    checkoutUrl = "https://checkout.stripe.test/pay";
    env = {
      DB: db.DB,
      CLERK_JWKS_URL: jwksEndpoint(),
      CLERK_ISSUER: ISSUER,
      CLERK_OAUTH_CLIENT_ID: OAUTH_CLIENT_ID,
      CLERK_SECRET_KEY: "sk_test_clerk",
      CLOUD_OWNER_TOKEN: OWNER_TOKEN,
      CLOUD_ALERT_EMAIL: "owner@example.test",
      RESEND_API_KEY: "re_test",
      POSTHOG_PROJECT_TOKEN: "phc_test",
      POSTHOG_HOST: "https://posthog.test",
      STRIPE_SECRET_KEY: "sk_test_stripe",
      STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
      STRIPE_PLAN_PRICE_ID: "price_plus",
      STRIPE_PRO_PRICE_ID: "price_pro",
      STRIPE_MAX_PRICE_ID: "price_max",
      STRIPE_EXTRA_HOURS_PRICE_ID: "price_extra",
      CLOUD_PHONE_ACCESS: "all",
      CLOUD_PHONE_REVYL: "on",
      NOMAC_API_KEY: "nomac-key",
      REVYL_PARTNER_API_KEY: "revyl-key",
    } as unknown as CloudEnv;

    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      if (url === env.CLERK_JWKS_URL) return realFetch(input, init);
      if (url === POSTHOG) {
        posthogEvents.push(JSON.parse(String(init?.body ?? "{}")) as { event: string; properties: Row });
        return jsonReply({ status: 1 });
      }
      if (url.startsWith(`${RESEND}/emails`)) {
        emails.push(JSON.parse(String(init?.body ?? "{}")) as { subject?: string; text?: string; to?: string[] });
        return jsonReply({ id: `em_${emails.length}` });
      }
      if (url === `${CLERK}/users/${OWNER}`) {
        return jsonReply({
          id: OWNER,
          primary_email_address_id: "em_1",
          email_addresses: [{ id: "em_1", email_address: "gifted@user.test", verification: { status: "verified" } }],
        });
      }
      if (method === "POST" && url === `${STRIPE}/checkout/sessions`) {
        return jsonReply({ id: "cs_1", url: checkoutUrl });
      }
      if (method === "GET" && url.startsWith(`${STRIPE}/subscriptions/`) && stripeSub) {
        return jsonReply(stripeSub);
      }
      return jsonReply({ ok: true });
    });

    db.exec(
      `insert into cloud_accounts (user_id, plan, included_milli, used_milli, period_start, period_end, created_at, updated_at)
       values (?, 'free', 50000, 0, ?, ?, ?, ?)`,
      OWNER,
      NOW - DAY,
      NOW + 29 * DAY,
      NOW - DAY,
      NOW,
    );
    seedComputer(INSTANCE);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function setClock(next: number) {
    clock = next;
    vi.setSystemTime(clock);
  }

  function seedComputer(instanceId: string) {
    db.exec(
      `insert into cloud_computers (instance_id, user_id, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at)
       values (?, ?, 'default', 2, 4, 4, 0, 'sleeping', ?, ?)`,
      instanceId,
      OWNER,
      clock,
      clock,
    );
  }

  async function send(method: string, path: string, body?: Row): Promise<Response> {
    const auth = await mintToken({ sub: OWNER });
    return handleCloudRequest(
      new Request(`https://directory.test${path}`, {
        method,
        headers: {
          authorization: `Bearer ${auth}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      env,
    );
  }

  function owner(path: string, body?: Row): Promise<Response> {
    return handleCloudRequest(
      new Request(`https://directory.test/cloud/owner/${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body ?? {}),
      }),
      env,
    );
  }

  async function accountState(): Promise<CloudAccountState> {
    const res = await send("GET", "/cloud/account");
    expect(res.status).toBe(200);
    return (await res.json()) as CloudAccountState;
  }

  const row = (sql: string, ...params: unknown[]) => db.rows(sql, ...params)[0] ?? null;

  it("gifted plans act as real paid plans everywhere (Revyl release, free cap, renewal, welcome email, PostHog comp flag, clean 403 on extra credits)", async () => {
    db.exec(
      `update cloud_accounts set free_github_hold = 'no_github', included_milli = 0, test_plan = 'max', test_until = ?, test_note = 'old test' where user_id = ?`,
      NOW + 90 * DAY,
      OWNER,
    );
    db.exec(`insert into cloud_settings (key, value, updated_at) values ('owner_cost_limit_usd', '10', ?), ('free_cost_mtd_micros', '20000000', ?)`, NOW, NOW);

    // With a workspace but no source, a release that passes the plan checks reaches input validation.
    db.exec("insert into cloud_phone_revyl (user_id, external_id, app_id, created_at, updated_at) values (?, ?, ?, ?, ?)", OWNER, "ade-comp", "app", NOW, NOW);
    const releaseBefore = await send("POST", "/cloud/phone/call", { action: "build.release" });
    const freeCapBefore = await freeCapRefuses(env, { user_id: OWNER, plan: "free", stripe_status: null, comp_plan: null }, clock);

    const granted = await (await owner("account", { userId: OWNER, comp: "max", note: "Founder gift" })).json() as { account: { comp: Row; test: unknown } };
    const state = await accountState();
    const releaseAfter = await send("POST", "/cloud/phone/call", { action: "build.release" });
    const freeCapAfter = await freeCapRefuses(env, { user_id: OWNER, plan: "free", stripe_status: null, comp_plan: "max" }, clock);
    const extraRes = await send("POST", "/cloud/billing/extra-hours", { enabled: true });
    const listed = await (await owner("comps", {})).json() as { comps: Array<{ userId: string; plan: string; until: number | null }> };

    db.exec("update cloud_accounts set used_milli = 500000 where user_id = ?", OWNER);
    setClock(state.billing.periodEnd + MINUTE);
    const renewed = await accountState();

    expect([
      releaseBefore.status,
      freeCapBefore,
      granted.account.comp,
      granted.account.test,
      state.plan,
      state.planId,
      state.rules,
      state.computers.limit,
      state.hours.includedMilli,
      state.billing.stripeStatus,
      state.extraHours.available,
      releaseAfter.status,
      freeCapAfter,
      extraRes.status,
      listed.comps[0]?.plan,
      renewed.planId,
      renewed.hours.usedMilli,
      renewed.hours.includedMilli,
      emails.some((e) => e.subject === "Your DAEX Cloud Max plan is active"),
      posthogEvents.some((e) => e.event === "ade_cloud_action" && e.properties.comp === true && (e.properties.$set as Row)?.cloud_comp === true),
    ]).toEqual([
      503,
      true,
      expect.objectContaining({ plan: "max", until: null, note: "Founder gift" }),
      null,
      "paid",
      "max",
      "paid",
      20,
      2_000_000,
      null,
      false,
      400,
      false,
      403,
      "max",
      "max",
      0,
      2_000_000,
      true,
      true,
    ]);
  });

  it("daily cost report records $0 income without false alarms and comp expiry triggers normal downgrade cleanup", async () => {
    expect((await owner("account", { userId: OWNER, comp: "max", compDays: 2, sendEmail: false })).status).toBe(200);
    const reportDay = new Date(clock - DAY).toISOString().slice(0, 10);
    db.exec(
      `insert into cloud_computer_days (user_id, instance_id, day, metered_ms, metered_milli, multiplier_milli, free_ms, cost_micros, free_cost_micros)
       values (?, ?, ?, 3600000, 1000, 1000, 0, 12000000, 0)`,
      OWNER,
      INSTANCE,
      reportDay,
    );
    await runDailyCostReport(env, reportDay);
    const reportMail = emails.find((e) => e.subject?.startsWith("DAEX Cloud daily report"));

    seedComputer(SECOND);
    seedComputer(THIRD);
    const early = await expireAccountComps(env, clock + DAY);
    setClock(clock + 3 * DAY);
    const expired = await expireAccountComps(env, clock);
    const afterExpiry = await accountState();

    expect([
      row("select plan_id, cost_micros, income_micros from cloud_account_days where user_id = ? and day = ?", OWNER, reportDay),
      Boolean(reportMail?.text?.includes("Gifted plans this month: 1 account, $12.00 cost ($0 income).") && !reportMail.text.includes("costs more than it pays")),
      early,
      expired,
      afterExpiry.plan,
      afterExpiry.planId,
      afterExpiry.planCleanup?.computerLimit,
      afterExpiry.planCleanup?.computerCount,
      posthogEvents.some((e) => e.event === "ade_cloud_action" && e.properties.origin === "system" && (e.properties.$set as Row)?.cloud_comp === false),
    ]).toEqual([{ plan_id: "max", cost_micros: 12_000_000, income_micros: 0 }, true, 0, 1, "free", "free", 2, 3, true]);
  });

  it("Stripe safety: refuses active Stripe subscriber unless forced, survives Stripe cancel webhooks, clears on Checkout, and clears on block", async () => {
    db.exec(
      `update cloud_accounts set plan = 'paid', paid_plan = 'plus', included_milli = 100000,
       stripe_customer_id = 'cus_paid', stripe_subscription_id = 'sub_paid', stripe_status = 'active' where user_id = ?`,
      OWNER,
    );
    expect((await owner("account", { userId: OWNER, comp: "max", sendEmail: false })).status).toBe(409);

    expect((await owner("account", { userId: OWNER, comp: "max", force: true, sendEmail: false })).status).toBe(200);
    await applyCloudPlanChange(env, OWNER, { plan: "free", stripeSubscriptionId: null, stripeStatus: null, cancelAtPeriodEnd: false }, clock);
    const survived = await accountState();
    expect([survived.plan, survived.planId, survived.hours.includedMilli, survived.computers.limit]).toEqual(["paid", "max", 2_000_000, 20]);

    stripeSub = {
      id: "sub_new",
      status: "active",
      customer: "cus_paid",
      cancel_at_period_end: false,
      metadata: { ade_user_id: OWNER },
      billing_thresholds: { amount_gte: 500 },
      items: {
        data: [{
          id: "si_1",
          price: { id: "price_pro" },
          current_period_start: Math.floor(clock / 1000),
          current_period_end: Math.floor((clock + 30 * DAY) / 1000),
        }],
      },
    };
    const checkout = await send("POST", "/cloud/billing/checkout", { plan: "pro", knowsMax: true });
    expect(checkout.status).toBe(200);
    expect((await checkout.json() as { url?: string }).url).toBe(checkoutUrl);

    const payload = JSON.stringify({
      id: "evt_comp_to_paid",
      type: "checkout.session.completed",
      data: { object: { id: "cs_1", mode: "subscription", subscription: "sub_new", customer: "cus_paid", client_reference_id: OWNER, metadata: { ade_user_id: OWNER } } },
    });
    const ts = Math.floor(clock / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${payload}`).digest("hex");
    const hookRes = await handleCloudBillingPublicRequest(new Request("https://directory.test/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": `t=${ts},v1=${sig}`, "content-type": "application/json" },
      body: payload,
    }), env);
    expect([
      hookRes.status,
      row("select plan, paid_plan, comp_plan, stripe_subscription_id from cloud_accounts where user_id = ?", OWNER),
      db.rows("select action from cloud_owner_log where user_id = ?", OWNER).map((r) => r.action).includes("comp_replaced_by_stripe"),
    ]).toEqual([200, { plan: "paid", paid_plan: "pro", comp_plan: null, stripe_subscription_id: "sub_new" }, true]);

    db.exec("update cloud_accounts set plan = 'free', stripe_subscription_id = null, stripe_status = null where user_id = ?", OWNER);
    expect((await owner("account", { userId: OWNER, comp: "pro", sendEmail: false })).status).toBe(200);
    await blockAccount(env, null, OWNER, "abuse", clock);
    expect(row("select comp_plan, included_milli from cloud_accounts where user_id = ?", OWNER)).toEqual({ comp_plan: null, included_milli: 50_000 });
  });

  it("owner bonus credits add never-expiring earned credits, restore zero-credit accounts, survive period rolls, email and log PostHog", async () => {
    db.exec("update cloud_accounts set used_milli = included_milli, warned_zero_at = ? where user_id = ?", clock - HOUR, OWNER);
    expect((await accountState()).hours.state).toBe("zero");

    const res = await owner("account", { userId: OWNER, bonusCredits: 50, note: "beta thank you" });
    expect(res.status).toBe(200);
    const body = await res.json() as { account: { bonus: { leftCredits: number; grantedCredits: number } } };
    const afterGrant = await accountState();
    setClock(afterGrant.billing.periodEnd + MINUTE);
    const nextPeriod = await accountState();
    // Ex-Stripe stale `extra_reported_milli` must not prevent bonus-credit draw settlement on a gifted plan roll.
    expect((await owner("account", { userId: OWNER, comp: "plus", sendEmail: false })).status).toBe(200);
    db.exec("update cloud_accounts set extra_reported_milli = 50000, used_milli = included_milli + 20000 where user_id = ?", OWNER);
    const beforeRoll = await accountState();
    setClock(beforeRoll.billing.periodEnd + MINUTE);
    const afterCompRoll = await accountState();

    expect([
      body.account.bonus.leftCredits,
      afterGrant.hours.state,
      afterGrant.earnedHours?.leftMilli,
      nextPeriod.earnedHours?.leftMilli,
      afterCompRoll.earnedHours?.leftMilli,
      emails.some((e) => e.subject === "You received 50 bonus DAEX Cloud credits"),
      posthogEvents.some((e) => e.event === "ade_cloud_action" && e.properties.action === "owner_bonus" && e.properties.origin === "owner"),
    ]).toEqual([50, "none", 50_000, 50_000, 30_000, true, true]);
  });
});
