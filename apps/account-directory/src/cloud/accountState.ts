import { PHONE_CREDIT_MILLI_PER_MINUTE, accountWithUnsettledPhones } from "./credits";
import { sponsoredAccountState } from "./gravity";
import { cardRulesAccountState } from "./sponsoredCards";
import { readCloudSettings, type CloudSettings } from "./settings";
import { freeModelsAccountState } from "./freeModels";
import { smallUsesNoHours, smallUsesNoHoursToday } from "./sponsoredSmall";
import { pricingAccountState } from "./adPrice";
import { adsCountryHas } from "./gravity";
import { CREDIT_SCALE, PHONE_MILLI_PER_MINUTE_V3 } from "./plans";
import { sponsoredRequester } from "./sponsoredConsent";
import { timedWakesCancelledOf } from "./accountNotices";
import type { CloudAccountState, CloudUpstreamCredits } from "./contract";
import { knowsPricingV3 } from "./http";
import { RECENT_USE_DAYS, recentUsedMilli } from "./diskUsage";
import { freePlanOf } from "./freePlan";
import { freePlanGithubOf } from "./freePlanGithub";
import { idleCleanupEntries, withEventWakes } from "./idleCleanup";
import { withTimerIdle } from "./timerIdle";
import { planCleanupState } from "./planCleanup";
import { cloudCatalog, cloudMacOffer, isMeteredStatus, nextPlanOffer } from "./plans";
import { macIdleStopMinutes, macReaches } from "./macSwitch";
import { upstreamAccountState } from "./upstream";
import { readSummaryRow, referralSummary } from "./referrals";
import { periodBuildPhones } from "./phoneBuildMeter";
import { periodPhones, phoneAccess, phoneAccessConfigured, phoneAccountStateFrom, type PhoneRow } from "./phones";
import {
  accountRules,
  cloudOffers,
  computerLimitOf,
  computerLimitPlanOf,
  countedComputers,
  countedDiskGb,
  earnedDrawMilli,
  earnedLeftForLimits,
  extraActiveForLimits,
  extraUsedMilli,
  hoursState,
  includedMilliOf,
  isCompAccount,
  liveUsedMilli,
  loadAccount,
  percentUsed,
  reportCloudFailure,
  shownPlanIdOf,
  shownRulesOf,
  stripeRules,
  upstreamCreditsOf,
  withBotLinks,
  type AccountRow,
  type CloudEnv,
  type ComputerRow,
} from "./store";

/**
 * `GET /cloud/account`: everything the dashboard, `ade cloud status` and MCP
 * read about an account, in one answer. This is the coordinator over the
 * store and the features built on it (free plan, referrals, plan cleanup,
 * timed-wake notices), so none of them imports the others through the store.
 */

const BILLING_RESTORED_NOTICE_MS = 3 * 24 * 60 * 60_000;

/** The banner for the account: a failed payment, or a plan that just came back. */
function billingNotice(account: AccountRow, now: number): "past_due" | "restored" | null {
  if (isCompAccount(account)) return null;
  if (account.plan !== "paid") return null;
  if (account.stripe_status === "past_due") return "past_due";
  return account.billing_restored_at != null && now - account.billing_restored_at < BILLING_RESTORED_NOTICE_MS ? "restored" : null;
}

/** How long a deleted computer's id is still reported, so its leftover ADE row can be explained. */
const DELETED_REPORTED_MS = 90 * 24 * 60 * 60_000;
/** The most deleted ids one account read returns; a heavier churn keeps its newest rows only. */
const DELETED_IDS_LIMIT = 200;

async function recentlyDeletedInstanceIds(env: CloudEnv, userId: string, now: number): Promise<string[]> {
  const rows = await env.DB.prepare(`
    select c.instance_id from cloud_computers c
    where c.user_id = ? and ((c.deleted_at is not null and c.deleted_at >= ?) or (c.deleted_at is null and c.mac_delete_after_save_at is not null))
    order by coalesce(c.deleted_at, c.mac_delete_after_save_at) desc
    limit ?
  `).bind(userId, now - DELETED_REPORTED_MS, DELETED_IDS_LIMIT).all<{ instance_id: string }>();
  return (rows.results ?? []).map((row) => row.instance_id);
}

export type AccountStatePreloaded = {
  account?: AccountRow;
  snapshot?: { shownComputers: ComputerRow[]; liveUsedMilli: number; upstreamCredits?: CloudUpstreamCredits | null };
  settings?: CloudSettings;
  macShown?: boolean;
};

export async function buildAccountState(
  env: CloudEnv,
  userId: string,
  now: number,
  request?: Request,
  preloaded?: AccountStatePreloaded,
): Promise<CloudAccountState> {
  const account = preloaded?.account ?? await loadAccount(env, userId, now);
  const phonesConfigured = phoneAccessConfigured(env);
  const preloadedSnapshot = preloaded?.snapshot;
  // Wave 1: run all independent reads concurrently, reusing one atomic snapshot
  // for computers + live credits and hoisting phone access out of the tail waterfall.
  const [
    snapshot,
    deletedInstanceIds,
    recentMilli,
    growth,
    freeGithub,
    settings,
    phoneAccessRead,
  ] = await Promise.all([
    preloadedSnapshot
      ? Promise.resolve({
          computers: preloadedSnapshot.shownComputers,
          live: preloadedSnapshot.liveUsedMilli,
          upstreamCredits: preloadedSnapshot.upstreamCredits ?? upstreamCreditsOf(account, preloadedSnapshot.shownComputers, now),
        })
      : accountWithUnsettledPhones(env, userId, now).then(async (read) => {
          const shown = await withBotLinks(env, read.computers.filter((computer) => computer.mac_delete_after_save_at == null));
          const live = read.liveUsedMilli ?? liveUsedMilli(account, [], now);
          const upstreamCredits = read.upstreamCredits ?? upstreamCreditsOf(account, read.computers, now);
          return { computers: shown, live, upstreamCredits };
        }),
    recentlyDeletedInstanceIds(env, userId, now),
    recentUsedMilli(env, userId, now),
    // A summary that can't be read or built (D1, Clerk, a code clash) never costs the account read its answer.
    readSummaryRow(env, userId).catch((error: unknown) => {
      reportCloudFailure("cloud.referral.summary_read_failed", { userId, message: error instanceof Error ? error.message : "unknown" }, "cloud-referrals");
      return null;
    }),
    freePlanGithubOf(env, account).catch((error: unknown) => {
      reportCloudFailure("cloud.free_plan.github_view_failed", { userId, message: error instanceof Error ? error.message : "unknown" }, "cloud-free-plan");
      return undefined;
    }),
    // One read of the settings for the sponsored state, card rules, and Mac idle minutes.
    preloaded?.settings !== undefined
      ? Promise.resolve(preloaded.settings)
      : readCloudSettings(env).catch(() => undefined),
    phoneAccess(env, userId).catch((error: unknown) => {
      reportCloudFailure("cloud.phone_account_state_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
      return null;
    }),
  ]);
  const { computers, live, upstreamCredits } = snapshot;
  // What the person sees follows the account test tool's plan (`ownerAccounts.ts`); billing below stays the real plan.
  const rules = shownRulesOf(account);
  const shownPlan = shownPlanIdOf(account);
  const included = includedMilliOf(account);
  // Match the allocation check in planDiskSql, including a move onto a smaller disk.
  const diskUsed = countedDiskGb(computers, { eitherEnd: true });
  const offers = cloudOffers(env);
  // The idle cleanup's warnings, and computers it kept because their work couldn't be saved. A warned computer a timer
  // woke since keeps its warning on Free (`timerIdle.ts`). A read that fails never costs the account read.
  const cleanup = computers.filter((computer) => computer.idle_warned_at != null || computer.idle_held_at != null);
  await Promise.all([
    withEventWakes(env, cleanup, now).catch((error: unknown) =>
      reportCloudFailure("cloud.idle_cleanup_event_wakes_failed", { userId, message: error instanceof Error ? error.message : "unknown" })),
    withTimerIdle(env, cleanup).catch((error: unknown) =>
      reportCloudFailure("cloud.timer_idle_read_failed", { userId, message: error instanceof Error ? error.message : "unknown" })),
  ]);
  const due = await idleCleanupEntries(env, account, computers, live, now);
  // Sponsored cards (`gravity.ts`): left out while the switch doesn't reach the account. A read that fails never costs the account read.
  const who = sponsoredRequester(request ?? null);
  // Read before Pricing v3's state below: an older app (no `X-ADE-Pricing: 3`) gets today's Free rule.
  const knowsV3 = request ? knowsPricingV3(request) : false;
  // Wave 2: all reads that depend on Wave 1 (`growth`, `computers`, `settings`,
  // `phoneAccessRead`), including `freeModelsAccountState`, `macReaches`, and
  // `periodPhones` (only when phone access is actually `"on"`).
  const [referral, sponsoredRead, priced, freeModels, macShown, periodPhoneRows, upstream] = await Promise.all([
    growth && account.deleted_at == null
      ? referralSummary(env, account, now, growth).catch((error: unknown) => {
        reportCloudFailure("cloud.referral.summary_failed", { userId, message: error instanceof Error ? error.message : "unknown" }, "cloud-referrals");
        return null;
      })
      : Promise.resolve(null),
    sponsoredAccountState(env, account, who, now, { legacy: !knowsV3, settings }).catch((error: unknown) => {
      reportCloudFailure("cloud.sponsored.state_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
      return undefined;
    }),
    // Pricing v3 (`adPrice.ts`): left out while `pricing_v3` doesn't reach the account; then nothing below changes.
    pricingAccountState(env, account, computers, who, adsCountryHas(env, who.country), knowsV3, now, settings).catch((error: unknown) => {
      reportCloudFailure("cloud.ad_price.state_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
      return undefined;
    }),
    freeModelsAccountState(env, account, who, now, request ?? undefined, settings).catch((error: unknown) => {
      reportCloudFailure("cloud.free_models.state_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
      return undefined;
    }),
    preloaded?.macShown !== undefined
      ? Promise.resolve(preloaded.macShown)
      : macReaches(env, userId, settings).catch((error: unknown) => {
          reportCloudFailure("cloud.mac_switch_read_failed", { message: error instanceof Error ? error.message : "unknown" });
          return false;
        }),
    phonesConfigured && phoneAccessRead?.access === "on"
      ? Promise.all([periodPhones(env, account.user_id, account.period_start), periodBuildPhones(env, account.user_id, account.period_start, now)]).then((rows) => rows.flat()).catch((error: unknown) => {
          reportCloudFailure("cloud.phone_account_state_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
          return null;
        })
      : Promise.resolve<PhoneRow[]>([]),
    upstreamAccountState(env, userId, now, settings).catch((error: unknown) => {
      reportCloudFailure("cloud.upstream.account_state_failed", { message: error instanceof Error ? error.message : "unknown" });
      return undefined;
    }),
  ]);
  const pricing = priced?.state;
  // Credits in the dashboard's sentences, as this app shows them: Pricing v3's scale only where it reads `pricing` below.
  const creditScale = pricing && knowsV3 ? CREDIT_SCALE : 1;
  // An app that doesn't know Pricing v3 (no `X-ADE-Pricing: 3`) gets no `pricing` while Pricing v3 reaches the
  // account, and `sponsored` only on Free, by today's Free rule: it keeps its ads there (its card requests are
  // proofs, and keep Small as free as today), and never shows an ad on a paid plan. The catalog's numbers are real.
  const sponsored = pricing && !knowsV3 && shownPlan !== "free" ? undefined : sponsoredRead;
  // Wave 3: reads that depend on `pricing`/`sponsored` (`cardRulesAccountState` and Small's rate).
  // Timed cards only under Pricing v3, read by an app that knows it (`handleAd` refuses them otherwise), where the
  // account gets sponsored cards or DAEX Free Models. Routed/sidebar cards also need sponsored cards on.
  const timedAllowed = Boolean(pricing && knowsV3 && (sponsored || freeModels));
  const routedAllowed = Boolean(pricing && knowsV3 && sponsored?.ads);
  const [sponsoredCards, baseCatalog, macIdleMinutes] = await Promise.all([
    cardRulesAccountState(env, userId, { timed: timedAllowed, routed: routedAllowed }, settings).catch((error: unknown) => {
      reportCloudFailure("cloud.sponsored.card_rules_failed", { message: error instanceof Error ? error.message : "unknown" });
      return undefined;
    }),
    priced
      ? legacySmallRate(cloudCatalog(offers, shownPlan, { v3: priced.catalog }), knowsV3 ? null : () => smallUsesNoHoursToday(env, account))
      : smallUsesNoHours(env, account).then((freeSmall) => cloudCatalog(offers, shownPlan, { smallUsesHours: !freeSmall })),
    macShown ? macIdleStopMinutes(env, settings) : Promise.resolve(null),
  ]);
  // D1 only: assembled synchronously from Wave 1's preloaded phone access + period rows.
  const phone = phoneAccessRead && (phoneAccessRead.access !== "on" || periodPhoneRows !== null)
    ? phoneAccountStateFrom(
        account,
        now,
        { liveUsedMilli: live, phoneRateMilli: pricing ? PHONE_MILLI_PER_MINUTE_V3 : PHONE_CREDIT_MILLI_PER_MINUTE },
        phoneAccessRead,
        periodPhoneRows ?? [],
      )
    : undefined;
  return {
    ...(upstream ? { upstream: { ...upstream, credits: upstreamCredits } } : {}),
    // A burst-held Free account is individually under the GitHub gate even when global enrollment is open,
    // so shipped Desktop/Web/iOS clients immediately surface the Connect GitHub action. Guarded on real
    // `accountRules(account) === "free"` so a paid account using `test_plan = 'free'` with a stale hold is unaffected.
    freeGithubGate: accountRules(account) === "free" && (freeGithub?.state === "no_github" || account.free_github_hold === "no_github")
      ? "on"
      : (settings?.free_github_gate ?? "on"),
    ...(pricing && knowsV3 ? { pricing } : {}),
    ...(sponsored ? { sponsored } : {}),
    ...(freeModels ? { freeModels } : {}),
    ...(sponsoredCards ? { sponsoredCards } : {}),
    // Under Pricing v3 the iPhone is 500 a minute, so an older app's minutes left stay right.
    credits: { phoneMilliPerMinute: pricing ? PHONE_MILLI_PER_MINUTE_V3 : PHONE_CREDIT_MILLI_PER_MINUTE },
    plan: shownPlan === "free" ? "free" : "paid",
    rules,
    planId: shownPlan,
    hours: {
      includedMilli: included,
      usedMilli: live,
      leftMilli: Math.max(0, included - live),
      percentUsed: percentUsed(account, live),
      state: hoursState(account, live),
    },
    extraHours: {
      available: rules === "paid" && Boolean(account.stripe_subscription_id) && stripeRules(account) === "paid",
      enabled: extraActiveForLimits(account),
      usedMilli: extraUsedMilli(account, live),
    },
    earnedHours: {
      leftMilli: earnedLeftForLimits(account, live),
      usedThisPeriodMilli: earnedDrawMilli(account, live),
      grantedMilli: account.earned_granted_milli,
    },
    freePlan: { ...freePlanOf(account, growth?.has_claim === 1, creditScale), ...(freeGithub ? { github: freeGithub } : {}) },
    ...(referral ? { referral } : {}),
    phone,
    // Null on every plan: an older app would show it as the plan's shared disk. Free's own limit is in its refusal (`planDiskRefusal`).
    disk: { usedGb: diskUsed, limitGb: null },
    computers: {
      // What the computer limit counts (`accountComputerCountSql`), so the count and a refusal agree.
      total: countedComputers(computers, now, { hideMacs: !macShown }),
      // The same Macs left out as `total`, so a hidden Mac never reads as "0 computers · 1 awake" (the tick stops it).
      awake: computers.filter((computer) => isMeteredStatus(computer.status) && (macShown || computer.type !== "mac")).length,
      limit: computerLimitOf(account),
      // What the limit card offers: the same answer a `computer_limit` refusal carries.
      nextPlan: nextPlanOffer(computerLimitPlanOf(account), offers),
    },
    recentUse: { days: RECENT_USE_DAYS, usedMilli: recentMilli },
    dueForDeletion: due,
    deletedInstanceIds,
    // Small's rate is the account's own: half a Medium-hour on Free with no sponsored cards (`gravity.ts` `smallUsesNoHours`).
    catalog: {
      ...baseCatalog,
      // The DAEX Cloud Mac: only while the switch reaches this account (`macSwitch.ts`); absent, no app shows anything of it.
      // Under Pricing v3 it carries its ad price too (`adCreditMilliPerMinute`).
      ...(macShown && macIdleMinutes != null ? { mac: cloudMacOffer(macIdleMinutes, priced ? priced.catalog.discountPct : null) } : {}),
    },
    billing: {
      periodStart: account.period_start,
      periodEnd: account.period_end,
      stripeStatus: account.stripe_status,
      cancelAtPeriodEnd: !isCompAccount(account) && account.cancel_at_period_end === 1,
      nextPlanId: !isCompAccount(account) && account.plan === "paid" ? account.paid_plan_next : null,
      notice: billingNotice(account, now),
    },
    // What a cheaper plan's limits free, before and after (`planCleanup.ts`), and cancelled timed wakes.
    ...planCleanupState(env, account, computers, now),
    timedWakesCancelled: timedWakesCancelledOf(account),
  };
}

/**
 * Old apps, until the minimum version blocks them: under Pricing v3 an app
 * with no `X-ADE-Pricing: 3` reads Small at 0 while its look keeps it free
 * (`smallUsesNoHoursToday`), as it runs for it, not at its full price.
 * `smallFreeToday` null: an app that knows Pricing v3, the catalog as it is.
 */
async function legacySmallRate<T extends { sizes: Array<{ tier?: string | null; multiplierMilli: number }> }>(catalog: T, smallFreeToday: (() => Promise<boolean>) | null): Promise<T> {
  if (!smallFreeToday || !catalog.sizes.some((size) => size.tier === "small" && size.multiplierMilli > 0) || !(await smallFreeToday())) return catalog;
  return { ...catalog, sizes: catalog.sizes.map((size) => (size.tier === "small" ? { ...size, multiplierMilli: 0 } : size)) };
}
