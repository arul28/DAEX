import {
  evaluateUnverifiedSpendBackstop,
  freeAccountLimits,
  freeAccountLimitsStatement,
  parseFreeAccountLimitsRow,
  spendStatements,
  type FreeAccountLimitsRow,
} from "./unverifiedBackstop";
import { ALL, type GravityEnv } from "./gravity";
import { captureFreeModelsBar, type CloudWaitUntil } from "./analytics";
import { CLOUD_DELETED_ACCOUNT_PREFIX, type CloudFreeModelsUsage } from "./contract";
import { meterOwnKeyStatement } from "./freeModelsMeter";
import { utcDay } from "./plans";
import type { CloudSettings } from "./settings";
import { deletedSpendStatement, isCompAccount, planIdOf, reportCloudFailure, type AccountRow } from "./store";
import { tokenCount } from "./freeModelsStream";

/**
 * DAEX Free Models' daily allowance: one bar per account and UTC day, on
 * every plan, sized by the account's plan and network limits.
 * A call on DAEX's own key takes its real cost off it; a call
 * on Gravity takes `free_models_gravity_weight_pct` of what its tokens would
 * have cost. A zero-weight call can run even at 0% left. Clients get the
 * percentage and the reset only, never money.
 *
 * Two more limits hold only what DAEX's own key pays, both read in the same
 * write as the bar: an unverified Free account may spend
 * `UNVERIFIED_OWN_KEY_MICROS` of it a day (Gravity's models go on past that),
 * and every account together `free_models_fallback_hard_daily_usd`.
 *
 * Spent money and held money are apart. A call on DAEX's key holds an
 * estimate before it goes (`holdAllowance`) and is settled to its real cost
 * when it ends (`settleHold`), so calls running at once can't all take the
 * last of the bar: a call goes only while what is spent and held is under the
 * limit, and the day can pass it by about one call's cost. The bar a person
 * sees counts spent money, and a hold only once it is too old to be running.
 * A call that ended without its cost (the person stopped it) keeps its hold
 * until the upstream's own record of it is ready (`parkHold`).
 */

const DAY_MS = 24 * 60 * 60_000;
/** A hold this old belongs to no running call: it counts as spent. */
const HOLD_STALE_MS = 15 * 60_000;

/** The whole bar of a Free account on a crowded network, or an unverified account right after the unverified spending cap tripped (`freeAccountLimits`'s `tight`). */
const TIGHT_BAR_MICROS = 500_000;
/** What DAEX's own key may cost a day for an unverified Free account. */
const UNVERIFIED_OWN_KEY_MICROS = 500_000;

/** The percentages of the bar used that are reported once a day per account. */
const BAR_STEPS = [50, 80, 100] as const;

export type FreeModelsBar = { day: string; usedMicros: number; limitMicros: number };
/** What a call may cost, in micros: `usual`, a usual answer; `most`, its longest answer; `ceiling`, what no bill for it can pass. */
export type HoldCost = { usual: number; most: number; ceiling: number };
export type AllowanceHold = { id: string; day: string; userId: string };
/** A hold whose call ended without its cost, with the upstream's id of that answer. */
export type ParkedHold = AllowanceHold & { micros: number; alias: string; generationId: string | null; stoppedAt: number };

export const usdMicros = (usd: string): number => Math.round(Number(usd) * 1_000_000);

/** One account's day in micros: what 100% of the bar is. The setting never goes under `TIGHT_BAR_MICROS`. */
const barMicrosOf = (tight: boolean, paid: boolean, settings: CloudSettings): number =>
  tight ? TIGHT_BAR_MICROS : usdMicros(paid ? settings.free_models_paid_account_daily_usd : settings.free_models_fallback_account_daily_usd);

/** The account's bar now, in a single D1 batch (spend + limits). */
export async function readFreeModelsBar(env: GravityEnv, userId: string, settings: CloudSettings, now: number): Promise<FreeModelsBar> {
  const day = utcDay(now);
  const [spendRes, limitsRes] = await env.DB.batch([
    env.DB.prepare(`
      select coalesce((select micros + gravity_micros from cloud_free_model_spend where day = ?1 and user_id = ?2), 0)
        + coalesce((select sum(micros) from cloud_free_model_holds where day = ?1 and user_id = ?2 and created_at < ?3), 0) as used
    `).bind(day, userId, now - HOLD_STALE_MS),
    await freeAccountLimitsStatement(env, userId, now),
  ]);
  const row = spendRes?.results?.[0] as { used: number } | undefined;
  const { tight, paid } = parseFreeAccountLimitsRow(limitsRes?.results?.[0] as FreeAccountLimitsRow | undefined);
  return { day, usedMicros: row?.used ?? 0, limitMicros: barMicrosOf(tight, paid, settings) };
}

export const barEmpty = (bar: FreeModelsBar): boolean => bar.usedMicros >= bar.limitMicros;

/** The bar as clients read it. Never 0% while calls still go, and never 100% once a whole percent is gone. */
export function usageOfBar(bar: FreeModelsBar): CloudFreeModelsUsage {
  const left = barEmpty(bar) ? 0 : Math.max(1, Math.min(100, Math.ceil(100 * (1 - bar.usedMicros / bar.limitMicros))));
  return { leftPercent: left, resetsAt: Date.parse(`${bar.day}T00:00:00.000Z`) + DAY_MS };
}

/**
 * Why DAEX's own key may not take a call now. `bar`: the account's day.
 * `unverified`: the own-key day of an unverified account.
 * `fleet`: every account's day together. `spent`: gone until midnight UTC;
 * false while only calls still running hold the rest, which settle soon.
 */
export type HoldRefusal = { limit: "bar" | "unverified" | "fleet"; spent: boolean };

/**
 * SQL: a day's money, the account's and everyone's, spent and held (?1 the day, ?2 the account, ?3 when a hold is
 * too old to be running, ?4 every account's row). For everyone, a hold counts at the most its call can cost until the
 * real cost replaces it: a stopped answer's guess can be far under it (`parkHold`). A stopped one is not `stale`
 * there while its cost can come within minutes, which gives most of that room back.
 */
const DAY_MONEY_CTE = `
  mine as (select coalesce(sum(micros), 0) as own, coalesce(sum(micros + gravity_micros), 0) as bar from cloud_free_model_spend where day = ?1 and user_id = ?2),
  held as (select coalesce(sum(micros), 0) as micros, coalesce(sum(case when created_at < ?3 then micros end), 0) as stale,
    coalesce(sum(stopped_at is null and created_at >= ?3), 0) as running from cloud_free_model_holds where day = ?1 and user_id = ?2),
  fleet as (select coalesce((select micros from cloud_free_model_spend where day = ?1 and user_id = ?4), 0) as spent,
    coalesce(sum(max(micros, most_micros)), 0) as held,
    coalesce(sum(case when created_at < ?3 and coalesce(stopped_at, 0) < ?3 then max(micros, most_micros) end), 0) as stale from cloud_free_model_holds where day = ?1)`;

/**
 * Holds part of the account's day for a call about to go, or says which limit
 * is full: `usual`, what such a call costs, or `most`, the most it can, while
 * another call of the account runs, so many at once can't each cost more than
 * they held. One statement for all three limits, so two calls at once, of one
 * account or of many, never both read the same room. The bar lets the call
 * that crosses it go; the two limits on DAEX's own money don't. An unverified
 * account needs room for what the call holds (its own prompt counted):
 * one long answer can still end past it, several at once can't. The day of
 * every account together counts each hold at its `ceiling`, so no answer,
 * however long, takes it past the cap.
 */
export async function holdAllowance(env: GravityEnv, userId: string, cost: HoldCost, settings: CloudSettings, now: number): Promise<AllowanceHold | HoldRefusal> {
  const day = utcDay(now);
  const { unverified, tight, paid } = await freeAccountLimits(env, userId, now);
  const barMicros = barMicrosOf(tight, paid, settings);
  const ownKeyMicros = unverified ? UNVERIFIED_OWN_KEY_MICROS : null;
  const fleetMicros = usdMicros(settings.free_models_fallback_hard_daily_usd);
  const staleBefore = now - HOLD_STALE_MS;
  const id = crypto.randomUUID();
  const result = await env.DB.prepare(`
    with ${DAY_MONEY_CTE}
    insert into cloud_free_model_holds (id, day, user_id, micros, most_micros, created_at)
    select ?5, ?1, ?2, case when held.running > 0 then ?7 else ?6 end, ?12, ?8 from mine, held, fleet
    where mine.bar + held.micros < ?9 and (?10 is null or mine.own + held.micros + case when held.running > 0 then ?7 else ?6 end <= ?10) and fleet.spent + fleet.held + ?12 <= ?11
  `).bind(day, userId, staleBefore, ALL, id, cost.usual, cost.most, now, barMicros, ownKeyMicros, fleetMicros, cost.ceiling).run();
  if ((result.meta?.changes ?? 0) > 0) return { id, day, userId };
  // Which limit, read after the write that refused. A limit another call settled under meanwhile reads as held: the call waits a little.
  const read = await env.DB.prepare(`
    with ${DAY_MONEY_CTE}
    select mine.own, mine.bar, held.micros as held, held.stale, held.running, fleet.spent + fleet.stale as fleet from mine, held, fleet
  `).bind(day, userId, staleBefore, ALL).first<{ own: number; bar: number; held: number; stale: number; running: number; fleet: number }>();
  const { own = 0, bar = 0, held = 0, stale = 0, running = 0, fleet = 0 } = read ?? {};
  if (bar + stale >= barMicros) return { limit: "bar", spent: true };
  // No room left for even this call alone: waiting would hold the turn until midnight.
  if (ownKeyMicros != null && own + stale + cost.usual > ownKeyMicros) return { limit: "unverified", spent: true };
  if (fleet + cost.ceiling > fleetMicros) return { limit: "fleet", spent: true };
  if (bar + held >= barMicros) return { limit: "bar", spent: false };
  return { limit: ownKeyMicros != null && own + held + (running > 0 ? cost.most : cost.usual) > ownKeyMicros ? "unverified" : "fleet", spent: false };
}

export const isHold = (answer: AllowanceHold | HoldRefusal): answer is AllowanceHold => "id" in answer;

/** The call did no work: its hold goes back. */
export async function releaseHold(env: GravityEnv, hold: AllowanceHold): Promise<void> {
  await env.DB.prepare("delete from cloud_free_model_holds where id = ?").bind(hold.id).run();
}

/**
 * The call may have done its work, its answer was lost, and the upstream gave
 * no record id to look up later: mark the hold terminally spent at its full
 * ceiling (without setting `stopped_at`, which routes rows to generation-record
 * settlement) so the account's bar and fleet cap immediately reflect the loss.
 */
export async function forfeitHold(env: GravityEnv, hold: AllowanceHold, now = Date.now()): Promise<void> {
  await env.DB.prepare(
    "update cloud_free_model_holds set micros = max(micros, most_micros), created_at = min(created_at, ?) where id = ?",
  ).bind(now - HOLD_STALE_MS - 1, hold.id).run();
}

/** The call ended without its cost: its hold stays, at the best guess, until the upstream's record of the answer says what it was. */
export async function parkHold(env: GravityEnv, hold: AllowanceHold, alias: string, generationId: string | null, guessMicros: number, now: number): Promise<void> {
  await env.DB.prepare("update cloud_free_model_holds set micros = ?, alias = ?, generation_id = ?, stopped_at = ? where id = ?")
    .bind(Math.max(0, Math.ceil(guessMicros)), alias, generationId, now, hold.id).run();
}

/** The next parked holds to look up, the longest unchecked first, so ones the upstream can't answer for never hold up the rest: one indexed read when there are none. */
export async function takeParkedHolds(env: GravityEnv, now: number, limit: number): Promise<ParkedHold[]> {
  return (await env.DB.prepare(`
    update cloud_free_model_holds set checked_at = ?
    where id in (select id from cloud_free_model_holds where stopped_at is not null order by coalesce(checked_at, 0), stopped_at limit ?)
    returning id, day, user_id as userId, micros, alias, generation_id as generationId, stopped_at as stoppedAt
  `).bind(now, limit).all<ParkedHold>()).results ?? [];
}

/** SQL: the account a charge goes to (?2, or for every account `ALL`). With a hold, whose it is now: an account deleted while its call ran left it under its hash. */
const chargedSql = (hold: string): string => `case when ?2 = '${ALL}' then ?2 else coalesce((select user_id from cloud_free_model_holds where id = ${hold}), ?2) end`;

/** With `holdId`, a charge is written only while that hold is there: of two settles of one call, the second adds nothing. */
const spendStatement = (env: GravityEnv, day: string, userId: string, micros: number, gravityMicros: number, calls: number, holdId: string | null = null) => env.DB.prepare(`
  insert into cloud_free_model_spend (day, user_id, micros, calls, gravity_micros) select ?1, ${chargedSql("?6")}, ?3, ?4, ?5 where ?6 is null or exists (select 1 from cloud_free_model_holds where id = ?6)
  on conflict (day, user_id) do update set micros = micros + excluded.micros, calls = calls + excluded.calls, gravity_micros = gravity_micros + excluded.gravity_micros
  returning user_id, micros, gravity_micros
`).bind(day, userId, micros, calls, gravityMicros, holdId);

/** Under `cloud_sponsored_days`: micros one model took off bars in a day, for the account and for every account. */
const MODEL_KIND = "fm_cost:";
const modelStatement = (env: GravityEnv, day: string, userId: string, alias: string, micros: number, holdId: string | null = null) => env.DB.prepare(`
  insert into cloud_sponsored_days (day, user_id, kind, count) select ?1, ${chargedSql("?5")}, ?3, ?4 where ?5 is null or exists (select 1 from cloud_free_model_holds where id = ?5)
  on conflict (day, user_id, kind) do update set count = count + excluded.count
`).bind(day, userId, `${MODEL_KIND}${alias}`, micros, holdId);

type SpendRow = { user_id: string; micros: number; gravity_micros: number };

/**
 * A call on DAEX's key ended: its hold becomes `realMicros` of spent money,
 * in one transaction, once: a hold already settled (two runs of the minute
 * cron at once) or gone charges nothing. Answers what every account together
 * spent that day, or 0 when it charged nothing.
 */
export async function settleHold(env: GravityEnv, hold: AllowanceHold, alias: string, realMicros: number, settings: CloudSettings, now: number, waitUntil: CloudWaitUntil): Promise<number> {
  const micros = Math.max(0, Math.ceil(realMicros));
  const [mine, all] = await env.DB.batch<SpendRow>([
    spendStatement(env, hold.day, hold.userId, micros, 0, 1, hold.id),
    spendStatement(env, hold.day, ALL, micros, 0, 1, hold.id),
    modelStatement(env, hold.day, hold.userId, alias, micros, hold.id),
    modelStatement(env, hold.day, ALL, alias, micros, hold.id),
    meterOwnKeyStatement(env, hold.userId, micros, hold.id),
    ...spendStatements(env, hold.userId, "free_models", micros, now, undefined,
      { sql: "exists (select 1 from cloud_free_model_holds where id = ? and user_id = ?)", binds: [hold.id, hold.userId] }),
    deletedSpendStatement(env, "free_models", micros, now, { sql: "select user_id from cloud_free_model_holds where id = ?", binds: [hold.id] }),
    env.DB.prepare("delete from cloud_free_model_holds where id = ?").bind(hold.id),
  ]);
  if (mine?.meta.changes) await evaluateUnverifiedSpendBackstop(env, now, waitUntil);
  noteBarSteps(env, hold.userId, hold.day, mine?.results?.[0], micros, settings, now, waitUntil);
  return all?.results?.[0]?.micros ?? 0;
}

/** Gravity's list prices per million tokens, in dollars: what a call there would have cost DAEX. */
const GRAVITY_PRICES: Record<string, { prompt: number; cached: number; completion: number }> = {
  "deepseek-v4.1-flash-1214": { prompt: 0.15, cached: 0.003, completion: 0.6 },
  "deepseek-v4.1-flash": { prompt: 0.15, cached: 0.003, completion: 0.6 },
  "glm-5.3-flash": { prompt: 0.074, cached: 0.02, completion: 0.24 },
};

export type GravityCallChargePlan = {
  day: string;
  micros: number;
  statements: D1PreparedStatement[];
};

/** Builds the D1 write statements for a Gravity call's bar charge so callers can batch them with usage writes. */
export function chargeGravityCallPlan(
  env: GravityEnv,
  userId: string,
  alias: string,
  usage: Record<string, unknown>,
  settings: CloudSettings,
  now: number,
): GravityCallChargePlan | null {
  const prices = GRAVITY_PRICES[alias];
  const share = Number(settings.free_models_gravity_weight_pct) / 100;
  if (!prices || share <= 0) return null;
  const details = (usage.prompt_tokens_details ?? usage.input_tokens_details) as Record<string, unknown> | undefined;
  const input = tokenCount(usage.prompt_tokens ?? usage.input_tokens);
  const cached = Math.min(input, tokenCount(details?.cached_tokens ?? usage.cached_tokens));
  const output = tokenCount(usage.completion_tokens ?? usage.output_tokens);
  const micros = Math.ceil(share * ((input - cached) * prices.prompt + cached * prices.cached + output * prices.completion));
  if (micros <= 0) return null;
  const day = utcDay(now);
  return {
    day,
    micros,
    statements: [
      spendStatement(env, day, userId, 0, micros, 0),
      spendStatement(env, day, ALL, 0, micros, 0),
      modelStatement(env, day, userId, alias, micros),
      modelStatement(env, day, ALL, alias, micros),
    ],
  };
}

/** Records bar-threshold analytics after a `chargeGravityCallPlan` batch completes (`after` is the first statement's returned row). */
export function finishGravityBarCharge(
  env: GravityEnv,
  userId: string,
  plan: GravityCallChargePlan,
  after: SpendRow | undefined,
  settings: CloudSettings,
  now: number,
  waitUntil: CloudWaitUntil,
): void {
  noteBarSteps(env, userId, plan.day, after, plan.micros, settings, now, waitUntil);
}

/** A call Gravity answered: the set share of what its tokens would have cost comes off the bar. */
export async function chargeGravityCall(env: GravityEnv, userId: string, alias: string, usage: Record<string, unknown>, settings: CloudSettings, now: number, waitUntil: CloudWaitUntil): Promise<void> {
  const plan = chargeGravityCallPlan(env, userId, alias, usage, settings, now);
  if (!plan) return;
  const [mine] = await env.DB.batch<SpendRow>(plan.statements);
  finishGravityBarCharge(env, userId, plan, mine?.results?.[0], settings, now, waitUntil);
}

/** The account's day after a charge crossed 50%, 80% or 100% of the bar: counted once a day each, with one analytics event, also when the limit changes that day. */
function noteBarSteps(env: GravityEnv, userId: string, day: string, after: SpendRow | undefined, micros: number, settings: CloudSettings, now: number, waitUntil: CloudWaitUntil): void {
  if (!after || after.user_id.startsWith(CLOUD_DELETED_ACCOUNT_PREFIX)) return;
  const used = after.micros + after.gravity_micros;
  const crossedOf = (limit: number) => BAR_STEPS.filter((step) => used * 100 >= limit * step && (used - micros) * 100 < limit * step);
  // Skip the account read unless a threshold was crossed on at least one possible bar.
  const limits = [TIGHT_BAR_MICROS, barMicrosOf(false, false, settings), barMicrosOf(false, true, settings)];
  if (!limits.some((limit) => crossedOf(limit).length)) return;
  const work = (async () => {
    const { tight, paid } = await freeAccountLimits(env, userId, now);
    const crossed = crossedOf(barMicrosOf(tight, paid, settings));
    if (!crossed.length) return;
    const [account, top] = await Promise.all([
      env.DB.prepare("select plan, stripe_status, paid_plan, comp_plan from cloud_accounts where user_id = ?").bind(userId).first<Pick<AccountRow, "plan" | "stripe_status" | "paid_plan" | "comp_plan">>(),
      env.DB.prepare(`select kind from cloud_sponsored_days where day = ? and user_id = ? and kind glob '${MODEL_KIND}*' order by count desc limit 1`)
        .bind(day, userId).first<{ kind: string }>(),
    ]);
    for (const percent of crossed) {
      const kind = `fm_bar:${percent}`;
      const [, first] = await env.DB.batch([
        env.DB.prepare(`
          insert into cloud_sponsored_days (day, user_id, kind, count)
          select ?1, ?2, ?3, 1 where not exists (select 1 from cloud_sponsored_days where day = ?1 and user_id = ?4 and kind = ?3)
          on conflict (day, user_id, kind) do update set count = count + 1
        `).bind(day, ALL, kind, userId),
        env.DB.prepare("insert into cloud_sponsored_days (day, user_id, kind, count) values (?, ?, ?, 1) on conflict do nothing").bind(day, userId, kind),
      ]);
      if (!first?.meta?.changes) continue;
      captureFreeModelsBar(env, waitUntil, userId, {
        percent, day, plan: account ? planIdOf(account) : undefined, ...(account && isCompAccount(account) ? { comp: true } : {}), topModel: top?.kind.slice(MODEL_KIND.length),
      }, now);
    }
  })().catch((error: unknown) => {
    reportCloudFailure("cloud.free_models.bar_note_failed", { message: error instanceof Error ? error.message : "unknown" });
  });
  if (waitUntil) waitUntil(work);
}

/** For the owner's daily report: what each model took off bars, and how many accounts passed each step. */
export async function barReportLine(env: GravityEnv, day: string, settings: CloudSettings): Promise<string | null> {
  const rows = (await env.DB.prepare(`
    select kind, count from cloud_sponsored_days where day = ? and user_id = ? and (kind glob '${MODEL_KIND}*' or kind glob 'fm_bar:*') order by count desc
  `).bind(day, ALL).all<{ kind: string; count: number }>()).results ?? [];
  const models = rows.filter((row) => row.kind.startsWith(MODEL_KIND)).map((row) => `${row.kind.slice(MODEL_KIND.length)} $${(row.count / 1_000_000).toFixed(2)}`);
  if (!models.length) return null;
  const passed = (step: number) => rows.find((row) => row.kind === `fm_bar:${step}`)?.count ?? 0;
  return `DAEX Free Models daily bar (Free $${settings.free_models_fallback_account_daily_usd}, paid $${settings.free_models_paid_account_daily_usd}, restricted Free $${(TIGHT_BAR_MICROS / 1_000_000).toFixed(2)}, Gravity at ${settings.free_models_gravity_weight_pct}%): `
    + `${models.join(", ")}; ${passed(50)} accounts passed 50%, ${passed(80)} passed 80%, ${passed(100)} reached the end.`;
}
