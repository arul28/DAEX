/**
 * Resend quota tracking and priority protection, shared by every sender.
 *
 * - On Resend's Free plan (`x-resend-daily-quota` present): tracks the UTC day
 *   in `cloud_settings` (`resend_day`: `{ day, used, spent, refusals }`). Low-
 *   priority emails (`welcome`, `lifecycle`) wait once the day hits
 *   `resend_daily_soft_cap` (default 50) or `spent = 1`. Idle-cleanup retries
 *   also pause when `spent = 1` so they never hammer Resend with 429s.
 * - On Resend's Pro/paid plans (no `x-resend-daily-quota`, `x-resend-monthly-quota`
 *   present): drops `resend_day` (lifting the daily soft cap immediately) and
 *   tracks the UTC month in `cloud_settings` (`resend_month`:
 *   `{ month, used, spent, refusals, alerted80, alerted95 }`).
 *     - Default monthly allowance is `50_000` (overridable via `RESEND_MONTHLY_QUOTA`,
 *       or `"off"` to disable soft holds when overages/higher plans handle scale).
 *     - At 90% of monthly allowance (`45,000`), `welcome` and `lifecycle` wait
 *       until the next UTC month.
 *     - At 98% (`49,000`), non-critical user notices (`idle_*`, `invite`, etc.)
 *       hold so the final headroom (1,000 emails) stays exclusively reserved for
 *       `owner` alerts, `new_device` security notices, `billing`, and `credits_*`.
 *     - Crossing 80% and 95% fires a one-time Sentry warning (and caller may
 *       send a one-time owner alert email).
 */

import { utcDay } from "./plans";
import { CLOUD_SETTINGS, isCloudSettingValue } from "./settings";
import { logCloud, reportCloudFailure, sendCloudFailure } from "./store";

export type BudgetDb = {
  DB?: D1Database;
  /** Monthly transactional email allowance (default 50,000 on Resend Pro; `"off"` disables monthly soft holds). */
  RESEND_MONTHLY_QUOTA?: string;
};

const DAY_KEY = "resend_day";
const MONTH_KEY = "resend_month";
const CAP_KEY = "resend_daily_soft_cap";
const DEFAULT_MONTHLY_QUOTA = 50_000;

/** Resend's names for a used-up quota. */
const QUOTA_ERRORS: ReadonlySet<string> = new Set(["daily_quota_exceeded", "monthly_quota_exceeded"]);

export const isQuotaError = (resendError: string | null): boolean => resendError != null && QUOTA_ERRORS.has(resendError);

/** `YYYY-MM` in UTC. */
export const utcMonth = (ms: number): string => new Date(ms).toISOString().slice(0, 7);

/** Configured monthly allowance on a paid plan, or null when soft caps are explicitly turned off. */
export function monthlyQuotaCap(env: Pick<BudgetDb, "RESEND_MONTHLY_QUOTA">): number | null {
  const raw = env.RESEND_MONTHLY_QUOTA?.trim().toLowerCase();
  if (!raw) return DEFAULT_MONTHLY_QUOTA;
  if (raw === "off" || raw === "0") return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MONTHLY_QUOTA;
}

/**
 * Priority-0 senders that are NEVER held by DAEX soft caps or headroom
 * reservations (they always get the reserved headroom so owner alerts,
 * security notices, billing alerts, and credits warnings are never starved).
 */
const CRITICAL_SENDERS: ReadonlySet<string> = new Set([
  "owner",
  "new_device",
  "billing",
  "credits_warn80",
  "credits_warn95",
  "credits_zero",
  "delete_not_finished",
]);

const FREE_DAILY_QUOTA = 100;

export type MonthlyThresholdCrossed = {
  month: string;
  threshold: 80 | 95;
  used: number;
  cap: number;
};

type MonthRow = {
  month?: string;
  used?: number;
  spent?: number;
  refusals?: number;
  alerted80?: number;
  alerted95?: number;
  sentry80?: number;
  sentry95?: number;
};

function parseJson<T>(raw: string | undefined): T {
  if (!raw) return {} as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return {} as T;
  }
}

/**
 * Counts an email Resend accepted. `at`: when it was asked, so an answer from
 * just after midnight isn't the new day's. Returns any newly crossed monthly
 * usage threshold (80% or 95%) on a paid plan so the caller can alert the owner
 * once. Never throws: the email already went.
 */
export async function noteResendSent(
  env: BudgetDb,
  headers: Headers,
  at: number,
): Promise<MonthlyThresholdCrossed | null> {
  if (!env.DB) return null;
  const daily = headers.get("x-resend-daily-quota")?.trim();
  const monthly = headers.get("x-resend-monthly-quota")?.trim();
  const monthlyUsed = monthly && /^\d{1,12}$/.test(monthly) ? Number(monthly) : null;
  const isPaidPlan = !daily && headers.has("x-resend-monthly-quota");
  try {
    if (isPaidPlan) {
      await env.DB.prepare("delete from cloud_settings where key = ?").bind(DAY_KEY).run();
      if (monthlyUsed != null) return await recordMonthlyUsage(env, monthlyUsed, at);
      return null;
    }
    // Free plan (or response without monthly header): track the UTC day.
    // Never clear `spent` unless the day rolled over, Resend's count dropped
    // below stored `used`, or a boundary refusal recorded `used = 0` and a real
    // post-reset count (< 100) arrived (so post-200% HTTP-200 glitches cannot clear `spent`).
    const used = daily && /^\d{1,9}$/.test(daily) ? Number(daily) : null;
    await env.DB.prepare(`
      insert into cloud_settings (key, value, updated_at) values (?1, json_object('day', ?2, 'used', coalesce(?3, 1)), ?4)
      on conflict (key) do update set updated_at = max(cloud_settings.updated_at, excluded.updated_at), value = case
        when json_extract(cloud_settings.value, '$.day') < ?2 then excluded.value
        when ?4 > cloud_settings.updated_at then json_set(
          cloud_settings.value,
          '$.spent', case
            when ?3 is not null and (
              ?3 < coalesce(json_extract(cloud_settings.value, '$.used'), 0)
              or (coalesce(json_extract(cloud_settings.value, '$.used'), 0) = 0 and ?3 < ?5)
            ) then 0
            when coalesce(json_extract(cloud_settings.value, '$.spent'), 0) = 1 then 1
            else 0
          end,
          '$.used', coalesce(?3, coalesce(json_extract(cloud_settings.value, '$.used'), 0) + 1)
        )
        else json_set(
          cloud_settings.value,
          '$.used', max(coalesce(json_extract(cloud_settings.value, '$.used'), 0), coalesce(?3, coalesce(json_extract(cloud_settings.value, '$.used'), 0) + 1))
        ) end
      where json_extract(cloud_settings.value, '$.day') <= ?2
    `).bind(DAY_KEY, utcDay(at), used, at, FREE_DAILY_QUOTA).run();
    if (monthlyUsed != null) await recordMonthlyUsage(env, monthlyUsed, at, false);
    return null;
  } catch (error) {
    logCloud("cloud.email_count_failed", { message: error instanceof Error ? error.message : "unknown" });
    return null;
  }
}

async function recordMonthlyUsage(
  env: BudgetDb,
  used: number,
  at: number,
  checkAlerts = true,
): Promise<MonthlyThresholdCrossed | null> {
  if (!env.DB) return null;
  const month = utcMonth(at);
  const cap = monthlyQuotaCap(env);
  const row = await env.DB.prepare(`
    insert into cloud_settings (key, value, updated_at)
    values (?1, json_object('month', ?2, 'used', ?3, 'spent', 0, 'refusals', 0, 'alerted80', 0, 'alerted95', 0, 'sentry80', 0, 'sentry95', 0), ?4)
    on conflict (key) do update set
      updated_at = max(cloud_settings.updated_at, excluded.updated_at),
      value = case
        when json_extract(cloud_settings.value, '$.month') < ?2 then excluded.value
        when ?4 > cloud_settings.updated_at then json_set(
          cloud_settings.value,
          '$.spent', case
            when ?3 < coalesce(json_extract(cloud_settings.value, '$.used'), 0)
              or (coalesce(json_extract(cloud_settings.value, '$.used'), 0) = 0 and (?5 is null or ?3 < ?5))
            then 0
            when coalesce(json_extract(cloud_settings.value, '$.spent'), 0) = 1 then 1
            else 0
          end,
          '$.used', ?3
        )
        else json_set(cloud_settings.value, '$.used', max(coalesce(json_extract(cloud_settings.value, '$.used'), 0), ?3))
      end
    where json_extract(cloud_settings.value, '$.month') <= ?2
    returning value
  `).bind(MONTH_KEY, month, used, at, cap).first<{ value: string }>();

  if (!checkAlerts || !row || cap == null) return null;
  const state = parseJson<MonthRow>(row.value);
  if (state.month !== month) return null;

  const pct95 = Math.floor(cap * 0.95);
  const pct80 = Math.floor(cap * 0.80);
  if (used >= pct95 && !state.alerted95) {
    const claimed = await env.DB.prepare(`
      update cloud_settings
      set value = json_set(value, '$.alerted95', 1, '$.alerted80', 1, '$.sentry95', 1, '$.sentry80', 1), updated_at = ?
      where key = ? and json_extract(value, '$.month') = ? and coalesce(json_extract(value, '$.alerted95'), 0) = 0
    `).bind(at, MONTH_KEY, month).run();
    if ((claimed.meta?.changes ?? 0) === 1) {
      if (!state.sentry95) sendCloudFailure("cloud.email_monthly_quota_near", { threshold: "95" }, "cloud", { month, used, cap });
      return { month, threshold: 95, used, cap };
    }
  } else if (used >= pct80 && !state.alerted80) {
    const claimed = await env.DB.prepare(`
      update cloud_settings
      set value = json_set(value, '$.alerted80', 1, '$.sentry80', 1), updated_at = ?
      where key = ? and json_extract(value, '$.month') = ? and coalesce(json_extract(value, '$.alerted80'), 0) = 0
    `).bind(at, MONTH_KEY, month).run();
    if ((claimed.meta?.changes ?? 0) === 1) {
      if (!state.sentry80) sendCloudFailure("cloud.email_monthly_quota_near", { threshold: "80" }, "cloud", { month, used, cap });
      return { month, threshold: 80, used, cap };
    }
  }
  return null;
}

/** Releases a monthly owner-email alert claim if delivery failed so the next send can retry under the same idempotency key. */
export async function releaseMonthlyAlertClaim(
  env: BudgetDb,
  month: string,
  threshold: 80 | 95,
): Promise<void> {
  if (!env.DB) return;
  const field = threshold === 95 ? "$.alerted95" : "$.alerted80";
  try {
    await env.DB.prepare(`
      update cloud_settings
      set value = json_set(value, ?, 0)
      where key = ? and json_extract(value, '$.month') = ?
    `).bind(field, MONTH_KEY, month).run();
  } catch (error) {
    logCloud("cloud.email_count_failed", { message: error instanceof Error ? error.message : "unknown" });
  }
}

// Only a known sender may label a quota refusal. Never forward an arbitrary email kind or idempotency key.
const QUOTA_SENDERS = new Set([
  "idle_warning", "idle_follow_up", "idle_held", "idle_deleted", "credits_warn80", "credits_warn95", "credits_zero",
  "owner", "invite", "new_device", "welcome", "lifecycle", "billing", "plan_cleanup", "referral_reward",
  "comp_granted", "owner_bonus", "scout_texts_quiet", "scout_texts_last", "delete_not_finished",
]);

/**
 * Resend refused an email because the quota is used up: the emails that can
 * wait stop for the UTC day (or month), and Sentry hears of it once that day,
 * whoever was sending. Never throws.
 */
export async function noteQuotaSpent(env: BudgetDb, refusal: { resendError: string | null; resendMessage: string | null }, at: number, sender = "other"): Promise<void> {
  const event = "cloud.email_quota_spent";
  const meta = { code: refusal.resendError ?? undefined, emailKind: QUOTA_SENDERS.has(sender) ? sender : "other" };
  try {
    if (env.DB) {
      // Upsert `resend_month` on `monthly_quota_exceeded` so even a first monthly refusal
      // without a prior `resend_month` row persists across midnight UTC.
      if (refusal.resendError === "monthly_quota_exceeded") {
        await env.DB.prepare(`
          insert into cloud_settings (key, value, updated_at)
          values (?1, json_object('month', ?2, 'used', 0, 'spent', 1, 'refusals', 1, 'alerted80', 1, 'alerted95', 1, 'sentry80', 1, 'sentry95', 1), ?3)
          on conflict (key) do update set updated_at = max(cloud_settings.updated_at, excluded.updated_at), value = case
            when json_extract(cloud_settings.value, '$.month') < ?2 then excluded.value
            else json_set(cloud_settings.value, '$.spent', 1, '$.refusals', coalesce(json_extract(cloud_settings.value, '$.refusals'), 0) + 1) end
          where json_extract(cloud_settings.value, '$.month') <= ?2
        `).bind(MONTH_KEY, utcMonth(at), at).run();
      }
      const marked = await env.DB.prepare(`
        insert into cloud_settings (key, value, updated_at) values (?1, json_object('day', ?2, 'used', 0, 'spent', 1, 'refusals', 1), ?3)
        on conflict (key) do update set updated_at = max(cloud_settings.updated_at, excluded.updated_at), value = case
          when json_extract(cloud_settings.value, '$.day') < ?2 then excluded.value
          else json_set(cloud_settings.value, '$.spent', 1, '$.refusals', coalesce(json_extract(cloud_settings.value, '$.refusals'), 0) + 1) end
        where json_extract(cloud_settings.value, '$.day') <= ?2
        returning json_extract(value, '$.refusals') as refusals, json_extract(value, '$.used') as used
      `).bind(DAY_KEY, utcDay(at), at).first<{ refusals: number; used: unknown }>();
      logCloud(event, { ...meta, ...refusal });
      if (marked?.refusals === 1) {
        const trackedUsed = typeof marked.used === "number" && Number.isSafeInteger(marked.used) ? marked.used : undefined;
        sendCloudFailure(event, meta, "cloud", { ...refusal, trackedUsed });
      }
      return;
    }
  } catch (error) {
    logCloud("cloud.email_count_failed", { message: error instanceof Error ? error.message : "unknown" });
  }
  // A mark that can't be saved must not hide the refusal.
  reportCloudFailure(event, meta, "cloud", refusal);
}

export type LowPriorityHold =
  | { reason: "daily_quota_spent" }
  | { reason: "daily_soft_cap"; used: number; cap: number }
  | { reason: "monthly_quota_spent" }
  | { reason: "monthly_soft_cap"; used: number; cap: number };

/** Why an email that can wait (`welcome`, `lifecycle`) must wait, or null when it may go now. One read. */
export async function lowPriorityHold(
  db: D1Database,
  now: number,
  env: Pick<BudgetDb, "RESEND_MONTHLY_QUOTA"> = {},
): Promise<LowPriorityHold | null> {
  const { results } = await db.prepare("select key, value from cloud_settings where key in (?, ?, ?)").bind(DAY_KEY, MONTH_KEY, CAP_KEY).all<{ key: string; value: string }>();
  const stored = new Map((results ?? []).map((row) => [row.key, row.value]));

  // Check monthly quota (Pro/paid plan protection: pause low-priority at 90% so critical/owner alerts survive).
  const monthRow = parseJson<MonthRow>(stored.get(MONTH_KEY));
  if (monthRow.month === utcMonth(now)) {
    if (monthRow.spent) return { reason: "monthly_quota_spent" };
    const cap = monthlyQuotaCap(env);
    if (cap != null) {
      const softLimit = Math.floor(cap * 0.90);
      const used = monthRow.used ?? 0;
      if (used >= softLimit) return { reason: "monthly_soft_cap", used, cap: softLimit };
    }
  }

  // Check Free-plan daily quota.
  const today = parseJson<{ day?: string; used?: number; spent?: number }>(stored.get(DAY_KEY));
  if (today.day !== utcDay(now)) return null;
  if (today.spent) return { reason: "daily_quota_spent" };
  const setting = stored.get(CAP_KEY);
  const cap = isCloudSettingValue(CAP_KEY, setting) ? setting : CLOUD_SETTINGS[CAP_KEY][0];
  const used = today.used ?? 0;
  return cap !== "off" && used >= Number(cap) ? { reason: "daily_soft_cap", used, cap: Number(cap) } : null;
}

export type HeadroomHold =
  | { reason: "daily_quota_spent" }
  | { reason: "monthly_quota_spent" }
  | { reason: "owner_headroom_reserved"; used: number; cap: number };

/**
 * Checks whether a non-critical transactional email (such as idle-cleanup
 * retries or invites) should pause so it neither hammers a spent quota with
 * 429s nor consumes the final monthly headroom reserved for owner alerts,
 * security notices, billing, and credits emails.
 *
 * Priority-0 senders (`owner`, `new_device`, `billing`, `credits_*`) always
 * return null here.
 */
export async function nonCriticalEmailHold(
  env: BudgetDb,
  sender: string,
  now: number,
): Promise<HeadroomHold | null> {
  if (!env.DB || CRITICAL_SENDERS.has(sender)) return null;
  try {
    const { results } = await env.DB.prepare("select key, value from cloud_settings where key in (?, ?)")
      .bind(DAY_KEY, MONTH_KEY).all<{ key: string; value: string }>();
    const stored = new Map((results ?? []).map((row) => [row.key, row.value]));

    // Check monthly hold first so a spent monthly quota is never masked by `resend_day`.
    const monthRow = parseJson<MonthRow>(stored.get(MONTH_KEY));
    if (monthRow.month === utcMonth(now)) {
      if (monthRow.spent) return { reason: "monthly_quota_spent" };
      const cap = monthlyQuotaCap(env);
      if (cap != null) {
        // Reserve the final 2% (capped at 1,000 emails) exclusively for owner/security/billing/credits.
        const reserved = Math.min(1_000, Math.max(10, Math.floor(cap * 0.02)));
        const limit = cap - reserved;
        const used = monthRow.used ?? 0;
        if (used >= limit) return { reason: "owner_headroom_reserved", used, cap: limit };
      }
    }

    const today = parseJson<{ day?: string; spent?: number }>(stored.get(DAY_KEY));
    if (today.day === utcDay(now) && today.spent) return { reason: "daily_quota_spent" };
    return null;
  } catch (error) {
    logCloud("cloud.email_headroom_read_failed", { message: error instanceof Error ? error.message : "unknown" });
    return null;
  }
}
