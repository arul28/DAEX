/**
 * Credits: one balance for everything ADE Cloud runs.
 *
 * A credit is the old hour renamed: the plan's hours (`includedMilli`), the
 * earned ones and the extra ones keep every number, and a Medium computer
 * still uses one an hour. The ADE Cloud iPhone draws from the same balance
 * at its rate a minute, charged by the second (`phoneChargeMilli`): there is
 * no separate iPhone balance, and extra iPhone time is extra credits, on the
 * extra-hours switch.
 *
 * A phone counts in credits when its row says so (`cloud_phones.credits`,
 * migration 0059): every phone saved since does. Rows from before credits
 * (`credits = 0`) are history only and charge nothing. A phone's credits go
 * into `used_milli` as its provider settles its billed seconds
 * (`phoneCreditStatements` in `phones.ts`), so every rule that reads hours
 * (the limits, extra hours, earned hours, the period's end) counts them.
 *
 * A simulator build on a runner (`cloud_phone_builds`, `phoneBuildMeter.ts`)
 * charges as a phone does: the same rate, by the second it ran. The reads
 * here count it beside the phones.
 */

import { CLOUD_PHONE_EXTENDED_MAX_MINUTES, CLOUD_PHONE_MAX_MINUTES } from "../../../desktop/src/shared/cloudPhone";
import type { CloudUpstreamCredits } from "./contract";
import type { PhoneRow } from "./phones";
import { liveUsedMilli, upstreamCreditsOf, type AccountRow, type CloudEnv, type ComputerRow } from "./store";

/** What a running iPhone uses: one credit (a thousand thousandths) a minute. */
export const PHONE_CREDIT_MILLI_PER_MINUTE = 1000;

/** A credits phone's row, as the balance reads it. */
type CreditPhone = Pick<PhoneRow, "user_id" | "billed_seconds" | "ready_at" | "ended_at" | "provider" | "credited_milli" | "created_at" | "state" | "rate_milli" | "ad_saved_milli" | "ad_rate_milli" | "max_end_at" | "max_seconds"> & { is_build: number };

/**
 * The running credits phones and simulator builds, as one kind of row (the
 * partial index on live phones and the index on open builds keep this a short
 * read). A build runs from when it was first seen running, and never past the
 * time it was granted (`max_seconds`). Callers add their account filter.
 */
const LIVE_CREDIT_PHONES_SQL = `select * from (
  select user_id, billed_seconds, ready_at, ended_at, provider, credited_milli, created_at, state, rate_milli, ad_saved_milli, ad_rate_milli, max_end_at, null as max_seconds, 0 as is_build
    from cloud_phones where state = 'live' and credits = 1
  union all
  select user_id, metered_seconds, run_started_at, ended_at, 'revyl', credited_milli, started_at, 'live', rate_milli, ad_saved_milli, ad_rate_milli, null, reserved_seconds, 1
    from cloud_phone_builds where ended_at is null and credits = 1
) where 1 = 1`;

/** A simulator build's id where a phone's is expected (the ad price, its proofs, a chat's link). */
const BUILD_ID_PREFIX = "build:";
export const buildPhoneId = (buildId: string): string => `${BUILD_ID_PREFIX}${buildId}`;
/** The build an id names (`buildPhoneId`), or null for a phone's. */
export const buildIdOf = (phoneId: string): string | null => (phoneId.startsWith(BUILD_ID_PREFIX) ? phoneId.slice(BUILD_ID_PREFIX.length) : null);

/**
 * The account's phones and its simulator builds, as phones, for the rules of
 * the ad price: either can hold a chat's ad card. `beside_phone_id`: the phone
 * that was up when a build started.
 */
export const PHONES_AND_BUILDS_SQL = `(
  select phone_id, user_id, state, created_at, ready_at, ended_at, credits, rate_milli, ad_mark_at, ad_paid_until, null as beside_phone_id from cloud_phones
  union all
  select '${BUILD_ID_PREFIX}' || id, user_id, case when ended_at is null then 'live' else 'ended' end, started_at, run_started_at, ended_at, credits, rate_milli, ad_mark_at, ad_paid_until, phone_id
    from cloud_phone_builds where kind = 'simulator'
)`;

/**
 * A phone's full rate a minute: its row's (Pricing v3 phones, `adPrice.ts`:
 * 500), or one credit for every phone before. SQL twin: `PHONE_RATE_SQL`.
 */
export const phoneRateOf = (row: Partial<Pick<PhoneRow, "rate_milli">>): number => row.rate_milli ?? PHONE_CREDIT_MILLI_PER_MINUTE;
export const PHONE_RATE_SQL = `coalesce(rate_milli, ${PHONE_CREDIT_MILLI_PER_MINUTE})`;

/** `seconds` at `rateMilli` a minute, in thousandths: by the second, a part thousandth up. */
const bySecond = (seconds: number, rateMilli: number): number => Math.ceil((seconds * rateMilli) / 60);

/**
 * A phone's charge for `seconds`: by the second at its rate (the rate is a
 * minute's), less what its ad minutes took off (Pricing v3, `adPrice.ts`),
 * never below the seconds at the lowest ad rate any was taken off at. Both
 * providers, since 2026-11-29: a phone's time was rounded up to whole minutes
 * before, and a phone charged then keeps that charge (`credited_milli` only
 * grows). SQL twin: `phoneChargeSql`.
 */
function phoneChargeMilli(seconds: number, row: Partial<Pick<PhoneRow, "rate_milli" | "ad_saved_milli" | "ad_rate_milli">>): number {
  const rate = phoneRateOf(row);
  return Math.max(0, bySecond(seconds, rate) - (row.ad_saved_milli ?? 0), bySecond(seconds, Math.min(rate, row.ad_rate_milli ?? rate)));
}

/** `phoneChargeMilli` as SQL on a `cloud_phones` row, for `seconds` (an integer SQL expression, read twice). */
export const phoneChargeSql = (seconds: string): string =>
  `max(0, ((${seconds}) * ${PHONE_RATE_SQL} + 59) / 60 - ad_saved_milli, ((${seconds}) * min(${PHONE_RATE_SQL}, coalesce(ad_rate_milli, ${PHONE_RATE_SQL})) + 59) / 60)`;

/** Default longest time for an unextended phone (2 hours); an extended phone uses its explicit `max_end_at` capped at 8 hours. */
const PHONE_MAX_SECONDS = CLOUD_PHONE_MAX_MINUTES * 60;
const PHONE_EXTENDED_MAX_SECONDS = CLOUD_PHONE_EXTENDED_MAX_MINUTES * 60;

/** A credits phone's row, as its charge reads it. */
type ChargedPhone = Pick<PhoneRow, "billed_seconds" | "ready_at" | "state"> & Partial<Pick<PhoneRow, "provider" | "ended_at" | "rate_milli" | "ad_saved_milli" | "ad_rate_milli" | "max_end_at" | "max_seconds">>;

/** `now` as an integer for SQL text (a clock reading, never input). */
function sqlMs(now: number): string {
  const at = Math.trunc(now);
  if (!Number.isSafeInteger(at)) throw new Error("A phone's charge needs a whole-number time.");
  return String(at);
}

/**
 * The seconds a phone's provider billed, as the charge counts them. Revyl
 * bills the second. NoMac rounds its `billed_seconds` up to whole minutes
 * (one at least, migration 0048), so a NoMac phone counts its own time from
 * ready to its end (NoMac's times, or now while it runs), whole seconds up,
 * never more than NoMac billed: a clock skew only goes the person's way. A
 * NoMac phone that never got ready counts none (the person got nothing;
 * DAEX pays NoMac's minute). SQL twin: `phoneBilledSecondsSql`.
 */
export function phoneBilledSeconds(row: ChargedPhone, now: number): number {
  if (row.provider === "revyl") return row.billed_seconds;
  if (row.ready_at == null) return 0;
  return Math.min(row.billed_seconds, Math.ceil(Math.max(0, (row.ended_at ?? now) - row.ready_at) / 1000));
}

/** `phoneBilledSeconds` as SQL on a `cloud_phones` row, at `now`. */
export const phoneBilledSecondsSql = (now: number): string =>
  `(case when provider = 'revyl' then billed_seconds when ready_at is null then 0
    else min(billed_seconds, (max(0, coalesce(ended_at, ${sqlMs(now)}) - ready_at) + 999) / 1000) end)`;

/**
 * A credits phone's seconds so far: its billed seconds (`phoneBilledSeconds`),
 * or while it runs its time so far (whole seconds, up; never past one phone's
 * longest, nor a build's granted time), whichever is more. SQL twins:
 * `phoneSecondsSql`, and `buildCreditMilliAtSql` for a build.
 */
export function phoneSeconds(row: ChargedPhone, now: number): number {
  const capSeconds = row.max_seconds != null ? row.max_seconds : row.max_end_at != null && row.ready_at != null
    ? Math.min(PHONE_EXTENDED_MAX_SECONDS, Math.max(PHONE_MAX_SECONDS, Math.ceil(Math.max(0, row.max_end_at - row.ready_at) / 1000)))
    : PHONE_MAX_SECONDS;
  const running = row.state === "live" && row.ready_at != null
    ? Math.min(capSeconds, Math.ceil(Math.max(0, now - row.ready_at) / 1000))
    : 0;
  return Math.max(phoneBilledSeconds(row, now), running);
}

const phoneSecondsSql = (now: number): string => `max(${phoneBilledSecondsSql(now)},
  case when state = 'live' and ready_at is not null then min(
    case when max_end_at is not null then min(${PHONE_EXTENDED_MAX_SECONDS}, max(${PHONE_MAX_SECONDS}, (max(0, max_end_at - ready_at) + 999) / 1000)) else ${PHONE_MAX_SECONDS} end,
    (max(0, ${sqlMs(now)} - ready_at) + 999) / 1000
  ) else 0 end)`;

/**
 * Charged seconds as the minutes a person reads, in the fields new since the
 * charge went by the second (`chatUse.minutes`): one decimal, down to the
 * tenth (never more than was charged: 87 s is 1.4), and at least 0.1 for any
 * time at all. Every minutes count the server shows for a phone comes from the
 * seconds its charge counts (`phoneSeconds`), never a count of its own.
 */
export const shownPhoneMinutes = (seconds: number): number => (seconds > 0 ? Math.max(0.1, Math.floor(seconds / 6) / 10) : 0);

/**
 * Charged seconds as whole minutes, for the fields apps already decode as
 * integers (`minutes.used`, `minutes.included`, `recent[].minutes`: the iPhone
 * app's `Minutes` is `Int`): down to the minute, at least 1 for any time at
 * all. The exact seconds go beside them (`usedSeconds`, `recent[].seconds`).
 */
export const wholePhoneMinutes = (seconds: number): number => (seconds > 0 ? Math.max(1, Math.floor(seconds / 60)) : 0);

/** A credits phone's use so far (thousandths): its seconds so far (`phoneSeconds`) at its rate. */
export function phoneCreditMilliOf(row: ChargedPhone, now: number): number {
  return phoneChargeMilli(phoneSeconds(row, now), row);
}

/**
 * Per account: what its running credits phones used that isn't in
 * `used_milli` yet (their time past `credited_milli`). Only phones of the
 * account's current period: one from before the turn was settled into that
 * period (`startFreshPeriod`) and stops. A build runs on, and what the turn
 * didn't charge counts in the new period. An account with a running credits phone is in
 * the map even at 0.
 */
function unsettledOf(rows: readonly CreditPhone[], accounts: readonly Pick<AccountRow, "user_id" | "period_start">[], now: number): Map<string, number> {
  const starts = new Map(accounts.map((account) => [account.user_id, account.period_start]));
  const unsettled = new Map<string, number>();
  for (const row of rows) {
    const start = starts.get(row.user_id);
    if (start == null || (row.created_at < start && !row.is_build)) continue;
    unsettled.set(row.user_id, (unsettled.get(row.user_id) ?? 0) + Math.max(0, phoneCreditMilliOf(row, now) - row.credited_milli));
  }
  return unsettled;
}

/**
 * The running credits phones' unsettled use, per account: every rule that
 * reads the balance (`liveUsedMilli`) adds it, so a computer can't spend
 * credits a phone already used before its provider bills them.
 */
export async function unsettledPhoneMilliByUser(env: Pick<CloudEnv, "DB">, accounts: readonly Pick<AccountRow, "user_id" | "period_start">[], now: number): Promise<Map<string, number>> {
  if (accounts.length === 0) return new Map();
  const rows = await env.DB.prepare(`${LIVE_CREDIT_PHONES_SQL} and user_id in (select value from json_each(?))`)
    .bind(JSON.stringify(accounts.map((account) => account.user_id))).all<CreditPhone>();
  return unsettledOf(rows.results ?? [], accounts, now);
}

/**
 * The account's hours used now: `used_milli`, the computers' running
 * stretches and its running credits phones' unsettled use, all from one read
 * (`accountWithUnsettledPhones`), so a computer's or a phone's save between
 * two reads is counted once. `account` is the caller's (already loaded and
 * rolled), used only if its row is gone.
 */
export async function liveUsedWithPhones(env: Pick<CloudEnv, "DB">, account: AccountRow, now: number): Promise<number> {
  return (await accountWithUnsettledPhones(env, account.user_id, now)).liveUsedMilli ?? liveUsedMilli(account, [], now);
}

/** One account's `unsettledPhoneMilliByUser`. */
export async function unsettledPhoneMilli(env: Pick<CloudEnv, "DB">, account: Pick<AccountRow, "user_id" | "period_start">, now: number): Promise<number> {
  return (await unsettledPhoneMilliByUser(env, [account], now)).get(account.user_id) ?? 0;
}

/** Number of D1 statements returned by `accountSnapshotStatements`. */
export const ACCOUNT_SNAPSHOT_STATEMENT_COUNT = 6;

/** One account's settled Upstream free credits for its current period, as a statement for the caller's batch. */
export function upstreamCreditsRead(db: CloudEnv["DB"], userId: string): D1PreparedStatement {
  return db.prepare("select period_start, used_milli from cloud_upstream_credits where user_id = ? and period_start = (select period_start from cloud_accounts where user_id = ?)").bind(userId, userId);
}

/** Extracts `upstream_used_milli` for `account.period_start` from the result of `upstreamCreditsRead`. */
export function upstreamUsedMilliOfRead(read: D1Result | undefined, account: Pick<AccountRow, "period_start">): number {
  const row = (read?.results?.[0] as { period_start: number; used_milli: number } | undefined) ?? null;
  return row && row.period_start === account.period_start ? row.used_milli : 0;
}

/** The 6 atomic statements behind `accountWithUnsettledPhones` (also reused by `GET /cloud/bootstrap`). */
export function accountSnapshotStatements(db: CloudEnv["DB"], userId: string): [
  D1PreparedStatement,
  D1PreparedStatement,
  D1PreparedStatement,
  D1PreparedStatement,
  D1PreparedStatement,
  D1PreparedStatement,
] {
  return [
    db.prepare("select * from cloud_accounts where user_id = ?").bind(userId),
    db.prepare("select * from cloud_computers where user_id = ? and deleted_at is null").bind(userId),
    liveCreditPhonesRead(db, userId),
    upstreamCreditsRead(db, userId),
    db.prepare(`
      select launch_id from cloud_upstream_tasks where user_id = ?
        and launch_id in (
          select lane_id from cloud_computers where user_id = ? and deleted_at is null and lane_id is not null
          union
          select request_id from cloud_computers where user_id = ? and deleted_at is null and request_id is not null
        )
    `).bind(userId, userId, userId),
    // Live DAEX Cloud Verify credit reservations/unbilled usage share the account's credit balance.
    db.prepare(`
      select coalesce(sum(max(0, reserved_milli - billed_milli)), 0) as reserved
      from cloud_verify_runs
      where user_id = ? and status in ('queued', 'running') and reserved_milli > 0
    `).bind(userId),
  ];
}

/** Parse the 6 results returned by `accountSnapshotStatements` into `{ account, computers, liveUsedMilli, liveVerifyReservedMilli, upstreamCredits }`. */
export function parseAccountSnapshot(
  results: readonly (D1Result | undefined)[],
  now: number,
): { account: AccountRow | null; computers: ComputerRow[]; liveUsedMilli: number | null; liveVerifyReservedMilli: number; upstreamCredits: CloudUpstreamCredits | null } {
  const [accounts, computers, phones, upstreamCreditsRes, upstreamTasksRes, verifyRes] = results;
  const account = (accounts?.results?.[0] as AccountRow | undefined) ?? null;
  const computerRows = (computers?.results ?? []) as ComputerRow[];
  const upstreamIds = new Set(((upstreamTasksRes?.results ?? []) as Array<{ launch_id: string }>).map((row) => row.launch_id));
  for (const computer of computerRows) {
    computer.upstream = Boolean(
      (computer.lane_id && upstreamIds.has(computer.lane_id))
      || (computer.request_id && upstreamIds.has(computer.request_id)),
    );
  }
  const verifyRow = (verifyRes?.results?.[0] as { reserved?: number } | undefined) ?? null;
  const liveVerifyReservedMilli = Math.max(0, verifyRow?.reserved ?? 0);
  if (!account) return { account: null, computers: computerRows, liveUsedMilli: null, liveVerifyReservedMilli, upstreamCredits: null };
  account.upstream_used_milli = upstreamUsedMilliOfRead(upstreamCreditsRes, account);
  return {
    account,
    computers: computerRows,
    liveUsedMilli: liveUsedMilli(account, computerRows, now) + unsettledPhoneMilliOfRead(phones, account, now) + liveVerifyReservedMilli,
    liveVerifyReservedMilli,
    upstreamCredits: upstreamCreditsOf(account, computerRows, now),
  };
}

/**
 * The account row, its computers and its running credits phones from one
 * read, and the hours used now from them (`liveUsedMilli` plus the phones'
 * unsettled use and live Cloud Verify reservations). A computer's or phone's save between separate reads would
 * count its time twice: once in `used_milli`, once as running or unsettled.
 * Null `liveUsedMilli` when the account row is gone.
 */
export async function accountWithUnsettledPhones(
  env: Pick<CloudEnv, "DB">,
  userId: string,
  now: number,
): Promise<{ account: AccountRow | null; computers: ComputerRow[]; liveUsedMilli: number | null; liveVerifyReservedMilli: number; upstreamCredits: CloudUpstreamCredits | null }> {
  return parseAccountSnapshot(await env.DB.batch(accountSnapshotStatements(env.DB, userId)), now);
}

/** One account's running credits phones, as a statement for the caller's own batch (read with `unsettledPhoneMilliOfRead`). */
export function liveCreditPhonesRead(db: CloudEnv["DB"], userId: string): D1PreparedStatement {
  return db.prepare(`${LIVE_CREDIT_PHONES_SQL} and user_id = ?`).bind(userId);
}

/** The account's unsettled phone use from the result of its `liveCreditPhonesRead`. */
export function unsettledPhoneMilliOfRead(read: D1Result | undefined, account: Pick<AccountRow, "user_id" | "period_start">, now: number): number {
  return unsettledOf((read?.results ?? []) as CreditPhone[], [account], now).get(account.user_id) ?? 0;
}

/** `phoneCreditMilliOf` in SQL on a credits phone's row at `now`, for the period's turn (`startFreshPeriod`). */
export const phoneCreditMilliAtSql = (now: number): string => phoneChargeSql(phoneSecondsSql(now));

/** `phoneCreditMilliAtSql` for an open simulator build's row (`cloud_phone_builds`). */
export const buildCreditMilliAtSql = (now: number): string => phoneChargeSql(`max(metered_seconds,
  case when run_started_at is null then 0 else min(reserved_seconds, (max(0, ${sqlMs(now)} - run_started_at) + 999) / 1000) end)`);
