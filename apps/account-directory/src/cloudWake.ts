import { authenticate, type CallerTokenEnv } from "./callerToken";
import { CLOUD_INSTANCE_ID, CLOUD_MAC_WAKE_LEAD_MS, CLOUD_WAKE_LEAD_MS } from "./cloud/contract";
import { RETRIED_WAKE_OUTCOMES, type EventWakeOutcome } from "./cloud/eventWakes";
import { AWAKE_COMPUTER_CAP, isMacRow } from "./cloud/plans";
import { AWAKE_CAP_COUNT_SQL, PENDING_TIMEOUT_MS, accountRules, logCloud, reportCloudFailure, wakeGuardBaselineStatement } from "./cloud/store";
import { noteTimerWake, clearTimerWakeMark } from "./cloud/timerIdle";
import { refuseSignedOutMachine } from "./machineGrants";
import { readBoundedJson } from "./sinkUtils";

/**
 * Timed wakes for cloud machines (README, "the provider timed wakes").
 *
 * A sleeping cloud machine is frozen, so the timers ADE keeps on it (a
 * chat's scheduled wake-up, an automation's cron) can't fire. Before it lets
 * the machine sleep, the machine's ADE sends its next time here:
 *
 *   PUT    /cloud/wake  {instanceId, url, at}   account bearer
 *   DELETE /cloud/wake  {instanceId}            account bearer
 *
 * A Linux computer: the minute cron requests `url`, the machine's public
 * Agent 37 address, `CLOUD_WAKE_LEAD_MS` before `at`. Any request to that
 * address wakes the machine (Agent 37 counts it as traffic, even when nothing
 * listens), so no Agent 37 key is needed for it. The address must be an
 * `https://<slug>.agent37.app` origin, so a caller can't point the cron
 * anywhere else.
 *
 * A DAEX Cloud Mac has no such address: it sends no `url` (stored as `""`),
 * and the cron starts it through the computer provider (`wakeMac`, the same
 * checks as an event wake) `CLOUD_MAC_WAKE_LEAD_MS` before `at`, as a Mac
 * takes minutes to boot. Only a Mac row may leave `url` out.
 */

export const CLOUD_WAKE_PATH = "/cloud/wake";
/** A Linux computer is woken `CLOUD_WAKE_LEAD_MS` early (its DAEX is back in about 7 s); a Mac boots in 1 to 3 minutes, so `CLOUD_MAC_WAKE_LEAD_MS`. */
export { CLOUD_MAC_WAKE_LEAD_MS, CLOUD_WAKE_LEAD_MS };
/** The `wake_url` of a Mac's row: it has no address, the cron starts it through the provider. */
const MAC_WAKE_URL = "";
/** Further out than this is refused; the machine sends a nearer time when it next sleeps. */
const MAX_AHEAD_MS = 32 * 24 * 60 * 60_000;
/** One account can't fill the table. */
const MAX_PER_ACCOUNT = 50;
/** A wake not delivered by this long after its time is dropped (the machine was deleted). */
const GIVE_UP_AFTER_MS = 30 * 60_000;
const BATCH = 100;
const REQUEST_TIMEOUT_MS = 10_000;

/** Plan-aware minimum interval between timed wakes of the same computer. */
export const TIMED_WAKE_COOLDOWN_FREE_MS = 15 * 60_000;
export const TIMED_WAKE_COOLDOWN_PAID_MAC_MS = 15 * 60_000;
export const TIMED_WAKE_COOLDOWN_PAID_LINUX_MS = 10 * 60_000;
/** Maximum consecutive timed wakes with unchanged `guard_active_at` per rolling 24h window before capping the loop. */
export const TIMED_WAKE_WINDOW_MS = 24 * 60 * 60_000;
export const TIMED_WAKE_CAP_FREE = 6;
export const TIMED_WAKE_CAP_PAID_MAC = 6;
export const TIMED_WAKE_CAP_PAID_LINUX = 24;

type TimedWakeGuardRow = {
  instance_id: string;
  provider: string | null;
  guard_active_at: number | null;
  timed_wake_streak: number | null;
  timed_wake_streak_active_at: number | null;
  timed_wake_window_start: number | null;
  timed_wake_last_at: number | null;
  plan: "free" | "paid" | null;
  stripe_status: string | null;
  comp_plan: string | null;
};

function timedWakeLimitsOf(row: Pick<TimedWakeGuardRow, "provider" | "plan" | "stripe_status" | "comp_plan"> | null | undefined): { cooldownMs: number; cap: number } {
  const mac = isMacRow(row);
  const rules = row
    ? accountRules({ plan: row.plan === "paid" ? "paid" : "free", stripe_status: row.stripe_status, comp_plan: row.comp_plan })
    : "free";
  if (rules !== "paid") return { cooldownMs: TIMED_WAKE_COOLDOWN_FREE_MS, cap: TIMED_WAKE_CAP_FREE };
  return mac
    ? { cooldownMs: TIMED_WAKE_COOLDOWN_PAID_MAC_MS, cap: TIMED_WAKE_CAP_PAID_MAC }
    : { cooldownMs: TIMED_WAKE_COOLDOWN_PAID_LINUX_MS, cap: TIMED_WAKE_CAP_PAID_LINUX };
}

export function effectiveTimedWakeStreak(
  row: Pick<TimedWakeGuardRow, "guard_active_at" | "timed_wake_streak" | "timed_wake_streak_active_at" | "timed_wake_window_start"> | null | undefined,
  now: number,
): number {
  if (!row) return 0;
  const streak = row.timed_wake_streak ?? 0;
  if (streak <= 0) return 0;
  if (row.guard_active_at != null && (row.timed_wake_streak_active_at == null || row.guard_active_at > row.timed_wake_streak_active_at)) {
    return 0;
  }
  if (row.timed_wake_window_start != null && now - row.timed_wake_window_start >= TIMED_WAKE_WINDOW_MS) {
    return 0;
  }
  return streak;
}

const WAKE_URL = /^https:\/\/[a-z0-9-]{1,63}\.agent37\.app\/?$/i;

export type CloudWakeEnv = CallerTokenEnv & { DB: D1Database };

export function isCloudWakeRequest(url: URL): boolean {
  return url.pathname.replace(/\/+$/, "") === CLOUD_WAKE_PATH;
}

const json = (body: unknown, status: number): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export async function handleCloudWakeRequest(
  request: Request,
  env: CloudWakeEnv,
  now = Date.now(),
  parsedBody?: Record<string, unknown> | null,
  authenticatedUserId?: string,
): Promise<Response> {
  if (request.method !== "PUT" && request.method !== "DELETE") return json({ error: "method_not_allowed" }, 405);
  let userId = authenticatedUserId;
  if (!userId) {
    const caller = await authenticate(request, env);
    if (!caller.ok) return json({ error: "unauthorized" }, 401);
    const signedOut = await refuseSignedOutMachine(request, caller.userId, env);
    if (signedOut) return signedOut;
    userId = caller.userId;
  }
  // The route reads the body once so the ownership check and this handler
  // share it; a cloned request would tee the stream and can wait on cancel.
  const body = parsedBody !== undefined ? parsedBody : await readBoundedJson(request, 4096);
  const instanceId = typeof body?.instanceId === "string" ? body.instanceId.trim() : "";
  if (!CLOUD_INSTANCE_ID.test(instanceId)) return json({ error: "bad_request" }, 400);

  if (request.method === "DELETE") {
    await env.DB.prepare("delete from cloud_wakes where user_id = ? and instance_id = ?").bind(userId, instanceId).run();
    return json({ ok: true }, 200);
  }

  const url = typeof body?.url === "string" ? body.url.trim() : body?.url == null ? MAC_WAKE_URL : null;
  const at = typeof body?.at === "number" && Number.isFinite(body.at) ? Math.round(body.at) : Number.NaN;
  if (url === null || !Number.isFinite(at) || at < now - 60_000 || at > now + MAX_AHEAD_MS) {
    return json({ error: "bad_request" }, 400);
  }
  // A Mac wakes with no address and a Linux computer only with its own: never the other way round.
  const owned = await env.DB.prepare(`
    select c.instance_id, c.provider, g.guard_active_at, g.timed_wake_streak, g.timed_wake_streak_active_at, g.timed_wake_window_start, g.timed_wake_last_at,
      a.plan, a.stripe_status, a.comp_plan
    from cloud_computers c
    left join cloud_wake_guards g on g.instance_id = c.instance_id
    left join cloud_accounts a on a.user_id = c.user_id
    where c.user_id = ? and c.instance_id = ? and c.deleted_at is null
  `).bind(userId, instanceId).first<TimedWakeGuardRow>();
  const mac = isMacRow(owned);
  if (mac ? url !== MAC_WAKE_URL : !WAKE_URL.test(url)) return json({ error: "bad_request" }, 400);
  // Enforce runaway-loop cap and plan cooldown on PUT so a stuck timer never wakes a box indefinitely.
  // Returning 200 `{ ok: true, capped: true }` lets `cloudKeepAwake` proceed cleanly into sleep without retry-storming.
  if (owned) {
    const { cooldownMs, cap } = timedWakeLimitsOf(owned);
    const leadMs = mac ? CLOUD_MAC_WAKE_LEAD_MS : CLOUD_WAKE_LEAD_MS;
    if (effectiveTimedWakeStreak(owned, now) >= cap) {
      await env.DB.prepare("delete from cloud_wakes where user_id = ? and instance_id = ?").bind(userId, instanceId).run();
      await logTimedWake(env, { user_id: userId, instance_id: instanceId }, "gave_up_capped", now);
      logCloud("cloud.timed_wake_loop_capped", { userId, instanceId, cap, mac });
      return json({ ok: true, capped: true }, 200);
    }
    // Include `leadMs` so `runCloudWakes` (which fires at `wake_at - leadMs`) fires exactly after `cooldownMs`.
    const earliestAt = owned.timed_wake_last_at != null ? owned.timed_wake_last_at + cooldownMs + leadMs : at;
    const clampedAt = Math.min(Math.max(at, earliestAt), now + MAX_AHEAD_MS);
    const saved = await env.DB.prepare(`
      insert into cloud_wakes (user_id, instance_id, wake_url, wake_at, updated_at)
      select ?, ?, ?, ?, ?
      where (select count(*) from cloud_wakes where user_id = ? and instance_id != ?) < ?
      on conflict (user_id, instance_id) do update set wake_url = excluded.wake_url, wake_at = excluded.wake_at, updated_at = excluded.updated_at
    `).bind(userId, instanceId, url, clampedAt, now, userId, instanceId, MAX_PER_ACCOUNT).run();
    if ((saved.meta?.changes ?? 0) !== 1) return json({ error: "too_many" }, 429);
    return json({ ok: true, wakeAt: clampedAt - leadMs }, 200);
  }
  const saved = await env.DB.prepare(`
    insert into cloud_wakes (user_id, instance_id, wake_url, wake_at, updated_at)
    select ?, ?, ?, ?, ?
    where (select count(*) from cloud_wakes where user_id = ? and instance_id != ?) < ?
    on conflict (user_id, instance_id) do update set wake_url = excluded.wake_url, wake_at = excluded.wake_at, updated_at = excluded.updated_at
  `).bind(userId, instanceId, url, at, now, userId, instanceId, MAX_PER_ACCOUNT).run();
  if ((saved.meta?.changes ?? 0) !== 1) return json({ error: "too_many" }, 429);
  return json({ ok: true, wakeAt: at - (mac ? CLOUD_MAC_WAKE_LEAD_MS : CLOUD_WAKE_LEAD_MS) }, 200);
}

/** What the tick did with one timed wake, as the power log keeps it (`timed_wake`). */
export type TimedWakeOutcome = "woke" | "awake" | "gave_up_capped" | "gave_up_unreachable" | "gave_up_refused";

/**
 * What starting a Mac for a timed wake did (`routes.ts` `macTimedWake`): an
 * `EventWakeOutcome`, or `gone` (no such Mac).
 */
export type MacTimedWakeOutcome = EventWakeOutcome | "gone";
export type MacTimedWake = (row: { user_id: string; instance_id: string }, now: number) => Promise<MacTimedWakeOutcome>;

/**
 * How a Mac's timed wake settles, or null to try again next tick. A wake that
 * can pass (`RETRIED_WAKE_OUTCOMES`) is tried each minute until `pastTime`
 * (`GIVE_UP_AFTER_MS` past its time); any other refusal (gone, blocked, out
 * of credits, deleting, the Mac switch off) can't do better on a later tick.
 */
export function macWakeSettlement(outcome: MacTimedWakeOutcome, pastTime: boolean): TimedWakeOutcome | null {
  if (outcome === "woken") return "woke";
  if (outcome === "awake") return "awake";
  if (RETRIED_WAKE_OUTCOMES.has(outcome)) {
    if (!pastTime) return null;
    return outcome === "refused:too_many_awake" ? "gave_up_capped" : "gave_up_unreachable";
  }
  return outcome === "gone" ? "gave_up_unreachable" : "gave_up_refused";
}

/**
 * One `cloud_power_log` row per timed wake the tick settled, so a wake for a
 * scheduled check can be told from the provider's own. `timed_wake` is not a
 * power change (the daily count reads only wake, sleep, stop and start): the
 * tick still logs the wake itself when it sees the computer running. A failed
 * write never holds a wake back.
 */
async function logTimedWake(env: CloudWakeEnv, row: { user_id: string; instance_id: string }, outcome: TimedWakeOutcome, now: number): Promise<void> {
  await env.DB.prepare("insert into cloud_power_log (instance_id, user_id, action, reason, created_at) values (?, ?, 'timed_wake', ?, ?)")
    .bind(row.instance_id, row.user_id, outcome, now).run()
    .catch((error: unknown) => reportCloudFailure("cloud.timed_wake_log_failed", { instanceId: row.instance_id, message: error instanceof Error ? error.message : "unknown" }));
}

/**
 * The minute cron: wakes every machine whose time is within the lead (a Mac's
 * lead is longer), and forgets each once woken. One that doesn't answer is
 * tried each minute until `GIVE_UP_AFTER_MS` past its time.
 *
 * The awake cap holds for timed wakes too, counted as the create and wake
 * routes count it (awake computers and recent reservations,
 * `AWAKE_CAP_COUNT_SQL`): a computer whose account is at it waits for a later
 * tick, and is given up on (reported) once `GIVE_UP_AFTER_MS` passes. Rows of
 * an account at the cap are left out of the read, so they never fill the
 * batch and hold back other accounts' wakes. A computer already awake (one of
 * the caller's own, by its record) takes no slot.
 *
 * A Mac (`wake_url` is `""`) is started through `wakeMac`, which makes the
 * checks of a person's wake (account block, credits, the Mac switch, a delete
 * that holds it). A refusal that can't pass (no credits, blocked, deleted)
 * drops the wake at once; with no `wakeMac` (or no provider key) it waits
 * until it is given up on.
 */
/** Gate checked before pinging a Linux computer's wake URL. `woken`: the check woke it itself, so no ping. */
export type LinuxTimedWakeCheck = (
  row: { user_id: string; instance_id: string },
  now: number,
) => Promise<"ok" | "woken" | "awake" | "gone" | "failed" | `refused:${string}`>;

export async function runCloudWakes(
  env: CloudWakeEnv,
  options: { now?: number; fetchImpl?: typeof fetch; wakeMac?: MacTimedWake; checkLinuxWake?: LinuxTimedWakeCheck } = {},
): Promise<{ woken: number; failed: number }> {
  const now = options.now ?? Date.now();
  const fetchImpl = options.fetchImpl ?? fetch;
  const cutoff = now - PENDING_TIMEOUT_MS;
  const due = await env.DB.prepare(`
    select w.user_id, w.instance_id, w.wake_url, w.wake_at from cloud_wakes w
    where w.wake_at <= ? and (w.wake_url = '' or w.wake_at <= ?)
      and (w.wake_at < ?
        or exists (select 1 from cloud_computers c where c.instance_id = w.instance_id and c.user_id = w.user_id and c.deleted_at is null and c.status in ('running', 'restarting', 'updating'))
        or (select count(*) from cloud_computers c where c.user_id = w.user_id and c.deleted_at is null and ${AWAKE_CAP_COUNT_SQL}) < ?)
    order by w.wake_at limit ?
  `).bind(now + CLOUD_MAC_WAKE_LEAD_MS, now + CLOUD_WAKE_LEAD_MS, now - GIVE_UP_AFTER_MS, cutoff, AWAKE_COMPUTER_CAP, BATCH)
    .all<{ user_id: string; instance_id: string; wake_url: string; wake_at: number }>();
  let woken = 0;
  let failed = 0;
  const rows = due.results ?? [];
  const userIds = [...new Set(rows.map((row) => row.user_id))];
  const counted = userIds.length ? await env.DB.prepare(`
    select user_id, instance_id, status from cloud_computers
    where deleted_at is null and ${AWAKE_CAP_COUNT_SQL} and user_id in (select value from json_each(?))
  `).bind(cutoff, JSON.stringify(userIds)).all<{ user_id: string; instance_id: string; status: string }>() : { results: [] };
  // Awake already, by the account's own record: the wake takes no slot.
  const awakeKey = (userId: string, instanceId: string) => `${userId}\n${instanceId}`;
  const awakeIds = new Set((counted.results ?? []).filter((row) => row.status !== "provisioning").map((row) => awakeKey(row.user_id, row.instance_id)));
  const awakeByUser = new Map<string, number>();
  for (const row of counted.results ?? []) awakeByUser.set(row.user_id, (awakeByUser.get(row.user_id) ?? 0) + 1);
  const givenUp: typeof rows = [];
  const allowed = rows.filter((row) => {
    if (awakeIds.has(awakeKey(row.user_id, row.instance_id))) return true;
    const awake = awakeByUser.get(row.user_id) ?? 0;
    if (awake < AWAKE_COMPUTER_CAP) {
      awakeByUser.set(row.user_id, awake + 1);
      return true;
    }
    if (now - row.wake_at > GIVE_UP_AFTER_MS) {
      reportCloudFailure("cloud.timed_wake_capped", { userId: row.user_id, instanceId: row.instance_id, awake });
      givenUp.push(row);
    } else logCloud("cloud.timed_wake_waits_for_cap", { userId: row.user_id, instanceId: row.instance_id, awake });
    return false;
  });
  // Only the row this tick read: a newer time the machine sent meanwhile stays.
  const settle = async (row: (typeof rows)[number], outcome: TimedWakeOutcome, guard?: TimedWakeGuardRow) => {
    await env.DB.prepare("delete from cloud_wakes where user_id = ? and instance_id = ? and wake_at = ?")
      .bind(row.user_id, row.instance_id, row.wake_at).run();
    if (outcome.startsWith("gave_up")) await clearTimerWakeMark(env, row.instance_id);
    const freeAwake = outcome === "awake" && guard != null && accountRules({
      plan: guard.plan === "paid" ? "paid" : "free",
      stripe_status: guard.stripe_status,
      comp_plan: guard.comp_plan,
    }) !== "paid";
    if (outcome === "woke" || freeAwake) {
      // On Free computers, already-awake `*/5` cron fires also count toward the 24h cap so keeping
      // a VM permanently busy cannot bypass `TIMED_WAKE_CAP_FREE`. Set `timed_wake_last_at` on the
      // 2nd+ consecutive awake fire (always on `woke`) so a single one-off awake fire never triggers cooldown.
      const setLastAt = outcome === "woke" || effectiveTimedWakeStreak(guard, now) >= 1;
      const resetCond = `(g.guard_active_at is not null and (g.timed_wake_streak_active_at is null or g.guard_active_at > g.timed_wake_streak_active_at))
            or g.timed_wake_window_start is null or (? - g.timed_wake_window_start) >= ${TIMED_WAKE_WINDOW_MS}`;
      await env.DB.prepare(`
        insert into cloud_wake_guards (instance_id, timed_wake_streak, timed_wake_streak_active_at, timed_wake_window_start, timed_wake_last_at, updated_at)
        select c.instance_id,
          case when ${resetCond} then 1 else coalesce(g.timed_wake_streak, 0) + 1 end,
          case when ${resetCond} then g.guard_active_at else coalesce(g.timed_wake_streak_active_at, g.guard_active_at) end,
          case when ${resetCond} then ? else g.timed_wake_window_start end,
          case when ? = 1 then ? else g.timed_wake_last_at end, ?
        from cloud_computers c
        left join cloud_wake_guards g on g.instance_id = c.instance_id
        where c.instance_id = ? and c.user_id = ? and c.deleted_at is null
        on conflict (instance_id) do update set
          timed_wake_streak = excluded.timed_wake_streak,
          timed_wake_streak_active_at = excluded.timed_wake_streak_active_at,
          timed_wake_window_start = excluded.timed_wake_window_start,
          timed_wake_last_at = excluded.timed_wake_last_at,
          updated_at = excluded.updated_at
      `).bind(now, now, now, now, setLastAt ? 1 : 0, now, now, row.instance_id, row.user_id).run().catch((error: unknown) => {
        reportCloudFailure("cloud.timed_wake_guard_update_failed", { instanceId: row.instance_id, message: error instanceof Error ? error.message : "unknown" });
      });
    }
    // Logged once the wake is settled: a failed delete leaves it pending, and its next tick logs it.
    await logTimedWake(env, row, outcome, now);
  };
  await Promise.all(givenUp.map((row) => settle(row, "gave_up_capped")));
  failed += givenUp.length;
  const guardIds = [...new Set(allowed.map((row) => row.instance_id))];
  const guardRows = guardIds.length ? (await env.DB.prepare(`
    select c.instance_id, c.provider, g.guard_active_at, g.timed_wake_streak, g.timed_wake_streak_active_at, g.timed_wake_window_start, g.timed_wake_last_at,
      a.plan, a.stripe_status, a.comp_plan
    from cloud_computers c
    left join cloud_wake_guards g on g.instance_id = c.instance_id
    left join cloud_accounts a on a.user_id = c.user_id
    where c.deleted_at is null and c.instance_id in (select value from json_each(?))
  `).bind(JSON.stringify(guardIds)).all<TimedWakeGuardRow>()).results ?? [] : [];
  const guardById = new Map(guardRows.map((entry) => [entry.instance_id, entry]));
  await Promise.all(allowed.map(async (row) => {
    const guard = guardById.get(row.instance_id);
    if (guard) {
      const { cooldownMs, cap } = timedWakeLimitsOf(guard);
      const leadMs = row.wake_url === MAC_WAKE_URL ? CLOUD_MAC_WAKE_LEAD_MS : CLOUD_WAKE_LEAD_MS;
      if (effectiveTimedWakeStreak(guard, now) >= cap) {
        logCloud("cloud.timed_wake_loop_capped", { userId: row.user_id, instanceId: row.instance_id, cap, mac: isMacRow(guard) });
        await settle(row, "gave_up_capped");
        failed += 1;
        return;
      }
      if (guard.timed_wake_last_at != null && now - guard.timed_wake_last_at < cooldownMs) {
        const nextWakeAt = guard.timed_wake_last_at + cooldownMs + leadMs;
        await env.DB.prepare("update cloud_wakes set wake_at = ?, updated_at = ? where user_id = ? and instance_id = ? and wake_at = ?")
          .bind(nextWakeAt, now, row.user_id, row.instance_id, row.wake_at).run().catch((error: unknown) => {
            reportCloudFailure("cloud.timed_wake_defer_failed", { instanceId: row.instance_id, message: error instanceof Error ? error.message : "unknown" });
          });
        return;
      }
    }
    // On Free a timer's wake isn't use: the idle clock is kept from before it (`timerIdle.ts`).
    await noteTimerWake(env, row, now);
    if (row.wake_url === MAC_WAKE_URL) {
      const outcome = await wakeMacRow(row, now, options.wakeMac);
      if (outcome === "woken") woken += 1;
      else if (outcome !== "awake") failed += 1;
      if (outcome.startsWith("refused:")) await clearTimerWakeMark(env, row.instance_id);
      const settlement = macWakeSettlement(outcome, now - row.wake_at > GIVE_UP_AFTER_MS);
      if (settlement === "gave_up_refused" || (settlement === "gave_up_unreachable" && outcome === "gone")) {
        logCloud("cloud.timed_wake_refused", { userId: row.user_id, instanceId: row.instance_id, outcome });
      }
      if (settlement) await settle(row, settlement, guard);
      return;
    }
    // When no live provider checker is configured, fall back to the D1 awake snapshot.
    // When `checkLinuxWake` is provided, always defer to it so a stale D1 `running` row
    // (e.g. a Linux box auto-slept by Agent 37 before the status sweep ran) is checked
    // against the live provider instead of silently deleting the scheduled wake.
    if (!options.checkLinuxWake && awakeIds.has(awakeKey(row.user_id, row.instance_id))) {
      await settle(row, "awake", guard);
      return;
    }
    if (options.checkLinuxWake) {
      const verdict = await options.checkLinuxWake(row, now).catch((error: unknown) => {
        reportCloudFailure("cloud.timed_wake_check_failed", {
          instanceId: row.instance_id,
          message: error instanceof Error ? error.message : "unknown",
        });
        return "failed" as const;
      });
      if (verdict === "awake" || verdict === "woken") {
        if (verdict === "woken") woken += 1;
        await settle(row, verdict === "woken" ? "woke" : "awake", guard);
        return;
      }
      // A refusal reached no computer. One that failed may still have (a late boot): its mark stays until it is given up on.
      if (verdict.startsWith("refused:")) await clearTimerWakeMark(env, row.instance_id);
      if (verdict === "gone") {
        logCloud("cloud.timed_wake_refused", { userId: row.user_id, instanceId: row.instance_id, outcome: verdict });
        await settle(row, "gave_up_unreachable");
        failed += 1;
        return;
      }
      if (verdict !== "ok") {
        const retried = RETRIED_WAKE_OUTCOMES.has(verdict) || verdict === "refused:computer_deleting";
        if (!retried || now - row.wake_at > GIVE_UP_AFTER_MS) {
          logCloud("cloud.timed_wake_refused", { userId: row.user_id, instanceId: row.instance_id, outcome: verdict });
          const settlement: TimedWakeOutcome =
            verdict === "refused:too_many_awake" ? "gave_up_capped"
              : verdict === "failed" ? "gave_up_unreachable"
                : "gave_up_refused";
          await settle(row, settlement);
        }
        failed += 1;
        return;
      }
    }
    let reached = false;
    let outcome: TimedWakeOutcome | null = null;
    if (WAKE_URL.test(row.wake_url)) {
      try {
        // Any answer, a 502 included, means the request reached the machine.
        await fetchImpl(row.wake_url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        reached = true;
      } catch {
        reached = false;
      }
    }
    if (reached) {
      woken += 1;
      // The request wakes it: snapshot the zero-work wake baseline and mark `waking` atomically so
      // fast Linux boots (~7s) that finish work before the next minute cron tick are never counted as zero-work.
      const slept = await env.DB.batch([
        wakeGuardBaselineStatement(
          env,
          row.instance_id,
          now,
          { sql: "c.user_id = ? and c.deleted_at is null and c.status = 'sleeping'", binds: [row.user_id] },
          false,
          true,
        ),
        env.DB.prepare(`
          update cloud_computers set status = 'waking', status_changed_at = ?
          where instance_id = ? and user_id = ? and deleted_at is null and status = 'sleeping'
        `).bind(now, row.instance_id, row.user_id),
      ]).then((results) => (results[1]?.meta?.changes ?? 0) > 0, (error: unknown) => {
        reportCloudFailure("cloud.timed_wake_record_failed", { instanceId: row.instance_id, message: error instanceof Error ? error.message : "unknown" });
        // Unknown: the request reached it, so it is read as woken.
        return true;
      });
      if (slept) logCloud("cloud.timed_wake_recorded", { userId: row.user_id, instanceId: row.instance_id });
      outcome = slept ? "woke" : "awake";
    } else failed += 1;
    const givingUp = !reached && (!WAKE_URL.test(row.wake_url) || now - row.wake_at > GIVE_UP_AFTER_MS);
    if (givingUp) outcome = "gave_up_unreachable";
    if (outcome) await settle(row, outcome, guard);
  }));
  return { woken, failed };
}

/** A Mac's timed wake through `wakeMac`; a throw is a failure the next tick tries again. */
async function wakeMacRow(row: { user_id: string; instance_id: string }, now: number, wakeMac: MacTimedWake | undefined): Promise<MacTimedWakeOutcome> {
  if (!wakeMac) return "failed";
  try {
    return await wakeMac(row, now);
  } catch (error) {
    reportCloudFailure("cloud.timed_wake_mac_failed", { instanceId: row.instance_id, error: error instanceof Error ? error.name : "unknown" });
    return "failed";
  }
}
