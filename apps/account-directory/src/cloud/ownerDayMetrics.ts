/**
 * Authoritative nightly owner P&L, provider spend, Stripe cash income,
 * account-type cost partitioning, and partner balance snapshots for
 * `ade_owner_day` and the daily owner email (`costReport.ts`).
 *
 * Every value is computed once per completed UTC day and reused across both
 * the daily email and the PostHog `ade_owner_day` event. Unreadable or
 * unavailable sources stay `null` (never a silent zero) and are listed in
 * `sourceGaps`.
 */

import { VOICE_FLEET_ROW } from "../daexVoice";
import type { OwnerDaySummary } from "./analytics";
import { stripeRequest } from "./billing";
import { isExampleAddress, lookupClerkUser } from "./email";
import type { GravityEnv } from "./gravity";
import type { IdleCleanupDayReport } from "./idleCleanup";
import { DISK_COST_MICROS_PER_GB_DAY, isPaidPlanId } from "./plans";
import { createCloudProvider, type CloudProvider } from "./provider";
import type { SponsoredDayMetrics } from "./sponsoredReport";
import {
  compPlanOf,
  readSetting,
  reportCloudFailure,
  stripeRules,
  type AccountRow,
  type CloudEnv,
} from "./store";

export type OwnerAccountCategory = "owner" | "test" | "gifted" | "paid" | "free";

export const OWNER_USER_IDS_KEY = "owner_user_ids";
export const TEST_USER_IDS_KEY = "test_user_ids";

const OWNER_NOTE_RE = /\bowner\b/i;
const TEST_NOTE_RE = /\b(?:test|smoke|qa|internal)\b/i;
const STRIPE_PAGE_LIMIT = 20;
const CLERK_LOOKUP_CONCURRENCY = 6;

export const microsToUsd = (micros: number): number => Math.round(micros) / 1_000_000;
export const roundUsd = (usd: number): number => Math.round(usd * 1_000_000) / 1_000_000;

type AccountCandidate = Pick<
  AccountRow,
  | "user_id"
  | "plan"
  | "paid_plan"
  | "stripe_status"
  | "stripe_customer_id"
  | "comp_plan"
  | "comp_note"
  | "test_plan"
  | "test_computers"
  | "test_hours_milli"
  | "test_note"
>;

export type AccountClassification = {
  ownerUserIds: ReadonlySet<string>;
  testUserIds: ReadonlySet<string>;
  excludedStripeCustomerIds: ReadonlySet<string>;
  /** True when `owner_user_ids` or `test_user_ids` settings could not be read cleanly. */
  settingsUnreadable: boolean;
  gaps: string[];
  categoryOf: (
    userId: string,
    account: Pick<AccountRow, "plan" | "paid_plan" | "stripe_status" | "comp_plan" | "comp_note" | "test_plan" | "test_computers" | "test_hours_milli" | "test_note"> | undefined,
    opts?: { compEndedPlan?: string | null; ledgerPlanId?: string | null },
  ) => OwnerAccountCategory;
};

function parseUserIdList(raw: string | null): Set<string> {
  if (!raw?.trim()) return new Set();
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return new Set(parsed.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).map((entry) => entry.trim()));
      }
    } catch {
      // Fall through to comma-separated parsing.
    }
  }
  return new Set(trimmed.split(/[,\s]+/).map((entry) => entry.trim()).filter(Boolean));
}

function hasTestFields(
  account: Pick<AccountRow, "test_plan" | "test_computers" | "test_hours_milli" | "test_note"> | undefined,
): boolean {
  if (!account) return false;
  return (
    account.test_plan != null
    || account.test_computers != null
    || account.test_hours_milli != null
    || Boolean(account.test_note?.trim())
  );
}

/**
 * Classifies every account into exactly one mutually exclusive bucket:
 * `owner` > `test` > `gifted` > `paid` > `free`.
 *
 * Owner accounts are identified without hardcoding user IDs via:
 * 1. Optional `cloud_settings.owner_user_ids` list
 * 2. `comp_note` marking owner (e.g. "Arul (owner)")
 * 3. Clerk email matching `CLOUD_ALERT_EMAIL` (for comp/paid/test candidates)
 *
 * Test accounts are identified via:
 * 1. Optional `cloud_settings.test_user_ids` list
 * 2. Non-null `test_plan` / `test_computers` / `test_hours_milli` / `test_note`
 * 3. Non-owner Clerk accounts marked `ade_internal: true` or `@example.{com,net,org}`
 */
export async function loadAccountClassification(
  env: CloudEnv,
  extraAccounts: ReadonlyArray<Pick<AccountRow, "user_id" | "stripe_customer_id" | "comp_plan" | "comp_note" | "test_plan" | "test_computers" | "test_hours_milli" | "test_note">> = [],
): Promise<AccountClassification> {
  const gaps: string[] = [];
  let ownerSettingFailed = false;
  let testSettingFailed = false;
  const [ownerSetting, testSetting, specialRows] = await Promise.all([
    readSetting(env, OWNER_USER_IDS_KEY).catch((error: unknown) => {
      ownerSettingFailed = true;
      reportCloudFailure("cloud.owner_day_classification_setting_failed", {
        key: OWNER_USER_IDS_KEY,
        message: error instanceof Error ? error.message : "unknown",
      });
      return null;
    }),
    readSetting(env, TEST_USER_IDS_KEY).catch((error: unknown) => {
      testSettingFailed = true;
      reportCloudFailure("cloud.owner_day_classification_setting_failed", {
        key: TEST_USER_IDS_KEY,
        message: error instanceof Error ? error.message : "unknown",
      });
      return null;
    }),
    env.DB.prepare(`
      select user_id, plan, paid_plan, stripe_status, stripe_customer_id, comp_plan, comp_note,
        test_plan, test_computers, test_hours_milli, test_note
      from cloud_accounts
      where deleted_at is null and (
        comp_plan is not null
        or stripe_customer_id is not null
        or plan = 'paid'
        or test_plan is not null
        or test_computers is not null
        or test_hours_milli is not null
        or test_note is not null
      )
    `).all<AccountCandidate>(),
  ]);
  if (ownerSettingFailed) gaps.push("owner_user_ids_unreadable");
  if (testSettingFailed) gaps.push("test_user_ids_unreadable");
  const settingsUnreadable = ownerSettingFailed || testSettingFailed;

  const ownerUserIds = parseUserIdList(ownerSetting);
  const testUserIds = parseUserIdList(testSetting);
  const byUser = new Map<string, Pick<AccountCandidate, "user_id" | "stripe_customer_id" | "comp_plan" | "comp_note" | "test_plan" | "test_computers" | "test_hours_milli" | "test_note">>();
  for (const row of specialRows.results ?? []) byUser.set(row.user_id, row);
  for (const row of extraAccounts) {
    if (!byUser.has(row.user_id)) byUser.set(row.user_id, row);
  }

  for (const row of byUser.values()) {
    if (OWNER_NOTE_RE.test(row.comp_note ?? "")) ownerUserIds.add(row.user_id);
    else if (hasTestFields(row) || TEST_NOTE_RE.test(row.comp_note ?? "")) testUserIds.add(row.user_id);
  }

  const ownerEmail = env.CLOUD_ALERT_EMAIL?.trim().toLowerCase() || null;
  const candidates = [...byUser.values()].filter((row) => !ownerUserIds.has(row.user_id));
  if (candidates.length > 0 && !env.CLERK_SECRET_KEY?.trim()) {
    gaps.push("clerk_key_unset");
  } else if (env.CLERK_SECRET_KEY?.trim() && candidates.length > 0) {
    let clerkFailures = 0;
    for (let index = 0; index < candidates.length; index += CLERK_LOOKUP_CONCURRENCY) {
      const slice = candidates.slice(index, index + CLERK_LOOKUP_CONCURRENCY);
      const lookups = await Promise.all(
        slice.map((row) =>
          lookupClerkUser(env, row.user_id).catch((): { kind: "unavailable" } => ({ kind: "unavailable" })),
        ),
      );
      for (let i = 0; i < slice.length; i += 1) {
        const row = slice[i]!;
        const lookup = lookups[i]!;
        if (lookup.kind === "unavailable") {
          clerkFailures += 1;
          continue;
        }
        if (lookup.kind !== "found") continue;
        const user = lookup.user;
        const email = user.email?.trim().toLowerCase() ?? "";
        if (ownerEmail && email && email === ownerEmail) {
          ownerUserIds.add(row.user_id);
          testUserIds.delete(row.user_id);
        } else if (user.internal || (email && isExampleAddress(email))) {
          testUserIds.add(row.user_id);
        }
      }
    }
    if (clerkFailures > 0) {
      gaps.push("clerk_classification_incomplete");
      reportCloudFailure("cloud.owner_day_clerk_lookup_failed", { failures: clerkFailures, total: candidates.length });
    }
  }

  // Ensure strict disjointness: owner always wins over test.
  for (const id of ownerUserIds) testUserIds.delete(id);

  const excludedStripeCustomerIds = new Set<string>();
  for (const row of byUser.values()) {
    if ((ownerUserIds.has(row.user_id) || testUserIds.has(row.user_id)) && row.stripe_customer_id?.trim()) {
      excludedStripeCustomerIds.add(row.stripe_customer_id.trim());
    }
  }

  return {
    ownerUserIds,
    testUserIds,
    excludedStripeCustomerIds,
    settingsUnreadable,
    gaps,
    categoryOf(userId, account, opts) {
      if (ownerUserIds.has(userId) || OWNER_NOTE_RE.test(account?.comp_note ?? "")) return "owner";
      if (testUserIds.has(userId) || hasTestFields(account)) return "test";
      if ((account && compPlanOf(account) != null) || (opts?.compEndedPlan != null && isPaidPlanId(opts.compEndedPlan))) {
        return "gifted";
      }
      if (opts?.ledgerPlanId != null) {
        return isPaidPlanId(opts.ledgerPlanId) ? "paid" : "free";
      }
      if (account && stripeRules(account) === "paid") return "paid";
      return "free";
    },
  };
}

export type StripeDayIncome = {
  grossUsd: number | null;
  feesUsd: number | null;
  refundsUsd: number | null;
  netUsd: number | null;
  excludedOwnerAndTestUsd: number | null;
  gaps: string[];
};

type StripeListResponse<T> = { data?: T[]; has_more?: boolean };
type StripeBalanceTx = { fee?: unknown; net?: unknown; amount?: unknown };
type StripeCharge = {
  id?: unknown;
  amount?: unknown;
  status?: unknown;
  paid?: unknown;
  livemode?: unknown;
  customer?: unknown;
  receipt_email?: unknown;
  billing_details?: { email?: unknown } | null;
  metadata?: Record<string, unknown> | null;
  balance_transaction?: StripeBalanceTx | string | null;
};
type StripeRefund = {
  id?: unknown;
  amount?: unknown;
  status?: unknown;
  charge?: StripeCharge | string | null;
  metadata?: Record<string, unknown> | null;
  balance_transaction?: StripeBalanceTx | string | null;
};

async function readStripeList<T extends { id?: unknown }>(
  env: Pick<CloudEnv, "STRIPE_SECRET_KEY">,
  basePath: string,
  params: URLSearchParams,
): Promise<{ ok: true; items: T[]; truncated: boolean } | { ok: false }> {
  const items: T[] = [];
  let startingAfter: string | null = null;
  for (let page = 0; page < STRIPE_PAGE_LIMIT; page += 1) {
    const query = new URLSearchParams(params);
    if (startingAfter) query.set("starting_after", startingAfter);
    const body = await stripeRequest(env, "GET", `${basePath}?${query.toString()}`) as StripeListResponse<T> | null;
    if (!body || !Array.isArray(body.data)) return { ok: false };
    items.push(...body.data);
    if (!body.has_more || body.data.length === 0) return { ok: true, items, truncated: false };
    const lastId = body.data[body.data.length - 1]?.id;
    if (typeof lastId !== "string" || !lastId) return { ok: true, items, truncated: true };
    startingAfter = lastId;
  }
  return { ok: true, items, truncated: true };
}

function isExcludedStripeCharge(
  charge: StripeCharge | null | undefined,
  classification: Pick<AccountClassification, "ownerUserIds" | "testUserIds" | "excludedStripeCustomerIds">,
  ownerEmail: string | null,
): boolean {
  if (!charge) return false;
  if (charge.livemode === false) return true;
  const customerId = typeof charge.customer === "string"
    ? charge.customer
    : charge.customer && typeof charge.customer === "object" && typeof (charge.customer as { id?: unknown }).id === "string"
      ? (charge.customer as { id: string }).id
      : null;
  if (customerId && classification.excludedStripeCustomerIds.has(customerId)) return true;
  const metaUser = typeof charge.metadata?.ade_user_id === "string"
    ? charge.metadata.ade_user_id
    : typeof charge.metadata?.user_id === "string"
      ? charge.metadata.user_id
      : null;
  if (metaUser && (classification.ownerUserIds.has(metaUser) || classification.testUserIds.has(metaUser))) return true;
  const emails = [charge.receipt_email, charge.billing_details?.email]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim().toLowerCase());
  for (const email of emails) {
    if (ownerEmail && email === ownerEmail) return true;
    if (isExampleAddress(email)) return true;
  }
  return false;
}

/**
 * Reads real Stripe cash income for `day` (UTC): succeeded charges minus
 * Stripe processing fees minus succeeded refunds, excluding owner and test
 * accounts. Returns `null` fields + `source_gaps` when `STRIPE_SECRET_KEY` is
 * unset or the Stripe API cannot be read.
 */
export async function readStripeDayIncome(
  env: Pick<CloudEnv, "STRIPE_SECRET_KEY" | "CLOUD_ALERT_EMAIL">,
  day: string,
  classification: Pick<AccountClassification, "ownerUserIds" | "testUserIds" | "excludedStripeCustomerIds"> & { settingsUnreadable?: boolean },
): Promise<StripeDayIncome> {
  if (!env.STRIPE_SECRET_KEY?.trim()) {
    return {
      grossUsd: null,
      feesUsd: null,
      refundsUsd: null,
      netUsd: null,
      excludedOwnerAndTestUsd: null,
      gaps: ["stripe_key_unset"],
    };
  }
  if (classification.settingsUnreadable) {
    return {
      grossUsd: null,
      feesUsd: null,
      refundsUsd: null,
      netUsd: null,
      excludedOwnerAndTestUsd: null,
      gaps: ["stripe_classification_incomplete"],
    };
  }
  const dayStartSec = Math.floor(Date.parse(`${day}T00:00:00Z`) / 1000);
  const dayEndSec = dayStartSec + 86_400;
  const ownerEmail = env.CLOUD_ALERT_EMAIL?.trim().toLowerCase() || null;

  const chargeParams = new URLSearchParams({
    "created[gte]": String(dayStartSec),
    "created[lt]": String(dayEndSec),
    limit: "100",
  });
  chargeParams.append("expand[]", "data.balance_transaction");

  const refundParams = new URLSearchParams({
    "created[gte]": String(dayStartSec),
    "created[lt]": String(dayEndSec),
    limit: "100",
  });
  refundParams.append("expand[]", "data.charge");
  refundParams.append("expand[]", "data.balance_transaction");

  try {
    const [chargesRes, refundsRes] = await Promise.all([
      readStripeList<StripeCharge>(env, "/charges", chargeParams),
      readStripeList<StripeRefund>(env, "/refunds", refundParams),
    ]);
    if (!chargesRes.ok || !refundsRes.ok) {
      return {
        grossUsd: null,
        feesUsd: null,
        refundsUsd: null,
        netUsd: null,
        excludedOwnerAndTestUsd: null,
        gaps: ["stripe_api_unreadable"],
      };
    }

    if (chargesRes.truncated || refundsRes.truncated) {
      reportCloudFailure("cloud.owner_day_stripe_pagination_truncated", {
        day,
        chargesCount: chargesRes.items.length,
        refundsCount: refundsRes.items.length,
      });
      return {
        grossUsd: null,
        feesUsd: null,
        refundsUsd: null,
        netUsd: null,
        excludedOwnerAndTestUsd: null,
        gaps: ["stripe_pagination_truncated"],
      };
    }

    const gaps: string[] = [];

    let grossCents = 0;
    let feesCents = 0;
    let refundsCents = 0;
    let excludedCents = 0;
    let feeMissing = false;

    for (const charge of chargesRes.items) {
      if (charge.status !== "succeeded" || charge.paid === false) continue;
      const amount = typeof charge.amount === "number" && Number.isFinite(charge.amount) ? charge.amount : 0;
      if (isExcludedStripeCharge(charge, classification, ownerEmail)) {
        excludedCents += amount;
        continue;
      }
      grossCents += amount;
      const tx = charge.balance_transaction && typeof charge.balance_transaction === "object"
        ? charge.balance_transaction
        : null;
      if (tx && typeof tx.fee === "number" && Number.isFinite(tx.fee)) {
        feesCents += tx.fee;
      } else if (amount > 0) {
        feeMissing = true;
      }
    }

    for (const refund of refundsRes.items) {
      if (refund.status !== "succeeded") continue;
      const amount = typeof refund.amount === "number" && Number.isFinite(refund.amount) ? refund.amount : 0;
      const parentCharge = refund.charge && typeof refund.charge === "object" ? refund.charge : null;
      if (isExcludedStripeCharge(parentCharge, classification, ownerEmail)) {
        excludedCents -= amount;
        continue;
      }
      refundsCents += amount;
      const tx = refund.balance_transaction && typeof refund.balance_transaction === "object"
        ? refund.balance_transaction
        : null;
      if (tx && typeof tx.fee === "number" && Number.isFinite(tx.fee)) {
        feesCents += tx.fee;
      }
    }

    if (feeMissing) gaps.push("stripe_fees_incomplete");

    const grossUsd = roundUsd(grossCents / 100);
    const feesUsd = feeMissing ? null : roundUsd(feesCents / 100);
    const refundsUsd = roundUsd(refundsCents / 100);
    const netUsd = feeMissing ? null : roundUsd((grossCents - feesCents - refundsCents) / 100);
    const excludedOwnerAndTestUsd = roundUsd(Math.max(0, excludedCents) / 100);

    return { grossUsd, feesUsd, refundsUsd, netUsd, excludedOwnerAndTestUsd, gaps };
  } catch (error) {
    reportCloudFailure("cloud.owner_day_stripe_read_failed", {
      message: error instanceof Error ? error.message : "unknown",
    });
    return {
      grossUsd: null,
      feesUsd: null,
      refundsUsd: null,
      netUsd: null,
      excludedOwnerAndTestUsd: null,
      gaps: ["stripe_api_unreadable"],
    };
  }
}

export type PartnerBalancesSnapshot = {
  agent37Usd: number | null;
  nomacUsd: number | null;
  openrouterUsd: number | null;
  revylCreditsUsd: number | null;
  gaps: string[];
};

async function readOpenRouterBalanceUsd(env: Pick<CloudEnv, never> & { OPENROUTER_MANAGEMENT_KEY?: string }): Promise<{ usd: number | null; gap: string | null }> {
  const mgmtKey = env.OPENROUTER_MANAGEMENT_KEY?.trim();
  if (!mgmtKey) return { usd: null, gap: "balance_openrouter_key_unset" };
  try {
    const response = await fetch("https://openrouter.ai/api/v1/credits", {
      headers: { authorization: `Bearer ${mgmtKey}`, accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return { usd: null, gap: "balance_openrouter_unreadable" };
    const body = await response.json() as { data?: { total_credits?: unknown; total_usage?: unknown } } | null;
    const rawTotal = body?.data?.total_credits;
    const rawUsed = body?.data?.total_usage;
    const total = typeof rawTotal === "number"
      ? rawTotal
      : typeof rawTotal === "string" && rawTotal.trim() !== ""
        ? Number(rawTotal)
        : Number.NaN;
    const used = typeof rawUsed === "number"
      ? rawUsed
      : typeof rawUsed === "string" && rawUsed.trim() !== ""
        ? Number(rawUsed)
        : Number.NaN;
    if (!Number.isFinite(total) || !Number.isFinite(used)) return { usd: null, gap: "balance_openrouter_unreadable" };
    return { usd: roundUsd(total - used), gap: null };
  } catch (error) {
    reportCloudFailure("cloud.owner_day_openrouter_balance_failed", {
      message: error instanceof Error ? error.message : "unknown",
    });
    return { usd: null, gap: "balance_openrouter_unreadable" };
  }
}

/**
 * Reads point-in-time partner credit balances at the nightly run.
 * These are balance snapshots, never daily flows — dashboards must never sum them across days.
 */
export async function readPartnerBalances(
  env: CloudEnv,
  provider?: CloudProvider,
): Promise<PartnerBalancesSnapshot> {
  const gaps: string[] = [];

  let agent37Usd: number | null = null;
  const resolvedProvider = provider ?? (env.AGENT37_API_KEY?.trim() ? createCloudProvider(env.AGENT37_API_KEY.trim()) : null);
  if (resolvedProvider) {
    try {
      const billing = await resolvedProvider.billing();
      if (billing.balanceUsd != null && Number.isFinite(billing.balanceUsd)) {
        agent37Usd = roundUsd(billing.balanceUsd);
      } else {
        gaps.push("balance_agent37_unreadable");
      }
    } catch (error) {
      reportCloudFailure("cloud.owner_day_agent37_balance_failed", {
        message: error instanceof Error ? error.message : "unknown",
      });
      gaps.push("balance_agent37_unreadable");
    }
  } else {
    gaps.push("balance_agent37_key_unset");
  }

  const openrouter = await readOpenRouterBalanceUsd(env);
  if (openrouter.gap) gaps.push(openrouter.gap);

  // NoMac and Revyl do not expose account wallet balance endpoints to the Worker.
  gaps.push("balance_nomac_unavailable", "balance_revyl_unavailable");

  return {
    agent37Usd,
    nomacUsd: null,
    openrouterUsd: openrouter.usd,
    revylCreditsUsd: null,
    gaps,
  };
}

export type ProviderDaySpendParts = {
  agent37ComputeMicros: number | null;
  nomacMacComputeMicros: number | null;
  nomacMacUpkeepAndSaveMicros: number | null;
  nomacPhoneMicros: number | null;
  revylPhoneMicros: number | null;
  revylBuildMicros: number | null;
  diskEstimateMicros: number | null;
  composioMicros: number | null;
  voiceMicros: number | null;
  gaps: string[];
};

/**
 * Reads provider-split daily spend from D1 so each vendor is counted once with
 * zero double counting between Agent37 (Linux compute + disk + snapshots),
 * NoMac (Mac compute + Mac drive saves/upkeep + NoMac iPhones), Revyl
 * (Revyl iPhones + Revyl builds), Composio, Voice, and peak-GB disk estimates.
 *
 * Every query is isolated with its own fallback so a transient D1 failure never
 * aborts the nightly owner email or PostHog rollup; unreadable parts return
 * `null` with an explicit entry in `gaps`.
 */
export async function readProviderDaySpendParts(
  env: CloudEnv,
  day: string,
  dayStart: number,
  dayEnd: number,
): Promise<ProviderDaySpendParts> {
  const gaps: string[] = [];
  const [computeSplit, macUpkeep, phoneSplit, revylBuilds, diskPeak, composio, voice] = await Promise.all([
    env.DB.prepare(`
      select
        coalesce(sum(case when coalesce(c.provider, '') = 'nomac' or c.type = 'mac' then d.cost_micros else 0 end), 0) as nomac_compute,
        coalesce(sum(case when coalesce(c.provider, '') <> 'nomac' and coalesce(c.type, '') <> 'mac' then d.cost_micros else 0 end), 0) as agent37_compute
      from cloud_computer_days d
      left join cloud_computers c on c.instance_id = d.instance_id
      where d.day = ?
    `).bind(day).first<{ nomac_compute: number; agent37_compute: number }>().catch((error: unknown) => {
      reportCloudFailure("cloud.owner_day_compute_split_failed", { message: error instanceof Error ? error.message : "unknown" });
      gaps.push("provider_compute_split_unreadable");
      return null;
    }),
    env.DB.prepare(`
      select coalesce(sum(cost_micros), 0) as cost
      from cloud_mac_sessions
      where created_at >= ? and created_at < ? and upkeep = 1
    `).bind(dayStart, dayEnd).first<{ cost: number }>().catch((error: unknown) => {
      reportCloudFailure("cloud.owner_day_mac_upkeep_failed", { message: error instanceof Error ? error.message : "unknown" });
      gaps.push("mac_upkeep_unreadable");
      return null;
    }),
    env.DB.prepare(`
      select
        coalesce(sum(case when coalesce(provider, 'nomac') = 'nomac' then cost_micros else 0 end), 0) as nomac_phone,
        coalesce(sum(case when provider = 'revyl' then cost_micros else 0 end), 0) as revyl_phone
      from cloud_phones
      where created_at >= ? and created_at < ?
    `).bind(dayStart, dayEnd).first<{ nomac_phone: number; revyl_phone: number }>().catch((error: unknown) => {
      reportCloudFailure("cloud.owner_day_phone_split_failed", { message: error instanceof Error ? error.message : "unknown" });
      gaps.push("phone_split_unreadable");
      return null;
    }),
    env.DB.prepare("select coalesce(sum(cost_micros), 0) as cost from cloud_revyl_days where day = ?")
      .bind(day).first<{ cost: number }>().catch((error: unknown) => {
        reportCloudFailure("cloud.owner_day_revyl_builds_failed", { message: error instanceof Error ? error.message : "unknown" });
        gaps.push("revyl_builds_unreadable");
        return null;
      }),
    env.DB.prepare("select coalesce(sum(peak_gb), 0) as peak_gb from cloud_disk_days where day = ?")
      .bind(day).first<{ peak_gb: number }>().catch((error: unknown) => {
        reportCloudFailure("cloud.owner_day_disk_peak_failed", { message: error instanceof Error ? error.message : "unknown" });
        gaps.push("disk_peak_unreadable");
        return null;
      }),
    env.DB.prepare("select coalesce(sum(cost_micros), 0) as cost from composio_usage_days where day = ?")
      .bind(day).first<{ cost: number }>().catch((error: unknown) => {
        reportCloudFailure("cloud.owner_day_composio_spend_failed", {
          message: error instanceof Error ? error.message : "unknown",
        });
        gaps.push("composio_spend_unreadable");
        return null;
      }),
    env.DB.prepare("select coalesce(sum(estimated_cost_micros), 0) as cost from voice_usage_days where user_id = ? and day = ?")
      .bind(VOICE_FLEET_ROW, day).first<{ cost: number }>().catch((error: unknown) => {
        reportCloudFailure("cloud.owner_day_voice_spend_failed", {
          message: error instanceof Error ? error.message : "unknown",
        });
        gaps.push("voice_spend_unreadable");
        return null;
      }),
  ]);

  const composioMicros = composio ? Number(composio.cost ?? 0) || 0 : null;
  const voiceMicros = voice ? Number(voice.cost ?? 0) || 0 : null;
  if (composioMicros != null && composioMicros > 0) gaps.push("composio_spend_tier_estimated");
  if (voiceMicros != null && voiceMicros > 0) gaps.push("voice_spend_estimated");

  return {
    agent37ComputeMicros: computeSplit ? Number(computeSplit.agent37_compute ?? 0) || 0 : null,
    nomacMacComputeMicros: computeSplit ? Number(computeSplit.nomac_compute ?? 0) || 0 : null,
    nomacMacUpkeepAndSaveMicros: macUpkeep ? Number(macUpkeep.cost ?? 0) || 0 : null,
    nomacPhoneMicros: phoneSplit ? Number(phoneSplit.nomac_phone ?? 0) || 0 : null,
    revylPhoneMicros: phoneSplit ? Number(phoneSplit.revyl_phone ?? 0) || 0 : null,
    revylBuildMicros: revylBuilds ? Number(revylBuilds.cost ?? 0) || 0 : null,
    diskEstimateMicros: diskPeak ? (Number(diskPeak.peak_gb ?? 0) || 0) * DISK_COST_MICROS_PER_GB_DAY : null,
    composioMicros,
    voiceMicros,
    gaps,
  };
}

export type OwnerDayBuildInput = {
  day: string;
  monthDays: number;
  now: number;
  /** Usage-part totals across all accounts on `day` (micros). */
  usagePartsMicros: {
    computeMicros: number;
    diskMicros: number;
    snapshotMicros: number;
    phoneMicros: number;
    modelMicros: number;
  };
  /** Whether any computer on `day` lacked billed Agent37 disk and fell back to peak-GB estimate. */
  anyUnbilledDisk: boolean;
  /** Mutually exclusive per-account-type cost totals for `day` (micros). */
  accountTypeMicros: Record<OwnerAccountCategory, number>;
  providerParts: ProviderDaySpendParts | null;
  /** Latest Cloudflare monthly invoice USD, or null when unreadable/unset. */
  cloudflareInvoiceUsd: number | null;
  cloudflareGap: string | null;
  /** Fixed monthly costs from `owner_fixed_costs_usd` (excluding Cloudflare), or null when unset/unreadable. */
  fixedCostsMonthUsd: number | null;
  fixedCostsGap: string | null;
  stripe: StripeDayIncome;
  sponsored: SponsoredDayMetrics | null;
  balances: PartnerBalancesSnapshot;
  idleReport: IdleCleanupDayReport | null;
  /** Additional gaps from account classification or historical ledger reconstruction. */
  extraGaps?: readonly string[];
};

/**
 * Assembles the exact non-overlapping `OwnerDaySummary` for `ade_owner_day`.
 *
 * Non-overlapping `spend_total_usd` definition:
 *   spend_agent37_usd       (Agent37 Linux compute + Agent37 disk + Agent37 repo snapshots)
 * + spend_nomac_usd         (NoMac Mac compute + Mac drive saves/upkeep + NoMac iPhones)
 * + spend_revyl_usd         (Revyl iPhones + Revyl builds/other meters)
 * + spend_openrouter_usd    (DAEX Free Models own-key fallback)
 * + coalesce(spend_cloudflare_usd, 0)
 * + coalesce(spend_composio_usd, 0)
 * + coalesce(spend_voice_usd, 0)
 * + coalesce(spend_typesafe_usd, 0)
 * + coalesce(fixed_costs_day_usd, 0)
 * + coalesce(gravity_advertise_spend_usd, 0)
 *
 * Excluded from `spend_total_usd` to prevent double counting:
 * - `spend_compute_usd`, `spend_disk_usd`, `spend_snapshots_usd`, `spend_phone_usd`, `spend_free_models_usd`
 *   (usage-type breakdown overlapping Agent37 + NoMac + Revyl + OpenRouter)
 * - `spend_disk_estimate_usd` (peak-GB estimate overlapping `spend_disk_usd`)
 */
export function buildOwnerDaySummary(input: OwnerDayBuildInput): OwnerDaySummary {
  const gaps: string[] = [
    ...(input.providerParts?.gaps ?? ["provider_spend_breakdown_unreadable"]),
    ...input.stripe.gaps,
    ...(input.sponsored?.gaps ?? ["sponsored_report_unreadable"]),
    ...input.balances.gaps,
    ...(input.extraGaps ?? []),
    // TypeSafe Jev bonus (`jev_bonus_days`) tracks call/token counts only; no unit cost or billing API exists in the Worker.
    "typesafe_spend_unpriced",
    // Gravity Advertise spend has no server-side read API in the Worker today.
    "gravity_advertise_spend_unavailable",
  ];

  if (input.cloudflareGap) gaps.push(input.cloudflareGap);
  else if (input.cloudflareInvoiceUsd != null) gaps.push("cloudflare_spend_prorated_invoice");

  if (input.fixedCostsGap) gaps.push(input.fixedCostsGap);
  if (input.anyUnbilledDisk) gaps.push("agent37_disk_partial_estimate");
  if (!input.idleReport) gaps.push("idle_cleanup_backlog_unreadable");

  const dayOfMonth = Math.max(1, Number(input.day.slice(8, 10)) || 1);
  const spendCloudflareUsd = input.cloudflareInvoiceUsd != null
    ? roundUsd(input.cloudflareInvoiceUsd / input.monthDays)
    : null;
  const fixedCostsMonthUsd = input.fixedCostsMonthUsd != null ? roundUsd(input.fixedCostsMonthUsd) : null;
  const fixedCostsDayUsd = fixedCostsMonthUsd != null ? roundUsd(fixedCostsMonthUsd / input.monthDays) : null;
  const fixedCostsToDateUsd = fixedCostsMonthUsd != null
    ? roundUsd((fixedCostsMonthUsd * dayOfMonth) / input.monthDays)
    : null;

  const pp = input.providerParts;
  const spendAgent37Usd = pp?.agent37ComputeMicros != null
    ? roundUsd(
      microsToUsd(
        pp.agent37ComputeMicros
        + input.usagePartsMicros.diskMicros
        + input.usagePartsMicros.snapshotMicros,
      ),
    )
    : null;
  const spendNomacUsd = pp?.nomacMacComputeMicros != null && pp.nomacMacUpkeepAndSaveMicros != null && pp.nomacPhoneMicros != null
    ? roundUsd(
      microsToUsd(
        pp.nomacMacComputeMicros
        + pp.nomacMacUpkeepAndSaveMicros
        + pp.nomacPhoneMicros,
      ),
    )
    : null;
  const spendRevylUsd = pp?.revylPhoneMicros != null && pp.revylBuildMicros != null
    ? roundUsd(microsToUsd(pp.revylPhoneMicros + pp.revylBuildMicros))
    : null;
  const spendOpenrouterUsd = roundUsd(microsToUsd(input.usagePartsMicros.modelMicros));
  const spendTypesafeUsd: number | null = null;
  const spendComposioUsd = pp?.composioMicros != null
    ? roundUsd(microsToUsd(pp.composioMicros))
    : null;
  const spendVoiceUsd = pp?.voiceMicros != null
    ? roundUsd(microsToUsd(pp.voiceMicros))
    : null;
  const spendDiskEstimateUsd = pp?.diskEstimateMicros != null
    ? roundUsd(microsToUsd(pp.diskEstimateMicros))
    : null;
  const gravityAdvertiseSpendUsd: number | null = null;

  // When every provider breakdown read succeeded, sum the non-overlapping provider totals directly.
  // If a breakdown query failed, fall back to the authoritative `cloud_account_days` usage sum + Mac upkeep if readable, and mark `spend_total_partial`.
  const providerSplitComplete = spendAgent37Usd != null && spendNomacUsd != null && spendRevylUsd != null;
  const supplementarySpendMissing = gaps.includes("composio_spend_unreadable")
    || gaps.includes("voice_spend_unreadable")
    || gaps.includes("cloudflare_invoice_unreadable")
    || gaps.includes("fixed_costs_unreadable");
  if (!providerSplitComplete || supplementarySpendMissing) gaps.push("spend_total_partial");
  const coreCloudSpendUsd = providerSplitComplete
    ? spendAgent37Usd + spendNomacUsd + spendRevylUsd + spendOpenrouterUsd
    : roundUsd(
      microsToUsd(
        input.usagePartsMicros.computeMicros
        + input.usagePartsMicros.diskMicros
        + input.usagePartsMicros.snapshotMicros
        + input.usagePartsMicros.phoneMicros
        + input.usagePartsMicros.modelMicros
        + (pp?.nomacMacUpkeepAndSaveMicros ?? 0),
      ),
    );

  const spendTotalUsd = roundUsd(
    coreCloudSpendUsd
    + (spendCloudflareUsd ?? 0)
    + (spendComposioUsd ?? 0)
    + (spendVoiceUsd ?? 0)
    + (spendTypesafeUsd ?? 0)
    + (fixedCostsDayUsd ?? 0)
    + (gravityAdvertiseSpendUsd ?? 0),
  );

  const gravityAdsUsd = input.sponsored?.gravityAdsUsd ?? null;
  const gravityIndexUsd = input.sponsored?.gravityIndexUsd ?? null;
  const incomeParts = [input.stripe.netUsd, gravityAdsUsd, gravityIndexUsd].filter((v): v is number => v != null);
  const incomeTotalUsd = incomeParts.length > 0 ? roundUsd(incomeParts.reduce((sum, v) => sum + v, 0)) : null;
  if (incomeParts.length > 0 && incomeParts.length < 3) gaps.push("income_total_partial");
  const netUsd = incomeTotalUsd != null ? roundUsd(incomeTotalUsd - spendTotalUsd) : null;

  const idleFailedSaveBacklog = input.idleReport ? input.idleReport.heldBacklog : null;
  const idleFailedSaveDiskUsd = input.idleReport
    ? roundUsd(microsToUsd(input.idleReport.heldDiskGb * DISK_COST_MICROS_PER_GB_DAY))
    : null;

  return {
    computedAtMs: input.now,
    spendCloudflareUsd,
    spendAgent37Usd,
    spendNomacUsd,
    spendRevylUsd,
    spendOpenrouterUsd,
    spendTypesafeUsd,
    spendComposioUsd,
    spendVoiceUsd,
    spendDiskEstimateUsd,
    spendComputeUsd: roundUsd(microsToUsd(input.usagePartsMicros.computeMicros)),
    spendDiskUsd: roundUsd(microsToUsd(input.usagePartsMicros.diskMicros)),
    spendSnapshotsUsd: roundUsd(microsToUsd(input.usagePartsMicros.snapshotMicros)),
    spendPhoneUsd: roundUsd(microsToUsd(input.usagePartsMicros.phoneMicros)),
    spendFreeModelsUsd: roundUsd(microsToUsd(input.usagePartsMicros.modelMicros)),
    spendTotalUsd,
    fixedCostsMonthUsd,
    fixedCostsDayUsd,
    fixedCostsToDateUsd,
    stripeGrossUsd: input.stripe.grossUsd,
    stripeFeesUsd: input.stripe.feesUsd,
    stripeRefundsUsd: input.stripe.refundsUsd,
    stripeNetUsd: input.stripe.netUsd,
    stripeExcludedOwnerAndTestUsd: input.stripe.excludedOwnerAndTestUsd,
    gravityPublisherAdsUsd: gravityAdsUsd,
    gravityPublisherIndexUsd: gravityIndexUsd,
    gravityAdvertiseSpendUsd,
    incomeTotalUsd,
    netUsd,
    adImpressions: input.sponsored?.adImpressions ?? null,
    adClicks: input.sponsored?.adClicks ?? null,
    adHides: input.sponsored?.adHides ?? 0,
    adRequestsTotal: input.sponsored?.adRequestsTotal ?? 0,
    adFilledTotal: input.sponsored?.adFilledTotal ?? 0,
    cloudPhoneAdRequests: input.sponsored?.cloudPhoneAdRequests ?? 0,
    cloudPhoneAdFilled: input.sponsored?.cloudPhoneAdFilled ?? 0,
    freeModelsAdRevenueUsd: input.sponsored?.freeModelsAdRevenueUsd ?? null,
    freeModelsAdImpressions: input.sponsored?.freeModelsAdImpressions ?? null,
    freeModelsAdClicks: input.sponsored?.freeModelsAdClicks ?? null,
    cloudPhoneAdRevenueUsd: input.sponsored?.cloudPhoneAdRevenueUsd ?? null,
    cloudPhoneAdImpressions: input.sponsored?.cloudPhoneAdImpressions ?? null,
    cloudPhoneAdClicks: input.sponsored?.cloudPhoneAdClicks ?? null,
    balanceAgent37Usd: input.balances.agent37Usd,
    balanceNomacUsd: input.balances.nomacUsd,
    balanceOpenrouterUsd: input.balances.openrouterUsd,
    balanceRevylCreditsUsd: input.balances.revylCreditsUsd,
    idleFailedSaveBacklog,
    idleFailedSaveDiskUsd,
    ownerCostUsd: roundUsd(microsToUsd(input.accountTypeMicros.owner)),
    giftedCostUsd: roundUsd(microsToUsd(input.accountTypeMicros.gifted)),
    testCostUsd: roundUsd(microsToUsd(input.accountTypeMicros.test)),
    freeCostUsd: roundUsd(microsToUsd(input.accountTypeMicros.free)),
    paidStripeCostUsd: roundUsd(microsToUsd(input.accountTypeMicros.paid)),
    sourceGaps: [...new Set(gaps)].sort(),
  };
}
