/**
 * What the account's cloud iPhone builds on a runner use (`cloud_phone_builds`,
 * migration 0170), in one place: the credits they charge, the allowance they
 * draw on and what they cost DAEX.
 *
 * - `simulator` (`build.start`) uses credits at the live phone's price, by the
 *   second it ran. Waiting for a runner is free.
 * - `release` and `unsigned_ipa` use no credits: they share one monthly
 *   allowance of their own (`standaloneAllowance`).
 *
 * Three counts of seconds never stand in for each other: `reserved_seconds`
 * is the time a start was granted, `metered_seconds` the run time Revyl
 * confirmed (what credits charge) and `seconds` what an ended build cost
 * DAEX. A row from before the migration has no `kind`: it charges nothing.
 *
 * A build reads as a phone to every rule that counts phones
 * (`buildAsPhone`, `PHONES_AND_BUILDS_SQL`), under the id `build:<its id>`.
 */

import { settlePhoneAtEnd, syncAccountPhonePrices } from "./adPrice";
import { buildPhoneId, phoneChargeSql, phoneRateOf } from "./credits";
import { deletedAccountKey } from "./deletedAccount";
import type { GravityEnv } from "./gravity";
import { CLOUD_PHONE_RUNNER_BUILD_MAX_SECONDS } from "./contract";
import type { PhoneRow } from "./phones";
import { spendStatements, type CloudEnv } from "./store";
import { evaluateUnverifiedSpendBackstop } from "./unverifiedBackstop";

/** What a build is for: a Simulator app (credits), a TestFlight release or an install link's `.ipa` (the monthly allowance). */
export type PhoneBuildKind = "simulator" | "release" | "unsigned_ipa";

/** What Revyl charges a second, for a phone and for a runner. */
export const REVYL_MICROS_PER_SECOND = 1_000;
/** No build starts with less time than this: it could not finish, and its seconds would be spent for nothing. */
export const BUILD_MIN_SECONDS = 60;
/** A running build's confirmed time is written at most this often from status reads; the minute tick and its end write the rest. */
const METER_STEP_SECONDS = 30;
const DAY_MS = 86_400_000;

export type PhoneBuildRow = {
  id: string;
  user_id: string;
  provider: string;
  job: string | null;
  started_at: number;
  ended_at: number | null;
  status: string | null;
  seconds: number;
  phone_id: string | null;
  secret_ref: string | null;
  kind: PhoneBuildKind | null;
  free: number | null;
  credits: number;
  rate_milli: number | null;
  credited_milli: number;
  ad_saved_milli: number;
  ad_rate_milli: number | null;
  ad_mark_at: number | null;
  ad_paid_until: number | null;
  reserved_seconds: number;
  metered_seconds: number;
  run_started_at: number | null;
  slot: string | null;
  chat_id: string | null;
  /** The end it gave each of `phone_cap_phones` live phones under the person's daily cap (`claimBuild`). */
  phone_cap_at: number | null;
  phone_cap_phones: number | null;
  /** What a simulator build is recorded as when it works (`phoneBuildCache.ts`, migration 0171). `cache_key` is null once it is, and for a build that is never kept. */
  cache_key: string | null;
  source_fingerprint: string | null;
  native_fingerprint: string | null;
  cache_configuration: string | null;
  cache_image: string | null;
  recipe_version: number | null;
};

const secondsSince = (from: number, now: number): number => Math.ceil(Math.max(0, now - from) / 1000);

/** The most seconds a build may count: what it was granted, or a build's longest for a row that says nothing. */
const grantedSeconds = (row: Pick<PhoneBuildRow, "reserved_seconds">): number =>
  row.reserved_seconds > 0 ? Math.min(CLOUD_PHONE_RUNNER_BUILD_MAX_SECONDS, row.reserved_seconds) : CLOUD_PHONE_RUNNER_BUILD_MAX_SECONDS;

/** A build's run time so far: what Revyl confirmed, or the time since it was first seen running, whichever is more. */
function runSecondsSoFar(row: Pick<PhoneBuildRow, "metered_seconds" | "run_started_at" | "reserved_seconds" | "ended_at">, now: number): number {
  const running = row.ended_at == null && row.run_started_at != null ? secondsSince(row.run_started_at, now) : 0;
  return Math.min(grantedSeconds(row), Math.max(row.metered_seconds, running));
}

/* ---- A build as a phone, for the rules that count phones ---- */

/** A simulator build as a phone's row, so use, today's minutes and credits count it by the same code. Its own slot keeps it off the phones'. */
export function buildAsPhone(row: PhoneBuildRow, now: number): PhoneRow {
  const live = row.ended_at == null;
  return {
    phone_id: buildPhoneId(row.id),
    user_id: row.user_id,
    device: null,
    state: live ? "live" : "ended",
    created_at: row.started_at,
    ready_at: row.run_started_at,
    ended_at: row.ended_at,
    billed_seconds: row.metered_seconds,
    cost_micros: 0,
    end_reason: row.status,
    free: row.free ?? 0,
    // What it may still run: the rest of what it was granted.
    stop_at: live ? now + Math.max(0, grantedSeconds(row) - runSecondsSoFar(row, now)) * 1000 : null,
    updated_at: row.ended_at ?? now,
    provider: "revyl",
    provider_ref: null,
    credits: row.credits,
    credited_milli: row.credited_milli,
    rate_milli: row.rate_milli,
    ad_saved_milli: row.ad_saved_milli,
    ad_rate_milli: row.ad_rate_milli,
    ad_mark_at: row.ad_mark_at,
    ad_paid_until: row.ad_paid_until,
    slot: buildPhoneId(row.id),
    max_seconds: grantedSeconds(row),
  };
}

/** The account's simulator builds since `since`, newest first, as a statement for the caller's batch. */
export const simulatorBuildsRead = (db: CloudEnv["DB"], userId: string, since: number): D1PreparedStatement =>
  db.prepare("select * from cloud_phone_builds where user_id = ? and kind = 'simulator' and started_at >= ? order by started_at desc").bind(userId, since);

/** A period's simulator builds as phones (`buildAsPhone`), to count beside `periodPhones`. */
export async function periodBuildPhones(env: Pick<CloudEnv, "DB">, userId: string, since: number, now: number): Promise<PhoneRow[]> {
  const rows = await simulatorBuildsRead(env.DB, userId, since).all<PhoneBuildRow>();
  return (rows.results ?? []).map((row) => buildAsPhone(row, now));
}

/**
 * The credits running builds may still use of the time they were granted
 * (thousandths): held back from a phone's start, its extension and its stop
 * time, so both never spend the same credits.
 */
export function buildHoldMilli(rows: readonly Pick<PhoneBuildRow, "credits" | "rate_milli" | "metered_seconds" | "run_started_at" | "reserved_seconds" | "ended_at">[], now: number): number {
  return rows.reduce((sum, row) => row.ended_at != null || row.credits !== 1 ? sum
    : sum + Math.ceil(((grantedSeconds(row) - runSecondsSoFar(row, now)) * phoneRateOf(row)) / 60), 0);
}

/** The account's open simulator builds (one at a time), for `buildHoldMilli`. */
export const openBuildsRead = (db: CloudEnv["DB"], userId: string): D1PreparedStatement =>
  db.prepare("select * from cloud_phone_builds where user_id = ? and ended_at is null and credits = 1").bind(userId);

/**
 * Gives the live phones the part of the daily cap a build held and didn't use
 * (`phone_cap_at`): all of it when it never ran. `ended` keeps it to the write
 * that ended the build. A phone whose end moved since (an extension) keeps that end.
 */
export const releasePhoneCap = (db: CloudEnv["DB"], id: string, ended: number | null): D1PreparedStatement =>
  db.prepare(`update cloud_phones set requested_stop_at = requested_stop_at + (
      select max(0, b.reserved_seconds - b.metered_seconds) * 1000 / max(1, coalesce(b.phone_cap_phones, 1)) from cloud_phone_builds b where b.id = ?1)
    where state = 'live' and credits = 1 and exists (select 1 from cloud_phone_builds b
      where b.id = ?1 and b.user_id = cloud_phones.user_id and b.phone_cap_at = cloud_phones.requested_stop_at and b.ended_at is ?2)`).bind(id, ended);

/* ---- Settling ---- */

/** Revyl's words for a build still waiting for a runner. Any other word, before its end, is one that runs. */
const NOT_RUNNING_YET = new Set(["", "queued", "pending", "waiting", "created", "scheduled", "unknown"]);

/** Revyl's own count of a build's run time in seconds, or null when it gave none. A null or a missing one is never a zero. */
function confirmedSeconds(status: Record<string, unknown> | null): number | null {
  const ms = status?.duration_ms;
  return typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? Math.ceil(ms / 1000) : null;
}

/** How a build ended: `gone` (Revyl has no such build) and `lapsed` say nothing about its time, so credits charge only what was confirmed. */
export type PhoneBuildOutcome = { outcome: string; costSeconds: number };

/** The seconds an ended build charges credits for: never more than it was granted, nor than the time since its claim. */
function chargedSecondsAtEnd(row: PhoneBuildRow, status: Record<string, unknown> | null, outcome: string, now: number): number {
  const most = Math.min(grantedSeconds(row), secondsSince(row.started_at, now));
  const confirmed = confirmedSeconds(status);
  if (confirmed != null) return Math.min(most, Math.max(row.metered_seconds, confirmed));
  if (outcome === "gone" || outcome === "lapsed" || outcome === "refused" || outcome === "reused") return row.metered_seconds;
  if (row.run_started_at != null) return Math.min(most, Math.max(row.metered_seconds, secondsSince(row.run_started_at, now)));
  // Never seen running, and Revyl names no time: how much of it was the wait for a runner, which is free, nobody knows.
  return row.metered_seconds;
}

type SpendRow = Pick<PhoneBuildRow, "started_at" | "ended_at" | "seconds" | "metered_seconds" | "run_started_at" | "reserved_seconds">;

/** What a build cost DAEX in seconds so far, and from when. */
function costSpan(row: SpendRow, now: number): { from: number; seconds: number } {
  const seconds = row.ended_at != null ? row.seconds : runSecondsSoFar(row, now);
  // Its cost never reaches past its end (or now): a cost counted from the claim begins before the run was first seen.
  return { from: Math.min(row.run_started_at ?? row.started_at, (row.ended_at ?? now) - seconds * 1000), seconds };
}

const utcDay = (at: number): string => new Date(at).toISOString().slice(0, 10);

/** What builds cost on each UTC day (micro-dollars): one that ran past midnight counts on both. */
export function buildDayMicros(rows: readonly SpendRow[], now: number): Map<string, number> {
  const days = new Map<string, number>();
  for (const row of rows) {
    const { from, seconds } = costSpan(row, now);
    const end = from + seconds * 1000;
    for (let at = from; at < end;) {
      const next = Math.min(end, (Math.floor(at / DAY_MS) + 1) * DAY_MS);
      const day = utcDay(at);
      days.set(day, (days.get(day) ?? 0) + Math.round(((next - at) / 1000) * REVYL_MICROS_PER_SECOND));
      at = next;
    }
  }
  return days;
}

/**
 * The account's builds on an unverified account's count (`spendStatements`),
 * as they run: what each day's builds cost so far, on the meter Revyl's own
 * daily bill is written to later (`recordRevylDayCosts`, `workspace:<day>`).
 * That meter only ever adds what is above it, so nothing counts twice.
 */
async function buildSpendStatements(env: CloudEnv, row: PhoneBuildRow, now: number): Promise<D1PreparedStatement[]> {
  if (row.kind == null) return [];
  const mine = buildDayMicros([row], now);
  if (!mine.size) return [];
  const firstDay = Date.parse(`${[...mine.keys()].sort()[0]}T00:00:00Z`);
  // A build holds its claim two hours at most, so one that began before the day can still count on it.
  const others = (await env.DB.prepare("select * from cloud_phone_builds where user_id = ? and kind is not null and id <> ? and started_at >= ?")
    .bind(row.user_id, row.id, firstDay - 3 * 60 * 60_000).all<PhoneBuildRow>()).results ?? [];
  const all = buildDayMicros([...others, row], now);
  // The person's id, and its hash once the account is deleted (as `savePhone`).
  const ids = [...new Set([row.user_id, await deletedAccountKey(row.user_id)])];
  return [...mine.keys()].flatMap((day) => ids.flatMap((id) => spendStatements(env, id, "revyl", all.get(day) ?? 0, now, `workspace:${day}`)));
}

/**
 * The one write that moves a build's meter: its confirmed seconds, its end
 * when it ended, the credits those seconds add past what was charged already
 * and its cost on the unverified count, in one batch. Safe to repeat and to
 * race: the seconds and the charge only grow, and only one write ends it.
 * A build that runs through a period's turn was charged its time so far by the
 * turn (`startFreshPeriod`); the rest counts in the new period, since it runs
 * on. Answers whether it ended here.
 */
async function writeMeter(env: CloudEnv, row: PhoneBuildRow, next: { metered: number; runStartedAt: number | null; end: PhoneBuildOutcome | null }, now: number): Promise<boolean> {
  const { end } = next;
  const after: PhoneBuildRow = {
    ...row,
    metered_seconds: next.metered,
    run_started_at: row.run_started_at ?? next.runStartedAt,
    ...(end ? { ended_at: now, seconds: end.costSeconds } : {}),
  };
  const charge = phoneChargeSql("metered_seconds");
  const added = `(select max(0, ${charge} - credited_milli) from cloud_phone_builds where id = ? and credits = 1)`;
  const spend = await buildSpendStatements(env, after, now);
  const [saved, , , ...rest] = await env.DB.batch([
    env.DB.prepare(`update cloud_phone_builds set metered_seconds = max(metered_seconds, ?), run_started_at = coalesce(run_started_at, ?)
        ${end ? ", ended_at = ?, status = ?, seconds = ?" : ""} where id = ? and ended_at is null`)
      .bind(next.metered, next.runStartedAt, ...(end ? [now, end.outcome, end.costSeconds] : []), row.id),
    env.DB.prepare(`update cloud_accounts set used_milli = used_milli + ${added}, updated_at = ? where user_id = ? and coalesce(${added}, 0) > 0`)
      .bind(row.id, now, row.user_id, row.id),
    env.DB.prepare(`update cloud_phone_builds set credited_milli = ${charge} where id = ? and credits = 1 and credited_milli < ${charge}`).bind(row.id),
    ...(end ? [env.DB.prepare("update cloud_accounts set phone_allowance_gen = phone_allowance_gen + 1 where user_id = ? and exists (select 1 from cloud_phone_builds where id = ? and ended_at = ?)").bind(row.user_id, row.id, now), releasePhoneCap(env.DB, row.id, now)] : []),
    ...spend,
  ]);
  if (rest.slice(end ? 2 : 0).some((result) => (result.meta?.changes ?? 0) > 0)) await evaluateUnverifiedSpendBackstop(env, now);
  return end != null && (saved?.meta?.changes ?? 0) === 1;
}

/** A build Revyl says still waits or runs: its run's start and confirmed seconds are kept, in few writes (a client asks every second). */
export async function meterRunningBuild(env: CloudEnv, row: PhoneBuildRow, status: Record<string, unknown> | null, now: number): Promise<void> {
  if (row.ended_at != null || row.kind == null) return;
  const confirmed = confirmedSeconds(status) ?? 0;
  const metered = Math.min(grantedSeconds(row), secondsSince(row.started_at, now), Math.max(row.metered_seconds, confirmed));
  const runs = confirmed > 0 || !NOT_RUNNING_YET.has(String(status?.status ?? "").toLowerCase());
  const began = runs && row.run_started_at == null;
  if (!began && metered - row.metered_seconds < METER_STEP_SECONDS) return;
  // First seen running: its price is set before any of its seconds are charged, so its ad minutes count from here.
  await writeMeter(env, row, { metered: began ? row.metered_seconds : metered, runStartedAt: runs ? Math.max(row.started_at, now - confirmed * 1000) : null, end: null }, now);
  if (began && row.credits === 1) await syncAccountPhonePrices(env as GravityEnv, row.user_id, now);
}

/** The minute tick's part for a build nobody asks about: its cost so far on the unverified count, from the time it was seen running. */
export async function meterBuildInTick(env: CloudEnv, row: PhoneBuildRow, status: Record<string, unknown> | null, now: number): Promise<void> {
  await meterRunningBuild(env, row, status, now);
  if (row.ended_at != null || row.kind == null || row.run_started_at == null) return;
  const spend = await buildSpendStatements(env, row, now);
  if (!spend.length) return;
  const results = await env.DB.batch(spend);
  if (results.some((result) => (result.meta?.changes ?? 0) > 0)) await evaluateUnverifiedSpendBackstop(env, now);
}

/** A build's end: its last ad minutes first, then its final charge. Answers whether it ended here (false: another read ended it). */
export async function settleBuildAtEnd(env: CloudEnv, row: PhoneBuildRow, status: Record<string, unknown> | null, end: PhoneBuildOutcome, now: number): Promise<boolean> {
  const metered = row.kind == null ? row.metered_seconds : chargedSecondsAtEnd(row, status, end.outcome, now);
  if (row.credits === 1 && metered > 0) await settlePhoneAtEnd(env as GravityEnv, buildPhoneId(row.id), now);
  return writeMeter(env, row, { metered, runStartedAt: metered > 0 ? now - metered * 1000 : null, end }, now);
}

/* ---- The monthly allowance of install links and TestFlight builds ---- */

/**
 * What the period's install links and TestFlight builds cost DAEX, and what
 * an open one may still cost. Simulator builds and phones are never in it. A
 * row from before the migration is in it only when it holds a release's key.
 */
export async function standaloneAllowance(env: Pick<CloudEnv, "DB">, userId: string, periodStart: number, now: number, limitMicros: number): Promise<{ spentMicros: number; reservedMicros: number; seconds: number }> {
  const rows = (await env.DB.prepare(`select * from cloud_phone_builds where user_id = ? and started_at >= ?
      and (kind in ('release', 'unsigned_ipa') or (kind is null and secret_ref is not null))`)
    .bind(userId, periodStart).all<PhoneBuildRow>()).results ?? [];
  let spent = 0;
  let reserved = 0;
  for (const row of rows) {
    if (row.ended_at != null) {
      spent += row.seconds;
      continue;
    }
    // A row that never named its reservation (from before the migration) kept it in `seconds`.
    const granted = row.reserved_seconds > 0 ? grantedSeconds(row) : Math.min(CLOUD_PHONE_RUNNER_BUILD_MAX_SECONDS, row.seconds || CLOUD_PHONE_RUNNER_BUILD_MAX_SECONDS);
    const ran = Math.min(granted, runSecondsSoFar(row, now));
    spent += ran;
    reserved += granted - ran;
  }
  const spentMicros = spent * REVYL_MICROS_PER_SECOND;
  const reservedMicros = reserved * REVYL_MICROS_PER_SECOND;
  return { spentMicros, reservedMicros, seconds: Math.max(0, Math.floor((limitMicros - spentMicros - reservedMicros) / REVYL_MICROS_PER_SECOND)) };
}

/**
 * What this month's builds cost that Revyl's daily bill (`cloud_revyl_days`)
 * doesn't show yet: today's, a running one's, and a day not read so far. For
 * the monthly cost estimate, so the owner's free-use cap sees them at once.
 */
export async function unbilledBuildMicros(env: Pick<CloudEnv, "DB">, monthStart: number, now: number): Promise<{ micros: number; freeMicros: number }> {
  const [builds, billed] = await env.DB.batch([
    env.DB.prepare(`select user_id, free, started_at, ended_at, seconds, metered_seconds, run_started_at, reserved_seconds from cloud_phone_builds
      where kind is not null and started_at >= ? order by started_at`).bind(monthStart - 3 * 60 * 60_000),
    env.DB.prepare("select user_id, day, cost_micros from cloud_revyl_days where day >= ?").bind(utcDay(monthStart)),
  ]);
  const billedBy = new Map(((billed?.results ?? []) as Array<{ user_id: string; day: string; cost_micros: number }>).map((row) => [`${row.user_id} ${row.day}`, row.cost_micros]));
  const byDay = new Map<string, { micros: number; free: boolean }>();
  for (const row of (builds?.results ?? []) as PhoneBuildRow[]) {
    for (const [day, micros] of buildDayMicros([row], now)) {
      if (day < utcDay(monthStart)) continue;
      const key = `${row.user_id} ${day}`;
      const sum = byDay.get(key) ?? { micros: 0, free: false };
      byDay.set(key, { micros: sum.micros + micros, free: sum.free || row.free === 1 });
    }
  }
  let micros = 0;
  let freeMicros = 0;
  for (const [key, day] of byDay) {
    const more = Math.max(0, day.micros - (billedBy.get(key) ?? 0));
    micros += more;
    if (day.free) freeMicros += more;
  }
  return { micros, freeMicros };
}
