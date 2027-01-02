import { unverifiedSummary } from "./unverifiedBackstop";
import { captureCloudAction, type CloudWaitUntil } from "./analytics";
import { isCloudBlocked } from "./blocks";
import { OPEN_CLOUD_SETTINGS_URL, sendCloudEmail } from "./email";
import { macMode } from "./macSwitch";
import { isSponsoredFormat, type GravityEnv } from "./gravity";
import { sponsoredAbReport } from "./sponsoredReport";
import { adPriceReport, syncAccountPrices } from "./adPrice";
import { smallUsesNoHours, syncAllSmallRates, syncSmallRates } from "./sponsoredSmall";
import { pricingV3Mode, pricingV3Reaches, gravitySwitches, inferenceSwitch } from "./sponsoredSwitch";
import { freeModelsHoldOf } from "./freePlanGithub";
import { NO_CARD_PAUSE_CALLS, NO_CARD_TASTE_CALLS, readFreeModelMeter, throttleOf } from "./freeModelsMeter";
import { fallbackCeilingLabel, fallbackMode } from "./freeModelsFallback";
import { fail, json } from "./http";
import { CLOUD_OWNER_BONUS_REASON, CLOUD_SPONSORED_FORMATS, type CloudSponsoredFormat } from "./contract";
import { accountWithUnsettledPhones } from "./credits";
import { clerkUserIdsFor, handleOwnerPhoneBeta } from "./phoneBeta";
import { periodBuildPhones } from "./phoneBuildMeter";
import { enforcePhoneAllowance, periodPhones, phoneAccess, phoneCreditsFor, phoneUsageOf } from "./phones";
import { CLOUD_PLANS, CREDIT_SCALE, isPaidPlanId, type CloudPaidPlanId } from "./plans";
import {
  CLOUD_SETTINGS,
  heldUnder,
  isCloudSettingKey,
  isCloudSettingValue,
  ownerLogStatement,
  readCloudSettings,
  writeCloudSetting,
} from "./settings";
import {
  COMP_PLAN_SQL,
  GRANT_LANDED_SQL,
  accountRules,
  applyCloudCompChange,
  compPlanOf,
  computerLimitOf,
  earnedBalanceMilli,
  extraActive,
  hasAccountTest,
  hoursState,
  includedMilliOf,
  isCompAccount,
  isOutOfHours,
  loadAccount,
  logCloud,
  paidPlanOf,
  planIdOf,
  reportCloudFailure,
  shownPlanIdOf,
  stripePlanIdOf,
  testPlanOf,
  type AccountRow,
  type CloudEnv,
} from "./store";

/**
 * The account test tool: the owner (and agents holding `CLOUD_OWNER_TOKEN`)
 * moves an account between plans, changes its limits, puts it on the
 * sponsored testers list, and flips the instant switches. Everything takes
 * effect on the account's next read, with no deploy. `scripts/cloud-owner.mjs`
 * wraps these routes; `docs/features/ade-cloud/account-test-tool.md` is the
 * guide.
 *
 * A test plan changes what the account may do and sees (the limits, the
 * hours meter, the computer limit, sponsored cards, Small's hours). It never
 * touches billing: Stripe, extra hours, the period and its roll keep the real
 * plan. It never spends or blocks real credits either: a lower test plan
 * keeps the period's credits (`includedMilliOf`) and a paid account acting
 * as Free keeps Small unlimited (`smallUsesNoHours`). Only test credits
 * (`hours`) lower them on purpose, and the answer carries a warning when the
 * test leaves the account out of credits its real plan still has. It ends by
 * itself at `test_until` (`expireAccountTests`).
 *
 * - `POST /cloud/owner/account` `{ email | userId, plan?, computers?, credits?, hours?, phone?, adFormat?, days?, note?, tester?, reset?, comp?, compDays?, force?, sendEmail?, bonusCredits? }`:
 *   changes what is given, then answers the account as `show` does, with
 *   `warnings` when the test in force needs the owner's eye. Only an
 *   email or userId: just `show`. `plan: null` (and `computers`, `credits`,
 *   `hours`) clears that one; `reset: true` clears every test field.
 *   `comp` (`plus`, `pro`, `max`, or `null` to end) grants or revokes an
 *   owner-gifted real paid plan (`compDays` sets an optional end date, `force`
 *   allows stacking on a lower Stripe subscription, `sendEmail: false` skips
 *   the welcome email). `bonusCredits` adds never-expiring earned credits
 *   (`owner_bonus`) at the account's current credit scale (`sendEmail: false`
 *   skips the email).
 *   `credits` are what the account's DAEX app shows (`creditScale` in the
 *   answer: 10 under Pricing v3, so Plus reads 1,000); `hours` are the old
 *   units (one Medium-hour, 10 credits under Pricing v3).
 *   `phone` (`on` or `off`) puts the account on the ADE Cloud iPhone's beta
 *   list, or takes it off (`phoneBeta.ts`): not a test, it stays until
 *   changed. A tester picks their phones' provider in an ADE beta app. The
 *   iPhone draws from the account's credits, so `hours` sets what it may use.
 *   `adFormat` (`below_reply`, `above_prompt`, `inline`, or null for the
 *   `gravity_format` switch's) is where the account's sponsored cards show:
 *   not a test either, it stays until changed.
 *   `freeModelsMeter` (`slowed`, `paused` or `reset`) puts the account's
 *   ADE Free Models no-cards meter (`freeModelsMeter.ts`) at that line, to
 *   see the notices; the account's next card request in those chats resets it.
 *   `adsReset` (`ads`, or `ads_and_free_models`) puts the account's ads
 *   choice back to a new account's (`resetAdsChoice`); the Free Models answer
 *   stays unless named.
 * - `POST /cloud/owner/comps` `{}`: lists every active gifted account and
 *   every active `act-as` / limits test.
 * - `POST /cloud/owner/ab` `{ days? }`: the sponsored formats' A/B scoreboard.
 * - `POST /cloud/owner/settings` `{ key?, value?, note? }`: sets one switch,
 *   or with no key lists them all with their deploy ceilings.
 */

export const OWNER_ACCOUNT_PATH = "/cloud/owner/account";
export const OWNER_COMPS_PATH = "/cloud/owner/comps";
export const OWNER_SETTINGS_PATH = "/cloud/owner/settings";
export const OWNER_AB_PATH = "/cloud/owner/ab";
export const OWNER_AD_PRICE_PATH = "/cloud/owner/ad-price";

/** `POST /cloud/owner/ad-price` `{ days? }`: ad income against what the ad price took off, by product (`adPriceReport`). */
export async function handleOwnerAdPrice(env: GravityEnv, body: Record<string, unknown>, now: number): Promise<Response> {
  const days = body.days === undefined ? 30 : body.days;
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 365) return fail("bad_request", "days is a whole number from 1 to 365.", 400);
  return json({ ok: true, ...(await adPriceReport(env, now, days)) });
}

/** `POST /cloud/owner/ab` `{ days? }`: the sponsored formats' A/B scoreboard (`sponsoredAbReport`). */
export async function handleOwnerAb(env: GravityEnv, body: Record<string, unknown>, now: number): Promise<Response> {
  const days = body.days === undefined ? 14 : body.days;
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 365) return fail("bad_request", "days is a whole number from 1 to 365.", 400);
  return json({ ok: true, ...(await sponsoredAbReport(env, now, days)) });
}

/** How long a test lasts when the owner names no length, and the longest one. */
const DEFAULT_TEST_DAYS = 7;
const MAX_TEST_DAYS = 90;
/** Longest optional end date on a gifted plan (10 years); omitted means no end date. */
const MAX_COMP_DAYS = 3_650;
/** Largest single owner bonus credit grant (in shown credits). */
const MAX_BONUS_CREDITS = 100_000;
const DAY_MS = 24 * 60 * 60_000;
const MAX_NOTE = 200;
const LOG_ROWS = 10;
const LIST_LIMIT = 200;
/** The most hours or computers a test may give: well past Max, never a typo's billion. */
const MAX_TEST_HOURS = 10_000;
const MAX_TEST_COMPUTERS = 100;
/** `phone`: on the beta list, or off it. */
const PHONE_CHOICES = ["on", "off"] as const;
type PhoneChoice = (typeof PHONE_CHOICES)[number];

type TestChange = {
  plan?: string | null;
  computers?: number | null;
  hoursMilli?: number | null;
  /** `credits` as given, in the scale the account's app shows: made `hoursMilli` once the account is read (`creditScaleOf`). */
  credits?: number | null;
};

/** The account the body names: one Clerk user for an email, or the userId as given. */
async function resolveUserId(env: CloudEnv, body: Record<string, unknown>): Promise<{ userId: string; email: string | null } | Response> {
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const userId = typeof body.userId === "string" ? body.userId.trim() : "";
  if (userId) {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(userId)) return fail("bad_request", "That userId isn't valid.", 400);
    return { userId, email: email || null };
  }
  if (!email) return fail("bad_request", "Name an account: email or userId.", 400);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail("bad_request", "That email isn't valid.", 400);
  const found = await clerkUserIdsFor(env, email);
  if (found == null) return fail("unavailable", "Clerk could not be asked for that email. Try again, or pass userId.", 503);
  if (found.length === 0) return fail("not_found", "No DAEX account has that email verified.", 404);
  if (found.length > 1) return fail("conflict", "More than one DAEX account has that email. Pass userId.", 409, { userIds: found });
  return { userId: found[0]!, email };
}

/** A whole number in `[0, max]`, null to clear, undefined when not given, or false when invalid. */
function readCount(value: unknown, max: number): number | null | undefined | false {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max ? value : false;
}

function readChange(body: Record<string, unknown>): TestChange | string {
  const change: TestChange = {};
  if (body.plan !== undefined) {
    if (body.plan !== null && body.plan !== "free" && !isPaidPlanId(body.plan)) return "plan is free, plus, pro, max or null.";
    change.plan = body.plan as string | null;
  }
  const computers = readCount(body.computers, MAX_TEST_COMPUTERS);
  if (computers === false) return `computers is a whole number from 0 to ${MAX_TEST_COMPUTERS}, or null.`;
  if (computers !== undefined) change.computers = computers;
  const hours = readCount(body.hours, MAX_TEST_HOURS);
  if (hours === false) return `hours is a whole number from 0 to ${MAX_TEST_HOURS}, or null.`;
  if (hours !== undefined) change.hoursMilli = hours == null ? null : hours * 1000;
  const credits = readCount(body.credits, MAX_TEST_HOURS * CREDIT_SCALE);
  if (credits === false) return `credits is a whole number from 0 to ${MAX_TEST_HOURS * CREDIT_SCALE}, or null.`;
  if (credits !== undefined && hours !== undefined) return "Give hours or credits, not both.";
  if (credits !== undefined) change.credits = credits;
  return change;
}

/** The thousandths in old units: `hours` (one Medium-hour each, what an app before Pricing v3 shows as a credit). */
const hoursOf = (milli: number): number => Math.round(milli / 100) / 10;

/**
 * How many shown credits one old unit is for this account: `CREDIT_SCALE` (10)
 * once Pricing v3 reaches it (a DAEX app that knows it shows 1,000 credits for
 * Plus), else 1. An app before Pricing v3 always shows the old units.
 */
async function creditScaleOf(env: CloudEnv, userId: string): Promise<number> {
  return await pricingV3Reaches(env as GravityEnv, userId, await pricingV3Mode(env as GravityEnv)) ? CREDIT_SCALE : 1;
}

/** Thousandths as the credits the account's app shows, at `scale` (`creditScaleOf`). */
const creditsOf = (milli: number, scale: number): number => Math.round((milli * scale) / 100) / 10;

/** What the owner reads about an account: the real plan, the test, and what is in force. */
async function describeAccount(env: CloudEnv, account: AccountRow, email: string | null, now: number) {
  const [tester, consent, log, phoneRow, phoneUse, phone, adFormat, meter] = await Promise.all([
    env.DB.prepare("select 1 as listed from cloud_sponsored_testers where user_id = ?").bind(account.user_id).first<{ listed: number }>(),
    env.DB.prepare("select consent, decided_at from cloud_sponsored_consent where user_id = ?").bind(account.user_id).first<{ consent: string; decided_at: number }>(),
    env.DB.prepare("select at, action, detail from cloud_owner_log where user_id = ? order by at desc, id desc limit ?")
      .bind(account.user_id, LOG_ROWS).all<{ at: number; action: string; detail: string }>(),
    env.DB.prepare("select provider from cloud_phone_beta where user_id = ?").bind(account.user_id).first<{ provider: string | null }>(),
    Promise.all([periodPhones(env, account.user_id, account.period_start), periodBuildPhones(env, account.user_id, account.period_start, now)]).then((rows) => rows.flat()),
    phoneAccess(env, account.user_id),
    env.DB.prepare("select format, source from cloud_sponsored_formats where user_id = ?").bind(account.user_id).first<{ format: string; source: string }>(),
    readFreeModelMeter(env, account.user_id),
  ]);
  const phoneUsage = phoneUsageOf(account, phoneUse, now, await phoneCreditsFor(env, account, now));
  const testing = hasAccountTest(account);
  const compPlan = compPlanOf(account);
  const stripePlan = stripePlanIdOf(account);
  const scale = await creditScaleOf(env, account.user_id);
  const bonusLeftMilli = earnedBalanceMilli(account);
  return {
    userId: account.user_id,
    email,
    // `credits` fields are in the scale the account's DAEX app shows (10 under Pricing v3); `hours` keep the old units.
    creditScale: scale,
    real: {
      plan: stripePlan,
      effectivePlan: planIdOf(account),
      rules: accountRules(account),
      stripeStatus: account.stripe_status,
      periodEnd: account.period_end,
      hours: hoursOf(account.included_milli),
      credits: creditsOf(account.included_milli, scale),
      computers: CLOUD_PLANS[planIdOf(account)].computerLimit,
    },
    comp: compPlan
      ? {
        plan: compPlan,
        until: account.comp_until ?? null,
        grantedAt: account.comp_granted_at ?? null,
        note: account.comp_note ?? null,
      }
      : null,
    bonus: {
      leftHours: hoursOf(bonusLeftMilli),
      leftCredits: creditsOf(bonusLeftMilli, scale),
      grantedHours: hoursOf(account.earned_granted_milli),
      grantedCredits: creditsOf(account.earned_granted_milli, scale),
    },
    test: testing
      ? {
        plan: testPlanOf(account),
        computers: account.test_computers ?? null,
        hours: account.test_hours_milli == null ? null : hoursOf(account.test_hours_milli),
        credits: account.test_hours_milli == null ? null : creditsOf(account.test_hours_milli, scale),
        until: account.test_until ?? null,
        note: account.test_note ?? null,
      }
      : null,
    inForce: {
      plan: shownPlanIdOf(account),
      computers: computerLimitOf(account),
      hours: hoursOf(includedMilliOf(account)),
      usedHours: hoursOf(account.used_milli),
      credits: creditsOf(includedMilliOf(account), scale),
      usedCredits: creditsOf(account.used_milli, scale),
      smallUsesHours: !(await smallUsesNoHours(env, account)),
    },
    // The iPhone draws from the credits (`credits.ts`): what they still run it for, and what it used.
    phone: {
      access: phone.access,
      // On the beta list: the tester's own provider pick (`auto`: NoMac, then Revyl on a paid plan); off it: null.
      listed: phoneRow ? phoneRow.provider ?? "auto" : null,
      minutesLeft: phoneUsage.left,
      usedMinutes: phoneUsage.used,
    },
    sponsored: {
      mode: (await gravitySwitches(env)).mode,
      tester: Boolean(tester),
      consent: consent?.consent ?? null,
      // The owner's choice for this account, or null: the `gravity_format` switch's.
      format: adFormat?.source === "owner" ? adFormat.format : null,
      // Its arm of the A/B test, once ads reached it under `split`.
      abArm: adFormat?.source === "split" ? adFormat.format : null,
    },
    // ADE Free Models (`freeModels.ts`): the GitHub hold that locks them (null: unlocked), and the no-cards meter.
    freeModels: {
      mode: (await inferenceSwitch(env)).mode,
      locked: freeModelsHoldOf(account),
      throttle: throttleOf(meter, now),
      callsSinceCard: meter?.calls ?? 0,
      inputTokensSinceCard: meter?.input_tokens ?? 0,
      ownKeyMicrosNoCard: meter?.own_key_micros ?? 0,
      noAdRequests: meter?.no_fill_streak ?? 0,
    },
    log: (log.results ?? []).map((row) => ({ at: row.at, action: row.action, detail: safeJson(row.detail) })),
  };
}

/** `freeModelsMeter`: where the owner puts the account's no-cards meter. */
const METER_CHOICES = ["slowed", "paused", "reset"] as const;

const safeJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

/**
 * What the owner must know about the test in force: it leaves the account out
 * of credits its real plan still has, so the next minute tick stops its
 * computers that use credits, cancels its timed wake-ups and emails it.
 */
async function testWarnings(env: CloudEnv, account: AccountRow, now: number): Promise<string[]> {
  if (!hasAccountTest(account)) return [];
  const liveUsed = (await accountWithUnsettledPhones(env, account.user_id, now)).liveUsedMilli ?? account.used_milli;
  const real = { ...account, test_plan: null, test_computers: null, test_hours_milli: null };
  if (!isOutOfHours(account, liveUsed) || isOutOfHours(real, liveUsed)) return [];
  const scale = await creditScaleOf(env, account.user_id);
  return [`This test leaves the account out of credits (${creditsOf(liveUsed, scale)} used of ${creditsOf(includedMilliOf(account), scale)}) while its real plan still has some. At the next minute tick its computers that use credits stop, its timed wake-ups are cancelled, and it gets the out-of-credits email. Give the test more credits, or reset, to avoid it.`];
}

/**
 * After a test changes or ends: the credits warnings the account is no longer
 * past, under the credits in force now, start over, so the real ones still
 * fire later. One it is still past stays sent. Clearing the out-of-credits one
 * counts as credits back (`hours_restored_at`), as everywhere else.
 */
async function restartPassedWarnings(env: CloudEnv, userId: string, now: number): Promise<void> {
  try {
    const { account, liveUsedMilli } = await accountWithUnsettledPhones(env, userId, now);
    if (!account || liveUsedMilli == null) return;
    const state = hoursState(account, liveUsedMilli);
    const zero = state !== "zero" && account.warned_zero_at != null;
    const at95 = (state === "none" || state === "warn80") && account.warned_95_at != null;
    const at80 = state === "none" && account.warned_80_at != null;
    if (!zero && !at95 && !at80) return;
    await env.DB.prepare(`update cloud_accounts set warned_80_at = case when ? then null else warned_80_at end,
      warned_95_at = case when ? then null else warned_95_at end, warned_zero_at = case when ? then null else warned_zero_at end,
      hours_restored_at = case when ? then ? else hours_restored_at end, updated_at = ? where user_id = ?`)
      .bind(at80 ? 1 : 0, at95 ? 1 : 0, zero ? 1 : 0, zero ? 1 : 0, now, now, userId).run();
  } catch (error) {
    // The test's change stands; a warning left stamped only skips one email this period.
    reportCloudFailure("cloud.owner_warnings_restart_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
  }
}

/** `adsReset`: the ads choice alone, or with the DAEX Free Models answer. */
const ADS_RESET_CHOICES = ["ads", "ads_and_free_models"] as const;
type AdsResetChoice = (typeof ADS_RESET_CHOICES)[number];

/**
 * `adsReset`: the account's ads choice as a new account's, to test the notice
 * again. The answer row (with its notice and look), the notice a reply
 * delivered (`ad_notice_shown_at`), the first counted proof that starts the
 * 24 hours (`ad_first_proof_at`) and the open windows of its ads proofs go;
 * its computers then move to the price that leaves (`syncAccountPrices`).
 * With `freeModels`, the DAEX Free Models answer, its windows and the counted
 * proofs go too. Without it the proof rows stay, as Free Models proofs are
 * among them: a message counted before stays a repeat.
 */
async function resetAdsChoice(env: CloudEnv, userId: string, freeModels: boolean, now: number): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("delete from cloud_sponsored_consent where user_id = ?").bind(userId),
    env.DB.prepare("update cloud_accounts set ad_notice_shown_at = null, ad_first_proof_at = null, updated_at = ? where user_id = ?").bind(now, userId),
    env.DB.prepare(`update cloud_ad_targets set proof_at = null${freeModels ? ", fm_proof_at = null" : ""}, updated_at = ? where user_id = ?`).bind(now, userId),
    ...(freeModels
      ? [
          env.DB.prepare("delete from cloud_free_model_consent where user_id = ?").bind(userId),
          env.DB.prepare("delete from cloud_ad_proofs where user_id = ?").bind(userId),
          env.DB.prepare("delete from cloud_cli_activity where user_id = ?").bind(userId),
        ]
      : []),
    ownerLogStatement(env, now, "ads_reset", userId, { freeModels }),
  ]);
  await syncAccountPrices(env as GravityEnv, await loadAccount(env, userId, now), now);
  logCloud("cloud.owner_ads_reset", { userId, freeModels });
}

/** `POST /cloud/owner/account`. The owner token was checked before this runs (`safety.ts`). */
export async function handleOwnerAccount(env: CloudEnv, body: Record<string, unknown>, now: number, waitUntil?: CloudWaitUntil): Promise<Response> {
  const who = await resolveUserId(env, body);
  if (who instanceof Response) return who;
  const change = readChange(body);
  if (typeof change === "string") return fail("bad_request", change, 400);
  const days = body.days === undefined ? DEFAULT_TEST_DAYS : body.days;
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > MAX_TEST_DAYS) {
    return fail("bad_request", `days is a whole number from 1 to ${MAX_TEST_DAYS}.`, 400);
  }
  const note = typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, MAX_NOTE) : null;
  const tester = typeof body.tester === "boolean" ? body.tester : undefined;
  if (body.phone !== undefined && !(PHONE_CHOICES as readonly unknown[]).includes(body.phone)) {
    return fail("bad_request", `phone is one of ${PHONE_CHOICES.join(", ")}.`, 400);
  }
  const phoneChoice = body.phone as PhoneChoice | undefined;
  if (body.adsReset !== undefined && !(ADS_RESET_CHOICES as readonly unknown[]).includes(body.adsReset)) {
    return fail("bad_request", `adsReset is one of ${ADS_RESET_CHOICES.join(", ")}.`, 400);
  }
  const adsReset = body.adsReset as AdsResetChoice | undefined;
  if (body.adFormat !== undefined && body.adFormat !== null && !isSponsoredFormat(body.adFormat)) {
    return fail("bad_request", `adFormat is one of ${CLOUD_SPONSORED_FORMATS.join(", ")}, or null.`, 400);
  }
  const adFormat = body.adFormat as CloudSponsoredFormat | null | undefined;
  if (body.freeModelsMeter !== undefined && !(METER_CHOICES as readonly unknown[]).includes(body.freeModelsMeter)) {
    return fail("bad_request", `freeModelsMeter is one of ${METER_CHOICES.join(", ")}.`, 400);
  }
  const meterChoice = body.freeModelsMeter as (typeof METER_CHOICES)[number] | undefined;
  const reset = body.reset === true;
  const rawComp = body.comp;
  let compChoice: CloudPaidPlanId | null | undefined;
  if (rawComp === undefined || rawComp === null) {
    compChoice = rawComp;
  } else if (isPaidPlanId(rawComp)) {
    compChoice = rawComp;
  } else {
    return fail("bad_request", "comp is plus, pro, max or null.", 400);
  }
  const rawCompDays = body.compDays;
  let compDays: number | null | undefined;
  if (rawCompDays === undefined || rawCompDays === null) {
    compDays = rawCompDays;
  } else if (typeof rawCompDays === "number" && Number.isInteger(rawCompDays) && rawCompDays >= 1 && rawCompDays <= MAX_COMP_DAYS) {
    compDays = rawCompDays;
  } else {
    return fail("bad_request", `compDays is a whole number from 1 to ${MAX_COMP_DAYS}, or null.`, 400);
  }
  const force = body.force === true;
  const sendEmail = body.sendEmail !== false;
  const rawBonusCredits = body.bonusCredits;
  let bonusCredits: number | undefined;
  if (rawBonusCredits !== undefined) {
    if (typeof rawBonusCredits !== "number" || !Number.isInteger(rawBonusCredits) || rawBonusCredits < 1 || rawBonusCredits > MAX_BONUS_CREDITS) {
      return fail("bad_request", `bonusCredits is a whole number from 1 to ${MAX_BONUS_CREDITS}.`, 400);
    }
    bonusCredits = rawBonusCredits;
  }
  if ((compChoice !== undefined || bonusCredits !== undefined) && (reset || Object.keys(change).length > 0)) {
    return fail("bad_request", "Change a gifted plan or bonus credits on its own, not alongside test fields.", 400);
  }

  // A userId must name an account ADE Cloud knows (a typo makes no row); an
  // email Clerk verified may create it (on Free), as its first read would.
  if (!who.email && !(await env.DB.prepare("select 1 as known from cloud_accounts where user_id = ?").bind(who.userId).first())) {
    return fail("not_found", "DAEX Cloud has no account with that userId.", 404);
  }
  let account = await loadAccount(env, who.userId, now);
  let mutated = false;

  if (compChoice !== undefined || bonusCredits !== undefined) {
    if (account.deleted_at != null) return fail("conflict", "This account is deleted.", 409);
    if ((compChoice !== null && compChoice !== undefined) || bonusCredits !== undefined) {
      if (await isCloudBlocked(env, who.userId)) return fail("conflict", "This account is blocked.", 409);
    }
  }
  if (compChoice !== undefined) {
    const compResult = await applyOwnerComp(env, account, { compChoice, compDays, note, force, sendEmail }, now, waitUntil);
    if (compResult instanceof Response) return compResult;
    if (compResult.applied) {
      mutated = true;
      account = compResult.account;
    }
  }
  if (bonusCredits !== undefined) {
    await applyOwnerBonus(env, account, { bonusCredits, note, sendEmail }, now, waitUntil);
    // Reload so any test-plan check in the same request sees the updated earned balance.
    account = await loadAccount(env, who.userId, now);
    mutated = true;
  }

  if (change.credits !== undefined) {
    // Credits as the account's app shows them: a tenth of an old unit each under Pricing v3.
    const scale = await creditScaleOf(env, who.userId);
    // The bound is in old units, so it holds at either scale.
    if (change.credits != null && change.credits > MAX_TEST_HOURS * scale) {
      return fail("bad_request", `credits is at most ${MAX_TEST_HOURS * scale} for this account.`, 400);
    }
    change.hoursMilli = change.credits == null ? null : Math.round((change.credits * 1000) / scale);
    delete change.credits;
  }
  const statements: D1PreparedStatement[] = [];
  if (reset) {
    statements.push(env.DB.prepare(`update cloud_accounts set test_plan = null, test_computers = null, test_hours_milli = null,
      test_until = null, test_note = null, updated_at = ? where user_id = ?`).bind(now, who.userId));
  } else if (Object.keys(change).length || (note && compChoice === undefined && bonusCredits === undefined && hasAccountTest(account))) {
    const next = {
      plan: change.plan !== undefined ? change.plan : account.test_plan ?? null,
      computers: change.computers !== undefined ? change.computers : account.test_computers ?? null,
      hoursMilli: change.hoursMilli !== undefined ? change.hoursMilli : account.test_hours_milli ?? null,
    };
    const any = next.plan != null || next.computers != null || next.hoursMilli != null;
    // Billing counts the real hours: more test hours than that would draw real
    // earned hours, or bill extra hours, for what the meter shows as included.
    const raises = includedMilliOf({ ...account, test_plan: next.plan, test_hours_milli: next.hoursMilli }) > account.included_milli;
    if (raises && (earnedBalanceMilli(account) > 0 || extraActive(account))) {
      return fail("conflict", "This account has earned credits or extra credits on, so a test with more credits than its plan would use them for real. Test fewer credits, or use another account.", 409);
    }
    statements.push(env.DB.prepare(`update cloud_accounts set test_plan = ?, test_computers = ?, test_hours_milli = ?,
      test_until = ?, test_note = ?, updated_at = ? where user_id = ?`)
      .bind(next.plan, next.computers, next.hoursMilli, any ? now + days * DAY_MS : null, any ? note ?? account.test_note ?? null : null, now, who.userId));
  }
  if (tester === true) {
    statements.push(env.DB.prepare("insert into cloud_sponsored_testers (user_id, added_at) values (?, ?) on conflict (user_id) do nothing").bind(who.userId, now));
  }
  if (tester === false) statements.push(env.DB.prepare("delete from cloud_sponsored_testers where user_id = ?").bind(who.userId));
  if (adFormat) {
    // Over the account's A/B arm too: an account the owner set leaves the test.
    statements.push(env.DB.prepare(`insert into cloud_sponsored_formats (user_id, format, source, set_at) values (?, ?, 'owner', ?)
      on conflict (user_id) do update set format = excluded.format, source = excluded.source, set_at = excluded.set_at`).bind(who.userId, adFormat, now));
  }
  if (adFormat === null) statements.push(env.DB.prepare("delete from cloud_sponsored_formats where user_id = ? and source = 'owner'").bind(who.userId));
  if (meterChoice) {
    const calls = meterChoice === "paused" ? NO_CARD_PAUSE_CALLS : meterChoice === "slowed" ? NO_CARD_TASTE_CALLS : 0;
    statements.push(env.DB.prepare(`insert into cloud_free_model_meters (user_id, calls, input_tokens, since_at, updated_at) values (?, ?, 0, ?, ?)
      on conflict (user_id) do update set calls = excluded.calls, input_tokens = 0, own_key_micros = 0, no_fill_streak = 0, card_at = null, since_at = excluded.since_at, slowed_at = null, paused_at = null, updated_at = excluded.updated_at`)
      .bind(who.userId, calls, now, now));
  }
  const testChanged = statements.length > 0;
  if (testChanged) {
    const detail = {
      ...(reset ? {} : { ...change, ...(Object.keys(change).length ? { days } : {}) }),
      ...(tester === undefined ? {} : { tester }),
      ...(adFormat === undefined ? {} : { adFormat }),
      ...(meterChoice === undefined ? {} : { freeModelsMeter: meterChoice }),
      ...(note ? { note } : {}),
    };
    statements.push(env.DB.prepare("insert into cloud_owner_log (at, action, user_id, detail) values (?, ?, ?, ?)")
      .bind(now, reset ? "account_reset" : "account_test", who.userId, JSON.stringify(detail)));
    await env.DB.batch(statements);
    // Small's hours follow the plan and the testers list at once.
    await syncSmallRates(env, await loadAccount(env, who.userId, now), now);
    if (reset || change.plan !== undefined || change.hoursMilli !== undefined) {
      // A running phone is held to the new credits at once: fewer stop it sooner, more let it run on.
      await holdPhoneToAllowance(env, who.userId, now);
      await restartPassedWarnings(env, who.userId, now);
    }
    logCloud("cloud.owner_account_changed", { userId: who.userId, reset, tester: tester ?? null, plan: change.plan ?? null });
  }
  // The beta list keeps its own rules (a removal stops a running phone): its route does it, after the test's write.
  if (phoneChoice !== undefined) {
    // The email too: the list keeps the address, and a removal drops its waiting invite (else the invite sweep adds it back).
    const ref = { userId: who.userId, ...(who.email ? { email: who.email } : {}) };
    // Its log entry is written with the list change.
    const logged = [ownerLogStatement(env, now, "account_phone", who.userId, { phone: phoneChoice })];
    const listed = await handleOwnerPhoneBeta(env, phoneChoice === "off" ? { ...ref, enabled: false } : ref, now, logged);
    if (!listed.ok) return listed;
  }
  if (adsReset) await resetAdsChoice(env, who.userId, adsReset === "ads_and_free_models", now);
  if (testChanged || mutated || phoneChoice !== undefined || adsReset) account = await loadAccount(env, who.userId, now);
  const warnings = await testWarnings(env, account, now);
  return json({ ok: true, account: await describeAccount(env, account, who.email, now), ...(warnings.length ? { warnings } : {}) });
}

/** Applies an owner comp grant/update/revoke and its post-commit side effects. */
async function applyOwnerComp(
  env: CloudEnv,
  account: AccountRow,
  input: { compChoice: CloudPaidPlanId | null; compDays: number | null | undefined; note: string | null; force: boolean; sendEmail: boolean },
  now: number,
  waitUntil?: CloudWaitUntil,
): Promise<Response | { applied: boolean; account: AccountRow }> {
  const { compChoice, compDays, note, force, sendEmail } = input;
  const userId = account.user_id;
  const prevComp = compPlanOf(account);
  const result = compChoice !== null
    ? await applyCloudCompChange(
        env,
        userId,
        { compPlan: compChoice, compUntil: compDays != null ? now + compDays * DAY_MS : null, compNote: note ?? account.comp_note ?? null, force },
        now,
        { action: "account_comp", detail: { comp: compChoice, ...(compDays != null ? { days: compDays } : {}), ...(force ? { force: true } : {}), ...(note ? { note } : {}) } },
      )
    : await applyCloudCompChange(env, userId, { compPlan: null }, now, { action: "account_comp_ended", detail: note ? { note } : {} });
  if (result.conflict) return fail("conflict", result.conflict, 409);
  if (result.retryExhausted) return fail("conflict", "That account changed while updating its gifted plan. Try again.", 409);
  if (!result.applied) return { applied: false, account };

  const after = result.after;
  await syncCompSideEffects(env, after, now);
  captureCloudAction(
    env,
    waitUntil,
    userId,
    compChoice !== null
      ? { action: "plan_change", plan: compChoice, origin: "owner", comp: true, setCompPerson: true }
      : { action: "plan_change", plan: planIdOf(after), origin: "owner", setCompPerson: false },
    `comp:${compChoice ?? "off"}:${now}`,
    now,
  );
  if (compChoice !== null) {
    logCloud("cloud.owner_comp_changed", { userId, comp: compChoice, days: compDays ?? null, force });
    if (sendEmail && prevComp !== compChoice) {
      const scale = await creditScaleOf(env, userId);
      const planMeta = CLOUD_PLANS[compChoice];
      const creditsLabel = creditsOf(planMeta.includedMilli, scale).toLocaleString("en-US");
      await sendCloudEmail(env, {
        userId,
        badge: { label: "PLAN ACTIVE", tone: "green" },
        subject: `Your DAEX Cloud ${planMeta.label} plan is active`,
        preheader: `${creditsLabel} monthly credits and up to ${planMeta.computerLimit} cloud computers are ready.`,
        rows: [
          { title: "Plan", detail: `DAEX Cloud ${planMeta.label}` },
          { title: "Monthly credits", detail: creditsLabel },
          { title: "Cloud computers", detail: `Up to ${planMeta.computerLimit} at once` },
          { title: "Included", detail: "Unlimited Small Linux & Cloud iPhone" },
        ],
        text: `Your DAEX Cloud ${planMeta.label} plan is active now. Monthly credits renew automatically every month.`,
        action: { label: "Open DAEX Cloud", url: OPEN_CLOUD_SETTINGS_URL },
        kind: "comp_granted",
      });
    }
  } else {
    logCloud("cloud.owner_comp_ended", { userId, toPlan: planIdOf(after) });
  }
  return { applied: true, account: after };
}

/** Grants never-expiring owner bonus credits and runs email/PostHog/phone side effects. */
async function applyOwnerBonus(
  env: CloudEnv,
  account: AccountRow,
  input: { bonusCredits: number; note: string | null; sendEmail: boolean },
  now: number,
  waitUntil?: CloudWaitUntil,
): Promise<void> {
  const { bonusCredits, note, sendEmail } = input;
  const userId = account.user_id;
  const scale = await creditScaleOf(env, userId);
  const milli = Math.round((bonusCredits * 1000) / scale);
  const grantId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(`insert into cloud_earned_hours (user_id, milli, reason, reference, created_at) values (?, ?, '${CLOUD_OWNER_BONUS_REASON}', ?, ?)`)
      .bind(userId, milli, grantId, now),
    env.DB.prepare(`${GRANT_LANDED_SQL} where user_id = ? and deleted_at is null`).bind(now, now, userId),
    ownerLogStatement(env, now, "account_bonus", userId, { credits: bonusCredits, milli, scale, ...(note ? { note } : {}) }),
  ]);
  await holdPhoneToAllowance(env, userId, now);
  await restartPassedWarnings(env, userId, now);
  captureCloudAction(
    env,
    waitUntil,
    userId,
    { action: "owner_bonus", plan: planIdOf(account), ...(isCompAccount(account) ? { comp: true } : {}), origin: "owner" },
    grantId,
    now,
  );
  logCloud("cloud.owner_bonus_granted", { userId, credits: bonusCredits, milli, scale });
  if (sendEmail) {
    const label = bonusCredits.toLocaleString("en-US");
    await sendCloudEmail(env, {
      userId,
      badge: { label: "BONUS CREDITS", tone: "green" },
      subject: `You received ${label} bonus DAEX Cloud credits`,
      preheader: `${label} bonus credits were added to your account — they never expire.`,
      rows: [
        { title: "Bonus added", detail: `${label} credits` },
        { title: "Expiration", detail: "Never expires" },
      ],
      text: `${label} bonus DAEX Cloud credits have been added to your account. Bonus credits never expire and are used automatically after your monthly plan credits run out.`,
      action: { label: "Open DAEX Cloud", url: OPEN_CLOUD_SETTINGS_URL },
      kind: "owner_bonus",
    });
  }
}

/** `POST /cloud/owner/comps`: every active gifted account and every active `act-as` / limits test. */
export async function handleOwnerComps(env: GravityEnv): Promise<Response> {
  const [compRows, testRows, v3Mode] = await Promise.all([
    env.DB.prepare(`
      select * from cloud_accounts
      where deleted_at is null and ${COMP_PLAN_SQL}
      order by coalesce(comp_granted_at, updated_at) desc limit ?
    `).bind(LIST_LIMIT + 1).all<AccountRow>(),
    env.DB.prepare(`
      select * from cloud_accounts
      where deleted_at is null and (test_plan is not null or test_computers is not null or test_hours_milli is not null)
      order by coalesce(test_until, updated_at) asc limit ?
    `).bind(LIST_LIMIT + 1).all<AccountRow>(),
    pricingV3Mode(env),
  ]);
  const allComps = compRows.results ?? [];
  const allTests = testRows.results ?? [];
  const compsTruncated = allComps.length > LIST_LIMIT;
  const testsTruncated = allTests.length > LIST_LIMIT;
  const compList = compsTruncated ? allComps.slice(0, LIST_LIMIT) : allComps;
  const testList = testsTruncated ? allTests.slice(0, LIST_LIMIT) : allTests;
  const testerIds = new Set<string>();
  if (v3Mode === "testers") {
    const ids = Array.from(new Set([...compList.map((r) => r.user_id), ...testList.filter((r) => r.test_hours_milli != null).map((r) => r.user_id)]));
    if (ids.length > 0) {
      const found = await env.DB.prepare("select user_id from cloud_sponsored_testers where user_id in (select value from json_each(?))")
        .bind(JSON.stringify(ids)).all<{ user_id: string }>();
      for (const row of found.results ?? []) testerIds.add(row.user_id);
    }
  }
  const scaleFor = (userId: string) => (v3Mode === "all" || (v3Mode === "testers" && testerIds.has(userId)) ? CREDIT_SCALE : 1);
  const comps = compList.map((row) => {
    const scale = scaleFor(row.user_id);
    return {
      userId: row.user_id,
      plan: compPlanOf(row),
      stripePlan: stripePlanIdOf(row),
      stripeStatus: row.stripe_status,
      until: row.comp_until ?? null,
      grantedAt: row.comp_granted_at ?? null,
      note: row.comp_note ?? null,
      creditScale: scale,
      usedCredits: creditsOf(row.used_milli, scale),
      includedCredits: creditsOf(row.included_milli, scale),
      bonusCredits: creditsOf(earnedBalanceMilli(row), scale),
    };
  });
  const tests = testList.map((row) => {
    const scale = row.test_hours_milli == null ? 1 : scaleFor(row.user_id);
    return {
      userId: row.user_id,
      stripePlan: stripePlanIdOf(row),
      compPlan: compPlanOf(row),
      testPlan: testPlanOf(row),
      computers: row.test_computers ?? null,
      credits: row.test_hours_milli == null ? null : creditsOf(row.test_hours_milli, scale),
      until: row.test_until ?? null,
      note: row.test_note ?? null,
    };
  });
  return json({ ok: true, comps, tests, ...(compsTruncated ? { compsTruncated: true } : {}), ...(testsTruncated ? { testsTruncated: true } : {}) });
}

/** `POST /cloud/owner/settings`. The owner token was checked before this runs (`safety.ts`). */
export async function handleOwnerSettings(env: GravityEnv, body: Record<string, unknown>, now: number): Promise<Response> {
  if (body.key !== undefined) {
    if (!isCloudSettingKey(body.key)) return fail("bad_request", `key is one of ${Object.keys(CLOUD_SETTINGS).join(", ")}.`, 400);
    const key = body.key;
    if (!isCloudSettingValue(key, body.value)) return fail("bad_request", `${key} is one of ${CLOUD_SETTINGS[key].join(", ")}.`, 400);
    const note = typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, MAX_NOTE) : null;
    await writeCloudSetting(env, key, body.value, note, now);
    logCloud("cloud.owner_setting_changed", { key, value: body.value });
    // Small's hours follow the ad switch at once for every account; what a time budget leaves, the tick's sweep finishes.
    if (key === "gravity_ads") await syncAllSmallRates(env, now, { force: true });
  }
  const settings = await readCloudSettings(env);
  const switches = await gravitySwitches(env, settings);
  const inference = await inferenceSwitch(env, settings);
  // Timed and routed cards' one ceiling (`sponsoredCards.ts`).
  const cardsCeiling = env.GRAVITY_CARDS?.trim().toLowerCase() || "off";
  return json({
    ok: true,
    settings,
    unverified24h: await unverifiedSummary(env, now),
    ceilings: {
      gravity_ads: env.GRAVITY_ADS?.trim() || "off",
      gravity_live: env.GRAVITY_LIVE?.trim() === "1" ? "on" : "off",
      // Off whatever the variable says while a key is missing (`GRAVITY_INFERENCE_KEY`, `GRAVITY_API_KEY`).
      gravity_inference: env.GRAVITY_INFERENCE_KEY?.trim() && env.GRAVITY_API_KEY?.trim() ? env.GRAVITY_INFERENCE?.trim() || "off" : "off (no key)",
      pricing_v3: env.PRICING_V3?.trim() || "off",
      mac_computers: env.MAC_COMPUTERS?.trim() || "off",
      gravity_timed_cards: cardsCeiling,
      gravity_routed_cards: cardsCeiling,
      // Off whatever the variable says while its key is missing (`OPENROUTER_FREE_MODELS_KEY`).
      free_models_fallback: fallbackCeilingLabel(env),
    },
    inForce: {
      ...settings, gravity_ads: switches.mode, gravity_live: switches.live ? "on" : "off", gravity_inference: inference.mode, pricing_v3: await pricingV3Mode(env, settings), mac_computers: await macMode(env, settings),
      gravity_timed_cards: heldUnder("gravity_timed_cards", settings.gravity_timed_cards, isCloudSettingValue("gravity_timed_cards", cardsCeiling) ? cardsCeiling : "off"),
      gravity_routed_cards: heldUnder("gravity_routed_cards", settings.gravity_routed_cards, isCloudSettingValue("gravity_routed_cards", cardsCeiling) ? cardsCeiling : "off"),
      free_models_fallback: fallbackMode(env, settings),
    },
  });
}

/** The account's running phone, held to its credits now (`enforcePhoneAllowance`); a failure waits for the ten-minute check. */
async function holdPhoneToAllowance(env: CloudEnv, userId: string, now: number): Promise<void> {
  try {
    await enforcePhoneAllowance(env, userId, now);
  } catch (error) {
    reportCloudFailure("cloud.owner_phone_enforce_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
  }
}

/** Post-change side effects after a gifted plan is granted, updated, or ended. */
async function syncCompSideEffects(env: CloudEnv, account: AccountRow, now: number): Promise<void> {
  try {
    await syncSmallRates(env, account, now);
  } catch (error) {
    reportCloudFailure("cloud.owner_comp_post_sync_failed", { userId: account.user_id, step: "small_rates", message: error instanceof Error ? error.message : "unknown" });
  }
  await holdPhoneToAllowance(env, account.user_id, now);
  await restartPassedWarnings(env, account.user_id, now);
}

/**
 * The minute tick: gifted plans with an optional end date (`comp_until`) end
 * cleanly, dropping the account back to its underlying real plan (normal
 * downgrade flow). One indexed read when none is due.
 */
export async function expireAccountComps(env: CloudEnv, now: number, waitUntil?: CloudWaitUntil): Promise<number> {
  const due = await env.DB.prepare("select user_id from cloud_accounts where comp_until is not null and comp_until <= ? and deleted_at is null limit 50")
    .bind(now).all<{ user_id: string }>();
  let ended = 0;
  for (const { user_id: userId } of due.results ?? []) {
    try {
      const result = await applyCloudCompChange(env, userId, { compPlan: null, expiredBy: now }, now, {
        action: "account_comp_expired",
        detail: {},
      });
      if (!result.applied) continue;
      ended += 1;
      await syncCompSideEffects(env, result.after, now);
      captureCloudAction(
        env,
        waitUntil,
        userId,
        { action: "plan_change", plan: planIdOf(result.after), origin: "system", setCompPerson: false },
        `comp:expired:${now}`,
        now,
      );
    } catch (error) {
      reportCloudFailure("cloud.owner_comp_expire_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
    }
  }
  if (ended) logCloud("cloud.account_comps_ended", { count: ended });
  return ended;
}

/**
 * The minute tick: tests whose time is up end, and the account's Small
 * computers go back to the rate of its real plan. One indexed read when none is due.
 */
export async function expireAccountTests(env: CloudEnv, now: number): Promise<number> {
  const due = await env.DB.prepare("select user_id from cloud_accounts where test_until is not null and test_until <= ? limit 50")
    .bind(now).all<{ user_id: string }>();
  let ended = 0;
  for (const { user_id: userId } of due.results ?? []) {
    const cleared = await env.DB.prepare(`update cloud_accounts set test_plan = null, test_computers = null, test_hours_milli = null, test_until = null, test_note = null,
      updated_at = ? where user_id = ? and test_until is not null and test_until <= ?`).bind(now, userId, now).run();
    if ((cleared.meta.changes ?? 0) !== 1) continue;
    await ownerLogStatement(env, now, "account_test_ended", userId, {}).run();
    ended += 1;
    const account = await env.DB.prepare("select * from cloud_accounts where user_id = ?").bind(userId).first<AccountRow>();
    if (account) await syncSmallRates(env, account, now);
    // The real plan's credits again: a running phone is held to them, and the warnings it is no longer past start over.
    await holdPhoneToAllowance(env, userId, now);
    await restartPassedWarnings(env, userId, now);
  }
  if (ended) logCloud("cloud.account_tests_ended", { count: ended });
  return ended;
}
