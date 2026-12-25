/**
 * The day's Resend emails, shared by every sender. Resend's free plan sends
 * 100 emails a UTC day, for everything DAEX sends together, and refuses the
 * rest until midnight UTC. So the emails a person asked for or must have
 * (security, credits, billing, deletion warnings, invites, owner alerts) are
 * never held here, and the two that can wait (the welcome email and the
 * lifecycle campaigns) ask `lowPriorityHold` first. They wait for the next UTC
 * day once:
 *
 * - every email of the day together reached `resend_daily_soft_cap`
 *   (`settings.ts`), so the rest of the day's emails stay for the others, or
 * - Resend refused an email because the quota is used up.
 *
 * The day is one `cloud_settings` row, `resend_day`: `{ day, used, spent }`.
 * `used` is Resend's own count when it gives one (`x-resend-daily-quota`, on
 * the free plan only), so an email sent from anywhere else counts too, or
 * DAEX's. A paid plan has no daily quota: its first answer drops the row, and
 * the cap holds nothing.
 */

import { utcDay } from "./plans";
import { CLOUD_SETTINGS, isCloudSettingValue } from "./settings";
import { logCloud, reportCloudFailure } from "./store";

type BudgetDb = { DB?: D1Database };

const DAY_KEY = "resend_day";
const CAP_KEY = "resend_daily_soft_cap";
/** Resend's names for a used-up quota. Its free plan has a monthly one too; a day's wait suits both. */
const QUOTA_ERRORS: ReadonlySet<string> = new Set(["daily_quota_exceeded", "monthly_quota_exceeded"]);

export const isQuotaError = (resendError: string | null): boolean => resendError != null && QUOTA_ERRORS.has(resendError);

/** Counts an email Resend took. `at`: when it was asked, so an answer from just after midnight isn't the new day's. Never throws: the email went. */
export async function noteResendSent(env: BudgetDb, headers: Headers, at: number): Promise<void> {
  if (!env.DB) return;
  const daily = headers.get("x-resend-daily-quota")?.trim();
  try {
    if (!daily && headers.has("x-resend-monthly-quota")) {
      await env.DB.prepare("delete from cloud_settings where key = ?").bind(DAY_KEY).run();
      return;
    }
    // Resend's count, or null to add one to DAEX's. Two answers can land out of order: the higher one holds.
    const used = daily && /^\d{1,9}$/.test(daily) ? Number(daily) : null;
    await env.DB.prepare(`
      insert into cloud_settings (key, value, updated_at) values (?1, json_object('day', ?2, 'used', coalesce(?3, 1)), ?4)
      on conflict (key) do update set updated_at = excluded.updated_at, value = case
        when json_extract(cloud_settings.value, '$.day') = ?2
          then json_set(cloud_settings.value, '$.used', max(json_extract(cloud_settings.value, '$.used'), coalesce(?3, json_extract(cloud_settings.value, '$.used') + 1)))
        else excluded.value end
      where json_extract(cloud_settings.value, '$.day') <= ?2
    `).bind(DAY_KEY, utcDay(at), used, at).run();
  } catch (error) {
    logCloud("cloud.email_count_failed", { message: error instanceof Error ? error.message : "unknown" });
  }
}

/**
 * Resend refused an email because the quota is used up: the emails that can
 * wait stop for the UTC day, and Sentry hears of it once that day, whoever
 * was sending. The senders don't report it themselves. Never throws.
 */
export async function noteQuotaSpent(env: BudgetDb, refusal: { resendError: string | null; resendMessage: string | null }, at: number): Promise<void> {
  let first = true;
  try {
    if (env.DB) {
      const marked = await env.DB.prepare(`
        insert into cloud_settings (key, value, updated_at) values (?1, json_object('day', ?2, 'used', 0, 'spent', 1), ?3)
        on conflict (key) do update set updated_at = excluded.updated_at, value = case
          when json_extract(cloud_settings.value, '$.day') = ?2 then json_set(cloud_settings.value, '$.spent', 1)
          else excluded.value end
        where json_extract(cloud_settings.value, '$.day') < ?2
          or (json_extract(cloud_settings.value, '$.day') = ?2 and json_extract(cloud_settings.value, '$.spent') is null)
      `).bind(DAY_KEY, utcDay(at), at).run();
      first = (marked.meta?.changes ?? 0) === 1;
    }
  } catch (error) {
    // A mark that can't be saved must not hide the refusal.
    logCloud("cloud.email_count_failed", { message: error instanceof Error ? error.message : "unknown" });
  }
  if (first) reportCloudFailure("cloud.email_quota_spent", { code: refusal.resendError ?? undefined }, "cloud", refusal);
}

export type LowPriorityHold = { reason: "daily_quota_spent" } | { reason: "daily_soft_cap"; used: number; cap: number };

/** Why an email that can wait must wait for the next UTC day, or null when it may go now. One read. */
export async function lowPriorityHold(db: D1Database, now: number): Promise<LowPriorityHold | null> {
  const { results } = await db.prepare("select key, value from cloud_settings where key in (?, ?)").bind(DAY_KEY, CAP_KEY).all<{ key: string; value: string }>();
  const stored = new Map((results ?? []).map((row) => [row.key, row.value]));
  const today = JSON.parse(stored.get(DAY_KEY) ?? "{}") as { day?: string; used?: number; spent?: number };
  if (today.day !== utcDay(now)) return null;
  if (today.spent) return { reason: "daily_quota_spent" };
  const setting = stored.get(CAP_KEY);
  const cap = isCloudSettingValue(CAP_KEY, setting) ? setting : CLOUD_SETTINGS[CAP_KEY][0];
  const used = today.used ?? 0;
  return cap !== "off" && used >= Number(cap) ? { reason: "daily_soft_cap", used, cap: Number(cap) } : null;
}
