import { CLOUD_MAC_QUEUE_JOIN_GRACE_MS, type CloudComputerFeature } from "./contract";
import { COMP_PLAN_SQL, reportCloudFailure, type CloudDb, type ComputerRow } from "./store";

/**
 * Timers and the idle cleanup on Free (`idleCleanup.ts`): a chat's scheduled
 * message or an automation's schedule wakes a computer, but on the Free plan
 * that isn't someone using it. Otherwise one hourly schedule ("keep this
 * computer alive") would hold a computer nobody opens, for good.
 *
 * A wake moves `last_awake_at`, so the cleanup can't read the clock there: a
 * row in `cloud_timer_idle` keeps it from before the first timed wake
 * (`idle_since`), and the cleanup reads that on Free. The row goes at the
 * first sign of a person: a start, a sleep, a stop, a person's resize, an update, a
 * command, a sign-in, a message, a look at a Mac's screen, or the computer's
 * own report of someone working on it (`/use`). Webhook, pull request and shared-lane wakes
 * count as use as before, also of a computer already awake. On a paid plan timers
 * count as use, so no row is kept. Nor is one kept or read for a computer whose DAEX can't report
 * a person's work (`PERSON_USE_FEATURE`): someone who opens it while a timer
 * has it awake would leave no sign, and it would be deleted under them.
 */

const PERSON_USE_FEATURE: CloudComputerFeature = "person_use";
/** SQL: the computer `alias` tells the server while a person works on it. */
const reportsUseSql = (alias: string): string => `instr(',' || coalesce(${alias}.ade_features, '') || ',', ',${PERSON_USE_FEATURE},') > 0`;

/** An observed wake this long after a timer's is taken as that timer's own: a Mac's longest wait for its turn, then the minutes it takes to boot. */
const TIMER_WAKE_SEEN_WITHIN_MS = CLOUD_MAC_QUEUE_JOIN_GRACE_MS + 30 * 60_000;
/** Wakes that leave the kept clock as it is: a timer's (`noteTimerWake` kept it), automated bot/remote messages, and the server's or the computer's own power changes. */
const SERVER_WAKES: ReadonlySet<string> = new Set(["timed_wake", "automated_message", "auto_resize", "update", "free", "free_undone", "blocked"]);
/** Wakes only observed, by the minute's tick (`seen_…`), a webhook, or the watch on a Mac's start (`start_watch…`): nobody asked for them there. */
const OBSERVED_WAKE = /^(seen|webhook|start_watch)/;

/** SQL: the account is on the idle cleanup's paid rules (`idleRuleOf`: a past-due paid plan too). */
export const paidIdleSql = (userCol: string): string =>
  `exists (select 1 from cloud_accounts where cloud_accounts.user_id = ${userCol} and (plan = 'paid' or ${COMP_PLAN_SQL}))`;

/** SQL: the computer `alias`'s clock from before the timers that woke it, or null (`timer_idle_since`). */
export const timerIdleSql = (alias: string): string =>
  `(select ti.idle_since from cloud_timer_idle ti where ti.instance_id = ${alias}.instance_id and ${reportsUseSql(alias)})`;

/** SQL: the computer `alias`'s last use as the idle cleanup counts it (`idleSinceOf`, before Keep it and hours). */
export const lastUseSql = (alias: string): string =>
  `coalesce(case when ${paidIdleSql(`${alias}.user_id`)} then null else ${timerIdleSql(alias)} end, ${alias}.last_awake_at, ${alias}.created_at)`;

/** Before a timer wakes a resting computer: its idle clock is kept as it stands. A failure never holds the wake back. */
export async function noteTimerWake(env: CloudDb, row: { user_id: string; instance_id: string }, now: number): Promise<void> {
  try {
    await env.DB.batch([
      env.DB.prepare(`delete from cloud_timer_idle where instance_id = ? and (${paidIdleSql("cloud_timer_idle.user_id")}
        or not exists (select 1 from cloud_computers c where c.instance_id = cloud_timer_idle.instance_id and ${reportsUseSql("c")}))`).bind(row.instance_id),
      env.DB.prepare(`
        insert into cloud_timer_idle (instance_id, user_id, idle_since, woke_at)
        select c.instance_id, c.user_id, coalesce(c.last_awake_at, c.created_at), ? from cloud_computers c
        where c.instance_id = ? and c.user_id = ? and c.deleted_at is null and c.awake_since is null
          and c.status in ('sleeping', 'stopped') and not ${paidIdleSql("c.user_id")} and ${reportsUseSql("c")}
        on conflict (instance_id) do update set woke_at = excluded.woke_at
      `).bind(now, row.instance_id, row.user_id),
    ]);
  } catch (error) {
    reportCloudFailure("cloud.timer_idle_write_failed", { instanceId: row.instance_id, message: error instanceof Error ? error.message : "unknown" });
  }
}

/** The timer's wake was refused, or given up on: the next wake seen is not taken as its own. A failed write only leaves that reading. */
export async function clearTimerWakeMark(env: CloudDb, instanceId: string): Promise<void> {
  await env.DB.prepare("update cloud_timer_idle set woke_at = null where instance_id = ?").bind(instanceId).run().catch((error: unknown) =>
    reportCloudFailure("cloud.timer_idle_write_failed", { instanceId, message: error instanceof Error ? error.message : "unknown" }));
}

/** Someone used the computer: the idle clock is its own again. With `guard`, only while that holds. */
export const usedStatement = (env: CloudDb, instanceId: string, guard: { sql: string; binds: unknown[] } = { sql: "1", binds: [] }): D1PreparedStatement =>
  env.DB.prepare(`delete from cloud_timer_idle where instance_id = ? and (${guard.sql})`).bind(instanceId, ...guard.binds);

/** `usedStatement` on its own; a failure is reported and never stops the person's request. */
export async function noteUsed(env: CloudDb, instanceId: string): Promise<void> {
  await usedStatement(env, instanceId).run().catch((error: unknown) =>
    reportCloudFailure("cloud.timer_idle_clear_failed", { instanceId, message: error instanceof Error ? error.message : "unknown" }));
}

/**
 * A resting computer was seen or set running (`statusChangeStatements`). Any
 * wake but a timer's or the server's own is use. One only observed
 * (`OBSERVED_WAKE`) is a timer's when that timer just fired, once; a second one in that time is not.
 */
export function wakeSeenStatements(env: CloudDb, instanceId: string, reason: string, now: number, guard: { sql: string; binds: unknown[] }): D1PreparedStatement[] {
  if (SERVER_WAKES.has(reason)) return [];
  if (!OBSERVED_WAKE.test(reason)) {
    return [usedStatement(env, instanceId, guard)];
  }
  return [
    usedStatement(env, instanceId, { sql: `(woke_at is null or woke_at < ?) and (${guard.sql})`, binds: [now - TIMER_WAKE_SEEN_WITHIN_MS, ...guard.binds] }),
    env.DB.prepare(`update cloud_timer_idle set woke_at = null where instance_id = ? and ${guard.sql}`).bind(instanceId, ...guard.binds),
  ];
}

/** Which of these computers a timer woke since someone last used them. */
export async function timerWokenIds(env: CloudDb, instanceIds: string[]): Promise<Set<string>> {
  if (instanceIds.length === 0) return new Set();
  const { results } = await env.DB.prepare("select instance_id from cloud_timer_idle where instance_id in (select value from json_each(?))")
    .bind(JSON.stringify(instanceIds)).all<{ instance_id: string }>();
  return new Set((results ?? []).map((row) => row.instance_id));
}

/** Puts each computer's kept clock and whether a timer is booked on its row (never as columns of a whole-row read, as `withBotLinks` says). */
export async function withTimerIdle<T extends Pick<ComputerRow, "instance_id" | "timer_idle_since" | "timer_booked">>(env: CloudDb, rows: T[]): Promise<T[]> {
  if (rows.length === 0) return rows;
  const ids = JSON.stringify(rows.map((row) => row.instance_id));
  const [kept, booked] = await Promise.all([
    env.DB.prepare(`select c.instance_id, ${timerIdleSql("c")} as idle_since from cloud_computers c where c.instance_id in (select value from json_each(?))`)
      .bind(ids).all<{ instance_id: string; idle_since: number | null }>(),
    env.DB.prepare("select instance_id from cloud_wakes where instance_id in (select value from json_each(?))")
      .bind(ids).all<{ instance_id: string }>(),
  ]);
  const since = new Map((kept.results ?? []).map((row) => [row.instance_id, row.idle_since]));
  const timers = new Set((booked.results ?? []).map((row) => row.instance_id));
  for (const row of rows) {
    row.timer_idle_since = since.get(row.instance_id) ?? null;
    row.timer_booked = timers.has(row.instance_id);
  }
  return rows;
}
