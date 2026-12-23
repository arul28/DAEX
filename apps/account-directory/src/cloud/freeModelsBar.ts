import { evaluateUnverifiedSpendBackstop, spendStatements, tightenedBar } from "./unverifiedBackstop";
import { ALL, type GravityEnv } from "./gravity";
import { captureFreeModelsBar, type CloudWaitUntil } from "./analytics";
import type { CloudFreeModelsUsage } from "./contract";
import { utcDay } from "./plans";
import type { CloudSettings } from "./settings";
import { isCompAccount, planIdOf, reportCloudFailure, type AccountRow } from "./store";
import { tokenCount } from "./freeModelsStream";

/**
 * DAEX Free Models' daily allowance: one bar per account and UTC day, on
 * every plan and for every model. 100% is `free_models_fallback_account_daily_usd`
 * of model cost. A call on DAEX's own key takes its real cost off it; a call
 * on Gravity takes `free_models_gravity_weight_pct` of what its tokens would
 * have cost. At 0% every model stops until midnight UTC. Clients get the
 * percentage and the reset only, never money.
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

/** The percentages of the bar used that are reported once a day per account. */
const BAR_STEPS = [50, 80, 100] as const;

export type FreeModelsBar = { day: string; usedMicros: number; limitMicros: number };
export type AllowanceHold = { id: string; day: string; userId: string };
/** A hold whose call ended without its cost, with the upstream's id of that answer. */
export type ParkedHold = AllowanceHold & { micros: number; alias: string; generationId: string; stoppedAt: number };

export const usdMicros = (usd: string): number => Math.round(Number(usd) * 1_000_000);

/** One account's day in micros: what 100% of the bar is. */
export const barLimitMicros = (settings: CloudSettings): number => usdMicros(settings.free_models_fallback_account_daily_usd);

/** The account's bar now. */
export async function readFreeModelsBar(env: GravityEnv, userId: string, settings: CloudSettings, now: number): Promise<FreeModelsBar> {
  const day = utcDay(now);
  const row = await env.DB.prepare(`
    select coalesce((select micros + gravity_micros from cloud_free_model_spend where day = ?1 and user_id = ?2), 0)
      + coalesce((select sum(micros) from cloud_free_model_holds where day = ?1 and user_id = ?2 and created_at < ?3), 0) as used
  `).bind(day, userId, now - HOLD_STALE_MS).first<{ used: number }>();
  return { day, usedMicros: row?.used ?? 0, limitMicros: await tightenedBar(env, userId, now) ? 500_000 : barLimitMicros(settings) };
}

export const barEmpty = (bar: FreeModelsBar): boolean => bar.usedMicros >= bar.limitMicros;

/** The bar as clients read it. Never 0% while calls still go, and never 100% once a whole percent is gone. */
export function usageOfBar(bar: FreeModelsBar): CloudFreeModelsUsage {
  const left = barEmpty(bar) ? 0 : Math.max(1, Math.min(100, Math.ceil(100 * (1 - bar.usedMicros / bar.limitMicros))));
  return { leftPercent: left, resetsAt: Date.parse(`${bar.day}T00:00:00.000Z`) + DAY_MS };
}

/**
 * Holds part of the account's day for a call about to go, or null when what
 * is spent and held already fills it: `usual`, what such a call costs, or
 * `most`, the most it can, while another call of the account runs, so many
 * at once can't each cost more than they held. One statement, so two calls
 * at once never both read the same room.
 */
export async function holdAllowance(env: GravityEnv, userId: string, cost: { usual: number; most: number }, limitMicros: number, now: number): Promise<AllowanceHold | null> {
  const day = utcDay(now);
  if (await tightenedBar(env, userId, now)) limitMicros = Math.min(limitMicros, 500_000);
  const id = crypto.randomUUID();
  const result = await env.DB.prepare(`
    insert into cloud_free_model_holds (id, day, user_id, micros, created_at)
    select ?1, ?2, ?3, case when exists (
      select 1 from cloud_free_model_holds where day = ?2 and user_id = ?3 and stopped_at is null and created_at >= ?7
    ) then ?8 else ?4 end, ?5
    where coalesce((select micros + gravity_micros from cloud_free_model_spend where day = ?2 and user_id = ?3), 0)
      + coalesce((select sum(micros) from cloud_free_model_holds where day = ?2 and user_id = ?3), 0) < ?6
  `).bind(id, day, userId, cost.usual, now, limitMicros, now - HOLD_STALE_MS, cost.most).run();
  return (result.meta?.changes ?? 0) > 0 ? { id, day, userId } : null;
}

/** The call did no work: its hold goes back. */
export async function releaseHold(env: GravityEnv, hold: AllowanceHold): Promise<void> {
  await env.DB.prepare("delete from cloud_free_model_holds where id = ?").bind(hold.id).run();
}

/** The call ended without its cost: its hold stays, at the best guess, until the upstream's record of the answer says what it was. */
export async function parkHold(env: GravityEnv, hold: AllowanceHold, alias: string, generationId: string, guessMicros: number, now: number): Promise<void> {
  await env.DB.prepare("update cloud_free_model_holds set micros = ?, alias = ?, generation_id = ?, stopped_at = ? where id = ?")
    .bind(Math.max(0, Math.ceil(guessMicros)), alias, generationId, now, hold.id).run();
}

/** The parked holds, oldest first: one indexed read when there are none. */
export async function parkedHolds(env: GravityEnv, limit: number): Promise<ParkedHold[]> {
  return (await env.DB.prepare(`
    select id, day, user_id as userId, micros, alias, generation_id as generationId, stopped_at as stoppedAt
    from cloud_free_model_holds where stopped_at is not null order by stopped_at limit ?
  `).bind(limit).all<ParkedHold>()).results ?? [];
}

/** With `holdId`, a charge is written only while that hold is there: of two settles of one call, the second adds nothing. */
const spendStatement = (env: GravityEnv, day: string, userId: string, micros: number, gravityMicros: number, calls: number, holdId: string | null = null) => env.DB.prepare(`
  insert into cloud_free_model_spend (day, user_id, micros, calls, gravity_micros) select ?1, ?2, ?3, ?4, ?5 where ?6 is null or exists (select 1 from cloud_free_model_holds where id = ?6)
  on conflict (day, user_id) do update set micros = micros + excluded.micros, calls = calls + excluded.calls, gravity_micros = gravity_micros + excluded.gravity_micros
  returning micros, gravity_micros
`).bind(day, userId, micros, calls, gravityMicros, holdId);

/** Under `cloud_sponsored_days`: micros one model took off bars in a day, for the account and for every account. */
const MODEL_KIND = "fm_cost:";
const modelStatement = (env: GravityEnv, day: string, userId: string, alias: string, micros: number, holdId: string | null = null) => env.DB.prepare(`
  insert into cloud_sponsored_days (day, user_id, kind, count) select ?1, ?2, ?3, ?4 where ?5 is null or exists (select 1 from cloud_free_model_holds where id = ?5)
  on conflict (day, user_id, kind) do update set count = count + excluded.count
`).bind(day, userId, `${MODEL_KIND}${alias}`, micros, holdId);

type SpendRow = { micros: number; gravity_micros: number };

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
    ...spendStatements(env, hold.userId, "free_models", micros, now, undefined,
      { sql: "exists (select 1 from cloud_free_model_holds where id = ? and user_id = ?)", binds: [hold.id, hold.userId] }),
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

/** A call Gravity answered: the set share of what its tokens would have cost comes off the bar. */
export async function chargeGravityCall(env: GravityEnv, userId: string, alias: string, usage: Record<string, unknown>, settings: CloudSettings, now: number, waitUntil: CloudWaitUntil): Promise<void> {
  const prices = GRAVITY_PRICES[alias];
  const share = Number(settings.free_models_gravity_weight_pct) / 100;
  if (!prices || share <= 0) return;
  const details = (usage.prompt_tokens_details ?? usage.input_tokens_details) as Record<string, unknown> | undefined;
  const input = tokenCount(usage.prompt_tokens ?? usage.input_tokens);
  const cached = Math.min(input, tokenCount(details?.cached_tokens ?? usage.cached_tokens));
  const output = tokenCount(usage.completion_tokens ?? usage.output_tokens);
  const micros = Math.ceil(share * ((input - cached) * prices.prompt + cached * prices.cached + output * prices.completion));
  if (micros <= 0) return;
  const day = utcDay(now);
  const [mine] = await env.DB.batch<SpendRow>([
    spendStatement(env, day, userId, 0, micros, 0),
    spendStatement(env, day, ALL, 0, micros, 0),
    modelStatement(env, day, userId, alias, micros),
    modelStatement(env, day, ALL, alias, micros),
  ]);
  noteBarSteps(env, userId, day, mine?.results?.[0], micros, settings, now, waitUntil);
}

/** The account's day after a charge crossed 50%, 80% or 100% of the bar: counted once a day each, with one analytics event, also when the limit changes that day. */
function noteBarSteps(env: GravityEnv, userId: string, day: string, after: SpendRow | undefined, micros: number, settings: CloudSettings, now: number, waitUntil: CloudWaitUntil): void {
  if (!after) return;
  const limit = barLimitMicros(settings);
  const used = after.micros + after.gravity_micros;
  const crossed = BAR_STEPS.filter((step) => used * 100 >= limit * step && (used - micros) * 100 < limit * step);
  if (!crossed.length) return;
  const work = (async () => {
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
  return `DAEX Free Models daily bar ($${settings.free_models_fallback_account_daily_usd} each, Gravity at ${settings.free_models_gravity_weight_pct}%): `
    + `${models.join(", ")}; ${passed(50)} accounts passed 50%, ${passed(80)} passed 80%, ${passed(100)} reached the end.`;
}
