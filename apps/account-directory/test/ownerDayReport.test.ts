import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OWNER_DAY_UUID_PREFIX } from "../src/cloud/analytics";
import { FIXED_COSTS_KEY, runDailyCostReport } from "../src/cloud/costReport";
import { backfillOwnerDays, recentCompletedUtcDays } from "../src/cloud/ownerDayBackfill";
import { OWNER_USER_IDS_KEY, TEST_USER_IDS_KEY } from "../src/cloud/ownerDayMetrics";
import { createCloudProvider } from "../src/cloud/provider";
import { VOICE_FLEET_ROW } from "../src/daexVoice";
import { uuidFromSeed } from "../src/sinkUtils";
import {
  DAY,
  NOW,
  buildCloudHarness,
  providerCalls,
  seedAccount,
  seedComputer,
  type Harness,
} from "./cloudAccountHarness";

describe("ade_owner_day nightly P&L rollup and daily email", () => {
  const REPORT_DAY = "2026-12-30";
  const REPORT_DAY_START = Date.parse(`${REPORT_DAY}T00:00:00Z`);
  const POSTHOG_HOST = "https://posthog.test";

  const OWNER_USER = "user_arul_owner";
  const GIFTED_USER = "user_gifted_friend";
  const TEST_USER = "user_qa_test";
  const PAID_USER = "user_real_stripe_pro";
  const FREE_USER = "user_real_free";

  let harness: Harness;
  let capturedPosthog: Array<{ event: string; distinct_id: string; uuid: string; timestamp: string; properties: Record<string, unknown> }>;
  let gravityStatsHits: number;
  let gravityIndexHits: number;
  let openrouterCreditsHits: number;

  beforeEach(() => {
    harness = buildCloudHarness({ getToken: () => undefined, getClock: () => NOW });
    capturedPosthog = [];
    gravityStatsHits = 0;
    gravityIndexHits = 0;
    openrouterCreditsHits = 0;
    Object.assign(harness.env, {
      POSTHOG_PROJECT_TOKEN: "phc_test_owner_day",
      POSTHOG_HOST,
      RESEND_API_KEY: "re_test_key",
      CLOUD_ALERT_EMAIL: "arul@daex.dev",
      CLERK_SECRET_KEY: "sk_clerk_test",
      STRIPE_SECRET_KEY: "sk_live_test",
      GRAVITY_API_KEY: "gr_pub_test",
      CLOUDFLARE_BILLING_TOKEN: "cf_billing_test",
      OPENROUTER_MANAGEMENT_KEY: "sk-or-mgmt-test",
      AGENT37_API_KEY: "a37_test_key",
      GRAVITY_ADS: "all",
      GRAVITY_LIVE: "1",
      PRICING_V3: "all",
    });
    for (const [k, v] of [
      ["gravity_ads", "all"],
      ["gravity_live", "on"],
      ["pricing_v3", "all"],
      [FIXED_COSTS_KEY, JSON.stringify({ Clerk: 25, Domains: 6 })],
    ]) {
      harness.exec("insert or replace into cloud_settings (key, value, updated_at) values (?, ?, ?)", k, v, NOW);
    }

    // Five mutually exclusive accounts: Owner, Gifted, Test, Paid Stripe, Free.
    seedAccount(harness, OWNER_USER, {
      plan: "paid",
      paid_plan: "plus",
      stripe_status: "active",
      stripe_customer_id: "cus_owner",
      comp_plan: "max",
      comp_note: "Arul (owner)",
    });
    seedAccount(harness, GIFTED_USER, {
      plan: "free",
      comp_plan: "pro",
      comp_note: "Beta contributor gift",
    });
    seedAccount(harness, TEST_USER, {
      plan: "free",
      stripe_customer_id: "cus_test",
      test_plan: "pro",
      test_note: "QA test",
    });
    seedAccount(harness, PAID_USER, {
      plan: "paid",
      paid_plan: "pro",
      stripe_status: "active",
      stripe_customer_id: "cus_paid_real",
      period_start: REPORT_DAY_START - 5 * DAY,
    });
    seedAccount(harness, FREE_USER, { plan: "free" });

    // Computers: Linux on Agent37 + Mac on NoMac + held failed-save computer.
    seedComputer(harness, { user_id: OWNER_USER, instance_id: "mac_owner_1", type: "mac", provider: "nomac", disk_gb: 0, created_at: REPORT_DAY_START - DAY });
    seedComputer(harness, { user_id: GIFTED_USER, instance_id: "lin_gifted_1", type: "default", provider: "agent37", disk_gb: 4, created_at: REPORT_DAY_START - DAY });
    seedComputer(harness, { user_id: TEST_USER, instance_id: "lin_test_1", type: "default", provider: "agent37", disk_gb: 4, created_at: REPORT_DAY_START - DAY });
    seedComputer(harness, { user_id: PAID_USER, instance_id: "lin_paid_1", type: "default", provider: "agent37", disk_gb: 8, created_at: REPORT_DAY_START - DAY });
    seedComputer(harness, {
      user_id: FREE_USER,
      instance_id: "lin_free_held",
      type: "default",
      provider: "agent37",
      disk_gb: 12,
      disk_confirmed_gb: 12,
      idle_held_at: REPORT_DAY_START + 1000,
      idle_held_reason: "save failed",
      created_at: REPORT_DAY_START - 5 * DAY,
    });

    // Compute + billed disk in cloud_computer_days:
    // - Owner Mac (NoMac): $3.00 compute
    // - Gifted Linux (Agent37): $1.50 compute + $0.20 billed disk
    // - Test Linux (Agent37): $0.50 compute + $0.10 billed disk
    // - Paid Linux (Agent37): $2.00 compute + $0.40 billed disk
    // - Free Linux (Agent37): $1.00 compute + $0.30 billed disk
    for (const row of [
      { id: "mac_owner_1", uid: OWNER_USER, comp: 3_000_000, disk: null },
      { id: "lin_gifted_1", uid: GIFTED_USER, comp: 1_500_000, disk: 200_000 },
      { id: "lin_test_1", uid: TEST_USER, comp: 500_000, disk: 100_000 },
      { id: "lin_paid_1", uid: PAID_USER, comp: 2_000_000, disk: 400_000 },
      { id: "lin_free_held", uid: FREE_USER, comp: 1_000_000, disk: 300_000 },
    ]) {
      harness.exec(
        `insert into cloud_computer_days (instance_id, day, user_id, metered_ms, metered_milli, multiplier_milli, free_ms, cost_micros, disk_cost_micros, free_cost_micros)
         values (?, ?, ?, 3600000, 1000, 1000, 0, ?, ?, 0)`,
        row.id, REPORT_DAY, row.uid, row.comp, row.disk,
      );
    }

    // Peak disk rows (for spend_disk_estimate_usd comparison: 28 GB * DISK_COST_MICROS_PER_GB_DAY).
    for (const [uid, gb] of [[GIFTED_USER, 4], [TEST_USER, 4], [PAID_USER, 8], [FREE_USER, 12]] as const) {
      harness.exec("insert into cloud_disk_days (user_id, day, peak_gb, plan_gb, free) values (?, ?, ?, 4, 1)", uid, REPORT_DAY, gb);
    }

    // NoMac Mac drive upkeep ($0.45) + NoMac iPhone ($0.60) + Revyl iPhone ($1.20) + Revyl builds ($0.80).
    harness.exec(
      "insert into cloud_mac_sessions (session_id, instance_id, user_id, created_at, ended_at, end_reason, billed_seconds, cost_micros, upkeep) values ('ms_1', 'mac_owner_1', ?, ?, ?, 'drive_save', 60, 450000, 1)",
      OWNER_USER, REPORT_DAY_START + 1000, REPORT_DAY_START + 61000,
    );
    harness.exec(
      "insert into cloud_phones (phone_id, user_id, provider, state, created_at, updated_at, billed_seconds, cost_micros, free) values ('ph_nomac', ?, 'nomac', 'stopped', ?, ?, 3600, 600000, 0)",
      PAID_USER, REPORT_DAY_START + 2000, REPORT_DAY_START + 2000,
    );
    harness.exec(
      "insert into cloud_phones (phone_id, user_id, provider, state, created_at, updated_at, billed_seconds, cost_micros, free) values ('ph_revyl', ?, 'revyl', 'stopped', ?, ?, 1200, 1200000, 0)",
      OWNER_USER, REPORT_DAY_START + 3000, REPORT_DAY_START + 3000,
    );
    harness.exec(
      "insert into cloud_revyl_days (user_id, day, cost_micros, free, read_at) values (?, ?, 800000, 0, ?)",
      OWNER_USER, REPORT_DAY, REPORT_DAY_START + 4000,
    );

    // OpenRouter fallback spend ($2.50) + Composio ($0.35) + Voice ($0.25).
    harness.exec("insert into cloud_free_model_spend (day, user_id, micros, calls, gravity_micros) values (?, '*', 2500000, 20, 0)", REPORT_DAY);
    harness.exec("insert into cloud_free_model_spend (day, user_id, micros, calls, gravity_micros) values (?, ?, 2500000, 20, 0)", REPORT_DAY, FREE_USER);
    harness.exec("insert into composio_usage_days (day, user_id, toolkit_slug, rate_tier, calls, new_connections, cost_micros) values (?, ?, 'gmail', 'tier_001', 35, 1, 350000)", REPORT_DAY, PAID_USER);
    harness.exec(
      "insert into voice_usage_days (day, user_id, calls, duration_seconds, estimated_cost_micros, reserved_cost_micros, updated_at) values (?, ?, 2, 120, 250000, 0, ?)",
      REPORT_DAY, VOICE_FLEET_ROW, REPORT_DAY_START + 5000,
    );

    // Sponsored counts: Free Models (100 req, 60 filled) + Cloud/Phone (50 reply + 10 timed = 60 req, 85-60+5 = 30 filled), hides = 4 + 2 = 6.
    // Proofs: 75 free_model, 20 linux, 5 phone -> 75% Free Models, 25% Cloud/Phone.
    for (const [kind, count] of [
      ["fm_request", 400],
      ["fm_gravity", 380],
      ["fm_ad", 100],
      ["fm_ad_fill", 60],
      ["ad_request", 50],
      ["ad_fill", 85],
      ["card_request", 10],
      ["card_fill", 5],
      ["ad_hide:above_prompt", 4],
      ["card_hide", 2],
      ["proof:free_model", 75],
      ["proof:linux", 20],
      ["proof:phone", 5],
    ] as const) {
      harness.exec("insert into cloud_sponsored_days (day, user_id, kind, count) values (?, '*', ?, ?)", REPORT_DAY, kind, count);
    }
    harness.exec("insert into cloud_sponsored_days (day, user_id, kind, count) values (?, ?, 'fm_ad', 100)", REPORT_DAY, FREE_USER);
    harness.exec("insert into cloud_sponsored_days (day, user_id, kind, count) values (?, ?, 'fm_ad_fill', 60)", REPORT_DAY, FREE_USER);

    const baseFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(`${POSTHOG_HOST}/i/v0/e/`)) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          event: string;
          distinct_id: string;
          uuid: string;
          timestamp: string;
          properties: Record<string, unknown>;
        };
        capturedPosthog.push(body);
        return Response.json({ status: 1 });
      }
      if (url.startsWith("https://api.cloudflare.com/client/v4/user/billing/history")) {
        return Response.json({ result: [{ type: "invoice", amount: "31.00", occurred_at: "2026-12-01T00:00:00Z" }] });
      }
      if (url.startsWith("https://platform.trygravity.com/publisher-dashboard/stats")) {
        gravityStatsHits += 1;
        return Response.json({ totalRevenue: 20.0, totalImpressions: 400, totalClicks: 12 });
      }
      if (url.startsWith("https://api-interface.trygravity.com/index/attributions")) {
        gravityIndexHits += 1;
        return Response.json({ summary: { revenue_cents: 150, conversions: 1 } });
      }
      if (url.startsWith("https://openrouter.ai/api/v1/credits")) {
        openrouterCreditsHits += 1;
        return Response.json({ data: { total_credits: 105.0, total_usage: 64.2 } });
      }
      if (url.startsWith("https://api.stripe.com/v1/charges")) {
        return Response.json({
          has_more: false,
          data: [
            // Real Stripe Pro customer charge ($20.00, fee $0.88)
            { id: "ch_real", amount: 2000, status: "succeeded", paid: true, livemode: true, customer: "cus_paid_real", balance_transaction: { fee: 88 } },
            // Owner account charge ($5.00 -> excluded!)
            { id: "ch_owner", amount: 500, status: "succeeded", paid: true, livemode: true, customer: "cus_owner", balance_transaction: { fee: 45 } },
            // Test account charge ($10.00 -> excluded!)
            { id: "ch_test", amount: 1000, status: "succeeded", paid: true, livemode: true, customer: "cus_test", balance_transaction: { fee: 59 } },
          ],
        });
      }
      if (url.startsWith("https://api.stripe.com/v1/refunds")) {
        return Response.json({
          has_more: false,
          data: [
            // Real customer partial refund ($5.00)
            { id: "re_real", amount: 500, status: "succeeded", charge: { id: "ch_real", customer: "cus_paid_real", livemode: true }, balance_transaction: { fee: 0 } },
            // Owner refund ($5.00 -> excluded)
            { id: "re_owner", amount: 500, status: "succeeded", charge: { id: "ch_owner", customer: "cus_owner", livemode: true }, balance_transaction: { fee: 0 } },
          ],
        });
      }
      if (url.startsWith("https://api.clerk.com/v1/users/")) {
        const uid = decodeURIComponent(url.split("/v1/users/")[1] ?? "");
        const email = uid === OWNER_USER ? "arul@daex.dev" : uid === TEST_USER ? "qa@example.com" : `${uid}@users.test`;
        return Response.json({
          id: uid,
          email_addresses: [{ id: "em_1", email_address: email }],
          primary_email_address_id: "em_1",
          private_metadata: uid === TEST_USER ? { ade_internal: true } : {},
        });
      }
      return baseFetch(input as RequestInfo, init);
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("computes each metric once, avoids double counting, separates owner/gifted/test, excludes owner/test Stripe charges, and matches the daily email", async () => {
    const provider = createCloudProvider("a37_test_key");
    const result = await runDailyCostReport(harness.env, REPORT_DAY, { provider, now: NOW });

    // Wait for fire-and-forget PostHog captures to settle.
    await vi.waitFor(() => {
      expect(capturedPosthog.some((e) => e.event === "ade_owner_day")).toBe(true);
      expect(capturedPosthog.some((e) => e.event === "ade_free_models_day")).toBe(true);
    });

    // Gravity stats and Index fetched strictly ONCE (no duplicate fetch inside adPriceReport).
    expect(gravityStatsHits).toBe(1);
    expect(gravityIndexHits).toBe(1);
    expect(openrouterCreditsHits).toBe(1);

    const ownerEvent = capturedPosthog.find((e) => e.event === "ade_owner_day")!;
    expect(ownerEvent.distinct_id).toBe("ade-cloud-server");
    expect(ownerEvent.timestamp).toBe(`${REPORT_DAY}T12:00:00.000Z`);
    expect(ownerEvent.uuid).toBe(await uuidFromSeed(`${OWNER_DAY_UUID_PREFIX}:${REPORT_DAY}`));

    // Aggregate-only privacy check: zero user IDs or emails anywhere in event payload.
    const serialized = JSON.stringify(ownerEvent);
    for (const sensitive of [OWNER_USER, GIFTED_USER, TEST_USER, PAID_USER, FREE_USER, "arul@daex.dev", "cus_paid_real"]) {
      expect(serialized).not.toContain(sensitive);
    }

    const p = ownerEvent.properties;
    // Provider spend (December has 31 days: Cloudflare $31/31 = $1.00; Fixed $31/31 = $1.00):
    // - Agent37: Linux compute ($1.50 + $0.50 + $2.00 + $1.00 = $5.00) + disk ($0.20 + $0.10 + $0.40 + $0.30 = $1.00) + snapshots ($0) = $6.00
    // - NoMac: Mac compute ($3.00) + Mac upkeep ($0.45) + NoMac iPhone ($0.60) = $4.05
    // - Revyl: Revyl iPhone ($1.20) + Revyl builds ($0.80) = $2.00
    // - OpenRouter: $2.50
    // - Cloudflare: $1.00, Composio: $0.35, Voice: $0.25, TypeSafe: null
    // - Fixed day: $1.00 (month $31.00, to-date $30.00)
    // Total non-overlapping spend = 6.00 + 4.05 + 2.00 + 2.50 + 1.00 + 0.35 + 0.25 + 1.00 = $17.15!
    expect(p.spend_agent37_usd).toBe(6);
    expect(p.spend_nomac_usd).toBe(4.05);
    expect(p.spend_revyl_usd).toBe(2);
    expect(p.spend_openrouter_usd).toBe(2.5);
    expect(p.spend_cloudflare_usd).toBe(1);
    expect(p.spend_composio_usd).toBe(0.35);
    expect(p.spend_voice_usd).toBe(0.25);
    expect(p.spend_typesafe_usd).toBeNull();
    expect(p.spend_disk_estimate_usd).toBeGreaterThan(0);

    // Existing usage breakdown matches cloud_account_days parts:
    expect(p.spend_compute_usd).toBe(8);
    expect(p.spend_disk_usd).toBe(1);
    expect(p.spend_snapshots_usd).toBe(0);
    expect(p.spend_phone_usd).toBe(2.6);
    expect(p.spend_free_models_usd).toBe(2.5);

    // Totals & fixed costs (no double counting!):
    expect(p.fixed_costs_month_usd).toBe(31);
    expect(p.fixed_costs_day_usd).toBe(1);
    expect(p.fixed_costs_to_date_usd).toBe(30);
    expect(p.spend_total_usd).toBe(17.15);

    // Real Stripe income: $20.00 gross - $0.88 fee - $5.00 refund = $14.12; owner ($5-$5=0) + test ($10) excluded = $10.00.
    expect(p.stripe_gross_usd).toBe(20);
    expect(p.stripe_fees_usd).toBe(0.88);
    expect(p.stripe_refunds_usd).toBe(5);
    expect(p.stripe_net_usd).toBe(14.12);
    expect(p.stripe_excluded_owner_and_test_usd).toBe(10);

    // Gravity publisher income & Advertise spend:
    expect(p.gravity_publisher_ads_usd).toBe(20);
    expect(p.gravity_publisher_index_usd).toBe(1.5);
    expect(p.gravity_advertise_spend_usd).toBeNull();

    // Total income & net: $14.12 + $20.00 + $1.50 = $35.62; net = $35.62 - $17.15 = +$18.47.
    expect(p.income_total_usd).toBe(35.62);
    expect(p.net_usd).toBe(18.47);

    // Ad delivery & product splits:
    expect(p.ad_impressions).toBe(400);
    expect(p.ad_clicks).toBe(12);
    expect(p.ad_hides).toBe(6);
    expect(p.ad_requests_total).toBe(160);
    expect(p.ad_filled_total).toBe(90);
    expect(p.cloud_phone_ad_requests).toBe(60);
    expect(p.cloud_phone_ad_filled).toBe(30);
    expect(p.free_models_ad_revenue_usd).toBe(15);
    expect(p.cloud_phone_ad_revenue_usd).toBe(5);
    expect(p.free_models_ad_impressions).toBeNull();
    expect(p.free_models_ad_clicks).toBeNull();
    expect(p.cloud_phone_ad_impressions).toBeNull();
    expect(p.cloud_phone_ad_clicks).toBeNull();

    // Partner balance snapshots:
    expect(p.balance_agent37_usd).toBe(100);
    expect(p.balance_openrouter_usd).toBe(40.8);
    expect(p.balance_nomac_usd).toBeNull();
    expect(p.balance_revyl_credits_usd).toBeNull();

    // Failed-save idle backlog (1 computer holding 12 GB):
    expect(p.idle_failed_save_backlog).toBe(1);
    expect(p.idle_failed_save_disk_usd).toBeGreaterThan(0);

    // Mutually exclusive account-type cost partition:
    // - Owner: $3.00 Mac + $1.20 Revyl phone + $0.80 Revyl builds = $5.00
    // - Gifted: $1.50 compute + $0.20 disk = $1.70
    // - Test: $0.50 compute + $0.10 disk = $0.60
    // - Paid: $2.00 compute + $0.40 disk + $0.60 NoMac phone = $3.00
    // - Free: $1.00 compute + $0.30 disk + $2.50 OpenRouter = $3.80
    expect(p.owner_cost_usd).toBe(5);
    expect(p.gifted_cost_usd).toBe(1.7);
    expect(p.test_cost_usd).toBe(0.6);
    expect(p.paid_stripe_cost_usd).toBe(3);
    expect(p.free_cost_usd).toBe(3.8);

    // Source gaps list every unavailable or estimated source.
    expect(p.source_gaps).toEqual(expect.arrayContaining([
      "ad_impressions_clicks_not_split_by_product",
      "ad_product_revenue_split_estimated_by_proof_share",
      "balance_nomac_unavailable",
      "balance_revyl_unavailable",
      "cloudflare_spend_prorated_invoice",
      "gravity_advertise_spend_unavailable",
      "typesafe_spend_unpriced",
    ]));

    // Daily email separates Owner, Gifted, and Test and matches real income & spend numbers.
    const email = String(providerCalls(harness, /POST https:\/\/api\.resend\.com\/emails$/).at(-1)?.body?.text ?? "");
    expect(result.emailText).toBe(email);
    expect(email).toContain("Real income (2026-12-30 UTC): $35.62 (Stripe net $14.12, Gravity ads $20.00, Index $1.50) vs total spend $17.15, net +$18.47.");
    expect(email).toContain("Owner accounts this month: 1 account, $5.00 cost.");
    expect(email).toContain("Gifted plans this month: 1 account, $1.70 cost ($0 income).");
    expect(email).toContain("Test accounts this month: 1 account, $0.60 cost.");
    expect(email).toContain("prorated plan estimate");
  });

  it("emits null (never silent zero) and records source_gaps when optional keys and fixed costs are unset", async () => {
    const envMap = harness.env as unknown as Record<string, unknown>;
    delete envMap.STRIPE_SECRET_KEY;
    delete envMap.GRAVITY_API_KEY;
    delete envMap.CLOUDFLARE_BILLING_TOKEN;
    delete envMap.OPENROUTER_MANAGEMENT_KEY;
    delete envMap.AGENT37_API_KEY;
    harness.exec("delete from cloud_settings where key = ?", FIXED_COSTS_KEY);

    const { ownerDay } = await runDailyCostReport(harness.env, REPORT_DAY, { dryRun: true, now: NOW });

    expect(ownerDay.spendCloudflareUsd).toBeNull();
    expect(ownerDay.fixedCostsMonthUsd).toBeNull();
    expect(ownerDay.fixedCostsDayUsd).toBeNull();
    expect(ownerDay.fixedCostsToDateUsd).toBeNull();
    expect(ownerDay.stripeGrossUsd).toBeNull();
    expect(ownerDay.stripeFeesUsd).toBeNull();
    expect(ownerDay.stripeRefundsUsd).toBeNull();
    expect(ownerDay.stripeNetUsd).toBeNull();
    expect(ownerDay.gravityPublisherAdsUsd).toBeNull();
    expect(ownerDay.gravityPublisherIndexUsd).toBeNull();
    expect(ownerDay.incomeTotalUsd).toBeNull();
    expect(ownerDay.netUsd).toBeNull();
    expect(ownerDay.balanceAgent37Usd).toBeNull();
    expect(ownerDay.balanceOpenrouterUsd).toBeNull();
    expect(ownerDay.sourceGaps).toEqual(expect.arrayContaining([
      "balance_agent37_key_unset",
      "balance_openrouter_key_unset",
      "cloudflare_billing_token_unset",
      "fixed_costs_unset",
      "gravity_api_key_unset",
      "stripe_key_unset",
    ]));
    // Dry run emits zero PostHog events and zero emails.
    expect(capturedPosthog).toHaveLength(0);
    expect(providerCalls(harness, /POST https:\/\/api\.resend\.com\/emails$/)).toHaveLength(0);

    // Unconfigured PostHog token must keep `sent: false` even when `send: true`.
    delete envMap.POSTHOG_PROJECT_TOKEN;
    const unsent = await backfillOwnerDays(harness.env, [REPORT_DAY], { send: true, now: Date.parse("2027-01-01T03:00:00Z") });
    expect(unsent[0]!.sent).toBe(false);
  });

  it("backfillOwnerDays defaults to dry-run, strips point-in-time snapshots on historical days, and uses revision seeds when reconciling", async () => {
    // Support owner/test classification via cloud_settings keys as well.
    harness.exec("insert or replace into cloud_settings (key, value, updated_at) values (?, ?, ?)", OWNER_USER_IDS_KEY, OWNER_USER, NOW);
    harness.exec("insert or replace into cloud_settings (key, value, updated_at) values (?, ?, ?)", TEST_USER_IDS_KEY, TEST_USER, NOW);

    const recent = recentCompletedUtcDays(2, Date.parse("2027-01-02T03:00:00Z"));
    expect(recent).toEqual(["2026-12-31", "2027-01-01"]);

    // Seed retained ledger row (simulating expired `cloud_free_model_spend` & historical snapshot/plan preservation).
    harness.exec("delete from cloud_free_model_spend where day = ?", REPORT_DAY);
    harness.exec(
      "insert or replace into cloud_account_days (user_id, day, plan_id, cost_micros, income_micros, snapshot_cost_micros, model_cost_micros) values (?, ?, 'free', 4500000, 0, 500000, 2500000)",
      FREE_USER, REPORT_DAY,
    );

    const dry = await backfillOwnerDays(harness.env, ["2026-12-30"], {
      now: Date.parse("2027-01-02T03:00:00Z"),
      revision: "r2",
    });
    expect(dry).toHaveLength(1);
    expect(dry[0]!.sent).toBe(false);
    expect(dry[0]!.uuid).toBe(await uuidFromSeed(`${OWNER_DAY_UUID_PREFIX}:2026-12-30:r2`));
    expect(dry[0]!.summary.balanceAgent37Usd).toBeNull();
    expect(dry[0]!.summary.balanceOpenrouterUsd).toBeNull();
    expect(dry[0]!.summary.idleFailedSaveBacklog).toBeNull();
    expect(dry[0]!.summary.spendOpenrouterUsd).toBe(2.5);
    expect(dry[0]!.summary.spendSnapshotsUsd).toBe(0.5);
    expect(dry[0]!.summary.sourceGaps).toContain("backfill_snapshots_omitted");
    expect(capturedPosthog).toHaveLength(0);

    await expect(
      backfillOwnerDays(harness.env, ["2027-01-02"], { now: Date.parse("2027-01-02T03:00:00Z") }),
    ).rejects.toThrow(/incomplete or future UTC day/);

    await expect(
      backfillOwnerDays(harness.env, ["2026-02-30"], { now: Date.parse("2027-01-02T03:00:00Z") }),
    ).rejects.toThrow(/Invalid UTC day/);
  });

  it("rejects null OpenRouter credit fields and truncated Stripe pagination instead of publishing incomplete figures", async () => {
    const prevFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("https://openrouter.ai/api/v1/credits")) {
        return Response.json({ data: { total_credits: null, total_usage: null } });
      }
      if (url.startsWith("https://api.stripe.com/v1/charges")) {
        return Response.json({
          has_more: true,
          data: [{ id: "ch_page", amount: 1000, status: "succeeded", paid: true, livemode: true, customer: "cus_paid_real", balance_transaction: { fee: 59 } }],
        });
      }
      return prevFetch(input as RequestInfo, init);
    });

    const { ownerDay, emailText } = await runDailyCostReport(harness.env, REPORT_DAY, {
      provider: createCloudProvider("a37_test_key"),
      dryRun: true,
      now: NOW,
    });

    expect(ownerDay.balanceOpenrouterUsd).toBeNull();
    expect(ownerDay.stripeGrossUsd).toBeNull();
    expect(ownerDay.stripeNetUsd).toBeNull();
    expect(ownerDay.sourceGaps).toEqual(expect.arrayContaining([
      "balance_openrouter_unreadable",
      "stripe_pagination_truncated",
      "income_total_partial",
    ]));
    expect(emailText).toContain("Real income (partial)");
    expect(emailText).toContain("stripe_pagination_truncated");
  });
});
