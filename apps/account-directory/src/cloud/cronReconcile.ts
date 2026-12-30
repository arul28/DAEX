import { instanceIdOfMacLabel, readMacLabelUsage } from "./macNomac";
import { macMode } from "./macSwitch";
import { DISK_COST_MICROS_PER_GB_DAY, computeCostMicrosFor, hoursMilliFor, utcDay } from "./plans";
import { CloudProviderError, type CloudProvider } from "./provider";
import { UPSTREAM_INCLUDED_MILLI, freeShareSql, readSetting, reportCloudFailure, writeSetting, type CloudEnv } from "./store";

const RECONCILE_DAYS_BEHIND = 3;
const UNEXPLAINED_MINUTES = 15;

type ReconcileRow = {
  instance_id: string;
  user_id: string;
  metered_ms: number;
  metered_milli: number;
  multiplier_milli: number;
  free_ms: number;
  reconciled_at: number | null;
  period_start: number | null;
  /** The day's awake stretches DAEX knows of: its starts and wakes, and one carried over from the day before. */
  sessions: number;
};

/**
 * The awake minutes the provider bills for a computer-day that DAEX's own
 * meter and the free time (a sign-in wait, an update) don't explain: a real
 * gap, never rounding. The provider rounds awake time up to whole minutes, so
 * the explained minutes are the meter plus the free time rounded up, and one
 * more minute for each stretch past the first (each may round on its own).
 * Rounding always goes the person's way.
 */
function unexplainedAwakeMinutes(awakeMinutes: number, meteredMs: number, freeMs: number, sessions: number): number {
  return Math.max(0, awakeMinutes - Math.ceil((meteredMs + freeMs) / 60_000) - Math.max(0, sessions - 1));
}

/** One `GET /v1/usage` per day missed; corrects each computer-day to the provider's awake minutes. */
export async function reconcileDays(
  env: CloudEnv,
  provider: CloudProvider,
  last: string | null,
  today: string,
  now: number,
): Promise<Array<{ instanceId: string; day: string; minutes: number }>> {
  const days: string[] = [];
  for (let back = RECONCILE_DAYS_BEHIND; back >= 1; back -= 1) {
    const day = utcDay(Date.parse(`${today}T00:00:00Z`) - back * 86_400_000);
    if (!last || day >= last) days.push(day);
  }
  const unexplained: Array<{ instanceId: string; day: string; minutes: number }> = [];
  for (const day of days) {
    let usage;
    try {
      usage = await provider.usage({ from: day, to: day });
    } catch (error) {
      reportCloudFailure("cloud.reconcile_read_failed", { day, code: error instanceof CloudProviderError ? error.code : "unknown" });
      continue;
    }
    if (usage.instances.length === 0) continue;
    const ids = usage.instances.map((entry) => entry.id);
    const rows = await env.DB.prepare(`
      select c.instance_id, c.user_id, c.multiplier_milli as computer_mult, c.type, c.cpu, c.memory_gb, c.disk_gb, c.mac_delete_after_save_at as delete_waits_at, c.deleted_at, c.awake_since,
        exists (select 1 from cloud_upstream_tasks t where t.user_id = c.user_id and t.launch_id in (coalesce(c.lane_id, ''), coalesce(c.request_id, ''))) as is_upstream,
        (select peak_gb from cloud_disk_days dd where dd.user_id = c.user_id and dd.day = ?1) as day_disk_gb,
        d.metered_ms, d.metered_milli, d.multiplier_milli, d.free_ms, d.reconciled_at, d.cost_micros, a.period_start,
        (select count(*) from cloud_power_log p where p.instance_id = c.instance_id and p.action in ('start', 'wake') and p.created_at >= ?3 and p.created_at < ?3 + 86400000)
          + coalesce((select case when p.action in ('start', 'wake') then 1 else 0 end from cloud_power_log p
              where p.instance_id = c.instance_id and p.action in ('start', 'wake', 'sleep', 'stop') and p.created_at < ?3 order by p.created_at desc, p.id desc limit 1), 0) as sessions
      from cloud_computers c
      left join cloud_computer_days d on d.instance_id = c.instance_id and d.day = ?1
      left join cloud_accounts a on a.user_id = c.user_id
      where c.instance_id in (select value from json_each(?2))
    `).bind(day, JSON.stringify(ids), Date.parse(`${day}T00:00:00Z`)).all<ReconcileRow & { computer_mult: number; type: string; cpu: number; memory_gb: number; disk_gb: number; day_disk_gb: number | null; cost_micros: number | null; delete_waits_at: number | null; deleted_at: number | null; awake_since: number | null; is_upstream: number }>();
    const known = new Map((rows.results ?? []).map((row) => [row.instance_id, row]));
    const statements: D1PreparedStatement[] = [];
    for (const entry of usage.instances) {
      const row = known.get(entry.id);
      if (!row || row.reconciled_at != null) continue;
      // A computer whose delete waits (a cancel's owed delete, `oweDelete`) is free from that delete on, and that
      // free time reaches `free_ms` only when its stretch closes (the server's stop, a stop the tick sees, the delete).
      // While that window is still open the day is passed over, and the daily pass never comes back to it: in the
      // person's favour. Once stopped, it reconciles on its day, which only ever gives back (`deleteOwed` below).
      if (row.delete_waits_at != null && row.deleted_at == null && row.awake_since != null) continue;
      const meteredMs = row.metered_ms ?? 0;
      const meteredMilli = row.metered_milli ?? 0;
      const multiplier = row.multiplier_milli ?? row.computer_mult;
      const freeMs = row.free_ms ?? 0;
      // Charged: only awake minutes nothing explains (`unexplainedAwakeMinutes`), never the provider's
      // rounding and never free time. A day the provider bills less than the meter counted gives that back.
      // From the day a delete was owed on, no minute is charged here either: a computer that finished its start while its
      // delete ran closes with the row read before, which writes no free time.
      const deleteOwed = row.delete_waits_at != null && day >= utcDay(row.delete_waits_at);
      const gapMinutes = deleteOwed ? 0 : unexplainedAwakeMinutes(entry.awakeMinutes, meteredMs, freeMs, row.sessions ?? 0);
      // Never below 0: free time the provider didn't bill (it counted no awake minute for it) gives back at most the meter.
      const billedMs = Math.max(0, entry.awakeMinutes * 60_000 - freeMs);
      const correctionMs = gapMinutes > 0 ? gapMinutes * 60_000 : Math.min(0, billedMs - meteredMs);
      // A resize changes the rate mid-day, so correct at the rate the day really ran at.
      // A day metered at 0 (Small without hours) stays 0, even if the rate changed late in it.
      const delta = correctionMs === 0 ? 0 : meteredMs > 0
        ? Math.round((correctionMs * meteredMilli) / meteredMs)
        : hoursMilliFor(correctionMs, multiplier);
      // The provider charges every awake minute, an update's free time too, at the rate the day ran at.
      const providerAwakeMs = entry.awakeMinutes * 60_000;
      const meteredCost = row.cost_micros ?? 0;
      // What Agent 37 billed for the day's CPU and memory when it says; else its whole bill less the disk
      // that day's `cloud_disk_days` counted (never more than the account's peak that day, so a later grow
      // doesn't eat the day's compute); otherwise its public price for the awake minutes.
      const countedDiskGb = Math.min(row.disk_gb, row.day_disk_gb ?? 0);
      const providerCost = entry.computeMicros != null ? entry.computeMicros : entry.costMicros != null
        ? Math.max(0, Math.round(entry.costMicros - countedDiskGb * DISK_COST_MICROS_PER_GB_DAY))
        : meteredMs > 0 && meteredCost > 0
          ? Math.round((providerAwakeMs * meteredCost) / meteredMs)
          : computeCostMicrosFor(providerAwakeMs, { type: row.type, cpu: row.cpu, memoryGb: row.memory_gb });
      // A day that ended by the time the period began belongs to the one before.
      const inPeriod = row.period_start != null && Date.parse(`${day}T00:00:00Z`) + 86_400_000 > row.period_start;
      // First: it reads the mark the next statement sets, so a repeat of this day charges once.
      if (inPeriod && delta !== 0) {
        const notReconciledSql = "not exists (select 1 from cloud_computer_days where instance_id = ? and day = ? and reconciled_at is not null)";
        if (row.is_upstream && delta > 0) {
          const poolSql = `case when plan = 'free' and comp_plan is null and (free_refused_at is not null or free_github_hold is not null) then 0 else ${UPSTREAM_INCLUDED_MILLI} end`;
          statements.push(
            env.DB.prepare(`
              insert or ignore into cloud_upstream_credits (user_id, period_start, used_milli, updated_at)
              select user_id, period_start, 0, ? from cloud_accounts
              where user_id = ? and ${notReconciledSql}
            `).bind(now, row.user_id, entry.id, day),
            env.DB.prepare(`
              update cloud_accounts
              set used_milli = used_milli + max(0, ? - max(0,
                (${poolSql}) - coalesce((select c.used_milli from cloud_upstream_credits c where c.user_id = cloud_accounts.user_id and c.period_start = cloud_accounts.period_start), 0)
              )),
              updated_at = ?
              where user_id = ? and ${notReconciledSql}
            `).bind(delta, now, row.user_id, entry.id, day),
            env.DB.prepare(`
              update cloud_upstream_credits
              set overflow_milli = overflow_milli + max(0, ? - max(0, coalesce((select ${poolSql} from cloud_accounts where user_id = ?), 0) - used_milli)),
                  used_milli = min(
                    coalesce((select ${poolSql} from cloud_accounts where user_id = ?), 0),
                    used_milli + ?
                  ),
                  updated_at = ?
              where user_id = ?
                and period_start = (select period_start from cloud_accounts where user_id = ?)
                and ${notReconciledSql}
            `).bind(delta, row.user_id, row.user_id, delta, now, row.user_id, row.user_id, entry.id, day),
          );
        } else if (row.is_upstream && delta < 0) {
          const refund = -delta;
          // Refund any regular-balance overflow from Upstream first, then restore the free Upstream pool.
          statements.push(
            env.DB.prepare(`
              update cloud_accounts
              set used_milli = max(0, used_milli - min(?, coalesce((select c.overflow_milli from cloud_upstream_credits c where c.user_id = cloud_accounts.user_id and c.period_start = cloud_accounts.period_start), 0))),
                updated_at = ?
              where user_id = ? and ${notReconciledSql}
            `).bind(refund, now, row.user_id, entry.id, day),
            env.DB.prepare(`
              update cloud_upstream_credits
              set used_milli = max(0, used_milli - max(0, ? - overflow_milli)),
                  overflow_milli = max(0, overflow_milli - ?),
                  updated_at = ?
              where user_id = ?
                and period_start = (select period_start from cloud_accounts where user_id = ?)
                and ${notReconciledSql}
            `).bind(refund, refund, now, row.user_id, row.user_id, entry.id, day),
          );
        } else {
          statements.push(env.DB.prepare(`
            update cloud_accounts set used_milli = max(0, used_milli + ?), updated_at = ?
            where user_id = ? and ${notReconciledSql}
          `).bind(delta, now, row.user_id, entry.id, day));
        }
      }
      // The free share of the day's cost follows the correction in proportion; a day with no metered cost takes the plan the account is on now.
      statements.push(env.DB.prepare(`
        insert into cloud_computer_days (instance_id, day, user_id, multiplier_milli, provider_minutes, corrected_milli, reconciled_at, cost_micros, disk_cost_micros, free_cost_micros)
        select ?, ?, ?, ?, ?, ?, ?, ?, ?, ${freeShareSql("?", "?")}
        where 1
        on conflict (instance_id, day) do update set provider_minutes = excluded.provider_minutes,
          corrected_milli = excluded.corrected_milli, reconciled_at = excluded.reconciled_at, cost_micros = excluded.cost_micros,
          disk_cost_micros = excluded.disk_cost_micros,
          free_cost_micros = case when cost_micros > 0 then cast(round(free_cost_micros * 1.0 * excluded.cost_micros / cost_micros) as integer) else excluded.free_cost_micros end
      `).bind(entry.id, day, row.user_id, multiplier, entry.awakeMinutes, inPeriod ? delta : 0, now, providerCost, entry.diskMicros, row.user_id, providerCost));
      if (gapMinutes > UNEXPLAINED_MINUTES) unexplained.push({ instanceId: entry.id, day, minutes: gapMinutes });
    }
    if (statements.length) await env.DB.batch(statements);
  }
  return unexplained;
}

/** The setting with the last day the Macs' check read NoMac in full: its own, as a failed read must not fail the day's other work. */
export const MAC_RECONCILED_DAY = "mac_reconciled_day";
/** NoMac may count a session a little after its end: one that ended this recently before the window still explains it. */
const MAC_SETTLE_SLACK_MS = 60 * 60_000;

/**
 * The Macs' part of the daily check: the minutes NoMac billed each Mac's label
 * over the days since the last full read (at most `RECONCILE_DAYS_BEHIND`), against
 * the sessions DAEX knows of (`cloud_mac_sessions`, its own upkeep included).
 * Only told to the owner, never charged or given back: a Mac is metered from
 * its own ready and end as they happen, NoMac's label total holds DAEX's
 * upkeep too, and NoMac doesn't say which day a session over midnight counts
 * on. So every session that touches the window counts whole on DAEX's side,
 * and what is left is time NoMac bills that DAEX has no record of (a session
 * that ran on unseen). No NoMac call while the Mac is off. `complete` is false
 * when nothing was checked (off, or a page NoMac didn't give): the caller then
 * keeps the Macs' own day (`MAC_RECONCILED_DAY`), so the next run reads those
 * days again. `last` (the whole daily run's) only starts it: that one moves on
 * after a failed Mac read too.
 */
export async function unexplainedMacMinutes(env: CloudEnv, last: string | null, today: string, now: number): Promise<{ complete: boolean; unexplained: Array<{ instanceId: string; day: string; minutes: number }> }> {
  const macDay = await readSetting(env, MAC_RECONCILED_DAY);
  if (!macDay) await writeSetting(env, MAC_RECONCILED_DAY, last ?? utcDay(0), now);
  last = macDay ?? last;
  if (await macMode(env) === "off") return { complete: false, unexplained: [] };
  const to = Date.parse(`${today}T00:00:00Z`);
  const oldest = to - RECONCILE_DAYS_BEHIND * 86_400_000;
  const from = Math.min(to - 86_400_000, Math.max(oldest, last ? Date.parse(`${last}T00:00:00Z`) : oldest));
  const usage = await readMacLabelUsage(env, from, to);
  if (!usage) {
    reportCloudFailure("cloud.mac_reconcile_read_failed", { day: utcDay(from) }, "cloud-mac");
    return { complete: false, unexplained: [] };
  }
  const billed = usage.flatMap(({ label, minutes }) => {
    const instanceId = instanceIdOfMacLabel(env, label);
    return instanceId && minutes > UNEXPLAINED_MINUTES ? [{ instanceId, minutes }] : [];
  });
  if (!billed.length) return { complete: true, unexplained: [] };
  const known = new Map(((await env.DB.prepare(`
    select instance_id, sum((billed_seconds + 59) / 60) as minutes from cloud_mac_sessions
    where instance_id in (select value from json_each(?)) and created_at < ? and coalesce(ended_at, ?) >= ?
    group by instance_id
  `).bind(JSON.stringify(billed.map((entry) => entry.instanceId)), to, now, from - MAC_SETTLE_SLACK_MS).all<{ instance_id: string; minutes: number }>()).results ?? [])
    .map((row) => [row.instance_id, row.minutes]));
  const lastDay = utcDay(to - 1);
  const day = utcDay(from) === lastDay ? lastDay : `${utcDay(from)} to ${lastDay}`;
  return {
    complete: true,
    unexplained: billed
      .map(({ instanceId, minutes }) => ({ instanceId, day, minutes: minutes - (known.get(instanceId) ?? 0) }))
      .filter((entry) => entry.minutes > UNEXPLAINED_MINUTES),
  };
}
