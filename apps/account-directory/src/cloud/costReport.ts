import { signupBurstAlarms, sustainedCpuAlarms } from "./abuseSignals";
import { smallCloudLookAlarms } from "./sponsoredSmall";
import { captureCloudSafety, captureFreeModelsDay, captureOwnerDay, type CloudSafetyStep, type CloudWaitUntil, type OwnerDaySummary } from "./analytics";
import { blockCommand, sendOwnerAlert } from "./blocks";
import { deletedAccountKey } from "./deletedAccount";
import { CLOUD_DELETED_ACCOUNT_PREFIX, type CloudPlanId } from "./contract";
import { sendCloudEmail } from "./email";
import { ALL } from "./gravity";
import { readIdleCleanupDayReport, type IdleCleanupDayReport } from "./idleCleanup";
import { voiceReportLine } from "../daexVoice";
import {
  buildOwnerDaySummary,
  loadAccountClassification,
  readPartnerBalances,
  readProviderDaySpendParts,
  readStripeDayIncome,
  type OwnerAccountCategory,
} from "./ownerDayMetrics";
import { REVYL_COST_DAYS_BACK } from "./phoneRevyl";
import type { CloudProvider } from "./provider";
import { ACCOUNT_SNAPSHOTS_SQL } from "./snapshotStorage";
import { readSponsoredDayReport, type SponsoredDayReport } from "./sponsoredReport";
import {
  CLOUD_PLANS,
  DISK_COST_MICROS_PER_GB_DAY,
  DISK_COST_MICROS_PER_GB_MONTH,
  FREE_PLAN_DISK_GB,
  computeCostMicrosFor,
  extraHoursIncomeMicros,
  isPaidPlanId,
  utcDay,
  type CloudPaidPlanId,
} from "./plans";
import { unbilledBuildMicros } from "./phoneBuildMeter";
import {
  COMP_PLAN_SQL,
  PAID_RULES_SQL,
  accountDiskSql,
  accountRules,
  compPlanOf,
  isCompAccount,
  logCloud,
  paidPlanOf,
  planIdOf,
  readSetting,
  reportCloudFailure,
  stripeRules,
  writeSetting,
  type AccountRow,
  type CloudEnv,
  type ComputerRow,
} from "./store";

/**
 * What ADE Cloud costs the owner against what it brings in
 * (`apps/account-directory/README.md`, "The month's cost").
 *
 * Cost is the provider's public price for the awake time of each computer-day
 * (`cloud_computer_days.cost_micros`; its own bill once the reconcile read it)
 * plus each day's peak disk (`cloud_disk_days`), and what DAEX's own model key
 * spent on DAEX Free Models (`cloud_free_model_spend`, the fallback's bill).
 * The daily report takes the disk from the provider's bill too where it gave
 * one, adds what the account's per-repo snapshots cost to store
 * (`snapshotStorage.ts`), and splits every total into compute (a Mac's minutes
 * too), disk, snapshots, iPhone and models (`CostParts`); the month's running
 * estimate, which the owner's cap reads, leaves snapshots out. Income is the
 * plan's price spread over the month and the extra hours reported to Stripe (no
 * extra disk is sold since Pricing v2). Both are estimates: Stripe's fees and
 * taxes are not in them, and a day the provider's meter has not reported yet is
 * corrected by the reconcile a day or two later.
 *
 * The owner's cap (`cloud_settings.owner_cost_limit_usd`) limits free use
 * only: it is compared with this calendar month's estimated cost of accounts
 * on free-plan rules (each stretch is stamped with the plan it ran on,
 * `cloud_computer_days.free_cost_micros` and `cloud_disk_days.free`; model
 * spend is free use unless its account is on paid rules now). At it,
 * free accounts get no new computer and no disk growth; paid accounts are
 * never refused, and wakes of existing computers always work. The owner is
 * emailed at 50%, 80% and 100% of it, once each a month. Unset: nothing is
 * enforced.
 *
 * Separately, the owner gets one email each time the estimate of all use
 * passes another `OWNER_COST_STEP_USD` in the calendar month (`alertCostStep`).
 */

export const OWNER_LIMIT_KEY = "owner_cost_limit_usd";
const COST_MTD_KEY = "cost_mtd_micros";
/** This month's estimated cost of free use only: what the cap is compared with. */
const FREE_COST_MTD_KEY = "free_cost_mtd_micros";
/** Shares of the cap at which the owner is emailed, once each a month and cap, with each one's analytics step. */
const FREE_CAP_ALERT_STEPS = { 50: "free_cap_50", 80: "free_cap_80", 100: "free_cap_100" } as const satisfies Record<number, CloudSafetyStep>;
const FREE_CAP_ALERT_PERCENTS = [50, 80, 100] as const satisfies ReadonlyArray<keyof typeof FREE_CAP_ALERT_STEPS>;
const FREE_CAP_TOP_ACCOUNTS = 5;
/** An owner email each time this month's estimate passes another step of this many dollars. */
export const OWNER_COST_STEP_USD = 50;
/** The last step alerted, with its month: `2026-11:150`. */
const OWNER_COST_STEP_KEY = "owner_cost_step_alert";
const STEP_ALERT_TOP_ACCOUNTS = 3;
/** A free account costing more than this in a month is worth a look. */
const FREE_ACCOUNT_ALARM_MICROS = 3_000_000;
/** A day whose cost passes this many times the 7-day mean, and this floor, is a jump. */
const DAY_JUMP_FACTOR = 2;
const DAY_JUMP_FLOOR_MICROS = 5_000_000;
const WORST_ACCOUNTS = 10;
/**
 * The owner's fixed monthly costs outside ADE Cloud's use, in dollars by name
 * (`{"Clerk": 25, "Domains": 2}`), for the report's all-costs line. Set with
 * `update cloud_settings set value = '<json>' where key = 'owner_fixed_costs_usd'`
 * (insert the row first). Cloudflare's own invoice is read from its API instead.
 */
export const FIXED_COSTS_KEY = "owner_fixed_costs_usd";

const usd = (micros: number): string => `$${(micros / 1_000_000).toFixed(2)}`;

/** A cost by what it paid for; the five add up to the whole. */
type CostParts = { computeMicros: number; diskMicros: number; snapshotMicros: number; phoneMicros: number; modelMicros: number };
const COST_PARTS = ["computeMicros", "diskMicros", "snapshotMicros", "phoneMicros", "modelMicros"] as const satisfies ReadonlyArray<keyof CostParts>;
const costOf = (parts: CostParts): number => COST_PARTS.reduce((sum, key) => sum + parts[key], 0);
const addParts = (all: readonly CostParts[]): CostParts =>
  Object.fromEntries(COST_PARTS.map((key) => [key, all.reduce((sum, parts) => sum + parts[key], 0)])) as CostParts;
/** "compute $1.20, disk $0.40, snapshots $0.05", and the iPhone's and DAEX Free Models' when there is any. A Mac's minutes are compute. */
const costPartsWords = (parts: CostParts): string =>
  `compute ${usd(parts.computeMicros)}, disk ${usd(parts.diskMicros)}, snapshots ${usd(parts.snapshotMicros)}${parts.phoneMicros > 0 ? `, iPhone ${usd(parts.phoneMicros)}` : ""}${parts.modelMicros > 0 ? `, DAEX Free Models ${usd(parts.modelMicros)}` : ""}`;

/** What stored snapshot bytes cost at a price for each GB: the disk's, on what the disk held when each was taken. */
const snapshotCostMicros = (bytes: number, perGb: number): number => Math.round((bytes / 1024 ** 3) * perGb);

function monthStartDay(now: number): string {
  const date = new Date(now);
  return utcDay(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

function daysInMonthOf(day: string): number {
  const date = new Date(`${day}T00:00:00Z`);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
}

/**
 * The accounts that cost the most this month so far (awake time plus peak
 * disk): all accounts, or only use on free-plan rules. Best effort: a failed
 * read is reported and answers none, so the email it feeds still goes.
 */
async function topAccountsThisMonth(env: CloudEnv, monthStart: string, limit: number, use: "all" | "free"): Promise<Array<{ user_id: string; cost: number }>> {
  // The ADE Cloud iPhone's cost, Revyl's builds and DAEX's own model key count as in the month's estimate (`refreshCostEstimate`).
  const sql = use === "free"
    ? `select user_id, free_cost_micros as cost from cloud_computer_days where day >= ? and free_cost_micros > 0
      union all select user_id, peak_gb * ? as cost from cloud_disk_days where day >= ? and free = 1
      union all select user_id, cost_micros as cost from cloud_phones where created_at >= ? and free = 1
      union all select user_id, cost_micros as cost from cloud_revyl_days where day >= ? and free = 1
      union all select user_id, micros as cost from cloud_free_model_spend where day >= ? and user_id <> '${ALL}'
        and user_id not in (select user_id from cloud_accounts where ${PAID_RULES_SQL})`
    : `select user_id, cost_micros as cost from cloud_computer_days where day >= ?
      union all select user_id, peak_gb * ? as cost from cloud_disk_days where day >= ?
      union all select user_id, cost_micros as cost from cloud_phones where created_at >= ?
      union all select user_id, cost_micros as cost from cloud_revyl_days where day >= ?
      union all select user_id, micros as cost from cloud_free_model_spend where day >= ? and user_id <> '${ALL}'`;
  try {
    const rows = await env.DB.prepare(`select user_id, sum(cost) as cost from (${sql}) group by user_id order by cost desc limit ?`)
      .bind(monthStart, DISK_COST_MICROS_PER_GB_DAY, monthStart, Date.parse(`${monthStart}T00:00:00Z`), monthStart, monthStart, limit).all<{ user_id: string; cost: number }>();
    return rows.results ?? [];
  } catch (error) {
    reportCloudFailure(use === "free" ? "cloud.free_cap_top_accounts_failed" : "cloud.owner_cost_top_accounts_failed", { message: error instanceof Error ? error.name : "unknown" });
    return [];
  }
}

function readLimitUsd(value: string | null): number | null {
  if (value == null) return null;
  const limit = Number(value);
  return Number.isFinite(limit) && limit > 0 ? limit : null;
}

/** The owner's cap, this month's estimated cost (all, and free use only), and whether free use reached the cap; one read. */
export async function ownerLimitState(env: CloudEnv): Promise<{ limitUsd: number | null; costMtdMicros: number; freeCostMtdMicros: number; reached: boolean }> {
  const rows = await env.DB.prepare("select key, value from cloud_settings where key in (?, ?, ?)")
    .bind(OWNER_LIMIT_KEY, COST_MTD_KEY, FREE_COST_MTD_KEY).all<{ key: string; value: string }>();
  const values = new Map((rows.results ?? []).map((row) => [row.key, row.value]));
  const limitUsd = readLimitUsd(values.get(OWNER_LIMIT_KEY) ?? null);
  const costMtdMicros = Number(values.get(COST_MTD_KEY) ?? 0) || 0;
  const freeCostMtdMicros = Number(values.get(FREE_COST_MTD_KEY) ?? 0) || 0;
  return { limitUsd, costMtdMicros, freeCostMtdMicros, reached: limitUsd != null && freeCostMtdMicros >= limitUsd * 1_000_000 };
}

/**
 * Whether the cap refuses this account a new computer or a disk grow: only an
 * account on free-plan rules, only once this month's free use reached the cap.
 * A paid account is never refused (and costs no read).
 */
export async function freeCapRefuses(env: CloudEnv, account: Pick<AccountRow, "user_id" | "plan" | "stripe_status" | "comp_plan">, now: number, waitUntil?: CloudWaitUntil): Promise<boolean> {
  if (accountRules(account) !== "free") return false;
  const state = await ownerLimitState(env);
  if (!state.reached) return false;
  logCloud("cloud.free_cap_refused", { userId: account.user_id, limitUsd: state.limitUsd, freeCostMtdMicros: state.freeCostMtdMicros });
  captureCloudSafety(env, waitUntil, account.user_id, "free_cap_refused", "free_cap", now);
  return true;
}

/**
 * SQL: what DAEX's own model key spent on free use on `days`: every account's
 * total less the accounts on paid rules now, so a deleted account's stays free
 * use. Its two `?` are both the day.
 */
const freeModelSpendSql = (days: "day = ?" | "day >= ?"): string => `max(0, (select coalesce(sum(micros), 0) from cloud_free_model_spend where ${days} and user_id = '${ALL}')
  - (select coalesce(sum(s.micros), 0) from cloud_free_model_spend s join cloud_accounts on cloud_accounts.user_id = s.user_id where s.${days} and ${PAID_RULES_SQL}))`;

/**
 * This month's estimated cost so far, all and free use only, kept in
 * `cloud_settings` for the cap check: the settled computer-days, the
 * disk-days, and the stretches running now. D1 only, from the ten-minute
 * owner check. Emails the owner as free use passes 50%, 80% and 100% of the cap.
 */
export async function refreshCostEstimate(env: CloudEnv, awake: ComputerRow[], now: number): Promise<void> {
  const monthStart = monthStartDay(now);
  const monthStartMs = Date.parse(`${monthStart}T00:00:00Z`);
  const row = await env.DB.prepare(`
    select (select coalesce(sum(cost_micros), 0) from cloud_computer_days where day >= ?) as compute,
      (select coalesce(sum(free_cost_micros), 0) from cloud_computer_days where day >= ?) as free_compute,
      (select coalesce(sum(peak_gb), 0) from cloud_disk_days where day >= ?) as gb_days,
      (select coalesce(sum(peak_gb), 0) from cloud_disk_days where day >= ? and free = 1) as free_gb_days,
      (select coalesce(sum(cost_micros), 0) from cloud_phones where created_at >= ?) as phones,
      (select coalesce(sum(cost_micros), 0) from cloud_phones where created_at >= ? and free = 1) as free_phones,
      (select coalesce(sum(cost_micros), 0) from cloud_revyl_days where day >= ?) as revyl,
      (select coalesce(sum(cost_micros), 0) from cloud_revyl_days where day >= ? and free = 1) as free_revyl,
      (select coalesce(sum(cost_micros), 0) from cloud_mac_sessions where created_at >= ? and upkeep = 1) as mac_upkeep,
      (select coalesce(sum(micros), 0) from cloud_free_model_spend where day >= ? and user_id = '${ALL}') as models,
      ${freeModelSpendSql("day >= ?")} as free_models
  `).bind(monthStart, monthStart, monthStart, monthStart, monthStartMs, monthStartMs, monthStart, monthStart, monthStartMs, monthStart, monthStart, monthStart).first<{ compute: number; free_compute: number; gb_days: number; free_gb_days: number; phones: number; free_phones: number; revyl: number; free_revyl: number; mac_upkeep: number; models: number; free_models: number }>();
  // The ADE Cloud iPhone's cost counts too (Revyl's builds with it), and free-plan use toward the free-use cap.
  // A Mac's minutes are in the computer-days; its drive saves and upkeep sessions are DAEX's own cost, no account's use.
  // Builds Revyl's daily bill doesn't show yet count from their own rows, so a day of builds never hides from the cap.
  const unbilled = await unbilledBuildMicros(env, monthStartMs, now);
  let micros = unbilled.micros + (row?.compute ?? 0) + (row?.gb_days ?? 0) * DISK_COST_MICROS_PER_GB_DAY + (row?.phones ?? 0) + (row?.revyl ?? 0) + (row?.mac_upkeep ?? 0) + (row?.models ?? 0);
  let freeMicros = unbilled.freeMicros + (row?.free_compute ?? 0) + (row?.free_gb_days ?? 0) * DISK_COST_MICROS_PER_GB_DAY + (row?.free_phones ?? 0) + (row?.free_revyl ?? 0) + (row?.free_models ?? 0);
  // The stretches running now count as free unless their account is on paid rules now.
  const running = awake.filter((computer) => computer.awake_since != null && computer.awake_since <= now);
  const paid = running.length
    ? new Set(((await env.DB.prepare(`select user_id from cloud_accounts where user_id in (select value from json_each(?)) and ${PAID_RULES_SQL}`)
      .bind(JSON.stringify([...new Set(running.map((computer) => computer.user_id))])).all<{ user_id: string }>()).results ?? []).map((entry) => entry.user_id))
    : new Set<string>();
  for (const computer of running) {
    const cost = computeCostMicrosFor(now - Math.max(computer.awake_since!, monthStartMs), { type: computer.type, cpu: computer.cpu, memoryGb: computer.memory_gb });
    micros += cost;
    if (!paid.has(computer.user_id)) freeMicros += cost;
  }
  await writeSetting(env, COST_MTD_KEY, String(Math.round(micros)), now);
  await writeSetting(env, FREE_COST_MTD_KEY, String(Math.round(freeMicros)), now);

  const limitUsd = readLimitUsd(await readSetting(env, OWNER_LIMIT_KEY));
  await alertCostStep(env, micros, limitUsd, now);
  if (limitUsd == null) return;
  const percent = (freeMicros / (limitUsd * 1_000_000)) * 100;
  const reached = FREE_CAP_ALERT_PERCENTS.filter((step) => percent >= step);
  if (reached.length === 0) return;
  logCloud("cloud.free_cap_step", { limitUsd, freeCostMtdMicros: Math.round(freeMicros), percent: Math.round(percent) });
  const month = monthStart.slice(0, 7);
  // The free accounts that cost the most this month, each with its block command. Best effort.
  const top = await topAccountsThisMonth(env, monthStart, FREE_CAP_TOP_ACCOUNTS, "free");
  const topLines = top.flatMap((entry) => [`${entry.user_id}: ${usd(entry.cost)}`, `  Block it: ${blockCommand(env, entry.user_id, "free_cap")}`]);
  for (const step of reached) {
    await sendOwnerAlert(env, {
      // The cap is in the key: a raised cap alerts again at its own steps.
      key: `free_cap:${month}:${limitUsd}:${step}`,
      kind: "free_cap",
      userId: null,
      subject: step >= 100 ? `DAEX Cloud free use reached your $${limitUsd} cap` : `DAEX Cloud free use passed ${step}% of your cap`,
      reason: step >= 100
        ? `Free use this month is ${usd(freeMicros)}, at your cap of $${limitUsd}. Free accounts get no new computers or disk growth until next month or until you raise it. Paid accounts and wakes are not affected.`
        : `Free use this month is ${usd(freeMicros)}, ${Math.round(percent)}% of your $${limitUsd} cap. At the cap, free accounts get no new computers or disk growth; paid accounts never are refused.`,
      counts: { "Free use this month": usd(freeMicros), "All use this month": usd(micros), Cap: `$${limitUsd}`, "Raise it": `update cloud_settings set value = '<dollars>' where key = '${OWNER_LIMIT_KEY}'` },
      more: topLines.length ? ["Free accounts that cost the most this month:", ...topLines] : undefined,
      step: FREE_CAP_ALERT_STEPS[step],
    }, now);
  }
}

/**
 * One owner email when this month's estimate passes a step of
 * `OWNER_COST_STEP_USD` higher than the last one alerted this month (a jump
 * over several sends one, for the highest). It counts all use: the cap counts
 * free use only and has its own alerts, so passing the cap in all use stops
 * nothing here. The check that moves the stored step from what it read sends;
 * an overlapping check finds it moved and sends nothing. A send that fails
 * gives the step back, so the next check (ten minutes on) tries again.
 */
async function alertCostStep(env: CloudEnv, micros: number, limitUsd: number | null, now: number): Promise<void> {
  const step = Math.floor(micros / (OWNER_COST_STEP_USD * 1_000_000)) * OWNER_COST_STEP_USD;
  if (step < OWNER_COST_STEP_USD) return;
  const month = monthStartDay(now).slice(0, 7);
  const stored = await readSetting(env, OWNER_COST_STEP_KEY);
  const [storedMonth, storedStep] = stored?.split(":") ?? [];
  if (step <= (storedMonth === month ? Number(storedStep) || 0 : 0)) return;
  const claimed = `${month}:${step}`;
  const claim = stored == null
    ? await env.DB.prepare("insert into cloud_settings (key, value, updated_at) values (?, ?, ?) on conflict (key) do nothing").bind(OWNER_COST_STEP_KEY, claimed, now).run()
    : await env.DB.prepare("update cloud_settings set value = ?, updated_at = ? where key = ? and value = ?").bind(claimed, now, OWNER_COST_STEP_KEY, stored).run();
  if (claim.meta.changes !== 1) return;
  logCloud("cloud.owner_cost_step", { stepUsd: step, costMtdMicros: Math.round(micros), limitUsd });

  const monthStart = monthStartDay(now);
  // The daily report's cost per account (awake time plus peak disk), summed over the month so far.
  // Best effort: the step is claimed now, so a failed read must not stop its email.
  const top = await topAccountsThisMonth(env, monthStart, STEP_ALERT_TOP_ACCOUNTS, "all");
  const limitLine = limitUsd == null
    ? "No free-use cap is set."
    : `Your free-use cap is $${limitUsd}; it counts free use only and has its own alerts.`;
  const topLines = top.map((row) => `${row.user_id}: ${usd(row.cost)}`);
  const result = await sendCloudEmail(env, {
    owner: true, retryOnFailure: true,
    subject: `DAEX Cloud passed $${step} this month`,
    text: [
      `This month's estimated cost passed $${step}. It is ${usd(micros)} now.`,
      limitLine,
      ...(topLines.length ? ["The accounts that cost the most this month:", ...topLines] : []),
    ].join("\n"),
  });
  if (result !== "failed") return;
  // Given back only if no later check moved it on.
  const giveBack = stored == null
    ? env.DB.prepare("delete from cloud_settings where key = ? and value = ?").bind(OWNER_COST_STEP_KEY, claimed)
    : env.DB.prepare("update cloud_settings set value = ? where key = ? and value = ?").bind(stored, OWNER_COST_STEP_KEY, claimed);
  await giveBack.run();
}

/**
 * The daily report's safety lines for `day`: new sign-ups, cloud hours used,
 * blocks, abuse events and owner alerts sent. `active` when anything
 * happened, so a quiet day with sign-ups still sends the report.
 */
async function safetyReportLines(env: CloudEnv, day: string, dayStart: number): Promise<{ lines: string[]; active: boolean }> {
  const dayEnd = dayStart + 86_400_000;
  const row = await env.DB.prepare(`
    select
      (select count(*) from cloud_signup_ips where signed_up_at >= ? and signed_up_at < ?) as signups,
      (select coalesce(sum(metered_milli), 0) from cloud_computer_days where day = ?) as metered_milli,
      (select count(distinct user_id) from cloud_computer_days where day = ? and metered_milli > 0) as active_accounts,
      (select count(*) from cloud_blocks where created_at >= ? and created_at < ?) as blocks_today,
      (select count(distinct user_id) from cloud_blocks where user_id is not null) as blocked_accounts,
      (select count(*) from cloud_abuse_events where created_at >= ? and created_at < ?) as abuse_events,
      (select count(*) from cloud_owner_alerts where sent_at >= ? and sent_at < ?) as alerts_sent
  `).bind(dayStart, dayEnd, day, day, dayStart, dayEnd, dayStart, dayEnd, dayStart, dayEnd).first<{
    signups: number; metered_milli: number; active_accounts: number; blocks_today: number; blocked_accounts: number; abuse_events: number; alerts_sent: number;
  }>();
  if (!row) return { lines: [], active: false };
  const hours = Math.round(row.metered_milli / 100) / 10;
  return {
    lines: [
      `Sign-ups: ${row.signups} (counted from sign-ups with a recorded address).`,
      // Old units: a Pricing v3 app shows 10 credits for each.
      `Cloud computer use: ${hours} Medium-hours across ${row.active_accounts} account${row.active_accounts === 1 ? "" : "s"}.`,
      `Blocks: ${row.blocks_today} new, ${row.blocked_accounts} account${row.blocked_accounts === 1 ? "" : "s"} blocked in all. Abuse events: ${row.abuse_events}. Owner alerts sent: ${row.alerts_sent}.`,
    ],
    active: row.signups > 0 || row.blocks_today > 0 || row.abuse_events > 0 || row.alerts_sent > 0,
  };
}

type DayAccount = {
  userId: string;
  planId: CloudPlanId;
  comp: boolean;
  category: OwnerAccountCategory;
  costMicros: number;
  /** What `costMicros` paid for. */
  parts: CostParts;
  incomeMicros: number;
  extraReportedMilli: number;
  periodStart: number | null;
};

/**
 * The owner's daily report for `day` (a finished UTC day): one row per
 * account in `cloud_account_days`, then one email with the totals, the
 * margin, the worst accounts and the alarms. Runs after the reconcile, which
 * corrects that day.
 */
/**
 * Paid plans' ADE Cloud iPhone minutes this month, and Revyl's share of them
 * (the paid fallback that costs ADE 6¢ a minute against NoMac's 1¢). Null when
 * no paid phone ran this month.
 */
async function paidPhoneReportLine(env: CloudEnv, monthStartMs: number, dayEndMs: number): Promise<string | null> {
  const rows = await env.DB.prepare(`
    select provider, coalesce(sum((billed_seconds + 59) / 60), 0) as minutes, coalesce(sum(cost_micros), 0) as cost
    from cloud_phones where created_at >= ? and created_at < ? and free = 0 group by provider
  `).bind(monthStartMs, dayEndMs).all<{ provider: string | null; minutes: number; cost: number }>();
  const lastDay = new Date(dayEndMs - 1).toISOString().slice(0, 10);
  const builds = await env.DB.prepare("select coalesce(sum(cost_micros), 0) as cost from cloud_revyl_days where day >= ? and day <= ? and free = 0")
    .bind(new Date(monthStartMs).toISOString().slice(0, 10), lastDay).first<{ cost: number }>();
  const all = rows.results ?? [];
  const minutes = all.reduce((sum, row) => sum + row.minutes, 0);
  if (minutes === 0) return null;
  const revyl = all.find((row) => row.provider === "revyl") ?? { minutes: 0, cost: 0 };
  const cost = all.reduce((sum, row) => sum + row.cost, 0);
  const buildWords = builds?.cost ? `, plus ${usd(builds.cost)} of Revyl builds` : "";
  return `Paid iPhone this month through ${lastDay}: ${minutes} minutes, ${usd(cost)}; Revyl ${revyl.minutes} minutes (${Math.round((revyl.minutes / minutes) * 100)}%), ${usd(revyl.cost)}${buildWords}.`;
}

/**
 * The DAEX Cloud Mac this month (`macProvider.ts`): the minutes NoMac billed
 * and their cost (60¢ an hour), the drive saves NoMac charged (1¢ per GB
 * changed beyond its free saves), and the upkeep sessions that keep a kept
 * drive from NoMac's 30-day delete. Null when no Mac ran this month.
 */
async function macReportLine(env: CloudEnv, monthStartMs: number, dayEndMs: number): Promise<string | null> {
  const row = await env.DB.prepare(`
    select coalesce(sum(case when upkeep = 0 then (billed_seconds + 59) / 60 else 0 end), 0) as minutes,
      coalesce(sum(case when upkeep = 0 then cost_micros else 0 end), 0) as cost,
      coalesce(sum(case when upkeep = 1 and end_reason = 'drive_save' then cost_micros else 0 end), 0) as saves,
      coalesce(sum(case when upkeep = 1 and coalesce(end_reason, '') <> 'drive_save' and cost_micros > 0 then 1 else 0 end), 0) as upkeeps,
      coalesce(sum(case when upkeep = 1 and coalesce(end_reason, '') <> 'drive_save' then cost_micros else 0 end), 0) as upkeep_cost
    from cloud_mac_sessions where created_at >= ? and created_at < ?
  `).bind(monthStartMs, dayEndMs).first<{ minutes: number; cost: number; saves: number; upkeeps: number; upkeep_cost: number }>();
  if (!row || (row.minutes === 0 && row.saves === 0 && row.upkeeps === 0)) return null;
  const lastDay = new Date(dayEndMs - 1).toISOString().slice(0, 10);
  return `Mac this month through ${lastDay}: ${row.minutes} minutes, ${usd(row.cost)} (60¢ an hour); drive saves ${usd(row.saves)} (1¢ per GB changed beyond the free saves); ${row.upkeeps} drive upkeep sessions, ${usd(row.upkeep_cost)}.`;
}

/** Cloudflare's invoice for `day` (or newest invoice on live daily runs), or null with no token or no answer (reported). */
async function cloudflareLastInvoice(
  env: CloudEnv,
  opts: { day?: string; historical?: boolean } = {},
): Promise<{ usd: number; day: string } | null> {
  const token = env.CLOUDFLARE_BILLING_TOKEN?.trim();
  if (!token) return null;
  const perPage = opts.historical ? 24 : 6;
  const response = await fetch(`https://api.cloudflare.com/client/v4/user/billing/history?per_page=${perPage}`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    signal: AbortSignal.timeout(10_000),
  });
  const body = await response.json().catch(() => null) as { result?: Array<{ type?: unknown; amount?: unknown; occurred_at?: unknown }> } | null;
  if (!response.ok || !Array.isArray(body?.result)) {
    reportCloudFailure("cloud.cloudflare_invoice_read_failed", { status: response.status });
    return null;
  }
  const invoices = body.result
    .filter((entry) => entry.type === "invoice" && typeof entry.occurred_at === "string" && Number.isFinite(Number(entry.amount)))
    .sort((a, b) => String(b.occurred_at).localeCompare(String(a.occurred_at)));
  if (opts.historical && opts.day) {
    const targetMonth = opts.day.slice(0, 7);
    const matching = invoices.find((entry) => String(entry.occurred_at).slice(0, 7) === targetMonth);
    return matching ? { usd: Number(matching.amount), day: String(matching.occurred_at).slice(0, 10) } : null;
  }
  return invoices[0] ? { usd: Number(invoices[0].amount), day: String(invoices[0].occurred_at).slice(0, 10) } : null;
}

/** The owner's fixed monthly costs (`FIXED_COSTS_KEY`), dollars by name; distinguishes unset vs unreadable. */
async function readFixedCostsUsd(env: CloudEnv): Promise<{ status: "ok"; items: Array<{ name: string; usd: number }> } | { status: "unset" | "unreadable"; items: [] }> {
  const value = await readSetting(env, FIXED_COSTS_KEY);
  if (!value) return { status: "unset", items: [] };
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    const items = Object.entries(parsed as Record<string, unknown>)
      .filter(([, amount]) => Number.isFinite(Number(amount)) && Number(amount) >= 0)
      .map(([name, amount]) => ({ name, usd: Number(amount) }));
    return { status: "ok", items };
  } catch (error) {
    reportCloudFailure("cloud.fixed_costs_unreadable", { message: error instanceof Error ? error.message : "unknown" });
    return { status: "unreadable", items: [] };
  }
}

type AllCostsReport = {
  lines: string[];
  cloudflareInvoiceUsd: number | null;
  cloudflareGap: string | null;
  fixedCostsMonthUsd: number | null;
  fixedCostsGap: string | null;
};

/**
 * Every cost the owner has, against income: this month's ADE Cloud use (as
 * the report counts it) plus the fixed monthly costs (Cloudflare's newest
 * invoice and the owner's own list), those spread over the month to `day`.
 */
async function readAllCostsReport(
  env: CloudEnv,
  day: string,
  monthCostMicros: number,
  monthIncomeMicros: number,
  opts: { historical?: boolean } = {},
): Promise<AllCostsReport> {
  const [cloudflare, fixedRead] = await Promise.all([
    cloudflareLastInvoice(env, { day, historical: opts.historical }).catch((error: unknown) => {
      reportCloudFailure("cloud.cloudflare_invoice_read_failed", { message: error instanceof Error ? error.message : "unknown" });
      return null;
    }),
    readFixedCostsUsd(env),
  ]);
  const cloudflareGap = cloudflare
    ? null
    : !env.CLOUDFLARE_BILLING_TOKEN?.trim()
      ? "cloudflare_billing_token_unset"
      : opts.historical
        ? "backfill_cloudflare_invoice_unavailable"
        : "cloudflare_invoice_unreadable";
  const fixedCostsMonthUsd = fixedRead.status === "ok"
    ? fixedRead.items.reduce((sum, item) => sum + item.usd, 0)
    : null;
  const fixedCostsGap = fixedRead.status === "unset"
    ? "fixed_costs_unset"
    : fixedRead.status === "unreadable"
      ? "fixed_costs_unreadable"
      : null;

  const items = [...(cloudflare ? [{ name: `Cloudflare (invoice of ${cloudflare.day})`, usd: cloudflare.usd }] : []), ...fixedRead.items];
  const monthlyMicros = Math.round(items.reduce((sum, item) => sum + item.usd, 0) * 1_000_000);
  const toDateMicros = Math.round((monthlyMicros * Number(day.slice(8, 10))) / daysInMonthOf(day));
  const allMicros = monthCostMicros + toDateMicros;
  const gaps = [...(cloudflare ? [] : ["Cloudflare's invoice can't be read (CLOUDFLARE_BILLING_TOKEN)"]), ...(fixedRead.items.length ? [] : [`no fixed costs set (${FIXED_COSTS_KEY})`])];
  return {
    lines: [
      `Fixed costs a month: ${items.length ? `${items.map((item) => `${item.name} $${item.usd.toFixed(2)}`).join(", ")} = ${usd(monthlyMicros)}` : "none known"}${gaps.length ? `; ${gaps.join("; ")}` : ""}.`,
      `All costs this month so far: ${usd(allMicros)} (DAEX Cloud use ${usd(monthCostMicros)}, fixed costs to date ${usd(toDateMicros)}), prorated plan estimate ${usd(monthIncomeMicros)}, margin ${monthIncomeMicros > 0 ? `${Math.round(((monthIncomeMicros - allMicros) / monthIncomeMicros) * 100)}%` : "none"}.`,
    ],
    cloudflareInvoiceUsd: cloudflare ? cloudflare.usd : null,
    cloudflareGap,
    fixedCostsMonthUsd,
    fixedCostsGap,
  };
}

/**
 * One day's rows by account. A deleted account's go under its hash
 * (`deletedAccountKey`), as its other day rows do: a snapshot still being
 * deleted is kept under the account ID, which the report must not write again.
 */
async function byAccount<R extends { user_id: string }>(rows: R[] | undefined, live: ReadonlySet<string>): Promise<Map<string, R>> {
  const out = new Map<string, R>();
  for (const row of rows ?? []) {
    const key = live.has(row.user_id) || row.user_id.startsWith(CLOUD_DELETED_ACCOUNT_PREFIX) ? row.user_id : await deletedAccountKey(row.user_id);
    const before = out.get(key) as Record<string, unknown> | undefined;
    // Both keys in one day (a late tick's row): added up.
    out.set(key, before ? Object.fromEntries(Object.entries(row).map(([name, value]) =>
      [name, typeof value === "number" ? value + (Number(before[name]) || 0) : before[name] ?? value])) as R : row);
  }
  return out;
}

export type DailyCostReportOptions = {
  provider?: CloudProvider;
  waitUntil?: CloudWaitUntil;
  now?: number;
  /** Optional revision tag for late-reconciliation or backfill re-emits (`ade-owner-day-v1:<day>:<revision>`). */
  revision?: string;
  /** Dry-run mode for optional backfill/reconciliation inspection: computes `OwnerDaySummary` without writing D1, emailing, or emitting PostHog. */
  dryRun?: boolean;
  /** Historical backfill mode (`day < yesterday`): uses retained `cloud_account_days` ledger plan/snapshot/model figures and month-matched Cloudflare invoices instead of current live state. */
  historical?: boolean;
};

export type DailyCostReportResult = {
  ownerDay: OwnerDaySummary;
  emailText: string | null;
};

const fmtNullableUsd = (value: number | null): string => (value == null ? "unknown" : `$${value.toFixed(2)}`);
const fmtNullableSignedUsd = (value: number | null): string =>
  (value == null ? "unknown" : `${value < 0 ? "-" : "+"}$${Math.abs(value).toFixed(2)}`);

export async function runDailyCostReport(env: CloudEnv, day: string, opts: DailyCostReportOptions = {}): Promise<DailyCostReportResult> {
  const now = opts.now ?? Date.now();
  const dryRun = opts.dryRun === true;
  const historical = opts.historical === true;
  const previousDay = utcDay(Date.parse(`${day}T00:00:00Z`) - 86_400_000);
  const dayStart = Date.parse(`${day}T00:00:00Z`);
  const dayEnd = dayStart + 86_400_000;
  const monthStart = monthStartDay(dayStart);
  const monthStartMs = Date.parse(`${monthStart}T00:00:00Z`);
  const historicalGaps: string[] = [];
  const [computeRows, diskRows, accountRows, previousRows, phoneRows, snapshotRows, computerRows, modelRows, savedDayLedgerRows] = await Promise.all([
    // `disk`: what Agent37 billed for non-Mac computers' disks that day, null when none was billed.
    env.DB.prepare(`
      select d.user_id, coalesce(sum(d.cost_micros), 0) as cost,
        sum(case when coalesce(c.provider, '') <> 'nomac' and coalesce(c.type, '') <> 'mac' then d.disk_cost_micros else null end) as disk,
        sum(case when coalesce(c.provider, '') = 'nomac' or c.type = 'mac' then 1 else 0 end) as mac_rows
      from cloud_computer_days d
      left join cloud_computers c on c.instance_id = d.instance_id
      where d.day = ?
      group by d.user_id
    `).bind(day).all<{ user_id: string; cost: number; disk: number | null; mac_rows: number }>(),
    env.DB.prepare("select user_id, peak_gb from cloud_disk_days where day = ?")
      .bind(day).all<{ user_id: string; peak_gb: number }>(),
    env.DB.prepare(`
      select user_id, plan, paid_plan, stripe_status, stripe_customer_id, comp_plan, comp_note,
        test_plan, test_computers, test_hours_milli, test_note, period_start, extra_reported_milli
      from cloud_accounts where deleted_at is null and (plan = 'paid' or ${COMP_PLAN_SQL}
        or user_id in (select user_id from cloud_computer_days where day = ?)
        or user_id in (select user_id from cloud_disk_days where day = ?)
        or user_id in (select user_id from cloud_phones where created_at >= ? and created_at < ?)
        or user_id in (select user_id from cloud_revyl_days where day = ?)
        or user_id in (select user_id from (${ACCOUNT_SNAPSHOTS_SQL}))
        or user_id in (select user_id from cloud_free_model_spend where day = ?)
        or user_id in (select user_id from cloud_account_days where day >= ? and day <= ?))
    `).bind(day, day, dayStart, dayEnd, day, dayEnd, day, monthStart, day)
      .all<Pick<AccountRow, "user_id" | "plan" | "paid_plan" | "stripe_status" | "stripe_customer_id" | "comp_plan" | "comp_note" | "test_plan" | "test_computers" | "test_hours_milli" | "test_note" | "period_start" | "extra_reported_milli">>(),
    env.DB.prepare("select user_id, extra_reported_milli, period_start from cloud_account_days where day = ?")
      .bind(previousDay).all<{ user_id: string; extra_reported_milli: number; period_start: number | null }>(),
    // The iPhone: phones started that day (as the month's estimate counts them), and Revyl's builds.
    env.DB.prepare(`
      select user_id, sum(cost) as cost from (
        select user_id, cost_micros as cost from cloud_phones where created_at >= ? and created_at < ?
        union all select user_id, cost_micros as cost from cloud_revyl_days where day = ?
      ) group by user_id
    `).bind(dayStart, dayEnd, day).all<{ user_id: string; cost: number }>(),
    // As they stand now, about two hours after the day ended (`cron.ts` `DAILY_AFTER_HOUR_UTC`). A snapshot with no size yet is counted, never priced at 0.
    env.DB.prepare(ACCOUNT_SNAPSHOTS_SQL).bind(dayEnd).all<{ user_id: string; bytes: number; known: number; unknown: number }>(),
    // `unbilled`: non-Mac computers the provider gave no disk charge for that day.
    env.DB.prepare(`
      select c.user_id, sum(c.type = 'default') as containers, sum(c.type = 'vm') as vms,
        sum(d.disk_cost_micros is null) as unbilled
      from cloud_computers c left join cloud_computer_days d on d.instance_id = c.instance_id and d.day = ?
      where c.created_at < ? and (c.deleted_at is null or c.deleted_at >= ?) and c.type <> 'mac' and coalesce(c.provider, '') <> 'nomac' and c.instance_id not like 'pending:%' group by c.user_id
    `).bind(day, dayEnd, dayStart).all<{ user_id: string; containers: number; vms: number; unbilled: number }>(),
    // DAEX Free Models on DAEX's own key (`freeModelsFallback.ts`).
    env.DB.prepare(`select user_id, micros as cost from cloud_free_model_spend where day = ? and user_id <> '${ALL}'`)
      .bind(day).all<{ user_id: string; cost: number }>(),
    historical
      ? env.DB.prepare(`
          select user_id, plan_id, snapshot_cost_micros, model_cost_micros
          from cloud_account_days where day = ?
        `).bind(day).all<{ user_id: string; plan_id: string; snapshot_cost_micros: number; model_cost_micros: number }>()
      : Promise.resolve({ results: [] as Array<{ user_id: string; plan_id: string; snapshot_cost_micros: number; model_cost_micros: number }> }),
  ]);
  const savedLedgerByUser = new Map((savedDayLedgerRows.results ?? []).map((row) => [row.user_id, row]));
  // Free accounts over the plan's disk (`accountDiskLimitOf`): it stops new disk only, and disk bills asleep too. Owner-only.
  const [bigFreeDiskRows, classification] = await Promise.all([
    env.DB.prepare(`
      select * from (
        select a.user_id, ${accountDiskSql("a.user_id")} as disk_gb
        from cloud_accounts a where a.deleted_at is null and a.plan = 'free' and not ${COMP_PLAN_SQL}
      ) where disk_gb > ?
    `).bind(FREE_PLAN_DISK_GB).all<{ user_id: string; disk_gb: number }>(),
    loadAccountClassification(env, accountRows.results ?? []),
  ]);
  const live = new Set((accountRows.results ?? []).map((row) => row.user_id));
  const accountsByUser = new Map((accountRows.results ?? []).map((row) => [row.user_id, row]));
  const [compute, disk, phones, snapshots, computers, models] = await Promise.all([
    byAccount(computeRows.results, live), byAccount(diskRows.results, live), byAccount(phoneRows.results, live), byAccount(snapshotRows.results, live), byAccount(computerRows.results, live), byAccount(modelRows.results, live),
  ]);
  const previous = new Map((previousRows.results ?? []).map((row) => [row.user_id, row]));
  /**
   * The provider's charge when it covers every non-Mac computer. Else the price of the
   * account's peak that day, never less than what was charged: a computer's own
   * size is known only as it is now, which a later grow would add to that day.
   * Mac-only accounts (no non-Mac computers on `day`, Mac compute rows present)
   * never attribute NoMac drive usage to Agent37 disk.
   */
  let anyUnbilledDisk = false;
  const diskMicrosOf = (userId: string): number => {
    const compRow = compute.get(userId);
    const billed = compRow?.disk ?? null;
    const nonMacComputers = computers.get(userId);
    if (billed != null && !nonMacComputers?.unbilled) return billed;
    const macOnly = (compRow?.mac_rows ?? 0) > 0 && !nonMacComputers && billed == null;
    if (macOnly) return 0;
    const peakMicros = (disk.get(userId)?.peak_gb ?? 0) * DISK_COST_MICROS_PER_GB_DAY;
    if (peakMicros > 0 || (nonMacComputers?.unbilled ?? 0) > 0) anyUnbilledDisk = true;
    return Math.max(billed ?? 0, peakMicros);
  };
  let missingHistoricalSnapshots = false;
  const partsOf = (userId: string): CostParts => {
    const ledger = historical ? savedLedgerByUser.get(userId) : undefined;
    let snapshotMicros: number;
    if (historical) {
      if (ledger) {
        snapshotMicros = Number(ledger.snapshot_cost_micros ?? 0) || 0;
      } else {
        snapshotMicros = 0;
        if ((snapshots.get(userId)?.bytes ?? 0) > 0) missingHistoricalSnapshots = true;
      }
    } else {
      snapshotMicros = snapshotCostMicros(snapshots.get(userId)?.bytes ?? 0, DISK_COST_MICROS_PER_GB_DAY);
    }
    const rawModelMicros = models.get(userId)?.cost ?? 0;
    const modelMicros = historical && ledger ? Math.max(rawModelMicros, Number(ledger.model_cost_micros ?? 0) || 0) : rawModelMicros;
    return {
      computeMicros: compute.get(userId)?.cost ?? 0,
      diskMicros: diskMicrosOf(userId),
      snapshotMicros,
      phoneMicros: phones.get(userId)?.cost ?? 0,
      modelMicros,
    };
  };
  const monthDays = daysInMonthOf(day);
  // Accounts that had activity on `day` (versus accounts loaded only so monthly classification includes idle internal accounts).
  const dayActiveUserIds = new Set<string>([
    ...compute.keys(),
    ...disk.keys(),
    ...phones.keys(),
    ...snapshots.keys(),
    ...models.keys(),
    ...savedLedgerByUser.keys(),
  ]);

  const rows: DayAccount[] = [];
  for (const account of accountRows.results ?? []) {
    const isPaidOrComp = account.plan === "paid" || compPlanOf(account) != null;
    if (!isPaidOrComp && !dayActiveUserIds.has(account.user_id)) continue;
    const ledger = historical ? savedLedgerByUser.get(account.user_id) : undefined;
    const ledgerPlanId: CloudPlanId | null = ledger ? (isPaidPlanId(ledger.plan_id) ? ledger.plan_id : "free") : null;
    const planId: CloudPlanId = ledgerPlanId ?? planIdOf(account);
    const comp = isCompAccount(account);
    const category = classification.categoryOf(account.user_id, account, ledger ? { ledgerPlanId: ledger.plan_id } : undefined);
    // Only Stripe-paying accounts bring in plan revenue; gifted plans count as $0 real income.
    const stripePlan = stripeRules(account) === "paid" ? paidPlanOf(account) : null;
    const parts = partsOf(account.user_id);
    let income = stripePlan ? Math.round((CLOUD_PLANS[stripePlan].priceUsd * 1_000_000) / monthDays) : 0;
    // Extra hours: what was reported since yesterday's row in the same period.
    // With no row yesterday, the baseline is unknown, so the day counts none.
    const before = previous.get(account.user_id);
    // At the plan's own price (a subscription bought before Cloud 7 pays the first price until its renewal: close enough here).
    if (stripePlan && before && before.period_start === account.period_start) {
      income += extraHoursIncomeMicros(stripePlan, before.extra_reported_milli, account.extra_reported_milli);
    } else if (stripePlan && !before && account.period_start >= dayStart) {
      income += extraHoursIncomeMicros(stripePlan, 0, account.extra_reported_milli);
    }
    rows.push({ userId: account.user_id, planId, comp, category, costMicros: costOf(parts), parts, incomeMicros: income, extraReportedMilli: account.extra_reported_milli, periodStart: account.period_start });
  }
  // Cost with no live account (deleted, its rows under its hash): counted, with no income.
  const counted = new Set(rows.map((row) => row.userId));
  for (const userId of dayActiveUserIds) {
    if (counted.has(userId)) continue;
    const ledger = historical ? savedLedgerByUser.get(userId) : undefined;
    const parts = partsOf(userId);
    const cost = costOf(parts);
    if (cost > 0) {
      const category = classification.categoryOf(userId, undefined, ledger ? { ledgerPlanId: ledger.plan_id } : undefined);
      const ledgerPlanId: CloudPlanId = ledger && isPaidPlanId(ledger.plan_id) ? ledger.plan_id : "free";
      rows.push({ userId, planId: ledgerPlanId, comp: false, category, costMicros: cost, parts, incomeMicros: 0, extraReportedMilli: 0, periodStart: null });
    }
  }
  if (historical && missingHistoricalSnapshots) historicalGaps.push("historical_snapshots_unavailable");
  if (historical && now - dayStart > 35 * 86_400_000 && savedLedgerByUser.size === 0 && models.size === 0) {
    historicalGaps.push("historical_free_models_spend_pruned");
  }
  if (!dryRun && rows.length) {
    await env.DB.batch(rows.map((row) => env.DB.prepare(`
      insert into cloud_account_days (user_id, day, plan_id, cost_micros, income_micros, extra_reported_milli, period_start, phone_micros,
        compute_cost_micros, disk_cost_micros, snapshot_cost_micros, snapshot_bytes, snapshot_unknown_count, container_count, vm_count, model_cost_micros)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict (user_id, day) do update set plan_id = excluded.plan_id, cost_micros = excluded.cost_micros,
        income_micros = excluded.income_micros, extra_reported_milli = excluded.extra_reported_milli, period_start = excluded.period_start,
        phone_micros = excluded.phone_micros, compute_cost_micros = excluded.compute_cost_micros, disk_cost_micros = excluded.disk_cost_micros,
        snapshot_cost_micros = excluded.snapshot_cost_micros, snapshot_bytes = excluded.snapshot_bytes, snapshot_unknown_count = excluded.snapshot_unknown_count,
        container_count = excluded.container_count, vm_count = excluded.vm_count, model_cost_micros = excluded.model_cost_micros
    `).bind(
      row.userId, day, row.planId, row.costMicros, row.incomeMicros, row.extraReportedMilli, row.periodStart, row.parts.phoneMicros,
      row.parts.computeMicros, row.parts.diskMicros, row.parts.snapshotMicros, snapshots.get(row.userId)?.bytes ?? 0, snapshots.get(row.userId)?.unknown ?? 0,
      computers.get(row.userId)?.containers ?? 0, computers.get(row.userId)?.vms ?? 0, row.parts.modelMicros,
    )));
  }
  // The days before it: their phones' costs settle as the phones end, and Revyl's charges come in on later reads
  // (`recordRevylDayCosts` reads the last few days), so each saved day's iPhone part is brought up to date. Income stays.
  // A deleted account's never goes down: a phone still being cleaned up is under the account ID, not the row's hash.
  if (!dryRun) {
    await env.DB.batch(Array.from({ length: REVYL_COST_DAYS_BACK - 1 }, (_, index) => {
      const earlier = utcDay(dayStart - (index + 1) * 86_400_000);
      const from = Date.parse(`${earlier}T00:00:00Z`);
      return env.DB.prepare(`
        update cloud_account_days set cost_micros = cost_micros - phone_micros + new_phone, phone_micros = new_phone
        from (
          select a.user_id as uid, max(case when a.user_id like '${CLOUD_DELETED_ACCOUNT_PREFIX}%' then a.phone_micros else 0 end,
            (select coalesce(sum(p.cost_micros), 0) from cloud_phones p where p.user_id = a.user_id and p.created_at >= ? and p.created_at < ?)
              + (select coalesce(sum(r.cost_micros), 0) from cloud_revyl_days r where r.user_id = a.user_id and r.day = ?)) as new_phone
          from cloud_account_days a where a.day = ?
        ) fresh
        where cloud_account_days.day = ? and cloud_account_days.user_id = fresh.uid and cloud_account_days.phone_micros <> fresh.new_phone
      `).bind(from, from + 86_400_000, earlier, earlier, earlier);
    }));

    // And every kept day's DAEX Free Models: a stopped call's cost can come after its day's report, days later when
    // OpenRouter couldn't be asked meanwhile (`freeModelsFallback.ts` `settleStoppedCalls`), also for an account that
    // had no other cost that day, so no row yet: a Free one then, as every paid account has a row each day. Only a
    // changed day is written, and nothing under the ID of an account being deleted (its rows go under its hash).
    await env.DB.prepare(`
      insert into cloud_account_days (user_id, day, plan_id, cost_micros, income_micros, model_cost_micros)
      select user_id, day, 'free', micros, 0, micros from cloud_free_model_spend where day < ? and user_id <> '${ALL}' and micros > 0
        and user_id not in (select user_id from cloud_accounts where deleted_at is not null)
      on conflict (user_id, day) do update set cost_micros = cost_micros - model_cost_micros + excluded.model_cost_micros, model_cost_micros = excluded.model_cost_micros
        where model_cost_micros <> excluded.model_cost_micros
    `).bind(day).run();
  }

  const weekStart = utcDay(dayStart - 7 * 86_400_000);
  const [monthRows, weekRows, owner, compLogRows] = await Promise.all([
    env.DB.prepare(`
      select user_id, max(plan_id) as plan_id, sum(cost_micros) as cost, sum(income_micros) as income,
        sum(compute_cost_micros) as computeMicros, sum(disk_cost_micros) as diskMicros, sum(snapshot_cost_micros) as snapshotMicros, sum(phone_micros) as phoneMicros,
        sum(model_cost_micros) as modelMicros
      from cloud_account_days where day >= ? and day <= ? group by user_id
    `).bind(monthStart, day).all<{ user_id: string; plan_id: string; cost: number; income: number } & CostParts>(),
    env.DB.prepare("select day, sum(cost_micros) as cost from cloud_account_days where day >= ? and day < ? group by day")
      .bind(weekStart, day).all<{ day: string; cost: number }>(),
    ownerLimitState(env),
    // Accounts whose gift ended mid-month still have $0-income paid days in `cloud_account_days` this month.
    env.DB.prepare(`
      select distinct user_id from cloud_owner_log
      where at >= ? and action in ('account_comp', 'account_comp_ended', 'account_comp_expired') and user_id is not null
    `).bind(monthStartMs).all<{ user_id: string }>(),
  ]);

  const dayCost = rows.reduce((sum, row) => sum + row.costMicros, 0);
  const dayIncome = rows.reduce((sum, row) => sum + row.incomeMicros, 0);
  const accountTypeMicros: Record<OwnerAccountCategory, number> = {
    owner: 0,
    gifted: 0,
    test: 0,
    free: 0,
    paid: 0,
  };
  for (const row of rows) {
    accountTypeMicros[row.category] += row.costMicros;
  }

  const month = monthRows.results ?? [];
  const monthCost = month.reduce((sum, row) => sum + row.cost, 0);
  const monthIncome = month.reduce((sum, row) => sum + row.income, 0);
  const compByUser = new Map<string, CloudPaidPlanId>();
  for (const account of accountRows.results ?? []) {
    const plan = compPlanOf(account);
    if (plan) compByUser.set(account.user_id, plan);
  }
  const compThisMonth = new Set((compLogRows.results ?? []).map((row) => row.user_id));

  const ownerUsersInMonth = new Set<string>();
  const testUsersInMonth = new Set<string>();
  const giftedUsersInMonth = new Set<string>();
  let ownerMonthCost = 0;
  let testMonthCost = 0;
  let giftedMonthCost = 0;
  let giftedMonthIncome = 0;
  const alarms: string[] = [];
  for (const row of month) {
    const account = accountsByUser.get(row.user_id);
    const activeComp = compByUser.get(row.user_id) ?? null;
    const endedComp = !activeComp && compThisMonth.has(row.user_id) && isPaidPlanId(row.plan_id) ? row.plan_id : null;
    const compPlan = activeComp ?? endedComp;
    const category = classification.categoryOf(row.user_id, account, { compEndedPlan: endedComp });
    if (category === "owner") {
      ownerUsersInMonth.add(row.user_id);
      ownerMonthCost += row.cost;
    } else if (category === "test") {
      testUsersInMonth.add(row.user_id);
      testMonthCost += row.cost;
    } else if (category === "gifted" && compPlan) {
      giftedUsersInMonth.add(row.user_id);
      giftedMonthCost += row.cost;
      giftedMonthIncome += row.income;
      // Gifted plans intentionally bring in $0 (or partial Stripe income if upgraded/stacked mid-month); only alarm past the gifted plan's list price (or Stripe income).
      if (row.cost > Math.max(CLOUD_PLANS[compPlan].priceUsd * 1_000_000, row.income)) {
        alarms.push(`Gifted account ${row.user_id} (${compPlan}) cost ${usd(row.cost)} this month, past ${compPlan}'s $${CLOUD_PLANS[compPlan].priceUsd} price: ${costPartsWords(row)}.`);
      }
    } else if (row.plan_id !== "free" && row.cost > row.income) {
      alarms.push(`Account ${row.user_id} (${row.plan_id}) costs more than it pays this month: ${usd(row.cost)} against ${usd(row.income)} (${costPartsWords(row)}).`);
    } else if (row.plan_id === "free" && row.cost > FREE_ACCOUNT_ALARM_MICROS) {
      alarms.push(`Free account ${row.user_id} cost ${usd(row.cost)} this month (${costPartsWords(row)}).`);
    }
  }
  const ownerLine = ownerUsersInMonth.size > 0
    ? `Owner accounts this month: ${ownerUsersInMonth.size} account${ownerUsersInMonth.size === 1 ? "" : "s"}, ${usd(ownerMonthCost)} cost.`
    : null;
  const giftedIncomeNote = giftedMonthIncome > 0 ? `${usd(giftedMonthIncome)} prorated plan estimate` : "$0 income";
  const compLine = giftedUsersInMonth.size > 0
    ? `Gifted plans this month: ${giftedUsersInMonth.size} account${giftedUsersInMonth.size === 1 ? "" : "s"}, ${usd(giftedMonthCost)} cost (${giftedIncomeNote}).`
    : null;
  const testLine = testUsersInMonth.size > 0
    ? `Test accounts this month: ${testUsersInMonth.size} account${testUsersInMonth.size === 1 ? "" : "s"}, ${usd(testMonthCost)} cost.`
    : null;
  const week = weekRows.results ?? [];
  const weekMean = week.length ? week.reduce((sum, row) => sum + row.cost, 0) / week.length : 0;
  if (week.length && dayCost > DAY_JUMP_FLOOR_MICROS && dayCost > weekMean * DAY_JUMP_FACTOR) {
    alarms.push(`${day} cost ${usd(dayCost)}, over ${DAY_JUMP_FACTOR}x the 7-day mean of ${usd(weekMean)}.`);
  }
  for (const row of bigFreeDiskRows.results ?? []) {
    alarms.push(`Free account ${row.user_id} holds ${row.disk_gb} GB of disk, over the Free plan's ${FREE_PLAN_DISK_GB} GB, about ${usd(row.disk_gb * DISK_COST_MICROS_PER_GB_MONTH)} a month asleep. The limit stops only new disk: this was there before it, came from a paid plan, or was left by a move. The idle cleanup deletes unused computers.`);
  }
  // Abuse signals (`abuseSignals.ts`): best effort, a failed read never costs the report its email.
  const abuse = async (kind: string, read: () => Promise<string[]>): Promise<string[]> => read().catch((error: unknown) => {
    reportCloudFailure("cloud.abuse_signal_read_failed", { signal: kind, message: error instanceof Error ? error.message : "unknown" });
    return [];
  });
  alarms.push(...await abuse("cpu", () => sustainedCpuAlarms(env, day)), ...await abuse("signups", () => signupBurstAlarms(env, day)));
  // Free Small's tripwire (`sponsoredSmall.ts`): kept free by views from its own cloud computer's network.
  alarms.push(...await abuse("small_cloud_look", () => smallCloudLookAlarms(env, now)));
  if (owner.limitUsd == null) logCloud("cloud.owner_limit_unset", { costMtdMicros: owner.costMtdMicros });
  // A line that can't be read never costs the report.
  const idleReport = await readIdleCleanupDayReport(env, day).catch((error: unknown): IdleCleanupDayReport | null => {
    reportCloudFailure("cloud.idle_cleanup_report_failed", { message: error instanceof Error ? error.message : "unknown" });
    return null;
  });
  const idleLine = idleReport?.line ?? null;
  // The safety lines (README, "ADE Cloud safety"): best effort, a failed read never costs the report.
  const safety = await safetyReportLines(env, day, dayStart).catch((error: unknown) => {
    reportCloudFailure("cloud.safety_report_failed", { message: error instanceof Error ? error.message : "unknown" });
    return { lines: [] as string[], active: false };
  });
  // Sponsored cards and the Index (`gravity.ts`): ADE's counts and what Gravity paid, against free use. Best effort.
  // The day's free use as it was counted then, so an account that changed plan since counts on the right side.
  // A failed read never costs the report: the comparison then says the cost is unknown.
  const freeDay = await env.DB.prepare(`
    select (select coalesce(sum(free_cost_micros), 0) from cloud_computer_days where day = ?) as compute,
      (select coalesce(sum(peak_gb), 0) from cloud_disk_days where day = ? and free = 1) as gb_days,
      (select coalesce(sum(cost_micros), 0) from cloud_phones where created_at >= ? and created_at < ? and free = 1)
        + (select coalesce(sum(cost_micros), 0) from cloud_revyl_days where day = ? and free = 1) as phones,
      ${freeModelSpendSql("day = ?")} as models
  `).bind(day, day, dayStart, dayStart + 86_400_000, day, day, day).first<{ compute: number; gb_days: number; phones: number; models: number }>().catch((error: unknown) => {
    reportCloudFailure("cloud.sponsored_free_cost_failed", { message: error instanceof Error ? error.message : "unknown" });
    return undefined;
  });
  const freeDayCost = freeDay === undefined ? null : (freeDay?.compute ?? 0) + (freeDay?.gb_days ?? 0) * DISK_COST_MICROS_PER_GB_DAY + (freeDay?.phones ?? 0) + (freeDay?.models ?? 0);

  const [sponsoredReport, phoneLine, macLine, voiceLine, allCostsReport, stripeDay, balances, providerParts] = await Promise.all([
    readSponsoredDayReport(env, day, freeDayCost).catch((error: unknown): SponsoredDayReport | null => {
      reportCloudFailure("cloud.sponsored_report_failed", { message: error instanceof Error ? error.message : "unknown" });
      return null;
    }),
    paidPhoneReportLine(env, Date.parse(`${monthStart}T00:00:00Z`), dayStart + 86_400_000).catch((error: unknown) => {
      reportCloudFailure("cloud.paid_phone_report_failed", { message: error instanceof Error ? error.message : "unknown" });
      return null;
    }),
    macReportLine(env, Date.parse(`${monthStart}T00:00:00Z`), dayStart + 86_400_000).catch((error: unknown) => {
      reportCloudFailure("cloud.mac_report_failed", { message: error instanceof Error ? error.message : "unknown" });
      return null;
    }),
    voiceReportLine(env, monthStart, day).catch((error: unknown) => {
      reportCloudFailure("cloud.voice_report_failed", { message: error instanceof Error ? error.message : "unknown" });
      return null;
    }),
    readAllCostsReport(env, day, monthCost, monthIncome, { historical }).catch((error: unknown) => {
      reportCloudFailure("cloud.all_costs_report_failed", { message: error instanceof Error ? error.message : "unknown" });
      return { lines: [] as string[], cloudflareInvoiceUsd: null, cloudflareGap: "cloudflare_invoice_unreadable", fixedCostsMonthUsd: null, fixedCostsGap: "fixed_costs_unreadable" };
    }),
    readStripeDayIncome(env, day, classification),
    readPartnerBalances(env, opts.provider),
    readProviderDaySpendParts(env, day, dayStart, dayEnd).catch((error: unknown) => {
      reportCloudFailure("cloud.provider_spend_breakdown_failed", { message: error instanceof Error ? error.message : "unknown" });
      return null;
    }),
  ]);
  const sponsored = sponsoredReport?.lines ?? [];
  const allCosts = allCostsReport.lines;

  // Read authoritative fleet-wide Free Models & ad-fill counters once for `ade_free_models_day` and `ade_owner_day`.
  let fallbackFleetMicros = 0;
  try {
    const [sponsoredCounts, fallbackDay, streakCounts] = await env.DB.batch([
      env.DB.prepare(`
        select
          coalesce(sum(case when kind = 'fm_request' then count else 0 end), 0) as requests,
          coalesce(sum(case when kind = 'fm_gravity' then count else 0 end), 0) as gravity_calls,
          coalesce(sum(case when kind = 'fm_ad_fill' then count else 0 end), 0) as ad_filled,
          coalesce(sum(case when kind = 'fm_ad' then count else 0 end), 0) as ad_requests,
          coalesce(sum(case when kind = 'fm_ad_suppressed' then count else 0 end), 0) as ad_suppressed
        from cloud_sponsored_days where day = ? and user_id <> ?
      `).bind(day, ALL),
      env.DB.prepare(`
        select coalesce(calls, 0) as fallback_calls, coalesce(micros, 0) as fallback_micros
        from cloud_free_model_spend where day = ? and user_id = ?
      `).bind(day, ALL),
      env.DB.prepare(`
        select
          coalesce(sum(case when no_fill_streak >= 10 then 1 else 0 end), 0) as streak_10,
          coalesce(sum(case when no_fill_streak >= 25 then 1 else 0 end), 0) as streak_25
        from cloud_free_model_meters
      `),
    ]);
    const sc = (sponsoredCounts.results?.[0] ?? {}) as Record<string, number | undefined>;
    const fb = (fallbackDay.results?.[0] ?? {}) as Record<string, number | undefined>;
    const st = (streakCounts.results?.[0] ?? {}) as Record<string, number | undefined>;
    fallbackFleetMicros = Number(fb.fallback_micros ?? 0) || 0;
    if (!dryRun) {
      captureFreeModelsDay(env, opts.waitUntil, day, {
        requests: Number(sc.requests ?? 0),
        gravityCalls: Number(sc.gravity_calls ?? 0),
        fallbackCalls: Number(fb.fallback_calls ?? 0),
        fallbackMicros: fallbackFleetMicros,
        adFilled: Number(sc.ad_filled ?? 0),
        adRequests: Number(sc.ad_requests ?? 0),
        adSuppressed: Number(sc.ad_suppressed ?? 0),
        zeroFillStreak10: Number(st.streak_10 ?? 0),
        zeroFillStreak25: Number(st.streak_25 ?? 0),
      }, now);
    }
  } catch (error) {
    reportCloudFailure("cloud.free_models_day_analytics_failed", { message: error instanceof Error ? error.message : "unknown" });
  }

  const dayUsageParts = addParts(rows.map((row) => row.parts));
  const authoritativeModelMicros = Math.max(fallbackFleetMicros, dayUsageParts.modelMicros);
  const ownerDay = buildOwnerDaySummary({
    day,
    monthDays,
    now,
    usagePartsMicros: {
      computeMicros: dayUsageParts.computeMicros,
      diskMicros: dayUsageParts.diskMicros,
      snapshotMicros: dayUsageParts.snapshotMicros,
      phoneMicros: dayUsageParts.phoneMicros,
      modelMicros: authoritativeModelMicros,
    },
    anyUnbilledDisk,
    accountTypeMicros,
    providerParts,
    cloudflareInvoiceUsd: allCostsReport.cloudflareInvoiceUsd,
    cloudflareGap: allCostsReport.cloudflareGap,
    fixedCostsMonthUsd: allCostsReport.fixedCostsMonthUsd,
    fixedCostsGap: allCostsReport.fixedCostsGap,
    stripe: stripeDay,
    sponsored: sponsoredReport?.metrics ?? null,
    balances,
    idleReport,
    extraGaps: [...classification.gaps, ...historicalGaps],
  });

  if (!dryRun) {
    try {
      captureOwnerDay(env, opts.waitUntil, day, ownerDay, opts.revision);
    } catch (error) {
      reportCloudFailure("cloud.owner_day_analytics_failed", { message: error instanceof Error ? error.message : "unknown" });
    }
  }

  logCloud("cloud.daily_cost_report", { day, accounts: rows.length, dayCostMicros: dayCost, dayIncomeMicros: dayIncome, alarms: alarms.length });
  if (rows.length === 0 && alarms.length === 0 && !safety.active && sponsored.length === 0 && !voiceLine) {
    return { ownerDay, emailText: null };
  }

  const stored = [...snapshots.values()].reduce((sum, row) => ({ known: sum.known + row.known, unknown: sum.unknown + row.unknown, bytes: sum.bytes + row.bytes }), { known: 0, unknown: 0, bytes: 0 });
  const snapshotLine = stored.known + stored.unknown > 0
    ? `Repository snapshots: ${stored.known} holding ${(stored.bytes / 1024 ** 3).toFixed(1)} GB with every revision, about ${usd(snapshotCostMicros(stored.bytes, DISK_COST_MICROS_PER_GB_MONTH))} a month${stored.unknown > 0 ? `; ${stored.unknown} more with no size known yet, so not in any cost here` : ""}.`
    : null;
  const worst = [...rows].sort((a, b) => (b.costMicros - b.incomeMicros) - (a.costMicros - a.incomeMicros)).slice(0, WORST_ACCOUNTS);
  const margin = (cost: number, income: number) => income > 0 ? `${Math.round(((income - cost) / income) * 100)}%` : "none";
  const categoryTag = (row: DayAccount): string => {
    if (row.category === "owner") return `${row.planId}, owner`;
    if (row.category === "test") return `${row.planId}, test`;
    if (row.category === "gifted" || row.comp) return `${row.planId}, gifted`;
    return row.planId;
  };
  const spendPartialGaps = new Set([
    "spend_total_partial",
    "provider_spend_breakdown_unreadable",
    "provider_compute_split_unreadable",
    "mac_upkeep_unreadable",
    "phone_split_unreadable",
    "revyl_builds_unreadable",
    "composio_spend_unreadable",
    "voice_spend_unreadable",
    "cloudflare_invoice_unreadable",
    "fixed_costs_unreadable",
  ]);
  const incomePartialGaps = new Set([
    "income_total_partial",
    "stripe_api_unreadable",
    "stripe_fees_incomplete",
    "stripe_pagination_truncated",
    "stripe_classification_incomplete",
    "gravity_ads_unreadable",
    "gravity_index_unreadable",
    "sponsored_report_unreadable",
  ]);
  const spendGaps = ownerDay.sourceGaps.filter((gap) => spendPartialGaps.has(gap));
  const incomeGaps = ownerDay.sourceGaps.filter((gap) => incomePartialGaps.has(gap));
  const cashGaps = [...new Set([...incomeGaps, ...spendGaps])];
  const incomeLabel = incomeGaps.length > 0 ? "Real income (partial)" : "Real income";
  const spendLabel = spendGaps.length > 0 ? "total spend (partial)" : "total spend";
  const netLabel = cashGaps.length > 0 ? "net (partial)" : "net";
  const cashGapSuffix = cashGaps.length > 0 ? ` [missing/partial: ${cashGaps.join(", ")}]` : "";
  const realCashLine = `${incomeLabel} (${day} UTC): ${fmtNullableUsd(ownerDay.incomeTotalUsd)} (Stripe net ${fmtNullableUsd(ownerDay.stripeNetUsd)}, Gravity ads ${fmtNullableUsd(ownerDay.gravityPublisherAdsUsd)}, Index ${fmtNullableUsd(ownerDay.gravityPublisherIndexUsd)}) vs ${spendLabel} ${fmtNullableUsd(ownerDay.spendTotalUsd)}, ${netLabel} ${fmtNullableSignedUsd(ownerDay.netUsd)}.${cashGapSuffix}`;
  const lines = [
    `${day}: cost ${usd(dayCost)}, prorated plan estimate ${usd(dayIncome)}, margin ${margin(dayCost, dayIncome)}, ${rows.length} accounts.`,
    realCashLine,
    `What it paid for: ${costPartsWords(dayUsageParts)}. This month: ${costPartsWords(addParts(month))}.`,
    ...(snapshotLine ? [snapshotLine] : []),
    `This month so far: cost ${usd(monthCost)}, prorated plan estimate ${usd(monthIncome)}, margin ${margin(monthCost, monthIncome)}.`,
    ...allCosts,
    `Estimated cost this month, without snapshots: ${usd(owner.costMtdMicros)}, of which free use ${usd(owner.freeCostMtdMicros)} and paid use ${usd(Math.max(0, owner.costMtdMicros - owner.freeCostMtdMicros))}.`,
    owner.limitUsd == null
      ? "Free-use cap: not set, so nothing is refused."
      : `Free-use cap: $${owner.limitUsd}, ${Math.round((owner.freeCostMtdMicros / (owner.limitUsd * 1_000_000)) * 100)}% used${owner.reached ? " (reached: free accounts get no new computers or disk growth; paid accounts are not affected)" : ""}.`,
    ...(ownerLine ? [ownerLine] : []),
    ...(compLine ? [compLine] : []),
    ...(testLine ? [testLine] : []),
    ...(phoneLine ? [phoneLine] : []),
    ...(macLine ? [macLine] : []),
    ...(voiceLine ? [voiceLine] : []),
    ...(idleLine ? [idleLine] : []),
    ...safety.lines,
    ...sponsored,
    "",
    alarms.length ? "Alarms:" : "No alarms.",
    ...alarms,
    "",
    "Accounts that cost the most against what they pay (day):",
    ...worst.map((row) => `${row.userId} (${categoryTag(row)}): cost ${usd(row.costMicros)} (${costPartsWords(row.parts)}), prorated plan estimate ${usd(row.incomeMicros)}`),
    "",
    "DAEX Cloud use is each provider's own bill where it gives one (Agent 37 after its daily reconcile, NoMac and Revyl per phone, NoMac per Mac session, Revyl's builds) and public prices otherwise. Prorated plan estimate is plan price spread over the month plus extra hours before Stripe fees and excludes Gravity; Real income uses Stripe charges minus fees and refunds (excluding owner and test accounts) plus Gravity publisher ads and Index.",
  ];
  const emailText = lines.join("\n");
  if (!dryRun) {
    await sendCloudEmail(env, {
      owner: true,
      badge: { label: alarms.length ? `${alarms.length} ALARM${alarms.length === 1 ? "" : "S"}` : "DAILY REPORT", tone: alarms.length ? "red" : "green" },
      subject: alarms.length ? `DAEX Cloud daily report: ${alarms.length} alarm${alarms.length === 1 ? "" : "s"}` : "DAEX Cloud daily report",
      preheader: `${day}: cost ${usd(dayCost)}, net ${fmtNullableSignedUsd(ownerDay.netUsd)}${alarms.length ? `, ${alarms.length} alarm${alarms.length === 1 ? "" : "s"}` : ""}.`,
      rows: [
        { title: "Day (UTC)", detail: day },
        { title: "Cloud cost (day / MTD)", detail: `${usd(dayCost)} / ${usd(monthCost)}` },
        { title: "Real income vs spend", detail: `${fmtNullableUsd(ownerDay.incomeTotalUsd)} vs ${fmtNullableUsd(ownerDay.spendTotalUsd)}` },
        { title: "Net (day)", detail: fmtNullableSignedUsd(ownerDay.netUsd) },
        { title: "Active accounts", detail: String(rows.length) },
      ],
      ...(alarms.length ? { callout: { title: "Alarms", items: alarms, tone: "amber" as const } } : {}),
      compactText: true,
      text: emailText,
    });
  }
  return { ownerDay, emailText };
}
