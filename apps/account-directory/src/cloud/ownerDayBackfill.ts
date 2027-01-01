/**
 * Optional backfill helper for completed UTC days (`ade_owner_day`).
 *
 * Reuses `runDailyCostReport(..., { dryRun: true })` so every metric uses the
 * exact same single-compute logic as the nightly cron without writing D1,
 * emailing the owner, or re-emitting `ade_free_models_day`.
 *
 * Never runs automatically against production: callers must pass `send: true`
 * explicitly (default is dry-run preview). Historical days older than
 * yesterday omit point-in-time snapshots (partner balances and live idle
 * backlog) and record `backfill_snapshots_omitted` in `source_gaps` so today's
 * balances are never stamped onto earlier dates.
 */

import { buildOwnerDayEventPayload, sendAnalyticsEvent, type OwnerDaySummary } from "./analytics";
import { runDailyCostReport } from "./costReport";
import { utcDay } from "./plans";
import type { CloudProvider } from "./provider";
import type { CloudEnv } from "./store";

const UTC_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export type OwnerDayBackfillOptions = {
  /** Default `false` (dry-run only). Must be explicitly `true` to send events to PostHog. */
  send?: boolean;
  /** Optional revision tag (e.g. `"backfill-r1"`) appended to the deterministic UUID seed so late corrections supersede earlier runs via `computed_at_ms`. */
  revision?: string;
  provider?: CloudProvider;
  now?: number;
};

export type OwnerDayBackfillEntry = {
  day: string;
  sent: boolean;
  uuid: string;
  summary: OwnerDaySummary;
};

/** Returns the `count` most recent completed UTC days before `now` (oldest first). */
export function recentCompletedUtcDays(count: number, now = Date.now()): string[] {
  const safeCount = Math.max(0, Math.min(90, Math.floor(count)));
  const todayStart = Date.parse(`${utcDay(now)}T00:00:00Z`);
  const days: string[] = [];
  for (let back = safeCount; back >= 1; back -= 1) {
    days.push(utcDay(todayStart - back * 86_400_000));
  }
  return days;
}

export async function backfillOwnerDays(
  env: CloudEnv,
  days: readonly string[],
  opts: OwnerDayBackfillOptions = {},
): Promise<OwnerDayBackfillEntry[]> {
  const now = opts.now ?? Date.now();
  const today = utcDay(now);
  const yesterday = utcDay(Date.parse(`${today}T00:00:00Z`) - 86_400_000);
  const shouldSend = opts.send === true;
  const results: OwnerDayBackfillEntry[] = [];

  for (const day of days) {
    const parsedMs = Date.parse(`${day}T00:00:00Z`);
    if (!UTC_DAY_RE.test(day) || !Number.isFinite(parsedMs) || utcDay(parsedMs) !== day) {
      throw new Error(`Invalid UTC day "${day}" (expected YYYY-MM-DD).`);
    }
    if (day >= today) {
      throw new Error(`Refusing to backfill incomplete or future UTC day "${day}" (today is ${today}).`);
    }
    const isHistorical = day < yesterday;
    const { ownerDay } = await runDailyCostReport(env, day, {
      dryRun: true,
      historical: isHistorical,
      now,
      provider: opts.provider,
    });
    const summary: OwnerDaySummary = isHistorical
      ? {
        ...ownerDay,
        balanceAgent37Usd: null,
        balanceNomacUsd: null,
        balanceOpenrouterUsd: null,
        balanceRevylCreditsUsd: null,
        idleFailedSaveBacklog: null,
        idleFailedSaveDiskUsd: null,
        sourceGaps: [...new Set([...ownerDay.sourceGaps, "backfill_snapshots_omitted"])].sort(),
      }
      : ownerDay;

    const payload = await buildOwnerDayEventPayload(day, summary, opts.revision);
    let sent = false;
    if (shouldSend && env.POSTHOG_PROJECT_TOKEN?.trim()) {
      sent = await sendAnalyticsEvent(env, payload);
    }
    results.push({ day, sent, uuid: payload.uuid, summary });
  }

  return results;
}
